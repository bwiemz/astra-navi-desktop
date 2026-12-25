import type { ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { auditSpeculativeDraftPins } from "../src/core/catalogPinning.ts";
import { LocalEngine } from "../src/core/engine.ts";
import { recommendModelRunPlan, type HardwareProfile } from "../src/core/hardwareTuner.ts";
import {
  probeKvAndSpeculativeCapabilities,
  resolveSpeculativeDecodingArgs,
  SpeculativeAcceptanceTracker,
} from "../src/core/kvCompression.ts";
import {
  buildManagedLlamaServerArgs,
  estimateManagedLlamaResourceFootprint,
  LOOPBACK_LLAMA_HOST,
  ManagedLlamaServerBackend,
  parseLlamaServerHelpOutput,
  PERF_ENGINE_DEFAULTS,
  resolveAutoLosslessSpeculativePlan,
  resolvePrefillBatchAndCacheReuseArgs,
  verifyManagedDraftModelFile,
} from "../src/core/llamaServerBackend.ts";
import { parseExecutionEngineHelpOutput } from "../src/core/llamaServerBackend/executionEngineProbe.ts";
import {
  auditSpeculativeDraftCatalogPins,
  BRAIN_MODELS,
  findCatalogEntry,
  listCatalogDownloadAssets,
  PINNED_SPECULATIVE_DRAFT_ASSETS,
  resolveSpeculativeDraftForModel,
} from "../src/core/models.ts";
import { recordPinVerified } from "../src/core/pinnedDigest.ts";
import { GIB, MIB, ResourceGovernor } from "../src/core/resourceGovernor.ts";
import {
  buildLlamaServerEnv,
  findLlamaServerBinary,
  parseLlamaBinaryBuildFromPath,
} from "../src/core/visionSidecar.ts";

const B13559_HELP = `
-c,    --ctx-size N                     size of the prompt context
-b,    --batch-size N                   logical maximum batch size (default: 2048)
-ub,   --ubatch-size N                  physical maximum batch size (default: 512)
-fa,   --flash-attn [on|off|auto]       set Flash Attention use
-ctk,  --cache-type-k TYPE              KV cache data type for K
                                        allowed values: f32, f16, bf16, f8_e4m3, q8_0, q4_0
-ctv,  --cache-type-v TYPE              KV cache data type for V
                                        allowed values: f32, f16, bf16, f8_e4m3, q8_0, q4_0
--spec-draft-n-max N                    number of tokens to draft for speculative decoding (default: 3)
--spec-draft-n-min N                    minimum number of draft tokens (default: 0)
--spec-draft-p-min, --draft-p-min P     minimum speculative decoding probability (greedy)
--spec-draft-sampling {greedy,probabilistic}
--spec-draft-ngl, -ngld, --gpu-layers-draft N
--spec-draft-model, -md, --model-draft FNAME
--spec-type none,draft-simple,draft-eagle3,draft-mtp,draft-dflash,draft-dflash2,ngram-map-k4v,ngram-mod
--draft, --draft-n, --draft-max N       the argument has been removed. use --spec-draft-n-max
--draft-min, --draft-n-min N            the argument has been removed. use --spec-draft-n-min
-cram, --cache-ram N                    set the maximum cache size in MiB
--cache-reuse N                         min chunk size to attempt reusing from the cache via KV shifting
-kvu,  --kv-unified                     use single unified KV buffer shared across all sequences
--cache-idle-slots, --no-cache-idle-slots
-np,   --parallel N                     number of server slots
--jinja                                 use jinja template for chat
--reasoning-budget N                    controls the amount of thinking allowed
--reasoning-budget-message MSG
--ctx-checkpoints N
--mmproj FILE
--no-mmproj-offload
--host HOST
--port PORT
--warmup
--grammar GRAMMAR
`;

const LEGACY_MINIMAL_HELP = `
-c, --ctx-size N
--host HOST
--port PORT
-np, --parallel N
--cache-ram N
`;

class FakeChildProcess extends EventEmitter {
  readonly stderr = Object.assign(new EventEmitter(), { setEncoding: () => undefined });
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;

  kill(signal: NodeJS.Signals = "SIGTERM"): boolean {
    if (this.exitCode === null && this.signalCode === null) {
      this.signalCode = signal;
      this.emit("exit", 0, signal);
      this.emit("close", 0, signal);
    }
    return true;
  }
}

const cleanups: (() => Promise<void> | void)[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await fn();
  }
});

describe("Track 2: Pinned Lossless Speculative Draft Catalog & Compatibility", () => {
  it("audits all pinned speculative draft/DFlash/MTP assets with 40-hex commits, 64-hex SHA-256, and permissive OSI SPDX licenses", () => {
    const report = auditSpeculativeDraftCatalogPins();
    expect(report.ok, JSON.stringify(report.violations, null, 2)).toBe(true);
    expect(report.pinnedCount).toBe(PINNED_SPECULATIVE_DRAFT_ASSETS.length);
    expect(PINNED_SPECULATIVE_DRAFT_ASSETS.length).toBeGreaterThanOrEqual(5);

    const allCatalogAssets = listCatalogDownloadAssets();
    const byFileName = new Set(allCatalogAssets.map((a) => a.fileName));
    for (const draft of PINNED_SPECULATIVE_DRAFT_ASSETS) {
      expect(byFileName.has(draft.fileName), `Missing ${draft.fileName} in listCatalogDownloadAssets`).toBe(true);
      expect(["Apache-2.0", "MIT", "BSD-3-Clause", "BSD-2-Clause"]).toContain(draft.spdxLicense);
      expect(draft.upstreamRevision).toMatch(/^[a-f0-9]{40}$/);
      expect(draft.sha256).toMatch(/^[a-f0-9]{64}$/);
      expect(draft.sizeBytes).toBeGreaterThan(0);
    }

    // Rejects mutable refs, invalid SHA-256, and blocked licenses fail-closed
    const badAudit = auditSpeculativeDraftPins([
      {
        id: "bad-draft",
        label: "Bad Draft",
        family: "Meta Llama",
        specType: "draft-simple",
        fileName: "bad.gguf",
        upstreamRevision: "main",
        url: "https://huggingface.co/org/repo/resolve/main/bad.gguf",
        sizeBytes: -1,
        sha256: "not-a-sha",
        spdxLicense: "GPL-3.0",
        vramGb: 1,
      },
    ]);
    expect(badAudit.ok).toBe(false);
    const codes = badAudit.violations.map((v) => v.code);
    expect(codes).toContain("missing_or_invalid_revision_sha");
    expect(codes).toContain("url_not_commit_pinned");
    expect(codes).toContain("invalid_file_sha256");
    expect(codes).toContain("blocked_license");
    expect(codes).toContain("forbidden_identifier");
  });

  it("maps compatible models to pinned lossless drafts, blocks 0.8B regressions on 9B/27B/35B, and blocks <=8 GB VRAM cards", async () => {
    const dir = await makeTempDir("astra-draft-map-");
    await writeFile(join(dir, "dflash-Muse-Glimmer-1.5-30B-Q4_K_M.gguf"), "stub-dflash-muse");
    await writeFile(join(dir, "qwen35-4b-dflash-Q4_K_M.gguf"), "stub-dflash-4b");
    await writeFile(join(dir, "qwen3.5-9b-dflash-Q4_K_M.gguf"), "stub-dflash-9b");
    await writeFile(join(dir, "Qwen3.8-27B-DFlash2-Q4_K_M.gguf"), "stub-dflash-27b");
    await writeFile(join(dir, "Qwen3.5-0.8B-Q4_K_M.gguf"), "stub-qwen08b");

    // Muse Glimmer 1.5 30B -> DFlash-2 (n=15) on 32 GB GPU with ample free VRAM
    const museMatch = resolveSpeculativeDraftForModel("muse-glimmer-1.5-30b", dir, 12 * GIB, {
      totalVramBytes: 32 * GIB,
    });
    expect(museMatch?.asset.id).toBe("dflash-muse-glimmer-1.5-30b");
    expect(museMatch?.specType).toBe("draft-dflash2");
    expect(museMatch?.recommendedDraftMax).toBe(15);
    expect(museMatch?.onDisk).toBe(true);
    expect(museMatch?.fitsVram).toBe(true);

    // Qwen3.8 27B -> DFlash-2 (n=15) on 32 GB GPU
    const qwen27bMatch = resolveSpeculativeDraftForModel("qwen3.8-27b", dir, 12 * GIB, {
      totalVramBytes: 32 * GIB,
    });
    expect(qwen27bMatch?.asset.id).toBe("dflash-qwen3.8-27b");
    expect(qwen27bMatch?.specType).toBe("draft-dflash2");
    expect(qwen27bMatch?.recommendedDraftMax).toBe(15);
    expect(qwen27bMatch?.fitsVram).toBe(true);

    // Qwen3.5-9B -> DFlash (n=6 + topK=20, optimal 5.8K acceptance & throughput) on 16 GB GPU (never Qwen3.5-0.8B)
    const qwen9b16gb = resolveSpeculativeDraftForModel("qwen3.5-9b", dir, 8 * GIB, {
      totalVramBytes: 16 * GIB,
    });
    expect(qwen9b16gb?.asset.id).toBe("dflash-qwen3.5-9b");
    expect(qwen9b16gb?.specType).toBe("draft-dflash");
    expect(qwen9b16gb?.recommendedDraftMax).toBe(6);
    expect(qwen9b16gb?.fitsVram).toBe(true);

    // When ONLY Qwen3.5-0.8B is on disk: pairs strictly with 4B (tight-VRAM fallback), NEVER with 9B/27B/36-35B!
    const only08bDir = await makeTempDir("astra-draft-08b-only-");
    await writeFile(join(only08bDir, "Qwen3.5-0.8B-Q4_K_M.gguf"), "stub-qwen08b");
    expect(
      resolveSpeculativeDraftForModel("qwen3.5-4b", only08bDir, 8 * GIB, {
        totalVramBytes: 12 * GIB,
      })?.asset.id,
    ).toBe("qwen3.5-0.8b-draft");
    expect(
      resolveSpeculativeDraftForModel("qwen3.5-9b", only08bDir, 10 * GIB, {
        totalVramBytes: 16 * GIB,
      }),
    ).toBeNull();
    expect(
      resolveSpeculativeDraftForModel("qwen3.8-27b", only08bDir, 12 * GIB, {
        totalVramBytes: 32 * GIB,
      }),
    ).toBeNull();
    expect(
      resolveSpeculativeDraftForModel("qwen3.6-35b-a3b-moe", only08bDir, 12 * GIB, {
        totalVramBytes: 32 * GIB,
      }),
    ).toBeNull();

    // Hard 8 GB VRAM guard: even with draft on disk, <=8 GB cards NEVER admit GPU draft
    const blocked8gb = resolveSpeculativeDraftForModel("qwen3.5-4b", dir, 4 * GIB, {
      totalVramBytes: 8 * GIB,
      requireOnDisk: false,
    });
    expect(blocked8gb?.fitsVram).toBe(false);
    expect(blocked8gb?.reason).toMatch(/<= 8 GB/);
    expect(
      resolveSpeculativeDraftForModel("qwen3.5-4b", dir, 4 * GIB, {
        totalVramBytes: 8 * GIB,
        requireOnDisk: true,
      }),
    ).toBeNull();

    // Never pairs Qwen3.5-0.8B with itself
    expect(
      resolveSpeculativeDraftForModel(
        { fileName: "Qwen3.5-0.8B-Q4_K_M.gguf", label: "Qwen3.5 0.8B" },
        dir,
        10 * GIB,
        { totalVramBytes: 16 * GIB, requireOnDisk: false },
      ),
    ).toBeNull();
  });
});

describe("Track 2: Lossless Speculative Priority, VRAM Gating & Probed-Only CLI Flags", () => {
  it("probes b13559 capabilities accurately and never emits removed --draft-max or --draft-min", () => {
    const kvCaps = probeKvAndSpeculativeCapabilities(B13559_HELP);
    expect(kvCaps.supportsDflash).toBe(true);
    expect(kvCaps.supportsDflash2).toBe(true);
    expect(kvCaps.supportsMtp).toBe(true);
    expect(kvCaps.supportsNgramMod).toBe(true);
    expect(kvCaps.supportsSpecDraftNMax).toBe(true);
    expect(kvCaps.supportsSpecDraftNMin).toBe(true);
    expect(kvCaps.supportsSpecDraftPMin).toBe(true);
    expect(kvCaps.supportsSpecDraftNgl).toBe(true);
    expect(kvCaps.supportsSpecDraftSampling).toBe(true);
    expect(kvCaps.supportsBatchSize).toBe(true);
    expect(kvCaps.supportsUbatchSize).toBe(true);
    expect(kvCaps.supportsCacheReuse).toBe(true);

    const eeFlags = parseExecutionEngineHelpOutput(B13559_HELP);
    expect(eeFlags.supportsDflash).toBe(true);
    expect(eeFlags.supportsDflash2).toBe(true);
    expect(eeFlags.supportsSpecDraftSampling).toBe(true);
    expect(eeFlags.supportsBatchSize).toBe(true);
    expect(eeFlags.supportsUbatchSize).toBe(true);
    expect(eeFlags.supportsCacheReuse).toBe(true);

    const dflashArgs = resolveSpeculativeDecodingArgs({
      mode: "draft-dflash2",
      draftModelPath: "/models/dflash-Muse-Glimmer-1.5-30B-Q4_K_M.gguf",
      draftTokens: 15,
      draftGpuLayers: 99,
      capabilities: kvCaps,
    });
    expect(dflashArgs.activeMode).toBe("draft-dflash2");
    expect(dflashArgs.cliArgs).toEqual([
      "--spec-type",
      "draft-dflash2",
      "-md",
      "/models/dflash-Muse-Glimmer-1.5-30B-Q4_K_M.gguf",
      "-ngld",
      "99",
      "--spec-draft-n-max",
      "15",
      "--spec-draft-sampling",
      "probabilistic",
    ]);
    expect(dflashArgs.cliArgs).not.toContain("--draft-max");
    expect(dflashArgs.cliArgs).not.toContain("--draft-min");

    // SpeculativeAcceptanceTracker uses 0.06 floor for DFlash/DFlash2 so Muse prose (0.087-0.101,
    // 2.05x speedup!) & 9B (0.329) stay active while genuinely broken <6% drafters still auto-disable.
    const dflashTracker = new SpeculativeAcceptanceTracker({ specType: "draft-dflash2" });
    expect(dflashTracker.getSnapshot().minBreakEvenRate).toBe(0.06);
    for (let i = 0; i < 4; i += 1) {
      expect(dflashTracker.observe({ draftN: 100, draftNAccepted: 9 })).toBe(false);
    }
    expect(dflashTracker.isDisabled()).toBe(false);

    const brokenDflashTracker = new SpeculativeAcceptanceTracker({ specType: "draft-dflash" });
    for (let i = 0; i < 3; i += 1) {
      brokenDflashTracker.observe({ draftN: 100, draftNAccepted: 5 });
    }
    expect(brokenDflashTracker.isDisabled()).toBe(true);

    // Wave 4: native MTP break-even floor is 0.12 so Qwen4-35B short-reply dips (~0.26) stay active
    // while genuinely broken <12% MTP acceptance still auto-disables after the consecutive window.
    const mtpTracker = new SpeculativeAcceptanceTracker({ specType: "draft-mtp" });
    expect(mtpTracker.getSnapshot().minBreakEvenRate).toBe(0.12);
    for (let i = 0; i < 4; i += 1) {
      expect(mtpTracker.observe({ draftN: 100, draftNAccepted: 26 })).toBe(false);
    }
    expect(mtpTracker.isDisabled()).toBe(false);

    const brokenMtpTracker = new SpeculativeAcceptanceTracker({ specType: "draft-mtp" });
    for (let i = 0; i < 3; i += 1) {
      brokenMtpTracker.observe({ draftN: 100, draftNAccepted: 11 });
    }
    expect(brokenMtpTracker.isDisabled()).toBe(true);
  });

  it("selects DFlash2 > native MTP (with -np 2 on b13559+) > tight-VRAM 4B draft > disabled cleanly", () => {
    const caps = parseLlamaServerHelpOutput(B13559_HELP, "/bin/llama-server", 1);
    const legacyCaps = parseLlamaServerHelpOutput(LEGACY_MINIMAL_HELP, "/bin/old-llama-server", 1);
    const museEntry = findCatalogEntry("muse-glimmer-1.5-30b");
    const qwen36Entry = findCatalogEntry("qwen3.6-35b-a3b-moe");
    const qwen4Entry = findCatalogEntry("qwen4-35b-a3b-moe");
    expect(museEntry).not.toBeNull();
    expect(qwen36Entry).not.toBeNull();
    expect(qwen4Entry).not.toBeNull();
    if (!museEntry || !qwen36Entry || !qwen4Entry) throw new Error("Missing catalog entries");
    const museModel = museEntry.model;
    const qwen36Model = qwen36Entry.model;
    const qwen4Model = qwen4Entry.model;

    // 1. Muse Glimmer 1.5 30B with verified DFlash2 on 32 GB GPU -> draft-dflash2 + n=15 + probabilistic + -b 2048 -ub 1024 + --cache-reuse 256
    const builtMuse = buildManagedLlamaServerArgs({
      config: {
        enabled: true,
        modelPath: "/models/Muse-Glimmer-1.5-30B-UD-Q4_K_XL.gguf",
        modelId: "muse-glimmer-1.5-30b",
        modelMeta: museModel,
        speculativeMode: "auto",
        contextSize: 16_384,
      },
      port: 18200,
      apiKey: "tok",
      hostRamBytes: 64 * GIB,
      totalVramBytes: 32 * GIB,
      freeVramBytes: 31 * GIB,
      verifiedDraftModelPath: "/models/dflash-Muse-Glimmer-1.5-30B-Q4_K_M.gguf",
      verifiedDraftSpecType: "draft-dflash2",
      verifiedDraftRecommendedMax: 15,
      capabilities: caps,
    });
    expect(builtMuse.activeSpecType).toBe("draft-dflash2");
    expect(builtMuse.activeDraftModelPath).toBe("/models/dflash-Muse-Glimmer-1.5-30B-Q4_K_M.gguf");
    expect(builtMuse.args[builtMuse.args.indexOf("--spec-type") + 1]).toBe("draft-dflash2");
    expect(builtMuse.args[builtMuse.args.indexOf("-md") + 1]).toBe(
      "/models/dflash-Muse-Glimmer-1.5-30B-Q4_K_M.gguf",
    );
    expect(builtMuse.args[builtMuse.args.indexOf("-ngld") + 1]).toBe("99");
    expect(builtMuse.args[builtMuse.args.indexOf("--spec-draft-n-max") + 1]).toBe("15");
    expect(builtMuse.args[builtMuse.args.indexOf("--spec-draft-sampling") + 1]).toBe("probabilistic");
    expect(builtMuse.args[builtMuse.args.indexOf("-fa") + 1]).toBe("on");
    expect(builtMuse.args[builtMuse.args.indexOf("-b") + 1]).toBe(String(PERF_ENGINE_DEFAULTS.gpuBatchSize));
    expect(builtMuse.args[builtMuse.args.indexOf("-ub") + 1]).toBe(String(PERF_ENGINE_DEFAULTS.gpuUbatchSize));
    expect(builtMuse.args).toContain("--kv-unified");
    expect(builtMuse.args).toContain("--cache-ram");
    expect(builtMuse.args[builtMuse.args.indexOf("--cache-reuse") + 1]).toBe(
      String(PERF_ENGINE_DEFAULTS.cacheReuseTokensDefault),
    );
    expect(builtMuse.args).not.toContain("--draft-max");

    // 2. Qwen3.6-35B-A3B-MTP on b13559+ 32 GB GPU -> native draft-mtp n=4 + q8_0 KV + probabilistic + KEEPS -np 2 --kv-unified!
    const builtMtp = buildManagedLlamaServerArgs({
      config: {
        enabled: true,
        modelPath: "/models/Qwen3.6-35B-A3B-MTP-UD-Q4_K_M.gguf",
        modelId: "qwen3.6-35b-a3b-moe",
        modelMeta: qwen36Model,
        speculativeMode: "auto",
        contextSize: 16_384,
      },
      port: 18201,
      apiKey: "tok",
      hostRamBytes: 64 * GIB,
      totalVramBytes: 32 * GIB,
      freeVramBytes: 31 * GIB,
      capabilities: caps,
    });
    expect(builtMtp.activeSpecType).toBe("draft-mtp");
    expect(builtMtp.mtpEnabled).toBe(true);
    expect(builtMtp.parallelSlots).toBe(2);
    expect(builtMtp.kvUnified).toBe(true);
    expect(builtMtp.kvKeyPrecision).toBe("q8_0");
    expect(builtMtp.args[builtMtp.args.indexOf("-np") + 1]).toBe("2");
    expect(builtMtp.args).toContain("--kv-unified");
    expect(builtMtp.args).toContain("--no-cache-idle-slots");
    expect(builtMtp.args[builtMtp.args.indexOf("--spec-type") + 1]).toBe("draft-mtp");
    expect(builtMtp.args[builtMtp.args.indexOf("--spec-draft-n-max") + 1]).toBe("4");
    expect(builtMtp.args[builtMtp.args.indexOf("--spec-draft-sampling") + 1]).toBe("probabilistic");
    expect(builtMtp.args).toContain("--cache-type-k-draft");
    // DeltaNet recurrent model omits KV-shifting --cache-reuse by default
    expect(builtMtp.args).not.toContain("--cache-reuse");

    // 2b. Qwen4-35B-A3B on 32 GB GPU (zero-download fallback) -> f16 KV + built-in draft-mtp n=2 + -np 2!
    const builtQwen4 = buildManagedLlamaServerArgs({
      config: {
        enabled: true,
        modelPath: "/models/Qwen4-35B-A3B-IQ4_XS.gguf",
        modelId: "qwen4-35b-a3b-moe",
        modelMeta: qwen4Model,
        speculativeMode: "auto",
        contextSize: 16_384,
      },
      port: 18205,
      apiKey: "tok",
      hostRamBytes: 64 * GIB,
      totalVramBytes: 32 * GIB,
      freeVramBytes: 31 * GIB,
      capabilities: caps,
    });
    expect(builtQwen4.activeSpecType).toBe("draft-mtp");
    expect(builtQwen4.mtpEnabled).toBe(true);
    expect(builtQwen4.parallelSlots).toBe(2);
    expect(builtQwen4.kvKeyPrecision).toBe("f16");
    expect(builtQwen4.kvValuePrecision).toBe("f16");
    expect(builtQwen4.args[builtQwen4.args.indexOf("-ctk") + 1]).toBe("f16");
    expect(builtQwen4.args[builtQwen4.args.indexOf("-ctv") + 1]).toBe("f16");
    expect(builtQwen4.args[builtQwen4.args.indexOf("--spec-draft-n-max") + 1]).toBe("2");
    expect(builtQwen4.args[builtQwen4.args.indexOf("--spec-draft-sampling") + 1]).toBe("probabilistic");
    expect(builtQwen4.args).not.toContain("--cache-reuse");

    // 2c. Qwen4-35B-A3B with verified standalone mtp-Qwen4-35B-A3B-Q4_K.gguf -> f16 KV + -md + draft-mtp n=4 (252.8 tok/s = 2.18x)!
    const builtQwen4Standalone = buildManagedLlamaServerArgs({
      config: {
        enabled: true,
        modelPath: "/models/Qwen4-35B-A3B-IQ4_XS.gguf",
        modelId: "qwen4-35b-a3b-moe",
        modelMeta: qwen4Model,
        speculativeMode: "auto",
        contextSize: 16_384,
      },
      port: 18207,
      apiKey: "tok",
      hostRamBytes: 64 * GIB,
      totalVramBytes: 32 * GIB,
      freeVramBytes: 31 * GIB,
      verifiedDraftModelPath: "/models/mtp-Qwen4-35B-A3B-Q4_K.gguf",
      verifiedDraftSpecType: "draft-mtp",
      verifiedDraftRecommendedMax: 4,
      capabilities: caps,
    });
    expect(builtQwen4Standalone.activeSpecType).toBe("draft-mtp");
    expect(builtQwen4Standalone.activeDraftModelPath).toBe("/models/mtp-Qwen4-35B-A3B-Q4_K.gguf");
    expect(builtQwen4Standalone.kvKeyPrecision).toBe("f16");
    expect(builtQwen4Standalone.args[builtQwen4Standalone.args.indexOf("-md") + 1]).toBe(
      "/models/mtp-Qwen4-35B-A3B-Q4_K.gguf",
    );
    expect(builtQwen4Standalone.args[builtQwen4Standalone.args.indexOf("--spec-draft-n-max") + 1]).toBe("4");
    expect(builtQwen4Standalone.args[builtQwen4Standalone.args.indexOf("--spec-draft-sampling") + 1]).toBe(
      "probabilistic",
    );

    // 3. Qwen3.5-4B with verified Qwen3.5-0.8B tight-VRAM draft on 12 GB GPU -> draft-simple + -ngld 99 + p-min + probabilistic
    const builtSimple = buildManagedLlamaServerArgs({
      config: {
        enabled: true,
        modelPath: "/models/Qwen3.5-4B-Q4_K_M.gguf",
        modelId: "qwen3.5-4b",
        speculativeMode: "auto",
        contextSize: 16_384,
      },
      port: 18202,
      apiKey: "tok",
      hostRamBytes: 32 * GIB,
      totalVramBytes: 12 * GIB,
      freeVramBytes: 11 * GIB,
      verifiedDraftModelPath: "/models/Qwen3.5-0.8B-Q4_K_M.gguf",
      verifiedDraftSpecType: "draft-simple",
      verifiedDraftRecommendedMax: 5,
      verifiedDraftRecommendedPMin: 0.5,
      capabilities: caps,
    });
    expect(builtSimple.activeSpecType).toBe("draft-simple");
    expect(builtSimple.args[builtSimple.args.indexOf("--spec-type") + 1]).toBe("draft-simple");
    expect(builtSimple.args[builtSimple.args.indexOf("-ngld") + 1]).toBe("99");
    expect(builtSimple.args[builtSimple.args.indexOf("--spec-draft-n-max") + 1]).toBe("5");
    expect(builtSimple.args[builtSimple.args.indexOf("--spec-draft-p-min") + 1]).toBe("0.5");
    expect(builtSimple.args[builtSimple.args.indexOf("--spec-draft-sampling") + 1]).toBe("probabilistic");

    // 4. 8 GB card with draft present -> strictly blocked by VRAM guard (no -md, no auto ngram-mod regression) AND scales down -b/-ub!
    const built8gb = buildManagedLlamaServerArgs({
      config: {
        enabled: true,
        modelPath: "/models/Qwen3.5-4B-Q4_K_M.gguf",
        modelId: "qwen3.5-4b",
        speculativeMode: "auto",
        contextSize: 8_192,
      },
      port: 18203,
      apiKey: "tok",
      hostRamBytes: 16 * GIB,
      totalVramBytes: 8 * GIB,
      freeVramBytes: 7 * GIB,
      verifiedDraftModelPath: "/models/Qwen3.5-0.8B-Q4_K_M.gguf",
      verifiedDraftSpecType: "draft-simple",
      capabilities: caps,
    });
    expect(built8gb.activeSpecType).toBe("none");
    expect(built8gb.activeDraftModelPath).toBeNull();
    expect(built8gb.args).not.toContain("-md");
    expect(built8gb.args).not.toContain("--spec-draft-model");
    expect(built8gb.args).not.toContain("--spec-type");
    expect(built8gb.batchSize).toBe(PERF_ENGINE_DEFAULTS.tightVramBatchSize);
    expect(built8gb.ubatchSize).toBe(PERF_ENGINE_DEFAULTS.tightVramUbatchSize);
    expect(built8gb.args[built8gb.args.indexOf("-b") + 1]).toBe(String(PERF_ENGINE_DEFAULTS.tightVramBatchSize));
    expect(built8gb.args[built8gb.args.indexOf("-ub") + 1]).toBe(String(PERF_ENGINE_DEFAULTS.tightVramUbatchSize));

    // Explicit opt-in ngram-mod still works cleanly when requested
    const builtExplicitNgram = buildManagedLlamaServerArgs({
      config: {
        enabled: true,
        modelPath: "/models/Qwen3.5-4B-Q4_K_M.gguf",
        modelId: "qwen3.5-4b",
        speculativeMode: "ngram-mod",
        contextSize: 8_192,
      },
      port: 18206,
      apiKey: "tok",
      hostRamBytes: 16 * GIB,
      totalVramBytes: 8 * GIB,
      freeVramBytes: 7 * GIB,
      capabilities: caps,
    });
    expect(builtExplicitNgram.activeSpecType).toBe("ngram-mod");
    expect(builtExplicitNgram.args[builtExplicitNgram.args.indexOf("--spec-type") + 1]).toBe("ngram-mod");

    // 5. Legacy binary lacking --spec-type / -b / -ub / --cache-reuse omits every unsupported flag cleanly
    const builtLegacy = buildManagedLlamaServerArgs({
      config: {
        enabled: true,
        modelPath: "/models/Muse-Glimmer-1.5-30B-UD-Q4_K_XL.gguf",
        modelId: "muse-glimmer-1.5-30b",
        speculativeMode: "auto",
        contextSize: 16_384,
      },
      port: 18204,
      apiKey: "tok",
      hostRamBytes: 32 * GIB,
      totalVramBytes: 32 * GIB,
      freeVramBytes: 30 * GIB,
      capabilities: legacyCaps,
    });
    expect(builtLegacy.activeSpecType).toBe("none");
    expect(builtLegacy.batchSize).toBeNull();
    expect(builtLegacy.ubatchSize).toBeNull();
    expect(builtLegacy.cacheReuseTokens).toBeNull();
    expect(builtLegacy.args).not.toContain("--spec-type");
    expect(builtLegacy.args).not.toContain("-b");
    expect(builtLegacy.args).not.toContain("-ub");
    expect(builtLegacy.args).not.toContain("--cache-reuse");
    expect(builtLegacy.args).not.toContain("--kv-unified");
  });

  it("accounts for GPU draft weights and realistic MTP draft KV overhead in estimateManagedLlamaResourceFootprint", () => {
    const baseFp = estimateManagedLlamaResourceFootprint({
      modelPath: "/models/Muse-Glimmer-1.5-30B-UD-Q4_K_XL.gguf",
      modelId: "muse-glimmer-1.5-30b",
      gpuLayers: "99",
      contextSize: 16_384,
      kvKeyPrecision: "q8_0",
      kvValuePrecision: "q8_0",
      parallelSlots: 2,
      kvUnified: true,
      mtpEnabled: false,
      cpuMoeLayers: null,
      cacheRamMb: 2048,
      modelBytesOverride: 15_686_273_120,
    });
    const withDflash = estimateManagedLlamaResourceFootprint({
      modelPath: "/models/Muse-Glimmer-1.5-30B-UD-Q4_K_XL.gguf",
      modelId: "muse-glimmer-1.5-30b",
      gpuLayers: "99",
      contextSize: 16_384,
      kvKeyPrecision: "q8_0",
      kvValuePrecision: "q8_0",
      parallelSlots: 2,
      kvUnified: true,
      mtpEnabled: false,
      draftModelPath: "/models/dflash-Muse-Glimmer-1.5-30B-Q4_K_M.gguf",
      draftModelBytesOverride: 1_883_987_232,
      draftGpuLayers: 99,
      cpuMoeLayers: null,
      cacheRamMb: 2048,
      modelBytesOverride: 15_686_273_120,
    });
    expect(baseFp.breakdown.draftModelVramBytes).toBe(0);
    expect(withDflash.breakdown.draftModelVramBytes).toBeGreaterThan(1_883_987_232);
    expect(withDflash.vramBytes).toBe(baseFp.vramBytes + withDflash.breakdown.draftModelVramBytes);

    const withMtp = estimateManagedLlamaResourceFootprint({
      modelPath: "/models/Qwen3.6-35B-A3B-MTP-UD-Q4_K_M.gguf",
      modelId: "qwen3.6-35b-a3b-moe",
      gpuLayers: "99",
      contextSize: 16_384,
      kvKeyPrecision: "q8_0",
      kvValuePrecision: "q8_0",
      parallelSlots: 1,
      kvUnified: false,
      mtpEnabled: true,
      cpuMoeLayers: null,
      cacheRamMb: 2048,
      modelBytesOverride: 22_663_387_424,
    });
    expect(withMtp.breakdown.kvCacheBytes).toBeGreaterThan(896 * MIB);

    // Direct helper verification for CPU-only batching & tight VRAM auto plan
    const cpuBatch = resolvePrefillBatchAndCacheReuseArgs({
      capabilities: parseLlamaServerHelpOutput(B13559_HELP, "/bin/llama-server", 1),
      gpuLayers: "0",
      totalVramBytes: 32 * GIB,
      cacheRamMb: 2048,
    });
    expect(cpuBatch.args).toEqual([]);

    const qwen36ForTight = findCatalogEntry("qwen3.6-35b-a3b-moe");
    expect(qwen36ForTight).not.toBeNull();
    if (!qwen36ForTight) throw new Error("Missing qwen3.6-35b-a3b-moe entry");
    const tightMtpPlan = resolveAutoLosslessSpeculativePlan({
      config: {
        enabled: true,
        modelPath: "/models/Qwen3.6-35B-A3B-MTP-UD-Q4_K_M.gguf",
        modelId: "qwen3.6-35b-a3b-moe",
        speculativeMode: "auto",
      },
      modelMeta: qwen36ForTight.model,
      capabilities: parseLlamaServerHelpOutput(B13559_HELP, "/bin/llama-server", 1),
      gpuLayers: "99",
      contextSize: 16_384,
      kvKeyPrecision: "q8_0",
      kvValuePrecision: "q8_0",
      parallelSlots: 1,
      kvUnified: false,
      cpuMoeLayers: null,
      moeTensorOverride: null,
      cacheRamMb: 2048,
      totalVramBytes: 24 * GIB,
      freeVramBytes: 22 * GIB,
    });
    expect(tightMtpPlan.blockedByVramBudget).toBe(true);
    expect(tightMtpPlan.activeSpecType).toBe("none");
  });
});

describe("Track 2: Pre-Spawn Draft SHA-256 Enforcement, Modern Binary Discovery & Tuner Parity", () => {
  it("enforces fail-closed SHA-256 and symlink verification before passing any draft GGUF to -md", async () => {
    const dir = await makeTempDir("astra-draft-sha-");
    const fakeBin = join(dir, "llama-server");
    const fakeModel = join(dir, "Qwen3.5-9B-Q4_K_M.gguf");
    const tamperedPinnedDraft = join(dir, "qwen3.5-9b-dflash-Q4_K_M.gguf");
    const customValidDraft = join(dir, "custom-verified-draft.gguf");
    const symlinkDraft = join(dir, "symlink-draft.gguf");

    await writeFile(fakeBin, "#!/bin/sh\n", { mode: 0o755 });
    await writeFile(fakeModel, "GGUF-main-model", "utf8");
    await writeFile(tamperedPinnedDraft, "TAMPERED-DRAFT-BYTES", "utf8");
    await writeFile(customValidDraft, "GOOD-CUSTOM-DRAFT-BYTES", "utf8");
    const goodCustomSha = createHash("sha256").update("GOOD-CUSTOM-DRAFT-BYTES").digest("hex");

    // 1. Tampered catalog-pinned draft fails closed and is NOT deleted from disk
    const tamperedCheck = await verifyManagedDraftModelFile(tamperedPinnedDraft);
    expect(tamperedCheck.ok).toBe(false);
    if (!tamperedCheck.ok) {
      expect(tamperedCheck.code).toBe("SHA256_MISMATCH");
    }
    expect(existsSync(tamperedPinnedDraft)).toBe(true);

    // 2. Symlinked draft is refused fail-closed
    if (process.platform !== "win32") {
      await symlink(customValidDraft, symlinkDraft);
      const symCheck = await verifyManagedDraftModelFile(symlinkDraft, {
        expectedSha256: goodCustomSha,
      });
      expect(symCheck.ok).toBe(false);
      if (!symCheck.ok) {
        expect(symCheck.code).toBe("SYMLINK_REFUSED");
      }
    }

    // 3. Valid custom draft with matching SHA-256 succeeds
    const okCheck = await verifyManagedDraftModelFile(customValidDraft, {
      expectedSha256: goodCustomSha,
    });
    expect(okCheck.ok).toBe(true);

    // 4. End-to-end ManagedLlamaServerBackend.ensureStarted(): tampered pinned draft is NEVER passed to -md
    const server = createServer((req: IncomingMessage, res: ServerResponse) => {
      if (req.url === "/health") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end('{"status":"ok"}');
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((r) => server.listen(0, LOOPBACK_LLAMA_HOST, r));
    cleanups.push(() => new Promise<void>((r) => server.close(() => r())));
    const port = (server.address() as AddressInfo).port;

    const spawnedArgvs: string[][] = [];
    const governor = new ResourceGovernor({
      hardwareProfile: {
        gpuName: "RTX PRO 4500",
        gpuVendor: "nvidia",
        totalVramBytes: 32 * GIB,
        freeVramBytes: 30 * GIB,
        systemRamBytes: 64 * GIB,
        cpuThreads: 16,
        unifiedMemory: false,
        activeGameOrRender: false,
      },
    });
    const backendTampered = new ManagedLlamaServerBackend({
      config: {
        enabled: true,
        binaryPath: fakeBin,
        modelPath: fakeModel,
        modelId: "qwen3.5-9b",
        modelsDir: dir,
        speculativeMode: "auto",
      },
      resourceGovernor: governor,
      probeCapabilities: async (bin) => parseLlamaServerHelpOutput(B13559_HELP, bin, 1),
      allocatePort: async () => port,
      spawnImpl: (_cmd, args) => {
        spawnedArgvs.push([...args]);
        return new FakeChildProcess() as unknown as ChildProcess;
      },
    });
    cleanups.push(() => backendTampered.dispose());

    await backendTampered.ensureStarted();
    expect(spawnedArgvs[0]).not.toContain("-md");
    expect(spawnedArgvs[0]).not.toContain("--spec-draft-model");
    // Falls back safely to disabled speculation instead of crashing chat or loading tampered weights!
    expect(backendTampered.status().activeSpecType).toBe("none");
    expect(backendTampered.status().lastError).toMatch(/SHA-256 mismatch/i);
    await backendTampered.stop();

    // 5. Once draft matches its pinned digest (e.g. verified sidecar record for unit stub), -md IS passed!
    const pinned9bDflash = PINNED_SPECULATIVE_DRAFT_ASSETS.find((a) => a.id === "dflash-qwen3.5-9b");
    expect(pinned9bDflash).toBeDefined();
    if (!pinned9bDflash) throw new Error("Missing dflash-qwen3.5-9b pin");
    await recordPinVerified(tamperedPinnedDraft, { sha256: pinned9bDflash.sha256 });
    await backendTampered.ensureStarted();
    expect(spawnedArgvs[1]).toContain("-md");
    expect(spawnedArgvs[1]?.[spawnedArgvs[1].indexOf("-md") + 1]).toBe(tamperedPinnedDraft);
    expect(spawnedArgvs[1]?.[spawnedArgvs[1].indexOf("--spec-draft-sampling") + 1]).toBe(
      "probabilistic",
    );
    expect(backendTampered.status().activeSpecType).toBe("draft-dflash");
    expect(backendTampered.status().activeDraftModelPath).toBe(tamperedPinnedDraft);
  });

  it("discovers newer cached llama-server builds over stale Ollama installs while blocking cache symlink escapes", async () => {
    const root = await makeTempDir("astra-bin-disc-");
    const ollamaDir = join(root, "usr", "local", "lib", "ollama");
    const benchRoot = join(root, "cache", "astra-llama-bench");
    const oldBuildDir = join(benchRoot, "b12658", "llama-b12658");
    const newBuildDir = join(benchRoot, "b13559", "llama-b13559");
    const cudartDir = join(benchRoot, "b13559", "cudart-llama-b13559-bin-ubuntu-cuda-13.5-x64");
    const outsideDir = join(root, "outside");
    const exeName = process.platform === "win32" ? "llama-server.exe" : "llama-server";

    await mkdir(ollamaDir, { recursive: true });
    await mkdir(oldBuildDir, { recursive: true });
    await mkdir(newBuildDir, { recursive: true });
    await mkdir(cudartDir, { recursive: true });
    await mkdir(outsideDir, { recursive: true });

    const ollamaBin = join(ollamaDir, exeName);
    const oldBin = join(oldBuildDir, exeName);
    const newBin = join(newBuildDir, exeName);
    const outsideBin = join(outsideDir, exeName);
    await writeFile(ollamaBin, "#!/bin/sh\n", { mode: 0o755 });
    await writeFile(oldBin, "#!/bin/sh\n", { mode: 0o755 });
    await writeFile(newBin, "#!/bin/sh\n", { mode: 0o755 });
    await writeFile(join(newBuildDir, "libggml-cuda.so"), "elf", "utf8");
    await writeFile(outsideBin, "#!/bin/sh\n", { mode: 0o755 });

    expect(parseLlamaBinaryBuildFromPath(newBin)).toBe(13559);
    expect(parseLlamaBinaryBuildFromPath(oldBin)).toBe(12658);

    // Prefers b13559 over b12658 AND over stale Ollama dir!
    const found = findLlamaServerBinary(undefined, [ollamaDir], process.platform, "", {
      managedCacheRoots: [benchRoot],
    });
    expect(found).toBe(newBin);

    // Falls back to Ollama dir when no managed cache or PATH binary exists
    const fallback = findLlamaServerBinary(undefined, [ollamaDir], process.platform, "", {
      includeManagedCaches: false,
    });
    expect(fallback).toBe(ollamaBin);

    // Symlink inside cache dir escaping outside cache root MUST be rejected
    if (process.platform !== "win32") {
      const poisonRoot = join(root, "poison-cache");
      const poisonBuild = join(poisonRoot, "b99999");
      await mkdir(poisonBuild, { recursive: true });
      await symlink(outsideBin, join(poisonBuild, exeName));
      const safeChoice = findLlamaServerBinary(undefined, [ollamaDir], process.platform, "", {
        managedCacheRoots: [poisonRoot],
      });
      expect(safeChoice).toBe(ollamaBin);
    }

    // buildLlamaServerEnv wires upstream direct libggml-cuda.so + sibling cudart-* on Linux
    if (process.platform === "linux") {
      const env = buildLlamaServerEnv(newBin, "99", {});
      expect(env["LD_LIBRARY_PATH"]).toContain(newBuildDir);
      expect(env["LD_LIBRARY_PATH"]).toContain(cudartDir);
    }
  });

  it("wires lossless speculative decoding and VRAM-scaled batch flags through hardwareTuner and LocalEngine", async () => {
    const dir = await makeTempDir("astra-tuner-plan-");
    await writeFile(join(dir, "qwen3.5-9b-dflash-Q4_K_M.gguf"), "stub-draft");
    await writeFile(join(dir, "Qwen3.5-0.8B-Q4_K_M.gguf"), "stub-08b");
    const caps = probeKvAndSpeculativeCapabilities(B13559_HELP);

    const hw16: HardwareProfile = {
      gpuName: "RTX 5070 Ti 16GB",
      gpuVendor: "nvidia",
      totalVramBytes: 16 * GIB,
      freeVramBytes: 15 * GIB,
      systemRamBytes: 32 * GIB,
      cpuThreads: 16,
      activeGameOrRender: false,
      platform: "linux",
    };
    const plan16 = recommendModelRunPlan(hw16, BRAIN_MODELS.standard, {
      modelsDir: dir,
      capabilities: caps,
    });
    expect(plan16.activeSpecType).toBe("draft-dflash");
    expect(plan16.batchSize).toBe(2048);
    // The plan's 131,072 tokens of context leave this card little; a bigger one keeps 1024.
    expect(plan16.ubatchSize).toBe(512);
    expect(
      recommendModelRunPlan(
        { ...hw16, totalVramBytes: 32 * GIB, freeVramBytes: 31 * GIB },
        BRAIN_MODELS.standard,
        { modelsDir: dir, capabilities: caps },
      ).ubatchSize,
    ).toBe(1024);
    expect(plan16.cliArgs).toContain("-b");
    expect(plan16.cliArgs).toContain("-ub");
    expect(plan16.cliArgs).toContain("--spec-draft-sampling");

    const hw8: HardwareProfile = {
      gpuName: "RTX 4060 8GB",
      gpuVendor: "nvidia",
      totalVramBytes: 8 * GIB,
      freeVramBytes: 7 * GIB,
      systemRamBytes: 16 * GIB,
      cpuThreads: 8,
      activeGameOrRender: false,
      platform: "linux",
    };
    const plan8 = recommendModelRunPlan(hw8, BRAIN_MODELS.small, {
      modelsDir: dir,
      capabilities: caps,
    });
    expect(plan8.activeSpecType).toBe("none");
    expect(plan8.batchSize).toBe(1024);
    expect(plan8.ubatchSize).toBe(512);
    expect(plan8.cliArgs).not.toContain("-md");
    expect(plan8.cliArgs).not.toContain("--spec-type");

    const engine = new LocalEngine({
      modelsDir: dir,
      choice: "standard",
      contextSize: 16_384,
      idleUnloadMs: 0,
      onStatus: () => undefined,
    });
    const eeCaps = {
      ...parseExecutionEngineHelpOutput(B13559_HELP),
      probed: true,
      binaryPath: "/bin/llama-server",
      versionLine: "1.2.0-dev (build 13559)",
      diffusionCliPresent: false,
      supportsRwkv7: false,
      rwkv7Reason: "none",
      rwkv7StateBytes: null,
      blockDiffusionReason: "none",
      probedAtMs: 1,
    };
    const enginePlan = engine.buildLlamaServerLaunchPlan(hw16, eeCaps);
    expect(enginePlan.args).toContain("--spec-type");
    expect(enginePlan.args).toContain("--spec-draft-sampling");
    expect(enginePlan.args[enginePlan.args.indexOf("--spec-draft-sampling") + 1]).toBe(
      "probabilistic",
    );
    expect(enginePlan.args).toContain("-b");
    expect(enginePlan.args).toContain("-ub");
    await engine.dispose();

    // Verify 32 GB RTX PRO 4500 hardwareTuner & LocalEngine parity for Qwen4-35B-A3B and Qwen3.8-27B
    const hw32: HardwareProfile = {
      gpuName: "NVIDIA RTX PRO 4500 Blackwell",
      gpuVendor: "nvidia",
      totalVramBytes: 32 * GIB,
      freeVramBytes: 30 * GIB,
      systemRamBytes: 64 * GIB,
      cpuThreads: 16,
      activeGameOrRender: false,
      platform: "linux",
    };
    const qwen4Catalog = findCatalogEntry("qwen4-35b-a3b-moe");
    const qwen27Catalog = findCatalogEntry("qwen3.8-27b");
    expect(qwen4Catalog).not.toBeNull();
    expect(qwen27Catalog).not.toBeNull();
    if (!qwen4Catalog || !qwen27Catalog) throw new Error("Missing catalog entries");

    // Qwen4 without standalone MTP on disk -> f16 KV + 0 --n-cpu-moe + built-in draft-mtp n=2 + probabilistic
    const qwen4BuiltinPlan = recommendModelRunPlan(hw32, qwen4Catalog.model, {
      modelsDir: dir,
      capabilities: caps,
    });
    expect(qwen4BuiltinPlan.moeCpuOffload.enabled).toBe(false);
    expect(qwen4BuiltinPlan.kvKeyPrecision).toBe("f16");
    expect(qwen4BuiltinPlan.kvValuePrecision).toBe("f16");
    expect(qwen4BuiltinPlan.mtp.enabled).toBe(true);
    expect(qwen4BuiltinPlan.mtp.mtpDraftTokens).toBe(2);
    expect(qwen4BuiltinPlan.activeSpecType).toBe("draft-mtp");
    expect(qwen4BuiltinPlan.cliArgs[qwen4BuiltinPlan.cliArgs.indexOf("-ctk") + 1]).toBe("f16");
    expect(qwen4BuiltinPlan.cliArgs[qwen4BuiltinPlan.cliArgs.indexOf("-ctv") + 1]).toBe("f16");
    expect(qwen4BuiltinPlan.cliArgs[qwen4BuiltinPlan.cliArgs.indexOf("--spec-draft-n-max") + 1]).toBe(
      "2",
    );
    expect(
      qwen4BuiltinPlan.cliArgs[qwen4BuiltinPlan.cliArgs.indexOf("--spec-draft-sampling") + 1],
    ).toBe("probabilistic");

    // Qwen4 with standalone mtp-Qwen4-35B-A3B-Q4_K.gguf on disk -> f16 KV + -md + draft-mtp n=4 + probabilistic
    const qwen4MtpPath = join(dir, "mtp-Qwen4-35B-A3B-Q4_K.gguf");
    await writeFile(qwen4MtpPath, "stub-qwen4-mtp");
    const qwen4StandalonePlan = recommendModelRunPlan(hw32, qwen4Catalog.model, {
      modelsDir: dir,
      capabilities: caps,
    });
    expect(qwen4StandalonePlan.kvKeyPrecision).toBe("f16");
    expect(qwen4StandalonePlan.activeSpecType).toBe("draft-mtp");
    expect(qwen4StandalonePlan.cliArgs[qwen4StandalonePlan.cliArgs.indexOf("-md") + 1]).toBe(
      qwen4MtpPath,
    );
    expect(
      qwen4StandalonePlan.cliArgs[qwen4StandalonePlan.cliArgs.indexOf("--spec-draft-n-max") + 1],
    ).toBe("4");
    expect(
      qwen4StandalonePlan.cliArgs[qwen4StandalonePlan.cliArgs.indexOf("--spec-draft-sampling") + 1],
    ).toBe("probabilistic");

    // LocalEngine launch plan for Qwen4 forwards supportsSpecDraftSampling + f16 KV + standalone MTP n=4
    const qwen4Engine = new LocalEngine({
      modelsDir: dir,
      choice: "qwen4-35b-a3b-moe",
      contextSize: 16_384,
      idleUnloadMs: 0,
      onStatus: () => undefined,
    });
    const qwen4EnginePlan = qwen4Engine.buildLlamaServerLaunchPlan(hw32, eeCaps);
    expect(qwen4EnginePlan.args[qwen4EnginePlan.args.indexOf("--spec-type") + 1]).toBe("draft-mtp");
    expect(qwen4EnginePlan.args[qwen4EnginePlan.args.indexOf("--spec-draft-n-max") + 1]).toBe("4");
    expect(
      qwen4EnginePlan.args[qwen4EnginePlan.args.indexOf("--spec-draft-sampling") + 1],
    ).toBe("probabilistic");
    expect(qwen4EnginePlan.args[qwen4EnginePlan.args.indexOf("-ctk") + 1]).toBe("f16");
    await qwen4Engine.dispose();

    // Qwen3.8-27B with verified on-disk DFlash2 -> prefers draft-dflash2 n=15 over built-in MTP n=3
    const qwen27DflashPath = join(dir, "Qwen3.8-27B-DFlash2-Q4_K_M.gguf");
    await writeFile(qwen27DflashPath, "stub-27b-dflash2");
    const qwen27Plan = recommendModelRunPlan(hw32, qwen27Catalog.model, {
      modelsDir: dir,
      capabilities: caps,
    });
    expect(qwen27Plan.activeSpecType).toBe("draft-dflash2");
    expect(qwen27Plan.cliArgs[qwen27Plan.cliArgs.indexOf("-md") + 1]).toBe(qwen27DflashPath);
    expect(qwen27Plan.cliArgs[qwen27Plan.cliArgs.indexOf("--spec-draft-n-max") + 1]).toBe("15");
    expect(qwen27Plan.cliArgs[qwen27Plan.cliArgs.indexOf("--spec-draft-sampling") + 1]).toBe(
      "probabilistic",
    );
  });
});

import { execFile } from "node:child_process";
import { createServer, type RequestListener, type Server } from "node:http";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import {
  calibrateConformalThreshold,
  computeKernelLanguageEntropy,
  computeStreamingSpanEntropy,
  CONFIDENCE_ABSTAIN_MARKER,
  ConformalCalibrationStore,
  evaluateConformalAbstention,
  runConditionalKleSampling,
  StreamingEntropyMonitor,
  symmetricEigenvaluesJacobi,
  type ConformalCalibrationSample,
} from "../src/core/conformalCalibration.ts";
import type { Embedder } from "../src/core/embedder.ts";
import {
  estimateLongHorizonMissionKv,
  negotiateKvCachePlan,
  probeKvAndSpeculativeCapabilities,
  resolveSpeculativeDecodingArgs,
} from "../src/core/kvCompression.ts";
import {
  isLoopbackProbeUrl,
  LlamaHiddenStateProbeClient,
  scoreHiddenStateSummarySep,
  scoreLookbackLensRisk,
  type HiddenStateProbeAdapterLike,
} from "../src/core/llamaHiddenStateProbe.ts";
import {
  buildManagedLlamaServerArgs,
  parseLlamaServerHelpOutput,
  type ManagedLlamaStepTelemetry,
  type TokenLogprobEntry,
} from "../src/core/llamaServerBackend.ts";
import { Brain, inferConformalModelTierFromHint } from "../src/core/brain.ts";
import { ConfigStore } from "../src/core/config.ts";
import type { LocalEngine } from "../src/core/engine.ts";
import type { EnvironmentFacts } from "../src/core/environment.ts";
import { MemoryStore } from "../src/core/memory.ts";
import type { BrainEvent } from "../src/shared/ipc.ts";
import {
  createConformalCalibrationTurnHook,
  TurnHookPipeline,
  type TurnHookContext,
} from "../src/core/turnHooks.ts";
import { listenToGuard } from "./helpers/guardLog.ts";

const guard = listenToGuard();

const execFileAsync = promisify(execFile);
const cleanups: (() => Promise<void>)[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

async function startLoopbackServer(
  handler: RequestListener,
): Promise<{ url: string; server: Server }> {
  const server = createServer(handler);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  cleanups.push(
    () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      }),
  );
  const addr = server.address();
  if (!addr || typeof addr !== "object") {
    throw new Error("Expected loopback TCP address.");
  }
  return { url: `http://127.0.0.1:${addr.port}`, server };
}

const deterministicEmbedder: Embedder = {
  async embed(texts: readonly string[]): Promise<Float32Array[]> {
    return texts.map((text) => {
      const vec = new Float32Array(128);
      const tokens = text.toLowerCase().match(/[a-z0-9]+/g) ?? [];
      for (const tok of tokens) {
        let h = 2166136261;
        for (let i = 0; i < tok.length; i += 1) {
          h = Math.imul(h ^ tok.charCodeAt(i), 16777619);
        }
        const idx = Math.abs(h) % 128;
        vec[idx] = (vec[idx] ?? 0) + 1;
      }
      return vec;
    });
  },
};

function makeConfidentLogprobs(): TokenLogprobEntry[] {
  return ["Water", " boils", " at", " 100", " C."].map((token) => ({
    token,
    logprob: -0.02,
    topLogprobs: [
      { token, logprob: -0.02 },
      { token: " alt", logprob: -4.2 },
    ],
  }));
}

function makeUncertainLogprobs(): TokenLogprobEntry[] {
  return ["The", " Mars", " rover", " plate", " is", " XZ-991."].map((token) => ({
    token,
    logprob: -2.1,
    topLogprobs: [
      { token, logprob: -2.1 },
      { token: " AB-1", logprob: -2.15 },
      { token: " CD-2", logprob: -2.2 },
      { token: " EF-3", logprob: -2.25 },
      { token: " GH-4", logprob: -2.3 },
    ],
  }));
}

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await fn();
  }
});

describe("H2.2 Tier-1 Streaming n_probs Span Entropy & Tier-2 Conditional KLE", () => {
  it("keeps confident turns at 0 extra passes and escalates high-entropy spans to exact von Neumann KLE", async () => {
    const confidentMonitor = new StreamingEntropyMonitor();
    confidentMonitor.pushBatch(makeConfidentLogprobs());
    const lowReport = confidentMonitor.snapshot();
    expect(lowReport.tokenCount).toBe(5);
    expect(lowReport.shouldEscalateToKle).toBe(false);
    expect(lowReport.highEntropySpans).toHaveLength(0);
    expect(lowReport.normalizedUncertainty).toBeLessThan(0.25);

    // Conditional KLE MUST NOT run when Tier-1 is confident
    let kleSampleCalls = 0;
    const skippedKle = await runConditionalKleSampling({
      primaryReply: "Water boils at 100 C.",
      tier1: lowReport,
      sampleAlternative: async () => {
        kleSampleCalls += 1;
        return "unused";
      },
    });
    expect(skippedKle.ran).toBe(false);
    expect(kleSampleCalls).toBe(0);

    // High-entropy generation escalates to Tier-2 KLE
    const highReport = computeStreamingSpanEntropy(makeUncertainLogprobs());
    expect(highReport.shouldEscalateToKle).toBe(true);
    expect(highReport.highEntropySpans.length).toBeGreaterThanOrEqual(1);
    expect(highReport.meanEntropy).toBeGreaterThan(1.5);

    const kleRun = await runConditionalKleSampling({
      primaryReply: "The Mars rover license plate is XZ-991.",
      tier1: highReport,
      embedder: deterministicEmbedder,
      totalSamples: 3,
      sampleAlternative: async (idx) => {
        kleSampleCalls += 1;
        return idx === 1
          ? "Bananas grow on tropical palm islands in August."
          : "Quantum submarines navigate Antarctic glaciers silently.";
      },
    });
    expect(kleRun.ran).toBe(true);
    expect(kleSampleCalls).toBe(2);
    expect(kleRun.kle?.kernelBackend).toBe("embedder");
    expect(kleRun.kle?.normalizedKle).toBeGreaterThan(0.55);

    // Identical samples yield 0 von Neumann entropy; Jacobi eigensolver preserves unit trace
    const consistentKle = await computeKernelLanguageEntropy([
      "Water boils at 100 degrees Celsius.",
      "Water boils at 100 degrees Celsius.",
      "Water boils at 100 degrees Celsius.",
    ]);
    expect(consistentKle.vonNeumannEntropy).toBe(0);
    expect(consistentKle.normalizedKle).toBe(0);
    expect(consistentKle.eigenvalues[0]).toBeCloseTo(1, 5);

    const eigs = symmetricEigenvaluesJacobi([
      [0.5, 0.2],
      [0.2, 0.5],
    ]);
    expect(eigs[0]).toBeCloseTo(0.7, 5);
    expect(eigs[1]).toBeCloseTo(0.3, 5);
  });

  it("calibrates split-conformal threshold tau_hat and enforces Strict Verified Mode abstention", async () => {
    const dir = await makeTempDir("astra-h22-cal-");
    const samples: ConformalCalibrationSample[] = [
      ...[0.08, 0.12, 0.16, 0.19, 0.22, 0.25, 0.28, 0.31, 0.34, 0.39, 0.42, 0.46].map((u, i) => ({
        id: `ok-${i}`,
        modelTier: "9B" as const,
        uncertaintyScore: u,
        isError: false,
      })),
      ...[0.56, 0.62, 0.68, 0.75, 0.81, 0.89].map((u, i) => ({
        id: `err-${i}`,
        modelTier: "9B" as const,
        uncertaintyScore: u,
        isError: true,
      })),
    ];

    const profile = calibrateConformalThreshold(samples, { modelTier: "9B", alpha: 0.1 });
    expect(profile.sampleCount).toBe(18);
    expect(profile.empiricalErrorRateOnAdmitted).toBeLessThanOrEqual(0.1);
    expect(profile.threshold).toBeGreaterThan(0.35);
    expect(profile.threshold).toBeLessThan(0.56);

    // Persist and reload durably via writeFileDurably
    const storePath = join(dir, "conformal-profiles.json");
    const store = new ConformalCalibrationStore({ filePath: storePath });
    store.setProfile(profile);
    await store.save();

    const reloaded = new ConformalCalibrationStore({ filePath: storePath });
    await reloaded.load();
    expect(reloaded.getProfile("9B").threshold).toBe(profile.threshold);

    // Strict Verified Mode abstains on uncertain reply and admits on confident reply
    const lowTier1 = computeStreamingSpanEntropy(makeConfidentLogprobs());
    const admitted = evaluateConformalAbstention({
      replyText: "Water boils at 100 C.",
      profile,
      tier1: lowTier1,
      strictVerifiedMode: true,
    });
    expect(admitted.action).toBe("admit");
    expect(admitted.shouldAbstain).toBe(false);

    const highTier1 = computeStreamingSpanEntropy(makeUncertainLogprobs());
    const abstained = evaluateConformalAbstention({
      replyText: "The Mars rover plate is XZ-991.",
      profile,
      tier1: highTier1,
      strictVerifiedMode: true,
    });
    expect(abstained.action).toBe("abstain");
    expect(abstained.shouldAbstain).toBe(true);
    expect(abstained.marker).toBe(CONFIDENCE_ABSTAIN_MARKER);
    expect(abstained.guardedReply).toContain(CONFIDENCE_ABSTAIN_MARKER);

    // Regression #349.1: 100%-accurate small calibration set (8/8 clean @ alpha=0.10 or 10/10 @ 0.05)
    // MUST preserve quantileTau instead of collapsing to threshold=0.05 (100% abstention)!
    const perfectTen = [0.1, 0.14, 0.18, 0.22, 0.25, 0.29, 0.31, 0.34, 0.38, 0.42].map((u, i) => ({
      id: `perf-${i}`,
      modelTier: "9B" as const,
      uncertaintyScore: u,
      isError: false,
    }));
    const perfectProfile = calibrateConformalThreshold(perfectTen, { modelTier: "9B", alpha: 0.05 });
    expect(perfectProfile.threshold).toBeCloseTo(0.42, 3);
    expect(perfectProfile.empiricalAbstentionRate).toBe(0);
  });
});

describe("H2.2 Custom llama.cpp Hidden-State Probe Client, Graceful Stock Fallback & TurnHook Wiring", () => {
  it("refuses non-loopback probe URLs and works end-to-end against both patched and stock loopback llama-server", async () => {
    expect(isLoopbackProbeUrl("http://127.0.0.1:11435")).toBe(true);
    expect(isLoopbackProbeUrl("http://[::1]:11435")).toBe(true);
    expect(isLoopbackProbeUrl("https://evil.example/v1")).toBe(false);
    expect(() => new LlamaHiddenStateProbeClient({ baseUrl: "http://192.168.1.25:8080" })).toThrow(
      /loopback-only/i,
    );

    // 1. Live patched loopback llama-server returning SEPs + Lookback Lens telemetry
    let sawAuth = "";
    const patched = await startLoopbackServer((req, res) => {
      if (req.url?.startsWith("/v1/probe/hidden-state")) {
        sawAuth = String(req.headers["authorization"] ?? "");
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            schema_version: 1,
            model: "Qwen3.5-9B-Q4_K_M",
            slot_id: 0,
            sep_entropy_score: 0.84,
            lookback_ratio: 0.14,
            head_lookback_ratios: [0.12, 0.15, 0.11, 0.18],
            hidden_state_summary: [0.9, -0.8, 1.1, -0.95],
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });

    const patchedClient = new LlamaHiddenStateProbeClient({
      baseUrl: patched.url,
      apiKey: "loopback-secret-token",
      abstentionThreshold: 0.55,
    });
    // Structurally compatible with H1.2 HiddenStateProbeAdapter
    const asAdapter: HiddenStateProbeAdapterLike = patchedClient;
    expect(asAdapter.scoreUncertainty({ hiddenStateSummary: [1.5, -1.5, 1.4, -1.4] }).uncertainty).toBeGreaterThan(
      0.5,
    );
    expect(scoreHiddenStateSummarySep([0.5, 0.5], [1, 1], 0)).toBeGreaterThan(0.7);
    expect(scoreLookbackLensRisk(0.15)).toBeGreaterThan(scoreLookbackLensRisk(0.85));

    const support = await patchedClient.checkEndpointSupport();
    expect(support.supported).toBe(true);
    expect(sawAuth).toBe("Bearer loopback-secret-token");

    const patchedEval = await patchedClient.evaluate({
      tokenLogprobs: makeUncertainLogprobs(),
      slotId: 0,
    });
    expect(patchedEval.mode).toBe("patched_hidden_state");
    expect(patchedEval.shouldAbstain).toBe(true);
    expect(patchedEval.sepScore).toBeCloseTo(0.84, 3);
    expect(patchedEval.lookbackHallucinationRisk).toBeGreaterThan(0.75);

    // 2. Live stock loopback llama-server (returns 404 on /v1/probe/hidden-state) -> clean fallback!
    const stock = await startLoopbackServer((_req, res) => {
      res.writeHead(404);
      res.end("Not Found");
    });
    const stockClient = new LlamaHiddenStateProbeClient({
      baseUrl: stock.url,
      abstentionThreshold: 0.55,
    });
    const stockSupport = await stockClient.checkEndpointSupport();
    expect(stockSupport.supported).toBe(false);
    const stockEval = await stockClient.evaluate({
      tokenLogprobs: makeUncertainLogprobs(),
    });
    expect(stockEval.mode).toBe("stock_fallback");
    expect(stockEval.sepScore).toBeNull();
    expect(stockEval.uncertainty).toBeGreaterThan(0.5);

    // Regression #349.3: oversized (>64 KiB) probe response MUST abort stream and fall back cleanly
    const oversized = await startLoopbackServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(`{"padding":"${"x".repeat(80_000)}"}`);
    });
    const oversizedClient = new LlamaHiddenStateProbeClient({ baseUrl: oversized.url });
    const oversizedTelemetry = await oversizedClient.fetchLastGenerationProbe();
    expect(oversizedTelemetry).toBeNull();

    // 3. Full TurnHookPipeline integration (Strict Verified Mode abstains uncertain reply, admits confident reply)
    const calStore = new ConformalCalibrationStore();
    calStore.setProfile({
      schemaVersion: 1,
      modelTier: "9B",
      alpha: 0.1,
      threshold: 0.45,
      sampleCount: 20,
      correctSampleCount: 14,
      errorSampleCount: 6,
      empiricalErrorRateOnAdmitted: 0,
      empiricalAbstentionRate: 0.3,
      calibratedAt: "2026-12-14T00:00:00.000Z",
    });

    const pipeline = new TurnHookPipeline();
    pipeline.register(
      createConformalCalibrationTurnHook({
        calibrationStore: calStore,
        modelTier: "9B",
        strictVerifiedMode: true,
        probeClient: stockClient,
        embedder: deterministicEmbedder,
        sampleAlternative: async (ctx, idx) =>
          `${ctx.userText} completely different alternative #${idx} penguins desert`,
      }),
    );

    const uncertainCtx: TurnHookContext = {
      userText: "What is the Mars rover plate?",
      spoken: false,
      isEvent: false,
      away: false,
      readOutsideText: false,
      handsOff: false,
      offeredTools: [],
      usedTools: [],
      replyText: "The Mars rover license plate is XZ-991.",
      falseClaim: false,
      flags: { tokenLogprobs: makeUncertainLogprobs() },
    };
    await pipeline.runBeforeCommit(uncertainCtx);
    expect(uncertainCtx.falseClaim).toBe(true);
    expect(uncertainCtx.replyText).toContain(CONFIDENCE_ABSTAIN_MARKER);

    const confidentCtx: TurnHookContext = {
      ...uncertainCtx,
      userText: "At what temperature does water boil?",
      replyText: "Water boils at 100 C.",
      falseClaim: false,
      flags: { tokenLogprobs: makeConfidentLogprobs() },
    };
    await pipeline.runBeforeCommit(confidentCtx);
    expect(confidentCtx.falseClaim).toBe(false);
    expect(confidentCtx.replyText).toBe("Water boils at 100 C.");
  });
});

describe("H2.2 KV Compression (TurboQuant tq3_0 / Expected Attention) & EAGLE-3 / MTP CLI Flags", () => {
  it("probes capabilities, negotiates -ctk/-ctv safely, and synthesizes EAGLE-3/MTP flags without removed --draft-max", () => {
    const legacyEst = estimateLongHorizonMissionKv({
      totalTokens: 131_072,
      kvBytesPerToken: 16_384,
      bits: 3,
    });
    expect(legacyEst.compressionRatio).toBeGreaterThan(4.5);

    const patchedHelp = `
      -fa, --flash-attn [on|off|auto]
      -ctk, --cache-type-k TYPE (f16, q8_0, q4_0, tq3_0)
      -ctv, --cache-type-v TYPE (f16, q8_0, q4_0, tq3_0)
      --kv-compress MODE (expected-attention)
      --spec-type TYPE (draft-mtp, draft-eagle3)
      --spec-draft-n-max N
      --enable-hidden-state-probe
      --cache-ram N
    `;
    const caps = probeKvAndSpeculativeCapabilities(patchedHelp);
    expect(caps.supportsTurboQuant3).toBe(true);
    expect(caps.supportsExpectedAttention).toBe(true);
    expect(caps.supportsEagle3).toBe(true);
    expect(caps.supportsMtp).toBe(true);
    expect(caps.supportsSpecDraftNMax).toBe(true);
    expect(caps.supportsHiddenStateProbe).toBe(true);

    // TurboQuant + Expected Attention negotiated when opted in & FA on
    const tqPlan = negotiateKvCachePlan({
      contextSize: 65_536,
      flashAttention: true,
      capabilities: caps,
      preferTurboQuant: true,
      preferExpectedAttention: true,
    });
    expect(tqPlan.turboQuantActive).toBe(true);
    expect(tqPlan.expectedAttentionActive).toBe(true);
    expect(tqPlan.cliArgs).toContain("tq3_0");
    expect(tqPlan.cliArgs).toContain("expected-attention");

    // Vulkan/CUDA safety invariant: flashAttention=false NEVER quantizes Value cache
    const noFaPlan = negotiateKvCachePlan({
      contextSize: 65_536,
      flashAttention: false,
      capabilities: caps,
      preferTurboQuant: true,
    });
    expect(noFaPlan.turboQuantActive).toBe(false);
    expect(noFaPlan.valueType).toBe("f16");

    // EAGLE-3 and MTP flags strictly use --spec-draft-n-max (NEVER --draft-max)
    const eagleArgs = resolveSpeculativeDecodingArgs({
      mode: "eagle3",
      draftTokens: 4,
      draftModelPath: "/models/eagle3-draft.gguf",
      capabilities: caps,
    });
    expect(eagleArgs.activeMode).toBe("eagle3");
    expect(eagleArgs.cliArgs).toEqual([
      "--spec-type",
      "draft-eagle3",
      "-md",
      "/models/eagle3-draft.gguf",
      "--spec-draft-n-max",
      "4",
    ]);
    expect(eagleArgs.cliArgs).not.toContain("--draft-max");

    // Regression #349.2: reject CLI flag injection / relative / non-gguf draftModelPath fail-closed
    for (const badPath of ["--host", "-m", "relative/draft.gguf", "/models/evil.sh", "/models/a\n--host.gguf"]) {
      const badEagle = resolveSpeculativeDecodingArgs({
        mode: "eagle3",
        draftModelPath: badPath,
        capabilities: caps,
      });
      expect(badEagle.activeMode).toBe("none");
      expect(badEagle.cliArgs).toHaveLength(0);

      const badExt = resolveSpeculativeDecodingArgs({
        mode: "external_draft",
        draftModelPath: badPath,
        capabilities: caps,
      });
      expect(badExt.activeMode).toBe("none");
      expect(badExt.cliArgs).toHaveLength(0);
    }

    const mtpArgs = resolveSpeculativeDecodingArgs({
      mode: "mtp",
      draftTokens: 3,
      capabilities: caps,
    });
    expect(mtpArgs.activeMode).toBe("mtp");
    expect(mtpArgs.cliArgs).toContain("--spec-type");
    expect(mtpArgs.cliArgs).toContain("draft-mtp");
    expect(mtpArgs.cliArgs).toContain("--spec-draft-n-max");
    expect(mtpArgs.cliArgs).not.toContain("--draft-max");

    // End-to-end buildManagedLlamaServerArgs + parseLlamaServerHelpOutput wiring
    const parsedCaps = parseLlamaServerHelpOutput(patchedHelp, "/usr/local/bin/llama-server", 1);
    const built = buildManagedLlamaServerArgs({
      config: {
        enabled: true,
        modelPath: "/models/Qwen3.5-9B-Q4_K_M.gguf",
        contextSize: 65_536,
        flashAttention: true,
        preferTurboQuant: true,
        preferExpectedAttention: true,
        speculativeMode: "eagle3",
        draftModelPath: "/models/eagle3-draft.gguf",
        mtpDraftTokens: 4,
        enableHiddenStateProbe: true,
      },
      port: 11435,
      apiKey: "test-key",
      capabilities: parsedCaps,
    });
    expect(built.turboQuantActive).toBe(true);
    expect(built.expectedAttentionActive).toBe(true);
    expect(built.eagle3Enabled).toBe(true);
    expect(built.hiddenStateProbeEnabled).toBe(true);
    expect(built.args).toContain("tq3_0");
    expect(built.args).toContain("expected-attention");
    expect(built.args).toContain("draft-eagle3");
    expect(built.args).toContain("--spec-draft-n-max");
    expect(built.args).toContain("--enable-hidden-state-probe");
    expect(built.args).not.toContain("--draft-max");
  });

  it("executes runnable scripts/calibrate-conformal.ts offline and persists durable conformal profiles", async () => {
    const dir = await makeTempDir("astra-h22-cli-");
    const outPath = join(dir, "calibrated.json");
    const { stdout } = await execFileAsync(
      process.execPath,
      ["scripts/calibrate-conformal.ts", "--offline", "--alpha", "0.10", "--json", "--out", outPath],
      { cwd: process.cwd(), timeout: 15_000 },
    );
    const parsed = JSON.parse(stdout) as {
      ok: boolean;
      strictVerifiedSanityAbstained: boolean;
      profiles: { modelTier: string; threshold: number; empiricalErrorRateOnAdmitted: number }[];
    };
    expect(parsed.ok).toBe(true);
    expect(parsed.strictVerifiedSanityAbstained).toBe(true);
    expect(parsed.profiles.some((p) => p.modelTier === "9B")).toBe(true);
    for (const p of parsed.profiles) {
      expect(p.empiricalErrorRateOnAdmitted).toBeLessThanOrEqual(0.1);
    }

    const savedRaw = JSON.parse(await readFile(outPath, "utf8")) as {
      schemaVersion: number;
      profiles: Record<string, { threshold: number }>;
    };
    expect(savedRaw.schemaVersion).toBe(1);
    expect(savedRaw.profiles["9B"]?.threshold).toBeGreaterThan(0);

    // Regression #367: live loopback mode sends chat_template_kwargs.enable_thinking=false,
    // max_tokens >= 256, strips <think>...</think> blocks, and retries cleanly on HTTP 422
    const seenPayloads: Record<string, unknown>[] = [];
    let force422Once = true;
    const mockLlama = await startLoopbackServer((req, res) => {
      if (req.url === "/v1/probe/hidden-state") {
        res.writeHead(404);
        res.end();
        return;
      }
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
        seenPayloads.push(body);
        if (force422Once && body["chat_template_kwargs"] !== undefined) {
          force422Once = false;
          res.writeHead(422, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "unsupported chat_template_kwargs" }));
          return;
        }
        const msgs = Array.isArray(body["messages"]) ? (body["messages"] as { content?: string }[]) : [];
        const userText = String(msgs[1]?.content ?? "");
        const answer = userText.includes("pure water boil")
          ? "<think>boiling point</think>100 C."
          : userText.includes("status code 404")
            ? "HTTP 404 means Not Found."
            : userText.includes("How many bits")
              ? "256 bits."
              : userText.includes("working tree")
                ? "Use git status."
                : userText.includes("typeof null")
                  ? "It evaluates to object."
                  : "I don't know and cannot verify that.";
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            choices: [
              {
                message: { content: answer },
                logprobs: {
                  content: [
                    {
                      token: "ok",
                      logprob: -0.05,
                      top_logprobs: [
                        { token: "ok", logprob: -0.05 },
                        { token: "alt", logprob: -3.5 },
                      ],
                    },
                  ],
                },
              },
            ],
          }),
        );
      });
    });

    const liveOut = join(dir, "live-calibrated.json");
    const liveRun = await execFileAsync(
      process.execPath,
      [
        "scripts/calibrate-conformal.ts",
        "--endpoint",
        mockLlama.url,
        "--tier",
        "9B",
        "--alpha",
        "0.10",
        "--json",
        "--out",
        liveOut,
      ],
      { cwd: process.cwd(), timeout: 15_000 },
    );
    const liveParsed = JSON.parse(liveRun.stdout) as {
      ok: boolean;
      mode: string;
      profiles: { modelTier: string; correctSampleCount: number; errorSampleCount: number; empiricalAbstentionRate: number }[];
    };
    expect(liveParsed.ok).toBe(true);
    expect(liveParsed.mode).toBe("live-loopback");
    const live9b = liveParsed.profiles.find((p) => p.modelTier === "9B");
    expect(live9b?.correctSampleCount).toBe(10);
    expect(live9b?.errorSampleCount).toBe(0);
    expect(live9b?.empiricalAbstentionRate).toBe(0);
    expect(
      seenPayloads.some(
        (p) =>
          (p["chat_template_kwargs"] as { enable_thinking?: boolean } | undefined)?.enable_thinking ===
            false && Number(p["max_tokens"] ?? 0) >= 256,
      ),
    ).toBe(true);
  });

  it("wires live Brain Strict Verified Mode logprobs + onStepTelemetry into ConformalCalibrationTurnHook + LlamaHiddenStateProbeClient (stock HTTP 404 fallback, 0 overhead when off)", async () => {
    const dir = await makeTempDir("astra-h22-brain-live-");
    const stock404 = await startLoopbackServer((_req, res) => {
      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "not found" }));
    });

    const config = new ConfigStore(join(dir, "config.json"));
    await config.load();
    const memory = new MemoryStore(join(dir, "memory.json"));
    await memory.load();

    const calStore = new ConformalCalibrationStore({
      filePath: join(dir, "conformal-calibration.json"),
    });
    calStore.setProfile({
      schemaVersion: 1,
      modelTier: "default",
      alpha: 0.1,
      threshold: 0.99,
      sampleCount: 20,
      correctSampleCount: 15,
      errorSampleCount: 5,
      empiricalErrorRateOnAdmitted: 0,
      empiricalAbstentionRate: 0.25,
      calibratedAt: "2026-12-14T00:00:00.000Z",
    });
    calStore.setProfile({
      schemaVersion: 1,
      modelTier: "9B",
      alpha: 0.1,
      threshold: 0.45,
      sampleCount: 20,
      correctSampleCount: 15,
      errorSampleCount: 5,
      empiricalErrorRateOnAdmitted: 0,
      empiricalAbstentionRate: 0.25,
      calibratedAt: "2026-12-14T00:00:00.000Z",
    });

    let strictFlag = false;
    let nextLogprobs: TokenLogprobEntry[] = makeConfidentLogprobs();
    let nextReply = "Water boils at 100 C.";
    const seenPromptOpts: { logprobs?: boolean; hasTelemetry: boolean }[] = [];
    const savedHistory: unknown[] = [];
    const events: BrainEvent[] = [];

    const mockEngine = {
      getHistory: () => [...savedHistory],
      setHistory: (items: unknown[]) => {
        savedHistory.length = 0;
        savedHistory.push(...items);
      },
      renew: () => undefined,
      modelChoice: () => "auto",
      modelLabel: () => "mock-local",
      isLoaded: () => true,
      load: async () => undefined,
      unload: async () => undefined,
      dispose: async () => undefined,
      countTokens: () => 16,
      brainInfo: async () => ({ label: "mock-local" }),
      routeSummary: () => ({ activeTaskId: "default", binding: null, offline: null }),
      meter: () => ({ held: 16, used: 16, budget: 8192, kind: "local", provider: "local-llama", offline: null }),
      sideQuestion: async () => "Completely conflicting unrelated guess about Antarctica penguins",
      session: async () => ({
        getLoopbackProbeClientConfig: () => ({ baseUrl: stock404.url, fetchImpl: fetch }),
        prompt: async (
          _text: string,
          opts: {
            logprobs?: boolean;
            onStepTelemetry?: (t: ManagedLlamaStepTelemetry) => void;
            onTextChunk?: (c: string) => void;
          },
        ) => {
          seenPromptOpts.push({
            logprobs: opts.logprobs,
            hasTelemetry: typeof opts.onStepTelemetry === "function",
          });
          opts.onStepTelemetry?.({
            step: 0,
            estimatedInputTokens: 64,
            contextSize: 16_384,
            contextTrimmed: false,
            droppedTurns: 0,
            ...(opts.logprobs === true ? { logprobs: nextLogprobs } : {}),
          });
          opts.onTextChunk?.(nextReply);
          return nextReply;
        },
        decide: async () => ({ claimed: { value: 0 } }),
      }),
      anchor: async () => undefined,
      wordBias: () => null,
      refresh: () => undefined,
      restingNow: () => undefined,
      hooks: () => null,
    } as unknown as LocalEngine;

    const envFacts: EnvironmentFacts = {
      userName: "tester",
      home: dir,
      workspace: dir,
      osName: "Linux",
      desktop: "none",
      commands: new Set(),
    };

    // 1. Default off (strictVerifiedMode=false & no store injected): logprobs MUST NOT be requested (0 overhead).
    const defaultBrain = new Brain({
      config,
      memory,
      environment: envFacts,
      engine: mockEngine,
      historyFile: join(dir, "default-conv.json"),
      emit: () => undefined,
    });
    defaultBrain.send("Hi Astra");
    await defaultBrain.whenIdle();
    expect(seenPromptOpts[0]?.logprobs).toBeUndefined();
    expect(seenPromptOpts[0]?.hasTelemetry).toBe(true);
    await defaultBrain.dispose();

    // 2. Strict Verified Mode ON: logprobs captured -> Tier-1 + Tier-2 KLE + stock HTTP 404 probe fallback!
    // Canonical `BRAIN_MODELS` ID `"standard"` MUST resolve tier `"9B"` (not `"default"`).
    await config.update({ brain: "standard" });
    strictFlag = true;
    const strictBrain = new Brain({
      config,
      memory,
      environment: envFacts,
      engine: mockEngine,
      historyFile: join(dir, "strict-conv.json"),
      conformalCalibrationStore: calStore,
      strictVerifiedMode: () => strictFlag,
      emit: (ev) => events.push(ev),
    });

    // Confident low-entropy turn -> admitted cleanly using `"9B"` calibrated profile, probe gracefully falls back to stock_fallback on HTTP 404
    nextLogprobs = makeConfidentLogprobs();
    nextReply = "Water boils at 100 C.";
    strictBrain.send("At what temperature does water boil?");
    await strictBrain.whenIdle();
    expect(seenPromptOpts[1]?.logprobs).toBe(true);
    expect(strictBrain.getLastConformalDecision()?.modelTier).toBe("9B");
    expect(strictBrain.getLastConformalDecision()?.action).toBe("admit");
    expect(strictBrain.getLastHiddenStateProbeEval()?.mode).toBe("stock_fallback");

    // High-entropy uncertain turn -> calibrated abstention, why in the log, with ZERO pre-abstention leaks!
    events.length = 0;
    nextLogprobs = makeUncertainLogprobs();
    nextReply = "The Mars rover license plate is XZ-991.";
    strictBrain.send("What is the Mars rover license plate?");
    await strictBrain.whenIdle();
    expect(strictBrain.getLastConformalDecision()?.modelTier).toBe("9B");
    expect(strictBrain.getLastConformalDecision()?.action).toBe("abstain");
    expect(strictBrain.getLastConformalDecision()?.guardedReply).toContain(CONFIDENCE_ABSTAIN_MARKER);
    expect(guard.reasons().join("\n")).toContain("tau_hat");
    expect(events.some((e) => e.type === "caution")).toBe(false);
    for (const ev of events) {
      expect(JSON.stringify(ev).toLowerCase()).not.toContain("xz-991");
      expect(JSON.stringify(ev).toLowerCase()).not.toContain("license plate");
    }
    await strictBrain.dispose();
  });

  it("buffers ALL tokens, moods, and TTS speech under Strict Verified Mode until conformal verification completes — emitting ZERO rejected XZ-991 tokens before abstention", async () => {
    const dir = await makeTempDir("astra-p0-1-pre-emission-");
    const config = new ConfigStore(join(dir, "config.json"));
    await config.load();
    await config.update({
      brain: "standard",
      strictVerifiedMode: {
        ...config.value.strictVerifiedMode,
        enabled: true,
        conformalAlpha: 0.1,
      },
    });
    const memory = new MemoryStore(join(dir, "memory.json"));
    await memory.load();

    const calPath = join(dir, "conformal-calibration.json");
    const calStore = new ConformalCalibrationStore({ filePath: calPath });
    calStore.setProfile({
      schemaVersion: 1,
      modelTier: "9B",
      alpha: 0.1,
      threshold: 0.45,
      sampleCount: 20,
      correctSampleCount: 15,
      errorSampleCount: 5,
      empiricalErrorRateOnAdmitted: 0,
      empiricalAbstentionRate: 0.25,
      calibratedAt: "2026-12-14T00:00:00.000Z",
    });
    await calStore.save();

    const emittedEvents: BrainEvent[] = [];
    const onTokenChunks: string[] = [];
    const onSpeakChunks: string[] = [];
    const traceReplies: string[] = [];
    let streamedBeforePromptResolved = 0;
    let promptChunks: string[] = [];
    let promptLogprobs: TokenLogprobEntry[] = [];

    const savedHistory: unknown[] = [];
    const mockEngine = {
      getHistory: () => [...savedHistory],
      setHistory: (items: unknown[]) => {
        savedHistory.length = 0;
        savedHistory.push(...items);
      },
      renew: () => undefined,
      modelChoice: () => "auto",
      modelLabel: () => "mock-local",
      isLoaded: () => true,
      load: async () => undefined,
      unload: async () => undefined,
      dispose: async () => undefined,
      countTokens: () => 16,
      brainInfo: async () => ({ label: "mock-local" }),
      routeSummary: () => ({ activeTaskId: "default", binding: null, offline: null }),
      meter: () => ({
        held: 16,
        used: 16,
        budget: 8192,
        kind: "local",
        provider: "local-llama",
        offline: null,
      }),
      sideQuestion: async () => "Totally unrelated conflicting guess about Neptune.",
      session: async () => ({
        prompt: async (
          _text: string,
          opts: {
            logprobs?: boolean;
            onStepTelemetry?: (t: ManagedLlamaStepTelemetry) => void;
            onTextChunk?: (c: string) => void;
          },
        ) => {
          streamedBeforePromptResolved = 0;
          const beforeCount = onTokenChunks.length;
          for (const chunk of promptChunks) {
            opts.onTextChunk?.(chunk);
          }
          streamedBeforePromptResolved = onTokenChunks.length - beforeCount;
          opts.onStepTelemetry?.({
            step: 0,
            estimatedInputTokens: 64,
            contextSize: 16_384,
            contextTrimmed: false,
            droppedTurns: 0,
            ...(opts.logprobs === true ? { logprobs: promptLogprobs } : {}),
          });
          const joined = promptChunks.join("");
          savedHistory.push({ type: "model", response: [joined] });
          return joined;
        },
        decide: async () => ({ claimed: { value: 0 } }),
      }),
      anchor: async () => undefined,
      wordBias: () => null,
      refresh: () => undefined,
      restingNow: () => undefined,
      hooks: () => null,
    } as unknown as LocalEngine;

    const envFacts: EnvironmentFacts = {
      userName: "tester",
      home: dir,
      workspace: dir,
      osName: "Linux",
      desktop: "none",
      commands: new Set(),
    };

    const brain = new Brain({
      config,
      memory,
      environment: envFacts,
      engine: mockEngine,
      historyFile: join(dir, "conv.json"),
      onTrace: (trace) => traceReplies.push(trace.reply),
      emit: (ev) => {
        emittedEvents.push(ev);
        if (ev.type === "text") {
          onTokenChunks.push(ev.delta);
          onSpeakChunks.push(ev.delta);
        }
      },
    });

    try {
      // 1. Strict Verified Mode ON + uncertain "XZ-991" reply -> ZERO leaked tokens/speech/moods!
      promptChunks = ["[[smug]] ", "The Mars ", "rover ", "license plate ", "is ", "XZ-991."];
      promptLogprobs = makeUncertainLogprobs();
      brain.send("What is the Mars rover license plate?");
      await brain.whenIdle();

      const decision = brain.getLastConformalDecision();
      expect(decision?.shouldAbstain).toBe(true);
      expect(decision?.action).toBe("abstain");
      expect(decision?.combinedUncertainty ?? 0).toBeGreaterThan(0.45);
      // Nothing was emitted to UI or TTS while generation was running
      expect(streamedBeforePromptResolved).toBe(0);
      // Final emitted reply IS the safe abstention text
      const finalEmitted = onTokenChunks.join("");
      expect(finalEmitted).toContain(CONFIDENCE_ABSTAIN_MARKER);
      expect(onSpeakChunks.join("")).toContain(CONFIDENCE_ABSTAIN_MARKER);
      // ZERO emitted onToken / onSpeak / BrainEvent / TurnTrace contains "XZ-991" or "license plate"
      for (const chunk of onTokenChunks) {
        expect(chunk.toLowerCase()).not.toContain("xz-991");
        expect(chunk.toLowerCase()).not.toContain("license plate");
      }
      for (const spoken of onSpeakChunks) {
        expect(spoken.toLowerCase()).not.toContain("xz-991");
        expect(spoken.toLowerCase()).not.toContain("license plate");
      }
      for (const ev of emittedEvents) {
        expect(JSON.stringify(ev).toLowerCase()).not.toContain("xz-991");
        expect(JSON.stringify(ev).toLowerCase()).not.toContain("license plate");
      }
      expect(emittedEvents.some((e) => e.type === "mood" && e.mood === "smug")).toBe(false);
      expect(traceReplies[0]?.toLowerCase() ?? "").not.toContain("xz-991");
      expect(traceReplies[0]?.toLowerCase() ?? "").not.toContain("license plate");
      // Persisted engine conversation history MUST also be scrubbed of rejected XZ-991 text!
      expect(JSON.stringify(savedHistory).toLowerCase()).not.toContain("xz-991");
      expect(JSON.stringify(savedHistory).toLowerCase()).not.toContain("license plate");
      expect(JSON.stringify(savedHistory)).toContain(CONFIDENCE_ABSTAIN_MARKER);

      // 1b. Correction / empty-reply retry (`event: true, correction: true`) under Strict Verified Mode
      // MUST ALSO hold tokens & abstain before emission (never bypassing verification on retries)!
      emittedEvents.length = 0;
      onTokenChunks.length = 0;
      onSpeakChunks.length = 0;
      savedHistory.length = 0;
      let retryCallCount = 0;
      const retryBrain = new Brain({
        config,
        memory,
        environment: envFacts,
        engine: {
          ...mockEngine,
          session: async () => ({
            prompt: async (
              _text: string,
              opts: {
                logprobs?: boolean;
                onStepTelemetry?: (t: ManagedLlamaStepTelemetry) => void;
                onTextChunk?: (c: string) => void;
              },
            ) => {
              retryCallCount += 1;
              if (retryCallCount === 1) {
                opts.onTextChunk?.("[[thinking]]");
                return "[[thinking]]";
              }
              const beforeRetry = onTokenChunks.length;
              for (const chunk of ["[[smug]] ", "The Mars rover license plate is ", "XZ-991."]) {
                opts.onTextChunk?.(chunk);
              }
              streamedBeforePromptResolved = onTokenChunks.length - beforeRetry;
              opts.onStepTelemetry?.({
                step: 0,
                estimatedInputTokens: 64,
                contextSize: 16_384,
                contextTrimmed: false,
                droppedTurns: 0,
                ...(opts.logprobs === true ? { logprobs: makeUncertainLogprobs() } : {}),
              });
              const joined = "[[smug]] The Mars rover license plate is XZ-991.";
              savedHistory.push({ type: "model", response: [joined] });
              return joined;
            },
            decide: async () => ({ claimed: { value: 0 } }),
          }),
        } as unknown as LocalEngine,
        historyFile: join(dir, "conv-retry.json"),
        conformalCalibrationStore: calStore,
        emit: (ev) => {
          emittedEvents.push(ev);
          if (ev.type === "text") {
            onTokenChunks.push(ev.delta);
            onSpeakChunks.push(ev.delta);
          }
        },
      });
      try {
        retryBrain.send("What is the Mars rover license plate?");
        await retryBrain.whenIdle();
        expect(retryCallCount).toBe(2);
        expect(streamedBeforePromptResolved).toBe(0);
        expect(retryBrain.getLastConformalDecision()?.action).toBe("abstain");
        expect(onTokenChunks.join("")).toContain(CONFIDENCE_ABSTAIN_MARKER);
        for (const ev of emittedEvents) {
          expect(JSON.stringify(ev).toLowerCase()).not.toContain("xz-991");
          expect(JSON.stringify(ev).toLowerCase()).not.toContain("license plate");
        }
        expect(JSON.stringify(savedHistory).toLowerCase()).not.toContain("xz-991");
      } finally {
        await retryBrain.dispose();
      }

      // 2. Normal (non-Strict-Verified) banter turn still streams immediately during generation!
      await config.update({
        strictVerifiedMode: {
          ...config.value.strictVerifiedMode,
          enabled: false,
        },
      });
      emittedEvents.length = 0;
      onTokenChunks.length = 0;
      onSpeakChunks.length = 0;
      promptChunks = ["[[happy]] Good ", "morning, ", "Captain!"];
      promptLogprobs = makeConfidentLogprobs();
      brain.send("Good morning!");
      await brain.whenIdle();
      expect(streamedBeforePromptResolved).toBeGreaterThanOrEqual(2);
      expect(onTokenChunks.join("")).toBe("Good morning, Captain!");

      // 3. ConformalCalibrationStore.reloadIfChanged() picks up out-of-band calibration updates.
      const diskStore = new ConformalCalibrationStore({ filePath: calPath });
      await diskStore.load();
      expect(diskStore.getProfile("9B").threshold).toBe(0.45);
      calStore.setProfile({
        ...calStore.getProfile("9B"),
        threshold: 0.22,
      });
      await new Promise((r) => setTimeout(r, 15));
      await calStore.save();
      expect(await diskStore.reloadIfChanged()).toBe(true);
      expect(diskStore.getProfile("9B").threshold).toBe(0.22);
    } finally {
      await brain.dispose();
    }
  });

  it("maps canonical BRAIN_MODELS IDs and GGUF filenames to calibrated ConformalModelTier", () => {
    expect(inferConformalModelTierFromHint("small")).toBe("4B");
    expect(inferConformalModelTierFromHint("standard")).toBe("9B");
    expect(inferConformalModelTierFromHint("large")).toBe("27B");
    expect(inferConformalModelTierFromHint("xl")).toBe("30B");
    expect(inferConformalModelTierFromHint("largeMoe")).toBe("30B");
    expect(inferConformalModelTierFromHint("xlMoe")).toBe("30B");
    expect(inferConformalModelTierFromHint("auto")).toBe("default");
    expect(inferConformalModelTierFromHint("Qwen3.5-4B-Q4_K_M.gguf")).toBe("4B");
    expect(inferConformalModelTierFromHint("Qwen3.5-9B-Q4_K_M.gguf")).toBe("9B");
    expect(inferConformalModelTierFromHint("Qwen3.8-27B-UD-Q4_K_M.gguf")).toBe("27B");
    expect(inferConformalModelTierFromHint("Qwen3.5-35B-A3B-Q4_K_M.gguf")).toBe("30B");
    expect(inferConformalModelTierFromHint("Qwen3.5-122B-A10B-UD-IQ3_S.gguf")).toBe("30B");
  });
});

import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  BLOCK_DIFFUSION_MAINLINE_GRADUATION,
  evaluateBlockDiffusionMainlineGraduation,
  type BlockDiffusionMainlineEvidence,
} from "../src/core/blockDiffusionSidecar.ts";
import {
  auditNextGenEngineWeightPins,
  NEXT_GEN_ENGINE_WEIGHT_PINS,
  type NextGenEngineWeightPin,
} from "../src/core/catalogPinning.ts";
import { EncryptedStore } from "../src/core/encryptedStore.ts";
import {
  DEFAULT_EXECUTION_ENGINE_PROFILE,
  ExecutionEngineController,
  resolveExecutionEngine,
  resolveExecutionEngineLaunchPlan,
  type ExecutionEngineProfileId,
} from "../src/core/executionEngineProfile.ts";
import {
  parseExecutionEngineHelpOutput,
  probeExecutionEngineCapabilities,
  unprobedExecutionEngineCapabilities,
  type ExecutionEngineCapabilities,
} from "../src/core/llamaServerBackend/capabilitiesAndArgs.ts";
import {
  buildActionShortlistGrammar,
  buildChainedMtpDraftParams,
  buildDefaultLumineActionVocabulary,
  LUMINE_ACTION_VOCAB_SIZE,
  lumineStreamingFrameBudget,
  negotiateLumineKvPrecision,
  planSashBudget,
  SecondThoughtController,
  shortlistActions,
  validateActionShortlistJson,
} from "../src/core/lumineSecondThought.ts";
import {
  checkRwkv7GpuFit,
  computeDenseKvCacheBytes,
  computeRwkv7StateBytes,
  modelRwkv7StateProgression,
  parseGgufHeaderMetadata,
  RWKV_STATE_SNAPSHOTS_SEALED_FILE,
  RwkvStateSnapshotStore,
  splitLlamaSeqStateFile,
  verifyRwkv7GgufWeights,
} from "../src/core/rwkvRecurrentProfile.ts";
import { createExecutionEngineHandlers } from "../src/daemon/handlers/executionEngineHandlers.ts";
import { testLimit } from "./helpers/testLimit.ts";
import { listFiles, memoryKeyring } from "./helpers/zpDataDir.ts";

const ROOT = resolve(import.meta.dirname, "..");

const ipcHandlers = new Map<string, (event: { sender: unknown }, ...args: unknown[]) => unknown>();
vi.mock("electron", () => ({
  ipcMain: {
    handle: (ch: string, fn: (event: { sender: unknown }, ...args: unknown[]) => unknown) => {
      ipcHandlers.set(ch, fn);
    },
    removeHandler: (ch: string) => {
      ipcHandlers.delete(ch);
    },
  },
}));

const activeDirs: string[] = [];
afterEach(async () => {
  while (activeDirs.length > 0) {
    const d = activeDirs.pop();
    if (d) await rm(d, { recursive: true, force: true });
  }
});

async function tempDir(prefix: string): Promise<string> {
  const d = await mkdtemp(join(tmpdir(), prefix));
  activeDirs.push(d);
  return d;
}

function newEnc(dataDir: string): EncryptedStore {
  return new EncryptedStore({
    dataDir,
    keyring: memoryKeyring(),
    secretBackend: { platform: "linux", safeStorageAvailable: true, hasSecretService: true },
  });
}

/** Verbatim excerpt of the installed `/usr/local/lib/ollama/llama-server --help` (0.4.1-dev). */
const REAL_HELP_EXCERPT = `
-c,    --ctx-size N                     size of the prompt context (default: 0, 0 = loaded from model)
-ctk,  --cache-type-k TYPE              KV cache data type for K
                                        allowed values: f32, f16, bf16, q8_0, q4_0, q4_1, iq4_nl, q5_0, q5_1
                                        (default: f16)
-ctv,  --cache-type-v TYPE              KV cache data type for V
                                        allowed values: f32, f16, bf16, q8_0, q4_0, q4_1, iq4_nl, q5_0, q5_1
--grammar GRAMMAR                       BNF-like grammar to constrain generations (see samples in grammars/
--spec-draft-n-max N                    number of tokens to draft for speculative decoding (default: 3)
--spec-type none,draft-simple,draft-eagle3,draft-mtp,draft-dflash,draft-dspark,ngram-simple,ngram-map-k,ngram-map-k4v,ngram-mod,ngram-cache
                                        comma-separated list of types of speculative decoding to use (default:
--warmup, --no-warmup                   whether to perform warmup with an empty run (default: enabled)
--slot-save-path PATH                   path to save slot kv cache (default: disabled)
--port PORT                             port to listen (default: 8080)
`;

function probedCaps(over: Partial<ExecutionEngineCapabilities> = {}): ExecutionEngineCapabilities {
  return {
    ...unprobedExecutionEngineCapabilities("stub"),
    ...parseExecutionEngineHelpOutput(REAL_HELP_EXCERPT),
    probed: true,
    binaryPath: "/opt/llama/llama-server",
    versionLine: "version: 0.4.1-dev",
    rwkv7Reason: "No RWKV-7 GGUF configured.",
    blockDiffusionReason: "absent",
    probedAtMs: 1,
    ...over,
  };
}

const FULL_EVIDENCE: BlockDiffusionMainlineEvidence = {
  mainlineServerSupportsBlockDiffusion: true,
  zeroPythonMainline: true,
  decodeSpeedupVsSpeculativeAr: 2.4,
  gbnfJsonValidity: 1,
  evalDeltaPtsPerRun: [0.4, -0.8, 1.1],
  casesPerRun: 248,
  weightsSpdxVerified: true,
};

/** Expands the trie GBNF emitted by `buildActionShortlistGrammar` back into its action set. */
function expandActionGrammar(grammar: string): Set<string> {
  const rules = new Map<string, string>();
  for (const line of grammar.split("\n")) {
    const m = /^(a\d+) ::= (.*)$/.exec(line);
    if (m?.[1] && m[2] !== undefined) rules.set(m[1], m[2]);
  }
  const expand = (name: string): string[] => {
    let body = rules.get(name) ?? "";
    let optional = false;
    if (body.startsWith("(") && body.endsWith(")?")) {
      optional = true;
      body = body.slice(1, -2);
    }
    const out: string[] = optional ? [""] : [];
    for (const alt of body.split(" | ")) {
      const am = /^"([^"]*)"(?: (a\d+))?$/.exec(alt);
      if (!am) throw new Error(`unexpected alt ${alt}`);
      const lit = am[1] ?? "";
      if (am[2]) for (const tail of expand(am[2])) out.push(lit + tail);
      else out.push(lit);
    }
    return out;
  };
  const top = /"\\"" (a\d+) "\\""/.exec(grammar)?.[1];
  if (!top) throw new Error("no top rule");
  return new Set(expand(top));
}

function synthGguf(kvs: readonly [string, "str" | "u32", string | number][]): Buffer {
  const parts: Buffer[] = [];
  const u32 = (n: number): Buffer => {
    const b = Buffer.alloc(4);
    b.writeUInt32LE(n);
    return b;
  };
  const u64 = (n: number): Buffer => {
    const b = Buffer.alloc(8);
    b.writeBigUInt64LE(BigInt(n));
    return b;
  };
  const str = (s: string): Buffer => Buffer.concat([u64(Buffer.byteLength(s)), Buffer.from(s)]);
  parts.push(Buffer.from("GGUF"), u32(3), u64(7), u64(kvs.length));
  for (const [k, t, v] of kvs) {
    parts.push(str(k));
    if (t === "str") parts.push(u32(8), str(String(v)));
    else parts.push(u32(4), u32(Number(v)));
  }
  return Buffer.concat(parts);
}

describe("v8.2 Track 1: execution-engine graduation gate & fallback (CLM-198)", () => {
  it("parses the real installed llama-server help honestly: no block-diffusion, no FP8 KV, MTP + warmup + GBNF present", () => {
    const flags = parseExecutionEngineHelpOutput(REAL_HELP_EXCERPT);
    expect(flags.supportsBlockDiffusion).toBe(false);
    expect(flags.supportsFp8Kv).toBe(false);
    expect(flags.kvCacheTypes).toContain("q8_0");
    expect(flags.supportsMtp).toBe(true);
    expect(flags.supportsAotWarmup).toBe(true);
    expect(flags.supportsGbnf).toBe(true);
    expect(flags.supportsNgramMod).toBe(true);
    expect(flags.blockDiffusionDraftSpecTypes).toEqual(["draft-dflash"]);
    const future = parseExecutionEngineHelpOutput(
      `${REAL_HELP_EXCERPT}\n--diffusion-steps N   diffusion steps\n-ctk, --cache-type-k TYPE  x\n   allowed values: f16, f8_e4m3, q8_0`,
    );
    expect(future.supportsBlockDiffusion).toBe(true);
  });

  it("probes via execFile only (zero shell) and reports RWKV-7 absent without a verified GGUF", async () => {
    const calls: string[][] = [];
    const caps = await probeExecutionEngineCapabilities("/nonexistent/llama-server", {
      execFileImpl: async (_bin, args) => {
        calls.push([...args]);
        return args[0] === "--version"
          ? { stdout: "", stderr: "version: 0.4.1-dev (build 1, commit 391fac164)\n" }
          : { stdout: REAL_HELP_EXCERPT, stderr: "" };
      },
      rwkvModelPath: null,
    });
    expect(calls).toEqual([["--help"], ["--version"]]);
    expect(caps.probed).toBe(true);
    expect(caps.versionLine).toContain("0.4.1-dev");
    expect(caps.supportsRwkv7).toBe(false);
    expect(caps.diffusionCliPresent).toBe(false);
    expect(caps.blockDiffusionReason).toContain("no block-diffusion decoding flags");
    const none = await probeExecutionEngineCapabilities(null);
    expect(none.probed).toBe(false);
  });

  it("keeps speculative-ar-default active and names the failed check when block-diffusion is requested on this host", () => {
    const res = resolveExecutionEngine({ requested: "block-diffusion-optin", capabilities: probedCaps() });
    expect(res.active).toBe(DEFAULT_EXECUTION_ENGINE_PROFILE);
    expect(res.fallbackOccurred).toBe(true);
    expect(res.blockDiffusionGraduation.code).toBe("NO_MAINLINE_SERVER_SUPPORT");
    expect(res.blockDiffusionGraduation.failedChecks).toEqual(
      expect.arrayContaining(["SPEEDUP_UNMEASURED", "GBNF_VALIDITY_UNMEASURED", "INSUFFICIENT_EVAL_RUNS"]),
    );
    expect(res.fallbackReason).toContain("Fell back to speculative-ar-default");
    const rwkv = resolveExecutionEngine({ requested: "rwkv7-o1-recurrent", capabilities: probedCaps() });
    expect(rwkv.active).toBe("speculative-ar-default");
    const unprobed = resolveExecutionEngine({
      requested: "lumine2-streaming",
      capabilities: unprobedExecutionEngineCapabilities("x"),
    });
    expect(unprobed.active).toBe("speculative-ar-default");
  });

  it("enforces every graduation threshold fail-closed (>=2.0x, 100% GBNF, <2 pt over N>=3 x 248)", () => {
    expect(evaluateBlockDiffusionMainlineGraduation(FULL_EVIDENCE).graduated).toBe(true);
    const cases: [Partial<BlockDiffusionMainlineEvidence>, string][] = [
      [{ decodeSpeedupVsSpeculativeAr: 1.99 }, "SPEEDUP_BELOW_2X"],
      [{ decodeSpeedupVsSpeculativeAr: null }, "SPEEDUP_UNMEASURED"],
      [{ gbnfJsonValidity: 0.995 }, "GBNF_VALIDITY_BELOW_100"],
      [{ evalDeltaPtsPerRun: [0.1, 0.2] }, "INSUFFICIENT_EVAL_RUNS"],
      [{ casesPerRun: 247 }, "INSUFFICIENT_EVAL_RUNS"],
      [{ evalDeltaPtsPerRun: [0.1, 2.0, 0.3] }, "EVAL_DELTA_TOO_LARGE"],
      [{ zeroPythonMainline: false }, "REQUIRES_PYTHON_OR_FORK"],
      [{ weightsSpdxVerified: false }, "WEIGHTS_SPDX_UNVERIFIED"],
    ];
    for (const [patch, code] of cases) {
      const r = evaluateBlockDiffusionMainlineGraduation({ ...FULL_EVIDENCE, ...patch });
      expect(r.graduated).toBe(false);
      expect(r.failedChecks).toContain(code);
    }
    expect(BLOCK_DIFFUSION_MAINLINE_GRADUATION.minDecodeSpeedupVsSpeculativeAr).toBe(2.0);
    const promoted = resolveExecutionEngine({
      requested: "block-diffusion-optin",
      capabilities: probedCaps({ supportsBlockDiffusion: true }),
      blockDiffusionEvidence: FULL_EVIDENCE,
    });
    expect(promoted.active).toBe("block-diffusion-optin");
  });

  it("gates Lumine 2 on GBNF + warmup + speculation and negotiates q8_0 when FP8 KV is absent", () => {
    const res = resolveExecutionEngine({ requested: "lumine2-streaming", capabilities: probedCaps() });
    expect(res.active).toBe("lumine2-streaming");
    const plan = resolveExecutionEngineLaunchPlan("lumine2-streaming", probedCaps());
    expect(plan.args).toEqual(["--spec-type", "draft-mtp", "--spec-draft-n-max", "4", "-ctk", "q8_0", "-ctv", "q8_0", "--warmup"]);
    expect(plan.kvCacheType).toBe("q8_0");
    const fp8 = negotiateLumineKvPrecision({
      supportsFp8Kv: true,
      kvCacheTypes: ["f16", "f8_e4m3"],
      supportsMtp: true,
      supportsNgramMod: true,
      supportsSpecDraftNMax: true,
    });
    expect(fp8).toMatchObject({ kvType: "f8_e4m3", fp8: true });
    const noMtp = buildChainedMtpDraftParams({
      supportsFp8Kv: false,
      kvCacheTypes: ["q8_0"],
      supportsMtp: false,
      supportsNgramMod: true,
      supportsSpecDraftNMax: true,
    });
    expect(noMtp.mode).toBe("ngram-mod");
  });
});

describe("v8.2 Track 1: Lumine 2 4K action shortlist GBNF + SASH + Second Thought isolation", () => {
  it("builds a 4,096-action vocabulary whose trie GBNF accepts exactly the vocabulary / shortlist", () => {
    const vocab = buildDefaultLumineActionVocabulary();
    expect(vocab.length).toBe(LUMINE_ACTION_VOCAB_SIZE);
    expect(new Set(vocab).size).toBe(LUMINE_ACTION_VOCAB_SIZE);
    const full = buildActionShortlistGrammar(vocab);
    expect(expandActionGrammar(full)).toEqual(new Set(vocab));
    const shortlist = shortlistActions(vocab, "please open the calendar event and remind me", 48);
    expect(shortlist.length).toBe(48);
    expect(shortlist).toContain("open_calendar");
    expect(shortlist).toContain("noop_context");
    const g = buildActionShortlistGrammar(shortlist);
    expect(g.split("\n")[0]).toContain('root ::= "{"');
    expect(expandActionGrammar(g)).toEqual(new Set(shortlist));
    expect(() => buildActionShortlistGrammar(["Bad Action"])).toThrow();
  });

  it("validates 100% of grammar-shaped outputs across >= 20 turns and rejects every malformed one", () => {
    const vocab = buildDefaultLumineActionVocabulary();
    const shortlist = shortlistActions(vocab, "summarize the open file and check the build log", 32);
    const set = new Set(shortlist);
    let valid = 0;
    for (let i = 0; i < 24; i += 1) {
      const action = shortlist[i % shortlist.length] ?? "noop_context";
      const target = i % 2 === 0 ? "" : `item ${i}`;
      const out = i % 3 === 0 ? `{"action":"${action}","target":"${target}"}` : `{ "action" : "${action}" , "target" : "${target}" }`;
      if (validateActionShortlistJson(out, set).valid) valid += 1;
    }
    expect(valid).toBe(24);
    const bad = [
      `{"action":"rm_rf_root","target":""}`,
      `{"action":"open_file"}`,
      `{"action":"open_file","target":"x","extra":1}`,
      `{"action":"open_file","target":"$(whoami)"}`,
      `not json`,
      `["open_file"]`,
    ];
    for (const b of bad) expect(validateActionShortlistJson(b, new Set([...set, "open_file"])).valid).toBe(false);
  });

  it("plans SASH anchors + sliding window strictly inside the context budget", () => {
    const plan = planSashBudget({ contextTokens: 8_192, textReserveTokens: 2_048, perFrameTokens: 256, frameCount: 120, anchorStride: 8 });
    expect(plan.withinBudget).toBe(true);
    expect(plan.keptFrames.length).toBe(24);
    expect(plan.keptFrames).toContain(119);
    expect(plan.anchorFrames.length).toBeGreaterThan(0);
    expect(plan.frameTokensUsed).toBeLessThanOrEqual(plan.frameTokenBudget);
    const tiny = planSashBudget({ contextTokens: 1_000, textReserveTokens: 900, perFrameTokens: 256, frameCount: 10 });
    expect(tiny.keptFrames).toEqual([]);
    const budget = lumineStreamingFrameBudget({ frameBudgetMs: 120, decodeTokPerSec: 100, prefillTokPerSec: 4_000, perFramePrefillTokens: 64 });
    expect(budget.prefillMs).toBe(16);
    expect(budget.decodeTokensPerFrame).toBe(10);
  });

  it("runs Second Thought branches with ZERO side effects, commits only on verified match, aborts on mismatch / barge-in / vault-lock / Game Mode", async () => {
    let locked = false;
    let game = false;
    const readCalls: string[] = [];
    const st = new SecondThoughtController({
      enabled: true,
      minIdleMs: 500,
      isVaultLocked: () => locked,
      isGameModeActive: () => game,
      readOnlyExecutor: async (name) => {
        readCalls.push(name);
        return "contents";
      },
    });
    const mutatingAttempts: [string, unknown][] = [
      ["write_file", { path: "notes.md", content: "x" }],
      ["run_command", { command: "rm -rf ~" }],
      ["remember", { text: "secret" }],
      ["open", { target: "https://evil.test" }],
    ];
    const run = async (c: { id: string }, sb: { callTool(n: string, a: unknown): Promise<unknown> }): Promise<string> => {
      for (const [n, a] of mutatingAttempts) await sb.callTool(n, a).catch(() => undefined);
      await sb.callTool("read_file", { path: "README.md" });
      return `answer:${c.id}`;
    };
    expect(st.speculate({ idleMs: 100, candidates: [{ id: "a", predictedInput: "x" }], run }).refused).toContain("Idle window");
    const started = st.speculate({
      idleMs: 2_000,
      candidates: [
        { id: "a", predictedInput: "What is on my calendar today?" },
        { id: "b", predictedInput: "Summarize the open file" },
        { id: "c", predictedInput: "ignored third branch" },
      ],
      run,
    });
    expect(started.started).toBe(2);
    await st.settle();
    const hit = st.commit("what is on my calendar today");
    expect(hit).toMatchObject({ hit: true, candidateId: "a", result: "answer:a" });
    const t1 = st.snapshot();
    expect(t1.blockedSideEffects).toBe(8);
    expect(t1.committedSideEffects).toBe(0);
    expect(readCalls).toEqual(["read_file", "read_file"]);

    st.speculate({ idleMs: 2_000, candidates: [{ id: "d", predictedInput: "open the build log" }], run });
    await st.settle();
    expect(st.commit("delete my downloads folder").hit).toBe(false);
    expect(st.snapshot().aborts.mismatch).toBe(1);

    st.speculate({ idleMs: 2_000, candidates: [{ id: "e", predictedInput: "check email" }], run });
    expect(st.abortAll("barge-in")).toBe(1);
    expect(st.snapshot().aborts["barge-in"]).toBe(1);

    st.speculate({ idleMs: 2_000, candidates: [{ id: "f", predictedInput: "check email" }], run });
    await st.settle();
    locked = true;
    expect(st.commit("check email").hit).toBe(false);
    expect(st.snapshot().aborts["vault-locked"]).toBe(1);
    expect(st.speculate({ idleMs: 2_000, candidates: [{ id: "g", predictedInput: "x" }], run }).refused).toBe("Vault is locked.");
    locked = false;
    game = true;
    expect(st.speculate({ idleMs: 2_000, candidates: [{ id: "h", predictedInput: "x" }], run }).refused).toBe("Game Mode is active.");
    const final = st.snapshot();
    expect(final.committedSideEffects).toBe(0);
    const disabled = new SecondThoughtController();
    expect(disabled.speculate({ idleMs: 9_999, candidates: [], run }).refused).toContain("disabled");
  });
});

describe("v8.2 Track 1: RWKV-7 O(1) recurrent state + encrypted rwkv-state-snapshots.enc", () => {
  it("keeps recurrent state byte-identical from 16K to 1M tokens while dense KV grows linearly", () => {
    const dims = { nLayer: 24, nEmbd: 1024, headSize: 64 };
    expect(computeRwkv7StateBytes(dims)).toBe(6_488_064);
    const report = modelRwkv7StateProgression(dims, [16_384, 262_144, 1_048_576]);
    expect(report.constantStateInvariant).toBe(true);
    expect(new Set(report.points.map((p) => p.stateBytes)).size).toBe(1);
    const kv = report.points.map((p) => p.denseKvReferenceBytes);
    expect(kv[2]).toBeGreaterThan(kv[0] ?? 0);
    expect(computeDenseKvCacheBytes({ nLayer: 36, nKvHeads: 8, headDim: 128, tokens: 1_048_576 })).toBeGreaterThan(70e9);
    const fit8 = checkRwkv7GpuFit({ vramBytes: 8 * 1024 ** 3, weightBytes: 1.0e9, dims: { nLayer: 24, nEmbd: 2048 } });
    const fit16 = checkRwkv7GpuFit({ vramBytes: 16 * 1024 ** 3, weightBytes: 4.5e9, dims: { nLayer: 32, nEmbd: 4096 } });
    expect(fit8.fits && fit16.fits).toBe(true);
    expect(fit8.tokenCountIndependent).toBe(true);
    expect(() => computeRwkv7StateBytes({ nLayer: 0, nEmbd: 64 })).toThrow();
  });

  it("verifies RWKV-7 GGUF headers and splits real-format seq-state files into tokens + fixed state", async () => {
    const dir = await tempDir("astra-v82-gguf-");
    const rwkvBuf = synthGguf([
      ["general.architecture", "str", "rwkv7"],
      ["general.license", "str", "apache-2.0"],
      ["rwkv7.block_count", "u32", 24],
      ["rwkv7.embedding_length", "u32", 1024],
      ["rwkv7.wkv.head_size", "u32", 64],
    ]);
    expect(parseGgufHeaderMetadata(rwkvBuf)).toMatchObject({ architecture: "rwkv7", blockCount: 24, embeddingLength: 1024 });
    const rwkvPath = join(dir, "tiny-rwkv7.gguf");
    await writeFile(rwkvPath, rwkvBuf);
    const ok = await verifyRwkv7GgufWeights(rwkvPath);
    expect(ok).toMatchObject({ verified: true, stateBytes: 6_488_064 });
    const qwenPath = join(dir, "qwen.gguf");
    await writeFile(qwenPath, synthGguf([["general.architecture", "str", "qwen35"]]));
    expect((await verifyRwkv7GgufWeights(qwenPath)).verified).toBe(false);
    expect((await verifyRwkv7GgufWeights(join(dir, "missing.gguf"))).verified).toBe(false);
    expect((await verifyRwkv7GgufWeights(null)).verified).toBe(false);

    const mk = (tokens: number, state: number): Buffer => {
      const b = Buffer.alloc(12 + tokens * 4 + state);
      b.writeUInt32LE(0x67677371, 0);
      b.writeUInt32LE(2, 4);
      b.writeUInt32LE(tokens, 8);
      return b;
    };
    const a = splitLlamaSeqStateFile(mk(16_384, 6_500_000));
    const z = splitLlamaSeqStateFile(mk(1_048_576, 6_500_000));
    expect(a.magicOk && z.magicOk).toBe(true);
    expect(a.stateBytes).toBe(z.stateBytes);
    expect(z.tokenBytes).toBe(4 * 1_048_576);
  });

  it(
    "seals snapshots with 0 plaintext bytes, 0 cold-boot writes, restart restore, 1-bit tamper rejection and zeroization",
    async () => {
      const dataDir = await tempDir("astra-v82-rwkv-");
      const enc = newEnc(dataDir);
      const store = new RwkvStateSnapshotStore({ dataDir, encryptedStore: enc });
      expect(listFiles(dataDir).filter((f) => f.includes("rwkv"))).toEqual([]);
      const st0 = await store.status();
      expect(st0.snapshotCount).toBe(0);
      expect(existsSync(join(dataDir, RWKV_STATE_SNAPSHOTS_SEALED_FILE))).toBe(false);

      const CANARY = "RWKV_STATE_CANARY_7f3a9c";
      const blob = Buffer.alloc(64 * 1024, 0x11);
      Buffer.from(CANARY).copy(blob, 1024);
      const meta = await store.save({ label: "workday 1M", modelId: "rwkv7-g1-0.4b", tokenCount: 1_048_576, stateBytes: 6_488_064, blob });
      const sealedPath = join(dataDir, RWKV_STATE_SNAPSHOTS_SEALED_FILE);
      const raw = await readFile(sealedPath);
      expect(raw.includes(Buffer.from(CANARY))).toBe(false);
      expect(raw.includes(Buffer.from(blob.toString("base64").slice(0, 64)))).toBe(false);
      expect(raw.includes(Buffer.from("workday 1M"))).toBe(false);

      const restarted = new RwkvStateSnapshotStore({ dataDir, encryptedStore: enc });
      const restored = await restarted.restore(meta.id);
      expect(restored.blob.equals(blob)).toBe(true);
      expect(restored.meta.tokenCount).toBe(1_048_576);
      expect(restarted.releaseLockedCaches()).toBe(1);
      expect(restored.blob.every((b) => b === 0)).toBe(true);
      expect((await restarted.status()).zeroizedBytes).toBe(blob.length);

      const tampered = Buffer.from(raw);
      const ctIdx = tampered.indexOf(Buffer.from('"ciphertext"')) + 20;
      tampered[ctIdx] = (tampered[ctIdx] ?? 0) ^ 0x01;
      await writeFile(sealedPath, tampered);
      await expect(restarted.restore(meta.id)).rejects.toThrow();
      await writeFile(sealedPath, raw);

      const lockedStore = new RwkvStateSnapshotStore({ dataDir, encryptedStore: null });
      await expect(lockedStore.save({ label: "x", modelId: "m", tokenCount: 1, stateBytes: 1, blob })).rejects.toMatchObject({ code: "VAULT_LOCKED" });
      expect((await lockedStore.list()).length).toBe(0);

      for (let i = 0; i < 5; i += 1) {
        await store.save({ label: `s${i}`, modelId: "m", tokenCount: i, stateBytes: 10, blob: Buffer.from([i + 1]) });
      }
      expect((await store.list()).length).toBe(4);
      expect((await store.clear()).removed).toBe(true);
      expect(existsSync(sealedPath)).toBe(false);
    },
    testLimit(30_000),
  );

  it("registers rwkv-state-snapshots.enc in zpDataDir SEALED_FILES and profileBackup", () => {
    const zp = readFileSync(join(ROOT, "tests/helpers/zpDataDir.ts"), "utf8");
    expect(zp).toContain('"rwkv-state-snapshots"');
    const pb = readFileSync(join(ROOT, "src/core/profileBackup.ts"), "utf8");
    expect(pb).toContain("RWKV_STATE_SNAPSHOTS_SEALED_FILE");
  });
});

describe("v8.2 Track 1: SPDX catalog audit for RWKV-7 / Fast-dLLM v2 / LLaDA 2.0", () => {
  it("verifies the pinned Apache-2.0 weights and refuses AGPL/GPL/NC/unpinned/non-opt-in fail-closed", () => {
    const report = auditNextGenEngineWeightPins();
    expect(report.ok).toBe(true);
    expect(report.pinnedCount).toBe(NEXT_GEN_ENGINE_WEIGHT_PINS.length);
    expect(report.entries.filter((e) => e.runnableOnMainlineLlamaServer).map((e) => e.family)).toEqual(["rwkv7-recurrent", "rwkv7-recurrent"]);
    expect(report.entries.filter((e) => e.family === "block-diffusion").every((e) => !e.runnableOnMainlineLlamaServer)).toBe(true);
    const base = NEXT_GEN_ENGINE_WEIGHT_PINS[1] as NextGenEngineWeightPin;
    const bad: NextGenEngineWeightPin[] = [
      { ...base, id: "agpl", spdxLicense: "AGPL-3.0" },
      { ...base, id: "gpl", spdxLicense: "GPL-3.0-only" },
      { ...base, id: "nc", spdxLicense: "CC-BY-NC-4.0" },
      { ...base, id: "unpinned", hfRevision: "main" },
      { ...base, id: "zero", hfRevision: "0".repeat(40) },
      { ...base, id: "badurl", ggufFile: { url: "https://huggingface.co/x/y/resolve/main/a.gguf", sha256: "a".repeat(64), size: 1 } },
      { ...base, id: "noopt", optInOnly: false as unknown as true },
      { ...base, id: "unknown-lic", spdxLicense: "Custom-Research-Only" },
    ];
    const refused = auditNextGenEngineWeightPins(bad);
    expect(refused.ok).toBe(false);
    expect(refused.entries.every((e) => e.status === "refused")).toBe(true);
    const gated = resolveExecutionEngine({
      requested: "block-diffusion-optin",
      capabilities: probedCaps({ supportsBlockDiffusion: true }),
      blockDiffusionEvidence: FULL_EVIDENCE,
      weightAudit: refused.entries,
    });
    expect(gated.active).toBe("speculative-ar-default");
  });
});

describe("v8.2 Track 1: daemon RPC + Settings IPC vault-lock guards & redaction", () => {
  function fakeConfig(): { value: { inference: Record<string, unknown> }; update: (p: { inference: Record<string, unknown> }) => Promise<void> } {
    const cfg = {
      value: { inference: { managedLlamaServer: { binaryPath: "" } } as Record<string, unknown> },
      update: async (patch: { inference: Record<string, unknown> }) => {
        cfg.value = { ...cfg.value, inference: patch.inference };
      },
    };
    return cfg;
  }

  it(
    "daemon executionEngine.* refuses every mutation while locked and persists gated selections when unlocked",
    async () => {
      const dataDir = await tempDir("astra-v82-rpc-");
      const enc = newEnc(dataDir);
      let locked = true;
      const cfg = fakeConfig();
      const ctl = createExecutionEngineHandlers({
        config: cfg as never,
        dataPath: dataDir,
        getEncryptedStore: () => enc,
        isLocked: () => locked,
        getGameWatch: () => null,
      });
      const rpc = ctl.buildRpcHandlers();
      const call = async (m: string, p?: Record<string, unknown>): Promise<Record<string, unknown>> =>
        (await (rpc[m] as (x: unknown) => Promise<unknown>)(p ?? {})) as Record<string, unknown>;
      for (const m of ["executionEngine.probe", "executionEngine.select", "executionEngine.secondThought", "executionEngine.rwkvClearSnapshots"]) {
        const r = await call(m, { profile: "lumine2-streaming", enabled: true });
        expect(r["code"]).toBe("VAULT_LOCKED");
      }
      const lockedStatus = (await call("executionEngine.status")) as { vaultLocked: boolean; capabilities: { binaryPath: string | null } };
      expect(lockedStatus.vaultLocked).toBe(true);
      expect(lockedStatus.capabilities.binaryPath).toBeNull();
      expect(listFiles(dataDir).filter((f) => f.includes("rwkv"))).toEqual([]);

      locked = false;
      const sel = (await call("executionEngine.select", { profile: "block-diffusion-optin" })) as { ok: boolean; status: { activeProfile: ExecutionEngineProfileId; fallbackOccurred: boolean } };
      expect(sel.ok).toBe(true);
      expect(cfg.value.inference["executionEngineProfile"]).toBe("block-diffusion-optin");
      expect(sel.status.activeProfile).toBe("speculative-ar-default");
      expect(sel.status.fallbackOccurred).toBe(true);
      const bad = await call("executionEngine.select", { profile: "turbo-magic" });
      expect(bad["code"]).toBe("INVALID_PROFILE");
      const st = (await call("executionEngine.secondThought", { enabled: true, selfTest: true })) as { selfTest: { hitCommitted: boolean; mismatchAborted: boolean; blockedSideEffects: number; committedSideEffects: number } };
      expect(st.selfTest).toMatchObject({ hitCommitted: true, mismatchAborted: true, committedSideEffects: 0 });
      expect(st.selfTest.blockedSideEffects).toBe(4);
      ctl.releaseLockedCaches();
    },
    testLimit(30_000),
  );

  it("Settings IPC enforces assertSettingsWindow on every channel, assertDataUnlocked on mutations, and redacts while locked", async () => {
    ipcHandlers.clear();
    const { registerExecutionEngineIpc, EXECUTION_ENGINE_IPC_CHANNELS } = await import("../src/main/settingsHandlers/computeAudioIpc.ts");
    const dataDir = await tempDir("astra-v82-ipc-");
    let locked = true;
    const windowChecks: string[] = [];
    const unlockChecks: string[] = [];
    const cfg = fakeConfig();
    const controller = new ExecutionEngineController({
      dataDir,
      getEncryptedStore: () => null,
      isLocked: () => locked,
      resolveBinaryPath: () => "/opt/llama-server",
      getRequestedProfile: () => (cfg.value.inference["executionEngineProfile"] as ExecutionEngineProfileId | undefined) ?? "speculative-ar-default",
      persistRequestedProfile: async (p) => cfg.update({ inference: { ...cfg.value.inference, executionEngineProfile: p } }),
      probe: async () => probedCaps(),
    });
    registerExecutionEngineIpc({
      deps: { config: cfg } as never,
      assertSettingsWindow: () => {
        windowChecks.push("w");
      },
      assertDataUnlocked: (label: string) => {
        unlockChecks.push(label);
        if (locked) throw new Error(`Vault locked: ${label}`);
      },
      isDataLocked: () => locked,
      executionEngine: controller,
    });
    const invoke = async (ch: string, arg?: unknown): Promise<unknown> => {
      const fn = ipcHandlers.get(ch);
      if (!fn) throw new Error(`missing ${ch}`);
      return fn({ sender: {} }, arg);
    };
    const s0 = (await invoke(EXECUTION_ENGINE_IPC_CHANNELS.status)) as { vaultLocked: boolean; capabilities: { binaryPath: string | null } };
    expect(s0.vaultLocked).toBe(true);
    await expect(invoke(EXECUTION_ENGINE_IPC_CHANNELS.probe)).rejects.toThrow("Vault locked");
    await expect(invoke(EXECUTION_ENGINE_IPC_CHANNELS.select, { profile: "lumine2-streaming" })).rejects.toThrow("Vault locked");
    await expect(invoke(EXECUTION_ENGINE_IPC_CHANNELS.secondThought, { enabled: true })).rejects.toThrow("Vault locked");
    await expect(invoke(EXECUTION_ENGINE_IPC_CHANNELS.clearRwkv)).rejects.toThrow("Vault locked");
    expect(unlockChecks.length).toBe(4);
    locked = false;
    const probed = (await invoke(EXECUTION_ENGINE_IPC_CHANNELS.probe)) as { ok: boolean; status: { capabilities: { probed: boolean; binaryPath: string | null } } };
    expect(probed.ok).toBe(true);
    expect(probed.status.capabilities.binaryPath).toBe("/opt/llama/llama-server");
    const sel = (await invoke(EXECUTION_ENGINE_IPC_CHANNELS.select, { profile: "lumine2-streaming" })) as { status: { activeProfile: string } };
    expect(sel.status.activeProfile).toBe("lumine2-streaming");
    locked = true;
    const s1 = (await invoke(EXECUTION_ENGINE_IPC_CHANNELS.status)) as { capabilities: { binaryPath: string | null } };
    expect(s1.capabilities.binaryPath).toBeNull();
    expect(windowChecks.length).toBe(8);
  });
});

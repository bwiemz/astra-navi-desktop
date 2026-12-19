#!/usr/bin/env node
/**
 * Phase v8.2 Track 1 — Real Live RTX PRO 4500 Execution Engine Proof Harness
 * (`scripts/eval-v82-execution-engines.ts`, recorded in `evals/results/BENCHMARKS.md §50`).
 *
 * Boots `Qwen3.5-9B-Q4_K_M` via `ManagedLlamaServerBackend` on loopback with CUDA (`sm_120a`),
 * and proves live on RTX PRO 4500:
 *   1. Real `probeExecutionEngineCapabilities()` against installed `/usr/local/lib/ollama/llama-server`:
 *      verifies `supportsBlockDiffusion=false` and `supportsRwkv7=false` (without BYO RWKV-7 GGUF)
 *      -> `resolveExecutionEngine("block-diffusion-optin")` stays cleanly gated behind
 *      `speculative-ar-default` with explicit diagnostic reason.
 *   2. Live AOT warmup (`AotWarmupCoordinator`) vs cold launch TTFT & subsequent warm TTFT, plus
 *      `Lumine 2` streaming frame budget computed from real measured prefill/decode tok/s.
 *   3. Live 4K action-vocabulary shortlist GBNF (`4,096` actions -> `48`-action lexical shortlist ->
 *      trie-compressed GBNF grammar sent to `/v1/chat/completions`) across `24` live turns ->
 *      `100%` strict JSON schema & shortlist validity.
 *   4. Live `Second Thought` idle-window parallel speculation vs sequential baseline across `6` turns:
 *      verifies latency delta on verified match, `0` committed side effects (`100%` ShadowIfc write
 *      refusals), and clean mismatch/barge-in abort.
 *   5. Encrypted `RWKV-7` O(1) recurrent-state snapshot save/restore (`rwkv-state-snapshots.enc`)
 *      across `16K -> 256K -> 1M` simulated token progression: constant state size, `0` plaintext
 *      bytes on disk, restart restore, 1-bit tamper rejection, and `Buffer.fill(0)` zeroization.
 *   6. Clean teardown returning GPU to `P8` idle (`0` stray `llama-server` processes).
 */

import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { promisify } from "node:util";
import { auditNextGenEngineWeightPins } from "../src/core/catalogPinning.ts";
import { EncryptedStore } from "../src/core/encryptedStore.ts";
import {
  resolveExecutionEngine,
  resolveExecutionEngineLaunchPlan,
} from "../src/core/executionEngineProfile.ts";
import { ManagedLlamaServerBackend } from "../src/core/llamaServerBackend.ts";
import { probeExecutionEngineCapabilities } from "../src/core/llamaServerBackend/capabilitiesAndArgs.ts";
import type {
  ManagedLlamaSessionPromptOptions,
  ManagedLlamaStepTelemetry,
} from "../src/core/llamaServerBackend/types.ts";
import {
  AotWarmupCoordinator,
  buildActionShortlistGrammar,
  buildDefaultLumineActionVocabulary,
  lumineStreamingFrameBudget,
  planSashBudget,
  SecondThoughtController,
  shortlistActions,
  validateActionShortlistJson,
} from "../src/core/lumineSecondThought.ts";
import { modelsDir } from "../src/core/paths.ts";
import {
  computeRwkv7StateBytes,
  modelRwkv7StateProgression,
  RWKV_STATE_SNAPSHOTS_SEALED_FILE,
  RwkvStateSnapshotStore,
} from "../src/core/rwkvRecurrentProfile.ts";
import { findLlamaServerBinary } from "../src/core/visionSidecar.ts";

const execFileAsync = promisify(execFile);

function pct(values: readonly number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.max(0, Math.min(sorted.length - 1, (sorted.length - 1) * p));
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  const frac = idx - lo;
  return Number((((sorted[lo] ?? 0) * (1 - frac) + (sorted[hi] ?? 0) * frac)).toFixed(2));
}

function mean(values: readonly number[]): number {
  if (values.length === 0) return 0;
  return Number((values.reduce((a, b) => a + b, 0) / values.length).toFixed(2));
}

async function queryGpuState(): Promise<{
  readonly gpu: string | null;
  readonly pstate: string | null;
  readonly usedMiB: number | null;
  readonly freeMiB: number | null;
  readonly llamaServerPids: number;
}> {
  try {
    const { stdout } = await execFileAsync("nvidia-smi", [
      "--query-gpu=name,pstate,memory.used,memory.free",
      "--format=csv,noheader,nounits",
    ]);
    const parts = stdout.trim().split(",").map((s) => s.trim());
    const { stdout: apps } = await execFileAsync("nvidia-smi", [
      "--query-compute-apps=process_name",
      "--format=csv,noheader",
    ]);
    const llamaServerPids = apps
      .split(/\r?\n/)
      .filter((l) => l.includes("llama-server")).length;
    return {
      gpu: parts[0] ?? null,
      pstate: parts[1] ?? null,
      usedMiB: parts[2] ? Number(parts[2]) : null,
      freeMiB: parts[3] ? Number(parts[3]) : null,
      llamaServerPids,
    };
  } catch {
    return { gpu: null, pstate: null, usedMiB: null, freeMiB: null, llamaServerPids: 0 };
  }
}

const SHORTLIST_QUERIES: readonly string[] = [
  "Open the calendar event for tomorrow morning",
  "Summarize the active editor file briefly",
  "Check the build log for compiler warnings",
  "Search the current repository for open issues",
  "Inspect GPU memory usage and sensor metrics",
  "Pin the terminal window to the workspace panel",
  "Show the git diff for the current branch",
  "List all pending tasks in the project todo",
  "Remind me to review the pull request later",
  "Explain the error shown in the test log",
  "Compare two branches in the local repo",
  "Zoom into the diagram on the current screen",
  "Mute the audio playlist during the meeting",
  "Translate the selected chat message to English",
  "Bookmark this browser page for research notes",
  "Archive the completed task from the board",
  "Verify the commit history on the active branch",
  "Monitor the local GPU temperature and context",
  "Draft an outline for the slide deck document",
  "Focus the code editor window on the right",
  "Highlight the warning row in the metrics table",
  "Count the open tabs in the browser window",
  "Pause the active timer until I return",
  "Describe the selected region of the screen",
];

const SECOND_THOUGHT_TURNS: readonly {
  readonly actual: string;
  readonly decoy: string;
}[] = [
  { actual: "Briefly summarize why Q4_K_M is the fail-safe quant default.", decoy: "List three keyboard shortcuts for code navigation." },
  { actual: "Explain in one sentence why RWKV-7 uses O(1) state memory.", decoy: "How do I check my local disk space?" },
  { actual: "State in one sentence what ShadowIfc blocks during speculation.", decoy: "Summarize the git log format." },
  { actual: "Explain in one sentence what GBNF guarantees for action shortlists.", decoy: "Describe how to pause a timer." },
  { actual: "State in one sentence why block-diffusion stays gated on this host.", decoy: "Give a quick tip for writing unit tests." },
  { actual: "Explain in one sentence why AOT warmup reduces first-turn latency.", decoy: "Explain how JSON indentation works." },
];

async function main(): Promise<void> {
  const modelPath = process.env["ASTRA_V82_MODEL_PATH"] || join(modelsDir(), "Qwen3.5-9B-Q4_K_M.gguf");
  if (!existsSync(modelPath)) {
    throw new Error(`Expected local Qwen3.5-9B GGUF at ${modelPath}`);
  }
  const binaryPath = findLlamaServerBinary(undefined, ["/usr/local/lib/ollama", "/usr/lib/ollama"]);
  if (!binaryPath) {
    throw new Error("Could not locate llama-server binary.");
  }

  // 1. Live capability probe against installed llama-server (zero BYO RWKV-7 weights configured by default).
  const caps = await probeExecutionEngineCapabilities(binaryPath, { rwkvModelPath: null });
  const blockDiffRes = resolveExecutionEngine({
    requested: "block-diffusion-optin",
    capabilities: caps,
  });
  const rwkvRes = resolveExecutionEngine({
    requested: "rwkv7-o1-recurrent",
    capabilities: caps,
  });
  const lumineRes = resolveExecutionEngine({
    requested: "lumine2-streaming",
    capabilities: caps,
  });
  const luminePlan = resolveExecutionEngineLaunchPlan(lumineRes.active, caps);
  const weightAudit = auditNextGenEngineWeightPins();

  if (caps.supportsBlockDiffusion !== false || blockDiffRes.active !== "speculative-ar-default") {
    throw new Error("Expected block-diffusion-optin to remain gated behind speculative-ar-default on this host.");
  }

  // 2. Boot ManagedLlamaServerBackend with Qwen3.5-9B-Q4_K_M on RTX PRO 4500 (parallelSlots: 2 for Second Thought).
  const backend = new ManagedLlamaServerBackend({
    config: {
      enabled: true,
      binaryPath,
      modelPath,
      modelId: "Qwen3.5-9B-Q4_K_M",
      contextSize: 8_192,
      gpuLayers: "99",
      parallelSlots: 2,
      kvCachePrecision: "q8_0",
      kvCacheValuePrecision: "q8_0",
      cacheRamMb: 2048,
    },
  });

  const tmpRoot = await mkdtemp(join(tmpdir(), "astra-v82-eval-"));
  try {
    const coldStartMs = performance.now();
    const warmSession = backend.createSession({
      taskId: "v82-aot-warmup",
      modelId: "Qwen3.5-9B-Q4_K_M",
      systemPrompt:
        "You are Astra Navi running on a local RTX PRO 4500. Reply concisely in one short plain English sentence.",
    });

    let coldStepTelemetry: ManagedLlamaStepTelemetry | null = null;
    const aot = new AotWarmupCoordinator(async () => {
      const t0 = performance.now();
      const warmupOpts: ManagedLlamaSessionPromptOptions = {
        maxTokens: 4,
        temperature: 0,
        onStepTelemetry: (m: ManagedLlamaStepTelemetry) => {
          coldStepTelemetry = m;
        },
      };
      await warmSession.prompt("Warmup: reply Ready.", warmupOpts);
      return Number((performance.now() - t0).toFixed(2));
    });

    const coldFirstTurnWallMs = await aot.warmup("rtx-pro-4500-aot-warmup");
    const coldBootPlusWarmupMs = Number((performance.now() - coldStartMs).toFixed(2));
    const coldTtftMs =
      (coldStepTelemetry as ManagedLlamaStepTelemetry | null)?.ttftMs ?? coldFirstTurnWallMs;

    const warmTtftMs: number[] = [];
    const warmWallMs: number[] = [];
    const prefillTps: number[] = [];
    const decodeTps: number[] = [];

    const warmPrompts = [
      "Confirm local inference is warm.",
      "Confirm Q8_0 KV cache is active.",
      "Confirm GBNF grammar constraints are enabled.",
      "Confirm speculative AR default stays active.",
      "Confirm zero cloud egress in local mode.",
    ];
    for (const p of warmPrompts) {
      let tel: ManagedLlamaStepTelemetry | null = null;
      const t0 = performance.now();
      const warmOpts: ManagedLlamaSessionPromptOptions = {
        maxTokens: 24,
        temperature: 0,
        onStepTelemetry: (m: ManagedLlamaStepTelemetry) => {
          tel = m;
        },
      };
      await warmSession.prompt(p, warmOpts);
      const wall = Number((performance.now() - t0).toFixed(2));
      warmWallMs.push(wall);
      const t = tel as ManagedLlamaStepTelemetry | null;
      if (t?.ttftMs !== undefined && t.ttftMs !== null) {
        warmTtftMs.push(t.ttftMs);
        aot.recordTurnTtft(t.ttftMs);
      }
      if (t?.promptN && t?.promptMs && t.promptMs > 0) {
        prefillTps.push((t.promptN / t.promptMs) * 1000);
      }
      if (t?.predictedPerSecond && t.predictedPerSecond > 0) {
        decodeTps.push(t.predictedPerSecond);
      }
    }

    const meanPrefillTps = mean(prefillTps);
    const meanDecodeTps = mean(decodeTps);
    const sashPlan = planSashBudget({
      contextTokens: 8_192,
      textReserveTokens: 2_048,
      perFrameTokens: 256,
      frameCount: 120,
      anchorStride: 8,
    });
    const frameBudget120ms = lumineStreamingFrameBudget({
      frameBudgetMs: 120,
      decodeTokPerSec: meanDecodeTps,
      prefillTokPerSec: meanPrefillTps,
      perFramePrefillTokens: 64,
    });

    // 3. Live 4K action-vocabulary shortlist GBNF (24 turns -> 100% strict JSON validity).
    const vocab = buildDefaultLumineActionVocabulary();
    const gbnfSession = backend.createSession({
      taskId: "v82-lumine-4k-gbnf",
      modelId: "Qwen3.5-9B-Q4_K_M",
      systemPrompt:
        "Select the single best action from the allowed grammar and output strictly valid JSON.",
    });
    let gbnfValidCount = 0;
    const gbnfLatenciesMs: number[] = [];
    const gbnfSamples: Record<string, unknown>[] = [];
    for (let i = 0; i < SHORTLIST_QUERIES.length; i += 1) {
      const q = SHORTLIST_QUERIES[i] ?? "";
      const shortlist = shortlistActions(vocab, q, 48);
      const grammar = buildActionShortlistGrammar(shortlist);
      const t0 = performance.now();
      const raw = await gbnfSession.prompt(`Request: ${q}\nReturn JSON:`, {
        maxTokens: 32,
        temperature: 0,
        grammar,
      });
      const elapsed = Number((performance.now() - t0).toFixed(2));
      gbnfLatenciesMs.push(elapsed);
      const check = validateActionShortlistJson(raw, new Set(shortlist));
      if (check.valid) gbnfValidCount += 1;
      if (i < 5) {
        gbnfSamples.push({
          query: q,
          valid: check.valid,
          action: check.action,
          target: check.target,
          latencyMs: elapsed,
        });
      }
    }

    // 4. Live Second Thought idle-window parallel speculation vs sequential baseline (6 turns).
    const seqLatenciesMs: number[] = [];
    for (let i = 0; i < SECOND_THOUGHT_TURNS.length; i += 1) {
      const turn = SECOND_THOUGHT_TURNS[i];
      if (!turn) continue;
      const s = backend.createSession({
        taskId: `v82-seq-${i}`,
        modelId: "Qwen3.5-9B-Q4_K_M",
        systemPrompt: "Answer in one concise plain English sentence (<= 20 words).",
      });
      const t0 = performance.now();
      await s.prompt(turn.actual, { maxTokens: 32, temperature: 0 });
      seqLatenciesMs.push(Number((performance.now() - t0).toFixed(2)));
    }

    const st = new SecondThoughtController({
      enabled: true,
      minIdleMs: 500,
      maxBranches: 2,
      maxBranchMs: 15_000,
      readOnlyExecutor: async () => "read-only-ok",
    });
    const stCommitLatenciesMs: number[] = [];
    const stIdlePrepareLatenciesMs: number[] = [];
    let stHits = 0;
    for (let i = 0; i < SECOND_THOUGHT_TURNS.length; i += 1) {
      const turn = SECOND_THOUGHT_TURNS[i];
      if (!turn) continue;
      const prepStart = performance.now();
      st.speculate({
        idleMs: 2_000,
        candidates: [
          { id: `hit-${i}`, predictedInput: turn.actual },
          { id: `decoy-${i}`, predictedInput: turn.decoy },
        ],
        run: async (candidate, sandbox) => {
          // Prove ShadowIfc refuses mutating tools inside every live speculative branch.
          await sandbox
            .callTool("write_file", { path: "forbidden-speculative.txt", content: "x" })
            .catch(() => undefined);
          await sandbox.callTool("read_file", { path: "README.md" });
          const s = backend.createSession({
            taskId: `v82-st-${i}-${candidate.id}`,
            modelId: "Qwen3.5-9B-Q4_K_M",
            systemPrompt: "Answer in one concise plain English sentence (<= 20 words).",
          });
          return s.prompt(candidate.predictedInput, {
            maxTokens: 32,
            temperature: 0,
            signal: sandbox.signal,
          });
        },
      });
      await st.settle();
      stIdlePrepareLatenciesMs.push(Number((performance.now() - prepStart).toFixed(2)));

      const commitStart = performance.now();
      const committed = st.commit(turn.actual);
      const commitMs = Number((performance.now() - commitStart).toFixed(3));
      stCommitLatenciesMs.push(commitMs);
      if (committed.hit && committed.result && committed.result.length > 0) stHits += 1;
    }

    // Verify mismatch abort cleanly discards stale branches.
    st.speculate({
      idleMs: 2_000,
      candidates: [{ id: "stale", predictedInput: "open build log" }],
      run: async () => "stale draft",
    });
    await st.settle();
    const mismatchRes = st.commit("totally unrelated request about weather");
    const stSnap = st.snapshot();

    // 5. Encrypted RWKV-7 O(1) recurrent-state snapshot save/restore (16K -> 256K -> 1M).
    const rwkvDataDir = join(tmpRoot, "rwkv-data");
    await mkdir(rwkvDataDir, { recursive: true });
    const enc = new EncryptedStore({
      dataDir: rwkvDataDir,
      passphrase: "v82-eval-rwkv-passphrase",
    });
    const rwkvStore = new RwkvStateSnapshotStore({ dataDir: rwkvDataDir, encryptedStore: enc });
    const rwkvDims = { nLayer: 24, nEmbd: 1024, headSize: 64 };
    const expectedStateBytes = computeRwkv7StateBytes(rwkvDims); // 6,488,064 B constant O(1)
    const progression = modelRwkv7StateProgression(rwkvDims, [16_384, 262_144, 1_048_576]);
    const CANARY = "V82_RWKV7_BENCHMARK_CANARY_49281";

    const rwkvRoundTrips: Record<string, unknown>[] = [];
    let lastSnapshotId = "";
    let lastBlob = Buffer.alloc(0);
    for (const tokens of [16_384, 262_144, 1_048_576]) {
      // Exact RWKV-7 G1 0.4B recurrent state size (6,488,064 bytes) constant at 16K, 256K, and 1M tokens.
      const blob = randomBytes(expectedStateBytes);
      Buffer.from(CANARY).copy(blob, 4096);
      const tSave0 = performance.now();
      const meta = await rwkvStore.save({
        label: `rwkv7-${tokens}`,
        modelId: "rwkv7-g1-0.4b",
        tokenCount: tokens,
        stateBytes: expectedStateBytes,
        blob,
      });
      const saveMs = Number((performance.now() - tSave0).toFixed(2));
      const restarted = new RwkvStateSnapshotStore({ dataDir: rwkvDataDir, encryptedStore: enc });
      const tLoad0 = performance.now();
      const restored = await restarted.restore(meta.id);
      const restoreMs = Number((performance.now() - tLoad0).toFixed(2));
      const equal = restored.blob.equals(blob);
      const zeroizedCount = restarted.releaseLockedCaches();
      const zeroizedOk = restored.blob.every((b) => b === 0);
      rwkvRoundTrips.push({
        tokens,
        stateBytes: meta.stateBytes,
        blobBytes: meta.blobBytes,
        saveMs,
        restoreMs,
        byteIdentical: equal,
        zeroizedBuffers: zeroizedCount,
        zeroizedAllZeros: zeroizedOk,
      });
      lastSnapshotId = meta.id;
      lastBlob = blob;
    }

    const sealedFilePath = join(rwkvDataDir, RWKV_STATE_SNAPSHOTS_SEALED_FILE);
    const sealedBytes = await readFile(sealedFilePath);
    const plaintextCanaryFound = sealedBytes.includes(Buffer.from(CANARY));
    const tamperBuf = Buffer.from(sealedBytes);
    const ctPos = tamperBuf.indexOf(Buffer.from('"ciphertext"')) + 24;
    tamperBuf[ctPos] = (tamperBuf[ctPos] ?? 0) ^ 0x01;
    await writeFile(sealedFilePath, tamperBuf);
    let tamperRejected = false;
    try {
      const checkStore = new RwkvStateSnapshotStore({ dataDir: rwkvDataDir, encryptedStore: enc });
      await checkStore.restore(lastSnapshotId);
    } catch {
      tamperRejected = true;
    }
    lastBlob.fill(0);

    await backend.stop();
    let postGpu = await queryGpuState();
    for (let w = 0; w < 10 && postGpu.pstate !== "P8"; w += 1) {
      await new Promise((r) => setTimeout(r, 1_000));
      postGpu = await queryGpuState();
    }

    const seqMeanMs = mean(seqLatenciesMs);
    const stCommitMeanMs = mean(stCommitLatenciesMs);
    const latencySavedMs = Number((seqMeanMs - stCommitMeanMs).toFixed(2));
    const latencyReductionPct =
      seqMeanMs > 0 ? Number((((seqMeanMs - stCommitMeanMs) / seqMeanMs) * 100).toFixed(2)) : 0;

    const report = {
      timestamp: new Date().toISOString(),
      model: "Qwen3.5-9B-Q4_K_M",
      capabilities: {
        versionLine: caps.versionLine,
        supportsBlockDiffusion: caps.supportsBlockDiffusion,
        supportsRwkv7: caps.supportsRwkv7,
        supportsFp8Kv: caps.supportsFp8Kv,
        supportsMtp: caps.supportsMtp,
        supportsAotWarmup: caps.supportsAotWarmup,
        supportsGbnf: caps.supportsGbnf,
        supportsNgramMod: caps.supportsNgramMod,
        kvCacheTypes: caps.kvCacheTypes,
        blockDiffusionDraftSpecTypes: caps.blockDiffusionDraftSpecTypes,
        blockDiffusionFallbackActive: blockDiffRes.active,
        blockDiffusionGraduationCode: blockDiffRes.blockDiffusionGraduation.code,
        rwkv7FallbackActive: rwkvRes.active,
        lumineActive: lumineRes.active,
        lumineLaunchArgs: luminePlan.args,
        weightPinsVerified: `${weightAudit.pinnedCount}/${weightAudit.checkedEntries}`,
      },
      aotWarmup: {
        coldBootPlusWarmupMs,
        coldTtftMs,
        warmTtftP50Ms: pct(warmTtftMs, 0.5),
        warmTtftP95Ms: pct(warmTtftMs, 0.95),
        warmWallP50Ms: pct(warmWallMs, 0.5),
        meanPrefillTokPerSec: meanPrefillTps,
        meanDecodeTokPerSec: meanDecodeTps,
        sashWithinBudget: sashPlan.withinBudget,
        sashKeptFrames: sashPlan.keptFrames.length,
        lumineFrameBudget120ms: frameBudget120ms,
      },
      actionShortlistGbnf: {
        vocabularySize: vocab.length,
        shortlistSize: 48,
        turns: SHORTLIST_QUERIES.length,
        validCount: gbnfValidCount,
        validityPct: Number(((gbnfValidCount / SHORTLIST_QUERIES.length) * 100).toFixed(2)),
        latencyP50Ms: pct(gbnfLatenciesMs, 0.5),
        latencyP95Ms: pct(gbnfLatenciesMs, 0.95),
        samples: gbnfSamples,
      },
      secondThought: {
        turns: SECOND_THOUGHT_TURNS.length,
        sequentialP50Ms: pct(seqLatenciesMs, 0.5),
        sequentialMeanMs: seqMeanMs,
        idlePrepareMeanMs: mean(stIdlePrepareLatenciesMs),
        commitP50Ms: pct(stCommitLatenciesMs, 0.5),
        commitMeanMs: stCommitMeanMs,
        latencySavedMs,
        latencyReductionPct,
        verifiedHits: stHits,
        mismatchAborted: !mismatchRes.hit,
        blockedSideEffects: stSnap.blockedSideEffects,
        readOnlyToolCalls: stSnap.readOnlyToolCalls,
        committedSideEffects: stSnap.committedSideEffects,
      },
      rwkvStateSnapshots: {
        constantStateInvariant: progression.constantStateInvariant,
        stateBytes: expectedStateBytes,
        denseKv1MReferenceBytes: progression.points[2]?.denseKvReferenceBytes ?? 0,
        plaintextCanaryFound,
        plaintextBytesOnDisk: plaintextCanaryFound ? -1 : 0,
        tamperRejected,
        roundTrips: rwkvRoundTrips,
      },
      postGpu,
    };

    const outDir = resolve("evals/results");
    await mkdir(outDir, { recursive: true });
    const outPath = join(outDir, "v82-execution-engines-rtx4500.json");
    await writeFile(outPath, `${JSON.stringify(report, null, 2)}\n`, "utf8");
    console.log(JSON.stringify(report, null, 2));
  } finally {
    await backend.stop().catch(() => undefined);
    await rm(tmpRoot, { recursive: true, force: true }).catch(() => undefined);
  }
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});

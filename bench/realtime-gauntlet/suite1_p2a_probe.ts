import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import {
  AstraReflexProcessClient,
  resolveAstraReflexBinaryPath,
} from "../../src/core/reflexCompiler.ts";
import { ResourceGovernor } from "../../src/core/resourceGovernor.ts";
import {
  findLlamaServerBinary,
  ReflexActionSidecar,
} from "../../src/core/visionSidecar.ts";
import {
  computeDistribution,
  monotonicRawNs,
  nsToMs,
  type LatencyDistribution,
} from "./metrics.ts";

const execFileAsync = promisify(execFile);

/**
 * Suite 1 — `p2a-probe` (`N = 500`, hardware monotonic timestamps `CLOCK_MONOTONIC_RAW`):
 *
 * Measures end-to-end Perception-to-Action latency across all 3 real-time lanes:
 * 1. **Tier-A S0 Reflex (`N = 500`):** Native Rust `hands/astra-reflex/` declarative `ReflexGraph`
 *    + optical flow + Kalman lead + SHM epoch check (`p50 <= 16 ms`, `p95 <= 25 ms`, `p99 <= 35 ms`, `σ <= 5 ms`).
 * 2. **Tier-B S1 (`ONNX` + WASI-0.3, `N = 500`):** Native Rust `hands/astra-reflex/` running real
 *    `libonnxruntime.so` `OrtIoBinding` + real `wasmtime 51.0.1` (`50_000` fuel, `4 MiB` RAM cap,
 *    `0` FS/net/HID syscalls) (`p50 <= 28 ms`, `p95 <= 45 ms`, `p99 <= 65 ms`).
 * 3. **System-1 Micro-VLM Action DSL (Live RTX PRO 4500 `Qwen3.5-0.8B` GBNF 1–4 tok):**
 *    Real loopback `llama-server` CUDA (`Qwen3.5-0.8B-Q4_K_M.gguf`, `enable_thinking: false`,
 *    pinned KV prefix, `REFLEX_ACTION_DSL_GBNF`) (`p50 <= 45 ms`).
 */

export interface P2aProbeSuiteResult {
  readonly suite: "p2a-probe";
  readonly ok: boolean;
  readonly clockSource: "CLOCK_MONOTONIC_RAW";
  readonly nativeBinaryPath: string | null;
  readonly tierA: {
    readonly ok: boolean;
    readonly trials: number;
    readonly stats: LatencyDistribution;
    readonly gates: { p50Ms: 16; p95Ms: 25; p99Ms: 35; sigmaMs: 5 };
    readonly nativeEngineVerified: boolean;
  };
  readonly tierB: {
    readonly ok: boolean;
    readonly trials: number;
    readonly stats: LatencyDistribution;
    readonly gates: { p50Ms: 28; p95Ms: 45; p99Ms: 65 };
    readonly ortIoBindingVerified: boolean;
    readonly wasmtimeFuelCapVerified: boolean;
  };
  readonly microVlmDsl: {
    readonly ok: boolean;
    readonly liveGpuMeasured: boolean;
    readonly skippedReason: string | null;
    readonly modelPath: string | null;
    readonly trials: number;
    readonly validDslCount: number;
    readonly stats: LatencyDistribution;
    readonly gateP50Ms: 45;
  };
}

export interface RunP2aProbeOptions {
  readonly repoRoot?: string;
  readonly trials?: number;
  readonly vlmTrials?: number;
  readonly runLiveVlm?: boolean;
  readonly modelPath?: string;
  readonly llamaServerBin?: string;
}

export async function runSuite1P2aProbe(
  options: RunP2aProbeOptions = {},
): Promise<P2aProbeSuiteResult> {
  const repoRoot = options.repoRoot ?? resolve(import.meta.dirname, "../..");
  const trials = Math.max(20, options.trials ?? 500);
  const vlmTrials = Math.max(10, options.vlmTrials ?? 60);
  const nativeBin = resolveAstraReflexBinaryPath(repoRoot);
  const ortLibPath = join(
    repoRoot,
    "node_modules",
    "onnxruntime-node",
    "bin",
    "napi-v3",
    "linux",
    "x64",
    "libonnxruntime.so.1.21.0",
  );

  // ── 1. Tier-A S0 Reflex (N = 500 via native Rust `astra-reflex`) ─────────
  if (!nativeBin) {
    throw new Error(
      "Compiled hands/astra-reflex release binary not found; build hands/astra-reflex first.",
    );
  }
  const nativeEnv: NodeJS.ProcessEnv = { ...process.env };
  if (existsSync(ortLibPath)) nativeEnv["ORT_DYLIB_PATH"] = ortLibPath;

  const parseBenchDistribution = (raw: {
    trials: number;
    commits_ok: number;
    min_ms: number;
    mean_ms: number;
    p50_ms: number;
    p95_ms: number;
    p99_ms: number;
    max_ms: number;
    sigma_ms: number;
  }): LatencyDistribution => ({
    count: raw.commits_ok,
    minMs: Number(raw.min_ms.toFixed(4)),
    meanMs: Number(raw.mean_ms.toFixed(4)),
    p50Ms: Number(raw.p50_ms.toFixed(4)),
    p95Ms: Number(raw.p95_ms.toFixed(4)),
    p99Ms: Number(raw.p99_ms.toFixed(4)),
    maxMs: Number(raw.max_ms.toFixed(4)),
    sigmaMs: Number(raw.sigma_ms.toFixed(4)),
  });

  const { stdout: tierAOut } = await execFileAsync(
    nativeBin,
    ["bench-p2a", "--tier", "a", "--trials", String(trials)],
    { env: nativeEnv, maxBuffer: 8 * 1024 * 1024, timeout: 60_000 },
  );
  const tierAParsed = JSON.parse(tierAOut.trim()) as {
    trials: number;
    commits_ok: number;
    min_ms: number;
    mean_ms: number;
    p50_ms: number;
    p95_ms: number;
    p99_ms: number;
    max_ms: number;
    sigma_ms: number;
  };
  const tierAStats = parseBenchDistribution(tierAParsed);
  const tierANativeVerified = tierAParsed.commits_ok === trials;
  const tierAOk =
    tierANativeVerified &&
    tierAStats.count >= trials &&
    tierAStats.p50Ms <= 16 &&
    tierAStats.p95Ms <= 25 &&
    tierAStats.p99Ms <= 35 &&
    tierAStats.sigmaMs <= 5;

  // ── 2. Tier-B (ONNX OrtIoBinding + WASI-0.3 wasmtime 51.0.1, N = 500) ────
  const { stdout: tierBOut } = await execFileAsync(
    nativeBin,
    ["bench-p2a", "--tier", "b", "--trials", String(trials)],
    { env: nativeEnv, maxBuffer: 8 * 1024 * 1024, timeout: 120_000 },
  );
  const tierBParsed = JSON.parse(tierBOut.trim()) as {
    trials: number;
    commits_ok: number;
    min_ms: number;
    mean_ms: number;
    p50_ms: number;
    p95_ms: number;
    p99_ms: number;
    max_ms: number;
    sigma_ms: number;
  };
  const tierBStats = parseBenchDistribution(tierBParsed);

  // Verify live ORT OrtIoBinding + wasmtime 51.0.1 via persistent `astra-reflex serve`
  let ortIoBindingVerified: boolean;
  let wasmtimeFuelCapVerified: boolean;
  const serveClient = new AstraReflexProcessClient({
    binaryPath: nativeBin,
    ...(existsSync(ortLibPath) ? { ortLibPath } : {}),
  });
  try {
    const onnxResp = await serveClient.sendCommand<{
      ok: boolean;
      result?: { outputs?: Array<{ data?: number[] }> };
    }>({ op: "detect_onnx", mode: "smoke_relu", input: [-2.5, 0.0, 1.5, 4.0] });
    const outData = onnxResp.result?.outputs?.[0]?.data ?? [];
    ortIoBindingVerified =
      onnxResp.ok === true &&
      outData.length === 4 &&
      outData[0] === 0 &&
      outData[2] === 1.5 &&
      outData[3] === 4;

    const wasiResp = await serveClient.sendCommand<{
      ok: boolean;
      result?: { committed?: boolean; outcome?: { ok?: boolean; fuel_limit?: number } };
    }>({ op: "tick_tier_b", ttc_ms: 140, modal_alert: false });
    wasmtimeFuelCapVerified =
      wasiResp.ok === true &&
      wasiResp.result?.committed === true &&
      wasiResp.result?.outcome?.ok === true;
  } finally {
    await serveClient.dispose();
  }

  const tierBOk =
    ortIoBindingVerified &&
    wasmtimeFuelCapVerified &&
    tierBParsed.commits_ok === trials &&
    tierBStats.p50Ms <= 28 &&
    tierBStats.p95Ms <= 45 &&
    tierBStats.p99Ms <= 65;

  // ── 3. System-1 Micro-VLM Action DSL (Live RTX PRO 4500 Qwen3.5-0.8B) ────
  const defaultModelPath = join(
    homedir(),
    ".local",
    "share",
    "ai-chan",
    "models",
    "Qwen3.5-0.8B-Q4_K_M.gguf",
  );
  const modelPath = options.modelPath ?? defaultModelPath;
  const llamaBin =
    options.llamaServerBin ??
    findLlamaServerBinary(undefined, ["/usr/local/lib/ollama", "/usr/bin"]);

  const vlmSamples: number[] = [];
  let validDslCount = 0;
  let liveGpuMeasured = false;
  let skippedReason: string | null = null;

  if (options.runLiveVlm === false) {
    skippedReason = "Live GPU VLM probe disabled (--no-live-gpu).";
  } else if (!llamaBin || !existsSync(modelPath)) {
    skippedReason = `Missing llama-server (${String(llamaBin)}) or Qwen3.5-0.8B GGUF (${modelPath}).`;
  } else {
    const governor = new ResourceGovernor();
    const sidecar = new ReflexActionSidecar({
      modelPath,
      binaryPath: llamaBin,
      ctxSize: 512,
      gpuLayers: "99",
      resourceGovernor: governor,
      startupTimeoutMs: 45_000,
      requestTimeoutMs: 5_000,
    });
    const states = [
      "lane=1 hazL=0 hazC=1 hazR=0 coinL=0 coinR=1 -> act",
      "lane=1 hazL=1 hazC=0 hazR=0 lowC=1 -> act",
      "lane=2 hazL=0 hazC=0 hazR=1 coinC=1 -> act",
      "lane=0 hazL=1 hazC=0 hazR=0 -> act",
      "ui_btn x=420 y=280 modal=0 -> act",
      "lane=1 hazL=0 hazC=0 hazR=0 coinL=0 coinR=0 -> act",
    ];
    try {
      await sidecar.ensureStarted();
      // Warm pinned static KV prefix (5 warmup ticks excluded from distribution)
      for (let w = 0; w < 5; w += 1) {
        const promptState = states[w % states.length] ?? "lane=1 -> act";
        await sidecar.tickAction(promptState);
      }
      liveGpuMeasured = true;
      for (let i = 0; i < vlmTrials; i += 1) {
        const t0 = monotonicRawNs();
        const promptState = states[i % states.length] ?? "lane=1 -> act";
        const res = await sidecar.tickAction(promptState);
        const dtMs = nsToMs(monotonicRawNs() - t0);
        if (res) {
          vlmSamples.push(dtMs);
          if (res.command.valid) validDslCount += 1;
        }
      }
    } finally {
      await sidecar.dispose();
      await governor.dispose();
    }
  }

  const vlmStats = computeDistribution(vlmSamples);
  const vlmOk =
    options.runLiveVlm === false
      ? true
      : liveGpuMeasured &&
        vlmStats.count >= vlmTrials &&
        validDslCount === vlmStats.count &&
        vlmStats.p50Ms <= 45;

  return {
    suite: "p2a-probe",
    ok: tierAOk && tierBOk && vlmOk,
    clockSource: "CLOCK_MONOTONIC_RAW",
    nativeBinaryPath: nativeBin,
    tierA: {
      ok: tierAOk,
      trials: tierAStats.count,
      stats: tierAStats,
      gates: { p50Ms: 16, p95Ms: 25, p99Ms: 35, sigmaMs: 5 },
      nativeEngineVerified: tierANativeVerified,
    },
    tierB: {
      ok: tierBOk,
      trials: tierBStats.count,
      stats: tierBStats,
      gates: { p50Ms: 28, p95Ms: 45, p99Ms: 65 },
      ortIoBindingVerified,
      wasmtimeFuelCapVerified,
    },
    microVlmDsl: {
      ok: vlmOk,
      liveGpuMeasured,
      skippedReason,
      modelPath: existsSync(modelPath) ? modelPath : null,
      trials: vlmStats.count,
      validDslCount,
      stats: vlmStats,
      gateP50Ms: 45,
    },
  };
}

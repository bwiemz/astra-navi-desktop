#!/usr/bin/env node
/**
 * Hardware Telemetry & PresentMon 2.x Frame-Time Benchmark Harness (`Phase v5.0`).
 *
 * Samples real NVIDIA GPU telemetry via:
 *   `nvidia-smi --query-gpu=timestamp,pstate,power.draw,memory.used,utilization.gpu,clocks.sm --format=csv,noheader,nounits -lms 100`
 * across:
 *   1. Idle baseline
 *   2. Active `Qwen3.5-9B-Q4_K_M` inference via loopback `llama-server`
 *   3. Game Mode yield (confirming GPU returns to idle P-state with 0 leftover compute PIDs)
 *
 * Also provides a real `PresentMon 2.x` CSV frame-time analyzer (`parsePresentMonCsv`,
 * `computeFrameTimeLows`, `comparePresentMonGameMode`) checking FPS mean, 1% low, and 0.1% low
 * against the `<= 2.0%` Game Mode regression exit gate.
 *
 * Usage:
 *   node scripts/benchmark-hardware-telemetry.ts [--idle-ms 5000] [--gamemode-ms 4000] [--out report.json] [--json]
 *   node scripts/benchmark-hardware-telemetry.ts --presentmon-baseline base.csv --presentmon-gamemode gm.csv --skip-inference
 */
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import {
  detectNvidiaGpuCapabilities,
  probeLlamaServerFp4Support,
  resolveEffectiveQuantProfile,
  type EffectiveQuantProfileResolution,
  type LlamaServerFp4Support,
  type NvidiaGpuDetectionResult,
} from "../src/core/gpuQuantSupport.ts";
import { modelsDir } from "../src/core/paths.ts";
import { buildLlamaServerEnv, findLlamaServerBinary } from "../src/core/visionSidecar.ts";
import { nvidiaSmiProgram } from "../src/core/windowsPrograms.ts";

const execFileAsync = promisify(execFile);

export const GAME_MODE_MAX_FPS_REGRESSION_PCT = 2.0 as const;

export interface NvidiaSmiSample {
  timestamp: string;
  pstate: string;
  powerDrawW: number;
  memoryUsedMiB: number;
  utilizationGpuPct: number;
  clocksSmMHz: number;
}

export interface StatTriple {
  min: number;
  mean: number;
  peak: number;
}

export interface NvidiaSmiSummary {
  sampleCount: number;
  durationSec: number;
  pstateDistribution: Record<string, { count: number; pct: number }>;
  powerW: StatTriple & { p95: number };
  memoryUsedMiB: StatTriple;
  utilizationGpuPct: StatTriple;
  clocksSmMHz: StatTriple;
}

export interface PresentMonRow {
  application: string;
  processId: number | null;
  presentRuntime: string | null;
  frameTimeMs: number;
  gpuTimeMs: number | null;
  cpuBusyMs: number | null;
  dropped: boolean;
}

export interface FrameTimeLowsMetrics {
  frameCount: number;
  meanFrameTimeMs: number;
  minFrameTimeMs: number;
  maxFrameTimeMs: number;
  p95FrameTimeMs: number;
  p99FrameTimeMs: number;
  p999FrameTimeMs: number;
  fpsMean: number;
  fps1PctLow: number;
  fps01PctLow: number;
}

export interface PresentMonComparison {
  baseline: FrameTimeLowsMetrics;
  gameMode: FrameTimeLowsMetrics;
  /** Positive means Game Mode was slower than baseline (regression); negative means faster. */
  fpsMeanDropPct: number;
  fps1PctLowDropPct: number;
  fps01PctLowDropPct: number;
  maxRegressionPct: number;
  maxAllowedRegressionPct: number;
  passed: boolean;
  reason: string;
}

function round(val: number, digits = 3): number {
  if (!Number.isFinite(val)) return 0;
  const factor = 10 ** digits;
  return Math.round(val * factor) / factor;
}

function percentileSorted(sortedAsc: readonly number[], p: number): number {
  if (sortedAsc.length === 0) return 0;
  if (sortedAsc.length === 1) return sortedAsc[0] ?? 0;
  const clamped = Math.max(0, Math.min(1, p));
  const idx = clamped * (sortedAsc.length - 1);
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  const loVal = sortedAsc[lo] ?? 0;
  const hiVal = sortedAsc[hi] ?? loVal;
  return loVal + (hiVal - loVal) * (idx - lo);
}

function summarizeNumbers(values: readonly number[]): StatTriple & { p95: number } {
  if (values.length === 0) {
    return { min: 0, mean: 0, peak: 0, p95: 0 };
  }
  const sorted = [...values].sort((a, b) => a - b);
  const sum = sorted.reduce((acc, v) => acc + v, 0);
  return {
    min: round(sorted[0] ?? 0, 2),
    mean: round(sum / sorted.length, 2),
    peak: round(sorted[sorted.length - 1] ?? 0, 2),
    p95: round(percentileSorted(sorted, 0.95), 2),
  };
}

function parseFiniteNumber(raw: string | undefined): number | null {
  if (!raw) return null;
  const cleaned = raw.trim();
  if (!cleaned || cleaned === "NA" || cleaned === "N/A" || cleaned === "-" || cleaned === "[N/A]") {
    return null;
  }
  const num = Number.parseFloat(cleaned);
  return Number.isFinite(num) ? num : null;
}

/**
 * Parses `nvidia-smi --query-gpu=timestamp,pstate,power.draw,memory.used,utilization.gpu,clocks.sm --format=csv,noheader,nounits`
 * CSV lines into structured `NvidiaSmiSample` records.
 */
export function parseNvidiaSmiTelemetryCsv(csvText: string): NvidiaSmiSample[] {
  const samples: NvidiaSmiSample[] = [];
  for (const rawLine of csvText.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("timestamp")) continue;
    const parts = line.split(",").map((part) => part.trim());
    if (parts.length < 6) continue;
    const timestamp = parts[0] ?? "";
    const pstate = parts[1] ?? "UNKNOWN";
    const powerDrawW = parseFiniteNumber(parts[2]);
    const memoryUsedMiB = parseFiniteNumber(parts[3]);
    const utilizationGpuPct = parseFiniteNumber(parts[4]);
    const clocksSmMHz = parseFiniteNumber(parts[5]);
    if (
      !timestamp ||
      powerDrawW === null ||
      memoryUsedMiB === null ||
      utilizationGpuPct === null ||
      clocksSmMHz === null
    ) {
      continue;
    }
    samples.push({
      timestamp,
      pstate,
      powerDrawW,
      memoryUsedMiB,
      utilizationGpuPct,
      clocksSmMHz,
    });
  }
  return samples;
}

/** Computes P-state distribution, VRAM, power, utilization, and SM clock statistics from `nvidia-smi` samples. */
export function summarizeNvidiaSmiSamples(
  samples: readonly NvidiaSmiSample[],
  sampleIntervalMs = 100,
): NvidiaSmiSummary {
  const pstateCounts = new Map<string, number>();
  for (const sample of samples) {
    pstateCounts.set(sample.pstate, (pstateCounts.get(sample.pstate) ?? 0) + 1);
  }
  const pstateDistribution: Record<string, { count: number; pct: number }> = {};
  for (const [state, count] of [...pstateCounts.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    pstateDistribution[state] = {
      count,
      pct: samples.length > 0 ? round((count / samples.length) * 100, 2) : 0,
    };
  }

  const power = summarizeNumbers(samples.map((s) => s.powerDrawW));
  const mem = summarizeNumbers(samples.map((s) => s.memoryUsedMiB));
  const util = summarizeNumbers(samples.map((s) => s.utilizationGpuPct));
  const clocks = summarizeNumbers(samples.map((s) => s.clocksSmMHz));

  return {
    sampleCount: samples.length,
    durationSec: round((samples.length * sampleIntervalMs) / 1000, 2),
    pstateDistribution,
    powerW: power,
    memoryUsedMiB: { min: mem.min, mean: mem.mean, peak: mem.peak },
    utilizationGpuPct: { min: util.min, mean: util.mean, peak: util.peak },
    clocksSmMHz: { min: clocks.min, mean: clocks.mean, peak: clocks.peak },
  };
}

function splitCsvLine(line: string): string[] {
  const fields: string[] = [];
  let current = "";
  let inQuotes = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i] ?? "";
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') {
        current += '"';
        i += 1;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (ch === "," && !inQuotes) {
      fields.push(current.trim());
      current = "";
    } else {
      current += ch;
    }
  }
  fields.push(current.trim());
  return fields;
}

/**
 * Parses `PresentMon 2.x` (and legacy PresentMon 1.x) CSV frame-time logs.
 * Supports `FrameTime` (PresentMon 2.x, in ms) and `MsBetweenPresents` (1.x/2.x alias),
 * plus `GPUTime`/`MsUntilRenderComplete`, `CPUBusy`, `Application`, `ProcessID`, `PresentRuntime`, `Dropped`.
 */
export function parsePresentMonCsv(csvText: string): PresentMonRow[] {
  const cleaned = csvText.replace(/^\uFEFF/, "");
  const lines = cleaned.split(/\r?\n/).filter((l) => l.trim().length > 0);
  if (lines.length < 2) return [];

  const headers = splitCsvLine(lines[0] ?? "").map((h) => h.toLowerCase());
  const findCol = (candidates: readonly string[]): number => {
    for (const cand of candidates) {
      const idx = headers.indexOf(cand.toLowerCase());
      if (idx !== -1) return idx;
    }
    return -1;
  };

  const appCol = findCol(["application", "processname"]);
  const pidCol = findCol(["processid", "pid"]);
  const runtimeCol = findCol(["presentruntime", "runtime"]);
  const frameTimeCol = findCol(["frametime", "msbetweenpresents", "msbetweendisplaychange"]);
  const gpuTimeCol = findCol(["gputime", "gpubusy", "msuntilrendercomplete"]);
  const cpuBusyCol = findCol(["cpubusy", "msincpulogic"]);
  const droppedCol = findCol(["dropped"]);

  if (frameTimeCol === -1) {
    throw new Error(
      `PresentMon CSV is missing required frame-time column (expected FrameTime or MsBetweenPresents; found: ${headers.join(", ")}).`,
    );
  }

  const rows: PresentMonRow[] = [];
  for (let i = 1; i < lines.length; i += 1) {
    const line = lines[i];
    if (!line) continue;
    const cols = splitCsvLine(line);
    const frameTimeMs = parseFiniteNumber(cols[frameTimeCol]);
    if (frameTimeMs === null || frameTimeMs <= 0) continue;
    const pid = pidCol >= 0 ? parseFiniteNumber(cols[pidCol]) : null;
    const gpuTimeMs = gpuTimeCol >= 0 ? parseFiniteNumber(cols[gpuTimeCol]) : null;
    const cpuBusyMs = cpuBusyCol >= 0 ? parseFiniteNumber(cols[cpuBusyCol]) : null;
    const droppedRaw = droppedCol >= 0 ? (cols[droppedCol] ?? "").toLowerCase() : "";
    rows.push({
      application: appCol >= 0 ? (cols[appCol] ?? "unknown") : "unknown",
      processId: pid !== null ? Math.trunc(pid) : null,
      presentRuntime: runtimeCol >= 0 ? (cols[runtimeCol] || null) : null,
      frameTimeMs,
      gpuTimeMs,
      cpuBusyMs,
      dropped: droppedRaw === "1" || droppedRaw === "true",
    });
  }
  return rows;
}

/**
 * Computes exact FPS mean, 1% low, 0.1% low, and frame-time percentiles from frame times (ms).
 *
 * Uses the standard gaming benchmark definition:
 * - `fpsMean = 1000 / mean(frameTimesMs)`
 * - `fps1PctLow = 1000 / mean(slowest ceil(1% * N) frames)`
 * - `fps01PctLow = 1000 / mean(slowest ceil(0.1% * N) frames)`
 */
export function computeFrameTimeLows(frameTimesMs: readonly number[]): FrameTimeLowsMetrics {
  const valid = frameTimesMs.filter((ms) => Number.isFinite(ms) && ms > 0);
  if (valid.length === 0) {
    return {
      frameCount: 0,
      meanFrameTimeMs: 0,
      minFrameTimeMs: 0,
      maxFrameTimeMs: 0,
      p95FrameTimeMs: 0,
      p99FrameTimeMs: 0,
      p999FrameTimeMs: 0,
      fpsMean: 0,
      fps1PctLow: 0,
      fps01PctLow: 0,
    };
  }

  const sortedAsc = [...valid].sort((a, b) => a - b);
  const n = sortedAsc.length;
  const meanFrameTimeMs = sortedAsc.reduce((acc, v) => acc + v, 0) / n;

  const slowest1PctCount = Math.max(1, Math.ceil(n * 0.01));
  const slowest1PctSlice = sortedAsc.slice(n - slowest1PctCount);
  const meanSlowest1PctMs =
    slowest1PctSlice.reduce((acc, v) => acc + v, 0) / slowest1PctSlice.length;

  const slowest01PctCount = Math.max(1, Math.ceil(n * 0.001));
  const slowest01PctSlice = sortedAsc.slice(n - slowest01PctCount);
  const meanSlowest01PctMs =
    slowest01PctSlice.reduce((acc, v) => acc + v, 0) / slowest01PctSlice.length;

  return {
    frameCount: n,
    meanFrameTimeMs: round(meanFrameTimeMs, 4),
    minFrameTimeMs: round(sortedAsc[0] ?? 0, 4),
    maxFrameTimeMs: round(sortedAsc[n - 1] ?? 0, 4),
    p95FrameTimeMs: round(percentileSorted(sortedAsc, 0.95), 4),
    p99FrameTimeMs: round(percentileSorted(sortedAsc, 0.99), 4),
    p999FrameTimeMs: round(percentileSorted(sortedAsc, 0.999), 4),
    fpsMean: round(1000 / meanFrameTimeMs, 2),
    fps1PctLow: round(1000 / meanSlowest1PctMs, 2),
    fps01PctLow: round(1000 / meanSlowest01PctMs, 2),
  };
}

/**
 * Compares baseline vs Astra Game Mode PresentMon 2.x frame-time metrics against
 * the Roadmap v5 `<= 2.0%` regression exit gate on FPS mean, 1% low, and 0.1% low.
 */
export function comparePresentMonGameMode(
  baseline: FrameTimeLowsMetrics,
  gameMode: FrameTimeLowsMetrics,
  maxAllowedRegressionPct = GAME_MODE_MAX_FPS_REGRESSION_PCT,
): PresentMonComparison {
  const dropPct = (baseVal: number, candVal: number): number => {
    if (!Number.isFinite(baseVal) || baseVal <= 0) return 0;
    return round(((baseVal - candVal) / baseVal) * 100, 3);
  };

  const fpsMeanDropPct = dropPct(baseline.fpsMean, gameMode.fpsMean);
  const fps1PctLowDropPct = dropPct(baseline.fps1PctLow, gameMode.fps1PctLow);
  const fps01PctLowDropPct = dropPct(baseline.fps01PctLow, gameMode.fps01PctLow);
  const maxRegressionPct = round(
    Math.max(0, fpsMeanDropPct, fps1PctLowDropPct, fps01PctLowDropPct),
    3,
  );
  const passed =
    baseline.frameCount > 0 &&
    gameMode.frameCount > 0 &&
    fpsMeanDropPct <= maxAllowedRegressionPct &&
    fps1PctLowDropPct <= maxAllowedRegressionPct &&
    fps01PctLowDropPct <= maxAllowedRegressionPct;

  const reason = passed
    ? `Game Mode frame-time delta passed <= ${maxAllowedRegressionPct}% gate (mean drop ${fpsMeanDropPct}%, 1% low drop ${fps1PctLowDropPct}%, 0.1% low drop ${fps01PctLowDropPct}%).`
    : `Game Mode frame-time regression exceeded ${maxAllowedRegressionPct}% gate (mean drop ${fpsMeanDropPct}%, 1% low drop ${fps1PctLowDropPct}%, 0.1% low drop ${fps01PctLowDropPct}%).`;

  return {
    baseline,
    gameMode,
    fpsMeanDropPct,
    fps1PctLowDropPct,
    fps01PctLowDropPct,
    maxRegressionPct,
    maxAllowedRegressionPct,
    passed,
    reason,
  };
}

// ---------- Live Sampling Helpers ----------

interface ActiveSampler {
  stop: () => Promise<NvidiaSmiSample[]>;
}

function startNvidiaSmiSampler(intervalMs = 100): ActiveSampler {
  const smiBin = nvidiaSmiProgram();
  if (!smiBin) {
    return { stop: async () => [] };
  }
  const child = spawn(
    smiBin,
    [
      "--query-gpu=timestamp,pstate,power.draw,memory.used,utilization.gpu,clocks.sm",
      "--format=csv,noheader,nounits",
      "-lms",
      String(Math.max(50, Math.trunc(intervalMs))),
    ],
    { stdio: ["ignore", "pipe", "pipe"], windowsHide: true },
  );
  let stdout = "";
  child.stdout?.on("data", (chunk: Buffer) => {
    stdout += chunk.toString("utf8");
  });

  const closed = new Promise<void>((resolvePromise) => {
    child.once("close", () => resolvePromise());
    child.once("error", () => resolvePromise());
  });

  return {
    stop: async () => {
      if (child.exitCode === null && !child.killed) {
        child.kill("SIGTERM");
        const killTimer = setTimeout(() => {
          if (child.exitCode === null) child.kill("SIGKILL");
        }, 1500);
        await closed;
        clearTimeout(killTimer);
      } else {
        await closed;
      }
      return parseNvidiaSmiTelemetryCsv(stdout);
    },
  };
}

export async function sampleNvidiaSmiLive(
  durationMs: number,
  intervalMs = 100,
): Promise<NvidiaSmiSample[]> {
  const sampler = startNvidiaSmiSampler(intervalMs);
  await new Promise((r) => setTimeout(r, Math.max(200, durationMs)));
  return sampler.stop();
}

async function listLlamaComputePids(): Promise<number[]> {
  try {
    const smiBin = nvidiaSmiProgram();
    if (!smiBin) return [];
    const { stdout } = await execFileAsync(
      smiBin,
      ["--query-compute-apps=pid,process_name", "--format=csv,noheader"],
      { timeout: 5000, windowsHide: true },
    );
    const pids: number[] = [];
    for (const line of stdout.split(/\r?\n/)) {
      const [pidRaw, procName] = line.split(",").map((p) => p.trim());
      if (pidRaw && procName && /llama-server/i.test(procName)) {
        const pid = Number.parseInt(pidRaw, 10);
        if (Number.isInteger(pid) && pid > 0) pids.push(pid);
      }
    }
    return pids;
  } catch {
    return [];
  }
}

async function allocateLoopbackPort(): Promise<number> {
  return new Promise((resolvePort, rejectPort) => {
    const srv = createServer();
    srv.unref();
    srv.on("error", rejectPort);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      if (!addr || typeof addr === "string") {
        srv.close(() => rejectPort(new Error("Could not allocate ephemeral loopback port.")));
        return;
      }
      const { port } = addr;
      srv.close((err) => (err ? rejectPort(err) : resolvePort(port)));
    });
  });
}

async function waitForLlamaHealth(baseUrl: string, timeoutMs = 60_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${baseUrl}/health`);
      if (res.ok) return;
    } catch {
      // still booting
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`Timed out waiting for llama-server /health at ${baseUrl}`);
}

async function stopChildCleanly(child: ChildProcess | null): Promise<void> {
  if (!child || child.exitCode !== null) return;
  const closed = new Promise<void>((resolvePromise) => {
    child.once("close", () => resolvePromise());
    child.once("error", () => resolvePromise());
  });
  child.kill("SIGTERM");
  const timer = setTimeout(() => {
    if (child.exitCode === null) child.kill("SIGKILL");
  }, 5_000);
  await closed;
  clearTimeout(timer);
}

interface InferenceWorkloadStats {
  modelPath: string;
  promptsCompleted: number;
  totalCompletionTokens: number;
  meanTokensPerSec: number;
  totalElapsedMs: number;
}

async function runLiveInferenceWorkload(options: {
  binaryPath: string;
  modelPath: string;
  promptCount: number;
  intervalMs: number;
}): Promise<{ summary: NvidiaSmiSummary; inference: InferenceWorkloadStats }> {
  const port = await allocateLoopbackPort();
  const apiKey = `bench-${randomBytes(12).toString("hex")}`;
  const baseUrl = `http://127.0.0.1:${port}`;
  const env = buildLlamaServerEnv(options.binaryPath, "99");

  let child: ChildProcess | null = null;
  let sampler: ActiveSampler | null = null;
  const cleanup = async (): Promise<void> => {
    if (sampler) {
      await sampler.stop().catch(() => undefined);
      sampler = null;
    }
    await stopChildCleanly(child);
    child = null;
  };

  const onSignal = (): void => {
    void cleanup().finally(() => process.exit(130));
  };
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);

  try {
    child = spawn(
      options.binaryPath,
      [
        "-m",
        options.modelPath,
        "--host",
        "127.0.0.1",
        "--port",
        String(port),
        "--api-key",
        apiKey,
        "-ngl",
        "99",
        "-c",
        "4096",
        "-np",
        "1",
        "-fa",
        "on",
        "-ctk",
        "q8_0",
        "-ctv",
        "q8_0",
      ],
      { env, stdio: ["ignore", "pipe", "pipe"], windowsHide: true },
    );

    await waitForLlamaHealth(baseUrl, 90_000);

    const prompts = [
      "Summarize the three core principles of memory-safe systems programming in 4 concise bullet points.",
      "Explain why quantized KV caches reduce VRAM pressure during long-context autoregressive decoding in 4 sentences.",
      "Compare monotonic update rollback floors against simple version string checks in 4 concise bullet points.",
      "List 4 engineering invariants for zero-plaintext local storage on desktop operating systems.",
    ];

    sampler = startNvidiaSmiSampler(options.intervalMs);
    const t0 = Date.now();
    let totalCompletionTokens = 0;
    const runs = Math.max(1, options.promptCount);

    for (let i = 0; i < runs; i += 1) {
      const prompt = prompts[i % prompts.length] ?? "Summarize memory-safe systems programming.";
      const res = await fetch(`${baseUrl}/v1/chat/completions`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify({
          model: "local",
          messages: [{ role: "user", content: prompt }],
          max_tokens: 160,
          temperature: 0.2,
          chat_template_kwargs: { enable_thinking: false },
        }),
      });
      if (!res.ok) {
        const body = await res.text().catch(() => "");
        throw new Error(`llama-server completion failed (HTTP ${res.status}): ${body.slice(0, 200)}`);
      }
      const data = (await res.json()) as {
        usage?: { completion_tokens?: number };
      };
      totalCompletionTokens += data.usage?.completion_tokens ?? 0;
    }

    const totalElapsedMs = Date.now() - t0;
    const samples = await sampler.stop();
    sampler = null;

    return {
      summary: summarizeNvidiaSmiSamples(samples, options.intervalMs),
      inference: {
        modelPath: options.modelPath,
        promptsCompleted: runs,
        totalCompletionTokens,
        meanTokensPerSec:
          totalElapsedMs > 0 ? round((totalCompletionTokens / totalElapsedMs) * 1000, 2) : 0,
        totalElapsedMs,
      },
    };
  } finally {
    process.removeListener("SIGINT", onSignal);
    process.removeListener("SIGTERM", onSignal);
    await cleanup();
  }
}

export interface HardwareTelemetryBenchmarkReport {
  schemaVersion: 1;
  timestamp: string;
  sampleIntervalMs: number;
  gpuDetection: NvidiaGpuDetectionResult;
  llamaFp4Support: LlamaServerFp4Support;
  defaultQuantResolution: EffectiveQuantProfileResolution;
  optInUnverifiedNvfp4Resolution: EffectiveQuantProfileResolution;
  workloads: {
    idle: NvidiaSmiSummary;
    activeInference: (NvidiaSmiSummary & { inference: InferenceWorkloadStats }) | null;
    gameModeYield: NvidiaSmiSummary;
  };
  powerDeltasW: {
    inferenceMinusIdleMeanW: number | null;
    inferenceMinusIdlePeakW: number | null;
    gameModeMinusIdleMeanW: number;
  };
  presentMonGameModeGate: PresentMonComparison | null;
  leftoverLlamaGpuPids: number[];
}

async function runCli(): Promise<void> {
  const args = process.argv.slice(2);
  const getArg = (flag: string): string | null => {
    const idx = args.indexOf(flag);
    return idx >= 0 ? (args[idx + 1] ?? null) : null;
  };
  const hasFlag = (flag: string): boolean => args.includes(flag);

  const idleMs = Number.parseInt(getArg("--idle-ms") ?? "5000", 10);
  const gameModeMs = Number.parseInt(getArg("--gamemode-ms") ?? "4000", 10);
  const settleMs = Number.parseInt(getArg("--settle-ms") ?? "8000", 10);
  const intervalMs = Number.parseInt(getArg("--interval-ms") ?? "100", 10);
  const promptCount = Number.parseInt(getArg("--inference-prompts") ?? "3", 10);
  const outPath = getArg("--out");
  const asJson = hasFlag("--json");
  const skipInference = hasFlag("--skip-inference");
  const pmBaselinePath = getArg("--presentmon-baseline");
  const pmGameModePath = getArg("--presentmon-gamemode");

  const binaryPath =
    getArg("--binary") ??
    findLlamaServerBinary(undefined, ["/usr/local/lib/ollama", "/usr/lib/ollama"]);
  const defaultModelPath = join(modelsDir(), "Qwen3.5-9B-Q4_K_M.gguf");
  const modelPath = getArg("--model") ?? (existsSync(defaultModelPath) ? defaultModelPath : null);

  const gpuDetection = await detectNvidiaGpuCapabilities();
  const llamaFp4Support = await probeLlamaServerFp4Support(binaryPath);
  const defaultQuantResolution = resolveEffectiveQuantProfile({
    gpu: gpuDetection.primaryGpu,
    runtimeSupport: llamaFp4Support,
  });
  const optInUnverifiedNvfp4Resolution = resolveEffectiveQuantProfile({
    preferredQuant: "NVFP4",
    optInFp4: true,
    evalNonRegressionVerified: false,
    artifactAvailable: false,
    gpu: gpuDetection.primaryGpu,
    runtimeSupport: llamaFp4Support,
  });

  const idleSamples = await sampleNvidiaSmiLive(idleMs, intervalMs);
  const idleSummary = summarizeNvidiaSmiSamples(idleSamples, intervalMs);

  let activeInferenceReport: (NvidiaSmiSummary & { inference: InferenceWorkloadStats }) | null = null;
  if (!skipInference && binaryPath && modelPath && existsSync(modelPath)) {
    const live = await runLiveInferenceWorkload({
      binaryPath,
      modelPath,
      promptCount,
      intervalMs,
    });
    activeInferenceReport = { ...live.summary, inference: live.inference };
    // Let GPU step down to idle P-state after llama-server shutdown (Game Mode yield check).
    if (settleMs > 0) {
      await new Promise((r) => setTimeout(r, settleMs));
    }
  }

  const gameModeSamples = await sampleNvidiaSmiLive(gameModeMs, intervalMs);
  const gameModeSummary = summarizeNvidiaSmiSamples(gameModeSamples, intervalMs);
  const leftoverLlamaGpuPids = await listLlamaComputePids();

  let presentMonGameModeGate: PresentMonComparison | null = null;
  if (pmBaselinePath && pmGameModePath) {
    const baseRows = parsePresentMonCsv(await readFile(pmBaselinePath, "utf8"));
    const gmRows = parsePresentMonCsv(await readFile(pmGameModePath, "utf8"));
    presentMonGameModeGate = comparePresentMonGameMode(
      computeFrameTimeLows(baseRows.map((r) => r.frameTimeMs)),
      computeFrameTimeLows(gmRows.map((r) => r.frameTimeMs)),
    );
  }

  const report: HardwareTelemetryBenchmarkReport = {
    schemaVersion: 1,
    timestamp: new Date().toISOString(),
    sampleIntervalMs: intervalMs,
    gpuDetection,
    llamaFp4Support,
    defaultQuantResolution,
    optInUnverifiedNvfp4Resolution,
    workloads: {
      idle: idleSummary,
      activeInference: activeInferenceReport,
      gameModeYield: gameModeSummary,
    },
    powerDeltasW: {
      inferenceMinusIdleMeanW: activeInferenceReport
        ? round(activeInferenceReport.powerW.mean - idleSummary.powerW.mean, 2)
        : null,
      inferenceMinusIdlePeakW: activeInferenceReport
        ? round(activeInferenceReport.powerW.peak - idleSummary.powerW.peak, 2)
        : null,
      gameModeMinusIdleMeanW: round(gameModeSummary.powerW.mean - idleSummary.powerW.mean, 2),
    },
    presentMonGameModeGate,
    leftoverLlamaGpuPids,
  };

  if (outPath) {
    await writeFile(resolve(outPath), `${JSON.stringify(report, null, 2)}\n`, "utf8");
  }

  if (asJson) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    const gpu = gpuDetection.primaryGpu;
    console.log(
      `GPU: ${gpu ? `${gpu.name} (SM ${gpu.computeCap} / ${gpu.smArch}, ${gpu.memoryTotalMiB} MiB, driver ${gpu.driverVersion}, blackwellSM120=${gpu.isBlackwellSm120})` : "none"}`,
    );
    console.log(
      `llama-server FP4 probe: version=${llamaFp4Support.version ?? "none"}, nvfp4=${llamaFp4Support.nvfp4Supported}, mxfp4=${llamaFp4Support.mxfp4Supported}, blackwellNativeFp4=${llamaFp4Support.blackwellNativeFp4Compiled}, quantizeMxfp4Moe=${llamaFp4Support.quantizeMxfp4MoeSupported}`,
    );
    console.log(
      `Quant gate: default=${defaultQuantResolution.effectiveQuant}, optInUnverifiedNVFP4=${optInUnverifiedNvfp4Resolution.effectiveQuant} (fallback=${optInUnverifiedNvfp4Resolution.fallbackOccurred})`,
    );
    console.log(
      `Idle (${idleSummary.sampleCount} samples): mean=${idleSummary.powerW.mean} W, peak=${idleSummary.powerW.peak} W, VRAM mean=${idleSummary.memoryUsedMiB.mean} MiB (peak ${idleSummary.memoryUsedMiB.peak} MiB), P-states=${JSON.stringify(idleSummary.pstateDistribution)}`,
    );
    if (activeInferenceReport) {
      console.log(
        `Active 9B Inference (${activeInferenceReport.sampleCount} samples, ${activeInferenceReport.inference.meanTokensPerSec} tok/s): mean=${activeInferenceReport.powerW.mean} W (+${report.powerDeltasW.inferenceMinusIdleMeanW} W vs idle), peak=${activeInferenceReport.powerW.peak} W, VRAM peak=${activeInferenceReport.memoryUsedMiB.peak} MiB, P-states=${JSON.stringify(activeInferenceReport.pstateDistribution)}`,
      );
    }
    console.log(
      `Game Mode Yield (${gameModeSummary.sampleCount} samples): mean=${gameModeSummary.powerW.mean} W (delta ${report.powerDeltasW.gameModeMinusIdleMeanW} W vs idle), VRAM peak=${gameModeSummary.memoryUsedMiB.peak} MiB, P-states=${JSON.stringify(gameModeSummary.pstateDistribution)}, leftoverLlamaPids=${leftoverLlamaGpuPids.length}`,
    );
    if (presentMonGameModeGate) {
      console.log(`PresentMon 2.x Gate: ${presentMonGameModeGate.passed ? "PASS" : "FAIL"} — ${presentMonGameModeGate.reason}`);
    }
  }

  if (leftoverLlamaGpuPids.length > 0 || (presentMonGameModeGate && !presentMonGameModeGate.passed)) {
    process.exitCode = 1;
  }
}

const isMain =
  process.argv[1] !== undefined &&
  resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));

if (isMain) {
  await runCli();
}

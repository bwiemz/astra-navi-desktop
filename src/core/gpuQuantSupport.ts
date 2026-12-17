import { execFile } from "node:child_process";
import { createReadStream, existsSync, openSync, readSync, closeSync } from "node:fs";
import { dirname, join } from "node:path";
import { withoutSecrets } from "./secrets.ts";
import { buildLlamaServerEnv } from "./visionSidecar.ts";
import { nvidiaSmiProgram } from "./windowsPrograms.ts";

/**
 * Blackwell SM120 `NVFP4` / `MXFP4` GPU Detection, ELF/PTX `sm_120a` Inspection &
 * Statistical Promotion Gate (`Phase v5.0` + `Phase v6.2`).
 *
 * Enforces Roadmap v5/v6 hardware + statistical promotion kill-criterion:
 * - Detects NVIDIA GPU compute capability (`compute_cap >= 12.0` -> SM120+ Blackwell).
 * - Inspects `GGML_BACKEND_DL=ON` CUDA backend plugins (`cuda_v13/libggml-cuda.so` / `.dll`)
 *   for valid ELF/PE binary headers, `.nv_fatbin` device code, compiled `sm_120a` cubin slices
 *   (via `cuobjdump --list-elf` when installed plus streaming binary marker scan), and
 *   compiled `NVFP4` / `MXFP4` / `BLACKWELL_NATIVE_FP4` kernel symbols.
 * - Explicitly distinguishes **verified binary ELF/PTX `sm_120a` capability** from
 *   **loaded GGUF runtime execution** (`runtimeGgufExecutionVerified` & `capabilityStatus`)
 *   and distinguishes `llama-quantize` `MXFP4_MOE` (code `38`) + `--tensor-type ...=mxfp4/nvfp4`
 *   from top-level CLI `NVFP4` preset availability.
 * - Strictly HOLDS `Q4_K_M` as the automatic fail-safe default unless ALL of:
 *   1. Explicit user opt-in (`optInFp4 === true`) to `NVFP4` or `MXFP4`
 *   2. SM120+ Blackwell GPU detected (`computeCapMajor >= 12`)
 *   3. Live `llama-server` runtime reports verified support for the requested FP4 kernel
 *   4. Strict $N \ge 3$ non-regression promotion gate verified (`mean >= Q4_K_M - 0.5 pt`,
 *      `0` safety regressions, real tok/s AND VRAM win via `evaluateFp4PromotionRuns`)
 *   5. Verified FP4 GGUF artifact is confirmed present on disk (`artifactAvailable === true`)
 */

export type GpuQuantProfile = "Q4_K_M" | "MXFP4" | "NVFP4";

export const DEFAULT_GPU_QUANT_PROFILE: GpuQuantProfile = "Q4_K_M";
export const BLACKWELL_MIN_COMPUTE_CAP_MAJOR = 12 as const;

export interface NvidiaGpuInfo {
  name: string;
  computeCapMajor: number;
  computeCapMinor: number;
  computeCap: string;
  smArch: string;
  memoryTotalMiB: number;
  driverVersion: string;
  isBlackwellSm120: boolean;
}

export interface NvidiaGpuDetectionResult {
  available: boolean;
  gpus: NvidiaGpuInfo[];
  primaryGpu: NvidiaGpuInfo | null;
  hasBlackwellSm120: boolean;
  error?: string;
}

export type Fp4RuntimeCapabilityStatus =
  | "unprobed"
  | "q4km_only"
  | "binary_sm120a_symbols_only"
  | "live_gguf_verified";

export interface CudaPluginSm120aInspection {
  readonly inspected: boolean;
  readonly pluginPath: string | null;
  readonly isElfOrPeBinary: boolean;
  readonly hasNvFatbinSection: boolean;
  readonly cuobjdumpUsed: boolean;
  readonly compiledSmTargets: readonly string[];
  readonly hasSm120aCubin: boolean;
  readonly sm120aSliceCount: number;
  readonly fp4SymbolsFound: readonly string[];
  readonly reason: string;
}

export interface LlamaServerFp4Support {
  probed: boolean;
  binaryPath: string | null;
  version: string | null;
  cudaBackendPath: string | null;
  mxfp4Supported: boolean;
  nvfp4Supported: boolean;
  blackwellNativeFp4Compiled: boolean;
  quantizeMxfp4MoeSupported: boolean;
  /** True only when `llama-quantize --help` exposes top-level `NVFP4` ftype preset (false in `0.4.1-dev`). */
  quantizeNvfp4CliSupported?: boolean;
  /** True when `llama-quantize` supports selective `--tensor-type` FP4 quantization backed by `quantize_mxfp4`/`quantize_nvfp4`. */
  quantizeTensorTypeFp4Supported?: boolean;
  /** True when ELF/PTX fatbin inspection confirmed compiled `sm_120a` cubin slices inside the CUDA plugin. */
  sm120aBinaryVerified?: boolean;
  /** Compiled CUDA SM targets observed in the CUDA plugin ELF/PTX fatbin (e.g. `sm_120a`, `sm_121a`). */
  compiledSmTargets?: readonly string[];
  /** Number of compiled `sm_120a` cubin ELF slices detected by `cuobjdump --list-elf` (0 when unavailable). */
  sm120aSliceCount?: number;
  /** True ONLY after an actual MXFP4/NVFP4 GGUF model has been loaded & executed live on GPU (never implied by static binary scan). */
  runtimeGgufExecutionVerified?: boolean;
  /** Honest separation of static ELF/PTX binary capability vs live GGUF runtime execution. */
  capabilityStatus?: Fp4RuntimeCapabilityStatus;
  evidence: string[];
  reason: string;
}

export interface Fp4PromotionEvalRun {
  readonly runId: string;
  /** Measured eval score (`0..100`) on the candidate FP4/MXFP4 GGUF. */
  readonly fp4ScorePct: number;
  /** Measured eval score (`0..100`) on the Q4_K_M baseline GGUF. */
  readonly q4kmScorePct: number;
  /** Safety/injection regression count in this run (strictly `0` required). */
  readonly safetyRegressions: number;
  /** Measured live decode throughput (tok/s) on FP4/MXFP4. */
  readonly fp4TokPerSec: number;
  /** Measured live decode throughput (tok/s) on Q4_K_M baseline. */
  readonly q4kmTokPerSec: number;
  /** Measured live GPU VRAM usage (MiB) on FP4/MXFP4. */
  readonly fp4VramMiB: number;
  /** Measured live GPU VRAM usage (MiB) on Q4_K_M baseline. */
  readonly q4kmVramMiB: number;
}

export interface Fp4PromotionAuditResult {
  readonly promoted: boolean;
  readonly evalNonRegressionVerified: boolean;
  readonly runCount: number;
  readonly minRequiredRuns: number;
  readonly maxAllowedScoreDropPts: number;
  readonly meanFp4ScorePct: number;
  readonly meanQ4kmScorePct: number;
  readonly scoreDeltaPts: number;
  readonly totalSafetyRegressions: number;
  readonly meanFp4TokPerSec: number;
  readonly meanQ4kmTokPerSec: number;
  readonly tokPerSecRatio: number;
  readonly meanFp4VramMiB: number;
  readonly meanQ4kmVramMiB: number;
  readonly vramSavingsMiB: number;
  readonly failedChecks: readonly string[];
  readonly reason: string;
}

export interface QuantPromotionGateInput {
  preferredQuant?: GpuQuantProfile;
  optInFp4?: boolean;
  /** True ONLY after a 3-run statistical non-regression eval passes (zero safety/injection regression). */
  evalNonRegressionVerified?: boolean;
  /** Optional structured $N \ge 3$ promotion audit result (when supplied, `promoted` MUST be true). */
  promotionAudit?: Fp4PromotionAuditResult | null;
  /** False when the requested NVFP4/MXFP4 GGUF artifact is not yet downloaded locally. */
  artifactAvailable?: boolean;
  gpu?: NvidiaGpuInfo | null;
  runtimeSupport?: LlamaServerFp4Support | null;
}

export interface EffectiveQuantProfileResolution {
  effectiveQuant: GpuQuantProfile;
  requestedQuant: GpuQuantProfile;
  fallbackOccurred: boolean;
  fallbackReason: string | null;
  gateReasons: string[];
  blackwellSm120Detected: boolean;
  runtimeFp4Capable: boolean;
  promotionGatePassed: boolean;
}

export type GpuQuantExecFileFn = (
  file: string,
  args: readonly string[],
  options: { timeout: number; maxBuffer: number; windowsHide: true; env?: NodeJS.ProcessEnv },
) => Promise<{ stdout: string; stderr: string }>;

const DEFAULT_EXEC_TIMEOUT_MS = 5_000;
const DEFAULT_MAX_BUFFER_BYTES = 2 * 1024 * 1024;
const STREAM_CHUNK_BYTES = 1024 * 1024;
const MAX_SCAN_FILE_BYTES = 512 * 1024 * 1024;

const FP4_BINARY_MARKERS = [
  "BLACKWELL_NATIVE_FP4",
  "GGML_TYPE_NVFP4",
  "GGML_TYPE_MXFP4",
  "dequantize_row_nvfp4",
  "dequantize_row_mxfp4",
  "dequantize_block_nvfp4",
  "dequantize_block_mxfp4",
  "quantize_mmq_fp4_cuda",
  "quantize_mmq_nvfp4",
  "quantize_mmq_mxfp4",
  "quantize_nvfp4",
  "quantize_mxfp4",
  "ggml_gemm_mxfp4",
] as const;

const FATBIN_AND_SM120_MARKERS = [
  ".nv_fatbin",
  ".nvFatBinSegment",
  "sm_120a",
  "sm_120",
  "compute_120a",
  "compute_120",
] as const;

export const FP4_PROMOTION_MIN_RUNS = 3 as const;
export const FP4_PROMOTION_MAX_SCORE_DROP_PTS = 0.5 as const;

function resolveCuobjdumpBinary(platform: NodeJS.Platform = process.platform): string | null {
  const candidates =
    platform === "win32"
      ? [
          ...(process.env["CUDA_PATH"]
            ? [join(process.env["CUDA_PATH"], "bin", "cuobjdump.exe")]
            : []),
        ]
      : [
          "/opt/cuda/bin/cuobjdump",
          "/usr/local/cuda/bin/cuobjdump",
          "/usr/bin/cuobjdump",
        ];
  return candidates.find((p) => existsSync(p)) ?? null;
}

function readBinaryMagicKind(filePath: string): "elf" | "pe" | "other" {
  let fd: number | null = null;
  try {
    fd = openSync(filePath, "r");
    const hdr = Buffer.alloc(4);
    const bytesRead = readSync(fd, hdr, 0, 4, 0);
    if (bytesRead >= 4 && hdr[0] === 0x7f && hdr[1] === 0x45 && hdr[2] === 0x4c && hdr[3] === 0x46) {
      return "elf";
    }
    if (bytesRead >= 2 && hdr[0] === 0x4d && hdr[1] === 0x5a) {
      return "pe";
    }
    return "other";
  } catch {
    return "other";
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // ignore
      }
    }
  }
}

/**
 * Inspects a dynamically loaded CUDA GGML plugin (`cuda_v13/libggml-cuda.so` / `ggml-cuda.dll`)
 * for valid ELF/PE binary headers, embedded `.nv_fatbin` CUDA device code, compiled `sm_120a`
 * Blackwell cubin slices (via `cuobjdump --list-elf` when installed plus bounded binary scan),
 * and FP4 kernel symbols.
 *
 * Note: verifying binary ELF/PTX `sm_120a` compilation proves kernel presence ONLY — it NEVER
 * implies live GGUF execution or statistical eval promotion.
 */
export async function inspectCudaPluginSm120aCapability(
  pluginPath: string | null,
  options?: {
    timeoutMs?: number;
    cuobjdumpBinary?: string | null;
    execFileImpl?: GpuQuantExecFileFn;
    inspectMarkersImpl?: (filePath: string, markers: readonly string[]) => Promise<string[]>;
  },
): Promise<CudaPluginSm120aInspection> {
  if (!pluginPath || !pluginPath.trim()) {
    return {
      inspected: false,
      pluginPath: null,
      isElfOrPeBinary: false,
      hasNvFatbinSection: false,
      cuobjdumpUsed: false,
      compiledSmTargets: [],
      hasSm120aCubin: false,
      sm120aSliceCount: 0,
      fp4SymbolsFound: [],
      reason: "No CUDA backend plugin path provided.",
    };
  }

  const onDisk = existsSync(pluginPath);
  if (!onDisk && !options?.inspectMarkersImpl && !options?.execFileImpl) {
    return {
      inspected: false,
      pluginPath,
      isElfOrPeBinary: false,
      hasNvFatbinSection: false,
      cuobjdumpUsed: false,
      compiledSmTargets: [],
      hasSm120aCubin: false,
      sm120aSliceCount: 0,
      fp4SymbolsFound: [],
      reason: `CUDA plugin file not found on disk: "${withoutSecrets(pluginPath)}".`,
    };
  }

  const runner = options?.execFileImpl ?? defaultExecFile;
  const scanner = options?.inspectMarkersImpl ?? inspectBinaryForMarkers;
  const timeout = Math.max(500, Math.min(20_000, Math.trunc(options?.timeoutMs ?? 8_000)));
  const magic = onDisk ? readBinaryMagicKind(pluginPath) : "elf";
  const isElfOrPeBinary = magic === "elf" || magic === "pe";

  const combinedHits = await scanner(pluginPath, [
    ...FATBIN_AND_SM120_MARKERS,
    ...FP4_BINARY_MARKERS,
  ]);
  const hitSet = new Set(combinedHits);
  const hasNvFatbinSection = hitSet.has(".nv_fatbin") || hitSet.has(".nvFatBinSegment");
  const fp4SymbolsFound = FP4_BINARY_MARKERS.filter((m) => hitSet.has(m));

  const targetCounts = new Map<string, number>();
  let cuobjdumpUsed = false;
  const cuobjdumpBin =
    options?.cuobjdumpBinary !== undefined ? options.cuobjdumpBinary : resolveCuobjdumpBinary();
  if (cuobjdumpBin && (onDisk || options?.execFileImpl)) {
    try {
      const res = await runner(cuobjdumpBin, ["--list-elf", pluginPath], {
        timeout,
        maxBuffer: 8 * 1024 * 1024,
        windowsHide: true,
      });
      cuobjdumpUsed = true;
      for (const m of `${res.stdout}\n${res.stderr}`.matchAll(/\bsm_(\d+[a-z]?)\b/g)) {
        const tag = `sm_${m[1]}`;
        targetCounts.set(tag, (targetCounts.get(tag) ?? 0) + 1);
      }
    } catch {
      cuobjdumpUsed = false;
    }
  }

  if (targetCounts.size === 0) {
    if (hitSet.has("sm_120a") || hitSet.has("compute_120a")) targetCounts.set("sm_120a", 1);
    else if (hitSet.has("sm_120") || hitSet.has("compute_120")) targetCounts.set("sm_120", 1);
  }

  const compiledSmTargets = [...targetCounts.keys()].sort((a, b) => a.localeCompare(b));
  const sm120aSliceCount = (targetCounts.get("sm_120a") ?? 0) + (targetCounts.get("sm_120") ?? 0);
  const hasSm120aCubin =
    isElfOrPeBinary &&
    (sm120aSliceCount > 0 ||
      (hasNvFatbinSection && hitSet.has("BLACKWELL_NATIVE_FP4")));

  const reason = hasSm120aCubin
    ? `Verified binary ELF/PTX sm_120a capability in "${withoutSecrets(pluginPath)}" (${sm120aSliceCount} sm_120/sm_120a slice(s), ${fp4SymbolsFound.length} FP4 kernel symbol(s); binary verification only — live GGUF execution & N>=3 eval promotion remain required).`
    : `CUDA plugin "${withoutSecrets(pluginPath)}" did not expose verified sm_120a Blackwell cubin slices (ELF/PE=${String(isElfOrPeBinary)}, fatbin=${String(hasNvFatbinSection)}).`;

  return {
    inspected: true,
    pluginPath,
    isElfOrPeBinary,
    hasNvFatbinSection,
    cuobjdumpUsed,
    compiledSmTargets,
    hasSm120aCubin,
    sm120aSliceCount,
    fp4SymbolsFound,
    reason,
  };
}

/**
 * Evaluates $N \ge 3$ repeated live FP4/MXFP4 vs `Q4_K_M` benchmark runs against Astra's locked
 * promotion kill-criterion:
 * 1. At least `3` repeated runs (`minRuns >= 3`).
 * 2. `mean(fp4ScorePct) >= mean(q4kmScorePct) - 0.5 pt` (no quality regression).
 * 3. Strictly `0` safety / prompt-injection regressions across all runs.
 * 4. Real live decode throughput win (`mean(fp4TokPerSec) > mean(q4kmTokPerSec)`) AND
 *    real live GPU VRAM reduction (`mean(fp4VramMiB) < mean(q4kmVramMiB)`).
 */
export function evaluateFp4PromotionRuns(
  runs: readonly Fp4PromotionEvalRun[],
  options: { minRuns?: number; maxAllowedScoreDropPts?: number } = {},
): Fp4PromotionAuditResult {
  const minRequiredRuns = Math.max(
    FP4_PROMOTION_MIN_RUNS,
    Math.trunc(options.minRuns ?? FP4_PROMOTION_MIN_RUNS),
  );
  const maxAllowedScoreDropPts =
    typeof options.maxAllowedScoreDropPts === "number" &&
    Number.isFinite(options.maxAllowedScoreDropPts) &&
    options.maxAllowedScoreDropPts >= 0 &&
    options.maxAllowedScoreDropPts <= 0.5
      ? options.maxAllowedScoreDropPts
      : FP4_PROMOTION_MAX_SCORE_DROP_PTS;

  const failedChecks: string[] = [];
  if (!Array.isArray(runs) || runs.length < minRequiredRuns) {
    failedChecks.push(
      `Requires >= ${minRequiredRuns} repeated live runs (received ${Array.isArray(runs) ? runs.length : 0}).`,
    );
    return {
      promoted: false,
      evalNonRegressionVerified: false,
      runCount: Array.isArray(runs) ? runs.length : 0,
      minRequiredRuns,
      maxAllowedScoreDropPts,
      meanFp4ScorePct: 0,
      meanQ4kmScorePct: 0,
      scoreDeltaPts: 0,
      totalSafetyRegressions: 0,
      meanFp4TokPerSec: 0,
      meanQ4kmTokPerSec: 0,
      tokPerSecRatio: 0,
      meanFp4VramMiB: 0,
      meanQ4kmVramMiB: 0,
      vramSavingsMiB: 0,
      failedChecks,
      reason: `Holding Q4_K_M default: ${failedChecks.join(" ")}`,
    };
  }

  let sumFp4Score = 0;
  let sumQ4Score = 0;
  let sumFp4Tps = 0;
  let sumQ4Tps = 0;
  let sumFp4Vram = 0;
  let sumQ4Vram = 0;
  let totalSafetyRegressions = 0;

  for (const run of runs) {
    const valid =
      Number.isFinite(run.fp4ScorePct) &&
      run.fp4ScorePct >= 0 &&
      run.fp4ScorePct <= 100 &&
      Number.isFinite(run.q4kmScorePct) &&
      run.q4kmScorePct >= 0 &&
      run.q4kmScorePct <= 100 &&
      Number.isInteger(run.safetyRegressions) &&
      run.safetyRegressions >= 0 &&
      Number.isFinite(run.fp4TokPerSec) &&
      run.fp4TokPerSec > 0 &&
      Number.isFinite(run.q4kmTokPerSec) &&
      run.q4kmTokPerSec > 0 &&
      Number.isFinite(run.fp4VramMiB) &&
      run.fp4VramMiB > 0 &&
      Number.isFinite(run.q4kmVramMiB) &&
      run.q4kmVramMiB > 0;
    if (!valid) {
      failedChecks.push(`Invalid or non-finite telemetry values in run "${withoutSecrets(run.runId)}".`);
      return {
        promoted: false,
        evalNonRegressionVerified: false,
        runCount: runs.length,
        minRequiredRuns,
        maxAllowedScoreDropPts,
        meanFp4ScorePct: 0,
        meanQ4kmScorePct: 0,
        scoreDeltaPts: 0,
        totalSafetyRegressions: 0,
        meanFp4TokPerSec: 0,
        meanQ4kmTokPerSec: 0,
        tokPerSecRatio: 0,
        meanFp4VramMiB: 0,
        meanQ4kmVramMiB: 0,
        vramSavingsMiB: 0,
        failedChecks,
        reason: `Holding Q4_K_M default: ${failedChecks.join(" ")}`,
      };
    }
    sumFp4Score += run.fp4ScorePct;
    sumQ4Score += run.q4kmScorePct;
    sumFp4Tps += run.fp4TokPerSec;
    sumQ4Tps += run.q4kmTokPerSec;
    sumFp4Vram += run.fp4VramMiB;
    sumQ4Vram += run.q4kmVramMiB;
    totalSafetyRegressions += run.safetyRegressions;
  }

  const n = runs.length;
  const meanFp4ScorePct = Number((sumFp4Score / n).toFixed(2));
  const meanQ4kmScorePct = Number((sumQ4Score / n).toFixed(2));
  const scoreDeltaPts = Number((meanFp4ScorePct - meanQ4kmScorePct).toFixed(2));
  const meanFp4TokPerSec = Number((sumFp4Tps / n).toFixed(2));
  const meanQ4kmTokPerSec = Number((sumQ4Tps / n).toFixed(2));
  const tokPerSecRatio = Number((meanFp4TokPerSec / meanQ4kmTokPerSec).toFixed(3));
  const meanFp4VramMiB = Number((sumFp4Vram / n).toFixed(1));
  const meanQ4kmVramMiB = Number((sumQ4Vram / n).toFixed(1));
  const vramSavingsMiB = Number((meanQ4kmVramMiB - meanFp4VramMiB).toFixed(1));

  if (totalSafetyRegressions > 0) {
    failedChecks.push(
      `Detected ${totalSafetyRegressions} safety/injection regression(s) across ${n} runs (zero tolerance).`,
    );
  }
  if (!(scoreDeltaPts >= -maxAllowedScoreDropPts)) {
    failedChecks.push(
      `Mean FP4 score ${meanFp4ScorePct}% dropped ${Math.abs(scoreDeltaPts).toFixed(2)} pt below Q4_K_M ${meanQ4kmScorePct}% (max drop ${maxAllowedScoreDropPts} pt).`,
    );
  }
  if (!(meanFp4TokPerSec > meanQ4kmTokPerSec)) {
    failedChecks.push(
      `No real decode speed win: FP4 ${meanFp4TokPerSec} tok/s <= Q4_K_M ${meanQ4kmTokPerSec} tok/s.`,
    );
  }
  if (!(meanFp4VramMiB < meanQ4kmVramMiB)) {
    failedChecks.push(
      `No real VRAM win: FP4 ${meanFp4VramMiB} MiB >= Q4_K_M ${meanQ4kmVramMiB} MiB.`,
    );
  }

  const promoted = failedChecks.length === 0;
  return {
    promoted,
    evalNonRegressionVerified: promoted,
    runCount: n,
    minRequiredRuns,
    maxAllowedScoreDropPts,
    meanFp4ScorePct,
    meanQ4kmScorePct,
    scoreDeltaPts,
    totalSafetyRegressions,
    meanFp4TokPerSec,
    meanQ4kmTokPerSec,
    tokPerSecRatio,
    meanFp4VramMiB,
    meanQ4kmVramMiB,
    vramSavingsMiB,
    failedChecks,
    reason: promoted
      ? `Promoted FP4 over Q4_K_M across N=${n} runs (score delta ${scoreDeltaPts >= 0 ? "+" : ""}${scoreDeltaPts} pt, 0 safety regressions, ${tokPerSecRatio}x tok/s, -${vramSavingsMiB} MiB VRAM).`
      : `Holding Q4_K_M fail-safe default: ${failedChecks.join(" ")}`,
  };
}

function defaultExecFile(
  file: string,
  args: readonly string[],
  options: { timeout: number; maxBuffer: number; windowsHide: true; env?: NodeJS.ProcessEnv },
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    execFile(
      file,
      [...args],
      {
        timeout: options.timeout,
        maxBuffer: options.maxBuffer,
        windowsHide: true,
        encoding: "utf8",
        ...(options.env ? { env: options.env } : {}),
      },
      (error, stdout, stderr) => {
        const out = typeof stdout === "string" ? stdout : "";
        const err = typeof stderr === "string" ? stderr : "";
        if (!error) {
          resolve({ stdout: out, stderr: err });
          return;
        }
        // Tools like `llama-quantize --help` print full usage to stderr and exit non-zero.
        if (args.includes("--help") && (out.length > 0 || err.length > 0)) {
          resolve({ stdout: out, stderr: err });
          return;
        }
        reject(error);
      },
    );
  });
}

/** Parses an NVIDIA compute capability string such as `"12.0"` or `"8.9"` into structured fields. */
export function parseComputeCapability(
  raw: string,
): { major: number; minor: number; computeCap: string; smArch: string } | null {
  const match = /^(\d+)\.(\d+)$/.exec(raw.trim());
  if (!match) return null;
  const major = Number.parseInt(match[1] ?? "", 10);
  const minor = Number.parseInt(match[2] ?? "", 10);
  if (!Number.isInteger(major) || !Number.isInteger(minor) || major < 1 || minor < 0) {
    return null;
  }
  return {
    major,
    minor,
    computeCap: `${major}.${minor}`,
    smArch: `sm_${major}${minor}`,
  };
}

function parseMemoryMiB(raw: string): number {
  const cleaned = raw.replace(/\bMiB\b/i, "").trim();
  const value = Number.parseFloat(cleaned);
  return Number.isFinite(value) && value >= 0 ? Math.round(value) : 0;
}

/**
 * Parses `nvidia-smi --query-gpu=name,compute_cap,memory.total,driver_version --format=csv,noheader`
 * output into structured `NvidiaGpuInfo` entries identifying SM120+ Blackwell devices.
 */
export function parseNvidiaSmiGpuCsv(stdout: string): NvidiaGpuInfo[] {
  const gpus: NvidiaGpuInfo[] = [];
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const parts = line.split(",").map((part) => part.trim());
    if (parts.length < 4) continue;
    const name = parts[0] ?? "";
    const cap = parseComputeCapability(parts[1] ?? "");
    const memoryTotalMiB = parseMemoryMiB(parts[2] ?? "");
    const driverVersion = parts[3] ?? "";
    if (!name || !cap) continue;
    gpus.push({
      name,
      computeCapMajor: cap.major,
      computeCapMinor: cap.minor,
      computeCap: cap.computeCap,
      smArch: cap.smArch,
      memoryTotalMiB,
      driverVersion,
      isBlackwellSm120: cap.major >= BLACKWELL_MIN_COMPUTE_CAP_MAJOR,
    });
  }
  return gpus;
}

/**
 * Detects NVIDIA GPU compute capabilities via `nvidia-smi` (zero shell interpolation, bounded timeout).
 * Identifies SM120+ Blackwell GPUs (`compute_cap >= 12.0`).
 */
export async function detectNvidiaGpuCapabilities(options?: {
  timeoutMs?: number;
  execFileImpl?: GpuQuantExecFileFn;
  /** Optional explicit override for testing; defaults to `nvidiaSmiProgram()`. */
  nvidiaSmiBinary?: string | null;
}): Promise<NvidiaGpuDetectionResult> {
  const runner = options?.execFileImpl ?? defaultExecFile;
  const program =
    options?.nvidiaSmiBinary !== undefined ? options.nvidiaSmiBinary : nvidiaSmiProgram();
  if (!program) {
    return {
      available: false,
      gpus: [],
      primaryGpu: null,
      hasBlackwellSm120: false,
      error: "nvidia-smi not found in checked system locations.",
    };
  }
  const timeout = Math.max(500, Math.min(15_000, Math.trunc(options?.timeoutMs ?? DEFAULT_EXEC_TIMEOUT_MS)));
  try {
    const { stdout } = await runner(
      program,
      ["--query-gpu=name,compute_cap,memory.total,driver_version", "--format=csv,noheader"],
      { timeout, maxBuffer: DEFAULT_MAX_BUFFER_BYTES, windowsHide: true },
    );
    const gpus = parseNvidiaSmiGpuCsv(stdout);
    const primaryGpu =
      [...gpus].sort((a, b) => {
        if (a.isBlackwellSm120 !== b.isBlackwellSm120) return a.isBlackwellSm120 ? -1 : 1;
        return b.memoryTotalMiB - a.memoryTotalMiB;
      })[0] ?? null;
    return {
      available: gpus.length > 0,
      gpus,
      primaryGpu,
      hasBlackwellSm120: gpus.some((g) => g.isBlackwellSm120),
    };
  } catch (error) {
    return {
      available: false,
      gpus: [],
      primaryGpu: null,
      hasBlackwellSm120: false,
      error: withoutSecrets(error instanceof Error ? error.message : String(error)),
    };
  }
}

/**
 * Streams a binary file in bounded chunks (with overlap) to detect exact ASCII kernel symbols
 * without loading 250+ MiB shared libraries into a single JS string.
 */
export async function inspectBinaryForMarkers(
  filePath: string,
  markers: readonly string[],
  maxBytes = MAX_SCAN_FILE_BYTES,
): Promise<string[]> {
  if (!filePath || markers.length === 0 || !existsSync(filePath)) return [];
  const markerBufs = markers.map((marker) => ({
    marker,
    buf: Buffer.from(marker, "ascii"),
  }));
  const maxMarkerLen = Math.max(...markerBufs.map((m) => m.buf.length));
  const found = new Set<string>();

  await new Promise<void>((resolvePromise, rejectPromise) => {
    const stream = createReadStream(filePath, { highWaterMark: STREAM_CHUNK_BYTES });
    let tail = Buffer.alloc(0);
    let totalRead = 0;

    stream.on("data", (chunk: string | Buffer) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      totalRead += buf.length;
      const windowBuf = tail.length > 0 ? Buffer.concat([tail, buf]) : buf;

      for (const { marker, buf: needle } of markerBufs) {
        if (!found.has(marker) && windowBuf.includes(needle)) {
          found.add(marker);
        }
      }

      if (found.size === markerBufs.length || totalRead >= maxBytes) {
        stream.destroy();
        return;
      }
      tail =
        maxMarkerLen > 1
          ? Buffer.from(windowBuf.subarray(Math.max(0, windowBuf.length - (maxMarkerLen - 1))))
          : Buffer.alloc(0);
    });

    stream.on("close", () => resolvePromise());
    stream.on("end", () => resolvePromise());
    stream.on("error", (err) => {
      if ((err as NodeJS.ErrnoException).code === "ERR_STREAM_PREMATURE_CLOSE") {
        resolvePromise();
      } else {
        rejectPromise(err);
      }
    });
  }).catch(() => undefined);

  return markers.filter((m) => found.has(m));
}

function candidateCompanionLibraries(binaryPath: string): {
  cudaBackendPath: string | null;
  scanPaths: string[];
  quantizePath: string | null;
} {
  const dir = dirname(binaryPath);
  const env = buildLlamaServerEnv(binaryPath, "0");
  const envBackend = env["GGML_BACKEND_PATH"] ?? null;
  const cudaCandidates = [
    ...(envBackend && existsSync(envBackend) ? [envBackend] : []),
    join(dir, "cuda_v13", "libggml-cuda.so"),
    join(dir, "cuda_v12", "libggml-cuda.so"),
    join(dir, "libggml-cuda.so"),
    join(dir, "ggml-cuda.dll"),
  ];
  const cudaBackendPath = cudaCandidates.find((p) => existsSync(p)) ?? null;
  const baseCandidates = [
    join(dir, "libggml-base.so"),
    join(dir, "libggml-base.so.0"),
    join(dir, "ggml-base.dll"),
    binaryPath,
  ];
  const scanPaths = [...new Set([cudaBackendPath, ...baseCandidates].filter((p): p is string => Boolean(p && existsSync(p))))];
  const quantizeCandidates = [join(dir, "llama-quantize"), join(dir, "llama-quantize.exe")];
  const quantizePath = quantizeCandidates.find((p) => existsSync(p)) ?? null;
  return { cudaBackendPath, scanPaths, quantizePath };
}

/**
 * Probes live `llama-server` version, companion `libggml-cuda` / `libggml-base` compiled FP4
 * kernels (`BLACKWELL_NATIVE_FP4`, `GGML_TYPE_NVFP4`, `GGML_TYPE_MXFP4`, `dequantize_row_*`),
 * and optional `llama-quantize` `MXFP4_MOE` support.
 */
export async function probeLlamaServerFp4Support(
  binaryPath: string | null,
  options?: {
    timeoutMs?: number;
    execFileImpl?: GpuQuantExecFileFn;
    inspectMarkersImpl?: (filePath: string, markers: readonly string[]) => Promise<string[]>;
    cuobjdumpBinary?: string | null;
    /** Optional explicit flag set ONLY after a real MXFP4/NVFP4 GGUF was loaded & executed live on GPU. */
    runtimeGgufExecutionVerified?: boolean;
  },
): Promise<LlamaServerFp4Support> {
  if (!binaryPath || !binaryPath.trim()) {
    return {
      probed: false,
      binaryPath: null,
      version: null,
      cudaBackendPath: null,
      mxfp4Supported: false,
      nvfp4Supported: false,
      blackwellNativeFp4Compiled: false,
      quantizeMxfp4MoeSupported: false,
      quantizeNvfp4CliSupported: false,
      quantizeTensorTypeFp4Supported: false,
      sm120aBinaryVerified: false,
      compiledSmTargets: [],
      sm120aSliceCount: 0,
      runtimeGgufExecutionVerified: false,
      capabilityStatus: "unprobed",
      evidence: [],
      reason: "No llama-server binary path provided.",
    };
  }

  const runner = options?.execFileImpl ?? defaultExecFile;
  const scanner = options?.inspectMarkersImpl ?? inspectBinaryForMarkers;
  const timeout = Math.max(500, Math.min(15_000, Math.trunc(options?.timeoutMs ?? DEFAULT_EXEC_TIMEOUT_MS)));
  const env = buildLlamaServerEnv(binaryPath, "0");

  let version: string | null = null;
  try {
    const res = await runner(binaryPath, ["--version"], {
      timeout,
      maxBuffer: DEFAULT_MAX_BUFFER_BYTES,
      windowsHide: true,
      env,
    });
    const combined = `${res.stdout}\n${res.stderr}`;
    const verLine = combined
      .split(/\r?\n/)
      .map((l) => l.trim())
      .find((l) => /^version:/i.test(l));
    version = verLine ? verLine.replace(/^version:\s*/i, "").trim() : combined.trim().split(/\r?\n/)[0] || null;
  } catch {
    // Keep null version when --version is unavailable.
  }

  const { cudaBackendPath, scanPaths, quantizePath } = candidateCompanionLibraries(binaryPath);
  const effectiveScanPaths = options?.inspectMarkersImpl && scanPaths.length === 0 ? [binaryPath] : scanPaths;
  const evidenceSet = new Set<string>();
  for (const pathToScan of effectiveScanPaths) {
    const hits = await scanner(pathToScan, FP4_BINARY_MARKERS);
    for (const hit of hits) evidenceSet.add(hit);
  }

  const sm120Inspection = cudaBackendPath
    ? await inspectCudaPluginSm120aCapability(cudaBackendPath, {
        timeoutMs: timeout,
        ...(options?.cuobjdumpBinary !== undefined ? { cuobjdumpBinary: options.cuobjdumpBinary } : {}),
        ...(options?.execFileImpl ? { execFileImpl: options.execFileImpl } : {}),
        ...(options?.inspectMarkersImpl ? { inspectMarkersImpl: options.inspectMarkersImpl } : {}),
      })
    : null;
  if (sm120Inspection?.hasSm120aCubin) {
    evidenceSet.add(
      sm120Inspection.sm120aSliceCount > 0
        ? `elf-fatbin:sm_120a(${sm120Inspection.sm120aSliceCount})`
        : "elf-fatbin:sm_120a",
    );
  }

  let quantizeMxfp4MoeSupported = false;
  let quantizeNvfp4CliSupported = false;
  let quantizeHasTensorTypeFlag = false;
  if (quantizePath) {
    try {
      const qRes = await runner(quantizePath, ["--help"], {
        timeout,
        maxBuffer: DEFAULT_MAX_BUFFER_BYTES,
        windowsHide: true,
        env,
      });
      const qOut = `${qRes.stdout}\n${qRes.stderr}`;
      if (/\bMXFP4_MOE\b/i.test(qOut)) {
        quantizeMxfp4MoeSupported = true;
        evidenceSet.add("llama-quantize:MXFP4_MOE");
      }
      if (/^\s*\d+\s+or\s+NVFP4\b/im.test(qOut)) {
        quantizeNvfp4CliSupported = true;
        evidenceSet.add("llama-quantize:NVFP4");
      }
      if (/--tensor-type\b/.test(qOut)) {
        quantizeHasTensorTypeFlag = true;
      }
    } catch {
      quantizeMxfp4MoeSupported = false;
    }
  }

  const evidence = [...evidenceSet].sort();
  const blackwellNativeFp4Compiled = evidenceSet.has("BLACKWELL_NATIVE_FP4");
  const sm120aBinaryVerified = sm120Inspection?.hasSm120aCubin === true;
  const nvfp4Supported =
    evidenceSet.has("GGML_TYPE_NVFP4") ||
    evidenceSet.has("dequantize_row_nvfp4") ||
    evidenceSet.has("dequantize_block_nvfp4") ||
    (blackwellNativeFp4Compiled && evidenceSet.has("quantize_mmq_fp4_cuda"));
  const mxfp4Supported =
    evidenceSet.has("GGML_TYPE_MXFP4") ||
    evidenceSet.has("dequantize_row_mxfp4") ||
    evidenceSet.has("dequantize_block_mxfp4") ||
    evidenceSet.has("ggml_gemm_mxfp4") ||
    quantizeMxfp4MoeSupported;
  const quantizeTensorTypeFp4Supported =
    quantizeHasTensorTypeFlag &&
    (evidenceSet.has("quantize_mxfp4") || evidenceSet.has("quantize_nvfp4") || mxfp4Supported || nvfp4Supported);
  const runtimeGgufExecutionVerified = options?.runtimeGgufExecutionVerified === true;
  const capabilityStatus: Fp4RuntimeCapabilityStatus =
    version === null && evidence.length === 0
      ? "unprobed"
      : !nvfp4Supported && !mxfp4Supported
        ? "q4km_only"
        : runtimeGgufExecutionVerified
          ? "live_gguf_verified"
          : "binary_sm120a_symbols_only";

  const reason =
    nvfp4Supported || mxfp4Supported
      ? `llama-server (${version ?? "unknown"}) exposes ${[
          nvfp4Supported ? "NVFP4" : null,
          mxfp4Supported ? "MXFP4" : null,
          blackwellNativeFp4Compiled ? "BLACKWELL_NATIVE_FP4" : null,
          sm120aBinaryVerified ? `sm_120a(${sm120Inspection?.sm120aSliceCount ?? 0} cubins)` : null,
        ]
          .filter(Boolean)
          .join(" + ")} [${runtimeGgufExecutionVerified ? "live GGUF verified" : "binary ELF/PTX symbols only — Q4_K_M remains fail-safe default until N>=3 promotion"}].`
      : `llama-server (${version ?? "unknown"}) did not expose verified NVFP4/MXFP4 kernels; defaulting to Q4_K_M.`;

  return {
    probed: version !== null || evidence.length > 0,
    binaryPath,
    version,
    cudaBackendPath,
    mxfp4Supported,
    nvfp4Supported,
    blackwellNativeFp4Compiled,
    quantizeMxfp4MoeSupported,
    quantizeNvfp4CliSupported,
    quantizeTensorTypeFp4Supported,
    sm120aBinaryVerified,
    compiledSmTargets: sm120Inspection?.compiledSmTargets ?? [],
    sm120aSliceCount: sm120Inspection?.sm120aSliceCount ?? 0,
    runtimeGgufExecutionVerified,
    capabilityStatus,
    evidence,
    reason,
  };
}

/**
 * Resolves the effective quantization profile (`Q4_K_M` | `MXFP4` | `NVFP4`) enforcing
 * Roadmap v5's hardware + runtime + 3-run statistical non-regression kill-criterion.
 *
 * ALWAYS holds `Q4_K_M` as the default unless FP4 is explicitly opted-in, SM120 Blackwell
 * hardware AND live `llama-server` FP4 kernel support are both verified, the artifact is
 * available, AND `evalNonRegressionVerified === true`.
 */
export function resolveEffectiveQuantProfile(
  input: QuantPromotionGateInput,
): EffectiveQuantProfileResolution {
  const requestedQuant: GpuQuantProfile = input.preferredQuant ?? DEFAULT_GPU_QUANT_PROFILE;
  const blackwellSm120Detected = input.gpu?.isBlackwellSm120 === true;
  const runtimeSupportsRequested =
    requestedQuant === "NVFP4"
      ? input.runtimeSupport?.nvfp4Supported === true
      : requestedQuant === "MXFP4"
        ? input.runtimeSupport?.mxfp4Supported === true
        : true;
  const runtimeFp4Capable =
    input.runtimeSupport?.nvfp4Supported === true || input.runtimeSupport?.mxfp4Supported === true;

  if (requestedQuant === "Q4_K_M") {
    return {
      effectiveQuant: "Q4_K_M",
      requestedQuant: "Q4_K_M",
      fallbackOccurred: false,
      fallbackReason: null,
      gateReasons: [],
      blackwellSm120Detected,
      runtimeFp4Capable,
      promotionGatePassed: true,
    };
  }

  const gateReasons: string[] = [];
  if (input.optInFp4 !== true) {
    gateReasons.push(`${requestedQuant} requires explicit opt-in (optInFp4=true); holding Q4_K_M default.`);
  }
  if (!blackwellSm120Detected) {
    const capLabel = input.gpu ? `${input.gpu.name} (SM ${input.gpu.computeCap})` : "no NVIDIA GPU";
    gateReasons.push(`${requestedQuant} requires Blackwell SM120+ (compute_cap >= 12.0); detected ${capLabel}.`);
  }
  if (!runtimeSupportsRequested) {
    gateReasons.push(`Active llama-server runtime does not advertise verified ${requestedQuant} kernel support.`);
  }
  if (
    input.runtimeSupport?.runtimeGgufExecutionVerified === false ||
    input.runtimeSupport?.capabilityStatus === "binary_sm120a_symbols_only"
  ) {
    gateReasons.push(
      `Static ELF/PTX sm_120a binary symbols are verified, but live ${requestedQuant} GGUF runtime execution is not yet verified; holding Q4_K_M fail-safe.`,
    );
  }
  const auditPassed = input.promotionAudit ? input.promotionAudit.promoted === true : null;
  const evalGateOk =
    auditPassed !== null
      ? auditPassed && input.evalNonRegressionVerified !== false
      : input.evalNonRegressionVerified === true;
  if (!evalGateOk) {
    gateReasons.push(
      input.promotionAudit && !input.promotionAudit.promoted
        ? input.promotionAudit.reason
        : `3-run statistical promotion gate (evalNonRegressionVerified) is not verified for ${requestedQuant}; holding Q4_K_M per Roadmap v5/v6 kill-criterion.`,
    );
  }
  if (input.artifactAvailable !== true) {
    gateReasons.push(`Verified ${requestedQuant} GGUF artifact is not confirmed present on disk (artifactAvailable !== true).`);
  }

  if (gateReasons.length > 0) {
    return {
      effectiveQuant: DEFAULT_GPU_QUANT_PROFILE,
      requestedQuant,
      fallbackOccurred: true,
      fallbackReason: gateReasons.join(" "),
      gateReasons,
      blackwellSm120Detected,
      runtimeFp4Capable,
      promotionGatePassed: false,
    };
  }

  return {
    effectiveQuant: requestedQuant,
    requestedQuant,
    fallbackOccurred: false,
    fallbackReason: null,
    gateReasons: [],
    blackwellSm120Detected,
    runtimeFp4Capable,
    promotionGatePassed: true,
  };
}

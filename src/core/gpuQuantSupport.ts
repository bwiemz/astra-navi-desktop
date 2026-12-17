import { execFile } from "node:child_process";
import { createReadStream, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { withoutSecrets } from "./secrets.ts";
import { buildLlamaServerEnv } from "./visionSidecar.ts";
import { nvidiaSmiProgram } from "./windowsPrograms.ts";

/**
 * Blackwell SM120 `NVFP4` / `MXFP4` GPU Detection & Runtime Capability Gate (`Phase v5.0`).
 *
 * Enforces Roadmap v5's hardware + statistical promotion kill-criterion:
 * - Detects NVIDIA GPU compute capability (`compute_cap >= 12.0` -> SM120+ Blackwell).
 * - Probes live `llama-server` and its companion `libggml-cuda` / `libggml-base` libraries
 *   for compiled `NVFP4` / `MXFP4` / `BLACKWELL_NATIVE_FP4` kernel support.
 * - Strictly HOLDS `Q4_K_M` as the default quantization profile unless ALL of:
 *   1. Explicit user opt-in (`optInFp4 === true`) to `NVFP4` or `MXFP4`
 *   2. SM120+ Blackwell GPU detected (`computeCapMajor >= 12`)
 *   3. Live `llama-server` runtime reports support for the requested FP4 kernel
 *   4. 3-run statistical non-regression promotion gate verified (`evalNonRegressionVerified === true`)
 *   5. Requested FP4 artifact is available (`artifactAvailable === true`)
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

export interface LlamaServerFp4Support {
  probed: boolean;
  binaryPath: string | null;
  version: string | null;
  cudaBackendPath: string | null;
  mxfp4Supported: boolean;
  nvfp4Supported: boolean;
  blackwellNativeFp4Compiled: boolean;
  quantizeMxfp4MoeSupported: boolean;
  evidence: string[];
  reason: string;
}

export interface QuantPromotionGateInput {
  preferredQuant?: GpuQuantProfile;
  optInFp4?: boolean;
  /** True ONLY after a 3-run statistical non-regression eval passes (zero safety/injection regression). */
  evalNonRegressionVerified?: boolean;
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
  "quantize_mmq_fp4_cuda",
  "ggml_gemm_mxfp4",
] as const;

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

  let quantizeMxfp4MoeSupported = false;
  if (quantizePath) {
    try {
      const qRes = await runner(quantizePath, ["--help"], {
        timeout,
        maxBuffer: DEFAULT_MAX_BUFFER_BYTES,
        windowsHide: true,
        env,
      });
      if (/\bMXFP4_MOE\b/i.test(`${qRes.stdout}\n${qRes.stderr}`)) {
        quantizeMxfp4MoeSupported = true;
        evidenceSet.add("llama-quantize:MXFP4_MOE");
      }
    } catch {
      quantizeMxfp4MoeSupported = false;
    }
  }

  const evidence = [...evidenceSet].sort();
  const blackwellNativeFp4Compiled = evidenceSet.has("BLACKWELL_NATIVE_FP4");
  const nvfp4Supported =
    evidenceSet.has("GGML_TYPE_NVFP4") ||
    evidenceSet.has("dequantize_row_nvfp4") ||
    (blackwellNativeFp4Compiled && evidenceSet.has("quantize_mmq_fp4_cuda"));
  const mxfp4Supported =
    evidenceSet.has("GGML_TYPE_MXFP4") ||
    evidenceSet.has("dequantize_row_mxfp4") ||
    evidenceSet.has("ggml_gemm_mxfp4") ||
    quantizeMxfp4MoeSupported;

  const reason =
    nvfp4Supported || mxfp4Supported
      ? `llama-server (${version ?? "unknown"}) exposes ${[
          nvfp4Supported ? "NVFP4" : null,
          mxfp4Supported ? "MXFP4" : null,
          blackwellNativeFp4Compiled ? "BLACKWELL_NATIVE_FP4" : null,
        ]
          .filter(Boolean)
          .join(" + ")} kernel symbols.`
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
  if (input.evalNonRegressionVerified !== true) {
    gateReasons.push(
      `3-run statistical promotion gate (evalNonRegressionVerified) is not verified for ${requestedQuant}; holding Q4_K_M per Roadmap v5 kill-criterion.`,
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

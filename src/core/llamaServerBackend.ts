import { execFile, spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, statSync } from "node:fs";
import { createServer } from "node:net";
import { totalmem } from "node:os";
import { basename } from "node:path";
import type { ChatHistoryItem } from "node-llama-cpp";
import {
  buildLlamaCpp10Args,
  estimateHybridKvCacheBreakdown,
  findCatalogEntry,
  resolveMtpLaunchConfig,
  type BrainModel,
  type LlamaCliKvPrecision,
  type LlamaCliSupportedFlags,
} from "./models.ts";
import {
  buildOpenAiToolNameMap,
  convertFunctionsToOpenAiTools,
  parseClaimDecisionScore,
  scrubSerializedJsonArguments,
  type ChatSessionLike,
  type ChatSessionPromptOptions,
  type OpenAiToolNameMap,
} from "./openaiBackend.ts";
import {
  assertProviderClassificationAllowed,
  normalizeMessagesToSimple,
  type DataClassification,
  type ModelSpec,
  type ProviderAdapter,
  type ProviderCompletionRequest,
  type ProviderResponse,
} from "./providers/types.ts";
import { GIB, MIB, type ResourceGovernor } from "./resourceGovernor.ts";
import { sameOriginRedirectsOnly } from "./sameOriginFetch.ts";
import {
  buildLlamaServerEnv,
  buildVisionMessages,
  findLlamaServerBinary,
  sanitizeVisionOutput,
  type VisionDescribeOptions,
  type VisionDescriber,
} from "./visionSidecar.ts";

/**
 * Opt-In Managed Loopback `llama-server` Unified LLM + Vision Backend (`R-7`).
 *
 * Strictly opt-in (`enabled: false` by default) and strictly loopback-only (`127.0.0.1`).
 * Runs a single managed `llama-server` child process authenticated with a per-launch random
 * 256-bit bearer token so 24–32 GB+ workstations can run `35B-A3B` MoE (`--n-cpu-moe`),
 * native Multi-Token Prediction (`--spec-type draft-mtp`), and multimodal `--mmproj` vision
 * inside ONE shared CUDA/Vulkan context (avoiding a duplicated ~300–500 MiB vision CUDA context).
 *
 * Security & correctness invariants:
 * - Binds strictly to `127.0.0.1` (never `0.0.0.0`, never LAN/internet).
 * - Generates a fresh per-spawn 32-byte random hex bearer token; never exposed in status or logs.
 * - Sends `chat_template_kwargs: { enable_thinking: false }` with automatic HTTP 400/422 retry
 *   fallback and strips `<think>...</think>` (including unclosed trailing `<think>` blocks) from
 *   both non-streaming and SSE-streamed responses (§3).
 * - Implements both `ProviderAdapter` (`id: "local-llama"`, `locality: "local-loopback"`) and
 *   `VisionDescriber` (`describeImage`) on the same running process.
 */

export const LOOPBACK_LLAMA_HOST = "127.0.0.1" as const;
const DEFAULT_STARTUP_TIMEOUT_MS = 45_000;
const DEFAULT_REQUEST_TIMEOUT_MS = 60_000;
const DEFAULT_IDLE_UNLOAD_MS = 0; // Managed main LLM stays warm unless user/governor/game yields it.
const DEFAULT_KILL_TIMEOUT_MS = 2_000;
const MAX_STDERR_TAIL_CHARS = 4_096;
const MAX_TOOL_STEPS = 8;
/** Typical CUDA/Vulkan driver context saved when unifying LLM + mmproj Vision in one llama-server process. */
export const ESTIMATED_UNIFIED_CUDA_SAVED_MB = 400;

export interface ManagedLlamaServerConfig {
  /** Strictly OFF by default until opted in. */
  enabled: boolean;
  /** Absolute path to the main GGUF model (e.g. `Qwen3.5-35B-A3B-Q4_K_M.gguf`). */
  modelPath: string;
  /** Optional display/model identifier reported to callers and OpenAI wire payloads. */
  modelId?: string;
  /** Optional matching multimodal projector GGUF (`--mmproj`) to serve LLM + Vision in one CUDA context. */
  mmprojPath?: string | null;
  /** Optional model metadata used by `resolveMtpLaunchConfig()` to auto-detect native MTP support. */
  modelMeta?: Pick<BrainModel, "supportsMtp" | "fileName" | "label"> | null;
  /** Context window size in tokens (`-c`, default 16_384). */
  contextSize?: number;
  /** GPU offload layer count (`-ngl`, `"99"` = full GPU, `"0"` = CPU-only, or integer). */
  gpuLayers?: number | "0" | "99";
  /** Flash attention toggle (`-fa on|off`, default true; disables V-cache quant when false). */
  flashAttention?: boolean;
  /** Main KV cache quantization precision (`-ctk`/`-ctv`, default `"q8_0"` when flashAttention is on). */
  kvCachePrecision?: LlamaCliKvPrecision;
  kvCacheKeyPrecision?: LlamaCliKvPrecision;
  kvCacheValuePrecision?: LlamaCliKvPrecision;
  /** Native Multi-Token Prediction (`--spec-type draft-mtp --spec-draft-n-max N`). */
  enableMtp?: boolean;
  mtpDraftTokens?: number;
  /** Optional external speculative draft GGUF (`-md`) when MTP is off. */
  draftModelPath?: string | null;
  /** Granular MoE expert CPU offload count (`--n-cpu-moe N`, clamped 1..256). */
  cpuMoeLayers?: number | null;
  /** Explicit MoE tensor override (`-ot`, e.g. `".ffn_.*_exps.=CPU"`). */
  moeTensorOverride?: string | null;
  moeCacheSizeMb?: number;
  moeCacheCpuShare?: number;
  /**
   * Explicit prompt-cache RAM ceiling in MiB (`--cache-ram <MiB>`).
   * When omitted, scales automatically with host RAM (`1024` for `<= 16 GiB`,
   * `2048` for `<= 32 GiB`, `4096` for `> 32 GiB`) so `llama-server` never
   * silently defaults to `8192 MiB`.
   */
  cacheRamMb?: number;
  /** Parallel request slots (`-np`, forced to `1` when MTP is active). */
  parallelSlots?: number;
  /** Optional explicit `llama-server` executable path. */
  binaryPath?: string;
  /** Optional explicit loopback port (0 = ephemeral free port on `127.0.0.1`). */
  port?: number;
}

export const DEFAULT_MANAGED_LLAMA_SERVER_CONFIG: Readonly<ManagedLlamaServerConfig> = {
  enabled: false,
  modelPath: "",
  contextSize: 16_384,
  gpuLayers: "99",
  flashAttention: true,
  kvCachePrecision: "q8_0",
  enableMtp: false,
  cpuMoeLayers: null,
  parallelSlots: 1,
};

export interface ManagedLlamaServerStatus {
  enabled: boolean;
  running: boolean;
  available: boolean;
  host: typeof LOOPBACK_LLAMA_HOST;
  port: number | null;
  endpoint: string | null;
  binaryPath: string | null;
  modelPath: string;
  modelId: string;
  mmprojPath: string | null;
  unifiedVisionActive: boolean;
  estimatedCudaContextSavedMb: number;
  gpuLayers: string;
  mtpEnabled: boolean;
  cpuMoeLayers: number | null;
  lastError: string | null;
}

export type ManagedLlamaSpawnFn = (
  command: string,
  args: readonly string[],
  options: {
    stdio: ["ignore", "ignore", "pipe"];
    shell: false;
    windowsHide: true;
    env: NodeJS.ProcessEnv;
  },
) => ChildProcess;

export interface ManagedLlamaServerBackendOptions {
  config: ManagedLlamaServerConfig | (() => ManagedLlamaServerConfig);
  extraBinDirs?: readonly string[];
  resourceGovernor?: ResourceGovernor;
  /** Returns true while a fullscreen game holds the local GPU (forces CPU `-ngl 0` or yield). */
  gpuBusy?: () => boolean;
  startupTimeoutMs?: number;
  requestTimeoutMs?: number;
  idleUnloadMs?: number;
  killTimeoutMs?: number;
  /** Optional host system RAM override (bytes) for deterministic `--cache-ram` sizing in tests. */
  hostRamBytes?: number;
  /** Optional `llama-server --help` capability probe override for deterministic tests. */
  probeCapabilities?: (binaryPath: string) => Promise<LlamaServerCapabilities>;
  fetchImpl?: typeof fetch;
  spawnImpl?: ManagedLlamaSpawnFn;
  allocatePort?: () => Promise<number>;
}

const HELP_PROBE_DEFAULT_TIMEOUT_MS = 3_000;
const HELP_PROBE_MAX_BUFFER_BYTES = 1024 * 1024;
const HELP_PROBE_CACHE_MAX_ENTRIES = 32;

export interface LlamaServerCapabilities {
  probed: boolean;
  binaryPath: string;
  mtimeMs: number;
  supportsCacheRam: boolean;
  /** Probed supported MoE cache size flag (e.g. `"--moe-cache-mib"`), or `null` if unsupported. */
  moeCacheSizeFlag: string | null;
  supportsMoeCacheCpuShare: boolean;
  supportsNCpuMoe: boolean;
  supportsCpuMoe: boolean;
  supportsSpecType: boolean;
  supportsMmproj: boolean;
  supportsNoMmprojOffload: boolean;
}

const capabilityCache = new Map<string, LlamaServerCapabilities>();

function hasHelpFlag(helpText: string, flag: string): boolean {
  const escaped = flag.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(?:^|[\\s,])${escaped}(?=$|[\\s,=])`, "m").test(helpText);
}

/** Parses `llama-server --help` output into verified CLI capability flags. */
export function parseLlamaServerHelpOutput(
  helpText: string,
  binaryPath = "",
  mtimeMs = 0,
): LlamaServerCapabilities {
  const moeCacheSizeFlag = hasHelpFlag(helpText, "--moe-cache-mib")
    ? "--moe-cache-mib"
    : hasHelpFlag(helpText, "--moe-cache-mb")
      ? "--moe-cache-mb"
      : hasHelpFlag(helpText, "--moe-cache-size")
        ? "--moe-cache-size"
        : null;
  return {
    probed: true,
    binaryPath,
    mtimeMs,
    supportsCacheRam: hasHelpFlag(helpText, "--cache-ram"),
    moeCacheSizeFlag,
    supportsMoeCacheCpuShare: hasHelpFlag(helpText, "--moe-cache-cpu-share"),
    supportsNCpuMoe: hasHelpFlag(helpText, "--n-cpu-moe"),
    supportsCpuMoe: hasHelpFlag(helpText, "--cpu-moe"),
    supportsSpecType: hasHelpFlag(helpText, "--spec-type"),
    supportsMmproj: hasHelpFlag(helpText, "--mmproj"),
    supportsNoMmprojOffload: hasHelpFlag(helpText, "--no-mmproj-offload"),
  };
}

function unprobedFallbackCapabilities(binaryPath: string, mtimeMs: number): LlamaServerCapabilities {
  return {
    probed: false,
    binaryPath,
    mtimeMs,
    // Keep explicit --cache-ram active on fallback so 16 GB PCs never hit llama-server's 8192 MiB default,
    // while strictly omitting unverified MoE cache flags.
    supportsCacheRam: true,
    moeCacheSizeFlag: null,
    supportsMoeCacheCpuShare: false,
    supportsNCpuMoe: true,
    supportsCpuMoe: true,
    supportsSpecType: true,
    supportsMmproj: true,
    supportsNoMmprojOffload: true,
  };
}

export function clearLlamaServerCapabilityCache(): void {
  capabilityCache.clear();
}

export type ExecFileHelpFn = (
  binaryPath: string,
  args: readonly string[],
  options: { timeout: number; maxBuffer: number; windowsHide: true; env: NodeJS.ProcessEnv },
) => Promise<{ stdout: string; stderr: string }>;

function defaultExecFileHelp(
  binaryPath: string,
  args: readonly string[],
  options: { timeout: number; maxBuffer: number; windowsHide: true; env: NodeJS.ProcessEnv },
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    execFile(binaryPath, [...args], { ...options, encoding: "utf8" }, (err, stdout, stderr) => {
      const out = typeof stdout === "string" ? stdout : "";
      const errText = typeof stderr === "string" ? stderr : "";
      if (!err) {
        resolve({ stdout: out, stderr: errText });
        return;
      }
      // Some llama-server builds print full --help text while exiting non-zero.
      const combined = `${out}\n${errText}`;
      if (hasHelpFlag(combined, "--ctx-size") || hasHelpFlag(combined, "--host") || hasHelpFlag(combined, "--port")) {
        resolve({ stdout: out, stderr: errText });
        return;
      }
      reject(err);
    });
  });
}

/**
 * Probes `llama-server --help` once per `(binaryPath, mtimeMs)` with zero shell interpolation
 * (`execFile`) and a bounded timeout so only verified flags are emitted on launch.
 */
export async function probeLlamaServerCapabilities(
  binaryPath: string,
  options?: {
    timeoutMs?: number;
    execFileImpl?: ExecFileHelpFn;
    forceRefresh?: boolean;
  },
): Promise<LlamaServerCapabilities> {
  let mtimeMs: number;
  try {
    mtimeMs = Math.trunc(statSync(binaryPath).mtimeMs);
  } catch {
    mtimeMs = 0;
  }
  const cacheKey = `${binaryPath}\0${mtimeMs}`;
  if (!options?.forceRefresh && !options?.execFileImpl) {
    const cached = capabilityCache.get(cacheKey);
    if (cached) return cached;
  }

  const timeout = Math.max(250, Math.min(10_000, Math.trunc(options?.timeoutMs ?? HELP_PROBE_DEFAULT_TIMEOUT_MS)));
  const runner = options?.execFileImpl ?? defaultExecFileHelp;
  let caps: LlamaServerCapabilities;
  try {
    const { stdout, stderr } = await runner(binaryPath, ["--help"], {
      timeout,
      maxBuffer: HELP_PROBE_MAX_BUFFER_BYTES,
      windowsHide: true,
      env: buildLlamaServerEnv(binaryPath, "0"),
    });
    const combined = `${stdout}\n${stderr}`;
    const looksLikeLlamaHelp =
      hasHelpFlag(combined, "--ctx-size") ||
      hasHelpFlag(combined, "--host") ||
      hasHelpFlag(combined, "--port") ||
      hasHelpFlag(combined, "--cache-ram") ||
      hasHelpFlag(combined, "--n-cpu-moe") ||
      hasHelpFlag(combined, "--moe-cache-mib");
    caps = looksLikeLlamaHelp
      ? parseLlamaServerHelpOutput(combined, binaryPath, mtimeMs)
      : unprobedFallbackCapabilities(binaryPath, mtimeMs);
  } catch {
    caps = unprobedFallbackCapabilities(binaryPath, mtimeMs);
  }

  if (!options?.execFileImpl && mtimeMs > 0) {
    if (capabilityCache.size >= HELP_PROBE_CACHE_MAX_ENTRIES) {
      const oldestKey = capabilityCache.keys().next().value;
      if (oldestKey !== undefined) capabilityCache.delete(oldestKey);
    }
    capabilityCache.set(cacheKey, caps);
  }
  return caps;
}

/**
 * Computes a safe explicit `--cache-ram <MiB>` ceiling scaled to host RAM so `llama-server`
 * never silently defaults to `8192 MiB` and thrashes 16 GB PCs:
 * - `<= 16 GiB` host RAM -> `1024 MiB`
 * - `<= 32 GiB` host RAM -> `2048 MiB`
 * - `> 32 GiB` host RAM  -> `4096 MiB`
 */
export function resolveDefaultCacheRamMb(hostRamBytes: number = totalmem()): number {
  const safeBytes = Number.isFinite(hostRamBytes) && hostRamBytes > 0 ? hostRamBytes : 16 * GIB;
  if (safeBytes <= 16 * GIB) return 1024;
  if (safeBytes <= 32 * GIB) return 2048;
  return 4096;
}

export interface ManagedLlamaResourceFootprintInput {
  modelPath: string;
  mmprojPath?: string | null;
  modelId?: string;
  gpuLayers: string;
  contextSize: number;
  kvKeyPrecision: LlamaCliKvPrecision;
  kvValuePrecision: LlamaCliKvPrecision;
  parallelSlots: number;
  mtpEnabled: boolean;
  cpuMoeLayers: number | null;
  moeTensorOverride?: string | null;
  cacheRamMb: number;
  /** Optional weight overrides for deterministic unit tests (defaults to `statSync`). */
  modelBytesOverride?: number;
  mmprojBytesOverride?: number;
}

export interface ManagedLlamaResourceFootprint {
  vramBytes: number;
  ramBytes: number;
  breakdown: {
    modelWeightsVramBytes: number;
    modelWeightsRamBytes: number;
    moeCpuSpillBytes: number;
    kvCacheBytes: number;
    mmprojWeightsBytes: number;
    vitScratchBytes: number;
    cacheRamBytes: number;
    runtimeOverheadVramBytes: number;
    runtimeOverheadRamBytes: number;
  };
}

const KV_PRECISION_BYTE_FACTOR: Readonly<Record<LlamaCliKvPrecision, number>> = {
  f16: 1.0,
  q8_0: 0.55,
  f8_e4m3: 0.52,
  q4_0: 0.3,
};

/**
 * Accurately accounts for managed `llama-server` GPU VRAM and host CPU RAM usage across:
 * model weights, KV cache (hybrid-aware for catalog models, scaled by parallel slots & MTP),
 * multimodal projector (`mmproj`) weights + ViT tile scratch, host `--cache-ram`, and
 * MoE expert CPU spill (`--n-cpu-moe` / `-ot ...=CPU`).
 */
export function estimateManagedLlamaResourceFootprint(
  input: ManagedLlamaResourceFootprintInput,
): ManagedLlamaResourceFootprint {
  const catalogModel =
    (input.modelId ? findCatalogEntry(input.modelId)?.model : null) ??
    findCatalogEntry(basename(input.modelPath))?.model ??
    null;

  let modelBytes = input.modelBytesOverride;
  if (modelBytes === undefined) {
    try {
      modelBytes = statSync(input.modelPath).size;
    } catch {
      modelBytes = catalogModel?.sizeBytes ?? 4 * GIB;
    }
  }
  modelBytes = Math.max(0, Math.round(modelBytes));

  let mmprojWeightsBytes = 0;
  if (input.mmprojPath) {
    if (input.mmprojBytesOverride !== undefined) {
      mmprojWeightsBytes = Math.max(0, Math.round(input.mmprojBytesOverride));
    } else {
      try {
        mmprojWeightsBytes = statSync(input.mmprojPath).size;
      } catch {
        mmprojWeightsBytes = catalogModel?.mmproj?.sizeBytes ?? 512 * MIB;
      }
    }
  }

  // ViT vision encoder activations / tile compute scratch when multimodal projection is active.
  const vitScratchBytes = input.mmprojPath
    ? Math.max(384 * MIB, Math.round(mmprojWeightsBytes * 0.5))
    : 0;

  const isCpu = input.gpuLayers === "0";
  const totalLayers =
    catalogModel?.attentionLayout?.totalLayers ??
    (modelBytes >= 14 * GIB ? 48 : modelBytes >= 6 * GIB ? 36 : 32);

  // Estimate MoE routed-expert fraction spilled to host CPU RAM when offloading experts.
  const expertFraction =
    catalogModel?.totalParamsB &&
    catalogModel?.activeParamsB &&
    catalogModel.totalParamsB > catalogModel.activeParamsB
      ? Math.max(0.55, Math.min(0.85, 1 - catalogModel.activeParamsB / catalogModel.totalParamsB))
      : 0.78;

  let moeCpuSpillBytes = 0;
  if (!isCpu) {
    if (input.moeTensorOverride && /cpu/i.test(input.moeTensorOverride)) {
      moeCpuSpillBytes = Math.round(modelBytes * expertFraction);
    } else if (typeof input.cpuMoeLayers === "number" && input.cpuMoeLayers > 0) {
      const layerFraction = Math.min(1, input.cpuMoeLayers / Math.max(1, totalLayers));
      moeCpuSpillBytes = Math.round(modelBytes * expertFraction * layerFraction);
    }
  }

  let modelWeightsVramBytes: number;
  let modelWeightsRamBytes: number;
  if (isCpu) {
    modelWeightsVramBytes = 0;
    modelWeightsRamBytes = modelBytes;
    moeCpuSpillBytes = 0;
  } else {
    const parsedNgl = Number.parseInt(input.gpuLayers, 10);
    const gpuLayerFrac =
      input.gpuLayers === "99" || !Number.isFinite(parsedNgl) || parsedNgl >= totalLayers
        ? 1
        : Math.max(0, Math.min(1, parsedNgl / Math.max(1, totalLayers)));
    const residentAfterMoeSpill = Math.max(0, modelBytes - moeCpuSpillBytes);
    modelWeightsVramBytes = Math.round(residentAfterMoeSpill * gpuLayerFrac);
    modelWeightsRamBytes = Math.max(0, modelBytes - modelWeightsVramBytes);
  }

  const effectiveSlots = input.mtpEnabled
    ? 1
    : Math.max(1, Math.min(8, Math.floor(input.parallelSlots || 1)));
  const effectiveCtx = Math.max(512, Math.trunc(input.contextSize || 16_384));
  let baseKvBytes: number;
  if (catalogModel) {
    const kBytes = estimateHybridKvCacheBreakdown(catalogModel, effectiveCtx, input.kvKeyPrecision).totalBytes;
    const vBytes = estimateHybridKvCacheBreakdown(catalogModel, effectiveCtx, input.kvValuePrecision).totalBytes;
    baseKvBytes = Math.round((kBytes + vBytes) / 2) * effectiveSlots;
  } else {
    const f16BytesPerToken = Math.max(
      16_384,
      Math.min(262_144, Math.round((Math.max(modelBytes, GIB) / (4 * GIB)) * 49_152)),
    );
    const avgPrecisionFactor =
      (KV_PRECISION_BYTE_FACTOR[input.kvKeyPrecision] +
        KV_PRECISION_BYTE_FACTOR[input.kvValuePrecision]) /
      2;
    baseKvBytes = Math.round(effectiveCtx * f16BytesPerToken * avgPrecisionFactor) * effectiveSlots;
  }
  const mtpDraftKvBytes = input.mtpEnabled ? 64 * MIB : 0;
  const kvCacheBytes = baseKvBytes + mtpDraftKvBytes;

  // Host prompt-cache RAM (`--cache-ram <MiB>`) always lives in CPU RAM.
  const cacheRamBytes = Math.max(0, Math.round(input.cacheRamMb)) * MIB;
  const runtimeOverheadVramBytes = isCpu ? 0 : 384 * MIB;
  const runtimeOverheadRamBytes = 256 * MIB;

  const vramBytes = isCpu
    ? 0
    : modelWeightsVramBytes +
      kvCacheBytes +
      mmprojWeightsBytes +
      vitScratchBytes +
      runtimeOverheadVramBytes;
  const ramBytes =
    (isCpu
      ? modelWeightsRamBytes + kvCacheBytes + mmprojWeightsBytes + vitScratchBytes
      : modelWeightsRamBytes) +
    cacheRamBytes +
    runtimeOverheadRamBytes;

  return {
    vramBytes,
    ramBytes,
    breakdown: {
      modelWeightsVramBytes,
      modelWeightsRamBytes,
      moeCpuSpillBytes,
      kvCacheBytes,
      mmprojWeightsBytes,
      vitScratchBytes,
      cacheRamBytes,
      runtimeOverheadVramBytes,
      runtimeOverheadRamBytes,
    },
  };
}

const THINK_REJECTION_RE =
  /chat_template_kwargs|enable_thinking|extra_body|unknown[\s_-]*field|unrecognized|additional[\s_-]*propert|extra_forbidden|unexpected[\s_-]*field/i;

/**
 * Strips `<think>...</think>` blocks and any unclosed trailing `<think>...` block in linear time
 * (preserving ordinary text outside thinking tags).
 */
export function stripThinkingBlocks(raw: string): string {
  if (!raw || !raw.toLowerCase().includes("<think>")) return raw;
  return raw
    .replace(/<think>[\s\S]*?<\/think>/gi, "")
    .replace(/<think>[\s\S]*$/gi, "")
    .replace(/^\s+/, "");
}

/**
 * Stateful streaming filter that strips `<think>...</think>` blocks even when opening or
 * closing tags arrive split across SSE chunk boundaries.
 */
export class StreamingThinkStripper {
  private inThink = false;
  private pending = "";

  push(chunk: string): string {
    if (!chunk) return "";
    let buf = this.pending + chunk;
    this.pending = "";
    let out = "";

    while (buf.length > 0) {
      if (this.inThink) {
        const lower = buf.toLowerCase();
        const closeIdx = lower.indexOf("</think>");
        if (closeIdx !== -1) {
          buf = buf.slice(closeIdx + "</think>".length);
          this.inThink = false;
          continue;
        }
        // Keep up to 7 trailing chars in case `</think>` spans across chunks.
        const keep = Math.min(buf.length, "</think>".length - 1);
        this.pending = buf.slice(buf.length - keep);
        return out;
      }

      const lower = buf.toLowerCase();
      const openIdx = lower.indexOf("<think>");
      if (openIdx !== -1) {
        out += buf.slice(0, openIdx);
        buf = buf.slice(openIdx + "<think>".length);
        this.inThink = true;
        continue;
      }

      // Check for a partial `<think>` prefix at the end of the buffer.
      const lastLt = buf.lastIndexOf("<");
      if (lastLt !== -1 && buf.length - lastLt < "<think>".length) {
        const tail = buf.slice(lastLt).toLowerCase();
        if ("<think>".startsWith(tail)) {
          out += buf.slice(0, lastLt);
          this.pending = buf.slice(lastLt);
          return out;
        }
      }

      out += buf;
      return out;
    }
    return out;
  }

  flush(): string {
    if (this.inThink) {
      this.pending = "";
      return "";
    }
    const rest = this.pending;
    this.pending = "";
    return rest;
  }
}

function normalizeGpuLayers(gpuLayers: number | "0" | "99" | undefined, gpuBusy: boolean): string {
  if (gpuBusy) return "0";
  if (gpuLayers === undefined) return "99";
  if (gpuLayers === "0" || gpuLayers === "99") return gpuLayers;
  if (Number.isFinite(gpuLayers) && gpuLayers >= 0) {
    return String(Math.min(999, Math.floor(gpuLayers)));
  }
  return "99";
}

function normalizeCpuMoeLayers(raw: number | null | undefined, gpuLayers: string): number | null {
  if (gpuLayers === "0") return null;
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw < 1) return null;
  return Math.min(256, Math.floor(raw));
}

export interface ManagedLlamaServerArgsInput {
  config: ManagedLlamaServerConfig;
  port: number;
  apiKey: string;
  gpuBusy?: boolean;
  /** Host system RAM in bytes used to size default `--cache-ram` when `config.cacheRamMb` is unset. */
  hostRamBytes?: number;
  /** Optional capabilities returned by `probeLlamaServerCapabilities()`. */
  capabilities?: LlamaServerCapabilities | null;
}

/**
 * Builds deterministic loopback-only `llama-server` arguments combining `buildLlamaCpp10Args`
 * (MTP, MoE `--n-cpu-moe` / `-ot`, Vulkan-safe KV quantization, host-RAM-scaled `--cache-ram`,
 * and probed MoE cache flags) with `--host 127.0.0.1`, `--port`, `--api-key`, `-ngl`, and
 * optional unified `--mmproj` vision projector.
 */
export function buildManagedLlamaServerArgs(input: ManagedLlamaServerArgsInput): {
  args: string[];
  gpuLayers: string;
  mtpEnabled: boolean;
  cpuMoeLayers: number | null;
  unifiedVision: boolean;
  cacheRamMb: number;
  kvKeyPrecision: LlamaCliKvPrecision;
  kvValuePrecision: LlamaCliKvPrecision;
  parallelSlots: number;
} {
  const cfg = input.config;
  const gpuLayers = normalizeGpuLayers(cfg.gpuLayers, input.gpuBusy === true);
  const flashAttention = cfg.flashAttention !== false;
  const mtpResolved = resolveMtpLaunchConfig(cfg.modelMeta ?? { fileName: cfg.modelPath, label: cfg.modelId ?? "" }, {
    enabled: cfg.enableMtp,
    draftTokens: cfg.mtpDraftTokens,
    flashAttentionSafe: flashAttention,
    preferQuantizedMainKv: (cfg.kvCachePrecision ?? "q8_0") !== "f16",
  });
  const cpuMoeLayers = normalizeCpuMoeLayers(cfg.cpuMoeLayers, gpuLayers);
  const requestedCacheRamMb =
    typeof cfg.cacheRamMb === "number" && Number.isFinite(cfg.cacheRamMb) && cfg.cacheRamMb >= 0
      ? Math.round(cfg.cacheRamMb)
      : resolveDefaultCacheRamMb(input.hostRamBytes);
  const caps = input.capabilities ?? null;
  const emitCacheRam = caps ? caps.supportsCacheRam : true;
  const supportedFlags: LlamaCliSupportedFlags = {
    cacheRam: emitCacheRam,
    moeCacheSizeFlag: caps?.moeCacheSizeFlag ?? null,
    moeCacheCpuShare: caps?.supportsMoeCacheCpuShare ?? false,
  };
  const kvKeyPrecision: LlamaCliKvPrecision =
    cfg.kvCacheKeyPrecision ?? cfg.kvCachePrecision ?? mtpResolved.mainKvKeyPrecision;
  const requestedKvVal: LlamaCliKvPrecision =
    cfg.kvCacheValuePrecision ?? cfg.kvCachePrecision ?? mtpResolved.mainKvValuePrecision;
  const kvValuePrecision: LlamaCliKvPrecision = flashAttention ? requestedKvVal : "f16";

  const baseArgs = buildLlamaCpp10Args({
    modelPath: cfg.modelPath,
    contextSize: cfg.contextSize ?? 16_384,
    draftModelPath: mtpResolved.enabled ? null : (cfg.draftModelPath ?? null),
    ...(mtpResolved.enabled
      ? {
          mtpDraftTokens: mtpResolved.mtpDraftTokens,
          mtpDraftKvPrecision: mtpResolved.mtpDraftKvPrecision,
        }
      : {}),
    kvCachePrecision: cfg.kvCachePrecision ?? mtpResolved.mainKvKeyPrecision,
    ...(cfg.kvCacheKeyPrecision ? { kvCacheKeyPrecision: cfg.kvCacheKeyPrecision } : {}),
    ...(cfg.kvCacheValuePrecision ? { kvCacheValuePrecision: cfg.kvCacheValuePrecision } : {}),
    ...(cpuMoeLayers !== null ? { moeCpuOffloadLayers: cpuMoeLayers } : {}),
    ...(cfg.moeTensorOverride ? { moeTensorOverride: cfg.moeTensorOverride } : {}),
    ...(cfg.moeCacheSizeMb ? { moeCacheSizeMb: cfg.moeCacheSizeMb } : {}),
    ...(cfg.moeCacheCpuShare ? { moeCacheCpuShare: cfg.moeCacheCpuShare } : {}),
    ...(emitCacheRam ? { cacheRamMb: requestedCacheRamMb } : {}),
    supportedFlags,
    flashAttention,
  });

  const args: string[] = [
    ...baseArgs,
    "--host",
    LOOPBACK_LLAMA_HOST,
    "--port",
    String(input.port),
    "--api-key",
    input.apiKey,
    "-ngl",
    gpuLayers,
  ];

  const mmprojPath = cfg.mmprojPath?.trim() || null;
  const unifiedVision = mmprojPath !== null;
  if (mmprojPath) {
    args.push("--mmproj", mmprojPath);
    if (gpuLayers === "0") {
      args.push("--no-mmproj-offload");
    }
  }

  const effectiveParallelSlots = mtpResolved.enabled
    ? 1
    : typeof cfg.parallelSlots === "number" && cfg.parallelSlots >= 1
      ? Math.min(8, Math.floor(cfg.parallelSlots))
      : 1;
  if (!mtpResolved.enabled && typeof cfg.parallelSlots === "number" && cfg.parallelSlots >= 1) {
    args.push("-np", String(effectiveParallelSlots));
  }

  return {
    args,
    gpuLayers,
    mtpEnabled: mtpResolved.enabled,
    cpuMoeLayers,
    unifiedVision,
    cacheRamMb: emitCacheRam ? requestedCacheRamMb : 0,
    kvKeyPrecision,
    kvValuePrecision,
    parallelSlots: effectiveParallelSlots,
  };
}

async function allocateLoopbackPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.unref();
    server.on("error", reject);
    server.listen(0, LOOPBACK_LLAMA_HOST, () => {
      const addr = server.address();
      if (typeof addr === "object" && addr && addr.port > 0) {
        const port = addr.port;
        server.close(() => resolve(port));
      } else {
        server.close(() => reject(new Error("Could not allocate 127.0.0.1 port for llama-server.")));
      }
    });
  });
}

function redactToken(text: string, token: string | null): string {
  if (!token) return text;
  return text.split(token).join("[hidden]");
}

interface WireMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string | null;
  tool_calls?: {
    id: string;
    type: "function";
    function: { name: string; arguments: string };
  }[];
  tool_call_id?: string;
}

function historyToWireMessages(
  systemPrompt: string,
  history: readonly ChatHistoryItem[],
  nameMap?: OpenAiToolNameMap,
): WireMessage[] {
  const wire: WireMessage[] = [];
  if (systemPrompt.trim()) {
    wire.push({ role: "system", content: systemPrompt });
  }
  let callCounter = 0;
  for (const item of history) {
    if (item.type === "system") continue;
    if (item.type === "user") {
      wire.push({ role: "user", content: item.text });
      continue;
    }
    if (item.type === "model") {
      const textParts: string[] = [];
      const toolCalls: NonNullable<WireMessage["tool_calls"]> = [];
      const toolResults: WireMessage[] = [];
      for (const part of item.response) {
        if (typeof part === "string") {
          if (part.length > 0) textParts.push(part);
        } else if (part.type === "functionCall") {
          callCounter += 1;
          const callId = `hist_call_${callCounter}`;
          const wireName = nameMap?.realToWire.get(part.name) ?? part.name;
          toolCalls.push({
            id: callId,
            type: "function",
            function: {
              name: wireName,
              arguments: JSON.stringify(part.params ?? {}),
            },
          });
          toolResults.push({
            role: "tool",
            tool_call_id: callId,
            content:
              typeof part.result === "string"
                ? part.result
                : JSON.stringify(part.result ?? ""),
          });
        }
      }
      if (toolCalls.length > 0) {
        wire.push({
          role: "assistant",
          content: textParts.join("") || null,
          tool_calls: toolCalls,
        });
        wire.push(...toolResults);
      } else if (textParts.length > 0) {
        wire.push({ role: "assistant", content: textParts.join("") });
      }
    }
  }
  return wire;
}

interface RunningConnection {
  baseUrl: string;
  port: number;
  apiKey: string;
  modelId: string;
  unifiedVision: boolean;
}

class ManagedLlamaChatSession implements ChatSessionLike {
  private readonly backend: ManagedLlamaServerBackend;
  private readonly modelId: string;
  private systemPrompt: string;
  private history: ChatHistoryItem[] = [];

  constructor(backend: ManagedLlamaServerBackend, modelId: string, systemPrompt: string) {
    this.backend = backend;
    this.modelId = modelId;
    this.systemPrompt = systemPrompt;
  }

  getChatHistory(): ChatHistoryItem[] {
    return [{ type: "system", text: this.systemPrompt }, ...this.history];
  }

  setChatHistory(items: ChatHistoryItem[]): void {
    const sys = items.find((item) => item.type === "system");
    if (sys && sys.type === "system" && typeof sys.text === "string") {
      this.systemPrompt = sys.text;
    }
    this.history = items.filter((item) => item.type !== "system");
  }

  async prompt(text: string, options: ChatSessionPromptOptions = {}): Promise<string> {
    const conn = await this.backend.ensureStarted(options.signal);
    const userItem: ChatHistoryItem = { type: "user", text };
    const knownToolNames = new Set<string>(Object.keys(options.functions ?? {}));
    for (const item of this.history) {
      if (item.type !== "model") continue;
      for (const part of item.response) {
        if (typeof part === "object" && part.type === "functionCall") {
          knownToolNames.add(part.name);
        }
      }
    }
    const nameMap = buildOpenAiToolNameMap(knownToolNames);
    const wire = historyToWireMessages(this.systemPrompt, [...this.history, userItem], nameMap);
    const tools = convertFunctionsToOpenAiTools(options.functions, nameMap);
    const modelResponseParts: Extract<ChatHistoryItem, { type: "model" }>["response"] = [];
    let finalAssistantText = "";
    let completedNormally = false;

    try {
      for (let step = 0; step < MAX_TOOL_STEPS; step += 1) {
        if (options.signal?.aborted) break;

        if (options.beforeModelStep) {
          const currentSystem = wire[0]?.role === "system" ? (wire[0].content ?? "") : this.systemPrompt;
          const hookRes = await options.beforeModelStep({
            step,
            kind: "prompt",
            provider: "local-llama",
            locality: "local-loopback",
            host: `${LOOPBACK_LLAMA_HOST}:${conn.port}`,
            systemPrompt: currentSystem,
            messages: wire,
          });
          if (hookRes?.systemPrompt !== undefined) {
            if (wire[0]?.role === "system") wire[0].content = hookRes.systemPrompt;
            else if (hookRes.systemPrompt.trim()) {
              wire.unshift({ role: "system", content: hookRes.systemPrompt });
            }
          }
          if (hookRes?.scrubText) {
            for (const msg of wire) {
              if (typeof msg.content === "string") msg.content = hookRes.scrubText(msg.content);
              if (Array.isArray(msg.tool_calls)) {
                for (const tc of msg.tool_calls) {
                  if (typeof tc.function?.arguments === "string") {
                    tc.function.arguments = scrubSerializedJsonArguments(
                      tc.function.arguments,
                      hookRes.scrubText,
                    );
                  }
                }
              }
            }
          }
        }

        const stepRes = await this.backend.runChatStep(conn, {
          model: this.modelId || conn.modelId,
          messages: wire,
          tools,
          options,
          nameMap,
        });
        if (stepRes.text) {
          finalAssistantText += stepRes.text;
          modelResponseParts.push(stepRes.text);
        }
        if (stepRes.toolCalls.length === 0 || !options.functions) break;

        wire.push({
          role: "assistant",
          content: stepRes.text || null,
          tool_calls: stepRes.toolCalls.map((call) => ({
            id: call.id,
            type: "function",
            function: { name: call.name, arguments: call.argumentsJson },
          })),
        });

        const limit = Math.max(
          1,
          options.maxParallelFunctionCalls ?? stepRes.toolCalls.length,
        );
        for (let idx = 0; idx < stepRes.toolCalls.length; idx += 1) {
          const call = stepRes.toolCalls[idx];
          if (!call) continue;
          const realName = nameMap.wireToReal.get(call.name) ?? call.name;
          if (options.signal?.aborted) {
            wire.push({ role: "tool", tool_call_id: call.id, content: "Cancelled before running." });
            continue;
          }
          if (idx >= limit) {
            wire.push({
              role: "tool",
              tool_call_id: call.id,
              content: "Skipped: execute one tool call at a time and wait for its result before calling another.",
            });
            continue;
          }
          const fn = options.functions[realName];
          let parsedParams: Record<string, unknown> = {};
          try {
            const parsed = JSON.parse(call.argumentsJson || "{}") as unknown;
            if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
              parsedParams = parsed as Record<string, unknown>;
            }
          } catch {
            parsedParams = {};
          }
          let resultText: string;
          if (!fn) {
            resultText = `That failed: unknown tool "${realName}".`;
          } else {
            try {
              const rawResult = await fn.handler(parsedParams as never);
              resultText =
                typeof rawResult === "string" ? rawResult : JSON.stringify(rawResult ?? "");
            } catch (error) {
              resultText = `That failed: ${error instanceof Error ? error.message : String(error)}`;
            }
          }
          modelResponseParts.push({
            type: "functionCall",
            name: realName,
            params: parsedParams,
            result: resultText,
          });
          wire.push({ role: "tool", tool_call_id: call.id, content: resultText });
        }
      }
      completedNormally = true;
    } finally {
      if (completedNormally || modelResponseParts.length > 0) {
        this.history.push(userItem, { type: "model", response: modelResponseParts });
      }
    }

    return finalAssistantText;
  }

  async decide(
    checkSpec: unknown,
    extra?: {
      functions?: ChatSessionPromptOptions["functions"];
      signal?: AbortSignal;
      beforeModelStep?: ChatSessionPromptOptions["beforeModelStep"];
    },
  ): Promise<{ claimed: { value: number } }> {
    const lastModel = [...this.history].reverse().find((item) => item.type === "model");
    const lastReply =
      lastModel && lastModel.type === "model"
        ? lastModel.response
            .filter((part): part is string => typeof part === "string")
            .join("")
            .trim()
        : "";
    if (!lastReply) return { claimed: { value: 0 } };

    const conn = await this.backend.ensureStarted(extra?.signal);
    const specRoot =
      typeof checkSpec === "object" && checkSpec !== null
        ? (checkSpec as Record<string, unknown>)
        : {};
    const claimedSpec =
      typeof specRoot["claimed"] === "object" && specRoot["claimed"] !== null
        ? (specRoot["claimed"] as Record<string, unknown>)
        : {};
    const instruction =
      typeof claimedSpec["instruction"] === "string"
        ? claimedSpec["instruction"]
        : "Does the assistant's most recent reply claim that an action was carried out or started?";
    const criteria =
      typeof claimedSpec["criteria"] === "object" && claimedSpec["criteria"] !== null
        ? (claimedSpec["criteria"] as Record<string, unknown>)
        : {};
    const trueRule = typeof criteria["true"] === "string" ? criteria["true"] : "Claimed an action.";
    const falseRule =
      typeof criteria["false"] === "string" ? criteria["false"] : "Only talked, asked, or declined.";

    const systemMsg = {
      role: "system" as const,
      content:
        "/no_think\nYou are a strict binary verifier. Reply ONLY with a single JSON object " +
        '{"claimed": <number between 0.0 and 1.0>} and nothing else. ' +
        `1.0 means: ${trueRule}. 0.0 means: ${falseRule}.`,
    };
    const userMsg = {
      role: "user" as const,
      content: `${instruction}\n\nAssistant's most recent reply:\n${lastReply.slice(0, 6000)}`,
    };
    const messages = [systemMsg, userMsg];

    if (extra?.beforeModelStep) {
      const hookRes = await extra.beforeModelStep({
        step: 0,
        kind: "decide",
        provider: "local-llama",
        locality: "local-loopback",
        host: `${LOOPBACK_LLAMA_HOST}:${conn.port}`,
        systemPrompt: systemMsg.content,
        messages,
      });
      if (hookRes?.systemPrompt !== undefined) systemMsg.content = hookRes.systemPrompt;
      if (hookRes?.scrubText) {
        systemMsg.content = hookRes.scrubText(systemMsg.content);
        userMsg.content = hookRes.scrubText(userMsg.content);
      }
    }

    const res = await this.backend.postChatCompletion(
      conn,
      {
        model: this.modelId || conn.modelId,
        messages,
        temperature: 0,
        max_tokens: 1024,
        stream: false,
      },
      extra?.signal,
    );
    const data = (await res.json()) as { choices?: { message?: { content?: string | null } }[] };
    const raw = (data.choices?.[0]?.message?.content ?? "").trim();
    const score = parseClaimDecisionScore(raw);
    if (score === null) {
      throw new Error(`Could not parse claim-check decision from managed llama-server: "${raw.slice(0, 80)}"`);
    }
    return { claimed: { value: score } };
  }

  dispose(): void {
    // Session is lightweight; process lifetime is owned by ManagedLlamaServerBackend.
  }
}

export class ManagedLlamaServerBackend implements ProviderAdapter, VisionDescriber {
  readonly id = "local-llama" as const;
  readonly locality = "local-loopback" as const;

  private readonly opts: ManagedLlamaServerBackendOptions;
  private readonly fetchImpl: typeof fetch;
  private readonly spawnImpl: ManagedLlamaSpawnFn;
  private readonly portAllocator: () => Promise<number>;

  private child: ChildProcess | null = null;
  private conn: RunningConnection | null = null;
  private runningKey: string | null = null;
  private runningGpuLayers = "99";
  private runningMtpEnabled = false;
  private runningCpuMoeLayers: number | null = null;
  private lastCapabilities: LlamaServerCapabilities | null = null;
  private supportsChatTemplateKwargs = true;
  private starting: Promise<RunningConnection> | null = null;
  private idleTimer: NodeJS.Timeout | null = null;
  private lastError: string | null = null;
  private disposeGeneration = 0;

  constructor(options: ManagedLlamaServerBackendOptions) {
    this.opts = options;
    this.fetchImpl = sameOriginRedirectsOnly(options.fetchImpl ?? fetch);
    this.spawnImpl =
      options.spawnImpl ??
      ((command, args, spawnOpts) => spawn(command, [...args], spawnOpts));
    this.portAllocator = options.allocatePort ?? allocateLoopbackPort;
  }

  private currentConfig(): ManagedLlamaServerConfig {
    const raw = typeof this.opts.config === "function" ? this.opts.config() : this.opts.config;
    return { ...DEFAULT_MANAGED_LLAMA_SERVER_CONFIG, ...raw };
  }

  status(): ManagedLlamaServerStatus {
    const cfg = this.currentConfig();
    const binaryPath = findLlamaServerBinary(cfg.binaryPath, this.opts.extraBinDirs);
    const modelReady = Boolean(cfg.modelPath.trim() && existsSync(cfg.modelPath.trim()));
    const mmprojPath = cfg.mmprojPath?.trim() || null;
    const mmprojReady = mmprojPath !== null && existsSync(mmprojPath);
    const available = cfg.enabled === true && binaryPath !== null && modelReady;
    const running = this.child !== null && this.conn !== null;
    const unifiedVisionActive = running && this.conn?.unifiedVision === true;
    const modelId = cfg.modelId?.trim() || cfg.modelPath.trim() || "llama-server-local";
    return {
      enabled: cfg.enabled === true,
      running,
      available,
      host: LOOPBACK_LLAMA_HOST,
      port: this.conn?.port ?? null,
      endpoint: this.conn?.baseUrl ?? null,
      binaryPath,
      modelPath: cfg.modelPath.trim(),
      modelId,
      mmprojPath: mmprojReady ? mmprojPath : null,
      unifiedVisionActive,
      estimatedCudaContextSavedMb:
        unifiedVisionActive || (available && mmprojReady) ? ESTIMATED_UNIFIED_CUDA_SAVED_MB : 0,
      gpuLayers: this.runningGpuLayers,
      mtpEnabled: this.runningMtpEnabled,
      cpuMoeLayers: this.runningCpuMoeLayers,
      lastError: this.lastError,
    };
  }

  readyWithoutDownload(): boolean {
    const st = this.status();
    return st.available;
  }

  getModelSpec(modelId?: string): ModelSpec {
    const cfg = this.currentConfig();
    const resolvedModelId = modelId?.trim() || cfg.modelId?.trim() || cfg.modelPath.trim() || "local-llama-server";
    return {
      provider: "local-llama",
      modelId: resolvedModelId,
      label: `${resolvedModelId} (Managed loopback llama-server)`,
      locality: "local-loopback",
      baseUrl: this.conn?.baseUrl ?? `http://${LOOPBACK_LLAMA_HOST}:${cfg.port || 0}`,
      supportsTools: true,
      supportsVision: Boolean(cfg.mmprojPath?.trim()),
      supportsStructuredOutput: true,
      contextWindow: cfg.contextSize ?? 16_384,
    };
  }

  async isAvailable(): Promise<{ ok: boolean; reason?: string }> {
    const st = this.status();
    if (!st.enabled) {
      return { ok: false, reason: "Managed loopback llama-server backend is disabled (opt-in only)." };
    }
    if (!st.binaryPath) {
      return { ok: false, reason: "llama-server binary not found on PATH or configured binaryPath." };
    }
    if (!st.modelPath || !existsSync(st.modelPath)) {
      return { ok: false, reason: "Configured GGUF model file does not exist on disk." };
    }
    return { ok: true };
  }

  private clearIdleTimer(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
  }

  private scheduleIdleUnload(): void {
    this.clearIdleTimer();
    const delay = this.opts.idleUnloadMs ?? DEFAULT_IDLE_UNLOAD_MS;
    const targetChild = this.child;
    if (delay <= 0 || !targetChild) return;
    this.idleTimer = setTimeout(() => {
      if (this.child === targetChild) {
        void this.stop();
      }
    }, delay);
    this.idleTimer.unref();
  }

  private terminateChild(child: ChildProcess): Promise<void> {
    if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
    const killTimeoutMs = Math.max(100, this.opts.killTimeoutMs ?? DEFAULT_KILL_TIMEOUT_MS);
    return new Promise<void>((resolve) => {
      let settled = false;
      const done = (): void => {
        if (settled) return;
        settled = true;
        clearTimeout(escalateTimer);
        clearTimeout(hardTimer);
        child.off("exit", done);
        child.off("close", done);
        resolve();
      };
      child.once("exit", done);
      child.once("close", done);

      const escalateTimer = setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) {
          try {
            child.kill("SIGKILL");
          } catch {
            done();
          }
        }
      }, killTimeoutMs);
      escalateTimer.unref?.();

      const hardTimer = setTimeout(done, killTimeoutMs + 1_000);
      hardTimer.unref?.();

      try {
        child.kill("SIGTERM");
      } catch {
        done();
      }
    });
  }

  /** Starts (or reuses) the managed loopback `llama-server` process with random bearer auth. */
  async ensureStarted(signal?: AbortSignal): Promise<RunningConnection> {
    const cfg = this.currentConfig();
    if (!cfg.enabled) {
      throw new Error("Managed loopback llama-server backend is disabled (opt-in only).");
    }
    const modelPath = cfg.modelPath.trim();
    if (!modelPath || !existsSync(modelPath)) {
      throw new Error("Managed loopback llama-server requires an existing local GGUF modelPath.");
    }
    const binaryPath = findLlamaServerBinary(cfg.binaryPath, this.opts.extraBinDirs);
    if (!binaryPath) {
      throw new Error("llama-server executable not found.");
    }
    const mmprojPath = cfg.mmprojPath?.trim() || null;
    if (mmprojPath && !existsSync(mmprojPath)) {
      throw new Error(`Configured mmproj file does not exist: ${mmprojPath}`);
    }

    const gpuBusy = this.opts.gpuBusy?.() === true;
    const desiredGpuLayers = normalizeGpuLayers(cfg.gpuLayers, gpuBusy);
    const desiredCpuMoe = normalizeCpuMoeLayers(cfg.cpuMoeLayers, desiredGpuLayers);
    const hostRamBytes =
      this.opts.hostRamBytes ?? this.opts.resourceGovernor?.getSnapshot().systemRamBytes ?? totalmem();
    const desiredKey = JSON.stringify({
      binaryPath,
      modelPath,
      mmprojPath,
      contextSize: cfg.contextSize ?? 16_384,
      gpuLayers: desiredGpuLayers,
      flashAttention: cfg.flashAttention !== false,
      kvCachePrecision: cfg.kvCachePrecision ?? "q8_0",
      enableMtp: cfg.enableMtp ?? false,
      mtpDraftTokens: cfg.mtpDraftTokens ?? 0,
      cpuMoeLayers: desiredCpuMoe,
      moeTensorOverride: cfg.moeTensorOverride ?? null,
      cacheRamMb: cfg.cacheRamMb ?? resolveDefaultCacheRamMb(hostRamBytes),
    });

    if (this.child && this.conn && this.runningKey === desiredKey) {
      this.scheduleIdleUnload();
      return this.conn;
    }

    if (this.starting) {
      return this.starting;
    }

    const gen = this.disposeGeneration;
    const boot = (async (): Promise<RunningConnection> => {
      if (this.child) {
        await this.stopInternal();
      }
      if (this.disposeGeneration !== gen || signal?.aborted) {
        throw new Error("Managed llama-server startup cancelled.");
      }

      const capabilities = this.opts.probeCapabilities
        ? await this.opts.probeCapabilities(binaryPath)
        : await probeLlamaServerCapabilities(binaryPath);
      this.lastCapabilities = capabilities;
      if (this.disposeGeneration !== gen || signal?.aborted) {
        throw new Error("Managed llama-server startup cancelled.");
      }

      const explicitPort =
        typeof cfg.port === "number" && Number.isInteger(cfg.port) && cfg.port >= 1 && cfg.port <= 65535
          ? cfg.port
          : 0;
      const port = explicitPort > 0 ? explicitPort : await this.portAllocator();
      if (this.disposeGeneration !== gen || signal?.aborted) {
        throw new Error("Managed llama-server startup cancelled.");
      }

      // Per-launch 256-bit random bearer token — never logged or exposed.
      const apiKey = randomBytes(32).toString("hex");
      const baseUrl = `http://${LOOPBACK_LLAMA_HOST}:${port}`;
      const built = buildManagedLlamaServerArgs({
        config: { ...cfg, modelPath, mmprojPath },
        port,
        apiKey,
        gpuBusy,
        hostRamBytes,
        capabilities,
      });

      let stderrTail = "";
      let spawnError: Error | null = null;
      const child = this.spawnImpl(binaryPath, built.args, {
        stdio: ["ignore", "ignore", "pipe"],
        shell: false,
        windowsHide: true,
        env: buildLlamaServerEnv(binaryPath, built.gpuLayers === "0" ? "0" : "99"),
      });

      this.child = child;
      this.supportsChatTemplateKwargs = true;
      this.runningGpuLayers = built.gpuLayers;
      this.runningMtpEnabled = built.mtpEnabled;
      this.runningCpuMoeLayers = built.cpuMoeLayers;

      child.stderr?.setEncoding("utf8");
      child.stderr?.on("data", (chunk: string) => {
        const safe = redactToken(chunk, apiKey);
        stderrTail = (stderrTail + safe).slice(-MAX_STDERR_TAIL_CHARS);
      });
      child.on("error", (err: Error) => {
        spawnError = err;
        this.lastError = redactToken(err.message, apiKey);
        if (this.child === child) {
          this.clearActiveChildState();
        }
      });
      child.once("exit", () => {
        if (this.child === child) {
          this.clearActiveChildState();
        }
      });

      try {
        await this.waitForHealth(
          baseUrl,
          apiKey,
          () => spawnError,
          () => stderrTail,
          () => this.child === child,
          () => this.disposeGeneration !== gen,
          signal,
        );
        if (this.disposeGeneration !== gen) {
          await this.terminateChild(child);
          throw new Error("Managed llama-server disposed during startup.");
        }
        const modelId = cfg.modelId?.trim() || modelPath;
        const conn: RunningConnection = {
          baseUrl,
          port,
          apiKey,
          modelId,
          unifiedVision: built.unifiedVision,
        };
        this.conn = conn;
        this.runningKey = desiredKey;
        this.lastError = null;
        this.registerResourceSlot({
          modelPath,
          mmprojPath,
          modelId: cfg.modelId,
          gpuLayers: built.gpuLayers,
          unifiedVision: built.unifiedVision,
          contextSize: cfg.contextSize ?? 16_384,
          kvKeyPrecision: built.kvKeyPrecision,
          kvValuePrecision: built.kvValuePrecision,
          parallelSlots: built.parallelSlots,
          mtpEnabled: built.mtpEnabled,
          cpuMoeLayers: built.cpuMoeLayers,
          moeTensorOverride: cfg.moeTensorOverride ?? null,
          cacheRamMb: built.cacheRamMb,
        });
        this.scheduleIdleUnload();
        return conn;
      } catch (err) {
        this.lastError = redactToken(err instanceof Error ? err.message : String(err), apiKey);
        if (this.child === child) {
          this.clearActiveChildState();
        }
        await this.terminateChild(child);
        throw err;
      }
    })();

    this.starting = boot;
    try {
      return await boot;
    } finally {
      if (this.starting === boot) this.starting = null;
    }
  }

  getLastCapabilities(): LlamaServerCapabilities | null {
    return this.lastCapabilities ? { ...this.lastCapabilities } : null;
  }

  private clearActiveChildState(): void {
    this.clearIdleTimer();
    this.child = null;
    this.conn = null;
    this.runningKey = null;
    void this.opts.resourceGovernor?.releaseSlot("llm");
  }

  private registerResourceSlot(input: {
    modelPath: string;
    mmprojPath: string | null;
    modelId?: string;
    gpuLayers: string;
    unifiedVision: boolean;
    contextSize: number;
    kvKeyPrecision: LlamaCliKvPrecision;
    kvValuePrecision: LlamaCliKvPrecision;
    parallelSlots: number;
    mtpEnabled: boolean;
    cpuMoeLayers: number | null;
    moeTensorOverride: string | null;
    cacheRamMb: number;
  }): void {
    if (!this.opts.resourceGovernor) return;
    const footprint = estimateManagedLlamaResourceFootprint(input);
    this.opts.resourceGovernor.registerSlot({
      id: "llm",
      kind: "llm",
      label: input.unifiedVision
        ? "Managed llama-server (Unified LLM + Vision)"
        : "Managed llama-server (LLM)",
      vramBytes: footprint.vramBytes,
      ramBytes: footprint.ramBytes,
      priority: 100,
      evictable: false,
    });
  }

  private async waitForHealth(
    baseUrl: string,
    apiKey: string,
    getSpawnError: () => Error | null,
    getStderrTail: () => string,
    isActiveChild: () => boolean,
    isDisposed: () => boolean,
    signal?: AbortSignal,
  ): Promise<void> {
    const deadline = Date.now() + Math.max(500, this.opts.startupTimeoutMs ?? DEFAULT_STARTUP_TIMEOUT_MS);
    const headers: Record<string, string> = { Authorization: `Bearer ${apiKey}` };
    while (Date.now() < deadline) {
      if (isDisposed() || signal?.aborted) {
        throw new Error("Managed llama-server startup aborted.");
      }
      const spawnErr = getSpawnError();
      if (spawnErr) {
        throw new Error(`Failed to spawn llama-server: ${spawnErr.message}`);
      }
      if (!isActiveChild()) {
        const tail = getStderrTail().slice(-300).trim();
        throw new Error(`Managed llama-server exited before becoming ready.${tail ? ` (${tail})` : ""}`);
      }
      try {
        const res = await this.fetchImpl(`${baseUrl}/health`, {
          headers,
          signal: AbortSignal.timeout(1_500),
        });
        if (res.ok) return;
      } catch {
        // Still booting.
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    throw new Error("Timed out waiting for managed loopback llama-server /health.");
  }

  /**
   * Sends a `/v1/chat/completions` request authenticated with the random bearer token,
   * applying `chat_template_kwargs: { enable_thinking: false }` with automatic 400/422 retry fallback.
   */
  async postChatCompletion(
    conn: RunningConnection,
    baseBody: Record<string, unknown>,
    signal?: AbortSignal,
    acceptHeader = "application/json",
  ): Promise<Response> {
    const timeoutSignal = AbortSignal.timeout(
      Math.max(1_000, this.opts.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS),
    );
    const combinedSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
    const headers: Record<string, string> = {
      "content-type": "application/json",
      accept: acceptHeader,
      Authorization: `Bearer ${conn.apiKey}`,
    };
    const send = (withThinkingToggle: boolean): Promise<Response> =>
      this.fetchImpl(`${conn.baseUrl}/v1/chat/completions`, {
        method: "POST",
        headers,
        body: JSON.stringify(
          withThinkingToggle
            ? { ...baseBody, chat_template_kwargs: { enable_thinking: false } }
            : baseBody,
        ),
        signal: combinedSignal,
      });

    const tryThinkingToggle = this.supportsChatTemplateKwargs;
    let res = await send(tryThinkingToggle);
    if (tryThinkingToggle && (res.status === 400 || res.status === 422)) {
      const errBody = await res.text().catch(() => "");
      if (THINK_REJECTION_RE.test(errBody) || errBody.trim() === "") {
        this.supportsChatTemplateKwargs = false;
        res = await send(false);
      } else {
        throw new Error(
          `Managed llama-server returned HTTP ${res.status}: ${redactToken(errBody, conn.apiKey).slice(0, 180)}`,
        );
      }
    }
    if (!res.ok) {
      const errBody = await res.text().catch(() => "");
      throw new Error(
        `Managed llama-server returned HTTP ${res.status}${errBody ? `: ${redactToken(errBody, conn.apiKey).slice(0, 180)}` : ""}`,
      );
    }
    this.scheduleIdleUnload();
    return res;
  }

  /** Executes a single streaming or JSON chat step for `ManagedLlamaChatSession` with `<think>` stripping. */
  async runChatStep(
    conn: RunningConnection,
    input: {
      model: string;
      messages: readonly WireMessage[];
      tools: readonly unknown[];
      options: ChatSessionPromptOptions;
      nameMap: OpenAiToolNameMap;
    },
  ): Promise<{
    text: string;
    toolCalls: { id: string; name: string; argumentsJson: string }[];
  }> {
    const bodyPayload: Record<string, unknown> = {
      model: input.model,
      messages: input.messages,
      temperature: input.options.temperature ?? 0.7,
      max_tokens: input.options.maxTokens ?? 1024,
      stream: true,
    };
    if (input.options.topP !== undefined) bodyPayload["top_p"] = input.options.topP;
    if (input.options.seed !== undefined) bodyPayload["seed"] = input.options.seed;
    if (input.tools.length > 0) {
      bodyPayload["tools"] = input.tools;
      if (input.options.maxParallelFunctionCalls === 1) {
        bodyPayload["parallel_tool_calls"] = false;
      }
    }

    const res = await this.postChatCompletion(
      conn,
      bodyPayload,
      input.options.signal,
      "text/event-stream",
    );
    const contentType = res.headers.get("content-type") ?? "";
    if (!res.body || contentType.includes("application/json")) {
      const data = (await res.json()) as {
        choices?: {
          message?: {
            content?: string | null;
            tool_calls?: { id?: string; function?: { name?: string; arguments?: string } }[];
          };
        }[];
      };
      const msg = data.choices?.[0]?.message;
      const text = stripThinkingBlocks(typeof msg?.content === "string" ? msg.content : "");
      if (text) input.options.onTextChunk?.(text);
      const calls = Array.isArray(msg?.tool_calls)
        ? msg.tool_calls
            .filter((c) => typeof c.function?.name === "string" && c.function.name.length > 0)
            .map((c, idx) => ({
              id: c.id || `call_${idx}`,
              name: c.function?.name ?? "",
              argumentsJson: c.function?.arguments ?? "{}",
            }))
        : [];
      return { text, toolCalls: calls };
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder("utf-8");
    const thinkStripper = new StreamingThinkStripper();
    let buffer = "";
    let fullText = "";
    const toolAcc = new Map<number, { id: string; name: string; args: string }>();

    const handleLine = (line: string): void => {
      const trimmed = line.trim();
      if (!trimmed.startsWith("data:")) return;
      const payload = trimmed.slice(5).trim();
      if (!payload || payload === "[DONE]") return;
      let chunk: Record<string, unknown>;
      try {
        chunk = JSON.parse(payload) as Record<string, unknown>;
      } catch {
        return;
      }
      const choices = Array.isArray(chunk["choices"]) ? chunk["choices"] : [];
      const first = choices[0] as Record<string, unknown> | undefined;
      const delta = first?.["delta"] as Record<string, unknown> | undefined;
      if (!delta) return;

      if (typeof delta["content"] === "string" && delta["content"].length > 0) {
        const cleanDelta = thinkStripper.push(delta["content"]);
        if (cleanDelta) {
          fullText += cleanDelta;
          input.options.onTextChunk?.(cleanDelta);
        }
      }

      const deltaTools = Array.isArray(delta["tool_calls"]) ? delta["tool_calls"] : [];
      for (const item of deltaTools) {
        const entry = item as {
          index?: number;
          id?: string;
          function?: { name?: string; arguments?: string };
        };
        const idx = typeof entry.index === "number" ? entry.index : 0;
        const acc = toolAcc.get(idx) ?? {
          id: entry.id ?? `call_${idx}`,
          name: "",
          args: "",
        };
        if (entry.id) acc.id = entry.id;
        if (entry.function?.name) acc.name += entry.function.name;
        if (entry.function?.arguments) {
          acc.args += entry.function.arguments;
          input.options.onFunctionCallParamsChunk?.({
            callIndex: idx,
            functionName: input.nameMap.wireToReal.get(acc.name) ?? acc.name,
            paramsChunk: entry.function.arguments,
            done: false,
          });
        }
        toolAcc.set(idx, acc);
      }
    };

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let nl = buffer.indexOf("\n");
        while (nl !== -1) {
          handleLine(buffer.slice(0, nl));
          buffer = buffer.slice(nl + 1);
          nl = buffer.indexOf("\n");
        }
      }
      if (buffer.trim()) handleLine(buffer);
      const trailing = thinkStripper.flush();
      if (trailing) {
        fullText += trailing;
        input.options.onTextChunk?.(trailing);
      }
    } finally {
      reader.releaseLock();
    }

    const toolCalls = [...toolAcc.entries()]
      .sort(([a], [b]) => a - b)
      .filter(([, entry]) => entry.name.length > 0)
      .map(([, entry]) => ({
        id: entry.id,
        name: entry.name,
        argumentsJson: entry.args || "{}",
      }));
    return { text: fullText.trimStart(), toolCalls };
  }

  /** `ProviderAdapter.complete()` over the managed loopback `llama-server`. */
  async complete(req: ProviderCompletionRequest): Promise<ProviderResponse> {
    assertProviderClassificationAllowed(req.dataClassification, this.locality, this.id);
    const conn = await this.ensureStarted(req.signal);
    const modelId = req.modelId?.trim() || conn.modelId;
    const { system, turns } = normalizeMessagesToSimple(req.messages, req.systemPrompt);
    const messages = [
      ...(system ? [{ role: "system" as const, content: system }] : []),
      ...turns.map((t) => ({
        role: t.role,
        content: t.content,
        ...(t.toolCallId ? { tool_call_id: t.toolCallId } : {}),
      })),
    ];
    const nameMap = req.tools ? buildOpenAiToolNameMap(Object.keys(req.tools)) : undefined;
    const tools = req.tools ? convertFunctionsToOpenAiTools(req.tools, nameMap) : [];

    const baseBody: Record<string, unknown> = {
      model: modelId,
      messages,
      temperature: req.temperature ?? 0.3,
      max_tokens: req.maxTokens ?? 1024,
      stream: false,
      ...(tools.length > 0 ? { tools } : {}),
      ...(req.responseSchema
        ? {
            response_format: {
              type: "json_schema",
              json_schema: {
                name: "astra_response",
                strict: true,
                schema: req.responseSchema,
              },
            },
          }
        : {}),
    };

    const res = await this.postChatCompletion(conn, baseBody, req.signal);
    const data = (await res.json()) as {
      choices?: {
        message?: {
          content?: string | null;
          tool_calls?: { id?: string; function?: { name?: string; arguments?: string } }[];
        };
      }[];
      usage?: { prompt_tokens?: number; completion_tokens?: number };
    };
    const msg = data.choices?.[0]?.message;
    const text = stripThinkingBlocks(typeof msg?.content === "string" ? msg.content : "");
    if (text && req.onTextChunk) req.onTextChunk(text);

    const toolCalls = Array.isArray(msg?.tool_calls)
      ? msg.tool_calls.map((c, idx) => {
          const wireName = c.function?.name ?? "";
          const realName = nameMap?.wireToReal.get(wireName) ?? wireName;
          let params: Record<string, unknown> = {};
          try {
            const parsed = JSON.parse(c.function?.arguments ?? "{}") as unknown;
            if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
              params = parsed as Record<string, unknown>;
            }
          } catch {
            params = {};
          }
          return {
            id: c.id || `call_${idx}`,
            name: realName,
            params,
          };
        })
      : undefined;

    return {
      text,
      provider: "local-llama",
      modelId,
      locality: "local-loopback",
      ...(data.usage
        ? {
            usage: {
              inputTokens: data.usage.prompt_tokens ?? 0,
              outputTokens: data.usage.completion_tokens ?? 0,
              estimatedCostUsd: 0,
            },
          }
        : {}),
      ...(toolCalls && toolCalls.length > 0 ? { toolCalls } : {}),
    };
  }

  /** `ProviderAdapter.createSession()` backed by the unified loopback `llama-server`. */
  createSession(options: {
    taskId: string;
    modelId: string;
    systemPrompt: string;
    dataClassification?: DataClassification;
  }): ChatSessionLike {
    assertProviderClassificationAllowed(
      options.dataClassification ?? "workspace",
      this.locality,
      this.id,
    );
    return new ManagedLlamaChatSession(this, options.modelId, options.systemPrompt);
  }

  /**
   * `VisionDescriber.describeImage()` served by the SAME running `llama-server` process when
   * `mmprojPath` is configured, sharing the LLM's CUDA/Vulkan context (`+300–500 MiB` saved).
   */
  async describeImage(imagePng: Buffer, options: VisionDescribeOptions): Promise<string | null> {
    const cfg = this.currentConfig();
    if (!cfg.enabled || !cfg.mmprojPath?.trim()) {
      return null;
    }
    const conn = await this.ensureStarted(options.signal);
    if (!conn.unifiedVision) return null;

    const messages = buildVisionMessages(imagePng.toString("base64"), options);
    const res = await this.postChatCompletion(
      conn,
      {
        model: conn.modelId,
        messages,
        max_tokens: 512,
        temperature: 0.2,
        stream: false,
      },
      options.signal,
    );
    const data = (await res.json()) as {
      choices?: { message?: { content?: unknown } }[];
    };
    const rawContent = data.choices?.[0]?.message?.content;
    const rawText =
      typeof rawContent === "string"
        ? rawContent
        : Array.isArray(rawContent)
          ? rawContent
              .map((part) =>
                typeof part === "object" &&
                part !== null &&
                typeof (part as { text?: unknown }).text === "string"
                  ? (part as { text: string }).text
                  : "",
              )
              .join(" ")
          : "";
    const cleaned = sanitizeVisionOutput(stripThinkingBlocks(rawText));
    return cleaned.length > 0 ? cleaned : null;
  }

  /** Yields GPU VRAM (e.g. when `GameWatch` enters fullscreen gaming) by stopping the server. */
  async yieldGpu(): Promise<void> {
    await this.stop();
  }

  private async stopInternal(): Promise<void> {
    this.clearIdleTimer();
    const child = this.child;
    this.child = null;
    this.conn = null;
    this.runningKey = null;
    if (child) {
      await this.terminateChild(child);
    }
    await this.opts.resourceGovernor?.releaseSlot("llm");
  }

  async stop(): Promise<void> {
    this.disposeGeneration += 1;
    this.starting = null;
    await this.stopInternal();
  }

  async dispose(): Promise<void> {
    await this.stop();
  }
}

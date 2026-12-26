import { execFile } from "node:child_process";
import { mkdir, readFile } from "node:fs/promises";
import { cpus, totalmem } from "node:os";
import { dirname } from "node:path";
import { promisify } from "node:util";
import { readLinuxDrmVram, type GpuVendor } from "./cardWatch.ts";
import { writeFileDurably } from "./durableFile.ts";
import {
  BRAIN_MODELS,
  buildLlamaCpp10Args,
  estimateHybridKvCacheBreakdown,
  isMoeCpuOffloadAllowedForHostRam,
  MOE_WORKSTATION_MODELS,
  resolveMtpLaunchConfig,
  resolveSpeculativeDraftForModel,
  selectQuantizationForBudget,
  selectSpeculativeDraft,
  type BrainModel,
  type HybridKvCacheBreakdown,
  type KvCachePrecision,
  type LlamaCliKvPrecision,
  type ModelQuantization,
  type SpeculativeDraftModel,
} from "./models.ts";
import {
  pinnedDraftLaunchShape,
  resolveSpeculativeDecodingArgs,
  type KvAndSpeculativeCapabilities,
} from "./kvCompression.ts";
import { estimateManagedLlamaResourceFootprint } from "./llamaServerBackend/resourceFootprint.ts";
import { resolveGpuUbatchSize } from "./llamaServerBackend/speculativeAndBatch.ts";
import { DEFAULT_PARALLEL_SLOTS } from "./llamaServerBackend/types.ts";
import { parseMacOsSysctlMemory } from "./platform/macos.ts";
import {
  resolveVramBudgetTierId,
  VRAM_TIER_PROFILES,
  type VramBudgetProfileSetting,
  type VramBudgetTierId,
} from "./resourceGovernor.ts";
import { nvidiaSmiProgram } from "./windowsPrograms.ts";

const execFileAsync = promisify(execFile);

/** Inference compute backends ordered by platform/vendor preference. */
export type ComputeBackend = "cuda" | "rocm" | "vulkan" | "metal" | "cpu";

/** Preflight capability probe result for Vulkan Flash-Attention + V-cache quantization safety. */
export interface VulkanFlashAttentionProbeResult {
  vulkanAvailable: boolean;
  flashAttentionSupported: boolean;
  kvValueQuantizationSafe: boolean;
  cooperativeMatrixSupported: boolean;
  fp16StorageSupported: boolean;
  deviceName: string | null;
  driverInfo: string | null;
  fallbackReason: string | null;
}

/** Deterministic compute backend selection and ordered fallback chain. */
export interface BackendSelectionResult {
  selectedBackend: ComputeBackend;
  fallbackOrder: ComputeBackend[];
  flashAttentionSafe: boolean;
  kvValueQuantizationSafe: boolean;
  reason: string;
}

/** Granular MoE Expert CPU offloading recommendation (`--n-cpu-moe` / `-ot ".ffn_.*_exps.=CPU"`). */
export interface MoeCpuOffloadPlan {
  enabled: boolean;
  strategy: "none" | "partial-layers" | "all-experts-cpu";
  nCpuMoeLayers: number;
  totalMoeLayers: number;
  tensorOverridePattern: string | null;
  cliFlags: string[];
  estimatedVramGb: number;
  estimatedCpuRamGb: number;
  /** Minimum host RAM (GiB) required before MoE expert CPU offload is permitted (`24` for 26B, `32` for 30B–35B). */
  minRequiredHostRamGb?: number;
  /** True when offload was explicitly denied to protect a low-RAM host (e.g. 16 GB RAM) from OS swap thrashing. */
  blockedByHostRam?: boolean;
  reason: string;
}

/** Hardware resources available on a local machine for sizing brain models and KV cache. */
export interface HardwareProfile {
  gpuName: string | null;
  totalVramBytes: number;
  usedVramBytes?: number;
  freeVramBytes: number;
  systemRamBytes: number;
  cpuThreads: number;
  activeGameOrRender: boolean;
  /** True on Apple Silicon unified memory Macs where GPU & CPU share high-bandwidth RAM. */
  unifiedMemory?: boolean;
  platform?: NodeJS.Platform;
  /** GPU or system memory bandwidth in GB/s measured or inferred on first launch. */
  memoryBandwidthGbps?: number;
  /** PCIe link bandwidth in GB/s for host-to-GPU transfers. */
  pcieBandwidthGbps?: number;
  /** Normalized GPU vendor (`nvidia`, `amd`, `intel`, `apple`, `unknown`). */
  gpuVendor?: GpuVendor;
  /** Telemetry source that reported VRAM (`nvml`, `dxgi`, `sysfs`, `metal`, `unknown`). */
  vramSource?: "nvml" | "dxgi" | "sysfs" | "metal" | "unknown";
  /** Optional override or detected compute backend (`cuda` / `rocm` / `vulkan` / `metal` / `cpu`). */
  computeBackend?: ComputeBackend;
  /** Result of Vulkan Flash-Attention preflight probe; false disables V-cache quantization on Vulkan. */
  vulkanFlashAttentionSupported?: boolean;
  /** Optional list of runtime-available compute backends for deterministic fallback ordering. */
  availableBackends?: readonly ComputeBackend[];
}

/** Selected model tier, quantization precision, KV-cache config, and step-down explanation. */
export interface TierRecommendation {
  tier: BrainModel["id"];
  /** Resolved `ResourceGovernor` VRAM budget tier (`8gb` / `12gb` / `16gb` / `24gb` / `32gb` / `enterprise`). */
  vramBudgetTier?: VramBudgetTierId;
  /** Recommended rolling catalog preset ID (e.g. `qwen3.5-4b`, `qwen3.5-9b`, `qwen3.5-35b-a3b-moe`). */
  recommendedPresetId?: string;
  leanMemory: boolean;
  contextSize: number;
  /** Longest context unlocked when accounting for hybrid linear/sliding/MLA KV savings. */
  maxHybridContextSize?: number;
  quantization: ModelQuantization;
  architecture: "dense" | "moe";
  estimatedVramGb: number;
  kvCacheGb: number;
  kvCachePrecision?: KvCachePrecision;
  /** Safe split KV precision honoring Vulkan Flash-Attention preflight (V stays `f16` if FA drops). */
  kvCacheKeyPrecision?: KvCachePrecision;
  kvCacheValuePrecision?: KvCachePrecision;
  computeBackend?: ComputeBackend;
  backendFallbackOrder?: ComputeBackend[];
  flashAttentionSafe?: boolean;
  hybridKvBreakdown?: HybridKvCacheBreakdown;
  speculativeDraft?: {
    draftId: SpeculativeDraftModel["id"];
    fileName: string;
    extraVramGb: number;
    expectedSpeedup: number;
  } | null;
  moeHostCache?: {
    cacheSizeMb: number;
    cpuShare: number;
  } | null;
  moeCpuOffload?: MoeCpuOffloadPlan | null;
  stepDownFrom?: BrainModel["id"];
  reason: string;
  /** Plain-English recommendation summary for first-run UI and CLI (free of quant/KV/architecture jargon). */
  friendlyReason: string;
}

const GIB = 1024 ** 3;
const TIER_ORDER: readonly BrainModel["id"][] = ["xl", "large", "standard", "small"];
const CONTEXT_STEPS = [8_192, 16_384, 32_768, 65_536, 131_072] as const;

/** Infers normalized GPU vendor from explicit field, platform, or GPU name string. */
export function inferGpuVendor(
  profile: Pick<HardwareProfile, "gpuName" | "gpuVendor" | "unifiedMemory" | "platform">,
): GpuVendor {
  if (profile.gpuVendor && profile.gpuVendor !== "unknown") return profile.gpuVendor;
  if (profile.unifiedMemory || profile.platform === "darwin") return "apple";
  const name = (profile.gpuName ?? "").toLowerCase();
  if (/nvidia|geforce|rtx|gtx|quadro|tesla|blackwell|ada|ampere|hopper/.test(name)) {
    return "nvidia";
  }
  if (/amd|radeon|rx\s*\d|instinct|firepro|amdgpu|rdna/.test(name)) {
    return "amd";
  }
  if (/intel|arc\s*[ab]\d|xe\b|iris|uhd\s*graphics/.test(name)) {
    return "intel";
  }
  return "unknown";
}

/**
 * Detects llama.cpp / ggml-vulkan log messages indicating Vulkan dropped Flash Attention
 * or aborted due to quantized V cache without Flash Attention.
 */
export function detectVulkanFlashAttentionDrop(logOutput: string): boolean {
  return /V cache quantization requires flash_attn|ggml_vulkan[^\n]*flash_attn[^\n]*(?:disabled|not supported|unsupported)|flash_attn[^\n]*(?:disabled|not supported|unavailable)[^\n]*vulkan|VK_KHR_cooperative_matrix[^\n]*(?:missing|not supported)|flash attention is not supported/i.test(
    logOutput,
  );
}

/**
 * Parses `vulkaninfo` / `vulkaninfo --summary` text output to determine whether the active
 * hardware Vulkan device supports Flash Attention safely for a given attention `headDim`.
 */
export function parseVulkanInfoForFlashAttention(
  output: string,
  headDim = 256,
): VulkanFlashAttentionProbeResult {
  const trimmed = output.trim();
  if (!trimmed) {
    return {
      vulkanAvailable: false,
      flashAttentionSupported: false,
      kvValueQuantizationSafe: false,
      cooperativeMatrixSupported: false,
      fp16StorageSupported: false,
      deviceName: null,
      driverInfo: null,
      fallbackReason: "vulkaninfo returned empty output; disabling Vulkan Flash-Attention V-cache quantization.",
    };
  }

  if (detectVulkanFlashAttentionDrop(trimmed)) {
    return {
      vulkanAvailable: true,
      flashAttentionSupported: false,
      kvValueQuantizationSafe: false,
      cooperativeMatrixSupported: false,
      fp16StorageSupported: false,
      deviceName: null,
      driverInfo: null,
      fallbackReason:
        "Preflight detected Vulkan Flash-Attention drop; keeping V cache unquantized (f16) to prevent 'V cache quantization requires flash_attn' crashes.",
    };
  }

  const deviceMatch = /deviceName\s*=\s*(.+)/i.exec(trimmed);
  const driverMatch = /(?:driverInfo|driverName)\s*=\s*(.+)/i.exec(trimmed);
  const deviceName = deviceMatch?.[1]?.trim() || null;
  const driverInfo = driverMatch?.[1]?.trim() || null;

  const isSoftwareRasterizer = Boolean(
    deviceName && /llvmpipe|lavapipe|swiftshader|microsoft basic render|cpu/i.test(deviceName),
  );
  if (isSoftwareRasterizer) {
    return {
      vulkanAvailable: false,
      flashAttentionSupported: false,
      kvValueQuantizationSafe: false,
      cooperativeMatrixSupported: false,
      fp16StorageSupported: false,
      deviceName,
      driverInfo,
      fallbackReason: `Vulkan exposed only software rasterizer (${deviceName}); falling back off Vulkan Flash Attention.`,
    };
  }

  const cooperativeMatrixSupported = /VK_KHR_cooperative_matrix/i.test(trimmed);
  const fp16StorageSupported =
    /VK_KHR_16bit_storage|storageBuffer16BitAccess\s*=\s*(?:true|1)/i.test(trimmed);
  const float16Int8Supported =
    /VK_KHR_shader_float16_int8|shaderFloat16\s*=\s*(?:true|1)/i.test(trimmed);

  // For wide attention heads (headDim >= 256, e.g. Qwen3.5/3.8 and Gemma 4), Vulkan FA
  // requires verified 16-bit storage + float16/cooperative-matrix extensions; without them
  // ggml-vulkan drops FA silently and crashes if V-cache quantization is enabled.
  const hasHardwareDevice =
    deviceName !== null || /GPU\d+:|deviceType\s*=\s*PHYSICAL_DEVICE_TYPE_(?:DISCRETE|INTEGRATED)_GPU/i.test(trimmed);
  const supportsWideHeadFa =
    headDim >= 256
      ? cooperativeMatrixSupported || (fp16StorageSupported && float16Int8Supported)
      : fp16StorageSupported || cooperativeMatrixSupported;
  const flashAttentionSupported = hasHardwareDevice && supportsWideHeadFa;

  return {
    vulkanAvailable: hasHardwareDevice,
    flashAttentionSupported,
    kvValueQuantizationSafe: flashAttentionSupported,
    cooperativeMatrixSupported,
    fp16StorageSupported,
    deviceName,
    driverInfo,
    fallbackReason: flashAttentionSupported
      ? null
      : `Vulkan device (${deviceName ?? "unknown"}) lacks verified Flash-Attention extensions for head_dim=${headDim}; keeping V cache at f16 to avoid 'V cache quantization requires flash_attn' crash.`,
  };
}

/**
 * Runs a preflight Vulkan Flash-Attention capability probe via `vulkaninfo` (or an inspected
 * llama.cpp preflight log) so Astra never silently enables quantized V-cache on Vulkan drivers
 * that drop Flash Attention.
 */
export async function probeVulkanFlashAttention(options?: {
  headDim?: number;
  llamaPreflightLog?: string;
  runner?: (program: string, args: readonly string[]) => Promise<string>;
}): Promise<VulkanFlashAttentionProbeResult> {
  const headDim = options?.headDim ?? 256;
  if (options?.llamaPreflightLog !== undefined) {
    if (detectVulkanFlashAttentionDrop(options.llamaPreflightLog)) {
      return {
        vulkanAvailable: true,
        flashAttentionSupported: false,
        kvValueQuantizationSafe: false,
        cooperativeMatrixSupported: false,
        fp16StorageSupported: false,
        deviceName: null,
        driverInfo: null,
        fallbackReason:
          "llama.cpp preflight log reported Vulkan Flash-Attention drop; disabling V-cache quantization.",
      };
    }
  }

  const runCmd =
    options?.runner ??
    (async (program: string, args: readonly string[]) => {
      const res = await execFileAsync(program, args, {
        timeout: 4_000,
        encoding: "utf8",
        maxBuffer: 2 * 1024 * 1024,
      });
      return res.stdout;
    });

  try {
    const out = await runCmd("vulkaninfo", ["--summary"]);
    const parsed = parseVulkanInfoForFlashAttention(out, headDim);
    // `--summary` omits detailed device extension lists on some systems; probe full extensions if needed.
    if (parsed.vulkanAvailable && !parsed.flashAttentionSupported) {
      const fullOut = await runCmd("vulkaninfo", []).catch(() => "");
      if (fullOut) {
        return parseVulkanInfoForFlashAttention(fullOut, headDim);
      }
    }
    return parsed;
  } catch {
    return {
      vulkanAvailable: false,
      flashAttentionSupported: false,
      kvValueQuantizationSafe: false,
      cooperativeMatrixSupported: false,
      fp16StorageSupported: false,
      deviceName: null,
      driverInfo: null,
      fallbackReason:
        "vulkaninfo unavailable; failing closed on Vulkan Flash-Attention V-cache quantization.",
    };
  }
}

/**
 * Selects the optimal inference compute backend (`cuda` / `rocm` / `vulkan` / `metal` / `cpu`)
 * and deterministic fallback chain, honoring Vulkan Flash-Attention safety and runtime exclusions.
 */
export function selectComputeBackend(
  profile: HardwareProfile,
  options?: {
    preferred?: "auto" | ComputeBackend;
    available?: readonly ComputeBackend[];
    exclude?: readonly ComputeBackend[];
    vulkanProbe?: VulkanFlashAttentionProbeResult;
  },
): BackendSelectionResult {
  const vendor = inferGpuVendor(profile);
  const platform = profile.platform ?? process.platform;
  const excluded = new Set(options?.exclude ?? []);
  const availableSet = options?.available
    ? new Set(options.available)
    : profile.availableBackends
      ? new Set(profile.availableBackends)
      : null;

  const hasGpuVram = profile.totalVramBytes > 0 || profile.unifiedMemory === true;
  let baseOrder: ComputeBackend[];
  if (!hasGpuVram) {
    baseOrder = ["cpu"];
  } else if (platform === "darwin" || vendor === "apple") {
    baseOrder = ["metal", "cpu"];
  } else if (vendor === "nvidia") {
    baseOrder = ["cuda", "vulkan", "cpu"];
  } else if (vendor === "amd") {
    // Prefer ROCm where supported/available, falling back smoothly to Vulkan then CPU.
    baseOrder =
      availableSet === null || availableSet.has("rocm")
        ? ["rocm", "vulkan", "cpu"]
        : ["vulkan", "cpu"];
  } else if (vendor === "intel") {
    baseOrder = ["vulkan", "cpu"];
  } else {
    baseOrder = ["vulkan", "cpu"];
  }

  let candidates = baseOrder.filter(
    (b) => !excluded.has(b) && (availableSet === null || availableSet.has(b) || b === "cpu"),
  );
  if (candidates.length === 0) candidates = ["cpu"];

  const preferred = options?.preferred ?? profile.computeBackend ?? "auto";
  let selectedBackend: ComputeBackend = candidates[0] ?? "cpu";
  if (
    preferred !== "auto" &&
    !excluded.has(preferred) &&
    (availableSet === null || availableSet.has(preferred) || preferred === "cpu")
  ) {
    selectedBackend = preferred;
    candidates = [preferred, ...candidates.filter((b) => b !== preferred)];
  }

  const vulkanFaAllowed =
    options?.vulkanProbe !== undefined
      ? options.vulkanProbe.flashAttentionSupported
      : profile.vulkanFlashAttentionSupported ?? true;

  let flashAttentionSafe = true;
  let kvValueQuantizationSafe = true;
  let reason = `Selected ${selectedBackend} backend (vendor=${vendor}, fallback=${candidates.join(" -> ")}).`;

  if (selectedBackend === "cpu") {
    flashAttentionSafe = false;
    kvValueQuantizationSafe = false;
    reason = `Selected cpu backend (fallback=${candidates.join(" -> ")}); GPU Flash Attention disabled.`;
  } else if (selectedBackend === "vulkan" && !vulkanFaAllowed) {
    flashAttentionSafe = false;
    kvValueQuantizationSafe = false;
    reason =
      options?.vulkanProbe?.fallbackReason ??
      `Selected vulkan backend without verified Flash Attention (fallback=${candidates.join(" -> ")}); V-cache quantization disabled to prevent 'V cache quantization requires flash_attn' crashes.`;
  }

  return {
    selectedBackend,
    fallbackOrder: candidates,
    flashAttentionSafe,
    kvValueQuantizationSafe,
    reason,
  };
}

/** Advances to the next backend in a fallback chain after a backend initialization failure. */
export function nextFallbackBackend(
  failedBackend: ComputeBackend,
  fallbackOrder: readonly ComputeBackend[],
): ComputeBackend | null {
  const idx = fallbackOrder.indexOf(failedBackend);
  if (idx === -1) return fallbackOrder[0] ?? null;
  return fallbackOrder[idx + 1] ?? null;
}

/**
 * Returns GPU-resident weight bytes for a model, accounting for Qwen4-35B-A3B's 20B host-RAM
 * n-gram embedding table (~34% of GGUF bytes kept in CPU RAM automatically even at `-ngl 99`).
 */
function estimateGpuResidentWeightBytes(
  model: Pick<BrainModel, "fileName" | "label" | "sizeBytes">,
): number {
  const isQwen4HostRamNgram = /qwen4[-_.\s]?35b/i.test(`${model.fileName ?? ""} ${model.label ?? ""}`);
  return isQwen4HostRamNgram ? Math.round(model.sizeBytes * 0.66) : model.sizeBytes;
}

/**
 * Computes the longest supported context window that fits inside `availableVramGb` when
 * accounting for hybrid linear/sliding/MLA attention KV cache savings (e.g. Qwen3.8-27B
 * 16/64 full-attention layers unlocking 32k–64k+ context on 24 GB GPUs).
 */
export function computeHybridMaxContext(
  model: BrainModel,
  availableVramGb: number,
  quantization?: ModelQuantization,
  precision: KvCachePrecision = "q8_0",
): {
  maxContextTokens: number;
  breakdownAtMax: HybridKvCacheBreakdown;
  naiveMaxContextTokens: number;
} {
  const quantMultiplier: Record<ModelQuantization, number> = {
    Q8_0: 1.78,
    Q6_K: 1.42,
    Q5_K_M: 1.21,
    Q4_K_M: 1.0,
    IQ4_XS: 0.86,
    IQ3_S: 0.72,
  };
  const baseWeightGb = estimateGpuResidentWeightBytes(model) / GIB;
  const baseMult = quantMultiplier[model.quantization ?? "Q4_K_M"];
  const targetMult = quantMultiplier[quantization ?? model.quantization ?? "Q4_K_M"];
  const weightGb = (baseWeightGb / baseMult) * targetMult;
  const overheadGb = 0.8;
  const kvBudgetBytes = Math.max(0, (availableVramGb - weightGb - overheadGb) * GIB);

  let maxContextTokens: number = CONTEXT_STEPS[0];
  let breakdownAtMax = estimateHybridKvCacheBreakdown(model, CONTEXT_STEPS[0], precision);
  let naiveMaxContextTokens: number = CONTEXT_STEPS[0];

  for (const ctx of CONTEXT_STEPS) {
    const bd = estimateHybridKvCacheBreakdown(model, ctx, precision);
    if (bd.totalBytes <= kvBudgetBytes) {
      maxContextTokens = ctx;
      breakdownAtMax = bd;
    }
    if (bd.naiveFullAttentionBytes <= kvBudgetBytes) {
      naiveMaxContextTokens = ctx;
    }
  }

  return { maxContextTokens, breakdownAtMax, naiveMaxContextTokens };
}

/**
 * Computes granular MoE Expert CPU Offloading recommendations (`--n-cpu-moe N` or
 * `-ot ".ffn_.*_exps.=CPU"`) so 8–12 GB VRAM cards can run 26B–35B MoE models by keeping
 * attention layers, shared experts, KV cache, and hot expert layers on GPU while placing
 * remaining routed expert weights in host RAM.
 */
export function recommendMoeCpuOffload(
  profile: HardwareProfile,
  model: BrainModel,
  contextSize = 16_384,
): MoeCpuOffloadPlan {
  const totalLayers = model.attentionLayout?.totalLayers ?? 40;
  const gpuWeightBytes = estimateGpuResidentWeightBytes(model);
  const hostRamNgramGb = Math.max(0, (model.sizeBytes - gpuWeightBytes) / GIB);
  const totalWeightGb = gpuWeightBytes / GIB;
  const kvGb =
    estimateHybridKvCacheBreakdown(model, contextSize, "q8_0").totalBytes / GIB;
  const mmprojGb = model.mmproj ? model.mmproj.sizeBytes / GIB : 0;
  const vitScratchGb = model.mmproj ? Math.max(0.375, mmprojGb * 0.5) : 0;
  const visionOverheadGb = mmprojGb + vitScratchGb;
  const modelName = `${model.fileName ?? ""} ${model.label ?? ""}`;
  const looksLikeLargeMoe =
    model.architecture === "moe" ||
    /(?:26b[-_.\s]?a4b|30b[-_.\s]?a3b|35b[-_.\s]?a3b|qwen3[-_.\s]?omni[-_.\s]?30b)/i.test(
      modelName,
    );

  if (!looksLikeLargeMoe || ((model.totalParamsB ?? 0) < 20 && totalWeightGb < 11)) {
    return {
      enabled: false,
      strategy: "none",
      nCpuMoeLayers: 0,
      totalMoeLayers: totalLayers,
      tensorOverridePattern: null,
      cliFlags: [],
      estimatedVramGb: Number((totalWeightGb + kvGb).toFixed(2)),
      estimatedCpuRamGb: 0,
      reason: "Model is not a large MoE architecture; expert CPU offloading is unnecessary.",
    };
  }

  const effectiveVramGb =
    profile.totalVramBytes > 0
      ? (profile.activeGameOrRender && profile.freeVramBytes > 0
          ? profile.freeVramBytes
          : profile.unifiedMemory
            ? profile.totalVramBytes * 0.92
            : profile.totalVramBytes * 0.88) / GIB
      : 0;
  const systemRamGb = profile.systemRamBytes / GIB;
  const driverOverheadGb = 0.8;

  if (effectiveVramGb >= totalWeightGb + kvGb + visionOverheadGb + driverOverheadGb) {
    return {
      enabled: false,
      strategy: "none",
      nCpuMoeLayers: 0,
      totalMoeLayers: totalLayers,
      tensorOverridePattern: null,
      cliFlags: [],
      estimatedVramGb: Number((totalWeightGb + kvGb + visionOverheadGb).toFixed(2)),
      estimatedCpuRamGb: Number(hostRamNgramGb.toFixed(2)),
      reason: `Full MoE model (${totalWeightGb.toFixed(1)} GB + ${kvGb.toFixed(1)} GB KV${visionOverheadGb > 0 ? ` + ${visionOverheadGb.toFixed(1)} GB mmproj/ViT` : ""}) fits entirely in ${effectiveVramGb.toFixed(1)} GB VRAM.`,
    };
  }

  // Routed FFN experts represent ~84% of weights; attention + shared experts + embeddings stay resident on GPU.
  const sharedAndAttnGb = Math.max(2.0, totalWeightGb * 0.16);
  const expertPoolGb = Math.max(0.1, totalWeightGb - sharedAndAttnGb);
  const perLayerExpertGb = expertPoolGb / totalLayers;
  const vramForExpertsGb = Math.max(
    0,
    effectiveVramGb - (sharedAndAttnGb + kvGb + visionOverheadGb + driverOverheadGb),
  );
  const gpuExpertLayers = Math.max(
    0,
    Math.min(totalLayers, Math.floor(vramForExpertsGb / perLayerExpertGb)),
  );
  const nCpuMoeLayers = Math.max(0, totalLayers - gpuExpertLayers);
  const offloadedRamGb = Number((nCpuMoeLayers * perLayerExpertGb).toFixed(2));
  const residentVramGb = Number(
    (sharedAndAttnGb + gpuExpertLayers * perLayerExpertGb + kvGb + visionOverheadGb).toFixed(2),
  );

  // Strict host-RAM guard: Gemma 4 26B-A4B requires >= 24 GB host RAM; 35B-A3B / Qwen3-Omni-30B-A3B
  // strictly require >= 32 GB host RAM so 16 GB RAM PCs never OS swap-thrash!
  const hostRamGate = isMoeCpuOffloadAllowedForHostRam(model, profile.systemRamBytes);
  if (!hostRamGate.allowed) {
    return {
      enabled: false,
      strategy: "none",
      nCpuMoeLayers: 0,
      totalMoeLayers: totalLayers,
      tensorOverridePattern: null,
      cliFlags: [],
      estimatedVramGb: residentVramGb,
      estimatedCpuRamGb: offloadedRamGb,
      minRequiredHostRamGb: hostRamGate.minRequiredHostRamGb,
      blockedByHostRam: true,
      reason: hostRamGate.reason,
    };
  }

  if (effectiveVramGb < 4 || systemRamGb < offloadedRamGb + 4) {
    return {
      enabled: false,
      strategy: "none",
      nCpuMoeLayers: 0,
      totalMoeLayers: totalLayers,
      tensorOverridePattern: null,
      cliFlags: [],
      estimatedVramGb: residentVramGb,
      estimatedCpuRamGb: offloadedRamGb,
      minRequiredHostRamGb: hostRamGate.minRequiredHostRamGb,
      blockedByHostRam: systemRamGb < offloadedRamGb + 4,
      reason: `Insufficient GPU VRAM (${effectiveVramGb.toFixed(1)} GB) or host RAM (${systemRamGb.toFixed(1)} GB < ${(offloadedRamGb + 4).toFixed(1)} GB needed) for safe MoE expert CPU offload.`,
    };
  }

  // On 8 GB cards (or whenever zero routed expert layers fit on GPU), offload all routed experts via `-ot`.
  if (gpuExpertLayers === 0 || nCpuMoeLayers >= totalLayers) {
    const pattern = ".ffn_.*_exps.=CPU";
    return {
      enabled: true,
      strategy: "all-experts-cpu",
      nCpuMoeLayers: totalLayers,
      totalMoeLayers: totalLayers,
      tensorOverridePattern: pattern,
      cliFlags: ["-ot", pattern],
      estimatedVramGb: residentVramGb,
      estimatedCpuRamGb: offloadedRamGb,
      minRequiredHostRamGb: hostRamGate.minRequiredHostRamGb,
      blockedByHostRam: false,
      reason: `Offload all ${totalLayers} routed MoE expert layers to CPU RAM (-ot "${pattern}") to keep attention + KV cache (${residentVramGb.toFixed(1)} GB) inside ${effectiveVramGb.toFixed(1)} GB VRAM (${offloadedRamGb.toFixed(1)} GB host RAM).`,
    };
  }

  return {
    enabled: true,
    strategy: "partial-layers",
    nCpuMoeLayers,
    totalMoeLayers: totalLayers,
    tensorOverridePattern: ".ffn_.*_exps.=CPU",
    cliFlags: ["--n-cpu-moe", String(nCpuMoeLayers)],
    estimatedVramGb: residentVramGb,
    estimatedCpuRamGb: offloadedRamGb,
    minRequiredHostRamGb: hostRamGate.minRequiredHostRamGb,
    blockedByHostRam: false,
    reason: `Keep ${gpuExpertLayers}/${totalLayers} MoE expert layers + attention + KV cache on GPU (${residentVramGb.toFixed(1)} GB VRAM) and offload ${nCpuMoeLayers} expert layers to host RAM (--n-cpu-moe ${nCpuMoeLayers}, ${offloadedRamGb.toFixed(1)} GB RAM).`,
  };
}

/**
 * Generates an end-to-end llama.cpp launch plan for any catalog model + hardware profile,
 * combining backend fallback selection, Vulkan FA V-cache protection, hybrid KV context sizing,
 * MoE expert CPU offloading (`--n-cpu-moe` / `-ot`), and native MTP (`--spec-type draft-mtp`).
 */
export function recommendModelRunPlan(
  profile: HardwareProfile,
  model: BrainModel,
  options?: {
    modelPath?: string;
    modelsDir?: string;
    requestedContextSize?: number;
    enableMtp?: boolean;
    mtpDraftTokens?: number;
    preferredBackend?: "auto" | ComputeBackend;
    vulkanProbe?: VulkanFlashAttentionProbeResult;
    capabilities?: Partial<KvAndSpeculativeCapabilities> | null;
  },
): {
  backend: BackendSelectionResult;
  contextSize: number;
  kvKeyPrecision: LlamaCliKvPrecision;
  kvValuePrecision: LlamaCliKvPrecision;
  hybridKvBreakdown: HybridKvCacheBreakdown;
  moeCpuOffload: MoeCpuOffloadPlan;
  mtp: ReturnType<typeof resolveMtpLaunchConfig>;
  batchSize: number | null;
  ubatchSize: number | null;
  activeSpecType: string;
  cliArgs: string[];
} {
  const backend = selectComputeBackend(profile, {
    preferred: options?.preferredBackend,
    vulkanProbe: options?.vulkanProbe,
  });
  const effectiveVramGb =
    profile.totalVramBytes > 0
      ? (profile.activeGameOrRender && profile.freeVramBytes > 0
          ? profile.freeVramBytes
          : profile.unifiedMemory
            ? profile.totalVramBytes * 0.92
            : profile.totalVramBytes * 0.85) / GIB
      : (profile.systemRamBytes * 0.45) / GIB;

  const kvKeyPrecision: LlamaCliKvPrecision =
    profile.totalVramBytes > 0 ? "q8_0" : "f16";
  const kvValuePrecision: LlamaCliKvPrecision = backend.kvValueQuantizationSafe
    ? kvKeyPrecision
    : "f16";
  const hybridFit = computeHybridMaxContext(
    model,
    effectiveVramGb,
    model.quantization,
    kvValuePrecision,
  );
  const contextSize = options?.requestedContextSize
    ? Math.min(options.requestedContextSize, Math.max(8_192, hybridFit.maxContextTokens))
    : hybridFit.maxContextTokens;
  const hybridKvBreakdown = estimateHybridKvCacheBreakdown(model, contextSize, kvValuePrecision);
  const moeCpuOffload = recommendMoeCpuOffload(profile, model, contextSize);
  const totalVramGb = profile.totalVramBytes > 0 ? profile.totalVramBytes / GIB : 0;
  const tightEightGbCard = totalVramGb > 0 && totalVramGb <= 8.5;
  const gpuWeightBytes =
    backend.selectedBackend !== "cpu"
      ? estimateGpuResidentWeightBytes(model)
      : model.sizeBytes;
  const modelVramGb = moeCpuOffload.enabled
    ? moeCpuOffload.estimatedVramGb
    : gpuWeightBytes / GIB;
  const mtpAllowedByVram =
    options?.enableMtp === true ||
    (!tightEightGbCard &&
      backend.selectedBackend !== "cpu" &&
      (profile.totalVramBytes <= 0 ||
        effectiveVramGb >= modelVramGb + hybridKvBreakdown.totalBytes / GIB + 1.5));
  const qwen4F16KvBytes = /qwen4[-_.\s]?35b/i.test(`${model.fileName} ${model.label}`)
    ? estimateHybridKvCacheBreakdown(model, contextSize, "f16").totalBytes
    : 0;
  const isQwen4F16Kv =
    qwen4F16KvBytes > 0 &&
    backend.selectedBackend !== "cpu" &&
    (profile.totalVramBytes <= 0 ||
      (totalVramGb >= 23.5 &&
        (contextSize < 65_536 ||
          effectiveVramGb >= modelVramGb + qwen4F16KvBytes / GIB + 2.0)));
  const mtp = resolveMtpLaunchConfig(model, {
    enabled: options?.enableMtp !== undefined ? options.enableMtp : mtpAllowedByVram ? undefined : false,
    draftTokens: options?.mtpDraftTokens,
    flashAttentionSafe: backend.flashAttentionSafe,
    preferQuantizedMainKv: !isQwen4F16Kv && kvKeyPrecision !== "f16",
  });

  const caps = options?.capabilities ?? null;
  const parallelSlots = DEFAULT_PARALLEL_SLOTS;
  const activeKvBytesForSpare = isQwen4F16Kv ? qwen4F16KvBytes : hybridKvBreakdown.totalBytes;
  const spareFreeBytes = Math.max(
    0,
    (profile.freeVramBytes > 0 ? profile.freeVramBytes : profile.totalVramBytes) -
      (gpuWeightBytes + activeKvBytesForSpare),
  );
  const matchedDraft =
    backend.selectedBackend !== "cpu" && options?.modelsDir
      ? resolveSpeculativeDraftForModel(model, options.modelsDir, spareFreeBytes, {
          totalVramBytes: profile.totalVramBytes > 0 ? profile.totalVramBytes : null,
          requireOnDisk: true,
          launchShape: (asset) => pinnedDraftLaunchShape(asset, { capabilities: caps, parallelSlots }),
        })
      : null;

  // Align priority with ManagedLlamaServerBackend: verified on-disk DFlash/DFlash-2 beats built-in
  // MTP (e.g. Qwen3.8-27B DFlash2 n=15 171.1 tok/s > built-in MTP n=3 110.1 tok/s), standalone MTP
  // head upgrades built-in MTP (e.g. Qwen4 mtp-Q4_K n=4 252.8 tok/s > built-in n=2 208.5 tok/s).
  const matchedDflashSpec =
    options?.enableMtp !== true &&
    matchedDraft &&
    matchedDraft.onDisk &&
    matchedDraft.fitsVram &&
    (matchedDraft.specType === "draft-dflash" || matchedDraft.specType === "draft-dflash2")
      ? resolveSpeculativeDecodingArgs({
          mode: matchedDraft.specType,
          draftModelPath: matchedDraft.draftPath,
          draftTokens: matchedDraft.recommendedDraftMax,
          draftPMin: matchedDraft.recommendedDraftPMin ?? null,
          draftGpuLayers: 99,
          draftSampling: "probabilistic",
          parallelSlots,
          capabilities: caps,
        })
      : null;
  const useMatchedDflash =
    matchedDflashSpec !== null &&
    matchedDflashSpec.activeMode !== "none" &&
    matchedDflashSpec.cliArgs.length > 0;
  const standaloneMtpDraft =
    !useMatchedDflash &&
    mtp.enabled &&
    matchedDraft &&
    matchedDraft.onDisk &&
    matchedDraft.fitsVram &&
    matchedDraft.specType === "draft-mtp"
      ? matchedDraft
      : null;
  const effectiveMtp = useMatchedDflash
    ? { ...mtp, enabled: false, mtpDraftTokens: 0 }
    : standaloneMtpDraft
      ? {
          ...mtp,
          mtpDraftTokens: options?.mtpDraftTokens ?? standaloneMtpDraft.recommendedDraftMax,
        }
      : mtp;
  const effectiveKvKey: LlamaCliKvPrecision = isQwen4F16Kv
    ? "f16"
    : effectiveMtp.enabled
      ? effectiveMtp.mainKvKeyPrecision
      : kvKeyPrecision;
  const effectiveKvVal: LlamaCliKvPrecision = isQwen4F16Kv
    ? "f16"
    : effectiveMtp.enabled
      ? effectiveMtp.mainKvValuePrecision
      : kvValuePrecision;

  const cliArgs = buildLlamaCpp10Args({
    modelPath: options?.modelPath ?? model.fileName,
    contextSize,
    flashAttention: backend.flashAttentionSafe,
    kvCacheKeyPrecision: effectiveKvKey,
    kvCacheValuePrecision: effectiveKvVal,
    ...(effectiveMtp.enabled && !standaloneMtpDraft
      ? {
          mtpDraftTokens: effectiveMtp.mtpDraftTokens,
          mtpDraftKvPrecision: effectiveMtp.mtpDraftKvPrecision,
        }
      : {}),
    ...(moeCpuOffload.enabled
      ? moeCpuOffload.strategy === "all-experts-cpu"
        ? { moeTensorOverride: moeCpuOffload.tensorOverridePattern }
        : { moeCpuOffloadLayers: moeCpuOffload.nCpuMoeLayers }
      : {}),
  });
  if (isQwen4F16Kv && caps?.supportsCacheTypeK !== false && caps?.supportsCacheTypeV !== false) {
    cliArgs.push("-ctk", "f16", "-ctv", "f16");
  }

  let activeSpecType = "none";
  let activeDraft: { path: string; ubatchSize: number | null } | null = null;
  if (useMatchedDflash && matchedDflashSpec && matchedDraft) {
    activeDraft = {
      path: matchedDraft.draftPath,
      ubatchSize: matchedDflashSpec.draftUbatchSize ?? null,
    };
    cliArgs.push(...matchedDflashSpec.cliArgs);
    activeSpecType = matchedDflashSpec.specTypeString ?? matchedDflashSpec.activeMode;
  } else if (standaloneMtpDraft) {
    const mtpRes = resolveSpeculativeDecodingArgs({
      mode: "mtp",
      draftModelPath: standaloneMtpDraft.draftPath,
      draftTokens: effectiveMtp.mtpDraftTokens,
      draftGpuLayers: 99,
      draftSampling: "probabilistic",
      mtpDraftKvPrecision: effectiveMtp.mtpDraftKvPrecision,
      capabilities: caps,
    });
    if (mtpRes.activeMode !== "none" && mtpRes.cliArgs.length > 0) {
      cliArgs.push(...mtpRes.cliArgs);
      activeSpecType = mtpRes.specTypeString ?? "draft-mtp";
    }
  } else if (effectiveMtp.enabled) {
    activeSpecType = "draft-mtp";
    if (caps?.supportsSpecDraftSampling === true) {
      cliArgs.push("--spec-draft-sampling", "probabilistic");
    }
  } else if (matchedDraft && matchedDraft.onDisk && matchedDraft.fitsVram) {
    const specRes = resolveSpeculativeDecodingArgs({
      mode: matchedDraft.specType === "draft-mtp" ? "mtp" : matchedDraft.specType,
      draftModelPath: matchedDraft.draftPath,
      draftTokens: matchedDraft.recommendedDraftMax,
      draftPMin: matchedDraft.recommendedDraftPMin ?? null,
      draftGpuLayers: 99,
      draftSampling: "probabilistic",
      parallelSlots,
      capabilities: caps,
    });
    if (specRes.activeMode !== "none" && specRes.cliArgs.length > 0) {
      cliArgs.push(...specRes.cliArgs);
      activeDraft = {
        path: matchedDraft.draftPath,
        ubatchSize: specRes.draftUbatchSize ?? null,
      };
      activeSpecType = specRes.specTypeString ?? specRes.activeMode;
    }
  }

  let batchSize: number | null = null;
  let ubatchSize: number | null = null;
  if (backend.selectedBackend !== "cpu" && caps?.supportsBatchSize === true) {
    batchSize = tightEightGbCard ? 1024 : 2048;
    cliArgs.push("-b", String(batchSize));
  }
  if (backend.selectedBackend !== "cpu" && caps?.supportsUbatchSize === true) {
    ubatchSize = resolveGpuUbatchSize({
      totalVramBytes: profile.totalVramBytes,
      freeVramBytes: profile.freeVramBytes,
      brainVramBytes: estimateManagedLlamaResourceFootprint({
        modelPath: options?.modelPath ?? model.fileName,
        modelBytesOverride: model.sizeBytes,
        gpuLayers: "99",
        contextSize,
        kvKeyPrecision: effectiveKvKey,
        kvValuePrecision: effectiveKvVal,
        parallelSlots,
        kvUnified: true,
        mtpEnabled: effectiveMtp.enabled,
        draftModelPath: activeDraft?.path ?? null,
        draftUbatchSize: activeDraft?.ubatchSize ?? null,
        cpuMoeLayers: moeCpuOffload.enabled ? moeCpuOffload.nCpuMoeLayers : null,
        moeTensorOverride:
          moeCpuOffload.enabled && moeCpuOffload.strategy === "all-experts-cpu"
            ? moeCpuOffload.tensorOverridePattern
            : null,
        cacheRamMb: 0,
      }).vramBytes,
    });
    cliArgs.push("-ub", String(ubatchSize));
  }

  return {
    backend,
    contextSize,
    kvKeyPrecision: effectiveKvKey,
    kvValuePrecision: effectiveKvVal,
    hybridKvBreakdown,
    moeCpuOffload,
    mtp: effectiveMtp,
    batchSize,
    ubatchSize,
    activeSpecType,
    cliArgs,
  };
}

function fitsBudget(
  model: BrainModel,
  budgetGb: number,
  contextSize: number,
  allowTight: boolean,
  bandwidthGbps?: number,
): { fits: boolean; quantization: ModelQuantization; lean: boolean; totalGb: number; kvGb: number } {
  const effectiveBudget = allowTight ? budgetGb * 1.08 : budgetGb;
  const q = selectQuantizationForBudget(model, effectiveBudget, contextSize, bandwidthGbps);
  const totalGb = Number((q.weightGb + q.kvGb).toFixed(2));
  const minRequired = allowTight ? model.vramGb * 0.85 : model.vramGb;
  const fits = q.fits && budgetGb >= minRequired;
  return {
    fits,
    quantization: q.quantization,
    lean: q.lean || allowTight,
    totalGb,
    kvGb: Number(q.kvGb.toFixed(2)),
  };
}

/** Plain-English first-run recommendation copy (free of quantization, KV-cache, and architecture jargon). */
export function buildFriendlyHardwareReason(params: {
  tier: BrainModel["id"];
  hasDiscreteGpu: boolean;
  unifiedMemory?: boolean;
  gpuName: string | null;
  totalVramGb: number;
  systemRamGb: number;
  activeGameOrRender: boolean;
  stepDownFrom?: BrainModel["id"];
}): string {
  const tierLabels: Record<BrainModel["id"], string> = {
    small: "Small",
    standard: "Standard",
    large: "Large",
    xl: "Workstation",
  };
  const tierLabel = tierLabels[params.tier];
  const ramGb = Math.max(1, Math.round(params.systemRamGb));
  const vramGb = Math.max(1, Math.round(params.totalVramGb));

  if (!params.hasDiscreteGpu) {
    return params.stepDownFrom
      ? `Recommended: ${tierLabel} — scaled to run smoothly on your processor (${ramGb} GB system memory) without a dedicated graphics card.`
      : `Recommended: ${tierLabel} — tuned to run smoothly on your processor (${ramGb} GB system memory) without a dedicated graphics card.`;
  }

  const gpuPhrase = params.unifiedMemory
    ? `Apple Silicon unified memory (${vramGb} GB)`
    : params.gpuName
      ? `${params.gpuName} (${vramGb} GB graphics memory)`
      : `graphics card (${vramGb} GB graphics memory)`;

  if (params.activeGameOrRender) {
    return `Recommended: ${tierLabel} — sized to leave room while your ${gpuPhrase} is busy with a game or 3D app.`;
  }
  if (params.stepDownFrom) {
    return `Recommended: ${tierLabel} — sized to fit your ${gpuPhrase} comfortably without slowing down your computer.`;
  }
  if (params.tier === "small") {
    return `Recommended: Small — fast, lightweight local responses that fit comfortably on your ${gpuPhrase}.`;
  }
  if (params.tier === "standard") {
    return `Recommended: Standard — balanced speed and everyday capability for your ${gpuPhrase}.`;
  }
  if (params.tier === "large") {
    return `Recommended: Large — high-accuracy reasoning and longer memory that fits cleanly on your ${gpuPhrase}.`;
  }
  return `Recommended: Workstation — maximum local reasoning capacity tailored to your ${gpuPhrase}.`;
}

/**
 * Recommends the highest-capability brain tier, quantization precision, architecture (dense vs
 * MoE), and KV-cache budget that fit within current VRAM (or system RAM on CPU-only machines),
 * stepping down gracefully when a game or 3D render claims VRAM.
 */
export function recommendHardwareTier(
  profile: HardwareProfile,
  preferred: "auto" | BrainModel["id"] = "auto",
  budgetOverride: VramBudgetProfileSetting = "auto",
): TierRecommendation {
  const isUnifiedMac = profile.unifiedMemory === true;
  const effectiveVramBytes =
    isUnifiedMac && profile.totalVramBytes <= 0
      ? Math.round(profile.systemRamBytes * 0.75)
      : profile.totalVramBytes;
  const hasDiscreteGpu = effectiveVramBytes > 0;
  const vramBudgetTier = resolveVramBudgetTierId(
    hasDiscreteGpu ? effectiveVramBytes : null,
    budgetOverride,
  );
  const tierBudget = VRAM_TIER_PROFILES[vramBudgetTier];
  const totalVramGb = effectiveVramBytes / GIB;
  const effectiveGb = hasDiscreteGpu
    ? (profile.activeGameOrRender && profile.freeVramBytes > 0
        ? profile.freeVramBytes
        : isUnifiedMac
          ? effectiveVramBytes * 0.92
          : effectiveVramBytes * 0.85) / GIB
    : (profile.systemRamBytes * 0.45) / GIB;

  let targetList: readonly BrainModel["id"][];
  if (preferred !== "auto") {
    targetList = TIER_ORDER.slice(TIER_ORDER.indexOf(preferred));
  } else if (!hasDiscreteGpu) {
    targetList = ["small"];
  } else if (profile.activeGameOrRender) {
    targetList = effectiveGb < 10 ? ["small"] : ["standard", "small"];
  } else if (
    vramBudgetTier === "8gb" ||
    (!isUnifiedMac && budgetOverride === "auto" && totalVramGb < 10)
  ) {
    // 8 GB GPUs stay on 4B Q4_K_M (`small`) to prevent the 9B + OS/Stage 8.1+ GiB OOM cliff.
    targetList = ["small"];
  } else if (
    vramBudgetTier === "enterprise" ||
    effectiveGb >= MOE_WORKSTATION_MODELS.xlMoe.vramGb ||
    (isUnifiedMac && effectiveGb >= 46)
  ) {
    targetList = ["xl", "large", "standard", "small"];
  } else if (
    (vramBudgetTier === "32gb" || vramBudgetTier === "24gb" || effectiveGb >= 24) &&
    (isUnifiedMac || (profile.memoryBandwidthGbps ?? 600) >= 450)
  ) {
    targetList = ["large", "standard", "small"];
  } else {
    targetList = ["standard", "small"];
  }

  let chosen: BrainModel["id"] = "small";
  let architecture: "dense" | "moe" = "dense";
  let leanMemory = false;
  let selectedModel: BrainModel = BRAIN_MODELS.small;

  for (const candidate of targetList) {
    // On enterprise >=48 GB GPUs under auto selection, prefer the Qwen3.5 122B-A10B MoE preset.
    // On 24–32 GB cards, keep dense `large` (Qwen3.8-27B) as the default so auto boot never
    // triggers an unprompted 22 GB `35B-A3B` download (35B-A3B remains explicit opt-in).
    const modelForTier =
      candidate === "xl" &&
      preferred === "auto" &&
      effectiveGb >= MOE_WORKSTATION_MODELS.xlMoe.vramGb
        ? MOE_WORKSTATION_MODELS.xlMoe
        : BRAIN_MODELS[candidate];

    const prelimCtx = candidate === "xl" || candidate === "large" ? 32_768 : 16_384;
    const tightCheck = fitsBudget(
      modelForTier,
      effectiveGb,
      prelimCtx,
      false,
      profile.memoryBandwidthGbps,
    );
    if (tightCheck.fits) {
      chosen = candidate;
      architecture = modelForTier.architecture ?? "dense";
      selectedModel = modelForTier;
      leanMemory = effectiveGb < modelForTier.vramGb * 1.15;
      break;
    }
    const reducedCtx = candidate === "xl" || candidate === "large" ? 16_384 : 8_192;
    const relaxedCheck = fitsBudget(
      modelForTier,
      effectiveGb,
      reducedCtx,
      true,
      profile.memoryBandwidthGbps,
    );
    if (relaxedCheck.fits) {
      chosen = candidate;
      architecture = modelForTier.architecture ?? "dense";
      selectedModel = modelForTier;
      leanMemory = true;
      break;
    }
  }

  if (hasDiscreteGpu && vramBudgetTier === "8gb" && chosen === "small") {
    leanMemory = true;
  }

  if (!hasDiscreteGpu) {
    leanMemory = true;
    if (chosen !== "small") {
      chosen =
        effectiveGb >= BRAIN_MODELS.standard.vramGb * 1.4 && preferred !== "auto"
          ? "standard"
          : "small";
      selectedModel = BRAIN_MODELS[chosen];
      architecture = selectedModel.architecture ?? "dense";
    }
  }

  const backend = selectComputeBackend(profile);
  const reqGb = selectedModel.vramGb;
  const headroomGb = effectiveGb - reqGb;
  let contextSize = 16_384;
  if (!hasDiscreteGpu || leanMemory || headroomGb < 1.5) {
    contextSize = 8_192;
  } else if ((chosen === "xl" || chosen === "large") && headroomGb >= 4) {
    contextSize = 32_768;
  }

  const desiredKvPrecision: KvCachePrecision =
    leanMemory || (hasDiscreteGpu && effectiveGb >= 10 && effectiveGb <= 18) ? "f8_e4m3" : "f16";
  const kvCacheKeyPrecision: KvCachePrecision = desiredKvPrecision;
  const kvCacheValuePrecision: KvCachePrecision = backend.kvValueQuantizationSafe
    ? desiredKvPrecision
    : "f16";
  const kvCachePrecision: KvCachePrecision = kvCacheValuePrecision;

  // Model hybrid linear/sliding/MLA attention KV cache memory accurately (e.g. Qwen3.8-27B
  // 16/64 full-attention layers) using the model's shipped quantization footprint so 24 GB
  // GPUs unlock longer context instead of hitting naive all-layer full-attention cutoffs.
  const hybridFit = computeHybridMaxContext(
    selectedModel,
    effectiveGb,
    selectedModel.quantization,
    kvCacheValuePrecision,
  );
  if (
    hasDiscreteGpu &&
    !profile.activeGameOrRender &&
    selectedModel.attentionLayout &&
    selectedModel.attentionLayout.kind !== "full"
  ) {
    if (chosen === "large" && hybridFit.maxContextTokens > contextSize) {
      contextSize = Math.min(65_536, hybridFit.maxContextTokens);
    } else if (chosen !== "xl" && hybridFit.maxContextTokens >= 16_384 && contextSize < 16_384) {
      contextSize = 16_384;
    }
  }

  const quantFit = selectQuantizationForBudget(
    selectedModel,
    effectiveGb,
    contextSize,
    profile.memoryBandwidthGbps,
  );
  const hybridKvBreakdown = estimateHybridKvCacheBreakdown(
    selectedModel,
    contextSize,
    kvCacheValuePrecision,
  );
  const estimatedVramGb = Number((quantFit.weightGb + hybridKvBreakdown.totalBytes / GIB).toFixed(2));
  const kvCacheGb = Number((hybridKvBreakdown.totalBytes / GIB).toFixed(2));
  const spareVramGb = hasDiscreteGpu ? Math.max(0, effectiveGb - estimatedVramGb) : 0;
  const draft =
    hasDiscreteGpu && !profile.activeGameOrRender
      ? selectSpeculativeDraft(selectedModel, spareVramGb)
      : null;
  const systemRamGb = profile.systemRamBytes / GIB;
  const moeHostCache =
    architecture === "moe" && systemRamGb >= 32
      ? {
          cacheSizeMb: Math.min(32_768, Math.round(systemRamGb * 0.25 * 1024)),
          cpuShare: Number(Math.max(0.25, Math.min(0.85, 1 - spareVramGb / 32)).toFixed(2)),
        }
      : null;
  const moeCpuOffload =
    architecture === "moe"
      ? recommendMoeCpuOffload(profile, selectedModel, contextSize)
      : null;

  const stepDownFrom =
    preferred !== "auto" && preferred !== chosen ? preferred : undefined;
  const where = hasDiscreteGpu
    ? `${effectiveGb.toFixed(1)} GB effective VRAM (${profile.gpuName ?? "GPU"})`
    : `${effectiveGb.toFixed(1)} GB CPU RAM budget (no discrete GPU)`;

  const faNote =
    backend.selectedBackend === "vulkan" && !backend.flashAttentionSafe
      ? " [Vulkan FA disabled; V cache kept f16]"
      : "";
  const reason = stepDownFrom
    ? `Stepped down from ${stepDownFrom} to ${chosen} (${quantFit.quantization} ${architecture}, ${where}${profile.activeGameOrRender ? ", game/render active" : ""})${faNote}.`
    : `Selected ${chosen} (${quantFit.quantization} ${architecture}) with${leanMemory ? " lean" : " standard"} KV cache (${where})${faNote}.`;
  const friendlyReason = buildFriendlyHardwareReason({
    tier: chosen,
    hasDiscreteGpu,
    unifiedMemory: isUnifiedMac,
    gpuName: profile.gpuName,
    totalVramGb,
    systemRamGb,
    activeGameOrRender: profile.activeGameOrRender,
    stepDownFrom,
  });

  const recommendedPresetId =
    chosen === "small"
      ? "qwen3.5-4b"
      : chosen === "standard"
        ? "qwen3.5-9b"
        : chosen === "xl"
          ? "qwen3.5-122b-a10b-moe"
          : architecture === "moe"
            ? "qwen3.5-35b-a3b-moe"
            : "qwen3.8-27b";

  return {
    tier: chosen,
    vramBudgetTier,
    recommendedPresetId: preferred === "auto" ? recommendedPresetId : tierBudget.recommendedBrainPresetId,
    leanMemory,
    contextSize,
    maxHybridContextSize: hybridFit.maxContextTokens,
    quantization: quantFit.quantization,
    architecture,
    estimatedVramGb,
    kvCacheGb,
    kvCachePrecision,
    kvCacheKeyPrecision,
    kvCacheValuePrecision,
    computeBackend: backend.selectedBackend,
    backendFallbackOrder: backend.fallbackOrder,
    flashAttentionSafe: backend.flashAttentionSafe,
    hybridKvBreakdown,
    speculativeDraft: draft
      ? {
          draftId: draft.id,
          fileName: draft.fileName,
          extraVramGb: draft.vramGb,
          expectedSpeedup: draft.expectedSpeedup,
        }
      : null,
    moeHostCache,
    moeCpuOffload: moeCpuOffload?.enabled ? moeCpuOffload : null,
    ...(stepDownFrom ? { stepDownFrom } : {}),
    reason,
    friendlyReason,
  };
}

/** Parses `nvidia-smi --query-gpu=name,memory.total,memory.free --format=csv,noheader,nounits`. */
export function parseNvidiaSmiProfile(output: string): {
  gpuName: string | null;
  totalVramBytes: number;
  usedVramBytes?: number;
  freeVramBytes: number;
  memoryBandwidthGbps?: number;
  pcieBandwidthGbps?: number;
} {
  let bestName: string | null = null;
  let bestTotalMb = 0;
  let bestFreeMb = 0;
  let bestMemBw: number | undefined;
  let bestPcieBw: number | undefined;

  for (const rawLine of output.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const parts = line.split(",").map((part) => part.trim());
    if (parts.length < 3) continue;
    const totalMb = Number(parts[1]);
    const freeMb = Number(parts[2]);
    if (!Number.isFinite(totalMb) || totalMb <= 0) continue;
    if (totalMb > bestTotalMb) {
      bestName = parts[0] || null;
      bestTotalMb = totalMb;
      bestFreeMb = Number.isFinite(freeMb) && freeMb >= 0 ? freeMb : 0;

      // Optional trailing fields: clocks.max.memory (MHz), pcie.link.gen.max, pcie.link.width.max
      const memClockMhz = Number(parts[3]);
      const pcieGen = Number(parts[4]);
      const pcieWidth = Number(parts[5]);
      if (Number.isFinite(memClockMhz) && memClockMhz > 0) {
        const busBytes = totalMb >= 49_152 ? 48 : totalMb >= 20_480 ? 32 : 24;
        bestMemBw = Number(((memClockMhz * 2 * busBytes) / 1000).toFixed(1));
      }
      if (Number.isFinite(pcieGen) && Number.isFinite(pcieWidth) && pcieGen > 0 && pcieWidth > 0) {
        const perLane = pcieGen >= 5 ? 3.938 : pcieGen === 4 ? 1.969 : 0.985;
        bestPcieBw = Number((perLane * pcieWidth).toFixed(1));
      }
    }
  }
  const MIB = 1024 * 1024;
  return {
    gpuName: bestName,
    totalVramBytes: Math.round(bestTotalMb * MIB),
    freeVramBytes: Math.round(bestFreeMb * MIB),
    ...(bestMemBw !== undefined ? { memoryBandwidthGbps: bestMemBw } : {}),
    ...(bestPcieBw !== undefined ? { pcieBandwidthGbps: bestPcieBw } : {}),
  };
}

/** Parses `nvidia-smi --query-gpu=name,memory.total,memory.used,memory.free[,clocks.max.memory,pcie.link.gen.max,pcie.link.width.max]`. */
export function parseNvidiaSmiProfileWithUsed(output: string): {
  gpuName: string | null;
  totalVramBytes: number;
  usedVramBytes?: number;
  freeVramBytes: number;
  memoryBandwidthGbps?: number;
  pcieBandwidthGbps?: number;
} {
  let bestName: string | null = null;
  let bestTotalMb = 0;
  let bestUsedMb: number | undefined;
  let bestFreeMb = 0;
  let bestMemBw: number | undefined;
  let bestPcieBw: number | undefined;

  for (const rawLine of output.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const parts = line.split(",").map((part) => part.trim());
    if (parts.length < 4) return parseNvidiaSmiProfile(output);
    const totalMb = Number(parts[1]);
    const usedMb = Number(parts[2]);
    const freeMb = Number(parts[3]);
    if (!Number.isFinite(totalMb) || totalMb <= 0) continue;
    if (totalMb > bestTotalMb) {
      bestName = parts[0] || null;
      bestTotalMb = totalMb;
      bestUsedMb =
        Number.isFinite(usedMb) && usedMb >= 0 ? Math.min(totalMb, usedMb) : undefined;
      bestFreeMb = Number.isFinite(freeMb) && freeMb >= 0 ? Math.min(totalMb, freeMb) : 0;

      const memClockMhz = Number(parts[4]);
      const pcieGen = Number(parts[5]);
      const pcieWidth = Number(parts[6]);
      if (Number.isFinite(memClockMhz) && memClockMhz > 0) {
        const busBytes = totalMb >= 49_152 ? 48 : totalMb >= 20_480 ? 32 : 24;
        bestMemBw = Number(((memClockMhz * 2 * busBytes) / 1000).toFixed(1));
      }
      if (Number.isFinite(pcieGen) && Number.isFinite(pcieWidth) && pcieGen > 0 && pcieWidth > 0) {
        const perLane = pcieGen >= 5 ? 3.938 : pcieGen === 4 ? 1.969 : 0.985;
        bestPcieBw = Number((perLane * pcieWidth).toFixed(1));
      }
    }
  }
  const MIB = 1024 * 1024;
  return {
    gpuName: bestName,
    totalVramBytes: Math.round(bestTotalMb * MIB),
    ...(bestUsedMb !== undefined ? { usedVramBytes: Math.round(bestUsedMb * MIB) } : {}),
    freeVramBytes: Math.round(bestFreeMb * MIB),
    ...(bestMemBw !== undefined ? { memoryBandwidthGbps: bestMemBw } : {}),
    ...(bestPcieBw !== undefined ? { pcieBandwidthGbps: bestPcieBw } : {}),
  };
}

/** Runs a quick non-blocking typed-array memory copy micro-benchmark (GB/s). */
export function benchmarkMemoryBandwidthGbps(sampleMb = 8): number {
  const bytes = Math.max(1, Math.min(32, Math.trunc(sampleMb))) * 1024 * 1024;
  const src = new Uint8Array(bytes);
  const dst = new Uint8Array(bytes);
  src.fill(0x5a);
  const started = performance.now();
  const passes = 4;
  for (let i = 0; i < passes; i += 1) {
    dst.set(src);
  }
  const elapsedSec = Math.max(0.0005, (performance.now() - started) / 1000);
  const gbps = (bytes * passes * 2) / 1e9 / elapsedSec;
  return Number(Math.max(1, gbps).toFixed(1));
}

/** Probes local GPU/VRAM/bandwidth/RAM/CPU capabilities with graceful AMD/Intel sysfs, Apple Silicon, and CPU-only fallbacks. */
export async function probeLocalHardware(options?: {
  platform?: NodeJS.Platform;
  activeGameOrRender?: boolean;
  nvidiaSmiCommand?: string;
  drmRoot?: string;
  measureBandwidth?: boolean;
  probeVulkanFa?: boolean;
  vulkanRunner?: (program: string, args: readonly string[]) => Promise<string>;
}): Promise<HardwareProfile> {
  const platform = options?.platform ?? process.platform;
  if (platform === "darwin") {
    try {
      const [{ stdout: memOut }, { stdout: vmOut }, { stdout: brandOut }] = await Promise.all([
        execFileAsync("sysctl", ["-n", "hw.memsize"], { timeout: 3_000, encoding: "utf8" }),
        execFileAsync("vm_stat", [], { timeout: 3_000, encoding: "utf8" }),
        execFileAsync("sysctl", ["-n", "machdep.cpu.brand_string"], { timeout: 3_000, encoding: "utf8" }),
      ]);
      const mac = parseMacOsSysctlMemory(memOut, vmOut, brandOut);
      return {
        gpuName: mac.chipName,
        gpuVendor: "apple",
        vramSource: "metal",
        computeBackend: "metal",
        totalVramBytes: mac.totalBytes,
        freeVramBytes: mac.freeBytes,
        systemRamBytes: mac.totalSystemBytes || totalmem(),
        cpuThreads: Math.max(1, cpus().length),
        activeGameOrRender: options?.activeGameOrRender ?? false,
        unifiedMemory: mac.unifiedMemory,
        platform: "darwin",
        memoryBandwidthGbps: mac.estimatedBandwidthGbps,
      };
    } catch {
      // Fall through to generic probe on minimal sandboxes.
    }
  }

  // On Windows by its full path only; none there means no NVIDIA reading (see
  // `nvidiaSmiProgram`).
  const smi = options?.nvidiaSmiCommand ?? nvidiaSmiProgram();
  const noCard: ReturnType<typeof parseNvidiaSmiProfile> = {
    gpuName: null,
    totalVramBytes: 0,
    freeVramBytes: 0,
  };
  const queryWithBw =
    smi === null
      ? null
      : await execFileAsync(
          smi,
          [
            "--query-gpu=name,memory.total,memory.used,memory.free,clocks.max.memory,pcie.link.gen.max,pcie.link.width.max",
            "--format=csv,noheader,nounits",
          ],
          { timeout: 4_000, encoding: "utf8" },
        )
          .then((res) => parseNvidiaSmiProfileWithUsed(res.stdout))
          .catch(() => null);

  let gpu: ReturnType<typeof parseNvidiaSmiProfileWithUsed> =
    queryWithBw ??
    (smi === null
      ? noCard
      : await execFileAsync(
          smi,
          ["--query-gpu=name,memory.total,memory.used,memory.free", "--format=csv,noheader,nounits"],
          { timeout: 4_000, encoding: "utf8" },
        )
          .then((res) => parseNvidiaSmiProfileWithUsed(res.stdout))
          .catch(() =>
            execFileAsync(
              smi,
              ["--query-gpu=name,memory.total,memory.free", "--format=csv,noheader,nounits"],
              { timeout: 4_000, encoding: "utf8" },
            )
              .then((res) => parseNvidiaSmiProfile(res.stdout))
              .catch((): ReturnType<typeof parseNvidiaSmiProfile> => noCard),
          ));

  let gpuVendor: GpuVendor = gpu.totalVramBytes > 0 ? "nvidia" : "unknown";
  let vramSource: HardwareProfile["vramSource"] = gpu.totalVramBytes > 0 ? "nvml" : "unknown";

  // Linux AMD Radeon / Intel Arc parity: read DRM sysfs VRAM when nvidia-smi is absent
  // or when a larger AMD/Intel discrete GPU is present under `/sys/class/drm/card*/device/`.
  if (platform === "linux") {
    const drmCard = await readLinuxDrmVram({ drmRoot: options?.drmRoot });
    if (drmCard && drmCard.totalVramBytes > gpu.totalVramBytes) {
      gpu = {
        gpuName: drmCard.gpuName,
        totalVramBytes: drmCard.totalVramBytes,
        usedVramBytes: drmCard.usedVramBytes,
        freeVramBytes: drmCard.freeVramBytes,
        ...(drmCard.pcieBandwidthGbps !== undefined
          ? { pcieBandwidthGbps: drmCard.pcieBandwidthGbps }
          : {}),
      };
      gpuVendor = drmCard.vendor;
      vramSource = "sysfs";
    }
  }

  const measuredBw =
    gpu.memoryBandwidthGbps ??
    (options?.measureBandwidth === false ? undefined : benchmarkMemoryBandwidthGbps(4));

  let vulkanFlashAttentionSupported: boolean | undefined;
  if (options?.probeVulkanFa === true && (gpuVendor === "amd" || gpuVendor === "intel")) {
    const vk = await probeVulkanFlashAttention({ runner: options.vulkanRunner });
    vulkanFlashAttentionSupported = vk.flashAttentionSupported;
  }

  const baseProfile: HardwareProfile = {
    ...gpu,
    gpuVendor,
    vramSource,
    platform,
    ...(measuredBw !== undefined ? { memoryBandwidthGbps: measuredBw } : {}),
    ...(vulkanFlashAttentionSupported !== undefined
      ? { vulkanFlashAttentionSupported }
      : {}),
    systemRamBytes: totalmem(),
    cpuThreads: Math.max(1, cpus().length),
    activeGameOrRender: options?.activeGameOrRender ?? false,
  };
  const backendSel = selectComputeBackend(baseProfile);
  return {
    ...baseProfile,
    computeBackend: backendSel.selectedBackend,
  };
}

/** Runs first-launch hardware & bandwidth benchmarking, caching results atomically under `cacheFile`. */
export async function benchmarkFirstLaunchHardware(
  cacheFile: string,
  options?: {
    preferred?: "auto" | BrainModel["id"];
    force?: boolean;
    activeGameOrRender?: boolean;
    probe?: () => Promise<HardwareProfile>;
  },
): Promise<{
  profile: HardwareProfile;
  recommendation: TierRecommendation;
  fromCache: boolean;
}> {
  if (!options?.force) {
    try {
      const raw = JSON.parse(await readFile(cacheFile, "utf8")) as {
        version?: number;
        profile?: HardwareProfile;
      };
      if (
        raw.version === 1 &&
        raw.profile &&
        typeof raw.profile.totalVramBytes === "number" &&
        typeof raw.profile.systemRamBytes === "number"
      ) {
        const profile = {
          ...raw.profile,
          activeGameOrRender: options?.activeGameOrRender ?? raw.profile.activeGameOrRender,
        };
        return {
          profile,
          recommendation: recommendHardwareTier(profile, options?.preferred ?? "auto"),
          fromCache: true,
        };
      }
    } catch {
      // Cache absent or corrupted — run a fresh benchmark below.
    }
  }

  const profile = options?.probe
    ? await options.probe()
    : await probeLocalHardware({ activeGameOrRender: options?.activeGameOrRender });
  const recommendation = recommendHardwareTier(profile, options?.preferred ?? "auto");

  await mkdir(dirname(cacheFile), { recursive: true, mode: 0o700 });
  await writeFileDurably(
    cacheFile,
    JSON.stringify({ version: 1, benchmarkedAt: new Date().toISOString(), profile }, null, 2),
  );

  return { profile, recommendation, fromCache: false };
}

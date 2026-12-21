import { totalmem } from "node:os";
import type { HardwareProfile } from "./hardwareTuner.ts";
import type { BrainModel, DedicatedVisionModel } from "./models.ts";
import {
  SentinelPlane,
  Tier1SentinelPlane,
  type SentinelBackendKind,
  type SentinelPlaneSnapshot,
  type SentinelWorkloadSpec,
  type Tier1SentinelStatusSnapshot,
} from "./sentinelPlane.ts";
import {
  ThermalVramPolicyEvaluator,
  type ThermalVramPolicyDirective,
  type ThermalVramPolicyThresholds,
  type ThermalVramSnapshot,
  type ThermalVramState,
} from "./thermalVramArbiter.ts";

export {
  SentinelPlane,
  Tier1SentinelPlane,
  type SentinelBackendKind,
  type SentinelPlaneSnapshot,
  type SentinelWorkloadSpec,
  type Tier1SentinelStatusSnapshot,
};

/**
 * Unified GPU VRAM + CPU System RAM Resource Governor & Shared ONNX Pool.
 *
 * Arbitrates both GPU VRAM and host CPU RAM (`<= 8 GiB` RSS cap on 16 GB hosts) across:
 * - Main local LLM (`llm`)
 * - Local `llama-server` / Florence-2 vision sidecar (`vision`)
 * - 3D WebGL / Babylon.js desktop avatar stage (`stage`, with `onStageYield` 2D/0-FPS fallback)
 * - Semantic recall embedder (`embedder`)
 * - Voice / STT / TTS / VAD ONNX runtime sessions (`voice` / `onnx`)
 *
 * Primary consumer desktop target is **16 GB VRAM** (`9B Q4_K_M` 6.0 GiB + OS/Stage 2.0 GiB +
 * `2B` Vision 2.3 GiB + optional GPU TTS headroom ~2.3 GiB = ~12.6 GiB), with clean profiles
 * for **8 GB**, **12 GB**, **24 GB**, **32 GB**, and **enterprise (48–192 GB+)**.
 */

export const GIB = 1024 ** 3;
export const MIB = 1024 ** 2;

/** Default idle eviction window for pooled ONNX runtime sessions (5 minutes = 300_000 ms). */
export const DEFAULT_ONNX_IDLE_EVICT_MS = 300_000;

/** Hard ONNX pool RAM ceiling on `<= 8 GB` host RAM machines (768 MiB). */
export const ONNX_POOL_RAM_BUDGET_8GB_HOST_BYTES = 768 * MIB;
/** Hard ONNX pool RAM ceiling on `<= 16 GB` host RAM machines (1,024 MiB). */
export const ONNX_POOL_RAM_BUDGET_16GB_HOST_BYTES = 1024 * MIB;
/** Hard ONNX pool RAM ceiling on `<= 32 GB` host RAM machines (2,048 MiB). */
export const ONNX_POOL_RAM_BUDGET_32GB_HOST_BYTES = 2048 * MIB;
/** Hard ONNX pool RAM ceiling on `> 32 GB` host RAM machines (4,096 MiB). */
export const ONNX_POOL_RAM_BUDGET_LARGE_HOST_BYTES = 4096 * MIB;

/**
 * Computes the hard total CPU RAM ceiling for `ResourceGovernor.onnxPool` scaled cleanly by host RAM:
 * - `<= 8 GiB` host RAM  -> `768 MiB`
 * - `<= 16 GiB` host RAM -> `1,024 MiB`
 * - `<= 32 GiB` host RAM -> `2,048 MiB`
 * - `> 32 GiB` host RAM  -> `4,096 MiB`
 */
export function computeOnnxPoolRamBudgetBytes(
  systemRamBytes: number = totalmem(),
  overrideBytes?: number,
): number {
  if (typeof overrideBytes === "number" && Number.isFinite(overrideBytes) && overrideBytes > 0) {
    return Math.max(128 * MIB, Math.round(overrideBytes));
  }
  const safeRam =
    Number.isFinite(systemRamBytes) && systemRamBytes > 0 ? systemRamBytes : 16 * GIB;
  if (safeRam <= 8 * GIB) return ONNX_POOL_RAM_BUDGET_8GB_HOST_BYTES;
  if (safeRam <= 16 * GIB) return ONNX_POOL_RAM_BUDGET_16GB_HOST_BYTES;
  if (safeRam <= 32 * GIB) return ONNX_POOL_RAM_BUDGET_32GB_HOST_BYTES;
  return ONNX_POOL_RAM_BUDGET_LARGE_HOST_BYTES;
}

/** Default periodic sweep interval when the idle eviction scheduler is running. */
export const DEFAULT_IDLE_SWEEP_INTERVAL_MS = 30_000;

/** Supported explicit GPU VRAM budget tiers. */
export type VramBudgetTierId = "8gb" | "12gb" | "16gb" | "24gb" | "32gb" | "enterprise";

/** Config setting value allowing automatic detection or explicit tier pinning. */
export type VramBudgetProfileSetting = "auto" | VramBudgetTierId;

/** Default per-invocation WebAssembly linear memory ceiling (`R-2`, 256 MiB). */
export const DEFAULT_WASM_MEMORY_CAP_BYTES = 256 * MIB;

/** Phase v7.5 hard ceiling on combined extra GPU VRAM for System-0 + System-1 reflex slots (1.65 GiB). */
export const REFLEX_MAX_EXTRA_VRAM_BYTES = Math.round(1.65 * GIB);
/** Phase v9.3 Track 1 hard ceiling on 3D Room Digital Twin (`Clio` + `SpatialLM-Qwen-0.5B`) GPU VRAM (`< 1.5 GB`). */
export const ROOM_TWIN_MAX_VRAM_BYTES = 1_500_000_000;
/** Phase v9.3 Track 1 hard ceiling on 3D Room Digital Twin host RAM (`< 2.0 GB`). */
export const ROOM_TWIN_MAX_RAM_BYTES = 2_000_000_000;
/** Default bounded cooperative Brain prefill deferral window during active reflex bursts (ms). */
export const REFLEX_DEFAULT_BRAIN_DEFERRAL_MS = 1_500;
export const REFLEX_MAX_BRAIN_DEFERRAL_MS = 5_000;

/** Managed resource slot categories arbitrated by `ResourceGovernor`. */
export type ResourceSlotKind =
  | "llm"
  | "vision"
  | "stage"
  | "embedder"
  | "voice"
  | "onnx"
  | "wasm"
  | "reflex"
  | "room_twin";

/** Stage GPU-yield mode requested when VRAM headroom gets tight. */
export type StageYieldMode = "none" | "0fps-pause" | "2d-fallback";

/** Execution provider used by a pooled ONNX runtime session. */
export type OnnxExecutionProvider = "cpu" | "cuda" | "dml" | "coreml" | "webgpu";

/** Per-tier GPU VRAM + CPU RAM budget profile. */
export interface VramTierBudgetProfile {
  tier: VramBudgetTierId;
  label: string;
  /** True for the 16 GB VRAM primary consumer desktop target. */
  primaryTarget: boolean;
  /** Nominal discrete GPU VRAM capacity in GiB represented by this tier. */
  nominalVramGb: number;
  /** Recommended built-in brain tier for `"auto"` selection on this GPU class. */
  recommendedBrainTier: BrainModel["id"];
  /** Recommended rolling catalog preset ID for this GPU class. */
  recommendedBrainPresetId: string;
  /** Expected VRAM footprint of the recommended LLM (weights + Q8_0 KV) in GiB. */
  llmBudgetGb: number;
  /** Expected OS compositor + Electron + Babylon.js 3D stage VRAM in GiB. */
  osAndStageNominalGb: number;
  /** Expected OS + Stage VRAM after invoking `onStageYield` (2D / 0-FPS fallback) in GiB. */
  osAndStageYieldedGb: number;
  /** Recommended dedicated vision sidecar model for this VRAM tier. */
  visionModelId: DedicatedVisionModel["id"];
  /** Expected VRAM footprint of the recommended vision sidecar in GiB. */
  visionBudgetGb: number;
  /**
   * Minimum free GPU VRAM (GiB) required before launching the vision sidecar on GPU (`-ngl 99`);
   * below this threshold the governor forces CPU offload (`-ngl 0`).
   */
  visionMinFreeGpuVramGb: number;
  /** Whether optional GPU TTS (e.g. Qwen3-TTS) may allocate GPU VRAM on this tier. */
  allowGpuTts: boolean;
  /** Reserved GPU headroom for optional GPU TTS when enabled (0 when TTS is CPU-only). */
  gpuTtsHeadroomGb: number;
  /** Estimated combined steady-state peak VRAM across active GPU slots in GiB. */
  estimatedPeakVramGb: number;
  /** Recommended default context window in tokens for this tier. */
  recommendedContextSize: number;
  /** Whether Q8_0 KV cache quantization should be enabled by default on this tier. */
  recommendedLeanKv: boolean;
  /** Whether a tiny speculative draft model may co-reside in spare VRAM. */
  allowSpeculativeDraft: boolean;
  /** Human-readable summary of how the VRAM budget is partitioned. */
  summary: string;
}

/**
 * Canonical GPU VRAM tier budgets.
 * - 8 GB:  `4B Q4_K_M` (3.8 GiB) + OS/Stage (1.8 -> 1.0 GiB yielded) + `0.8B` Vision GPU only if
 *          `freeVram >= 1.8 GiB` else `-ngl 0`; TTS strictly CPU-only.
 * - 12 GB: `9B Q4_K_M` (6.0 GiB) + OS/Stage (2.0 GiB) + `2B` Vision (2.3 GiB); TTS CPU-only.
 * - 16 GB (PRIMARY TARGET): `9B Q4_K_M` (6.0 GiB) + OS/Stage (2.0 GiB) + `2B` Vision (2.3 GiB) +
 *          optional GPU TTS headroom (~2.3 GiB) = ~12.6 GiB.
 * - 24 GB: `27B Q4_K_M` (~18.0 GiB w/ hybrid Q8_0 KV) + OS/Stage (2.0 GiB) + `2B` Vision (2.3 GiB).
 * - 32 GB: `27B Q4_K_M` or `35B-A3B` MoE (~22.5 GiB) + OS/Stage (2.0 GiB) + `2B` Vision (2.3 GiB) +
 *          optional GPU TTS headroom (~2.3 GiB).
 * - Enterprise (48–192 GB+): `122B-A10B` MoE / BYO HuggingFace GGUF + full Vision & GPU TTS.
 */
export const VRAM_TIER_PROFILES: Readonly<Record<VramBudgetTierId, VramTierBudgetProfile>> = {
  "8gb": {
    tier: "8gb",
    label: "8 GB VRAM (Compact — 4B Q4_K_M + CPU TTS)",
    primaryTarget: false,
    nominalVramGb: 8,
    recommendedBrainTier: "small",
    recommendedBrainPresetId: "qwen3.5-4b",
    llmBudgetGb: 3.8,
    osAndStageNominalGb: 1.8,
    osAndStageYieldedGb: 1.0,
    visionModelId: "qwen3.5-0.8b-vl",
    visionBudgetGb: 1.5,
    visionMinFreeGpuVramGb: 1.8,
    allowGpuTts: false,
    gpuTtsHeadroomGb: 0,
    estimatedPeakVramGb: 6.3,
    recommendedContextSize: 8_192,
    recommendedLeanKv: true,
    allowSpeculativeDraft: false,
    summary:
      "4B Q4_K_M (3.8 GiB) + OS/Stage (1.5–2.0 GiB, yields to ~1.0 GiB) + 0.8B Vision on GPU only if free VRAM >= 1.8 GiB else CPU (-ngl 0); TTS CPU-only.",
  },
  "12gb": {
    tier: "12gb",
    label: "12 GB VRAM (Balanced — 9B Q4_K_M + 2B Vision + CPU TTS)",
    primaryTarget: false,
    nominalVramGb: 12,
    recommendedBrainTier: "standard",
    recommendedBrainPresetId: "qwen3.5-9b",
    llmBudgetGb: 6.0,
    osAndStageNominalGb: 2.0,
    osAndStageYieldedGb: 1.0,
    visionModelId: "qwen3.5-2b-vl",
    visionBudgetGb: 2.3,
    visionMinFreeGpuVramGb: 2.5,
    allowGpuTts: false,
    gpuTtsHeadroomGb: 0,
    estimatedPeakVramGb: 10.3,
    recommendedContextSize: 16_384,
    recommendedLeanKv: true,
    allowSpeculativeDraft: false,
    summary:
      "9B Q4_K_M (6.0 GiB) + OS/Stage (2.0 GiB) + 2B Vision (2.3 GiB) = ~10.3 GiB; TTS CPU-only.",
  },
  "16gb": {
    tier: "16gb",
    label: "16 GB VRAM (Primary Target — 9B Q4_K_M + 2B Vision + GPU TTS Headroom)",
    primaryTarget: true,
    nominalVramGb: 16,
    recommendedBrainTier: "standard",
    recommendedBrainPresetId: "qwen3.5-9b",
    llmBudgetGb: 6.0,
    osAndStageNominalGb: 2.0,
    osAndStageYieldedGb: 1.0,
    visionModelId: "qwen3.5-2b-vl",
    visionBudgetGb: 2.3,
    visionMinFreeGpuVramGb: 2.3,
    allowGpuTts: true,
    gpuTtsHeadroomGb: 2.3,
    estimatedPeakVramGb: 12.6,
    recommendedContextSize: 16_384,
    recommendedLeanKv: true,
    allowSpeculativeDraft: true,
    summary:
      "Primary 16 GB target: 9B Q4_K_M (6.0 GiB) + OS/Stage (2.0 GiB) + 2B Vision (2.3 GiB) + optional GPU TTS headroom (2.3 GiB) = ~12.6 GiB.",
  },
  "24gb": {
    tier: "24gb",
    label: "24 GB VRAM (High — 27B Q4_K_M + 2B Vision)",
    primaryTarget: false,
    nominalVramGb: 24,
    recommendedBrainTier: "large",
    recommendedBrainPresetId: "qwen3.8-27b",
    llmBudgetGb: 18.0,
    osAndStageNominalGb: 2.0,
    osAndStageYieldedGb: 1.0,
    visionModelId: "qwen3.5-2b-vl",
    visionBudgetGb: 2.3,
    visionMinFreeGpuVramGb: 2.3,
    allowGpuTts: true,
    gpuTtsHeadroomGb: 1.5,
    estimatedPeakVramGb: 22.3,
    recommendedContextSize: 32_768,
    recommendedLeanKv: true,
    allowSpeculativeDraft: true,
    summary:
      "27B Q4_K_M (~18.0 GiB with hybrid Q8_0 KV) + OS/Stage (2.0 GiB) + 2B Vision (2.3 GiB) = ~22.3 GiB; stage yields when GPU TTS & Vision coincide.",
  },
  "32gb": {
    tier: "32gb",
    label: "32 GB VRAM (Workstation — 27B / 35B-A3B MoE + 2B Vision + GPU TTS)",
    primaryTarget: false,
    nominalVramGb: 32,
    recommendedBrainTier: "large",
    recommendedBrainPresetId: "qwen3.5-35b-a3b-moe",
    llmBudgetGb: 22.5,
    osAndStageNominalGb: 2.0,
    osAndStageYieldedGb: 1.0,
    visionModelId: "qwen3.5-2b-vl",
    visionBudgetGb: 2.3,
    visionMinFreeGpuVramGb: 2.3,
    allowGpuTts: true,
    gpuTtsHeadroomGb: 2.3,
    estimatedPeakVramGb: 29.1,
    recommendedContextSize: 32_768,
    recommendedLeanKv: true,
    allowSpeculativeDraft: true,
    summary:
      "35B-A3B MoE / 27B Q4_K_M (~22.5 GiB) + OS/Stage (2.0 GiB) + 2B Vision (2.3 GiB) + GPU TTS (2.3 GiB) = ~29.1 GiB.",
  },
  enterprise: {
    tier: "enterprise",
    label: "48–192 GB+ VRAM (Enterprise — 122B MoE / BYO HuggingFace GGUF)",
    primaryTarget: false,
    nominalVramGb: 64,
    recommendedBrainTier: "xl",
    recommendedBrainPresetId: "qwen3.5-122b-a10b-moe",
    llmBudgetGb: 48.0,
    osAndStageNominalGb: 2.5,
    osAndStageYieldedGb: 1.2,
    visionModelId: "qwen3.5-2b-vl",
    visionBudgetGb: 2.3,
    visionMinFreeGpuVramGb: 2.3,
    allowGpuTts: true,
    gpuTtsHeadroomGb: 2.5,
    estimatedPeakVramGb: 55.3,
    recommendedContextSize: 32_768,
    recommendedLeanKv: false,
    allowSpeculativeDraft: true,
    summary:
      "Enterprise 48–192 GB+ VRAM: 122B-A10B MoE or custom BYO HuggingFace GGUF + 2B Vision + GPU TTS with full headroom.",
  },
};

/**
 * Tier policy evaluation for opt-in `Qwen3-Omni-30B-A3B-Thinker` (`P6-1` / `VO-8b`).
 * - `<= 16 GB` VRAM: strictly refused locally (recommend `Gemma 4 E4B` swap-in or BYO pinned-mTLS LAN `vLLM-Omni`).
 * - `24 GB` VRAM: requires `>= 32 GB` host RAM + `--n-cpu-moe 6..8` + 0-VRAM CPU TTS (`~21.5 GiB` peak VRAM, Talker disabled).
 * - `32 GB` VRAM: full GPU (`--n-cpu-moe 0`) + optional `Qwen3-TTS-0.6B` decoupled TTS (`~25.7–26.7 GiB` peak VRAM, Talker strictly disabled on `<= 32 GB`).
 */
export interface Qwen3OmniThinkerTierPolicy {
  allowed: boolean;
  tier: VramBudgetTierId;
  mode: "refused" | "moe-cpu-spill" | "full-gpu" | "full-gpu-enterprise";
  code: "ALLOWED" | "INSUFFICIENT_VRAM" | "INSUFFICIENT_HOST_RAM";
  recommendedNCpuMoe: number;
  minNCpuMoe: number;
  maxNCpuMoe: number;
  minRequiredHostRamGb: number;
  talkerAllowed: false;
  ttsPolicy: "refused" | "cpu-only-0-vram" | "optional-qwen3-tts-0.6b-decoupled";
  estimatedPeakVramGb: number;
  recommendedAlternatives: readonly ("gemma-4-e4b-omni" | "vllm-omni")[];
  reason: string;
}

export function evaluateQwen3OmniThinkerTierPolicy(input: {
  totalVramBytes: number;
  systemRamBytes?: number;
  vramOverride?: VramBudgetProfileSetting;
  wantGpuTts?: boolean;
}): Qwen3OmniThinkerTierPolicy {
  const tier = resolveVramBudgetTierId(input.totalVramBytes, input.vramOverride ?? "auto");
  const safeRamBytes =
    typeof input.systemRamBytes === "number" &&
    Number.isFinite(input.systemRamBytes) &&
    input.systemRamBytes > 0
      ? input.systemRamBytes
      : totalmem();
  const hostRamGb = Number((safeRamBytes / GIB).toFixed(2));

  if (tier === "8gb" || tier === "12gb" || tier === "16gb") {
    return {
      allowed: false,
      tier,
      mode: "refused",
      code: "INSUFFICIENT_VRAM",
      recommendedNCpuMoe: 0,
      minNCpuMoe: 0,
      maxNCpuMoe: 0,
      minRequiredHostRamGb: 32,
      talkerAllowed: false,
      ttsPolicy: "refused",
      estimatedPeakVramGb: 0,
      recommendedAlternatives: ["gemma-4-e4b-omni", "vllm-omni"],
      reason: `Refused local Qwen3-Omni-30B-A3B-Thinker on ${tier} VRAM tier (<= 16 GB VRAM); use Apache-2.0 Gemma 4 E4B single-process swap-in or BYO Enterprise pinned-mTLS LAN vLLM-Omni instead.`,
    };
  }

  if (tier === "24gb") {
    // Allow minor firmware-reserved rounding (31.0 GiB on a 32 GB host) while blocking 16 GB & 24 GB hosts.
    if (hostRamGb < 31.0) {
      return {
        allowed: false,
        tier,
        mode: "refused",
        code: "INSUFFICIENT_HOST_RAM",
        recommendedNCpuMoe: 7,
        minNCpuMoe: 6,
        maxNCpuMoe: 8,
        minRequiredHostRamGb: 32,
        talkerAllowed: false,
        ttsPolicy: "cpu-only-0-vram",
        estimatedPeakVramGb: 21.5,
        recommendedAlternatives: ["gemma-4-e4b-omni", "vllm-omni"],
        reason: `Refused Qwen3-Omni-30B-A3B-Thinker on 24 GB VRAM with ${hostRamGb.toFixed(1)} GiB host RAM: requires >= 32 GB host RAM for safe --n-cpu-moe 6..8 MoE expert spill without swap thrashing.`,
      };
    }
    return {
      allowed: true,
      tier,
      mode: "moe-cpu-spill",
      code: "ALLOWED",
      recommendedNCpuMoe: 7,
      minNCpuMoe: 6,
      maxNCpuMoe: 8,
      minRequiredHostRamGb: 32,
      talkerAllowed: false,
      ttsPolicy: "cpu-only-0-vram",
      estimatedPeakVramGb: 21.5,
      recommendedAlternatives: ["gemma-4-e4b-omni", "vllm-omni"],
      reason:
        "24 GB VRAM + >= 32 GB host RAM: Qwen3-Omni-30B-A3B-Thinker approved with --n-cpu-moe 6..8 and 0-VRAM CPU TTS (~21.5 GiB peak VRAM; Talker strictly disabled).",
    };
  }

  if (tier === "32gb") {
    const peakGb = input.wantGpuTts ? 26.7 : 25.7;
    return {
      allowed: true,
      tier,
      mode: "full-gpu",
      code: "ALLOWED",
      recommendedNCpuMoe: 0,
      minNCpuMoe: 0,
      maxNCpuMoe: 0,
      minRequiredHostRamGb: 16,
      talkerAllowed: false,
      ttsPolicy: "optional-qwen3-tts-0.6b-decoupled",
      estimatedPeakVramGb: peakGb,
      recommendedAlternatives: ["vllm-omni"],
      reason: `32 GB VRAM: Qwen3-Omni-30B-A3B-Thinker approved full-GPU (--n-cpu-moe 0) with decoupled TTS (${input.wantGpuTts ? "optional Qwen3-TTS-0.6B GPU" : "CPU TTS"}, ~${peakGb.toFixed(1)} GiB peak VRAM; Talker strictly disabled on <= 32 GB).`,
    };
  }

  const enterprisePeakGb = input.wantGpuTts ? 26.7 : 25.7;
  return {
    allowed: true,
    tier,
    mode: "full-gpu-enterprise",
    code: "ALLOWED",
    recommendedNCpuMoe: 0,
    minNCpuMoe: 0,
    maxNCpuMoe: 0,
    minRequiredHostRamGb: 16,
    talkerAllowed: false,
    ttsPolicy: "optional-qwen3-tts-0.6b-decoupled",
    estimatedPeakVramGb: enterprisePeakGb,
    recommendedAlternatives: ["vllm-omni"],
    reason:
      "Enterprise (>= 48 GB VRAM): Qwen3-Omni-30B-A3B-Thinker approved full-GPU (--n-cpu-moe 0) with decoupled TTS locally; use BYO pinned-mTLS LAN vLLM-Omni for optional >= 48 GB remote Talker audio-out.",
  };
}

/**
 * Resolves the active `VramBudgetTierId` from total GPU VRAM bytes and an optional explicit
 * user override (`config.hardware.vramBudgetProfile`).
 */
export function resolveVramBudgetTierId(
  totalVramBytes: number | null | undefined,
  override: VramBudgetProfileSetting = "auto",
): VramBudgetTierId {
  if (override !== "auto" && override in VRAM_TIER_PROFILES) {
    return override;
  }
  const vramGb = (totalVramBytes ?? 0) / GIB;
  if (vramGb >= 48) return "enterprise";
  if (vramGb >= 30) return "32gb";
  if (vramGb >= 22) return "24gb";
  if (vramGb >= 14) return "16gb";
  if (vramGb >= 10) return "12gb";
  return "8gb";
}

/**
 * Computes the host CPU System RAM RSS cap in bytes.
 * Enforces `<= 8 GiB` RSS cap on 16 GB hosts (and `<= 50%` of RAM on smaller hosts) so Astra
 * never triggers OS swap thrashing alongside a browser or IDE, while scaling cleanly on
 * 32–256 GB workstations/enterprise hosts.
 */
export function computeCpuRamCapBytes(systemRamBytes: number, overrideMb = 0): number {
  const safeSystemRam =
    Number.isFinite(systemRamBytes) && systemRamBytes > 0 ? systemRamBytes : 16 * GIB;
  if (Number.isFinite(overrideMb) && overrideMb > 0) {
    const requested = Math.trunc(overrideMb) * MIB;
    const hardMax = Math.round(safeSystemRam * 0.85);
    return Math.max(1024 * MIB, Math.min(requested, hardMax));
  }
  if (safeSystemRam <= 16 * GIB) {
    return Math.min(8 * GIB, Math.round(safeSystemRam * 0.5));
  }
  if (safeSystemRam <= 32 * GIB) {
    return Math.min(16 * GIB, Math.round(safeSystemRam * 0.5));
  }
  return Math.round(safeSystemRam * 0.55);
}

// --- Shared ONNX Runtime Pool & Idle Eviction Scheduler ------------------

/** Logical owner subsystem categories tracked in `ResourceGovernor.onnxPool`. */
export type OnnxPoolOwnerKind =
  | "embedder"
  | "sight"
  | "ocr"
  | "transcriber"
  | "liveSubtitles"
  | "voice"
  | "listener"
  | "other";

export interface OnnxPoolSessionEntry {
  /** Stable slot identifier (e.g. `"embedder"`, `"sight:florence2"`, `"ocr:ppocrv4"`, `"transcriber:whisper"`, `"liveSubtitles:vad"`, `"voice:kokoro"`, `"listener:moonshine"`). */
  id: string;
  /** Human-readable label for diagnostics and Settings telemetry. */
  label: string;
  /** Execution provider hosting this session. */
  executionProvider: OnnxExecutionProvider;
  /** Estimated host CPU RAM footprint in bytes. */
  estimatedRamBytes: number;
  /** Estimated GPU VRAM footprint in bytes (0 for CPU-only sessions). */
  estimatedVramBytes?: number;
  /** Custom idle eviction timeout in ms (defaults to pool default, 300_000 ms). */
  idleEvictMs?: number;
  /** Lower priority sessions are evicted first when tie-breaking LRU pressure eviction (default 10). */
  priority?: number;
  /** Optional owner subsystem tag for diagnostics and cross-module registration parity. */
  owner?: OnnxPoolOwnerKind;
  /** Disposes the underlying ONNX Runtime session / transformers.js pipeline. */
  dispose: () => Promise<void> | void;
}

/**
 * Canonical registration contract exported for every ONNX-backed subsystem (`embedder`, `sight`,
 * `ocr`, `transcriber`, `liveSubtitles`, and voice modules `OnnxVoice` & `Listener`):
 *
 * 1. Call `await governor.onnxPool.prepareAllocation(reg)` BEFORE allocating a new ONNX session
 *    so LRU / idle pressure eviction reclaims RAM first and peak RSS never spikes over cap.
 * 2. Call `governor.onnxPool.register(reg)` once the session is instantiated (or use
 *    `await governor.onnxPool.registerWithBudget(reg)` when registering an existing session).
 * 3. Guard inference with `acquire(id)` / `release(id)` (or `withLease(id, fn)`).
 * 4. Call `governor.onnxPool.unregister(id)` inside `rest()` / `dispose()`.
 */
export interface OnnxPoolRegistration extends OnnxPoolSessionEntry {
  owner: OnnxPoolOwnerKind;
}

export interface OnnxPoolBudgetDecision {
  granted: boolean;
  evictedIds: string[];
  freedBytes: number;
  projectedRamBytes: number;
  maxRamBytes: number;
  reason: string;
}

export interface OnnxPoolSessionSnapshot {
  id: string;
  label: string;
  owner?: OnnxPoolOwnerKind;
  executionProvider: OnnxExecutionProvider;
  estimatedRamBytes: number;
  estimatedVramBytes: number;
  idleEvictMs: number;
  priority: number;
  activeUsers: number;
  registeredAt: number;
  lastUsedAt: number;
}

interface InternalOnnxSession {
  id: string;
  label: string;
  owner: OnnxPoolOwnerKind;
  executionProvider: OnnxExecutionProvider;
  estimatedRamBytes: number;
  estimatedVramBytes: number;
  idleEvictMs: number;
  priority: number;
  activeUsers: number;
  registeredAt: number;
  lastUsedAt: number;
  dispose: () => Promise<void> | void;
  evicting: boolean;
}

export interface OnnxRuntimePoolOptions {
  /** Default idle timeout before calling `dispose()` on an unused session (default 300_000 ms). */
  defaultIdleEvictMs?: number;
  /** Sweep interval when the background timer is started (default 30s). */
  sweepIntervalMs?: number;
  /**
   * Hard total CPU RAM budget in bytes (static number or live getter).
   * Defaults to `computeOnnxPoolRamBudgetBytes(totalmem())`: `768 MiB` on `<= 8 GB` hosts,
   * `1,024 MiB` on `<= 16 GB` hosts, `2,048 MiB` on `<= 32 GB`, `4,096 MiB` above.
   */
  maxRamBytes?: number | (() => number);
  /** Injectable clock for deterministic testing (default `Date.now`). */
  now?: () => number;
  /** Optional listener notified whenever a session is evicted or disposed. */
  onEvict?: (event: { id: string; reason: "idle" | "ram-pressure" | "vram-pressure" | "dispose" }) => void;
}

/**
 * Shared ONNX runtime session pool tracker + hard RAM cap + LRU idle eviction scheduler
 * (`idleEvictMs = 300_000`). Prevents `LocalEmbedder`, `Sight` (Florence-2), `FastOcr`,
 * `ClipTranscriber`, `LiveSubtitles` (Silero VAD), `OnnxVoice`, and `Listener` from accumulating
 * unbounded RSS on 8–16 GB consumer hosts.
 */
export class OnnxRuntimePool {
  private readonly sessions = new Map<string, InternalOnnxSession>();
  private readonly defaultIdleEvictMs: number;
  private readonly sweepIntervalMs: number;
  private maxRamBytesSource?: number | (() => number);
  private readonly now: () => number;
  private readonly onEvict?: OnnxRuntimePoolOptions["onEvict"];
  private sweepTimer: NodeJS.Timeout | null = null;

  constructor(options: OnnxRuntimePoolOptions = {}) {
    this.defaultIdleEvictMs = Math.max(0, options.defaultIdleEvictMs ?? DEFAULT_ONNX_IDLE_EVICT_MS);
    this.sweepIntervalMs = Math.max(100, options.sweepIntervalMs ?? DEFAULT_IDLE_SWEEP_INTERVAL_MS);
    this.maxRamBytesSource = options.maxRamBytes;
    this.now = options.now ?? (() => Date.now());
    this.onEvict = options.onEvict;
  }

  /** Returns the active hard CPU RAM budget ceiling for all pooled ONNX sessions combined. */
  getMaxRamBytes(): number {
    const raw =
      typeof this.maxRamBytesSource === "function"
        ? this.maxRamBytesSource()
        : this.maxRamBytesSource;
    if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) {
      return Math.round(raw);
    }
    return computeOnnxPoolRamBudgetBytes(totalmem());
  }

  /** Updates the hard ONNX pool RAM cap dynamically (e.g. after hardware profile detection). */
  setMaxRamBytes(limit: number | (() => number) | undefined): void {
    this.maxRamBytesSource = limit;
  }

  /** Returns remaining CPU RAM headroom inside the hard ONNX pool ceiling. */
  remainingRamBytes(): number {
    return Math.max(0, this.getMaxRamBytes() - this.totalRamBytes());
  }

  /**
   * Enforces the hard ONNX pool RAM budget BEFORE allocating a new session:
   * 1. Evicts expired idle sessions (`now - lastUsedAt >= idleEvictMs`).
   * 2. If `totalRamBytes() - existing + request.estimatedRamBytes > maxRamBytes`, evicts idle
   *    (`activeUsers === 0`) sessions in strict LRU order (`lastUsedAt` ascending, tie-breaking by
   *    lowest priority) until the new session fits cleanly inside the RAM cap.
   */
  async prepareAllocation(
    request: Pick<OnnxPoolSessionEntry, "id" | "estimatedRamBytes"> & { label?: string },
  ): Promise<OnnxPoolBudgetDecision> {
    const maxRamBytes = this.getMaxRamBytes();
    const evictedIds: string[] = [];
    let freedBytes = 0;

    // 1. Reclaim any sessions past their idle window first.
    const idleReaped = await this.evictIdle(this.now());
    evictedIds.push(...idleReaped);

    const requestedBytes = Math.max(0, Math.round(request.estimatedRamBytes));
    const existingBytes = this.sessions.get(request.id)?.estimatedRamBytes ?? 0;
    const projectedBefore = Math.max(0, this.totalRamBytes() - existingBytes) + requestedBytes;
    const overflow = projectedBefore - maxRamBytes;

    // 2. Evict least-recently-used idle sessions until the new allocation fits inside the hard cap.
    if (overflow > 0) {
      const pressure = await this.evictForRamPressure(overflow, [request.id], "lru");
      evictedIds.push(...pressure.evictedIds);
      freedBytes += pressure.freedBytes;
    }

    const projectedAfter =
      Math.max(0, this.totalRamBytes() - (this.sessions.get(request.id)?.estimatedRamBytes ?? 0)) +
      requestedBytes;
    const granted = projectedAfter <= maxRamBytes;
    const label = request.label ?? request.id;

    return {
      granted,
      evictedIds,
      freedBytes,
      projectedRamBytes: projectedAfter,
      maxRamBytes,
      reason: granted
        ? `ONNX pool budget granted for "${label}" (${Math.round(projectedAfter / MIB)}/${Math.round(maxRamBytes / MIB)} MiB${evictedIds.length > 0 ? `, evicted: ${evictedIds.join(", ")}` : ""}).`
        : `ONNX pool RAM cap (${Math.round(maxRamBytes / MIB)} MiB) exceeded for "${label}" (projected ${Math.round(projectedAfter / MIB)} MiB; remaining sessions are actively in flight).`,
    };
  }

  /** Runs `prepareAllocation()` pressure eviction first, then registers the session entry. */
  async registerWithBudget(entry: OnnxPoolRegistration): Promise<OnnxPoolBudgetDecision> {
    const decision = await this.prepareAllocation(entry);
    this.register(entry);
    return decision;
  }

  /** Acquires an in-flight lease on `id` for the duration of `fn()`, always releasing in `finally`. */
  async withLease<T>(id: string, fn: () => Promise<T>): Promise<T> {
    const leased = this.acquire(id);
    try {
      return await fn();
    } finally {
      if (leased) this.release(id);
    }
  }

  /** Registers (or refreshes) an active ONNX session in the shared pool. */
  register(entry: OnnxPoolSessionEntry): void {
    const ts = this.now();
    const existing = this.sessions.get(entry.id);
    this.sessions.set(entry.id, {
      id: entry.id,
      label: entry.label,
      owner: entry.owner ?? existing?.owner ?? "other",
      executionProvider: entry.executionProvider,
      estimatedRamBytes: Math.max(0, Math.round(entry.estimatedRamBytes)),
      estimatedVramBytes: Math.max(0, Math.round(entry.estimatedVramBytes ?? 0)),
      idleEvictMs: Math.max(0, entry.idleEvictMs ?? this.defaultIdleEvictMs),
      priority: entry.priority ?? 10,
      activeUsers: existing?.activeUsers ?? 0,
      registeredAt: existing?.registeredAt ?? ts,
      lastUsedAt: ts,
      dispose: entry.dispose,
      evicting: false,
    });
  }

  /** Removes a session from tracking without calling `dispose()` (used when caller already disposed it). */
  unregister(id: string): boolean {
    return this.sessions.delete(id);
  }

  /** Marks a session as recently used so its idle eviction countdown resets. */
  touch(id: string): void {
    const entry = this.sessions.get(id);
    if (entry) entry.lastUsedAt = this.now();
  }

  /** Marks a session in-flight so eviction never disposes it mid-inference. */
  acquire(id: string): boolean {
    const entry = this.sessions.get(id);
    if (!entry || entry.evicting) return false;
    entry.activeUsers += 1;
    entry.lastUsedAt = this.now();
    return true;
  }

  /** Releases an in-flight lease on a session and updates `lastUsedAt`. */
  release(id: string): void {
    const entry = this.sessions.get(id);
    if (!entry) return;
    entry.activeUsers = Math.max(0, entry.activeUsers - 1);
    entry.lastUsedAt = this.now();
  }

  has(id: string): boolean {
    return this.sessions.has(id);
  }

  /** Lists snapshots of all currently tracked ONNX sessions. */
  list(): OnnxPoolSessionSnapshot[] {
    return [...this.sessions.values()].map((s) => ({
      id: s.id,
      label: s.label,
      owner: s.owner,
      executionProvider: s.executionProvider,
      estimatedRamBytes: s.estimatedRamBytes,
      estimatedVramBytes: s.estimatedVramBytes,
      idleEvictMs: s.idleEvictMs,
      priority: s.priority,
      activeUsers: s.activeUsers,
      registeredAt: s.registeredAt,
      lastUsedAt: s.lastUsedAt,
    }));
  }

  totalRamBytes(): number {
    let sum = 0;
    for (const s of this.sessions.values()) sum += s.estimatedRamBytes;
    return sum;
  }

  totalVramBytes(): number {
    let sum = 0;
    for (const s of this.sessions.values()) sum += s.estimatedVramBytes;
    return sum;
  }

  /** Starts the periodic `unref()`'d idle eviction sweep timer. */
  startIdleScheduler(sweepIntervalMs = this.sweepIntervalMs): void {
    this.stopIdleScheduler();
    const interval = Math.max(50, sweepIntervalMs);
    this.sweepTimer = setInterval(() => {
      void this.evictIdle();
    }, interval);
    this.sweepTimer.unref();
  }

  /** Stops the periodic idle eviction sweep timer. */
  stopIdleScheduler(): void {
    if (this.sweepTimer) {
      clearInterval(this.sweepTimer);
      this.sweepTimer = null;
    }
  }

  /** Disposes every idle session whose `now - lastUsedAt >= idleEvictMs` and `activeUsers === 0` (oldest LRU first). */
  async evictIdle(nowMs = this.now()): Promise<string[]> {
    const evicted: string[] = [];
    const candidates = [...this.sessions.values()]
      .filter(
        (s) =>
          !s.evicting &&
          s.activeUsers === 0 &&
          s.idleEvictMs > 0 &&
          nowMs - s.lastUsedAt >= s.idleEvictMs,
      )
      .sort((a, b) => a.lastUsedAt - b.lastUsedAt || a.priority - b.priority);
    for (const entry of candidates) {
      if (await this.evictEntry(entry, "idle")) {
        evicted.push(entry.id);
      }
    }
    return evicted;
  }

  /**
   * Evicts idle (`activeUsers === 0`) sessions until `bytesToFree` of CPU RAM is reclaimed.
   * Supports `"priority"` (lowest priority then oldest LRU, default) or `"lru"` (oldest LRU then lowest priority).
   */
  async evictForRamPressure(
    bytesToFree: number,
    excludeIds: readonly string[] = [],
    strategy: "priority" | "lru" = "priority",
  ): Promise<{ evictedIds: string[]; freedBytes: number }> {
    const exclude = new Set(excludeIds);
    const candidates = [...this.sessions.values()]
      .filter(
        (s) => !s.evicting && s.activeUsers === 0 && !exclude.has(s.id) && s.estimatedRamBytes > 0,
      )
      .sort((a, b) =>
        strategy === "lru"
          ? a.lastUsedAt - b.lastUsedAt || a.priority - b.priority
          : a.priority - b.priority || a.lastUsedAt - b.lastUsedAt,
      );

    let freedBytes = 0;
    const evictedIds: string[] = [];
    for (const entry of candidates) {
      if (freedBytes >= bytesToFree) break;
      if (await this.evictEntry(entry, "ram-pressure")) {
        evictedIds.push(entry.id);
        freedBytes += entry.estimatedRamBytes;
      }
    }
    return { evictedIds, freedBytes };
  }

  /** Evicts lowest-priority / oldest idle GPU sessions until `bytesToFree` of VRAM is reclaimed. */
  async evictForVramPressure(
    bytesToFree: number,
    excludeIds: readonly string[] = [],
  ): Promise<{ evictedIds: string[]; freedBytes: number }> {
    const exclude = new Set(excludeIds);
    const candidates = [...this.sessions.values()]
      .filter(
        (s) => !s.evicting && s.activeUsers === 0 && !exclude.has(s.id) && s.estimatedVramBytes > 0,
      )
      .sort((a, b) => a.priority - b.priority || a.lastUsedAt - b.lastUsedAt);

    let freedBytes = 0;
    const evictedIds: string[] = [];
    for (const entry of candidates) {
      if (freedBytes >= bytesToFree) break;
      if (await this.evictEntry(entry, "vram-pressure")) {
        evictedIds.push(entry.id);
        freedBytes += entry.estimatedVramBytes;
      }
    }
    return { evictedIds, freedBytes };
  }

  /** Disposes all tracked ONNX sessions and stops the scheduler. */
  async dispose(): Promise<void> {
    this.stopIdleScheduler();
    const all = [...this.sessions.values()];
    for (const entry of all) {
      await this.evictEntry(entry, "dispose");
    }
  }

  private async evictEntry(
    entry: InternalOnnxSession,
    reason: "idle" | "ram-pressure" | "vram-pressure" | "dispose",
  ): Promise<boolean> {
    if (entry.evicting || this.sessions.get(entry.id) !== entry) return false;
    entry.evicting = true;
    this.sessions.delete(entry.id);
    try {
      await entry.dispose();
    } catch {
      // Best-effort disposal: session is already removed from pool accounting.
    }
    this.onEvict?.({ id: entry.id, reason });
    return true;
  }
}

// --- Unified ResourceGovernor --------------------------------------------

export interface StageYieldRequest {
  reason: string;
  mode: Exclude<StageYieldMode, "none">;
  targetVramSavedBytes: number;
}

export interface StageYieldResult {
  yielded: boolean;
  mode: StageYieldMode;
  freedVramBytes?: number;
}

export interface ResourceSlotRegistration {
  id: string;
  kind: ResourceSlotKind;
  label: string;
  vramBytes: number;
  ramBytes: number;
  /** Higher priority slots are protected over lower priority ones during eviction (default 50). */
  priority?: number;
  /** Whether the governor may invoke `onEvict` when memory pressure rises. */
  evictable?: boolean;
  /** Optional custom idle eviction timeout in ms (0 = never idle-evicted by governor). */
  idleEvictMs?: number;
  /** Optional callback to unload/dispose this slot under pressure, idle timeout, or anti-cheat lock. */
  onEvict?: (
    reason: "idle" | "vram-pressure" | "ram-pressure" | "anticheat-lock",
  ) => Promise<void> | void;
}

export interface ResourceSlotSnapshot {
  id: string;
  kind: ResourceSlotKind;
  label: string;
  vramBytes: number;
  ramBytes: number;
  priority: number;
  evictable: boolean;
  idleEvictMs: number;
  lastUsedAt: number;
}

export interface ResourceAllocationRequest {
  id: string;
  kind: ResourceSlotKind;
  label: string;
  vramBytes: number;
  ramBytes: number;
  priority?: number;
  evictable?: boolean;
  idleEvictMs?: number;
  /** Allow invoking `onStageYield` when GPU VRAM is tight. */
  allowStageYield?: boolean;
  /** Optional live free VRAM override (bytes) from driver/engine telemetry. */
  freeVramBytes?: number | null;
  onEvict?: (
    reason: "idle" | "vram-pressure" | "ram-pressure" | "anticheat-lock",
  ) => Promise<void> | void;
}

export interface ReflexSlotArbitrationRequest {
  /** Stable reflex slot id (defaults to `"reflex"`). */
  id?: string;
  /** Human-readable label (e.g. `"System-0 RF-DETR + System-1 Qwen3.5-0.8B DSL"`). */
  label?: string;
  /** Requested extra GPU VRAM bytes (capped strictly below `1.65 GiB`). */
  requestedVramBytes: number;
  /** Estimated host CPU RAM bytes. */
  estimatedRamBytes?: number;
  /** Live free GPU VRAM bytes if already probed, or null to probe via governor. */
  freeVramBytes?: number | null;
  /** True when `ANTICHEAT_HID_LOCKED` is set in SHM — forces immediate 0 MiB eviction & refusal. */
  antiCheatHidLocked?: boolean;
  /** True during active high-frequency S0/S1 burst so heavy Brain prefills cooperatively defer. */
  activeBurst?: boolean;
  /** Duration of cooperative Brain prefill deferral in ms (clamped to `<= 5,000 ms`). */
  deferBrainPrefillMs?: number;
  /** Optional disposal callback invoked immediately on anti-cheat lock or VRAM pressure. */
  onEvict?: (
    reason: "idle" | "vram-pressure" | "ram-pressure" | "anticheat-lock",
  ) => Promise<void> | void;
}

export interface ReflexSlotArbitrationDecision {
  readonly granted: boolean;
  readonly device: "gpu" | "cpu" | "denied";
  readonly tier: VramBudgetTierId;
  readonly allocatedVramBytes: number;
  readonly maxExtraVramBytes: number;
  readonly brainPrefillDeferred: boolean;
  readonly antiCheatHidLocked: boolean;
  readonly evictedSlots: readonly string[];
  readonly reason: string;
}

export interface ReflexResourceStatusSnapshot {
  readonly slotActive: boolean;
  readonly vramBytes: number;
  readonly maxExtraVramBytes: number;
  readonly brainPrefillDeferred: boolean;
  readonly antiCheatHidLocked: boolean;
  readonly lastAntiCheatEvictAtMs: number | null;
}

export interface ResourceAllocationDecision {
  granted: boolean;
  device: "gpu" | "cpu" | "denied";
  tier: VramBudgetTierId;
  stageYielded: boolean;
  stageYieldMode: StageYieldMode;
  evictedSlots: string[];
  projectedVramBytes: number;
  projectedRamBytes: number;
  cpuRamCapBytes: number;
  reason: string;
}

export interface VisionSpawnArbitrationRequest {
  modelPath: string;
  mmprojPath: string;
  source: "dedicated" | "brain";
  /** Estimated VRAM bytes for weights + mmproj + context headroom. */
  estimatedVramBytes: number;
  /** Estimated host RAM bytes if forced onto CPU (`-ngl 0`). */
  estimatedRamBytes?: number;
  /** Live free GPU VRAM bytes reported by engine/driver, or null if unknown. */
  freeVramBytes: number | null;
  localModelLoaded: boolean;
  gpuBusy: boolean;
}

export interface VisionSpawnArbitrationDecision {
  gpuLayers: "0" | "99";
  device: "gpu" | "cpu";
  tier: VramBudgetTierId;
  stageYielded: boolean;
  stageYieldMode: StageYieldMode;
  evictedSlots: string[];
  minRequiredGpuVramBytes: number;
  effectiveFreeVramBytes: number | null;
  reason: string;
}

export type CoWorkingFollowUpKind = "accessibility_read" | "cropped_ocr" | "full_vlm";

export interface CoWorkingVisionGateRequest {
  /** Follow-up escalation requested after a tiled visual change signal. */
  requestedKind: CoWorkingFollowUpKind;
  /** True only while an explicit foreground co-working session is active. */
  sessionActive: boolean;
  /** True when a protected / fullscreen game is active (hard-suspends surface capture & vision). */
  gameActive: boolean;
  /** True when Hands-Off or vault lock is active. */
  handsOffOrLocked?: boolean;
  /** True when the target window is private / excluded by ExclusionPolicy. */
  privateWindow?: boolean;
  /** True when the desktop is idle (forbids continuous idle inference). */
  idleDesktop?: boolean;
  /** Estimated host RAM bytes needed for cropped OCR when not already resident in `onnxPool`. */
  estimatedRamBytes?: number;
  /**
   * True only when the user explicitly asked for a heavier VLM look.
   * Automatic tiled-change escalations must NEVER invoke full-screen VLM inference.
   */
  explicitUserVlmRequest?: boolean;
}

export interface CoWorkingVisionGateDecision {
  allowed: boolean;
  effectiveKind: CoWorkingFollowUpKind | "none";
  device: "cpu" | "denied";
  requiresVramBytes: 0;
  thermalState: ThermalVramState;
  reason: string;
}

export interface ResourceGovernorProfileRecommendation {
  tier: VramBudgetTierId;
  source: "override" | "detected";
  profile: VramTierBudgetProfile;
  totalVramBytes: number;
  freeVramBytes: number;
  systemRamBytes: number;
  cpuRamCapBytes: number;
  recommendedBrainTier: BrainModel["id"];
  recommendedBrainPresetId: string;
  recommendedVisionModelId: DedicatedVisionModel["id"];
  allowGpuTts: boolean;
  visionMinFreeGpuVramBytes: number;
  stageYieldRecommended: boolean;
  warnings: string[];
}

export interface ResourceGovernorTelemetryTruth {
  /** Static profile budgets & configured caps (never live sensor readings). */
  readonly configuredTargets: {
    readonly vramTier: VramBudgetTierId;
    readonly nominalVramBytes: number;
    readonly estimatedPeakVramBytes: number;
    readonly cpuRamCapBytes: number;
    readonly onnxPoolMaxRamBytes: number;
    readonly reflexMaxExtraVramBytes: number;
  };
  /** Live measured process / hardware readings (`null` whenever no live GPU probe has run). */
  readonly measuredPerformance: {
    readonly totalVramBytes: number | null;
    readonly vramMeasuredFromGpu: boolean;
    readonly processRssBytes: number;
    readonly liveGpuTempC: number | null;
    readonly liveGpuVramUsedBytes: number | null;
    readonly liveThermalSampledAtMs: number | null;
    readonly trackedSlotVramEstimateBytes: number;
    readonly trackedSlotRamEstimateBytes: number;
    readonly trackedSlotBytesAreEstimates: true;
  };
}

export interface ResourceGovernorSnapshot {
  tier: VramBudgetTierId;
  profile: VramTierBudgetProfile;
  totalVramBytes: number;
  allocatedVramBytes: number;
  systemRamBytes: number;
  cpuRamCapBytes: number;
  currentRssBytes: number;
  allocatedRamBytes: number;
  stageYieldMode: StageYieldMode;
  slots: ResourceSlotSnapshot[];
  onnxSessions: OnnxPoolSessionSnapshot[];
  /** Current total estimated CPU RAM of pooled ONNX sessions in bytes. */
  onnxPoolRamBytes?: number;
  /** Hard CPU RAM ceiling for pooled ONNX sessions in bytes (`768 MiB` <=8 GB, `1024 MiB` <=16 GB, scaled above). */
  onnxPoolMaxRamBytes?: number;
  /** H3 Seam 4: Live telemetry snapshot of the explicit 0-VRAM `SentinelPlane`. */
  sentinelPlane?: SentinelPlaneSnapshot;
  /** Latest hysteresis-debounced thermal/VRAM policy state (`nominal` until snapshots are applied). */
  thermalVramState?: ThermalVramState;
  /** Phase v7.5 live status for the `< 1.65 GiB` `"reflex"` slot, Brain deferral, and anti-cheat lock. */
  reflex?: ReflexResourceStatusSnapshot;
  /** Explicit separation between static configured targets/budgets and live measured resource readings. */
  telemetryTruth: ResourceGovernorTelemetryTruth;
}

export interface ResourceGovernorOptions {
  /** Current hardware profile (static object or live getter). */
  hardwareProfile?: HardwareProfile | null | (() => HardwareProfile | null);
  /** Explicit VRAM budget override from `config.hardware.vramBudgetProfile`. */
  vramBudgetProfile?: VramBudgetProfileSetting | (() => VramBudgetProfileSetting);
  /** Optional explicit CPU RAM cap in MiB from `config.hardware.cpuRamCapMb` (0 = auto). */
  cpuRamCapMb?: number | (() => number);
  /** Optional explicit R-2 per-invocation WebAssembly RAM budget ceiling in bytes. */
  wasmMaxMemoryBytes?: number | (() => number);
  /** Optional live probe for free GPU VRAM bytes (e.g. `engine.freeVramBytes()`). */
  freeVramBytes?: () => Promise<number | null>;
  /** Injectable process RSS sampler (default `() => process.memoryUsage().rss`). */
  rssBytes?: () => number;
  /**
   * Callback invoked when GPU VRAM pressure requires the 3D WebGL stage to yield to 2D / 0-FPS
   * fallback (reclaiming ~0.5–1.0 GiB on 8–12 GB GPUs).
   */
  onStageYield?: (
    request: StageYieldRequest,
  ) => Promise<StageYieldResult | undefined> | StageYieldResult | undefined;
  /** Callback invoked when temporary GPU pressure clears and the 3D stage may resume. */
  onStageRestore?: (info: { reason: string }) => Promise<void> | void;
  /** Default idle eviction window for pooled ONNX sessions (default 5 minutes = 300_000 ms). */
  onnxIdleEvictMs?: number;
  /** Optional explicit hard total RAM cap in bytes for `onnxPool` (defaults to host-RAM-scaled tier). */
  onnxPoolMaxRamBytes?: number;
  /** Sweep interval for the idle eviction scheduler (default 30s). */
  idleSweepIntervalMs?: number;
  /** Start the `unref()`'d idle eviction scheduler automatically (default false). */
  autoStartIdleScheduler?: boolean;
  /** Optional custom thresholds for the lazy thermal/VRAM hysteresis policy adapter. */
  thermalVramThresholds?: Partial<ThermalVramPolicyThresholds>;
  /** Optional callback invoked when thermal/VRAM policy enters `emergency_pause`. */
  onThermalEmergencyPause?: (
    directive: ThermalVramPolicyDirective,
    snapshot: ThermalVramSnapshot,
  ) => Promise<void> | void;
  /** Injectable clock for deterministic unit tests (default `Date.now`). */
  now?: () => number;
}

interface InternalSlot {
  id: string;
  kind: ResourceSlotKind;
  label: string;
  vramBytes: number;
  ramBytes: number;
  priority: number;
  evictable: boolean;
  idleEvictMs: number;
  lastUsedAt: number;
  onEvict?: (
    reason: "idle" | "vram-pressure" | "ram-pressure" | "anticheat-lock",
  ) => Promise<void> | void;
}

/**
 * Central VRAM + CPU System RAM arbiter for Astra Navi.
 */
export class ResourceGovernor {
  readonly onnxPool: OnnxRuntimePool;
  private hardwareProfileSource: HardwareProfile | null | (() => HardwareProfile | null);
  private vramBudgetOverrideSource: VramBudgetProfileSetting | (() => VramBudgetProfileSetting);
  private cpuRamCapMbSource: number | (() => number);
  private wasmMaxMemoryBytesSource?: number | (() => number);
  private readonly freeVramProbe?: () => Promise<number | null>;
  private readonly rssBytes: () => number;
  private onStageYieldCb?: ResourceGovernorOptions["onStageYield"];
  private onStageRestoreCb?: ResourceGovernorOptions["onStageRestore"];
  private onThermalEmergencyPauseCb?: ResourceGovernorOptions["onThermalEmergencyPause"];
  private readonly now: () => number;
  private readonly slots = new Map<string, InternalSlot>();
  private readonly onnxPoolMaxRamOverride?: number;
  /** H3 Seam 4: Explicit 0-VRAM always-on CPU/NPU SentinelPlane. */
  readonly sentinelPlane: SentinelPlane;
  /** Phase v5.1: Full Tier-1 0-VRAM SentinelPlane (BitNet/NPU kill-gate + sub-100ms reflexive abort & audio scrub). */
  readonly tier1Sentinel: Tier1SentinelPlane;
  private readonly thermalPolicy: ThermalVramPolicyEvaluator;
  private lastThermalSnapshot: ThermalVramSnapshot | null = null;
  private stageYieldMode: StageYieldMode = "none";
  private stageYieldSavedVramBytes = 0;
  private stageYieldedForSlotId: string | null = null;
  private antiCheatHidLocked = false;
  private reflexBrainDeferralUntilMs = 0;
  private lastAntiCheatEvictAtMs: number | null = null;
  private sweepTimer: NodeJS.Timeout | null = null;
  private readonly sweepIntervalMs: number;

  constructor(options: ResourceGovernorOptions = {}) {
    this.hardwareProfileSource = options.hardwareProfile ?? null;
    this.vramBudgetOverrideSource = options.vramBudgetProfile ?? "auto";
    this.cpuRamCapMbSource = options.cpuRamCapMb ?? 0;
    this.wasmMaxMemoryBytesSource = options.wasmMaxMemoryBytes;
    this.freeVramProbe = options.freeVramBytes;
    this.rssBytes = options.rssBytes ?? (() => process.memoryUsage().rss);
    this.onStageYieldCb = options.onStageYield;
    this.onStageRestoreCb = options.onStageRestore;
    this.onThermalEmergencyPauseCb = options.onThermalEmergencyPause;
    this.now = options.now ?? (() => Date.now());
    this.sweepIntervalMs = Math.max(100, options.idleSweepIntervalMs ?? DEFAULT_IDLE_SWEEP_INTERVAL_MS);
    this.onnxPoolMaxRamOverride = options.onnxPoolMaxRamBytes;
    this.sentinelPlane = new SentinelPlane({
      ramBudgetBytes: this.getOnnxPoolRamBudgetBytes(),
    });
    this.tier1Sentinel = new Tier1SentinelPlane({
      basePlane: this.sentinelPlane,
      ramBudgetBytes: this.getOnnxPoolRamBudgetBytes(),
    });
    this.thermalPolicy = new ThermalVramPolicyEvaluator(options.thermalVramThresholds, this.now());
    this.onnxPool = new OnnxRuntimePool({
      defaultIdleEvictMs: options.onnxIdleEvictMs ?? DEFAULT_ONNX_IDLE_EVICT_MS,
      sweepIntervalMs: this.sweepIntervalMs,
      maxRamBytes: () => this.getOnnxPoolRamBudgetBytes(),
      now: this.now,
    });
    if (options.autoStartIdleScheduler) {
      this.startIdleScheduler();
    }
  }

  /** Updates the hardware profile source dynamically (e.g. after first-launch benchmark completes). */
  setHardwareProfile(profile: HardwareProfile | null | (() => HardwareProfile | null)): void {
    this.hardwareProfileSource = profile;
  }

  /** Updates the configured VRAM budget override (`config.hardware.vramBudgetProfile`). */
  setVramBudgetProfile(setting: VramBudgetProfileSetting | (() => VramBudgetProfileSetting)): void {
    this.vramBudgetOverrideSource = setting;
  }

  /** Attaches or updates stage yield/restore callbacks (e.g. when Electron window connects). */
  setStageYieldCallbacks(callbacks: {
    onStageYield?: ResourceGovernorOptions["onStageYield"];
    onStageRestore?: ResourceGovernorOptions["onStageRestore"];
  }): void {
    this.onStageYieldCb = callbacks.onStageYield;
    this.onStageRestoreCb = callbacks.onStageRestore;
  }

  private currentHardware(): HardwareProfile | null {
    return typeof this.hardwareProfileSource === "function"
      ? this.hardwareProfileSource()
      : this.hardwareProfileSource;
  }

  private currentOverride(): VramBudgetProfileSetting {
    return typeof this.vramBudgetOverrideSource === "function"
      ? this.vramBudgetOverrideSource()
      : this.vramBudgetOverrideSource;
  }

  private currentCpuRamCapMb(): number {
    return typeof this.cpuRamCapMbSource === "function"
      ? this.cpuRamCapMbSource()
      : this.cpuRamCapMbSource;
  }

  /** Returns the resolved `VramTierBudgetProfile` for the current hardware + config override. */
  getTierProfile(override?: VramBudgetProfileSetting): VramTierBudgetProfile {
    const hw = this.currentHardware();
    const effOverride = override ?? this.currentOverride();
    const tier = resolveVramBudgetTierId(hw?.totalVramBytes ?? null, effOverride);
    return VRAM_TIER_PROFILES[tier];
  }

  /** Returns the enforced CPU system RAM RSS cap in bytes (`<= 8 GiB` on 16 GB hosts). */
  getCpuRamCapBytes(): number {
    const hw = this.currentHardware();
    const sysRam = hw?.systemRamBytes && hw.systemRamBytes > 0 ? hw.systemRamBytes : totalmem();
    return computeCpuRamCapBytes(sysRam, this.currentCpuRamCapMb());
  }

  /**
   * Returns the hard total CPU RAM cap for `onnxPool` (`768 MiB` on `<= 8 GB` hosts,
   * `1,024 MiB` on `<= 16 GB` hosts, `2,048 MiB` on `<= 32 GB`, `4,096 MiB` above).
   */
  getOnnxPoolRamBudgetBytes(): number {
    const hw = this.currentHardware();
    const sysRam = hw?.systemRamBytes && hw.systemRamBytes > 0 ? hw.systemRamBytes : totalmem();
    return computeOnnxPoolRamBudgetBytes(sysRam, this.onnxPoolMaxRamOverride);
  }

  /** Updates the optional R-2 per-invocation WebAssembly RAM budget override in bytes. */
  setWasmMaxMemoryBytes(limitBytes?: number | (() => number)): void {
    this.wasmMaxMemoryBytesSource = limitBytes;
  }

  /**
   * Returns the effective R-2 WebAssembly linear memory budget ceiling in bytes for a single
   * plugin invocation, clamped to explicit `wasmMaxMemoryBytes` (when configured), the host's
   * CPU RAM cap (`getCpuRamCapBytes()`), and current headroom plus reclaimable idle RAM.
   */
  getWasmMemoryBudgetBytes(): number {
    const cpuRamCapBytes = this.getCpuRamCapBytes();
    const rawExplicit =
      typeof this.wasmMaxMemoryBytesSource === "function"
        ? this.wasmMaxMemoryBytesSource()
        : this.wasmMaxMemoryBytesSource;
    const configuredCap =
      typeof rawExplicit === "number" && Number.isFinite(rawExplicit) && rawExplicit > 0
        ? Math.min(Math.trunc(rawExplicit), cpuRamCapBytes)
        : Math.min(
            DEFAULT_WASM_MEMORY_CAP_BYTES,
            Math.max(32 * MIB, Math.floor(cpuRamCapBytes * 0.1)),
          );
    const baselineRam = Math.max(this.rssBytes(), this.allocatedRamBytes());
    let reclaimableRam = 0;
    for (const s of this.onnxPool.list()) {
      if (s.activeUsers === 0 && s.estimatedRamBytes > 0) reclaimableRam += s.estimatedRamBytes;
    }
    for (const s of this.slots.values()) {
      if (s.evictable && s.priority < 30 && s.ramBytes > 0) reclaimableRam += s.ramBytes;
    }
    const availableRam = Math.max(0, cpuRamCapBytes - baselineRam + reclaimableRam);
    return Math.min(configuredCap, availableRam);
  }

  /**
   * 1:1 profile recommendation API for Settings → Mind, CLI, and daemon wiring.
   * Purely local & deterministic — zero network calls.
   */
  recommendProfile(override?: VramBudgetProfileSetting): ResourceGovernorProfileRecommendation {
    const hw = this.currentHardware();
    const effOverride = override ?? this.currentOverride();
    const tier = resolveVramBudgetTierId(hw?.totalVramBytes ?? null, effOverride);
    const profile = VRAM_TIER_PROFILES[tier];
    const totalVramBytes = hw?.totalVramBytes ?? 0;
    const freeVramBytes = hw?.freeVramBytes ?? 0;
    const systemRamBytes =
      hw?.systemRamBytes && hw.systemRamBytes > 0 ? hw.systemRamBytes : totalmem();
    const cpuRamCapBytes = computeCpuRamCapBytes(systemRamBytes, this.currentCpuRamCapMb());

    const warnings: string[] = [];
    const stageYieldRecommended =
      tier === "8gb" ||
      hw?.activeGameOrRender === true ||
      (totalVramBytes > 0 && freeVramBytes > 0 && freeVramBytes < 2.2 * GIB);

    if (totalVramBytes <= 0 && !hw?.unifiedMemory) {
      warnings.push(
        "No discrete GPU VRAM detected; running on CPU offload with 4B Q4_K_M and CPU voice.",
      );
    } else if (tier === "8gb") {
      warnings.push(
        "8 GB GPU tier: using 4B Q4_K_M + CPU-only TTS to avoid 9B OOM; 0.8B Vision runs on GPU only when >= 1.8 GiB VRAM is free.",
      );
    } else if (tier === "12gb") {
      warnings.push(
        "12 GB GPU tier: using 9B Q4_K_M + 2B Vision with CPU-only TTS to keep safe GPU headroom.",
      );
    }
    if (systemRamBytes <= 16 * GIB) {
      warnings.push(
        `Host RAM <= 16 GiB: enforcing <= ${(cpuRamCapBytes / GIB).toFixed(1)} GiB Astra RSS cap with 5-minute idle ONNX eviction.`,
      );
    }
    if (effOverride !== "auto" && totalVramBytes > 0) {
      const detectedTier = resolveVramBudgetTierId(totalVramBytes, "auto");
      if (VRAM_TIER_PROFILES[effOverride].nominalVramGb > VRAM_TIER_PROFILES[detectedTier].nominalVramGb) {
        warnings.push(
          `Manual VRAM profile "${effOverride}" exceeds detected tier "${detectedTier}"; expect partial CPU offload or stage yielding.`,
        );
      }
    }

    return {
      tier,
      source: effOverride !== "auto" ? "override" : "detected",
      profile,
      totalVramBytes,
      freeVramBytes,
      systemRamBytes,
      cpuRamCapBytes,
      recommendedBrainTier: profile.recommendedBrainTier,
      recommendedBrainPresetId: profile.recommendedBrainPresetId,
      recommendedVisionModelId: profile.visionModelId,
      allowGpuTts: profile.allowGpuTts,
      visionMinFreeGpuVramBytes: Math.round(profile.visionMinFreeGpuVramGb * GIB),
      stageYieldRecommended,
      warnings,
    };
  }

  /** Registers or updates a tracked memory slot (LLM, Stage, Vision, Embedder, Voice). */
  registerSlot(slot: ResourceSlotRegistration): void {
    this.slots.set(slot.id, {
      id: slot.id,
      kind: slot.kind,
      label: slot.label,
      vramBytes: Math.max(0, Math.round(slot.vramBytes)),
      ramBytes: Math.max(0, Math.round(slot.ramBytes)),
      priority: slot.priority ?? 50,
      evictable: slot.evictable ?? slot.kind !== "llm",
      idleEvictMs: Math.max(0, slot.idleEvictMs ?? 0),
      lastUsedAt: this.now(),
      onEvict: slot.onEvict,
    });
  }

  touchSlot(id: string): void {
    const slot = this.slots.get(id);
    if (slot) slot.lastUsedAt = this.now();
    this.onnxPool.touch(id);
  }

  /** Releases a tracked slot and restores the 3D stage if it had yielded solely for this slot. */
  async releaseSlot(id: string): Promise<void> {
    this.slots.delete(id);
    if (this.stageYieldedForSlotId === id) {
      this.stageYieldedForSlotId = null;
      await this.restoreStageIfIdle(`Released temporary GPU slot "${id}".`);
    }
  }

  allocatedVramBytes(): number {
    let sum = this.onnxPool.totalVramBytes();
    for (const s of this.slots.values()) sum += s.vramBytes;
    return sum;
  }

  allocatedRamBytes(): number {
    let sum = this.onnxPool.totalRamBytes();
    for (const s of this.slots.values()) sum += s.ramBytes;
    return sum;
  }

  /** Requests the 3D stage to yield GPU memory (0-FPS pause or 2D fallback). */
  async yieldStage(request: StageYieldRequest): Promise<StageYieldResult> {
    if (!this.onStageYieldCb) {
      return { yielded: false, mode: this.stageYieldMode, freedVramBytes: 0 };
    }
    const raw = await this.onStageYieldCb(request);
    const result: StageYieldResult = raw
      ? raw
      : {
          yielded: true,
          mode: request.mode,
          freedVramBytes: request.targetVramSavedBytes,
        };
    if (result.yielded) {
      this.stageYieldMode = result.mode;
      this.stageYieldSavedVramBytes = Math.max(
        this.stageYieldSavedVramBytes,
        result.freedVramBytes ?? request.targetVramSavedBytes,
      );
      const stageSlot = this.slots.get("stage");
      if (stageSlot) {
        stageSlot.vramBytes = Math.max(0, stageSlot.vramBytes - this.stageYieldSavedVramBytes);
      }
    }
    return result;
  }

  /** Restores the 3D stage if it is currently yielded and no longer constrained. */
  async restoreStageIfIdle(reason = "GPU headroom restored."): Promise<boolean> {
    if (this.stageYieldMode === "none") return false;
    this.stageYieldMode = "none";
    const saved = this.stageYieldSavedVramBytes;
    this.stageYieldSavedVramBytes = 0;
    const stageSlot = this.slots.get("stage");
    if (stageSlot && saved > 0) {
      stageSlot.vramBytes += saved;
    }
    await this.onStageRestoreCb?.({ reason });
    return true;
  }

  /**
   * Arbitrates a general VRAM + CPU RAM slot allocation (e.g. LLM load, GPU TTS, ONNX helper).
   * Enforces:
   * - GPU TTS CPU-only on 8 GB and 12 GB tiers.
   * - Stage yield + lower-priority slot eviction under VRAM pressure.
   * - CPU RAM `<= 8 GiB` RSS cap on 16 GB hosts via ONNX pool + evictable slot reclamation.
   */
  async requestAllocation(req: ResourceAllocationRequest): Promise<ResourceAllocationDecision> {
    const profile = this.getTierProfile();
    const hw = this.currentHardware();
    const cpuRamCapBytes = this.getCpuRamCapBytes();
    const evictedSlots: string[] = [];
    let stageYielded = false;
    let stageYieldMode: StageYieldMode = this.stageYieldMode;

    // 1. Policy check: GPU TTS is strictly CPU-only on 8 GB and 12 GB tiers.
    if (req.kind === "voice" && req.vramBytes > 0 && !profile.allowGpuTts) {
      return {
        granted: false,
        device: "cpu",
        tier: profile.tier,
        stageYielded: false,
        stageYieldMode,
        evictedSlots,
        projectedVramBytes: this.allocatedVramBytes(),
        projectedRamBytes: Math.max(this.rssBytes(), this.allocatedRamBytes()),
        cpuRamCapBytes,
        reason: `GPU TTS disabled on ${profile.tier} tier (TTS is CPU-only to preserve LLM + Vision VRAM headroom).`,
      };
    }

    // 2. Check CPU System RAM cap (reclaiming idle ONNX sessions / evictable RAM slots first).
    if (req.ramBytes > 0) {
      const existing = this.slots.get(req.id);
      const deltaRam = Math.max(0, req.ramBytes - (existing?.ramBytes ?? 0));
      let baselineRam = Math.max(this.rssBytes(), this.allocatedRamBytes());
      let overflow = baselineRam + deltaRam - cpuRamCapBytes;
      if (overflow > 0) {
        const onnxFreed = await this.onnxPool.evictForRamPressure(overflow, [req.id]);
        evictedSlots.push(...onnxFreed.evictedIds);
        baselineRam = Math.max(0, baselineRam - onnxFreed.freedBytes);
        overflow = baselineRam + deltaRam - cpuRamCapBytes;
      }
      if (overflow > 0) {
        const slotFreed = await this.evictSlotsForPressure("ram", overflow, req.priority ?? 50, [
          req.id,
        ]);
        evictedSlots.push(...slotFreed.evictedIds);
        baselineRam = Math.max(0, baselineRam - slotFreed.freedBytes);
        overflow = baselineRam + deltaRam - cpuRamCapBytes;
      }
      if (overflow > 0 && req.kind !== "llm") {
        return {
          granted: false,
          device: "denied",
          tier: profile.tier,
          stageYielded,
          stageYieldMode,
          evictedSlots,
          projectedVramBytes: this.allocatedVramBytes(),
          projectedRamBytes: baselineRam + deltaRam,
          cpuRamCapBytes,
          reason: `CPU RAM cap (${(cpuRamCapBytes / GIB).toFixed(1)} GiB) would be exceeded by "${req.label}" (projected ${((baselineRam + deltaRam) / GIB).toFixed(2)} GiB).`,
        };
      }
    }

    // 3. Check GPU VRAM budget if requesting GPU memory.
    if (req.vramBytes > 0) {
      const existing = this.slots.get(req.id);
      const deltaVram = Math.max(0, req.vramBytes - (existing?.vramBytes ?? 0));
      const totalVramBytes =
        hw?.totalVramBytes && hw.totalVramBytes > 0
          ? hw.totalVramBytes
          : Math.round(profile.nominalVramGb * GIB);
      let freeVram =
        req.freeVramBytes !== undefined
          ? req.freeVramBytes
          : this.freeVramProbe
            ? await this.freeVramProbe().catch(() => null)
            : null;
      const estimatedFreeFromSlots = Math.max(0, totalVramBytes - this.allocatedVramBytes());
      let availableVram = freeVram !== null ? freeVram : estimatedFreeFromSlots;

      if (availableVram < deltaVram) {
        const shortfall = deltaVram - availableVram;
        const onnxVramFreed = await this.onnxPool.evictForVramPressure(shortfall, [req.id]);
        evictedSlots.push(...onnxVramFreed.evictedIds);
        availableVram += onnxVramFreed.freedBytes;
      }
      if (availableVram < deltaVram) {
        const shortfall = deltaVram - availableVram;
        const slotVramFreed = await this.evictSlotsForPressure(
          "vram",
          shortfall,
          req.priority ?? 50,
          [req.id],
        );
        evictedSlots.push(...slotVramFreed.evictedIds);
        availableVram += slotVramFreed.freedBytes;
      }
      if (availableVram < deltaVram && req.allowStageYield !== false && this.onStageYieldCb) {
        const targetSaved = Math.round(
          Math.max(0.5, profile.osAndStageNominalGb - profile.osAndStageYieldedGb) * GIB,
        );
        const yieldRes = await this.yieldStage({
          reason: `Reclaiming GPU VRAM for ${req.label} on ${profile.tier} tier.`,
          mode: profile.tier === "8gb" ? "2d-fallback" : "0fps-pause",
          targetVramSavedBytes: targetSaved,
        });
        if (yieldRes.yielded) {
          stageYielded = true;
          stageYieldMode = yieldRes.mode;
          if (req.kind === "vision") this.stageYieldedForSlotId = req.id;
          // Re-probe live free VRAM if available, otherwise credit reported freed bytes.
          if (this.freeVramProbe) {
            const refreshed = await this.freeVramProbe().catch(() => null);
            if (refreshed !== null) freeVram = refreshed;
          }
          availableVram =
            freeVram !== null
              ? Math.max(freeVram, availableVram + (yieldRes.freedVramBytes ?? targetSaved))
              : availableVram + (yieldRes.freedVramBytes ?? targetSaved);
        }
      }

      if (availableVram < deltaVram) {
        return {
          granted: false,
          device: "cpu",
          tier: profile.tier,
          stageYielded,
          stageYieldMode,
          evictedSlots,
          projectedVramBytes: this.allocatedVramBytes(),
          projectedRamBytes: Math.max(this.rssBytes(), this.allocatedRamBytes()),
          cpuRamCapBytes,
          reason: `Insufficient GPU VRAM for "${req.label}" (need ${(deltaVram / GIB).toFixed(2)} GiB, available ${(availableVram / GIB).toFixed(2)} GiB on ${profile.tier} tier); use CPU fallback.`,
        };
      }
    }

    this.registerSlot({
      id: req.id,
      kind: req.kind,
      label: req.label,
      vramBytes: req.vramBytes,
      ramBytes: req.ramBytes,
      priority: req.priority,
      evictable: req.evictable,
      idleEvictMs: req.idleEvictMs,
      onEvict: req.onEvict,
    });

    return {
      granted: true,
      device: req.vramBytes > 0 ? "gpu" : "cpu",
      tier: profile.tier,
      stageYielded,
      stageYieldMode,
      evictedSlots,
      projectedVramBytes: this.allocatedVramBytes(),
      projectedRamBytes: Math.max(this.rssBytes(), this.allocatedRamBytes()),
      cpuRamCapBytes,
      reason: `Allocated ${req.vramBytes > 0 ? "GPU" : "CPU"} slot "${req.id}" on ${profile.tier} tier.`,
    };
  }

  /**
   * Mid-turn vision sidecar arbitration hook called by `LlamaVisionSidecar` before spawning
   * `llama-server`.
   *
   * Rules:
   * - If `gpuBusy` (active fullscreen game), always return `-ngl 0` (CPU).
   * - On **8 GB tier**: `0.8B` Vision runs on GPU (`-ngl 99`) **only if** `freeVram >= 1.8 GiB`
   *   (attempting `onStageYield` first when free VRAM is close); otherwise forces `-ngl 0`.
   * - On **12 GB / 16 GB (primary) / 24 GB / 32 GB+**: `2B` Vision runs on GPU when
   *   `freeVram >= max(tierFloor, estimatedVramBytes)` (yielding stage if needed), else `-ngl 0`.
   */
  async arbitrateVisionSpawn(
    req: VisionSpawnArbitrationRequest,
  ): Promise<VisionSpawnArbitrationDecision> {
    const profile = this.getTierProfile();
    const tierFloorBytes =
      req.source === "dedicated"
        ? Math.round(profile.visionMinFreeGpuVramGb * GIB)
        : Math.max(Math.round(profile.visionMinFreeGpuVramGb * GIB), req.estimatedVramBytes);
    const minRequiredGpuVramBytes = Math.max(tierFloorBytes, Math.round(req.estimatedVramBytes));
    const evictedSlots: string[] = [];
    let stageYielded = false;
    let stageYieldMode: StageYieldMode = this.stageYieldMode;

    if (req.gpuBusy) {
      return {
        gpuLayers: "0",
        device: "cpu",
        tier: profile.tier,
        stageYielded: false,
        stageYieldMode,
        evictedSlots,
        minRequiredGpuVramBytes,
        effectiveFreeVramBytes: req.freeVramBytes,
        reason: "Active game/3D workload holds GPU; forcing vision sidecar to CPU (-ngl 0).",
      };
    }

    let freeVram = req.freeVramBytes;
    if (freeVram === null && this.freeVramProbe) {
      freeVram = await this.freeVramProbe().catch(() => null);
    }

    // If main local model is NOT loaded, we still honor unknown VRAM conservatively when
    // hardware has no discrete GPU, and otherwise allow GPU when no contention exists.
    if (!req.localModelLoaded && freeVram === null) {
      const hw = this.currentHardware();
      const hasGpu = hw === null || hw.totalVramBytes > 0 || hw.unifiedMemory === true;
      return {
        gpuLayers: hasGpu ? "99" : "0",
        device: hasGpu ? "gpu" : "cpu",
        tier: profile.tier,
        stageYielded: false,
        stageYieldMode,
        evictedSlots,
        minRequiredGpuVramBytes,
        effectiveFreeVramBytes: null,
        reason: hasGpu
          ? `Main brain not loaded in VRAM; granting GPU (-ngl 99) for vision sidecar on ${profile.tier} tier.`
          : "No GPU detected; running vision sidecar on CPU (-ngl 0).",
      };
    }

    if (freeVram === null) {
      return {
        gpuLayers: "0",
        device: "cpu",
        tier: profile.tier,
        stageYielded: false,
        stageYieldMode,
        evictedSlots,
        minRequiredGpuVramBytes,
        effectiveFreeVramBytes: null,
        reason: "Free VRAM unknown while main brain is loaded; failing safe to CPU (-ngl 0).",
      };
    }

    // Reclaim idle GPU ONNX / lower-priority GPU slots (e.g. idle GPU TTS) if needed.
    if (freeVram < minRequiredGpuVramBytes) {
      const shortfall = minRequiredGpuVramBytes - freeVram;
      const onnxFreed = await this.onnxPool.evictForVramPressure(shortfall, ["vision"]);
      evictedSlots.push(...onnxFreed.evictedIds);
      freeVram += onnxFreed.freedBytes;
    }
    if (freeVram < minRequiredGpuVramBytes) {
      const shortfall = minRequiredGpuVramBytes - freeVram;
      // Never evict the active LLM (priority 100) for a mid-turn vision call (priority 60).
      const slotFreed = await this.evictSlotsForPressure("vram", shortfall, 60, ["vision", "llm"]);
      evictedSlots.push(...slotFreed.evictedIds);
      freeVram += slotFreed.freedBytes;
    }

    // Try yielding the 3D WebGL stage (2D / 0-FPS fallback) if doing so could close the gap.
    if (freeVram < minRequiredGpuVramBytes && this.onStageYieldCb) {
      const targetSaved = Math.round(
        Math.max(0.5, profile.osAndStageNominalGb - profile.osAndStageYieldedGb) * GIB,
      );
      if (freeVram + targetSaved >= minRequiredGpuVramBytes) {
        const yieldRes = await this.yieldStage({
          reason: `Mid-turn vision sidecar needs ${(minRequiredGpuVramBytes / GIB).toFixed(2)} GiB VRAM on ${profile.tier} tier.`,
          mode: profile.tier === "8gb" ? "2d-fallback" : "0fps-pause",
          targetVramSavedBytes: targetSaved,
        });
        if (yieldRes.yielded) {
          stageYielded = true;
          stageYieldMode = yieldRes.mode;
          this.stageYieldedForSlotId = "vision";
          if (this.freeVramProbe) {
            const refreshed = await this.freeVramProbe().catch(() => null);
            if (refreshed !== null) {
              freeVram = Math.max(refreshed, freeVram + (yieldRes.freedVramBytes ?? 0));
            } else {
              freeVram += yieldRes.freedVramBytes ?? targetSaved;
            }
          } else {
            freeVram += yieldRes.freedVramBytes ?? targetSaved;
          }
        }
      }
    }

    if (freeVram >= minRequiredGpuVramBytes) {
      this.registerSlot({
        id: "vision",
        kind: "vision",
        label: "Vision Sidecar",
        vramBytes: req.estimatedVramBytes,
        ramBytes: Math.round((req.estimatedRamBytes ?? 256 * MIB)),
        priority: 60,
        evictable: true,
        idleEvictMs: 2 * 60_000,
      });
      return {
        gpuLayers: "99",
        device: "gpu",
        tier: profile.tier,
        stageYielded,
        stageYieldMode,
        evictedSlots,
        minRequiredGpuVramBytes,
        effectiveFreeVramBytes: freeVram,
        reason: `Granted GPU (-ngl 99) on ${profile.tier} tier (${(freeVram / GIB).toFixed(2)} GiB free >= ${(minRequiredGpuVramBytes / GIB).toFixed(2)} GiB required${stageYielded ? ", stage yielded" : ""}).`,
      };
    }

    // If stage yielded earlier but free VRAM still wasn't enough, restore stage immediately.
    if (stageYielded) {
      this.stageYieldedForSlotId = null;
      await this.restoreStageIfIdle("Vision sidecar fell back to CPU; restoring stage.");
      stageYieldMode = this.stageYieldMode;
    }

    // Also reclaim idle CPU ONNX sessions if CPU offload would push over host RAM cap.
    const cpuEst = req.estimatedRamBytes ?? req.estimatedVramBytes;
    const cpuRamCapBytes = this.getCpuRamCapBytes();
    const projectedRam = Math.max(this.rssBytes(), this.allocatedRamBytes()) + cpuEst;
    if (projectedRam > cpuRamCapBytes) {
      const freed = await this.onnxPool.evictForRamPressure(projectedRam - cpuRamCapBytes, ["vision"]);
      evictedSlots.push(...freed.evictedIds);
    }

    this.registerSlot({
      id: "vision",
      kind: "vision",
      label: "Vision Sidecar (CPU)",
      vramBytes: 0,
      ramBytes: cpuEst,
      priority: 60,
      evictable: true,
      idleEvictMs: 2 * 60_000,
    });

    return {
      gpuLayers: "0",
      device: "cpu",
      tier: profile.tier,
      stageYielded: false,
      stageYieldMode,
      evictedSlots,
      minRequiredGpuVramBytes,
      effectiveFreeVramBytes: freeVram,
      reason: `Free VRAM (${(freeVram / GIB).toFixed(2)} GiB) is below ${profile.tier} tier floor (${(minRequiredGpuVramBytes / GIB).toFixed(2)} GiB); forcing CPU offload (-ngl 0).`,
    };
  }

  /**
   * Evaluates opt-in `Qwen3-Omni-30B-A3B-Thinker` tier policy against this governor's detected
   * (or overridden) GPU VRAM and host RAM budgets (`<= 16 GB` refused, `24 GB` requires `>= 32 GB`
   * RAM + `--n-cpu-moe 6..8` + 0-VRAM CPU TTS, `32 GB` full GPU + decoupled TTS, Talker disabled).
   */
  evaluateQwen3OmniThinkerPolicy(options?: {
    totalVramBytes?: number;
    systemRamBytes?: number;
    override?: VramBudgetProfileSetting;
    wantGpuTts?: boolean;
  }): Qwen3OmniThinkerTierPolicy {
    const hw = this.currentHardware();
    const totalVramBytes = options?.totalVramBytes ?? hw?.totalVramBytes ?? 0;
    const systemRamBytes =
      options?.systemRamBytes ??
      (hw?.systemRamBytes && hw.systemRamBytes > 0 ? hw.systemRamBytes : totalmem());
    return evaluateQwen3OmniThinkerTierPolicy({
      totalVramBytes,
      systemRamBytes,
      vramOverride: options?.override ?? this.currentOverride(),
      wantGpuTts: options?.wantGpuTts,
    });
  }

  /**
   * Phase v7.5 `"reflex"` slot arbiter:
   * - Hard extra VRAM cap: strictly `< 1.65 GiB` (`REFLEX_MAX_EXTRA_VRAM_BYTES`).
   * - Cooperative Brain prefill deferral during active high-frequency bursts.
   * - Instant fail-closed `0 MiB` eviction on `ANTICHEAT_HID_LOCKED`.
   */
  async arbitrateReflexSlot(
    req: ReflexSlotArbitrationRequest,
  ): Promise<ReflexSlotArbitrationDecision> {
    const profile = this.getTierProfile();
    const slotId = req.id?.trim() || "reflex";
    const label = req.label?.trim() || "Real-Time Reflex (S0/S1)";

    if (req.antiCheatHidLocked === true || this.antiCheatHidLocked) {
      const evicted = await this.evictReflexForAntiCheatLock("ANTICHEAT_HID_LOCKED");
      return {
        granted: false,
        device: "denied",
        tier: profile.tier,
        allocatedVramBytes: 0,
        maxExtraVramBytes: REFLEX_MAX_EXTRA_VRAM_BYTES,
        brainPrefillDeferred: false,
        antiCheatHidLocked: true,
        evictedSlots: evicted.evictedIds,
        reason:
          "ANTICHEAT_HID_LOCKED active: reflex and vision GPU slots evicted to 0 MiB VRAM.",
      };
    }

    const safeReqVram = Number.isFinite(req.requestedVramBytes)
      ? Math.max(0, Math.round(req.requestedVramBytes))
      : 0;
    const safeRam = Number.isFinite(req.estimatedRamBytes ?? 0)
      ? Math.max(0, Math.round(req.estimatedRamBytes ?? 256 * MIB))
      : 256 * MIB;

    if (safeReqVram > REFLEX_MAX_EXTRA_VRAM_BYTES) {
      return {
        granted: false,
        device: "denied",
        tier: profile.tier,
        allocatedVramBytes: 0,
        maxExtraVramBytes: REFLEX_MAX_EXTRA_VRAM_BYTES,
        brainPrefillDeferred: false,
        antiCheatHidLocked: false,
        evictedSlots: [],
        reason: `Requested reflex VRAM (${(safeReqVram / GIB).toFixed(2)} GiB) exceeds hard 1.65 GiB ceiling.`,
      };
    }

    const evictedSlots: string[] = [];
    let device: "gpu" | "cpu" = safeReqVram > 0 ? "gpu" : "cpu";
    let grantedVram = safeReqVram;

    if (safeReqVram > 0) {
      let freeVram = req.freeVramBytes ?? null;
      if (freeVram === null && this.freeVramProbe) {
        freeVram = await this.freeVramProbe().catch(() => null);
      }
      if (freeVram !== null && freeVram < safeReqVram) {
        const shortfall = safeReqVram - freeVram;
        const onnxFreed = await this.onnxPool.evictForVramPressure(shortfall, [slotId]);
        evictedSlots.push(...onnxFreed.evictedIds);
        freeVram += onnxFreed.freedBytes;
      }
      if (freeVram !== null && freeVram < safeReqVram) {
        const shortfall = safeReqVram - freeVram;
        const slotFreed = await this.evictSlotsForPressure("vram", shortfall, 75, [slotId, "llm"]);
        evictedSlots.push(...slotFreed.evictedIds);
        freeVram += slotFreed.freedBytes;
      }
      if (freeVram !== null && freeVram < safeReqVram) {
        device = "cpu";
        grantedVram = 0;
      }
    }

    const nowMs = this.now();
    if (req.activeBurst === true) {
      const deferMs = Math.max(
        50,
        Math.min(
          REFLEX_MAX_BRAIN_DEFERRAL_MS,
          Math.round(req.deferBrainPrefillMs ?? REFLEX_DEFAULT_BRAIN_DEFERRAL_MS),
        ),
      );
      this.reflexBrainDeferralUntilMs = Math.max(this.reflexBrainDeferralUntilMs, nowMs + deferMs);
    }

    this.registerSlot({
      id: slotId,
      kind: "reflex",
      label,
      vramBytes: grantedVram,
      ramBytes: safeRam,
      priority: 75,
      evictable: true,
      idleEvictMs: 60_000,
      onEvict: req.onEvict,
    });

    const brainPrefillDeferred = this.shouldDeferBrainPrefillForReflex(nowMs);
    return {
      granted: true,
      device,
      tier: profile.tier,
      allocatedVramBytes: grantedVram,
      maxExtraVramBytes: REFLEX_MAX_EXTRA_VRAM_BYTES,
      brainPrefillDeferred,
      antiCheatHidLocked: false,
      evictedSlots,
      reason:
        device === "gpu"
          ? `Granted reflex GPU slot "${slotId}" (${(grantedVram / MIB).toFixed(0)} MiB <= 1.65 GiB cap${brainPrefillDeferred ? ", cooperative Brain prefill deferral active" : ""}).`
          : `Granted reflex CPU Tier-A slot "${slotId}" (0 MiB VRAM fallback).`,
    };
  }

  /**
   * Returns true while an active S0/S1 burst holds a bounded cooperative Brain prefill deferral window.
   */
  shouldDeferBrainPrefillForReflex(nowMs = this.now()): boolean {
    if (this.antiCheatHidLocked) return false;
    return nowMs < this.reflexBrainDeferralUntilMs;
  }

  /**
   * Immediately evicts every `"reflex"` and `"vision"` GPU slot + GPU ONNX sessions to `0 MiB`
   * WITHOUT latching `antiCheatHidLocked` (used by ordinary Emergency Reflex E-Stop and vault lock).
   */
  async evictReflexSlots(reason = "EMERGENCY_REFLEX_ESTOP"): Promise<{
    evictedIds: string[];
    freedVramBytes: number;
    remainingReflexVramBytes: number;
  }> {
    const evictLabel: "idle" | "anticheat-lock" =
      reason === "ANTICHEAT_HID_LOCKED" ? "anticheat-lock" : "idle";
    this.reflexBrainDeferralUntilMs = 0;

    const evictedIds: string[] = [];
    let freedVramBytes = 0;

    const onnxFreed = await this.onnxPool.evictForVramPressure(Number.MAX_SAFE_INTEGER);
    evictedIds.push(...onnxFreed.evictedIds);
    freedVramBytes += onnxFreed.freedBytes;

    const toEvict = [...this.slots.values()].filter(
      (s) => s.kind === "reflex" || s.kind === "vision" || s.kind === "room_twin",
    );
    for (const slot of toEvict) {
      this.slots.delete(slot.id);
      freedVramBytes += slot.vramBytes;
      evictedIds.push(slot.id);
      try {
        await slot.onEvict?.(evictLabel);
      } catch {
        // Best-effort instant eviction.
      }
    }

    let remainingReflexVramBytes = 0;
    for (const s of this.slots.values()) {
      if (s.kind === "reflex" || s.kind === "vision" || s.kind === "room_twin") {
        remainingReflexVramBytes += s.vramBytes;
      }
    }

    return { evictedIds, freedVramBytes, remainingReflexVramBytes };
  }

  /**
   * Phase v9.3 Track 1 `"room_twin"` slot arbiter (`Clio` + `SpatialLM-Qwen-0.5B`):
   * - Hard caps: strictly `< 1.5 GB` VRAM (`ROOM_TWIN_MAX_VRAM_BYTES`) and `< 2.0 GB` RAM (`ROOM_TWIN_MAX_RAM_BYTES`).
   * - Auto-evicts to `0` VRAM / `0` RAM immediately during Game Mode or anti-cheat lock.
   */
  arbitrateRoomTwinSlot(req: {
    readonly id?: string;
    readonly label?: string;
    readonly requestedVramBytes: number;
    readonly requestedRamBytes: number;
    readonly gameModeActive?: boolean;
    readonly onEvict?: (reason: "idle" | "vram-pressure" | "ram-pressure" | "anticheat-lock") => Promise<void> | void;
  }): {
    readonly granted: boolean;
    readonly device: "gpu" | "cpu" | "denied";
    readonly allocatedVramBytes: number;
    readonly allocatedRamBytes: number;
    readonly maxVramBytes: number;
    readonly maxRamBytes: number;
    readonly reason: string;
  } {
    const slotId = req.id?.trim() || "room_twin";
    const label = req.label?.trim() || "3D Room Digital Twin (Clio + SpatialLM-0.5B)";
    if (req.gameModeActive === true || this.antiCheatHidLocked) {
      this.slots.delete(slotId);
      return {
        granted: false,
        device: "denied",
        allocatedVramBytes: 0,
        allocatedRamBytes: 0,
        maxVramBytes: ROOM_TWIN_MAX_VRAM_BYTES,
        maxRamBytes: ROOM_TWIN_MAX_RAM_BYTES,
        reason: "Game Mode or anti-cheat lock active: 3D Room Digital Twin slot evicted to 0 B VRAM / 0 B RAM.",
      };
    }
    if (
      !Number.isFinite(req.requestedVramBytes) ||
      !Number.isFinite(req.requestedRamBytes) ||
      req.requestedVramBytes < 0 ||
      req.requestedRamBytes < 0
    ) {
      return {
        granted: false,
        device: "denied",
        allocatedVramBytes: 0,
        allocatedRamBytes: 0,
        maxVramBytes: ROOM_TWIN_MAX_VRAM_BYTES,
        maxRamBytes: ROOM_TWIN_MAX_RAM_BYTES,
        reason: "Refused non-finite or negative Room Twin VRAM/RAM budget request fail-closed.",
      };
    }
    const vram = Math.round(req.requestedVramBytes);
    const ram = Math.round(req.requestedRamBytes);
    if (vram >= ROOM_TWIN_MAX_VRAM_BYTES) {
      return {
        granted: false,
        device: "denied",
        allocatedVramBytes: 0,
        allocatedRamBytes: 0,
        maxVramBytes: ROOM_TWIN_MAX_VRAM_BYTES,
        maxRamBytes: ROOM_TWIN_MAX_RAM_BYTES,
        reason: `Requested Room Twin VRAM (${(vram / 1e9).toFixed(2)} GB) violates strict < 1.5 GB cap.`,
      };
    }
    if (ram >= ROOM_TWIN_MAX_RAM_BYTES) {
      return {
        granted: false,
        device: "denied",
        allocatedVramBytes: 0,
        allocatedRamBytes: 0,
        maxVramBytes: ROOM_TWIN_MAX_VRAM_BYTES,
        maxRamBytes: ROOM_TWIN_MAX_RAM_BYTES,
        reason: `Requested Room Twin RAM (${(ram / 1e9).toFixed(2)} GB) violates strict < 2.0 GB cap.`,
      };
    }
    this.registerSlot({
      id: slotId,
      kind: "room_twin",
      label,
      vramBytes: vram,
      ramBytes: ram,
      priority: 55,
      evictable: true,
      idleEvictMs: 120_000,
      onEvict: req.onEvict,
    });
    return {
      granted: true,
      device: vram > 0 ? "gpu" : "cpu",
      allocatedVramBytes: vram,
      allocatedRamBytes: ram,
      maxVramBytes: ROOM_TWIN_MAX_VRAM_BYTES,
      maxRamBytes: ROOM_TWIN_MAX_RAM_BYTES,
      reason: `Granted Room Twin slot (${(vram / MIB).toFixed(0)} MiB VRAM < 1.5 GB, ${(ram / MIB).toFixed(0)} MiB RAM < 2.0 GB).`,
    };
  }

  /** Immediately releases all `"room_twin"` slots (e.g. on Game Mode auto-pause, vault lock, or erasure). */
  evictRoomTwinSlots(): { readonly evictedIds: string[]; readonly freedVramBytes: number; readonly freedRamBytes: number } {
    const evictedIds: string[] = [];
    let freedVramBytes = 0;
    let freedRamBytes = 0;
    for (const slot of [...this.slots.values()]) {
      if (slot.kind !== "room_twin") continue;
      this.slots.delete(slot.id);
      evictedIds.push(slot.id);
      freedVramBytes += slot.vramBytes;
      freedRamBytes += slot.ramBytes;
    }
    return { evictedIds, freedVramBytes, freedRamBytes };
  }

  /**
   * Immediately evicts every `"reflex"` and `"vision"` GPU slot + GPU ONNX sessions on
   * `ANTICHEAT_HID_LOCKED` and latches `antiCheatHidLocked = true` so protected anti-cheat
   * titles observe strictly `0 MiB` reflex/vision VRAM and refuse re-allocation.
   */
  async evictReflexForAntiCheatLock(reason = "ANTICHEAT_HID_LOCKED"): Promise<{
    evictedIds: string[];
    freedVramBytes: number;
    remainingReflexVramBytes: number;
  }> {
    void reason;
    this.antiCheatHidLocked = true;
    this.lastAntiCheatEvictAtMs = this.now();
    return this.evictReflexSlots("ANTICHEAT_HID_LOCKED");
  }

  /** Releases the `ANTICHEAT_HID_LOCKED` latch once protected anti-cheat processes exit. */
  clearAntiCheatLock(): void {
    this.antiCheatHidLocked = false;
  }

  /** Returns live telemetry for the Phase v7.5 `"reflex"` slot and anti-cheat eviction latch. */
  getReflexResourceStatus(nowMs = this.now()): ReflexResourceStatusSnapshot {
    let slotActive = false;
    let vramBytes = 0;
    for (const s of this.slots.values()) {
      if (s.kind === "reflex") {
        slotActive = true;
        vramBytes += s.vramBytes;
      }
    }
    return {
      slotActive,
      vramBytes,
      maxExtraVramBytes: REFLEX_MAX_EXTRA_VRAM_BYTES,
      brainPrefillDeferred: this.shouldDeferBrainPrefillForReflex(nowMs),
      antiCheatHidLocked: this.antiCheatHidLocked,
      lastAntiCheatEvictAtMs: this.lastAntiCheatEvictAtMs,
    };
  }

  /** Returns the latest hysteresis-debounced thermal & VRAM policy state/directive (`0` idle timers). */
  getThermalVramState(): ThermalVramPolicyDirective {
    return this.thermalPolicy.getDirective();
  }

  /** Returns the most recently applied GPU thermal/VRAM telemetry snapshot, if any. */
  getThermalVramSnapshot(): ThermalVramSnapshot | null {
    return this.lastThermalSnapshot
      ? {
          ...this.lastThermalSnapshot,
          gpus: this.lastThermalSnapshot.gpus.map((g) => ({ ...g })),
          primary: this.lastThermalSnapshot.primary ? { ...this.lastThermalSnapshot.primary } : null,
        }
      : null;
  }

  /**
   * Applies a live or synthetic `ThermalVramSnapshot` through the hysteresis-debounced policy
   * evaluator and executes governor-level mitigations:
   * - `throttle`: yields auxiliary GPU ONNX sessions and lower-priority evictable vision/auxiliary slots.
   * - `yield_stage`: drops the 3D Stage to 2D portrait (`mode: "2d-fallback"`).
   * - `emergency_pause`: notifies `onThermalEmergencyPause` to pause dreaming/missions & yield GPU.
   * - Recovery below `yield_stage`: restores the 3D stage if it had yielded due to thermal/VRAM pressure.
   */
  async applyThermalVramSnapshot(
    snapshot: ThermalVramSnapshot,
  ): Promise<ThermalVramPolicyDirective> {
    this.lastThermalSnapshot = snapshot;
    const directive = this.thermalPolicy.evaluate(snapshot);

    if (directive.yieldAuxiliaryOnnxAndVision) {
      await this.onnxPool.evictForVramPressure(Number.MAX_SAFE_INTEGER);
      // Evict evictable auxiliary/vision slots (priority <= 60) while keeping primary LLM protected.
      await this.evictSlotsForPressure("vram", Number.MAX_SAFE_INTEGER, 61, ["llm", "stage"]);
    }

    if (directive.yieldStageTo2d) {
      if (this.stageYieldMode !== "2d-fallback" && this.onStageYieldCb) {
        const profile = this.getTierProfile();
        const targetSaved = Math.round(
          Math.max(0.5, profile.osAndStageNominalGb - profile.osAndStageYieldedGb) * GIB,
        );
        const yieldRes = await this.yieldStage({
          reason: directive.reason,
          mode: "2d-fallback",
          targetVramSavedBytes: targetSaved,
        });
        if (yieldRes.yielded) {
          this.stageYieldedForSlotId = "thermal-vram";
        }
      }
    } else if (this.stageYieldedForSlotId === "thermal-vram") {
      this.stageYieldedForSlotId = null;
      await this.restoreStageIfIdle("GPU thermal/VRAM pressure recovered below yield_stage threshold.");
    }

    if (directive.pauseDreamingAndMissions && directive.changed) {
      await this.onThermalEmergencyPauseCb?.(directive, snapshot);
    }

    return directive;
  }

  /** Starts periodic idle eviction for both ONNX pool and evictable governor slots. */
  startIdleScheduler(sweepIntervalMs = this.sweepIntervalMs): void {
    this.stopIdleScheduler();
    const interval = Math.max(50, sweepIntervalMs);
    this.sweepTimer = setInterval(() => {
      void this.evictIdle();
    }, interval);
    this.sweepTimer.unref();
  }

  stopIdleScheduler(): void {
    if (this.sweepTimer) {
      clearInterval(this.sweepTimer);
      this.sweepTimer = null;
    }
    this.onnxPool.stopIdleScheduler();
  }

  /** Runs an immediate idle eviction pass over ONNX pool sessions and idle governor slots. */
  async evictIdle(nowMs = this.now()): Promise<string[]> {
    const evicted = await this.onnxPool.evictIdle(nowMs);
    const idleSlots = [...this.slots.values()].filter(
      (s) =>
        s.evictable &&
        s.idleEvictMs > 0 &&
        s.onEvict !== undefined &&
        nowMs - s.lastUsedAt >= s.idleEvictMs,
    );
    for (const slot of idleSlots) {
      this.slots.delete(slot.id);
      try {
        await slot.onEvict?.("idle");
      } catch {
        // Best-effort eviction.
      }
      evicted.push(slot.id);
    }
    return evicted;
  }

  /** Returns a serializable live telemetry snapshot for Settings / Status / Doctor diagnostics. */
  getSnapshot(): ResourceGovernorSnapshot {
    const hw = this.currentHardware();
    const profile = this.getTierProfile();
    const systemRamBytes =
      hw?.systemRamBytes && hw.systemRamBytes > 0 ? hw.systemRamBytes : totalmem();
    return {
      tier: profile.tier,
      profile,
      totalVramBytes: hw?.totalVramBytes ?? 0,
      allocatedVramBytes: this.allocatedVramBytes(),
      systemRamBytes,
      cpuRamCapBytes: this.getCpuRamCapBytes(),
      currentRssBytes: this.rssBytes(),
      allocatedRamBytes: this.allocatedRamBytes(),
      stageYieldMode: this.stageYieldMode,
      slots: [...this.slots.values()].map((s) => ({
        id: s.id,
        kind: s.kind,
        label: s.label,
        vramBytes: s.vramBytes,
        ramBytes: s.ramBytes,
        priority: s.priority,
        evictable: s.evictable,
        idleEvictMs: s.idleEvictMs,
        lastUsedAt: s.lastUsedAt,
      })),
      onnxSessions: this.onnxPool.list(),
      onnxPoolRamBytes: this.onnxPool.totalRamBytes(),
      onnxPoolMaxRamBytes: this.onnxPool.getMaxRamBytes(),
      sentinelPlane: this.sentinelPlane.snapshot(),
      thermalVramState: this.thermalPolicy.getState(),
      reflex: this.getReflexResourceStatus(),
      telemetryTruth: {
        configuredTargets: {
          vramTier: profile.tier,
          nominalVramBytes: Math.round(profile.nominalVramGb * GIB),
          estimatedPeakVramBytes: Math.round(profile.estimatedPeakVramGb * GIB),
          cpuRamCapBytes: this.getCpuRamCapBytes(),
          onnxPoolMaxRamBytes: this.onnxPool.getMaxRamBytes(),
          reflexMaxExtraVramBytes: REFLEX_MAX_EXTRA_VRAM_BYTES,
        },
        measuredPerformance: {
          totalVramBytes: hw && hw.totalVramBytes > 0 ? hw.totalVramBytes : null,
          vramMeasuredFromGpu: Boolean(hw && hw.totalVramBytes > 0),
          processRssBytes: this.rssBytes(),
          liveGpuTempC: this.lastThermalSnapshot?.primary?.temperatureC ?? null,
          liveGpuVramUsedBytes:
            this.lastThermalSnapshot?.primary !== undefined &&
            this.lastThermalSnapshot?.primary !== null
              ? Math.round(this.lastThermalSnapshot.primary.vramUsedMiB * MIB)
              : null,
          liveThermalSampledAtMs: this.lastThermalSnapshot?.sampledAtMs ?? null,
          trackedSlotVramEstimateBytes: this.allocatedVramBytes(),
          trackedSlotRamEstimateBytes: this.allocatedRamBytes(),
          trackedSlotBytesAreEstimates: true,
        },
      },
    };
  }

  /** Returns live telemetry for the explicit 0-VRAM `SentinelPlane`. */
  getSentinelPlaneSnapshot(): SentinelPlaneSnapshot {
    return this.sentinelPlane.snapshot();
  }

  /** Returns live telemetry for the Phase v5.1 Tier-1 0-VRAM `SentinelPlane`. */
  getTier1SentinelSnapshot(): Tier1SentinelStatusSnapshot {
    return this.tier1Sentinel.snapshot();
  }

  /**
   * Lazily admits the 0-VRAM tiled visual change detector onto `SentinelPlane` when an
   * explicit foreground co-working session starts (never called on default cold boot).
   */
  admitCoWorkingTiledDetectorSentinel(): SentinelPlaneSnapshot {
    this.sentinelPlane.registerWorkload({
      id: "sight-tiled-cowork-detector",
      label: "Sight Tiled Co-Working Change Detector (RAM-only)",
      backend: "deterministic-cpu",
      estimatedRamBytes: 4 * MIB,
      requestedVramBytes: 0,
    });
    return this.sentinelPlane.snapshot();
  }

  /**
   * Gates foreground co-working follow-up reads (`accessibility_read`, `cropped_ocr`, `full_vlm`)
   * triggered by the tiled visual change detector.
   *
   * Hard invariants:
   * - Never permits vision/OCR/capture during Hands-Off, vault lock, private windows, or
   *   protected Game Mode (`0` game-surface captures/inference).
   * - Never permits continuous idle desktop inference (requires explicit `sessionActive: true`
   *   and `idleDesktop !== true`).
   * - Forbids automatic full-screen VLM escalation from tiled visual change signals; prefers
   *   0-VRAM OS accessibility reads first, then CPU-RAM-capped cropped OCR.
   */
  evaluateCoWorkingVisionGate(req: CoWorkingVisionGateRequest): CoWorkingVisionGateDecision {
    const thermal = this.thermalPolicy.getDirective();

    if (req.handsOffOrLocked) {
      return {
        allowed: false,
        effectiveKind: "none",
        device: "denied",
        requiresVramBytes: 0,
        thermalState: thermal.state,
        reason: "Hands-Off or vault lock active: co-working visual follow-up denied.",
      };
    }

    if (req.privateWindow) {
      return {
        allowed: false,
        effectiveKind: "none",
        device: "denied",
        requiresVramBytes: 0,
        thermalState: thermal.state,
        reason: "Private or excluded window active: co-working visual follow-up denied.",
      };
    }

    if (req.gameActive) {
      return {
        allowed: false,
        effectiveKind: "none",
        device: "denied",
        requiresVramBytes: 0,
        thermalState: thermal.state,
        reason:
          "Protected Game Mode active: surface capture and vision inference suspended; use permitted external event streams only.",
      };
    }

    if (!req.sessionActive || req.idleDesktop) {
      return {
        allowed: false,
        effectiveKind: "none",
        device: "denied",
        requiresVramBytes: 0,
        thermalState: thermal.state,
        reason:
          "No active foreground co-working session (or desktop idle): continuous background vision inference is forbidden.",
      };
    }

    if (req.requestedKind === "full_vlm") {
      if (!req.explicitUserVlmRequest) {
        return {
          allowed: false,
          effectiveKind: "none",
          device: "denied",
          requiresVramBytes: 0,
          thermalState: thermal.state,
          reason:
            "Automatic full-screen VLM calls are forbidden on tiled visual changes; prefer accessibility read or cropped OCR.",
        };
      }
      if (thermal.yieldAuxiliaryOnnxAndVision || thermal.pauseDreamingAndMissions) {
        return {
          allowed: false,
          effectiveKind: "none",
          device: "denied",
          requiresVramBytes: 0,
          thermalState: thermal.state,
          reason: `GPU thermal/VRAM policy (${thermal.state}) forbids escalating co-working follow-up to full VLM.`,
        };
      }
      return {
        allowed: true,
        effectiveKind: "full_vlm",
        device: "cpu",
        requiresVramBytes: 0,
        thermalState: thermal.state,
        reason: "Explicit user-requested VLM escalation permitted under ResourceGovernor control.",
      };
    }

    if (req.requestedKind === "accessibility_read") {
      return {
        allowed: true,
        effectiveKind: "accessibility_read",
        device: "cpu",
        requiresVramBytes: 0,
        thermalState: thermal.state,
        reason: "OS/accessibility read permitted (0 VRAM, 0 model RAM).",
      };
    }

    // `cropped_ocr`: enforce thermal emergency pause and CPU RAM cap headroom.
    if (thermal.pauseDreamingAndMissions) {
      return {
        allowed: false,
        effectiveKind: "none",
        device: "denied",
        requiresVramBytes: 0,
        thermalState: thermal.state,
        reason:
          "GPU/thermal emergency_pause active: deferring cropped OCR follow-up to protect host responsiveness.",
      };
    }

    const ocrResident = this.onnxPool.list().some((s) => s.id === "ocr:ppocrv4");
    const neededRamBytes = ocrResident
      ? 0
      : Math.max(0, Math.round(req.estimatedRamBytes ?? 180 * MIB));
    if (neededRamBytes > 0) {
      const cpuRamCapBytes = this.getCpuRamCapBytes();
      const baselineRam = Math.max(this.rssBytes(), this.allocatedRamBytes());
      let reclaimableRam = 0;
      for (const s of this.onnxPool.list()) {
        if (s.activeUsers === 0 && s.estimatedRamBytes > 0) reclaimableRam += s.estimatedRamBytes;
      }
      for (const s of this.slots.values()) {
        if (s.evictable && s.priority < 50 && s.ramBytes > 0) reclaimableRam += s.ramBytes;
      }
      const availableRam = Math.max(0, cpuRamCapBytes - baselineRam + reclaimableRam);
      if (neededRamBytes > availableRam) {
        return {
          allowed: false,
          effectiveKind: "none",
          device: "denied",
          requiresVramBytes: 0,
          thermalState: thermal.state,
          reason: `CPU RAM cap (${(cpuRamCapBytes / GIB).toFixed(1)} GiB) lacks headroom for cropped OCR follow-up; prefer accessibility events.`,
        };
      }
    }

    return {
      allowed: true,
      effectiveKind: "cropped_ocr",
      device: "cpu",
      requiresVramBytes: 0,
      thermalState: thermal.state,
      reason: "Cropped OCR follow-up permitted on CPU (0 VRAM) within ResourceGovernor RAM cap.",
    };
  }

  /**
   * Idempotently admits Astra's always-on 0-VRAM CPU verification & perception sentinels
   * (`care-cpu-span-verifier`, `vigil-efsm`, `conformal-entropy-sentinel`) on the `SentinelPlane`
   * with strict `requestedVramBytes: 0` enforcement.
   */
  admitDefaultSentinels(): SentinelPlaneSnapshot {
    const defaults: readonly {
      id: string;
      label: string;
      backend: SentinelBackendKind;
      estimatedRamBytes: number;
    }[] = [
      {
        id: "care-cpu-span-verifier",
        label: "CARE + CpuSpanVerifier Runtime Truth Guard",
        backend: "deterministic-cpu",
        estimatedRamBytes: 12 * MIB,
      },
      {
        id: "vigil-efsm",
        label: "Vigil EFSM & ToolSequenceGuard Sentinel",
        backend: "deterministic-cpu",
        estimatedRamBytes: 8 * MIB,
      },
      {
        id: "conformal-entropy-sentinel",
        label: "Conformal Span-Entropy Calibration Sentinel",
        backend: "deterministic-cpu",
        estimatedRamBytes: 16 * MIB,
      },
    ];
    for (const item of defaults) {
      this.sentinelPlane.registerWorkload({ ...item, requestedVramBytes: 0 });
    }
    return this.sentinelPlane.snapshot();
  }

  /** Stops schedulers and disposes pooled ONNX sessions cleanly. */
  async dispose(): Promise<void> {
    this.stopIdleScheduler();
    await this.onnxPool.dispose();
    this.slots.clear();
    this.stageYieldMode = "none";
    this.stageYieldSavedVramBytes = 0;
    this.stageYieldedForSlotId = null;
    this.antiCheatHidLocked = false;
    this.reflexBrainDeferralUntilMs = 0;
    this.lastAntiCheatEvictAtMs = null;
    this.lastThermalSnapshot = null;
    this.thermalPolicy.reset(this.now());
  }

  private async evictSlotsForPressure(
    resource: "vram" | "ram",
    bytesToFree: number,
    requesterPriority: number,
    excludeIds: readonly string[],
  ): Promise<{ evictedIds: string[]; freedBytes: number }> {
    const exclude = new Set(excludeIds);
    const candidates = [...this.slots.values()]
      .filter((s) => {
        if (!s.evictable || exclude.has(s.id)) return false;
        if (s.priority >= requesterPriority) return false;
        return resource === "vram" ? s.vramBytes > 0 : s.ramBytes > 0;
      })
      .sort((a, b) => a.priority - b.priority || a.lastUsedAt - b.lastUsedAt);

    let freedBytes = 0;
    const evictedIds: string[] = [];
    for (const slot of candidates) {
      if (freedBytes >= bytesToFree) break;
      this.slots.delete(slot.id);
      try {
        await slot.onEvict?.(resource === "vram" ? "vram-pressure" : "ram-pressure");
      } catch {
        // Best-effort eviction.
      }
      evictedIds.push(slot.id);
      freedBytes += resource === "vram" ? slot.vramBytes : slot.ramBytes;
    }
    return { evictedIds, freedBytes };
  }
}

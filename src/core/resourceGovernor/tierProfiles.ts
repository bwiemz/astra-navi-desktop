import { totalmem } from "node:os";
import type {
  Qwen3OmniThinkerTierPolicy,
  VramBudgetProfileSetting,
  VramBudgetTierId,
  VramTierBudgetProfile,
} from "./types.ts";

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

/** Default per-invocation WebAssembly linear memory ceiling (`R-2`, 256 MiB). */
export const DEFAULT_WASM_MEMORY_CAP_BYTES = 256 * MIB;

/** Default bounded cooperative Brain prefill deferral window during active reflex bursts (ms). */
export const REFLEX_DEFAULT_BRAIN_DEFERRAL_MS = 1_500;
export const REFLEX_MAX_BRAIN_DEFERRAL_MS = 5_000;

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

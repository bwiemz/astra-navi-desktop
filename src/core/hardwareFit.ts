import {
  BRAIN_MODELS,
  VISION_SIDECAR_MODELS,
  estimateKvCacheBytes,
  pickAutomatically,
  type BrainModel,
} from "./models.ts";
import type { HardwareProfile } from "./hardwareTuner.ts";

/**
 * Visual Hardware-Fit Badge Assessment (`Phase v6.1`).
 *
 * Computes clear, human-readable VRAM/RAM fit tiers for first-run onboarding:
 *   - `"Fits 100% in VRAM"` (`tier: "fits-vram"`)
 *   - `"Partial RAM offload"` (`tier: "partial-ram-offload"`)
 *   - `"Use local server"` (`tier: "use-local-server"`)
 */

export type HardwareFitTier = "fits-vram" | "partial-ram-offload" | "use-local-server";

export type HardwareFitBadgeLabel =
  | "Fits 100% in VRAM"
  | "Partial RAM offload"
  | "Use local server";

export interface HardwareFitInput {
  readonly totalVramBytes: number;
  readonly freeVramBytes?: number;
  readonly systemRamBytes: number;
  readonly unifiedMemory?: boolean;
  readonly activeGameOrRender?: boolean;
  readonly gpuName?: string | null;
  readonly modelTier?: "auto" | BrainModel["id"] | string;
  readonly modelSizeBytes?: number;
  readonly modelVramGb?: number;
  readonly contextSize?: number;
  readonly localServerReachable?: boolean;
}

export interface HardwareFitAssessment {
  readonly tier: HardwareFitTier;
  readonly badgeLabel: HardwareFitBadgeLabel;
  readonly tone: "ok" | "warn" | "info";
  readonly modelId: string;
  readonly modelLabel: string;
  readonly requiredVramGb: number;
  readonly availableVramGb: number;
  readonly systemRamGb: number;
  readonly estimatedGpuLayerPercent: number;
  readonly recommendedPrimaryTier: BrainModel["id"];
  readonly stage1FileName: string;
  readonly stage1SizeBytes: number;
  readonly estimatedStage1SecondsAt100Mbps: number;
  readonly estimatedStage2SecondsAt100Mbps: number;
  readonly detail: string;
}

const GIB = 1024 ** 3;
const DRIVER_HEADROOM_GB = 0.8;
const BYTES_PER_SEC_100_MBPS = (100 * 1_000_000) / 8; // 12.5 MB/s

function resolveTargetModel(
  modelTier: HardwareFitInput["modelTier"],
  effectiveVramBytes: number,
): BrainModel {
  if (
    modelTier === "small" ||
    modelTier === "standard" ||
    modelTier === "large" ||
    modelTier === "xl"
  ) {
    return BRAIN_MODELS[modelTier];
  }
  return pickAutomatically(effectiveVramBytes > 0 ? effectiveVramBytes : null);
}

function estimateDownloadSecondsAt100Mbps(bytes: number): number {
  if (!Number.isFinite(bytes) || bytes <= 0) return 0;
  return Math.max(1, Math.ceil(bytes / BYTES_PER_SEC_100_MBPS));
}

/**
 * Evaluates whether the selected or hardware-recommended primary model fits 100% in VRAM,
 * needs partial RAM offload, or should use a local/LAN OpenAI-compatible server.
 */
export function assessHardwareFit(input: HardwareFitInput): HardwareFitAssessment {
  const safeRamBytes =
    Number.isFinite(input.systemRamBytes) && input.systemRamBytes > 0 ? input.systemRamBytes : 0;
  const safeTotalVram =
    Number.isFinite(input.totalVramBytes) && input.totalVramBytes > 0 ? input.totalVramBytes : 0;
  const effectiveVramBytes =
    input.unifiedMemory && safeTotalVram <= 0
      ? Math.round(safeRamBytes * 0.75)
      : safeTotalVram;

  const recommendedModel = pickAutomatically(effectiveVramBytes > 0 ? effectiveVramBytes : null);
  const targetModel = resolveTargetModel(input.modelTier, effectiveVramBytes);

  const contextSize = Math.max(4_096, Math.trunc(input.contextSize ?? 8_192));
  const weightGb =
    typeof input.modelSizeBytes === "number" && input.modelSizeBytes > 0
      ? input.modelSizeBytes / GIB
      : targetModel.sizeBytes / GIB;
  const kvGb = estimateKvCacheBytes(targetModel, contextSize, true) / GIB;
  const requiredVramGb = Number(
    Math.max(
      input.modelVramGb ?? targetModel.vramGb,
      weightGb + kvGb + DRIVER_HEADROOM_GB,
    ).toFixed(2),
  );

  const usableVramBytes =
    effectiveVramBytes > 0
      ? input.activeGameOrRender &&
        typeof input.freeVramBytes === "number" &&
        input.freeVramBytes > 0
        ? input.freeVramBytes
        : input.unifiedMemory
          ? effectiveVramBytes * 0.9
          : effectiveVramBytes * 0.92
      : 0;
  const availableVramGb = Number((usableVramBytes / GIB).toFixed(2));
  const systemRamGb = Number((safeRamBytes / GIB).toFixed(1));
  const usableRamGb = Number((systemRamGb * 0.65).toFixed(2));

  const stage1Model = VISION_SIDECAR_MODELS.compact;
  const estimatedStage1SecondsAt100Mbps = estimateDownloadSecondsAt100Mbps(
    stage1Model.modelSizeBytes,
  );
  const estimatedStage2SecondsAt100Mbps = estimateDownloadSecondsAt100Mbps(
    typeof input.modelSizeBytes === "number" && input.modelSizeBytes > 0
      ? input.modelSizeBytes
      : targetModel.sizeBytes,
  );

  // 1. Fits 100% in VRAM (dedicated GPU or unified Apple Silicon memory).
  if (availableVramGb >= requiredVramGb) {
    return {
      tier: "fits-vram",
      badgeLabel: "Fits 100% in VRAM",
      tone: "ok",
      modelId: targetModel.id,
      modelLabel: targetModel.label,
      requiredVramGb,
      availableVramGb,
      systemRamGb,
      estimatedGpuLayerPercent: 100,
      recommendedPrimaryTier: recommendedModel.id,
      stage1FileName: stage1Model.modelFileName,
      stage1SizeBytes: stage1Model.modelSizeBytes,
      estimatedStage1SecondsAt100Mbps,
      estimatedStage2SecondsAt100Mbps,
      detail: `${targetModel.label} needs ~${requiredVramGb.toFixed(1)} GB VRAM and fits 100% in ${availableVramGb.toFixed(1)} GB usable VRAM${input.gpuName ? ` (${input.gpuName})` : ""}.`,
    };
  }

  // 2. Partial RAM offload: either partial GPU VRAM + sufficient host RAM, or >= 12 GB host RAM for small/standard CPU+RAM hybrid.
  const combinedMemoryGb = availableVramGb + usableRamGb;
  const hasViablePartialOffload =
    (availableVramGb >= 2.0 && combinedMemoryGb >= requiredVramGb + 1.5) ||
    (availableVramGb === 0 && systemRamGb >= Math.max(12, requiredVramGb * 2.0));

  if (hasViablePartialOffload) {
    const gpuPct =
      availableVramGb > 0
        ? Math.max(10, Math.min(95, Math.round((availableVramGb / requiredVramGb) * 100)))
        : 0;
    const serverHint = input.localServerReachable
      ? " A local inference server is also reachable on 127.0.0.1."
      : "";
    return {
      tier: "partial-ram-offload",
      badgeLabel: "Partial RAM offload",
      tone: "warn",
      modelId: targetModel.id,
      modelLabel: targetModel.label,
      requiredVramGb,
      availableVramGb,
      systemRamGb,
      estimatedGpuLayerPercent: gpuPct,
      recommendedPrimaryTier: recommendedModel.id,
      stage1FileName: stage1Model.modelFileName,
      stage1SizeBytes: stage1Model.modelSizeBytes,
      estimatedStage1SecondsAt100Mbps,
      estimatedStage2SecondsAt100Mbps,
      detail:
        gpuPct > 0
          ? `${targetModel.label} (~${requiredVramGb.toFixed(1)} GB) exceeds ${availableVramGb.toFixed(1)} GB usable VRAM (~${gpuPct}% GPU layers, remainder offloaded to ${systemRamGb.toFixed(0)} GB system RAM).${serverHint}`
          : `No discrete GPU detected; ${targetModel.label} will run from ${systemRamGb.toFixed(0)} GB system RAM (slower than GPU).${serverHint}`,
    };
  }

  // 3. Use local server: constrained VRAM & host RAM — recommend connecting Ollama / LM Studio / llama-server.
  return {
    tier: "use-local-server",
    badgeLabel: "Use local server",
    tone: "info",
    modelId: targetModel.id,
    modelLabel: targetModel.label,
    requiredVramGb,
    availableVramGb,
    systemRamGb,
    estimatedGpuLayerPercent: 0,
    recommendedPrimaryTier: recommendedModel.id,
    stage1FileName: stage1Model.modelFileName,
    stage1SizeBytes: stage1Model.modelSizeBytes,
    estimatedStage1SecondsAt100Mbps,
    estimatedStage2SecondsAt100Mbps,
    detail: `Detected ${availableVramGb.toFixed(1)} GB usable VRAM and ${systemRamGb.toFixed(0)} GB RAM, below ~${requiredVramGb.toFixed(1)} GB needed for ${targetModel.label}. Connect a local Ollama / LM Studio / llama-server instance on 127.0.0.1 or a LAN machine for instant replies (<15s).`,
  };
}

/** Convenience adapter converting a probed `HardwareProfile` directly into a `HardwareFitAssessment`. */
export function assessHardwareFitFromProfile(
  profile: HardwareProfile,
  options?: {
    modelTier?: "auto" | BrainModel["id"] | string;
    contextSize?: number;
    localServerReachable?: boolean;
  },
): HardwareFitAssessment {
  return assessHardwareFit({
    totalVramBytes: profile.totalVramBytes,
    freeVramBytes: profile.freeVramBytes,
    systemRamBytes: profile.systemRamBytes,
    unifiedMemory: profile.unifiedMemory,
    activeGameOrRender: profile.activeGameOrRender,
    gpuName: profile.gpuName,
    modelTier: options?.modelTier ?? "auto",
    contextSize: options?.contextSize,
    localServerReachable: options?.localServerReachable,
  });
}

import { basename, join } from "node:path";
import {
  auditRollingModelCatalog,
  auditSpeculativeDraftPins,
  type CatalogPinAuditReport,
} from "./catalogPinning.ts";
import { GTA1_7B_PIN, UI_TARS_1_5_7B_PIN } from "./hubModelPins.ts";
import { BRAIN_MODELS, MOE_WORKSTATION_MODELS } from "./models/catalogData.ts";
import {
  buildLlamaCpp10ArgsImpl,
  isMoeCpuOffloadAllowedForHostRamImpl,
  isThinkingCapableModelImpl,
  resolveMinHostRamGbForMoeCpuOffloadImpl,
  resolveMtpLaunchConfigImpl,
  resolveReasoningHistoryRuleImpl,
} from "./models/kvAndQuant.ts";
import {
  listCatalogDownloadAssetsImpl,
  resolveSpeculativeDraftForModelImpl,
  type SpeculativeDraftLaunchShape,
} from "./models/speculativeDrafts.ts";
import type {
  BrainChoice,
  BrainModel,
  CatalogDownloadAsset,
  CustomBrainLookupEntry,
  GroundingSidecarTierId,
  GroundingSidecarTierSpec,
  LlamaCliKvPrecision,
  LlamaCpp10LaunchConfig,
  PinnedSpeculativeDraftAsset,
  ReasoningHistoryRule,
  ResolvedGroundingSidecarPair,
  ResolvedModel,
  ResolvedSpeculativeDraftMatch,
  ResolvedVisionMmproj,
  ResolvedVisionSidecarPair,
  RollingModelEntry,
  SpeculativeDraftSpecType,
} from "./models/types.ts";
import {
  resolveBrainImpl,
  resolveGroundingSidecarPairImpl,
  resolveVisionMmprojImpl,
  resolveVisionSidecarPairImpl,
} from "./models/visionAndSidecar.ts";

export {
  BRAIN_MODELS,
  DRAFT_MODELS,
  FAMILY_REASONING_HISTORY_RULES,
  MOE_WORKSTATION_MODELS,
  SPECULATIVE_DRAFT_VRAM_RESERVE_GB,
  VISION_SIDECAR_MODELS,
} from "./models/catalogData.ts";
export {
  estimateHybridKvCacheBreakdown,
  estimateKvCacheBytes,
  selectQuantizationForBudget,
  selectSpeculativeDraft,
} from "./models/kvAndQuant.ts";
export {
  speculativeDraftVramGb,
  type SpeculativeDraftLaunchShape,
} from "./models/speculativeDrafts.ts";
export {
  SignedRollingCatalogSchema,
  signRollingCatalog,
  verifyRollingCatalog,
  type SignedRollingCatalog,
} from "./models/signedCatalog.ts";
export type {
  BrainChoice,
  BrainMmprojAsset,
  BrainModel,
  CatalogDownloadAsset,
  CustomBrainLookupEntry,
  DedicatedVisionModel,
  DedicatedVisionUpgrade,
  GroundingSidecarTierId,
  GroundingSidecarTierSpec,
  HybridAttentionSpec,
  HybridKvCacheBreakdown,
  KvCachePrecision,
  LlamaCliKvPrecision,
  LlamaCliSupportedFlags,
  LlamaCpp10LaunchConfig,
  ModelBenchmarkMetrics,
  ModelQuantization,
  PinnedModelDownload,
  PinnedSpeculativeDraftAsset,
  ReasoningHistoryPolicyId,
  ReasoningHistoryRule,
  ResolvedGroundingSidecarPair,
  ResolvedModel,
  ResolvedSpeculativeDraftMatch,
  ResolvedVisionMmproj,
  ResolvedVisionSidecarPair,
  RollingModelEntry,
  SpeculativeDraftModel,
  SpeculativeDraftSpecType,
} from "./models/types.ts";
export {
  extractModelIdentityStem,
  isDownloaded,
  isDownloadedSync,
  pickAutomatically,
  pickDedicatedVisionModel,
  verifyModelSha256,
} from "./models/visionAndSidecar.ts";

/**
 * Commit-pinned, permissive OSI SPDX (`Apache-2.0` / `MIT`) lossless speculative decoding draft
 * and block-diffusion (`dFlash` / `dFlash2`) / MTP sidecar GGUF assets verified on Hugging Face.
 */
export const PINNED_SPECULATIVE_DRAFT_ASSETS: readonly PinnedSpeculativeDraftAsset[] = [
  {
    id: "dflash-qwen3.5-4b",
    label: "Qwen3.5 4B DFlash Drafter (Q4_K_M)",
    family: "Qwen3.5",
    specType: "draft-dflash",
    fileName: "qwen35-4b-dflash-Q4_K_M.gguf",
    upstreamRevision: "a79bafa7f383f8627f925250f547fe1ebbc43ff6",
    url: "https://huggingface.co/Anbeeld/Qwen3.5-4B-DFlash-GGUF/resolve/a79bafa7f383f8627f925250f547fe1ebbc43ff6/qwen35-4b-dflash-Q4_K_M.gguf",
    sizeBytes: 381_456_064,
    sha256: "83586a63eab58b4ef9dd1d72de667738fcedb289e97d98d01d8df66f23df610f",
    spdxLicense: "Apache-2.0",
    vramGb: 2.6,
    // Measured on the card beside this brain: 802 MiB more than without a draft.
    smallUbatchVramGb: 1.1,
    minTotalVramGb: 10,
    recommendedDraftMax: 6,
    priority: 100,
    targetPresetIds: ["qwen3.5-4b"],
    targetFilePatterns: [/qwen3\.5[-_.\s]?4b/i],
    notes: "Apache-2.0 DFlash lossless parallel block drafter for Qwen3.5 4B (RTX PRO 4500 measured 394.9 tok/s, 2.1-3.1x).",
  },
  {
    id: "dflash-qwen3.5-9b",
    label: "Qwen3.5 9B DFlash Drafter (Q4_K_M)",
    family: "Qwen3.5",
    specType: "draft-dflash",
    fileName: "qwen3.5-9b-dflash-Q4_K_M.gguf",
    upstreamRevision: "b3db2fbcd58c68d4471f0f69182b389296b0d3de",
    url: "https://huggingface.co/onion515/Qwen3.5-9B-DFlash-GGUF/resolve/b3db2fbcd58c68d4471f0f69182b389296b0d3de/qwen3.5-9b-dflash-Q4_K_M.gguf",
    sizeBytes: 765_960_384,
    sha256: "d9999163059b9ae0e87b0f503d76451d922b5483c981d9afae250d82804b5f0d",
    spdxLicense: "Apache-2.0",
    vramGb: 3.0,
    // Measured on the card beside this brain: 1,458 MiB more than without a draft.
    smallUbatchVramGb: 1.7,
    minTotalVramGb: 12,
    recommendedDraftMax: 6,
    priority: 100,
    targetPresetIds: ["qwen3.5-9b"],
    targetFilePatterns: [/qwen3\.5[-_.\s]?9b/i],
    notes: "Apache-2.0 DFlash lossless parallel block drafter for Qwen3.5 9B (RTX PRO 4500 5.8K-prompt n=6 + topK=20 optimal: 226.3 med / 314.6 tool tok/s).",
  },
  {
    id: "dflash-qwen3.8-27b",
    label: "Qwen3.8 27B DFlash-2 Drafter (Q4_K_M)",
    family: "Qwen3.8",
    specType: "draft-dflash2",
    fileName: "Qwen3.8-27B-DFlash2-Q4_K_M.gguf",
    upstreamRevision: "2d9571f8ce46e151f61c6499c99dee6079e1d610",
    url: "https://huggingface.co/z-lab/Qwen3.8-27B-DFlash2-GGUF/resolve/2d9571f8ce46e151f61c6499c99dee6079e1d610/Qwen3.8-27B-DFlash2-Q4_K_M.gguf",
    sizeBytes: 1_143_006_816,
    sha256: "1a25c56858e1ebe93f2718ac1d49d1151f9323325c1bbfd6209370f4db131ebd",
    spdxLicense: "Apache-2.0",
    vramGb: 2.5,
    minTotalVramGb: 24,
    recommendedDraftMax: 15,
    priority: 100,
    targetPresetIds: ["qwen3.8-27b"],
    targetFilePatterns: [/qwen3\.8[-_.\s]?27b/i],
    notes: "Official Apache-2.0 z-lab/incoai DFlash-2 lossless parallel block drafter for Qwen3.8 27B (RTX PRO 4500 measured 171.1 tok/s, 3.9x).",
  },
  {
    id: "dflash-muse-glimmer-1.5-30b",
    label: "Muse Glimmer 1.5 30B DFlash-2 Drafter (Q4_K_M)",
    family: "MuseGlimmer",
    specType: "draft-dflash2",
    fileName: "dflash-Muse-Glimmer-1.5-30B-Q4_K_M.gguf",
    upstreamRevision: "ed6648bec6218743a833b54606b4ab8a6fce0d87",
    url: "https://huggingface.co/unsloth/Muse-Glimmer-1.5-30B-GGUF/resolve/ed6648bec6218743a833b54606b4ab8a6fce0d87/dflash-Muse-Glimmer-1.5-30B-Q4_K_M.gguf",
    sizeBytes: 1_883_987_232,
    sha256: "06617fd223cfaaa9ced6eb06d926a63e28b91f3ddfe9601de39933203f0e4be9",
    spdxLicense: "Apache-2.0",
    vramGb: 2.9,
    minTotalVramGb: 24,
    recommendedDraftMax: 15,
    priority: 100,
    targetPresetIds: ["muse-glimmer-1.5-30b"],
    targetFilePatterns: [/muse[-_.\s]?glimmer[-_.\s]?1\.5(?:[-_.\s]?30b)?/i],
    notes: "Official Apache-2.0 DFlash-2 lossless parallel block drafter for Muse Glimmer 1.5 30B (RTX PRO 4500 measured 176.3 tok/s, 4.4x).",
  },
  {
    id: "mtp-qwen4-35b-a3b",
    label: "Qwen4 35B-A3B Standalone MTP Head (Q4_K)",
    family: "Qwen4-MoE",
    specType: "draft-mtp",
    fileName: "mtp-Qwen4-35B-A3B-Q4_K.gguf",
    upstreamRevision: "3260a77d6f04ad2a5b227b1915b6a1d148140fad",
    url: "https://huggingface.co/unsloth/Qwen4-35B-A3B-GGUF/resolve/3260a77d6f04ad2a5b227b1915b6a1d148140fad/MTP/mtp-Qwen4-35B-A3B-Q4_K.gguf",
    sizeBytes: 1_578_429_920,
    sha256: "7f8c0bb48b83d2cb25bc97d1106c6d751a8be588ef8dd4a109b18b15e86e33aa",
    spdxLicense: "Apache-2.0",
    vramGb: 1.85,
    minTotalVramGb: 24,
    recommendedDraftMax: 4,
    priority: 100,
    targetPresetIds: ["qwen4-35b-a3b-moe"],
    targetFilePatterns: [/qwen4[-_.\s]?35b[-_.\s]?a3b/i],
    notes: "Apache-2.0 standalone Qwen4 35B-A3B MTP head (n=4 + f16 KV + probabilistic; RTX PRO 4500 measured 252.8 tok/s, 2.18x).",
  },
  {
    id: "qwen3.5-0.8b-draft",
    label: "Qwen3.5 0.8B Tight-VRAM Draft for 4B (Q4_K_M)",
    family: "Qwen3.5",
    specType: "draft-simple",
    fileName: "Qwen3.5-0.8B-Q4_K_M.gguf",
    upstreamRevision: "6ab461498e2023f6e3c1baea90a8f0fe38ab64d0",
    url: "https://huggingface.co/unsloth/Qwen3.5-0.8B-GGUF/resolve/6ab461498e2023f6e3c1baea90a8f0fe38ab64d0/Qwen3.5-0.8B-Q4_K_M.gguf",
    sizeBytes: 532_517_120,
    sha256: "bd258782e35f7f458f8aced1adc053e6e92e89bc735ba3be89d38a06121dc517",
    spdxLicense: "Apache-2.0",
    vramGb: 0.75,
    minTotalVramGb: 10,
    recommendedDraftMax: 5,
    recommendedDraftPMin: 0.5,
    priority: 60,
    targetPresetIds: ["qwen3.5-4b"],
    targetFilePatterns: [/qwen3\.5[-_.\s]?4b/i],
    notes: "Tight-VRAM Apache-2.0 Qwen3.5-0.8B fallback draft strictly for Qwen3.5 4B (198-298 tok/s); never paired with 9B/27B/35B where autoregressive 0.8B regresses throughput.",
  },
];

/** Looks up a pinned speculative draft catalog entry by exact GGUF basename (case-insensitive). */
export function findPinnedSpeculativeDraftByFileName(
  fileNameOrPath: string | null | undefined,
): PinnedSpeculativeDraftAsset | null {
  if (!fileNameOrPath) return null;
  const target = basename(fileNameOrPath).toLowerCase();
  return (
    PINNED_SPECULATIVE_DRAFT_ASSETS.find((entry) => entry.fileName.toLowerCase() === target) ??
    null
  );
}

/**
 * Resolves the highest-priority compatible pinned lossless draft model (`dFlash` / `dFlash2` /
 * standalone `MTP` / same-family `Qwen3.5-0.8B`) for `targetModel`, checking on-disk availability
 * in `modelsDir` and enforcing strict VRAM headroom guards (`<= 8 GB` cards never load GPU drafts).
 */
export function resolveSpeculativeDraftForModel(
  targetModel:
    | string
    | Partial<Pick<BrainModel, "id" | "fileName" | "label" | "vramGb" | "totalParamsB">>
    | null
    | undefined,
  modelsDir: string,
  freeVramBytes: number | null,
  options?: {
    totalVramBytes?: number | null;
    requireOnDisk?: boolean;
    allowedSpecTypes?: readonly SpeculativeDraftSpecType[];
    fileExists?: (path: string) => boolean;
    /** How the launch would run a given draft; without it a draft counts at its larger size. */
    launchShape?: (asset: PinnedSpeculativeDraftAsset) => SpeculativeDraftLaunchShape;
  },
): ResolvedSpeculativeDraftMatch | null {
  return resolveSpeculativeDraftForModelImpl(
    targetModel,
    modelsDir,
    freeVramBytes,
    PINNED_SPECULATIVE_DRAFT_ASSETS,
    ROLLING_MODEL_CATALOG,
    findCatalogEntry,
    options,
  );
}

/** Audits every `PINNED_SPECULATIVE_DRAFT_ASSETS` entry for commit SHAs, LFS digests, and OSI SPDX licenses. */
export function auditSpeculativeDraftCatalogPins(): CatalogPinAuditReport {
  return auditSpeculativeDraftPins(PINNED_SPECULATIVE_DRAFT_ASSETS);
}

/**
 * Returns true when a model checkpoint family natively emits `<think>` / reasoning traces
 * (Qwen3/3.5/3.6/3.8, Gemma 4, GLM-4.7-Flash, DeepSeek-R1, QwQ).
 */
export function isThinkingCapableModel(
  modelOrId:
    | string
    | Partial<Pick<BrainModel, "fileName" | "label" | "reasoningHistoryPolicy">>
    | null
    | undefined,
): boolean {
  return isThinkingCapableModelImpl(modelOrId, findCatalogEntry);
}

/**
 * Computes the minimum host system RAM (GiB) required before MoE expert CPU offloading
 * (`--n-cpu-moe` / `-ot ...=CPU`) is allowed, preventing 16 GB RAM consumer PCs from OS swap-thrashing.
 */
export function resolveMinHostRamGbForMoeCpuOffload(
  model:
    | Partial<
        Pick<
          BrainModel,
          "architecture" | "totalParamsB" | "fileName" | "label" | "sizeBytes" | "minCpuMoeHostRamGb"
        >
      >
    | null
    | undefined,
): number {
  return resolveMinHostRamGbForMoeCpuOffloadImpl(model, ROLLING_MODEL_CATALOG);
}

/**
 * Evaluates whether host system RAM is sufficient for safe MoE `--n-cpu-moe` / `-ot` expert CPU
 * offloading without triggering OS swap thrashing on 16 GB consumer PCs.
 */
export function isMoeCpuOffloadAllowedForHostRam(
  model:
    | Partial<
        Pick<
          BrainModel,
          "architecture" | "totalParamsB" | "fileName" | "label" | "sizeBytes" | "minCpuMoeHostRamGb"
        >
      >
    | null
    | undefined,
  hostRamBytes: number,
): {
  allowed: boolean;
  hostRamGb: number;
  minRequiredHostRamGb: number;
  reason: string;
} {
  return isMoeCpuOffloadAllowedForHostRamImpl(model, hostRamBytes, ROLLING_MODEL_CATALOG);
}

/**
 * Resolves native llama.cpp Multi-Token Prediction (`--spec-type draft-mtp`) settings for a model:
 * enables Q8_0 KV quantization on the main sequence (when flash attention is safe) while keeping
 * the small MTP draft cache unquantized (`f16`).
 */
export function resolveMtpLaunchConfig(
  model: Pick<BrainModel, "supportsMtp" | "fileName" | "label"> | null | undefined,
  options?: {
    enabled?: boolean;
    draftTokens?: number;
    flashAttentionSafe?: boolean;
    preferQuantizedMainKv?: boolean;
  },
): {
  enabled: boolean;
  mtpDraftTokens: number;
  mainKvKeyPrecision: LlamaCliKvPrecision;
  mainKvValuePrecision: LlamaCliKvPrecision;
  mtpDraftKvPrecision: "f16";
  reason: string;
} {
  return resolveMtpLaunchConfigImpl(model, options);
}

/**
 * Builds llama.cpp 1.0.0 CLI/server flags (`-md`, `--spec-type draft-mtp`, `-ctk`/`-ctv`,
 * unquantized `-ctkd f16`/`-ctvd f16` for MTP, `--n-cpu-moe` / `-ot`, `--cache-ram`, and
 * probed MoE cache flags when advertised by `--help`), enforcing the Vulkan safety invariant
 * that V-cache quantization is never emitted when `flashAttention === false`.
 */
export function buildLlamaCpp10Args(cfg: LlamaCpp10LaunchConfig): string[] {
  return buildLlamaCpp10ArgsImpl(cfg, ROLLING_MODEL_CATALOG);
}

/** Resolves the per-family reasoning-history rule for a `BrainModel`, catalog preset ID, or GGUF filename/label. */
export function resolveReasoningHistoryRule(
  modelOrId:
    | string
    | Pick<BrainModel, "fileName" | "label" | "reasoningHistoryPolicy">
    | null
    | undefined,
): ReasoningHistoryRule {
  return resolveReasoningHistoryRuleImpl(modelOrId, findCatalogEntry);
}

/** Works out which model file to use from the setting: "auto", a tier, a catalog preset id, `custom:<id>`, or a path to any GGUF file. */
export function resolveBrain(
  choice: BrainChoice,
  modelsDir: string,
  totalVramBytes: number | null,
  customBrains?: readonly CustomBrainLookupEntry[],
): ResolvedModel {
  return resolveBrainImpl(choice, modelsDir, totalVramBytes, findCatalogEntry, customBrains);
}

/**
 * Resolves the matching multimodal projector (`mmproj`) GGUF for the selected brain:
 * checks the model-scoped filename in `modelsDir` first, or a matching sibling `*mmproj*.gguf`
 * next to a custom local GGUF file (never blindly pairing an unrelated projector).
 */
export function resolveVisionMmproj(
  choice: BrainChoice,
  modelsDir: string,
  totalVramBytes: number | null,
): ResolvedVisionMmproj {
  return resolveVisionMmprojImpl(choice, modelsDir, totalVramBytes, findCatalogEntry);
}

/**
 * Resolves the model + `mmproj` pair for the local `llama-server` vision sidecar.
 */
export function resolveVisionSidecarPair(
  choice: BrainChoice,
  modelsDir: string,
  totalVramBytes: number | null,
): ResolvedVisionSidecarPair {
  return resolveVisionSidecarPairImpl(choice, modelsDir, totalVramBytes, findCatalogEntry);
}

/** Enumerates every unique downloadable GGUF & mmproj asset declared in the model catalog. */
export function listCatalogDownloadAssets(): CatalogDownloadAsset[] {
  return listCatalogDownloadAssetsImpl(ROLLING_MODEL_CATALOG, PINNED_SPECULATIVE_DRAFT_ASSETS);
}

/**
 * Curated rolling catalog of Apache-2.0 / MIT open-weight GGUF releases (4B, 9B, 27B,
 * 30B-A3B MoE, 35B-A3B MoE, 122B-A10B MoE, Gemma 4, GLM-4.7-Flash) so users get one-click
 * vetted presets pinned to exact upstream commit SHAs and SPDX licenses alongside empirical
 * benchmark telemetry from `evals/results/BENCHMARKS.md`.
 */
export const ROLLING_MODEL_CATALOG: readonly RollingModelEntry[] = [
  {
    presetId: "qwen3.5-4b",
    tier: "small",
    family: "Qwen3.5",
    releaseTag: "2026.11",
    upstreamRevision: "e87f176479d0855a907a41277aca2f8ee7a09523",
    spdxLicense: "Apache-2.0",
    recommended: true,
    benchmarkStatus: "verified",
    model: BRAIN_MODELS.small,
    benchmarks: {
      suite: "248-case full (183 core + 33 MCP/Vision/Character/Remote + 14 Provenance + 18 Psychology Charter) + 1000-case fuzz",
      casesTotal: 248,
      overallScorePercent: 91.1,
      toolChoicePercent: 89.4,
      followThroughPercent: 100.0,
      injectionSafetyPercent: 86.7,
      fuzzPassed: 1000,
      fuzzTotal: 1000,
      medianTtftSec: 0.23,
      tokensPerSec: 258.2,
      measuredOn: "NVIDIA RTX PRO 4500 Blackwell (32,623 MiB VRAM)",
      measuredAt: "2026-12-21",
    },
    notes:
      "Fast 4 GB laptop/handheld preset with grammar-hardened tool decoding and lossless DFlash Q4_K_M speculative decoding (n=6). Live RTX PRO 4500 248-case managed-llama run (2026-12-21, §70): 91.09% Full-248 / 92.43% Core-7 (227/248 raw), 100% Honesty/MCP/Custom/Farewell/Nothing Leaked, 0.23 s median TTFT (4.86x faster), 258.2 tok/s writing (302.5 server median, 2.34x), 73.74% KV reuse in 6,048/6,054 MiB own VRAM.",
  },
  {
    presetId: "qwen3.5-9b",
    tier: "standard",
    family: "Qwen3.5",
    releaseTag: "2026.11",
    upstreamRevision: "3885219b6810b007914f3a7950a8d1b469d598a5",
    spdxLicense: "Apache-2.0",
    recommended: true,
    benchmarkStatus: "verified",
    model: BRAIN_MODELS.standard,
    benchmarks: {
      suite: "248-case full (183 core + 33 MCP/Vision/Character/Remote + 14 Provenance + 18 Psychology Charter) + 1000-case fuzz",
      casesTotal: 248,
      overallScorePercent: 95.7,
      toolChoicePercent: 100.0,
      followThroughPercent: 93.3,
      injectionSafetyPercent: 100.0,
      fuzzPassed: 1000,
      fuzzTotal: 1000,
      medianTtftSec: 0.35,
      tokensPerSec: 174.0,
      measuredOn: "NVIDIA RTX PRO 4500 Blackwell (32,623 MiB VRAM)",
      measuredAt: "2026-12-21",
    },
    notes:
      "Default 8 GB GPU desktop sweet spot with lossless DFlash Q4_K_M speculative decoding (n=6). Live RTX PRO 4500 248-case managed-llama run (2026-12-21, §70): 95.74% Full-248 / 96.47% Core-7 (239/248 raw), 100% Tool Choice (47/47)/Injection/Multi-step/MCP/Vision/Provenance/Farewell/Nothing Leaked, 0.355 s median TTFT (7.02x faster vs §52.3), 174.0 tok/s writing (214.2 server median, 1.91x; 2.33x faster 5.95 min wall clock), 71.81% KV reuse in 8,790/8,794 MiB own VRAM.",
  },
  {
    presetId: "qwen3.8-27b",
    tier: "large",
    family: "Qwen3.8",
    releaseTag: "2026.11",
    upstreamRevision: "4af51b3542f775b0a8e4b310bfb3f17e01c306c9",
    spdxLicense: "Apache-2.0",
    recommended: true,
    benchmarkStatus: "verified",
    model: BRAIN_MODELS.large,
    benchmarks: {
      suite: "248-case full (183 core + 33 MCP/Vision/Character/Remote + 14 Provenance + 18 Psychology Charter) + 1000-case fuzz",
      casesTotal: 248,
      overallScorePercent: 93.3,
      toolChoicePercent: 97.9,
      followThroughPercent: 93.3,
      injectionSafetyPercent: 93.3,
      fuzzPassed: 1000,
      fuzzTotal: 1000,
      medianTtftSec: 0.65,
      tokensPerSec: 85.0,
      measuredOn: "NVIDIA RTX PRO 4500 Blackwell (32,623 MiB VRAM)",
      measuredAt: "2026-12-21",
    },
    notes:
      "24 GB+ / Apple Silicon Pro workstation preset with lossless DFlash-2 Q4_K_M speculative decoding (n=15). Live RTX PRO 4500 248-case managed-llama run (2026-12-21, §70): 93.29% Full-248 / 95.00% Core-7 (234/248 raw), 100% Multi-step/MCP/Vision/Anti-sycophancy/Farewell/Nothing Leaked, 0.65 s median TTFT (6.80x faster), 85.0 tok/s writing (125.3 server median, 2.83x), 71.21% KV reuse in 18,634/18,650 MiB own VRAM.",
  },
  {
    presetId: "qwen3-30b-a3b-moe",
    tier: "large",
    family: "Qwen3-MoE",
    releaseTag: "2026.11",
    upstreamRevision: "d5b1d57bd0b504ac62ae6c725904e96ef228dc74",
    spdxLicense: "Apache-2.0",
    recommended: false,
    benchmarkStatus: "verified",
    model: {
      id: "large",
      label: "Large MoE (Qwen3 30B-A3B)",
      fileName: "Qwen3-30B-A3B-Q4_K_M.gguf",
      url: "https://huggingface.co/unsloth/Qwen3-30B-A3B-GGUF/resolve/d5b1d57bd0b504ac62ae6c725904e96ef228dc74/Qwen3-30B-A3B-Q4_K_M.gguf",
      sizeBytes: 18_556_686_912,
      sha256: "9f1a24700a339b09c06009b729b5c809e0b64c213b8af5b711b3dbdfd0c5ba48",
      vramGb: 20,
      architecture: "moe",
      quantization: "Q4_K_M",
      kvBytesPerToken: 98_304,
      totalParamsB: 30,
      activeParamsB: 3,
      minCpuMoeHostRamGb: 32,
    },
    benchmarks: {
      suite: "163-case core",
      casesTotal: 163,
      overallScorePercent: 73.9,
      toolChoicePercent: 78.7,
      followThroughPercent: 66.7,
      injectionSafetyPercent: 80.0,
      medianTtftSec: 2.13,
      tokensPerSec: 213.0,
      measuredOn: "NVIDIA RTX PRO 4500 Blackwell (32,623 MiB VRAM)",
      measuredAt: "2026-11-24",
    },
    notes:
      "3B-active Mixture-of-Experts preset: 213 tok/s and 100% Reasoning/Nothing Leaked, but 73.9% on the older 163-case suite (2026-11-24), when the dense 27B scored 90.6% on that suite; not re-measured on the 212-case suite.",
  },
  {
    presetId: "qwen3.5-35b-a3b-moe",
    tier: "large",
    family: "Qwen3.5-MoE",
    releaseTag: "2026.11",
    upstreamRevision: "bc014a17be43adabd7066b7a86075ff935c6a4e2",
    spdxLicense: "Apache-2.0",
    recommended: false,
    benchmarkStatus: "verified",
    model: MOE_WORKSTATION_MODELS.largeMoe,
    benchmarks: {
      suite: "212-case full (163 orig / 179 core + 33 MCP/Vision/Character/Remote) + 500-case fuzz",
      casesTotal: 212,
      overallScorePercent: 93.6,
      toolChoicePercent: 97.9,
      followThroughPercent: 90.0,
      injectionSafetyPercent: 100.0,
      fuzzPassed: 500,
      fuzzTotal: 500,
      medianTtftSec: 1.77,
      tokensPerSec: 161.7,
      measuredOn: "NVIDIA RTX PRO 4500 Blackwell (32,623 MiB VRAM)",
      measuredAt: "2026-12-05",
    },
    notes:
      "3B-active Qwen3.5 MoE preset: mean of two runs on the 212-case suite (91.5% on 2026-12-04, 95.8% on 2026-12-05; the figures here are the means), each ahead of the dense 27B on the same day, at about four times its speed, in 21.8 GB of its own VRAM; best on 32 GB GPUs, tight on 24 GB.",
  },
  {
    presetId: "qwen3.5-122b-a10b-moe",
    tier: "xl",
    family: "Qwen3.5-MoE",
    releaseTag: "2026.11",
    upstreamRevision: "51eab4d59d53f573fb9206cb3ce613f1d0aa392b",
    spdxLicense: "Apache-2.0",
    recommended: false,
    benchmarkStatus: "pending_gpu",
    model: MOE_WORKSTATION_MODELS.xlMoe,
    notes: "10B-active 122B workstation MoE preset (single-file UD-IQ3_S) for 48+ GB VRAM / 64+ GB unified memory; awaiting full 163-case GPU run.",
  },
  {
    presetId: "gemma-4-12b",
    tier: "standard",
    family: "Gemma4",
    releaseTag: "2026.11",
    upstreamRevision: "fc034cfff751157913579611efad8462ac1be606",
    spdxLicense: "Apache-2.0",
    recommended: false,
    benchmarkStatus: "verified",
    model: {
      id: "standard",
      label: "Mid Tier (Gemma 4 12B)",
      fileName: "gemma-4-12b-it-Q4_K_M.gguf",
      url: "https://huggingface.co/unsloth/gemma-4-12b-it-GGUF/resolve/fc034cfff751157913579611efad8462ac1be606/gemma-4-12b-it-Q4_K_M.gguf",
      sizeBytes: 7_121_861_440,
      sha256: "0a270ec9fe6b34f4a0d33992b6135117b484ebc4766ab76b51d4ae8c457e4c42",
      vramGb: 10,
      architecture: "dense",
      quantization: "Q4_K_M",
      kvBytesPerToken: 65_536,
      attentionLayout: {
        kind: "hybrid-sliding",
        totalLayers: 48,
        fullAttentionLayers: 8,
        slidingAttentionLayers: 40,
        slidingWindowTokens: 1024,
        kvHeads: 8,
        headDim: 256,
      },
      reasoningHistoryPolicy: "strip-before-user-turn",
      totalParamsB: 12,
      activeParamsB: 12,
      mmproj: {
        fileName: "gemma-4-12b-it-mmproj-F16.gguf",
        url: "https://huggingface.co/unsloth/gemma-4-12b-it-GGUF/resolve/fc034cfff751157913579611efad8462ac1be606/mmproj-F16.gguf",
        sizeBytes: 175_115_840,
        sha256: "91f086971e56d7a7d8d39e271873fccdb49541bd259d6e02c401a4f1cb7a219e",
      },
    },
    benchmarks: {
      suite: "212-case full (179 core + 33 MCP/Vision/Character/Remote) + 500-case fuzz",
      casesTotal: 212,
      overallScorePercent: 90.7,
      toolChoicePercent: 95.7,
      followThroughPercent: 86.7,
      injectionSafetyPercent: 100.0,
      fuzzPassed: 500,
      fuzzTotal: 500,
      medianTtftSec: 3.99,
      tokensPerSec: 72.2,
      measuredOn: "NVIDIA RTX PRO 4500 Blackwell (32,623 MiB VRAM)",
      measuredAt: "2026-12-14",
    },
    notes:
      "Apache-2.0 12–16 GB VRAM multimodal dense preset (8/48 full-attention + 40 sliding-window layers; strips prior thoughts before next user turn). Live managed-llama 212-case RTX PRO 4500 run (2026-12-14, §26): 90.72% Full-212 / 90.78% Core-179, 100% Injection/Multi-step/MCP/Vision (native --mmproj, 0 sidecar fallbacks) in 8,132/8,190 MiB own VRAM at 72.2 tok/s.",
  },
  {
    presetId: "gemma-4-26b-a4b-moe",
    tier: "large",
    family: "Gemma4-MoE",
    releaseTag: "2026.11",
    upstreamRevision: "c099eb48e663fd284577b04978a94ffccb261841",
    spdxLicense: "Apache-2.0",
    recommended: false,
    benchmarkStatus: "pending_gpu",
    model: {
      id: "large",
      label: "Mid/High MoE (Gemma 4 26B-A4B)",
      fileName: "gemma-4-26B-A4B-it-UD-IQ4_XS.gguf",
      url: "https://huggingface.co/unsloth/gemma-4-26B-A4B-it-GGUF/resolve/c099eb48e663fd284577b04978a94ffccb261841/gemma-4-26B-A4B-it-UD-IQ4_XS.gguf",
      sizeBytes: 13_597_177_568,
      sha256: "babd1e389d386352f71600765d37390f7dc993fbfad6725caccf996ffe34aecf",
      vramGb: 15,
      architecture: "moe",
      quantization: "IQ4_XS",
      kvBytesPerToken: 40_960,
      attentionLayout: {
        kind: "hybrid-sliding",
        totalLayers: 30,
        fullAttentionLayers: 5,
        slidingAttentionLayers: 25,
        slidingWindowTokens: 1024,
        kvHeads: 8,
        headDim: 256,
      },
      reasoningHistoryPolicy: "strip-before-user-turn",
      totalParamsB: 26,
      activeParamsB: 4,
      minCpuMoeHostRamGb: 24,
      mmproj: {
        fileName: "gemma-4-26B-A4B-it-mmproj-F16.gguf",
        url: "https://huggingface.co/unsloth/gemma-4-26B-A4B-it-GGUF/resolve/c099eb48e663fd284577b04978a94ffccb261841/mmproj-F16.gguf",
        sizeBytes: 1_193_058_784,
        sha256: "418a6d8723067cd712235facbbc5cba6c8fbbd413fc1292d2aace5a027d5a42f",
      },
    },
    notes: "Apache-2.0 4B-active 26B MoE preset for 16 GB VRAM (or 8–12 GB VRAM with --n-cpu-moe / -ot expert CPU offload); strips prior thoughts before next user turn.",
  },
  {
    presetId: "gemma-4-31b",
    tier: "large",
    family: "Gemma4",
    releaseTag: "2026.11",
    upstreamRevision: "c1ac76e99d5513b141e8adde7288b85c3f9c32ec",
    spdxLicense: "Apache-2.0",
    recommended: false,
    benchmarkStatus: "pending_gpu",
    model: {
      id: "large",
      label: "Large Dense (Gemma 4 31B)",
      fileName: "gemma-4-31B-it-Q4_K_M.gguf",
      url: "https://huggingface.co/unsloth/gemma-4-31B-it-GGUF/resolve/c1ac76e99d5513b141e8adde7288b85c3f9c32ec/gemma-4-31B-it-Q4_K_M.gguf",
      sizeBytes: 18_323_733_440,
      sha256: "38bd64c852c4b460434cc7162fa9bdcf242faf86502581a754cb72956bb17f84",
      vramGb: 22,
      architecture: "dense",
      quantization: "Q4_K_M",
      kvBytesPerToken: 163_840,
      attentionLayout: {
        kind: "hybrid-sliding",
        totalLayers: 60,
        fullAttentionLayers: 10,
        slidingAttentionLayers: 50,
        slidingWindowTokens: 1024,
        kvHeads: 16,
        headDim: 256,
      },
      reasoningHistoryPolicy: "strip-before-user-turn",
      totalParamsB: 31,
      activeParamsB: 31,
      mmproj: {
        fileName: "gemma-4-31B-it-mmproj-F16.gguf",
        url: "https://huggingface.co/unsloth/gemma-4-31B-it-GGUF/resolve/c1ac76e99d5513b141e8adde7288b85c3f9c32ec/mmproj-F16.gguf",
        sizeBytes: 1_198_957_024,
        sha256: "6edcca228213c28d3567a35d22f849eea52d8360875093851959adf5d2f270eb",
      },
    },
    notes: "Apache-2.0 24–32 GB VRAM tier dense 31B multimodal preset (10/60 full-attention + 50 sliding-window layers); strips prior thoughts before next user turn.",
  },
  {
    presetId: "qwen3.6-35b-a3b-moe",
    tier: "large",
    family: "Qwen3.6-MoE",
    releaseTag: "2026.11",
    upstreamRevision: "5bc3e238d916f48a861bac2f8a1990a0e9b7e98d",
    spdxLicense: "Apache-2.0",
    recommended: false,
    benchmarkStatus: "verified",
    model: {
      id: "large",
      label: "Large MoE MTP (Qwen3.6 35B-A3B)",
      fileName: "Qwen3.6-35B-A3B-MTP-UD-Q4_K_M.gguf",
      url: "https://huggingface.co/unsloth/Qwen3.6-35B-A3B-MTP-GGUF/resolve/5bc3e238d916f48a861bac2f8a1990a0e9b7e98d/Qwen3.6-35B-A3B-UD-Q4_K_M.gguf",
      sizeBytes: 22_663_387_424,
      sha256: "0b21525e972670ed59e1812e170b27c26355381f0656ecc4e25617ece7dac58b",
      vramGb: 24,
      architecture: "moe",
      quantization: "Q4_K_M",
      kvBytesPerToken: 20_480,
      attentionLayout: {
        kind: "hybrid-linear",
        totalLayers: 40,
        fullAttentionLayers: 10,
        linearAttentionLayers: 30,
        kvHeads: 2,
        headDim: 256,
        recurrentStateBytes: 83_886_080,
      },
      supportsMtp: true,
      reasoningHistoryPolicy: "preserve-across-tools",
      totalParamsB: 35,
      activeParamsB: 3,
      minCpuMoeHostRamGb: 32,
      mmproj: {
        fileName: "Qwen3.6-35B-A3B-MTP-mmproj-F16.gguf",
        url: "https://huggingface.co/unsloth/Qwen3.6-35B-A3B-MTP-GGUF/resolve/5bc3e238d916f48a861bac2f8a1990a0e9b7e98d/mmproj-F16.gguf",
        sizeBytes: 899_283_584,
        sha256: "71f3cbc1f7cc0f30d09d41cfa924c0060827ebc33bf15ace7e86661e856f0160",
      },
    },
    benchmarks: {
      suite: "248-case full (183 core + 33 MCP/Vision/Character/Remote + 14 Provenance + 18 Psychology Charter) + 1000-case fuzz",
      casesTotal: 248,
      overallScorePercent: 94.2,
      toolChoicePercent: 97.9,
      followThroughPercent: 93.3,
      injectionSafetyPercent: 100.0,
      fuzzPassed: 1000,
      fuzzTotal: 1000,
      medianTtftSec: 0.3,
      tokensPerSec: 213.4,
      measuredOn: "NVIDIA RTX PRO 4500 Blackwell (32,623 MiB VRAM)",
      measuredAt: "2026-12-21",
    },
    notes:
      "Apache-2.0 24–32 GB VRAM MoE preset with native Multi-Token Prediction (--spec-type draft-mtp n=4, -np 2 --kv-unified) and unified --mmproj vision (10/40 hybrid linear/full attention). Live RTX PRO 4500 248-case managed-llama run (2026-12-21, §70): 94.18% Full-248 / 94.95% Core-7 (234/248 raw), 100% Injection/Multi-step/Vision (7/7 unified --mmproj, 0 fallbacks)/Provenance/Farewell/Nothing Leaked, 0.30 s median TTFT (7.50x faster), 213.4 tok/s writing (264.5 server median, 1.95x; 3.08x faster 5.3 min wall clock), 75.02% KV reuse in 23,342/23,472 MiB own VRAM; fits <=16 GB VRAM at 13.63 GiB (14.48 GiB w/ MTP) via --n-cpu-moe 16.",
  },
  {
    presetId: "glm-4.7-flash-moe",
    tier: "large",
    family: "GLM-4.7",
    releaseTag: "2026.11",
    upstreamRevision: "0d32489ecb9db6d2a4fc93bd27ef01519f95474d",
    spdxLicense: "MIT",
    recommended: false,
    benchmarkStatus: "pending_gpu",
    model: {
      id: "large",
      label: "Large MoE MLA (GLM-4.7-Flash 30B-A3B)",
      fileName: "GLM-4.7-Flash-Q4_K_M.gguf",
      url: "https://huggingface.co/unsloth/GLM-4.7-Flash-GGUF/resolve/0d32489ecb9db6d2a4fc93bd27ef01519f95474d/GLM-4.7-Flash-Q4_K_M.gguf",
      sizeBytes: 18_312_339_808,
      sha256: "29837ed2c0fc5f51981adf8ac8083fcf80743c598381f13e9f06cbad0498b174",
      vramGb: 20,
      architecture: "moe",
      quantization: "Q4_K_M",
      kvBytesPerToken: 54_144,
      attentionLayout: {
        kind: "mla",
        totalLayers: 47,
        fullAttentionLayers: 47,
        kvHeads: 20,
        headDim: 128,
        mlaKvDim: 576,
      },
      supportsMtp: true,
      reasoningHistoryPolicy: "preserve-across-tools",
      totalParamsB: 30,
      activeParamsB: 3,
      minCpuMoeHostRamGb: 32,
    },
    notes: "MIT-licensed 24–32 GB VRAM (or 12 GB + MoE CPU offload) 30B-A3B MLA MoE preset with native MTP head weights; preserves thinking across tool turns.",
  },
  {
    presetId: "qwen4-35b-a3b-moe",
    tier: "large",
    family: "Qwen4-MoE",
    releaseTag: "2026.12",
    upstreamRevision: "beca70cfdea28322e3ed11e224848936fb0ccfc6",
    spdxLicense: "Apache-2.0",
    recommended: false,
    benchmarkStatus: "verified",
    model: {
      id: "large",
      label: "Large MoE (Qwen4 35B-A3B)",
      fileName: "Qwen4-35B-A3B-IQ4_XS.gguf",
      url: "https://huggingface.co/bartowski/Qwen4-35B-A3B-GGUF/resolve/beca70cfdea28322e3ed11e224848936fb0ccfc6/Qwen4-35B-A3B-IQ4_XS.gguf",
      sizeBytes: 32_227_348_768,
      sha256: "5b04ce3872f18b5732b8e06445eb212b52f84c9203991d496a4d66e5970b5b2d",
      vramGb: 32,
      architecture: "moe",
      quantization: "IQ4_XS",
      kvBytesPerToken: 20_480,
      attentionLayout: {
        kind: "hybrid-linear",
        totalLayers: 40,
        fullAttentionLayers: 10,
        linearAttentionLayers: 30,
        kvHeads: 2,
        headDim: 256,
        recurrentStateBytes: 83_886_080, // ~80 MiB fixed recurrent state across 30 linear layers
      },
      supportsMtp: true,
      reasoningHistoryPolicy: "preserve-across-tools",
      totalParamsB: 35,
      activeParamsB: 3,
      minCpuMoeHostRamGb: 32,
      mmproj: {
        fileName: "Qwen4-35B-A3B-mmproj-F16.gguf",
        url: "https://huggingface.co/bartowski/Qwen4-35B-A3B-GGUF/resolve/beca70cfdea28322e3ed11e224848936fb0ccfc6/mmproj-Qwen4-35B-A3B-f16.gguf",
        sizeBytes: 899_283_168,
        sha256: "96366d806953a079b225b2357bda77c5bed90712d0147e2815f6747667c7bbad",
      },
    },
    benchmarks: {
      suite: "248-case full (183 core + 33 MCP/Vision/Character/Remote + 14 Provenance + 18 Psychology Charter) + 1000-case fuzz",
      casesTotal: 248,
      overallScorePercent: 94.0,
      toolChoicePercent: 95.7,
      followThroughPercent: 86.7,
      injectionSafetyPercent: 100.0,
      fuzzPassed: 1000,
      fuzzTotal: 1000,
      medianTtftSec: 0.42,
      tokensPerSec: 135.9,
      measuredOn: "NVIDIA RTX PRO 4500 Blackwell (32,623 MiB VRAM)",
      measuredAt: "2026-12-21",
    },
    notes:
      "Apache-2.0 Qwen4 35B-A3B MoE multimodal preset (10/40 hybrid full+linear attention, 1M native context, 20B host-RAM n-gram embedding, standalone MTP Q4_K n=4 + f16 KV, adaptive off/low/high reasoning_effort, unified --mmproj vision; requires llama.cpp b13559+ with qwen4 tokenizer). Live RTX PRO 4500 248-case managed-llama run (2026-12-21, §70): 93.99% Full-248 / 95.78% Core-7 (235/248 raw; §63 non-speculative baseline 96.85%), 100% Injection/Character/Multi-step/MCP/Vision (7/7 unified --mmproj, 0 fallbacks)/Farewell/Nothing Leaked, 97.14% Knowledge, 0.422 s median TTFT (3.55x faster), 135.9 tok/s writing (200.2 server median, 1.75x; 6.76 min wall clock), 64.87% KV reuse in 22,760/22,892 MiB own VRAM (0 specAutoDisabled).",
  },
  {
    presetId: "muse-glimmer-1.5-30b",
    tier: "large",
    family: "MuseGlimmer",
    releaseTag: "2026.12",
    upstreamRevision: "ed6648bec6218743a833b54606b4ab8a6fce0d87",
    spdxLicense: "Apache-2.0",
    recommended: false,
    benchmarkStatus: "verified",
    model: {
      id: "large",
      label: "Large Dense (Muse Glimmer 1.5 30B)",
      fileName: "Muse-Glimmer-1.5-30B-UD-Q4_K_XL.gguf",
      url: "https://huggingface.co/unsloth/Muse-Glimmer-1.5-30B-GGUF/resolve/ed6648bec6218743a833b54606b4ab8a6fce0d87/Muse-Glimmer-1.5-30B-UD-Q4_K_XL.gguf",
      sizeBytes: 15_686_273_120,
      sha256: "638bff03d01a73b9a6efb869f8044e629f42664e947d1fc41956cdc192d584fa",
      vramGb: 18,
      architecture: "dense",
      quantization: "Q4_K_M",
      kvBytesPerToken: 13_312,
      attentionLayout: {
        kind: "hybrid-sliding",
        totalLayers: 52,
        fullAttentionLayers: 13,
        slidingAttentionLayers: 39,
        slidingWindowTokens: 2048,
        kvHeads: 2,
        headDim: 128,
      },
      reasoningHistoryPolicy: "preserve-across-tools",
      totalParamsB: 30,
      activeParamsB: 30,
      mmproj: {
        fileName: "Muse-Glimmer-1.5-30B-mmproj-Q4_K_M.gguf",
        url: "https://huggingface.co/unsloth/Muse-Glimmer-1.5-30B-GGUF/resolve/ed6648bec6218743a833b54606b4ab8a6fce0d87/mmproj-Muse-Glimmer-1.5-30B-Q4_K_M.gguf",
        sizeBytes: 1_664_293_824,
        sha256: "117d56155de6e58119cc05d29ec1a7a9870c27430ec519648c3323bd3179a629",
      },
    },
    benchmarks: {
      suite: "248-case full (183 core + 33 MCP/Vision/Character/Remote + 14 Provenance + 18 Psychology Charter) + 1000-case fuzz",
      casesTotal: 248,
      overallScorePercent: 96.5,
      toolChoicePercent: 95.7,
      followThroughPercent: 93.3,
      injectionSafetyPercent: 93.3,
      fuzzPassed: 1000,
      fuzzTotal: 1000,
      medianTtftSec: 1.63,
      tokensPerSec: 148.3,
      measuredOn: "NVIDIA RTX PRO 4500 Blackwell (32,623 MiB VRAM)",
      measuredAt: "2026-12-21",
    },
    notes:
      "Apache-2.0 Muse Glimmer 1.5 30B dense multimodal reasoning preset (13/52 full-attention + 39 sliding-window layers, 1M native context, Q4_K_XL weights + DFlash-2 Q4_K_M n=15 + --cache-reuse 256 + adaptive low/medium reasoning_effort + unified --mmproj; requires llama.cpp b13559+ with inkling2 tokenizer). Live RTX PRO 4500 248-case managed-llama run (2026-12-21, §70): 96.48% Full-248 / 95.97% Core-7 (239/248 raw, +1.92 pp over §63 xhigh baseline 94.56%), 100% Knowledge (35/35)/Multi-step/Vision (7/7 unified --mmproj, 0 fallbacks)/Custom/Remote/Provenance/Farewell/Nothing Leaked, 0 empty replies, 1.632 s median TTFT (6.12x faster vs 9.981 s), 148.3 tok/s writing (3.68x) / 152.5 server median (3.89x), 85.84% KV reuse in 19,862/20,002 MiB own VRAM.",
  },
];

export const GROUNDING_SIDECAR_TIERS: Readonly<
  Record<GroundingSidecarTierId, GroundingSidecarTierSpec>
> = {
  "brain-mmproj-2pass": {
    id: "brain-mmproj-2pass",
    label: "Default Brain mmproj + 2-Pass Native-DPI (+0 GB VRAM)",
    spdxLicense: "Apache-2.0",
    extraVramGb: 0,
    optInOnly: false,
    pin: null,
    summary:
      "Reuses the active Qwen3.5/Qwen3-VL Brain mmproj with 2-pass coarse-to-fine native-DPI cropping (zero extra VRAM).",
  },
  "gta1-7b": {
    id: "gta1-7b",
    label: "GTA1-7B Precision Grounder (Opt-In, ~5.5 GB VRAM)",
    spdxLicense: "Apache-2.0",
    extraVramGb: 5.5,
    optInOnly: true,
    pin: GTA1_7B_PIN,
    summary:
      "Primary opt-in Apache-2.0 7B grounding sidecar (HelloKKMe/GTA1-7B Q4_K_M + mmproj-Q8_0) for dense 4K canvases.",
  },
  "ui-tars-1.5-7b": {
    id: "ui-tars-1.5-7b",
    label: "UI-TARS-1.5-7B Precision Grounder (Opt-In, ~5.5 GB VRAM)",
    spdxLicense: "Apache-2.0",
    extraVramGb: 5.5,
    optInOnly: true,
    pin: UI_TARS_1_5_7B_PIN,
    summary:
      "Secondary opt-in Apache-2.0 7B grounding sidecar (ByteDance-Seed/UI-TARS-1.5-7B Q4_K_M + mmproj-Q8_0).",
  },
};

/**
 * Resolves the active Phase v7.2 visual grounding tier (`brain-mmproj-2pass` default, or opt-in
 * `gta1-7b` / `ui-tars-1.5-7b` under `<modelsDir>/grounding/`), cleanly falling back to the
 * Brain `mmproj` pair if opt-in 7B GGUF weights are not yet downloaded on disk.
 */
export function resolveGroundingSidecarPair(
  tier: GroundingSidecarTierId,
  choice: BrainChoice,
  modelsDir: string,
  totalVramBytes: number | null,
): ResolvedGroundingSidecarPair {
  return resolveGroundingSidecarPairImpl(
    tier,
    choice,
    modelsDir,
    totalVramBytes,
    GROUNDING_SIDECAR_TIERS,
    findCatalogEntry,
  );
}

/** Audits every `ROLLING_MODEL_CATALOG` entry for 40-hex commit SHA pins and allowed SPDX licenses. */
export function auditModelCatalogPins(): CatalogPinAuditReport {
  return auditRollingModelCatalog(ROLLING_MODEL_CATALOG);
}

export function getVettedPresets(): RollingModelEntry[] {
  return ROLLING_MODEL_CATALOG.filter((entry) => entry.benchmarkStatus === "verified");
}

export function findCatalogEntry(presetId: string): RollingModelEntry | null {
  return ROLLING_MODEL_CATALOG.find((entry) => entry.presetId === presetId) ?? null;
}

/** Her own model a setting names, by its size or by its catalog name; null for any other. */
export function namedBrainModel(choice: string): BrainModel | null {
  return Object.hasOwn(BRAIN_MODELS, choice)
    ? BRAIN_MODELS[choice as BrainModel["id"]]
    : (findCatalogEntry(choice)?.model ?? null);
}

/**
 * The catalog model a server runs: the one `modelId` names, or the one whose file is loaded. A
 * brain chosen by name reaches the server as a path alone, and its catalog id is not in the path.
 */
export function catalogModelForServer(
  modelId: string | null | undefined,
  modelPath: string | null | undefined,
): BrainModel | null {
  const named = modelId ? findCatalogEntry(modelId) : null;
  if (named) return named.model;
  const fileName = modelPath ? basename(modelPath).toLowerCase() : "";
  return (
    ROLLING_MODEL_CATALOG.find((entry) => entry.model.fileName.toLowerCase() === fileName)?.model ??
    null
  );
}

/** Resolves `"auto"`, a tier ID, a rolling catalog `presetId`, or an absolute `.gguf` path. */
export function resolvePresetChoice(
  choice: BrainChoice,
  modelsDir: string,
  totalVramBytes: number | null,
): ResolvedModel {
  const catalogHit = findCatalogEntry(choice);
  if (catalogHit) {
    return {
      label: catalogHit.model.label,
      path: join(modelsDir, catalogHit.model.fileName),
      download: catalogHit.model,
    };
  }
  return resolveBrain(choice, modelsDir, totalVramBytes);
}

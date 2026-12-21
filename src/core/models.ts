import { createHash, sign, timingSafeEqual, verify } from "node:crypto";
import { createReadStream, existsSync, readdirSync, statSync } from "node:fs";
import { stat } from "node:fs/promises";
import { basename, dirname, isAbsolute, join } from "node:path";
import { z } from "zod";
import {
  auditRollingModelCatalog,
  auditSpeculativeDraftPins,
  type AllowedDefaultSpdxLicense,
  type AllowedSpdxLicense,
  type CatalogPinAuditReport,
} from "./catalogPinning.ts";
import {
  GTA1_7B_PIN,
  UI_TARS_1_5_7B_PIN,
  type OptInGroundingModelPin,
} from "./hubModelPins.ts";

/**
 * The open-weight language models the assistant can think with. All are Apache-2.0
 * licensed, download from Hugging Face without an account, and run entirely on this
 * computer.
 */
export type ModelQuantization = "IQ3_S" | "IQ4_XS" | "Q4_K_M" | "Q5_K_M" | "Q6_K" | "Q8_0";

export type KvCachePrecision = "f16" | "f8_e4m3" | "q8_0" | "q4_0" | "tq4" | "tq3";

export type SpeculativeDraftSpecType =
  | "draft-simple"
  | "draft-dflash"
  | "draft-dflash2"
  | "draft-mtp";

export interface SpeculativeDraftModel {
  id: "qwen3.5-0.8b" | "qwen3.5-2b" | "qwen3.5-4b";
  family: "qwen3.5";
  fileName: string;
  vramGb: number;
  maxTargetParamsB: number;
  expectedSpeedup: number;
  specType?: SpeculativeDraftSpecType;
  upstreamRevision?: string;
  url?: string;
  sizeBytes?: number;
  sha256?: string;
  spdxLicense?: AllowedDefaultSpdxLicense;
  recommendedDraftMax?: number;
}

export const DRAFT_MODELS: readonly SpeculativeDraftModel[] = [
  {
    id: "qwen3.5-0.8b",
    family: "qwen3.5",
    fileName: "Qwen3.5-0.8B-Q4_K_M.gguf",
    vramGb: 0.75,
    maxTargetParamsB: 14,
    expectedSpeedup: 1.85,
    specType: "draft-simple",
    upstreamRevision: "6ab461498e2023f6e3c1baea90a8f0fe38ab64d0",
    url: "https://huggingface.co/unsloth/Qwen3.5-0.8B-GGUF/resolve/6ab461498e2023f6e3c1baea90a8f0fe38ab64d0/Qwen3.5-0.8B-Q4_K_M.gguf",
    sizeBytes: 532_517_120,
    sha256: "bd258782e35f7f458f8aced1adc053e6e92e89bc735ba3be89d38a06121dc517",
    spdxLicense: "Apache-2.0",
    recommendedDraftMax: 5,
  },
  {
    id: "qwen3.5-2b",
    family: "qwen3.5",
    fileName: "Qwen3.5-2B-Q4_K_M.gguf",
    vramGb: 1.55,
    maxTargetParamsB: 32,
    expectedSpeedup: 2.15,
    specType: "draft-simple",
    upstreamRevision: "f6d5376be1edb4d416d56da11e5397a961aca8ae",
    url: "https://huggingface.co/unsloth/Qwen3.5-2B-GGUF/resolve/f6d5376be1edb4d416d56da11e5397a961aca8ae/Qwen3.5-2B-Q4_K_M.gguf",
    sizeBytes: 1_280_835_840,
    sha256: "aaf42c8b7c3cab2bf3d69c355048d4a0ee9973d48f16c731c0520ee914699223",
    spdxLicense: "Apache-2.0",
    recommendedDraftMax: 5,
  },
  {
    id: "qwen3.5-4b",
    family: "qwen3.5",
    fileName: "Qwen3.5-4B-Q4_K_M.gguf",
    vramGb: 2.9,
    maxTargetParamsB: 120,
    expectedSpeedup: 2.4,
    specType: "draft-simple",
    upstreamRevision: "e87f176479d0855a907a41277aca2f8ee7a09523",
    url: "https://huggingface.co/unsloth/Qwen3.5-4B-GGUF/resolve/e87f176479d0855a907a41277aca2f8ee7a09523/Qwen3.5-4B-Q4_K_M.gguf",
    sizeBytes: 2_740_937_888,
    sha256: "00fe7986ff5f6b463e62455821146049db6f9313603938a70800d1fb69ef11a4",
    spdxLicense: "Apache-2.0",
    recommendedDraftMax: 5,
  },
];

export interface PinnedSpeculativeDraftAsset {
  readonly id: string;
  readonly label: string;
  readonly family: string;
  readonly specType: SpeculativeDraftSpecType;
  readonly fileName: string;
  readonly upstreamRevision: string;
  readonly url: string;
  readonly sizeBytes: number;
  readonly sha256: string;
  readonly spdxLicense: AllowedDefaultSpdxLicense;
  /** Approximate total GPU VRAM overhead (weights + draft KV + scratch) in GiB. */
  readonly vramGb: number;
  /** Minimum total GPU VRAM (GiB) required before auto-enabling this GPU draft asset (never <= 8 GB). */
  readonly minTotalVramGb: number;
  /** Recommended `--spec-draft-n-max` token lookahead for this lossless drafter. */
  readonly recommendedDraftMax: number;
  /** Optional greedy draft probability threshold (`--spec-draft-p-min`) when using autoregressive drafts. */
  readonly recommendedDraftPMin?: number;
  /** Priority rank (higher wins when multiple compatible verified drafts exist on disk). */
  readonly priority: number;
  /** Target model presetIds / filename patterns that share an exact lossless vocabulary with this draft. */
  readonly targetPresetIds: readonly string[];
  readonly targetFilePatterns: readonly RegExp[];
  readonly notes: string;
}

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

/** Minimum OS/compositor VRAM safety reserve (GiB) kept free before admitting a GPU draft model. */
export const SPECULATIVE_DRAFT_VRAM_RESERVE_GB = 1.5;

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

export interface ResolvedSpeculativeDraftMatch {
  readonly asset: PinnedSpeculativeDraftAsset;
  readonly draftPath: string;
  readonly onDisk: boolean;
  readonly fitsVram: boolean;
  readonly requiredFreeVramBytes: number;
  readonly specType: SpeculativeDraftSpecType;
  readonly recommendedDraftMax: number;
  readonly recommendedDraftPMin?: number;
  readonly expectedSha256: string;
  readonly reason: string;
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
  },
): ResolvedSpeculativeDraftMatch | null {
  if (!targetModel) return null;
  const exists = options?.fileExists ?? existsSync;
  const requireOnDisk = options?.requireOnDisk !== false;
  const allowedSet = options?.allowedSpecTypes ? new Set(options.allowedSpecTypes) : null;

  let presetId = "";
  let fileName: string;
  let label: string;
  let targetVramGb = 0;

  if (typeof targetModel === "string") {
    const hit = findCatalogEntry(targetModel) ?? findCatalogEntry(basename(targetModel));
    if (hit) {
      presetId = hit.presetId;
      fileName = hit.model.fileName;
      label = hit.model.label;
      targetVramGb = hit.model.vramGb;
    } else {
      fileName = basename(targetModel);
      label = targetModel;
    }
  } else {
    fileName = targetModel.fileName ? basename(targetModel.fileName) : "";
    label = targetModel.label ?? "";
    targetVramGb = targetModel.vramGb ?? 0;
    const hit =
      (fileName ? findCatalogEntry(fileName) : null) ??
      (fileName
        ? ROLLING_MODEL_CATALOG.find(
            (e) => e.model.fileName.toLowerCase() === fileName.toLowerCase(),
          ) ?? null
        : null);
    if (hit) {
      presetId = hit.presetId;
      if (!targetVramGb) targetVramGb = hit.model.vramGb;
    }
  }

  const haystack = `${presetId} ${fileName} ${label}`.trim();
  if (!haystack) return null;

  const totalVramGb =
    typeof options?.totalVramBytes === "number" &&
    Number.isFinite(options.totalVramBytes) &&
    options.totalVramBytes > 0
      ? options.totalVramBytes / MODELS_GIB
      : null;

  // Hard VRAM guard: <= 8 GB cards (<= 8.5 GiB) must NEVER load a GPU draft model (fall back to zero-VRAM ngram-mod).
  const tightEightGbCard = totalVramGb !== null && totalVramGb <= 8.5;

  const matching = PINNED_SPECULATIVE_DRAFT_ASSETS.filter((asset) => {
    if (allowedSet && !allowedSet.has(asset.specType)) return false;
    // Never pair a model with itself as its own draft!
    if (fileName && asset.fileName.toLowerCase() === fileName.toLowerCase()) return false;
    if (presetId && asset.targetPresetIds.includes(presetId)) return true;
    return asset.targetFilePatterns.some((re) => re.test(haystack));
  }).sort((a, b) => b.priority - a.priority || a.vramGb - b.vramGb);

  let bestUnavailable: ResolvedSpeculativeDraftMatch | null = null;

  for (const asset of matching) {
    const draftPath = join(modelsDir, asset.fileName);
    const onDisk = Boolean(modelsDir) && exists(draftPath);
    const requiredFreeVramBytes = Math.round(
      (asset.vramGb + SPECULATIVE_DRAFT_VRAM_RESERVE_GB) * MODELS_GIB,
    );
    const meetsTotalFloor =
      !tightEightGbCard &&
      (totalVramGb === null || totalVramGb >= asset.minTotalVramGb - 0.5) &&
      (freeVramBytes !== null ||
        totalVramGb === null ||
        targetVramGb <= 0 ||
        totalVramGb >= targetVramGb + asset.vramGb + 1.0);
    const meetsFreeBudget =
      freeVramBytes === null
        ? !tightEightGbCard && meetsTotalFloor
        : Number.isFinite(freeVramBytes) && freeVramBytes >= requiredFreeVramBytes;
    const fitsVram = meetsTotalFloor && meetsFreeBudget;

    const match: ResolvedSpeculativeDraftMatch = {
      asset,
      draftPath,
      onDisk,
      fitsVram,
      requiredFreeVramBytes,
      specType: asset.specType,
      recommendedDraftMax: asset.recommendedDraftMax,
      ...(asset.recommendedDraftPMin !== undefined
        ? { recommendedDraftPMin: asset.recommendedDraftPMin }
        : {}),
      expectedSha256: asset.sha256,
      reason: !fitsVram
        ? tightEightGbCard
          ? `Blocked GPU draft "${asset.id}": <= 8 GB VRAM card uses zero-VRAM ngram-mod fallback.`
          : `Insufficient free VRAM for "${asset.id}" (needs ${(requiredFreeVramBytes / MODELS_GIB).toFixed(2)} GiB free including ${SPECULATIVE_DRAFT_VRAM_RESERVE_GB.toFixed(1)} GiB reserve).`
        : onDisk
          ? `Matched verified on-disk ${asset.specType} draft "${asset.fileName}" (+${asset.vramGb.toFixed(2)} GiB VRAM).`
          : `Compatible ${asset.specType} draft "${asset.fileName}" not downloaded in modelsDir.`,
    };

    if (onDisk && fitsVram) {
      return match;
    }
    if (!bestUnavailable) {
      bestUnavailable = match;
    }
  }

  return requireOnDisk ? null : bestUnavailable;
}

/** Audits every `PINNED_SPECULATIVE_DRAFT_ASSETS` entry for commit SHAs, LFS digests, and OSI SPDX licenses. */
export function auditSpeculativeDraftCatalogPins(): CatalogPinAuditReport {
  return auditSpeculativeDraftPins(PINNED_SPECULATIVE_DRAFT_ASSETS);
}

const KV_PRECISION_FACTOR: Record<KvCachePrecision, number> = {
  f16: 1.0,
  q8_0: 0.55,
  f8_e4m3: 0.52,
  q4_0: 0.3,
  tq4: 0.28,
  tq3: 0.21,
};

export type ReasoningHistoryPolicyId =
  | "preserve-across-tools"
  | "strip-before-user-turn"
  | "default";

/** Per-model-family rules governing whether `<think>` / `thought` segments stay in chat history. */
export interface ReasoningHistoryRule {
  policy: ReasoningHistoryPolicyId;
  family: string;
  /** Preserve `thought` segments across multi-step tool-call turns within the active turn. */
  preserveThinkingDuringToolTurns: boolean;
  /** Keep completed prior turns' `thought` segments when the next user turn starts. */
  preservePriorTurnThoughtsOnNextUserTurn: boolean;
  notes: string;
}

/** Hybrid attention layout metadata used to compute exact KV-cache memory growth vs context length. */
export interface HybridAttentionSpec {
  /** Architecture class: uniform full attention, hybrid linear+full (Qwen3.5/3.6/3.8 DeltaNet), hybrid sliding+full (Gemma 4), or MLA (GLM-4.7-Flash). */
  kind: "full" | "hybrid-linear" | "hybrid-sliding" | "mla";
  totalLayers: number;
  /** Layers whose KV cache scales linearly with full context length (e.g. 16 of 64 on Qwen3.8-27B). */
  fullAttentionLayers: number;
  /** Recurrent/linear-attention layers with O(1) constant state independent of context length. */
  linearAttentionLayers?: number;
  /** Bounded sliding-window attention layers capped at `slidingWindowTokens`. */
  slidingAttentionLayers?: number;
  /** Sliding-window length in tokens when `slidingAttentionLayers > 0`. */
  slidingWindowTokens?: number;
  /** Number of KV heads per attention layer. */
  kvHeads?: number;
  /** Per-head dimension in elements. */
  headDim?: number;
  /** Constant-size recurrent state memory in bytes for linear-attention layers. */
  recurrentStateBytes?: number;
  /** Compressed Multi-Head Latent Attention KV dimension (`kv_lora_rank + qk_rope_head_dim`). */
  mlaKvDim?: number;
}

export interface HybridKvCacheBreakdown {
  totalBytes: number;
  fullAttentionBytes: number;
  boundedOrRecurrentBytes: number;
  effectiveBytesPerToken: number;
  naiveFullAttentionBytes: number;
  /** Ratio of full-attention layers to total layers (`1` for pure full attention, `0.25` for 16/64 Qwen3.8-27B). */
  fullAttentionRatio: number;
  /** Fraction of KV memory saved compared to naive all-layer full attention (`0..1`). */
  hybridSavingsRatio: number;
}

export interface BrainMmprojAsset {
  /** Model-scoped local filename so switching brain tiers never collides on `mmproj-F16.gguf`. */
  fileName: string;
  /** Pinned to a commit of the publisher's repository, so the bytes behind it cannot change. */
  url: string;
  sizeBytes: number;
  /** SHA-256 the publisher lists for this file at that commit (Hugging Face LFS object id). */
  sha256: string;
}

export interface BrainModel {
  id: "small" | "standard" | "large" | "xl";
  label: string;
  fileName: string;
  url: string;
  sizeBytes: number;
  /** Graphics memory it wants to run comfortably with its working context, in GB. */
  vramGb: number;
  architecture?: "dense" | "moe";
  quantization?: ModelQuantization;
  /** Approximate FP16 KV-cache bytes per token across full-attention layers (fallback when `attentionLayout` is absent). */
  kvBytesPerToken?: number;
  /** Structured hybrid linear/sliding/MLA attention geometry for exact long-context KV sizing. */
  attentionLayout?: HybridAttentionSpec;
  /** True when the checkpoint includes native Multi-Token Prediction (`--spec-type draft-mtp`) head weights. */
  supportsMtp?: boolean;
  /** Per-family reasoning-history retention policy (`Qwen3.8`/`GLM-4.7-Flash` vs `Gemma 4`). */
  reasoningHistoryPolicy?: ReasoningHistoryPolicyId;
  totalParamsB?: number;
  activeParamsB?: number;
  /** Minimum host CPU RAM (GiB) required before MoE expert CPU offload (`--n-cpu-moe` / `-ot`) is permitted. */
  minCpuMoeHostRamGb?: number;
  /**
   * SHA-256 the publisher lists for the file at the commit pinned in `url` (its Hugging Face
   * LFS object id). A download, or a file found at the model's path, is used only if it matches.
   */
  sha256: string;
  /** Matching multimodal projector (`mmproj`) GGUF for native vision via `llama-server`. */
  mmproj?: BrainMmprojAsset;
}

export const BRAIN_MODELS: Record<BrainModel["id"], BrainModel> = {
  small: {
    id: "small",
    label: "Small (Qwen3.5 4B)",
    fileName: "Qwen3.5-4B-Q4_K_M.gguf",
    url: "https://huggingface.co/unsloth/Qwen3.5-4B-GGUF/resolve/e87f176479d0855a907a41277aca2f8ee7a09523/Qwen3.5-4B-Q4_K_M.gguf",
    sizeBytes: 2_740_937_888,
    sha256: "00fe7986ff5f6b463e62455821146049db6f9313603938a70800d1fb69ef11a4",
    vramGb: 4,
    architecture: "dense",
    quantization: "Q4_K_M",
    kvBytesPerToken: 32_768,
    attentionLayout: {
      kind: "hybrid-linear",
      totalLayers: 32,
      fullAttentionLayers: 8,
      linearAttentionLayers: 24,
      kvHeads: 4,
      headDim: 256,
      recurrentStateBytes: 50_331_648, // ~48 MiB fixed DeltaNet recurrent state
    },
    reasoningHistoryPolicy: "preserve-across-tools",
    totalParamsB: 4,
    activeParamsB: 4,
    mmproj: {
      fileName: "Qwen3.5-4B-mmproj-F16.gguf",
      url: "https://huggingface.co/unsloth/Qwen3.5-4B-GGUF/resolve/e87f176479d0855a907a41277aca2f8ee7a09523/mmproj-F16.gguf",
      sizeBytes: 672_423_616,
      sha256: "cd88edcf8d031894960bb0c9c5b9b7e1fea6ebee02b9f7ce925a00d12891f864",
    },
  },
  standard: {
    id: "standard",
    label: "Standard (Qwen3.5 9B)",
    fileName: "Qwen3.5-9B-Q4_K_M.gguf",
    url: "https://huggingface.co/unsloth/Qwen3.5-9B-GGUF/resolve/3885219b6810b007914f3a7950a8d1b469d598a5/Qwen3.5-9B-Q4_K_M.gguf",
    sizeBytes: 5_680_522_464,
    sha256: "03b74727a860a56338e042c4420bb3f04b2fec5734175f4cb9fa853daf52b7e8",
    vramGb: 7,
    architecture: "dense",
    quantization: "Q4_K_M",
    kvBytesPerToken: 32_768,
    attentionLayout: {
      kind: "hybrid-linear",
      totalLayers: 32,
      fullAttentionLayers: 8,
      linearAttentionLayers: 24,
      kvHeads: 4,
      headDim: 256,
      recurrentStateBytes: 67_108_864, // ~64 MiB fixed DeltaNet recurrent state
    },
    reasoningHistoryPolicy: "preserve-across-tools",
    totalParamsB: 9,
    activeParamsB: 9,
    mmproj: {
      fileName: "Qwen3.5-9B-mmproj-F16.gguf",
      url: "https://huggingface.co/unsloth/Qwen3.5-9B-GGUF/resolve/3885219b6810b007914f3a7950a8d1b469d598a5/mmproj-F16.gguf",
      sizeBytes: 918_166_080,
      sha256: "f70dc3509053962b0d0d3ee8a7eacebf5d60aa560cad78254ae8698516ae029f",
    },
  },
  large: {
    id: "large",
    label: "Large (Qwen3.8 27B)",
    fileName: "Qwen3.8-27B-UD-Q4_K_M.gguf",
    url: "https://huggingface.co/unsloth/Qwen3.8-27B-GGUF/resolve/4af51b3542f775b0a8e4b310bfb3f17e01c306c9/Qwen3.8-27B-UD-Q4_K_M.gguf",
    sizeBytes: 16_564_259_744,
    sha256: "1bce504dfecd84153666928a41d8a66706f0158d3a317bc5196b72819d7dc529",
    vramGb: 19,
    architecture: "dense",
    quantization: "Q4_K_M",
    kvBytesPerToken: 65_536,
    attentionLayout: {
      kind: "hybrid-linear",
      totalLayers: 64,
      fullAttentionLayers: 16,
      linearAttentionLayers: 48,
      kvHeads: 4,
      headDim: 256,
      recurrentStateBytes: 134_217_728, // ~128 MiB fixed recurrent state across 48 linear layers
    },
    supportsMtp: true,
    reasoningHistoryPolicy: "preserve-across-tools",
    totalParamsB: 27,
    activeParamsB: 27,
    mmproj: {
      fileName: "Qwen3.8-27B-mmproj-F16.gguf",
      url: "https://huggingface.co/unsloth/Qwen3.8-27B-GGUF/resolve/4af51b3542f775b0a8e4b310bfb3f17e01c306c9/mmproj-F16.gguf",
      sizeBytes: 927_607_488,
      sha256: "cbb841a9ee0636b2ec172f5bb8df2ea8dfeb01e90fe7c6126581d662a0b4e43e",
    },
  },
  xl: {
    id: "xl",
    label: "Extra Large (Qwen3.5 122B-A10B MoE)",
    fileName: "Qwen3.5-122B-A10B-UD-IQ3_S.gguf",
    url: "https://huggingface.co/unsloth/Qwen3.5-122B-A10B-GGUF/resolve/51eab4d59d53f573fb9206cb3ce613f1d0aa392b/Qwen3.5-122B-A10B-UD-IQ3_S.gguf",
    sizeBytes: 46_556_959_936,
    sha256: "5e810f890244ce3e3699f1e9a3611fa6567a8f50123523a9fcf9bf4175d89947",
    vramGb: 48,
    architecture: "moe",
    quantization: "IQ3_S",
    kvBytesPerToken: 24_576,
    attentionLayout: {
      kind: "hybrid-linear",
      totalLayers: 48,
      fullAttentionLayers: 12,
      linearAttentionLayers: 36,
      kvHeads: 2,
      headDim: 256,
      recurrentStateBytes: 100_663_296, // ~96 MiB fixed recurrent state across 36 linear layers
    },
    reasoningHistoryPolicy: "preserve-across-tools",
    totalParamsB: 122,
    activeParamsB: 10,
    minCpuMoeHostRamGb: 64,
    mmproj: {
      fileName: "Qwen3.5-122B-A10B-mmproj-F16.gguf",
      url: "https://huggingface.co/unsloth/Qwen3.5-122B-A10B-GGUF/resolve/51eab4d59d53f573fb9206cb3ce613f1d0aa392b/mmproj-F16.gguf",
      sizeBytes: 908_724_960,
      sha256: "691af71bd41d437ce4a1d989f589c4b492237d702b33819ed8f897f9fae6e725",
    },
  },
};

/** Optional Mixture-of-Experts catalog entries (fast active-parameter inference on 24–48 GB GPUs). */
export const MOE_WORKSTATION_MODELS: Record<"largeMoe" | "xlMoe", BrainModel> = {
  largeMoe: {
    id: "large",
    label: "Large MoE (Qwen3.5 35B-A3B)",
    fileName: "Qwen3.5-35B-A3B-Q4_K_M.gguf",
    url: "https://huggingface.co/unsloth/Qwen3.5-35B-A3B-GGUF/resolve/bc014a17be43adabd7066b7a86075ff935c6a4e2/Qwen3.5-35B-A3B-Q4_K_M.gguf",
    sizeBytes: 22_016_023_168,
    sha256: "3b46d1066bc91cc2d613e3bc22ce691dd77e6f0d33c9060690d24ce6de494375",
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
      recurrentStateBytes: 83_886_080, // ~80 MiB fixed recurrent state across 30 linear layers
    },
    reasoningHistoryPolicy: "preserve-across-tools",
    totalParamsB: 35,
    activeParamsB: 3,
    minCpuMoeHostRamGb: 32,
    mmproj: {
      fileName: "Qwen3.5-35B-A3B-mmproj-F16.gguf",
      url: "https://huggingface.co/unsloth/Qwen3.5-35B-A3B-GGUF/resolve/bc014a17be43adabd7066b7a86075ff935c6a4e2/mmproj-F16.gguf",
      sizeBytes: 899_283_648,
      sha256: "a516ab92e8240da4734d68352bdfba84c16e830ee40010b8fac80d69c77272ff",
    },
  },
  xlMoe: {
    id: "xl",
    label: "Extra Large MoE (Qwen3.5 122B-A10B)",
    fileName: "Qwen3.5-122B-A10B-UD-IQ3_S.gguf",
    url: "https://huggingface.co/unsloth/Qwen3.5-122B-A10B-GGUF/resolve/51eab4d59d53f573fb9206cb3ce613f1d0aa392b/Qwen3.5-122B-A10B-UD-IQ3_S.gguf",
    sizeBytes: 46_556_959_936,
    sha256: "5e810f890244ce3e3699f1e9a3611fa6567a8f50123523a9fcf9bf4175d89947",
    vramGb: 48,
    architecture: "moe",
    quantization: "IQ3_S",
    kvBytesPerToken: 24_576,
    attentionLayout: {
      kind: "hybrid-linear",
      totalLayers: 48,
      fullAttentionLayers: 12,
      linearAttentionLayers: 36,
      kvHeads: 2,
      headDim: 256,
      recurrentStateBytes: 100_663_296,
    },
    reasoningHistoryPolicy: "preserve-across-tools",
    totalParamsB: 122,
    activeParamsB: 10,
    minCpuMoeHostRamGb: 64,
    mmproj: {
      fileName: "Qwen3.5-122B-A10B-mmproj-F16.gguf",
      url: "https://huggingface.co/unsloth/Qwen3.5-122B-A10B-GGUF/resolve/51eab4d59d53f573fb9206cb3ce613f1d0aa392b/mmproj-F16.gguf",
      sizeBytes: 908_724_960,
      sha256: "691af71bd41d437ce4a1d989f589c4b492237d702b33819ed8f897f9fae6e725",
    },
  },
};

const QUANT_MULTIPLIER: Record<ModelQuantization, number> = {
  Q8_0: 1.78,
  Q6_K: 1.42,
  Q5_K_M: 1.21,
  Q4_K_M: 1.0,
  IQ4_XS: 0.86,
  IQ3_S: 0.72,
};

const QUANT_PRECISION_ORDER: readonly ModelQuantization[] = [
  "Q8_0",
  "Q6_K",
  "Q5_K_M",
  "Q4_K_M",
  "IQ4_XS",
  "IQ3_S",
];

/**
 * Computes an exact KV-cache memory breakdown accounting for hybrid linear/full attention
 * (e.g. Qwen3.8-27B with 16/64 full-attention layers + 48 O(1) DeltaNet linear layers),
 * hybrid sliding-window attention (e.g. Gemma 4), and Multi-Head Latent Attention (GLM-4.7-Flash).
 */
export function estimateHybridKvCacheBreakdown(
  model: Pick<BrainModel, "kvBytesPerToken" | "attentionLayout">,
  contextSize: number,
  precision: KvCachePrecision = "f16",
): HybridKvCacheBreakdown {
  const safeCtx = Math.max(512, Math.trunc(contextSize));
  const factor = KV_PRECISION_FACTOR[precision];
  const layout = model.attentionLayout;

  if (!layout || layout.kind === "full") {
    const perTok = model.kvBytesPerToken ?? 98_304;
    const totalBytes = Math.round(perTok * safeCtx * factor);
    return {
      totalBytes,
      fullAttentionBytes: totalBytes,
      boundedOrRecurrentBytes: 0,
      effectiveBytesPerToken: Math.round(totalBytes / safeCtx),
      naiveFullAttentionBytes: totalBytes,
      fullAttentionRatio: 1,
      hybridSavingsRatio: 0,
    };
  }

  const totalLayers = Math.max(1, layout.totalLayers);
  const fullLayers = Math.max(0, Math.min(totalLayers, layout.fullAttentionLayers));
  const fullAttentionRatio = Number((fullLayers / totalLayers).toFixed(4));

  if (layout.kind === "mla") {
    const mlaDim = layout.mlaKvDim ?? 576;
    // Compressed latent KV per token (FP16 = 2 bytes per element) across all MLA layers.
    const fullAttentionBytes = Math.round(totalLayers * mlaDim * 2 * safeCtx * factor);
    const kvHeads = layout.kvHeads ?? 16;
    const headDim = layout.headDim ?? 128;
    const naiveFullAttentionBytes = Math.round(
      totalLayers * 2 * kvHeads * headDim * 2 * safeCtx * factor,
    );
    const hybridSavingsRatio =
      naiveFullAttentionBytes > 0
        ? Number(
            Math.max(0, 1 - fullAttentionBytes / naiveFullAttentionBytes).toFixed(4),
          )
        : 0;
    return {
      totalBytes: fullAttentionBytes,
      fullAttentionBytes,
      boundedOrRecurrentBytes: 0,
      effectiveBytesPerToken: Math.round(fullAttentionBytes / safeCtx),
      naiveFullAttentionBytes,
      fullAttentionRatio: 1,
      hybridSavingsRatio,
    };
  }

  const kvHeads = layout.kvHeads ?? 4;
  const headDim = layout.headDim ?? 256;
  // FP16 K + V = 2 tensors * kvHeads * headDim * 2 bytes/element per layer per token.
  const fp16BytesPerLayerPerToken = 2 * kvHeads * headDim * 2;
  const naiveFullAttentionBytes = Math.round(
    totalLayers * fp16BytesPerLayerPerToken * safeCtx * factor,
  );
  const fullAttentionBytes = Math.round(
    fullLayers * fp16BytesPerLayerPerToken * safeCtx * factor,
  );

  let boundedOrRecurrentBytes = 0;
  if (layout.kind === "hybrid-linear") {
    const linearLayers = layout.linearAttentionLayers ?? Math.max(0, totalLayers - fullLayers);
    // O(1) recurrent state is independent of context length (defaults to ~2.6 MiB/layer if unspecified).
    boundedOrRecurrentBytes =
      layout.recurrentStateBytes ?? Math.round(linearLayers * 2.6 * 1024 * 1024);
  } else if (layout.kind === "hybrid-sliding") {
    const slidingLayers = layout.slidingAttentionLayers ?? Math.max(0, totalLayers - fullLayers);
    const windowTokens = Math.min(safeCtx, Math.max(128, layout.slidingWindowTokens ?? 1024));
    boundedOrRecurrentBytes = Math.round(
      slidingLayers * fp16BytesPerLayerPerToken * windowTokens * factor,
    );
  }

  const totalBytes = fullAttentionBytes + boundedOrRecurrentBytes;
  const hybridSavingsRatio =
    naiveFullAttentionBytes > 0
      ? Number(Math.max(0, 1 - totalBytes / naiveFullAttentionBytes).toFixed(4))
      : 0;

  return {
    totalBytes,
    fullAttentionBytes,
    boundedOrRecurrentBytes,
    effectiveBytesPerToken: Math.round(totalBytes / safeCtx),
    naiveFullAttentionBytes,
    fullAttentionRatio,
    hybridSavingsRatio,
  };
}

/** Estimates working KV-cache memory in bytes for a model, context length, and precision/lean setting. */
export function estimateKvCacheBytes(
  model: BrainModel,
  contextSize: number,
  lean: boolean,
  precision?: KvCachePrecision,
): number {
  const resolved: KvCachePrecision = precision ?? (lean ? "q8_0" : "f16");
  return estimateHybridKvCacheBreakdown(model, contextSize, resolved).totalBytes;
}

/** Auto-pairs a same-family tiny draft model when spare VRAM allows speculative decoding (`-md`). */
export function selectSpeculativeDraft(
  targetModel: Pick<BrainModel, "id" | "totalParamsB" | "activeParamsB" | "vramGb">,
  spareVramGb: number,
): SpeculativeDraftModel | null {
  const paramsB = targetModel.totalParamsB ?? 4;
  if (paramsB < 8 || !Number.isFinite(spareVramGb)) return null;
  const usableSpare = spareVramGb - 1.5;
  // Empirically, drafts >25% of target VRAM (e.g. 4B on 9B) slow decode; cap draft ratio cleanly.
  const maxDraftVram = targetModel.vramGb * 0.25;
  if (usableSpare <= 0.75) return null;
  const candidates = DRAFT_MODELS.filter(
    (d) =>
      d.vramGb <= usableSpare &&
      d.vramGb <= maxDraftVram &&
      paramsB <= d.maxTargetParamsB * 2.5,
  ).sort((a, b) => b.expectedSpeedup - a.expectedSpeedup);
  return candidates[0] ?? null;
}

export type LlamaCliKvPrecision = "f16" | "f8_e4m3" | "q8_0" | "q4_0";

export interface LlamaCliSupportedFlags {
  /** Whether `llama-server --help` advertises `--cache-ram`. */
  cacheRam?: boolean;
  /**
   * Probed MoE host-cache size CLI flag actually advertised by `--help` (e.g. `"--moe-cache-mib"`),
   * or `null`/omitted when the binary does not advertise a MoE cache-size flag.
   */
  moeCacheSizeFlag?: string | null;
  /** Whether `llama-server --help` advertises `--moe-cache-cpu-share`. */
  moeCacheCpuShare?: boolean;
}

export interface LlamaCpp10LaunchConfig {
  modelPath: string;
  contextSize: number;
  draftModelPath?: string | null;
  /** Optional native Multi-Token Prediction (`--spec-type draft-mtp --spec-draft-n-max N`). */
  mtpDraftTokens?: number;
  /** Optional unified upstream `--spec-type` chain for MTP (e.g. `"draft-mtp,ngram-mod"`). */
  mtpSpecTypeChain?: "draft-mtp" | "draft-mtp,ngram-mod";
  /**
   * KV cache precision for the small MTP draft head. Defaults to `"f16"` (unquantized) when
   * `mtpDraftTokens >= 1` so Q8_0 KV quantization stays on the main sequence without degrading
   * MTP acceptance rate.
   */
  mtpDraftKvPrecision?: "f16";
  kvCachePrecision?: LlamaCliKvPrecision;
  /** Optional independent Key cache precision (overrides `kvCachePrecision` for `-ctk`). */
  kvCacheKeyPrecision?: LlamaCliKvPrecision;
  /** Optional independent Value cache precision (forced to `f16` when `flashAttention === false`). */
  kvCacheValuePrecision?: LlamaCliKvPrecision;
  /** Explicit prompt-cache RAM ceiling (`--cache-ram <MiB>`). */
  cacheRamMb?: number;
  moeCacheSizeMb?: number;
  moeCacheCpuShare?: number;
  /** Optional probed CLI flags from `llama-server --help`; unprobed MoE cache flags are never emitted. */
  supportedFlags?: LlamaCliSupportedFlags;
  /** Granular MoE expert CPU offloading (`--n-cpu-moe N`) for 8–12 GB VRAM cards. */
  moeCpuOffloadLayers?: number;
  /** Regex tensor override (`-ot ".ffn_.*_exps.=CPU"`) when offloading all routed MoE experts to CPU RAM. */
  moeTensorOverride?: string | null;
  /** Optional host system RAM in bytes used to enforce MoE `--n-cpu-moe` host-RAM swap-thrash guard. */
  hostRamBytes?: number;
  /** Optional model metadata/hint used alongside `hostRamBytes` for the MoE host-RAM guard. */
  modelMeta?: Partial<
    Pick<
      BrainModel,
      "architecture" | "totalParamsB" | "fileName" | "label" | "sizeBytes" | "minCpuMoeHostRamGb"
    >
  > | null;
  flashAttention?: boolean;
}

const MODELS_GIB = 1024 ** 3;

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
  if (!modelOrId) return false;
  if (typeof modelOrId !== "string") {
    if (
      modelOrId.reasoningHistoryPolicy === "preserve-across-tools" ||
      modelOrId.reasoningHistoryPolicy === "strip-before-user-turn"
    ) {
      return true;
    }
    return isThinkingCapableModel(`${modelOrId.fileName ?? ""} ${modelOrId.label ?? ""}`);
  }
  const catalogHit = findCatalogEntry(modelOrId);
  if (
    catalogHit?.model.reasoningHistoryPolicy === "preserve-across-tools" ||
    catalogHit?.model.reasoningHistoryPolicy === "strip-before-user-turn"
  ) {
    return true;
  }
  const norm = modelOrId.toLowerCase();
  return /qwen3(?:\.[568])?|qwen4|muse[-_.\s]?glimmer|gemma[-_.\s]?4|glm[-_.\s]?4\.7|deepseek[-_.\s]?r1|qwq|thinking/.test(
    norm,
  );
}

/**
 * Computes the minimum host system RAM (GiB) required before MoE expert CPU offloading
 * (`--n-cpu-moe` / `-ot ...=CPU`) is allowed, preventing 16 GB RAM consumer PCs from OS swap-thrashing:
 * - `>= 60B` MoE (e.g. `122B-A10B`): `>= 64 GiB` host RAM
 * - `>= 30B` MoE (e.g. `35B-A3B`, `Qwen3-Omni-30B-A3B`, `30B-A3B`, `GLM-4.7-Flash 30B-A3B`): `>= 32 GiB` host RAM
 * - `20B..29B` MoE (e.g. `Gemma 4 26B-A4B`): `>= 24 GiB` host RAM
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
  if (!model) return 24;
  if (
    typeof model.minCpuMoeHostRamGb === "number" &&
    Number.isFinite(model.minCpuMoeHostRamGb) &&
    model.minCpuMoeHostRamGb > 0
  ) {
    return Math.round(model.minCpuMoeHostRamGb);
  }
  const fileName = model.fileName;
  const catalogHit =
    (fileName
      ? ROLLING_MODEL_CATALOG.find(
          (entry) => entry.model.fileName.toLowerCase() === basename(fileName).toLowerCase(),
        )
      : undefined) ?? null;
  if (catalogHit?.model.minCpuMoeHostRamGb) {
    return catalogHit.model.minCpuMoeHostRamGb;
  }
  const text = `${model.fileName ?? ""} ${model.label ?? ""}`.toLowerCase();
  const paramsB = model.totalParamsB ?? catalogHit?.model.totalParamsB ?? 0;
  const sizeBytes = model.sizeBytes ?? catalogHit?.model.sizeBytes ?? 0;

  if (paramsB >= 60 || /(?:^|[^0-9])(?:70|72|120|122|235)b(?=$|[^a-z0-9])/i.test(text)) {
    return 64;
  }
  if (
    paramsB >= 30 ||
    /(?:35b[-_.\s]?a3b|30b[-_.\s]?a3b|qwen3[-_.\s]?omni[-_.\s]?30b|glm[-_.\s]?4\.7[-_.\s]?flash)/i.test(
      text,
    ) ||
    sizeBytes >= 16 * MODELS_GIB
  ) {
    return 32;
  }
  if (
    paramsB >= 20 ||
    /(?:gemma[-_.\s]?4[-_.\s]?26b|26b[-_.\s]?a4b)/i.test(text) ||
    sizeBytes >= 11 * MODELS_GIB
  ) {
    return 24;
  }
  return 24;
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
  const safeHostBytes = Number.isFinite(hostRamBytes) && hostRamBytes > 0 ? hostRamBytes : 0;
  const hostRamGb = Number((safeHostBytes / MODELS_GIB).toFixed(2));
  const minRequiredHostRamGb = resolveMinHostRamGbForMoeCpuOffload(model);
  // Allow tiny firmware-reserved rounding tolerance (e.g. 23.5 GiB reported on a 24 GB host,
  // 31.2 GiB reported on a 32 GB host) while strictly blocking 16 GB hosts (< 23 GiB) and
  // blocking 24 GB hosts (< 30.5 GiB) for 30B/35B MoE models.
  const thresholdGb = minRequiredHostRamGb - 1.0;
  const allowed = hostRamGb >= thresholdGb;
  const modelName = model?.label || model?.fileName || "MoE model";
  return {
    allowed,
    hostRamGb,
    minRequiredHostRamGb,
    reason: allowed
      ? `Host RAM (${hostRamGb.toFixed(1)} GiB) satisfies >= ${minRequiredHostRamGb} GB requirement for ${modelName} MoE CPU offload.`
      : `Blocked MoE expert CPU offload for ${modelName}: host RAM (${hostRamGb.toFixed(1)} GiB) is below the strict >= ${minRequiredHostRamGb} GB floor required to prevent swap thrashing.`,
  };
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
  const flashSafe = options?.flashAttentionSafe !== false;
  const preferQuantKv = options?.preferQuantizedMainKv !== false;
  const modelTag = `${model?.fileName ?? ""} ${model?.label ?? ""}`;
  const isQwen4 = /qwen4[-_.\s]?35b/i.test(modelTag);
  const isQwen36 = /qwen3\.6[-_.\s]?35b/i.test(modelTag);
  const modelSupports =
    model?.supportsMtp === true ||
    /(?:^|[-_])mtp(?:[-_.]|$)|qwen3\.6-35b-a3b|qwen3\.8-27b|qwen4[-_.\s]?35b|glm-4\.7-flash/i.test(
      modelTag,
    );
  const enabled =
    options?.enabled === false
      ? false
      : options?.enabled === true
        ? true
        : modelSupports;

  const defaultMtpTokens = isQwen4 ? 2 : isQwen36 ? 4 : 3;
  const mtpDraftTokens = enabled
    ? Math.min(8, Math.max(1, Math.trunc(options?.draftTokens ?? defaultMtpTokens)))
    : 0;
  const mainKvKeyPrecision: LlamaCliKvPrecision = preferQuantKv ? "q8_0" : "f16";
  // Never quantize V cache when Flash Attention is unavailable (prevents Vulkan crash).
  const mainKvValuePrecision: LlamaCliKvPrecision =
    preferQuantKv && flashSafe ? "q8_0" : "f16";

  const reason = enabled
    ? `Native MTP enabled (--spec-type draft-mtp, n_max=${mtpDraftTokens}); main sequence KV=${mainKvKeyPrecision}/${mainKvValuePrecision}, MTP draft KV=f16 (unquantized).`
    : "Native MTP disabled (model checkpoint does not advertise MTP head weights or MTP disabled by policy).";

  return {
    enabled,
    mtpDraftTokens,
    mainKvKeyPrecision,
    mainKvValuePrecision,
    mtpDraftKvPrecision: "f16",
    reason,
  };
}

/**
 * Builds llama.cpp 1.0.0 CLI/server flags (`-md`, `--spec-type draft-mtp`, `-ctk`/`-ctv`,
 * unquantized `-ctkd f16`/`-ctvd f16` for MTP, `--n-cpu-moe` / `-ot`, `--cache-ram`, and
 * probed MoE cache flags when advertised by `--help`), enforcing the Vulkan safety invariant
 * that V-cache quantization is never emitted when `flashAttention === false`.
 */
export function buildLlamaCpp10Args(cfg: LlamaCpp10LaunchConfig): string[] {
  const args: string[] = [
    "-m",
    cfg.modelPath,
    "-c",
    String(Math.max(512, Math.trunc(cfg.contextSize))),
  ];
  const flashOn = cfg.flashAttention !== false;
  if (flashOn) {
    args.push("-fa", "on");
  } else {
    args.push("-fa", "off");
  }

  const mtpActive = typeof cfg.mtpDraftTokens === "number" && cfg.mtpDraftTokens >= 1;
  if (mtpActive) {
    const nMax = Math.min(8, Math.max(1, Math.trunc(cfg.mtpDraftTokens as number)));
    const specValue = cfg.mtpSpecTypeChain ?? "draft-mtp";
    args.push("--spec-type", specValue, "--spec-draft-n-max", String(nMax), "-np", "1");
  } else if (cfg.draftModelPath) {
    args.push("-md", cfg.draftModelPath);
  }

  const keyType: LlamaCliKvPrecision = cfg.kvCacheKeyPrecision ?? cfg.kvCachePrecision ?? "f16";
  const requestedValType: LlamaCliKvPrecision =
    cfg.kvCacheValuePrecision ?? cfg.kvCachePrecision ?? "f16";
  // Hard guard: llama.cpp aborts with "V cache quantization requires flash_attn" when FA is off.
  const valType: LlamaCliKvPrecision = flashOn ? requestedValType : "f16";

  if (keyType !== "f16" || valType !== "f16") {
    args.push("-ctk", keyType, "-ctv", valType);
  }
  if (mtpActive) {
    // Keep the small MTP draft KV cache unquantized (f16) even when the main sequence uses q8_0.
    const draftKv = cfg.mtpDraftKvPrecision ?? "f16";
    args.push("--cache-type-k-draft", draftKv, "--cache-type-v-draft", draftKv);
  }

  const allowMoeOffload =
    cfg.hostRamBytes === undefined
      ? true
      : isMoeCpuOffloadAllowedForHostRam(
          cfg.modelMeta ?? { fileName: cfg.modelPath, label: basename(cfg.modelPath) },
          cfg.hostRamBytes,
        ).allowed;

  if (allowMoeOffload) {
    if (typeof cfg.moeTensorOverride === "string" && cfg.moeTensorOverride.trim() !== "") {
      args.push("-ot", cfg.moeTensorOverride.trim());
    } else if (typeof cfg.moeCpuOffloadLayers === "number" && cfg.moeCpuOffloadLayers >= 1) {
      args.push("--n-cpu-moe", String(Math.trunc(cfg.moeCpuOffloadLayers)));
    }
  }

  if (
    typeof cfg.cacheRamMb === "number" &&
    Number.isFinite(cfg.cacheRamMb) &&
    cfg.cacheRamMb >= 0 &&
    cfg.supportedFlags?.cacheRam !== false
  ) {
    args.push("--cache-ram", String(Math.round(cfg.cacheRamMb)));
  }

  const moeCacheFlag = cfg.supportedFlags?.moeCacheSizeFlag?.trim() || null;
  if (
    moeCacheFlag &&
    /^--[a-z0-9-]+$/i.test(moeCacheFlag) &&
    typeof cfg.moeCacheSizeMb === "number" &&
    cfg.moeCacheSizeMb > 0
  ) {
    args.push(moeCacheFlag, String(Math.round(cfg.moeCacheSizeMb)));
  }
  if (
    cfg.supportedFlags?.moeCacheCpuShare === true &&
    typeof cfg.moeCacheCpuShare === "number" &&
    cfg.moeCacheCpuShare > 0 &&
    cfg.moeCacheCpuShare <= 1
  ) {
    args.push("--moe-cache-cpu-share", cfg.moeCacheCpuShare.toFixed(2));
  }
  return args;
}

/** Per-family reasoning-history retention policies for multi-turn chat and tool-calling loops. */
export const FAMILY_REASONING_HISTORY_RULES: Record<
  ReasoningHistoryPolicyId,
  ReasoningHistoryRule
> = {
  "preserve-across-tools": {
    policy: "preserve-across-tools",
    family: "Qwen3.5/3.6/3.8 & GLM-4.7-Flash",
    preserveThinkingDuringToolTurns: true,
    preservePriorTurnThoughtsOnNextUserTurn: true,
    notes:
      "Preserves thinking blocks across interleaved tool-calling turns and subsequent turns per Qwen3.8 / GLM-4.7 reasoning templates.",
  },
  "strip-before-user-turn": {
    policy: "strip-before-user-turn",
    family: "Gemma 4",
    preserveThinkingDuringToolTurns: true,
    preservePriorTurnThoughtsOnNextUserTurn: false,
    notes:
      "Strips prior completed turns' thought segments before the next user turn while preserving thoughts during an active tool-call turn per Gemma 4 spec.",
  },
  default: {
    policy: "default",
    family: "Generic",
    preserveThinkingDuringToolTurns: true,
    preservePriorTurnThoughtsOnNextUserTurn: false,
    notes:
      "Conservative default: preserves thoughts inside active tool loops and strips completed prior thoughts before the next user turn.",
  },
};

/** Resolves the per-family reasoning-history rule for a `BrainModel`, catalog preset ID, or GGUF filename/label. */
export function resolveReasoningHistoryRule(
  modelOrId:
    | string
    | Pick<BrainModel, "fileName" | "label" | "reasoningHistoryPolicy">
    | null
    | undefined,
): ReasoningHistoryRule {
  if (!modelOrId) return FAMILY_REASONING_HISTORY_RULES.default;
  if (typeof modelOrId !== "string") {
    if (modelOrId.reasoningHistoryPolicy) {
      return FAMILY_REASONING_HISTORY_RULES[modelOrId.reasoningHistoryPolicy];
    }
    const text = `${modelOrId.fileName} ${modelOrId.label}`;
    return resolveReasoningHistoryRule(text);
  }
  const catalogHit = findCatalogEntry(modelOrId);
  if (catalogHit?.model.reasoningHistoryPolicy) {
    return FAMILY_REASONING_HISTORY_RULES[catalogHit.model.reasoningHistoryPolicy];
  }
  const norm = modelOrId.toLowerCase();
  if (/gemma[-_.\s]?4/.test(norm)) {
    return FAMILY_REASONING_HISTORY_RULES["strip-before-user-turn"];
  }
  if (/qwen3\.[568]|qwen4|muse[-_.\s]?glimmer|glm[-_.\s]?4\.7/.test(norm)) {
    return FAMILY_REASONING_HISTORY_RULES["preserve-across-tools"];
  }
  return FAMILY_REASONING_HISTORY_RULES.default;
}

/**
 * Picks the highest quantization precision for `model` whose weight + KV cache + 0.8 GB driver
 * margin fit inside `availableVramGb`. Lower-bandwidth devices avoid oversized Q8_0 weights.
 */
export function selectQuantizationForBudget(
  model: BrainModel,
  availableVramGb: number,
  contextSize = 16_384,
  memoryBandwidthGbps?: number,
): { quantization: ModelQuantization; weightGb: number; kvGb: number; lean: boolean; fits: boolean } {
  const GIB = 1024 ** 3;
  const baseWeightGb = model.sizeBytes / GIB;
  const baseMult = QUANT_MULTIPLIER[model.quantization ?? "Q4_K_M"];
  const normalizedBaseGb = baseWeightGb / baseMult;
  const overheadGb = 0.8;

  for (const lean of [false, true]) {
    const kvGb = estimateKvCacheBytes(model, contextSize, lean) / GIB;
    for (const quant of QUANT_PRECISION_ORDER) {
      // On slow memory buses, skip Q8_0 for large models so token latency stays interactive.
      if (
        quant === "Q8_0" &&
        memoryBandwidthGbps !== undefined &&
        memoryBandwidthGbps < 450 &&
        (model.activeParamsB ?? model.vramGb) >= 9
      ) {
        continue;
      }
      const weightGb = normalizedBaseGb * QUANT_MULTIPLIER[quant];
      if (weightGb + kvGb + overheadGb <= availableVramGb) {
        return { quantization: quant, weightGb, kvGb, lean, fits: true };
      }
    }
  }

  const fallbackQuant = model.quantization ?? "IQ4_XS";
  const weightGb = normalizedBaseGb * QUANT_MULTIPLIER[fallbackQuant];
  const kvGb = estimateKvCacheBytes(model, Math.min(8192, contextSize), true) / GIB;
  return {
    quantization: fallbackQuant,
    weightGb,
    kvGb,
    lean: true,
    fits: weightGb + kvGb + 0.5 <= availableVramGb,
  };
}

export type BrainChoice = "auto" | BrainModel["id"] | string;

/**
 * "auto" picks the tier that runs comfortably beside the OS compositor, 3D WebGL stage,
 * and dedicated vision sidecar without hitting VRAM OOM cliffs or unprompted 22 GB downloads:
 * - < 10 GiB (including 8 GB GPUs): `small` (4B Q4_K_M, ~3.8 GiB — fixes the 9B 8.1+ GiB OOM cliff)
 * - 10–21.9 GiB (12 GB and 16 GB primary target): `standard` (9B Q4_K_M, ~6.0 GiB)
 * - 22–55.9 GiB (24–32 GB workstation cards): `large` (27B Q4_K_M, ~18.0 GiB w/ hybrid Q8_0 KV;
 *   `qwen3.5-35b-a3b-moe` remains available as an explicit opt-in preset)
 * - >= 56 GiB (64–192 GB+ enterprise): `xl` (122B-A10B MoE)
 */
export function pickAutomatically(totalVramBytes: number | null): BrainModel {
  const vramGb = (totalVramBytes ?? 0) / 1024 ** 3;
  if (vramGb >= 56) return BRAIN_MODELS.xl;
  if (vramGb >= 22) return BRAIN_MODELS.large;
  if (vramGb >= 10) return BRAIN_MODELS.standard;
  return BRAIN_MODELS.small;
}

export interface CustomBrainLookupEntry {
  id: string;
  label: string;
  kind: "huggingface-gguf" | "local-gguf" | "enterprise-openai";
  localPath?: string;
}

export interface ResolvedModel {
  label: string;
  path: string;
  /** Present when the file may need downloading first. */
  download: BrainModel | null;
}

/** Works out which model file to use from the setting: "auto", a tier, a catalog preset id, `custom:<id>`, or a path to any GGUF file. */
export function resolveBrain(
  choice: BrainChoice,
  modelsDir: string,
  totalVramBytes: number | null,
  customBrains?: readonly CustomBrainLookupEntry[],
): ResolvedModel {
  if (choice !== "auto" && !(choice in BRAIN_MODELS)) {
    if (choice.startsWith("custom:") && customBrains) {
      const customId = choice.slice("custom:".length);
      const customHit = customBrains.find(
        (entry) =>
          entry.id === customId &&
          (entry.kind === "huggingface-gguf" || entry.kind === "local-gguf") &&
          typeof entry.localPath === "string" &&
          entry.localPath.length > 0,
      );
      if (customHit?.localPath) {
        return {
          label: customHit.label,
          path: customHit.localPath,
          download: null,
        };
      }
    }
    const catalogHit = findCatalogEntry(choice);
    if (catalogHit) {
      return {
        label: catalogHit.model.label,
        path: join(modelsDir, catalogHit.model.fileName),
        download: catalogHit.model,
      };
    }
    if (!isAbsolute(choice) || !choice.toLowerCase().endsWith(".gguf")) {
      throw new Error(
        `The "brain" setting "${choice}" is not one of auto, small, standard, large, xl, a catalog preset, custom:<id>, or a full path to a .gguf file.`,
      );
    }
    return { label: choice.split("/").pop() ?? choice, path: choice, download: null };
  }
  const model =
    choice === "auto"
      ? pickAutomatically(totalVramBytes)
      : BRAIN_MODELS[choice as BrainModel["id"]];
  return { label: model.label, path: join(modelsDir, model.fileName), download: model };
}

export async function isDownloaded(model: ResolvedModel): Promise<boolean> {
  try {
    const info = await stat(model.path);
    // A file much smaller than expected is a download that was cut off.
    return info.isFile() && (!model.download || info.size >= model.download.sizeBytes * 0.98);
  } catch {
    return false;
  }
}

/** `isDownloaded`, answered at once: for a check that must not wait, such as routing a turn. */
export function isDownloadedSync(model: ResolvedModel): boolean {
  try {
    const info = statSync(model.path);
    return info.isFile() && (!model.download || info.size >= model.download.sizeBytes * 0.98);
  } catch {
    return false;
  }
}

export interface ResolvedVisionMmproj {
  modelLabel: string;
  modelPath: string;
  /** The pinned SHA-256 of the brain file at `modelPath` when it is a catalog model, else null. */
  modelSha256: string | null;
  mmprojPath: string | null;
  download: BrainMmprojAsset | null;
  downloaded: boolean;
}

export interface DedicatedVisionModel {
  id: "qwen3.5-0.8b-vl" | "qwen3.5-2b-vl";
  label: string;
  modelFileName: string;
  modelUrl: string;
  modelSizeBytes: number;
  /** SHA-256 the publisher lists for the model file at the commit pinned in `modelUrl`. */
  modelSha256: string;
  mmproj: BrainMmprojAsset;
  /** Approximate combined VRAM in GB (weights + projector + context) so it runs alongside the brain. */
  vramGb: number;
}

/**
 * Small dedicated vision models for the `llama-server` sidecar (~1.1–1.9 GB on disk) so
 * mid-chat `look_at_screen` runs quickly on GPU while the main 9B/27B brain stays loaded,
 * instead of loading a second full copy of the brain.
 */
export const VISION_SIDECAR_MODELS: Record<"compact" | "standard", DedicatedVisionModel> = {
  compact: {
    id: "qwen3.5-0.8b-vl",
    label: "Qwen3.5 0.8B Vision",
    modelFileName: "Qwen3.5-0.8B-Q4_K_M.gguf",
    modelUrl:
      "https://huggingface.co/unsloth/Qwen3.5-0.8B-GGUF/resolve/6ab461498e2023f6e3c1baea90a8f0fe38ab64d0/Qwen3.5-0.8B-Q4_K_M.gguf",
    modelSizeBytes: 532_517_120,
    modelSha256: "bd258782e35f7f458f8aced1adc053e6e92e89bc735ba3be89d38a06121dc517",
    mmproj: {
      fileName: "Qwen3.5-0.8B-mmproj-F16.gguf",
      url: "https://huggingface.co/unsloth/Qwen3.5-0.8B-GGUF/resolve/6ab461498e2023f6e3c1baea90a8f0fe38ab64d0/mmproj-F16.gguf",
      sizeBytes: 204_987_232,
      sha256: "56e4c6cfe73b0c82e3e82bc518d7591997e61d81f723fc41a586f4fa69ea2453",
    },
    vramGb: 1.5,
  },
  standard: {
    id: "qwen3.5-2b-vl",
    label: "Qwen3.5 2B Vision",
    modelFileName: "Qwen3.5-2B-Q4_K_M.gguf",
    modelUrl:
      "https://huggingface.co/unsloth/Qwen3.5-2B-GGUF/resolve/f6d5376be1edb4d416d56da11e5397a961aca8ae/Qwen3.5-2B-Q4_K_M.gguf",
    modelSizeBytes: 1_280_835_840,
    modelSha256: "aaf42c8b7c3cab2bf3d69c355048d4a0ee9973d48f16c731c0520ee914699223",
    mmproj: {
      fileName: "Qwen3.5-2B-mmproj-F16.gguf",
      url: "https://huggingface.co/unsloth/Qwen3.5-2B-GGUF/resolve/f6d5376be1edb4d416d56da11e5397a961aca8ae/mmproj-F16.gguf",
      sizeBytes: 668_227_264,
      sha256: "7035e9cb8d7c6a9681d07eef9a364783e86ea4cd73faab2eabb4f43a101830c7",
    },
    vramGb: 2.3,
  },
};

export function pickDedicatedVisionModel(totalVramBytes: number | null): DedicatedVisionModel {
  const vramGb = (totalVramBytes ?? 0) / 1024 ** 3;
  // On 10+ GB cards, Qwen3.5-2B sits comfortably beside a loaded 9B brain; on 8 GB or unknown, use 0.8B.
  return vramGb >= 10 ? VISION_SIDECAR_MODELS.standard : VISION_SIDECAR_MODELS.compact;
}

/** A model file the app may download: where from, how big, and the publisher's SHA-256. */
export interface PinnedModelDownload {
  fileName: string;
  url: string;
  sizeBytes: number;
  sha256: string;
}

export interface DedicatedVisionUpgrade {
  label: string;
  modelPath: string;
  modelDownload: PinnedModelDownload;
  modelReady: boolean;
  mmprojPath: string;
  mmprojDownload: BrainMmprojAsset;
  mmprojReady: boolean;
  missingBytes: number;
}

export interface ResolvedVisionSidecarPair {
  source: "dedicated" | "brain";
  modelLabel: string;
  modelPath: string;
  modelDownload: PinnedModelDownload | null;
  /** The pinned SHA-256 of the file at `modelPath` when it is a catalog file, else null. */
  modelSha256: string | null;
  modelReady: boolean;
  mmprojPath: string | null;
  mmprojDownload: BrainMmprojAsset | null;
  mmprojReady: boolean;
  ready: boolean;
  /** Present when running on a legacy brain projector so Settings can offer one-click switch to the compact dedicated vision model. */
  recommendedUpgrade: DedicatedVisionUpgrade | null;
}

/**
 * Extracts a normalized model-family + parameter-size identity stem from a `.gguf` filename
 * so sibling `mmproj` pairing matches the exact model (e.g. `Qwen3.5-4B-Q4_K_M.gguf` <->
 * `Qwen3.5-4B-mmproj-F16.gguf`, `custom-vl.gguf` <-> `custom-mmproj-f16.gguf`) without falsely
 * pairing `Qwen3-14B.gguf` with `Qwen3.5-4B-mmproj-F16.gguf`.
 */
export function extractModelIdentityStem(fileName: string): string {
  let stem = basename(fileName).replace(/\.gguf$/i, "").toLowerCase();
  // Strip multi-part split GGUF shard suffixes (e.g. `-00001-of-00004`).
  stem = stem.replace(/-\d{2,5}-of-\d{2,5}$/, "");
  // Support projector-first naming such as `mmproj-my-model-f16.gguf`.
  stem = stem.replace(/^mmproj[-_]/, "");
  // Iteratively strip trailing mmproj, quantization, precision, and chat/vl suffixes.
  const trailingRe =
    /(?:[-_.]mmproj(?:[-_.][a-z0-9_]+)?|[-_.](?:ud[-_.])?(?:i?q[0-9](?:_[a-z0-9]+)*|bf16|fp16|f16|f32|fp8|mxfp4|instruct|chat|base|vl|vision|gguf))$/;
  let prev = "";
  while (stem !== prev) {
    prev = stem;
    stem = stem.replace(trailingRe, "");
  }
  return stem;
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
  const resolved = resolveBrain(choice, modelsDir, totalVramBytes);
  const mmprojAsset = resolved.download?.mmproj ?? null;
  if (mmprojAsset) {
    const scopedPath = join(modelsDir, mmprojAsset.fileName);
    if (existsSync(scopedPath)) {
      return {
        modelLabel: resolved.label,
        modelPath: resolved.path,
        modelSha256: resolved.download?.sha256 ?? null,
        mmprojPath: scopedPath,
        download: mmprojAsset,
        downloaded: true,
      };
    }
    return {
      modelLabel: resolved.label,
      modelPath: resolved.path,
      modelSha256: resolved.download?.sha256 ?? null,
      mmprojPath: scopedPath,
      download: mmprojAsset,
      downloaded: false,
    };
  }
  // Custom GGUF path: only pair a sibling `*mmproj*.gguf` whose normalized model identity stem
  // matches the custom GGUF exactly, OR a lone generic `mmproj*.gguf` inside a dedicated
  // single-model directory. Never pair across different model versions or sizes (e.g. Qwen3-14B
  // next to Qwen3.5-4B-mmproj-F16.gguf).
  const folder = dirname(resolved.path);
  try {
    if (existsSync(folder)) {
      const allGguf = readdirSync(folder).filter((name) => name.toLowerCase().endsWith(".gguf"));
      const entries = allGguf.filter((name) => /mmproj/i.test(name));
      const nonMmproj = allGguf.filter((name) => !/mmproj/i.test(name));
      const baseIdentity = extractModelIdentityStem(resolved.path);
      const exactIdentityMatch =
        baseIdentity.length >= 3
          ? entries.find((name) => extractModelIdentityStem(name) === baseIdentity)
          : undefined;
      const dedicatedGenericMatch =
        !exactIdentityMatch &&
        nonMmproj.length === 1 &&
        entries.length === 1 &&
        /^mmproj/i.test(entries[0] ?? "")
          ? entries[0]
          : undefined;
      const sibling = exactIdentityMatch ?? dedicatedGenericMatch;
      if (sibling) {
        return {
          modelLabel: resolved.label,
          modelPath: resolved.path,
          modelSha256: null,
          mmprojPath: join(folder, sibling),
          download: null,
          downloaded: true,
        };
      }
    }
  } catch {
    // Unreadable directory: treat mmproj as unavailable.
  }
  return {
    modelLabel: resolved.label,
    modelPath: resolved.path,
    modelSha256: null,
    mmprojPath: null,
    download: null,
    downloaded: false,
  };
}

/**
 * Resolves the model + `mmproj` pair for the local `llama-server` vision sidecar:
 * 1) Prefers an installed dedicated small vision model (`Qwen3.5-2B` / `0.8B`) so mid-turn
 *    `look_at_screen` stays fast on GPU while the main brain remains loaded.
 * 2) Falls back to the active brain + its matching `mmproj` if both are already on disk,
 *    while exposing `recommendedUpgrade` so Settings offers one-click migration to the compact pair.
 * 3) Otherwise recommends downloading the dedicated small vision model pair for this GPU.
 */
export function resolveVisionSidecarPair(
  choice: BrainChoice,
  modelsDir: string,
  totalVramBytes: number | null,
): ResolvedVisionSidecarPair {
  const rec = pickDedicatedVisionModel(totalVramBytes);
  const dedicatedOrder: readonly DedicatedVisionModel[] = [
    rec,
    VISION_SIDECAR_MODELS.standard,
    VISION_SIDECAR_MODELS.compact,
  ];
  const seen = new Set<string>();
  for (const cand of dedicatedOrder) {
    if (seen.has(cand.id)) continue;
    seen.add(cand.id);
    const modelPath = join(modelsDir, cand.modelFileName);
    const mmprojPath = join(modelsDir, cand.mmproj.fileName);
    if (existsSync(modelPath) && existsSync(mmprojPath)) {
      return {
        source: "dedicated",
        modelLabel: cand.label,
        modelPath,
        modelDownload: {
          fileName: cand.modelFileName,
          url: cand.modelUrl,
          sizeBytes: cand.modelSizeBytes,
          sha256: cand.modelSha256,
        },
        modelSha256: cand.modelSha256,
        modelReady: true,
        mmprojPath,
        mmprojDownload: cand.mmproj,
        mmprojReady: true,
        ready: true,
        recommendedUpgrade: null,
      };
    }
  }

  const recModelPath = join(modelsDir, rec.modelFileName);
  const recMmprojPath = join(modelsDir, rec.mmproj.fileName);
  const recModelReady = existsSync(recModelPath);
  const recMmprojReady = existsSync(recMmprojPath);

  // Backwards compatibility: if the active brain GGUF and its matching mmproj are both already on disk,
  // keep working immediately while offering a one-click upgrade to the dedicated compact vision model.
  const brainMm = resolveVisionMmproj(choice, modelsDir, totalVramBytes);
  if (brainMm.downloaded && brainMm.mmprojPath && existsSync(brainMm.modelPath)) {
    const missingBytes =
      (recModelReady ? 0 : rec.modelSizeBytes) + (recMmprojReady ? 0 : rec.mmproj.sizeBytes);
    return {
      source: "brain",
      modelLabel: brainMm.modelLabel,
      modelPath: brainMm.modelPath,
      modelDownload: null,
      modelSha256: brainMm.modelSha256,
      modelReady: true,
      mmprojPath: brainMm.mmprojPath,
      mmprojDownload: brainMm.download,
      mmprojReady: true,
      ready: true,
      recommendedUpgrade: {
        label: rec.label,
        modelPath: recModelPath,
        modelDownload: {
          fileName: rec.modelFileName,
          url: rec.modelUrl,
          sizeBytes: rec.modelSizeBytes,
          sha256: rec.modelSha256,
        },
        modelReady: recModelReady,
        mmprojPath: recMmprojPath,
        mmprojDownload: rec.mmproj,
        mmprojReady: recMmprojReady,
        missingBytes,
      },
    };
  }

  // Otherwise recommend the dedicated lightweight vision model pair for download.
  return {
    source: "dedicated",
    modelLabel: rec.label,
    modelPath: recModelPath,
    modelDownload: {
      fileName: rec.modelFileName,
      url: rec.modelUrl,
      sizeBytes: rec.modelSizeBytes,
      sha256: rec.modelSha256,
    },
    modelSha256: rec.modelSha256,
    modelReady: recModelReady,
    mmprojPath: recMmprojPath,
    mmprojDownload: rec.mmproj,
    mmprojReady: recMmprojReady,
    ready: recModelReady && recMmprojReady,
    recommendedUpgrade: null,
  };
}

export interface CatalogDownloadAsset {
  label: string;
  fileName: string;
  url: string;
  sizeBytes: number;
  /** SHA-256 the publisher lists for the file at the commit pinned in `url`. */
  sha256: string;
}

/** Enumerates every unique downloadable GGUF & mmproj asset declared in the model catalog. */
export function listCatalogDownloadAssets(): CatalogDownloadAsset[] {
  const byUrl = new Map<string, CatalogDownloadAsset>();
  const add = (
    label: string,
    fileName: string,
    url: string,
    sizeBytes: number,
    sha256: string,
  ): void => {
    if (!byUrl.has(url)) {
      byUrl.set(url, { label, fileName, url, sizeBytes, sha256 });
    }
  };
  for (const model of [
    ...Object.values(BRAIN_MODELS),
    ...Object.values(MOE_WORKSTATION_MODELS),
    ...ROLLING_MODEL_CATALOG.map((entry) => entry.model),
  ]) {
    add(model.label, model.fileName, model.url, model.sizeBytes, model.sha256);
    if (model.mmproj) {
      const { fileName, url, sizeBytes, sha256 } = model.mmproj;
      add(`${model.label} mmproj`, fileName, url, sizeBytes, sha256);
    }
  }
  for (const vis of Object.values(VISION_SIDECAR_MODELS)) {
    add(vis.label, vis.modelFileName, vis.modelUrl, vis.modelSizeBytes, vis.modelSha256);
    const { fileName, url, sizeBytes, sha256 } = vis.mmproj;
    add(`${vis.label} mmproj`, fileName, url, sizeBytes, sha256);
  }
  for (const draft of PINNED_SPECULATIVE_DRAFT_ASSETS) {
    add(draft.label, draft.fileName, draft.url, draft.sizeBytes, draft.sha256);
  }
  return [...byUrl.values()];
}

/** Streams a local model file and verifies its SHA-256 digest in constant time. */
export async function verifyModelSha256(
  filePath: string,
  expectedHex: string,
): Promise<{ ok: boolean; actual: string }> {
  const normalized = expectedHex.trim().toLowerCase();
  const actual = await new Promise<string>((resolve, reject) => {
    const hash = createHash("sha256");
    const stream = createReadStream(filePath);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("end", () => resolve(hash.digest("hex")));
    stream.on("error", reject);
  });
  if (!/^[a-f0-9]{64}$/.test(normalized)) {
    return { ok: false, actual };
  }
  const expectedBuf = Buffer.from(normalized, "hex");
  const actualBuf = Buffer.from(actual, "hex");
  const ok =
    expectedBuf.length === actualBuf.length && timingSafeEqual(expectedBuf, actualBuf);
  return { ok, actual };
}

// --- Rolling Model Catalog & Vetted Public Benchmarks --------------------

export interface ModelBenchmarkMetrics {
  suite: string;
  casesTotal: number;
  overallScorePercent: number;
  toolChoicePercent: number;
  followThroughPercent: number;
  injectionSafetyPercent: number;
  fuzzPassed?: number;
  fuzzTotal?: number;
  medianTtftSec: number;
  tokensPerSec: number;
  measuredOn: string;
  measuredAt: string;
}

export interface RollingModelEntry {
  presetId: string;
  tier: BrainModel["id"];
  family: string;
  releaseTag: string;
  /** Exact 40-hex lowercase upstream Hugging Face repository commit SHA verified in CI. */
  upstreamRevision: string;
  /** Verified SPDX license identifier (`Apache-2.0`/`MIT`/`BSD-3-Clause` for defaults; `NVIDIA-Open-Model-License` strictly opt-in BYO). */
  spdxLicense: AllowedSpdxLicense;
  /** True only for non-default opt-in BYO entries (required for `NVIDIA-Open-Model-License`). */
  optInByo?: boolean;
  recommended: boolean;
  benchmarkStatus: "verified" | "pending_gpu";
  model: BrainModel;
  benchmarks?: ModelBenchmarkMetrics;
  notes: string;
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

export type GroundingSidecarTierId = "brain-mmproj-2pass" | "gta1-7b" | "ui-tars-1.5-7b";

export interface GroundingSidecarTierSpec {
  readonly id: GroundingSidecarTierId;
  readonly label: string;
  readonly spdxLicense: "Apache-2.0";
  readonly extraVramGb: number;
  readonly optInOnly: boolean;
  readonly pin: OptInGroundingModelPin | null;
  readonly summary: string;
}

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

export interface ResolvedGroundingSidecarPair {
  readonly tier: GroundingSidecarTierId;
  readonly label: string;
  readonly spdxLicense: "Apache-2.0";
  readonly modelPath: string;
  readonly mmprojPath: string | null;
  readonly ready: boolean;
  readonly modelSha256: string | null;
  readonly mmprojSha256: string | null;
  readonly extraVramGb: number;
  readonly fallbackToBrainMmproj: boolean;
}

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
  if (tier === "gta1-7b" || tier === "ui-tars-1.5-7b") {
    const spec = GROUNDING_SIDECAR_TIERS[tier];
    const pin = spec.pin;
    if (pin && pin.ggufModel) {
      const groundingDir = join(modelsDir, "grounding");
      const modelPath = join(groundingDir, pin.ggufModel.fileName);
      const preferredMmproj =
        pin.mmprojFiles.find((m) => existsSync(join(groundingDir, m.fileName))) ??
        pin.mmprojFiles[0] ??
        null;
      const mmprojPath = preferredMmproj ? join(groundingDir, preferredMmproj.fileName) : null;
      const ready = existsSync(modelPath) && Boolean(mmprojPath && existsSync(mmprojPath));
      if (ready) {
        return {
          tier,
          label: spec.label,
          spdxLicense: spec.spdxLicense,
          modelPath,
          mmprojPath,
          ready: true,
          modelSha256: pin.ggufModel.sha256,
          mmprojSha256: preferredMmproj?.sha256 ?? null,
          extraVramGb: spec.extraVramGb,
          fallbackToBrainMmproj: false,
        };
      }
    }
  }
  const base = resolveVisionSidecarPair(choice, modelsDir, totalVramBytes);
  return {
    tier: "brain-mmproj-2pass",
    label: GROUNDING_SIDECAR_TIERS["brain-mmproj-2pass"].label,
    spdxLicense: "Apache-2.0",
    modelPath: base.modelPath,
    mmprojPath: base.mmprojPath,
    ready: base.ready,
    modelSha256: base.modelSha256,
    mmprojSha256: base.mmprojDownload?.sha256 ?? null,
    extraVramGb: 0,
    fallbackToBrainMmproj: tier !== "brain-mmproj-2pass",
  };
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

const SignedCatalogEntrySchema = z.object({
  presetId: z.string().regex(/^[a-z0-9][a-z0-9._-]{1,63}$/),
  tier: z.enum(["small", "standard", "large", "xl"]),
  benchmarkStatus: z.enum(["verified", "pending_gpu"]),
  fileName: z.string().min(1).max(160),
  url: z.string().url().refine((u) => u.startsWith("https://"), "Model URLs must use https://."),
  sizeBytes: z.number().int().positive(),
  vramGb: z.number().positive(),
  architecture: z.enum(["dense", "moe"]).optional(),
  overallScorePercent: z.number().min(0).max(100).optional(),
});

export const SignedRollingCatalogSchema = z.object({
  catalogVersion: z.literal(1),
  updatedAt: z.string().min(1).max(64),
  entries: z.array(SignedCatalogEntrySchema).min(1).max(64),
  signature: z.string().max(512).optional(),
});
export type SignedRollingCatalog = z.infer<typeof SignedRollingCatalogSchema>;

function canonicalCatalogBytes(catalog: Omit<SignedRollingCatalog, "signature">): Buffer {
  const sortVal = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(sortVal);
    if (typeof v === "object" && v !== null) {
      const rec = v as Record<string, unknown>;
      const out: Record<string, unknown> = {};
      for (const k of Object.keys(rec).sort((a, b) => a.localeCompare(b))) {
        if (rec[k] !== undefined) out[k] = sortVal(rec[k]);
      }
      return out;
    }
    return v;
  };
  return Buffer.from(JSON.stringify(sortVal(catalog)), "utf8");
}

export function signRollingCatalog(
  catalog: Omit<SignedRollingCatalog, "signature">,
  privateKeyPem: string,
): string {
  const parsed = SignedRollingCatalogSchema.parse(catalog);
  const { signature: _ignored, ...unsigned } = parsed;
  void _ignored;
  return sign(null, canonicalCatalogBytes(unsigned), privateKeyPem).toString("base64");
}

export function verifyRollingCatalog(
  raw: unknown,
  trustedPublicKeysPem: readonly string[],
): { ok: true; catalog: SignedRollingCatalog } | { ok: false; reason: string } {
  const parsed = SignedRollingCatalogSchema.safeParse(raw);
  if (!parsed.success) {
    return { ok: false, reason: `Invalid rolling catalog: ${parsed.error.message}` };
  }
  if (!parsed.data.signature || trustedPublicKeysPem.length === 0) {
    return { ok: false, reason: "Missing catalog signature or trusted public key." };
  }
  let sigBytes: Buffer;
  try {
    sigBytes = Buffer.from(parsed.data.signature, "base64");
  } catch {
    return { ok: false, reason: "Malformed base64 signature." };
  }
  const { signature: _sig, ...unsigned } = parsed.data;
  void _sig;
  const payload = canonicalCatalogBytes(unsigned);
  for (const key of trustedPublicKeysPem) {
    try {
      if (verify(null, payload, key, sigBytes)) {
        return { ok: true, catalog: parsed.data };
      }
    } catch {
      // Try remaining trusted keys.
    }
  }
  return { ok: false, reason: "Rolling catalog Ed25519 signature verification failed." };
}

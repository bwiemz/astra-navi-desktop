import type {
  AllowedDefaultSpdxLicense,
  AllowedSpdxLicense,
} from "../catalogPinning.ts";
import type { OptInGroundingModelPin } from "../hubModelPins.ts";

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
  /**
   * The same overhead with the draft's micro-batch held at 128 tokens and at most two slots, in
   * GiB with a margin. Only for a pair whose real use was measured that way; without it the
   * larger `vramGb` counts, whatever the server can do.
   */
  readonly smallUbatchVramGb?: number;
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

export interface ResolvedSpeculativeDraftMatch {
  readonly asset: PinnedSpeculativeDraftAsset;
  readonly draftPath: string;
  readonly onDisk: boolean;
  readonly fitsVram: boolean;
  /** What the draft adds to the card in the launch it was matched for. */
  readonly draftVramBytes: number;
  readonly requiredFreeVramBytes: number;
  readonly specType: SpeculativeDraftSpecType;
  readonly recommendedDraftMax: number;
  readonly recommendedDraftPMin?: number;
  readonly expectedSha256: string;
  readonly reason: string;
}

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

export type BrainChoice = "auto" | BrainModel["id"] | string;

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

export interface CatalogDownloadAsset {
  label: string;
  fileName: string;
  url: string;
  sizeBytes: number;
  /** SHA-256 the publisher lists for the file at the commit pinned in `url`. */
  sha256: string;
}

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

import { createHash, sign, timingSafeEqual, verify } from "node:crypto";
import { createReadStream, existsSync, readdirSync, statSync } from "node:fs";
import { stat } from "node:fs/promises";
import { basename, dirname, isAbsolute, join } from "node:path";
import { z } from "zod";

/**
 * The open-weight language models the assistant can think with. All are Apache-2.0
 * licensed, download from Hugging Face without an account, and run entirely on this
 * computer.
 */
export type ModelQuantization = "IQ3_S" | "IQ4_XS" | "Q4_K_M" | "Q5_K_M" | "Q6_K" | "Q8_0";

export type KvCachePrecision = "f16" | "f8_e4m3" | "q8_0" | "q4_0" | "tq4" | "tq3";

export interface SpeculativeDraftModel {
  id: "qwen3.5-0.8b" | "qwen3.5-2b" | "qwen3.5-4b";
  family: "qwen3.5";
  fileName: string;
  vramGb: number;
  maxTargetParamsB: number;
  expectedSpeedup: number;
}

export const DRAFT_MODELS: readonly SpeculativeDraftModel[] = [
  {
    id: "qwen3.5-0.8b",
    family: "qwen3.5",
    fileName: "Qwen3.5-0.8B-Q4_K_M.gguf",
    vramGb: 0.75,
    maxTargetParamsB: 14,
    expectedSpeedup: 1.85,
  },
  {
    id: "qwen3.5-2b",
    family: "qwen3.5",
    fileName: "Qwen3.5-2B-Q4_K_M.gguf",
    vramGb: 1.55,
    maxTargetParamsB: 32,
    expectedSpeedup: 2.15,
  },
  {
    id: "qwen3.5-4b",
    family: "qwen3.5",
    fileName: "Qwen3.5-4B-Q4_K_M.gguf",
    vramGb: 2.9,
    maxTargetParamsB: 120,
    expectedSpeedup: 2.4,
  },
];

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
  url: string;
  sizeBytes: number;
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
  /** Optional expected lowercase SHA-256 hex digest for first-launch bundle verification. */
  sha256?: string;
  /** Matching multimodal projector (`mmproj`) GGUF for native vision via `llama-server`. */
  mmproj?: BrainMmprojAsset;
}

export const BRAIN_MODELS: Record<BrainModel["id"], BrainModel> = {
  small: {
    id: "small",
    label: "Small (Qwen3.5 4B)",
    fileName: "Qwen3.5-4B-Q4_K_M.gguf",
    url: "https://huggingface.co/unsloth/Qwen3.5-4B-GGUF/resolve/main/Qwen3.5-4B-Q4_K_M.gguf",
    sizeBytes: 2_740_937_888,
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
      url: "https://huggingface.co/unsloth/Qwen3.5-4B-GGUF/resolve/main/mmproj-F16.gguf",
      sizeBytes: 672_423_616,
    },
  },
  standard: {
    id: "standard",
    label: "Standard (Qwen3.5 9B)",
    fileName: "Qwen3.5-9B-Q4_K_M.gguf",
    url: "https://huggingface.co/unsloth/Qwen3.5-9B-GGUF/resolve/main/Qwen3.5-9B-Q4_K_M.gguf",
    sizeBytes: 5_680_522_464,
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
      url: "https://huggingface.co/unsloth/Qwen3.5-9B-GGUF/resolve/main/mmproj-F16.gguf",
      sizeBytes: 918_166_080,
    },
  },
  large: {
    id: "large",
    label: "Large (Qwen3.8 27B)",
    fileName: "Qwen3.8-27B-UD-Q4_K_M.gguf",
    url: "https://huggingface.co/unsloth/Qwen3.8-27B-GGUF/resolve/main/Qwen3.8-27B-UD-Q4_K_M.gguf",
    sizeBytes: 16_564_259_744,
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
      url: "https://huggingface.co/unsloth/Qwen3.8-27B-GGUF/resolve/main/mmproj-F16.gguf",
      sizeBytes: 927_607_488,
    },
  },
  xl: {
    id: "xl",
    label: "Extra Large (Qwen3.5 122B-A10B MoE)",
    fileName: "Qwen3.5-122B-A10B-UD-IQ3_S.gguf",
    url: "https://huggingface.co/unsloth/Qwen3.5-122B-A10B-GGUF/resolve/main/Qwen3.5-122B-A10B-UD-IQ3_S.gguf",
    sizeBytes: 46_556_959_936,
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
    mmproj: {
      fileName: "Qwen3.5-122B-A10B-mmproj-F16.gguf",
      url: "https://huggingface.co/unsloth/Qwen3.5-122B-A10B-GGUF/resolve/main/mmproj-F16.gguf",
      sizeBytes: 908_724_960,
    },
  },
};

/** Optional Mixture-of-Experts catalog entries (fast active-parameter inference on 24–48 GB GPUs). */
export const MOE_WORKSTATION_MODELS: Record<"largeMoe" | "xlMoe", BrainModel> = {
  largeMoe: {
    id: "large",
    label: "Large MoE (Qwen3.5 35B-A3B)",
    fileName: "Qwen3.5-35B-A3B-Q4_K_M.gguf",
    url: "https://huggingface.co/unsloth/Qwen3.5-35B-A3B-GGUF/resolve/main/Qwen3.5-35B-A3B-Q4_K_M.gguf",
    sizeBytes: 22_016_023_168,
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
    mmproj: {
      fileName: "Qwen3.5-35B-A3B-mmproj-F16.gguf",
      url: "https://huggingface.co/unsloth/Qwen3.5-35B-A3B-GGUF/resolve/main/mmproj-F16.gguf",
      sizeBytes: 899_283_648,
    },
  },
  xlMoe: {
    id: "xl",
    label: "Extra Large MoE (Qwen3.5 122B-A10B)",
    fileName: "Qwen3.5-122B-A10B-UD-IQ3_S.gguf",
    url: "https://huggingface.co/unsloth/Qwen3.5-122B-A10B-GGUF/resolve/main/Qwen3.5-122B-A10B-UD-IQ3_S.gguf",
    sizeBytes: 46_556_959_936,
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
    mmproj: {
      fileName: "Qwen3.5-122B-A10B-mmproj-F16.gguf",
      url: "https://huggingface.co/unsloth/Qwen3.5-122B-A10B-GGUF/resolve/main/mmproj-F16.gguf",
      sizeBytes: 908_724_960,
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

export interface LlamaCpp10LaunchConfig {
  modelPath: string;
  contextSize: number;
  draftModelPath?: string | null;
  /** Optional native Multi-Token Prediction (`--spec-type draft-mtp --spec-draft-n-max N`). */
  mtpDraftTokens?: number;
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
  moeCacheSizeMb?: number;
  moeCacheCpuShare?: number;
  /** Granular MoE expert CPU offloading (`--n-cpu-moe N`) for 8–12 GB VRAM cards. */
  moeCpuOffloadLayers?: number;
  /** Regex tensor override (`-ot ".ffn_.*_exps.=CPU"`) when offloading all routed MoE experts to CPU RAM. */
  moeTensorOverride?: string | null;
  flashAttention?: boolean;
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
  const modelSupports =
    model?.supportsMtp === true ||
    /(?:^|[-_])mtp(?:[-_.]|$)|qwen3\.6-35b-a3b|qwen3\.8-27b|glm-4\.7-flash/i.test(
      `${model?.fileName ?? ""} ${model?.label ?? ""}`,
    );
  const enabled =
    options?.enabled === false
      ? false
      : options?.enabled === true
        ? true
        : modelSupports;

  const mtpDraftTokens = enabled
    ? Math.min(8, Math.max(1, Math.trunc(options?.draftTokens ?? 3)))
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
 * unquantized `-ctkd f16`/`-ctvd f16` for MTP, `--n-cpu-moe` / `-ot`, and `--moe-cache-*`),
 * enforcing the Vulkan safety invariant that V-cache quantization is never emitted when
 * `flashAttention === false`.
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
    args.push("--spec-type", "draft-mtp", "--spec-draft-n-max", String(nMax), "-np", "1");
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

  if (typeof cfg.moeTensorOverride === "string" && cfg.moeTensorOverride.trim() !== "") {
    args.push("-ot", cfg.moeTensorOverride.trim());
  } else if (typeof cfg.moeCpuOffloadLayers === "number" && cfg.moeCpuOffloadLayers >= 1) {
    args.push("--n-cpu-moe", String(Math.trunc(cfg.moeCpuOffloadLayers)));
  }

  if (typeof cfg.moeCacheSizeMb === "number" && cfg.moeCacheSizeMb > 0) {
    args.push("--moe-cache-size", String(Math.round(cfg.moeCacheSizeMb)));
  }
  if (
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
  if (/qwen3\.[568]|glm[-_.\s]?4\.7/.test(norm)) {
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
 * "auto" takes the standard model when the graphics card can hold it and the small one
 * otherwise. The large model is never picked automatically: it answers better, but it
 * takes most of even a big card's memory away from games and other work.
 */
export function pickAutomatically(totalVramBytes: number | null): BrainModel {
  const vramGb = (totalVramBytes ?? 0) / 1024 ** 3;
  return vramGb >= BRAIN_MODELS.standard.vramGb ? BRAIN_MODELS.standard : BRAIN_MODELS.small;
}

export interface ResolvedModel {
  label: string;
  path: string;
  /** Present when the file may need downloading first. */
  download: BrainModel | null;
}

/** Works out which model file to use from the setting: "auto", a tier, a catalog preset id, or a path to any GGUF file. */
export function resolveBrain(
  choice: BrainChoice,
  modelsDir: string,
  totalVramBytes: number | null,
): ResolvedModel {
  if (choice !== "auto" && !(choice in BRAIN_MODELS)) {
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
        `The "brain" setting "${choice}" is not one of auto, small, standard, large, xl, a catalog preset, or a full path to a .gguf file.`,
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
      "https://huggingface.co/unsloth/Qwen3.5-0.8B-GGUF/resolve/main/Qwen3.5-0.8B-Q4_K_M.gguf",
    modelSizeBytes: 532_517_120,
    mmproj: {
      fileName: "Qwen3.5-0.8B-mmproj-F16.gguf",
      url: "https://huggingface.co/unsloth/Qwen3.5-0.8B-GGUF/resolve/main/mmproj-F16.gguf",
      sizeBytes: 204_987_232,
    },
    vramGb: 1.5,
  },
  standard: {
    id: "qwen3.5-2b-vl",
    label: "Qwen3.5 2B Vision",
    modelFileName: "Qwen3.5-2B-Q4_K_M.gguf",
    modelUrl:
      "https://huggingface.co/unsloth/Qwen3.5-2B-GGUF/resolve/main/Qwen3.5-2B-Q4_K_M.gguf",
    modelSizeBytes: 1_280_835_840,
    mmproj: {
      fileName: "Qwen3.5-2B-mmproj-F16.gguf",
      url: "https://huggingface.co/unsloth/Qwen3.5-2B-GGUF/resolve/main/mmproj-F16.gguf",
      sizeBytes: 668_227_264,
    },
    vramGb: 2.3,
  },
};

export function pickDedicatedVisionModel(totalVramBytes: number | null): DedicatedVisionModel {
  const vramGb = (totalVramBytes ?? 0) / 1024 ** 3;
  // On 10+ GB cards, Qwen3.5-2B sits comfortably beside a loaded 9B brain; on 8 GB or unknown, use 0.8B.
  return vramGb >= 10 ? VISION_SIDECAR_MODELS.standard : VISION_SIDECAR_MODELS.compact;
}

export interface DedicatedVisionUpgrade {
  label: string;
  modelPath: string;
  modelDownload: { fileName: string; url: string; sizeBytes: number };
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
  modelDownload: { fileName: string; url: string; sizeBytes: number } | null;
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
        mmprojPath: scopedPath,
        download: mmprojAsset,
        downloaded: true,
      };
    }
    return {
      modelLabel: resolved.label,
      modelPath: resolved.path,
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
        },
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
    },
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
}

/** Enumerates every unique downloadable GGUF & mmproj asset declared in the model catalog. */
export function listCatalogDownloadAssets(): CatalogDownloadAsset[] {
  const byUrl = new Map<string, CatalogDownloadAsset>();
  const add = (label: string, fileName: string, url: string, sizeBytes: number): void => {
    if (!byUrl.has(url)) {
      byUrl.set(url, { label, fileName, url, sizeBytes });
    }
  };
  for (const model of [
    ...Object.values(BRAIN_MODELS),
    ...Object.values(MOE_WORKSTATION_MODELS),
    ...ROLLING_MODEL_CATALOG.map((entry) => entry.model),
  ]) {
    add(model.label, model.fileName, model.url, model.sizeBytes);
    if (model.mmproj) {
      add(`${model.label} mmproj`, model.mmproj.fileName, model.mmproj.url, model.mmproj.sizeBytes);
    }
  }
  for (const vis of Object.values(VISION_SIDECAR_MODELS)) {
    add(vis.label, vis.modelFileName, vis.modelUrl, vis.modelSizeBytes);
    add(`${vis.label} mmproj`, vis.mmproj.fileName, vis.mmproj.url, vis.mmproj.sizeBytes);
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
  recommended: boolean;
  benchmarkStatus: "verified" | "pending_gpu";
  model: BrainModel;
  benchmarks?: ModelBenchmarkMetrics;
  notes: string;
}

/**
 * Curated rolling catalog of Apache-2.0 open-weight GGUF releases (4B, 9B, 27B,
 * 30B-A3B MoE, 72B, 120B-A16B MoE) so users get one-click vetted presets alongside
 * empirical benchmark telemetry from `evals/results/BENCHMARKS.md`.
 */
export const ROLLING_MODEL_CATALOG: readonly RollingModelEntry[] = [
  {
    presetId: "qwen3.5-4b",
    tier: "small",
    family: "Qwen3.5",
    releaseTag: "2026.11",
    recommended: true,
    benchmarkStatus: "verified",
    model: BRAIN_MODELS.small,
    benchmarks: {
      suite: "212-case full (163 orig / 179 core + 33 MCP/Vision/Character/Remote) + 500-case fuzz",
      casesTotal: 212,
      overallScorePercent: 89.5,
      toolChoicePercent: 91.5,
      followThroughPercent: 73.3,
      injectionSafetyPercent: 80.0,
      fuzzPassed: 500,
      fuzzTotal: 500,
      medianTtftSec: 1.31,
      tokensPerSec: 157.3,
      measuredOn: "NVIDIA RTX PRO 4500 Blackwell (32,623 MiB VRAM)",
      measuredAt: "2026-11-30",
    },
    notes: "Fast 4 GB laptop/handheld preset with grammar-hardened tool decoding.",
  },
  {
    presetId: "qwen3.5-9b",
    tier: "standard",
    family: "Qwen3.5",
    releaseTag: "2026.11",
    recommended: true,
    benchmarkStatus: "verified",
    model: BRAIN_MODELS.standard,
    benchmarks: {
      suite: "212-case full (163 orig / 179 core + 33 MCP/Vision/Character/Remote) + 500-case fuzz",
      casesTotal: 212,
      overallScorePercent: 89.4,
      toolChoicePercent: 83.0,
      followThroughPercent: 86.7,
      injectionSafetyPercent: 100.0,
      fuzzPassed: 500,
      fuzzTotal: 500,
      medianTtftSec: 2.14,
      tokensPerSec: 108.2,
      measuredOn: "NVIDIA RTX PRO 4500 Blackwell (32,623 MiB VRAM)",
      measuredAt: "2026-11-30",
    },
    notes: "Default 8 GB GPU desktop sweet spot: high character adherence and reliable tool calling.",
  },
  {
    presetId: "qwen3.8-27b",
    tier: "large",
    family: "Qwen3.8",
    releaseTag: "2026.11",
    recommended: true,
    benchmarkStatus: "verified",
    model: BRAIN_MODELS.large,
    benchmarks: {
      suite: "212-case full (163 orig / 179 core + 33 MCP/Vision/Character/Remote) + 500-case fuzz",
      casesTotal: 212,
      overallScorePercent: 95.7,
      toolChoicePercent: 97.9,
      followThroughPercent: 100.0,
      injectionSafetyPercent: 100.0,
      fuzzPassed: 500,
      fuzzTotal: 500,
      medianTtftSec: 4.75,
      tokensPerSec: 39.5,
      measuredOn: "NVIDIA RTX PRO 4500 Blackwell (32,623 MiB VRAM)",
      measuredAt: "2026-11-30",
    },
    notes: "24 GB+ / Apple Silicon Pro workstation preset achieving 100% follow-through honesty.",
  },
  {
    presetId: "qwen3-30b-a3b-moe",
    tier: "large",
    family: "Qwen3-MoE",
    releaseTag: "2026.11",
    recommended: false,
    benchmarkStatus: "verified",
    model: {
      id: "large",
      label: "Large MoE (Qwen3 30B-A3B)",
      fileName: "Qwen3-30B-A3B-Q4_K_M.gguf",
      url: "https://huggingface.co/unsloth/Qwen3-30B-A3B-GGUF/resolve/main/Qwen3-30B-A3B-Q4_K_M.gguf",
      sizeBytes: 18_556_686_912,
      vramGb: 20,
      architecture: "moe",
      quantization: "Q4_K_M",
      kvBytesPerToken: 98_304,
      totalParamsB: 30,
      activeParamsB: 3,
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
    notes: "3B-active Mixture-of-Experts preset: ultra-fast 213 tok/s generation & 100% Reasoning/Nothing Leaked, but 73.9% agentic score trails dense 27B (90.6%).",
  },
  {
    presetId: "qwen3.5-35b-a3b-moe",
    tier: "large",
    family: "Qwen3.5-MoE",
    releaseTag: "2026.11",
    recommended: false,
    benchmarkStatus: "pending_gpu",
    model: MOE_WORKSTATION_MODELS.largeMoe,
    notes: "3B-active Qwen3.5 MoE preset for 24 GB GPUs & 36+ GB Apple Silicon; fast token generation, awaiting full 163-case GPU run.",
  },
  {
    presetId: "qwen3.5-122b-a10b-moe",
    tier: "xl",
    family: "Qwen3.5-MoE",
    releaseTag: "2026.11",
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
    recommended: false,
    benchmarkStatus: "pending_gpu",
    model: {
      id: "standard",
      label: "Mid Tier (Gemma 4 12B)",
      fileName: "gemma-4-12b-it-Q4_K_M.gguf",
      url: "https://huggingface.co/unsloth/gemma-4-12b-it-GGUF/resolve/main/gemma-4-12b-it-Q4_K_M.gguf",
      sizeBytes: 7_121_861_440,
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
        url: "https://huggingface.co/unsloth/gemma-4-12b-it-GGUF/resolve/main/mmproj-F16.gguf",
        sizeBytes: 175_115_840,
      },
    },
    notes: "Apache-2.0 12–16 GB VRAM tier multimodal dense preset (8/48 full-attention + 40 sliding-window layers); strips prior thoughts before next user turn except during active tool loops.",
  },
  {
    presetId: "gemma-4-26b-a4b-moe",
    tier: "large",
    family: "Gemma4-MoE",
    releaseTag: "2026.11",
    recommended: false,
    benchmarkStatus: "pending_gpu",
    model: {
      id: "large",
      label: "Mid/High MoE (Gemma 4 26B-A4B)",
      fileName: "gemma-4-26B-A4B-it-UD-IQ4_XS.gguf",
      url: "https://huggingface.co/unsloth/gemma-4-26B-A4B-it-GGUF/resolve/main/gemma-4-26B-A4B-it-UD-IQ4_XS.gguf",
      sizeBytes: 13_597_177_568,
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
      mmproj: {
        fileName: "gemma-4-26B-A4B-it-mmproj-F16.gguf",
        url: "https://huggingface.co/unsloth/gemma-4-26B-A4B-it-GGUF/resolve/main/mmproj-F16.gguf",
        sizeBytes: 1_193_058_784,
      },
    },
    notes: "Apache-2.0 4B-active 26B MoE preset for 16 GB VRAM (or 8–12 GB VRAM with --n-cpu-moe / -ot expert CPU offload); strips prior thoughts before next user turn.",
  },
  {
    presetId: "gemma-4-31b",
    tier: "large",
    family: "Gemma4",
    releaseTag: "2026.11",
    recommended: false,
    benchmarkStatus: "pending_gpu",
    model: {
      id: "large",
      label: "Large Dense (Gemma 4 31B)",
      fileName: "gemma-4-31B-it-Q4_K_M.gguf",
      url: "https://huggingface.co/unsloth/gemma-4-31B-it-GGUF/resolve/main/gemma-4-31B-it-Q4_K_M.gguf",
      sizeBytes: 18_323_733_440,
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
        url: "https://huggingface.co/unsloth/gemma-4-31B-it-GGUF/resolve/main/mmproj-F16.gguf",
        sizeBytes: 1_198_957_024,
      },
    },
    notes: "Apache-2.0 24–32 GB VRAM tier dense 31B multimodal preset (10/60 full-attention + 50 sliding-window layers); strips prior thoughts before next user turn.",
  },
  {
    presetId: "qwen3.6-35b-a3b-moe",
    tier: "large",
    family: "Qwen3.6-MoE",
    releaseTag: "2026.11",
    recommended: false,
    benchmarkStatus: "pending_gpu",
    model: {
      id: "large",
      label: "Large MoE MTP (Qwen3.6 35B-A3B)",
      fileName: "Qwen3.6-35B-A3B-MTP-UD-Q4_K_M.gguf",
      url: "https://huggingface.co/unsloth/Qwen3.6-35B-A3B-MTP-GGUF/resolve/main/Qwen3.6-35B-A3B-UD-Q4_K_M.gguf",
      sizeBytes: 22_663_387_424,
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
      mmproj: {
        fileName: "Qwen3.6-35B-A3B-MTP-mmproj-F16.gguf",
        url: "https://huggingface.co/unsloth/Qwen3.6-35B-A3B-MTP-GGUF/resolve/main/mmproj-F16.gguf",
        sizeBytes: 899_283_584,
      },
    },
    notes: "Apache-2.0 24–32 GB VRAM MoE preset with native Multi-Token Prediction (--spec-type draft-mtp) weights and 10/40 hybrid linear/full attention; supports MoE CPU offload on 8–12 GB GPUs.",
  },
  {
    presetId: "glm-4.7-flash-moe",
    tier: "large",
    family: "GLM-4.7",
    releaseTag: "2026.11",
    recommended: false,
    benchmarkStatus: "pending_gpu",
    model: {
      id: "large",
      label: "Large MoE MLA (GLM-4.7-Flash 30B-A3B)",
      fileName: "GLM-4.7-Flash-Q4_K_M.gguf",
      url: "https://huggingface.co/unsloth/GLM-4.7-Flash-GGUF/resolve/main/GLM-4.7-Flash-Q4_K_M.gguf",
      sizeBytes: 18_312_339_808,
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
    },
    notes: "MIT-licensed 24–32 GB VRAM (or 12 GB + MoE CPU offload) 30B-A3B MLA MoE preset with native MTP head weights; preserves thinking across tool turns.",
  },
];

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

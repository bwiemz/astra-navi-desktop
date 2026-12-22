import { basename } from "node:path";
import {
  DRAFT_MODELS,
  FAMILY_REASONING_HISTORY_RULES,
  KV_PRECISION_FACTOR,
  MODELS_GIB,
  QUANT_MULTIPLIER,
  QUANT_PRECISION_ORDER,
} from "./catalogData.ts";
import type {
  BrainModel,
  HybridKvCacheBreakdown,
  KvCachePrecision,
  LlamaCliKvPrecision,
  LlamaCpp10LaunchConfig,
  ModelQuantization,
  ReasoningHistoryRule,
  RollingModelEntry,
  SpeculativeDraftModel,
} from "./types.ts";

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
        ? Number(Math.max(0, 1 - fullAttentionBytes / naiveFullAttentionBytes).toFixed(4))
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

/**
 * Returns true when a model checkpoint family natively emits `<think>` / reasoning traces
 * (Qwen3/3.5/3.6/3.8, Gemma 4, GLM-4.7-Flash, DeepSeek-R1, QwQ).
 */
export function isThinkingCapableModelImpl(
  modelOrId:
    | string
    | Partial<Pick<BrainModel, "fileName" | "label" | "reasoningHistoryPolicy">>
    | null
    | undefined,
  findCatalogEntry: (presetId: string) => RollingModelEntry | null,
): boolean {
  if (!modelOrId) return false;
  if (typeof modelOrId !== "string") {
    if (
      modelOrId.reasoningHistoryPolicy === "preserve-across-tools" ||
      modelOrId.reasoningHistoryPolicy === "strip-before-user-turn"
    ) {
      return true;
    }
    return isThinkingCapableModelImpl(
      `${modelOrId.fileName ?? ""} ${modelOrId.label ?? ""}`,
      findCatalogEntry,
    );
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
export function resolveMinHostRamGbForMoeCpuOffloadImpl(
  model:
    | Partial<
        Pick<
          BrainModel,
          "architecture" | "totalParamsB" | "fileName" | "label" | "sizeBytes" | "minCpuMoeHostRamGb"
        >
      >
    | null
    | undefined,
  catalog: readonly RollingModelEntry[],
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
      ? catalog.find(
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
export function isMoeCpuOffloadAllowedForHostRamImpl(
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
  catalog: readonly RollingModelEntry[],
): {
  allowed: boolean;
  hostRamGb: number;
  minRequiredHostRamGb: number;
  reason: string;
} {
  const safeHostBytes = Number.isFinite(hostRamBytes) && hostRamBytes > 0 ? hostRamBytes : 0;
  const hostRamGb = Number((safeHostBytes / MODELS_GIB).toFixed(2));
  const minRequiredHostRamGb = resolveMinHostRamGbForMoeCpuOffloadImpl(model, catalog);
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
export function resolveMtpLaunchConfigImpl(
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
export function buildLlamaCpp10ArgsImpl(
  cfg: LlamaCpp10LaunchConfig,
  catalog: readonly RollingModelEntry[],
): string[] {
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
      : isMoeCpuOffloadAllowedForHostRamImpl(
          cfg.modelMeta ?? { fileName: cfg.modelPath, label: basename(cfg.modelPath) },
          cfg.hostRamBytes,
          catalog,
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

/** Resolves the per-family reasoning-history rule for a `BrainModel`, catalog preset ID, or GGUF filename/label. */
export function resolveReasoningHistoryRuleImpl(
  modelOrId:
    | string
    | Pick<BrainModel, "fileName" | "label" | "reasoningHistoryPolicy">
    | null
    | undefined,
  findCatalogEntry: (presetId: string) => RollingModelEntry | null,
): ReasoningHistoryRule {
  if (!modelOrId) return FAMILY_REASONING_HISTORY_RULES.default;
  if (typeof modelOrId !== "string") {
    if (modelOrId.reasoningHistoryPolicy) {
      return FAMILY_REASONING_HISTORY_RULES[modelOrId.reasoningHistoryPolicy];
    }
    const text = `${modelOrId.fileName} ${modelOrId.label}`;
    return resolveReasoningHistoryRuleImpl(text, findCatalogEntry);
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

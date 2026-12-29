import { statSync } from "node:fs";
import { totalmem } from "node:os";
import { basename } from "node:path";
import {
  catalogModelForServer,
  estimateHybridKvCacheBreakdown,
  findCatalogEntry,
  findPinnedSpeculativeDraftByFileName,
  SPECULATIVE_DRAFT_VRAM_RESERVE_GB,
  speculativeDraftVramGb,
  type BrainModel,
  type LlamaCliKvPrecision,
} from "../models.ts";
import {
  evaluateQwen3OmniThinkerTierPolicy,
  GIB,
  MIB,
  type Qwen3OmniThinkerTierPolicy,
  type ResourceGovernor,
} from "../resourceGovernor.ts";
import {
  checkOmniInferenceModelLicense,
  isQwen3OmniThinkerModel,
  QWEN3_OMNI_AUT_ENCODER_SCRATCH_BYTES,
  QWEN3_OMNI_THINKER_DEFAULT_WEIGHTS_BYTES,
  QWEN3_OMNI_THINKER_MMPROJ_BYTES,
  QWEN3_TTS_06B_GPU_VRAM_BYTES,
} from "./omniAudio.ts";
import type {
  AsymmetricKvEstimate,
  LlamaServerCapabilities,
  ManagedLlamaResourceFootprint,
  ManagedLlamaResourceFootprintInput,
  ManagedLlamaServerConfig,
} from "./types.ts";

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

/**
 * How many recurrent-state checkpoints (`--ctx-checkpoints`) each slot of a hybrid model keeps
 * when no setting says so. Each is a whole state in host RAM (measured 50 MiB for the 9B brain,
 * 140 MiB with its draft), and a conversation makes two with every step, so a slot is full after a
 * few turns. Twelve, spaced as below, read as much as 16 did (at most 0.3 % more) in replayed chats
 * with long texts, with tools and with turns taken back; 10 read up to 12 % more. With 8 it is up
 * to 45 % in a chat with tools, so that is left to machines that have little memory to give:
 * - `<= 8 GiB` host RAM -> 8
 * - `> 8 GiB` host RAM  -> 12
 */
export function resolveDefaultCtxCheckpoints(hostRamBytes: number = totalmem()): number {
  const safeBytes = Number.isFinite(hostRamBytes) && hostRamBytes > 0 ? hostRamBytes : 16 * GIB;
  return safeBytes <= 8 * GIB ? 8 : 12;
}

/**
 * How far apart, in tokens, a full slot keeps its older checkpoints (`--checkpoint-min-step`): those
 * that lie closer to the one before are dropped first. With the server's own 8,192 that is all but
 * the first and the newest, so a conversation that is made smaller, and is read again from the end
 * of her instructions, starts up to a micro-batch (`-ub`) too early. This spreads them over what the
 * conversation may fill beside her instructions and tools, which take about 11,000 tokens, or a
 * third of a small context. It must not be less: a slot full of checkpoints that are far enough
 * apart drops its first one, and then all of her instructions are read again. The newest request
 * makes up to 3 at its end.
 */
export function resolveDefaultCheckpointMinStep(contextSize: number, checkpoints: number): number {
  const conversation = contextSize - (contextSize < 16_384 ? contextSize / 3 : 11_000);
  return Math.ceil(conversation / Math.max(1, checkpoints - 3));
}

/**
 * `--ctx-checkpoints` and their spacing, each only when the server lists it. They are for models
 * with a recurrent state (`Qwen3.5`, `Qwen3.6`, `Qwen3.8-27B`), which cannot be rolled back.
 */
export function resolveCtxCheckpointArgs(input: {
  readonly config: Pick<ManagedLlamaServerConfig, "ctxCheckpoints" | "checkpointMinStep">;
  readonly capabilities: LlamaServerCapabilities | null;
  readonly recurrent: boolean;
  readonly contextSize: number;
  readonly hostRamBytes: number | undefined;
}): { readonly ctxCheckpoints: number | null; readonly args: string[] } {
  const { config, capabilities } = input;
  const none = { ctxCheckpoints: null, args: [] };
  if (capabilities?.supportsCtxCheckpoints !== true || config.ctxCheckpoints === null) return none;
  const chosen = finiteNumber(config.ctxCheckpoints);
  if (chosen === null && !input.recurrent) return none;
  const count =
    chosen === null
      ? resolveDefaultCtxCheckpoints(input.hostRamBytes)
      : Math.max(0, Math.min(256, Math.trunc(chosen)));
  if (count === 0) return none;

  const args = ["--ctx-checkpoints", String(count)];
  // A number chosen by hand keeps the server's own spacing unless that is chosen too.
  const minStep =
    config.checkpointMinStep === undefined && chosen === null
      ? resolveDefaultCheckpointMinStep(input.contextSize, count)
      : finiteNumber(config.checkpointMinStep);
  if (capabilities.supportsCheckpointMinStep === true && minStep !== null && minStep >= 0) {
    args.push("--checkpoint-min-step", String(Math.trunc(minStep)));
  }
  return { ctxCheckpoints: count, args };
}

function finiteNumber(value: number | null | undefined): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/**
 * The size of one recurrent state; 0 for a catalog model that has none. A model of the user's own
 * counts like the catalog brain of about its size.
 */
function recurrentStateBytesFor(
  input: Pick<ManagedLlamaResourceFootprintInput, "modelId" | "modelPath">,
  modelBytes: number,
): number {
  const model = catalogModelForServer(input.modelId, input.modelPath);
  if (model) return model.attentionLayout?.recurrentStateBytes ?? 0;
  return modelBytes >= 10 * GIB ? 128 * MIB : 64 * MIB;
}

/** The card's memory a launch counts on: as configured, else what the governor knows of it. */
export function resolveLaunchVram(
  cfg: Pick<ManagedLlamaServerConfig, "totalVramBytes" | "freeVramBytes">,
  governor: Pick<ResourceGovernor, "getSnapshot"> | undefined,
): { readonly totalVramBytes: number | null; readonly freeVramBytes: number | null } {
  const known = governor?.getSnapshot();
  const total = known && known.totalVramBytes > 0 ? known.totalVramBytes : null;
  const others = known
    ? known.slots.filter((s) => s.id !== "llm").reduce((sum, s) => sum + s.vramBytes, 0)
    : 0;
  return {
    totalVramBytes: cfg.totalVramBytes ?? total,
    freeVramBytes: cfg.freeVramBytes ?? (total === null ? null : Math.max(0, total - others)),
  };
}

/**
 * What a draft adds to each checkpoint: its own sliding window, by the precision it is kept in
 * (measured 89 and 52 MiB for the 9B pair).
 */
const DRAFT_CHECKPOINT_STATE_BYTES = { f16: 96 * MIB, q8_0: 56 * MIB } as const;

const KV_PRECISION_BYTE_FACTOR: Readonly<Record<LlamaCliKvPrecision, number>> = {
  f16: 1.0,
  q8_0: 0.55,
  f8_e4m3: 0.52,
  q4_0: 0.3,
};

function estimateKvBytesForPrecisions(input: {
  catalogModel: BrainModel | null;
  modelBytes: number;
  contextSize: number;
  keyPrecision: LlamaCliKvPrecision;
  valuePrecision: LlamaCliKvPrecision;
  slotMultiplier: number;
  isQwen3Omni?: boolean;
}): number {
  const effectiveCtx = Math.max(512, Math.trunc(input.contextSize || 16_384));
  if (input.catalogModel) {
    const kBytes = estimateHybridKvCacheBreakdown(
      input.catalogModel,
      effectiveCtx,
      input.keyPrecision,
    ).totalBytes;
    const vBytes = estimateHybridKvCacheBreakdown(
      input.catalogModel,
      effectiveCtx,
      input.valuePrecision,
    ).totalBytes;
    return Math.round((kBytes + vBytes) / 2) * input.slotMultiplier;
  }
  // Qwen3-Omni-30B-A3B-Thinker uses 48-layer GQA (4 KV heads * 128 dim = 98,304 FP16 B/token).
  const f16BytesPerToken = input.isQwen3Omni
    ? 98_304
    : Math.max(
        16_384,
        Math.min(262_144, Math.round((Math.max(input.modelBytes, GIB) / (4 * GIB)) * 49_152)),
      );
  const avgPrecisionFactor =
    (KV_PRECISION_BYTE_FACTOR[input.keyPrecision] + KV_PRECISION_BYTE_FACTOR[input.valuePrecision]) /
    2;
  return Math.round(effectiveCtx * f16BytesPerToken * avgPrecisionFactor) * input.slotMultiplier;
}

/**
 * What the prompt cache (`--cache-ram`) is needed for, in MiB. A one-off call too large to sit beside
 * his conversation takes its slot, and the conversation then comes back from this cache instead of
 * being read again. The server stores the other prompt before it brings the conversation back, so
 * both must fit, each with its checkpoints: all of the conversation's, and the up to 3 that one
 * request makes. Any room beyond that only fills with one-off prompts nobody asks for again.
 * Null where the size of a prompt is not known; `ctxCheckpoints` null leaves the server its own 32.
 */
function promptCacheNeedMb(input: PromptCacheUse): number | null {
  const { config, contextSize } = input;
  const catalogModel = catalogModelForServer(config.modelId, config.modelPath);
  const state = catalogModel?.attentionLayout?.recurrentStateBytes ?? 0;
  if (catalogModel === null || state <= 0 || input.mtp) return null;
  const draftState = input.draft === null ? 0 : DRAFT_CHECKPOINT_STATE_BYTES[input.draft];
  const prompt = estimateKvBytesForPrecisions({
    catalogModel,
    modelBytes: catalogModel.sizeBytes,
    contextSize,
    keyPrecision: input.kvPrecisions[0],
    valuePrecision: input.kvPrecisions[1],
    slotMultiplier: 1,
  });
  const checkpoints = (input.ctxCheckpoints ?? 32) + 3;
  return Math.ceil((2 * (prompt + draftState) + checkpoints * (state + draftState)) / MIB);
}

interface PromptCacheUse {
  readonly config: Pick<ManagedLlamaServerConfig, "modelId" | "modelPath" | "cacheRamMb">;
  /** Whether a one-off call and his conversation have room beside each other in any case. */
  readonly bothFit: boolean;
  readonly mtp: boolean;
  readonly contextSize: number;
  /** Of the keys and of the values. */
  readonly kvPrecisions: readonly [LlamaCliKvPrecision, LlamaCliKvPrecision];
  readonly ctxCheckpoints: number | null;
  /** The precision of the draft's own store; null without a draft. */
  readonly draft: keyof typeof DRAFT_CHECKPOINT_STATE_BYTES | null;
}

/** What a one-off call takes at most: the longest text her reader is given, and its answer. */
const ONE_OFF_CELLS = 6_144;

/**
 * How many cells the slots are to share so that a one-off call fits beside a full conversation.
 * Neither then has to make room for the other, and the server needs no prompt cache in RAM to bring
 * the conversation back from. That cache takes in every one-off prompt as well, so it always grew to
 * its limit (measured with the 9B: 3.3 GB within 25 messages, against 154 MiB on the card).
 * Null, which leaves all as it is, where the card has no such room, where part of the model runs on
 * the processor and reading a conversation again would take minutes, and with a cache size chosen.
 */
export function resolveSharedCells(input: {
  readonly config: Pick<ManagedLlamaServerConfig, "cacheRamMb">;
  readonly capabilities: LlamaServerCapabilities | null;
  readonly kvUnified: boolean;
  readonly allOnCard: boolean;
  readonly contextSize: number;
  readonly freeVramBytes: number | null;
  /** What the launch takes on the card with this many cells. */
  readonly vramBytesFor: (cells: number) => number;
}): number | null {
  const { capabilities, freeVramBytes } = input;
  if (
    !input.kvUnified ||
    !input.allOnCard ||
    input.config.cacheRamMb !== undefined ||
    capabilities?.supportsCacheRam !== true ||
    capabilities.supportsKvUnifiedPerSlot !== true ||
    freeVramBytes === null
  ) {
    return null;
  }
  const cells = input.contextSize + ONE_OFF_CELLS;
  const reserve = SPECULATIVE_DRAFT_VRAM_RESERVE_GB * GIB;
  return input.vramBytesFor(cells) + reserve <= freeVramBytes ? cells : null;
}

/**
 * The prompt cache's size for a launch, in MiB, written into its `args`: `limitMb`, or less where
 * the cache is of use for less and no setting says how large it is to be. None where a one-off call
 * always fits beside the conversation (`resolveSharedCells`).
 */
export function fitCacheRam(args: string[], limitMb: number, use: PromptCacheUse): number {
  const at = args.indexOf("--cache-ram");
  if (at < 0 || use.config.cacheRamMb !== undefined) return limitMb;
  const size = use.bothFit ? 0 : Math.min(limitMb, promptCacheNeedMb(use) ?? limitMb);
  args[at + 1] = String(size);
  return size;
}

/**
 * Estimates KV cache VRAM in MiB comparing uniform `-ctk q8_0 -ctv q8_0` against
 * asymmetric `-ctk q8_0 -ctv q4_0` (with `-fa on`) for `64k–128k` missions.
 */
export function estimateAsymmetricKvMiB(input: {
  contextSize: number;
  modelId?: string;
  modelPath?: string;
  modelBytesOverride?: number;
  parallelSlots?: number;
  kvUnified?: boolean;
}): AsymmetricKvEstimate {
  const catalogModel =
    (input.modelId ? findCatalogEntry(input.modelId)?.model : null) ??
    (input.modelPath ? findCatalogEntry(basename(input.modelPath))?.model : null) ??
    null;
  const isQwen3Omni = isQwen3OmniThinkerModel(null, input.modelId, input.modelPath);
  const modelBytes =
    input.modelBytesOverride ??
    catalogModel?.sizeBytes ??
    (isQwen3Omni ? QWEN3_OMNI_THINKER_DEFAULT_WEIGHTS_BYTES : 6 * GIB);
  const slots = Math.max(1, Math.min(8, Math.floor(input.parallelSlots ?? 1)));
  const slotMultiplier = input.kvUnified ? 1 : slots;
  const effectiveCtx = Math.max(512, Math.trunc(input.contextSize));

  const uniformQ8Bytes = estimateKvBytesForPrecisions({
    catalogModel,
    modelBytes,
    contextSize: effectiveCtx,
    keyPrecision: "q8_0",
    valuePrecision: "q8_0",
    slotMultiplier,
    isQwen3Omni,
  });
  const asymBytes = estimateKvBytesForPrecisions({
    catalogModel,
    modelBytes,
    contextSize: effectiveCtx,
    keyPrecision: "q8_0",
    valuePrecision: "q4_0",
    slotMultiplier,
    isQwen3Omni,
  });

  const uniformQ8MiB = Number((uniformQ8Bytes / MIB).toFixed(2));
  const asymmetricQ8K_Q4VMiB = Number((asymBytes / MIB).toFixed(2));
  const savedMiB = Number(Math.max(0, uniformQ8MiB - asymmetricQ8K_Q4VMiB).toFixed(2));
  const savingsPct =
    uniformQ8MiB > 0 ? Number(((savedMiB / uniformQ8MiB) * 100).toFixed(2)) : 0;

  return {
    contextSize: effectiveCtx,
    effectiveSlots: slotMultiplier,
    uniformQ8MiB,
    asymmetricQ8K_Q4VMiB,
    savedMiB,
    savingsPct,
    keyPrecision: "q8_0",
    valuePrecision: "q4_0",
  };
}

/**
 * Accurately accounts for managed `llama-server` GPU VRAM and host CPU RAM usage across:
 * model weights, KV cache (hybrid-aware for catalog models, scaled by parallel slots & MTP),
 * multimodal projector (`mmproj`) weights + ViT tile scratch + 12.5 Hz AuT audio encoder scratch,
 * host `--cache-ram`, and MoE expert CPU spill (`--n-cpu-moe` / `-ot ...=CPU`).
 */
export function estimateManagedLlamaResourceFootprint(
  input: ManagedLlamaResourceFootprintInput,
): ManagedLlamaResourceFootprint {
  const catalogModel =
    (input.modelId ? findCatalogEntry(input.modelId)?.model : null) ??
    findCatalogEntry(basename(input.modelPath))?.model ??
    null;
  const isQwen3Omni = isQwen3OmniThinkerModel(catalogModel, input.modelId, input.modelPath);

  let modelBytes = input.modelBytesOverride;
  if (modelBytes === undefined) {
    try {
      modelBytes = statSync(input.modelPath).size;
    } catch {
      modelBytes =
        catalogModel?.sizeBytes ??
        (isQwen3Omni ? QWEN3_OMNI_THINKER_DEFAULT_WEIGHTS_BYTES : 4 * GIB);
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
        mmprojWeightsBytes =
          catalogModel?.mmproj?.sizeBytes ??
          (isQwen3Omni ? QWEN3_OMNI_THINKER_MMPROJ_BYTES : 512 * MIB);
      }
    }
  }

  // ViT vision encoder activations / tile compute scratch when multimodal projection is active.
  const vitScratchBytes = input.mmprojPath
    ? Math.max(384 * MIB, Math.round(mmprojWeightsBytes * 0.5))
    : 0;

  // 12.5 Hz AuT audio encoder scratch for Qwen3-Omni Thinker or active libmtmd audio pipelines.
  const audioEncoderScratchBytes = isQwen3Omni
    ? QWEN3_OMNI_AUT_ENCODER_SCRATCH_BYTES
    : input.audioInputActive === true && input.mmprojPath
      ? 256 * MIB
      : 0;

  const isCpu = input.gpuLayers === "0";
  const isQwen4HostRamNgram = /qwen4[-_.\s]?35b/i.test(
    `${input.modelId ?? ""} ${basename(input.modelPath)} ${catalogModel?.label ?? ""}`,
  );
  // Qwen4-35B-A3B keeps its 20B n-gram embedding table (~34% of GGUF bytes, ~10.3 GiB) in host RAM
  // automatically even at `-ngl 99` (measured 20,226 MiB own VRAM on RTX PRO 4500 with MTP).
  const hostRamResidentWeightsBytes =
    !isCpu && isQwen4HostRamNgram ? Math.round(modelBytes * 0.34) : 0;
  const gpuEligibleModelBytes = Math.max(0, modelBytes - hostRamResidentWeightsBytes);
  const totalLayers =
    catalogModel?.attentionLayout?.totalLayers ??
    (isQwen3Omni ? 48 : modelBytes >= 14 * GIB ? 48 : modelBytes >= 6 * GIB ? 36 : 32);

  // Estimate MoE routed-expert fraction spilled to host CPU RAM when offloading experts.
  const expertFraction =
    catalogModel?.totalParamsB &&
    catalogModel?.activeParamsB &&
    catalogModel.totalParamsB > catalogModel.activeParamsB
      ? Math.max(0.55, Math.min(0.85, 1 - catalogModel.activeParamsB / catalogModel.totalParamsB))
      : isQwen3Omni
        ? 0.85
        : 0.78;

  let moeCpuSpillBytes = 0;
  if (!isCpu) {
    if (input.moeTensorOverride && /cpu/i.test(input.moeTensorOverride)) {
      moeCpuSpillBytes = Math.round(gpuEligibleModelBytes * expertFraction);
    } else if (typeof input.cpuMoeLayers === "number" && input.cpuMoeLayers > 0) {
      const layerFraction = Math.min(1, input.cpuMoeLayers / Math.max(1, totalLayers));
      moeCpuSpillBytes = Math.round(gpuEligibleModelBytes * expertFraction * layerFraction);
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
    const residentAfterMoeSpill = Math.max(0, gpuEligibleModelBytes - moeCpuSpillBytes);
    modelWeightsVramBytes = Math.round(residentAfterMoeSpill * gpuLayerFrac);
    modelWeightsRamBytes = Math.max(0, modelBytes - modelWeightsVramBytes);
  }

  const effectiveSlots = input.mtpEnabled
    ? 1
    : Math.max(1, Math.min(8, Math.floor(input.parallelSlots || 1)));
  const kvSlotMultiplier = input.kvUnified ? 1 : effectiveSlots;
  const effectiveCtx = Math.max(512, Math.trunc(input.contextSize || 16_384));
  const baseKvBytes = estimateKvBytesForPrecisions({
    catalogModel,
    modelBytes,
    contextSize: effectiveCtx,
    keyPrecision: input.kvKeyPrecision,
    valuePrecision: input.kvValuePrecision,
    slotMultiplier: kvSlotMultiplier,
    isQwen3Omni,
  });
  // Native MTP adds ~896 MiB draft KV + head scratch on 20B+ checkpoints (live RTX PRO 4500 §26: +870 MiB).
  const mtpDraftKvBytes = input.mtpEnabled
    ? modelBytes >= 10 * GIB || (catalogModel?.totalParamsB ?? 0) >= 20
      ? 896 * MIB
      : 256 * MIB
    : 0;
  const kvCacheBytes = baseKvBytes + mtpDraftKvBytes;

  // External GPU speculative draft / DFlash GGUF weights + draft KV scratch.
  let draftModelVramBytes = 0;
  let draftModelRamBytes = 0;
  const draftOnGpu = !isCpu && input.draftGpuLayers !== "0" && input.draftGpuLayers !== 0;
  if (input.draftModelPath) {
    let rawDraftBytes = input.draftModelBytesOverride;
    if (rawDraftBytes === undefined) {
      try {
        rawDraftBytes = statSync(input.draftModelPath).size;
      } catch {
        const pinnedDraft = findPinnedSpeculativeDraftByFileName(input.draftModelPath);
        rawDraftBytes = pinnedDraft ? pinnedDraft.sizeBytes : 512 * MIB;
      }
    }
    const pinnedDraft = findPinnedSpeculativeDraftByFileName(input.draftModelPath);
    const draftKvScratchBytes = pinnedDraft
      ? Math.max(
          128 * MIB,
          Math.round(
            speculativeDraftVramGb(pinnedDraft, {
              draftUbatchSize: input.draftUbatchSize ?? null,
              parallelSlots: effectiveSlots,
            }) *
              GIB -
              pinnedDraft.sizeBytes,
          ),
        )
      : 192 * MIB;
    const totalDraftBytes = Math.max(0, Math.round(rawDraftBytes)) + draftKvScratchBytes;
    if (draftOnGpu) {
      draftModelVramBytes = totalDraftBytes;
    } else {
      draftModelRamBytes = totalDraftBytes;
    }
  }

  // Host prompt-cache RAM (`--cache-ram <MiB>`) always lives in CPU RAM.
  const cacheRamBytes = Math.max(0, Math.round(input.cacheRamMb)) * MIB;
  // Recurrent-state checkpoints (`--ctx-checkpoints`) live in CPU RAM too, up to this many per slot.
  // A brain chosen by name comes as a path alone, so its state is looked up by its file. The card's
  // side keeps its guess from the file's size: it lies above the measured use of the 9B and the
  // 27B, and the smaller catalog figure would let in the 27B's draft, whose use nobody measured,
  // where it is refused now. `parallelSlots` is what the server runs: with MTP it can be two.
  const recurrentStateBytes = recurrentStateBytesFor(input, modelBytes);
  const ctxCheckpointRamBytes =
    recurrentStateBytes > 0
      ? Math.max(1, Math.min(8, Math.floor(input.parallelSlots || 1))) *
        Math.max(0, Math.trunc(input.ctxCheckpoints ?? 0)) *
        (recurrentStateBytes +
          (input.draftModelPath
            ? DRAFT_CHECKPOINT_STATE_BYTES[input.draftKvPrecision ?? "f16"]
            : 0))
      : 0;
  const runtimeOverheadVramBytes = isCpu ? 0 : 384 * MIB;
  const runtimeOverheadRamBytes = 256 * MIB;

  const vramBytes = isCpu
    ? 0
    : modelWeightsVramBytes +
      kvCacheBytes +
      draftModelVramBytes +
      mmprojWeightsBytes +
      vitScratchBytes +
      audioEncoderScratchBytes +
      runtimeOverheadVramBytes;
  const ramBytes =
    (isCpu
      ? modelWeightsRamBytes +
        kvCacheBytes +
        mmprojWeightsBytes +
        vitScratchBytes +
        audioEncoderScratchBytes
      : modelWeightsRamBytes) +
    draftModelRamBytes +
    cacheRamBytes +
    ctxCheckpointRamBytes +
    runtimeOverheadRamBytes;

  return {
    vramBytes,
    ramBytes,
    breakdown: {
      modelWeightsVramBytes,
      modelWeightsRamBytes,
      moeCpuSpillBytes,
      kvCacheBytes,
      draftModelVramBytes,
      mmprojWeightsBytes,
      vitScratchBytes,
      audioEncoderScratchBytes,
      cacheRamBytes,
      ctxCheckpointRamBytes,
      runtimeOverheadVramBytes,
      runtimeOverheadRamBytes,
    },
  };
}

export interface Qwen3OmniThinkerLaunchPlanInput {
  modelPath?: string;
  modelId?: string;
  mmprojPath?: string | null;
  totalVramBytes: number;
  hostRamBytes: number;
  /** Strictly opt-in (`true` required; off by default). */
  userOptIn?: boolean;
  /** Context window size in tokens (default `32_768`; `>= 65_536` enables asymmetric KV). */
  contextSize?: number;
  /** Optional explicit asymmetric KV toggle (`-ctk q8_0 -ctv q4_0 -fa on`). */
  asymmetricKv?: boolean;
  /** Optional decoupled GPU TTS (`Qwen3-TTS-0.6B`) on 32 GB+ tiers (strictly CPU-only on 24 GB). */
  wantGpuTts?: boolean;
  /** Talker audio-out request — STRICTLY refused on local `<= 32 GB` Thinker profiles! */
  enableTalker?: boolean;
  /** Optional `--n-cpu-moe` override within `6..8` on 24 GB tier. */
  cpuMoeLayersOverride?: number;
  /** Optional `--cache-ram` MiB override (defaults to host-RAM-scaled budget). */
  cacheRamMb?: number;
  /** Optional weight override for deterministic tests. */
  modelBytesOverride?: number;
  mmprojBytesOverride?: number;
}

export type Qwen3OmniThinkerLaunchPlanResult =
  | {
      allowed: true;
      code: "APPROVED";
      tier: Qwen3OmniThinkerTierPolicy["tier"];
      mode: "moe-cpu-spill" | "full-gpu" | "full-gpu-enterprise";
      nCpuMoe: number;
      talkerEnabled: false;
      ttsMode: "cpu-0-vram" | "qwen3-tts-0.6b-gpu";
      asymmetricKv: boolean;
      estimatedPeakVramGb: number;
      footprint: ManagedLlamaResourceFootprint;
      policy: Qwen3OmniThinkerTierPolicy;
      launchConfig: Partial<ManagedLlamaServerConfig>;
      reason: string;
    }
  | {
      allowed: false;
      code:
        | "LICENSE_BLOCKED"
        | "OPT_IN_REQUIRED"
        | "TALKER_DISABLED_LOCALLY"
        | "INSUFFICIENT_VRAM"
        | "INSUFFICIENT_HOST_RAM";
      tier: Qwen3OmniThinkerTierPolicy["tier"];
      talkerEnabled: false;
      recommendedAlternatives: readonly ("gemma-4-e4b-omni" | "vllm-omni")[];
      policy: Qwen3OmniThinkerTierPolicy | null;
      reason: string;
    };

/**
 * Resolves the opt-in `Qwen3-Omni-30B-A3B-Thinker` launch plan (`VO-8b`):
 * - Hard-blocks `Qwen2.5-Omni-3B` (non-commercial) & `Gemma 3n` (non-Apache-2.0).
 * - Strictly opt-in (`userOptIn: true` required) and NEVER enables Talker locally (`<= 32 GB`).
 * - `<= 16 GB` VRAM: refused locally (recommends `Gemma 4 E4B` swap-in or BYO pinned-mTLS LAN `vLLM-Omni`).
 * - `24 GB` VRAM: requires `>= 32 GB` host RAM + `--n-cpu-moe 6..8` + 0-VRAM CPU TTS (`~21.5 GiB` peak VRAM).
 * - `32 GB` VRAM: full GPU (`--n-cpu-moe 0`) + optional `Qwen3-TTS-0.6B` decoupled TTS (`~25.7–26.7 GiB` peak VRAM).
 */
export function resolveQwen3OmniThinkerLaunchPlan(
  input: Qwen3OmniThinkerLaunchPlanInput,
): Qwen3OmniThinkerLaunchPlanResult {
  const modelId = input.modelId?.trim() || "Qwen3-Omni-30B-A3B-Thinker";
  const modelPath = input.modelPath?.trim() || "Qwen3-Omni-30B-A3B-Thinker-Q4_K_M.gguf";
  const mmprojPath =
    input.mmprojPath === undefined
      ? "Qwen3-Omni-30B-A3B-Thinker-mmproj-F16.gguf"
      : input.mmprojPath;

  const licenseCheck = checkOmniInferenceModelLicense(`${modelId} ${modelPath}`);
  if (!licenseCheck.allowed) {
    return {
      allowed: false,
      code: "LICENSE_BLOCKED",
      tier: evaluateQwen3OmniThinkerTierPolicy({
        totalVramBytes: input.totalVramBytes,
        systemRamBytes: input.hostRamBytes,
      }).tier,
      talkerEnabled: false,
      recommendedAlternatives: ["gemma-4-e4b-omni", "vllm-omni"],
      policy: null,
      reason: licenseCheck.reason,
    };
  }

  const policy = evaluateQwen3OmniThinkerTierPolicy({
    totalVramBytes: input.totalVramBytes,
    systemRamBytes: input.hostRamBytes,
    wantGpuTts: input.wantGpuTts,
  });

  if (input.userOptIn !== true) {
    return {
      allowed: false,
      code: "OPT_IN_REQUIRED",
      tier: policy.tier,
      talkerEnabled: false,
      recommendedAlternatives: policy.recommendedAlternatives,
      policy,
      reason:
        "Qwen3-Omni-30B-A3B-Thinker is strictly opt-in (`userOptIn: true` required) and disabled by default.",
    };
  }

  if (input.enableTalker === true) {
    return {
      allowed: false,
      code: "TALKER_DISABLED_LOCALLY",
      tier: policy.tier,
      talkerEnabled: false,
      recommendedAlternatives: ["vllm-omni"],
      policy,
      reason:
        "Refused local Qwen3-Omni Talker: Talker is strictly disabled on <= 32 GB local profiles (use decoupled CPU TTS / optional Qwen3-TTS-0.6B on 32 GB, or BYO Enterprise pinned-mTLS LAN vLLM-Omni on >= 48 GB).",
    };
  }

  if (!policy.allowed) {
    return {
      allowed: false,
      code: policy.code === "INSUFFICIENT_HOST_RAM" ? "INSUFFICIENT_HOST_RAM" : "INSUFFICIENT_VRAM",
      tier: policy.tier,
      talkerEnabled: false,
      recommendedAlternatives: policy.recommendedAlternatives,
      policy,
      reason: policy.reason,
    };
  }

  const is24Gb = policy.tier === "24gb";
  const nCpuMoe = is24Gb
    ? Math.max(
        policy.minNCpuMoe,
        Math.min(
          policy.maxNCpuMoe,
          typeof input.cpuMoeLayersOverride === "number" && Number.isFinite(input.cpuMoeLayersOverride)
            ? Math.trunc(input.cpuMoeLayersOverride)
            : policy.recommendedNCpuMoe,
        ),
      )
    : 0;

  const contextSize = Math.max(8_192, Math.trunc(input.contextSize ?? 32_768));
  const asymmetricKv =
    input.asymmetricKv !== undefined ? input.asymmetricKv : contextSize >= 65_536;
  const kvKeyPrecision: LlamaCliKvPrecision = "q8_0";
  const kvValuePrecision: LlamaCliKvPrecision = asymmetricKv ? "q4_0" : "q8_0";
  const cacheRamMb =
    typeof input.cacheRamMb === "number" && Number.isFinite(input.cacheRamMb) && input.cacheRamMb >= 0
      ? Math.round(input.cacheRamMb)
      : resolveDefaultCacheRamMb(input.hostRamBytes);
  const ttsMode: "cpu-0-vram" | "qwen3-tts-0.6b-gpu" =
    !is24Gb && input.wantGpuTts === true ? "qwen3-tts-0.6b-gpu" : "cpu-0-vram";

  const footprint = estimateManagedLlamaResourceFootprint({
    modelPath,
    mmprojPath,
    modelId,
    gpuLayers: "99",
    contextSize,
    kvKeyPrecision,
    kvValuePrecision,
    parallelSlots: 2,
    kvUnified: true,
    mtpEnabled: false,
    cpuMoeLayers: nCpuMoe > 0 ? nCpuMoe : null,
    cacheRamMb,
    audioInputActive: true,
    modelBytesOverride: input.modelBytesOverride ?? QWEN3_OMNI_THINKER_DEFAULT_WEIGHTS_BYTES,
    mmprojBytesOverride: input.mmprojBytesOverride ?? (mmprojPath ? QWEN3_OMNI_THINKER_MMPROJ_BYTES : 0),
  });

  const extraTtsVramBytes = ttsMode === "qwen3-tts-0.6b-gpu" ? QWEN3_TTS_06B_GPU_VRAM_BYTES : 0;
  const estimatedPeakVramGb = Number(((footprint.vramBytes + extraTtsVramBytes) / GIB).toFixed(2));

  return {
    allowed: true,
    code: "APPROVED",
    tier: policy.tier,
    mode: policy.mode === "refused" ? "full-gpu" : policy.mode,
    nCpuMoe,
    talkerEnabled: false,
    ttsMode,
    asymmetricKv,
    estimatedPeakVramGb,
    footprint,
    policy,
    launchConfig: {
      enabled: true,
      modelPath,
      modelId,
      mmprojPath,
      contextSize,
      gpuLayers: "99",
      flashAttention: true,
      asymmetricKv,
      kvCacheKeyPrecision: kvKeyPrecision,
      kvCacheValuePrecision: kvValuePrecision,
      cpuMoeLayers: nCpuMoe > 0 ? nCpuMoe : null,
      cacheRamMb,
      supportsAudioInput: true,
    },
    reason: policy.reason,
  };
}

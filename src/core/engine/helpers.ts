import { stat } from "node:fs/promises";
import type {
  ChatHistoryItem,
  ChatSessionModelFunctions,
  LlamaChatSession,
  LlamaContextOptions,
  LlamaContextSequence,
  LlamaModel,
  LlamaModelOptions,
  Token,
} from "node-llama-cpp";
import { BrainNeedsGraphicsCardError } from "../cpuWeightGuard.ts";
import type { CustomBrainModelEntry } from "../customBrainModel.ts";
import { detectVulkanFlashAttentionDrop, type ComputeBackend } from "../hardwareTuner.ts";
import { scrubTextForCloud } from "../hybridPipeline.ts";
import {
  buildLlamaCpp10Args,
  isDownloaded,
  resolveBrain,
  resolveMtpLaunchConfig,
  type BrainModel,
  type ReasoningHistoryRule,
  type ResolvedModel,
} from "../models.ts";
import {
  GAME_CHECK_EVERY_MS,
  GIB,
  type FallbackLoadOptions,
  type LoadableModel,
  type ModelContextLoader,
} from "./shared.ts";

/**
 * What to do after a look at the card while she rests: give the memory back now, or
 * look again in this many milliseconds. With a game running she waits out the rest of
 * her patience (a follow-up question usually comes within the minute) and no longer.
 */
export function afterLookingForGame(
  game: string | null,
  restedMs: number,
  patienceMs: number,
): "give back" | number {
  if (game === null) return GAME_CHECK_EVERY_MS;
  if (restedMs >= patienceMs) return "give back";
  return Math.min(Math.max(1000, patienceMs - restedMs), GAME_CHECK_EVERY_MS);
}

/** The part of a working space's settings that lays a tuning over the model. */
export function tuned(adapter: string | null): { lora?: { adapters: { filePath: string }[] } } {
  return adapter === null ? {} : { lora: { adapters: [{ filePath: adapter }] } };
}

/** True when model/context allocation failed due to tight VRAM or memory constraints. */
export function isVramMemoryError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  // Not started because too much would stay on the processor: with a card, a smaller working
  // space may put more of it there; without one, nothing will.
  if (error instanceof BrainNeedsGraphicsCardError) return error.reason === "gpu-busy";
  // node-llama-cpp's InsufficientMemoryError sets no `name`, so its class is read as well.
  if (error.name === "InsufficientMemoryError") return true;
  if (error.constructor.name === "InsufficientMemoryError") return true;
  return /^not enough vram to fit the model|too large for the available (?:VRAM|RAM|resources)|insufficient.*(?:vram|memory)|out of memory|cuda.*alloc|failed to allocate/i.test(
    error.message,
  );
}

/** True when llama.cpp rejected quantized V-cache because Vulkan or the driver disabled Flash Attention. */
export function isVulkanFlashAttentionKvError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  return detectVulkanFlashAttentionDrop(error.message);
}

const INLINE_THOUGHT_TAG_RE =
  /<(?:think|thought|\|thought\|)>[\s\S]*?<\/?(?:think|thought|\|thought\|)>/gi;

function isModelResponseActiveToolTurn(
  response: Extract<ChatHistoryItem, { type: "model" }>["response"],
): boolean {
  for (let i = response.length - 1; i >= 0; i -= 1) {
    const part = response[i];
    if (!part) continue;
    if (typeof part === "string") {
      if (part.trim() === "") continue;
      return false;
    }
    if (part.type === "segment" && part.segmentType === "thought") {
      continue;
    }
    if (part.type === "functionCall") {
      return true;
    }
    return false;
  }
  return false;
}

function stripThoughtsFromModelResponse(
  response: Extract<ChatHistoryItem, { type: "model" }>["response"],
): Extract<ChatHistoryItem, { type: "model" }>["response"] {
  const cleaned: Extract<ChatHistoryItem, { type: "model" }>["response"] = [];
  for (const part of response) {
    if (typeof part === "string") {
      const stripped = part.replace(INLINE_THOUGHT_TAG_RE, "").replace(/^\s*\n+/, "");
      if (stripped.length > 0) cleaned.push(stripped);
      continue;
    }
    if (part.type === "segment" && part.segmentType === "thought") {
      continue;
    }
    cleaned.push(part);
  }
  return cleaned;
}

/**
 * Applies per-family reasoning-history retention rules to a conversation history:
 * - Qwen3.8 / Qwen3.6 / Qwen3.5 / GLM-4.7-Flash (`preservePriorTurnThoughtsOnNextUserTurn: true`):
 *   preserves thinking blocks across tool turns and subsequent turns.
 * - Gemma 4 (`preservePriorTurnThoughtsOnNextUserTurn: false`, `preserveThinkingDuringToolTurns: true`):
 *   strips prior completed turns' thoughts before the next user turn, while preserving thoughts
 *   during an active tool-call turn.
 */
export function applyReasoningHistoryPolicy(
  history: readonly ChatHistoryItem[],
  rule: ReasoningHistoryRule,
  options?: { activeToolTurn?: boolean },
): ChatHistoryItem[] {
  if (rule.preservePriorTurnThoughtsOnNextUserTurn) {
    return history.map((item) =>
      item.type === "model" ? { ...item, response: [...item.response] } : { ...item },
    );
  }

  const lastIndex = history.length - 1;
  const lastItem = lastIndex >= 0 ? history[lastIndex] : undefined;
  const keepTrailingThoughts =
    rule.preserveThinkingDuringToolTurns &&
    lastItem?.type === "model" &&
    (options?.activeToolTurn === true ||
      (options?.activeToolTurn === undefined && isModelResponseActiveToolTurn(lastItem.response)));

  return history.map((item, idx) => {
    if (item.type !== "model") return { ...item };
    if (keepTrailingThoughts && idx === lastIndex) {
      return { ...item, response: [...item.response] };
    }
    return {
      ...item,
      response: stripThoughtsFromModelResponse(item.response),
    };
  });
}

/**
 * Loads a GGUF model and creates its context with progressive VRAM-pressure & Vulkan-FA fallbacks:
 * 1) Normal GPU offload reserving context headroom (and Q8_0 KV when free VRAM < 2.5 GB, strictly
 *    guarding against Vulkan `V cache quantization requires flash_attn` crashes when FA is unsupported),
 * 2) Tight-VRAM retry capped at 8192 max / 2048 min tokens with Q8_0 KV (or unquantized V on non-FA Vulkan),
 * 3) Full CPU+RAM offload (`gpuLayers: 0`) so another GPU-heavy app never bricks chat.
 */
export async function loadModelAndContextWithFallback<M extends LoadableModel<unknown>>(
  loader: ModelContextLoader<M>,
  opts: FallbackLoadOptions,
): Promise<{
  model: M;
  context: Awaited<ReturnType<M["createContext"]>>;
  cpuFallback: boolean;
  flashAttentionFallback?: boolean;
}> {
  const minCtx = Math.min(4096, opts.effectiveContextSize);
  const lowFreeVram =
    opts.freeVramBytes !== null && opts.freeVramBytes > 0 && opts.freeVramBytes < 2.5 * GIB;
  const attemptLean = opts.effectiveLean || (lowFreeVram && opts.allowLeanKv);
  const vulkanFaBlocked =
    opts.computeBackend === "vulkan" && opts.vulkanFlashAttentionSupported === false;

  const attempt = async (
    gpuLayers: LlamaModelOptions["gpuLayers"],
    minContext: number,
    maxContext: number,
    useLeanKv: boolean,
    allowQuantizedKvValue: boolean,
  ): Promise<{ model: M; context: Awaited<ReturnType<M["createContext"]>> }> => {
    let model: M | null = null;
    try {
      opts.signal?.throwIfAborted();
      const requestFlash = useLeanKv && opts.allowLeanKv && allowQuantizedKvValue;
      const modelOptions: LlamaModelOptions = {
        modelPath: opts.modelPath,
        gpuLayers,
        defaultContextFlashAttention: !allowQuantizedKvValue ? false : requestFlash ? true : "auto",
        ...(opts.signal ? { loadSignal: opts.signal } : {}),
      };
      await opts.checkCpuWeights?.(modelOptions);
      model = await loader.loadModel(modelOptions);
      const canUseQ8Kv = requestFlash && model.flashAttentionSupported;
      const context = (await model.createContext({
        contextSize: { min: minContext, max: maxContext },
        ...(opts.signal ? { createSignal: opts.signal } : {}),
        ...(opts.processorOnly ? { threads: opts.processorOnly.threads } : {}),
        ...tuned(opts.adapter),
        ...(!allowQuantizedKvValue
          ? { flashAttention: false }
          : canUseQ8Kv
            ? {
                flashAttention: true,
                experimentalKvCacheKeyType: "Q8_0" as const,
                experimentalKvCacheValueType: "Q8_0" as const,
              }
            : {}),
      })) as Awaited<ReturnType<M["createContext"]>>;
      return { model, context };
    } catch (error) {
      await model?.dispose().catch(() => undefined);
      throw error;
    }
  };

  try {
    const first = await attempt(
      opts.processorOnly ? 0 : { fitContext: { contextSize: minCtx } },
      minCtx,
      opts.effectiveContextSize,
      attemptLean,
      !vulkanFaBlocked,
    );
    return {
      ...first,
      cpuFallback: false,
      ...(vulkanFaBlocked ? { flashAttentionFallback: true } : {}),
    };
  } catch (error1) {
    // Told to stop: no other way of loading is tried.
    if (opts.signal?.aborted) throw error1;
    // Runtime Vulkan Flash-Attention drop guard: retry immediately on GPU with FA off & unquantized V cache.
    if (isVulkanFlashAttentionKvError(error1) && !vulkanFaBlocked) {
      const safeGpu = await attempt(
        opts.processorOnly ? 0 : { fitContext: { contextSize: minCtx } },
        minCtx,
        opts.effectiveContextSize,
        false,
        false,
      );
      return { ...safeGpu, cpuFallback: false, flashAttentionFallback: true };
    }
    if (!isVramMemoryError(error1) || opts.processorOnly) throw error1;
    const cappedMax = Math.min(8192, opts.effectiveContextSize);
    const relaxedMin = Math.min(2048, cappedMax);
    try {
      const second = await attempt(
        { fitContext: { contextSize: relaxedMin } },
        relaxedMin,
        cappedMax,
        opts.allowLeanKv,
        !vulkanFaBlocked,
      );
      return {
        ...second,
        cpuFallback: false,
        ...(vulkanFaBlocked ? { flashAttentionFallback: true } : {}),
      };
    } catch (error2) {
      if (opts.signal?.aborted) throw error2;
      if (isVulkanFlashAttentionKvError(error2)) {
        const safeSecond = await attempt(
          { fitContext: { contextSize: relaxedMin } },
          relaxedMin,
          cappedMax,
          false,
          false,
        );
        return { ...safeSecond, cpuFallback: false, flashAttentionFallback: true };
      }
      if (!isVramMemoryError(error2)) throw error2;
      const third = await attempt(0, relaxedMin, cappedMax, false, false);
      return { ...third, cpuFallback: true };
    }
  }
}

/**
 * Builds `LlamaContextOptions` for temporary side-question / background-worker contexts,
 * enabling Flash Attention + `Q8_0` KV quantization whenever safe so secondary contexts
 * never double VRAM usage with unquantized FP16 KV caches — while strictly keeping V-cache
 * unquantized when Vulkan Flash Attention is disabled or unsupported.
 */
export function buildLocalSideContextOptions(options: {
  contextSize: { min: number; max: number };
  adapter: string | null;
  flashAttentionSupported: boolean;
  computeBackend?: ComputeBackend;
  vulkanFlashAttentionSupported?: boolean;
}): LlamaContextOptions {
  const vulkanFaBlocked =
    options.computeBackend === "vulkan" && options.vulkanFlashAttentionSupported === false;
  const canUseQ8Kv = !vulkanFaBlocked && options.flashAttentionSupported;
  return {
    contextSize: options.contextSize,
    ...tuned(options.adapter),
    ...(vulkanFaBlocked
      ? { flashAttention: false }
      : canUseQ8Kv
        ? {
            flashAttention: true,
            experimentalKvCacheKeyType: "Q8_0" as const,
            experimentalKvCacheValueType: "Q8_0" as const,
          }
        : {}),
  };
}

/**
 * Builds native llama.cpp / `llama-server` CLI arguments for a model with Multi-Token Prediction
 * (`--spec-type draft-mtp`), keeping Q8_0 KV quantization on the main sequence while leaving the
 * small MTP draft cache unquantized (`f16`), plus Vulkan FA safety and optional MoE CPU offload.
 */
export function buildEngineLlamaCppArgs(options: {
  modelPath: string;
  model?: Pick<BrainModel, "supportsMtp" | "fileName" | "label"> | null;
  contextSize: number;
  lean?: boolean;
  mtpEnabled?: boolean;
  mtpDraftTokens?: number;
  flashAttentionSafe?: boolean;
  moeCpuOffloadLayers?: number;
  moeTensorOverride?: string | null;
}): {
  args: string[];
  mtp: ReturnType<typeof resolveMtpLaunchConfig>;
} {
  const flashSafe = options.flashAttentionSafe !== false;
  const mtp = resolveMtpLaunchConfig(options.model, {
    enabled: options.mtpEnabled,
    draftTokens: options.mtpDraftTokens,
    flashAttentionSafe: flashSafe,
    preferQuantizedMainKv: options.lean !== false,
  });

  const args = buildLlamaCpp10Args({
    modelPath: options.modelPath,
    contextSize: options.contextSize,
    flashAttention: flashSafe,
    ...(mtp.enabled
      ? {
          mtpDraftTokens: mtp.mtpDraftTokens,
          mtpDraftKvPrecision: mtp.mtpDraftKvPrecision,
          kvCacheKeyPrecision: mtp.mainKvKeyPrecision,
          kvCacheValuePrecision: mtp.mainKvValuePrecision,
        }
      : options.lean
        ? {
            kvCacheKeyPrecision: "q8_0",
            kvCacheValuePrecision: flashSafe ? "q8_0" : "f16",
          }
        : {}),
    ...(options.moeTensorOverride
      ? { moeTensorOverride: options.moeTensorOverride }
      : options.moeCpuOffloadLayers
        ? { moeCpuOffloadLayers: options.moeCpuOffloadLayers }
        : {}),
  });

  return { args, mtp };
}

export async function isFile(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isFile();
  } catch {
    return false;
  }
}

/**
 * Keeps a copy of the model's state at this point under a name of its own.
 *
 * The library's public `takeCheckpoint` puts the copy among the ones it takes by
 * itself at every reply, of which it keeps the latest 32: in a long conversation the
 * oldest, which is this one, would be dropped. Copies with a name are counted apart.
 * The call for that is not part of the library's public face, so it is looked for and
 * the public one used when it is not there.
 */
export async function takeNamedCheckpoint(
  sequence: LlamaContextSequence,
  name: "instructions" | "tools",
): Promise<void> {
  const inner = sequence as unknown as {
    _takeNamedCheckpoint?: (name: string, most: number) => Promise<void>;
  };
  if (typeof inner._takeNamedCheckpoint === "function") {
    await inner._takeNamedCheckpoint(name, 1);
  } else {
    await sequence.takeCheckpoint();
  }
}

/**
 * The tokens her prompt starts with whatever tools are offered: her instructions, up to
 * where the list of tools begins. Found by writing the start of the prompt twice, with
 * these tools and with none, and keeping what the two have in common.
 */
export function instructionsAlone(
  session: LlamaChatSession,
  model: LlamaModel,
  functions: ChatSessionModelFunctions,
): Token[] {
  const written = (offered: ChatSessionModelFunctions | undefined): Token[] =>
    session.chatWrapper
      .generateContextState({
        chatHistory: [...session.getChatHistory(), { type: "user", text: "" }],
        ...(offered ? { availableFunctions: offered } : {}),
        documentFunctionParams: true,
      })
      .contextText.tokenize(model.tokenizer);
  if (Object.keys(functions).length === 0) return [];
  const withTools = written(functions);
  const without = written(undefined);
  let shared = 0;
  while (
    shared < withTools.length &&
    shared < without.length &&
    withTools[shared] === without[shared]
  ) {
    shared += 1;
  }
  return withTools.slice(0, shared);
}

export function sanitizeHistoryForCloud(
  items: readonly ChatHistoryItem[],
  homeDir?: string,
  userName?: string,
): ChatHistoryItem[] {
  const out: ChatHistoryItem[] = [];
  for (const item of items) {
    if (item.type === "system") continue;
    if (item.type === "user") {
      out.push({
        type: "user",
        text: scrubTextForCloud(item.text, new Map(), homeDir, userName),
      });
      continue;
    }
    if (item.type === "model") {
      const hadUnsaved = item.response.some(
        (part) =>
          typeof part === "object" && part.type === "functionCall" && part.name === "notifications",
      );
      if (hadUnsaved) {
        out.push({
          type: "model",
          response: ["(ephemeral notification exchange omitted)"],
        });
        continue;
      }
      const textParts: string[] = [];
      for (const part of item.response) {
        if (typeof part === "string" && part.trim().length > 0) {
          textParts.push(scrubTextForCloud(part, new Map(), homeDir, userName));
        }
      }
      out.push({
        type: "model",
        response: textParts.length > 0 ? textParts : ["[local tool activity omitted]"],
      });
    }
  }
  return out;
}

/**
 * Under `choice: "auto"`, selects the largest fitting local brain (`large` -> `standard` -> `small`)
 * already present on disk so first boot never triggers an unprompted multi-GB download when a
 * compatible brain is already installed.
 */
export async function pickOnDiskAutoBrainFallback(opts: {
  chosen: ResolvedModel;
  modelsDir: string;
  totalVramBytes: number | null;
  customBrains?: readonly CustomBrainModelEntry[];
  isDownloadedFn?: (model: ResolvedModel) => Promise<boolean>;
}): Promise<ResolvedModel | null> {
  const checkDownloaded = opts.isDownloadedFn ?? isDownloaded;
  const cardVramGb = (opts.totalVramBytes ?? 0) / GIB;
  const autoFallbackTiers: readonly BrainModel["id"][] = ["large", "standard", "small"];
  for (const tier of autoFallbackTiers) {
    const cand = resolveBrain(tier, opts.modelsDir, opts.totalVramBytes, opts.customBrains);
    if (cand.path === opts.chosen.path) continue;
    const requiredGb = cand.download?.vramGb ?? 0;
    if (cardVramGb > 0 && tier !== "small" && requiredGb > cardVramGb) continue;
    if (await checkDownloaded(cand)) {
      return cand;
    }
  }
  return null;
}

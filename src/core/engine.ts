import { createHash } from "node:crypto";
import { mkdir, rm, stat } from "node:fs/promises";
import { basename } from "node:path";
import type * as NodeLlamaCpp from "node-llama-cpp";
import type {
  ChatHistoryItem,
  ChatSessionModelFunctions,
  Llama,
  LlamaChatSession,
  LlamaContext,
  LlamaContextOptions,
  LlamaContextSequence,
  LlamaModel,
  LlamaModelOptions,
  Token,
  TokenBias,
} from "node-llama-cpp";
import {
  BrainNeedsGraphicsCardError,
  cpuWeightCheckFor,
  type CpuWeightCheck,
} from "./cpuWeightGuard.ts";
import type { WordLogitBiasCarrier } from "./llamaServerBackend.ts";

type NodeLlamaCppModule = typeof NodeLlamaCpp;
let nodeLlamaCppPromise: Promise<NodeLlamaCppModule> | null = null;

/** Lazily loads `node-llama-cpp` on first local GGUF use so daemon cold-boot stays <1.5 s / <300 MiB RSS. */
async function loadNodeLlamaCpp(): Promise<NodeLlamaCppModule> {
  nodeLlamaCppPromise ??= import("node-llama-cpp").catch((error: unknown) => {
    nodeLlamaCppPromise = null;
    throw error;
  });
  return nodeLlamaCppPromise;
}
import type { CustomBrainModelEntry } from "./customBrainModel.ts";
import {
  detectVulkanFlashAttentionDrop,
  recommendHardwareTier,
  recommendModelRunPlan,
  selectComputeBackend,
  type ComputeBackend,
  type HardwareProfile,
} from "./hardwareTuner.ts";
import type { ResourceGovernor, VramBudgetProfileSetting } from "./resourceGovernor.ts";
import {
  computeDownloadStats,
  downloadModelResumable,
  probeDiskSpace,
} from "./modelBundle.ts";
import {
  gateSessionSteps,
  noGateRefusal,
  serverCallTarget,
  type ModelCallGate,
  type ModelCallPermit,
  type ModelCallPurpose,
} from "./modelCallGate.ts";
import {
  classifyInferenceEndpoint,
  describeEffectiveInferenceLocality,
  describeInferenceLocality,
  openAiSideQuestionOutcome,
  OpenAiCompatibleSession,
  type BeforeModelStepHook,
  type BeforeModelStepResult,
  type ChatSessionLike,
  type EffectiveInferenceLocality,
  type EffectiveInferenceLocalityInput,
  type InferenceBackendConfig,
  type InferenceScope,
} from "./openaiBackend.ts";
import {
  DataRoutingPolicy,
  DataRoutingPolicyViolationError,
} from "./dataRoutingPolicy.ts";
import {
  collectOffMachinePrivacySignals,
  ExclusionPolicy,
  findExclusionPolicyViolation,
} from "./exclusionPolicy.ts";
import { scrubTextForCloud } from "./hybridPipeline.ts";
import { withToolAwareContextFit } from "./contextFit.ts";
import {
  ensureFileMatchesPin,
  fileMatchesPin,
  isWellFormedPin,
  recordPinVerified,
  verifiedMarkerPath,
} from "./pinnedDigest.ts";
import type { ModelBinding, ModelRouter, TaskRoutingContext } from "./modelRouter.ts";
import type { OfflineCoordinator } from "./offlineCoordinator.ts";
import {
  adapterBaseUrl,
  isLocalOnlyLocality,
  type ProviderKind,
  type ProviderLocality,
} from "./providers/types.ts";
import type { LocalLlamaBridge } from "./providers/localLlama.ts";
import { brainNeedsGraphicsCard } from "./selfRepair/signature.ts";
import {
  CLOSING_WRAP_UP_PROMPT,
  DEFAULT_MAX_TOOL_STEPS,
  TOOL_STEP_LIMIT_REFUSAL,
} from "./sharedToolLoop.ts";
import type { TurnHookPipeline } from "./turnHooks.ts";

export { CLOSING_WRAP_UP_PROMPT, DEFAULT_MAX_TOOL_STEPS, TOOL_STEP_LIMIT_REFUSAL };
import {
  BRAIN_MODELS,
  buildLlamaCpp10Args,
  findCatalogEntry,
  isDownloaded,
  isDownloadedSync,
  resolveBrain,
  resolveMtpLaunchConfig,
  resolveReasoningHistoryRule,
  type BrainChoice,
  type BrainModel,
  type ReasoningHistoryRule,
  type ResolvedModel,
} from "./models.ts";

/** Why a turn kept on this machine could not run there. */
const LOCAL_MODEL_NOT_HERE =
  "No local model is on this machine, and a turn kept here instead of where it is bound does not download one.";

/** A repair's check that the loaded model answers: a few tokens, nothing from the conversation. */
const REPAIR_VERIFY_INSTRUCTIONS = "Answer with one word.";
const REPAIR_VERIFY_PROMPT = "Say OK.";
const REPAIR_VERIFY_MAX_TOKENS = 8;
const REPAIR_REPLY_RUNNING = "A reply is running; the brain file was left alone.";
const DOWNLOAD_PAUSED = "The brain's download is paused; only he resumes it.";
const REPAIR_LOAD_STOPPED = "Her brain's reload was stopped: the repair's time for it ran out.";
/** What a download stopped with a repair's reload says; it is no pause of his. */
const REPAIR_DOWNLOAD_STOPPED =
  "The brain's download stopped when a repair's time for it ran out. It picks up where it left off at the next load.";

export type EngineStatus =
  | {
      stage: "downloading";
      label: string;
      received: number;
      total: number;
      bytesPerSec?: number;
      etaSeconds?: number | null;
      paused?: boolean;
      error?: string | null;
      freeDiskBytes?: number | null;
    }
  | { stage: "loading"; label: string }
  | { stage: "ready"; label: string }
  /** The model has been put away to free its memory. */
  | {
      stage: "resting";
      label: string;
      /** The game the memory was given back to. */ game?: string;
    };

export interface ModelDownloadState {
  state: "idle" | "downloading" | "paused" | "verifying" | "ready" | "error";
  tier: string;
  label: string;
  received: number;
  total: number;
  bytesPerSec: number;
  etaSeconds: number | null;
  freeDiskBytes: number | null;
  requiredBytes: number;
  error: string | null;
}

export interface DiskSpaceCheck {
  availableBytes: number;
  requiredBytes: number;
  enough: boolean;
  label: string;
  alreadyDownloaded: boolean;
}

export interface EngineOptions {
  modelsDir: string;
  choice: BrainChoice;
  /** Upper bound for the working context, in tokens. Less is used when memory is short. */
  contextSize: number;
  /** Free the model's memory after this long without a message. 0 keeps it loaded. */
  idleUnloadMs: number;
  /**
   * Hold the conversation in less graphics memory, at no cost that her tests can find.
   * Only for the models she ships with: the setting is not safe on files she has never
   * been tried with.
   */
  lean?: boolean;
  /**
   * Run on the processor alone, with this many threads, and leave the graphics card
   * untouched. Many times slower; for trying her out while the card is busy with a game.
   */
  processorOnly?: { threads: number };
  /**
   * Where the tuning for a model file is kept, or null when it has none. A tuning is a
   * small file of adjustments to the model's weights (a LoRA adapter), trained on her
   * own way of doing things, and is laid over the model when it is loaded.
   */
  adapterFor?: (model: ResolvedModel) => string | null;
  /**
   * Says which game has the graphics card right now, or null. When given, the model is
   * put away soon after each reply while a game is running, and "auto" takes the small
   * model when the standard one no longer fits beside what is on the card.
   */
  gameOnCard?: () => Promise<string | null>;
  /** Optional first-launch/live hardware profiler for auto tier + KV/quantization sizing. */
  hardwareProfile?: () => Promise<HardwareProfile>;
  /** Optional unified VRAM + CPU RAM ResourceGovernor for slot tracking & arbitration. */
  resourceGovernor?: ResourceGovernor;
  /** Optional explicit VRAM budget profile override (`config.hardware.vramBudgetProfile`). */
  vramBudgetProfile?: VramBudgetProfileSetting;
  /** Optional provider for registered BYO custom brain entries (`custom:<id>`). */
  customBrains?: () => readonly CustomBrainModelEntry[];
  /** How soon after a reply the model is put away while a game is running. */
  yieldAfterMs?: number;
  /** Optional feature-flagged turn hook pipeline (`turnHooks.ts`). */
  turnHooks?: TurnHookPipeline;
  /** Optional OpenAI-compatible server backend (Ollama, LM Studio, llama-server, LAN PC). Default is local GGUF. */
  inference?: InferenceBackendConfig;
  /** Optional native llama.cpp Multi-Token Prediction (`--spec-type draft-mtp`) configuration. */
  mtp?: {
    enabled?: boolean;
    draftTokens?: number;
  };
  /** Optional compute backend preference (`auto` | `cuda` | `rocm` | `vulkan` | `metal` | `cpu`). */
  preferredBackend?: "auto" | ComputeBackend;
  /** Optional Vulkan Flash-Attention preflight flag (false prevents V-cache quantization on Vulkan). */
  vulkanFlashAttentionSupported?: boolean;
  /** Optional fetch implementation override for testing OpenAI-compatible backends. */
  fetchImpl?: typeof fetch;
  /** Optional multi-provider model router for per-task model switching & cascade routing. */
  modelRouter?: ModelRouter;
  /** Optional live taint predicate forwarded to `ModelRouter` for `S-6b` Cloud Profile Card gating. */
  isSessionTainted?: () => boolean;
  /**
   * The consent gate a worker's or side question's call to an inference server off this
   * machine must pass (`modelCallGate.ts`). Without one, none is sent there.
   */
  modelCallGate?: ModelCallGate;
  /** Optional exclusion policy enforcing local-only apps/URLs/paths/titles. */
  exclusionPolicy?: ExclusionPolicy;
  /** Optional data routing policy enforcing local-only locks (e.g. ~/finance/**). */
  dataRoutingPolicy?: DataRoutingPolicy;
  /** Optional offline reduced-mode coordinator. */
  offlineCoordinator?: OfflineCoordinator;
  /** Active logical task ID used for per-task model routing (defaults to "default"). */
  activeTaskId?: string;
  /** Optional provider endpoint configs for effective locality reporting. */
  providerConfigs?: () => EffectiveInferenceLocalityInput["providers"];
  /** Optional user/home info for HybridPipeline cloud history scrubbing. */
  home?: string;
  userName?: string;
  onStatus(status: EngineStatus): void;
  onDownloadUpdate?(state: ModelDownloadState): void;
}

/** While a game is running the card is looked at this often, and only while she rests with the model loaded. */
const GAME_CHECK_EVERY_MS = 30_000;
const YIELD_AFTER_MS = 60_000;
const GIB = 1024 ** 3;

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
function tuned(adapter: string | null): { lora?: { adapters: { filePath: string }[] } } {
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

export interface ModelContextLoader<M> {
  loadModel(options: LlamaModelOptions): Promise<M>;
}

export interface LoadableModel<C> {
  readonly flashAttentionSupported: boolean;
  createContext(options?: LlamaContextOptions): Promise<C>;
  dispose(): Promise<void>;
}

export interface FallbackLoadOptions {
  modelPath: string;
  effectiveContextSize: number;
  effectiveLean: boolean;
  allowLeanKv: boolean;
  freeVramBytes: number | null;
  adapter: string | null;
  processorOnly?: { threads: number };
  /**
   * Run before each load with the options it is given: throws instead of starting a load that
   * would crash an Electron process (see cpuWeightGuard.ts). Absent where no load can: outside
   * Electron, and with a CUDA or Vulkan build.
   */
  checkCpuWeights?: CpuWeightCheck;
  /** Active compute backend (`cuda` / `rocm` / `vulkan` / `metal` / `cpu`). */
  computeBackend?: ComputeBackend;
  /** False when Vulkan preflight determined Flash Attention is unavailable/dropped. */
  vulkanFlashAttentionSupported?: boolean;
  /** Stops the load: given to llama.cpp as its load and context signal, and no fallback follows. */
  signal?: AbortSignal;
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

async function isFile(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isFile();
  } catch {
    return false;
  }
}

/** A separate conversation with the model for work done beside the main one. */
export interface EngineWorker {
  session:
    | LlamaChatSession
    | OpenAiCompatibleSession
    | (ChatSessionLike & {
        meter(): { input: number; output: number; held: number; size: number; kept: number };
      });
  /** Fires when the work must stop: the model is being let go. */
  signal: AbortSignal;
  /** Frees the worker's memory. Must always be called, however the work ended. */
  close(): Promise<void>;
}

interface Loaded {
  /** Lazily loaded `node-llama-cpp` runtime module bound to this loaded model. */
  llamaMod: NodeLlamaCppModule;
  /** The model file in use. */
  path: string;
  /** Its catalog entry, with the pinned digest, or null for a file of his own. */
  download: BrainModel | null;
  /** Loaded as a repair's work-around (`setRepairOverride`), not as his choice. */
  workAround: boolean;
  model: LlamaModel;
  context: LlamaContext;
  /** The conversation's place in the model's working memory. A session is built on it. */
  sequence: LlamaContextSequence;
  session: LlamaChatSession;
  label: string;
  /** The leaning on her choice of words, once worked out for this model; see `wordBias`. */
  bias?: { on: TokenBias; off: TokenBias };
  /** The tuning laid over the model, which every working space of it must be given too. */
  adapter: string | null;
  /**
   * The conversation was started over without putting the model away (see `renew`):
   * the session is gone and the next one is built from fresh instructions.
   */
  stale: boolean;
  /** Which instructions and tools the place to come back to was marked for; see `anchor`. */
  anchor: string | null;
  /**
   * Which instructions the earlier place, before the tools, was marked for; "none" once
   * marking it has been found not to work for this model's way of writing a prompt.
   */
  instructionsMark: string | null;
  /** Active compute backend used when this model was loaded (for side-context FA/KV safety). */
  computeBackend?: ComputeBackend;
  /** True when Vulkan Flash Attention was disabled/dropped for this load. */
  vulkanFaBlocked?: boolean;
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
async function takeNamedCheckpoint(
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
function instructionsAlone(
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
 * Runs the language model on this computer. The model is downloaded once, loaded when
 * first needed, and unloaded again after a while idle so its memory goes back to games
 * and other programs. The conversation survives unloading.
 */
export class LocalEngine {
  private options: EngineOptions;
  private llama: Llama | null = null;
  private loaded: Loaded | null = null;
  private loading: Promise<Loaded> | null = null;
  /** The load under way is a repair's work-around (set as `load` begins; see `endRepairOverride`). */
  private loadingWorkAround = false;
  /** The load under way was begun by a repair and no reply has come to wait on it. */
  private loadingForRepairOnly = false;
  /** Stops the load under way: given to llama.cpp as its load and context signal. */
  private loadAbort: AbortController | null = null;
  /** A load a repair has told to stop, still winding down: a reply waits it out, then loads afresh. */
  private stoppedLoad: Promise<Loaded> | null = null;
  /** Active OpenAI-compatible session when `options.inference.provider === "openai-compatible"`. */
  private remoteSession: OpenAiCompatibleSession | null = null;
  private remoteStale = false;
  private remoteSessionWasIsolated = false;
  private remoteSessionSyncedCount = 0;
  /**
   * Active routed provider session when `modelRouter` selects non-local provider for activeTaskId.
   * `moved`: the engine behind it was moved (G23), so the next `session` call opens a new one.
   */
  private routedSession: {
    key: string;
    session: ChatSessionLike;
    label: string;
    moved?: boolean;
  } | null = null;
  private routedStale = false;
  private routedSessionWasIsolated = false;
  private routedSessionSyncedCount = 0;
  private modelRouter?: ModelRouter;
  private exclusionPolicy?: ExclusionPolicy;
  private dataRoutingPolicy?: DataRoutingPolicy;
  private offlineCoordinator?: OfflineCoordinator;
  private activeTaskId: string;
  private activeTaskContext: TaskRoutingContext = {};
  /** The context `setActiveTask` was given, before the session lock is added. */
  private activeTaskBaseContext: TaskRoutingContext = {};
  /** The conversation so far, kept here while the model is not in memory. */
  private history: ChatHistoryItem[] = [];
  private idleTimer: NodeJS.Timeout | null = null;
  private gameTimer: NodeJS.Timeout | null = null;
  /** Counts the watches for a game begun or called off; see `watchForGame`. */
  private gameWatches = 0;
  /** Set while the model is being put away; see `unload`. */
  private unloading: Promise<void> | null = null;
  /** When the current rest began, for giving the card back to a game. */
  private restingSince = 0;
  /** Lets a download in progress be cancelled. */
  private download: AbortController | null = null;
  private bgDownloadPromise: Promise<ModelDownloadState> | null = null;
  private bgDownloadAbort: AbortController | null = null;
  private downloadPausedByUser = false;
  private lastDownloadChoice: BrainChoice | undefined;
  private dlState: ModelDownloadState = {
    state: "idle",
    tier: "",
    label: "",
    received: 0,
    total: 0,
    bytesPerSec: 0,
    etaSeconds: null,
    freeDiskBytes: null,
    requiredBytes: 0,
    error: null,
  };
  private downloadListener: ((state: ModelDownloadState) => void) | null = null;
  /** Work going on beside the conversation. It must have ended before the model is let go. */
  private readonly sideWorks = new Set<{ done: Promise<unknown>; stop: AbortController }>();
  /** One write-up at a time; see `sideQuestion`. */
  private answering = false;
  /** True between a reply ending and the next one starting. */
  private resting = false;
  /** True from the model being put away for a game until it next loads. */
  private restedForGame = false;
  /** Set by a load refused for want of a usable card, until one loads (`needsGraphicsCard`). */
  private refusedForCard = false;
  /** Loaded in place of the chosen brain while set; see `setRepairOverride`. */
  private repairOverride: ResolvedModel | null = null;
  private disposed = false;
  /** Last observed GPU total VRAM in bytes, shared with vision sidecar `"auto"` resolution. */
  private lastTotalVramBytes: number | null = null;
  /** True once a session has read strictly local-only data (blocks off-machine cloud egress). */
  private sessionLocalOnly = false;
  /**
   * True once a session has read untrusted/sensitive local data that also blocks owner-pinned
   * mTLS LAN/Tailscale PC<->Phone handoff & thread mirroring (NOT latched by clean untainted
   * `CompanionState` `[rapport]` or vocal `[tone]`).
   */
  private sessionLanHandoffBlocked = false;
  private modelCallGate?: ModelCallGate;
  /**
   * The model one turn was given with `--model`: it routes that task's conversation while
   * set, and changes no binding of the router's. See `beginRouteOverride`.
   */
  private routeOverride: { taskId: string; binding: ModelBinding; token: object } | null = null;

  constructor(options: EngineOptions) {
    this.options = options;
    this.modelRouter = options.modelRouter;
    this.modelCallGate = options.modelCallGate;
    this.exclusionPolicy = options.exclusionPolicy;
    this.dataRoutingPolicy = options.dataRoutingPolicy ?? options.modelRouter?.getDataRoutingPolicy();
    this.offlineCoordinator = options.offlineCoordinator;
    this.activeTaskId = options.activeTaskId ?? "default";
  }

  setExclusionPolicy(policy: ExclusionPolicy | undefined): void {
    this.exclusionPolicy = policy;
  }

  getExclusionPolicy(): ExclusionPolicy | undefined {
    return this.exclusionPolicy ?? this.modelRouter?.getExclusionPolicy();
  }

  getDataRoutingPolicy(): DataRoutingPolicy | undefined {
    return this.dataRoutingPolicy ?? this.modelRouter?.getDataRoutingPolicy();
  }

  setModelRouter(router: ModelRouter | undefined): void {
    this.syncHistoryFromActiveSession();
    this.modelRouter = router;
    if (router && !this.dataRoutingPolicy) {
      this.dataRoutingPolicy = router.getDataRoutingPolicy();
    }
    this.routedSession?.session.dispose();
    this.routedSession = null;
    this.routedStale = false;
  }

  getModelRouter(): ModelRouter | undefined {
    return this.modelRouter;
  }

  /** Attaches the consent gate for calls to an inference server off this machine. */
  setModelCallGate(gate: ModelCallGate | undefined): void {
    this.modelCallGate = gate;
  }

  /** What the active task's turn carries for routing: its data, and the local-only lock. */
  getActiveTaskContext(): TaskRoutingContext {
    return { ...this.activeTaskContext };
  }

  /**
   * Routes `taskId`'s conversation to `model` until the returned function is called, for a
   * one-off `--model` turn. No binding of the router's is changed, during or after: what
   * ends it only takes this override away, so a binding set meanwhile stands as it was set.
   */
  beginRouteOverride(
    taskId: string,
    model: { provider: ProviderKind; modelId: string },
  ): () => void {
    if (!this.modelRouter) return () => undefined;
    const key = taskId.trim() || "default";
    this.syncHistoryFromActiveSession();
    const token = {};
    this.routeOverride = {
      taskId: key,
      binding: {
        taskId: key,
        provider: model.provider,
        modelId: model.modelId.trim() || "auto",
        pinnedAt: new Date().toISOString(),
      },
      token,
    };
    this.routedStale = true;
    return () => {
      if (this.routeOverride?.token !== token) return;
      this.syncHistoryFromActiveSession();
      this.routeOverride = null;
      this.routedStale = true;
    };
  }

  /** The binding the conversation of `taskId` follows: a one-off override, else its own or "default". */
  private explicitBindingFor(taskId: string): ModelBinding | undefined {
    const key = taskId.trim() || "default";
    if (this.routeOverride?.taskId === key) return { ...this.routeOverride.binding };
    return this.modelRouter?.getExplicitBinding(key);
  }

  /** `explicitBindingFor`, falling back to the router's default (her local model). */
  private conversationBinding(taskId: string): ModelBinding | null {
    if (!this.modelRouter) return null;
    return (
      this.explicitBindingFor(taskId) ?? this.modelRouter.getBinding(taskId.trim() || "default")
    );
  }

  /** The route of `taskId`'s conversation, a one-off override included. */
  private resolveConversationRoute(taskId: string): ReturnType<ModelRouter["resolveForTask"]> {
    const router = this.modelRouter;
    if (!router) throw new Error("No model router.");
    const binding = this.conversationBinding(taskId);
    return binding
      ? router.resolveForBinding({ ...binding, taskId }, this.activeTaskContext)
      : router.resolveForTask(taskId, this.activeTaskContext);
  }

  markSessionLocalOnly(options?: { cloudOnly?: boolean }): void {
    this.sessionLocalOnly = true;
    if (options?.cloudOnly !== true) {
      this.sessionLanHandoffBlocked = true;
    }
    this.refreshActiveTaskContext();
  }

  /** Latches off-machine cloud egress lock without blocking owner-pinned LAN PC<->Phone handoff. */
  markSessionCloudEgressBlocked(): void {
    this.markSessionLocalOnly({ cloudOnly: true });
  }

  /** Latches both off-machine cloud egress lock and owner-pinned LAN PC<->Phone handoff lock. */
  markSessionLanHandoffBlocked(): void {
    this.markSessionLocalOnly({ cloudOnly: false });
  }

  clearSessionLocalOnly(): void {
    this.sessionLocalOnly = false;
    this.sessionLanHandoffBlocked = false;
    this.activeTaskBaseContext = {};
    this.refreshActiveTaskContext();
  }

  /** Whether this conversation has read local-only data and so blocks off-machine cloud egress. */
  isSessionLocalOnly(): boolean {
    return this.sessionLocalOnly;
  }

  /** Explicit alias for `isSessionLocalOnly()` (off-machine cloud egress lock). */
  isCloudEgressBlocked(): boolean {
    return this.sessionLocalOnly;
  }

  /**
   * Whether owner-pinned mTLS LAN/Tailscale PC<->Phone handoff & thread mirroring are blocked.
   * Clean untainted `CompanionState` `[rapport]` and vocal `[tone]` block cloud egress without
   * blocking LAN owner handoff.
   */
  isLanOwnerHandoffBlocked(): boolean {
    return this.sessionLanHandoffBlocked;
  }

  /**
   * The active task's routing context: what `setActiveTask` was given, plus the "local-only"
   * kind while the session is locked. Recomputed when the lock changes, so a new
   * conversation also takes the lock off the route reported before its first turn.
   */
  private refreshActiveTaskContext(): void {
    const base = this.activeTaskBaseContext;
    const kinds = this.sessionLocalOnly
      ? [...new Set([...(base.dataKinds ?? []), "local-only"])]
      : base.dataKinds;
    this.activeTaskContext = kinds !== undefined ? { ...base, dataKinds: kinds } : { ...base };
  }

  setActiveTask(taskId: string, context: TaskRoutingContext = {}): void {
    const nextTask = taskId.trim() || "default";
    this.activeTaskBaseContext = context;
    this.refreshActiveTaskContext();
    if (nextTask !== this.activeTaskId) {
      this.syncHistoryFromActiveSession();
      this.routedStale = true;
      this.activeTaskId = nextTask;
    }
  }

  getActiveTask(): string {
    return this.activeTaskId;
  }

  bindTaskModel(input: Parameters<ModelRouter["bindTask"]>[0]): ModelBinding | null {
    if (!this.modelRouter) return null;
    this.syncHistoryFromActiveSession();
    const binding = this.modelRouter.bindTask(input);
    this.routedStale = true;
    return binding;
  }

  unbindTaskModel(taskId: string): boolean {
    if (!this.modelRouter) return false;
    // Tasks without a binding of their own follow "default", so it can move the active one.
    const movesActive = taskId === this.activeTaskId || taskId === "default";
    if (movesActive) {
      this.syncHistoryFromActiveSession();
    }
    const removed = this.modelRouter.unbindTask(taskId);
    if (removed && movesActive) {
      this.routedStale = true;
    }
    return removed;
  }

  getDirectTaskBinding(taskId = "default"): ModelBinding | undefined {
    return this.modelRouter?.getDirectBinding(taskId);
  }

  restoreDirectTaskBinding(taskId: string, previous: ModelBinding | undefined): void {
    if (!this.modelRouter) return;
    if (taskId === this.activeTaskId) {
      this.syncHistoryFromActiveSession();
    }
    this.modelRouter.restoreDirectBinding(taskId, previous);
    if (taskId === this.activeTaskId) {
      this.routedStale = true;
    }
  }

  routeSummary(): {
    activeTaskId: string;
    binding: ModelBinding | null;
    offline: ReturnType<OfflineCoordinator["getState"]> | null;
  } {
    const explicitBinding = this.explicitBindingFor(this.activeTaskId) ?? null;
    const binding =
      this.options.inference?.provider === "openai-compatible"
        ? explicitBinding
        : this.conversationBinding(this.activeTaskId);
    return {
      activeTaskId: this.activeTaskId,
      binding,
      offline: this.offlineCoordinator ? this.offlineCoordinator.getState() : null,
    };
  }

  createLocalLlamaBridge(): LocalLlamaBridge {
    return {
      createNativeSession: (systemPrompt: string, sessionOptions?: { taskId?: string }) =>
        this.nativeLocalSession(systemPrompt, {
          download: this.boundToLocalModel(sessionOptions?.taskId),
        }) as unknown as Promise<ChatSessionLike>,
      // This adapter is "on this machine": what it is given (local-only work included) goes to
      // her own model, or to an inference server on this computer, never to one elsewhere.
      sideQuestion: (instructions: string, text: string, signal?: AbortSignal) =>
        this.activeRemoteConfig() && !this.inferenceServerIsHere()
          ? this.localModelSideQuestion(instructions, text, signal)
          : this.sideQuestion(instructions, text, signal, { recordedByCaller: true }),
      isAvailable: () => {
        const ok = this.hasLocalModelSync() || this.inferenceServerIsHere();
        return Promise.resolve(
          ok ? { ok } : { ok, reason: "Local GGUF model not yet downloaded." },
        );
      },
      hasModelReady: () => this.hasLocalModelSync() || this.inferenceServerIsHere(),
      getModelLabel: () => this.loaded?.label ?? String(this.options.choice),
      getContextWindow: () => this.options.contextSize,
    };
  }

  private syncHistoryFromActiveSession(): void {
    if (this.routedSession && !this.routedStale) {
      const items = this.routedSession.session
        .getChatHistory()
        .filter((item) => item.type !== "system");
      if (this.routedSessionWasIsolated) {
        if (items.length > this.routedSessionSyncedCount) {
          this.history.push(...items.slice(this.routedSessionSyncedCount));
          this.routedSessionSyncedCount = items.length;
        }
      } else {
        this.history = items;
      }
      return;
    }
    if (this.remoteSession && !this.remoteStale) {
      const items = this.remoteSession.getChatHistory().filter((item) => item.type !== "system");
      if (this.remoteSessionWasIsolated) {
        if (items.length > this.remoteSessionSyncedCount) {
          this.history.push(...items.slice(this.remoteSessionSyncedCount));
          this.remoteSessionSyncedCount = items.length;
        }
      } else {
        this.history = items;
      }
      return;
    }
    if (this.loaded && !this.loaded.stale) {
      this.history = this.loaded.session.getChatHistory().filter((item) => item.type !== "system");
    }
  }

  /** Returns the last observed GPU total VRAM in bytes, or null if not yet probed / CPU-only. */
  knownTotalVramBytes(): number | null {
    return this.lastTotalVramBytes;
  }

  /** True when a local `node-llama-cpp` GGUF model is currently resident in memory/VRAM. */
  isLocalModelLoaded(): boolean {
    return this.loaded !== null;
  }

  /** True while her local model is in memory or on its way there: a load under way counts. */
  isLocalModelLoadingOrLoaded(): boolean {
    return this.loaded !== null || this.loading !== null;
  }

  /** Probes current free GPU VRAM in bytes if `llama` has a GPU backend initialized. */
  async freeVramBytes(): Promise<number | null> {
    if (!this.llama || this.llama.gpu === false) return null;
    try {
      const state = await this.llama.getVramState();
      this.lastTotalVramBytes = state.total;
      return state.free;
    } catch {
      return null;
    }
  }

  /** Optional turn hook pipeline registered on the engine (null by default). */
  hooks(): TurnHookPipeline | null {
    return this.options.turnHooks ?? null;
  }

  /** Registers or replaces an observer for background model download progress. */
  setDownloadListener(listener: ((state: ModelDownloadState) => void) | null): void {
    this.downloadListener = listener;
  }

  downloadState(): ModelDownloadState {
    return { ...this.dlState };
  }

  private emitDownloadState(next: ModelDownloadState): void {
    this.dlState = next;
    this.options.onDownloadUpdate?.({ ...next });
    this.downloadListener?.({ ...next });
  }

  private async resolveModelForSetup(choice?: BrainChoice): Promise<ResolvedModel> {
    const target = choice ?? this.options.choice;
    let totalVram: number | null = this.lastTotalVramBytes;
    // Never load `node-llama-cpp` / `getLlama()` on first boot just to read VRAM for disk-space
    // or setup checks (avoids +350 MiB CUDA context init on cold boot). Reuse an already-live
    // llama handle if present; otherwise consult ResourceGovernor or the lightweight OS/hardware
    // profiler (`hardwareTuner`).
    if (this.llama && this.llama.gpu !== false) {
      try {
        totalVram = (await this.llama.getVramState()).total;
        this.lastTotalVramBytes = totalVram;
      } catch {
        // Fall through to cached or lightweight hardware VRAM probe.
      }
    }
    if (totalVram === null && !this.options.processorOnly) {
      const govTotal = this.options.resourceGovernor?.getSnapshot().totalVramBytes ?? 0;
      if (govTotal > 0) {
        totalVram = govTotal;
        this.lastTotalVramBytes = totalVram;
      } else if (this.options.hardwareProfile) {
        try {
          const hw = await this.options.hardwareProfile();
          if (hw.totalVramBytes > 0) {
            totalVram = hw.totalVramBytes;
            this.lastTotalVramBytes = totalVram;
          }
        } catch {
          totalVram = null;
        }
      }
    }
    return resolveBrain(target, this.options.modelsDir, totalVram, this.options.customBrains?.());
  }

  /** Checks free disk space vs required download size (including 10% headroom). */
  async checkDiskSpaceFor(choice?: BrainChoice): Promise<DiskSpaceCheck> {
    const target = choice ?? this.options.choice;
    const chosen = await this.resolveModelForSetup(target);
    const alreadyDownloaded = await isDownloaded(chosen);
    const needed = alreadyDownloaded ? 0 : chosen.download?.sizeBytes ?? 0;
    const disk = await probeDiskSpace(this.options.modelsDir, needed);
    return {
      availableBytes: disk.availableBytes,
      requiredBytes: disk.requiredBytes,
      enough: disk.enough,
      label: chosen.label,
      alreadyDownloaded,
    };
  }

  private createProgressTracker(
    tier: string,
    label: string,
    totalFallback: number,
    freeDiskBytes: number | null,
    requiredBytes: number,
  ): (progress: { received: number; total: number }) => void {
    let lastAt = Date.now();
    let lastBytes = -1;
    let lastEmitAt = 0;
    let ewmaBps = 0;
    return ({ received, total }) => {
      const effectiveTotal = total || totalFallback;
      const now = Date.now();
      if (lastBytes < 0) {
        lastBytes = received;
        lastAt = now;
      } else {
        const dt = (now - lastAt) / 1000;
        const delta = received - lastBytes;
        if (dt >= 0.15 && delta >= 0) {
          const instBps = delta / dt;
          ewmaBps = ewmaBps > 0 ? ewmaBps * 0.65 + instBps * 0.35 : instBps;
          lastBytes = received;
          lastAt = now;
        }
      }
      const stats = computeDownloadStats({
        received,
        total: effectiveTotal,
        bytesPerSec: ewmaBps,
      });
      const shouldEmit = now - lastEmitAt >= 200 || (effectiveTotal > 0 && received >= effectiveTotal);
      if (!shouldEmit) return;
      lastEmitAt = now;
      this.options.onStatus({
        stage: "downloading",
        label,
        received,
        total: effectiveTotal,
        bytesPerSec: ewmaBps,
        etaSeconds: stats.etaSeconds,
        paused: false,
        freeDiskBytes,
      });
      this.emitDownloadState({
        state:
          effectiveTotal > 0 && received >= effectiveTotal ? "verifying" : "downloading",
        tier,
        label,
        received,
        total: effectiveTotal,
        bytesPerSec: ewmaBps,
        etaSeconds: stats.etaSeconds,
        freeDiskBytes,
        requiredBytes,
        error: null,
      });
    };
  }

  /**
   * Starts (or attaches to) a non-blocking resumable model download in the background so the
   * user can continue onboarding, preview voices, or inspect their 3D avatar while weights fetch.
   */
  async startBackgroundDownload(choice?: BrainChoice): Promise<ModelDownloadState> {
    const target = choice ?? this.options.choice;
    this.lastDownloadChoice = target;
    if (this.bgDownloadPromise && this.dlState.tier === String(target) && this.dlState.state === "downloading") {
      return this.downloadState();
    }
    if (this.bgDownloadAbort) {
      this.downloadPausedByUser = false;
      this.bgDownloadAbort.abort();
      await this.bgDownloadPromise?.catch(() => undefined);
    }

    const chosen = await this.resolveModelForSetup(target);
    const dlSpec = chosen.download;
    const totalBytes = dlSpec?.sizeBytes ?? 0;
    const disk = await probeDiskSpace(this.options.modelsDir, totalBytes);
    if (await isDownloaded(chosen)) {
      const readyState: ModelDownloadState = {
        state: "ready",
        tier: String(target),
        label: chosen.label,
        received: totalBytes,
        total: totalBytes,
        bytesPerSec: 0,
        etaSeconds: 0,
        freeDiskBytes: disk.availableBytes,
        requiredBytes: 0,
        error: null,
      };
      this.emitDownloadState(readyState);
      return readyState;
    }
    if (!dlSpec) {
      const missingState: ModelDownloadState = {
        state: "error",
        tier: String(target),
        label: chosen.label,
        received: 0,
        total: 0,
        bytesPerSec: 0,
        etaSeconds: null,
        freeDiskBytes: disk.availableBytes,
        requiredBytes: disk.requiredBytes,
        error: `Custom model file does not exist: ${chosen.path}`,
      };
      this.emitDownloadState(missingState);
      return missingState;
    }

    this.downloadPausedByUser = false;
    const abort = new AbortController();
    this.bgDownloadAbort = abort;
    this.emitDownloadState({
      state: "downloading",
      tier: String(target),
      label: chosen.label,
      received: 0,
      total: totalBytes,
      bytesPerSec: 0,
      etaSeconds: null,
      freeDiskBytes: disk.availableBytes,
      requiredBytes: disk.requiredBytes,
      error: null,
    });

    const tracker = this.createProgressTracker(
      String(target),
      chosen.label,
      totalBytes,
      disk.availableBytes,
      disk.requiredBytes,
    );

    const run = (async (): Promise<ModelDownloadState> => {
      try {
        await mkdir(this.options.modelsDir, { recursive: true });
        await downloadModelResumable({
          url: dlSpec.url,
          destPath: chosen.path,
          expectedSizeBytes: totalBytes,
          expectedSha256: dlSpec.sha256,
          signal: abort.signal,
          cleanupPartialOnAbort: false,
          onProgress: tracker,
        });
        const doneState: ModelDownloadState = {
          state: "ready",
          tier: String(target),
          label: chosen.label,
          received: totalBytes,
          total: totalBytes,
          bytesPerSec: 0,
          etaSeconds: 0,
          freeDiskBytes: disk.availableBytes,
          requiredBytes: disk.requiredBytes,
          error: null,
        };
        this.emitDownloadState(doneState);
        return doneState;
      } catch (error) {
        if (abort.signal.aborted && this.downloadPausedByUser) {
          const pausedState: ModelDownloadState = {
            ...this.dlState,
            state: "paused",
            bytesPerSec: 0,
            etaSeconds: null,
            error: null,
          };
          this.options.onStatus({
            stage: "downloading",
            label: chosen.label,
            received: pausedState.received,
            total: pausedState.total,
            bytesPerSec: 0,
            etaSeconds: null,
            paused: true,
            freeDiskBytes: disk.availableBytes,
          });
          this.emitDownloadState(pausedState);
          return pausedState;
        }
        const errMsg = error instanceof Error ? error.message : String(error);
        const errState: ModelDownloadState = {
          ...this.dlState,
          state: "error",
          bytesPerSec: 0,
          etaSeconds: null,
          error: errMsg,
        };
        this.options.onStatus({
          stage: "downloading",
          label: chosen.label,
          received: errState.received,
          total: errState.total,
          bytesPerSec: 0,
          etaSeconds: null,
          paused: false,
          error: errMsg,
          freeDiskBytes: disk.availableBytes,
        });
        this.emitDownloadState(errState);
        return errState;
      } finally {
        if (this.bgDownloadAbort === abort) {
          this.bgDownloadAbort = null;
          this.bgDownloadPromise = null;
        }
      }
    })();

    this.bgDownloadPromise = run;
    return this.downloadState();
  }

  /** Pauses an in-progress background or active model download while preserving `.part` bytes. */
  pauseDownload(): ModelDownloadState {
    if (this.dlState.state !== "downloading" && !this.bgDownloadAbort && !this.download) {
      return this.downloadState();
    }
    this.downloadPausedByUser = true;
    this.bgDownloadAbort?.abort();
    this.download?.abort();
    const pausedState: ModelDownloadState = {
      ...this.dlState,
      state: "paused",
      bytesPerSec: 0,
      etaSeconds: null,
      error: null,
    };
    this.emitDownloadState(pausedState);
    return pausedState;
  }

  /** Resumes a paused download from where `.part` stopped via HTTP Range requests. */
  async resumeDownload(): Promise<ModelDownloadState> {
    return this.startBackgroundDownload(this.lastDownloadChoice ?? this.options.choice);
  }

  /** Returns a validated OpenAI-compatible backend config, or null when local GGUF is active or remote is incomplete. */
  private activeRemoteConfig(): InferenceBackendConfig | null {
    const inf = this.options.inference;
    if (!inf || inf.provider !== "openai-compatible") return null;
    if (!inf.model.trim()) return null;
    const checked = classifyInferenceEndpoint(inf.baseUrl);
    if (!checked.ok) return null;
    return inf;
  }

  /**
   * When the user explicitly selected `provider: "openai-compatible"`, validates that
   * `baseUrl` and `model` are configured and throws a clear error if not — NEVER silently
   * falling back to downloading multi-gigabyte local GGUF weights.
   */
  private requireRemoteConfigIfSelected(): InferenceBackendConfig | null {
    const inf = this.options.inference;
    if (!inf || inf.provider !== "openai-compatible") return null;
    const checked = classifyInferenceEndpoint(inf.baseUrl);
    if (!checked.ok) {
      throw new Error(
        `OpenAI-compatible backend is selected, but the server URL is invalid: ${checked.reason} Update Settings → Mind or switch back to Built-in local model.`,
      );
    }
    if (!inf.model.trim()) {
      throw new Error(
        "OpenAI-compatible backend is selected, but no model name is set. Enter a model name in Settings → Mind or switch back to Built-in local model.",
      );
    }
    return inf;
  }

  /** Returns locality metadata (`local-gguf`, `local-loopback`, `private-lan`, `remote-internet`). */
  inferenceLocality(): ReturnType<typeof describeInferenceLocality> {
    return describeInferenceLocality(
      this.options.inference ?? {
        provider: "local",
        preset: "ollama",
        baseUrl: "",
        model: "",
        apiKey: "",
      },
    );
  }

  /** Returns effective locality across `inference`, `ModelRouter` bindings, and provider configs. */
  effectiveLocality(taskId = this.activeTaskId): EffectiveInferenceLocality {
    const inf = this.options.inference ?? {
      provider: "local",
      preset: "ollama",
      baseUrl: "",
      model: "",
      apiKey: "",
    };
    const explicitBinding = this.explicitBindingFor(taskId) ?? null;
    if (inf.provider === "openai-compatible" && !explicitBinding) {
      return describeInferenceLocality(inf);
    }
    const binding = explicitBinding ?? this.conversationBinding(taskId);
    let activeRoute: EffectiveInferenceLocalityInput["activeRoute"] = null;
    let downgradedToLocal = false;
    if (this.modelRouter && binding) {
      try {
        const resolved = this.resolveConversationRoute(taskId);
        // Described from the adapter the turn is sent to, at the address it sends to: the
        // badge and the consent key name that host, whatever the binding says.
        const baseUrl = adapterBaseUrl(resolved.adapter, resolved.binding.modelId);
        activeRoute = {
          provider: resolved.adapter.id,
          modelId: resolved.binding.modelId,
          locality: resolved.adapter.locality,
          ...(baseUrl ? { baseUrl } : {}),
        };
        downgradedToLocal =
          resolved.downgradedFrom !== undefined && isLocalOnlyLocality(resolved.adapter.locality);
      } catch {
        activeRoute = null;
      }
    }
    // A cloud binding the router has set aside for this turn (local-only data, offline) is
    // not where the turn goes: `session()` opens the local model, so that is what is reported.
    return describeEffectiveInferenceLocality({
      inference: inf,
      activeRoute,
      binding: downgradedToLocal ? null : binding,
      providers: this.options.providerConfigs?.(),
    });
  }

  /**
   * The model off this machine a task is bound to, when the router has set it aside for the
   * current turn's data (local-only data, offline) so the turn runs locally: an attempt that
   * sent nothing. Null when the turn goes where it is bound, or the binding was local.
   */
  heldBackOffMachineRoute(taskId = this.activeTaskId): {
    provider: ProviderKind;
    modelId: string;
    locality: ProviderLocality;
    reason: string;
  } | null {
    if (!this.modelRouter) return null;
    try {
      const resolved = this.resolveConversationRoute(taskId);
      const from = resolved.downgradedFrom;
      if (!from?.locality || isLocalOnlyLocality(from.locality)) return null;
      if (!isLocalOnlyLocality(resolved.adapter.locality)) return null;
      return {
        provider: from.provider,
        modelId: from.modelId,
        locality: from.locality,
        reason: from.reason,
      };
    } catch {
      return null;
    }
  }

  /** Aborts and awaits all active background workers / side questions (e.g. research jobs). */
  private async stopSideWorks(): Promise<void> {
    const works = [...this.sideWorks];
    for (const work of works) work.stop.abort();
    await Promise.all(works.map((work) => work.done));
  }

  /** Switches between built-in local GGUF and an optional OpenAI-compatible server without losing history. */
  async setInferenceBackend(inference: InferenceBackendConfig): Promise<void> {
    const prev = this.options.inference;
    const prevProvider = prev?.provider ?? "local";
    const sameEffectiveBackend =
      prevProvider === inference.provider &&
      (inference.provider === "local" ||
        (prev?.baseUrl === inference.baseUrl &&
          prev?.model === inference.model &&
          prev?.apiKey === inference.apiKey));
    this.options = { ...this.options, inference };
    if (sameEffectiveBackend) return;
    // Stop any running remote/local research workers immediately so switching back to local
    // never lets an existing remote job keep sending prompts or tool results off-machine.
    await this.stopSideWorks();
    this.syncHistoryFromActiveSession();
    this.routedSession?.session.dispose();
    this.routedSession = null;
    this.routedStale = false;
    this.routedSessionWasIsolated = false;
    this.routedSessionSyncedCount = 0;
    this.remoteSession?.dispose();
    this.remoteSession = null;
    this.remoteStale = false;
    this.remoteSessionWasIsolated = false;
    this.remoteSessionSyncedCount = 0;
    if (inference.provider === "openai-compatible") {
      await this.unload();
      const loc = this.inferenceLocality();
      this.options.onStatus({ stage: "ready", label: loc.label });
    } else if (this.resting) {
      this.restingNow();
    }
  }

  async setChoice(choice: BrainChoice): Promise<void> {
    if (choice === this.options.choice) return;
    // Set first: a message arriving while the old model is being let go must load the new one.
    this.options = { ...this.options, choice };
    // Another brain may fit where this one could not.
    this.refusedForCard = false;
    // A brain he picks now replaces a repair's work-around too.
    this.repairOverride = null;
    await this.unload();
  }

  /**
   * True when the chosen model is already on disk, so using it will not start a
   * download of several gigabytes. Things she brings up by herself must never do that.
   */
  async isDownloaded(): Promise<boolean> {
    const explicitBinding = this.explicitBindingFor(this.activeTaskId);
    if (this.options.inference?.provider === "openai-compatible" && !explicitBinding) {
      return this.activeRemoteConfig() !== null;
    }
    return this.hasLocalModel();
  }

  /**
   * `hasLocalModel`, answered at once, for routing: a turn the router keeps on this machine
   * instead of where it is bound may only go to a model that is already here.
   */
  hasLocalModelSync(): boolean {
    if (this.loaded) return true;
    try {
      return this.onDiskBrainCandidates().some((model) => isDownloadedSync(model));
    } catch {
      return false;
    }
  }

  /**
   * Whether `taskId` is bound to her own local model, so using it may fetch the model. Work
   * bound elsewhere and moved here by the router is only run if the model is already here.
   */
  private boundToLocalModel(taskId?: string): boolean {
    if (!this.modelRouter) return true;
    const id = taskId?.trim() || this.activeTaskId;
    // With an inference server chosen, the local model is where a task goes only if it is
    // bound there by name; the default binding then means that server, not this model.
    if (this.options.inference?.provider === "openai-compatible") {
      return this.explicitBindingFor(id)?.provider === "local-llama";
    }
    return this.conversationBinding(id)?.provider === "local-llama";
  }

  /** Whether the chosen OpenAI-compatible inference server is on this computer (loopback). */
  private inferenceServerIsHere(): boolean {
    const remote = this.activeRemoteConfig();
    if (!remote) return false;
    const checked = classifyInferenceEndpoint(remote.baseUrl);
    return checked.ok && !checked.leavesMachine;
  }

  /** The files `choice` may name, across hardware VRAM tiers ("auto" differs by VRAM). */
  private onDiskBrainCandidates(): ResolvedModel[] {
    const customBrains = this.options.customBrains?.();
    if (this.options.choice !== "auto") {
      return [resolveBrain(this.options.choice, this.options.modelsDir, null, customBrains)];
    }
    const probes: (number | null)[] = [
      ...(this.lastTotalVramBytes !== null ? [this.lastTotalVramBytes] : []),
      16 * GIB, // Primary 16 GB target -> standard (9B)
      null, // 8 GB / CPU -> small (4B)
      24 * GIB, // 24 GB -> large (27B)
      32 * GIB, // 32 GB -> largeMoe (35B-A3B)
      64 * GIB, // Enterprise -> xl (122B-A10B)
    ];
    const seen = new Set<string>();
    const out: ResolvedModel[] = [];
    for (const vram of probes) {
      const resolved = resolveBrain("auto", this.options.modelsDir, vram, customBrains);
      if (!seen.has(resolved.path)) {
        seen.add(resolved.path);
        out.push(resolved);
      }
    }
    return out;
  }

  /** Whether her own local model is in memory or on disk, whatever the task is routed to. */
  async hasLocalModel(): Promise<boolean> {
    if (this.loaded) return true;
    try {
      for (const candidate of this.onDiskBrainCandidates()) {
        if (await isDownloaded(candidate)) return true;
      }
      return false;
    } catch {
      return false;
    }
  }

  /** Which brain model she has, whether it is on disk, and whether it is in memory now. */
  async brainInfo(): Promise<{
    label: string;
    fileName: string | null;
    onDisk: boolean;
    loaded: boolean;
  }> {
    if (this.routedSession && !this.routedStale) {
      return {
        label: this.routedSession.label,
        fileName: null,
        onDisk: true,
        loaded: true,
      };
    }
    const explicitBinding = this.modelRouter?.getExplicitBinding(this.activeTaskId);
    if (this.options.inference?.provider === "openai-compatible" && !explicitBinding) {
      const ready = this.activeRemoteConfig() !== null;
      return {
        label: this.inferenceLocality().label,
        fileName: null,
        onDisk: ready,
        loaded: ready,
      };
    }
    if (this.loaded) {
      return {
        label: this.loaded.label,
        fileName: basename(this.loaded.path),
        onDisk: true,
        loaded: true,
      };
    }
    try {
      const candidates = this.onDiskBrainCandidates();
      const onDisk: ResolvedModel[] = [];
      for (const candidate of candidates) {
        if (
          (await isDownloaded(candidate)) &&
          !onDisk.some((seen) => seen.path === candidate.path)
        ) {
          onDisk.push(candidate);
        }
      }
      const [first, second] = onDisk;
      if (first) {
        return {
          label: first.label,
          // With two on disk, which one loads depends on the graphics card, which has not
          // been asked yet. Naming neither keeps both from being called "not in use".
          fileName: second ? null : basename(first.path),
          onDisk: true,
          loaded: false,
        };
      }
      return {
        label: candidates[0]?.label ?? "Unknown",
        fileName: null,
        onDisk: false,
        loaded: false,
      };
    } catch {
      return { label: "Unknown", fileName: null, onDisk: false, loaded: false };
    }
  }

  /** The conversation without its system prompt. */
  getHistory(): ChatHistoryItem[] {
    if (this.routedSession && !this.routedStale) {
      const items = this.routedSession.session
        .getChatHistory()
        .filter((item) => item.type !== "system");
      if (this.routedSessionWasIsolated) {
        return [...this.history, ...items.slice(this.routedSessionSyncedCount)];
      }
      return items;
    }
    if (this.remoteSession && !this.remoteStale) {
      const items = this.remoteSession.getChatHistory().filter((item) => item.type !== "system");
      if (this.remoteSessionWasIsolated) {
        return [...this.history, ...items.slice(this.remoteSessionSyncedCount)];
      }
      return items;
    }
    const items =
      this.loaded && !this.loaded.stale ? this.loaded.session.getChatHistory() : this.history;
    return items.filter((item) => item.type !== "system");
  }

  setHistory(items: ChatHistoryItem[]): void {
    const prevLocalCount = this.history.length;
    const cleanNext = items.filter((item) => item.type !== "system");
    // An emptied conversation keeps the session lock ("take back" of its only exchange, a
    // dry run's first turn put back): only a new conversation lifts it, through
    // clearSessionLocalOnly.
    if (this.routedSession && !this.routedStale) {
      const system = this.routedSession.session
        .getChatHistory()
        .filter((item) => item.type === "system");
      if (this.routedSessionWasIsolated) {
        const current = this.routedSession.session
          .getChatHistory()
          .filter((item) => item.type !== "system");
        if (cleanNext.length <= prevLocalCount) {
          this.history = cleanNext;
          if (cleanNext.length === prevLocalCount && this.routedSessionSyncedCount > 0) {
            const transferredPrefix = current.slice(0, this.routedSessionSyncedCount);
            this.routedSession.session.setChatHistory([...system, ...transferredPrefix]);
            this.routedSessionSyncedCount = transferredPrefix.length;
          } else {
            this.routedSession.session.setChatHistory([...system]);
            if (cleanNext.length > 0 && this.routedSessionSyncedCount > 0) {
              this.routedStale = true;
            }
            this.routedSessionSyncedCount = 0;
          }
        } else {
          this.history = cleanNext.slice(0, prevLocalCount);
          const cloudTail = cleanNext.slice(prevLocalCount);
          const transferredPrefix = current.slice(0, this.routedSessionSyncedCount);
          this.routedSession.session.setChatHistory([
            ...system,
            ...transferredPrefix,
            ...cloudTail,
          ]);
          this.routedSessionSyncedCount = transferredPrefix.length;
        }
      } else {
        this.history = cleanNext;
        this.routedSession.session.setChatHistory([...system, ...this.history]);
      }
      if (this.loaded && !this.loaded.stale) {
        const loadedSystem = this.loaded.session
          .getChatHistory()
          .filter((item) => item.type === "system");
        this.loaded.session.setChatHistory([...loadedSystem, ...this.history]);
      }
      return;
    }
    if (this.remoteSession && !this.remoteStale) {
      const system = this.remoteSession.getChatHistory().filter((item) => item.type === "system");
      if (this.remoteSessionWasIsolated) {
        const current = this.remoteSession.getChatHistory().filter((item) => item.type !== "system");
        if (cleanNext.length <= prevLocalCount) {
          this.history = cleanNext;
          if (cleanNext.length === prevLocalCount && this.remoteSessionSyncedCount > 0) {
            const transferredPrefix = current.slice(0, this.remoteSessionSyncedCount);
            this.remoteSession.setChatHistory([...system, ...transferredPrefix]);
            this.remoteSessionSyncedCount = transferredPrefix.length;
          } else {
            this.remoteSession.setChatHistory([...system]);
            if (cleanNext.length > 0 && this.remoteSessionSyncedCount > 0) {
              this.remoteStale = true;
            }
            this.remoteSessionSyncedCount = 0;
          }
        } else {
          this.history = cleanNext.slice(0, prevLocalCount);
          const cloudTail = cleanNext.slice(prevLocalCount);
          const transferredPrefix = current.slice(0, this.remoteSessionSyncedCount);
          this.remoteSession.setChatHistory([...system, ...transferredPrefix, ...cloudTail]);
          this.remoteSessionSyncedCount = transferredPrefix.length;
        }
      } else {
        this.history = cleanNext;
        this.remoteSession.setChatHistory([...system, ...this.history]);
      }
      if (this.loaded && !this.loaded.stale) {
        const loadedSystem = this.loaded.session
          .getChatHistory()
          .filter((item) => item.type === "system");
        this.loaded.session.setChatHistory([...loadedSystem, ...this.history]);
      }
      return;
    }
    this.history = cleanNext;
    if (this.loaded && !this.loaded.stale) {
      const system = this.loaded.session.getChatHistory().filter((item) => item.type === "system");
      this.loaded.session.setChatHistory([...system, ...this.history]);
    }
  }

  /**
   * Returns the active model's per-family reasoning-history rule (e.g. preserve thinking across
   * tool turns for Qwen3.8 / GLM-4.7-Flash; strip prior thoughts before next user turn for Gemma 4
   * except during active tool-call turns).
   */
  reasoningHistoryRule(): ReasoningHistoryRule {
    const remote = this.activeRemoteConfig();
    if (remote?.model) {
      return resolveReasoningHistoryRule(remote.model);
    }
    if (this.loaded) {
      return resolveReasoningHistoryRule(`${basename(this.loaded.path)} ${this.loaded.label}`);
    }
    const catalogHit = findCatalogEntry(this.options.choice);
    if (catalogHit) {
      return resolveReasoningHistoryRule(catalogHit.model);
    }
    if (this.options.choice in BRAIN_MODELS) {
      return resolveReasoningHistoryRule(BRAIN_MODELS[this.options.choice as BrainModel["id"]]);
    }
    return resolveReasoningHistoryRule(this.options.choice);
  }

  /**
   * Applies the active model family's reasoning-history rule before sending the next user turn
   * (or keeping active tool-turn thoughts when `activeToolTurn: true`), syncing the sanitized
   * history into the live session and returning it.
   */
  prepareHistoryForNextUserTurn(options?: { activeToolTurn?: boolean }): ChatHistoryItem[] {
    const rule = this.reasoningHistoryRule();
    const sanitized = applyReasoningHistoryPolicy(this.getHistory(), rule, options);
    this.setHistory(sanitized);
    return sanitized;
  }

  /**
   * Produces a native `llama-server` / `llama.cpp` launch plan for the configured model & hardware
   * profile, including `--spec-type draft-mtp` (Q8_0 main sequence KV + unquantized `f16` MTP draft
   * cache), Vulkan Flash-Attention V-cache guards, hybrid KV sizing, and MoE CPU offloading.
   */
  buildLlamaServerLaunchPlan(profile?: HardwareProfile): {
    modelPath: string;
    label: string;
    args: string[];
    mtp: ReturnType<typeof resolveMtpLaunchConfig>;
    computeBackend: ComputeBackend;
    backendFallbackOrder: ComputeBackend[];
    flashAttentionSafe: boolean;
  } {
    const resolved = resolveBrain(
      this.options.choice,
      this.options.modelsDir,
      profile?.totalVramBytes ?? this.lastTotalVramBytes,
      this.options.customBrains?.(),
    );
    const effectiveProfile: HardwareProfile = profile ?? {
      gpuName: null,
      totalVramBytes: this.lastTotalVramBytes ?? 0,
      freeVramBytes: this.lastTotalVramBytes ?? 0,
      systemRamBytes: 16 * GIB,
      cpuThreads: this.options.processorOnly?.threads ?? 4,
      activeGameOrRender: false,
      ...(this.options.vulkanFlashAttentionSupported !== undefined
        ? { vulkanFlashAttentionSupported: this.options.vulkanFlashAttentionSupported }
        : {}),
    };
    const backendSel = selectComputeBackend(effectiveProfile, {
      preferred: this.options.processorOnly ? "cpu" : this.options.preferredBackend,
    });
    if (resolved.download) {
      const plan = recommendModelRunPlan(effectiveProfile, resolved.download, {
        modelPath: resolved.path,
        requestedContextSize: this.options.contextSize,
        enableMtp: this.options.mtp?.enabled,
        mtpDraftTokens: this.options.mtp?.draftTokens,
        preferredBackend: this.options.processorOnly ? "cpu" : this.options.preferredBackend,
      });
      return {
        modelPath: resolved.path,
        label: resolved.label,
        args: plan.cliArgs,
        mtp: plan.mtp,
        computeBackend: plan.backend.selectedBackend,
        backendFallbackOrder: plan.backend.fallbackOrder,
        flashAttentionSafe: plan.backend.flashAttentionSafe,
      };
    }
    const built = buildEngineLlamaCppArgs({
      modelPath: resolved.path,
      model: { fileName: basename(resolved.path), label: resolved.label },
      contextSize: this.options.contextSize,
      lean: this.options.lean,
      mtpEnabled: this.options.mtp?.enabled,
      mtpDraftTokens: this.options.mtp?.draftTokens,
      flashAttentionSafe: backendSel.flashAttentionSafe,
    });
    return {
      modelPath: resolved.path,
      label: resolved.label,
      args: built.args,
      mtp: built.mtp,
      computeBackend: backendSel.selectedBackend,
      backendFallbackOrder: backendSel.fallbackOrder,
      flashAttentionSafe: backendSel.flashAttentionSafe,
    };
  }

  private async filterHistoryForCloud(
    history: readonly ChatHistoryItem[],
    targetProvider: ProviderKind,
    targetLocality: ProviderLocality,
  ): Promise<ChatHistoryItem[]> {
    if (this.sessionLocalOnly) return [];
    const clean = history.filter((item) => item.type !== "system");
    if (clean.length === 0) return [];
    const groups: ChatHistoryItem[][] = [];
    for (let i = 0; i < clean.length; i += 1) {
      const item = clean[i];
      if (!item) continue;
      const next = clean[i + 1];
      if (item.type === "user" && next && next.type === "model") {
        groups.push([item, next]);
        i += 1;
      } else {
        groups.push([item]);
      }
    }
    const policy =
      this.dataRoutingPolicy ??
      this.modelRouter?.getDataRoutingPolicy() ??
      new DataRoutingPolicy({
        home: this.options.home,
        workspace: this.options.home,
      });
    const activeExclusion =
      this.exclusionPolicy ??
      this.modelRouter?.getExclusionPolicy() ??
      new ExclusionPolicy({
        home: this.options.home,
        workspace: this.options.home,
      });
    const kept: ChatHistoryItem[] = [];
    for (const group of groups) {
      const buckets = {
        paths: new Set<string>(this.activeTaskContext.paths ?? []),
        urls: new Set<string>(this.activeTaskContext.urls ?? []),
        apps: new Set<string>(this.activeTaskContext.apps ?? []),
        titles: new Set<string>(this.activeTaskContext.titles ?? []),
        dataKinds: new Set<string>([...(this.activeTaskContext.dataKinds ?? []), "history"]),
      };
      for (const item of group) {
        if (item.type === "user") {
          collectOffMachinePrivacySignals([item.text], buckets, activeExclusion);
        } else if (item.type === "model") {
          for (const part of item.response) {
            if (typeof part === "string") {
              collectOffMachinePrivacySignals([part], buckets, activeExclusion);
            } else if (typeof part === "object" && part.type === "functionCall") {
              collectOffMachinePrivacySignals([part.params, part.result], buckets, activeExclusion);
            }
          }
        }
      }
      let blocked = findExclusionPolicyViolation(buckets, activeExclusion) !== null;
      if (!blocked) {
        const decision = await policy.evaluateAsync({
          paths: [...buckets.paths],
          urls: [...buckets.urls],
          apps: [...buckets.apps],
          titles: [...buckets.titles],
          provenance: this.activeTaskContext.provenance,
          dataKinds: [...buckets.dataKinds],
          targetProvider,
          targetLocality,
        });
        if (!decision.allowed) blocked = true;
      }
      if (!blocked) {
        kept.push(...group);
      }
    }
    return kept;
  }

  /**
   * Returns a chat session, loading (and if necessary downloading) the model first,
   * or routing through the configured OpenAI-compatible server when selected.
   * @param systemPrompt Used when a session has to be created; an existing one keeps its own.
   */
  async session(
    systemPrompt: string,
    sessionOptions: { allowHistoryTransfer?: boolean } = {},
  ): Promise<LlamaChatSession | OpenAiCompatibleSession | ChatSessionLike> {
    if (this.disposed) throw new Error("The engine has been shut down.");
    const allowHistoryTransfer = sessionOptions.allowHistoryTransfer === true;
    const explicitBinding = this.explicitBindingFor(this.activeTaskId);
    // A turn the router set aside from where it is bound (local-only data, offline) runs on
    // the local model only if it is already here: it never starts a download.
    let heldBackHere = false;
    if (
      this.modelRouter &&
      (this.options.inference?.provider !== "openai-compatible" || Boolean(explicitBinding))
    ) {
      const route = this.resolveConversationRoute(this.activeTaskId);
      heldBackHere = route.downgradedFrom !== undefined;
      if (
        route.adapter.id !== "local-llama" ||
        route.adapter.locality === "local-loopback" ||
        this.modelRouter.getCascadeConfig().enabled
      ) {
        this.cancelIdleUnload();
        this.resting = false;
        const routeLeavesMachine = !isLocalOnlyLocality(route.adapter.locality);
        const routeKey = `${this.activeTaskId}:${route.adapter.id}:${route.binding.modelId}:${route.dataClassification}`;
        const needsHistoryTransferUpgrade =
          allowHistoryTransfer &&
          this.routedSessionWasIsolated &&
          this.routedSessionSyncedCount === 0 &&
          this.history.length > 0;
        if (
          !this.routedSession ||
          this.routedStale ||
          this.routedSession.moved === true ||
          this.routedSession.key !== routeKey ||
          needsHistoryTransferUpgrade
        ) {
          this.syncHistoryFromActiveSession();
          if (this.remoteSession) {
            this.remoteSession.dispose();
            this.remoteSession = null;
            this.remoteStale = false;
            this.remoteSessionWasIsolated = false;
            this.remoteSessionSyncedCount = 0;
          }
          if (this.loaded) {
            if (!this.loaded.stale) this.loaded.session.dispose?.();
            this.loaded.stale = true;
          }
          this.routedSession?.session.dispose();
          const effectiveSystem = routeLeavesMachine
            ? scrubTextForCloud(systemPrompt, new Map(), this.options.home, this.options.userName)
            : systemPrompt;
          const overridden =
            this.routeOverride?.taskId === this.activeTaskId ? this.routeOverride.binding : null;
          const created = this.modelRouter.createSessionForTask({
            taskId: this.activeTaskId,
            systemPrompt: effectiveSystem,
            context: this.activeTaskContext,
            isSessionLocalOnly: () => this.sessionLocalOnly,
            ...(this.options.isSessionTainted
              ? { isSessionTainted: this.options.isSessionTainted }
              : {}),
            ...(overridden ? { binding: overridden } : {}),
          });
          const label = `${created.route.binding.modelId} (${created.route.adapter.id})`;
          this.routedSession = { key: routeKey, session: created.session, label };
          this.routedStale = false;
          if (routeLeavesMachine) {
            this.routedSessionWasIsolated = true;
            if (allowHistoryTransfer && this.history.length > 0) {
              const allowedHistory = await this.filterHistoryForCloud(
                this.history,
                created.route.adapter.id,
                created.route.adapter.locality,
              );
              const sanitized = sanitizeHistoryForCloud(
                allowedHistory,
                this.options.home,
                this.options.userName,
              );
              this.routedSession.session.setChatHistory([
                { type: "system", text: effectiveSystem },
                ...sanitized,
              ]);
              this.routedSessionSyncedCount = sanitized.length;
            } else {
              this.routedSessionSyncedCount = 0;
            }
          } else {
            this.routedSessionWasIsolated = false;
            this.routedSessionSyncedCount = 0;
            if (this.history.length > 0) {
              this.routedSession.session.setChatHistory([
                { type: "system", text: effectiveSystem },
                ...this.history,
              ]);
            }
          }
          this.options.onStatus({ stage: "ready", label });
        } else if (this.loaded) {
          if (!this.loaded.stale) this.loaded.session.dispose?.();
          this.loaded.stale = true;
        }
        return this.routedSession.session;
      }
    }
    if (this.routedSession) {
      this.syncHistoryFromActiveSession();
      this.routedSession.session.dispose();
      this.routedSession = null;
      this.routedStale = false;
      this.routedSessionWasIsolated = false;
      this.routedSessionSyncedCount = 0;
    }
    if (explicitBinding) {
      if (this.remoteSession) {
        this.syncHistoryFromActiveSession();
        this.remoteSession.dispose();
        this.remoteSession = null;
        this.remoteStale = false;
        this.remoteSessionWasIsolated = false;
        this.remoteSessionSyncedCount = 0;
        if (this.loaded && !this.loaded.stale) {
          this.loaded.session.dispose?.();
          this.loaded.stale = true;
        }
      }
      return this.nativeLocalSession(systemPrompt, { download: !heldBackHere });
    }
    const remote = this.requireRemoteConfigIfSelected();
    if (remote) {
      const checked = classifyInferenceEndpoint(remote.baseUrl);
      if (checked.ok && checked.leavesMachine) {
        const activeExcl = this.exclusionPolicy ?? this.modelRouter?.getExclusionPolicy();
        if (activeExcl) {
          const violation = findExclusionPolicyViolation(
            {
              paths: new Set(this.activeTaskContext.paths ?? []),
              urls: new Set(this.activeTaskContext.urls ?? []),
              apps: new Set(this.activeTaskContext.apps ?? []),
              titles: new Set(this.activeTaskContext.titles ?? []),
              dataKinds: new Set(this.activeTaskContext.dataKinds ?? []),
            },
            activeExcl,
          );
          if (violation) {
            throw new DataRoutingPolicyViolationError(
              {
                allowed: false,
                mode: "local-only",
                reason: violation.reason,
                matchedRuleId: "exclusion-policy",
              },
              checked.scope,
              "openai",
            );
          }
        }
      }
      if (this.dataRoutingPolicy && checked.ok) {
        this.dataRoutingPolicy.assertAllowed({
          paths: this.activeTaskContext.paths,
          apps: this.activeTaskContext.apps,
          urls: this.activeTaskContext.urls,
          titles: this.activeTaskContext.titles,
          provenance: this.activeTaskContext.provenance,
          dataKinds: this.activeTaskContext.dataKinds,
          targetProvider: "openai",
          targetLocality: checked.scope,
        });
      }
      const remoteLeavesMachine = checked.ok && checked.leavesMachine;
      this.cancelIdleUnload();
      this.resting = false;
      const needsRemoteTransferUpgrade =
        allowHistoryTransfer &&
        this.remoteSessionWasIsolated &&
        this.remoteSessionSyncedCount === 0 &&
        this.history.length > 0;
      if (!this.remoteSession || this.remoteStale || needsRemoteTransferUpgrade) {
        this.syncHistoryFromActiveSession();
        if (this.loaded) {
          if (!this.loaded.stale) this.loaded.session.dispose?.();
          this.loaded.stale = true;
        }
        const effectiveSystem = remoteLeavesMachine
          ? scrubTextForCloud(systemPrompt, new Map(), this.options.home, this.options.userName)
          : systemPrompt;
        this.remoteSession = new OpenAiCompatibleSession(
          remote,
          effectiveSystem,
          this.options.fetchImpl,
        );
        this.remoteStale = false;
        if (remoteLeavesMachine) {
          this.remoteSessionWasIsolated = true;
          if (allowHistoryTransfer && this.history.length > 0 && checked.ok) {
            const allowedHistory = await this.filterHistoryForCloud(
              this.history,
              "openai",
              checked.scope,
            );
            const sanitized = sanitizeHistoryForCloud(
              allowedHistory,
              this.options.home,
              this.options.userName,
            );
            this.remoteSession.setChatHistory([
              { type: "system", text: effectiveSystem },
              ...sanitized,
            ]);
            this.remoteSessionSyncedCount = sanitized.length;
          } else {
            this.remoteSessionSyncedCount = 0;
          }
        } else {
          this.remoteSessionWasIsolated = false;
          this.remoteSessionSyncedCount = 0;
          if (this.history.length > 0) {
            this.remoteSession.setChatHistory([
              { type: "system", text: effectiveSystem },
              ...this.history,
            ]);
          }
        }
        this.options.onStatus({ stage: "ready", label: this.inferenceLocality().label });
      }
      return this.remoteSession;
    }
    return this.nativeLocalSession(systemPrompt, { download: !heldBackHere });
  }

  /**
   * The local model's session, loading the model if need be. With `download: false` (a turn
   * kept here rather than sent where it is bound) a model not on disk is an error, before
   * the graphics card is asked for anything, instead of a download of several gigabytes.
   */
  private async nativeLocalSession(
    systemPrompt: string,
    sessionOptions: { download?: boolean } = {},
  ): Promise<LlamaChatSession> {
    if (this.disposed) throw new Error("The engine has been shut down.");
    const mayDownload = sessionOptions.download !== false;
    if (!mayDownload && !this.loaded && !this.loading && !this.hasLocalModelSync()) {
      throw new Error(LOCAL_MODEL_NOT_HERE);
    }
    this.cancelIdleUnload();
    this.resting = false;
    // Being put away right now: wait, then load afresh, instead of taking a session
    // that is about to be thrown out.
    while (this.unloading) await this.unloading.catch(() => undefined);
    // A load a repair stopped is no load for this reply: wait it out, then load afresh.
    while (this.loading !== null && this.loading === this.stoppedLoad) {
      await this.loading.catch(() => undefined);
    }
    if (this.disposed) throw new Error("The engine has been shut down.");
    if (this.loaded) {
      if (this.loaded.stale) this.instructStale(this.loaded, systemPrompt);
      return this.loaded.session;
    }
    // A reply waiting on a repair's load makes it a load the reply needs: it is never stopped.
    if (this.loading) this.loadingForRepairOnly = false;
    this.loading ??= this.loadNoting(systemPrompt, mayDownload).finally(() => {
      this.loading = null;
    });
    const loaded = await this.loading;
    // A load begun by a repair brings no instructions of its own: this turn gives them.
    if (loaded.stale && this.loaded === loaded) this.instructStale(loaded, systemPrompt);
    return loaded.session;
  }

  /** Started over with the model kept in memory: same working space, new instructions. */
  private instructStale(loaded: Loaded, systemPrompt: string): void {
    const { LlamaChatSession } = loaded.llamaMod;
    const { sequence } = loaded;
    loaded.session = withToolAwareContextFit(
      (contextShift) =>
        new LlamaChatSession({ contextSequence: sequence, systemPrompt, contextShift }),
    );
    loaded.stale = false;
    if (this.history.length > 0) {
      const system = loaded.session.getChatHistory().filter((item) => item.type === "system");
      loaded.session.setChatHistory([...system, ...this.history]);
    }
  }

  /**
   * Starts the conversation over without putting the model away. The next `session` call
   * is given fresh instructions, as after a reload, but costs no loading time. For her
   * test suite, which begins a clean conversation for every case; the app unloads instead.
   */
  renew(): void {
    this.history = [];
    if (this.routedSession) {
      this.routedSession.session.dispose();
      this.routedSession = null;
      this.routedStale = true;
    }
    this.routedSessionWasIsolated = false;
    this.routedSessionSyncedCount = 0;
    if (this.remoteSession) {
      this.remoteSession.dispose();
      this.remoteSession = null;
      this.remoteStale = true;
    }
    this.remoteSessionWasIsolated = false;
    this.remoteSessionSyncedCount = 0;
    if (!this.loaded || this.loaded.stale) return;
    this.loaded.session.dispose();
    this.loaded.stale = true;
  }

  /**
   * The engine her replies go to was moved under her (G23's hold, or letting it go): the next
   * `session` call opens a session on the one answering now, even when both make the same route
   * key (the cascade). Nothing is disposed here, so a reply running now ends on the session it has.
   * The session is not marked stale: what it holds, that reply included, is still read into her
   * history when it is closed.
   */
  routeMoved(): void {
    if (this.routedSession) this.routedSession.moved = true;
  }

  /**
   * Makes the next `session` call take fresh instructions while the conversation and the
   * model both stay. The whole conversation is read again on the next message, which
   * takes a second or two; nothing is reloaded.
   */
  refresh(): void {
    this.syncHistoryFromActiveSession();
    if (this.routedSession) this.routedStale = true;
    if (this.remoteSession && !this.remoteStale) {
      this.remoteStale = true;
    }
    if (!this.loaded || this.loaded.stale) return;
    this.loaded.session.dispose();
    this.loaded.stale = true;
  }

  /**
   * How much the conversation has read and written since the model was loaded, how much
   * it holds in mind now and how much it can hold, in tokens. Null while the model is
   * not in memory.
   */
  meter(): { input: number; output: number; held: number; size: number; kept: number } | null {
    if (this.remoteSession) return this.remoteSession.meter();
    if (!this.loaded) return null;
    const { tokenMeter, contextTokens, contextSize, checkpointsMemoryUsage } = this.loaded.sequence;
    return {
      input: tokenMeter.usedInputTokens,
      output: tokenMeter.usedOutputTokens,
      held: contextTokens.length,
      size: contextSize,
      // Ordinary memory taken by the copies of the model's state kept to come back to.
      kept: checkpointsMemoryUsage,
    };
  }

  /** How many tokens a text comes to for the model in memory, or null when there is none. */
  countTokens(text: string): number | null {
    return this.loaded ? this.loaded.model.tokenize(text).length : null;
  }

  /**
   * Marks the end of her instructions and tools as a place the model can come back to.
   *
   * Most models can forget the end of what they have read and keep the rest. The
   * newer ones this app uses cannot: told to drop anything, they start again from
   * nothing, unless a copy of their state was kept at some earlier point. Without one,
   * every time the conversation behind the instructions is changed (old turns summed
   * up, a notification's text taken back out, a fresh conversation begun) all of the
   * instructions are read again: several thousand tokens, seconds on a graphics card
   * and over a minute without one. With one kept right after the instructions, only
   * the conversation is read again.
   *
   * Call before each message with the tools about to be offered. It does something
   * only the first time for given instructions and tools, and only for a model that
   * needs it. It reads nothing that the message would not have had read anyway.
   */
  async anchor(functions: ChatSessionModelFunctions, signal?: AbortSignal): Promise<void> {
    const { loaded } = this;
    if (!loaded || loaded.stale || !loaded.sequence.needsCheckpoints) return;
    // For measuring what the mark is worth: without it everything is as it was before.
    if (process.env["AI_CHAN_NO_ANCHOR"]) return;
    const { session, sequence } = loaded;
    const system = session.getChatHistory().filter((item) => item.type === "system");
    const instructionsKey = createHash("sha256").update(JSON.stringify(system)).digest("hex");
    const key = createHash("sha256")
      .update(instructionsKey)
      .update(
        JSON.stringify(
          Object.entries(functions).map(([name, tool]) => [name, tool.description, tool.params]),
        ),
      )
      .digest("hex");
    // Marked already. Asking again would itself drop the mark: the library steps one
    // token back before reading, which is one token before the copy that was kept.
    if (loaded.anchor === key) return;
    // Read on a session of its own that holds the instructions and nothing else, so
    // the conversation is never out of the real one's hands, whatever happens meanwhile.
    const { LlamaChatSession } = loaded.llamaMod;
    const alone = new LlamaChatSession({
      contextSequence: sequence,
      chatWrapper: session.chatWrapper,
      systemPrompt: "",
    });
    try {
      alone.setChatHistory(system);
      // Two places are marked. The first is after her instructions and before the
      // tools: when only the tools on offer change, she comes back to it and reads
      // the tools again, not the instructions. The second is after the tools.
      let start: Token[] | null = null;
      if (loaded.instructionsMark !== instructionsKey && loaded.instructionsMark !== "none") {
        start = instructionsAlone(alone, loaded.model, functions);
        if (start.length > 0) {
          await sequence.adaptStateToTokens(start, false);
          const have = sequence.nextTokenIndex;
          if (have < start.length) {
            await sequence.evaluateWithoutGeneratingNewTokens(start.slice(have));
          }
          if (signal?.aborted || this.loaded !== loaded || loaded.stale || sequence.disposed)
            return;
          await takeNamedCheckpoint(sequence, "instructions");
          loaded.instructionsMark = instructionsKey;
        }
      }
      await alone.preloadPrompt("", { functions, ...(signal ? { signal } : {}) });
      // The model may have been put away, or the conversation started over, meanwhile.
      if (this.loaded !== loaded || loaded.stale || sequence.disposed) return;
      // What was read as "the instructions alone" must be how the prompt really
      // starts. If the library wrote it otherwise, that mark is of no use: say so
      // once and go on with the second mark alone, as before.
      if (start !== null) {
        const held = sequence.contextTokens;
        if (start.some((token, index) => held[index] !== token)) {
          loaded.instructionsMark = "none";
          console.warn("[engine] the instructions could not be marked apart from the tools");
        }
      }
      await takeNamedCheckpoint(sequence, "tools");
      loaded.anchor = key;
    } catch (error) {
      // Going without only costs time later. Tried again with the next message.
      if (signal?.aborted !== true) {
        console.warn("[engine] could not mark the end of the instructions:", error);
      }
    } finally {
      alone.dispose();
    }
  }

  /**
   * A leaning away from (or towards) certain words for the model in memory: each is
   * made a little less likely, by `logit`, wherever it is one whole token. Returns that
   * leaning and an empty one for the stretches where it should not apply, or null
   * when no model is loaded. Kept per loaded model, as the tokens are the model's own.
   */
  wordBias(
    words: readonly { text: string; logit: number }[],
  ): { on: TokenBias; off: TokenBias } | null {
    const { loaded } = this;
    if (!loaded) {
      // When routed through ManagedLlamaServerBackend, return a lightweight word-bias carrier
      // that ManagedLlamaChatSession translates once per model via POST /tokenize (strictly when
      // enable_thinking === false), without eagerly importing node-llama-cpp.
      const routed = this.routedSession?.session as
        | (ChatSessionLike & { supportsWordLogitBias?: boolean })
        | undefined;
      if (routed?.supportsWordLogitBias) {
        const onCarrier: WordLogitBiasCarrier = {
          __astraWordLogitBias: words.map((entry) => ({ text: entry.text, logit: entry.logit })),
        };
        const offCarrier: WordLogitBiasCarrier = { __astraWordLogitBias: [] };
        return {
          on: onCarrier as unknown as TokenBias,
          off: offCarrier as unknown as TokenBias,
        };
      }
      return null;
    }
    if (loaded.bias) return loaded.bias;
    const { TokenBias } = loaded.llamaMod;
    const on = TokenBias.for(loaded.model);
    for (const { text, logit } of words) {
      const tokens = loaded.model.tokenize(text);
      // A word the model writes as several pieces is left alone: leaning on the pieces
      // would lean on every other word they are part of.
      if (tokens.length === 1 && tokens[0] !== undefined) on.set(tokens[0], { logit });
    }
    loaded.bias = { on, off: TokenBias.for(loaded.model) };
    return loaded.bias;
  }

  /** True while the model is in memory (or an OpenAI-compatible server is configured). */
  isLoaded(): boolean {
    return (
      this.loaded !== null ||
      this.remoteSession !== null ||
      (this.routedSession !== null && !this.routedStale)
    );
  }

  private async assertOffMachinePayloadAllowed(
    scope: "private-lan" | "remote-internet",
    extraValues: readonly unknown[],
    extraDataKinds: readonly string[] = [],
  ): Promise<void> {
    if (
      this.offlineCoordinator &&
      !this.offlineCoordinator.isProviderLocalityAvailable(scope)
    ) {
      throw new DataRoutingPolicyViolationError(
        {
          allowed: false,
          mode: "local-only",
          reason:
            this.offlineCoordinator.getState().reason ??
            `Offline reduced mode blocks off-machine provider "openai" (${scope}).`,
          matchedRuleId: "offline-mode",
        },
        scope,
        "openai",
      );
    }
    const activeExclusion =
      this.exclusionPolicy ??
      this.modelRouter?.getExclusionPolicy() ??
      new ExclusionPolicy({
        home: this.options.home,
        workspace: this.options.home,
      });
    const buckets = {
      paths: new Set<string>(this.activeTaskContext.paths ?? []),
      urls: new Set<string>(this.activeTaskContext.urls ?? []),
      apps: new Set<string>(this.activeTaskContext.apps ?? []),
      titles: new Set<string>(this.activeTaskContext.titles ?? []),
      dataKinds: new Set<string>([
        ...(this.activeTaskContext.dataKinds ?? []),
        ...extraDataKinds,
      ]),
    };
    collectOffMachinePrivacySignals(extraValues, buckets, activeExclusion);
    const violation = findExclusionPolicyViolation(buckets, activeExclusion);
    if (violation) {
      throw new DataRoutingPolicyViolationError(
        {
          allowed: false,
          mode: "local-only",
          reason: violation.reason,
          matchedRuleId: "exclusion-policy",
        },
        scope,
        "openai",
      );
    }
    const policy =
      this.dataRoutingPolicy ??
      this.modelRouter?.getDataRoutingPolicy() ??
      new DataRoutingPolicy({
        home: this.options.home,
        workspace: this.options.home,
      });
    await policy.assertAllowedAsync({
      paths: [...buckets.paths],
      urls: [...buckets.urls],
      apps: [...buckets.apps],
      titles: [...buckets.titles],
      provenance: this.activeTaskContext.provenance,
      dataKinds: [...buckets.dataKinds],
      targetProvider: "openai",
      targetLocality: scope,
    });
  }

  /**
   * Asks the model one question outside the conversation and returns its answer. Used
   * for her after-conversation note-taking. The conversation never sees it.
   *
   * Never loads or downloads the model: returns null when it is not already in memory,
   * or when the work is stopped or fails.
   */
  async sideQuestion(
    instructions: string,
    text: string,
    signal?: AbortSignal,
    /**
     * `recordedByCaller`: the router asked, through its local-model adapter, and keeps the
     * call in the cost log itself; one to a server on this computer is not kept twice.
     * `onThisPcOnly`: the text must not leave this PC (his marks, 8A): no call is made to a
     * server off it, with or without consent, and the answer is null.
     */
    sideOptions: { recordedByCaller?: boolean; onThisPcOnly?: boolean } = {},
  ): Promise<string | null> {
    const remote = this.sideQuestionServer();
    if (remote) {
      if (this.disposed || this.answering) return null;
      const checked = classifyInferenceEndpoint(remote.baseUrl);
      if (!checked.ok) return null;
      if (sideOptions.onThisPcOnly === true && checked.leavesMachine) return null;
      if (checked.leavesMachine && checked.scope !== "local-loopback") {
        await this.assertOffMachinePayloadAllowed(
          checked.scope,
          [instructions, text],
          ["memory", "history"],
        );
      }
      const outInstructions = checked.leavesMachine
        ? scrubTextForCloud(instructions, new Map(), this.options.home, this.options.userName)
        : instructions;
      const outText = checked.leavesMachine
        ? scrubTextForCloud(text, new Map(), this.options.home, this.options.userName)
        : text;
      this.answering = true;
      try {
        // Off this machine only with consent, written to the cost log before it leaves; here
        // or not, logged with its outcome like a chat turn.
        const permit =
          sideOptions.recordedByCaller === true && !checked.leavesMachine
            ? null
            : await this.openServerCall(remote, "side-question", "side-question", [
                "prompt",
                "memory",
                "history",
              ]);
        const answer = await openAiSideQuestionOutcome(
          remote,
          outInstructions,
          outText,
          signal,
          this.options.fetchImpl,
        );
        if (answer.failure !== null) {
          permit?.settle({ ok: false, error: answer.failure, stopped: signal?.aborted === true });
          return null;
        }
        permit?.settle({
          ok: true,
          inputTokens: Math.ceil((outInstructions.length + outText.length) / 4),
          outputTokens: Math.ceil((answer.text ?? "").length / 4),
        });
        return answer.text;
      } finally {
        this.answering = false;
      }
    }
    return this.localModelSideQuestion(instructions, text, signal);
  }

  /**
   * Where a side question asked now would go (see `sideQuestion`): her own model, on this PC, or
   * the inference server's place. Null when that server's address does not read as one.
   */
  sideQuestionRoute(): { scope: InferenceScope; leavesMachine: boolean } | null {
    const remote = this.sideQuestionServer();
    if (remote === null) return { scope: "local-gguf", leavesMachine: false };
    const checked = classifyInferenceEndpoint(remote.baseUrl);
    return checked.ok ? { scope: checked.scope, leavesMachine: checked.leavesMachine } : null;
  }

  /**
   * The inference server a side question goes to, or null for her own model. It answers only
   * for a task that runs on it, as in `session()`: a task bound by name (to her own model, or to
   * a provider) is not its work.
   */
  private sideQuestionServer(): InferenceBackendConfig | null {
    return this.modelRouter?.getExplicitBinding(this.activeTaskId)
      ? null
      : this.activeRemoteConfig();
  }

  /**
   * Lets one call to the inference server through the consent gate: off this machine only
   * with consent and recorded before it leaves (refused with no gate); on this computer
   * recorded once it ends, when there is a gate to record it.
   */
  private async openServerCall(
    remote: InferenceBackendConfig,
    taskId: string,
    purpose: ModelCallPurpose,
    dataKinds: readonly string[],
  ): Promise<ModelCallPermit | null> {
    const target = serverCallTarget(remote);
    const gate = this.modelCallGate;
    if (!gate) {
      if (target.view.leavesMachine) throw noGateRefusal(target);
      return null;
    }
    return gate.open({ taskId, purpose, target, dataKinds });
  }

  /** `sideQuestion` asked of her own model only, never of an inference server; null if none. */
  private async localModelSideQuestion(
    instructions: string,
    text: string,
    signal?: AbortSignal,
    maxTokens = 900,
  ): Promise<string | null> {
    const { loaded } = this;
    // Not while the model is being put away: work begun now would lose it half-way.
    if (!loaded || this.disposed || this.answering || this.unloading) return null;
    const stop = new AbortController();
    const stopSignal = signal ? AbortSignal.any([signal, stop.signal]) : stop.signal;
    const work = (async (): Promise<string | null> => {
      // Its own small working space, so the conversation's is left exactly as it was.
      // Apply Flash Attention + Q8_0 KV quantization whenever safe so temporary side contexts
      // never spike VRAM with unquantized FP16 KV caches (falling back to FA off on Vulkan drop).
      const sideCtxOptions = buildLocalSideContextOptions({
        contextSize: { min: 2048, max: 6144 },
        adapter: loaded.adapter,
        flashAttentionSupported: loaded.model.flashAttentionSupported,
        computeBackend: loaded.computeBackend,
        vulkanFlashAttentionSupported: loaded.vulkanFaBlocked ? false : undefined,
      });
      let context: LlamaContext;
      try {
        context = await loaded.model.createContext(sideCtxOptions);
      } catch (err) {
        if (!isVulkanFlashAttentionKvError(err)) throw err;
        loaded.vulkanFaBlocked = true;
        context = await loaded.model.createContext({
          contextSize: { min: 2048, max: 6144 },
          ...tuned(loaded.adapter),
          flashAttention: false,
        });
      }
      try {
        if (stopSignal.aborted) return null;
        // This is plain writing-up, and it runs while the user may be waiting to talk
        // again: a model that would think first is asked to answer straight away.
        // Between a refresh and the next message there is no session to copy the form from.
        const usual = loaded.stale ? null : loaded.session.chatWrapper;
        const { LlamaChatSession, QwenChatWrapper } = loaded.llamaMod;
        const session = new LlamaChatSession({
          contextSequence: context.getSequence(),
          systemPrompt: instructions,
          ...(usual instanceof QwenChatWrapper
            ? {
                chatWrapper: new QwenChatWrapper({
                  variation: usual.variation,
                  thoughts: "discourage",
                }),
              }
            : {}),
        });
        const answer = await session.prompt(text, {
          maxTokens,
          temperature: 0.2,
          signal: stopSignal,
          stopOnAbortSignal: true,
          budgets: { thoughtTokens: 0 },
        });
        return stopSignal.aborted ? null : answer;
      } finally {
        await context.dispose();
      }
    })();
    const entry = { done: work.catch(() => undefined), stop };
    this.sideWorks.add(entry);
    this.answering = true;
    try {
      return await work;
    } catch (error) {
      if (!stopSignal.aborted) console.warn("[engine] side work failed:", error);
      return null;
    } finally {
      this.answering = false;
      this.sideWorks.delete(entry);
      // The countdowns to putting the model away were held off for this.
      if (this.resting && this.loaded && !this.idleTimer) this.armTimers();
    }
  }

  /**
   * Opens a second, separate conversation with the model for a job she does on her own
   * (research, say) while the main conversation carries on. It has its own working
   * space and its own instructions, and shares nothing with the main conversation.
   *
   * Never loads the model: returns null when it is not in memory. While a worker is open
   * the model is not put away for being idle; it is closed (and its work stopped) when
   * the model is let go for any other reason.
   */
  async openWorker(
    instructions: string,
    workerOptions?: {
      adapterPath?: string | null;
      contextMax?: number;
      /** What the worker's calls are filed under in the cost log ("research", ...). */
      taskId?: string;
    },
  ): Promise<EngineWorker | null> {
    if (this.disposed || this.unloading) return null;
    // The chosen inference server takes a worker only for work that runs on it, as in
    // `sideQuestion` and `session()`: with the task bound by name (to her own model, or to a
    // provider), the worker is her own model's.
    const remote = this.modelRouter?.getExplicitBinding(this.activeTaskId)
      ? null
      : this.activeRemoteConfig();
    if (remote) {
      const checked = classifyInferenceEndpoint(remote.baseUrl);
      const leavesScope =
        checked.ok && checked.leavesMachine && checked.scope !== "local-loopback"
          ? checked.scope
          : null;
      if (leavesScope) {
        await this.assertOffMachinePayloadAllowed(leavesScope, [instructions]);
      }
      const scrub = (raw: string): string =>
        scrubTextForCloud(raw, new Map(), this.options.home, this.options.userName);
      const outInstructions = leavesScope ? scrub(instructions) : instructions;
      const stop = new AbortController();
      let finish: () => void = () => undefined;
      const entry = { done: new Promise<void>((resolve) => (finish = resolve)), stop };
      this.sideWorks.add(entry);
      const rawSession = new OpenAiCompatibleSession(remote, outInstructions, this.options.fetchImpl);
      const checkedSession: EngineWorker["session"] = leavesScope
        ? (() => {
            const mergeBeforeModelStep = (
              callerHook?: BeforeModelStepHook,
            ): BeforeModelStepHook => {
              return async (ctx) => {
                await this.assertOffMachinePayloadAllowed(leavesScope, [ctx.systemPrompt, ctx.messages]);
                const baseRes: BeforeModelStepResult = {
                  systemPrompt: scrub(ctx.systemPrompt),
                  scrubText: scrub,
                };
                if (!callerHook) return baseRes;
                const callerRes = await callerHook(ctx);
                if (!callerRes) return baseRes;
                const callerScrub = callerRes.scrubText;
                return {
                  systemPrompt: scrub(callerRes.systemPrompt ?? ctx.systemPrompt),
                  scrubText: callerScrub ? (s: string) => callerScrub(scrub(s)) : scrub,
                };
              };
            };
            const wrapped: ChatSessionLike & {
              meter(): { input: number; output: number; held: number; size: number; kept: number };
            } = {
              getChatHistory: () => rawSession.getChatHistory(),
              setChatHistory: (items) => rawSession.setChatHistory(items),
              meter: () => rawSession.meter(),
              dispose: () => rawSession.dispose(),
              prompt: async (text, options = {}) => {
                await this.assertOffMachinePayloadAllowed(leavesScope, [text]);
                const safeText = scrub(text);
                return await rawSession.prompt(safeText, {
                  ...options,
                  beforeModelStep: mergeBeforeModelStep(options.beforeModelStep),
                });
              },
              decide: async (checkSpec, extra) =>
                await rawSession.decide(checkSpec, {
                  ...extra,
                  beforeModelStep: mergeBeforeModelStep(extra?.beforeModelStep),
                }),
            };
            return wrapped;
          })()
        : rawSession;
      // Each request it makes passes the consent gate after the checks above: off this
      // machine only with consent and logged before it leaves; logged with its outcome like
      // a chat turn wherever the server is.
      const session: EngineWorker["session"] = {
        ...gateSessionSteps(
          checkedSession,
          () => this.modelCallGate,
          {
            taskId: workerOptions?.taskId?.trim() || "worker",
            purpose: "worker",
            target: serverCallTarget(remote),
            dataKinds: ["prompt", "web"],
          },
          {
            usage: () => {
              const used = rawSession.meter();
              return { input: used.input, output: used.output };
            },
          },
        ),
        meter: () => rawSession.meter(),
      };
      let closed = false;
      return {
        session,
        signal: stop.signal,
        close: async () => {
          if (closed) return;
          closed = true;
          try {
            session.dispose();
          } finally {
            this.sideWorks.delete(entry);
            finish();
            if (this.resting) this.restingNow();
          }
        },
      };
    }
    const { loaded } = this;
    if (!loaded) return null;
    const stop = new AbortController();
    let finish: () => void = () => undefined;
    const entry = { done: new Promise<void>((resolve) => (finish = resolve)), stop };
    this.sideWorks.add(entry);
    this.cancelIdleUnload();
    try {
      let adapter =
        workerOptions?.adapterPath !== undefined ? workerOptions.adapterPath : loaded.adapter;
      if (adapter !== null && !(await isFile(adapter))) adapter = null;
      const maxCtx = Math.max(4096, Math.round(workerOptions?.contextMax ?? 12288));
      const workerCtxOptions = buildLocalSideContextOptions({
        contextSize: { min: Math.min(6144, maxCtx), max: maxCtx },
        adapter,
        flashAttentionSupported: loaded.model.flashAttentionSupported,
        computeBackend: loaded.computeBackend,
        vulkanFlashAttentionSupported: loaded.vulkanFaBlocked ? false : undefined,
      });
      let context: LlamaContext;
      try {
        context = await loaded.model.createContext(workerCtxOptions);
      } catch (err) {
        if (!isVulkanFlashAttentionKvError(err)) throw err;
        loaded.vulkanFaBlocked = true;
        context = await loaded.model.createContext({
          contextSize: { min: Math.min(6144, maxCtx), max: maxCtx },
          ...tuned(adapter),
          flashAttention: false,
        });
      }
      const { LlamaChatSession } = loaded.llamaMod;
      const session = withToolAwareContextFit(
        (contextShift) =>
          new LlamaChatSession({
            contextSequence: context.getSequence(),
            systemPrompt: instructions,
            contextShift,
          }),
      );
      let closed = false;
      return {
        session,
        signal: stop.signal,
        close: async () => {
          if (closed) return;
          closed = true;
          try {
            session.dispose();
            await context.dispose();
          } finally {
            this.sideWorks.delete(entry);
            finish();
            // The model stayed loaded for this; start counting down again if nobody is talking.
            if (this.resting) this.restingNow();
          }
        },
      };
    } catch (error) {
      this.sideWorks.delete(entry);
      finish();
      throw error;
    }
  }

  /** Switches the smaller working memory on or off. Takes effect when the model is next loaded. */
  async setLean(lean: boolean): Promise<void> {
    if (lean === (this.options.lean === true)) return;
    this.options = { ...this.options, lean };
    await this.unload();
  }

  /** Switches giving the card back to games on (with a way of asking the card) or off. */
  setGameWatch(gameOnCard: (() => Promise<string | null>) | undefined): void {
    this.options = { ...this.options, gameOnCard };
    if (this.resting) this.restingNow();
  }

  /** Changes how long she stays awake without a message. 0 keeps the model loaded. */
  setIdleUnload(idleUnloadMs: number): void {
    this.options = { ...this.options, idleUnloadMs };
    if (this.resting) this.restingNow();
  }

  /** Call when a reply is finished; starts the countdown to freeing the model's memory. */
  restingNow(): void {
    this.cancelIdleUnload();
    this.resting = true;
    this.restingSince = Date.now();
    this.armTimers();
  }

  /** Starts the countdowns to putting the model away, unless a job of hers still needs it. */
  private armTimers(): void {
    if (!this.loaded || this.sideWorks.size > 0) return;
    this.watchForGame();
    if (this.options.idleUnloadMs <= 0 || this.idleTimer) return;
    this.idleTimer = setTimeout(() => void this.unload(), this.options.idleUnloadMs);
    this.idleTimer.unref();
  }

  /**
   * While she rests with the model in memory, looks now and then whether a game has the
   * card, and if so gives the memory back once she has been quiet for a minute. A game
   * started in the middle of a long rest gets it back at the next look.
   */
  private watchForGame(): void {
    const { gameOnCard } = this.options;
    if (!gameOnCard || this.gameTimer) return;
    const patience = this.options.yieldAfterMs ?? YIELD_AFTER_MS;
    // Each watch has a number; a look that finds a newer watch has begun bows out.
    const watch = (this.gameWatches += 1);
    const again = (afterMs: number): void => {
      this.gameTimer = setTimeout(() => void look(), afterMs);
      this.gameTimer.unref();
    };
    const look = async (): Promise<void> => {
      if (this.gameWatches !== watch) return;
      this.gameTimer = null;
      if (!this.resting || !this.loaded || this.disposed) return;
      // A job she is doing on her own still needs the model; look again when it may be done.
      if (this.sideWorks.size > 0) return again(GAME_CHECK_EVERY_MS);
      const game = await gameOnCard().catch(() => null);
      // Much may have changed while the card was being asked: a message came in, the
      // watch was switched off, another look was started in this one's place.
      if (!this.resting || !this.loaded || this.disposed) return;
      if (this.options.gameOnCard !== gameOnCard || this.gameWatches !== watch) return;
      if (this.sideWorks.size > 0) return again(GAME_CHECK_EVERY_MS);
      const next = afterLookingForGame(game, Date.now() - this.restingSince, patience);
      if (next === "give back") {
        await this.unload(game ?? undefined);
        return;
      }
      again(next);
    };
    again(Math.min(patience, GAME_CHECK_EVERY_MS));
  }

  /**
   * Frees the model. A load or download in progress is stopped and whatever it produced is freed too.
   * @param forGame The game the memory is being given back to, when that is why.
   */
  async unload(forGame?: string): Promise<void> {
    await this.inUnloadLine(() => this.unloadNow(forGame));
  }

  /** Runs `step` in the line of unloads. */
  private async inUnloadLine(step: () => Promise<void>): Promise<void> {
    // One at a time, and a message that arrives meanwhile waits for all of them: the
    // model must not be taken from under a reply that began while it was being let go.
    const before = this.unloading ?? Promise.resolve();
    const mine = before.catch(() => undefined).then(step);
    this.unloading = mine;
    try {
      await mine;
    } finally {
      // Only the last in line clears the mark; an earlier one would wipe a later one's.
      if (this.unloading === mine) this.unloading = null;
    }
  }

  private async unloadNow(forGame?: string): Promise<void> {
    this.cancelIdleUnload();
    this.download?.abort();
    this.downloadPausedByUser = false;
    this.bgDownloadAbort?.abort();
    if (this.bgDownloadPromise) await this.bgDownloadPromise.catch(() => undefined);
    if (this.loading) await this.loading.catch(() => undefined);
    // Whoever owns a piece of side work closes it when told to stop; wait for that.
    await this.stopSideWorks();
    this.syncHistoryFromActiveSession();
    this.routedSession?.session.dispose();
    this.routedSession = null;
    this.routedStale = false;
    this.routedSessionWasIsolated = false;
    this.routedSessionSyncedCount = 0;
    this.remoteSession?.dispose();
    this.remoteSession = null;
    this.remoteStale = false;
    this.remoteSessionWasIsolated = false;
    this.remoteSessionSyncedCount = 0;
    const loaded = this.loaded;
    if (!loaded) return;
    if (!loaded.stale) {
      this.history = loaded.session.getChatHistory().filter((item) => item.type !== "system");
    }
    this.loaded = null;
    if (!loaded.stale) loaded.session.dispose();
    await loaded.context.dispose();
    await loaded.model.dispose();
    await this.options.resourceGovernor?.releaseSlot("llm");
    this.restedForGame = forGame !== undefined;
    if (!this.disposed) {
      this.options.onStatus({
        stage: "resting",
        label: loaded.label,
        ...(forGame === undefined ? {} : { game: forGame }),
      });
    }
  }

  /** True while the model is put away because a game wanted the card, until it next loads. */
  get restingForGame(): boolean {
    return this.restedForGame;
  }

  /**
   * True after her brain's last load was refused because, with no usable graphics card, it can't
   * run on the processor in this app (`BrainNeedsGraphicsCardError`, "no-gpu"), until a load
   * works or he picks another brain. Not breakage: no reload, rehash or smaller brain helps.
   */
  get needsGraphicsCard(): boolean {
    return this.refusedForCard;
  }

  /**
   * True while he has paused the chosen brain's download, until he resumes it or starts another.
   * A repair never resumes it for him (an unload clears the mark, so the state counts too). A
   * download paused for another brain does not count: a repair of this one never touches it.
   */
  get downloadPaused(): boolean {
    const paused = this.downloadPausedByUser || this.dlState.state === "paused";
    return paused && this.dlState.tier === String(this.options.choice);
  }

  /**
   * For a repair: puts the model away and loads it again, downloading it if it is missing, and
   * starts no turn. It comes back without instructions of its own; the next turn gives them and
   * reads the conversation kept meanwhile, without loading again. Refused while he has paused
   * the download: the load would start it again, and the unload would forget his pause.
   *
   * `signal` is the repair step's time limit. Aborted before the load begins, nothing is put away
   * or loaded. Aborted during a load that no reply waits on, the load and any download it began are
   * stopped, and this returns once they have; a load a reply waits on goes on for that reply, and
   * only the wait here ends. Either way it throws.
   */
  async repairReload(signal?: AbortSignal): Promise<void> {
    if (this.downloadPaused) throw new Error(DOWNLOAD_PAUSED);
    if (signal?.aborted) throw new Error(REPAIR_LOAD_STOPPED);
    await this.unload();
    if (this.disposed) throw new Error("The engine has been shut down.");
    while (this.unloading) await this.unloading.catch(() => undefined);
    if (signal?.aborted) throw new Error(REPAIR_LOAD_STOPPED);
    // A turn that came in meanwhile may have loaded it already, with its own instructions.
    if (!this.loaded) {
      if (this.loading === null) {
        this.loadingForRepairOnly = true;
        this.loading = this.loadNoting(null, true).finally(() => {
          this.loading = null;
          this.loadingForRepairOnly = false;
        });
      }
      await this.untilLoadedOrStopped(this.loading, signal);
    }
    // No turn began meanwhile: start the countdowns a finished reply would have started.
    if (this.resting) this.armTimers();
  }

  /**
   * Waits for `load`, or for `signal`. Aborted while only a repair waits on the load, it stops the
   * load and its download and waits for them to stop, so the card is free before the next fix.
   */
  private async untilLoadedOrStopped(load: Promise<Loaded>, signal?: AbortSignal): Promise<void> {
    if (signal === undefined) {
      await load;
      return;
    }
    let stopping = false;
    let onAbort: () => void = () => undefined;
    const aborted = new Promise<"stopped">((resolve) => {
      onAbort = () => {
        // At once, in the abort itself: no reply may come to wait on a load given up already.
        if (this.loading === load && this.loadingForRepairOnly) {
          stopping = true;
          this.stoppedLoad = load;
          // The load's own stop first: its download then knows whose stop it was.
          this.loadAbort?.abort();
          this.download?.abort();
        }
        resolve("stopped");
      };
      if (signal.aborted) onAbort();
      else signal.addEventListener("abort", onAbort, { once: true });
    });
    try {
      const first = await Promise.race([load.then(() => "loaded" as const), aborted]);
      if (first === "loaded") return;
      if (stopping) await load.catch(() => undefined);
    } finally {
      signal.removeEventListener("abort", onAbort);
      // Also when the load finished in the same moment it was told to stop.
      if (this.stoppedLoad === load) this.stoppedLoad = null;
    }
    throw new Error(REPAIR_LOAD_STOPPED);
  }

  /** For a repair: true when the loaded model answers a short prompt. Never throws. */
  async repairVerify(signal: AbortSignal): Promise<boolean> {
    try {
      const answer = await this.localModelSideQuestion(
        REPAIR_VERIFY_INSTRUCTIONS,
        REPAIR_VERIFY_PROMPT,
        signal,
        REPAIR_VERIFY_MAX_TOKENS,
      );
      return (answer ?? "").trim() !== "";
    } catch {
      return false;
    }
  }

  /**
   * For a repair: hashes the brain file against its pinned digest, whatever its `.verified`
   * marker says. A mismatch removes the file and its marker, so the next load downloads the
   * pinned one. A file of his own has no pin and is never touched. Throws, removing nothing,
   * when `turnInFlight` says a reply began during the hash.
   */
  async rehashBrainFile(
    turnInFlight: () => boolean,
  ): Promise<"match" | "mismatch-removed" | "no-pin"> {
    const brain = await this.brainForRepair();
    const sha256 = brain.download?.sha256;
    const pin = sha256 === undefined ? null : { sha256 };
    if (!isWellFormedPin(pin)) return "no-pin";
    const check = await fileMatchesPin(brain.path, pin);
    if (check.ok) {
      await recordPinVerified(brain.path, pin);
      return "match";
    }
    if (turnInFlight()) throw new Error(REPAIR_REPLY_RUNNING);
    // Windows cannot delete a file that is mapped into memory: the model goes first, and so
    // does a load still under way. In the unload line, so a message that arrives meanwhile
    // waits and then loads afresh, never the file being removed.
    await this.inUnloadLine(async () => {
      if (this.loaded || this.loading) await this.unloadNow();
      await rm(brain.path, { force: true });
      await rm(verifiedMarkerPath(brain.path), { force: true });
    });
    return "mismatch-removed";
  }

  /**
   * For a repair's work-around: loads `model` in place of the chosen brain from the next load on,
   * until cleared with null. Held in memory only; no setting changes.
   */
  setRepairOverride(model: ResolvedModel | null): void {
    this.repairOverride = model;
  }

  /**
   * Ends a repair's work-around: clears the override, and puts away a model loaded through it
   * (once a work-around still loading has finished), so the next turn loads his chosen brain. His
   * own model, loaded or loading as his choice, is left as it is.
   */
  async endRepairOverride(): Promise<void> {
    this.repairOverride = null;
    await this.inUnloadLine(async () => {
      // Only a load through the override ends as a work-around, and that one never downloads
      // (`smallerOnDisk` names downloaded brains only). His own brain's load, which may be a
      // whole download, is never waited for: it is no work-around.
      if (this.loading && this.loadingWorkAround) await this.loading.catch(() => undefined);
      if (this.loaded?.workAround === true) await this.unloadNow();
    });
  }

  /** A downloaded brain smaller than the one in use (or about to be), or null. */
  async smallerOnDisk(): Promise<ResolvedModel | null> {
    const current = await this.brainForRepair();
    const currentBytes =
      current.download?.sizeBytes ??
      (await stat(current.path).then(
        (s) => s.size,
        () => null,
      ));
    if (currentBytes === null) return null;
    return pickOnDiskAutoBrainFallback({
      chosen: current,
      modelsDir: this.options.modelsDir,
      totalVramBytes: this.lastTotalVramBytes,
      customBrains: this.options.customBrains?.(),
      isDownloadedFn: async (model) =>
        (model.download?.sizeBytes ?? Infinity) < currentBytes && (await isDownloaded(model)),
    });
  }

  /**
   * The brain a repair is about: the one in memory, unless a work-around since called off loaded
   * it, else the one `load` would choose now.
   */
  private async brainForRepair(): Promise<ResolvedModel> {
    const { loaded } = this;
    if (loaded && (!loaded.workAround || this.repairOverride !== null)) {
      return { label: loaded.label, path: loaded.path, download: loaded.download };
    }
    if (this.repairOverride) return this.repairOverride;
    const chosen = await this.resolveModelForSetup();
    if (this.options.choice !== "auto" || (await isDownloaded(chosen))) return chosen;
    const onDisk = await pickOnDiskAutoBrainFallback({
      chosen,
      modelsDir: this.options.modelsDir,
      totalVramBytes: this.lastTotalVramBytes,
      customBrains: this.options.customBrains?.(),
    });
    return onDisk ?? chosen;
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    await this.unload();
    await this.llama?.dispose();
    this.llama = null;
  }

  private cancelIdleUnload(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = null;
    if (this.gameTimer) clearTimeout(this.gameTimer);
    this.gameTimer = null;
    // A look already asking the card finds its watch is over when the answer comes.
    this.gameWatches += 1;
  }

  /** With `systemPrompt` null (a repair's reload) it comes back with no session of its own. */
  /** `load`, keeping `needsGraphicsCard` up to date with how it ended, and stoppable by a repair. */
  private async loadNoting(systemPrompt: string | null, mayDownload: boolean): Promise<Loaded> {
    const loadAbort = new AbortController();
    this.loadAbort = loadAbort;
    try {
      const loaded = await this.load(systemPrompt, mayDownload, loadAbort.signal);
      this.refusedForCard = false;
      return loaded;
    } catch (error) {
      if (brainNeedsGraphicsCard(error) === "no-gpu") this.refusedForCard = true;
      throw error;
    } finally {
      if (this.loadAbort === loadAbort) this.loadAbort = null;
    }
  }

  private async load(
    systemPrompt: string | null,
    mayDownload = true,
    stop?: AbortSignal,
  ): Promise<Loaded> {
    const { options } = this;
    // Read before the first wait, so what is loading is known while it loads.
    const override = this.repairOverride;
    this.loadingWorkAround = override !== null;
    this.restedForGame = false;
    const llamaMod = await loadNodeLlamaCpp();
    this.llama ??= options.processorOnly
      ? await llamaMod.getLlama({ gpu: false, maxThreads: options.processorOnly.threads })
      : await llamaMod.getLlama();
    const llama = this.llama;
    const card = llama.gpu === false ? null : await llama.getVramState();
    if (card) this.lastTotalVramBytes = card.total;
    // A repair's work-around takes the place of his choice, and of the tier chosen for it below.
    let chosen =
      override ??
      resolveBrain(
        options.choice,
        options.modelsDir,
        card?.total ?? null,
        options.customBrains?.(),
      );
    let effectiveContextSize = options.contextSize;
    let effectiveLean = Boolean(options.lean);

    let detectedBackend: ComputeBackend =
      llama.gpu === "cuda"
        ? "cuda"
        : llama.gpu === "vulkan"
          ? "vulkan"
          : llama.gpu === "metal"
            ? "metal"
            : "cpu";
    let vulkanFaSupported = options.vulkanFlashAttentionSupported;

    if (options.hardwareProfile) {
      const hw = await options.hardwareProfile().catch(() => null);
      if (hw) {
        options.resourceGovernor?.setHardwareProfile(hw);
        const catalogEntry = findCatalogEntry(options.choice);
        const tierPref: "auto" | BrainModel["id"] =
          options.choice === "auto"
            ? "auto"
            : options.choice in BRAIN_MODELS
              ? (options.choice as BrainModel["id"])
              : catalogEntry
                ? catalogEntry.tier
                : "auto";
        const rec = recommendHardwareTier(hw, tierPref, options.vramBudgetProfile ?? "auto");
        effectiveContextSize = Math.min(effectiveContextSize, rec.contextSize);
        effectiveLean = effectiveLean || rec.leanMemory;
        if (rec.computeBackend) detectedBackend = rec.computeBackend;
        if (hw.vulkanFlashAttentionSupported !== undefined) {
          vulkanFaSupported = hw.vulkanFlashAttentionSupported;
        } else if (rec.flashAttentionSafe === false && detectedBackend === "vulkan") {
          vulkanFaSupported = false;
        }
        if (override === null && (options.choice === "auto" || rec.stepDownFrom)) {
          const candidate = resolveBrain(
            rec.tier,
            options.modelsDir,
            card?.total ?? hw.totalVramBytes,
            options.customBrains?.(),
          );
          if (rec.stepDownFrom === undefined || (await isDownloaded(candidate))) {
            chosen = rec.stepDownFrom
              ? { ...candidate, label: `${candidate.label}, stepped down (${rec.tier})` }
              : candidate;
          }
        }
      }
    }

    // "auto" means she chooses. When the standard model no longer fits beside what is
    // already on the card (a game, an editor), the small one is the better choice: it
    // runs properly, where the standard one would spill over or push the other out.
    // Only when it is already on disk, so that this never starts a download.
    if (options.choice === "auto" && options.gameOnCard && card) {
      const small = resolveBrain("small", options.modelsDir, card.total);
      const standard = BRAIN_MODELS.standard;
      if (
        chosen.download?.id === standard.id &&
        card.free < standard.vramGb * GIB &&
        // Only for a game: on a card that is simply small, standard is still the choice it was.
        (await options.gameOnCard().catch(() => null)) !== null &&
        (await isDownloaded(small))
      ) {
        chosen = { ...small, label: `${small.label}, as the graphics card is busy` };
      }
    }

    if (this.bgDownloadPromise) {
      await this.bgDownloadPromise.catch(() => undefined);
    }

    // Under "auto", never trigger an unprompted multi-GB download when a compatible local brain
    // (27B / 9B / 4B) is already downloaded on disk and fits the card's VRAM.
    if (options.choice === "auto" && !(await isDownloaded(chosen))) {
      const onDiskAuto = await pickOnDiskAutoBrainFallback({
        chosen,
        modelsDir: options.modelsDir,
        totalVramBytes: card?.total ?? this.lastTotalVramBytes ?? null,
        customBrains: options.customBrains?.(),
      });
      if (onDiskAuto) chosen = onDiskAuto;
    }

    if (!mayDownload && !(await isDownloaded(chosen))) {
      // The card picked a model that is not here; one that is will do for a turn kept here.
      let onDisk: ResolvedModel | null = null;
      for (const candidate of this.onDiskBrainCandidates()) {
        if (await isDownloaded(candidate)) {
          onDisk = candidate;
          break;
        }
      }
      if (!onDisk) throw new Error(LOCAL_MODEL_NOT_HERE);
      chosen = onDisk;
    }

    if (!(await isDownloaded(chosen))) {
      if (!chosen.download) throw new Error(`The model file ${chosen.path} does not exist.`);
      await mkdir(options.modelsDir, { recursive: true });
      const total = chosen.download.sizeBytes;
      const disk = await probeDiskSpace(options.modelsDir, total);
      // A stop that came before there was a download to stop: never start one. From here to the
      // controller below nothing waits, so a later stop finds it.
      if (stop?.aborted) throw new Error(REPAIR_LOAD_STOPPED);
      options.onStatus({
        stage: "downloading",
        label: chosen.label,
        received: 0,
        total,
        bytesPerSec: 0,
        etaSeconds: null,
        freeDiskBytes: disk.availableBytes,
      });
      this.download = new AbortController();
      this.lastDownloadChoice = options.choice;
      this.downloadPausedByUser = false;
      this.emitDownloadState({
        state: "downloading",
        tier: String(options.choice),
        label: chosen.label,
        received: 0,
        total,
        bytesPerSec: 0,
        etaSeconds: null,
        freeDiskBytes: disk.availableBytes,
        requiredBytes: disk.requiredBytes,
        error: null,
      });
      const tracker = this.createProgressTracker(
        String(options.choice),
        chosen.label,
        total,
        disk.availableBytes,
        disk.requiredBytes,
      );
      try {
        await downloadModelResumable({
          url: chosen.download.url,
          destPath: chosen.path,
          expectedSizeBytes: total,
          expectedSha256: chosen.download.sha256,
          signal: this.download.signal,
          cleanupPartialOnAbort: false,
          onProgress: tracker,
        });
        this.emitDownloadState({
          state: "ready",
          tier: String(options.choice),
          label: chosen.label,
          received: total,
          total,
          bytesPerSec: 0,
          etaSeconds: 0,
          freeDiskBytes: disk.availableBytes,
          requiredBytes: disk.requiredBytes,
          error: null,
        });
      } catch (error) {
        // A repair's time ran out under this download: said as such, never as a pause of his.
        if (stop?.aborted && !this.downloadPausedByUser) {
          const stoppedState: ModelDownloadState = {
            ...this.dlState,
            state: "error",
            bytesPerSec: 0,
            etaSeconds: null,
            error: REPAIR_DOWNLOAD_STOPPED,
          };
          options.onStatus({
            stage: "downloading",
            label: chosen.label,
            received: stoppedState.received,
            total: stoppedState.total,
            bytesPerSec: 0,
            etaSeconds: null,
            paused: false,
            error: REPAIR_DOWNLOAD_STOPPED,
            freeDiskBytes: disk.availableBytes,
          });
          this.emitDownloadState(stoppedState);
          throw new Error(REPAIR_LOAD_STOPPED, { cause: error });
        }
        throw error;
      } finally {
        this.download = null;
      }
    }
    if (chosen.download) {
      // A catalog model is used only when it is the file pinned for it: one downloaded before
      // digests were pinned, or put at its path by other means, is checked once here (a fresh
      // download was checked before it was moved into place). A mismatch removes the file, so
      // the next attempt downloads the pinned one, and this turn fails with the reason.
      options.onStatus({ stage: "loading", label: chosen.label });
      await ensureFileMatchesPin(chosen.path, { sha256: chosen.download.sha256 }, chosen.label);
    }
    // Settings may have changed while the download ran; what was asked for then is stale.
    if (this.options.choice !== options.choice || this.disposed) {
      throw new Error("Loading was cancelled.");
    }
    if (stop?.aborted) throw new Error(REPAIR_LOAD_STOPPED);

    // A tuning that has gone missing is no reason not to load: she runs without it.
    let adapter = options.adapterFor?.(chosen) ?? null;
    if (adapter !== null && !(await isFile(adapter))) adapter = null;
    if (adapter !== null) chosen = { ...chosen, label: `${chosen.label}, tuned` };

    options.onStatus({ stage: "loading", label: chosen.label });
    // In the app, without a CUDA or Vulkan card, a load that runs too much on the processor would
    // crash it outright.
    const checkCpuWeights = await cpuWeightCheckFor(llamaMod, llama, chosen.path, {
      freeVramBytes: card?.free ?? null,
    });
    const { model, context, cpuFallback, flashAttentionFallback } =
      await loadModelAndContextWithFallback(llama, {
      modelPath: chosen.path,
      effectiveContextSize,
      effectiveLean,
      allowLeanKv: chosen.download !== null,
      freeVramBytes: card?.free ?? null,
      adapter,
      processorOnly: options.processorOnly,
      ...(checkCpuWeights ? { checkCpuWeights } : {}),
      computeBackend: detectedBackend,
      ...(vulkanFaSupported !== undefined
        ? { vulkanFlashAttentionSupported: vulkanFaSupported }
        : {}),
      ...(stop ? { signal: stop } : {}),
    });
    if (cpuFallback) {
      console.warn(
        "[engine] Available VRAM too low even with reduced GPU context; fell back to CPU offload (gpuLayers: 0).",
      );
      chosen = { ...chosen, label: `${chosen.label}, CPU offload (VRAM busy)` };
    }
    const estimatedBytes =
      chosen.download?.sizeBytes ??
      (await stat(chosen.path).then((s) => s.size).catch(() => 4 * GIB));
    options.resourceGovernor?.registerSlot({
      id: "llm",
      kind: "llm",
      label: chosen.label,
      vramBytes: cpuFallback || options.processorOnly ? 0 : Math.round(estimatedBytes * 1.1),
      ramBytes:
        cpuFallback || options.processorOnly
          ? Math.round(estimatedBytes * 1.1)
          : 512 * 1024 * 1024,
      priority: 100,
      evictable: false,
    });
    const sequence = context.getSequence();
    const session = withToolAwareContextFit(
      (contextShift) =>
        new llamaMod.LlamaChatSession({
          contextSequence: sequence,
          systemPrompt: systemPrompt ?? "",
          contextShift,
        }),
    );
    // Without instructions it is stale from the start (see `renew`); the conversation stays kept.
    const stale = systemPrompt === null;
    if (stale) {
      session.dispose();
    } else if (this.history.length > 0) {
      const system = session.getChatHistory().filter((item) => item.type === "system");
      session.setChatHistory([...system, ...this.history]);
    }
    const loaded: Loaded = {
      llamaMod,
      path: chosen.path,
      download: chosen.download,
      workAround: override !== null,
      model,
      context,
      sequence,
      session,
      label: chosen.label,
      adapter,
      stale,
      anchor: null,
      instructionsMark: null,
      computeBackend: detectedBackend,
      vulkanFaBlocked:
        flashAttentionFallback === true ||
        (detectedBackend === "vulkan" && vulkanFaSupported === false),
    };
    this.loaded = loaded;
    options.onStatus({ stage: "ready", label: chosen.label });
    return loaded;
  }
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

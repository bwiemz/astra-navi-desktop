import type * as NodeLlamaCpp from "node-llama-cpp";
import type {
  LlamaChatSession,
  LlamaContext,
  LlamaContextOptions,
  LlamaContextSequence,
  LlamaModel,
  LlamaModelOptions,
  TokenBias,
} from "node-llama-cpp";
import type { CpuWeightCheck } from "../cpuWeightGuard.ts";
import type { CustomBrainModelEntry } from "../customBrainModel.ts";
import type { DataRoutingPolicy } from "../dataRoutingPolicy.ts";
import type { ExecutionEngineProfileId } from "../executionEngineProfile.ts";
import type { ExclusionPolicy } from "../exclusionPolicy.ts";
import type { ComputeBackend, HardwareProfile } from "../hardwareTuner.ts";
import type { ModelCallGate } from "../modelCallGate.ts";
import type { ModelRouter } from "../modelRouter.ts";
import type { BrainChoice, BrainModel, ResolvedModel } from "../models.ts";
import type { OfflineCoordinator } from "../offlineCoordinator.ts";
import type {
  ChatSessionLike,
  EffectiveInferenceLocalityInput,
  InferenceBackendConfig,
  OpenAiCompatibleSession,
} from "../openaiBackend.ts";
import type { ResourceGovernor, VramBudgetProfileSetting } from "../resourceGovernor.ts";
import type { TurnHookPipeline } from "../turnHooks.ts";
import { brainNotHereWords, type ModelDownloadStatusView } from "../../shared/brainDownload.ts";
import type { FailureWords } from "../../shared/plainWords.ts";

export type NodeLlamaCppModule = typeof NodeLlamaCpp;

/** A repair's check that the loaded model answers: a few tokens, nothing from the conversation. */
export const REPAIR_VERIFY_INSTRUCTIONS = "Answer with one word.";
export const REPAIR_VERIFY_PROMPT = "Say OK.";
export const REPAIR_VERIFY_MAX_TOKENS = 8;
export const REPAIR_REPLY_RUNNING = "A reply is running; the brain file was left alone.";
export const DOWNLOAD_PAUSED = "The brain's download is paused; only he resumes it.";
export const REPAIR_LOAD_STOPPED =
  "Her brain's reload was stopped: the repair's time for it ran out.";
/** What a download stopped with a repair's reload says; it is no pause of his. */
export const REPAIR_DOWNLOAD_STOPPED =
  "The brain's download stopped when a repair's time for it ran out. It picks up where it left off.";

/** While a game is running the card is looked at this often, and only while she rests with the model loaded. */
export const GAME_CHECK_EVERY_MS = 30_000;
export const YIELD_AFTER_MS = 60_000;
export const GIB = 1024 ** 3;

export type EngineStatus =
  | { stage: "loading"; label: string }
  | { stage: "ready"; label: string }
  /** The model has been put away to free its memory. */
  | {
      stage: "resting";
      label: string;
      /** The game the memory was given back to. */ game?: string;
    };

/** How the download of her brain stands: the same for her engine, every page and the command line. */
export type ModelDownloadState = ModelDownloadStatusView;

/** No brain that could answer is on this PC. Nothing is broken, and nothing is fetched for it. */
export class BrainNotHereError extends Error {
  override readonly name = "BrainNotHereError";
  readonly words: FailureWords;

  constructor(download: ModelDownloadState) {
    const words = brainNotHereWords(download);
    super(`${words.sentence} ${words.suggestion}`);
    this.words = words;
  }
}

/** The error, or what it came of, when it says that no brain is on this PC. */
export function brainNotHere(error: unknown): BrainNotHereError | null {
  if (error instanceof BrainNotHereError) return error;
  return error instanceof Error && error.cause !== undefined ? brainNotHere(error.cause) : null;
}

/** A brain he asked for that is not here yet, by the name it is chosen by. */
export interface BrainWish {
  readonly tier: BrainChoice;
  /** The small brain comes first, so that he can talk to her sooner. */
  readonly sooner: boolean;
}

/** Keeps the brain he asked for until it is here or given up. */
export interface BrainWishKeeper {
  /**
   * What he asked for, also in an earlier run of the app. `holds` is false once he has chosen
   * another brain for her: then the file is fetched, and she stays with his choice.
   */
  read(): (BrainWish & { readonly holds: boolean }) | null;
  write(wish: BrainWish | null): Promise<void>;
  /**
   * `tier` is here: makes it her brain while the wish holds, at the end of a reply and never in
   * the middle of one. A better one that is still to come stays asked for.
   */
  use(tier: BrainChoice): Promise<void>;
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
  /** Optional Phase v8.2 execution-engine profile (`config.inference.executionEngineProfile`). */
  executionEngineProfile?: ExecutionEngineProfileId;
  /** Optional live getter for `config.inference.executionEngineProfile`. */
  getExecutionEngineProfile?: () => ExecutionEngineProfileId | undefined;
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
  /** Told each time the download of her brain gets on, stops, or ends. */
  onDownloadUpdate?(state: ModelDownloadState): void;
  /** Keeps which brain he is waiting for, and changes over to it. Without it both last this run. */
  brainWish?: BrainWishKeeper;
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

/** A separate conversation with the model for work done beside the main one. */
export interface EngineWorker {
  session:
    | LlamaChatSession
    | OpenAiCompatibleSession
    | (Omit<ChatSessionLike, "meter"> & {
        meter(): { input: number; output: number; held: number; size: number; kept: number };
      });
  /** Fires when the work must stop: the model is being let go. */
  signal: AbortSignal;
  /** Frees the worker's memory. Must always be called, however the work ended. */
  close(): Promise<void>;
}

export interface Loaded {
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
  /** To be called once the model is out of memory; see `calmGcForModel`. */
  releaseGc?: () => void;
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

export interface RoutedSessionState {
  key: string;
  session: ChatSessionLike;
  label: string;
  moved?: boolean;
}

export interface SideWorkEntry {
  done: Promise<unknown>;
  stop: AbortController;
}

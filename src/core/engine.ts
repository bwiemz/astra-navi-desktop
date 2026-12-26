import { rm } from "node:fs/promises";
import { basename } from "node:path";
import type {
  ChatHistoryItem,
  ChatSessionModelFunctions,
  Llama,
  LlamaChatSession,
  TokenBias,
} from "node-llama-cpp";
import type { ConfiguredClusterPeer } from "./clusterFailover.ts";
import type { DataRoutingPolicy } from "./dataRoutingPolicy.ts";
import {
  DEFAULT_EXECUTION_ENGINE_PROFILE,
  isExecutionEngineProfileId,
  type ExecutionEngineProfileId,
} from "./executionEngineProfile.ts";
import type { ExclusionPolicy } from "./exclusionPolicy.ts";
import type { HardwareProfile } from "./hardwareTuner.ts";
import type { ExecutionEngineCapabilities } from "./llamaServerBackend/executionEngineProbe.ts";
import type { ModelCallGate } from "./modelCallGate.ts";
import type { ModelBinding, ModelRouter, TaskRoutingContext } from "./modelRouter.ts";
import {
  isDownloaded,
  isDownloadedSync,
  resolveBrain,
  type BrainChoice,
  type ReasoningHistoryRule,
  type ResolvedModel,
} from "./models.ts";
import type { OfflineCoordinator } from "./offlineCoordinator.ts";
import {
  classifyInferenceEndpoint,
  describeEffectiveInferenceLocality,
  describeInferenceLocality,
  type ChatSessionLike,
  type EffectiveInferenceLocality,
  type EffectiveInferenceLocalityInput,
  type InferenceBackendConfig,
  type InferenceScope,
  type OpenAiCompatibleSession,
} from "./openaiBackend.ts";
import {
  fileMatchesPin,
  isWellFormedPin,
  recordPinVerified,
  verifiedMarkerPath,
} from "./pinnedDigest.ts";
import type { LocalLlamaBridge } from "./providers/localLlama.ts";
import {
  adapterBaseUrl,
  isLocalOnlyLocality,
  type ProviderKind,
  type ProviderLocality,
} from "./providers/types.ts";
import { brainNeedsGraphicsCard } from "./selfRepair/signature.ts";
import {
  CLOSING_WRAP_UP_PROMPT,
  DEFAULT_MAX_TOOL_STEPS,
  TOOL_STEP_LIMIT_REFUSAL,
} from "./sharedToolLoop.ts";
import type { TurnHookPipeline } from "./turnHooks.ts";
import {
  checkDiskSpaceFor,
  createProgressTracker,
  pauseDownload,
  resolveModelForSetup,
  resumeDownload,
  startBackgroundDownload,
  type DownloadManagerHost,
} from "./engine/downloadManager.ts";
import {
  afterLookingForGame as afterLookingForGameImpl,
  applyReasoningHistoryPolicy,
  buildEngineLlamaCppArgs,
  buildLocalSideContextOptions,
  isVramMemoryError,
  isVulkanFlashAttentionKvError,
  loadModelAndContextWithFallback,
  pickOnDiskAutoBrainFallback,
  sanitizeHistoryForCloud as sanitizeHistoryForCloudImpl,
} from "./engine/helpers.ts";
import {
  brainForRepair,
  brainToLoad,
  loadLocalModel,
  repairReload,
  repairVerify,
  smallerOnDisk,
  unloadNow,
  watchForGame,
  type CardMemory,
  type ModelLoaderHost,
} from "./engine/modelLoader.ts";
import {
  anchorLoadedSession,
  buildLlamaServerLaunchPlan,
  computeWordBias,
  consumeDroppedExchanges,
  filterHistoryForCloud,
  getHistory,
  instructStaleSession,
  openChatSession,
  prepareHistoryForNextUserTurn,
  appendLocalHistory,
  prependRecoveredLocalHistory,
  reasoningHistoryRule,
  setHistory,
  syncHistoryFromActiveSession,
  type SessionManagerHost,
} from "./engine/sessionManager.ts";
import {
  GIB,
  LOCAL_MODEL_NOT_HERE,
  REPAIR_REPLY_RUNNING,
  type DiskSpaceCheck,
  type EngineOptions,
  type EngineStatus,
  type EngineWorker,
  type FallbackLoadOptions,
  type LoadableModel,
  type Loaded,
  type ModelContextLoader,
  type ModelDownloadState,
  type NodeLlamaCppModule,
  type RoutedSessionState,
  type SideWorkEntry,
} from "./engine/shared.ts";
import {
  askSideQuestion,
  assertOffMachinePayloadAllowed,
  localModelSideQuestion,
  openEngineWorker,
  openLocalWorker,
  sessionOfWorker,
  sideQuestionRoute,
  sideQuestionServer,
  type SideWorkHost,
} from "./engine/sideQuestionAndWorker.ts";

let nodeLlamaCppPromise: Promise<NodeLlamaCppModule> | null = null;

/** Lazily loads `node-llama-cpp` on first local GGUF use so daemon cold-boot stays <1.5 s / <300 MiB RSS. */
async function loadNodeLlamaCpp(): Promise<NodeLlamaCppModule> {
  nodeLlamaCppPromise ??= import("node-llama-cpp").catch((error: unknown) => {
    nodeLlamaCppPromise = null;
    throw error;
  });
  return nodeLlamaCppPromise;
}

export const afterLookingForGame = afterLookingForGameImpl;
export const sanitizeHistoryForCloud = sanitizeHistoryForCloudImpl;
export { CLOSING_WRAP_UP_PROMPT, DEFAULT_MAX_TOOL_STEPS, TOOL_STEP_LIMIT_REFUSAL };
export {
  applyReasoningHistoryPolicy,
  buildEngineLlamaCppArgs,
  buildLocalSideContextOptions,
  isVramMemoryError,
  isVulkanFlashAttentionKvError,
  loadModelAndContextWithFallback,
  pickOnDiskAutoBrainFallback,
};
export type {
  DiskSpaceCheck,
  EngineOptions,
  EngineStatus,
  EngineWorker,
  FallbackLoadOptions,
  LoadableModel,
  ModelContextLoader,
  ModelDownloadState,
};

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
  private routedSession: RoutedSessionState | null = null;
  private routedStale = false;
  private routedSessionWasIsolated = false;
  private routedSessionSyncedCount = 0;
  private modelRouter?: ModelRouter;
  private exclusionPolicy?: ExclusionPolicy;
  private dataRoutingPolicy?: DataRoutingPolicy;
  private offlineCoordinator?: OfflineCoordinator;
  private activeTaskId: string;
  private executionEngineProfileOverride: ExecutionEngineProfileId | null = null;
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
  /** Counts the starts and pauses of her brain's download: only the last one holds. */
  private downloadAsked = 0;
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
  private readonly sideWorks = new Set<SideWorkEntry>();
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
  /** Last observed GPU free VRAM in bytes from live `getVramState()`. */
  private lastFreeVramBytes: number | null = null;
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

  private downloadHost(): DownloadManagerHost {
    return {
      getOptions: () => this.options,
      getLlama: () => this.llama,
      getLastTotalVramBytes: () => this.lastTotalVramBytes,
      setLastTotalVramBytes: (value) => {
        this.lastTotalVramBytes = value;
      },
      getDlState: () => this.dlState,
      downloadState: () => this.downloadState(),
      emitDownloadState: (next) => this.emitDownloadState(next),
      getBgDownloadPromise: () => this.bgDownloadPromise,
      setBgDownloadPromise: (promise) => {
        this.bgDownloadPromise = promise;
      },
      getBgDownloadAbort: () => this.bgDownloadAbort,
      setBgDownloadAbort: (controller) => {
        this.bgDownloadAbort = controller;
      },
      getDownloadAbort: () => this.download,
      getDownloadPausedByUser: () => this.downloadPausedByUser,
      setDownloadPausedByUser: (paused) => {
        this.downloadPausedByUser = paused;
      },
      noteDownloadAsked: () => {
        const asked = ++this.downloadAsked;
        return () => asked === this.downloadAsked;
      },
      getLastDownloadChoice: () => this.lastDownloadChoice,
      setLastDownloadChoice: (choice) => {
        this.lastDownloadChoice = choice;
      },
    };
  }

  private sessionHost(): SessionManagerHost {
    return {
      getOptions: () => this.options,
      getExecutionEngineProfile: () => this.getExecutionEngineProfile(),
      isDisposed: () => this.disposed,
      getLoaded: () => this.loaded,
      getLastTotalVramBytes: () => this.lastTotalVramBytes,
      getLastFreeVramBytes: () => this.lastFreeVramBytes,
      getHistoryRef: () => this.history,
      setHistoryRef: (items) => {
        this.history = items;
      },
      getRoutedSession: () => this.routedSession,
      setRoutedSession: (session) => {
        this.routedSession = session;
      },
      isRoutedStale: () => this.routedStale,
      setRoutedStale: (stale) => {
        this.routedStale = stale;
      },
      isRoutedSessionWasIsolated: () => this.routedSessionWasIsolated,
      setRoutedSessionWasIsolated: (isolated) => {
        this.routedSessionWasIsolated = isolated;
      },
      getRoutedSessionSyncedCount: () => this.routedSessionSyncedCount,
      setRoutedSessionSyncedCount: (count) => {
        this.routedSessionSyncedCount = count;
      },
      getRemoteSession: () => this.remoteSession,
      setRemoteSession: (session) => {
        this.remoteSession = session;
      },
      isRemoteStale: () => this.remoteStale,
      setRemoteStale: (stale) => {
        this.remoteStale = stale;
      },
      isRemoteSessionWasIsolated: () => this.remoteSessionWasIsolated,
      setRemoteSessionWasIsolated: (isolated) => {
        this.remoteSessionWasIsolated = isolated;
      },
      getRemoteSessionSyncedCount: () => this.remoteSessionSyncedCount,
      setRemoteSessionSyncedCount: (count) => {
        this.remoteSessionSyncedCount = count;
      },
      getModelRouter: () => this.modelRouter,
      getExclusionPolicy: () => this.exclusionPolicy,
      getDataRoutingPolicy: () => this.dataRoutingPolicy,
      getActiveTaskId: () => this.activeTaskId,
      getActiveTaskContext: () => this.activeTaskContext,
      isSessionLocalOnly: () => this.sessionLocalOnly,
      getRouteOverride: () => this.routeOverride,
      setResting: (resting) => {
        this.resting = resting;
      },
      cancelIdleUnload: () => this.cancelIdleUnload(),
      explicitBindingFor: (taskId) => this.explicitBindingFor(taskId),
      resolveConversationRoute: (taskId) => this.resolveConversationRoute(taskId),
      activeRemoteConfig: () => this.activeRemoteConfig(),
      requireRemoteConfigIfSelected: () => this.requireRemoteConfigIfSelected(),
      inferenceLocality: () => this.inferenceLocality(),
      nativeLocalSession: (systemPrompt, sessionOptions) =>
        this.nativeLocalSession(systemPrompt, sessionOptions),
      filterHistoryForCloud: (history, targetProvider, targetLocality) =>
        this.filterHistoryForCloud(history, targetProvider, targetLocality),
    };
  }

  private sideWorkHost(): SideWorkHost {
    return {
      getOptions: () => this.options,
      getModelRouter: () => this.modelRouter,
      getExclusionPolicy: () => this.exclusionPolicy,
      getDataRoutingPolicy: () => this.dataRoutingPolicy,
      getOfflineCoordinator: () => this.offlineCoordinator,
      getModelCallGate: () => this.modelCallGate,
      getActiveTaskId: () => this.activeTaskId,
      getActiveTaskContext: () => this.activeTaskContext,
      getLoaded: () => this.loaded,
      getRoutedSession: () => this.routedSession,
      isRoutedStale: () => this.routedStale,
      isDisposed: () => this.disposed,
      isUnloading: () => this.unloading !== null,
      isResting: () => this.resting,
      isAnswering: () => this.answering,
      setAnswering: (answering) => {
        this.answering = answering;
      },
      hasIdleTimer: () => this.idleTimer !== null,
      getSideWorks: () => this.sideWorks,
      activeRemoteConfig: () => this.activeRemoteConfig(),
      cancelIdleUnload: () => this.cancelIdleUnload(),
      armTimers: () => this.armTimers(),
      restingNow: () => this.restingNow(),
      assertOffMachinePayloadAllowed: (scope, extraValues, extraDataKinds) =>
        this.assertOffMachinePayloadAllowed(scope, extraValues, extraDataKinds),
    };
  }

  private modelLoaderHost(): ModelLoaderHost {
    return {
      loadNodeLlamaCpp: () => loadNodeLlamaCpp(),
      getOptions: () => this.options,
      isDisposed: () => this.disposed,
      getLlama: () => this.llama,
      setLlama: (llama) => {
        this.llama = llama;
      },
      getLoaded: () => this.loaded,
      setLoaded: (loaded) => {
        this.loaded = loaded;
      },
      getLoading: () => this.loading,
      setLoading: (loading) => {
        this.loading = loading;
      },
      setLoadingWorkAround: (workAround) => {
        this.loadingWorkAround = workAround;
      },
      isLoadingForRepairOnly: () => this.loadingForRepairOnly,
      setLoadingForRepairOnly: (repairOnly) => {
        this.loadingForRepairOnly = repairOnly;
      },
      getLoadAbort: () => this.loadAbort,
      getStoppedLoad: () => this.stoppedLoad,
      setStoppedLoad: (load) => {
        this.stoppedLoad = load;
      },
      getUnloading: () => this.unloading,
      getLastTotalVramBytes: () => this.lastTotalVramBytes,
      setLastTotalVramBytes: (value) => {
        this.lastTotalVramBytes = value;
      },
      getRepairOverride: () => this.repairOverride,
      getHistoryRef: () => this.history,
      setHistoryRef: (items) => {
        this.history = items;
      },
      getRoutedSession: () => this.routedSession,
      setRoutedSession: (session) => {
        this.routedSession = session;
      },
      setRoutedStale: (stale) => {
        this.routedStale = stale;
      },
      setRoutedSessionWasIsolated: (isolated) => {
        this.routedSessionWasIsolated = isolated;
      },
      setRoutedSessionSyncedCount: (count) => {
        this.routedSessionSyncedCount = count;
      },
      getRemoteSession: () => this.remoteSession,
      setRemoteSession: (session) => {
        this.remoteSession = session;
      },
      setRemoteStale: (stale) => {
        this.remoteStale = stale;
      },
      setRemoteSessionWasIsolated: (isolated) => {
        this.remoteSessionWasIsolated = isolated;
      },
      setRemoteSessionSyncedCount: (count) => {
        this.remoteSessionSyncedCount = count;
      },
      getGameTimer: () => this.gameTimer,
      setGameTimer: (timer) => {
        this.gameTimer = timer;
      },
      getGameWatches: () => this.gameWatches,
      bumpGameWatches: () => (this.gameWatches += 1),
      isResting: () => this.resting,
      getRestingSince: () => this.restingSince,
      setRestedForGame: (rested) => {
        this.restedForGame = rested;
      },
      getSideWorks: () => this.sideWorks,
      getDownloadAbort: () => this.download,
      setDownloadAbort: (controller) => {
        this.download = controller;
      },
      getBgDownloadPromise: () => this.bgDownloadPromise,
      getBgDownloadAbort: () => this.bgDownloadAbort,
      getDownloadPausedByUser: () => this.downloadPausedByUser,
      setDownloadPausedByUser: (paused) => {
        this.downloadPausedByUser = paused;
      },
      setLastDownloadChoice: (choice) => {
        this.lastDownloadChoice = choice;
      },
      getDlState: () => this.dlState,
      isDownloadPaused: () => this.downloadPaused,
      emitDownloadState: (next) => this.emitDownloadState(next),
      createProgressTracker: (tier, label, totalFallback, freeDiskBytes, requiredBytes) =>
        createProgressTracker(
          this.downloadHost(),
          tier,
          label,
          totalFallback,
          freeDiskBytes,
          requiredBytes,
        ),
      resolveModelForSetup: (choice) => resolveModelForSetup(this.downloadHost(), choice),
      onDiskBrainCandidates: () => this.onDiskBrainCandidates(),
      cancelIdleUnload: () => this.cancelIdleUnload(),
      armTimers: () => this.armTimers(),
      stopSideWorks: () => this.stopSideWorks(),
      syncHistoryFromActiveSession: () => this.syncHistoryFromActiveSession(),
      unload: (forGame) => this.unload(forGame),
      loadNoting: (systemPrompt, mayDownload) => this.loadNoting(systemPrompt, mayDownload),
      localModelSideQuestion: (instructions, text, signal, maxTokens) =>
        localModelSideQuestion(this.sideWorkHost(), instructions, text, signal, maxTokens),
    };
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

  /**
   * Takes the paths, addresses and titles `holds` says yes to out of the last task's context, and
   * the requests with such words out of what the next one is counted by.
   */
  eraseFromTaskContext(holds: (text: string) => boolean): void {
    const { paths, urls, titles, ...rest } = this.activeTaskBaseContext;
    const without = (texts: readonly string[]): string[] => texts.filter((text) => !holds(text));
    this.activeTaskBaseContext = {
      ...rest,
      ...(paths ? { paths: without(paths) } : {}),
      ...(urls ? { urls: without(urls) } : {}),
      ...(titles ? { titles: without(titles) } : {}),
    };
    this.refreshActiveTaskContext();
    const session = this.loaded?.session as Pick<ChatSessionLike, "forgetRequests"> | undefined;
    session?.forgetRequests?.(holds);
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
      createNativeSession: (systemPrompt, sessionOptions) => {
        const download = this.boundToLocalModel(sessionOptions?.taskId);
        return sessionOptions?.apart
          ? this.apartLocalSession(systemPrompt, { ...sessionOptions.apart, download })
          : (this.nativeLocalSession(systemPrompt, {
              download,
            }) as unknown as Promise<ChatSessionLike>);
      },
      // This adapter is "on this machine": what it is given (local-only work included) goes to
      // her own model, or to an inference server on this computer, never to one elsewhere.
      sideQuestion: async (instructions, text, signal, taskId) => {
        const host = this.sideWorkHost();
        const serverElsewhere = this.activeRemoteConfig() !== null && !this.inferenceServerIsHere();
        const ask = (): Promise<string | null> =>
          serverElsewhere
            ? localModelSideQuestion(host, instructions, text, signal)
            : this.sideQuestion(instructions, text, signal, { recordedByCaller: true });
        const answer = await ask();
        const asleep = !this.loaded && (serverElsewhere || sideQuestionServer(host) === null);
        if (answer !== null || !asleep || signal?.aborted) return answer;
        await this.inMemory(null, this.boundToLocalModel(taskId));
        return ask();
      },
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
    syncHistoryFromActiveSession(this.sessionHost());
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
      this.lastFreeVramBytes = state.free;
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

  /** Checks free disk space vs required download size (including 10% headroom). */
  async checkDiskSpaceFor(choice?: BrainChoice): Promise<DiskSpaceCheck> {
    return checkDiskSpaceFor(this.downloadHost(), choice);
  }

  /**
   * Starts (or attaches to) a non-blocking resumable model download in the background so the
   * user can continue onboarding, preview voices, or inspect their 3D avatar while weights fetch.
   */
  async startBackgroundDownload(choice?: BrainChoice): Promise<ModelDownloadState> {
    return startBackgroundDownload(this.downloadHost(), choice);
  }

  /** Pauses an in-progress background or active model download while preserving `.part` bytes. */
  pauseDownload(): ModelDownloadState {
    return pauseDownload(this.downloadHost());
  }

  /** Resumes a paused download from where `.part` stopped via HTTP Range requests. */
  async resumeDownload(): Promise<ModelDownloadState> {
    return resumeDownload(this.downloadHost());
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
        `OpenAI-compatible backend is selected, but the server URL is invalid: ${checked.reason} Correct it in Settings → Models & engines or switch back to Built-in local model.`,
      );
    }
    if (!inf.model.trim()) {
      throw new Error(
        "OpenAI-compatible backend is selected, but no model name is set. Enter a model name in Settings → Models & engines or switch back to Built-in local model.",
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

  /** Warms optional encrypted cluster peer metadata before synchronous `effectiveLocality()`. */
  async prepareLocality(): Promise<void> {
    const clusterController = this.modelRouter?.getClusterFailoverController() ?? null;
    if (!clusterController) return;
    await clusterController.warmPeersCache().catch(() => []);
  }

  private resolveHomeClusterPeerSync(taskId = this.activeTaskId): ConfiguredClusterPeer | null {
    const clusterController = this.modelRouter?.getClusterFailoverController() ?? null;
    if (
      !this.modelRouter ||
      !clusterController ||
      this.sessionLocalOnly ||
      this.options.isSessionTainted?.() === true
    ) {
      return null;
    }
    const inf = this.options.inference;
    const explicitBinding = this.explicitBindingFor(taskId) ?? null;
    if (inf?.provider === "openai-compatible" && !explicitBinding) {
      return null;
    }
    try {
      const route = this.resolveConversationRoute(taskId);
      if (
        route.downgradedFrom !== undefined ||
        route.adapter.id !== "local-llama" ||
        route.adapter.locality === "local-loopback" ||
        this.modelRouter.getCascadeConfig().enabled
      ) {
        return null;
      }
    } catch {
      return null;
    }
    return clusterController.peekRoutablePeerSync();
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
    const baseLocality = describeEffectiveInferenceLocality({
      inference: inf,
      activeRoute,
      binding: downgradedToLocal ? null : binding,
      providers: this.options.providerConfigs?.(),
    });
    if (!baseLocality.leavesMachine) {
      const clusterPeer = this.resolveHomeClusterPeerSync(taskId);
      if (clusterPeer) {
        return {
          provider: "openai",
          scope: "private-lan",
          host: clusterPeer.host,
          leavesMachine: true,
          label: `${clusterPeer.modelId || clusterPeer.label} (home-cluster)`,
        };
      }
    }
    return baseLocality;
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
    // One brain is downloaded at a time: another one makes way for the one he chose, and waits.
    if (this.dlState.tier !== String(choice)) this.bgDownloadAbort?.abort();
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

  /** Whether his next message is answered by her own model on this PC, and none from elsewhere. */
  answersWithOwnModel(): boolean {
    return this.boundToLocalModel() && !this.effectiveLocality().leavesMachine;
  }

  /**
   * The file `warm` would load, or null when none is on disk. `card` is the graphics card's memory
   * as read just now, or null when it cannot be asked: under "auto" it decides between two.
   */
  async localModelFile(card: CardMemory | null): Promise<string | null> {
    if (!this.hasLocalModelSync()) return null;
    const { brain } = await brainToLoad(this.modelLoaderHost(), {
      options: this.options,
      override: this.repairOverride,
      card,
      backend: "cpu",
      mayDownload: false,
    });
    return brain.path;
  }

  /**
   * Loads her model in this process ahead of a message that seems to be coming, and lets it rest
   * at once, so it is put away again if none comes. Never downloads. False: it was not loaded;
   * one at rest already begins its rest anew.
   */
  async warm(): Promise<boolean> {
    if (this.loaded && this.resting) this.restingNow();
    if (this.loaded || this.loading || this.unloading) return false;
    if (this.disposed || this.refusedForCard || !this.hasLocalModelSync()) return false;
    await this.inMemory(null, false);
    return true;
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
    return getHistory(this.sessionHost());
  }

  /** Returns and resets the number of leading exchanges pruned silently by the active session. */
  consumeDroppedExchanges(): number {
    return consumeDroppedExchanges(this.sessionHost());
  }

  setHistory(items: ChatHistoryItem[]): void {
    setHistory(this.sessionHost(), items);
  }

  /** Prepends recovered disk history to local history only (never into an isolated off-machine session). */
  prependRecoveredLocalHistory(items: readonly ChatHistoryItem[]): boolean {
    const cleanSaved = items.filter((item) => item.type !== "system");
    if (cleanSaved.length === 0) return true;
    const hasIsolatedOffMachine =
      (this.routedSession !== null && !this.routedStale && this.routedSessionWasIsolated) ||
      (this.remoteSession !== null && !this.remoteStale && this.remoteSessionWasIsolated);
    if (hasIsolatedOffMachine) {
      prependRecoveredLocalHistory(this.sessionHost(), cleanSaved);
      return true;
    }
    this.setHistory([...cleanSaved, ...this.getHistory()]);
    return true;
  }

  /**
   * Adds to the end of the conversation kept on this PC, never to an isolated off-machine session.
   * Returns how many items of `getHistory()` come before what was added.
   */
  appendLocalHistory(items: readonly ChatHistoryItem[]): number {
    return appendLocalHistory(this.sessionHost(), items);
  }

  /**
   * Returns the active model's per-family reasoning-history rule (e.g. preserve thinking across
   * tool turns for Qwen3.8 / GLM-4.7-Flash; strip prior thoughts before next user turn for Gemma 4
   * except during active tool-call turns).
   */
  reasoningHistoryRule(): ReasoningHistoryRule {
    return reasoningHistoryRule(this.sessionHost());
  }

  /**
   * Applies the active model family's reasoning-history rule before sending the next user turn
   * (or keeping active tool-turn thoughts when `activeToolTurn: true`), syncing the sanitized
   * history into the live session and returning it.
   */
  prepareHistoryForNextUserTurn(options?: { activeToolTurn?: boolean }): ChatHistoryItem[] {
    return prepareHistoryForNextUserTurn(this.sessionHost(), options);
  }

  /** Returns the active Phase v8.2 execution engine profile configured on this engine. */
  getExecutionEngineProfile(): ExecutionEngineProfileId {
    if (this.executionEngineProfileOverride) return this.executionEngineProfileOverride;
    const raw =
      this.options.getExecutionEngineProfile?.() ??
      this.options.executionEngineProfile ??
      (this.options.inference as { executionEngineProfile?: unknown } | undefined)
        ?.executionEngineProfile;
    return isExecutionEngineProfileId(raw) ? raw : DEFAULT_EXECUTION_ENGINE_PROFILE;
  }

  /** Updates the live execution engine profile (e.g. from Settings `executionEngine.select`). */
  setExecutionEngineProfile(profile: ExecutionEngineProfileId | null): void {
    this.executionEngineProfileOverride =
      profile && isExecutionEngineProfileId(profile) ? profile : null;
  }

  /**
   * Produces a native `llama-server` / `llama.cpp` launch plan for the configured model, hardware
   * profile, and active Phase v8.2 `executionEngineProfile`.
   */
  buildLlamaServerLaunchPlan(
    profile?: HardwareProfile,
    capabilities?: ExecutionEngineCapabilities | null,
  ) {
    return buildLlamaServerLaunchPlan(this.sessionHost(), profile, capabilities);
  }

  private async filterHistoryForCloud(
    history: readonly ChatHistoryItem[],
    targetProvider: ProviderKind,
    targetLocality: ProviderLocality,
  ): Promise<ChatHistoryItem[]> {
    return filterHistoryForCloud(this.sessionHost(), history, targetProvider, targetLocality);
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
    return openChatSession(this.sessionHost(), systemPrompt, sessionOptions);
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
    const loaded = await this.inMemory(systemPrompt, sessionOptions.download !== false);
    // Begun over, or loaded for something else than a turn: this turn gives the instructions.
    if (loaded.stale && this.loaded === loaded) {
      instructStaleSession(this.sessionHost(), loaded, systemPrompt);
    }
    return loaded.session;
  }

  /**
   * A session with her own model for a call that brings all it is to know: it neither sees her
   * conversation nor leaves anything in it. Disposing of it frees its memory.
   */
  private async apartLocalSession(
    instructions: string,
    { download, contextMax }: { download: boolean; contextMax?: number },
  ): Promise<ChatSessionLike> {
    const loaded = await this.inMemory(null, download);
    const worker = await openLocalWorker(this.sideWorkHost(), loaded, instructions, { contextMax });
    return sessionOfWorker(worker);
  }

  /**
   * Her own model in memory, loaded first if it is not. Without `instructions` it is not for a
   * turn of hers: a model loaded so has no conversation open yet, and rests at once.
   */
  private async inMemory(instructions: string | null, mayDownload: boolean): Promise<Loaded> {
    if (this.disposed) throw new Error("The engine has been shut down.");
    if (!mayDownload && !this.loaded && !this.loading && !this.hasLocalModelSync()) {
      throw new Error(LOCAL_MODEL_NOT_HERE);
    }
    const forTurn = instructions !== null;
    if (forTurn) {
      this.cancelIdleUnload();
      this.resting = false;
    }
    // Being put away right now: wait, then load afresh, instead of taking a session
    // that is about to be thrown out.
    while (this.unloading) await this.unloading.catch(() => undefined);
    // A load a repair stopped is no load for this reply: wait it out, then load afresh.
    while (this.loading !== null && this.loading === this.stoppedLoad) {
      await this.loading.catch(() => undefined);
    }
    if (this.disposed) throw new Error("The engine has been shut down.");
    if (this.loaded) return this.loaded;
    // A reply waiting on a repair's load makes it a load the reply needs: it is never stopped.
    if (this.loading) this.loadingForRepairOnly = false;
    else if (!forTurn) this.resting = true;
    this.loading ??= this.loadNoting(instructions, mayDownload).finally(() => {
      this.loading = null;
    });
    const loaded = await this.loading;
    // A message that came meanwhile has taken it over, and its own end starts the countdown.
    if (!forTurn && this.resting) this.restingNow();
    return loaded;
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
  meter(): ReturnType<NonNullable<ChatSessionLike["meter"]>> {
    if (this.routedSession && !this.routedStale) {
      const routedMeter = this.routedSession.session.meter?.() ?? null;
      if (routedMeter) return routedMeter;
    }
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

  /** The conversation open with a model served beside the app, unless it is to be opened anew. */
  private servedSession(): ChatSessionLike | null {
    if (this.routedSession) return this.routedStale ? null : this.routedSession.session;
    return this.remoteStale ? null : this.remoteSession;
  }

  /** See `ChatSessionLike.readAhead`. */
  async readAhead(
    ...asked: Parameters<NonNullable<ChatSessionLike["readAhead"]>>
  ): Promise<boolean> {
    return (await this.servedSession()?.readAhead?.(...asked)) ?? false;
  }

  /** See `ChatSessionLike.startOfNext`. */
  startOfNext(
    toolsOfNext?: ChatSessionModelFunctions,
  ): ReturnType<NonNullable<ChatSessionLike["startOfNext"]>> {
    return this.servedSession()?.startOfNext?.(toolsOfNext) ?? null;
  }

  /** How many tokens a text comes to for the model in memory, or null when there is none. */
  countTokens(text: string): number | null {
    return this.loaded ? this.loaded.model.tokenize(text).length : null;
  }

  /**
   * Marks the end of her instructions and tools as a place the model can come back to.
   */
  async anchor(functions: ChatSessionModelFunctions, signal?: AbortSignal): Promise<void> {
    await anchorLoadedSession(this.sessionHost(), functions, signal);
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
    return computeWordBias(this.sessionHost(), words);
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
    await assertOffMachinePayloadAllowed(this.sideWorkHost(), scope, extraValues, extraDataKinds);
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
    sideOptions: { recordedByCaller?: boolean; onThisPcOnly?: boolean } = {},
  ): Promise<string | null> {
    return askSideQuestion(this.sideWorkHost(), instructions, text, signal, sideOptions);
  }

  /**
   * Where a side question asked now would go (see `sideQuestion`): her own model, on this PC, or
   * the inference server's place. Null when that server's address does not read as one.
   */
  sideQuestionRoute(): { scope: InferenceScope; leavesMachine: boolean } | null {
    return sideQuestionRoute(this.sideWorkHost());
  }

  /**
   * Opens a second, separate conversation with the model for a job she does on her own
   * (research, say) while the main conversation carries on. It has its own working
   * space and its own instructions, and shares nothing with the main conversation.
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
    return openEngineWorker(this.sideWorkHost(), instructions, workerOptions);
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
    watchForGame(this.modelLoaderHost());
    if (this.options.idleUnloadMs <= 0 || this.idleTimer) return;
    this.idleTimer = setTimeout(() => void this.unload(), this.options.idleUnloadMs);
    this.idleTimer.unref();
  }

  /**
   * Frees the model. A load in progress, with the download it began or waits for, is stopped and
   * whatever it produced is freed too.
   * @param forGame The game the memory is being given back to, when that is why.
   */
  async unload(forGame?: string): Promise<void> {
    await this.inUnloadLine(() => unloadNow(this.modelLoaderHost(), forGame));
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
   * starts no turn.
   */
  async repairReload(signal?: AbortSignal): Promise<void> {
    await repairReload(this.modelLoaderHost(), signal);
  }

  /** For a repair: true when the loaded model answers a short prompt. Never throws. */
  async repairVerify(signal: AbortSignal): Promise<boolean> {
    return repairVerify(this.modelLoaderHost(), signal);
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
    const brain = await brainForRepair(this.modelLoaderHost());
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
      if (this.loaded || this.loading) await unloadNow(this.modelLoaderHost());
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
      if (this.loaded?.workAround === true) await unloadNow(this.modelLoaderHost());
    });
  }

  /** A downloaded brain smaller than the one in use (or about to be), or null. */
  async smallerOnDisk(): Promise<ResolvedModel | null> {
    return smallerOnDisk(this.modelLoaderHost());
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    // A download that was asked for and has not begun yet must not begin any more.
    this.downloadAsked += 1;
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
      const loaded = await loadLocalModel(
        this.modelLoaderHost(),
        systemPrompt,
        mayDownload,
        loadAbort.signal,
      );
      this.refusedForCard = false;
      return loaded;
    } catch (error) {
      if (brainNeedsGraphicsCard(error) === "no-gpu") this.refusedForCard = true;
      throw error;
    } finally {
      if (this.loadAbort === loadAbort) this.loadAbort = null;
    }
  }
}

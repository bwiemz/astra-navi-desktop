import { mkdir, stat } from "node:fs/promises";
import type { ChatHistoryItem, Llama } from "node-llama-cpp";
import { withToolAwareContextFit } from "../contextFit.ts";
import { cpuWeightCheckFor } from "../cpuWeightGuard.ts";
import { recommendHardwareTier, type ComputeBackend } from "../hardwareTuner.ts";
import { downloadModelResumable, probeDiskSpace } from "../modelBundle.ts";
import {
  BRAIN_MODELS,
  findCatalogEntry,
  isDownloaded,
  resolveBrain,
  type BrainChoice,
  type BrainModel,
  type ResolvedModel,
} from "../models.ts";
import type { OpenAiCompatibleSession } from "../openaiBackend.ts";
import { ensureFileMatchesPin } from "../pinnedDigest.ts";
import { calmGcForModel } from "./externalMemoryGc.ts";
import {
  afterLookingForGame,
  isFile,
  loadModelAndContextWithFallback,
  pickOnDiskAutoBrainFallback,
} from "./helpers.ts";
import {
  DOWNLOAD_PAUSED,
  GAME_CHECK_EVERY_MS,
  GIB,
  LOCAL_MODEL_NOT_HERE,
  REPAIR_DOWNLOAD_STOPPED,
  REPAIR_LOAD_STOPPED,
  REPAIR_VERIFY_INSTRUCTIONS,
  REPAIR_VERIFY_MAX_TOKENS,
  REPAIR_VERIFY_PROMPT,
  YIELD_AFTER_MS,
  type EngineOptions,
  type Loaded,
  type ModelDownloadState,
  type NodeLlamaCppModule,
  type RoutedSessionState,
  type SideWorkEntry,
} from "./shared.ts";

export interface ModelLoaderHost {
  loadNodeLlamaCpp(): Promise<NodeLlamaCppModule>;
  getOptions(): EngineOptions;
  isDisposed(): boolean;
  getLlama(): Llama | null;
  setLlama(llama: Llama | null): void;
  getLoaded(): Loaded | null;
  setLoaded(loaded: Loaded | null): void;
  getLoading(): Promise<Loaded> | null;
  setLoading(loading: Promise<Loaded> | null): void;
  setLoadingWorkAround(workAround: boolean): void;
  isLoadingForRepairOnly(): boolean;
  setLoadingForRepairOnly(repairOnly: boolean): void;
  getLoadAbort(): AbortController | null;
  getStoppedLoad(): Promise<Loaded> | null;
  setStoppedLoad(load: Promise<Loaded> | null): void;
  getUnloading(): Promise<void> | null;
  getLastTotalVramBytes(): number | null;
  setLastTotalVramBytes(value: number | null): void;
  getRepairOverride(): ResolvedModel | null;
  getHistoryRef(): ChatHistoryItem[];
  setHistoryRef(items: ChatHistoryItem[]): void;
  getRoutedSession(): RoutedSessionState | null;
  setRoutedSession(session: RoutedSessionState | null): void;
  setRoutedStale(stale: boolean): void;
  setRoutedSessionWasIsolated(isolated: boolean): void;
  setRoutedSessionSyncedCount(count: number): void;
  getRemoteSession(): OpenAiCompatibleSession | null;
  setRemoteSession(session: OpenAiCompatibleSession | null): void;
  setRemoteStale(stale: boolean): void;
  setRemoteSessionWasIsolated(isolated: boolean): void;
  setRemoteSessionSyncedCount(count: number): void;
  getGameTimer(): NodeJS.Timeout | null;
  setGameTimer(timer: NodeJS.Timeout | null): void;
  getGameWatches(): number;
  bumpGameWatches(): number;
  isResting(): boolean;
  getRestingSince(): number;
  setRestedForGame(rested: boolean): void;
  getSideWorks(): Set<SideWorkEntry>;
  getDownloadAbort(): AbortController | null;
  setDownloadAbort(controller: AbortController | null): void;
  getBgDownloadPromise(): Promise<ModelDownloadState> | null;
  getBgDownloadAbort(): AbortController | null;
  getDownloadPausedByUser(): boolean;
  setDownloadPausedByUser(paused: boolean): void;
  setLastDownloadChoice(choice: BrainChoice | undefined): void;
  getDlState(): ModelDownloadState;
  isDownloadPaused(): boolean;
  emitDownloadState(next: ModelDownloadState): void;
  createProgressTracker(
    tier: string,
    label: string,
    totalFallback: number,
    freeDiskBytes: number | null,
    requiredBytes: number,
  ): (progress: { received: number; total: number }) => void;
  resolveModelForSetup(choice?: BrainChoice): Promise<ResolvedModel>;
  onDiskBrainCandidates(): ResolvedModel[];
  cancelIdleUnload(): void;
  armTimers(): void;
  stopSideWorks(): Promise<void>;
  syncHistoryFromActiveSession(): void;
  unload(forGame?: string): Promise<void>;
  loadNoting(systemPrompt: string | null, mayDownload: boolean): Promise<Loaded>;
  localModelSideQuestion(
    instructions: string,
    text: string,
    signal?: AbortSignal,
    maxTokens?: number,
  ): Promise<string | null>;
}

/**
 * While she rests with the model in memory, looks now and then whether a game has the
 * card, and if so gives the memory back once she has been quiet for a minute. A game
 * started in the middle of a long rest gets it back at the next look.
 */
export function watchForGame(host: ModelLoaderHost): void {
  const options = host.getOptions();
  const { gameOnCard } = options;
  if (!gameOnCard || host.getGameTimer()) return;
  const patience = options.yieldAfterMs ?? YIELD_AFTER_MS;
  // Each watch has a number; a look that finds a newer watch has begun bows out.
  const watch = host.bumpGameWatches();
  const again = (afterMs: number): void => {
    const timer = setTimeout(() => void look(), afterMs);
    timer.unref();
    host.setGameTimer(timer);
  };
  const look = async (): Promise<void> => {
    if (host.getGameWatches() !== watch) return;
    host.setGameTimer(null);
    if (!host.isResting() || !host.getLoaded() || host.isDisposed()) return;
    // A job she is doing on her own still needs the model; look again when it may be done.
    if (host.getSideWorks().size > 0) return again(GAME_CHECK_EVERY_MS);
    const game = await gameOnCard().catch(() => null);
    // Much may have changed while the card was being asked: a message came in, the
    // watch was switched off, another look was started in this one's place.
    if (!host.isResting() || !host.getLoaded() || host.isDisposed()) return;
    if (host.getOptions().gameOnCard !== gameOnCard || host.getGameWatches() !== watch) return;
    if (host.getSideWorks().size > 0) return again(GAME_CHECK_EVERY_MS);
    const next = afterLookingForGame(game, Date.now() - host.getRestingSince(), patience);
    if (next === "give back") {
      await host.unload(game ?? undefined);
      return;
    }
    again(next);
  };
  again(Math.min(patience, GAME_CHECK_EVERY_MS));
}

export async function unloadNow(host: ModelLoaderHost, forGame?: string): Promise<void> {
  host.cancelIdleUnload();
  host.getDownloadAbort()?.abort();
  const loading = host.getLoading();
  // A brain's download needs no model in memory and goes on without one. The end of the app stops
  // it, and so does a load that may be waiting for it.
  if (loading !== null || host.isDisposed()) {
    host.setDownloadPausedByUser(false);
    host.getBgDownloadAbort()?.abort();
    await host.getBgDownloadPromise()?.catch(() => undefined);
  }
  if (loading) await loading.catch(() => undefined);
  // Whoever owns a piece of side work closes it when told to stop; wait for that.
  await host.stopSideWorks();
  host.syncHistoryFromActiveSession();
  host.getRoutedSession()?.session.dispose();
  host.setRoutedSession(null);
  host.setRoutedStale(false);
  host.setRoutedSessionWasIsolated(false);
  host.setRoutedSessionSyncedCount(0);
  host.getRemoteSession()?.dispose();
  host.setRemoteSession(null);
  host.setRemoteStale(false);
  host.setRemoteSessionWasIsolated(false);
  host.setRemoteSessionSyncedCount(0);
  const loaded = host.getLoaded();
  if (!loaded) return;
  if (!loaded.stale) {
    host.setHistoryRef(loaded.session.getChatHistory().filter((item) => item.type !== "system"));
  }
  host.setLoaded(null);
  if (!loaded.stale) loaded.session.dispose();
  try {
    await loaded.context.dispose();
    await loaded.model.dispose();
  } finally {
    loaded.releaseGc?.();
  }
  const options = host.getOptions();
  await options.resourceGovernor?.releaseSlot("llm");
  host.setRestedForGame(forGame !== undefined);
  if (!host.isDisposed()) {
    options.onStatus({
      stage: "resting",
      label: loaded.label,
      ...(forGame === undefined ? {} : { game: forGame }),
    });
  }
}

/**
 * Waits for `load`, or for `signal`. Aborted while only a repair waits on the load, it stops the
 * load and its download and waits for them to stop, so the card is free before the next fix.
 */
export async function untilLoadedOrStopped(
  host: ModelLoaderHost,
  load: Promise<Loaded>,
  signal?: AbortSignal,
): Promise<void> {
  if (signal === undefined) {
    await load;
    return;
  }
  let stopping = false;
  let onAbort: () => void = () => undefined;
  const aborted = new Promise<"stopped">((resolve) => {
    onAbort = () => {
      // At once, in the abort itself: no reply may come to wait on a load given up already.
      if (host.getLoading() === load && host.isLoadingForRepairOnly()) {
        stopping = true;
        host.setStoppedLoad(load);
        // The load's own stop first: its download then knows whose stop it was.
        host.getLoadAbort()?.abort();
        host.getDownloadAbort()?.abort();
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
    if (host.getStoppedLoad() === load) host.setStoppedLoad(null);
  }
  throw new Error(REPAIR_LOAD_STOPPED);
}

/**
 * For a repair: puts the model away and loads it again, downloading it if it is missing, and
 * starts no turn.
 */
export async function repairReload(host: ModelLoaderHost, signal?: AbortSignal): Promise<void> {
  if (host.isDownloadPaused()) throw new Error(DOWNLOAD_PAUSED);
  if (signal?.aborted) throw new Error(REPAIR_LOAD_STOPPED);
  await host.unload();
  if (host.isDisposed()) throw new Error("The engine has been shut down.");
  for (let u = host.getUnloading(); u !== null; u = host.getUnloading()) {
    await u.catch(() => undefined);
  }
  if (signal?.aborted) throw new Error(REPAIR_LOAD_STOPPED);
  // A turn that came in meanwhile may have loaded it already, with its own instructions.
  if (!host.getLoaded()) {
    let activeLoad = host.getLoading();
    if (activeLoad === null) {
      host.setLoadingForRepairOnly(true);
      activeLoad = host.loadNoting(null, true).finally(() => {
        host.setLoading(null);
        host.setLoadingForRepairOnly(false);
      });
      host.setLoading(activeLoad);
    }
    await untilLoadedOrStopped(host, activeLoad, signal);
  }
  // No turn began meanwhile: start the countdowns a finished reply would have started.
  if (host.isResting()) host.armTimers();
}

/** For a repair: true when the loaded model answers a short prompt. Never throws. */
export async function repairVerify(
  host: Pick<ModelLoaderHost, "localModelSideQuestion">,
  signal: AbortSignal,
): Promise<boolean> {
  try {
    const answer = await host.localModelSideQuestion(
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
 * The brain a repair is about: the one in memory, unless a work-around since called off loaded
 * it, else the one `load` would choose now.
 */
export async function brainForRepair(host: ModelLoaderHost): Promise<ResolvedModel> {
  const loaded = host.getLoaded();
  const repairOverride = host.getRepairOverride();
  if (loaded && (!loaded.workAround || repairOverride !== null)) {
    return { label: loaded.label, path: loaded.path, download: loaded.download };
  }
  if (repairOverride) return repairOverride;
  const chosen = await host.resolveModelForSetup();
  const options = host.getOptions();
  if (options.choice !== "auto" || (await isDownloaded(chosen))) return chosen;
  const onDisk = await pickOnDiskAutoBrainFallback({
    chosen,
    modelsDir: options.modelsDir,
    totalVramBytes: host.getLastTotalVramBytes(),
  });
  return onDisk ?? chosen;
}

/** A downloaded brain smaller than the one in use (or about to be), or null. */
export async function smallerOnDisk(host: ModelLoaderHost): Promise<ResolvedModel | null> {
  const current = await brainForRepair(host);
  const currentBytes =
    current.download?.sizeBytes ??
    (await stat(current.path).then(
      (s) => s.size,
      () => null,
    ));
  if (currentBytes === null) return null;
  const options = host.getOptions();
  return pickOnDiskAutoBrainFallback({
    chosen: current,
    modelsDir: options.modelsDir,
    totalVramBytes: host.getLastTotalVramBytes(),
    isDownloadedFn: async (model) =>
      (model.download?.sizeBytes ?? Infinity) < currentBytes && (await isDownloaded(model)),
  });
}

/** The graphics card's memory, in bytes. */
export interface CardMemory {
  total: number;
  free: number;
}

/** What `loadLocalModel` loads, and how. */
interface BrainToLoad {
  brain: ResolvedModel;
  contextSize: number;
  lean: boolean;
  computeBackend: ComputeBackend;
  vulkanFlashAttentionSupported: boolean | undefined;
}

/**
 * Which brain a load with these settings takes, whether or not it is here. Without `mayDownload`
 * it is one that is here, or this throws. Loads nothing.
 */
export async function brainToLoad(
  host: Pick<ModelLoaderHost, "getLastTotalVramBytes" | "onDiskBrainCandidates">,
  input: {
    options: EngineOptions;
    /** A repair's work-around, in the place of his choice. */
    override: ResolvedModel | null;
    /** Null without one, or where it was not asked. */
    card: CardMemory | null;
    backend: ComputeBackend;
    mayDownload: boolean;
    /** Waited for once the brain is chosen, before one that is here may take its place. */
    beforeFallback?: (chosen: ResolvedModel) => Promise<void>;
  },
): Promise<BrainToLoad> {
  const { options, override, card, mayDownload } = input;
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

  let detectedBackend = input.backend;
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

  await input.beforeFallback?.(chosen);

  // Under "auto", never trigger an unprompted multi-GB download when a compatible local brain
  // (27B / 9B / 4B) is already downloaded on disk and fits the card's VRAM.
  if (options.choice === "auto" && !(await isDownloaded(chosen))) {
    const onDiskAuto = await pickOnDiskAutoBrainFallback({
      chosen,
      modelsDir: options.modelsDir,
      totalVramBytes: card?.total ?? host.getLastTotalVramBytes() ?? null,
    });
    if (onDiskAuto) chosen = onDiskAuto;
  }

  if (!mayDownload && !(await isDownloaded(chosen))) {
    // The card picked a model that is not here; one that is will do for a turn kept here.
    let onDisk: ResolvedModel | null = null;
    for (const candidate of host.onDiskBrainCandidates()) {
      if (await isDownloaded(candidate)) {
        onDisk = candidate;
        break;
      }
    }
    if (!onDisk) throw new Error(LOCAL_MODEL_NOT_HERE);
    chosen = onDisk;
  }

  return {
    brain: chosen,
    contextSize: effectiveContextSize,
    lean: effectiveLean,
    computeBackend: detectedBackend,
    vulkanFlashAttentionSupported: vulkanFaSupported,
  };
}

export async function loadLocalModel(
  host: ModelLoaderHost,
  systemPrompt: string | null,
  mayDownload = true,
  stop?: AbortSignal,
): Promise<Loaded> {
  const options = host.getOptions();
  // Read before the first wait, so what is loading is known while it loads.
  const override = host.getRepairOverride();
  host.setLoadingWorkAround(override !== null);
  host.setRestedForGame(false);
  const llamaMod = await host.loadNodeLlamaCpp();
  let llama = host.getLlama();
  if (!llama) {
    llama = options.processorOnly
      ? await llamaMod.getLlama({ gpu: false, maxThreads: options.processorOnly.threads })
      : await llamaMod.getLlama();
    host.setLlama(llama);
  }
  const card = llama.gpu === false ? null : await llama.getVramState();
  if (card) host.setLastTotalVramBytes(card.total);

  const {
    brain,
    contextSize: effectiveContextSize,
    lean: effectiveLean,
    computeBackend: detectedBackend,
    vulkanFlashAttentionSupported: vulkanFaSupported,
  } = await brainToLoad(host, {
    options,
    override,
    card,
    backend: llama.gpu === false ? "cpu" : llama.gpu,
    mayDownload,
    beforeFallback: async (wanted) => {
      const bgDownload = host.getBgDownloadPromise();
      // A brain that is here answers while another one is still on its way.
      if (!bgDownload || (await isDownloaded(wanted))) return;
      await bgDownload.catch(() => undefined);
      // It may have ended because he chose another brain: this one is not fetched any more.
      if (host.getOptions().choice !== options.choice || host.isDisposed()) {
        throw new Error("Loading was cancelled.");
      }
    },
  });
  let chosen = brain;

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
    const downloadAbort = new AbortController();
    host.setDownloadAbort(downloadAbort);
    host.setLastDownloadChoice(options.choice);
    host.setDownloadPausedByUser(false);
    host.emitDownloadState({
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
    const tracker = host.createProgressTracker(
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
        signal: downloadAbort.signal,
        cleanupPartialOnAbort: false,
        onProgress: tracker,
      });
      host.emitDownloadState({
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
      if (stop?.aborted && !host.getDownloadPausedByUser()) {
        const stoppedState: ModelDownloadState = {
          ...host.getDlState(),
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
        host.emitDownloadState(stoppedState);
        throw new Error(REPAIR_LOAD_STOPPED, { cause: error });
      }
      throw error;
    } finally {
      host.setDownloadAbort(null);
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
  if (host.getOptions().choice !== options.choice || host.isDisposed()) {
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
  const fileBytes = await stat(chosen.path).then(
    (s) => s.size,
    () => null,
  );
  const releaseGc = calmGcForModel(fileBytes ?? 0);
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
    }).catch((error: unknown) => {
      releaseGc();
      throw error;
    });
  if (cpuFallback) {
    console.warn(
      "[engine] Available VRAM too low even with reduced GPU context; fell back to CPU offload (gpuLayers: 0).",
    );
    chosen = { ...chosen, label: `${chosen.label}, CPU offload (VRAM busy)` };
  }
  const estimatedBytes = chosen.download?.sizeBytes ?? fileBytes ?? 4 * GIB;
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
  const history = host.getHistoryRef();
  if (stale) {
    session.dispose();
  } else if (history.length > 0) {
    const system = session.getChatHistory().filter((item) => item.type === "system");
    session.setChatHistory([...system, ...history]);
  }
  const loaded: Loaded = {
    llamaMod,
    path: chosen.path,
    download: chosen.download,
    workAround: override !== null,
    model,
    context,
    releaseGc,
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
  host.setLoaded(loaded);
  options.onStatus({ stage: "ready", label: chosen.label });
  return loaded;
}

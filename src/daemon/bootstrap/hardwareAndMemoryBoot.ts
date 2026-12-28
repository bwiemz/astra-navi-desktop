import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { ActionLog } from "../../core/actionLog.ts";
import { ConversationArchive } from "../../core/archive.ts";
import type { Brain } from "../../core/brain.ts";
import { CloudProfileCardStore } from "../../core/cloudProfileCard.ts";
import {
  CommunityPublisherKeyStore,
  type CommunityPublisherKeyring,
} from "../../core/communityPublisherKeys.ts";
import { CompanionStateStore } from "../../core/companionState.ts";
import type { ConfigStore } from "../../core/config.ts";
import type { CostAuditLog } from "../../core/costAudit.ts";
import {
  CustomBrainModelManager,
  createConfigStoreCustomBrainAdapter,
} from "../../core/customBrainModel.ts";
import { DailyRitualsManager } from "../../core/dailyRituals.ts";
import type { DataRoutingPolicy } from "../../core/dataRoutingPolicy.ts";
import { LocalEmbedder } from "../../core/embedder.ts";
import type { EncryptedStore } from "../../core/encryptedStore.ts";
import { LocalEngine } from "../../core/engine.ts";
import type { EnvironmentFacts } from "../../core/environment.ts";
import type { EpisodicGraph } from "../../core/episodic.ts";
import type { ExclusionPolicy } from "../../core/exclusionPolicy.ts";
import {
  benchmarkFirstLaunchHardware,
  type HardwareProfile,
} from "../../core/hardwareTuner.ts";
import { Learner, quietTimeFor, type Learned } from "../../core/learner.ts";
import { LessonsStore } from "../../core/lessons.ts";
import type { MemoryStore } from "../../core/memory.ts";
import { MemoryDreamer } from "../../core/memoryDreamer.ts";
import type { ModelCallGate } from "../../core/modelCallGate.ts";
import type { ModelRouter } from "../../core/modelRouter.ts";
import type { OfflineCoordinator } from "../../core/offlineCoordinator.ts";
import { OpenLoopTracker } from "../../core/openLoops.ts";
import {
  actionsFile,
  archiveFile,
  deckLogFile,
  journalFile,
  modelsDir,
  routinesFile,
} from "../../core/paths.ts";
import { Recall } from "../../core/recall.ts";
import { ResourceGovernor } from "../../core/resourceGovernor.ts";
import { RoutineWatch } from "../../core/routines.ts";
import { SemanticCommandCache } from "../../core/semanticCache.ts";
import type { HerStore } from "../../core/store.ts";
import { StoriesStore } from "../../core/storiesStore.ts";
import { StoryOffers, type Stories } from "../../core/storyOffers.ts";
import { hardwareProfileFile } from "../../core/transientDirs.ts";
import { createSemanticCacheHook, type TurnHookPipeline } from "../../core/turnHooks.ts";
import { BRAIN_DOWNLOAD_EVENT } from "../../shared/brainDownload.ts";
import type { EvolutionSdftController } from "../handlers/evolutionSdftHandlers.ts";
import type { SyncConnectorsController } from "../handlers/syncConnectorsHandlers.ts";
import type { V5RuntimeHandlers } from "../handlers/v5RuntimeWiring.ts";
import type { DaemonIpcServer } from "../ipcServer.ts";
import type { AstraDaemonOptions, DaemonUiBridge } from "../runtimeTypes.ts";
import { brainWishInSettings } from "./brainWish.ts";

export interface BootHardwareAndEngineContext {
  dataPath: string;
  options: AstraDaemonOptions;
  config: ConfigStore;
  uiBridge: DaemonUiBridge;
  environment: EnvironmentFacts;
  encryptedStore: EncryptedStore;
  exclusionPolicy: ExclusionPolicy;
  dataRoutingPolicy: DataRoutingPolicy;
  offlineCoordinator: OfflineCoordinator;
  modelRouter: ModelRouter;
  modelCallGate: ModelCallGate;
  turnHooks: TurnHookPipeline;
  lessonChecks: NonNullable<ConstructorParameters<typeof LessonsStore>[1]>["outcomeDeps"];
  v5Handlers: V5RuntimeHandlers;
  gameOnCard: () => Promise<string | null>;
  getEngine: () => LocalEngine | null;
  getResourceGovernor: () => ResourceGovernor | null;
  getEncryptedStore: () => EncryptedStore | null;
  getBrain: () => Brain | null;
  getVisionSidecar: () => { dispose(): Promise<void> } | null;
  getCostAudit: () => CostAuditLog | null;
  getIpcServer: () => DaemonIpcServer | null;
  getHardwareHydrationPromise: () => Promise<void> | null;
  setHardwareHydrationPromise: (p: Promise<void> | null) => void;
  /** This PC has been measured for the first time. */
  onHardwareMeasured: () => void;
}

export interface BootHardwareAndEngineResult {
  cachedTotalVramBytes: number | null;
  resourceGovernor: ResourceGovernor;
  cloudProfileCard: CloudProfileCardStore;
  lessons: LessonsStore;
  communityKeyStore: CommunityPublisherKeyring;
  engine: LocalEngine;
  customBrainManager: CustomBrainModelManager;
}

export async function bootHardwareAndEngine(
  ctx: BootHardwareAndEngineContext,
): Promise<BootHardwareAndEngineResult> {
  const {
    dataPath,
    options,
    config,
    uiBridge,
    environment,
    encryptedStore,
    exclusionPolicy,
    dataRoutingPolicy,
    offlineCoordinator,
    modelRouter,
    modelCallGate,
    turnHooks,
  } = ctx;

  let cachedHardwareProfile: HardwareProfile | null = null;
  let cachedTotalVramBytes: number | null = null;
  const hwProfilePath = hardwareProfileFile({ cacheDir: options.cacheDirOverride });
  try {
    const hwRaw = JSON.parse(await readFile(hwProfilePath, "utf8")) as {
      profile?: Partial<HardwareProfile>;
      totalVramBytes?: unknown;
    };
    const candidate =
      hwRaw.profile && typeof hwRaw.profile === "object"
        ? hwRaw.profile
        : (hwRaw as Partial<HardwareProfile>);
    const vram = candidate.totalVramBytes ?? hwRaw.totalVramBytes;
    if (typeof vram === "number" && Number.isFinite(vram) && vram > 0) {
      cachedTotalVramBytes = vram;
    }
    if (
      typeof candidate.totalVramBytes === "number" &&
      typeof candidate.systemRamBytes === "number" &&
      typeof candidate.cpuThreads === "number"
    ) {
      cachedHardwareProfile = {
        gpuName: typeof candidate.gpuName === "string" ? candidate.gpuName : null,
        totalVramBytes: candidate.totalVramBytes,
        freeVramBytes:
          typeof candidate.freeVramBytes === "number"
            ? candidate.freeVramBytes
            : candidate.totalVramBytes,
        systemRamBytes: candidate.systemRamBytes,
        cpuThreads: candidate.cpuThreads,
        activeGameOrRender: candidate.activeGameOrRender === true,
        ...(candidate.unifiedMemory !== undefined
          ? { unifiedMemory: candidate.unifiedMemory }
          : {}),
        ...(candidate.platform !== undefined ? { platform: candidate.platform } : {}),
        ...(candidate.gpuVendor !== undefined ? { gpuVendor: candidate.gpuVendor } : {}),
        ...(candidate.vulkanFlashAttentionSupported !== undefined
          ? { vulkanFlashAttentionSupported: candidate.vulkanFlashAttentionSupported }
          : {}),
      };
    }
  } catch {
    // Optional hardware profile cache.
  }

  const resourceGovernor = new ResourceGovernor({
    hardwareProfile: cachedHardwareProfile,
    vramBudgetProfile: () => config.value.hardware.vramBudgetProfile,
    cpuRamCapMb: () => config.value.hardware.cpuRamCapMb,
    freeVramBytes: () => ctx.getEngine()?.freeVramBytes() ?? Promise.resolve(null),
    autoStartIdleScheduler: !options.skipBackgroundTimers,
  });
  if (cachedHardwareProfile === null && !options.skipBackgroundTimers) {
    // Auto-hydrate real GPU VRAM & system RAM profile in the background so Control Center
    // shows the detected VRAM tier immediately rather than 0.0 GiB before first brain turn.
    const hydrate = benchmarkFirstLaunchHardware(hwProfilePath)
      .then((res) => {
        ctx.getResourceGovernor()?.setHardwareProfile(res.profile);
        ctx.onHardwareMeasured();
        ctx.getIpcServer()?.broadcastEvent("presence:changed", {});
      })
      .catch(() => undefined)
      .finally(() => {
        if (ctx.getHardwareHydrationPromise() === hydrate) {
          ctx.setHardwareHydrationPromise(null);
        }
      });
    ctx.setHardwareHydrationPromise(hydrate);
  }

  const cloudProfileCard = new CloudProfileCardStore(join(dataPath, "cloud-profile-card.json"), {
    encryptedStore,
    exclusionPolicy,
    dataRoutingPolicy,
    home: environment.home,
    userName: environment.userName,
  });
  await cloudProfileCard.load();

  const lessons = new LessonsStore(join(dataPath, "lessons.json"), {
    encryptedStore,
    outcomeDeps: ctx.lessonChecks,
  });
  await lessons.load();

  const communityKeyStore = new CommunityPublisherKeyStore({
    encryptedStore,
    isLocked: () => {
      const enc = ctx.getEncryptedStore();
      return !enc || !enc.getKeyStatus().available;
    },
  });
  if (encryptedStore && encryptedStore.getKeyStatus().available) {
    await communityKeyStore.load();
  }

  modelRouter.setResourceGovernor(resourceGovernor);
  modelRouter.setCloudProfileCard(cloudProfileCard);
  modelRouter.setCostAudit(ctx.getCostAudit);

  const engine: LocalEngine = new LocalEngine({
    modelsDir: modelsDir(dataPath),
    choice:
      process.env["ASTRA_NAVI_BRAIN"] ??
      process.env["AI_CHAN_BRAIN"] ??
      config.value.brain,
    contextSize: config.value.contextSize,
    idleUnloadMs: config.value.idleUnloadMinutes * 60_000,
    // Both read here, after her settings are loaded: nothing can read them sooner, as
    // they are sealed. (The app once passed these in from a store it had not loaded.)
    lean: config.value.leanMemory,
    gameOnCard: config.value.yieldToGames ? ctx.gameOnCard : undefined,
    hardwareProfile: () =>
      benchmarkFirstLaunchHardware(hwProfilePath).then((res) => {
        ctx.getResourceGovernor()?.setHardwareProfile(res.profile);
        return res.profile;
      }),
    resourceGovernor,
    vramBudgetProfile: config.value.hardware.vramBudgetProfile,
    customBrains: () => config.value.customBrain.models,
    inference: config.value.inference,
    getExecutionEngineProfile: () => config.value.inference.executionEngineProfile,
    modelRouter,
    isSessionTainted: () => {
      const t = ctx.getBrain()?.getContextTaintState();
      return Boolean(t?.readOutsideText || t?.visualTaint);
    },
    modelCallGate,
    exclusionPolicy,
    dataRoutingPolicy,
    offlineCoordinator,
    turnHooks,
    providerConfigs: () => config.value.providers,
    home: environment.home,
    userName: environment.userName,
    fetchImpl: options.fetchImpl,
    onStatus: (status) => uiBridge.onEngineStatus?.(status),
    onDownloadUpdate: (download) => {
      uiBridge.onDownloadUpdate?.(download);
      ctx.getIpcServer()?.broadcastEvent(BRAIN_DOWNLOAD_EVENT, download);
    },
    brainWish: brainWishInSettings({
      ...ctx,
      useBrain: (choice) => engine.setChoice(choice),
      onSettingsChanged: () =>
        ctx.getIpcServer()?.broadcastEvent("config:changed", { keys: ["brain", "brainOnItsWay"] }),
    }),
  });
  // What he waited for when the app was closed is offered again, paused.
  void engine.brainDownloads
    .restore()
    .catch((error: unknown) => console.error("[engine] A download could not be shown again:", error));

  const customBrainManager = new CustomBrainModelManager({
    modelsDir: modelsDir(dataPath),
    config: createConfigStoreCustomBrainAdapter(config),
    resourceGovernor,
    fetchImpl: options.fetchImpl,
    turn: (signal, run) => engine.brainDownloads.whileOwnModelIsFetched(signal, run),
  });

  return {
    cachedTotalVramBytes,
    resourceGovernor,
    cloudProfileCard,
    lessons,
    communityKeyStore,
    engine,
    customBrainManager,
  };
}

export interface BootCompanionMemoryStoresContext {
  dataPath: string;
  config: ConfigStore;
  environment: EnvironmentFacts;
  store: HerStore;
  memory: MemoryStore;
  episodicGraph: EpisodicGraph;
  encryptedStore: EncryptedStore;
  exclusionPolicy: ExclusionPolicy;
  resourceGovernor: ResourceGovernor;
  thinker: LocalEngine;
  turnHooks: TurnHookPipeline;
  evolutionSdft: EvolutionSdftController;
  syncConnectors: SyncConnectorsController;
  v5Handlers: V5RuntimeHandlers;
  onLearned: (learned: Learned) => void;
  onArchiveLoadError: () => void;
}

export interface BootCompanionMemoryStoresResult {
  routines: RoutineWatch;
  companionState: CompanionStateStore;
  openLoops: OpenLoopTracker;
  dailyRituals: DailyRitualsManager;
  stories: Stories;
  semanticCache: SemanticCommandCache;
  embedder: LocalEmbedder;
  recall: Recall;
  learner: Learner;
  archive: ConversationArchive;
  memoryDreamer: MemoryDreamer;
  actions: ActionLog;
}

export async function bootCompanionMemoryStores(
  ctx: BootCompanionMemoryStoresContext,
): Promise<BootCompanionMemoryStoresResult> {
  const {
    dataPath,
    config,
    environment,
    store,
    memory,
    episodicGraph,
    encryptedStore,
    exclusionPolicy,
    resourceGovernor,
    thinker,
    turnHooks,
    evolutionSdft,
    syncConnectors,
    v5Handlers,
  } = ctx;

  const routines = new RoutineWatch(routinesFile(dataPath), { encryptedStore });
  await routines.load();

  const companionState = new CompanionStateStore(join(dataPath, "companion-state.json"), {
    encryptedStore,
  });
  await companionState.load();

  const openLoops = new OpenLoopTracker(join(dataPath, "open-loops.json"), {
    encryptedStore,
    exclusionPolicy,
  });
  await openLoops.load();

  const ritualCfg = config.value.dailyRituals;
  const dailyRituals = new DailyRitualsManager(join(dataPath, "daily-rituals.json"), {
    encryptedStore,
    exclusionPolicy,
    deckLogFile: deckLogFile(environment.workspace),
    firstMetAt: () => config.value.firstMetAt ?? new Date().toISOString(),
    userAddress: () => config.value.character.userAddress,
    openLoops,
    config: {
      morningHelloEnabled: ritualCfg.morningHelloEnabled,
      eodWrapUpEnabled: ritualCfg.eodWrapUpEnabled,
      milestoneCallbacksEnabled: ritualCfg.milestoneCallbacksEnabled,
      gameLullBanterEnabled: ritualCfg.gameLullBanterEnabled,
      morningWindow: {
        startHour: ritualCfg.morningStartHour,
        endHour: ritualCfg.morningEndHour,
      },
      eodWindow: {
        startHour: ritualCfg.eodStartHour,
        endHour: ritualCfg.eodEndHour,
      },
    },
  });
  await dailyRituals.load();

  const storiesFile = join(dataPath, "stories.json");
  const storiesStore = new StoriesStore(storiesFile, { encryptedStore, exclusionPolicy });
  const stories: Stories = { store: storiesStore, offers: new StoryOffers() };
  await storiesStore.load();

  // The recall model is fetched only once the user allows it; until then notes are found
  // by their words, and a copy already on disk is still used.
  const embedder = new LocalEmbedder(join(modelsDir(dataPath), "speech"), {
    mayDownload: () => config.value.helperModels.recall,
    resourceGovernor,
  });
  const recall = new Recall(memory, embedder, store, {
    episodeProvider: () => episodicGraph.listActive(48, { includeLocalOnly: false }),
  });
  const semanticCache = new SemanticCommandCache({ embedder });
  turnHooks.register(createSemanticCacheHook(semanticCache, () => !config.value.handsOff));
  turnHooks.register(evolutionSdft.createSkillTurnHook());

  const learner = new Learner({
    memory,
    recall,
    episodic: episodicGraph,
    ask: (instructions, text, signal) =>
      thinker.effectiveLocality?.().leavesMachine
        ? Promise.resolve(null)
        : thinker.sideQuestion(instructions, text, signal),
    journalFile: journalFile(dataPath),
    encryptedStore,
    keepsTalk: () => config.value.keepConversations,
    quietMs: quietTimeFor(config.value.idleUnloadMinutes * 60_000),
    userAddress: () => config.value.character.userAddress,
    onLearned: ctx.onLearned,
  });
  await learner.load();

  const archive = new ConversationArchive(
    archiveFile(dataPath),
    recall.embedder,
    undefined,
    store,
    { encryptedStore },
  );
  try {
    await archive.load();
  } catch (error) {
    ctx.onArchiveLoadError();
    throw error;
  }

  const memoryDreamer = new MemoryDreamer({
    memory,
    db: store,
    episodic: episodicGraph,
    recall,
    archive,
    sleepTimeDistiller: evolutionSdft.createLocalSleepTimeDistiller(),
    openLoops: () => openLoops,
    memoryOs: () => syncConnectors.getMemoryOsIfUnlocked(),
    dreaming3: () => v5Handlers.dreaming3Pcc.getDreaming3Manager(),
    immutableEvaluatorGate: () => v5Handlers.dreaming3Pcc.getImmutableEvaluatorGate(),
  });

  const actions = new ActionLog(actionsFile(dataPath), undefined, store);
  await actions.load();

  return {
    routines,
    companionState,
    openLoops,
    dailyRituals,
    stories,
    semanticCache,
    embedder,
    recall,
    learner,
    archive,
    memoryDreamer,
    actions,
  };
}

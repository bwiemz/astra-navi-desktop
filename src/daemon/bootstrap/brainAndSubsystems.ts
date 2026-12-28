import { existsSync } from "node:fs";
import { join } from "node:path";
import { Brain } from "../../core/brain.ts";
import type { SessionContinuityManager } from "../../core/continuity.ts";
import { registerSafetySubsystem, type SafetySubsystemHandle } from "../../core/costAudit.ts";
import {
  createStationCameraTransport,
  registerContinuityAndUxSubsystem,
} from "../../core/crossDevice.ts";
import type { EncryptedStore } from "../../core/encryptedStore.ts";
import type { EnvironmentFacts } from "../../core/environment.ts";
import type { ExclusionPolicy } from "../../core/exclusionPolicy.ts";
import { GuidedCoach } from "../../core/guidedCoach.ts";
import { HybridPipeline } from "../../core/hybridPipeline.ts";
import {
  registerEcosystemSubsystem,
  type EcosystemSubsystemHandle,
} from "../../core/localApiServer.ts";
import type { MemoryStore } from "../../core/memory.ts";
import { registerMemorySubsystem } from "../../core/memoryExport.ts";
import type { ModelCallGate } from "../../core/modelCallGate.ts";
import { createDefaultOnnxSpanVerifier } from "../../core/onnxSpanVerifier.ts";
import { deckLogFile, historyFile } from "../../core/paths.ts";
import type { ProviderAdapter } from "../../core/providers/index.ts";
import { notePlainCopyLeft, plainFileIsHers } from "../../core/sealedSince.ts";
import { SemanticResolver, type McpSemanticBridge } from "../../core/semanticBridge.ts";
import { SpatialContextBinder } from "../../core/spatialBinding.ts";
import type { TurnTrace } from "../../core/trace.ts";
import type { TraceFile } from "../../core/traceFile.ts";
import type { TrainingSink } from "../../core/trainingExport.ts";
import type { TransientDirs } from "../../core/transientDirs.ts";
import type { VaultRagIndex } from "../../core/vaultRag.ts";
import { registerWorkspaceWorkflowSubsystem } from "../../core/workflowRunner.ts";
import type { BrainEvent } from "../../shared/ipc.ts";
import type { AgencyMissionController } from "../handlers/agencyMissionHandlers.ts";
import type { PluginLifecycleController } from "../handlers/pluginLifecycleHandlers.ts";
import type { VoiceAudioController } from "../handlers/voiceAudioHandlers.ts";
import type { WatchSupervisorHandlers } from "../handlers/watchSupervisorHandlers.ts";
import type { AstraDaemon } from "../runtime.ts";
import type {
  AstraDaemonOptions,
  DaemonSubsystemContext,
  DaemonUiBridge,
  SubsystemLifecycleHooks,
} from "../runtimeTypes.ts";
import { registerSelfRepairSubsystem } from "../selfRepairSubsystem.ts";
import type { TheseTwoWiring } from "../theseTwoWiring.ts";
import { daemonWorkPresence } from "../workPresence.ts";

export interface RegisteredSubsystemEntry {
  name: string;
  hooks: SubsystemLifecycleHooks;
  started: boolean;
  lastError?: string;
}

export interface CreateDaemonBrainContext {
  daemon: AstraDaemon;
  dataPath: string;
  appName: string;
  scratch: string;
  transient: TransientDirs;
  localPrincipal: string;
  hasPhoneLink: boolean;
  options: AstraDaemonOptions;
  uiBridge: DaemonUiBridge;
  environment: EnvironmentFacts;
  memory: MemoryStore;
  encryptedStore: EncryptedStore;
  exclusionPolicy: ExclusionPolicy;
  mcpSemanticBridge: McpSemanticBridge | null;
  agencyMission: AgencyMissionController;
  pluginLifecycle: PluginLifecycleController;
  watchSupervisor: WatchSupervisorHandlers;
  theseTwo: TheseTwoWiring;
  offMachineConsentedTargets: Set<string>;
  traceFile: TraceFile;
  trainingSink: TrainingSink;
  herPrivateDirs: () => string[];
  emitBrainEvent: (ev: BrainEvent) => void;
  webSearch: NonNullable<ConstructorParameters<typeof Brain>[0]["web"]>["search"];
  webRead: NonNullable<ConstructorParameters<typeof Brain>[0]["web"]>["read"];
}

export function createDaemonBrain(ctx: CreateDaemonBrainContext): Brain {
  const {
    daemon,
    dataPath,
    appName,
    scratch,
    transient,
    localPrincipal,
    hasPhoneLink,
    options,
    uiBridge,
    environment,
    memory,
    encryptedStore,
    exclusionPolicy,
    mcpSemanticBridge,
    agencyMission,
    pluginLifecycle,
    watchSupervisor,
    theseTwo,
    offMachineConsentedTargets,
    traceFile,
    trainingSink,
  } = ctx;

  const config = daemon.getConfigStore();
  const recall = daemon.getRecall();
  const learner = daemon.getLearner();
  const archive = daemon.getArchive();
  const actions = daemon.getActionLog();
  const reach = daemon.getReach();
  const sight = daemon.getSight();
  const semanticBridgeStack = daemon.getSemanticBridgeStack();
  const engine = daemon.getEngine();
  const fleet = daemon.getFleet();
  const mcpHub = daemon.getMcpHub();
  if (
    !recall ||
    !learner ||
    !archive ||
    !actions ||
    !reach ||
    !sight ||
    !semanticBridgeStack ||
    !engine ||
    !fleet ||
    !mcpHub
  ) {
    throw new Error("AstraDaemon core dependencies must be initialized before creating Brain.");
  }
  const reminders = daemon.getReminders();
  const missions = daemon.getMissions();
  const research = daemon.getResearch();
  const connectorManager = daemon.getConnectorManager();
  const skillLoader = daemon.getSkillLoader();
  const episodicGraph = daemon.getEpisodicGraph();
  const companionState = daemon.getCompanionState();
  const openLoops = daemon.getOpenLoops();
  const ideBridgeServer = daemon.getIdeBridgeServer();
  const onnxSpanVerifier = daemon.getOnnxSpanVerifier() ?? createDefaultOnnxSpanVerifier();
  if (onnxSpanVerifier) daemon.setOnnxSpanVerifier(onnxSpanVerifier);
  const whiteBoxProbeMonitor = daemon.getWhiteBoxProbes().getMonitor();

  return new Brain({
    config,
    memory,
    recall,
    ...(onnxSpanVerifier ? { onnxSpanVerifier } : {}),
    whiteBoxProbeMonitor,
    ...(connectorManager ? { connectors: connectorManager } : {}),
    ...(skillLoader ? { skillLoader } : {}),
    learner,
    wordPlaces: daemon.wordPlaces,
    memoryDreamer: () => daemon.getMemoryDreamer(),
    archive,
    ...(episodicGraph ? { episodic: episodicGraph } : {}),
    ...(companionState ? { companionState } : {}),
    ...(openLoops ? { openLoops } : {}),
    weatherAllowedPlaces: () => daemon.getWeatherAllowedPlaces(),
    turnBudgets: options.turnBudgets,
    continueInBackground: agencyMission.continueInBackground,
    actions,
    principal: localPrincipal,
    privateDirs: ctx.herPrivateDirs(),
    pluginRegistry: pluginLifecycle.getPluginRegistry() ?? undefined,
    pluginExecutors: pluginLifecycle.getPluginExecutors(),
    sequenceGuard: daemon.getSequenceGuard(),
    pluginAction: (toolName) => daemon.pluginActionTraitsFor(toolName),
    desktop: {
      sight,
      hands: reach.hands,
      adapter: daemon.getPlatformAdapter() ?? undefined,
      antiCheatGuard: daemon.getAntiCheatGuard() ?? undefined,
      exclusionPolicy,
      ownApps: [appName],
      scriptDir: join(scratch, "scripts"),
      ...(semanticBridgeStack.pipeWire ? { pipeWire: semanticBridgeStack.pipeWire } : {}),
      ...(semanticBridgeStack.editorLsp ? { editorLsp: semanticBridgeStack.editorLsp } : {}),
      ...(semanticBridgeStack.browserDom ? { browserDom: semanticBridgeStack.browserDom } : {}),
      ...(semanticBridgeStack.kwinTopology ? { kwinTopology: semanticBridgeStack.kwinTopology } : {}),
      ...(mcpSemanticBridge ? { mcpBridge: mcpSemanticBridge } : {}),
      ...reach.desktopExtras,
    },
    isPointerTakenOver: () => daemon.isPointerTakenOver(),
    hands: reach.handsServices
      ? {
          ...reach.handsServices,
          ...(mcpSemanticBridge ? { mcpBridge: mcpSemanticBridge } : {}),
        }
      : undefined,
    directHands: {
      ide: {
        ...(ideBridgeServer ? { ideBridge: ideBridgeServer } : {}),
        ...(semanticBridgeStack.editorLsp ? { editorLsp: semanticBridgeStack.editorLsp } : {}),
        workspace: environment.workspace,
        exclusionPolicy,
      },
      browser: {
        ...(semanticBridgeStack.browserDom ? { browserDom: semanticBridgeStack.browserDom } : {}),
        hands: reach.hands,
        adapter: daemon.getPlatformAdapter() ?? undefined,
        antiCheatGuard: daemon.getAntiCheatGuard() ?? undefined,
        exclusionPolicy,
        ownApps: [appName],
        scriptDir: join(scratch, "scripts"),
      },
      lecture: {
        transientDirs: transient,
        baseDir: environment.workspace,
        dataDir: dataPath,
        transcribe: ({ pcm16kMono }) => {
          const liveReach = daemon.getReach();
          if (!liveReach) throw new Error("Local audio transcriber is not initialized.");
          return liveReach.transcribeAudio(pcm16kMono);
        },
      },
    },
    phone: hasPhoneLink,
    cameraTransport: createStationCameraTransport({
      getStation: () => daemon.getReach()?.station ?? null,
      getSight: () => daemon.getSight(),
      getPolicy: () => ({
        workspace: daemon.getEnvironment()?.workspace ?? process.cwd(),
        home: daemon.getEnvironment()?.home,
        handsOff: config.value.handsOff,
        sight: daemon.getSight() ?? undefined,
        sequenceGuard: daemon.getSequenceGuard(),
      }),
      ...(options.phoneRunner ? { phoneRunner: options.phoneRunner } : {}),
    }),
    fleet,
    mcp: mcpHub,
    screen: reach.screen,
    notices: () =>
      options.brainOverrides?.notices
        ? options.brainOverrides.notices()
        : config.value.notices.read
          ? daemon.getNoticeWatch()
          : null,
    environment,
    engine,
    executionEngine: () => daemon.getExecutionEngine().getController(),
    vharnessGate: () => daemon.getVHarness().getTapGate(),
    causalGround: () => daemon.getCausalGround().getLedger(),
    omniShadow: () => daemon.getOmniShadow().getBrainPorts(),
    roomTwin: () => daemon.getRoomTwin().getTwin(),
    historyFile: historyFile(dataPath),
    encryptedStore,
    compiledSkills: daemon.getCompiledSkills() ?? undefined,
    proceduralSkills: daemon.getProceduralSkills() ?? undefined,
    skillDgm: () => daemon.getProjectLoraDgm().getSkillDgmEngine(),
    workflowRecorder: () => daemon.getWorkflowRecorder() ?? undefined,
    workflowRunner: () => daemon.getWorkflowRunner() ?? undefined,
    contextPulse: () => daemon.getContextPulse() ?? undefined,
    marksForTurn: () => theseTwo.marksForTurn(), // 8A: that call only, history keeps a stub
    marksAsHeld: () => theseTwo.marksAsHeld(), // when the re-check is slow (3 s)
    semanticResolver: daemon.getSemanticResolver() ?? undefined,
    canPromptOffMachineConsent: uiBridge.supportsPermissionPrompts === true,
    onOffMachineConsentGranted: (targetKey) => {
      offMachineConsentedTargets.add(targetKey);
    },
    onOffMachineConsentCleared: () => {
      offMachineConsentedTargets.clear();
      daemon.getHandoffContinuity()?.clearThread();
    },
    onRouteChanged: () => uiBridge.onRouteChanged?.(),
    exclusionPolicy,
    dataRoutingPolicy: daemon.getDataRoutingPolicy() ?? undefined,
    offlineCoordinator: daemon.getOfflineCoordinator() ?? undefined,
    onTrace: (trace) => {
      const ttsMs = uiBridge.getTtsMsThisTurn?.() ?? 0;
      const enriched: TurnTrace =
        ttsMs > 0 && trace.ms.tts == null ? { ...trace, ms: { ...trace.ms, tts: ttsMs } } : trace;
      uiBridge.setTraceForTurn?.(enriched);
      daemon.traces.add(enriched);
      if (enriched.away === true && !enriched.withheld) daemon.awayTraces.add(enriched);
      if (config.value.keepTraces) {
        traceFile.append(enriched);
        trainingSink.record(enriched);
      }
      const handoff = daemon.getHandoffContinuity();
      if (handoff) {
        if (!handoff.isSessionBlocked().blocked && !enriched.withheld && !enriched.away) {
          if (enriched.kind === "user" && enriched.said.trim()) {
            handoff.recordThreadTurn({
              role: "user",
              source: "desktop",
              from: config.value.character.userAddress.trim() || "Captain",
              text: enriched.said,
              at: enriched.at,
            });
          }
          if (enriched.reply.trim()) {
            handoff.recordThreadTurn({
              role: "assistant",
              source: "desktop",
              from: config.value.character.displayName.trim() || "Astra",
              text: enriched.reply,
              at: enriched.at,
            });
          }
        }
      }
    },
    emit: ctx.emitBrainEvent,
    presence: daemonWorkPresence(uiBridge, () => daemon.getIpcServer(), config),
    lessons: {
      practice: () => daemon.getPracticeRuns(),
      lessons: () => daemon.getLessons(),
    },
    ship:
      reminders && missions && research
        ? {
            reminders,
            missions,
            board: daemon.getMissionBoard() ?? undefined,
            deckLogFile: deckLogFile(environment.workspace),
            research,
            timers: daemon.getFastVoiceTimers() ?? undefined,
            selfCheck: () =>
              uiBridge.onRunSelfCheck
                ? uiBridge.onRunSelfCheck()
                : Promise.resolve({ lines: [], storage: [], freeBytes: null }),
            orders: daemon.getStandingOrders() ?? undefined,
            games: daemon.getGameWatch() ?? undefined,
            buildWatch: watchSupervisor.services(),
            agenda: options.brainOverrides?.shipAgenda
              ? options.brainOverrides.shipAgenda().agenda
              : (daemon.getAgenda() ?? undefined),
          }
        : undefined,
    web: {
      search: ctx.webSearch,
      read: ctx.webRead,
    },
  });
}

export interface BootHybridAndSubsystemsContext {
  daemon: AstraDaemon;
  dataPath: string;
  options: AstraDaemonOptions;
  uiBridge: DaemonUiBridge;
  environment: EnvironmentFacts;
  encryptedStore: EncryptedStore;
  exclusionPolicy: ExclusionPolicy;
  modelCallGate: ModelCallGate;
  pluginLifecycle: PluginLifecycleController;
  voiceAudio: VoiceAudioController;
  subsystems: Map<string, RegisteredSubsystemEntry>;
  continuity: SessionContinuityManager | null;
  syncVaultRagFromConfig: () => VaultRagIndex | undefined;
  hybridCloudTarget: (taskId: string) => { adapter: ProviderAdapter; modelId: string } | undefined;
  emitBrainEvent: (ev: BrainEvent) => void;
  buildSubsystemContext: () => DaemonSubsystemContext;
  setHybridPipeline: (pipeline: HybridPipeline | null) => void;
  setSafetyHandle: (handle: SafetySubsystemHandle) => void;
  setEcosystemHandle: (handle: EcosystemSubsystemHandle) => void;
  setSpatialBinder: (binder: SpatialContextBinder) => void;
  setGuidedCoach: (coach: GuidedCoach) => void;
}

export async function bootHybridAndSubsystems(
  ctx: BootHybridAndSubsystemsContext,
): Promise<void> {
  const {
    daemon,
    dataPath,
    options,
    uiBridge,
    environment,
    encryptedStore,
    exclusionPolicy,
    modelCallGate,
    pluginLifecycle,
    voiceAudio,
    subsystems,
  } = ctx;
  const config = daemon.getConfigStore();

  const initialVaultRag = ctx.syncVaultRagFromConfig();
  // A peer only listed in the Workbench, never paired, is no reason to make an identity: with
  // none there is no pin, and nothing to sync with it.
  // An older version's plain identity counts only when it is hers (`sealedSince.ts`); any
  // other is named, and left where it is.
  const plainSyncIdentity = join(dataPath, "sync-identity.json");
  const plainSyncIdentityIsHers = plainFileIsHers(encryptedStore, plainSyncIdentity);
  if (!plainSyncIdentityIsHers && existsSync(plainSyncIdentity)) {
    notePlainCopyLeft(encryptedStore, plainSyncIdentity);
  }
  const shouldAutoInitSync =
    config.value.listeners.sync.enabled ||
    existsSync(join(dataPath, "sync-identity.enc")) ||
    plainSyncIdentityIsHers;
  if (shouldAutoInitSync) {
    daemon.ensureSyncSubsystem();
  }

  const localAdapter = daemon.getModelRouter()?.getProvider("local-llama");
  const dataRoutingPolicy = daemon.getDataRoutingPolicy();
  const offlineCoordinator = daemon.getOfflineCoordinator();
  const recallForHybrid = daemon.getRecall();
  if (localAdapter && dataRoutingPolicy && offlineCoordinator && recallForHybrid) {
    ctx.setHybridPipeline(
      new HybridPipeline({
        localAdapter,
        resolveCloudTarget: ctx.hybridCloudTarget,
        dataRoutingPolicy,
        exclusionPolicy,
        offlineCoordinator,
        ...(initialVaultRag
          ? {
              vaultRag: initialVaultRag,
              vaultRoots: config.value.wave2.vaultRoots,
            }
          : {}),
        recall: recallForHybrid,
        readLocalScreen: async () => {
          const sight = daemon.getSight();
          if (!config.value.sight.withoutAsking || !sight) return null;
          const text = await sight.readFrontWindow();
          return text ? { text } : null;
        },
        home: environment.home,
        userName: environment.userName,
      }),
    );
  }

  await uiBridge.onReady?.();

  // Auto-wire M2–M6 subsystems unless explicitly registered by a caller/test beforehand.
  const connectorManager = daemon.getConnectorManager();
  if (!subsystems.has("memory")) {
    registerMemorySubsystem(daemon, {
      exclusionPolicy,
      encryptedStore: daemon.getEncryptedStore() ?? undefined,
      ...(connectorManager ? { connectorManager } : {}),
      // No fixed Vault index: memory.search then uses Recall's, which follows the approved
      // folders as they change. A fixed one kept searching folders revoked since boot.
      syncBridge: () => daemon.ensureSyncSubsystem().bridge,
    });
  }
  if (!subsystems.has("safety")) {
    ctx.setSafetyHandle(registerSafetySubsystem(daemon));
  }
  if (!subsystems.has("workspace-workflow")) {
    registerWorkspaceWorkflowSubsystem(daemon, {
      modelCallGate,
      isSessionLocalOnly: () => daemon.getEngine()?.isSessionLocalOnly() === true,
    });
  }
  if (!subsystems.has("continuity-ux")) {
    const spatialBinder = new SpatialContextBinder({
      adapter: daemon.getPlatformAdapter() ?? undefined,
      exclusionPolicy: () => daemon.getMemoryStore()?.getExclusionPolicy() ?? null,
    });
    ctx.setSpatialBinder(spatialBinder);
    const guidedCoach = new GuidedCoach({
      spatialBinder,
      bindingRegistry: daemon.getSharedAttention()?.getUnifiedBindingRegistry(),
      antiCheatGuard: daemon.getAntiCheatGuard() ?? undefined,
      exclusionPolicy: () => daemon.getMemoryStore()?.getExclusionPolicy() ?? null,
      platformAdapter: daemon.getPlatformAdapter() ?? undefined,
      semanticResolver: new SemanticResolver(),
      isHandsOff: () => config.value.handsOff,
      onHighlight: (payload) => {
        uiBridge.onCoachStep?.(payload);
        daemon.getIpcServer()?.broadcastEvent("coach:step", payload);
      },
    });
    ctx.setGuidedCoach(guidedCoach);
    const continuityOsBus = daemon.getOsEventBus();
    const handoffContinuity = daemon.getHandoffContinuity();
    const attentionArbiter = daemon.getAttentionArbiter();
    registerContinuityAndUxSubsystem(daemon, {
      coach: guidedCoach,
      spatialBinder,
      ...(ctx.continuity ? { continuity: ctx.continuity } : {}),
      ...(handoffContinuity ? { handoffContinuity } : {}),
      ...(attentionArbiter ? { attentionArbiter } : {}),
      ...(continuityOsBus
        ? {
            getSignals: async () => {
              await continuityOsBus.pollOnce();
              return continuityOsBus.toAttentionSignals();
            },
          }
        : {}),
      ...(options.phoneRunner ? { phoneRunner: options.phoneRunner } : {}),
    });
  }
  if (!subsystems.has("ecosystem")) {
    ctx.setEcosystemHandle(
      registerEcosystemSubsystem(daemon, {
        pluginSandbox: pluginLifecycle.getPluginSandbox() ?? undefined,
      }),
    );
  }
  const selfRepair = options.selfRepair;
  if (selfRepair && selfRepair.enabled !== false && !subsystems.has("self-repair")) {
    const caution = (message: string): void => ctx.emitBrainEvent({ type: "caution", message });
    registerSelfRepairSubsystem(daemon, { ...selfRepair, voiceAudio, caution });
  }

  // From here her voice may be asked for (a listener started below can ask at once).
  voiceAudio.open();

  // Start registered subsystems in order with error isolation.
  const subCtx = ctx.buildSubsystemContext();
  for (const sub of subsystems.values()) {
    if (!sub.hooks.start) {
      sub.started = true;
      continue;
    }
    try {
      await sub.hooks.start(subCtx);
      sub.started = true;
    } catch (error) {
      sub.lastError = error instanceof Error ? error.message : String(error);
      uiBridge.onError?.(`subsystem:${sub.name}`, error);
    }
  }
}

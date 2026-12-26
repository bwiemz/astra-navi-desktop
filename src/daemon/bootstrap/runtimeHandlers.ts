import { homedir } from "node:os";
import type { AccessibilitySwitch } from "../../core/accessibilitySwitch.ts";
import type { ConfigStore } from "../../core/config.ts";
import type { LocalEmbedder } from "../../core/embedder.ts";
import type { EncryptedStore } from "../../core/encryptedStore.ts";
import { isGameOnOrStarting } from "../../core/gameWatch.ts";
import type { IdeBridgeRedactionConfig } from "../../core/ideBridge.ts";
import type { ImportedSkillRecord } from "../../core/importedSkillRecord.ts";
import type { McpServerConfig } from "../../core/mcpClient.ts";
import type { PolicyContext } from "../../core/permissions.ts";
import type { ToolSequenceGuard } from "../../core/riskRules.ts";
import type { RoutineWatch } from "../../core/routines.ts";
import type { LeftBehind, TransientDirs } from "../../core/transientDirs.ts";
import type { UnrealBuildWatcher } from "../../core/unrealBuildWatch.ts";
import type { VaultRagIndex } from "../../core/vaultRag.ts";
import type { BrainEvent } from "../../shared/ipc.ts";
import {
  createAgencyMissionHandlers,
  type AgencyMissionController,
} from "../handlers/agencyMissionHandlers.ts";
import {
  createAmbientContinuityController,
  type AmbientContinuityController,
} from "../handlers/ambientContinuityHandlers.ts";
import { createBrainWarmUp, type BrainWarmUp } from "../handlers/brainWarmUp.ts";
import {
  createBuildWatchHandlers,
  type BuildWatchHandlers,
} from "../handlers/buildWatchHandlers.ts";
import {
  createChatHoldHandlers,
  type ChatHoldController,
} from "../handlers/chatHoldHandlers.ts";
import {
  createCloudCascadeHandlers,
  type CloudCascadeController,
} from "../handlers/cloudCascadeHandlers.ts";
import {
  createCompanionHandlers,
  type CompanionController,
} from "../handlers/companionHandlers.ts";
import {
  createConfigRecoveryHandlers,
  type ConfigRecoveryController,
} from "../handlers/configRecoveryHandlers.ts";
import {
  createEvolutionSdftController,
  type EvolutionSdftController,
} from "../handlers/evolutionSdftHandlers.ts";
import {
  createPluginLifecycleHandlers,
  type PluginLifecycleController,
} from "../handlers/pluginLifecycleHandlers.ts";
import {
  createSyncConnectorsHandlers,
  type SyncConnectorsController,
} from "../handlers/syncConnectorsHandlers.ts";
import {
  createV5RuntimeHandlers,
  type V5RuntimeHandlers,
} from "../handlers/v5RuntimeWiring.ts";
import {
  createVoiceAudioHandlers,
  type VoiceAudioController,
} from "../handlers/voiceAudioHandlers.ts";
import {
  createWatchSupervisorHandlers,
  type WatchSupervisorHandlers,
} from "../handlers/watchSupervisorHandlers.ts";
import type { AstraDaemon } from "../runtime.ts";
import type { AstraDaemonOptions, DaemonUiBridge } from "../runtimeTypes.ts";
import { TheseTwoWiring } from "../theseTwoWiring.ts";

export interface DaemonRuntimeHandlers {
  pluginLifecycle: PluginLifecycleController;
  agencyMission: AgencyMissionController;
  cloudCascade: CloudCascadeController;
  syncConnectors: SyncConnectorsController;
  companion: CompanionController;
  chatHold: ChatHoldController;
  brainWarmUp: BrainWarmUp;
  watchSupervisor: WatchSupervisorHandlers;
  voiceAudio: VoiceAudioController;
  v5Handlers: V5RuntimeHandlers;
  configRecovery: ConfigRecoveryController;
  ambientContinuity: AmbientContinuityController;
  buildWatch: BuildWatchHandlers;
  theseTwo: TheseTwoWiring;
  evolutionSdft: EvolutionSdftController;
}

export interface CreateDaemonRuntimeHandlersContext {
  daemon: AstraDaemon;
  options: AstraDaemonOptions;
  config: ConfigStore;
  uiBridge: DaemonUiBridge;
  dataPath: string;
  workspacePath: string;
  sequenceGuard: ToolSequenceGuard;
  syncingRecoveryIds: Set<string>;
  offMachineConsentedTargets: Set<string>;
  unrealBuildWatchers: Map<string, UnrealBuildWatcher>;
  getPluginPolicyContext: () => PolicyContext;
  getEmbedder: () => LocalEmbedder | null;
  getTransientDirs: () => TransientDirs | null;
  herPrivateDirs: () => string[];
  deferRemoteMcpWhileOffline: () => Promise<void>;
  activeMcpServers: () => McpServerConfig[];
  syncWithPairedPeers: () => Promise<{ syncedPeers: number }>;
  syncVaultRagFromConfig: () => VaultRagIndex | undefined;
  syncDreamingTimer: () => void;
  syncOfflineTimer: () => void;
  showNotice: (text: string) => void;
  getImportedSkillRecord: () => ImportedSkillRecord | null;
  getRoutines: () => RoutineWatch | null;
  getStopSignal: () => AbortSignal;
  getLastTurnEndedAtMs: () => number;
  isScreenLocked: () => boolean;
  getIdeBridgeRedaction: () => IdeBridgeRedactionConfig | null;
  isLockedErrorPresent: () => boolean;
  setLegacyLeftBehind: (left: readonly LeftBehind[]) => void;
  emitBrainEvent: (event: BrainEvent) => void;
  getAccessibilitySwitch: () => AccessibilitySwitch | null;
  onUnlockedStore?: (store: EncryptedStore) => Promise<void>;
}

export function createDaemonRuntimeHandlers(
  ctx: CreateDaemonRuntimeHandlersContext,
): DaemonRuntimeHandlers {
  const { daemon, options, config, uiBridge, dataPath, workspacePath, sequenceGuard } = ctx;

  const pluginLifecycle = createPluginLifecycleHandlers({
    config,
    getWorkspaceDir: () => daemon.getWorkspaceDir(),
    getHomeDir: () => daemon.getEnvironment()?.home ?? homedir(),
    getPluginsDir: () => daemon.getPluginsDir(),
    getPluginSandboxOptions: () => options.pluginSandboxOptions,
    getPluginPolicyContext: ctx.getPluginPolicyContext,
    getCostAudit: () => daemon.getSafetyHandle()?.costAudit ?? undefined,
    getExclusionPolicy: () => daemon.getMemoryStore()?.getExclusionPolicy() ?? undefined,
    getResourceGovernor: () => daemon.getResourceGovernor(),
    getEmbedder: ctx.getEmbedder,
    getEncryptedStore: () => daemon.getEncryptedStore(),
    getCommunityKeyStore: () => daemon.getCommunityKeyStore(),
    getMcpHub: () => daemon.getMcpHub(),
    getOfflineCoordinator: () => daemon.getOfflineCoordinator(),
    getTransientDirs: ctx.getTransientDirs,
    getDynamicLoopbackPorts: () => {
      const ports: number[] = [];
      const managedLlamaPort = cloudCascade.getManagedLlamaServer()?.status().port;
      if (typeof managedLlamaPort === "number" && managedLlamaPort > 0) {
        ports.push(managedLlamaPort);
      }
      const valveGsiPort = daemon.getTacticalOfficer()?.getStatus().sources.valveGsi.port;
      if (typeof valveGsiPort === "number" && valveGsiPort > 0) {
        ports.push(valveGsiPort);
      }
      return ports;
    },
    sequenceGuard,
  });

  const agencyMission = createAgencyMissionHandlers({
    config,
    getWorkspaceDir: () => daemon.getEnvironment()?.workspace ?? workspacePath,
    getHomeDir: () => daemon.getEnvironment()?.home ?? homedir(),
    getPrivateDirs: ctx.herPrivateDirs,
    getBrain: () => daemon.getBrain(),
    getEngine: () => daemon.getEngine(),
    getModelRouter: () => daemon.getModelRouter(),
    getOfflineCoordinator: () => daemon.getOfflineCoordinator(),
    getGameWatch: () => daemon.getGameWatch(),
    getAntiCheatGuard: () => daemon.getAntiCheatGuard(),
    getMcpHub: () => daemon.getMcpHub(),
    getCompiledSkills: () => daemon.getCompiledSkills(),
    getSkillEvolutionController: () => evolutionSdft.getSkillEvolutionController(),
    getSkillDistiller: () => evolutionSdft.getSkillDistiller(),
    getBackgroundBrowserHands: () => daemon.getBackgroundBrowserHands(),
    getSemanticBridgeStack: () => daemon.getSemanticBridgeStack(),
    getIdeBridgeServer: () => daemon.getIdeBridgeServer(),
    getReach: () => daemon.getReach(),
    isPointerTakenOver: () => daemon.isPointerTakenOver(),
    getBoard: () => daemon.getMissionBoard(),
    getMissions: () => daemon.getMissions(),
    getApprovalDesk: () => daemon.getApprovalDesk(),
    getMissionInbox: () => daemon.getMissionInbox(),
    getAgentQueue: () => daemon.getAgentQueue(),
    getGuidedCoach: () => daemon.getGuidedCoach(),
    getTacticalOfficer: () => daemon.getTacticalOfficer(),
    getTacticalOfficerStatus: () => daemon.getTacticalOfficerStatus(),
    syncTacticalOfficerFromConfig: () => daemon.syncTacticalOfficerFromConfig(),
    getWindowsAgentPlatform: () => daemon.getWindowsAgentPlatform(),
    getWindowsAgentPlatformStatus: () => daemon.getWindowsAgentPlatformStatus(),
    syncWindowsAgentPlatformFromConfig: () => daemon.syncWindowsAgentPlatformFromConfig(),
    getIpcServer: () => daemon.getIpcServer(),
    onAskUserStep: uiBridge.onAskUserStep,
    deferRemoteMcpWhileOffline: ctx.deferRemoteMcpWhileOffline,
    sendChat: (input) => daemon.sendChat(input),
    sequenceGuard,
    syncingRecoveryIds: ctx.syncingRecoveryIds,
  });

  const cloudCascade = createCloudCascadeHandlers({
    config,
    dataPath,
    fetchImpl: options.fetchImpl,
    offlineProbe: options.offlineProbe,
    networkInterfaces: options.networkInterfaces,
    getEngine: () => daemon.getEngine(),
    getEncryptedStore: () => daemon.getEncryptedStore(),
    getBrain: () => daemon.getBrain(),
    getModelRouter: () => daemon.getModelRouter(),
    getDataRoutingPolicy: () => daemon.getDataRoutingPolicy(),
    getOfflineCoordinator: () => daemon.getOfflineCoordinator(),
    getHybridPipeline: () => daemon.getHybridPipeline(),
    getCloudProfileCard: () => daemon.getCloudProfileCard(),
    getCustomBrainManager: () => daemon.getCustomBrainManager(),
    getResourceGovernor: () => daemon.getResourceGovernor(),
    waitForHardwareProfile: () => daemon.waitForHardwareProfile(),
    getGameWatch: () => daemon.getGameWatch(),
    getRecall: () => daemon.getRecall(),
    getMcpHub: () => daemon.getMcpHub(),
    getCostAudit: () =>
      daemon.getSafetyHandle()?.costAudit ?? daemon.getBrain()?.getSafetyServices().costAudit ?? null,
    getIpcServer: () => daemon.getIpcServer(),
    getProjectLoraAdapters: () => v5Handlers.projectLoraDgm.getAdapterManager(),
    activeMcpServers: ctx.activeMcpServers,
    syncWithPairedPeers: ctx.syncWithPairedPeers,
    syncVaultRagFromConfig: ctx.syncVaultRagFromConfig,
    syncDreamingTimer: ctx.syncDreamingTimer,
    syncOfflineTimer: ctx.syncOfflineTimer,
    showNotice: ctx.showNotice,
    onRouteChanged: () => uiBridge.onRouteChanged?.(),
    onError: (source, error) => uiBridge.onError?.(source, error),
    offMachineConsentedTargets: ctx.offMachineConsentedTargets,
  });

  const syncConnectors = createSyncConnectorsHandlers({
    config,
    dataPath,
    getWorkspaceDir: () => daemon.getWorkspaceDir(),
    getStore: () => daemon.getStore(),
    getMemoryStore: () => daemon.getMemoryStore(),
    getEncryptedStore: () => daemon.getEncryptedStore(),
    getEpisodicGraph: () => daemon.getEpisodicGraph(),
    getCompanionState: () => daemon.getCompanionState(),
    getLearner: () => daemon.getLearner(),
    wordPlaces: daemon.wordPlaces,
    getIpcServer: () => daemon.getIpcServer(),
    getBrain: () => daemon.getBrain(),
    getArchive: () => daemon.getArchive(),
    getEngine: () => daemon.getEngine(),
    getRecall: () => daemon.getRecall(),
    getGameWatch: () => daemon.getGameWatch(),
    getPlatformAdapter: () => daemon.getPlatformAdapter(),
    getConnectorManager: () => daemon.getConnectorManager(),
    getScreenTimeline: () => daemon.getScreenTimeline(),
    getMemoryDreamer: () => daemon.getMemoryDreamer(),
    getOpenLoops: () => daemon.getOpenLoops(),
    getInterruptionTelemetry: () => daemon.getInterruptionTelemetry(),
    getHostRamKvTier: () => cloudCascade.getManagedLlamaServer()?.getHostRamKvTierManager() ?? null,
    getDreaming3Compartments: () => v5Handlers.dreaming3Pcc.getDreaming3Manager(),
    getProjectKnowledgeGraph: () => v5Handlers.projectGraph.getStoreIfUnlocked(),
    getProjectLoraAdapters: () => v5Handlers.projectLoraDgm.getAdapterManager(),
    getSpatialObjectMemory: () => v5Handlers.spatialMemory.getStoreIfUnlocked(),
    getCausalGround: () => v5Handlers.causalGround.getLedger(),
    getFastWeightShadow: () => v5Handlers.omniShadow.getFastWeightShadow(),
    getRoomDigitalTwin: () => v5Handlers.roomTwin.getTwin(),
    getLessons: () => daemon.getLessons(),
    getSkillLoader: () => daemon.getSkillLoader(),
    getImportedSkillRecord: ctx.getImportedSkillRecord,
    getListenersStatus: () => daemon.getListenersStatus(),
    getStopSignal: ctx.getStopSignal,
    getLastTurnEndedAtMs: ctx.getLastTurnEndedAtMs,
    syncDreamingTimer: ctx.syncDreamingTimer,
    isHandsOff: () => config.value.handsOff === true,
    isVaultLocked: () => daemon.isLocked(),
    dreamingProbe: options.dreamingProbe,
    onError: (source, error) => uiBridge.onError?.(source, error),
  });

  const companion = createCompanionHandlers({
    config,
    dataPath,
    getWorkspaceDir: () => daemon.getWorkspaceDir(),
    characterState: daemon.getCharacterStateMachine(),
    unrealBuildWatchers: ctx.unrealBuildWatchers,
    offMachineConsentedTargets: ctx.offMachineConsentedTargets,
    getBrain: () => daemon.getBrain(),
    getEngine: () => daemon.getEngine(),
    getArchive: () => daemon.getArchive(),
    getHandoffContinuity: () => daemon.getHandoffContinuity(),
    getSpatialBinder: () => daemon.getSpatialBinder(),
    getMissionInbox: () => daemon.getMissionInbox(),
    getSharedAttention: () => daemon.getSharedAttention(),
    getProactiveTuning: () => daemon.getProactiveTuning(),
    getRoutines: ctx.getRoutines,
    getInitiative: () => daemon.getInitiative(),
    getAgenda: () => daemon.getAgenda(),
    getReminders: () => daemon.getReminders(),
    getMissions: () => daemon.getMissions(),
    getResearch: () => daemon.getResearch(),
    getBoard: () => daemon.getMissionBoard(),
    getAgentQueue: () => daemon.getAgentQueue(),
    getReach: () => daemon.getReach(),
    getRealtimeReflex: () => getRealtimeReflexController(),
    getSafeModeBoot: () => daemon.getSafeModeStatus(),
    getEffectiveInferenceLocality: () => daemon.getEffectiveInferenceLocality(),
    getEpisodicGraph: () => daemon.getEpisodicGraph(),
    getOpenLoops: () => daemon.getOpenLoops(),
    getDailyRituals: () => daemon.getDailyRituals(),
    getLessons: () => daemon.getLessons(),
    getPracticeRuns: () => daemon.getPracticeRuns(),
    getStories: () => daemon.getStories(),
    getIpcServer: () => daemon.getIpcServer(),
    forgetPastExchanges: () => daemon.forgetPastExchanges(),
    briefingDayEnd: options.briefingDayEnd,
    formatAgendaBriefing: options.formatAgendaBriefing,
  });

  const chatHold = createChatHoldHandlers({
    getBrain: () => daemon.getBrain(),
    getSpatialBinder: () => daemon.getSpatialBinder(),
    sendChat: (input, onEvent) => daemon.sendChat(input, onEvent),
    handleFastVoiceUtterance: (text, opts) => daemon.handleFastVoiceUtterance(text, opts),
    clearFastFollowUps: () => daemon.getFastFollowUps()?.clear(),
  });

  const brainWarmUp = createBrainWarmUp({
    getEngine: () => daemon.getEngine(),
    getServer: () => cloudCascade.getManagedLlamaServer(),
    isTurnActive: () => daemon.getBrain()?.isTurnActive() !== false,
    isBlocked: () => config.value.handsOff || daemon.isLocked() || ctx.isScreenLocked(),
    isGameRunning: () => isGameOnOrStarting(daemon.getGameWatch()),
    showNotice: ctx.showNotice,
  });

  const watchSupervisor = createWatchSupervisorHandlers({
    dataPath,
    getEncryptedStore: () => daemon.getEncryptedStore(),
    getInitiative: () => daemon.getInitiative(),
    getMissionInbox: () => daemon.getMissionInbox(),
    getReach: () => daemon.getReach(),
    getWorkspace: () => daemon.getWorkspaceDir(),
    getIdeBridgeServer: () => daemon.getIdeBridgeServer(),
    showNotice: ctx.showNotice,
    getStories: () => daemon.getStories(),
    overrides: options.buildWatchOverrides,
  });

  let getReflexShmemControlPlane: () => ReturnType<V5RuntimeHandlers["realtimeReflex"]["getShmemControlPlane"]> | null =
    () => null;
  let getRealtimeReflexController: () => V5RuntimeHandlers["realtimeReflex"] | null = () => null;

  const voiceAudio = createVoiceAudioHandlers({
    config,
    dataPath,
    workspacePath,
    getPrivateDirs: ctx.herPrivateDirs,
    mayDownloadHelper: cloudCascade.mayDownloadHelper,
    voiceOverrides: options.voiceOverrides,
    hearingOverrides: options.hearingOverrides,
    getBrain: () => daemon.getBrain(),
    getFastVoiceTimers: () => daemon.getFastVoiceTimers(),
    getFastFollowUps: () => daemon.getFastFollowUps(),
    getMissionInbox: () => daemon.getMissionInbox(),
    getGameWatch: () => daemon.getGameWatch(),
    getBuildWatch: () => watchSupervisor.supervisor(),
    getStandingOrders: () => daemon.getStandingOrders(),
    getResourceGovernor: () => daemon.getResourceGovernor(),
    getShmemControlPlane: () => getReflexShmemControlPlane(),
    getIpcServer: () => daemon.getIpcServer(),
    setHandsOff: (off) => daemon.setHandsOff(off),
    isScreenLocked: () => daemon.isLocked() || ctx.isScreenLocked(),
    onVoiceStopSpeaking: (opts) => uiBridge.onVoiceStopSpeaking?.(opts),
    onVoiceMuteChanged: (state) => uiBridge.onVoiceMuteChanged?.(state),
  });

  const v5Handlers = createV5RuntimeHandlers({
    config,
    dataPath,
    getBrain: () => daemon.getBrain(),
    getDryRunner: () =>
      daemon.getSafetyHandle()?.dryRunner ?? daemon.getBrain()?.getSafetyServices().dryRunner ?? null,
    getAttentionArbiter: () => daemon.getAttentionArbiter(),
    getInterruptionTelemetry: () => daemon.getInterruptionTelemetry(),
    getEncryptedStore: () => daemon.getEncryptedStore(),
    getResourceGovernor: () => daemon.getResourceGovernor(),
    getMcpHub: () => daemon.getMcpHub(),
    getSequenceGuard: () => daemon.getSequenceGuard(),
    getExclusionPolicy: () => daemon.getMemoryStore()?.getExclusionPolicy() ?? undefined,
    getGameWatch: () => daemon.getGameWatch(),
    getEngine: () => daemon.getEngine(),
    getManagedLlamaServer: () => cloudCascade.getManagedLlamaServer(),
    getWorkspaceDir: () => daemon.getWorkspaceDir(),
    getMissions: () => daemon.getMissions(),
    isLocked: () => daemon.isLocked() || ctx.isScreenLocked(),
    getMemoryStore: () => daemon.getMemoryStore(),
    getMemoryDreamer: () => daemon.getMemoryDreamer(),
    getHerStore: () => daemon.getStore(),
    getMemoryOs: () => syncConnectors.getMemoryOsIfUnlocked(),
    getErasureReceiptStore: () => syncConnectors.getErasureReceiptStoreIfUnlocked(),
    getLessons: () => daemon.getLessons(),
    getStationContinuityHub: () => daemon.getReach()?.station?.continuityHub ?? null,
    getCompiledSkills: () => daemon.getCompiledSkills(),
    getScreenTimeline: () => daemon.getScreenTimeline(),
    getVisionSidecar: () => options.visionSidecarOverride ?? daemon.getVisionSidecar(),
    getReach: () => daemon.getReach(),
    getPlatformAdapter: () => daemon.getPlatformAdapter(),
    getScratchDir: () => ctx.getTransientDirs()?.scratch ?? null,
    ...(options.activeWindowProbe ? { activeWindowProbe: options.activeWindowProbe } : {}),
    ...(options.visionCaptureProvider
      ? { visionCaptureProvider: options.visionCaptureProvider }
      : {}),
    ...(options.visionCaptureIntervalMs !== undefined
      ? { visionCaptureIntervalMs: options.visionCaptureIntervalMs }
      : {}),
  });
  getReflexShmemControlPlane = () => v5Handlers.realtimeReflex.getShmemControlPlane();
  getRealtimeReflexController = () => v5Handlers.realtimeReflex;

  const configRecovery = createConfigRecoveryHandlers({
    config,
    dataPath,
    cacheDirOverride: options.cacheDirOverride,
    trustedPublicKeysPem: options.pluginSandboxOptions?.trustedPublicKeysPem,
    getWorkspaceDir: () => daemon.getWorkspaceDir(),
    getExportsDir: () => daemon.getExportsDir(),
    getIdeBridgeServer: () => daemon.getIdeBridgeServer(),
    getIdeBridgeRedaction: ctx.getIdeBridgeRedaction,
    getEncryptedStore: () => daemon.getEncryptedStore(),
    getMemoryOs: () => syncConnectors.getMemoryOsIfUnlocked(),
    getErasureReceiptStore: () => syncConnectors.getErasureReceiptStoreIfUnlocked(),
    getReach: () => daemon.getReach(),
    getKeyring: () => options.keyring,
    getSecretBackend: () => options.secretBackend,
    onUnlockedStore: ctx.onUnlockedStore,
    isLockedErrorPresent: ctx.isLockedErrorPresent,
    hasSavedUserData: () => daemon.hasSavedUserData(),
    configView: (opts) => daemon.configView(opts),
    configGet: (p, opts) => daemon.configGet(p, opts),
    configSet: (p, v, opts) => daemon.configSet(p, v, opts),
    rejectedConfig: (opts) => daemon.rejectedConfig(opts),
    syncRoutingAndOfflineFromConfig: () => daemon.syncRoutingAndOfflineFromConfig(),
    syncListenersFromConfig: () => daemon.syncListenersFromConfig(),
    syncConnectorsFromConfig: () => daemon.syncConnectorsFromConfig(),
    syncAmbientFromConfig: () => {
      ambientContinuity.syncFromConfig();
    },
    setHandsOff: (off) => daemon.setHandsOff(off),
    getBrain: () => daemon.getBrain(),
    getIpcServer: () => daemon.getIpcServer(),
    setLegacyLeftBehind: ctx.setLegacyLeftBehind,
  });

  const ambientContinuity = createAmbientContinuityController({
    getConfig: () => config.value,
    getCompanionSenses: () => daemon.getCompanionSenses(),
    getMissionInbox: () => daemon.getMissionInbox(),
    getReach: () => daemon.getReach(),
    getIdeBridgeServer: () => daemon.getIdeBridgeServer(),
    isHandsOff: () => config.value.handsOff === true,
    isLocked: () => daemon.isLocked(),
    onBuildCompanionUpdate: (update) => {
      const status = update.inboxTask.status;
      daemon
        .getCalmProactivityFabric()
        ?.innerThoughts.observeBuildOutcome(
          update.allClearSuppressed
            ? "still_failing"
            : status === "failed"
              ? "failing"
              : status === "completed"
                ? "passing"
                : "running",
        );
    },
    onGameTransitionHook: (active) => {
      buildWatch.onGameTransition(active);
      v5Handlers.roomTwin.onGameTransition(active);
    },
  });

  const buildWatch = createBuildWatchHandlers({
    dataPath,
    config,
    getEncryptedStore: () => daemon.getEncryptedStore(),
    isLocked: () => daemon.isLocked() || ctx.isScreenLocked(),
    isHandsOff: () => config.value.handsOff === true,
    isDoNotDisturb: () => config.value.doNotDisturb === true,
    getMissionInbox: () => daemon.getMissionInbox(),
    getInitiative: () => daemon.getInitiative(),
    getIpcServer: () => daemon.getIpcServer(),
    getSharedAttention: () => daemon.getSharedAttention(),
    getWorkspaceDir: () => daemon.getWorkspaceDir(),
    runCompanionDiagnose: (opts) => companion.diagnoseUnrealRedBuild(opts),
    unrealBuildWatchers: ctx.unrealBuildWatchers,
    getCalmBuildWatcher: () => daemon.getCalmProactivityFabric()?.buildWatcher ?? null,
    getLongBuildTracker: () => ambientContinuity.getLongBuildTracker(),
  });

  const theseTwo = new TheseTwoWiring({
    config,
    emit: ctx.emitBrainEvent,
    onConfigChanged: (path) => daemon.getIpcServer()?.broadcastEvent("config:changed", { path }),
    desktopClipboard: uiBridge.onMarksClipboard, // embedded; attached asks who pressed
    locked: () => ctx.isScreenLocked() || daemon.isLocked(),
    adapter: () => daemon.getPlatformAdapter(),
    accessibilitySwitch: ctx.getAccessibilitySwitch,
    ideBridge: () => daemon.getIdeBridgeServer(),
    exclusionPolicy: () => daemon.getMemoryStore()?.getExclusionPolicy() ?? null,
    approvedRoots: () => daemon.getBuildWatch()?.approvedRoots() ?? [],
  });

  const evolutionSdft = createEvolutionSdftController({
    dataPath,
    appRoot: options.appRoot ?? process.cwd(),
    config,
    getEncryptedStore: () => daemon.getEncryptedStore(),
    getCompiledSkills: () => daemon.getCompiledSkills(),
    getSdftEpochManager: () => cloudCascade.getSdftEpochManager(),
    getEngine: () => daemon.getEngine(),
    getGameWatch: () => daemon.getGameWatch(),
    getOsEventBus: () => daemon.getOsEventBus(),
    getPlatformAdapter: () => daemon.getPlatformAdapter(),
    getResourceGovernor: () => daemon.getResourceGovernor(),
    getTraces: () => daemon.traces,
    getMemoryDreamer: () => daemon.getMemoryDreamer(),
    getCalmFabric: () => daemon.getCalmProactivityFabric(),
    getMemoryStore: () => daemon.getMemoryStore(),
    getScratchDir: () => ctx.getTransientDirs()?.scratch ?? null,
    getSystemPrompt: () => daemon.getBrain()?.instructions() ?? "",
    isLocked: () => daemon.isLocked() || ctx.isScreenLocked(),
    isConversationActive: () => {
      const state = daemon.getCharacterStateMachine().state;
      return (
        state === "thinking" ||
        state === "working" ||
        state === "speaking" ||
        state === "listening"
      );
    },
    probeOvernightWindow: options.sdftOvernightProbe,
    trainerExec: options.sdftTrainerExec,
    candidateEvaluator: options.sdftCandidateEvaluator,
    yieldManagedLlamaServer: async () => {
      await cloudCascade.getManagedLlamaServer()?.stop();
    },
  });

  return {
    pluginLifecycle,
    agencyMission,
    cloudCascade,
    syncConnectors,
    companion,
    chatHold,
    brainWarmUp,
    watchSupervisor,
    voiceAudio,
    v5Handlers,
    configRecovery,
    ambientContinuity,
    buildWatch,
    theseTwo,
    evolutionSdft,
  };
}

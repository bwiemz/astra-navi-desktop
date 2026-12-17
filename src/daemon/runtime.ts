import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { ActionLog } from "../core/actionLog.ts";
import type { AgentQueueManager } from "../core/agentQueue.ts";
import { type PluginToolExecutor } from "../core/agentTools.ts";
import type { Agenda } from "../core/agenda.ts";
import type { AgendaWatch } from "../core/agendaWatch.ts";
import { AntiCheatBoundaryGuard } from "../core/antiCheatGuard.ts";
import {
  type AttentionArbiter,
  deriveAttentionState,
  signalsFromOsContext,
} from "../core/attention.ts";
import type { BuildWatchSupervisor } from "../core/buildWatchSupervisor.ts";
import { ConversationArchive } from "../core/archive.ts";
import type { BackgroundBrowserHands } from "../core/backgroundBrowserHands.ts";
import { Brain, type TurnModelOverride } from "../core/brain.ts";
import { gameOnCard as cardGameOnCard } from "../core/cardWatch.ts";
import { CloudProfileCardStore } from "../core/cloudProfileCard.ts";
import { CommunityPublisherKeyStore, type CommunityPublisherKeyring } from "../core/communityPublisherKeys.ts";
import { ConfigStore, type Config } from "../core/config.ts";
import { CompanionStateStore } from "../core/companionState.ts";
import type { SemanticContextPulse } from "../core/contextPulse.ts";
import { DailyRitualsManager } from "../core/dailyRituals.ts";
import { InterruptionTelemetryStore } from "../core/interruptionTelemetry.ts";
import { CustomBrainModelManager, createConfigStoreCustomBrainAdapter } from "../core/customBrainModel.ts";
import {
  benchmarkFirstLaunchHardware,
  type HardwareProfile,
} from "../core/hardwareTuner.ts";
import {
  createDaemonAuthUnlockController,
  hasSavedUserDataFromSignals,
  shouldPromptRecoveryKey,
} from "../core/keyRecovery.ts";
import { ResourceGovernor } from "../core/resourceGovernor.ts";
import type { ConfigRedactionSource } from "../core/supportBundle.ts";
import { maskConfigSecrets } from "../core/configSecrets.ts";
import {
  CONFIG_SEALED_FILE,
  getAtConfigPath,
  lockedConfigStorage,
  type RejectedConfig,
} from "../core/sealedConfig.ts";
import { SealedConfigFile } from "../core/sealedConfigFile.ts";
import {
  establishSealedSince,
  folderWasSealed,
  leftBehindFor,
  notePlainCopyLeft,
  plainFileIsHers,
} from "../core/sealedSince.ts";
import type { SessionContinuityManager } from "../core/continuity.ts";
import type { HandoffContinuityManager } from "../core/handoffContinuity.ts";
import { registerSafetySubsystem, type SafetySubsystemHandle } from "../core/costAudit.ts";
import {
  createStationCameraTransport,
  registerContinuityAndUxSubsystem,
  type CrossDeviceDispatcher,
} from "../core/crossDevice.ts";
import { DataRoutingPolicy } from "../core/dataRoutingPolicy.ts";
import { LocalEmbedder } from "../core/embedder.ts";
import { type HelperModelKey, type HelperModelStatus, type MayDownloadHelper } from "../core/helperModels.ts";
import {
  dropOldClockTimes,
  EncryptedStore,
  KeyUnavailableError,
  RECOVERY_KEY_PENDING_NOTICE,
} from "../core/encryptedStore.ts";
import { LocalEngine } from "../core/engine.ts";
import { detectEnvironment, type EnvironmentFacts } from "../core/environment.ts";
import { EpisodicGraph } from "../core/episodic.ts";
import { ExclusionPolicy } from "../core/exclusionPolicy.ts";
import type { FastFollowUps } from "../core/fastFollowUps.ts";
import type {
  FastVoiceAudioFrame,
  FastVoiceCommandResult,
  FastVoiceLatencyTelemetry,
  FastVoiceTimerManager,
} from "../core/fastVoiceCommands.ts";
import type { DesktopApp } from "../core/apps.ts";
import { Fleet } from "../core/fleet.ts";
import type { GameWatch } from "../core/gameWatch.ts";
import { GuidedCoach } from "../core/guidedCoach.ts";
import { HybridPipeline } from "../core/hybridPipeline.ts";
import type { IsolatedWorkspaceManager } from "../core/isolatedWorkspace.ts";
import type { Initiative } from "../core/initiative.ts";
import type { TacticalOfficerController } from "../core/tacticalOfficer.ts";
import type { WindowsAgentPlatformController } from "../core/windowsAgentPlatform/index.ts";
import { createOffTacticalOfficerStatus, type TacticalOfficerStatus } from "../shared/tacticalOfficer.ts";
import { createOffWindowsAgentPlatformStatus, type WindowsAgentPlatformStatus } from "../shared/windowsAgentPlatform.ts";
import { Learner, quietTimeFor, type Learned } from "../core/learner.ts";
import { LessonsStore } from "../core/lessons.ts";
import {
  registerEcosystemSubsystem,
  type EcosystemSubsystemHandle,
  type ListenersRuntimeStatus,
} from "../core/localApiServer.ts";
import { McpHub, type McpPendingDriftReview, type McpServerConfig } from "../core/mcpClient.ts";
import { freezeDataDir, ProfileQuiesceError } from "../core/dataDirFreeze.ts";
import { McpLockfileStore, mcpLockfilePath } from "../core/mcpLockfile.ts";
import type { AcousticClassification } from "../core/acousticEvents.ts";
import type { AcousticClassifierStatusView } from "../shared/phase3SettingsIpc.ts";
import type {
  PluginConnectionActionResult,
  PluginConnectionRef,
  PluginConnectionSaveInput,
  PluginConnectionsView,
} from "../shared/pluginConnections.ts";
import { MemoryStore } from "../core/memory.ts";
import type {
  ConnectorKind,
  ConnectorOptInState,
  ConnectorPurgeResult,
  MemoryConnectorManager,
  ScreenTimelineConnector,
} from "../core/memoryConnectors/index.ts";
import { registerMemorySubsystem } from "../core/memoryExport.ts";
import { MemoryDreamer, type DreamingReport } from "../core/memoryDreamer.ts";
import type { ApprovalDesk } from "../core/missionApproval.ts";
import {
  getDefaultMissionInbox,
  setDefaultMissionInbox,
  type MissionInboxSource,
  type MissionInboxStore,
} from "../core/missionInbox.ts";
import type {
  AnsweredFrom,
  DurableMission,
  MissionBoard,
  MissionRecoveryProposalInput,
  MissionStep,
  StepResult,
  StepVerdict,
} from "../core/missionPlan.ts";
import type { MissionControl } from "../core/missions.ts";
import { consentRequiredMessage, createModelCallGate, OffMachineRefusedError, type ModelCallGate } from "../core/modelCallGate.ts";
import { ModelRouter, type TaskRoutingContext } from "../core/modelRouter.ts";
import type { ManagedLlamaServerBackend } from "../core/llamaServerBackend.ts";
import type { NoticeWatch } from "../core/notices.ts";
import { hasRoutableNetworkInterface, OfflineCoordinator, type DeferredOutboxJob, type OfflineState } from "../core/offlineCoordinator.ts";
import { offMachineConsentKey, type EffectiveInferenceLocality } from "../core/openaiBackend.ts";
import type { PolicyContext } from "../core/permissions.ts";
import type { PeerStateSyncEngine } from "../core/peerSync.ts";
import type { IdeBridgeRedactionConfig, IdeBridgeServer } from "../core/ideBridge.ts";
import { OpenLoopTracker } from "../core/openLoops.ts";
import { OsContextEventBus } from "../core/osEventBus.ts";
import type { PracticeRuns } from "../core/practiceRun.ts";
import type { PluginSandbox } from "../core/pluginSandbox.ts";
import type { PluginRegistry } from "../core/pluginSdk.ts";
import type { PluginSandboxPlatformSummary } from "../shared/wasmPluginSandbox.ts";
import { killActiveWorkflows } from "../core/wasmWorkflowRunner.ts";
import { ToolSequenceGuard, type PluginActionTraits } from "../core/riskRules.ts";
import {
  actionsFile,
  archiveFile,
  configFile,
  dataDir,
  deckLogFile,
  distilledSftFile,
  exportsDir,
  fleetDir,
  herPrivateDirs,
  historyFile,
  journalFile,
  memoryFile,
  modelsDir,
  resolveBundledRoot,
  routinesFile,
  searchCountFile,
  tracesFile,
  trainingPairsFile,
  workspaceDir,
} from "../core/paths.ts";
import { createPlatformAdapter, type PlatformAdapter } from "../core/platform/adapter.ts";
import { XdgDesktopPortalAdapter } from "../core/platform/xdgPortal.ts";
import { type ProviderAdapter } from "../core/providers/index.ts";
import { sealPreRestoreBackups } from "../core/profileBackup.ts";
import type { Reach } from "../core/reach.ts";
import { type AccessibilitySwitch, createAccessibilitySwitch, stopAccessibilitySwitch } from "../core/accessibilitySwitch.ts";
import { Recall } from "../core/recall.ts";
import type { ReminderStore } from "../core/reminders.ts";
import type { ResearchDesk } from "../core/research.ts";
import { RoutineWatch } from "../core/routines.ts";
import { StartupGuard, type BootStartStatus } from "../core/safeMode.ts";
import { SearchBudget } from "../core/searchBudget.ts";
import { resolveDefaultEncryptedStoreOptions } from "../core/secrets.ts";
import {
  SemanticResolver,
  type BrowserStepUpRequest,
  type LiveSemanticBridgeStack,
  type McpSemanticBridge,
} from "../core/semanticBridge.ts";
import type { Sight } from "../core/sight.ts";
import { type MigrationImportReport, type MigrationSourceKind } from "../core/migrationImport.ts";
import { CompiledSkillStore } from "../core/skillCompiler.ts";
import {
  defaultSkillSearchRoots,
  type SkillIndexEntry,
  type SkillMdLoader,
} from "../core/skillMdLoader.ts";
import { dataWasSetAside, openImportedSkillRecordAtStart, type ImportedSkillEntry, type ImportedSkillRecord } from "../core/importedSkillRecord.ts";
import { ensureLocalCopyKey } from "../core/snapshotVault.ts";
import { SpatialContextBinder } from "../core/spatialBinding.ts";
import { excerpt, type StandingOrders } from "../core/standingOrders.ts";
import { CharacterStateMachine } from "../core/characterState.ts";
import type { CompanionSenses } from "../core/companionSenses.ts";
import { MoodStateChannel } from "../core/moodStream.ts";
import type { ProactiveEmission, ProactiveTuningEngine } from "../core/proactiveTuning.ts";
import type { SharedAttention } from "../core/sharedAttention.ts";
import type { CalmProactivityFabricHandle } from "../core/calmProactivityFabric.ts";
import { SemanticCommandCache } from "../core/semanticCache.ts";
import {
  createOutcomeHonestyHook,
  createSemanticCacheHook,
  TurnHookPipeline,
} from "../core/turnHooks.ts";
import { type DiagnoseRedBuildContext, type UnrealBuildWatcher, type UnrealRedBuildDiagnosis } from "../core/unrealBuildWatch.ts";
import type { HerStore } from "../core/store.ts";
import { StoriesStore } from "../core/storiesStore.ts";
import { StoryOffers, type Stories } from "../core/storyOffers.ts";
import type { MemorySyncBridge } from "../core/sync/memorySyncBridge.ts";
import type { SyncPairing } from "../core/sync/syncPairing.ts";
import { TraceKeeper, type TurnTrace } from "../core/trace.ts";
import { TraceFile } from "../core/traceFile.ts";
import { TrainingSink } from "../core/trainingExport.ts";
import { hardwareProfileFile, type LeftBehind, openTransientDirs, type TransientDirs } from "../core/transientDirs.ts";
import { VaultRagIndex, type VaultReindexStats } from "../core/vaultRag.ts";
import type { LlamaVisionSidecar } from "../core/visionSidecar.ts";
import type { HybridVisualGrounder } from "../core/visualGrounder.ts";
import type { DaemonVoiceStatus, ShippedVoice, Speech, SpeechRequest } from "../core/voice/daemonVoice.ts";
import {
  bridgeNativeMediaStateToCallHushing,
  CallHushingMonitor,
  createNativeSubstrateCallProbe,
  LinuxPactlCallProbe,
  type NativeSubstrateMediaStateLike,
} from "../core/voice/callHushing.ts";
import { NATIVE_VOICE_IPC_CHANNELS } from "../shared/nativeVoiceIpc.ts";
import { type HeardAudioFormat } from "../core/voice/heardAudio.ts";
import type { WorkflowRecorder } from "../core/workflowRecorder.ts";
import { registerWorkspaceWorkflowSubsystem, type WorkflowRunner } from "../core/workflowRunner.ts";
import type { BrainEvent, StageEmbodimentConfig } from "../shared/ipc.ts";
import {
  DaemonIpcServer,
  resolveDaemonSocketPath,
  legacyDaemonTokenFile,
  resolveLocalIpcPrincipal,
  type DaemonRpcContext,
  type DaemonRpcHandler,
} from "./ipcServer.ts";
import { generateServiceUnit, type ServiceUnitOptions } from "./serviceUnits.ts";
import { sealLegacyKeysAndState } from "./sealLegacyKeys.ts";
import { openHeldForLater, type HeldForLater } from "./heldForLaterWiring.ts";
import { registerSelfRepairSubsystem } from "./selfRepairSubsystem.ts";
import {
  createAgencyMissionHandlers,
  type AgencyMissionController,
} from "./handlers/agencyMissionHandlers.ts";
import {
  createAmbientContinuityController,
  deriveSharedAttentionGazeSignal,
  type AmbientContinuityController,
} from "./handlers/ambientContinuityHandlers.ts";
import {
  collectDaemonSubsystemHealth,
  createDreamingAndSdftInterval,
  createEvolutionSdftController,
  openHerStoreWithAbort,
  type EvolutionSdftController,
} from "./handlers/evolutionSdftHandlers.ts";
import type { P6AmbientAndAncsSubsystems } from "../core/ambientPresence.ts";
import type { AsyncLongBuildTracker } from "../core/unrealBuildWatch.ts";
import { createBuildWatchHandlers, type BuildWatchHandlers } from "./handlers/buildWatchHandlers.ts";
import { lessonOutcomeDeps, practiceRunsFor } from "./handlers/lessonsHandlers.ts";
import {
  createCloudCascadeHandlers,
  type CloudCascadeController,
  type RecallModelStatus,
} from "./handlers/cloudCascadeHandlers.ts";
import { TheseTwoWiring } from "./theseTwoWiring.ts";
import {
  createWatchSupervisorHandlers,
  type WatchSupervisorHandlers,
} from "./handlers/watchSupervisorHandlers.ts";
import {
  createChatHoldHandlers,
  type ChatHoldController,
  type ChatSendInput,
  type ChatSendResult,
} from "./handlers/chatHoldHandlers.ts";
import {
  createCompanionHandlers,
  type CompanionController,
  type PresenceSnapshot,
} from "./handlers/companionHandlers.ts";
import {
  createConfigRecoveryHandlers,
  type ConfigRecoveryController,
} from "./handlers/configRecoveryHandlers.ts";
import {
  createPluginLifecycleHandlers,
  type PluginLifecycleController,
  type PluginListItem,
  type PendingPluginApprovalsResult,
} from "./handlers/pluginLifecycleHandlers.ts";
import {
  createSyncConnectorsHandlers,
  type DreamingStatusSnapshot,
  type SyncConnectorsController,
  type SyncStatusSnapshot,
} from "./handlers/syncConnectorsHandlers.ts";
import {
  createVoiceAudioHandlers,
  type HearingTranscriber,
  type VoiceAudioController,
} from "./handlers/voiceAudioHandlers.ts";
import type { RoomProtocolsController } from "./handlers/roomProtocolsHandlers.ts";
import type { WorldProactivityController } from "./handlers/worldProactivityHandlers.ts";
import type { ProjectGraphController } from "./handlers/projectGraphHandlers.ts";
import type { ReachyMiniController } from "./handlers/reachyMiniHandlers.ts";
import type { A2aFleetController } from "./handlers/a2aFleetHandlers.ts";
import {
  createTelemetryAttentionArbiter,
  createV5RuntimeHandlers,
  type V5RuntimeHandlers,
} from "./handlers/v5RuntimeWiring.ts";

import { daemonWorkPresence } from "./workPresence.ts";
import { settledWithin } from "./abortableWaits.ts";
import { PointerTakeover } from "./pointerTakeover.ts";
import { START_GATE_EXEMPT_METHODS, StartGate } from "./startGate.ts";
import {
  buildDaemonCoreRpcHandlers,
  scheduleDaemonBackgroundServices,
} from "./bootstrap/backgroundSchedulers.ts";
import { initializeBridgeAndWeb } from "./bootstrap/bridgeAndWeb.ts";
import { dispatchDaemonChat } from "./bootstrap/chatDispatch.ts";
import { initializeCompanionAndReach } from "./bootstrap/companionAndReach.ts";
import { createShipServices } from "./bootstrap/shipServices.ts";
import type {
  DaemonSubsystemContext,
  SubsystemLifecycleHooks,
  DaemonUiBridge,
  AstraDaemonOptions,
} from "./runtimeTypes.ts";
export type { DaemonSubsystemContext, SubsystemLifecycleHooks, DaemonUiBridge, AstraDaemonOptions };
export type { HearingTranscriber, RecallModelStatus };

/**
 * How long a stop waits for her conversation to be saved before it closes the rest of her: well
 * inside the 5 s a quit gives her whole closing, so the rest still has time to close.
 */
const CONVERSATION_SAVE_WAIT_MS = 3_000;
const SUBSYSTEM_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;

interface RegisteredSubsystem {
  name: string;
  hooks: SubsystemLifecycleHooks;
  started: boolean;
  lastError?: string;
}

/**
 * How the app opens her.db (`AstraDaemonOptions.herStoreOpen`): it runs her in its main
 * process, so while another program holds the file, that thread is not held waiting for it.
 */
export const APP_HER_STORE_OPEN = { yielding: true } as const;

/** What she says while she waits for another program of hers to let go of her records. */
export const HER_STORE_WAIT_NOTICE =
  "Waiting for her records: another program of hers (the background service or the astra command) is using them, perhaps bringing them up to date. She starts as soon as it lets go.";

export class AstraDaemon {
  private readonly options: AstraDaemonOptions;
  private readonly bundledRoot: string;
  private readonly appName: string;
  private readonly dataPath: string;
  private readonly workspacePath: string;
  /** This instance's tag in the transient folders: the same across a stop and a start. */
  private readonly transientInstanceId = randomBytes(4).toString("hex");
  private transient: TransientDirs | null = null;
  /** Aborted by a stop while a start has not yet opened her.db (`openHerStore`). */
  private startAbandon: AbortController | null = null;
  /** Aborted when a stop begins: what background work started (a probe's command) ends. */
  private untilStopped = new AbortController();
  private readonly config: ConfigStore;
  private readonly uiBridge: DaemonUiBridge;
  private readonly brainEventListeners = new Set<(event: BrainEvent) => void>();
  private chatSendQueue: Promise<void> = Promise.resolve();
  private readonly subsystems = new Map<string, RegisteredSubsystem>();
  private readonly rpcTable = new Map<string, DaemonRpcHandler>();
  private readonly timers: NodeJS.Timeout[] = [];
  private watchTimer: NodeJS.Timeout | null = null;
  private healthyTimer: NodeJS.Timeout | null = null;

  private startedAtMs = 0;
  private started = false;
  private stopping = false;

  private startupGuard: StartupGuard | null = null;
  private safeModeBoot: BootStartStatus = { safeMode: false, consecutiveCrashes: 0, reason: null };
  private legacyLeftBehind: readonly LeftBehind[] = [];
  private environment: EnvironmentFacts | null = null;
  private encryptedStore: EncryptedStore | null = null;
  private lockedError: KeyUnavailableError | null = null;
  /** Holds her calls back while her start runs after an unlock, and after it failed. */
  private readonly startGate = new StartGate();
  private memoryStore: MemoryStore | null = null;
  private store: HerStore | null = null;
  private episodicGraph: EpisodicGraph | null = null;
  private osEventBus: OsContextEventBus | null = null;
  private callHushingMonitor: CallHushingMonitor | null = null;
  private osEventBusFocusUnsub: (() => void) | null = null;
  private episodicOsBusUnsub: (() => void) | null = null;
  private lastFocusCompanyActive = false;
  private screenLocked = false;
  /** He has taken his mouse and keyboard back ("leave my mouse alone"), until "resume hands". */
  private readonly takeover = new PointerTakeover(() => this.isLocked() || this.screenLocked);
  private attentionArbiter: AttentionArbiter | null = null;
  private heldForLater: HeldForLater | null = null;
  private interruptionTelemetry: InterruptionTelemetryStore | null = null;
  private openLoops: OpenLoopTracker | null = null;
  private dailyRituals: DailyRitualsManager | null = null;
  private stories: Stories | null = null;
  private ritualsTimer: NodeJS.Timeout | null = null;
  private ideBridgeServer: IdeBridgeServer | null = null;
  private ideBridgeRedaction: IdeBridgeRedactionConfig | null = null;
  private semanticBridgeStack: LiveSemanticBridgeStack | null = null;
  private backgroundBrowserHands: BackgroundBrowserHands | null = null;
  private contextPulse: SemanticContextPulse | null = null;
  private visualGrounder: HybridVisualGrounder | null = null;
  private cloudProfileCard: CloudProfileCardStore | null = null;
  private lessons: LessonsStore | null = null;
  private practiceRuns: PracticeRuns | null = null;
  private communityKeyStore: CommunityPublisherKeyring | null = null;
  private companionState: CompanionStateStore | null = null;
  private resourceGovernor: ResourceGovernor | null = null;
  private hardwareHydrationPromise: Promise<void> | null = null;
  private customBrainManager: CustomBrainModelManager | null = null;
  private embedder: LocalEmbedder | null = null;
  private configuredWeatherPlaces: string[] = [];
  private compiledSkills: CompiledSkillStore | null = null;
  private antiCheatGuard: AntiCheatBoundaryGuard | null = null;
  private accessibilitySwitch: AccessibilitySwitch | null = null;
  private platformAdapter: PlatformAdapter | null = null;
  private portal: XdgDesktopPortalAdapter | null = null;
  private dataRoutingPolicy: DataRoutingPolicy | null = null;
  private offlineCoordinator: OfflineCoordinator | null = null;
  private modelRouter: ModelRouter | null = null;
  private hybridPipeline: HybridPipeline | null = null;
  private vaultRagIndex: VaultRagIndex | null = null;
  /** The approved folders `vaultRagIndex` was built for, and its read of them in progress. */
  private vaultRagRootsKey = "";
  private vaultRagIndexing: Promise<VaultReindexStats | null> | null = null;
  private engine: LocalEngine | null = null;
  private routines: RoutineWatch | null = null;
  private recall: Recall | null = null;
  private learner: Learner | null = null;
  private archive: ConversationArchive | null = null;
  private actions: ActionLog | null = null;
  private visionSidecar: LlamaVisionSidecar | null = null;
  private sight: Sight | null = null;
  private noticeWatch: NoticeWatch | null = null;
  private reach: Reach | null = null;
  /** Hand-off tickets: the one manager the Station and the `continuity.*` RPCs share. */
  private continuity: SessionContinuityManager | null = null;
  private handoffContinuity: HandoffContinuityManager | null = null;
  /** Shared cross-device dispatcher used by Station `/api/command` and `crossDevice.*` RPCs. */
  private crossDeviceDispatcher: CrossDeviceDispatcher | null = null;
  private companionSenses: CompanionSenses | null = null;
  private readonly moodChannel = new MoodStateChannel("neutral");
  private readonly characterState = new CharacterStateMachine();
  private disconnectCharacterState: (() => void) | null = null;
  private readonly turnHooks = new TurnHookPipeline();
  private sharedAttention: SharedAttention | null = null;
  private proactiveTuning: ProactiveTuningEngine | null = null;
  private calmFabric: CalmProactivityFabricHandle | null = null;
  private readonly unrealBuildWatchers = new Map<string, UnrealBuildWatcher>();
  private searchBudget: SearchBudget | null = null;
  private fleet: Fleet | null = null;
  private mcpHub: McpHub | null = null;
  private mcpLockfileStore: McpLockfileStore | null = null;
  private readonly syncingRecoveryIds = new Set<string>();
  /**
   * The one tool-sequence guard of this daemon: her conversation, the MCP hub, plugin
   * actions, workflow steps and mission steps are all put to it and written down in it.
   */
  private readonly sequenceGuard = new ToolSequenceGuard();
  private research: ResearchDesk | null = null;
  private brain: Brain | null = null;
  private initiative: Initiative | null = null;
  private tacticalOfficer: TacticalOfficerController | null = null;
  private windowsAgentPlatform: WindowsAgentPlatformController | null = null;
  private mcpSemanticBridge: McpSemanticBridge | null = null;
  private reminders: ReminderStore | null = null;
  private gameWatch: GameWatch | null = null;
  private agenda: Agenda | null = null;
  private agendaWatch: AgendaWatch | null = null;
  private orders: StandingOrders | null = null;
  private missions: MissionControl | null = null;
  private approvalDesk: ApprovalDesk | null = null;
  private board: MissionBoard | null = null;
  private missionInbox: MissionInboxStore | null = null;
  private fastVoiceTimers: FastVoiceTimerManager | null = null;
  private fastFollowUps: FastFollowUps | null = null;
  private semanticResolver: SemanticResolver | null = null;
  private guidedCoach: GuidedCoach | null = null;
  private spatialBinder: SpatialContextBinder | null = null;
  private safetyHandle: SafetySubsystemHandle | null = null;
  private ecosystemHandle: EcosystemSubsystemHandle | null = null;
  private agentQueue: AgentQueueManager | null = null;
  private workspaceManager: IsolatedWorkspaceManager | null = null;
  private acousticEventLoop: {
    start?(): void;
    stop?(): void;
    dispose?(): Promise<void> | void;
    setHandsOff(active: boolean): void;
    setScreenLocked?(locked: boolean): void;
    isRunning?(): boolean;
  } | null = null;
  private lastAcousticEvent: AcousticClassification | null = null;
  private vmcBridge: { setHandsOff(active: boolean): Promise<unknown> | unknown } | null = null;
  private workflowRecorder: WorkflowRecorder | null = null;
  private workflowRunner: WorkflowRunner | null = null;
  private ipcServer: DaemonIpcServer | null = null;
  private screenTimeline: ScreenTimelineConnector | null = null;
  private connectorManager: MemoryConnectorManager | null = null;
  private skillLoader: SkillMdLoader | null = null;
  private importedSkillRecord: ImportedSkillRecord | null = null;
  private memoryDreamer: MemoryDreamer | null = null;
  private dreamingTimer: NodeJS.Timeout | null = null;
  private offlineTimer: NodeJS.Timeout | null = null;
  private lastTurnEndedAtMs = 0;
  private readonly offMachineConsentedTargets = new Set<string>();
  /**
   * The one consent gate for calls off this machine that are not a chat turn's own (the
   * quarantined reader's summaries through the router, research workers, side questions,
   * router sessions): the brain's consent decision, the session's local-only lock and the
   * turn's data, and the cost log before and after. See `modelCallGate.ts`.
   */
  private readonly modelCallGate: ModelCallGate = createModelCallGate({
    consent: (view, call) => {
      if (this.brain) return this.brain.authorizeOffMachine(view, call);
      if (this.offMachineConsentedTargets.has(offMachineConsentKey(view))) {
        return Promise.resolve("this session");
      }
      return Promise.reject(new OffMachineRefusedError(consentRequiredMessage(view)));
    },
    routingContext: ({ signal }) => {
      const scope = this.brain?.modelCallScope(signal) ?? { inTurn: false, turnStaysLocal: false };
      const turn: TaskRoutingContext = scope.inTurn
        ? (this.engine?.getActiveTaskContext() ?? {})
        : {};
      const kinds = new Set(turn.dataKinds ?? []);
      // The session read something that stays here, or the turn the call is made in itself
      // stays here: the call stays here too.
      if (this.engine?.isSessionLocalOnly() === true || scope.turnStaysLocal)
        kinds.add("local-only");
      return { ...turn, dataKinds: [...kinds] };
    },
    audit: () => this.safetyHandle?.costAudit ?? this.brain?.getSafetyServices().costAudit ?? null,
  });
  readonly traces = new TraceKeeper(40);
  readonly awayTraces = new TraceKeeper(20);
  private readonly traceFile: TraceFile;
  private readonly trainingSink: TrainingSink;
  private readonly pluginLifecycle: PluginLifecycleController;
  private readonly agencyMission: AgencyMissionController;
  private readonly cloudCascade: CloudCascadeController;
  private readonly syncConnectors: SyncConnectorsController;
  private readonly companion: CompanionController;
  private readonly chatHold: ChatHoldController;
  private readonly watchSupervisor: WatchSupervisorHandlers;
  private readonly voiceAudio: VoiceAudioController;
  private readonly v5Handlers: V5RuntimeHandlers;
  private readonly configRecovery: ConfigRecoveryController;
  private readonly ambientContinuity: AmbientContinuityController;
  private readonly buildWatch: BuildWatchHandlers;
  /** "These two" (8A): his marks A and B, kept in memory only. */
  private readonly theseTwo: TheseTwoWiring;
  private readonly evolutionSdft: EvolutionSdftController;

  constructor(options: AstraDaemonOptions = {}) {
    this.options = options;
    this.dataPath = options.dataDirOverride?.trim() || dataDir();
    this.workspacePath = options.workspaceDirOverride?.trim() || workspaceDir();
    this.bundledRoot =
      options.bundledRoot ?? resolveBundledRoot(options.appRoot ?? process.cwd());
    this.appName = options.appName ?? "Astra Navi";
    this.config = options.config ?? new ConfigStore(configFile(this.dataPath));
    this.uiBridge = options.uiBridge ?? {};
    this.traceFile = new TraceFile(tracesFile(this.dataPath));
    this.trainingSink = new TrainingSink({
      pairsFile: trainingPairsFile(this.dataPath),
      sftFile: distilledSftFile(this.dataPath),
      systemPrompt: () => this.brain?.instructions() ?? "",
    });
    this.pluginLifecycle = createPluginLifecycleHandlers({
      config: this.config,
      getWorkspaceDir: () => this.getWorkspaceDir(),
      getHomeDir: () => this.environment?.home ?? homedir(),
      getPluginsDir: () => this.getPluginsDir(),
      getPluginSandboxOptions: () => this.options.pluginSandboxOptions,
      getPluginPolicyContext: () => this.getPluginPolicyContext(),
      getCostAudit: () => this.safetyHandle?.costAudit ?? undefined,
      getExclusionPolicy: () => this.memoryStore?.getExclusionPolicy() ?? undefined,
      getResourceGovernor: () => this.resourceGovernor,
      getEmbedder: () => this.embedder,
      getEncryptedStore: () => this.encryptedStore,
      getCommunityKeyStore: () => this.communityKeyStore,
      getMcpHub: () => this.mcpHub,
      getOfflineCoordinator: () => this.offlineCoordinator,
      getTransientDirs: () => this.transient,
      getDynamicLoopbackPorts: () => {
        const ports: number[] = [];
        const managedLlamaPort = this.cloudCascade.getManagedLlamaServer()?.status().port;
        if (typeof managedLlamaPort === "number" && managedLlamaPort > 0) {
          ports.push(managedLlamaPort);
        }
        const valveGsiPort = this.tacticalOfficer?.getStatus().sources.valveGsi.port;
        if (typeof valveGsiPort === "number" && valveGsiPort > 0) {
          ports.push(valveGsiPort);
        }
        return ports;
      },
      sequenceGuard: this.sequenceGuard,
    });
    this.agencyMission = createAgencyMissionHandlers({
      config: this.config,
      getWorkspaceDir: () => this.environment?.workspace ?? this.workspacePath,
      getHomeDir: () => this.environment?.home ?? homedir(),
      getPrivateDirs: () => this.herPrivateDirs(),
      getBrain: () => this.brain,
      getEngine: () => this.engine,
      getModelRouter: () => this.modelRouter,
      getOfflineCoordinator: () => this.offlineCoordinator,
      getGameWatch: () => this.gameWatch,
      getAntiCheatGuard: () => this.antiCheatGuard,
      getMcpHub: () => this.mcpHub,
      getCompiledSkills: () => this.compiledSkills,
      getSkillEvolutionController: () => this.evolutionSdft.getSkillEvolutionController(),
      getSkillDistiller: () => this.evolutionSdft.getSkillDistiller(),
      getBackgroundBrowserHands: () => this.backgroundBrowserHands,
      getSemanticBridgeStack: () => this.semanticBridgeStack,
      getIdeBridgeServer: () => this.ideBridgeServer,
      getReach: () => this.reach,
      isPointerTakenOver: () => this.takeover.takenOver,
      getBoard: () => this.board,
      getMissions: () => this.missions,
      getApprovalDesk: () => this.approvalDesk,
      getMissionInbox: () => this.missionInbox,
      getAgentQueue: () => this.agentQueue,
      getGuidedCoach: () => this.guidedCoach,
      getTacticalOfficer: () => this.tacticalOfficer,
      getTacticalOfficerStatus: () => this.getTacticalOfficerStatus(),
      syncTacticalOfficerFromConfig: () => this.syncTacticalOfficerFromConfig(),
      getWindowsAgentPlatform: () => this.windowsAgentPlatform,
      getWindowsAgentPlatformStatus: () => this.getWindowsAgentPlatformStatus(),
      syncWindowsAgentPlatformFromConfig: () => this.syncWindowsAgentPlatformFromConfig(),
      getIpcServer: () => this.ipcServer,
      onAskUserStep: this.uiBridge.onAskUserStep,
      deferRemoteMcpWhileOffline: () => this.deferRemoteMcpWhileOffline(),
      sendChat: (input) => this.sendChat(input),
      sequenceGuard: this.sequenceGuard,
      syncingRecoveryIds: this.syncingRecoveryIds,
    });
    this.cloudCascade = createCloudCascadeHandlers({
      config: this.config,
      dataPath: this.dataPath,
      fetchImpl: this.options.fetchImpl,
      offlineProbe: this.options.offlineProbe,
      networkInterfaces: this.options.networkInterfaces,
      getEngine: () => this.engine,
      getEncryptedStore: () => this.encryptedStore,
      getBrain: () => this.brain,
      getModelRouter: () => this.modelRouter,
      getDataRoutingPolicy: () => this.dataRoutingPolicy,
      getOfflineCoordinator: () => this.offlineCoordinator,
      getHybridPipeline: () => this.hybridPipeline,
      getCloudProfileCard: () => this.cloudProfileCard,
      getCustomBrainManager: () => this.customBrainManager,
      getResourceGovernor: () => this.resourceGovernor,
      getGameWatch: () => this.gameWatch,
      getRecall: () => this.recall,
      getMcpHub: () => this.mcpHub,
      getCostAudit: () =>
        this.safetyHandle?.costAudit ?? this.brain?.getSafetyServices().costAudit ?? null,
      getIpcServer: () => this.ipcServer,
      activeMcpServers: () => this.activeMcpServers(),
      syncWithPairedPeers: () => this.syncWithPairedPeers(),
      syncVaultRagFromConfig: () => this.syncVaultRagFromConfig(),
      syncDreamingTimer: () => this.syncDreamingTimer(),
      syncOfflineTimer: () => this.syncOfflineTimer(),
      showNotice: (text) => this.showNotice(text),
      onRouteChanged: () => this.uiBridge.onRouteChanged?.(),
      onError: (source, error) => this.uiBridge.onError?.(source, error),
      offMachineConsentedTargets: this.offMachineConsentedTargets,
    });
    this.syncConnectors = createSyncConnectorsHandlers({
      config: this.config,
      dataPath: this.dataPath,
      getWorkspaceDir: () => this.getWorkspaceDir(),
      getStore: () => this.store,
      getMemoryStore: () => this.memoryStore,
      getEncryptedStore: () => this.encryptedStore,
      getEpisodicGraph: () => this.episodicGraph,
      getCompanionState: () => this.companionState,
      getBrain: () => this.brain,
      getEngine: () => this.engine,
      getRecall: () => this.recall,
      getGameWatch: () => this.gameWatch,
      getPlatformAdapter: () => this.platformAdapter,
      getConnectorManager: () => this.connectorManager,
      getScreenTimeline: () => this.screenTimeline,
      getMemoryDreamer: () => this.memoryDreamer,
      getOpenLoops: () => this.openLoops,
      getInterruptionTelemetry: () => this.interruptionTelemetry,
      getHostRamKvTier: () => this.cloudCascade.getManagedLlamaServer()?.getHostRamKvTierManager() ?? null,
      getDreaming3Compartments: () => this.v5Handlers.dreaming3Pcc.getDreaming3Manager(),
      getProjectKnowledgeGraph: () => this.v5Handlers.projectGraph.getStoreIfUnlocked(),
      getLessons: () => this.lessons,
      getSkillLoader: () => this.skillLoader,
      getImportedSkillRecord: () => this.importedSkillRecord,
      getListenersStatus: () => this.getListenersStatus(),
      getStopSignal: () => this.untilStopped.signal,
      getLastTurnEndedAtMs: () => this.lastTurnEndedAtMs,
      syncDreamingTimer: () => this.syncDreamingTimer(),
      isHandsOff: () => this.config.value.handsOff === true,
      isVaultLocked: () => this.isLocked(),
      dreamingProbe: this.options.dreamingProbe,
      onError: (source, error) => this.uiBridge.onError?.(source, error),
    });
    this.companion = createCompanionHandlers({
      config: this.config,
      dataPath: this.dataPath,
      getWorkspaceDir: () => this.getWorkspaceDir(),
      characterState: this.characterState,
      unrealBuildWatchers: this.unrealBuildWatchers,
      offMachineConsentedTargets: this.offMachineConsentedTargets,
      getBrain: () => this.brain,
      getEngine: () => this.engine,
      getArchive: () => this.archive,
      getHandoffContinuity: () => this.handoffContinuity,
      getSpatialBinder: () => this.spatialBinder,
      getMissionInbox: () => this.missionInbox,
      getSharedAttention: () => this.sharedAttention,
      getProactiveTuning: () => this.proactiveTuning,
      getRoutines: () => this.routines,
      getInitiative: () => this.initiative,
      getAgenda: () => this.agenda,
      getReminders: () => this.reminders,
      getMissions: () => this.missions,
      getResearch: () => this.research,
      getBoard: () => this.board,
      getAgentQueue: () => this.agentQueue,
      getReach: () => this.reach,
      getSafeModeBoot: () => this.safeModeBoot,
      getEffectiveInferenceLocality: () => this.getEffectiveInferenceLocality(),
      getEpisodicGraph: () => this.episodicGraph,
      getOpenLoops: () => this.openLoops,
      getDailyRituals: () => this.dailyRituals,
      getLessons: () => this.lessons,
      getPracticeRuns: () => this.getPracticeRuns(),
      getStories: () => this.getStories(),
      getIpcServer: () => this.ipcServer,
      forgetPastExchanges: () => this.forgetPastExchanges(),
      briefingDayEnd: this.options.briefingDayEnd,
      formatAgendaBriefing: this.options.formatAgendaBriefing,
    });
    this.chatHold = createChatHoldHandlers({
      getBrain: () => this.brain,
      getSpatialBinder: () => this.spatialBinder,
      sendChat: (input, onEvent) => this.sendChat(input, onEvent),
      handleFastVoiceUtterance: (text, options) => this.handleFastVoiceUtterance(text, options),
      clearFastFollowUps: () => this.fastFollowUps?.clear(),
    });
    this.watchSupervisor = createWatchSupervisorHandlers({
      dataPath: this.dataPath,
      getEncryptedStore: () => this.encryptedStore,
      getInitiative: () => this.initiative,
      getMissionInbox: () => this.missionInbox,
      getReach: () => this.reach,
      getWorkspace: () => this.getWorkspaceDir(),
      getIdeBridgeServer: () => this.ideBridgeServer,
      showNotice: (text) => this.showNotice(text),
      getStories: () => this.getStories(),
      overrides: this.options.buildWatchOverrides,
    });
    this.voiceAudio = createVoiceAudioHandlers({
      config: this.config,
      dataPath: this.dataPath,
      workspacePath: this.workspacePath,
      getPrivateDirs: () => this.herPrivateDirs(),
      mayDownloadHelper: this.cloudCascade.mayDownloadHelper,
      voiceOverrides: this.options.voiceOverrides,
      hearingOverrides: this.options.hearingOverrides,
      getBrain: () => this.brain,
      getFastVoiceTimers: () => this.fastVoiceTimers,
      getFastFollowUps: () => this.fastFollowUps,
      getMissionInbox: () => this.missionInbox,
      getGameWatch: () => this.gameWatch,
      getBuildWatch: () => this.watchSupervisor.supervisor(),
      getStandingOrders: () => this.orders,
      getResourceGovernor: () => this.resourceGovernor,
      getIpcServer: () => this.ipcServer,
      setHandsOff: (off) => this.setHandsOff(off),
      isScreenLocked: () => this.isLocked() || this.screenLocked,
      onVoiceStopSpeaking: (options) => this.uiBridge.onVoiceStopSpeaking?.(options),
      onVoiceMuteChanged: (state) => this.uiBridge.onVoiceMuteChanged?.(state),
    });
    this.v5Handlers = createV5RuntimeHandlers({
      config: this.config,
      dataPath: this.dataPath,
      getBrain: () => this.brain,
      getDryRunner: () => this.safetyHandle?.dryRunner ?? this.brain?.getSafetyServices().dryRunner ?? null,
      getAttentionArbiter: () => this.attentionArbiter,
      getInterruptionTelemetry: () => this.interruptionTelemetry,
      getEncryptedStore: () => this.encryptedStore,
      getResourceGovernor: () => this.resourceGovernor,
      getMcpHub: () => this.mcpHub,
      getSequenceGuard: () => this.getSequenceGuard(),
      getExclusionPolicy: () => this.memoryStore?.getExclusionPolicy() ?? undefined,
      getGameWatch: () => this.gameWatch,
      getWorkspaceDir: () => this.getWorkspaceDir(),
      isLocked: () => this.isLocked() || this.screenLocked,
      getMemoryStore: () => this.memoryStore,
      getHerStore: () => this.store,
      getMemoryOs: () => this.syncConnectors.getMemoryOsIfUnlocked(),
      getErasureReceiptStore: () => this.syncConnectors.getErasureReceiptStoreIfUnlocked(),
      getLessons: () => this.lessons,
      getStationContinuityHub: () => this.reach?.station?.continuityHub ?? null,
    });
    this.configRecovery = createConfigRecoveryHandlers({
      config: this.config,
      dataPath: this.dataPath,
      cacheDirOverride: this.options.cacheDirOverride,
      trustedPublicKeysPem: this.options.pluginSandboxOptions?.trustedPublicKeysPem,
      getWorkspaceDir: () => this.getWorkspaceDir(),
      getExportsDir: () => this.getExportsDir(),
      getIdeBridgeServer: () => this.ideBridgeServer,
      getIdeBridgeRedaction: () => this.ideBridgeRedaction,
      getEncryptedStore: () => this.encryptedStore,
      isLockedErrorPresent: () => this.lockedError !== null,
      hasSavedUserData: () => this.hasSavedUserData(),
      configView: (opts) => this.configView(opts),
      configGet: (p, opts) => this.configGet(p, opts),
      configSet: (p, v, opts) => this.configSet(p, v, opts),
      rejectedConfig: (opts) => this.rejectedConfig(opts),
      syncRoutingAndOfflineFromConfig: () => this.syncRoutingAndOfflineFromConfig(),
      syncListenersFromConfig: () => this.syncListenersFromConfig(),
      syncConnectorsFromConfig: () => this.syncConnectorsFromConfig(),
      syncAmbientFromConfig: () => {
        this.ambientContinuity.syncFromConfig();
      },
      setHandsOff: (off) => this.setHandsOff(off),
      getBrain: () => this.brain,
      getIpcServer: () => this.ipcServer,
      setLegacyLeftBehind: (left) => {
        this.legacyLeftBehind = left;
      },
    });
    this.ambientContinuity = createAmbientContinuityController({
      getConfig: () => this.config.value,
      getCompanionSenses: () => this.companionSenses,
      getMissionInbox: () => this.missionInbox,
      getReach: () => this.reach,
      getIdeBridgeServer: () => this.ideBridgeServer,
      isHandsOff: () => this.config.value.handsOff === true,
      isLocked: () => this.isLocked(),
      onBuildCompanionUpdate: (update) => {
        const status = update.inboxTask.status;
        this.calmFabric?.innerThoughts.observeBuildOutcome(
          update.allClearSuppressed ? "still_failing" : status === "failed" ? "failing" : status === "completed" ? "passing" : "running",
        );
      },
      onGameTransitionHook: (active) => this.buildWatch.onGameTransition(active),
    });
    this.buildWatch = createBuildWatchHandlers({
      dataPath: this.dataPath, getEncryptedStore: () => this.encryptedStore,
      isLocked: () => this.isLocked() || this.screenLocked, isHandsOff: () => this.config.value.handsOff === true, isDoNotDisturb: () => this.config.value.doNotDisturb === true,
      getMissionInbox: () => this.missionInbox, getInitiative: () => this.initiative, getIpcServer: () => this.ipcServer,
      getSharedAttention: () => this.sharedAttention, getWorkspaceDir: () => this.getWorkspaceDir(), runCompanionDiagnose: (opts) => this.companion.diagnoseUnrealRedBuild(opts),
      unrealBuildWatchers: this.unrealBuildWatchers, getCalmBuildWatcher: () => this.calmFabric?.buildWatcher ?? null, getLongBuildTracker: () => this.ambientContinuity.getLongBuildTracker(),
    });
    this.theseTwo = new TheseTwoWiring({
      config: this.config,
      emit: (event) => this.emitBrainEvent(event),
      onConfigChanged: (path) => this.ipcServer?.broadcastEvent("config:changed", { path }),
      desktopClipboard: this.uiBridge.onMarksClipboard, // embedded; attached asks who pressed
      locked: () => this.screenLocked || this.isLocked(),
      adapter: () => this.platformAdapter,
      accessibilitySwitch: () => this.accessibilitySwitch,
      ideBridge: () => this.ideBridgeServer,
      exclusionPolicy: () => this.memoryStore?.getExclusionPolicy() ?? null,
      approvedRoots: () => this.getBuildWatch()?.approvedRoots() ?? [],
    });
    this.evolutionSdft = createEvolutionSdftController({
      dataPath: this.dataPath,
      appRoot: options.appRoot ?? process.cwd(),
      config: this.config,
      getEncryptedStore: () => this.encryptedStore,
      getCompiledSkills: () => this.compiledSkills,
      getSdftEpochManager: () => this.cloudCascade.getSdftEpochManager(),
      getEngine: () => this.engine,
      getGameWatch: () => this.gameWatch,
      getOsEventBus: () => this.osEventBus,
      getPlatformAdapter: () => this.platformAdapter,
      getResourceGovernor: () => this.resourceGovernor,
      getTraces: () => this.traces,
      getMemoryDreamer: () => this.memoryDreamer,
      getCalmFabric: () => this.calmFabric,
      getMemoryStore: () => this.memoryStore,
      getScratchDir: () => this.transient?.scratch ?? null,
      getSystemPrompt: () => this.brain?.instructions() ?? "",
      isLocked: () => this.isLocked() || this.screenLocked,
      isConversationActive: () =>
        this.characterState.state === "thinking" ||
        this.characterState.state === "working" ||
        this.characterState.state === "speaking" ||
        this.characterState.state === "listening",
      probeOvernightWindow: this.options.sdftOvernightProbe,
      trainerExec: this.options.sdftTrainerExec,
      candidateEvaluator: this.options.sdftCandidateEvaluator,
      yieldManagedLlamaServer: async () => {
        await this.cloudCascade.getManagedLlamaServer()?.stop();
      },
    });
  }

  getDataDir(): string {
    return this.dataPath;
  }
  getWorkspaceDir(): string {
    return this.environment?.workspace ?? this.workspacePath;
  }
  private transientDirs(): TransientDirs {
    if (!this.transient) {
      throw new Error("Her transient folders are only known once the daemon has started.");
    }
    return this.transient;
  }
  /**
   * The private folder for files of the moment (a screen picture being read, a script for
   * the window manager): outside the data folder, in memory where the system has such a
   * folder. Throws before `start()`: there is no fallback to the data folder.
   */
  getScratchDir(): string {
    return this.transientDirs().scratch;
  }
  /** True when `getScratchDir()` is held in memory and never reaches the disk. */
  isScratchInMemory(): boolean {
    return this.transientDirs().scratchInMemory;
  }
  /** Where isolated workspaces keep their working folders: outside the data folder. */
  getWorkspacesRuntimeDir(): string {
    return this.transientDirs().workspaces;
  }
  /** Where the readable pages and bundles the user asks for are written: in her own folder. */
  getExportsDir(): string {
    return exportsDir(this.getWorkspaceDir());
  }
  /**
   * The folders her tools ask before touching: her data folder, the exports written for the
   * user, and (once she has started) where files of the moment and workspaces' working
   * folders are kept. Those two were under the data folder, and so behind the same rule,
   * before they were moved out of it: a screen picture waiting to be read is not a file for
   * a tool to read unasked.
   */
  getPrivateDirs(): string[] {
    return [
      ...new Set([
        ...herPrivateDirs(this.dataPath, this.workspacePath),
        ...herPrivateDirs(this.dataPath, this.getWorkspaceDir()),
        ...(this.transient ? [this.transient.scratch, this.transient.workspaces] : []),
      ]),
    ];
  }
  private herPrivateDirs(): string[] {
    return this.getPrivateDirs();
  }
  getConfigStore(): ConfigStore {
    return this.config;
  }
  /**
   * Her settings as `astra config show` prints them. They are sealed on disk, so this is how
   * they are read; every key, token and password in them is hidden unless asked for.
   */
  configView(options: { showSecrets?: boolean } = {}): Config {
    return options.showSecrets === true
      ? structuredClone(this.config.value)
      : maskConfigSecrets(this.config.value);
  }
  /** One setting by its path ("character.userAddress"), hidden as `configView` hides it. */
  configGet(path: string, options: { showSecrets?: boolean } = {}): unknown {
    const at = getAtConfigPath(this.configView(options), path);
    if (!at.found) throw new Error(`There is no setting "${path}".`);
    return at.value;
  }
  /**
   * Sets one setting by its path, checked against the settings' schema first. `applyLive`
   * (a running daemon) brings routing, listeners and connectors up to date at once, as
   * Settings does; anything else that reads the setting once takes it at the next start.
   */
  async configSet(
    path: string,
    value: unknown,
    options: { applyLive?: boolean } = {},
  ): Promise<{ path: string; value: unknown }> {
    const trimmedPath = path.trim();
    if (options.applyLive === true && trimmedPath === "handsOff") {
      if (typeof value !== "boolean") {
        throw new Error(`That is not a valid value for "${path}": expected boolean.`);
      }
      await this.setHandsOff(value);
      this.ipcServer?.broadcastEvent("config:changed", { path });
      this.ipcServer?.broadcastEvent("presence:changed", {});
      return { path, value: this.configGet(path) };
    }
    await this.config.setAtPath(path, value);
    if (options.applyLive === true) {
      this.syncRoutingAndOfflineFromConfig();
      await this.syncListenersFromConfig();
      await this.syncConnectorsFromConfig();
      this.ambientContinuity.syncFromConfig();
      this.brain?.markInstructionsDirty();
    }
    this.ipcServer?.broadcastEvent("config:changed", { path });
    this.ipcServer?.broadcastEvent("presence:changed", {});
    return { path, value: this.configGet(path) };
  }
  /**
   * Each config.json (or sealed settings) that failed validation and was set aside, sealed:
   * when, which file, and why. Its text can hold keys and tokens, so it is given only with
   * `showText`.
   */
  async rejectedConfig(
    options: { showText?: boolean } = {},
  ): Promise<(Omit<RejectedConfig, "text"> & { text?: string })[]> {
    const kept = await this.config.rejected();
    if (options.showText === true) return kept;
    return kept.map(({ at, from, why }) => ({ at, from, why }));
  }
  getBrain(): Brain | null {
    return this.brain;
  }
  getEngine(): LocalEngine | null {
    return this.engine;
  }
  getEncryptedStore(): EncryptedStore | null {
    return this.encryptedStore;
  }
  getMemoryStore(): MemoryStore | null {
    return this.memoryStore;
  }
  getMemoryOs() {
    return this.syncConnectors.getMemoryOsIfUnlocked();
  }
  getErasureReceiptStore() {
    return this.syncConnectors.getErasureReceiptStoreIfUnlocked();
  }
  getDreaming3Controller() {
    return this.v5Handlers.dreaming3Pcc;
  }
  getStore(): HerStore | null {
    return this.store;
  }
  getEpisodicGraph(): EpisodicGraph | null {
    return this.episodicGraph;
  }
  getOsEventBus(): OsContextEventBus | null {
    return this.osEventBus;
  }
  getCallHushingMonitor(): CallHushingMonitor | null {
    return this.callHushingMonitor;
  }
  ingestNativeMediaState(media: NativeSubstrateMediaStateLike): void {
    if (!this.callHushingMonitor) return;
    bridgeNativeMediaStateToCallHushing(this.callHushingMonitor, media);
  }
  getAttentionArbiter(): AttentionArbiter | null {
    return this.attentionArbiter;
  }
  getInterruptionTelemetry(): InterruptionTelemetryStore | null {
    return this.interruptionTelemetry;
  }
  getAmbientContinuity(): AmbientContinuityController {
    return this.ambientContinuity;
  }
  getP6AmbientAndAncs(): P6AmbientAndAncsSubsystems | null {
    return this.ambientContinuity.getP6Subsystems();
  }
  getLongBuildTracker(): AsyncLongBuildTracker { return this.ambientContinuity.getLongBuildTracker(); }
  getProjectWatchLedger() { return this.buildWatch.getLedger(); }
  private emitClearedGaze(handsOff: boolean, locked: boolean): void {
    const signal = deriveSharedAttentionGazeSignal(null, { handsOff, locked });
    this.uiBridge.onSharedAttentionGaze?.(signal);
    this.ipcServer?.broadcastEvent("shared-attention:gaze", signal);
  }
  setP6Locked(locked: boolean): void {
    const next = Boolean(locked);
    this.screenLocked = next;
    this.ambientContinuity.setLocked(next);
    void this.v5Handlers.reachyMini.onPrivacyStateChange({ screenLocked: next }).catch(() => undefined);
    if (next) {
      this.theseTwo.onLock(); // both marks and a pending copy go (sleep reaches here as a lock)
      this.emitClearedGaze(false, true);
      this.missions?.handleVaultLock();
      void killActiveWorkflows("screen-lock").catch(() => undefined);
      this.vaultRagIndex = null;
      this.vaultRagRootsKey = "";
    }
  }
  killSyncHandsOff(off: boolean): void {
    this.ambientContinuity.setHandsOff(off);
    void this.v5Handlers.reachyMini.onPrivacyStateChange({ handsOff: off }).catch(() => undefined);
    if (off) {
      this.emitClearedGaze(true, false);
      this.missions?.abortAllSubWorkers("hands-off");
      this.buildWatch.onHandsOff(true);
      this.vaultRagIndex = null;
      this.vaultRagRootsKey = "";
    } else {
      this.buildWatch.onHandsOff(false);
    }
  }
  getCalmProactivityFabric(): CalmProactivityFabricHandle | null {
    return this.calmFabric;
  }
  getEvolutionSdft(): EvolutionSdftController {
    return this.evolutionSdft;
  }
  getActiveVerifiedSdftLoraPath(): Promise<string | null> {
    return this.evolutionSdft.getActiveVerifiedLoraPath();
  }
  getStageEmbodimentConfig(): StageEmbodimentConfig {
    return {
      oculesicsGaze: this.config.value.stage.oculesicsGaze !== false,
      neuralFaceGesture: this.config.value.stage.neuralFaceGesture === true,
    };
  }
  getOrchestrationServices() {
    if (!this.missions) return null;
    return {
      missions: this.missions,
      agentQueue: this.agentQueue,
      leaseGuard: this.syncConnectors.getActiveMissionLeaseManager(),
      exclusionPolicy: this.memoryStore?.getExclusionPolicy() ?? undefined,
    };
  }
  getMissionLeaseManager() {
    return this.syncConnectors.getMissionLeaseManager();
  }
  getActiveMissionLeaseManager() {
    return this.syncConnectors.getActiveMissionLeaseManager();
  }
  getUniversalClipboard() {
    return this.syncConnectors.getUniversalClipboard();
  }
  async revokeDeviceEverywhere(deviceId: string, opts?: { reason?: string }) {
    const clean = deviceId.trim().slice(0, 120);
    const station = this.reach?.station ?? null;
    const stationResult = station
      ? await station.revokeDeviceEverywhere(clean, opts)
      : null;
    let gossipQueued = stationResult?.hookNotified === true;
    if (!gossipQueued) {
      try {
        if (this.syncConnectors.getSyncEngine() || this.config.value.wave2.lanPeers.length > 0) {
          const { engine } = this.ensureSyncSubsystem();
          if (clean && clean !== engine.nodeId) {
            engine.issueRevocationRecord(clean, opts?.reason ?? "owner-revoke-everywhere");
            gossipQueued = true;
          }
        }
      } catch {
        // Sync subsystem may not be unlocked/initialized; Station revocation still succeeded.
      }
    }
    this.uiBridge.onPresenceChanged?.();
    return {
      ok: true,
      deviceId: clean,
      existed: stationResult?.existed ?? gossipQueued,
      droppedSseStreams: stationResult?.droppedSseStreams ?? 0,
      droppedVoiceStreams: stationResult?.droppedVoiceStreams ?? 0,
      elapsedMs: stationResult?.elapsedMs ?? 0,
      gossipQueued,
    };
  }
  getOpenLoops(): OpenLoopTracker | null {
    return this.openLoops;
  }
  getDailyRituals(): DailyRitualsManager | null {
    return this.dailyRituals;
  }
  getStories(): Stories | null {
    return this.stories;
  }
  getIdeBridgeServer(): IdeBridgeServer | null {
    return this.ideBridgeServer;
  }
  getSemanticBridgeStack(): LiveSemanticBridgeStack | null {
    return this.semanticBridgeStack;
  }
  getBackgroundBrowserHands(): BackgroundBrowserHands | null {
    return this.backgroundBrowserHands;
  }
  getContextPulse(): SemanticContextPulse | null {
    return this.contextPulse;
  }
  getVisualGrounder(): HybridVisualGrounder | null {
    return this.visualGrounder;
  }
  getCloudProfileCard(): CloudProfileCardStore | null {
    return this.cloudProfileCard;
  }
  getLessons(): LessonsStore | null {
    return this.lessons;
  }
  /** Built on first use: her coach comes up long after her lessons. */
  getPracticeRuns(): PracticeRuns | null {
    if (!this.practiceRuns && this.lessons && this.guidedCoach) {
      this.practiceRuns = practiceRunsFor(this.lessons, this.guidedCoach, this.lessonChecks(), this.platformAdapter);
    }
    return this.practiceRuns;
  }
  private lessonChecks() {
    return lessonOutcomeDeps(this.dataPath, () => this.memoryStore?.getExclusionPolicy() ?? null);
  }
  getCommunityKeyStore(): CommunityPublisherKeyring | null {
    return this.communityKeyStore;
  }
  getMcpLockfileStore(): McpLockfileStore | null {
    return this.mcpLockfileStore;
  }
  getManagedLlamaServer(): ManagedLlamaServerBackend | null {
    return this.cloudCascade.getManagedLlamaServer();
  }
  /**
   * G23: self-repair's built-in engine standing in for her brain's server, which would not start
   * (true), or her replies back to the server (false).
   */
  setBuiltInEngineHold(held: boolean): Promise<void> {
    return this.cloudCascade.setBuiltInEngineHold(held);
  }
  /** G23: the server binary the managed server would run now, held or not; null with none. */
  managedServerBinary(): string | null {
    return this.cloudCascade.managedServerBinary();
  }
  getHandoffContinuity(): HandoffContinuityManager | null {
    return this.handoffContinuity;
  }
  getCompiledSkills(): CompiledSkillStore | null {
    return this.compiledSkills;
  }
  getRecall(): Recall | null {
    return this.recall;
  }
  getLearner(): Learner | null {
    return this.learner;
  }
  getArchive(): ConversationArchive | null {
    return this.archive;
  }
  getConnectorManager(): MemoryConnectorManager | null {
    return this.connectorManager;
  }
  getScreenTimeline(): ScreenTimelineConnector | null {
    return this.screenTimeline;
  }

  /**
   * Deletes everything one connector brought in (or one item of it, with `item`) from every
   * store and index, including notes that came from it and Recall's copies of them. With
   * `setAside`, every item set aside when connector ids changed, and nothing else.
   */
  async purgeConnectorData(
    target: { kind: unknown } | { item: unknown } | { setAside: true },
  ): Promise<ConnectorPurgeResult> {
    return this.syncConnectors.purgeConnectorData(target);
  }
  getMemoryDreamer(): MemoryDreamer | null {
    return this.memoryDreamer;
  }
  getSkillLoader(): SkillMdLoader | null {
    return this.skillLoader;
  }
  isDreamingEnabled(): boolean {
    return this.syncConnectors.isDreamingEnabled();
  }
  getDreamingStatus(): DreamingStatusSnapshot {
    return this.syncConnectors.getDreamingStatus();
  }
  getActionLog(): ActionLog | null {
    return this.actions;
  }
  getSight(): Sight | null {
    return this.sight;
  }
  getVisionSidecar(): LlamaVisionSidecar | null {
    return this.visionSidecar;
  }
  getNoticeWatch(): NoticeWatch | null {
    return this.noticeWatch;
  }
  getReach(): Reach | null {
    return this.reach;
  }
  getCrossDeviceDispatcher(): CrossDeviceDispatcher | null {
    return this.crossDeviceDispatcher;
  }
  setCrossDeviceDispatcher(dispatcher: CrossDeviceDispatcher | null): void {
    this.crossDeviceDispatcher = dispatcher;
  }
  getFleet(): Fleet | null {
    return this.fleet;
  }
  getMcpHub(): McpHub | null {
    return this.mcpHub;
  }
  getSequenceGuard(): ToolSequenceGuard {
    return this.sequenceGuard;
  }
  /**
   * What a verified plugin's action is given when it runs (its folders, its way out), by
   * tool name, for the sequence guard. Undefined for a tool no verified plugin declares.
   */
  pluginActionTraitsFor(toolName: string): PluginActionTraits | undefined {
    return this.pluginLifecycle.pluginActionTraitsFor(toolName);
  }
  getSearchBudget(): SearchBudget | null {
    return this.searchBudget;
  }
  getResearch(): ResearchDesk | null {
    return this.research;
  }
  getInitiative(): Initiative | null {
    return this.initiative;
  }
  getTacticalOfficer(): TacticalOfficerController | null {
    return this.tacticalOfficer;
  }
  getTacticalOfficerStatus(): TacticalOfficerStatus {
    return this.tacticalOfficer?.getStatus() ?? createOffTacticalOfficerStatus(this.config.value.tacticalOfficer);
  }
  async syncTacticalOfficerFromConfig(): Promise<TacticalOfficerStatus> {
    if (!this.tacticalOfficer) {
      return createOffTacticalOfficerStatus(this.config.value.tacticalOfficer);
    }
    return this.tacticalOfficer.applyConfig(this.config.value.tacticalOfficer);
  }
  getWindowsAgentPlatform(): WindowsAgentPlatformController | null {
    return this.windowsAgentPlatform;
  }
  getWindowsAgentPlatformStatus(): WindowsAgentPlatformStatus {
    return (
      this.windowsAgentPlatform?.getStatus() ??
      createOffWindowsAgentPlatformStatus(
        this.config.value.windowsAgentPlatform,
        this.options.windowsAgentPlatformOverride?.platform ?? process.platform,
      )
    );
  }
  async syncWindowsAgentPlatformFromConfig(): Promise<WindowsAgentPlatformStatus> {
    if (!this.windowsAgentPlatform) {
      return createOffWindowsAgentPlatformStatus(
        this.config.value.windowsAgentPlatform,
        this.options.windowsAgentPlatformOverride?.platform ?? process.platform,
      );
    }
    return this.windowsAgentPlatform.syncFromConfig();
  }
  getReminders(): ReminderStore | null {
    return this.reminders;
  }
  getGameWatch(): GameWatch | null {
    return this.gameWatch;
  }
  getAntiCheatGuard(): AntiCheatBoundaryGuard | null {
    return this.antiCheatGuard;
  }
  getAgenda(): Agenda | null {
    return this.agenda;
  }
  getAgendaWatch(): AgendaWatch | null {
    return this.agendaWatch;
  }
  getStandingOrders(): StandingOrders | null {
    return this.orders;
  }
  getMissions(): MissionControl | null {
    return this.missions;
  }
  getApprovalDesk(): ApprovalDesk | null {
    return this.approvalDesk;
  }
  getMissionBoard(): MissionBoard | null {
    return this.board;
  }
  getMissionInbox(): MissionInboxStore | null {
    return this.missionInbox;
  }
  getMoodChannel(): MoodStateChannel {
    return this.moodChannel;
  }
  getCharacterStateMachine(): CharacterStateMachine {
    return this.characterState;
  }
  getSharedAttention(): SharedAttention | null {
    return this.sharedAttention;
  }
  getProactiveTuning(): ProactiveTuningEngine | null {
    return this.proactiveTuning;
  }
  getBuildWatch(): BuildWatchSupervisor | null {
    return this.watchSupervisor.supervisor();
  }
  getFastVoiceTimers(): FastVoiceTimerManager | null {
    return this.fastVoiceTimers;
  }
  getFastFollowUps(): FastFollowUps | null {
    return this.fastFollowUps;
  }
  getFastVoiceTelemetry(): readonly FastVoiceLatencyTelemetry[] {
    return this.voiceAudio.getFastVoiceTelemetry();
  }
  getVoiceMuteState(): { mic: boolean; voice: boolean } {
    return this.voiceAudio.getVoiceMuteState();
  }
  setVoiceMuteState(patch: { mic?: boolean; voice?: boolean }): { mic: boolean; voice: boolean } {
    return this.voiceAudio.setVoiceMuteState(patch);
  }
  getPlatformAdapter(): PlatformAdapter | null {
    return this.platformAdapter;
  }
  getPortalAdapter(): XdgDesktopPortalAdapter | null {
    return this.portal;
  }
  getStartupGuard(): StartupGuard | null {
    return this.startupGuard;
  }
  getSafeModeStatus(): BootStartStatus {
    return this.safeModeBoot;
  }
  getEnvironment(): EnvironmentFacts | null {
    return this.environment;
  }
  getModelRouter(): ModelRouter | null {
    return this.modelRouter;
  }
  getDataRoutingPolicy(): DataRoutingPolicy | null {
    return this.dataRoutingPolicy;
  }
  getOfflineCoordinator(): OfflineCoordinator | null {
    return this.offlineCoordinator;
  }
  getHybridPipeline(): HybridPipeline | null {
    return this.hybridPipeline;
  }
  getSyncEngine(): PeerStateSyncEngine | null {
    return this.syncConnectors.getSyncEngine();
  }
  getSyncBridge(): MemorySyncBridge | null {
    return this.syncConnectors.getSyncBridge();
  }
  ensureSyncSubsystem(): { engine: PeerStateSyncEngine; bridge: MemorySyncBridge } {
    return this.syncConnectors.ensureSyncSubsystem();
  }
  onSyncStateChange(listener: () => void): () => void {
    return this.syncConnectors.onSyncStateChange(listener);
  }
  notifySyncStateChange(): void {
    this.syncConnectors.notifySyncStateChange();
  }
  noteSyncPeerMerged(peerNodeId: string): void {
    this.syncConnectors.noteSyncPeerMerged(peerNodeId);
  }
  cancelSyncPairingIfActive(): boolean {
    return this.syncConnectors.cancelSyncPairingIfActive();
  }
  getSyncPairing(): SyncPairing {
    return this.syncConnectors.getSyncPairing();
  }
  getSyncStatus(): SyncStatusSnapshot {
    return this.syncConnectors.getSyncStatus();
  }
  async runSyncNow() {
    return this.syncConnectors.runSyncNow();
  }
  async revokeSyncPeer(peerId: string) {
    return this.syncConnectors.revokeSyncPeer(peerId);
  }
  getTraceFile(): TraceFile {
    return this.traceFile;
  }
  getTrainingSink(): TrainingSink {
    return this.trainingSink;
  }
  getIpcServer(): DaemonIpcServer | null {
    return this.ipcServer;
  }
  getSemanticResolver(): SemanticResolver | null {
    return this.semanticResolver;
  }
  getGuidedCoach(): GuidedCoach | null {
    return this.guidedCoach;
  }
  getSpatialBinder(): SpatialContextBinder | null {
    return this.spatialBinder;
  }
  getResourceGovernor(): ResourceGovernor | null {
    return this.resourceGovernor;
  }
  getRoomProtocols(): RoomProtocolsController {
    return this.v5Handlers.roomProtocols;
  }
  getWorldProactivity(): WorldProactivityController {
    return this.v5Handlers.worldProactivity;
  }
  getReachyMini(): ReachyMiniController {
    return this.v5Handlers.reachyMini;
  }
  getProjectGraph(): ProjectGraphController {
    return this.v5Handlers.projectGraph;
  }
  getA2aFleet(): A2aFleetController {
    return this.v5Handlers.a2aFleet;
  }

  /** Waits up to `timeoutMs` for the background boot hardware probe (if active) so VRAM cards hydrate cleanly. */
  async waitForHardwareProfile(timeoutMs = 2_500): Promise<void> {
    const pending = this.hardwareHydrationPromise;
    if (!pending) return;
    await Promise.race([
      pending,
      new Promise<void>((resolve) => {
        const t = setTimeout(resolve, Math.max(50, timeoutMs));
        t.unref?.();
      }),
    ]);
  }
  getCustomBrainManager(): CustomBrainModelManager | null {
    return this.customBrainManager;
  }
  getCompanionState(): CompanionStateStore | null {
    return this.companionState;
  }
  getCompanionSenses(): CompanionSenses | null {
    return this.companionSenses;
  }
  setWeatherAllowedPlaces(places: readonly string[]): void {
    this.configuredWeatherPlaces = [
      ...new Set(
        places
          .filter((p): p is string => typeof p === "string" && p.trim().length > 0)
          .map((p) => p.trim()),
      ),
    ];
  }
  getWeatherAllowedPlaces(): readonly string[] {
    const opt = this.options.weatherAllowedPlaces;
    const fromOpt = typeof opt === "function" ? opt() : (opt ?? []);
    if (this.configuredWeatherPlaces.length === 0) return fromOpt;
    return [...new Set([...fromOpt, ...this.configuredWeatherPlaces])];
  }
  hasSavedUserData(): boolean {
    const cfg = this.config.value;
    const hasSecrets = Boolean(
      (cfg.search.braveApiKey ?? "").trim() ||
        cfg.inference.apiKey.trim() ||
        cfg.providers.openai.apiKey.trim() ||
        cfg.providers.anthropic.apiKey.trim() ||
        cfg.providers.gemini.apiKey.trim() ||
        cfg.mcp.servers.some(
          (s) =>
            Object.values(s.env ?? {}).some((v) => v.trim().length > 0) ||
            Object.values(s.headers ?? {}).some((v) => v.trim().length > 0),
        ),
    );
    return hasSavedUserDataFromSignals({
      memoryCount: this.memoryStore?.all().length ?? 0,
      conversationTurns: this.archive?.latest(1).length ?? 0,
      hasSecrets,
      missionsCount: this.board?.list().length ?? 0,
    });
  }
  getRedactionConfigExtras(): Pick<
    ConfigRedactionSource,
    "ideBridge" | "wasmPlugins" | "station" | "publisherKeys"
  > {
    return this.configRecovery.getRedactionConfigExtras();
  }
  isLocked(): boolean {
    return this.lockedError !== null && this.encryptedStore === null;
  }
  /** True while her tools that work his mouse, keyboard or windows are held back for him. */
  isPointerTakenOver(): boolean {
    return this.takeover.takenOver;
  }
  /** His takeover or its end ("resume hands"), which is refused behind the lock screen. */
  setPointerTakeover(active: boolean): { ok: boolean; takenOver: boolean } {
    return this.takeover.set(active);
  }
  async startLockedIpcServer(): Promise<void> {
    if (this.options.startIpcServer === false) return;
    const localPrincipal = this.options.principal?.trim() || resolveLocalIpcPrincipal();
    await this.ensureIpcServerStarted(localPrincipal);
  }
  /** A call held for her start is dropped if its caller disconnected while it waited. */
  private refuseIfCallerLeft(method: string, ctx: DaemonRpcContext | undefined): void {
    if (ctx?.signal?.aborted) {
      throw new Error(
        `The caller of "${method}" left before her start finished, so it did not run.`,
      );
    }
  }
  private async ensureIpcServerStarted(localPrincipal: string): Promise<void> {
    if (this.ipcServer) return;
    const rawHandlers = this.buildCoreRpcHandlers();
    const handlers: Record<string, DaemonRpcHandler> = {};
    for (const [method, fn] of Object.entries(rawHandlers)) {
      handlers[method] = START_GATE_EXEMPT_METHODS.has(method)
        ? fn
        : async (params, ctx) => {
            if (!this.encryptedStore && this.lockedError) {
              throw new Error(
                `Astra Navi data is locked (${this.lockedError.reason}). Unlock via auth.unlockWithPassphrase before calling "${method}".`,
              );
            }
            await this.startGate.pass(method);
            this.refuseIfCallerLeft(method, ctx);
            return await fn(params, ctx);
          };
    }
    const server = new DaemonIpcServer({
      socketPath: this.options.socketPath ?? resolveDaemonSocketPath(this.dataPath),
      dataDir: this.dataPath,
      ...(this.options.tokenFile ? { tokenFile: this.options.tokenFile } : {}),
      principal: localPrincipal,
      handlers,
      fallbackHandler: (method) => {
        if (!this.encryptedStore && this.lockedError) {
          return () => {
            throw new Error(
              `Astra Navi data is locked (${this.lockedError?.reason ?? "locked"}). Unlock via auth.unlockWithPassphrase before calling "${method}".`,
            );
          };
        }
        const handler = this.getRegisteredRpcHandler(method);
        if (!handler) return handler;
        return async (params, ctx) => {
          await this.startGate.pass(method);
          this.refuseIfCallerLeft(method, ctx);
          return await handler(params, ctx);
        };
      },
      enableBinaryAudioPlane: true,
      authUnlockController: createDaemonAuthUnlockController({
        dataDir: this.dataPath,
        isUnlocked: () => this.encryptedStore !== null,
        getLockedError: () => this.lockedError,
        secretBackend: this.options.secretBackend,
        onUnlocked: async (unlockedStore) => {
          await this.finishBootWithUnlockedStore(unlockedStore);
        },
      }),
    });
    await server.start();
    this.ipcServer = server;
  }
  private async finishBootWithUnlockedStore(unlockedStore: EncryptedStore): Promise<void> {
    this.lockedError = null;
    this.encryptedStore = unlockedStore;
    if (!this.started && !this.stopping) {
      const run = this.start();
      this.startGate.begin(run);
      await run;
    }
  }
  getSafetyHandle(): SafetySubsystemHandle | null {
    return this.safetyHandle;
  }
  getEcosystemHandle(): EcosystemSubsystemHandle | null {
    return this.ecosystemHandle;
  }
  getUiBridge(): DaemonUiBridge {
    return this.uiBridge;
  }
  getAgentQueue(): AgentQueueManager | null {
    return this.agentQueue;
  }
  getWorkspaceManager(): IsolatedWorkspaceManager | null {
    return this.workspaceManager;
  }
  setAcousticEventLoop(
    loop: {
      start?(): void;
      stop?(): void;
      dispose?(): Promise<void> | void;
      setHandsOff(active: boolean): void;
      setScreenLocked?(locked: boolean): void;
      isRunning?(): boolean;
    } | null,
  ): void {
    this.acousticEventLoop = loop;
    if (loop && this.config.value.handsOff) {
      loop.setHandsOff(true);
    }
  }
  getAcousticEventLoop(): {
    start?(): void;
    stop?(): void;
    dispose?(): Promise<void> | void;
    setHandsOff(active: boolean): void;
    setScreenLocked?(locked: boolean): void;
    isRunning?(): boolean;
  } | null {
    return this.acousticEventLoop;
  }
  getAcousticClassifierStatus(): AcousticClassifierStatusView {
    return {
      enabled: this.config.value.hearing.acousticEvents === true,
      narrowedOnly: true,
      lastEvent: this.lastAcousticEvent,
    };
  }
  async setAcousticClassifierEnabled(enabled: boolean): Promise<AcousticClassifierStatusView> {
    if (enabled && this.config.value.handsOff) {
      throw new Error("Refused enabling AcousticEventClassifier while Hands-Off is active.");
    }
    if (this.config.value.hearing.acousticEvents !== enabled) {
      await this.config.update({
        hearing: {
          ...this.config.value.hearing,
          acousticEvents: enabled,
        },
      });
    }
    if (!enabled) {
      this.acousticEventLoop?.stop?.();
      await Promise.resolve(this.acousticEventLoop?.dispose?.()).catch(() => undefined);
      this.acousticEventLoop = null;
      return this.getAcousticClassifierStatus();
    }
    if (!this.acousticEventLoop) {
      const { LiveAcousticEventLoop } = await import("../core/voice/acousticEventClassifier.ts");
      const loop = new LiveAcousticEventLoop({
        narrowedOnly: true,
        ...(this.attentionArbiter ? { attentionArbiter: this.attentionArbiter } : {}),
        ...(this.resourceGovernor ? { resourceGovernor: this.resourceGovernor } : {}),
        isHandsOff: () => this.config.value.handsOff === true,
        readAudioWindow: () => null,
        onAlert: ({ classification }) => {
          this.lastAcousticEvent = classification;
        },
      });
      this.acousticEventLoop = loop;
    }
    this.acousticEventLoop.setHandsOff(this.config.value.handsOff === true);
    this.acousticEventLoop.start?.();
    return this.getAcousticClassifierStatus();
  }
  setVmcBridge(bridge: { setHandsOff(active: boolean): Promise<unknown> | unknown } | null): void {
    this.vmcBridge = bridge;
    if (bridge && this.config.value.handsOff) {
      void Promise.resolve(bridge.setHandsOff(true)).catch(() => undefined);
    }
  }
  getVmcBridge(): { setHandsOff(active: boolean): Promise<unknown> | unknown } | null {
    return this.vmcBridge;
  }
  getWorkflowRecorder(): WorkflowRecorder | null {
    return this.workflowRecorder;
  }
  getWorkflowRunner(): WorkflowRunner | null {
    return this.workflowRunner;
  }
  setWorkspaceWorkflowHandles(
    handles: {
      workspaces: IsolatedWorkspaceManager;
      agentQueue: AgentQueueManager;
      recorder: WorkflowRecorder;
      runner: WorkflowRunner;
    } | null,
  ): void {
    this.workspaceManager = handles?.workspaces ?? null;
    this.missions?.setIsolatedWorkspace(this.workspaceManager);
    this.agentQueue = handles?.agentQueue ?? null;
    this.workflowRecorder = handles?.recorder ?? null;
    this.workflowRunner = handles?.runner ?? null;
  }
  async pauseActiveQueueJobs(reason = "hands-off enabled"): Promise<number> {
    if (!this.agentQueue) return 0;
    let paused = 0;
    for (const job of this.agentQueue.listSync()) {
      if (job.state === "running" || job.state === "queued") {
        try {
          await this.agentQueue.pause(job.id);
          paused += 1;
        } catch {
          // ignore concurrent state transitions
        }
      }
    }
    if (paused > 0) {
      this.actions?.add({
        at: new Date().toISOString(),
        tool: "queue",
        detail: `Paused ${paused} agent queue job(s): ${reason}`,
        outcome: "done",
        asked: false,
        by: "system",
      });
    }
    return paused;
  }
  async setHandsOff(off: boolean): Promise<void> {
    let workflowKillPromise: Promise<unknown> | null = null;
    if (off) {
      // Synchronous <1ms kill-switch for scoped capability grants, sub-workers, vault index & active WASM workflows before async I/O (`SA-5b` / `P6`).
      this.safetyHandle?.grantStore.revokeAll("hands-off");
      this.brain?.revokeAllGrants("hands-off");
      workflowKillPromise = killActiveWorkflows("hands-off").catch(() => undefined);
    }
    this.killSyncHandsOff(off);
    this.acousticEventLoop?.setHandsOff(off);
    this.reach?.station?.setHandsOff(off);
    this.ipcServer?.getBinaryAudioPlane()?.setHandsOff(off);
    if (off) {
      await this.cloudCascade
        .getManagedLlamaServer()
        ?.onPrivacyBoundary("hands-off")
        .catch(() => undefined);
    }
    await Promise.resolve(this.vmcBridge?.setHandsOff(off)).catch(() => undefined);
    await this.config.update({ handsOff: off });
    await this.tacticalOfficer?.syncGates().catch(() => undefined);
    if (!off) {
      // Her hands given back ("resume hands", from the desktop or the phone) end a takeover too.
      this.takeover.release();
      return;
    }
    this.spatialBinder?.clearCursorPosition();
    this.brain?.interrupt();
    await this.guidedCoach?.stop().catch(() => undefined);
    await this.research?.stopAll();
    await this.missions?.stopAll();
    if (workflowKillPromise) await workflowKillPromise;
    await this.workspaceManager?.cleanupAllWorktrees("handsOff").catch(() => undefined);
    await this.pauseActiveQueueJobs("hands-off enabled");
  }
  async runQueuedTask(
    ...args: Parameters<AgencyMissionController["runQueuedTask"]>
  ): Promise<string> {
    return this.agencyMission.runQueuedTask(...args);
  }
  getPluginRegistry(): PluginRegistry | null {
    return this.pluginLifecycle.getPluginRegistry();
  }
  getPluginExecutors(): ReadonlyMap<string, PluginToolExecutor> {
    return this.pluginLifecycle.getPluginExecutors();
  }
  getPluginSandbox(): PluginSandbox | null {
    return this.pluginLifecycle.getPluginSandbox();
  }
  async getPluginSandboxStatus(): Promise<PluginSandboxPlatformSummary> {
    return this.pluginLifecycle.getPluginSandboxStatus();
  }
  getPluginsDir(): string {
    return this.options.pluginsDir ?? join(this.bundledRoot, "plugins");
  }
  private getPluginPolicyContext(): PolicyContext {
    return {
      workspace: this.getWorkspaceDir(),
      home: this.environment?.home ?? homedir(),
      privateDirs: this.herPrivateDirs(),
      handsOff: this.config.value.handsOff,
      sight: this.sight ?? undefined,
      sequenceGuard: this.sequenceGuard,
      pluginAction: (toolName) => this.pluginActionTraitsFor(toolName),
    };
  }
  async syncPluginsFromConfig(): Promise<void> {
    return this.pluginLifecycle.syncPluginsFromConfig();
  }
  async listPlugins(): Promise<PluginListItem[]> {
    return this.pluginLifecycle.listPlugins();
  }
  async pendingPluginApprovals(): Promise<PendingPluginApprovalsResult> {
    return this.pluginLifecycle.pendingPluginApprovals();
  }
  async approvePlugin(
    pluginId: string,
    fingerprint?: string,
  ): Promise<{ ok: boolean; message: string; fingerprint?: string }> {
    return this.pluginLifecycle.approvePlugin(pluginId, fingerprint);
  }
  async revokePlugin(pluginId: string): Promise<{ ok: boolean; message: string }> {
    return this.pluginLifecycle.revokePlugin(pluginId);
  }

  async pluginConnectionsView(): Promise<PluginConnectionsView> {
    return this.pluginLifecycle.pluginConnectionsView();
  }
  async savePluginConnection(
    input: PluginConnectionSaveInput,
  ): Promise<PluginConnectionActionResult> {
    return this.pluginLifecycle.savePluginConnection(input);
  }
  async removePluginConnection(input: PluginConnectionRef): Promise<PluginConnectionActionResult> {
    return this.pluginLifecycle.removePluginConnection(input);
  }
  async testPluginConnection(input: PluginConnectionRef): Promise<PluginConnectionActionResult> {
    return this.pluginLifecycle.testPluginConnection(input);
  }
  async syncListenersFromConfig(): Promise<void> {
    if (!this.ecosystemHandle) return;
    await this.ecosystemHandle.syncFromConfig(this.config.value);
  }
  getListenersStatus(): ListenersRuntimeStatus {
    if (this.ecosystemHandle) {
      return this.ecosystemHandle.getListenersStatus();
    }
    const lc = this.config.value.listeners;
    return {
      localApi: {
        enabled: lc.localApi.enabled,
        running: false,
        host: lc.localApi.host,
        port: lc.localApi.port,
        baseUrl: null,
        error: null,
      },
      mcpServer: {
        enabled: lc.mcpServer.enabled,
        running: false,
        host: lc.mcpServer.host,
        port: lc.mcpServer.port,
        baseUrl: null,
        error: null,
      },
      a2a: {
        enabled: lc.a2a.enabled,
        running: false,
        host: lc.a2a.host,
        port: lc.a2a.port,
        baseUrl: null,
        lanOptIn: lc.a2a.lanOptIn,
        error: null,
      },
      wyoming: {
        enabled: lc.wyoming.enabled,
        running: false,
        host: lc.wyoming.host,
        port: lc.wyoming.port,
        baseUrl: null,
        lanOptIn: lc.wyoming.lanOptIn,
        error: null,
      },
      sync: {
        enabled: lc.sync.enabled,
        running: false,
        host: lc.sync.host,
        port: lc.sync.port,
        baseUrl: null,
        lanOptIn: lc.sync.lanOptIn,
        error: null,
      },
    };
  }
  resetStoreHandle(): void {
    this.episodicGraph = null;
    this.store?.close();
    this.store = null;
  }

  /**
   * Erases the word-for-word record of past exchanges: the archive, the records of each
   * reply and the training examples made from them. A reply still being written is stopped
   * first and has ended before anything is erased; left to finish, it would be put on
   * record again the moment after. What she has learned (her notes) is kept.
   */
  async forgetPastExchanges(): Promise<void> {
    const brain = this.brain;
    if (brain?.isTurnActive()) {
      brain.interrupt();
      await brain.whenIdle();
    }
    await this.heldForLater?.forget();
    await this.archive?.clear();
    this.handoffContinuity?.clearThread();
    this.traces.clear();
    this.awayTraces.clear();
    await Promise.all([this.traceFile.clear(), this.trainingSink.clear()]);
  }

  /**
   * Stops her for something that is about to replace her data folder whole (a profile
   * restore), so that nothing she still had going can write its older state over what is put
   * there. In order:
   *
   * 1. No new reply is started and the one being written is stopped; this waits until it has
   *    ended and the conversation is saved. If that takes longer than `timeoutMs` she is let
   *    go on as before and this throws (`restartNeeded: false`): nothing has changed.
   * 2. Everything is shut down as `stop()` does it (her Brain waits for its save chain, the
   *    Learner and the engine), and her stores are closed.
   * 3. Her data folder is frozen (`freezeDataDir`): any write still to come is refused until
   *    the process ends. If step 2 did not finish in time, or broke off partway, this then
   *    throws (`restartNeeded: true`); the caller must not replace anything.
   *
   * Once this resolves the daemon is stopped for good; the app restarts to use the folder.
   */
  async quiesceForProfileReplace(options: { timeoutMs?: number } = {}): Promise<void> {
    const timeoutMs = options.timeoutMs ?? 15_000;
    const brain = this.brain;
    if (brain) {
      const quiet = await settledWithin(brain.hold(), timeoutMs);
      if (!quiet) {
        brain.release();
        throw new ProfileQuiesceError(
          "She is still in the middle of something and did not stop in time. Nothing was changed. Wait for her to finish, or stop what she is doing, and try again.",
          false,
        );
      }
    }
    // The restore seals a copy of everything it replaces with a key of this computer's.
    // It is made now if it never was: once the folder is frozen her store writes nothing.
    // (If it cannot be made the restore fails at its first copy, having replaced nothing.)
    const enc = this.encryptedStore;
    if (enc) {
      try {
        ensureLocalCopyKey(enc);
      } catch (error) {
        console.warn(
          "[daemon] the key for the copies a restore keeps could not be made:",
          error instanceof Error ? error.message : error,
        );
      }
    }
    const closed = await this.stopWithin(timeoutMs);
    freezeDataDir(
      this.dataPath,
      "a profile restore is replacing what is in it, and the app restarts to read it.",
    );
    if (!closed) {
      throw new ProfileQuiesceError(
        "She could not be shut down completely. Nothing was changed.",
        true,
      );
    }
  }

  private buildSubsystemContext(): DaemonSubsystemContext {
    if (
      !this.store ||
      !this.memoryStore ||
      !this.recall ||
      !this.engine ||
      !this.modelRouter ||
      !this.dataRoutingPolicy ||
      !this.offlineCoordinator ||
      !this.brain ||
      !this.reach ||
      !this.mcpHub
    ) {
      throw new Error("AstraDaemon core services are not initialized yet.");
    }
    return {
      daemon: this,
      config: this.config,
      encryptedStore: this.encryptedStore ?? undefined,
      store: this.store,
      memory: this.memoryStore,
      recall: this.recall,
      engine: this.engine,
      modelRouter: this.modelRouter,
      dataRoutingPolicy: this.dataRoutingPolicy,
      offlineCoordinator: this.offlineCoordinator,
      brain: this.brain,
      reach: this.reach,
      mcpHub: this.mcpHub,
      dataDir: this.dataPath,
      workspaceDir: this.getWorkspaceDir(),
    };
  }

  /**
   * Registers an M2–M6 subsystem with ordered start, reverse-order stop, health probing,
   * and optional namespaced IPC RPC handlers.
   */
  registerSubsystem(name: string, hooks: SubsystemLifecycleHooks): void {
    if (!SUBSYSTEM_NAME_RE.test(name)) {
      throw new Error(`Invalid subsystem name "${name}".`);
    }
    if (this.subsystems.has(name)) {
      throw new Error(`Subsystem "${name}" is already registered.`);
    }
    const entry: RegisteredSubsystem = { name, hooks, started: false };
    this.subsystems.set(name, entry);

    if (hooks.rpcHandlers) {
      for (const [method, fn] of Object.entries(hooks.rpcHandlers)) {
        const rpcName = method.includes(".") ? method : `${name}.${method}`;
        this.rpcTable.set(rpcName, (params, ctx) => fn(params, ctx));
      }
    }

    if (this.started && hooks.start) {
      void Promise.resolve()
        .then(() => hooks.start?.(this.buildSubsystemContext()))
        .then(() => {
          entry.started = true;
        })
        .catch((err) => {
          entry.lastError = err instanceof Error ? err.message : String(err);
        });
    }
  }

  getRegisteredRpcHandler(method: string): DaemonRpcHandler | undefined {
    const subHandler = this.rpcTable.get(method);
    if (subHandler) return subHandler;
    const core = this.buildCoreRpcHandlers();
    return Object.prototype.hasOwnProperty.call(core, method) ? core[method] : undefined;
  }

  async invokeRpc(
    method: string,
    params: Record<string, unknown> = {},
    ctx: Partial<DaemonRpcContext> = {},
  ): Promise<unknown> {
    const handler = this.getRegisteredRpcHandler(method);
    if (!handler) {
      throw new Error(`Unknown daemon RPC method "${method}".`);
    }
    return handler(params, {
      emitEvent: ctx.emitEvent ?? (() => undefined),
      ...(ctx.principal ? { principal: ctx.principal } : {}),
      ...(ctx.signal ? { signal: ctx.signal } : {}),
      ...(ctx.callClient ? { callClient: ctx.callClient } : {}),
    });
  }

  private registerProvidersFromConfig(cfg: Config): void {
    this.cloudCascade.registerProvidersFromConfig(cfg);
  }
  getEffectiveInferenceLocality(taskId?: string): EffectiveInferenceLocality {
    return this.cloudCascade.getEffectiveInferenceLocality(taskId);
  }
  private routeLocality(taskId?: string): EffectiveInferenceLocality {
    return this.cloudCascade.routeLocality(taskId);
  }
  grantOffMachineSessionConsent(targetKey?: string): string {
    return this.cloudCascade.grantOffMachineSessionConsent(targetKey);
  }
  clearOffMachineSessionConsent(): void {
    this.cloudCascade.clearOffMachineSessionConsent();
  }
  getOffMachineConsentState(taskId?: string, modelOverride?: string) {
    return this.cloudCascade.getOffMachineConsentState(taskId, modelOverride);
  }
  private describeModelOverrideLocality(override: TurnModelOverride): EffectiveInferenceLocality {
    return this.cloudCascade.describeModelOverrideLocality(override);
  }
  private bindFromConfig(
    router: ModelRouter,
    taskId: string,
    binding: Config["routing"]["bindings"][string],
  ): void {
    this.cloudCascade.bindFromConfig(router, taskId, binding);
  }
  private syncPhase2RoutingFromConfig(cfg: Config): void {
    this.cloudCascade.syncPhase2RoutingFromConfig(cfg);
  }
  private async confirmBrowserStepUp(req: BrowserStepUpRequest): Promise<boolean> {
    return this.agencyMission.confirmBrowserStepUp(req);
  }
  private judgeMissionBoardStep(step: MissionStep): Promise<StepVerdict> {
    return this.agencyMission.judgeMissionBoardStep(step);
  }
  async approveMissionRecoveryProposal(
    missionId: string,
    proposalId: string,
    by: AnsweredFrom = { from: "pc" },
  ): Promise<{ ok: boolean; reason?: string; mission?: DurableMission }> {
    return this.agencyMission.approveMissionRecoveryProposal(missionId, proposalId, by);
  }
  async rejectMissionRecoveryProposal(
    missionId: string,
    proposalId: string,
    by: AnsweredFrom = { from: "pc" },
  ): Promise<boolean> {
    return this.agencyMission.rejectMissionRecoveryProposal(missionId, proposalId, by);
  }
  private async runHybridMissionStep(step: MissionStep, signal: AbortSignal): Promise<StepResult> {
    return this.agencyMission.runHybridMissionStep(step, signal);
  }
  private async proposeHybridMissionRecovery(
    ctx: {
      mission: DurableMission;
      stepIndex: number;
      step: MissionStep;
      failureReason: string;
      attempt: number;
      maxAttempts: number;
    },
    signal: AbortSignal,
  ): Promise<MissionRecoveryProposalInput | null> {
    return this.agencyMission.proposeHybridMissionRecovery(ctx, signal);
  }
  syncRoutingAndOfflineFromConfig(): void {
    this.cloudCascade.syncRoutingAndOfflineFromConfig();
  }
  private hybridCloudTarget(
    taskId: string,
  ): { adapter: ProviderAdapter; modelId: string } | undefined {
    return this.cloudCascade.hybridCloudTarget(taskId);
  }

  private syncVaultRagFromConfig(): VaultRagIndex | undefined {
    const roots = this.config.value.wave2.vaultRoots;
    if (!roots.length || !this.environment) {
      this.vaultRagIndex = null;
      this.vaultRagRootsKey = "";
      this.vaultRagIndexing = null;
      this.hybridPipeline?.setVaultRag(undefined, []);
      this.recall?.setVaultRag(null);
      return undefined;
    }
    // Every config change comes through here: an index for the same folders is kept, not
    // rebuilt and read again from disk.
    const rootsKey = JSON.stringify(roots);
    if (this.vaultRagIndex && rootsKey === this.vaultRagRootsKey) return this.vaultRagIndex;
    this.vaultRagRootsKey = rootsKey;
    this.vaultRagIndex = new VaultRagIndex({
      approvedRoots: roots,
      policyContext: {
        workspace: this.environment.workspace,
        home: this.environment.home,
        privateDirs: this.herPrivateDirs(),
      },
      embedder: this.recall?.embedder ?? null,
      exclusionPolicy: this.memoryStore?.getExclusionPolicy() ?? undefined,
    });
    this.hybridPipeline?.setVaultRag(this.vaultRagIndex, roots);
    this.recall?.setVaultRag(this.vaultRagIndex);
    // A new index holds nothing until it has read the folders: read them now, in the
    // background, or searching the approved folders would find nothing.
    const index = this.vaultRagIndex;
    this.vaultRagIndexing = index.reindex().catch((error: unknown) => {
      this.uiBridge.onError?.("vault", error);
      return null;
    });
    return index;
  }

  /**
   * Reads the approved Vault folders again (the Workbench's Reindex), so files added or
   * changed since are searched. Null when no folder is approved.
   */
  async reindexVault(): Promise<VaultReindexStats | null> {
    const index = this.syncVaultRagFromConfig();
    if (!index) return null;
    await this.vaultRagIndexing;
    if (index !== this.vaultRagIndex) return this.reindexVault();
    const run = index.reindex();
    this.vaultRagIndexing = run.catch(() => null);
    return run;
  }

  private async syncWithPairedPeers() {
    return this.syncConnectors.syncWithPairedPeers();
  }
  private async probeConnectivityNow(): Promise<boolean> {
    return this.cloudCascade.probeConnectivityNow();
  }
  async setForcedOffline(forced: boolean): Promise<OfflineState | null> {
    return this.cloudCascade.setForcedOffline(forced);
  }
  private noteOfflineState(state: OfflineState): void {
    this.cloudCascade.noteOfflineState(state);
  }
  private async deferRemoteMcpWhileOffline(): Promise<void> {
    return this.cloudCascade.deferRemoteMcpWhileOffline();
  }
  private async handleOfflineReplayJob(job: DeferredOutboxJob): Promise<boolean | "skip"> {
    return this.cloudCascade.handleOfflineReplayJob(job);
  }

  private syncOfflineTimer(): void {
    if (this.offlineTimer) {
      clearInterval(this.offlineTimer);
      this.offlineTimer = null;
    }
    if (this.options.skipBackgroundTimers || !this.started || this.stopping) return;
    if (!this.config.value.offline.autoDetect) return;
    this.offlineTimer = setInterval(() => {
      void this.offlineCoordinator?.checkConnectivity().catch(() => undefined);
    }, 60_000);
    this.offlineTimer.unref();
  }

  private syncDreamingTimer(): void {
    if (this.dreamingTimer) {
      clearInterval(this.dreamingTimer);
      this.dreamingTimer = null;
    }
    if (this.options.skipBackgroundTimers || !this.started || this.stopping) return;
    this.dreamingTimer = createDreamingAndSdftInterval({
      dreamingEnabled: this.isDreamingEnabled(),
      sdftEnabled: this.config.value.sdft.enabled,
      purgeExpiredSetAside: () => void this.memoryDreamer?.purgeExpiredSetAside(),
      pruneRetention: () => this.episodicGraph?.pruneRetention(),
      runDreaming: () => void this.runDreamingNow().catch(() => undefined),
      runOvernightSdft: () => void this.evolutionSdft.maybeRunOvernightSdft().catch(() => undefined),
    });
  }

  async setDreamingEnabled(enabled: boolean): Promise<DreamingStatusSnapshot> {
    return this.syncConnectors.setDreamingEnabled(enabled);
  }
  async listSkills(): Promise<SkillIndexEntry[]> {
    return this.syncConnectors.listSkills();
  }
  async previewMigration(opts: {
    from: MigrationSourceKind;
    sourceDir?: string;
  }): Promise<MigrationImportReport> {
    return this.syncConnectors.previewMigration(opts);
  }
  async recordImportedSkills(skills: readonly ImportedSkillEntry[]): Promise<void> {
    return this.syncConnectors.recordImportedSkills(skills);
  }
  async disownImportedSkill(folder: string): Promise<number> {
    return this.syncConnectors.disownImportedSkill(folder);
  }
  async applyMigration(opts: {
    from: MigrationSourceKind;
    sourceDir?: string;
    applySoul?: boolean;
    applyMemories?: boolean;
    applyMcpServers?: boolean;
  }) {
    return this.syncConnectors.applyMigration(opts);
  }
  async runDreamingNow(): Promise<DreamingReport> {
    return this.syncConnectors.runDreamingNow();
  }
  private connectorStatesFromConfig(
    cfg: Config,
  ): Partial<Record<ConnectorKind, Partial<ConnectorOptInState>>> {
    return this.syncConnectors.connectorStatesFromConfig(cfg);
  }
  private async persistConnectorStatesToConfig(
    states: Record<ConnectorKind, ConnectorOptInState>,
  ): Promise<void> {
    return this.syncConnectors.persistConnectorStatesToConfig(states);
  }
  async syncConnectorsFromConfig(): Promise<void> {
    return this.syncConnectors.syncConnectorsFromConfig();
  }

  private async loadConfigWhileLocked(locked: KeyUnavailableError): Promise<void> {
    this.config.useSealedStorage(lockedConfigStorage(locked));
    await this.config.load();
  }

  /**
   * Clears the readable files an older version kept under the data folder. Needs no key, so
   * it runs before her data is unlocked: they go on a start that then stays locked as well.
   */
  private async clearLegacyReadableFiles(): Promise<void> {
    return this.configRecovery.clearLegacyReadableFiles();
  }

  getLegacyLeftBehind(): readonly LeftBehind[] {
    // With what was found since her data was opened at the names of her sealed files: plain
    // files that are not hers, and her own sealed files that are damaged (`sealedSince.ts`).
    const named = new Set(this.legacyLeftBehind.map((entry) => entry.path));
    const found = leftBehindFor(this.encryptedStore).filter((entry) => !named.has(entry.path));
    return found.length > 0 ? [...this.legacyLeftBehind, ...found] : this.legacyLeftBehind;
  }

  /**
   * Adds what a subsystem found of an older version's files once her data was open (the plain
   * copy of her cost log) and left where it is, to what `getLegacyLeftBehind` names: each once.
   */
  noteLegacyLeftBehind(left: readonly LeftBehind[]): void {
    const named = (entry: LeftBehind): string =>
      `${entry.path}\u0000${entry.why}\u0000${entry.code ?? ""}`;
    const already = new Set(this.legacyLeftBehind.map(named));
    const fresh = left.filter((entry) => !already.has(named(entry)));
    if (fresh.length > 0) this.legacyLeftBehind = [...this.legacyLeftBehind, ...fresh];
  }

  /**
   * Opens her.db, waiting for another program of hers that holds it (the background service
   * bringing it up to date, say) as `herStoreOpen` says: the thread itself waits, as the `astra`
   * command and the service do; or, for the app, the thread is left free and she says she is
   * waiting. A stop before or during the wait (`stopped`) leaves it unopened.
   */
  private async openHerStore(
    encryptedStore: EncryptedStore,
    stopped: AbortSignal,
  ): Promise<HerStore> {
    return openHerStoreWithAbort({
      dataPath: this.dataPath,
      encryptedStore,
      stopped,
      herStoreOpen: this.options.herStoreOpen,
      waitNotice: HER_STORE_WAIT_NOTICE,
      onNotice: (text) => this.showNotice(text),
    });
  }

  async start(): Promise<void> {
    if (this.started) return;
    // A stop while she is still starting: her.db is then not opened (`openHerStore`).
    const starting = new AbortController();
    this.startAbandon = starting;
    // A start after a stop: its background work may run again.
    if (this.untilStopped.signal.aborted) this.untilStopped = new AbortController();
    this.startedAtMs = Date.now();
    await this.clearLegacyReadableFiles();
    // Nothing of the moment is kept under the data folder: this instance gets folders of its
    // own outside it, and what a crash left in those is cleared while it runs (what it left
    // itself before a restart, here). Decided before anything
    // is opened: when there is no such place, she does not start, and nothing falls back to
    // the data folder.
    const transient =
      this.transient ??
      (await openTransientDirs(this.dataPath, {
        runtimeDir: this.options.runtimeDirOverride,
        cacheDir: this.options.cacheDirOverride,
        instanceId: this.transientInstanceId,
        ...(this.options.transientHeartbeatMs !== undefined
          ? { heartbeatMs: this.options.transientHeartbeatMs }
          : {}),
      }));
    this.transient = transient;

    // Looked at before her key is opened, which may write: whether her data was sealed here
    // before decides which plain files are hers (`establishSealedSince` below).
    const sealedBefore = folderWasSealed(this.dataPath);
    const encryptedStore =
      this.options.encryptedStore ??
      this.encryptedStore ??
      new EncryptedStore(
        resolveDefaultEncryptedStoreOptions({
          dataDir: this.dataPath,
          keyring: this.options.keyring,
          secretBackend: this.options.secretBackend,
          passphrase: this.options.encryptionPassphrase,
        }),
      );
    try {
      encryptedStore.verifyKeyAccess();
      this.lockedError = null;
    } catch (error) {
      if (error instanceof KeyUnavailableError) {
        this.lockedError = error;
        await this.loadConfigWhileLocked(error);
        if (this.options.serveIpcWhileLocked && this.options.startIpcServer !== false) {
          const localPrincipal = this.options.principal?.trim() || resolveLocalIpcPrincipal();
          await this.ensureIpcServerStarted(localPrincipal);
          return;
        }
      }
      throw error;
    }
    // Before anything of hers is read or re-sealed: which plain files at the names of her sealed
    // ones are hers (left by an older version when her data was first sealed). No other is read.
    establishSealedSince(encryptedStore, { sealedBefore });
    // Passphrase stores from before key slots: re-seal once so each start costs one scrypt.
    await encryptedStore.upgradeLegacyKeyMaterial();
    this.encryptedStore = encryptedStore;
    // What an older version set aside said, in its name, when it did: not any more.
    await dropOldClockTimes(encryptedStore).catch((error: unknown) => {
      console.warn(
        "[daemon] an older name could not be replaced; the next start tries again:",
        error,
      );
    });
    // Her settings, reply records and training examples are sealed like the rest of her.
    const sealedConfig = new SealedConfigFile(encryptedStore);
    // Settings files that were not valid are kept to be looked at; nothing runs on them. A
    // damaged copy is moved aside here, so it stops neither this start nor a key change.
    await sealedConfig.setAsideUnopenedRejected().catch((error: unknown) => {
      console.warn(
        "[daemon] could not move a damaged config-rejected.enc aside:",
        error instanceof Error ? error.message : error,
      );
    });
    this.config.useSealedStorage(sealedConfig);
    await this.config.load();
    if (this.config.locked) {
      // The key opened, yet config.enc did not. Starting on the defaults would look like a
      // new install and save them over her settings at the first change, so nothing starts.
      this.encryptedStore = null;
      throw new Error(
        `Her settings (${CONFIG_SEALED_FILE}) could not be opened, though her data is unlocked. Nothing was changed. Restore a profile backup, or move ${CONFIG_SEALED_FILE} out of the data folder to start on the built-in settings.`,
      );
    }
    // (A readable copy of the settings that an older version's restore left under
    // pre-restore-backups is sealed further down with everything else there:
    // `sealPreRestoreBackups`.)
    await this.traceFile.useEncryptedStore(encryptedStore);
    await this.trainingSink.useEncryptedStore(encryptedStore);

    this.startupGuard = new StartupGuard(this.dataPath, 2);
    this.safeModeBoot = await this.startupGuard.recordBootStart();
    if (this.safeModeBoot.safeMode && this.safeModeBoot.reason) {
      this.uiBridge.onError?.("safeMode", this.safeModeBoot.reason);
    }

    this.config.onChange = () => {
      if (this.config.value.handsOff) {
        void this.pauseActiveQueueJobs("hands-off enabled");
      }
      this.syncDreamingTimer();
      const emb = this.getStageEmbodimentConfig();
      this.uiBridge.onStageEmbodimentChanged?.(emb);
      this.ipcServer?.broadcastEvent("stage:embodiment-config", emb);
      this.uiBridge.onPresenceChanged?.();
      this.theseTwo.syncKeepSwitch();
    };
    if (!this.config.value.firstMetAt) {
      await this.config.update({ firstMetAt: new Date().toISOString() });
    }

    const store = await this.openHerStore(encryptedStore, starting.signal);
    if (this.startAbandon === starting) this.startAbandon = null;
    this.store = store;
    this.episodicGraph = new EpisodicGraph(store);

    const memory = new MemoryStore(memoryFile(this.dataPath), store, { encryptedStore });
    try {
      await memory.load();
    } catch (error) {
      this.episodicGraph = null;
      store.close();
      this.store = null;
      this.encryptedStore = null;
      throw error;
    }
    this.memoryStore = memory;
    await this.syncConnectors.bindMemoryStore(memory);
    this.memoryDreamer = new MemoryDreamer({
      memory,
      db: store,
      episodic: this.episodicGraph,
      openLoops: () => this.openLoops,
      memoryOs: () => this.syncConnectors.getMemoryOsIfUnlocked(),
      dreaming3: () => this.v5Handlers.dreaming3Pcc.getDreaming3Manager(),
      immutableEvaluatorGate: () => this.v5Handlers.dreaming3Pcc.getImmutableEvaluatorGate(),
    });

    // Which skills were imported, sealed: a note beside one that goes missing must not make
    // it trusted. Filled in from the notes there are, each start: an import made by an older
    // version, and skills moved out of the data folder before her data was unlocked. Where
    // what was recorded cannot be shown (the record is gone though one was kept, or a
    // restore asks for it), every skill there is now is recorded as imported. A record that
    // does not open is left as it is (every skill is untrusted meanwhile).
    this.importedSkillRecord = await openImportedSkillRecordAtStart({
      enc: encryptedStore,
      roots: defaultSkillSearchRoots({ workspaceDir: this.getWorkspaceDir() }),
      keptBefore:
        this.config.value.importedSkillRecordKept || (await dataWasSetAside(this.dataPath)),
    });
    if (!this.importedSkillRecord.missing && !this.config.value.importedSkillRecordKept) {
      await this.config.update({ importedSkillRecordKept: true });
    }

    // Older restores left readable copies of what they replaced in pre-restore-backups.
    await sealPreRestoreBackups(this.dataPath, encryptedStore).then(
      ({ failed }) => {
        if (failed > 0) {
          console.warn(
            `[daemon] ${failed} older pre-restore copies could not be sealed; the next start tries again.`,
          );
        }
      },
      (error: unknown) => {
        console.warn(
          `[daemon] older pre-restore copies could not be sealed: ${error instanceof Error ? error.message : String(error)}`,
        );
      },
    );

    this.compiledSkills = new CompiledSkillStore(join(this.dataPath, "compiled-skills.json"), {
      encryptedStore,
    });
    await this.compiledSkills.load();
    await this.evolutionSdft.initSkillEvolution();

    // Her folder holds her readable files (the Deck Log, reports): made here, the user's alone.
    await mkdir(this.workspacePath, { recursive: true, mode: 0o700 });
    this.environment = await detectEnvironment(this.workspacePath);

    const scratch = transient.scratch;

    this.portal = new XdgDesktopPortalAdapter();
    this.antiCheatGuard = new AntiCheatBoundaryGuard();
    this.platformAdapter = createPlatformAdapter({
      scriptDir: join(scratch, "scripts"),
      handsScript: join(this.bundledRoot, "hands", "hands.py"),
      winScriptPath: join(this.bundledRoot, "hands", "win_hands.ps1"),
      portal: this.portal,
      companionOverlay: this.uiBridge ? this.options.companionOverlay : undefined,
      antiCheatGuard: this.antiCheatGuard,
      accessibilitySwitch: (this.accessibilitySwitch = await createAccessibilitySwitch(this.dataPath)),
    });
    this.theseTwo.start();

    this.dataRoutingPolicy = new DataRoutingPolicy({
      home: this.environment.home,
      workspace: this.environment.workspace,
      rules: this.config.value.routing.rules,
      policyContext: {
        workspace: this.environment.workspace,
        home: this.environment.home,
        privateDirs: this.herPrivateDirs(),
      },
    });
    this.offlineCoordinator = new OfflineCoordinator({
      outboxFile: join(this.dataPath, "offline-outbox.json"),
      encryptedStore,
      forcedOffline: this.config.value.offline.forced,
      autoDetect: this.config.value.offline.autoDetect,
      initialOnline: this.config.value.offline.autoDetect
        ? hasRoutableNetworkInterface(this.options.networkInterfaces)
        : true,
      probeConnectivity: () => this.probeConnectivityNow(),
      onReplayJob: (job) => this.handleOfflineReplayJob(job),
      onStateChange: (state) => {
        this.ipcServer?.broadcastEvent("offline:state", state);
        this.noteOfflineState(state);
      },
    });
    await this.offlineCoordinator.load();
    if (this.config.value.offline.autoDetect) {
      this.offlineCoordinator.refreshFromNetworkInterfaces(this.options.networkInterfaces);
    }
    // Started offline: remote MCP servers are not connected below, and wait in the outbox.
    this.noteOfflineState(this.offlineCoordinator.getState());
    await this.cloudCascade.awaitOfflineDeferral();

    // The user's own rules are sealed with the rest of her; if they do not open she does not
    // start, rather than go on with fewer exclusions than the user set.
    const exclusionPolicy = new ExclusionPolicy({
      home: this.environment.home,
      workspace: this.environment.workspace,
      dataDir: this.dataPath,
      encryptedStore,
    });
    memory.setExclusionPolicy(exclusionPolicy);

    this.osEventBus = new OsContextEventBus({
      adapter: this.platformAdapter ?? undefined,
      exclusionPolicy,
      isPhoneOnLan: () => (this.reach?.station?.devices().length ?? 0) > 0,
      inGame: () => this.gameWatch?.current()?.game ?? null,
      inGameKnown: () => this.gameWatch?.answered() ?? false,
      ...(this.options.skipBackgroundTimers
        ? { desktopIdleFn: () => Promise.resolve({ idleMs: 0, signal: "none" as const }) }
        : {}),
    });
    const callProbe = this.platformAdapter?.nativeSubstrate
      ? createNativeSubstrateCallProbe(this.platformAdapter.nativeSubstrate)
      : process.platform === "linux"
        ? new LinuxPactlCallProbe()
        : undefined;
    this.callHushingMonitor = new CallHushingMonitor({
      ...(callProbe ? { probe: callProbe } : {}),
      onSignal: (signal) => {
        this.osEventBus?.updateCallHushing(signal);
        this.ipcServer?.broadcastEvent(NATIVE_VOICE_IPC_CHANNELS.callHushingSignal, signal);
      },
    });
    this.interruptionTelemetry = this.encryptedStore
      ? new InterruptionTelemetryStore({ encryptedStore: this.encryptedStore })
      : null;
    this.attentionArbiter = createTelemetryAttentionArbiter(() => this.interruptionTelemetry);
    this.heldForLater = await openHeldForLater({
      dataPath: this.dataPath,
      encryptedStore,
      arbiter: this.attentionArbiter,
      config: this.config,
    });
    this.attentionArbiter.attachOsEventBus(this.osEventBus);
    this.lastFocusCompanyActive = false;
    this.osEventBusFocusUnsub = this.osEventBus.subscribe((change) => {
      const state = deriveAttentionState(
        this.osEventBus?.toAttentionSignals() ?? signalsFromOsContext(change.snapshot),
      );
      const deepFocus = state === "deep_focus";
      if (deepFocus !== this.lastFocusCompanyActive) {
        this.lastFocusCompanyActive = deepFocus;
        this.uiBridge.onFocusCompanyMode?.(deepFocus);
        this.ipcServer?.broadcastEvent("stage:focus-company", { active: deepFocus });
      }
      if (change.snapshot.screenLocked !== change.previous?.screenLocked) {
        this.setP6Locked(change.snapshot.screenLocked || this.isLocked());
      }
      void this.ambientContinuity.onAttentionTransition(state).catch(() => undefined);
      if (change.snapshot.screenLocked && !change.previous?.screenLocked && this.handoffContinuity) {
        const pinned = this.board?.pinnedView() ?? null;
        this.handoffContinuity.onPcLocked({
          title: pinned ? `Continue: ${pinned.title}` : "Continue with Astra",
          summary: pinned ? `Pinned mission: ${pinned.title}` : "Desktop session locked.",
          pinnedMission: pinned,
          allowMinimalPinnedMissionOnly: pinned !== null,
        });
      }
    });
    this.episodicOsBusUnsub = this.episodicGraph.attachOsEventBus(this.osEventBus, {
      enabled: () => this.config.value.passiveEpisodes === true,
      exclusionPolicy,
    });

    this.modelRouter = new ModelRouter({
      dataRoutingPolicy: this.dataRoutingPolicy,
      exclusionPolicy,
      offlineCoordinator: this.offlineCoordinator,
      cascadeConfig: {
        enabled: this.config.value.routing.cascadeEnabled || this.config.value.tier10.modelCascade,
        confidenceThreshold: 0.72,
        escalateOnMultiStep: true,
        escalateOnHighImpact: true,
        escalateOnClaimFlag: true,
      },
      userAddress: () => this.config.value.character.userAddress,
      home: this.environment.home,
      userName: this.environment.userName,
      fetchImpl: this.options.fetchImpl,
      modelCallGate: this.modelCallGate,
    });
    // A task bound away from a model, and back, is asked about again: consent is for the
    // route the user saw when giving it.
    this.modelRouter.onBindingsChanged(() => this.clearOffMachineSessionConsent());

    const gameOnCard = (): Promise<string | null> =>
      this.platformAdapter
        ? this.platformAdapter.gameDetector.activeFullscreenGame()
        : cardGameOnCard();

    this.turnHooks.register(
      createOutcomeHonestyHook({
        characterStateMachine: this.characterState,
        moodChannel: this.moodChannel,
      }),
    );
    this.disconnectCharacterState?.();
    this.disconnectCharacterState = this.moodChannel.connectCharacterStateMachine(
      this.characterState,
    );

    let cachedHardwareProfile: HardwareProfile | null = null;
    let cachedTotalVramBytes: number | null = null;
    const hwProfilePath = hardwareProfileFile({ cacheDir: this.options.cacheDirOverride });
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

    this.resourceGovernor = new ResourceGovernor({
      hardwareProfile: cachedHardwareProfile,
      vramBudgetProfile: () => this.config.value.hardware.vramBudgetProfile,
      cpuRamCapMb: () => this.config.value.hardware.cpuRamCapMb,
      freeVramBytes: () => this.engine?.freeVramBytes() ?? Promise.resolve(null),
      autoStartIdleScheduler: !this.options.skipBackgroundTimers,
    });
    this.v5Handlers.reachyMini.syncRuntimeHooks();
    if (cachedHardwareProfile === null && !this.options.skipBackgroundTimers) {
      // Auto-hydrate real GPU VRAM & system RAM profile in the background so Control Center
      // shows the detected VRAM tier immediately rather than 0.0 GiB before first brain turn.
      const hydrate = benchmarkFirstLaunchHardware(hwProfilePath)
        .then((res) => {
          this.resourceGovernor?.setHardwareProfile(res.profile);
          this.ipcServer?.broadcastEvent("presence:changed", {});
        })
        .catch(() => undefined)
        .finally(() => {
          if (this.hardwareHydrationPromise === hydrate) {
            this.hardwareHydrationPromise = null;
          }
        });
      this.hardwareHydrationPromise = hydrate;
    }

    this.cloudProfileCard = new CloudProfileCardStore(join(this.dataPath, "cloud-profile-card.json"), {
      encryptedStore,
      exclusionPolicy,
      dataRoutingPolicy: this.dataRoutingPolicy,
      home: this.environment.home,
      userName: this.environment.userName,
    });
    await this.cloudProfileCard.load();
    this.lessons = new LessonsStore(join(this.dataPath, "lessons.json"), { encryptedStore, outcomeDeps: this.lessonChecks() });
    await this.lessons.load();

    this.communityKeyStore = new CommunityPublisherKeyStore({
      encryptedStore,
      isLocked: () => !this.encryptedStore || !this.encryptedStore.getKeyStatus().available,
    });
    if (encryptedStore && encryptedStore.getKeyStatus().available) {
      await this.communityKeyStore.load();
    }

    this.modelRouter.setResourceGovernor(this.resourceGovernor);
    this.modelRouter.setCloudProfileCard(this.cloudProfileCard);
    this.modelRouter.setCostAudit(
      () => this.safetyHandle?.costAudit ?? this.brain?.getSafetyServices().costAudit ?? null,
    );

    this.engine = new LocalEngine({
      modelsDir: modelsDir(this.dataPath),
      choice:
        process.env["ASTRA_NAVI_BRAIN"] ??
        process.env["AI_CHAN_BRAIN"] ??
        this.config.value.brain,
      contextSize: this.config.value.contextSize,
      idleUnloadMs: this.config.value.idleUnloadMinutes * 60_000,
      // Both read here, after her settings are loaded: nothing can read them sooner, as
      // they are sealed. (The app once passed these in from a store it had not loaded.)
      lean: this.config.value.leanMemory,
      gameOnCard: this.config.value.yieldToGames ? gameOnCard : undefined,
      hardwareProfile: () =>
        benchmarkFirstLaunchHardware(hwProfilePath).then((res) => {
          this.resourceGovernor?.setHardwareProfile(res.profile);
          return res.profile;
        }),
      resourceGovernor: this.resourceGovernor,
      vramBudgetProfile: this.config.value.hardware.vramBudgetProfile,
      customBrains: () => this.config.value.customBrain.models,
      inference: this.config.value.inference,
      modelRouter: this.modelRouter,
      isSessionTainted: () => {
        const t = this.brain?.getContextTaintState();
        return Boolean(t?.readOutsideText || t?.visualTaint);
      },
      modelCallGate: this.modelCallGate,
      exclusionPolicy,
      dataRoutingPolicy: this.dataRoutingPolicy,
      offlineCoordinator: this.offlineCoordinator,
      turnHooks: this.turnHooks,
      providerConfigs: () => this.config.value.providers,
      home: this.environment.home,
      userName: this.environment.userName,
      fetchImpl: this.options.fetchImpl,
      onStatus: (status) => this.uiBridge.onEngineStatus?.(status),
      onDownloadUpdate: (dl) => this.uiBridge.onDownloadUpdate?.(dl),
    });

    this.customBrainManager = new CustomBrainModelManager({
      modelsDir: modelsDir(this.dataPath),
      config: createConfigStoreCustomBrainAdapter(this.config),
      resourceGovernor: this.resourceGovernor,
      fetchImpl: this.options.fetchImpl,
    });

    this.registerProvidersFromConfig(this.config.value);
    for (const [taskId, binding] of Object.entries(this.config.value.routing.bindings)) {
      this.bindFromConfig(this.modelRouter, taskId, binding);
    }
    this.syncPhase2RoutingFromConfig(this.config.value);

    this.startShipServices(this.environment.workspace);

    const thinker = this.engine;
    this.routines = new RoutineWatch(routinesFile(this.dataPath), { encryptedStore });
    await this.routines.load();
    this.companionState = new CompanionStateStore(join(this.dataPath, "companion-state.json"), {
      encryptedStore,
    });
    await this.companionState.load();
    this.openLoops = new OpenLoopTracker(join(this.dataPath, "open-loops.json"), {
      encryptedStore,
      exclusionPolicy,
    });
    await this.openLoops.load();
    const ritualCfg = this.config.value.dailyRituals;
    this.dailyRituals = new DailyRitualsManager(join(this.dataPath, "daily-rituals.json"), {
      encryptedStore,
      exclusionPolicy,
      deckLogFile: deckLogFile(this.environment.workspace),
      firstMetAt: () => this.config.value.firstMetAt ?? new Date().toISOString(),
      userAddress: () => this.config.value.character.userAddress,
      openLoops: this.openLoops,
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
    await this.dailyRituals.load();
    const storiesFile = join(this.dataPath, "stories.json");
    const storiesStore = new StoriesStore(storiesFile, { encryptedStore, exclusionPolicy });
    this.stories = { store: storiesStore, offers: new StoryOffers() };
    await storiesStore.load();
    // The recall model is fetched only once the user allows it; until then notes are found
    // by their words, and a copy already on disk is still used.
    const embedder = new LocalEmbedder(join(modelsDir(this.dataPath), "speech"), {
      mayDownload: () => this.config.value.helperModels.recall,
      resourceGovernor: this.resourceGovernor,
    });
    this.embedder = embedder;
    this.recall = new Recall(memory, embedder, store, {
      episodeProvider: () => this.episodicGraph?.listActive(48, { includeLocalOnly: false }) ?? [],
    });
    const semanticCache = new SemanticCommandCache({ embedder });
    this.turnHooks.register(
      createSemanticCacheHook(semanticCache, () => !this.config.value.handsOff),
    );
    this.turnHooks.register(this.evolutionSdft.createSkillTurnHook());
    this.learner = new Learner({
      memory,
      recall: this.recall,
      episodic: this.episodicGraph,
      ask: (instructions, text, signal) =>
        thinker.effectiveLocality?.().leavesMachine
          ? Promise.resolve(null)
          : thinker.sideQuestion(instructions, text, signal),
      journalFile: journalFile(this.dataPath),
      encryptedStore,
      quietMs: quietTimeFor(this.config.value.idleUnloadMinutes * 60_000),
      userAddress: () => this.config.value.character.userAddress,
      onLearned: (learned) => void this.noticeRoutines(learned),
    });
    await this.learner.load();
    this.archive = new ConversationArchive(
      archiveFile(this.dataPath),
      this.recall.embedder,
      undefined,
      store,
      { encryptedStore },
    );
    try {
      await this.archive.load();
    } catch (error) {
      this.episodicGraph = null;
      this.memoryStore = null;
      store.close();
      this.store = null;
      this.encryptedStore = null;
      throw error;
    }
    this.memoryDreamer = new MemoryDreamer({
      memory,
      db: store,
      episodic: this.episodicGraph,
      recall: this.recall,
      archive: this.archive,
      sleepTimeDistiller: this.evolutionSdft.createLocalSleepTimeDistiller(),
      openLoops: () => this.openLoops,
      memoryOs: () => this.syncConnectors.getMemoryOsIfUnlocked(),
      dreaming3: () => this.v5Handlers.dreaming3Pcc.getDreaming3Manager(),
      immutableEvaluatorGate: () => this.v5Handlers.dreaming3Pcc.getImmutableEvaluatorGate(),
    });
    this.actions = new ActionLog(actionsFile(this.dataPath), undefined, store);
    await this.actions.load();
    const companionReach = await initializeCompanionAndReach({
      dataPath: this.dataPath,
      bundledRoot: this.bundledRoot,
      appName: this.appName,
      scratch,
      cachedTotalVramBytes,
      encryptedStore,
      config: this.config,
      options: this.options,
      uiBridge: this.uiBridge,
      safeModeBoot: this.safeModeBoot,
      moodChannel: this.moodChannel,
      awayTraces: this.awayTraces,
      untilStopped: this.untilStopped,
      syncingRecoveryIds: this.syncingRecoveryIds,
      mayDownloadHelper: this.mayDownloadHelper,
      cloudCascade: this.cloudCascade,
      syncConnectors: this.syncConnectors,
      ambientContinuity: this.ambientContinuity,
      buildWatch: this.buildWatch,
      watchSupervisor: this.watchSupervisor,
      voiceAudio: this.voiceAudio,
      getBrain: () => this.brain,
      getEngine: () => this.engine,
      getGameWatch: () => this.gameWatch,
      getResourceGovernor: () => this.resourceGovernor,
      getPlatformAdapter: () => this.platformAdapter,
      getAntiCheatGuard: () => this.antiCheatGuard,
      getMemoryStore: () => this.memoryStore,
      getOsEventBus: () => this.osEventBus,
      getAttentionArbiter: () => this.attentionArbiter,
      getApprovalDesk: () => this.approvalDesk,
      getBoard: () => this.board,
      getInitiative: () => this.initiative,
      getAgendaWatch: () => this.agendaWatch,
      getRoutines: () => this.routines,
      getSafetyHandle: () => this.safetyHandle,
      getIpcServer: () => this.ipcServer,
      getCrossDeviceDispatcher: () => this.crossDeviceDispatcher,
      getPreviousCalmFabric: () => this.calmFabric,
      getWorkspaceDir: () => this.getWorkspaceDir(),
      isLocked: () => this.isLocked(),
      isScreenLocked: () => this.screenLocked,
      ensureSyncSubsystem: () => this.ensureSyncSubsystem(),
      noteHelperModelsNeeded: (what, keys) => this.noteHelperModelsNeeded(what, keys),
      showNotice: (text) => this.showNotice(text),
      emitBrainEvent: (ev) => this.emitBrainEvent(ev),
      handleProactiveEmission: (emission) => this.handleProactiveEmission(emission),
      handleFastVoiceUtterance: (utterance, opts) => this.handleFastVoiceUtterance(utterance, opts),
    });
    this.visionSidecar = companionReach.visionSidecar;
    this.visualGrounder = companionReach.visualGrounder;
    this.sight = companionReach.sight;
    this.noticeWatch = companionReach.noticeWatch;
    this.semanticResolver = companionReach.semanticResolver;
    this.continuity = companionReach.continuity;
    this.handoffContinuity = companionReach.handoffContinuity;
    this.companionSenses = companionReach.companionSenses;
    this.missionInbox = companionReach.missionInbox;
    this.sharedAttention = companionReach.sharedAttention;
    this.proactiveTuning = companionReach.proactiveTuning;
    this.calmFabric = companionReach.calmFabric;
    this.fastVoiceTimers = companionReach.fastVoiceTimers;
    this.fastFollowUps = companionReach.fastFollowUps;
    this.reach = companionReach.reach;
    await this.ambientContinuity.reconcilePersistedBuildTasks();
    await this.buildWatch.start();
    await this.watchSupervisor.start();

    this.searchBudget = new SearchBudget(
      searchCountFile(this.dataPath),
      () => this.config.value.search.braveMonthlyLimit,
      undefined,
      encryptedStore,
    );
    await this.searchBudget.load();

    const hasPhoneLink = this.environment.commands.has("kdeconnect-cli");
    this.uiBridge.setPhoneLink?.(hasPhoneLink);

    // Her SSH keys are sealed (fleet-<id>.enc); `ssh` is handed them in files written for the
    // length of one call to a private folder outside the data folder (see Fleet).
    this.fleet = new Fleet({
      dir: fleetDir(this.dataPath),
      encryptedStore,
      machines: () => this.config.value.fleet.machines,
      userAddress: () => this.config.value.character.userAddress,
    });
    await sealLegacyKeysAndState(this.dataPath, encryptedStore, this.fleet);
    // The tools each MCP server was first seen with are pinned in the data folder, sealed,
    // so a server that changes them is refused after a restart too, not pinned afresh.
    this.mcpLockfileStore = new McpLockfileStore({
      filePath: mcpLockfilePath(this.dataPath),
      encryptedStore: this.encryptedStore,
    });
    this.mcpHub = new McpHub({
      lockfile: this.mcpLockfileStore,
      sequenceGuard: this.sequenceGuard,
    });
    this.uiBridge.setCanAskPassword?.(
      this.environment.commands.has("kdialog") || this.environment.commands.has("zenity"),
    );
    void this.uiBridge.detectFirewall?.();

    const bridgeWeb = await initializeBridgeAndWeb({
      dataPath: this.dataPath,
      workspacePath: this.workspacePath,
      config: this.config,
      options: this.options,
      uiBridge: this.uiBridge,
      environment: this.environment,
      memory,
      store,
      encryptedStore,
      exclusionPolicy,
      thinker,
      actions: this.actions,
      sequenceGuard: this.sequenceGuard,
      getSearchBudget: () => this.searchBudget,
      getOfflineCoordinator: () => this.offlineCoordinator,
      getInitiative: () => this.initiative,
      getPlatformAdapter: () => this.platformAdapter,
      getGameWatch: () => this.gameWatch,
      getAntiCheatGuard: () => this.antiCheatGuard,
      getMcpHub: () => this.mcpHub,
      getMemoryStore: () => this.memoryStore,
      getImportedSkillRecord: () => this.importedSkillRecord,
      getOsEventBus: () => this.osEventBus,
      getBrain: () => this.brain,
      getIpcServer: () => this.ipcServer,
      getWorkspaceDir: () => this.getWorkspaceDir(),
      herPrivateDirs: () => this.herPrivateDirs(),
      connectorStatesFromConfig: (cfg) => this.connectorStatesFromConfig(cfg),
      persistConnectorStatesToConfig: (states) => this.persistConnectorStatesToConfig(states),
      syncPluginsFromConfig: () => this.syncPluginsFromConfig(),
      confirmBrowserStepUp: (req) => this.confirmBrowserStepUp(req),
    });
    const { webSearch, webRead } = bridgeWeb;
    this.research = bridgeWeb.research;
    this.screenTimeline = bridgeWeb.screenTimeline;
    this.connectorManager = bridgeWeb.connectorManager;
    this.skillLoader = bridgeWeb.skillLoader;
    this.windowsAgentPlatform = bridgeWeb.windowsAgentPlatform;
    this.ideBridgeServer = bridgeWeb.ideBridgeServer;
    this.ideBridgeRedaction = bridgeWeb.ideBridgeRedaction;
    this.semanticBridgeStack = bridgeWeb.semanticBridgeStack;
    this.mcpSemanticBridge = bridgeWeb.mcpSemanticBridge;
    this.backgroundBrowserHands = bridgeWeb.backgroundBrowserHands;
    this.contextPulse = bridgeWeb.contextPulse;

    this.options.brainOverrides?.onServicesReady?.({
      agenda: this.agenda,
      agendaWatch: this.agendaWatch,
      gameWatch: this.gameWatch,
      initiative: this.initiative,
      noticeWatch: this.noticeWatch,
    });

    const localPrincipal = this.options.principal?.trim() || resolveLocalIpcPrincipal();

    this.brain = new Brain({
      config: this.config,
      memory,
      recall: this.recall,
      ...(this.connectorManager ? { connectors: this.connectorManager } : {}),
      ...(this.skillLoader ? { skillLoader: this.skillLoader } : {}),
      learner: this.learner,
      archive: this.archive,
      ...(this.episodicGraph ? { episodic: this.episodicGraph } : {}),
      ...(this.companionState ? { companionState: this.companionState } : {}),
      ...(this.openLoops ? { openLoops: this.openLoops } : {}),
      weatherAllowedPlaces: () => this.getWeatherAllowedPlaces(),
      turnBudgets: this.options.turnBudgets,
      continueInBackground: this.agencyMission.continueInBackground,
      actions: this.actions,
      principal: localPrincipal,
      privateDirs: this.herPrivateDirs(),
      pluginRegistry: this.pluginLifecycle.getPluginRegistry() ?? undefined,
      pluginExecutors: this.pluginLifecycle.getPluginExecutors(),
      sequenceGuard: this.sequenceGuard,
      pluginAction: (toolName) => this.pluginActionTraitsFor(toolName),
      desktop: {
        sight: this.sight,
        hands: this.reach.hands,
        adapter: this.platformAdapter ?? undefined,
        antiCheatGuard: this.antiCheatGuard ?? undefined,
        exclusionPolicy,
        ownApps: [this.appName],
        scriptDir: join(scratch, "scripts"),
        ...(this.semanticBridgeStack.pipeWire ? { pipeWire: this.semanticBridgeStack.pipeWire } : {}),
        ...(this.semanticBridgeStack.editorLsp ? { editorLsp: this.semanticBridgeStack.editorLsp } : {}),
        ...(this.semanticBridgeStack.browserDom ? { browserDom: this.semanticBridgeStack.browserDom } : {}),
        ...(this.semanticBridgeStack.kwinTopology
          ? { kwinTopology: this.semanticBridgeStack.kwinTopology }
          : {}),
        ...(this.mcpSemanticBridge ? { mcpBridge: this.mcpSemanticBridge } : {}),
        ...this.reach.desktopExtras,
      },
      isPointerTakenOver: () => this.takeover.takenOver,
      hands: this.reach.handsServices
        ? {
            ...this.reach.handsServices,
            ...(this.mcpSemanticBridge ? { mcpBridge: this.mcpSemanticBridge } : {}),
          }
        : undefined,
      directHands: {
        ide: {
          ...(this.ideBridgeServer ? { ideBridge: this.ideBridgeServer } : {}),
          ...(this.semanticBridgeStack.editorLsp
            ? { editorLsp: this.semanticBridgeStack.editorLsp }
            : {}),
          workspace: this.environment.workspace,
          exclusionPolicy,
        },
        browser: {
          ...(this.semanticBridgeStack.browserDom
            ? { browserDom: this.semanticBridgeStack.browserDom }
            : {}),
          hands: this.reach.hands,
          adapter: this.platformAdapter ?? undefined,
          antiCheatGuard: this.antiCheatGuard ?? undefined,
          exclusionPolicy,
          ownApps: [this.appName],
          scriptDir: join(scratch, "scripts"),
        },
        lecture: {
          transientDirs: this.transient,
          baseDir: this.environment.workspace,
          dataDir: this.dataPath,
          transcribe: ({ pcm16kMono }) => {
            if (!this.reach) throw new Error("Local audio transcriber is not initialized.");
            return this.reach.transcribeAudio(pcm16kMono);
          },
        },
      },
      phone: hasPhoneLink,
      cameraTransport: createStationCameraTransport({
        getStation: () => this.reach?.station ?? null,
        getSight: () => this.sight,
        getPolicy: () => ({
          workspace: this.environment?.workspace ?? process.cwd(),
          home: this.environment?.home,
          handsOff: this.config.value.handsOff,
          sight: this.sight ?? undefined,
          sequenceGuard: this.sequenceGuard,
        }),
        ...(this.options.phoneRunner ? { phoneRunner: this.options.phoneRunner } : {}),
      }),
      fleet: this.fleet,
      mcp: this.mcpHub,
      screen: this.reach.screen,
      notices: () =>
        this.options.brainOverrides?.notices
          ? this.options.brainOverrides.notices()
          : this.config.value.notices.read
            ? this.noticeWatch
            : null,
      environment: this.environment,
      engine: this.engine,
      historyFile: historyFile(this.dataPath),
      encryptedStore,
      compiledSkills: this.compiledSkills ?? undefined,
      workflowRecorder: () => this.workflowRecorder ?? undefined,
      workflowRunner: () => this.workflowRunner ?? undefined,
      contextPulse: () => this.contextPulse ?? undefined,
      marksForTurn: () => this.theseTwo.marksForTurn(), // 8A: that call only, history keeps a stub
      marksAsHeld: () => this.theseTwo.marksAsHeld(), // when the re-check is slow (3 s)
      semanticResolver: this.semanticResolver ?? undefined,
      canPromptOffMachineConsent: this.uiBridge.supportsPermissionPrompts === true,
      onOffMachineConsentGranted: (targetKey) => {
        this.offMachineConsentedTargets.add(targetKey);
      },
      onOffMachineConsentCleared: () => {
        this.offMachineConsentedTargets.clear();
        this.handoffContinuity?.clearThread();
      },
      onRouteChanged: () => this.uiBridge.onRouteChanged?.(),
      exclusionPolicy,
      dataRoutingPolicy: this.dataRoutingPolicy ?? undefined,
      offlineCoordinator: this.offlineCoordinator ?? undefined,
      onTrace: (trace) => {
        const ttsMs = this.uiBridge.getTtsMsThisTurn?.() ?? 0;
        const enriched: TurnTrace =
          ttsMs > 0 && trace.ms.tts == null ? { ...trace, ms: { ...trace.ms, tts: ttsMs } } : trace;
        this.uiBridge.setTraceForTurn?.(enriched);
        this.traces.add(enriched);
        if (enriched.away === true && !enriched.withheld) this.awayTraces.add(enriched);
        if (this.config.value.keepTraces) {
          this.traceFile.append(enriched);
          this.trainingSink.record(enriched);
        }
        if (this.handoffContinuity) {
          if (!this.handoffContinuity.isSessionBlocked().blocked && !enriched.withheld && !enriched.away) {
            if (enriched.kind === "user" && enriched.said.trim()) {
              this.handoffContinuity.recordThreadTurn({
                role: "user",
                source: "desktop",
                from: this.config.value.character.userAddress.trim() || "Captain",
                text: enriched.said,
                at: enriched.at,
              });
            }
            if (enriched.reply.trim()) {
              this.handoffContinuity.recordThreadTurn({
                role: "assistant",
                source: "desktop",
                from: this.config.value.character.displayName.trim() || "Astra",
                text: enriched.reply,
                at: enriched.at,
              });
            }
          }
        }
      },
      emit: (ev) => this.emitBrainEvent(ev),
      presence: daemonWorkPresence(this.uiBridge, () => this.ipcServer, this.config),
      lessons: {
        practice: () => this.getPracticeRuns(),
        lessons: () => this.getLessons(),
      },
      ship:
        this.reminders && this.missions
          ? {
              reminders: this.reminders,
              missions: this.missions,
              board: this.board ?? undefined,
              deckLogFile: deckLogFile(this.environment.workspace),
              research: this.research,
              timers: this.fastVoiceTimers ?? undefined,
              selfCheck: () =>
                this.uiBridge.onRunSelfCheck
                  ? this.uiBridge.onRunSelfCheck()
                  : Promise.resolve({ lines: [], storage: [], freeBytes: null }),
              orders: this.orders ?? undefined,
              games: this.gameWatch ?? undefined,
              buildWatch: this.watchSupervisor.services(),
              agenda: this.options.brainOverrides?.shipAgenda
                ? this.options.brainOverrides.shipAgenda().agenda
                : (this.agenda ?? undefined),
            }
          : undefined,
      web: {
        search: webSearch,
        read: webRead,
      },
    });
    this.v5Handlers.reachyMini.syncRuntimeHooks();

    const initialVaultRag = this.syncVaultRagFromConfig();
    // A peer only listed in the Workbench, never paired, is no reason to make an identity: with
    // none there is no pin, and nothing to sync with it.
    // An older version's plain identity counts only when it is hers (`sealedSince.ts`); any
    // other is named, and left where it is.
    const plainSyncIdentity = join(this.dataPath, "sync-identity.json");
    const plainSyncIdentityIsHers = plainFileIsHers(encryptedStore, plainSyncIdentity);
    if (!plainSyncIdentityIsHers && existsSync(plainSyncIdentity)) {
      notePlainCopyLeft(encryptedStore, plainSyncIdentity);
    }
    const shouldAutoInitSync =
      this.config.value.listeners.sync.enabled ||
      existsSync(join(this.dataPath, "sync-identity.enc")) ||
      plainSyncIdentityIsHers;
    if (shouldAutoInitSync) {
      this.ensureSyncSubsystem();
    }

    const localAdapter = this.modelRouter.getProvider("local-llama");
    if (localAdapter) {
      this.hybridPipeline = new HybridPipeline({
        localAdapter,
        resolveCloudTarget: (taskId) => this.hybridCloudTarget(taskId),
        dataRoutingPolicy: this.dataRoutingPolicy,
        exclusionPolicy,
        offlineCoordinator: this.offlineCoordinator,
        ...(initialVaultRag
          ? {
              vaultRag: initialVaultRag,
              vaultRoots: this.config.value.wave2.vaultRoots,
            }
          : {}),
        recall: this.recall,
        readLocalScreen: async () => {
          if (!this.config.value.sight.withoutAsking || !this.sight) return null;
          const text = await this.sight.readFrontWindow();
          return text ? { text } : null;
        },
        home: this.environment.home,
        userName: this.environment.userName,
      });
    }

    await this.uiBridge.onReady?.();

    // Auto-wire M2–M6 subsystems unless explicitly registered by a caller/test beforehand.
    if (!this.subsystems.has("memory")) {
      registerMemorySubsystem(this, {
        exclusionPolicy,
        encryptedStore: this.encryptedStore ?? undefined,
        ...(this.connectorManager ? { connectorManager: this.connectorManager } : {}),
        // No fixed Vault index: memory.search then uses Recall's, which follows the approved
        // folders as they change. A fixed one kept searching folders revoked since boot.
        syncBridge: () => this.ensureSyncSubsystem().bridge,
      });
    }
    if (!this.subsystems.has("safety")) {
      this.safetyHandle = registerSafetySubsystem(this);
    }
    if (!this.subsystems.has("workspace-workflow")) {
      registerWorkspaceWorkflowSubsystem(this, {
        modelCallGate: this.modelCallGate,
        isSessionLocalOnly: () => this.engine?.isSessionLocalOnly() === true,
      });
    }
    if (!this.subsystems.has("continuity-ux")) {
      this.spatialBinder = new SpatialContextBinder({
        adapter: this.platformAdapter ?? undefined,
        exclusionPolicy: () => this.memoryStore?.getExclusionPolicy() ?? null,
      });
      this.guidedCoach = new GuidedCoach({
        spatialBinder: this.spatialBinder,
        bindingRegistry: this.sharedAttention?.getUnifiedBindingRegistry(),
        antiCheatGuard: this.antiCheatGuard,
        exclusionPolicy: () => this.memoryStore?.getExclusionPolicy() ?? null,
        platformAdapter: this.platformAdapter ?? undefined,
        semanticResolver: new SemanticResolver(),
        isHandsOff: () => this.config.value.handsOff,
        onHighlight: (payload) => {
          this.uiBridge.onCoachStep?.(payload);
          this.ipcServer?.broadcastEvent("coach:step", payload);
        },
      });
      const continuityOsBus = this.osEventBus;
      registerContinuityAndUxSubsystem(this, {
        coach: this.guidedCoach,
        spatialBinder: this.spatialBinder,
        ...(this.continuity ? { continuity: this.continuity } : {}),
        ...(this.handoffContinuity ? { handoffContinuity: this.handoffContinuity } : {}),
        ...(this.attentionArbiter ? { attentionArbiter: this.attentionArbiter } : {}),
        ...(continuityOsBus
          ? {
              getSignals: async () => {
                await continuityOsBus.pollOnce();
                return continuityOsBus.toAttentionSignals();
              },
            }
          : {}),
        ...(this.options.phoneRunner ? { phoneRunner: this.options.phoneRunner } : {}),
      });
    }
    if (!this.subsystems.has("ecosystem")) {
      this.ecosystemHandle = registerEcosystemSubsystem(this, {
        pluginSandbox: this.pluginLifecycle.getPluginSandbox() ?? undefined,
      });
    }
    const selfRepair = this.options.selfRepair;
    if (selfRepair && selfRepair.enabled !== false && !this.subsystems.has("self-repair")) {
      const caution = (message: string): void => this.emitBrainEvent({ type: "caution", message });
      registerSelfRepairSubsystem(this, { ...selfRepair, voiceAudio: this.voiceAudio, caution });
    }

    // From here her voice may be asked for (a listener started below can ask at once).
    this.voiceAudio.open();

    // Start registered subsystems in order with error isolation.
    const ctx = this.buildSubsystemContext();
    for (const sub of this.subsystems.values()) {
      if (!sub.hooks.start) {
        sub.started = true;
        continue;
      }
      try {
        await sub.hooks.start(ctx);
        sub.started = true;
      } catch (error) {
        sub.lastError = error instanceof Error ? error.message : String(error);
        this.uiBridge.onError?.(`subsystem:${sub.name}`, error);
      }
    }

    // The socket opens last: a request over it can start a turn that leaves the machine, and
    // until the safety subsystem has started no cost audit is attached to record it. If the
    // socket was already bound while locked (`serveIpcWhileLocked`), reuse it seamlessly.
    if (this.options.startIpcServer !== false) {
      try {
        await this.ensureIpcServerStarted(localPrincipal);
        this.ipcServer?.getBinaryAudioPlane()?.setHandsOff(this.config.value.handsOff);
      } catch (err) {
        this.ipcServer = null;
        // Subsystems are running by now: stop them with the rest, not only the store.
        await this.stop().catch(() => undefined);
        throw err;
      }
    }
    // Key-free: started detached or as a service, this goes to a log, never a terminal.
    // Gated via shouldPromptRecoveryKey() so an empty Day-1 data dir never nags prematurely.
    if (
      shouldPromptRecoveryKey(this.hasSavedUserData(), {
        recoveryKeyPending: encryptedStore.isRecoveryKeyPending(),
      })
    ) {
      console.warn(`[daemon] ${RECOVERY_KEY_PENDING_NOTICE}`);
    }
    // Versions before this one kept the session token in the data folder. It is no use to
    // anyone now (this run has its own, kept elsewhere), so it is not left lying there.
    const legacyToken = legacyDaemonTokenFile(this.dataPath);
    if (resolve(this.options.tokenFile ?? "") !== resolve(legacyToken)) {
      await rm(legacyToken, { force: true }).catch(() => undefined);
    }
    // What a crash left in the folder `ssh` is handed her keys in is cleared. Here, and not
    // earlier: a second daemon on the same data folder is refused by the IPC start above, and
    // must not first delete the files a call of the running one is using.
    await rm(Fleet.scratchFor(encryptedStore).path, { recursive: true, force: true }).catch(
      () => undefined,
    );

    // Started before the background services: the idle dreaming and connectivity timers
    // start only on a started daemon, so with this after them, ones the user turned on in an
    // earlier session never ran after a restart.
    this.started = true;
    if (this.config.value.tacticalOfficer.enabled && this.tacticalOfficer) {
      await this.tacticalOfficer.applyConfig(this.config.value.tacticalOfficer).catch(() => undefined);
    }
    if (this.config.value.windowsAgentPlatform.enabled && this.windowsAgentPlatform) {
      await this.windowsAgentPlatform.syncFromConfig().catch(() => undefined);
    }
    if (!this.options.skipBackgroundTimers) {
      this.scheduleBackgroundServices();
    }
  }

  private scheduleBackgroundServices(): void {
    scheduleDaemonBackgroundServices({
      safeModeBoot: this.safeModeBoot,
      options: this.options,
      uiBridge: this.uiBridge,
      timers: this.timers,
      isStarted: () => this.started,
      isStopping: () => this.stopping,
      getReach: () => this.reach,
      getMcpHub: () => this.mcpHub,
      activeMcpServers: () => this.activeMcpServers(),
      getStartupGuard: () => this.startupGuard,
      getReminders: () => this.reminders,
      getOrders: () => this.orders,
      getGameWatch: () => this.gameWatch,
      getAgendaWatch: () => this.agendaWatch,
      getBoard: () => this.board,
      getOsEventBus: () => this.osEventBus,
      getCallHushingMonitor: () => this.callHushingMonitor,
      getInitiative: () => this.initiative,
      getDailyRituals: () => this.dailyRituals,
      getOpenLoops: () => this.openLoops,
      getEpisodicGraph: () => this.episodicGraph,
      morningBriefing: () => this.morningBriefing(),
      syncDreamingTimer: () => this.syncDreamingTimer(),
      syncOfflineTimer: () => this.syncOfflineTimer(),
      setHealthyTimer: (t) => {
        this.healthyTimer = t;
      },
      setRitualsTimer: (t) => {
        this.ritualsTimer = t;
      },
    });
  }

  private startShipServices(workspace: string): void {
    const services = createShipServices({
      workspace,
      dataPath: this.dataPath,
      options: this.options,
      config: this.config,
      uiBridge: this.uiBridge,
      characterState: this.characterState,
      sequenceGuard: this.sequenceGuard,
      ambientContinuity: this.ambientContinuity,
      cloudCascade: this.cloudCascade,
      evolutionSdft: this.evolutionSdft,
      syncConnectors: this.syncConnectors,
      v5Handlers: this.v5Handlers,
      getBrain: () => this.brain,
      getEngine: () => this.engine,
      getStore: () => this.store,
      getEncryptedStore: () => this.encryptedStore,
      getMemoryStore: () => this.memoryStore,
      getEpisodicGraph: () => this.episodicGraph,
      getOsEventBus: () => this.osEventBus,
      getHeldForLater: () => this.heldForLater,
      getEnvironment: () => this.environment,
      getPlatformAdapter: () => this.platformAdapter,
      getAntiCheatGuard: () => this.antiCheatGuard,
      getResourceGovernor: () => this.resourceGovernor,
      getCompanionSenses: () => this.companionSenses,
      getProactiveTuning: () => this.proactiveTuning,
      getVisionSidecar: () => this.visionSidecar,
      getModelRouter: () => this.modelRouter,
      getOpenLoops: () => this.openLoops,
      getFleet: () => this.fleet,
      getReach: () => this.reach,
      getCalmFabric: () => this.calmFabric,
      getWorkspaceManager: () => this.workspaceManager,
      getIpcServer: () => this.ipcServer,
      getMissionInbox: () => this.missionInbox,
      getActions: () => this.actions,
      getSequenceGuard: () => this.getSequenceGuard(),
      herPrivateDirs: () => this.herPrivateDirs(),
      isLocked: () => this.isLocked(),
      isScreenLocked: () => this.screenLocked,
      getEffectiveInferenceLocality: () => this.getEffectiveInferenceLocality(),
      showNotice: (text) => this.showNotice(text),
      emitBrainEvent: (ev) => this.emitBrainEvent(ev),
      judgeMissionBoardStep: (step) => this.judgeMissionBoardStep(step),
      runHybridMissionStep: (step, signal) => this.runHybridMissionStep(step, signal),
      proposeHybridMissionRecovery: (ctx, signal) => this.proposeHybridMissionRecovery(ctx, signal),
    });
    this.initiative = services.initiative;
    this.tacticalOfficer = services.tacticalOfficer;
    this.reminders = services.reminders;
    this.gameWatch = services.gameWatch;
    this.agenda = services.agenda;
    this.agendaWatch = services.agendaWatch;
    this.orders = services.orders;
    this.missions = services.missions;
    this.approvalDesk = services.approvalDesk;
    this.board = services.board;
    this.watchTimer = services.watchTimer;
  }

  private emitBrainEvent(event: BrainEvent): void {
    this.uiBridge.onBrainEvent?.(event);
    for (const listener of this.brainEventListeners) {
      try {
        listener(event);
      } catch {
        // Isolate per-listener errors.
      }
    }
    this.reach?.onBrainEvent(event);
    this.ipcServer?.broadcastEvent("brain:event", event);
    if (
      event.type === "reply-end" ||
      event.type === "permission" ||
      event.type === "approval-budget-paused" ||
      (event.type === "status" && event.state === "idle") ||
      event.type === "error"
    ) {
      const taint = this.brain?.getContextTaintState();
      if (taint) {
        this.ipcServer?.broadcastEvent("chat:context-taint", {
          tainted: taint.readOutsideText || taint.visualTaint,
          ...taint,
        });
      }
    }
  }

  private showNotice(text: string): void {
    const message = excerpt(text);
    if (!message) return;
    this.emitBrainEvent({ type: "caution", message });
    this.uiBridge.onShowNotice?.(message);
  }

  private handleProactiveEmission(emission: ProactiveEmission): void {
    this.companion.handleProactiveEmission(emission);
  }
  async diagnoseUnrealRedBuild(
    options: Omit<DiagnoseRedBuildContext, "sharedAttention" | "proactiveEngine"> & {
      sharedAttention?: SharedAttention;
      proactiveEngine?: ProactiveTuningEngine;
    } = {},
  ): Promise<UnrealRedBuildDiagnosis> {
    return this.buildWatch.diagnoseUnrealRedBuild(options);
  }
  private async noticeRoutines(learned: Learned): Promise<void> {
    return this.companion.noticeRoutines(learned);
  }
  async morningBriefing(): Promise<void> {
    return this.companion.morningBriefing();
  }

  async health(): Promise<{
    ok: boolean;
    pid: number;
    startedAt: string | null;
    uptimeMs: number;
    safeMode: boolean;
    offline: ReturnType<OfflineCoordinator["getState"]> | null;
    subsystems: Record<string, { ok: boolean; detail?: string }>;
  }> {
    const subs = await collectDaemonSubsystemHealth(this.subsystems);
    return {
      ok: this.started && !this.stopping,
      pid: process.pid,
      startedAt: this.startedAtMs ? new Date(this.startedAtMs).toISOString() : null,
      uptimeMs: this.startedAtMs ? Date.now() - this.startedAtMs : 0,
      safeMode: this.safeModeBoot.safeMode,
      offline: this.offlineCoordinator?.getState() ?? null,
      subsystems: subs,
    };
  }

  async status(): Promise<{
    health: Awaited<ReturnType<AstraDaemon["health"]>>;
    brain: Awaited<ReturnType<LocalEngine["brainInfo"]>> | null;
    routing: ReturnType<LocalEngine["routeSummary"]> | null;
    reach: Awaited<ReturnType<Reach["status"]>> | null;
    activeTasks: number;
    memoryCount: number;
    recall: RecallModelStatus | null;
    helperModels: HelperModelStatus[];
    workspaceDir: string;
    dataDir: string;
    socketPath: string | null;
    /**
     * Which engine writes her replies when they are made on this machine: her brain's server or
     * her built-in one, and whether the built-in one is standing in for a server that would not
     * start (G23). Null when her replies come from a server of his choosing.
     */
    localEngine: { answering: "llama-server" | "built-in"; standingIn: boolean } | null;
  }> {
    const [health, brainInfo, reachStatus] = await Promise.all([
      this.health(),
      this.engine ? this.engine.brainInfo() : Promise.resolve(null),
      this.reach ? this.reach.status().catch(() => null) : Promise.resolve(null),
    ]);
    return {
      health,
      brain: brainInfo,
      routing: this.engine?.routeSummary() ?? null,
      reach: reachStatus,
      activeTasks:
        (this.missions?.running ?? 0) +
        (this.research?.busy ? 1 : 0) +
        (this.board?.list().filter((m) => m.state === "running").length ?? 0) +
        (this.agentQueue?.listSync().filter((j) => j.state === "running").length ?? 0),
      memoryCount: this.memoryStore?.all().length ?? 0,
      recall: this.recall ? this.recallModelStatus() : null,
      helperModels: this.helperModelStatus(),
      workspaceDir: this.getWorkspaceDir(),
      dataDir: this.dataPath,
      socketPath: this.ipcServer?.socketPath ?? null,
      localEngine:
        this.engine === null || this.config.value.inference.provider !== "local"
          ? null
          : {
              answering:
                this.cloudCascade.getManagedLlamaServer() !== null ? "llama-server" : "built-in",
              standingIn: this.cloudCascade.isBuiltInEngineHeld(),
            },
    };
  }

  /** Whether her notes are found by meaning or by their words only, and why. */
  recallModelStatus(): RecallModelStatus {
    return this.cloudCascade.recallModelStatus();
  }
  async mcpServersToConnect(servers: readonly McpServerConfig[]): Promise<McpServerConfig[]> {
    return this.agencyMission.mcpServersToConnect(servers);
  }
  private activeMcpServers(): McpServerConfig[] {
    return this.agencyMission.activeMcpServers();
  }
  async mcpPendingDrift(options: { refresh?: boolean } = {}): Promise<{
    pending: McpPendingDriftReview[];
    errors: Record<string, string>;
  }> {
    return this.agencyMission.mcpPendingDrift(options);
  }
  async approveMcpDrift(
    serverId: string,
    fingerprint: string,
  ): Promise<{ approved: true; connected: boolean; tools: string[]; error: string | null }> {
    return this.agencyMission.approveMcpDrift(serverId, fingerprint);
  }
  async resetMcpPins(): Promise<{ reset: boolean; connected: string[]; detail: string }> {
    return this.agencyMission.resetMcpPins();
  }
  async allowRecallModelDownload(options: { wait?: boolean } = {}): Promise<RecallModelStatus> {
    return this.cloudCascade.allowRecallModelDownload(options);
  }
  async speak(request: SpeechRequest): Promise<Speech> {
    return this.voiceAudio.speak(request);
  }
  async voiceStatus(): Promise<DaemonVoiceStatus> {
    return this.voiceAudio.voiceStatus();
  }
  async speechVoices(): Promise<ShippedVoice[]> {
    return this.voiceAudio.speechVoices();
  }
  async handleFastVoiceUtterance(
    utterance: string,
    options: {
      eosAtMs?: number;
      source?: MissionInboxSource;
      deviceName?: string;
      dryRun?: boolean;
      overReadOut?: boolean;
      onAudioFrame?: (frame: FastVoiceAudioFrame) => void;
      listApps?: () => Promise<DesktopApp[]>;
      openApp?: (id: string) => Promise<DesktopApp>;
    } = {},
  ): Promise<FastVoiceCommandResult> {
    return this.voiceAudio.handleFastVoiceUtterance(utterance, options);
  }
  async hearSpeech(pcm: Buffer, format: HeardAudioFormat): Promise<{ text: string }> {
    return this.voiceAudio.hearSpeech(pcm, format);
  }
  canHearSpeech(): boolean {
    return this.voiceAudio.canHearSpeech();
  }
  private readonly mayDownloadHelper: MayDownloadHelper = (key) =>
    this.cloudCascade.mayDownloadHelper(key);
  helperModelStatus(): HelperModelStatus[] {
    return this.cloudCascade.helperModelStatus();
  }
  async allowHelperModelDownload(
    keys: readonly HelperModelKey[],
    options: { wait?: boolean } = {},
  ): Promise<HelperModelStatus[]> {
    return this.cloudCascade.allowHelperModelDownload(keys, options);
  }
  private noteHelperModelsNeeded(what: string, keys: readonly HelperModelKey[]): void {
    this.cloudCascade.noteHelperModelsNeeded(what, keys);
  }

  async sendChat(
    params: ChatSendInput,
    onEvent?: (event: string, params: unknown) => void,
  ): Promise<ChatSendResult> {
    return dispatchDaemonChat(
      {
        config: this.config,
        uiBridge: this.uiBridge,
        chatHold: this.chatHold,
        offMachineConsentedTargets: this.offMachineConsentedTargets,
        brainEventListeners: this.brainEventListeners,
        getBrain: () => this.brain,
        getEngine: () => this.engine,
        getModelRouter: () => this.modelRouter,
        getSpatialBinder: () => this.spatialBinder,
        getSafetyHandle: () => this.safetyHandle,
        getEnvironment: () => this.environment,
        getFastFollowUps: () => this.fastFollowUps,
        getIpcServer: () => this.ipcServer,
        getWorkspaceDir: () => this.getWorkspaceDir(),
        herPrivateDirs: () => this.herPrivateDirs(),
        describeModelOverrideLocality: (override) => this.describeModelOverrideLocality(override),
        routeLocality: (taskId) => this.routeLocality(taskId),
        handleFastVoiceUtterance: (utterance, options) =>
          this.handleFastVoiceUtterance(utterance, options),
        setLastTurnEndedAtMs: (ts) => {
          this.lastTurnEndedAtMs = ts;
        },
        enqueueChatTurn: (fn) => {
          const run = this.chatSendQueue.then(fn);
          this.chatSendQueue = run.then(
            () => undefined,
            () => undefined,
          );
          return run;
        },
      },
      params,
      onEvent,
    );
  }

  private buildPresenceSnapshot(): PresenceSnapshot {
    return this.companion.buildPresenceSnapshot();
  }

  private buildCoreRpcHandlers(): Record<string, DaemonRpcHandler> {
    return buildDaemonCoreRpcHandlers({
      uiBridge: this.uiBridge,
      isStarted: () => this.started,
      isStopping: () => this.stopping,
      getStartedAtMs: () => this.startedAtMs,
      isLocked: () => this.isLocked(),
      health: () => this.health(),
      status: () => this.status(),
      setHandsOff: (off) => this.setHandsOff(off),
      setPointerTakeover: (active) => this.setPointerTakeover(active),
      getOsEventBus: () => this.osEventBus,
      setP6Locked: (locked) => this.setP6Locked(locked),
      setAcousticScreenLocked: (locked) => {
        this.acousticEventLoop?.setScreenLocked?.(locked);
      },
      getAcousticClassifierStatus: () => this.getAcousticClassifierStatus(),
      setAcousticClassifierEnabled: (enabled) => this.setAcousticClassifierEnabled(enabled),
      stop: () => this.stop(),
      getIpcServer: () => this.ipcServer,
      getLessons: () => this.lessons,
      getPracticeRuns: () => this.getPracticeRuns(),
      companion: this.companion,
      chatHold: this.chatHold,
      watchSupervisor: this.watchSupervisor,
      cloudCascade: this.cloudCascade,
      agencyMission: this.agencyMission,
      pluginLifecycle: this.pluginLifecycle,
      voiceAudio: this.voiceAudio,
      v5Handlers: this.v5Handlers,
      syncConnectors: this.syncConnectors,
      configRecovery: this.configRecovery,
      evolutionSdft: this.evolutionSdft,
      buildWatch: this.buildWatch,
      theseTwo: this.theseTwo,
      extraHandlers: {
        "devices.revokeEverywhere": async (params) => {
          const deviceId = typeof params["deviceId"] === "string" ? params["deviceId"].trim() : "";
          if (!deviceId) {
            throw new Error('devices.revokeEverywhere requires a non-empty "deviceId".');
          }
          const reason =
            typeof params["reason"] === "string" && params["reason"].trim().length > 0
              ? params["reason"].trim().slice(0, 160)
              : undefined;
          return this.revokeDeviceEverywhere(deviceId, reason ? { reason } : undefined);
        },
      },
    });
  }

  static generateServiceUnit(options?: ServiceUnitOptions) {
    return generateServiceUnit(options);
  }

  async stop(): Promise<void> {
    await this.stopWithin(5000);
  }

  /**
   * Shuts everything down, waiting at most `timeoutMs` for it. Returns false when it was
   * still closing then, when closing broke off partway (a step threw, so the steps after
   * it were not taken), when her hands could not be let go (the rest still closes), or when
   * another stop is under way: things may yet be running.
   */
  private async stopWithin(timeoutMs: number): Promise<boolean> {
    if (this.stopping) return false;
    this.stopping = true;
    // A start that has not yet opened her.db (waiting for it, say) does not open it.
    this.startAbandon?.abort();
    // Commands her background checks started (the battery's PowerShell, say) end now.
    this.untilStopped.abort();
    // Her hands first, at once: nothing acts on the desktop while the rest closes, and their
    // worker (win_hands.ps1 -Serve on Windows, a PowerShell) is let go however long the rest
    // takes. Last in the closing below, a closing that ran past its time on a busy Windows PC
    // returned from stop() with that worker still running. If they cannot be let go, the stop
    // says it did not finish, but the rest of her still closes: her database left open as well
    // would be worse. Their helper leaving (Linux) is waited for last, within the stop's time.
    const hands = this.platformAdapter;
    this.platformAdapter = null;
    let handsHeld = false;
    let handsGone: void | Promise<void> = undefined;
    try {
      handsGone = hands?.dispose?.();
    } catch (error) {
      handsHeld = true;
      this.uiBridge.onError?.("daemon:stop:hands", error);
    }
    this.theseTwo.stop(); // his marks go, and the kept switch hold before the switch stops

    for (const timer of this.timers) clearTimeout(timer);
    this.timers.length = 0;

    if (this.healthyTimer) {
      clearTimeout(this.healthyTimer);
      this.healthyTimer = null;
    }
    // Her voice and ears too, before the first wait: what is waiting to be heard is not heard.
    const { voiceClosed, earsClosed } = this.voiceAudio.beginClose();
    await this.startupGuard?.markBootHealthy().catch(() => undefined);

    if (this.watchTimer) {
      clearInterval(this.watchTimer);
      this.watchTimer = null;
    }
    if (this.dreamingTimer) {
      clearInterval(this.dreamingTimer);
      this.dreamingTimer = null;
    }
    if (this.offlineTimer) {
      clearInterval(this.offlineTimer);
      this.offlineTimer = null;
    }
    if (this.ritualsTimer) {
      clearInterval(this.ritualsTimer);
      this.ritualsTimer = null;
    }
    this.osEventBusFocusUnsub?.();
    this.osEventBusFocusUnsub = null;
    this.episodicOsBusUnsub?.();
    this.episodicOsBusUnsub = null;
    this.lastFocusCompanyActive = false;
    await this.heldForLater?.stop();
    this.heldForLater = null;
    this.calmFabric?.dispose();
    this.calmFabric = null;
    this.attentionArbiter?.dispose();
    this.attentionArbiter = null;
    await this.interruptionTelemetry?.flush().catch(() => undefined);
    this.interruptionTelemetry = null;
    this.callHushingMonitor?.dispose();
    this.callHushingMonitor = null;
    this.osEventBus?.dispose();
    this.osEventBus = null;
    this.memoryDreamer = null;
    this.skillLoader = null;
    this.importedSkillRecord = null;
    await this.syncConnectors.flushPendingMemoryOsSync().catch(() => undefined);
    this.syncConnectors.resetSyncHandles();
    this.vaultRagIndex = null;
    this.vaultRagRootsKey = "";
    this.vaultRagIndexing = null;
    this.reminders?.stop();
    this.fastVoiceTimers?.stop();
    this.orders?.dispose();
    this.noticeWatch?.dispose();
    this.agendaWatch?.stop();
    await this.v5Handlers.roomProtocols.dispose().catch(() => undefined);
    await this.v5Handlers.reachyMini.dispose().catch(() => undefined);
    await this.v5Handlers.a2aFleet.dispose().catch(() => undefined);
    void this.sight?.rest();

    const closing = (async () => {
      // Her conversation first: the reply being written is stopped, and it and every save her
      // replies queued are written before anything that can be slow to close. A quit gives this
      // closing 5 s and then the app exits. Saved last, as it was, behind an MCP server that
      // would not exit, the reply he quit during and his message that started it were lost.
      // Bounded on its own, so a reply that will not end or a disk that will not write cannot
      // keep the rest of her from closing.
      const talking = this.brain;
      if (talking) {
        const waitMs = this.options.conversationSaveWaitMs ?? CONVERSATION_SAVE_WAIT_MS;
        if (!(await settledWithin(talking.hold(), waitMs))) {
          console.warn(
            `[daemon] Her conversation was still being saved after ${waitMs} ms. The rest of her closes now, and her last replies may not be kept.`,
          );
        }
      }

      // Stop registered subsystems in reverse registration order.
      const reversed = [...this.subsystems.values()].reverse();
      for (const sub of reversed) {
        if (!sub.started || !sub.hooks.stop) continue;
        try {
          await sub.hooks.stop(this.buildSubsystemContext());
        } catch (err) {
          this.uiBridge.onError?.(`subsystem:${sub.name}:stop`, err);
        }
        sub.started = false;
      }

      await this.ipcServer?.stop().catch(() => undefined);
      this.ipcServer = null;

      await this.buildWatch.stop().catch(() => undefined);
      await this.ambientContinuity.stop().catch(() => undefined);
      await this.watchSupervisor.stop().catch(() => undefined);
      this.evolutionSdft.reset();
      this.disconnectCharacterState?.();
      this.disconnectCharacterState = null;
      this.sharedAttention = null;
      await this.proactiveTuning?.flush().catch(() => undefined);
      this.proactiveTuning = null;
      this.handoffContinuity = null;
      await this.reach?.dispose().catch(() => undefined);
      await this.fastVoiceTimers?.flush().catch(() => undefined);
      await this.missionInbox?.flush().catch(() => undefined);
      if (getDefaultMissionInbox() === this.missionInbox) {
        setDefaultMissionInbox(null);
      }
      await this.visionSidecar?.dispose().catch(() => undefined);
      this.visionSidecar = null;
      this.visualGrounder = null;
      await this.cloudCascade.disposeManagedLlamaServer();
      this.cloudProfileCard = null;
      this.lessons = null;
      this.communityKeyStore = null;
      await this.embedder?.dispose().catch(() => undefined);
      this.embedder = null;
      await this.resourceGovernor?.dispose().catch(() => undefined);
      this.resourceGovernor = null;
      this.customBrainManager = null;
      this.companionState = null;
      await this.dailyRituals?.flush().catch(() => undefined);
      this.dailyRituals = null;
      await this.stories?.store.flush().catch(() => undefined);
      this.stories = null;
      await this.openLoops?.flush().catch(() => undefined);
      this.openLoops = null;
      this.contextPulse?.dispose();
      this.contextPulse = null;
      this.acousticEventLoop?.stop?.();
      await Promise.resolve(this.acousticEventLoop?.dispose?.()).catch(() => undefined);
      this.acousticEventLoop = null;
      await this.backgroundBrowserHands?.dispose().catch(() => undefined);
      this.backgroundBrowserHands = null;
      this.semanticBridgeStack?.dispose();
      this.semanticBridgeStack = null;
      await this.ideBridgeServer?.stop().catch(() => undefined);
      this.ideBridgeServer = null;
      this.ideBridgeRedaction = null;
      await this.windowsAgentPlatform?.dispose().catch(() => undefined);
      this.windowsAgentPlatform = null;
      this.mcpSemanticBridge = null;
      await this.mcpHub?.closeAll().catch(() => undefined);
      this.mcpHub = null;
      this.mcpLockfileStore = null;
      // Hands a start still under way made after the stop began (let go above otherwise).
      const lateHandsGone = this.platformAdapter?.dispose?.();
      this.platformAdapter = null;
      await this.searchBudget?.flush().catch(() => undefined);
      await this.tacticalOfficer?.stop().catch(() => undefined);
      this.tacticalOfficer = null;
      this.initiative?.dispose();
      await this.gameWatch?.stop().catch(() => undefined);
      await this.missions?.stopAll().catch(() => undefined);
      await this.board?.dispose().catch(() => undefined);
      await this.research?.stopAll().catch(() => undefined);
      await this.actions?.flush().catch(() => undefined);
      await Promise.allSettled([this.traceFile.whenWritten(), this.trainingSink.whenWritten()]);

      const closingBrain = this.brain;
      this.brain = null;
      this.safetyHandle = null;
      this.ecosystemHandle = null;
      await this.guidedCoach?.dispose().catch(() => undefined);
      this.guidedCoach = null;
      this.practiceRuns = null;
      this.spatialBinder = null;
      this.semanticResolver = null;
      await closingBrain?.dispose().catch(() => undefined);
      await this.pluginLifecycle.dispose();
      await this.screenTimeline?.stop().catch(() => undefined);
      this.screenTimeline = null;
      this.connectorManager = null;
      this.store?.close();
      this.store = null;
      this.encryptedStore = null;
      await voiceClosed;
      await earsClosed;
      await Promise.all([handsGone, lateHandsGone]);
      await stopAccessibilitySwitch(this.accessibilitySwitch); // last, after her hands
    })();

    let brokeOff = false;
    const inTime = await settledWithin(
      closing.catch((error: unknown) => {
        brokeOff = true;
        this.uiBridge.onError?.("daemon:stop", error);
      }),
      timeoutMs,
    );

    // Whatever was still in her transient folders goes with her.
    const transient = this.transient;
    this.transient = null;
    await transient?.release().catch(() => undefined);

    this.started = false;
    this.stopping = false;
    return inTime && !brokeOff && !handsHeld;
  }
}

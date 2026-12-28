import { randomBytes } from "node:crypto";
import { join } from "node:path";
import type { ActionLog } from "../core/actionLog.ts";
import type { ActionTransactionRunner } from "../core/actionTransaction.ts";
import type { AgentQueueManager } from "../core/agentQueue.ts";
import type { PluginToolExecutor } from "../core/agentTools.ts";
import type { Agenda } from "../core/agenda.ts";
import type { AgendaWatch } from "../core/agendaWatch.ts";
import type { AntiCheatBoundaryGuard } from "../core/antiCheatGuard.ts";
import type { AttentionArbiter } from "../core/attention.ts";
import type { BuildWatchSupervisor } from "../core/buildWatchSupervisor.ts";
import type { ConversationArchive } from "../core/archive.ts";
import type { BackgroundBrowserHands } from "../core/backgroundBrowserHands.ts";
import type { Brain, TurnModelOverride } from "../core/brain.ts";
import type { CloudProfileCardStore } from "../core/cloudProfileCard.ts";
import type { CommunityPublisherKeyring } from "../core/communityPublisherKeys.ts";
import { ConfigStore, type Config } from "../core/config.ts";
import type { CompanionStateStore } from "../core/companionState.ts";
import type { SemanticContextPulse } from "../core/contextPulse.ts";
import type { DailyRitualsManager } from "../core/dailyRituals.ts";
import type { InterruptionTelemetryStore } from "../core/interruptionTelemetry.ts";
import type { CustomBrainModelManager } from "../core/customBrainModel.ts";
import type { ResourceGovernor } from "../core/resourceGovernor.ts";
import type { ConfigRedactionSource } from "../core/supportBundle.ts";
import { maskConfigSecrets } from "../core/configSecrets.ts";
import {
  getAtConfigPath,
  lockedConfigStorage,
  type RejectedConfig,
} from "../core/sealedConfig.ts";
import { leftBehindFor } from "../core/sealedSince.ts";
import type { SessionContinuityManager } from "../core/continuity.ts";
import type { HandoffContinuityManager } from "../core/handoffContinuity.ts";
import type { SafetySubsystemHandle } from "../core/costAudit.ts";
import type { CrossDeviceDispatcher } from "../core/crossDevice.ts";
import type { DataRoutingPolicy } from "../core/dataRoutingPolicy.ts";
import type { LocalEmbedder } from "../core/embedder.ts";
import type { HelperModelKey, HelperModelStatus, MayDownloadHelper } from "../core/helperModels.ts";
import type { EncryptedStore, KeyUnavailableError } from "../core/encryptedStore.ts";
import type { LocalEngine } from "../core/engine.ts";
import { type EnvironmentFacts } from "../core/environment.ts";
import type { EpisodicGraph } from "../core/episodic.ts";
import type { FastFollowUps } from "../core/fastFollowUps.ts";
import type {
  FastVoiceCommandResult,
  FastVoiceLatencyTelemetry,
  FastVoiceTimerManager,
} from "../core/fastVoiceCommands.ts";
import type { Fleet } from "../core/fleet.ts";
import type { GameWatch } from "../core/gameWatch.ts";
import type { GuidedCoach } from "../core/guidedCoach.ts";
import type { HybridPipeline } from "../core/hybridPipeline.ts";
import type { IsolatedWorkspaceManager } from "../core/isolatedWorkspace.ts";
import type { Initiative } from "../core/initiative.ts";
import type { TacticalOfficerController } from "../core/tacticalOfficer.ts";
import type { WindowsAgentPlatformController } from "../core/windowsAgentPlatform/index.ts";
import { createOffTacticalOfficerStatus, type TacticalOfficerStatus } from "../shared/tacticalOfficer.ts";
import { createOffWindowsAgentPlatformStatus, type WindowsAgentPlatformStatus } from "../shared/windowsAgentPlatform.ts";
import type { Learner, Learned } from "../core/learner.ts";
import type { LessonsStore } from "../core/lessons.ts";
import type {
  EcosystemSubsystemHandle,
  ListenersRuntimeStatus,
} from "../core/localApiServer.ts";
import type { McpHub} from "../core/mcpClient.ts";
import { type McpPendingDriftReview, type McpServerConfig } from "../core/mcpClient.ts";
import type { McpLockfileStore } from "../core/mcpLockfile.ts";
import type { AcousticClassification } from "../core/acousticEvents.ts";
import type { AcousticClassifierStatusView } from "../shared/phase3SettingsIpc.ts";
import type {
  PluginConnectionActionResult,
  PluginConnectionRef,
  PluginConnectionSaveInput,
  PluginConnectionsView,
} from "../shared/pluginConnections.ts";
import type { MemoryStore } from "../core/memory.ts";
import type {
  ConnectorKind,
  ConnectorOptInState,
  ConnectorPurgeResult,
  MemoryConnectorManager,
  ScreenTimelineConnector,
} from "../core/memoryConnectors/index.ts";
import type { MemoryDreamer} from "../core/memoryDreamer.ts";
import { type DreamingReport } from "../core/memoryDreamer.ts";
import type { ApprovalDesk } from "../core/missionApproval.ts";
import { type MissionInboxStore } from "../core/missionInbox.ts";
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
import { readPersistedPrivacyChoices } from "../core/privacyLifecycle.ts";
import { consentRequiredMessage, createModelCallGate, OffMachineRefusedError, type ModelCallGate } from "../core/modelCallGate.ts";
import type { ModelRouter, TaskRoutingContext } from "../core/modelRouter.ts";
import type { ManagedLlamaServerBackend } from "../core/llamaServerBackend.ts";
import type { NoticeWatch } from "../core/notices.ts";
import type { OnnxSpanVerifier, OnnxSpanVerifierStatus } from "../core/onnxSpanVerifier.ts";
import type {
  OfflineCoordinator} from "../core/offlineCoordinator.ts";
import {
  type DeferredOutboxJob,
  type OfflineState,
} from "../core/offlineCoordinator.ts";
import { offMachineConsentKey, type EffectiveInferenceLocality } from "../core/openaiBackend.ts";
import type { PolicyContext } from "../core/permissions.ts";
import type { PeerStateSyncEngine } from "../core/peerSync.ts";
import type { IdeBridgeRedactionConfig, IdeBridgeServer } from "../core/ideBridge.ts";
import type { OpenLoopTracker } from "../core/openLoops.ts";
import { PlaceEraser } from "../core/erasurePlaces.ts";
import { daemonReadableFiles, daemonWordStores } from "./runtime/wordStores.ts";
import type { OsContextEventBus } from "../core/osEventBus.ts";
import type { PracticeRuns } from "../core/practiceRun.ts";
import type { PluginSandbox } from "../core/pluginSandbox.ts";
import type { PluginRegistry } from "../core/pluginSdk.ts";
import type { PluginSandboxPlatformSummary } from "../shared/wasmPluginSandbox.ts";
import { ToolSequenceGuard, type PluginActionTraits } from "../core/riskRules.ts";
import {
  configFile,
  dataDir,
  distilledSftFile,
  exportsDir,
  herPrivateDirs,
  resolveBundledRoot,
  tracesFile,
  trainingPairsFile,
  workspaceDir,
} from "../core/paths.ts";
import { type PlatformAdapter } from "../core/platform/adapter.ts";
import type { XdgDesktopPortalAdapter } from "../core/platform/xdgPortal.ts";
import type { ProviderAdapter } from "../core/providers/index.ts";
import { getLastMixedRestoreWarning, type ProfileRestoreMixedStateWarning } from "../core/profileBackup.ts";
import type { Reach } from "../core/reach.ts";
import type { SemanticCommandCache } from "../core/semanticCache.ts";
import { type AccessibilitySwitch } from "../core/accessibilitySwitch.ts";
import type { Recall } from "../core/recall.ts";
import type { ReminderStore } from "../core/reminders.ts";
import type { ResearchDesk } from "../core/research.ts";
import type { RoutineWatch } from "../core/routines.ts";
import type { StartupGuard} from "../core/safeMode.ts";
import { type BootStartStatus } from "../core/safeMode.ts";
import type { SearchBudget } from "../core/searchBudget.ts";
import type {
  BrowserStepUpRequest,
  LiveSemanticBridgeStack,
  McpSemanticBridge,
  SemanticResolver,
} from "../core/semanticBridge.ts";
import type { Sight } from "../core/sight.ts";
import type { MigrationImportReport, MigrationSourceKind } from "../core/migrationImport.ts";
import type { CompiledSkillStore } from "../core/skillCompiler.ts";
import { type SkillIndexEntry, type SkillMdLoader } from "../core/skillMdLoader.ts";
import { type ImportedSkillEntry, type ImportedSkillRecord } from "../core/importedSkillRecord.ts";
import type { SpatialContextBinder } from "../core/spatialBinding.ts";
import { excerpt, type StandingOrders } from "../core/standingOrders.ts";
import { CharacterStateMachine } from "../core/characterState.ts";
import type { CompanionSenses } from "../core/companionSenses.ts";
import { MoodStateChannel } from "../core/moodStream.ts";
import type { ProactiveEmission, ProactiveTuningEngine } from "../core/proactiveTuning.ts";
import type { SharedAttention } from "../core/sharedAttention.ts";
import type { CalmProactivityFabricHandle } from "../core/calmProactivityFabric.ts";
import { TurnHookPipeline } from "../core/turnHooks.ts";
import type { DiagnoseRedBuildContext, UnrealBuildWatcher, UnrealRedBuildDiagnosis } from "../core/unrealBuildWatch.ts";
import type { HerStore } from "../core/store.ts";
import type { Stories } from "../core/storyOffers.ts";
import type { MemorySyncBridge } from "../core/sync/memorySyncBridge.ts";
import type { SyncPairing } from "../core/sync/syncPairing.ts";
import { TraceKeeper } from "../core/trace.ts";
import { TraceFile } from "../core/traceFile.ts";
import { TrainingSink } from "../core/trainingExport.ts";
import { type LeftBehind, type TransientDirs } from "../core/transientDirs.ts";
import type { VaultRagIndex} from "../core/vaultRag.ts";
import { type VaultReindexStats } from "../core/vaultRag.ts";
import type { LlamaVisionSidecar } from "../core/visionSidecar.ts";
import type { HybridVisualGrounder } from "../core/visualGrounder.ts";
import type { DaemonVoiceStatus, ShippedVoice, Speech, SpeechRequest } from "../core/voice/daemonVoice.ts";
import {
  bridgeNativeMediaStateToCallHushing,
  type CallHushingMonitor,
  type NativeSubstrateMediaStateLike,
} from "../core/voice/callHushing.ts";
import type { HeardAudioFormat } from "../core/voice/heardAudio.ts";
import type { WorkflowRecorder } from "../core/workflowRecorder.ts";
import type { WorkflowRunner } from "../core/workflowRunner.ts";
import type { BrainEvent, ConversationsForgotten, StageEmbodimentConfig } from "../shared/ipc.ts";
import {
  resolveLocalIpcPrincipal,
  type DaemonIpcServer,
  type DaemonRpcContext,
  type DaemonRpcHandler,
} from "./ipcServer.ts";
import { generateServiceUnit, type ServiceUnitOptions } from "./serviceUnits.ts";
import type { HeldForLater } from "./heldForLaterWiring.ts";
import type { AgencyMissionController } from "./handlers/agencyMissionHandlers.ts";
import {
  deriveSharedAttentionGazeSignal,
  type AmbientContinuityController,
} from "./handlers/ambientContinuityHandlers.ts";
import {
  createDreamingAndSdftInterval,
  openHerStoreWithAbort,
  type EvolutionSdftController,
} from "./handlers/evolutionSdftHandlers.ts";
import type { P6AmbientAndAncsSubsystems } from "../core/ambientPresence.ts";
import type { AsyncLongBuildTracker } from "../core/unrealBuildWatch.ts";
import type { BrainWarmUp } from "./handlers/brainWarmUp.ts";
import type { BuildWatchHandlers } from "./handlers/buildWatchHandlers.ts";
import { lessonOutcomeDeps, practiceRunsFor } from "./handlers/lessonsHandlers.ts";
import type { CloudCascadeController } from "./handlers/cloudCascadeHandlers.ts";
import type { RecallModelStatus } from "./handlers/helperModelDownloads.ts";
import type { TheseTwoWiring } from "./theseTwoWiring.ts";
import type { WatchSupervisorHandlers } from "./handlers/watchSupervisorHandlers.ts";
import type {
  ChatHoldController,
  ChatSendInput,
  ChatSendResult,
} from "./handlers/chatHoldHandlers.ts";
import type { CompanionController, PresenceSnapshot } from "./handlers/companionHandlers.ts";
import type { ConfigRecoveryController } from "./handlers/configRecoveryHandlers.ts";
import type {
  PluginLifecycleController,
  PluginListItem,
  PendingPluginApprovalsResult,
} from "./handlers/pluginLifecycleHandlers.ts";
import type {
  DreamingStatusSnapshot,
  SyncConnectorsController,
  SyncStatusSnapshot,
} from "./handlers/syncConnectorsHandlers.ts";
import type { HearingTranscriber, VoiceAudioController } from "./handlers/voiceAudioHandlers.ts";
import type {
  DuplexTaskResolveRequest,
  DuplexTaskResolveResult,
  DuplexVoiceConfigureRequest,
  DuplexVoiceProbeResult,
  DuplexVoiceStatusView,
} from "../shared/nativeVoiceIpc.ts";
import type { RoomProtocolsController } from "./handlers/roomProtocolsHandlers.ts";
import type { WorldProactivityController } from "./handlers/worldProactivityHandlers.ts";
import type { ProjectGraphController } from "./handlers/projectGraphHandlers.ts";
import type { ReachyMiniController } from "./handlers/reachyMiniHandlers.ts";
import type { A2aFleetController } from "./handlers/a2aFleetHandlers.ts";
import type { SubWorkerCowController } from "./handlers/subWorkerCowHandlers.ts";
import type {
  HardwareLockPolicyDecision,
  WebAuthnAssertionResult,
  WebAuthnAssertionSubmission,
} from "../core/hardwarePresenceAuth.ts";
import type { HardwareAuthConciergeController } from "./handlers/hardwareAuthConciergeHandlers.ts";
import type { SpatialMemoryController } from "./handlers/spatialMemoryHandlers.ts";
import type { ExecutionEngineRpcController } from "./handlers/executionEngineHandlers.ts";
import type { HomeClusterController } from "./handlers/homeClusterHandlers.ts";
import type { DurableHtnController } from "./handlers/durableHtnHandlers.ts";
import type { VHarnessController } from "./handlers/vharnessHandlers.ts";
import type { ProjectLoraDgmController } from "./handlers/projectLoraDgmHandlers.ts";
import type { CausalGroundController } from "./handlers/causalGroundHandlers.ts";
import type { Sel4EdgeController } from "./handlers/sel4EdgeHandlers.ts";
import type { OmniShadowController } from "./handlers/omniShadowHandlers.ts";
import type { RoomTwinController } from "./handlers/roomTwinHandlers.ts";
import type { RoboticsSafetyController } from "./handlers/roboticsSafetyHandlers.ts";
import type { VisionVpiController } from "./handlers/visionVpiHandlers.ts";
import type { WhiteBoxProbeController } from "./handlers/whiteBoxProbeHandlers.ts";
import type { V5RuntimeHandlers } from "./handlers/v5RuntimeWiring.ts";

import { PointerTakeover } from "./pointerTakeover.ts";
import { StartGate } from "./startGate.ts";
import { type RegisteredSubsystemEntry } from "./bootstrap/brainAndSubsystems.ts";
import { createDaemonRuntimeHandlers } from "./bootstrap/runtimeHandlers.ts";
import { startAstraDaemon, stopAstraDaemonWithin } from "./runtime/lifecycle.ts";
import {
  getDaemonListenersStatus,
  getDaemonPluginPolicyContext,
  getDaemonWeatherAllowedPlaces,
  setDaemonAcousticEventLoop,
  setDaemonSessionLocalOnlyLocked,
  setDaemonWeatherAllowedPlaces,
  setDaemonWorkspaceWorkflowHandles,
  syncDaemonListenersFromConfig,
  buildDaemonCoreRpcHandlersFromSelf,
  buildDaemonSubsystemContext,
  emitDaemonBrainEvent,
  ensureDaemonIpcServerStarted,
  forgetDaemonPastExchanges,
  getDaemonHealth,
  getDaemonStatus,
  handleDaemonFastVoiceUtterance,
  hasDaemonSavedUserData,
  invokeDaemonRpc,
  killDaemonSyncHandsOff,
  pauseDaemonActiveQueueJobs,
  quiesceDaemonForProfileReplace,
  registerDaemonSubsystem,
  reindexDaemonVault,
  scheduleDaemonBgServices,
  sendDaemonChat,
  setDaemonAcousticClassifierEnabled,
  setDaemonConfigAt,
  setDaemonHandsOff,
  setDaemonP6Locked,
  startDaemonShipServices,
  syncDaemonVaultRagFromConfig,
} from "./runtime/operations.ts";
import type { DaemonHealthReport, DaemonRuntimeHost, DaemonStatusReport } from "./runtime/types.ts";
import type {
  DaemonSubsystemContext,
  SubsystemLifecycleHooks,
  DaemonUiBridge,
  AstraDaemonOptions,
} from "./runtimeTypes.ts";
export type { DaemonSubsystemContext, SubsystemLifecycleHooks, DaemonUiBridge, AstraDaemonOptions };
export type { HearingTranscriber, RecallModelStatus };


type RegisteredSubsystem = RegisteredSubsystemEntry;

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
  private handsOffEpoch = 0;
  private handsOffChain: Promise<void> = Promise.resolve();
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
  private semanticCache: SemanticCommandCache | null = null;
  private ritualsTimer: NodeJS.Timeout | null = null;
  private ideBridgeServer: IdeBridgeServer | null = null;
  private ideBridgeRedaction: IdeBridgeRedactionConfig | null = null;
  private semanticBridgeStack: LiveSemanticBridgeStack | null = null;
  private backgroundBrowserHands: BackgroundBrowserHands | null = null;
  private contextPulse: SemanticContextPulse | null = null;
  private visualGrounder: HybridVisualGrounder | null = null;
  private actionTransactionRunner: ActionTransactionRunner | null = null;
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
  private onnxSpanVerifier: OnnxSpanVerifier | null = null;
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
  /** Takes what is erased or forgotten out of every place that keeps words (`shared/wordPlaces.ts`). */
  readonly wordPlaces: PlaceEraser;
  private readonly pluginLifecycle: PluginLifecycleController;
  private readonly agencyMission: AgencyMissionController;
  private readonly cloudCascade: CloudCascadeController;
  private readonly syncConnectors: SyncConnectorsController;
  private readonly companion: CompanionController;
  private readonly chatHold: ChatHoldController;
  private readonly brainWarmUp: BrainWarmUp;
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
    this.wordPlaces = new PlaceEraser({
      dataDir: this.dataPath,
      stores: () => daemonWordStores(this as unknown as DaemonRuntimeHost),
      encryptedStore: () => this.encryptedStore,
      herStore: () => this.store,
      readable: () => daemonReadableFiles(this as unknown as DaemonRuntimeHost),
      warn: (message, error) => console.warn(`[daemon] ${message}:`, error),
    });
    this.trainingSink = new TrainingSink({
      pairsFile: trainingPairsFile(this.dataPath),
      sftFile: distilledSftFile(this.dataPath),
      systemPrompt: () => this.brain?.instructions() ?? "",
    });
    const handlers = createDaemonRuntimeHandlers({
      daemon: this,
      options: this.options,
      config: this.config,
      uiBridge: this.uiBridge,
      dataPath: this.dataPath,
      workspacePath: this.workspacePath,
      sequenceGuard: this.sequenceGuard,
      syncingRecoveryIds: this.syncingRecoveryIds,
      offMachineConsentedTargets: this.offMachineConsentedTargets,
      unrealBuildWatchers: this.unrealBuildWatchers,
      getPluginPolicyContext: () => this.getPluginPolicyContext(),
      getEmbedder: () => this.embedder,
      getTransientDirs: () => this.transient,
      herPrivateDirs: () => this.herPrivateDirs(),
      deferRemoteMcpWhileOffline: () => this.deferRemoteMcpWhileOffline(),
      activeMcpServers: () => this.activeMcpServers(),
      syncWithPairedPeers: () => this.syncWithPairedPeers(),
      syncVaultRagFromConfig: () => this.syncVaultRagFromConfig(),
      syncDreamingTimer: () => this.syncDreamingTimer(),
      syncOfflineTimer: () => this.syncOfflineTimer(),
      showNotice: (text) => this.showNotice(text),
      getImportedSkillRecord: () => this.importedSkillRecord,
      getRoutines: () => this.routines,
      getStopSignal: () => this.untilStopped.signal,
      getLastTurnEndedAtMs: () => this.lastTurnEndedAtMs,
      isScreenLocked: () => this.screenLocked,
      getIdeBridgeRedaction: () => this.ideBridgeRedaction,
      isLockedErrorPresent: () => this.lockedError !== null,
      setLegacyLeftBehind: (left) => {
        this.legacyLeftBehind = left;
      },
      emitBrainEvent: (event) => this.emitBrainEvent(event),
      getAccessibilitySwitch: () => this.accessibilitySwitch,
      onUnlockedStore: async (unlockedStore) => {
        await this.finishBootWithUnlockedStore(unlockedStore);
      },
    });
    this.pluginLifecycle = handlers.pluginLifecycle;
    this.agencyMission = handlers.agencyMission;
    this.cloudCascade = handlers.cloudCascade;
    this.syncConnectors = handlers.syncConnectors;
    this.companion = handlers.companion;
    this.chatHold = handlers.chatHold;
    this.brainWarmUp = handlers.brainWarmUp;
    this.watchSupervisor = handlers.watchSupervisor;
    this.voiceAudio = handlers.voiceAudio;
    this.v5Handlers = handlers.v5Handlers;
    this.configRecovery = handlers.configRecovery;
    this.ambientContinuity = handlers.ambientContinuity;
    this.buildWatch = handlers.buildWatch;
    this.theseTwo = handlers.theseTwo;
    this.evolutionSdft = handlers.evolutionSdft;
  }

  private runtimeHost(): DaemonRuntimeHost {
    return this as unknown as DaemonRuntimeHost;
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
  /** Where isolated mission git worktrees persist across normal restarts: outside the data folder. */
  getWorktreesRuntimeDir(): string {
    return this.transientDirs().worktrees;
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
        ...(this.transient
          ? [this.transient.scratch, this.transient.workspaces, this.transient.worktrees]
          : []),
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
    return setDaemonConfigAt(this.runtimeHost(), path, value, options);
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
  getRestoreMixedStateWarning(): ProfileRestoreMixedStateWarning | null {
    return getLastMixedRestoreWarning(this.dataPath);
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
  getMemoryV7() {
    return this.v5Handlers.memoryV7;
  }
  getProactivityV7() {
    return this.v5Handlers.proactivityV7;
  }
  getProceduralSkills() {
    return this.v5Handlers.memoryV7.getProceduralSkillStoreIfUnlocked();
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
    setDaemonP6Locked(this.runtimeHost(), locked);
  }
  killSyncHandsOff(off: boolean): void {
    killDaemonSyncHandsOff(this.runtimeHost(), off);
  }
  async setSessionLocalOnlyLocked(locked: boolean): Promise<void> {
    return setDaemonSessionLocalOnlyLocked(this.runtimeHost(), locked);
  }
  isSessionLocalOnlyLocked(): boolean {
    return (
      readPersistedPrivacyChoices(this.config).sessionLocalOnlyLocked === true ||
      this.engine?.isSessionLocalOnly() === true
    );
  }
  getBrainWarmUp(): BrainWarmUp {
    return this.brainWarmUp;
  }
  getBuildWatchHandlers(): BuildWatchHandlers {
    return this.buildWatch;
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
  getActionTransactionRunner(): ActionTransactionRunner | null {
    return this.actionTransactionRunner;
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
  getOnnxSpanVerifier(): OnnxSpanVerifier | null {
    return this.onnxSpanVerifier;
  }
  setOnnxSpanVerifier(verifier: OnnxSpanVerifier | null): void {
    this.onnxSpanVerifier = verifier;
  }
  getOnnxSpanVerifierStatus(): OnnxSpanVerifierStatus | null {
    return this.onnxSpanVerifier?.getStatus() ?? null;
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
  getSubWorkerCow(): SubWorkerCowController {
    return this.v5Handlers.subWorkerCow;
  }
  getVisionVpi(): VisionVpiController {
    return this.v5Handlers.visionVpi;
  }
  getHardwareAuthConcierge(): HardwareAuthConciergeController {
    return this.v5Handlers.hardwareAuthConcierge;
  }
  evaluateVaultUnlockGate(input: {
    readonly receiptId?: string;
    readonly passphraseVerified?: boolean;
  }): Promise<HardwareLockPolicyDecision> {
    return this.v5Handlers.hardwareAuthConcierge.evaluateVaultUnlockGate(input);
  }
  evaluateHighImpactApprovalGate(input: {
    readonly approvalId: string;
    readonly receiptId?: string;
    readonly method?: "webauthn_uv_proof" | "passphrase_fallback" | "software_prompt";
    readonly passphraseVerified?: boolean;
  }): Promise<HardwareLockPolicyDecision> {
    return this.v5Handlers.hardwareAuthConcierge.evaluateHighImpactApprovalGate(input);
  }
  verifyHardwareUnlockAssertion(
    submission: WebAuthnAssertionSubmission,
    options?: { readonly requirePrf?: boolean },
  ): Promise<WebAuthnAssertionResult> {
    return this.v5Handlers.hardwareAuthConcierge.verifyHardwareUnlockAssertion(submission, options);
  }
  getSpatialMemory(): SpatialMemoryController {
    return this.v5Handlers.spatialMemory;
  }
  getExecutionEngine(): ExecutionEngineRpcController {
    return this.v5Handlers.executionEngine;
  }
  getHomeCluster(): HomeClusterController {
    return this.v5Handlers.homeCluster;
  }
  getDurableHtn(): DurableHtnController {
    return this.v5Handlers.durableHtn;
  }
  getWhiteBoxProbes(): WhiteBoxProbeController {
    return this.v5Handlers.whiteBoxProbes;
  }
  getVHarness(): VHarnessController {
    return this.v5Handlers.vharness;
  }
  getProjectLoraDgm(): ProjectLoraDgmController {
    return this.v5Handlers.projectLoraDgm;
  }
  getCausalGround(): CausalGroundController {
    return this.v5Handlers.causalGround;
  }
  getSel4Edge(): Sel4EdgeController {
    return this.v5Handlers.sel4Edge;
  }
  getOmniShadow(): OmniShadowController {
    return this.v5Handlers.omniShadow;
  }
  getRoomTwin(): RoomTwinController {
    return this.v5Handlers.roomTwin;
  }
  getRoboticsSafety(): RoboticsSafetyController {
    return this.v5Handlers.roboticsSafety;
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
    setDaemonWeatherAllowedPlaces(this.runtimeHost(), places);
  }
  getWeatherAllowedPlaces(): readonly string[] {
    return getDaemonWeatherAllowedPlaces(this.runtimeHost());
  }
  hasSavedUserData(): boolean {
    return hasDaemonSavedUserData(this.runtimeHost());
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
  private async ensureIpcServerStarted(localPrincipal: string): Promise<void> {
    return ensureDaemonIpcServerStarted(this.runtimeHost(), localPrincipal);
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
  setAcousticEventLoop(loop: DaemonRuntimeHost["acousticEventLoop"]): void {
    setDaemonAcousticEventLoop(this.runtimeHost(), loop);
  }
  getAcousticEventLoop(): DaemonRuntimeHost["acousticEventLoop"] {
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
    return setDaemonAcousticClassifierEnabled(this.runtimeHost(), enabled);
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
    handles: Parameters<typeof setDaemonWorkspaceWorkflowHandles>[1],
  ): void {
    setDaemonWorkspaceWorkflowHandles(this.runtimeHost(), handles);
  }
  async pauseActiveQueueJobs(reason = "hands-off enabled"): Promise<number> {
    return pauseDaemonActiveQueueJobs(this.runtimeHost(), reason);
  }
  async setHandsOff(off: boolean): Promise<void> {
    return setDaemonHandsOff(this.runtimeHost(), off);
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
    return getDaemonPluginPolicyContext(this.runtimeHost());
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
    return syncDaemonListenersFromConfig(this.runtimeHost());
  }
  getListenersStatus(): ListenersRuntimeStatus {
    return getDaemonListenersStatus(this.runtimeHost());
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
  async forgetPastExchanges(): Promise<ConversationsForgotten> {
    return forgetDaemonPastExchanges(this.runtimeHost());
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
    return quiesceDaemonForProfileReplace(this.runtimeHost(), options);
  }

  private buildSubsystemContext(): DaemonSubsystemContext {
    return buildDaemonSubsystemContext(this.runtimeHost());
  }

  /**
   * Registers an M2–M6 subsystem with ordered start, reverse-order stop, health probing,
   * and optional namespaced IPC RPC handlers.
   */
  registerSubsystem(name: string, hooks: SubsystemLifecycleHooks): void {
    registerDaemonSubsystem(this.runtimeHost(), name, hooks);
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
    return invokeDaemonRpc(this.runtimeHost(), method, params, ctx);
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
    return syncDaemonVaultRagFromConfig(this.runtimeHost());
  }

  /**
   * Reads the approved Vault folders again (the Workbench's Reindex), so files added or
   * changed since are searched. Null when no folder is approved.
   */
  async reindexVault(): Promise<VaultReindexStats | null> {
    return reindexDaemonVault(this.runtimeHost());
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
    return startAstraDaemon(this.runtimeHost());
  }

  private scheduleBackgroundServices(): void {
    scheduleDaemonBgServices(this.runtimeHost());
  }

  private startShipServices(workspace: string): void {
    startDaemonShipServices(this.runtimeHost(), workspace);
  }

  private emitBrainEvent(event: BrainEvent): void {
    emitDaemonBrainEvent(this.runtimeHost(), event);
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

  async health(): Promise<DaemonHealthReport> {
    return getDaemonHealth(this.runtimeHost());
  }

  async status(): Promise<DaemonStatusReport> {
    return getDaemonStatus(this.runtimeHost());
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
    ...args: Parameters<typeof handleDaemonFastVoiceUtterance> extends [DaemonRuntimeHost, ...infer R] ? R : never
  ): Promise<FastVoiceCommandResult> {
    return handleDaemonFastVoiceUtterance(this.runtimeHost(), ...args);
  }
  async hearSpeech(pcm: Buffer, format: HeardAudioFormat): Promise<{ text: string }> {
    return this.voiceAudio.hearSpeech(pcm, format);
  }
  canHearSpeech(): boolean {
    return this.voiceAudio.canHearSpeech();
  }
  getDuplexVoiceStatus(): DuplexVoiceStatusView {
    return this.voiceAudio.getDuplexVoiceStatus();
  }
  async configureDuplexVoice(patch: DuplexVoiceConfigureRequest): Promise<DuplexVoiceStatusView> {
    return this.voiceAudio.configureDuplexVoice(patch);
  }
  async probeDuplexSpeechEndpoint(endpointUrl?: string): Promise<DuplexVoiceProbeResult> {
    return this.voiceAudio.probeDuplexSpeechEndpoint(endpointUrl);
  }
  resolveDuplexTask(req: DuplexTaskResolveRequest): DuplexTaskResolveResult {
    return this.voiceAudio.resolveDuplexTask(req);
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
    return sendDaemonChat(this.runtimeHost(), params, onEvent);
  }

  private buildPresenceSnapshot(): PresenceSnapshot {
    return this.companion.buildPresenceSnapshot();
  }

  private buildCoreRpcHandlers(): Record<string, DaemonRpcHandler> {
    return buildDaemonCoreRpcHandlersFromSelf(this.runtimeHost(), {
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
    return stopAstraDaemonWithin(this.runtimeHost(), timeoutMs);
  }
}

import { randomBytes } from "node:crypto";
import { mkdir, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import type { ActionLog } from "../core/actionLog.ts";
import type { ActionTransactionRunner } from "../core/actionTransaction.ts";
import type { AgentQueueManager } from "../core/agentQueue.ts";
import type { PluginToolExecutor } from "../core/agentTools.ts";
import type { Agenda } from "../core/agenda.ts";
import type { AgendaWatch } from "../core/agendaWatch.ts";
import { AntiCheatBoundaryGuard } from "../core/antiCheatGuard.ts";
import type { AttentionArbiter } from "../core/attention.ts";
import type { BuildWatchSupervisor } from "../core/buildWatchSupervisor.ts";
import type { ConversationArchive } from "../core/archive.ts";
import type { BackgroundBrowserHands } from "../core/backgroundBrowserHands.ts";
import type { Brain, TurnModelOverride } from "../core/brain.ts";
import { gameOnCard as cardGameOnCard } from "../core/cardWatch.ts";
import type { CloudProfileCardStore } from "../core/cloudProfileCard.ts";
import type { CommunityPublisherKeyring } from "../core/communityPublisherKeys.ts";
import { ConfigStore, type Config } from "../core/config.ts";
import type { CompanionStateStore } from "../core/companionState.ts";
import type { SemanticContextPulse } from "../core/contextPulse.ts";
import type { DailyRitualsManager } from "../core/dailyRituals.ts";
import type { InterruptionTelemetryStore } from "../core/interruptionTelemetry.ts";
import type { CustomBrainModelManager } from "../core/customBrainModel.ts";
import {
  hasSavedUserDataFromSignals,
  shouldPromptRecoveryKey,
} from "../core/keyRecovery.ts";
import type { ResourceGovernor } from "../core/resourceGovernor.ts";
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
} from "../core/sealedSince.ts";
import type { SessionContinuityManager } from "../core/continuity.ts";
import type { HandoffContinuityManager } from "../core/handoffContinuity.ts";
import type { SafetySubsystemHandle } from "../core/costAudit.ts";
import type { CrossDeviceDispatcher } from "../core/crossDevice.ts";
import { DataRoutingPolicy } from "../core/dataRoutingPolicy.ts";
import type { LocalEmbedder } from "../core/embedder.ts";
import type { HelperModelKey, HelperModelStatus, MayDownloadHelper } from "../core/helperModels.ts";
import {
  dropOldClockTimes,
  EncryptedStore,
  KeyUnavailableError,
  RECOVERY_KEY_PENDING_NOTICE,
} from "../core/encryptedStore.ts";
import type { LocalEngine } from "../core/engine.ts";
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
import {
  persistPrivacyChoicesPatch,
  readPersistedPrivacyChoices,
} from "../core/privacyLifecycle.ts";
import { consentRequiredMessage, createModelCallGate, OffMachineRefusedError, type ModelCallGate } from "../core/modelCallGate.ts";
import type { ModelRouter, TaskRoutingContext } from "../core/modelRouter.ts";
import type { ManagedLlamaServerBackend } from "../core/llamaServerBackend.ts";
import type { NoticeWatch } from "../core/notices.ts";
import type { OnnxSpanVerifier, OnnxSpanVerifierStatus } from "../core/onnxSpanVerifier.ts";
import { hasRoutableNetworkInterface, OfflineCoordinator, type DeferredOutboxJob, type OfflineState } from "../core/offlineCoordinator.ts";
import { offMachineConsentKey, type EffectiveInferenceLocality } from "../core/openaiBackend.ts";
import type { PolicyContext } from "../core/permissions.ts";
import type { PeerStateSyncEngine } from "../core/peerSync.ts";
import type { IdeBridgeRedactionConfig, IdeBridgeServer } from "../core/ideBridge.ts";
import type { OpenLoopTracker } from "../core/openLoops.ts";
import type { OsContextEventBus } from "../core/osEventBus.ts";
import type { PracticeRuns } from "../core/practiceRun.ts";
import type { PluginSandbox } from "../core/pluginSandbox.ts";
import type { PluginRegistry } from "../core/pluginSdk.ts";
import type { PluginSandboxPlatformSummary } from "../shared/wasmPluginSandbox.ts";
import { killActiveWorkflows } from "../core/wasmWorkflowRunner.ts";
import { ToolSequenceGuard, type PluginActionTraits } from "../core/riskRules.ts";
import {
  configFile,
  dataDir,
  distilledSftFile,
  exportsDir,
  fleetDir,
  herPrivateDirs,
  memoryFile,
  resolveBundledRoot,
  searchCountFile,
  tracesFile,
  trainingPairsFile,
  workspaceDir,
} from "../core/paths.ts";
import { createPlatformAdapter, type PlatformAdapter } from "../core/platform/adapter.ts";
import { XdgDesktopPortalAdapter } from "../core/platform/xdgPortal.ts";
import type { ProviderAdapter } from "../core/providers/index.ts";
import {
  getLastMixedRestoreWarning,
  recoverInterruptedProfileRestore,
  sealPreRestoreBackups,
  type ProfileRestoreMixedStateWarning,
} from "../core/profileBackup.ts";
import type { Reach } from "../core/reach.ts";
import { type AccessibilitySwitch, createAccessibilitySwitch, stopAccessibilitySwitch } from "../core/accessibilitySwitch.ts";
import type { Recall } from "../core/recall.ts";
import type { ReminderStore } from "../core/reminders.ts";
import type { ResearchDesk } from "../core/research.ts";
import type { RoutineWatch } from "../core/routines.ts";
import { StartupGuard, type BootStartStatus } from "../core/safeMode.ts";
import { SearchBudget } from "../core/searchBudget.ts";
import { resolveDefaultEncryptedStoreOptions } from "../core/secrets.ts";
import type {
  BrowserStepUpRequest,
  LiveSemanticBridgeStack,
  McpSemanticBridge,
  SemanticResolver,
} from "../core/semanticBridge.ts";
import type { Sight } from "../core/sight.ts";
import type { MigrationImportReport, MigrationSourceKind } from "../core/migrationImport.ts";
import { CompiledSkillStore } from "../core/skillCompiler.ts";
import {
  defaultSkillSearchRoots,
  type SkillIndexEntry,
  type SkillMdLoader,
} from "../core/skillMdLoader.ts";
import { dataWasSetAside, openImportedSkillRecordAtStart, type ImportedSkillEntry, type ImportedSkillRecord } from "../core/importedSkillRecord.ts";
import { ensureLocalCopyKey } from "../core/snapshotVault.ts";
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
import { type LeftBehind, openTransientDirs, type TransientDirs } from "../core/transientDirs.ts";
import { VaultRagIndex, type VaultReindexStats } from "../core/vaultRag.ts";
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
import type { BrainEvent, StageEmbodimentConfig } from "../shared/ipc.ts";
import {
  legacyDaemonTokenFile,
  resolveLocalIpcPrincipal,
  type DaemonIpcServer,
  type DaemonRpcContext,
  type DaemonRpcHandler,
} from "./ipcServer.ts";
import { generateServiceUnit, type ServiceUnitOptions } from "./serviceUnits.ts";
import { sealLegacyKeysAndState } from "./sealLegacyKeys.ts";
import type { HeldForLater } from "./heldForLaterWiring.ts";
import type { AgencyMissionController } from "./handlers/agencyMissionHandlers.ts";
import {
  deriveSharedAttentionGazeSignal,
  type AmbientContinuityController,
} from "./handlers/ambientContinuityHandlers.ts";
import {
  collectDaemonSubsystemHealth,
  createDreamingAndSdftInterval,
  openHerStoreWithAbort,
  type EvolutionSdftController,
} from "./handlers/evolutionSdftHandlers.ts";
import type { P6AmbientAndAncsSubsystems } from "../core/ambientPresence.ts";
import type { AsyncLongBuildTracker } from "../core/unrealBuildWatch.ts";
import type { BuildWatchHandlers } from "./handlers/buildWatchHandlers.ts";
import { lessonOutcomeDeps, practiceRunsFor } from "./handlers/lessonsHandlers.ts";
import type { CloudCascadeController, RecallModelStatus } from "./handlers/cloudCascadeHandlers.ts";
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

import { settledWithin } from "./abortableWaits.ts";
import { PointerTakeover } from "./pointerTakeover.ts";
import { StartGate } from "./startGate.ts";
import {
  buildDaemonCoreRpcHandlers,
  scheduleDaemonBackgroundServices,
} from "./bootstrap/backgroundSchedulers.ts";
import {
  bootHybridAndSubsystems,
  createDaemonBrain,
  type RegisteredSubsystemEntry,
} from "./bootstrap/brainAndSubsystems.ts";
import { initializeBridgeAndWeb } from "./bootstrap/bridgeAndWeb.ts";
import { dispatchDaemonChat } from "./bootstrap/chatDispatch.ts";
import { initializeCompanionAndReach } from "./bootstrap/companionAndReach.ts";
import {
  bootCompanionMemoryStores,
  bootHardwareAndEngine,
} from "./bootstrap/hardwareAndMemoryBoot.ts";
import {
  bootOsEventBusAndRouter,
  buildDefaultListenersStatus,
  startDaemonIpcServer,
} from "./bootstrap/ipcAndPlatformBoot.ts";
import { createDaemonRuntimeHandlers } from "./bootstrap/runtimeHandlers.ts";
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
    this.watchSupervisor = handlers.watchSupervisor;
    this.voiceAudio = handlers.voiceAudio;
    this.v5Handlers = handlers.v5Handlers;
    this.configRecovery = handlers.configRecovery;
    this.ambientContinuity = handlers.ambientContinuity;
    this.buildWatch = handlers.buildWatch;
    this.theseTwo = handlers.theseTwo;
    this.evolutionSdft = handlers.evolutionSdft;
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
    const next = Boolean(locked);
    this.screenLocked = next;
    this.ambientContinuity.setLocked(next);
    void this.v5Handlers.reachyMini.onPrivacyStateChange({ screenLocked: next }).catch(() => undefined);
    void this.v5Handlers.visionVpi.onLockChanged(next).catch(() => undefined);
    if (next) {
      this.offMachineConsentedTargets.clear();
      this.theseTwo.onLock(); // both marks and a pending copy go (sleep reaches here as a lock)
      this.v5Handlers.memoryV7.releaseLockedCaches();
      this.v5Handlers.proactivityV7.releaseLockedCaches();
      this.v5Handlers.spatialMemory.releaseLockedCaches();
      this.v5Handlers.subWorkerCow.abortAll("vault-locked");
      this.v5Handlers.visionVpi.releaseLockedCaches();
      this.v5Handlers.realtimeReflex.releaseLockedCaches();
      this.v5Handlers.hardwareAuthConcierge.releaseLockedCaches();
      this.v5Handlers.spatialMemory.releaseLockedCaches();
      this.v5Handlers.executionEngine.releaseLockedCaches();
      this.v5Handlers.homeCluster.releaseLockedCaches();
      this.v5Handlers.a2aFleet.releaseLockedCaches();
      this.v5Handlers.durableHtn.releaseLockedCaches();
      this.v5Handlers.flourishing.releaseLockedCaches();
      this.v5Handlers.whiteBoxProbes.releaseLockedCaches();
      this.v5Handlers.vharness.releaseLockedCaches();
      this.v5Handlers.projectLoraDgm.releaseLockedCaches();
      this.v5Handlers.causalGround.releaseLockedCaches();
      this.v5Handlers.sel4Edge.releaseLockedCaches();
      this.v5Handlers.omniShadow.releaseLockedCaches();
      this.v5Handlers.roomTwin.releaseLockedCaches();
      this.v5Handlers.roboticsSafety.releaseLockedCaches();
      this.evolutionSdft.cancelActiveOvernightRun("screen locked");
      this.emitClearedGaze(false, true);
      this.missions?.handleVaultLock();
      void killActiveWorkflows("screen-lock").catch(() => undefined);
      this.vaultRagIndex = null;
      this.vaultRagRootsKey = "";
    } else {
      if (readPersistedPrivacyChoices(this.config).sessionLocalOnlyLocked) {
        this.engine?.markSessionLocalOnly({ cloudOnly: false });
      }
      if (!this.isLocked()) {
        void this.v5Handlers.causalGround.getLedger().hydrateIfPersisted().catch(() => undefined);
        void this.v5Handlers.sel4Edge.getSupervisor().hydrateIfPersisted().catch(() => undefined);
        void this.v5Handlers.omniShadow.hydrateIfPersisted().catch(() => undefined);
        void this.v5Handlers.roomTwin.hydrateIfPersisted().catch(() => undefined);
        void this.v5Handlers.roboticsSafety.getBridge().hydrateIfPersisted().catch(() => undefined);
        void this.v5Handlers.a2aFleet.hydrateIfPersisted().catch(() => undefined);
      }
    }
  }
  killSyncHandsOff(off: boolean): void {
    this.ambientContinuity.setHandsOff(off);
    void this.v5Handlers.reachyMini.onPrivacyStateChange({ handsOff: off }).catch(() => undefined);
    void this.v5Handlers.visionVpi.onHandsOffChanged(off).catch(() => undefined);
    if (off) {
      this.offMachineConsentedTargets.clear();
      this.emitClearedGaze(true, false);
      this.missions?.abortAllSubWorkers("hands-off");
      this.board?.abortActiveSync();
      this.v5Handlers.subWorkerCow.abortAll("hands-off");
      this.evolutionSdft.cancelActiveOvernightRun("hands-off enabled");
      this.buildWatch.onHandsOff(true);
      this.vaultRagIndex = null;
      this.vaultRagRootsKey = "";
    } else {
      this.buildWatch.onHandsOff(false);
      if (readPersistedPrivacyChoices(this.config).sessionLocalOnlyLocked) {
        this.engine?.markSessionLocalOnly({ cloudOnly: false });
      }
    }
  }
  async setSessionLocalOnlyLocked(locked: boolean): Promise<void> {
    const next = Boolean(locked);
    await persistPrivacyChoicesPatch(this.config, {
      sessionLocalOnlyLocked: next,
    });
    if (next) {
      this.offMachineConsentedTargets.clear();
      this.engine?.markSessionLocalOnly({ cloudOnly: false });
    } else {
      this.engine?.clearSessionLocalOnly();
    }
  }
  isSessionLocalOnlyLocked(): boolean {
    return (
      readPersistedPrivacyChoices(this.config).sessionLocalOnlyLocked === true ||
      this.engine?.isSessionLocalOnly() === true
    );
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
  private async ensureIpcServerStarted(localPrincipal: string): Promise<void> {
    if (this.ipcServer) return;
    this.ipcServer = await startDaemonIpcServer({
      dataPath: this.dataPath,
      options: this.options,
      localPrincipal,
      startGate: this.startGate,
      buildCoreRpcHandlers: () => this.buildCoreRpcHandlers(),
      getRegisteredRpcHandler: (method) => this.getRegisteredRpcHandler(method),
      getEncryptedStore: () => this.encryptedStore,
      getLockedError: () => this.lockedError,
      onUnlocked: async (unlockedStore) => {
        await this.finishBootWithUnlockedStore(unlockedStore);
      },
    });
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
      await this.board?.resumeHandsOffPaused().catch(() => undefined);
      return;
    }
    this.spatialBinder?.clearCursorPosition();
    this.brain?.interrupt();
    await this.guidedCoach?.stop().catch(() => undefined);
    await this.research?.stopAll();
    await this.missions?.stopAll();
    await this.board
      ?.pauseAll('Paused because "Hands off the controls" was enabled.', { byHandsOff: true })
      .catch(() => undefined);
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
    return buildDefaultListenersStatus(this.config.value);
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
    if (brain) {
      await brain.newConversation({ keepLoaded: true });
    } else if (this.dataPath) {
      await Promise.all([
        rm(join(this.dataPath, "conversation.enc"), { force: true }).catch(() => undefined),
        rm(join(this.dataPath, "conversation.json"), { force: true }).catch(() => undefined),
      ]);
    }
    if (this.learner) {
      await this.learner.clear();
    } else if (this.dataPath) {
      await Promise.all([
        rm(join(this.dataPath, "journal.enc"), { force: true }).catch(() => undefined),
        rm(join(this.dataPath, "journal.json"), { force: true }).catch(() => undefined),
      ]);
    }
    if (this.companionState) {
      await this.companionState.forget();
    } else if (this.dataPath) {
      await Promise.all([
        rm(join(this.dataPath, "companion-state.enc"), { force: true }).catch(() => undefined),
        rm(join(this.dataPath, "companion-state.json"), { force: true }).catch(() => undefined),
      ]);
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
    // Before anything of hers is read or re-sealed: roll back any profile restore interrupted mid-flight.
    await recoverInterruptedProfileRestore(this.dataPath, { encryptedStore }).catch(
      (error: unknown) => {
        const warning = getLastMixedRestoreWarning(this.dataPath);
        const detail = warning?.failedFiles.length
          ? ` Affected files: ${warning.failedFiles.join(", ")}.`
          : "";
        console.warn("[daemon] could not recover interrupted profile restore:", error);
        this.uiBridge.onError?.(
          "restoreMixedState",
          warning ? `${warning.reason}${detail}` : error,
        );
      },
    );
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
    // Hydrate persisted explicit user privacy choices now that sealed config.enc is loaded.
    this.v5Handlers.visionVpi.hydratePrivacyChoices();
    this.v5Handlers.reachyMini.hydratePrivacyChoices();
    this.buildWatch.hydratePrivacyChoices();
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
        void this.v5Handlers.visionVpi.onHandsOffChanged(true).catch(() => undefined);
      } else {
        void this.v5Handlers.visionVpi.onHandsOffChanged(false).catch(() => undefined);
      }
      if (readPersistedPrivacyChoices(this.config).sessionLocalOnlyLocked) {
        this.engine?.markSessionLocalOnly({ cloudOnly: false });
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

    const osBoot = await bootOsEventBusAndRouter({
      dataPath: this.dataPath,
      options: this.options,
      config: this.config,
      uiBridge: this.uiBridge,
      environment: this.environment,
      encryptedStore,
      exclusionPolicy,
      platformAdapter: this.platformAdapter,
      episodicGraph: this.episodicGraph,
      dataRoutingPolicy: this.dataRoutingPolicy,
      offlineCoordinator: this.offlineCoordinator,
      modelCallGate: this.modelCallGate,
      ambientContinuity: this.ambientContinuity,
      turnHooks: this.turnHooks,
      characterState: this.characterState,
      moodChannel: this.moodChannel,
      getReach: () => this.reach,
      getGameWatch: () => this.gameWatch,
      getIpcServer: () => this.ipcServer,
      getBoard: () => this.board,
      getHandoffContinuity: () => this.handoffContinuity,
      isLocked: () => this.isLocked(),
      setP6Locked: (locked) => this.setP6Locked(locked),
      clearOffMachineSessionConsent: () => this.clearOffMachineSessionConsent(),
      getLastFocusCompanyActive: () => this.lastFocusCompanyActive,
      setLastFocusCompanyActive: (active) => {
        this.lastFocusCompanyActive = active;
      },
      disconnectPreviousCharacterState: () => {
        this.disconnectCharacterState?.();
      },
      onProactivityLiveReaction: (reaction) => {
        this.v5Handlers.proactivityV7.recordLiveReaction({ reaction });
      },
    });
    this.osEventBus = osBoot.osEventBus;
    this.callHushingMonitor = osBoot.callHushingMonitor;
    this.interruptionTelemetry = osBoot.interruptionTelemetry;
    this.attentionArbiter = osBoot.attentionArbiter;
    this.heldForLater = osBoot.heldForLater;
    this.osEventBusFocusUnsub = osBoot.osEventBusFocusUnsub;
    this.episodicOsBusUnsub = osBoot.episodicOsBusUnsub;
    this.modelRouter = osBoot.modelRouter;
    this.modelRouter.setClusterFailoverController(this.v5Handlers.homeCluster.getFailoverController());
    this.modelRouter.setHomeClusterFabric(this.v5Handlers.homeCluster.getFabric());
    this.modelRouter.setTb5RdmaBridge(this.v5Handlers.homeCluster.getTb5RdmaBridge());
    this.disconnectCharacterState = osBoot.disconnectCharacterState;

    const gameOnCard = (): Promise<string | null> =>
      this.platformAdapter
        ? this.platformAdapter.gameDetector.activeFullscreenGame()
        : cardGameOnCard();

    const hwBoot = await bootHardwareAndEngine({
      dataPath: this.dataPath,
      options: this.options,
      config: this.config,
      uiBridge: this.uiBridge,
      environment: this.environment,
      encryptedStore,
      exclusionPolicy,
      dataRoutingPolicy: this.dataRoutingPolicy,
      offlineCoordinator: this.offlineCoordinator,
      modelRouter: this.modelRouter,
      modelCallGate: this.modelCallGate,
      turnHooks: this.turnHooks,
      lessonChecks: this.lessonChecks(),
      v5Handlers: this.v5Handlers,
      gameOnCard,
      getEngine: () => this.engine,
      getResourceGovernor: () => this.resourceGovernor,
      getEncryptedStore: () => this.encryptedStore,
      getBrain: () => this.brain,
      getCostAudit: () =>
        this.safetyHandle?.costAudit ?? this.brain?.getSafetyServices().costAudit ?? null,
      getIpcServer: () => this.ipcServer,
      getHardwareHydrationPromise: () => this.hardwareHydrationPromise,
      setHardwareHydrationPromise: (p) => {
        this.hardwareHydrationPromise = p;
      },
    });
    const { cachedTotalVramBytes } = hwBoot;
    this.resourceGovernor = hwBoot.resourceGovernor;
    this.v5Handlers.reachyMini.syncRuntimeHooks();
    this.cloudProfileCard = hwBoot.cloudProfileCard;
    this.lessons = hwBoot.lessons;
    this.communityKeyStore = hwBoot.communityKeyStore;
    this.engine = hwBoot.engine;
    if (readPersistedPrivacyChoices(this.config).sessionLocalOnlyLocked) {
      this.engine.markSessionLocalOnly({ cloudOnly: false });
    }
    this.customBrainManager = hwBoot.customBrainManager;

    this.registerProvidersFromConfig(this.config.value);
    for (const [taskId, binding] of Object.entries(this.config.value.routing.bindings)) {
      this.bindFromConfig(this.modelRouter, taskId, binding);
    }
    this.syncPhase2RoutingFromConfig(this.config.value);

    this.startShipServices(this.environment.workspace);

    const thinker = this.engine;
    const memBoot = await bootCompanionMemoryStores({
      dataPath: this.dataPath,
      config: this.config,
      environment: this.environment,
      store,
      memory,
      episodicGraph: this.episodicGraph,
      encryptedStore,
      exclusionPolicy,
      resourceGovernor: this.resourceGovernor,
      thinker,
      turnHooks: this.turnHooks,
      evolutionSdft: this.evolutionSdft,
      syncConnectors: this.syncConnectors,
      v5Handlers: this.v5Handlers,
      onLearned: (learned) => void this.noticeRoutines(learned),
      onArchiveLoadError: () => {
        this.episodicGraph = null;
        this.memoryStore = null;
        store.close();
        this.store = null;
        this.encryptedStore = null;
      },
    });
    this.routines = memBoot.routines;
    this.companionState = memBoot.companionState;
    this.openLoops = memBoot.openLoops;
    this.dailyRituals = memBoot.dailyRituals;
    this.stories = memBoot.stories;
    this.embedder = memBoot.embedder;
    this.recall = memBoot.recall;
    this.recall.setCmiGate(this.v5Handlers.causalGround.getLedger().cmiGate);
    await this.v5Handlers.causalGround.getLedger().hydrateIfPersisted().catch(() => undefined);
    await this.v5Handlers.sel4Edge.getSupervisor().hydrateIfPersisted().catch(() => undefined);
    this.voiceAudio
      .getDuplexCoordinator()
      .setDualHeadPartition(this.v5Handlers.omniShadow.getDualHeadPartition());
    await this.v5Handlers.omniShadow.hydrateIfPersisted().catch(() => undefined);
    await this.v5Handlers.roomTwin.hydrateIfPersisted().catch(() => undefined);
    await this.v5Handlers.roboticsSafety.getBridge().hydrateIfPersisted().catch(() => undefined);
    this.learner = memBoot.learner;
    this.archive = memBoot.archive;
    this.memoryDreamer = memBoot.memoryDreamer;
    this.actions = memBoot.actions;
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
      roomTwin: this.v5Handlers.roomTwin,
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
    this.actionTransactionRunner = companionReach.actionTransactionRunner;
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
    await this.v5Handlers.a2aFleet.hydrateIfPersisted().catch(() => undefined);
    await this.ambientContinuity.reconcilePersistedBuildTasks();
    await this.buildWatch.start();
    if (this.buildWatch.isOwnerPaused()) {
      this.calmFabric?.buildWatcher.pause();
    }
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

    this.brain = createDaemonBrain({
      daemon: this,
      dataPath: this.dataPath,
      appName: this.appName,
      scratch,
      transient: this.transient,
      localPrincipal,
      hasPhoneLink,
      options: this.options,
      uiBridge: this.uiBridge,
      environment: this.environment,
      memory,
      encryptedStore,
      exclusionPolicy,
      mcpSemanticBridge: this.mcpSemanticBridge,
      agencyMission: this.agencyMission,
      pluginLifecycle: this.pluginLifecycle,
      watchSupervisor: this.watchSupervisor,
      theseTwo: this.theseTwo,
      offMachineConsentedTargets: this.offMachineConsentedTargets,
      traceFile: this.traceFile,
      trainingSink: this.trainingSink,
      herPrivateDirs: () => this.herPrivateDirs(),
      emitBrainEvent: (ev) => this.emitBrainEvent(ev),
      webSearch,
      webRead,
    });
    this.v5Handlers.reachyMini.syncRuntimeHooks();

    await bootHybridAndSubsystems({
      daemon: this,
      dataPath: this.dataPath,
      options: this.options,
      uiBridge: this.uiBridge,
      environment: this.environment,
      encryptedStore,
      exclusionPolicy,
      modelCallGate: this.modelCallGate,
      pluginLifecycle: this.pluginLifecycle,
      voiceAudio: this.voiceAudio,
      subsystems: this.subsystems,
      continuity: this.continuity,
      syncVaultRagFromConfig: () => this.syncVaultRagFromConfig(),
      hybridCloudTarget: (taskId) => this.hybridCloudTarget(taskId),
      emitBrainEvent: (ev) => this.emitBrainEvent(ev),
      buildSubsystemContext: () => this.buildSubsystemContext(),
      setHybridPipeline: (pipeline) => {
        this.hybridPipeline = pipeline;
      },
      setSafetyHandle: (handle) => {
        this.safetyHandle = handle;
      },
      setEcosystemHandle: (handle) => {
        this.ecosystemHandle = handle;
      },
      setSpatialBinder: (binder) => {
        this.spatialBinder = binder;
      },
      setGuidedCoach: (coach) => {
        this.guidedCoach = coach;
      },
    });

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
      verifyHardwareApprovalGate: (cardId) =>
        this.v5Handlers.hardwareAuthConcierge.hasActiveHardwareApprovalOrUnlockedPolicy(cardId),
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
          this.evolutionSdft.cancelActiveOvernightRun("user chat started");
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
    this.evolutionSdft.cancelActiveOvernightRun("daemon stopping");
    await this.v5Handlers.reachyMini.dispose().catch(() => undefined);
    await this.v5Handlers.a2aFleet.dispose().catch(() => undefined);
    await this.v5Handlers.subWorkerCow.dispose().catch(() => undefined);
    await this.v5Handlers.visionVpi.dispose().catch(() => undefined);
    await this.v5Handlers.whiteBoxProbes.dispose().catch(() => undefined);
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
      await this.onnxSpanVerifier?.dispose().catch(() => undefined);
      this.onnxSpanVerifier = null;
      this.visualGrounder = null;
      this.actionTransactionRunner = null;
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
      this.v5Handlers.memoryV7.releaseLockedCaches();
      this.v5Handlers.proactivityV7.releaseLockedCaches();
      this.v5Handlers.spatialMemory.releaseLockedCaches();
      this.v5Handlers.executionEngine.releaseLockedCaches();
      this.v5Handlers.durableHtn.releaseLockedCaches();
      this.v5Handlers.flourishing.releaseLockedCaches();
      this.v5Handlers.whiteBoxProbes.releaseLockedCaches();
      this.v5Handlers.vharness.releaseLockedCaches();
      this.v5Handlers.projectLoraDgm.releaseLockedCaches();
      this.v5Handlers.causalGround.releaseLockedCaches();
      this.v5Handlers.sel4Edge.releaseLockedCaches();
      this.v5Handlers.omniShadow.releaseLockedCaches();
      this.v5Handlers.roomTwin.releaseLockedCaches();
      this.v5Handlers.roboticsSafety.releaseLockedCaches();
      await this.v5Handlers.homeCluster.dispose().catch(() => undefined);
      await this.v5Handlers.realtimeReflex.dispose().catch(() => undefined);
      await this.v5Handlers.vharness.dispose().catch(() => undefined);
      await this.v5Handlers.projectLoraDgm.dispose().catch(() => undefined);
      await this.v5Handlers.sel4Edge.dispose().catch(() => undefined);
      await this.v5Handlers.roboticsSafety.dispose().catch(() => undefined);
      await this.screenTimeline?.stop().catch(() => undefined);
      this.screenTimeline = null;
      this.connectorManager = null;
      await this.reminders?.flush().catch(() => undefined);
      await this.config.whenSaved().catch(() => undefined);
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

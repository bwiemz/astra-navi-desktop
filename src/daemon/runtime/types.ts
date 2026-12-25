import type { ActionLog } from "../../core/actionLog.ts";
import type { ActionTransactionRunner } from "../../core/actionTransaction.ts";
import type { AgentQueueManager } from "../../core/agentQueue.ts";
import type { Agenda } from "../../core/agenda.ts";
import type { AgendaWatch } from "../../core/agendaWatch.ts";
import type { AntiCheatBoundaryGuard } from "../../core/antiCheatGuard.ts";
import type { AttentionArbiter } from "../../core/attention.ts";
import type { ConversationArchive } from "../../core/archive.ts";
import type { BackgroundBrowserHands } from "../../core/backgroundBrowserHands.ts";
import type { Brain, TurnModelOverride } from "../../core/brain.ts";
import type { CloudProfileCardStore } from "../../core/cloudProfileCard.ts";
import type { CommunityPublisherKeyring } from "../../core/communityPublisherKeys.ts";
import type { ConfigStore, Config } from "../../core/config.ts";
import type { CompanionStateStore } from "../../core/companionState.ts";
import type { SemanticContextPulse } from "../../core/contextPulse.ts";
import type { DailyRitualsManager } from "../../core/dailyRituals.ts";
import type { InterruptionTelemetryStore } from "../../core/interruptionTelemetry.ts";
import type { CustomBrainModelManager } from "../../core/customBrainModel.ts";
import type { ResourceGovernor } from "../../core/resourceGovernor.ts";
import type { SessionContinuityManager } from "../../core/continuity.ts";
import type { HandoffContinuityManager } from "../../core/handoffContinuity.ts";
import type { SafetySubsystemHandle } from "../../core/costAudit.ts";
import type { CrossDeviceDispatcher } from "../../core/crossDevice.ts";
import type { DataRoutingPolicy } from "../../core/dataRoutingPolicy.ts";
import type { LocalEmbedder } from "../../core/embedder.ts";
import type { MayDownloadHelper, HelperModelKey, HelperModelStatus } from "../../core/helperModels.ts";
import type { EncryptedStore, KeyUnavailableError } from "../../core/encryptedStore.ts";
import type { LocalEngine } from "../../core/engine.ts";
import type { EnvironmentFacts } from "../../core/environment.ts";
import type { EpisodicGraph } from "../../core/episodic.ts";
import type { FastFollowUps } from "../../core/fastFollowUps.ts";
import type {
  FastVoiceAudioFrame,
  FastVoiceCommandResult,
  FastVoiceTimerManager,
} from "../../core/fastVoiceCommands.ts";
import type { DesktopApp } from "../../core/apps.ts";
import type { Fleet } from "../../core/fleet.ts";
import type { GameWatch } from "../../core/gameWatch.ts";
import type { GuidedCoach } from "../../core/guidedCoach.ts";
import type { HybridPipeline } from "../../core/hybridPipeline.ts";
import type { IsolatedWorkspaceManager } from "../../core/isolatedWorkspace.ts";
import type { Initiative } from "../../core/initiative.ts";
import type { TacticalOfficerController } from "../../core/tacticalOfficer.ts";
import type { WindowsAgentPlatformController } from "../../core/windowsAgentPlatform/index.ts";
import type { Learner, Learned } from "../../core/learner.ts";
import type { LessonsStore } from "../../core/lessons.ts";
import type { EcosystemSubsystemHandle } from "../../core/localApiServer.ts";
import type { McpHub, McpServerConfig } from "../../core/mcpClient.ts";
import type { McpLockfileStore } from "../../core/mcpLockfile.ts";
import type { AcousticClassification } from "../../core/acousticEvents.ts";
import type { AcousticClassifierStatusView } from "../../shared/phase3SettingsIpc.ts";
import type { MemoryStore } from "../../core/memory.ts";
import type {
  ConnectorKind,
  ConnectorOptInState,
  MemoryConnectorManager,
  ScreenTimelineConnector,
} from "../../core/memoryConnectors/index.ts";
import type { MemoryDreamer } from "../../core/memoryDreamer.ts";
import type { ApprovalDesk } from "../../core/missionApproval.ts";
import type { MissionInboxSource, MissionInboxStore } from "../../core/missionInbox.ts";
import type {
  DurableMission,
  MissionBoard,
  MissionRecoveryProposalInput,
  MissionStep,
  StepResult,
  StepVerdict,
} from "../../core/missionPlan.ts";
import type { MissionControl } from "../../core/missions.ts";
import type { ModelCallGate } from "../../core/modelCallGate.ts";
import type { ModelRouter } from "../../core/modelRouter.ts";
import type { NoticeWatch } from "../../core/notices.ts";
import type { OnnxSpanVerifier } from "../../core/onnxSpanVerifier.ts";
import type {
  OfflineCoordinator,
  DeferredOutboxJob,
  OfflineState,
} from "../../core/offlineCoordinator.ts";
import type { EffectiveInferenceLocality } from "../../core/openaiBackend.ts";
import type { IdeBridgeRedactionConfig, IdeBridgeServer } from "../../core/ideBridge.ts";
import type { OpenLoopTracker } from "../../core/openLoops.ts";
import type { PlaceEraser } from "../../core/erasurePlaces.ts";
import type { OsContextEventBus } from "../../core/osEventBus.ts";
import type { PracticeRuns } from "../../core/practiceRun.ts";
import type { PluginActionTraits, ToolSequenceGuard } from "../../core/riskRules.ts";
import type { PlatformAdapter } from "../../core/platform/adapter.ts";
import type { XdgDesktopPortalAdapter } from "../../core/platform/xdgPortal.ts";
import type { ProviderAdapter } from "../../core/providers/index.ts";
import type { Reach } from "../../core/reach.ts";
import type { AccessibilitySwitch } from "../../core/accessibilitySwitch.ts";
import type { Recall } from "../../core/recall.ts";
import type { ReminderStore } from "../../core/reminders.ts";
import type { ResearchDesk } from "../../core/research.ts";
import type { RoutineWatch } from "../../core/routines.ts";
import type { SemanticCommandCache } from "../../core/semanticCache.ts";
import type { StartupGuard, BootStartStatus } from "../../core/safeMode.ts";
import type { SearchBudget } from "../../core/searchBudget.ts";
import type {
  BrowserStepUpRequest,
  LiveSemanticBridgeStack,
  McpSemanticBridge,
  SemanticResolver,
} from "../../core/semanticBridge.ts";
import type { Sight } from "../../core/sight.ts";
import type { CompiledSkillStore } from "../../core/skillCompiler.ts";
import type { SkillMdLoader } from "../../core/skillMdLoader.ts";
import type { ImportedSkillRecord } from "../../core/importedSkillRecord.ts";
import type { SpatialContextBinder } from "../../core/spatialBinding.ts";
import type { StandingOrders } from "../../core/standingOrders.ts";
import type { CharacterStateMachine } from "../../core/characterState.ts";
import type { CompanionSenses } from "../../core/companionSenses.ts";
import type { MoodStateChannel } from "../../core/moodStream.ts";
import type { ProactiveEmission, ProactiveTuningEngine } from "../../core/proactiveTuning.ts";
import type { SharedAttention } from "../../core/sharedAttention.ts";
import type { CalmProactivityFabricHandle } from "../../core/calmProactivityFabric.ts";
import type { TurnHookPipeline } from "../../core/turnHooks.ts";
import type { UnrealBuildWatcher } from "../../core/unrealBuildWatch.ts";
import type { HerStore } from "../../core/store.ts";
import type { Stories } from "../../core/storyOffers.ts";
import type { TraceKeeper } from "../../core/trace.ts";
import type { TraceFile } from "../../core/traceFile.ts";
import type { TrainingSink } from "../../core/trainingExport.ts";
import type { LeftBehind, TransientDirs } from "../../core/transientDirs.ts";
import type { VaultRagIndex, VaultReindexStats } from "../../core/vaultRag.ts";
import type { LlamaVisionSidecar } from "../../core/visionSidecar.ts";
import type { HybridVisualGrounder } from "../../core/visualGrounder.ts";
import type { CallHushingMonitor } from "../../core/voice/callHushing.ts";
import type { WorkflowRecorder } from "../../core/workflowRecorder.ts";
import type { WorkflowRunner } from "../../core/workflowRunner.ts";
import type { BrainEvent, StageEmbodimentConfig } from "../../shared/ipc.ts";
import type { DaemonIpcServer, DaemonRpcHandler } from "../ipcServer.ts";
import type { HeldForLater } from "../heldForLaterWiring.ts";
import type { AgencyMissionController } from "../handlers/agencyMissionHandlers.ts";
import type { AmbientContinuityController } from "../handlers/ambientContinuityHandlers.ts";
import type { EvolutionSdftController } from "../handlers/evolutionSdftHandlers.ts";
import type { BuildWatchHandlers } from "../handlers/buildWatchHandlers.ts";
import type { lessonOutcomeDeps } from "../handlers/lessonsHandlers.ts";
import type { CloudCascadeController } from "../handlers/cloudCascadeHandlers.ts";
import type { RecallModelStatus } from "../handlers/helperModelDownloads.ts";
import type { TheseTwoWiring } from "../theseTwoWiring.ts";
import type { WatchSupervisorHandlers } from "../handlers/watchSupervisorHandlers.ts";
import type { BrainWarmUp } from "../handlers/brainWarmUp.ts";
import type { ChatHoldController } from "../handlers/chatHoldHandlers.ts";
import type { CompanionController } from "../handlers/companionHandlers.ts";
import type { ConfigRecoveryController } from "../handlers/configRecoveryHandlers.ts";
import type { PluginLifecycleController } from "../handlers/pluginLifecycleHandlers.ts";
import type { SyncConnectorsController } from "../handlers/syncConnectorsHandlers.ts";
import type { VoiceAudioController } from "../handlers/voiceAudioHandlers.ts";
import type { V5RuntimeHandlers } from "../handlers/v5RuntimeWiring.ts";
import type { PointerTakeover } from "../pointerTakeover.ts";
import type { StartGate } from "../startGate.ts";
import type { RegisteredSubsystemEntry } from "../bootstrap/brainAndSubsystems.ts";
import type {
  DaemonSubsystemContext,
  DaemonUiBridge,
  AstraDaemonOptions,
} from "../runtimeTypes.ts";

export type DaemonHealthReport = {
  ok: boolean;
  pid: number;
  startedAt: string | null;
  uptimeMs: number;
  safeMode: boolean;
  offline: ReturnType<OfflineCoordinator["getState"]> | null;
  subsystems: Record<string, { ok: boolean; detail?: string }>;
};

export interface DaemonStatusReport {
  health: DaemonHealthReport;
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
  localEngine: { answering: "llama-server" | "built-in"; standingIn: boolean } | null;
}

export interface DaemonRuntimeHost {
  readonly options: AstraDaemonOptions;
  readonly bundledRoot: string;
  readonly appName: string;
  readonly dataPath: string;
  readonly workspacePath: string;
  readonly transientInstanceId: string;
  transient: TransientDirs | null;
  startAbandon: AbortController | null;
  untilStopped: AbortController;
  readonly config: ConfigStore;
  readonly uiBridge: DaemonUiBridge;
  readonly brainEventListeners: Set<(event: BrainEvent) => void>;
  chatSendQueue: Promise<void>;
  readonly subsystems: Map<string, RegisteredSubsystemEntry>;
  readonly rpcTable: Map<string, DaemonRpcHandler>;
  readonly timers: NodeJS.Timeout[];
  watchTimer: NodeJS.Timeout | null;
  healthyTimer: NodeJS.Timeout | null;
  startedAtMs: number;
  started: boolean;
  stopping: boolean;
  startupGuard: StartupGuard | null;
  safeModeBoot: BootStartStatus;
  legacyLeftBehind: readonly LeftBehind[];
  environment: EnvironmentFacts | null;
  encryptedStore: EncryptedStore | null;
  lockedError: KeyUnavailableError | null;
  readonly startGate: StartGate;
  memoryStore: MemoryStore | null;
  store: HerStore | null;
  episodicGraph: EpisodicGraph | null;
  osEventBus: OsContextEventBus | null;
  callHushingMonitor: CallHushingMonitor | null;
  osEventBusFocusUnsub: (() => void) | null;
  episodicOsBusUnsub: (() => void) | null;
  lastFocusCompanyActive: boolean;
  screenLocked: boolean;
  readonly takeover: PointerTakeover;
  attentionArbiter: AttentionArbiter | null;
  heldForLater: HeldForLater | null;
  interruptionTelemetry: InterruptionTelemetryStore | null;
  openLoops: OpenLoopTracker | null;
  dailyRituals: DailyRitualsManager | null;
  stories: Stories | null;
  semanticCache: SemanticCommandCache | null;
  ritualsTimer: NodeJS.Timeout | null;
  ideBridgeServer: IdeBridgeServer | null;
  ideBridgeRedaction: IdeBridgeRedactionConfig | null;
  semanticBridgeStack: LiveSemanticBridgeStack | null;
  backgroundBrowserHands: BackgroundBrowserHands | null;
  contextPulse: SemanticContextPulse | null;
  visualGrounder: HybridVisualGrounder | null;
  actionTransactionRunner: ActionTransactionRunner | null;
  cloudProfileCard: CloudProfileCardStore | null;
  lessons: LessonsStore | null;
  practiceRuns: PracticeRuns | null;
  communityKeyStore: CommunityPublisherKeyring | null;
  companionState: CompanionStateStore | null;
  resourceGovernor: ResourceGovernor | null;
  hardwareHydrationPromise: Promise<void> | null;
  customBrainManager: CustomBrainModelManager | null;
  embedder: LocalEmbedder | null;
  configuredWeatherPlaces: string[];
  compiledSkills: CompiledSkillStore | null;
  antiCheatGuard: AntiCheatBoundaryGuard | null;
  accessibilitySwitch: AccessibilitySwitch | null;
  platformAdapter: PlatformAdapter | null;
  portal: XdgDesktopPortalAdapter | null;
  dataRoutingPolicy: DataRoutingPolicy | null;
  offlineCoordinator: OfflineCoordinator | null;
  modelRouter: ModelRouter | null;
  hybridPipeline: HybridPipeline | null;
  vaultRagIndex: VaultRagIndex | null;
  vaultRagRootsKey: string;
  vaultRagIndexing: Promise<VaultReindexStats | null> | null;
  engine: LocalEngine | null;
  routines: RoutineWatch | null;
  recall: Recall | null;
  learner: Learner | null;
  archive: ConversationArchive | null;
  actions: ActionLog | null;
  visionSidecar: LlamaVisionSidecar | null;
  onnxSpanVerifier: OnnxSpanVerifier | null;
  sight: Sight | null;
  noticeWatch: NoticeWatch | null;
  reach: Reach | null;
  continuity: SessionContinuityManager | null;
  handoffContinuity: HandoffContinuityManager | null;
  crossDeviceDispatcher: CrossDeviceDispatcher | null;
  companionSenses: CompanionSenses | null;
  readonly moodChannel: MoodStateChannel;
  readonly characterState: CharacterStateMachine;
  disconnectCharacterState: (() => void) | null;
  readonly turnHooks: TurnHookPipeline;
  sharedAttention: SharedAttention | null;
  proactiveTuning: ProactiveTuningEngine | null;
  calmFabric: CalmProactivityFabricHandle | null;
  readonly unrealBuildWatchers: Map<string, UnrealBuildWatcher>;
  searchBudget: SearchBudget | null;
  fleet: Fleet | null;
  mcpHub: McpHub | null;
  mcpLockfileStore: McpLockfileStore | null;
  readonly syncingRecoveryIds: Set<string>;
  readonly sequenceGuard: ToolSequenceGuard;
  research: ResearchDesk | null;
  brain: Brain | null;
  initiative: Initiative | null;
  tacticalOfficer: TacticalOfficerController | null;
  windowsAgentPlatform: WindowsAgentPlatformController | null;
  mcpSemanticBridge: McpSemanticBridge | null;
  reminders: ReminderStore | null;
  gameWatch: GameWatch | null;
  agenda: Agenda | null;
  agendaWatch: AgendaWatch | null;
  orders: StandingOrders | null;
  missions: MissionControl | null;
  approvalDesk: ApprovalDesk | null;
  board: MissionBoard | null;
  missionInbox: MissionInboxStore | null;
  fastVoiceTimers: FastVoiceTimerManager | null;
  fastFollowUps: FastFollowUps | null;
  semanticResolver: SemanticResolver | null;
  guidedCoach: GuidedCoach | null;
  spatialBinder: SpatialContextBinder | null;
  safetyHandle: SafetySubsystemHandle | null;
  ecosystemHandle: EcosystemSubsystemHandle | null;
  agentQueue: AgentQueueManager | null;
  workspaceManager: IsolatedWorkspaceManager | null;
  acousticEventLoop: {
    start?(): void;
    stop?(): void;
    dispose?(): Promise<void> | void;
    setHandsOff(active: boolean): void;
    setScreenLocked?(locked: boolean): void;
    isRunning?(): boolean;
  } | null;
  lastAcousticEvent: AcousticClassification | null;
  vmcBridge: { setHandsOff(active: boolean): Promise<unknown> | unknown } | null;
  workflowRecorder: WorkflowRecorder | null;
  workflowRunner: WorkflowRunner | null;
  ipcServer: DaemonIpcServer | null;
  screenTimeline: ScreenTimelineConnector | null;
  connectorManager: MemoryConnectorManager | null;
  skillLoader: SkillMdLoader | null;
  importedSkillRecord: ImportedSkillRecord | null;
  memoryDreamer: MemoryDreamer | null;
  dreamingTimer: NodeJS.Timeout | null;
  offlineTimer: NodeJS.Timeout | null;
  lastTurnEndedAtMs: number;
  handsOffEpoch: number;
  handsOffChain: Promise<void>;
  readonly offMachineConsentedTargets: Set<string>;
  readonly modelCallGate: ModelCallGate;
  readonly traces: TraceKeeper;
  readonly awayTraces: TraceKeeper;
  readonly traceFile: TraceFile;
  readonly trainingSink: TrainingSink;
  readonly pluginLifecycle: PluginLifecycleController;
  readonly agencyMission: AgencyMissionController;
  readonly cloudCascade: CloudCascadeController;
  readonly syncConnectors: SyncConnectorsController;
  readonly wordPlaces: PlaceEraser;
  readonly companion: CompanionController;
  readonly chatHold: ChatHoldController;
  readonly brainWarmUp: BrainWarmUp;
  readonly watchSupervisor: WatchSupervisorHandlers;
  readonly voiceAudio: VoiceAudioController;
  readonly v5Handlers: V5RuntimeHandlers;
  readonly configRecovery: ConfigRecoveryController;
  readonly ambientContinuity: AmbientContinuityController;
  readonly buildWatch: BuildWatchHandlers;
  readonly theseTwo: TheseTwoWiring;
  readonly evolutionSdft: EvolutionSdftController;

  getWorkspaceDir(): string;
  herPrivateDirs(): string[];
  configGet(path: string): unknown;
  isLocked(): boolean;
  setP6Locked(locked: boolean): void;
  killSyncHandsOff(off: boolean): void;
  setHandsOff(off: boolean): Promise<void>;
  setPointerTakeover(active: boolean): { ok: boolean; takenOver: boolean };
  getAcousticClassifierStatus(): AcousticClassifierStatusView;
  setAcousticClassifierEnabled(enabled: boolean): Promise<AcousticClassifierStatusView>;
  stop(): Promise<void>;
  stopWithin(timeoutMs: number): Promise<boolean>;
  start(): Promise<void>;
  startShipServices(workspace: string): void;
  scheduleBackgroundServices(): void;
  ensureIpcServerStarted(localPrincipal: string): Promise<void>;
  finishBootWithUnlockedStore(unlockedStore: EncryptedStore): Promise<void>;
  clearLegacyReadableFiles(): Promise<void>;
  loadConfigWhileLocked(error: KeyUnavailableError): Promise<void>;
  openHerStore(encryptedStore: EncryptedStore, signal?: AbortSignal): Promise<HerStore>;
  hasSavedUserData(): boolean;
  pauseActiveQueueJobs(reason?: string): Promise<number>;
  syncDreamingTimer(): void;
  syncOfflineTimer(): void;
  syncRoutingAndOfflineFromConfig(): void;
  syncListenersFromConfig(): Promise<void>;
  syncConnectorsFromConfig(): Promise<void>;
  syncVaultRagFromConfig(): VaultRagIndex | undefined;
  getStageEmbodimentConfig(): StageEmbodimentConfig;
  getEffectiveInferenceLocality(taskId?: string): EffectiveInferenceLocality;
  clearOffMachineSessionConsent(): void;
  describeModelOverrideLocality(override: TurnModelOverride): EffectiveInferenceLocality;
  routeLocality(taskId?: string): EffectiveInferenceLocality;
  probeConnectivityNow(): Promise<boolean>;
  handleOfflineReplayJob(job: DeferredOutboxJob): Promise<boolean | "skip">;
  noteOfflineState(state: OfflineState): void;
  registerProvidersFromConfig(cfg: Config): void;
  bindFromConfig(router: ModelRouter, taskId: string, binding: Config["routing"]["bindings"][string]): void;
  syncPhase2RoutingFromConfig(cfg: Config): void;
  lessonChecks(): ReturnType<typeof lessonOutcomeDeps>;
  noticeRoutines(learned: Learned): Promise<void>;
  ensureSyncSubsystem(): ReturnType<SyncConnectorsController["ensureSyncSubsystem"]>;
  readonly mayDownloadHelper: MayDownloadHelper;
  noteHelperModelsNeeded(what: string, keys: readonly HelperModelKey[]): void;
  showNotice(text: string): void;
  emitBrainEvent(event: BrainEvent): void;
  handleProactiveEmission(emission: ProactiveEmission): void;
  handleFastVoiceUtterance: (
    utterance: string,
    options?: {
      eosAtMs?: number;
      source?: MissionInboxSource;
      deviceName?: string;
      dryRun?: boolean;
      overReadOut?: boolean;
      onAudioFrame?: (frame: FastVoiceAudioFrame) => void;
      listApps?: () => Promise<DesktopApp[]>;
      openApp?: (id: string) => Promise<DesktopApp>;
    },
  ) => Promise<FastVoiceCommandResult>;
  connectorStatesFromConfig(cfg: Config): Record<ConnectorKind, ConnectorOptInState>;
  persistConnectorStatesToConfig(states: Record<ConnectorKind, ConnectorOptInState>): Promise<void>;
  syncPluginsFromConfig(): Promise<void>;
  confirmBrowserStepUp(req: BrowserStepUpRequest): Promise<boolean>;
  hybridCloudTarget(taskId: string): { adapter: ProviderAdapter; modelId: string } | undefined;
  buildSubsystemContext(): DaemonSubsystemContext;
  getRegisteredRpcHandler(method: string): DaemonRpcHandler | undefined;
  buildCoreRpcHandlers(): Record<string, DaemonRpcHandler>;
  emitClearedGaze(handsOff: boolean, locked: boolean): void;
  activeMcpServers(): McpServerConfig[];
  morningBriefing(): Promise<void>;
  getSequenceGuard(): ToolSequenceGuard;
  judgeMissionBoardStep(step: MissionStep): Promise<StepVerdict>;
  runHybridMissionStep(step: MissionStep, signal: AbortSignal): Promise<StepResult>;
  proposeHybridMissionRecovery(
    ctx: {
      mission: DurableMission;
      stepIndex: number;
      step: MissionStep;
      failureReason: string;
      attempt: number;
      maxAttempts: number;
    },
    signal: AbortSignal,
  ): Promise<MissionRecoveryProposalInput | null>;
  reindexVault(): Promise<VaultReindexStats | null>;
  health(): Promise<DaemonHealthReport>;
  status(): Promise<DaemonStatusReport>;
  recallModelStatus(): RecallModelStatus;
  helperModelStatus(): HelperModelStatus[];
  getPracticeRuns(): PracticeRuns | null;
  pluginActionTraitsFor(toolName: string): PluginActionTraits | undefined;
  revokeDeviceEverywhere(deviceId: string, opts?: { reason?: string }): Promise<unknown>;

}

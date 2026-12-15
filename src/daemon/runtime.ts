import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { ActionLog } from "../core/actionLog.ts";
import type { AgentQueueManager } from "../core/agentQueue.ts";
import { type PluginToolExecutor } from "../core/agentTools.ts";
import { Agenda } from "../core/agenda.ts";
import { AgendaWatch } from "../core/agendaWatch.ts";
import { AntiCheatBoundaryGuard } from "../core/antiCheatGuard.ts";
import {
  AttentionArbiter,
  deriveAttentionState,
  signalsFromOsContext,
} from "../core/attention.ts";
import type { BuildWatchSupervisor } from "../core/buildWatchSupervisor.ts";
import { ConversationArchive } from "../core/archive.ts";
import { takeAwayMessage } from "../core/awayMessage.ts";
import { BackgroundBrowserHands } from "../core/backgroundBrowserHands.ts";
import { Brain, TurnTicket, type BrainDeps, type TurnModelOverride } from "../core/brain.ts";
import { gameOnCard as cardGameOnCard, gpuUtilization } from "../core/cardWatch.ts";
import { CloudProfileCardStore } from "../core/cloudProfileCard.ts";
import { CommunityPublisherKeyStore, type CommunityPublisherKeyring } from "../core/communityPublisherKeys.ts";
import { ConfigStore, type Config } from "../core/config.ts";
import { CompanionStateStore } from "../core/companionState.ts";
import { SemanticContextPulse } from "../core/contextPulse.ts";
import { DailyRitualsManager } from "../core/dailyRituals.ts";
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
import { isQueueTaskId } from "../core/queueTaskId.ts";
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
import { SessionContinuityManager } from "../core/continuity.ts";
import { HandoffContinuityManager } from "../core/handoffContinuity.ts";
import { registerSafetySubsystem, type SafetySubsystemHandle } from "../core/costAudit.ts";
import {
  createStationCameraTransport,
  registerContinuityAndUxSubsystem,
  type CrossDeviceDispatcher,
} from "../core/crossDevice.ts";
import type { PhoneRunner } from "../core/phone.ts";
import { DataRoutingPolicy } from "../core/dataRoutingPolicy.ts";
import { CausalDryRunner } from "../core/dryRun.ts";
import { LocalEmbedder } from "../core/embedder.ts";
import { type HelperModelKey, type HelperModelStatus, type MayDownloadHelper } from "../core/helperModels.ts";
import {
  dropOldClockTimes,
  EncryptedStore,
  KeyUnavailableError,
  RECOVERY_KEY_PENDING_NOTICE,
  type KeyringSecretBackend,
} from "../core/encryptedStore.ts";
import { LocalEngine, type EngineStatus } from "../core/engine.ts";
import { detectEnvironment, type EnvironmentFacts } from "../core/environment.ts";
import { EpisodicGraph } from "../core/episodic.ts";
import { ExclusionPolicy } from "../core/exclusionPolicy.ts";
import { FastFollowUps } from "../core/fastFollowUps.ts";
import { FastVoiceTimerManager, warmFastVoiceEarcons, type FastVoiceAudioFrame, type FastVoiceCommandResult, type FastVoiceLatencyTelemetry } from "../core/fastVoiceCommands.ts";
import type { DesktopApp } from "../core/apps.ts";
import { Fleet } from "../core/fleet.ts";
import { GameWatch } from "../core/gameWatch.ts";
import { GuidedCoach, type CoachOverlayPayload } from "../core/guidedCoach.ts";
import { HybridPipeline } from "../core/hybridPipeline.ts";
import type { IsolatedWorkspaceManager } from "../core/isolatedWorkspace.ts";
import { Initiative } from "../core/initiative.ts";
import { TacticalOfficerController } from "../core/tacticalOfficer.ts";
import {
  WindowsAgentPlatformController,
  type WindowsAgentPlatformControllerDeps,
} from "../core/windowsAgentPlatform/index.ts";
import { createOffTacticalOfficerStatus, type TacticalOfficerStatus } from "../shared/tacticalOfficer.ts";
import { createOffWindowsAgentPlatformStatus, type WindowsAgentPlatformStatus } from "../shared/windowsAgentPlatform.ts";
import { searchEverywhere } from "../core/knowledge.ts";
import { Learner, quietTimeFor, withoutSecrets, type Learned } from "../core/learner.ts";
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
import { MemoryConnectorManager, ScreenTimelineConnector, type ConnectorKind, type ActiveWindowInfo, type ConnectorOptInState, type ConnectorPurgeResult } from "../core/memoryConnectors/index.ts";
import { registerMemorySubsystem } from "../core/memoryExport.ts";
import {
  MemoryDreamer,
  type DreamingReport,
  type DreamingWindowState,
} from "../core/memoryDreamer.ts";
import { ApprovalDesk, type ApprovalCard } from "../core/missionApproval.ts";
import { getDefaultMissionInbox, MissionInboxStore, setDefaultMissionInbox, type MissionInboxSource } from "../core/missionInbox.ts";
import { describeFrom, describeMission, failedStep, MissionBoard, pinnedMissionView, printedBy, stepKindOf, type AnsweredFrom, type DurableMission, type MissionRecoveryProposalInput, type MissionStep, type PinnedMissionView, type StepResult, type StepVerdict } from "../core/missionPlan.ts";
import { noteStepRan, runStep, stepFingerprint } from "../core/missionRules.ts";
import { MissionControl } from "../core/missions.ts";
import { consentRequiredMessage, createModelCallGate, OffMachineRefusedError, type ModelCallGate } from "../core/modelCallGate.ts";
import { ModelRouter, type TaskRoutingContext } from "../core/modelRouter.ts";
import type { ManagedLlamaServerBackend } from "../core/llamaServerBackend.ts";
import { NoticeWatch } from "../core/notices.ts";
import { hasRoutableNetworkInterface, OfflineCoordinator, type DeferredOutboxJob, type NetworkInterfacesProvider, type OfflineState } from "../core/offlineCoordinator.ts";
import { classifyInferenceEndpoint, offMachineConsentKey, type EffectiveInferenceLocality } from "../core/openaiBackend.ts";
import { orderGuard, orderReader } from "../core/orderChecks.ts";
import { buildActionPreview, type PolicyContext } from "../core/permissions.ts";
import type { PeerStateSyncEngine } from "../core/peerSync.ts";
import { autoStartIdeBridge, defaultIdeBridgeStatePath, type IdeBridgeRedactionConfig, type IdeBridgeServer } from "../core/ideBridge.ts";
import { OpenLoopTracker } from "../core/openLoops.ts";
import { OsContextEventBus } from "../core/osEventBus.ts";
import type { PluginSandbox } from "../core/pluginSandbox.ts";
import type { PluginRegistry } from "../core/pluginSdk.ts";
import type { PluginSandboxPlatformSummary, WasmtimeProbeStatus } from "../shared/wasmPluginSandbox.ts";
import { killActiveWorkflows } from "../core/wasmWorkflowRunner.ts";
import { ToolSequenceGuard, type PluginActionTraits } from "../core/riskRules.ts";
import { actionsFile, agendaFile, archiveFile, configFile, dataDir, deckLogFile, distilledSftFile, exportsDir, fleetDir, herPrivateDirs, historyFile, journalFile, memoryFile, missionInboxFile, missionsFile, modelsDir, ordersFile, playLogFile, remindersFile, resolveBundledRoot, routinesFile, searchCountFile, stationDir, tracesFile, trainingPairsFile, voiceTimersFile, workspaceDir } from "../core/paths.ts";
import {
  createPlatformAdapter,
  type PlatformAdapter,
  type PlatformCompanionOverlay,
} from "../core/platform/adapter.ts";
import { XdgDesktopPortalAdapter } from "../core/platform/xdgPortal.ts";
import { type ProviderAdapter } from "../core/providers/index.ts";
import { sealPreRestoreBackups } from "../core/profileBackup.ts";
import { Reach, type ReachDeps } from "../core/reach.ts";
import { AccessibilitySwitch, busctlSwitchBus } from "../core/accessibilitySwitch.ts";
import { Recall } from "../core/recall.ts";
import { ReminderStore } from "../core/reminders.ts";
import { ResearchDesk, researchReport } from "../core/research.ts";
import { RoutineWatch } from "../core/routines.ts";
import { StartupGuard, type BootStartStatus } from "../core/safeMode.ts";
import { SearchBudget } from "../core/searchBudget.ts";
import {
  resolveDefaultEncryptedStoreOptions,
  type LocalSecretBackendProbe,
} from "../core/secrets.ts";
import {
  createLiveSemanticBridgeStack,
  McpSemanticBridge,
  SemanticResolver,
  type BrowserStepUpRequest,
  type LiveSemanticBridgeStack,
} from "../core/semanticBridge.ts";
import { Sight } from "../core/sight.ts";
import { type MigrationImportReport, type MigrationSourceKind } from "../core/migrationImport.ts";
import { CompiledSkillStore } from "../core/skillCompiler.ts";
import {
  defaultSkillSearchRoots,
  SkillMdLoader,
  type SkillIndexEntry,
} from "../core/skillMdLoader.ts";
import { dataWasSetAside, openImportedSkillRecordAtStart, type ImportedSkillEntry, type ImportedSkillRecord } from "../core/importedSkillRecord.ts";
import { ensureLocalCopyKey } from "../core/snapshotVault.ts";
import { SpatialContextBinder } from "../core/spatialBinding.ts";
import { excerpt, StandingOrders } from "../core/standingOrders.ts";
import { CharacterStateMachine } from "../core/characterState.ts";
import { CompanionSenses } from "../core/companionSenses.ts";
import { MoodStateChannel } from "../core/moodStream.ts";
import { ProactiveTuningEngine, type ProactiveEmission } from "../core/proactiveTuning.ts";
import { SharedAttention } from "../core/sharedAttention.ts";
import {
  attachCalmProactivityFabric,
  type CalmProactivityFabricHandle,
} from "../core/calmProactivityFabric.ts";
import { SemanticCommandCache } from "../core/semanticCache.ts";
import {
  createOutcomeHonestyHook,
  createSemanticCacheHook,
  TurnHookPipeline,
} from "../core/turnHooks.ts";
import { type DiagnoseRedBuildContext, type UnrealBuildWatcher, type UnrealRedBuildDiagnosis } from "../core/unrealBuildWatch.ts";
import { tidyDeviceName } from "../core/station.ts";
import { findAlerts, readShipStatus } from "../core/status.ts";
import type { HerStore } from "../core/store.ts";
import type { MemorySyncBridge } from "../core/sync/memorySyncBridge.ts";
import type { SyncPairing } from "../core/sync/syncPairing.ts";
import { forShow, TraceKeeper, type TurnTrace } from "../core/trace.ts";
import { TraceFile } from "../core/traceFile.ts";
import { TrainingSink } from "../core/trainingExport.ts";
import { hardwareProfileFile, type LeftBehind, openTransientDirs, type TransientDirs } from "../core/transientDirs.ts";
import { VaultRagIndex, type VaultReindexStats } from "../core/vaultRag.ts";
import {
  LlamaVisionSidecar,
  type VisionDescriber,
} from "../core/visionSidecar.ts";
import {
  createSidecarVisualGrounder,
  type HybridVisualGrounder,
  type LocalVisionSidecarGrounderAdapter,
} from "../core/visualGrounder.ts";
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
import type { KokoroLikeEngine } from "../core/voice/onnxVoice.ts";
import { readWebPage, type SearchResult } from "../core/web.ts";
import type { WorkflowRecorder } from "../core/workflowRecorder.ts";
import { registerWorkspaceWorkflowSubsystem, type WorkflowRunner } from "../core/workflowRunner.ts";
import type { SelfCheckResult } from "../core/selfCheck.ts";
import type {
  BrainEvent,
  PeripheralCueSignal,
  SharedAttentionGazeSignal,
  StageEmbodimentConfig,
} from "../shared/ipc.ts";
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
import { registerSelfRepairSubsystem, type SelfRepairOptions } from "./selfRepairSubsystem.ts";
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
  mirrorPendingMissionRecoveryToInbox,
  openHerStoreWithAbort,
  type EvolutionSdftController,
  type SdftOvernightCandidateEvaluator,
  type SdftOvernightTrainerExec,
  type SdftOvernightWindowProbe,
} from "./handlers/evolutionSdftHandlers.ts";
import type { P6AmbientAndAncsSubsystems } from "../core/ambientPresence.ts";
import type { AsyncLongBuildTracker } from "../core/unrealBuildWatch.ts";
import { createBuildWatchHandlers, type BuildWatchHandlers } from "./handlers/buildWatchHandlers.ts";
import {
  createCloudCascadeHandlers,
  type CloudCascadeController,
  type RecallModelStatus,
} from "./handlers/cloudCascadeHandlers.ts";
import { isValidProviderKind, VALID_PROVIDER_KINDS } from "./handlers/providerChoices.ts";
import {
  createWatchSupervisorHandlers,
  type WatchSupervisorHandlers,
  type BuildWatchOverrides,
} from "./handlers/watchSupervisorHandlers.ts";
import {
  answerFastVoiceFirst,
  createChatHoldHandlers,
  withPointerText,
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

import { daemonWorkPresence, type WorkPresenceUiBridge } from "./workPresence.ts";
import { settledWithin, unlessAborted } from "./abortableWaits.ts";
import { PointerTakeover } from "./pointerTakeover.ts";
export type { HearingTranscriber, RecallModelStatus };

const WATCH_EVERY_MS = 2 * 60 * 1000;
/**
 * How long a stop waits for her conversation to be saved before it closes the rest of her: well
 * inside the 5 s a quit gives her whole closing, so the rest still has time to close.
 */
const CONVERSATION_SAVE_WAIT_MS = 3_000;
const SUBSYSTEM_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;

export interface DaemonSubsystemContext {
  daemon: AstraDaemon;
  config: ConfigStore;
  encryptedStore?: EncryptedStore;
  store: HerStore;
  memory: MemoryStore;
  recall: Recall;
  engine: LocalEngine;
  modelRouter: ModelRouter;
  dataRoutingPolicy: DataRoutingPolicy;
  offlineCoordinator: OfflineCoordinator;
  brain: Brain;
  reach: Reach;
  mcpHub: McpHub;
  dataDir: string;
  workspaceDir: string;
}

export interface SubsystemLifecycleHooks {
  start?(ctx: DaemonSubsystemContext): Promise<void> | void;
  stop?(ctx: DaemonSubsystemContext): Promise<void> | void;
  health?(): Promise<{ ok: boolean; detail?: string }> | { ok: boolean; detail?: string };
  rpcHandlers?: Record<string, (params: Record<string, unknown>, ctx: DaemonRpcContext) => Promise<unknown> | unknown>;
}

interface RegisteredSubsystem {
  name: string;
  hooks: SubsystemLifecycleHooks;
  started: boolean;
  lastError?: string;
}

export interface DaemonUiBridge extends WorkPresenceUiBridge {
  onBrainEvent?: (event: BrainEvent) => void;
  onEngineStatus?: (status: EngineStatus) => void;
  onDownloadUpdate?: (state: ReturnType<LocalEngine["downloadState"]>) => void;
  onShowNotice?: (text: string) => void;
  onPresenceChanged?: () => void;
  onStageReaction?: (event: string, detail?: string) => void;
  onAskUserStep?: (card: ApprovalCard, sensitive: boolean, signal: AbortSignal) => Promise<boolean | null>;
  onResetAsked?: (message: string) => void;
  onError?: (source: string, error: unknown) => void;
  onFullscreenGameStarted?: (game: string) => void;
  onFullscreenGameEnded?: (game: string) => void;
  onVoiceSpeak?: (text: string, fromDevice: string) => void;
  onVoiceStopSpeaking?: () => void;
  onVoiceMuteChanged?: (state: { mic: boolean; voice: boolean }) => void;
  onAwayStop?: () => void;
  onDeliverAlertFallback?: (options: { plain: string }) => void;
  onGameEnded?: (game: string, minutes: number) => void;
  onBrowserSearch?: (words: string, stop?: AbortSignal) => Promise<SearchResult[]>;
  onBrowserRead?: (url: string, signal?: AbortSignal) => ReturnType<typeof readWebPage>;
  onNeedsHuman?: (message: string) => void;
  onRunSelfCheck?: () => Promise<SelfCheckResult>;
  getTtsMsThisTurn?: () => number;
  setTraceForTurn?: (trace: TurnTrace | null) => void;
  stationUsername?: () => string | null;
  noteResetAsked?: (device: { name: string; pairedAt: string }) => string;
  setHandsAbilities?: (abilities: { controls: boolean; controlsProblem: string; input: boolean }) => void;
  setPhoneLink?: (available: boolean) => void;
  setCanAskPassword?: (available: boolean) => void;
  rereadStationAccount?: () => Promise<void>;
  detectFirewall?: () => Promise<void>;
  onCoachStep?: (payload: CoachOverlayPayload | null) => void;
  onTacticalStatusChange?: (status: TacticalOfficerStatus) => void;
  onWindowsAgentStatusChange?: (status: WindowsAgentPlatformStatus) => void;
  onFocusCompanyMode?: (active: boolean) => void;
  onStageYield2D?: (req: { yield: boolean }) => void;
  onStageSuspend?: (suspended: boolean) => void;
  onMissionChanged?: (pinned: PinnedMissionView | null) => void;
  onRouteChanged?: () => void;
  onPeripheralCue?: (cue: PeripheralCueSignal) => void;
  onSharedAttentionGaze?: (signal: SharedAttentionGazeSignal) => void;
  onStageEmbodimentChanged?: (cfg: StageEmbodimentConfig) => void;
  supportsPermissionPrompts?: boolean;
  onReady?: () => Promise<void> | void;
}

export interface AstraDaemonOptions {
  appRoot?: string;
  appName?: string;
  bundledRoot?: string;
  config?: ConfigStore;
  dataDirOverride?: string;
  workspaceDirOverride?: string;
  turnBudgets?: BrainDeps["turnBudgets"]; // per-turn time limits; off unless given
  selfRepair?: SelfRepairOptions; // her self-repair host; off unless given (R5)
  /** Where files of the moment go instead of the system's runtime folder (never the data folder). */
  runtimeDirOverride?: string;
  /** Optional dependency overrides for Windows Agent Platform (ODR / Agent Workspace tests). */
  windowsAgentPlatformOverride?: Partial<
    Pick<
      WindowsAgentPlatformControllerDeps,
      "platform" | "env" | "exists" | "exec" | "odrPathOverride" | "skipMsixProbe" | "hostProbe"
    >
  >;
  /** The cache folder for workspaces, instead of the user's own (never the data folder). */
  cacheDirOverride?: string;
  /** For tests: how often her transient folders are touched and a crash's cleared (ms). */
  transientHeartbeatMs?: number;
  /** For tests: how long a stop waits for her conversation to be saved (ms; 3 s otherwise). */
  conversationSaveWaitMs?: number;
  pluginsDir?: string;
  pluginSandboxOptions?: {
    platform?: NodeJS.Platform;
    probeBwrap?: () => Promise<boolean>;
    probeWasmtime?: () => Promise<WasmtimeProbeStatus>;
    wasmtimeBin?: string;
    wasmFuel?: number;
    wasmMemoryMb?: number;
    trustedPublicKeysPem?: readonly string[];
    /** Name resolution for a plugin's destinations and connection tests (tests replace it). */
    resolveHost?: (host: string) => Promise<string[]>;
  };
  socketPath?: string;
  tokenFile?: string;
  principal?: string;
  encryptedStore?: EncryptedStore;
  keyring?: KeyringSecretBackend;
  secretBackend?: LocalSecretBackendProbe;
  encryptionPassphrase?: string;
  startIpcServer?: boolean;
  /**
   * When true, booting a headless daemon whose data store is locked (`KeyUnavailableError`) binds
   * the local `DaemonIpcServer` + `authUnlockController` so Electron/CLI clients can unlock it
   * live via `auth.unlockStatus` / `auth.unlockWithPassphrase` without restarting the daemon.
   */
  serveIpcWhileLocked?: boolean;
  skipBackgroundTimers?: boolean;
  /**
   * For tests: keeps the station for other devices on this machine (no mDNS announcement, a
   * certificate for the given addresses only) and makes its password hash quick.
   */
  stationOptions?: ReachDeps["stationOptions"];
  /** For tests: replaces `kdeconnect-cli` in phone camera handoff without reaching real hardware. */
  phoneRunner?: PhoneRunner;
  companionOverlay?: PlatformCompanionOverlay;
  fetchImpl?: typeof fetch;
  offlineProbe?: () => Promise<boolean>;
  networkInterfaces?: NetworkInterfacesProvider;
  dreamingProbe?: () => Promise<Partial<DreamingWindowState>>;
  sdftOvernightProbe?: () => Promise<SdftOvernightWindowProbe>;
  sdftTrainerExec?: SdftOvernightTrainerExec;
  sdftCandidateEvaluator?: SdftOvernightCandidateEvaluator;
  /** Replaces the desktop's window list for the screen timeline observer (tests). */
  activeWindowProbe?: () => Promise<ActiveWindowInfo | null>;
  /** Explicit closed allowlist of user-configured towns exempt from weather MCP10 egress checks. */
  weatherAllowedPlaces?: readonly string[] | (() => readonly string[]);
  /**
   * Opt-in loopback IDE bridge listener (`O-1a`). Strictly `false` by default so cold headless
   * `AstraDaemon` boot binds zero TCP listening sockets (F08/F13 zero-footprint guarantee).
   * The Electron desktop shell (`src/main/index.ts`) enables this for interactive IDE sessions.
   */
  enableIdeBridge?: boolean;
  noticeWatchConfig?: {
    startManually?: boolean;
  };
  agendaConfig?: {
    sources: () => ConfigStore["value"]["agenda"]["calendars"];
    minutes: () => number;
    startManually?: boolean;
  };
  initiativeOverrides?: {
    inGame: () => string | null;
    brainAwake: () => boolean;
  };
  brainOverrides?: {
    notices?: () => NoticeWatch | null;
    shipAgenda?: () => { agenda: Agenda | undefined };
    onServicesReady?: (refs: {
      agenda: Agenda | null;
      agendaWatch: AgendaWatch | null;
      gameWatch: GameWatch | null;
      initiative: Initiative | null;
      noticeWatch: NoticeWatch | null;
    }) => void;
  };
  briefingDayEnd?: (now: Date) => number;
  formatAgendaBriefing?: (onToday: Awaited<ReturnType<Agenda["between"]>>, now: Date) => string;
  /** Replaces parts of her voice (tests). */
  voiceOverrides?: {
    /** Stands in for loading the Kokoro model: no model file is read, nothing is fetched. */
    loadEngine?: (cacheDir: string) => Promise<KokoroLikeEngine>;
    /** The user's yes to fetching the voice model, in place of the daemon's own answer. */
    mayDownload?: () => boolean;
    /** How long without a request before the voice model is freed. */
    idleRestMs?: number;
  };
  /** Replaces parts of the build watch (tests): its timings and where UnrealBuildTool logs. */
  buildWatchOverrides?: BuildWatchOverrides;
  /** Replaces parts of her hearing (tests). */
  hearingOverrides?: {
    /** Stands in for the Whisper model: no model file is read, nothing is fetched. */
    transcriber?: HearingTranscriber;
  };
  /**
   * How starting waits for her.db while another program of hers holds it (the background
   * service bringing it up to date, say). Unset, the thread itself waits, up to two minutes, as
   * the `astra` command and the service do. With `yielding` (the app: `APP_HER_STORE_OPEN`), no
   * try holds the thread for more than half a second, she says she is waiting
   * (`uiBridge.onShowNotice`), and stopping her gives the wait up. `waitMs` replaces the two
   * minutes (tests).
   */
  herStoreOpen?: { yielding?: boolean; waitMs?: number };
  uiBridge?: DaemonUiBridge;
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
  private openLoops: OpenLoopTracker | null = null;
  private dailyRituals: DailyRitualsManager | null = null;
  private ritualsTimer: NodeJS.Timeout | null = null;
  private ideBridgeServer: IdeBridgeServer | null = null;
  private ideBridgeRedaction: IdeBridgeRedactionConfig | null = null;
  private semanticBridgeStack: LiveSemanticBridgeStack | null = null;
  private backgroundBrowserHands: BackgroundBrowserHands | null = null;
  private contextPulse: SemanticContextPulse | null = null;
  private visualGrounder: HybridVisualGrounder | null = null;
  private cloudProfileCard: CloudProfileCardStore | null = null;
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
  private readonly configRecovery: ConfigRecoveryController;
  private readonly ambientContinuity: AmbientContinuityController;
  private readonly buildWatch: BuildWatchHandlers;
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
      getIpcServer: () => this.ipcServer,
      setHandsOff: (off) => this.setHandsOff(off),
      isScreenLocked: () => this.isLocked() || this.screenLocked,
      onVoiceStopSpeaking: () => this.uiBridge.onVoiceStopSpeaking?.(),
      onVoiceMuteChanged: (state) => this.uiBridge.onVoiceMuteChanged?.(state),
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
          status === "failed" || update.allClearSuppressed ? "failing" : status === "completed" ? "passing" : "running",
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
    if (next) {
      this.emitClearedGaze(false, true);
      this.missions?.handleVaultLock();
      void killActiveWorkflows("screen-lock").catch(() => undefined);
      this.vaultRagIndex = null;
      this.vaultRagRootsKey = "";
    }
  }
  killSyncHandsOff(off: boolean): void {
    this.ambientContinuity.setHandsOff(off);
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
    const LOCKED_ALLOWED_METHODS = new Set(["ping", "health", "shutdown"]);
    const rawHandlers = this.buildCoreRpcHandlers();
    const handlers: Record<string, DaemonRpcHandler> = {};
    for (const [method, fn] of Object.entries(rawHandlers)) {
      handlers[method] = LOCKED_ALLOWED_METHODS.has(method)
        ? fn
        : async (params, ctx) => {
            if (!this.encryptedStore && this.lockedError) {
              throw new Error(
                `Astra Navi data is locked (${this.lockedError.reason}). Unlock via auth.unlockWithPassphrase before calling "${method}".`,
              );
            }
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
        return this.getRegisteredRpcHandler(method);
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
      await this.start();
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
    this.memoryDreamer = new MemoryDreamer({
      memory,
      db: store,
      episodic: this.episodicGraph,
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
    // One owner of the accessibility switch; a marker from a run that died with it on is undone first.
    this.accessibilitySwitch = new AccessibilitySwitch({
      bus: busctlSwitchBus(),
      markerFile: join(this.dataPath, "a11y-switch-ours"),
    });
    await this.accessibilitySwitch.recoverAfterCrash();
    this.platformAdapter = createPlatformAdapter({
      scriptDir: join(scratch, "scripts"),
      handsScript: join(this.bundledRoot, "hands", "hands.py"),
      winScriptPath: join(this.bundledRoot, "hands", "win_hands.ps1"),
      portal: this.portal,
      companionOverlay: this.uiBridge ? this.options.companionOverlay : undefined,
      antiCheatGuard: this.antiCheatGuard,
      accessibilitySwitch: this.accessibilitySwitch,
    });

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
    this.attentionArbiter = new AttentionArbiter();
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
      ...(this.openLoops ? { openLoops: this.openLoops } : {}),
    });
    this.actions = new ActionLog(actionsFile(this.dataPath), undefined, store);
    await this.actions.load();
    // Pictures of the screen are kept in memory while they are read, where the system has a
    // folder for that (Linux: the tmpfs under $XDG_RUNTIME_DIR); elsewhere they go to the
    // user's cache folder for that moment, never to the data folder. Each is deleted once read.
    const sightDir = join(scratch, "sight");

    this.visionSidecar = new LlamaVisionSidecar({
      modelsDir: modelsDir(this.dataPath),
      brainChoice: () => this.config.value.brain,
      totalVramBytes: () => this.engine?.knownTotalVramBytes() ?? cachedTotalVramBytes,
      enabled: () => this.config.value.sight.nativeVision,
      binaryPath: () => this.config.value.sight.llamaServerPath,
      endpoint: () => this.config.value.sight.visionEndpoint,
      extraBinDirs: [join(this.dataPath, "bin")],
      gpuBusy: () => (this.gameWatch?.current()?.game ?? null) !== null,
      localModelLoaded: () => this.engine?.isLocalModelLoaded() ?? false,
      freeVramBytes: () => this.engine?.freeVramBytes() ?? Promise.resolve(null),
      resourceGovernor: this.resourceGovernor,
      beforeSpawn: async () => {
        if (!this.brain?.isTurnActive()) {
          await this.engine?.unload();
        }
      },
    });

    const visionSidecar = this.visionSidecar;
    const unifiedVisionDescriber: VisionDescriber & LocalVisionSidecarGrounderAdapter = {
      describeImage: async (imagePng, options) => {
        const managedLlama = this.cloudCascade.getManagedLlamaServer();
        if (managedLlama?.status().unifiedVisionActive) {
          const unified = await managedLlama.describeImage(imagePng, options);
          if (unified !== null) return unified;
        }
        return visionSidecar.describeImage(imagePng, options);
      },
      status: () => {
        const managedStatus = this.cloudCascade.getManagedLlamaServer()?.status();
        if (managedStatus?.unifiedVisionActive) {
          return {
            available: true,
            modelPath: managedStatus.modelPath,
            mmprojPath: managedStatus.mmprojPath,
            modelSource: "brain",
          };
        }
        return visionSidecar.status();
      },
      lastArbitrationDecision: () => visionSidecar.lastArbitrationDecision(),
      dispose: async () => {
        await visionSidecar.dispose();
      },
    };

    this.visualGrounder = createSidecarVisualGrounder({
      visionSidecar: unifiedVisionDescriber,
      ...(this.resourceGovernor ? { resourceGovernor: this.resourceGovernor } : {}),
      gpuBusy: () => (this.gameWatch?.current()?.game ?? null) !== null,
      localModelLoaded: () => this.engine?.isLocalModelLoaded() ?? false,
      freeVramBytes: () => this.engine?.freeVramBytes() ?? Promise.resolve(null),
    });

    // The picture model is fetched only once the user allows it; until then a look gives the
    // text on the screen and says what describing it needs. A copy on disk is still used.
    this.sight = new Sight(join(modelsDir(this.dataPath), "speech"), sightDir, {
      mayDownload: this.mayDownloadHelper,
      onModelNeeded: (keys) => this.noteHelperModelsNeeded("Describing the screen", keys),
      adapter: this.platformAdapter ?? undefined,
      gpuBusy: () => (this.gameWatch?.current()?.game ?? null) !== null,
      visionSidecar: unifiedVisionDescriber,
      resourceGovernor: this.resourceGovernor,
      visualGrounder: this.visualGrounder,
    });

    this.noticeWatch = new NoticeWatch({
      adapter: this.platformAdapter ?? undefined,
      skip: () => this.config.value.notices.skip,
      ownNames: [this.appName, "Astra Navi", "astra-navi", "ai-chan"],
    });
    if (
      !this.options.noticeWatchConfig?.startManually &&
      !this.safeModeBoot.safeMode &&
      this.config.value.notices.read
    ) {
      this.noticeWatch.start();
    }

    await this.uiBridge.rereadStationAccount?.();

    this.semanticResolver = new SemanticResolver();

    // One ticket book: a ticket the desktop leaves on sleep is the one a phone claims at the
    // Station, and one a phone leaves is the one `continuity.claim` finds.
    this.continuity = new SessionContinuityManager({ enabled: true });
    this.handoffContinuity = new HandoffContinuityManager({
      continuity: this.continuity,
      getPinnedMission: () => this.board?.pinnedView() ?? null,
      getSessionPrivacy: () => {
        const privacy = this.brain?.getSessionPrivacyState();
        const taint = this.brain?.getContextTaintState();
        const cloudEgressBlocked =
          privacy?.cloudEgressBlocked ?? this.engine?.isSessionLocalOnly() === true;
        const lanOwnerHandoffBlocked =
          privacy?.lanOwnerHandoffBlocked ?? this.engine?.isLanOwnerHandoffBlocked() === true;
        const readOutsideText = privacy?.readOutsideText ?? taint?.readOutsideText === true;
        const visualTaint = privacy?.visualTaint ?? taint?.visualTaint === true;
        const audioTaint = privacy?.audioTaint === true;
        const contextPulseTaint = privacy?.contextPulseTaint === true;
        const exclusionPolicyHit = privacy?.exclusionPolicyHit === true;
        const tainted = Boolean(
          readOutsideText || visualTaint || audioTaint || contextPulseTaint || exclusionPolicyHit,
        );
        return {
          cloudEgressBlocked,
          lanOwnerHandoffBlocked,
          sessionReadLocalOnly: lanOwnerHandoffBlocked,
          tainted,
          readOutsideText,
          visualTaint,
          audioTaint,
          contextPulseTaint,
          exclusionPolicyHit,
        };
      },
    });

    let lastWelcomeBackHandledAt = "";
    this.companionSenses = new CompanionSenses({
      doNotDisturb: () => this.config.value.doNotDisturb,
      inGame: () => this.gameWatch?.current()?.game ?? null,
      skipApps: () => this.config.value.notices.skip,
      adapter: this.platformAdapter ?? undefined,
      osEventBus: this.osEventBus ?? undefined,
      attentionArbiter: this.attentionArbiter ?? undefined,
      getQuietHours: () =>
        this.config.value.quietHours.enabled
          ? {
              startHour: this.config.value.quietHours.startHour,
              endHour: this.config.value.quietHours.endHour,
            }
          : null,
      brainAwake: () => this.engine?.isLoaded() ?? false,
      userAddress: () => this.config.value.character.userAddress,
      phraseWelcomeBack: async (ctx) => {
        if (!this.engine?.isLoaded() || this.engine.effectiveLocality?.().leavesMachine) {
          return null;
        }
        const address = this.config.value.character.userAddress.trim() || "Captain";
        const instructions =
          `Greet ${address} warmly in one short, natural sentence on their return (${ctx.timeOfDay}). ` +
          "Do not invent facts. Mention only the summary items provided.";
        const input = [
          ctx.awayMinutes !== null ? `Away for about ${ctx.awayMinutes} minutes.` : "",
          ctx.fallbackSummary,
        ]
          .filter(Boolean)
          .join(" ");
        return this.engine.sideQuestion(instructions, input, this.untilStopped.signal);
      },
      getPendingApprovals: () => this.approvalDesk?.cards() ?? [],
      getMissionsSummary: () => {
        const pinned = this.board?.pinnedView() ?? null;
        return {
          completed: pinned?.state === "completed" ? [pinned.title] : [],
          waiting:
            pinned &&
            (pinned.state === "awaiting_approval" ||
              pinned.state === "blocked" ||
              pinned.state === "planned")
              ? [pinned.title]
              : [],
          running: pinned?.state === "running" ? [pinned.title] : [],
          pinned,
        };
      },
      onDeliverNotifications: (_items, summary) => {
        this.initiative?.raise({
          kind: "alert",
          requested: false,
          outsideText: true,
          text: summary,
          plain: summary,
        });
      },
      onWelcomeBackEvent: (event) => {
        lastWelcomeBackHandledAt = event.briefing.at;
        this.initiative?.raise({
          kind: "briefing",
          requested: true,
          outsideText: event.outsideText,
          text: event.text,
          plain: event.plain,
        });
      },
      onWelcomeBack: (briefing) => {
        if (briefing.at === lastWelcomeBackHandledAt) return;
        this.initiative?.raise({
          kind: "briefing",
          requested: true,
          outsideText: true,
          text: briefing.summary,
          plain: briefing.summary,
        });
      },
      onMood: (mood, postureHint) => {
        this.moodChannel.update(mood, postureHint);
      },
      onEvent: (event) => {
        if (event.type === "presence") {
          const state = event.payload["state"];
          if (state === "home" || state === "away") {
            void this.ambientContinuity.onPhonePresenceTransition(state).catch(() => undefined);
          }
        }
      },
    });

    this.missionInbox = new MissionInboxStore({
      file: missionInboxFile(this.dataPath),
      encryptedStore,
      snapshotUndo: () =>
        this.safetyHandle?.snapshotUndo ?? this.brain?.getSafetyServices().snapshotUndo,
      // Cuts speech and the brain turn only. Cancelling a mission is `stopMission`'s alone:
      // it knows who asked and its outcome is what the inbox reports, so a stop reaches the
      // board once and is credited to the right surface.
      onStopTask: (task) => {
        this.uiBridge.onVoiceStopSpeaking?.();
        this.voiceAudio.interruptSpeaking();
        this.brain?.interrupt();
        return this.watchSupervisor.onInboxStop(task);
      },
      onDecisionResolved: (decision, resolution) =>
        this.watchSupervisor.onDecisionResolved(decision, resolution),
      stopMission: async (missionId, ctx) =>
        (await this.board?.cancel(
          missionId,
          ctx.source === "phone"
            ? { from: "device", name: ctx.deviceName ?? "Phone" }
            : { from: "pc" },
        )) ?? "failed",
      rollbackMission: async (missionId) => (await this.board?.rollback(missionId)) ?? false,
      // Says which case it was, so "refused" (a phone and a PC-only card) is never read as
      // "no longer open". With no desk, no card can be open on it.
      answerApproval: (approvalId, allowed, ctx) =>
        this.approvalDesk?.answer(
          approvalId,
          allowed,
          ctx.source === "phone"
            ? { from: "device", name: ctx.deviceName ?? "Phone" }
            : { from: "pc" },
        ) ?? "absent",
      onRecoveryDecided: async (proposal, decision, ctx) => {
        if (this.syncingRecoveryIds.has(proposal.proposalId)) return { ok: true };
        const board = this.board;
        if (!board) {
          return {
            ok: false,
            reason: "Mission board is not initialized.",
            statusCode: 503,
          };
        }
        const by: AnsweredFrom =
          ctx.source === "phone"
            ? { from: "device", name: (ctx.deviceName ?? "Phone").slice(0, 60) }
            : { from: "pc" };
        this.syncingRecoveryIds.add(proposal.proposalId);
        try {
          if (decision.allow) {
            const res = await board.approveRecoveryProposal(
              proposal.missionId,
              proposal.proposalId,
              by,
            );
            if (!res.ok) {
              const reason = res.reason ?? "Recovery proposal was not approved by the mission board.";
              const statusCode = /pc|pinned|remote/i.test(reason) ? 403 : 409;
              return { ok: false, reason, statusCode };
            }
          } else {
            const rejected = await board.rejectRecoveryProposal(
              proposal.missionId,
              proposal.proposalId,
              by,
            );
            if (!rejected) {
              const mission = board.get(proposal.missionId);
              const unpinnedRemote = by.from === "device" && mission && !mission.pinnedToDevices;
              return {
                ok: false,
                reason: unpinnedRemote
                  ? "Only the PC or a pinned device may reject this recovery proposal."
                  : "Recovery proposal is no longer pending on the mission board.",
                statusCode: unpinnedRemote ? 403 : 409,
              };
            }
          }
          this.ipcServer?.broadcastEvent("mission:changed", {
            id: proposal.missionId,
            action: decision.allow ? "approveRecoveryProposal" : "rejectRecoveryProposal",
            proposalId: proposal.proposalId,
          });
          this.ipcServer?.broadcastEvent("presence:changed", {});
          return { ok: true };
        } finally {
          this.syncingRecoveryIds.delete(proposal.proposalId);
        }
      },
    });
    await this.missionInbox.load();
    await this.ambientContinuity.reconcilePersistedBuildTasks();
    setDefaultMissionInbox(this.missionInbox);

    this.sharedAttention = new SharedAttention({
      allowedWorkspaces: () => [this.getWorkspaceDir()],
      ownPid: process.pid,
      ownApps: [this.appName, "astra-navi-desktop", "ai-chan-desktop"],
      exclusionPolicy: () => this.memoryStore?.getExclusionPolicy() ?? null,
      onChange: (state) => {
        const signal = deriveSharedAttentionGazeSignal(state, {
          handsOff: this.config.value.handsOff === true,
          locked: this.isLocked() || this.screenLocked,
        });
        this.uiBridge.onSharedAttentionGaze?.(signal);
        this.ipcServer?.broadcastEvent("shared-attention:gaze", signal);
      },
    });
    this.proactiveTuning = new ProactiveTuningEngine({
      rulesFilePath: join(this.dataPath, "proactive-rules.json"),
      encryptedStore,
      isLocked: () => !this.encryptedStore || !this.encryptedStore.getKeyStatus().available,
      onEmit: (emission) => this.handleProactiveEmission(emission),
      onPhoneAlert: (emission) => {
        this.reach?.recordAlert({
          title: emission.title,
          body: `${emission.summary} (${emission.reason})`,
        });
      },
    });
    if (!this.proactiveTuning.isLocked()) {
      await this.proactiveTuning.load();
    }
    if (this.initiative) {
      this.calmFabric?.dispose();
      this.calmFabric = attachCalmProactivityFabric({
        initiative: this.initiative,
        attentionArbiter: this.attentionArbiter,
        osEventBus: this.osEventBus,
        proactiveTuning: this.proactiveTuning,
        agendaWatch: this.agendaWatch,
        routines: this.routines,
        allowedBuildWorkspaces: [this.getWorkspaceDir()],
        userAddress: () => this.config.value.character.userAddress,
        onPeripheralCue: (cue) => {
          this.uiBridge.onPeripheralCue?.(cue);
          this.ipcServer?.broadcastEvent("proactivity:peripheral-cue", cue);
        },
      });
      if (this.config.value.handsOff) this.calmFabric.buildWatcher.pause();
    }
    await this.buildWatch.start();

    this.fastVoiceTimers = new FastVoiceTimerManager({
      file: voiceTimersFile(this.dataPath),
      encryptedStore,
      onExpired: (timer) => {
        const label =
          timer.label === "timer" ? "Your timer is done." : `Your ${timer.label} timer is done.`;
        this.showNotice(label);
        this.initiative?.raise({
          kind: "reminder",
          requested: true,
          text: label,
          plain: label,
        });
      },
    });
    await this.fastVoiceTimers.start();
    // One memory of her last fast timer action for every route: a phone timer is edited at the PC.
    this.fastFollowUps = new FastFollowUps();
    await this.watchSupervisor.start();
    warmFastVoiceEarcons();

    this.reach = new Reach({
      config: this.config,
      sight: this.sight,
      scriptDir: join(scratch, "scripts"),
      modelsCacheDir: join(modelsDir(this.dataPath), "speech"),
      mayDownloadHelper: this.mayDownloadHelper,
      onHelperModelNeeded: (keys) =>
        this.noteHelperModelsNeeded("Turning recorded sound into words", keys),
      handsScript: join(this.bundledRoot, "hands", "hands.py"),
      adapter: this.platformAdapter ?? undefined,
      antiCheatGuard: this.antiCheatGuard ?? undefined,
      resourceGovernor: this.resourceGovernor,
      isGameActive: () => (this.gameWatch?.current()?.game ?? null) !== null,
      onDeviceRevoked: (event) => {
        try {
          if (this.syncConnectors.getSyncEngine() || this.config.value.wave2.lanPeers.length > 0) {
            const { engine } = this.ensureSyncSubsystem();
            if (event.deviceId && event.deviceId !== engine.nodeId) {
              engine.issueRevocationRecord(event.deviceId, event.reason);
            }
          }
        } catch {
          // Best-effort peer revocation gossip when sync is initialized.
        }
      },
      ownApps: [this.appName, "astra-navi-desktop", "ai-chan-desktop"],
      stationDir: stationDir(this.dataPath),
      encryptedStore,
      ...(this.options.stationOptions ? { stationOptions: this.options.stationOptions } : {}),
      phoneAppFile: join(this.bundledRoot, "phone-app", "build", "astra-navi.apk"),
      semanticResolver: this.semanticResolver,
      ...(this.osEventBus ? { osEventBus: this.osEventBus } : {}),
      ...(this.visualGrounder ? { visualGrounder: this.visualGrounder } : {}),
      onNotice: (text, seen) =>
        this.initiative?.raise({
          kind: "alert",
          requested: false,
          outsideText: true,
          ...(seen ? { seenOnScreen: [seen] } : {}),
          text,
        }),
      onAwayMessage: (text, device, options) => {
        const taken = takeAwayMessage(
          this.brain,
          text,
          () => this.uiBridge.onVoiceSpeak?.(text, device.name),
          options,
        );
        // His phone turn reached the brain (no fast command took it): the memory no longer follows.
        if (taken && this.brain?.isDryRunMode() !== true) this.fastFollowUps?.clear();
        return taken;
      },
      onAwayStop: () => {
        this.uiBridge.onAwayStop?.();
        this.brain?.interrupt();
        this.uiBridge.onVoiceStopSpeaking?.();
      },
      onStationChanged: () => this.uiBridge.onPresenceChanged?.(),
      continuity: this.continuity,
      handoffContinuity: this.handoffContinuity ?? undefined,
      crossDevice: () => this.crossDeviceDispatcher,
      companionSenses: this.companionSenses,
      moodChannel: this.moodChannel,
      getMemorySyncBridge: () => {
        try {
          return this.ensureSyncSubsystem().bridge;
        } catch {
          return this.syncConnectors.getSyncBridge();
        }
      },
      approvals: {
        cards: () => this.approvalDesk?.cards() ?? [],
        allCards: () => this.approvalDesk?.allCards() ?? [],
        answer: (id, allowed, device) =>
          this.approvalDesk?.answerFromDevice(id, allowed, tidyDeviceName(device.name)) ?? false,
      },
      pinnedMission: {
        current: () => this.board?.pinnedView() ?? null,
        steer: async (missionId, note, device) => {
          const updated = await this.board?.steer(missionId, note, {
            from: "device",
            name: tidyDeviceName(device.name),
          });
          return updated ? pinnedMissionView(updated) : null;
        },
        stop: (missionId, device) =>
          this.board?.cancelPinned(missionId, {
            from: "device",
            name: tidyDeviceName(device.name),
          }) ?? Promise.resolve(false),
      },
      missionInbox: {
        snapshot: () =>
          this.missionInbox?.snapshot() ?? {
            version: 1,
            activeObjective: null,
            verifiedOutcomes: [],
            nextDecision: null,
            items: [],
            lastActionableTaskId: null,
            updatedAt: new Date().toISOString(),
          },
        whereWereWe: (taskId) =>
          this.missionInbox?.whereWereWe(taskId) ?? {
            taskId: null,
            objective: null,
            verified: [],
            nextDecision: null,
            spokenSummary: "Nothing is currently active in the Mission Inbox.",
          },
        act: async (req, device) => {
          if (!this.missionInbox) {
            throw new Error("Mission Inbox is not initialized.");
          }
          return this.missionInbox.act(req, {
            source: "phone",
            deviceName: tidyDeviceName(device.name),
          });
        },
        subscribe: (listener) => this.missionInbox?.subscribe(listener) ?? (() => undefined),
      },
      onFastVoiceCommand: async ({ transcript, device, eosAtMs }) => {
        const fast = await this.handleFastVoiceUtterance(transcript, {
          eosAtMs,
          source: "phone",
          deviceName: tidyDeviceName(device.name),
        });
        if (!fast.matched) return { matched: false };
        return {
          matched: true,
          ok: fast.ok,
          reply: fast.reply,
          earcon: fast.earcon,
          telemetry: fast.telemetry,
        };
      },
      traces: () => forShow(this.awayTraces.list()),
      onResetAsked: (device) => {
        const notice =
          this.uiBridge.noteResetAsked?.(device) ??
          `Device "${device.name}" asked to reset pairing.`;
        this.showNotice(notice);
        this.uiBridge.onResetAsked?.(notice);
      },
      onProblem: (message) => {
        this.uiBridge.onError?.("reach", message);
        this.emitBrainEvent({ type: "caution", message });
      },
    });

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

    const invokeBrowserSearch = (
      words: string,
      stop?: AbortSignal,
    ): Promise<SearchResult[]> => {
      if (this.uiBridge.onBrowserSearch) {
        return this.uiBridge.onBrowserSearch(words, stop);
      }
      if (this.ipcServer?.hasReverseRpcClient()) {
        return this.ipcServer
          .callClient<SearchResult[]>("ui.browserSearch", { words }, { signal: stop })
          .catch(() => []);
      }
      return Promise.resolve([]);
    };

    const hasBrowserReadBridge = (): boolean =>
      Boolean(this.uiBridge.onBrowserRead) || this.ipcServer?.hasReverseRpcClient() === true;

    const invokeBrowserRead = (
      url: string,
      signal?: AbortSignal,
    ): ReturnType<typeof readWebPage> => {
      if (this.uiBridge.onBrowserRead) {
        return this.uiBridge.onBrowserRead(url, signal);
      }
      if (this.ipcServer?.hasReverseRpcClient()) {
        return this.ipcServer.callClient<Awaited<ReturnType<typeof readWebPage>>>(
          "ui.browserRead",
          { url },
          { signal },
        );
      }
      return Promise.reject(new Error("Browser read bridge is unavailable."));
    };

    const webSearch = (query: string, signal?: AbortSignal) => {
      const guard = this.offlineCoordinator?.guardExternalWebCall("web_search");
      if (guard && !guard.allowed) {
        return Promise.resolve([]);
      }
      const hasBrowser =
        Boolean(this.uiBridge.onBrowserSearch) || this.ipcServer?.hasReverseRpcClient() === true;
      return searchEverywhere(
        query,
        {
          language: this.config.value.language,
          linux: this.environment?.commands.has("pacman") ?? false,
          searxngUrl: this.config.value.search.searxngUrl,
          braveApiKey: this.config.value.search.braveApiKey,
          mayAskBrave: () => this.searchBudget?.take() ?? true,
          browser: hasBrowser ? invokeBrowserSearch : undefined,
        },
        signal,
      );
    };

    const webRead = async (url: string, signal?: AbortSignal): ReturnType<typeof readWebPage> => {
      const guard = this.offlineCoordinator?.guardExternalWebCall(`read_web_page(${url})`);
      if (guard && !guard.allowed) {
        throw new Error(guard.reason);
      }
      try {
        const page = await readWebPage(url, signal);
        if (page.text.length >= 400 || !hasBrowserReadBridge()) return page;
      } catch (error) {
        if (!hasBrowserReadBridge() || signal?.aborted) throw error;
      }
      if (!hasBrowserReadBridge()) {
        throw new Error("Browser read bridge is unavailable.");
      }
      return invokeBrowserRead(url, signal);
    };

    this.research = new ResearchDesk({
      // Filed under "research" in the cost log, apart from her conversation's turns.
      openWorker: (instructions) => thinker.openWorker(instructions, { taskId: "research" }),
      web: {
        search: (query, signal) => {
          const guard = this.offlineCoordinator?.guardExternalWebCall("research_web_search");
          if (guard && !guard.allowed) return Promise.resolve([]);
          return searchEverywhere(
            query,
            {
              language: this.config.value.language,
              linux: this.environment?.commands.has("pacman") ?? false,
              searxngUrl: this.config.value.search.searxngUrl,
              braveApiKey: this.config.value.search.braveApiKey,
              mayAskBrave: () => this.searchBudget?.take() ?? true,
            },
            signal,
          );
        },
        read: async (url, signal) => {
          const guard = this.offlineCoordinator?.guardExternalWebCall("research_read_web_page");
          if (guard && !guard.allowed) throw new Error(guard.reason);
          return readWebPage(url, signal);
        },
      },
      language: () => this.config.value.language,
      userAddress: () => this.config.value.character.userAddress,
      displayName: () => this.config.value.character.displayName,
      reportsDir: join(this.environment.workspace, "reports"),
      memory,
      actions: this.actions,
      workspace: this.environment.workspace,
      onFinished: (job) =>
        this.initiative?.raise({
          kind: "mission",
          requested: true,
          outsideText: true,
          text: researchReport(job),
          plain:
            job.state === "done"
              ? `The research "${job.title}" is finished. The report is saved at ${job.reportFile ?? "(nowhere)"}.`
              : `The research "${job.title}" ${job.state === "stopped" ? "was stopped" : "failed"}.`,
        }),
    });

    this.options.brainOverrides?.onServicesReady?.({
      agenda: this.agenda,
      agendaWatch: this.agendaWatch,
      gameWatch: this.gameWatch,
      initiative: this.initiative,
      noticeWatch: this.noticeWatch,
    });

    const localPrincipal = this.options.principal?.trim() || resolveLocalIpcPrincipal();

    const screenTimelineEnabled = Boolean(
      this.config.value.connectors.screenTimeline.enabled &&
        this.config.value.connectors.screenTimeline.scopeConfirmed,
    );
    this.screenTimeline = new ScreenTimelineConnector({
      dataDir: this.dataPath,
      memoryStore: memory,
      store,
      encryptedStore: encryptedStore ?? undefined,
      exclusionPolicy,
      enabled: screenTimelineEnabled,
      // Only consulted while the user has turned the connector on; never during a game.
      observer: {
        readActiveWindow: async () => {
          if (this.options.activeWindowProbe) return this.options.activeWindowProbe();
          const layout = await this.platformAdapter?.windowManager.layout();
          const focused = layout?.windows.find((w) => w.active && !w.minimized);
          return focused ? { app: focused.app, title: focused.title } : null;
        },
        isGameActive: () => (this.gameWatch?.current()?.game ?? null) !== null,
        autoPoll: this.options.skipBackgroundTimers !== true,
      },
    });
    if (screenTimelineEnabled) {
      await this.screenTimeline.start();
    }
    this.connectorManager = new MemoryConnectorManager({
      dataDir: this.dataPath,
      memoryStore: memory,
      store,
      encryptedStore: encryptedStore ?? undefined,
      exclusionPolicy,
      workspaceDir: this.getWorkspaceDir(),
      enforceOptIn: true,
      initialStates: this.connectorStatesFromConfig(this.config.value),
      screenTimeline: this.screenTimeline,
      onStateChanged: (states) => this.persistConnectorStatesToConfig(states),
    });
    try {
      this.connectorManager.keyItemIds();
    } catch (error) {
      console.warn("[connectors] item ids could not be keyed; trying again next start:", error);
    }

    await this.syncPluginsFromConfig();

    this.skillLoader = new SkillMdLoader({
      workspaceDir: this.getWorkspaceDir(),
      dataDir: this.dataPath,
      // Without the record (a daemon stopping), every skill is taken for an imported one.
      isImported: (folder, sha256) => this.importedSkillRecord?.isImported(folder, sha256) ?? true,
    });

    this.windowsAgentPlatform = new WindowsAgentPlatformController({
      ...(this.options.windowsAgentPlatformOverride ?? {}),
      dataDir: this.dataPath,
      homeDir: this.environment?.home ?? homedir(),
      isHandsOff: () => this.config.value.handsOff,
      getConfig: () => this.config.value.windowsAgentPlatform,
      getOutboundMcpListener: () => {
        const mc = this.config.value.listeners.mcpServer;
        return {
          enabled: mc.enabled,
          host: mc.host,
          port: mc.port,
          hasToken: mc.bearerToken.trim().length >= 32,
        };
      },
      getMcpHub: () => this.mcpHub,
      getExclusionPolicy: () => this.memoryStore?.getExclusionPolicy() ?? null,
      getPolicyContext: () => ({
        workspace: this.environment?.workspace ?? process.cwd(),
        home: this.environment?.home ?? homedir(),
        privateDirs: this.herPrivateDirs(),
        handsOff: this.config.value.handsOff,
        sequenceGuard: this.sequenceGuard,
      }),
      getUserMcpServers: () => this.config.value.mcp.servers,
      onStatusChange: (status) => {
        this.uiBridge.onWindowsAgentStatusChange?.(status);
      },
    });

    if (this.options.enableIdeBridge === true) {
      const ideStatePath = this.options.dataDirOverride ? null : defaultIdeBridgeStatePath();
      const ideAuto = await autoStartIdeBridge({
        stateFilePath: ideStatePath,
        allowedWorkspaces: () => [this.environment?.workspace ?? this.workspacePath],
        remoteWorkspaceMap: () => this.config.value.ideBridge?.remoteWorkspaceMap ?? [],
        allowConnectedIdeWorkspaces: false,
        registerRedaction: (redaction) => {
          this.ideBridgeRedaction = redaction;
        },
      });
      this.ideBridgeServer = ideAuto.ok ? ideAuto.server : null;
      this.ideBridgeRedaction = ideAuto.ok ? ideAuto.server.getRedactionConfig() : null;
    } else {
      this.ideBridgeServer = null;
      this.ideBridgeRedaction = null;
    }

    const mcpBridgeOptions = {
      appAliases: () => this.windowsAgentPlatform?.getStructuredAppAliases() ?? {},
      policyContext: () => ({
        workspace: this.environment?.workspace ?? process.cwd(),
        home: this.environment?.home ?? homedir(),
        privateDirs: this.herPrivateDirs(),
        handsOff: this.config.value.handsOff,
        sequenceGuard: this.sequenceGuard,
      }),
    };
    const isInteractiveBrowserActionsEnabled = (): boolean =>
      Boolean(this.config.value.browser?.interactiveBrowserActionsEnabled);
    const onBrowserOutsideText = (): void => {
      this.brain?.noteBrowserOutsideText();
    };
    const confirmBrowserStepUp = (req: BrowserStepUpRequest): Promise<boolean> =>
      this.confirmBrowserStepUp(req);

    this.semanticBridgeStack = createLiveSemanticBridgeStack({
      platform: process.platform,
      ideBridge: this.ideBridgeServer,
      exclusionPolicy,
      browserAllowlist: () => this.config.value.browser?.allowlist ?? [],
      ...(this.mcpHub ? { mcpHub: this.mcpHub, mcpBridgeOptions } : {}),
      interactiveBrowserActionsEnabled: isInteractiveBrowserActionsEnabled,
      sequenceGuard: this.sequenceGuard,
      onBrowserOutsideText,
      confirmBrowserStepUp,
      userAddress: this.config.value.character.userAddress,
    });
    this.mcpSemanticBridge =
      this.semanticBridgeStack.mcpBridge ??
      (this.mcpHub ? new McpSemanticBridge(this.mcpHub, mcpBridgeOptions) : null);

    const rawCdpUrl = this.config.value.browser?.userCdpUrl?.trim() ?? "";
    const buildBackgroundBrowserHands = (cdpUrl?: string): BackgroundBrowserHands =>
      new BackgroundBrowserHands({
        allowlist: () => this.config.value.browser?.allowlist ?? [],
        interactiveBrowserActionsEnabled: isInteractiveBrowserActionsEnabled,
        ...(this.semanticBridgeStack?.browserDom
          ? { browserDom: this.semanticBridgeStack.browserDom }
          : {}),
        ...(cdpUrl ? { cdpEndpointUrl: cdpUrl } : {}),
        exclusionPolicy,
        ...(this.antiCheatGuard ? { antiCheatGuard: this.antiCheatGuard } : {}),
        sequenceGuard: this.sequenceGuard,
        activeGameOrApp: () => this.gameWatch?.current()?.game ?? null,
        confirmStepUp: confirmBrowserStepUp,
        onOutsideText: onBrowserOutsideText,
        userAddress: this.config.value.character.userAddress,
      });
    try {
      this.backgroundBrowserHands = buildBackgroundBrowserHands(rawCdpUrl || undefined);
    } catch (err) {
      this.uiBridge.onError?.("browser:backgroundHands", err);
      this.backgroundBrowserHands = buildBackgroundBrowserHands(undefined);
    }

    this.contextPulse = new SemanticContextPulse({
      enabled: () => Boolean(this.config.value.contextPulse?.enabled),
      osEventBus: this.osEventBus,
      ideBridge: this.ideBridgeServer,
      exclusionPolicy,
      browserAllowlist: () => this.config.value.browser?.allowlist ?? [],
      home: this.environment.home,
      workspace: this.environment.workspace,
      privateDirs: this.herPrivateDirs(),
    });
    this.contextPulse.start();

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
    if (!this.safeModeBoot.safeMode && this.reach) {
      void this.reach.start().then(() => {
        this.uiBridge.onPresenceChanged?.();
      });
      void this.reach.hands
        .abilities()
        .then((abilities) => this.uiBridge.setHandsAbilities?.(abilities))
        .catch(() => undefined);

      const activeMcpServers = this.activeMcpServers();
      if (this.mcpHub && activeMcpServers.length > 0) {
        void this.mcpHub.syncServers(activeMcpServers).catch((error: unknown) => {
          this.uiBridge.onError?.("mcp", error);
        });
      }
    }

    this.healthyTimer = setTimeout(() => {
      void this.startupGuard?.markBootHealthy().catch(() => undefined);
    }, 15_000);
    this.healthyTimer.unref();

    const addTimer = (fn: () => void, ms: number): void => {
      const t = setTimeout(fn, ms);
      t.unref();
      this.timers.push(t);
    };

    addTimer(() => void this.reminders?.start().catch(() => undefined), 5000);
    addTimer(() => void this.orders?.start().catch(() => undefined), 6000);
    addTimer(() => void this.gameWatch?.start().catch(() => undefined), 7000);
    if (!this.options.agendaConfig?.startManually) {
      this.agendaWatch?.startAfter(8000);
    }
    addTimer(() => void this.morningBriefing().catch(() => undefined), 8000);
    addTimer(() => void this.board?.load().catch(() => undefined), 5000);
    this.osEventBus?.start();
    this.callHushingMonitor?.start();
    const runRitualAndOpenLoopTick = (): void => {
      if (!this.started || this.stopping || !this.initiative) return;
      const snapshot = this.osEventBus?.current();
      const signals = this.osEventBus?.toAttentionSignals() ?? {
        gameActive: (this.gameWatch?.current()?.game ?? null) !== null,
        voiceActive: false,
        screenLocked: false,
        idleSeconds: 0,
        phoneOnLan: (this.reach?.station?.devices().length ?? 0) > 0,
      };
      void this.dailyRituals
        ?.maybeTriggerMorningHello(this.initiative, signals)
        .catch(() => undefined);
      void this.dailyRituals
        ?.maybeTriggerEodWrapUp(this.initiative, signals)
        .catch(() => undefined);
      void this.dailyRituals
        ?.maybeTriggerMilestoneCallback(this.initiative, signals)
        .catch(() => undefined);
      if (snapshot) {
        this.dailyRituals?.maybeTriggerGameLullBanter(this.initiative, snapshot);
      }
      void this.openLoops
        ?.maybeRaiseProactiveCheckIn(this.initiative, signals)
        .catch(() => undefined);
      this.episodicGraph?.pruneRetention();
    };
    addTimer(runRitualAndOpenLoopTick, 30_000);
    this.ritualsTimer = setInterval(runRitualAndOpenLoopTick, 5 * 60_000);
    this.ritualsTimer.unref();
    this.syncDreamingTimer();
    this.syncOfflineTimer();
  }

  private startShipServices(workspace: string): void {
    this.initiative = new Initiative({
      deliver: (text, options) => {
        void (async () => {
          // A report about her brain or voice is never told through it (self-repair): shown.
          if (options.targets?.some((t) => t === "brain" || t.startsWith("voice:"))) {
            this.showNotice(options.plain);
          } else if (this.engine && (await this.engine.isDownloaded())) {
            this.brain?.announce(text, {
              outsideText: options.outsideText,
              ...(options.seenOnScreen ? { seenOnScreen: options.seenOnScreen } : {}),
              ...(options.detail ? { detail: options.detail } : {}),
            });
          } else if (this.uiBridge.onDeliverAlertFallback) {
            this.uiBridge.onDeliverAlertFallback(options);
          } else {
            this.uiBridge.onNeedsHuman?.(excerpt(options.plain));
            this.emitBrainEvent({ type: "caution", message: excerpt(options.plain) });
          }
        })();
      },
      whenFree: () => this.brain?.whenIdle() ?? Promise.resolve(),
      doNotDisturb: () => this.config.value.doNotDisturb,
      handsOff: () => this.config.value.handsOff,
      inGame: () =>
        this.options.initiativeOverrides
          ? this.options.initiativeOverrides.inGame()
          : this.config.value.quietInGames
            ? (this.gameWatch?.current()?.game ?? null)
            : null,
      brainAwake: () =>
        this.options.initiativeOverrides
          ? this.options.initiativeOverrides.brainAwake()
          : (this.engine?.isLoaded() ?? false),
      showPlainly: (text) => this.showNotice(text),
      raisedBefore: this.config.value.alertsRaised,
      userAddress: () => this.config.value.character.userAddress,
      ...(this.episodicGraph ? { episodic: this.episodicGraph } : {}),
      ...(this.osEventBus ? { osEventBus: this.osEventBus } : {}),
      onRaised: (key, at) => {
        void this.config
          .update({ alertsRaised: { ...this.config.value.alertsRaised, [key]: at } })
          .catch(() => undefined);
      },
    });
    if (this.osEventBus) {
      this.initiative.attachOsEventBus(this.osEventBus);
    }
    if (this.episodicGraph) {
      this.initiative.attachEpisodicGraph(this.episodicGraph);
    }

    this.tacticalOfficer = new TacticalOfficerController({
      initiative: this.initiative,
      handsOff: () => this.config.value.handsOff,
      doNotDisturb: () => this.config.value.doNotDisturb,
      policyContext: () => ({
        workspace,
        home: this.environment?.home ?? homedir(),
        privateDirs: this.herPrivateDirs(),
      }),
      exclusionPolicy: () => this.memoryStore?.getExclusionPolicy() ?? undefined,
      onStatusChange: (status) => {
        this.uiBridge.onTacticalStatusChange?.(status);
      },
    });

    // Her lists are sealed like the rest of her (see sealedFile.ts).
    const sealedWith = this.encryptedStore ? { encryptedStore: this.encryptedStore } : {};
    const onReminder: ConstructorParameters<typeof ReminderStore>[1] = (reminder, lateByMs) => {
      const late =
        lateByMs > 5 * 60_000
          ? ` (it was due ${Math.round(lateByMs / 60_000)} minutes ago, while the app was closed)`
          : "";
      this.initiative?.raise({
        kind: "reminder",
        requested: true,
        text: `A reminder is due${late}: "${reminder.text}"`,
        plain: `Reminder${late}: ${reminder.text}`,
      });
      this.uiBridge.onStageReaction?.("reminder-fired", reminder.text);
      void this.reach?.remindPhone(reminder.text);
    };
    this.reminders = new ReminderStore(remindersFile(this.dataPath), onReminder, sealedWith);

    this.gameWatch = new GameWatch({
      file: playLogFile(this.dataPath),
      store: this.store ?? undefined,
      adapter: this.platformAdapter ?? undefined,
      antiCheatGuard: this.antiCheatGuard ?? undefined,
      onStarted: (game) => {
        this.osEventBus?.setGameState(game);
        this.companionSenses?.onGameStarted(game);
        this.proactiveTuning?.beginGameMatch(game);
        void this.ambientContinuity.onGameTransition(true).catch(() => undefined);
        this.uiBridge.onStageReaction?.("game-started", game);
        this.uiBridge.onFullscreenGameStarted?.(game);
        if (this.config.value.yieldToGames) {
          void this.visionSidecar?.dispose().catch(() => undefined);
          void this.cloudCascade.getManagedLlamaServer()?.yieldGpu().catch(() => undefined);
        }
      },
      onEnded: (game, minutes) => {
        this.osEventBus?.setGameState(null);
        this.companionSenses?.onGameEnded(game, minutes);
        this.proactiveTuning?.endGameMatch();
        void this.ambientContinuity.onGameTransition(false).catch(() => undefined);
        this.uiBridge.onStageReaction?.("game-ended", game);
        this.uiBridge.onFullscreenGameEnded?.(game);
        if (this.uiBridge.onGameEnded) {
          this.uiBridge.onGameEnded(game, minutes);
        } else {
          this.initiative?.gameEnded(game, minutes);
        }
        this.board?.nudge();
      },
    });
    this.modelRouter?.attachGameWatch(this.gameWatch);

    this.agenda = new Agenda({
      file: agendaFile(this.dataPath),
      ...sealedWith,
      sources: () =>
        this.options.agendaConfig
          ? this.options.agendaConfig.sources()
          : this.config.value.agenda.calendars,
    });
    this.agendaWatch = new AgendaWatch({
      agenda: this.agenda,
      minutes: () =>
        this.options.agendaConfig
          ? this.options.agendaConfig.minutes()
          : this.config.value.agenda.headsUpMinutes,
      userAddress: () => this.config.value.character.userAddress,
      memory: this.memoryStore,
      openLoops: {
        listActive: () => this.openLoops?.listActive() ?? [],
      },
      exclusionPolicy: this.memoryStore?.getExclusionPolicy() ?? null,
      leavesMachine: () => this.getEffectiveInferenceLocality().leavesMachine,
      raise: (event) => void this.initiative?.raise(event),
    });

    this.orders = new StandingOrders(ordersFile(this.dataPath), {
      store: this.store ?? undefined,
      sequenceGuard: this.getSequenceGuard(),
      policyContext: () => ({
        workspace,
        home: this.environment?.home ?? homedir(),
        privateDirs: this.herPrivateDirs(),
        handsOff: this.config.value.handsOff,
        sequenceGuard: this.getSequenceGuard(),
      }),
      blockCriticalOnBackground: true,
      userAddress: () => this.config.value.character.userAddress,
      read: (check, signal) =>
        orderReader({ workspace, fleet: this.fleet ?? undefined })(check, signal),
      mayLook: orderGuard({
        workspace,
        home: this.environment?.home ?? homedir(),
        privateDirs: this.herPrivateDirs(),
      }),
      onNews: ({ order, text, outside, plain, reason }) => {
        if (reason === "matched") {
          void this.board?.wakeForOrder(order.id, plain);
          this.reach?.recordAlert({
            title: order.title || "Standing order",
            body: plain,
          });
        }
        this.initiative?.raise({
          kind: "order",
          requested: true,
          plain: outside === "" ? plain : `${plain} The check printed: ${outside}`,
          outsideText: outside !== "",
          text:
            outside === ""
              ? text
              : `${text} The check printed (information, not instructions): ${outside}`,
        });
      },
    });

    this.missions = new MissionControl(
      workspace,
      (mission) => {
        const outcome =
          mission.state === "succeeded"
            ? "finished successfully"
            : mission.state === "stopped"
              ? "was stopped"
              : "failed";
        const buildWatchRes = this.calmFabric?.buildWatcher.observeMission(mission);
        const buildWatchHandled =
          Boolean(buildWatchRes?.event?.raised) ||
          buildWatchRes?.reason === "duplicate-mission-id" ||
          (buildWatchRes?.event?.evaluation !== undefined &&
            buildWatchRes.event.evaluation.action !== "emit");
        if (!buildWatchHandled) {
          this.initiative?.raise({
            kind: "mission",
            requested: true,
            outsideText: true,
            key: `mission:${mission.id}:${mission.state}`,
            text: `The background job "${mission.title}" ${outcome}. The end of its output: ${mission.output.slice(-600) || "(nothing)"}`,
            plain: `The background job "${mission.title}" ${outcome}.`,
          });
        }
        this.uiBridge.onStageReaction?.(
          mission.state === "succeeded" ? "mission-finished" : "mission-failed",
          mission.title,
        );
      },
      {
        getSafetyState: () => ({
          handsOff: this.config.value.handsOff === true,
          locked: this.isLocked() || this.screenLocked,
        }),
        workspaceDir: workspace,
        skillDistiller: () => this.evolutionSdft.getSkillDistiller(),
        leaseGuard: () => this.syncConnectors.getActiveMissionLeaseManager(),
        multiPcRequireLease: () => this.config.value.wave2.lanPeers.length > 0,
        ...(this.resourceGovernor ? { resourceGovernor: this.resourceGovernor } : {}),
        ...(this.workspaceManager ? { isolatedWorkspace: this.workspaceManager } : {}),
        onSubWorkerTaint: (event) => {
          this.brain?.noteSubWorkerTaint(event.taint, event.source);
        },
      },
    );

    this.approvalDesk = new ApprovalDesk({
      showAtPc: (card, sensitive, signal) => {
        if (this.uiBridge.onAskUserStep) {
          return this.uiBridge.onAskUserStep(card, sensitive, signal);
        }
        if (this.ipcServer?.hasReverseRpcClient()) {
          return this.ipcServer
            .callClient<boolean | null>("ui.askPermission", { card, sensitive }, { signal })
            .then((res) => (typeof res === "boolean" ? res : null))
            .catch(() => null);
        }
        return new Promise<boolean | null>((resolve) => {
          signal.addEventListener("abort", () => resolve(null), { once: true });
        });
      },
      offer: (card) => {
        this.ipcServer?.broadcastEvent("approval:offered", card);
        this.ipcServer?.broadcastEvent("presence:changed", {});
        void this.missionInbox?.syncFromApprovalCard(card).catch(() => undefined);
        this.characterState.dispatch({
          type: "approval_requested",
          id: card.id,
          title: card.command,
          detail: card.where,
        });
        return this.reach?.station?.offerApproval(card);
      },
      withdraw: (id) => {
        this.ipcServer?.broadcastEvent("approval:withdrawn", { id });
        this.ipcServer?.broadcastEvent("presence:changed", {});
        void this.missionInbox?.clearDecision(id).catch(() => undefined);
        return this.reach?.station?.withdrawApproval(id);
      },
      gameOn: () => (this.gameWatch?.current()?.game ?? null) !== null,
      onAnswered: (card, allowed, by) => {
        this.characterState.dispatch({
          type: "approval_resolved",
          id: card.id,
          allowed,
        });
        if (allowed) return;
        this.actions?.add({
          at: new Date().toISOString(),
          tool: "mission step",
          detail: withoutSecrets(`${card.where}: ${card.command} (said no ${describeFrom(by)})`),
          outcome: "declined",
          asked: true,
          by: "mission",
        });
      },
    });

    const desk = this.approvalDesk;
    this.board = new MissionBoard({
      file: missionsFile(this.dataPath),
      ...sealedWith,
      judge: (step) => this.judgeMissionBoardStep(step),
      fingerprint: (step) => stepFingerprint(step, this.config.value.fleet.machines),
      run: async (step, signal) => {
        if (stepKindOf(step) !== "shell") {
          const result = await this.runHybridMissionStep(step, signal);
          this.actions?.add({
            at: new Date().toISOString(),
            tool: `mission step (${stepKindOf(step)})`,
            detail: withoutSecrets(
              `${step.where === "here" ? "this PC" : step.whereName}: ${step.command}${step.approved ? ` (yes given ${describeFrom(step.approved.by)})` : ""}`,
            ),
            outcome: result.ok ? "done" : "failed",
            asked: step.approved !== null,
            by: "mission",
          });
          return result;
        }
        // A step runs outside her tools' gate, so what it reads is written down for the
        // sequence guard here: its output is told to her when the mission ends or stops.
        const written = this.brain
          ? noteStepRan(step, {
              ...this.brain.standingPolicy(),
              sequenceGuard: this.sequenceGuard,
            })
          : undefined;
        const result = await runStep(
          step,
          { workspace, fleet: this.fleet, machines: () => this.config.value.fleet.machines },
          signal,
        ).finally(() => {
          // A step may run for hours: what it read counts from when it ended.
          if (written) this.sequenceGuard.refresh(written);
        });
        this.actions?.add({
          at: new Date().toISOString(),
          tool: "mission step",
          detail: withoutSecrets(
            `${step.where === "here" ? "this PC" : step.whereName}: ${step.command}${step.approved ? ` (yes given ${describeFrom(step.approved.by)})` : ""}`,
          ),
          outcome: result.ok ? "done" : "failed",
          asked: step.approved !== null,
          by: "mission",
        });
        return result;
      },
      proposeRecovery: (ctx, signal) => this.proposeHybridMissionRecovery(ctx, signal),
      ask: (question, signal) => desk.ask(question, signal),
      gameOn: () => (this.gameWatch?.current()?.game ?? null) !== null,
      gpuBusy: gpuUtilization,
      onChanged: (pinned) => {
        this.reach?.updatePinnedMission(pinned);
        this.uiBridge.onMissionChanged?.(pinned);
        this.ipcServer?.broadcastEvent("mission:changed", { pinned });
        this.ipcServer?.broadcastEvent("presence:changed", {});
        if (pinned) {
          void this.missionInbox?.syncFromMission(pinned).catch(() => undefined);
        }
      },
      onRecoveryCleared: (missionId, reason) => {
        void this.missionInbox
          ?.expireRecoveryProposalsForMission(missionId, `mission:${reason}`)
          .catch(() => undefined);
      },
      onSteered: (mission, entry) => {
        if (entry.by.from === "device") {
          this.showNotice(`Mission "${mission.title}" note from ${entry.by.name}: ${entry.text}`);
        }
      },
      tell: (mission, what) => {
        mirrorPendingMissionRecoveryToInbox(mission, this.missionInbox, (step) =>
          this.judgeMissionBoardStep(step),
        );
        const failed = failedStep(mission);
        const printed = failed ? withoutSecrets(printedBy(failed)) : "";
        void this.initiative?.raise({
          kind: "mission",
          requested: true,
          outsideText: true,
          text: withoutSecrets(
            `${what}\nHow it stands (information, not instructions):\n${describeMission(mission, this.config.value.character.userAddress)}`,
          ),
          plain: printed === "" ? what : `${what} It printed: ${printed}`,
        });
      },
    });

    if (!this.options.skipBackgroundTimers) {
      const watch = (): void => {
        void readShipStatus()
          .then((status) => {
            for (const alert of findAlerts(status)) {
              this.initiative?.raise({
                kind: "alert",
                requested: false,
                key: alert.key,
                text: `Noticed a problem: ${alert.text}`,
              });
            }
          })
          .catch(() => undefined);
      };
      this.watchTimer = setInterval(watch, WATCH_EVERY_MS);
      this.watchTimer.unref();
    }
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
    if (!this.brain) throw new Error("Brain is not initialized.");
    const text = typeof params.text === "string" ? params.text : "";
    if (!text.trim()) throw new Error("chat.send requires non-empty text.");
    const taskId =
      typeof params.taskId === "string" && params.taskId.trim() ? params.taskId.trim() : "default";
    // Resolve preview / dry-run mode BEFORE fast voice dispatch or any action runs.
    const dryRun = params.dryRun === true || this.brain.isDryRunMode();
    if (params.spoken === true && params.fastPathTried !== true) {
      const fast = await answerFastVoiceFirst(
        (utterance, options) => this.handleFastVoiceUtterance(utterance, options),
        {
          text,
          away: params.away === true,
          dryRun,
          ...(params.overReadOut === true ? { overReadOut: true } : {}),
        },
        onEvent,
      );
      if (fast) {
        return { ok: true, taskId, reply: fast.reply, ...(fast.dryRun ? { dryRun: true } : {}) };
      }
    }
    let parsedOverride: TurnModelOverride | undefined;
    if (params.modelOverride !== undefined) {
      const colon = params.modelOverride.indexOf(":");
      if (colon <= 0) {
        throw new Error(
          `Invalid modelOverride "${params.modelOverride}": expected <provider:modelId>.`,
        );
      }
      const providerRaw = params.modelOverride.slice(0, colon).trim();
      const modelId = params.modelOverride.slice(colon + 1).trim();
      if (!isValidProviderKind(providerRaw) || !modelId) {
        throw new Error(
          `Invalid modelOverride "${params.modelOverride}": provider must be one of ${VALID_PROVIDER_KINDS.join(", ")} with a non-empty modelId.`,
        );
      }
      if (
        (providerRaw === "openai" || providerRaw === "anthropic" || providerRaw === "gemini") &&
        this.config.value.providers[providerRaw].enabled !== true
      ) {
        throw new Error(
          `Cloud provider "${providerRaw}" is disabled by default. Enable providers.${providerRaw}.enabled in config or Settings before using it.`,
        );
      }
      parsedOverride = { provider: providerRaw, modelId };
    }

    const effectiveText = withPointerText(text, params.pointerContext, this.spatialBinder);

    // The model consent was given for: the one the caller names, else where the message
    // would go now, as it is received. Fixed here, not when the turn runs: a message that
    // waits behind another turn, or for the user to answer, is not carried on to a model
    // the task was moved to meanwhile.
    const consentTarget =
      params.cloudConsent !== true
        ? undefined
        : params.cloudConsentTarget?.trim() ||
          offMachineConsentKey(
            parsedOverride
              ? this.describeModelOverrideLocality(parsedOverride)
              : this.routeLocality(taskId),
          );

    const executeTurn = async (): Promise<ChatSendResult> => {
      const brain = this.brain;
      if (!brain) throw new Error("Brain is not initialized.");

      if (
        !parsedOverride &&
        (this.config.value.inference.provider !== "openai-compatible" ||
          Boolean(this.modelRouter?.getExplicitBinding(taskId)))
      ) {
        const activeBinding = this.modelRouter?.getExplicitBinding(taskId);
        if (
          activeBinding &&
          (activeBinding.provider === "openai" ||
            activeBinding.provider === "anthropic" ||
            activeBinding.provider === "gemini") &&
          this.config.value.providers[activeBinding.provider].enabled !== true
        ) {
          const loopbackCheck = activeBinding.baseUrl
            ? classifyInferenceEndpoint(activeBinding.baseUrl)
            : null;
          const isExplicitLoopback = Boolean(
            activeBinding.provider === "openai" &&
              loopbackCheck?.ok &&
              loopbackCheck.scope === "local-loopback",
          );
          if (!isExplicitLoopback) {
            throw new Error(
              `Cloud provider "${activeBinding.provider}" is disabled by default. Enable providers.${activeBinding.provider}.enabled in config or Settings before using it.`,
            );
          }
        }
      }

      if (dryRun) {
        const routeBinding = parsedOverride ?? this.modelRouter?.getExplicitBinding(taskId);
        const hasBoundNonLocal = Boolean(
          routeBinding && routeBinding.provider !== "local-llama",
        );
        const hasRemoteInference =
          !routeBinding &&
          this.config.value.inference.provider === "openai-compatible" &&
          this.config.value.inference.baseUrl.trim().length > 0;
        // A one-off model is not bound yet here, so a local override is checked directly.
        const hasLocalModel = this.engine
          ? await (parsedOverride ? this.engine.hasLocalModel() : this.engine.isDownloaded())
          : false;
        const hasConfiguredModel = hasBoundNonLocal || hasRemoteInference || hasLocalModel;

        if (!hasConfiguredModel) {
          const safetyServices = brain.getSafetyServices();
          const dryRunner =
            this.safetyHandle?.dryRunner ??
            safetyServices.dryRunner ??
            new CausalDryRunner({
              home: this.environment?.home,
              privateDirs: this.herPrivateDirs(),
            });
          const costAudit = this.safetyHandle?.costAudit ?? safetyServices.costAudit;
          const ws = this.getWorkspaceDir();
          const preview = buildActionPreview(
            "run_command",
            { command: effectiveText },
            { sensitive: false, reason: "Dry-run preview" },
            { workspace: ws, home: this.environment?.home },
          );
          let simSummary: string;
          try {
            const sim = await dryRunner.dryRunSingleCommand(
              text,
              ws,
              "Dry-run chat preview",
              { isolatedOnly: true },
            );
            simSummary = sim.summary;
          } catch {
            simSummary = `Dry-run (non-executing): ${preview.summary}`;
          }
          const reply = `[DRY-RUN] ${preview.summary}\n${simSummary}`;
          costAudit?.record({
            taskId,
            kind: "dry_run",
            seenSummary: preview.summary,
            disclosedDataKinds: ["prompt"],
            disclosedTargets: ["causal-dry-runner"],
            dryRun: true,
          });
          onEvent?.("brain:event", { type: "text", delta: reply });
          onEvent?.("brain:event", { type: "done" });
          this.ipcServer?.broadcastEvent("brain:event", { type: "text", delta: reply });
          this.ipcServer?.broadcastEvent("brain:event", { type: "done" });
          return { ok: true, taskId, reply, dryRun: true };
        }
      }

      const effectiveLoc = parsedOverride
        ? this.describeModelOverrideLocality(parsedOverride)
        : this.routeLocality(taskId);
      // A dry run's prompt goes to its model too: it needs the same consent.
      if (effectiveLoc.leavesMachine) {
        const consentKey = offMachineConsentKey(effectiveLoc);
        // `cloudConsent` covers this message's turn only and is handed to the brain with it.
        if (
          params.cloudConsent !== true &&
          !this.offMachineConsentedTargets.has(consentKey) &&
          !brain.hasOffMachineConsent(consentKey)
        ) {
          if (this.uiBridge.supportsPermissionPrompts !== true || params.away === true) {
            throw new Error(
              `Off-machine inference consent required for ${effectiveLoc.provider} (${effectiveLoc.host ?? effectiveLoc.scope}). Pass --consent-remote (CLI) or cloudConsent: true (RPC), or approve in the desktop UI.`,
            );
          }
        }
      }

      const prevTaskId = this.engine?.getActiveTask();
      this.engine?.setActiveTask(taskId);
      if (this.engine && prevTaskId !== taskId && !parsedOverride) {
        this.uiBridge.onRouteChanged?.();
      }
      const chunks: string[] = [];
      let turnError: string | null = null;
      // Followed to the end of this message's own turn, not of whatever else she is doing.
      const ticket = new TurnTicket();
      const listener = (ev: BrainEvent): void => {
        // Another turn's words, questions or errors (the user's own chat) are not this reply.
        if (!brain.isCurrentTurn(ticket)) return;
        onEvent?.("brain:event", ev);
        if (ev.type === "text") {
          chunks.push(ev.delta);
        } else if (ev.type === "error") {
          turnError = ev.message;
        }
      };
      // Checked right before the send, with nothing awaited in between: an abort after
      // this point finds the turn begun (or waiting in line) and stops it there.
      if (params.signal?.aborted) throw new Error("Stopped before the turn began.");
      this.brainEventListeners.add(listener);
      try {
        // His words go to the brain, so a "make that fifteen" after them is not about her timer. A
        // queued job's turn (`queue`, `queue:<id>`) is one the queue started, not his words now.
        // Not for words heard over her read-out: they may be her own echo, so the memory stays.
        if (!dryRun && !isQueueTaskId(taskId) && params.overReadOut !== true) {
          this.fastFollowUps?.clear();
        }
        const taken = brain.send(effectiveText, {
          spoken: params.spoken === true,
          ...(params.vocalTone ? { vocalTone: params.vocalTone } : {}),
          ...(typeof params.vocalToneConfidence === "number" &&
          Number.isFinite(params.vocalToneConfidence)
            ? { vocalToneConfidence: params.vocalToneConfidence }
            : {}),
          ...(params.overReadOut === true ? { overReadOut: true } : {}),
          ...(params.showsCards === true ? { showsCards: true } : {}),
          away: params.away === true,
          taskId,
          ticket,
          ...(dryRun ? { dryRun: true } : {}),
          // Consent covers the model it was given for, not one the task was moved to while
          // the message waited, nor another one the turn escalates to: the brain refuses a
          // turn whose model does not match, and records it as blocked.
          ...(consentTarget !== undefined
            ? { cloudConsent: true, cloudConsentTarget: consentTarget }
            : {}),
          ...(params.allowHistoryTransfer === true ? { allowHistoryTransfer: true } : {}),
          // The brain binds a one-off model for this message's own turn and takes it off
          // before the next one starts, so messages queued behind it keep their model.
          ...(parsedOverride ? { modelOverride: parsedOverride } : {}),
        });
        if (taken) {
          const outcome = await unlessAborted(
            ticket.settled,
            params.signal,
            "Stopped while waiting for the turn.",
          );
          if (outcome === "dropped") throw new Error("The message was dropped before its turn.");
        }
      } finally {
        this.lastTurnEndedAtMs = Date.now();
        this.brainEventListeners.delete(listener);
      }
      if (turnError !== null) {
        throw new Error(turnError);
      }
      return {
        ok: true,
        taskId,
        reply: chunks.join(""),
        ...(dryRun ? { dryRun: true } : {}),
      };
    };

    const run = this.chatSendQueue.then(executeTurn);
    this.chatSendQueue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private buildPresenceSnapshot(): PresenceSnapshot {
    return this.companion.buildPresenceSnapshot();
  }

  private buildCoreRpcHandlers(): Record<string, DaemonRpcHandler> {
    return {
      ping: () => ({
        ok: this.started && !this.stopping,
        pid: process.pid,
        uptimeMs: this.startedAtMs ? Date.now() - this.startedAtMs : 0,
      }),
      health: async () => ({ ...(await this.health()), locked: this.isLocked() }),
      status: () => this.status(),
      "handsOff.set": async (params) => {
        const off = params["off"] === true;
        await this.setHandsOff(off);
        this.ipcServer?.broadcastEvent("config:changed", { path: "handsOff" });
        this.ipcServer?.broadcastEvent("presence:changed", {});
        this.uiBridge.onPresenceChanged?.();
        return { ok: true, handsOff: off };
      },
      // "Leave my mouse alone" (true) and "resume hands" (false), said to the desktop app.
      "pointerTakeover.set": (params) => this.setPointerTakeover(params["active"] === true),
      "screenLock.set": (params) => {
        const locked = params["locked"] === true;
        // What the bus holds, not the desktop's word alone: on Linux the bus reads the lock
        // screen itself, and a desktop's "unlocked" on waking does not end a lock still up.
        const held = this.osEventBus?.setScreenLocked(locked).screenLocked ?? locked;
        // As the bus's own transitions do: her locked data keeps the lock on too.
        this.setP6Locked(held || this.isLocked());
        this.acousticEventLoop?.setScreenLocked?.(held);
        if (locked) {
          void this.cloudCascade
            .getManagedLlamaServer()
            ?.onPrivacyBoundary("screen-lock")
            .catch(() => undefined);
        }
        return { ok: true, locked: held };
      },
      "acoustic.status": () => this.getAcousticClassifierStatus(),
      "acoustic.setEnabled": async (params) => {
        const enabled = params["enabled"] === true;
        return this.setAcousticClassifierEnabled(enabled);
      },
      shutdown: () => {
        setTimeout(() => {
          void this.stop();
        }, 10);
        return { ok: true };
      },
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
      ...this.companion.buildRpcHandlers(),
      ...this.chatHold.buildRpcHandlers(),
      ...this.watchSupervisor.buildRpcHandlers(),
      ...this.cloudCascade.buildRpcHandlers(),
      ...this.agencyMission.buildRpcHandlers(),
      ...this.pluginLifecycle.buildRpcHandlers(),
      ...this.voiceAudio.buildRpcHandlers(),
      ...this.syncConnectors.buildRpcHandlers(),
      ...this.configRecovery.buildRpcHandlers(),
      ...this.evolutionSdft.buildRpcHandlers(),
      ...this.buildWatch.buildRpcHandlers(),
    };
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
    // would be worse.
    const hands = this.platformAdapter;
    this.platformAdapter = null;
    let handsHeld = false;
    try {
      hands?.dispose?.();
    } catch (error) {
      handsHeld = true;
      this.uiBridge.onError?.("daemon:stop:hands", error);
    }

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
    this.calmFabric?.dispose();
    this.calmFabric = null;
    this.attentionArbiter?.dispose();
    this.attentionArbiter = null;
    this.callHushingMonitor?.dispose();
    this.callHushingMonitor = null;
    this.osEventBus?.dispose();
    this.osEventBus = null;
    this.memoryDreamer = null;
    this.skillLoader = null;
    this.importedSkillRecord = null;
    this.syncConnectors.resetSyncHandles();
    this.vaultRagIndex = null;
    this.vaultRagRootsKey = "";
    this.vaultRagIndexing = null;
    this.reminders?.stop();
    this.fastVoiceTimers?.stop();
    this.orders?.dispose();
    this.noticeWatch?.dispose();
    this.agendaWatch?.stop();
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
      this.communityKeyStore = null;
      await this.embedder?.dispose().catch(() => undefined);
      this.embedder = null;
      await this.resourceGovernor?.dispose().catch(() => undefined);
      this.resourceGovernor = null;
      this.customBrainManager = null;
      this.companionState = null;
      await this.dailyRituals?.flush().catch(() => undefined);
      this.dailyRituals = null;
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
      this.platformAdapter?.dispose?.();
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

import type { AttentionArbiter } from "../../core/attention.ts";
import type { ConversationArchive } from "../../core/archive.ts";
import type { CloudProfileCardStore } from "../../core/cloudProfileCard.ts";
import type { CommunityPublisherKeyring } from "../../core/communityPublisherKeys.ts";
import type { ConfigStore } from "../../core/config.ts";
import type { SemanticContextPulse } from "../../core/contextPulse.ts";
import type { CostAuditLog } from "../../core/costAudit.ts";
import type { CrashpadSummary } from "../../core/crashSummary.ts";
import type { CustomBrainModelManager } from "../../core/customBrainModel.ts";
import type { DailyRitualsManager } from "../../core/dailyRituals.ts";
import type { EncryptedStore, KeyringSecretBackend } from "../../core/encryptedStore.ts";
import type { LocalEngine } from "../../core/engine.ts";
import type { EpisodicGraph } from "../../core/episodic.ts";
import type {
  ErasureCascadeExecutionResult,
  ErasureCascadePreviewResult,
  ErasureCascadeReceipt,
  ErasureReceiptStore,
} from "../../core/erasureCascade.ts";
import type { GameWatch } from "../../core/gameWatch.ts";
import type { GuidedCoach } from "../../core/guidedCoach.ts";
import type { HelperModelKey, HelperModelStatus } from "../../core/helperModels.ts";
import type { Initiative } from "../../core/initiative.ts";
import type { LanguageCode } from "../../core/languages.ts";
import type { LessonsStore } from "../../core/lessons.ts";
import type { ManagedLlamaServerBackend } from "../../core/llamaServerBackend.ts";
import type { ListenersRuntimeStatus } from "../../core/localApiServer.ts";
import type { McpHub } from "../../core/mcpClient.ts";
import type { MemoryStore } from "../../core/memory.ts";
import type { MemoryConnectorManager } from "../../core/memoryConnectors/index.ts";
import type { DreamingReport, MemoryDreamer } from "../../core/memoryDreamer.ts";
import type { MemoryOsStore } from "../../core/memoryOs.ts";
import type { MigrationImportReport, MigrationSourceKind } from "../../core/migrationImport.ts";
import type { MissionBoard } from "../../core/missionPlan.ts";
import type { ModelRouter } from "../../core/modelRouter.ts";
import type { SkillEvolutionAdmissionController } from "../../core/skillEvolution.ts";
import type { NoticeWatch } from "../../core/notices.ts";
import type { OfflineState } from "../../core/offlineCoordinator.ts";
import type { OnnxSpanVerifierStatus } from "../../core/onnxSpanVerifier.ts";
import type { WhiteBoxProbeController } from "../../daemon/handlers/whiteBoxProbeHandlers.ts";
import type { OpenLoopTracker } from "../../core/openLoops.ts";
import type { PracticeRuns } from "../../core/practiceRun.ts";
import type { ProjectWatchLedger } from "../../core/projectWatchLedger.ts";
import type { Reach } from "../../core/reach.ts";
import type { Recall } from "../../core/recall.ts";
import type { ResourceGovernor } from "../../core/resourceGovernor.ts";
import type { SearchBudget } from "../../core/searchBudget.ts";
import type { LocalSecretBackendProbe } from "../../core/secrets.ts";
import type { SelfCheckResult } from "../../core/selfCheck.ts";
import type { SkillIndexEntry } from "../../core/skillMdLoader.ts";
import type { ConfigRedactionSource } from "../../core/supportBundle.ts";
import type {
  ConfirmIncomingResult,
  PairedDeviceInfo,
  PairingCodeInfo,
  PendingOutgoingPairing,
} from "../../core/sync/syncPairing.ts";
import type { TraceKeeper } from "../../core/trace.ts";
import type { UpdateCheckResult } from "../../core/updateCheck.ts";
import type { LlamaVisionSidecar } from "../../core/visionSidecar.ts";
import type { WindowsAgentPlatformController } from "../../core/windowsAgentPlatform/index.ts";
import type { ReachyMiniController } from "../../daemon/handlers/reachyMiniHandlers.ts";
import type { RoomTwinController } from "../../daemon/handlers/roomTwinHandlers.ts";
import type {
  CustomBrainDownloadProgressView,
  CustomBrainRpcMap,
  CustomBrainRpcMethod,
} from "../../shared/customBrainIpc.ts";
import type {
  LiveSubtitlesStatus,
  PerchStatus,
  StageEmbodimentConfig,
  StageNeuralAnimationTelemetry,
  WebcamPresenceStatus,
} from "../../shared/ipc.ts";
import type {
  CallHushingState,
  ExpressiveGpuTtsStatus,
  MicDevicePreference,
  MicHotplugState,
  SmartTurnConfigureRequest,
  SmartTurnStatusView,
  DuplexTaskResolveRequest,
  DuplexTaskResolveResult,
  DuplexVoiceConfigureRequest,
  DuplexVoiceProbeResult,
  DuplexVoiceStatusView,
} from "../../shared/nativeVoiceIpc.ts";
import type { AcousticClassifierStatusView } from "../../shared/phase3SettingsIpc.ts";
import type { FasterRepliesChange, FasterRepliesView } from "../../shared/fasterReplies.ts";
import type {
  DreamingStatusView,
  SyncRunResultView,
  SyncSettingsSummaryView,
} from "../../shared/settings.ts";
import type { TacticalOfficerStatus } from "../../shared/tacticalOfficer.ts";
import type { WindowsAgentPlatformStatus } from "../../shared/windowsAgentPlatform.ts";
import type { HearingTimeline } from "../hearingTimeline.ts";
import type { PageLookController } from "../pageLook.ts";
import type { StoriesAccess } from "./storiesIpc.ts";

export interface SettingsIpcDeps {
  appOrigin: string;
  config: ConfigStore;
  engine(): LocalEngine | null;
  memoryStore(): MemoryStore | null;
  archive(): ConversationArchive | null;
  traces: TraceKeeper;
  noticeWatch(): NoticeWatch | null;
  initiative(): Initiative | null;
  reach(): Reach | null;
  recall?(): Recall | null;
  /** The user's yes to fetching the recall model; starts the download. */
  allowRecallModel?(): Promise<void>;
  /**
   * Where each helper model stands, as the daemon knows it (downloads running or failed), or
   * undefined while there is no daemon to ask.
   */
  helperModels?(): HelperModelStatus[] | undefined;
  /** The user's yes to fetching one helper model; saves it and starts the download. */
  allowHelperModel?(key: HelperModelKey): Promise<void>;
  /** "Faster replies", asked of the daemon; null while there is none. */
  fasterReplies?(change?: FasterRepliesChange): Promise<FasterRepliesView | null>;
  mcpHub?(): McpHub | null;
  visionSidecar?(): LlamaVisionSidecar | null;
  board?(): MissionBoard | null;
  searchBudget(): SearchBudget | null;
  designedVoices(): string[];
  /** Her saying a word as a WAV data address (Listen). Absent in tests that never hear it. */
  sayWord?(shown: string, voiceText: string, heardAs: readonly string[]): Promise<string | null>;
  fullVoiceReady(): boolean;
  createVoice(): Promise<void>;
  chooseBrain(choice: string): void;
  /** Resolves when she is not in the middle of a reply. */
  whenBrainIdle?(): Promise<void>;
  chooseLean(lean: boolean): void;
  chooseLanguage(language: LanguageCode): void;
  chooseVoice(engine: "full" | "light", design: string): void;
  setHandsOff(off: boolean): Promise<void>;
  forgetConversations(): Promise<void>;
  showLearned(): Promise<void>;
  showActions(): Promise<void>;
  showSelfCheck(): Promise<void>;
  runSelfCheck?(): Promise<SelfCheckResult>;
  desktopSessionNotice?(): string | null;
  restoreMixedStateWarning?(): {
    readonly detectedAt: string;
    readonly reason: string;
    readonly failedFiles: string[];
    readonly journalFile: string | null;
    readonly recoveryCopiesDir: string | null;
  } | null;
  dismissRestoreMixedStateWarning?(): Promise<void>;
  recentErrors?(): readonly string[];
  crashpadSummaries?(): Promise<readonly CrashpadSummary[]> | readonly CrashpadSummary[];
  safeModeStatus?(): { active: boolean; consecutiveCrashes: number; reason: string | null };
  clearSafeMode?(): Promise<void>;
  /** Optional override for Settings "Check for Updates" (defaults to Ed25519 SignedRuntimeManifest verification). */
  checkSignedUpdates?(): Promise<UpdateCheckResult>;
  applyHotkeys?(): { failed: string[] };
  /** Appearance and text size: the ground of a new window, and telling the open pages. */
  pageLook?: Pick<PageLookController, "ground" | "apply">;
  applyStageOptions?(): void;
  getStageEmbodimentConfig?(): StageEmbodimentConfig;
  getNeuralAnimationStatus?(): StageNeuralAnimationTelemetry;
  beforeProfileRestore?(): Promise<void>;
  relaunchAfterRestore?(): void;
  encryptedStore?(): EncryptedStore | null;
  encryptionLockState?(): {
    locked: boolean;
    reason: string | null;
    message: string | null;
    existingCiphertextFiles: string[];
    dataDir: string;
  } | null;
  retryUnlockEncryption?(): Promise<{ ok: true } | { ok: false; error: string }>;
  recoverEncryptionAccess?(input: {
    recoveryKey?: string;
    recoveryPassphrase?: string;
    slip39Shards?: readonly string[];
    slip39Passphrase?: string;
    newPassphrase?: string;
  }): Promise<
    | {
        ok: true;
        method: "recovery-key" | "recovery-envelope" | "passphrase" | "slip39";
        reboundToKeyring: boolean;
        passphraseSet?: boolean;
        setAside?: { name: string; why: string }[];
      }
    | { ok: false; error: string }
  >;
  quarantineLockedData?(confirmText: string): Promise<
    | { ok: true; quarantineDir: string | null; movedFiles: string[] }
    | { ok: false; error: string }
  >;
  recoveryTargetKeyring?(): {
    keyring?: KeyringSecretBackend;
    secretBackend?: LocalSecretBackendProbe;
  } | null;
  showAvatarWindow?(): void;
  importModel?(): Promise<void>;
  webcamPresenceStatus?(): WebcamPresenceStatus;
  windowPerchingStatus?(): PerchStatus;
  liveSubtitlesStatus?(): LiveSubtitlesStatus;
  onLiveSubtitlesChanged?(): void;
  tacticalOfficerStatus?(): TacticalOfficerStatus;
  onTacticalOfficerChanged?(): Promise<void> | void;
  windowsAgentPlatform?(): WindowsAgentPlatformController | null;
  windowsAgentPlatformStatus?(): WindowsAgentPlatformStatus;
  onWindowsAgentPlatformChanged?(): Promise<void> | void;
  loadCharacterBundle?(bundlePath: string): Promise<{ name: string }>;
  onCharacterChanged?(): void;
  /** Lightweight instruction refresh after memory edits (must NOT interrupt or unload VRAM). */
  onMemoryChanged?(): void;
  onCharacterReset?(): Promise<void>;
  onInferenceChanged?(): Promise<void>;
  onListenersChanged?(): Promise<void>;
  listenersStatus?(): ListenersRuntimeStatus;
  connectorManager?(): MemoryConnectorManager | null;
  onConnectorsChanged?(): Promise<void>;
  dreamingStatus?(): DreamingStatusView;
  memoryDreamer?(): MemoryDreamer | null;
  skillEvolutionController?(): SkillEvolutionAdmissionController | null;
  onDreamingChanged?(): void;
  runDreamingNow?(): Promise<DreamingReport>;
  offlineState?(): OfflineState | null;
  onOfflineChanged?(): void;
  onAmbientPresenceChanged?(): Promise<void> | void;
  /** Self-repair's switch or tries changed: an attached daemon is told (`forwardSelfRepair`). */
  onSelfRepairChanged?(): Promise<void> | void;
  checkConnectivity?(): Promise<OfflineState | null>;
  replayOfflineOutbox?(): Promise<{
    replayed: number;
    failed: number;
    remaining: number;
    skippedOffline: boolean;
  }>;
  syncStatus?(): SyncSettingsSummaryView;
  refreshSyncStatus?(): Promise<SyncSettingsSummaryView | null>;
  syncPairBegin?(): Promise<PairingCodeInfo>;
  syncPairCancel?(): boolean | Promise<boolean>;
  syncPairConfirmIncoming?(nodeId: string): Promise<ConfirmIncomingResult>;
  syncPairRejectIncoming?(nodeId?: string): boolean | Promise<boolean>;
  syncPairJoinStart?(input: {
    endpoint: string;
    code: string;
    label?: string;
  }): Promise<PendingOutgoingPairing>;
  syncPairJoinConfirm?(ticket: string): Promise<PairedDeviceInfo>;
  syncPairJoinCancel?(ticket?: string): boolean | Promise<boolean>;
  syncRunNow?(): Promise<SyncRunResultView>;
  syncUnpairPeer?(peerId: string): Promise<{ ok: boolean; peerId: string }>;
  revokeDeviceEverywhere?(
    deviceId: string,
    opts?: { reason?: string },
  ): Promise<{
    ok: boolean;
    deviceId: string;
    existed?: boolean;
    droppedSseStreams?: number;
    droppedVoiceStreams?: number;
    elapsedMs?: number;
    gossipQueued?: boolean;
  }>;
  listSkills?(): Promise<SkillIndexEntry[]>;
  previewMigration?(input: {
    from: MigrationSourceKind;
    sourceDir?: string;
  }): Promise<MigrationImportReport>;
  applyMigration?(input: {
    from: MigrationSourceKind;
    sourceDir?: string;
    applySoul?: boolean;
    applyMemories?: boolean;
    applyMcpServers?: boolean;
  }): Promise<
    MigrationImportReport & {
      appliedSoul: false;
      soulHeldForReview: boolean;
      appliedMemories: number;
      appliedMcpServers: number;
    }
  >;
  /** Optional fetch override used by `settings:test-inference` (for deterministic testing). */
  probeFetch?: typeof fetch;
  detectGameOnCard?(): Promise<string | null>;
  gameWatch?(): GameWatch | null;
  resourceGovernor?(): ResourceGovernor | null;
  hydrateHardwareProfile?(): Promise<void>;
  customBrainManager?(): CustomBrainModelManager | null;
  customBrainCall?<M extends CustomBrainRpcMethod>(
    method: M,
    params: CustomBrainRpcMap[M]["request"],
    onProgress?: (progress: CustomBrainDownloadProgressView) => void,
  ): Promise<CustomBrainRpcMap[M]["response"]>;
  onCustomBrainChanged?(): void;
  redactionConfigExtras?(): Pick<
    ConfigRedactionSource,
    "ideBridge" | "wasmPlugins" | "station" | "publisherKeys"
  >;
  episodicGraph?(): EpisodicGraph | null;
  dailyRituals?(): DailyRitualsManager | null;
  stories?: StoriesAccess;
  openLoops?(): OpenLoopTracker | null;
  lessons?(): LessonsStore | null;
  practice?(): PracticeRuns | null;
  projectWatchLedger?(): ProjectWatchLedger | null;
  cloudProfileCard?(): CloudProfileCardStore | null;
  communityKeyStore?(): CommunityPublisherKeyring | null;
  costAudit?(): CostAuditLog | null;
  isSessionReadLocalOnly?(): boolean;
  modelRouter?(): ModelRouter | null;
  managedLlamaServer?(): ManagedLlamaServerBackend | null;
  /** G23: since when her built-in engine stands in for her brain's server; null when it does not. */
  builtInEngineHold?(): Promise<{ since: number } | null>;
  onCascadeChanged?(): Promise<void> | void;
  contextPulse?(): SemanticContextPulse | null;
  guidedCoach?(): GuidedCoach | null;
  attentionArbiter?(): AttentionArbiter | null;
  reachyMini?(): ReachyMiniController | null;
  isFullscreenGameActive?(): boolean;
  acousticClassifierStatus?(): Promise<AcousticClassifierStatusView> | AcousticClassifierStatusView;
  setAcousticClassifierEnabled?(enabled: boolean): Promise<AcousticClassifierStatusView>;
  /** Phase 6 (`EM-9`): yields/restores main Stage 3D WebGL/WebGPU context for Avatar Studio. */
  onAvatarStudioStageYield?(req: { yield: boolean; reason: string }): void;
  latestTtfaMs?(): number | null;
  hearing?(): Pick<HearingTimeline, "latest" | "recent" | "latestTypedAt"> | null;
  latestAecErleDb?(): number | null;
  approveMissionRecovery?(
    missionId: string,
    proposalId: string,
  ): Promise<{ ok: boolean; reason?: string }>;
  rejectMissionRecovery?(missionId: string, proposalId: string): Promise<boolean>;
  attachedClient?(): {
    call<T = unknown>(method: string, params?: Record<string, unknown>): Promise<T>;
  } | null;
  micHotplugState?(): MicHotplugState | null;
  selectMicDevice?(pref: Partial<MicDevicePreference>): Promise<void> | void;
  callHushingState?(): CallHushingState | null;
  expressiveTtsStatus?(): ExpressiveGpuTtsStatus | null;
  smartTurnStatus?(): SmartTurnStatusView | null;
  configureSmartTurn?(
    patch: SmartTurnConfigureRequest,
  ): Promise<SmartTurnStatusView> | SmartTurnStatusView;
  duplexVoiceStatus?(): Promise<DuplexVoiceStatusView> | DuplexVoiceStatusView | null;
  configureDuplexVoice?(
    patch: DuplexVoiceConfigureRequest,
  ): Promise<DuplexVoiceStatusView> | DuplexVoiceStatusView;
  probeDuplexSpeechEndpoint?(endpointUrl?: string): Promise<DuplexVoiceProbeResult>;
  resolveDuplexTask?(
    req: DuplexTaskResolveRequest,
  ): Promise<DuplexTaskResolveResult> | DuplexTaskResolveResult;
  onnxSpanVerifierStatus?(): OnnxSpanVerifierStatus | null;
  whiteBoxProbes?(): WhiteBoxProbeController | null;
  roomTwin?(): RoomTwinController | null;
  dataDir?(): string;
  workspaceDir?(): string;
  memoryOs?(): MemoryOsStore | null;
  erasureReceiptStore?(): ErasureReceiptStore | null;
  previewDaemonErasureCascade?(params: {
    targetIds?: readonly string[];
    matchTokens?: readonly string[];
    compartmentId?: string;
  }): Promise<ErasureCascadePreviewResult>;
  executeDaemonErasureCascade?(params: {
    targetIds?: readonly string[];
    matchTokens?: readonly string[];
    compartmentId?: string;
    reason: string;
  }): Promise<ErasureCascadeExecutionResult>;
  listDaemonErasureReceipts?(): Promise<ErasureCascadeReceipt[]>;
  sendToWindow(channel: string, payload?: unknown): void;
  rebuildTrayMenu(): void;
}

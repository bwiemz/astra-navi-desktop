import { contextBridge, ipcRenderer } from "electron";
import type { MemoryKind } from "../core/memory.ts";
import type { DreamingReport } from "../core/memoryDreamer.ts";
import type { MigrationImportReport, MigrationSourceKind } from "../core/migrationImport.ts";
import type { OpenAiProbeResult } from "../core/openaiBackend.ts";
import type { QrMatrix } from "../core/qrCode.ts";
import type { SkillIndexEntry } from "../core/skillMdLoader.ts";
import type { ShownTrace } from "../core/trace.ts";
import type { Lesson } from "../core/lessonTypes.ts";
import type { LessonDraft } from "../core/lessons.ts";
import type { VocabularyCandidate } from "../core/vocabularyGuards.ts";
import type { DoctorReport } from "../core/doctorFix.ts";
import type {
  PluginConnectionRef,
  PluginConnectionSaveInput,
  PluginConnectionsReply,
} from "../shared/pluginConnections.ts";
import type {
  BootstrapStatusView,
  CommunityAnpackInstallView,
  ConnectorIngestResult,
  ConnectorScopePrompt,
  ConnectorStatusView,
  DailyRitualsSettingsPatch,
  DailyRitualsStatusView,
  DiskSpaceCheckView,
  DreamingJournalEntryView,
  EncryptionRecoveryStatusView,
  HardwareRecommendationView,
  ListenerTargetId,
  MachineFound,
  McpServerAddRequest,
  MemoryManagerSnapshot,
  ModelDownloadStatusView,
  OfflineSettingsView,
  PolicyAuditSummaryView,
  ProfileBackupActionResult,
  ProfileRestoreActionResult,
  RemoteBackupView,
  SettingsBridge,
  SettingsPatch,
  SettingsView,
  StoryView,
  SupportBundleResultView,
} from "../shared/settings.ts";
import type {
  CustomBrainBindEndpointRequest,
  CustomBrainBindEndpointResponse,
  CustomBrainBindLocalRequest,
  CustomBrainBindLocalResponse,
  CustomBrainDownloadProgressView,
  CustomBrainImportHfRequest,
  CustomBrainImportHfResponse,
  CustomBrainInspectHfRequest,
  CustomBrainInspectHfResponse,
  CustomBrainIpcEnvelope,
  CustomBrainListResponse,
  CustomBrainRemoveRequest,
  CustomBrainRemoveResponse,
  CustomBrainSetActiveRequest,
  CustomBrainSetActiveResponse,
  HardwareRecommendProfileRequest,
  HardwareRecommendProfileResponse,
} from "../shared/customBrainIpc.ts";
import type { UpdateCheckResult } from "../shared/distribution.ts";
import type {
  McpDirectoryApproveAndInstallRequest,
  McpDirectoryApproveAndInstallResponse,
  McpDirectoryInspectSchemaDiffRequest,
  McpDirectoryInspectSchemaDiffResponse,
  McpDirectoryListPresetsRequest,
  McpDirectoryListPresetsResponse,
  McpDirectoryPreviewPresetRequest,
  McpDirectoryPreviewPresetResponse,
  McpDirectoryResolvePinRequest,
  McpDirectoryResolvePinResponse,
} from "../shared/mcpDirectoryIpc.ts";
import type {
  AddCommunityPublisherKeyRequest,
  CommunityKeyringSummaryView,
  CommunityPublisherKeyView,
  DevUnsignedWasmPinView,
  PinDevUnsignedWasmRequest,
  RemoveCommunityPublisherKeyRequest,
  RevokeCommunityPublisherKeyRequest,
  UnpinDevUnsignedWasmRequest,
} from "../shared/wasmCommunityIpc.ts";
import type {
  CallHushingState,
  ExpressiveGpuTtsStatus,
  LiveRoomCalibrationView,
  MicDevicePreference,
  MicHotplugState,
  PipeWireAecStatusView,
  PipeWireAecToggleRequest,
  SmartTurnConfigureRequest,
  SmartTurnStatusView,
  DuplexTaskResolveRequest,
  DuplexTaskResolveResult,
  DuplexVoiceConfigureRequest,
  DuplexVoiceProbeResult,
  DuplexVoiceStatusView,
  VoiceStudioPackBuildRequest,
  VoiceStudioPackResultView,
} from "../shared/nativeVoiceIpc.ts";
import type {
  TruthfulnessConfigureRequest,
  TruthfulnessStatusView,
} from "../shared/v73TruthfulnessIpc.ts";
import type {
  WhiteBoxProbeEscalationMode,
  WhiteBoxProbeSettingsStatusView,
} from "../shared/v90WhiteBoxProbesIpc.ts";
import type { ProactivityV7Bridge } from "../shared/v74ProactivityIpc.ts";
import type { FlourishingBridge } from "../shared/v83FlourishingIpc.ts";
import type {
  PrivateMeshDiscoveryResult,
  PrivateMeshEndpointInput,
  PrivateMeshPairingCreateRequest,
  PrivateMeshPairingCreateResult,
  PrivateMeshRevokeEverywhereResult,
  PrivateMeshValidationResult,
} from "../shared/tailscaleMesh.ts";
import type {
  LiveSubtitlesStatus,
  OdrManifestPreviewResult,
  OdrRegistrationActionResult,
  PerchStatus,
  ProjectWatchGameSummaryView,
  ProjectWatchListSnapshotView,
  ProjectWatchRetireAlertRequest,
  ProjectWatchSelectRequest,
  ProjectWatchUpdateMemoryRequest,
  StageNeuralAnimationTelemetry,
  SyncPendingOutgoingView,
  SyncRunResultView,
  SyncSettingsSummaryView,
  TacticalGsiConfigResult,
  TacticalOfficerStatus,
  WindowsAgentPlatformStatus,
  WebcamPresenceStatus,
} from "../shared/ipc.ts";
import type {
  AcousticClassifierStatusView,
  BrowserAgencyConfigView,
  BrowserAgencySavePatch,
  CascadeConfigureInput,
  CascadeStatusView,
  CloudCostAuditSummaryView,
  CloudProfileCardBridgeReply,
  CloudProfileCardSetInput,
  ContextPulseBridgeSnapshot,
  GuidedCoachStatusView,
  ManagedLlamaConfigureInput,
  ManagedLlamaStatusBridgeView,
  PassiveEpisodeTimelineItem,
  TurnXrayDiagnosticsSnapshot,
} from "../shared/phase3SettingsIpc.ts";
import type {
  VmcAvatarFrame,
  VmcBridgeConfigPatch,
  VmcBridgeSendResult,
  VmcBridgeStatusView,
} from "../shared/vmcBridgeIpc.ts";
import type {
  AvatarStudioAutoMapResult,
  AvatarStudioExportRequest,
  AvatarStudioExportResultView,
  AvatarStudioInspectRequest,
  AvatarStudioStageYieldRequest,
  AvatarStudioStageYieldState,
} from "../shared/avatarStudioIpc.ts";
import type {
  AnlifeBundleBridge,
  ExclusionsBridge,
  BetaDiagnosticsBridge,
  ErasureCascadeBridge,
  MemoryOsBridge,
} from "../shared/v6MountedIpc.ts";
import type { OnboardingShippingBridge } from "../shared/v61OnboardingShippingIpc.ts";
import type { ComputeAudioBridge, ExecutionEngineBridge } from "../shared/v62ComputeAudioIpc.ts";
import type { ContinuityReachyBridge } from "../shared/v63ContinuityReachyIpc.ts";
import type { VrmXrContinuityBridge } from "../shared/v74VrmXrIpc.ts";
import type { RealtimeReflexBridge } from "../shared/v75RealtimeReflexIpc.ts";
import type { SovereignRecoveryBridge } from "../shared/v80SovereignRecoveryIpc.ts";
import type {
  Dreaming3CompartmentsBridge,
  PluginsFormalVerificationBridge,
  SmartHomeMatterBridge,
} from "../shared/v62SmartHomeDreamingIpc.ts";
import type { HouseholdRoomsBridge } from "../shared/v63HouseholdRoomsIpc.ts";
import type { MemoryV7Bridge } from "../shared/v71MemoryIpc.ts";

const bridge: SettingsBridge = {
  load: () => ipcRenderer.invoke("settings:load") as Promise<SettingsView>,
  save: (patch: SettingsPatch) =>
    ipcRenderer.invoke("settings:save", patch) as Promise<SettingsView>,
  open: (page) => ipcRenderer.send("settings:open", page),
  forgetConversations: () =>
    ipcRenderer.invoke("settings:forget-conversations") as Promise<SettingsView>,
  traces: () => ipcRenderer.invoke("settings:traces") as Promise<ShownTrace[]>,
  pairDevice: () =>
    ipcRenderer.invoke("settings:pair-device") as Promise<{
      code: string;
      expiresAt: number;
      pairingUri: string;
      qrMatrix: QrMatrix;
    }>,
  pinMission: (id: string | null) =>
    ipcRenderer.invoke("settings:pin-mission", id) as Promise<SettingsView>,
  forgetDevice: (id: string) =>
    ipcRenderer.invoke("settings:forget-device", id) as Promise<SettingsView>,
  endDeviceTalk: (id: string) =>
    ipcRenderer.invoke("settings:end-device-talk", id) as Promise<SettingsView>,
  setStationAccount: (username: string, password: string) =>
    ipcRenderer.invoke("settings:set-station-account", { username, password }) as Promise<
      { ok: true; view: SettingsView } | { ok: false; why: string }
    >,
  dismissReset: () => ipcRenderer.invoke("settings:dismiss-reset") as Promise<SettingsView>,
  addCalendar: (calendar) =>
    ipcRenderer.invoke("agenda:add-calendar", calendar) as Promise<
      { ok: true; view: SettingsView } | { ok: false; why: string }
    >,
  removeCalendar: (name: string) =>
    ipcRenderer.invoke("agenda:remove-calendar", name) as Promise<SettingsView>,
  findMachine: (machine) => ipcRenderer.invoke("fleet:find", machine) as Promise<MachineFound>,
  addMachine: (ticket: string) => ipcRenderer.invoke("fleet:add", ticket) as Promise<SettingsView>,
  letInMachine: (id: string) =>
    ipcRenderer.invoke("fleet:let-in", id) as Promise<{ ok: boolean; why: string }>,
  copyMachineKey: (id: string) => ipcRenderer.invoke("fleet:copy-key", id) as Promise<void>,
  testMachine: (id: string) =>
    ipcRenderer.invoke("fleet:test", id) as Promise<{ ok: boolean; why: string }>,
  setMachineLook: (id: string, on: boolean) =>
    ipcRenderer.invoke("fleet:set-look", id, on) as Promise<SettingsView>,
  listMachineBackups: (id: string) =>
    ipcRenderer.invoke("fleet:backups", id) as Promise<RemoteBackupView[]>,
  restoreMachineBackup: (machineId: string, backupId: string) =>
    ipcRenderer.invoke("fleet:restore", machineId, backupId) as Promise<{
      restored: boolean;
      keptNew: string | null;
    }>,
  removeMachine: (id: string) => ipcRenderer.invoke("fleet:remove", id) as Promise<SettingsView>,
  addMcpServer: (server: McpServerAddRequest) =>
    ipcRenderer.invoke("mcp:add-server", server) as Promise<
      { ok: true; view: SettingsView; warning?: string } | { ok: false; why: string }
    >,
  removeMcpServer: (id: string) =>
    ipcRenderer.invoke("mcp:remove-server", id) as Promise<SettingsView>,
  toggleMcpServer: (id: string, enabled: boolean) =>
    ipcRenderer.invoke("mcp:toggle-server", id, enabled) as Promise<{
      ok: boolean;
      view: SettingsView;
      error?: string;
      note?: string;
    }>,
  setMcpReadOnlyAuto: (id: string, on: boolean) =>
    ipcRenderer.invoke("mcp:set-read-only-auto", id, on) as Promise<SettingsView>,
  setMcpAlwaysOffer: (id: string, on: boolean) =>
    ipcRenderer.invoke("mcp:set-always-offer", id, on) as Promise<SettingsView>,
  reconnectMcpServer: (id: string) =>
    ipcRenderer.invoke("mcp:reconnect-server", id) as Promise<{
      ok: boolean;
      view: SettingsView;
      error?: string;
    }>,
  approveMcpDrift: (id: string, fingerprint: string) =>
    ipcRenderer.invoke("mcp:approve-drift", id, fingerprint) as Promise<{
      ok: boolean;
      view: SettingsView;
      error?: string;
    }>,
  pluginConnections: () => ipcRenderer.invoke("plugins:view") as Promise<PluginConnectionsReply>,
  savePluginConnection: (input: PluginConnectionSaveInput) =>
    ipcRenderer.invoke("plugins:save-connection", input) as Promise<PluginConnectionsReply>,
  removePluginConnection: (ref: PluginConnectionRef) =>
    ipcRenderer.invoke("plugins:remove-connection", ref) as Promise<PluginConnectionsReply>,
  testPluginConnection: (ref: PluginConnectionRef) =>
    ipcRenderer.invoke("plugins:test-connection", ref) as Promise<PluginConnectionsReply>,
  approvePlugin: (pluginId: string, fingerprint: string) =>
    ipcRenderer.invoke("plugins:approve", pluginId, fingerprint) as Promise<PluginConnectionsReply>,
  turnOffPlugin: (pluginId: string) =>
    ipcRenderer.invoke("plugins:turn-off", pluginId) as Promise<PluginConnectionsReply>,
  importPersonaCard: () =>
    ipcRenderer.invoke("settings:import-persona-card") as Promise<
      { ok: true; canceled: false; view: SettingsView; name: string } | { ok: false; canceled: boolean; error?: string }
    >,
  loadCharacterBundle: () =>
    ipcRenderer.invoke("settings:load-character-bundle") as Promise<
      { ok: true; canceled: false; view: SettingsView; name: string } | { ok: false; canceled: boolean; error?: string }
    >,
  resetCharacter: () => ipcRenderer.invoke("settings:reset-character") as Promise<SettingsView>,
  downloadVisionMmproj: () =>
    ipcRenderer.invoke("settings:download-mmproj") as Promise<
      { ok: true; view: SettingsView; path: string } | { ok: false; view: SettingsView; error: string }
    >,
  listMemories: () => ipcRenderer.invoke("settings:memory-list") as Promise<MemoryManagerSnapshot>,
  addMemory: (input: { kind: MemoryKind; text: string; pinned?: boolean }) =>
    ipcRenderer.invoke("settings:memory-add", input) as Promise<
      { ok: true; snapshot: MemoryManagerSnapshot; view: SettingsView } | { ok: false; error: string }
    >,
  updateMemory: (input: { id: string; text: string; kind?: MemoryKind; points?: string[] }) =>
    ipcRenderer.invoke("settings:memory-update", input) as Promise<
      { ok: true; snapshot: MemoryManagerSnapshot; view: SettingsView } | { ok: false; error: string }
    >,
  pinMemory: (id: string, pinned: boolean) =>
    ipcRenderer.invoke("settings:memory-pin", { id, pinned }) as Promise<
      { ok: true; snapshot: MemoryManagerSnapshot; view: SettingsView } | { ok: false; error: string }
    >,
  forgetMemory: (id: string) =>
    ipcRenderer.invoke("settings:memory-forget", id) as Promise<
      { ok: true; snapshot: MemoryManagerSnapshot; view: SettingsView } | { ok: false; error: string }
    >,
  resolveMemoryReview: (input: { id: string; choice: "keep" | "both" }) =>
    ipcRenderer.invoke("settings:memory-resolve-review", input) as Promise<
      | { ok: true; snapshot: MemoryManagerSnapshot; view: SettingsView }
      | { ok: false; error: string }
    >,
  restoreSetAsideMemory: (id: string) =>
    ipcRenderer.invoke("settings:memory-restore-set-aside", id) as Promise<
      | { ok: true; snapshot: MemoryManagerSnapshot; view: SettingsView }
      | { ok: false; error: string }
    >,
  testInferenceBackend: (input: { baseUrl: string; apiKey?: string }) =>
    ipcRenderer.invoke("settings:test-inference", input) as Promise<OpenAiProbeResult>,
  hardwareProfile: (force?: boolean) =>
    ipcRenderer.invoke("settings:hardware-profile", Boolean(force)) as Promise<HardwareRecommendationView>,
  previewVoice: (name: string) =>
    ipcRenderer.invoke("settings:preview-voice", name) as Promise<string | null>,
  addVocabulary: (candidate: VocabularyCandidate) =>
    ipcRenderer.invoke("settings:vocabulary-add", candidate) as Promise<SettingsView>,
  forgetVocabulary: (id: string) =>
    ipcRenderer.invoke("settings:vocabulary-forget", id) as Promise<SettingsView>,
  sayVocabulary: (id: string) =>
    ipcRenderer.invoke("settings:say-word", id) as Promise<string | null>,
  listLessons: () => ipcRenderer.invoke("settings:lessons-list") as Promise<Lesson[]>,
  reviewLesson: (draft: LessonDraft, id?: string) =>
    ipcRenderer.invoke("settings:lesson-review", draft, id) as Promise<LessonDraft>,
  saveLesson: (draft: LessonDraft, id?: string) =>
    ipcRenderer.invoke("settings:lesson-save", draft, id) as Promise<Lesson[]>,
  deleteLesson: (id: string) =>
    ipcRenderer.invoke("settings:lesson-delete", id) as Promise<Lesson[]>,
  resetLesson: (id: string) => ipcRenderer.invoke("settings:lesson-reset", id) as Promise<Lesson[]>,
  deleteAllLessons: () => ipcRenderer.invoke("settings:lessons-delete-all") as Promise<Lesson[]>,
  practiseLesson: (id: string) =>
    ipcRenderer.invoke("settings:lesson-practise", id) as ReturnType<
      SettingsBridge["practiseLesson"]
    >,
  pickLessonFolder: () =>
    ipcRenderer.invoke("settings:lesson-pick-folder") as Promise<string | null>,
  downloadBrain: (tier: string) =>
    ipcRenderer.invoke("settings:download-brain", tier) as Promise<SettingsView>,
  allowRecallModel: () =>
    ipcRenderer.invoke("settings:allow-recall-model") as Promise<SettingsView>,
  allowHelperModel: (key: string) =>
    ipcRenderer.invoke("settings:allow-helper-model", key) as Promise<SettingsView>,
  fasterReplies: (change) =>
    ipcRenderer.invoke("settings:faster-replies", change) as ReturnType<
      SettingsBridge["fasterReplies"]
    >,
  runBootstrap: (task) =>
    ipcRenderer.invoke("settings:run-bootstrap", task) as Promise<{
      ok: boolean;
      summary: string[];
      status: BootstrapStatusView;
    }>,
  runPolicyAudit: () =>
    ipcRenderer.invoke("settings:run-policy-audit") as Promise<PolicyAuditSummaryView>,
  exportSupportBundle: () =>
    ipcRenderer.invoke("settings:export-support-bundle") as Promise<SupportBundleResultView>,
  checkUpdates: () => ipcRenderer.invoke("settings:check-updates") as Promise<UpdateCheckResult>,
  clearSafeMode: () => ipcRenderer.invoke("settings:clear-safe-mode") as Promise<SettingsView>,
  dismissRestoreMixedStateWarning: () =>
    ipcRenderer.invoke("settings:dismiss-restore-mixed-state") as Promise<SettingsView>,
  exportProfileBackup: (input) =>
    ipcRenderer.invoke("settings:export-profile", input) as Promise<ProfileBackupActionResult>,
  importProfileBackup: (input) =>
    ipcRenderer.invoke("settings:import-profile", input) as Promise<ProfileRestoreActionResult>,
  getEncryptionStatus: () =>
    ipcRenderer.invoke("settings:encryption-status") as Promise<EncryptionRecoveryStatusView>,
  retryKeyringUnlock: () =>
    ipcRenderer.invoke("settings:retry-keyring-unlock") as Promise<
      | { ok: true; status: EncryptionRecoveryStatusView }
      | { ok: false; error: string; status: EncryptionRecoveryStatusView }
    >,
  recoverEncryption: (input) =>
    ipcRenderer.invoke("settings:recover-encryption", input) as Promise<
      | {
          ok: true;
          method: "recovery-key" | "recovery-envelope" | "passphrase" | "slip39";
          reboundToKeyring: boolean;
          passphraseSet?: boolean;
          status: EncryptionRecoveryStatusView;
        }
      | { ok: false; error: string }
    >,
  quarantineLockedData: (input) =>
    ipcRenderer.invoke("settings:quarantine-locked-data", input) as Promise<
      | { ok: true; quarantineDir: string | null; movedFiles: string[] }
      | { ok: false; error: string }
    >,
  revealRecoveryKey: () =>
    ipcRenderer.invoke("settings:reveal-recovery-key") as Promise<
      { ok: true; recoveryKey: string } | { ok: false; error: string }
    >,
  takePendingRecoveryKey: () =>
    ipcRenderer.invoke("settings:take-pending-recovery-key") as Promise<
      { ok: true; recoveryKey: string } | { ok: false; error: string }
    >,
  acknowledgeRecoveryKey: (input) =>
    ipcRenderer.invoke("settings:acknowledge-recovery-key", input) as Promise<
      { ok: true; status: EncryptionRecoveryStatusView } | { ok: false; error: string }
    >,
  setRecoveryPassphrase: (input) =>
    ipcRenderer.invoke("settings:set-recovery-passphrase", input) as Promise<
      | { ok: true; status: EncryptionRecoveryStatusView }
      | { ok: false; error: string }
    >,
  checkDiskSpace: (tier: string) =>
    ipcRenderer.invoke("settings:disk-space", tier) as Promise<DiskSpaceCheckView>,
  downloadStatus: () =>
    ipcRenderer.invoke("settings:download-status") as Promise<ModelDownloadStatusView>,
  pauseBrainDownload: () =>
    ipcRenderer.invoke("settings:download-pause") as Promise<ModelDownloadStatusView>,
  resumeBrainDownload: () =>
    ipcRenderer.invoke("settings:download-resume") as Promise<ModelDownloadStatusView>,
  previewAvatarWindow: () => ipcRenderer.send("settings:preview-avatar"),
  importAvatarModel: () => ipcRenderer.send("settings:import-model"),
  onDownloadProgress: (listener) => {
    ipcRenderer.on("settings:download-progress", (_event, status: ModelDownloadStatusView) =>
      listener(status),
    );
  },
  onWebcamStatus: (listener) => {
    ipcRenderer.on("settings:webcam-status", (_event, status: WebcamPresenceStatus) =>
      listener(status),
    );
  },
  onPerchStatus: (listener) => {
    ipcRenderer.on("settings:perch-status", (_event, status: PerchStatus) => listener(status));
  },
  onSubtitlesStatus: (listener) => {
    ipcRenderer.on("settings:subtitles-status", (_event, status: LiveSubtitlesStatus) =>
      listener(status),
    );
  },
  generateListenerToken: (listener: ListenerTargetId) =>
    ipcRenderer.invoke("settings:generate-listener-token", listener) as Promise<
      { ok: true; token: string; view: SettingsView } | { ok: false; error: string }
    >,
  clearListenerToken: (listener: ListenerTargetId) =>
    ipcRenderer.invoke("settings:clear-listener-token", listener) as Promise<SettingsView>,
  listConnectors: () =>
    ipcRenderer.invoke("settings:list-connectors") as Promise<ConnectorStatusView[]>,
  getConnectorScope: (kind: string) =>
    ipcRenderer.invoke("settings:get-connector-scope", kind) as Promise<ConnectorScopePrompt>,
  enableConnector: (input) =>
    ipcRenderer.invoke("settings:enable-connector", input) as Promise<
      { ok: true; connector: ConnectorStatusView; view: SettingsView } | { ok: false; error: string }
    >,
  disableConnector: (kind: string) =>
    ipcRenderer.invoke("settings:disable-connector", kind) as Promise<
      { ok: true; connector: ConnectorStatusView; view: SettingsView } | { ok: false; error: string }
    >,
  ingestConnector: (kind: string) =>
    ipcRenderer.invoke("settings:ingest-connector", kind) as Promise<
      { ok: true; result: ConnectorIngestResult } | { ok: false; error: string }
    >,
  clearScreenTimeline: () =>
    ipcRenderer.invoke("settings:clear-screen-timeline") as Promise<{ ok: true; view: SettingsView }>,
  runDreamingNow: () =>
    ipcRenderer.invoke("settings:run-dreaming") as Promise<
      { ok: true; report: DreamingReport; view: SettingsView } | { ok: false; error: string }
    >,
  listDreamingJournal: (options?: { limit?: number; kind?: string }) =>
    ipcRenderer.invoke("settings:dreaming-journal-list", options ?? {}) as Promise<
      DreamingJournalEntryView[]
    >,
  forgetDreamingJournalEntry: (entryId: string) =>
    ipcRenderer.invoke("settings:dreaming-journal-forget", { entryId }) as Promise<
      | { ok: true; entry: DreamingJournalEntryView; tombstoned: boolean; view: SettingsView }
      | { ok: false; error: string }
    >,
  restoreDreamingJournalEntry: (entryId: string) =>
    ipcRenderer.invoke("settings:dreaming-journal-restore", { entryId }) as Promise<
      { ok: true; entry: DreamingJournalEntryView; view: SettingsView } | { ok: false; error: string }
    >,
  listSkills: () => ipcRenderer.invoke("settings:list-skills") as Promise<SkillIndexEntry[]>,
  checkConnectivity: () =>
    ipcRenderer.invoke("settings:check-connectivity") as Promise<{
      state: OfflineSettingsView;
      view: SettingsView;
    }>,
  replayOfflineOutbox: () =>
    ipcRenderer.invoke("settings:replay-offline-outbox") as Promise<{
      replayed: number;
      failed: number;
      remaining: number;
      skippedOffline: boolean;
      view: SettingsView;
    }>,
  previewMigration: (input: { from: MigrationSourceKind; sourceDir?: string }) =>
    ipcRenderer.invoke("settings:preview-migration", input) as Promise<
      { ok: true; report: MigrationImportReport } | { ok: false; error: string }
    >,
  applyMigration: (input: {
    from: MigrationSourceKind;
    sourceDir?: string;
    applySoul?: boolean;
    applyMemories?: boolean;
    applyMcpServers?: boolean;
  }) =>
    ipcRenderer.invoke("settings:apply-migration", input) as Promise<
      | {
          ok: true;
          report: MigrationImportReport & {
            appliedSoul: false;
            soulHeldForReview: boolean;
            appliedMemories: number;
            appliedMcpServers: number;
          };
          view: SettingsView;
        }
      | { ok: false; error: string }
    >,
  syncStatus: () => ipcRenderer.invoke("settings:sync-status") as Promise<SyncSettingsSummaryView>,
  syncPairBegin: () =>
    ipcRenderer.invoke("settings:sync-pair-begin") as Promise<
      | {
          ok: true;
          info: {
            code: string;
            endpoint: string;
            nodeId: string;
            fingerprint: string;
            expiresAt: string;
          };
          view: SettingsView;
        }
      | { ok: false; error: string }
    >,
  syncPairCancel: () =>
    ipcRenderer.invoke("settings:sync-pair-cancel") as Promise<
      { ok: true; cancelled: boolean; view: SettingsView } | { ok: false; error: string }
    >,
  syncPairConfirmIncoming: (input) =>
    ipcRenderer.invoke("settings:sync-pair-confirm-incoming", input) as Promise<
      | {
          ok: true;
          status: "paired" | "awaiting_peer";
          peer?: { nodeId: string; label: string; endpoint: string; fingerprint: string };
          view: SettingsView;
        }
      | { ok: false; error: string }
    >,
  syncPairRejectIncoming: (input) =>
    ipcRenderer.invoke("settings:sync-pair-reject-incoming", input ?? {}) as Promise<
      { ok: true; rejected: boolean; view: SettingsView } | { ok: false; error: string }
    >,
  syncPairJoinStart: (input) =>
    ipcRenderer.invoke("settings:sync-pair-join-start", input) as Promise<
      { ok: true; pending: SyncPendingOutgoingView; view: SettingsView } | { ok: false; error: string }
    >,
  syncPairJoinConfirm: (input) =>
    ipcRenderer.invoke("settings:sync-pair-join-confirm", input) as Promise<
      | {
          ok: true;
          peer: { nodeId: string; label: string; endpoint: string; fingerprint: string };
          view: SettingsView;
        }
      | { ok: false; error: string }
    >,
  syncPairJoinCancel: (input) =>
    ipcRenderer.invoke("settings:sync-pair-join-cancel", input ?? {}) as Promise<
      { ok: true; cancelled: boolean; view: SettingsView } | { ok: false; error: string }
    >,
  syncRunNow: () =>
    ipcRenderer.invoke("settings:sync-run") as Promise<
      { ok: true; result: SyncRunResultView; view: SettingsView } | { ok: false; error: string }
    >,
  syncUnpairPeer: (peerId: string) =>
    ipcRenderer.invoke("settings:sync-unpair", { peerId }) as Promise<
      { ok: true; peerId: string; view: SettingsView } | { ok: false; error: string }
    >,
  onSyncStatus: (listener) => {
    ipcRenderer.on("settings:sync-status", (_event, status: SyncSettingsSummaryView) =>
      listener(status),
    );
  },
  onTacticalStatus: (listener) => {
    ipcRenderer.on("settings:tactical-status", (_event, status: TacticalOfficerStatus) =>
      listener(status),
    );
  },
  generateTacticalGsiToken: () =>
    ipcRenderer.invoke("tactical:generate-gsi-token") as Promise<
      { ok: true; token: string; view: SettingsView } | { ok: false; error: string }
    >,
  clearTacticalGsiToken: () =>
    ipcRenderer.invoke("tactical:clear-gsi-token") as Promise<SettingsView>,
  previewTacticalGsiConfig: (game) =>
    ipcRenderer.invoke("tactical:preview-gsi-config", { game }) as Promise<
      { ok: true; config: TacticalGsiConfigResult } | { ok: false; error: string }
    >,
  saveTacticalGsiConfig: (game) =>
    ipcRenderer.invoke("tactical:save-gsi-config", { game }) as Promise<
      { ok: true; path: string; canceled: false } | { ok: false; canceled: boolean; error?: string }
    >,
  onWindowsAgentStatus: (listener) => {
    ipcRenderer.on("settings:windows-agent-status", (_event, status: WindowsAgentPlatformStatus) =>
      listener(status),
    );
  },
  probeWindowsAgentPlatform: () =>
    ipcRenderer.invoke("windowsAgent:probe") as Promise<
      { ok: true; status: WindowsAgentPlatformStatus; view: SettingsView } | { ok: false; error: string }
    >,
  discoverWindowsAgentConnectors: () =>
    ipcRenderer.invoke("windowsAgent:discover-connectors") as Promise<
      { ok: true; status: WindowsAgentPlatformStatus; view: SettingsView } | { ok: false; error: string }
    >,
  setWindowsAgentConnectorApproval: (connectorId, approved) =>
    ipcRenderer.invoke("windowsAgent:set-connector-approval", { connectorId, approved }) as Promise<
      { ok: true; status: WindowsAgentPlatformStatus; view: SettingsView } | { ok: false; error: string }
    >,
  previewWindowsOdrManifest: () =>
    ipcRenderer.invoke("windowsAgent:preview-manifest") as Promise<
      { ok: true; preview: OdrManifestPreviewResult } | { ok: false; error: string }
    >,
  exportWindowsOdrManifest: () =>
    ipcRenderer.invoke("windowsAgent:export-manifest") as Promise<
      { ok: true; path: string; bytes: number; canceled: false } | { ok: false; canceled: boolean; error?: string }
    >,
  registerWindowsOdrOutbound: () =>
    ipcRenderer.invoke("windowsAgent:register-outbound") as Promise<
      { ok: true; result: OdrRegistrationActionResult; view: SettingsView } | { ok: false; error: string }
    >,
  unregisterWindowsOdrOutbound: () =>
    ipcRenderer.invoke("windowsAgent:unregister-outbound") as Promise<
      { ok: true; result: OdrRegistrationActionResult; view: SettingsView } | { ok: false; error: string }
    >,
  verifyWindowsOdrOutbound: () =>
    ipcRenderer.invoke("windowsAgent:verify-outbound") as Promise<
      { ok: true; result: OdrRegistrationActionResult; view: SettingsView } | { ok: false; error: string }
    >,
  listCustomBrainModels: () =>
    ipcRenderer.invoke("settings:custom-brain-list") as Promise<
      CustomBrainIpcEnvelope<CustomBrainListResponse, SettingsView>
    >,
  inspectHfCustomBrainModel: (input: CustomBrainInspectHfRequest) =>
    ipcRenderer.invoke("settings:custom-brain-inspect-hf", input) as Promise<
      CustomBrainIpcEnvelope<CustomBrainInspectHfResponse, SettingsView>
    >,
  importHfCustomBrainModel: (input: CustomBrainImportHfRequest) =>
    ipcRenderer.invoke("settings:custom-brain-import-hf", input) as Promise<
      CustomBrainIpcEnvelope<CustomBrainImportHfResponse, SettingsView>
    >,
  removeCustomBrainModel: (input: CustomBrainRemoveRequest) =>
    ipcRenderer.invoke("settings:custom-brain-remove", input) as Promise<
      CustomBrainIpcEnvelope<CustomBrainRemoveResponse, SettingsView>
    >,
  bindLocalCustomBrainModel: (input: CustomBrainBindLocalRequest) =>
    ipcRenderer.invoke("settings:custom-brain-bind-local", input) as Promise<
      CustomBrainIpcEnvelope<CustomBrainBindLocalResponse, SettingsView>
    >,
  bindEndpointCustomBrainModel: (input: CustomBrainBindEndpointRequest) =>
    ipcRenderer.invoke("settings:custom-brain-bind-endpoint", input) as Promise<
      CustomBrainIpcEnvelope<CustomBrainBindEndpointResponse, SettingsView>
    >,
  setActiveCustomBrainModel: (input: CustomBrainSetActiveRequest) =>
    ipcRenderer.invoke("settings:custom-brain-set-active", input) as Promise<
      CustomBrainIpcEnvelope<CustomBrainSetActiveResponse, SettingsView>
    >,
  vramBudgetProfile: (input?: HardwareRecommendProfileRequest) =>
    ipcRenderer.invoke("settings:vram-profile", input ?? {}) as Promise<
      CustomBrainIpcEnvelope<HardwareRecommendProfileResponse, SettingsView>
    >,
  onCustomBrainDownloadProgress: (listener) => {
    ipcRenderer.on(
      "settings:custom-brain-download-progress",
      (_event, progress: CustomBrainDownloadProgressView) => listener(progress),
    );
  },
  getDailyRituals: () =>
    ipcRenderer.invoke("settings:daily-rituals-status") as Promise<DailyRitualsStatusView>,
  configureDailyRituals: (patch: DailyRitualsSettingsPatch) =>
    ipcRenderer.invoke("settings:daily-rituals-configure", patch) as Promise<DailyRitualsStatusView>,
  deleteScrapbookEntry: (id: string) =>
    ipcRenderer.invoke("settings:scrapbook-delete", { id }) as Promise<{
      deleted: boolean;
      view: DailyRitualsStatusView;
    }>,
  clearScrapbook: () =>
    ipcRenderer.invoke("settings:scrapbook-clear") as Promise<DailyRitualsStatusView>,
  listStories: () =>
    ipcRenderer.invoke("settings:stories-list") as Promise<{
      stories: StoryView[];
      readable: boolean;
    }>,
  editStory: (id: string, his: { goal?: string; fix?: string }) =>
    ipcRenderer.invoke("settings:story-edit", id, his) as Promise<{ ok: boolean }>,
  setStoryCallbacks: (id: string, on: boolean) =>
    ipcRenderer.invoke("settings:story-callbacks", id, on) as Promise<{ ok: boolean }>,
  deleteStory: (id: string) =>
    ipcRenderer.invoke("settings:story-delete", id) as Promise<{ deleted: boolean }>,
  forgetEpisodicToday: (includeRituals?: boolean) =>
    ipcRenderer.invoke("settings:episodic-forget-today", {
      includeRituals: includeRituals === true,
    }) as Promise<{ deleted: number; sinceIso: string }>,
  forgetEpisodicLastHour: (includeRituals?: boolean) =>
    ipcRenderer.invoke("settings:episodic-forget-last-hour", {
      includeRituals: includeRituals === true,
    }) as Promise<{ deleted: number; sinceIso: string }>,
  installCommunityAnpack: (input?: { sourceDir?: string; sourceKind?: "community" | "catalog" }) =>
    ipcRenderer.invoke("settings:install-anpack", input ?? {}) as Promise<CommunityAnpackInstallView>,
  getDoctorStatus: () => ipcRenderer.invoke("settings:doctor-status") as Promise<DoctorReport>,
  getMicHotplugState: () =>
    ipcRenderer.invoke("voice:mic-hotplug-state") as Promise<MicHotplugState | null>,
  selectMicDevice: (pref: Partial<MicDevicePreference>) =>
    ipcRenderer.invoke("voice:mic-device-preference", pref) as Promise<{
      ok: boolean;
    }>,
  getCallHushingState: () =>
    ipcRenderer.invoke("voice:call-hushing-state") as Promise<CallHushingState | null>,
  getExpressiveTtsStatus: () =>
    ipcRenderer.invoke("voice:expressive-tts-status") as Promise<ExpressiveGpuTtsStatus | null>,
  getPipeWireAecStatus: () =>
    ipcRenderer.invoke("voice:pipewire-aec-status") as Promise<PipeWireAecStatusView>,
  togglePipeWireAec: (req: PipeWireAecToggleRequest) =>
    ipcRenderer.invoke("voice:pipewire-aec-toggle", req) as Promise<PipeWireAecStatusView>,
  runLiveRoomCalibration: () =>
    ipcRenderer.invoke("voice:live-room-calibration-run") as Promise<LiveRoomCalibrationView>,
  buildVoiceStudioPack: (req: VoiceStudioPackBuildRequest) =>
    ipcRenderer.invoke("voice:studio-pack-build", req) as Promise<VoiceStudioPackResultView>,
  validateVoiceStudioPack: (packDir: string) =>
    ipcRenderer.invoke("voice:studio-pack-validate", {
      packDir,
    }) as Promise<VoiceStudioPackResultView>,
  smartTurn: {
    getStatus: () =>
      ipcRenderer.invoke("voice:smart-turn-status") as Promise<SmartTurnStatusView>,
    configure: (patch: SmartTurnConfigureRequest) =>
      ipcRenderer.invoke("voice:smart-turn-configure", patch) as Promise<SmartTurnStatusView>,
  },
  duplexVoice: {
    getStatus: () =>
      ipcRenderer.invoke("voice:duplex-status") as Promise<DuplexVoiceStatusView>,
    configure: (patch: DuplexVoiceConfigureRequest) =>
      ipcRenderer.invoke("voice:duplex-configure", patch) as Promise<DuplexVoiceStatusView>,
    probeEndpoint: (endpointUrl?: string) =>
      ipcRenderer.invoke("voice:duplex-probe", {
        ...(endpointUrl !== undefined ? { endpointUrl } : {}),
      }) as Promise<DuplexVoiceProbeResult>,
    resolveTask: (req: DuplexTaskResolveRequest) =>
      ipcRenderer.invoke("voice:duplex-task-resolve", req) as Promise<DuplexTaskResolveResult>,
  },
  truthfulness: {
    getStatus: () =>
      ipcRenderer.invoke("truthfulness:status") as Promise<TruthfulnessStatusView>,
    configure: (patch: TruthfulnessConfigureRequest) =>
      ipcRenderer.invoke("truthfulness:configure", patch) as Promise<TruthfulnessStatusView>,
  },
  whiteBoxProbes: {
    getStatus: () =>
      ipcRenderer.invoke(
        "settings:whitebox-probes-status",
      ) as Promise<WhiteBoxProbeSettingsStatusView>,
    configure: (patch: { whiteBoxProbeEscalation?: WhiteBoxProbeEscalationMode }) =>
      ipcRenderer.invoke(
        "settings:whitebox-probes-configure",
        patch,
      ) as Promise<WhiteBoxProbeSettingsStatusView>,
  },
  tailscaleMesh: {
    discover: () =>
      ipcRenderer.invoke("tailscale-mesh:discover") as Promise<PrivateMeshDiscoveryResult>,
    validate: (input: PrivateMeshEndpointInput) =>
      ipcRenderer.invoke("tailscale-mesh:validate", input) as Promise<PrivateMeshValidationResult>,
    createPairing: (input: PrivateMeshPairingCreateRequest) =>
      ipcRenderer.invoke(
        "tailscale-mesh:create-pairing",
        input,
      ) as Promise<PrivateMeshPairingCreateResult>,
    revokeEverywhere: (deviceId: string, opts?: { reason?: string }) =>
      ipcRenderer.invoke("settings:device-revoke-everywhere", {
        deviceId,
        ...(opts?.reason ? { reason: opts.reason } : {}),
      }) as Promise<PrivateMeshRevokeEverywhereResult>,
  },
  communityPublisherKeys: {
    listKeys: (options?: { activeOnly?: boolean }) =>
      ipcRenderer.invoke(
        "settings:community-publisher-keys-list",
        options ?? {},
      ) as Promise<CommunityPublisherKeyView[]>,
    summary: () =>
      ipcRenderer.invoke(
        "settings:community-publisher-keys-summary",
      ) as Promise<CommunityKeyringSummaryView>,
    addKey: (input: AddCommunityPublisherKeyRequest) =>
      ipcRenderer.invoke(
        "settings:community-publisher-keys-add",
        input,
      ) as Promise<CommunityPublisherKeyView>,
    revokeKey: (input: RevokeCommunityPublisherKeyRequest) =>
      ipcRenderer.invoke(
        "settings:community-publisher-keys-revoke",
        input,
      ) as Promise<CommunityPublisherKeyView>,
    removeKey: (input: RemoveCommunityPublisherKeyRequest) =>
      ipcRenderer.invoke("settings:community-publisher-keys-remove", input) as Promise<{
        removed: boolean;
      }>,
    listDevPins: () =>
      ipcRenderer.invoke(
        "settings:dev-unsigned-wasm-pins-list",
      ) as Promise<DevUnsignedWasmPinView[]>,
    pinDevWasm: (input: PinDevUnsignedWasmRequest) =>
      ipcRenderer.invoke(
        "settings:dev-unsigned-wasm-pins-pin",
        input,
      ) as Promise<DevUnsignedWasmPinView>,
    unpinDevWasm: (input: UnpinDevUnsignedWasmRequest) =>
      ipcRenderer.invoke("settings:dev-unsigned-wasm-pins-unpin", input) as Promise<{
        unpinned: boolean;
      }>,
  },
  mcpDirectory: {
    listPresets: (req?: McpDirectoryListPresetsRequest) =>
      ipcRenderer.invoke(
        "mcp-directory:list-presets",
        req ?? {},
      ) as Promise<McpDirectoryListPresetsResponse>,
    resolvePin: (req: McpDirectoryResolvePinRequest) =>
      ipcRenderer.invoke(
        "mcp-directory:resolve-pin",
        req,
      ) as Promise<McpDirectoryResolvePinResponse>,
    previewPreset: (req: McpDirectoryPreviewPresetRequest) =>
      ipcRenderer.invoke(
        "mcp-directory:preview-preset",
        req,
      ) as Promise<McpDirectoryPreviewPresetResponse>,
    inspectSchemaDiff: (req: McpDirectoryInspectSchemaDiffRequest) =>
      ipcRenderer.invoke(
        "mcp-directory:inspect-schema-diff",
        req,
      ) as Promise<McpDirectoryInspectSchemaDiffResponse>,
    approveAndInstall: (req: McpDirectoryApproveAndInstallRequest) =>
      ipcRenderer.invoke(
        "mcp-directory:approve-and-install",
        req,
      ) as Promise<McpDirectoryApproveAndInstallResponse>,
  },
  cloudProfileCard: {
    get: () =>
      ipcRenderer.invoke("settings:cloud-profile-card-get") as Promise<CloudProfileCardBridgeReply>,
    set: (input: CloudProfileCardSetInput) =>
      ipcRenderer.invoke(
        "settings:cloud-profile-card-set",
        input,
      ) as Promise<CloudProfileCardBridgeReply>,
    clear: () =>
      ipcRenderer.invoke(
        "settings:cloud-profile-card-clear",
      ) as Promise<CloudProfileCardBridgeReply>,
  },
  runDoctorFix: () => ipcRenderer.invoke("settings:doctor-fix") as Promise<DoctorReport>,
  getCostAuditSummary: () =>
    ipcRenderer.invoke("settings:cost-audit-summary") as Promise<CloudCostAuditSummaryView | null>,
  cascade: {
    getStatus: () =>
      ipcRenderer.invoke("settings:cascade-status") as Promise<CascadeStatusView | null>,
    configure: (input: CascadeConfigureInput) =>
      ipcRenderer.invoke("settings:cascade-configure", input) as Promise<CascadeStatusView | null>,
  },
  managedLlamaServer: {
    getStatus: () =>
      ipcRenderer.invoke(
        "settings:managed-llama-status",
      ) as Promise<ManagedLlamaStatusBridgeView | null>,
    configure: (input: ManagedLlamaConfigureInput) =>
      ipcRenderer.invoke(
        "settings:managed-llama-configure",
        input,
      ) as Promise<ManagedLlamaStatusBridgeView | null>,
  },
  browserAgency: {
    getConfig: () =>
      ipcRenderer.invoke("settings:browser-agency-get") as Promise<BrowserAgencyConfigView | null>,
    saveConfig: (patch: BrowserAgencySavePatch) =>
      ipcRenderer.invoke(
        "settings:browser-agency-save",
        patch,
      ) as Promise<BrowserAgencyConfigView | null>,
  },
  contextPulse: {
    getStatus: () =>
      ipcRenderer.invoke(
        "settings:context-pulse-status",
      ) as Promise<ContextPulseBridgeSnapshot | null>,
    setEnabled: (enabled: boolean) =>
      ipcRenderer.invoke("settings:context-pulse-set-enabled", {
        enabled,
      }) as Promise<ContextPulseBridgeSnapshot | null>,
  },
  guidedCoach: {
    getStatus: () =>
      ipcRenderer.invoke("settings:guided-coach-status") as Promise<GuidedCoachStatusView | null>,
    stop: () => ipcRenderer.invoke("settings:guided-coach-stop") as Promise<{ stopped: boolean }>,
  },
  acousticClassifier: {
    getStatus: () =>
      ipcRenderer.invoke(
        "settings:acoustic-classifier-status",
      ) as Promise<AcousticClassifierStatusView | null>,
    setEnabled: (enabled: boolean) =>
      ipcRenderer.invoke("settings:acoustic-classifier-set-enabled", {
        enabled,
      }) as Promise<AcousticClassifierStatusView | null>,
  },
  listPassiveEpisodes: (options?: { limit?: number }) =>
    ipcRenderer.invoke("settings:episodic-list", options ?? {}) as Promise<
      PassiveEpisodeTimelineItem[]
    >,
  getTurnXrayDiagnostics: () =>
    ipcRenderer.invoke(
      "settings:turn-xray-diagnostics",
    ) as Promise<TurnXrayDiagnosticsSnapshot | null>,
  vmcBridge: {
    status: () => ipcRenderer.invoke("vmc-bridge:status") as Promise<VmcBridgeStatusView>,
    configure: (patch: VmcBridgeConfigPatch) =>
      ipcRenderer.invoke("vmc-bridge:configure", patch) as Promise<VmcBridgeStatusView>,
    setEnabled: (enabled: boolean) =>
      ipcRenderer.invoke("vmc-bridge:set-enabled", { enabled }) as Promise<VmcBridgeStatusView>,
    sendFrame: (frame: VmcAvatarFrame) =>
      ipcRenderer.invoke("vmc-bridge:send-frame", frame) as Promise<VmcBridgeSendResult>,
    setHandsOff: (active: boolean) =>
      ipcRenderer.invoke("vmc-bridge:set-hands-off", { active }) as Promise<VmcBridgeStatusView>,
    connectVts: () => ipcRenderer.invoke("vmc-bridge:connect-vts") as Promise<VmcBridgeStatusView>,
    disconnect: () => ipcRenderer.invoke("vmc-bridge:disconnect") as Promise<VmcBridgeStatusView>,
  },
  avatarStudio: {
    inspectSource: (req: AvatarStudioInspectRequest) =>
      ipcRenderer.invoke("settings:avatar-studio-inspect", req) as Promise<AvatarStudioAutoMapResult>,
    exportAnpack: (req: AvatarStudioExportRequest) =>
      ipcRenderer.invoke("settings:avatar-studio-export", req) as Promise<AvatarStudioExportResultView>,
    validateAnpack: (packDir: string) =>
      ipcRenderer.invoke("settings:avatar-studio-validate", {
        packDir,
      }) as Promise<AvatarStudioExportResultView>,
    setStageContextYield: (req: AvatarStudioStageYieldRequest) =>
      ipcRenderer.invoke(
        "settings:avatar-studio-stage-yield",
        req,
      ) as Promise<AvatarStudioStageYieldState>,
    getStageContextYieldStatus: () =>
      ipcRenderer.invoke(
        "settings:avatar-studio-stage-yield-status",
      ) as Promise<AvatarStudioStageYieldState>,
  },
  liveConnectors: {
    status: () => ipcRenderer.invoke("settings:live-connectors-status"),
    configure: (req: Record<string, unknown>) =>
      ipcRenderer.invoke("settings:live-connectors-configure", req),
    emailQuery: (req: Record<string, unknown>) =>
      ipcRenderer.invoke("settings:live-email-query", req),
    emailCreateDraft: (req: Record<string, unknown>) =>
      ipcRenderer.invoke("settings:live-email-create-draft", req),
    caldavUpcoming: (req?: Record<string, unknown>) =>
      ipcRenderer.invoke("settings:live-caldav-upcoming", req ?? {}),
    githubTriage: (req: Record<string, unknown>) =>
      ipcRenderer.invoke("settings:live-github-triage", req),
    vaultIndex: (req?: Record<string, unknown>) =>
      ipcRenderer.invoke("settings:live-vault-index", req ?? {}),
    vaultSearch: (req: Record<string, unknown>) =>
      ipcRenderer.invoke("settings:live-vault-search", req),
    vaultClear: () => ipcRenderer.invoke("settings:live-vault-clear"),
  },
  roadmapV3: {
    getSdftStatus: () => ipcRenderer.invoke("settings:sdft-status"),
    runSdftOvernight: (forceCheck?: boolean) =>
      ipcRenderer.invoke("settings:sdft-run-now", { forceCheck: forceCheck === true }),
    rollbackSdftEpoch: (targetEpochId?: string) =>
      ipcRenderer.invoke(
        "settings:sdft-rollback",
        targetEpochId ? { targetEpochId } : {},
      ),
    getConformalStatus: () => ipcRenderer.invoke("settings:conformal-status"),
    getSkillEvolutionStatus: () => ipcRenderer.invoke("settings:skill-evolution-status"),
    rollbackSkillEvolution: (skillId: string, targetGeneration?: number) =>
      ipcRenderer.invoke("settings:skill-evolution-rollback", {
        skillId,
        ...(targetGeneration !== undefined ? { targetGeneration } : {}),
      }),
    resumeSkillEvolution: () => ipcRenderer.invoke("settings:skill-evolution-resume"),
    getMcpPinStatus: () => ipcRenderer.invoke("settings:mcp-pin-status"),
    getAutobiographicalView: () => ipcRenderer.invoke("settings:autobiographical-view"),
    exportAutobiographicalMemory: (format?: "jsonld" | "markdown") =>
      ipcRenderer.invoke("settings:autobiographical-export", { format: format ?? "jsonld" }),
    capturePersonaSnapshot: () => ipcRenderer.invoke("settings:persona-snapshot-capture"),
    verifyPersonaSnapshot: (snapshot: Record<string, unknown>) =>
      ipcRenderer.invoke("settings:persona-snapshot-verify", { snapshot }),
    getInnerThoughtsStatus: (limit?: number) =>
      ipcRenderer.invoke("settings:inner-thoughts-status", { limit: limit ?? 15 }),
    getNeuralAnimationStatus: () =>
      ipcRenderer.invoke(
        "settings:neural-animation-status",
      ) as Promise<StageNeuralAnimationTelemetry>,
  },
  onNeuralAnimationStatus: (listener) => {
    ipcRenderer.on(
      "settings:neural-animation-status",
      (_event, status: StageNeuralAnimationTelemetry) => listener(status),
    );
  },
  projectWatch: {
    list: () =>
      ipcRenderer.invoke("settings:project-watch-list") as Promise<ProjectWatchListSnapshotView>,
    select: (input: ProjectWatchSelectRequest) =>
      ipcRenderer.invoke("settings:project-watch-select", input),
    updateMemory: (input: ProjectWatchUpdateMemoryRequest) =>
      ipcRenderer.invoke("settings:project-watch-update-memory", input),
    retireAlert: (input: ProjectWatchRetireAlertRequest) =>
      ipcRenderer.invoke("settings:project-watch-retire-alert", input),
    gameSummary: (input?: { projectId?: string; gameActive?: boolean; markSurfaced?: boolean }) =>
      ipcRenderer.invoke(
        "settings:project-watch-game-summary",
        input ?? {},
      ) as Promise<ProjectWatchGameSummaryView>,
    forget: (input: { projectId: string; targetName?: string }) =>
      ipcRenderer.invoke("settings:project-watch-forget", input),
  },
  betaDiagnostics: {
    gpuQuantStatus: (req) =>
      ipcRenderer.invoke("beta:gpu-quant-status", req ?? {}) as ReturnType<
        BetaDiagnosticsBridge["gpuQuantStatus"]
      >,
    updaterStatus: () =>
      ipcRenderer.invoke("beta:updater-status") as ReturnType<
        BetaDiagnosticsBridge["updaterStatus"]
      >,
    updaterSetChannel: (channel) =>
      ipcRenderer.invoke("beta:updater-set-channel", { channel }) as ReturnType<
        BetaDiagnosticsBridge["updaterSetChannel"]
      >,
    updaterRollback: (reason) =>
      ipcRenderer.invoke("beta:updater-rollback", reason ? { reason } : {}) as ReturnType<
        BetaDiagnosticsBridge["updaterRollback"]
      >,
    updaterSafeModeNotice: () =>
      ipcRenderer.invoke("beta:updater-safe-mode-notice") as ReturnType<
        BetaDiagnosticsBridge["updaterSafeModeNotice"]
      >,
    updaterDismissSafeModeNotice: () =>
      ipcRenderer.invoke("beta:updater-dismiss-safe-mode-notice") as ReturnType<
        BetaDiagnosticsBridge["updaterDismissSafeModeNotice"]
      >,
    crashHealthStatus: () =>
      ipcRenderer.invoke("beta:crash-health-status") as ReturnType<
        BetaDiagnosticsBridge["crashHealthStatus"]
      >,
    crashReportsSetEnabled: (enabled) =>
      ipcRenderer.invoke("beta:crash-reports-set-enabled", { enabled }) as ReturnType<
        BetaDiagnosticsBridge["crashReportsSetEnabled"]
      >,
    crashReportPreview: (crashId) =>
      ipcRenderer.invoke("beta:crash-report-preview", crashId ? { crashId } : {}) as ReturnType<
        BetaDiagnosticsBridge["crashReportPreview"]
      >,
    crashReportExport: (approvalDigest) =>
      ipcRenderer.invoke("beta:crash-report-export", { approvalDigest }) as ReturnType<
        BetaDiagnosticsBridge["crashReportExport"]
      >,
    crashpadSummaries: () =>
      ipcRenderer.invoke("beta:crashpad-summaries") as ReturnType<
        BetaDiagnosticsBridge["crashpadSummaries"]
      >,
    crashpadProcessNow: () =>
      ipcRenderer.invoke("beta:crashpad-process-now") as ReturnType<
        BetaDiagnosticsBridge["crashpadProcessNow"]
      >,
    interruptionSummary: () =>
      ipcRenderer.invoke("beta:interruption-summary") as ReturnType<
        BetaDiagnosticsBridge["interruptionSummary"]
      >,
    interruptionRecordReaction: (req) =>
      ipcRenderer.invoke("beta:interruption-record-reaction", req) as ReturnType<
        BetaDiagnosticsBridge["interruptionRecordReaction"]
      >,
    interruptionExportJsonl: () =>
      ipcRenderer.invoke("beta:interruption-export-jsonl") as ReturnType<
        BetaDiagnosticsBridge["interruptionExportJsonl"]
      >,
  },
  memoryOs: {
    snapshot: (options) =>
      ipcRenderer.invoke("settings:memory-os-snapshot", options ?? {}) as ReturnType<
        MemoryOsBridge["snapshot"]
      >,
    queryTimeline: (options) =>
      ipcRenderer.invoke("settings:memory-os-query-timeline", options ?? {}) as ReturnType<
        MemoryOsBridge["queryTimeline"]
      >,
    addFact: (input) =>
      ipcRenderer.invoke("settings:memory-os-add-fact", input) as ReturnType<
        MemoryOsBridge["addFact"]
      >,
  },
  erasureCascade: {
    preview: (input) =>
      ipcRenderer.invoke("settings:erasure-cascade-preview", input) as ReturnType<
        ErasureCascadeBridge["preview"]
      >,
    run: (input) =>
      ipcRenderer.invoke("settings:erasure-cascade-run", input) as ReturnType<
        ErasureCascadeBridge["run"]
      >,
    listReceipts: () =>
      ipcRenderer.invoke("settings:erasure-receipts-list") as ReturnType<
        ErasureCascadeBridge["listReceipts"]
      >,
  },
  anlifeBundle: {
    exportBundle: (input) =>
      ipcRenderer.invoke("settings:anlife-export", input) as ReturnType<
        AnlifeBundleBridge["exportBundle"]
      >,
    importBundle: (input) =>
      ipcRenderer.invoke("settings:anlife-import", input) as ReturnType<
        AnlifeBundleBridge["importBundle"]
      >,
  },
  exclusions: {
    list: () =>
      ipcRenderer.invoke("settings:exclusions-list") as ReturnType<ExclusionsBridge["list"]>,
    add: (input) =>
      ipcRenderer.invoke("settings:exclusions-add", input) as ReturnType<ExclusionsBridge["add"]>,
    remove: (id) =>
      ipcRenderer.invoke("settings:exclusions-remove", id) as ReturnType<
        ExclusionsBridge["remove"]
      >,
  },
  onboardingShipping: {
    assessHardwareFit: (tier) =>
      ipcRenderer.invoke("onboarding:hardware-fit", tier) as ReturnType<
        OnboardingShippingBridge["assessHardwareFit"]
      >,
    discoverLocalServers: () =>
      ipcRenderer.invoke("onboarding:discover-local-servers") as ReturnType<
        OnboardingShippingBridge["discoverLocalServers"]
      >,
    bindLocalServer: (req) =>
      ipcRenderer.invoke("onboarding:bind-local-server", req) as ReturnType<
        OnboardingShippingBridge["bindLocalServer"]
      >,
    twoStageStatus: () =>
      ipcRenderer.invoke("onboarding:two-stage-status") as ReturnType<
        OnboardingShippingBridge["twoStageStatus"]
      >,
    twoStageStart: (req) =>
      ipcRenderer.invoke("onboarding:two-stage-start", req ?? {}) as ReturnType<
        OnboardingShippingBridge["twoStageStart"]
      >,
    twoStagePause: () =>
      ipcRenderer.invoke("onboarding:two-stage-pause") as ReturnType<
        OnboardingShippingBridge["twoStagePause"]
      >,
    twoStageResume: () =>
      ipcRenderer.invoke("onboarding:two-stage-resume") as ReturnType<
        OnboardingShippingBridge["twoStageResume"]
      >,
    twoStageCancel: () =>
      ipcRenderer.invoke("onboarding:two-stage-cancel") as ReturnType<
        OnboardingShippingBridge["twoStageCancel"]
      >,
    onTwoStageProgress: (listener) => {
      const wrapped = (
        _event: unknown,
        snapshot: Parameters<Parameters<OnboardingShippingBridge["onTwoStageProgress"]>[0]>[0],
      ) => listener(snapshot);
      ipcRenderer.on("onboarding:two-stage-progress", wrapped);
      return () => {
        ipcRenderer.removeListener("onboarding:two-stage-progress", wrapped);
      };
    },
    previewBetaReport: (req) =>
      ipcRenderer.invoke("beta-report:preview", req ?? {}) as ReturnType<
        OnboardingShippingBridge["previewBetaReport"]
      >,
    saveBetaReport: (previewDigest) =>
      ipcRenderer.invoke("beta-report:save", previewDigest) as ReturnType<
        OnboardingShippingBridge["saveBetaReport"]
      >,
    openBetaReportGithubIssue: (previewDigest) =>
      ipcRenderer.invoke("beta-report:open-github-issue", previewDigest) as ReturnType<
        OnboardingShippingBridge["openBetaReportGithubIssue"]
      >,
  },
  computeAudio: {
    status: () =>
      ipcRenderer.invoke("settings:compute-audio-status") as ReturnType<
        ComputeAudioBridge["status"]
      >,
    probeHardware: () =>
      ipcRenderer.invoke("settings:compute-audio-probe-hardware") as ReturnType<
        ComputeAudioBridge["probeHardware"]
      >,
    setSentinelKillSwitch: (engaged, reason) =>
      ipcRenderer.invoke("settings:compute-audio-sentinel-kill-switch", {
        engaged,
        reason,
      }) as ReturnType<ComputeAudioBridge["setSentinelKillSwitch"]>,
    setQuantPreference: (req) =>
      ipcRenderer.invoke("settings:compute-audio-set-quant", req) as ReturnType<
        ComputeAudioBridge["setQuantPreference"]
      >,
    setByoLicenseConsent: (req) =>
      ipcRenderer.invoke("settings:compute-audio-set-consent", req) as ReturnType<
        ComputeAudioBridge["setByoLicenseConsent"]
      >,
    selectAudioTier: (req) =>
      ipcRenderer.invoke("settings:compute-audio-select-tier", req) as ReturnType<
        ComputeAudioBridge["selectAudioTier"]
      >,
    executionEngine: {
      status: () =>
        ipcRenderer.invoke("settings:execution-engine-status") as ReturnType<ExecutionEngineBridge["status"]>,
      probe: () =>
        ipcRenderer.invoke("settings:execution-engine-probe") as ReturnType<ExecutionEngineBridge["probe"]>,
      select: (profile) =>
        ipcRenderer.invoke("settings:execution-engine-select", { profile }) as ReturnType<
          ExecutionEngineBridge["select"]
        >,
      setSecondThought: (req) =>
        ipcRenderer.invoke("settings:execution-engine-second-thought", req ?? {}) as ReturnType<
          ExecutionEngineBridge["setSecondThought"]
        >,
      clearRwkvSnapshots: () =>
        ipcRenderer.invoke("settings:execution-engine-rwkv-clear") as ReturnType<
          ExecutionEngineBridge["clearRwkvSnapshots"]
        >,
    },
  },
  smartHomeMatter: {
    status: () =>
      ipcRenderer.invoke("settings:matter-status") as ReturnType<
        SmartHomeMatterBridge["status"]
      >,
    commissionWithCode: (req) =>
      ipcRenderer.invoke("settings:matter-commission", req) as ReturnType<
        SmartHomeMatterBridge["commissionWithCode"]
      >,
    readCluster: (req) =>
      ipcRenderer.invoke("settings:matter-read", req) as ReturnType<
        SmartHomeMatterBridge["readCluster"]
      >,
    invokeCommand: (req) =>
      ipcRenderer.invoke("settings:matter-invoke", req) as ReturnType<
        SmartHomeMatterBridge["invokeCommand"]
      >,
    removeDevice: (nodeId) =>
      ipcRenderer.invoke("settings:matter-remove", { nodeId }) as ReturnType<
        SmartHomeMatterBridge["removeDevice"]
      >,
    setExperimentalCameras: (input) =>
      ipcRenderer.invoke("settings:matter-set-experimental-cameras", input) as ReturnType<
        SmartHomeMatterBridge["setExperimentalCameras"]
      >,
    signalExperimentalCameraWebRtc: (req) =>
      ipcRenderer.invoke("settings:matter-signal-camera-webrtc", req) as ReturnType<
        SmartHomeMatterBridge["signalExperimentalCameraWebRtc"]
      >,
  },
  dreaming3: {
    status: () =>
      ipcRenderer.invoke("settings:dreaming3-status") as ReturnType<
        Dreaming3CompartmentsBridge["status"]
      >,
    probeEnv: () =>
      ipcRenderer.invoke("settings:dreaming3-probe-env") as ReturnType<
        Dreaming3CompartmentsBridge["probeEnv"]
      >,
    setEnabled: (req) =>
      ipcRenderer.invoke("settings:dreaming3-set-enabled", req) as ReturnType<
        Dreaming3CompartmentsBridge["setEnabled"]
      >,
    admitRecord: (candidate) =>
      ipcRenderer.invoke("settings:dreaming3-admit-record", candidate) as ReturnType<
        Dreaming3CompartmentsBridge["admitRecord"]
      >,
    retrainCompartment: (req) =>
      ipcRenderer.invoke("settings:dreaming3-retrain", req) as ReturnType<
        Dreaming3CompartmentsBridge["retrainCompartment"]
      >,
    wipeCompartment: (req) =>
      ipcRenderer.invoke("settings:dreaming3-wipe", req) as ReturnType<
        Dreaming3CompartmentsBridge["wipeCompartment"]
      >,
    recordAuditReceipt: (receipt) =>
      ipcRenderer.invoke("settings:dreaming3-record-audit-receipt", receipt) as ReturnType<
        Dreaming3CompartmentsBridge["recordAuditReceipt"]
      >,
  },
  pluginsFormalVerification: {
    status: () =>
      ipcRenderer.invoke("settings:plugins-formal-status") as ReturnType<
        PluginsFormalVerificationBridge["status"]
      >,
  },
  continuityReachy: {
    status: () =>
      ipcRenderer.invoke("settings:continuity-reachy-status") as ReturnType<
        ContinuityReachyBridge["status"]
      >,
    recordPresence: (req) =>
      ipcRenderer.invoke("settings:continuity-record-presence", req) as ReturnType<
        ContinuityReachyBridge["recordPresence"]
      >,
    dispatchTestAlert: (req) =>
      ipcRenderer.invoke("settings:continuity-dispatch-test-alert", req ?? {}) as ReturnType<
        ContinuityReachyBridge["dispatchTestAlert"]
      >,
    dismissNotification: (req) =>
      ipcRenderer.invoke("settings:continuity-dismiss-notification", req) as ReturnType<
        ContinuityReachyBridge["dismissNotification"]
      >,
    reachyConnect: (req) =>
      ipcRenderer.invoke("settings:reachy-connect", req) as ReturnType<
        ContinuityReachyBridge["reachyConnect"]
      >,
    reachyDisconnect: () =>
      ipcRenderer.invoke("settings:reachy-disconnect") as ReturnType<
        ContinuityReachyBridge["reachyDisconnect"]
      >,
    reachySetPose: (req) =>
      ipcRenderer.invoke("settings:reachy-set-pose", req) as ReturnType<
        ContinuityReachyBridge["reachySetPose"]
      >,
    reachySetGazeFollow: (req) =>
      ipcRenderer.invoke("settings:reachy-set-gaze-follow", req) as ReturnType<
        ContinuityReachyBridge["reachySetGazeFollow"]
      >,
    reachySetLimits: (req) =>
      ipcRenderer.invoke("settings:reachy-set-limits", req) as ReturnType<
        ContinuityReachyBridge["reachySetLimits"]
      >,
    reachyResetSafetyLatch: (req) =>
      ipcRenderer.invoke("settings:reachy-reset-safety-latch", req) as ReturnType<
        ContinuityReachyBridge["reachyResetSafetyLatch"]
      >,
    reachyEstop: (reason) =>
      ipcRenderer.invoke("settings:reachy-estop", reason ?? "") as ReturnType<
        ContinuityReachyBridge["reachyEstop"]
      >,
  },
  householdRooms: {
    status: () =>
      ipcRenderer.invoke("settings:household-status") as ReturnType<
        HouseholdRoomsBridge["status"]
      >,
    setEnabled: (enabled) =>
      ipcRenderer.invoke("settings:household-set-enabled", { enabled }) as ReturnType<
        HouseholdRoomsBridge["setEnabled"]
      >,
    setGuestMode: (enabled) =>
      ipcRenderer.invoke("settings:household-set-guest-mode", { enabled }) as ReturnType<
        HouseholdRoomsBridge["setGuestMode"]
      >,
    enrollMember: (req) =>
      ipcRenderer.invoke("settings:household-enroll-member", req) as ReturnType<
        HouseholdRoomsBridge["enrollMember"]
      >,
    removeMember: (userId) =>
      ipcRenderer.invoke("settings:household-remove-member", { userId }) as ReturnType<
        HouseholdRoomsBridge["removeMember"]
      >,
    testSpeakerConfidence: (req) =>
      ipcRenderer.invoke("settings:household-test-speaker", req ?? {}) as ReturnType<
        HouseholdRoomsBridge["testSpeakerConfidence"]
      >,
    upsertRoom: (req) =>
      ipcRenderer.invoke("settings:household-upsert-room", req) as ReturnType<
        HouseholdRoomsBridge["upsertRoom"]
      >,
    removeRoom: (roomId) =>
      ipcRenderer.invoke("settings:household-remove-room", { roomId }) as ReturnType<
        HouseholdRoomsBridge["removeRoom"]
      >,
    inspectPartition: (partition) =>
      ipcRenderer.invoke("settings:household-inspect-partition", { partition }) as ReturnType<
        HouseholdRoomsBridge["inspectPartition"]
      >,
    wipePartition: (req) =>
      ipcRenderer.invoke("settings:household-wipe-partition", req) as ReturnType<
        HouseholdRoomsBridge["wipePartition"]
      >,
    setDiarizationConsent: (accepted) =>
      ipcRenderer.invoke("settings:household-set-diarization-consent", {
        accepted,
      }) as ReturnType<HouseholdRoomsBridge["setDiarizationConsent"]>,
    setDiarizationEnabled: (enabled, licenseOverride) =>
      ipcRenderer.invoke("settings:household-set-diarization-enabled", {
        enabled,
        ...(licenseOverride !== undefined ? { licenseOverride } : {}),
      }) as ReturnType<HouseholdRoomsBridge["setDiarizationEnabled"]>,
  },
  memoryV7: {
    snapshot: () =>
      ipcRenderer.invoke("settings:memory-v7-snapshot") as ReturnType<MemoryV7Bridge["snapshot"]>,
    ratifySkill: (input) =>
      ipcRenderer.invoke("settings:memory-v7-skill-ratify", input) as ReturnType<
        MemoryV7Bridge["ratifySkill"]
      >,
    revokeSkill: (input) =>
      ipcRenderer.invoke("settings:memory-v7-skill-revoke", input) as ReturnType<
        MemoryV7Bridge["revokeSkill"]
      >,
    recalibrateSkill: (input) =>
      ipcRenderer.invoke("settings:memory-v7-skill-recalibrate", input) as ReturnType<
        MemoryV7Bridge["recalibrateSkill"]
      >,
    configureVisual: (input) =>
      ipcRenderer.invoke("settings:memory-v7-visual-configure", input) as ReturnType<
        MemoryV7Bridge["configureVisual"]
      >,
    forgetVisualRecent: (input) =>
      ipcRenderer.invoke("settings:memory-v7-visual-forget-recent", input ?? {}) as ReturnType<
        MemoryV7Bridge["forgetVisualRecent"]
      >,
    forgetVisualApp: (input) =>
      ipcRenderer.invoke("settings:memory-v7-visual-forget-app", input) as ReturnType<
        MemoryV7Bridge["forgetVisualApp"]
      >,
    shredVisual: () =>
      ipcRenderer.invoke("settings:memory-v7-visual-shred") as ReturnType<
        MemoryV7Bridge["shredVisual"]
      >,
    resolveConflict: (input) =>
      ipcRenderer.invoke("settings:memory-v7-conflict-resolve", input) as ReturnType<
        MemoryV7Bridge["resolveConflict"]
      >,
  },
  proactivityV7: {
    snapshot: () =>
      ipcRenderer.invoke("settings:proactivity-v7-snapshot") as ReturnType<
        ProactivityV7Bridge["snapshot"]
      >,
    trainAndEvaluate: () =>
      ipcRenderer.invoke("settings:proactivity-v7-train") as ReturnType<
        ProactivityV7Bridge["trainAndEvaluate"]
      >,
    resetPolicy: (reason) =>
      ipcRenderer.invoke("settings:proactivity-v7-reset", reason) as ReturnType<
        ProactivityV7Bridge["resetPolicy"]
      >,
    setExplorationEpsilon: (epsilon) =>
      ipcRenderer.invoke("settings:proactivity-v7-set-epsilon", epsilon) as ReturnType<
        ProactivityV7Bridge["setExplorationEpsilon"]
      >,
  },
  vrmXrContinuity: {
    status: () =>
      ipcRenderer.invoke("settings:vrm-xr-status") as ReturnType<
        VrmXrContinuityBridge["status"]
      >,
    configure: (req) =>
      ipcRenderer.invoke("settings:vrm-xr-configure", req) as ReturnType<
        VrmXrContinuityBridge["configure"]
      >,
    recordXrPresence: (req) =>
      ipcRenderer.invoke("settings:vrm-xr-presence", req) as ReturnType<
        VrmXrContinuityBridge["recordXrPresence"]
      >,
    listSpatialObjects: (req) =>
      ipcRenderer.invoke("settings:vrm-xr-spatial-list", req ?? {}) as ReturnType<
        VrmXrContinuityBridge["listSpatialObjects"]
      >,
    upsertSpatialObject: (req) =>
      ipcRenderer.invoke("settings:vrm-xr-spatial-upsert", req) as ReturnType<
        VrmXrContinuityBridge["upsertSpatialObject"]
      >,
    eraseSpatialMemory: (req) =>
      ipcRenderer.invoke("settings:vrm-xr-spatial-erase", req) as ReturnType<
        VrmXrContinuityBridge["eraseSpatialMemory"]
      >,
    eraseRoomTwin: (req) =>
      ipcRenderer.invoke("settings:vrm-xr-room-twin-erase", req) as Promise<
        Awaited<ReturnType<VrmXrContinuityBridge["eraseSpatialMemory"]>>
      >,
  },
  realtimeReflex: {
    status: () =>
      ipcRenderer.invoke("settings:realtime-reflex-status") as ReturnType<
        RealtimeReflexBridge["status"]
      >,
    configure: (req) =>
      ipcRenderer.invoke("settings:realtime-reflex-configure", req) as ReturnType<
        RealtimeReflexBridge["configure"]
      >,
    updateParams: (req) =>
      ipcRenderer.invoke("settings:realtime-reflex-update-params", req) as ReturnType<
        RealtimeReflexBridge["updateParams"]
      >,
    estop: (reason) =>
      ipcRenderer.invoke("settings:realtime-reflex-estop", reason) as ReturnType<
        RealtimeReflexBridge["estop"]
      >,
    clearEstop: () =>
      ipcRenderer.invoke("settings:realtime-reflex-clear-estop") as ReturnType<
        RealtimeReflexBridge["clearEstop"]
      >,
  },
  sovereignRecovery: {
    status: () =>
      ipcRenderer.invoke("settings:sovereign-recovery-status") as ReturnType<
        SovereignRecoveryBridge["status"]
      >,
    runPqcDiagnostic: (req) =>
      ipcRenderer.invoke("settings:sovereign-recovery-pqc-diagnostic", req ?? {}) as ReturnType<
        SovereignRecoveryBridge["runPqcDiagnostic"]
      >,
    setStationStrictPqcOnly: (req) =>
      ipcRenderer.invoke("settings:sovereign-recovery-station-strict-pqc", req) as ReturnType<
        SovereignRecoveryBridge["setStationStrictPqcOnly"]
      >,
    slip39Generate: (req) =>
      ipcRenderer.invoke("settings:sovereign-recovery-slip39-generate", req) as ReturnType<
        SovereignRecoveryBridge["slip39Generate"]
      >,
    slip39VerifyShare: (mnemonic) =>
      ipcRenderer.invoke(
        "settings:sovereign-recovery-slip39-verify-share",
        mnemonic,
      ) as ReturnType<SovereignRecoveryBridge["slip39VerifyShare"]>,
    slip39TestRestore: (req) =>
      ipcRenderer.invoke("settings:sovereign-recovery-slip39-test-restore", req) as ReturnType<
        SovereignRecoveryBridge["slip39TestRestore"]
      >,
    slip39RecoverVault: (req) =>
      ipcRenderer.invoke("settings:sovereign-recovery-slip39-recover-vault", req) as ReturnType<
        SovereignRecoveryBridge["slip39RecoverVault"]
      >,
    anlifeExportHybrid: (req) =>
      ipcRenderer.invoke("settings:sovereign-recovery-anlife-export-hybrid", req) as ReturnType<
        SovereignRecoveryBridge["anlifeExportHybrid"]
      >,
    anlifeVerifyHybrid: (req) =>
      ipcRenderer.invoke("settings:sovereign-recovery-anlife-verify-hybrid", req) as ReturnType<
        SovereignRecoveryBridge["anlifeVerifyHybrid"]
      >,
  },
  flourishing: {
    status: (windowDays) =>
      ipcRenderer.invoke("settings:flourishing-status", windowDays) as ReturnType<
        FlourishingBridge["status"]
      >,
    configure: (req) =>
      ipcRenderer.invoke("settings:flourishing-configure", req) as ReturnType<
        FlourishingBridge["configure"]
      >,
    auditReply: (req) =>
      ipcRenderer.invoke("settings:flourishing-audit-reply", req) as ReturnType<
        FlourishingBridge["auditReply"]
      >,
    recordSession: (req) =>
      ipcRenderer.invoke("settings:flourishing-record-session", req) as ReturnType<
        FlourishingBridge["recordSession"]
      >,
    resetHistory: () =>
      ipcRenderer.invoke("settings:flourishing-reset-history") as ReturnType<
        FlourishingBridge["resetHistory"]
      >,
  },
};

contextBridge.exposeInMainWorld("aichanSettings", bridge);

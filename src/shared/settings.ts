import type { HelperModelStatus } from "../core/helperModels.ts";
import type { Appearance, TextSize } from "./appearance.ts";
import type { AgencyMode } from "./v91CausalGroundIpc.ts";
import type { LanguageCode } from "../core/languages.ts";
import type {
  MemoryManagerEntry,
  MemoryManagerSnapshot,
  MemorySetAsideEntry,
} from "../core/learned.ts";
import type { MemoryKind } from "../core/memory.ts";
import type { DreamingJournalEntry } from "../core/dreamingJournal.ts";
import type { DreamingReport } from "../core/memoryDreamer.ts";
import type { MigrationImportReport, MigrationSourceKind } from "../core/migrationImport.ts";
import type { SkillIndexEntry } from "../core/skillMdLoader.ts";
import type {
  ConnectorConfigKey,
  ConnectorIngestResult,
  ConnectorKind,
  ConnectorScopePrompt,
  ConnectorStatusView,
} from "../core/memoryConnectors/types.ts";
import type {
  InferenceProvider,
  InferenceScope,
  OpenAiProbeResult,
  OpenAiServerPreset,
} from "../core/openaiBackend.ts";
import type { QrMatrix } from "../core/qrCode.ts";
import type { ShownTrace } from "../core/trace.ts";
import type { Lesson } from "../core/lessonTypes.ts";
import type { LessonDraft } from "../core/lessons.ts";
import type { VocabularyEntry } from "../core/vocabulary.ts";
import type { VocabularyCandidate } from "../core/vocabularyGuards.ts";
import type { DailyRitualsConfig, ScrapbookEntry } from "../core/dailyRituals.ts";
import type { DoctorReport } from "../core/doctorFix.ts";
import type { UpdateCheckResult } from "./distribution.ts";
import type { FasterRepliesChange, FasterRepliesView } from "./fasterReplies.ts";
import type { AvatarStudioBridge } from "./avatarStudioIpc.ts";
import type {
  AnlifeBundleBridge,
  BetaDiagnosticsBridge,
  ErasureCascadeBridge,
  ExclusionsBridge,
  MemoryOsBridge,
} from "./v6MountedIpc.ts";
import type { OnboardingShippingBridge } from "./v61OnboardingShippingIpc.ts";
import type { ComputeAudioBridge, ExecutionEngineProfileIdView } from "./v62ComputeAudioIpc.ts";
import type { ContinuityReachyBridge } from "./v63ContinuityReachyIpc.ts";
import type { MemoryV7Bridge } from "./v71MemoryIpc.ts";
import type { WhiteBoxProbeSettingsBridge } from "./v90WhiteBoxProbesIpc.ts";
import type { SovereignRecoveryBridge } from "./v80SovereignRecoveryIpc.ts";
import type { FlourishingBridge } from "./v83FlourishingIpc.ts";
import type { ProactivityV7Bridge } from "./v74ProactivityIpc.ts";
import type { TruthfulnessBridge } from "./v73TruthfulnessIpc.ts";
import type { VrmXrContinuityBridge } from "./v74VrmXrIpc.ts";
import type { RealtimeReflexBridge } from "./v75RealtimeReflexIpc.ts";
import type {
  Dreaming3CompartmentsBridge,
  PluginsFormalVerificationBridge,
  SmartHomeMatterBridge,
} from "./v62SmartHomeDreamingIpc.ts";
import type { HouseholdRoomsBridge } from "./v63HouseholdRoomsIpc.ts";
import type {
  CallHushingState,
  ExpressiveGpuTtsEngine,
  ExpressiveGpuTtsMode,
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
} from "./nativeVoiceIpc.ts";
import type { TailscaleMeshWizardApi } from "./tailscaleMesh.ts";
import type { McpDirectoryApi } from "./mcpDirectoryIpc.ts";
import type {
  AddCommunityPublisherKeyRequest,
  CommunityKeyringSummaryView,
  CommunityPublisherKeyView,
  DevUnsignedWasmPinView,
  PinDevUnsignedWasmRequest,
  RemoveCommunityPublisherKeyRequest,
  RevokeCommunityPublisherKeyRequest,
  UnpinDevUnsignedWasmRequest,
} from "./wasmCommunityIpc.ts";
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
} from "./phase3SettingsIpc.ts";
import type {
  VmcAvatarFrame,
  VmcBridgeConfigPatch,
  VmcBridgeSendResult,
  VmcBridgeStatusView,
} from "./vmcBridgeIpc.ts";
import type {
  LiveSubtitlesConfig,
  LiveSubtitlesStatus,
  OdrManifestPreviewResult,
  OdrRegistrationActionResult,
  PerchStatus,
  ProjectWatchBridge,
  ProjectWatchBuildErrorView,
  ProjectWatchEntryView,
  ProjectWatchGameSummaryView,
  ProjectWatchListSnapshotView,
  ProjectWatchRetireAlertRequest,
  ProjectWatchSelectRequest,
  ProjectWatchTargetStatus,
  ProjectWatchTargetView,
  ProjectWatchUpdateMemoryRequest,
  StageNeuralAnimationTelemetry,
  StoryErrorItemView,
  StoryEvidenceView,
  StoryStepView,
  SyncActiveCodeView,
  SyncPairedPeerView,
  SyncPendingIncomingView,
  SyncPendingOutgoingView,
  SyncRunResultView,
  SyncSettingsSummaryView,
  TacticalGsiConfigResult,
  TacticalOfficerSettingsPatch,
  TacticalOfficerSettingsView,
  TacticalOfficerStatus,
  WebcamPresenceStatus,
  WindowsAgentPlatformSettingsPatch,
  WindowsAgentPlatformSettingsView,
  WindowsAgentPlatformStatus,
} from "./ipc.ts";
import type {
  PluginConnectionRef,
  PluginConnectionSaveInput,
  PluginConnectionsReply,
} from "./pluginConnections.ts";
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
  HardwareBudgetSettingsPatch,
  HardwareBudgetSettingsView,
  HardwareRecommendProfileRequest,
  HardwareRecommendProfileResponse,
} from "./customBrainIpc.ts";

export interface ProfileBackupSummary {
  version: 1;
  exportedAt: string;
  storeKeyMode?: "raw" | "backup-passphrase";
  files: { name: string; bytes: number; sha256: string }[];
  totalBytes: number;
  /** Files left out because they no longer open, and what to do about each. */
  skipped?: { name: string; why: string }[];
}

export interface ProfileRestoreResult {
  restoredFiles: string[];
  backupSnapshotDir: string | null;
  exportedAt: string;
  /**
   * State of the profile that was here and that the backup does not hold: taken out, so the
   * profile is the backup's, and kept in `backupSnapshotDir`.
   */
  removedFiles: string[];
  /** What the user should know about the restored profile (the MCP tool pins, for one). */
  notes: string[];
}

export interface EncryptionRecoveryStatusView {
  locked: boolean;
  available: boolean;
  mode: "passphrase" | "raw-key" | "os-keyring" | "unavailable";
  reason: string | null;
  ciphertextDetected: boolean;
  existingCiphertextFiles: string[];
  recoveryEnvelopeConfigured: boolean;
  /** A new recovery key can be made ("Make a New Recovery Key"): the data key is unlocked. */
  canRevealRecoveryKey: boolean;
  canSetRecoveryPassphrase: boolean;
  message: string | null;
  /** A recovery key was made (first run, or after recovery) and the user has not saved it yet. */
  recoveryKeyPending?: boolean;
}

export const TIER10_KEYS = [
  "workerMesh",
  "modelCascade",
  "loraSubAgents",
  "predictivePrewarm",
  "pushEvents",
  "hardwareTelemetry",
  "sessionContinuity",
  "causalDryRun",
  "skillCompiler",
  "microSandbox",
  "episodicCalibration",
  "attentionArbiter",
  "nightlyHygiene",
  "fullDuplexVoice",
  "phonemeVisemes",
  "selfDistillation",
  "signedPlugins",
  "nativeMultimodal",
  "householdIsolation",
  "stationFederation",
] as const;
export type Tier10Key = (typeof TIER10_KEYS)[number];
export type Tier10Settings = Record<Tier10Key, boolean>;

/** Everything the settings panel shows. Secrets are never sent to the page, only whether one is set. */
/** One helper model as Settings shows it: where it stands, what it weighs, what it is for. */
export type HelperModelView = HelperModelStatus;

export interface SettingsView {
  brain: string;
  /** The brain she changes over to by herself as soon as its download is here, or null. */
  brainOnItsWay: string | null;
  /** `bytes` is what a download of it fetches; a page made without the app may leave it out. */
  brains: { id: string; label: string; bytes?: number; vramGb?: number }[];
  language: LanguageCode;
  languages: { code: LanguageCode; label: string }[];
  voiceEngine: "full" | "light";
  voiceDesign: string;
  voices: string[];
  /** The designed voices have been set up on this computer. */
  designedVoicesReady: boolean;
  /** Optional >= 16 GB local / pinned-LAN Expressive GPU Voice settings (write-only token never returned). */
  expressiveGpuTts?: ExpressiveGpuTtsSettingsView;
  speed: number;
  speak: "when-spoken-to" | "always" | "never";
  alwaysListening: boolean;
  needsName: boolean;
  otherNames: string[];
  /** The words she knows, as he taught them: read-only here. Change them with the vocabulary calls. */
  vocabulary: VocabularyEntry[];
  lookWithoutAsking: boolean;
  handsOff: boolean;
  keepConversations: boolean;
  pastExchanges: number;
  notes: number;
  doNotDisturb: boolean;
  presenceLockOnAway?: boolean;
  morningBriefing: boolean;
  startAtLogin: boolean;
  idleUnloadMinutes: number;
  thinkingTokens: number;
  /** She hands the graphics card back soon after a reply while a game is running. */
  yieldToGames: boolean;
  /** She holds what she would bring up herself until a game is over. */
  quietInGames: boolean;
  /** She holds the conversation in less graphics memory (built-in brains only). */
  leanMemory: boolean;
  /** She is offered only the tools a message looks to need, to hold less in mind. */
  fittingTools: boolean;
  /** The record of each reply is also written to a file in her data folder. */
  keepTraces: boolean;
  searxngUrl: string;
  hasBraveKey: boolean;
  /** Searches sent to Brave this month, and the most she may send (0: no limit). */
  braveUsed: number;
  braveMonthlyLimit: number;
  daysTogether: number;
  /** She keeps an eye on the screen all the time. */
  watch: boolean;
  /** Programs she never reads while watching. */
  watchSkip: string[];
  /** She keeps the last minute and a half of what the PC played. */
  hearPc: boolean;
  /** She may read the desktop's notifications (kept in memory only). */
  readNotices: boolean;
  /** Programs whose notifications she never reads, on top of the built-in list. */
  noticesSkip: string[];
  /** The calendars she reads. Where a feed is, is not sent to the page: only that it is one. */
  calendars: CalendarView[];
  /** Minutes of warning before something on the agenda starts; 0 is off. */
  headsUpMinutes: number;
  /** She may work inside other programs (each one is still asked about first). */
  workInPrograms: boolean;
  /** What she can do inside other programs on this computer. */
  hands: { controls: boolean; input: boolean } | null;
  station: StationView;
  stationAccount: StationAccountView;
  /** KDE Connect is installed, so she can reach a paired phone. */
  phoneLink: boolean;
  pingPhone: boolean;
  machines: MachineView[];
  /** Configured external MCP servers (header/env values are redacted; only key names are sent). */
  mcpServers: McpServerView[];
  /** Readiness of the local semantic embedder used for natural-language MCP routing. */
  semanticRoutingStatus?: "ready" | "downloading" | "unavailable" | "not-downloaded";
  /** Whether the user allowed fetching the recall model (multilingual-e5-small). */
  recallModelDownloadAllowed?: boolean;
  /** Why the recall model last failed to load or download, when it did. */
  recallModelFailure?: string | null;
  /**
   * The helper models (her voice, her ears, describing the screen, finding notes by meaning):
   * which are on this computer, which the user allowed to download, and what each weighs.
   */
  helperModels?: HelperModelView[];
  /** Optional non-blocking warnings for wake aliases that are common standalone words (e.g. "天天", "あの"). */
  wakeAliasWarnings?: string[];
  /** Active companion identity, user address, traits, and persona/bundle source. */
  character: CharacterSettingsView;
  /** Adaptive anti-deskilling Agency Slider mode (delegate / copilot / socratic_mentor). */
  companion?: { agencyMode: AgencyMode };
  /** Local `llama-server` + `mmproj` native vision sidecar configuration and readiness. */
  vision: VisionSidecarView;
  /** Optional OpenAI-compatible inference server configuration (never includes raw API key). */
  inference: InferenceSettingsView;
  /** The desktop has a password window she can have SSH ask with. */
  canAskPassword: boolean;
  /** Whether the first-run setup wizard has been completed. */
  onboardingComplete: boolean;
  /** Non-essential sealed files quarantined on startup because they could not be opened. */
  damagedSealedFiles?: string[];
  /** Structured warning when an interrupted profile restore could not finish rolling back. */
  restoreMixedStateWarning?: {
    readonly detectedAt: string;
    readonly reason: string;
    readonly failedFiles: string[];
    readonly journalFile: string | null;
    readonly recoveryCopiesDir: string | null;
  } | null;
  /** Whether Advanced power-user controls are shown in Settings. */
  advancedSettings: boolean;
  /** Appearance of every desktop window, and the size of its text in percent. */
  appearance: Appearance;
  textSize: TextSize;
  windowMode: "floating" | "solid-docked";
  lowPowerStage: boolean;
  /** Average frame pacing for the stage: its full rate on any refresh rate (off by default). */
  stageFullFrameRate: boolean;
  /** Opt-in local webcam presence & head-parallax tracking (off by default, RAM-only). */
  webcamPresence: boolean;
  /** Opt-in Hologram Mode (off-axis 3D camera + eye contact / active-window glancing; off by default, RAM-only). */
  hologramMode: boolean;
  /** Opt-in Window Perching: sits Astra on the active window's title bar and steps aside from cursor (off by default). */
  windowPerching: boolean;
  /** She goes to the window her tools work in and reaches for the control (on by default). */
  goWhereSheWorks: boolean;
  /** Live runtime state/status for Window Perching reported by the main process. */
  windowPerchingStatus?: PerchStatus;
  /** Opt-in click-through live subtitles & translation settings (off by default, RAM-only). */
  liveSubtitles?: LiveSubtitlesConfig;
  /** Live runtime status for Live Subtitles reported by the main process. */
  liveSubtitlesStatus?: LiveSubtitlesStatus;
  /** Self-repair: whether she repairs her own parts when they break, and how many tries before she tells you. */
  selfRepair?: { enabled: boolean; maxAttempts: number };
  /** Opt-in anti-cheat-safe Tactical Officer game telemetry settings (off by default; zero raw tokens). */
  tacticalOfficer?: TacticalOfficerSettingsView;
  /** Live runtime status for Tactical Officer reported by the daemon/main process. */
  tacticalOfficerStatus?: TacticalOfficerStatus;
  /** Opt-in Windows Agent Platform (ODR + built-in connectors + Agent Workspace) settings (off by default). */
  windowsAgentPlatform?: WindowsAgentPlatformSettingsView;
  /** Live runtime status for Windows Agent Platform & cross-OS Isolated Workspace readiness. */
  windowsAgentPlatformStatus?: WindowsAgentPlatformStatus;
  /** Live runtime state/error for webcam presence reported by the stage. */
  webcamPresenceStatus: WebcamPresenceStatus;
  hotkeys: {
    pushToTalk: string;
    summonHide: string;
    clickThrough: string;
    markSelection: string;
    dismissMarks: string;
  };
  /**
   * "These two" (8A): whether the accessibility switch is kept on, and whether that means anything
   * here (selections are read over the accessibility bus on Linux only).
   */
  theseTwo?: { keepAccessibilityOn: boolean; readsSelections: boolean };
  safeModeNotice?: { active: boolean; consecutiveCrashes: number; reason: string | null };
  updatePolicy?: { standaloneChecksEnabled: boolean; channel: string };
  /** Optional desktop session / compositor compatibility note (e.g. non-KDE Wayland or Flatpak). */
  desktopSessionNotice?: string | null;
  /** Optional local service availability reported by the cross-platform bootstrapper. */
  bootstrapStatus?: BootstrapStatusView;
  /** At-rest encryption and key-recovery status metadata (never includes secret keys). */
  encryption?: EncryptionRecoveryStatusView;
  /** Default-off external & local listener servers (never includes raw tokens). */
  listeners: ListenersSettingsView;
  /** Default-off opt-in memory connectors with per-connector scope status. */
  connectors: ConnectorStatusView[];
  /** Idle memory dreaming status (default-off, local-only, gated on AC/game/VRAM). */
  dreaming?: DreamingStatusView;
  /** Offline mode, auto-detection & outbox queue state. */
  offline?: OfflineSettingsView;
  /** Lazy E2E encrypted LAN sync summary (metadata only; never includes keys). */
  sync?: SyncSettingsSummaryView;
  /** Default-off Tier 10 experimental capability switches. */
  tier10: Tier10Settings;
  /** Optional `ResourceGovernor` VRAM budget tier & host CPU RAM cap settings. */
  hardware?: HardwareBudgetSettingsView;
  /** Optional live `ResourceGovernor` profile recommendation & snapshot. */
  vramRecommendation?: HardwareRecommendProfileResponse;
  /** Optional registered BYO custom brain models list (`models.custom.list`). */
  customBrain?: CustomBrainListResponse;
  /** Opt-in streaming voice cascade (`MoonshineV2StreamingGate` + software AEC3 + prefetch). */
  voiceStreamingCascade?: boolean;
  /** Opt-in taint-guarded local Omni Audio Ear routing (`omniAudioInput.ts`). */
  voiceOmniAudioEar?: boolean;
  /** Opt-in full-duplex Talker-Reasoner spoken turn orchestrator. */
  voiceTalkerReasoner?: boolean;
  /** Procedural 0-VRAM oculesics gaze controller on 60 FPS stage (0 Hz idle settle). */
  stageOculesicsGaze?: boolean;
  /** Opt-in GPU neural facial lip-sync / streaming co-speech gesture adapters (0-VRAM default). */
  stageNeuralFaceGesture?: boolean;
  /** Optional strictly loopback-only Audio2Face-3D inference endpoint (`http://127.0.0.1:...`). */
  stageAudio2FaceEndpoint?: string;
  /** Optional strictly loopback-only DiffSHEG / GestureLSM inference endpoint (`http://127.0.0.1:...`). */
  stageGestureLsmEndpoint?: string;
  /** Live neural facial & gesture provider + processed frame count telemetry (`H2.3b`). */
  stageNeuralAnimationStatus?: StageNeuralAnimationTelemetry;
  /** Opt-in Strict Verified Mode & Conformal Abstention configuration (`H2.4`). */
  strictVerifiedMode?: StrictVerifiedModeSettingsView;
  /** Opt-in Overnight SDFT QLoRA configuration (`H2.2`). */
  sdft?: SdftConfigSettingsView;
}

export type LocalEnginePreference = "auto" | "llama-server" | "node-llama-cpp";

export interface StrictVerifiedModeSettingsView {
  enabled: boolean;
  conformalAlpha: number;
  enableHiddenStateProbe: boolean;
  calibrationPath: string;
  hiddenStateProbeUrl: string;
}

export interface SdftConfigSettingsView {
  enabled: boolean;
  minSamples: number;
  minIdleMinutes: number;
  maxGpuTempC: number;
}

export interface SdftEpochSummaryView {
  epochId: string;
  parentEpochId: string | null;
  createdAtIso: string;
  baseModelId: string;
  adapterPath: string;
  sampleCount: number;
  status: string;
  taintCleanVerified: boolean;
  domainScorePct: number;
  coreScorePct: number;
}

export interface SdftStatusBridgeView {
  enabled: boolean;
  running: boolean;
  minSamples: number;
  minIdleMinutes: number;
  maxGpuTempC: number;
  activeEpochId: string | null;
  activeAdapterPath: string | null;
  activeAdapterVerified: boolean;
  epochCount: number;
  epochs: SdftEpochSummaryView[];
  lastCheck: {
    attempted: boolean;
    ranTrainer: boolean;
    allowed: boolean;
    reason: string;
    failedChecks: string[];
    cleanSampleCount: number;
    skippedTaintedCount: number;
    checkedAt: string;
  } | null;
}

export interface ConformalStatusBridgeView {
  enabled: boolean;
  conformalAlpha: number;
  enableHiddenStateProbe: boolean;
  calibrationPath: string;
  hiddenStateProbeUrl: string;
  calibrationLoaded: boolean;
  profiles: {
    modelTier: string;
    alpha: number;
    threshold: number;
    sampleCount: number;
    calibratedAt: string;
  }[];
}

export interface SkillEvolutionStatusBridgeView {
  available: boolean;
  autoSynthesisPaused: boolean;
  pauseReason: string | null;
  keyId: string | null;
  publicKeyFingerprintSha256: string | null;
  generationCount: number;
  activeSkills: number;
  generations: {
    skillId: string;
    slug: string;
    generation: number;
    version: number;
    admittedAt: string;
    active: boolean;
  }[];
}

export interface McpPinStatusBridgeView {
  lockfileMode: "tofu" | "strict";
  pinnedServerCount: number;
  pinnedToolCount: number;
  servers: {
    serverId: string;
    toolCount: number;
    pinnedAt: string | null;
    hasPendingDrift: boolean;
    pendingDriftSummary: string | null;
  }[];
}

export interface AutobiographicalMemoryBridgeView {
  schema: string;
  generatedAt: string;
  counts: {
    episodic: number;
    pattern: number;
    semantic: number;
    stateResponsive: number;
  };
  personaSnapshotPresent: boolean;
  personaHashSha256: string | null;
  markdownPreview: string;
}

export interface PersonaSnapshotBridgeView {
  snapshot: Record<string, unknown>;
  snapshotHashSha256: string;
  capturedAt: string;
}

export interface PersonaSnapshotVerifyBridgeView {
  ok: boolean;
  reason: string;
  snapshotHashSha256?: string;
}

export interface InnerThoughtsStatusBridgeView {
  available: boolean;
  thoughtCount: number;
  pendingBreakpointCount: number;
  recentThoughts: {
    id: string;
    category: string;
    level: number;
    channel: string;
    status: string;
    rationale: string;
    createdAtMs: number;
  }[];
}

export interface OfflineSettingsView {
  online: boolean;
  mode: "normal" | "offline_reduced";
  forced: boolean;
  autoDetect: boolean;
  queuedJobs: number;
  lastCheckedAt: string | null;
  /** What the last connectivity check found; null before one has run. */
  reachable: boolean | null;
  reason: string | null;
}

export type {
  SyncActiveCodeView,
  SyncPairedPeerView,
  SyncPendingIncomingView,
  SyncPendingOutgoingView,
  SyncRunResultView,
  SyncSettingsSummaryView,
};

export interface DreamingJournalEntryView extends DreamingJournalEntry {
  /** Current text of the referenced memory when still present and not excluded. */
  liveMemoryText?: string | null;
}

export interface DreamingStatusView {
  enabled: boolean;
  localOnly: true;
  running: boolean;
  lastCheckedAt: string | null;
  lastReport: DreamingReport | null;
}

export interface ConnectorSinglePatch {
  enabled?: boolean;
  scopeConfirmed?: boolean;
  sources?: string[];
  approvedRoots?: string[];
}

export type ConnectorsSettingsPatch = Partial<Record<ConnectorConfigKey, ConnectorSinglePatch>>;

export type ListenerTargetId = "localApi" | "mcpServer" | "a2a" | "wyoming";

export interface ListenerStatusView {
  enabled: boolean;
  running: boolean;
  host: string;
  port: number;
  baseUrl: string | null;
  hasToken: boolean;
  lanOptIn?: boolean;
  error: string | null;
}

export interface ListenersSettingsView {
  localApi: ListenerStatusView & {
    allowedNamespaces: string[];
    allowedVisibilities: ("public" | "shared" | "private")[];
  };
  mcpServer: ListenerStatusView & {
    transport: "http" | "stdio";
    allowedNamespaces: string[];
    allowedVisibilities: ("public" | "shared" | "private")[];
  };
  a2a: ListenerStatusView & {
    allowPublicRelay: boolean;
  };
  wyoming: ListenerStatusView;
}

export interface ListenersSettingsPatch {
  localApi?: Partial<{
    enabled: boolean;
    host: string;
    port: number;
    allowedNamespaces: string[];
    allowedVisibilities: ("public" | "shared" | "private")[];
  }>;
  mcpServer?: Partial<{
    enabled: boolean;
    transport: "http" | "stdio";
    host: string;
    port: number;
    allowedNamespaces: string[];
    allowedVisibilities: ("public" | "shared" | "private")[];
  }>;
  a2a?: Partial<{
    enabled: boolean;
    lanOptIn: boolean;
    host: string;
    port: number;
  }>;
  wyoming?: Partial<{
    enabled: boolean;
    lanOptIn: boolean;
    host: string;
    port: number;
  }>;
  sync?: Partial<{
    enabled: boolean;
    lanOptIn: boolean;
    host: string;
    port: number;
  }>;
}

export interface BootstrapComponentView {
  ready: boolean;
  detail: string;
}

export interface BootstrapStatusView {
  voice: BootstrapComponentView;
  ocr: BootstrapComponentView;
  launcher: BootstrapComponentView;
  browserBridge: BootstrapComponentView;
}

export interface HardwareRecommendationView {
  gpuName: string | null;
  totalVramGb: number;
  freeVramGb: number;
  systemRamGb: number;
  cpuThreads: number;
  memoryBandwidthGbps: number | null;
  recommendedTier: "small" | "standard" | "large" | "xl";
  quantization: string;
  contextSize: number;
  leanMemory: boolean;
  reason: string;
  friendlyReason?: string;
}

export interface PolicyAuditSummaryView {
  ok: boolean;
  counts: { critical: number; warning: number; info: number };
  findings: { code: string; severity: string; subject: string; message: string; remediation: string }[];
}

/** One of the user's calendars, as the panel shows it. */
export interface CalendarView {
  name: string;
  /** A file's path, or for a feed only which site it is on. */
  where: string;
}

/** One of the user's other machines, as the panel shows it. */
export interface MachineView {
  id: string;
  name: string;
  host: string;
  port: number;
  user: string;
  lookWithoutAsking: boolean;
}

/** One discovered tool on a connected MCP server, shown in Settings. */
export interface McpToolSummaryView {
  name: string;
  description?: string;
  readOnly: boolean;
  destructive: boolean;
}

/** One configured external MCP server as shown in Settings (secret header/env values omitted). */
export interface McpServerView {
  id: string;
  name: string;
  transport: "stdio" | "http";
  enabled: boolean;
  target: string;
  headerKeys: string[];
  envKeys: string[];
  readOnlyAutoAllow: boolean;
  alwaysOffer: boolean;
  connected: boolean;
  toolCount: number;
  tools: McpToolSummaryView[];
  error: string | null;
  /** Refused because its tools changed since they were pinned: what changed, to approve or not. */
  pendingChange?: { fingerprint: string; summary: string };
}

/** Form payload submitted from Settings to add a new external MCP server. */
export interface McpServerAddRequest {
  id: string;
  name?: string;
  transport: "stdio" | "http";
  command?: string;
  args?: string[];
  cwd?: string;
  env?: Record<string, string>;
  url?: string;
  headers?: Record<string, string>;
  readOnlyAutoAllow?: boolean;
  alwaysOffer?: boolean;
}

/** Editable companion character & persona state shown in Settings. */
export interface CharacterSettingsView {
  userAddress: string;
  displayName: string;
  greetingStyle: string;
  traits: string[];
  speakInThirdPerson: boolean;
  bio: string;
  source: "default" | "custom" | "bundle" | "card";
  sourceName: string;
  untrusted?: boolean;
  /** The model that came with the app is the one shown: only she has pictures here. */
  bundledLook?: boolean;
  characterBundle: string | null;
  /**
   * A persona read from another agent's SOUL.md, shown for the owner to read. None of it is
   * in use; the owner adopts any of it by typing it into the fields above.
   */
  importedPersona: {
    from: "openclaw" | "hermes";
    importedAt: string;
    displayName: string;
    userAddress?: string;
    greetingStyle: string;
    traits: string[];
    speakInThirdPerson: boolean;
    bio: string;
  } | null;
}

/** Local `llama-server` + `mmproj` native vision status shown in Settings. */
export type GroundingTierSetting = "brain-mmproj-2pass" | "gta1-7b" | "ui-tars-1.5-7b";

export interface VisionSidecarView {
  nativeVision: boolean;
  groundingTier?: GroundingTierSetting;
  llamaServerPath: string;
  visionEndpoint: string;
  available: boolean;
  mode: "managed-sidecar" | "loopback-endpoint" | "unavailable";
  mmprojReady: boolean;
  mmprojFileName: string | null;
  mmprojSizeBytes: number | null;
  /** True when currently using a legacy brain projector and a lighter dedicated vision pair is available. */
  upgradeAvailable?: boolean;
  upgradeLabel?: string | null;
  upgradeBytes?: number | null;
  binaryFound: boolean;
  reason: string;
}

/** Optional OpenAI-compatible inference backend view shown in Settings (secret key redacted). */
export interface InferenceSettingsView {
  provider: InferenceProvider;
  preset: OpenAiServerPreset;
  localEngine?: LocalEnginePreference;
  executionEngineProfile?: ExecutionEngineProfileIdView;
  baseUrl: string;
  model: string;
  hasApiKey: boolean;
  scope: InferenceScope;
  host: string | null;
  leavesMachine: boolean;
  label: string;
}

/** One kept backup on a remote machine, as the Settings rollback drawer shows it. */
export interface RemoteBackupView {
  id: string;
  path: string;
  at: string;
  bytes: number;
}

/** A machine that answered, waiting for the user to say its fingerprint is the right one. */
export interface MachineFound {
  /** Handed back to add the machine; the page never holds the keys themselves. */
  ticket: string;
  fingerprints: string[];
}

/**
 * The name and password the user's other devices sign in with, as far as a page may
 * know of them: whether they are set, the name, and when they were last changed. Never
 * the password or anything made from it.
 */
export interface StationAccountView {
  set: boolean;
  username: string | null;
  changedAt: string | null;
  /** A paired device asked for the password to be reset, and the user has not yet answered. */
  resetAsked: { device: string; at: string } | null;
}

/** The station for the user's other devices, as the panel shows it. */
export interface StationView {
  on: boolean;
  port: number;
  /** Where another device finds her, for example https://192.168.1.20:47821 */
  addresses: string[];
  /** The certificate's fingerprint, to compare with what the other device shows. */
  fingerprint: string | null;
  devices: { id: string; name: string; pairedAt: string; lastSeenAt: string | null }[];
  /**
   * A firewall running on this PC ("ufw", "firewalld", "windows-defender"), or null.
   * With one on, other devices cannot reach her until her port is allowed through it.
   */
  firewall: string | null;
  /** Host OS platform ("win32", "linux", "darwin") for firewall hint formatting. */
  platform?: string;
  /** The single mission currently pinned for paired devices, if any. */
  pinnedMission?: { id: string; title: string; state: string; done: number; total: number } | null;
  /** Open missions that may be pinned to paired devices from the PC. */
  openMissions?: { id: string; title: string; state: string; pinned: boolean }[];
}

export interface ExpressiveGpuTtsSettingsView {
  enabled: boolean;
  userConsented: boolean;
  mode: ExpressiveGpuTtsMode;
  engine: ExpressiveGpuTtsEngine;
  endpointUrl: string;
  pinnedCertSha256: string;
  /** True when a sealed write-only authToken is stored (the raw token is never returned to Settings). */
  hasAuthToken: boolean;
}

export interface ExpressiveGpuTtsSettingsPatch {
  enabled?: boolean;
  userConsented?: boolean;
  mode?: ExpressiveGpuTtsMode | "local_gpu" | "pinned_lan_https";
  engine?: ExpressiveGpuTtsEngine;
  endpointUrl?: string;
  pinnedCertSha256?: string;
  /** Write-only auth token: non-empty updates sealed secret; omitted/blank preserves unless clearAuthToken is true. */
  authToken?: string;
  clearAuthToken?: boolean;
}

export interface AmbientPresenceSettingsPatch {
  enabled?: boolean;
  homeAssistantUrl?: string;
  /** Write-only HA long-lived token: non-empty updates sealed secret; blank preserves unless clearHomeAssistantToken is true. */
  homeAssistantToken?: string;
  clearHomeAssistantToken?: boolean;
  certSha256?: string;
  scenes?: {
    welcome_home?: string;
    focus?: string;
    gaming?: string;
    away?: string;
  };
  debounceMs?: number;
  hysteresisMs?: number;
}

export interface LiveConnectorsBridge {
  status(): Promise<unknown>;
  configure(req: Record<string, unknown>): Promise<unknown>;
  emailQuery(req: Record<string, unknown>): Promise<unknown>;
  emailCreateDraft(req: Record<string, unknown>): Promise<unknown>;
  caldavUpcoming(req?: Record<string, unknown>): Promise<unknown>;
  githubTriage(req: Record<string, unknown>): Promise<unknown>;
  vaultIndex(req?: Record<string, unknown>): Promise<unknown>;
  vaultSearch(req: Record<string, unknown>): Promise<unknown>;
  vaultClear(): Promise<unknown>;
}

/** A change from the panel: any subset of what can be changed. */
export interface SettingsPatch {
  brain?: string;
  language?: LanguageCode;
  voice?: { engine: "full" | "light"; design: string };
  expressiveGpuTts?: ExpressiveGpuTtsSettingsPatch;
  ambientPresence?: AmbientPresenceSettingsPatch;
  speed?: number;
  speak?: "when-spoken-to" | "always" | "never";
  alwaysListening?: boolean;
  needsName?: boolean;
  otherNames?: string[];
  lookWithoutAsking?: boolean;
  nativeVision?: boolean;
  groundingTier?: GroundingTierSetting;
  llamaServerPath?: string;
  visionEndpoint?: string;
  handsOff?: boolean;
  keepConversations?: boolean;
  doNotDisturb?: boolean;
  presenceLockOnAway?: boolean;
  morningBriefing?: boolean;
  startAtLogin?: boolean;
  idleUnloadMinutes?: number;
  thinkingTokens?: number;
  yieldToGames?: boolean;
  quietInGames?: boolean;
  leanMemory?: boolean;
  fittingTools?: boolean;
  keepTraces?: boolean;
  searxngUrl?: string;
  /** A new key, or an empty string to remove the one that is set. */
  braveApiKey?: string;
  braveMonthlyLimit?: number;
  workInPrograms?: boolean;
  watch?: boolean;
  watchSkip?: string[];
  hearPc?: boolean;
  readNotices?: boolean;
  noticesSkip?: string[];
  headsUpMinutes?: number;
  station?: boolean;
  pingPhone?: boolean;
  onboardingComplete?: boolean;
  advancedSettings?: boolean;
  appearance?: Appearance;
  textSize?: TextSize;
  windowMode?: "floating" | "solid-docked";
  lowPowerStage?: boolean;
  stageFullFrameRate?: boolean;
  webcamPresence?: boolean;
  hologramMode?: boolean;
  windowPerching?: boolean;
  goWhereSheWorks?: boolean;
  liveSubtitles?: Partial<LiveSubtitlesConfig>;
  selfRepair?: { enabled?: boolean; maxAttempts?: number };
  tacticalOfficer?: TacticalOfficerSettingsPatch;
  windowsAgentPlatform?: WindowsAgentPlatformSettingsPatch;
  hotkeys?: Partial<{
    pushToTalk: string;
    summonHide: string;
    clickThrough: string;
    markSelection: string;
    dismissMarks: string;
  }>;
  theseTwo?: { keepAccessibilityOn?: boolean };
  character?: Partial<{
    userAddress: string;
    displayName: string;
    greetingStyle: string;
    traits: string[];
    speakInThirdPerson: boolean;
    bio: string;
  }>;
  companion?: Partial<{ agencyMode: AgencyMode }>;
  /** Throws away a SOUL.md persona held from an import. */
  discardImportedPersona?: true;
  inference?: Partial<{
    provider: InferenceProvider;
    preset: OpenAiServerPreset;
    localEngine: LocalEnginePreference;
    executionEngineProfile: ExecutionEngineProfileIdView;
    baseUrl: string;
    model: string;
    /** A new Bearer key, or an empty string `""` to clear the saved key. */
    apiKey: string;
  }>;
  voiceStreamingCascade?: boolean;
  voiceOmniAudioEar?: boolean;
  voiceTalkerReasoner?: boolean;
  stageOculesicsGaze?: boolean;
  stageNeuralFaceGesture?: boolean;
  stageAudio2FaceEndpoint?: string;
  stageGestureLsmEndpoint?: string;
  strictVerifiedMode?: Partial<StrictVerifiedModeSettingsView>;
  sdft?: Partial<SdftConfigSettingsView>;
  tier10?: Partial<Tier10Settings>;
  listeners?: ListenersSettingsPatch;
  connectors?: ConnectorsSettingsPatch;
  offline?: Partial<{
    forced: boolean;
    autoDetect: boolean;
  }>;
  hardware?: HardwareBudgetSettingsPatch;
}

export type SettingsPage = "learned" | "actions" | "self-check";

/** What the settings page may ask the app to do. */
export interface DailyRitualsStatusView {
  config: DailyRitualsConfig;
  scrapbook: ScrapbookEntry[];
  daysTogether: number;
  openLoopsCount: number;
}

/** Who wrote each part of a saved story (C1); the names are `ProvenanceClass` names. */
export interface StoryProvenanceView {
  /** `owner_direct` once he typed or edited it. */
  goal: "agent_inferred" | "owner_direct";
  /** Present only with fix words, which are only ever his. */
  fix?: "owner_direct";
  hard: "outside_tainted";
  steps: "passive_os_event";
  evidence: "passive_os_event";
  ownerApprovedAt: string;
  ownerCorrectedAt?: string;
}

/** A settings row for one saved story, with no match key; or one that could not be read (D-7). */
export type StoryView =
  | {
      kind: "story";
      id: string;
      savedAt: string;
      goal: string;
      hard: { items: StoryErrorItemView[]; redForMs: number; failedRuns: number };
      /** His words only; null when what fixed it was not recorded. */
      fix: string | null;
      steps: StoryStepView[];
      evidence: StoryEvidenceView;
      callbacksOff: boolean;
      callbacks: { at: string; watchId: string; run: string }[];
      provenance: StoryProvenanceView;
      /** The words for when it comes back. */
      when: string;
      /** The line her card would show for it now. */
      line: string;
    }
  | { kind: "unreadable"; id: string; line: string };

export interface DailyRitualsSettingsPatch {
  morningHelloEnabled?: boolean;
  eodWrapUpEnabled?: boolean;
  milestoneCallbacksEnabled?: boolean;
  gameLullBanterEnabled?: boolean;
  morningStartHour?: number;
  morningEndHour?: number;
  eodStartHour?: number;
  eodEndHour?: number;
}

export interface CommunityAnpackInstallView {
  ok: boolean;
  canceled?: boolean;
  packName: string | null;
  kind: string | null;
  installedDir: string | null;
  untrusted: boolean;
  autoApplyAllowed: boolean;
  enabledByDefault: boolean;
  violations: string[];
}

export interface SettingsBridge {
  load(): Promise<SettingsView>;
  save(patch: SettingsPatch): Promise<SettingsView>;
  /** Opens one of her readable pages. */
  open(page: SettingsPage): void;
  /** Asks (with a confirmation) to erase past conversations; resolves with the fresh view. */
  forgetConversations(): Promise<SettingsView>;
  /** The records of her last replies, newest first, worded for showing. */
  traces(): Promise<ShownTrace[]>;
  /** Starts pairing a device: a six-digit code to type on it and the QR codes that carry it, good for five minutes. */
  pairDevice(): Promise<PairingView>;
  /** Pins one mission (or null to unpin) to paired devices from the PC. */
  pinMission(id: string | null): Promise<SettingsView>;
  /** Takes a paired device's access away. */
  forgetDevice(id: string): Promise<SettingsView>;
  /**
   * Sets the name and password the other devices sign in with. Every device is signed
   * out. Resolves with why not, in plain words, when the name or password will not do.
   */
  setStationAccount(
    username: string,
    password: string,
  ): Promise<{ ok: true; view: SettingsView } | { ok: false; why: string }>;
  /** Puts away the note that a device asked for a password reset. */
  dismissReset(): Promise<SettingsView>;
  /** Adds one of the user's calendars for her to read: a file's full path or a feed's address. */
  addCalendar(calendar: {
    name: string;
    source: string;
  }): Promise<{ ok: true; view: SettingsView } | { ok: false; why: string }>;
  /** Takes a calendar off her list. The calendar itself is not touched. */
  removeCalendar(name: string): Promise<SettingsView>;
  /** Looks for a machine and returns its fingerprints for the user to compare. */
  findMachine(machine: {
    name: string;
    host: string;
    port: number;
    user: string;
  }): Promise<MachineFound>;
  /** Adds the machine found, now that the user has confirmed its fingerprint. */
  addMachine(ticket: string): Promise<SettingsView>;
  /** Lets her key in using the machine's password, typed into the desktop's own window. */
  letInMachine(id: string): Promise<{ ok: boolean; why: string }>;
  /** Copies her public key for a machine, for pasting into it by hand. */
  copyMachineKey(id: string): Promise<void>;
  testMachine(id: string): Promise<{ ok: boolean; why: string }>;
  setMachineLook(id: string, on: boolean): Promise<SettingsView>;
  /** Lists kept backups on a machine, newest first. */
  listMachineBackups(id: string): Promise<RemoteBackupView[]>;
  /** Shows what restoring a backup changes, asks confirmation, and puts it back. */
  restoreMachineBackup(
    machineId: string,
    backupId: string,
  ): Promise<{ restored: boolean; keptNew: string | null }>;
  /** Asks (with a confirmation) to forget a machine; resolves with the fresh view. */
  removeMachine(id: string): Promise<SettingsView>;
  /** Adds an external MCP server, persists it, and attempts to connect and discover its tools. */
  addMcpServer(
    server: McpServerAddRequest,
  ): Promise<{ ok: true; view: SettingsView; warning?: string } | { ok: false; why: string }>;
  /** Removes an external MCP server and disconnects it. */
  removeMcpServer(id: string): Promise<SettingsView>;
  /**
   * Enables or disables an external MCP server without deleting its config. `note` says when
   * it was enabled but waits to connect (a remote server while offline).
   */
  toggleMcpServer(
    id: string,
    enabled: boolean,
  ): Promise<{ ok: boolean; view: SettingsView; error?: string; note?: string }>;
  /** Toggles whether read-only tools on an MCP server may run without confirmation before outside text is read. */
  setMcpReadOnlyAuto(id: string, on: boolean): Promise<SettingsView>;
  setMcpAlwaysOffer(id: string, on: boolean): Promise<SettingsView>;
  /** Reconnects an external MCP server and refreshes its tool list. */
  reconnectMcpServer(id: string): Promise<{ ok: boolean; view: SettingsView; error?: string }>;
  /** Pins the changed tools a refused MCP server offers, if they are the ones shown, and connects it. */
  /**
   * Every plugin with the connections it asks for, what it can reach and whether that is
   * approved. A saved token is never in it: only whether one is saved.
   */
  pluginConnections(): Promise<PluginConnectionsReply>;
  /** Saves one connection (address, and a token if typed). Approves nothing. */
  savePluginConnection(input: PluginConnectionSaveInput): Promise<PluginConnectionsReply>;
  /** Removes one connection and the token saved with it. */
  removePluginConnection(ref: PluginConnectionRef): Promise<PluginConnectionsReply>;
  /** Opens one connection to the address and closes it; nothing is sent, no token is used. */
  testPluginConnection(ref: PluginConnectionRef): Promise<PluginConnectionsReply>;
  /** Approves a plugin for exactly what the page showed (`fingerprint` names it). */
  approvePlugin(pluginId: string, fingerprint: string): Promise<PluginConnectionsReply>;
  /** Takes a plugin's approval away; its connections are kept. */
  turnOffPlugin(pluginId: string): Promise<PluginConnectionsReply>;
  approveMcpDrift(
    id: string,
    fingerprint: string,
  ): Promise<{ ok: boolean; view: SettingsView; error?: string }>;
  /** Opens a file picker to import a Character Card (.json or .png) and applies its persona. */
  importPersonaCard(): Promise<
    { ok: true; canceled: false; view: SettingsView; name: string } | { ok: false; canceled: boolean; error?: string }
  >;
  /** Opens a file picker for a `.bundle` character pack and binds its 3D avatar, persona, and voice. */
  loadCharacterBundle(): Promise<
    { ok: true; canceled: false; view: SettingsView; name: string } | { ok: false; canceled: boolean; error?: string }
  >;
  /** Resets persona fields back to default Astra Navi / Captain. */
  resetCharacter(): Promise<SettingsView>;
  /** Downloads the matching `mmproj-F16.gguf` vision projector for the selected brain tier. */
  downloadVisionMmproj(): Promise<
    { ok: true; view: SettingsView; path: string } | { ok: false; view: SettingsView; error: string }
  >;
  /** Lists all long-term memories with provenance ("why do you remember this?") and ownership stats. */
  listMemories(): Promise<MemoryManagerSnapshot>;
  /** Adds a new memory note directly from Settings. */
  addMemory(input: {
    kind: MemoryKind;
    text: string;
    pinned?: boolean;
  }): Promise<{ ok: true; snapshot: MemoryManagerSnapshot; view: SettingsView } | { ok: false; error: string }>;
  /** Corrects/edits an existing memory note's text, kind, or topic/skill points. */
  updateMemory(input: {
    id: string;
    text: string;
    kind?: MemoryKind;
    points?: string[];
  }): Promise<{ ok: true; snapshot: MemoryManagerSnapshot; view: SettingsView } | { ok: false; error: string }>;
  /** Pins or unpins a memory so pinned notes stay at the top of her working prompt. */
  pinMemory(
    id: string,
    pinned: boolean,
  ): Promise<{ ok: true; snapshot: MemoryManagerSnapshot; view: SettingsView } | { ok: false; error: string }>;
  /** Forgets (deletes) one stored memory by ID. */
  forgetMemory(
    id: string,
  ): Promise<{ ok: true; snapshot: MemoryManagerSnapshot; view: SettingsView } | { ok: false; error: string }>;
  /**
   * Settles a note marked "needs your review": `keep` this one (the notes it disagrees with
   * are set aside) or keep `both` (not asked again unless one is edited). Correcting the note
   * with `updateMemory` settles it too.
   */
  resolveMemoryReview(input: {
    id: string;
    choice: "keep" | "both";
  }): Promise<
    { ok: true; snapshot: MemoryManagerSnapshot; view: SettingsView } | { ok: false; error: string }
  >;
  /**
   * Brings a set-aside note (`MemoryManagerSnapshot.setAside`) back as it was; it and the note
   * that replaced it both stand from then on.
   */
  restoreSetAsideMemory(
    id: string,
  ): Promise<
    { ok: true; snapshot: MemoryManagerSnapshot; view: SettingsView } | { ok: false; error: string }
  >;
  /** Probes `/models` on an OpenAI-compatible endpoint to verify connectivity and discover models. */
  testInferenceBackend(input: { baseUrl: string; apiKey?: string }): Promise<OpenAiProbeResult>;
  /** Probes local GPU/VRAM/RAM and recommends the optimal brain tier & quantization. */
  hardwareProfile(force?: boolean): Promise<HardwareRecommendationView>;
  /** Reads a bundled voice sample wav as a base64 data URI, or null if missing. */
  previewVoice(name: string): Promise<string | null>;
  /** Teaches her a word; refuses with the reason on the page. Returns the view holding it. */
  addVocabulary(candidate: VocabularyCandidate): Promise<SettingsView>;
  /** Makes her forget a word he taught, by id. */
  forgetVocabulary(id: string): Promise<SettingsView>;
  /** Her saying a taught word (Listen), as a WAV data address; null when no voice is loaded. */
  sayVocabulary(id: string): Promise<string | null>;
  /** The saved lessons, newest last. */
  listLessons(): Promise<Lesson[]>;
  /**
   * The lesson as saving it would store it (an edit when `id` is given): every save guard run,
   * its text cleaned and its folder the real one. Writes nothing; refuses with the save's reason.
   */
  reviewLesson(draft: LessonDraft, id?: string): Promise<LessonDraft>;
  /** Stores a lesson he reviewed (an edit when `id` is given); refuses with the reason. */
  saveLesson(draft: LessonDraft, id?: string): Promise<Lesson[]>;
  /** Each asks him once, and changes nothing on a no. Return the lessons as they now stand. */
  deleteLesson(id: string): Promise<Lesson[]>;
  resetLesson(id: string): Promise<Lesson[]>;
  deleteAllLessons(): Promise<Lesson[]>;
  /** Starts a practice; when it did not start, says why. */
  practiseLesson(
    id: string,
  ): Promise<{ started: true; attemptNumber: number } | { started: false; reason: string }>;
  /** The system folder picker; null when he cancels. */
  pickLessonFolder(): Promise<string | null>;
  /** Switches to (and triggers download/load of) a brain tier from the onboarding wizard. */
  downloadBrain(tier: string): Promise<SettingsView>;
  /** The user's yes to fetching the recall model from Hugging Face; starts the download. */
  allowRecallModel(): Promise<SettingsView>;
  /** The user's yes to fetching one helper model from Hugging Face; starts the download. */
  allowHelperModel(key: string): Promise<SettingsView>;
  /** Where "Faster replies" stands, after `change` when one is given; null while she is not running. */
  fasterReplies(change?: FasterRepliesChange): Promise<FasterRepliesView | null>;
  /** Runs a cross-platform optional setup task and returns updated service statuses. */
  runBootstrap(
    task: "voice" | "ocr" | "launcher" | "browser-bridge" | "all",
  ): Promise<{ ok: boolean; summary: string[]; status: BootstrapStatusView }>;
  /** Runs static security policy audit against current config & standing orders. */
  runPolicyAudit(): Promise<PolicyAuditSummaryView>;
  /** Builds a redacted diagnostics bundle (no chat history/memory/secrets) and reveals it in the file manager. */
  exportSupportBundle(): Promise<SupportBundleResultView>;
  checkUpdates(): Promise<UpdateCheckResult>;
  clearSafeMode(): Promise<SettingsView>;
  dismissRestoreMixedStateWarning(): Promise<SettingsView>;
  exportProfileBackup(input: { passphrase: string }): Promise<ProfileBackupActionResult>;
  importProfileBackup(input: { passphrase: string }): Promise<ProfileRestoreActionResult>;
  getEncryptionStatus(): Promise<EncryptionRecoveryStatusView>;
  retryKeyringUnlock(): Promise<
    | { ok: true; status: EncryptionRecoveryStatusView }
    | { ok: false; error: string; status: EncryptionRecoveryStatusView }
  >;
  recoverEncryption(input: {
    recoveryKey?: string;
    recoveryPassphrase?: string;
    /** Protects the recovered key when the computer has no usable keyring (required then). */
    newPassphrase?: string;
  }): Promise<
    | {
        ok: true;
        method: "recovery-key" | "recovery-envelope" | "passphrase" | "slip39";
        reboundToKeyring: boolean;
        /** The new passphrase now opens her data (she is started with it from now on). */
        passphraseSet?: boolean;
        status: EncryptionRecoveryStatusView;
        /** Files that no longer opened and were set aside, and what to do about each. */
        setAside?: { name: string; why: string }[];
      }
    | { ok: false; error: string }
  >;
  quarantineLockedData(input: { confirmText: string }): Promise<
    | { ok: true; quarantineDir: string | null; movedFiles: string[] }
    | { ok: false; error: string }
  >;
  /** Makes a new recovery key (the previous one stops working), pending until acknowledged. */
  revealRecoveryKey(): Promise<{ ok: true; recoveryKey: string } | { ok: false; error: string }>;
  takePendingRecoveryKey(): Promise<
    { ok: true; recoveryKey: string } | { ok: false; error: string }
  >;
  acknowledgeRecoveryKey(input: {
    recoveryKey: string;
  }): Promise<{ ok: true; status: EncryptionRecoveryStatusView } | { ok: false; error: string }>;
  setRecoveryPassphrase(input: { passphrase: string }): Promise<
    | { ok: true; status: EncryptionRecoveryStatusView }
    | { ok: false; error: string }
  >;
  checkDiskSpace(tier: string): Promise<DiskSpaceCheckView>;
  downloadStatus(): Promise<ModelDownloadStatusView>;
  pauseBrainDownload(): Promise<ModelDownloadStatusView>;
  resumeBrainDownload(): Promise<ModelDownloadStatusView>;
  previewAvatarWindow(): void;
  importAvatarModel(): void;
  onDownloadProgress(listener: (status: ModelDownloadStatusView) => void): void;
  onWebcamStatus?(listener: (status: WebcamPresenceStatus) => void): void;
  onPerchStatus?(listener: (status: PerchStatus) => void): void;
  onSubtitlesStatus?(listener: (status: LiveSubtitlesStatus) => void): void;
  onTacticalStatus?(listener: (status: TacticalOfficerStatus) => void): void;
  generateTacticalGsiToken?(): Promise<
    { ok: true; token: string; view: SettingsView } | { ok: false; error: string }
  >;
  clearTacticalGsiToken?(): Promise<SettingsView>;
  previewTacticalGsiConfig?(
    game: "cs2" | "dota2",
  ): Promise<{ ok: true; config: TacticalGsiConfigResult } | { ok: false; error: string }>;
  saveTacticalGsiConfig?(
    game: "cs2" | "dota2",
  ): Promise<
    { ok: true; path: string; canceled: false } | { ok: false; canceled: boolean; error?: string }
  >;
  generateListenerToken(
    listener: ListenerTargetId,
  ): Promise<{ ok: true; token: string; view: SettingsView } | { ok: false; error: string }>;
  clearListenerToken(listener: ListenerTargetId): Promise<SettingsView>;
  listConnectors(): Promise<ConnectorStatusView[]>;
  getConnectorScope(kind: ConnectorKind | string): Promise<ConnectorScopePrompt>;
  enableConnector(input: {
    kind: ConnectorKind | string;
    scopePromptConfirmed: boolean;
    sources?: string[];
    approvedRoots?: string[];
  }): Promise<{ ok: true; connector: ConnectorStatusView; view: SettingsView } | { ok: false; error: string }>;
  disableConnector(
    kind: ConnectorKind | string,
  ): Promise<{ ok: true; connector: ConnectorStatusView; view: SettingsView } | { ok: false; error: string }>;
  ingestConnector(
    kind: ConnectorKind | string,
  ): Promise<{ ok: true; result: ConnectorIngestResult } | { ok: false; error: string }>;
  clearScreenTimeline(): Promise<{ ok: true; view: SettingsView }>;
  runDreamingNow(): Promise<
    { ok: true; report: DreamingReport; view: SettingsView } | { ok: false; error: string }
  >;
  listDreamingJournal?(options?: { limit?: number; kind?: string }): Promise<DreamingJournalEntryView[]>;
  forgetDreamingJournalEntry?(entryId: string): Promise<
    | { ok: true; entry: DreamingJournalEntryView; tombstoned: boolean; view: SettingsView }
    | { ok: false; error: string }
  >;
  restoreDreamingJournalEntry?(entryId: string): Promise<
    { ok: true; entry: DreamingJournalEntryView; view: SettingsView } | { ok: false; error: string }
  >;
  listSkills(): Promise<SkillIndexEntry[]>;
  checkConnectivity(): Promise<{ state: OfflineSettingsView; view: SettingsView }>;
  replayOfflineOutbox(): Promise<{
    replayed: number;
    failed: number;
    remaining: number;
    skippedOffline: boolean;
    view: SettingsView;
  }>;
  previewMigration(input: {
    from: MigrationSourceKind;
    sourceDir?: string;
  }): Promise<{ ok: true; report: MigrationImportReport } | { ok: false; error: string }>;
  applyMigration(input: {
    from: MigrationSourceKind;
    sourceDir?: string;
    applySoul?: boolean;
    applyMemories?: boolean;
    applyMcpServers?: boolean;
  }): Promise<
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
  >;
  /** Reads current E2E sync status and active/pending pairing state without creating a sync identity. */
  syncStatus(): Promise<SyncSettingsSummaryView>;
  /** Generates a one-time 12-char pairing code on this device (requires `/sync` listener running). */
  syncPairBegin(): Promise<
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
  >;
  /** Closes an open pairing code window and cancels any pending incoming confirmation. */
  syncPairCancel(): Promise<
    { ok: true; cancelled: boolean; view: SettingsView } | { ok: false; error: string }
  >;
  /** Confirms a pending incoming peer after verifying its Ed25519 fingerprint. */
  syncPairConfirmIncoming(input: {
    nodeId: string;
  }): Promise<
    | {
        ok: true;
        status: "paired" | "awaiting_peer";
        peer?: { nodeId: string; label: string; endpoint: string; fingerprint: string };
        view: SettingsView;
      }
    | { ok: false; error: string }
  >;
  /** Explicitly rejects a pending incoming peer without pinning anything. */
  syncPairRejectIncoming(input?: {
    nodeId?: string;
  }): Promise<{ ok: true; rejected: boolean; view: SettingsView } | { ok: false; error: string }>;
  /** Step 1 of joining a peer: verifies code & peer signature and returns peer fingerprint for confirmation. */
  syncPairJoinStart(input: {
    endpoint: string;
    code: string;
    label?: string;
  }): Promise<
    { ok: true; pending: SyncPendingOutgoingView; view: SettingsView } | { ok: false; error: string }
  >;
  /** Step 2 of joining a peer: completes pairing after explicit user fingerprint confirmation. */
  syncPairJoinConfirm(input: {
    ticket: string;
  }): Promise<
    | {
        ok: true;
        peer: { nodeId: string; label: string; endpoint: string; fingerprint: string };
        view: SettingsView;
      }
    | { ok: false; error: string }
  >;
  /** Cancels a pending outgoing join before confirming; pins nothing. */
  syncPairJoinCancel(input?: {
    ticket?: string;
  }): Promise<{ ok: true; cancelled: boolean; view: SettingsView } | { ok: false; error: string }>;
  /** Triggers an immediate manual E2E sync round with all paired peers. */
  syncRunNow(): Promise<
    { ok: true; result: SyncRunResultView; view: SettingsView } | { ok: false; error: string }
  >;
  /** Unpairs/revokes a paired sync peer cleanly on this device. */
  syncUnpairPeer(
    peerId: string,
  ): Promise<{ ok: true; peerId: string; view: SettingsView } | { ok: false; error: string }>;
  /** Receives live push updates when sync pairing or sync status changes. */
  onSyncStatus?(listener: (status: SyncSettingsSummaryView) => void): void;
  /** Receives live push updates when Windows Agent Platform / ODR / Isolated Workspace status changes. */
  onWindowsAgentStatus?(listener: (status: WindowsAgentPlatformStatus) => void): void;
  /** Probes Windows ODR (`odr.exe`), Windows 11 Agent Workspace preview, and cross-OS Isolated Workspace backends. */
  probeWindowsAgentPlatform?(): Promise<
    { ok: true; status: WindowsAgentPlatformStatus; view: SettingsView } | { ok: false; error: string }
  >;
  /** Discovers Windows ODR built-in Agent Connectors via `odr.exe mcp list`. */
  discoverWindowsAgentConnectors?(): Promise<
    { ok: true; status: WindowsAgentPlatformStatus; view: SettingsView } | { ok: false; error: string }
  >;
  /** Approves or revokes one Windows ODR connector by ID (opt-in per connector). */
  setWindowsAgentConnectorApproval?(
    connectorId: string,
    approved: boolean,
  ): Promise<{ ok: true; status: WindowsAgentPlatformStatus; view: SettingsView } | { ok: false; error: string }>;
  /** Builds a non-secret preview of Astra's Windows ODR manifest JSON + MSIX AppExtension snippet. */
  previewWindowsOdrManifest?(): Promise<
    { ok: true; preview: OdrManifestPreviewResult } | { ok: false; error: string }
  >;
  /** Durably exports Astra's Windows ODR manifest JSON outside her private data folder. */
  exportWindowsOdrManifest?(): Promise<
    { ok: true; path: string; bytes: number; canceled: false } | { ok: false; canceled: boolean; error?: string }
  >;
  /** Registers Astra's strictly read-only outbound MCP server in Windows ODR via `odr.exe`. */
  registerWindowsOdrOutbound?(): Promise<
    { ok: true; result: OdrRegistrationActionResult; view: SettingsView } | { ok: false; error: string }
  >;
  /** Unregisters Astra's outbound MCP server from Windows ODR via `odr.exe`. */
  unregisterWindowsOdrOutbound?(): Promise<
    { ok: true; result: OdrRegistrationActionResult; view: SettingsView } | { ok: false; error: string }
  >;
  /** Verifies whether Astra's outbound MCP server is listed in Windows ODR. */
  verifyWindowsOdrOutbound?(): Promise<
    { ok: true; result: OdrRegistrationActionResult; view: SettingsView } | { ok: false; error: string }
  >;
  /** Lists BYO custom brain models (`models.custom.list`). */
  listCustomBrainModels?(): Promise<CustomBrainIpcEnvelope<CustomBrainListResponse, SettingsView>>;
  /** Runs consent-free Hugging Face GGUF preflight inspection (`models.custom.inspectHf`). */
  inspectHfCustomBrainModel?(
    input: CustomBrainInspectHfRequest,
  ): Promise<CustomBrainIpcEnvelope<CustomBrainInspectHfResponse, SettingsView>>;
  /** Downloads a Hugging Face GGUF ONLY after explicit user consent (`userConsented: true`). */
  importHfCustomBrainModel?(
    input: CustomBrainImportHfRequest,
  ): Promise<CustomBrainIpcEnvelope<CustomBrainImportHfResponse, SettingsView>>;
  /** Removes a custom brain entry (and optionally deletes managed HF files). */
  removeCustomBrainModel?(
    input: CustomBrainRemoveRequest,
  ): Promise<CustomBrainIpcEnvelope<CustomBrainRemoveResponse, SettingsView>>;
  /** Binds an existing local `.gguf` file on disk (`models.custom.bindLocal`). */
  bindLocalCustomBrainModel?(
    input: CustomBrainBindLocalRequest,
  ): Promise<CustomBrainIpcEnvelope<CustomBrainBindLocalResponse, SettingsView>>;
  /** Binds an enterprise LAN/HTTPS OpenAI-compatible endpoint (`models.custom.bindEndpoint`). */
  bindEndpointCustomBrainModel?(
    input: CustomBrainBindEndpointRequest,
  ): Promise<CustomBrainIpcEnvelope<CustomBrainBindEndpointResponse, SettingsView>>;
  /** Activates or deactivates (`id: null`) a custom brain model (`models.custom.setActive`). */
  setActiveCustomBrainModel?(
    input: CustomBrainSetActiveRequest,
  ): Promise<CustomBrainIpcEnvelope<CustomBrainSetActiveResponse, SettingsView>>;
  /** Reads or updates `ResourceGovernor` VRAM budget profile & snapshot (`hardware.recommendProfile`). */
  vramBudgetProfile?(
    input?: HardwareRecommendProfileRequest,
  ): Promise<CustomBrainIpcEnvelope<HardwareRecommendProfileResponse, SettingsView>>;
  /** Receives streaming download progress for a consented BYO Hugging Face GGUF import. */
  onCustomBrainDownloadProgress?(
    listener: (progress: CustomBrainDownloadProgressView) => void,
  ): void;
  /** Reads opt-in Daily Rituals config and local-only Shared Scrapbook entries (`S-4`). */
  getDailyRituals?(): Promise<DailyRitualsStatusView>;
  /** Updates opt-in Daily Rituals toggles and windows (`S-4`). */
  configureDailyRituals?(patch: DailyRitualsSettingsPatch): Promise<DailyRitualsStatusView>;
  /** Deletes one Shared Scrapbook entry by ID (`S-4`). */
  deleteScrapbookEntry?(id: string): Promise<{ deleted: boolean; view: DailyRitualsStatusView }>;
  /** Clears the Shared Scrapbook timeline (`S-4`). */
  clearScrapbook?(): Promise<DailyRitualsStatusView>;
  /** His saved stories (C1); `readable` is false while their file can't be opened. */
  listStories(): Promise<{ stories: StoryView[]; readable: boolean }>;
  /** Corrects a story's goal or fix in his words; an empty fix means it wasn't recorded. */
  editStory(id: string, his: { goal?: string; fix?: string }): Promise<{ ok: boolean }>;
  /** Turns a story's callbacks on or off. */
  setStoryCallbacks(id: string, on: boolean): Promise<{ ok: boolean }>;
  /** Deletes one saved story. */
  deleteStory(id: string): Promise<{ deleted: boolean }>;
  /** 1-click atomic "Forget today" across episodic SQLite + FTS5 (`S-2b`). */
  forgetEpisodicToday?(includeRituals?: boolean): Promise<{ deleted: number; sinceIso: string }>;
  /** 1-click atomic "Forget last hour" across episodic SQLite + FTS5 (`S-2b`). */
  forgetEpisodicLastHour?(includeRituals?: boolean): Promise<{ deleted: number; sinceIso: string }>;
  /** Opens a picker (or uses `sourceDir`) and runs hardened MIT data-only `.anpack` import (`T-6a`). */
  installCommunityAnpack?(input?: {
    sourceDir?: string;
    sourceKind?: "community" | "catalog";
  }): Promise<CommunityAnpackInstallView>;
  /** Runs read-only `astra doctor` health diagnostics (`fix: false`, `R-4b`). */
  getDoctorStatus?(): Promise<DoctorReport>;
  /** Track 4 `V-6a`: reads current USB mic hot-plug & enumerated device snapshot. */
  getMicHotplugState?(): Promise<MicHotplugState | null>;
  /** Track 4 `V-6a`: selects preferred microphone device without breaking mute guards. */
  selectMicDevice?(pref: Partial<MicDevicePreference>): Promise<{ ok: boolean }>;
  /** Track 4 `A-3b`: reads live OS-mic call-hushing state. */
  getCallHushingState?(): Promise<CallHushingState | null>;
  /** Track 4 `V-4b`: reads live `>= 16 GB` / LAN Expressive GPU TTS status. */
  getExpressiveTtsStatus?(): Promise<ExpressiveGpuTtsStatus | null>;
  /** Phase 5 `VO-5`: inspects canonical PipeWire `module-echo-cancel` status. */
  getPipeWireAecStatus?(): Promise<PipeWireAecStatusView>;
  /** Phase 5 `VO-5`: 1-click canonical PipeWire `module-echo-cancel` toggle (zero duplicates). */
  togglePipeWireAec?(req: PipeWireAecToggleRequest): Promise<PipeWireAecStatusView>;
  /** Phase 5 `VO-5`: runs live-room AEC3 + Polyphase FIR calibration check. */
  runLiveRoomCalibration?(): Promise<LiveRoomCalibrationView>;
  /** Phase 5 `VO-7`: builds a consent-gated data-only `.anpack` Voice Studio pack. */
  buildVoiceStudioPack?(req: VoiceStudioPackBuildRequest): Promise<VoiceStudioPackResultView>;
  /** Phase 5 `VO-7`: validates an unpacked `.anpack` Voice Studio pack directory. */
  validateVoiceStudioPack?(packDir: string): Promise<VoiceStudioPackResultView>;
  /** Track 5 `R-5`: Guided Tailscale / WireGuard Private Mesh Wizard IPC bridge. */
  tailscaleMesh?: TailscaleMeshWizardApi;
  /** Phase 2 Track 5 (`T-4b`): Curated 1-Click MCP Directory, Auto-Pinner & OWASP MCP03 Diff Gate. */
  mcpDirectory?: McpDirectoryApi;
  /** Phase 2 Track 4 (`T-6b`): PC-only sealed WASM-only community publisher keyring & dev `.wasm` pins. */
  communityPublisherKeys?: {
    listKeys(options?: { activeOnly?: boolean }): Promise<CommunityPublisherKeyView[]>;
    summary(): Promise<CommunityKeyringSummaryView>;
    addKey(input: AddCommunityPublisherKeyRequest): Promise<CommunityPublisherKeyView>;
    revokeKey(input: RevokeCommunityPublisherKeyRequest): Promise<CommunityPublisherKeyView>;
    removeKey(input: RemoveCommunityPublisherKeyRequest): Promise<{ removed: boolean }>;
    listDevPins(): Promise<DevUnsignedWasmPinView[]>;
    pinDevWasm(input: PinDevUnsignedWasmRequest): Promise<DevUnsignedWasmPinView>;
    unpinDevWasm(input: UnpinDevUnsignedWasmRequest): Promise<{ unpinned: boolean }>;
  };
  /** Phase 3 Track 1 (`S-6b`): Sealed default-OFF manual static Cloud Profile Card hooks. */
  cloudProfileCard?: {
    get(): Promise<CloudProfileCardBridgeReply>;
    set(input: CloudProfileCardSetInput): Promise<CloudProfileCardBridgeReply>;
    clear(): Promise<CloudProfileCardBridgeReply>;
  };
  /** Phase 3 Track 1 (`R-4b`): Runs fail-closed safe `astra doctor --fix` repairs. */
  runDoctorFix?(): Promise<DoctorReport>;
  /** Phase 3 Track 1 (`S-6b`): Reads off-machine CostAuditLog & session local-only summary. */
  getCostAuditSummary?(): Promise<CloudCostAuditSummaryView | null>;
  /** Phase 3 Track 1: Small→Large / Game-Mode LAN failover cascade controller hooks. */
  cascade?: {
    getStatus(): Promise<CascadeStatusView | null>;
    configure(input: CascadeConfigureInput): Promise<CascadeStatusView | null>;
  };
  /** Phase 3 Track 1 (`R-7`): Opt-in loopback unified `llama-server` LLM+Vision hooks. */
  managedLlamaServer?: {
    getStatus(): Promise<ManagedLlamaStatusBridgeView | null>;
    configure(input: ManagedLlamaConfigureInput): Promise<ManagedLlamaStatusBridgeView | null>;
  };
  /** Phase 3 Track 1 (`O-1b`): Background browser agency default-OFF toggle + allowlist. */
  browserAgency?: {
    getConfig(): Promise<BrowserAgencyConfigView | null>;
    saveConfig(patch: BrowserAgencySavePatch): Promise<BrowserAgencyConfigView | null>;
  };
  /** Phase 3 Track 1 (`O-4`): Passive event-driven Semantic Context Pulse controls. */
  contextPulse?: {
    getStatus(): Promise<ContextPulseBridgeSnapshot | null>;
    setEnabled(enabled: boolean): Promise<ContextPulseBridgeSnapshot | null>;
  };
  /** Phase 3 Track 1 (`O-3b`): Guided Coach status & immediate stop controls. */
  guidedCoach?: {
    getStatus(): Promise<GuidedCoachStatusView | null>;
    stop(): Promise<{ stopped: boolean }>;
  };
  /** Phase 3 Track 1 (`V-6b`): Narrowed RAM-only AcousticEventClassifier controls. */
  acousticClassifier?: {
    getStatus(): Promise<AcousticClassifierStatusView | null>;
    setEnabled(enabled: boolean): Promise<AcousticClassifierStatusView | null>;
  };
  /** Phase 3 Track 1 (`S-2b`): Lists local-only passive episodic records for Scrapbook Timeline. */
  listPassiveEpisodes?(options?: { limit?: number }): Promise<PassiveEpisodeTimelineItem[]>;
  /** Phase 3 Track 1: Reads live Turn X-Ray & Companion Diagnostics snapshot. */
  getTurnXrayDiagnostics?(): Promise<TurnXrayDiagnosticsSnapshot | null>;
  /** Phase 3 Track 4 (`A-8`): Loopback-only VMC (UDP OSC 1.0) & VTube Studio WS bridge controls. */
  vmcBridge?: {
    status(): Promise<VmcBridgeStatusView>;
    configure(patch: VmcBridgeConfigPatch): Promise<VmcBridgeStatusView>;
    setEnabled(enabled: boolean): Promise<VmcBridgeStatusView>;
    sendFrame(frame: VmcAvatarFrame): Promise<VmcBridgeSendResult>;
    setHandsOff(active: boolean): Promise<VmcBridgeStatusView>;
    connectVts(): Promise<VmcBridgeStatusView>;
    disconnect(): Promise<VmcBridgeStatusView>;
  };
  /** Phase 6 (`EM-9`): Creator-Grade 3D/2D Avatar Studio & 1-Click MIT Data-Only `.anpack` Workbench. */
  avatarStudio?: AvatarStudioBridge;
  /** Phase 6 (`SA-8`): Read-Only-First Live Personal Connectors (Email drafts, CalDAV, GitHub triage, Vault RAG). */
  liveConnectors?: LiveConnectorsBridge;
  /** Roadmap v3 (`H1.2` / `H2.1` / `H2.2` / `H2.4` / `H1.4a`): Runtime evolution, SDFT, conformal, MCP pins, autobiographical memory & InnerThoughts IPC controls. */
  roadmapV3?: {
    getSdftStatus(): Promise<SdftStatusBridgeView>;
    runSdftOvernight(forceCheck?: boolean): Promise<{ ok: boolean; detail: string; status: SdftStatusBridgeView }>;
    rollbackSdftEpoch(targetEpochId?: string): Promise<{ ok: boolean; detail: string; status: SdftStatusBridgeView }>;
    getConformalStatus(): Promise<ConformalStatusBridgeView>;
    getSkillEvolutionStatus(): Promise<SkillEvolutionStatusBridgeView>;
    rollbackSkillEvolution(
      skillId: string,
      targetGeneration?: number,
    ): Promise<{ ok: boolean; reason: string; status: SkillEvolutionStatusBridgeView }>;
    resumeSkillEvolution(): Promise<{ ok: boolean; status: SkillEvolutionStatusBridgeView }>;
    getMcpPinStatus(): Promise<McpPinStatusBridgeView>;
    getAutobiographicalView(): Promise<AutobiographicalMemoryBridgeView>;
    exportAutobiographicalMemory(format?: "jsonld" | "markdown"): Promise<{
      ok: boolean;
      format: string;
      content: string;
      counts?: AutobiographicalMemoryBridgeView["counts"];
      error?: string;
    }>;
    capturePersonaSnapshot(): Promise<PersonaSnapshotBridgeView>;
    verifyPersonaSnapshot(snapshot: Record<string, unknown>): Promise<PersonaSnapshotVerifyBridgeView>;
    getInnerThoughtsStatus(limit?: number): Promise<InnerThoughtsStatusBridgeView>;
    getNeuralAnimationStatus?(): Promise<StageNeuralAnimationTelemetry>;
  };
  onNeuralAnimationStatus?(listener: (status: StageNeuralAnimationTelemetry) => void): void;
  /** Inspectable, editable multi-project & per-target build watch ledger controls. */
  projectWatch?: ProjectWatchBridge;
  /** Roadmap v6.0 Track 2: Beta updater channels, 2x <15s Safe Mode rollback, zero-PII Crashpad & interruption telemetry. */
  betaDiagnostics?: BetaDiagnosticsBridge;
  /** Roadmap v6.0 Track 2: 6-tier encrypted local Memory OS inspector & bitemporal timeline. */
  memoryOs?: MemoryOsBridge;
  /** Roadmap v6.0 Track 2: Widened 7-surface cryptographic erasure cascade & signed receipt log. */
  erasureCascade?: ErasureCascadeBridge;
  /** Roadmap v6.0 Track 2: Portable encrypted `.anlife` (`astra.companion.v2`) companion bundle export/import. */
  anlifeBundle?: AnlifeBundleBridge;
  /** Unified privacy ExclusionPolicy rules manager (apps, URLs, folders/files). */
  exclusions?: ExclusionsBridge;
  /** Roadmap v6.1 Track 2: Hardware-Fit badge, loopback local server auto-discovery, two-stage warmup & unified Beta Report drawer. */
  onboardingShipping?: OnboardingShippingBridge;
  /** Roadmap v6.2 Track 1: 0-VRAM NPU/CPU Sentinel Kill Switch, Blackwell sm_120a quant policy & 3-Tier Audio/BYO consent. */
  computeAudio?: ComputeAudioBridge;
  /** Roadmap v6.2 Track 2: Pure-Node Matter 1.4 controller (+ experimental 1.5.1 RAM-only cameras). */
  smartHomeMatter?: SmartHomeMatterBridge;
  /** Roadmap v6.2 Track 2: Opt-in Dreaming 3.0 DurableUn skills/style compartments & BF16->INT4 audit verdict. */
  dreaming3?: Dreaming3CompartmentsBridge;
  /** Roadmap v6.2 Track 2: Plugins formal verification badges (Quint + Verus + Z3 + Ed25519). */
  pluginsFormalVerification?: PluginsFormalVerificationBridge;
  /** Roadmap v6.3 Track 1: Multi-user Household & Rooms presence, CAM++ speaker test, 4-tier vault & opt-in CC-BY-4.0 diarization. */
  householdRooms?: HouseholdRoomsBridge;
  /** Roadmap v6.3 Track 2: 4-Device Continuity Lease Ledger & Embodiment (Reachy Mini) controls. */
  continuityReachy?: ContinuityReachyBridge;
  /** Phase v7.0 Track 2: Smart Turn v3 ONNX audio endpointing status, threshold, and hold-nod controls. */
  smartTurn?: {
    getStatus(): Promise<SmartTurnStatusView>;
    configure(patch: SmartTurnConfigureRequest): Promise<SmartTurnStatusView>;
  };
  /** Phase v8.1 Track 1: Policy-Split Thinker-Talker full-duplex voice, /v1/audio/speech probe & Gander/Shmem controls. */
  duplexVoice?: {
    getStatus(): Promise<DuplexVoiceStatusView>;
    configure(patch: DuplexVoiceConfigureRequest): Promise<DuplexVoiceStatusView>;
    probeEndpoint(endpointUrl?: string): Promise<DuplexVoiceProbeResult>;
    resolveTask(req: DuplexTaskResolveRequest): Promise<DuplexTaskResolveResult>;
  };
  /** Phase v7.1 Track 2: Procedural skill compilation (Memp/WASI-0.3) & opt-in visual episodic memory controls. */
  memoryV7?: MemoryV7Bridge;
  /** Phase v7.3 Track 2: CPU ONNX span verifier, single-pass conformal α, anti-sycophancy stance & prefix GBNF mood grammar. */
  truthfulness?: TruthfulnessBridge;
  /** Phase v7.4 Track 1: Zero-PII interruption-log v2, DR-OPE contextual bandit, anti-manipulation reward transparency & 1-click policy reset. */
  proactivityV7?: ProactivityV7Bridge;
  /** Phase v7.4 Track 2: Prosody-coupled VRM choreography + 5-endpoint Android XR Glimmer HUD continuity & pcOnly guard. */
  vrmXrContinuity?: VrmXrContinuityBridge;
  /** Phase v7.5 Track 2: Real-Time Reflex & Input (Wayland dual-tier takeover, ExplicitUserIntentLease, Anti-Cheat lock, HUD overlay & fail-safe E-Stop). */
  realtimeReflex?: RealtimeReflexBridge;
  /** Phase v8.0 Track 1: Sovereign Recovery & PQC Transport (X25519MLKEM768 TLS 1.3 diagnostic, hybrid .anlife v2, two-level SLIP-0039). */
  sovereignRecovery?: SovereignRecoveryBridge;
  /** Phase v8.3 Track 2: Strictly Open-Core Well-Being & Boundaries (epistemic-honesty flourishing guard + local encrypted usage-health pacing). */
  flourishing?: FlourishingBridge;
  /** Phase v9.0 Track 2: Calibrated quantized white-box linear probe & Top-K SAE advisory escalation toggle. */
  whiteBoxProbes?: WhiteBoxProbeSettingsBridge;
}

export type PosturePresetId = "companion" | "desktop-helper" | "full-ship-ai";

export interface PosturePresetDefinition {
  id: PosturePresetId;
  label: string;
  summary: string;
  patch: SettingsPatch;
}

export const POSTURE_PRESETS: readonly PosturePresetDefinition[] = [
  {
    id: "companion",
    label: "Just with you",
    summary: "Chat, voice, reminders & 3D avatar — asks before acting, no screen or desktop watchers.",
    patch: {
      handsOff: false,
      lookWithoutAsking: false,
      watch: false,
      hearPc: false,
      readNotices: false,
      webcamPresence: false,
      hologramMode: false,
      windowPerching: false,
      liveSubtitles: { enabled: false, includeMicInCalls: false },
      windowsAgentPlatform: {
        enabled: false,
        registerOutboundMcp: false,
        useBuiltinConnectors: false,
        agentWorkspaceOptIn: false,
        fallbackConstrainedWorkspace: false,
      },
      workInPrograms: false,
      station: false,
      listeners: {
        localApi: { enabled: false },
        mcpServer: { enabled: false },
        a2a: { enabled: false },
        wyoming: { enabled: false },
        sync: { enabled: false },
      },
      tier10: {
        signedPlugins: false,
        workerMesh: false,
        stationFederation: false,
      },
    },
  },
  {
    id: "desktop-helper",
    label: "Beside you",
    summary: "Sees active window context, hears PC audio & agenda, while still asking before acting.",
    patch: {
      handsOff: false,
      lookWithoutAsking: false,
      watch: true,
      hearPc: true,
      readNotices: false,
      workInPrograms: false,
      morningBriefing: true,
      yieldToGames: true,
      quietInGames: true,
    },
  },
  {
    id: "full-ship-ai",
    label: "At the controls",
    summary: "Enables UI automation, notification awareness & advanced controls.",
    patch: {
      handsOff: false,
      watch: true,
      hearPc: true,
      readNotices: true,
      workInPrograms: true,
      advancedSettings: true,
    },
  },
];

/** Identifies which posture preset matches current settings, or `"custom"` when customized. */
export function detectActivePosture(
  view: Pick<SettingsView, "handsOff" | "watch" | "hearPc" | "readNotices" | "workInPrograms"> & {
    station: Pick<StationView, "on"> | boolean;
  },
): PosturePresetId | "custom" {
  const stationOn = typeof view.station === "boolean" ? view.station : view.station.on;
  if (
    !view.handsOff &&
    !view.watch &&
    !view.hearPc &&
    !view.readNotices &&
    !view.workInPrograms &&
    !stationOn
  ) {
    return "companion";
  }
  if (!view.handsOff && view.watch && view.hearPc && !view.readNotices && !view.workInPrograms) {
    return "desktop-helper";
  }
  if (!view.handsOff && view.watch && view.hearPc && view.readNotices && view.workInPrograms) {
    return "full-ship-ai";
  }
  return "custom";
}

export interface DiskSpaceCheckView {
  availableBytes: number;
  requiredBytes: number;
  enough: boolean;
  label: string;
  alreadyDownloaded: boolean;
}

/** One pairing code, as it is typed and as the two QR codes that carry it. */
export interface PairingView {
  code: string;
  expiresAt: number;
  /** For the Android app: it pins this PC's certificate, which stands in the code. */
  pairingUri: string;
  qrMatrix: QrMatrix;
  /** For an iPhone or any browser: her page, with the code behind the `#`. */
  browserUrl: string;
  browserQrMatrix: QrMatrix;
}

export interface ModelDownloadStatusView {
  state: "idle" | "downloading" | "paused" | "verifying" | "ready" | "error";
  tier: string;
  label: string;
  received: number;
  total: number;
  bytesPerSec: number;
  etaSeconds: number | null;
  freeDiskBytes: number | null;
  requiredBytes: number;
  error: string | null;
}

export type ProfileBackupActionResult =
  | { ok: true; canceled: false; path: string; summary: ProfileBackupSummary }
  | { ok: false; canceled: boolean; error?: string };

export type ProfileRestoreActionResult =
  | { ok: true; canceled: false; path: string; result: ProfileRestoreResult }
  | { ok: false; canceled: boolean; error?: string };

export type {
  ConnectorConfigKey,
  ConnectorIngestResult,
  ConnectorKind,
  ConnectorScopePrompt,
  ConnectorStatusView,
  MemoryManagerEntry,
  MemoryManagerSnapshot,
  MemorySetAsideEntry,
  ProjectWatchBridge,
  ProjectWatchBuildErrorView,
  ProjectWatchEntryView,
  ProjectWatchGameSummaryView,
  ProjectWatchListSnapshotView,
  ProjectWatchRetireAlertRequest,
  ProjectWatchSelectRequest,
  ProjectWatchTargetStatus,
  ProjectWatchTargetView,
  ProjectWatchUpdateMemoryRequest,
  StageNeuralAnimationTelemetry,
};

export interface SupportBundleResultView {
  path: string;
  bytes: number;
  redactions: number;
}

/** Built-in ONNX (Kokoro) voice presets available immediately without installing Full Qwen-TTS. */
const BUILTIN_ONNX_VOICE_NAMES = new Set(["astra", "bright", "calm", "warm", "crisp", "narrator"]);

export interface HonestVoicePreviewPlan {
  statusText: string;
  patch: SettingsPatch | null;
  requiresFullVoice: boolean;
}

/**
 * Ensures onboarding voice preview is 100% honest (`R-4a` / `V-4a`): never plays a designed
 * `.wav` sample and silently switches the user to an unrelated Kokoro voice behind the scenes.
 */
export function planHonestVoicePreview(
  voice: string,
  designedVoicesReady: boolean,
): HonestVoicePreviewPlan {
  const key = voice.trim().toLowerCase();
  if (designedVoicesReady) {
    return {
      statusText: "This is her voice now.",
      patch: { voice: { engine: "full", design: voice } },
      requiresFullVoice: false,
    };
  }
  if (BUILTIN_ONNX_VOICE_NAMES.has(key)) {
    return {
      statusText: "This is her voice now. It works without another download.",
      patch: { voice: { engine: "light", design: voice } },
      requiresFullVoice: false,
    };
  }
  return {
    statusText:
      "Only a sample: this voice needs \"More voices\" from the small helpers. Her voice stays as it was.",
    patch: null,
    requiresFullVoice: true,
  };
}

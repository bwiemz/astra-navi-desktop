/**
 * The daemon's context, subsystem-hook, UI-bridge and option types, moved here unchanged from
 * runtime.ts (scripts/move-runtime-types.ts) to keep that file under its size ceiling. runtime.ts
 * re-exports them, so they can be imported from either.
 */
import type { Agenda } from "../core/agenda.ts";
import type { AgendaWatch } from "../core/agendaWatch.ts";
import type { Brain, BrainDeps } from "../core/brain.ts";
import type { ConfigStore } from "../core/config.ts";
import type { PhoneRunner } from "../core/phone.ts";
import type { DataRoutingPolicy } from "../core/dataRoutingPolicy.ts";
import type { DeltaVisionSidecarAdapter } from "../core/deltaVisionEngine.ts";
import type { EncryptedStore, KeyringSecretBackend } from "../core/encryptedStore.ts";
import type { LocalEngine, EngineStatus } from "../core/engine.ts";
import type { GameWatch } from "../core/gameWatch.ts";
import type { CoachOverlayPayload } from "../core/guidedCoach.ts";
import type { Initiative } from "../core/initiative.ts";
import type { WindowsAgentPlatformControllerDeps } from "../core/windowsAgentPlatform/index.ts";
import type { TacticalOfficerStatus } from "../shared/tacticalOfficer.ts";
import type { WindowsAgentPlatformStatus } from "../shared/windowsAgentPlatform.ts";
import type { McpHub } from "../core/mcpClient.ts";
import type { MemoryStore } from "../core/memory.ts";
import type { ActiveWindowInfo } from "../core/memoryConnectors/index.ts";
import type { DreamingWindowState } from "../core/memoryDreamer.ts";
import type { ApprovalCard } from "../core/missionApproval.ts";
import type { PinnedMissionView } from "../core/missionPlan.ts";
import type { ModelRouter } from "../core/modelRouter.ts";
import type { NoticeWatch } from "../core/notices.ts";
import type { OfflineCoordinator, NetworkInterfacesProvider } from "../core/offlineCoordinator.ts";
import type { WasmtimeProbeStatus } from "../shared/wasmPluginSandbox.ts";
import type { PlatformCompanionOverlay } from "../core/platform/adapter.ts";
import type { Reach, ReachDeps } from "../core/reach.ts";
import type { Recall } from "../core/recall.ts";
import type { LocalSecretBackendProbe } from "../core/secrets.ts";
import type { HerStore } from "../core/store.ts";
import type { TurnTrace } from "../core/trace.ts";
import type { VisionCaptureProvider } from "../core/visionCaptureLoop.ts";
import type { KokoroLikeEngine } from "../core/voice/onnxVoice.ts";
import type { readWebPage, SearchResult } from "../core/web.ts";
import type { SelfCheckResult } from "../core/selfCheck.ts";
import type {
  BrainEvent,
  PeripheralCueSignal,
  SharedAttentionGazeSignal,
  StageEmbodimentConfig,
} from "../shared/ipc.ts";
import type { DaemonRpcContext } from "./ipcServer.ts";
import type { SelfRepairOptions } from "./selfRepairSubsystem.ts";
import type {
  SdftOvernightCandidateEvaluator,
  SdftOvernightTrainerExec,
  SdftOvernightWindowProbe,
} from "./handlers/evolutionSdftHandlers.ts";
import type { BuildWatchOverrides } from "./handlers/watchSupervisorHandlers.ts";
import type { HearingTranscriber } from "./handlers/voiceAudioHandlers.ts";
import type { WorkPresenceUiBridge } from "./workPresence.ts";
import type { AstraDaemon } from "./runtime.ts";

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
  onVoiceStopSpeaking?: (options?: {
    preserveActiveTurn?: boolean;
    bargeInReason?: string;
    suppressBargeIn?: boolean;
  }) => void;
  onVoiceMuteChanged?: (state: { mic: boolean; voice: boolean }) => void;
  onAwayStop?: () => void;
  onDeliverAlertFallback?: (options: { plain: string }) => void;
  onGameEnded?: (game: string, minutes: number) => void;
  onBrowserSearch?: (words: string, stop?: AbortSignal) => Promise<SearchResult[]>;
  onBrowserRead?: (url: string, signal?: AbortSignal) => ReturnType<typeof readWebPage>;
  /** 8A (win32/darwin): his clipboard's text at copy-then-mark, while his mark key's press runs. */
  onMarksClipboard?: (want: "hash" | "text") => Promise<string | null>;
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
  /** A task (pinned or not), a question, a reminder or a watch changed. Carries nothing. */
  onWorkChanged?: () => void;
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
  /** Optional injectable screen capture provider for Continuous Delta-Vision (`VisionCaptureLoop`). */
  visionCaptureProvider?: VisionCaptureProvider;
  /** Optional ambient capture interval override in ms (clamped >= 1000ms for <= 1 Hz ambient cadence). */
  visionCaptureIntervalMs?: number;
  /** Optional injectable DeltaVisionSidecarAdapter override for deterministic daemon vision tests. */
  visionSidecarOverride?: DeltaVisionSidecarAdapter;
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

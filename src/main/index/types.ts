import type { BaseWindow } from "electron";
import type { Brain } from "../../core/brain.ts";
import type { ConfigStore } from "../../core/config.ts";
import type { EncryptedStore, KeyUnavailableError } from "../../core/encryptedStore.ts";
import type { LocalEngine } from "../../core/engine.ts";
import type { GameWatch } from "../../core/gameWatch.ts";
import type { CoachOverlayPayload } from "../../core/guidedCoach.ts";
import type { IdeBridgeServer } from "../../core/ideBridge.ts";
import type { LanguageCode } from "../../core/languages.ts";
import type { PinnedMissionView } from "../../core/missionPlan.ts";
import type { ConfigRedactionSource } from "../../core/supportBundle.ts";
import type { VmcBridge, VmcBridgeIpcRegistration } from "../../core/vmcBridge.ts";
import type {
  AttachedDaemonClient,
  AttachedPresenceSnapshot,
} from "../../daemon/attachedClient.ts";
import type { AstraDaemon } from "../../daemon/runtime.ts";
import type {
  AppState,
  LiveSubtitlesStatus,
  PerchStatus,
  StageNeuralAnimationTelemetry,
  WebcamPauseReason,
  WebcamPresenceStatus,
} from "../../shared/ipc.ts";
import type { WorkTargetReply } from "../../shared/workPresence.ts";
import type { DetailJumps } from "../detailJumps.ts";
import type { HearingTimeline } from "../hearingTimeline.ts";
import type { LinuxDesktopEnvironment } from "../kwin.ts";
import type { LinuxInputRegionController } from "../linuxInputRegion.ts";
import type { createModelFiles } from "../modelFiles.ts";
import type { PageLookController } from "../pageLook.ts";
import type { createSettingsController } from "../settingsIpc.ts";
import type { UpdateInhibitorKind } from "../signedUpdater.ts";
import type { buildSettingsControllerDeps } from "../bootstrap/settingsControllerDeps.ts";
import type { StageWindow } from "../stageWindow.ts";
import type { StoriesAccess } from "../storiesIpc.ts";
import type { TheseTwoDesktop } from "../theseTwoDesktop.ts";
import type { VoiceController } from "../voiceControl.ts";
import type { Win32MpoFlickerGuard } from "../win32MpoGuard.ts";
import type { WindowPerchController } from "../windowPerching.ts";
import type { createWorkbenchController } from "../workbenchIpc.ts";
import type { WorkPresenceController } from "../workPresence.ts";
import type { MainStageEmbodimentConfig } from "../bootstrap/stageRuntimeHelpers.ts";
import type { createMainAuxState } from "../bootstrap/stageWindowOps.ts";

export type MainAuxState = ReturnType<typeof createMainAuxState>;
export type MainModelFiles = ReturnType<typeof createModelFiles>;
export type MainSettingsController = ReturnType<typeof createSettingsController>;
export type MainWorkbenchController = ReturnType<typeof createWorkbenchController>;

export interface StageSubsystemsContext {
  appOrigin: string;
  config: ConfigStore;
  aux: MainAuxState;
  linuxDesktopEnv: LinuxDesktopEnvironment | null;
  win32MpoGuard: Win32MpoFlickerGuard;
  getDaemon: () => AstraDaemon | null;
  getAttachedClient: () => AttachedDaemonClient | null;
  getBrain: () => Brain | null;
  getEngine: () => LocalEngine | null;
  getGameWatch: () => GameWatch | null;
  getMainWindow: () => BaseWindow | null;
  getWindowPerchController: () => WindowPerchController | null;
  getWorkPresence: () => WorkPresenceController | null;
  getLinuxInputRegion: () => LinuxInputRegionController | null;
  getSettings: () => MainSettingsController | null;
  isQuitting: () => boolean;
  isScreenLocked: () => boolean;
  isFullscreenGameActive: () => boolean;
  getClickThrough: () => boolean;
  getSilhouettePassThrough: () => boolean;
  setSilhouettePassThroughFlag: (on: boolean) => void;
  sendToWindow: (channel: string, payload?: unknown) => void;
  sendPresence: () => void;
  rebuildTrayMenu: () => void;
  syncWindowPerching: () => void;
  syncUpdaterInhibitor: (
    kind: UpdateInhibitorKind,
    active: boolean,
    detail?: string,
  ) => void;
}

export interface StageSubsystems {
  readRepairListRpc: () => Promise<unknown>;
  currentWebcamPauseReason: () => WebcamPauseReason;
  isCameraPipelineEnabled: () => boolean;
  isWebcamPresencePermitted: () => boolean;
  syncHologramWindowTracker: () => void;
  syncDesktopCursorGazeTimer: () => void;
  ensureStageGpuTelemetryProbed: () => void;
  readStageEmbodimentConfig: (overrides?: {
    oculesicsGaze?: boolean;
    neuralFaceGesture?: boolean;
    audio2FaceEndpointUrl?: string;
    gestureEndpointUrl?: string;
    ambientRelightingEnabled?: boolean;
  }) => MainStageEmbodimentConfig;
  getStageNeuralAnimationStatus: () => StageNeuralAnimationTelemetry;
  setLatestNeuralTelemetry: (telemetry: StageNeuralAnimationTelemetry | null) => void;
  sendStageMissionUpdate: (pinned: PinnedMissionView | null) => void;
  syncEffectiveClickThrough: () => void;
  setSilhouettePassThrough: (passThrough: boolean) => void;
  setQuietForOneHour: (active: boolean) => Promise<void>;
  syncContextTaintFromBrain: () => void;
  clearContextTaint: () => Promise<{ cleared: boolean }>;
  collectDesktopRedactionExtras: () => Pick<
    ConfigRedactionSource,
    "ideBridge" | "wasmPlugins" | "station" | "publisherKeys"
  >;
  sendCustomBrainTelemetry: () => void;
  handleWorkTarget: (raw: unknown) => Promise<WorkTargetReply>;
  getEffectiveSubtitlesStatus: () => LiveSubtitlesStatus;
  syncLiveSubtitles: () => void;
  getEffectiveWebcamStatus: () => WebcamPresenceStatus;
  syncMainWebcamStatus: () => void;
  gameOnCard: () => Promise<string | null>;
  emitCoachUnifiedTargetGaze: (payload: CoachOverlayPayload | null) => void;
  refreshPluginSandboxTelemetry: () => void;
}

export interface MainSettingsDepsArgsContext {
  appOrigin: string;
  config: ConfigStore;
  hearing: HearingTimeline;
  voice: VoiceController;
  storiesInApp: StoriesAccess;
  linuxDesktopEnv: LinuxDesktopEnvironment | null;
  aux: MainAuxState;
  stageSubsystems: StageSubsystems;
  getDaemon: () => AstraDaemon | null;
  getAttachedClient: () => AttachedDaemonClient | null;
  isAttachedMode: () => boolean;
  getAttachedPresence: () => AttachedPresenceSnapshot | null;
  getSettingsController: () => MainSettingsController;
  getRecentErrors: () => string[];
  getLockedEncryptionError: () => KeyUnavailableError | null;
  setLockedEncryptionError: (err: KeyUnavailableError | null) => void;
  setQuitting: (q: boolean) => void;
  isFullscreenGameActive: () => boolean;
  chooseBrain: (brain: ConfigStore["value"]["brain"]) => void;
  chooseLean: (lean: boolean) => void;
  chooseLanguage: (language: LanguageCode) => void;
  setHandsOff: (off: boolean) => Promise<void>;
  forgetConversations: () => Promise<void>;
  showLearned: () => Promise<void>;
  showActions: () => Promise<void>;
  showSelfCheck: () => Promise<void>;
  runSelfCheck: Parameters<typeof buildSettingsControllerDeps>[0]["runSelfCheck"];
  applyHotkeys: () => { failed: string[] };
  pageLook: PageLookController;
  applyStageOptions: (options?: { preserveFocus?: boolean }) => void;
  showWindow: (focusInput: boolean) => void;
  importModel: MainModelFiles["importModel"];
  getEffectivePerchStatus: () => PerchStatus;
  loadAndBindCharacterBundle: (bundlePath: string) => Promise<{ name: string }>;
  loadModelBundle: MainModelFiles["loadModelBundle"];
  interruptBrain: () => void;
  appState: (showNotice: boolean) => AppState;
  sendPresence: () => void;
  sendToWindow: (channel: string, payload?: unknown) => void;
  rebuildTrayMenu: () => void;
}

export interface MainDesktopUiContext {
  appOrigin: string;
  config: ConfigStore;
  linuxDesktopEnv: LinuxDesktopEnvironment | null;
  voice: VoiceController;
  aux: MainAuxState;
  stageSubsystems: StageSubsystems;
  getDaemon: () => AstraDaemon | null;
  getAttachedClient: () => AttachedDaemonClient | null;
  getMainWindow: () => BaseWindow | null;
  isFullscreenGameActive: () => boolean;
  sendToWindow: (channel: string, payload?: unknown) => void;
  appState: (showNotice: boolean) => AppState;
  sendPresence: () => void;
  rebuildTrayMenu: () => void;
  interruptBrain: () => void;
  showWindow: (focusInput: boolean) => void;
  notifyOnly: (text: string) => void;
  showNotice: (text: string) => void;
  getWorkbench: () => MainWorkbenchController;
  getSettings: () => MainSettingsController;
}

export interface MainSupplementalAndStartupContext {
  config: ConfigStore;
  settings: MainSettingsController;
  workbench: MainWorkbenchController;
  voice: VoiceController;
  theseTwo: TheseTwoDesktop;
  detailJumps: DetailJumps;
  storiesInApp: StoriesAccess;
  linuxDesktopEnv: LinuxDesktopEnvironment | null;
  windowTitle: string;
  cornerMargin: { right: number; bottom: number };
  crashDumpsDir: string;
  aux: MainAuxState;
  smokeFirstWindow: boolean;
  safeMode: boolean;
  promptRecoveryKey: boolean;
  isBrainDownloading: () => boolean;
  getDaemon: () => AstraDaemon | null;
  getAttachedClient: () => AttachedDaemonClient | null;
  getAttachedPresence: () => AttachedPresenceSnapshot | null;
  getLockedEncryptionError: () => KeyUnavailableError | null;
  fromStageSender: (event: Electron.IpcMainInvokeEvent | Electron.IpcMainEvent) => boolean;
  fromMainWindow: (event: Electron.IpcMainInvokeEvent | Electron.IpcMainEvent) => boolean;
  getMainWindow: () => BaseWindow | null;
  stageContents: () => Electron.WebContents | null;
  getStage: () => StageWindow | null;
  getWindowPerchController: () => WindowPerchController | null;
  sendToWindow: (channel: string, payload?: unknown) => void;
  showWindow: (focusInput: boolean) => void;
  watchIdeClients: (bridge: IdeBridgeServer | null) => void;
  rescueOffscreenWindow: () => void;
  applyHotkeys: () => { failed: string[] };
  createTray: () => void;
  syncLiveSubtitles: () => void;
  rebuildTrayMenu: () => void;
  sendPresence: () => void;
  sendCompanionStateEnums: () => void;
}

export interface MainSupplementalIpcResult {
  vmcBridge: VmcBridge | null;
  vmcBridgeIpc: VmcBridgeIpcRegistration | null;
  removeKwinHelper: (() => Promise<void>) | null;
  kwinCanResize?: boolean | undefined;
}

export interface MainImportContext {
  setCommandLineImportStore: (store: EncryptedStore | null) => void;
  packIntoBundle: MainModelFiles["packIntoBundle"];
  config: ConfigStore;
}

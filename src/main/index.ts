import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import {
  app,
  BaseWindow,
  BrowserWindow,
  clipboard,
  dialog,
  globalShortcut,
  ipcMain,
  Notification,
  powerMonitor,
  protocol,
  safeStorage,
  screen,
  session,
  shell,
  WebContentsView,
} from "electron";
import { safeBrainLabel } from "../core/aiReport.ts";
import type { Agenda } from "../core/agenda.ts";
import { briefingLines } from "../core/agendaTools.ts";
import type { AgendaWatch } from "../core/agendaWatch.ts";
import type { Brain } from "../core/brain.ts";
import { createGrantKillSwitchHook } from "../core/capabilityGrants.ts";
import { gameOnCard as cardGameOnCard } from "../core/cardWatch.ts";
import { ConfigStore } from "../core/config.ts";
import {
  EncryptedStore,
  KeyUnavailableError,
  type KeyringSecretBackend,
} from "../core/encryptedStore.ts";
import {
  quarantineLockedDataDir,
  recoverEncryptedStoreAccess,
  shouldPromptRecoveryKey,
} from "../core/keyRecovery.ts";
import type { EngineStatus, LocalEngine } from "../core/engine.ts";
import {
  holdPassphraseOutOfEnvironment,
  PASSPHRASE_ENV,
  resolveDefaultEncryptedStoreOptions,
  type LocalSecretBackendProbe,
} from "../core/secrets.ts";
import { isGameRunning, type GameWatch } from "../core/gameWatch.ts";
import { probeLocalHardware } from "../core/hardwareTuner.ts";
import type { Initiative } from "../core/initiative.ts";
import { type LanguageCode } from "../core/languages.ts";
import { BRAIN_MODELS, findCatalogEntry, type BrainModel } from "../core/models.ts";
import type { NoticeWatch } from "../core/notices.ts";
import { describeEffectiveInferenceLocality } from "../core/openaiBackend.ts";
import {
  aiReportsDir,
  configFile,
  dataDir,
  herPrivateDirs,
  modelsDir,
  resolveBundledRoot,
  workspaceDir,
} from "../core/paths.ts";
import { summarizeXdgPortalCapabilities } from "../core/platform/xdgPortal.ts";
import { excerpt } from "../core/standingOrders.ts";
import type { Stories } from "../core/storyOffers.ts";
import {
  collectConfigRedactionLists,
  type ConfigRedactionSource,
} from "../core/supportBundle.ts";
import type {
  CustomBrainDebugTelemetry,
  CustomBrainDownloadProgressView,
  CustomBrainRpcMap,
  CustomBrainRpcMethod,
} from "../shared/customBrainIpc.ts";
import { type TurnTrace } from "../core/trace.ts";
import { userCacheDir } from "../core/transientDirs.ts";
import {
  attachOrStartDaemon,
  type AttachedDaemonClient,
  type AttachedPresenceSnapshot,
  type DesktopDaemonHandle,
} from "../daemon/attachedClient.ts";
import { DEFAULT_TURN_BUDGETS } from "../core/turnBudget.ts";
import { createStoriesCalls } from "../daemon/handlers/storiesHandlers.ts";
import { APP_HER_STORE_OPEN, AstraDaemon } from "../daemon/runtime.ts";
import {
  UNOFFICIAL_NOTICE,
  type AppState,
  type BrainEvent,
  type HeldCorner,
  type LiveSubtitlesMode,
  type LiveSubtitlesStatus,
  type LiveSubtitlesTelemetry,
  type PerchStatus,
  type PerchTelemetry,
  type Presence,
  type WebcamPauseReason,
  type StageNeuralAnimationTelemetry,
  type WebcamPresenceStatus,
  type WindowLayout,
  WINDOW_COMPACT,
  WINDOW_EXPANDED,
  WINDOW_LOG,
  fitWindow,
  resizeAboutCorner,
  resizeAboutTopRight,
  resolveMainWindowIgnoreMouseEvents,
} from "../shared/ipc.ts";
import {
  computeMultiMonitorDock,
  isBoundsOnAnyDisplay,
  snapBoundsToMonitorEdge,
  type DisplayWorkArea,
  type DockEdge,
} from "../shared/spatialStage.ts";
import {
  DEFAULT_LIVE_SUBTITLES_STATUS,
  DEFAULT_LIVE_SUBTITLES_TELEMETRY,
} from "../shared/liveSubtitles.ts";
import {
  DEFAULT_PERCH_STATUS,
  DEFAULT_PERCH_TELEMETRY,
  resolvePerchPauseReason,
  type PerchBackend,
  type PerchDisplay,
  type PerchPauseReason,
} from "../shared/windowPerching.ts";
import {
  WORK_PRESENCE_CAPABILITY,
  parseWorkTarget,
  type StageAnchor,
  type StageReachGeometry,
  type StageUiOpenState,
  type WorkTargetReply,
} from "../shared/workPresence.ts";
import { createOffTacticalOfficerStatus } from "../shared/tacticalOfficer.ts";
import { createOffWindowsAgentPlatformStatus } from "../shared/windowsAgentPlatform.ts";
import {
  createDefaultPluginSandboxPlatformSummary,
  type PluginSandboxPlatformSummary,
} from "../shared/wasmPluginSandbox.ts";
import { killActiveWorkflows } from "../core/wasmWorkflowRunner.ts";
import { ActiveWindowDirectionTracker } from "./activeWindowGaze.ts";
import {
  registerAutoUpdater,
  type RegisteredAutoUpdaterHandle,
  type UpdateInhibitorKind,
  type UpdateInhibitorLease,
} from "./signedUpdater.ts";
import { CrashHealthStore } from "../core/crashReport.ts";
import { SignedUpdater } from "../core/signedUpdater.ts";
import { registerBetaTelemetryIpc } from "./betaTelemetryIpc.ts";
import { GuidedCoachOverlayWindow } from "./guidedCoachOverlay.ts";
import {
  createLinuxInputRegionBackend,
  LinuxInputRegionController,
} from "./linuxInputRegion.ts";
import {
  createNonContendingSubtitleTranslator,
  LiveSubtitlesController,
} from "./liveSubtitles.ts";
import type { PinnedMissionView } from "../core/missionPlan.ts";
import { SubtitlesOverlayWindow } from "./subtitlesOverlay.ts";
import {
  WindowPerchController,
  convertPhysicalWindowRectToDip,
  resolvePerchBackend as resolveMultiCompositorPerchBackend,
  toSharedPerchBackend,
  type MultiCompositorPerchBackend,
  type PerchGateState,
} from "./windowPerching.ts";
import type { CoachOverlayPayload } from "../core/guidedCoach.ts";
import { registerAgendaIpc } from "./agendaIpc.ts";
import { BrowserDeck } from "./browser.ts";
import { scheduleDebugAids } from "./debugAids.ts";
import { registerDesktopIpc } from "./desktopIpc.ts";
import { DetailJumps, relayBrainEvent } from "./detailJumps.ts";
import { registerFleetIpc } from "./fleetIpc.ts";
import { autoStartIdeBridge, type IdeBridgeServer } from "../core/ideBridge.ts";
import {
  registerVmcBridgeIpc,
  VmcBridge,
  type VmcBridgeIpcRegistration,
} from "../core/vmcBridge.ts";
import {
  createRevisionPinnedPrefetchExecutors,
  SpeculativeIntentCoordinator,
} from "../core/speculativeIntent.ts";
import { computeUnifiedTargetGazeSignal } from "../core/unifiedTargetBinding.ts";
import { ControlSeparationController } from "../core/controlSeparation.ts";
import { registerIdeBridgeIpc } from "./ideBridgeIpc.ts";
import {
  markKeyBindings,
  registerMarksIpc,
  registerShortcuts,
  TheseTwoDesktop,
} from "./theseTwoDesktop.ts";
import {
  NATIVE_VOICE_IPC_CHANNELS,
  type MicHotplugState,
} from "../shared/nativeVoiceIpc.ts";
import {
  createLinuxCompanionOverlay,
  detectLinuxDesktopEnvironment,
  installKwinHelper,
  type LinuxDesktopEnvironment,
} from "./kwin.ts";
import { startsAtLogin } from "./loginStart.ts";
import { registerMcpDirectoryIpc } from "./mcpDirectoryIpc.ts";
import { registerMcpIpc } from "./mcpIpc.ts";
import { attachedRepairNotice, readRepairList } from "./missionControlIpc.ts";
import { createModelFiles } from "./modelFiles.ts";
import { createNotificationGuard, type NotificationGuard } from "./notificationGuard.ts";
import { registerPluginConnectionsIpc } from "./pluginConnectionsIpc.ts";
import { mainCoachCardState, registerPracticeCardIpc } from "./practiceCardIpc.ts";
import { createReports } from "./reports.ts";
import { resolveUnifiedDesktopKeyring } from "./safeStorageKeyring.ts";
import { applyScreenLockAtStart, type ScreenLockAtStart } from "./screenLockAtStart.ts";
import { createSettingsController, forwardSelfRepair } from "./settingsIpc.ts";
import { programShown } from "./shown.ts";
import { createStageWindow, type StageWindow } from "./stageWindow.ts";
import { registerStoriesIpc, type StoriesAccess } from "./storiesIpc.ts";
import { stageModeFor, type StageDrawnSide } from "../shared/stageCrop.ts";
import { createTrayMenu } from "./tray.ts";
import { createHearingTimeline } from "./hearingTimeline.ts";
import {
  attachedLink,
  createDesktopSelfRepair,
  embeddedLink,
  type DesktopSelfRepair,
} from "./selfRepairDesktop.ts";
import { createVoiceController, forwardedCuePlayer, practiceLineSpeaker } from "./voiceControl.ts";
import { createVoiceHoldDeps } from "./voiceHoldWiring.ts";
import {
  applyGpuCompositingEscapeHatch,
  resolveRecreateShowBehavior,
  Win32MpoFlickerGuard,
  type WindowShowBehavior,
} from "./win32MpoGuard.ts";
import { createWorkbenchController } from "./workbenchIpc.ts";
import { boundedShutdown, relaunchCleanly } from "./codeFixRestart.ts";
import { WorkPresenceController, perchStatusEndsPresence, watchTurnEnd } from "./workPresence.ts";
import {
  attachNavigationGuards,
  buildHardenedWebPreferences,
  evaluateMediaPermissionCheck,
  evaluateMediaPermissionRequest,
  isWebContentsGuarded,
  resolveWebcamPauseReason,
} from "./windowSecurity.ts";

// Before anything starts: no command, model server or other program it starts gets her key.
holdPassphraseOutOfEnvironment();

const SCHEME = "astranavi";
const LEGACY_SCHEME = "aichan";
const APP_ORIGIN = `${SCHEME}://app`;
const CORNER_MARGIN = { right: 24, bottom: 8 };
const WINDOW_TITLE = "Astra Navi Desktop";
const RENDERER_DIR = join(import.meta.dirname, "../renderer");
const MAX_RECENT_ERRORS = 30;
const recentErrors: string[] = [];
const linuxDesktopEnv: LinuxDesktopEnvironment | null =
  process.platform === "linux" ? detectLinuxDesktopEnvironment() : null;
let cachedPortalNotice: string | null = null;

function recordRecentError(source: string, error: unknown): void {
  const message = error instanceof Error ? error.message : String(error);
  const entry = `[${new Date().toISOString()}] [${source}] ${message.split("\n")[0] ?? message}`;
  recentErrors.push(entry.slice(0, 400));
  if (recentErrors.length > MAX_RECENT_ERRORS) {
    recentErrors.splice(0, recentErrors.length - MAX_RECENT_ERRORS);
  }
}

process.on("unhandledRejection", (reason) => {
  recordRecentError("unhandledRejection", reason);
});

if (process.platform === "linux") {
  const display = process.env["XDG_SESSION_TYPE"] === "wayland" ? "wayland" : "x11";
  app.commandLine.appendSwitch(
    "ozone-platform",
    process.env["ASTRA_NAVI_OZONE"] ?? process.env["AI_CHAN_OZONE"] ?? display,
  );
}

if (applyGpuCompositingEscapeHatch(app.commandLine, process.argv, process.env)) {
  console.info("[win32-mpo-guard] --disable-gpu-compositing escape hatch active.");
}

protocol.registerSchemesAsPrivileged([
  {
    scheme: SCHEME,
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: true,
      corsEnabled: true,
      stream: true,
    },
  },
  {
    scheme: LEGACY_SCHEME,
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: true,
      corsEnabled: true,
      stream: true,
    },
  },
]);

const config = new ConfigStore(configFile());
let desktopRuntime: DesktopDaemonHandle<AstraDaemon> | null = null;
let daemon: AstraDaemon | null = null;
let attachedClient: AttachedDaemonClient | null = null;
/** Repairs the voice and microphone of this app; its journal stays in the daemon. */
let desktopSelfRepair: DesktopSelfRepair | null = null;
const DESKTOP_SELF_REPAIR_STOP_MS = 3_000;
let attachedMode = false;
let attachedPresence: AttachedPresenceSnapshot | null = null;
let unsubscribeAttachedEvents: (() => void) | null = null;
let unsubscribeAttachedLink: (() => void) | null = null;
let brain: Brain | null = null;
let engine: LocalEngine | null = null;
let noticeWatch: NoticeWatch | null = null;
let gameWatch: GameWatch | null = null;
let agenda: Agenda | null = null;
let agendaWatch: AgendaWatch | null = null;
let initiative: Initiative | null = null;
let mainWindow: BaseWindow | null = null;
/** The stage: the window and its page. The page is reached only through `stageContents()`. */
let stage: StageWindow | null = null;
let browserDeck: BrowserDeck | null = null;
let brainAsleep = false;
let brainAsleepFor: string | null = null;
let ttsThisTurn = 0;
let traceForTurn: TurnTrace | null = null;
let ideBridge: IdeBridgeServer | null = null;
let ideBridgeOwnedByMain = false;
let stopWatchingIdeClients: (() => void) | null = null;
/** Her cards' jumps: each item's path stays here, and the window gets only an id (8B-3b). */
const detailJumps = new DetailJumps({
  bridge: () => ideBridge,
  // Held in memory. Attached, desktop main has no build watch, so none (it fails closed).
  approvedRoots: () => daemon?.getBuildWatch()?.approvedRoots() ?? [],
});
/** "These two" (8A): the mark keys, his marks by voice, and her marks passed to the window. */
const theseTwo = new TheseTwoDesktop({
  platform: process.platform,
  call: (method, params) =>
    attachedClient
      ? attachedClient.call(method, params)
      : (daemon?.invokeRpc(method, params) ??
        Promise.reject(new Error("AstraDaemon is not running."))),
  jumps: detailJumps,
  // Each view stripped of its paths first (TheseTwoDesktop.shown), as relayBrainEvent strips a card.
  toWindow: (shown) => sendToWindow("brain:event", shown),
  sayReadOut: (line) => voice.sayReadOut(line),
  readClipboard: () => clipboard.readText(),
  window: () => (mainWindow && !mainWindow.isDestroyed() ? mainWindow : null),
  locked: () => screenLocked,
});
let latestMicHotplugState: MicHotplugState | null = null;
let desktopCursorGazeTimer: NodeJS.Timeout | null = null;
let lastDesktopCursorDir = { dx: 0, dy: 0 };
let removeKwinHelper: (() => Promise<void>) | null = null;
let quitting = false;
let recreatingWindow = false;
let windowSolidDocked = false;
const win32MpoGuard = new Win32MpoFlickerGuard();
let fullscreenGameActive = false;
let screenLocked = false;
const DEFAULT_WEBCAM_OFF_DETAIL = "Off (RAM-only — zero frames written to disk or uploaded).";
let webcamStatus: WebcamPresenceStatus = {
  enabled: false,
  state: "off",
  detail: DEFAULT_WEBCAM_OFF_DETAIL,
  present: false,
  pauseReason: null,
};
let activeWindowDirectionTracker: ActiveWindowDirectionTracker | null = null;
let autoUpdaterHandle: RegisteredAutoUpdaterHandle | null = null;
let signedUpdater: SignedUpdater | null = null;
let crashHealthStore: CrashHealthStore | null = null;
let autoUpdaterBootHealthyTimer: NodeJS.Timeout | null = null;
const updaterInhibitors = new Map<UpdateInhibitorKind, UpdateInhibitorLease>();
const desiredUpdaterInhibitors = new Map<UpdateInhibitorKind, string | undefined>();
let linuxInputRegion: LinuxInputRegionController | null = null;
let windowPerchController: WindowPerchController | null = null;
let workPresence: WorkPresenceController | null = null;
let latestReachGeometry: StageReachGeometry | null = null;
let latestUiOpenState: StageUiOpenState = { askOpen: false, logOpen: false, balloonOpen: false };
const noteTurnForPresence = watchTurnEnd(
  (hasReplyText) => workPresence?.onTurnEnded(hasReplyText),
  () => workPresence?.onTurnActivity(),
);
let perchTempClickThrough = false;
let latestPerchStatus: PerchStatus = { ...DEFAULT_PERCH_STATUS };
let latestPerchTelemetry: PerchTelemetry = { ...DEFAULT_PERCH_TELEMETRY };
let liveSubtitlesController: LiveSubtitlesController | null = null;
let coachOverlayWindow: GuidedCoachOverlayWindow | null = null;
let vmcBridge: VmcBridge | null = null;
let vmcBridgeIpc: VmcBridgeIpcRegistration | null = null;
let latestSubtitlesStatus: LiveSubtitlesStatus = { ...DEFAULT_LIVE_SUBTITLES_STATUS };
let latestSubtitlesTelemetry: LiveSubtitlesTelemetry = { ...DEFAULT_LIVE_SUBTITLES_TELEMETRY };
let latestPluginSandboxTelemetry: PluginSandboxPlatformSummary =
  createDefaultPluginSandboxPlatformSummary();
let clickThrough = false;
let silhouettePassThrough = false;
let stageYieldLowPower = false;
let avatarStudioStageYielded = false;
let quietOneHourTimer: NodeJS.Timeout | null = null;
let latestContextTainted = false;
let brainDownloading: { label: string; progress: number | null } | null = null;
let canResize = process.env["XDG_SESSION_TYPE"] !== "wayland";
let heldCorner: HeldCorner | null = null;
let typedTaken = 0;
let lockedEncryptionError: KeyUnavailableError | null = null;
let unsubscribeGrantChanges: (() => void) | null = null;
const grantKillSwitch = createGrantKillSwitchHook({
  getGrantStore: () => daemon?.getSafetyHandle()?.grantStore ?? null,
  revokeBrainGrants: (reason) => {
    daemon?.getBrain()?.revokeAllGrants(reason);
  },
  onRevoked: (result) => {
    sendToWindow("stage:grants-changed", {
      activeCount: result.activeCount,
      reason: result.reason,
    });
  },
});
/**
 * The passphrase a recovery left her data protected by, when there is no keyring to keep its
 * key in: the app is restarted with it (`ASTRA_NAVI_PASSPHRASE`), as she is started with it
 * from then on. Set only on the way to that restart.
 */
let passphraseForRelaunch: string | null = null;
let recoveryKeyringCtx: {
  keyring?: KeyringSecretBackend;
  secretBackend: LocalSecretBackendProbe;
} | null = null;

/** Her daemon's `repair.list` answer, over the link when attached; null with no daemon. */
function readRepairListRpc(): Promise<unknown> {
  return attachedClient
    ? attachedClient.call("repair.list")
    : (daemon?.invokeRpc("repair.list") ?? Promise.resolve(null));
}

function currentWebcamPauseReason(): WebcamPauseReason {
  return resolveWebcamPauseReason({
    windowVisible: Boolean(mainWindow && !mainWindow.isDestroyed() && mainWindow.isVisible()),
    gameActive: fullscreenGameActive || Boolean(gameWatch?.current()),
    handsOff: config.value.handsOff,
    screenLocked,
  });
}

function isCameraPipelineEnabled(): boolean {
  return config.value.webcamPresence === true || config.value.hologramMode === true;
}

function isWebcamPresencePermitted(): boolean {
  return isCameraPipelineEnabled() && !quitting && currentWebcamPauseReason() === null;
}

function syncHologramWindowTracker(): void {
  const shouldTrack =
    config.value.hologramMode === true &&
    !quitting &&
    currentWebcamPauseReason() === null &&
    mainWindow !== null &&
    !mainWindow.isDestroyed();
  if (!shouldTrack) {
    activeWindowDirectionTracker?.setEnabled(false);
    return;
  }
  if (!activeWindowDirectionTracker) {
    activeWindowDirectionTracker = new ActiveWindowDirectionTracker({
      getLayout: async () => (await daemon?.getPlatformAdapter()?.windowManager.layout()) ?? null,
      getCachedLayout: () => windowPerchController?.getCachedLayout() ?? null,
      getStageBounds: () =>
        windowPerchController?.getLiveStageBounds() ??
        (mainWindow && !mainWindow.isDestroyed() ? mainWindow.getBounds() : null),
      ownPid: process.pid,
      skipApps: () => config.value.sight.watchSkip,
      exclusionPolicy: () => daemon?.getMemoryStore()?.getExclusionPolicy() ?? null,
      onDirection: (dir) => {
        sendToWindow("stage:active-window-dir", dir);
        if (config.value.handsOff || screenLocked) {
          sendToWindow("stage:shared-attention-gaze", null);
          return;
        }
        sendToWindow(
          "stage:shared-attention-gaze",
          dir
            ? {
                targetKind: "active_window",
                dx: dir.dx,
                dy: dir.dy,
                confidence: 0.8,
              }
            : null,
        );
      },
    });
  }
  activeWindowDirectionTracker.setEnabled(true);
}

/**
 * Electron-local 12 Hz geometry-only screen cursor direction for `A-5` avatar gaze.
 * Never crosses `R-1` JSON-RPC and transmits zero window titles, app names, or text.
 */
function syncDesktopCursorGazeTimer(): void {
  const shouldRun =
    !quitting &&
    !screenLocked &&
    !fullscreenGameActive &&
    !config.value.handsOff &&
    !config.value.lowPowerStage &&
    !stageYieldLowPower &&
    mainWindow !== null &&
    !mainWindow.isDestroyed() &&
    mainWindow.isVisible() &&
    !mainWindow.isMinimized();
  if (!shouldRun) {
    if (desktopCursorGazeTimer) {
      clearInterval(desktopCursorGazeTimer);
      desktopCursorGazeTimer = null;
    }
    return;
  }
  if (desktopCursorGazeTimer) return;
  desktopCursorGazeTimer = setInterval(() => {
    if (!mainWindow || mainWindow.isDestroyed() || !mainWindow.isVisible() || mainWindow.isMinimized()) {
      syncDesktopCursorGazeTimer();
      return;
    }
    try {
      const pt = screen.getCursorScreenPoint();
      const b = mainWindow.getBounds();
      const cx = b.x + b.width * 0.5;
      const cy = b.y + b.height * 0.35;
      const display = screen.getDisplayMatching(b);
      const halfW = Math.max(240, display.workArea.width * 0.5);
      const halfH = Math.max(180, display.workArea.height * 0.5);
      const dx = Math.max(-1, Math.min(1, Number(((pt.x - cx) / halfW).toFixed(3))));
      const dy = Math.max(-1, Math.min(1, Number(((cy - pt.y) / halfH).toFixed(3))));
      if (
        Math.abs(dx - lastDesktopCursorDir.dx) < 0.01 &&
        Math.abs(dy - lastDesktopCursorDir.dy) < 0.01
      ) {
        return;
      }
      lastDesktopCursorDir = { dx, dy };
      sendToWindow("stage:desktop-cursor-dir", lastDesktopCursorDir);
    } catch {
      // Headless or unsupported display server.
    }
  }, 83);
  desktopCursorGazeTimer.unref();
}

function resolveCompositorPerchBackend(): MultiCompositorPerchBackend {
  return resolveMultiCompositorPerchBackend({ env: process.env, platform: process.platform });
}

function resolvePerchBackend(): PerchBackend {
  return toSharedPerchBackend(resolveCompositorPerchBackend());
}

function getEffectivePerchStatus(): PerchStatus {
  if (windowPerchController) return windowPerchController.getStatus();
  const backend = resolvePerchBackend();
  if (!config.value.windowPerching) {
    return {
      ...DEFAULT_PERCH_STATUS,
      backend,
    };
  }
  return {
    ...latestPerchStatus,
    backend,
  };
}

function perchDisplaysNow(): PerchDisplay[] {
  const primaryId = screen.getPrimaryDisplay().id;
  return screen.getAllDisplays().map((d) => ({
    id: String(d.id),
    workArea: { ...d.workArea },
    bounds: { ...d.bounds },
    scaleFactor: Number.isFinite(d.scaleFactor) && d.scaleFactor > 0 ? d.scaleFactor : 1,
    primary: d.id === primaryId,
  }));
}

function syncUpdaterInhibitor(kind: UpdateInhibitorKind, active: boolean, detail?: string): void {
  const existing = updaterInhibitors.get(kind);
  if (active) {
    desiredUpdaterInhibitors.set(kind, detail);
    if (!existing && autoUpdaterHandle) {
      updaterInhibitors.set(kind, autoUpdaterHandle.acquireInhibitor(kind, detail));
    }
    return;
  }
  desiredUpdaterInhibitors.delete(kind);
  if (existing) {
    updaterInhibitors.delete(kind);
    existing.release();
  }
}

function replayUpdaterInhibitors(): void {
  for (const lease of updaterInhibitors.values()) {
    lease.release();
  }
  updaterInhibitors.clear();
  if (!autoUpdaterHandle) return;
  for (const [kind, detail] of desiredUpdaterInhibitors.entries()) {
    updaterInhibitors.set(kind, autoUpdaterHandle.acquireInhibitor(kind, detail));
  }
}

function sendCompanionStateEnums(): void {
  const enums = daemon?.getCompanionState()?.toStagePresenceEnums();
  if (!enums) return;
  sendToWindow("stage:companion-state-enums", enums);
}

interface MainStageEmbodimentConfig {
  oculesicsGaze: boolean;
  neuralFaceGesture: boolean;
  gpuVramGb: number;
  gpuFreeVramGb: number | null;
  gpuName: string | null;
  audio2FaceEndpointUrl: string;
  gestureEndpointUrl: string;
}

interface CachedStageGpuTelemetry {
  gpuVramGb: number;
  gpuFreeVramGb: number | null;
  gpuName: string | null;
}

let cachedStageGpuTelemetry: CachedStageGpuTelemetry | null = null;
let stageGpuProbePromise: Promise<void> | null = null;
let latestStageNeuralTelemetry: StageNeuralAnimationTelemetry | null = null;

function resolveStageGpuTelemetry(): CachedStageGpuTelemetry {
  const GIB = 1024 ** 3;
  const rec = daemon?.getResourceGovernor()?.recommendProfile();
  if (rec && rec.totalVramBytes > 0) {
    const totalGb = Number((rec.totalVramBytes / GIB).toFixed(1));
    const freeGb =
      rec.freeVramBytes > 0 ? Number((rec.freeVramBytes / GIB).toFixed(1)) : null;
    return {
      gpuVramGb: totalGb,
      gpuFreeVramGb: freeGb,
      gpuName: cachedStageGpuTelemetry?.gpuName ?? null,
    };
  }
  if (cachedStageGpuTelemetry) {
    return { ...cachedStageGpuTelemetry };
  }
  return { gpuVramGb: 0, gpuFreeVramGb: null, gpuName: null };
}

function ensureStageGpuTelemetryProbed(): void {
  if (cachedStageGpuTelemetry || stageGpuProbePromise) return;
  stageGpuProbePromise = probeLocalHardware({ measureBandwidth: false })
    .then((profile) => {
      const GIB = 1024 ** 3;
      const totalGb =
        profile.totalVramBytes > 0 ? Number((profile.totalVramBytes / GIB).toFixed(1)) : 0;
      const freeGb =
        profile.freeVramBytes > 0 ? Number((profile.freeVramBytes / GIB).toFixed(1)) : null;
      cachedStageGpuTelemetry = {
        gpuVramGb: totalGb,
        gpuFreeVramGb: freeGb,
        gpuName: profile.gpuName ?? null,
      };
      const gov = daemon?.getResourceGovernor();
      if (gov && gov.recommendProfile().totalVramBytes <= 0 && profile.totalVramBytes > 0) {
        gov.setHardwareProfile(profile);
      }
      if (mainWindow && !mainWindow.isDestroyed()) {
        sendToWindow("stage:embodiment-config", readStageEmbodimentConfig());
      }
      settings.sendNeuralAnimationStatus(getStageNeuralAnimationStatus());
    })
    .catch(() => {
      // Leave cachedStageGpuTelemetry null on transient probe error; never fabricate VRAM.
    })
    .finally(() => {
      stageGpuProbePromise = null;
    });
}

function readStageEmbodimentConfig(overrides?: {
  oculesicsGaze?: boolean;
  neuralFaceGesture?: boolean;
  audio2FaceEndpointUrl?: string;
  gestureEndpointUrl?: string;
}): MainStageEmbodimentConfig {
  ensureStageGpuTelemetryProbed();
  const rawStage = (config.value as unknown as Record<string, unknown>)["stage"];
  const rec =
    typeof rawStage === "object" && rawStage !== null ? (rawStage as Record<string, unknown>) : null;
  const gpu = resolveStageGpuTelemetry();
  const rawA2f =
    overrides?.audio2FaceEndpointUrl !== undefined
      ? overrides.audio2FaceEndpointUrl
      : typeof rec?.["audio2faceEndpoint"] === "string"
        ? rec["audio2faceEndpoint"]
        : "";
  const rawGlsm =
    overrides?.gestureEndpointUrl !== undefined
      ? overrides.gestureEndpointUrl
      : typeof rec?.["gestureLsmEndpoint"] === "string"
        ? rec["gestureLsmEndpoint"]
        : "";
  return {
    oculesicsGaze:
      overrides?.oculesicsGaze !== undefined
        ? overrides.oculesicsGaze
        : rec?.["oculesicsGaze"] !== false,
    neuralFaceGesture:
      overrides?.neuralFaceGesture !== undefined
        ? overrides.neuralFaceGesture
        : rec?.["neuralFaceGesture"] === true,
    gpuVramGb: gpu.gpuVramGb,
    gpuFreeVramGb: gpu.gpuFreeVramGb,
    gpuName: gpu.gpuName,
    audio2FaceEndpointUrl: rawA2f.trim(),
    gestureEndpointUrl: rawGlsm.trim(),
  };
}

function getStageNeuralAnimationStatus(): StageNeuralAnimationTelemetry {
  const emb = readStageEmbodimentConfig();
  const live = latestStageNeuralTelemetry;
  const enabled = emb.neuralFaceGesture === true;
  if (
    live &&
    live.enabled === enabled &&
    live.audio2faceEndpoint === emb.audio2FaceEndpointUrl &&
    live.gestureLsmEndpoint === emb.gestureEndpointUrl
  ) {
    return {
      ...live,
      gpuVramGb: live.gpuVramGb > 0 ? live.gpuVramGb : emb.gpuVramGb,
      gpuFreeVramGb: live.gpuFreeVramGb ?? emb.gpuFreeVramGb,
      gpuName: live.gpuName ?? emb.gpuName,
    };
  }
  const eligible = enabled && emb.gpuVramGb >= 16 && !config.value.handsOff && !fullscreenGameActive;
  const faceProvider = !eligible
    ? "heuristic-zero-vram"
    : emb.audio2FaceEndpointUrl
      ? "loopback-neural"
      : "audio-dsp-arkit52";
  const gestureProvider = !eligible
    ? "heuristic-zero-vram"
    : emb.gestureEndpointUrl
      ? "loopback-neural"
      : "prosody-smplx-stream";
  const reason = !enabled
    ? "Opt-in neural face & gesture adapters are off (0-VRAM heuristics active)."
    : config.value.handsOff
      ? "Hands-Off active; yielding neural avatar adapter to 0-VRAM heuristics."
      : fullscreenGameActive
        ? "Game Mode active; yielding GPU VRAM to game and using 0-VRAM heuristics."
        : emb.gpuVramGb < 16
          ? `Requires >= 16 GB VRAM (detected ${emb.gpuVramGb.toFixed(1)} GB); using 0-VRAM heuristics.`
          : `Ready (${emb.gpuVramGb.toFixed(1)} GB VRAM).`;
  return {
    enabled,
    gpuVramGb: emb.gpuVramGb,
    gpuFreeVramGb: emb.gpuFreeVramGb,
    gpuName: emb.gpuName,
    eligible,
    reason,
    faceProvider,
    faceFramesProcessed: live?.faceFramesProcessed ?? 0,
    gestureProvider,
    gestureFramesProcessed: live?.gestureFramesProcessed ?? 0,
    audio2faceEndpoint: emb.audio2FaceEndpointUrl,
    gestureLsmEndpoint: emb.gestureEndpointUrl,
    updatedAtMs: live?.updatedAtMs ?? Date.now(),
  };
}

function sanitizeMainPeripheralCue(raw: unknown): {
  thoughtId: string;
  cue: "head_tilt" | "brow_raise" | "terminal_glance" | "hologram_tint";
  targetHint: "none" | "viewer" | "active_window" | "terminal";
  intensity: number;
  atMs: number;
} | null {
  if (!raw || typeof raw !== "object") return null;
  const rec = raw as Record<string, unknown>;
  const cue = rec["cue"];
  const targetHint = rec["targetHint"];
  if (
    cue !== "head_tilt" &&
    cue !== "brow_raise" &&
    cue !== "terminal_glance" &&
    cue !== "hologram_tint"
  ) {
    return null;
  }
  const safeTarget: "none" | "viewer" | "active_window" | "terminal" =
    targetHint === "viewer" || targetHint === "active_window" || targetHint === "terminal"
      ? targetHint
      : "none";
  const intensity =
    typeof rec["intensity"] === "number" && Number.isFinite(rec["intensity"])
      ? Math.max(0.1, Math.min(1, rec["intensity"]))
      : 0.5;
  return {
    thoughtId: typeof rec["thoughtId"] === "string" ? rec["thoughtId"].slice(0, 80) : "",
    cue,
    targetHint: safeTarget,
    intensity,
    atMs: typeof rec["atMs"] === "number" && Number.isFinite(rec["atMs"]) ? rec["atMs"] : Date.now(),
  };
}

function sanitizeMainSharedAttentionGaze(raw: unknown): {
  targetKind: "none" | "viewer" | "active_window" | "text_caret" | "failing_terminal";
  dx: number;
  dy: number;
  confidence: number;
  holdSec?: number;
  bindingId?: string | null;
} | null {
  if (!raw || typeof raw !== "object") return null;
  const rec = raw as Record<string, unknown>;
  const kind = rec["targetKind"];
  if (
    kind !== "none" &&
    kind !== "viewer" &&
    kind !== "active_window" &&
    kind !== "text_caret" &&
    kind !== "failing_terminal"
  ) {
    return null;
  }
  const dx =
    typeof rec["dx"] === "number" && Number.isFinite(rec["dx"])
      ? Math.max(-1, Math.min(1, rec["dx"]))
      : 0;
  const dy =
    typeof rec["dy"] === "number" && Number.isFinite(rec["dy"])
      ? Math.max(-1, Math.min(1, rec["dy"]))
      : 0;
  const confidence =
    typeof rec["confidence"] === "number" && Number.isFinite(rec["confidence"])
      ? Math.max(0, Math.min(1, rec["confidence"]))
      : 0.8;
  const holdSec =
    typeof rec["holdSec"] === "number" && Number.isFinite(rec["holdSec"])
      ? Math.max(0.35, Math.min(3.0, rec["holdSec"]))
      : undefined;
  const rawBindingId = rec["bindingId"];
  const bindingId =
    typeof rawBindingId === "string" && /^[a-zA-Z0-9._:-]{1,120}$/.test(rawBindingId)
      ? rawBindingId
      : rawBindingId === null
        ? null
        : undefined;
  return {
    targetKind: kind,
    dx,
    dy,
    confidence,
    ...(holdSec !== undefined ? { holdSec } : {}),
    ...(bindingId !== undefined ? { bindingId } : {}),
  };
}

function sendStageMissionUpdate(pinned: PinnedMissionView | null): void {
  if (!pinned) {
    syncUpdaterInhibitor("mission-active", false);
    sendToWindow("stage:mission-update", null);
    return;
  }
  const activeIdx = pinned.steps.findIndex((s) => s.state === "running");
  const nextPendingIdx = pinned.steps.findIndex(
    (s) => s.state === "waiting" || s.state === "asking",
  );
  const stepIndex = activeIdx >= 0 ? activeIdx : nextPendingIdx >= 0 ? nextPendingIdx : 0;
  const activeStepTitle = pinned.steps[stepIndex]?.title ?? pinned.title;
  const status =
    pinned.state === "running"
      ? "running"
      : pinned.state === "planned" || pinned.state === "awaiting_approval"
        ? "active"
        : pinned.state === "blocked"
          ? "paused"
          : pinned.state === "completed"
            ? "completed"
            : "cancelled";
  syncUpdaterInhibitor(
    "mission-active",
    status === "running" || status === "active" || status === "paused",
    pinned.title,
  );
  sendToWindow("stage:mission-update", {
    missionId: pinned.id,
    status,
    title: pinned.title,
    activeStepTitle,
    stepIndex,
    totalSteps: pinned.steps.length,
  });
}

function syncEffectiveClickThrough(): void {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  const effectiveWindowMode = win32MpoGuard.effectiveWindowMode();
  if (effectiveWindowMode === "solid-docked" || process.platform === "linux") {
    silhouettePassThrough = false;
  }
  const decision = resolveMainWindowIgnoreMouseEvents({
    platform: process.platform,
    windowMode: effectiveWindowMode,
    userClickThrough: clickThrough,
    perchDodging: perchTempClickThrough,
    silhouettePassThrough,
  });
  if (process.platform === "linux" && linuxInputRegion) {
    // Strictly input-only region control (never unpadded `win.setShape()`).
    linuxInputRegion.setFullPassThrough(decision.ignore);
  }
  if (decision.ignore) {
    mainWindow.setIgnoreMouseEvents(true, { forward: decision.forward });
  } else {
    mainWindow.setIgnoreMouseEvents(false);
  }
}

function setSilhouettePassThrough(passThrough: boolean): void {
  // On Linux X11/Wayland, Electron's `{ forward: true }` cannot deliver pointer events back once
  // ignored, and solid-docked windows are opaque — never engage automatic silhouette pass-through.
  const effective =
    process.platform === "linux" || win32MpoGuard.effectiveWindowMode() === "solid-docked"
      ? false
      : passThrough;
  if (silhouettePassThrough === effective) return;
  silhouettePassThrough = effective;
  syncEffectiveClickThrough();
}

async function setQuietForOneHour(active: boolean): Promise<void> {
  if (quietOneHourTimer) {
    clearTimeout(quietOneHourTimer);
    quietOneHourTimer = null;
  }
  await config.update({ doNotDisturb: active }).catch((error: unknown) => {
    console.warn("[stage] failed to persist quiet-1h posture:", error);
  });
  if (active) {
    quietOneHourTimer = setTimeout(() => {
      quietOneHourTimer = null;
      void config
        .update({ doNotDisturb: false })
        .then(() => {
          sendPresence();
          rebuildTrayMenu();
        })
        .catch(() => undefined);
    }, 60 * 60 * 1000);
    quietOneHourTimer.unref();
  }
  sendPresence();
  rebuildTrayMenu();
}

function syncContextTaintFromBrain(): void {
  const taint = daemon?.getBrain()?.getContextTaintState();
  if (!taint) return;
  const next = taint.readOutsideText || taint.visualTaint;
  if (next !== latestContextTainted) {
    latestContextTainted = next;
    sendToWindow("chat:context-taint", next);
    sendPresence();
  }
}

async function clearContextTaint(): Promise<{ cleared: boolean }> {
  if (brain) {
    const res = await brain.clearContextTaintWithExcision();
    daemon?.getHandoffContinuity()?.clearThread();
    latestContextTainted = false;
    sendToWindow("chat:context-taint", false);
    sendPresence();
    return { cleared: res.cleared };
  }
  if (attachedClient) {
    const res = await attachedClient
      .call<{ cleared?: boolean }>("chat.clearContextTaint")
      .catch(() => ({ cleared: false }));
    if (res?.cleared) {
      latestContextTainted = false;
      sendToWindow("chat:context-taint", false);
      sendPresence();
    }
    return { cleared: res?.cleared === true };
  }
  return { cleared: false };
}

function collectDesktopRedactionExtras(): Pick<
  ConfigRedactionSource,
  "ideBridge" | "wasmPlugins" | "station" | "publisherKeys"
> {
  const fromDaemon = daemon?.getRedactionConfigExtras() ?? {};
  const liveIdeBridge =
    ideBridge !== null
      ? {
          ...(fromDaemon.ideBridge ?? {}),
          bearerToken: ideBridge.bearerToken,
          ...(ideBridge.url ? { endpoint: ideBridge.url } : {}),
        }
      : fromDaemon.ideBridge;
  return {
    ...fromDaemon,
    ...(liveIdeBridge ? { ideBridge: liveIdeBridge } : {}),
  };
}

function sendCustomBrainTelemetry(): void {
  const models = config.value.customBrain.models;
  const kinds: CustomBrainDebugTelemetry["kinds"] = {
    "huggingface-gguf": 0,
    "local-gguf": 0,
    "enterprise-openai": 0,
  };
  for (const m of models) {
    kinds[m.kind] += 1;
  }
  const resolvedTier = daemon?.getResourceGovernor()?.recommendProfile().tier ?? "16gb";
  const telemetry: CustomBrainDebugTelemetry = {
    configuredVramProfile: config.value.hardware.vramBudgetProfile,
    resolvedVramTier: resolvedTier,
    cpuRamCapMb: config.value.hardware.cpuRamCapMb,
    activeCustomBrainId: config.value.customBrain.activeCustomBrainId,
    customModelCount: models.length,
    kinds,
  };
  sendToWindow("stage:custom-brain-telemetry", telemetry);
}

/** Layout rects are physical pixels on Windows and X11; perching and work presence agree. */
const LAYOUT_IS_PHYSICAL =
  process.platform === "win32" ||
  (process.platform === "linux" && linuxDesktopEnv?.sessionType === "x11");

/** "Go where she works": she can be sent on visits, even with perching off. */
function perchTravelOn(): boolean {
  return config.value.goWhereSheWorks !== false && !quitting;
}

/**
 * The perch controller is moving her window: perching is on, or a visit or travel trip is under
 * way. Not merely because "go where she works" is on: at rest with perching off, resizing is as
 * it always was.
 */
function perchMayMoveStage(): boolean {
  return windowPerchController?.isMovingStage() === true;
}

/** The safety inputs perching and work presence both pause on. */
function perchGateNow(): Omit<PerchGateState, "enabled" | "travel"> {
  return {
    windowVisible: Boolean(mainWindow && !mainWindow.isDestroyed() && mainWindow.isVisible()),
    windowMode: win32MpoGuard.effectiveWindowMode(),
    handsOff: config.value.handsOff,
    gameActive: fullscreenGameActive || Boolean(gameWatch?.current()),
    screenLocked,
  };
}

function syncWindowPerching(): void {
  const enabled = config.value.windowPerching === true && !quitting;
  const travel = perchTravelOn();
  if (!enabled && !travel && !windowPerchController) {
    const backend = resolvePerchBackend();
    const offStatus: PerchStatus = { ...DEFAULT_PERCH_STATUS, backend };
    latestPerchStatus = offStatus;
    latestPerchTelemetry = { ...DEFAULT_PERCH_TELEMETRY, backend };
    settings?.sendPerchStatus(offStatus);
    return;
  }
  if (!windowPerchController) {
    const compositorBackend = resolveCompositorPerchBackend();
    windowPerchController = new WindowPerchController({
      backend: compositorBackend,
      sourceIsPhysicalPixels: LAYOUT_IS_PHYSICAL,
      kwin: linuxDesktopEnv?.isKdeWayland
        ? {
            appId: app.getName(),
            title: WINDOW_TITLE,
            scriptDir: join(userCacheDir(), "kwin-perch"),
            onRestoreCornerHelper: async (corner) => {
              if (quitting || !linuxDesktopEnv?.isKdeWayland) return;
              removeKwinHelper = await installKwinHelper({
                appId: app.getName(),
                title: WINDOW_TITLE,
                scriptPath: join(userCacheDir(), "kwin-helper.js"),
                margin: CORNER_MARGIN,
                initialCorner: corner,
                ownPid: process.pid,
              });
              canResize = removeKwinHelper !== null;
            },
          }
        : undefined,
      wayland: {
        appId: app.getName(),
        title: WINDOW_TITLE,
        env: process.env,
      },
      inputRegion: linuxInputRegion,
      getLayout: async () => (await daemon?.getPlatformAdapter()?.windowManager.layout()) ?? null,
      getDisplays: perchDisplaysNow,
      getCursorPoint: () => {
        try {
          return screen.getCursorScreenPoint();
        } catch {
          return null;
        }
      },
      getStageBounds: () =>
        mainWindow && !mainWindow.isDestroyed() ? mainWindow.getBounds() : null,
      setStageBounds: (rect) => {
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.setBounds(rect, false);
          // A restore rect can change her size: the crop follows in the same task. Main's `drawn`
          // can be stale here: the page flips her drawn side while compact without telling main
          // (both sides give the same compact crop). Her body stays put on the fixed page, but the
          // box can sit off the window until the page's next layout request. The settle net,
          // `dockWindowToEdge` and `resetWindowToPrimary` share this.
          const crop = stage?.cropState();
          if (stage && crop && (rect.width !== crop.width || rect.height !== crop.height)) {
            stage.showCrop({ width: rect.width, height: rect.height }, crop.drawn);
            sendStageCrop();
          }
        }
      },
      ownPid: process.pid,
      skipApps: () => config.value.sight.watchSkip,
      exclusionPolicy: () => daemon?.getMemoryStore()?.getExclusionPolicy() ?? null,
      onDodgeClickThroughChange: (on) => {
        perchTempClickThrough = on;
        syncEffectiveClickThrough();
      },
      onStatusChange: (status) => {
        latestPerchStatus = status;
        settings?.sendPerchStatus(status);
        rebuildTrayMenu();
        sendPresence();
        // Paused, he is dragging her, or her bridge failed to start: she comes home and nothing
        // waits on her.
        if (perchStatusEndsPresence(status)) workPresence?.onPause();
      },
      onTelemetryChange: (telemetry) => {
        latestPerchTelemetry = telemetry;
        sendToWindow("stage:perch-telemetry", telemetry);
      },
    });
    workPresence = createWorkPresence(windowPerchController);
  }
  const wasVisiting = windowPerchController.isVisiting();
  windowPerchController.syncGate({ enabled, travel, ...perchGateNow() });
  // "Go where she works" turned off mid-visit: she comes home and nothing waits on her.
  if (!travel && wasVisiting) workPresence?.onPause();
}

/** Work presence on the perch controller's visits; geometry only (see workPresence.ts). */
function createWorkPresence(perch: WindowPerchController): WorkPresenceController {
  return new WorkPresenceController({
    enabled: perchTravelOn,
    perch,
    pauseReason: workPresencePauseReason,
    // M2: the displays the perch clamps her into, so a placement is never shifted by a panel.
    displays: () => perch.placementDisplays(),
    // The perch controller's conversion of layout rects; a null window scales each rect by the
    // display nearest to it, which is right for a target on another monitor.
    toLogical: (rect) =>
      convertPhysicalWindowRectToDip(rect, {
        sourceIsPhysicalPixels: LAYOUT_IS_PHYSICAL,
        displays: perchDisplaysNow(),
        getMainWindow: () => null,
      }).dipRect,
    stageSize: workPresenceStageSize,
    // RB45: fixed-size windows are already big, so her balloon never opens below her in them.
    grownSize: () => (canResize ? { ...WINDOW_EXPANDED } : workPresenceStageSize()),
    currentStageRect: () => perch.getLiveStageBounds(),
    reach: () => latestReachGeometry,
    uiOpen: () => latestUiOpenState,
    sendToStage: (msg) => sendToWindow("stage:work-presence", msg),
    now: () => Date.now(),
    setTimeout,
    clearTimeout,
  });
}

function workPresencePauseReason(): PerchPauseReason {
  const gated = resolvePerchPauseReason({ ...perchGateNow(), enabled: true });
  if (gated !== null) return gated;
  return latestPerchStatus.state === "paused" ? latestPerchStatus.pauseReason : null;
}

/** Her window is compact during a trip (the renderer holds the balloon back) if it can resize. */
function workPresenceStageSize(): { width: number; height: number } {
  const bounds = mainWindow && !mainWindow.isDestroyed() ? mainWindow.getBounds() : null;
  if (canResize || bounds === null) return { ...WINDOW_COMPACT };
  return { width: bounds.width, height: bounds.height };
}

/** A work target from the daemon (in-process or attached), parsed again here: geometry only. */
function handleWorkTarget(raw: unknown): Promise<WorkTargetReply> {
  const target = parseWorkTarget(raw);
  if (target === null || workPresence === null) return Promise.resolve({ outcome: "gated" });
  return workPresence.handle(target);
}

function resolveSubtitlesOverlayBackend(): LiveSubtitlesStatus["overlayBackend"] {
  if (linuxDesktopEnv?.isKdeWayland) return "kwin-wayland";
  if (process.platform === "linux" && linuxDesktopEnv?.sessionType === "wayland") {
    return "wayland-fallback";
  }
  return "electron-overlay";
}

function getEffectiveSubtitlesStatus(): LiveSubtitlesStatus {
  if (liveSubtitlesController) return liveSubtitlesController.getStatus();
  const overlayBackend = resolveSubtitlesOverlayBackend();
  const cfg = config.value.liveSubtitles;
  if (!cfg.enabled) {
    return {
      ...DEFAULT_LIVE_SUBTITLES_STATUS,
      ...cfg,
      enabled: false,
      state: "off",
      overlayBackend,
    };
  }
  return {
    ...latestSubtitlesStatus,
    ...cfg,
    overlayBackend,
  };
}

function syncLiveSubtitles(): void {
  const cfg = config.value.liveSubtitles;
  const enabled = cfg.enabled === true && !quitting;
  if (!enabled && !liveSubtitlesController) {
    const overlayBackend = resolveSubtitlesOverlayBackend();
    const offStatus: LiveSubtitlesStatus = {
      ...DEFAULT_LIVE_SUBTITLES_STATUS,
      ...cfg,
      enabled: false,
      state: "off",
      overlayBackend,
    };
    latestSubtitlesStatus = offStatus;
    latestSubtitlesTelemetry = {
      ...DEFAULT_LIVE_SUBTITLES_TELEMETRY,
      ...offStatus,
    };
    settings?.sendSubtitlesStatus(offStatus);
    sendToWindow("stage:subtitles-telemetry", latestSubtitlesTelemetry);
    return;
  }
  if (!liveSubtitlesController) {
    const overlay = new SubtitlesOverlayWindow({
      appOrigin: APP_ORIGIN,
      linuxDesktopEnv,
    });
    const isBrainTurnActive = (): boolean =>
      brain?.isTurnActive() === true || daemon?.getBrain()?.isTurnActive() === true;
    const translateLine = createNonContendingSubtitleTranslator({
      isBrainTurnActive,
      idleLlmTranslate: async (req) => {
        const activeEngine = engine ?? daemon?.getEngine() ?? null;
        if (!activeEngine?.isLoaded() || activeEngine.effectiveLocality?.().leavesMachine) {
          return null;
        }
        return activeEngine.sideQuestion(
          `Translate this short caption line to natural ${req.targetLanguage || "English"}. Reply ONLY with the translated caption line.`,
          req.text,
          req.signal,
        );
      },
    });
    const subtitlesGovernor = daemon?.getResourceGovernor() ?? undefined;
    liveSubtitlesController = new LiveSubtitlesController({
      modelsCacheDir: join(modelsDir(), "speech"),
      mayDownload: (key) => config.value.helperModels[key] === true,
      acquireSpeakerEars: (on) => daemon?.getReach()?.setHearingReason("liveSubtitles", on) ?? null,
      getTranscriber: () => daemon?.getReach()?.clipTranscriber ?? null,
      overlay,
      translateLine,
      isBrainTurnActive,
      ...(subtitlesGovernor ? { resourceGovernor: subtitlesGovernor } : {}),
      onStatusChange: (status) => {
        latestSubtitlesStatus = status;
        settings?.sendSubtitlesStatus(status);
        rebuildTrayMenu();
        sendPresence();
      },
      onTelemetryChange: (telemetry) => {
        latestSubtitlesTelemetry = telemetry;
        sendToWindow("stage:subtitles-telemetry", telemetry);
      },
    });
  }
  liveSubtitlesController.syncGate({
    config: { ...cfg, enabled },
    handsOff: config.value.handsOff,
    screenLocked,
  });
}

async function setLiveSubtitlesEnabled(on: boolean): Promise<void> {
  await config.update({
    liveSubtitles: { ...config.value.liveSubtitles, enabled: on },
  });
  syncLiveSubtitles();
  sendToWindow("app:state", appState(false));
  sendPresence();
}

async function setLiveSubtitlesMode(mode: LiveSubtitlesMode): Promise<void> {
  await config.update({
    liveSubtitles: { ...config.value.liveSubtitles, mode },
  });
  syncLiveSubtitles();
  sendPresence();
}

async function setLiveSubtitlesDualLine(on: boolean): Promise<void> {
  await config.update({
    liveSubtitles: { ...config.value.liveSubtitles, dualLine: on },
  });
  syncLiveSubtitles();
}

function webcamPauseDetail(reason: Exclude<WebcamPauseReason, null>): string {
  switch (reason) {
    case "hands-off":
      return "Paused while Hands-Off is active (camera released).";
    case "screen-locked":
      return "Paused while the screen is locked or suspended (camera released).";
    case "game-mode":
      return "Paused during Game Mode (camera released).";
    case "hidden":
      return "Paused while the avatar window is hidden (camera released).";
  }
}

function getEffectiveWebcamStatus(): WebcamPresenceStatus {
  if (!isCameraPipelineEnabled()) {
    return {
      enabled: false,
      state: "off",
      detail: DEFAULT_WEBCAM_OFF_DETAIL,
      present: false,
      pauseReason: null,
    };
  }
  const pauseReason = currentWebcamPauseReason();
  if (pauseReason !== null) {
    return {
      enabled: true,
      state: "paused",
      detail: webcamPauseDetail(pauseReason),
      present: false,
      pauseReason,
    };
  }
  if (!webcamStatus.enabled || webcamStatus.state === "off" || webcamStatus.state === "paused") {
    return {
      enabled: true,
      state: "starting",
      detail: config.value.hologramMode
        ? "Starting Hologram Mode (RAM-only webcam tracking)…"
        : "Starting local webcam presence…",
      present: false,
      pauseReason: null,
    };
  }
  return webcamStatus;
}

function syncMainWebcamStatus(): void {
  const next = getEffectiveWebcamStatus();
  webcamStatus = next;
  settings?.sendWebcamStatus(next);
  syncHologramWindowTracker();
  syncWindowPerching();
  syncLiveSubtitles();
}

function gameOnCard(): Promise<string | null> {
  const adapter = daemon?.getPlatformAdapter();
  return adapter ? adapter.gameDetector.activeFullscreenGame() : cardGameOnCard();
}

function appState(showNotice: boolean): AppState {
  const modelBundle = modelFiles.bundle();
  const modelRevision = modelFiles.revision();
  const modelUrl = modelBundle
    ? `${SCHEME}://model/${modelRevision}/${modelBundle.entry.split("/").map(encodeURIComponent).join("/")}`
    : null;
  const modelHash = modelBundle?.hash ?? null;
  const modelFraming = modelHash ? (config.value.avatarFraming[modelHash] ?? null) : null;
  const info = modelBundle?.info;
  const modelCredit = info ? { name: info.name, terms: info.comment.slice(0, 1500) } : null;
  const effectiveWindowMode = win32MpoGuard.effectiveWindowMode();
  return {
    modelUrl,
    modelHash,
    modelFraming,
    modelCredit,
    notice: UNOFFICIAL_NOTICE,
    showNotice,
    autoListen: config.value.voice.alwaysListening,
    fixedSize: !canResize && effectiveWindowMode !== "solid-docked",
    windowMode: effectiveWindowMode,
    lowPowerStage: config.value.lowPowerStage || stageYieldLowPower,
    stageFullFrameRate: config.value.stageFullFrameRate,
    webcamPresence: config.value.webcamPresence,
    hologramMode: config.value.hologramMode,
    hologramShader: config.value.hologramShader,
    musicReactive: config.value.musicReactive,
    magneticChatState: config.value.magneticChat ?? null,
    windowPerching: config.value.windowPerching,
    liveSubtitles: config.value.liveSubtitles.enabled,
    clickThrough,
    inferenceBackend:
      daemon?.getEffectiveInferenceLocality() ??
      attachedPresence?.effectiveLocality ??
      describeEffectiveInferenceLocality({
        inference: config.value.inference,
        binding: config.value.routing.bindings["default"] ?? null,
        providers: config.value.providers,
      }),
    brainDownloading,
    stageCrop: stage?.cropState() ?? null,
    ...({ stageEmbodiment: readStageEmbodimentConfig() } as Record<string, unknown>),
  } as AppState;
}

/** The stage's page, or null when the stage is gone or its page is destroyed. */
function stageContents(): Electron.WebContents | null {
  const contents = stage?.contents ?? null;
  return contents !== null && !contents.isDestroyed() ? contents : null;
}

function sendToWindow(channel: string, payload?: unknown): void {
  if (mainWindow && !mainWindow.isDestroyed()) stageContents()?.send(channel, payload);
}

/** Tells the window whenever IDE sessions come or go, so its cards ask "can open" again. */
function watchIdeClients(bridge: IdeBridgeServer | null): void {
  stopWatchingIdeClients?.();
  stopWatchingIdeClients =
    bridge?.onClientsChanged(() => sendToWindow("ide-bridge:clients-changed")) ?? null;
}

/** Tells the page which part of itself her window shows. */
function sendStageCrop(): void {
  if (stage) sendToWindow("stage:crop", stage.cropState());
}

/** `--import-model` runs without her daemon: the store it opens to seal the model's key with. */
let commandLineImportStore: EncryptedStore | null = null;

const modelFiles = createModelFiles({
  encryptedStore: () => daemon?.getEncryptedStore() ?? commandLineImportStore,
  scheme: SCHEME,
  appOrigin: APP_ORIGIN,
  rendererDir: RENDERER_DIR,
  bundledRoot: resolveBundledRoot(app.getAppPath()),
  sendToWindow,
  appState,
  defaultModelPath: join(
    resolveBundledRoot(app.getAppPath()),
    "assets",
    "models",
    "ai-navigator",
    "ai-navigator.pmx",
  ),
});
const { loadModelBundle, packIntoBundle, registerProtocol, importModel, importModelFile, removeModel } =
  modelFiles;

function defaultPosition(size: { width: number; height: number }): { x: number; y: number } {
  const area = screen.getPrimaryDisplay().workArea;
  return {
    x: area.x + area.width - size.width - CORNER_MARGIN.right,
    y: area.y + area.height - size.height - CORNER_MARGIN.bottom,
  };
}

const WINDOW_SIZES: Record<WindowLayout, { width: number; height: number }> = {
  compact: WINDOW_COMPACT,
  balloon: WINDOW_EXPANDED,
  log: WINDOW_LOG,
};

function connectedDisplays(): DisplayWorkArea[] {
  const primaryId = screen.getPrimaryDisplay().id;
  return screen.getAllDisplays().map((d) => ({
    id: String(d.id),
    x: d.workArea.x,
    y: d.workArea.y,
    width: d.workArea.width,
    height: d.workArea.height,
    scaleFactor: d.scaleFactor,
    primary: d.id === primaryId,
  }));
}

export function dockWindowToEdge(targetDisplayId: string | null, edge: DockEdge): void {
  if (!mainWindow) return;
  const bounds = mainWindow.getBounds();
  const placement = computeMultiMonitorDock(
    connectedDisplays(),
    targetDisplayId,
    edge,
    { width: bounds.width, height: bounds.height },
  );
  heldCorner = null;
  mainWindow.setBounds({
    x: placement.x,
    y: placement.y,
    width: placement.width,
    height: placement.height,
  });
  // The dock can shrink her to fit the display: the crop follows in the same task. `drawn` is
  // main's last-known side; see the note at the perch restore.
  const crop = stage?.cropState();
  if (stage && crop && (placement.width !== crop.width || placement.height !== crop.height)) {
    stage.showCrop({ width: placement.width, height: placement.height }, crop.drawn);
    sendStageCrop();
  }
}

export function snapWindowToNearestEdge(thresholdPx = 36): DockEdge | null {
  if (!mainWindow) return null;
  const snapped = snapBoundsToMonitorEdge(mainWindow.getBounds(), connectedDisplays(), thresholdPx);
  if (!snapped) return null;
  heldCorner = null;
  mainWindow.setBounds({
    x: snapped.x,
    y: snapped.y,
    width: snapped.width,
    height: snapped.height,
  });
  return snapped.edge;
}

/**
 * `anchor` is the corner the window keeps (RB45): bottom-right, or top-right while her balloon
 * opens below her at a work spot. `drawn` is the side her body is drawn at, which picks the crop.
 */
function resizeWindow(
  layout: WindowLayout,
  anchor: StageAnchor = "bottom",
  drawn: StageDrawnSide = "bottom",
): void {
  if (!mainWindow || !canResize) return;
  const bounds = mainWindow.getBounds();
  const display = screen.getDisplayMatching(bounds);
  const size = fitWindow(WINDOW_SIZES[layout], display.workAreaSize);
  if (bounds.width === size.width && bounds.height === size.height) {
    if (drawn === stage?.cropState().drawn) return;
    // Same size, her body now drawn on the other side: only the crop moves.
    stage?.showCrop(size, drawn);
    sendStageCrop();
    return;
  }
  // On Electron Ozone Wayland, a `resizable: false` window pins `minSize` and `maxSize` to its
  // largest grown dimensions so subsequent `setSize()` shrinks are silently ignored unless we
  // temporarily unlock resizability and min/max bounds around the programmatic resize.
  const unlockForResize = !windowSolidDocked;
  if (unlockForResize) {
    mainWindow.setResizable(true);
    mainWindow.setMinimumSize(1, 1);
    mainWindow.setMaximumSize(0, 0);
  }
  try {
    if (removeKwinHelper || (linuxDesktopEnv?.isKdeWayland && perchMayMoveStage())) {
      // RB67: KWin's perch script keeps her corner when the new size lands, so it must know which
      // corner before Electron commits that size. A commit takes at least one frame, so telling it
      // first is in time.
      windowPerchController?.beforeStageResize(anchor);
      mainWindow.setSize(size.width, size.height);
      stage?.showCrop(size, drawn);
    } else if (anchor === "top") {
      heldCorner = null;
      mainWindow.setBounds(resizeAboutTopRight(bounds, size, display.workArea));
      stage?.showCrop(size, drawn);
    } else {
      const next = resizeAboutCorner(bounds, size, display.workArea, heldCorner);
      heldCorner = next.held;
      mainWindow.setBounds(next.bounds);
      stage?.showCrop(size, drawn);
    }
  } finally {
    if (unlockForResize && mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.setMinimumSize(size.width, size.height);
      mainWindow.setMaximumSize(size.width, size.height);
      mainWindow.setResizable(false);
    }
  }
  sendStageCrop();
  if (perchMayMoveStage()) windowPerchController?.notifyStageSize(size, anchor);
}

function createWindow(options?: { showOnReady?: WindowShowBehavior }): BaseWindow {
  win32MpoGuard.syncConfiguredMode(config.value.windowMode);
  const solidDocked = win32MpoGuard.effectiveWindowMode() === "solid-docked";
  windowSolidDocked = solidDocked;
  const size =
    canResize && !solidDocked
      ? WINDOW_COMPACT
      : fitWindow(WINDOW_EXPANDED, screen.getPrimaryDisplay().workAreaSize);
  const created = createStageWindow(
    { BaseWindow, BrowserWindow, WebContentsView },
    {
      mode: stageModeFor(process.platform, solidDocked),
      onCropChange: () => sendStageCrop(),
      window: {
        ...size,
        ...defaultPosition(size),
        frame: solidDocked,
        transparent: !solidDocked,
        backgroundColor: solidDocked ? "#141824" : "#00000000",
        hasShadow: solidDocked,
        resizable: solidDocked,
        maximizable: false,
        fullscreenable: false,
        skipTaskbar: !solidDocked,
        alwaysOnTop: !solidDocked,
        show: false,
        title: WINDOW_TITLE,
      },
      webPreferences: buildHardenedWebPreferences({
        preload: join(import.meta.dirname, "../preload/index.cjs"),
        isPackaged: app.isPackaged,
        backgroundThrottling: false,
      }),
    },
  );
  stage = created;
  const window = created.window;
  mainWindow = window;
  if (!solidDocked) {
    window.setAlwaysOnTop(true, "floating");
    window.setVisibleOnAllWorkspaces(true);
  }
  if (solidDocked || process.platform === "linux") {
    silhouettePassThrough = false;
  }
  if (process.platform === "linux") {
    linuxInputRegion?.dispose();
    const nativeHandle =
      typeof window.getNativeWindowHandle === "function" ? window.getNativeWindowHandle() : null;
    linuxInputRegion = new LinuxInputRegionController({
      backend: createLinuxInputRegionBackend({
        platform: process.platform,
        env: process.env,
        nativeWindowHandle: nativeHandle,
      }),
    });
  }
  syncEffectiveClickThrough();
  const showOnReady = options?.showOnReady ?? "show";
  if (showOnReady === "show") {
    created.onceReadyToShow(() => window.show());
  } else if (showOnReady === "showInactive") {
    created.onceReadyToShow(() => window.showInactive());
  }
  window.on("close", (event) => {
    if (quitting || recreatingWindow) return;
    event.preventDefault();
    window.hide();
  });
  window.on("hide", () => {
    syncMainWebcamStatus();
    syncDesktopCursorGazeTimer();
    sendPresence();
  });
  window.on("show", () => {
    syncMainWebcamStatus();
    syncDesktopCursorGazeTimer();
    sendPresence();
  });
  window.on("will-move", () => {
    // Only a move by the user, and only on Windows and macOS (KWin reports a drag itself; X11
    // has no such event). He took hold of her mid-visit: with perching off, she stays put.
    const perch = windowPerchController;
    if (!perch?.isVisiting()) return;
    if (!perch.getStatus().enabled) perch.noteSavedPosition(window.getBounds());
    workPresence?.onPause();
  });
  window.on("minimize", () => {
    syncDesktopCursorGazeTimer();
  });
  window.on("restore", () => {
    syncDesktopCursorGazeTimer();
  });
  window.on("closed", () => {
    if (mainWindow === window) {
      mainWindow = null;
      stage = null;
      linuxInputRegion?.dispose();
      linuxInputRegion = null;
    }
    syncMainWebcamStatus();
    syncDesktopCursorGazeTimer();
  });
  // A lock tells the page to stop drawing her only when it happens. A page loaded while the
  // screen is locked (the desktop started locked, or the window was made again) is told now:
  // it listens from its first script on.
  created.contents.on("did-finish-load", () => {
    if (screenLocked && !window.isDestroyed()) created.contents.send("stage:suspend", true);
  });

  if (process.env["AI_CHAN_DEBUG"]) {
    created.contents.on("console-message", (details) => {
      console.log(`[window:${details.level}] ${details.message}`);
    });
  }
  created.contents.on("did-finish-load", sendStageCrop);
  // A page loaded again has no panel yet: it gets her marks as they are.
  created.contents.on("did-finish-load", () => void theseTwo.resync());
  if (!app.isPackaged && process.env["ASTRA_NAVI_SMOKE_FIRST_WINDOW"] === "1") {
    let reported = false;
    created.contents.once("did-finish-load", () => {
      if (reported) return;
      reported = true;
      const bounds = window.getBounds();
      console.log(
        `[astra-smoke] FIRST_WINDOW_READY ${JSON.stringify({
          url: created.contents.getURL(),
          title: window.getTitle(),
          execPath: process.execPath,
          electronVersion: process.versions.electron,
          attachedMode,
          width: bounds.width,
          height: bounds.height,
        })}`,
      );
      setTimeout(() => {
        if (!quitting) app.quit();
      }, 150);
    });
    created.contents.once("did-fail-load", (_ev, code, description, validatedURL) => {
      if (reported) return;
      reported = true;
      console.error(
        `[astra-smoke] FIRST_WINDOW_FAILED ${JSON.stringify({ code, description, validatedURL })}`,
      );
      app.exit(1);
    });
  }
  attachNavigationGuards(created.contents, {
    kind: "app-origin",
    appOrigin: APP_ORIGIN,
    allowedPathnames: ["/", "/index.html"],
  });
  void created.contents.loadURL(`${APP_ORIGIN}/index.html`);
  return window;
}

function restrictPermissions(): void {
  const isOurWindow = (contents: Electron.WebContents | null): boolean =>
    contents !== null && contents === stageContents();
  session.defaultSession.setPermissionRequestHandler(
    (contents, permission, callback, details) => {
      const mediaDetails = details as Electron.MediaAccessPermissionRequest | undefined;
      callback(
        isOurWindow(contents) &&
          permission === "media" &&
          evaluateMediaPermissionRequest({
            isTrustedWindow: true,
            appOrigin: APP_ORIGIN,
            permission,
            contentsUrl: contents.getURL(),
            requestingUrl: mediaDetails?.requestingUrl,
            securityOrigin: mediaDetails?.securityOrigin,
            isMainFrame: mediaDetails?.isMainFrame,
            mediaTypes: mediaDetails?.mediaTypes,
            webcamPresenceAllowed: isWebcamPresencePermitted(),
          }),
      );
    },
  );
  session.defaultSession.setPermissionCheckHandler(
    (contents, permission, requestingOrigin, details) => {
      return (
        isOurWindow(contents) &&
        permission === "media" &&
        evaluateMediaPermissionCheck({
          isTrustedWindow: true,
          appOrigin: APP_ORIGIN,
          permission,
          contentsUrl: contents?.getURL(),
          requestingOrigin,
          requestingUrl: details.requestingUrl,
          securityOrigin: details.securityOrigin,
          embeddingOrigin: details.embeddingOrigin,
          isMainFrame: details.isMainFrame,
          mediaType: details.mediaType,
          webcamPresenceAllowed: isWebcamPresencePermitted(),
        })
      );
    },
  );
}

function showWindow(focusInput: boolean): void {
  if (!mainWindow) createWindow();
  mainWindow?.show();
  if (focusInput) {
    mainWindow?.focus();
    sendToWindow("ui:focus-input");
  }
}

function setClickThrough(on: boolean): void {
  clickThrough = on;
  syncEffectiveClickThrough();
  sendToWindow("app:state", appState(false));
  rebuildTrayMenu();
}

async function setWindowPerching(on: boolean): Promise<void> {
  await config.update({ windowPerching: on });
  applyStageOptions();
}

function resetWindowToPrimary(): void {
  if (!mainWindow || mainWindow.isDestroyed()) createWindow();
  if (!mainWindow) return;
  const area = screen.getPrimaryDisplay().workArea;
  const bounds = mainWindow.getBounds();
  const size = {
    width: Math.max(WINDOW_COMPACT.width, Math.min(bounds.width || WINDOW_COMPACT.width, area.width - 24)),
    height: Math.max(WINDOW_COMPACT.height, Math.min(bounds.height || WINDOW_COMPACT.height, area.height - 24)),
  };
  heldCorner = null;
  if (clickThrough) {
    clickThrough = false;
    syncEffectiveClickThrough();
  }
  const nextRect = { ...defaultPosition(size), ...size };
  mainWindow.setBounds(nextRect);
  stage?.showCrop(size, stage.cropState().drawn);
  windowPerchController?.noteSavedPosition(nextRect);
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
  sendToWindow("app:state", appState(false));
  sendStageCrop();
  liveSubtitlesController?.repositionOverlay();
  rebuildTrayMenu();
  sendPresence();
}

function rescueOffscreenWindow(): void {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  const displays = connectedDisplays();
  if (!isBoundsOnAnyDisplay(mainWindow.getBounds(), displays)) {
    resetWindowToPrimary();
  }
}

async function forceReleaseVram(): Promise<void> {
  interruptBrain();
  await daemon?.getBrain()?.whenIdle();
  await daemon?.getVisionSidecar()?.dispose().catch(() => undefined);
  await daemon?.getEngine()?.unload();
  await voice.releaseIdleMemory().catch(() => undefined);
  sendPresence();
}

async function restartInSafeMode(): Promise<void> {
  await daemon?.getStartupGuard()?.requestSafeModeNextBoot("tray");
  quitting = true;
  app.relaunch();
  app.exit(0);
}

async function exportSupportBundleFromTray(): Promise<void> {
  const result = await settings.exportSupportBundle();
  showNotice(`Support bundle exported (${result.redactions} secrets scrubbed): ${result.path}`);
}

function applyStageOptions(options?: { preserveFocus?: boolean }): void {
  win32MpoGuard.syncConfiguredMode(config.value.windowMode);
  if (quitting) return;
  const wantSolidDocked = win32MpoGuard.effectiveWindowMode() === "solid-docked";
  if (wantSolidDocked || windowSolidDocked !== wantSolidDocked) {
    silhouettePassThrough = false;
  }
  if (mainWindow && !mainWindow.isDestroyed() && windowSolidDocked !== wantSolidDocked) {
    const wasVisible = mainWindow.isVisible();
    const showOnReady = resolveRecreateShowBehavior({
      wasVisible,
      preserveFocus: options?.preserveFocus ?? true,
    });
    recreatingWindow = true;
    try {
      mainWindow.destroy();
    } finally {
      recreatingWindow = false;
    }
    mainWindow = null;
    stage = null;
    createWindow({ showOnReady });
    syncMainWebcamStatus();
    sendPresence();
    return;
  }
  syncEffectiveClickThrough();
  syncMainWebcamStatus();
  syncDesktopCursorGazeTimer();
  sendToWindow("stage:hologram-shader", { enabled: config.value.hologramShader });
  sendToWindow("stage:music-reactive", config.value.musicReactive);
  sendToWindow("app:state", appState(false));
  sendPresence();
}

function applyHotkeys(): { failed: string[] } {
  globalShortcut.unregisterAll();
  const bindings: [string, () => void][] = [
    [
      config.value.hotkeys.pushToTalk.trim(),
      () => {
        const next = !voice.listening();
        if (mainWindow && !mainWindow.isVisible()) mainWindow.showInactive();
        sendToWindow("ui:listen", next);
      },
    ],
    [
      config.value.hotkeys.summonHide.trim(),
      () => {
        if (mainWindow && mainWindow.isVisible() && mainWindow.isFocused()) {
          mainWindow.hide();
        } else {
          showWindow(true);
        }
      },
    ],
    [
      config.value.hotkeys.clickThrough.trim(),
      () => {
        setClickThrough(!clickThrough);
      },
    ],
    ...markKeyBindings(config.value.hotkeys, theseTwo),
  ];
  return registerShortcuts(bindings, globalShortcut);
}

function chooseBrain(choice: string): void {
  void (async () => {
    await config.update({ brain: choice });
    interruptBrain();
    await daemon?.getBrain()?.whenIdle();
    await daemon?.getVisionSidecar()?.dispose().catch(() => undefined);
    await daemon?.getEngine()?.setChoice(choice);
    rebuildTrayMenu();
  })().catch((error: unknown) => console.error(error));
}

function chooseLean(lean: boolean): void {
  void (async () => {
    interruptBrain();
    await brain?.whenIdle();
    await engine?.setLean(lean);
  })().catch((error: unknown) => console.error(error));
}

function chooseLanguage(language: LanguageCode): void {
  void (async () => {
    await config.update({ language });
    const refreshed = brain?.refreshInstructions();
    toldStopped();
    await refreshed;
    await voice.createVoice();
    rebuildTrayMenu();
  })().catch((error: unknown) => console.error(error));
}

async function loadAndBindCharacterBundle(bundlePath: string): Promise<{ name: string }> {
  const manifest = await modelFiles.switchCharacterBundle(bundlePath);
  const { characterFromBundleManifest, resolveBundleVoiceBinding } = await import(
    "../core/characterLayer.ts"
  );
  const nextCharacter = characterFromBundleManifest(manifest, config.value.character.userAddress);
  const boundVoice = resolveBundleVoiceBinding(
    manifest.voice,
    voice.designedVoices(),
    voice.fullVoiceReady(),
  );
  await config.update({
    characterBundle: bundlePath,
    character: nextCharacter,
    ...(boundVoice?.speed !== undefined
      ? { voice: { ...config.value.voice, speed: boundVoice.speed } }
      : {}),
  });
  if (boundVoice) {
    voice.chooseVoice(boundVoice.engine, boundVoice.design);
  }
  void daemon?.getBrain()?.refreshInstructions().catch(() => undefined);
  rebuildTrayMenu();
  return { name: manifest.persona?.displayName ?? manifest.name };
}

const hearing = createHearingTimeline();
const speculativeIntent = new SpeculativeIntentCoordinator();

const voice = createVoiceController({
  hearing,
  config,
  mainWindow: () => mainWindow,
  brain: () => daemon?.getBrain() ?? null,
  isAttachedToDaemon: () => attachedClient !== null,
  isDryRunMode: () => daemon?.getBrain()?.isDryRunMode() === true || attachedPresence?.dryRun === true,
  onSpokenSend: (text, opts) => {
    const remote = attachedClient;
    if (!remote) return;
    if (!config.value.handsOff && !screenLocked) {
      try {
        const pt = screen.getCursorScreenPoint();
        void remote.call("spatial.updateCursor", { x: pt.x, y: pt.y }).catch(() => undefined);
      } catch {
        // Headless display may not expose cursor coordinates.
      }
    }
    void remote
      .sendChat(
        {
          text,
          spoken: opts.spoken,
          ...(opts.dryRun ? { dryRun: true } : {}),
          ...(opts.vocalTone ? { vocalTone: opts.vocalTone } : {}),
          ...(opts.vocalToneConfidence !== undefined
            ? { vocalToneConfidence: opts.vocalToneConfidence }
            : {}),
          ...(opts.overReadOut ? { overReadOut: true } : {}),
          ...(opts.heardRaw !== undefined ? { heardRaw: opts.heardRaw } : {}),
          // Spoken at the PC: the window draws the detail card under her reply (8B-3b).
          showsCards: true,
        },
        // Her cues for these words, but no sound for her lock-screen refusal while locked.
        forwardedCuePlayer(
          () => screenLocked,
          (cue) => voice.sendVoice(cue),
        ),
      )
      .catch((error: unknown) => {
        console.warn("[attached-daemon] spoken chat.send failed:", error);
      });
  },
  guidedCoach: () => daemon?.getGuidedCoach() ?? null,
  // Phase 9 E1: his practice words drive her daemon's own practice runs. Never a second set here:
  // each set follows the coach, and two would record every attempt twice.
  practiceRuns: () => daemon?.getPracticeRuns() ?? null,
  commandAttachedPractice: async (action, pick) => {
    const remote = attachedClient;
    if (!remote) return { acted: false, running: false };
    const answer = await remote.call<{ acted?: unknown; running?: unknown } | null>(
      "lessons.command",
      { action, ...(pick === undefined ? {} : { pick }) },
    );
    // A daemon that does not say `running` is read as none running, so his words go on.
    return { acted: answer?.acted === true, running: answer?.running === true };
  },
  spatialBinder: () => daemon?.getSpatialBinder() ?? null,
  onSpatialCaptured: (ctx) => {
    if (!ctx || config.value.handsOff || screenLocked) return;
    const stageBounds =
      windowPerchController?.getLiveStageBounds() ??
      (mainWindow && !mainWindow.isDestroyed() ? mainWindow.getBounds() : null);
    if (!stageBounds) return;
    const binder = daemon?.getSpatialBinder();
    if (!binder) return;
    const gazeSignal = binder.toGeometryOnlyGazeSignal(ctx, stageBounds);
    if (gazeSignal.targetKind !== "none") {
      sendToWindow("stage:shared-attention-gaze", gazeSignal);
    }
  },
  speculativePrefetchExecutors: createRevisionPinnedPrefetchExecutors(speculativeIntent, {
    active_window_context: async () => daemon?.getSharedAttention()?.getState().current ?? null,
    calendar_read: async () => {
      if (!agenda) return [];
      const now = new Date();
      const end = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1).getTime() - 1;
      return agenda.between(now, new Date(end)).catch(() => []);
    },
    memory_recall: async ({ query }) =>
      daemon?.getEpisodicGraph()?.queryEpisodes({ query, limit: 4 }) ?? [],
  }),
  getActiveBrainModelId: () =>
    config.value.inference.managedLlamaServer?.modelId || config.value.brain,
  fastVoiceTimers: () => daemon?.getFastVoiceTimers() ?? null,
  fastFollowUps: () => daemon?.getFastFollowUps() ?? null,
  clearAttachedFollowUps: () => {
    void attachedClient?.clearFollowUps().catch(() => undefined);
  },
  missionInbox: () => daemon?.getMissionInbox() ?? null,
  stopAttachedTask: (actionCtx) => {
    const remote = attachedClient;
    if (!remote) return Promise.reject(new Error("Not attached to her daemon."));
    return remote.actMissionInbox(
      { action: "stop" },
      actionCtx.source ? { source: actionCtx.source } : {},
    );
  },
  gameWatch: () => daemon?.getGameWatch() ?? null,
  buildWatch: () => daemon?.getBuildWatch() ?? null,
  standingOrders: () => daemon?.getStandingOrders() ?? null,
  marks: () => theseTwo.voice,
  expressiveGpuTtsConfig: () => config.value.voice.expressiveGpuTts,
  resourceGovernor: () => daemon?.getResourceGovernor() ?? null,
  getFreeVramBytes: () => daemon?.getEngine()?.freeVramBytes() ?? Promise.resolve(null),
  isGameModeActive: () => isGameRunning(daemon?.getGameWatch()),
  isOffline: () => daemon?.getOfflineCoordinator()?.getState().online === false,
  companionState: () => daemon?.getCompanionState()?.snapshot() ?? null,
  isScreenLocked: () => screenLocked,
  voiceCommandHandlers: {
    setHandsOff: (enabled) => {
      if (screenLocked && !enabled) return;
      return setHandsOff(enabled);
    },
  },
  holdHands,
  sendToWindow: (channel, ...args) => {
    if (channel === "voice:event" && args[0] && typeof args[0] === "object") {
      const ev = args[0] as { type?: string; state?: string };
      if (ev.type === "state") {
        syncUpdaterInhibitor("voice-session", ev.state !== "off", ev.state);
      }
    }
    sendToWindow(channel, ...args);
  },
  interruptBrain,
  // He talked over her (8B-1): her brain holds its work until his words are known; attached,
  // her daemon's brain does.
  ...createVoiceHoldDeps({ brain: () => brain, attached: () => attachedClient, toldStopped }),
  controlSeparation: () => controlSeparation,
  rebuildTrayMenu: () => rebuildTrayMenu(),
  onCallHushingChange: (_sig, state) => {
    syncUpdaterInhibitor("call-hushing", Boolean(state?.active), state?.appName ?? undefined);
    if (state) sendToWindow(NATIVE_VOICE_IPC_CHANNELS.callHushingState, state);
  },
  onControlCommandReceipt: (receipt) => {
    const telemetry = daemon?.getInterruptionTelemetry();
    if (!telemetry) return;
    if (receipt.command === "silence_voice") {
      void telemetry.recordReaction({ reaction: "silenced" }).catch(() => undefined);
    } else if (receipt.command === "cancel_task") {
      void telemetry.recordReaction({ reaction: "cancelled" }).catch(() => undefined);
    }
  },
  onTtsMs: (ms) => {
    ttsThisTurn += Math.round(ms);
    if (traceForTurn) traceForTurn.ms.tts = ttsThisTurn;
  },
  onRepairHint: (kind) => desktopSelfRepair?.hint(kind),
});

/** Her practice's fixed lines, each said once by the desktop's voice, embedded or attached. */
const speakPracticeLine = practiceLineSpeaker((line, outsideText) =>
  voice.sayPracticeLine(line, outsideText),
);

const { runSelfCheck, showSelfCheck, showActions, showLearned } = createReports({
  config,
  engine: () => daemon?.getEngine() ?? null,
  memoryStore: () => daemon?.getMemoryStore() ?? null,
  archive: () => daemon?.getArchive() ?? null,
  actions: () => daemon?.getActionLog() ?? null,
  learner: () => daemon?.getLearner() ?? null,
  noticeWatch: () => daemon?.getNoticeWatch() ?? null,
  agenda: () => daemon?.getAgenda() ?? null,
  gameWatch: () => daemon?.getGameWatch() ?? null,
  initiative: () => daemon?.getInitiative() ?? null,
  reach: () => daemon?.getReach() ?? null,
  voiceBackend: () => voice.voiceBackend(),
  speaker: () => voice.speaker(),
  listening: () => voice.listening(),
  brainAsleepFor: () => brainAsleepFor,
  describeBraveUse: () => settings.describeBraveUse(),
  hasNativeWinHands: () => {
    const adapter = daemon?.getPlatformAdapter();
    if (adapter?.platform !== "win32") return false;
    return existsSync(join(resolveBundledRoot(app.getAppPath()), "hands", "win-hands-native"));
  },
});

// C1: his saved stories, from the daemon when it runs in this process. Built once, for her
// window's calls and the settings page's; attached, their calls go to the daemon (R34).
const getStories = (): Stories | null => daemon?.getStories() ?? null;
const storiesInApp: StoriesAccess = { get: getStories, calls: createStoriesCalls(getStories) };

const settings = createSettingsController({
  appOrigin: APP_ORIGIN,
  config,
  engine: () => daemon?.getEngine() ?? null,
  memoryStore: () => daemon?.getMemoryStore() ?? null,
  archive: () => daemon?.getArchive() ?? null,
  traces: {
    list: () => daemon?.traces.list() ?? [],
    clear: () => daemon?.traces.clear(),
  } as never,
  noticeWatch: () => daemon?.getNoticeWatch() ?? null,
  initiative: () => daemon?.getInitiative() ?? null,
  reach: () => daemon?.getReach() ?? null,
  mcpHub: () => daemon?.getMcpHub() ?? null,
  visionSidecar: () => daemon?.getVisionSidecar() ?? null,
  board: () => daemon?.getMissionBoard() ?? null,
  approveMissionRecovery: (missionId, proposalId) =>
    daemon
      ? daemon.approveMissionRecoveryProposal(missionId, proposalId, { from: "pc" })
      : attachedClient
        ? attachedClient.call<{ ok: boolean; reason?: string }>("mission.approveRecoveryProposal", {
            missionId,
            proposalId,
          })
        : Promise.resolve({ ok: false, reason: "Mission board is not initialized." }),
  rejectMissionRecovery: (missionId, proposalId) =>
    daemon
      ? daemon.rejectMissionRecoveryProposal(missionId, proposalId, { from: "pc" })
      : attachedClient
        ? attachedClient
            .call<{ ok: boolean }>("mission.rejectRecoveryProposal", { missionId, proposalId })
            .then((r) => r.ok)
        : Promise.resolve(false),
  searchBudget: () => daemon?.getSearchBudget() ?? null,
  designedVoices: () => voice.designedVoices(),
  sayWord: (shown, voiceText, heardAs) => voice.sayWord(shown, voiceText, heardAs),
  fullVoiceReady: () => voice.fullVoiceReady(),
  createVoice: () => voice.createVoice(),
  chooseBrain,
  chooseLean,
  chooseLanguage,
  chooseVoice: (voiceEngine, design) => voice.chooseVoice(voiceEngine, design),
  setHandsOff,
  forgetConversations,
  showLearned,
  showActions,
  showSelfCheck,
  runSelfCheck,
  desktopSessionNotice: () => {
    const parts = [linuxDesktopEnv?.notice, cachedPortalNotice].filter(
      (s): s is string => typeof s === "string" && s.length > 0,
    );
    return parts.length > 0 ? parts.join(" ") : null;
  },
  recentErrors: () => [...recentErrors],
  safeModeStatus: () => {
    const sm = daemon?.getSafeModeStatus();
    return {
      active: sm?.safeMode ?? attachedPresence?.safeMode ?? false,
      consecutiveCrashes: sm?.consecutiveCrashes ?? attachedPresence?.consecutiveCrashes ?? 0,
      reason: sm?.reason ?? attachedPresence?.safeModeReason ?? null,
    };
  },
  clearSafeMode: async () => {
    await daemon?.getStartupGuard()?.exitSafeMode();
    if (config.value.notices.read) daemon?.getNoticeWatch()?.start();
    const reach = daemon?.getReach();
    await reach?.start();
    const abilities = await reach?.hands.abilities().catch(() => null);
    if (abilities) settings.setHandsAbilities(abilities);
    rebuildTrayMenu();
  },
  applyHotkeys,
  applyStageOptions,
  getStageEmbodimentConfig: () => readStageEmbodimentConfig(),
  getNeuralAnimationStatus: () => getStageNeuralAnimationStatus(),
  // She is stopped for good and her data folder frozen before a restore replaces anything
  // in it; this throws, and nothing is replaced, when she cannot be stopped.
  beforeProfileRestore: async () => {
    await daemon?.getActionLog()?.flush().catch(() => undefined);
    await daemon?.quiesceForProfileReplace();
  },
  relaunchAfterRestore: () => {
    quitting = true;
    // Only for the restart, which exits this process at once: nothing else is started with it.
    if (passphraseForRelaunch !== null) process.env[PASSPHRASE_ENV] = passphraseForRelaunch;
    app.relaunch();
    app.exit(0);
  },
  encryptedStore: () => daemon?.getEncryptedStore() ?? null,
  encryptionLockState: () =>
    lockedEncryptionError
      ? {
          locked: true,
          reason: lockedEncryptionError.reason,
          message: lockedEncryptionError.message,
          existingCiphertextFiles: [...lockedEncryptionError.existingCiphertextFiles],
          dataDir: lockedEncryptionError.dataDir,
        }
      : null,
  recoveryTargetKeyring: () => recoveryKeyringCtx,
  retryUnlockEncryption: async () => {
    const targetDir = lockedEncryptionError?.dataDir || dataDir();
    const keystoreDir = join(app.getPath("userData"), "keystore");
    const resolved = resolveUnifiedDesktopKeyring({
      dataDir: targetDir,
      keystoreDir,
      safeStorage,
    });
    recoveryKeyringCtx = {
      ...(resolved.keyring ? { keyring: resolved.keyring } : {}),
      secretBackend: resolved.secretBackend,
    };
    try {
      const candidate = new EncryptedStore({
        dataDir: targetDir,
        ...(resolved.keyring ? { keyring: resolved.keyring } : {}),
        secretBackend: resolved.secretBackend,
      });
      candidate.verifyKeyAccess();
      lockedEncryptionError = null;
      return { ok: true };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  },
  recoverEncryptionAccess: async (input) => {
    const targetDir = lockedEncryptionError?.dataDir || dataDir();
    const keystoreDir = join(app.getPath("userData"), "keystore");
    const resolved = resolveUnifiedDesktopKeyring({
      dataDir: targetDir,
      keystoreDir,
      safeStorage,
    });
    recoveryKeyringCtx = {
      ...(resolved.keyring ? { keyring: resolved.keyring } : {}),
      secretBackend: resolved.secretBackend,
    };
    try {
      const recovered = await recoverEncryptedStoreAccess({
        dataDir: targetDir,
        recoveryKey: input.recoveryKey,
        recoveryPassphrase: input.recoveryPassphrase,
        ...(input.newPassphrase ? { newPassphrase: input.newPassphrase } : {}),
        ...(resolved.keyring ? { keyring: resolved.keyring } : {}),
        secretBackend: resolved.secretBackend,
      });
      lockedEncryptionError = null;
      // Opened by a passphrase from now on (no keyring keeps the key): the restart gets it.
      if (recovered.passphraseSet && input.newPassphrase) {
        passphraseForRelaunch = input.newPassphrase;
      } else if (
        !recovered.reboundToKeyring &&
        recovered.method === "passphrase" &&
        input.recoveryPassphrase
      ) {
        passphraseForRelaunch = input.recoveryPassphrase;
      }
      return {
        ok: true,
        method: recovered.method,
        reboundToKeyring: recovered.reboundToKeyring,
        passphraseSet: recovered.passphraseSet,
        ...(recovered.setAside ? { setAside: recovered.setAside } : {}),
      };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  },
  quarantineLockedData: async (confirmText) => {
    if (confirmText.trim() !== "RESET") {
      return { ok: false, error: 'Type "RESET" to confirm moving locked data to quarantine.' };
    }
    const targetDir = lockedEncryptionError?.dataDir || dataDir();
    try {
      const res = await quarantineLockedDataDir(targetDir, { confirmQuarantine: true });
      lockedEncryptionError = null;
      return { ok: true, quarantineDir: res.quarantineDir, movedFiles: res.movedFiles };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  },
  showAvatarWindow: () => showWindow(false),
  importModel,
  webcamPresenceStatus: () => getEffectiveWebcamStatus(),
  windowPerchingStatus: () => getEffectivePerchStatus(),
  liveSubtitlesStatus: () => getEffectiveSubtitlesStatus(),
  onLiveSubtitlesChanged: () => {
    syncLiveSubtitles();
    sendToWindow("app:state", appState(false));
    sendPresence();
    rebuildTrayMenu();
  },
  tacticalOfficerStatus: () =>
    daemon?.getTacticalOfficerStatus() ?? createOffTacticalOfficerStatus(config.value.tacticalOfficer),
  onTacticalOfficerChanged: async () => {
    const status = await daemon?.syncTacticalOfficerFromConfig();
    if (status) {
      settings.sendTacticalStatus(status);
      sendToWindow("stage:tactical-telemetry", status);
    }
  },
  windowsAgentPlatform: () => daemon?.getWindowsAgentPlatform() ?? null,
  windowsAgentPlatformStatus: () =>
    daemon?.getWindowsAgentPlatformStatus() ??
    createOffWindowsAgentPlatformStatus(config.value.windowsAgentPlatform),
  onWindowsAgentPlatformChanged: async () => {
    const status = await daemon?.syncWindowsAgentPlatformFromConfig();
    if (status) {
      settings.sendWindowsAgentStatus(status);
      sendToWindow("stage:windows-agent-telemetry", status);
    }
  },
  loadCharacterBundle: loadAndBindCharacterBundle,
  onCharacterChanged: () => {
    daemon?.getBrain()?.markInstructionsDirty();
    rebuildTrayMenu();
  },
  onMemoryChanged: () => {
    daemon?.getBrain()?.markInstructionsDirty();
  },
  onCharacterReset: async () => {
    await loadModelBundle();
    sendToWindow("app:state", appState(false));
  },
  onInferenceChanged: async () => {
    interruptBrain();
    await daemon?.getBrain()?.whenIdle();
    await daemon?.getEngine()?.setInferenceBackend(config.value.inference);
    daemon?.syncRoutingAndOfflineFromConfig();
    sendToWindow("app:state", appState(false));
    rebuildTrayMenu();
  },
  listenersStatus: () =>
    daemon?.getListenersStatus() ?? {
      localApi: {
        enabled: config.value.listeners.localApi.enabled,
        running: false,
        host: config.value.listeners.localApi.host,
        port: config.value.listeners.localApi.port,
        baseUrl: null,
        error: null,
      },
      mcpServer: {
        enabled: config.value.listeners.mcpServer.enabled,
        running: false,
        host: config.value.listeners.mcpServer.host,
        port: config.value.listeners.mcpServer.port,
        baseUrl: null,
        error: null,
      },
      a2a: {
        enabled: config.value.listeners.a2a.enabled,
        running: false,
        host: config.value.listeners.a2a.host,
        port: config.value.listeners.a2a.port,
        baseUrl: null,
        lanOptIn: config.value.listeners.a2a.lanOptIn,
        error: null,
      },
      wyoming: {
        enabled: config.value.listeners.wyoming.enabled,
        running: false,
        host: config.value.listeners.wyoming.host,
        port: config.value.listeners.wyoming.port,
        baseUrl: null,
        lanOptIn: config.value.listeners.wyoming.lanOptIn,
        error: null,
      },
      sync: {
        enabled: config.value.listeners.sync.enabled,
        running: false,
        host: config.value.listeners.sync.host,
        port: config.value.listeners.sync.port,
        baseUrl: null,
        lanOptIn: config.value.listeners.sync.lanOptIn,
        error: null,
      },
    },
  onListenersChanged: async () => {
    await daemon?.syncListenersFromConfig();
  },
  connectorManager: () => daemon?.getConnectorManager() ?? null,
  onConnectorsChanged: async () => {
    await daemon?.syncConnectorsFromConfig();
  },
  dreamingStatus: () =>
    daemon?.getDreamingStatus() ?? {
      enabled: config.value.tier10.nightlyHygiene === true,
      localOnly: true,
      running: false,
      lastCheckedAt: null,
      lastReport: null,
    },
  memoryDreamer: () => daemon?.getMemoryDreamer() ?? null,
  onDreamingChanged: () => {
    daemon?.syncRoutingAndOfflineFromConfig();
  },
  runDreamingNow: async () => {
    if (daemon) return daemon.runDreamingNow();
    if (attachedClient) return attachedClient.call("dreaming.run");
    throw new Error("AstraDaemon is not running.");
  },
  offlineState: () => daemon?.getOfflineCoordinator()?.getState() ?? null,
  onOfflineChanged: () => {
    daemon?.syncRoutingAndOfflineFromConfig();
  },
  onAmbientPresenceChanged: async () => {
    if (daemon) {
      daemon.getAmbientContinuity().syncFromConfig();
      return;
    }
    if (attachedMode && attachedClient) {
      await attachedClient.call("config.patch", {
        patch: { ambientPresence: config.value.ambientPresence },
      });
    }
  },
  onSelfRepairChanged: () => forwardSelfRepair(attachedMode ? attachedClient : null, config),
  checkConnectivity: async () => {
    const coord = daemon?.getOfflineCoordinator();
    if (coord) return coord.checkConnectivity({ forceProbe: true });
    if (attachedClient) return attachedClient.call("offline.check");
    return null;
  },
  replayOfflineOutbox: async () => {
    const coord = daemon?.getOfflineCoordinator();
    if (coord) return coord.replayOutbox();
    if (attachedClient) return attachedClient.call("offline.replayOutbox");
    return { replayed: 0, failed: 0, remaining: 0, skippedOffline: false };
  },
  syncStatus: () =>
    daemon?.getSyncStatus() ?? {
      initialized: false,
      nodeId: null,
      fingerprint: null,
      pairedPeers: 0,
      peers: [],
      recordCount: 0,
      lastSyncAt: null,
      listenerEnabled: config.value.listeners.sync.enabled,
      listenerRunning: false,
      listenerUrl: null,
      listenerHost: config.value.listeners.sync.host,
      listenerPort: config.value.listeners.sync.port,
      listenerLanOptIn: config.value.listeners.sync.lanOptIn,
      listenerError: null,
      activeCode: null,
      pendingIncoming: null,
      pendingOutgoing: null,
    },
  syncPairBegin: async () => {
    if (!daemon) throw new Error("AstraDaemon is not running.");
    return daemon.getSyncPairing().begin({ requireLocalConfirm: true });
  },
  syncPairCancel: () => daemon?.cancelSyncPairingIfActive() ?? false,
  syncPairConfirmIncoming: async (nodeId) => {
    if (!daemon) throw new Error("AstraDaemon is not running.");
    return daemon.getSyncPairing().confirmIncoming(nodeId);
  },
  syncPairRejectIncoming: (nodeId) =>
    daemon ? daemon.getSyncPairing().rejectIncoming(nodeId) : false,
  syncPairJoinStart: async (input) => {
    if (!daemon) throw new Error("AstraDaemon is not running.");
    return daemon.getSyncPairing().startJoin(input);
  },
  syncPairJoinConfirm: async (ticket) => {
    if (!daemon) throw new Error("AstraDaemon is not running.");
    return daemon.getSyncPairing().confirmJoin(ticket);
  },
  syncPairJoinCancel: (ticket) => (daemon ? daemon.getSyncPairing().cancelJoin(ticket) : false),
  syncRunNow: async () => {
    if (!daemon) throw new Error("AstraDaemon is not running.");
    return daemon.runSyncNow();
  },
  syncUnpairPeer: async (peerId) => {
    if (!daemon) throw new Error("AstraDaemon is not running.");
    return daemon.revokeSyncPeer(peerId);
  },
  revokeDeviceEverywhere: async (deviceId, opts) => {
    if (daemon) return daemon.revokeDeviceEverywhere(deviceId, opts);
    if (attachedClient) {
      return attachedClient.call("devices.revokeEverywhere", {
        deviceId,
        ...(opts?.reason ? { reason: opts.reason } : {}),
      });
    }
    throw new Error("AstraDaemon is not running.");
  },
  listSkills: async () => {
    if (daemon) return daemon.listSkills();
    if (attachedClient) return attachedClient.call("skills.list");
    return [];
  },
  previewMigration: async (input) => {
    if (daemon) return daemon.previewMigration(input);
    if (attachedClient) {
      return attachedClient.call("migration.preview", {
        from: input.from,
        ...(input.sourceDir ? { sourceDir: input.sourceDir } : {}),
      });
    }
    throw new Error("AstraDaemon is not running.");
  },
  applyMigration: async (input) => {
    if (daemon) return daemon.applyMigration(input);
    if (attachedClient) {
      return attachedClient.call("migration.apply", {
        from: input.from,
        ...(input.sourceDir ? { sourceDir: input.sourceDir } : {}),
        applySoul: input.applySoul === true,
        applyMemories: input.applyMemories === true,
        applyMcpServers: input.applyMcpServers === true,
      });
    }
    throw new Error("AstraDaemon is not running.");
  },
  detectGameOnCard: gameOnCard,
  recall: () => daemon?.getRecall() ?? null,
  allowRecallModel: async () => {
    if (daemon) {
      await daemon.allowRecallModelDownload();
      return;
    }
    if (attachedClient) {
      await attachedClient.call("model.recall.allow");
      return;
    }
    throw new Error("AstraDaemon is not running.");
  },
  // Without a daemon yet, Settings reads where each model stands from the settings file and
  // the models folder, and a yes is kept there: the model is fetched when it is next needed.
  helperModels: () => daemon?.helperModelStatus(),
  allowHelperModel: async (key) => {
    if (daemon) {
      await daemon.allowHelperModelDownload([key]);
      syncLiveSubtitles();
      return;
    }
    if (attachedClient) {
      await attachedClient.call("model.helper.allow", { models: [key] });
      syncLiveSubtitles();
      return;
    }
    await config.update({ helperModels: { ...config.value.helperModels, [key]: true } });
    syncLiveSubtitles();
  },
  resourceGovernor: () => daemon?.getResourceGovernor() ?? null,
  hydrateHardwareProfile: () => daemon?.waitForHardwareProfile(2_500) ?? Promise.resolve(),
  customBrainManager: () => daemon?.getCustomBrainManager() ?? null,
  customBrainCall: async <M extends CustomBrainRpcMethod>(
    method: M,
    params: CustomBrainRpcMap[M]["request"],
    onProgress?: (progress: CustomBrainDownloadProgressView) => void,
  ): Promise<CustomBrainRpcMap[M]["response"]> => {
    if (daemon) {
      return (await daemon.invokeRpc(method, params as Record<string, unknown>, {
        emitEvent: (event, payload) => {
          if (event === "models:custom:progress" && payload && typeof payload === "object") {
            onProgress?.(payload as CustomBrainDownloadProgressView);
          }
        },
      })) as CustomBrainRpcMap[M]["response"];
    }
    if (attachedClient) {
      return attachedClient.call<CustomBrainRpcMap[M]["response"]>(
        method,
        params as Record<string, unknown>,
        (ev) => {
          if (ev.event === "models:custom:progress" && ev.params && typeof ev.params === "object") {
            onProgress?.(ev.params as CustomBrainDownloadProgressView);
          }
        },
      );
    }
    throw new Error("AstraDaemon is not running.");
  },
  onCustomBrainChanged: () => {
    sendToWindow("app:state", appState(false));
    sendCustomBrainTelemetry();
  },
  redactionConfigExtras: () => collectDesktopRedactionExtras(),
  episodicGraph: () => daemon?.getEpisodicGraph() ?? null,
  dailyRituals: () => daemon?.getDailyRituals() ?? null,
  stories: storiesInApp,
  openLoops: () => daemon?.getOpenLoops() ?? null,
  lessons: () => daemon?.getLessons() ?? null,
  practice: () => daemon?.getPracticeRuns() ?? null,
  cloudProfileCard: () => daemon?.getCloudProfileCard() ?? null,
  communityKeyStore: () => daemon?.getCommunityKeyStore() ?? null,
  costAudit: () =>
    daemon?.getSafetyHandle()?.costAudit ?? daemon?.getBrain()?.getSafetyServices().costAudit ?? null,
  isSessionReadLocalOnly: () => daemon?.getEngine()?.isSessionLocalOnly() === true,
  modelRouter: () => daemon?.getModelRouter() ?? null,
  managedLlamaServer: () => daemon?.getManagedLlamaServer() ?? null,
  // G23: the settings page names her built-in engine while it stands in for her server.
  builtInEngineHold: async () =>
    readRepairList(await readRepairListRpc().catch(() => null))?.engineHold ?? null,
  onCascadeChanged: () => {
    daemon?.syncRoutingAndOfflineFromConfig();
  },
  contextPulse: () => daemon?.getContextPulse() ?? null,
  guidedCoach: () => daemon?.getGuidedCoach() ?? null,
  attentionArbiter: () => daemon?.getAttentionArbiter() ?? null,
  isFullscreenGameActive: () => fullscreenGameActive,
  onAvatarStudioStageYield: (req) => {
    avatarStudioStageYielded = req.yield === true;
    if (avatarStudioStageYielded) {
      sendToWindow("stage:yield-2d", { yield: true });
      syncDesktopCursorGazeTimer();
      return;
    }
    if (!stageYieldLowPower && !(fullscreenGameActive && config.value.yieldToGames)) {
      sendToWindow("stage:yield-2d", { yield: false });
      syncDesktopCursorGazeTimer();
    }
  },
  acousticClassifierStatus: () => {
    if (daemon) return daemon.getAcousticClassifierStatus();
    if (attachedMode && attachedClient) {
      return attachedClient.call("acoustic.status", {});
    }
    return {
      enabled: config.value.hearing.acousticEvents === true,
      narrowedOnly: true,
      lastEvent: null,
    };
  },
  setAcousticClassifierEnabled: async (enabled) => {
    if (daemon) return daemon.setAcousticClassifierEnabled(enabled);
    if (attachedMode && attachedClient) {
      return attachedClient.call("acoustic.setEnabled", { enabled });
    }
    await config.update({
      hearing: {
        ...config.value.hearing,
        acousticEvents: enabled,
      },
    });
    return {
      enabled: config.value.hearing.acousticEvents === true,
      narrowedOnly: true,
      lastEvent: null,
    };
  },
  latestTtfaMs: () => hearing.latest()?.heardAfterMs ?? null,
  hearing: () => hearing,
  attachedClient: () => attachedClient,
  micHotplugState: () => latestMicHotplugState,
  selectMicDevice: (pref) => {
    sendToWindow(NATIVE_VOICE_IPC_CHANNELS.micDevicePreference, pref);
  },
  callHushingState: () =>
    voice.callHushingState() ?? daemon?.getCallHushingMonitor()?.getState() ?? null,
  expressiveTtsStatus: () => voice.expressiveTtsStatus(),
  dataDir: () => daemon?.getDataDir() ?? dataDir(),
  workspaceDir: () => daemon?.getEnvironment()?.workspace ?? workspaceDir(),
  sendToWindow,
  rebuildTrayMenu: () => rebuildTrayMenu(),
});

const workbench = createWorkbenchController({
  appOrigin: APP_ORIGIN,
  config,
  dataDir,
  workspaceDir: workspaceDir(),
  pluginsDir: join(resolveBundledRoot(app.getAppPath()), "plugins"),
  communityKeyStore: () => daemon?.getCommunityKeyStore() ?? null,
  // Plugin approvals are pinned in the daemon's sealed pin file, beside the MCP tool pins.
  pluginPins: async () => (await daemon?.getMcpHub()?.loadedLockfile()) ?? null,
  onPluginsChanged: async () => {
    await daemon?.syncPluginsFromConfig();
  },
  onVaultChanged: () => {
    daemon?.syncRoutingAndOfflineFromConfig();
  },
  reindexVault: () => daemon?.reindexVault() ?? Promise.resolve(null),
  encryptedStore: () => daemon?.getEncryptedStore() ?? null,
  exclusionPolicy: () => daemon?.getMemoryStore()?.getExclusionPolicy() ?? null,
  syncEngine: () => daemon?.getSyncEngine() ?? null,
  syncBridge: () => daemon?.getSyncBridge() ?? null,
  ensureSync: () => (daemon ? daemon.ensureSyncSubsystem() : null),
  board: () => daemon?.getMissionBoard() ?? null,
  approvalDesk: () => daemon?.getApprovalDesk() ?? null,
  memoryStore: () => daemon?.getMemoryStore() ?? null,
  episodic: () => daemon?.getEpisodicGraph() ?? null,
  orders: () => daemon?.getStandingOrders() ?? null,
  skills: () => daemon?.getCompiledSkills() ?? null,
  traces: {
    list: () => daemon?.traces.list() ?? [],
    clear: () => daemon?.traces.clear(),
  } as never,
  recall: () => daemon?.getRecall() ?? null,
  brain: () => daemon?.getBrain() ?? null,
  attachedClient: () => attachedClient,
  repairList: readRepairListRpc,
  retryBrainRepair: () =>
    attachedClient
      ? attachedClient.call("repair.retry", { target: "brain" })
      : (daemon?.invokeRpc("repair.retry", { target: "brain" }) ??
        Promise.reject(new Error("AstraDaemon is not running."))),
  codeFixCall: (method, params) =>
    attachedClient
      ? attachedClient.call(method, params)
      : (daemon?.invokeRpc(method, params) ??
        Promise.reject(new Error("AstraDaemon is not running."))),
  // Attached, `daemon` is null: restarting the app would not restart the daemon that runs her.
  daemonEmbedded: () => daemon !== null,
  relaunchApp: () =>
    relaunchCleanly(() => {
      quitting = true;
    }),
});

const { rebuildTrayMenu, createTray } = createTrayMenu({
  config,
  windowTitle: WINDOW_TITLE,
  mainWindow: () => mainWindow,
  brain: () => daemon?.getBrain() ?? null,
  reach: () => daemon?.getReach() ?? null,
  initiative: () => daemon?.getInitiative() ?? null,
  voiceBackend: () => voice.voiceBackend(),
  designedVoices: () => voice.designedVoices(),
  fullVoiceReady: () => voice.fullVoiceReady(),
  startAtLogin: () => settings.startAtLogin(),
  noteStartAtLogin: (on) => settings.noteStartAtLogin(on),
  nameRequired: () => voice.nameRequired(),
  showWindow,
  openSettings: () => settings.openSettings(),
  openWorkbench: (tab) => workbench.open(tab),
  sendToWindow,
  chooseBrain,
  chooseLanguage,
  chooseVoice: (voiceEngine, design) => voice.chooseVoice(voiceEngine, design),
  setWatching: (on) => settings.setWatching(on),
  setHearingPc: (on) => settings.setHearingPc(on),
  setStationOpen: (on) => settings.setStationOpen(on),
  setHandsOff,
  showSelfCheck,
  showActions,
  showLearned,
  forgetConversations,
  toldStopped,
  importModel,
  removeModel,
  clickThrough: () => clickThrough,
  setClickThrough,
  setWindowPerching,
  setLiveSubtitlesEnabled,
  setLiveSubtitlesMode,
  setLiveSubtitlesDualLine,
  liveSubtitlesMicMuted: () => liveSubtitlesController?.getStatus().micMuted ?? false,
  setLiveSubtitlesMicMuted: (muted) => liveSubtitlesController?.setMicMuted(muted),
  resetWindowToPrimary,
  forceReleaseVram,
  restartInSafeMode,
  exportSupportBundle: exportSupportBundleFromTray,
});

function sendPresence(): void {
  const board = daemon?.getMissionBoard();
  const missions = daemon?.getMissions();
  const research = daemon?.getResearch();
  const reach = daemon?.getReach();
  const agentQueue = daemon?.getAgentQueue();
  const activeJobs = attachedMode
    ? (attachedPresence?.activeJobs ?? 0)
    : (missions?.running ?? 0) +
      (research?.busy ? 1 : 0) +
      (board?.list().filter((m) => m.state === "running").length ?? 0) +
      (agentQueue?.listSync().filter((j) => j.state === "running").length ?? 0);
  const webcamPausedReason = currentWebcamPauseReason();
  const perchStatus = getEffectivePerchStatus();
  const perchActive =
    config.value.windowPerching &&
    perchStatus.state !== "off" &&
    perchStatus.state !== "paused" &&
    perchStatus.state !== "unsupported";
  const liveTaint = daemon?.getBrain()?.getContextTaintState();
  const contextTainted = liveTaint
    ? liveTaint.readOutsideText || liveTaint.visualTaint
    : latestContextTainted;
  latestContextTainted = contextTainted;
  const activeGrants = attachedMode
    ? 0
    : (daemon?.getSafetyHandle()?.grantStore.activeCount() ?? 0);
  sendToWindow("stage:presence", {
    visible: mainWindow?.isVisible() ?? false,
    asleep: brainAsleep,
    ...(brainAsleep && brainAsleepFor !== null ? { asleepFor: brainAsleepFor } : {}),
    webcamPausedReason,
    activeJobs,
    activeGrants,
    contextTainted,
    attached: attachedMode,
    senses: {
      watching: attachedMode ? (attachedPresence?.watching ?? config.value.sight.watch) : config.value.sight.watch,
      hearingPc: attachedMode ? (attachedPresence?.hearingPc ?? config.value.hearing.pcAudio) : config.value.hearing.pcAudio,
      liveSubtitles: Boolean(liveSubtitlesController?.isActive),
      webcamPresence: config.value.webcamPresence && webcamPausedReason === null,
      hologramMode: config.value.hologramMode && webcamPausedReason === null,
      windowPerching: perchActive,
      station: {
        open: attachedMode ? (attachedPresence?.stationOpen ?? false) : (reach?.station?.running ?? false),
        paired: attachedMode ? (attachedPresence?.stationPaired ?? 0) : (reach?.station?.devices().length ?? 0),
      },
      handsOff: attachedMode ? (attachedPresence?.handsOff ?? config.value.handsOff) : config.value.handsOff,
      doNotDisturb: attachedMode ? (attachedPresence?.doNotDisturb ?? config.value.doNotDisturb) : config.value.doNotDisturb,
      waitingForName: attachedMode ? (attachedPresence?.waitingForName ?? config.value.voice.alwaysListening) : config.value.voice.alwaysListening,
      machines: config.value.fleet.machines.map((machine) => machine.name).slice(0, 6),
    },
  } satisfies Presence);
  sendToWindow("stage:perch-telemetry", latestPerchTelemetry);
  sendToWindow("stage:subtitles-telemetry", latestSubtitlesTelemetry);
  sendToWindow(
    "stage:windows-agent-telemetry",
    daemon?.getWindowsAgentPlatformStatus() ??
      createOffWindowsAgentPlatformStatus(config.value.windowsAgentPlatform),
  );
  sendToWindow("stage:plugin-sandbox-telemetry", latestPluginSandboxTelemetry);
  sendCustomBrainTelemetry();
}

function refreshPluginSandboxTelemetry(): void {
  const currentDaemon = daemon;
  if (currentDaemon) {
    void currentDaemon
      .getPluginSandboxStatus()
      .then((summary) => {
        latestPluginSandboxTelemetry = summary;
        sendToWindow("stage:plugin-sandbox-telemetry", summary);
      })
      .catch(() => undefined);
    return;
  }
  const remote = attachedClient;
  if (!remote) return;
  void remote
    .getPluginSandboxStatus()
    .then((summary) => {
      latestPluginSandboxTelemetry = summary;
      sendToWindow("stage:plugin-sandbox-telemetry", summary);
    })
    .catch(() => undefined);
}

function syncHandsOffConsumers(off: boolean): void {
  settings.notifyHandsOff(off);
  void coachOverlayWindow?.setHandsOff(off).catch(() => undefined);
  if (off) {
    sendToWindow("stage:shared-attention-gaze", null);
  }
  if (vmcBridge && (off || vmcBridge.getStatus().handsOff !== off)) {
    void vmcBridge.setHandsOff(off).catch(() => undefined);
  }
}

async function refreshAttachedSnapshots(): Promise<void> {
  const remote = attachedClient;
  if (!remote || !remote.isAttached()) return;
  const [presence, cfg, sandbox] = await Promise.all([
    remote.presenceSnapshot().catch(() => null),
    remote.configShow(false).catch(() => null),
    remote.getPluginSandboxStatus().catch(() => null),
  ]);
  if (cfg) config.applyRemoteSnapshot(cfg);
  if (presence) attachedPresence = presence;
  if (sandbox) latestPluginSandboxTelemetry = sandbox;
  syncHandsOffConsumers(config.value.handsOff === true || attachedPresence?.handsOff === true);
  sendPresence();
  rebuildTrayMenu();
}

function fromMainWindow(event: Electron.IpcMainEvent | Electron.IpcMainInvokeEvent): boolean {
  const contents = stageContents();
  return contents !== null && event.sender === contents;
}

function toldStopped(): void {
  sendToWindow("chat:dropped", typedTaken);
}

const controlSeparation = new ControlSeparationController({
  stopTtsAudio: () => {
    voice.stopSpeaking({ preserveActiveTurn: true, suppressBargeIn: true });
  },
  agentQueue: () => daemon?.getAgentQueue() ?? null,
  bindingRegistry: () => daemon?.getSharedAttention()?.getUnifiedBindingRegistry() ?? null,
  speculativeCoordinator: () => speculativeIntent,
  antiCheatGuard: () => daemon?.getAntiCheatGuard() ?? null,
  isProtectedGameActive: () =>
    fullscreenGameActive || Boolean(daemon?.getAntiCheatGuard()?.isVirtualHidLocked()),
  isHandsOff: () => config.value.handsOff,
  releaseHands: () => holdHands(false),
});

/**
 * His takeover ("leave my mouse alone") held in her daemon, or let go ("resume hands"): in this
 * process, or over the link when attached. True when her daemon now holds it as asked.
 */
async function holdHands(held: boolean): Promise<boolean> {
  if (attachedMode && attachedClient) {
    const answer = await attachedClient.setPointerTakeover(held);
    return answer.ok && answer.takenOver === held;
  }
  if (!daemon) return false;
  const answer = daemon.setPointerTakeover(held);
  return answer.ok && answer.takenOver === held;
}

function emitCoachUnifiedTargetGaze(payload: CoachOverlayPayload | null): void {
  if (!payload || !payload.active || !payload.targetRect || !payload.targetVerified) {
    sendToWindow("stage:shared-attention-gaze", null);
    return;
  }
  if (config.value.handsOff || screenLocked || fullscreenGameActive) {
    sendToWindow("stage:shared-attention-gaze", null);
    return;
  }
  const stageBounds =
    windowPerchController?.getLiveStageBounds() ??
    (mainWindow && !mainWindow.isDestroyed() ? mainWindow.getBounds() : null);
  if (!stageBounds) return;
  const registry = daemon?.getSharedAttention()?.getUnifiedBindingRegistry() ?? null;
  const binding = payload.bindingId ? registry?.get(payload.bindingId) ?? null : registry?.getActive() ?? null;
  const safePayloadBindingId =
    typeof payload.bindingId === "string" && /^[a-zA-Z0-9._:-]{1,120}$/.test(payload.bindingId)
      ? payload.bindingId
      : null;
  const gazeSignal = computeUnifiedTargetGazeSignal({
    binding,
    targetRect: payload.targetRect,
    stageRect: stageBounds,
    handsOff: config.value.handsOff,
    ...(binding === null && /\b(?:error|fail)/i.test(payload.label) ? { buildFailing: true } : {}),
  });
  sendToWindow(
    "stage:shared-attention-gaze",
    gazeSignal.targetKind === "none"
      ? null
      : {
          ...gazeSignal,
          bindingId: gazeSignal.bindingId ?? safePayloadBindingId,
        },
  );
}

function interruptBrain(): void {
  brain?.interrupt();
  toldStopped();
  speculativeIntent.abortActive("interrupt_brain");
  void controlSeparation.silenceVoice("interrupt_brain").catch(() => undefined);
  if (!brain && attachedClient) {
    void attachedClient.interruptChat().catch(() => undefined);
  }
}

function onEngineStatus(status: EngineStatus): void {
  const asleep = status.stage === "resting";
  const asleepFor = status.stage === "resting" ? programShown(status.game) : null;
  if (asleep !== brainAsleep || asleepFor !== brainAsleepFor) {
    brainAsleep = asleep;
    brainAsleepFor = asleepFor;
    sendPresence();
  }
  const prevDownloading = brainDownloading !== null;
  if (status.stage === "downloading") {
    brainDownloading = {
      label: status.label,
      progress: status.total > 0 ? status.received / status.total : null,
    };
    sendToWindow("app:state", appState(false));
  } else if (prevDownloading && (status.stage === "ready" || status.stage === "resting")) {
    brainDownloading = null;
    sendToWindow("app:state", appState(false));
  }
  if (status.stage === "resting") {
    void Promise.resolve(voice.speaker()?.restIfQuiet())
      .then(() => voice.releaseIdleMemory())
      .catch((error: unknown) => console.warn("[voice] could not be put away:", error));
    return;
  }
  sendToWindow("brain:event", {
    type: "setup",
    stage: status.stage,
    label: status.label,
    progress:
      status.stage === "downloading" && status.total > 0 ? status.received / status.total : null,
  } satisfies BrainEvent);
}

function showNotice(text: string): void {
  const message = excerpt(text);
  if (message === "") return;
  sendToWindow("brain:event", { type: "caution", message } satisfies BrainEvent);
  desktopNotification(message);
}

/** A desktop notification, and nothing in chat: her self-repair's reports. */
function notifyOnly(text: string): void {
  const message = excerpt(text);
  if (message !== "") desktopNotification(message);
}

/**
 * Her repair log changed: the Workbench's Repair log card reads it again. Attached, her daemon has
 * no desktop to notify, so a job that gave up or needs a code fix is reported here, from her log.
 */
function repairChanged(change: unknown): void {
  workbench.repairsChanged();
  const remote = attachedClient;
  if (!remote || typeof change !== "object" || change === null) return;
  const { jobId, phase } = change as { jobId?: unknown; phase?: unknown };
  if (typeof jobId !== "string" || (phase !== "gave_up" && phase !== "needs_code_fix")) return;
  void attachedRepairNotice(() => remote.call("repair.list"), jobId)
    .then((text) => {
      if (text !== null) notifyOnly(text);
    })
    .catch(() => undefined);
}

let notices: NotificationGuard | null = null;

/** Never blocks: on Linux it goes out only once the notification service is known to answer. */
function desktopNotification(message: string): void {
  notices ??= createNotificationGuard({
    platform: process.platform,
    isSupported: () => Notification.isSupported(),
    create: (body) => new Notification({ title: "Astra Navi", body }),
    fallback: () => {
      if (mainWindow && !mainWindow.isVisible()) mainWindow.showInactive();
    },
  });
  notices.show(message.replace(/</g, "‹").replace(/>/g, "›"), () => showWindow(true));
}

async function importFromCommandLine(): Promise<boolean> {
  const flag = process.argv.indexOf("--import-model");
  if (flag === -1) return false;
  const file = process.argv[flag + 1];
  try {
    if (!file) throw new Error('Usage: npm run import-model -- "/path/to/model.pmx"');
    // The same store her daemon opens, so the model's key is sealed with her data. When it
    // cannot unlock, this stops here: the key is never written readable instead.
    const unified = resolveUnifiedDesktopKeyring({
      dataDir: dataDir(),
      keystoreDir: join(app.getPath("userData"), "keystore"),
      safeStorage,
    });
    const store = new EncryptedStore(
      resolveDefaultEncryptedStoreOptions({
        dataDir: dataDir(),
        ...(unified.keyring ? { keyring: unified.keyring } : {}),
        secretBackend: unified.secretBackend,
      }),
    );
    store.verifyKeyAccess();
    commandLineImportStore = store;
    const files = await packIntoBundle(file);
    console.log(`Packed ${files} files into ${join(dataDir(), "model.astranavi")}`);
    app.exit(0);
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    app.exit(1);
  }
  return true;
}

function ensureCoachOverlay(): GuidedCoachOverlayWindow {
  if (!coachOverlayWindow) {
    coachOverlayWindow = new GuidedCoachOverlayWindow({
      appOrigin: APP_ORIGIN,
      linuxDesktopEnv,
      antiCheatGuard: daemon?.getAntiCheatGuard() ?? null,
    });
    void coachOverlayWindow.setHandsOff(config.value.handsOff);
    void coachOverlayWindow.setGameActive(fullscreenGameActive);
  }
  return coachOverlayWindow;
}

async function setHandsOff(off: boolean): Promise<void> {
  // Synchronous <1ms kill-switches before async I/O.
  grantKillSwitch.onHandsOff(off);
  controlSeparation.onHandsOff(off);
  const killWf = off ? killActiveWorkflows("hands-off").catch(() => undefined) : null;
  settings.notifyHandsOff(off);
  daemon?.killSyncHandsOff(off);
  daemon?.getReach()?.station?.setHandsOff(off);
  daemon?.getIpcServer()?.getBinaryAudioPlane()?.setHandsOff(off);
  daemon?.getAcousticEventLoop()?.setHandsOff(off);
  void coachOverlayWindow?.setHandsOff(off);
  if (off) {
    await daemon?.getManagedLlamaServer()?.onPrivacyBoundary("hands-off").catch(() => undefined);
  }
  await vmcBridge?.setHandsOff(off).catch(() => undefined);
  if (attachedMode && attachedClient) {
    await attachedClient.setHandsOff(off);
    if (off) void attachedClient.call("spatial.clearCursor").catch(() => undefined);
    if (killWf) await killWf;
    await refreshAttachedSnapshots();
    syncMainWebcamStatus();
    if (off) toldStopped();
    return;
  }
  await config.update({ handsOff: off });
  if (off) {
    daemon?.getSpatialBinder()?.clearCursorPosition();
  }
  syncMainWebcamStatus();
  await daemon?.getTacticalOfficer()?.syncGates().catch(() => undefined);
  sendPresence();
  rebuildTrayMenu();
  if (!off) return;
  interruptBrain();
  await daemon?.getGuidedCoach()?.stop().catch(() => undefined);
  await daemon?.getResearch()?.stopAll();
  await daemon?.getMissions()?.stopAll();
  if (killWf) await killWf;
  await daemon?.getWorkspaceManager()?.cleanupAllWorktrees("handsOff").catch(() => undefined);
  await daemon?.pauseActiveQueueJobs("hands-off enabled");
}

async function askAboutStep(
  card: { mission: string; step: number; steps: number; title: string; where: string; command: string; reason: string },
  sensitive: boolean,
  signal: AbortSignal,
): Promise<boolean | null> {
  const options: Electron.MessageBoxOptions = {
    type: sensitive ? "warning" : "question",
    buttons: ["Allow this step", "Do not allow"],
    defaultId: 1,
    cancelId: 1,
    title: "Astra Navi: a mission is waiting for you",
    message: `Mission "${card.mission}", step ${card.step} of ${card.steps}: ${card.title}`,
    detail: `On ${card.where}:\n${card.command}\n\n${card.reason}${sensitive ? "\n\nThis touches a place where passwords or keys are kept, so it can only be answered here." : ""}`,
    noLink: true,
    signal,
  };
  if (process.env["ASTRA_NAVI_DOGFOOD_WORKBENCH"] === "1") {
    return await new Promise<boolean | null>((resolve) => {
      signal.addEventListener("abort", () => resolve(null), { once: true });
    });
  }
  const { response } = mainWindow
    ? await dialog.showMessageBox(mainWindow, options)
    : await dialog.showMessageBox(options);
  if (signal.aborted) return null;
  return response === 0;
}

async function forgetConversations(): Promise<void> {
  if (attachedMode && attachedClient) {
    const { response } = await dialog.showMessageBox({
      type: "question",
      buttons: ["Forget them", "Cancel"],
      defaultId: 1,
      cancelId: 1,
      message: "Forget all past exchanges?",
      detail:
        "The word-for-word record of what you two have said is erased from this computer. What she has learned (her notes) is kept. This cannot be undone.",
    });
    if (response !== 0) return;
    await attachedClient.forgetConversations();
    sendToWindow("chat:forgotten");
    return;
  }
  const archive = daemon?.getArchive();
  if (!archive) {
    await daemon?.forgetPastExchanges();
    return;
  }
  const { response } = await dialog.showMessageBox({
    type: "question",
    buttons: ["Forget them", "Cancel"],
    defaultId: 1,
    cancelId: 1,
    message: `Forget all ${archive.count} past exchanges?`,
    detail:
      "The word-for-word record of what you two have said is erased from this computer. What she has learned (her notes) is kept. This cannot be undone.",
  });
  if (response !== 0) return;
  // Stops a reply still being written first: it would be put on record again as it ended.
  await daemon?.forgetPastExchanges();
  sendToWindow("chat:forgotten");
}

/** Waits at most a few seconds: a daemon that stopped answering must not hold up the quit. */
async function stopDesktopSelfRepair(): Promise<void> {
  const host = desktopSelfRepair;
  desktopSelfRepair = null;
  if (host === null) return;
  let timer: NodeJS.Timeout | undefined;
  await Promise.race([
    host.stop().catch(() => undefined),
    new Promise<void>((resolve) => {
      timer = setTimeout(resolve, DESKTOP_SELF_REPAIR_STOP_MS);
      timer.unref();
    }),
  ]);
  clearTimeout(timer);
}

async function shutDown(): Promise<void> {
  if (quietOneHourTimer) {
    clearTimeout(quietOneHourTimer);
    quietOneHourTimer = null;
  }
  if (autoUpdaterBootHealthyTimer) {
    clearTimeout(autoUpdaterBootHealthyTimer);
    autoUpdaterBootHealthyTimer = null;
  }
  for (const lease of updaterInhibitors.values()) {
    lease.release();
  }
  updaterInhibitors.clear();
  autoUpdaterHandle?.dispose();
  autoUpdaterHandle = null;
  if (crashHealthStore) {
    const store = crashHealthStore;
    crashHealthStore = null;
    await store.markSessionCleanExit().catch(() => undefined);
  }
  signedUpdater = null;
  linuxInputRegion?.dispose();
  linuxInputRegion = null;
  activeWindowDirectionTracker?.dispose();
  activeWindowDirectionTracker = null;
  workPresence?.dispose();
  workPresence = null;
  if (windowPerchController) {
    const perch = windowPerchController;
    windowPerchController = null;
    await perch.dispose().catch(() => undefined);
  }
  if (liveSubtitlesController) {
    const subs = liveSubtitlesController;
    liveSubtitlesController = null;
    await subs.dispose().catch(() => undefined);
  }
  if (coachOverlayWindow) {
    const coachWin = coachOverlayWindow;
    coachOverlayWindow = null;
    await coachWin.dispose().catch(() => undefined);
  }
  vmcBridgeIpc?.dispose();
  vmcBridgeIpc = null;
  if (vmcBridge) {
    const activeVmcBridge = vmcBridge;
    vmcBridge = null;
    await activeVmcBridge.close().catch(() => undefined);
  }
  // Before the voice winds down and the daemon stops: it ends any repair and writes host-stop.
  await stopDesktopSelfRepair();
  voice.beginShutdown();
  globalShortcut.unregisterAll();
  browserDeck?.dispose();
  browserDeck = null;
  if (desktopCursorGazeTimer) {
    clearInterval(desktopCursorGazeTimer);
    desktopCursorGazeTimer = null;
  }
  watchIdeClients(null);
  if (ideBridgeOwnedByMain) {
    await ideBridge?.stop().catch(() => undefined);
  }
  ideBridge = null;
  ideBridgeOwnedByMain = false;
  if (removeKwinHelper) {
    const remove = removeKwinHelper;
    removeKwinHelper = null;
    await remove().catch(() => undefined);
  }
  noticeWatch?.dispose();
  agendaWatch?.stop();
  await gameWatch?.stop();
  unsubscribeAttachedEvents?.();
  unsubscribeAttachedEvents = null;
  unsubscribeAttachedLink?.();
  unsubscribeAttachedLink = null;
  config.setRemoteBacking(null);
  brain = null;
  engine = null;
  noticeWatch = null;
  gameWatch = null;
  agenda = null;
  agendaWatch = null;
  initiative = null;
  const runtime = desktopRuntime;
  desktopRuntime = null;
  daemon = null;
  attachedClient = null;
  attachedMode = false;
  attachedPresence = null;
  // When attachedMode === true, dispose() only disconnects the IPC client without
  // stopping the shared headless AstraDaemon; when embedded, it stops the local daemon.
  await runtime?.dispose();
  await voice.dispose();
}

async function main(): Promise<void> {
  if (process.argv.includes("--import-model")) {
    await app.whenReady();
    await importFromCommandLine();
    return;
  }
  if (!app.requestSingleInstanceLock()) {
    app.quit();
    return;
  }
  app.on("second-instance", () => showWindow(true));
  app.on("window-all-closed", () => {
    if (lockedEncryptionError && !quitting) app.quit();
  });
  const handleTerminationSignal = (): void => {
    if (quitting) return;
    quitting = true;
    // When booted with locked encryption, no daemon/voice runtime was initialized;
    // tear down open windows and exit cleanly with code 0 instead of hanging on SIGTERM.
    if (lockedEncryptionError) {
      for (const win of BaseWindow.getAllWindows()) {
        if (!win.isDestroyed()) win.destroy();
      }
      app.exit(0);
      return;
    }
    app.quit();
  };
  process.once("SIGTERM", handleTerminationSignal);
  process.once("SIGINT", handleTerminationSignal);
  app.on("before-quit", () => {
    quitting = true;
  });
  let cleanedUp = false;
  app.on("will-quit", (event) => {
    if (cleanedUp) return;
    event.preventDefault();
    cleanedUp = true;
    if (lockedEncryptionError) {
      void Promise.race([
        shutDown().catch(() => undefined),
        new Promise<void>((resolve) => setTimeout(resolve, 1_500)),
      ]).finally(() => app.exit(0));
      return;
    }
    // Bounded, so a shutdown that hangs still lets the quit (and Restart now's relaunch) go on.
    void boundedShutdown(shutDown).finally(() => app.quit());
  });

  app.on("web-contents-created", (_event, contents) => {
    contents.setWindowOpenHandler(() => ({ action: "deny" }));
    contents.on("will-attach-webview", (ev) => ev.preventDefault());
    contents.on("will-navigate", (ev) => {
      if (!isWebContentsGuarded(contents)) ev.preventDefault();
    });
    contents.on("will-redirect", (ev) => {
      if (!isWebContentsGuarded(contents)) ev.preventDefault();
    });
  });

  await app.whenReady();

  browserDeck = new BrowserDeck({
    onNeedsHuman: (message) => {
      if (mainWindow && !mainWindow.isVisible()) mainWindow.showInactive();
      sendToWindow("brain:event", { type: "caution", message } satisfies BrainEvent);
    },
    isQuitting: () => quitting,
  });

  const keystoreDir = join(app.getPath("userData"), "keystore");
  const unifiedKeyring = resolveUnifiedDesktopKeyring({
    dataDir: dataDir(),
    keystoreDir,
    safeStorage,
  });
  if (unifiedKeyring.notice) {
    console.info("[keyring]", unifiedKeyring.notice);
  }
  recoveryKeyringCtx = {
    ...(unifiedKeyring.keyring ? { keyring: unifiedKeyring.keyring } : {}),
    secretBackend: unifiedKeyring.secretBackend,
  };

  const createEmbeddedDaemon = (): AstraDaemon =>
    new AstraDaemon({
      appRoot: app.getAppPath(),
      appName: app.getName(),
      bundledRoot: resolveBundledRoot(app.getAppPath()),
      config,
      enableIdeBridge: true,
      ...(unifiedKeyring.keyring ? { keyring: unifiedKeyring.keyring } : {}),
      secretBackend: unifiedKeyring.secretBackend,
      // Her daemon runs in this process: a wait for her.db must not stop it (or the app) here.
      herStoreOpen: APP_HER_STORE_OPEN,
      turnBudgets: DEFAULT_TURN_BUDGETS,
      selfRepair: { notify: notifyOnly, onChanged: repairChanged },
      companionOverlay: linuxDesktopEnv?.isKdeWayland ? createLinuxCompanionOverlay() : undefined,
      noticeWatchConfig: { startManually: true },
      agendaConfig: {
        sources: () => config.value.agenda.calendars,
        minutes: () => config.value.agenda.headsUpMinutes,
        startManually: true,
      },
      initiativeOverrides: {
        inGame: () => (config.value.quietInGames ? (gameWatch?.current()?.game ?? null) : null),
        brainAwake: () => engine?.isLoaded() ?? false,
      },
      brainOverrides: {
        notices: () => (config.value.notices.read ? noticeWatch : null),
        shipAgenda: () => ({
          agenda: agenda ?? undefined,
        }),
        onServicesReady: (refs) => {
          agenda = refs.agenda;
          agendaWatch = refs.agendaWatch;
          gameWatch = refs.gameWatch;
          initiative = refs.initiative;
          noticeWatch = refs.noticeWatch;
        },
      },
      briefingDayEnd: (now) =>
        new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1).getTime() - 1,
      formatAgendaBriefing: (onToday, now) => briefingLines(onToday, now),
      uiBridge: {
        supportsPermissionPrompts: true,
        onRouteChanged: () => {
          queueMicrotask(() => {
            sendToWindow("app:state", appState(false));
            rebuildTrayMenu();
          });
        },
        onBrainEvent: (event) => {
          if (event.type === "status" && event.state === "thinking") {
            ttsThisTurn = 0;
            traceForTurn = null;
          }
          const passed = relayBrainEvent(
            event,
            detailJumps,
            (shown) => sendToWindow("brain:event", shown),
            theseTwo,
          );
          if (event.type === "snapshot-captured") {
            sendToWindow("stage:snapshot-captured", event);
          }
          if (passed) {
            voice.onBrainEvent(passed);
            noteTurnForPresence(passed);
          }
          if (
            event.type === "reply-end" ||
            (event.type === "status" && event.state === "idle") ||
            event.type === "error"
          ) {
            syncContextTaintFromBrain();
            sendCompanionStateEnums();
          }
        },
        onEngineStatus,
        onDownloadUpdate: (dl) => {
          settings.sendDownloadProgress(dl);
          const wasDownloading = brainDownloading !== null;
          if (dl.state === "downloading") {
            brainDownloading = {
              label: dl.label,
              progress: dl.total > 0 ? dl.received / dl.total : null,
            };
            sendToWindow("app:state", appState(false));
          } else if (wasDownloading) {
            brainDownloading = null;
            sendToWindow("app:state", appState(false));
          }
        },
        onShowNotice: showNotice,
        onPresenceChanged: () => {
          syncHandsOffConsumers(config.value.handsOff === true);
          queueMicrotask(() => {
            syncMainWebcamStatus();
            sendPresence();
          });
          rebuildTrayMenu();
        },
        onStageReaction: (event, detail) =>
          sendToWindow("stage:reaction", { event, detail }),
        onFocusCompanyMode: (active) => {
          sendToWindow("stage:focus-company", active);
        },
        onStageYield2D: (req) => {
          sendToWindow("stage:yield-2d", req);
          syncDesktopCursorGazeTimer();
        },
        onStageSuspend: (suspended) => {
          sendToWindow("stage:suspend", suspended);
          syncDesktopCursorGazeTimer();
        },
        onMissionChanged: (pinned) => {
          sendStageMissionUpdate(pinned);
        },
        onAskUserStep: (card, sensitive, signal) => askAboutStep(card, sensitive, signal),
        onError: (source, err) => recordRecentError(source, err),
        onFullscreenGameStarted: (game) => {
          fullscreenGameActive = true;
          syncUpdaterInhibitor("game-mode", true, game);
          settings.setGameModeYield(true);
          void coachOverlayWindow?.setGameActive(true);
          syncMainWebcamStatus();
          syncDesktopCursorGazeTimer();
          sendPresence();
          const mpoTransition = win32MpoGuard.onFullscreenGameStarted(game);
          if (mpoTransition.changed) {
            applyStageOptions({ preserveFocus: mpoTransition.preserveFocus });
          }
          if (config.value.yieldToGames) {
            sendToWindow("stage:yield-2d", { yield: true });
            void voice.yieldForGame(game).catch(() => undefined);
          }
        },
        onFullscreenGameEnded: () => {
          fullscreenGameActive = false;
          syncUpdaterInhibitor("game-mode", false);
          settings.setGameModeYield(false);
          void coachOverlayWindow?.setGameActive(false);
          syncMainWebcamStatus();
          syncDesktopCursorGazeTimer();
          sendPresence();
          const mpoTransition = win32MpoGuard.onFullscreenGameEnded();
          if (mpoTransition.changed) {
            applyStageOptions({ preserveFocus: mpoTransition.preserveFocus });
          }
          if (!avatarStudioStageYielded && !stageYieldLowPower) {
            sendToWindow("stage:yield-2d", { yield: false });
          }
          void voice.resumeAfterGame().catch(() => undefined);
        },
        onVoiceSpeak: (text, from) => voice.sendVoice({ type: "heard", text, from }),
        onVoiceStopSpeaking: (options) => voice.stopSpeaking(options),
        onVoiceMuteChanged: (state) => {
          voice.setMuted(state);
          liveSubtitlesController?.setMicMuted(state.mic);
        },
        onAwayStop: () => interruptBrain(),
        onDeliverAlertFallback: (options) => {
          if (mainWindow && !mainWindow.isVisible()) mainWindow.showInactive();
          sendToWindow("brain:event", {
            type: "caution",
            message: excerpt(options.plain),
          } satisfies BrainEvent);
        },
        onGameEnded: (game, minutes) => {
          initiative?.gameEnded(game, minutes);
        },
        onBrowserSearch: (words, stop) =>
          browserDeck ? browserDeck.search(words, stop) : Promise.resolve([]),
        onBrowserRead: (url, signal) => {
          if (!browserDeck) throw new Error("Browser deck unavailable.");
          return browserDeck.read(url, signal);
        },
        onMarksClipboard: (want) => theseTwo.answerClipboard(want),
        onNeedsHuman: (message) => {
          if (mainWindow && !mainWindow.isVisible()) mainWindow.showInactive();
          sendToWindow("brain:event", { type: "caution", message } satisfies BrainEvent);
        },
        onRunSelfCheck: () => runSelfCheck(),
        getTtsMsThisTurn: () => ttsThisTurn,
        setTraceForTurn: (t) => {
          traceForTurn = t;
          if (t) hearing.attachTrace(t);
        },
        stationUsername: () => settings.stationUsername(),
        noteResetAsked: (device) => settings.noteResetAsked(device),
        setHandsAbilities: (abilities) => settings.setHandsAbilities(abilities),
        setPhoneLink: (has) => settings.setPhoneLink(has),
        setCanAskPassword: (can) => settings.setCanAskPassword(can),
        rereadStationAccount: () => settings.rereadStationAccount(),
        detectFirewall: () => settings.detectFirewall(),
        onCoachStep: (payload) => {
          if (payload && payload.active) {
            void ensureCoachOverlay().showStep(payload).catch(() => undefined);
          } else {
            void coachOverlayWindow?.showStep(null).catch(() => undefined);
          }
          emitCoachUnifiedTargetGaze(payload);
          speakPracticeLine(payload);
          // The step, and a practice's line, question and buttons, whether she speaks or not.
          sendToWindow("coach:step", mainCoachCardState(payload));
        },
        onTacticalStatusChange: (status) => {
          settings.sendTacticalStatus(status);
          sendToWindow("stage:tactical-telemetry", status);
        },
        onWorkTarget: (target) => handleWorkTarget(target),
        onWindowsAgentStatusChange: (status) => {
          settings.sendWindowsAgentStatus(status);
          sendToWindow("stage:windows-agent-telemetry", status);
        },
        ...({
          onPeripheralCue: (cue: unknown) => {
            if (config.value.handsOff || screenLocked) return;
            const clean = sanitizeMainPeripheralCue(cue);
            if (clean) sendToWindow("stage:peripheral-cue", clean);
          },
          onSharedAttentionGaze: (signal: unknown) => {
            if (config.value.handsOff || screenLocked) {
              sendToWindow("stage:shared-attention-gaze", null);
              return;
            }
            const clean = sanitizeMainSharedAttentionGaze(signal);
            sendToWindow("stage:shared-attention-gaze", clean);
          },
          onStageEmbodimentChanged: (cfg: unknown) => {
            if (!cfg || typeof cfg !== "object") return;
            const rec = cfg as Record<string, unknown>;
            sendToWindow(
              "stage:embodiment-config",
              readStageEmbodimentConfig({
                oculesicsGaze: rec["oculesicsGaze"] !== false,
                neuralFaceGesture: rec["neuralFaceGesture"] === true,
                ...(typeof rec["audio2FaceEndpointUrl"] === "string"
                  ? { audio2FaceEndpointUrl: rec["audio2FaceEndpointUrl"] }
                  : {}),
                ...(typeof rec["gestureEndpointUrl"] === "string"
                  ? { gestureEndpointUrl: rec["gestureEndpointUrl"] }
                  : {}),
              }),
            );
          },
        } as Record<string, unknown>),
      },
    });

  try {
    desktopRuntime = await attachOrStartDaemon({
      dataDir: dataDir(),
      createEmbeddedDaemon,
      // Advertised here, not in the shared defaults: only this app can place her window.
      capabilities: [WORK_PRESENCE_CAPABILITY],
      reverseHandlers: {
        "ui.askPermission": async (params, ctx) => {
          const card = params["card"] as
            | {
                mission: string;
                step: number;
                steps: number;
                title: string;
                where: string;
                command: string;
                reason: string;
              }
            | undefined;
          if (!card || typeof card !== "object") return null;
          const sensitive = params["sensitive"] === true;
          return askAboutStep(card, sensitive, ctx.signal);
        },
        "ui.browserRead": async (params, ctx) => {
          const url = typeof params["url"] === "string" ? params["url"] : "";
          if (!browserDeck || !url) throw new Error("Browser deck unavailable.");
          return browserDeck.read(url, ctx.signal);
        },
        "ui.browserSearch": async (params, ctx) => {
          const words = typeof params["words"] === "string" ? params["words"] : "";
          if (!browserDeck || !words) return [];
          return browserDeck.search(words, ctx.signal);
        },
        "ui.workTarget": (params) => handleWorkTarget(params),
        // His clipboard, only while his own press of the mark key is in flight (win32/darwin).
        "ui.marksClipboard": (params) => theseTwo.answerClipboard(params["want"]),
      },
      onVersionMismatch: (err) => {
        console.warn("[desktop] Daemon protocol/build mismatch detected:", err.message);
        return "reconnect";
      },
    });
  } catch (error) {
    if (error instanceof KeyUnavailableError) {
      lockedEncryptionError = error;
      grantKillSwitch.onVaultLock(true);
      void killActiveWorkflows("vault-locked").catch(() => undefined);
      settings.notifyVaultLocked(true);
      daemon?.setP6Locked(true);
      registerProtocol();
      restrictPermissions();
      settings.registerSettingsIpc();
      settings.openSettings();
      return;
    }
    // Quit while she was still starting (waiting for her records, say): nothing to tell.
    if (quitting) return;
    dialog.showErrorBox(
      "Astra Navi could not start",
      error instanceof Error ? error.message : String(error),
    );
    app.quit();
    return;
  }

  let recoveryKeyPending: boolean;
  let promptRecoveryKey: boolean;
  let safeModeBoot: { safeMode: boolean; consecutiveCrashes: number; reason: string | null };

  if (desktopRuntime.mode === "attached") {
    attachedMode = true;
    attachedClient = desktopRuntime.client;
    daemon = null;
    console.info(
      `[desktop] Attached to existing headless AstraDaemon (pid=${desktopRuntime.health.pid}) at ${attachedClient.getSocketPath()}.`,
    );
    void attachedClient.openAudioPlane().catch((err: unknown) => {
      console.warn(
        "[desktop] Binary audio plane unavailable; using control-plane audio fallback:",
        err instanceof Error ? err.message : err,
      );
    });
    config.setRemoteBacking({
      update: async (patch) => {
        if (!attachedClient) throw new Error("Attached AstraDaemon is disconnected.");
        await attachedClient.configPatch(patch);
      },
    });
    // A link that dropped or opened again: the practice its last coach payload showed may be gone.
    unsubscribeAttachedLink = attachedClient.onLinkChange(() => voice.notePracticePayload(null));
    unsubscribeAttachedEvents = attachedClient.onEvent((ev) => {
      if (ev.event === "brain:event" && ev.params && typeof ev.params === "object") {
        const brainEv = ev.params as BrainEvent;
        if (brainEv.type === "status" && brainEv.state === "thinking") {
          ttsThisTurn = 0;
          traceForTurn = null;
        }
        const passed = relayBrainEvent(
          brainEv,
          detailJumps,
          (shown) => sendToWindow("brain:event", shown),
          theseTwo,
        );
        if (brainEv.type === "snapshot-captured") {
          sendToWindow("stage:snapshot-captured", brainEv);
        }
        // A malformed card from the daemon was dropped: nothing to pass on.
        if (passed) {
          voice.onBrainEvent(passed);
          noteTurnForPresence(passed);
        }
      } else if (ev.event === "chat:context-taint" && ev.params && typeof ev.params === "object") {
        const p = ev.params as { tainted?: unknown };
        const tainted = p.tainted === true;
        if (tainted !== latestContextTainted) {
          latestContextTainted = tainted;
          sendToWindow("chat:context-taint", tainted);
          sendPresence();
        }
      } else if (
        ev.event === "models:custom:progress" &&
        ev.params &&
        typeof ev.params === "object"
      ) {
        settings.sendCustomBrainDownloadProgress(ev.params as CustomBrainDownloadProgressView);
      } else if (ev.event === "stage:reaction" && ev.params && typeof ev.params === "object") {
        sendToWindow("stage:reaction", ev.params);
      } else if (ev.event === "proactivity:peripheral-cue") {
        if (!config.value.handsOff && !screenLocked) {
          const clean = sanitizeMainPeripheralCue(ev.params);
          if (clean) sendToWindow("stage:peripheral-cue", clean);
        }
      } else if (ev.event === "shared-attention:gaze") {
        if (config.value.handsOff || screenLocked) {
          sendToWindow("stage:shared-attention-gaze", null);
        } else {
          sendToWindow("stage:shared-attention-gaze", sanitizeMainSharedAttentionGaze(ev.params));
        }
      } else if (ev.event === "stage:embodiment-config" && ev.params && typeof ev.params === "object") {
        const rec = ev.params as Record<string, unknown>;
        sendToWindow(
          "stage:embodiment-config",
          readStageEmbodimentConfig({
            oculesicsGaze: rec["oculesicsGaze"] !== false,
            neuralFaceGesture: rec["neuralFaceGesture"] === true,
            ...(typeof rec["audio2FaceEndpointUrl"] === "string"
              ? { audio2FaceEndpointUrl: rec["audio2FaceEndpointUrl"] }
              : {}),
            ...(typeof rec["gestureEndpointUrl"] === "string"
              ? { gestureEndpointUrl: rec["gestureEndpointUrl"] }
              : {}),
          }),
        );
      } else if (ev.event === "coach:step") {
        const payload = ev.params as CoachOverlayPayload | null;
        if (payload && payload.active) {
          void ensureCoachOverlay().showStep(payload).catch(() => undefined);
        } else {
          void coachOverlayWindow?.showStep(null).catch(() => undefined);
        }
        emitCoachUnifiedTargetGaze(payload);
        // The practice her daemon runs, if any: his practice words go to it while it shows.
        voice.notePracticePayload(payload?.active ? (payload.practice ?? null) : null);
        speakPracticeLine(payload);
        sendToWindow("coach:step", mainCoachCardState(payload));
      } else if (ev.event === "voice:muteChanged") {
        const p = ev.params as { mic?: unknown; voice?: unknown } | undefined;
        const next: { mic?: boolean; voice?: boolean } = {};
        if (typeof p?.mic === "boolean") {
          next.mic = p.mic;
          liveSubtitlesController?.setMicMuted(p.mic);
        }
        if (typeof p?.voice === "boolean") next.voice = p.voice;
        voice.setMuted(next);
      } else if (ev.event === "chat:forgotten") {
        sendToWindow("chat:forgotten");
      } else if (ev.event === "repair:changed") {
        repairChanged(ev.params);
      } else if (
        ev.event === "presence:changed" ||
        ev.event === "mission:changed" ||
        ev.event === "approval:offered" ||
        ev.event === "approval:withdrawn" ||
        ev.event === "approval:answered" ||
        ev.event === "config:changed" ||
        ev.event === "offline:state"
      ) {
        void refreshAttachedSnapshots();
      }
    });
    // His marks: sent again on every new connection, and cleared when the link drops.
    const stopFollowingMarks = theseTwo.followLink(attachedClient);
    const stopAttachedEvents = unsubscribeAttachedEvents;
    unsubscribeAttachedEvents = () => {
      stopAttachedEvents();
      stopFollowingMarks();
    };
    void theseTwo.resync();
    await refreshAttachedSnapshots();
    const rk = await attachedClient
      .recoveryKeyStatus()
      .catch(() => ({ pending: false, hasSavedUserData: false, shouldPrompt: false }));
    recoveryKeyPending = rk.pending === true;
    promptRecoveryKey =
      typeof rk.shouldPrompt === "boolean"
        ? rk.shouldPrompt
        : shouldPromptRecoveryKey(rk.hasSavedUserData === true, { recoveryKeyPending });
    safeModeBoot = {
      safeMode: attachedPresence?.safeMode ?? desktopRuntime.health.safeMode,
      consecutiveCrashes: attachedPresence?.consecutiveCrashes ?? 0,
      reason: attachedPresence?.safeModeReason ?? null,
    };
  } else {
    attachedMode = false;
    attachedClient = null;
    daemon = desktopRuntime.daemon;
    unsubscribeGrantChanges?.();
    unsubscribeGrantChanges =
      daemon.getSafetyHandle()?.grantStore.onStateChange((ev) => {
        sendToWindow("stage:grants-changed", {
          activeCount: ev.activeCount,
          ...(ev.reason ? { reason: ev.reason } : {}),
        });
      }) ?? null;
    daemon.onSyncStateChange(() => settings.sendSyncStatus());
    voice.attachCallHushingMonitor(daemon.getCallHushingMonitor());
    // First run (or a store just upgraded) made a recovery key; defer prompt until personal data exists.
    recoveryKeyPending = daemon.getEncryptedStore()?.isRecoveryKeyPending() === true;
    promptRecoveryKey = shouldPromptRecoveryKey(daemon.hasSavedUserData(), { recoveryKeyPending });
    daemon.getResourceGovernor()?.setStageYieldCallbacks({
      onStageYield: (req) => {
        stageYieldLowPower = true;
        sendToWindow("stage:yield-2d", { yield: true });
        sendToWindow("app:state", appState(false));
        syncDesktopCursorGazeTimer();
        return {
          yielded: true,
          mode: req.mode,
          freedVramBytes: Math.max(req.targetVramSavedBytes, 512 * 1024 * 1024),
        };
      },
      onStageRestore: () => {
        stageYieldLowPower = false;
        if (!avatarStudioStageYielded && !(fullscreenGameActive && config.value.yieldToGames)) {
          sendToWindow("stage:yield-2d", { yield: false });
        }
        sendToWindow("app:state", appState(false));
        syncDesktopCursorGazeTimer();
      },
    });
    daemon.getSpatialBinder()?.setCursorProvider(() => {
      if (config.value.handsOff || screenLocked) return null;
      try {
        const pt = screen.getCursorScreenPoint();
        return { x: pt.x, y: pt.y };
      } catch {
        return null;
      }
    });
    refreshPluginSandboxTelemetry();

    brain = daemon.getBrain();
    engine = daemon.getEngine();
    noticeWatch = daemon.getNoticeWatch();
    gameWatch = daemon.getGameWatch();
    agenda = daemon.getAgenda();
    agendaWatch = daemon.getAgendaWatch();
    initiative = daemon.getInitiative();
    safeModeBoot = daemon.getSafeModeStatus();
    if (!safeModeBoot.safeMode) {
      if (noticeWatch) {
        if (config.value.notices.read) noticeWatch.start();
      }
      agendaWatch?.startAfter(8000);
    }
  }

  win32MpoGuard.syncConfiguredMode(config.value.windowMode);

  // `handOff` false: the lock is not new (read at start), so the desktop starts no handoff.
  const onPowerSleepOrLock = (reason: string, handOff = true): void => {
    if (quitting) return;
    const wasLocked = screenLocked;
    screenLocked = true;
    grantKillSwitch.onVaultLock(true);
    void killActiveWorkflows("screen-lock").catch(() => undefined);
    settings.notifyVaultLocked(true);
    daemon?.getMissions()?.handleVaultLock();
    daemon?.setP6Locked(true);
    daemon?.getAcousticEventLoop()?.setScreenLocked?.(true);
    void daemon?.getManagedLlamaServer()?.onPrivacyBoundary("screen-lock").catch(() => undefined);
    const osBus = daemon?.getOsEventBus() ?? null;
    osBus?.setScreenLocked(true);
    daemon?.getSpatialBinder()?.clearCursorPosition();
    if (attachedClient) {
      if (attachedMode) {
        // Kept and sent again by the client until the daemon holds it, across reconnects too.
        void attachedClient.setScreenLocked(true);
      }
      void attachedClient.call("spatial.clearCursor").catch(() => undefined);
    }
    sendToWindow("stage:suspend", true);
    syncDesktopCursorGazeTimer();
    syncMainWebcamStatus();
    sendPresence();
    if (wasLocked || !handOff) return;
    if (!config.value.tier10.sessionContinuity && !config.value.devices.station) return;
    if (attachedMode && attachedClient) {
      void attachedClient
        .call("continuity.handoff", {
          from: "desktop",
          to: "mobile",
          reason,
          allowMinimalPinnedMissionOnly: true,
        })
        .catch((error: unknown) => console.warn("[continuity] handoff failed:", error));
      return;
    }
    // When embedded `daemon` has an active `osBus`, `osBus.setScreenLocked(true)` above already
    // triggered `handoffContinuity.onPcLocked(...)` once; never create a duplicate ticket here.
    if (osBus) return;
    const handler = daemon?.getRegisteredRpcHandler("continuity.handoff");
    if (!handler) return;
    void Promise.resolve(
      handler(
        { from: "desktop", to: "mobile", reason, allowMinimalPinnedMissionOnly: true },
        { emitEvent: () => undefined },
      ),
    ).catch((error: unknown) => console.warn("[continuity] handoff failed:", error));
  };
  const onPowerWakeOrUnlock = (): void => {
    if (quitting) return;
    screenLocked = false;
    const stillLocked = lockedEncryptionError !== null || (daemon?.isLocked() ?? false);
    settings.notifyVaultLocked(stillLocked);
    // Waking is not unlocking where the bus reads the lock screen itself (Linux).
    const busLocked = daemon?.getOsEventBus()?.setScreenLocked(false).screenLocked ?? false;
    daemon?.setP6Locked(stillLocked || busLocked);
    if (attachedMode && attachedClient) {
      void attachedClient.setScreenLocked(false);
    }
    sendToWindow("stage:suspend", false);
    syncDesktopCursorGazeTimer();
    syncMainWebcamStatus();
    sendPresence();
    if (!config.value.tier10.sessionContinuity && !config.value.devices.station) return;
    if (attachedMode && attachedClient) {
      void attachedClient
        .call("continuity.wake", { screenLocked: false })
        .catch((error: unknown) => console.warn("[continuity] wake failed:", error));
      return;
    }
    const handler = daemon?.getRegisteredRpcHandler("continuity.wake");
    if (!handler) return;
    void Promise.resolve(
      handler({ screenLocked: false }, { emitEvent: () => undefined }),
    ).catch((error: unknown) => console.warn("[continuity] wake failed:", error));
  };
  // Each event ends the start reading's re-checks (below): from then on the events say it.
  let lockAtStart: ScreenLockAtStart | null = null;
  powerMonitor.on("suspend", () => {
    lockAtStart?.stop();
    onPowerSleepOrLock("system-suspend");
  });
  powerMonitor.on("lock-screen", () => {
    lockAtStart?.stop();
    onPowerSleepOrLock("screen-locked");
  });
  powerMonitor.on("resume", () => {
    lockAtStart?.stop();
    onPowerWakeOrUnlock();
  });
  powerMonitor.on("unlock-screen", () => {
    lockAtStart?.stop();
    onPowerWakeOrUnlock();
  });
  // The events only tell of a change, so the lock as it stands is read once, now they are
  // heard: started while locked, she would take it as unlocked until the next one. Windows only
  // (see screenLockAtStart.ts); macOS and Linux go on as before, sending nothing at attach.
  // A lock read here is not new, so it starts no handoff: the desktop that saw it come did,
  // or, for a daemon that never knew, the daemon does on taking the lock.
  lockAtStart = applyScreenLockAtStart({
    platform: process.platform,
    idleState: () => powerMonitor.getSystemIdleState(60),
    onLocked: () => onPowerSleepOrLock("screen-locked", false),
    // An attached daemon may still hold the lock a desktop that crashed told it. One embedded
    // here started with this desktop, unlocked.
    onUnlocked: () => {
      if (attachedMode && attachedClient) void attachedClient.setScreenLocked(false);
    },
    onLockEnded: () => onPowerWakeOrUnlock(),
  });

  if (process.platform === "linux" && !linuxDesktopEnv?.isKdeWayland && daemon) {
    void daemon
      .getPortalAdapter()
      ?.probe()
      .then((caps) => {
        cachedPortalNotice = summarizeXdgPortalCapabilities(caps);
      })
      .catch(() => undefined);
  }

  await voice.createVoice();
  // After the voice exists, in either mode: the daemon keeps the journal, his settings and reports.
  const repairLink = attachedClient
    ? attachedLink(attachedClient)
    : daemon
      ? embeddedLink(daemon)
      : null;
  if (repairLink !== null && desktopSelfRepair === null && !quitting) {
    desktopSelfRepair = createDesktopSelfRepair({
      voice,
      link: repairLink,
      // Its own report, when the daemon cannot take it: a notification, never a chat caution.
      showNotice: notifyOnly,
      mainWindow: () => mainWindow,
    });
  }
  await loadModelBundle();
  if (config.value.characterBundle && existsSync(config.value.characterBundle)) {
    await modelFiles.switchCharacterBundle(config.value.characterBundle).catch((error: unknown) => {
      console.warn("[character-bundle] could not reopen saved bundle; using default avatar:", error);
    });
  }

  registerProtocol();
  restrictPermissions();

  autoUpdaterHandle?.dispose();
  autoUpdaterHandle = registerAutoUpdater({
    currentVersion: app.getVersion(),
    encryptedStore: daemon?.getEncryptedStore() ?? null,
    dataDir: daemon?.getDataDir() ?? dataDir(),
    stagingDir: join(userCacheDir(), "updates"),
    launchInstallerAndQuit: async (staged) => {
      const openErr = await shell.openPath(staged.stagedPath);
      if (openErr) {
        throw new Error(`Could not launch staged update installer: ${openErr}`);
      }
      app.quit();
    },
    registerIpcHandle: (channel, handler) => {
      ipcMain.handle(channel, (event, ...args) => {
        if (!settings.fromSettingsWindow(event) && !fromMainWindow(event)) {
          throw new Error("Not allowed from here.");
        }
        return handler(...args);
      });
    },
  });
  const encStore = daemon?.getEncryptedStore() ?? null;
  if (encStore) {
    signedUpdater = new SignedUpdater({
      encryptedStore: encStore,
      currentVersion: app.getVersion(),
      currentArtifactPath: process.execPath,
      stagingDir: join(userCacheDir(), "updates"),
    });
    void signedUpdater.recordBootStartup().catch(() => undefined);
    crashHealthStore = new CrashHealthStore({ encryptedStore: encStore });
    void crashHealthStore.recordSessionStart().catch(() => undefined);
  } else {
    signedUpdater = null;
    crashHealthStore = null;
  }

  replayUpdaterInhibitors();
  autoUpdaterBootHealthyTimer = setTimeout(() => {
    autoUpdaterHandle?.markBootHealthy();
    void signedUpdater?.markBootHealthy().catch(() => undefined);
    autoUpdaterBootHealthyTimer = null;
  }, 15_000);
  autoUpdaterBootHealthyTimer.unref();

  registerDesktopIpc({
    config,
    fromMainWindow,
    appState,
    sendPresence,
    resetTyped: () => {
      typedTaken = 0;
    },
    noteTyped: () => {
      typedTaken += 1;
    },
    brain: () => daemon?.getBrain() ?? null,
    clearFastFollowUps: () => daemon?.getFastFollowUps()?.clear(),
    archive: () => daemon?.getArchive() ?? null,
    agenda: () => daemon?.getAgenda() ?? null,
    sight: () => daemon?.getSight() ?? null,
    exclusionPolicy: () => daemon?.getMemoryStore()?.getExclusionPolicy() ?? null,
    quarantinedReader: () => daemon?.getBrain()?.getQuarantinedReader() ?? null,
    initiative: () => daemon?.getInitiative() ?? null,
    onDropOutsideText: () => {
      daemon?.getBrain()?.noteDroppedOutsideText();
      latestContextTainted = true;
      sendToWindow("chat:context-taint", true);
      sendPresence();
    },
    onDropVisualTaint: (ev) => {
      daemon?.getBrain()?.noteDroppedVisualTaint(ev);
      latestContextTainted = true;
      sendToWindow("chat:context-taint", true);
      sendPresence();
    },
    onMicHotplugState: (state) => {
      latestMicHotplugState = state;
    },
    attachedClient: () => attachedClient,
    workspaceDir:
      daemon?.getEnvironment()?.workspace ?? attachedPresence?.workspaceDir ?? workspaceDir(),
    privateDirs: herPrivateDirs(),
    voice,
    interruptBrain,
    resizeWindow,
    setClickThrough,
    setSilhouettePassThrough,
    setQuietForOneHour,
    setHologramShaderEnabled: async (enabled) => {
      if (lockedEncryptionError) {
        sendToWindow("app:state", appState(false));
        return;
      }
      await config.update({ hologramShader: enabled });
      sendToWindow("stage:hologram-shader", { enabled });
      sendToWindow("app:state", appState(false));
      sendPresence();
    },
    setLiveSubtitlesEnabled: async (enabled) => {
      if (lockedEncryptionError) {
        sendToWindow("app:state", appState(false));
        return;
      }
      // Fail-closed: never enable live subtitles while Hands-Off or a fullscreen game is active.
      if (enabled && (config.value.handsOff || fullscreenGameActive)) {
        syncLiveSubtitles();
        sendToWindow("app:state", appState(false));
        sendPresence();
        return;
      }
      await setLiveSubtitlesEnabled(enabled);
    },
    clearContextTaint,
    setHandsOff,
    onWebcamStatus: (status) => {
      if (!isCameraPipelineEnabled()) {
        syncMainWebcamStatus();
        return;
      }
      const pauseReason = currentWebcamPauseReason();
      if (pauseReason !== null && status.state !== "paused") {
        syncMainWebcamStatus();
        return;
      }
      webcamStatus = {
        ...status,
        enabled: true,
        pauseReason,
      };
      settings.sendWebcamStatus(webcamStatus);
    },
    onNeuralTelemetry: (telemetry) => {
      latestStageNeuralTelemetry = telemetry;
      settings.sendNeuralAnimationStatus(getStageNeuralAnimationStatus());
    },
    coachAction: async (action) => {
      const coach = daemon?.getGuidedCoach();
      if (coach) {
        if (action === "prev") await coach.prevStep();
        else if (action === "next") await coach.nextStep();
        else if (action === "stop") await coach.stop();
        return;
      }
      if (attachedClient) {
        await attachedClient.coachAction(action);
      }
    },
    undoSnapshot: async (snapshotId) => {
      const undoMgr =
        daemon?.getBrain()?.getSafetyServices().snapshotUndo ??
        daemon?.getSafetyHandle()?.snapshotUndo ??
        null;
      if (!undoMgr) return { ok: false, message: "Snapshot undo unavailable." };
      const res = await undoMgr.undo(snapshotId);
      return {
        ok: res.ok,
        restoredCount: res.restoredPaths.length,
        ...(res.error ? { message: res.error } : {}),
      };
    },
    revokeAllGrants: async () => {
      if (attachedMode && attachedClient) {
        const res = (await attachedClient
          .call("safety.revokeAll", { reason: "stage-shield-click" })
          .catch(() => null)) as
          | { ok?: boolean; revokedCount?: number; activeCount?: number; elapsedMs?: number }
          | null;
        sendToWindow("stage:grants-changed", { activeCount: 0, reason: "stage-shield-click" });
        return {
          ok: res?.ok !== false,
          revokedCount: typeof res?.revokedCount === "number" ? res.revokedCount : 0,
          activeCount: 0,
          elapsedMs: typeof res?.elapsedMs === "number" ? res.elapsedMs : 0,
        };
      }
      const res = grantKillSwitch.revokeNow("stage-shield-click");
      return { ok: true, ...res };
    },
    missionAction: async (action, missionId) => {
      const board = daemon?.getMissionBoard();
      if (!board) return;
      if (action === "pause") await board.pause(missionId);
      else if (action === "resume") await board.resume(missionId);
      else if (action === "cancel") await board.cancel(missionId, { from: "pc" });
    },
    onWorkPresenceReady: (targetId) => workPresence?.onStageReady(targetId),
    onReachGeometry: (geometry) => {
      latestReachGeometry = geometry;
    },
    onUiOpenState: (state) => {
      latestUiOpenState = state;
      workPresence?.onUiOpenState(state);
    },
    openSettings: () => settings.openSettings(),
    importModel,
    importModelFile,
    aiReportContext: () => {
      const loc =
        daemon?.getEffectiveInferenceLocality() ??
        describeEffectiveInferenceLocality({
          inference: config.value.inference,
          binding: config.value.routing.bindings["default"] ?? null,
          providers: config.value.providers,
        });
      const rawBrain = config.value.brain;
      const localBrainLabel =
        rawBrain in BRAIN_MODELS
          ? BRAIN_MODELS[rawBrain as BrainModel["id"]].label
          : (findCatalogEntry(rawBrain)?.model.label ?? safeBrainLabel(rawBrain));
      const brainLabel =
        loc.provider === "openai-compatible"
          ? `${config.value.inference.model.trim() || "OpenAI-compatible model"} (${loc.scope})`
          : loc.provider !== "local" && loc.provider !== "local-llama"
            ? loc.label
            : localBrainLabel;
      const redaction = collectConfigRedactionLists(
        {
          ...config.value,
          ...collectDesktopRedactionExtras(),
        },
        {
          stationUsername: settings.stationUsername(),
        },
      );
      return {
        appVersion: app.getVersion(),
        reportsDir: aiReportsDir(),
        brainLabel,
        inferenceScope: loc.scope,
        extraSecrets: redaction.identifiers,
        mcpEnvSecrets: redaction.mcpCredentials,
        credentialSecrets: redaction.credentials,
      };
    },
  });
  // Phase 9 E1: the coach card's practice buttons drive her daemon's own practice runs, never a
  // second set here; attached, they go to `lessons.command`.
  registerPracticeCardIpc({
    fromMainWindow,
    practiceRuns: () => daemon?.getPracticeRuns() ?? null,
    attachedClient: () => attachedClient,
  });

  settings.registerSettingsIpc();
  workbench.registerIpc();
  registerFleetIpc({
    config,
    fleet: () => daemon?.getFleet() ?? null,
    fromSettingsWindow: settings.fromSettingsWindow,
    settingsView: settings.settingsView,
  });
  registerAgendaIpc({
    config,
    agenda: () => daemon?.getAgenda() ?? null,
    fromSettingsWindow: settings.fromSettingsWindow,
    settingsView: settings.settingsView,
  });
  registerMcpIpc({
    config,
    mcpHub: () => daemon?.getMcpHub() ?? null,
    // Offline, a remote server saved here waits, as the daemon's own servers do.
    mcpServersToConnect: async (servers) =>
      daemon ? daemon.mcpServersToConnect(servers) : [...servers],
    fromSettingsWindow: settings.fromSettingsWindow,
    settingsView: settings.settingsView,
  });
  registerMcpDirectoryIpc({
    config,
    // Strictly reuse the daemon's sealed McpLockfileStore; never instantiate a plaintext
    // fallback inside dataDir() when attached to a headless daemon or locked.
    lockfileStore: () => daemon?.getMcpLockfileStore() ?? null,
    mcpHub: () => daemon?.getMcpHub() ?? null,
    mcpServersToConnect: async (servers) =>
      daemon ? daemon.mcpServersToConnect(servers) : [...servers],
    fromSettingsWindow: settings.fromSettingsWindow,
    isHandsOff: () => config.value.handsOff === true || attachedPresence?.handsOff === true,
    encryptionLockState: () =>
      lockedEncryptionError
        ? { locked: true, reason: "locked", message: lockedEncryptionError.message }
        : { locked: false },
  });
  registerPluginConnectionsIpc({
    plugins: () => daemon,
    fromSettingsWindow: settings.fromSettingsWindow,
  });
  vmcBridge = new VmcBridge({ handsOff: config.value.handsOff === true });
  daemon?.setVmcBridge(vmcBridge);
  vmcBridgeIpc = registerVmcBridgeIpc<Electron.IpcMainInvokeEvent>(ipcMain, {
    bridge: vmcBridge,
    fromTrustedWindow: (event) => settings.fromSettingsWindow(event),
    assertDataUnlocked: (actionLabel) => {
      if (lockedEncryptionError) {
        throw new Error(
          lockedEncryptionError.message ||
            `Her encrypted data is locked; unlock it before ${actionLabel}.`,
        );
      }
    },
    isHandsOff: () => config.value.handsOff === true || attachedPresence?.handsOff === true,
  });
  const daemonIdeBridge = daemon?.getIdeBridgeServer() ?? null;
  if (daemonIdeBridge) {
    ideBridge = daemonIdeBridge;
    ideBridgeOwnedByMain = false;
  } else {
    const ideAuto = await autoStartIdeBridge({
      allowedWorkspaces: () => {
        const roots = [workspaceDir()];
        const daemonWs = daemon?.getEnvironment()?.workspace;
        if (daemonWs && !roots.includes(daemonWs)) roots.push(daemonWs);
        return roots;
      },
      remoteWorkspaceMap: () => config.value.ideBridge?.remoteWorkspaceMap ?? [],
      allowConnectedIdeWorkspaces: false,
    });
    if (ideAuto.ok) {
      ideBridge = ideAuto.server;
      ideBridgeOwnedByMain = true;
    } else {
      console.warn("[ide-bridge] failed to start:", ideAuto.error);
      ideBridge = null;
      ideBridgeOwnedByMain = false;
    }
  }
  watchIdeClients(ideBridge);
  registerIdeBridgeIpc({
    bridge: () => ideBridge,
    workspaceDir: () => workspaceDir(),
    fromTrustedWindow: (event) =>
      settings.fromSettingsWindow(event) || event.sender === stageContents(),
    fromMainWindow: (event) => event.sender === stageContents(),
    jumps: detailJumps,
  });
  registerMarksIpc(ipcMain, {
    fromMainWindow: (event) => event.sender === stageContents(),
    marks: theseTwo,
  });
  registerStoriesIpc({
    fromMainWindow: (event) => event.sender === stageContents(),
    assertDataUnlocked: (actionLabel) => {
      if (lockedEncryptionError) {
        throw new Error(
          lockedEncryptionError.message ||
            `Her encrypted data is locked; unlock it before ${actionLabel}.`,
        );
      }
    },
    stories: storiesInApp,
    attachedClient: () => attachedClient,
  });
  registerBetaTelemetryIpc({
    fromTrustedWindow: (event) =>
      settings.fromSettingsWindow(event) || event.sender === stageContents(),
    assertDataUnlocked: (actionLabel) => {
      if (lockedEncryptionError) {
        throw new Error(
          lockedEncryptionError.message ||
            `Her encrypted data is locked; unlock it before ${actionLabel}.`,
        );
      }
    },
    signedUpdater: () => signedUpdater,
    crashHealthStore: () => crashHealthStore,
    interruptionTelemetry: () => daemon?.getInterruptionTelemetry() ?? null,
  });

  if (linuxDesktopEnv?.isKdeWayland) {
    removeKwinHelper = await installKwinHelper({
      appId: app.getName(),
      title: WINDOW_TITLE,
      // A script the window manager reads: in the user's cache folder, not the data folder.
      scriptPath: join(userCacheDir(), "kwin-helper.js"),
      margin: CORNER_MARGIN,
      ownPid: process.pid,
    });
    canResize = removeKwinHelper !== null;
  } else if (linuxDesktopEnv?.notice) {
    console.info(`[desktop] ${linuxDesktopEnv.notice}`);
  }

  settings.noteStartAtLogin(await startsAtLogin());
  const smokeFirstWindow = !app.isPackaged && process.env["ASTRA_NAVI_SMOKE_FIRST_WINDOW"] === "1";
  createWindow(smokeFirstWindow ? { showOnReady: "hidden" } : undefined);
  screen.on("display-added", () => {
    windowPerchController?.stepNow();
    liveSubtitlesController?.repositionOverlay();
  });
  screen.on("display-removed", () => {
    rescueOffscreenWindow();
    windowPerchController?.stepNow();
    liveSubtitlesController?.repositionOverlay();
  });
  screen.on("display-metrics-changed", () => {
    rescueOffscreenWindow();
    windowPerchController?.stepNow();
    liveSubtitlesController?.repositionOverlay();
  });
  const hotkeyStatus = applyHotkeys();
  if (hotkeyStatus.failed.length > 0) {
    console.warn(`[hotkeys] Failed to register: ${hotkeyStatus.failed.join(", ")}`);
  }
  createTray();

  const dogfoodWorkbench = process.env["ASTRA_NAVI_DOGFOOD_WORKBENCH"] === "1";
  if (dogfoodWorkbench && daemon) {
    try {
      const seedTraceFile = join(dataDir(), "dogfood-traces.json");
      if (existsSync(seedTraceFile)) {
        const parsed = JSON.parse(await readFile(seedTraceFile, "utf8")) as unknown;
        if (Array.isArray(parsed)) {
          for (const entry of parsed) {
            if (entry && typeof entry === "object") daemon.traces.add(entry as TurnTrace);
          }
        }
      }
    } catch (error) {
      console.warn("[dogfood] could not load seeded traces:", error);
    }
    await daemon.getStandingOrders()?.start().catch(() => undefined);
    await daemon.getMissionBoard()?.load().catch(() => undefined);
    workbench.open("missions");
  }

  if (
    !dogfoodWorkbench &&
    !smokeFirstWindow &&
    (safeModeBoot.safeMode || promptRecoveryKey || (!config.value.onboardingComplete && !brainDownloading)) &&
    !process.env["AI_CHAN_DEBUG_CAPTURE"] &&
    !process.env["AI_CHAN_DEBUG_SETTINGS"]
  ) {
    settings.openSettings();
  }

  syncLiveSubtitles();
  rebuildTrayMenu();
  sendPresence();
  sendCompanionStateEnums();

  scheduleDebugAids({
    config,
    mainWindow: () => mainWindow,
    mainContents: stageContents,
    stageCrop: () => stage?.cropState() ?? null,
    settingsWindow: () => settings.settingsWindow(),
    brain: () => daemon?.getBrain() ?? null,
    browserDeck: () => browserDeck,
    listening: () => voice.listening(),
    audioBlocks: () => voice.audioBlocks(),
    sendToWindow,
    openSettings: () => settings.openSettings(),
  });
}

void main().catch((error: unknown) => {
  console.error(error);
  app.exit(1);
});

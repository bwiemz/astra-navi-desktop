import { join } from "node:path";
import {
  app,
  BaseWindow,
  BrowserWindow,
  clipboard,
  dialog,
  ipcMain,
  powerMonitor,
  screen,
  session,
  shell,
  WebContentsView,
} from "electron";
import type { Agenda } from "../core/agenda.ts";
import { briefingLines } from "../core/agendaTools.ts";
import type { AgendaWatch } from "../core/agendaWatch.ts";
import type { Brain } from "../core/brain.ts";
import { createGrantKillSwitchHook } from "../core/capabilityGrants.ts";
import { gameOnCard as cardGameOnCard } from "../core/cardWatch.ts";
import { ConfigStore } from "../core/config.ts";
import { KeyUnavailableError, type EncryptedStore } from "../core/encryptedStore.ts";
import { SealedConfigFile } from "../core/sealedConfigFile.ts";
import type { EngineStatus, LocalEngine } from "../core/engine.ts";
import { isGameRunning, type GameWatch } from "../core/gameWatch.ts";
import type { CoachOverlayPayload } from "../core/guidedCoach.ts";
import type { IdeBridgeServer } from "../core/ideBridge.ts";
import type { Initiative } from "../core/initiative.ts";
import { shouldPromptRecoveryKey } from "../core/keyRecovery.ts";
import type { LanguageCode } from "../core/languages.ts";
import type { PinnedMissionView } from "../core/missionPlan.ts";
import type { NoticeWatch } from "../core/notices.ts";
import { describeEffectiveInferenceLocality } from "../core/openaiBackend.ts";
import { configFile, dataDir, resolveBundledRoot } from "../core/paths.ts";
import { holdPassphraseOutOfEnvironment } from "../core/secrets.ts";
import { SpeculativeIntentCoordinator } from "../core/speculativeIntent.ts";
import { excerpt } from "../core/standingOrders.ts";
import type { Stories } from "../core/storyOffers.ts";
import type { ConfigRedactionSource } from "../core/supportBundle.ts";
import type { TurnTrace } from "../core/trace.ts";
import { userCacheDir } from "../core/transientDirs.ts";
import { DEFAULT_TURN_BUDGETS } from "../core/turnBudget.ts";
import type { VmcBridge, VmcBridgeIpcRegistration } from "../core/vmcBridge.ts";
import { killActiveWorkflows } from "../core/wasmWorkflowRunner.ts";
import { ControlSeparationController } from "../core/controlSeparation.ts";
import {
  attachOrStartDaemon,
  type AttachedDaemonClient,
  type AttachedPresenceSnapshot,
  type DesktopDaemonHandle,
} from "../daemon/attachedClient.ts";
import { createStoriesCalls } from "../daemon/handlers/storiesHandlers.ts";
import { APP_HER_STORE_OPEN, AstraDaemon } from "../daemon/runtime.ts";
import {
  UNOFFICIAL_NOTICE,
  type AppState,
  type BrainEvent,
  type HeldCorner,
  type LiveSubtitlesStatus,
  type PerchStatus,
  type StageNeuralAnimationTelemetry,
  type WebcamPauseReason,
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
import { computeMultiMonitorDock, type DockEdge } from "../shared/spatialStage.ts";
import { stageModeFor, type StageDrawnSide } from "../shared/stageCrop.ts";
import {
  DEFAULT_PERCH_STATUS,
  DEFAULT_PERCH_TELEMETRY,
  type PerchBackend,
} from "../shared/windowPerching.ts";
import {
  WORK_PRESENCE_CAPABILITY,
  parseWorkTarget,
  type StageAnchor,
  type WorkTargetReply,
} from "../shared/workPresence.ts";
import { registerAgendaIpc } from "./agendaIpc.ts";
import { registerMemoryV7Ipc } from "./memoryV7Ipc.ts";
import { registerProactivityV7Ipc } from "./proactivityV7Ipc.ts";
import { syncContextTaintAndLineage } from "./approvalPreviewIpc.ts";
import { boundedShutdown, relaunchCleanly } from "./codeFixRestart.ts";
import { registerDesktopIpc } from "./desktopIpc.ts";
import { DetailJumps, relayBrainEvent } from "./detailJumps.ts";
import { createHearingTimeline } from "./hearingTimeline.ts";
import {
  createLinuxCompanionOverlay,
  detectLinuxDesktopEnvironment,
  type LinuxDesktopEnvironment,
} from "./kwin.ts";
import {
  createLinuxInputRegionBackend,
  LinuxInputRegionController,
} from "./linuxInputRegion.ts";
import { startsAtLogin } from "./loginStart.ts";
import { createModelFiles } from "./modelFiles.ts";
import { mainCoachCardState, registerPracticeCardIpc } from "./practiceCardIpc.ts";
import { applyScreenLockAtStart, type ScreenLockAtStart } from "./screenLockAtStart.ts";
import {
  attachedLink,
  createDesktopSelfRepair,
  embeddedLink,
} from "./selfRepairDesktop.ts";
import { createSettingsController } from "./settingsIpc.ts";
import { programShown } from "./shown.ts";
import {
  registerAutoUpdater,
  type RegisteredAutoUpdaterHandle,
} from "./signedUpdater.ts";
import { createStageWindow, type StageWindow } from "./stageWindow.ts";
import type { StoriesAccess } from "./storiesIpc.ts";
import { TheseTwoDesktop } from "./theseTwoDesktop.ts";
import { createVoiceController, practiceLineSpeaker } from "./voiceControl.ts";
import { createVoiceHoldDeps } from "./voiceHoldWiring.ts";
import {
  applyGpuCompositingEscapeHatch,
  resolveRecreateShowBehavior,
  Win32MpoFlickerGuard,
  type WindowShowBehavior,
} from "./win32MpoGuard.ts";
import {
  WindowPerchController,
  resolvePerchBackend as resolveMultiCompositorPerchBackend,
  toSharedPerchBackend,
  type MultiCompositorPerchBackend,
  type PerchGateState,
} from "./windowPerching.ts";
import {
  attachNavigationGuards,
  buildHardenedWebPreferences,
  evaluateMediaPermissionCheck,
  evaluateMediaPermissionRequest,
  isWebContentsGuarded,
  resolveWebcamPauseReason,
} from "./windowSecurity.ts";
import { createWorkbenchController } from "./workbenchIpc.ts";
import { type WorkPresenceController, perchStatusEndsPresence, watchTurnEnd } from "./workPresence.ts";
import {
  applyDesktopHotkeys,
  buildDesktopIpcExtraHandlers,
  buildVoiceAuxCallbacks,
  handleAttachedAuxEvent,
  wireEmbeddedDaemonRuntimeCallbacks,
} from "./bootstrap/attachedAndDesktopEvents.ts";
import {
  createUpdaterAndCrashDiagnostics,
  initLocalCrashReporter,
} from "./bootstrap/crashAndRollback.ts";
import {
  askAboutMissionStepHelper,
  clearContextTaintHelper,
  collectDesktopRedactionExtrasHelper,
  confirmAndForgetConversations,
  createPowerMonitorContinuityDispatchers,
  emitCoachUnifiedTargetGazeHelper,
  loadAndBindCharacterBundleHelper,
  refreshAttachedSnapshotsHelper,
  refreshPluginSandboxTelemetryHelper,
  runImportFromCommandLine,
  setQuietForOneHourHelper,
} from "./bootstrap/desktopLifecycleHelpers.ts";
import {
  buildDaemonReverseHandlers,
  buildDesktopIpcCoreAccessors,
  buildEmbeddedDaemonAuxUiBridge,
  buildVoiceExtraDeps,
  createDesktopReportsController,
  createDesktopTrayController,
  createStartupWindowCoordinator,
  dispatchContinuityHandoffOnLock,
  dispatchContinuityWakeOnUnlock,
  disposeDesktopAuxShutdown,
  finalizeAttachedModeSession,
  finalizeWindowStartupAndDebugAids,
  initDesktopKeyringAndBrowserDeck,
  probeLinuxXdgPortalIfNeeded,
  registerAppLifecycleGuards,
  registerSupplementalIpcAndKwin,
  reopenSavedCharacterBundle,
} from "./bootstrap/mainRuntimeWiring.ts";
import { buildSettingsControllerDeps } from "./bootstrap/settingsControllerDeps.ts";
import {
  buildCustomBrainTelemetry,
  buildStageNeuralAnimationStatus,
  dispatchStageMissionUpdate,
  ensureStageGpuTelemetryProbed as ensureStageGpuTelemetryProbedHelper,
  getEffectiveSubtitlesStatusHelper,
  getEffectiveWebcamStatusHelper,
  readStageEmbodimentConfig as readStageEmbodimentConfigHelper,
  syncDesktopCursorGazeTimerHelper,
  syncHologramWindowTrackerHelper,
  syncLiveSubtitlesHelper,
  type MainStageEmbodimentConfig,
  type StageGpuTelemetryState,
} from "./bootstrap/stageRuntimeHelpers.ts";
import {
  attachStageWindowAuxEvents,
  buildKwinPerchOption,
  computeDefaultStagePosition,
  connectedDisplays,
  createDesktopUiActions,
  createMainAuxState,
  StageRendererRecoveryGuard,
  createRecentErrorRecorder,
  createUpdaterInhibitorTracker,
  createWorkPresenceControllerHelper,
  handleStageRenderProcessGone,
  perchDisplaysNow,
  readCursorScreenPoint,
  registerAppProtocolSchemes,
  rescueOffscreenStageWindow,
  snapStageWindowToNearestEdge,
} from "./bootstrap/stageWindowOps.ts";
import {
  buildAiReportContextHelper,
  buildWorkbenchControllerDeps,
  emitStagePresenceBundle,
} from "./bootstrap/workbenchAndTrayDeps.ts";

// Before anything starts: no command, model server or other program it starts gets her key.
holdPassphraseOutOfEnvironment();
// Local-only Crashpad crash dumps (zero outbound upload; respects ASTRA_CRASH_DUMPS_DIR).
const localCrashReporter = initLocalCrashReporter();

const SCHEME = "astranavi";
const LEGACY_SCHEME = "aichan";
const APP_ORIGIN = `${SCHEME}://app`;
const CORNER_MARGIN = { right: 24, bottom: 8 };
const WINDOW_TITLE = "Astra Navi Desktop";
const RENDERER_DIR = join(import.meta.dirname, "../renderer");
const { recordRecentError, getRecentErrors } = createRecentErrorRecorder(30);
const linuxDesktopEnv: LinuxDesktopEnvironment | null =
  process.platform === "linux" ? detectLinuxDesktopEnvironment() : null;
const aux = createMainAuxState();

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

registerAppProtocolSchemes(SCHEME, LEGACY_SCHEME);

const config = new ConfigStore(configFile());
let desktopRuntime: DesktopDaemonHandle<AstraDaemon> | null = null;
let daemon: AstraDaemon | null = null;
let attachedClient: AttachedDaemonClient | null = null;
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
let brainAsleep = false;
let brainAsleepFor: string | null = null;
let ttsThisTurn = 0;
let traceForTurn: TurnTrace | null = null;
/** Her cards' jumps: each item's path stays here, and the window gets only an id (8B-3b). */
const detailJumps = new DetailJumps({
  bridge: () => aux.ideBridge,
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
let removeKwinHelper: (() => Promise<void>) | null = null;
let quitting = false;
let recreatingWindow = false;
let windowSolidDocked = false;
const win32MpoGuard = new Win32MpoFlickerGuard();
let fullscreenGameActive = false;
let screenLocked = false;
let autoUpdaterHandle: RegisteredAutoUpdaterHandle | null = null;
const { syncUpdaterInhibitor, replayUpdaterInhibitors, releaseAllUpdaterInhibitors } =
  createUpdaterInhibitorTracker(() => autoUpdaterHandle);
let linuxInputRegion: LinuxInputRegionController | null = null;
let windowPerchController: WindowPerchController | null = null;
let workPresence: WorkPresenceController | null = null;
const noteTurnForPresence = watchTurnEnd(
  (hasReplyText) => workPresence?.onTurnEnded(hasReplyText),
  () => workPresence?.onTurnActivity(),
);
let vmcBridge: VmcBridge | null = null;
let vmcBridgeIpc: VmcBridgeIpcRegistration | null = null;
let clickThrough = false;
let silhouettePassThrough = false;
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
  syncHologramWindowTrackerHelper({
    config,
    quitting,
    currentWebcamPauseReason,
    mainWindow: () => mainWindow,
    getTracker: () => aux.activeWindowDirectionTracker,
    setTracker: (tracker) => {
      aux.activeWindowDirectionTracker = tracker;
    },
    getDaemon: () => daemon,
    getPerchController: () => windowPerchController,
    isScreenLocked: () => screenLocked,
    sendToWindow,
  });
}

function syncDesktopCursorGazeTimer(): void {
  const shouldRun =
    !quitting &&
    !screenLocked &&
    !fullscreenGameActive &&
    !config.value.handsOff &&
    !config.value.lowPowerStage &&
    !aux.stageYieldLowPower &&
    mainWindow !== null &&
    !mainWindow.isDestroyed() &&
    mainWindow.isVisible() &&
    !mainWindow.isMinimized();
  syncDesktopCursorGazeTimerHelper({
    shouldRun,
    getTimer: () => aux.desktopCursorGazeTimer,
    setTimer: (timer) => {
      aux.desktopCursorGazeTimer = timer;
    },
    mainWindow: () => mainWindow,
    getLastDir: () => aux.lastDesktopCursorDir,
    setLastDir: (dir) => {
      aux.lastDesktopCursorDir = dir;
    },
    sendToWindow,
    onResyncNeeded: syncDesktopCursorGazeTimer,
  });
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
    ...aux.latestPerchStatus,
    backend,
  };
}

function sendCompanionStateEnums(): void {
  const enums = daemon?.getCompanionState()?.toStagePresenceEnums();
  if (!enums) return;
  sendToWindow("stage:companion-state-enums", enums);
}

const stageGpuTelemetryState: StageGpuTelemetryState = {
  cached: null,
  probePromise: null,
  latestNeural: null,
};

function ensureStageGpuTelemetryProbed(): void {
  ensureStageGpuTelemetryProbedHelper({
    state: stageGpuTelemetryState,
    getDaemon: () => daemon,
    hasLiveMainWindow: () => Boolean(mainWindow && !mainWindow.isDestroyed()),
    onTelemetryReady: () => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        sendToWindow("stage:embodiment-config", readStageEmbodimentConfig());
      }
      settings.sendNeuralAnimationStatus(getStageNeuralAnimationStatus());
    },
  });
}

function readStageEmbodimentConfig(overrides?: {
  oculesicsGaze?: boolean;
  neuralFaceGesture?: boolean;
  audio2FaceEndpointUrl?: string;
  gestureEndpointUrl?: string;
  ambientRelightingEnabled?: boolean;
}): MainStageEmbodimentConfig {
  return readStageEmbodimentConfigHelper(
    {
      config,
      getDaemon: () => daemon,
      state: stageGpuTelemetryState,
      ensureProbed: ensureStageGpuTelemetryProbed,
    },
    overrides,
  );
}

function getStageNeuralAnimationStatus(): StageNeuralAnimationTelemetry {
  return buildStageNeuralAnimationStatus({
    emb: readStageEmbodimentConfig(),
    live: stageGpuTelemetryState.latestNeural,
    handsOff: config.value.handsOff,
    fullscreenGameActive,
  });
}

function sendStageMissionUpdate(pinned: PinnedMissionView | null): void {
  dispatchStageMissionUpdate(pinned, syncUpdaterInhibitor, sendToWindow);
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
    perchDodging: aux.perchTempClickThrough,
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
  return setQuietForOneHourHelper({
    active,
    config,
    getTimer: () => aux.quietOneHourTimer,
    setTimer: (t) => {
      aux.quietOneHourTimer = t;
    },
    sendPresence,
    rebuildTrayMenu,
  });
}

function syncContextTaintFromBrain(): void {
  syncContextTaintAndLineage({
    brain: daemon?.getBrain() ?? null,
    latestContextTainted: aux.latestContextTainted,
    latestLineageKey: aux.latestTaintLineageKey,
    setLatestContextTainted: (t) => { aux.latestContextTainted = t; },
    setLatestLineageKey: (k) => { aux.latestTaintLineageKey = k; },
    sendToWindow,
    sendPresence,
  });
}

async function clearContextTaint(): Promise<{ cleared: boolean }> {
  return clearContextTaintHelper({
    brain,
    daemon,
    attachedClient,
    setLatestContextTainted: (tainted) => {
      aux.latestContextTainted = tainted;
    },
    sendToWindow,
    sendPresence,
  });
}

function collectDesktopRedactionExtras(): Pick<
  ConfigRedactionSource,
  "ideBridge" | "wasmPlugins" | "station" | "publisherKeys"
> {
  return collectDesktopRedactionExtrasHelper(daemon, aux.ideBridge);
}

function sendCustomBrainTelemetry(): void {
  sendToWindow("stage:custom-brain-telemetry", buildCustomBrainTelemetry(config, daemon));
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
    aux.latestPerchStatus = offStatus;
    aux.latestPerchTelemetry = { ...DEFAULT_PERCH_TELEMETRY, backend };
    settings?.sendPerchStatus(offStatus);
    return;
  }
  if (!windowPerchController) {
    const compositorBackend = resolveCompositorPerchBackend();
    windowPerchController = new WindowPerchController({
      backend: compositorBackend,
      sourceIsPhysicalPixels: LAYOUT_IS_PHYSICAL,
      kwin: buildKwinPerchOption({
        linuxDesktopEnv,
        windowTitle: WINDOW_TITLE,
        cornerMargin: CORNER_MARGIN,
        isQuitting: () => quitting,
        onHelperInstalled: (helper) => {
          removeKwinHelper = helper;
          canResize = removeKwinHelper !== null;
        },
      }),
      wayland: {
        appId: app.getName(),
        title: WINDOW_TITLE,
        env: process.env,
      },
      inputRegion: linuxInputRegion,
      getLayout: async () => (await daemon?.getPlatformAdapter()?.windowManager.layout()) ?? null,
      getDisplays: perchDisplaysNow,
      getCursorPoint: readCursorScreenPoint,
      getStageBounds: () =>
        mainWindow && !mainWindow.isDestroyed() ? mainWindow.getBounds() : null,
      setStageBounds: (rect) => {
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.setBounds(rect, false);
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
        aux.perchTempClickThrough = on;
        syncEffectiveClickThrough();
      },
      onStatusChange: (status) => {
        aux.latestPerchStatus = status;
        settings?.sendPerchStatus(status);
        rebuildTrayMenu();
        sendPresence();
        // Paused, he is dragging her, or her bridge failed to start: she comes home and nothing
        // waits on her.
        if (perchStatusEndsPresence(status)) workPresence?.onPause();
      },
      onTelemetryChange: (telemetry) => {
        aux.latestPerchTelemetry = telemetry;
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
  return createWorkPresenceControllerHelper(perch, {
    layoutIsPhysical: LAYOUT_IS_PHYSICAL,
    perchTravelOn,
    perchGateNow,
    getLatestPerchStatus: () => aux.latestPerchStatus,
    getMainWindow: () => mainWindow,
    canResize: () => canResize,
    getLatestReachGeometry: () => aux.latestReachGeometry,
    getLatestUiOpenState: () => aux.latestUiOpenState,
    sendToWindow,
  });
}

/** A work target from the daemon (in-process or attached), parsed again here: geometry only. */
function handleWorkTarget(raw: unknown): Promise<WorkTargetReply> {
  const target = parseWorkTarget(raw);
  if (target === null || workPresence === null) return Promise.resolve({ outcome: "gated" });
  return workPresence.handle(target);
}

function getEffectiveSubtitlesStatus(): LiveSubtitlesStatus {
  return getEffectiveSubtitlesStatusHelper({
    controller: aux.liveSubtitlesController,
    linuxDesktopEnv,
    config,
    latestStatus: aux.latestSubtitlesStatus,
  });
}

function syncLiveSubtitles(): void {
  syncLiveSubtitlesHelper({
    appOrigin: APP_ORIGIN,
    config,
    linuxDesktopEnv,
    quitting,
    screenLocked,
    getController: () => aux.liveSubtitlesController,
    setController: (ctrl) => {
      aux.liveSubtitlesController = ctrl;
    },
    setLatestStatus: (status) => {
      aux.latestSubtitlesStatus = status;
    },
    setLatestTelemetry: (telemetry) => {
      aux.latestSubtitlesTelemetry = telemetry;
    },
    getBrain: () => brain,
    getEngine: () => engine,
    getDaemon: () => daemon,
    sendSettingsSubtitlesStatus: (status) => settings?.sendSubtitlesStatus(status),
    sendToWindow,
    rebuildTrayMenu,
    sendPresence,
  });
}

function getEffectiveWebcamStatus(): WebcamPresenceStatus {
  return getEffectiveWebcamStatusHelper({
    isCameraPipelineEnabled: isCameraPipelineEnabled(),
    pauseReason: currentWebcamPauseReason(),
    webcamStatus: aux.webcamStatus,
    hologramMode: config.value.hologramMode,
  });
}

function syncMainWebcamStatus(): void {
  const next = getEffectiveWebcamStatus();
  aux.webcamStatus = next;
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
    lowPowerStage: config.value.lowPowerStage || aux.stageYieldLowPower,
    stageFullFrameRate: config.value.stageFullFrameRate,
    webcamPresence: config.value.webcamPresence,
    hologramMode: config.value.hologramMode,
    hologramShader: config.value.hologramShader,
    musicReactive: config.value.musicReactive,
    magneticChatState: config.value.magneticChat ?? null,
    windowPerching: config.value.windowPerching,
    liveSubtitles: (() => {
      if (!config.value.liveSubtitles.enabled) return false;
      const st = getEffectiveSubtitlesStatus().state;
      return st !== "model-missing" && st !== "unavailable";
    })(),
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
  aux.stopWatchingIdeClients?.();
  aux.stopWatchingIdeClients =
    bridge?.onClientsChanged(() => sendToWindow("ide-bridge:clients-changed")) ?? null;
}

/** Tells the page which part of itself her window shows. */
function sendStageCrop(): void {
  if (stage) sendToWindow("stage:crop", stage.cropState());
}

/** `--import-model` runs without her daemon: the store it opens to seal the model's key with. */
let commandLineImportStore: EncryptedStore | null = null;

const stageCrashRecovery = new StageRendererRecoveryGuard();
const modelFiles = createModelFiles({
  encryptedStore: () => daemon?.getEncryptedStore() ?? commandLineImportStore,
  scheme: SCHEME,
  appOrigin: APP_ORIGIN,
  rendererDir: RENDERER_DIR,
  bundledRoot: resolveBundledRoot(app.getAppPath()),
  sendToWindow,
  appState,
  onImportedStandaloneModel: async () => {
    if (config.value.characterBundle) {
      await config.update({ characterBundle: null }).catch((error: unknown) => {
        console.warn("[model] could not clear saved character bundle after import:", error);
      });
    }
  },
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
  return computeDefaultStagePosition(size, CORNER_MARGIN);
}

const WINDOW_SIZES: Record<WindowLayout, { width: number; height: number }> = {
  compact: WINDOW_COMPACT,
  balloon: WINDOW_EXPANDED,
  log: WINDOW_LOG,
};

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
  const crop = stage?.cropState();
  if (stage && crop && (placement.width !== crop.width || placement.height !== crop.height)) {
    stage.showCrop({ width: placement.width, height: placement.height }, crop.drawn);
    sendStageCrop();
  }
}

export function snapWindowToNearestEdge(thresholdPx = 36): DockEdge | null {
  return snapStageWindowToNearestEdge(
    {
      getMainWindow: () => mainWindow,
      clearHeldCorner: () => {
        heldCorner = null;
      },
    },
    thresholdPx,
  );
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
  if (mainWindow && !mainWindow.isDestroyed()) return mainWindow;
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
  attachStageWindowAuxEvents(created, {
    isQuitting: () => quitting,
    isRecreatingWindow: () => recreatingWindow,
    isAttachedMode: () => attachedMode,
    getWindowPerchController: () => windowPerchController,
    getWorkPresence: () => workPresence,
    onMainWindowClosed: (closedWindow) => {
      if (mainWindow === closedWindow) {
        mainWindow = null;
        stage = null;
        linuxInputRegion?.dispose();
        linuxInputRegion = null;
      }
    },
    syncMainWebcamStatus,
    syncDesktopCursorGazeTimer,
    sendPresence,
    resyncMarks: () => {
      void theseTwo.resync();
    },
    onRenderProcessGone: (details) => {
      handleStageRenderProcessGone(details, {
        recoveryGuard: stageCrashRecovery,
        getMainWindow: () => mainWindow,
        setMainWindowNull: () => {
          mainWindow = null;
          stage = null;
          linuxInputRegion?.dispose();
          linuxInputRegion = null;
        },
        setRecreatingWindow: (recreating) => {
          recreatingWindow = recreating;
        },
        createWindow: (opts) => createWindow(opts),
        syncMainWebcamStatus,
        syncDesktopCursorGazeTimer,
        sendPresence,
        rebuildTrayMenu,
      });
    },
  });
  // A lock tells the page to stop drawing her only when it happens. A page loaded while the
  // screen is locked (the desktop started locked, or the window was made again) is told now:
  // it listens from its first script on.
  created.contents.on("did-finish-load", () => {
    if (screenLocked && !window.isDestroyed()) created.contents.send("stage:suspend", true);
    if (shouldYieldStage2d() && !window.isDestroyed()) {
      created.contents.send("stage:yield-2d", { yield: true });
    }
  });
  created.contents.on("did-finish-load", sendStageCrop);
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

function shouldYieldStage2d(): boolean {
  return (
    (fullscreenGameActive && config.value.yieldToGames) ||
    aux.avatarStudioStageYielded ||
    aux.stageYieldLowPower
  );
}

function showWindow(focusInput: boolean): void {
  if (lockedEncryptionError !== null) {
    settings.openSettings();
    return;
  }
  if (!mainWindow || mainWindow.isDestroyed()) {
    stageCrashRecovery.reset();
    createWindow({ showOnReady: "show" });
  }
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
  aux.liveSubtitlesController?.repositionOverlay();
  rebuildTrayMenu();
  sendPresence();
}

function rescueOffscreenWindow(): void {
  rescueOffscreenStageWindow(mainWindow, resetWindowToPrimary);
}

async function restartInSafeMode(): Promise<void> {
  await daemon?.getStartupGuard()?.requestSafeModeNextBoot("tray");
  relaunchCleanly(() => {
    quitting = true;
  });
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
  return applyDesktopHotkeys({
    config,
    voice,
    theseTwo,
    getMainWindow: () => mainWindow,
    sendToWindow,
    showWindow,
    getClickThrough: () => clickThrough,
    setClickThrough,
  });
}

function chooseLean(lean: boolean): void {
  void (async () => {
    interruptBrain();
    await brain?.whenIdle();
    await engine?.setLean(lean);
  })().catch((error: unknown) => console.error(error));
}

async function loadAndBindCharacterBundle(bundlePath: string): Promise<{ name: string }> {
  return loadAndBindCharacterBundleHelper({
    bundlePath,
    modelFiles,
    config,
    voice,
    getDaemon: () => daemon,
    rebuildTrayMenu,
  });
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
  ...buildVoiceAuxCallbacks({
    config,
    getDaemon: () => daemon,
    getAttachedClient: () => attachedClient,
    isScreenLocked: () => screenLocked,
    getMainWindow: () => mainWindow,
    getWindowPerchController: () => windowPerchController,
    getVoice: () => voice,
    syncUpdaterInhibitor,
    sendToWindow,
  }),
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
  fastVoiceTimers: () => daemon?.getFastVoiceTimers() ?? null,
  isGameModeActive: () => isGameRunning(daemon?.getGameWatch()),
  voiceCommandHandlers: {
    setHandsOff: (enabled) => {
      if (screenLocked && !enabled) return;
      return setHandsOff(enabled);
    },
  },
  holdHands,
  // He talked over her (8B-1): her brain holds its work until his words are known; attached,
  // her daemon's brain does.
  ...createVoiceHoldDeps({ brain: () => brain, attached: () => attachedClient, toldStopped }),
  ...buildVoiceExtraDeps({
    config,
    speculativeIntent,
    theseTwo,
    getControlSeparation: () => controlSeparation,
    aux,
    getDaemon: () => daemon,
    getAgenda: () => agenda,
    getAttachedClient: () => attachedClient,
    isScreenLocked: () => screenLocked,
    interruptBrain,
    rebuildTrayMenu: () => rebuildTrayMenu(),
    addTtsMs: (ms) => {
      ttsThisTurn += Math.round(ms);
      if (traceForTurn) traceForTurn.ms.tts = ttsThisTurn;
    },
  }),
});

/** Her practice's fixed lines, each said once by the desktop's voice, embedded or attached. */
const speakPracticeLine = practiceLineSpeaker((line, outsideText) =>
  voice.sayPracticeLine(line, outsideText),
);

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

const {
  desktopNotification,
  repairChanged,
  ensureCoachOverlay,
  setLiveSubtitlesEnabled,
  setLiveSubtitlesMode,
  setLiveSubtitlesDualLine,
  forceReleaseVram,
  exportSupportBundleFromTray,
  chooseBrain,
} = createDesktopUiActions({
  appOrigin: APP_ORIGIN,
  config,
  linuxDesktopEnv,
  voice,
  aux,
  getDaemon: () => daemon,
  getAttachedClient: () => attachedClient,
  getMainWindow: () => mainWindow,
  isFullscreenGameActive: () => fullscreenGameActive,
  syncLiveSubtitles,
  sendToWindow,
  appState,
  sendPresence,
  rebuildTrayMenu: () => rebuildTrayMenu(),
  interruptBrain,
  showWindow,
  notifyOnly,
  showNotice,
  repairsChanged: () => workbench.repairsChanged(),
  exportSupportBundle: () => settings.exportSupportBundle(),
});

const { runSelfCheck, showSelfCheck, showActions, showLearned } = createDesktopReportsController({
  config,
  voice,
  getDaemon: () => daemon,
  getBrainAsleepFor: () => brainAsleepFor,
  describeBraveUse: () => settings.describeBraveUse(),
});

// C1: his saved stories, from the daemon when it runs in this process. Built once, for her
// window's calls and the settings page's; attached, their calls go to the daemon (R34).
const getStories = (): Stories | null => daemon?.getStories() ?? null;
const storiesInApp: StoriesAccess = { get: getStories, calls: createStoriesCalls(getStories) };

const settings = createSettingsController({
  ...buildSettingsControllerDeps({
    appOrigin: APP_ORIGIN,
    config,
    hearing,
    voice,
    storiesInApp,
    linuxDesktopEnv,
    getDaemon: () => daemon,
    getAttachedClient: () => attachedClient,
    isAttachedMode: () => attachedMode,
    getAttachedPresence: () => attachedPresence,
    getSettingsController: () => settings,
    getCachedPortalNotice: () => aux.cachedPortalNotice,
    getRecentErrors,
    getCrashpadSummaries: () => aux.updaterCrashDiag?.listCrashpadSummaries() ?? Promise.resolve([]),
    getSafeModeRollbackNotice: () => aux.updaterCrashDiag?.getSafeModeRollbackNotice() ?? null,
    getLockedEncryptionError: () => lockedEncryptionError,
    setLockedEncryptionError: (err) => { lockedEncryptionError = err; },
    getRecoveryKeyringCtx: () => aux.recoveryKeyringCtx,
    setRecoveryKeyringCtx: (ctx) => { aux.recoveryKeyringCtx = ctx; },
    getPassphraseForRelaunch: () => aux.passphraseForRelaunch,
    setPassphraseForRelaunch: (value) => { aux.passphraseForRelaunch = value; },
    setQuitting: (q) => { quitting = q; },
    isFullscreenGameActive: () => fullscreenGameActive,
    isStageYieldLowPower: () => aux.stageYieldLowPower,
    setAvatarStudioStageYielded: (yielded) => { aux.avatarStudioStageYielded = yielded; },
    getLatestMicHotplugState: () => aux.latestMicHotplugState,
    chooseBrain,
    chooseLean,
    chooseLanguage,
    setHandsOff,
    forgetConversations,
    showLearned,
    showActions,
    showSelfCheck,
    runSelfCheck,
    applyHotkeys,
    applyStageOptions,
    readStageEmbodimentConfig,
    getStageNeuralAnimationStatus,
    showWindow,
    importModel,
    getEffectiveWebcamStatus,
    getEffectivePerchStatus,
    getEffectiveSubtitlesStatus,
    syncLiveSubtitles,
    loadAndBindCharacterBundle,
    loadModelBundle,
    interruptBrain,
    gameOnCard,
    sendCustomBrainTelemetry,
    collectDesktopRedactionExtras,
    readRepairListRpc,
    syncDesktopCursorGazeTimer,
    appState,
    sendPresence,
    sendToWindow,
    rebuildTrayMenu: () => rebuildTrayMenu(),
  }),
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
  latestTtfaMs: () => hearing.latest()?.heardAfterMs ?? null,
});

const workbench = createWorkbenchController({
  ...buildWorkbenchControllerDeps({
    appOrigin: APP_ORIGIN,
    config,
    getDaemon: () => daemon,
    getAttachedClient: () => attachedClient,
    getLockedEncryptionError: () => lockedEncryptionError,
    readRepairListRpc,
  }),
  relaunchApp: () =>
    relaunchCleanly(() => {
      quitting = true;
    }),
});

const { rebuildTrayMenu, createTray } = createDesktopTrayController({
  config,
  windowTitle: WINDOW_TITLE,
  voice,
  settings,
  workbench,
  getMainWindow: () => mainWindow,
  getDaemon: () => daemon,
  newConversation: async () => {
    await attachedClient?.newConversation();
  },
  getLiveSubtitlesController: () => aux.liveSubtitlesController,
  getClickThrough: () => clickThrough,
  showWindow,
  sendToWindow,
  chooseBrain,
  chooseLanguage,
  setHandsOff,
  showSelfCheck,
  showActions,
  showLearned,
  forgetConversations,
  toldStopped,
  importModel,
  removeModel,
  setClickThrough,
  setWindowPerching,
  setLiveSubtitlesEnabled,
  setLiveSubtitlesMode,
  setLiveSubtitlesDualLine,
  resetWindowToPrimary,
  forceReleaseVram,
  restartInSafeMode,
  exportSupportBundle: exportSupportBundleFromTray,
});

function sendPresence(): void {
  emitStagePresenceBundle({
    config,
    daemon,
    mainWindow,
    attachedMode,
    attachedPresence,
    brainAsleep,
    ...(brainAsleep && brainAsleepFor !== null ? { asleepFor: brainAsleepFor } : {}),
    webcamPausedReason: currentWebcamPauseReason(),
    perchStatus: getEffectivePerchStatus(),
    liveSubtitlesController: aux.liveSubtitlesController,
    latestContextTainted: aux.latestContextTainted,
    setLatestContextTainted: (tainted) => { aux.latestContextTainted = tainted; },
    latestPerchTelemetry: aux.latestPerchTelemetry,
    latestSubtitlesTelemetry: aux.latestSubtitlesTelemetry,
    latestPluginSandboxTelemetry: aux.latestPluginSandboxTelemetry,
    sendToWindow,
    sendCustomBrainTelemetry,
  });
}

function refreshPluginSandboxTelemetry(): void {
  refreshPluginSandboxTelemetryHelper({
    daemon,
    attachedClient,
    setLatest: (summary) => { aux.latestPluginSandboxTelemetry = summary; },
    sendToWindow,
  });
}

function syncHandsOffConsumers(off: boolean): void {
  settings.notifyHandsOff(off);
  void aux.coachOverlayWindow?.setHandsOff(off).catch(() => undefined);
  if (off) {
    sendToWindow("stage:shared-attention-gaze", null);
  }
  if (vmcBridge && (off || vmcBridge.getStatus().handsOff !== off)) {
    void vmcBridge.setHandsOff(off).catch(() => undefined);
  }
}

async function refreshAttachedSnapshots(): Promise<void> {
  return refreshAttachedSnapshotsHelper({
    attachedClient,
    config,
    setAttachedPresence: (presence) => { attachedPresence = presence; },
    getAttachedPresence: () => attachedPresence,
    setLatestSandbox: (summary) => { aux.latestPluginSandboxTelemetry = summary; },
    syncHandsOffConsumers,
    sendPresence,
    rebuildTrayMenu,
  });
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
  emitCoachUnifiedTargetGazeHelper({
    payload,
    config,
    screenLocked,
    fullscreenGameActive,
    windowPerchController,
    mainWindow,
    daemon,
    sendToWindow,
  });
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
  if (status.stage === "downloading" && !status.paused && !status.error) {
    brainDownloading = {
      label: status.label,
      progress: status.total > 0 ? status.received / status.total : null,
    };
    sendToWindow("app:state", appState(false));
  } else if (prevDownloading) {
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

async function importFromCommandLine(): Promise<boolean> {
  return runImportFromCommandLine({
    setCommandLineImportStore: (store) => {
      commandLineImportStore = store;
    },
    packIntoBundle,
    onImportedStandaloneModel: async (store) => {
      config.useSealedStorage(new SealedConfigFile(store));
      await config.load();
      if (!config.locked && config.value.characterBundle) {
        await config.update({ characterBundle: null });
        await config.whenSaved();
      }
    },
  });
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
  void aux.coachOverlayWindow?.setHandsOff(off);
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
  if (!off) {
    await daemon?.getMissionBoard()?.resumeHandsOffPaused().catch(() => undefined);
    return;
  }
  interruptBrain();
  await daemon?.getGuidedCoach()?.stop().catch(() => undefined);
  await daemon?.getResearch()?.stopAll();
  await daemon?.getMissions()?.stopAll();
  await daemon
    ?.getMissionBoard()
    ?.pauseAll('Paused because "Hands off the controls" was enabled.', { byHandsOff: true })
    .catch(() => undefined);
  if (killWf) await killWf;
  await daemon?.getWorkspaceManager()?.cleanupAllWorktrees("handsOff").catch(() => undefined);
  await daemon?.pauseActiveQueueJobs("hands-off enabled");
}

async function askAboutStep(
  card: { mission: string; step: number; steps: number; title: string; where: string; command: string; reason: string },
  sensitive: boolean,
  signal: AbortSignal,
): Promise<boolean | null> {
  return askAboutMissionStepHelper({ card, sensitive, signal, mainWindow });
}

async function forgetConversations(): Promise<void> {
  return confirmAndForgetConversations({
    attachedMode,
    attachedClient,
    daemon,
    sendToWindow,
  });
}

async function shutDown(): Promise<void> {
  vmcBridgeIpc?.dispose();
  vmcBridgeIpc = null;
  if (vmcBridge) {
    const activeVmcBridge = vmcBridge;
    vmcBridge = null;
    await activeVmcBridge.close().catch(() => undefined);
  }
  await disposeDesktopAuxShutdown({
    desktopSelfRepairStopMs: DESKTOP_SELF_REPAIR_STOP_MS,
    aux,
    releaseAllUpdaterInhibitors,
    takeAutoUpdaterHandle: () => { const h = autoUpdaterHandle; autoUpdaterHandle = null; return h; },
    takeLinuxInputRegion: () => { const r = linuxInputRegion; linuxInputRegion = null; return r; },
    takeWorkPresence: () => { const w = workPresence; workPresence = null; return w; },
    takeWindowPerchController: () => { const p = windowPerchController; windowPerchController = null; return p; },
    takeRemoveKwinHelper: () => { const f = removeKwinHelper; removeKwinHelper = null; return f; },
    watchIdeClients,
    beginVoiceShutdown: () => voice.beginShutdown(),
  });
  noticeWatch?.dispose();
  agendaWatch?.stop();
  await gameWatch?.stop();
  unsubscribeAttachedEvents?.();
  unsubscribeAttachedEvents = null;
  unsubscribeAttachedLink?.();
  unsubscribeAttachedLink = null;
  await config.whenSaved().catch(() => undefined);
  config.setRemoteBacking(null);
  brain = null; engine = null; noticeWatch = null; gameWatch = null; agenda = null; agendaWatch = null; initiative = null;
  const runtime = desktopRuntime;
  desktopRuntime = null; daemon = null; attachedClient = null; attachedMode = false; attachedPresence = null;
  await runtime?.dispose();
  await config.whenSaved().catch(() => undefined);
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
  const startupWindowCoordinator = createStartupWindowCoordinator({
    hasLiveMainWindow: () => mainWindow !== null && !mainWindow.isDestroyed(),
    isLockedEncryption: () => lockedEncryptionError !== null,
    isQuitting: () => quitting,
    showWindow,
  });
  registerAppLifecycleGuards({
    isLockedEncryption: () => lockedEncryptionError !== null,
    isQuitting: () => quitting,
    setQuitting: (next) => { quitting = next; },
    showWindow,
    showLockedWindow: () => settings.openSettings(),
    onSecondInstance: () => startupWindowCoordinator.onSecondInstance(),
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

  const unifiedKeyring = initDesktopKeyringAndBrowserDeck({
    aux,
    getMainWindow: () => mainWindow,
    isQuitting: () => quitting,
    sendToWindow,
  });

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
        ...buildEmbeddedDaemonAuxUiBridge({
          config,
          voice,
          settings,
          theseTwo,
          aux,
          getMainWindow: () => mainWindow,
          getBrainDownloading: () => brainDownloading,
          setBrainDownloading: (dl) => { brainDownloading = dl; },
          isScreenLocked: () => screenLocked,
          getTtsMsThisTurn: () => ttsThisTurn,
          sendToWindow,
          appState,
          rebuildTrayMenu: () => rebuildTrayMenu(),
          showNotice,
          syncDesktopCursorGazeTimer,
          sendStageMissionUpdate,
          askAboutStep,
          recordRecentError,
          interruptBrain,
          runSelfCheck,
          handleWorkTarget,
          readStageEmbodimentConfig,
        }),
        onPresenceChanged: () => {
          syncHandsOffConsumers(config.value.handsOff === true);
          queueMicrotask(() => {
            syncMainWebcamStatus();
            sendPresence();
          });
          rebuildTrayMenu();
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
            event.type === "permission" ||
            event.type === "approval-budget-paused" ||
            (event.type === "status" && event.state === "idle") ||
            event.type === "error"
          ) {
            syncContextTaintFromBrain();
            sendCompanionStateEnums();
          }
        },
        onEngineStatus,
        onFullscreenGameStarted: (game) => {
          fullscreenGameActive = true;
          syncUpdaterInhibitor("game-mode", true, game);
          settings.setGameModeYield(true);
          void aux.coachOverlayWindow?.setGameActive(true);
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
          void aux.coachOverlayWindow?.setGameActive(false);
          syncMainWebcamStatus();
          syncDesktopCursorGazeTimer();
          sendPresence();
          const mpoTransition = win32MpoGuard.onFullscreenGameEnded();
          if (mpoTransition.changed) {
            applyStageOptions({ preserveFocus: mpoTransition.preserveFocus });
          }
          if (!aux.avatarStudioStageYielded && !aux.stageYieldLowPower) {
            sendToWindow("stage:yield-2d", { yield: false });
          }
          void voice.resumeAfterGame().catch(() => undefined);
        },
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
        setTraceForTurn: (t) => {
          traceForTurn = t;
          if (t) hearing.attachTrace(t);
        },
        onCoachStep: (payload) => {
          if (payload && payload.active) {
            void ensureCoachOverlay().showStep(payload).catch(() => undefined);
          } else {
            void aux.coachOverlayWindow?.showStep(null).catch(() => undefined);
          }
          emitCoachUnifiedTargetGaze(payload);
          speakPracticeLine(payload);
          // The step, and a practice's line, question and buttons, whether she speaks or not.
          sendToWindow("coach:step", mainCoachCardState(payload));
        },
      },
    });

  try {
    desktopRuntime = await attachOrStartDaemon({
      dataDir: dataDir(),
      createEmbeddedDaemon,
      // Advertised here, not in the shared defaults: only this app can place her window.
      capabilities: [WORK_PRESENCE_CAPABILITY],
      reverseHandlers: buildDaemonReverseHandlers({
        getBrowserDeck: () => aux.browserDeck,
        theseTwo,
        askAboutStep,
        handleWorkTarget,
      }),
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
      } else if (ev.event === "coach:step") {
        const payload = ev.params as CoachOverlayPayload | null;
        if (payload && payload.active) {
          void ensureCoachOverlay().showStep(payload).catch(() => undefined);
        } else {
          void aux.coachOverlayWindow?.showStep(null).catch(() => undefined);
        }
        emitCoachUnifiedTargetGaze(payload);
        // The practice her daemon runs, if any: his practice words go to it while it shows.
        voice.notePracticePayload(payload?.active ? (payload.practice ?? null) : null);
        speakPracticeLine(payload);
        sendToWindow("coach:step", mainCoachCardState(payload));
      } else {
        handleAttachedAuxEvent(ev, {
          config,
          isScreenLocked: () => screenLocked,
          getLatestContextTainted: () => aux.latestContextTainted,
          setLatestContextTainted: (tainted) => { aux.latestContextTainted = tainted; },
          sendToWindow,
          sendPresence,
          settings,
          readStageEmbodimentConfig,
          getLiveSubtitlesController: () => aux.liveSubtitlesController,
          voice,
          repairChanged,
          refreshAttachedSnapshots,
        });
      }
    });
    const attachedSession = await finalizeAttachedModeSession({
      attachedClient,
      health: desktopRuntime.health,
      config,
      theseTwo,
      getAttachedClient: () => attachedClient,
      getAttachedPresence: () => attachedPresence,
      refreshAttachedSnapshots,
    });
    const stopAttachedEvents = unsubscribeAttachedEvents;
    unsubscribeAttachedEvents = () => {
      stopAttachedEvents();
      attachedSession.stopFollowingMarks();
    };
    promptRecoveryKey = attachedSession.promptRecoveryKey;
    safeModeBoot = attachedSession.safeModeBoot;
  } else {
    attachedMode = false;
    attachedClient = null;
    daemon = desktopRuntime.daemon;
    unsubscribeGrantChanges?.();
    unsubscribeGrantChanges = wireEmbeddedDaemonRuntimeCallbacks({
      daemon,
      config,
      settings,
      voice,
      isScreenLocked: () => screenLocked,
      isFullscreenGameActive: () => fullscreenGameActive,
      isAvatarStudioStageYielded: () => aux.avatarStudioStageYielded,
      setStageYieldLowPower: (on) => { aux.stageYieldLowPower = on; },
      sendToWindow,
      appState,
      syncDesktopCursorGazeTimer,
      refreshPluginSandboxTelemetry,
    });
    recoveryKeyPending = daemon.getEncryptedStore()?.isRecoveryKeyPending() === true;
    promptRecoveryKey = shouldPromptRecoveryKey(daemon.hasSavedUserData(), { recoveryKeyPending });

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
    dispatchContinuityHandoffOnLock({
      config,
      attachedMode,
      attachedClient,
      daemon,
      hasOsBus: osBus !== null,
      reason,
    });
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
    dispatchContinuityWakeOnUnlock({ config, attachedMode, attachedClient, daemon });
  };
  // Each event ends the start reading's re-checks (below): from then on the events say it.
  let lockAtStart: ScreenLockAtStart | null = null;
  const pmContinuity = createPowerMonitorContinuityDispatchers({
    getDaemon: () => daemon,
    getAttachedClient: () => attachedClient,
    isAttachedMode: () => attachedMode,
    onPowerSleepOrLock,
    onPowerWakeOrUnlock,
    isScreenStillLocked: () => {
      try {
        if (powerMonitor.getSystemIdleState(60) === "locked") return true;
      } catch {
        // Platform or test harness may not expose idle state.
      }
      return daemon?.getOsEventBus()?.isPolledScreenLocked() === true;
    },
  });
  powerMonitor.on("suspend", () => { lockAtStart?.stop(); pmContinuity.onSuspend(); });
  powerMonitor.on("lock-screen", () => { lockAtStart?.stop(); pmContinuity.onLockScreen(); });
  powerMonitor.on("resume", () => { lockAtStart?.stop(); pmContinuity.onResume(); });
  powerMonitor.on("unlock-screen", () => { lockAtStart?.stop(); pmContinuity.onUnlockScreen(); });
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

  probeLinuxXdgPortalIfNeeded(linuxDesktopEnv, daemon, aux);

  await voice.createVoice();
  // After the voice exists, in either mode: the daemon keeps the journal, his settings and reports.
  const repairLink = attachedClient
    ? attachedLink(attachedClient)
    : daemon
      ? embeddedLink(daemon)
      : null;
  if (repairLink !== null && aux.desktopSelfRepair === null && !quitting) {
    aux.desktopSelfRepair = createDesktopSelfRepair({
      voice,
      link: repairLink,
      // Its own report, when the daemon cannot take it: a notification, never a chat caution.
      showNotice: notifyOnly,
      mainWindow: () => mainWindow,
    });
  }
  await loadModelBundle();
  await reopenSavedCharacterBundle(config, modelFiles);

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
  aux.updaterCrashDiag = createUpdaterAndCrashDiagnostics({
    encryptedStore: daemon?.getEncryptedStore() ?? null,
    appVersion: app.getVersion(),
    execPath: process.execPath,
    crashDumpsDir: localCrashReporter.crashDumpsDir,
    onSafeModeRollbackNotice: (notice) => {
      safeModeBoot = { safeMode: true, consecutiveCrashes: notice.consecutiveRapidCrashes, reason: notice.reason };
    },
  });

  replayUpdaterInhibitors();
  aux.autoUpdaterBootHealthyTimer = setTimeout(() => {
    autoUpdaterHandle?.markBootHealthy();
    void aux.updaterCrashDiag?.signedUpdater?.markBootHealthy().catch(() => undefined);
    aux.autoUpdaterBootHealthyTimer = null;
  }, 15_000);
  aux.autoUpdaterBootHealthyTimer.unref();

  registerDesktopIpc({
    config,
    fromMainWindow,
    appState,
    sendPresence,
    ...buildDesktopIpcCoreAccessors({
      getDaemon: () => daemon,
      getAttachedClient: () => attachedClient,
      getAttachedPresence: () => attachedPresence,
      resetTyped: () => { typedTaken = 0; },
      noteTyped: () => { typedTaken += 1; },
    }),
    voice,
    interruptBrain,
    resizeWindow,
    setClickThrough,
    setSilhouettePassThrough,
    setQuietForOneHour,
    clearContextTaint,
    setHandsOff,
    sendToWindow,
    isLocked: () => screenLocked || lockedEncryptionError !== null,
    ...buildDesktopIpcExtraHandlers({
      config,
      getDaemon: () => daemon,
      getAttachedClient: () => attachedClient,
      isAttachedMode: () => attachedMode,
      getLockedEncryptionError: () => lockedEncryptionError,
      isFullscreenGameActive: () => fullscreenGameActive,
      isCameraPipelineEnabled,
      currentWebcamPauseReason,
      syncMainWebcamStatus,
      setWebcamStatus: (status) => { aux.webcamStatus = status; },
      setLatestNeuralTelemetry: (telemetry) => { stageGpuTelemetryState.latestNeural = telemetry; },
      getStageNeuralAnimationStatus,
      setLatestContextTainted: (tainted) => { aux.latestContextTainted = tainted; },
      setLatestMicHotplugState: (state) => { aux.latestMicHotplugState = state; },
      setLatestReachGeometry: (geometry) => { aux.latestReachGeometry = geometry; },
      setLatestUiOpenState: (state) => { aux.latestUiOpenState = state; },
      getWorkPresence: () => workPresence,
      syncLiveSubtitles,
      setLiveSubtitlesEnabled,
      grantKillSwitchRevokeNow: (reason) => grantKillSwitch.revokeNow(reason),
      settings,
      appState,
      sendToWindow,
      sendPresence,
    }),
    openSettings: () => settings.openSettings(),
    triggerReflexHudEstop: (reason) => settings.triggerReflexEstop(reason),
    importModel,
    importModelFile,
    aiReportContext: () =>
      buildAiReportContextHelper({
        config,
        daemon,
        stationUsername: settings.stationUsername(),
        redactionExtras: collectDesktopRedactionExtras(),
      }),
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
  registerAgendaIpc({
    config,
    agenda: () => daemon?.getAgenda() ?? null,
    fromSettingsWindow: settings.fromSettingsWindow,
    settingsView: settings.settingsView,
  });
  registerMemoryV7Ipc({
    config,
    fromSettingsWindow: settings.fromSettingsWindow,
    assertDataUnlocked: (label) => {
      if (lockedEncryptionError || daemon?.isLocked())
        throw new Error(lockedEncryptionError?.message || `Encrypted storage is locked; unlock before ${label}.`);
    },
    isLocked: () => Boolean(lockedEncryptionError || daemon?.isLocked()),
    getEncryptedStore: () => daemon?.getEncryptedStore() ?? null,
    getMemoryV7Controller: () => daemon?.getMemoryV7() ?? null,
    getAttachedClient: () => attachedClient,
    getDataDir: () => dataDir(),
  });
  registerProactivityV7Ipc({
    fromSettingsWindow: settings.fromSettingsWindow,
    assertDataUnlocked: (label) => {
      if (lockedEncryptionError || daemon?.isLocked())
        throw new Error(lockedEncryptionError?.message || `Encrypted storage is locked; unlock before ${label}.`);
    },
    isLocked: () => Boolean(lockedEncryptionError || daemon?.isLocked()),
    getProactivityV7Controller: () => daemon?.getProactivityV7() ?? null,
    getAttachedClient: () => attachedClient,
  });
  const auxIpc = await registerSupplementalIpcAndKwin({
    config,
    settings,
    theseTwo,
    detailJumps,
    storiesInApp,
    linuxDesktopEnv,
    windowTitle: WINDOW_TITLE,
    cornerMargin: CORNER_MARGIN,
    crashDumpsDir: localCrashReporter.crashDumpsDir,
    aux,
    getDaemon: () => daemon,
    getAttachedClient: () => attachedClient,
    getAttachedPresence: () => attachedPresence,
    getLockedEncryptionError: () => lockedEncryptionError,
    fromStageSender: (event) => event.sender === stageContents(),
    fromMainWindow,
    sendToWindow,
    showWindow,
    watchIdeClients,
  });
  vmcBridge = auxIpc.vmcBridge;
  vmcBridgeIpc = auxIpc.vmcBridgeIpc;
  removeKwinHelper = auxIpc.removeKwinHelper;
  if (auxIpc.kwinCanResize !== undefined) canResize = auxIpc.kwinCanResize;

  settings.noteStartAtLogin(await startsAtLogin());
  const smokeFirstWindow = !app.isPackaged && process.env["ASTRA_NAVI_SMOKE_FIRST_WINDOW"] === "1";
  startupWindowCoordinator.markStartupWindowReady(({ forceShow }) => {
    createWindow(smokeFirstWindow && !forceShow ? { showOnReady: "hidden" } : undefined);
  });
  await finalizeWindowStartupAndDebugAids({
    config,
    daemon,
    settings,
    workbench,
    voice,
    aux,
    smokeFirstWindow,
    safeMode: safeModeBoot.safeMode,
    promptRecoveryKey,
    brainDownloading: brainDownloading !== null,
    getMainWindow: () => mainWindow,
    stageContents,
    getStage: () => stage,
    getWindowPerchController: () => windowPerchController,
    rescueOffscreenWindow,
    applyHotkeys,
    createTray,
    syncLiveSubtitles,
    rebuildTrayMenu,
    sendPresence,
    sendCompanionStateEnums,
    sendToWindow,
  });
}

void main().catch((error: unknown) => {
  console.error(error);
  app.exit(1);
});

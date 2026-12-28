import { join } from "node:path";
import { app, Notification, protocol, screen, session, type BaseWindow } from "electron";
import type { ConfigStore } from "../../core/config.ts";
import type { KeyringSecretBackend } from "../../core/encryptedStore.ts";
import type { IdeBridgeServer } from "../../core/ideBridge.ts";
import { compiledCodeFolder } from "../../core/programStart.ts";
import type { LocalSecretBackendProbe } from "../../core/secrets.ts";
import { userCacheDir } from "../../core/transientDirs.ts";
import type { AttachedDaemonClient } from "../../daemon/attachedClient.ts";
import type { AstraDaemon } from "../../daemon/runtime.ts";
import {
  WINDOW_COMPACT,
  WINDOW_EXPANDED,
  type LiveSubtitlesMode,
  type LiveSubtitlesStatus,
  type LiveSubtitlesTelemetry,
  type PerchStatus,
  type PerchTelemetry,
  type WebcamPresenceStatus,
} from "../../shared/ipc.ts";
import {
  DEFAULT_LIVE_SUBTITLES_STATUS,
  DEFAULT_LIVE_SUBTITLES_TELEMETRY,
} from "../../shared/liveSubtitles.ts";
import type { MicHotplugState } from "../../shared/nativeVoiceIpc.ts";
import {
  isBoundsOnAnyDisplay,
  snapBoundsToMonitorEdge,
  type DisplayWorkArea,
  type DockEdge,
} from "../../shared/spatialStage.ts";
import {
  createDefaultPluginSandboxPlatformSummary,
  type PluginSandboxPlatformSummary,
} from "../../shared/wasmPluginSandbox.ts";
import {
  DEFAULT_PERCH_STATUS,
  DEFAULT_PERCH_TELEMETRY,
  resolvePerchPauseReason,
  type PerchDisplay,
  type PerchPauseReason,
} from "../../shared/windowPerching.ts";
import type {
  StageReachGeometry,
  StageUiOpenState,
} from "../../shared/workPresence.ts";
import type { ActiveWindowDirectionTracker } from "../activeWindowGaze.ts";
import type { BrowserDeck } from "../browser.ts";
import { GuidedCoachOverlayWindow } from "../guidedCoachOverlay.ts";
import { installKwinHelper, type LinuxDesktopEnvironment } from "../kwin.ts";
import type { LiveSubtitlesController } from "../liveSubtitles.ts";
import type { McpElicitationDesktopBroker } from "../mcpElicitationIpc.ts";
import { attachedRepairNotice } from "../missionControlIpc.ts";
import { createNotificationGuard, type NotificationGuard } from "../notificationGuard.ts";
import type { DesktopSelfRepair } from "../selfRepairDesktop.ts";
import type {
  RegisteredAutoUpdaterHandle,
  UpdateInhibitorKind,
  UpdateInhibitorLease,
} from "../signedUpdater.ts";
import type { StageWindow } from "../stageWindow.ts";
import type { VoiceController } from "../voiceControl.ts";
import {
  convertPhysicalWindowRectToDip,
  type PerchGateState,
  type WindowPerchController,
} from "../windowPerching.ts";
import { WorkPresenceController } from "../workPresence.ts";
import type { UpdaterAndCrashDiagnosticsHandle } from "./crashAndRollback.ts";
import { DEFAULT_WEBCAM_OFF_DETAIL } from "./stageRuntimeHelpers.ts";

export interface MainAuxState {
  cachedPortalNotice: string | null;
  desktopSelfRepair: DesktopSelfRepair | null;
  browserDeck: BrowserDeck | null;
  ideBridge: IdeBridgeServer | null;
  ideBridgeOwnedByMain: boolean;
  stopWatchingIdeClients: (() => void) | null;
  latestMicHotplugState: MicHotplugState | null;
  desktopCursorGazeTimer: NodeJS.Timeout | null;
  lastDesktopCursorDir: { dx: number; dy: number };
  webcamStatus: WebcamPresenceStatus;
  activeWindowDirectionTracker: ActiveWindowDirectionTracker | null;
  updaterCrashDiag: UpdaterAndCrashDiagnosticsHandle | null;
  mcpElicitationBroker: McpElicitationDesktopBroker | null;
  autoUpdaterBootHealthyTimer: NodeJS.Timeout | null;
  latestReachGeometry: StageReachGeometry | null;
  latestUiOpenState: StageUiOpenState;
  perchTempClickThrough: boolean;
  latestPerchStatus: PerchStatus;
  latestPerchTelemetry: PerchTelemetry;
  liveSubtitlesController: LiveSubtitlesController | null;
  coachOverlayWindow: GuidedCoachOverlayWindow | null;
  latestSubtitlesStatus: LiveSubtitlesStatus;
  latestSubtitlesTelemetry: LiveSubtitlesTelemetry;
  latestPluginSandboxTelemetry: PluginSandboxPlatformSummary;
  stageYieldLowPower: boolean;
  avatarStudioStageYielded: boolean;
  quietOneHourTimer: NodeJS.Timeout | null;
  latestContextTainted: boolean;
  latestTaintLineageKey: string;
  passphraseForRelaunch: string | null;
  recoveryKeyringCtx: {
    keyring?: KeyringSecretBackend;
    secretBackend: LocalSecretBackendProbe;
  } | null;
}

export function createMainAuxState(): MainAuxState {
  return {
    cachedPortalNotice: null,
    desktopSelfRepair: null,
    browserDeck: null,
    ideBridge: null,
    ideBridgeOwnedByMain: false,
    stopWatchingIdeClients: null,
    latestMicHotplugState: null,
    desktopCursorGazeTimer: null,
    lastDesktopCursorDir: { dx: 0, dy: 0 },
    webcamStatus: {
      enabled: false,
      state: "off",
      detail: DEFAULT_WEBCAM_OFF_DETAIL,
      present: false,
      pauseReason: null,
    },
    activeWindowDirectionTracker: null,
    updaterCrashDiag: null,
    mcpElicitationBroker: null,
    autoUpdaterBootHealthyTimer: null,
    latestReachGeometry: null,
    latestUiOpenState: { askOpen: false, logOpen: false, balloonOpen: false },
    perchTempClickThrough: false,
    latestPerchStatus: { ...DEFAULT_PERCH_STATUS },
    latestPerchTelemetry: { ...DEFAULT_PERCH_TELEMETRY },
    liveSubtitlesController: null,
    coachOverlayWindow: null,
    latestSubtitlesStatus: { ...DEFAULT_LIVE_SUBTITLES_STATUS },
    latestSubtitlesTelemetry: { ...DEFAULT_LIVE_SUBTITLES_TELEMETRY },
    latestPluginSandboxTelemetry: createDefaultPluginSandboxPlatformSummary(),
    stageYieldLowPower: false,
    avatarStudioStageYielded: false,
    quietOneHourTimer: null,
    latestContextTainted: false,
    latestTaintLineageKey: "",
    passphraseForRelaunch: null,
    recoveryKeyringCtx: null,
  };
}

export function registerAppProtocolSchemes(scheme: string, legacyScheme: string): void {
  // Chromium may keep the compiled code of her pages where that of her program is kept, and only
  // then: never in a packaged app. It changes nothing about what a page's CSP allows.
  const codeCache = compiledCodeFolder() !== null;
  protocol.registerSchemesAsPrivileged([
    {
      scheme,
      privileges: {
        standard: true,
        secure: true,
        supportFetchAPI: true,
        corsEnabled: true,
        stream: true,
        codeCache,
      },
    },
    {
      scheme: legacyScheme,
      privileges: {
        standard: true,
        secure: true,
        supportFetchAPI: true,
        corsEnabled: true,
        stream: true,
        codeCache,
      },
    },
  ]);
}

/** Before the first page is opened: the folder for the code `registerAppProtocolSchemes` allows. */
export function keepCompiledPages(): void {
  const folder = compiledCodeFolder();
  if (folder !== null) session.defaultSession.setCodeCachePath(join(folder, "pages"));
}

export function createRecentErrorRecorder(maxEntries = 30): {
  recordRecentError: (source: string, error: unknown) => void;
  getRecentErrors: () => string[];
} {
  const recentErrors: string[] = [];
  const recordRecentError = (source: string, error: unknown): void => {
    const message = error instanceof Error ? error.message : String(error);
    const entry = `[${new Date().toISOString()}] [${source}] ${message.split("\n")[0] ?? message}`;
    recentErrors.push(entry.slice(0, 400));
    if (recentErrors.length > maxEntries) {
      recentErrors.splice(0, recentErrors.length - maxEntries);
    }
  };
  return {
    recordRecentError,
    getRecentErrors: () => [...recentErrors],
  };
}

export function createUpdaterInhibitorTracker(
  getAutoUpdaterHandle: () => RegisteredAutoUpdaterHandle | null,
): {
  syncUpdaterInhibitor: (kind: UpdateInhibitorKind, active: boolean, detail?: string) => void;
  replayUpdaterInhibitors: () => void;
  releaseAllUpdaterInhibitors: () => void;
} {
  const updaterInhibitors = new Map<UpdateInhibitorKind, UpdateInhibitorLease>();
  const desiredUpdaterInhibitors = new Map<UpdateInhibitorKind, string | undefined>();

  function syncUpdaterInhibitor(kind: UpdateInhibitorKind, active: boolean, detail?: string): void {
    const existing = updaterInhibitors.get(kind);
    const handle = getAutoUpdaterHandle();
    if (active) {
      desiredUpdaterInhibitors.set(kind, detail);
      if (!existing && handle) {
        updaterInhibitors.set(kind, handle.acquireInhibitor(kind, detail));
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
    const handle = getAutoUpdaterHandle();
    if (!handle) return;
    for (const [kind, detail] of desiredUpdaterInhibitors.entries()) {
      updaterInhibitors.set(kind, handle.acquireInhibitor(kind, detail));
    }
  }

  function releaseAllUpdaterInhibitors(): void {
    for (const lease of updaterInhibitors.values()) {
      lease.release();
    }
    updaterInhibitors.clear();
  }

  return {
    syncUpdaterInhibitor,
    replayUpdaterInhibitors,
    releaseAllUpdaterInhibitors,
  };
}

export function perchDisplaysNow(): PerchDisplay[] {
  const primaryId = screen.getPrimaryDisplay().id;
  return screen.getAllDisplays().map((d) => ({
    id: String(d.id),
    workArea: { ...d.workArea },
    bounds: { ...d.bounds },
    scaleFactor: Number.isFinite(d.scaleFactor) && d.scaleFactor > 0 ? d.scaleFactor : 1,
    primary: d.id === primaryId,
  }));
}

export function connectedDisplays(): DisplayWorkArea[] {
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

export function computeDefaultStagePosition(
  size: { width: number; height: number },
  cornerMargin: { right: number; bottom: number },
): { x: number; y: number } {
  const area = screen.getPrimaryDisplay().workArea;
  return {
    x: area.x + area.width - size.width - cornerMargin.right,
    y: area.y + area.height - size.height - cornerMargin.bottom,
  };
}

export function readCursorScreenPoint(): { x: number; y: number } | null {
  try {
    return screen.getCursorScreenPoint();
  } catch {
    return null;
  }
}

export function buildKwinPerchOption(ctx: {
  linuxDesktopEnv: LinuxDesktopEnvironment | null;
  windowTitle: string;
  cornerMargin: { right: number; bottom: number };
  isQuitting: () => boolean;
  onHelperInstalled: (removeHelper: (() => Promise<void>) | null) => void;
}) {
  if (!ctx.linuxDesktopEnv?.isKdeWayland) return undefined;
  return {
    appId: app.getName(),
    title: ctx.windowTitle,
    scriptDir: join(userCacheDir(), "kwin-perch"),
    onRestoreCornerHelper: async (corner: { right: number; bottom: number } | null) => {
      if (ctx.isQuitting() || !ctx.linuxDesktopEnv?.isKdeWayland) return;
      const removeHelper = await installKwinHelper({
        appId: app.getName(),
        title: ctx.windowTitle,
        scriptPath: join(userCacheDir(), "kwin-helper.js"),
        margin: ctx.cornerMargin,
        initialCorner: corner,
        ownPid: process.pid,
      });
      ctx.onHelperInstalled(removeHelper);
    },
  };
}


export function snapStageWindowToNearestEdge(
  ctx: {
    getMainWindow: () => BaseWindow | null;
    clearHeldCorner: () => void;
  },
  thresholdPx = 36,
): DockEdge | null {
  const mainWindow = ctx.getMainWindow();
  if (!mainWindow) return null;
  const snapped = snapBoundsToMonitorEdge(mainWindow.getBounds(), connectedDisplays(), thresholdPx);
  if (!snapped) return null;
  ctx.clearHeldCorner();
  mainWindow.setBounds({
    x: snapped.x,
    y: snapped.y,
    width: snapped.width,
    height: snapped.height,
  });
  return snapped.edge;
}

export function rescueOffscreenStageWindow(
  mainWindow: BaseWindow | null,
  resetWindowToPrimary: () => void,
): void {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  if (!isBoundsOnAnyDisplay(mainWindow.getBounds(), connectedDisplays())) {
    resetWindowToPrimary();
  }
}

export function createWorkPresenceControllerHelper(
  perch: WindowPerchController,
  ctx: {
    layoutIsPhysical: boolean;
    perchTravelOn: () => boolean;
    perchGateNow: () => Omit<PerchGateState, "enabled" | "travel">;
    getLatestPerchStatus: () => PerchStatus;
    getMainWindow: () => BaseWindow | null;
    canResize: () => boolean;
    getLatestReachGeometry: () => StageReachGeometry | null;
    getLatestUiOpenState: () => StageUiOpenState;
    sendToWindow: (channel: string, payload?: unknown) => void;
  },
): WorkPresenceController {
  const workPresencePauseReason = (): PerchPauseReason => {
    const gated = resolvePerchPauseReason({ ...ctx.perchGateNow(), enabled: true });
    if (gated !== null) return gated;
    const latest = ctx.getLatestPerchStatus();
    return latest.state === "paused" ? latest.pauseReason : null;
  };

  /** Her window is compact during a trip (the renderer holds the balloon back) if it can resize. */
  const workPresenceStageSize = (): { width: number; height: number } => {
    const mainWindow = ctx.getMainWindow();
    const bounds = mainWindow && !mainWindow.isDestroyed() ? mainWindow.getBounds() : null;
    if (ctx.canResize() || bounds === null) return { ...WINDOW_COMPACT };
    return { width: bounds.width, height: bounds.height };
  };

  return new WorkPresenceController({
    enabled: ctx.perchTravelOn,
    perch,
    pauseReason: workPresencePauseReason,
    // M2: the displays the perch clamps her into, so a placement is never shifted by a panel.
    displays: () => perch.placementDisplays(),
    // The perch controller's conversion of layout rects; a null window scales each rect by the
    // display nearest to it, which is right for a target on another monitor.
    toLogical: (rect) =>
      convertPhysicalWindowRectToDip(rect, {
        sourceIsPhysicalPixels: ctx.layoutIsPhysical,
        displays: perchDisplaysNow(),
        getMainWindow: () => null,
      }).dipRect,
    stageSize: workPresenceStageSize,
    // RB45: fixed-size windows are already big, so her balloon never opens below her in them.
    grownSize: () => (ctx.canResize() ? { ...WINDOW_EXPANDED } : workPresenceStageSize()),
    currentStageRect: () => perch.getLiveStageBounds(),
    reach: ctx.getLatestReachGeometry,
    uiOpen: ctx.getLatestUiOpenState,
    sendToStage: (msg) => ctx.sendToWindow("stage:work-presence", msg),
    now: () => Date.now(),
    setTimeout,
    clearTimeout,
  });
}

export class StageRendererRecoveryGuard {
  private readonly timestamps: number[] = [];
  private readonly windowMs: number;
  private readonly maxRecoveries: number;
  private readonly now: () => number;

  constructor(options: { windowMs?: number; maxRecoveries?: number; now?: () => number } = {}) {
    this.windowMs = options.windowMs ?? 60_000;
    this.maxRecoveries = options.maxRecoveries ?? 3;
    this.now = options.now ?? (() => Date.now());
  }

  recordAndShouldRecover(): boolean {
    const nowMs = this.now();
    const cutoff = nowMs - this.windowMs;
    while (this.timestamps.length > 0 && (this.timestamps[0] ?? 0) < cutoff) {
      this.timestamps.shift();
    }
    if (this.timestamps.length >= this.maxRecoveries) {
      return false;
    }
    this.timestamps.push(nowMs);
    return true;
  }

  reset(): void {
    this.timestamps.length = 0;
  }
}

export function handleStageRenderProcessGone(
  details: { reason: string; exitCode: number },
  ctx: {
    recoveryGuard: StageRendererRecoveryGuard;
    getMainWindow: () => BaseWindow | null;
    setMainWindowNull: () => void;
    setRecreatingWindow: (recreating: boolean) => void;
    createWindow: (options: { showOnReady: "showInactive" | "hidden" }) => void;
    syncMainWebcamStatus: () => void;
    syncDesktopCursorGazeTimer?: () => void;
    sendPresence: () => void;
    rebuildTrayMenu: () => void;
    onBreakerTripped?: () => void;
  },
): "recovered" | "closed" {
  console.error(
    `[stage] renderer exited unexpectedly (reason=${details.reason}, exitCode=${details.exitCode})`,
  );
  const win = ctx.getMainWindow();
  const destroyCurrent = (): void => {
    ctx.setRecreatingWindow(true);
    try {
      if (win && !win.isDestroyed()) win.destroy();
    } finally {
      ctx.setRecreatingWindow(false);
    }
    ctx.setMainWindowNull();
  };
  if (!ctx.recoveryGuard.recordAndShouldRecover()) {
    console.error("[stage] automatic recovery limit reached; closing avatar window.");
    destroyCurrent();
    ctx.onBreakerTripped?.();
    ctx.syncMainWebcamStatus();
    ctx.syncDesktopCursorGazeTimer?.();
    ctx.sendPresence();
    ctx.rebuildTrayMenu();
    return "closed";
  }
  const wasVisible = Boolean(win && !win.isDestroyed() && win.isVisible());
  destroyCurrent();
  ctx.createWindow({ showOnReady: wasVisible ? "showInactive" : "hidden" });
  ctx.syncMainWebcamStatus();
  ctx.sendPresence();
  return "recovered";
}

export function attachStageWindowAuxEvents(
  created: StageWindow,
  ctx: {
    isQuitting: () => boolean;
    isRecreatingWindow: () => boolean;
    isAttachedMode: () => boolean;
    getWindowPerchController: () => WindowPerchController | null;
    getWorkPresence: () => WorkPresenceController | null;
    onMainWindowClosed: (closedWindow: BaseWindow) => void;
    syncMainWebcamStatus: () => void;
    syncDesktopCursorGazeTimer: () => void;
    sendPresence: () => void;
    resyncMarks: () => void;
    onRenderProcessGone?: (details: { reason: string; exitCode: number }) => void;
  },
): void {
  const window = created.window;
  window.on("close", (event) => {
    if (ctx.isQuitting() || ctx.isRecreatingWindow()) return;
    event.preventDefault();
    window.hide();
  });
  // Her page is not told of these by the browser (it is not throttled in the background, so it
  // always counts as visible): it stops drawing, and starts again, when it hears it from here.
  const seenChanged = (): void => {
    ctx.syncMainWebcamStatus();
    ctx.syncDesktopCursorGazeTimer();
    ctx.sendPresence();
  };
  window.on("hide", seenChanged);
  window.on("show", seenChanged);
  window.on("minimize", seenChanged);
  window.on("restore", seenChanged);
  window.on("will-move", () => {
    // Only a move by the user, and only on Windows and macOS (KWin reports a drag itself; X11
    // has no such event). He took hold of her mid-visit: with perching off, she stays put.
    const perch = ctx.getWindowPerchController();
    if (!perch?.isVisiting()) return;
    if (!perch.getStatus().enabled) perch.noteSavedPosition(window.getBounds());
    ctx.getWorkPresence()?.onPause();
  });
  window.on("closed", () => {
    ctx.onMainWindowClosed(window);
    ctx.syncMainWebcamStatus();
    ctx.syncDesktopCursorGazeTimer();
  });

  if (process.env["AI_CHAN_DEBUG"]) {
    created.contents.on("console-message", (details) => {
      console.log(`[window:${details.level}] ${details.message}`);
    });
  }
  created.contents.on("render-process-gone", (_event, details) => {
    if (ctx.isQuitting() || ctx.isRecreatingWindow() || details.reason === "clean-exit") return;
    ctx.onRenderProcessGone?.({ reason: details.reason, exitCode: details.exitCode });
  });
  // A page loaded again has no panel yet: it gets her marks as they are.
  created.contents.on("did-finish-load", ctx.resyncMarks);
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
          attachedMode: ctx.isAttachedMode(),
          width: bounds.width,
          height: bounds.height,
        })}`,
      );
      setTimeout(() => {
        if (!ctx.isQuitting()) app.quit();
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
}

export interface DesktopUiActionsContext {
  appOrigin: string;
  config: ConfigStore;
  linuxDesktopEnv: LinuxDesktopEnvironment | null;
  voice: VoiceController;
  aux: MainAuxState;
  getDaemon: () => AstraDaemon | null;
  getAttachedClient: () => AttachedDaemonClient | null;
  getMainWindow: () => BaseWindow | null;
  isFullscreenGameActive: () => boolean;
  syncLiveSubtitles: () => void;
  sendToWindow: (channel: string, payload?: unknown) => void;
  appState: (showNotice: boolean) => unknown;
  sendPresence: () => void;
  rebuildTrayMenu: () => void;
  interruptBrain: () => void;
  showWindow: (focusInput: boolean) => void;
  notifyOnly: (text: string) => void;
  showNotice: (text: string) => void;
  repairsChanged: () => void;
  exportSupportBundle: () => Promise<{ redactions: number; path: string }>;
}

export function createDesktopUiActions(ctx: DesktopUiActionsContext) {
  let notices: NotificationGuard | null = null;

  /** Never blocks: on Linux it goes out only once the notification service is known to answer. */
  function desktopNotification(message: string): void {
    notices ??= createNotificationGuard({
      platform: process.platform,
      isSupported: () => Notification.isSupported(),
      create: (body) => new Notification({ title: "Astra Navi", body }),
      fallback: () => {
        const win = ctx.getMainWindow();
        if (win && !win.isVisible()) win.showInactive();
      },
    });
    notices.show(message.replace(/</g, "‹").replace(/>/g, "›"), () => ctx.showWindow(true));
  }

  /**
   * Her repair log changed: the Workbench's Repair log card reads it again. Attached, her daemon has
   * no desktop to notify, so a job that gave up or needs a code fix is reported here, from her log.
   */
  function repairChanged(change: unknown): void {
    ctx.repairsChanged();
    const remote = ctx.getAttachedClient();
    if (!remote || typeof change !== "object" || change === null) return;
    const { jobId, phase } = change as { jobId?: unknown; phase?: unknown };
    if (typeof jobId !== "string" || (phase !== "gave_up" && phase !== "needs_code_fix")) return;
    void attachedRepairNotice(() => remote.call("repair.list"), jobId)
      .then((text) => {
        if (text !== null) ctx.notifyOnly(text);
      })
      .catch(() => undefined);
  }

  function ensureCoachOverlay(): GuidedCoachOverlayWindow {
    let overlay = ctx.aux.coachOverlayWindow;
    if (!overlay) {
      overlay = new GuidedCoachOverlayWindow({
        appOrigin: ctx.appOrigin,
        linuxDesktopEnv: ctx.linuxDesktopEnv,
        antiCheatGuard: ctx.getDaemon()?.getAntiCheatGuard() ?? null,
      });
      ctx.aux.coachOverlayWindow = overlay;
      void overlay.setHandsOff(ctx.config.value.handsOff);
      void overlay.setGameActive(ctx.isFullscreenGameActive());
    }
    return overlay;
  }

  async function setLiveSubtitlesEnabled(on: boolean): Promise<void> {
    await ctx.config.update({
      liveSubtitles: { ...ctx.config.value.liveSubtitles, enabled: on },
    });
    ctx.syncLiveSubtitles();
    ctx.sendToWindow("app:state", ctx.appState(false));
    ctx.sendPresence();
  }

  async function setLiveSubtitlesMode(mode: LiveSubtitlesMode): Promise<void> {
    await ctx.config.update({
      liveSubtitles: { ...ctx.config.value.liveSubtitles, mode },
    });
    ctx.syncLiveSubtitles();
    ctx.sendPresence();
  }

  async function setLiveSubtitlesDualLine(on: boolean): Promise<void> {
    await ctx.config.update({
      liveSubtitles: { ...ctx.config.value.liveSubtitles, dualLine: on },
    });
    ctx.syncLiveSubtitles();
  }

  async function forceReleaseVram(): Promise<void> {
    ctx.interruptBrain();
    const daemon = ctx.getDaemon();
    await daemon?.getBrain()?.whenIdle();
    await daemon?.getVisionSidecar()?.dispose().catch(() => undefined);
    await daemon?.getEngine()?.unload();
    await ctx.voice.releaseIdleMemory().catch(() => undefined);
    ctx.sendPresence();
  }

  async function exportSupportBundleFromTray(): Promise<void> {
    const result = await ctx.exportSupportBundle();
    ctx.showNotice(`Support bundle exported (${result.redactions} secrets scrubbed): ${result.path}`);
  }

  function chooseBrain(choice: string): void {
    void (async () => {
      try {
        await ctx.config.update({ brain: choice });
      } catch (error) {
        ctx.showNotice("Your choice of brain could not be saved. She keeps the one she uses now.");
        throw error;
      }
      ctx.interruptBrain();
      const daemon = ctx.getDaemon();
      await daemon?.getBrain()?.whenIdle();
      await daemon?.getVisionSidecar()?.dispose().catch(() => undefined);
      await daemon?.getEngine()?.setChoice(choice);
      ctx.rebuildTrayMenu();
    })().catch((error: unknown) => console.error(error));
  }

  return {
    desktopNotification,
    repairChanged,
    ensureCoachOverlay,
    setLiveSubtitlesEnabled,
    setLiveSubtitlesMode,
    setLiveSubtitlesDualLine,
    forceReleaseVram,
    exportSupportBundleFromTray,
    chooseBrain,
  };
}

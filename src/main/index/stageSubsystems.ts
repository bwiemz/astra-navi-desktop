import { gameOnCard as cardGameOnCard } from "../../core/cardWatch.ts";
import type { CoachOverlayPayload } from "../../core/guidedCoach.ts";
import type { PinnedMissionView } from "../../core/missionPlan.ts";
import type { ConfigRedactionSource } from "../../core/supportBundle.ts";
import {
  resolveMainWindowIgnoreMouseEvents,
  type LiveSubtitlesStatus,
  type StageNeuralAnimationTelemetry,
  type WebcamPauseReason,
  type WebcamPresenceStatus,
} from "../../shared/ipc.ts";
import { parseWorkTarget, type WorkTargetReply } from "../../shared/workPresence.ts";
import { syncContextTaintAndLineage } from "../approvalPreviewIpc.ts";
import {
  clearContextTaintHelper,
  collectDesktopRedactionExtrasHelper,
  emitCoachUnifiedTargetGazeHelper,
  refreshPluginSandboxTelemetryHelper,
  setQuietForOneHourHelper,
} from "../bootstrap/desktopLifecycleHelpers.ts";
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
} from "../bootstrap/stageRuntimeHelpers.ts";
import { resolveWebcamPauseReason } from "../windowSecurity.ts";
import type { StageSubsystems, StageSubsystemsContext } from "./types.ts";

export function createStageSubsystems(ctx: StageSubsystemsContext): StageSubsystems {
  const stageGpuTelemetryState: StageGpuTelemetryState = {
    cached: null,
    probePromise: null,
    latestNeural: null,
  };

  /** Her daemon's `repair.list` answer, over the link when attached; null with no daemon. */
  function readRepairListRpc(): Promise<unknown> {
    const attachedClient = ctx.getAttachedClient();
    return attachedClient
      ? attachedClient.call("repair.list")
      : (ctx.getDaemon()?.invokeRpc("repair.list") ?? Promise.resolve(null));
  }

  function currentWebcamPauseReason(): WebcamPauseReason {
    const mainWindow = ctx.getMainWindow();
    return resolveWebcamPauseReason({
      windowVisible: Boolean(mainWindow && !mainWindow.isDestroyed() && mainWindow.isVisible()),
      gameActive: ctx.isFullscreenGameActive() || Boolean(ctx.getGameWatch()?.current()),
      handsOff: ctx.config.value.handsOff,
      screenLocked: ctx.isScreenLocked(),
    });
  }

  function isCameraPipelineEnabled(): boolean {
    return ctx.config.value.webcamPresence === true || ctx.config.value.hologramMode === true;
  }

  function isWebcamPresencePermitted(): boolean {
    return isCameraPipelineEnabled() && !ctx.isQuitting() && currentWebcamPauseReason() === null;
  }

  function syncHologramWindowTracker(): void {
    syncHologramWindowTrackerHelper({
      config: ctx.config,
      quitting: ctx.isQuitting(),
      currentWebcamPauseReason,
      mainWindow: ctx.getMainWindow,
      getTracker: () => ctx.aux.activeWindowDirectionTracker,
      setTracker: (tracker) => {
        ctx.aux.activeWindowDirectionTracker = tracker;
      },
      getDaemon: ctx.getDaemon,
      getPerchController: ctx.getWindowPerchController,
      isScreenLocked: ctx.isScreenLocked,
      sendToWindow: ctx.sendToWindow,
    });
  }

  function syncDesktopCursorGazeTimer(): void {
    const mainWindow = ctx.getMainWindow();
    const shouldRun =
      !ctx.isQuitting() &&
      !ctx.isScreenLocked() &&
      !ctx.isFullscreenGameActive() &&
      !ctx.config.value.handsOff &&
      !ctx.config.value.lowPowerStage &&
      !ctx.aux.stageYieldLowPower &&
      mainWindow !== null &&
      !mainWindow.isDestroyed() &&
      mainWindow.isVisible() &&
      !mainWindow.isMinimized();
    syncDesktopCursorGazeTimerHelper({
      shouldRun,
      getTimer: () => ctx.aux.desktopCursorGazeTimer,
      setTimer: (timer) => {
        ctx.aux.desktopCursorGazeTimer = timer;
      },
      mainWindow: ctx.getMainWindow,
      getLastDir: () => ctx.aux.lastDesktopCursorDir,
      setLastDir: (dir) => {
        ctx.aux.lastDesktopCursorDir = dir;
      },
      sendToWindow: ctx.sendToWindow,
      onResyncNeeded: syncDesktopCursorGazeTimer,
    });
  }

  function ensureStageGpuTelemetryProbed(): void {
    ensureStageGpuTelemetryProbedHelper({
      state: stageGpuTelemetryState,
      getDaemon: ctx.getDaemon,
      hasLiveMainWindow: () => {
        const win = ctx.getMainWindow();
        return Boolean(win && !win.isDestroyed());
      },
      onTelemetryReady: () => {
        const win = ctx.getMainWindow();
        if (win && !win.isDestroyed()) {
          ctx.sendToWindow("stage:embodiment-config", readStageEmbodimentConfig());
        }
        ctx.getSettings()?.sendNeuralAnimationStatus(getStageNeuralAnimationStatus());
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
        config: ctx.config,
        getDaemon: ctx.getDaemon,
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
      handsOff: ctx.config.value.handsOff,
      fullscreenGameActive: ctx.isFullscreenGameActive(),
    });
  }

  function sendStageMissionUpdate(pinned: PinnedMissionView | null): void {
    dispatchStageMissionUpdate(pinned, ctx.syncUpdaterInhibitor, ctx.sendToWindow);
  }

  function syncEffectiveClickThrough(): void {
    const mainWindow = ctx.getMainWindow();
    if (!mainWindow || mainWindow.isDestroyed()) return;
    const effectiveWindowMode = ctx.win32MpoGuard.effectiveWindowMode();
    if (effectiveWindowMode === "solid-docked" || process.platform === "linux") {
      ctx.setSilhouettePassThroughFlag(false);
    }
    const decision = resolveMainWindowIgnoreMouseEvents({
      platform: process.platform,
      windowMode: effectiveWindowMode,
      userClickThrough: ctx.getClickThrough(),
      perchDodging: ctx.aux.perchTempClickThrough,
      silhouettePassThrough: ctx.getSilhouettePassThrough(),
    });
    const linuxInputRegion = ctx.getLinuxInputRegion();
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
      process.platform === "linux" || ctx.win32MpoGuard.effectiveWindowMode() === "solid-docked"
        ? false
        : passThrough;
    if (ctx.getSilhouettePassThrough() === effective) return;
    ctx.setSilhouettePassThroughFlag(effective);
    syncEffectiveClickThrough();
  }

  async function setQuietForOneHour(active: boolean): Promise<void> {
    return setQuietForOneHourHelper({
      active,
      config: ctx.config,
      getTimer: () => ctx.aux.quietOneHourTimer,
      setTimer: (t) => {
        ctx.aux.quietOneHourTimer = t;
      },
      sendPresence: ctx.sendPresence,
      rebuildTrayMenu: ctx.rebuildTrayMenu,
    });
  }

  function syncContextTaintFromBrain(): void {
    syncContextTaintAndLineage({
      brain: ctx.getDaemon()?.getBrain() ?? null,
      latestContextTainted: ctx.aux.latestContextTainted,
      latestLineageKey: ctx.aux.latestTaintLineageKey,
      setLatestContextTainted: (t) => {
        ctx.aux.latestContextTainted = t;
      },
      setLatestLineageKey: (k) => {
        ctx.aux.latestTaintLineageKey = k;
      },
      sendToWindow: ctx.sendToWindow,
      sendPresence: ctx.sendPresence,
    });
  }

  async function clearContextTaint(): Promise<{ cleared: boolean }> {
    return clearContextTaintHelper({
      brain: ctx.getBrain(),
      daemon: ctx.getDaemon(),
      attachedClient: ctx.getAttachedClient(),
      setLatestContextTainted: (tainted) => {
        ctx.aux.latestContextTainted = tainted;
      },
      sendToWindow: ctx.sendToWindow,
      sendPresence: ctx.sendPresence,
    });
  }

  function collectDesktopRedactionExtras(): Pick<
    ConfigRedactionSource,
    "ideBridge" | "wasmPlugins" | "station" | "publisherKeys"
  > {
    return collectDesktopRedactionExtrasHelper(ctx.getDaemon(), ctx.aux.ideBridge);
  }

  function sendCustomBrainTelemetry(): void {
    ctx.sendToWindow(
      "stage:custom-brain-telemetry",
      buildCustomBrainTelemetry(ctx.config, ctx.getDaemon()),
    );
  }

  /** A work target from the daemon (in-process or attached), parsed again here: geometry only. */
  function handleWorkTarget(raw: unknown): Promise<WorkTargetReply> {
    const target = parseWorkTarget(raw);
    const workPresence = ctx.getWorkPresence();
    if (target === null || workPresence === null) return Promise.resolve({ outcome: "gated" });
    return workPresence.handle(target);
  }

  function getEffectiveSubtitlesStatus(): LiveSubtitlesStatus {
    return getEffectiveSubtitlesStatusHelper({
      controller: ctx.aux.liveSubtitlesController,
      linuxDesktopEnv: ctx.linuxDesktopEnv,
      config: ctx.config,
      latestStatus: ctx.aux.latestSubtitlesStatus,
    });
  }

  function syncLiveSubtitles(): void {
    syncLiveSubtitlesHelper({
      appOrigin: ctx.appOrigin,
      config: ctx.config,
      linuxDesktopEnv: ctx.linuxDesktopEnv,
      quitting: ctx.isQuitting(),
      screenLocked: ctx.isScreenLocked(),
      getController: () => ctx.aux.liveSubtitlesController,
      setController: (ctrl) => {
        ctx.aux.liveSubtitlesController = ctrl;
      },
      setLatestStatus: (status) => {
        ctx.aux.latestSubtitlesStatus = status;
      },
      setLatestTelemetry: (telemetry) => {
        ctx.aux.latestSubtitlesTelemetry = telemetry;
      },
      getBrain: ctx.getBrain,
      getEngine: ctx.getEngine,
      getDaemon: ctx.getDaemon,
      sendSettingsSubtitlesStatus: (status) => ctx.getSettings()?.sendSubtitlesStatus(status),
      sendToWindow: ctx.sendToWindow,
      rebuildTrayMenu: ctx.rebuildTrayMenu,
      sendPresence: ctx.sendPresence,
    });
  }

  function getEffectiveWebcamStatus(): WebcamPresenceStatus {
    return getEffectiveWebcamStatusHelper({
      isCameraPipelineEnabled: isCameraPipelineEnabled(),
      pauseReason: currentWebcamPauseReason(),
      webcamStatus: ctx.aux.webcamStatus,
      hologramMode: ctx.config.value.hologramMode,
    });
  }

  function syncMainWebcamStatus(): void {
    const next = getEffectiveWebcamStatus();
    ctx.aux.webcamStatus = next;
    ctx.getSettings()?.sendWebcamStatus(next);
    syncHologramWindowTracker();
    ctx.syncWindowPerching();
    syncLiveSubtitles();
  }

  function gameOnCard(): Promise<string | null> {
    const adapter = ctx.getDaemon()?.getPlatformAdapter();
    return adapter ? adapter.gameDetector.activeFullscreenGame() : cardGameOnCard();
  }

  function emitCoachUnifiedTargetGaze(payload: CoachOverlayPayload | null): void {
    emitCoachUnifiedTargetGazeHelper({
      payload,
      config: ctx.config,
      screenLocked: ctx.isScreenLocked(),
      fullscreenGameActive: ctx.isFullscreenGameActive(),
      windowPerchController: ctx.getWindowPerchController(),
      mainWindow: ctx.getMainWindow(),
      daemon: ctx.getDaemon(),
      sendToWindow: ctx.sendToWindow,
    });
  }

  function refreshPluginSandboxTelemetry(): void {
    refreshPluginSandboxTelemetryHelper({
      daemon: ctx.getDaemon(),
      attachedClient: ctx.getAttachedClient(),
      setLatest: (summary) => {
        ctx.aux.latestPluginSandboxTelemetry = summary;
      },
      sendToWindow: ctx.sendToWindow,
    });
  }

  return {
    readRepairListRpc,
    currentWebcamPauseReason,
    isCameraPipelineEnabled,
    isWebcamPresencePermitted,
    syncHologramWindowTracker,
    syncDesktopCursorGazeTimer,
    ensureStageGpuTelemetryProbed,
    readStageEmbodimentConfig,
    getStageNeuralAnimationStatus,
    setLatestNeuralTelemetry: (telemetry) => {
      stageGpuTelemetryState.latestNeural = telemetry;
    },
    sendStageMissionUpdate,
    syncEffectiveClickThrough,
    setSilhouettePassThrough,
    setQuietForOneHour,
    syncContextTaintFromBrain,
    clearContextTaint,
    collectDesktopRedactionExtras,
    sendCustomBrainTelemetry,
    handleWorkTarget,
    getEffectiveSubtitlesStatus,
    syncLiveSubtitles,
    getEffectiveWebcamStatus,
    syncMainWebcamStatus,
    gameOnCard,
    emitCoachUnifiedTargetGaze,
    refreshPluginSandboxTelemetry,
  };
}

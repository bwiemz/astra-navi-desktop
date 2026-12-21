import { join } from "node:path";
import { screen, type BaseWindow } from "electron";
import type { Brain } from "../../core/brain.ts";
import type { ConfigStore } from "../../core/config.ts";
import type { LocalEngine } from "../../core/engine.ts";
import { probeLocalHardware } from "../../core/hardwareTuner.ts";
import type { PinnedMissionView } from "../../core/missionPlan.ts";
import { modelsDir } from "../../core/paths.ts";
import type { AstraDaemon } from "../../daemon/runtime.ts";
import type { CustomBrainDebugTelemetry } from "../../shared/customBrainIpc.ts";
import type {
  LiveSubtitlesStatus,
  LiveSubtitlesTelemetry,
  StageNeuralAnimationTelemetry,
  WebcamPauseReason,
  WebcamPresenceStatus,
} from "../../shared/ipc.ts";
import {
  DEFAULT_LIVE_SUBTITLES_STATUS,
  DEFAULT_LIVE_SUBTITLES_TELEMETRY,
} from "../../shared/liveSubtitles.ts";
import { ActiveWindowDirectionTracker } from "../activeWindowGaze.ts";
import type { LinuxDesktopEnvironment } from "../kwin.ts";
import {
  createNonContendingSubtitleTranslator,
  LiveSubtitlesController,
} from "../liveSubtitles.ts";
import type { UpdateInhibitorKind } from "../signedUpdater.ts";
import { SubtitlesOverlayWindow } from "../subtitlesOverlay.ts";
import type { WindowPerchController } from "../windowPerching.ts";

export const DEFAULT_WEBCAM_OFF_DETAIL =
  "Off (RAM-only — zero frames written to disk or uploaded).";

export interface MainStageEmbodimentConfig {
  oculesicsGaze: boolean;
  neuralFaceGesture: boolean;
  gpuVramGb: number;
  gpuFreeVramGb: number | null;
  gpuName: string | null;
  audio2FaceEndpointUrl: string;
  gestureEndpointUrl: string;
  ambientRelightingEnabled: boolean;
  prosodyChoreographyEnabled: boolean;
}

export interface CachedStageGpuTelemetry {
  gpuVramGb: number;
  gpuFreeVramGb: number | null;
  gpuName: string | null;
}

export interface StageGpuTelemetryState {
  cached: CachedStageGpuTelemetry | null;
  probePromise: Promise<void> | null;
  latestNeural: StageNeuralAnimationTelemetry | null;
}

export function resolveStageGpuTelemetry(
  daemon: AstraDaemon | null,
  state: StageGpuTelemetryState,
): CachedStageGpuTelemetry {
  const GIB = 1024 ** 3;
  const rec = daemon?.getResourceGovernor()?.recommendProfile();
  if (rec && rec.totalVramBytes > 0) {
    const totalGb = Number((rec.totalVramBytes / GIB).toFixed(1));
    const freeGb =
      rec.freeVramBytes > 0 ? Number((rec.freeVramBytes / GIB).toFixed(1)) : null;
    return {
      gpuVramGb: totalGb,
      gpuFreeVramGb: freeGb,
      gpuName: state.cached?.gpuName ?? null,
    };
  }
  if (state.cached) {
    return { ...state.cached };
  }
  return { gpuVramGb: 0, gpuFreeVramGb: null, gpuName: null };
}

export function ensureStageGpuTelemetryProbed(deps: {
  state: StageGpuTelemetryState;
  getDaemon: () => AstraDaemon | null;
  hasLiveMainWindow: () => boolean;
  onTelemetryReady: () => void;
}): void {
  if (deps.state.cached || deps.state.probePromise) return;
  deps.state.probePromise = probeLocalHardware({ measureBandwidth: false })
    .then((profile) => {
      const GIB = 1024 ** 3;
      const totalGb =
        profile.totalVramBytes > 0 ? Number((profile.totalVramBytes / GIB).toFixed(1)) : 0;
      const freeGb =
        profile.freeVramBytes > 0 ? Number((profile.freeVramBytes / GIB).toFixed(1)) : null;
      deps.state.cached = {
        gpuVramGb: totalGb,
        gpuFreeVramGb: freeGb,
        gpuName: profile.gpuName ?? null,
      };
      const gov = deps.getDaemon()?.getResourceGovernor();
      if (gov && gov.recommendProfile().totalVramBytes <= 0 && profile.totalVramBytes > 0) {
        gov.setHardwareProfile(profile);
      }
      deps.onTelemetryReady();
    })
    .catch(() => {
      // Leave cached telemetry null on transient probe error; never fabricate VRAM.
    })
    .finally(() => {
      deps.state.probePromise = null;
    });
}

export function readStageEmbodimentConfig(
  deps: {
    config: ConfigStore;
    getDaemon: () => AstraDaemon | null;
    state: StageGpuTelemetryState;
    ensureProbed: () => void;
  },
  overrides?: {
    oculesicsGaze?: boolean;
    neuralFaceGesture?: boolean;
    audio2FaceEndpointUrl?: string;
    gestureEndpointUrl?: string;
    ambientRelightingEnabled?: boolean;
  },
): MainStageEmbodimentConfig {
  deps.ensureProbed();
  const rawStage = (deps.config.value as unknown as Record<string, unknown>)["stage"];
  const rec =
    typeof rawStage === "object" && rawStage !== null ? (rawStage as Record<string, unknown>) : null;
  const gpu = resolveStageGpuTelemetry(deps.getDaemon(), deps.state);
  const rawA2f =
    overrides?.audio2FaceEndpointUrl !== undefined
      ? overrides.audio2FaceEndpointUrl
      : typeof rec?.["audio2faceEndpoint"] === "string"
        ? rec["audio2faceEndpoint"]
        : "";
  const beat2Ack = rec?.["byoGestureBeat2Ack"] === true;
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
    gestureEndpointUrl:
      overrides?.gestureEndpointUrl !== undefined
        ? rawGlsm.trim()
        : beat2Ack
          ? rawGlsm.trim()
          : "",
    ambientRelightingEnabled:
      overrides?.ambientRelightingEnabled !== undefined
        ? overrides.ambientRelightingEnabled
        : rec?.["ambientRelightingEnabled"] !== false,
    prosodyChoreographyEnabled: rec?.["prosodyChoreographyEnabled"] !== false,
  };
}

export function buildStageNeuralAnimationStatus(deps: {
  emb: MainStageEmbodimentConfig;
  live: StageNeuralAnimationTelemetry | null;
  handsOff: boolean;
  fullscreenGameActive: boolean;
}): StageNeuralAnimationTelemetry {
  const { emb, live, handsOff, fullscreenGameActive } = deps;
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
  const eligible = enabled && emb.gpuVramGb >= 16 && !handsOff && !fullscreenGameActive;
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
    : handsOff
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

export function sanitizeMainPeripheralCue(raw: unknown): {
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

export function sanitizeMainSharedAttentionGaze(raw: unknown): {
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

export function dispatchStageMissionUpdate(
  pinned: PinnedMissionView | null,
  syncUpdaterInhibitor: (kind: UpdateInhibitorKind, active: boolean, detail?: string) => void,
  sendToWindow: (channel: string, payload?: unknown) => void,
): void {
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

export function buildCustomBrainTelemetry(
  config: ConfigStore,
  daemon: AstraDaemon | null,
): CustomBrainDebugTelemetry {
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
  return {
    configuredVramProfile: config.value.hardware.vramBudgetProfile,
    resolvedVramTier: resolvedTier,
    cpuRamCapMb: config.value.hardware.cpuRamCapMb,
    activeCustomBrainId: config.value.customBrain.activeCustomBrainId,
    customModelCount: models.length,
    kinds,
  };
}

export function syncHologramWindowTrackerHelper(deps: {
  config: ConfigStore;
  quitting: boolean;
  currentWebcamPauseReason: () => WebcamPauseReason;
  mainWindow: () => BaseWindow | null;
  getTracker: () => ActiveWindowDirectionTracker | null;
  setTracker: (tracker: ActiveWindowDirectionTracker) => void;
  getDaemon: () => AstraDaemon | null;
  getPerchController: () => WindowPerchController | null;
  isScreenLocked: () => boolean;
  sendToWindow: (channel: string, payload?: unknown) => void;
}): void {
  const win = deps.mainWindow();
  const shouldTrack =
    deps.config.value.hologramMode === true &&
    !deps.quitting &&
    deps.currentWebcamPauseReason() === null &&
    win !== null &&
    !win.isDestroyed();
  if (!shouldTrack) {
    deps.getTracker()?.setEnabled(false);
    return;
  }
  let tracker = deps.getTracker();
  if (!tracker) {
    tracker = new ActiveWindowDirectionTracker({
      getLayout: async () => (await deps.getDaemon()?.getPlatformAdapter()?.windowManager.layout()) ?? null,
      getCachedLayout: () => deps.getPerchController()?.getCachedLayout() ?? null,
      getStageBounds: () => {
        const liveWin = deps.mainWindow();
        return (
          deps.getPerchController()?.getLiveStageBounds() ??
          (liveWin && !liveWin.isDestroyed() ? liveWin.getBounds() : null)
        );
      },
      ownPid: process.pid,
      skipApps: () => deps.config.value.sight.watchSkip,
      exclusionPolicy: () => deps.getDaemon()?.getMemoryStore()?.getExclusionPolicy() ?? null,
      onDirection: (dir) => {
        deps.sendToWindow("stage:active-window-dir", dir);
        if (deps.config.value.handsOff || deps.isScreenLocked()) {
          deps.sendToWindow("stage:shared-attention-gaze", null);
          return;
        }
        deps.sendToWindow(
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
    deps.setTracker(tracker);
  }
  tracker.setEnabled(true);
}

/**
 * Electron-local 12 Hz geometry-only screen cursor direction for `A-5` avatar gaze.
 * Never crosses `R-1` JSON-RPC and transmits zero window titles, app names, or text.
 */
export function syncDesktopCursorGazeTimerHelper(deps: {
  shouldRun: boolean;
  getTimer: () => NodeJS.Timeout | null;
  setTimer: (timer: NodeJS.Timeout | null) => void;
  mainWindow: () => BaseWindow | null;
  getLastDir: () => { dx: number; dy: number };
  setLastDir: (dir: { dx: number; dy: number }) => void;
  sendToWindow: (channel: string, payload?: unknown) => void;
  onResyncNeeded: () => void;
}): void {
  if (!deps.shouldRun) {
    const existing = deps.getTimer();
    if (existing) {
      clearInterval(existing);
      deps.setTimer(null);
    }
    return;
  }
  if (deps.getTimer()) return;
  const timer = setInterval(() => {
    const win = deps.mainWindow();
    if (!win || win.isDestroyed() || !win.isVisible() || win.isMinimized()) {
      deps.onResyncNeeded();
      return;
    }
    try {
      const pt = screen.getCursorScreenPoint();
      const b = win.getBounds();
      const cx = b.x + b.width * 0.5;
      const cy = b.y + b.height * 0.35;
      const display = screen.getDisplayMatching(b);
      const halfW = Math.max(240, display.workArea.width * 0.5);
      const halfH = Math.max(180, display.workArea.height * 0.5);
      const dx = Math.max(-1, Math.min(1, Number(((pt.x - cx) / halfW).toFixed(3))));
      const dy = Math.max(-1, Math.min(1, Number(((cy - pt.y) / halfH).toFixed(3))));
      const prev = deps.getLastDir();
      if (Math.abs(dx - prev.dx) < 0.01 && Math.abs(dy - prev.dy) < 0.01) {
        return;
      }
      const next = { dx, dy };
      deps.setLastDir(next);
      deps.sendToWindow("stage:desktop-cursor-dir", next);
    } catch {
      // Headless or unsupported display server.
    }
  }, 83);
  timer.unref();
  deps.setTimer(timer);
}

export function resolveSubtitlesOverlayBackend(
  linuxDesktopEnv: LinuxDesktopEnvironment | null,
): LiveSubtitlesStatus["overlayBackend"] {
  if (linuxDesktopEnv?.isKdeWayland) return "kwin-wayland";
  if (process.platform === "linux" && linuxDesktopEnv?.sessionType === "wayland") {
    return "wayland-fallback";
  }
  return "electron-overlay";
}

export function getEffectiveSubtitlesStatusHelper(deps: {
  controller: LiveSubtitlesController | null;
  linuxDesktopEnv: LinuxDesktopEnvironment | null;
  config: ConfigStore;
  latestStatus: LiveSubtitlesStatus;
}): LiveSubtitlesStatus {
  if (deps.controller) return deps.controller.getStatus();
  const overlayBackend = resolveSubtitlesOverlayBackend(deps.linuxDesktopEnv);
  const cfg = deps.config.value.liveSubtitles;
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
    ...deps.latestStatus,
    ...cfg,
    overlayBackend,
  };
}

export function syncLiveSubtitlesHelper(deps: {
  appOrigin: string;
  config: ConfigStore;
  linuxDesktopEnv: LinuxDesktopEnvironment | null;
  quitting: boolean;
  screenLocked: boolean;
  getController: () => LiveSubtitlesController | null;
  setController: (ctrl: LiveSubtitlesController) => void;
  setLatestStatus: (status: LiveSubtitlesStatus) => void;
  setLatestTelemetry: (telemetry: LiveSubtitlesTelemetry) => void;
  getBrain: () => Brain | null;
  getEngine: () => LocalEngine | null;
  getDaemon: () => AstraDaemon | null;
  sendSettingsSubtitlesStatus: (status: LiveSubtitlesStatus) => void;
  sendToWindow: (channel: string, payload?: unknown) => void;
  rebuildTrayMenu: () => void;
  sendPresence: () => void;
}): void {
  const cfg = deps.config.value.liveSubtitles;
  const enabled = cfg.enabled === true && !deps.quitting;
  let controller = deps.getController();
  if (!enabled && !controller) {
    const overlayBackend = resolveSubtitlesOverlayBackend(deps.linuxDesktopEnv);
    const offStatus: LiveSubtitlesStatus = {
      ...DEFAULT_LIVE_SUBTITLES_STATUS,
      ...cfg,
      enabled: false,
      state: "off",
      overlayBackend,
    };
    deps.setLatestStatus(offStatus);
    const offTelemetry: LiveSubtitlesTelemetry = {
      ...DEFAULT_LIVE_SUBTITLES_TELEMETRY,
      ...offStatus,
    };
    deps.setLatestTelemetry(offTelemetry);
    deps.sendSettingsSubtitlesStatus(offStatus);
    deps.sendToWindow("stage:subtitles-telemetry", offTelemetry);
    return;
  }
  if (!controller) {
    const overlay = new SubtitlesOverlayWindow({
      appOrigin: deps.appOrigin,
      linuxDesktopEnv: deps.linuxDesktopEnv,
    });
    const isBrainTurnActive = (): boolean =>
      deps.getBrain()?.isTurnActive() === true ||
      deps.getDaemon()?.getBrain()?.isTurnActive() === true;
    const translateLine = createNonContendingSubtitleTranslator({
      isBrainTurnActive,
      idleLlmTranslate: async (req) => {
        const activeEngine = deps.getEngine() ?? deps.getDaemon()?.getEngine() ?? null;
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
    const subtitlesGovernor = deps.getDaemon()?.getResourceGovernor() ?? undefined;
    controller = new LiveSubtitlesController({
      modelsCacheDir: join(modelsDir(), "speech"),
      mayDownload: (key) => deps.config.value.helperModels[key] === true,
      acquireSpeakerEars: (on) =>
        deps.getDaemon()?.getReach()?.setHearingReason("liveSubtitles", on) ?? null,
      getTranscriber: () => deps.getDaemon()?.getReach()?.clipTranscriber ?? null,
      overlay,
      translateLine,
      isBrainTurnActive,
      ...(subtitlesGovernor ? { resourceGovernor: subtitlesGovernor } : {}),
      onStatusChange: (status) => {
        deps.setLatestStatus(status);
        deps.sendSettingsSubtitlesStatus(status);
        deps.rebuildTrayMenu();
        deps.sendPresence();
      },
      onTelemetryChange: (telemetry) => {
        deps.setLatestTelemetry(telemetry);
        deps.sendToWindow("stage:subtitles-telemetry", telemetry);
      },
    });
    deps.setController(controller);
  }
  controller.syncGate({
    config: { ...cfg, enabled },
    handsOff: deps.config.value.handsOff,
    screenLocked: deps.screenLocked,
  });
}

export function webcamPauseDetail(reason: Exclude<WebcamPauseReason, null>): string {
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

export function getEffectiveWebcamStatusHelper(deps: {
  isCameraPipelineEnabled: boolean;
  pauseReason: WebcamPauseReason;
  webcamStatus: WebcamPresenceStatus;
  hologramMode: boolean;
}): WebcamPresenceStatus {
  if (!deps.isCameraPipelineEnabled) {
    return {
      enabled: false,
      state: "off",
      detail: DEFAULT_WEBCAM_OFF_DETAIL,
      present: false,
      pauseReason: null,
    };
  }
  if (deps.pauseReason !== null) {
    return {
      enabled: true,
      state: "paused",
      detail: webcamPauseDetail(deps.pauseReason),
      present: false,
      pauseReason: deps.pauseReason,
    };
  }
  if (
    !deps.webcamStatus.enabled ||
    deps.webcamStatus.state === "off" ||
    deps.webcamStatus.state === "paused"
  ) {
    return {
      enabled: true,
      state: "starting",
      detail: deps.hologramMode
        ? "Starting Hologram Mode (RAM-only webcam tracking)…"
        : "Starting local webcam presence…",
      present: false,
      pauseReason: null,
    };
  }
  return deps.webcamStatus;
}

import type {
  AichanBridge,
  CustomBrainDebugTelemetry,
  LiveSubtitlesTelemetry,
  PerchTelemetry,
  PluginSandboxPlatformSummary,
  Senses,
  TacticalOfficerStatus,
  WebcamPauseReason,
  WindowsAgentPlatformStatus,
} from "../../../shared/ipc.ts";
import { getBundledYield2DOptions } from "../bundled2dRig.ts";
import {
  mountControlsIslandQuickPills,
  type ControlsIslandController,
  type StageLightingMood,
} from "../controlsIsland.ts";
import type { CortanaHologramOptions } from "../hologramShader.ts";
import type { SharedAttentionGazeSignal } from "../oculesicsGaze.ts";
import type {
  Stage,
  StageCompanionStateEnums,
  StagePeripheralCueSignal,
} from "../stage.ts";
import {
  createLiveUndoChipsController,
  createMissionHudController,
  createStatusPillGrantShield,
  type LiveUndoChipsController,
  type MissionHudController,
  type MissionHudUpdate,
  type SnapshotCapturedEvent,
  type SnapshotUndoResult,
  type StatusPillGrantShieldController,
} from "../stageHud.ts";
import type { VoiceIO } from "../voice.ts";
import { webcamPauseMessage, type WebcamPresenceManager } from "./webcamPresence.ts";

export interface RendererStageEmbodimentConfig {
  oculesicsGaze: boolean;
  neuralFaceGesture: boolean;
  gpuVramGb?: number;
  gpuFreeVramGb?: number | null;
  gpuName?: string | null;
  audio2FaceEndpointUrl?: string;
  gestureEndpointUrl?: string;
  ambientRelightingEnabled?: boolean;
  prosodyChoreographyEnabled?: boolean;
}

export interface Phase1StageBridgeHooks {
  onDesktopCursorDirection?: (listener: (dir: { dx: number; dy: number }) => void) => unknown;
  onMusicReactiveEnabled?: (listener: (enabled: boolean) => void) => unknown;
  onFocusCompanyMode?: (listener: (active: boolean) => void) => unknown;
  onHologramShader?: (
    listener: (config: { enabled: boolean; options?: CortanaHologramOptions }) => void,
  ) => unknown;
  onStageYield2D?: (listener: (req: { yield: boolean }) => void) => unknown;
  onStageSuspend?: (listener: (suspended: boolean) => void) => unknown;
  setHologramShaderEnabled?: (enabled: boolean) => void;
  setLiveSubtitlesEnabled?: (enabled: boolean) => void;
  onCompanionStateEnums?: (listener: (state: Partial<StageCompanionStateEnums>) => void) => unknown;
  onMissionUpdate?: (listener: (update: MissionHudUpdate | null) => void) => unknown;
  missionAction?: (action: "pause" | "resume" | "cancel", missionId: string) => void | Promise<void>;
  onSnapshotCaptured?: (listener: (event: SnapshotCapturedEvent) => void) => unknown;
  undoSnapshot?: (snapshotId: string) => Promise<SnapshotUndoResult>;
  revokeAllGrants?: () => Promise<{
    ok: boolean;
    revokedCount: number;
    activeCount: number;
    elapsedMs: number;
  }>;
  onGrantsChanged?: (listener: (payload: { activeCount: number; reason?: string }) => void) => unknown;
  onPeripheralCue?: (listener: (cue: StagePeripheralCueSignal) => void) => unknown;
  onSharedAttentionGaze?: (listener: (signal: SharedAttentionGazeSignal | null) => void) => unknown;
  onStageEmbodimentConfig?: (listener: (cfg: RendererStageEmbodimentConfig) => void) => unknown;
}

export interface StageTelemetryHudDeps {
  bridge: AichanBridge;
  voice: VoiceIO;
  webcamPresence: WebcamPresenceManager;
  getStage: () => Stage | null;
  getSenses: () => Senses | null;
  isAsleep: () => boolean;
  getAsleepFor: () => string | null;
  getWebcamPausedReason: () => WebcamPauseReason;
  getClickThrough: () => boolean;
  getHologramShaderEnabled: () => boolean;
  setHologramShaderEnabled: (on: boolean) => void;
  getStageLightingMood: () => StageLightingMood;
  setStageLightingMood: (mood: StageLightingMood) => void;
  getLiveSubtitlesActive: () => boolean;
  setLiveSubtitlesActive: (on: boolean) => void;
  setLiveSubtitlesError?: (error: string | null) => void;
  getStageYieldedTo2D: () => boolean;
  setStageYieldedTo2D: (on: boolean) => void;
  getStageSuspended: () => boolean;
  setStageSuspended: (on: boolean) => void;
  setWebcamResourcePressure: (on: boolean) => void;
  setControlsIsland: (ctrl: ControlsIslandController | null) => void;
  setMissionHud: (ctrl: MissionHudController | null) => void;
  setLiveUndoChips: (ctrl: LiveUndoChipsController | null) => void;
  setGrantShield: (ctrl: StatusPillGrantShieldController | null) => void;
  syncControlsIsland: () => void;
  syncLiveFooterVisibility: () => void;
  showBalloon: () => void;
  onCallHushingChange?: (state: { active: boolean; appName?: string | null }) => void;
  onError?: (message: string) => void;
}

export interface StageTelemetryHudBinder {
  applyPendingToStage(stage: Stage): void;
  onStageYield2D(req: { yield: boolean }): void;
}

export function wireStageTelemetryAndHud(deps: StageTelemetryHudDeps): StageTelemetryHudBinder {
  const { bridge, voice, webcamPresence } = deps;
  let pendingPerchTelemetry: PerchTelemetry | null = null;
  bridge.onPerchTelemetry?.((telemetry) => {
    pendingPerchTelemetry = telemetry;
    deps.getStage()?.setPerchTelemetry(telemetry);
  });
  let pendingSubtitlesTelemetry: LiveSubtitlesTelemetry | null = null;
  bridge.onSubtitlesTelemetry?.((telemetry) => {
    pendingSubtitlesTelemetry = telemetry;
    const stateErr =
      telemetry.state === "model-missing" || telemetry.state === "unavailable"
        ? telemetry.state
        : null;
    const errText = telemetry.lastError ?? stateErr;
    const active =
      telemetry.enabled === true &&
      telemetry.state !== "error" &&
      telemetry.state !== "off" &&
      stateErr === null;
    deps.setLiveSubtitlesActive(active);
    deps.setLiveSubtitlesError?.(active ? null : errText);
    deps.syncControlsIsland();
    deps.getStage()?.setSubtitlesTelemetry(telemetry);
  });
  let pendingTacticalTelemetry: TacticalOfficerStatus | null = null;
  bridge.onTacticalTelemetry?.((status) => {
    pendingTacticalTelemetry = status;
    deps.getStage()?.setTacticalTelemetry(status);
  });
  let pendingWindowsAgentTelemetry: WindowsAgentPlatformStatus | null = null;
  bridge.onWindowsAgentTelemetry?.((status) => {
    pendingWindowsAgentTelemetry = status;
    deps.getStage()?.setWindowsAgentTelemetry(status);
  });
  let pendingPluginSandboxTelemetry: PluginSandboxPlatformSummary | null = null;
  bridge.onPluginSandboxTelemetry?.((status) => {
    pendingPluginSandboxTelemetry = status;
    deps.getStage()?.setPluginSandboxTelemetry(status);
  });
  let pendingCustomBrainTelemetry: CustomBrainDebugTelemetry | null = null;
  bridge.onCustomBrainTelemetry?.((status) => {
    pendingCustomBrainTelemetry = status;
    deps.getStage()?.setCustomBrainTelemetry(status);
  });

  const phase1Bridge = bridge as AichanBridge & Phase1StageBridgeHooks;
  const pendingPhase1: {
    hologramShader?: { enabled: boolean; options?: CortanaHologramOptions };
    focusCompany?: boolean;
    musicReactive?: boolean;
    stageYield2D?: boolean;
    stageSuspended?: boolean;
    companionState?: Partial<StageCompanionStateEnums>;
    missionPropActive?: boolean;
    sharedAttentionGaze?: SharedAttentionGazeSignal | null;
    stageEmbodiment?: RendererStageEmbodimentConfig;
  } = {};

  phase1Bridge.onCompanionStateEnums?.((state) => {
    pendingPhase1.companionState = state;
    deps.getStage()?.setCompanionStateEnums?.(state);
  });
  phase1Bridge.onPeripheralCue?.((cue) => {
    if (deps.getSenses()?.handsOff || deps.isAsleep()) return;
    deps.getStage()?.applyPeripheralCue?.(cue);
  });
  phase1Bridge.onSharedAttentionGaze?.((signal) => {
    pendingPhase1.sharedAttentionGaze = signal;
    deps.getStage()?.setSharedAttentionGaze?.(signal);
  });
  phase1Bridge.onStageEmbodimentConfig?.((cfg) => {
    pendingPhase1.stageEmbodiment = cfg;
    const stage = deps.getStage();
    stage?.setOculesicsGazeEnabled?.(cfg.oculesicsGaze);
    if (typeof cfg.ambientRelightingEnabled === "boolean") {
      stage?.setAmbientRelightingEnabled?.(cfg.ambientRelightingEnabled);
    }
    stage?.configureNeuralFaceGesture?.({
      userOptIn: cfg.neuralFaceGesture,
      faceEnabled: cfg.neuralFaceGesture,
      gestureEnabled: cfg.neuralFaceGesture,
      ...(typeof cfg.gpuVramGb === "number" ? { totalVramGb: cfg.gpuVramGb } : {}),
      ...(cfg.gpuFreeVramGb !== undefined ? { freeVramGb: cfg.gpuFreeVramGb } : {}),
      ...(cfg.gpuName !== undefined ? { gpuName: cfg.gpuName } : {}),
      ...(cfg.audio2FaceEndpointUrl !== undefined
        ? { audio2FaceEndpointUrl: cfg.audio2FaceEndpointUrl }
        : {}),
      ...(cfg.gestureEndpointUrl !== undefined
        ? { gestureEndpointUrl: cfg.gestureEndpointUrl }
        : {}),
    });
  });

  const missionRoot = document.getElementById("mission-hud-pill");
  const missionToggle = document.getElementById("mission-hud-toggle") as HTMLButtonElement | null;
  const missionStep = document.getElementById("mission-hud-step");
  const missionControls = document.getElementById("mission-hud-controls");
  const missionPause = document.getElementById("mission-hud-pause") as HTMLButtonElement | null;
  const missionCancel = document.getElementById("mission-hud-cancel") as HTMLButtonElement | null;
  if (missionRoot && missionToggle && missionStep && missionControls && missionPause && missionCancel) {
    const missionHud = createMissionHudController(
      {
        root: missionRoot,
        toggleBtn: missionToggle,
        stepLabel: missionStep,
        controlsWrap: missionControls,
        pauseResumeBtn: missionPause,
        cancelBtn: missionCancel,
      },
      {
        onAction: (action, missionId) => {
          if (typeof phase1Bridge.missionAction === "function") {
            return phase1Bridge.missionAction(action, missionId);
          }
          if (action === "cancel") bridge.interrupt();
        },
        onMissionPropChange: (active) => {
          pendingPhase1.missionPropActive = active;
          deps.getStage()?.setMissionPropActive?.(active);
        },
      },
    );
    deps.setMissionHud(missionHud);
    phase1Bridge.onMissionUpdate?.((update) => {
      missionHud.update(update);
    });
  }

  const liveUndoContainer = document.getElementById("live-undo-chips");
  if (liveUndoContainer) {
    const liveUndoChips = createLiveUndoChipsController(liveUndoContainer, {
      onUndo: async (snapshotId) => {
        if (typeof phase1Bridge.undoSnapshot === "function") {
          return phase1Bridge.undoSnapshot(snapshotId);
        }
        return { ok: false, message: "Undo bridge unavailable." };
      },
      onChange: (count) => {
        deps.syncLiveFooterVisibility();
        if (count > 0) deps.showBalloon();
      },
    });
    deps.setLiveUndoChips(liveUndoChips);
    phase1Bridge.onSnapshotCaptured?.((event) => {
      liveUndoChips.pushSnapshot(event);
    });
  }

  const grantRevokeBtn = document.getElementById("status-grant-revoke") as HTMLButtonElement | null;
  if (grantRevokeBtn) {
    const grantShield = createStatusPillGrantShield(grantRevokeBtn, {
      onRevokeAll: async () => {
        if (typeof phase1Bridge.revokeAllGrants === "function") {
          return phase1Bridge.revokeAllGrants();
        }
        return { ok: false, activeCount: 0, error: "Grant revocation is unavailable." };
      },
      onError: (message) => deps.onError?.(message),
    });
    deps.setGrantShield(grantShield);
    phase1Bridge.onGrantsChanged?.((payload) => {
      grantShield.setActiveCount(payload.activeCount);
    });
  }

  phase1Bridge.onDesktopCursorDirection?.((dir) => {
    deps.getStage()?.setDesktopCursorDirection?.(dir.dx, dir.dy);
  });
  phase1Bridge.onMusicReactiveEnabled?.((enabled) => {
    pendingPhase1.musicReactive = enabled;
    deps.getStage()?.setMusicReactiveEnabled?.(enabled);
  });
  phase1Bridge.onFocusCompanyMode?.((active) => {
    pendingPhase1.focusCompany = active;
    deps.getStage()?.setFocusCompanyMode?.(active);
  });
  phase1Bridge.onHologramShader?.((cfg) => {
    pendingPhase1.hologramShader = cfg;
    deps.setHologramShaderEnabled(cfg.enabled === true);
    deps.syncControlsIsland();
    deps.getStage()?.setHologramShader?.(cfg.enabled, cfg.options);
  });
  phase1Bridge.onStageSuspend?.((suspended) => {
    pendingPhase1.stageSuspended = suspended;
    deps.setStageSuspended(suspended === true);
    deps.syncControlsIsland();
    deps.getStage()?.suspendRender?.(suspended);
  });

  const controlsIslandEl = document.getElementById("controls-island");
  if (controlsIslandEl) {
    const controlsIsland = mountControlsIslandQuickPills(controlsIslandEl, {
      initialState: {
        hologramShader: deps.getHologramShaderEnabled(),
        lightingMood: deps.getStageLightingMood(),
        liveSubtitles: deps.getLiveSubtitlesActive(),
        clickThrough: deps.getClickThrough(),
        antiCheatActive:
          deps.getWebcamPausedReason() === "game-mode" ||
          (deps.isAsleep() && deps.getAsleepFor() !== null),
        yieldedTo2D: deps.getStageYieldedTo2D(),
        suspended: deps.getStageSuspended(),
        handsOff: deps.getSenses()?.handsOff === true,
      },
      onToggleHologramShader: (enabled) => {
        deps.setHologramShaderEnabled(enabled);
        deps.getStage()?.setHologramShader?.(enabled);
        phase1Bridge.setHologramShaderEnabled?.(enabled);
      },
      // Lighting mood is session-only (not persisted to config across reloads).
      onChangeLightingMood: (mood) => {
        deps.setStageLightingMood(mood);
        document.body.dataset["lightingMood"] = mood;
        deps.getStage()?.setLightingMood?.(mood);
      },
      onToggleLiveSubtitles: (enabled) => {
        deps.setLiveSubtitlesActive(enabled);
        if (typeof phase1Bridge.setLiveSubtitlesEnabled === "function") {
          phase1Bridge.setLiveSubtitlesEnabled(enabled);
        } else {
          bridge.openSettings();
        }
      },
    });
    deps.setControlsIsland(controlsIsland);
  }

  bridge.onMicDevicePreference?.((pref) => {
    void voice.selectMicDevice(pref).catch(() => undefined);
  });
  bridge.onCallHushingState?.((state) => {
    if (deps.onCallHushingChange) {
      deps.onCallHushingChange(state);
      return;
    }
    const pill = document.getElementById("status-pill");
    if (!pill) return;
    if (state.active) {
      pill.dataset["callHushing"] = "true";
      pill.title = state.appName ? `You are in a call (${state.appName}), so I stay quiet` : "You are in a call, so I stay quiet";
    } else {
      delete pill.dataset["callHushing"];
      pill.title = "";
    }
  });
  document.getElementById("coach-prev")?.addEventListener("click", () => {
    bridge.coachAction("prev");
  });
  document.getElementById("coach-next")?.addEventListener("click", () => {
    bridge.coachAction("next");
  });
  document.getElementById("coach-stop")?.addEventListener("click", () => {
    bridge.coachAction("stop");
  });

  function onStageYield2D(req: { yield: boolean }): void {
    pendingPhase1.stageYield2D = req.yield;
    deps.setStageYieldedTo2D(req.yield === true);
    deps.setWebcamResourcePressure(req.yield === true);
    deps.syncControlsIsland();
    deps.getStage()?.setWebcamResourcePressure?.(req.yield === true);
  }

  function applyPendingToStage(stage: Stage): void {
    stage.setAudioClock?.(() => voice.currentAudioTime());
    stage.onReachReady?.((targetId) => bridge.reportWorkPresenceReady?.(targetId));
    const requestNeuralLoopback = window.aichan.requestNeuralLoopback;
    if (typeof requestNeuralLoopback === "function") {
      stage.setNeuralLoopbackBridge?.((kind, bodyJson) => requestNeuralLoopback(kind, bodyJson));
    }
    if (pendingPerchTelemetry) stage.setPerchTelemetry(pendingPerchTelemetry);
    if (pendingSubtitlesTelemetry) stage.setSubtitlesTelemetry(pendingSubtitlesTelemetry);
    if (pendingTacticalTelemetry) stage.setTacticalTelemetry(pendingTacticalTelemetry);
    if (pendingWindowsAgentTelemetry) stage.setWindowsAgentTelemetry(pendingWindowsAgentTelemetry);
    if (pendingPluginSandboxTelemetry) stage.setPluginSandboxTelemetry(pendingPluginSandboxTelemetry);
    if (pendingCustomBrainTelemetry) stage.setCustomBrainTelemetry(pendingCustomBrainTelemetry);
    if (pendingPhase1.musicReactive !== undefined) {
      stage.setMusicReactiveEnabled?.(pendingPhase1.musicReactive);
    }
    if (pendingPhase1.focusCompany !== undefined) {
      stage.setFocusCompanyMode?.(pendingPhase1.focusCompany);
    }
    if (pendingPhase1.hologramShader !== undefined) {
      stage.setHologramShader?.(
        pendingPhase1.hologramShader.enabled,
        pendingPhase1.hologramShader.options,
      );
    }
    const lightingMood = deps.getStageLightingMood();
    if (lightingMood !== "studio") {
      stage.setLightingMood?.(lightingMood);
    }
    if (pendingPhase1.stageYield2D === true) {
      stage.setWebcamResourcePressure?.(true);
      void stage.yieldGpuTo2D?.(getBundledYield2DOptions());
    }
    if (pendingPhase1.stageSuspended !== undefined) {
      stage.suspendRender?.(pendingPhase1.stageSuspended);
    }
    if (pendingPhase1.companionState !== undefined) {
      stage.setCompanionStateEnums?.(pendingPhase1.companionState);
    }
    if (pendingPhase1.missionPropActive !== undefined) {
      stage.setMissionPropActive?.(pendingPhase1.missionPropActive);
    }
    if (pendingPhase1.stageEmbodiment !== undefined) {
      stage.setOculesicsGazeEnabled?.(pendingPhase1.stageEmbodiment.oculesicsGaze);
      if (typeof pendingPhase1.stageEmbodiment.ambientRelightingEnabled === "boolean") {
        stage.setAmbientRelightingEnabled?.(pendingPhase1.stageEmbodiment.ambientRelightingEnabled);
      }
      stage.configureNeuralFaceGesture?.({
        userOptIn: pendingPhase1.stageEmbodiment.neuralFaceGesture,
        faceEnabled: pendingPhase1.stageEmbodiment.neuralFaceGesture,
        gestureEnabled: pendingPhase1.stageEmbodiment.neuralFaceGesture,
        ...(typeof pendingPhase1.stageEmbodiment.gpuVramGb === "number"
          ? { totalVramGb: pendingPhase1.stageEmbodiment.gpuVramGb }
          : {}),
        ...(pendingPhase1.stageEmbodiment.gpuFreeVramGb !== undefined
          ? { freeVramGb: pendingPhase1.stageEmbodiment.gpuFreeVramGb }
          : {}),
        ...(pendingPhase1.stageEmbodiment.gpuName !== undefined
          ? { gpuName: pendingPhase1.stageEmbodiment.gpuName }
          : {}),
        ...(pendingPhase1.stageEmbodiment.audio2FaceEndpointUrl !== undefined
          ? { audio2FaceEndpointUrl: pendingPhase1.stageEmbodiment.audio2FaceEndpointUrl }
          : {}),
        ...(pendingPhase1.stageEmbodiment.gestureEndpointUrl !== undefined
          ? { gestureEndpointUrl: pendingPhase1.stageEmbodiment.gestureEndpointUrl }
          : {}),
      });
    }
    if (pendingPhase1.sharedAttentionGaze !== undefined) {
      stage.setSharedAttentionGaze?.(pendingPhase1.sharedAttentionGaze);
    }
    if (deps.getSenses()?.handsOff) {
      stage.setHandsOff?.(true);
    }
    stage.onWebcamStatusChange((status) => {
      const pauseReason = webcamPresence.effectivePauseReason();
      if (webcamPresence.isCameraPipelineDesired() && pauseReason !== null && status.state === "off") {
        webcamPresence.reportStatus({
          enabled: true,
          state: "paused",
          detail: webcamPauseMessage(pauseReason),
          present: false,
          pauseReason,
        });
        return;
      }
      webcamPresence.reportStatus(status);
    });
    stage.onNeuralTelemetryChange?.((telemetry) => {
      window.aichan.reportNeuralTelemetry?.(telemetry);
    });
    if (typeof stage.getNeuralAnimationTelemetry === "function") {
      window.aichan.reportNeuralTelemetry?.(stage.getNeuralAnimationTelemetry());
    }
    stage.setOnMotionClipEnded(() => {
      const stopClipBtn = document.getElementById("emote-stop-clip") as HTMLButtonElement | null;
      const statusEl = document.getElementById("emote-status");
      if (stopClipBtn) stopClipBtn.hidden = true;
      if (statusEl) statusEl.textContent = "Clip finished — returned to idle loop.";
    });
  }

  return {
    applyPendingToStage,
    onStageYield2D,
  };
}

import type { FreeCamera } from "@babylonjs/core/Cameras/freeCamera";
import type { Scene } from "@babylonjs/core/scene";
import type { CharacterStateFrame } from "../../../core/characterState.ts";
import type { HologramTelemetry } from "../../../shared/hologramCamera.ts";
import type {
  CustomBrainDebugTelemetry,
  Mood,
  WebcamPresenceStatus,
} from "../../../shared/ipc.ts";
import {
  DEFAULT_LIVE_SUBTITLES_TELEMETRY,
  type LiveSubtitlesTelemetry,
} from "../../../shared/liveSubtitles.ts";
import {
  createOffTacticalOfficerStatus,
  type TacticalOfficerStatus,
} from "../../../shared/tacticalOfficer.ts";
import {
  createDefaultPluginSandboxPlatformSummary,
  type PluginSandboxPlatformSummary,
} from "../../../shared/wasmPluginSandbox.ts";
import {
  DEFAULT_PERCH_TELEMETRY,
  type PerchTelemetry,
} from "../../../shared/windowPerching.ts";
import {
  createOffWindowsAgentPlatformStatus,
  type WindowsAgentPlatformStatus,
} from "../../../shared/windowsAgentPlatform.ts";
import type { StageCompanionStateEnums } from "../avatarAnimator.ts";
import type { CortanaHologramShaderState, MmdAnimeShaderState } from "../hologramShader.ts";
import type { HologramWebcamDriverStatus } from "../hologramWebcam.ts";
import type {
  NeuralFaceAdapterTelemetry,
  NeuralGestureAdapterTelemetry,
} from "../neuralFaceGestureAdapters.ts";
import type { OculesicsGazeFrame } from "../oculesicsGaze.ts";
import type { MusicReactiveFrame } from "../spatialStage.ts";
import type {
  StageEmbodimentState,
  StageHardwareTier,
  StagePeripheralCueSignal,
  StageRenderLoopStatus,
  StageTransientPropsState,
  StageUnifiedTargetGaze,
  StageWebcamParallax,
  StageYield2DStatus,
} from "./types.ts";

/** Holds cloned non-secret desktop/platform debug telemetry snapshots exposed via `debugSnapshot()`. */
export class StageTelemetryStore {
  perchTelemetry: PerchTelemetry = { ...DEFAULT_PERCH_TELEMETRY };
  private subtitlesTelemetry: LiveSubtitlesTelemetry = { ...DEFAULT_LIVE_SUBTITLES_TELEMETRY };
  private tacticalTelemetry: TacticalOfficerStatus = createOffTacticalOfficerStatus();
  private windowsAgentTelemetry: WindowsAgentPlatformStatus =
    createOffWindowsAgentPlatformStatus();
  private pluginSandboxTelemetry: PluginSandboxPlatformSummary =
    createDefaultPluginSandboxPlatformSummary();
  private customBrainTelemetry: CustomBrainDebugTelemetry | null = null;
  private lastPerchStageX: number | null = null;

  setPerchTelemetry(
    telemetry: PerchTelemetry,
    callbacks: {
      observeVelocity: (velocity: { x: number; y: number }) => void;
      setDockFacingDegTarget: (deg: number) => void;
      injectWindImpulse: (vx: number, vy: number, vz: number) => void;
      stir: () => void;
    },
  ): void {
    const prev = this.perchTelemetry;
    const next: PerchTelemetry = {
      ...telemetry,
      stageRect: telemetry.stageRect ? { ...telemetry.stageRect } : null,
      targetRect: telemetry.targetRect ? { ...telemetry.targetRect } : null,
      activeWindowRect: telemetry.activeWindowRect ? { ...telemetry.activeWindowRect } : null,
    };
    this.perchTelemetry = next;
    callbacks.observeVelocity(next.velocity);

    const active = next.enabled && (next.state === "perched" || next.state === "dodging");
    if (active) {
      if (Number.isFinite(next.facingYawDeg)) {
        callbacks.setDockFacingDegTarget(Math.max(-28, Math.min(28, next.facingYawDeg)));
      }
      if (next.stageRect) {
        if (this.lastPerchStageX !== null) {
          const dx = next.stageRect.x - this.lastPerchStageX;
          if (Math.abs(dx) >= 4) {
            callbacks.injectWindImpulse(Math.max(-1.6, Math.min(1.6, -dx / 140)), 0, 0);
          }
        }
        this.lastPerchStageX = next.stageRect.x;
      }
    } else {
      if (prev.enabled && !next.enabled) {
        callbacks.setDockFacingDegTarget(0);
      }
      this.lastPerchStageX = next.stageRect?.x ?? null;
    }

    if (
      prev.state !== next.state ||
      prev.dodging !== next.dodging ||
      prev.monitorHops !== next.monitorHops ||
      prev.windowSwitches !== next.windowSwitches ||
      Math.abs(prev.dodgeOffsetPx - next.dodgeOffsetPx) >= 2
    ) {
      callbacks.stir();
    }
  }

  getPerchTelemetry(): PerchTelemetry {
    const t = this.perchTelemetry;
    return {
      ...t,
      stageRect: t.stageRect ? { ...t.stageRect } : null,
      targetRect: t.targetRect ? { ...t.targetRect } : null,
      activeWindowRect: t.activeWindowRect ? { ...t.activeWindowRect } : null,
    };
  }

  setSubtitlesTelemetry(telemetry: LiveSubtitlesTelemetry): void {
    this.subtitlesTelemetry = {
      ...telemetry,
      overlayRect: telemetry.overlayRect ? { ...telemetry.overlayRect } : null,
      activeCaptions: telemetry.activeCaptions.map((c) => ({ ...c })),
    };
  }

  getSubtitlesTelemetry(): LiveSubtitlesTelemetry {
    const t = this.subtitlesTelemetry;
    return {
      ...t,
      overlayRect: t.overlayRect ? { ...t.overlayRect } : null,
      activeCaptions: t.activeCaptions.map((c) => ({ ...c })),
    };
  }

  setTacticalTelemetry(status: TacticalOfficerStatus): void {
    this.tacticalTelemetry = {
      ...status,
      combat: { ...status.combat },
      lastCallout: status.lastCallout ? { ...status.lastCallout } : null,
      recentCallouts: status.recentCallouts.map((c) => ({ ...c })),
      sources: {
        eliteDangerous: { ...status.sources.eliteDangerous },
        valveGsi: { ...status.sources.valveGsi },
        simRacing: { ...status.sources.simRacing },
      },
    };
  }

  getTacticalTelemetry(): TacticalOfficerStatus {
    const t = this.tacticalTelemetry;
    return {
      ...t,
      combat: { ...t.combat },
      lastCallout: t.lastCallout ? { ...t.lastCallout } : null,
      recentCallouts: t.recentCallouts.map((c) => ({ ...c })),
      sources: {
        eliteDangerous: { ...t.sources.eliteDangerous },
        valveGsi: { ...t.sources.valveGsi },
        simRacing: { ...t.sources.simRacing },
      },
    };
  }

  setWindowsAgentTelemetry(status: WindowsAgentPlatformStatus): void {
    this.windowsAgentTelemetry = structuredClone(status);
  }

  getWindowsAgentTelemetry(): WindowsAgentPlatformStatus {
    return structuredClone(this.windowsAgentTelemetry);
  }

  setPluginSandboxTelemetry(status: PluginSandboxPlatformSummary): void {
    this.pluginSandboxTelemetry = structuredClone(status);
  }

  getPluginSandboxTelemetry(): PluginSandboxPlatformSummary {
    return structuredClone(this.pluginSandboxTelemetry);
  }

  setCustomBrainTelemetry(
    status: CustomBrainDebugTelemetry,
    onTierChange: (tier: StageHardwareTier) => void,
  ): void {
    this.customBrainTelemetry = structuredClone(status);
    if (status.resolvedVramTier) {
      onTierChange(status.resolvedVramTier);
    }
  }

  getCustomBrainTelemetry(): CustomBrainDebugTelemetry | null {
    return this.customBrainTelemetry ? structuredClone(this.customBrainTelemetry) : null;
  }
}

export function buildStageDebugSnapshotInfo(params: {
  targetCanvas: HTMLCanvasElement;
  camera: FreeCamera;
  scene: Scene;
  eyeGaze: { x: number; y: number };
  gaze: { x: number; y: number };
  workPresence: { reachWeight: number; readyFraction: number; shiftPx: number };
  travel: {
    hipsPitchDeg: number;
    hipsRollDeg: number;
    bodyYawDeg: number;
    liftPx: number;
    opacity: number;
    pad: number;
    typing: number;
  };
  gazeTarget: { x: number; y: number };
  desktopCursorDir: { dx: number; dy: number } | null;
  avatarVisible: boolean;
  mood: Mood;
  thinking: boolean;
  listening: boolean;
  focusCompanyMode: boolean;
  musicReactive: { enabled: boolean; frame: MusicReactiveFrame | null };
  renderLoop: StageRenderLoopStatus;
  oculesics: OculesicsGazeFrame | null;
  unifiedTargetGaze: StageUnifiedTargetGaze | null;
  neuralAdapters: {
    face: NeuralFaceAdapterTelemetry;
    gesture: NeuralGestureAdapterTelemetry;
  };
  lastPeripheralCue: StagePeripheralCueSignal | null;
  bulletPhysicsInitialized: boolean;
  companionState: StageCompanionStateEnums;
  transientProps: StageTransientPropsState;
  embodiment: StageEmbodimentState;
  yield2D: StageYield2DStatus;
  hardwareScalingLevel: number;
  characterState: CharacterStateFrame | null;
  webcamPresence: WebcamPresenceStatus;
  webcamParallax: StageWebcamParallax;
  hologram: HologramTelemetry;
  hologramWebcamDriver: HologramWebcamDriverStatus | null;
  hologramShader: CortanaHologramShaderState;
  mmdAnimeShader: MmdAnimeShaderState;
  telemetryStore: StageTelemetryStore;
}): Record<string, unknown> {
  const { targetCanvas, camera, scene, telemetryStore } = params;
  const winAgent = telemetryStore.getWindowsAgentTelemetry();
  return {
    canvas: [targetCanvas.width, targetCanvas.height],
    cameraPosition: camera.position.asArray(),
    cameraTarget: camera.getTarget().asArray(),
    projectionMatrix: Array.from(camera.getProjectionMatrix().asArray()),
    eyeGaze: [Number(params.eyeGaze.x.toFixed(4)), Number(params.eyeGaze.y.toFixed(4))],
    headGaze: [Number(params.gaze.x.toFixed(4)), Number(params.gaze.y.toFixed(4))],
    workPresence: params.workPresence,
    travel: params.travel,
    gazeTarget: [Number(params.gazeTarget.x.toFixed(4)), Number(params.gazeTarget.y.toFixed(4))],
    desktopCursorDir: params.desktopCursorDir,
    avatarVisible: params.avatarVisible,
    mood: params.mood,
    thinking: params.thinking,
    listening: params.listening,
    focusCompanyMode: params.focusCompanyMode,
    musicReactive: params.musicReactive,
    renderLoop: params.renderLoop,
    oculesics: params.oculesics,
    unifiedTargetGaze: params.unifiedTargetGaze,
    neuralAdapters: params.neuralAdapters,
    lastPeripheralCue: params.lastPeripheralCue,
    bulletPhysicsInitialized: params.bulletPhysicsInitialized,
    companionState: params.companionState,
    transientProps: params.transientProps,
    embodiment: params.embodiment,
    yield2D: params.yield2D,
    hardwareScalingLevel: params.hardwareScalingLevel,
    characterState: params.characterState,
    webcamPresence: params.webcamPresence,
    webcamParallax: params.webcamParallax,
    hologram: params.hologram,
    hologramWebcamDriver: params.hologramWebcamDriver,
    hologramShader: params.hologramShader,
    mmdAnimeShader: params.mmdAnimeShader,
    perch: telemetryStore.getPerchTelemetry(),
    subtitles: telemetryStore.getSubtitlesTelemetry(),
    tacticalOfficer: telemetryStore.getTacticalTelemetry(),
    windowsAgentPlatform: winAgent,
    isolatedWorkspace: winAgent.isolatedWorkspace,
    pluginSandbox: telemetryStore.getPluginSandboxTelemetry(),
    customBrain: telemetryStore.getCustomBrainTelemetry(),
    meshes: scene.meshes.length,
    activeMeshes: scene.getActiveMeshes().length,
    materials: scene.materials.length,
    texturesReady: scene.textures.filter((texture) => texture.isReady()).length,
    textures: scene.textures.length,
    multiMaterials: scene.multiMaterials.length,
    activeCamera: scene.activeCamera?.name ?? null,
    sample: scene.meshes.slice(0, 6).map((mesh) => ({
      name: mesh.name,
      cls: mesh.getClassName(),
      material: mesh.material ? `${mesh.material.getClassName()}:${mesh.material.name}` : null,
      materialReady: mesh.material?.isReady(mesh) ?? null,
      alpha: mesh.material?.alpha ?? null,
      visible: mesh.isVisible,
      enabled: mesh.isEnabled(),
      vertices: mesh.getTotalVertices(),
      subMeshes: mesh.subMeshes?.length ?? 0,
      ready: mesh.isReady(),
      abs: mesh.getAbsolutePosition().asArray(),
    })),
  };
}

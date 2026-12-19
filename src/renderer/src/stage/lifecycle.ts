import type { FreeCamera } from "@babylonjs/core/Cameras/freeCamera";
import type { AbstractEngine } from "@babylonjs/core/Engines/abstractEngine";
import type { Engine } from "@babylonjs/core/Engines/engine";
import { Scene } from "@babylonjs/core/scene";
import { SdefInjector } from "babylon-mmd/esm/Loader/sdefInjector";
import {
  cloneCharacterStateFrame,
  postureHintForCharacterState,
  type CharacterStateFrame,
} from "../../../core/characterState.ts";
import type { Gesture } from "../../../shared/gestures.ts";
import type { ActiveWindowDirection, Mood } from "../../../shared/ipc.ts";
import type { ModelFraming } from "../../../shared/spatialStage.ts";
import type { ProceduralAvatarController } from "../avatarAnimator.ts";
import {
  playSubtleTactileCue,
  type TactileTouchController,
  type WindPhysicsModulator,
} from "../spatialStage.ts";
import {
  createStageGraphicsEngine,
  type CreateStageGraphicsEngineOptions,
  type StageGraphicsBackendStatus,
} from "../stageGraphicsBackend.ts";
import {
  buildAvatarProxyCapsules,
  hitTestAvatarCapsules,
  resolveStageGazeForCharacterState,
  resolveToolActivityChoreography,
} from "./choreography.ts";
import type {
  PmxExpressionKind,
  Rig,
  StageBounds,
  StageCharacterStateApplication,
  StageParalinguisticState,
  ToolChoreographyDirective,
} from "./types.ts";

/** Initializes WebGPU/WebGL2 graphics engine, SDEF override, Babylon Scene, and `#stage-2d` lookup. */
export async function bootstrapStageEngineAndScene(
  canvas: HTMLCanvasElement,
  options: { canvas2d?: HTMLCanvasElement | null } & CreateStageGraphicsEngineOptions = {},
): Promise<{
  canvas2d: HTMLCanvasElement | null;
  engine: AbstractEngine;
  scene: Scene;
  graphicsBackendStatus: StageGraphicsBackendStatus;
  detachGraphicsBackendListeners: () => void;
}> {
  const graphics = await createStageGraphicsEngine(canvas, {
    preferWebGpu: options.preferWebGpu,
    startupGuard: options.startupGuard,
    onFallbackToWebGl2: options.onFallbackToWebGl2,
    navigatorGpu: options.navigatorGpu,
    createWebGpuEngine: options.createWebGpuEngine,
    powerPreference: options.powerPreference,
  });
  const engine = graphics.engine;
  if (graphics.status.activeBackend === "webgl2") {
    SdefInjector.OverrideEngineCreateEffect(engine as Engine);
  }
  const scene = new Scene(engine);
  let resolvedCanvas2d: HTMLCanvasElement | null = options.canvas2d ?? null;
  if (
    !resolvedCanvas2d &&
    typeof document !== "undefined" &&
    typeof document.getElementById === "function"
  ) {
    const found = document.getElementById("stage-2d") as HTMLCanvasElement | null;
    if (found && found !== canvas) resolvedCanvas2d = found;
  }
  if (resolvedCanvas2d === canvas) {
    resolvedCanvas2d = null;
  }
  return {
    canvas2d: resolvedCanvas2d,
    engine,
    scene,
    graphicsBackendStatus: graphics.status,
    detachGraphicsBackendListeners: graphics.detachListeners,
  };
}

/** Detects OS prefers-reduced-motion while guarding against catch-all matchMedia test mocks. */
export function detectReducedMotionPreference(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false;
  try {
    const reduce = window.matchMedia("(prefers-reduced-motion: reduce)");
    const noPref = window.matchMedia("(prefers-reduced-motion: no-preference)");
    return Boolean(reduce?.matches) && !noPref?.matches;
  } catch {
    return false;
  }
}

export function readWindowDevicePixelRatio(): number {
  if (typeof window === "undefined") return 1;
  const raw = (window as { devicePixelRatio?: number }).devicePixelRatio;
  return typeof raw === "number" && Number.isFinite(raw) && raw > 0 ? raw : 1;
}

/** Attaches visibility, window resize, DPR media query, and ResizeObserver listeners with one cleanup. */
export function attachStageViewportListeners(params: {
  canvas: HTMLCanvasElement;
  isDisposed: () => boolean;
  onVisibilityChange: (hidden: boolean) => void;
  onViewportResized: () => void;
}): { initialOccluded: boolean; dispose: () => void } {
  let visibilityCleanup: (() => void) | null = null;
  let resizeCleanup: (() => void) | null = null;
  let dprCleanup: (() => void) | null = null;
  let resizeObserver: ResizeObserver | null = null;
  let initialOccluded = false;

  const watchDpr = (): void => {
    if (dprCleanup) {
      dprCleanup();
      dprCleanup = null;
    }
    if (params.isDisposed() || typeof window === "undefined" || typeof window.matchMedia !== "function") {
      return;
    }
    const dpr = readWindowDevicePixelRatio();
    let mql: MediaQueryList | null = null;
    try {
      mql = window.matchMedia(`(resolution: ${dpr}dppx)`);
    } catch {
      return;
    }
    if (!mql || typeof mql.addEventListener !== "function") return;
    const onDprChange = (): void => {
      if (params.isDisposed()) return;
      params.onViewportResized();
      watchDpr();
    };
    mql.addEventListener("change", onDprChange);
    dprCleanup = () => {
      mql?.removeEventListener?.("change", onDprChange);
    };
  };

  if (typeof document !== "undefined") {
    initialOccluded = document.visibilityState === "hidden";
    if (typeof document.addEventListener === "function") {
      const onVis = (): void => params.onVisibilityChange(document.visibilityState === "hidden");
      document.addEventListener("visibilitychange", onVis);
      visibilityCleanup = () => {
        document.removeEventListener?.("visibilitychange", onVis);
      };
    }
  }

  if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
    const onWindowResize = (): void => {
      if (params.isDisposed()) return;
      params.onViewportResized();
      watchDpr();
    };
    window.addEventListener("resize", onWindowResize);
    resizeCleanup = () => {
      window.removeEventListener?.("resize", onWindowResize);
    };
    watchDpr();
  }

  if (typeof ResizeObserver !== "undefined") {
    resizeObserver = new ResizeObserver(() => {
      params.onViewportResized();
    });
    resizeObserver.observe(params.canvas);
  }

  return {
    initialOccluded,
    dispose: () => {
      visibilityCleanup?.();
      visibilityCleanup = null;
      resizeCleanup?.();
      resizeCleanup = null;
      dprCleanup?.();
      dprCleanup = null;
      resizeObserver?.disconnect();
      resizeObserver = null;
    },
  };
}

/** Wires tactile touch reaction & subtle WebAudio cue handlers onto `TactileTouchController`. */
export function wireStageTouchReactions(params: {
  touch: TactileTouchController;
  wind: WindPhysicsModulator;
  isTouchAudioEnabled: () => boolean;
  setMood: (mood: Mood) => void;
  play: (gesture: Gesture) => void;
  setTouchSquishDeg: (deg: number) => void;
  triggerPmxExpression: (kind: PmxExpressionKind, weight: number, holdMs: number) => void;
  stir: () => void;
}): void {
  params.touch.onReaction((event) => {
    params.setMood(event.mood);
    params.play(event.gesture);
    params.setTouchSquishDeg(event.headSquishDeg);
    if (event.kind === "head-pat") {
      params.triggerPmxExpression("blush", 0.85, 2400);
    } else if (event.kind === "poke" && event.region === "cheek") {
      params.triggerPmxExpression("wink", 0.85, 420);
      params.triggerPmxExpression("blush", 0.65, 1800);
    }
    params.wind.injectImpulse(event.kind === "head-pat" ? 0.45 : -0.35, -0.2, 0.15);
    params.stir();
  });
  params.touch.onAudioCue((cue) => {
    if (params.isTouchAudioEnabled()) playSubtleTactileCue(cue);
  });
}

/**
 * Drives stage gaze, expression, posture, and avatar-hidden fallback cleanly from one
 * authoritative `CharacterStateFrame`.
 */
export function applyCharacterStateFrameToStage(params: {
  frame: CharacterStateFrame;
  prevFrame: CharacterStateFrame | null;
  visible: boolean;
  activeWindowDir: ActiveWindowDirection | null;
  oculesicsEnabled: boolean;
  handsOff: boolean;
  procedural: ProceduralAvatarController;
  fallbackListeners: ReadonlySet<(frame: CharacterStateFrame) => void>;
  setVisible: (visible: boolean) => void;
  setMood: (mood: Mood) => void;
  setThinking: (thinking: boolean) => void;
  setListening: (listening: boolean) => void;
  setParalinguisticTarget: (target: StageParalinguisticState) => void;
  setGazeTarget: (target: { x: number; y: number }) => void;
  play: (gesture: Gesture) => void;
  stir: () => void;
}): { cloned: CharacterStateFrame; application: StageCharacterStateApplication } {
  const prevState = params.prevFrame?.state ?? null;
  const cloned = cloneCharacterStateFrame(params.frame);

  let currentVisible = params.visible;
  if (cloned.avatarVisible !== currentVisible) {
    params.setVisible(cloned.avatarVisible);
    currentVisible = cloned.avatarVisible;
  }

  const gaze = resolveStageGazeForCharacterState(cloned, params.activeWindowDir);
  const postureHint = postureHintForCharacterState(cloned);
  params.setMood(cloned.expression.mood);
  params.setThinking(cloned.state === "thinking");
  params.setListening(cloned.state === "listening");
  params.setParalinguisticTarget({
    leanForward: Math.max(-1, Math.min(1, postureHint.leanForward)),
    headTiltDeg: Math.max(-12, Math.min(12, postureHint.headTiltDeg)),
    energyScale: Math.max(0.6, Math.min(1.6, postureHint.energyScale)),
  });
  params.setGazeTarget({ x: gaze.x, y: gaze.y });
  if (params.oculesicsEnabled && !params.handsOff) {
    if (cloned.gaze.target === "active_window") {
      params.procedural.setSharedAttentionGaze({
        targetKind: "active_window",
        dx: gaze.x,
        dy: gaze.y,
        confidence: 0.8,
      });
    } else {
      params.procedural.setSharedAttentionGaze(null);
    }
  }

  const canvasDriven = currentVisible;
  if (canvasDriven) {
    if (prevState !== cloned.state) {
      switch (cloned.state) {
        case "verified_complete":
          params.play("nod");
          break;
        case "waiting_approval":
        case "listening":
          params.play("perk");
          break;
        case "thinking":
          params.play("think");
          break;
        case "error_alert":
          params.play("shake");
          break;
        case "recap":
          params.play("wave");
          break;
        default:
          break;
      }
    }
    params.stir();
  } else {
    for (const listener of params.fallbackListeners) {
      try {
        listener(cloneCharacterStateFrame(cloned));
      } catch {
        // Isolate fallback listener errors from stage state updates.
      }
    }
  }

  return {
    cloned,
    application: {
      state: cloned.state,
      avatarVisible: currentVisible,
      canvasDriven,
      mood: cloned.expression.mood,
      expression: cloned.expression.expression,
      posture: cloned.expression.posture,
      gazeTarget: cloned.gaze.target,
      gaze,
      voiceCue: cloned.voice.cue,
      prosody: cloned.voice.prosody,
      captionBadge: cloned.caption.badge,
      captionText: currentVisible ? cloned.caption.text : cloned.caption.avatarHiddenFallback,
      avatarHiddenFallback: cloned.caption.avatarHiddenFallback,
    },
  };
}

/** Fast 5-capsule CPU silhouette hit-test (`~0.02 ms`, zero GPU stall). */
export function hitTestStageSilhouette(params: {
  clientX: number;
  clientY: number;
  rig: Rig | null;
  gpuYieldedTo2D: boolean;
  is2DOnlyMode: boolean;
  canvas: HTMLCanvasElement;
  canvas2d: HTMLCanvasElement | null;
  touch: TactileTouchController;
  framing: ModelFraming;
  camera: FreeCamera;
  baseBounds: StageBounds;
  workShiftWorld: number;
}): boolean {
  if (!params.rig && !params.gpuYieldedTo2D) return false;
  const activeCanvas =
    params.is2DOnlyMode && params.canvas2d ? params.canvas2d : params.canvas;
  const rect = activeCanvas.getBoundingClientRect();
  const width = rect.width > 0 ? rect.width : activeCanvas.clientWidth || 280;
  const height = rect.height > 0 ? rect.height : activeCanvas.clientHeight || 430;
  const localX = params.clientX - rect.left;
  const localY = params.clientY - rect.top;
  if (localX < 0 || localY < 0 || localX > width || localY > height) return false;

  if (params.is2DOnlyMode || !params.rig) {
    const nx = localX / width;
    const ny = localY / height;
    return params.touch.hitTest(nx, ny, params.framing) !== "none";
  }

  const vpMatrix = params.camera.getTransformationMatrix().asArray();
  const shifted = {
    ...params.baseBounds,
    centerX: params.baseBounds.centerX + params.workShiftWorld,
  };
  const capsules = buildAvatarProxyCapsules(shifted);
  return hitTestAvatarCapsules(localX, localY, capsules, vpMatrix, width, height).hit;
}

/** Applies semantic tool activity choreography to stage posture, mood, gaze, and gesture. */
export function applyToolActivityChoreographyToStage(params: {
  label: string;
  nowMs: number;
  lastToolChoreographyAtMs: number;
  activeWindowDir: ActiveWindowDirection | null;
  setParalinguisticTarget: (target: StageParalinguisticState) => void;
  setMood: (mood: Mood) => void;
  lookAt: (x: number, y: number) => void;
  play: (gesture: Gesture) => void;
  stir: () => void;
}): { directive: ToolChoreographyDirective; nextLastAtMs: number } {
  const directive = resolveToolActivityChoreography(params.label);
  params.setParalinguisticTarget({
    leanForward: directive.posture.leanForward,
    headTiltDeg: directive.posture.headTiltDeg,
    energyScale: directive.posture.energyScale,
  });
  if (directive.mood) params.setMood(directive.mood);
  if (directive.glanceToActiveWindow) {
    const targetDir = params.activeWindowDir ?? { dx: 0.48, dy: 0.08 };
    params.lookAt(targetDir.dx * 0.8, targetDir.dy * 0.6);
  }
  let nextLastAtMs = params.lastToolChoreographyAtMs;
  if (params.nowMs - params.lastToolChoreographyAtMs >= 1100 || directive.category === "error") {
    nextLastAtMs = params.nowMs;
    params.play(directive.gesture);
  }
  params.stir();
  return { directive, nextLastAtMs };
}

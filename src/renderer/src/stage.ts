import "babylon-mmd/esm/Loader/pmxLoader";
import "babylon-mmd/esm/Loader/pmdLoader";
import "babylon-mmd/esm/Loader/mmdOutlineRenderer";
import "babylon-mmd/esm/Runtime/Animation/mmdRuntimeModelAnimation";

import { FreeCamera } from "@babylonjs/core/Cameras/freeCamera";
import type { AbstractEngine } from "@babylonjs/core/Engines/abstractEngine";
import type { Engine } from "@babylonjs/core/Engines/engine";
import { DirectionalLight } from "@babylonjs/core/Lights/directionalLight";
import { HemisphericLight } from "@babylonjs/core/Lights/hemisphericLight";
import { LoadAssetContainerAsync } from "@babylonjs/core/Loading/sceneLoader";
import type { Material } from "@babylonjs/core/Materials/material";
import { StandardMaterial } from "@babylonjs/core/Materials/standardMaterial";
import { Color3, Color4 } from "@babylonjs/core/Maths/math.color";
import { Matrix, Quaternion, Vector3 } from "@babylonjs/core/Maths/math.vector";
import { VertexBuffer } from "@babylonjs/core/Buffers/buffer";
import { CreateBox } from "@babylonjs/core/Meshes/Builders/boxBuilder";
import { CreateGround } from "@babylonjs/core/Meshes/Builders/groundBuilder";
import { Mesh } from "@babylonjs/core/Meshes/mesh";
import { VertexData } from "@babylonjs/core/Meshes/mesh.vertexData";
import { TransformNode } from "@babylonjs/core/Meshes/transformNode";
import { Scene } from "@babylonjs/core/scene";
import { MmdStandardMaterialBuilder } from "babylon-mmd/esm/Loader/mmdStandardMaterialBuilder";
import { SdefInjector } from "babylon-mmd/esm/Loader/sdefInjector";
import { VmdLoader } from "babylon-mmd/esm/Loader/vmdLoader";
import type { IMmdRuntimeBone } from "babylon-mmd/esm/Runtime/IMmdRuntimeBone";
import type { IMmdRuntimeLinkedBone } from "babylon-mmd/esm/Runtime/IMmdRuntimeLinkedBone";
import type { MmdModel } from "babylon-mmd/esm/Runtime/mmdModel";
import { MmdRuntime } from "babylon-mmd/esm/Runtime/mmdRuntime";
import { MmdStandardMaterialProxy } from "babylon-mmd/esm/Runtime/mmdStandardMaterialProxy";
import { MmdWasmInstanceTypeSPR } from "babylon-mmd/esm/Runtime/Optimized/InstanceType/singlePhysicsRelease";
import { GetMmdWasmInstance } from "babylon-mmd/esm/Runtime/Optimized/mmdWasmInstance";
import { MultiPhysicsRuntime } from "babylon-mmd/esm/Runtime/Optimized/Physics/Bind/Impl/multiPhysicsRuntime";
import { MmdBulletPhysics } from "babylon-mmd/esm/Runtime/Optimized/Physics/mmdBulletPhysics";
import type {
  ActiveWindowDirection,
  CoachOverlayStepState,
  CustomBrainDebugTelemetry,
  Mood,
  StageNeuralAnimationTelemetry,
  WebcamPauseReason,
  WebcamPresenceStatus,
} from "../../shared/ipc.ts";

export type {
  ActiveWindowDirection,
  CoachOverlayStepState,
  StageNeuralAnimationTelemetry,
  WebcamPauseReason,
  WebcamPresenceStatus,
};
import {
  cloneCharacterStateFrame,
  postureHintForCharacterState,
  type CharacterStateFrame,
} from "../../core/characterState.ts";
import {
  computeOffAxisCamera,
  HeadPoseEstimator,
  HologramGazeController,
  NEUTRAL_HEAD_POSE,
  type FrustumAsymmetry,
  type HeadPose,
  type HologramGazeOutput,
  type HologramTelemetry,
} from "../../shared/hologramCamera.ts";

export type { HologramTelemetry };
import {
  DEFAULT_LIVE_SUBTITLES_TELEMETRY,
  type LiveSubtitlesTelemetry,
} from "../../shared/liveSubtitles.ts";
import {
  DEFAULT_PERCH_TELEMETRY,
  type PerchTelemetry,
} from "../../shared/windowPerching.ts";
import {
  createOffTacticalOfficerStatus,
  type TacticalOfficerStatus,
} from "../../shared/tacticalOfficer.ts";
import {
  createOffWindowsAgentPlatformStatus,
  type WindowsAgentPlatformStatus,
} from "../../shared/windowsAgentPlatform.ts";
import {
  createDefaultPluginSandboxPlatformSummary,
  type PluginSandboxPlatformSummary,
} from "../../shared/wasmPluginSandbox.ts";

export type {
  LiveSubtitlesTelemetry,
  PerchTelemetry,
  PluginSandboxPlatformSummary,
  TacticalOfficerStatus,
  WindowsAgentPlatformStatus,
};
import {
  evaluateGestureMotion,
  GESTURES,
  type Gesture,
  type GestureMotionSample,
} from "../../shared/gestures.ts";
import {
  blendAmbientScreenLighting,
  clampModelFraming,
  computeFramedCamera,
  computeTimeOfDayLighting,
  computeWebcamParallaxOffset,
  DEFAULT_MODEL_FRAMING,
  facingYawForEdge,
  PresenceTracker,
  ROOM_SCENE_SPECS,
  type DockEdge,
  type ModelFraming,
  type PresenceUpdate,
  type RoomScenePreset,
  type StageLightingState,
} from "../../shared/spatialStage.ts";
import {
  ScheduledVisemeTimeline,
  VISEME_MORPH_CANDIDATES,
  type ExpressiveCueFrame,
  type VisemeFrame,
  type VisemeWeights,
  type VowelViseme,
} from "../../shared/visemes.ts";
import {
  detectMotionClipFormat,
  evaluateIdleLoop,
  IDLE_LOOP_PROFILES,
  IdleFlourishScheduler,
  inspectVmdHeader,
  resolveEventReaction,
  type AvatarEventKind,
  type AvatarEventReaction,
  type EmoteItem,
  type IdleLoopPreset,
} from "../../shared/avatarMotion.ts";
import type { Avatar2DDriveState, LayeredSpriteRigManifest } from "../../shared/avatar2d.ts";
import {
  acquireDedicated2DContext,
  Canvas2DAvatarRenderer,
  createBrowserImageAssetLoader,
  type BrowserImageLike,
  type Canvas2DContextLike,
} from "./canvas2dStage.ts";
import { getBundledYield2DOptions } from "./bundled2dRig.ts";
import {
  computeEyeHighlightParallax,
  CortanaHologramController,
  MmdAnimeShaderController,
  type CortanaHologramOptions,
  type CortanaHologramShaderState,
  type EyeHighlightParallaxResult,
  type MmdAnimeShaderState,
} from "./hologramShader.ts";
import {
  createStageGraphicsEngine,
  type CreateStageGraphicsEngineOptions,
  type StageGraphicsBackendStatus,
} from "./stageGraphicsBackend.ts";
import type {
  HologramWebcamDriver,
  HologramWebcamDriverStatus,
} from "./hologramWebcam.ts";
import type { FaceTrackingResult } from "./webcamFaceWorker.ts";
import {
  getStageLightingMoodState,
  stageLightingToMtoonUniforms,
  type StageLightingMood,
} from "./stageLighting.ts";
import {
  detectAvatarAssetFormat,
  hasVrmExtension,
  loadGlbFallbackIntoScene,
  loadGltfJsonIntoScene,
  parseDropped2DSpriteManifest,
  type AvatarAssetFormat,
  type LoadedGlbFallbackRig,
} from "./glbFallbackLoader.ts";
import {
  MusicReactiveController,
  playSubtleTactileCue,
  StrictFrameRateLimiter,
  TactileSittingController,
  TactileTouchController,
  WindPhysicsModulator,
  type HighRefreshPacingDecision,
  type MusicReactiveConfig,
  type MusicReactiveFrame,
  type SittingMode,
  type SittingPlacement,
  type SittingUpdateInput,
  type StageFpsCap,
  type TouchAudioCue,
  type TouchReactionEvent,
  type TouchRegion,
  type WindPhysicsConfig,
} from "./spatialStage.ts";
import { loadVrmIntoScene, type LoadedVrmRig } from "./vrmLoader.ts";
import { createCanvas2DLayer, StageLayerManager, type StageLayer } from "./stageLayers.ts";
import { VrmaStageBridge } from "./vrmaStageBridge.ts";
import {
  armBones,
  armForSide,
  AvatarReach,
  blendArmPose,
  canvasToWorldOnPlane,
  fingerBones,
  fingerCurlRotation,
  HOVER_HAND_POSE,
  projectedLength,
  REACH_READY_FRACTION,
  REACH_SHIFT_MAX_PX,
  worldToCanvas,
  type ArmSide,
  type FingerPose,
  type ReachBoneFrame,
  type ReachFrame,
} from "./avatarReach.ts";
import { TRAVEL_IDLE_FRAME, TravelChoreography, type TravelFrame } from "./avatarTravel.ts";
import {
  LOOK_AT_USER_TAIL_MS,
  type StageReachGeometry,
  type StageWorkPresence,
} from "../../shared/workPresence.ts";
import {
  computeCompanionStateModulation,
  computeSeatedAndPeekBones,
  DEFAULT_STAGE_COMPANION_STATE,
  ProceduralAvatarController,
  sanitizeCompanionStateEnums,
  STAGE_COMPANION_ENERGIES,
  STAGE_COMPANION_MOODS,
  STAGE_COMPANION_TRUST_TIERS,
  type CompanionMicroBlendshapes,
  type StageCompanionEnergy,
  type StageCompanionMood,
  type StageCompanionStateEnums,
  type StageCompanionTrustTier,
} from "./avatarAnimator.ts";
import {
  Audio2Face3DAdapter,
  StreamingCoSpeechGestureAdapter,
  type Audio2Face3DFrame,
  type Audio2FaceEmotionVector,
  type CoSpeechProsodyInput,
  type NeuralAdapterEligibilityOptions,
  type NeuralFaceAdapterTelemetry,
  type NeuralGestureAdapterTelemetry,
  type NeuralGestureEngineId,
  type NeuralUpperBodyPoseDeltaFrame,
} from "./neuralFaceGestureAdapters.ts";
import {
  OculesicsGazeController,
  type OculesicsConversationState,
  type OculesicsGazeFrame,
  type SharedAttentionGazeSignal,
  type SharedAttentionGazeTargetKind,
} from "./oculesicsGaze.ts";
import { ProsodyChoreographyController, type ProsodyChoreographyTelemetry } from "./prosodyChoreography.ts";
import {
  computeComposedIgnoreMouseEvents,
  type ClickThroughArbitrationInput,
  type ClickThroughArbitrationResult,
} from "./conversation.ts";

/** Strictly geometry-and-enum-only unified target gaze payload for `Stage`. */
export interface StageUnifiedTargetGaze {
  bindingId: string | null;
  targetKind: SharedAttentionGazeTargetKind;
  dx: number;
  dy: number;
  confidence: number;
  holdSec?: number;
  taskRevision?: number;
  requestRevision?: number;
  /** Optional sanitized non-PII short target tag (e.g., `"Server target"`). */
  targetLabel?: string;
}

export {
  computeComposedIgnoreMouseEvents,
  GESTURES,
  evaluateGestureMotion,
  STAGE_COMPANION_ENERGIES,
  STAGE_COMPANION_MOODS,
  STAGE_COMPANION_TRUST_TIERS,
  type ClickThroughArbitrationInput,
  type ClickThroughArbitrationResult,
  type CompanionMicroBlendshapes,
  type CortanaHologramOptions,
  type CortanaHologramShaderState,
  type EyeHighlightParallaxResult,
  type Gesture,
  type GestureMotionSample,
  type HighRefreshPacingDecision,
  type StageCompanionEnergy,
  type StageCompanionMood,
  type StageCompanionStateEnums,
  type StageCompanionTrustTier,
  type StageGraphicsBackendStatus,
  type StageLightingMood,
};

// --- Semantic Speech & Tool Choreography (`A-4`, 0 extra LLM tokens) --------

export interface ToolChoreographyDirective {
  category: "reading" | "working" | "error";
  gesture: Gesture;
  mood?: Mood;
  glanceToActiveWindow: boolean;
  posture: {
    leanForward: number;
    headTiltDeg: number;
    energyScale: number;
  };
}

const TOOL_ERROR_RE = /\b(?:fail(?:ed|ure)?|error|denied|refused|blocked|timeout|timed out|abort(?:ed)?)\b/i;
const TOOL_READ_RE =
  /\b(?:read(?:ing)?|search(?:ing)?|look(?:ing)?|find(?:ing)?|check(?:ing)?|inspect(?:ing)?|brows(?:e|ing)|fetch(?:ing)?|list(?:ing)?|recall(?:ing)?|scan(?:ning)?|view(?:ing)?|screen|calendar|agenda|email|mail|weather|news|memory|doc|pdf|grep|status|diff)\b/i;

/**
 * Deterministic zero-LLM mapping from `BrainEvent` tool `activity` labels to contextual
 * holo-console / active-window poses, glances, and micro-gestures.
 */
export function resolveToolActivityChoreography(label: string): ToolChoreographyDirective {
  const clean = label.trim();
  if (TOOL_ERROR_RE.test(clean)) {
    return {
      category: "error",
      gesture: "shrug",
      mood: "worried",
      glanceToActiveWindow: false,
      posture: { leanForward: -0.1, headTiltDeg: -5.5, energyScale: 0.88 },
    };
  }
  if (TOOL_READ_RE.test(clean)) {
    return {
      category: "reading",
      gesture: "think",
      glanceToActiveWindow: true,
      posture: { leanForward: 0.28, headTiltDeg: 4.5, energyScale: 1.02 },
    };
  }
  return {
    category: "working",
    gesture: "point",
    glanceToActiveWindow: true,
    posture: { leanForward: 0.36, headTiltDeg: -2.5, energyScale: 1.08 },
  };
}

export interface SpeechBeatEvent {
  kind: "question" | "exclamation" | "emphasis";
  gesture: Gesture;
  headTiltDeg: number;
  eyebrowRaise: number;
}

/**
 * Zero-LLM incremental punctuation & emphasis beat detector for streaming text deltas.
 * Rate-limited by cooldown so speech gestures stay organic and calm.
 */
export class SpeechBeatDetector {
  private buffer = "";
  private lastBeatAtMs = -Infinity;
  private readonly cooldownMs: number;

  constructor(cooldownMs = 1800) {
    this.cooldownMs = Math.max(250, cooldownMs);
  }

  reset(): void {
    this.buffer = "";
    this.lastBeatAtMs = -Infinity;
  }

  push(delta: string, nowMs = performance.now()): SpeechBeatEvent | null {
    if (!delta) return null;
    this.buffer = (this.buffer + delta).slice(-160);
    if (nowMs - this.lastBeatAtMs < this.cooldownMs) return null;

    let beat: SpeechBeatEvent | null = null;
    if (/\?\s*$/.test(this.buffer)) {
      beat = { kind: "question", gesture: "think", headTiltDeg: 5.5, eyebrowRaise: 0.35 };
    } else if (/!\s*$/.test(this.buffer)) {
      beat = { kind: "exclamation", gesture: "perk", headTiltDeg: -2.0, eyebrowRaise: 0.45 };
    } else if (/\*\*[^*\n]{2,48}\*\*/.test(this.buffer) || /(?:\.\.\.|…|—)\s*$/.test(this.buffer)) {
      beat = { kind: "emphasis", gesture: "nod", headTiltDeg: 2.5, eyebrowRaise: 0.24 };
    }

    if (beat) {
      this.lastBeatAtMs = nowMs;
      this.buffer = "";
    }
    return beat;
  }
}

export interface StagePeripheralCueSignal {
  thoughtId: string;
  cue: "head_tilt" | "brow_raise" | "terminal_glance" | "hologram_tint";
  targetHint: "none" | "viewer" | "active_window" | "terminal";
  intensity: number;
  atMs: number;
}

const VALID_SHARED_ATTENTION_TARGET_KINDS: ReadonlySet<string> = new Set([
  "none",
  "viewer",
  "active_window",
  "text_caret",
  "failing_terminal",
]);

const VALID_PERIPHERAL_CUE_KINDS: ReadonlySet<string> = new Set([
  "head_tilt",
  "brow_raise",
  "terminal_glance",
  "hologram_tint",
]);

const VALID_PERIPHERAL_TARGET_HINTS: ReadonlySet<string> = new Set([
  "none",
  "viewer",
  "active_window",
  "terminal",
]);

export interface StageRenderLoopStatus {
  visible: boolean;
  occluded: boolean;
  suspended: boolean;
  gpuYieldedTo2D: boolean;
  is2DOnly: boolean;
  physicsPaused: boolean;
  bulletPhysicsInitialized: boolean;
  focusCompanyMode: boolean;
  sleep: number;
  currentBlink: number;
  webglRenderCount: number;
  twoDRenderCount: number;
  rafScheduled: boolean;
  paceTimerActive: boolean;
  idleSettled: boolean;
  recommendedRenderHz: 0 | 60;
}

export interface StageTransientPropInfo {
  active: boolean;
  triangles: number;
  drawCalls: number;
}

export interface StageTransientPropsState {
  datapad: StageTransientPropInfo;
  halo: StageTransientPropInfo & { mode: "none" | "focus" | "beat-drop" };
  reducedMotion: boolean;
}

export interface StageEmbodimentState {
  seatedBlend: number;
  edgePeekBlend: number;
  edgePeekSide: "left" | "right";
  companionState: StageCompanionStateEnums;
  microBlendshapes: CompanionMicroBlendshapes;
  lastWinkSide: "left" | "right" | null;
  bulletPhysicsInitialized: boolean;
  clipLayeredGazeActive: boolean;
  transientProps: StageTransientPropsState;
}

export interface StageCharacterStateApplication {
  state: CharacterStateFrame["state"];
  avatarVisible: boolean;
  canvasDriven: boolean;
  mood: Mood;
  expression: string;
  posture: CharacterStateFrame["expression"]["posture"];
  gazeTarget: CharacterStateFrame["gaze"]["target"];
  gaze: { x: number; y: number };
  voiceCue: CharacterStateFrame["voice"]["cue"];
  prosody: CharacterStateFrame["voice"]["prosody"];
  captionBadge: string;
  captionText: string;
  avatarHiddenFallback: string;
}

/**
 * Deterministic gaze target coordinates in `[-1, 1]` driven by an authoritative
 * `CharacterStateFrame` (incorporating geometry-only `activeWindowDir` when looking at work).
 */
export function resolveStageGazeForCharacterState(
  frame: CharacterStateFrame,
  activeWindowDir: ActiveWindowDirection | null = null,
): { x: number; y: number } {
  const clamp = (value: number): number => Math.max(-1, Math.min(1, value));
  const w = Math.max(0, Math.min(1, Number.isFinite(frame.gaze.weight) ? frame.gaze.weight : 1));
  switch (frame.gaze.target) {
    case "user":
      return { x: 0, y: Number((0.08 * w).toFixed(4)) };
    case "active_window":
      if (activeWindowDir) {
        return {
          x: Number(clamp(activeWindowDir.dx * 0.85 * w).toFixed(4)),
          y: Number(clamp(activeWindowDir.dy * 0.65 * w).toFixed(4)),
        };
      }
      return { x: Number((0.42 * w).toFixed(4)), y: Number((0.05 * w).toFixed(4)) };
    case "approval_card":
      return { x: Number((-0.48 * w).toFixed(4)), y: Number((-0.18 * w).toFixed(4)) };
    case "alert":
      return { x: 0, y: Number((0.24 * w).toFixed(4)) };
    case "down_thinking":
      return { x: Number((0.24 * w).toFixed(4)), y: Number((-0.38 * w).toFixed(4)) };
  }
}

/**
 * Face shapes for each mood, using the standard MMD morph names. Each slot lists
 * alternatives in order of preference, because models do not all carry the same set.
 */
const MOOD_FACES: Record<Mood, readonly (readonly [names: readonly string[], weight: number])[]> = {
  neutral: [],
  happy: [
    [["口角上げ", "にっこり", "にこり口", "happy"], 0.7],
    [["にこり", "relaxed"], 0.5],
    [["笑い", "なごみ"], 0.3],
  ],
  excited: [
    [["ワ", "わ", "あ２", "お1", "あ", "happy"], 0.6],
    [["にこり", "surprised"], 0.55],
    [["上"], 0.3],
  ],
  thinking: [
    [["真面目", "relaxed"], 0.45],
    [["ん", "う", "ou"], 0.4],
    [["じと目"], 0.25],
  ],
  surprised: [
    [["びっくり", "surprised"], 0.85],
    [["上"], 0.6],
    [["お", "□", "oh"], 0.55],
  ],
  worried: [
    [["困る", "sad"], 0.8],
    [["口角下げ", "∧"], 0.5],
  ],
  smug: [
    [["にやり", "にやり２", "口角上げ", "happy"], 0.65],
    [["じと目", "relaxed"], 0.4],
    [["真面目"], 0.3],
  ],
  sad: [
    [["困る", "sad"], 0.7],
    [["口角下げ", "∧"], 0.7],
    [["下"], 0.3],
    [["まばたき", "blink"], 0.2],
  ],
};

const BLINK_MORPHS = ["まばたき", "blink"] as const;
const BROW_UP_MORPHS = ["上", "眉上", "surprised"] as const;
const SURPRISE_MORPHS = ["びっくり", "びっくり1", "surprised"] as const;
const SMILE_CUE_MORPHS = ["にこり", "笑い", "口角上げ", "happy"] as const;

/** Bundled PMX & VRM expressive morph candidates (`A-2`: blush, wink, halo). */
export const PMX_EXPRESSION_MORPHS = {
  blush: ["照れ", "赤面", "ほっぺ", "blush"],
  wink: ["ウィンク", "ウィンク２", "ウィンク右", "wink"],
  halo: ["ヘイロー", "halo"],
} as const;

const WINK_LEFT_MORPHS = ["WinkL", "winkL", "blinkLeft", "eyeBlinkLeft", "ウィンク", "ウィンク２"] as const;
const WINK_RIGHT_MORPHS = ["WinkR", "winkR", "blinkRight", "eyeBlinkRight", "ウィンク右", "ｳｨﾝｸ２右"] as const;

const ARKIT_MICRO_BLENDSHAPE_CANDIDATES = {
  eyeSquint: ["eyeSquint"] as const,
  eyeSquintLeft: ["eyeSquintLeft"] as const,
  eyeSquintRight: ["eyeSquintRight"] as const,
  browInnerUp: ["browInnerUp"] as const,
  mouthSmileLeft: ["mouthSmileLeft"] as const,
  mouthSmileRight: ["mouthSmileRight"] as const,
  cheekPuff: ["cheekPuff"] as const,
} as const;

export type PmxExpressionKind = keyof typeof PMX_EXPRESSION_MORPHS;

// --- 5-Capsule CPU Silhouette Hit-Testing & Composed Click-Through (`A-3a`) ---

export interface AvatarProxyCapsule {
  name: "head" | "torso" | "leftArm" | "rightArm" | "lowerBody";
  ax: number;
  ay: number;
  az: number;
  bx: number;
  by: number;
  bz: number;
  radius: number;
}

/**
 * Builds 5 low-cost world-space proxy capsules covering head, torso, both arms, and lower body
 * (`~0.02 ms` CPU projection, ZERO synchronous WebGL `readPixels()` calls).
 */
export function buildAvatarProxyCapsules(bounds: {
  centerX: number;
  centerY: number;
  height: number;
}): AvatarProxyCapsule[] {
  const h = Math.max(1, Number.isFinite(bounds.height) ? bounds.height : 20);
  const cx = Number.isFinite(bounds.centerX) ? bounds.centerX : 0;
  const bottom = (Number.isFinite(bounds.centerY) ? bounds.centerY : h * 0.5) - h * 0.5;
  return [
    {
      name: "head",
      ax: cx,
      ay: bottom + h * 0.81,
      az: 0,
      bx: cx,
      by: bottom + h * 0.96,
      bz: 0,
      radius: h * 0.13,
    },
    {
      name: "torso",
      ax: cx,
      ay: bottom + h * 0.44,
      az: 0,
      bx: cx,
      by: bottom + h * 0.78,
      bz: 0,
      radius: h * 0.16,
    },
    {
      name: "leftArm",
      ax: cx - h * 0.15,
      ay: bottom + h * 0.74,
      az: 0,
      bx: cx - h * 0.27,
      by: bottom + h * 0.42,
      bz: 0,
      radius: h * 0.085,
    },
    {
      name: "rightArm",
      ax: cx + h * 0.15,
      ay: bottom + h * 0.74,
      az: 0,
      bx: cx + h * 0.27,
      by: bottom + h * 0.42,
      bz: 0,
      radius: h * 0.085,
    },
    {
      name: "lowerBody",
      ax: cx,
      ay: bottom + h * 0.04,
      az: 0,
      bx: cx,
      by: bottom + h * 0.46,
      bz: 0,
      radius: h * 0.2,
    },
  ];
}

/** Projects a 3D world point through a row-major 4x4 Babylon View-Projection matrix into 2D viewport px. */
export function projectWorldPointToViewport(
  x: number,
  y: number,
  z: number,
  vpMatrix: ArrayLike<number>,
  width: number,
  height: number,
): { x: number; y: number; clipW: number } | null {
  if (vpMatrix.length < 16 || width <= 0 || height <= 0) return null;
  const m0 = vpMatrix[0] ?? 0;
  const m1 = vpMatrix[1] ?? 0;
  const m3 = vpMatrix[3] ?? 0;
  const m4 = vpMatrix[4] ?? 0;
  const m5 = vpMatrix[5] ?? 0;
  const m7 = vpMatrix[7] ?? 0;
  const m8 = vpMatrix[8] ?? 0;
  const m9 = vpMatrix[9] ?? 0;
  const m11 = vpMatrix[11] ?? 0;
  const m12 = vpMatrix[12] ?? 0;
  const m13 = vpMatrix[13] ?? 0;
  const m15 = vpMatrix[15] ?? 1;

  const clipX = x * m0 + y * m4 + z * m8 + m12;
  const clipY = x * m1 + y * m5 + z * m9 + m13;
  const clipW = x * m3 + y * m7 + z * m11 + m15;
  if (!Number.isFinite(clipW) || Math.abs(clipW) < 1e-5) return null;

  const ndcX = clipX / clipW;
  const ndcY = clipY / clipW;
  return {
    x: (ndcX * 0.5 + 0.5) * width,
    y: (0.5 - ndcY * 0.5) * height,
    clipW,
  };
}

function pointToSegmentDistSq2D(
  px: number,
  py: number,
  ax: number,
  ay: number,
  bx: number,
  by: number,
): number {
  const vx = bx - ax;
  const vy = by - ay;
  const lenSq = vx * vx + vy * vy;
  if (lenSq <= 1e-8) {
    const dx = px - ax;
    const dy = py - ay;
    return dx * dx + dy * dy;
  }
  const t = Math.max(0, Math.min(1, ((px - ax) * vx + (py - ay) * vy) / lenSq));
  const cx = ax + t * vx;
  const cy = ay + t * vy;
  const dx = px - cx;
  const dy = py - cy;
  return dx * dx + dy * dy;
}

/**
 * Pure CPU 5-capsule silhouette hit-test (`~0.02 ms`, zero GPU stall / zero `readPixels()`).
 * Projects each capsule's axis and world radius through the camera View-Projection matrix.
 */
export function hitTestAvatarCapsules(
  px: number,
  py: number,
  capsules: readonly AvatarProxyCapsule[],
  vpMatrix: ArrayLike<number>,
  width: number,
  height: number,
): { hit: boolean; capsule: AvatarProxyCapsule["name"] | null } {
  if (!Number.isFinite(px) || !Number.isFinite(py) || width <= 0 || height <= 0) {
    return { hit: false, capsule: null };
  }
  for (const cap of capsules) {
    const a = projectWorldPointToViewport(cap.ax, cap.ay, cap.az, vpMatrix, width, height);
    const b = projectWorldPointToViewport(cap.bx, cap.by, cap.bz, vpMatrix, width, height);
    if (!a || !b) continue;
    const midX = (cap.ax + cap.bx) * 0.5;
    const midY = (cap.ay + cap.by) * 0.5;
    const midZ = (cap.az + cap.bz) * 0.5;
    const center = projectWorldPointToViewport(midX, midY, midZ, vpMatrix, width, height);
    const edge = projectWorldPointToViewport(
      midX + cap.radius,
      midY,
      midZ,
      vpMatrix,
      width,
      height,
    );
    const rPx =
      center && edge
        ? Math.max(8, Math.hypot(edge.x - center.x, edge.y - center.y))
        : Math.max(10, Math.min(width, height) * 0.1);
    const distSq = pointToSegmentDistSq2D(px, py, a.x, a.y, b.x, b.y);
    if (distSq <= rPx * rPx) {
      return { hit: true, capsule: cap.name };
    }
  }
  return { hit: false, capsule: null };
}

const VRM_VISEME_CANDIDATES: Record<VowelViseme, readonly string[]> = {
  A: ["aa", ...VISEME_MORPH_CANDIDATES.A],
  I: ["ih", ...VISEME_MORPH_CANDIDATES.I],
  U: ["ou", ...VISEME_MORPH_CANDIDATES.U],
  E: ["ee", ...VISEME_MORPH_CANDIDATES.E],
  O: ["oh", ...VISEME_MORPH_CANDIDATES.O],
};

/** After something happens she stays at the lively rate this long, so easing finishes smoothly. */
const LIVELY_FOR_MS = 2500;
/** Looking at him: straight out of the screen at the camera, a little up (gaze y is up). */
const LOOK_AT_USER_UP = 0.05;

const TALK_MORPHS = ["あ", "aa", "a", "A", "jawOpen", "mouthOpen"] as const;
const DEG = Math.PI / 180;
/** Her feet trail more than this in flight: MMD leg IK is off so her legs can move. */
const FLIGHT_IK_OFF_DEG = 0.5;

/** Moves a value toward its target at a rate that does not depend on the frame rate. */
function approach(current: number, target: number, perSecond: number, dt: number): number {
  return current + (target - current) * (1 - Math.exp(-perSecond * dt));
}

export const RIG_BONE_KEYS = [
  "hips",
  "upper",
  "neck",
  "head",
  "eyes",
  "leftEye",
  "rightEye",
  "leftShoulder",
  "rightShoulder",
  "leftArm",
  "rightArm",
  "leftElbow",
  "rightElbow",
  "leftHand",
  "rightHand",
  "leftUpperLeg",
  "rightUpperLeg",
  "leftLowerLeg",
  "rightLowerLeg",
  "leftFoot",
  "rightFoot",
] as const;

export type RigBoneKey = (typeof RIG_BONE_KEYS)[number];

interface Rig {
  readonly kind: "mmd" | "vrm" | "glb" | "sprite2d";
  readonly mmdModel?: MmdModel;
  readonly vrmRig?: LoadedVrmRig;
  readonly glbRig?: LoadedGlbFallbackRig;
  readonly sprite2dRenderer?: Canvas2DAvatarRenderer;
  morphNames: ReadonlySet<string>;
  talkMorph: string | null;
  visemeMorphs: Record<VowelViseme, string | null>;
  visemeWeights: VisemeWeights;
  setMorphWeight(name: string, weight: number): void;
  setBoneRotation(bone: RigBoneKey, rotation: Quaternion): void;
  multiplyBoneRotation?(bone: RigBoneKey, delta: Quaternion): void;
  stepPhysics(dt: number, windForce?: readonly [number, number, number]): void;
  /** Everything the loader created for this model, so it can all be released together. */
  dispose(): void;
  /** Morph weights currently applied for the mood, eased toward their targets. */
  face: Map<string, number>;
  // Arm reach (avatarReach.ts), in model space with rest rotations composed out; MMD and VRM only.
  /** A bone's origin now and the frame its pose rotation turns in (its parent's). */
  getBoneWorld?(bone: RigBoneKey): ReachBoneFrame | null;
  /** Rest offset to the child arm bone: arm to elbow, elbow to wrist. */
  getBoneRestDir?(bone: RigBoneKey): Vector3 | null;
  /** A bone's rest origin, so reach geometry is known before the first frame poses her. */
  getBoneRestPosition?(bone: RigBoneKey): Vector3 | null;
  /** Model space to the scene, with the model root's sideways shift. */
  getModelToWorld?(): Matrix | null;
  /** Finger curls 0..1 on one hand. */
  setFingerPose?(side: ArmSide, pose: FingerPose): void;
}

type ReachAccess = Required<
  Pick<
    Rig,
    "getBoneWorld" | "getBoneRestDir" | "getBoneRestPosition" | "getModelToWorld" | "setFingerPose"
  >
>;
const REACH_KEYS = [
  "leftArm",
  "rightArm",
  "leftElbow",
  "rightElbow",
  "leftHand",
  "rightHand",
  "head",
] as const;
const REACH_CHILD: Partial<Record<RigBoneKey, RigBoneKey>> = {
  leftArm: "leftElbow",
  rightArm: "rightElbow",
  leftElbow: "leftHand",
  rightElbow: "rightHand",
};

/** Where something wants her eyes (x right, y up, -1..1) and how strongly, 0..1. */
interface GazeLayer {
  x: number;
  y: number;
  w: number;
}

/** `base` moved toward each layer by its weight on one axis, lowest first: the last has the say. */
function towardGaze(base: number, layers: readonly (GazeLayer | null)[], axis: "x" | "y"): number {
  let at = base;
  for (const layer of layers) if (layer) at += (layer[axis] - at) * layer.w;
  return at;
}

/** MMD: babylon-mmd bone world matrices are model space, and PMX rest rotations are identity. */
function mmdReachAccess(
  model: MmdModel,
  linked: Record<RigBoneKey, IMmdRuntimeLinkedBone | null>,
): ReachAccess {
  const bones = new Map<RigBoneKey, IMmdRuntimeBone>();
  for (const key of REACH_KEYS) {
    const found = model.runtimeBones.find(
      (b) => linked[key] !== null && b.linkedBone === linked[key],
    );
    if (found) bones.set(key, found);
  }
  const rest = new Map<RigBoneKey, Vector3>();
  for (const [key, bone] of bones) {
    const at = Vector3.Zero();
    for (let b: IMmdRuntimeBone | null = bone; b; b = b.parentBone) {
      at.addInPlace(b.linkedBone.getRestMatrix().getTranslation());
    }
    rest.set(key, at);
  }
  const byName = new Map(model.runtimeBones.map((b) => [b.name, b.linkedBone] as const));
  const hand = (side: ArmSide): { bone: IMmdRuntimeLinkedBone; kind: keyof FingerPose }[] =>
    fingerBones("mmd", side).flatMap(({ name, kind }) => {
      const bone = byName.get(name);
      return bone ? [{ bone, kind }] : [];
    });
  const hands = { left: hand("left"), right: hand("right") };
  const scratch = new Matrix();
  return {
    getBoneWorld: (key) => {
      const bone = bones.get(key);
      if (!bone) return null;
      const rotation = Quaternion.Identity();
      bone.parentBone?.getWorldMatrixToRef(scratch).decompose(undefined, rotation);
      return { position: bone.getWorldTranslationToRef(new Vector3()), rotation };
    },
    getBoneRestDir: (key) => {
      const from = rest.get(key);
      const child = REACH_CHILD[key];
      const to = child ? rest.get(child) : undefined;
      return from && to ? to.subtract(from) : null;
    },
    getBoneRestPosition: (key) => rest.get(key)?.clone() ?? null,
    getModelToWorld: () => model.mesh.computeWorldMatrix(true),
    setFingerPose: (side, pose) => {
      for (const { bone, kind } of hands[side]) {
        bone.rotationQuaternion = fingerCurlRotation(side, pose[kind], kind);
      }
    },
  };
}

/** VRM: root-local space (the root mirrors Z, so nothing is composed in the scene's space). */
function vrmReachAccess(
  vrmRig: LoadedVrmRig,
  boneMap: Record<RigBoneKey, readonly string[]>,
): ReachAccess {
  const node = (key: RigBoneKey): TransformNode | null => {
    const name = boneMap[key].find((b) => vrmRig.humanNodes.has(b));
    return name ? (vrmRig.humanNodes.get(name) ?? null) : null;
  };
  const parentOf = (tn: TransformNode): TransformNode | null =>
    tn.parent instanceof TransformNode && tn.parent !== vrmRig.root ? tn.parent : null;
  const frameOf = (tn: TransformNode): { position: Vector3; rotation: Quaternion } => {
    const local = (n: TransformNode): Matrix =>
      Matrix.Compose(n.scaling, n.rotationQuaternion ?? Quaternion.Identity(), n.position);
    let m = local(tn);
    for (let p = parentOf(tn); p; p = parentOf(p)) m = m.multiply(local(p));
    const position = new Vector3();
    const rotation = new Quaternion();
    m.decompose(undefined, rotation, position);
    return { position, rotation };
  };
  // Taken at mount, while every bone is still at rest.
  const rest = new Map<TransformNode, { position: Vector3; rotation: Quaternion }>();
  for (const key of REACH_KEYS) {
    const tn = node(key);
    const parent = tn ? parentOf(tn) : null;
    if (tn) rest.set(tn, frameOf(tn));
    if (parent) rest.set(parent, frameOf(parent));
  }
  const restOf = (
    key: RigBoneKey | undefined,
  ): { position: Vector3; rotation: Quaternion } | null => {
    const tn = key ? node(key) : null;
    return tn ? (rest.get(tn) ?? null) : null;
  };
  return {
    getBoneWorld: (key) => {
      const tn = node(key);
      const own = restOf(key);
      if (!tn || !own) return null;
      // The parent's frame with its rest rotation taken out (identity at rest).
      const parent = parentOf(tn);
      const parentRest = parent ? rest.get(parent) : undefined;
      const rotation =
        parent && parentRest
          ? frameOf(parent).rotation.multiply(Quaternion.Inverse(parentRest.rotation))
          : Quaternion.Identity();
      return { position: frameOf(tn).position, rotation, restRotation: own.rotation.clone() };
    },
    getBoneRestDir: (key) => {
      const from = restOf(key);
      const to = restOf(REACH_CHILD[key]);
      return from && to ? to.position.subtract(from.position) : null;
    },
    getBoneRestPosition: (key) => restOf(key)?.position.clone() ?? null,
    getModelToWorld: () => vrmRig.root.computeWorldMatrix(true),
    setFingerPose: (side, pose) => {
      for (const { name, kind } of fingerBones("vrm", side)) {
        if (vrmRig.humanNodes.has(name)) {
          vrmRig.setBoneLocalRotation(name, fingerCurlRotation(side, pose[kind], kind));
        }
      }
    },
  };
}

/**
 * Builds a single-draw-call flat annular halo ring (`segments * 2` triangles; 24 segments = 48 tris,
 * well below the 150-triangle transient prop budget) using Babylon `VertexData`.
 */
function createTransientHaloRingMesh(
  name: string,
  scene: Scene,
  innerRadius = 2.4,
  outerRadius = 2.75,
  segments = 24,
): { mesh: Mesh; triangles: number } {
  const segs = Math.max(8, Math.min(36, Math.floor(segments)));
  const positions: number[] = [];
  const normals: number[] = [];
  const uvs: number[] = [];
  const indices: number[] = [];

  for (let i = 0; i < segs; i += 1) {
    const theta = (i / segs) * Math.PI * 2;
    const cos = Math.cos(theta);
    const sin = Math.sin(theta);
    positions.push(cos * innerRadius, sin * innerRadius, 0);
    normals.push(0, 0, -1);
    uvs.push(i / segs, 0);

    positions.push(cos * outerRadius, sin * outerRadius, 0);
    normals.push(0, 0, -1);
    uvs.push(i / segs, 1);

    const next = (i + 1) % segs;
    const i0 = i * 2;
    const i1 = i * 2 + 1;
    const n0 = next * 2;
    const n1 = next * 2 + 1;
    indices.push(i0, i1, n1, i0, n1, n0);
  }

  const mesh = new Mesh(name, scene);
  const data = new VertexData();
  data.positions = positions;
  data.normals = normals;
  data.uvs = uvs;
  data.indices = indices;
  data.applyToMesh(mesh, false);
  mesh.isPickable = false;
  return { mesh, triangles: segs * 2 };
}

/** The 3D character: loads the model and keeps it alive with small procedural motion. */
export type StageHardwareTier =
  | "8gb"
  | "12gb"
  | "16gb"
  | "24gb"
  | "32gb"
  | "enterprise"
  | "desktop"
  | "laptop"
  | "battery"
  | "low-power";

/**
 * Computes Babylon.js `hardwareScalingLevel` (`1 / effectiveDpr`) for crisp HiDPI rendering
 * bounded by hardware tier & low-power / battery state:
 * - `>= 16 GB` / `desktop`: cap effective DPR at `Math.min(dpr, 1.75)`
 * - `12 GB` / `laptop`:     cap effective DPR at `Math.min(dpr, 1.5)`
 * - `8 GB` / low-power / battery: lock effective DPR at `1.0` (`hardwareScalingLevel = 1`)
 */
export function computeStageHardwareScalingLevel(
  dpr: number,
  tier: StageHardwareTier | string = "desktop",
  lowPower = false,
): number {
  if (lowPower) return 1;
  const normalized = String(tier ?? "desktop")
    .trim()
    .toLowerCase();
  if (
    normalized === "8gb" ||
    normalized === "8" ||
    normalized === "low-power" ||
    normalized === "lowpower" ||
    normalized === "battery"
  ) {
    return 1;
  }
  const safeDpr = Number.isFinite(dpr) && dpr > 0 ? dpr : 1;
  const maxDpr =
    normalized === "12gb" || normalized === "12" || normalized === "laptop" ? 1.5 : 1.75;
  const effectiveDpr = Math.max(1, Math.min(safeDpr, maxDpr));
  return 1 / effectiveDpr;
}

export interface StageYield2DStatus {
  yielded: boolean;
  source: "none" | "manifest" | "portrait-snapshot" | "procedural";
  manifestName: string | null;
  loadedAssets: number;
}

function decodePortraitSnapshotDataUrl(dataUrl: string): Promise<unknown | null> {
  if (!dataUrl || !dataUrl.startsWith("data:image/")) {
    return Promise.resolve(null);
  }
  const globalImage = (globalThis as unknown as { Image?: new () => BrowserImageLike }).Image;
  if (typeof globalImage !== "function") {
    return Promise.resolve({ src: dataUrl });
  }
  return new Promise<unknown | null>((resolve) => {
    const img = new globalImage();
    let settled = false;
    const finish = (value: unknown | null): void => {
      if (settled) return;
      settled = true;
      if (timer !== null) clearTimeout(timer);
      img.onload = null;
      img.onerror = null;
      resolve(value);
    };
    const timer =
      typeof setTimeout === "function" ? setTimeout(() => finish(null), 2000) : null;
    img.decoding = "async";
    img.onload = () => finish((img.naturalWidth ?? 1) > 0 ? img : null);
    img.onerror = () => finish(null);
    img.src = dataUrl;
    if (img.complete && (img.naturalWidth ?? 0) > 0) {
      finish(img);
    }
  });
}

export class Stage {
  private readonly canvas: HTMLCanvasElement;
  private readonly canvas2d: HTMLCanvasElement | null;
  private readonly engine: AbstractEngine;
  private readonly graphicsBackendStatus: StageGraphicsBackendStatus;
  private readonly detachGraphicsBackendListeners: () => void;
  private readonly eyeHighlightParallax: EyeHighlightParallaxResult = {
    offsetX: 0,
    offsetY: 0,
    intensity: 0.72,
  };
  private readonly scene: Scene;
  private readonly camera: FreeCamera;
  private readonly skyLight: HemisphericLight;
  private readonly sunLight: DirectionalLight;
  private mmdRuntime: MmdRuntime | null = null;
  private mmdRuntimeHasPhysics = false;
  private physicsRuntime: MultiPhysicsRuntime | null = null;
  private bulletPhysics: MmdBulletPhysics | null = null;
  private hasPhysics = false;
  private bulletWasmInitialized = false;
  private bulletWasmInitPromise: Promise<boolean> | null = null;
  private physicsRegistered = false;
  private readonly procedural = new ProceduralAvatarController();
  private readonly oculesics = new OculesicsGazeController();
  private readonly prosodyChoreography = new ProsodyChoreographyController();
  private oculesicsEnabled = true;
  private handsOff = false;
  private lastOculesicsFrame: OculesicsGazeFrame | null = null;
  private oculesicsIdleSettled = false;
  private wasSpeakingForTurnYield = false;
  private turnYieldUntilMs = 0;
  private peripheralCueTimer: number | null = null;
  private lastPeripheralCue: StagePeripheralCueSignal | null = null;
  private activeUnifiedTargetGaze: StageUnifiedTargetGaze | null = null;
  private neuralFaceAdapter: Audio2Face3DAdapter | null = null;
  private neuralGestureAdapter: StreamingCoSpeechGestureAdapter | null = null;
  private neuralConfigBase: NeuralAdapterEligibilityOptions = { userOptIn: false };
  private neuralFaceEnabled = false;
  private neuralGestureEnabled = false;
  private neuralGestureEngine: NeuralGestureEngineId = "gesturelsm";
  private neuralAudio2FaceEndpointUrl = "";
  private neuralGestureEndpointUrl = "";
  private neuralLoopbackBridge:
    | ((
        kind: "audio2face" | "gesturelsm",
        bodyJson: string,
      ) => Promise<{ ok: boolean; status: number; bodyJson: string }>)
    | null = null;
  private neuralGestureInFlight = false;
  private lastNeuralGestureRequestMs = 0;
  private lastNeuralTelemetryEmitMs = 0;
  private lastNeuralTelemetryStructuralKey = "";
  private lastNeuralFaceFramesEmitted = 0;
  private lastNeuralGestureFramesEmitted = 0;
  private readonly neuralTelemetryListeners = new Set<
    (telemetry: StageNeuralAnimationTelemetry) => void
  >();
  private companionState: StageCompanionStateEnums = { ...DEFAULT_STAGE_COMPANION_STATE };
  private whisperPeekActive = false;
  private whisperPeekSide: "left" | "right" = "right";
  private reducedMotion = false;
  private missionPropActive = false;
  private lastBlinkWasPeak = false;
  private activeWinkSide: "left" | "right" = "left";
  private lastMicroBlendshapes: CompanionMicroBlendshapes = {
    eyeSquint: 0,
    browInnerUp: 0,
    mouthSmileLeft: 0,
    mouthSmileRight: 0,
    cheekPuff: 0,
  };
  private transientPropDatapad: {
    mesh: Mesh;
    material: StandardMaterial;
    triangles: number;
  } | null = null;
  private transientPropHalo: {
    mesh: Mesh;
    material: StandardMaterial;
    triangles: number;
  } | null = null;
  private transientPropsState: StageTransientPropsState = {
    datapad: { active: false, triangles: 0, drawCalls: 0 },
    halo: { active: false, triangles: 0, drawCalls: 0, mode: "none" },
    reducedMotion: false,
  };
  private lastClipLayeredGazeActive = false;
  private readonly cortanaHologram: CortanaHologramController;
  private readonly mmdAnimeShader = new MmdAnimeShaderController();
  private rig: Rig | null = null;
  private loadToken = 0;

  private dockFacingDeg = 0;
  private dockFacingDegTarget = 0;
  private baseBounds: { centerX: number; centerY: number; height: number } = {
    centerX: 0,
    centerY: 10,
    height: 20,
  };
  private framing: ModelFraming = { ...DEFAULT_MODEL_FRAMING };
  private baseOutlineWidths = new WeakMap<object, number>();
  private baseLighting = { skyIntensity: 0.35, sunIntensity: 0.85 };
  private roomGroup: TransformNode | null = null;
  private roomPreset: RoomScenePreset = "none";
  private lightingMode: "default" | "time-of-day" | "screen-ambient" | "mood" = "default";
  private lightingMood: StageLightingMood = "studio";
  private currentLighting: StageLightingState = computeTimeOfDayLighting(13);
  private readonly presenceTracker = new PresenceTracker({
    enabled: false,
    presentConfirmMs: 350,
    motionThreshold: 0.022,
  });
  private disposed = false;
  private webcamStream: MediaStream | null = null;
  private webcamVideo: HTMLVideoElement | null = null;
  private webcamTimer: number | null = null;
  private webcamToken = 0;
  private webcamPending: Promise<boolean> | null = null;
  private webcamLumaBuffer: Uint8Array | null = null;
  private webcamTrackCleanups: (() => void)[] = [];
  private webcamParallaxTarget = { offsetX: 0, offsetY: 0, yawDeg: 0 };
  private webcamParallax = { offsetX: 0, offsetY: 0, yawDeg: 0 };
  private hologramEnabled = false;
  private readonly headPoseEstimator = new HeadPoseEstimator();
  private readonly hologramGaze = new HologramGazeController();
  private hologramWebcamDriver: HologramWebcamDriver | null = null;
  private hologramWebcamDriverCleanup: (() => void) | null = null;
  private faceTrackerPose: HeadPose | null = null;
  private faceTrackerPresent = false;
  private activeWindowDir: ActiveWindowDirection | null = null;
  private perchTelemetry: PerchTelemetry = { ...DEFAULT_PERCH_TELEMETRY };
  private subtitlesTelemetry: LiveSubtitlesTelemetry = { ...DEFAULT_LIVE_SUBTITLES_TELEMETRY };
  private tacticalTelemetry: TacticalOfficerStatus = createOffTacticalOfficerStatus();
  private windowsAgentTelemetry: WindowsAgentPlatformStatus = createOffWindowsAgentPlatformStatus();
  private pluginSandboxTelemetry: PluginSandboxPlatformSummary =
    createDefaultPluginSandboxPlatformSummary();
  private customBrainTelemetry: CustomBrainDebugTelemetry | null = null;
  private lastPerchStageX: number | null = null;
  private hologramHead: HeadPose = { ...NEUTRAL_HEAD_POSE };
  private hologramBlend = 0;
  private hologramNowMs = 0;
  private lastFrustumAsymmetry: FrustumAsymmetry = { horizontal: 0, vertical: 0, depthScale: 1 };
  private lastHologramGaze: HologramGazeOutput = {
    gazeTarget: "idle",
    eyeX: 0,
    eyeY: 0,
    headYawBias: 0,
    headPitchBias: 0,
  };
  private offAxisMatrixFrozen = false;
  private webcamStatus: WebcamPresenceStatus = {
    enabled: false,
    state: "off",
    detail: "Off (RAM-only — zero frames written to disk or uploaded).",
    present: false,
    pauseReason: null,
  };
  private readonly webcamStatusListeners = new Set<(status: WebcamPresenceStatus) => void>();
  private resizeObserver: ResizeObserver | null = null;
  private readonly layers = new StageLayerManager();
  private readonly vrmaBridge = new VrmaStageBridge();
  private vrmaClipName: string | null = null;
  private onMotionClipEnded: (() => void) | null = null;
  private activeVmd: {
    name: string;
    handle: ReturnType<MmdModel["createRuntimeAnimation"]>;
    loop: boolean;
    frameTime30: number;
    maxFrameTime30: number;
  } | null = null;
  private idlePreset: IdleLoopPreset = "calm-breathe";
  private readonly idleFlourishes = new IdleFlourishScheduler(18);
  private reactionRevertTimer: number | null = null;

  private mood: Mood = "neutral";
  private thinking = false;
  private talkUntil = 0;
  private talkLevel = 0;
  /** Loudness of her spoken voice right now, or null when she is not speaking aloud. */
  private voiceLevel: number | null = null;
  private mouthOpen = 0;
  private readonly visemeTimeline = new ScheduledVisemeTimeline();
  private audioClock: (() => number) | null = null;
  private audioCueSmoothed = {
    eyebrowRaise: 0,
    headTiltDeg: 0,
    nodDrive: 0,
    laugh: 0,
  };
  private pmxBlush = 0;
  private pmxBlushTarget = 0;
  private pmxBlushUntil = 0;
  private pmxWink = 0;
  private pmxWinkTarget = 0;
  private pmxWinkUntil = 0;
  private pmxHalo = 0;
  private clock = 0;
  private nextBlinkAt = 2;
  private blinkStartedAt = -1;
  private currentBlink = 0;
  private saccade = { x: 0, y: 0 };
  private saccadeTarget = { x: 0, y: 0 };
  private nextSaccadeAt = 1.4;
  private gaze = { x: 0, y: 0 };
  private eyeGaze = { x: 0, y: 0 };
  private spineGaze = { x: 0, y: 0 };
  private gazeTarget = { x: 0, y: 0 };
  private desktopCursorDir: { dx: number; dy: number; updatedAtMs: number } | null = null;
  private lastDesktopCursorSampleMs = -Infinity;
  private readonly speechBeat = new SpeechBeatDetector(1800);
  private speechCueBoost = { eyebrowRaise: 0, headTiltDeg: 0 };
  private lastToolChoreographyAtMs = -Infinity;
  private toolChoreographyActive = false;
  private tilt = 0;
  private lookUp = 0;
  /** 0 awake to 1 asleep, eased. */
  private sleep = 0;
  private asleep = false;
  /** 0 to 1 while she is listening to someone speak, eased. */
  private attention = 0;
  private listening = false;
  private gesture: { kind: Gesture; startedAt: number } | null = null;
  // Work presence: her hand toward the spot she is about to act on (geometry only).
  private readonly avatarReach = new AvatarReach();
  private reachFrame: ReachFrame | null = null;
  /** The reach whose "hand in place" is still owed to the app, and the last one reported. */
  private reachOwed: string | null = null;
  private reachReported: string | null = null;
  private readonly reachReadyListeners = new Set<(targetId: string) => void>();
  /**
   * Eyes toward a look cue (x right, y up), held until the next cue; `pointing` when it is a
   * reach on a rig with no arm bones, which ranks as the reach.
   */
  private workLook: { x: number; y: number; pointing: boolean } | null = null;
  /** He is speaking or typing to her, by source, and when the last of it stopped (stage clock, s). */
  private readonly userAttention = new Set<"voice" | "typing">();
  private userAttentionEndedAt = -Infinity;
  /** His face as webcam presence last saw it (x right, y up), without hologram mode. */
  private webcamFaceDir: { x: number; y: number } | null = null;
  /** Sideways shift while reaching: goal and eased value in canvas px, applied in world units. */
  private workShift = { goalPx: 0, px: 0, world: 0 };
  private workFingers: ArmSide | null = null;
  /** Her flight and her datapad or typing (avatarTravel.ts): idle unless one of them is live. */
  private readonly travel = new TravelChoreography();
  private travelFrame: Readonly<TravelFrame> = TRAVEL_IDLE_FRAME;
  /** Her flight's lift of the model root, in world units. */
  private travelLiftWorld = 0;
  /** Where the held datapad sits (between her wrists) and how far apart her wrists are. */
  private padSpot: { at: Vector3; span: number } | null = null;
  /** MMD IK states as they were before her flight turned them off, to put back after. */
  private mmdIkBeforeFlight: Uint8Array | null = null;
  /** A start that fades by itself: used when she is woken. */
  private startle = 0;
  private touchSquishDeg = 0;
  private touchAudioEnabled = true;
  private visible = true;
  private occluded = false;
  private suspended = false;
  private gpuYieldedTo2D = false;
  private studioContextYieldLeases = new Set<string>();
  private studioYieldOwnedGpu2D = false;
  private studioYieldReason: string | null = null;
  private yield2DRenderer: Canvas2DAvatarRenderer | null = null;
  private yield2DCtx: Canvas2DContextLike | null = null;
  private yield2DPortraitImage: unknown | null = null;
  private yield2DCachedPortraitDataUrl: string | null = null;
  private yield2DSource: StageYield2DStatus["source"] = "none";
  private yield2DManifestName: string | null = null;
  private visibilityListenerCleanup: (() => void) | null = null;
  private resizeListenerCleanup: (() => void) | null = null;
  private dprMediaCleanup: (() => void) | null = null;
  private hardwareTier: StageHardwareTier = "desktop";
  private appliedHardwareScalingLevel = 1;
  private characterStateFrame: CharacterStateFrame | null = null;
  private readonly avatarHiddenFallbackListeners = new Set<(frame: CharacterStateFrame) => void>();
  private livelyUntil = 0;
  private breathingScale = 1;
  private talkGestureScale = 1;
  private paralinguisticTarget = { leanForward: 0, headTiltDeg: 0, energyScale: 1 };
  private paralinguistic = { leanForward: 0, headTiltDeg: 0, energyScale: 1 };
  private frameRequest = 0;
  private paceTimer: ReturnType<typeof setTimeout> | null = null;
  private last2DFrameAtMs: number | null = null;
  private webglRenderCount = 0;
  private twoDRenderCount = 0;
  private framesDrawn = 0;
  private countedSince = 0;
  private lowPower = false;
  private solidBackdrop = false;
  private focusCompanyMode = false;
  private focusCompanySaved: { idlePreset: IdleLoopPreset; fpsCap: StageFpsCap } | null = null;
  private readonly fpsLimiter = new StrictFrameRateLimiter({ cap: 60 });
  private readonly sitting = new TactileSittingController({ mode: "off" });
  private readonly touch = new TactileTouchController();
  private readonly wind = new WindPhysicsModulator();
  private readonly music = new MusicReactiveController();
  private lastMusicFrame: MusicReactiveFrame | null = null;
  private lastSlideOffsetPx = 0;

  /**
   * Sets up the scene without eagerly loading Bullet WASM (`EM-7` lazy pull-up):
   * Bullet WASM (`MmdWasmInstanceTypeSPR`) stays unloaded until a `.pmx`/`.pmd` with physics
   * actually loads, saving ~15-25 MiB RAM and ~120 ms boot on `.vrm`/`.glb`/`2d` rigs.
   */
  static async create(
    canvas: HTMLCanvasElement,
    options: {
      canvas2d?: HTMLCanvasElement | null;
      hardwareTier?: StageHardwareTier;
      lowPower?: boolean;
      onBattery?: boolean;
      highRefresh120Hz?: boolean;
    } & CreateStageGraphicsEngineOptions = {},
  ): Promise<Stage> {
    const graphics = await createStageGraphicsEngine(canvas, {
      preferWebGpu: options.preferWebGpu,
      startupGuard: options.startupGuard,
      onFallbackToWebGl2: options.onFallbackToWebGl2,
      navigatorGpu: options.navigatorGpu,
      createWebGpuEngine: options.createWebGpuEngine,
      powerPreference: options.powerPreference,
    });
    const engine = graphics.engine;
    // Ensure SDEF override is always applied on WebGL2 engines (WebGPU handles skinning natively).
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
    return new Stage(canvas, resolvedCanvas2d, engine, scene, {
      hardwareTier: options.hardwareTier,
      lowPower: options.lowPower,
      onBattery: options.onBattery,
      highRefresh120Hz: options.highRefresh120Hz,
      graphicsBackendStatus: graphics.status,
      detachGraphicsBackendListeners: graphics.detachListeners,
    });
  }

  private constructor(
    canvas: HTMLCanvasElement,
    canvas2d: HTMLCanvasElement | null,
    engine: AbstractEngine,
    scene: Scene,
    options: {
      hardwareTier?: StageHardwareTier;
      lowPower?: boolean;
      onBattery?: boolean;
      highRefresh120Hz?: boolean;
      graphicsBackendStatus: StageGraphicsBackendStatus;
      detachGraphicsBackendListeners: () => void;
    },
  ) {
    this.canvas = canvas;
    this.canvas2d = canvas2d;
    this.engine = engine;
    this.graphicsBackendStatus = options.graphicsBackendStatus;
    this.detachGraphicsBackendListeners = options.detachGraphicsBackendListeners;
    this.scene = scene;
    this.hardwareTier = options.hardwareTier ?? "desktop";
    this.lowPower = options.lowPower === true;
    this.fpsLimiter.setVramTier(this.hardwareTier);
    if (options.onBattery) {
      this.fpsLimiter.setBatteryPower(true);
    }
    if (options.highRefresh120Hz) {
      this.fpsLimiter.setHighRefresh120Hz(true);
    }
    if (this.lowPower) {
      this.fpsLimiter.setLowPower(true);
    }
    this.cortanaHologram = new CortanaHologramController(this.scene);
    this.scene.clearColor = new Color4(0, 0, 0, 0);
    this.scene.ambientColor = new Color3(0.5, 0.5, 0.5);

    this.camera = new FreeCamera("camera", new Vector3(0, 10, -45), this.scene);
    this.camera.fov = 20 * DEG;
    this.camera.minZ = 1;
    this.camera.maxZ = 500;
    this.camera.setTarget(new Vector3(0, 10, 0));

    this.skyLight = new HemisphericLight("sky", new Vector3(0, 1, 0), this.scene);
    this.skyLight.intensity = 0.35;
    this.sunLight = new DirectionalLight("sun", new Vector3(0.4, -1, 1), this.scene);
    this.sunLight.intensity = 0.85;

    // Our motion has to be written to the bones before any MMD runtime reads them each frame.
    this.scene.onBeforeAnimationsObservable.add(() => this.animate());
    this.procedural.attachOculesics(this.oculesics);
    this.procedural.attachProsodyChoreography(this.prosodyChoreography);
    this.watchReducedMotionPreference();
    this.layers.attachHost({
      canvas: this.canvas,
      scene: this.scene,
      camera: this.camera,
      skyLight: this.skyLight,
      sunLight: this.sunLight,
    });

    this.touch.onReaction((event) => {
      this.setMood(event.mood);
      this.play(event.gesture);
      this.touchSquishDeg = event.headSquishDeg;
      if (event.kind === "head-pat") {
        this.triggerPmxExpression("blush", 0.85, 2400);
      } else if (event.kind === "poke" && event.region === "cheek") {
        this.triggerPmxExpression("wink", 0.85, 420);
        this.triggerPmxExpression("blush", 0.65, 1800);
      }
      this.wind.injectImpulse(event.kind === "head-pat" ? 0.45 : -0.35, -0.2, 0.15);
      this.stir();
    });
    this.touch.onAudioCue((cue) => {
      if (this.touchAudioEnabled) playSubtleTactileCue(cue);
    });

    if (typeof document !== "undefined") {
      this.occluded = document.visibilityState === "hidden";
      if (typeof document.addEventListener === "function") {
        const onVis = (): void => {
          this.setOccluded(document.visibilityState === "hidden");
        };
        document.addEventListener("visibilitychange", onVis);
        this.visibilityListenerCleanup = () => {
          document.removeEventListener?.("visibilitychange", onVis);
        };
      }
    }

    this.syncHardwareScalingLevel(false);
    this.syncPhysicsPauseState();
    this.scheduleImmediateTick();

    if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
      const onWindowResize = (): void => {
        if (this.disposed) return;
        this.syncHardwareScalingLevel(true);
        this.sync2DCanvasBackingSize();
        if (this.isHologramActive()) {
          this.applyOffAxisHologramCamera();
        }
        this.stir();
        this.watchDprChanges();
      };
      window.addEventListener("resize", onWindowResize);
      this.resizeListenerCleanup = () => {
        window.removeEventListener?.("resize", onWindowResize);
      };
      this.watchDprChanges();
    }

    if (typeof ResizeObserver !== "undefined") {
      this.resizeObserver = new ResizeObserver(() => {
        this.syncHardwareScalingLevel(true);
        this.sync2DCanvasBackingSize();
        if (this.isHologramActive()) {
          this.applyOffAxisHologramCamera();
        }
        this.stir();
      });
      this.resizeObserver.observe(canvas);
    }
  }

  private watchReducedMotionPreference(): void {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
    try {
      const reduce = window.matchMedia("(prefers-reduced-motion: reduce)");
      const noPref = window.matchMedia("(prefers-reduced-motion: no-preference)");
      // Avoid false positives from catch-all test mocks that return `{ matches: true }` for every query.
      const isReduced = Boolean(reduce?.matches) && !noPref?.matches;
      this.reducedMotion = isReduced;
      this.procedural.setReducedMotion(isReduced);
    } catch {
      // Ignore unavailable matchMedia cleanly.
    }
  }

  /** Lazily initializes Bullet WASM physics only when an MMD `.pmx`/`.pmd` with physics loads. */
  private async ensureBulletPhysicsForMmd(): Promise<boolean> {
    if (this.disposed) return false;
    if (this.bulletWasmInitialized) return this.hasPhysics;
    if (this.bulletWasmInitPromise) return this.bulletWasmInitPromise;

    const pending = (async (): Promise<boolean> => {
      try {
        const wasm = await GetMmdWasmInstance(new MmdWasmInstanceTypeSPR());
        if (this.disposed) return false;
        const physicsRuntime = new MultiPhysicsRuntime(wasm);
        physicsRuntime.setGravity(new Vector3(0, -98, 0));
        if (!this.shouldPausePhysics()) {
          physicsRuntime.register(this.scene);
          this.physicsRegistered = true;
        } else {
          this.physicsRegistered = false;
        }
        this.physicsRuntime = physicsRuntime;
        this.bulletPhysics = new MmdBulletPhysics(physicsRuntime);
        this.hasPhysics = true;
        this.bulletWasmInitialized = true;
        return true;
      } catch (error) {
        this.physicsRuntime = null;
        this.bulletPhysics = null;
        this.hasPhysics = false;
        this.bulletWasmInitialized = false;
        this.physicsRegistered = false;
        console.warn("Physics engine did not load; hair and cloth will not move.", error);
        return false;
      } finally {
        this.bulletWasmInitPromise = null;
      }
    })();

    this.bulletWasmInitPromise = pending;
    return pending;
  }

  /** Lazily instantiates `MmdRuntime` only when loading an MMD `.pmx`/`.pmd` model. */
  private async ensureMmdRuntime(needsPhysics: boolean): Promise<MmdRuntime> {
    if (needsPhysics && !this.bulletWasmInitialized) {
      await this.ensureBulletPhysicsForMmd();
    }
    const wantPhysics = needsPhysics && this.bulletPhysics !== null;
    if (this.mmdRuntime && (!wantPhysics || this.mmdRuntimeHasPhysics)) {
      return this.mmdRuntime;
    }
    if (this.mmdRuntime) {
      try {
        this.mmdRuntime.dispose(this.scene);
      } catch {
        // Ignore already-disposed runtime cleanly.
      }
      this.mmdRuntime = null;
      this.mmdRuntimeHasPhysics = false;
    }
    const runtime = new MmdRuntime(this.scene, wantPhysics ? this.bulletPhysics : null);
    runtime.register(this.scene);
    this.mmdRuntime = runtime;
    this.mmdRuntimeHasPhysics = wantPhysics;
    return runtime;
  }

  /** Reports whether Bullet WASM physics has been lazily initialized for an MMD rig. */
  isBulletPhysicsInitialized(): boolean {
    return this.bulletWasmInitialized;
  }

  /**
   * Feeds strictly non-sensitive companion state enums (`mood`, `energy`, `trustTier`) to
   * modulate breathing cadence, posture energy, and ARKit-52 / VRM 1.0 micro-blendshapes.
   * Free-text fields such as `recentTopic` are unconditionally dropped.
   */
  setCompanionStateEnums(input: unknown): StageCompanionStateEnums {
    const sanitized = sanitizeCompanionStateEnums(input);
    this.companionState = sanitized;
    this.procedural.setCompanionStateEnums(sanitized);
    this.stir();
    return { ...sanitized };
  }

  /** Returns the current sanitized non-sensitive companion state enums. */
  getCompanionStateEnums(): StageCompanionStateEnums {
    return { ...this.companionState };
  }

  /** Enables or disables the subtle screen-edge peek posture for soft/whisper turns. */
  setWhisperPeek(active: boolean, side?: "left" | "right"): void {
    const nextSide = side === "left" || side === "right" ? side : this.whisperPeekSide;
    const changed = active !== this.whisperPeekActive || nextSide !== this.whisperPeekSide;
    this.whisperPeekActive = Boolean(active);
    this.whisperPeekSide = nextSide;
    this.procedural.setEdgePeek(this.whisperPeekActive, this.whisperPeekSide);
    if (changed) this.stir();
  }

  /** Sets reduced-motion preference for transient props, seated leg swing, Cortana FX, and micro-motion. */
  setReducedMotion(reduced: boolean): void {
    const next = Boolean(reduced);
    if (next === this.reducedMotion) return;
    this.reducedMotion = next;
    this.procedural.setReducedMotion(next);
    this.oculesics.setReducedMotion(next);
    this.cortanaHologram.setReducedMotion(next);
    this.syncNeuralAdapterGuards();
    this.stir();
  }

  /** Enables or disables the 60 FPS zero-GPU-overhead `OculesicsGazeController` (`H1.4c`). */
  setOculesicsGazeEnabled(enabled: boolean): void {
    const next = Boolean(enabled);
    if (next === this.oculesicsEnabled) return;
    this.oculesicsEnabled = next;
    this.oculesicsIdleSettled = false;
    if (next) {
      this.procedural.attachOculesics(this.oculesics);
      this.oculesics.setReducedMotion(this.reducedMotion);
      this.oculesics.setHandsOff(this.handsOff);
    } else {
      this.procedural.attachOculesics(null);
      this.lastOculesicsFrame = null;
    }
    this.stir();
  }

  /** Updates Hands-Off privacy lock across Oculesics gaze, peripheral cues, and opt-in neural adapters. */
  setHandsOff(handsOff: boolean): void {
    const next = Boolean(handsOff);
    this.handsOff = next;
    this.oculesics.setHandsOff(next);
    if (next) {
      this.clearPeripheralCue();
      this.activeUnifiedTargetGaze = null;
    }
    this.syncNeuralAdapterGuards();
  }

  /**
   * Feeds a strictly geometry-and-enum-only `SharedAttention` / `SpatialContextBinder` gaze
   * hint into the live 60 FPS Oculesics controller (zero window titles, paths, or app names).
   */
  setSharedAttentionGaze(signal: (SharedAttentionGazeSignal & Partial<StageUnifiedTargetGaze>) | null): void {
    if (!signal || this.handsOff || !this.oculesicsEnabled) {
      this.activeUnifiedTargetGaze = null;
      this.procedural.setSharedAttentionGaze(null);
      return;
    }
    if (!VALID_SHARED_ATTENTION_TARGET_KINDS.has(signal.targetKind)) {
      this.activeUnifiedTargetGaze = null;
      this.procedural.setSharedAttentionGaze(null);
      return;
    }
    const targetKind = signal.targetKind as SharedAttentionGazeTargetKind;
    if (targetKind === "none") {
      this.activeUnifiedTargetGaze = null;
      this.procedural.setSharedAttentionGaze(null);
      return;
    }
    const clean: SharedAttentionGazeSignal = {
      targetKind,
      dx: Number.isFinite(signal.dx) ? Math.max(-1, Math.min(1, signal.dx)) : 0,
      dy: Number.isFinite(signal.dy) ? Math.max(-1, Math.min(1, signal.dy)) : 0,
      confidence: Number.isFinite(signal.confidence)
        ? Math.max(0, Math.min(1, signal.confidence))
        : 0.8,
      ...(typeof signal.holdSec === "number" && Number.isFinite(signal.holdSec)
        ? { holdSec: Math.max(0.35, Math.min(3.0, signal.holdSec)) }
        : {}),
    };
    if ("bindingId" in signal && signal.bindingId !== undefined) {
      const cleanLabel =
        typeof signal.targetLabel === "string"
          ? signal.targetLabel.replace(/[\r\n\t]+/g, " ").trim().slice(0, 64)
          : undefined;
      this.activeUnifiedTargetGaze = {
        bindingId: typeof signal.bindingId === "string" ? signal.bindingId.slice(0, 120) : null,
        targetKind,
        dx: clean.dx,
        dy: clean.dy,
        confidence: clean.confidence,
        ...(clean.holdSec !== undefined ? { holdSec: clean.holdSec } : {}),
        ...(typeof signal.taskRevision === "number" && Number.isFinite(signal.taskRevision)
          ? { taskRevision: Math.max(0, Math.trunc(signal.taskRevision)) }
          : {}),
        ...(typeof signal.requestRevision === "number" && Number.isFinite(signal.requestRevision)
          ? { requestRevision: Math.max(0, Math.trunc(signal.requestRevision)) }
          : {}),
        ...(cleanLabel ? { targetLabel: cleanLabel } : {}),
      };
    }
    this.turnYieldUntilMs = 0;
    this.procedural.setSharedAttentionGaze(clean);
    this.stir();
  }

  /**
   * Binds a geometry-only unified target gaze vector (from `"show me"` / `GuidedCoach` /
   * `UnifiedTargetBinding`) so Astra looks/points at the exact highlighted control while
   * keeping window titles, file paths, and app names out of the 3D stage.
   */
  setUnifiedTargetGaze(signal: StageUnifiedTargetGaze | null): void {
    if (!signal || this.handsOff || !this.oculesicsEnabled || signal.targetKind === "none") {
      this.activeUnifiedTargetGaze = null;
      this.setSharedAttentionGaze(null);
      return;
    }
    if (!VALID_SHARED_ATTENTION_TARGET_KINDS.has(signal.targetKind)) {
      this.activeUnifiedTargetGaze = null;
      this.setSharedAttentionGaze(null);
      return;
    }
    const cleanLabel =
      typeof signal.targetLabel === "string"
        ? signal.targetLabel.replace(/[\r\n\t]+/g, " ").trim().slice(0, 64)
        : undefined;
    const clean: StageUnifiedTargetGaze = {
      bindingId: typeof signal.bindingId === "string" ? signal.bindingId.slice(0, 120) : null,
      targetKind: signal.targetKind,
      dx: Number.isFinite(signal.dx) ? Math.max(-1, Math.min(1, signal.dx)) : 0,
      dy: Number.isFinite(signal.dy) ? Math.max(-1, Math.min(1, signal.dy)) : 0,
      confidence: Number.isFinite(signal.confidence)
        ? Math.max(0, Math.min(1, signal.confidence))
        : 0.9,
      ...(typeof signal.holdSec === "number" && Number.isFinite(signal.holdSec)
        ? { holdSec: Math.max(0.35, Math.min(3.0, signal.holdSec)) }
        : {}),
      ...(typeof signal.taskRevision === "number" && Number.isFinite(signal.taskRevision)
        ? { taskRevision: Math.max(0, Math.trunc(signal.taskRevision)) }
        : {}),
      ...(typeof signal.requestRevision === "number" && Number.isFinite(signal.requestRevision)
        ? { requestRevision: Math.max(0, Math.trunc(signal.requestRevision)) }
        : {}),
      ...(cleanLabel ? { targetLabel: cleanLabel } : {}),
    };
    this.activeUnifiedTargetGaze = clean;
    this.setSharedAttentionGaze({
      targetKind: clean.targetKind,
      dx: clean.dx,
      dy: clean.dy,
      confidence: clean.confidence,
      ...(clean.holdSec !== undefined ? { holdSec: clean.holdSec } : {}),
    });
  }

  getUnifiedTargetGaze(): StageUnifiedTargetGaze | null {
    return this.activeUnifiedTargetGaze ? { ...this.activeUnifiedTargetGaze } : null;
  }

  /**
   * Applies a Level-1 `InnerThoughts` peripheral cue (`0` text, `0` audio, strictly closed-set enum)
   * without breaking `CLM-60` boot silence or `0 Hz` idle settle.
   */
  applyPeripheralCue(cue: StagePeripheralCueSignal): boolean {
    if (
      this.handsOff ||
      this.asleep ||
      this.suspended ||
      this.reducedMotion ||
      !cue ||
      !VALID_PERIPHERAL_CUE_KINDS.has(cue.cue) ||
      !VALID_PERIPHERAL_TARGET_HINTS.has(cue.targetHint)
    ) {
      return false;
    }
    const intensity = Number.isFinite(cue.intensity)
      ? Math.max(0.1, Math.min(1, cue.intensity))
      : 0.5;
    const clean: StagePeripheralCueSignal = {
      thoughtId: typeof cue.thoughtId === "string" ? cue.thoughtId.slice(0, 80) : "",
      cue: cue.cue,
      targetHint: cue.targetHint,
      intensity,
      atMs: Number.isFinite(cue.atMs) ? cue.atMs : Date.now(),
    };
    this.lastPeripheralCue = clean;

    if (this.peripheralCueTimer !== null) {
      window.clearTimeout(this.peripheralCueTimer);
      this.peripheralCueTimer = null;
    }

    switch (clean.cue) {
      case "head_tilt":
        this.paralinguisticTarget.headTiltDeg = Number((6.5 * intensity).toFixed(2));
        break;
      case "brow_raise":
        this.speechCueBoost.eyebrowRaise = Math.max(
          this.speechCueBoost.eyebrowRaise,
          0.45 * intensity,
        );
        if (this.oculesicsEnabled) {
          this.oculesics.triggerListeningMicroNod(0.4 * intensity);
        }
        break;
      case "terminal_glance": {
        const dir = this.activeWindowDir ?? { dx: -0.45, dy: 0.12 };
        this.setSharedAttentionGaze({
          targetKind: clean.targetHint === "terminal" ? "failing_terminal" : "active_window",
          dx: dir.dx,
          dy: dir.dy,
          confidence: Math.max(0.65, intensity),
          holdSec: 1.2,
        });
        break;
      }
      case "hologram_tint":
        this.triggerPmxExpression("halo", 0.35 * intensity, 1200);
        break;
    }

    this.stir();
    if (typeof window !== "undefined" && typeof window.setTimeout === "function") {
      this.peripheralCueTimer = window.setTimeout(() => {
        this.peripheralCueTimer = null;
        if (clean.cue === "head_tilt") {
          this.paralinguisticTarget.headTiltDeg = 0;
        }
      }, 1400);
    }
    return true;
  }

  private clearPeripheralCue(): void {
    if (this.peripheralCueTimer !== null) {
      window.clearTimeout(this.peripheralCueTimer);
      this.peripheralCueTimer = null;
    }
    this.paralinguisticTarget.headTiltDeg = 0;
    this.lastPeripheralCue = null;
  }

  /** Wires the Main-process loopback neural IPC bridge so renderer CSP stays strictly locked down. */
  setNeuralLoopbackBridge(
    bridge:
      | ((
          kind: "audio2face" | "gesturelsm",
          bodyJson: string,
        ) => Promise<{ ok: boolean; status: number; bodyJson: string }>)
      | null,
  ): void {
    this.neuralLoopbackBridge = bridge;
  }

  private buildNeuralLoopbackFetch(kind: "audio2face" | "gesturelsm"): typeof fetch | undefined {
    const bridge = this.neuralLoopbackBridge;
    if (!bridge) return undefined;
    return (async (_input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const bodyJson = typeof init?.body === "string" ? init.body : "";
      const res = await bridge(kind, bodyJson);
      return new Response(res.bodyJson, {
        status: res.status || (res.ok ? 200 : 502),
        headers: { "Content-Type": "application/json" },
      });
    }) as typeof fetch;
  }

  /**
   * Configures opt-in `H2.3b` neural facial lip-sync (`Audio2Face-3D`) & upper-body co-speech
   * gesture (`DiffSHEG`/`GestureLSM`) adapters. Strictly defaults to 0-VRAM heuristics when off.
   */
  configureNeuralFaceGesture(options: {
    userOptIn: boolean;
    faceEnabled?: boolean;
    gestureEnabled?: boolean;
    engine?: NeuralGestureEngineId;
    totalVramGb?: number;
    freeVramGb?: number | null;
    gpuName?: string | null;
    lanPinnedVerified?: boolean;
    gameModeActive?: boolean;
    audio2FaceEndpointUrl?: string;
    gestureEndpointUrl?: string;
    onnxLocalActive?: boolean;
  }): { face: NeuralFaceAdapterTelemetry; gesture: NeuralGestureAdapterTelemetry } {
    this.neuralConfigBase = {
      ...this.neuralConfigBase,
      userOptIn: options.userOptIn === true,
      ...(options.totalVramGb !== undefined ? { totalVramGb: options.totalVramGb } : {}),
      ...(options.freeVramGb !== undefined ? { freeVramGb: options.freeVramGb } : {}),
      ...(options.gpuName !== undefined ? { gpuName: options.gpuName } : {}),
      ...(options.lanPinnedVerified !== undefined
        ? { lanPinnedVerified: options.lanPinnedVerified }
        : {}),
      ...(options.gameModeActive !== undefined ? { gameModeActive: options.gameModeActive } : {}),
      ...(options.onnxLocalActive !== undefined
        ? { onnxLocalActive: options.onnxLocalActive }
        : {}),
    };
    this.neuralFaceEnabled = options.userOptIn === true && options.faceEnabled !== false;
    this.neuralGestureEnabled = options.userOptIn === true && options.gestureEnabled !== false;
    if (options.engine) {
      this.neuralGestureEngine = options.engine;
    }
    if (options.audio2FaceEndpointUrl !== undefined) {
      this.neuralAudio2FaceEndpointUrl = options.audio2FaceEndpointUrl.trim();
    }
    if (options.gestureEndpointUrl !== undefined) {
      this.neuralGestureEndpointUrl = options.gestureEndpointUrl.trim();
    }
    const faceEligOpts: NeuralAdapterEligibilityOptions = {
      ...this.neuralConfigBase,
      userOptIn: this.neuralFaceEnabled,
      handsOff: this.handsOff,
      reducedMotion: this.reducedMotion,
      gameModeActive: this.neuralConfigBase.gameModeActive === true || this.gpuYieldedTo2D,
      inferenceEndpointUrl: this.neuralAudio2FaceEndpointUrl,
    };
    const gestureEligOpts: NeuralAdapterEligibilityOptions = {
      ...this.neuralConfigBase,
      userOptIn: this.neuralGestureEnabled,
      handsOff: this.handsOff,
      reducedMotion: this.reducedMotion,
      gameModeActive: this.neuralConfigBase.gameModeActive === true || this.gpuYieldedTo2D,
      inferenceEndpointUrl: this.neuralGestureEndpointUrl,
    };
    this.neuralFaceAdapter = this.procedural.configureNeuralFaceAdapter(faceEligOpts, {
      fetchImpl: this.buildNeuralLoopbackFetch("audio2face"),
    });
    this.neuralGestureAdapter = this.procedural.configureNeuralGestureAdapter(
      gestureEligOpts,
      this.neuralGestureEngine,
      { fetchImpl: this.buildNeuralLoopbackFetch("gesturelsm") },
    );
    this.prosodyChoreography.attachNeuralGestureAdapter(this.neuralGestureAdapter);
    this.emitNeuralTelemetry(true);
    return this.getNeuralAdapterStatus();
  }

  private syncNeuralAdapterGuards(): void {
    const sharedPatch: Partial<NeuralAdapterEligibilityOptions> = {
      handsOff: this.handsOff,
      reducedMotion: this.reducedMotion,
      gameModeActive: this.neuralConfigBase.gameModeActive === true || this.gpuYieldedTo2D,
    };
    this.neuralFaceAdapter?.updateEligibility({
      ...sharedPatch,
      userOptIn: this.neuralFaceEnabled,
    });
    this.neuralGestureAdapter?.updateEligibility({
      ...sharedPatch,
      userOptIn: this.neuralGestureEnabled,
    });
    this.prosodyChoreography.setHandsOff(this.handsOff);
    this.prosodyChoreography.setGameModeActive(sharedPatch.gameModeActive === true);
    this.emitNeuralTelemetry(true);
  }
  setProsodyChoreographyEnabled(enabled: boolean): void { this.prosodyChoreography.setEnabled(enabled); }
  getProsodyChoreographyTelemetry(): ProsodyChoreographyTelemetry { return this.prosodyChoreography.getTelemetry(); }

  /** Pushes an opt-in `Audio2Face-3D` ARKit-52 frame into the active facial adapter. */
  pushAudio2FaceFrame(frame: Audio2Face3DFrame): boolean {
    if (!this.neuralFaceAdapter) return false;
    const accepted = this.neuralFaceAdapter.pushNeuralFrame(frame);
    if (accepted) {
      this.stir();
      this.emitNeuralTelemetry(false);
    }
    return accepted;
  }

  /**
   * Feeds a live TTS PCM audio chunk into the opt-in `Audio2Face-3D` adapter (downsampling
   * cheaply to 16 kHz when needed) so real audio drives ARKit-52 blendshapes when eligible.
   */
  feedNeuralAudioChunk(
    samples: Float32Array,
    sampleRate = 16_000,
    emotionHint?: Audio2FaceEmotionVector,
  ): Promise<boolean> {
    if (!this.neuralFaceAdapter || !this.neuralFaceAdapter.getEligibility().eligible) {
      return Promise.resolve(false);
    }
    if (!samples || samples.length === 0) return Promise.resolve(false);
    let pcm16k = samples;
    if (sampleRate > 16_500 && samples.length > 160) {
      const ratio = sampleRate / 16_000;
      const outLen = Math.min(1600, Math.max(1, Math.floor(samples.length / ratio)));
      pcm16k = new Float32Array(outLen);
      for (let i = 0; i < outLen; i += 1) {
        pcm16k[i] = samples[Math.min(samples.length - 1, Math.floor(i * ratio))] ?? 0;
      }
    } else if (samples.length > 1600) {
      pcm16k = samples.subarray(0, 1600);
    }
    return this.neuralFaceAdapter
      .processAudioChunk(pcm16k, emotionHint)
      .then((res) => {
        if (res.source === "audio2face-3d-v2.3.1") {
          this.stir();
          this.emitNeuralTelemetry(false);
          return true;
        }
        this.emitNeuralTelemetry(false);
        return false;
      })
      .catch(() => {
        this.emitNeuralTelemetry(false);
        return false;
      });
  }

  /**
   * Feeds live speech prosody into the opt-in `DiffSHEG`/`GestureLSM` adapter — invoking
   * configured loopback inference when an endpoint is set, else local SMPL-X prosody synthesis.
   */
  feedNeuralSpeechProsody(input: Partial<CoSpeechProsodyInput> = {}): Promise<boolean> {
    if (!this.neuralGestureAdapter || !this.neuralGestureAdapter.getEligibility().eligible) {
      return Promise.resolve(false);
    }
    const prosody: CoSpeechProsodyInput = {
      speakingLevel: input.speakingLevel ?? Math.max(this.voiceLevel ?? 0, this.mouthOpen, 0.55),
      phrasePhaseSec: input.phrasePhaseSec ?? this.clock,
      emphasis: input.emphasis ?? 0,
      nodDrive: input.nodDrive ?? this.audioCueSmoothed.nodDrive,
      postureEnergy: input.postureEnergy ?? 1,
      mood: input.mood ?? this.mood,
      timestampMs: input.timestampMs ?? Date.now(),
    };
    if (this.neuralGestureAdapter.hasExternalProvider()) {
      return this.neuralGestureAdapter
        .requestNeuralGestureFrame(prosody)
        .then((accepted) => {
          if (accepted) this.stir();
          this.emitNeuralTelemetry(false);
          return accepted;
        })
        .catch(() => {
          this.emitNeuralTelemetry(false);
          return false;
        });
    }
    const accepted = this.neuralGestureAdapter.feedSpeechProsody(prosody);
    if (accepted) {
      this.stir();
      this.emitNeuralTelemetry(false);
    }
    return Promise.resolve(accepted);
  }

  /** Pushes an opt-in `DiffSHEG`/`GestureLSM` upper-body pose-delta frame into the active gesture adapter. */
  pushCoSpeechGestureFrame(frame: NeuralUpperBodyPoseDeltaFrame): boolean {
    if (!this.neuralGestureAdapter) return false;
    const accepted = this.neuralGestureAdapter.pushPoseDeltaFrame(frame);
    if (accepted) {
      this.stir();
      this.emitNeuralTelemetry(false);
    }
    return accepted;
  }

  /** Returns live neural face & gesture provider + frame count telemetry for Settings/IPC. */
  getNeuralAnimationTelemetry(): StageNeuralAnimationTelemetry {
    const { face, gesture } = this.getNeuralAdapterStatus();
    const enabled = this.neuralFaceEnabled || this.neuralGestureEnabled;
    const eligible = face.eligible || gesture.eligible;
    return {
      enabled,
      gpuVramGb: face.gpuVramGb,
      gpuFreeVramGb: face.gpuFreeVramGb,
      gpuName: face.gpuName,
      eligible,
      reason: face.eligible ? face.reason : gesture.eligible ? gesture.reason : face.reason,
      faceProvider: face.inferenceSource,
      faceFramesProcessed: face.framesProcessed,
      gestureProvider: gesture.inferenceSource,
      gestureFramesProcessed: gesture.framesProcessed,
      audio2faceEndpoint: this.neuralAudio2FaceEndpointUrl,
      gestureLsmEndpoint: this.neuralGestureEndpointUrl,
      updatedAtMs: Date.now(),
    };
  }

  /** Subscribes to throttled live neural animation provider/frame-count updates (0 idle timers). */
  onNeuralTelemetryChange(
    listener: (telemetry: StageNeuralAnimationTelemetry) => void,
  ): () => void {
    this.neuralTelemetryListeners.add(listener);
    return () => {
      this.neuralTelemetryListeners.delete(listener);
    };
  }

  private emitNeuralTelemetry(force: boolean): void {
    if (this.neuralTelemetryListeners.size === 0) return;
    const snap = this.getNeuralAnimationTelemetry();
    const structuralKey = [
      snap.enabled ? "1" : "0",
      snap.eligible ? "1" : "0",
      snap.gpuVramGb,
      snap.gpuName ?? "",
      snap.faceProvider,
      snap.gestureProvider,
      snap.audio2faceEndpoint,
      snap.gestureLsmEndpoint,
      snap.reason,
    ].join("|");
    const structuralChanged = structuralKey !== this.lastNeuralTelemetryStructuralKey;
    const framesChanged =
      snap.faceFramesProcessed !== this.lastNeuralFaceFramesEmitted ||
      snap.gestureFramesProcessed !== this.lastNeuralGestureFramesEmitted;
    const firstFrameTransition =
      (this.lastNeuralFaceFramesEmitted === 0 && snap.faceFramesProcessed > 0) ||
      (this.lastNeuralGestureFramesEmitted === 0 && snap.gestureFramesProcessed > 0);
    const now = snap.updatedAtMs;
    if (
      !force &&
      !structuralChanged &&
      !firstFrameTransition &&
      (!framesChanged || now - this.lastNeuralTelemetryEmitMs < 250)
    ) {
      return;
    }
    this.lastNeuralTelemetryStructuralKey = structuralKey;
    this.lastNeuralFaceFramesEmitted = snap.faceFramesProcessed;
    this.lastNeuralGestureFramesEmitted = snap.gestureFramesProcessed;
    this.lastNeuralTelemetryEmitMs = now;
    for (const listener of this.neuralTelemetryListeners) {
      try {
        listener({ ...snap });
      } catch {
        // Isolate telemetry listener errors from render loop.
      }
    }
  }

  getOculesicsFrame(): OculesicsGazeFrame | null {
    return this.lastOculesicsFrame ? { ...this.lastOculesicsFrame } : null;
  }

  getLastPeripheralCue(): StagePeripheralCueSignal | null {
    return this.lastPeripheralCue ? { ...this.lastPeripheralCue } : null;
  }

  getNeuralAdapterStatus(): {
    face: NeuralFaceAdapterTelemetry;
    gesture: NeuralGestureAdapterTelemetry;
  } {
    const defaultFace =
      this.neuralFaceAdapter?.getTelemetry() ??
      new Audio2Face3DAdapter({ eligibility: { userOptIn: false } }).getTelemetry();
    const defaultGesture =
      this.neuralGestureAdapter?.getTelemetry() ??
      new StreamingCoSpeechGestureAdapter({
        engine: this.neuralGestureEngine,
        eligibility: { userOptIn: false },
      }).getTelemetry();
    return { face: defaultFace, gesture: defaultGesture };
  }

  private resolveOculesicsConversationState(nowWallMs: number): OculesicsConversationState {
    if (this.asleep) {
      this.wasSpeakingForTurnYield = false;
      return "asleep";
    }
    if (this.thinking) {
      this.wasSpeakingForTurnYield = false;
      return "thinking";
    }
    if (this.listening) {
      this.wasSpeakingForTurnYield = false;
      return "listening";
    }
    const speakingNow = (this.voiceLevel ?? 0) > 0.04 || this.talkLevel > 0.05;
    if (speakingNow) {
      this.wasSpeakingForTurnYield = true;
      return "speaking";
    }
    if (this.wasSpeakingForTurnYield) {
      this.wasSpeakingForTurnYield = false;
      this.turnYieldUntilMs = nowWallMs + 900;
      return "turn_yield";
    }
    if (nowWallMs < this.turnYieldUntilMs) {
      return "turn_yield";
    }
    return "idle";
  }

  /** Toggles visibility of the transient Mission Datapad prop while an agent mission runs. */
  setMissionPropActive(active: boolean): void {
    const next = Boolean(active);
    if (next === this.missionPropActive) return;
    this.missionPropActive = next;
    this.stir();
  }

  /** Returns triangle & draw-call telemetry for the 2 transient holographic props. */
  getTransientPropsState(): StageTransientPropsState {
    return {
      datapad: { ...this.transientPropsState.datapad },
      halo: { ...this.transientPropsState.halo },
      reducedMotion: this.transientPropsState.reducedMotion,
    };
  }

  /** Returns live Phase 4 embodiment diagnostics (seated/edge-peek blends, wink side, props). */
  getEmbodimentState(): StageEmbodimentState {
    return {
      seatedBlend: Number(this.procedural.getSeatedBlend().toFixed(4)),
      edgePeekBlend: Number(this.procedural.getEdgePeekBlend().toFixed(4)),
      edgePeekSide: this.whisperPeekSide,
      companionState: { ...this.companionState },
      microBlendshapes: { ...this.lastMicroBlendshapes },
      lastWinkSide: this.procedural.getLastWinkSide(),
      bulletPhysicsInitialized: this.bulletWasmInitialized,
      clipLayeredGazeActive: this.lastClipLayeredGazeActive,
      transientProps: {
        datapad: { ...this.transientPropsState.datapad },
        halo: { ...this.transientPropsState.halo },
        reducedMotion: this.transientPropsState.reducedMotion,
      },
    };
  }

  private ensureTransientProps(): void {
    if (this.disposed) return;
    if (!this.transientPropDatapad) {
      const mat = new StandardMaterial("p4-prop-datapad-mat", this.scene);
      mat.emissiveColor = new Color3(0.28, 0.78, 0.98);
      mat.diffuseColor = new Color3(0.14, 0.48, 0.72);
      mat.specularColor = new Color3(0.2, 0.35, 0.45);
      mat.alpha = 0.56;
      mat.disableLighting = true;
      const mesh = CreateBox(
        "p4-prop-mission-datapad",
        { width: 2.1, height: 1.45, depth: 0.1 },
        this.scene,
      );
      mesh.material = mat;
      mesh.isPickable = false;
      mesh.isVisible = false;
      mesh.setEnabled(false);
      this.transientPropDatapad = { mesh, material: mat, triangles: 12 };
    }
    if (!this.transientPropHalo) {
      const mat = new StandardMaterial("p4-prop-halo-mat", this.scene);
      mat.emissiveColor = new Color3(0.42, 0.85, 1.0);
      mat.diffuseColor = new Color3(0.25, 0.62, 0.88);
      mat.specularColor = new Color3(0, 0, 0);
      mat.alpha = 0.4;
      mat.backFaceCulling = false;
      mat.disableLighting = true;
      const { mesh, triangles } = createTransientHaloRingMesh(
        "p4-prop-focus-halo",
        this.scene,
        2.35,
        2.68,
        24,
      );
      mesh.material = mat;
      mesh.isVisible = false;
      mesh.setEnabled(false);
      this.transientPropHalo = { mesh, material: mat, triangles };
    }
  }

  private disposeTransientProps(): void {
    if (this.transientPropDatapad) {
      this.transientPropDatapad.material.dispose();
      this.transientPropDatapad.mesh.dispose();
      this.transientPropDatapad = null;
    }
    if (this.transientPropHalo) {
      this.transientPropHalo.material.dispose();
      this.transientPropHalo.mesh.dispose();
      this.transientPropHalo = null;
    }
    this.transientPropsState = {
      datapad: { active: false, triangles: 0, drawCalls: 0 },
      halo: { active: false, triangles: 0, drawCalls: 0, mode: "none" },
      reducedMotion: this.reducedMotion,
    };
  }

  private stepTransientProps(t: number, musicFrame: MusicReactiveFrame | null): void {
    const canShow = !this.asleep && !this.gpuYieldedTo2D && this.visible;
    const held = this.travelFrame.pad;
    // While her hand reaches (and while her body eases back from it) the floating pad would sit
    // over her face; her hand is doing the work then. The held pad is not affected.
    const reaching =
      this.avatarReach.targeting || this.avatarReach.active || this.workShift.px !== 0;
    const showDatapad =
      canShow &&
      (held > 0 || (!reaching && (this.toolChoreographyActive || this.missionPropActive)));
    const beatDrop =
      !this.reducedMotion &&
      Boolean(
        musicFrame?.active &&
          (musicFrame.beatPulse >= 0.55 || musicFrame.overallEnergy >= 0.65),
      );
    const showHalo = canShow && (this.focusCompanyMode || beatDrop);

    if (showDatapad || showHalo) {
      this.ensureTransientProps();
    }

    const scale = Math.max(0.5, this.baseBounds.height / 20);
    if (this.transientPropDatapad) {
      const { mesh, material } = this.transientPropDatapad;
      mesh.setEnabled(showDatapad);
      mesh.isVisible = showDatapad;
      if (showDatapad && held > 0) {
        this.holdDatapad(mesh, material, held, scale);
      } else if (showDatapad) {
        const bob = this.reducedMotion ? 0 : Math.sin(t * 2.2) * 0.22 * scale;
        mesh.position = new Vector3(
          this.baseBounds.centerX + this.workShift.world + 4.4 * scale,
          this.baseBounds.centerY + 1.1 * scale + bob,
          -2.4 * scale,
        );
        mesh.scaling = new Vector3(scale, scale, scale);
        mesh.rotation = new Vector3(
          0.14,
          -0.42 + (this.reducedMotion ? 0 : Math.sin(t * 1.1) * 0.08),
          0.04,
        );
        material.alpha = this.reducedMotion ? 0.54 : 0.52 + Math.sin(t * 3.1) * 0.06;
      }
    }

    if (this.transientPropHalo) {
      const { mesh, material } = this.transientPropHalo;
      mesh.setEnabled(showHalo);
      mesh.isVisible = showHalo;
      if (showHalo) {
        const pulse =
          !this.reducedMotion && beatDrop && musicFrame
            ? 1 + Math.min(0.18, musicFrame.beatPulse * 0.16)
            : 1 + (this.reducedMotion ? 0 : Math.sin(t * 1.4) * 0.025);
        mesh.position = new Vector3(
          this.baseBounds.centerX,
          this.baseBounds.centerY + this.baseBounds.height * 0.36,
          1.4 * scale,
        );
        mesh.scaling = new Vector3(scale * pulse, scale * pulse, scale);
        mesh.rotation = new Vector3(
          0.2,
          0,
          this.reducedMotion ? 0 : t * (beatDrop ? 0.95 : 0.25),
        );
        if (beatDrop) {
          material.emissiveColor = new Color3(0.96, 0.58, 0.92);
          material.alpha = 0.46;
        } else {
          material.emissiveColor = new Color3(0.38, 0.84, 0.98);
          material.alpha = 0.34;
        }
      }
    }

    const datapadTris = showDatapad && this.transientPropDatapad ? this.transientPropDatapad.triangles : 0;
    const haloTris = showHalo && this.transientPropHalo ? this.transientPropHalo.triangles : 0;
    const haloMode: "none" | "focus" | "beat-drop" = !showHalo
      ? "none"
      : beatDrop
        ? "beat-drop"
        : "focus";
    this.transientPropsState = {
      datapad: {
        active: showDatapad,
        triangles: datapadTris,
        drawCalls: showDatapad ? 1 : 0,
      },
      halo: {
        active: showHalo,
        triangles: haloTris,
        drawCalls: showHalo ? 1 : 0,
        mode: haloMode,
      },
      reducedMotion: this.reducedMotion,
    };
  }

  /**
   * The datapad held at her chest in both hands, between her wrists and a little toward the
   * viewer, tilted up toward her face; it fades in and out with the hold. Without arm bones it
   * sits where her chest is in her bounds.
   */
  private holdDatapad(mesh: Mesh, material: StandardMaterial, hold: number, scale: number): void {
    const b = this.baseBounds;
    const spot = this.padSpot ?? {
      at: new Vector3(b.centerX + this.workShift.world, b.centerY + b.height * 0.16, 0),
      span: b.height * 0.22,
    };
    const size = Math.max(0.2 * scale, (spot.span * 1.15) / 2.1);
    mesh.position = new Vector3(spot.at.x, spot.at.y, spot.at.z - spot.span * 0.2);
    mesh.scaling = new Vector3(size, size, size);
    mesh.rotation = new Vector3(-0.6, 0, 0);
    material.alpha = 0.52 * hold;
  }

  private readCurrentDpr(): number {
    if (typeof window === "undefined") return 1;
    const raw = (window as { devicePixelRatio?: number }).devicePixelRatio;
    return typeof raw === "number" && Number.isFinite(raw) && raw > 0 ? raw : 1;
  }

  private syncHardwareScalingLevel(resizeFirst = true): number {
    const dpr = this.readCurrentDpr();
    const targetLevel = computeStageHardwareScalingLevel(dpr, this.hardwareTier, this.lowPower);
    // Sync Babylon's internal `_lastDevicePixelRatio` via `resize()` BEFORE applying the
    // tier-capped hardware scaling level so DPR changes across monitors never double-scale.
    if (resizeFirst) {
      this.engine.resize();
    }
    this.appliedHardwareScalingLevel = targetLevel;
    this.engine.setHardwareScalingLevel(targetLevel);
    return targetLevel;
  }

  private watchDprChanges(): void {
    if (this.dprMediaCleanup) {
      this.dprMediaCleanup();
      this.dprMediaCleanup = null;
    }
    if (this.disposed || typeof window === "undefined" || typeof window.matchMedia !== "function") {
      return;
    }
    const dpr = this.readCurrentDpr();
    let mql: MediaQueryList | null = null;
    try {
      mql = window.matchMedia(`(resolution: ${dpr}dppx)`);
    } catch {
      return;
    }
    if (!mql || typeof mql.addEventListener !== "function") return;
    const onDprChange = (): void => {
      if (this.disposed) return;
      this.syncHardwareScalingLevel(true);
      this.sync2DCanvasBackingSize();
      if (this.isHologramActive()) {
        this.applyOffAxisHologramCamera();
      }
      this.stir();
      this.watchDprChanges();
    };
    mql.addEventListener("change", onDprChange);
    this.dprMediaCleanup = () => {
      mql?.removeEventListener?.("change", onDprChange);
    };
  }

  /** Updates the active hardware VRAM tier, recalculates HiDPI scaling, and enforces 120 Hz clamp on 8gb. */
  setHardwareTier(tier: StageHardwareTier): number {
    this.hardwareTier = tier;
    this.fpsLimiter.setVramTier(tier);
    const level = this.syncHardwareScalingLevel(false);
    this.stir();
    return level;
  }

  /** Returns active graphics backend status (WebGL2 default or opt-in WebGPU + WGSL + fallback telemetry). */
  getGraphicsBackendStatus(): StageGraphicsBackendStatus {
    return { ...this.graphicsBackendStatus };
  }

  /** Returns latest computed cornea catchlight UV parallax offset (`EM-1B`). */
  getEyeHighlightParallax(): EyeHighlightParallaxResult {
    return { ...this.eyeHighlightParallax };
  }

  /** Returns the currently applied Babylon.js hardware scaling level (`1 / effectiveDpr`). */
  getHardwareScalingLevel(): number {
    return this.appliedHardwareScalingLevel;
  }

  /** Returns live diagnostics for GPU-yield 2D rendering mode and its active visual source. */
  getYield2DStatus(): StageYield2DStatus {
    return {
      yielded: this.gpuYieldedTo2D,
      source: this.yield2DSource,
      manifestName: this.yield2DManifestName,
      loadedAssets: this.yield2DRenderer?.getLoadedAssetCount() ?? 0,
    };
  }

  get hasModel(): boolean {
    return this.rig !== null || this.gpuYieldedTo2D;
  }

  private canRunLoop(): boolean {
    return !this.disposed && this.visible && !this.occluded && !this.suspended;
  }

  private is2DOnlyMode(): boolean {
    return this.gpuYieldedTo2D || this.rig?.kind === "sprite2d";
  }

  private shouldPausePhysics(): boolean {
    return (
      this.sleep > 0.99 ||
      this.occluded ||
      this.suspended ||
      this.gpuYieldedTo2D ||
      !this.visible ||
      this.rig?.kind === "sprite2d"
    );
  }

  private syncPhysicsPauseState(): void {
    const pause = this.shouldPausePhysics();
    if (!this.physicsRuntime) return;
    if (pause && this.physicsRegistered) {
      try {
        this.physicsRuntime.unregister();
      } catch {
        // Ignore already-unregistered runtime cleanly.
      }
      this.physicsRegistered = false;
    } else if (!pause && !this.physicsRegistered) {
      try {
        this.physicsRuntime.register(this.scene);
        this.physicsRegistered = true;
      } catch {
        // Ignore disposed runtime cleanly.
      }
    }
  }

  private cancelScheduledTicks(): void {
    if (this.frameRequest !== 0 && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(this.frameRequest);
      this.frameRequest = 0;
    }
    if (this.paceTimer !== null) {
      clearTimeout(this.paceTimer);
      this.paceTimer = null;
    }
  }

  private scheduleImmediateTick(): void {
    if (!this.canRunLoop() || typeof requestAnimationFrame !== "function") return;
    if (this.paceTimer !== null) {
      clearTimeout(this.paceTimer);
      this.paceTimer = null;
    }
    if (this.frameRequest === 0) {
      this.frameRequest = requestAnimationFrame(this.tick);
    }
  }

  private currentPace(now: number): "lively" | "idle" | "asleep" {
    if (this.asleep) return "asleep";
    if (this.focusCompanyMode && this.talkLevel < 0.05 && this.voiceLevel === null && !this.gesture) {
      return "idle";
    }
    const motionPlaying =
      this.activeVmd !== null ||
      this.vrmaClipName !== null ||
      (this.lastMusicFrame?.active ?? false);
    if (motionPlaying || now < this.livelyUntil || this.talkLevel > 0.05 || this.voiceLevel !== null) {
      return "lively";
    }
    return "idle";
  }

  private scheduleNextTick(pace: "lively" | "idle" | "asleep", now: number): void {
    if (!this.canRunLoop() || typeof requestAnimationFrame !== "function") return;
    // `H1.4c` 0 Hz idle GPU settle: once Oculesics springs settle cleanly in calm idle/asleep
    // with zero active clips, gestures, speech, or pending cues, stop scheduling ticks until `stir()`.
    const sleepAtRest = this.asleep ? this.sleep >= 0.99 : this.sleep <= 0.01;
    const canZeroHzSettle =
      this.oculesicsEnabled &&
      this.lastOculesicsFrame?.idleSettled === true &&
      this.lastOculesicsFrame.recommendedRenderHz === 0 &&
      (pace === "idle" || pace === "asleep") &&
      sleepAtRest &&
      !this.thinking &&
      !this.listening &&
      this.talkLevel <= 0.01 &&
      this.voiceLevel === null &&
      !this.gesture &&
      !this.activeVmd &&
      !this.vrmaClipName &&
      !this.isHologramActive() &&
      !(this.lastMusicFrame?.active ?? false) &&
      this.peripheralCueTimer === null;
    if (canZeroHzSettle) {
      this.oculesicsIdleSettled = true;
      return;
    }
    this.oculesicsIdleSettled = false;
    const targetFps = this.fpsLimiter.effectiveFps(pace);
    // Zero-waste render loop (`A-7`): only spin direct rAF at full 60 FPS when lively in 3D;
    // idle, asleep, focus-company, and 2D-yield modes sleep via paced `setTimeout` -> single `rAF`.
    if (pace === "lively" && targetFps >= 60 && !this.is2DOnlyMode()) {
      this.frameRequest = requestAnimationFrame(this.tick);
      return;
    }
    // Average pacing (G28): sleep until the frame is due, so a timer that wakes a little early is
    // not refused and made to wait a whole interval more. Strict pacing keeps its fixed delay.
    if (this.fpsLimiter.activePacing() === "average") {
      const waitMs = this.fpsLimiter.msUntilNextFrame(now, pace);
      if (waitMs <= 4 || typeof setTimeout !== "function") {
        this.frameRequest = requestAnimationFrame(this.tick);
        return;
      }
      this.paceTimer = setTimeout(() => {
        this.paceTimer = null;
        if (!this.canRunLoop()) return;
        this.frameRequest = requestAnimationFrame(this.tick);
      }, waitMs - 4);
      return;
    }
    const intervalMs = Math.round(1000 / Math.max(1, targetFps));
    const delayMs = Math.max(4, intervalMs - 4);
    if (typeof setTimeout === "function") {
      this.paceTimer = setTimeout(() => {
        this.paceTimer = null;
        if (!this.canRunLoop()) return;
        this.frameRequest = requestAnimationFrame(this.tick);
      }, delayMs);
    } else {
      this.frameRequest = requestAnimationFrame(this.tick);
    }
  }

  /**
   * Zero-waste drawing loop (`A-7`): enforces strict FPS cap (`15 | 30 | 60`), sleeps via
   * paced `setTimeout` -> single `rAF` while idle/asleep/2D-yielded, pauses Bullet WASM &
   * VRM SpringBones when asleep/occluded/yielded, and skips WebGL rendering in 2D mode.
   */
  private readonly tick = (now: number): void => {
    this.frameRequest = 0;
    if (!this.canRunLoop()) {
      this.syncPhysicsPauseState();
      return;
    }
    const pace = this.currentPace(now);
    if (this.fpsLimiter.shouldRender(now, pace)) {
      this.syncPhysicsPauseState();
      if (this.is2DOnlyMode()) {
        const dt =
          this.last2DFrameAtMs === null
            ? 1 / Math.max(1, this.fpsLimiter.effectiveFps(pace))
            : Math.max(0.001, Math.min(0.1, (now - this.last2DFrameAtMs) / 1000));
        this.last2DFrameAtMs = now;
        this.step2DFrame(dt);
      } else {
        this.last2DFrameAtMs = null;
        this.engine.beginFrame();
        this.scene.render();
        this.engine.endFrame();
        this.webglRenderCount += 1;
      }
      this.framesDrawn += 1;
      if (now - this.countedSince >= 10_000) {
        console.debug(
          `[stage] ${(this.framesDrawn / ((now - this.countedSince) / 1000)).toFixed(1)} frames a second (${pace}, cap ${this.fpsLimiter.getCap()}, 2d=${this.is2DOnlyMode()})`,
        );
        this.framesDrawn = 0;
        this.countedSince = now;
      }
    }
    this.scheduleNextTick(pace, now);
  };

  /** Something is happening: draw responsively for a little while. */
  private stir(): void {
    const wasSettled = this.oculesicsIdleSettled;
    this.oculesicsIdleSettled = false;
    this.livelyUntil = performance.now() + LIVELY_FOR_MS;
    if (this.canRunLoop() && (this.paceTimer !== null || (wasSettled && this.frameRequest === 0))) {
      // Wake immediately out of a slow idle/asleep timer or 0 Hz idle settle on interaction.
      this.scheduleImmediateTick();
    }
  }

  /** Stops drawing while her window cannot be seen, and picks up again when it can. */
  setVisible(visible: boolean): void {
    if (visible === this.visible) return;
    this.visible = visible;
    this.syncPhysicsPauseState();
    if (!this.canRunLoop()) {
      this.cancelScheduledTicks();
    } else {
      this.livelyUntil = performance.now() + LIVELY_FOR_MS;
      this.scheduleImmediateTick();
    }
    if (this.characterStateFrame) {
      this.characterStateFrame = {
        ...this.characterStateFrame,
        avatarVisible: visible,
      };
    }
  }

  /** Pauses render loop and Bullet/SpringBone physics when the document is hidden/occluded (`A-7`). */
  setOccluded(occluded: boolean): void {
    if (occluded === this.occluded) return;
    this.occluded = occluded;
    if (this.hologramWebcamDriver) {
      void this.hologramWebcamDriver.setGuardState({ hidden: occluded });
    }
    this.syncPhysicsPauseState();
    if (!this.canRunLoop()) {
      this.cancelScheduledTicks();
    } else {
      this.livelyUntil = performance.now() + LIVELY_FOR_MS;
      this.scheduleImmediateTick();
    }
  }

  /**
   * Explicit render suspension hook for `ResourceGovernor` (`R-2`) & `AttentionArbiter` (`S-3`)
   * during fullscreen gaming, heavy local VRAM work, or occlusion.
   */
  suspendRender(suspended = true): void {
    if (suspended === this.suspended) return;
    this.suspended = suspended;
    this.syncPhysicsPauseState();
    if (!this.canRunLoop()) {
      this.cancelScheduledTicks();
    } else {
      this.livelyUntil = performance.now() + LIVELY_FOR_MS;
      this.scheduleImmediateTick();
    }
  }

  /** Convenience inverse of `suspendRender(true)`. */
  resumeRender(): void {
    this.suspendRender(false);
  }

  private sync2DCanvasBackingSize(): void {
    if (!this.canvas2d) return;
    const w = this.canvas2d.clientWidth || this.canvas.clientWidth || 280;
    const h = this.canvas2d.clientHeight || this.canvas.clientHeight || 430;
    if (w > 0 && h > 0 && (this.canvas2d.width !== w || this.canvas2d.height !== h)) {
      this.canvas2d.width = w;
      this.canvas2d.height = h;
    }
  }

  private setCanvasVisibilityForMode(show2D: boolean): void {
    if (this.canvas2d) {
      this.canvas2d.hidden = !show2D;
    }
    if (typeof this.canvas === "object" && this.canvas !== null && "hidden" in this.canvas) {
      this.canvas.hidden = show2D && this.canvas2d !== null;
    }
  }

  /**
   * Real GPU-yield 2D mode (`A-7`): suspends WebGL 3D rendering & physics immediately and
   * renders Astra onto the dedicated `<canvas id="stage-2d">` using the bundled MIT 2D layered
   * sprite rig (`assets/models/sample-2d-rig/rig.json`) by default — with live blink, visemes,
   * gaze, and mood at zero WebGL draw calls — gracefully falling back to a cached 2D avatar
   * portrait snapshot or `drawProcedural2DCompanion` only if the manifest fails to load.
   */
  async yieldGpuTo2D(
    options: {
      manifest?: LayeredSpriteRigManifest;
      baseUrl?: string;
      ctx?: Canvas2DContextLike | null;
      loadAsset?: (assetPath: string) => Promise<unknown>;
      portraitSnapshot?: string | null;
    } = {},
  ): Promise<{ yielded: true; mode: "2d-sprite"; webglPaused: true }> {
    // Capture an optional 2D portrait snapshot BEFORE hiding the WebGL canvas (zero extra WebGL
    // draw calls) so we have a graceful visual fallback if a 2D manifest ever fails to load.
    if (!this.gpuYieldedTo2D && this.rig && this.rig.kind !== "sprite2d") {
      try {
        if (typeof this.canvas.toDataURL === "function") {
          const captured = this.canvas.toDataURL("image/png");
          if (typeof captured === "string" && captured.startsWith("data:image/")) {
            this.yield2DCachedPortraitDataUrl = captured;
          }
        }
      } catch {
        // Ignore tainted or headless canvas snapshot errors cleanly.
      }
    }

    this.gpuYieldedTo2D = true;
    this.syncPhysicsPauseState();
    this.sync2DCanvasBackingSize();
    this.setCanvasVisibilityForMode(true);

    if (this.rig?.kind !== "sprite2d") {
      if (this.yield2DRenderer) {
        await this.yield2DRenderer.dispose();
        this.yield2DRenderer = null;
      }
      this.yield2DPortraitImage = null;
      this.yield2DSource = "none";
      this.yield2DManifestName = null;

      const ctx = options.ctx !== undefined ? options.ctx : acquireDedicated2DContext(this.canvas2d);
      this.yield2DCtx = ctx;

      let resolvedManifest = options.manifest;
      let resolvedLoadAsset = options.loadAsset;
      if (!resolvedManifest) {
        try {
          const bundled = getBundledYield2DOptions();
          resolvedManifest = bundled.manifest;
          if (!resolvedLoadAsset && !options.baseUrl) {
            resolvedLoadAsset = bundled.loadAsset;
          }
        } catch (error) {
          console.warn("[stage] bundled sample-2d-rig unavailable; using fallback:", error);
        }
      }

      let loadedManifestRenderer: Canvas2DAvatarRenderer | null = null;
      if (resolvedManifest) {
        const candidate = new Canvas2DAvatarRenderer({
          ctx,
          baseUrl: options.baseUrl,
          loadAsset: resolvedLoadAsset,
        });
        try {
          await candidate.load(resolvedManifest);
          if (candidate.getLoadedAssetCount() > 0) {
            loadedManifestRenderer = candidate;
            this.yield2DSource = "manifest";
            this.yield2DManifestName = resolvedManifest.name;
          } else {
            await candidate.dispose();
          }
        } catch (error) {
          console.warn("[stage] 2D yield rig failed to load; falling back:", error);
          await candidate.dispose();
        }
      }

      if (loadedManifestRenderer) {
        this.yield2DRenderer = loadedManifestRenderer;
      } else {
        // Fallback 1: cached 2D avatar portrait snapshot (when available and decodable).
        const snapshotUrl =
          options.portraitSnapshot !== undefined
            ? options.portraitSnapshot
            : this.yield2DCachedPortraitDataUrl;
        const portraitImg = snapshotUrl ? await decodePortraitSnapshotDataUrl(snapshotUrl) : null;
        if (portraitImg) {
          this.yield2DPortraitImage = portraitImg;
          this.yield2DSource = "portrait-snapshot";
          this.yield2DRenderer = null;
        } else {
          // Fallback 2 (last resort): lightweight zero-WebGL procedural 2D companion.
          this.yield2DRenderer = new Canvas2DAvatarRenderer({ ctx });
          this.yield2DSource = "procedural";
        }
      }
    }

    // Draw one immediate 2D frame so `#stage-2d` is never blank on transition.
    this.step2DFrame(1 / 30);
    if (this.canRunLoop()) {
      this.scheduleImmediateTick();
    }
    return { yielded: true, mode: "2d-sprite", webglPaused: true };
  }

  /** Exits GPU-yield 2D mode and restores normal 3D WebGL stage rendering. */
  restoreGpuFrom2D(): { yielded: false; webglPaused: boolean } {
    if (!this.gpuYieldedTo2D) {
      return { yielded: false, webglPaused: this.rig?.kind === "sprite2d" };
    }
    this.gpuYieldedTo2D = false;
    if (this.yield2DRenderer) {
      void this.yield2DRenderer.dispose();
      this.yield2DRenderer = null;
    }
    this.yield2DCtx = null;
    this.yield2DPortraitImage = null;
    this.yield2DSource = "none";
    this.yield2DManifestName = null;
    const still2D = this.rig?.kind === "sprite2d";
    this.setCanvasVisibilityForMode(still2D);
    this.syncPhysicsPauseState();
    this.last2DFrameAtMs = null;
    this.stir();
    if (this.canRunLoop()) {
      this.scheduleImmediateTick();
    }
    return { yielded: false, webglPaused: still2D };
  }

  /**
   * Mandatory VRAM Invariant (`EM-9` / Roadmap v2 §3A):
   * Clean `stageContextYield` controller hook so Avatar Studio yields the main Stage's 3D
   * WebGL/WebGPU context BEFORE creating a Studio 3D context (8–16 GB GPUs never hold two
   * active 3D contexts simultaneously) and automatically restores main Stage 3D on Studio
   * close, unmount, or error.
   */
  readonly stageContextYield = {
    acquire: async (
      sessionId: string,
      reason = "avatar-studio-open",
      yieldOptions?: {
        manifest?: LayeredSpriteRigManifest;
        baseUrl?: string;
        ctx?: Canvas2DContextLike | null;
        loadAsset?: (assetPath: string) => Promise<unknown>;
        portraitSnapshot?: string | null;
      },
    ): Promise<{ yielded: true; webglPaused: true; activeSessions: string[] }> => {
      const id = sessionId.trim() || "studio-default";
      this.studioContextYieldLeases.add(id);
      this.studioYieldReason = reason;
      if (!this.gpuYieldedTo2D) {
        this.studioYieldOwnedGpu2D = true;
        await this.yieldGpuTo2D(yieldOptions ?? getBundledYield2DOptions());
      }
      return {
        yielded: true,
        webglPaused: true,
        activeSessions: [...this.studioContextYieldLeases],
      };
    },
    release: (
      sessionId: string,
    ): { yielded: boolean; webglPaused: boolean; activeSessions: string[] } => {
      const id = sessionId.trim() || "studio-default";
      this.studioContextYieldLeases.delete(id);
      if (this.studioContextYieldLeases.size === 0) {
        this.studioYieldReason = null;
        if (this.studioYieldOwnedGpu2D) {
          this.studioYieldOwnedGpu2D = false;
          const restored = this.restoreGpuFrom2D();
          return {
            yielded: restored.yielded,
            webglPaused: restored.webglPaused,
            activeSessions: [],
          };
        }
      }
      return {
        yielded: this.gpuYieldedTo2D,
        webglPaused: this.gpuYieldedTo2D || this.rig?.kind === "sprite2d",
        activeSessions: [...this.studioContextYieldLeases],
      };
    },
    releaseAll: (): { yielded: boolean; webglPaused: boolean; activeSessions: string[] } => {
      this.studioContextYieldLeases.clear();
      this.studioYieldReason = null;
      if (this.studioYieldOwnedGpu2D) {
        this.studioYieldOwnedGpu2D = false;
        const restored = this.restoreGpuFrom2D();
        return {
          yielded: restored.yielded,
          webglPaused: restored.webglPaused,
          activeSessions: [],
        };
      }
      return {
        yielded: this.gpuYieldedTo2D,
        webglPaused: this.gpuYieldedTo2D || this.rig?.kind === "sprite2d",
        activeSessions: [],
      };
    },
    status: (): {
      active: boolean;
      mainStageYielded: boolean;
      activeSessions: string[];
      reason: string | null;
    } => ({
      active: this.studioContextYieldLeases.size > 0,
      mainStageYielded: this.gpuYieldedTo2D,
      activeSessions: [...this.studioContextYieldLeases],
      reason: this.studioYieldReason,
    }),
  };

  /**
   * Calm 15 FPS "body-doubling" posture for `deep_focus` (`A-4`): switches to `focused-stand`,
   * caps rendering to 15 FPS, and restores the user's prior idle preset & FPS cap when turned off.
   */
  setFocusCompanyMode(
    active: boolean,
  ): { active: boolean; idlePreset: IdleLoopPreset; fpsCap: StageFpsCap } {
    if (active === this.focusCompanyMode) {
      return {
        active: this.focusCompanyMode,
        idlePreset: this.idlePreset,
        fpsCap: this.fpsLimiter.getCap(),
      };
    }
    this.focusCompanyMode = active;
    if (active) {
      this.focusCompanySaved = {
        idlePreset: this.idlePreset,
        fpsCap: this.fpsLimiter.getCap(),
      };
      this.idlePreset = "focused-stand";
      this.idleFlourishes.reset(this.clock, "focused-stand");
      this.fpsLimiter.setCap(15);
      this.paralinguisticTarget = { leanForward: -0.05, headTiltDeg: 0, energyScale: 0.82 };
    } else if (this.focusCompanySaved) {
      this.idlePreset = this.focusCompanySaved.idlePreset;
      this.idleFlourishes.reset(this.clock, this.idlePreset);
      this.fpsLimiter.setCap(this.focusCompanySaved.fpsCap);
      this.focusCompanySaved = null;
      this.paralinguisticTarget = { leanForward: 0, headTiltDeg: 0, energyScale: 1 };
    }
    this.stir();
    return {
      active: this.focusCompanyMode,
      idlePreset: this.idlePreset,
      fpsCap: this.fpsLimiter.getCap(),
    };
  }

  isFocusCompanyMode(): boolean {
    return this.focusCompanyMode;
  }

  /** Returns live diagnostics of the zero-waste render loop, 2D yield state, and physics pause. */
  getRenderLoopStatus(): StageRenderLoopStatus {
    return {
      visible: this.visible,
      occluded: this.occluded,
      suspended: this.suspended,
      gpuYieldedTo2D: this.gpuYieldedTo2D,
      is2DOnly: this.is2DOnlyMode(),
      physicsPaused: this.shouldPausePhysics(),
      bulletPhysicsInitialized: this.bulletWasmInitialized,
      focusCompanyMode: this.focusCompanyMode,
      sleep: Number(this.sleep.toFixed(4)),
      currentBlink: Number(this.currentBlink.toFixed(4)),
      webglRenderCount: this.webglRenderCount,
      twoDRenderCount: this.twoDRenderCount,
      rafScheduled: this.frameRequest !== 0,
      paceTimerActive: this.paceTimer !== null,
      idleSettled: this.oculesicsIdleSettled,
      recommendedRenderHz: this.oculesicsIdleSettled ? 0 : 60,
    };
  }

  getAvatarVisible(): boolean {
    return this.visible;
  }

  getCharacterStateFrame(): CharacterStateFrame | null {
    return this.characterStateFrame ? cloneCharacterStateFrame(this.characterStateFrame) : null;
  }

  /** Subscribes to coherent caption + voice-cue fallback frames emitted while the avatar canvas is hidden. */
  onAvatarHiddenFallback(listener: (frame: CharacterStateFrame) => void): () => void {
    this.avatarHiddenFallbackListeners.add(listener);
    return () => {
      this.avatarHiddenFallbackListeners.delete(listener);
    };
  }

  /**
   * Drives stage gaze, expression, posture, and avatar-hidden fallback cleanly from one
   * authoritative `CharacterStateFrame`. When `avatarVisible: false`, avoids waking the
   * WebGL render loop while emitting synchronized caption + voice-cue fallback events.
   */
  applyCharacterStateFrame(frame: CharacterStateFrame): StageCharacterStateApplication {
    const prevState = this.characterStateFrame?.state ?? null;
    const cloned = cloneCharacterStateFrame(frame);
    this.characterStateFrame = cloned;

    if (cloned.avatarVisible !== this.visible) {
      this.setVisible(cloned.avatarVisible);
    }

    const gaze = resolveStageGazeForCharacterState(cloned, this.activeWindowDir);
    const postureHint = postureHintForCharacterState(cloned);
    this.mood = cloned.expression.mood;
    this.thinking = cloned.state === "thinking";
    this.listening = cloned.state === "listening";
    this.paralinguisticTarget = {
      leanForward: Math.max(-1, Math.min(1, postureHint.leanForward)),
      headTiltDeg: Math.max(-12, Math.min(12, postureHint.headTiltDeg)),
      energyScale: Math.max(0.6, Math.min(1.6, postureHint.energyScale)),
    };
    this.gazeTarget = { x: gaze.x, y: gaze.y };
    if (this.oculesicsEnabled && !this.handsOff) {
      if (cloned.gaze.target === "active_window") {
        this.procedural.setSharedAttentionGaze({
          targetKind: "active_window",
          dx: gaze.x,
          dy: gaze.y,
          confidence: 0.8,
        });
      } else {
        this.procedural.setSharedAttentionGaze(null);
      }
    }

    const canvasDriven = this.visible;
    if (canvasDriven) {
      if (prevState !== cloned.state) {
        switch (cloned.state) {
          case "verified_complete":
            this.play("nod");
            break;
          case "waiting_approval":
          case "listening":
            this.play("perk");
            break;
          case "thinking":
            this.play("think");
            break;
          case "error_alert":
            this.play("shake");
            break;
          case "recap":
            this.play("wave");
            break;
          default:
            break;
        }
      }
      this.stir();
    } else {
      for (const listener of this.avatarHiddenFallbackListeners) {
        try {
          listener(cloneCharacterStateFrame(cloned));
        } catch {
          // Isolate fallback listener errors from stage state updates.
        }
      }
    }

    return {
      state: cloned.state,
      avatarVisible: this.visible,
      canvasDriven,
      mood: cloned.expression.mood,
      expression: cloned.expression.expression,
      posture: cloned.expression.posture,
      gazeTarget: cloned.gaze.target,
      gaze,
      voiceCue: cloned.voice.cue,
      prosody: cloned.voice.prosody,
      captionBadge: cloned.caption.badge,
      captionText: this.visible ? cloned.caption.text : cloned.caption.avatarHiddenFallback,
      avatarHiddenFallback: cloned.caption.avatarHiddenFallback,
    };
  }

  /** Enforces a strict user-selectable stage FPS cap (`15 | 30 | 60`). */
  setFpsCap(cap: StageFpsCap): StageFpsCap {
    const applied = this.fpsLimiter.setCap(cap);
    this.stir();
    return applied;
  }

  getFpsCap(): StageFpsCap {
    return this.fpsLimiter.getCap();
  }

  /** Caps stage FPS (30/15/4) and locks DPR scaling to 1.0x for battery-conscious laptops. */
  setLowPowerMode(on: boolean): void {
    if (on === this.lowPower) return;
    this.lowPower = on;
    this.fpsLimiter.setLowPower(on);
    this.syncHardwareScalingLevel(false);
    this.stir();
  }

  /**
   * "Full frame rate on any refresh rate" (G28): average pacing instead of strict. It applies only
   * while low power is off; strict pacing stays the default.
   */
  setFullFrameRate(on: boolean): void {
    const pacing = on === true ? "average" : "strict";
    if (this.fpsLimiter.getPacing() === pacing) return;
    this.fpsLimiter.setPacing(pacing);
    this.stir();
  }

  /** Opt-in 120 Hz lively pacing toggle (hard-clamped <= 60 Hz on battery power or 8gb VRAM tier). */
  setHighRefresh120Hz(enabled: boolean): HighRefreshPacingDecision {
    const decision = this.fpsLimiter.setHighRefresh120Hz(enabled);
    this.stir();
    return decision;
  }

  /** Updates battery power state, hard-clamping 120 Hz pacing <= 60 Hz while unplugged. */
  setBatteryPower(onBattery: boolean): HighRefreshPacingDecision {
    const decision = this.fpsLimiter.setBatteryPower(onBattery);
    this.stir();
    return decision;
  }

  getHighRefreshPacingPolicy(): HighRefreshPacingDecision {
    return this.fpsLimiter.getPacingPolicy();
  }

  // --- Phase 3.3 Tactile Embodied Presence Controls ------------------------

  /** Configures optional window-top / taskbar sitting mode (`off | window-top | taskbar | auto`). */
  setSittingMode(mode: SittingMode): void {
    this.sitting.setMode(mode);
    this.stir();
  }

  getSittingMode(): SittingMode {
    return this.sitting.getMode();
  }

  /** Updates active window rect & cursor geometry for smooth window-top/taskbar sitting. */
  updateSittingGeometry(input: SittingUpdateInput, dtSec = 1 / 60): SittingPlacement {
    const placement = this.sitting.step(dtSec, input);
    const slideVel = (placement.slideAsideOffsetPx - this.lastSlideOffsetPx) / Math.max(0.016, dtSec);
    this.lastSlideOffsetPx = placement.slideAsideOffsetPx;
    if (Math.abs(slideVel) > 25) {
      this.wind.injectImpulse(Math.max(-1.8, Math.min(1.8, -slideVel / 320)), 0, 0);
    }
    this.dockFacingDegTarget = placement.facingYawDeg;
    if (placement.slidingAside) this.stir();
    return placement;
  }

  getSittingPlacement(): SittingPlacement | null {
    return this.sitting.currentPlacement();
  }

  /** Pointer interaction hooks for tactile head-pat and poke hit regions. */
  handlePointerDown(normX: number, normY: number, nowMs = performance.now()): TouchRegion {
    return this.touch.onPointerDown(normX, normY, nowMs, this.framing);
  }

  handlePointerMove(normX: number, normY: number, nowMs = performance.now()): TouchReactionEvent | null {
    return this.touch.onPointerMove(normX, normY, nowMs, this.framing);
  }

  handlePointerUp(normX: number, normY: number, nowMs = performance.now()): TouchReactionEvent | null {
    return this.touch.onPointerUp(normX, normY, nowMs, this.framing);
  }

  onTouchReaction(listener: (event: TouchReactionEvent) => void): () => void {
    return this.touch.onReaction(listener);
  }

  onTouchAudioCue(listener: (cue: TouchAudioCue, event: TouchReactionEvent) => void): () => void {
    return this.touch.onAudioCue(listener);
  }

  setTouchAudioEnabled(enabled: boolean): void {
    this.touchAudioEnabled = enabled;
  }

  /**
   * Triggers a bundled PMX/VRM expression (`照れ` blush, `ウィンク` wink, `ヘイロー` halo)
   * with smooth approach and timed decay.
   */
  triggerPmxExpression(kind: PmxExpressionKind, weight = 0.85, holdMs = 1800): void {
    const clamped = Math.max(0, Math.min(1, weight));
    const until = performance.now() + Math.max(120, holdMs);
    if (kind === "blush") {
      this.pmxBlushTarget = clamped;
      this.pmxBlushUntil = Math.max(this.pmxBlushUntil, until);
    } else if (kind === "wink") {
      this.activeWinkSide = this.procedural.consumeAlternatingWinkSide();
      this.pmxWinkTarget = clamped;
      this.pmxWinkUntil = Math.max(this.pmxWinkUntil, until);
    } else if (kind === "halo") {
      this.pmxHalo = clamped;
    }
    this.stir();
  }

  /** Playful cheek double-tap reaction: `ウィンク` wink + `照れ` blush + upbeat pose + soft boop. */
  triggerPlayfulCheekReaction(): void {
    this.setMood("smug");
    this.play("perk");
    this.touchSquishDeg = -3.6;
    this.triggerPmxExpression("wink", 0.95, 520);
    this.triggerPmxExpression("blush", 0.72, 2200);
    this.wind.injectImpulse(-0.4, -0.15, 0.12);
    if (this.touchAudioEnabled) {
      playSubtleTactileCue({
        id: "playful-squeak",
        pitchHz: 680,
        durationMs: 115,
        gain: 0.08,
      });
    }
    this.stir();
  }

  /**
   * Fast 5-capsule CPU silhouette hit-test (`~0.02 ms`, ZERO WebGL `readPixels()` calls).
   * Used for click-through outside the avatar silhouette and active DOM UI.
   */
  hitTestSilhouette(clientX: number, clientY: number): boolean {
    if (!this.rig && !this.gpuYieldedTo2D) return false;
    const activeCanvas = this.is2DOnlyMode() && this.canvas2d ? this.canvas2d : this.canvas;
    const rect = activeCanvas.getBoundingClientRect();
    const width = rect.width > 0 ? rect.width : activeCanvas.clientWidth || 280;
    const height = rect.height > 0 ? rect.height : activeCanvas.clientHeight || 430;
    const localX = clientX - rect.left;
    const localY = clientY - rect.top;
    if (localX < 0 || localY < 0 || localX > width || localY > height) return false;

    if (this.is2DOnlyMode() || !this.rig) {
      const nx = localX / width;
      const ny = localY / height;
      return this.touch.hitTest(nx, ny, this.framing) !== "none";
    }

    const vpMatrix = this.camera.getTransformationMatrix().asArray();
    const shifted = { ...this.baseBounds, centerX: this.baseBounds.centerX + this.workShift.world };
    const capsules = buildAvatarProxyCapsules(shifted);
    return hitTestAvatarCapsules(localX, localY, capsules, vpMatrix, width, height).hit;
  }

  /** Configures VRM SpringBone & MMD Bullet wind physics modulation. */
  setWindPhysics(patch: Partial<WindPhysicsConfig>): WindPhysicsConfig {
    const next = this.wind.setConfig(patch);
    this.stir();
    return next;
  }

  getWindPhysics(): WindPhysicsConfig {
    return this.wind.getConfig();
  }

  injectWindImpulse(vx: number, vy = 0, vz = 0): void {
    this.wind.injectImpulse(vx, vy, vz);
    this.stir();
  }

  /** Enables/configures the lightweight FFT music-reactive sway/dance hook. */
  setMusicReactiveEnabled(enabled: boolean): void {
    this.music.setEnabled(enabled);
    if (!enabled) this.lastMusicFrame = null;
    this.stir();
  }

  setMusicReactiveConfig(patch: Partial<MusicReactiveConfig>): MusicReactiveConfig {
    const next = this.music.setConfig(patch);
    this.stir();
    return next;
  }

  /** Feeds WebAudio `AnalyserNode` FFT bins (`Uint8Array` 0..255 or normalized `0..1` floats). */
  feedMusicSpectrum(bins: ArrayLike<number>, nowMs = performance.now()): MusicReactiveFrame {
    const frame = this.music.feedFrequencyBins(bins, nowMs);
    this.lastMusicFrame = frame;
    if (frame.active) this.stir();
    return frame;
  }

  /** Backward-compatible alias for `feedMusicSpectrum(...)`. */
  feedAudioSpectrum(bins: ArrayLike<number>, nowMs = performance.now()): MusicReactiveFrame {
    return this.feedMusicSpectrum(bins, nowMs);
  }

  /** Returns live zero-LLM co-listening music-reactive status and latest sway/beat frame. */
  getMusicReactiveState(): { enabled: boolean; frame: MusicReactiveFrame | null } {
    return {
      enabled: this.music.enabled,
      frame: this.lastMusicFrame ? { ...this.lastMusicFrame } : null,
    };
  }

  /** Feeds raw mono PCM audio samples into the lightweight Goertzel beat/sway analyzer. */
  feedAudioPcm(
    pcm: ArrayLike<number>,
    sampleRateHz = 16_000,
    nowMs = performance.now(),
  ): MusicReactiveFrame {
    const frame = this.music.feedPcmSamples(pcm, sampleRateHz, nowMs);
    this.lastMusicFrame = frame;
    if (frame.active) this.stir();
    return frame;
  }

  /** Uses an opaque navy backdrop in Solid-Docked window mode instead of transparent overlay compositing. */
  setSolidBackdrop(on: boolean): void {
    if (on === this.solidBackdrop) return;
    this.solidBackdrop = on;
    if (this.roomPreset === "none") {
      this.scene.clearColor = on
        ? new Color4(0x14 / 255, 0x18 / 255, 0x24 / 255, 1)
        : new Color4(0, 0, 0, 0);
    }
    this.stir();
  }

  /** Orients Astra slightly toward the desktop center when docked on left/right monitor edges. */
  setDockEdge(edge: DockEdge): void {
    this.dockFacingDegTarget = facingYawForEdge(edge);
    this.stir();
  }

  private disposeRoomScene(): void {
    if (!this.roomGroup) return;
    for (const child of this.roomGroup.getChildren()) {
      const asMesh = child as Mesh;
      asMesh.material?.dispose();
      asMesh.dispose?.();
    }
    this.roomGroup.dispose();
    this.roomGroup = null;
  }

  /** Builds or removes lightweight procedural 3D desk/room scenery behind the character. */
  setRoomScene(preset: RoomScenePreset): void {
    if (preset === this.roomPreset && this.roomGroup) return;
    this.roomPreset = preset;
    this.disposeRoomScene();
    const spec = ROOM_SCENE_SPECS[preset];
    if (preset === "none") {
      this.scene.clearColor = this.solidBackdrop
        ? new Color4(0x14 / 255, 0x18 / 255, 0x24 / 255, 1)
        : new Color4(0, 0, 0, 0);
      this.stir();
      return;
    }

    const [cr, cg, cb, ca] = spec.backdropColor;
    this.scene.clearColor = new Color4(cr, cg, cb, ca);
    const group = new TransformNode(`room:${preset}`, this.scene);
    const floorMat = new StandardMaterial(`room-floor-mat:${preset}`, this.scene);
    floorMat.diffuseColor = new Color3(spec.floorColor[0], spec.floorColor[1], spec.floorColor[2]);
    floorMat.specularColor = new Color3(0.05, 0.05, 0.05);

    const floor = CreateGround(`room-floor:${preset}`, { width: 42, height: 32 }, this.scene);
    floor.position = new Vector3(0, -0.05, 4);
    floor.material = floorMat;
    floor.parent = group;

    const deskMat = new StandardMaterial(`room-desk-mat:${preset}`, this.scene);
    deskMat.diffuseColor = new Color3(spec.deskColor[0], spec.deskColor[1], spec.deskColor[2]);
    deskMat.specularColor = new Color3(0.12, 0.12, 0.12);

    const deskTop = CreateBox(`room-desk:${preset}`, { width: 22, height: 0.9, depth: 8 }, this.scene);
    deskTop.position = new Vector3(0, 6.2, 11);
    deskTop.material = deskMat;
    deskTop.parent = group;

    const accentMat = new StandardMaterial(`room-accent-mat:${preset}`, this.scene);
    accentMat.emissiveColor = new Color3(
      spec.accentColor[0] * 0.45,
      spec.accentColor[1] * 0.45,
      spec.accentColor[2] * 0.45,
    );
    accentMat.diffuseColor = new Color3(spec.accentColor[0], spec.accentColor[1], spec.accentColor[2]);

    const accentStrip = CreateBox(`room-accent:${preset}`, { width: 16, height: 0.35, depth: 0.4 }, this.scene);
    accentStrip.position = new Vector3(0, 7.0, 14.2);
    accentStrip.material = accentMat;
    accentStrip.parent = group;

    this.roomGroup = group;
    this.stir();
  }

  private applyLightingState(state: StageLightingState): void {
    this.currentLighting = state;
    this.baseLighting = { skyIntensity: state.skyIntensity, sunIntensity: state.sunIntensity };
    this.skyLight.diffuse = new Color3(state.skyColor[0], state.skyColor[1], state.skyColor[2]);
    this.skyLight.groundColor = new Color3(
      state.groundColor[0],
      state.groundColor[1],
      state.groundColor[2],
    );
    this.skyLight.intensity = state.skyIntensity * this.framing.rimLight;
    this.sunLight.diffuse = new Color3(state.sunColor[0], state.sunColor[1], state.sunColor[2]);
    this.sunLight.direction = new Vector3(
      state.sunDirection[0],
      state.sunDirection[1],
      state.sunDirection[2],
    );
    this.sunLight.intensity = state.sunIntensity * this.framing.rimLight;
    this.scene.ambientColor = new Color3(
      state.ambientColor[0],
      state.ambientColor[1],
      state.ambientColor[2],
    );
    const mtoonLighting = stageLightingToMtoonUniforms(state, this.framing.rimLight);
    this.rig?.vrmRig?.updateLighting(mtoonLighting);
    this.mmdAnimeShader.updateLighting(mtoonLighting);
    if (!this.suspended && !this.gpuYieldedTo2D) {
      this.stir();
    }
  }

  /**
   * Applies a Controls Island Stage Lighting Mood preset (`Studio` / `Warm` / `Hologram` / `Focus`)
   * while strictly preserving 0-FPS suspension and 2D GPU-yield invariants.
   */
  setLightingMood(mood: StageLightingMood): StageLightingState {
    this.lightingMood = mood;
    this.lightingMode = "mood";
    const state = getStageLightingMoodState(mood);
    this.applyLightingState(state);
    return state;
  }

  getLightingMood(): StageLightingMood {
    return this.lightingMood;
  }

  setLightingMode(mode: "default" | "time-of-day" | "screen-ambient", now = new Date()): void {
    this.lightingMode = mode;
    if (mode === "default") {
      this.baseLighting = { skyIntensity: 0.35, sunIntensity: 0.85 };
      this.skyLight.intensity = 0.35 * this.framing.rimLight;
      this.sunLight.intensity = 0.85 * this.framing.rimLight;
      this.sunLight.direction = new Vector3(0.4, -1, 1);
      this.scene.ambientColor = new Color3(0.5, 0.5, 0.5);
      this.rig?.vrmRig?.updateLighting(null);
      this.mmdAnimeShader.updateLighting(null);
      if (!this.suspended && !this.gpuYieldedTo2D) {
        this.stir();
      }
      return;
    }
    this.applyTimeOfDayLighting(now);
  }

  /**
   * Toggles the optional Cortana Hologram Shader (`A-5`) across both PMX and VRM/GLB rigs:
   * translucent cyan/configurable Fresnel rim glow, animated horizontal scanlines, and
   * floating holographic foot-ring projection beneath the avatar.
   */
  setHologramShader(
    enabled: boolean,
    options?: CortanaHologramOptions,
  ): CortanaHologramShaderState {
    const state = this.cortanaHologram.setEnabled(enabled, options);
    this.mmdAnimeShader.setSuppressedByHologram(enabled);
    if (!this.suspended && !this.gpuYieldedTo2D) {
      this.stir();
    }
    return state;
  }

  getHologramShaderState(): CortanaHologramShaderState {
    return this.cortanaHologram.getState();
  }

  getMmdAnimeShaderState(): MmdAnimeShaderState {
    return this.mmdAnimeShader.getState();
  }

  /** Triggers a Cortana beam-in materialization sweep on the active hologram shader (`EM-1B`). */
  triggerCortanaBeamIn(durationSec?: number): CortanaHologramShaderState {
    this.cortanaHologram.triggerBeamIn(durationSec);
    if (!this.suspended && !this.gpuYieldedTo2D) this.stir();
    return this.cortanaHologram.getState();
  }

  /** Fires a bounded brief Cortana hologram glitch pulse (suppressed under reduced-motion). */
  triggerCortanaGlitchPulse(intensity?: number, durationSec?: number): CortanaHologramShaderState {
    this.cortanaHologram.triggerGlitchPulse(intensity, durationSec);
    if (!this.suspended && !this.gpuYieldedTo2D) this.stir();
    return this.cortanaHologram.getState();
  }

  /**
   * Electron-local 12 Hz geometry-only screen-relative cursor direction `(dx, dy)` in `[-1, 1]`
   * (`A-4`): lets Astra casually track desktop pointer activity without a webcam, zero titles/text,
   * and never crossing `R-1` JSON-RPC.
   */
  setDesktopCursorDirection(dx: number, dy: number, nowMs = performance.now()): boolean {
    if (!Number.isFinite(dx) || !Number.isFinite(dy)) return false;
    // Enforce 12 Hz (~83 ms) max ingestion cadence to avoid wasting main/renderer cycles.
    if (nowMs - this.lastDesktopCursorSampleMs < 80) {
      return false;
    }
    this.lastDesktopCursorSampleMs = nowMs;
    this.desktopCursorDir = {
      dx: Math.max(-1, Math.min(1, dx)),
      dy: Math.max(-1, Math.min(1, dy)),
      updatedAtMs: nowMs,
    };
    return true;
  }

  clearDesktopCursorDirection(): void {
    this.desktopCursorDir = null;
    this.lastDesktopCursorSampleMs = -Infinity;
  }

  getDesktopCursorDirection(): { dx: number; dy: number } | null {
    return this.desktopCursorDir
      ? { dx: this.desktopCursorDir.dx, dy: this.desktopCursorDir.dy }
      : null;
  }

  /**
   * Semantic zero-LLM tool choreography (`A-4`): maps `BrainEvent` tool `activity` labels
   * into contextual active-window / holo-console glances, posture shifts, and rate-limited gestures.
   */
  applyToolActivityChoreography(
    label: string,
    nowMs = performance.now(),
  ): ToolChoreographyDirective {
    const directive = resolveToolActivityChoreography(label);
    this.toolChoreographyActive = true;
    this.paralinguisticTarget = {
      leanForward: directive.posture.leanForward,
      headTiltDeg: directive.posture.headTiltDeg,
      energyScale: directive.posture.energyScale,
    };
    if (directive.mood) {
      this.setMood(directive.mood);
    }
    if (directive.glanceToActiveWindow) {
      const targetDir = this.activeWindowDir ?? { dx: 0.48, dy: 0.08 };
      this.lookAt(targetDir.dx * 0.8, targetDir.dy * 0.6);
    }
    if (nowMs - this.lastToolChoreographyAtMs >= 1100 || directive.category === "error") {
      this.lastToolChoreographyAtMs = nowMs;
      this.play(directive.gesture);
    }
    this.stir();
    return directive;
  }

  /** Zero-LLM tool outcome reaction (`A-4`): subtle nod on success, worried shrug on error. */
  applyToolOutcomeChoreography(outcome: "success" | "error" | "denied"): void {
    this.toolChoreographyActive = false;
    if (outcome === "success") {
      this.paralinguisticTarget = { leanForward: 0.05, headTiltDeg: 0, energyScale: 1.02 };
      this.lookAt(0, 0.05);
      this.play("nod");
    } else if (outcome === "error") {
      this.setMood("worried");
      this.paralinguisticTarget = { leanForward: -0.1, headTiltDeg: -5, energyScale: 0.88 };
      this.play("shrug");
    } else {
      this.paralinguisticTarget = { leanForward: 0, headTiltDeg: 0, energyScale: 0.96 };
      this.lookAt(0, 0);
    }
    this.stir();
  }

  /** Zero-LLM streaming punctuation/emphasis beat gestures (`?` tilt, `!` perk, `**...**` nod). */
  processSpeechTextDelta(delta: string, nowMs = performance.now()): SpeechBeatEvent | null {
    const beat = this.speechBeat.push(delta, nowMs);
    if (!beat) return null;
    this.speechCueBoost = {
      eyebrowRaise: beat.eyebrowRaise,
      headTiltDeg: beat.headTiltDeg,
    };
    if (!this.gesture) {
      this.play(beat.gesture);
    }
    this.stir();
    return beat;
  }

  resetSpeechChoreography(): void {
    this.speechBeat.reset();
    this.speechCueBoost = { eyebrowRaise: 0, headTiltDeg: 0 };
    if (this.toolChoreographyActive) {
      this.toolChoreographyActive = false;
      this.paralinguisticTarget = { leanForward: 0, headTiltDeg: 0, energyScale: 1 };
    }
  }

  applyTimeOfDayLighting(now = new Date()): StageLightingState {
    const computed = computeTimeOfDayLighting(now);
    if (this.lightingMode !== "screen-ambient") {
      this.applyLightingState(computed);
    } else {
      this.currentLighting = computed;
    }
    return computed;
  }

  applyScreenAmbientColor(rgb: readonly [number, number, number], strength = 0.45): StageLightingState {
    const blended = blendAmbientScreenLighting(this.currentLighting, rgb, strength);
    this.applyLightingState(blended);
    return blended;
  }

  /**
   * Enables or disables Hologram Mode (true off-axis 3D projection camera + eye contact /
   * active-window glancing). Turning off immediately restores the normal symmetric camera matrix.
   */
  setHologramModeEnabled(enabled: boolean): void {
    if (enabled === this.hologramEnabled) return;
    this.hologramEnabled = enabled;
    if (!enabled) {
      this.headPoseEstimator.reset();
      this.hologramGaze.reset();
      this.hologramHead = { ...NEUTRAL_HEAD_POSE };
      this.hologramBlend = 0;
      this.lastHologramGaze = {
        gazeTarget: "idle",
        eyeX: 0,
        eyeY: 0,
        headYawBias: 0,
        headPitchBias: 0,
      };
      this.restoreSymmetricProjection();
    }
    if (this.webcamStatus.state === "active") {
      this.emitWebcamStatus({
        ...this.webcamStatus,
        detail: this.activeWebcamDetail(this.webcamStatus.present),
      });
    }
    this.stir();
  }

  /** Updates the purely geometric relative direction `(dx, dy)` toward the active work window. */
  setActiveWindowDirection(dir: ActiveWindowDirection | null): void {
    if (!dir) {
      const hadDir = this.activeWindowDir !== null;
      this.activeWindowDir = null;
      if (this.oculesicsEnabled && !this.handsOff) {
        this.procedural.setSharedAttentionGaze(null);
        if (hadDir) this.stir();
      }
      return;
    }
    const dx = Number.isFinite(dir.dx) ? Math.max(-1, Math.min(1, dir.dx)) : 0;
    const dy = Number.isFinite(dir.dy) ? Math.max(-1, Math.min(1, dir.dy)) : 0;
    const windowSeq = Number.isFinite(dir.windowSeq) ? Math.trunc(dir.windowSeq) : 0;
    this.activeWindowDir = { dx, dy, windowSeq };
    let updatedOculesics = false;
    if (this.oculesicsEnabled && !this.handsOff && !this.hologramEnabled) {
      this.procedural.setSharedAttentionGaze({
        targetKind: "active_window",
        dx,
        dy,
        confidence: 0.8,
      });
      updatedOculesics = true;
    }
    if (this.hologramEnabled || updatedOculesics) this.stir();
  }

  /** Updates purely geometric desktop Window Perching telemetry (zero titles or app names). */
  setPerchTelemetry(telemetry: PerchTelemetry): void {
    const prev = this.perchTelemetry;
    const next: PerchTelemetry = {
      ...telemetry,
      stageRect: telemetry.stageRect ? { ...telemetry.stageRect } : null,
      targetRect: telemetry.targetRect ? { ...telemetry.targetRect } : null,
      activeWindowRect: telemetry.activeWindowRect ? { ...telemetry.activeWindowRect } : null,
    };
    this.perchTelemetry = next;
    // On her way home only her window's motion wakes her lean (RB31).
    const travelResting = !this.travel.active;
    this.travel.observe(next.velocity);
    if (travelResting && this.travel.active) this.stir();

    const active = next.enabled && (next.state === "perched" || next.state === "dodging");
    if (active) {
      if (Number.isFinite(next.facingYawDeg)) {
        this.dockFacingDegTarget = Math.max(-28, Math.min(28, next.facingYawDeg));
      }
      if (next.stageRect) {
        if (this.lastPerchStageX !== null) {
          const dx = next.stageRect.x - this.lastPerchStageX;
          if (Math.abs(dx) >= 4) {
            this.wind.injectImpulse(Math.max(-1.6, Math.min(1.6, -dx / 140)), 0, 0);
          }
        }
        this.lastPerchStageX = next.stageRect.x;
      }
    } else {
      if (prev.enabled && !next.enabled) {
        this.dockFacingDegTarget = 0;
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
      this.stir();
    }
  }

  /** Returns purely geometric Window Perching telemetry for debug hooks and live QA. */
  getPerchTelemetry(): PerchTelemetry {
    const t = this.perchTelemetry;
    return {
      ...t,
      stageRect: t.stageRect ? { ...t.stageRect } : null,
      targetRect: t.targetRect ? { ...t.targetRect } : null,
      activeWindowRect: t.activeWindowRect ? { ...t.activeWindowRect } : null,
    };
  }

  /** Updates volatile RAM Live Subtitles telemetry exposed via `window.aichanDebug()`. */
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

  /** Updates non-secret Tactical Officer status exposed via `window.aichanDebug()`. */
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

  /** Updates non-secret Windows Agent Platform & Isolated Workspace telemetry for `window.aichanDebug()`. */
  setWindowsAgentTelemetry(status: WindowsAgentPlatformStatus): void {
    this.windowsAgentTelemetry = structuredClone(status);
  }

  getWindowsAgentTelemetry(): WindowsAgentPlatformStatus {
    return structuredClone(this.windowsAgentTelemetry);
  }

  /** Updates non-secret plugin sandbox (Wasmtime + WASI 0.3 / bwrap) telemetry for `window.aichanDebug()`. */
  setPluginSandboxTelemetry(status: PluginSandboxPlatformSummary): void {
    this.pluginSandboxTelemetry = structuredClone(status);
  }

  getPluginSandboxTelemetry(): PluginSandboxPlatformSummary {
    return structuredClone(this.pluginSandboxTelemetry);
  }

  /** Updates non-secret BYO custom brain & VRAM budget telemetry for `window.aichanDebug()`. */
  setCustomBrainTelemetry(status: CustomBrainDebugTelemetry): void {
    this.customBrainTelemetry = structuredClone(status);
    if (status.resolvedVramTier && status.resolvedVramTier !== this.hardwareTier) {
      this.hardwareTier = status.resolvedVramTier;
      this.syncHardwareScalingLevel(false);
    }
  }

  getCustomBrainTelemetry(): CustomBrainDebugTelemetry | null {
    return this.customBrainTelemetry ? structuredClone(this.customBrainTelemetry) : null;
  }

  private isHologramActive(): boolean {
    const driverActive =
      this.hologramWebcamDriver !== null && this.hologramWebcamDriver.getStatus().running;
    return (
      this.hologramEnabled &&
      ((this.presenceTracker.enabled && this.webcamStatus.state === "active") || driverActive) &&
      1 - this.sleep > 0.01
    );
  }

  /**
   * Attaches an optional Renderer-WebWorker `HologramWebcamDriver` (`A-6`) feeding verified
   * face center + inter-ocular/box-width Z-depth straight into `computeOffAxisCamera()`,
   * preserving MToon, Cortana Hologram shader, 2D GPU-yield, and `CharacterStateFrame`.
   */
  attachHologramWebcamDriver(driver: HologramWebcamDriver | null): void {
    if (this.hologramWebcamDriverCleanup) {
      this.hologramWebcamDriverCleanup();
      this.hologramWebcamDriverCleanup = null;
    }
    this.hologramWebcamDriver = driver;
    this.faceTrackerPose = null;
    this.faceTrackerPresent = false;
    if (!driver) return;

    const unsubResult = driver.onResult((result) => {
      this.applyFaceTrackingResult(result);
    });
    const unsubStatus = driver.onStatusChange((status) => {
      if (!status.running) {
        this.faceTrackerPose = null;
        this.faceTrackerPresent = false;
        this.webcamParallaxTarget = { offsetX: 0, offsetY: 0, yawDeg: 0 };
        this.restoreSymmetricProjection();
        this.stir();
      }
    });
    this.hologramWebcamDriverCleanup = () => {
      unsubResult();
      unsubStatus();
    };
    if (this.occluded) {
      void driver.setGuardState({ hidden: true });
    }
  }

  getHologramWebcamDriver(): HologramWebcamDriver | null {
    return this.hologramWebcamDriver;
  }

  getHologramWebcamDriverStatus(): HologramWebcamDriverStatus | null {
    return this.hologramWebcamDriver ? this.hologramWebcamDriver.getStatus() : null;
  }

  /** Forward `ResourceGovernor` pressure directly to any attached `HologramWebcamDriver` (`A-6`). */
  setWebcamResourcePressure(underPressure: boolean): void {
    if (this.hologramWebcamDriver) {
      void this.hologramWebcamDriver.setGuardState({ resourcePressure: underPressure });
    }
  }

  /** Applies a non-pixel face-tracking result from `HologramWebcamDriver` / `webcamFaceWorker`. */
  applyFaceTrackingResult(result: FaceTrackingResult): void {
    if (this.disposed) return;
    if (Number.isFinite(result.timestampMs)) {
      this.hologramNowMs = Math.max(this.hologramNowMs, result.timestampMs);
    }
    if (result.presenceAction === "wake") this.setAsleep(false);
    else if (result.presenceAction === "sleep") this.setAsleep(true);

    this.faceTrackerPresent = result.present;
    this.faceTrackerPose = result.present ? { ...result.headPose } : { ...NEUTRAL_HEAD_POSE };

    if (this.hologramEnabled) {
      this.lastHologramGaze = this.hologramGaze.update({
        enabled: true,
        viewerPresent: result.present,
        head: this.faceTrackerPose,
        activeWindowDir: this.activeWindowDir,
        nowMs: this.hologramNowMs,
      });
    }
    if (result.present) {
      this.webcamParallaxTarget = computeWebcamParallaxOffset({
        x: result.headPose.headX,
        y: result.headPose.headY,
      });
      this.stir();
    } else if (
      this.webcamParallaxTarget.offsetX !== 0 ||
      this.webcamParallaxTarget.offsetY !== 0 ||
      this.webcamParallaxTarget.yawDeg !== 0
    ) {
      this.webcamParallaxTarget = { offsetX: 0, offsetY: 0, yawDeg: 0 };
      this.stir();
    }
  }

  private activeWebcamDetail(present: boolean): string {
    if (this.hologramEnabled) {
      return present
        ? "Active — Hologram Mode (off-axis 3D & eye contact in RAM only)."
        : "Active — Hologram Mode waiting for viewer in RAM only (zero frames saved).";
    }
    return present
      ? "Active — tracking presence & head parallax in RAM only."
      : "Active — waiting for motion in RAM only (zero frames saved).";
  }

  /** Returns non-pixel Hologram Mode telemetry for deterministic verification and debugging. */
  getHologramTelemetry(): HologramTelemetry {
    const active = this.isHologramActive();
    return {
      enabled: this.hologramEnabled,
      active,
      headX: Number(this.hologramHead.headX.toFixed(4)),
      headY: Number(this.hologramHead.headY.toFixed(4)),
      headZ: Number(this.hologramHead.headZ.toFixed(4)),
      gazeTarget: active ? this.lastHologramGaze.gazeTarget : "idle",
      activeWindowDir: this.activeWindowDir
        ? { dx: this.activeWindowDir.dx, dy: this.activeWindowDir.dy }
        : null,
      frustumAsymmetry: active
        ? { ...this.lastFrustumAsymmetry }
        : { horizontal: 0, vertical: 0, depthScale: 1 },
    };
  }

  /**
   * Feeds a tiny grayscale webcam frame strictly in memory for opt-in presence/gaze tracking
   * and (when Hologram Mode is enabled) off-axis 3D head-pose & eye-contact estimation.
   * Zero frames are persisted or transmitted off-device.
   */
  feedPresenceFrame(
    luma: Uint8Array,
    width: number,
    height: number,
    nowMs = Date.now(),
  ): PresenceUpdate {
    const update = this.presenceTracker.processFrame(luma, width, height, nowMs);
    if (!update.enabled) return update;
    if (Number.isFinite(nowMs)) {
      this.hologramNowMs = Math.max(this.hologramNowMs, nowMs);
    }
    if (update.action === "wake") this.setAsleep(false);
    else if (update.action === "sleep") this.setAsleep(true);

    if (this.hologramEnabled) {
      const pose = this.headPoseEstimator.processFrame(luma, width, height, {
        present: update.present,
        motionScore: update.motionScore,
        gazeTarget: update.gazeTarget,
      });
      this.lastHologramGaze = this.hologramGaze.update({
        enabled: true,
        viewerPresent: update.present,
        head: pose,
        activeWindowDir: this.activeWindowDir,
        nowMs: this.hologramNowMs,
      });
      if (update.present) {
        this.webcamParallaxTarget = computeWebcamParallaxOffset({
          x: pose.headX,
          y: pose.headY,
        });
        this.stir();
      } else if (
        this.webcamParallaxTarget.offsetX !== 0 ||
        this.webcamParallaxTarget.offsetY !== 0 ||
        this.webcamParallaxTarget.yawDeg !== 0
      ) {
        this.webcamParallaxTarget = { offsetX: 0, offsetY: 0, yawDeg: 0 };
        this.stir();
      }
    } else if (update.present && update.gazeTarget) {
      this.webcamParallaxTarget = computeWebcamParallaxOffset(update.gazeTarget);
      this.lookAt(update.gazeTarget.x, update.gazeTarget.y);
      this.webcamFaceDir = { ...this.gazeTarget };
      this.stir();
    } else if (!update.present) {
      this.webcamFaceDir = null;
      if (
        this.webcamParallaxTarget.offsetX !== 0 ||
        this.webcamParallaxTarget.offsetY !== 0 ||
        this.webcamParallaxTarget.yawDeg !== 0
      ) {
        this.webcamParallaxTarget = { offsetX: 0, offsetY: 0, yawDeg: 0 };
        this.stir();
      }
    }
    if (this.webcamStatus.state === "active" && this.webcamStatus.present !== update.present) {
      this.emitWebcamStatus({
        enabled: true,
        state: "active",
        detail: this.activeWebcamDetail(update.present),
        present: update.present,
        pauseReason: null,
      });
    }
    return update;
  }

  /** Returns the current smoothed webcam camera-parallax offset. */
  getWebcamParallaxOffset(): { offsetX: number; offsetY: number; yawDeg: number } {
    return { ...this.webcamParallax };
  }

  /** Returns the latest non-pixel webcam presence status snapshot. */
  getWebcamPresenceStatus(): WebcamPresenceStatus {
    return { ...this.webcamStatus };
  }

  /** Subscribes to live non-pixel webcam status transitions (active/paused/unavailable/denied). */
  onWebcamStatusChange(listener: (status: WebcamPresenceStatus) => void): () => void {
    this.webcamStatusListeners.add(listener);
    return () => {
      this.webcamStatusListeners.delete(listener);
    };
  }

  private emitWebcamStatus(next: WebcamPresenceStatus): void {
    const same =
      this.webcamStatus.enabled === next.enabled &&
      this.webcamStatus.state === next.state &&
      this.webcamStatus.detail === next.detail &&
      this.webcamStatus.present === next.present &&
      this.webcamStatus.pauseReason === next.pauseReason;
    this.webcamStatus = { ...next };
    if (same) return;
    for (const listener of this.webcamStatusListeners) {
      try {
        listener({ ...this.webcamStatus });
      } catch {
        // Isolate listener failures from render/capture loop.
      }
    }
  }

  private stopWebcamPresence(): void {
    this.webcamToken += 1;
    this.webcamPending = null;
    if (this.webcamTimer !== null && typeof window !== "undefined") {
      window.clearInterval(this.webcamTimer);
    }
    this.webcamTimer = null;
    for (const cleanup of this.webcamTrackCleanups.splice(0)) {
      cleanup();
    }
    if (this.webcamVideo) {
      try {
        this.webcamVideo.pause();
        this.webcamVideo.srcObject = null;
      } catch {
        // Ignore teardown errors in headless or closed documents.
      }
      this.webcamVideo = null;
    }
    if (this.webcamStream) {
      for (const track of this.webcamStream.getTracks()) {
        try {
          track.stop();
        } catch {
          // Track may already be stopped.
        }
      }
      this.webcamStream = null;
    }
    if (this.webcamLumaBuffer) {
      this.webcamLumaBuffer.fill(0);
      this.webcamLumaBuffer = null;
    }
    this.headPoseEstimator.reset();
    this.hologramGaze.reset();
    this.hologramHead = { ...NEUTRAL_HEAD_POSE };
    this.hologramBlend = 0;
    this.lastHologramGaze = {
      gazeTarget: "idle",
      eyeX: 0,
      eyeY: 0,
      headYawBias: 0,
      headPitchBias: 0,
    };
    this.webcamParallaxTarget = { offsetX: 0, offsetY: 0, yawDeg: 0 };
    this.restoreSymmetricProjection();
    this.stir();
  }

  /** Enables or disables local opt-in webcam presence detection (`false` by default). */
  async setWebcamPresenceEnabled(
    enabled: boolean,
    options?: { pauseReason?: WebcamPauseReason; pauseDetail?: string },
  ): Promise<boolean> {
    if (this.disposed) {
      this.presenceTracker.setEnabled(false);
      this.stopWebcamPresence();
      return false;
    }

    if (!enabled) {
      this.presenceTracker.setEnabled(false);
      this.stopWebcamPresence();
      const pauseReason = options?.pauseReason ?? null;
      if (this.hologramWebcamDriver) {
        if (pauseReason === "hands-off") {
          void this.hologramWebcamDriver.setGuardState({ handsOff: true });
        } else if (pauseReason === "game-mode") {
          void this.hologramWebcamDriver.setGuardState({ gameMode: true });
        } else if (pauseReason === "screen-locked") {
          void this.hologramWebcamDriver.setGuardState({ screenLocked: true });
        } else if (pauseReason === "hidden") {
          void this.hologramWebcamDriver.setGuardState({ hidden: true });
        } else {
          void this.hologramWebcamDriver.stop();
        }
      }
      if (pauseReason !== null) {
        this.emitWebcamStatus({
          enabled: true,
          state: "paused",
          detail: options?.pauseDetail ?? "Paused (camera released).",
          present: false,
          pauseReason,
        });
      } else {
        this.emitWebcamStatus({
          enabled: false,
          state: "off",
          detail: "Off (RAM-only — zero frames written to disk or uploaded).",
          present: false,
          pauseReason: null,
        });
      }
      return false;
    }

    // Idempotent when a live camera stream is already running.
    if (
      this.presenceTracker.enabled &&
      this.webcamStream &&
      this.webcamStream.getTracks().some((t) => t.readyState !== "ended")
    ) {
      return true;
    }
    if (this.webcamPending) {
      return this.webcamPending;
    }

    this.stopWebcamPresence();
    this.presenceTracker.setEnabled(true);
    const token = ++this.webcamToken;

    if (typeof navigator === "undefined" || !navigator.mediaDevices?.getUserMedia) {
      this.presenceTracker.setEnabled(false);
      this.emitWebcamStatus({
        enabled: true,
        state: "unavailable",
        detail: "Camera API is unavailable in this environment.",
        present: false,
        pauseReason: null,
      });
      return false;
    }

    this.emitWebcamStatus({
      enabled: true,
      state: "starting",
      detail: "Starting local webcam presence…",
      present: false,
      pauseReason: null,
    });

    const startPromise = (async (): Promise<boolean> => {
      try {
        let stream: MediaStream;
        try {
          stream = await navigator.mediaDevices.getUserMedia({
            video: { width: { ideal: 160 }, height: { ideal: 120 }, facingMode: "user" },
            audio: false,
          });
        } catch (firstError) {
          const errName =
            firstError && typeof firstError === "object" && "name" in firstError
              ? String(firstError.name)
              : "";
          if (errName === "OverconstrainedError" || errName === "ConstraintNotSatisfiedError") {
            stream = await navigator.mediaDevices.getUserMedia({ video: true, audio: false });
          } else {
            throw firstError;
          }
        }
        if (this.disposed || token !== this.webcamToken || !this.presenceTracker.enabled) {
          for (const t of stream.getTracks()) t.stop();
          return false;
        }
        this.webcamStream = stream;
        for (const track of stream.getTracks()) {
          const onEnded = (): void => {
            if (this.disposed || token !== this.webcamToken) return;
            this.presenceTracker.setEnabled(false);
            this.stopWebcamPresence();
            this.emitWebcamStatus({
              enabled: true,
              state: "unavailable",
              detail: "Camera disconnected. Reconnect a webcam and toggle again.",
              present: false,
              pauseReason: null,
            });
          };
          track.addEventListener?.("ended", onEnded);
          this.webcamTrackCleanups.push(() => {
            track.removeEventListener?.("ended", onEnded);
          });
        }
        const video = document.createElement("video");
        video.muted = true;
        video.playsInline = true;
        video.srcObject = stream;
        this.webcamVideo = video;
        void video.play?.().catch(() => undefined);
        const sampleCanvas = document.createElement("canvas");
        sampleCanvas.width = 32;
        sampleCanvas.height = 24;
        const ctx = sampleCanvas.getContext("2d", { willReadFrequently: true });
        const luma = new Uint8Array(32 * 24);
        this.webcamLumaBuffer = luma;
        this.webcamTimer = window.setInterval(() => {
          if (this.disposed || token !== this.webcamToken || !ctx || video.readyState < 2) return;
          ctx.drawImage(video, 0, 0, 32, 24);
          const rgba = ctx.getImageData(0, 0, 32, 24).data;
          for (let i = 0; i < luma.length; i += 1) {
            const base = i * 4;
            luma[i] = Math.round(
              0.299 * (rgba[base] ?? 0) +
                0.587 * (rgba[base + 1] ?? 0) +
                0.114 * (rgba[base + 2] ?? 0),
            );
          }
          this.feedPresenceFrame(luma, 32, 24, Date.now());
        }, 125);
        this.emitWebcamStatus({
          enabled: true,
          state: "active",
          detail: this.activeWebcamDetail(this.presenceTracker.present),
          present: this.presenceTracker.present,
          pauseReason: null,
        });
        return true;
      } catch (error) {
        if (this.disposed || token !== this.webcamToken) return false;
        this.presenceTracker.setEnabled(false);
        this.stopWebcamPresence();
        const classified = classifyWebcamError(error);
        this.emitWebcamStatus({
          enabled: true,
          state: classified.state,
          detail: classified.detail,
          present: false,
          pauseReason: null,
        });
        return false;
      } finally {
        if (token === this.webcamToken) {
          this.webcamPending = null;
        }
      }
    })();

    this.webcamPending = startPromise;
    return startPromise;
  }

  setMood(mood: Mood): void {
    if (mood !== this.mood) this.stir();
    this.mood = mood;
    if (mood === "excited") this.play("perk");
  }

  setThinking(thinking: boolean): void {
    if (thinking !== this.thinking) this.stir();
    this.thinking = thinking;
  }

  /** Call whenever new words arrive; the mouth keeps moving for a moment afterwards. */
  talk(): void {
    this.talkUntil = this.clock + 0.35;
    this.stir();
  }

  /** Drives her mouth from the sound of her voice. Pass null when she stops speaking. */
  setVoiceLevel(level: number | null): void {
    this.voiceLevel = level;
    if (level !== null) this.stir();
  }

  /** Supplies the live `AudioContext.currentTime` clock (seconds) for clock-locked lip-sync. */
  setAudioClock(clockSec: (() => number) | null): void {
    this.audioClock = clockSec;
  }

  private nowAudioSec(): number {
    const t = this.audioClock?.();
    return typeof t === "number" && Number.isFinite(t) ? t : performance.now() / 1000;
  }

  /**
   * Schedules a streaming TTS chunk's visemes & expressive cues at its exact `AudioContext`
   * `startAtSec` so chunk N+1 never clobbers chunk N while chunk N is still playing.
   */
  enqueueVisemeChunk(clip: {
    startAtSec: number;
    durationSec?: number;
    frames: readonly VisemeFrame[];
    cues?: readonly ExpressiveCueFrame[];
  }): void {
    if (clip.frames.length === 0 && (clip.cues?.length ?? 0) === 0) return;
    this.visemeTimeline.enqueue(clip);
    this.stir();
  }

  /** Drives multi-vowel lip-sync from time-aligned phoneme visemes synchronized to audio playback. */
  setVisemes(
    frames: readonly VisemeFrame[],
    startedAtMs = performance.now(),
    cues?: readonly ExpressiveCueFrame[],
  ): void {
    if (frames.length === 0 && (cues?.length ?? 0) === 0) {
      this.clearVisemes();
      return;
    }
    const startAtSec = this.audioClock
      ? this.audioClock() + Math.max(0, (startedAtMs - performance.now()) / 1000)
      : startedAtMs / 1000;
    this.visemeTimeline.replace({ frames, cues, startAtSec });
    this.stir();
  }

  /** Clears active viseme & expressive cue timeline cleanly (for barge-in interruption or end of speech). */
  clearVisemes(): void {
    this.visemeTimeline.clear();
  }

  /** Where to look, each axis from -1 to 1 across the window. */
  lookAt(x: number, y: number): void {
    this.gazeTarget = { x: Math.max(-1, Math.min(1, x)), y: Math.max(-1, Math.min(1, y)) };
    this.stir();
  }

  /** Maps normalized [0..1] screen coordinates from vision/input onto directional eye and head gaze. */
  setScreenGaze(normX: number, normY: number): void {
    const nx = Math.max(0, Math.min(1, normX));
    const ny = Math.max(0, Math.min(1, normY));
    this.lookAt((nx - 0.5) * 2, (0.5 - ny) * 2);
  }

  /** She leans in and pays attention while someone is speaking to her. */
  setListening(listening: boolean): void {
    if (listening !== this.listening) this.stir();
    this.listening = listening;
  }

  /**
   * He is speaking (`voice`) or typing (`typing`) to her, or has stopped: she looks at him while
   * either is on and for `LOOK_AT_USER_TAIL_MS` after the last stops, timed on her own frames.
   */
  setUserAttention(source: "voice" | "typing", active: boolean): void {
    const was = this.userAttention.size > 0;
    if (active) this.userAttention.add(source);
    else this.userAttention.delete(source);
    const now = this.userAttention.size > 0;
    if (was && !now) this.userAttentionEndedAt = this.clock;
    if (was !== now) this.stir();
  }

  /**
   * Asleep is how she looks while her brain is put away to give the graphics card back:
   * eyes closed, head down, breathing slowly. Waking is a small start, then herself again.
   */
  setAsleep(asleep: boolean): void {
    if (asleep === this.asleep) return;
    this.asleep = asleep;
    if (!asleep) this.startle = 1;
    this.stir();
  }

  /** Makes one short movement: a nod, a shake of the head, a little bounce, a wave. */
  play(kind: Gesture): void {
    this.gesture = { kind, startedAt: this.clock };
    this.livelyUntil = performance.now() + GESTURES[kind] * 1000 + LIVELY_FOR_MS;
    this.stir();
  }

  /**
   * A work-presence cue. `reach` sends her hand to `handTarget` and holds it there until a cue
   * that is not a reach; `look` turns her eyes and head toward `lookDir`; every other cue lowers
   * the hand. Without arm bones, or while she is drawn in 2D, she points toward the side instead
   * and is ready at once. Her flight, datapad, typing and "done" (a nod and a perk) follow every
   * cue (`stepTravel`).
   */
  setWorkPresence(msg: StageWorkPresence): void {
    this.stir();
    this.travel.cue(msg);
    if (msg.phase === "done") this.play("nod");
    const hand = msg.handTarget;
    const usable = hand !== null && Number.isFinite(hand.x) && Number.isFinite(hand.y);
    const arm = Boolean(this.rig?.getBoneWorld) && !this.is2DOnlyMode();
    if (msg.phase === "reach" && hand !== null && usable && arm) {
      const shift = Number.isFinite(msg.modelShiftPx) ? msg.modelShiftPx : 0;
      this.workShift.goalPx = Math.max(-REACH_SHIFT_MAX_PX, Math.min(REACH_SHIFT_MAX_PX, shift));
      this.workLook = null;
      this.avatarReach.setTarget({ canvas: { x: hand.x, y: hand.y }, side: msg.side });
      this.reachOwed = msg.targetId !== this.reachReported ? msg.targetId : null;
      return;
    }
    this.avatarReach.setTarget(null);
    this.reachOwed = null;
    this.workShift.goalPx = 0;
    const look = msg.phase === "look" ? msg.lookDir : null;
    this.workLook = look
      ? {
          x: Math.max(-1, Math.min(1, look.dx)),
          y: Math.max(-1, Math.min(1, -look.dy)),
          pointing: false,
        }
      : null;
    if (msg.phase === "reach") {
      this.play("point");
      this.workLook = { x: msg.side === "left" ? -0.8 : 0.8, y: 0, pointing: true };
      if (msg.targetId !== null && msg.targetId !== this.reachReported) {
        this.reportReachReady(msg.targetId);
      }
    }
  }

  /** Her shoulders and arm reach in canvas CSS px at her unshifted place; null without arm bones. */
  getReachGeometry(): StageReachGeometry | null {
    const rig = this.rig;
    const toWorld = rig?.getModelToWorld?.();
    if (!rig || !toWorld) return null;
    const canvas = this.cssCanvasSize();
    const vp = this.freshViewProjection();
    const scale = Vector3.TransformNormal(new Vector3(1, 0, 0), toWorld).length();
    const measure = (
      side: "left" | "right",
    ): { at: { x: number; y: number }; radius: number } | null => {
      const bones = armBones(armForSide(side));
      const rest = rig.getBoneRestPosition?.(bones.upper);
      const upper = rig.getBoneRestDir?.(bones.upper);
      const lower = rig.getBoneRestDir?.(bones.lower);
      if (!rest || !upper || !lower) return null;
      const world = Vector3.TransformCoordinates(rest, toWorld);
      world.x -= this.workShift.world;
      world.y -= this.travelLiftWorld;
      const at = worldToCanvas(world, vp, canvas);
      const radius = projectedLength(world, (upper.length() + lower.length()) * scale, vp, canvas);
      return at && radius !== null ? { at, radius } : null;
    };
    const left = measure("left");
    const right = measure("right");
    if (!left || !right) return null;
    return {
      canvas,
      leftShoulder: left.at,
      rightShoulder: right.at,
      radiusPx: Math.min(left.radius, right.radius),
      shiftMaxPx: REACH_SHIFT_MAX_PX,
    };
  }

  /** Called once per reach target when her hand is in place; returns the unsubscribe. */
  onReachReady(listener: (targetId: string) => void): () => void {
    this.reachReadyListeners.add(listener);
    return () => {
      this.reachReadyListeners.delete(listener);
    };
  }

  private reportReachReady(targetId: string): void {
    this.reachReported = targetId;
    for (const listener of [...this.reachReadyListeners]) {
      try {
        listener(targetId);
      } catch {
        // A listener's failure must not stop her frame; the app's own cap covers a lost answer.
      }
    }
  }

  /** The reach for one frame: runs only while a reach is on, easing back, or she is shifted. */
  private stepWorkPresence(rig: Rig, dt: number): void {
    const shift = this.workShift;
    const goal = this.avatarReach.targeting ? shift.goalPx : 0;
    if (!this.avatarReach.active && shift.px === 0 && goal === 0 && this.workFingers === null) {
      this.reachFrame = null;
      return;
    }
    const canvasSize = this.cssCanvasSize();
    const vp = this.freshViewProjection();
    shift.px = Math.abs(goal - shift.px) < 0.05 ? goal : approach(shift.px, goal, 10, dt);
    const root = rig.mmdModel?.mesh ?? rig.vrmRig?.root;
    if (root) {
      const plane = new Vector3(this.baseBounds.centerX, this.baseBounds.centerY, 0);
      const mid = { x: canvasSize.width / 2, y: canvasSize.height / 2 };
      const from = canvasToWorldOnPlane(mid, canvasSize, vp, plane);
      const to = canvasToWorldOnPlane({ x: mid.x + shift.px, y: mid.y }, canvasSize, vp, plane);
      shift.world = from && to ? to.x - from.x : 0;
      root.position.x = shift.world;
    }
    const camera = { getTransformationMatrix: (): Matrix => vp };
    const frame = this.avatarReach.update(dt, {
      rig,
      camera,
      canvasSize,
      reducedMotion: this.reducedMotion,
    });
    this.reachFrame = frame;
    const curl = Math.max(0, Math.min(1, frame.weight));
    if (this.workFingers !== null && (this.workFingers !== frame.arm || curl <= 0)) {
      rig.setFingerPose?.(this.workFingers, { index: 0, others: 0, thumb: 0 });
      this.workFingers = null;
    }
    if (frame.arm && curl > 0) {
      const { index, others, thumb } = HOVER_HAND_POSE;
      rig.setFingerPose?.(frame.arm, {
        index: index * curl,
        others: others * curl,
        thumb: thumb * curl,
      });
      this.workFingers = frame.arm;
    }
    if (this.reachOwed !== null && this.avatarReach.readyFraction() >= REACH_READY_FRACTION) {
      const id = this.reachOwed;
      this.reachOwed = null;
      this.reportReachReady(id);
    }
  }

  /** A swapped or removed model ends any reach; nothing is reported for it. */
  private endWorkPresence(): void {
    this.avatarReach.reset();
    this.reachFrame = null;
    this.reachOwed = null;
    this.workShift = { goalPx: 0, px: 0, world: 0 };
    this.workFingers = null;
    this.travel.reset();
    this.travelFrame = TRAVEL_IDLE_FRAME;
    this.travelLiftWorld = 0;
    this.padSpot = null;
    this.mmdIkBeforeFlight = null;
    this.setStageOpacity(1);
  }

  /** Her flight and work poses for one frame: runs only while a travel or work term is live. */
  private stepTravel(rig: Rig | null, dt: number): void {
    if (!this.travel.active) {
      this.travelFrame = TRAVEL_IDLE_FRAME;
      // A flight that ended while a 2D picture stood in for her (a GPU yield) left her up with her
      // leg IK off: put both back (two comparisons at rest).
      if (rig && (this.travelLiftWorld !== 0 || this.mmdIkBeforeFlight !== null)) {
        this.liftModel(rig, 0);
        this.holdMmdIk(rig, false);
      }
      return;
    }
    const velocity = this.perchTelemetry.velocity;
    const frame = this.travel.step(dt, { velocity, reducedMotion: this.reducedMotion });
    this.travelFrame = frame;
    this.setStageOpacity(frame.pose.opacity);
    if (rig) {
      this.liftModel(rig, frame.pose.liftPx);
      this.padSpot = frame.pad > 0 ? this.datapadSpot(rig) : null;
      this.holdMmdIk(rig, frame.pose.legTrailDeg > FLIGHT_IK_OFF_DEG);
    }
    this.stir();
  }

  /**
   * MMD leg IK keeps her feet planted, which is right for the take-off crouch and the landing
   * but holds her legs still in flight: it is off while her feet trail, and put back after.
   */
  private holdMmdIk(rig: Rig, flying: boolean): void {
    const states = rig.mmdModel?.ikSolverStates;
    if (!states) return;
    if (flying && this.mmdIkBeforeFlight === null) {
      this.mmdIkBeforeFlight = states.slice();
      states.fill(0);
    } else if (!flying && this.mmdIkBeforeFlight !== null) {
      states.set(this.mmdIkBeforeFlight);
      this.mmdIkBeforeFlight = null;
    }
  }

  /** Raises the model root by `liftPx` canvas px (MMD and VRM roots; others stay down). */
  private liftModel(rig: Rig, liftPx: number): void {
    const root = rig.mmdModel?.mesh ?? rig.vrmRig?.root;
    if (!root) return;
    let world = 0;
    if (liftPx !== 0) {
      const canvas = this.cssCanvasSize();
      const vp = this.freshViewProjection();
      const plane = new Vector3(this.baseBounds.centerX, this.baseBounds.centerY, 0);
      const mid = { x: canvas.width / 2, y: canvas.height / 2 };
      const from = canvasToWorldOnPlane(mid, canvas, vp, plane);
      const to = canvasToWorldOnPlane({ x: mid.x, y: mid.y - liftPx }, canvas, vp, plane);
      world = from && to ? to.y - from.y : 0;
    }
    this.travelLiftWorld = world;
    root.position.y = world;
  }

  /** Between her wrists in the scene, with their distance apart; null without arm bones. */
  private datapadSpot(rig: Rig): { at: Vector3; span: number } | null {
    const toWorld = rig.getModelToWorld?.();
    const left = rig.getBoneWorld?.("leftHand")?.position;
    const right = rig.getBoneWorld?.("rightHand")?.position;
    if (!toWorld || !left || !right) return null;
    const a = Vector3.TransformCoordinates(left, toWorld);
    const b = Vector3.TransformCoordinates(right, toWorld);
    const at = a.add(b).scale(0.5);
    const span = Vector3.Distance(a, b);
    return [at.x, at.y, at.z, span].every(Number.isFinite) && span > 0 ? { at, span } : null;
  }

  /** Reduced motion's fade: her whole stage, both canvases, so every kind of model fades. */
  private setStageOpacity(opacity: number): void {
    const value = opacity >= 1 ? "" : opacity.toFixed(3);
    for (const el of [this.canvas, this.canvas2d]) {
      // Headless test canvases have no style.
      const style = (el as { style?: CSSStyleDeclaration } | null)?.style;
      if (style && style.opacity !== value) style.opacity = value;
    }
  }

  /**
   * What wants her eyes over the cursor and idle gaze, lowest first (RB32): a work look cue, then
   * him while he speaks or types to her, then her hand while it reaches (or, with no arm bones,
   * the side she points to for a reach).
   */
  private gazeLayers(): readonly (GazeLayer | null)[] {
    const frame = this.reachFrame;
    const hand =
      frame?.gaze && frame.weight > 0 ? { ...frame.gaze, w: Math.min(1, frame.weight) } : null;
    const look = this.workLook ? { x: this.workLook.x, y: this.workLook.y, w: 1 } : null;
    const pointing = this.workLook?.pointing === true;
    return [pointing ? null : look, this.userGaze(), pointing ? look : hand];
  }

  /** Him, while he speaks or types to her and for the tail after: his face if seen, else ahead. */
  private userGaze(): GazeLayer | null {
    const tailSec = LOOK_AT_USER_TAIL_MS / 1000;
    if (this.userAttention.size === 0 && this.clock - this.userAttentionEndedAt >= tailSec) {
      return null;
    }
    const face = this.trackedFaceDir();
    return face ? { ...face, w: 1 } : { x: 0, y: LOOK_AT_USER_UP, w: 1 };
  }

  /** Where the webcam sees his face (x right, y up, -1..1), while hologram or presence tracks it. */
  private trackedFaceDir(): { x: number; y: number } | null {
    if (this.isHologramActive() && this.lastHologramGaze.gazeTarget !== "idle") {
      return { x: this.hologramHead.headX, y: this.hologramHead.headY };
    }
    const tracking = this.presenceTracker.enabled && this.presenceTracker.present;
    return tracking ? this.webcamFaceDir : null;
  }

  /** The stage canvas in CSS px, as the silhouette hit test measures it. */
  private cssCanvasSize(): { width: number; height: number } {
    const rect = this.canvas.getBoundingClientRect();
    return {
      width: rect.width > 0 ? rect.width : this.canvas.clientWidth || 280,
      height: rect.height > 0 ? rect.height : this.canvas.clientHeight || 430,
    };
  }

  /** View-projection now, even if the camera moved since the last render. */
  private freshViewProjection(): Matrix {
    return this.camera.getViewMatrix().multiply(this.camera.getProjectionMatrix());
  }

  /** Returns the loaded rig format (`"vrm"`, `"mmd"`, `"glb"`, `"sprite2d"`, or `null`). */
  rigKind(): "mmd" | "vrm" | "glb" | "sprite2d" | null {
    return this.rig?.kind ?? null;
  }

  /** Selects the active procedural idle-loop personality preset. */
  setIdleLoopPreset(preset: IdleLoopPreset): void {
    this.idlePreset = preset;
    this.idleFlourishes.reset(this.clock, preset);
    this.stir();
  }

  getIdleLoopPreset(): IdleLoopPreset {
    return this.idlePreset;
  }

  /** Plays a coordinated mood + gesture reaction for a desktop/companion event. */
  triggerEventReaction(event: AvatarEventKind): AvatarEventReaction {
    const reaction = resolveEventReaction(event);
    if (this.reactionRevertTimer !== null) {
      window.clearTimeout(this.reactionRevertTimer);
      this.reactionRevertTimer = null;
    }
    this.setMood(reaction.mood);
    this.play(reaction.gesture);
    if (reaction.mood !== "neutral" && reaction.holdMoodMs > 0) {
      this.reactionRevertTimer = window.setTimeout(() => {
        this.reactionRevertTimer = null;
        if (!this.thinking && this.talkLevel < 0.05) {
          this.setMood("neutral");
        }
      }, reaction.holdMoodMs);
    }
    return reaction;
  }

  /** Plays an emote item from a built-in or data-only emote pack. */
  playEmote(emote: EmoteItem): void {
    if (emote.mood) this.setMood(emote.mood);
    if (emote.gesture) this.play(emote.gesture);
    this.stir();
  }

  /**
   * Plays a `.vrma` (for VRM rigs) or `.vmd` (for MMD rigs) motion clip from raw bytes.
   * Rejects mismatched formats cleanly without disturbing the current rig.
   */
  async playMotionBytes(
    bytes: Uint8Array,
    options: { name?: string; format?: "vrma" | "vmd"; loop?: boolean; fadeSec?: number } = {},
  ): Promise<{ ok: true; kind: "vrma" | "vmd"; name: string } | { ok: false; reason: string }> {
    const rig = this.rig;
    if (!rig) {
      return { ok: false, reason: "No 3D avatar is loaded yet." };
    }
    const name = options.name?.trim() || "motion";
    const format = options.format ?? detectMotionClipFormat(bytes, name);
    if (format === "unknown") {
      return { ok: false, reason: "Unrecognized animation file. Expected a .vrma or .vmd clip." };
    }

    if (format === "vrma") {
      if (rig.kind !== "vrm" || !rig.vrmRig) {
        return {
          ok: false,
          reason: "VRMA animation files require a VRM avatar (.vrm). For MMD (.pmx/.pmd) avatars, load a .vmd file.",
        };
      }
      this.stopMotionClip();
      try {
        const clip = this.vrmaBridge.loadVrmaBytes(bytes, {
          loop: options.loop ?? false,
          fadeSec: options.fadeSec ?? 0.25,
        });
        this.vrmaClipName = clip.name || name;
        this.stir();
        return { ok: true, kind: "vrma", name: this.vrmaClipName };
      } catch (error) {
        return {
          ok: false,
          reason: error instanceof Error ? error.message : String(error),
        };
      }
    }

    // VMD playback via babylon-mmd
    if (rig.kind !== "mmd" || !rig.mmdModel) {
      return {
        ok: false,
        reason: "VMD animation files require an MMD avatar (.pmx/.pmd). For VRM avatars, load a .vrma file.",
      };
    }
    try {
      inspectVmdHeader(bytes);
      this.stopMotionClip();
      const loader = new VmdLoader(this.scene);
      const buffer = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
      const animation = await loader.loadFromBufferAsync(name, buffer);
      const handle = rig.mmdModel.createRuntimeAnimation(animation);
      rig.mmdModel.setRuntimeAnimation(handle);
      this.activeVmd = {
        name,
        handle,
        loop: options.loop ?? false,
        frameTime30: 0,
        maxFrameTime30: Math.max(1, animation.endFrame),
      };
      void this.mmdRuntime?.seekAnimation(0, true);
      this.stir();
      return { ok: true, kind: "vmd", name };
    } catch (error) {
      return {
        ok: false,
        reason: error instanceof Error ? error.message : String(error),
      };
    }
  }

  /** Registers a callback invoked when a non-looping `.vrma`/`.vmd` motion clip finishes naturally. */
  setOnMotionClipEnded(listener: (() => void) | null): void {
    this.onMotionClipEnded = listener;
  }

  /** Stops any active `.vrma` or `.vmd` motion clip and returns smoothly to procedural idle. */
  stopMotionClip(): void {
    if (this.vrmaClipName !== null) {
      this.vrmaBridge.clearClip(0.01);
      this.vrmaClipName = null;
      this.rig?.vrmRig?.resetAllHumanoidBones();
    }
    if (this.activeVmd !== null) {
      const { handle } = this.activeVmd;
      this.activeVmd = null;
      const mmdModel = this.rig?.mmdModel;
      if (mmdModel) {
        try {
          mmdModel.setRuntimeAnimation(null);
          mmdModel.destroyRuntimeAnimation(handle);
        } catch {
          // Model may already be disposing.
        }
      }
    }
    this.stir();
  }

  /** Applies paralinguistic posture hints from native S2S audio analysis. */
  setParalinguisticPosture(hint: {
    leanForward: number;
    headTiltDeg: number;
    energyScale: number;
  }): void {
    this.paralinguisticTarget = {
      leanForward: Math.max(-1, Math.min(1, hint.leanForward)),
      headTiltDeg: Math.max(-12, Math.min(12, hint.headTiltDeg)),
      energyScale: Math.max(0.6, Math.min(1.6, hint.energyScale)),
    };
    this.stir();
  }

  /** Applies custom mmdStandard/mmdOutline shader presets from a signed character `.bundle`. */
  applyShaderPreset(preset: {
    outlineWidth?: number;
    outlineColor?: string;
    specularScale?: number;
  }): void {
    this.rig?.vrmRig?.applyShaderPreset(preset);
    this.rig?.glbRig?.applyShaderPreset(preset);
    this.mmdAnimeShader.setRimLightScale(this.framing.rimLight);
    for (const mat of this.scene.materials) {
      const mmdMat = mat as unknown as {
        outlineWidth?: number;
        outlineColor?: Color3;
        specularPower?: number;
      };
      if (typeof preset.outlineWidth === "number" && typeof mmdMat.outlineWidth === "number") {
        mmdMat.outlineWidth = preset.outlineWidth;
      }
      if (preset.outlineColor && mmdMat.outlineColor instanceof Color3) {
        mmdMat.outlineColor = Color3.FromHexString(preset.outlineColor);
      }
      if (typeof preset.specularScale === "number" && typeof mmdMat.specularPower === "number") {
        mmdMat.specularPower = Math.max(1, 32 * preset.specularScale);
      }
    }
    this.stir();
  }

  /** Applies idle breathing and speech gesture scale presets from a character `.bundle`. */
  applyAnimationPreset(preset: {
    breathingAmplitude?: number;
    talkGestureScale?: number;
  }): void {
    if (typeof preset.breathingAmplitude === "number") {
      this.breathingScale = Math.max(0.2, Math.min(2, preset.breathingAmplitude));
    }
    if (typeof preset.talkGestureScale === "number") {
      this.talkGestureScale = Math.max(0.2, Math.min(2, preset.talkGestureScale));
    }
    this.stir();
  }

  /** Removes the current model, if any. */
  clearModel(): void {
    this.endWorkPresence();
    this.disposeTransientProps();
    this.stopMotionClip();
    this.cortanaHologram.detachRigMaterials();
    this.mmdAnimeShader.detachRigMaterials();
    this.layers.unregister("canvas-2d-avatar");
    this.loadToken += 1;
    const rig = this.rig;
    this.rig = null;
    this.setCanvasVisibilityForMode(this.gpuYieldedTo2D);
    if (!rig) return;
    if (rig.kind === "mmd" && rig.mmdModel) {
      this.mmdRuntime?.destroyMmdModel(rig.mmdModel);
    }
    rig.dispose();
  }

  private mountVrmRig(vrmRig: LoadedVrmRig): void {
    const morphNames = vrmRig.expressionNames;
    const vrmViseme = (key: VowelViseme): string | null =>
      VRM_VISEME_CANDIDATES[key].find((name) => morphNames.has(name)) ?? null;

    const VRM_BONE_MAP: Record<RigBoneKey, readonly string[]> = {
      hips: ["hips"],
      upper: ["chest", "upperChest", "spine"],
      neck: ["neck"],
      head: ["head"],
      eyes: [],
      leftEye: ["leftEye"],
      rightEye: ["rightEye"],
      leftShoulder: ["leftShoulder"],
      rightShoulder: ["rightShoulder"],
      leftArm: ["leftUpperArm"],
      rightArm: ["rightUpperArm"],
      leftElbow: ["leftLowerArm"],
      rightElbow: ["rightLowerArm"],
      leftHand: ["leftHand"],
      rightHand: ["rightHand"],
      leftUpperLeg: ["leftUpperLeg"],
      rightUpperLeg: ["rightUpperLeg"],
      leftLowerLeg: ["leftLowerLeg"],
      rightLowerLeg: ["rightLowerLeg"],
      leftFoot: ["leftFoot"],
      rightFoot: ["rightFoot"],
    };

    this.rig = {
      kind: "vrm",
      vrmRig,
      morphNames,
      talkMorph: TALK_MORPHS.find((name) => morphNames.has(name)) ?? null,
      visemeMorphs: {
        A: vrmViseme("A"),
        I: vrmViseme("I"),
        U: vrmViseme("U"),
        E: vrmViseme("E"),
        O: vrmViseme("O"),
      },
      visemeWeights: { A: 0, I: 0, U: 0, E: 0, O: 0 },
      setMorphWeight: (name, weight) => vrmRig.setExpression(name, weight),
      setBoneRotation: (boneKey, rotation) => {
        const targetBone = VRM_BONE_MAP[boneKey].find((b) => vrmRig.humanNodes.has(b));
        if (targetBone) vrmRig.setBoneLocalRotation(targetBone, rotation);
      },
      stepPhysics: (dt, windForce) => vrmRig.stepSpringBones(dt, windForce),
      face: new Map(),
      dispose: () => vrmRig.dispose(),
      ...vrmReachAccess(vrmRig, VRM_BONE_MAP),
    };
    this.setCanvasVisibilityForMode(this.gpuYieldedTo2D);
    this.frameMeshes(vrmRig.meshes);
    this.cortanaHologram.attachToMaterials(vrmRig.materials);
    if (this.lightingMode !== "default") {
      vrmRig.updateLighting(stageLightingToMtoonUniforms(this.currentLighting, this.framing.rimLight));
    }
    this.syncPhysicsPauseState();
    console.info(
      `VRM ${vrmRig.meta.specVersion} model loaded (${vrmRig.meta.name}): ${vrmRig.humanNodes.size} humanoid bones, ${morphNames.size} expressions, ${vrmRig.doc.springs.length} spring chains.`,
    );
  }

  private mountGlbFallbackRig(glbRig: LoadedGlbFallbackRig): void {
    const morphNames = glbRig.morphNames;
    const glbViseme = (key: VowelViseme): string | null =>
      VRM_VISEME_CANDIDATES[key].find((name) => morphNames.has(name)) ?? null;

    const GLB_BONE_MAP: Record<RigBoneKey, readonly string[]> = {
      hips: ["hips"],
      upper: ["chest", "spine"],
      neck: ["neck"],
      head: ["head"],
      eyes: [],
      leftEye: ["leftEye"],
      rightEye: ["rightEye"],
      leftShoulder: ["leftShoulder"],
      rightShoulder: ["rightShoulder"],
      leftArm: ["leftUpperArm"],
      rightArm: ["rightUpperArm"],
      leftElbow: ["leftLowerArm"],
      rightElbow: ["rightLowerArm"],
      leftHand: ["leftHand"],
      rightHand: ["rightHand"],
      leftUpperLeg: ["leftUpperLeg"],
      rightUpperLeg: ["rightUpperLeg"],
      leftLowerLeg: ["leftLowerLeg"],
      rightLowerLeg: ["rightLowerLeg"],
      leftFoot: ["leftFoot"],
      rightFoot: ["rightFoot"],
    };

    this.rig = {
      kind: "glb",
      glbRig,
      morphNames,
      talkMorph: TALK_MORPHS.find((name) => morphNames.has(name)) ?? null,
      visemeMorphs: {
        A: glbViseme("A"),
        I: glbViseme("I"),
        U: glbViseme("U"),
        E: glbViseme("E"),
        O: glbViseme("O"),
      },
      visemeWeights: { A: 0, I: 0, U: 0, E: 0, O: 0 },
      setMorphWeight: (name, weight) => glbRig.setMorphWeight(name, weight),
      setBoneRotation: (boneKey, rotation) => {
        const targetBone = GLB_BONE_MAP[boneKey].find((b) => glbRig.humanNodes.has(b));
        if (targetBone) {
          glbRig.setBoneLocalRotation(targetBone, rotation);
        } else if (!glbRig.hasHumanoidRig && boneKey === "upper") {
          glbRig.setRootSwayRotation(rotation);
        }
      },
      stepPhysics: () => undefined,
      face: new Map(),
      dispose: () => glbRig.dispose(),
    };
    this.setCanvasVisibilityForMode(this.gpuYieldedTo2D);
    this.frameMeshes(glbRig.meshes);
    this.cortanaHologram.attachToMaterials(glbRig.materials);
    this.syncPhysicsPauseState();
    console.info(
      `glTF/GLB fallback model loaded (${glbRig.doc.name}): ${glbRig.meshes.length} mesh(es), ${glbRig.humanNodes.size} inferred bone(s), ${morphNames.size} morph(s).`,
    );
  }

  private build2DDriveState(fallbackMouthOpen = this.mouthOpen): Avatar2DDriveState {
    const mood: Mood = this.thinking && this.mood === "neutral" ? "thinking" : this.mood;
    const weights = this.rig?.visemeWeights;
    const hasLiveViseme =
      weights !== undefined &&
      (weights.A > 0.015 ||
        weights.I > 0.015 ||
        weights.U > 0.015 ||
        weights.E > 0.015 ||
        weights.O > 0.015);
    const visemes: VisemeWeights = hasLiveViseme
      ? { ...weights }
      : {
          A: Math.min(1, fallbackMouthOpen * 0.85),
          I: 0,
          U: 0,
          E: 0,
          O: Math.min(1, fallbackMouthOpen * 0.45),
        };
    return {
      mood,
      visemes,
      blink: Math.max(0, Math.min(1, this.currentBlink)),
      gazeX: this.eyeGaze.x,
      gazeY: this.eyeGaze.y,
      parallax: { ...this.webcamParallax },
      cue: {
        eyebrowRaise: Math.max(
          this.attention * 0.35,
          this.audioCueSmoothed.eyebrowRaise * 0.55,
          this.speechCueBoost.eyebrowRaise,
        ),
        headTiltDeg:
          this.paralinguistic.headTiltDeg +
          this.audioCueSmoothed.headTiltDeg * 0.45 +
          this.speechCueBoost.headTiltDeg +
          this.touchSquishDeg * 0.4,
        nodDrive: Math.max(this.lastMusicFrame?.beatPulse ?? 0, this.audioCueSmoothed.nodDrive),
        emphasis: this.talkLevel,
        postureEnergy: this.paralinguistic.energyScale,
      },
    };
  }

  /**
   * Loads an open 2D layered-sprite rig (`Avatar2DRenderer` / `Canvas2DAvatarRenderer`)
   * onto the dedicated `<canvas id="stage-2d">` (NEVER calling `getContext("2d")` on `#stage`),
   * loading real `HTMLImageElement` sprite assets and driving live blink, visemes, gaze, and mood.
   */
  async load2DSpriteRig(
    manifest: LayeredSpriteRigManifest,
    options: {
      ctx?: Canvas2DContextLike | null;
      baseUrl?: string;
      loadAsset?: (assetPath: string) => Promise<unknown>;
    } = {},
  ): Promise<boolean> {
    this.clearModel();
    const token = this.loadToken;
    this.sync2DCanvasBackingSize();
    const resolvedCtx =
      options.ctx !== undefined ? options.ctx : acquireDedicated2DContext(this.canvas2d);
    const renderer = new Canvas2DAvatarRenderer({
      ctx: resolvedCtx,
      baseUrl: options.baseUrl,
      loadAsset:
        options.loadAsset ?? createBrowserImageAssetLoader({ baseUrl: options.baseUrl }),
    });
    await renderer.load(manifest);
    if (token !== this.loadToken) {
      await renderer.dispose();
      return false;
    }

    const layer = createCanvas2DLayer(
      renderer,
      (frame) => this.build2DDriveState(frame.mouthOpen),
      { priority: 40, enabled: true },
    );
    const keyedLayer: StageLayer = { ...layer, id: "canvas-2d-avatar" };
    this.layers.register(keyedLayer);

    this.rig = {
      kind: "sprite2d",
      sprite2dRenderer: renderer,
      morphNames: new Set(),
      talkMorph: null,
      visemeMorphs: { A: null, I: null, U: null, E: null, O: null },
      visemeWeights: { A: 0, I: 0, U: 0, E: 0, O: 0 },
      setMorphWeight: () => undefined,
      setBoneRotation: () => undefined,
      stepPhysics: () => undefined,
      face: new Map(),
      dispose: () => {
        this.layers.unregister("canvas-2d-avatar");
        void renderer.dispose();
      },
    };
    this.setCanvasVisibilityForMode(true);
    this.syncPhysicsPauseState();
    this.stir();
    return true;
  }

  /**
   * Loads an avatar directly from dropped/selected bytes: supports `.vrm`, plain `.glb`,
   * self-contained `.gltf`, and open 2D layered-sprite `rig.json` manifests.
   */
  async loadAvatarBytes(
    bytes: Uint8Array,
    filename: string,
    options: {
      sprite2dCtx?: Canvas2DContextLike | null;
      loadSprite2dAsset?: (assetPath: string) => Promise<unknown>;
    } = {},
  ): Promise<{ ok: true; format: AvatarAssetFormat } | { ok: false; reason: string }> {
    const format = detectAvatarAssetFormat(filename, bytes);
    if (format === "unknown") {
      return {
        ok: false,
        reason: "Unsupported avatar format. Expected .vrm, .glb, .gltf, .pmx, .pmd, or 2D rig.json.",
      };
    }

    if (format === "sprite2d") {
      try {
        const manifest = parseDropped2DSpriteManifest(bytes);
        await this.load2DSpriteRig(manifest, {
          ctx: options.sprite2dCtx,
          loadAsset: options.loadSprite2dAsset,
        });
        return { ok: true, format: "sprite2d" };
      } catch (error) {
        return { ok: false, reason: error instanceof Error ? error.message : String(error) };
      }
    }

    if (format === "vrm") {
      this.clearModel();
      const token = this.loadToken;
      try {
        const vrmRig = await loadVrmIntoScene(this.scene, bytes, filename);
        if (token !== this.loadToken) {
          vrmRig.dispose();
          return { ok: false, reason: "Avatar load was superseded by a newer request." };
        }
        this.mountVrmRig(vrmRig);
        return { ok: true, format: "vrm" };
      } catch (error) {
        return { ok: false, reason: error instanceof Error ? error.message : String(error) };
      }
    }

    if (format === "glb" || format === "gltf") {
      this.clearModel();
      const token = this.loadToken;
      try {
        const glbRig =
          format === "glb"
            ? await loadGlbFallbackIntoScene(this.scene, bytes, filename)
            : await loadGltfJsonIntoScene(this.scene, bytes, filename);
        if (token !== this.loadToken) {
          glbRig.dispose();
          return { ok: false, reason: "Avatar load was superseded by a newer request." };
        }
        this.mountGlbFallbackRig(glbRig);
        return { ok: true, format };
      } catch (error) {
        return { ok: false, reason: error instanceof Error ? error.message : String(error) };
      }
    }

    // `.pmx` / `.pmd` require URL-based texture sibling resolution; create an object URL if available.
    if (typeof URL !== "undefined" && typeof Blob !== "undefined") {
      const copy = new Uint8Array(bytes.byteLength);
      copy.set(bytes);
      const objUrl = URL.createObjectURL(new Blob([copy]));
      try {
        const loaded = await this.loadModel(`${objUrl}#${encodeURIComponent(filename)}`);
        return loaded
          ? { ok: true, format }
          : { ok: false, reason: "MMD model load was superseded." };
      } catch (error) {
        return { ok: false, reason: error instanceof Error ? error.message : String(error) };
      } finally {
        URL.revokeObjectURL(objUrl);
      }
    }
    return { ok: false, reason: "PMX/PMD byte loading requires browser Blob/URL support." };
  }

  /** Attaches a drag-and-drop listener for `.glb`/`.gltf`/`.vrm`/2D `rig.json` directly on a DOM target. */
  attachAvatarDropTarget(
    target: HTMLElement = this.canvas,
    onResult?: (
      res: { ok: true; format: AvatarAssetFormat; filename: string } | { ok: false; reason: string; filename: string },
    ) => void,
  ): () => void {
    const onDragOver = (event: DragEvent): void => {
      if (!event.dataTransfer?.types.includes("Files")) return;
      event.preventDefault();
    };
    const onDrop = (event: DragEvent): void => {
      const files = event.dataTransfer?.files;
      if (!files || files.length === 0) return;
      const candidate = [...files].find((f) => {
        const fmt = detectAvatarAssetFormat(f.name);
        return fmt === "vrm" || fmt === "glb" || fmt === "gltf" || fmt === "sprite2d";
      });
      if (!candidate) return;
      event.preventDefault();
      void candidate.arrayBuffer().then(async (buf) => {
        const res = await this.loadAvatarBytes(new Uint8Array(buf), candidate.name);
        onResult?.({ ...res, filename: candidate.name });
      });
    };
    target.addEventListener("dragover", onDragOver);
    target.addEventListener("drop", onDrop);
    return () => {
      target.removeEventListener("dragover", onDragOver);
      target.removeEventListener("drop", onDrop);
    };
  }

  /** Loads an MMD (`.pmx`/`.pmd`), VRM 1.0/0.x (`.vrm`), glTF/GLB (`.glb`/`.gltf`), or 2D layered-sprite (`rig.json`) avatar. */
  async loadModel(url: string): Promise<boolean> {
    this.clearModel();
    const token = this.loadToken;
    const cleanUrl = url.split("?")[0]?.split("#")[0]?.toLowerCase() ?? "";

    if (cleanUrl.endsWith(".json")) {
      const response = await fetch(url);
      if (!response.ok) {
        throw new Error(`Could not load 2D sprite rig (${response.status}).`);
      }
      const bytes = new Uint8Array(await response.arrayBuffer());
      if (token !== this.loadToken) return false;
      const manifest = parseDropped2DSpriteManifest(bytes);
      const baseUrl = url.slice(0, Math.max(0, url.lastIndexOf("/") + 1));
      return this.load2DSpriteRig(manifest, { baseUrl });
    }

    if (cleanUrl.endsWith(".vrm") || cleanUrl.endsWith(".glb") || cleanUrl.endsWith(".gltf")) {
      const response = await fetch(url);
      if (!response.ok) {
        throw new Error(`Could not load 3D model (${response.status}).`);
      }
      const bytes = new Uint8Array(await response.arrayBuffer());
      if (token !== this.loadToken) return false;

      if (cleanUrl.endsWith(".gltf")) {
        const glbRig = await loadGltfJsonIntoScene(this.scene, bytes, "avatar");
        if (token !== this.loadToken) {
          glbRig.dispose();
          return false;
        }
        this.mountGlbFallbackRig(glbRig);
        return true;
      }

      if (cleanUrl.endsWith(".vrm") || hasVrmExtension(bytes)) {
        const vrmRig = await loadVrmIntoScene(this.scene, bytes, "avatar");
        if (token !== this.loadToken) {
          vrmRig.dispose();
          return false;
        }
        this.mountVrmRig(vrmRig);
        return true;
      }

      const glbRig = await loadGlbFallbackIntoScene(this.scene, bytes, "avatar");
      if (token !== this.loadToken) {
        glbRig.dispose();
        return false;
      }
      this.mountGlbFallbackRig(glbRig);
      return true;
    }

    const container = await LoadAssetContainerAsync(url, this.scene, {
      pluginExtension: cleanUrl.endsWith(".pmd") ? ".pmd" : ".pmx",
      // Passed explicitly: without a builder the loader produces meshes with no materials.
      pluginOptions: { mmdmodel: { materialBuilder: new MmdStandardMaterialBuilder() } },
    });
    if (token !== this.loadToken) {
      container.dispose();
      return false;
    }
    const mesh = container.meshes[0] as Mesh | undefined;
    const mmdMeta = mesh?.metadata as { rigidBodies?: readonly unknown[] } | undefined;
    const modelNeedsPhysics = Array.isArray(mmdMeta?.rigidBodies)
      ? mmdMeta.rigidBodies.length > 0
      : true;
    const mmdRuntime = await this.ensureMmdRuntime(modelNeedsPhysics);
    if (token !== this.loadToken) {
      container.dispose();
      return false;
    }
    container.addAllToScene();

    let model: MmdModel;
    try {
      if (!mesh) throw new Error("The model file contains no mesh.");
      const buildPhysics = modelNeedsPhysics && this.hasPhysics;
      try {
        model = mmdRuntime.createMmdModel(mesh, {
          materialProxyConstructor: MmdStandardMaterialProxy,
          buildPhysics,
        });
      } catch (error) {
        console.warn(
          "Hair and cloth physics could not be set up for this model; showing it without.",
          error,
        );
        model = mmdRuntime.createMmdModel(mesh, {
          materialProxyConstructor: MmdStandardMaterialProxy,
          buildPhysics: false,
        });
      }
    } catch (error) {
      container.dispose();
      throw error;
    }

    const bone = (...names: string[]): IMmdRuntimeLinkedBone | null => {
      for (const name of names) {
        const found = model.runtimeBones.find((candidate) => candidate.name === name);
        if (found) return found.linkedBone;
      }
      return null;
    };
    const mmdBones: Record<RigBoneKey, IMmdRuntimeLinkedBone | null> = {
      hips: bone("腰", "センター"),
      upper: bone("上半身"),
      neck: bone("首"),
      head: bone("頭"),
      eyes: bone("両目"),
      leftEye: bone("左目"),
      rightEye: bone("右目"),
      leftShoulder: bone("左肩"),
      rightShoulder: bone("右肩"),
      leftArm: bone("左腕"),
      rightArm: bone("右腕"),
      leftElbow: bone("左ひじ"),
      rightElbow: bone("右ひじ"),
      leftHand: bone("左手首", "左手"),
      rightHand: bone("右手首", "右手"),
      leftUpperLeg: bone("左足"),
      rightUpperLeg: bone("右足"),
      leftLowerLeg: bone("左ひざ"),
      rightLowerLeg: bone("右ひざ"),
      leftFoot: bone("左足首"),
      rightFoot: bone("右足首"),
    };
    const morphNames = new Set(model.morph.morphs.map((morph) => morph.name));
    const visemeMorph = (key: VowelViseme): string | null =>
      VISEME_MORPH_CANDIDATES[key].find((name) => morphNames.has(name)) ?? null;
    this.rig = {
      kind: "mmd",
      mmdModel: model,
      morphNames,
      talkMorph: TALK_MORPHS.find((name) => morphNames.has(name)) ?? null,
      visemeMorphs: {
        A: visemeMorph("A"),
        I: visemeMorph("I"),
        U: visemeMorph("U"),
        E: visemeMorph("E"),
        O: visemeMorph("O"),
      },
      visemeWeights: { A: 0, I: 0, U: 0, E: 0, O: 0 },
      setMorphWeight: (name, weight) => model.morph.setMorphWeight(name, weight),
      setBoneRotation: (boneKey, rotation) => {
        const b = mmdBones[boneKey];
        if (b) b.rotationQuaternion = rotation;
      },
      multiplyBoneRotation: (boneKey, delta) => {
        const b = mmdBones[boneKey];
        if (!b) return;
        b.rotationQuaternion = b.rotationQuaternion
          ? b.rotationQuaternion.multiply(delta)
          : delta;
      },
      stepPhysics: (_dt, windForce) => {
        if (!this.physicsRuntime) return;
        const [wx, wy, wz] = windForce ?? [0, 0, 0];
        try {
          this.physicsRuntime.setGravity(
            new Vector3(
              Math.max(-35, Math.min(35, wx * 11)),
              Math.max(-112, Math.min(-82, -98 + wy * 8)),
              Math.max(-35, Math.min(35, wz * 11)),
            ),
          );
        } catch {
          // Ignore disposed physics runtime cleanly.
        }
      },
      face: new Map(),
      dispose: () => container.dispose(),
      ...mmdReachAccess(model, mmdBones),
    };
    this.setCanvasVisibilityForMode(this.gpuYieldedTo2D);
    const mmdMeshes = [mesh, ...mesh.getChildMeshes()];
    this.frameMeshes(mmdMeshes);
    const mmdMaterials: Material[] = [];
    for (const part of mmdMeshes) {
      const mat = part.material;
      if (!mat) continue;
      if ("subMaterials" in mat && Array.isArray((mat as { subMaterials?: unknown[] }).subMaterials)) {
        for (const sub of (mat as { subMaterials: (Material | null)[] }).subMaterials) {
          if (sub) mmdMaterials.push(sub);
        }
      } else {
        mmdMaterials.push(mat);
      }
    }
    this.mmdAnimeShader.attachToMaterials(mmdMaterials);
    this.mmdAnimeShader.setRimLightScale(this.framing.rimLight);
    this.mmdAnimeShader.setSuppressedByHologram(this.cortanaHologram.isEnabled());
    this.cortanaHologram.attachToMaterials(mmdMaterials);
    this.syncPhysicsPauseState();
    console.info(
      `Model loaded: ${model.runtimeBones.length} bones, ${morphNames.size} morphs, physics ${this.hasPhysics ? "on" : "off"}.`,
      `Face morphs available: ${[...morphNames].join(" ")}`,
    );
    return true;
  }

  /** Developer aid: scene numbers plus a picture of the canvas as it is right now. */
  debugSnapshot(): { info: Record<string, unknown>; image: string } {
    if (this.is2DOnlyMode()) {
      this.step2DFrame(1 / 30);
    } else {
      this.engine.beginFrame();
      this.scene.render();
      this.engine.endFrame();
      this.webglRenderCount += 1;
    }
    const targetCanvas =
      this.is2DOnlyMode() && this.canvas2d && typeof this.canvas2d.toDataURL === "function"
        ? this.canvas2d
        : this.canvas;
    const image = targetCanvas.toDataURL("image/png");
    return {
      image,
      info: {
        canvas: [targetCanvas.width, targetCanvas.height],
        cameraPosition: this.camera.position.asArray(),
        cameraTarget: this.camera.getTarget().asArray(),
        projectionMatrix: Array.from(this.camera.getProjectionMatrix().asArray()),
        eyeGaze: [Number(this.eyeGaze.x.toFixed(4)), Number(this.eyeGaze.y.toFixed(4))],
        headGaze: [Number(this.gaze.x.toFixed(4)), Number(this.gaze.y.toFixed(4))],
        workPresence: {
          reachWeight: Number((this.reachFrame?.weight ?? 0).toFixed(4)),
          readyFraction: Number(this.avatarReach.readyFraction().toFixed(4)),
          shiftPx: Number(this.workShift.px.toFixed(2)),
        },
        travel: {
          hipsPitchDeg: Number(this.travelFrame.pose.hipsPitchDeg.toFixed(3)),
          hipsRollDeg: Number(this.travelFrame.pose.hipsRollDeg.toFixed(3)),
          bodyYawDeg: Number(this.travelFrame.pose.bodyYawDeg.toFixed(3)),
          liftPx: Number(this.travelFrame.pose.liftPx.toFixed(3)),
          opacity: Number(this.travelFrame.pose.opacity.toFixed(3)),
          pad: Number(this.travelFrame.pad.toFixed(3)),
          typing: Number(this.travelFrame.typing.toFixed(3)),
        },
        gazeTarget: [Number(this.gazeTarget.x.toFixed(4)), Number(this.gazeTarget.y.toFixed(4))],
        desktopCursorDir: this.getDesktopCursorDirection(),
        avatarVisible: this.visible,
        mood: this.mood,
        thinking: this.thinking,
        listening: this.listening,
        focusCompanyMode: this.focusCompanyMode,
        musicReactive: this.getMusicReactiveState(),
        renderLoop: this.getRenderLoopStatus(),
        oculesics: this.getOculesicsFrame(),
        unifiedTargetGaze: this.getUnifiedTargetGaze(),
        neuralAdapters: this.getNeuralAdapterStatus(),
        lastPeripheralCue: this.getLastPeripheralCue(),
        bulletPhysicsInitialized: this.bulletWasmInitialized,
        companionState: this.getCompanionStateEnums(),
        transientProps: this.getTransientPropsState(),
        embodiment: this.getEmbodimentState(),
        yield2D: this.getYield2DStatus(),
        hardwareScalingLevel: this.appliedHardwareScalingLevel,
        characterState: this.getCharacterStateFrame(),
        webcamPresence: this.getWebcamPresenceStatus(),
        webcamParallax: this.getWebcamParallaxOffset(),
        hologram: this.getHologramTelemetry(),
        hologramWebcamDriver: this.getHologramWebcamDriverStatus(),
        hologramShader: this.getHologramShaderState(),
        mmdAnimeShader: this.getMmdAnimeShaderState(),
        perch: this.getPerchTelemetry(),
        subtitles: this.getSubtitlesTelemetry(),
        tacticalOfficer: this.getTacticalTelemetry(),
        windowsAgentPlatform: this.getWindowsAgentTelemetry(),
        isolatedWorkspace: this.getWindowsAgentTelemetry().isolatedWorkspace,
        pluginSandbox: this.getPluginSandboxTelemetry(),
        customBrain: this.getCustomBrainTelemetry(),
        meshes: this.scene.meshes.length,
        activeMeshes: this.scene.getActiveMeshes().length,
        materials: this.scene.materials.length,
        texturesReady: this.scene.textures.filter((texture) => texture.isReady()).length,
        textures: this.scene.textures.length,
        multiMaterials: this.scene.multiMaterials.length,
        activeCamera: this.scene.activeCamera?.name ?? null,
        sample: this.scene.meshes.slice(0, 6).map((mesh) => ({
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
      },
    };
  }

  getFraming(): ModelFraming {
    return { ...this.framing };
  }

  setFraming(next: Partial<ModelFraming>): ModelFraming {
    this.framing = clampModelFraming({ ...this.framing, ...next });
    this.applyFraming();
    return { ...this.framing };
  }

  autoFrame(): ModelFraming {
    this.framing = { ...DEFAULT_MODEL_FRAMING };
    this.applyFraming();
    return { ...this.framing };
  }

  private getViewportAspect(): number {
    const raw =
      typeof this.engine.getAspectRatio === "function"
        ? this.engine.getAspectRatio(this.camera)
        : 0;
    if (Number.isFinite(raw) && raw > 0.05) return raw;
    if (this.canvas.width > 0 && this.canvas.height > 0) {
      return this.canvas.width / this.canvas.height;
    }
    return 280 / 430;
  }

  private restoreSymmetricProjection(): void {
    if (this.offAxisMatrixFrozen) {
      this.camera.unfreezeProjectionMatrix();
      this.offAxisMatrixFrozen = false;
    }
    this.lastFrustumAsymmetry = { horizontal: 0, vertical: 0, depthScale: 1 };
    this.applyCameraWithParallax();
    this.camera.getProjectionMatrix(true);
  }

  private applyOffAxisHologramCamera(): void {
    const cam = computeFramedCamera(this.baseBounds, this.camera.fov, this.framing);
    const safeHeight = Math.max(
      1,
      Number.isFinite(this.baseBounds.height) ? this.baseBounds.height : 20,
    );
    const offAxis = computeOffAxisCamera({
      basePosition: cam.position,
      baseTarget: cam.target,
      modelHeight: safeHeight,
      fovRad: this.camera.fov,
      aspect: this.getViewportAspect(),
      near: this.camera.minZ,
      far: cam.maxZ,
      head: this.hologramHead,
      halfZRange: Boolean(this.engine.isNDCHalfZRange),
      blend: this.hologramBlend,
    });
    this.camera.position = new Vector3(
      offAxis.eyePosition[0],
      offAxis.eyePosition[1],
      offAxis.eyePosition[2],
    );
    this.camera.setTarget(
      new Vector3(
        offAxis.targetPosition[0],
        offAxis.targetPosition[1],
        offAxis.targetPosition[2],
      ),
    );
    this.camera.maxZ = cam.maxZ;
    this.camera.freezeProjectionMatrix(Matrix.FromArray(offAxis.projectionMatrix));
    this.offAxisMatrixFrozen = true;
    this.lastFrustumAsymmetry = offAxis.frustumAsymmetry;
  }

  private applyCameraWithParallax(): void {
    const cam = computeFramedCamera(this.baseBounds, this.camera.fov, this.framing);
    const safeHeight = Math.max(
      1,
      Number.isFinite(this.baseBounds.height) ? this.baseBounds.height : 20,
    );
    const px = this.webcamParallax.offsetX * safeHeight * 1.4;
    const py = this.webcamParallax.offsetY * safeHeight * 1.4;
    if (Math.abs(px) < 1e-5 && Math.abs(py) < 1e-5) {
      this.camera.position = new Vector3(cam.position[0], cam.position[1], cam.position[2]);
      this.camera.setTarget(new Vector3(cam.target[0], cam.target[1], cam.target[2]));
    } else {
      this.camera.position = new Vector3(cam.position[0] + px, cam.position[1] + py, cam.position[2]);
      this.camera.setTarget(
        new Vector3(cam.target[0] + px * 0.35, cam.target[1] + py * 0.35, cam.target[2]),
      );
    }
    this.camera.maxZ = cam.maxZ;
  }

  private stepWebcamParallax(dt: number): void {
    const awakeParallax = 1 - this.sleep;
    const driverRunning =
      this.hologramWebcamDriver !== null && this.hologramWebcamDriver.getStatus().running;
    const active = (this.presenceTracker.enabled || driverRunning) && awakeParallax > 0.01;
    const hologramActive = this.isHologramActive();

    const targetX = active ? this.webcamParallaxTarget.offsetX * awakeParallax : 0;
    const targetY = active ? this.webcamParallaxTarget.offsetY * awakeParallax : 0;
    const targetYaw = active ? this.webcamParallaxTarget.yawDeg * awakeParallax : 0;
    const prevX = this.webcamParallax.offsetX;
    const prevY = this.webcamParallax.offsetY;
    const prevYaw = this.webcamParallax.yawDeg;
    this.webcamParallax.offsetX = approach(prevX, targetX, 6.5, dt);
    this.webcamParallax.offsetY = approach(prevY, targetY, 6.5, dt);
    this.webcamParallax.yawDeg = approach(prevYaw, targetYaw, 6.5, dt);
    if (Math.abs(this.webcamParallax.offsetX) < 1e-5 && targetX === 0) this.webcamParallax.offsetX = 0;
    if (Math.abs(this.webcamParallax.offsetY) < 1e-5 && targetY === 0) this.webcamParallax.offsetY = 0;
    if (Math.abs(this.webcamParallax.yawDeg) < 1e-4 && targetYaw === 0) this.webcamParallax.yawDeg = 0;

    if (hologramActive) {
      this.hologramNowMs += dt * 1000;
      const viewerPresent = driverRunning
        ? this.faceTrackerPresent
        : this.presenceTracker.present;
      const targetPose = viewerPresent
        ? driverRunning && this.faceTrackerPose
          ? this.faceTrackerPose
          : this.headPoseEstimator.pose
        : NEUTRAL_HEAD_POSE;
      const prevHX = this.hologramHead.headX;
      const prevHY = this.hologramHead.headY;
      const prevHZ = this.hologramHead.headZ;
      const prevBlend = this.hologramBlend;
      this.hologramHead.headX = approach(prevHX, targetPose.headX * awakeParallax, 8.5, dt);
      this.hologramHead.headY = approach(prevHY, targetPose.headY * awakeParallax, 8.5, dt);
      this.hologramHead.headZ = approach(prevHZ, targetPose.headZ * awakeParallax, 6.0, dt);
      this.hologramBlend = approach(prevBlend, awakeParallax, 6.5, dt);
      if (Math.abs(this.hologramHead.headX) < 1e-4 && targetPose.headX === 0) {
        this.hologramHead.headX = 0;
      }
      if (Math.abs(this.hologramHead.headY) < 1e-4 && targetPose.headY === 0) {
        this.hologramHead.headY = 0;
      }
      if (Math.abs(this.hologramHead.headZ) < 1e-4 && targetPose.headZ === 0) {
        this.hologramHead.headZ = 0;
      }
      const prevGaze = this.lastHologramGaze.gazeTarget;
      this.lastHologramGaze = this.hologramGaze.update({
        enabled: true,
        viewerPresent,
        head: this.hologramHead,
        activeWindowDir: this.activeWindowDir,
        nowMs: this.hologramNowMs,
      });
      this.applyOffAxisHologramCamera();
      const headMoved =
        Math.abs(this.hologramHead.headX - prevHX) > 1e-4 ||
        Math.abs(this.hologramHead.headY - prevHY) > 1e-4 ||
        Math.abs(this.hologramHead.headZ - prevHZ) > 1e-4 ||
        Math.abs(this.hologramBlend - prevBlend) > 1e-4 ||
        this.lastHologramGaze.gazeTarget !== prevGaze;
      if (headMoved) {
        this.stir();
      }
      return;
    }

    if (this.offAxisMatrixFrozen || this.hologramBlend > 0) {
      this.hologramBlend = 0;
      this.hologramHead = { ...NEUTRAL_HEAD_POSE };
      this.lastHologramGaze = {
        gazeTarget: "idle",
        eyeX: 0,
        eyeY: 0,
        headYawBias: 0,
        headPitchBias: 0,
      };
      this.restoreSymmetricProjection();
    }

    const moved =
      Math.abs(this.webcamParallax.offsetX - prevX) > 1e-5 ||
      Math.abs(this.webcamParallax.offsetY - prevY) > 1e-5 ||
      Math.abs(this.webcamParallax.yawDeg - prevYaw) > 1e-4;
    if (moved) {
      this.applyCameraWithParallax();
      this.stir();
    }
  }

  private applyFraming(): void {
    if (this.isHologramActive()) {
      this.applyOffAxisHologramCamera();
    } else {
      this.applyCameraWithParallax();
    }
    this.skyLight.intensity = this.baseLighting.skyIntensity * this.framing.rimLight;
    this.sunLight.intensity = this.baseLighting.sunIntensity * this.framing.rimLight;
    this.rig?.vrmRig?.applyShaderPreset({
      rimLight: this.framing.rimLight,
      outlineThickness: this.framing.outlineThickness,
    });
    this.rig?.glbRig?.applyShaderPreset({
      rimLight: this.framing.rimLight,
      outlineThickness: this.framing.outlineThickness,
    });
    this.mmdAnimeShader.setRimLightScale(this.framing.rimLight);
    for (const mat of this.scene.materials) {
      const mmdMat = mat as unknown as { outlineWidth?: number };
      if (typeof mmdMat.outlineWidth === "number") {
        let baseWidth = this.baseOutlineWidths.get(mat);
        if (baseWidth === undefined) {
          baseWidth = mmdMat.outlineWidth;
          this.baseOutlineWidths.set(mat, baseWidth);
        }
        mmdMat.outlineWidth = baseWidth * this.framing.outlineThickness;
      }
    }
    this.stir();
  }

  /** Points the camera so the whole figure fills the canvas with a little headroom. */
  private frameMeshes(
    parts: readonly {
      getVerticesData(kind: string): unknown;
      computeWorldMatrix?(force?: boolean): unknown;
      getBoundingInfo?(): {
        boundingBox: {
          minimumWorld: { x: number; y: number };
          maximumWorld: { x: number; y: number };
        };
      };
    }[],
  ): void {
    let bottom = Infinity;
    let top = -Infinity;
    let left = Infinity;
    let right = -Infinity;
    for (const part of parts) {
      try {
        part.computeWorldMatrix?.(true);
        const info = part.getBoundingInfo?.();
        if (info) {
          const min = info.boundingBox.minimumWorld;
          const max = info.boundingBox.maximumWorld;
          if (
            Number.isFinite(min.x) &&
            Number.isFinite(min.y) &&
            Number.isFinite(max.x) &&
            Number.isFinite(max.y) &&
            max.y - min.y > 1e-4
          ) {
            if (min.y < bottom) bottom = min.y;
            if (max.y > top) top = max.y;
            if (min.x < left) left = min.x;
            if (max.x > right) right = max.x;
            continue;
          }
        }
      } catch {
        // Fall through to raw vertex buffer inspection below.
      }
      const positions = part.getVerticesData(VertexBuffer.PositionKind) as ArrayLike<number> | null;
      if (!positions) continue;
      for (let i = 0; i < positions.length; i += 3) {
        const x = positions[i] ?? 0;
        const y = positions[i + 1] ?? 0;
        if (y < bottom) bottom = y;
        if (y > top) top = y;
        if (x < left) left = x;
        if (x > right) right = x;
      }
    }
    if (!Number.isFinite(bottom) || !Number.isFinite(top)) {
      bottom = 0;
      top = 20;
      left = -5;
      right = 5;
    }
    this.baseBounds = {
      height: Math.max(1, top - bottom),
      centerX: (left + right) / 2,
      centerY: bottom + Math.max(1, top - bottom) / 2,
    };
    this.cortanaHologram.syncBounds(this.baseBounds);
    this.applyFraming();
  }

  /**
   * Advances procedural facial animation (live blink, visemes, gaze, 12 Hz cursor tracking,
   * mood, music sway, and speech/tool cues) and renders to `<canvas id="stage-2d">` with ZERO
   * WebGL draw calls (`A-7`).
   */
  private step2DFrame(dt: number): void {
    const safeDt = Math.max(0.001, Math.min(0.1, dt));
    this.clock += safeDt;
    const t = this.clock;
    this.stepWebcamParallax(safeDt);
    // A 2D picture does not fly, but under reduced motion it fades like a 3D one.
    this.stepTravel(null, safeDt);

    this.sleep = approach(this.sleep, this.asleep ? 1 : 0, this.asleep ? 1.2 : 5, safeDt);
    this.attention = approach(this.attention, this.listening && !this.asleep ? 1 : 0, 5, safeDt);
    this.startle = approach(this.startle, 0, 2.5, safeDt);

    if (this.blinkStartedAt < 0 && t >= this.nextBlinkAt) this.blinkStartedAt = t;
    let blink = 0;
    if (this.blinkStartedAt >= 0) {
      const phase = (t - this.blinkStartedAt) / 0.2;
      if (phase >= 1) {
        this.blinkStartedAt = -1;
        this.nextBlinkAt = t + 1.8 + Math.random() * 4.2;
      } else {
        blink = Math.sin(phase * Math.PI);
      }
    }
    if (blink >= 0.72 && !this.lastBlinkWasPeak) {
      this.lastBlinkWasPeak = true;
      this.procedural.triggerBlinkCoupledSaccade();
    } else if (blink < 0.35) {
      this.lastBlinkWasPeak = false;
    }
    const effectiveBlink = this.pmxWink > 0.15 ? 0 : blink;
    this.currentBlink = Math.max(effectiveBlink, this.sleep);

    this.talkLevel = approach(this.talkLevel, t < this.talkUntil ? 1 : 0, 14, safeDt);
    const visemeSample = this.visemeTimeline.sampleAt(this.nowAudioSec());
    const targetVisemes = visemeSample.weights;
    const activeCue = visemeSample.cue;
    this.audioCueSmoothed.eyebrowRaise = approach(
      this.audioCueSmoothed.eyebrowRaise,
      activeCue ? activeCue.eyebrowRaise : 0,
      14,
      safeDt,
    );
    this.audioCueSmoothed.headTiltDeg = approach(
      this.audioCueSmoothed.headTiltDeg,
      activeCue ? activeCue.headTiltDeg : 0,
      10,
      safeDt,
    );
    this.audioCueSmoothed.nodDrive = approach(
      this.audioCueSmoothed.nodDrive,
      activeCue ? activeCue.nodDrive : 0,
      12,
      safeDt,
    );
    this.audioCueSmoothed.laugh = approach(
      this.audioCueSmoothed.laugh,
      activeCue ? activeCue.laugh : 0,
      12,
      safeDt,
    );
    this.speechCueBoost.eyebrowRaise = approach(this.speechCueBoost.eyebrowRaise, 0, 4.5, safeDt);
    this.speechCueBoost.headTiltDeg = approach(this.speechCueBoost.headTiltDeg, 0, 4.5, safeDt);

    if (this.rig) {
      const visemeKeys: readonly VowelViseme[] = ["A", "I", "U", "E", "O"];
      for (const key of visemeKeys) {
        this.rig.visemeWeights[key] = approach(this.rig.visemeWeights[key], targetVisemes[key], 28, safeDt);
      }
    }

    const wanted =
      this.voiceLevel !== null
        ? this.voiceLevel * 0.75
        : this.talkLevel * (0.2 + 0.4 * Math.abs(Math.sin(t * 13.5) * Math.sin(t * 5.1 + 1)));
    this.mouthOpen = approach(this.mouthOpen, wanted, 30, safeDt);

    const nowWallMs = performance.now();
    const awake = 1 - this.sleep;
    const musicFrame =
      this.music.enabled && !this.asleep ? this.music.step(safeDt, nowWallMs) : null;
    this.lastMusicFrame = musicFrame;

    const desktopCursorFresh =
      this.desktopCursorDir !== null && nowWallMs - this.desktopCursorDir.updatedAtMs <= 4500;
    const explicitStateGaze =
      this.characterStateFrame !== null && this.characterStateFrame.state !== "idle";
    const useDesktopCursor =
      desktopCursorFresh && !this.toolChoreographyActive && !explicitStateGaze;
    const desiredEyeX = useDesktopCursor
      ? (this.desktopCursorDir?.dx ?? 0) * 0.65
      : this.gazeTarget.x;
    const desiredEyeY = useDesktopCursor
      ? (this.desktopCursorDir?.dy ?? 0) * 0.5
      : this.gazeTarget.y;
    // Over that, mixed as in 3D: a look cue, then him while he speaks or types, then a reach.
    const layers = this.gazeLayers();
    const eyeX = towardGaze(desiredEyeX, layers, "x");
    const eyeY = towardGaze(desiredEyeY, layers, "y");

    this.eyeGaze.x = approach(this.eyeGaze.x, eyeX * awake, 26, safeDt);
    this.eyeGaze.y = approach(this.eyeGaze.y, eyeY * awake, 26, safeDt);
    this.gaze.x = approach(this.gaze.x, eyeX * awake, 7.5, safeDt);
    this.gaze.y = approach(this.gaze.y, eyeY * awake, 7.5, safeDt);
    if (this.oculesicsEnabled) {
      this.oculesics.setConversationState(this.resolveOculesicsConversationState(nowWallMs));
      this.lastOculesicsFrame = this.oculesics.step(safeDt);
    }
    this.touchSquishDeg = approach(this.touchSquishDeg, 0, 8.5, safeDt);
    this.paralinguistic.leanForward = approach(
      this.paralinguistic.leanForward,
      this.paralinguisticTarget.leanForward,
      4,
      safeDt,
    );
    this.paralinguistic.headTiltDeg = approach(
      this.paralinguistic.headTiltDeg,
      this.paralinguisticTarget.headTiltDeg,
      4,
      safeDt,
    );
    this.paralinguistic.energyScale = approach(
      this.paralinguistic.energyScale,
      this.paralinguisticTarget.energyScale,
      4,
      safeDt,
    );

    if (this.gpuYieldedTo2D && this.rig?.kind !== "sprite2d") {
      const drive = this.build2DDriveState(this.mouthOpen);
      if (this.yield2DRenderer) {
        this.yield2DRenderer.renderFrame(drive);
      } else if (this.yield2DPortraitImage && this.yield2DCtx) {
        const ctx = this.yield2DCtx;
        const cw = ctx.canvas?.width || this.canvas2d?.width || 280;
        const ch = ctx.canvas?.height || this.canvas2d?.height || 430;
        ctx.clearRect(0, 0, cw, ch);
        const breathe = 1 + Math.sin(this.clock * 2.1) * 0.008;
        const px = (drive.parallax?.offsetX ?? 0) * cw * 0.04;
        const py = -(drive.parallax?.offsetY ?? 0) * ch * 0.03;
        ctx.save();
        ctx.globalAlpha = 1;
        ctx.translate(cw * 0.5 + px, ch * 0.5 + py);
        ctx.scale(breathe, breathe);
        ctx.drawImage(this.yield2DPortraitImage, -cw * 0.5, -ch * 0.5, cw, ch);
        ctx.restore();
      }
    } else {
      this.runStageLayers(safeDt);
    }
    this.twoDRenderCount += 1;
    this.syncPhysicsPauseState();
  }

  private animate(): void {
    const dt = Math.min(0.1, this.engine.getDeltaTime() / 1000);
    this.clock += dt;
    this.stepWebcamParallax(dt);
    const rig = this.rig;
    if (!rig) {
      this.runStageLayers(dt);
      return;
    }
    const t = this.clock;

    // --- face ---------------------------------------------------------------
    const targets = new Map<string, number>();
    const mood: Mood = this.thinking && this.mood === "neutral" ? "thinking" : this.mood;
    for (const [names, weight] of MOOD_FACES[mood]) {
      const name = names.find((candidate) => rig.morphNames.has(candidate));
      if (name) targets.set(name, weight);
    }
    for (const name of new Set([...rig.face.keys(), ...targets.keys()])) {
      const next = approach(rig.face.get(name) ?? 0, targets.get(name) ?? 0, 7, dt);
      if (next < 0.002 && !targets.has(name)) {
        rig.face.delete(name);
        rig.setMorphWeight(name, 0);
      } else {
        rig.face.set(name, next);
      }
    }

    this.sleep = approach(this.sleep, this.asleep ? 1 : 0, this.asleep ? 1.2 : 5, dt);
    this.attention = approach(this.attention, this.listening && !this.asleep ? 1 : 0, 5, dt);
    this.startle = approach(this.startle, 0, 2.5, dt);

    // One-off mocap-inspired conversation gestures across 10 curated shapes.
    let motion: GestureMotionSample = {
      nod: 0,
      shake: 0,
      perk: 0,
      wave: 0,
      waveSwing: 0,
      think: 0,
      point: 0,
      shrug: 0,
      salute: 0,
      cheer: 0,
      bow: 0,
    };
    if (this.gesture) {
      const phase = (t - this.gesture.startedAt) / GESTURES[this.gesture.kind];
      if (phase >= 1) this.gesture = null;
      else motion = evaluateGestureMotion(this.gesture.kind, phase);
    }

    if (this.blinkStartedAt < 0 && t >= this.nextBlinkAt) this.blinkStartedAt = t;
    let blink = 0;
    if (this.blinkStartedAt >= 0) {
      const phase = (t - this.blinkStartedAt) / 0.2;
      if (phase >= 1) {
        this.blinkStartedAt = -1;
        this.nextBlinkAt = t + 1.8 + Math.random() * 4.2;
      } else {
        blink = Math.sin(phase * Math.PI);
      }
    }
    if (blink >= 0.72 && !this.lastBlinkWasPeak) {
      this.lastBlinkWasPeak = true;
      this.procedural.triggerBlinkCoupledSaccade();
    } else if (blink < 0.35) {
      this.lastBlinkWasPeak = false;
    }

    this.talkLevel = approach(this.talkLevel, t < this.talkUntil ? 1 : 0, 14, dt);
    const visemeSample = this.visemeTimeline.sampleAt(this.nowAudioSec());
    const targetVisemes: VisemeWeights = visemeSample.weights;
    const activeCue = visemeSample.cue;
    this.audioCueSmoothed.eyebrowRaise = approach(
      this.audioCueSmoothed.eyebrowRaise,
      activeCue ? activeCue.eyebrowRaise : 0,
      14,
      dt,
    );
    this.audioCueSmoothed.headTiltDeg = approach(
      this.audioCueSmoothed.headTiltDeg,
      activeCue ? activeCue.headTiltDeg : 0,
      10,
      dt,
    );
    this.audioCueSmoothed.nodDrive = approach(
      this.audioCueSmoothed.nodDrive,
      activeCue ? activeCue.nodDrive : 0,
      12,
      dt,
    );
    this.audioCueSmoothed.laugh = approach(
      this.audioCueSmoothed.laugh,
      activeCue ? activeCue.laugh : 0,
      12,
      dt,
    );

    const nowWallMs = performance.now();
    this.speechCueBoost.eyebrowRaise = approach(this.speechCueBoost.eyebrowRaise, 0, 4.5, dt);
    this.speechCueBoost.headTiltDeg = approach(this.speechCueBoost.headTiltDeg, 0, 4.5, dt);
    if (nowWallMs > this.pmxBlushUntil) this.pmxBlushTarget = 0;
    if (nowWallMs > this.pmxWinkUntil) this.pmxWinkTarget = 0;
    this.pmxBlush = approach(this.pmxBlush, this.pmxBlushTarget, this.pmxBlushTarget > 0 ? 12 : 3.2, dt);
    this.pmxWink = approach(this.pmxWink, this.pmxWinkTarget, this.pmxWinkTarget > 0 ? 22 : 12, dt);
    const awakeNow = 1 - this.sleep;
    const haloBase =
      awakeNow *
      (0.55 +
        0.2 * Math.sin(t * 1.4) +
        (mood === "excited" || mood === "happy" ? 0.2 : 0) +
        this.attention * 0.15);
    this.pmxHalo = approach(this.pmxHalo, Math.max(0, Math.min(1, haloBase)), 4.5, dt);

    const visemeKeys: readonly VowelViseme[] = ["A", "I", "U", "E", "O"];
    for (const key of visemeKeys) {
      rig.visemeWeights[key] = approach(rig.visemeWeights[key], targetVisemes[key], 28, dt);
    }
    const visemesDriving =
      visemeSample.active ||
      visemeKeys.some((key) => rig.visemeWeights[key] > 0.015);

    const wanted =
      this.voiceLevel !== null
        ? this.voiceLevel * 0.75
        : this.talkLevel * (0.2 + 0.4 * Math.abs(Math.sin(t * 13.5) * Math.sin(t * 5.1 + 1)));
    this.mouthOpen = approach(this.mouthOpen, wanted, 30, dt);
    const mouth = this.mouthOpen;

    const effectiveBlink = this.pmxWink > 0.15 ? 0 : blink;
    this.currentBlink = Math.max(effectiveBlink, this.sleep);

    const applied = new Map(rig.face);
    const blinkMorph = BLINK_MORPHS.find((name) => rig.morphNames.has(name));
    if (blinkMorph) {
      // Suppress bilateral blink while a crisp single-eye `ウィンク` wink is active.
      applied.set(blinkMorph, Math.max(applied.get(blinkMorph) ?? 0, this.currentBlink));
    }
    const browUp = BROW_UP_MORPHS.find((name) => rig.morphNames.has(name));
    const desiredBrowUp = Math.max(
      this.attention * 0.3,
      this.audioCueSmoothed.eyebrowRaise * 0.55,
      this.speechCueBoost.eyebrowRaise,
    );
    if (browUp && desiredBrowUp > 0.01) {
      applied.set(browUp, Math.max(applied.get(browUp) ?? 0, desiredBrowUp));
    } else if (browUp && !rig.face.has(browUp)) {
      applied.set(browUp, 0);
    }
    const laughSmile = SMILE_CUE_MORPHS.find((name) => rig.morphNames.has(name));
    if (laughSmile && this.audioCueSmoothed.laugh > 0.05) {
      applied.set(laughSmile, Math.max(applied.get(laughSmile) ?? 0, this.audioCueSmoothed.laugh * 0.75));
    }
    const blushMorph = PMX_EXPRESSION_MORPHS.blush.find((name) => rig.morphNames.has(name));
    if (blushMorph) {
      applied.set(blushMorph, Math.max(applied.get(blushMorph) ?? 0, this.pmxBlush));
    }
    const leftWinkMorph = WINK_LEFT_MORPHS.find((name) => rig.morphNames.has(name));
    const rightWinkMorph = WINK_RIGHT_MORPHS.find((name) => rig.morphNames.has(name));
    if (leftWinkMorph || rightWinkMorph) {
      const activeMorph =
        this.activeWinkSide === "left"
          ? (leftWinkMorph ?? rightWinkMorph)
          : (rightWinkMorph ?? leftWinkMorph);
      const inactiveMorph =
        activeMorph === leftWinkMorph ? rightWinkMorph : leftWinkMorph;
      if (activeMorph) {
        applied.set(activeMorph, Math.max(applied.get(activeMorph) ?? 0, this.pmxWink));
      }
      if (inactiveMorph && !rig.face.has(inactiveMorph)) {
        applied.set(inactiveMorph, 0);
      }
    } else {
      const winkMorph = PMX_EXPRESSION_MORPHS.wink.find((name) => rig.morphNames.has(name));
      if (winkMorph) {
        applied.set(winkMorph, Math.max(applied.get(winkMorph) ?? 0, this.pmxWink));
      }
    }
    const haloMorph = PMX_EXPRESSION_MORPHS.halo.find((name) => rig.morphNames.has(name));
    if (haloMorph) {
      applied.set(haloMorph, Math.max(applied.get(haloMorph) ?? 0, this.pmxHalo));
    }
    // Companion-state ARKit-52 / VRM 1.0 micro-blendshapes (enum-only, zero free-text).
    const companionMod = computeCompanionStateModulation(this.companionState);
    this.lastMicroBlendshapes = {
      eyeSquint: Number((companionMod.microBlendshapes.eyeSquint * awakeNow).toFixed(4)),
      browInnerUp: Number((companionMod.microBlendshapes.browInnerUp * awakeNow).toFixed(4)),
      mouthSmileLeft: Number((companionMod.microBlendshapes.mouthSmileLeft * awakeNow).toFixed(4)),
      mouthSmileRight: Number((companionMod.microBlendshapes.mouthSmileRight * awakeNow).toFixed(4)),
      cheekPuff: Number((companionMod.microBlendshapes.cheekPuff * awakeNow).toFixed(4)),
    };
    const microKeys: readonly (keyof CompanionMicroBlendshapes)[] = [
      "eyeSquint",
      "browInnerUp",
      "mouthSmileLeft",
      "mouthSmileRight",
      "cheekPuff",
    ];
    for (const microKey of microKeys) {
      const microWeight = this.lastMicroBlendshapes[microKey];
      const candidates = ARKIT_MICRO_BLENDSHAPE_CANDIDATES[microKey];
      if (microKey === "eyeSquint") {
        // Apply to bilateral pair if both exist, else single unified candidate.
        const hasLeft = rig.morphNames.has("eyeSquintLeft");
        const hasRight = rig.morphNames.has("eyeSquintRight");
        if (hasLeft || hasRight) {
          if (hasLeft) applied.set("eyeSquintLeft", Math.max(applied.get("eyeSquintLeft") ?? 0, microWeight));
          if (hasRight) applied.set("eyeSquintRight", Math.max(applied.get("eyeSquintRight") ?? 0, microWeight));
          continue;
        }
      }
      const match = candidates.find((candidate) => rig.morphNames.has(candidate));
      if (match) {
        if (microWeight > 0.002) {
          applied.set(match, Math.max(applied.get(match) ?? 0, microWeight));
        } else if (!rig.face.has(match)) {
          applied.set(match, 0);
        }
      }
    }
    const surprise = SURPRISE_MORPHS.find((name) => rig.morphNames.has(name));
    if (surprise && this.startle > 0.02) {
      applied.set(surprise, Math.max(applied.get(surprise) ?? 0, this.startle * 0.7));
    } else if (surprise && !rig.face.has(surprise)) {
      applied.set(surprise, 0);
    }
    if (visemesDriving) {
      for (const key of visemeKeys) {
        const morphName = rig.visemeMorphs[key];
        if (!morphName) continue;
        applied.set(morphName, Math.max(applied.get(morphName) ?? 0, rig.visemeWeights[key]));
      }
    } else {
      for (const key of visemeKeys) {
        const morphName = rig.visemeMorphs[key];
        if (morphName && !rig.face.has(morphName)) applied.set(morphName, 0);
      }
      if (rig.talkMorph) applied.set(rig.talkMorph, Math.max(applied.get(rig.talkMorph) ?? 0, mouth));
    }
    for (const [name, weight] of applied) rig.setMorphWeight(name, weight);

    const musicFrame = this.music.enabled && !this.asleep
      ? this.music.step(dt, performance.now())
      : null;
    this.lastMusicFrame = musicFrame;
    const windSample = this.wind.step(dt, {
      audioEnergy: musicFrame?.active ? musicFrame.overallEnergy : 0,
    });

    this.cortanaHologram.step(dt);
    if (rig.vrmRig || rig.kind === "mmd") {
      computeEyeHighlightParallax(
        this.eyeGaze.x,
        this.eyeGaze.y,
        this.gaze.x * 0.45,
        this.gaze.y * 0.35,
        0.045,
        this.eyeHighlightParallax,
      );
      if (rig.vrmRig) {
        rig.vrmRig.setMaterialTime(t);
        rig.vrmRig.setEyeHighlightParallax(
          this.eyeHighlightParallax.offsetX,
          this.eyeHighlightParallax.offsetY,
          this.eyeHighlightParallax.intensity,
        );
      } else {
        this.mmdAnimeShader.setEyeHighlightParallax(
          this.eyeHighlightParallax.offsetX,
          this.eyeHighlightParallax.offsetY,
          this.eyeHighlightParallax.intensity,
        );
      }
    }
    this.syncPhysicsPauseState();
    const physicsPaused = this.shouldPausePhysics();

    // --- body + motion clips (VMD / VRMA) + unified procedural soul --------
    const awake = 1 - this.sleep;
    this.stepWorkPresence(rig, dt);
    this.stepTravel(rig, dt);
    const trip = this.travelFrame.pose;
    const workArms = this.travelFrame.arms;
    const idleProfile = IDLE_LOOP_PROFILES[this.idlePreset] ?? IDLE_LOOP_PROFILES["calm-breathe"];
    if (t >= this.nextSaccadeAt) {
      const saccadeSpan = Math.max(
        0.5,
        idleProfile.saccadeIntervalMaxSec - idleProfile.saccadeIntervalMinSec,
      );
      this.nextSaccadeAt = t + idleProfile.saccadeIntervalMinSec + Math.random() * saccadeSpan;
      this.saccadeTarget = {
        x: (Math.random() - 0.5) * 0.32,
        y: (Math.random() - 0.5) * 0.18,
      };
    }
    const ambientGesture = this.idleFlourishes.poll(
      t,
      this.idlePreset,
      awake > 0.9 && !this.thinking && !this.listening && !this.gesture && this.talkLevel < 0.05,
    );
    if (ambientGesture) this.play(ambientGesture);
    this.saccade.x = approach(this.saccade.x, this.saccadeTarget.x * awake, 14, dt);
    this.saccade.y = approach(this.saccade.y, this.saccadeTarget.y * awake, 14, dt);

    // 3-tier layered gaze tracking driven by ProceduralAvatarController critically damped springs.
    // Includes Electron-local 12 Hz geometry-only screen cursor tracking when idle (zero webcam/text).
    const hologramActive = this.isHologramActive();
    const hologramGazeActive = hologramActive && this.lastHologramGaze.gazeTarget !== "idle";
    const desktopCursorFresh =
      this.desktopCursorDir !== null && nowWallMs - this.desktopCursorDir.updatedAtMs <= 4500;
    const explicitStateGaze =
      this.characterStateFrame !== null && this.characterStateFrame.state !== "idle";
    const useDesktopCursor =
      !hologramGazeActive &&
      desktopCursorFresh &&
      !this.toolChoreographyActive &&
      !explicitStateGaze;
    const desiredEyeX = hologramGazeActive
      ? this.lastHologramGaze.eyeX
      : useDesktopCursor
        ? (this.desktopCursorDir?.dx ?? 0) * 0.65
        : this.gazeTarget.x;
    const desiredEyeY = hologramGazeActive
      ? this.lastHologramGaze.eyeY
      : useDesktopCursor
        ? (this.desktopCursorDir?.dy ?? 0) * 0.5
        : this.gazeTarget.y;
    const desiredHeadX = hologramGazeActive
      ? this.lastHologramGaze.headYawBias
      : useDesktopCursor
        ? (this.desktopCursorDir?.dx ?? 0) * 0.45
        : this.gazeTarget.x;
    const desiredHeadY = hologramGazeActive
      ? this.lastHologramGaze.headPitchBias
      : useDesktopCursor
        ? (this.desktopCursorDir?.dy ?? 0) * 0.35
        : this.gazeTarget.y;
    const saccadeScale = hologramGazeActive ? 0.3 : 1;
    // Over that (RB32): a look cue, then him while he speaks or types, then her reaching hand.
    const layers = this.gazeLayers();
    const eyeX = towardGaze(desiredEyeX, layers, "x");
    const eyeY = towardGaze(desiredEyeY, layers, "y");
    const headX = towardGaze(desiredHeadX, layers, "x");
    const headY = towardGaze(desiredHeadY, layers, "y");

    const perchSeated =
      this.perchTelemetry.enabled &&
      (this.perchTelemetry.state === "perched" || this.perchTelemetry.state === "dodging") &&
      this.perchTelemetry.anchor === "titlebar-top";
    const isSeated =
      (perchSeated || this.sitting.currentPlacement()?.seated === true) && !this.asleep;
    const isEdgePeek = this.whisperPeekActive && !this.asleep;

    this.procedural.setCompanionStateEnums(this.companionState);
    this.procedural.setReducedMotion(this.reducedMotion);
    this.procedural.setSeated(isSeated);
    this.procedural.setEdgePeek(isEdgePeek, this.whisperPeekSide);
    this.procedural.setCursorTarget(eyeX * awake, eyeY * awake);
    this.procedural.setMusicReactiveFrame(musicFrame);
    this.procedural.setSpeakingLevel(this.voiceLevel ?? this.mouthOpen);
    if (activeCue) this.procedural.setExpressiveCue(activeCue);
    // While a layer above holds her gaze, oculesics' aims (thinking aversion, glances) stay off it.
    this.oculesics.setGazeHeld(layers.some((layer) => layer !== null && layer.w > 0));
    if (this.oculesicsEnabled) {
      const oculesicsState = this.resolveOculesicsConversationState(nowWallMs);
      this.procedural.setOculesicsState(oculesicsState);
    }
    if (this.neuralFaceAdapter) {
      const dominantVowel: VowelViseme | null = visemesDriving
        ? visemeKeys.reduce<VowelViseme>(
            (best, key) => (rig.visemeWeights[key] > rig.visemeWeights[best] ? key : best),
            "A",
          )
        : null;
      const heuristicFrame =
        dominantVowel && rig.visemeWeights[dominantVowel] > 0.02
          ? {
              timeMs: nowWallMs,
              durationMs: 33,
              viseme: dominantVowel,
              weight: rig.visemeWeights[dominantVowel],
            }
          : mouth > 0.02
            ? { timeMs: nowWallMs, durationMs: 33, viseme: "A" as const, weight: mouth }
            : null;
      this.neuralFaceAdapter.setHeuristicViseme(heuristicFrame);
      const liveSpeakEnergy = Math.max(this.voiceLevel ?? 0, mouth);
      if (
        this.neuralFaceAdapter.getEligibility().eligible &&
        (liveSpeakEnergy > 0.015 || visemesDriving) &&
        (!this.neuralFaceAdapter.hasExternalProvider() ||
          this.neuralFaceAdapter.getTelemetry().consecutiveFailures > 0)
      ) {
        if (
          this.neuralFaceAdapter.feedLiveSpeechEnvelope({
            visemeWeights: visemesDriving ? rig.visemeWeights : undefined,
            dominantViseme: heuristicFrame,
            energy: liveSpeakEnergy,
            mood: this.mood,
            emphasis: activeCue?.emphasis ?? 0,
            laugh: this.audioCueSmoothed.laugh,
            eyebrowRaise: this.audioCueSmoothed.eyebrowRaise,
            timestampMs: nowWallMs,
          })
        ) {
          this.emitNeuralTelemetry(false);
        }
      }
    }
    if (this.neuralGestureAdapter && this.neuralGestureAdapter.getEligibility().eligible) {
      const liveSpeakEnergy = Math.max(this.voiceLevel ?? 0, mouth);
      if (liveSpeakEnergy > 0.015 || visemesDriving) {
        const prosodyInput: CoSpeechProsodyInput = {
          speakingLevel: liveSpeakEnergy,
          phrasePhaseSec: this.clock,
          emphasis: activeCue?.emphasis ?? 0,
          nodDrive: this.audioCueSmoothed.nodDrive,
          postureEnergy: activeCue?.postureEnergy ?? 1,
          mood: this.mood,
          timestampMs: nowWallMs,
        };
        if (
          this.neuralGestureAdapter.hasExternalProvider() &&
          !this.neuralGestureInFlight &&
          nowWallMs - this.lastNeuralGestureRequestMs >= 33
        ) {
          this.neuralGestureInFlight = true;
          this.lastNeuralGestureRequestMs = nowWallMs;
          void this.neuralGestureAdapter
            .requestNeuralGestureFrame(prosodyInput)
            .then((accepted) => {
              if (accepted) this.stir();
              this.emitNeuralTelemetry(false);
            })
            .catch(() => undefined)
            .finally(() => {
              this.neuralGestureInFlight = false;
            });
        } else if (
          !this.neuralGestureAdapter.hasExternalProvider() ||
          this.neuralGestureAdapter.getTelemetry().consecutiveFailures > 0
        ) {
          if (this.neuralGestureAdapter.feedSpeechProsody(prosodyInput)) {
            this.emitNeuralTelemetry(false);
          }
        }
      }
    }
    const procPose = this.procedural.step(dt);
    const oculesicsFrame = procPose.oculesics;
    this.lastOculesicsFrame = oculesicsFrame ?? null;

    // Layer asymmetric Oculesics blinks, inviting turn-yield brow lift, and opt-in Audio2Face-3D morphs.
    if (oculesicsFrame && this.pmxWink <= 0.15) {
      const ocuBlinkMax = Math.max(oculesicsFrame.blinkLeft, oculesicsFrame.blinkRight);
      if (rig.morphNames.has("blinkLeft") && rig.morphNames.has("blinkRight")) {
        rig.setMorphWeight(
          "blinkLeft",
          Math.max(applied.get("blinkLeft") ?? 0, oculesicsFrame.blinkLeft, this.sleep),
        );
        rig.setMorphWeight(
          "blinkRight",
          Math.max(applied.get("blinkRight") ?? 0, oculesicsFrame.blinkRight, this.sleep),
        );
      } else if (blinkMorph && ocuBlinkMax > this.currentBlink) {
        this.currentBlink = Math.max(this.currentBlink, ocuBlinkMax);
        rig.setMorphWeight(blinkMorph, Math.max(applied.get(blinkMorph) ?? 0, this.currentBlink));
      }
      if (oculesicsFrame.browLiftWeight > 0.005) {
        const browTarget = rig.morphNames.has("browInnerUp") ? "browInnerUp" : browUp;
        if (browTarget) {
          rig.setMorphWeight(
            browTarget,
            Math.max(applied.get(browTarget) ?? 0, oculesicsFrame.browLiftWeight),
          );
        }
      }
    }
    if (this.neuralFaceAdapter && this.neuralFaceAdapter.getEligibility().eligible) {
      const neuralMorphs = this.neuralFaceAdapter.sampleMorphTargets();
      if (neuralMorphs.source === "audio2face-3d-v2.3.1") {
        const table = rig.kind === "mmd" ? neuralMorphs.pmx : neuralMorphs.vrm1;
        for (const [morphName, weight] of Object.entries(table)) {
          if (weight > 0.001 && rig.morphNames.has(morphName)) {
            rig.setMorphWeight(morphName, Math.max(applied.get(morphName) ?? 0, weight));
          }
        }
      }
    }

    const effectiveHeadYawDeg =
      !hologramGazeActive && oculesicsFrame
        ? procPose.headYawDeg + oculesicsFrame.headYawDeg * 0.7
        : procPose.headYawDeg;
    const effectiveHeadPitchDeg =
      !hologramGazeActive && oculesicsFrame
        ? procPose.headPitchDeg + oculesicsFrame.headPitchDeg * 0.7
        : procPose.headPitchDeg;

    // Sync public gaze diagnostics directly from ProceduralAvatarController + Oculesics springs.
    this.eyeGaze.x = Math.max(
      -1,
      Math.min(1, (procPose.eyeYawDeg + effectiveHeadYawDeg * 0.65) / 42),
    );
    this.eyeGaze.y = Math.max(
      -1,
      Math.min(1, (procPose.eyePitchDeg + effectiveHeadPitchDeg * 0.65) / 26),
    );
    this.gaze.x = Math.max(
      -1,
      Math.min(
        1,
        (effectiveHeadYawDeg / (42 * 0.72)) * 0.75 +
          approach(this.gaze.x, headX * awake, 7.5, dt) * 0.25,
      ),
    );
    this.gaze.y = Math.max(
      -1,
      Math.min(
        1,
        (effectiveHeadPitchDeg / (26 * 0.7)) * 0.75 +
          approach(this.gaze.y, headY * awake, 7.5, dt) * 0.25,
      ),
    );
    this.spineGaze.x = approach(this.spineGaze.x, this.gaze.x * awake, 3.0, dt);
    this.spineGaze.y = approach(this.spineGaze.y, this.gaze.y * awake, 3.0, dt);
    this.touchSquishDeg = approach(this.touchSquishDeg, 0, 8.5, dt);

    const liveEyeYawRad =
      (procPose.eyeYawDeg * 0.72 +
        (this.saccade.x * 3.5 + procPose.saccadeYawDeg) * saccadeScale) *
      DEG *
      awake;
    const liveEyePitchRad =
      (procPose.eyePitchDeg * 0.72 +
        (this.saccade.y * 2.5 + procPose.saccadePitchDeg) * saccadeScale) *
      DEG *
      awake;
    const eyeRotation = Quaternion.RotationYawPitchRoll(liveEyeYawRad, liveEyePitchRad, 0);

    // Step VMD / VRMA clips WITHOUT early return so live eye gaze, blink-coupled saccades,
    // and additive head/neck look-at always layer cleanly ON TOP of clips.
    let clipDrivingBody = false;

    if (this.activeVmd && rig.kind === "mmd" && rig.mmdModel) {
      this.activeVmd.frameTime30 += dt * 30;
      if (this.activeVmd.frameTime30 >= this.activeVmd.maxFrameTime30) {
        if (this.activeVmd.loop) {
          this.activeVmd.frameTime30 %= this.activeVmd.maxFrameTime30;
        } else {
          this.stopMotionClip();
          this.onMotionClipEnded?.();
        }
      }
      if (this.activeVmd) {
        void this.mmdRuntime?.seekAnimation(this.activeVmd.frameTime30, true);
        clipDrivingBody = true;
        // Layer live eye gaze + subtle additive head/neck look-at on top of VMD animation.
        const additiveNeck = Quaternion.RotationYawPitchRoll(
          procPose.headYawDeg * 0.18 * DEG * awake,
          procPose.headPitchDeg * 0.14 * DEG * awake,
          0,
        );
        const additiveHead = Quaternion.RotationYawPitchRoll(
          procPose.headYawDeg * 0.36 * DEG * awake,
          procPose.headPitchDeg * 0.32 * DEG * awake,
          0,
        );
        if (rig.multiplyBoneRotation) {
          rig.multiplyBoneRotation("neck", additiveNeck);
          rig.multiplyBoneRotation("head", additiveHead);
        } else {
          rig.setBoneRotation("neck", additiveNeck);
          rig.setBoneRotation("head", additiveHead);
        }
        rig.setBoneRotation("eyes", eyeRotation);
        rig.setBoneRotation("leftEye", eyeRotation.clone());
        rig.setBoneRotation("rightEye", eyeRotation.clone());
      }
    }

    if (!clipDrivingBody && this.vrmaClipName !== null && rig.kind === "vrm" && rig.vrmRig) {
      const vrmaPose = this.vrmaBridge.step(dt);
      const additiveNeck = Quaternion.RotationYawPitchRoll(
        procPose.headYawDeg * 0.2 * DEG * awake,
        procPose.headPitchDeg * 0.16 * DEG * awake,
        0,
      );
      const additiveHead = Quaternion.RotationYawPitchRoll(
        procPose.headYawDeg * 0.42 * DEG * awake,
        procPose.headPitchDeg * 0.36 * DEG * awake,
        0,
      );
      let clipWroteHead = false;
      let clipWroteNeck = false;
      let clipWroteLeftEye = false;
      let clipWroteRightEye = false;

      for (const [boneName, q] of Object.entries(vrmaPose.boneRotations)) {
        let rot = new Quaternion(q[0], q[1], q[2], q[3]);
        if (boneName === "head") {
          rot = rot.multiply(additiveHead);
          clipWroteHead = true;
        } else if (boneName === "neck") {
          rot = rot.multiply(additiveNeck);
          clipWroteNeck = true;
        } else if (boneName === "leftEye") {
          rot = rot.multiply(eyeRotation);
          clipWroteLeftEye = true;
        } else if (boneName === "rightEye") {
          rot = rot.multiply(eyeRotation);
          clipWroteRightEye = true;
        }
        rig.vrmRig.setBoneLocalRotation(boneName, rot);
      }
      if (!clipWroteNeck) rig.setBoneRotation("neck", additiveNeck);
      if (!clipWroteHead) rig.setBoneRotation("head", additiveHead);
      if (!clipWroteLeftEye) rig.setBoneRotation("leftEye", eyeRotation.clone());
      if (!clipWroteRightEye) rig.setBoneRotation("rightEye", eyeRotation.clone());

      for (const [exprName, w] of Object.entries(vrmaPose.expressions)) {
        rig.vrmRig.setExpression(exprName, Math.max(applied.get(exprName) ?? 0, w));
      }
      if (!vrmaPose.clipActive && vrmaPose.clipBlendWeight <= 0.001) {
        this.vrmaClipName = null;
        rig.vrmRig.resetAllHumanoidBones();
        this.onMotionClipEnded?.();
      } else {
        clipDrivingBody = true;
      }
    }

    // Drive VRM blendshape lookAt expressions when a VRM avatar has no eye bones (even during VRMA).
    if (
      rig.kind === "vrm" &&
      rig.vrmRig &&
      !rig.vrmRig.humanNodes.has("leftEye") &&
      !rig.vrmRig.humanNodes.has("rightEye")
    ) {
      const gx = this.eyeGaze.x * awake;
      const gy = this.eyeGaze.y * awake;
      if (rig.morphNames.has("lookLeft")) rig.setMorphWeight("lookLeft", Math.max(0, gx));
      if (rig.morphNames.has("lookRight")) rig.setMorphWeight("lookRight", Math.max(0, -gx));
      if (rig.morphNames.has("lookUp")) rig.setMorphWeight("lookUp", Math.max(0, gy));
      if (rig.morphNames.has("lookDown")) rig.setMorphWeight("lookDown", Math.max(0, -gy));
    }

    this.lastClipLayeredGazeActive = clipDrivingBody;
    if (!clipDrivingBody) {
      this.dockFacingDeg = approach(this.dockFacingDeg, this.dockFacingDegTarget * awake, 3, dt);
      this.tilt = approach(this.tilt, mood === "thinking" ? 1 : 0, 3, dt);
      this.lookUp = approach(this.lookUp, mood === "thinking" ? 1 : mood === "sad" ? -1 : 0, 3, dt);

      this.paralinguistic.leanForward = approach(
        this.paralinguistic.leanForward,
        this.paralinguisticTarget.leanForward,
        4,
        dt,
      );
      this.paralinguistic.headTiltDeg = approach(
        this.paralinguistic.headTiltDeg,
        this.paralinguisticTarget.headTiltDeg,
        4,
        dt,
      );
      this.paralinguistic.energyScale = approach(
        this.paralinguistic.energyScale,
        this.paralinguisticTarget.energyScale,
        4,
        dt,
      );
      const effectiveEnergy = this.paralinguistic.energyScale * companionMod.postureEnergyScale;
      const effectiveBreathing = this.breathingScale * companionMod.breathAmplitudeScale;
      const { breath, sway, weightShift, drift } = evaluateIdleLoop(
        this.idlePreset,
        t * companionMod.breathCadenceScale,
        awake,
        this.sleep,
        effectiveBreathing,
        this.talkGestureScale,
        effectiveEnergy,
      );
      const musicYaw = musicFrame?.active ? musicFrame.swayYawDeg * awake : 0;
      const musicRoll = musicFrame?.active ? musicFrame.swayRollDeg * awake : 0;
      const musicNod = musicFrame?.active ? musicFrame.headNodDeg * awake : 0;
      const listenNod = this.attention * Math.sin(t * 3.1) * 1.6;
      const seatedPeek = computeSeatedAndPeekBones({
        seatedBlend: procPose.seatedBlend,
        edgePeekBlend: procPose.edgePeekBlend,
        edgePeekSide: this.whisperPeekSide,
        elapsedSec: t,
        awake,
        energy: effectiveEnergy,
        reducedMotion: this.reducedMotion,
      });
      const lean =
        -this.attention * 3 -
        this.paralinguistic.leanForward * 4 * awake +
        procPose.spinePitchDeg * 0.45 * awake +
        motion.perk * 2 -
        motion.bow * 22 -
        this.sleep * 4 +
        seatedPeek.upperPitchDeg -
        trip.upperPitchDeg;

      rig.setBoneRotation("eyes", eyeRotation);
      rig.setBoneRotation("leftEye", eyeRotation.clone());
      rig.setBoneRotation("rightEye", eyeRotation.clone());

      rig.setBoneRotation(
        "hips",
        Quaternion.RotationYawPitchRoll(
          (weightShift * 0.9 + musicYaw * 0.35 - trip.bodyYawDeg - this.travelFrame.turnDeg) * DEG,
          (seatedPeek.hipsPitchDeg - trip.hipsPitchDeg) * DEG,
          (weightShift * 0.7 + musicRoll * 0.35 - trip.hipsRollDeg) * DEG,
        ),
      );
      const parallaxYaw = hologramActive ? 0 : this.webcamParallax.yawDeg * awake;
      rig.setBoneRotation(
        "upper",
        Quaternion.RotationYawPitchRoll(
          (sway * 1.2 +
            this.spineGaze.x * 4.2 +
            (this.dockFacingDeg + parallaxYaw * 0.75) * 0.45 +
            musicYaw * 0.55 +
            seatedPeek.upperYawDeg) *
            DEG -
            motion.point * 7 * DEG,
          (breath * 0.75 + lean + this.spineGaze.y * 1.8) * DEG,
          (drift * 0.8 - weightShift * 0.5 + musicRoll * 0.5 + seatedPeek.upperRollDeg) * DEG,
        ),
      );
      rig.setBoneRotation(
        "neck",
        Quaternion.RotationYawPitchRoll(
          (this.gaze.x * 6 + this.dockFacingDeg * 0.25 + parallaxYaw * 0.25) * DEG,
          (this.gaze.y * 3 - motion.bow * 6 + this.touchSquishDeg * 0.35 + musicNod * 0.35) * DEG,
          this.touchSquishDeg * 0.25 * DEG,
        ),
      );
      rig.setBoneRotation(
        "head",
        Quaternion.RotationYawPitchRoll(
          (effectiveHeadYawDeg * 0.42 +
            parallaxYaw * 0.4 +
            sway * 1.5 +
            motion.shake * 12 +
            motion.think * 6 +
            seatedPeek.headYawDeg) *
            DEG,
          (effectiveHeadPitchDeg * 0.52 +
            this.lookUp * 6 * awake -
            breath * 0.5 -
            (motion.nod * 9 +
              listenNod +
              (oculesicsFrame?.listeningNodDeg ?? 0) +
              motion.bow * 14 +
              musicNod * 0.65 +
              this.audioCueSmoothed.nodDrive * 4.5) -
            this.sleep * 20 +
            this.startle * 6 +
            this.touchSquishDeg * 0.65 -
            workArms.headPitchDeg) *
            DEG,
          (this.tilt * 9 * awake +
            procPose.headTiltDeg * 0.5 * awake +
            companionMod.warmTiltDeg * awake +
            (this.paralinguistic.headTiltDeg +
              this.audioCueSmoothed.headTiltDeg * 0.45 +
              this.speechCueBoost.headTiltDeg) *
              awake +
            drift * 1.5 +
            this.attention * 5 +
            motion.think * 11 +
            motion.shrug * 7 +
            this.sleep * 6 +
            this.touchSquishDeg * 0.4 +
            musicRoll * 0.3 +
            seatedPeek.headRollDeg) *
            DEG,
        ),
      );

      const shoulderBreath = breath * 1.1 * DEG + motion.shrug * 14 * DEG;
      rig.setBoneRotation("leftShoulder", Quaternion.RotationYawPitchRoll(0, 0, shoulderBreath));
      rig.setBoneRotation("rightShoulder", Quaternion.RotationYawPitchRoll(0, 0, -shoulderBreath));

      const armDrop = 36 * DEG + breath * 0.6 * DEG - motion.perk * 7 * DEG - motion.shrug * 12 * DEG;
      const elbowForward = 14 * DEG + breath * 0.8 * DEG;
      const elbowIn = 8 * DEG;
      const rightBusy = Math.max(motion.wave, motion.think, motion.point, motion.salute, motion.cheer, motion.shrug);
      const leftBusy = Math.max(motion.cheer, motion.shrug);
      const rightEase = 1 - rightBusy;
      const leftEase = 1 - leftBusy;
      const setArm = (bone: RigBoneKey, pose: Quaternion): void =>
        rig.setBoneRotation(bone, blendArmPose(this.reachFrame, bone, pose));

      // Her datapad or typing (avatarTravel.ts), with her arms swept back while she flies.
      const { leftArm: wl, leftElbow: wle, rightArm: wr, rightElbow: wre } = workArms;
      setArm(
        "leftArm",
        Quaternion.RotationYawPitchRoll(
          motion.cheer * 14 * DEG + (wl.yawDeg - trip.armsBackDeg) * DEG,
          wl.pitchDeg * DEG,
          -armDrop + motion.cheer * 78 * DEG - motion.shrug * 10 * DEG + wl.rollDeg * DEG,
        ),
      );
      setArm(
        "leftElbow",
        Quaternion.RotationYawPitchRoll(
          elbowForward * leftEase + wle.yawDeg * DEG,
          wle.pitchDeg * DEG,
          -elbowIn * leftEase +
            motion.cheer * (58 - motion.waveSwing * 22) * DEG -
            motion.shrug * 35 * DEG +
            wle.rollDeg * DEG,
        ),
      );

      setArm(
        "rightArm",
        Quaternion.RotationYawPitchRoll(
          (motion.wave * -15 +
            motion.point * -32 +
            motion.think * -24 +
            motion.salute * -28 +
            motion.cheer * -14) *
            DEG +
            (wr.yawDeg + trip.armsBackDeg) * DEG,
          motion.point * -38 * DEG + wr.pitchDeg * DEG,
          armDrop -
            (motion.wave * 86 +
              motion.cheer * 78 +
              motion.salute * 68 +
              motion.think * 42 +
              motion.point * 44) *
              DEG +
            wr.rollDeg * DEG,
        ),
      );
      setArm(
        "rightElbow",
        Quaternion.RotationYawPitchRoll(
          -elbowForward * rightEase + wre.yawDeg * DEG,
          wre.pitchDeg * DEG,
          wre.rollDeg * DEG +
            elbowIn * rightEase +
            (motion.wave * (-70 + motion.waveSwing * 28) +
              motion.cheer * (-58 + motion.waveSwing * 22) +
              motion.salute * -105 +
              motion.think * -92 +
              motion.point * 6 +
              motion.shrug * 35) *
              DEG,
        ),
      );

      // Drive extended lower-body & hand bones for seated titlebar-top perch and whisper edge-peek.
      // While she flies her feet trail: thighs back, knees bent (identity at rest, so unchanged).
      // A negative pitch takes a thigh back and bends a knee, measured on her MMD model and a VRM.
      const thighTrail = Quaternion.RotationYawPitchRoll(0, -trip.legTrailDeg * 0.5 * DEG, 0);
      const kneeTrail = Quaternion.RotationYawPitchRoll(0, -trip.legTrailDeg * DEG, 0);
      rig.setBoneRotation(
        "leftUpperLeg",
        new Quaternion(
          seatedPeek.leftUpperLeg[0],
          seatedPeek.leftUpperLeg[1],
          seatedPeek.leftUpperLeg[2],
          seatedPeek.leftUpperLeg[3],
        ).multiply(thighTrail),
      );
      rig.setBoneRotation(
        "rightUpperLeg",
        new Quaternion(
          seatedPeek.rightUpperLeg[0],
          seatedPeek.rightUpperLeg[1],
          seatedPeek.rightUpperLeg[2],
          seatedPeek.rightUpperLeg[3],
        ).multiply(thighTrail),
      );
      rig.setBoneRotation(
        "leftLowerLeg",
        new Quaternion(
          seatedPeek.leftLowerLeg[0],
          seatedPeek.leftLowerLeg[1],
          seatedPeek.leftLowerLeg[2],
          seatedPeek.leftLowerLeg[3],
        ).multiply(kneeTrail),
      );
      rig.setBoneRotation(
        "rightLowerLeg",
        new Quaternion(
          seatedPeek.rightLowerLeg[0],
          seatedPeek.rightLowerLeg[1],
          seatedPeek.rightLowerLeg[2],
          seatedPeek.rightLowerLeg[3],
        ).multiply(kneeTrail),
      );
      rig.setBoneRotation(
        "leftFoot",
        new Quaternion(
          seatedPeek.leftFoot[0],
          seatedPeek.leftFoot[1],
          seatedPeek.leftFoot[2],
          seatedPeek.leftFoot[3],
        ),
      );
      rig.setBoneRotation(
        "rightFoot",
        new Quaternion(
          seatedPeek.rightFoot[0],
          seatedPeek.rightFoot[1],
          seatedPeek.rightFoot[2],
          seatedPeek.rightFoot[3],
        ),
      );
      rig.setBoneRotation(
        "leftHand",
        new Quaternion(
          seatedPeek.leftHand[0],
          seatedPeek.leftHand[1],
          seatedPeek.leftHand[2],
          seatedPeek.leftHand[3],
        ),
      );
      rig.setBoneRotation(
        "rightHand",
        new Quaternion(
          seatedPeek.rightHand[0],
          seatedPeek.rightHand[1],
          seatedPeek.rightHand[2],
          seatedPeek.rightHand[3],
        ),
      );

      // Layer opt-in DiffSHEG/GestureLSM upper-body co-speech bone rotations when eligible.
      if (this.neuralGestureAdapter && this.neuralGestureAdapter.getEligibility().eligible) {
        const boneMap: ReadonlyArray<[string, RigBoneKey]> = [
          ["leftShoulder", "leftShoulder"],
          ["rightShoulder", "rightShoulder"],
          ["leftUpperArm", "leftArm"],
          ["rightUpperArm", "rightArm"],
          ["leftLowerArm", "leftElbow"],
          ["rightLowerArm", "rightElbow"],
          ["leftHand", "leftHand"],
          ["rightHand", "rightHand"],
        ];
        for (const [vrmBone, rigKey] of boneMap) {
          const q = procPose.boneRotations[vrmBone];
          if (!q) continue;
          const delta = new Quaternion(q[0], q[1], q[2], q[3]);
          if (rig.multiplyBoneRotation) {
            rig.multiplyBoneRotation(rigKey, delta);
          } else {
            rig.setBoneRotation(rigKey, delta);
          }
        }
      }
    }

    this.stepTransientProps(t, musicFrame);
    this.runStageLayers(dt);
    if (!physicsPaused) {
      rig.stepPhysics(dt, windSample.vector);
    }
  }

  /** Registers an optional feature-flagged stage layer onto the render loop. */
  registerLayer(layer: StageLayer): void {
    this.layers.register(layer);
    this.stir();
  }

  /** Unregisters a stage layer by ID. */
  unregisterLayer(id: string): boolean {
    return this.layers.unregister(id);
  }

  private runStageLayers(dtSec: number): void {
    if (this.layers.list().length === 0) return;
    this.layers.update({
      dtSec,
      elapsedSec: this.clock,
      mood: this.mood,
      thinking: this.thinking,
      listening: this.listening,
      asleep: this.asleep,
      voiceLevel: this.voiceLevel,
      mouthOpen: this.mouthOpen,
      hasModel: this.rig !== null,
      setBoneRotation: (bone, quat) => {
        this.rig?.setBoneRotation(
          bone as RigBoneKey,
          new Quaternion(quat[0], quat[1], quat[2], quat[3]),
        );
      },
      setMorphWeight: (name, weight) => {
        this.rig?.setMorphWeight(name, weight);
      },
      applyLighting: (state) => this.applyLightingState(state),
    });
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.cancelScheduledTicks();
    if (this.visibilityListenerCleanup) {
      this.visibilityListenerCleanup();
      this.visibilityListenerCleanup = null;
    }
    if (this.resizeListenerCleanup) {
      this.resizeListenerCleanup();
      this.resizeListenerCleanup = null;
    }
    if (this.dprMediaCleanup) {
      this.dprMediaCleanup();
      this.dprMediaCleanup = null;
    }
    if (this.reactionRevertTimer !== null) {
      window.clearTimeout(this.reactionRevertTimer);
      this.reactionRevertTimer = null;
    }
    this.clearPeripheralCue();
    this.neuralFaceAdapter?.reset();
    this.neuralGestureAdapter?.clearStream();
    this.layers.dispose();
    if (this.yield2DRenderer) {
      void this.yield2DRenderer.dispose();
      this.yield2DRenderer = null;
    }
    this.yield2DCtx = null;
    this.yield2DPortraitImage = null;
    this.yield2DCachedPortraitDataUrl = null;
    this.yield2DSource = "none";
    this.yield2DManifestName = null;
    this.mmdAnimeShader.dispose();
    this.cortanaHologram.dispose();
    this.detachGraphicsBackendListeners();
    this.disposeTransientProps();
    this.hologramEnabled = false;
    this.activeWindowDir = null;
    if (this.hologramWebcamDriverCleanup) {
      this.hologramWebcamDriverCleanup();
      this.hologramWebcamDriverCleanup = null;
    }
    if (this.hologramWebcamDriver) {
      void this.hologramWebcamDriver.dispose();
      this.hologramWebcamDriver = null;
    }
    this.faceTrackerPose = null;
    this.faceTrackerPresent = false;
    this.presenceTracker.setEnabled(false);
    this.stopWebcamPresence();
    this.webcamStatusListeners.clear();
    this.neuralTelemetryListeners.clear();
    this.avatarHiddenFallbackListeners.clear();
    this.resizeObserver?.disconnect();
    this.resizeObserver = null;
    this.disposeRoomScene();
    this.clearModel();
    if (this.mmdRuntime) {
      try {
        this.mmdRuntime.dispose(this.scene);
      } catch {
        // Ignore already-disposed runtime cleanly.
      }
      this.mmdRuntime = null;
      this.mmdRuntimeHasPhysics = false;
    }
    if (this.physicsRuntime) {
      try {
        if (this.physicsRegistered) this.physicsRuntime.unregister();
      } catch {
        // Ignore already-unregistered physics runtime cleanly.
      }
      this.physicsRuntime = null;
      this.bulletPhysics = null;
      this.physicsRegistered = false;
    }
    this.engine.dispose();
  }

  /** Updates the renderer's "Show Me How" coach guide state and subtle avatar cue. */
  showCoachStep(step: CoachOverlayStepState | null): void {
    setCoachGuideState(step);
    if (step) {
      this.play("nod");
      this.stir();
    }
  }
}

function classifyWebcamError(error: unknown): {
  state: WebcamPresenceStatus["state"];
  detail: string;
} {
  const name =
    error && typeof error === "object" && "name" in error && typeof error.name === "string"
      ? error.name
      : "";
  const msg = error instanceof Error ? error.message : String(error ?? "");
  if (name === "NotFoundError" || name === "DevicesNotFoundError") {
    return {
      state: "unavailable",
      detail: "No camera detected. Connect a webcam and toggle again.",
    };
  }
  if (name === "NotAllowedError" || name === "PermissionDeniedError" || name === "SecurityError") {
    return {
      state: "denied",
      detail: "Camera access was denied. Check OS or app camera permissions.",
    };
  }
  if (name === "NotReadableError" || name === "TrackStartError") {
    return {
      state: "error",
      detail: "Camera could not be opened (it may be in use by another app).",
    };
  }
  return {
    state: "error",
    detail: msg ? `Camera error: ${msg.slice(0, 140)}` : "Camera could not be started.",
  };
}

/** Updates `#coach-overlay` and `#coach-announce` safely using DOM `textContent` properties only. */
export function setCoachGuideState(step: CoachOverlayStepState | null): void {
  if (typeof document === "undefined") return;
  const overlay = document.getElementById("coach-overlay");
  const counter = document.getElementById("coach-step-counter");
  const titleEl = document.getElementById("coach-step-title");
  const instructionEl = document.getElementById("coach-step-instruction");
  const announceEl = document.getElementById("coach-announce");

  if (!step) {
    if (overlay) overlay.hidden = true;
    if (titleEl) titleEl.textContent = "";
    if (instructionEl) instructionEl.textContent = "";
    if (announceEl) announceEl.textContent = "Guided coaching stopped.";
    return;
  }

  const stepNum = Math.max(1, step.stepIndex + 1);
  const total = Math.max(stepNum, step.totalSteps);
  if (counter) counter.textContent = `Step ${stepNum} of ${total}`;
  if (titleEl) titleEl.textContent = step.title;
  if (instructionEl) instructionEl.textContent = step.instruction;
  if (overlay) overlay.hidden = false;
  if (announceEl) {
    announceEl.textContent =
      step.ariaAnnouncement ?? `Step ${stepNum} of ${total}: ${step.title}. ${step.instruction}`;
  }
}

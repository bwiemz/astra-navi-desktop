import type { StandardMaterial } from "@babylonjs/core/Materials/standardMaterial";
import type { Matrix, Quaternion, Vector3 } from "@babylonjs/core/Maths/math.vector";
import type { Mesh } from "@babylonjs/core/Meshes/mesh";
import type { MmdModel } from "babylon-mmd/esm/Runtime/mmdModel";
import type { CharacterStateFrame } from "../../../core/characterState.ts";
import type { LayeredSpriteRigManifest } from "../../../shared/avatar2d.ts";
import type { Gesture } from "../../../shared/gestures.ts";
import type { Mood } from "../../../shared/ipc.ts";
import type { VisemeWeights, VowelViseme } from "../../../shared/visemes.ts";
import type {
  CompanionMicroBlendshapes,
  StageCompanionStateEnums,
} from "../avatarAnimator.ts";
import type { ArmSide, FingerPose, ReachBoneFrame } from "../avatarReach.ts";
import type { Canvas2DAvatarRenderer, Canvas2DContextLike } from "../canvas2dStage.ts";
import type { LoadedGlbFallbackRig } from "../glbFallbackLoader.ts";
import type { SharedAttentionGazeTargetKind } from "../oculesicsGaze.ts";
import type { LoadedVrmRig } from "../vrmLoader.ts";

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

export interface SpeechBeatEvent {
  kind: "question" | "exclamation" | "emphasis";
  gesture: Gesture;
  headTiltDeg: number;
  eyebrowRaise: number;
}

export interface StagePeripheralCueSignal {
  thoughtId: string;
  cue: "head_tilt" | "brow_raise" | "terminal_glance" | "hologram_tint";
  targetHint: "none" | "viewer" | "active_window" | "terminal";
  intensity: number;
  atMs: number;
}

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

export type PmxExpressionKind = "blush" | "wink" | "halo";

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

export type RigBoneKey =
  | "hips"
  | "upper"
  | "neck"
  | "head"
  | "eyes"
  | "leftEye"
  | "rightEye"
  | "leftShoulder"
  | "rightShoulder"
  | "leftArm"
  | "rightArm"
  | "leftElbow"
  | "rightElbow"
  | "leftHand"
  | "rightHand"
  | "leftUpperLeg"
  | "rightUpperLeg"
  | "leftLowerLeg"
  | "rightLowerLeg"
  | "leftFoot"
  | "rightFoot";

export interface Rig {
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

export type ReachAccess = Required<
  Pick<
    Rig,
    "getBoneWorld" | "getBoneRestDir" | "getBoneRestPosition" | "getModelToWorld" | "setFingerPose"
  >
>;

/** Where something wants her eyes (x right, y up, -1..1) and how strongly, 0..1. */
export interface GazeLayer {
  x: number;
  y: number;
  w: number;
}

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

export interface StageYield2DStatus {
  yielded: boolean;
  source: "none" | "manifest" | "portrait-snapshot" | "procedural";
  manifestName: string | null;
  loadedAssets: number;
}

export interface StageBounds {
  centerX: number;
  centerY: number;
  height: number;
  /** Left to right as the file poses her; absent where nothing was measured. */
  width?: number;
}

export interface StageAudioCueSmoothed {
  eyebrowRaise: number;
  headTiltDeg: number;
  nodDrive: number;
  laugh: number;
}

export interface StageParalinguisticState {
  leanForward: number;
  headTiltDeg: number;
  energyScale: number;
}

export interface StageWebcamParallax {
  offsetX: number;
  offsetY: number;
  yawDeg: number;
}

export interface StageActiveVmd {
  name: string;
  handle: ReturnType<MmdModel["createRuntimeAnimation"]>;
  loop: boolean;
  frameTime30: number;
  maxFrameTime30: number;
}

export interface StageTransientPropMesh {
  mesh: Mesh;
  material: StandardMaterial;
  triangles: number;
}

export type StageLoopbackBridgeFn = (
  kind: "audio2face" | "gesturelsm",
  bodyJson: string,
) => Promise<{ ok: boolean; status: number; bodyJson: string }>;

export interface StageYield2DOptions {
  manifest?: LayeredSpriteRigManifest;
  baseUrl?: string;
  ctx?: Canvas2DContextLike | null;
  loadAsset?: (assetPath: string) => Promise<unknown>;
  portraitSnapshot?: string | null;
}

export interface StageBaseLighting {
  skyIntensity: number;
  sunIntensity: number;
}

export interface StageMeshBoundSource {
  getVerticesData(kind: string): unknown;
  computeWorldMatrix?(force?: boolean): unknown;
  getBoundingInfo?(): {
    boundingBox: {
      minimumWorld: { x: number; y: number };
      maximumWorld: { x: number; y: number };
    };
  };
}

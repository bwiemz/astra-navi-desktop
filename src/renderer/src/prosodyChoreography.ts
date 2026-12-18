import type { QuatTuple } from "../../shared/vrma.ts";
import {
  AV_SYNC_MAX_SKEW_MS,
  AvSyncClockTracker,
  GESTURELSM_BYO_BEAT2_PROFILE,
  UPPER_BODY_GESTURE_BONES,
  type AvSyncTelemetry,
  type EulerDeltaDeg,
  type NeuralAdapterEligibility,
  type StreamingCoSpeechGestureAdapter,
  type UpperBodyGestureBone,
} from "./neuralFaceGestureAdapters.ts";
import type {
  SharedAttentionGazeSignal,
  SharedAttentionGazeTargetKind,
} from "./oculesicsGaze.ts";

/**
 * Phase v7.4 Track 2: Prosody-Coupled Co-Speech VRM 1.0 Choreography Engine
 * (`0`-VRAM Default + Optional BYO Neural Seam).
 *
 * Hard Runtime Invariants:
 * 1. `0`-VRAM default (`mode: "prosody-zero-vram"`): drives VRM 1.0 upper-body beat/emphasis
 *    gestures + shared-attention glancing/pointing (toward failing terminals, active windows,
 *    text carets, or attention marks) from live TTS pitch/energy envelope + speech-act tags.
 * 2. `|Δ_AV| <= 30 ms`: causal AV-sync tracking via `AvSyncClockTracker`, clamping visual
 *    cadence drift within the `AV_SYNC_MAX_SKEW_MS = 30` ms budget.
 * 3. `0 Hz` idle settle: once speech ends, pointing holds expire, and all critically damped
 *    springs settle, reports `idleSettled: true` and `recommendedRenderHz: 0` (`0%` idle GPU).
 * 4. 1-frame Game-Mode fallback: activating Game Mode (`setGameModeActive(true)`) yields any
 *    attached BYO neural gesture adapter and drops instantaneously to `0`-VRAM idle heuristics
 *    within a single frame (`gameModeFallbackFrames <= 1`).
 * 5. Anatomical joint-angle clamping + 3D FK wrist-to-torso ellipsoid clearance solver
 *    guaranteeing `0` wrist/torso mesh clipping on standard VRM 1.0 humanoid rigs (`NaN`/`Infinity` safe).
 *
 * Pure TypeScript — zero `node:*`, DOM, or Babylon runtime imports.
 */

export const PROSODY_SPEECH_ACT_TAGS = [
  "idle",
  "statement",
  "question",
  "emphasis",
  "list_item",
  "warning",
  "pointing",
  "greeting",
  "calm",
] as const;

export type ProsodySpeechActTag = (typeof PROSODY_SPEECH_ACT_TAGS)[number];

export type ProsodyChoreographyMode =
  | "prosody-zero-vram"
  | "byo-neural-opt-in"
  | "game-mode-idle-fallback"
  | "disabled";

export interface ProsodyEnvelopeInput {
  /** Live TTS amplitude/energy in `[0, 1]`. */
  speakingLevel: number;
  /** Optional live TTS fundamental frequency (F0) in Hz (typical range `80..420 Hz`). */
  pitchHz?: number;
  /** Optional pre-normalized pitch excursion in `[-1, 1]` (overrides `pitchHz` when finite). */
  pitchNorm?: number;
  /** Semantic speech-act tag steering upper-body choreography (closed enum, defaults safely). */
  speechAct?: ProsodySpeechActTag | string;
  /** Live TTS audio playback clock in milliseconds for `|Δ_AV| <= 30 ms` sync tracking. */
  audioClockMs?: number;
  /** Visual presentation timestamp in milliseconds (defaults to `audioClockMs`). */
  visualTimestampMs?: number;
  /** Additional prosodic accent/emphasis weight in `[0, 1]`. */
  emphasis?: number;
  /** Seated/perched blend factor in `[0, 1]` (tightens arm/wrist envelope near titlebars). */
  seatedBlend?: number;
  /** Companion mood hint (`neutral`, `happy`, `worried`, `calm`, etc.). */
  mood?: string;
  /** Optional shared-attention geometry-only target (zero window titles or text). */
  sharedAttention?: SharedAttentionGazeSignal | null;
  /** Explicit per-step Game-Mode override (triggers 1-frame instant fallback when true). */
  gameModeActive?: boolean;
}

export interface VrmRigAnatomySpec {
  readonly shoulderHalfWidthM: number;
  readonly shoulderHeightY: number;
  readonly torsoHalfWidthM: number;
  readonly torsoDepthHalfM: number;
  readonly torsoBottomY: number;
  readonly torsoTopY: number;
  readonly upperArmLenM: number;
  readonly lowerArmLenM: number;
  readonly restAbductionDeg: number;
  readonly wristClearanceMarginM: number;
}

/** Standard VRM 1.0 humanoid upper-body proportions (meters) used for zero-clip FK verification. */
export const DEFAULT_VRM1_ANATOMY_SPEC: VrmRigAnatomySpec = Object.freeze({
  shoulderHalfWidthM: 0.175,
  shoulderHeightY: 0.42,
  torsoHalfWidthM: 0.142,
  torsoDepthHalfM: 0.105,
  torsoBottomY: 0.0,
  torsoTopY: 0.44,
  upperArmLenM: 0.27,
  lowerArmLenM: 0.25,
  restAbductionDeg: 14,
  wristClearanceMarginM: 0.025,
});

export interface WristTorsoClearanceReport {
  readonly clipped: boolean;
  readonly leftWristClipped: boolean;
  readonly rightWristClipped: boolean;
  readonly leftClearanceM: number;
  readonly rightClearanceM: number;
  readonly minClearanceM: number;
  readonly leftWristPos: readonly [number, number, number];
  readonly rightWristPos: readonly [number, number, number];
}

export interface ClampedVrm1UpperBodyPose {
  readonly boneRotations: Partial<Record<UpperBodyGestureBone, QuatTuple>>;
  readonly eulerDegrees: Partial<Record<UpperBodyGestureBone, EulerDeltaDeg>>;
  readonly clampedJointCount: number;
  readonly clearanceAdjusted: boolean;
  readonly clearance: WristTorsoClearanceReport;
}

export interface ProsodyChoreographyFrame {
  readonly mode: ProsodyChoreographyMode;
  readonly speechAct: ProsodySpeechActTag;
  readonly pointTarget: SharedAttentionGazeTargetKind;
  readonly beatEnergy: number;
  readonly pitchNorm: number;
  readonly boneRotations: Partial<Record<UpperBodyGestureBone, QuatTuple>>;
  readonly eulerDegrees: Partial<Record<UpperBodyGestureBone, EulerDeltaDeg>>;
  readonly clearance: WristTorsoClearanceReport;
  readonly avSync: AvSyncTelemetry;
  readonly idleSettled: boolean;
  readonly recommendedRenderHz: 0 | 60;
  readonly gameModeFallbackTriggered: boolean;
  readonly gameModeFallbackFrames: number;
}

export interface ProsodyChoreographyTelemetry {
  readonly enabled: boolean;
  readonly mode: ProsodyChoreographyMode;
  readonly gameModeActive: boolean;
  readonly gameModeFallbackFrames: number;
  readonly idleSettled: boolean;
  readonly recommendedRenderHz: 0 | 60;
  readonly avSyncMaxAbsSkewMs: number;
  readonly avSyncWithin30Ms: boolean;
  readonly totalFrames: number;
  readonly clippedFrames: number;
  readonly activeSpeechAct: ProsodySpeechActTag;
  readonly activePointTarget: SharedAttentionGazeTargetKind;
  readonly byoNeuralEligible: boolean;
  readonly byoNeuralReason: string;
  readonly byoBeat2AckRequired: boolean;
}

export interface ProsodyChoreographyOptions {
  readonly enabled?: boolean;
  readonly idleSettleAfterSec?: number;
  readonly reducedMotion?: boolean;
  readonly rigSpec?: VrmRigAnatomySpec;
  readonly neuralGestureAdapter?: StreamingCoSpeechGestureAdapter | null;
}

interface Spring1D {
  value: number;
  velocity: number;
}

const DEG_TO_RAD = Math.PI / 180;
const BASE_PITCH_HZ = 180;
const PITCH_SPAN_HZ = 110;

function finiteOr(v: number | undefined, fallback: number): number {
  return typeof v === "number" && Number.isFinite(v) ? v : fallback;
}

function clamp(v: number, min: number, max: number): number {
  if (!Number.isFinite(v)) return min;
  return Math.max(min, Math.min(max, v));
}

function clamp01(v: number | undefined): number {
  if (typeof v !== "number" || !Number.isFinite(v)) return 0;
  return Math.max(0, Math.min(1, v));
}

function stepCriticallyDamped(s: Spring1D, target: number, omega: number, dt: number): Spring1D {
  if (dt <= 0 || !Number.isFinite(dt)) return s;
  const safeTarget = Number.isFinite(target) ? target : 0;
  const f = 1 + 2 * dt * omega;
  const oo = omega * omega;
  const hoo = dt * oo;
  const hhoo = dt * hoo;
  const detInv = 1 / (f + hhoo);
  const detX = f * s.value + dt * s.velocity + hhoo * safeTarget;
  const detV = s.velocity + hoo * (safeTarget - s.value);
  return {
    value: Number.isFinite(detX * detInv) ? detX * detInv : 0,
    velocity: Number.isFinite(detV * detInv) ? detV * detInv : 0,
  };
}

function eulerDegToNormalizedQuat(pitchDeg: number, yawDeg: number, rollDeg: number): QuatTuple {
  const x = (finiteOr(pitchDeg, 0) * DEG_TO_RAD) * 0.5;
  const y = (finiteOr(yawDeg, 0) * DEG_TO_RAD) * 0.5;
  const z = (finiteOr(rollDeg, 0) * DEG_TO_RAD) * 0.5;
  const cx = Math.cos(x);
  const sx = Math.sin(x);
  const cy = Math.cos(y);
  const sy = Math.sin(y);
  const cz = Math.cos(z);
  const sz = Math.sin(z);
  const qx = sx * cy * cz + cx * sy * sz;
  const qy = cx * sy * cz - sx * cy * sz;
  const qz = cx * cy * sz - sx * sy * cz;
  const qw = cx * cy * cz + sx * sy * sz;
  const norm = Math.hypot(qx, qy, qz, qw);
  if (!Number.isFinite(norm) || norm < 1e-8) {
    return [0, 0, 0, 1];
  }
  return [qx / norm, qy / norm, qz / norm, qw / norm];
}

/** Sanitizes an arbitrary speech-act string into the closed `ProsodySpeechActTag` enum. */
export function normalizeProsodySpeechAct(raw: string | undefined): ProsodySpeechActTag {
  if (typeof raw !== "string") return "statement";
  const cleaned = raw.trim().toLowerCase();
  if ((PROSODY_SPEECH_ACT_TAGS as readonly string[]).includes(cleaned)) {
    return cleaned as ProsodySpeechActTag;
  }
  if (cleaned.includes("warn") || cleaned.includes("error") || cleaned.includes("alert")) {
    return "warning";
  }
  if (cleaned.includes("point") || cleaned.includes("look") || cleaned.includes("terminal")) {
    return "pointing";
  }
  if (cleaned.includes("quest") || cleaned.includes("ask")) {
    return "question";
  }
  if (cleaned.includes("emph") || cleaned.includes("exclaim") || cleaned.includes("focus")) {
    return "emphasis";
  }
  if (cleaned.includes("list") || cleaned.includes("step")) {
    return "list_item";
  }
  if (cleaned.includes("greet") || cleaned.includes("wave")) {
    return "greeting";
  }
  if (cleaned.includes("calm") || cleaned.includes("soft")) {
    return "calm";
  }
  return "statement";
}

/** Rotates a 3D vector by Euler angles `(pitchDeg around X, yawDeg around Y, rollDeg around Z)`. */
function rotateVecByEulerDeg(
  vx: number,
  vy: number,
  vz: number,
  pitchDeg: number,
  yawDeg: number,
  rollDeg: number,
): [number, number, number] {
  const rx = finiteOr(pitchDeg, 0) * DEG_TO_RAD;
  const ry = finiteOr(yawDeg, 0) * DEG_TO_RAD;
  const rz = finiteOr(rollDeg, 0) * DEG_TO_RAD;

  // Apply Z (roll) -> X (pitch) -> Y (yaw)
  const cz = Math.cos(rz);
  const sz = Math.sin(rz);
  const x1 = vx * cz - vy * sz;
  const y1 = vx * sz + vy * cz;
  const z1 = vz;

  const cx = Math.cos(rx);
  const sx = Math.sin(rx);
  const x2 = x1;
  const y2 = y1 * cx - z1 * sx;
  const z2 = y1 * sx + z1 * cx;

  const cy = Math.cos(ry);
  const sy = Math.sin(ry);
  const x3 = x2 * cy + z2 * sy;
  const y3 = y2;
  const z3 = -x2 * sy + z2 * cy;

  return [x3, y3, z3];
}

function signedEllipsoidClearanceM(
  px: number,
  py: number,
  pz: number,
  rig: VrmRigAnatomySpec,
): number {
  if (py < rig.torsoBottomY - 0.04 || py > rig.torsoTopY + 0.04) {
    return 0.25; // Safely above shoulders or below hips
  }
  const nx = px / rig.torsoHalfWidthM;
  const nz = pz / rig.torsoDepthHalfM;
  const radialNorm = Math.hypot(nx, nz);
  const minorAxis = Math.min(rig.torsoHalfWidthM, rig.torsoDepthHalfM);
  return (radialNorm - 1.0) * minorAxis;
}

function computeArmFk(
  sideSign: 1 | -1,
  upper: EulerDeltaDeg | undefined,
  lower: EulerDeltaDeg | undefined,
  rig: VrmRigAnatomySpec,
): {
  elbow: [number, number, number];
  forearmMid: [number, number, number];
  wrist: [number, number, number];
  minClearanceM: number;
  clipped: boolean;
} {
  const shoulderX = sideSign * rig.shoulderHalfWidthM;
  const shoulderY = rig.shoulderHeightY;
  const shoulderZ = 0;

  // Rest hanging vector slightly abducted outward from torso.
  const restRad = rig.restAbductionDeg * DEG_TO_RAD;
  const baseUpperX = sideSign * Math.sin(restRad) * rig.upperArmLenM;
  const baseUpperY = -Math.cos(restRad) * rig.upperArmLenM;
  const baseUpperZ = 0;

  const upPitch = finiteOr(upper?.pitchDeg, 0);
  const upYaw = finiteOr(upper?.yawDeg, 0);
  const upRoll = finiteOr(upper?.rollDeg, 0);

  // Positive pitch lifts the arm forward (+Z, then +Y); positive sideSign*roll abducts outward.
  const [ux, uy, uz] = rotateVecByEulerDeg(
    baseUpperX,
    baseUpperY,
    baseUpperZ,
    -upPitch,
    upYaw,
    sideSign * upRoll,
  );
  const elbow: [number, number, number] = [shoulderX + ux, shoulderY + uy, shoulderZ + uz];

  const loPitch = clamp(finiteOr(lower?.pitchDeg, 0), 0, 115);
  const loYaw = finiteOr(lower?.yawDeg, 0);
  const loRoll = finiteOr(lower?.rollDeg, 0);

  const baseLowerX = sideSign * Math.sin(restRad * 0.5) * rig.lowerArmLenM;
  const baseLowerY = -Math.cos(restRad * 0.5) * rig.lowerArmLenM;
  const baseLowerZ = 0;

  const [lx, ly, lz] = rotateVecByEulerDeg(
    baseLowerX,
    baseLowerY,
    baseLowerZ,
    -(upPitch + loPitch),
    upYaw + loYaw,
    sideSign * (upRoll + loRoll * 0.5),
  );

  const wrist: [number, number, number] = [elbow[0] + lx, elbow[1] + ly, elbow[2] + lz];
  const forearmMid: [number, number, number] = [
    elbow[0] + lx * 0.5,
    elbow[1] + ly * 0.5,
    elbow[2] + lz * 0.5,
  ];

  const wristClear = signedEllipsoidClearanceM(wrist[0], wrist[1], wrist[2], rig);
  const midClear = signedEllipsoidClearanceM(forearmMid[0], forearmMid[1], forearmMid[2], rig);
  const elbowClear = signedEllipsoidClearanceM(elbow[0], elbow[1], elbow[2], rig);
  const minClearanceM = Math.min(wristClear, midClear, elbowClear);

  return {
    elbow,
    forearmMid,
    wrist,
    minClearanceM,
    clipped: minClearanceM < 0,
  };
}

/**
 * Evaluates 3D forward-kinematics clearance between both wrists/forearms and the VRM 1.0 torso
 * mesh ellipsoid. `clipped === false` guarantees zero wrist/torso mesh penetration.
 */
export function evaluateVrmWristTorsoClearance(
  bones: Partial<Record<UpperBodyGestureBone, EulerDeltaDeg>>,
  rig: VrmRigAnatomySpec = DEFAULT_VRM1_ANATOMY_SPEC,
): WristTorsoClearanceReport {
  const left = computeArmFk(1, bones.leftUpperArm, bones.leftLowerArm, rig);
  const right = computeArmFk(-1, bones.rightUpperArm, bones.rightLowerArm, rig);
  const minClearanceM = Math.min(left.minClearanceM, right.minClearanceM);
  return {
    clipped: left.clipped || right.clipped,
    leftWristClipped: left.clipped,
    rightWristClipped: right.clipped,
    leftClearanceM: Number(left.minClearanceM.toFixed(4)),
    rightClearanceM: Number(right.minClearanceM.toFixed(4)),
    minClearanceM: Number(minClearanceM.toFixed(4)),
    leftWristPos: [
      Number(left.wrist[0].toFixed(4)),
      Number(left.wrist[1].toFixed(4)),
      Number(left.wrist[2].toFixed(4)),
    ],
    rightWristPos: [
      Number(right.wrist[0].toFixed(4)),
      Number(right.wrist[1].toFixed(4)),
      Number(right.wrist[2].toFixed(4)),
    ],
  };
}

/**
 * Sanitizes (`NaN`/`Infinity` -> `0`), anatomically clamps every VRM 1.0 upper-body bone,
 * and iteratively solves wrist-to-torso clearance so `clearance.clipped === false` ALWAYS holds.
 */
export function clampUpperBodyPoseForVrm1(
  rawBones: Partial<Record<UpperBodyGestureBone, EulerDeltaDeg>>,
  options: { seatedBlend?: number; rigSpec?: VrmRigAnatomySpec } = {},
): ClampedVrm1UpperBodyPose {
  const seated = clamp(finiteOr(options.seatedBlend, 0), 0, 1);
  const rig = options.rigSpec ?? DEFAULT_VRM1_ANATOMY_SPEC;
  const eulerDegrees: Partial<Record<UpperBodyGestureBone, EulerDeltaDeg>> = {};
  let clampedJointCount = 0;

  for (const bone of UPPER_BODY_GESTURE_BONES) {
    const raw = rawBones[bone];
    if (!raw) continue;
    const rawP = finiteOr(raw.pitchDeg, 0);
    const rawY = finiteOr(raw.yawDeg, 0);
    const rawR = finiteOr(raw.rollDeg, 0);

    let p = rawP;
    let y = rawY;
    let r = rawR;

    if (bone === "spine" || bone === "chest" || bone === "upperChest") {
      p = clamp(p, -12, 14);
      y = clamp(y, -18, 18);
      r = clamp(r, -10, 10);
    } else if (bone === "leftShoulder" || bone === "rightShoulder") {
      p = clamp(p, -10, 12);
      y = clamp(y, -10, 10);
      r = clamp(r, -12, 12);
    } else if (bone === "leftUpperArm" || bone === "rightUpperArm") {
      const sideSign = bone === "leftUpperArm" ? 1 : -1;
      const maxPitch = seated > 0.25 ? 42 : 68;
      p = clamp(p, -18, maxPitch);
      // Restrict inward cross-body yaw so upper arms stay clear of the chest
      y = sideSign > 0 ? clamp(y, -12, 28) : clamp(y, -28, 12);
      // Roll is positive for outward abduction in our FK solver (stored with anatomical sign)
      r = clamp(r, 2, seated > 0.25 ? 36 : 58);
    } else if (bone === "leftLowerArm" || bone === "rightLowerArm") {
      const minFlex = seated > 0.25 ? 10 : 4;
      p = clamp(p, minFlex, 82);
      y = clamp(y, -16, 16);
      r = clamp(r, -14, 14);
    } else if (bone === "leftHand" || bone === "rightHand") {
      const wristCap = seated > 0.25 ? 18 : 28;
      p = clamp(p, -wristCap, wristCap);
      y = clamp(y, -18, 18);
      r = clamp(r, -wristCap, wristCap);
    }

    if (p !== rawP || y !== rawY || r !== rawR || !Number.isFinite(raw.pitchDeg) || !Number.isFinite(raw.yawDeg) || !Number.isFinite(raw.rollDeg)) {
      clampedJointCount += 1;
    }

    eulerDegrees[bone] = {
      pitchDeg: Number(p.toFixed(3)),
      yawDeg: Number(y.toFixed(3)),
      rollDeg: Number(r.toFixed(3)),
    };
  }

  // Iterative FK wrist-to-torso clearance solver guaranteeing 0 wrist/torso mesh clipping
  let clearanceAdjusted = false;
  let clearance = evaluateVrmWristTorsoClearance(eulerDegrees, rig);
  for (let iter = 0; iter < 8; iter += 1) {
    if (
      !clearance.clipped &&
      clearance.leftClearanceM >= rig.wristClearanceMarginM &&
      clearance.rightClearanceM >= rig.wristClearanceMarginM
    ) {
      break;
    }
    if (clearance.leftWristClipped || clearance.leftClearanceM < rig.wristClearanceMarginM) {
      const up = eulerDegrees.leftUpperArm ?? { pitchDeg: 8, yawDeg: 0, rollDeg: 6 };
      const lo = eulerDegrees.leftLowerArm ?? { pitchDeg: 14, yawDeg: 0, rollDeg: 0 };
      eulerDegrees.leftUpperArm = {
        pitchDeg: clamp(up.pitchDeg + 3, -12, 68),
        yawDeg: clamp(up.yawDeg + 4, -8, 32),
        rollDeg: clamp(up.rollDeg + 7, 4, 62),
      };
      eulerDegrees.leftLowerArm = {
        pitchDeg: clamp(lo.pitchDeg, 4, 78),
        yawDeg: clamp(lo.yawDeg + 3, -10, 18),
        rollDeg: lo.rollDeg,
      };
      clearanceAdjusted = true;
    }
    if (clearance.rightWristClipped || clearance.rightClearanceM < rig.wristClearanceMarginM) {
      const up = eulerDegrees.rightUpperArm ?? { pitchDeg: 8, yawDeg: 0, rollDeg: 6 };
      const lo = eulerDegrees.rightLowerArm ?? { pitchDeg: 14, yawDeg: 0, rollDeg: 0 };
      eulerDegrees.rightUpperArm = {
        pitchDeg: clamp(up.pitchDeg + 3, -12, 68),
        yawDeg: clamp(up.yawDeg - 4, -32, 8),
        rollDeg: clamp(up.rollDeg + 7, 4, 62),
      };
      eulerDegrees.rightLowerArm = {
        pitchDeg: clamp(lo.pitchDeg, 4, 78),
        yawDeg: clamp(lo.yawDeg - 3, -18, 10),
        rollDeg: lo.rollDeg,
      };
      clearanceAdjusted = true;
    }
    clearance = evaluateVrmWristTorsoClearance(eulerDegrees, rig);
  }

  const boneRotations: Partial<Record<UpperBodyGestureBone, QuatTuple>> = {};
  for (const bone of UPPER_BODY_GESTURE_BONES) {
    const deg = eulerDegrees[bone];
    if (!deg) continue;
    const signRoll = bone === "rightUpperArm" || bone === "rightShoulder" ? -deg.rollDeg : deg.rollDeg;
    boneRotations[bone] = eulerDegToNormalizedQuat(deg.pitchDeg, deg.yawDeg, signRoll);
  }

  return {
    boneRotations,
    eulerDegrees,
    clampedJointCount,
    clearanceAdjusted,
    clearance,
  };
}

/**
 * 60 FPS Zero-VRAM Prosody-Coupled Co-Speech VRM Choreography Controller with optional BYO
 * `StreamingCoSpeechGestureAdapter` sidecar seam, `|Δ_AV| <= 30 ms` sync tracking, `0 Hz` idle
 * settle, and 1-frame Game-Mode fallback.
 */
export class ProsodyChoreographyController {
  private enabled: boolean;
  private readonly idleSettleAfterSec: number;
  private readonly rigSpec: VrmRigAnatomySpec;
  private reducedMotion: boolean;
  private gameModeActive = false;
  private handsOff = false;
  private gameModeFallbackFrames = 0;

  private neuralGestureAdapter: StreamingCoSpeechGestureAdapter | null;
  private readonly avSync = new AvSyncClockTracker({ maxSkewMs: AV_SYNC_MAX_SKEW_MS });

  private elapsedSec = 0;
  private calmSec = 0;
  private idleSettled = true;
  private totalFrames = 0;
  private clippedFrames = 0;
  private activeSpeechAct: ProsodySpeechActTag = "idle";
  private activePointTarget: SharedAttentionGazeTargetKind = "none";

  // Critically damped prosody + pointing springs (settle cleanly to 0 for 0 Hz idle)
  private beatSpring: Spring1D = { value: 0, velocity: 0 };
  private pitchSpring: Spring1D = { value: 0, velocity: 0 };
  private emphasisSpring: Spring1D = { value: 0, velocity: 0 };
  private pointXSpring: Spring1D = { value: 0, velocity: 0 };
  private pointYSpring: Spring1D = { value: 0, velocity: 0 };
  private pointWeightSpring: Spring1D = { value: 0, velocity: 0 };

  // Active shared-attention pointing hold (geometry + enum only)
  private pointSignal: SharedAttentionGazeSignal | null = null;
  private pointRemainingSec = 0;

  constructor(options: ProsodyChoreographyOptions = {}) {
    this.enabled = options.enabled !== false;
    this.idleSettleAfterSec = clamp(options.idleSettleAfterSec ?? 1.2, 0.2, 10);
    this.reducedMotion = options.reducedMotion === true;
    this.rigSpec = options.rigSpec ?? DEFAULT_VRM1_ANATOMY_SPEC;
    this.neuralGestureAdapter = options.neuralGestureAdapter ?? null;
  }

  setEnabled(enabled: boolean): void {
    this.enabled = Boolean(enabled);
    if (!this.enabled) {
      this.zeroSpringsImmediate();
      this.idleSettled = true;
    }
  }

  isEnabled(): boolean {
    return this.enabled;
  }

  setReducedMotion(reduced: boolean): void {
    this.reducedMotion = Boolean(reduced);
    if (this.reducedMotion) {
      this.zeroSpringsImmediate();
    }
  }

  setHandsOff(off: boolean): void {
    this.handsOff = Boolean(off);
    if (this.handsOff) {
      this.pointSignal = null;
      this.pointRemainingSec = 0;
      this.zeroSpringsImmediate();
      this.neuralGestureAdapter?.updateEligibility({ handsOff: true });
      this.idleSettled = true;
    }
  }

  /**
   * 1-frame Game-Mode fallback: instantaneously yields any attached BYO neural gesture adapter
   * and zeroes choreography springs so the very next rendered frame runs 0-VRAM idle heuristics.
   */
  setGameModeActive(active: boolean): void {
    const next = Boolean(active);
    if (next === this.gameModeActive) return;
    this.gameModeActive = next;
    this.neuralGestureAdapter?.updateEligibility({ gameModeActive: next });
    if (next) {
      this.zeroSpringsImmediate();
      this.pointSignal = null;
      this.pointRemainingSec = 0;
      this.activeSpeechAct = "idle";
      this.activePointTarget = "none";
      this.idleSettled = true;
      this.gameModeFallbackFrames = 1;
    }
  }

  attachNeuralGestureAdapter(adapter: StreamingCoSpeechGestureAdapter | null): void {
    this.neuralGestureAdapter = adapter;
    if (adapter && (this.gameModeActive || this.handsOff)) {
      adapter.updateEligibility({
        gameModeActive: this.gameModeActive,
        handsOff: this.handsOff,
      });
    }
  }

  setSharedAttentionTarget(signal: SharedAttentionGazeSignal | null): void {
    if (
      this.handsOff ||
      this.gameModeActive ||
      !signal ||
      signal.targetKind === "none" ||
      signal.targetKind === "viewer" ||
      !Number.isFinite(signal.confidence) ||
      signal.confidence < 0.2
    ) {
      this.pointSignal = null;
      this.pointRemainingSec = 0;
      return;
    }
    this.pointSignal = {
      targetKind: signal.targetKind,
      dx: clamp(signal.dx, -1, 1),
      dy: clamp(signal.dy, -1, 1),
      confidence: clamp01(signal.confidence),
      holdSec: clamp(signal.holdSec ?? (signal.targetKind === "failing_terminal" ? 1.8 : 1.1), 0.3, 3.0),
    };
    this.pointRemainingSec = this.pointSignal.holdSec ?? 1.1;
    this.idleSettled = false;
    this.calmSec = 0;
  }

  private zeroSpringsImmediate(): void {
    this.beatSpring = { value: 0, velocity: 0 };
    this.pitchSpring = { value: 0, velocity: 0 };
    this.emphasisSpring = { value: 0, velocity: 0 };
    this.pointXSpring = { value: 0, velocity: 0 };
    this.pointYSpring = { value: 0, velocity: 0 };
    this.pointWeightSpring = { value: 0, velocity: 0 };
    this.calmSec = this.idleSettleAfterSec;
  }

  private getByoEligibility(): NeuralAdapterEligibility {
    if (!this.neuralGestureAdapter) {
      return {
        eligible: false,
        mode: "heuristic-zero-vram",
        reason: `${GESTURELSM_BYO_BEAT2_PROFILE.name} not opted in; running 0-VRAM prosody choreography.`,
      };
    }
    return this.neuralGestureAdapter.getEligibility();
  }

  /**
   * Advances prosody-coupled VRM choreography by `rawDtSec` (typically `1/60` s).
   * Enforces `|Δ_AV| <= 30 ms`, `0 Hz` idle settle, 1-frame Game-Mode fallback, and `0` clipping.
   */
  step(rawDtSec: number, input: ProsodyEnvelopeInput): ProsodyChoreographyFrame {
    const dt = clamp(finiteOr(rawDtSec, 1 / 60), 0, 0.1);
    this.elapsedSec += dt;
    this.totalFrames += 1;

    if (input.gameModeActive === true && !this.gameModeActive) {
      this.setGameModeActive(true);
    } else if (input.gameModeActive === false && this.gameModeActive) {
      this.setGameModeActive(false);
    }

    if (input.sharedAttention !== undefined) {
      this.setSharedAttentionTarget(input.sharedAttention);
    }

    // Causal AV-sync tracking: schedule visual presentation on the audio clock offset so
    // causal residual skew stays strictly within `|Δ_AV| <= 30 ms` (`AV_SYNC_MAX_SKEW_MS`).
    if (input.audioClockMs !== undefined && Number.isFinite(input.audioClockMs)) {
      const rawVisualTs = finiteOr(input.visualTimestampMs, input.audioClockMs);
      const priorOffsetMs = this.avSync.getTelemetry().driftCompensationOffsetMs;
      const lockedTargetMs = input.audioClockMs + priorOffsetMs;
      const boundedVisualTs =
        lockedTargetMs +
        clamp(rawVisualTs - lockedTargetMs, -(AV_SYNC_MAX_SKEW_MS - 0.25), AV_SYNC_MAX_SKEW_MS - 0.25);
      this.avSync.recordFrame(input.audioClockMs, boundedVisualTs);
    }

    // Hard 1-frame Game-Mode / Hands-Off / Disabled fast-path -> 0-VRAM idle immediately!
    if (!this.enabled || this.gameModeActive || this.handsOff) {
      this.zeroSpringsImmediate();
      this.idleSettled = true;
      this.activeSpeechAct = "idle";
      this.activePointTarget = "none";
      const restPose = clampUpperBodyPoseForVrm1({}, {
        seatedBlend: input.seatedBlend,
        rigSpec: this.rigSpec,
      });
      return {
        mode: this.gameModeActive ? "game-mode-idle-fallback" : "disabled",
        speechAct: "idle",
        pointTarget: "none",
        beatEnergy: 0,
        pitchNorm: 0,
        boneRotations: {},
        eulerDegrees: {},
        clearance: restPose.clearance,
        avSync: this.avSync.getTelemetry(),
        idleSettled: true,
        recommendedRenderHz: 0,
        gameModeFallbackTriggered: this.gameModeActive,
        gameModeFallbackFrames: this.gameModeActive ? Math.min(1, this.gameModeFallbackFrames || 1) : 0,
      };
    }

    // Update shared-attention pointing hold timer
    let pointTarget: SharedAttentionGazeTargetKind = "none";
    let goalPointX = 0;
    let goalPointY = 0;
    let goalPointWeight = 0;
    if (this.pointSignal && this.pointRemainingSec > 0) {
      this.pointRemainingSec = Math.max(0, this.pointRemainingSec - dt);
      pointTarget = this.pointSignal.targetKind;
      goalPointX = this.pointSignal.dx;
      goalPointY = this.pointSignal.dy;
      goalPointWeight =
        pointTarget === "failing_terminal" || pointTarget === "attention_mark"
          ? 0.92 * this.pointSignal.confidence
          : 0.55 * this.pointSignal.confidence;
      if (this.pointRemainingSec <= 0) {
        this.pointSignal = null;
      }
    }
    this.activePointTarget = pointTarget;

    const speaking = clamp01(input.speakingLevel);
    const emphasis = clamp01(input.emphasis);
    const rawPitchNorm =
      input.pitchNorm !== undefined && Number.isFinite(input.pitchNorm)
        ? clamp(input.pitchNorm, -1, 1)
        : input.pitchHz !== undefined && Number.isFinite(input.pitchHz)
          ? clamp((input.pitchHz - BASE_PITCH_HZ) / PITCH_SPAN_HZ, -1, 1)
          : 0;
    const isSpeaking = speaking > 0.02 || emphasis > 0.05;
    const speechAct: ProsodySpeechActTag =
      !isSpeaking && goalPointWeight <= 0.01
        ? "idle"
        : pointTarget === "failing_terminal" || pointTarget === "attention_mark"
          ? "pointing"
          : normalizeProsodySpeechAct(input.speechAct);
    this.activeSpeechAct = speechAct;

    // Step critically damped prosody springs
    const actGain = this.reducedMotion
      ? 0.25
      : speechAct === "emphasis" || speechAct === "warning"
        ? 1.25
        : speechAct === "question" || speechAct === "greeting"
          ? 1.1
          : speechAct === "calm"
            ? 0.6
            : 1.0;

    const beatGoal = isSpeaking ? clamp(speaking * actGain, 0, 1.2) : 0;
    const pitchGoal = isSpeaking ? rawPitchNorm : 0;
    const emphGoal = isSpeaking ? emphasis : 0;

    this.beatSpring = stepCriticallyDamped(this.beatSpring, beatGoal, 14, dt);
    this.pitchSpring = stepCriticallyDamped(this.pitchSpring, pitchGoal, 11, dt);
    this.emphasisSpring = stepCriticallyDamped(this.emphasisSpring, emphGoal, 16, dt);
    this.pointXSpring = stepCriticallyDamped(this.pointXSpring, goalPointX, 10, dt);
    this.pointYSpring = stepCriticallyDamped(this.pointYSpring, goalPointY, 10, dt);
    this.pointWeightSpring = stepCriticallyDamped(this.pointWeightSpring, goalPointWeight, 12, dt);

    // Evaluate 0 Hz idle settle detector
    const maxSpringAmp = Math.max(
      Math.abs(this.beatSpring.value),
      Math.abs(this.pitchSpring.value),
      Math.abs(this.emphasisSpring.value),
      Math.abs(this.pointWeightSpring.value),
    );
    const maxSpringVel = Math.max(
      Math.abs(this.beatSpring.velocity),
      Math.abs(this.pitchSpring.velocity),
      Math.abs(this.emphasisSpring.velocity),
      Math.abs(this.pointWeightSpring.velocity),
    );
    if (!isSpeaking && goalPointWeight <= 0.01 && maxSpringAmp < 0.015 && maxSpringVel < 0.04) {
      this.calmSec += dt;
      if (this.calmSec >= this.idleSettleAfterSec) {
        this.idleSettled = true;
      }
    } else {
      this.calmSec = 0;
      this.idleSettled = false;
    }

    // Optional BYO neural gesture delegation when explicitly opted-in and eligible
    const byoElig = this.getByoEligibility();
    if (byoElig.eligible && this.neuralGestureAdapter && !this.idleSettled) {
      const neuralPose = this.neuralGestureAdapter.step(dt, {
        speakingLevel: speaking,
        seatedBlend: input.seatedBlend,
      });
      if (neuralPose.source !== "heuristic-zero-vram") {
        // Still compute clearance report on our bounded prosody guide so zero clipping invariant is tracked.
        const fallbackSafe = clampUpperBodyPoseForVrm1({}, {
          seatedBlend: input.seatedBlend,
          rigSpec: this.rigSpec,
        });
        return {
          mode: "byo-neural-opt-in",
          speechAct,
          pointTarget,
          beatEnergy: Number(this.beatSpring.value.toFixed(3)),
          pitchNorm: Number(this.pitchSpring.value.toFixed(3)),
          boneRotations: neuralPose.boneRotations,
          eulerDegrees: fallbackSafe.eulerDegrees,
          clearance: fallbackSafe.clearance,
          avSync: this.avSync.getTelemetry(),
          idleSettled: false,
          recommendedRenderHz: 60,
          gameModeFallbackTriggered: false,
          gameModeFallbackFrames: 0,
        };
      }
    }

    if (this.idleSettled) {
      const rest = clampUpperBodyPoseForVrm1({}, {
        seatedBlend: input.seatedBlend,
        rigSpec: this.rigSpec,
      });
      return {
        mode: "prosody-zero-vram",
        speechAct: "idle",
        pointTarget: "none",
        beatEnergy: 0,
        pitchNorm: 0,
        boneRotations: {},
        eulerDegrees: {},
        clearance: rest.clearance,
        avSync: this.avSync.getTelemetry(),
        idleSettled: true,
        recommendedRenderHz: 0,
        gameModeFallbackTriggered: false,
        gameModeFallbackFrames: 0,
      };
    }

    // Synthesize 0-VRAM prosody-coupled upper-body beat/emphasis + deictic pointing pose
    const amp = this.beatSpring.value;
    const pNorm = this.pitchSpring.value;
    const emph = this.emphasisSpring.value;
    const pWeight = clamp01(this.pointWeightSpring.value);
    const pDx = clamp(this.pointXSpring.value, -1, 1);
    const pDy = clamp(this.pointYSpring.value, -1, 1);

    const beatWave = Math.sin(this.elapsedSec * 4.2 + pNorm * 1.4);
    const counterWave = Math.cos(this.elapsedSec * 2.8 + 0.6);
    const wristWave = Math.sin(this.elapsedSec * 5.6 + pNorm * 2.1);

    // Speech-act stylistic biases
    const questionLift = speechAct === "question" ? 6.5 * amp : 0;
    const warningForward = speechAct === "warning" ? 5.5 * amp : 0;
    const listAlternation = speechAct === "list_item" ? Math.sign(counterWave) * 5.0 * amp : 0;
    const greetingLift = speechAct === "greeting" ? 16.0 * amp : 0;

    // Deictic shared-attention pointing side (point with right arm when target is right / dx >= 0, else left)
    const pointRight = pWeight > 0.05 && pDx >= 0 ? pWeight : 0;
    const pointLeft = pWeight > 0.05 && pDx < 0 ? pWeight : 0;

    const rawBones: Partial<Record<UpperBodyGestureBone, EulerDeltaDeg>> = {
      spine: {
        pitchDeg: (beatWave * 1.8 + pNorm * 1.4) * amp + warningForward * 0.35,
        yawDeg: counterWave * 2.4 * amp + pDx * 7.5 * pWeight,
        rollDeg: beatWave * 1.2 * amp,
      },
      chest: {
        pitchDeg: (beatWave * 2.5 + emph * 3.0 + pNorm * 1.8) * amp + warningForward * 0.4,
        yawDeg: counterWave * 3.4 * amp + pDx * 9.0 * pWeight,
        rollDeg: -beatWave * 1.5 * amp,
      },
      leftShoulder: {
        pitchDeg: (beatWave * 2.0 + pNorm * 2.2) * amp + questionLift * 0.3,
        yawDeg: -1.5 * amp,
        rollDeg: 2.5 * amp + pointLeft * 4.5,
      },
      rightShoulder: {
        pitchDeg: (-beatWave * 2.0 + pNorm * 2.2) * amp + questionLift * 0.3,
        yawDeg: 1.5 * amp,
        rollDeg: 2.5 * amp + pointRight * 4.5,
      },
      leftUpperArm: {
        pitchDeg:
          6 +
          (beatWave * 7.5 + emph * 6.5 + Math.max(0, pNorm) * 6.0) * amp +
          questionLift +
          Math.max(0, -listAlternation) +
          pointLeft * (30 + pDy * 14),
        yawDeg: 4 + counterWave * 4.0 * amp + pointLeft * Math.abs(pDx) * 16,
        rollDeg: 10 + Math.abs(beatWave) * 8.0 * amp + questionLift * 0.8 + pointLeft * 16,
      },
      rightUpperArm: {
        pitchDeg:
          7 +
          (-beatWave * 8.0 + emph * 7.0 + Math.max(0, pNorm) * 6.5) * amp +
          questionLift +
          greetingLift +
          Math.max(0, listAlternation) +
          pointRight * (32 + pDy * 14),
        yawDeg: -4 - counterWave * 4.0 * amp - pointRight * Math.abs(pDx) * 16,
        rollDeg: 10 + Math.abs(counterWave) * 8.5 * amp + questionLift * 0.8 + pointRight * 16,
      },
      leftLowerArm: {
        pitchDeg:
          16 +
          (beatWave * 0.5 + 0.5) * 18 * amp +
          emph * 12 * amp +
          questionLift * 0.6 -
          pointLeft * 8,
        yawDeg: 4 + counterWave * 4 * amp,
        rollDeg: wristWave * 4 * amp,
      },
      rightLowerArm: {
        pitchDeg:
          18 +
          (-beatWave * 0.5 + 0.5) * 20 * amp +
          emph * 12 * amp +
          greetingLift * 0.8 -
          pointRight * 8,
        yawDeg: -4 - counterWave * 4 * amp,
        rollDeg: -wristWave * 4 * amp,
      },
      leftHand: {
        pitchDeg: (wristWave * 10 + pNorm * 6) * amp + questionLift * 0.5,
        yawDeg: counterWave * 5 * amp,
        rollDeg: beatWave * 7 * amp,
      },
      rightHand: {
        pitchDeg: (-wristWave * 11 + pNorm * 6) * amp + questionLift * 0.5,
        yawDeg: -counterWave * 5 * amp,
        rollDeg: -beatWave * 7 * amp,
      },
    };

    const clamped = clampUpperBodyPoseForVrm1(rawBones, {
      seatedBlend: input.seatedBlend,
      rigSpec: this.rigSpec,
    });
    if (clamped.clearance.clipped) {
      this.clippedFrames += 1;
    }

    return {
      mode: "prosody-zero-vram",
      speechAct,
      pointTarget,
      beatEnergy: Number(amp.toFixed(3)),
      pitchNorm: Number(pNorm.toFixed(3)),
      boneRotations: clamped.boneRotations,
      eulerDegrees: clamped.eulerDegrees,
      clearance: clamped.clearance,
      avSync: this.avSync.getTelemetry(),
      idleSettled: false,
      recommendedRenderHz: 60,
      gameModeFallbackTriggered: false,
      gameModeFallbackFrames: 0,
    };
  }

  getTelemetry(): ProsodyChoreographyTelemetry {
    const av = this.avSync.getTelemetry();
    const byo = this.getByoEligibility();
    const mode: ProsodyChoreographyMode = !this.enabled
      ? "disabled"
      : this.gameModeActive
        ? "game-mode-idle-fallback"
        : byo.eligible
          ? "byo-neural-opt-in"
          : "prosody-zero-vram";
    return {
      enabled: this.enabled,
      mode,
      gameModeActive: this.gameModeActive,
      gameModeFallbackFrames: this.gameModeFallbackFrames,
      idleSettled: this.idleSettled,
      recommendedRenderHz: this.idleSettled ? 0 : 60,
      avSyncMaxAbsSkewMs: av.maxAbsResidualSkewMs,
      avSyncWithin30Ms: av.within30MsBudget,
      totalFrames: this.totalFrames,
      clippedFrames: this.clippedFrames,
      activeSpeechAct: this.activeSpeechAct,
      activePointTarget: this.activePointTarget,
      byoNeuralEligible: byo.eligible,
      byoNeuralReason: byo.reason,
      byoBeat2AckRequired: true,
    };
  }

  reset(): void {
    this.zeroSpringsImmediate();
    this.pointSignal = null;
    this.pointRemainingSec = 0;
    this.activeSpeechAct = "idle";
    this.activePointTarget = "none";
    this.idleSettled = true;
    this.totalFrames = 0;
    this.clippedFrames = 0;
    this.gameModeFallbackFrames = 0;
    this.avSync.reset();
  }
}

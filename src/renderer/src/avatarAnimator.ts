import type {
  MusicReactiveFrame,
  TouchReactionEvent,
} from "./spatialStage.ts";
import {
  blendExpressiveGesture,
  evaluateGestureMotion,
  GESTURES,
  type Gesture,
} from "../../shared/gestures.ts";
import type { ExpressiveCueFrame } from "../../shared/visemes.ts";
import {
  sampleVrmaClip,
  slerpQuat,
  type QuatTuple,
  type Vec3Tuple,
  type VrmaClip,
} from "../../shared/vrma.ts";
import {
  Audio2Face3DAdapter,
  AvSyncClockTracker,
  StreamingCoSpeechGestureAdapter,
  type AvSyncTelemetry,
  type NeuralAdapterEligibilityOptions,
  type NeuralGestureEngineId,
} from "./neuralFaceGestureAdapters.ts";
import {
  OculesicsGazeController,
  type OculesicsConversationState,
  type OculesicsGazeFrame,
  type SharedAttentionGazeSignal,
} from "./oculesicsGaze.ts";
import type {
  ProsodyChoreographyController,
  ProsodyChoreographyFrame,
} from "./prosodyChoreography.ts";

/**
 * Standalone Procedural Animation, Clip Crossfader & Damped-Spring Look-At Controller.
 *
 * Designed without DOM/Babylon coupling so it can layer `.vrma` clips, breathing,
 * idle weight shifting, 3-tier critically damped eye -> head -> spine look-at IK,
 * tactile head-pat/poke reactions, music-reactive sway, and real-time vocal expression
 * cues cleanly in unit tests and inside `stage.ts`.
 */

export const STAGE_COMPANION_MOODS = [
  "warm",
  "playful",
  "focused",
  "calm",
  "concerned",
  "proud",
] as const;
export type StageCompanionMood = (typeof STAGE_COMPANION_MOODS)[number];

export const STAGE_COMPANION_ENERGIES = ["low", "steady", "bright"] as const;
export type StageCompanionEnergy = (typeof STAGE_COMPANION_ENERGIES)[number];

export const STAGE_COMPANION_TRUST_TIERS = ["new", "familiar", "trusted", "close"] as const;
export type StageCompanionTrustTier = (typeof STAGE_COMPANION_TRUST_TIERS)[number];

export interface StageCompanionStateEnums {
  mood: StageCompanionMood;
  energy: StageCompanionEnergy;
  trustTier: StageCompanionTrustTier;
}

export interface CompanionMicroBlendshapes {
  eyeSquint: number;
  browInnerUp: number;
  mouthSmileLeft: number;
  mouthSmileRight: number;
  cheekPuff: number;
}

export interface CompanionStateModulation {
  breathCadenceScale: number;
  breathAmplitudeScale: number;
  postureEnergyScale: number;
  warmTiltDeg: number;
  microBlendshapes: CompanionMicroBlendshapes;
}

export const DEFAULT_STAGE_COMPANION_STATE: Readonly<StageCompanionStateEnums> = Object.freeze({
  mood: "calm",
  energy: "steady",
  trustTier: "new",
});

const COMPANION_MOOD_SET: ReadonlySet<string> = new Set(STAGE_COMPANION_MOODS);
const COMPANION_ENERGY_SET: ReadonlySet<string> = new Set(STAGE_COMPANION_ENERGIES);
const COMPANION_TRUST_SET: ReadonlySet<string> = new Set(STAGE_COMPANION_TRUST_TIERS);

/**
 * Strictly whitelists ONLY non-sensitive companion state enums (`mood`, `energy`, `trustTier`).
 * Any free-text or unknown fields (such as `recentTopic` or `rapportStyle`) are dropped.
 */
export function sanitizeCompanionStateEnums(
  input: unknown,
  fallback: StageCompanionStateEnums = DEFAULT_STAGE_COMPANION_STATE,
): StageCompanionStateEnums {
  const rec =
    typeof input === "object" && input !== null ? (input as Record<string, unknown>) : null;
  const rawMood = rec?.["mood"];
  const rawEnergy = rec?.["energy"];
  const rawTrust = rec?.["trustTier"];
  return {
    mood:
      typeof rawMood === "string" && COMPANION_MOOD_SET.has(rawMood)
        ? (rawMood as StageCompanionMood)
        : fallback.mood,
    energy:
      typeof rawEnergy === "string" && COMPANION_ENERGY_SET.has(rawEnergy)
        ? (rawEnergy as StageCompanionEnergy)
        : fallback.energy,
    trustTier:
      typeof rawTrust === "string" && COMPANION_TRUST_SET.has(rawTrust)
        ? (rawTrust as StageCompanionTrustTier)
        : fallback.trustTier,
  };
}

/**
 * Maps non-sensitive companion state enums into breathing cadence, posture energy,
 * and ARKit-52 / VRM 1.0 custom micro-blendshapes.
 */
export function computeCompanionStateModulation(
  state: StageCompanionStateEnums,
): CompanionStateModulation {
  let breathCadenceScale = 1;
  let breathAmplitudeScale = 1;
  let postureEnergyScale = 1;
  let warmTiltDeg = 0;

  switch (state.energy) {
    case "low":
      breathCadenceScale *= 0.82;
      breathAmplitudeScale *= 0.88;
      postureEnergyScale *= 0.84;
      break;
    case "bright":
      breathCadenceScale *= 1.18;
      breathAmplitudeScale *= 1.12;
      postureEnergyScale *= 1.15;
      break;
    case "steady":
    default:
      break;
  }

  let eyeSquint = 0;
  let browInnerUp = 0;
  let mouthSmileLeft = 0;
  let mouthSmileRight = 0;
  let cheekPuff = 0;

  switch (state.mood) {
    case "warm":
      eyeSquint = 0.22;
      mouthSmileLeft = 0.28;
      mouthSmileRight = 0.28;
      warmTiltDeg = 2.4;
      break;
    case "playful":
      eyeSquint = 0.28;
      mouthSmileLeft = 0.34;
      mouthSmileRight = 0.42;
      cheekPuff = 0.24;
      warmTiltDeg = 3.2;
      breathCadenceScale *= 1.06;
      break;
    case "focused":
      eyeSquint = 0.12;
      breathCadenceScale *= 0.9;
      postureEnergyScale *= 0.92;
      break;
    case "concerned":
      browInnerUp = 0.42;
      breathCadenceScale *= 0.94;
      warmTiltDeg = -2.2;
      break;
    case "proud":
      eyeSquint = 0.24;
      mouthSmileLeft = 0.36;
      mouthSmileRight = 0.36;
      postureEnergyScale *= 1.08;
      break;
    case "calm":
    default:
      mouthSmileLeft = 0.08;
      mouthSmileRight = 0.08;
      break;
  }

  switch (state.trustTier) {
    case "new":
      postureEnergyScale *= 0.94;
      break;
    case "familiar":
      mouthSmileLeft = clamp(mouthSmileLeft + 0.05, 0, 1);
      mouthSmileRight = clamp(mouthSmileRight + 0.05, 0, 1);
      break;
    case "trusted":
      postureEnergyScale *= 1.04;
      eyeSquint = clamp(eyeSquint + 0.06, 0, 1);
      mouthSmileLeft = clamp(mouthSmileLeft + 0.1, 0, 1);
      mouthSmileRight = clamp(mouthSmileRight + 0.1, 0, 1);
      warmTiltDeg += 0.9;
      break;
    case "close":
      postureEnergyScale *= 1.08;
      eyeSquint = clamp(eyeSquint + 0.1, 0, 1);
      mouthSmileLeft = clamp(mouthSmileLeft + 0.14, 0, 1);
      mouthSmileRight = clamp(mouthSmileRight + 0.14, 0, 1);
      cheekPuff = clamp(cheekPuff + (state.mood === "playful" ? 0.1 : 0.04), 0, 1);
      warmTiltDeg += 1.5;
      break;
  }

  return {
    breathCadenceScale: Number(clamp(breathCadenceScale, 0.7, 1.35).toFixed(3)),
    breathAmplitudeScale: Number(clamp(breathAmplitudeScale, 0.7, 1.3).toFixed(3)),
    postureEnergyScale: Number(clamp(postureEnergyScale, 0.7, 1.35).toFixed(3)),
    warmTiltDeg: Number(clamp(warmTiltDeg, -8, 8).toFixed(2)),
    microBlendshapes: {
      eyeSquint: Number(clamp(eyeSquint, 0, 1).toFixed(3)),
      browInnerUp: Number(clamp(browInnerUp, 0, 1).toFixed(3)),
      mouthSmileLeft: Number(clamp(mouthSmileLeft, 0, 1).toFixed(3)),
      mouthSmileRight: Number(clamp(mouthSmileRight, 0, 1).toFixed(3)),
      cheekPuff: Number(clamp(cheekPuff, 0, 1).toFixed(3)),
    },
  };
}

export interface SeatedAndPeekBonePose {
  leftUpperLeg: QuatTuple;
  rightUpperLeg: QuatTuple;
  leftLowerLeg: QuatTuple;
  rightLowerLeg: QuatTuple;
  leftFoot: QuatTuple;
  rightFoot: QuatTuple;
  leftHand: QuatTuple;
  rightHand: QuatTuple;
  hipsPitchDeg: number;
  upperRollDeg: number;
  upperYawDeg: number;
  upperPitchDeg: number;
  headRollDeg: number;
  headYawDeg: number;
  eyeBiasYawDeg: number;
  leftLegSwingDeg: number;
  rightLegSwingDeg: number;
}

/**
 * Pure seated-perch (titlebar-top with gently swinging legs) and screen-edge peek
 * (soft/whisper turns) procedural bone math shared by `ProceduralAvatarController` and `Stage`.
 */
export function computeSeatedAndPeekBones(input: {
  seatedBlend: number;
  edgePeekBlend: number;
  edgePeekSide: "left" | "right";
  elapsedSec: number;
  awake: number;
  energy: number;
  reducedMotion?: boolean;
}): SeatedAndPeekBonePose {
  const seat = clamp(input.seatedBlend, 0, 1);
  const peek = clamp(input.edgePeekBlend, 0, 1);
  const awake = clamp(input.awake, 0, 1);
  const energy = clamp(input.energy, 0.6, 1.5);
  const sideSign = input.edgePeekSide === "left" ? 1 : -1;
  const motionScale = input.reducedMotion ? 0 : 1;

  // Seated titlebar posture: thighs pitched forward (~80 deg), knees bent down (~84 deg),
  // with gentle alternating leg swings when awake & motion is allowed.
  const swingPhase = input.elapsedSec * 1.9 * (0.85 + 0.15 * energy);
  const leftLegSwingDeg = Math.sin(swingPhase) * 8.5 * seat * awake * motionScale;
  const rightLegSwingDeg = Math.sin(swingPhase + Math.PI) * 8.5 * seat * awake * motionScale;

  const leftUpperLeg = eulerDegToQuat(-80 * seat, 4.5 * seat, 2 * seat);
  const rightUpperLeg = eulerDegToQuat(-80 * seat, -4.5 * seat, -2 * seat);
  const leftLowerLeg = eulerDegToQuat(84 * seat + leftLegSwingDeg, 0, 0);
  const rightLowerLeg = eulerDegToQuat(84 * seat + rightLegSwingDeg, 0, 0);
  const leftFoot = eulerDegToQuat(12 * seat + leftLegSwingDeg * 0.35, 0, 0);
  const rightFoot = eulerDegToQuat(12 * seat + rightLegSwingDeg * 0.35, 0, 0);

  // Relaxed hands resting forward when seated; subtle inquisitive curl when edge-peeking.
  const leftHand = eulerDegToQuat(
    14 * seat - 10 * peek * (sideSign > 0 ? 1 : 0.25),
    0,
    -6 * seat + 8 * peek * sideSign,
  );
  const rightHand = eulerDegToQuat(
    14 * seat - 10 * peek * (sideSign < 0 ? 1 : 0.25),
    0,
    6 * seat + 8 * peek * sideSign,
  );

  // Screen-edge peek leans torso/head subtly inward around the monitor edge on soft/whisper turns.
  const peekMicroSway = Math.sin(input.elapsedSec * 1.1) * 1.4 * peek * awake * motionScale;
  const hipsPitchDeg = 5 * seat;
  const upperRollDeg = sideSign * 11.5 * peek + peekMicroSway;
  const upperYawDeg = sideSign * 9.5 * peek;
  const upperPitchDeg = -4.5 * peek - 2.5 * seat;
  const headRollDeg = sideSign * 8.5 * peek + peekMicroSway * 0.7;
  const headYawDeg = sideSign * 7.5 * peek;
  const eyeBiasYawDeg = sideSign * 6.5 * peek;

  return {
    leftUpperLeg,
    rightUpperLeg,
    leftLowerLeg,
    rightLowerLeg,
    leftFoot,
    rightFoot,
    leftHand,
    rightHand,
    hipsPitchDeg,
    upperRollDeg,
    upperYawDeg,
    upperPitchDeg,
    headRollDeg,
    headYawDeg,
    eyeBiasYawDeg,
    leftLegSwingDeg,
    rightLegSwingDeg,
  };
}

export interface AvatarFramePose {
  clipActive: boolean;
  clipBlendWeight: number;
  boneRotations: Record<string, QuatTuple>;
  hipsOffset: Vec3Tuple;
  expressions: Record<string, number>;
  headYawDeg: number;
  headPitchDeg: number;
  eyeYawDeg: number;
  eyePitchDeg: number;
  spineYawDeg: number;
  spinePitchDeg: number;
  eyebrowRaise: number;
  headTiltDeg: number;
  musicSwayDeg: number;
  touchSquishDeg: number;
  breathPhase: number;
  seatedBlend: number;
  edgePeekBlend: number;
  saccadeYawDeg: number;
  saccadePitchDeg: number;
  microBlendshapes: CompanionMicroBlendshapes;
  /** Optional 60 FPS Oculesics frame when an `OculesicsGazeController` is attached. */
  oculesics?: OculesicsGazeFrame;
  /** Optional Phase v7.4 0-VRAM prosody-coupled VRM choreography frame. */
  prosodyChoreography?: ProsodyChoreographyFrame;
  /** True when idle-settled with zero active motion (`recommendedRenderHz === 0`). */
  idleSettled?: boolean;
  /** Recommended render rate (`60` active, `0` when settled idle). */
  recommendedRenderHz?: 0 | 60;
  /** Optional Phase v5.2 AV-sync drift telemetry when audio playback clock sync is active. */
  avSync?: AvSyncTelemetry;
}

export interface SpringChannel {
  value: number;
  velocity: number;
}

const DEG_TO_RAD = Math.PI / 180;

function clamp(v: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, v));
}

function eulerDegToQuat(pitchDeg: number, yawDeg: number, rollDeg: number): QuatTuple {
  const hx = (pitchDeg * DEG_TO_RAD) / 2;
  const hy = (yawDeg * DEG_TO_RAD) / 2;
  const hz = (rollDeg * DEG_TO_RAD) / 2;
  const cx = Math.cos(hx);
  const sx = Math.sin(hx);
  const cy = Math.cos(hy);
  const sy = Math.sin(hy);
  const cz = Math.cos(hz);
  const sz = Math.sin(hz);
  return [
    sx * cy * cz - cx * sy * sz,
    cx * sy * cz + sx * cy * sz,
    cx * cy * sz - sx * sy * cz,
    cx * cy * cz + sx * sy * sz,
  ];
}

function mulQuat(a: QuatTuple, b: QuatTuple): QuatTuple {
  const [ax, ay, az, aw] = a;
  const [bx, by, bz, bw] = b;
  return [
    aw * bx + ax * bw + ay * bz - az * by,
    aw * by - ax * bz + ay * bw + az * bx,
    aw * bz + ax * by - ay * bx + az * bw,
    aw * bw - ax * bx - ay * by - az * bz,
  ];
}

/**
 * Unconditionally stable critically damped spring step (`zeta = 1.0`, exact exponential
 * formulation), keeping head/neck/eye transitions organic without overshoot.
 */
export function stepDampedSpring(
  state: SpringChannel,
  target: number,
  omegaRadSec: number,
  dtSec: number,
): SpringChannel {
  const dt = clamp(Number.isFinite(dtSec) ? dtSec : 0, 0, 0.25);
  const omega = Math.max(0.5, omegaRadSec);
  const diff = state.value - target;
  const temp = (state.velocity + omega * diff) * dt;
  const decay = Math.exp(-omega * dt);
  return {
    value: target + (diff + temp) * decay,
    velocity: (state.velocity - omega * temp) * decay,
  };
}

interface ActiveClipSlot {
  clip: VrmaClip;
  timeSec: number;
  loop: boolean;
}

export class ProceduralAvatarController {
  private elapsedSec = 0;
  private activeClip: ActiveClipSlot | null = null;
  private prevClip: ActiveClipSlot | null = null;
  private fadeElapsedSec = 0;
  private fadeDurationSec = 0.25;
  private fadeOutOnly = false;

  private targetYawDeg = 0;
  private targetPitchDeg = 0;
  private headYaw: SpringChannel = { value: 0, velocity: 0 };
  private headPitch: SpringChannel = { value: 0, velocity: 0 };
  private eyeYaw: SpringChannel = { value: 0, velocity: 0 };
  private eyePitch: SpringChannel = { value: 0, velocity: 0 };
  private spineYaw: SpringChannel = { value: 0, velocity: 0 };
  private spinePitch: SpringChannel = { value: 0, velocity: 0 };

  private touchSquish: SpringChannel = { value: 0, velocity: 0 };
  private touchExpr: { name: string; weight: number; remainingSec: number } | null = null;
  private musicFrame: MusicReactiveFrame | null = null;
  private oculesicsController: OculesicsGazeController | null = null;
  private prosodyChoreographyController: ProsodyChoreographyController | null = null;
  private neuralFaceAdapter: Audio2Face3DAdapter | null = null;
  private neuralGestureAdapter: StreamingCoSpeechGestureAdapter | null = null;
  private readonly avSyncTracker = new AvSyncClockTracker();
  private lastAudioClockMs: number | null = null;
  private speakingLevel = 0;

  private seatedTarget = 0;
  private seatedSpring: SpringChannel = { value: 0, velocity: 0 };
  private edgePeekTarget = 0;
  private edgePeekSide: "left" | "right" = "right";
  private edgePeekSpring: SpringChannel = { value: 0, velocity: 0 };
  private saccadeTargetYawDeg = 0;
  private saccadeTargetPitchDeg = 0;
  private saccadeYaw: SpringChannel = { value: 0, velocity: 0 };
  private saccadePitch: SpringChannel = { value: 0, velocity: 0 };
  private companionState: StageCompanionStateEnums = { ...DEFAULT_STAGE_COMPANION_STATE };
  private reducedMotion = false;
  private nextWinkSide: "left" | "right" = "left";
  private lastWinkSide: "left" | "right" | null = null;

  private gestureKind: Gesture | null = null;
  private gestureElapsedSec = 0;
  private gestureDurationSec = 1;

  private cue: Pick<
    ExpressiveCueFrame,
    "emphasis" | "pause" | "laugh" | "eyebrowRaise" | "headTiltDeg" | "nodDrive" | "postureEnergy"
  > = {
    emphasis: 0,
    pause: true,
    laugh: 0,
    eyebrowRaise: 0,
    headTiltDeg: 0,
    nodDrive: 0,
    postureEnergy: 1,
  };

  readonly maxHeadYawDeg = 38;
  readonly maxHeadPitchDeg = 24;
  readonly maxEyeYawDeg = 16;
  readonly maxEyePitchDeg = 12;
  readonly maxSpineYawDeg = 14;
  readonly maxSpinePitchDeg = 10;

  playClip(clip: VrmaClip, options: { fadeSec?: number; loop?: boolean } = {}): void {
    const fadeSec = Math.max(0, options.fadeSec ?? 0.25);
    this.prevClip = this.activeClip ? { ...this.activeClip } : null;
    this.activeClip = {
      clip,
      timeSec: 0,
      loop: options.loop ?? true,
    };
    this.fadeElapsedSec = 0;
    this.fadeDurationSec = fadeSec;
    this.fadeOutOnly = false;
  }

  stopClip(fadeSec = 0.25): void {
    if (!this.activeClip) return;
    this.prevClip = { ...this.activeClip };
    this.activeClip = null;
    this.fadeElapsedSec = 0;
    this.fadeDurationSec = Math.max(0.01, fadeSec);
    this.fadeOutOnly = true;
  }

  setLookTarget(yawDeg: number, pitchDeg: number): void {
    this.targetYawDeg = Number.isFinite(yawDeg) ? clamp(yawDeg, -75, 75) : 0;
    this.targetPitchDeg = Number.isFinite(pitchDeg) ? clamp(pitchDeg, -45, 45) : 0;
  }

  /** Sets cursor look target from normalized screen coordinates `[-1, 1]`. */
  setCursorTarget(normX: number, normY: number): void {
    const nx = Number.isFinite(normX) ? clamp(normX, -1, 1) : 0;
    const ny = Number.isFinite(normY) ? clamp(normY, -1, 1) : 0;
    this.setLookTarget(nx * 42, ny * 26);
  }

  triggerGesture(kind: Gesture): void {
    this.gestureKind = kind;
    this.gestureElapsedSec = 0;
    this.gestureDurationSec = GESTURES[kind];
  }

  /** Applies a tactile head-pat or poke reaction impulse with damped head squish & expression. */
  applyTouchReaction(event: TouchReactionEvent): void {
    this.triggerGesture(event.gesture);
    this.touchSquish = {
      value: clamp(this.touchSquish.value + event.headSquishDeg * 0.45, -14, 14),
      velocity: clamp(this.touchSquish.velocity + event.headSquishDeg * 5.5, -80, 80),
    };
    this.touchExpr = {
      name: event.expression.name,
      weight: clamp(event.expression.weight, 0, 1),
      remainingSec: event.kind === "head-pat" ? 1.4 : 0.9,
    };
  }

  /** Supplies the latest music-reactive sway/beat frame (or `null` to turn off). */
  setMusicReactiveFrame(frame: MusicReactiveFrame | null): void {
    this.musicFrame = frame && frame.active ? { ...frame } : null;
  }

  setExpressiveCue(
    cue: Pick<
      ExpressiveCueFrame,
      "emphasis" | "pause" | "laugh" | "eyebrowRaise" | "headTiltDeg" | "nodDrive" | "postureEnergy"
    >,
  ): void {
    this.cue = { ...cue };
  }

  /** Sets strictly non-sensitive companion state enums (`mood`, `energy`, `trustTier`). */
  setCompanionStateEnums(
    input: Partial<StageCompanionStateEnums>,
  ): StageCompanionStateEnums {
    this.companionState = sanitizeCompanionStateEnums(input, this.companionState);
    return { ...this.companionState };
  }

  getCompanionStateEnums(): StageCompanionStateEnums {
    return { ...this.companionState };
  }

  /** Blends into or out of seated titlebar-top posture with gently swinging legs. */
  setSeated(seated: boolean): void {
    this.seatedTarget = seated ? 1 : 0;
  }

  getSeatedBlend(): number {
    return clamp(this.seatedSpring.value, 0, 1);
  }

  /** Blends into or out of a subtle screen-edge peek posture for soft/whisper turns. */
  setEdgePeek(active: boolean, side?: "left" | "right"): void {
    this.edgePeekTarget = active ? 1 : 0;
    if (side === "left" || side === "right") {
      this.edgePeekSide = side;
    }
  }

  getEdgePeekBlend(): number {
    return clamp(this.edgePeekSpring.value, 0, 1);
  }

  getEdgePeekSide(): "left" | "right" {
    return this.edgePeekSide;
  }

  /** Honors `prefers-reduced-motion` by suppressing dynamic oscillation while preserving gentle static poses. */
  setReducedMotion(reduced: boolean): void {
    this.reducedMotion = reduced;
    this.prosodyChoreographyController?.setReducedMotion(reduced);
  }

  /** Triggers a blink-coupled micro-saccade jump cleanly masked under eye closure. */
  triggerBlinkCoupledSaccade(
    yawDeg?: number,
    pitchDeg?: number,
  ): { yawDeg: number; pitchDeg: number } {
    const nextYaw =
      yawDeg !== undefined && Number.isFinite(yawDeg)
        ? clamp(yawDeg, -5.5, 5.5)
        : clamp((Math.random() - 0.5) * 6.4, -4.5, 4.5);
    const nextPitch =
      pitchDeg !== undefined && Number.isFinite(pitchDeg)
        ? clamp(pitchDeg, -3.5, 3.5)
        : clamp((Math.random() - 0.5) * 3.8, -2.6, 2.6);
    this.saccadeTargetYawDeg = this.reducedMotion ? 0 : nextYaw;
    this.saccadeTargetPitchDeg = this.reducedMotion ? 0 : nextPitch;
    return { yawDeg: this.saccadeTargetYawDeg, pitchDeg: this.saccadeTargetPitchDeg };
  }

  /** Alternates crisp single-eye winks cleanly between `left` (`WinkL`) and `right` (`WinkR`). */
  consumeAlternatingWinkSide(preferred?: "left" | "right"): "left" | "right" {
    const chosen = preferred ?? this.nextWinkSide;
    this.lastWinkSide = chosen;
    this.nextWinkSide = chosen === "left" ? "right" : "left";
    return chosen;
  }

  getLastWinkSide(): "left" | "right" | null {
    return this.lastWinkSide;
  }

  /** Attaches (or detaches) the 60 FPS zero-GPU-overhead `OculesicsGazeController` (`H1.4c`). */
  attachOculesics(controller: OculesicsGazeController | null): void {
    this.oculesicsController = controller;
    if (controller) {
      controller.setReducedMotion(this.reducedMotion);
    }
  }

  /** Attaches (or detaches) the Phase v7.4 0-VRAM `ProsodyChoreographyController`. */
  attachProsodyChoreography(controller: ProsodyChoreographyController | null): void {
    this.prosodyChoreographyController = controller;
    if (controller) {
      controller.setReducedMotion(this.reducedMotion);
      if (this.neuralGestureAdapter) {
        controller.attachNeuralGestureAdapter(this.neuralGestureAdapter);
      }
    }
  }

  /** Convenience helper updating the attached `OculesicsGazeController` turn-taking state. */
  setOculesicsState(state: OculesicsConversationState): void {
    if (!this.oculesicsController) {
      this.oculesicsController = new OculesicsGazeController({ reducedMotion: this.reducedMotion });
    }
    this.oculesicsController.setConversationState(state);
  }

  /** Feeds a strictly geometry-and-enum-only shared-attention glance target into attached oculesics. */
  setSharedAttentionGaze(signal: SharedAttentionGazeSignal | null): void {
    if (!this.oculesicsController) {
      this.oculesicsController = new OculesicsGazeController({ reducedMotion: this.reducedMotion });
    }
    this.oculesicsController.setSharedAttentionTarget(signal);
    this.prosodyChoreographyController?.setSharedAttentionTarget(signal);
  }

  /** Attaches optional `Audio2Face-3D v2.3.1` adapter (0-VRAM heuristic default when unopted). */
  attachNeuralFaceAdapter(adapter: Audio2Face3DAdapter | null): void {
    this.neuralFaceAdapter = adapter;
  }

  /** Lazily configures the opt-in `Audio2Face-3D v2.3.1` adapter (stays 0-VRAM heuristic until opted in). */
  configureNeuralFaceAdapter(
    eligibility: NeuralAdapterEligibilityOptions,
    options?: { fetchImpl?: typeof fetch },
  ): Audio2Face3DAdapter {
    if (!this.neuralFaceAdapter) {
      this.neuralFaceAdapter = new Audio2Face3DAdapter({
        eligibility,
        ...(options?.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
      });
    } else {
      this.neuralFaceAdapter.updateEligibility(eligibility);
    }
    return this.neuralFaceAdapter;
  }

  /** Attaches optional `DiffSHEG`/`GestureLSM` upper-body co-speech gesture adapter. */
  attachNeuralGestureAdapter(adapter: StreamingCoSpeechGestureAdapter | null): void {
    this.neuralGestureAdapter = adapter;
    this.prosodyChoreographyController?.attachNeuralGestureAdapter(adapter);
  }

  /** Lazily configures the opt-in `DiffSHEG`/`GestureLSM` upper-body gesture adapter. */
  configureNeuralGestureAdapter(
    eligibility: NeuralAdapterEligibilityOptions,
    engine?: NeuralGestureEngineId,
    options?: { fetchImpl?: typeof fetch },
  ): StreamingCoSpeechGestureAdapter {
    if (!this.neuralGestureAdapter) {
      this.neuralGestureAdapter = new StreamingCoSpeechGestureAdapter({
        engine,
        eligibility,
        ...(options?.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
      });
    } else {
      if (engine) this.neuralGestureAdapter.setEngine(engine);
      this.neuralGestureAdapter.updateEligibility(eligibility);
    }
    this.prosodyChoreographyController?.attachNeuralGestureAdapter(this.neuralGestureAdapter);
    return this.neuralGestureAdapter;
  }

  /** Updates current vocal envelope (`[0, 1]`) for co-speech gesture amplitude scaling. */
  setSpeakingLevel(level: number): void {
    this.speakingLevel = clamp(Number.isFinite(level) ? level : 0, 0, 1);
  }

  /**
   * Synchronizes the avatar animator (plus attached `Audio2Face3DAdapter` & `StreamingCoSpeechGestureAdapter`)
   * against the live audio playback clock so co-speech facial/gesture motion maintains `|Δ_AV| <= 30 ms`.
   */
  syncAudioPlaybackClock(
    audioClockMs: number,
    options: { faceFrameTimestampMs?: number; gestureFrameTimestampMs?: number } = {},
  ): AvSyncTelemetry {
    this.lastAudioClockMs = Number.isFinite(audioClockMs) ? audioClockMs : 0;
    const faceMeas = this.neuralFaceAdapter?.syncAudioClock(
      this.lastAudioClockMs,
      options.faceFrameTimestampMs,
    );
    const gestureMeas = this.neuralGestureAdapter?.syncAudioClock(
      this.lastAudioClockMs,
      options.gestureFrameTimestampMs,
    );
    // Track the raw worst-case visual timestamp directly (never double-compensating an already-adjusted timestamp).
    const candidates: number[] = [];
    if (options.faceFrameTimestampMs !== undefined) {
      candidates.push(options.faceFrameTimestampMs);
    } else if (faceMeas) {
      candidates.push(faceMeas.rawFrameTimestampMs);
    }
    if (options.gestureFrameTimestampMs !== undefined) {
      candidates.push(options.gestureFrameTimestampMs);
    } else if (gestureMeas) {
      candidates.push(gestureMeas.rawFrameTimestampMs);
    }
    let worstVisualTs = this.lastAudioClockMs;
    if (candidates.length > 0) {
      worstVisualTs = candidates[0] ?? this.lastAudioClockMs;
      for (const ts of candidates) {
        if (Math.abs(ts - this.lastAudioClockMs) > Math.abs(worstVisualTs - this.lastAudioClockMs)) {
          worstVisualTs = ts;
        }
      }
    }
    this.avSyncTracker.recordFrame(this.lastAudioClockMs, worstVisualTs);
    return this.avSyncTracker.getTelemetry();
  }

  /** Returns live AV-sync drift compensation telemetry across face & gesture channels. */
  getAvSyncTelemetry(): AvSyncTelemetry {
    return this.avSyncTracker.getTelemetry();
  }

  step(rawDtSec: number): AvatarFramePose {
    const dt = clamp(Number.isFinite(rawDtSec) ? rawDtSec : 0, 0, 0.25);
    this.elapsedSec += dt;

    let justAutoStopped = false;
    if (this.activeClip) {
      this.activeClip.timeSec += dt;
      if (!this.activeClip.loop && this.activeClip.timeSec >= this.activeClip.clip.durationSec) {
        this.activeClip.timeSec = this.activeClip.clip.durationSec;
        this.stopClip(0.25);
        justAutoStopped = true;
      }
    }
    if (this.prevClip && !justAutoStopped) {
      this.prevClip.timeSec += dt;
      if (!this.prevClip.loop && this.prevClip.timeSec >= this.prevClip.clip.durationSec) {
        this.prevClip.timeSec = this.prevClip.clip.durationSec;
      }
    }

    if (!justAutoStopped) {
      this.fadeElapsedSec += dt;
    }
    const fadeProgress =
      this.fadeDurationSec > 1e-4 ? clamp(this.fadeElapsedSec / this.fadeDurationSec, 0, 1) : 1;
    const completedFadeOutClip = fadeProgress >= 1 && this.fadeOutOnly ? this.prevClip : null;
    if (fadeProgress >= 1) {
      this.prevClip = null;
      this.fadeOutOnly = false;
    }

    // 3-tier layered gaze chain: independent eyes lead fastest (omega=28),
    // head/neck follow behind (omega=9.5), and spine/chest trail smoothly (omega=4.2).
    const eyeGoalYaw = clamp(
      this.targetYawDeg - this.headYaw.value * 0.65,
      -this.maxEyeYawDeg,
      this.maxEyeYawDeg,
    );
    const eyeGoalPitch = clamp(
      this.targetPitchDeg - this.headPitch.value * 0.65,
      -this.maxEyePitchDeg,
      this.maxEyePitchDeg,
    );
    const headGoalYaw = clamp(this.targetYawDeg * 0.72, -this.maxHeadYawDeg, this.maxHeadYawDeg);
    const headGoalPitch = clamp(
      this.targetPitchDeg * 0.7,
      -this.maxHeadPitchDeg,
      this.maxHeadPitchDeg,
    );
    const spineGoalYaw = clamp(this.headYaw.value * 0.36, -this.maxSpineYawDeg, this.maxSpineYawDeg);
    const spineGoalPitch = clamp(
      this.headPitch.value * 0.28,
      -this.maxSpinePitchDeg,
      this.maxSpinePitchDeg,
    );

    this.eyeYaw = stepDampedSpring(this.eyeYaw, eyeGoalYaw, 28, dt);
    this.eyePitch = stepDampedSpring(this.eyePitch, eyeGoalPitch, 28, dt);
    this.headYaw = stepDampedSpring(this.headYaw, headGoalYaw, 9.5, dt);
    this.headPitch = stepDampedSpring(this.headPitch, headGoalPitch, 9.5, dt);
    this.spineYaw = stepDampedSpring(this.spineYaw, spineGoalYaw, 4.2, dt);
    this.spinePitch = stepDampedSpring(this.spinePitch, spineGoalPitch, 4.2, dt);
    this.touchSquish = stepDampedSpring(this.touchSquish, 0, 10, dt);
    this.seatedSpring = stepDampedSpring(this.seatedSpring, this.seatedTarget, 6.5, dt);
    this.edgePeekSpring = stepDampedSpring(this.edgePeekSpring, this.edgePeekTarget, 7.5, dt);
    this.saccadeYaw = stepDampedSpring(
      this.saccadeYaw,
      this.reducedMotion ? 0 : this.saccadeTargetYawDeg,
      24,
      dt,
    );
    this.saccadePitch = stepDampedSpring(
      this.saccadePitch,
      this.reducedMotion ? 0 : this.saccadeTargetPitchDeg,
      24,
      dt,
    );

    let gestureSample = evaluateGestureMotion("nod", 0);
    if (this.gestureKind) {
      this.gestureElapsedSec += dt;
      const phase = this.gestureElapsedSec / Math.max(0.1, this.gestureDurationSec);
      if (phase >= 1) {
        this.gestureKind = null;
      } else {
        gestureSample = evaluateGestureMotion(this.gestureKind, phase);
      }
    }
    const blendedCue = blendExpressiveGesture(gestureSample, this.cue);
    const companionMod = computeCompanionStateModulation(this.companionState);

    const music = this.musicFrame;
    const musicYaw = music ? music.swayYawDeg : 0;
    const musicRoll = music ? music.swayRollDeg : 0;
    const musicBounceY = music ? music.bounceOffsetY : 0;
    const musicNod = music ? music.headNodDeg : 0;

    const energy = blendedCue.postureEnergy * companionMod.postureEnergyScale;
    const breathPhase =
      this.elapsedSec * 1.45 * (0.85 + 0.15 * energy) * companionMod.breathCadenceScale;
    const breathSin = Math.sin(breathPhase) * companionMod.breathAmplitudeScale;
    const weightShiftX = Math.sin(this.elapsedSec * 0.42) * 0.014 * energy;
    const weightShiftY = Math.abs(Math.sin(breathPhase * 0.5)) * 0.006 * energy + musicBounceY;
    const seatedBlend = clamp(this.seatedSpring.value, 0, 1);
    const edgePeekBlend = clamp(this.edgePeekSpring.value, 0, 1);
    const postureBones = computeSeatedAndPeekBones({
      seatedBlend,
      edgePeekBlend,
      edgePeekSide: this.edgePeekSide,
      elapsedSec: this.elapsedSec,
      awake: 1,
      energy,
      reducedMotion: this.reducedMotion,
    });
    const totalEyeYaw = clamp(
      this.eyeYaw.value + this.saccadeYaw.value + postureBones.eyeBiasYawDeg,
      -this.maxEyeYawDeg,
      this.maxEyeYawDeg,
    );
    const totalEyePitch = clamp(
      this.eyePitch.value + this.saccadePitch.value,
      -this.maxEyePitchDeg,
      this.maxEyePitchDeg,
    );
    const eyeQuat = eulerDegToQuat(totalEyePitch, totalEyeYaw, 0);

    const boneRotations: Record<string, QuatTuple> = {
      hips: eulerDegToQuat(
        postureBones.hipsPitchDeg,
        Math.sin(this.elapsedSec * 0.42) * 1.8 + musicYaw * 0.35,
        musicRoll * 0.35,
      ),
      spine: eulerDegToQuat(
        breathSin * 1.6 + this.spinePitch.value * 0.5 + postureBones.upperPitchDeg * 0.5,
        this.spineYaw.value * 0.55 + musicYaw * 0.5 + postureBones.upperYawDeg * 0.5,
        musicRoll * 0.45 + postureBones.upperRollDeg * 0.5,
      ),
      chest: eulerDegToQuat(
        breathSin * 2.1 + this.spinePitch.value * 0.5 + postureBones.upperPitchDeg * 0.5,
        this.spineYaw.value * 0.45 + musicYaw * 0.45 + postureBones.upperYawDeg * 0.5,
        musicRoll * 0.4 + postureBones.upperRollDeg * 0.5,
      ),
      neck: eulerDegToQuat(
        this.headPitch.value * 0.35 + blendedCue.nod * 6 + this.touchSquish.value * 0.35 + musicNod * 0.35,
        this.headYaw.value * 0.35 + postureBones.headYawDeg * 0.35,
        blendedCue.headTiltDeg * 0.35 +
          this.touchSquish.value * 0.25 +
          companionMod.warmTiltDeg * 0.35 +
          postureBones.headRollDeg * 0.35,
      ),
      head: eulerDegToQuat(
        this.headPitch.value * 0.65 + blendedCue.nod * 10 + this.touchSquish.value * 0.65 + musicNod * 0.65,
        this.headYaw.value * 0.65 + blendedCue.shake * 14 + postureBones.headYawDeg * 0.65,
        blendedCue.headTiltDeg * 0.65 +
          this.touchSquish.value * 0.4 +
          musicRoll * 0.3 +
          companionMod.warmTiltDeg * 0.65 +
          postureBones.headRollDeg * 0.65,
      ),
      leftEye: eyeQuat,
      rightEye: eyeQuat,
    };
    if (seatedBlend > 0.005 || edgePeekBlend > 0.005) {
      boneRotations["leftUpperLeg"] = postureBones.leftUpperLeg;
      boneRotations["rightUpperLeg"] = postureBones.rightUpperLeg;
      boneRotations["leftLowerLeg"] = postureBones.leftLowerLeg;
      boneRotations["rightLowerLeg"] = postureBones.rightLowerLeg;
      boneRotations["leftFoot"] = postureBones.leftFoot;
      boneRotations["rightFoot"] = postureBones.rightFoot;
      boneRotations["leftHand"] = postureBones.leftHand;
      boneRotations["rightHand"] = postureBones.rightHand;
    }
    const hipsOffset: Vec3Tuple = [weightShiftX, weightShiftY, 0];
    const expressions: Record<string, number> = {};

    if (this.touchExpr) {
      this.touchExpr.remainingSec -= dt;
      if (this.touchExpr.remainingSec <= 0) {
        this.touchExpr = null;
      } else {
        const fade = clamp(this.touchExpr.remainingSec / 0.45, 0, 1);
        expressions[this.touchExpr.name] = Number((this.touchExpr.weight * fade).toFixed(3));
      }
    }

    const sampleA = this.activeClip
      ? sampleVrmaClip(this.activeClip.clip, this.activeClip.timeSec, this.activeClip.loop)
      : null;
    const sampleP = this.prevClip
      ? sampleVrmaClip(this.prevClip.clip, this.prevClip.timeSec, this.prevClip.loop)
      : null;

    let clipBlendWeight = 0;
    if (sampleA) {
      clipBlendWeight = sampleP ? fadeProgress : 1;
      for (const bone of new Set([
        ...Object.keys(sampleA.humanoidRotations),
        ...(sampleP ? Object.keys(sampleP.humanoidRotations) : []),
      ])) {
        const qa = sampleA.humanoidRotations[bone] ?? boneRotations[bone] ?? [0, 0, 0, 1];
        const qp = sampleP?.humanoidRotations[bone];
        const clipQ = qp ? slerpQuat(qp, qa, fadeProgress) : qa;
        const proc = boneRotations[bone];
        boneRotations[bone] =
          bone === "head" || bone === "neck" || bone === "leftEye" || bone === "rightEye"
            ? mulQuat(clipQ, proc ?? [0, 0, 0, 1])
            : clipQ;
      }
      if (sampleA.hipsTranslation) {
        hipsOffset[0] += sampleA.hipsTranslation[0];
        hipsOffset[1] += sampleA.hipsTranslation[1];
        hipsOffset[2] += sampleA.hipsTranslation[2];
      }
      for (const [k, v] of Object.entries(sampleA.expressions)) {
        const prevV = sampleP?.expressions[k] ?? 0;
        const blended = sampleP ? prevV * (1 - fadeProgress) + v * fadeProgress : v;
        expressions[k] = Math.max(expressions[k] ?? 0, blended);
      }
    } else if (sampleP && this.fadeOutOnly) {
      clipBlendWeight = 1 - fadeProgress;
      for (const [bone, qp] of Object.entries(sampleP.humanoidRotations)) {
        const proc = boneRotations[bone] ?? [0, 0, 0, 1];
        boneRotations[bone] = slerpQuat(qp, proc, fadeProgress);
      }
      if (sampleP.hipsTranslation) {
        const w = 1 - fadeProgress;
        hipsOffset[0] += sampleP.hipsTranslation[0] * w;
        hipsOffset[1] += sampleP.hipsTranslation[1] * w;
        hipsOffset[2] += sampleP.hipsTranslation[2] * w;
      }
      for (const [k, v] of Object.entries(sampleP.expressions)) {
        expressions[k] = Math.max(expressions[k] ?? 0, v * (1 - fadeProgress));
      }
    } else if (completedFadeOutClip) {
      // Explicitly reset every bone (legs, hands, fingers) & expression touched by the clip back to rest pose.
      for (const bone of Object.keys(completedFadeOutClip.clip.humanoidRotations)) {
        if (!(bone in boneRotations)) {
          boneRotations[bone] = [0, 0, 0, 1];
        }
      }
      for (const expr of Object.keys(completedFadeOutClip.clip.expressions)) {
        if (!(expr in expressions)) {
          expressions[expr] = 0;
        }
      }
    }

    // Layer 60 FPS zero-GPU-overhead Oculesics (micro-saccades, asymmetric blinks, thinking aversion,
    // turn-yield mutual gaze, shared-attention glancing, and 0 Hz idle settle detection).
    let oculesicsFrame: OculesicsGazeFrame | undefined;
    if (this.oculesicsController) {
      oculesicsFrame = this.oculesicsController.step(dt);
      boneRotations["leftEye"] = oculesicsFrame.leftEyeQuat;
      boneRotations["rightEye"] = oculesicsFrame.rightEyeQuat;
      boneRotations["head"] = mulQuat(
        boneRotations["head"] ?? [0, 0, 0, 1],
        oculesicsFrame.headDeltaQuat,
      );
      expressions["blinkLeft"] = Math.max(expressions["blinkLeft"] ?? 0, oculesicsFrame.blinkLeft);
      expressions["blinkRight"] = Math.max(expressions["blinkRight"] ?? 0, oculesicsFrame.blinkRight);
      if (oculesicsFrame.browLiftWeight > 0.005) {
        expressions["browInnerUp"] = Math.max(
          expressions["browInnerUp"] ?? 0,
          oculesicsFrame.browLiftWeight,
        );
      }
    }

    // Layer opt-in Audio2Face-3D (or 0-VRAM heuristic visemes) morph targets
    if (this.neuralFaceAdapter) {
      const morphs = this.neuralFaceAdapter.sampleMorphTargets();
      for (const [k, v] of Object.entries(morphs.vrm1)) {
        if (v > 0.001) {
          expressions[k] = Math.max(expressions[k] ?? 0, v);
        }
      }
    }

    // Layer Phase v7.4 0-VRAM prosody-coupled VRM choreography (or opt-in BYO neural seam)
    let prosodyFrame: ProsodyChoreographyFrame | undefined;
    if (this.prosodyChoreographyController) {
      prosodyFrame = this.prosodyChoreographyController.step(dt, {
        speakingLevel: this.speakingLevel,
        emphasis: blendedCue.emphasis,
        seatedBlend,
        mood: this.companionState.mood,
        ...(this.lastAudioClockMs !== null ? { audioClockMs: this.lastAudioClockMs } : {}),
        sharedAttention: this.oculesicsController?.getActiveSharedAttentionTarget() ?? undefined,
      });
      for (const [bone, q] of Object.entries(prosodyFrame.boneRotations)) {
        if (!q) continue;
        const base = boneRotations[bone];
        boneRotations[bone] = base ? mulQuat(base, q) : q;
      }
    } else if (this.neuralGestureAdapter) {
      const upperPose = this.neuralGestureAdapter.step(dt, {
        speakingLevel: this.speakingLevel,
        seatedBlend,
      });
      for (const [bone, q] of Object.entries(upperPose.boneRotations)) {
        if (!q) continue;
        const base = boneRotations[bone];
        boneRotations[bone] = base ? mulQuat(base, q) : q;
      }
    }

    const idleSettled =
      oculesicsFrame !== undefined
        ? oculesicsFrame.idleSettled &&
          (prosodyFrame ? prosodyFrame.idleSettled : true) &&
          !this.activeClip &&
          !this.gestureKind &&
          this.speakingLevel <= 0.01
        : undefined;
    const recommendedRenderHz: 0 | 60 | undefined =
      idleSettled !== undefined ? (idleSettled ? 0 : 60) : undefined;

    return {
      clipActive: Boolean(this.activeClip),
      clipBlendWeight: Number(clipBlendWeight.toFixed(4)),
      boneRotations,
      hipsOffset,
      expressions,
      headYawDeg: Number(clamp(this.headYaw.value, -this.maxHeadYawDeg, this.maxHeadYawDeg).toFixed(2)),
      headPitchDeg: Number(
        clamp(this.headPitch.value, -this.maxHeadPitchDeg, this.maxHeadPitchDeg).toFixed(2),
      ),
      eyeYawDeg: Number(
        clamp(
          oculesicsFrame ? this.eyeYaw.value + oculesicsFrame.eyeYawDeg : this.eyeYaw.value,
          -this.maxEyeYawDeg,
          this.maxEyeYawDeg,
        ).toFixed(2),
      ),
      eyePitchDeg: Number(
        clamp(
          oculesicsFrame ? this.eyePitch.value + oculesicsFrame.eyePitchDeg : this.eyePitch.value,
          -this.maxEyePitchDeg,
          this.maxEyePitchDeg,
        ).toFixed(2),
      ),
      spineYawDeg: Number(
        clamp(this.spineYaw.value, -this.maxSpineYawDeg, this.maxSpineYawDeg).toFixed(2),
      ),
      spinePitchDeg: Number(
        clamp(this.spinePitch.value, -this.maxSpinePitchDeg, this.maxSpinePitchDeg).toFixed(2),
      ),
      eyebrowRaise: blendedCue.eyebrowRaise,
      headTiltDeg: blendedCue.headTiltDeg,
      musicSwayDeg: Number(musicYaw.toFixed(2)),
      touchSquishDeg: Number(this.touchSquish.value.toFixed(2)),
      breathPhase,
      seatedBlend: Number(seatedBlend.toFixed(4)),
      edgePeekBlend: Number(edgePeekBlend.toFixed(4)),
      saccadeYawDeg: Number(
        (oculesicsFrame ? oculesicsFrame.microSaccadeYawDeg : this.saccadeYaw.value).toFixed(2),
      ),
      saccadePitchDeg: Number(
        (oculesicsFrame ? oculesicsFrame.microSaccadePitchDeg : this.saccadePitch.value).toFixed(2),
      ),
      microBlendshapes: companionMod.microBlendshapes,
      ...(oculesicsFrame ? { oculesics: oculesicsFrame } : {}),
      ...(prosodyFrame ? { prosodyChoreography: prosodyFrame } : {}),
      ...(idleSettled !== undefined ? { idleSettled } : {}),
      ...(recommendedRenderHz !== undefined ? { recommendedRenderHz } : {}),
      ...(this.lastAudioClockMs !== null ? { avSync: this.avSyncTracker.getTelemetry() } : {}),
    };
  }
}

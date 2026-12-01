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

/**
 * Standalone Procedural Animation, Clip Crossfader & Damped-Spring Look-At Controller.
 *
 * Designed without DOM/Babylon coupling so it can layer `.vrma` clips, breathing,
 * idle weight shifting, 3-tier critically damped eye -> head -> spine look-at IK,
 * tactile head-pat/poke reactions, music-reactive sway, and real-time vocal expression
 * cues cleanly in unit tests and inside `stage.ts`.
 */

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

    const music = this.musicFrame;
    const musicYaw = music ? music.swayYawDeg : 0;
    const musicRoll = music ? music.swayRollDeg : 0;
    const musicBounceY = music ? music.bounceOffsetY : 0;
    const musicNod = music ? music.headNodDeg : 0;

    const energy = blendedCue.postureEnergy;
    const breathPhase = this.elapsedSec * 1.45 * (0.85 + 0.15 * energy);
    const breathSin = Math.sin(breathPhase);
    const weightShiftX = Math.sin(this.elapsedSec * 0.42) * 0.014 * energy;
    const weightShiftY = Math.abs(Math.sin(breathPhase * 0.5)) * 0.006 * energy + musicBounceY;
    const eyeQuat = eulerDegToQuat(this.eyePitch.value, this.eyeYaw.value, 0);

    const boneRotations: Record<string, QuatTuple> = {
      hips: eulerDegToQuat(0, Math.sin(this.elapsedSec * 0.42) * 1.8 + musicYaw * 0.35, musicRoll * 0.35),
      spine: eulerDegToQuat(
        breathSin * 1.6 + this.spinePitch.value * 0.5,
        this.spineYaw.value * 0.55 + musicYaw * 0.5,
        musicRoll * 0.45,
      ),
      chest: eulerDegToQuat(
        breathSin * 2.1 + this.spinePitch.value * 0.5,
        this.spineYaw.value * 0.45 + musicYaw * 0.45,
        musicRoll * 0.4,
      ),
      neck: eulerDegToQuat(
        this.headPitch.value * 0.35 + blendedCue.nod * 6 + this.touchSquish.value * 0.35 + musicNod * 0.35,
        this.headYaw.value * 0.35,
        blendedCue.headTiltDeg * 0.35 + this.touchSquish.value * 0.25,
      ),
      head: eulerDegToQuat(
        this.headPitch.value * 0.65 + blendedCue.nod * 10 + this.touchSquish.value * 0.65 + musicNod * 0.65,
        this.headYaw.value * 0.65 + blendedCue.shake * 14,
        blendedCue.headTiltDeg * 0.65 + this.touchSquish.value * 0.4 + musicRoll * 0.3,
      ),
      leftEye: eyeQuat,
      rightEye: eyeQuat,
    };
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
          bone === "head" || bone === "neck"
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
      eyeYawDeg: Number(clamp(this.eyeYaw.value, -this.maxEyeYawDeg, this.maxEyeYawDeg).toFixed(2)),
      eyePitchDeg: Number(
        clamp(this.eyePitch.value, -this.maxEyePitchDeg, this.maxEyePitchDeg).toFixed(2),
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
    };
  }
}

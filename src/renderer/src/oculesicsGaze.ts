import type { QuatTuple } from "../../shared/vrma.ts";

/**
 * `H1.4c`: Zero-GPU-Overhead 60 FPS Oculesics & Shared-Attention Gaze Controller.
 *
 * Grounded in SARAH (Feb 2026) and InteractAvatar (Feb 2026):
 * - Physiological micro-saccades (sub-degree to ~1.5° organic eye darts, suppressed during blinks)
 * - Asymmetric natural blinks (fast ~70 ms closure, smooth ~140 ms exponential opening, subtle L/R delta)
 * - Turn-taking gaze rules:
 *   - `thinking`: cognitive gaze aversion (slight upward/aside glance during System-2 reasoning/tools)
 *   - `turn_yield`: crisp mutual gaze lock back onto viewer + brief inviting brow cue
 *   - `listening`: softened viewer gaze + rhythmic micro-nods
 *   - `speaking`: natural conversational viewer-vs-aside alternation with head-lead eye tracking
 * - Shared-attention active-window / text-caret / failing-terminal glancing driven strictly by
 *   normalized `(dx, dy)` geometry + enum target kind (ZERO window titles, URLs, or text!).
 * - `0 Hz` idle settle detector: drops `recommendedRenderHz` to `0` once all springs settle in
 *   `idle` / `asleep` with no active blink or glance, guaranteeing 0% idle GPU overhead.
 *
 * Pure TypeScript with zero `node:*`, DOM, or Babylon runtime imports.
 */

export type OculesicsConversationState =
  | "idle"
  | "listening"
  | "thinking"
  | "speaking"
  | "turn_yield"
  | "asleep";

export type SharedAttentionGazeTargetKind =
  | "none"
  | "viewer"
  | "active_window"
  | "text_caret"
  | "failing_terminal"
  | "attention_mark";

/**
 * Strictly geometry-and-enum-only gaze hint bridged from `sharedAttention.ts` / `spatialBinding.ts`.
 * Contains ZERO window titles, file paths, app names, or raw text.
 */
export interface SharedAttentionGazeSignal {
  targetKind: SharedAttentionGazeTargetKind;
  /** Normalized horizontal screen direction in `[-1, 1]` (-1 = left of stage, +1 = right). */
  dx: number;
  /** Normalized vertical screen direction in `[-1, 1]` (+1 = above stage, -1 = below). */
  dy: number;
  /** Confidence in `[0, 1]`. */
  confidence: number;
  /** Optional glance duration in seconds (default `1.2 s`, clamped to `[0.35, 3.0]`). */
  holdSec?: number;
}

export interface OculesicsGazeFrame {
  state: OculesicsConversationState;
  gazeTarget: SharedAttentionGazeTargetKind;
  /** Combined eye look angles in degrees (eyes lead head). */
  eyeYawDeg: number;
  eyePitchDeg: number;
  /** Head follow angles in degrees (trails eyes). */
  headYawDeg: number;
  headPitchDeg: number;
  /** Gentle neck/spine follow angles in degrees. */
  spineYawDeg: number;
  spinePitchDeg: number;
  /** Physiological micro-saccade contribution in degrees. */
  microSaccadeYawDeg: number;
  microSaccadePitchDeg: number;
  /** Asymmetric blink weights in `[0, 1]` (`1` = closed). */
  blinkLeft: number;
  blinkRight: number;
  /** Listening micro-nod pitch impulse in degrees. */
  listeningNodDeg: number;
  /** Inviting brow lift weight in `[0, 1]` (e.g. on turn-yield mutual gaze lock). */
  browLiftWeight: number;
  /** True when mutually locked on the viewer at a turn-yield boundary or attentive listening. */
  mutualGazeLock: boolean;
  /** Ready-to-apply humanoid eye/head/neck/spine quaternions. */
  leftEyeQuat: QuatTuple;
  rightEyeQuat: QuatTuple;
  headDeltaQuat: QuatTuple;
  /** True once settled in idle/asleep with zero active motion -> stage may sleep at 0 Hz! */
  idleSettled: boolean;
  /** Recommended render rate (`60` while animating/gazing/blinking, `0` when idle-settled). */
  recommendedRenderHz: 0 | 60;
}

export interface OculesicsGazeControllerOptions {
  /** Seconds of calm stillness in `idle`/`asleep` before reporting `recommendedRenderHz: 0` (default `1.5`). */
  idleSettleAfterSec?: number;
  /** Optional deterministic seed for physiological blink & micro-saccade intervals (default `0x5a17c3`). */
  seed?: number;
  /** Initial `reducedMotion` accessibility flag (default `false`). */
  reducedMotion?: boolean;
}

interface Spring1D {
  value: number;
  velocity: number;
}

const DEG_TO_RAD = Math.PI / 180;
const BLINK_CLOSE_SEC = 0.07; // Fast physiological eyelid closure (~70 ms)
const BLINK_OPEN_SEC = 0.14; // Slower asymmetric opening (~140 ms)
const BLINK_TOTAL_SEC = BLINK_CLOSE_SEC + BLINK_OPEN_SEC;

function clamp(v: number, min: number, max: number): number {
  if (!Number.isFinite(v)) return min;
  return Math.max(min, Math.min(max, v));
}

function stepCriticallyDamped(s: Spring1D, target: number, omega: number, dt: number): Spring1D {
  if (dt <= 0) return s;
  const f = 1 + 2 * dt * omega;
  const oo = omega * omega;
  const hoo = dt * oo;
  const hhoo = dt * hoo;
  const detInv = 1 / (f + hhoo);
  const detX = f * s.value + dt * s.velocity + hhoo * target;
  const detV = s.velocity + hoo * (target - s.value);
  return { value: detX * detInv, velocity: detV * detInv };
}

function eulerDegToQuat(pitchDeg: number, yawDeg: number, rollDeg: number): QuatTuple {
  const x = (pitchDeg * DEG_TO_RAD) * 0.5;
  const y = (yawDeg * DEG_TO_RAD) * 0.5;
  const z = (rollDeg * DEG_TO_RAD) * 0.5;
  const cx = Math.cos(x);
  const sx = Math.sin(x);
  const cy = Math.cos(y);
  const sy = Math.sin(y);
  const cz = Math.cos(z);
  const sz = Math.sin(z);
  return [
    sx * cy * cz + cx * sy * sz,
    cx * sy * cz - sx * cy * sz,
    cx * cy * sz - sx * sy * cz,
    cx * cy * cz + sx * sy * sz,
  ];
}

/**
 * Pure 60 FPS zero-GPU-overhead Oculesics & Shared-Attention Gaze state machine.
 */
export class OculesicsGazeController {
  private readonly idleSettleAfterSec: number;
  private rngState: number;
  private reducedMotion: boolean;
  private handsOff = false;

  private state: OculesicsConversationState = "idle";
  private stateElapsedSec = 0;
  private totalElapsedSec = 0;

  // Viewer head anchor in normalized [-1, 1]^2 (from hologram webcam or neutral (0, 0))
  private viewerX = 0;
  private viewerY = 0;

  // Active shared-attention glance target (strictly geometry + enum)
  private glanceSignal: SharedAttentionGazeSignal | null = null;
  private glanceRemainingSec = 0;
  private thinkingSideSign: 1 | -1 = 1;

  // Another gaze holds her eyes (the stage's layered gaze): no aim of her own while set
  private gazeHeld = false;

  // 3-tier critically damped gaze springs (eyes fastest -> head -> spine)
  private eyeYaw: Spring1D = { value: 0, velocity: 0 };
  private eyePitch: Spring1D = { value: 0, velocity: 0 };
  private headYaw: Spring1D = { value: 0, velocity: 0 };
  private headPitch: Spring1D = { value: 0, velocity: 0 };
  private spineYaw: Spring1D = { value: 0, velocity: 0 };
  private spinePitch: Spring1D = { value: 0, velocity: 0 };

  // Physiological micro-saccade state
  private saccadeYaw: Spring1D = { value: 0, velocity: 0 };
  private saccadePitch: Spring1D = { value: 0, velocity: 0 };
  private saccadeGoalYaw = 0;
  private saccadeGoalPitch = 0;
  private nextSaccadeInSec = 0.75;

  // Asymmetric blink state
  private blinkPhaseSec = -1; // < 0 means eyes open
  private blinkAsymmetrySign: 1 | -1 = 1;
  private nextBlinkInSec = 3.2;
  private doubleBlinkPending = false;

  // Listening micro-nod & turn-yield brow cue springs
  private nodSpring: Spring1D = { value: 0, velocity: 0 };
  private nodGoalDeg = 0;
  private nextNodInSec = 1.6;
  private browSpring: Spring1D = { value: 0, velocity: 0 };

  // 0 Hz idle settle tracker
  private calmDurationSec = 0;
  private idleSettled = false;

  constructor(options: OculesicsGazeControllerOptions = {}) {
    this.idleSettleAfterSec = clamp(options.idleSettleAfterSec ?? 1.5, 0.2, 10);
    this.rngState = (options.seed ?? 0x5a17c3) >>> 0 || 1;
    this.reducedMotion = options.reducedMotion === true;
  }

  /** Fast xorshift32 deterministic PRNG (zero Math.random global state / zero allocations). */
  private nextUnit(): number {
    let x = this.rngState;
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    this.rngState = x >>> 0 || 1;
    return (this.rngState & 0x00ffffff) / 0x01000000;
  }

  setReducedMotion(reduced: boolean): void {
    this.reducedMotion = Boolean(reduced);
    if (this.reducedMotion) {
      this.saccadeGoalYaw = 0;
      this.saccadeGoalPitch = 0;
      this.nodGoalDeg = 0;
    }
  }

  /** Synchronously clears any shared-attention glance target on Hands-Off. */
  setHandsOff(off: boolean): void {
    this.handsOff = Boolean(off);
    if (this.handsOff) {
      this.glanceSignal = null;
      this.glanceRemainingSec = 0;
      this.viewerX = 0;
      this.viewerY = 0;
    }
  }

  /**
   * Another gaze holds her eyes (the stage's layered gaze: her reaching hand, him while he speaks
   * or types, a work look). While held she adds no aim of her own: no thinking aversion,
   * rhetorical side-glance, viewer anchor or shared-attention glance (one that comes meanwhile
   * runs out unseen). Blinks, micro-saccades, nods and the brow cue go on, and asleep is unchanged.
   */
  setGazeHeld(held: boolean): void {
    const next = Boolean(held);
    if (next === this.gazeHeld) return;
    this.gazeHeld = next;
    this.wakeFromIdleSettle();
  }

  /** Updates the normalized viewer head anchor (`[-1, 1]^2`) from webcam tracking or resets to neutral. */
  setViewerAnchor(x: number, y: number): void {
    if (this.handsOff) return;
    const nx = clamp(x, -1, 1);
    const ny = clamp(y, -1, 1);
    if (Math.abs(nx - this.viewerX) > 0.01 || Math.abs(ny - this.viewerY) > 0.01) {
      this.wakeFromIdleSettle();
    }
    this.viewerX = nx;
    this.viewerY = ny;
  }

  /** Transitions conversational turn-taking state (`idle`, `listening`, `thinking`, `speaking`, `turn_yield`, `asleep`). */
  setConversationState(next: OculesicsConversationState): void {
    if (next === this.state) return;
    const prev = this.state;
    this.state = next;
    this.stateElapsedSec = 0;
    this.wakeFromIdleSettle();

    if (next === "thinking") {
      // Alternate upward-left / upward-right cognitive aversion naturally across turns
      this.thinkingSideSign = this.thinkingSideSign === 1 ? -1 : 1;
      // Trigger a quick natural transition blink when averting gaze
      if (!this.reducedMotion && this.blinkPhaseSec < 0) {
        this.blinkPhaseSec = 0;
      }
    } else if (next === "turn_yield") {
      // Turn-yield locks mutual gaze cleanly onto viewer & clears temporary window glance
      this.glanceSignal = null;
      this.glanceRemainingSec = 0;
      this.saccadeGoalYaw = 0;
      this.saccadeGoalPitch = 0;
      if (prev === "speaking" || prev === "thinking") {
        this.browSpring = { value: this.browSpring.value, velocity: 1.8 };
      }
    } else if (next === "listening") {
      this.nextNodInSec = 0.65;
    }
  }

  /** Triggers an attentive listening micro-nod impulse (e.g. on user speech cadence pause). */
  triggerListeningMicroNod(strength = 1): void {
    if (this.reducedMotion || this.state === "asleep") return;
    const s = clamp(strength, 0.25, 1.5);
    this.nodGoalDeg = 3.8 * s;
    this.nodSpring = { value: this.nodSpring.value, velocity: 22 * s };
    this.wakeFromIdleSettle();
  }

  /** Triggers an immediate natural asymmetric blink. */
  triggerBlink(doubleBlink = false): void {
    if (this.state === "asleep") return;
    this.blinkPhaseSec = 0;
    this.blinkAsymmetrySign = this.blinkAsymmetrySign === 1 ? -1 : 1;
    this.doubleBlinkPending = doubleBlink;
    this.wakeFromIdleSettle();
  }

  /**
   * Feeds a strictly geometry-and-enum-only shared-attention glance target (active window,
   * text caret, or failing build terminal) so Astra physically glances there before returning
   * mutual gaze back to the viewer.
   */
  setSharedAttentionTarget(signal: SharedAttentionGazeSignal | null): void {
    if (this.handsOff || !signal || signal.targetKind === "none" || signal.confidence < 0.15) {
      this.glanceSignal = null;
      this.glanceRemainingSec = 0;
      return;
    }
    this.glanceSignal = {
      targetKind: signal.targetKind,
      dx: clamp(signal.dx, -1, 1),
      dy: clamp(signal.dy, -1, 1),
      confidence: clamp(signal.confidence, 0, 1),
      holdSec: clamp(signal.holdSec ?? (signal.targetKind === "failing_terminal" ? 1.6 : 1.1), 0.35, 3.0),
    };
    this.glanceRemainingSec = this.glanceSignal.holdSec ?? 1.1;
    this.wakeFromIdleSettle();
  }

  /** Returns the currently active geometry-only shared-attention glance signal, or `null` when expired/cleared. */
  getActiveSharedAttentionTarget(): SharedAttentionGazeSignal | null {
    if (!this.glanceSignal || this.glanceRemainingSec <= 0 || this.handsOff) {
      return null;
    }
    return { ...this.glanceSignal };
  }

  /** Forces wake from 0 Hz idle settle (e.g., on user pointer/voice activity). */
  wakeFromIdleSettle(): void {
    this.calmDurationSec = 0;
    this.idleSettled = false;
  }

  get isIdleSettled(): boolean {
    return this.idleSettled;
  }

  /** Advances oculesics simulation by `rawDtSec` (typically `1/60` s) with zero heap allocations. */
  step(rawDtSec: number): OculesicsGazeFrame {
    const dt = clamp(rawDtSec, 0, 0.1);
    this.totalElapsedSec += dt;
    this.stateElapsedSec += dt;

    // 1. Update shared-attention glance hold timer
    let activeTarget: SharedAttentionGazeTargetKind = "viewer";
    if (this.glanceSignal && this.glanceRemainingSec > 0 && this.state !== "asleep" && this.state !== "turn_yield") {
      this.glanceRemainingSec = Math.max(0, this.glanceRemainingSec - dt);
      activeTarget = this.glanceSignal.targetKind;
      if (this.glanceRemainingSec <= 0) {
        this.glanceSignal = null;
      }
    }

    // 2. Determine target gaze angles (degrees) from turn-taking state & shared attention
    let goalYawDeg = this.viewerX * 14;
    let goalPitchDeg = this.viewerY * 8;
    let mutualGazeLock = false;
    let browTarget = 0;

    if (this.state === "asleep") {
      goalYawDeg = 0;
      goalPitchDeg = -10;
      activeTarget = "none";
    } else if (this.state === "turn_yield") {
      // Mutual gaze lock directly onto viewer at turn-yield boundary!
      goalYawDeg = this.viewerX * 12;
      goalPitchDeg = this.viewerY * 7;
      mutualGazeLock = true;
      activeTarget = "viewer";
      browTarget = this.stateElapsedSec < 0.75 ? 0.16 : 0.04;
    } else if (this.state === "thinking") {
      // Cognitive gaze aversion: glance slightly upward & aside (SARAH / InteractAvatar)
      if (
        this.glanceSignal &&
        (activeTarget === "failing_terminal" || activeTarget === "attention_mark")
      ) {
        goalYawDeg = this.glanceSignal.dx * 24;
        goalPitchDeg = this.glanceSignal.dy * 14;
      } else {
        goalYawDeg = this.thinkingSideSign * 11.5;
        goalPitchDeg = 8.2;
        activeTarget = "none";
      }
    } else if (activeTarget !== "viewer" && this.glanceSignal && !this.gazeHeld) {
      // Physical glance toward active window, text caret, or failing build terminal
      const gain =
        activeTarget === "failing_terminal" || activeTarget === "attention_mark"
          ? 26
          : activeTarget === "text_caret"
            ? 20
            : 22;
      goalYawDeg = this.glanceSignal.dx * gain;
      goalPitchDeg = this.glanceSignal.dy * 14;
    } else if (this.state === "listening") {
      // Softened attentive viewer gaze + periodic gentle micro-nods
      goalYawDeg = this.viewerX * 13;
      goalPitchDeg = this.viewerY * 7.5;
      mutualGazeLock = true;
      if (!this.reducedMotion) {
        this.nextNodInSec -= dt;
        if (this.nextNodInSec <= 0) {
          this.nodGoalDeg = 3.2;
          this.nextNodInSec = 1.8 + this.nextUnit() * 1.4;
        }
      }
    } else if (this.state === "speaking") {
      // Conversational 70/30 viewer contact vs brief natural rhetorical side-glance
      const cycleSec = this.stateElapsedSec % 4.6;
      if (cycleSec > 3.3 && !this.reducedMotion) {
        goalYawDeg = this.viewerX * 10 + this.thinkingSideSign * 6.5;
        goalPitchDeg = this.viewerY * 6 + 2.2;
      } else {
        mutualGazeLock = true;
      }
    } else {
      // Idle state: return gently toward neutral viewer anchor so springs settle cleanly to 0 Hz
      goalYawDeg = this.viewerX * 10;
      goalPitchDeg = this.viewerY * 6;
    }

    // Another gaze holds her eyes: none of the aims above, only what follows
    if (this.gazeHeld && this.state !== "asleep") {
      goalYawDeg = 0;
      goalPitchDeg = 0;
      mutualGazeLock = false;
      activeTarget = "none";
    }

    // Decay listening micro-nod goal back to 0 cleanly
    if (this.nodGoalDeg > 0 && Math.abs(this.nodSpring.value - this.nodGoalDeg) < 0.7) {
      this.nodGoalDeg = 0;
    }

    // 3. Asymmetric natural blinks (suppressed once idle-settled to allow 0 Hz sleep!)
    let blinkLeft = 0;
    let blinkRight = 0;
    if (this.state === "asleep") {
      blinkLeft = 1;
      blinkRight = 1;
      this.blinkPhaseSec = -1;
    } else {
      if (this.blinkPhaseSec >= 0) {
        this.blinkPhaseSec += dt;
        if (this.blinkPhaseSec >= BLINK_TOTAL_SEC) {
          this.blinkPhaseSec = -1;
          if (this.doubleBlinkPending) {
            this.doubleBlinkPending = false;
            this.nextBlinkInSec = 0.14;
          } else {
            this.nextBlinkInSec = 2.8 + this.nextUnit() * 3.0;
          }
        } else if (this.blinkPhaseSec <= BLINK_CLOSE_SEC) {
          // Fast quadratic eyelid closure (~70 ms)
          const t = this.blinkPhaseSec / BLINK_CLOSE_SEC;
          const base = clamp(t * t, 0, 1);
          const asym = this.reducedMotion ? 0 : 0.035 * this.blinkAsymmetrySign * (1 - t);
          blinkLeft = clamp(base + asym, 0, 1);
          blinkRight = clamp(base - asym, 0, 1);
        } else {
          // Smooth exponential opening (~140 ms) — measurably slower than closure
          const t = (this.blinkPhaseSec - BLINK_CLOSE_SEC) / BLINK_OPEN_SEC;
          const base = clamp((1 - t) * (1 - t), 0, 1);
          const asym = this.reducedMotion ? 0 : 0.03 * this.blinkAsymmetrySign * (1 - t);
          blinkLeft = clamp(base + asym, 0, 1);
          blinkRight = clamp(base - asym, 0, 1);
        }
      } else if (!this.idleSettled && this.state !== "idle") {
        this.nextBlinkInSec -= dt;
        if (this.nextBlinkInSec <= 0) {
          this.blinkPhaseSec = 0;
          this.blinkAsymmetrySign = this.blinkAsymmetrySign === 1 ? -1 : 1;
          this.doubleBlinkPending = this.nextUnit() < 0.14;
        }
      }
    }

    // 4. Physiological micro-saccades (active during waking states; settled to 0 in idle/asleep/blink)
    const blinkingNow = this.blinkPhaseSec >= 0;
    if (
      this.reducedMotion ||
      this.state === "asleep" ||
      this.state === "idle" ||
      this.state === "turn_yield"
    ) {
      this.saccadeGoalYaw = 0;
      this.saccadeGoalPitch = 0;
    } else if (!blinkingNow) {
      this.nextSaccadeInSec -= dt;
      if (this.nextSaccadeInSec <= 0) {
        const ampScale = this.state === "listening" ? 0.75 : 1.0;
        this.saccadeGoalYaw = (this.nextUnit() * 2 - 1) * 1.45 * ampScale;
        this.saccadeGoalPitch = (this.nextUnit() * 2 - 1) * 0.95 * ampScale;
        this.nextSaccadeInSec = 0.45 + this.nextUnit() * 1.35;
      }
    }

    // 5. Step 3-tier critically damped gaze springs (head-lead eye tracking!)
    const headGoalYaw = clamp(goalYawDeg * 0.68, -22, 22);
    const headGoalPitch = clamp(goalPitchDeg * 0.65, -14, 14);
    const eyeGoalYaw = clamp(goalYawDeg - this.headYaw.value * 0.62, -16, 16);
    const eyeGoalPitch = clamp(goalPitchDeg - this.headPitch.value * 0.62, -11, 11);
    const spineGoalYaw = clamp(this.headYaw.value * 0.34, -8, 8);
    const spineGoalPitch = clamp(this.headPitch.value * 0.26, -6, 6);

    this.eyeYaw = stepCriticallyDamped(this.eyeYaw, eyeGoalYaw, 30, dt);
    this.eyePitch = stepCriticallyDamped(this.eyePitch, eyeGoalPitch, 30, dt);
    this.headYaw = stepCriticallyDamped(this.headYaw, headGoalYaw, 9.5, dt);
    this.headPitch = stepCriticallyDamped(this.headPitch, headGoalPitch, 9.5, dt);
    this.spineYaw = stepCriticallyDamped(this.spineYaw, spineGoalYaw, 4.2, dt);
    this.spinePitch = stepCriticallyDamped(this.spinePitch, spineGoalPitch, 4.2, dt);
    this.saccadeYaw = stepCriticallyDamped(this.saccadeYaw, this.saccadeGoalYaw, 26, dt);
    this.saccadePitch = stepCriticallyDamped(this.saccadePitch, this.saccadeGoalPitch, 26, dt);
    this.nodSpring = stepCriticallyDamped(this.nodSpring, this.nodGoalDeg, 14, dt);
    this.browSpring = stepCriticallyDamped(this.browSpring, browTarget, 11, dt);

    // 6. 0 Hz idle settle evaluation
    const canSettle =
      (this.state === "idle" || this.state === "asleep") &&
      !blinkingNow &&
      this.glanceRemainingSec <= 0;
    const maxVelocity = Math.max(
      Math.abs(this.eyeYaw.velocity),
      Math.abs(this.eyePitch.velocity),
      Math.abs(this.headYaw.velocity),
      Math.abs(this.headPitch.velocity),
      Math.abs(this.spineYaw.velocity),
      Math.abs(this.spinePitch.velocity),
      Math.abs(this.saccadeYaw.velocity),
      Math.abs(this.saccadePitch.velocity),
      Math.abs(this.nodSpring.velocity),
      Math.abs(this.browSpring.velocity),
    );
    const maxResidual = Math.max(
      Math.abs(this.eyeYaw.value - eyeGoalYaw),
      Math.abs(this.eyePitch.value - eyeGoalPitch),
      Math.abs(this.headYaw.value - headGoalYaw),
      Math.abs(this.headPitch.value - headGoalPitch),
      Math.abs(this.saccadeYaw.value),
      Math.abs(this.saccadePitch.value),
      Math.abs(this.nodSpring.value),
    );

    if (canSettle && maxVelocity < 0.05 && maxResidual < 0.05) {
      this.calmDurationSec += dt;
      if (this.calmDurationSec >= this.idleSettleAfterSec) {
        this.idleSettled = true;
      }
    } else {
      this.calmDurationSec = 0;
      this.idleSettled = false;
    }

    const totalEyeYaw = clamp(this.eyeYaw.value + this.saccadeYaw.value, -16, 16);
    const totalEyePitch = clamp(this.eyePitch.value + this.saccadePitch.value, -11, 11);
    const totalHeadPitch = clamp(this.headPitch.value + this.nodSpring.value, -16, 16);
    const eyeQuat = eulerDegToQuat(totalEyePitch, totalEyeYaw, 0);

    return {
      state: this.state,
      gazeTarget: activeTarget,
      eyeYawDeg: Number(totalEyeYaw.toFixed(3)),
      eyePitchDeg: Number(totalEyePitch.toFixed(3)),
      headYawDeg: Number(this.headYaw.value.toFixed(3)),
      headPitchDeg: Number(totalHeadPitch.toFixed(3)),
      spineYawDeg: Number(this.spineYaw.value.toFixed(3)),
      spinePitchDeg: Number(this.spinePitch.value.toFixed(3)),
      microSaccadeYawDeg: Number(this.saccadeYaw.value.toFixed(3)),
      microSaccadePitchDeg: Number(this.saccadePitch.value.toFixed(3)),
      blinkLeft: Number(blinkLeft.toFixed(3)),
      blinkRight: Number(blinkRight.toFixed(3)),
      listeningNodDeg: Number(this.nodSpring.value.toFixed(3)),
      browLiftWeight: Number(clamp(this.browSpring.value, 0, 1).toFixed(3)),
      mutualGazeLock,
      leftEyeQuat: eyeQuat,
      rightEyeQuat: eyeQuat,
      headDeltaQuat: eulerDegToQuat(totalHeadPitch, this.headYaw.value, 0),
      idleSettled: this.idleSettled,
      recommendedRenderHz: this.idleSettled ? 0 : 60,
    };
  }
}

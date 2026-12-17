/**
 * Her flight between windows, and the work she does when she gets there, as pure numbers.
 *
 * The desktop app flies her compact window to the window she works in and tells the renderer
 * which phase she is in (`stage:work-presence`). This module turns a phase, her window's spring
 * velocity (`PerchTelemetry.velocity`, px/s) and the time spent in the phase into pose terms the
 * stage adds to its procedural sums: a crouch-and-lift take-off, a lean and yaw into the motion
 * with feet trailing and arms back (on the way there and, RB31, on the way home), a soft landing,
 * a small perk with the "done" nod, the arms that hold a datapad or type, and (under reduced
 * motion) a fade out and in instead of flying there.
 *
 * No Babylon, DOM or Electron: the stage applies the numbers to bones. Sign conventions: a
 * positive pitch leans her forward, a positive roll or yaw tilts or turns her toward screen
 * right, a positive leg trail swings her feet back, positive arms-back sweeps her arms behind
 * her, and a positive lift raises her up the screen in canvas px.
 */

import type { WindowLayout } from "../../shared/ipc.ts";
import type {
  StageAnchor,
  StageWorkPresence,
  WorkPresencePhase,
  WorkTargetKind,
} from "../../shared/workPresence.ts";

export interface TravelPoseInput {
  phase: WorkPresencePhase;
  velocity: { x: number; y: number };
  secondsInPhase: number;
  reducedMotion: boolean;
}

export interface TravelPose {
  hipsPitchDeg: number;
  hipsRollDeg: number;
  upperPitchDeg: number;
  bodyYawDeg: number;
  legTrailDeg: number;
  armsBackDeg: number;
  liftPx: number;
  opacity: number;
}

/** The take-off: a crouch, then up into her hover. */
export const TRAVEL_TAKEOFF_SEC = 0.25;
/** The landing settle at `arrive`. */
export const TRAVEL_LANDING_SEC = 0.3;
/** Reduced motion: how long she takes to fade out at take-off and in at landing. */
export const TRAVEL_FADE_SEC = 0.15;
/** Her lean is full at this window speed. */
export const TRAVEL_FULL_SPEED_PX_S = 1200;
/** Below this window speed she is still: the perch spring's own settle speed (windowPerching.ts). */
const STILL_PX_S = 4;
const PITCH_MAX_DEG = 18;
const ROLL_MAX_DEG = 12;
const YAW_MAX_DEG = 20;
const UPPER_PITCH_MAX_DEG = 6;
const LEG_TRAIL_MAX_DEG = 22;
const ARMS_BACK_MAX_DEG = 26;
const HOVER_PX = 10;
/** Share of the take-off spent crouching before she lifts. */
const CROUCH_SHARE = 0.4;
const CROUCH_PX = 6;
const CROUCH_PITCH_DEG = 10;
const LANDING_DIP_PX = 4;
const LANDING_PITCH_DEG = 6;
/** The "done" perk lasts as long as the shared `perk` gesture (src/shared/gestures.ts). */
const DONE_SEC = 0.7;
const DONE_PERK_DEG = 5;

export const TRAVEL_REST: Readonly<TravelPose> = Object.freeze({
  hipsPitchDeg: 0,
  hipsRollDeg: 0,
  upperPitchDeg: 0,
  bodyYawDeg: 0,
  legTrailDeg: 0,
  armsBackDeg: 0,
  liftPx: 0,
  opacity: 1,
});

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

function finiteOr(value: number, fallback: number): number {
  return Number.isFinite(value) ? value : fallback;
}

function easeOut(p: number): number {
  return 1 - (1 - p) * (1 - p);
}

function smoothstep(p: number): number {
  return p * p * (3 - 2 * p);
}

function rest(opacity = 1): TravelPose {
  return { ...TRAVEL_REST, opacity };
}

function isMoving(velocity: { x: number; y: number }): boolean {
  return Math.hypot(finiteOr(velocity.x, 0), finiteOr(velocity.y, 0)) >= STILL_PX_S;
}

/** The lean into her motion, with feet trailing and arms back: all of it scales with speed. */
function cruise(velocity: { x: number; y: number }): TravelPose {
  if (!isMoving(velocity)) return rest();
  const vx = finiteOr(velocity.x, 0);
  const lean = Math.min(1, Math.hypot(vx, finiteOr(velocity.y, 0)) / TRAVEL_FULL_SPEED_PX_S);
  const toward = clamp(vx / TRAVEL_FULL_SPEED_PX_S, -1, 1);
  return {
    hipsPitchDeg: PITCH_MAX_DEG * lean,
    hipsRollDeg: ROLL_MAX_DEG * toward,
    upperPitchDeg: UPPER_PITCH_MAX_DEG * lean,
    bodyYawDeg: YAW_MAX_DEG * toward,
    legTrailDeg: LEG_TRAIL_MAX_DEG * lean,
    armsBackDeg: ARMS_BACK_MAX_DEG * lean,
    liftPx: 0,
    opacity: 1,
  };
}

function flight(seconds: number, velocity: { x: number; y: number }): TravelPose {
  const pose = cruise(velocity);
  const u = clamp(seconds / TRAVEL_TAKEOFF_SEC, 0, 1);
  const crouch = u < CROUCH_SHARE ? Math.sin((u / CROUCH_SHARE) * Math.PI) : 0;
  const rise = u <= CROUCH_SHARE ? 0 : easeOut((u - CROUCH_SHARE) / (1 - CROUCH_SHARE));
  pose.hipsPitchDeg += CROUCH_PITCH_DEG * crouch;
  pose.liftPx = HOVER_PX * rise - CROUCH_PX * crouch;
  return pose;
}

function landing(seconds: number): TravelPose {
  const u = seconds / TRAVEL_LANDING_SEC;
  if (u >= 1) return rest();
  const give = Math.sin(u * Math.PI);
  return {
    ...rest(),
    hipsPitchDeg: LANDING_PITCH_DEG * give,
    liftPx: HOVER_PX * (1 - smoothstep(u)) - LANDING_DIP_PX * give,
  };
}

function perk(seconds: number): TravelPose {
  const u = seconds / DONE_SEC;
  if (u <= 0 || u >= 1) return rest();
  const bell = Math.sin(u * Math.PI);
  return { ...rest(), upperPitchDeg: -DONE_PERK_DEG * bell };
}

/**
 * Her flight pose for one moment of one phase. Every phase without a flight is at rest. `return`
 * (RB31) is the flight home: only the cruise, from her window's velocity, with no take-off, no
 * lift and no fade (no cue comes at landing to fade her back in), at rest once her window stops.
 */
export function computeTravelPose(input: TravelPoseInput): TravelPose {
  const seconds = Math.max(0, finiteOr(input.secondsInPhase, 0));
  const { phase } = input;
  if (input.reducedMotion) {
    if (phase === "travel") return rest(1 - clamp(seconds / TRAVEL_FADE_SEC, 0, 1));
    if (phase === "arrive") return rest(clamp(seconds / TRAVEL_FADE_SEC, 0, 1));
    return rest();
  }
  if (phase === "travel") return flight(seconds, input.velocity);
  if (phase === "return") return cruise(input.velocity);
  if (phase === "arrive") return landing(seconds);
  if (phase === "done") return perk(seconds);
  return rest();
}

export interface ArmTurn {
  yawDeg: number;
  pitchDeg: number;
  rollDeg: number;
}

/** Turns added to the stage's own arm pose; `headPitchDeg` > 0 looks down. */
export interface WorkArmsPose {
  leftArm: ArmTurn;
  leftElbow: ArmTurn;
  rightArm: ArmTurn;
  rightElbow: ArmTurn;
  headPitchDeg: number;
}

/**
 * Her right side's turns for each pose, in the stage's arm convention (a negative yaw brings her
 * right upper arm and forearm forward, a negative roll raises the arm). Her left side mirrors them.
 */
const PAD_HOLD = {
  arm: { yawDeg: -38, pitchDeg: 0, rollDeg: 16 },
  elbow: { yawDeg: -72, pitchDeg: 0, rollDeg: -24 },
  headPitchDeg: 9,
} as const;
const TYPE_HOLD = {
  arm: { yawDeg: -30, pitchDeg: 0, rollDeg: 10 },
  elbow: { yawDeg: -58, pitchDeg: 0, rollDeg: -12 },
  headPitchDeg: 6,
} as const;
/** One finger tapping the datapad: a small beat of her right forearm. */
const PAD_TAP_DEG = 4;
const PAD_TAP_HZ = 2.2;
/** Typing: both forearms, alternating. */
const TYPE_TAP_DEG = 5;
const TYPE_TAP_HZ = 3.4;
/** Typing, she turns a little toward the window she types into. */
const TYPE_TURN_DEG = 14;

/** `+ 0` turns a negative zero into zero, so a still arm compares equal to no turn at all. */
function scaled(turn: ArmTurn, w: number, mirror: boolean): ArmTurn {
  const flip = mirror ? -1 : 1;
  return {
    yawDeg: turn.yawDeg * w * flip + 0,
    pitchDeg: turn.pitchDeg * w + 0,
    rollDeg: turn.rollDeg * w * flip + 0,
  };
}

function added(a: ArmTurn, b: ArmTurn): ArmTurn {
  return {
    yawDeg: a.yawDeg + b.yawDeg,
    pitchDeg: a.pitchDeg + b.pitchDeg,
    rollDeg: a.rollDeg + b.rollDeg,
  };
}

/**
 * Her arms while she works where she is: `pad` (0..1) holds the datapad at her chest with both
 * hands and taps it; `typing` (0..1) brings her forearms forward and types, hands alternating.
 * Reduced motion keeps the holds and drops the tapping.
 */
export function computeWorkArms(input: {
  pad: number;
  typing: number;
  seconds: number;
  reducedMotion: boolean;
}): WorkArmsPose {
  const pad = clamp(finiteOr(input.pad, 0), 0, 1);
  const typing = clamp(finiteOr(input.typing, 0), 0, 1);
  const t = finiteOr(input.seconds, 0);
  const moving = input.reducedMotion ? 0 : 1;
  const padTap = Math.sin(t * PAD_TAP_HZ * 2 * Math.PI) * PAD_TAP_DEG * pad * moving;
  const typeTap = Math.sin(t * TYPE_TAP_HZ * 2 * Math.PI) * TYPE_TAP_DEG * typing * moving;
  const rightArm = added(scaled(PAD_HOLD.arm, pad, false), scaled(TYPE_HOLD.arm, typing, false));
  const rightElbow = added(
    scaled(PAD_HOLD.elbow, pad, false),
    scaled(TYPE_HOLD.elbow, typing, false),
  );
  const leftElbow = scaled(rightElbow, 1, true);
  // Her right forearm taps the pad. Typing beats both, alternating: on mirrored arms the same
  // change of yaw lifts one hand as the other comes down.
  rightElbow.yawDeg += padTap + typeTap;
  leftElbow.yawDeg += typeTap;
  return {
    leftArm: scaled(rightArm, 1, true),
    leftElbow,
    rightArm,
    rightElbow,
    headPitchDeg: PAD_HOLD.headPitchDeg * pad + TYPE_HOLD.headPitchDeg * typing,
  };
}

/** Which datapad or typing pose a work cue asks for. */
function workWanted(phase: WorkPresencePhase, kind: WorkTargetKind | null): "pad" | "type" | null {
  if (phase !== "work") return null;
  if (kind === "datapad") return "pad";
  return kind === "type" ? "type" : null;
}

/** How long a phase keeps her moving after its cue, whatever the velocity. */
function phaseSpan(phase: WorkPresencePhase): number {
  if (phase === "arrive") return Math.max(TRAVEL_LANDING_SEC, TRAVEL_FADE_SEC);
  return phase === "done" ? DONE_SEC : 0;
}

/** Datapad and typing blend in over this long, and out over `WORK_BLEND_OUT_SEC`. */
const WORK_BLEND_IN_SEC = 0.35;
const WORK_BLEND_OUT_SEC = 0.3;
/** A phase change hands her pose over to the new phase's over this long, so nothing jumps. */
const HANDOVER_SEC = 0.25;

export interface TravelFrame {
  pose: TravelPose;
  arms: WorkArmsPose;
  /** Datapad hold, 0..1. */
  pad: number;
  /** Typing, 0..1. */
  typing: number;
  /** Her turn toward the window she types into; positive toward screen right. */
  turnDeg: number;
}

const NO_WORK_ARMS: WorkArmsPose = computeWorkArms({
  pad: 0,
  typing: 0,
  seconds: 0,
  reducedMotion: true,
});

export const TRAVEL_IDLE_FRAME: Readonly<TravelFrame> = Object.freeze({
  pose: TRAVEL_REST,
  arms: NO_WORK_ARMS,
  pad: 0,
  typing: 0,
  turnDeg: 0,
});

const POSE_KEYS = [
  "hipsPitchDeg",
  "hipsRollDeg",
  "upperPitchDeg",
  "bodyYawDeg",
  "legTrailDeg",
  "armsBackDeg",
  "liftPx",
] as const;

function ramp(current: number, target: number, dt: number): number {
  const span = target > current ? WORK_BLEND_IN_SEC : WORK_BLEND_OUT_SEC;
  const step = dt / span;
  return target > current ? Math.min(target, current + step) : Math.max(target, current - step);
}

/**
 * The flight and work state across frames: which phase she is in and for how long, a hand-over at
 * each phase change (the pose she was in fades into the new phase's over 0.25 s, so a flight cut
 * short by `home` never snaps), the reduced-motion fade moving only at its own pace (a hop cut
 * short fades back from where it got to), and the datapad and typing blends. `active` is false
 * whenever nothing of hers is moving, so the stage does no work at rest.
 */
export class TravelChoreography {
  private phase: WorkPresencePhase = "home";
  private kind: WorkTargetKind | null = null;
  private side: StageWorkPresence["side"] = "right";
  private seconds = 0;
  private pose: TravelPose = rest();
  /** What the pose was above the new phase's start when the phase changed; fades to nothing. */
  private handover: TravelPose = rest(0);
  private velocity = { x: 0, y: 0 };
  private reducedMotion = false;
  private pad = 0;
  private typing = 0;
  private workSeconds = 0;

  /** A new cue. Repeating the phase (a second travel while she flies) keeps its clock. */
  cue(msg: Pick<StageWorkPresence, "phase" | "kind" | "side">): void {
    this.kind = msg.kind;
    this.side = msg.side;
    if (msg.phase === this.phase) return;
    this.phase = msg.phase;
    this.seconds = 0;
    const start = this.target();
    const handover = rest(0);
    for (const key of POSE_KEYS) handover[key] = this.pose[key] - start[key];
    this.handover = handover;
  }

  /** Her window's velocity as it changes (px/s): on the way home it alone wakes her lean. */
  observe(velocity: { x: number; y: number }): void {
    this.velocity = { x: velocity.x, y: velocity.y };
  }

  get active(): boolean {
    if (this.phase === "travel" || workWanted(this.phase, this.kind) !== null) return true;
    if (this.phase === "return" && isMoving(this.velocity)) return true;
    if (this.seconds < phaseSpan(this.phase)) return true;
    if (this.pad > 0 || this.typing > 0 || this.pose.opacity < 1) return true;
    const handingOver = this.seconds < HANDOVER_SEC;
    return POSE_KEYS.some(
      (key) => this.pose[key] !== 0 || (handingOver && this.handover[key] !== 0),
    );
  }

  step(
    dt: number,
    input: { velocity: { x: number; y: number }; reducedMotion: boolean },
  ): TravelFrame {
    const step = clamp(finiteOr(dt, 0), 0, 0.1);
    this.seconds += step;
    this.velocity = { x: input.velocity.x, y: input.velocity.y };
    this.reducedMotion = input.reducedMotion;
    const target = this.target();
    const fading = 1 - smoothstep(clamp(this.seconds / HANDOVER_SEC, 0, 1));
    const pose = { ...this.pose };
    for (const key of POSE_KEYS) pose[key] = target[key] + this.handover[key] * fading + 0;
    // The fade runs computeTravelPose's ramps from wherever it is: out at its own pace while she
    // takes off under reduced motion, back in otherwise, so a hop cut short never flickers.
    const fadeStep = step / TRAVEL_FADE_SEC;
    pose.opacity =
      input.reducedMotion && this.phase === "travel"
        ? Math.max(0, pose.opacity - fadeStep)
        : Math.min(1, pose.opacity + fadeStep);
    this.pose = pose;
    const wanted = workWanted(this.phase, this.kind);
    this.pad = ramp(this.pad, wanted === "pad" ? 1 : 0, step);
    this.typing = ramp(this.typing, wanted === "type" ? 1 : 0, step);
    this.workSeconds = this.pad > 0 || this.typing > 0 ? this.workSeconds + step : 0;
    const arms = computeWorkArms({
      pad: this.pad,
      typing: this.typing,
      seconds: this.workSeconds,
      reducedMotion: input.reducedMotion,
    });
    const turnDeg = TYPE_TURN_DEG * this.typing * (this.side === "left" ? -1 : 1) + 0;
    return { pose: { ...pose }, arms, pad: this.pad, typing: this.typing, turnDeg };
  }

  reset(): void {
    this.phase = "home";
    this.kind = null;
    this.side = "right";
    this.seconds = 0;
    this.pose = rest();
    this.handover = rest(0);
    this.velocity = { x: 0, y: 0 };
    this.pad = 0;
    this.typing = 0;
    this.workSeconds = 0;
  }

  private target(): TravelPose {
    return computeTravelPose({
      phase: this.phase,
      velocity: this.velocity,
      secondsInPhase: this.seconds,
      reducedMotion: this.reducedMotion,
    });
  }
}

/**
 * RB21: she is away (compact window, balloon held) from a visit's first cue, which carries a
 * `targetId`, until `done`, `return` or `home`. Work shown where she stands carries no `targetId`
 * and leaves it as it was.
 */
export function awayAfterCue(
  away: boolean,
  cue: Pick<StageWorkPresence, "phase" | "targetId">,
): boolean {
  if (cue.phase === "done" || cue.phase === "return" || cue.phase === "home") return false;
  return cue.targetId !== null ? true : away;
}

/** RB46: the renderer opens her folded balloon above her by this long after `return` at most. */
export const BALLOON_FOLD_CAP_MS = 4000;

/**
 * RB45: whether her balloon is wanted below her after a cue. A visit's cue (non-null `targetId`)
 * says so with `balloonBelow`, `home` wants it above, and every other cue leaves it as it was.
 */
export function balloonBelowAfterCue(
  wanted: boolean,
  cue: Pick<StageWorkPresence, "phase" | "targetId" | "balloonBelow">,
): boolean {
  if (cue.targetId !== null) return cue.balloonBelow === true;
  return cue.phase === "home" ? false : wanted;
}

/**
 * RB45: the side her body is drawn on follows what is wanted only while her window is really
 * compact, where the top and the bottom of it are the same place; otherwise it waits.
 */
export function balloonBelowNow(applied: boolean, wanted: boolean, compact: boolean): boolean {
  return compact ? wanted : applied;
}

/**
 * RB46: what a cue, or the renderer's own cap, does to her balloon's fold for the flight home
 * after a visit with it below her: it starts at `return` when the balloon opens below her, a new
 * visit's cue calls it off, and `home` or the cap lets her balloon open above her.
 */
export type BalloonFold = "start" | "release" | "cancel" | "keep";

export function balloonFoldStep(
  folding: boolean,
  belowApplied: boolean,
  event: Pick<StageWorkPresence, "phase" | "targetId"> | "cap",
): BalloonFold {
  if (event === "cap") return folding ? "release" : "keep";
  if (event.targetId !== null) return folding ? "cancel" : "keep";
  if (event.phase === "return") return belowApplied ? "start" : "keep";
  if (event.phase === "home") return folding ? "release" : "keep";
  return "keep";
}

/**
 * RB52: the corner her window keeps as it resizes. Its top-right while her body is drawn at the
 * top and still wanted there; once she is wanted home, its bottom-right, where the app puts her
 * home, so a window that shrinks there never leaves her above it. I2: only the way home (`home`,
 * a pause) changes corner. While she is away, a new visit's shrink keeps the corner her body is
 * drawn at, and she changes side once the window is compact.
 */
export function stageAnchorFor(
  belowApplied: boolean,
  belowWanted: boolean,
  workingAway: boolean,
): StageAnchor {
  return belowApplied && (belowWanted || workingAway) ? "top" : "bottom";
}

/** RB52: what her window, about to be sized, needs from her balloon's fold. */
export interface BalloonFoldWindow {
  folding: boolean;
  belowApplied: boolean;
  belowWanted: boolean;
  /** The size her window was last asked to be. */
  layout: WindowLayout | null;
  /** A question waits, or the ask box or the log is open: her window grows for it. */
  opensWindow: boolean;
  balloonOpen: boolean;
  /** From a visit's first cue until `done`, `return` or `home` (RB21). */
  workingAway: boolean;
}

/**
 * RB52: a question, the ask box or the log that would grow her compact window during the fold
 * ends the fold first, so her body is back at the bottom before the window grows about it. At
 * home with her body still drawn atop a grown window that only her balloon keeps open, the
 * balloon folds, so the window shrinks about its bottom (her home) and it opens above her after.
 * I2: not while she is away; a new visit's shrink is not the way home.
 */
export function balloonFoldForWindow(w: BalloonFoldWindow): "start" | "release" | "keep" {
  if (w.folding) return w.layout === "compact" && w.opensWindow ? "release" : "keep";
  const grown = w.layout === "balloon" || w.layout === "log";
  const atopHome = w.belowApplied && !w.belowWanted && !w.workingAway;
  return atopHome && grown && w.balloonOpen && !w.opensWindow ? "start" : "keep";
}

import { describe, expect, it } from "vitest";
import {
  awayAfterCue,
  BALLOON_FOLD_CAP_MS,
  balloonBelowAfterCue,
  balloonBelowNow,
  balloonFoldForWindow,
  balloonFoldStep,
  computeTravelPose,
  computeWorkArms,
  TRAVEL_FADE_SEC,
  TRAVEL_LANDING_SEC,
  TRAVEL_REST,
  TRAVEL_TAKEOFF_SEC,
  TravelChoreography,
  type TravelPose,
  type TravelPoseInput,
  stageAnchorFor,
} from "../src/renderer/src/avatarTravel.ts";
import type { StageWorkPresence, WorkPresencePhase } from "../src/shared/workPresence.ts";

/**
 * Her flight between windows as pure numbers (`src/renderer/src/avatarTravel.ts`): the take-off,
 * the lean into the motion, the landing, the reduced-motion fade, the "done" perk, the datapad
 * and typing arms, and which cues make her "away".
 */

const ANGLES = [
  "hipsPitchDeg",
  "hipsRollDeg",
  "upperPitchDeg",
  "bodyYawDeg",
  "legTrailDeg",
  "armsBackDeg",
] as const;

function pose(patch: Partial<TravelPoseInput>): TravelPose {
  return computeTravelPose({
    phase: "travel",
    velocity: { x: 0, y: 0 },
    secondsInPhase: 1,
    reducedMotion: false,
    ...patch,
  });
}

function expectRest(p: TravelPose): void {
  expect(p).toEqual({ ...TRAVEL_REST });
}

describe("computeTravelPose", () => {
  it("is all zero, fully shown, at home and in every phase without a flight", () => {
    const phases: WorkPresencePhase[] = ["home", "reach", "work", "look"];
    for (const phase of phases) {
      for (const secondsInPhase of [0, 0.1, 0.3, 5]) {
        expectRest(pose({ phase, secondsInPhase, velocity: { x: 900, y: -300 } }));
      }
    }
    expect(TRAVEL_REST.opacity).toBe(1);
    for (const key of ANGLES) expect(TRAVEL_REST[key]).toBe(0);
    expect(TRAVEL_REST.liftPx).toBe(0);
  });

  it("leans toward where she flies: roll and yaw follow the horizontal velocity's sign", () => {
    const right = pose({ velocity: { x: 600, y: 0 } });
    const left = pose({ velocity: { x: -600, y: 0 } });
    expect(right.hipsRollDeg).toBeGreaterThan(0);
    expect(right.bodyYawDeg).toBeGreaterThan(0);
    expect(left.hipsRollDeg).toBeLessThan(0);
    expect(left.bodyYawDeg).toBeLessThan(0);
    expect(left.hipsRollDeg).toBeCloseTo(-right.hipsRollDeg, 9);
    expect(left.bodyYawDeg).toBeCloseTo(-right.bodyYawDeg, 9);
    // Leaning into the flight is forward whichever way she goes, and feet and arms trail.
    for (const p of [left, right]) {
      expect(p.hipsPitchDeg).toBeGreaterThan(0);
      expect(p.legTrailDeg).toBeGreaterThan(0);
      expect(p.armsBackDeg).toBeGreaterThan(0);
    }
    expect(left.hipsPitchDeg).toBeCloseTo(right.hipsPitchDeg, 9);
    // Straight up the screen: a forward lean, no roll or yaw to either side.
    const up = pose({ velocity: { x: 0, y: -600 } });
    expect(up.hipsPitchDeg).toBeGreaterThan(0);
    expect(up.hipsRollDeg).toBe(0);
    expect(up.bodyYawDeg).toBe(0);
  });

  it("leans in proportion to speed and saturates at 1,200 px/s: 18 deg pitch, 12 deg roll", () => {
    const half = pose({ velocity: { x: 600, y: 0 } });
    const full = pose({ velocity: { x: 1200, y: 0 } });
    const double = pose({ velocity: { x: 2400, y: 0 } });
    expect(full.hipsPitchDeg).toBeCloseTo(18, 9);
    expect(full.hipsRollDeg).toBeCloseTo(12, 9);
    expect(half.hipsPitchDeg).toBeCloseTo(9, 9);
    expect(half.hipsRollDeg).toBeCloseTo(6, 9);
    expect(double).toEqual(full);
    expect(pose({ velocity: { x: -5000, y: 0 } }).hipsRollDeg).toBeCloseTo(-12, 9);
    // A diagonal at full speed: the whole lean, the roll from the sideways part only.
    const diagonal = pose({ velocity: { x: 720, y: 960 } });
    expect(diagonal.hipsPitchDeg).toBeCloseTo(18, 9);
    expect(diagonal.hipsRollDeg).toBeCloseTo(12 * (720 / 1200), 9);
  });

  it("crouches, then lifts into her hover over the 0.25 s take-off", () => {
    const at = (s: number): TravelPose => pose({ secondsInPhase: s });
    expect(at(0).liftPx).toBe(0);
    expect(at(0.05).liftPx).toBeLessThan(0);
    expect(at(0.05).hipsPitchDeg).toBeGreaterThan(0);
    const hover = at(TRAVEL_TAKEOFF_SEC).liftPx;
    expect(hover).toBeGreaterThan(0);
    expect(at(0.15).liftPx).toBeGreaterThan(0);
    expect(at(0.15).liftPx).toBeLessThan(hover);
    expect(at(2).liftPx).toBe(hover);
    // After the take-off, standing still in the air, she does not lean.
    expect(at(2).hipsPitchDeg).toBe(0);
  });

  it("flies home leaning into the motion as she cruises there, with no take-off, lift or fade (RB31)", () => {
    const home = (patch: Partial<TravelPoseInput>): TravelPose =>
      pose({ phase: "return", velocity: { x: 800, y: 0 }, ...patch });
    const cruising = pose({ velocity: { x: 800, y: 0 }, secondsInPhase: 2 });
    for (const secondsInPhase of [0, 0.05, 0.1, 0.2, 2]) {
      const p = home({ secondsInPhase });
      // No crouch at the start: the same lean as cruising there, from the first moment.
      for (const key of ANGLES) expect(p[key]).toBeCloseTo(cruising[key], 9);
      expect(p.liftPx).toBe(0);
      expect(p.opacity).toBe(1);
    }
    // Toward screen right: forward, rolled and turned right, feet and arms trailing.
    const right = home({});
    expect(right.hipsPitchDeg).toBeCloseTo(18 * (800 / 1200), 9);
    expect(right.hipsRollDeg).toBeCloseTo(12 * (800 / 1200), 9);
    expect(right.bodyYawDeg).toBeGreaterThan(0);
    expect(right.legTrailDeg).toBeGreaterThan(0);
    expect(right.armsBackDeg).toBeGreaterThan(0);
    const left = home({ velocity: { x: -800, y: 0 } });
    expect(left.hipsPitchDeg).toBeCloseTo(right.hipsPitchDeg, 9);
    expect(left.hipsRollDeg).toBeCloseTo(-right.hipsRollDeg, 9);
    expect(left.bodyYawDeg).toBeCloseTo(-right.bodyYawDeg, 9);
  });

  it("is at rest on the way home once her window stops, and stays shown under reduced motion", () => {
    expectRest(pose({ phase: "return", velocity: { x: 0, y: 0 } }));
    // Below the perch spring's own settle speed (4 px/s) her window counts as still.
    expectRest(pose({ phase: "return", velocity: { x: 3, y: -2 } }));
    for (const secondsInPhase of [0, 0.05, 0.15, 1]) {
      const reduced = { phase: "return", secondsInPhase, reducedMotion: true } as const;
      expectRest(pose({ ...reduced, velocity: { x: 800, y: 0 } }));
    }
  });

  it("lands softly and settles to zero by 0.3 s", () => {
    const hover = pose({ secondsInPhase: 2 }).liftPx;
    const land = (s: number): TravelPose => pose({ phase: "arrive", secondsInPhase: s });
    // The landing begins where the flight's hover ends.
    expect(land(0).liftPx).toBeCloseTo(hover, 9);
    const mid = land(TRAVEL_LANDING_SEC / 2);
    expect(Math.abs(mid.liftPx) + Math.abs(mid.hipsPitchDeg)).toBeGreaterThan(0);
    expectRest(land(TRAVEL_LANDING_SEC));
    expectRest(land(1));
  });

  it("does a small perk with the 'done' nod, and is still again after it", () => {
    // Chest up (a negative forward lean); the stage plays the nod.
    const perk = pose({ phase: "done", secondsInPhase: 0.35 });
    expect(perk.upperPitchDeg).toBeLessThan(0);
    expect({ ...perk, upperPitchDeg: 0 }).toEqual({ ...TRAVEL_REST });
    expectRest(pose({ phase: "done", secondsInPhase: 0 }));
    expectRest(pose({ phase: "done", secondsInPhase: 0.7 }));
  });

  it("under reduced motion has no angles at all and fades out at take-off, in at landing", () => {
    for (const phase of ["travel", "arrive", "done"] as const) {
      for (const secondsInPhase of [0, 0.05, 0.2, 2]) {
        const p = pose({
          phase,
          secondsInPhase,
          reducedMotion: true,
          velocity: { x: 1200, y: 400 },
        });
        for (const key of ANGLES) expect(p[key]).toBe(0);
        expect(p.liftPx).toBe(0);
      }
    }
    const fadeOut = (s: number): number => pose({ secondsInPhase: s, reducedMotion: true }).opacity;
    const fadeIn = (s: number): number =>
      pose({ phase: "arrive", secondsInPhase: s, reducedMotion: true }).opacity;
    expect(fadeOut(0)).toBe(1);
    expect(fadeOut(TRAVEL_FADE_SEC / 2)).toBeCloseTo(0.5, 9);
    expect(fadeOut(TRAVEL_FADE_SEC)).toBe(0);
    expect(fadeOut(3)).toBe(0);
    expect(fadeIn(0)).toBe(0);
    expect(fadeIn(TRAVEL_FADE_SEC / 2)).toBeCloseTo(0.5, 9);
    expect(fadeIn(TRAVEL_FADE_SEC)).toBe(1);
    expect(pose({ phase: "home", reducedMotion: true }).opacity).toBe(1);
    // Without reduced motion she never fades.
    for (const phase of ["travel", "arrive"] as const) {
      for (const s of [0, 0.05, 0.15, 1])
        expect(pose({ phase, secondsInPhase: s }).opacity).toBe(1);
    }
  });

  it("treats a velocity or time that is not a number as standing still, never NaN", () => {
    const p = pose({ velocity: { x: Number.NaN, y: Number.POSITIVE_INFINITY }, secondsInPhase: 1 });
    for (const value of Object.values(p)) expect(Number.isFinite(value)).toBe(true);
    expect(p.hipsPitchDeg).toBe(0);
    const q = pose({ secondsInPhase: Number.NaN });
    for (const value of Object.values(q)) expect(Number.isFinite(value)).toBe(true);
  });
});

describe("computeWorkArms", () => {
  it("leaves her arms and head alone when she is not working", () => {
    const arms = computeWorkArms({ pad: 0, typing: 0, seconds: 1.3, reducedMotion: false });
    for (const turn of [arms.leftArm, arms.leftElbow, arms.rightArm, arms.rightElbow]) {
      expect(turn).toEqual({ yawDeg: 0, pitchDeg: 0, rollDeg: 0 });
    }
    expect(arms.headPitchDeg).toBe(0);
  });

  it("holds the datapad with both arms brought forward, mirrored, looking down at it", () => {
    const arms = computeWorkArms({ pad: 1, typing: 0, seconds: 0, reducedMotion: true });
    // Her two arms are mirror images: yaw and roll flip sign from one side to the other.
    expect(arms.leftArm.yawDeg).toBeCloseTo(-arms.rightArm.yawDeg, 9);
    expect(arms.leftArm.rollDeg).toBeCloseTo(-arms.rightArm.rollDeg, 9);
    expect(arms.leftElbow.yawDeg).toBeCloseTo(-arms.rightElbow.yawDeg, 9);
    expect(arms.rightArm.yawDeg).not.toBe(0);
    expect(arms.rightElbow.yawDeg).not.toBe(0);
    expect(arms.headPitchDeg).toBeGreaterThan(0);
    // Half the blend is half the pose.
    const half = computeWorkArms({ pad: 0.5, typing: 0, seconds: 0, reducedMotion: true });
    expect(half.rightArm.yawDeg).toBeCloseTo(arms.rightArm.yawDeg / 2, 9);
  });

  it("taps on the datapad and types with alternating hands, and keeps still under reduced motion", () => {
    const samples = (pad: number, typing: number, reducedMotion: boolean): number[][] =>
      [0, 0.07, 0.13, 0.21, 0.29].map((seconds) => {
        const arms = computeWorkArms({ pad, typing, seconds, reducedMotion });
        return [arms.leftElbow.yawDeg, arms.rightElbow.yawDeg];
      });
    const spread = (values: number[]): number => Math.max(...values) - Math.min(...values);
    const tapping = samples(1, 0, false);
    expect(spread(tapping.map(([, right]) => right ?? 0))).toBeGreaterThan(1);
    const typing = samples(0, 1, false);
    expect(spread(typing.map(([left]) => left ?? 0))).toBeGreaterThan(1);
    expect(spread(typing.map(([, right]) => right ?? 0))).toBeGreaterThan(1);
    // Alternating: while one hand comes down the other goes up (around the held pose).
    const still = computeWorkArms({ pad: 0, typing: 1, seconds: 0, reducedMotion: true });
    const moving = computeWorkArms({ pad: 0, typing: 1, seconds: 0.05, reducedMotion: false });
    const leftTap = moving.leftElbow.yawDeg - still.leftElbow.yawDeg;
    const rightTap = moving.rightElbow.yawDeg - still.rightElbow.yawDeg;
    expect(leftTap).not.toBe(0);
    expect(Math.sign(rightTap)).toBe(Math.sign(leftTap));
    // (Mirrored arms: the same sign of yaw is the opposite motion on the other side.)
    for (const [pad, typingWeight] of [
      [1, 0],
      [0, 1],
    ] as const) {
      const quiet = samples(pad, typingWeight, true);
      expect(spread(quiet.map(([left]) => left ?? 0))).toBe(0);
      expect(spread(quiet.map(([, right]) => right ?? 0))).toBe(0);
    }
  });
});

function cue(phase: WorkPresencePhase, patch: Partial<StageWorkPresence> = {}): StageWorkPresence {
  return {
    phase,
    targetId: null,
    kind: null,
    side: "right",
    handTarget: null,
    modelShiftPx: 0,
    lookDir: null,
    ...patch,
  };
}

const FRAME = 1 / 30;

function run(
  travel: TravelChoreography,
  seconds: number,
  velocity = { x: 0, y: 0 },
  reducedMotion = false,
): ReturnType<TravelChoreography["step"]>[] {
  const out: ReturnType<TravelChoreography["step"]>[] = [];
  for (let t = 0; t < seconds - 1e-9; t += FRAME) {
    if (!travel.active) break;
    out.push(travel.step(FRAME, { velocity, reducedMotion }));
  }
  return out;
}

describe("TravelChoreography", () => {
  it("does nothing at rest, runs through a trip, and is at rest again after she is home", () => {
    const travel = new TravelChoreography();
    expect(travel.active).toBe(false);
    travel.cue(cue("travel", { targetId: "t-1", kind: "press" }));
    expect(travel.active).toBe(true);
    const flight = run(travel, 0.8, { x: 1200, y: 0 });
    const last = flight.at(-1);
    expect(last?.pose.hipsRollDeg).toBeGreaterThan(10);
    expect(last?.pose.liftPx).toBeGreaterThan(0);
    travel.cue(cue("arrive", { targetId: "t-1", kind: "press" }));
    run(travel, 1);
    // A reach is Task 10's: nothing of hers is moving, so she goes quiet.
    travel.cue(cue("reach", { targetId: "t-1", kind: "press" }));
    run(travel, 1);
    expect(travel.active).toBe(false);
    travel.cue(cue("return"));
    run(travel, 1);
    expect(travel.active).toBe(false);
  });

  it("never jumps from one frame to the next, even when a flight is cut short by 'home'", () => {
    const travel = new TravelChoreography();
    travel.cue(cue("travel", { targetId: "t-1", kind: "window" }));
    const before = run(travel, 0.6, { x: -1200, y: 300 });
    travel.cue(cue("home"));
    const after = run(travel, 1.5);
    const lastFlight = before.at(-1);
    expect(lastFlight?.pose.armsBackDeg).toBeGreaterThan(20);
    const frames = lastFlight ? [lastFlight, ...after] : after;
    for (let i = 1; i < frames.length; i += 1) {
      const a = frames[i - 1]?.pose;
      const b = frames[i]?.pose;
      if (!a || !b) continue;
      for (const key of ANGLES) expect(Math.abs(b[key] - a[key])).toBeLessThan(6);
      expect(Math.abs(b.liftPx - a.liftPx)).toBeLessThan(4);
    }
    expect(frames.at(-1)?.pose).toEqual({ ...TRAVEL_REST });
    expect(travel.active).toBe(false);
  });

  it("under reduced motion fades out at a pace, and a hop cut short fades back from where it was", () => {
    const travel = new TravelChoreography();
    travel.cue(cue("travel", { targetId: "t-1", kind: "window" }));
    const out = run(travel, 0.3, { x: 800, y: 0 }, true);
    expect(out.at(-1)?.pose.opacity).toBe(0);
    for (const frame of out) expect(frame.pose.hipsRollDeg).toBe(0);
    travel.cue(cue("arrive", { targetId: "t-1", kind: "window" }));
    const back = run(travel, 0.3, { x: 0, y: 0 }, true);
    expect(back.at(-1)?.pose.opacity).toBe(1);

    // A hop that lands after two frames never drops to nothing.
    travel.cue(cue("travel", { targetId: "t-2", kind: "window" }));
    const hop = run(travel, 2 * FRAME, { x: 0, y: 0 }, true);
    const lowest = hop.at(-1)?.pose.opacity ?? 0;
    expect(lowest).toBeGreaterThan(0.4);
    travel.cue(cue("arrive", { targetId: "t-2", kind: "window" }));
    const landing = run(travel, 0.3, { x: 0, y: 0 }, true);
    for (const frame of landing) expect(frame.pose.opacity).toBeGreaterThanOrEqual(lowest - 1e-9);
    expect(landing.at(-1)?.pose.opacity).toBe(1);
  });

  it("brings the datapad up for datapad work, typing for typed work, and puts both away after", () => {
    const travel = new TravelChoreography();
    travel.cue(cue("work", { kind: "datapad" }));
    const pad = run(travel, 0.6);
    expect(pad.at(-1)?.pad).toBe(1);
    expect(pad.at(-1)?.typing).toBe(0);
    expect(travel.active).toBe(true);
    expect(pad.at(-1)?.turnDeg).toBe(0);
    travel.cue(cue("work", { targetId: "t-3", kind: "type", side: "left" }));
    const typed = run(travel, 0.6);
    expect(typed.at(-1)?.pad).toBe(0);
    expect(typed.at(-1)?.typing).toBe(1);
    // She turns toward the window she types into: screen left here, then screen right.
    expect(typed.at(-1)?.turnDeg).toBeLessThan(0);
    travel.cue(cue("work", { targetId: "t-3", kind: "type", side: "right" }));
    expect(
      travel.step(FRAME, { velocity: { x: 0, y: 0 }, reducedMotion: false }).turnDeg,
    ).toBeGreaterThan(0);
    travel.cue(cue("done"));
    const done = run(travel, 1.5);
    expect(done.at(-1)?.typing).toBe(0);
    expect(done.at(-1)?.pad).toBe(0);
    expect(done.at(-1)?.turnDeg).toBe(0);
    expect(travel.active).toBe(false);
    // Work on anything else (a window, a press) brings no datapad.
    travel.cue(cue("work", { targetId: "t-4", kind: "window" }));
    expect(travel.active).toBe(false);
  });

  it("on the way home wakes to her window's motion, leans with it, and goes quiet once it stops", () => {
    const travel = new TravelChoreography();
    travel.cue(cue("travel", { targetId: "t-1", kind: "window" }));
    run(travel, 0.6, { x: 1200, y: 0 });
    travel.cue(cue("arrive", { targetId: "t-1", kind: "window" }));
    run(travel, 1);
    travel.cue(cue("done"));
    run(travel, 1.5);
    expect(travel.active).toBe(false);
    // `return` comes as the flight home starts, before her window has moved.
    travel.observe({ x: 0, y: 0 });
    travel.cue(cue("return"));
    expect(travel.active).toBe(false);
    travel.observe({ x: -900, y: 0 });
    expect(travel.active).toBe(true);
    // Her window's speed rises, then decays as the spring settles; her lean follows it to zero.
    const speeds = [-900, -1200, -1000, -700, -400, -200, -80, -20, -2, 0];
    const home = speeds.map((x) => {
      travel.observe({ x, y: 0 });
      return travel.step(FRAME, { velocity: { x, y: 0 }, reducedMotion: false }).pose;
    });
    expect(home[1]?.hipsRollDeg).toBeCloseTo(-12, 9);
    expect(home[1]?.hipsPitchDeg).toBeCloseTo(18, 9);
    for (const p of home) {
      expect(p.liftPx).toBe(0);
      expect(p.opacity).toBe(1);
    }
    for (let i = 2; i < home.length; i += 1) {
      expect(home[i]?.hipsPitchDeg ?? 1).toBeLessThanOrEqual(home[i - 1]?.hipsPitchDeg ?? 0);
    }
    expect(home.at(-1)).toEqual({ ...TRAVEL_REST });
    expect(travel.active).toBe(false);
  });

  it("stays shown on the way home under reduced motion: a hop cut short by 'return' fades back in", () => {
    const travel = new TravelChoreography();
    travel.cue(cue("travel", { targetId: "t-1", kind: "window" }));
    expect(run(travel, 0.3, { x: 800, y: 0 }, true).at(-1)?.pose.opacity).toBe(0);
    travel.cue(cue("return"));
    travel.observe({ x: -800, y: 0 });
    const home = run(travel, 0.5, { x: -800, y: 0 }, true);
    expect(home.at(-1)?.pose.opacity).toBe(1);
    for (const frame of home) for (const key of ANGLES) expect(frame.pose[key]).toBe(0);
    travel.observe({ x: 0, y: 0 });
    run(travel, 0.5, { x: 0, y: 0 }, true);
    expect(travel.active).toBe(false);
  });

  it("starts nothing again for a second travel cue while she is already flying", () => {
    const travel = new TravelChoreography();
    travel.cue(cue("travel", { targetId: "t-1", kind: "window" }));
    run(travel, 0.5);
    const hover = travel.step(FRAME, { velocity: { x: 0, y: 0 }, reducedMotion: false }).pose
      .liftPx;
    travel.cue(cue("travel", { targetId: "t-2", kind: "window" }));
    const next = travel.step(FRAME, { velocity: { x: 0, y: 0 }, reducedMotion: false });
    expect(next.pose.liftPx).toBeCloseTo(hover, 6);
  });
});

describe("awayAfterCue (RB21)", () => {
  it("is away from a visit's first cue until done, return or home", () => {
    let away = false;
    away = awayAfterCue(away, cue("travel", { targetId: "t-1", kind: "press" }));
    expect(away).toBe(true);
    for (const phase of ["arrive", "reach", "work", "look"] as const) {
      away = awayAfterCue(away, cue(phase, { targetId: "t-1", kind: "press" }));
      expect(away).toBe(true);
    }
    expect(awayAfterCue(true, cue("done"))).toBe(false);
    expect(awayAfterCue(true, cue("return"))).toBe(false);
    expect(awayAfterCue(true, cue("home"))).toBe(false);
  });

  it("never makes her away for work shown in place (no targetId)", () => {
    expect(awayAfterCue(false, cue("work", { kind: "datapad" }))).toBe(false);
    expect(awayAfterCue(false, cue("look", { kind: "press", lookDir: { dx: 1, dy: 0 } }))).toBe(
      false,
    );
    expect(awayAfterCue(false, cue("done"))).toBe(false);
    // ...and a datapad shown in place mid-visit does not end the visit either.
    expect(awayAfterCue(true, cue("work", { kind: "datapad" }))).toBe(true);
  });
});

describe("her balloon below her at a spot near the top (RB45, RB46)", () => {
  const below = { targetId: "t-1", kind: "press" as const, balloonBelow: true };
  const above = { targetId: "t-2", kind: "press" as const };

  it("wants it below from a below visit's cues, above from any other visit's cues and from home", () => {
    expect(balloonBelowAfterCue(false, cue("travel", below))).toBe(true);
    for (const phase of ["arrive", "reach", "work", "look"] as const) {
      expect(balloonBelowAfterCue(true, cue(phase, below))).toBe(true);
      expect(balloonBelowAfterCue(true, cue(phase, above))).toBe(false);
    }
    expect(balloonBelowAfterCue(true, cue("home"))).toBe(false);
    // `done`, `return` and work shown in place leave it as it was.
    for (const wanted of [true, false]) {
      expect(balloonBelowAfterCue(wanted, cue("done"))).toBe(wanted);
      expect(balloonBelowAfterCue(wanted, cue("return"))).toBe(wanted);
      expect(balloonBelowAfterCue(wanted, cue("work", { kind: "datapad" }))).toBe(wanted);
    }
  });

  it("moves her body to the wanted side only while her window is really compact", () => {
    expect(balloonBelowNow(false, true, true)).toBe(true);
    expect(balloonBelowNow(true, false, true)).toBe(false);
    expect(balloonBelowNow(false, true, false)).toBe(false);
    expect(balloonBelowNow(true, false, false)).toBe(true);
  });

  it("folds her balloon at return only when it opens below her", () => {
    expect(balloonFoldStep(false, true, cue("return"))).toBe("start");
    expect(balloonFoldStep(false, false, cue("return"))).toBe("keep");
    expect(balloonFoldStep(false, true, cue("done"))).toBe("keep");
  });

  it("lets it open above her at home or at the renderer's own 4,000 ms cap", () => {
    expect(BALLOON_FOLD_CAP_MS).toBe(4000);
    expect(balloonFoldStep(true, true, cue("home"))).toBe("release");
    expect(balloonFoldStep(true, true, "cap")).toBe("release");
    // Nothing is folded: nothing to let go of.
    expect(balloonFoldStep(false, true, cue("home"))).toBe("keep");
    expect(balloonFoldStep(false, true, "cap")).toBe("keep");
    // Work shown in place while she flies home keeps it folded.
    expect(balloonFoldStep(true, true, cue("work", { kind: "datapad" }))).toBe("keep");
  });

  it("a new visit's cue during the fold calls it off", () => {
    expect(balloonFoldStep(true, true, cue("travel", above))).toBe("cancel");
    expect(balloonFoldStep(true, true, cue("travel", below))).toBe("cancel");
    expect(balloonFoldStep(false, true, cue("travel", below))).toBe("keep");
  });
});

describe("her window's corner and fold on the way home (RB52)", () => {
  it("keeps her top-right corner only while her body is drawn at the top and wanted there", () => {
    expect(stageAnchorFor(true, true, false)).toBe("top");
    // Home is wanted: the window shrinks about its bottom, where her home is.
    expect(stageAnchorFor(true, false, false)).toBe("bottom");
    // Not drawn at the top yet: the window still keeps the corner her body is at.
    expect(stageAnchorFor(false, true, false)).toBe("bottom");
    expect(stageAnchorFor(false, false, false)).toBe("bottom");
  });

  it("I2: away and drawn at the top, keeps her top-right corner on the shrink for the next visit", () => {
    // A new visit wants her balloon above her: she is not going home, so her body stays put.
    expect(stageAnchorFor(true, false, true)).toBe("top");
    expect(stageAnchorFor(true, true, true)).toBe("top");
    // Drawn at the bottom, away or not: the bottom.
    expect(stageAnchorFor(false, false, true)).toBe("bottom");
    expect(stageAnchorFor(false, true, true)).toBe("bottom");
  });

  const folding = {
    folding: true,
    belowApplied: true,
    belowWanted: true,
    layout: "compact" as const,
    opensWindow: false,
    balloonOpen: false,
    workingAway: false,
  };
  const home = {
    folding: false,
    belowApplied: true,
    belowWanted: false,
    layout: "balloon" as const,
    opensWindow: false,
    balloonOpen: true,
    workingAway: false,
  };

  it("ends the fold when a question, the ask box or the log would grow her compact window", () => {
    expect(balloonFoldForWindow({ ...folding, opensWindow: true })).toBe("release");
    expect(balloonFoldForWindow(folding)).toBe("keep");
    // Already grown (the ask box was open at `return`): the fold keeps her balloon held.
    expect(balloonFoldForWindow({ ...folding, layout: "balloon", opensWindow: true })).toBe("keep");
    expect(balloonFoldForWindow({ ...folding, folding: false, opensWindow: true })).toBe("keep");
  });

  it("folds her balloon at home while only it keeps her body drawn atop a grown window", () => {
    expect(balloonFoldForWindow(home)).toBe("start");
    // A question, the ask box or the log holds her window open: she waits for it to close.
    expect(balloonFoldForWindow({ ...home, opensWindow: true })).toBe("keep");
    // Nothing open: the window shrinks about its bottom without a fold.
    expect(balloonFoldForWindow({ ...home, balloonOpen: false })).toBe("keep");
    // Compact already, or her body is wanted at the top, or drawn at the bottom: no fold.
    expect(balloonFoldForWindow({ ...home, layout: "compact" })).toBe("keep");
    expect(balloonFoldForWindow({ ...home, belowWanted: true })).toBe("keep");
    expect(balloonFoldForWindow({ ...home, belowApplied: false })).toBe("keep");
    expect(balloonFoldForWindow({ ...home, folding: true })).toBe("keep");
  });

  it("I2: does not fold her balloon while she is away: a new visit's shrink is not the way home", () => {
    expect(balloonFoldForWindow({ ...home, workingAway: true })).toBe("keep");
  });
});

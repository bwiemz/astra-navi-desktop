import { Matrix, Quaternion, Vector3 } from "@babylonjs/core/Maths/math.vector";
import { describe, expect, it } from "vitest";
import {
  armForSide,
  AvatarReach,
  blendArmPose,
  canvasToWorldOnPlane,
  clampReachTarget,
  REACH_BLEND_IN_SEC,
  REACH_BLEND_OUT_SEC,
  ReachBlend,
  type ReachBoneKey,
  type ReachRig,
  worldToCanvas,
} from "../src/renderer/src/avatarReach.ts";

const CANVAS = { width: 280, height: 430 };

/** A camera at z = -10 looking down +z, like the stage's own (Babylon is left-handed). */
function viewProjection(): Matrix {
  const view = Matrix.LookAtLH(new Vector3(0, 1.2, -10), new Vector3(0, 1.2, 0), Vector3.Up());
  const projection = Matrix.PerspectiveFovLH(
    (20 * Math.PI) / 180,
    CANVAS.width / CANVAS.height,
    1,
    100,
  );
  return view.multiply(projection);
}

const camera = { getTransformationMatrix: (): Matrix => viewProjection() };

/** Her right arm hanging a little out from her side; rest rotations are identity (like MMD). */
const POSED: Record<ReachBoneKey, Vector3> = {
  rightArm: new Vector3(-0.2, 1.4, 0),
  rightElbow: new Vector3(-0.45, 1.1, 0.02),
  rightHand: new Vector3(-0.6, 0.85, -0.02),
  leftArm: new Vector3(0.2, 1.4, 0),
  leftElbow: new Vector3(0.45, 1.1, 0.02),
  leftHand: new Vector3(0.6, 0.85, -0.02),
  head: new Vector3(0, 1.75, 0),
};
const UPPER_LEN = Vector3.Distance(POSED.rightArm, POSED.rightElbow);
const LOWER_LEN = Vector3.Distance(POSED.rightElbow, POSED.rightHand);

function stubRig(overrides: Partial<Record<ReachBoneKey, Vector3>> = {}): ReachRig {
  const positions: Record<ReachBoneKey, Vector3> = { ...POSED, ...overrides };
  // At rest the arms stand straight out to the sides (a T-pose).
  const rest: Partial<Record<ReachBoneKey, Vector3>> = {
    rightArm: new Vector3(-UPPER_LEN, 0, 0),
    rightElbow: new Vector3(-LOWER_LEN, 0, 0),
    leftArm: new Vector3(UPPER_LEN, 0, 0),
    leftElbow: new Vector3(LOWER_LEN, 0, 0),
  };
  return {
    getBoneWorld: (bone) => ({
      position: positions[bone].clone(),
      rotation: Quaternion.Identity(),
    }),
    getBoneRestDir: (bone) => rest[bone]?.clone() ?? null,
    getModelToWorld: () => Matrix.Identity(),
  };
}

function rotate(q: Quaternion, v: Vector3): Vector3 {
  const out = Vector3.Zero();
  v.rotateByQuaternionToRef(q, out);
  return out;
}

describe("avatar reach: which arm", () => {
  it("reaches a target on the screen's left with her right arm, since she faces the viewer", () => {
    expect(armForSide("left")).toBe("right");
    expect(armForSide("right")).toBe("left");
  });
});

describe("avatar reach: blend weight", () => {
  it("blends in from 0 to 1 over 0.35 s and back out to 0 over 0.3 s", () => {
    expect(REACH_BLEND_IN_SEC).toBe(0.35);
    expect(REACH_BLEND_OUT_SEC).toBe(0.3);
    const blend = new ReachBlend();
    expect(blend.weight).toBe(0);
    blend.blendIn();
    const dt = 1 / 120;
    let t = 0;
    let halfway = -1;
    while (t < REACH_BLEND_IN_SEC) {
      blend.step(dt, false);
      t += dt;
      if (halfway < 0 && t >= REACH_BLEND_IN_SEC / 2) halfway = blend.weight;
    }
    expect(halfway).toBeGreaterThan(0.5);
    expect(halfway).toBeLessThan(1.1);
    expect(blend.weight).toBeCloseTo(1, 6);
    expect(blend.progress).toBe(1);
    blend.step(0.5, false);
    expect(blend.weight).toBe(1);

    blend.blendOut();
    blend.step(REACH_BLEND_OUT_SEC / 2, false);
    expect(blend.weight).toBeGreaterThan(0);
    expect(blend.weight).toBeLessThan(1);
    blend.step(REACH_BLEND_OUT_SEC / 2 + 1e-6, false);
    expect(blend.weight).toBe(0);
    expect(blend.progress).toBe(0);
  });

  it("never goes past 1 under reduced motion", () => {
    const blend = new ReachBlend();
    blend.blendIn();
    let peak = 0;
    let last = 0;
    for (let i = 0; i < 120; i += 1) {
      const w = blend.step(1 / 120, true);
      expect(w).toBeGreaterThanOrEqual(last);
      last = w;
      peak = Math.max(peak, w);
    }
    expect(peak).toBeLessThanOrEqual(1);
    expect(blend.weight).toBe(1);
  });

  it("continues from where it is when interrupted, in either direction, and never snaps", () => {
    const blend = new ReachBlend();
    blend.blendIn();
    blend.step(0.1, false);
    const mid = blend.weight;
    expect(mid).toBeGreaterThan(0);
    blend.blendOut();
    expect(blend.weight).toBe(mid);
    blend.step(1 / 240, false);
    expect(blend.weight).toBeLessThan(mid);
    expect(mid - blend.weight).toBeLessThan(0.05);
    const lower = blend.weight;
    blend.blendIn();
    expect(blend.weight).toBe(lower);
    blend.step(1 / 240, false);
    expect(blend.weight).toBeGreaterThan(lower);
    expect(blend.weight - lower).toBeLessThan(0.05);
  });
});

describe("avatar reach: target clamp and canvas conversion", () => {
  it("keeps the target at least 0.3 of the arm's length from the shoulder", () => {
    const near = clampReachTarget([0, 0, 0], [0.1, 0, 0], 1);
    expect(Math.hypot(...near)).toBeCloseTo(0.3, 9);
    expect(near[0]).toBeGreaterThan(0);
    const onTop = clampReachTarget([1, 2, 3], [1, 2, 3], 2);
    expect(Math.hypot(onTop[0] - 1, onTop[1] - 2, onTop[2] - 3)).toBeCloseTo(0.6, 9);
    expect(clampReachTarget([0, 0, 0], [0.8, 0, 0], 1)).toEqual([0.8, 0, 0]);
    expect(clampReachTarget([0, 0, 0], [5, 0, 0], 1)).toEqual([5, 0, 0]);
  });

  it("turns a canvas point into the world point on a plane facing the camera, and back", () => {
    const vp = viewProjection();
    const world = canvasToWorldOnPlane({ x: 60, y: 300 }, CANVAS, vp, new Vector3(0, 0, 0.4));
    expect(world).not.toBeNull();
    expect(world?.z).toBeCloseTo(0.4, 4);
    const back = world ? worldToCanvas(world, vp, CANVAS) : null;
    expect(back?.x).toBeCloseTo(60, 3);
    expect(back?.y).toBeCloseTo(300, 3);
    expect(canvasToWorldOnPlane({ x: Number.NaN, y: 1 }, CANVAS, vp, Vector3.Zero())).toBeNull();
    expect(
      canvasToWorldOnPlane({ x: 1, y: 1 }, { width: 0, height: 0 }, vp, Vector3.Zero()),
    ).toBeNull();
  });
});

describe("avatar reach: solving the arm", () => {
  it("puts her right wrist on a canvas point on the screen's left", () => {
    const rig = stubRig();
    const vp = viewProjection();
    const shoulderPx = worldToCanvas(new Vector3(-0.2, 1.4, 0), vp, CANVAS);
    if (!shoulderPx) throw new Error("the shoulder did not project");
    const target = { x: shoulderPx.x - 30, y: shoulderPx.y + 25 };
    const reach = new AvatarReach();
    reach.setTarget({ canvas: target, side: "left" });
    const frame = reach.update(1 / 60, { rig, camera, canvasSize: CANVAS, reducedMotion: false });
    expect(frame.arm).toBe("right");
    expect(frame.weight).toBeGreaterThan(0);
    expect(frame.weight).toBeLessThan(1);
    if (!frame.upper || !frame.lower) throw new Error("no arm pose");

    // Forward kinematics with the rig's own conventions (identity rest rotations).
    const shoulder = POSED.rightArm;
    const elbow = shoulder.add(rotate(frame.upper, new Vector3(-1, 0, 0)).scale(UPPER_LEN));
    const forearm = rotate(frame.upper.multiply(frame.lower), new Vector3(-1, 0, 0));
    const wrist = elbow.add(forearm.scale(LOWER_LEN));
    const wristPx = worldToCanvas(wrist, vp, CANVAS);
    expect(wristPx?.x).toBeCloseTo(target.x, 3);
    expect(wristPx?.y).toBeCloseTo(target.y, 3);
    // Her eyes go toward her hand: left and down on the screen.
    expect(frame.gaze?.x).toBeLessThan(0);
    expect(frame.gaze?.y).toBeLessThan(0);

    for (let i = 0; i < 30; i += 1)
      reach.update(1 / 60, { rig, camera, canvasSize: CANVAS, reducedMotion: false });
    expect(reach.readyFraction()).toBe(1);
  });

  it("applies no reach, with no NaN, while the rig's numbers are not usable", () => {
    const good = stubRig();
    const bad = stubRig({ rightElbow: new Vector3(Number.NaN, 1, 0) });
    const zero = stubRig({
      rightArm: Vector3.Zero(),
      rightElbow: Vector3.Zero(),
      rightHand: Vector3.Zero(),
    });
    const reach = new AvatarReach();
    reach.setTarget({ canvas: { x: 40, y: 200 }, side: "left" });
    for (let i = 0; i < 30; i += 1)
      reach.update(1 / 60, { rig: good, camera, canvasSize: CANVAS, reducedMotion: false });
    const held = reach.update(1 / 60, {
      rig: good,
      camera,
      canvasSize: CANVAS,
      reducedMotion: false,
    });
    expect(held.weight).toBe(1);

    const first = reach.update(1 / 60, {
      rig: bad,
      camera,
      canvasSize: CANVAS,
      reducedMotion: false,
    });
    expect(first.weight).toBeLessThan(1);
    for (const q of [first.upper, first.lower]) {
      if (q) expect([q.x, q.y, q.z, q.w].every(Number.isFinite)).toBe(true);
    }
    expect(reach.readyFraction()).toBe(0);
    let frame = first;
    for (let i = 0; i < 30; i += 1) {
      frame = reach.update(1 / 60, { rig: zero, camera, canvasSize: CANVAS, reducedMotion: false });
    }
    expect(frame.weight).toBe(0);
  });

  it("blends toward the IK pose from the gesture pose, only on the reaching arm's bones", () => {
    const gesture = Quaternion.RotationYawPitchRoll(0, 0, 0.6);
    const ik = Quaternion.RotationYawPitchRoll(0.4, 0, -0.2);
    const frame = { arm: "right" as const, upper: ik, lower: ik, weight: 0.5, gaze: null };
    const mid = blendArmPose(frame, "rightArm", gesture);
    const expected = Quaternion.Slerp(gesture, ik, 0.5);
    expect(mid.x).toBeCloseTo(expected.x, 9);
    expect(mid.w).toBeCloseTo(expected.w, 9);
    expect(blendArmPose(frame, "leftArm", gesture)).toBe(gesture);
    expect(blendArmPose(null, "rightArm", gesture)).toBe(gesture);
    expect(blendArmPose({ ...frame, weight: 0 }, "rightElbow", gesture)).toBe(gesture);
  });
});

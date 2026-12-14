import { describe, expect, it } from "vitest";
import {
  quatFromTo,
  quatMul,
  rotateVec,
  solveTwoBoneArm,
  type Quat,
  type Vec3,
} from "../src/shared/armReachIk.ts";

/** Small deterministic PRNG so a failing case reproduces. */
function mulberry32(seed: number): () => number {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const sub = (a: Vec3, b: Vec3): Vec3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const add = (a: Vec3, b: Vec3): Vec3 => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
const scale = (a: Vec3, s: number): Vec3 => [a[0] * s, a[1] * s, a[2] * s];
const dot = (a: Vec3, b: Vec3): number => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const len = (a: Vec3): number => Math.hypot(a[0], a[1], a[2]);
const unit = (a: Vec3): Vec3 => scale(a, 1 / len(a));
const isFinite3 = (a: readonly number[]): boolean => a.every((n) => Number.isFinite(n));

const IDENTITY: Quat = [0, 0, 0, 1];

interface Rig {
  shoulder: Vec3;
  upperLen: number;
  lowerLen: number;
  parentWorldRot: Quat;
  upperRestDir: Vec3;
  lowerRestDir: Vec3;
}

/** Forward kinematics exactly as the renderer applies the solver's output. */
function forward(rig: Rig, upperLocal: Quat, lowerLocal: Quat): { elbow: Vec3; wrist: Vec3 } {
  const upperWorld = quatMul(rig.parentWorldRot, upperLocal);
  const elbow = add(
    rig.shoulder,
    scale(rotateVec(upperWorld, unit(rig.upperRestDir)), rig.upperLen),
  );
  const lowerWorld = quatMul(upperWorld, lowerLocal);
  const wrist = add(elbow, scale(rotateVec(lowerWorld, unit(rig.lowerRestDir)), rig.lowerLen));
  return { elbow, wrist };
}

/** Which side of the shoulder-to-target line the elbow sits on, along the projected pole. */
function poleSide(shoulder: Vec3, target: Vec3, elbow: Vec3, pole: Vec3): number {
  const axis = unit(sub(target, shoulder));
  const rel = sub(elbow, shoulder);
  const off = sub(rel, scale(axis, dot(rel, axis)));
  const projectedPole = sub(pole, scale(axis, dot(pole, axis)));
  return dot(off, projectedPole);
}

function maxReach(upperLen: number, lowerLen: number, minElbowDeg: number): number {
  const bend = (minElbowDeg * Math.PI) / 180;
  return Math.sqrt(
    upperLen * upperLen + lowerLen * lowerLen + 2 * upperLen * lowerLen * Math.cos(bend),
  );
}

describe("solveTwoBoneArm", () => {
  it("reaches 500 seeded reachable targets with the elbow on the pole side", () => {
    const rand = mulberry32(0xa57a);
    const between = (lo: number, hi: number): number => lo + (hi - lo) * rand();
    const randomVec = (): Vec3 => [between(-1, 1), between(-1, 1), between(-1, 1)];
    const randomUnitDir = (): Vec3 => unit(randomVec());
    const randomQuat = (): Quat => {
      const q = [between(-1, 1), between(-1, 1), between(-1, 1), between(-1, 1)];
      const n = Math.hypot(q[0] ?? 0, q[1] ?? 0, q[2] ?? 0, q[3] ?? 0);
      return [(q[0] ?? 0) / n, (q[1] ?? 0) / n, (q[2] ?? 0) / n, (q[3] ?? 0) / n];
    };

    for (let i = 0; i < 500; i += 1) {
      const upperLen = between(0.15, 0.4);
      const lowerLen = between(0.15, 0.4);
      const armLen = upperLen + lowerLen;
      const margin = 0.01 * armLen;
      const lo = Math.abs(upperLen - lowerLen) + margin;
      const hi = maxReach(upperLen, lowerLen, 4) - margin;
      const shoulder = randomVec();
      const target = add(shoulder, scale(randomUnitDir(), between(lo, hi)));
      const pole = randomVec();
      const rig: Rig = {
        shoulder,
        upperLen,
        lowerLen,
        // Half the cases use the identity parent, half a random one.
        parentWorldRot: i % 2 === 0 ? IDENTITY : randomQuat(),
        upperRestDir: scale(randomUnitDir(), between(0.5, 3)),
        lowerRestDir: scale(randomUnitDir(), between(0.5, 3)),
      };

      const out = solveTwoBoneArm({ ...rig, target, pole });

      expect(out.reached, `case ${i}`).toBe(true);
      const fk = forward(rig, out.upperLocal, out.lowerLocal);
      expect(len(sub(fk.wrist, target)), `case ${i} wrist`).toBeLessThan(1e-4 * armLen);
      expect(len(sub(fk.elbow, out.elbow)), `case ${i} elbow fk`).toBeLessThan(1e-4 * armLen);
      expect(len(sub(fk.wrist, out.wrist)), `case ${i} wrist fk`).toBeLessThan(1e-4 * armLen);
      expect(poleSide(shoulder, target, out.elbow, pole), `case ${i} pole`).toBeGreaterThan(0);
    }
  });

  it("never bends the elbow less than the minimum", () => {
    const rig: Rig = {
      shoulder: [0, 0, 0],
      upperLen: 0.3,
      lowerLen: 0.25,
      parentWorldRot: IDENTITY,
      upperRestDir: [0, -1, 0],
      lowerRestDir: [0, -1, 0],
    };
    const out = solveTwoBoneArm({ ...rig, target: [5, 0, 0], pole: [0, -1, 0], minElbowDeg: 20 });
    const upperDir = unit(sub(out.elbow, rig.shoulder));
    const lowerDir = unit(sub(out.wrist, out.elbow));
    const bendDeg = (Math.acos(Math.min(1, dot(upperDir, lowerDir))) * 180) / Math.PI;
    expect(bendDeg).toBeGreaterThanOrEqual(20 - 1e-6);
    expect(len(sub(out.wrist, rig.shoulder))).toBeLessThanOrEqual(0.55 + 1e-9);
  });

  it("points at an unreachable target from the pole side, flagged not reached", () => {
    const rig: Rig = {
      shoulder: [0.1, 1.2, -0.3],
      upperLen: 0.3,
      lowerLen: 0.25,
      parentWorldRot: quatFromTo([0, 1, 0], unit([1, 1, 0.5])),
      upperRestDir: [0, -1, 0],
      lowerRestDir: [0, -1, 0],
    };
    const pole: Vec3 = [0.3, -1, -0.2];
    const target = add(rig.shoulder, [1.5, 0.4, -0.9]);
    const out = solveTwoBoneArm({ ...rig, target, pole });

    expect(out.reached).toBe(false);
    const wristDir = unit(sub(out.wrist, rig.shoulder));
    expect(dot(wristDir, unit(sub(target, rig.shoulder)))).toBeGreaterThan(0.9999);
    expect(len(sub(out.wrist, rig.shoulder))).toBeLessThan(0.55);
    expect(poleSide(rig.shoulder, target, out.elbow, pole)).toBeGreaterThan(0);
    const fk = forward(rig, out.upperLocal, out.lowerLocal);
    expect(len(sub(fk.wrist, out.wrist))).toBeLessThan(1e-4);
    expect(len(sub(fk.elbow, out.elbow))).toBeLessThan(1e-4);
  });

  it("folds as far as it can toward a target closer than the arm can fold", () => {
    const rig: Rig = {
      shoulder: [0, 0, 0],
      upperLen: 0.4,
      lowerLen: 0.2,
      parentWorldRot: IDENTITY,
      upperRestDir: [0, -1, 0],
      lowerRestDir: [0, -1, 0],
    };
    const target: Vec3 = [0.03, 0.04, 0];
    const out = solveTwoBoneArm({ ...rig, target, pole: [0, 0, 1] });

    expect(out.reached).toBe(false);
    expect(isFinite3(out.wrist)).toBe(true);
    expect(dot(unit(out.wrist), unit(target))).toBeGreaterThan(0.9999);
    expect(len(out.wrist)).toBeCloseTo(0.2, 4);
    const fk = forward(rig, out.upperLocal, out.lowerLocal);
    expect(len(sub(fk.wrist, out.wrist))).toBeLessThan(1e-4);
  });

  it("stays finite when the target is at the shoulder", () => {
    for (const lengths of [
      [0.3, 0.25],
      [0.3, 0.3],
    ] as const) {
      const out = solveTwoBoneArm({
        shoulder: [0.2, 1, 0.1],
        target: [0.2, 1, 0.1],
        upperLen: lengths[0],
        lowerLen: lengths[1],
        pole: [0, -1, 0],
        parentWorldRot: IDENTITY,
        upperRestDir: [0, -1, 0],
        lowerRestDir: [0, -1, 0],
      });
      expect(isFinite3(out.upperLocal)).toBe(true);
      expect(isFinite3(out.lowerLocal)).toBe(true);
      expect(isFinite3(out.elbow)).toBe(true);
      expect(isFinite3(out.wrist)).toBe(true);
      // Equal bones can fold the wrist onto the shoulder; unequal ones cannot.
      expect(out.reached).toBe(lengths[0] === lengths[1]);
    }
  });

  it("stays finite and still bends when the pole is parallel or zero", () => {
    const rig: Rig = {
      shoulder: [0, 0, 0],
      upperLen: 0.3,
      lowerLen: 0.25,
      parentWorldRot: IDENTITY,
      upperRestDir: [0, -1, 0],
      lowerRestDir: [0, -1, 0],
    };
    const target: Vec3 = [0.3, 0, 0];
    for (const pole of [
      [1, 0, 0],
      [-2, 0, 0],
      [0, 0, 0],
    ] as const) {
      const out = solveTwoBoneArm({ ...rig, target, pole });
      expect(out.reached).toBe(true);
      expect(isFinite3(out.upperLocal)).toBe(true);
      expect(isFinite3(out.lowerLocal)).toBe(true);
      const fk = forward(rig, out.upperLocal, out.lowerLocal);
      expect(len(sub(fk.wrist, target))).toBeLessThan(1e-4);
      // The elbow is off the reach axis, not collapsed onto it.
      expect(Math.hypot(out.elbow[1], out.elbow[2])).toBeGreaterThan(0.01);
    }
  });
});

describe("quatFromTo", () => {
  it("returns a valid unit rotation for opposite vectors", () => {
    for (const a of [
      [1, 0, 0],
      [0, 1, 0],
      [0, 0, 1],
      [0.3, -0.5, 0.8],
    ] as const) {
      const b: Vec3 = scale(a, -1);
      const q = quatFromTo(a, b);
      expect(Math.hypot(q[0], q[1], q[2], q[3])).toBeCloseTo(1, 9);
      const r = rotateVec(q, unit(a));
      expect(dot(r, unit(b))).toBeGreaterThan(0.999999);
    }
  });

  it("maps non-unit inputs onto each other's direction", () => {
    const q = quatFromTo([0, -3, 0], [2, 0, 0]);
    expect(dot(rotateVec(q, [0, -1, 0]), [1, 0, 0])).toBeGreaterThan(0.999999);
  });
});

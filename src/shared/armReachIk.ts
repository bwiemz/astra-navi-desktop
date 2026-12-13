/**
 * Analytic two-bone (shoulder, elbow, wrist) arm solver. Pure math: world positions in, local
 * bone rotations out. Quaternions are `[x, y, z, w]`, Hamilton convention.
 */
import { invertUnitQuat, multiplyQuats, quatFromUnitVectors, rotateVec3ByQuat } from "./vrm.ts";
import { slerpQuat } from "./vrma.ts";

export type Vec3 = readonly [number, number, number];
export type Quat = readonly [number, number, number, number];

/** Shortest-arc rotation taking direction `a` onto direction `b` (inputs need not be unit). */
export function quatFromTo(a: Vec3, b: Vec3): Quat {
  if (len(a) < EPS || len(b) < EPS) return IDENTITY;
  return quatFromUnitVectors(a, b);
}

/** `a * b`: applies `b` first, then `a`. */
export function quatMul(a: Quat, b: Quat): Quat {
  return multiplyQuats(a, b);
}

export function quatInvert(q: Quat): Quat {
  return invertUnitQuat(q);
}

/** Shortest-arc spherical interpolation, `t` clamped to 0..1. */
export function quatSlerp(a: Quat, b: Quat, t: number): Quat {
  return slerpQuat([a[0], a[1], a[2], a[3]], [b[0], b[1], b[2], b[3]], t);
}

export function rotateVec(q: Quat, v: Vec3): Vec3 {
  return rotateVec3ByQuat(v, q);
}

const EPS = 1e-9;
const IDENTITY: Quat = [0, 0, 0, 1];
const DEFAULT_MIN_ELBOW_DEG = 4;

function dot(a: Vec3, b: Vec3): number {
  return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
}
function len(a: Vec3): number {
  return Math.hypot(a[0], a[1], a[2]);
}
function sub(a: Vec3, b: Vec3): Vec3 {
  return [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
}
function add(a: Vec3, b: Vec3): Vec3 {
  return [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
}
function scale(a: Vec3, s: number): Vec3 {
  return [a[0] * s, a[1] * s, a[2] * s];
}
/** Unit vector, or `fallback` when `a` is (nearly) zero. */
function unitOr(a: Vec3, fallback: Vec3): Vec3 {
  const n = len(a);
  return n < EPS ? fallback : scale(a, 1 / n);
}

/** Unit vector perpendicular to unit `axis`, closest to `hint`; deterministic when degenerate. */
function perpendicularTo(axis: Vec3, hint: Vec3): Vec3 {
  const off = sub(hint, scale(axis, dot(hint, axis)));
  if (len(off) > 1e-6) return scale(off, 1 / len(off));
  const basis: Vec3 = Math.abs(axis[0]) < 0.85 ? [1, 0, 0] : [0, 1, 0];
  const fallback = sub(basis, scale(axis, dot(basis, axis)));
  return scale(fallback, 1 / len(fallback));
}

export interface TwoBoneArmInput {
  shoulder: Vec3;
  target: Vec3;
  upperLen: number;
  lowerLen: number;
  /** World-space direction hint: the elbow bends toward it. */
  pole: Vec3;
  parentWorldRot: Quat;
  /** Shoulder to elbow direction in the parent's space at rest. */
  upperRestDir: Vec3;
  /** Elbow to wrist direction in the upper arm's space at rest. */
  lowerRestDir: Vec3;
  /** Smallest elbow bend (0 = straight) in degrees; default 4. */
  minElbowDeg?: number;
}

export interface TwoBoneArmResult {
  upperLocal: Quat;
  lowerLocal: Quat;
  elbow: Vec3;
  wrist: Vec3;
  reached: boolean;
}

/**
 * Solves the arm so the wrist lands on `target` when it can. Out of reach, the arm points at the
 * target at its greatest allowed length; closer than it can fold, it folds fully toward it. Either
 * way `reached` is false and the elbow stays on the pole side.
 */
export function solveTwoBoneArm(input: TwoBoneArmInput): TwoBoneArmResult {
  const { shoulder, target, upperLen, lowerLen, parentWorldRot } = input;
  const upperRest = unitOr(input.upperRestDir, [0, -1, 0]);
  const lowerRest = unitOr(input.lowerRestDir, [0, -1, 0]);
  const minBend = ((input.minElbowDeg ?? DEFAULT_MIN_ELBOW_DEG) * Math.PI) / 180;

  const minDist = Math.abs(upperLen - lowerLen);
  const maxDist = Math.min(
    Math.sqrt(
      upperLen * upperLen + lowerLen * lowerLen + 2 * upperLen * lowerLen * Math.cos(minBend),
    ),
    (upperLen + lowerLen) * (1 - 1e-6),
  );

  const toTarget = sub(target, shoulder);
  const rawDist = len(toTarget);
  const reached = rawDist >= minDist && rawDist <= maxDist;
  const dist = Math.max(Math.min(rawDist, maxDist), minDist, EPS);

  const poleDir = unitOr(input.pole, [0, -1, 0]);
  const axis = unitOr(toTarget, poleDir);
  const bendDir = perpendicularTo(axis, poleDir);

  // Law of cosines: elbow sits `along` the axis and `out` along the bend direction.
  const along = (upperLen * upperLen - lowerLen * lowerLen + dist * dist) / (2 * dist);
  const out = Math.sqrt(Math.max(0, upperLen * upperLen - along * along));
  const elbow = add(add(shoulder, scale(axis, along)), scale(bendDir, out));
  const wrist = add(shoulder, scale(axis, dist));

  const upperDir = unitOr(sub(elbow, shoulder), axis);
  const lowerDir = unitOr(sub(wrist, elbow), axis);

  const upperWorld = quatFromTo(upperRest, upperDir);
  const upperLocal = quatMul(quatInvert(parentWorldRot), upperWorld);
  const lowerInUpper = rotateVec(quatInvert(upperWorld), lowerDir);
  const lowerLocal = quatFromTo(lowerRest, lowerInUpper);

  return { upperLocal, lowerLocal, elbow, wrist, reached };
}

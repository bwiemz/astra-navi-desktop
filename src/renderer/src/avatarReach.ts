/**
 * Her hand reaching the real spot on screen she is about to act on: a canvas point becomes a
 * world point, a two-bone solve (`src/shared/armReachIk.ts`) turns her arm toward it, and the
 * result is blended over her gesture pose. Geometry only: nothing here logs or keeps anything
 * but numbers.
 *
 * Spaces:
 * - Canvas px are the stage canvas's CSS px, origin top-left (the space the silhouette hit test
 *   projects into with `projectWorldPointToViewport`).
 * - Model space is the rig's own skeleton space (babylon-mmd bone world matrices, or a VRM's
 *   root-local space). It holds no mirror, so rotations compose there; `getModelToWorld` maps it
 *   into the scene (a VRM root mirrors Z, so rotations are never composed in scene space).
 * - Rig frames use the identity-rest view: every bone's frame is identity at rest. A rig whose
 *   bones have rest rotations reports them (`restRotation`) and gets conjugated pose rotations.
 */
import type { Camera } from "@babylonjs/core/Cameras/camera";
import { Matrix, Quaternion, Vector3 } from "@babylonjs/core/Maths/math.vector";
import { solveTwoBoneArm, type Quat, type Vec3 } from "../../shared/armReachIk.ts";

/** A side of the canvas, as the viewer sees it. */
export type ScreenSide = "left" | "right";
/** One of her arms (her own left and right). */
export type ArmSide = "left" | "right";

export const REACH_BLEND_IN_SEC = 0.35;
export const REACH_BLEND_OUT_SEC = 0.3;
/** How far (canvas px) the app may shift her sideways while she reaches. */
export const REACH_SHIFT_MAX_PX = 90;
/** Her hand counts as in place once its blend toward the target is this far along. */
export const REACH_READY_FRACTION = 0.9;
/** The IK target never comes nearer the shoulder than this share of the arm's length. */
export const REACH_MIN_TARGET_FRACTION = 0.3;
/** Ease-out-back strength of the blend in (a settle of about 2%); reduced motion has none. */
const BLEND_OVERSHOOT = 0.8;

export type ReachBoneKey =
  "leftArm" | "rightArm" | "leftElbow" | "rightElbow" | "leftHand" | "rightHand" | "head";

/** A bone's origin now and the frame its pose rotation turns in, both in model space. */
export interface ReachBoneFrame {
  position: Vector3;
  rotation: Quaternion;
  /** The bone's own rest rotation in model space; absent when it is identity (MMD). */
  restRotation?: Quaternion;
}

/** What a rig offers for reaching; every member optional, as on the stage's `Rig`. */
export interface ReachRig {
  getBoneWorld?(bone: ReachBoneKey): ReachBoneFrame | null;
  /** Rest offset to the child arm bone (shoulder to elbow, elbow to wrist), model space. */
  getBoneRestDir?(bone: ReachBoneKey): Vector3 | null;
  getModelToWorld?(): Matrix | null;
}

export interface ReachContext {
  rig: ReachRig;
  camera: Pick<Camera, "getTransformationMatrix">;
  /** Canvas size in CSS px. */
  canvasSize: { width: number; height: number };
  reducedMotion: boolean;
}

export interface ReachFrame {
  arm: ArmSide | null;
  /** Pose rotations for `setBoneRotation` on the upper and lower arm, or null when none. */
  upper: Quaternion | null;
  lower: Quaternion | null;
  /** Blend from the gesture pose (0) to the IK pose (1); may settle a little past 1. */
  weight: number;
  /** Where her eyes go, x right and y up in -1..1 (the cursor-gaze convention). */
  gaze: { x: number; y: number } | null;
}

export interface FingerPose {
  index: number;
  others: number;
  thumb: number;
}

/** Index finger nearly straight, the others relaxed: a hand hovering over a control. */
export const HOVER_HAND_POSE: Readonly<FingerPose> = { index: 0.12, others: 0.5, thumb: 0.35 };

const EMPTY_FRAME: ReachFrame = { arm: null, upper: null, lower: null, weight: 0, gaze: null };

/** She faces the viewer, so a target on the screen's left is reached with her right arm. */
export function armForSide(side: ScreenSide): ArmSide {
  return side === "left" ? "right" : "left";
}

export function armBones(arm: ArmSide): {
  upper: ReachBoneKey;
  lower: ReachBoneKey;
  hand: ReachBoneKey;
} {
  return arm === "left"
    ? { upper: "leftArm", lower: "leftElbow", hand: "leftHand" }
    : { upper: "rightArm", lower: "rightElbow", hand: "rightHand" };
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

function easeOut(p: number): number {
  return 1 - (1 - p) * (1 - p);
}

function easeOutBack(p: number): number {
  const c3 = BLEND_OVERSHOOT + 1;
  return 1 + c3 * (p - 1) ** 3 + BLEND_OVERSHOOT * (p - 1) ** 2;
}

/**
 * The blend weight: 0.35 s in (ease-out), 0.3 s out. Either direction starts from the weight it
 * is at, so an interrupted blend never snaps.
 */
export class ReachBlend {
  private w = 0;
  private from = 0;
  private elapsed = 0;
  private dir: "in" | "out" | "still" = "still";

  get weight(): number {
    return this.w;
  }

  /** How far the blend in is: 1 once held, 0 while blending out or resting at 0. */
  get progress(): number {
    if (this.dir === "in") return Math.min(1, this.elapsed / REACH_BLEND_IN_SEC);
    return this.dir === "still" && this.w >= 1 ? 1 : 0;
  }

  blendIn(): void {
    if (this.dir === "in" || (this.dir === "still" && this.w >= 1)) return;
    this.start("in");
  }

  blendOut(): void {
    if (this.dir === "out" || (this.dir === "still" && this.w <= 0)) return;
    this.start("out");
  }

  /** A frame that could not reach: the weight falls at the blend-out rate, then blends in anew. */
  drop(dt: number): void {
    const wasOut = this.dir === "out";
    this.w = Math.max(0, this.w - dt / REACH_BLEND_OUT_SEC);
    if (wasOut || this.w > 0 || this.dir === "in") this.start(wasOut ? "out" : "in");
  }

  reset(): void {
    this.w = 0;
    this.from = 0;
    this.elapsed = 0;
    this.dir = "still";
  }

  step(dt: number, reducedMotion: boolean): number {
    const safe = Number.isFinite(dt) && dt > 0 ? dt : 0;
    if (this.dir === "in") {
      this.elapsed += safe;
      const p = Math.min(1, this.elapsed / REACH_BLEND_IN_SEC);
      this.w = this.from + (1 - this.from) * (reducedMotion ? easeOut(p) : easeOutBack(p));
      if (p >= 1) this.settle(1);
    } else if (this.dir === "out") {
      this.elapsed += safe;
      const q = Math.min(1, this.elapsed / REACH_BLEND_OUT_SEC);
      this.w = this.from * (1 - q);
      if (q >= 1) this.settle(0);
    }
    return this.w;
  }

  private start(dir: "in" | "out"): void {
    this.dir = dir;
    this.from = this.w;
    this.elapsed = 0;
  }

  private settle(weight: number): void {
    this.w = weight;
    this.dir = "still";
  }
}

function finite(...values: number[]): boolean {
  return values.every(Number.isFinite);
}

function vecFinite(v: Vector3): boolean {
  return finite(v.x, v.y, v.z);
}

function quatFinite(q: Quaternion): boolean {
  return finite(q.x, q.y, q.z, q.w);
}

/** Keeps the target at least `REACH_MIN_TARGET_FRACTION` of the arm away from the shoulder. */
export function clampReachTarget(shoulder: Vec3, target: Vec3, armLength: number): Vec3 {
  const min = REACH_MIN_TARGET_FRACTION * armLength;
  const d: Vec3 = [target[0] - shoulder[0], target[1] - shoulder[1], target[2] - shoulder[2]];
  const len = Math.hypot(d[0], d[1], d[2]);
  if (!(min > 0) || !(len < min)) return target;
  const dir: Vec3 = len > 1e-9 ? [d[0] / len, d[1] / len, d[2] / len] : [0, -1, 0];
  return [shoulder[0] + dir[0] * min, shoulder[1] + dir[1] * min, shoulder[2] + dir[2] * min];
}

function usableCanvas(canvas: { width: number; height: number }): boolean {
  return finite(canvas.width, canvas.height) && canvas.width > 0 && canvas.height > 0;
}

/**
 * The world point under a canvas point, on the plane through `planePoint` that faces the camera.
 * Works with any projection, including the stage's off-axis one; null when it cannot be found.
 */
export function canvasToWorldOnPlane(
  point: { x: number; y: number },
  canvas: { width: number; height: number },
  viewProjection: Matrix,
  planePoint: Vector3,
): Vector3 | null {
  if (!finite(point.x, point.y) || !usableCanvas(canvas) || !vecFinite(planePoint)) return null;
  const det = viewProjection.determinant();
  if (!Number.isFinite(det) || Math.abs(det) < 1e-20) return null;
  const inverse = Matrix.Invert(viewProjection);
  const ndcX = (point.x / canvas.width) * 2 - 1;
  const ndcY = 1 - (point.y / canvas.height) * 2;
  // Two depths inside both NDC depth ranges ([-1, 1] and [0, 1]) give the same ray.
  const near = Vector3.TransformCoordinates(new Vector3(ndcX, ndcY, 0.2), inverse);
  const far = Vector3.TransformCoordinates(new Vector3(ndcX, ndcY, 0.8), inverse);
  const centreNear = Vector3.TransformCoordinates(new Vector3(0, 0, 0.2), inverse);
  const centreFar = Vector3.TransformCoordinates(new Vector3(0, 0, 0.8), inverse);
  const normal = centreFar.subtract(centreNear);
  const ray = far.subtract(near);
  const denom = Vector3.Dot(ray, normal);
  if (!Number.isFinite(denom) || Math.abs(denom) < 1e-12) return null;
  const t = Vector3.Dot(planePoint.subtract(near), normal) / denom;
  const out = near.add(ray.scale(t));
  return vecFinite(out) ? out : null;
}

/** Where a world point is drawn on the canvas, in CSS px; null when it cannot be projected. */
export function worldToCanvas(
  point: Vector3,
  viewProjection: Matrix,
  canvas: { width: number; height: number },
): { x: number; y: number } | null {
  if (!vecFinite(point) || !usableCanvas(canvas)) return null;
  const ndc = Vector3.TransformCoordinates(point, viewProjection);
  const out = { x: (ndc.x * 0.5 + 0.5) * canvas.width, y: (0.5 - ndc.y * 0.5) * canvas.height };
  return finite(out.x, out.y) ? out : null;
}

/** Projected length (canvas px) of `length` world units held across the view at `at`. */
export function projectedLength(
  at: Vector3,
  length: number,
  viewProjection: Matrix,
  canvas: { width: number; height: number },
): number | null {
  const a = worldToCanvas(at, viewProjection, canvas);
  const b = worldToCanvas(at.add(new Vector3(length, 0, 0)), viewProjection, canvas);
  if (!a || !b) return null;
  const px = Math.hypot(b.x - a.x, b.y - a.y);
  return Number.isFinite(px) ? px : null;
}

/** Slerps her gesture pose toward the reach pose on the reaching arm's two bones only. */
export function blendArmPose(frame: ReachFrame | null, bone: string, pose: Quaternion): Quaternion {
  if (!frame?.arm || !(frame.weight > 0)) return pose;
  const bones = armBones(frame.arm);
  const ik = bone === bones.upper ? frame.upper : bone === bones.lower ? frame.lower : null;
  return ik ? Quaternion.Slerp(pose, ik, frame.weight) : pose;
}

export type FingerKind = keyof FingerPose;

const MMD_FINGERS: readonly (readonly [string, FingerKind])[] = [
  ...["１", "２", "３"].map((n) => [`人指${n}`, "index"] as const),
  ...["中指", "薬指", "小指"].flatMap((f) =>
    ["１", "２", "３"].map((n) => [`${f}${n}`, "others"] as const),
  ),
  ...["０", "１", "２"].map((n) => [`親指${n}`, "thumb"] as const),
];
const VRM_JOINTS = ["Proximal", "Intermediate", "Distal"];
const VRM_FINGERS: readonly (readonly [string, FingerKind])[] = [
  ...VRM_JOINTS.map((j) => [`Index${j}`, "index"] as const),
  ...["Middle", "Ring", "Little"].flatMap((f) =>
    VRM_JOINTS.map((j) => [`${f}${j}`, "others"] as const),
  ),
  ...["Metacarpal", ...VRM_JOINTS].map((j) => [`Thumb${j}`, "thumb"] as const),
];

/** Finger bone names on one hand, with which curl each takes. */
export function fingerBones(
  format: "mmd" | "vrm",
  side: ArmSide,
): { name: string; kind: FingerKind }[] {
  if (format === "mmd") {
    const prefix = side === "left" ? "左" : "右";
    return MMD_FINGERS.map(([name, kind]) => ({ name: `${prefix}${name}`, kind }));
  }
  return VRM_FINGERS.map(([name, kind]) => ({ name: `${side}${name}`, kind }));
}

/** One finger joint's curl (0 straight, 1 curled) toward the palm, for a rest-aligned hand. */
export function fingerCurlRotation(side: ArmSide, curl: number, kind: FingerKind): Quaternion {
  const maxDeg = kind === "thumb" ? 30 : 60;
  const angle = clamp(Number.isFinite(curl) ? curl : 0, 0, 1) * maxDeg * (Math.PI / 180);
  // Her left fingers point along +x, her right along -x; both curl toward -y (the palm).
  return Quaternion.RotationYawPitchRoll(0, 0, side === "left" ? -angle : angle);
}

interface ReachTarget {
  canvas: { x: number; y: number };
  side: ScreenSide;
}

function tuple(v: Vector3): Vec3 {
  return [v.x, v.y, v.z];
}

function quatTuple(q: Quaternion): Quat {
  return [q.x, q.y, q.z, q.w];
}

/** A model-space local from the identity-rest view, as the pose rotation the rig expects. */
function toPose(local: Quat, rest: Quaternion | undefined): Quaternion {
  const q = new Quaternion(local[0], local[1], local[2], local[3]);
  return rest ? Quaternion.Inverse(rest).multiply(q).multiply(rest) : q;
}

/**
 * Drives one arm toward a canvas point: blends in over 0.35 s, holds (following her shoulder as
 * she breathes), blends out over 0.3 s when the target is cleared. A new target on the same arm
 * glides the hand there; one on the other arm lowers this arm first.
 */
export class AvatarReach {
  private readonly blend = new ReachBlend();
  private arm: ArmSide | null = null;
  private target: ReachTarget | null = null;
  /** A target for the other arm, waiting for this one to come down. */
  private pending: ReachTarget | null = null;
  /** Where the hand is headed now (canvas px); glides on a retarget. */
  private point: { x: number; y: number } | null = null;
  private glideFrom: { x: number; y: number } | null = null;
  private glideTo: { x: number; y: number } | null = null;
  private glideElapsed = 0;
  /** A world point on the plane targets are placed on: the wrist's depth when the reach began. */
  private depthPoint: Vector3 | null = null;
  private lastUpper: Quaternion | null = null;
  private lastLower: Quaternion | null = null;

  /** True while an arm is reaching, held, or still easing back. */
  get active(): boolean {
    return this.arm !== null;
  }

  /** True while a target is set (or waiting for the other arm). */
  get targeting(): boolean {
    return this.target !== null || this.pending !== null;
  }

  setTarget(next: ReachTarget | null): void {
    if (next === null || !finite(next.canvas.x, next.canvas.y)) {
      this.target = null;
      this.pending = null;
      this.blend.blendOut();
      return;
    }
    const arm = armForSide(next.side);
    if (this.arm === null || this.blend.weight <= 0) {
      this.begin(arm, next);
    } else if (arm !== this.arm) {
      this.target = null;
      this.pending = next;
      this.blend.blendOut();
    } else {
      this.target = next;
      this.pending = null;
      this.glideFrom = this.point ? { ...this.point } : { ...next.canvas };
      this.glideTo = { ...next.canvas };
      this.glideElapsed = 0;
      this.blend.blendIn();
    }
  }

  /** How far her hand is toward the current target, 0..1 (0 with no target). */
  readyFraction(): number {
    if (this.target === null || this.pending !== null) return 0;
    const glide = this.glideTo ? Math.min(1, this.glideElapsed / REACH_BLEND_IN_SEC) : 1;
    return Math.min(this.blend.progress, glide);
  }

  reset(): void {
    this.blend.reset();
    this.arm = null;
    this.target = null;
    this.pending = null;
    this.point = null;
    this.glideFrom = null;
    this.glideTo = null;
    this.depthPoint = null;
    this.lastUpper = null;
    this.lastLower = null;
  }

  update(dt: number, ctx: ReachContext): ReachFrame {
    const step = Number.isFinite(dt) ? clamp(dt, 0, 0.1) : 0;
    if (this.pending !== null && this.blend.weight <= 0) {
      this.begin(armForSide(this.pending.side), this.pending);
    }
    if (this.arm === null) return EMPTY_FRAME;
    this.advanceGlide(step, ctx.reducedMotion);
    const solved = this.solve(ctx);
    if (solved === null) {
      this.blend.drop(step);
      return this.finish(this.lastUpper, this.lastLower, null);
    }
    this.lastUpper = solved.upper;
    this.lastLower = solved.lower;
    this.blend.step(step, ctx.reducedMotion);
    return this.finish(solved.upper, solved.lower, solved.gaze);
  }

  private begin(arm: ArmSide, target: ReachTarget): void {
    this.reset();
    this.arm = arm;
    this.target = target;
    this.point = { ...target.canvas };
    this.blend.blendIn();
  }

  private finish(
    upper: Quaternion | null,
    lower: Quaternion | null,
    gaze: { x: number; y: number } | null,
  ): ReachFrame {
    const weight = upper && lower ? this.blend.weight : 0;
    const arm = this.arm;
    if (weight <= 0 && this.target === null && this.pending === null) this.reset();
    return {
      arm,
      upper: weight > 0 ? upper : null,
      lower: weight > 0 ? lower : null,
      weight,
      gaze,
    };
  }

  private advanceGlide(dt: number, reducedMotion: boolean): void {
    if (!this.glideFrom || !this.glideTo) return;
    this.glideElapsed += dt;
    const p = Math.min(1, this.glideElapsed / REACH_BLEND_IN_SEC);
    const e = reducedMotion ? p : easeOut(p);
    this.point = {
      x: this.glideFrom.x + (this.glideTo.x - this.glideFrom.x) * e,
      y: this.glideFrom.y + (this.glideTo.y - this.glideFrom.y) * e,
    };
    if (p >= 1) {
      this.point = { ...this.glideTo };
      this.glideFrom = null;
      this.glideTo = null;
    }
  }

  /** The arm's pose rotations toward `point` this frame, or null when the rig gives no usable numbers. */
  private solve(
    ctx: ReachContext,
  ): { upper: Quaternion; lower: Quaternion; gaze: { x: number; y: number } | null } | null {
    const { rig, canvasSize } = ctx;
    const { arm, point } = this;
    if (!arm || !point || !rig.getBoneWorld || !rig.getBoneRestDir) return null;
    const bones = armBones(arm);
    const shoulder = rig.getBoneWorld(bones.upper);
    const elbow = rig.getBoneWorld(bones.lower);
    const wrist = rig.getBoneWorld(bones.hand);
    const upperRest = rig.getBoneRestDir(bones.upper);
    const lowerRest = rig.getBoneRestDir(bones.lower);
    const toWorld = rig.getModelToWorld ? rig.getModelToWorld() : Matrix.Identity();
    if (!shoulder || !elbow || !wrist || !upperRest || !lowerRest || !toWorld) return null;
    const upperLen = Vector3.Distance(shoulder.position, elbow.position);
    const lowerLen = Vector3.Distance(elbow.position, wrist.position);
    if (!finite(upperLen, lowerLen) || upperLen <= 1e-6 || lowerLen <= 1e-6) return null;
    if (!quatFinite(shoulder.rotation) || !vecFinite(upperRest) || !vecFinite(lowerRest)) {
      return null;
    }
    if (upperRest.length() <= 1e-9 || lowerRest.length() <= 1e-9) return null;
    const det = toWorld.determinant();
    if (!Number.isFinite(det) || Math.abs(det) < 1e-12) return null;
    const toModel = Matrix.Invert(toWorld);
    const vp = ctx.camera.getTransformationMatrix();

    this.depthPoint ??= Vector3.TransformCoordinates(wrist.position, toWorld);
    const targetWorld = canvasToWorldOnPlane(point, canvasSize, vp, this.depthPoint);
    if (!targetWorld) return null;
    const armLength = upperLen + lowerLen;
    const target = clampReachTarget(
      tuple(shoulder.position),
      tuple(Vector3.TransformCoordinates(targetWorld, toModel)),
      armLength,
    );
    // Elbow out (away from her side, as the viewer sees it), down, and a little back.
    const out = arm === "right" ? -0.45 : 0.45;
    const pole = Vector3.TransformNormal(new Vector3(out, -1, 0.3), toModel);
    const solved = solveTwoBoneArm({
      shoulder: tuple(shoulder.position),
      target,
      upperLen,
      lowerLen,
      pole: tuple(pole),
      parentWorldRot: quatTuple(shoulder.rotation),
      upperRestDir: tuple(upperRest),
      lowerRestDir: tuple(lowerRest),
    });
    const upper = toPose(solved.upperLocal, shoulder.restRotation);
    const lower = toPose(solved.lowerLocal, elbow.restRotation);
    if (!quatFinite(upper) || !quatFinite(lower)) return null;
    return { upper, lower, gaze: this.gazeToward(ctx, shoulder.position, armLength, toWorld, vp) };
  }

  /** Eyes on the hand's target, normalised by her projected arm length. */
  private gazeToward(
    ctx: ReachContext,
    shoulder: Vector3,
    armLength: number,
    toWorld: Matrix,
    vp: Matrix,
  ): { x: number; y: number } | null {
    const point = this.point;
    const head = ctx.rig.getBoneWorld?.("head")?.position ?? shoulder;
    const headPx = worldToCanvas(Vector3.TransformCoordinates(head, toWorld), vp, ctx.canvasSize);
    const shoulderWorld = Vector3.TransformCoordinates(shoulder, toWorld);
    const scale = Vector3.TransformNormal(new Vector3(1, 0, 0), toWorld).length();
    const radius = projectedLength(shoulderWorld, armLength * scale, vp, ctx.canvasSize);
    if (!point || !headPx || radius === null || radius <= 1e-6) return null;
    return {
      x: clamp((point.x - headPx.x) / radius, -1, 1),
      y: clamp(-(point.y - headPx.y) / radius, -1, 1),
    };
  }
}

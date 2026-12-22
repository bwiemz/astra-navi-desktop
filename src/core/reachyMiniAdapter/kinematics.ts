import {
  REACHY_ANGULAR_JOINTS,
  REACHY_DEFAULT_MAX_JOINT_VEL_DEG_S,
  REACHY_DEFAULT_MAX_LINEAR_VEL_MM_S,
  REACHY_DEFAULT_STEP_DT_SEC,
  REACHY_HARD_MAX_JOINT_VEL_DEG_S,
  REACHY_HARD_MAX_LINEAR_VEL_MM_S,
  REACHY_JOINT_NAMES,
  REACHY_MAX_STEP_DT_SEC,
  REACHY_MIN_STEP_DT_SEC,
} from "./constants.ts";
import type {
  KinematicsValidationResult,
  PartialReachyMiniPose,
  ReachyJointBound,
  ReachyJointName,
  ReachyKinematicsLimits,
  ReachyMiniPose,
  ReachyMotorFrame,
} from "./types.ts";

export function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

export function clampFiniteInt(value: unknown, fallback: number, min: number, max: number): number {
  if (!isFiniteNumber(value)) return fallback;
  return Math.max(min, Math.min(max, Math.trunc(value)));
}

export function isPoseCloseTo(a: ReachyMiniPose, b: ReachyMiniPose, tolerance = 0.5): boolean {
  return REACHY_JOINT_NAMES.every((joint) => Math.abs(a[joint] - b[joint]) <= tolerance);
}

export function isValidFinitePose(pose: unknown): pose is ReachyMiniPose {
  if (!pose || typeof pose !== "object" || Array.isArray(pose)) return false;
  const rec = pose as Record<string, unknown>;
  return REACHY_JOINT_NAMES.every((joint) => isFiniteNumber(rec[joint]));
}

/**
 * Validates that every supplied joint coordinate is strictly finite (rejects `NaN`, `±Infinity`,
 * or non-numeric values fail-closed).
 */
export function validateReachyPoseInputImpl(
  input: Record<string, unknown> | PartialReachyMiniPose,
): KinematicsValidationResult {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return {
      ok: false,
      code: "REACHY_INVALID_KINEMATICS",
      invalidFields: ["pose"],
      reason: "Pose input must be a non-null object with finite numeric joint coordinates.",
    };
  }
  const rec = input as Record<string, unknown>;
  const invalidFields: string[] = [];
  for (const joint of REACHY_JOINT_NAMES) {
    if (rec[joint] !== undefined && !isFiniteNumber(rec[joint])) {
      invalidFields.push(joint);
    }
  }
  if (invalidFields.length > 0) {
    return {
      ok: false,
      code: "REACHY_INVALID_KINEMATICS",
      invalidFields,
      reason: `Rejected non-finite or invalid kinematics field(s): ${invalidFields.join(", ")}.`,
    };
  }
  return { ok: true, invalidFields: [], reason: "Valid finite 9-DoF pose input." };
}

/** Clamps a complete 9-DoF pose into `REACHY_KINEMATICS_BOUNDS`. */
export function clampReachyPoseWithBounds(
  pose: ReachyMiniPose,
  bounds: Readonly<Record<ReachyJointName, ReachyJointBound>>,
): {
  readonly pose: ReachyMiniPose;
  readonly clampedJoints: readonly ReachyJointName[];
} {
  const clampedJoints: ReachyJointName[] = [];
  const next: Record<ReachyJointName, number> = { ...pose };
  for (const joint of REACHY_JOINT_NAMES) {
    const bound = bounds[joint];
    const val = pose[joint];
    if (val < bound.min) {
      next[joint] = bound.min;
      clampedJoints.push(joint);
    } else if (val > bound.max) {
      next[joint] = bound.max;
      clampedJoints.push(joint);
    } else {
      next[joint] = Number(val.toFixed(4));
    }
  }
  return { pose: next as ReachyMiniPose, clampedJoints };
}

/** Resolves desktop-safe kinematics limits (never exceeding hard velocity or `0.65` torque ceilings). */
export function normalizeReachyLimitsWithCap(
  overrides: Partial<ReachyKinematicsLimits> | undefined,
  maxTorqueCap: number,
): ReachyKinematicsLimits {
  const maxLinearVelMmPerSec = isFiniteNumber(overrides?.maxLinearVelMmPerSec) &&
    overrides.maxLinearVelMmPerSec > 0
    ? Math.min(REACHY_HARD_MAX_LINEAR_VEL_MM_S, overrides.maxLinearVelMmPerSec)
    : REACHY_DEFAULT_MAX_LINEAR_VEL_MM_S;
  const maxJointVelDegPerSec = isFiniteNumber(overrides?.maxJointVelDegPerSec) &&
    overrides.maxJointVelDegPerSec > 0
    ? Math.min(REACHY_HARD_MAX_JOINT_VEL_DEG_S, overrides.maxJointVelDegPerSec)
    : REACHY_DEFAULT_MAX_JOINT_VEL_DEG_S;
  const maxTorqueRatio = isFiniteNumber(overrides?.maxTorqueRatio) && overrides.maxTorqueRatio > 0
    ? Math.min(maxTorqueCap, overrides.maxTorqueRatio)
    : maxTorqueCap;
  return {
    maxLinearVelMmPerSec,
    maxJointVelDegPerSec,
    maxTorqueRatio,
  };
}

/**
 * Rate-limits one step from `current` toward `target` over `dtSec` strictly within
 * `maxLinearVelMmPerSec` (3D Euclidean head translation) and `maxJointVelDegPerSec`
 * (every angular joint).
 */
export function rateLimitReachyPoseStepWithBounds(
  current: ReachyMiniPose,
  target: ReachyMiniPose,
  dtSec: number,
  limits: ReachyKinematicsLimits,
  bounds: Readonly<Record<ReachyJointName, ReachyJointBound>>,
  maxTorqueCap: number,
): {
  readonly nextPose: ReachyMiniPose;
  readonly reachedTarget: boolean;
  readonly linearVelMmPerSec: number;
  readonly maxAngularVelDegPerSec: number;
  readonly velocityClampedJoints: readonly ReachyJointName[];
} {
  const safeLimits = normalizeReachyLimitsWithCap(limits, maxTorqueCap);
  const safeDt =
    isFiniteNumber(dtSec) && dtSec > 0
      ? Math.max(REACHY_MIN_STEP_DT_SEC, Math.min(REACHY_MAX_STEP_DT_SEC, dtSec))
      : REACHY_DEFAULT_STEP_DT_SEC;
  const safeCurrent: ReachyMiniPose = {
    headXMm: isFiniteNumber(current.headXMm) ? current.headXMm : 0,
    headYMm: isFiniteNumber(current.headYMm) ? current.headYMm : 0,
    headZMm: isFiniteNumber(current.headZMm) ? current.headZMm : 0,
    rollDeg: isFiniteNumber(current.rollDeg) ? current.rollDeg : 0,
    pitchDeg: isFiniteNumber(current.pitchDeg) ? current.pitchDeg : 0,
    yawDeg: isFiniteNumber(current.yawDeg) ? current.yawDeg : 0,
    bodyYawDeg: isFiniteNumber(current.bodyYawDeg) ? current.bodyYawDeg : 0,
    leftAntennaDeg: isFiniteNumber(current.leftAntennaDeg) ? current.leftAntennaDeg : 0,
    rightAntennaDeg: isFiniteNumber(current.rightAntennaDeg) ? current.rightAntennaDeg : 0,
  };
  const safeTarget: ReachyMiniPose = {
    headXMm: isFiniteNumber(target.headXMm) ? target.headXMm : safeCurrent.headXMm,
    headYMm: isFiniteNumber(target.headYMm) ? target.headYMm : safeCurrent.headYMm,
    headZMm: isFiniteNumber(target.headZMm) ? target.headZMm : safeCurrent.headZMm,
    rollDeg: isFiniteNumber(target.rollDeg) ? target.rollDeg : safeCurrent.rollDeg,
    pitchDeg: isFiniteNumber(target.pitchDeg) ? target.pitchDeg : safeCurrent.pitchDeg,
    yawDeg: isFiniteNumber(target.yawDeg) ? target.yawDeg : safeCurrent.yawDeg,
    bodyYawDeg: isFiniteNumber(target.bodyYawDeg) ? target.bodyYawDeg : safeCurrent.bodyYawDeg,
    leftAntennaDeg: isFiniteNumber(target.leftAntennaDeg)
      ? target.leftAntennaDeg
      : safeCurrent.leftAntennaDeg,
    rightAntennaDeg: isFiniteNumber(target.rightAntennaDeg)
      ? target.rightAntennaDeg
      : safeCurrent.rightAntennaDeg,
  };
  const clampedTarget = clampReachyPoseWithBounds(safeTarget, bounds).pose;
  const velocityClampedJoints: ReachyJointName[] = [];
  const next: Record<ReachyJointName, number> = { ...safeCurrent };

  // 3D Euclidean linear translation rate limit for Stewart platform head (X, Y, Z)
  const dx = clampedTarget.headXMm - safeCurrent.headXMm;
  const dy = clampedTarget.headYMm - safeCurrent.headYMm;
  const dz = clampedTarget.headZMm - safeCurrent.headZMm;
  const linearDist = Math.hypot(dx, dy, dz);
  const maxLinearStep = safeLimits.maxLinearVelMmPerSec * safeDt;
  let actualLinearDist = linearDist;
  if (linearDist > maxLinearStep && linearDist > 1e-9) {
    const scale = maxLinearStep / linearDist;
    next.headXMm = Number((safeCurrent.headXMm + dx * scale).toFixed(4));
    next.headYMm = Number((safeCurrent.headYMm + dy * scale).toFixed(4));
    next.headZMm = Number((safeCurrent.headZMm + dz * scale).toFixed(4));
    actualLinearDist = maxLinearStep;
    if (Math.abs(dx) > 1e-6) velocityClampedJoints.push("headXMm");
    if (Math.abs(dy) > 1e-6) velocityClampedJoints.push("headYMm");
    if (Math.abs(dz) > 1e-6) velocityClampedJoints.push("headZMm");
  } else {
    next.headXMm = clampedTarget.headXMm;
    next.headYMm = clampedTarget.headYMm;
    next.headZMm = clampedTarget.headZMm;
  }

  // Per-joint angular velocity rate limit
  const maxAngStep = safeLimits.maxJointVelDegPerSec * safeDt;
  let maxAngularVelDegPerSec = 0;
  for (const joint of REACHY_ANGULAR_JOINTS) {
    const delta = clampedTarget[joint] - safeCurrent[joint];
    if (Math.abs(delta) > maxAngStep) {
      const signedStep = Math.sign(delta) * maxAngStep;
      next[joint] = Number((safeCurrent[joint] + signedStep).toFixed(4));
      velocityClampedJoints.push(joint);
      maxAngularVelDegPerSec = Math.max(maxAngularVelDegPerSec, Math.abs(signedStep) / safeDt);
    } else {
      next[joint] = clampedTarget[joint];
      maxAngularVelDegPerSec = Math.max(maxAngularVelDegPerSec, Math.abs(delta) / safeDt);
    }
  }

  const boundedNext = clampReachyPoseWithBounds(next as ReachyMiniPose, bounds).pose;
  const reachedTarget = REACHY_JOINT_NAMES.every(
    (joint) => Math.abs(boundedNext[joint] - clampedTarget[joint]) <= 1e-3,
  );

  return {
    nextPose: boundedNext,
    reachedTarget,
    linearVelMmPerSec: Number((actualLinearDist / safeDt).toFixed(4)),
    maxAngularVelDegPerSec: Number(maxAngularVelDegPerSec.toFixed(4)),
    velocityClampedJoints,
  };
}

/** Verifies an emitted motor frame strictly obeys position bounds, velocity caps, and torque cap. */
export function isMotorFrameWithinEnvelopeWithBounds(
  prevPose: ReachyMiniPose,
  frame: ReachyMotorFrame,
  limits: ReachyKinematicsLimits,
  bounds: Readonly<Record<ReachyJointName, ReachyJointBound>>,
  maxTorqueCap: number,
): { readonly withinEnvelope: boolean; readonly violations: readonly string[] } {
  const violations: string[] = [];
  if (!isValidFinitePose(frame.pose)) {
    violations.push("non_finite_pose");
    return { withinEnvelope: false, violations };
  }
  if (
    !isFiniteNumber(frame.torqueRatio) ||
    frame.torqueRatio < 0 ||
    frame.torqueRatio > Math.min(limits.maxTorqueRatio, maxTorqueCap) + 1e-6
  ) {
    violations.push(`torqueRatio=${String(frame.torqueRatio)}`);
  }
  if (!isFiniteNumber(frame.dtSec) || frame.dtSec <= 0) {
    violations.push(`dtSec=${String(frame.dtSec)}`);
    return { withinEnvelope: false, violations };
  }
  for (const joint of REACHY_JOINT_NAMES) {
    const bound = bounds[joint];
    const v = frame.pose[joint];
    if (v < bound.min - 1e-4 || v > bound.max + 1e-4) {
      violations.push(`position:${joint}=${v}`);
    }
  }
  const linVel =
    Math.hypot(
      frame.pose.headXMm - prevPose.headXMm,
      frame.pose.headYMm - prevPose.headYMm,
      frame.pose.headZMm - prevPose.headZMm,
    ) / frame.dtSec;
  if (linVel > limits.maxLinearVelMmPerSec + 0.05) {
    violations.push(`linearVel=${linVel.toFixed(2)}`);
  }
  for (const joint of REACHY_ANGULAR_JOINTS) {
    const angVel = Math.abs(frame.pose[joint] - prevPose[joint]) / frame.dtSec;
    if (angVel > limits.maxJointVelDegPerSec + 0.05) {
      violations.push(`angularVel:${joint}=${angVel.toFixed(2)}`);
    }
  }
  return { withinEnvelope: violations.length === 0, violations };
}

/** Normalizes any finite azimuth angle (deg) to shortest signed angle in `[-180, +180]`. */
export function normalizeSignedAngleDeg(angleDeg: number): number {
  const wrapped = ((((angleDeg + 180) % 360) + 360) % 360) - 180;
  return Number(wrapped.toFixed(4));
}

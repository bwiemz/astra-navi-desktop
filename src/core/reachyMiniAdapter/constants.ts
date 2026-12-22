import { SENTINEL_REFLEX_BUDGET_MS } from "../sentinelPlane.ts";
import type { PartialReachyMiniPose, ReachyCompanionCue, ReachyMiniPose } from "./types.ts";

export const REACHY_MINI_ALLOWED_LICENSES = ["Apache-2.0", "MIT"] as const;
export const REACHY_MINI_TRANSPORTS = ["usb_serial", "offline_sim", "pinned_mtls_lan"] as const;

export const REACHY_JOINT_NAMES = [
  "headXMm",
  "headYMm",
  "headZMm",
  "rollDeg",
  "pitchDeg",
  "yawDeg",
  "bodyYawDeg",
  "leftAntennaDeg",
  "rightAntennaDeg",
] as const;

export const REACHY_LINEAR_JOINTS = ["headXMm", "headYMm", "headZMm"] as const;
export const REACHY_ANGULAR_JOINTS = [
  "rollDeg",
  "pitchDeg",
  "yawDeg",
  "bodyYawDeg",
  "leftAntennaDeg",
  "rightAntennaDeg",
] as const;

export const REACHY_COMPANION_CUES = [
  "listening",
  "thinking",
  "acknowledge",
  "curious",
  "idle_breathe",
] as const;

/** Neutral awake desk posture (all 9 DoFs centered). */
export const REACHY_NEUTRAL_POSE: ReachyMiniPose = Object.freeze({
  headXMm: 0,
  headYMm: 0,
  headZMm: 0,
  rollDeg: 0,
  pitchDeg: 0,
  yawDeg: 0,
  bodyYawDeg: 0,
  leftAntennaDeg: 0,
  rightAntennaDeg: 0,
});

export const REACHY_DEFAULT_TORQUE_RATIO = 0.45 as const;
export const REACHY_SLEEP_TORQUE_RATIO = 0.3 as const;

export const REACHY_DEFAULT_MAX_LINEAR_VEL_MM_S = 80 as const;
export const REACHY_HARD_MAX_LINEAR_VEL_MM_S = 120 as const;
export const REACHY_DEFAULT_MAX_JOINT_VEL_DEG_S = 90 as const;
export const REACHY_HARD_MAX_JOINT_VEL_DEG_S = 140 as const;

export const REACHY_ESTOP_BUDGET_MS = SENTINEL_REFLEX_BUDGET_MS;
export const REACHY_DEFAULT_MAX_HEARTBEAT_GAP_MS = 500 as const;
export const REACHY_MIN_HEARTBEAT_GAP_MS = 50 as const;
export const REACHY_MAX_HEARTBEAT_GAP_MS = 5_000 as const;

export const REACHY_DEFAULT_MIN_DOA_CONFIDENCE = 0.6 as const;
export const REACHY_DEFAULT_STEP_DT_SEC = 0.05 as const;
export const REACHY_MAX_STEP_DT_SEC = 0.5 as const;
export const REACHY_MIN_STEP_DT_SEC = 0.005 as const;

export const REACHY_MAX_CAMERA_FRAME_BYTES = 4 * 1024 * 1024; // 4 MiB bounded RAM cap
export const REACHY_MAX_CAMERA_WIDTH = 1280;
export const REACHY_MAX_CAMERA_HEIGHT = 720;

export const REACHY_PROTOCOL_VERSION = "reachy-mini-local/1" as const;

/** Strict allowlist of trusted physical actuation sources — EVERY other source fails closed. */
export const REACHY_TRUSTED_ACTUATION_SOURCES: ReadonlySet<string> = new Set([
  "trusted_owner",
  "trusted_system",
]);

export const CUE_BASE_DELTAS: Readonly<Record<ReachyCompanionCue, PartialReachyMiniPose>> = Object.freeze({
  listening: Object.freeze({
    headXMm: 6,
    headZMm: 3,
    pitchDeg: -4,
    rollDeg: 4,
    leftAntennaDeg: 18,
    rightAntennaDeg: -18,
  }),
  thinking: Object.freeze({
    headXMm: -4,
    headZMm: 4,
    pitchDeg: -10,
    rollDeg: 9,
    yawDeg: 10,
    leftAntennaDeg: 28,
    rightAntennaDeg: -6,
  }),
  acknowledge: Object.freeze({
    headXMm: 4,
    headZMm: -2,
    pitchDeg: 10,
    rollDeg: 0,
    leftAntennaDeg: 12,
    rightAntennaDeg: -12,
  }),
  curious: Object.freeze({
    headXMm: 8,
    headZMm: 5,
    pitchDeg: -6,
    rollDeg: 12,
    leftAntennaDeg: 32,
    rightAntennaDeg: -22,
  }),
  idle_breathe: Object.freeze({
    headXMm: 0,
    headYMm: 0,
    headZMm: 3,
    pitchDeg: 1,
    rollDeg: 0,
    leftAntennaDeg: 5,
    rightAntennaDeg: -5,
  }),
});

export function zeroizeUint8ArrayInPlace(buf: Uint8Array): {
  readonly bytesZeroized: number;
  readonly residualNonZeroBytes: number;
} {
  const bytesZeroized = buf.byteLength;
  buf.fill(0);
  let residualNonZeroBytes = 0;
  for (let i = 0; i < buf.length; i += 1) {
    if (buf[i] !== 0) residualNonZeroBytes += 1;
  }
  return { bytesZeroized, residualNonZeroBytes };
}

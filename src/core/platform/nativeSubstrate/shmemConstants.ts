import { NATIVE_FRAME_MAGIC } from "./framing.ts";
import type {
  ActionCommandOpcodeCode,
  ActionCommandStatusCode,
  ShmemLeaseStateCode,
  ShmemTakeoverTierCode,
} from "./types.ts";

export type {
  ActionCommandOpcodeCode,
  ActionCommandStatusCode,
  ShmemLeaseStateCode,
  ShmemTakeoverTierCode,
};

/** Exact size of one cache-line-aligned `ShmemControlPlane` header (64 bytes). */
export const SHMEM_CONTROL_PLANE_BYTES = 64 as const;
/** Protocol version encoded in `ShmemControlPlane.version` (`ANHF v2`). */
export const SHMEM_CONTROL_PLANE_VERSION = 2 as const;
/** Number of binary command slots in the lock-free `ActionCommandRing`. */
export const ACTION_RING_SLOTS = 64 as const;
/** Exact byte size of one `ActionCommandSlot` (64 bytes, 1 cache line). */
export const ACTION_SLOT_BYTES = 64 as const;
/** Byte offset of slot 0 inside the unified shared-memory region. */
export const ACTION_RING_OFFSET = SHMEM_CONTROL_PLANE_BYTES;
/** Total byte size of the unified SHM control plane + 64-slot command ring (`4,160` bytes). */
export const SHMEM_REGION_BYTES = SHMEM_CONTROL_PLANE_BYTES + ACTION_RING_SLOTS * ACTION_SLOT_BYTES;
/** Fixed-point coordinate scale (`[0.0, 1.0]` -> `[0, 1_000_000]`) eliminating wire NaN/Inf. */
export const ACTION_COORD_FP_SCALE = 1_000_000 as const;
/** Maximum valid compositor capture frame rate encoded in `active_capture_fps`. */
export const MAX_CAPTURE_FPS = 240 as const;

/** Atomic bitmask values stored in `ShmemControlPlane.safety_flags` (offset 16, u32). */
export const ShmemSafetyFlags = {
  NONE: 0,
  TAKEOVER_ABORT: 1 << 0,
  ANTICHEAT_HID_LOCKED: 1 << 1,
  MODAL_GUARD_PAUSE: 1 << 2,
  VOICE_PAUSE: 1 << 3,
} as const;

export const ALL_SHMEM_SAFETY_FLAGS =
  ShmemSafetyFlags.TAKEOVER_ABORT |
  ShmemSafetyFlags.ANTICHEAT_HID_LOCKED |
  ShmemSafetyFlags.MODAL_GUARD_PAUSE |
  ShmemSafetyFlags.VOICE_PAUSE;

/** Atomic state machine values stored in `ShmemControlPlane.lease_state` (offset 20, u32). */
export const ShmemLeaseState = {
  NONE: 0,
  ACTIVE_DESKTOP: 1,
  ACTIVE_GAME_REFLEX: 2,
  PAUSED_VOICE: 3,
  REVOKED_TAKEOVER: 4,
  LOCKED_ANTICHEAT: 5,
} as const;

/** Atomic physical-takeover source tier stored in `ShmemControlPlane.takeover_tier` (offset 48, u32). */
export const ShmemTakeoverTier = {
  NONE: 0,
  WAYLAND_CURSOR_DIVERGENCE: 1,
  LINUX_EVDEV_FASTPATH: 2,
  WIN_WM_INPUT_RAW: 3,
  MACOS_CGEVENTTAP: 4,
  X11_XI2: 5,
} as const;

/** Diagnostic/capability flags stored in `ShmemControlPlane.reserved_flags` (offset 52, u32). */
export const ShmemCapabilityBits = {
  NONE: 0,
  CAPTURE_ACTIVE: 1 << 0,
  HID_READY: 1 << 1,
  EVDEV_OPT_IN: 1 << 2,
  DMABUF_ZERO_COPY: 1 << 3,
} as const;

/** Binary command opcodes stored in `ActionCommandSlot.opcode` (offset 28, u16). */
export const ActionCommandOpcode = {
  POINTER_MOVE: 1,
  POINTER_CLICK: 2,
  KEY_TAP: 3,
  KEY_HOLD: 4,
  KEY_RELEASE: 5,
  SCROLL: 6,
  RELEASE_ALL: 7,
} as const;

export const VALID_ACTION_OPCODES = new Set<number>(Object.values(ActionCommandOpcode));

/** Bitmask flags stored in `ActionCommandSlot.flags` (offset 30, u16). */
export const ActionCommandFlags = {
  NONE: 0,
  REQUIRE_ROI_MATCH: 1 << 0,
  ALLOW_GAME_REFLEX: 1 << 1,
  REHEARSE: 1 << 2,
} as const;

/** Atomic status values stored in `ActionCommandSlot.status` (offset 52, u32). */
export const ActionCommandStatus = {
  EMPTY: 0,
  QUEUED: 1,
  COMMITTED: 2,
  ABORTED_EPOCH: 3,
  ABORTED_SAFETY: 4,
  ABORTED_ROI_MISMATCH: 5,
  ABORTED_MODAL: 6,
  ABORTED_ANTICHEAT: 7,
  ABORTED_BOUNDS: 8,
} as const;

export class ShmemValidationError extends Error {
  readonly code:
    | "INVALID_BUFFER_SIZE"
    | "BAD_MAGIC"
    | "UNSUPPORTED_VERSION"
    | "INVALID_OFFSET"
    | "INVALID_VALUE"
    | "INVALID_PATH";

  constructor(code: ShmemValidationError["code"], message: string) {
    super(message);
    this.name = "ShmemValidationError";
    this.code = code;
  }
}

export function defaultNowNs(): bigint {
  return process.hrtime.bigint();
}

export function assertValidUint32(value: number, label: string, max = 0xffff_ffff): number {
  if (!Number.isFinite(value) || !Number.isInteger(value) || value < 0 || value > max) {
    throw new ShmemValidationError("INVALID_VALUE", `${label} must be an integer in [0, ${max}].`);
  }
  return value >>> 0;
}

export function assertValidCoordNorm(value: number, label: string): number {
  if (!Number.isFinite(value) || value < 0 || value > 1) {
    throw new ShmemValidationError(
      "INVALID_VALUE",
      `${label} must be a finite normalized coordinate in [0.0, 1.0].`,
    );
  }
  return Math.round(value * ACTION_COORD_FP_SCALE);
}

// Byte-aligned word indices into the 64-byte `ShmemControlPlane`:
// u32 indices: [0]=magic, [1]=version, [2..3]=control_epoch, [4]=safety_flags, [5]=lease_state,
//              [6]=lease_target_pid, [7]=active_capture_fps, [8..9]=last_takeover_ns,
//              [10]=ring_head, [11]=ring_tail, [12]=takeover_tier, [13]=capability_bits,
//              [14..15]=last_roi_hash.
// u64 indices: [1]=control_epoch (@8), [4]=last_takeover_ns (@32), [7]=last_roi_hash (@56).
export const CP_U32_VERSION = 1;
export const CP_U64_EPOCH = 1;
export const CP_U32_SAFETY_FLAGS = 4;
export const CP_U32_LEASE_STATE = 5;
export const CP_U32_LEASE_TARGET_PID = 6;
export const CP_U32_CAPTURE_FPS = 7;
export const CP_U64_LAST_TAKEOVER_NS = 4;
export const CP_U32_RING_HEAD = 10;
export const CP_U32_RING_TAIL = 11;
export const CP_U32_TAKEOVER_TIER = 12;
export const CP_U32_CAPABILITY_BITS = 13;
export const CP_U64_LAST_ROI_HASH = 7;

// Expected little-endian u32 for ASCII "ANHF" (`0x46484E41` on LE hosts).
export const ANHF_MAGIC_U32 = NATIVE_FRAME_MAGIC.readUInt32LE(0);

// eslint-disable-next-line no-control-regex
export const SHMEM_CONTROL_CHARS_RE = /[\u0000-\u001f\u007f]/;
export const SHMEM_UNC_OR_DEVICE_PATH_RE = /^(?:\\\\|\/\/)/;

export function hasShmemTraversalSegment(rawPath: string): boolean {
  return rawPath.split(/[\\/]/).some((segment) => segment === "..");
}

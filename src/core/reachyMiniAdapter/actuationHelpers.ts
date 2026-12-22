import { randomUUID } from "node:crypto";
import { HomeClusterFabricError } from "../homeClusterFabric.ts";
import { withoutSecrets } from "../secrets.ts";
import type { HardwareMuteState, WyomingMultiRoomRouter } from "../wyomingMultiRoom.ts";
import {
  REACHY_MAX_CAMERA_FRAME_BYTES,
  REACHY_MAX_CAMERA_HEIGHT,
  REACHY_MAX_CAMERA_WIDTH,
  REACHY_MINI_ALLOWED_LICENSES,
  zeroizeUint8ArrayInPlace,
} from "./constants.ts";
import {
  isFiniteNumber,
  isMotorFrameWithinEnvelopeWithBounds,
  isValidFinitePose,
  normalizeSignedAngleDeg,
} from "./kinematics.ts";
import {
  ReachyPinnedMtlsLanTransportImpl,
  ReachyUsbSerialFrameTransportImpl,
  validateReachyPinnedMtlsConfigImpl,
  validateReachyUsbSerialPathImpl,
} from "./transports.ts";
import type {
  ReachyCameraZeroizationReceipt,
  ReachyErrorCode,
  ReachyJointBound,
  ReachyJointName,
  ReachyKinematicsLimits,
  ReachyMiniAllowedLicense,
  ReachyMiniPose,
  ReachyMiniTransport,
  ReachyMotorFrame,
  ReachyPrivacyFlags,
  ReachyRamCameraFrameHandle,
  ReachyTransportConfig,
} from "./types.ts";

export function resolveReachyTransportConfig(
  config: ReachyTransportConfig,
  defaultLicense: ReachyMiniAllowedLicense,
  getCurrentPose: () => ReachyMiniPose,
):
  | { readonly ok: true; readonly transport: ReachyMiniTransport }
  | { readonly ok: false; readonly code?: ReachyErrorCode; readonly reason: string } {
    if (!config || typeof config !== "object") {
      return {
        ok: false,
        code: "REACHY_INVALID_TRANSPORT",
        reason: "Reachy Mini transport configuration is required.",
      };
    }
    const license = config.license ?? defaultLicense;
    if (!REACHY_MINI_ALLOWED_LICENSES.includes(license)) {
      return {
        ok: false,
        code: "REACHY_INVALID_LICENSE",
        reason: `Refused Reachy Mini transport license "${String(license)}": strictly Apache-2.0 or MIT only.`,
      };
    }

    let nextTransport: ReachyMiniTransport;
    if (config.transport === "usb_serial") {
      const usbCheck = validateReachyUsbSerialPathImpl(config.devicePath);
      if (!usbCheck.ok || !usbCheck.normalizedPath) {
        return { ok: false, code: usbCheck.code, reason: usbCheck.reason };
      }
      if (config.serialTransport) {
        if (!REACHY_MINI_ALLOWED_LICENSES.includes(config.serialTransport.license)) {
          return {
            ok: false,
            code: "REACHY_INVALID_LICENSE",
            reason: `Refused serial transport license "${String(config.serialTransport.license)}".`,
          };
        }
        nextTransport = config.serialTransport;
      } else {
        nextTransport = new ReachyUsbSerialFrameTransportImpl({
          devicePath: usbCheck.normalizedPath,
          license,
          writeLine: () => ({ accepted: true, appliedPose: getCurrentPose() }),
        });
      }
    } else if (config.transport === "pinned_mtls_lan") {
      const lanCheck = validateReachyPinnedMtlsConfigImpl(config);
      if (!lanCheck.ok) {
        return { ok: false, code: lanCheck.code, reason: lanCheck.reason };
      }
      nextTransport = new ReachyPinnedMtlsLanTransportImpl(config);
    } else if (config.transport === "offline_sim") {
      if (!config.simulator || typeof config.simulator.sendMotorFrame !== "function") {
        return {
          ok: false,
          code: "REACHY_INVALID_TRANSPORT",
          reason: "offline_sim transport requires a valid ReachyMiniSimulator instance.",
        };
      }
      if (!REACHY_MINI_ALLOWED_LICENSES.includes(config.simulator.license)) {
        return {
          ok: false,
          code: "REACHY_INVALID_LICENSE",
          reason: `Refused simulator license "${String(config.simulator.license)}".`,
        };
      }
      nextTransport = config.simulator;
    } else {
      return {
        ok: false,
        code: "REACHY_INVALID_TRANSPORT",
        reason: `Refused unsupported Reachy Mini transport "${String((config as { transport?: unknown }).transport)}".`,
      };
    }
  return { ok: true, transport: nextTransport };
}

export function validateRequestedTorqueValue(
  requested: unknown,
  defaultTorqueRatio: number,
  limitsMaxTorqueRatio: number,
  hardTorqueCap: number,
): {
  readonly ok: boolean;
  readonly code?: ReachyErrorCode;
  readonly torqueRatio?: number;
  readonly reason: string;
} {
  if (requested === undefined) {
    return {
      ok: true,
      torqueRatio: Math.min(defaultTorqueRatio, limitsMaxTorqueRatio, hardTorqueCap),
      reason: "Default desktop-safe torque applied.",
    };
  }
  if (!isFiniteNumber(requested)) {
    return {
      ok: false,
      code: "REACHY_INVALID_KINEMATICS",
      reason: `Rejected non-finite torqueRatio (${String(requested)}).`,
    };
  }
  const hardCap = Math.min(limitsMaxTorqueRatio, hardTorqueCap);
  if (requested < 0 || requested > hardCap) {
    return {
      ok: false,
      code: "REACHY_UNSAFE_TORQUE",
      reason: `Hard-blocked unsafe motor torqueRatio=${requested} (must be within [0, ${hardCap}]).`,
    };
  }
  return {
    ok: true,
    torqueRatio: Number(requested.toFixed(4)),
    reason: "Desktop-safe torqueRatio verified.",
  };
}

export function checkDoaHardwareMute(
  input: {
    readonly satelliteId?: string;
    readonly hardwareMuted?: boolean;
    readonly hardwareMuteState?: HardwareMuteState;
  },
  wyomingRouter: WyomingMultiRoomRouter | null,
): string | null {
  if (
    input.hardwareMuted === true ||
    input.hardwareMuteState === "muted" ||
    input.hardwareMuteState === "unknown"
  ) {
    return "4-mic DoA turn-to-speaker suppressed: electrical hardware mute is active or unconfirmed.";
  }
  if (!wyomingRouter) return null;
  const snap = wyomingRouter.snapshot();
  if (input.satelliteId !== undefined) {
    const sat = snap.satellites.find((s) => s.satelliteId === input.satelliteId);
    if (!sat) {
      return `4-mic DoA suppressed: unknown/unregistered Wyoming satellite "${withoutSecrets(String(input.satelliteId)).slice(0, 48)}".`;
    }
    if (sat.hardwareMuteState !== "unmuted") {
      return `4-mic DoA suppressed: Wyoming satellite "${sat.satelliteId}" hardwareMuteState="${sat.hardwareMuteState}".`;
    }
    return null;
  }
  if (snap.satellites.length > 0) {
    if (snap.activeSatelliteId === null) {
      return "4-mic DoA suppressed: no active unmuted Wyoming Voice PE satellite.";
    }
    const activeSat = snap.satellites.find((s) => s.satelliteId === snap.activeSatelliteId);
    if (!activeSat || activeSat.hardwareMuteState !== "unmuted") {
      return `4-mic DoA suppressed: active Wyoming satellite "${snap.activeSatelliteId}" is not confirmed unmuted.`;
    }
  }
  return null;
}

export function computeDoaTargetPose(
  doaDegrees: number,
  bounds: Readonly<Record<ReachyJointName, ReachyJointBound>>,
): {
  readonly signedAzimuth: number;
  readonly pose: Partial<ReachyMiniPose>;
} {
  const signedAzimuth = normalizeSignedAngleDeg(doaDegrees);
  // Split large azimuth turns smoothly: body handles 70% beyond +-15°, head tracks fine residual.
  let targetBodyYaw = 0;
  let targetHeadYaw: number;
  if (Math.abs(signedAzimuth) > 15) {
    targetBodyYaw = Math.max(
      bounds.bodyYawDeg.min,
      Math.min(bounds.bodyYawDeg.max, signedAzimuth * 0.72),
    );
    targetHeadYaw = Math.max(
      bounds.yawDeg.min,
      Math.min(bounds.yawDeg.max, signedAzimuth - targetBodyYaw),
    );
  } else {
    targetHeadYaw = Math.max(
      bounds.yawDeg.min,
      Math.min(bounds.yawDeg.max, signedAzimuth),
    );
  }
  return {
    signedAzimuth,
    pose: {
      bodyYawDeg: Number(targetBodyYaw.toFixed(3)),
      yawDeg: Number(targetHeadYaw.toFixed(3)),
      pitchDeg: -3,
      leftAntennaDeg: 10,
      rightAntennaDeg: -10,
    },
  };
}

export function computeGazeTargetPose(
  input: {
    readonly azimuthDeg: number;
    readonly elevationDeg: number;
    readonly distanceMm?: number;
  },
  currentBodyYawDeg: number,
): { readonly az: number; readonly pose: Partial<ReachyMiniPose> } {
  const az = normalizeSignedAngleDeg(input.azimuthDeg);
  const bodyYawDeg = Math.abs(az) > 30 ? az * 0.65 : currentBodyYawDeg;
  const yawDeg = az - bodyYawDeg;
  // Positive elevation looks up -> negative pitchDeg in Reachy convention (+pitch bows head down).
  const pitchDeg = -input.elevationDeg;
  const headXMm = input.distanceMm !== undefined && input.distanceMm < 600 ? 6 : 2;
  return {
    az,
    pose: {
      headXMm,
      bodyYawDeg,
      yawDeg,
      pitchDeg,
      rollDeg: Number((yawDeg * 0.12).toFixed(3)),
    },
  };
}

export interface ReachyCameraCaptureState {
  readonly transport: ReachyMiniTransport | null;
  readonly estopLatched: boolean;
  readonly estopPinAsserted: boolean;
  readonly heartbeatFaultLatched: boolean;
  readonly sleepLocked: boolean;
  readonly cameraEnabled: boolean;
  readonly safetyEpoch: number;
}

export interface ReachyCameraCaptureContext {
  getState(): ReachyCameraCaptureState;
  resolveLivePrivacyFlags(): ReachyPrivacyFlags;
  anyPrivacyTriggerActive(flags: ReachyPrivacyFlags): boolean;
  checkWatchdog(): { readonly healthy: boolean };
  addZeroizedBytes(bytes: number): void;
  addActiveBuffer(buf: Uint8Array): void;
  deleteActiveBuffer(buf: Uint8Array): void;
  incrementCapturedFrames(): void;
  nowMs(): number;
}

export async function captureReachyCameraFrameOp<T = ReachyRamCameraFrameHandle>(
  ctx: ReachyCameraCaptureContext,
  options?: {
    readonly width?: number;
    readonly height?: number;
    readonly consumer?: (frame: Readonly<{
      frameId: string;
      width: number;
      height: number;
      bytes: Uint8Array;
    }>) => Promise<T> | T;
  },
): Promise<
  | {
      readonly ok: true;
      readonly result: T;
      readonly zeroization?: ReachyCameraZeroizationReceipt;
    }
  | {
      readonly ok: false;
      readonly code: ReachyErrorCode;
      readonly reason: string;
    }
> {
  const state = ctx.getState();
    if (!state.transport) {
      return { ok: false, code: "REACHY_NOT_CONFIGURED", reason: "Reachy Mini is not connected." };
    }
    if (state.estopLatched) {
      return {
        ok: false,
        code: "REACHY_ESTOP_LATCHED",
        reason: "Camera capture blocked while hardware E-stop is latched.",
      };
    }
    const livePrivacy = ctx.resolveLivePrivacyFlags();
    if (state.sleepLocked || ctx.anyPrivacyTriggerActive(livePrivacy) || !state.cameraEnabled) {
      return {
        ok: false,
        code: "REACHY_CAMERA_DISABLED",
        reason: "Camera is hard-disabled during privacy/game sleep mode or hands-off.",
      };
    }
    const wd = ctx.checkWatchdog();
    if (!wd.healthy) {
      return {
        ok: false,
        code: "REACHY_WATCHDOG_TIMEOUT",
        reason: "Camera capture blocked by watchdog heartbeat timeout.",
      };
    }
    if (!state.transport.captureCameraFrame) {
      return {
        ok: false,
        code: "REACHY_CAMERA_DISABLED",
        reason: `Transport "${state.transport.kind}" does not expose a local camera feed.`,
      };
    }

    const width = options?.width ?? 160;
    const height = options?.height ?? 120;
    if (
      !Number.isInteger(width) ||
      !Number.isInteger(height) ||
      width < 1 ||
      height < 1 ||
      width > REACHY_MAX_CAMERA_WIDTH ||
      height > REACHY_MAX_CAMERA_HEIGHT ||
      width * height * 4 > REACHY_MAX_CAMERA_FRAME_BYTES
    ) {
      return {
        ok: false,
        code: "REACHY_CAMERA_LIMIT_EXCEEDED",
        reason: `Requested camera dimensions ${String(width)}x${String(height)} exceed bounded RAM cap.`,
      };
    }

    const epochBefore = state.safetyEpoch;
    const transportBefore = state.transport;
    const rawBytes = await Promise.resolve(state.transport.captureCameraFrame(width, height));

    // Post-await TOCTOU re-verification: if E-stop, watchdog, disconnect, or privacy shutter
    // activated while the frame capture was in-flight, zeroize immediately and fail closed!
    const post = ctx.getState();
    const livePrivacyAfter = ctx.resolveLivePrivacyFlags();
    const postStateTripped =
      post.safetyEpoch !== epochBefore ||
      post.transport !== transportBefore ||
      !post.transport ||
      post.estopLatched ||
      post.estopPinAsserted ||
      post.heartbeatFaultLatched ||
      post.sleepLocked ||
      !post.cameraEnabled ||
      ctx.anyPrivacyTriggerActive(livePrivacyAfter);
    if (postStateTripped) {
      const zeroed = zeroizeUint8ArrayInPlace(rawBytes);
      ctx.addZeroizedBytes(zeroed.bytesZeroized);
      const code: ReachyErrorCode =
        post.estopLatched || post.estopPinAsserted
          ? "REACHY_ESTOP_LATCHED"
          : post.heartbeatFaultLatched
            ? "REACHY_WATCHDOG_TIMEOUT"
            : !post.transport
              ? "REACHY_NOT_CONFIGURED"
              : "REACHY_CAMERA_DISABLED";
      return {
        ok: false,
        code,
        reason:
          "Camera frame discarded and zeroized in-place: E-stop, watchdog, disconnect, or privacy trigger activated mid-capture.",
      };
    }

    if (rawBytes.byteLength === 0 || rawBytes.byteLength > REACHY_MAX_CAMERA_FRAME_BYTES) {
      rawBytes.fill(0);
      return {
        ok: false,
        code: "REACHY_CAMERA_LIMIT_EXCEEDED",
        reason: `Received camera frame size ${rawBytes.byteLength} violates RAM frame cap.`,
      };
    }

    const frameId = `reachy-cam-${randomUUID().slice(0, 10)}`;
    ctx.addActiveBuffer(rawBytes);
    ctx.incrementCapturedFrames();

    let zeroized = false;
    const zeroizeOne = (reason = "post_consume"): ReachyCameraZeroizationReceipt => {
      if (zeroized) {
        return {
          reason,
          framesZeroized: 0,
          bytesZeroized: 0,
          residualNonZeroBytes: 0,
          verifiedZeroResidual: true,
          timestampMs: ctx.nowMs(),
        };
      }
      zeroized = true;
      ctx.deleteActiveBuffer(rawBytes);
      const res = zeroizeUint8ArrayInPlace(rawBytes);
      ctx.addZeroizedBytes(res.bytesZeroized);
      return {
        reason,
        framesZeroized: 1,
        bytesZeroized: res.bytesZeroized,
        residualNonZeroBytes: res.residualNonZeroBytes,
        verifiedZeroResidual: res.residualNonZeroBytes === 0,
        timestampMs: ctx.nowMs(),
      };
    };

    if (options?.consumer) {
      let receipt: ReachyCameraZeroizationReceipt;
      try {
        const result = await Promise.resolve(
          options.consumer({ frameId, width, height, bytes: rawBytes }),
        );
        receipt = zeroizeOne("post_consume");
        return { ok: true, result, zeroization: receipt };
      } catch (err) {
        zeroizeOne("post_consume_error");
        throw err;
      }
    }

    const handle: ReachyRamCameraFrameHandle = {
      frameId,
      width,
      height,
      format: "rgba8",
      byteLength: rawBytes.byteLength,
      capturedAtMs: ctx.nowMs(),
      bytes: rawBytes,
      isZeroized: () => zeroized,
      zeroize: zeroizeOne,
    };

    return { ok: true, result: handle as T };
}

export async function emitReachyMotorFrameOp(
  ctx: {
    readonly transport: ReachyMiniTransport | null;
    readonly estopLatched: boolean;
    readonly estopPinAsserted: boolean;
    readonly currentPose: ReachyMiniPose;
    readonly limits: ReachyKinematicsLimits;
    readonly bounds: Readonly<Record<ReachyJointName, ReachyJointBound>>;
    readonly maxTorqueCap: number;
    nextFrameSeq(): number;
    nowMs(): number;
    onEstopInAck(): void;
    onFrameAccepted(pose: ReachyMiniPose): void;
  },
  input: {
    readonly nextPose: ReachyMiniPose;
    readonly dtSec: number;
    readonly torqueRatio: number;
    readonly mode: ReachyMotorFrame["mode"];
    readonly linearVelMmPerSec: number;
    readonly maxAngularVelDegPerSec: number;
    readonly reason: string;
  },
): Promise<{ readonly ok: boolean; readonly code?: ReachyErrorCode; readonly reason: string }> {
  if (!ctx.transport) {
    return { ok: false, code: "REACHY_NOT_CONFIGURED", reason: "Reachy Mini is not connected." };
  }
  if (ctx.estopLatched || ctx.estopPinAsserted) {
    return {
      ok: false,
      code: "REACHY_ESTOP_LATCHED",
      reason: "Refused motor frame emission: hardware E-stop is latched.",
    };
  }

  const seq = ctx.nextFrameSeq();
  const frame: ReachyMotorFrame = {
    frameId: `reachy-frame-${seq}`,
    seq,
    timestampMs: ctx.nowMs(),
    dtSec: input.dtSec,
    pose: input.nextPose,
    torqueRatio: input.torqueRatio,
    mode: input.mode,
    linearVelMmPerSec: input.linearVelMmPerSec,
    maxAngularVelDegPerSec: input.maxAngularVelDegPerSec,
    reason: input.reason,
  };

  // Final hard invariant check BEFORE touching the wire!
  const envCheck = isMotorFrameWithinEnvelopeWithBounds(
    ctx.currentPose,
    frame,
    ctx.limits,
    ctx.bounds,
    ctx.maxTorqueCap,
  );
  if (!envCheck.withinEnvelope) {
    return {
      ok: false,
      code: "REACHY_INVALID_KINEMATICS",
      reason: `Refused out-of-envelope motor frame: ${envCheck.violations.join(", ")}.`,
    };
  }

  try {
    const ack = await ctx.transport.sendMotorFrame(frame);
    if (ack.estopPinAsserted) {
      ctx.onEstopInAck();
      return {
        ok: false,
        code: "REACHY_ESTOP_LATCHED",
        reason: "Hardware E-stop asserted by robot during frame dispatch.",
      };
    }
    if (!ack.accepted) {
      return {
        ok: false,
        code: "REACHY_TRANSPORT_ERROR",
        reason: ack.reason ?? "Transport rejected motor frame.",
      };
    }
    ctx.onFrameAccepted(isValidFinitePose(ack.appliedPose) ? { ...ack.appliedPose } : { ...frame.pose });
    return { ok: true, reason: "Motor frame accepted." };
  } catch (err) {
    if (err instanceof HomeClusterFabricError && err.code === "MITM_CERT_PIN_MISMATCH") {
      return {
        ok: false,
        code: "REACHY_MTLS_PIN_MISMATCH",
        reason: err.message,
      };
    }
    return {
      ok: false,
      code: "REACHY_TRANSPORT_ERROR",
      reason: err instanceof Error ? err.message : String(err),
    };
  }
}

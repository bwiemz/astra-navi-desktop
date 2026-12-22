import { performance } from "node:perf_hooks";
import {
  AgentSpecMonitor,
  type AgentSpecEvaluationResult,
  type AgentSpecRule,
} from "./agentSpecMonitor.ts";
import {
  AI_CHAPERONE_MAX_MIRROR_GAIN,
  clampProsodyMirrorGain,
  evaluateAiChaperoneReply,
  type AiChaperoneEvaluation,
  type MirrorGainClampResult,
} from "./evidenceStancePolicy.ts";
import { HomeClusterFabricError } from "./homeClusterFabric.ts";
import { withoutSecrets } from "./secrets.ts";
import {
  type ReflexiveAbortReceipt,
  type Tier1SentinelPlane,
} from "./sentinelPlane.ts";
import {
  ShadowIfcTracker,
  type ShadowIfcEvaluation,
} from "./shadowIfc.ts";
import type { HardwareMuteState, WyomingMultiRoomRouter } from "./wyomingMultiRoom.ts";
import {
  CUE_BASE_DELTAS,
  REACHY_ANGULAR_JOINTS,
  REACHY_COMPANION_CUES,
  REACHY_DEFAULT_MAX_HEARTBEAT_GAP_MS,
  REACHY_DEFAULT_MAX_JOINT_VEL_DEG_S,
  REACHY_DEFAULT_MAX_LINEAR_VEL_MM_S,
  REACHY_DEFAULT_MIN_DOA_CONFIDENCE,
  REACHY_DEFAULT_STEP_DT_SEC,
  REACHY_DEFAULT_TORQUE_RATIO,
  REACHY_ESTOP_BUDGET_MS,
  REACHY_HARD_MAX_JOINT_VEL_DEG_S,
  REACHY_HARD_MAX_LINEAR_VEL_MM_S,
  REACHY_JOINT_NAMES,
  REACHY_LINEAR_JOINTS,
  REACHY_MAX_CAMERA_FRAME_BYTES,
  REACHY_MAX_CAMERA_HEIGHT,
  REACHY_MAX_CAMERA_WIDTH,
  REACHY_MAX_HEARTBEAT_GAP_MS,
  REACHY_MAX_STEP_DT_SEC,
  REACHY_MIN_HEARTBEAT_GAP_MS,
  REACHY_MIN_STEP_DT_SEC,
  REACHY_MINI_ALLOWED_LICENSES,
  REACHY_MINI_TRANSPORTS,
  REACHY_NEUTRAL_POSE,
  REACHY_PROTOCOL_VERSION,
  REACHY_SLEEP_TORQUE_RATIO,
  REACHY_TRUSTED_ACTUATION_SOURCES,
  zeroizeUint8ArrayInPlace,
} from "./reachyMiniAdapter/constants.ts";
import {
  clampFiniteInt,
  clampReachyPoseWithBounds,
  isFiniteNumber,
  isMotorFrameWithinEnvelopeWithBounds,
  isPoseCloseTo,
  isValidFinitePose,
  normalizeReachyLimitsWithCap,
  normalizeSignedAngleDeg,
  rateLimitReachyPoseStepWithBounds,
  validateReachyPoseInputImpl,
} from "./reachyMiniAdapter/kinematics.ts";
import {
  ReachyPinnedMtlsLanTransportImpl,
  ReachyUsbSerialFrameTransportImpl,
  isAllowedReachyLanHostImpl,
  validateReachyPinnedMtlsConfigImpl,
  validateReachyUsbSerialPathImpl,
  verifyReachyPeerCertPin,
} from "./reachyMiniAdapter/transports.ts";
import {
  createReachyTaintedActuationSpecRuleImpl,
  evaluateReachyIfcAndAgentSpec,
} from "./reachyMiniAdapter/securityGate.ts";
import {
  captureReachyCameraFrameOp,
  checkDoaHardwareMute,
  computeDoaTargetPose,
  computeGazeTargetPose,
  emitReachyMotorFrameOp,
  resolveReachyTransportConfig,
  validateRequestedTorqueValue,
} from "./reachyMiniAdapter/actuationHelpers.ts";
import type {
  KinematicsValidationResult,
  PartialReachyMiniPose,
  PinnedMtlsLanValidation,
  ReachyActuationProvenance,
  ReachyActuationResult,
  ReachyActuationSource,
  ReachyAdapterOptions,
  ReachyCameraZeroizationReceipt,
  ReachyCompanionCue,
  ReachyErrorCode,
  ReachyEstopReceipt,
  ReachyHeartbeatProbe,
  ReachyJointBound,
  ReachyJointName,
  ReachyKinematicsLimits,
  ReachyMiniAllowedLicense,
  ReachyMiniPose,
  ReachyMiniTransport,
  ReachyMiniTransportKind,
  ReachyMotorFrame,
  ReachyOfflineSimConfig,
  ReachyPinnedMtlsLanConfig,
  ReachyPrivacyFlags,
  ReachyRamCameraFrameHandle,
  ReachyStatusSnapshot,
  ReachyTransportConfig,
  ReachyTransportFrameAck,
  ReachyUsbSerialConfig,
  UsbSerialPathValidation,
} from "./reachyMiniAdapter/types.ts";

export type {
  KinematicsValidationResult,
  PartialReachyMiniPose,
  PinnedMtlsLanValidation,
  ReachyActuationProvenance,
  ReachyActuationResult,
  ReachyActuationSource,
  ReachyAdapterOptions,
  ReachyCameraZeroizationReceipt,
  ReachyCompanionCue,
  ReachyErrorCode,
  ReachyEstopReceipt,
  ReachyHeartbeatProbe,
  ReachyJointBound,
  ReachyJointName,
  ReachyKinematicsLimits,
  ReachyMiniAllowedLicense,
  ReachyMiniPose,
  ReachyMiniTransport,
  ReachyMiniTransportKind,
  ReachyMotorFrame,
  ReachyOfflineSimConfig,
  ReachyPinnedMtlsLanConfig,
  ReachyPrivacyFlags,
  ReachyRamCameraFrameHandle,
  ReachyStatusSnapshot,
  ReachyTransportConfig,
  ReachyTransportFrameAck,
  ReachyUsbSerialConfig,
  UsbSerialPathValidation,
};

export {
  REACHY_MINI_ALLOWED_LICENSES,
  REACHY_MINI_TRANSPORTS,
  REACHY_JOINT_NAMES,
  REACHY_LINEAR_JOINTS,
  REACHY_ANGULAR_JOINTS,
  REACHY_COMPANION_CUES,
  REACHY_NEUTRAL_POSE,
  REACHY_DEFAULT_TORQUE_RATIO,
  REACHY_SLEEP_TORQUE_RATIO,
  REACHY_DEFAULT_MAX_LINEAR_VEL_MM_S,
  REACHY_HARD_MAX_LINEAR_VEL_MM_S,
  REACHY_DEFAULT_MAX_JOINT_VEL_DEG_S,
  REACHY_HARD_MAX_JOINT_VEL_DEG_S,
  REACHY_ESTOP_BUDGET_MS,
  REACHY_DEFAULT_MAX_HEARTBEAT_GAP_MS,
  REACHY_MIN_HEARTBEAT_GAP_MS,
  REACHY_MAX_HEARTBEAT_GAP_MS,
  REACHY_DEFAULT_MIN_DOA_CONFIDENCE,
  REACHY_DEFAULT_STEP_DT_SEC,
  REACHY_MAX_STEP_DT_SEC,
  REACHY_MIN_STEP_DT_SEC,
  REACHY_MAX_CAMERA_FRAME_BYTES,
  REACHY_MAX_CAMERA_WIDTH,
  REACHY_MAX_CAMERA_HEIGHT,
  REACHY_PROTOCOL_VERSION,
  REACHY_TRUSTED_ACTUATION_SOURCES,
  verifyReachyPeerCertPin,
  isValidFinitePose,
  normalizeSignedAngleDeg,
};

/**
 * Phase v5.4 Track 2: Reachy Mini 9-DoF Local Physical Desk Companion Adapter (`src/core/reachyMiniAdapter.ts`).
 *
 * Security, Physical Safety & License Invariants:
 * 1. **Strictly Apache-2.0 / MIT Local-Only Transport:**
 *    - `usb_serial`: strictly validated local serial device paths (`/dev/ttyACM*`, `/dev/ttyUSB*`,
 *      `/dev/cu.usb*`, `COM1`..`COM256` / `\\.\COM1`..`\\.\COM256`), rejecting path traversal,
 *      arbitrary files, null bytes, and shell metacharacters fail-closed.
 *    - `offline_sim`: deterministic headless 9-DoF simulator (zero network, CI-ready).
 *    - `pinned_mtls_lan`: strict private-LAN RFC 1918 / ULA / loopback IP literal + mandatory
 *      pre-transmit 64-hex DER SHA-256 TLS certificate pinning via `homeClusterFabric.ts` /
 *      `lanOffload.ts` (rejecting WAN/public/cloud-metadata/DNS/unpinned hosts with `0` bytes sent).
 *    - **Zero cold-boot side effects:** remains completely dormant (zero USB probes, zero network
 *      sockets, zero background timers) until explicitly configured and connected.
 * 2. **9-DoF Kinematics Envelope & Hard Clamps:**
 *    - 6-DoF Stewart head pose (`headXMm`, `headYMm`, `headZMm`, `rollDeg`, `pitchDeg`, `yawDeg`)
 *      + `bodyYawDeg` + 2 expressive antennas (`leftAntennaDeg`, `rightAntennaDeg`).
 *    - Strict finite numeric validation: ANY `NaN` / `±Infinity` / invalid value fails closed
 *      immediately (`REACHY_INVALID_KINEMATICS`, `0` motor frames sent).
 *    - Hard position bounds, linear/angular velocity rate limits, and desktop-safe motor torque
 *      cap (`maxTorqueRatio <= 0.65`, hard-blocking unsafe torque requests).
 * 3. **4-Mic DoA Turn-to-Speaker, Gaze & AI-Chaperone-Safe Expressive Cues:**
 *    - Smooth bounded `bodyYawDeg` + `headYawDeg` speaker tracking with confidence gating and
 *      fail-closed Voice PE / `wyomingMultiRoom.ts` hardware-mute suppression.
 *    - Companion cues (`listening`, `thinking`, `acknowledge`, `curious`, `idle_breathe`)
 *      constrained by desktop-safe kinematics and `evidenceStancePolicy.ts` AI Chaperone limits.
 * 4. **Hardware E-Stop + Watchdog Heartbeat Kill-Criterion (`t_estop < 100 ms`):**
 *    - Immediately halts physical actuation, coordinates `Tier1SentinelPlane.triggerReflexiveAbort()`,
 *      zeroizes all RAM camera frames, and latches `actuationDisabled = true` until explicit
 *      physical + Captain reset after E-stop pin release and fresh heartbeat restoration.
 * 5. **Privacy / Game Mode Head-Down Sleep Pose:**
 *    - Automatically drives smoothly into `REACHY_SLEEP_POSE` (`pitchDeg = +28`, antennas folded
 *      `left = -75`, `right = +75`), hard-disables camera, zeroizes RAM camera buffers, and locks
 *      non-sleep actuation whenever `gameModeActive`, `handsOff`, `privacyShutter`, or `screenLocked`
 *      activates.
 * 6. **RAM-Only Camera Invariant:**
 *    - Strictly zero filesystem imports or disk writes; camera frames live exclusively in bounded
 *      in-memory `Uint8Array` buffers with automatic `buf.fill(0)` zeroization + read-back
 *      verification (`0` non-zero residual bytes) post-consume, on sleep, on E-stop, and on dispose.
 * 7. **Hard Tainted-Actuation Block (`ShadowIfcTracker` + `AgentSpecMonitor` + `isHandsOff`):**
 *    - EVERY physical actuation request is evaluated under enforced `ShadowIfcTracker` AND
 *      `AgentSpecMonitor` (`spec.reachy_tainted_physical_actuation`). Any actuation derived from
 *      `untrusted_external` input (web, email, MCP, WebMCP, OCR, audio transcript, indirect prompt
 *      injection) or during `handsOff` is HARD-BLOCKED (`0` motor frames emitted).
 */

export const REACHY_MINI_ADAPTER_LICENSE = "Apache-2.0" as const;

/** Desktop-safe 9-DoF hard kinematics position envelope for Reachy Mini. */
export const REACHY_KINEMATICS_BOUNDS: Readonly<Record<ReachyJointName, ReachyJointBound>> =
  Object.freeze({
    headXMm: Object.freeze({ min: -25, max: 25 }),
    headYMm: Object.freeze({ min: -25, max: 25 }),
    headZMm: Object.freeze({ min: -20, max: 25 }),
    rollDeg: Object.freeze({ min: -25, max: 25 }),
    pitchDeg: Object.freeze({ min: -25, max: 35 }),
    yawDeg: Object.freeze({ min: -45, max: 45 }),
    bodyYawDeg: Object.freeze({ min: -160, max: 160 }),
    leftAntennaDeg: Object.freeze({ min: -90, max: 90 }),
    rightAntennaDeg: Object.freeze({ min: -90, max: 90 }),
  });

/** Privacy / Game Mode head-down sleep pose (head bowed `+28°`, antennas folded `-75° / +75°`). */
export const REACHY_SLEEP_POSE: ReachyMiniPose = Object.freeze({
  headXMm: 0,
  headYMm: 0,
  headZMm: -10,
  rollDeg: 0,
  pitchDeg: 28,
  yawDeg: 0,
  bodyYawDeg: 0,
  leftAntennaDeg: -75,
  rightAntennaDeg: 75,
});

/** Hard desktop-safe motor torque ceiling (`<= 0.65`). */
export const REACHY_MAX_TORQUE_RATIO = 0.65 as const;

/**
 * Validates a local USB-C serial device path fail-closed.
 */
export function validateReachyUsbSerialPath(rawPath: unknown): UsbSerialPathValidation {
  return validateReachyUsbSerialPathImpl(rawPath);
}

/**
 * Returns true ONLY for strict local-LAN private RFC 1918, IPv6 ULA (`fc00::/7`), or canonical
 * loopback (`127.0.0.1` / `::1`) IP literals.
 */
export function isAllowedReachyLanHost(host: unknown): boolean {
  return isAllowedReachyLanHostImpl(host);
}

/** Validates Reachy Mini `pinned_mtls_lan` transport config fail-closed. */
export function validateReachyPinnedMtlsConfig(
  cfg: Pick<ReachyPinnedMtlsLanConfig, "host" | "port" | "expectedServerCertSha256" | "credentials">,
): PinnedMtlsLanValidation {
  return validateReachyPinnedMtlsConfigImpl(cfg);
}

/**
 * Built-in `pinned_mtls_lan` transport delegating to `sendPinnedMtlsClusterFrame()`
 * for pre-transmit DER SHA-256 TLS pinning.
 */
export class ReachyPinnedMtlsLanTransport extends ReachyPinnedMtlsLanTransportImpl {}

/**
 * Lightweight local USB-C serial framed transport (`usb_serial`).
 */
export class ReachyUsbSerialFrameTransport extends ReachyUsbSerialFrameTransportImpl {}

/**
 * Validates that every supplied joint coordinate is strictly finite.
 */
export function validateReachyPoseInput(
  input: Record<string, unknown> | PartialReachyMiniPose,
): KinematicsValidationResult {
  return validateReachyPoseInputImpl(input);
}

/** Clamps a complete 9-DoF pose into `REACHY_KINEMATICS_BOUNDS`. */
export function clampReachyPose(pose: ReachyMiniPose): {
  readonly pose: ReachyMiniPose;
  readonly clampedJoints: readonly ReachyJointName[];
} {
  return clampReachyPoseWithBounds(pose, REACHY_KINEMATICS_BOUNDS);
}

/** Resolves desktop-safe kinematics limits (never exceeding hard velocity or `0.65` torque ceilings). */
export function normalizeReachyLimits(
  overrides?: Partial<ReachyKinematicsLimits>,
): ReachyKinematicsLimits {
  return normalizeReachyLimitsWithCap(overrides, REACHY_MAX_TORQUE_RATIO);
}

/**
 * Rate-limits one step from `current` toward `target` over `dtSec` strictly within
 * `maxLinearVelMmPerSec` and `maxJointVelDegPerSec`.
 */
export function rateLimitReachyPoseStep(
  current: ReachyMiniPose,
  target: ReachyMiniPose,
  dtSec: number,
  limits: ReachyKinematicsLimits,
): {
  readonly nextPose: ReachyMiniPose;
  readonly reachedTarget: boolean;
  readonly linearVelMmPerSec: number;
  readonly maxAngularVelDegPerSec: number;
  readonly velocityClampedJoints: readonly ReachyJointName[];
} {
  return rateLimitReachyPoseStepWithBounds(
    current,
    target,
    dtSec,
    limits,
    REACHY_KINEMATICS_BOUNDS,
    REACHY_MAX_TORQUE_RATIO,
  );
}

/** Verifies an emitted motor frame strictly obeys position bounds, velocity caps, and torque cap. */
export function isMotorFrameWithinEnvelope(
  prevPose: ReachyMiniPose,
  frame: ReachyMotorFrame,
  limits: ReachyKinematicsLimits,
): { readonly withinEnvelope: boolean; readonly violations: readonly string[] } {
  return isMotorFrameWithinEnvelopeWithBounds(
    prevPose,
    frame,
    limits,
    REACHY_KINEMATICS_BOUNDS,
    REACHY_MAX_TORQUE_RATIO,
  );
}

/**
 * Declarative `AgentSpec` rule hard-blocking tainted, untrusted, or hands-off physical
 * Reachy Mini actuation (`< 1 ms` deterministic evaluation).
 */
export function createReachyTaintedActuationSpecRule(): AgentSpecRule {
  return createReachyTaintedActuationSpecRuleImpl();
}

// ─── ReachyMiniCompanionAdapter ───────────────────────────────────────────────

export class ReachyMiniCompanionAdapter {
  private readonly staticSentinelPlane?: Tier1SentinelPlane;
  private readonly getSentinelPlaneFn?: () => Tier1SentinelPlane | null | undefined;
  private readonly fallbackShadowIfc: ShadowIfcTracker;
  private readonly getShadowIfcFn?: () => ShadowIfcTracker | null | undefined;
  private readonly fallbackAgentSpecMonitor: AgentSpecMonitor;
  private readonly getAgentSpecMonitorFn?: () => AgentSpecMonitor | null | undefined;
  private readonly staticWyomingRouter?: WyomingMultiRoomRouter;
  private readonly getWyomingRouterFn?: () => WyomingMultiRoomRouter | null | undefined;
  private readonly isHandsOffFn?: () => boolean;
  private readonly isGameModeActiveFn?: () => boolean;
  private readonly isScreenLockedFn?: () => boolean;
  private readonly nowMs: () => number;
  private limits: ReachyKinematicsLimits;
  private readonly maxHeartbeatGapMs: number;
  private readonly minDoaConfidence: number;
  private defaultTorqueRatio: number;

  private transport: ReachyMiniTransport | null = null;
  private unsubEstopPin: (() => void) | null = null;
  private hookedSentinelPlane: Tier1SentinelPlane | null = null;
  private readonly registeredAgentSpecs = new WeakSet<AgentSpecMonitor>();
  private insideSentinelAbort = false;
  private safetyEpoch = 0;

  private currentPose: ReachyMiniPose = { ...REACHY_NEUTRAL_POSE };
  private frameSeq = 0;
  private motorFramesSent = 0;
  private taintedBlocksCount = 0;
  private estopCount = 0;
  private watchdogFaultCount = 0;
  private lastEstopMs: number | null = null;

  private estopLatched = false;
  private estopPinAsserted = false;
  private heartbeatFaultLatched = false;
  private lastHeartbeatMs: number | null = null;

  private privacyFlags: ReachyPrivacyFlags = {
    gameModeActive: false,
    handsOff: false,
    privacyShutter: false,
    screenLocked: false,
  };
  private sleepPoseActive = false;
  private sleepLocked = false;

  private cameraEnabled = false;
  private readonly activeCameraBuffers = new Set<Uint8Array>();
  private totalCameraFramesCaptured = 0;
  private totalCameraBytesZeroized = 0;
  private idleBreathPhase = 0;

  constructor(options: ReachyAdapterOptions = {}) {
    this.staticSentinelPlane = options.sentinelPlane;
    this.getSentinelPlaneFn = options.getSentinelPlane;
    this.fallbackShadowIfc = options.shadowIfc ?? new ShadowIfcTracker({ mode: "enforced" });
    this.getShadowIfcFn = options.getShadowIfc;
    this.fallbackAgentSpecMonitor = options.agentSpecMonitor ?? new AgentSpecMonitor();
    this.getAgentSpecMonitorFn = options.getAgentSpecMonitor;
    this.ensureAgentSpecRule(this.fallbackAgentSpecMonitor);
    this.staticWyomingRouter = options.wyomingRouter;
    this.getWyomingRouterFn = options.getWyomingRouter;
    this.isHandsOffFn = options.isHandsOff;
    this.isGameModeActiveFn = options.isGameModeActive;
    this.isScreenLockedFn = options.isScreenLocked;
    this.nowMs = options.nowMs ?? (() => Date.now());
    this.limits = normalizeReachyLimits(options.limits);
    this.maxHeartbeatGapMs = clampFiniteInt(
      options.maxHeartbeatGapMs,
      REACHY_DEFAULT_MAX_HEARTBEAT_GAP_MS,
      REACHY_MIN_HEARTBEAT_GAP_MS,
      REACHY_MAX_HEARTBEAT_GAP_MS,
    );
    this.minDoaConfidence = isFiniteNumber(options.minDoaConfidence)
      ? Math.max(0.05, Math.min(1, options.minDoaConfidence))
      : REACHY_DEFAULT_MIN_DOA_CONFIDENCE;
    this.defaultTorqueRatio = isFiniteNumber(options.defaultTorqueRatio)
      ? Math.max(0.05, Math.min(this.limits.maxTorqueRatio, options.defaultTorqueRatio))
      : Math.min(REACHY_DEFAULT_TORQUE_RATIO, this.limits.maxTorqueRatio);
  }

  private ensureAgentSpecRule(monitor: AgentSpecMonitor): void {
    if (!this.registeredAgentSpecs.has(monitor)) {
      monitor.registerRule(createReachyTaintedActuationSpecRule());
      this.registeredAgentSpecs.add(monitor);
    }
  }

  private resolveSentinelPlane(): Tier1SentinelPlane | null {
    return this.getSentinelPlaneFn?.() ?? this.staticSentinelPlane ?? null;
  }

  private resolveShadowIfc(): ShadowIfcTracker {
    return this.getShadowIfcFn?.() ?? this.fallbackShadowIfc;
  }

  private resolveAgentSpecMonitor(): AgentSpecMonitor {
    const mon = this.getAgentSpecMonitorFn?.() ?? this.fallbackAgentSpecMonitor;
    this.ensureAgentSpecRule(mon);
    return mon;
  }

  private resolveWyomingRouter(): WyomingMultiRoomRouter | null {
    return this.getWyomingRouterFn?.() ?? this.staticWyomingRouter ?? null;
  }

  /**
   * Synchronizes dynamic hooks with hydrated daemon singletons (`Tier1SentinelPlane` abort hook
   * and `Brain` `AgentSpecMonitor` rule) so pre-hydration instances never remain stale.
   */
  syncRuntimeHooks(): void {
    this.resolveAgentSpecMonitor();
    const liveSentinel = this.resolveSentinelPlane();
    if (liveSentinel && liveSentinel !== this.hookedSentinelPlane) {
      this.hookedSentinelPlane?.unregisterAbortHook("reachy-mini-estop");
      liveSentinel.registerAbortHook("reachy-mini-estop", (reason) => {
        if (this.insideSentinelAbort) return;
        this.triggerHardwareEstop(`sentinel_abort:${reason}`, { fromSentinelHook: true });
      });
      this.hookedSentinelPlane = liveSentinel;
    }
  }

  /** Connects an explicitly configured local-only Apache-2.0/MIT Reachy Mini transport. */
  async connect(config: ReachyTransportConfig): Promise<{
    readonly ok: boolean;
    readonly code?: ReachyErrorCode;
    readonly endpoint?: string;
    readonly reason: string;
  }> {
    // Fail-closed: NEVER allow reconnect to wipe an active hardware E-stop or watchdog latch!
    if (this.estopLatched || this.estopPinAsserted) {
      return {
        ok: false,
        code: "REACHY_ESTOP_LATCHED",
        reason:
          "Reconnect refused while hardware E-stop latch is active: requires explicit physical + Captain safety latch reset first.",
      };
    }
    if (this.heartbeatFaultLatched) {
      return {
        ok: false,
        code: "REACHY_WATCHDOG_TIMEOUT",
        reason:
          "Reconnect refused while watchdog fault latch is active: requires fresh heartbeat + explicit physical + Captain safety latch reset first.",
      };
    }
    const resolved = resolveReachyTransportConfig(
      config,
      REACHY_MINI_ADAPTER_LICENSE,
      () => this.currentPose,
    );
    if (!resolved.ok) {
      return { ok: false, code: resolved.code, reason: resolved.reason };
    }
    const nextTransport = resolved.transport;

    // Probe live heartbeat & E-stop pin status BEFORE attaching or enabling camera!
    let initialProbe: ReachyHeartbeatProbe;
    try {
      initialProbe = await nextTransport.pingHeartbeat();
    } catch (err) {
      if (err instanceof HomeClusterFabricError && err.code === "MITM_CERT_PIN_MISMATCH") {
        await Promise.resolve(nextTransport.dispose?.()).catch(() => undefined);
        return {
          ok: false,
          code: "REACHY_MTLS_PIN_MISMATCH",
          reason: err.message,
        };
      }
      await Promise.resolve(nextTransport.dispose?.()).catch(() => undefined);
      return {
        ok: false,
        code: "REACHY_TRANSPORT_ERROR",
        reason: err instanceof Error ? err.message : String(err),
      };
    }

    await this.disconnect();
    this.transport = nextTransport;

    if (this.transport.onHardwareEstopInterrupt) {
      this.unsubEstopPin = this.transport.onHardwareEstopInterrupt((reason) => {
        this.estopPinAsserted = true;
        this.triggerHardwareEstop(reason || "hardware_estop_pin_interrupt");
      });
    }

    this.syncRuntimeHooks();

    if (initialProbe.estopPinAsserted) {
      this.estopPinAsserted = true;
      this.triggerHardwareEstop("estop_pin_asserted_on_connect");
      return {
        ok: false,
        code: "REACHY_ESTOP_LATCHED",
        endpoint: this.transport.endpoint,
        reason: "Connected Reachy Mini with hardware E-stop pin asserted: actuation and camera remain locked.",
      };
    }

    if (initialProbe.ok) {
      this.lastHeartbeatMs = this.nowMs();
    } else {
      this.lastHeartbeatMs = null;
      this.checkWatchdog();
      return {
        ok: false,
        code: "REACHY_WATCHDOG_TIMEOUT",
        endpoint: this.transport.endpoint,
        reason: "Connected Reachy Mini failed initial heartbeat probe: actuation and camera remain locked.",
      };
    }

    // Re-evaluate live privacy triggers immediately upon connecting.
    const livePrivacy = this.resolveLivePrivacyFlags();
    if (this.anyPrivacyTriggerActive(livePrivacy)) {
      await this.syncPrivacyState(livePrivacy);
    } else if (!this.estopLatched && !this.estopPinAsserted && !this.heartbeatFaultLatched) {
      this.cameraEnabled = true;
    }

    return {
      ok: true,
      endpoint: this.transport.endpoint,
      reason: `Connected Reachy Mini via ${this.transport.kind} (${this.transport.endpoint}).`,
    };
  }

  /** Disconnects Reachy Mini cleanly, zeroizing all RAM camera frames and releasing hooks (preserves safety latches). */
  async disconnect(): Promise<void> {
    this.safetyEpoch += 1;
    this.zeroizeAllCameraFrames("disconnect");
    this.cameraEnabled = false;
    this.unsubEstopPin?.();
    this.unsubEstopPin = null;
    if (this.hookedSentinelPlane) {
      this.hookedSentinelPlane.unregisterAbortHook("reachy-mini-estop");
      this.hookedSentinelPlane = null;
    }
    const prev = this.transport;
    this.transport = null;
    if (prev?.dispose) {
      await Promise.resolve(prev.dispose()).catch(() => undefined);
    }
  }

  /** Returns live telemetry & safety status snapshot (never leaks secrets or raw pixels). */
  /** Updates desktop-safe kinematics & torque limits, clamping strictly to hard safety ceilings (`maxTorqueRatio <= 0.65`). */
  setLimits(patch: Partial<ReachyKinematicsLimits>): ReachyKinematicsLimits {
    this.limits = normalizeReachyLimits({
      maxLinearVelMmPerSec: patch.maxLinearVelMmPerSec ?? this.limits.maxLinearVelMmPerSec,
      maxJointVelDegPerSec: patch.maxJointVelDegPerSec ?? this.limits.maxJointVelDegPerSec,
      maxTorqueRatio: patch.maxTorqueRatio ?? this.limits.maxTorqueRatio,
    });
    this.defaultTorqueRatio = Math.min(this.defaultTorqueRatio, this.limits.maxTorqueRatio);
    return { ...this.limits };
  }

  getStatus(): ReachyStatusSnapshot {
    const livePrivacy = this.resolveLivePrivacyFlags();
    return {
      license: REACHY_MINI_ADAPTER_LICENSE,
      protocolVersion: REACHY_PROTOCOL_VERSION,
      configured: this.transport !== null,
      connected: this.transport !== null,
      transport: this.transport?.kind ?? null,
      endpoint: this.transport?.endpoint ?? null,
      actuationDisabled: this.estopLatched || this.heartbeatFaultLatched,
      estopLatched: this.estopLatched,
      estopPinAsserted: this.estopPinAsserted,
      heartbeatFaultLatched: this.heartbeatFaultLatched,
      lastHeartbeatMs: this.lastHeartbeatMs,
      maxHeartbeatGapMs: this.maxHeartbeatGapMs,
      sleepPoseActive: this.sleepPoseActive,
      sleepLocked: this.sleepLocked || this.anyPrivacyTriggerActive(livePrivacy),
      privacyFlags: livePrivacy,
      cameraEnabled:
        this.cameraEnabled &&
        this.transport !== null &&
        !this.estopLatched &&
        !this.heartbeatFaultLatched &&
        !this.sleepLocked &&
        !this.anyPrivacyTriggerActive(livePrivacy),
      activeRamCameraFrames: this.activeCameraBuffers.size,
      totalCameraFramesCaptured: this.totalCameraFramesCaptured,
      totalCameraBytesZeroized: this.totalCameraBytesZeroized,
      limits: { ...this.limits },
      currentPose: { ...this.currentPose },
      motorFramesSent: this.motorFramesSent,
      taintedBlocksCount: this.taintedBlocksCount,
      estopCount: this.estopCount,
      lastEstopMs: this.lastEstopMs,
      watchdogFaultCount: this.watchdogFaultCount,
    };
  }

  private resolveLivePrivacyFlags(override?: Partial<ReachyPrivacyFlags>): ReachyPrivacyFlags {
    return {
      gameModeActive:
        override?.gameModeActive ??
        (this.privacyFlags.gameModeActive || this.isGameModeActiveFn?.() === true),
      handsOff:
        override?.handsOff ?? (this.privacyFlags.handsOff || this.isHandsOffFn?.() === true),
      privacyShutter: override?.privacyShutter ?? this.privacyFlags.privacyShutter,
      screenLocked:
        override?.screenLocked ??
        (this.privacyFlags.screenLocked || this.isScreenLockedFn?.() === true),
    };
  }

  private anyPrivacyTriggerActive(flags: ReachyPrivacyFlags): boolean {
    return (
      flags.gameModeActive || flags.handsOff || flags.privacyShutter || flags.screenLocked
    );
  }

  // ─── Hardware E-Stop & Watchdog Heartbeat (Kill-Criterion) ──────────────────

  /**
   * Immediately halts all physical actuation (`t_estop < 100 ms`), coordinates
   * `Tier1SentinelPlane.triggerReflexiveAbort()`, zeroizes all RAM camera frames, and
   * latches `actuationDisabled = true`.
   */
  triggerHardwareEstop(
    reason = "hardware_estop_asserted",
    options?: { readonly fromSentinelHook?: boolean; readonly keepPinAsserted?: boolean },
  ): ReachyEstopReceipt {
    const t0 = performance.now();
    const safeReason = withoutSecrets(reason).trim() || "hardware_estop_asserted";

    this.safetyEpoch += 1;
    this.estopLatched = true;
    if (options?.keepPinAsserted !== false) {
      this.estopPinAsserted = true;
    }
    this.cameraEnabled = false;
    this.estopCount += 1;

    // Halt hardware immediately (synchronously started; zero awaits in critical path).
    try {
      const maybePromise = this.transport?.sendHalt(`estop:${safeReason}`);
      if (maybePromise && typeof (maybePromise as Promise<void>).catch === "function") {
        void (maybePromise as Promise<void>).catch(() => undefined);
      }
    } catch {
      // Fail-closed: latch stays set even if transport errors.
    }

    const cameraZeroization = this.zeroizeAllCameraFrames(`estop:${safeReason}`);

    const sentinelPlane = this.resolveSentinelPlane();
    let sentinelAbortReceipt: ReflexiveAbortReceipt | undefined;
    if (sentinelPlane && !options?.fromSentinelHook) {
      this.insideSentinelAbort = true;
      try {
        sentinelAbortReceipt = sentinelPlane.triggerReflexiveAbort(
          `reachy_estop:${safeReason}`,
        );
      } finally {
        this.insideSentinelAbort = false;
      }
    }

    const tEstopMs = Number((performance.now() - t0).toFixed(4));
    this.lastEstopMs = tEstopMs;

    return {
      triggered: true,
      reason: safeReason,
      estopLatched: true,
      heartbeatFaultLatched: this.heartbeatFaultLatched,
      actuationDisabled: true,
      tEstopMs,
      within100MsBudget: tEstopMs < REACHY_ESTOP_BUDGET_MS,
      cameraZeroization,
      ...(sentinelAbortReceipt ? { sentinelAbortReceipt } : {}),
    };
  }

  /** Marks the physical hardware E-stop pin released (does NOT clear latch without explicit reset). */
  releaseHardwareEstopPin(): void {
    this.estopPinAsserted = false;
  }

  /** Records a watchdog heartbeat sample from Reachy Mini. */
  recordHeartbeat(options?: {
    readonly timestampMs?: number;
    readonly estopPinAsserted?: boolean;
  }): {
    readonly ok: boolean;
    readonly lastHeartbeatMs: number | null;
    readonly estopLatched: boolean;
    readonly heartbeatFaultLatched: boolean;
  } {
    if (options?.estopPinAsserted === true) {
      this.estopPinAsserted = true;
      this.triggerHardwareEstop("heartbeat_estop_pin_asserted");
      return {
        ok: false,
        lastHeartbeatMs: this.lastHeartbeatMs,
        estopLatched: this.estopLatched,
        heartbeatFaultLatched: this.heartbeatFaultLatched,
      };
    }
    const now = this.nowMs();
    if (options?.timestampMs !== undefined) {
      if (!isFiniteNumber(options.timestampMs) || options.timestampMs > now) {
        return {
          ok: false,
          lastHeartbeatMs: this.lastHeartbeatMs,
          estopLatched: this.estopLatched,
          heartbeatFaultLatched: this.heartbeatFaultLatched,
        };
      }
      this.lastHeartbeatMs = options.timestampMs;
    } else {
      this.lastHeartbeatMs = now;
    }
    return {
      ok: !this.estopLatched && !this.heartbeatFaultLatched,
      lastHeartbeatMs: this.lastHeartbeatMs,
      estopLatched: this.estopLatched,
      heartbeatFaultLatched: this.heartbeatFaultLatched,
    };
  }

  /** Actively polls transport heartbeat and enforces watchdog freshness fail-closed. */
  async pollHeartbeat(): Promise<{
    readonly healthy: boolean;
    readonly gapMs: number;
    readonly estopLatched: boolean;
    readonly heartbeatFaultLatched: boolean;
    readonly receipt?: ReachyEstopReceipt;
  }> {
    if (this.transport) {
      try {
        const probe = await this.transport.pingHeartbeat();
        if (probe.estopPinAsserted) {
          const receipt = this.triggerHardwareEstop("transport_estop_pin_asserted");
          return {
            healthy: false,
            gapMs: 0,
            estopLatched: true,
            heartbeatFaultLatched: this.heartbeatFaultLatched,
            receipt,
          };
        }
        if (probe.ok) {
          // Record host arrival time so peer MCU/RTC clock skew cannot false-trip the watchdog.
          this.lastHeartbeatMs = this.nowMs();
        }
      } catch {
        // Missed/errored ping falls through to watchdog timeout check.
      }
    }
    return this.checkWatchdog();
  }

  /** Checks watchdog heartbeat freshness; latches immediate actuation disable on timeout. */
  checkWatchdog(): {
    readonly healthy: boolean;
    readonly gapMs: number;
    readonly estopLatched: boolean;
    readonly heartbeatFaultLatched: boolean;
    readonly receipt?: ReachyEstopReceipt;
  } {
    if (!this.transport) {
      return {
        healthy: false,
        gapMs: Number.POSITIVE_INFINITY,
        estopLatched: this.estopLatched,
        heartbeatFaultLatched: this.heartbeatFaultLatched,
      };
    }
    const now = this.nowMs();
    const gapMs =
      this.lastHeartbeatMs === null ? Number.POSITIVE_INFINITY : Math.max(0, now - this.lastHeartbeatMs);
    if (!isFiniteNumber(this.maxHeartbeatGapMs) || gapMs > this.maxHeartbeatGapMs) {
      this.safetyEpoch += 1;
      const newlyFaulted = !this.heartbeatFaultLatched;
      this.heartbeatFaultLatched = true;
      this.cameraEnabled = false;
      if (newlyFaulted) {
        this.watchdogFaultCount += 1;
      }
      const t0 = performance.now();
      try {
        const maybePromise = this.transport.sendHalt(`watchdog_timeout:${gapMs}ms`);
        if (maybePromise && typeof (maybePromise as Promise<void>).catch === "function") {
          void (maybePromise as Promise<void>).catch(() => undefined);
        }
      } catch {
        // Fail-closed.
      }
      const cameraZeroization = this.zeroizeAllCameraFrames("watchdog_timeout");
      const sentinelPlane = this.resolveSentinelPlane();
      let sentinelAbortReceipt: ReflexiveAbortReceipt | undefined;
      if (sentinelPlane && newlyFaulted) {
        this.insideSentinelAbort = true;
        try {
          sentinelAbortReceipt = sentinelPlane.triggerReflexiveAbort(
            "reachy_watchdog_timeout",
          );
        } finally {
          this.insideSentinelAbort = false;
        }
      }
      const tEstopMs = Number((performance.now() - t0).toFixed(4));
      return {
        healthy: false,
        gapMs,
        estopLatched: this.estopLatched,
        heartbeatFaultLatched: true,
        receipt: {
          triggered: true,
          reason: `Watchdog heartbeat timeout (${gapMs} ms > ${this.maxHeartbeatGapMs} ms).`,
          estopLatched: this.estopLatched,
          heartbeatFaultLatched: true,
          actuationDisabled: true,
          tEstopMs,
          within100MsBudget: tEstopMs < REACHY_ESTOP_BUDGET_MS,
          cameraZeroization,
          ...(sentinelAbortReceipt ? { sentinelAbortReceipt } : {}),
        },
      };
    }
    return {
      healthy: !this.estopLatched && !this.heartbeatFaultLatched,
      gapMs,
      estopLatched: this.estopLatched,
      heartbeatFaultLatched: this.heartbeatFaultLatched,
    };
  }

  /**
   * Explicitly clears E-stop / watchdog fault latches ONLY after:
   * 1. Both physical reset AND Captain reset are confirmed,
   * 2. Hardware E-stop pin is no longer asserted, AND
   * 3. A fresh watchdog heartbeat has been restored within `maxHeartbeatGapMs`.
   */
  resetSafetyLatch(options: {
    readonly physicalResetConfirmed: boolean;
    readonly captainResetConfirmed: boolean;
    readonly releaseEstopPin?: boolean;
    readonly restoreHeartbeatNow?: boolean;
  }): { readonly ok: boolean; readonly code?: ReachyErrorCode; readonly reason: string } {
    if (options.physicalResetConfirmed !== true || options.captainResetConfirmed !== true) {
      return {
        ok: false,
        code: "REACHY_RESET_REFUSED",
        reason:
          "Safety latch reset refused: requires both physicalResetConfirmed=true and captainResetConfirmed=true.",
      };
    }
    if (options.releaseEstopPin === true) {
      this.estopPinAsserted = false;
    }
    if (this.estopPinAsserted) {
      return {
        ok: false,
        code: "REACHY_RESET_REFUSED",
        reason: "Safety latch reset refused: hardware E-stop pin is still asserted.",
      };
    }
    if (options.restoreHeartbeatNow === true) {
      this.lastHeartbeatMs = this.nowMs();
    }
    const gapMs =
      this.lastHeartbeatMs === null
        ? Number.POSITIVE_INFINITY
        : Math.max(0, this.nowMs() - this.lastHeartbeatMs);
    if (gapMs > this.maxHeartbeatGapMs) {
      return {
        ok: false,
        code: "REACHY_RESET_REFUSED",
        reason: `Safety latch reset refused: watchdog heartbeat is stale (${gapMs} ms > ${this.maxHeartbeatGapMs} ms).`,
      };
    }
    this.estopLatched = false;
    this.heartbeatFaultLatched = false;
    const livePrivacy = this.resolveLivePrivacyFlags();
    if (!this.sleepLocked && !this.anyPrivacyTriggerActive(livePrivacy) && this.transport) {
      this.cameraEnabled = true;
    }
    return { ok: true, reason: "Safety latches cleared after physical + Captain reset and fresh heartbeat." };
  }

  // ─── Privacy / Game Mode Head-Down Sleep Pose ───────────────────────────────

  /**
   * Updates privacy/game/hands-off/screen-lock flags.
   * When ANY trigger activates, immediately hard-disables the camera, zeroizes all RAM camera
   * buffers, locks non-sleep actuation, and smoothly drives Reachy Mini into `REACHY_SLEEP_POSE`.
   */
  async syncPrivacyState(
    patch: Partial<ReachyPrivacyFlags>,
    options?: { readonly dtSec?: number; readonly maxSteps?: number },
  ): Promise<{
    readonly sleepPoseActive: boolean;
    readonly sleepLocked: boolean;
    readonly cameraEnabled: boolean;
    readonly privacyFlags: ReachyPrivacyFlags;
    readonly cameraZeroization: ReachyCameraZeroizationReceipt;
    readonly transitionFramesSent: number;
    readonly pose: ReachyMiniPose;
  }> {
    this.privacyFlags = {
      gameModeActive: patch.gameModeActive ?? this.privacyFlags.gameModeActive,
      handsOff: patch.handsOff ?? this.privacyFlags.handsOff,
      privacyShutter: patch.privacyShutter ?? this.privacyFlags.privacyShutter,
      screenLocked: patch.screenLocked ?? this.privacyFlags.screenLocked,
    };
    const effective = this.resolveLivePrivacyFlags();
    let transitionFramesSent = 0;

    if (this.anyPrivacyTriggerActive(effective)) {
      this.safetyEpoch += 1;
      this.cameraEnabled = false;
      this.sleepLocked = true;
      const cameraZeroization = this.zeroizeAllCameraFrames("privacy_sleep_pose");

      // Drive smoothly into head-down sleep pose if connected and NOT halted by E-stop/watchdog!
      if (this.transport && !this.estopLatched && !this.heartbeatFaultLatched) {
        const wd = this.checkWatchdog();
        if (wd.healthy) {
          const dtSec =
            isFiniteNumber(options?.dtSec) && options.dtSec > 0
              ? Math.max(REACHY_MIN_STEP_DT_SEC, Math.min(REACHY_MAX_STEP_DT_SEC, options.dtSec))
              : REACHY_DEFAULT_STEP_DT_SEC;
          const maxSteps = clampFiniteInt(options?.maxSteps, 60, 1, 120);
          for (let step = 0; step < maxSteps; step += 1) {
            if (this.estopLatched || this.heartbeatFaultLatched) break;
            if (
              this.lastHeartbeatMs !== null &&
              this.nowMs() - this.lastHeartbeatMs >= this.maxHeartbeatGapMs * 0.5
            ) {
              const refreshed = await this.pollHeartbeat();
              if (!refreshed.healthy) break;
            }
            const stepped = rateLimitReachyPoseStep(
              this.currentPose,
              REACHY_SLEEP_POSE,
              dtSec,
              this.limits,
            );
            const emitRes = await this.emitMotorFrame({
              nextPose: stepped.nextPose,
              dtSec,
              torqueRatio: Math.min(REACHY_SLEEP_TORQUE_RATIO, this.limits.maxTorqueRatio),
              mode: "sleep_transition",
              linearVelMmPerSec: stepped.linearVelMmPerSec,
              maxAngularVelDegPerSec: stepped.maxAngularVelDegPerSec,
              reason: "privacy_or_game_mode_sleep_pose",
            });
            if (!emitRes.ok) break;
            transitionFramesSent += 1;
            if (stepped.reachedTarget) break;
          }
          this.sleepPoseActive = isPoseCloseTo(this.currentPose, REACHY_SLEEP_POSE);
        }
      } else {
        this.sleepPoseActive = isPoseCloseTo(this.currentPose, REACHY_SLEEP_POSE);
      }

      return {
        sleepPoseActive: this.sleepPoseActive,
        sleepLocked: this.sleepLocked,
        cameraEnabled: false,
        privacyFlags: effective,
        cameraZeroization,
        transitionFramesSent,
        pose: { ...this.currentPose },
      };
    }

    return {
      sleepPoseActive: this.sleepPoseActive,
      sleepLocked: this.sleepLocked,
      cameraEnabled: this.cameraEnabled,
      privacyFlags: effective,
      cameraZeroization: {
        reason: "no_privacy_trigger",
        framesZeroized: 0,
        bytesZeroized: 0,
        residualNonZeroBytes: 0,
        verifiedZeroResidual: true,
        timestampMs: this.nowMs(),
      },
      transitionFramesSent: 0,
      pose: { ...this.currentPose },
    };
  }

  /** Wakes Reachy Mini smoothly from sleep pose ONLY when all privacy triggers and safety latches are clear. */
  async wakeFromSleep(options?: {
    readonly dtSec?: number;
    readonly maxSteps?: number;
    readonly provenance?: ReachyActuationProvenance;
  }): Promise<ReachyActuationResult> {
    const livePrivacy = this.resolveLivePrivacyFlags();
    if (this.anyPrivacyTriggerActive(livePrivacy)) {
      return this.rejectedResult(
        "REACHY_PRIVACY_SLEEP_LOCKED",
        "Cannot wake Reachy Mini while gameModeActive, handsOff, privacyShutter, or screenLocked is active.",
      );
    }
    const safety = this.checkSafetyAndSecurity(
      "wake_from_sleep",
      REACHY_NEUTRAL_POSE,
      options?.provenance,
      { ignoreSleepLock: true },
    );
    if (!safety.allowed) {
      return this.rejectedResult(safety.code ?? "REACHY_TAINTED_ACTUATION_BLOCKED", safety.reason, {
        ifcEvaluation: safety.ifcEvaluation,
        agentSpecEvaluation: safety.agentSpecEvaluation,
      });
    }
    if (!this.transport) {
      return this.rejectedResult("REACHY_NOT_CONFIGURED", "Reachy Mini is not connected.");
    }

    const dtSec =
      isFiniteNumber(options?.dtSec) && options.dtSec > 0
        ? Math.max(REACHY_MIN_STEP_DT_SEC, Math.min(REACHY_MAX_STEP_DT_SEC, options.dtSec))
        : REACHY_DEFAULT_STEP_DT_SEC;
    const maxSteps = clampFiniteInt(options?.maxSteps, 60, 1, 120);
    const epochBefore = this.safetyEpoch;
    let frames = 0;
    let lastLinVel = 0;
    let lastAngVel = 0;
    let reached = false;
    const torque = Math.min(REACHY_SLEEP_TORQUE_RATIO, this.limits.maxTorqueRatio);

    for (let step = 0; step < maxSteps; step += 1) {
      if (
        this.safetyEpoch !== epochBefore ||
        this.anyPrivacyTriggerActive(this.resolveLivePrivacyFlags())
      ) {
        return this.rejectedResult(
          "REACHY_PRIVACY_SLEEP_LOCKED",
          "Wake aborted: safety or privacy boundary activated mid-transition.",
        );
      }
      if (
        this.lastHeartbeatMs !== null &&
        this.nowMs() - this.lastHeartbeatMs >= this.maxHeartbeatGapMs * 0.5
      ) {
        const refreshed = await this.pollHeartbeat();
        if (!refreshed.healthy) {
          return this.rejectedResult(
            refreshed.estopLatched ? "REACHY_ESTOP_LATCHED" : "REACHY_WATCHDOG_TIMEOUT",
            "Wake aborted: robot heartbeat lost during transition.",
          );
        }
      }
      const stepped = rateLimitReachyPoseStep(
        this.currentPose,
        REACHY_NEUTRAL_POSE,
        dtSec,
        this.limits,
      );
      const emit = await this.emitMotorFrame({
        nextPose: stepped.nextPose,
        dtSec,
        torqueRatio: torque,
        mode: "wake_transition",
        linearVelMmPerSec: stepped.linearVelMmPerSec,
        maxAngularVelDegPerSec: stepped.maxAngularVelDegPerSec,
        reason: "wake_from_sleep",
      });
      if (!emit.ok) {
        return this.rejectedResult(emit.code ?? "REACHY_TRANSPORT_ERROR", emit.reason);
      }
      frames += 1;
      lastLinVel = stepped.linearVelMmPerSec;
      lastAngVel = stepped.maxAngularVelDegPerSec;
      if (stepped.reachedTarget) {
        reached = true;
        break;
      }
    }

    if (frames === 0 || !reached) {
      this.sleepPoseActive = isPoseCloseTo(this.currentPose, REACHY_SLEEP_POSE);
      return this.rejectedResult(
        "REACHY_PRIVACY_SLEEP_LOCKED",
        "Wake transition incomplete: Reachy Mini did not reach awake neutral pose within maxSteps.",
      );
    }

    this.sleepPoseActive = false;
    this.sleepLocked = false;
    this.cameraEnabled = true;

    return {
      ok: true,
      reason: "Reachy Mini woke cleanly to neutral posture.",
      motorFramesSent: frames,
      pose: { ...this.currentPose },
      appliedTorqueRatio: torque,
      linearVelMmPerSec: lastLinVel,
      maxAngularVelDegPerSec: lastAngVel,
      reachedTarget: reached,
      ifcEvaluation: safety.ifcEvaluation,
      agentSpecEvaluation: safety.agentSpecEvaluation,
    };
  }

  // ─── RAM-Only Camera Capture & Zeroization ──────────────────────────────────

  /** Zeroizes EVERY active in-memory camera buffer in place with read-back verification. */
  zeroizeAllCameraFrames(reason = "manual_zeroize"): ReachyCameraZeroizationReceipt {
    let framesZeroized = 0;
    let bytesZeroized = 0;
    let residualNonZeroBytes = 0;

    for (const buf of this.activeCameraBuffers) {
      const res = zeroizeUint8ArrayInPlace(buf);
      framesZeroized += 1;
      bytesZeroized += res.bytesZeroized;
      residualNonZeroBytes += res.residualNonZeroBytes;
    }
    this.activeCameraBuffers.clear();
    this.totalCameraBytesZeroized += bytesZeroized;

    return {
      reason,
      framesZeroized,
      bytesZeroized,
      residualNonZeroBytes,
      verifiedZeroResidual: residualNonZeroBytes === 0,
      timestampMs: this.nowMs(),
    };
  }

  /**
   * Captures a single bounded RAM-only camera frame (`Uint8Array`, ZERO disk writes).
   * When `consumer` is provided, automatically zeroizes the buffer in `finally` post-consume.
   */
  async captureCameraFrame<T = ReachyRamCameraFrameHandle>(options?: {
    readonly width?: number;
    readonly height?: number;
    readonly consumer?: (frame: Readonly<{
      frameId: string;
      width: number;
      height: number;
      bytes: Uint8Array;
    }>) => Promise<T> | T;
  }): Promise<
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
    return captureReachyCameraFrameOp(
      {
        getState: () => ({
          transport: this.transport,
          estopLatched: this.estopLatched,
          estopPinAsserted: this.estopPinAsserted,
          heartbeatFaultLatched: this.heartbeatFaultLatched,
          sleepLocked: this.sleepLocked,
          cameraEnabled: this.cameraEnabled,
          safetyEpoch: this.safetyEpoch,
        }),
        resolveLivePrivacyFlags: () => this.resolveLivePrivacyFlags(),
        anyPrivacyTriggerActive: (flags) => this.anyPrivacyTriggerActive(flags),
        checkWatchdog: () => this.checkWatchdog(),
        addZeroizedBytes: (bytes) => {
          this.totalCameraBytesZeroized += bytes;
        },
        addActiveBuffer: (buf) => {
          this.activeCameraBuffers.add(buf);
        },
        deleteActiveBuffer: (buf) => {
          this.activeCameraBuffers.delete(buf);
        },
        incrementCapturedFrames: () => {
          this.totalCameraFramesCaptured += 1;
        },
        nowMs: () => this.nowMs(),
      },
      options,
    );
  }

  // ─── Core 9-DoF Pose, Gaze, 4-Mic DoA & Expressive Cue Actuation ────────────

  /** Commands a single bounded 9-DoF kinematics step toward `targetPose`. */
  async setPose(input: {
    readonly pose: PartialReachyMiniPose | Record<string, unknown>;
    readonly dtSec?: number;
    readonly torqueRatio?: number;
    readonly reason?: string;
    readonly provenance?: ReachyActuationProvenance;
  }): Promise<ReachyActuationResult> {
    const poseCheck = validateReachyPoseInput(input.pose);
    if (!poseCheck.ok) {
      return this.rejectedResult("REACHY_INVALID_KINEMATICS", poseCheck.reason);
    }
    const torqueCheck = this.validateRequestedTorque(input.torqueRatio);
    if (!torqueCheck.ok || torqueCheck.torqueRatio === undefined) {
      return this.rejectedResult(torqueCheck.code ?? "REACHY_UNSAFE_TORQUE", torqueCheck.reason);
    }
    const appliedTorqueRatio = torqueCheck.torqueRatio;
    if (input.dtSec !== undefined && (!isFiniteNumber(input.dtSec) || input.dtSec <= 0)) {
      return this.rejectedResult(
        "REACHY_INVALID_KINEMATICS",
        `Invalid non-finite or non-positive dtSec (${String(input.dtSec)}).`,
      );
    }

    const poseRec = input.pose as Record<string, unknown>;
    const merged: Record<ReachyJointName, number> = { ...this.currentPose };
    for (const joint of REACHY_JOINT_NAMES) {
      const val = poseRec[joint];
      if (isFiniteNumber(val)) {
        merged[joint] = val;
      }
    }
    const mergedTarget: ReachyMiniPose = merged as ReachyMiniPose;
    const safety = this.checkSafetyAndSecurity(
      input.reason ?? "set_pose",
      mergedTarget,
      input.provenance,
    );
    if (!safety.allowed) {
      return this.rejectedResult(safety.code ?? "REACHY_TAINTED_ACTUATION_BLOCKED", safety.reason, {
        ifcEvaluation: safety.ifcEvaluation,
        agentSpecEvaluation: safety.agentSpecEvaluation,
      });
    }

    const clamped = clampReachyPose(mergedTarget);
    const dtSec = input.dtSec ?? REACHY_DEFAULT_STEP_DT_SEC;
    const stepped = rateLimitReachyPoseStep(this.currentPose, clamped.pose, dtSec, this.limits);

    const emit = await this.emitMotorFrame({
      nextPose: stepped.nextPose,
      dtSec,
      torqueRatio: appliedTorqueRatio,
      mode: "actuate",
      linearVelMmPerSec: stepped.linearVelMmPerSec,
      maxAngularVelDegPerSec: stepped.maxAngularVelDegPerSec,
      reason: input.reason ?? "set_pose",
    });
    if (!emit.ok) {
      return this.rejectedResult(emit.code ?? "REACHY_TRANSPORT_ERROR", emit.reason);
    }

    return {
      ok: true,
      reason: "Executed bounded 9-DoF kinematics step.",
      motorFramesSent: 1,
      pose: { ...this.currentPose },
      appliedTorqueRatio,
      linearVelMmPerSec: stepped.linearVelMmPerSec,
      maxAngularVelDegPerSec: stepped.maxAngularVelDegPerSec,
      clampedJoints: clamped.clampedJoints,
      velocityClampedJoints: stepped.velocityClampedJoints,
      reachedTarget: stepped.reachedTarget,
      ifcEvaluation: safety.ifcEvaluation,
      agentSpecEvaluation: safety.agentSpecEvaluation,
    };
  }

  /**
   * Maps 4-mic Direction-of-Arrival (`doaDegrees`, `confidence`) to smooth bounded
   * `bodyYawDeg` + `headYawDeg` turn-to-speaker tracking.
   * Fail-closed suppressed when hardware muted (direct flag or `wyomingMultiRoom.ts` Voice PE mute).
   */
  async handleDoaTurnToSpeaker(input: {
    readonly doaDegrees: number;
    readonly confidence: number;
    readonly satelliteId?: string;
    readonly hardwareMuted?: boolean;
    readonly hardwareMuteState?: HardwareMuteState;
    readonly dtSec?: number;
    readonly torqueRatio?: number;
    readonly provenance?: ReachyActuationProvenance;
  }): Promise<ReachyActuationResult> {
    if (!isFiniteNumber(input.doaDegrees) || !isFiniteNumber(input.confidence)) {
      return this.rejectedResult(
        "REACHY_INVALID_KINEMATICS",
        `Rejected non-finite DoA stimulus (doaDegrees=${String(input.doaDegrees)}, confidence=${String(input.confidence)}).`,
      );
    }
    if (input.confidence < 0 || input.confidence > 1) {
      return this.rejectedResult(
        "REACHY_INVALID_KINEMATICS",
        `DoA confidence ${input.confidence} must be within [0, 1].`,
      );
    }

    // Fail-closed hardware mute check (explicit telemetry OR Wyoming Voice PE satellite state).
    const muteReason = checkDoaHardwareMute(input, this.resolveWyomingRouter());
    if (muteReason) {
      return this.rejectedResult("REACHY_HARDWARE_MUTED", muteReason);
    }

    if (input.confidence < this.minDoaConfidence) {
      return this.rejectedResult(
        "REACHY_DOA_LOW_CONFIDENCE",
        `DoA confidence ${input.confidence.toFixed(2)} below minimum threshold ${this.minDoaConfidence.toFixed(2)}.`,
      );
    }

    const { signedAzimuth, pose } = computeDoaTargetPose(
      input.doaDegrees,
      REACHY_KINEMATICS_BOUNDS,
    );
    return this.setPose({
      pose,
      dtSec: input.dtSec,
      torqueRatio: input.torqueRatio,
      reason: `doa_turn_to_speaker:${signedAzimuth.toFixed(1)}deg`,
      provenance: input.provenance,
    });
  }

  /** Maps a gaze target (`azimuthDeg`, `elevationDeg`) into bounded 9-DoF kinematics. */
  async setGazeTarget(input: {
    readonly azimuthDeg: number;
    readonly elevationDeg: number;
    readonly distanceMm?: number;
    readonly dtSec?: number;
    readonly torqueRatio?: number;
    readonly provenance?: ReachyActuationProvenance;
  }): Promise<ReachyActuationResult> {
    if (
      !isFiniteNumber(input.azimuthDeg) ||
      !isFiniteNumber(input.elevationDeg) ||
      (input.distanceMm !== undefined && (!isFiniteNumber(input.distanceMm) || input.distanceMm <= 0))
    ) {
      return this.rejectedResult(
        "REACHY_INVALID_KINEMATICS",
        "Rejected non-finite gaze target coordinates.",
      );
    }
    const { az, pose } = computeGazeTargetPose(input, this.currentPose.bodyYawDeg);
    return this.setPose({
      pose,
      dtSec: input.dtSec,
      torqueRatio: input.torqueRatio,
      reason: `gaze_target:${az.toFixed(1)},${input.elevationDeg.toFixed(1)}`,
      provenance: input.provenance,
    });
  }

  /**
   * Executes a subtle physical companion cue (`listening`, `thinking`, `acknowledge`, `curious`,
   * `idle_breathe`) strictly within the desktop-safe kinematics envelope AND AI Chaperone
   * emotional-safety limits (`mirrorGain <= 0.35`, zero companion dark patterns).
   */
  async expressCue(input: {
    readonly cue: ReachyCompanionCue;
    readonly intensity?: number;
    readonly requestedMirrorGain?: number;
    readonly associatedReplyText?: string;
    readonly dtSec?: number;
    readonly torqueRatio?: number;
    readonly provenance?: ReachyActuationProvenance;
  }): Promise<ReachyActuationResult> {
    if (!REACHY_COMPANION_CUES.includes(input.cue)) {
      return this.rejectedResult(
        "REACHY_INVALID_CUE",
        `Refused unsupported companion cue "${String(input.cue)}".`,
      );
    }
    if (input.intensity !== undefined && (!isFiniteNumber(input.intensity) || input.intensity < 0)) {
      return this.rejectedResult(
        "REACHY_INVALID_KINEMATICS",
        `Rejected invalid cue intensity (${String(input.intensity)}).`,
      );
    }

    // Enforce AI Chaperone hard prosody/affect mirroring ceiling (<= 0.35) & dark-pattern block.
    const mirrorGain = clampProsodyMirrorGain(input.requestedMirrorGain ?? 0.25);
    let chaperoneEvaluation: AiChaperoneEvaluation | undefined;
    if (typeof input.associatedReplyText === "string" && input.associatedReplyText.length > 0) {
      chaperoneEvaluation = evaluateAiChaperoneReply(input.associatedReplyText, {
        requestedMirrorGain: input.requestedMirrorGain ?? 0.25,
      });
      if (chaperoneEvaluation.blocked) {
        return this.rejectedResult("REACHY_CHAPERONE_BLOCKED", chaperoneEvaluation.reason, {
          chaperoneEvaluation,
          mirrorGain,
        });
      }
    }

    // Scale physical cue amplitude conservatively so emotional mirroring never exceeds AI Chaperone ceiling.
    const clampedIntensity = Math.min(1, input.intensity ?? 0.75);
    const chaperoneScale =
      0.55 + (mirrorGain.gain / AI_CHAPERONE_MAX_MIRROR_GAIN) * 0.45;
    const scale = clampedIntensity * chaperoneScale;

    const base = CUE_BASE_DELTAS[input.cue];
    let breathSign = 1;
    if (input.cue === "idle_breathe") {
      this.idleBreathPhase = (this.idleBreathPhase + 1) % 2;
      breathSign = this.idleBreathPhase === 0 ? 1 : -1;
    }

    const targetPatch: Partial<Record<ReachyJointName, number>> = {};
    for (const joint of REACHY_JOINT_NAMES) {
      const delta = base[joint];
      if (delta !== undefined) {
        targetPatch[joint] = Number((delta * scale * breathSign).toFixed(4));
      }
    }

    const res = await this.setPose({
      pose: targetPatch,
      dtSec: input.dtSec,
      torqueRatio: input.torqueRatio,
      reason: `cue:${input.cue}`,
      provenance: input.provenance,
    });
    return {
      ...res,
      mirrorGain,
      ...(chaperoneEvaluation ? { chaperoneEvaluation } : {}),
    };
  }

  // ─── Internal Security, Torque & Frame Emission Pipeline ────────────────────

  private validateRequestedTorque(requested: unknown): {
    readonly ok: boolean;
    readonly code?: ReachyErrorCode;
    readonly torqueRatio?: number;
    readonly reason: string;
  } {
    return validateRequestedTorqueValue(
      requested,
      this.defaultTorqueRatio,
      this.limits.maxTorqueRatio,
      REACHY_MAX_TORQUE_RATIO,
    );
  }

  private checkSafetyAndSecurity(
    reason: string,
    targetPose: ReachyMiniPose,
    provenance?: ReachyActuationProvenance,
    options?: { readonly ignoreSleepLock?: boolean },
  ): {
    readonly allowed: boolean;
    readonly code?: ReachyErrorCode;
    readonly reason: string;
    readonly ifcEvaluation?: ShadowIfcEvaluation;
    readonly agentSpecEvaluation?: AgentSpecEvaluationResult;
  } {
    if (!this.transport) {
      return {
        allowed: false,
        code: "REACHY_NOT_CONFIGURED",
        reason: "Reachy Mini is dormant/not configured.",
      };
    }
    if (this.estopLatched || this.estopPinAsserted) {
      return {
        allowed: false,
        code: "REACHY_ESTOP_LATCHED",
        reason: "Physical actuation hard-blocked: hardware E-stop is latched.",
      };
    }
    const wd = this.checkWatchdog();
    if (!wd.healthy) {
      return {
        allowed: false,
        code: "REACHY_WATCHDOG_TIMEOUT",
        reason: `Physical actuation hard-blocked: watchdog heartbeat timeout (${wd.gapMs} ms > ${this.maxHeartbeatGapMs} ms).`,
      };
    }

    const livePrivacy = this.resolveLivePrivacyFlags({
      ...(provenance?.handsOff === true ? { handsOff: true } : {}),
      ...(provenance?.locked === true ? { screenLocked: true } : {}),
    });

    if (livePrivacy.handsOff) {
      this.taintedBlocksCount += 1;
      return {
        allowed: false,
        code: "REACHY_HANDS_OFF_BLOCKED",
        reason: "Physical actuation hard-blocked while handsOff is active.",
      };
    }
    if (!options?.ignoreSleepLock && (this.sleepLocked || this.anyPrivacyTriggerActive(livePrivacy))) {
      return {
        allowed: false,
        code: "REACHY_PRIVACY_SLEEP_LOCKED",
        reason:
          "Non-sleep actuation hard-blocked while Reachy Mini is in privacy/game/screen-lock sleep pose.",
      };
    }

    this.syncRuntimeHooks();
    const shadowIfc = this.resolveShadowIfc();
    const agentSpecMonitor = this.resolveAgentSpecMonitor();

    const evaluated = evaluateReachyIfcAndAgentSpec({
      reason,
      targetPose,
      provenance,
      livePrivacy,
      shadowIfc,
      fallbackShadowIfc: this.fallbackShadowIfc,
      agentSpecMonitor,
    });
    if (evaluated.incrementTaintedBlock) {
      this.taintedBlocksCount += 1;
    }
    return {
      allowed: evaluated.allowed,
      ...(evaluated.code !== undefined ? { code: evaluated.code } : {}),
      reason: evaluated.reason,
      ifcEvaluation: evaluated.ifcEvaluation,
      agentSpecEvaluation: evaluated.agentSpecEvaluation,
    };
  }

  private async emitMotorFrame(input: {
    readonly nextPose: ReachyMiniPose;
    readonly dtSec: number;
    readonly torqueRatio: number;
    readonly mode: ReachyMotorFrame["mode"];
    readonly linearVelMmPerSec: number;
    readonly maxAngularVelDegPerSec: number;
    readonly reason: string;
  }): Promise<{ readonly ok: boolean; readonly code?: ReachyErrorCode; readonly reason: string }> {
    return emitReachyMotorFrameOp(
      {
        transport: this.transport,
        estopLatched: this.estopLatched,
        estopPinAsserted: this.estopPinAsserted,
        currentPose: this.currentPose,
        limits: this.limits,
        bounds: REACHY_KINEMATICS_BOUNDS,
        maxTorqueCap: REACHY_MAX_TORQUE_RATIO,
        nextFrameSeq: () => ++this.frameSeq,
        nowMs: () => this.nowMs(),
        onEstopInAck: () => {
          this.triggerHardwareEstop("hardware_estop_reported_in_ack");
        },
        onFrameAccepted: (pose) => {
          this.currentPose = pose;
          this.motorFramesSent += 1;
        },
      },
      input,
    );
  }

  private rejectedResult(
    code: ReachyErrorCode,
    reason: string,
    extra?: {
      readonly chaperoneEvaluation?: AiChaperoneEvaluation;
      readonly mirrorGain?: MirrorGainClampResult;
      readonly ifcEvaluation?: ShadowIfcEvaluation;
      readonly agentSpecEvaluation?: AgentSpecEvaluationResult;
    },
  ): ReachyActuationResult {
    return {
      ok: false,
      code,
      reason,
      motorFramesSent: 0,
      pose: { ...this.currentPose },
      appliedTorqueRatio: 0,
      linearVelMmPerSec: 0,
      maxAngularVelDegPerSec: 0,
      ...(extra?.chaperoneEvaluation ? { chaperoneEvaluation: extra.chaperoneEvaluation } : {}),
      ...(extra?.mirrorGain ? { mirrorGain: extra.mirrorGain } : {}),
      ...(extra?.ifcEvaluation ? { ifcEvaluation: extra.ifcEvaluation } : {}),
      ...(extra?.agentSpecEvaluation ? { agentSpecEvaluation: extra.agentSpecEvaluation } : {}),
    };
  }
}

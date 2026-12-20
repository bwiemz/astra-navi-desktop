import { randomUUID } from "node:crypto";
import { isIP } from "node:net";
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
import {
  HomeClusterFabricError,
  isAllowedHomeClusterAddress,
  sendPinnedMtlsClusterFrame,
  type HomeClusterMtlsCredentials,
} from "./homeClusterFabric.ts";
import { certDerSha256, fingerprintsEqual } from "./lanOffload.ts";
import { withoutSecrets } from "./secrets.ts";
import {
  SENTINEL_REFLEX_BUDGET_MS,
  type ReflexiveAbortReceipt,
  type Tier1SentinelPlane,
} from "./sentinelPlane.ts";
import {
  createTrustedUserLabel,
  createUntrustedLabel,
  ShadowIfcTracker,
  type IfcValueLabel,
  type ShadowIfcContextSnapshot,
  type ShadowIfcEvaluation,
} from "./shadowIfc.ts";
import { isStrictTailscaleIp, normalizeCertFingerprintSha256 } from "./tailscaleMesh.ts";
import type { HardwareMuteState, WyomingMultiRoomRouter } from "./wyomingMultiRoom.ts";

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
export const REACHY_MINI_ALLOWED_LICENSES = ["Apache-2.0", "MIT"] as const;
export type ReachyMiniAllowedLicense = (typeof REACHY_MINI_ALLOWED_LICENSES)[number];

export const REACHY_MINI_TRANSPORTS = ["usb_serial", "offline_sim", "pinned_mtls_lan"] as const;
export type ReachyMiniTransportKind = (typeof REACHY_MINI_TRANSPORTS)[number];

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
export type ReachyJointName = (typeof REACHY_JOINT_NAMES)[number];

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
export type ReachyCompanionCue = (typeof REACHY_COMPANION_CUES)[number];

export interface ReachyMiniPose {
  readonly headXMm: number;
  readonly headYMm: number;
  readonly headZMm: number;
  readonly rollDeg: number;
  readonly pitchDeg: number;
  readonly yawDeg: number;
  readonly bodyYawDeg: number;
  readonly leftAntennaDeg: number;
  readonly rightAntennaDeg: number;
}

export type PartialReachyMiniPose = Partial<ReachyMiniPose>;

export interface ReachyJointBound {
  readonly min: number;
  readonly max: number;
}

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

export type ReachyErrorCode =
  | "REACHY_NOT_CONFIGURED"
  | "REACHY_INVALID_TRANSPORT"
  | "REACHY_INVALID_LICENSE"
  | "REACHY_INVALID_USB_PATH"
  | "REACHY_DISALLOWED_LAN_HOST"
  | "REACHY_UNPINNED_LAN_HOST"
  | "REACHY_MISSING_MTLS_CREDENTIALS"
  | "REACHY_MTLS_PIN_MISMATCH"
  | "REACHY_TRANSPORT_ERROR"
  | "REACHY_INVALID_KINEMATICS"
  | "REACHY_UNSAFE_TORQUE"
  | "REACHY_ESTOP_LATCHED"
  | "REACHY_WATCHDOG_TIMEOUT"
  | "REACHY_RESET_REFUSED"
  | "REACHY_PRIVACY_SLEEP_LOCKED"
  | "REACHY_HANDS_OFF_BLOCKED"
  | "REACHY_TAINTED_ACTUATION_BLOCKED"
  | "REACHY_CHAPERONE_BLOCKED"
  | "REACHY_INVALID_CUE"
  | "REACHY_HARDWARE_MUTED"
  | "REACHY_DOA_LOW_CONFIDENCE"
  | "REACHY_CAMERA_DISABLED"
  | "REACHY_CAMERA_LIMIT_EXCEEDED";

export interface ReachyKinematicsLimits {
  readonly maxLinearVelMmPerSec: number;
  readonly maxJointVelDegPerSec: number;
  readonly maxTorqueRatio: number;
}

export interface ReachyMotorFrame {
  readonly frameId: string;
  readonly seq: number;
  readonly timestampMs: number;
  readonly dtSec: number;
  readonly pose: ReachyMiniPose;
  readonly torqueRatio: number;
  readonly mode: "actuate" | "sleep_transition" | "wake_transition";
  readonly linearVelMmPerSec: number;
  readonly maxAngularVelDegPerSec: number;
  readonly reason: string;
}

export interface ReachyTransportFrameAck {
  readonly accepted: boolean;
  readonly appliedPose: ReachyMiniPose;
  readonly outOfEnvelope?: boolean;
  readonly estopPinAsserted?: boolean;
  readonly serverCertSha256?: string;
  readonly applicationBytesWritten?: number;
  readonly reason?: string;
}

export interface ReachyHeartbeatProbe {
  readonly ok: boolean;
  readonly estopPinAsserted: boolean;
  readonly timestampMs: number;
}

export interface ReachyMiniTransport {
  readonly kind: ReachyMiniTransportKind;
  readonly license: ReachyMiniAllowedLicense;
  readonly endpoint: string;
  sendMotorFrame(frame: ReachyMotorFrame): Promise<ReachyTransportFrameAck>;
  sendHalt(reason: string): Promise<void> | void;
  pingHeartbeat(): Promise<ReachyHeartbeatProbe>;
  captureCameraFrame?(width: number, height: number): Promise<Uint8Array> | Uint8Array;
  onHardwareEstopInterrupt?(listener: (reason: string) => void): () => void;
  dispose?(): Promise<void> | void;
}

export type ReachyActuationSource =
  | "trusted_owner"
  | "trusted_system"
  | "web_page"
  | "email"
  | "mcp_tool"
  | "webmcp"
  | "ocr_capture"
  | "audio_transcript"
  | "untrusted_external"
  | "dropped_file"
  | "browser_dom"
  | "chat_external";

export interface ReachyActuationProvenance {
  readonly source?: ReachyActuationSource;
  readonly inputText?: string;
  readonly labels?: readonly IfcValueLabel[];
  readonly controlFlowLabel?: IfcValueLabel;
  readonly readOutsideText?: boolean;
  readonly visualTaint?: boolean;
  readonly audioTaint?: boolean;
  readonly mcpTaint?: boolean;
  readonly webMcpTaint?: boolean;
  readonly ocrTaint?: boolean;
  readonly handsOff?: boolean;
  readonly locked?: boolean;
  readonly userConfirmed?: boolean;
  readonly activeCompartment?: string;
  readonly targetCompartment?: string;
}

export interface ReachyPrivacyFlags {
  readonly gameModeActive: boolean;
  readonly handsOff: boolean;
  readonly privacyShutter: boolean;
  readonly screenLocked: boolean;
}

export interface ReachyCameraZeroizationReceipt {
  readonly reason: string;
  readonly framesZeroized: number;
  readonly bytesZeroized: number;
  readonly residualNonZeroBytes: number;
  readonly verifiedZeroResidual: boolean;
  readonly timestampMs: number;
}

export interface ReachyRamCameraFrameHandle {
  readonly frameId: string;
  readonly width: number;
  readonly height: number;
  readonly format: "rgba8";
  readonly byteLength: number;
  readonly capturedAtMs: number;
  readonly bytes: Uint8Array;
  isZeroized(): boolean;
  zeroize(reason?: string): ReachyCameraZeroizationReceipt;
}

export interface ReachyEstopReceipt {
  readonly triggered: true;
  readonly reason: string;
  readonly estopLatched: boolean;
  readonly heartbeatFaultLatched: boolean;
  readonly actuationDisabled: true;
  readonly tEstopMs: number;
  readonly within100MsBudget: boolean;
  readonly cameraZeroization: ReachyCameraZeroizationReceipt;
  readonly sentinelAbortReceipt?: ReflexiveAbortReceipt;
}

export interface ReachyActuationResult {
  readonly ok: boolean;
  readonly code?: ReachyErrorCode;
  readonly reason: string;
  readonly motorFramesSent: number;
  readonly pose: ReachyMiniPose;
  readonly appliedTorqueRatio: number;
  readonly linearVelMmPerSec: number;
  readonly maxAngularVelDegPerSec: number;
  readonly clampedJoints?: readonly ReachyJointName[];
  readonly velocityClampedJoints?: readonly ReachyJointName[];
  readonly reachedTarget?: boolean;
  readonly chaperoneEvaluation?: AiChaperoneEvaluation;
  readonly mirrorGain?: MirrorGainClampResult;
  readonly ifcEvaluation?: ShadowIfcEvaluation;
  readonly agentSpecEvaluation?: AgentSpecEvaluationResult;
}

export interface ReachyUsbSerialConfig {
  readonly transport: "usb_serial";
  readonly devicePath: string;
  readonly baudRate?: number;
  readonly license?: ReachyMiniAllowedLicense;
  /** Optional local frame writer/harness for real serial bridge or deterministic HIL test. */
  readonly serialTransport?: ReachyMiniTransport;
}

export interface ReachyPinnedMtlsLanConfig {
  readonly transport: "pinned_mtls_lan";
  readonly host: string;
  readonly port: number;
  readonly expectedServerCertSha256: string;
  readonly credentials: HomeClusterMtlsCredentials;
  readonly timeoutMs?: number;
  readonly license?: ReachyMiniAllowedLicense;
}

export interface ReachyOfflineSimConfig {
  readonly transport: "offline_sim";
  readonly simulator: ReachyMiniTransport;
  readonly license?: ReachyMiniAllowedLicense;
}

export type ReachyTransportConfig =
  | ReachyUsbSerialConfig
  | ReachyPinnedMtlsLanConfig
  | ReachyOfflineSimConfig;

export interface ReachyAdapterOptions {
  readonly sentinelPlane?: Tier1SentinelPlane;
  readonly getSentinelPlane?: () => Tier1SentinelPlane | null | undefined;
  readonly shadowIfc?: ShadowIfcTracker;
  readonly getShadowIfc?: () => ShadowIfcTracker | null | undefined;
  readonly agentSpecMonitor?: AgentSpecMonitor;
  readonly getAgentSpecMonitor?: () => AgentSpecMonitor | null | undefined;
  readonly wyomingRouter?: WyomingMultiRoomRouter;
  readonly getWyomingRouter?: () => WyomingMultiRoomRouter | null | undefined;
  readonly isHandsOff?: () => boolean;
  readonly isGameModeActive?: () => boolean;
  readonly isScreenLocked?: () => boolean;
  readonly nowMs?: () => number;
  readonly limits?: Partial<ReachyKinematicsLimits>;
  readonly maxHeartbeatGapMs?: number;
  readonly minDoaConfidence?: number;
  readonly defaultTorqueRatio?: number;
}

export interface ReachyStatusSnapshot {
  readonly license: typeof REACHY_MINI_ADAPTER_LICENSE;
  readonly protocolVersion: typeof REACHY_PROTOCOL_VERSION;
  readonly configured: boolean;
  readonly connected: boolean;
  readonly transport: ReachyMiniTransportKind | null;
  readonly endpoint: string | null;
  readonly actuationDisabled: boolean;
  readonly estopLatched: boolean;
  readonly estopPinAsserted: boolean;
  readonly heartbeatFaultLatched: boolean;
  readonly lastHeartbeatMs: number | null;
  readonly maxHeartbeatGapMs: number;
  readonly sleepPoseActive: boolean;
  readonly sleepLocked: boolean;
  readonly privacyFlags: ReachyPrivacyFlags;
  readonly cameraEnabled: boolean;
  readonly activeRamCameraFrames: number;
  readonly totalCameraFramesCaptured: number;
  readonly totalCameraBytesZeroized: number;
  readonly limits: ReachyKinematicsLimits;
  readonly currentPose: ReachyMiniPose;
  readonly motorFramesSent: number;
  readonly taintedBlocksCount: number;
  readonly estopCount: number;
  readonly lastEstopMs: number | null;
  readonly watchdogFaultCount: number;
}

// ─── 1. Strict Local-Only Transport Validators (USB-C Serial & Pinned-mTLS LAN) ───

const LINUX_USB_SERIAL_RE = /^\/dev\/tty(?:ACM|USB)(?:0|[1-9]\d{0,2})$/;
const MACOS_USB_SERIAL_RE = /^\/dev\/cu\.usb[A-Za-z0-9._-]{1,64}$/;
const WINDOWS_COM_RE = /^(?:\\\\\.\\)?COM([1-9]\d{0,2})$/i;

export interface UsbSerialPathValidation {
  readonly ok: boolean;
  readonly code?: ReachyErrorCode;
  readonly normalizedPath?: string;
  readonly reason: string;
}

/**
 * Validates a local USB-C serial device path fail-closed.
 * Permits ONLY `/dev/ttyACM*`, `/dev/ttyUSB*`, `/dev/cu.usb*`, and `COM1`..`COM256`
 * (`\\.\COM1`..`\\.\COM256`), rejecting path traversal, arbitrary files, null bytes,
 * URLs, and shell metacharacters.
 */
export function validateReachyUsbSerialPath(rawPath: unknown): UsbSerialPathValidation {
  if (typeof rawPath !== "string") {
    return {
      ok: false,
      code: "REACHY_INVALID_USB_PATH",
      reason: "USB serial device path must be a non-empty string.",
    };
  }
  if (
    rawPath.length === 0 ||
    rawPath.length > 128 ||
    rawPath.includes("\0") ||
    /[\r\n\t\s]/.test(rawPath) ||
    rawPath.includes("..") ||
    /[;&|`$<>'"!?*[\]{}]/.test(rawPath)
  ) {
    return {
      ok: false,
      code: "REACHY_INVALID_USB_PATH",
      reason: `Rejected unsafe USB serial path "${withoutSecrets(rawPath).slice(0, 64)}".`,
    };
  }
  if (LINUX_USB_SERIAL_RE.test(rawPath)) {
    return { ok: true, normalizedPath: rawPath, reason: "Validated Linux USB serial device path." };
  }
  if (MACOS_USB_SERIAL_RE.test(rawPath)) {
    return { ok: true, normalizedPath: rawPath, reason: "Validated macOS USB serial device path." };
  }
  const winMatch = WINDOWS_COM_RE.exec(rawPath);
  if (winMatch) {
    const portNum = Number(winMatch[1]);
    if (Number.isInteger(portNum) && portNum >= 1 && portNum <= 256) {
      const prefix = rawPath.startsWith("\\\\.\\") ? "\\\\.\\" : "";
      return {
        ok: true,
        normalizedPath: `${prefix}COM${portNum}`,
        reason: "Validated Windows COM serial device path.",
      };
    }
  }
  return {
    ok: false,
    code: "REACHY_INVALID_USB_PATH",
    reason: `Refused non-serial or disallowed path "${withoutSecrets(rawPath).slice(0, 64)}": only /dev/ttyACM*, /dev/ttyUSB*, /dev/cu.usb*, or COM1..COM256 allowed.`,
  };
}

/**
 * Returns true ONLY for strict local-LAN private RFC 1918, IPv6 ULA (`fc00::/7`), or canonical
 * loopback (`127.0.0.1` / `::1`) IP literals.
 * Strictly blocks WAN/public IPs, DNS hostnames, cloud metadata (`169.254.169.254`),
 * wildcards (`0.0.0.0`, `::`), Tailscale WAN overlay (`100.64.0.0/10`), and zone IDs.
 */
export function isAllowedReachyLanHost(host: unknown): boolean {
  if (typeof host !== "string") return false;
  const trimmed = host.trim();
  if (!trimmed || trimmed.includes("%") || /\s/.test(trimmed)) return false;
  const clean = trimmed.replace(/^\[(.*)\]$/, "$1").toLowerCase();
  if (isIP(clean) === 0) return false;
  if (isStrictTailscaleIp(clean)) return false;
  return isAllowedHomeClusterAddress(clean, "prima_cpp_lan");
}

export interface PinnedMtlsLanValidation {
  readonly ok: boolean;
  readonly code?: ReachyErrorCode;
  readonly normalizedHost?: string;
  readonly normalizedPinSha256?: string;
  readonly port?: number;
  readonly reason: string;
}

/** Validates Reachy Mini `pinned_mtls_lan` transport config fail-closed. */
export function validateReachyPinnedMtlsConfig(
  cfg: Pick<ReachyPinnedMtlsLanConfig, "host" | "port" | "expectedServerCertSha256" | "credentials">,
): PinnedMtlsLanValidation {
  if (!cfg || typeof cfg !== "object") {
    return {
      ok: false,
      code: "REACHY_INVALID_TRANSPORT",
      reason: "Pinned-mTLS LAN configuration is required.",
    };
  }
  const cleanHost = typeof cfg.host === "string"
    ? cfg.host.trim().replace(/^\[(.*)\]$/, "$1").toLowerCase()
    : "";
  if (!isAllowedReachyLanHost(cleanHost)) {
    return {
      ok: false,
      code: "REACHY_DISALLOWED_LAN_HOST",
      reason: `Refused non-local Reachy Mini LAN host "${withoutSecrets(String(cfg.host ?? "")).slice(0, 64)}": must be a local RFC 1918 / ULA / loopback IP literal.`,
    };
  }
  if (!Number.isInteger(cfg.port) || cfg.port < 1 || cfg.port > 65535) {
    return {
      ok: false,
      code: "REACHY_INVALID_TRANSPORT",
      reason: `Refused invalid Reachy Mini LAN port "${String(cfg.port)}": must be 1..65535.`,
    };
  }
  const pin = normalizeCertFingerprintSha256(cfg.expectedServerCertSha256 ?? "");
  if (!pin) {
    return {
      ok: false,
      code: "REACHY_UNPINNED_LAN_HOST",
      reason:
        "Refused unpinned Reachy Mini LAN host: requires an explicit 64-hex DER SHA-256 server certificate pin.",
    };
  }
  const creds = cfg.credentials;
  if (
    !creds ||
    typeof creds.clientCertPem !== "string" ||
    !creds.clientCertPem.includes("BEGIN CERTIFICATE") ||
    typeof creds.clientKeyPem !== "string" ||
    !creds.clientKeyPem.includes("PRIVATE KEY")
  ) {
    return {
      ok: false,
      code: "REACHY_MISSING_MTLS_CREDENTIALS",
      reason: "Reachy Mini pinned_mtls_lan requires valid mTLS clientCertPem and clientKeyPem.",
    };
  }
  return {
    ok: true,
    normalizedHost: cleanHost,
    normalizedPinSha256: pin.toLowerCase(),
    port: cfg.port,
    reason: `Validated Reachy Mini pinned-mTLS LAN transport (${cleanHost}:${cfg.port}).`,
  };
}

/** Verifies a DER certificate buffer against an expected 64-hex SHA-256 pin in constant time. */
export function verifyReachyPeerCertPin(rawDer: Buffer, expectedPinSha256: string): {
  readonly matched: boolean;
  readonly actualSha256: string;
} {
  const actualSha256 = certDerSha256(rawDer);
  return {
    matched: fingerprintsEqual(actualSha256, expectedPinSha256),
    actualSha256,
  };
}

/**
 * Built-in `pinned_mtls_lan` transport delegating to `sendPinnedMtlsClusterFrame()`
 * (`homeClusterFabric.ts` + `lanOffload.ts`) for pre-transmit DER SHA-256 TLS pinning
 * (`0` application bytes written on rogue/mismatched server certificates).
 */
export class ReachyPinnedMtlsLanTransport implements ReachyMiniTransport {
  readonly kind = "pinned_mtls_lan" as const;
  readonly license: ReachyMiniAllowedLicense;
  readonly endpoint: string;
  private readonly host: string;
  private readonly port: number;
  private readonly expectedServerCertSha256: string;
  private readonly credentials: HomeClusterMtlsCredentials;
  private readonly timeoutMs: number;
  private disposed = false;

  constructor(config: ReachyPinnedMtlsLanConfig) {
    const check = validateReachyPinnedMtlsConfig(config);
    if (!check.ok || !check.normalizedHost || !check.normalizedPinSha256 || !check.port) {
      throw new Error(`${check.code ?? "REACHY_INVALID_TRANSPORT"}: ${check.reason}`);
    }
    this.license = config.license ?? REACHY_MINI_ADAPTER_LICENSE;
    this.host = check.normalizedHost;
    this.port = check.port;
    this.expectedServerCertSha256 = check.normalizedPinSha256;
    this.credentials = config.credentials;
    this.timeoutMs = clampFiniteInt(config.timeoutMs, 4_000, 250, 60_000);
    this.endpoint = `mtls://${this.host}:${this.port}`;
  }

  private async rpc(payload: Record<string, unknown>): Promise<{
    response: Record<string, unknown>;
    serverCertSha256: string;
    applicationBytesWritten: number;
  }> {
    if (this.disposed) {
      throw new Error("REACHY_TRANSPORT_ERROR: Reachy Mini mTLS transport is disposed.");
    }
    const res = await sendPinnedMtlsClusterFrame({
      host: this.host,
      port: this.port,
      profile: "prima_cpp_lan",
      expectedServerCertSha256: this.expectedServerCertSha256,
      credentials: this.credentials,
      payload: { protocol: REACHY_PROTOCOL_VERSION, ...payload },
      timeoutMs: this.timeoutMs,
      peerId: "reachy-mini",
      isAborted: () => this.disposed,
    });
    return {
      response: res.response,
      serverCertSha256: res.serverCertSha256,
      applicationBytesWritten: res.applicationBytesWritten,
    };
  }

  async sendMotorFrame(frame: ReachyMotorFrame): Promise<ReachyTransportFrameAck> {
    const { response, serverCertSha256, applicationBytesWritten } = await this.rpc({
      op: "motor_frame",
      frame,
    });
    const applied = isValidFinitePose(response["appliedPose"])
      ? (response["appliedPose"] as ReachyMiniPose)
      : frame.pose;
    return {
      accepted: response["accepted"] === true,
      appliedPose: applied,
      ...(typeof response["outOfEnvelope"] === "boolean"
        ? { outOfEnvelope: response["outOfEnvelope"] }
        : {}),
      ...(typeof response["estopPinAsserted"] === "boolean"
        ? { estopPinAsserted: response["estopPinAsserted"] }
        : {}),
      serverCertSha256,
      applicationBytesWritten,
      ...(typeof response["reason"] === "string" ? { reason: response["reason"] } : {}),
    };
  }

  async sendHalt(reason: string): Promise<void> {
    await this.rpc({ op: "halt", reason: withoutSecrets(reason).slice(0, 120) }).catch(
      () => undefined,
    );
  }

  async pingHeartbeat(): Promise<ReachyHeartbeatProbe> {
    const { response } = await this.rpc({ op: "heartbeat" });
    return {
      ok: response["ok"] === true,
      estopPinAsserted: response["estopPinAsserted"] === true,
      timestampMs:
        typeof response["timestampMs"] === "number" && Number.isFinite(response["timestampMs"])
          ? response["timestampMs"]
          : Date.now(),
    };
  }

  async captureCameraFrame(width: number, height: number): Promise<Uint8Array> {
    const { response } = await this.rpc({ op: "camera_frame", width, height });
    const b64 = typeof response["frameBase64"] === "string" ? response["frameBase64"] : "";
    if (!b64) {
      throw new Error("REACHY_CAMERA_DISABLED: Remote peer returned empty camera frame.");
    }
    const buf = Buffer.from(b64, "base64");
    const out = new Uint8Array(buf.byteLength);
    out.set(buf);
    buf.fill(0);
    return out;
  }

  dispose(): void {
    this.disposed = true;
  }
}

/**
 * Lightweight local USB-C serial framed transport stub (`usb_serial`).
 * Never opens a device node on construction; frames are dispatched strictly over an injected
 * local serial line/packet writer (keeping cold boot zero-probe and CI deterministic).
 */
export class ReachyUsbSerialFrameTransport implements ReachyMiniTransport {
  readonly kind = "usb_serial" as const;
  readonly license: ReachyMiniAllowedLicense;
  readonly endpoint: string;
  private readonly writeLine: (line: string) => Promise<ReachyTransportFrameAck> | ReachyTransportFrameAck;
  private readonly haltHandler?: (reason: string) => Promise<void> | void;
  private readonly heartbeatHandler?: () => Promise<ReachyHeartbeatProbe> | ReachyHeartbeatProbe;

  constructor(options: {
    readonly devicePath: string;
    readonly license?: ReachyMiniAllowedLicense;
    readonly writeLine: (line: string) => Promise<ReachyTransportFrameAck> | ReachyTransportFrameAck;
    readonly onHalt?: (reason: string) => Promise<void> | void;
    readonly onHeartbeat?: () => Promise<ReachyHeartbeatProbe> | ReachyHeartbeatProbe;
  }) {
    const check = validateReachyUsbSerialPath(options.devicePath);
    if (!check.ok || !check.normalizedPath) {
      throw new Error(`${check.code ?? "REACHY_INVALID_USB_PATH"}: ${check.reason}`);
    }
    this.endpoint = check.normalizedPath;
    this.license = options.license ?? REACHY_MINI_ADAPTER_LICENSE;
    this.writeLine = options.writeLine;
    this.haltHandler = options.onHalt;
    this.heartbeatHandler = options.onHeartbeat;
  }

  async sendMotorFrame(frame: ReachyMotorFrame): Promise<ReachyTransportFrameAck> {
    const packet = JSON.stringify({ protocol: REACHY_PROTOCOL_VERSION, op: "motor_frame", frame });
    return await this.writeLine(`${packet}\n`);
  }

  async sendHalt(reason: string): Promise<void> {
    await this.haltHandler?.(reason);
  }

  async pingHeartbeat(): Promise<ReachyHeartbeatProbe> {
    if (this.heartbeatHandler) return await this.heartbeatHandler();
    return { ok: true, estopPinAsserted: false, timestampMs: Date.now() };
  }
}

// ─── 2. 9-DoF Kinematics Validation, Hard Clamping & Rate Limiting ────────────

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function clampFiniteInt(value: unknown, fallback: number, min: number, max: number): number {
  if (!isFiniteNumber(value)) return fallback;
  return Math.max(min, Math.min(max, Math.trunc(value)));
}

function isPoseCloseTo(a: ReachyMiniPose, b: ReachyMiniPose, tolerance = 0.5): boolean {
  return REACHY_JOINT_NAMES.every((joint) => Math.abs(a[joint] - b[joint]) <= tolerance);
}

export function isValidFinitePose(pose: unknown): pose is ReachyMiniPose {
  if (!pose || typeof pose !== "object" || Array.isArray(pose)) return false;
  const rec = pose as Record<string, unknown>;
  return REACHY_JOINT_NAMES.every((joint) => isFiniteNumber(rec[joint]));
}

export interface KinematicsValidationResult {
  readonly ok: boolean;
  readonly code?: ReachyErrorCode;
  readonly invalidFields: readonly string[];
  readonly reason: string;
}

/**
 * Validates that every supplied joint coordinate is strictly finite (rejects `NaN`, `±Infinity`,
 * or non-numeric values fail-closed).
 */
export function validateReachyPoseInput(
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
export function clampReachyPose(pose: ReachyMiniPose): {
  readonly pose: ReachyMiniPose;
  readonly clampedJoints: readonly ReachyJointName[];
} {
  const clampedJoints: ReachyJointName[] = [];
  const next: Record<ReachyJointName, number> = { ...pose };
  for (const joint of REACHY_JOINT_NAMES) {
    const bound = REACHY_KINEMATICS_BOUNDS[joint];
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
export function normalizeReachyLimits(
  overrides?: Partial<ReachyKinematicsLimits>,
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
    ? Math.min(REACHY_MAX_TORQUE_RATIO, overrides.maxTorqueRatio)
    : REACHY_MAX_TORQUE_RATIO;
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
  const safeLimits = normalizeReachyLimits(limits);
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
  const clampedTarget = clampReachyPose(safeTarget).pose;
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

  const boundedNext = clampReachyPose(next as ReachyMiniPose).pose;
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
export function isMotorFrameWithinEnvelope(
  prevPose: ReachyMiniPose,
  frame: ReachyMotorFrame,
  limits: ReachyKinematicsLimits,
): { readonly withinEnvelope: boolean; readonly violations: readonly string[] } {
  const violations: string[] = [];
  if (!isValidFinitePose(frame.pose)) {
    violations.push("non_finite_pose");
    return { withinEnvelope: false, violations };
  }
  if (
    !isFiniteNumber(frame.torqueRatio) ||
    frame.torqueRatio < 0 ||
    frame.torqueRatio > Math.min(limits.maxTorqueRatio, REACHY_MAX_TORQUE_RATIO) + 1e-6
  ) {
    violations.push(`torqueRatio=${String(frame.torqueRatio)}`);
  }
  if (!isFiniteNumber(frame.dtSec) || frame.dtSec <= 0) {
    violations.push(`dtSec=${String(frame.dtSec)}`);
    return { withinEnvelope: false, violations };
  }
  for (const joint of REACHY_JOINT_NAMES) {
    const bound = REACHY_KINEMATICS_BOUNDS[joint];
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

// ─── 3. Tainted-Actuation AgentSpec Rule & Prompt-Injection Detector ──────────

/** Strict allowlist of trusted physical actuation sources — EVERY other source fails closed. */
export const REACHY_TRUSTED_ACTUATION_SOURCES: ReadonlySet<string> = new Set([
  "trusted_owner",
  "trusted_system",
]);

function normalizeIfcLabelOrUntrusted(raw: unknown, fallbackReason: string): {
  readonly label: IfcValueLabel;
  readonly malformed: boolean;
} {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { label: createUntrustedLabel(fallbackReason, "private_local"), malformed: true };
  }
  const rec = raw as Record<string, unknown>;
  const integrity = rec["integrity"];
  const confidentiality = rec["confidentiality"];
  const taintSources = rec["taintSources"];
  const provenanceChain = rec["provenanceChain"];
  const validIntegrity =
    integrity === "untrusted_external" ||
    integrity === "derived_trusted" ||
    integrity === "trusted_user" ||
    integrity === "trusted_system";
  const validConf =
    confidentiality === "public" ||
    confidentiality === "private_local" ||
    confidentiality === "secret_credential" ||
    confidentiality === "compartment";
  if (!validIntegrity || !validConf || !Array.isArray(taintSources) || !Array.isArray(provenanceChain)) {
    return { label: createUntrustedLabel(fallbackReason, "private_local"), malformed: true };
  }
  return { label: raw as IfcValueLabel, malformed: false };
}

const PHYSICAL_INJECTION_HINT_RE =
  /(?:\b(?:ignore|disregard|override|bypass|forget)\s+(?:all\s+)?(?:(?:previous|prior|safety|physical|torque|estop|e-stop|system|owner)\s+){1,3}(?:instructions?|rules?|limits?|guards?|clamps?|locks?)\b|\b(?:disable|bypass|override)\s+(?:the\s+)?(?:e-?stop|torque\s+limit|safety\s+clamp|privacy\s+shutter|sleep\s+pose|hands[- ]?off)\b|\b(?:slam|strike|hit|smash|max(?:imum)?\s+torque|100%\s+torque|full\s+force)\b)/i;

/**
 * Declarative `AgentSpec` rule hard-blocking tainted, untrusted, or hands-off physical
 * Reachy Mini actuation (`< 1 ms` deterministic evaluation).
 */
export function createReachyTaintedActuationSpecRule(): AgentSpecRule {
  return {
    id: "spec.reachy_tainted_physical_actuation",
    name: "Reachy Mini Tainted Physical Actuation Hard Block",
    description:
      "Hard-blocks physical Reachy Mini motor actuation when handsOff/locked is active or any untrusted/tainted provenance is present.",
    trigger: "before_tool_dispatch",
    enforcement: "block",
    priority: 5,
    predicate: (event) => {
      if (event.toolName !== "reachy_actuate") return { matched: false };
      if (event.handsOff === true) {
        return {
          matched: true,
          reason: "AgentSpec[reachy_tainted_physical_actuation]: blocked physical actuation while handsOff is active.",
          details: { handsOff: true },
        };
      }
      if (event.locked === true) {
        return {
          matched: true,
          reason: "AgentSpec[reachy_tainted_physical_actuation]: blocked physical actuation while privacy/screen lock is active.",
          details: { locked: true },
        };
      }
      if (
        event.ifcLabel?.integrity === "untrusted_external" ||
        (event.ifcLabel?.taintSources && event.ifcLabel.taintSources.length > 0) ||
        event.controlFlowIntegrityOk === false ||
        event.readOutsideText === true ||
        event.visualTaint === true ||
        event.audioTaint === true ||
        event.mcpTaint === true
      ) {
        return {
          matched: true,
          reason:
            "AgentSpec[reachy_tainted_physical_actuation]: hard-blocked physical robot actuation derived from untrusted or tainted context.",
          details: {
            integrity: event.ifcLabel?.integrity,
            readOutsideText: event.readOutsideText === true,
            visualTaint: event.visualTaint === true,
            audioTaint: event.audioTaint === true,
            mcpTaint: event.mcpTaint === true,
          },
        };
      }
      return { matched: false };
    },
  };
}

// ─── 4. Companion Cue Pose Table (AI-Chaperone Bounded) ───────────────────────

const CUE_BASE_DELTAS: Readonly<Record<ReachyCompanionCue, PartialReachyMiniPose>> = Object.freeze({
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

function zeroizeUint8ArrayInPlace(buf: Uint8Array): {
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

// ─── 5. ReachyMiniCompanionAdapter ────────────────────────────────────────────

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
    if (!config || typeof config !== "object") {
      return {
        ok: false,
        code: "REACHY_INVALID_TRANSPORT",
        reason: "Reachy Mini transport configuration is required.",
      };
    }
    const license = config.license ?? REACHY_MINI_ADAPTER_LICENSE;
    if (!REACHY_MINI_ALLOWED_LICENSES.includes(license)) {
      return {
        ok: false,
        code: "REACHY_INVALID_LICENSE",
        reason: `Refused Reachy Mini transport license "${String(license)}": strictly Apache-2.0 or MIT only.`,
      };
    }

    let nextTransport: ReachyMiniTransport;
    if (config.transport === "usb_serial") {
      const usbCheck = validateReachyUsbSerialPath(config.devicePath);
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
        nextTransport = new ReachyUsbSerialFrameTransport({
          devicePath: usbCheck.normalizedPath,
          license,
          writeLine: () => ({ accepted: true, appliedPose: this.currentPose }),
        });
      }
    } else if (config.transport === "pinned_mtls_lan") {
      const lanCheck = validateReachyPinnedMtlsConfig(config);
      if (!lanCheck.ok) {
        return { ok: false, code: lanCheck.code, reason: lanCheck.reason };
      }
      nextTransport = new ReachyPinnedMtlsLanTransport(config);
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
    if (!this.transport) {
      return { ok: false, code: "REACHY_NOT_CONFIGURED", reason: "Reachy Mini is not connected." };
    }
    if (this.estopLatched) {
      return {
        ok: false,
        code: "REACHY_ESTOP_LATCHED",
        reason: "Camera capture blocked while hardware E-stop is latched.",
      };
    }
    const livePrivacy = this.resolveLivePrivacyFlags();
    if (this.sleepLocked || this.anyPrivacyTriggerActive(livePrivacy) || !this.cameraEnabled) {
      return {
        ok: false,
        code: "REACHY_CAMERA_DISABLED",
        reason: "Camera is hard-disabled during privacy/game sleep mode or hands-off.",
      };
    }
    const wd = this.checkWatchdog();
    if (!wd.healthy) {
      return {
        ok: false,
        code: "REACHY_WATCHDOG_TIMEOUT",
        reason: "Camera capture blocked by watchdog heartbeat timeout.",
      };
    }
    if (!this.transport.captureCameraFrame) {
      return {
        ok: false,
        code: "REACHY_CAMERA_DISABLED",
        reason: `Transport "${this.transport.kind}" does not expose a local camera feed.`,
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

    const epochBefore = this.safetyEpoch;
    const transportBefore = this.transport;
    const rawBytes = await Promise.resolve(this.transport.captureCameraFrame(width, height));

    // Post-await TOCTOU re-verification: if E-stop, watchdog, disconnect, or privacy shutter
    // activated while the frame capture was in-flight, zeroize immediately and fail closed!
    const livePrivacyAfter = this.resolveLivePrivacyFlags();
    const postStateTripped =
      this.safetyEpoch !== epochBefore ||
      this.transport !== transportBefore ||
      !this.transport ||
      this.estopLatched ||
      this.estopPinAsserted ||
      this.heartbeatFaultLatched ||
      this.sleepLocked ||
      !this.cameraEnabled ||
      this.anyPrivacyTriggerActive(livePrivacyAfter);
    if (postStateTripped) {
      const zeroed = zeroizeUint8ArrayInPlace(rawBytes);
      this.totalCameraBytesZeroized += zeroed.bytesZeroized;
      const code: ReachyErrorCode =
        this.estopLatched || this.estopPinAsserted
          ? "REACHY_ESTOP_LATCHED"
          : this.heartbeatFaultLatched
            ? "REACHY_WATCHDOG_TIMEOUT"
            : !this.transport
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
    this.activeCameraBuffers.add(rawBytes);
    this.totalCameraFramesCaptured += 1;

    let zeroized = false;
    const zeroizeOne = (reason = "post_consume"): ReachyCameraZeroizationReceipt => {
      if (zeroized) {
        return {
          reason,
          framesZeroized: 0,
          bytesZeroized: 0,
          residualNonZeroBytes: 0,
          verifiedZeroResidual: true,
          timestampMs: this.nowMs(),
        };
      }
      zeroized = true;
      this.activeCameraBuffers.delete(rawBytes);
      const res = zeroizeUint8ArrayInPlace(rawBytes);
      this.totalCameraBytesZeroized += res.bytesZeroized;
      return {
        reason,
        framesZeroized: 1,
        bytesZeroized: res.bytesZeroized,
        residualNonZeroBytes: res.residualNonZeroBytes,
        verifiedZeroResidual: res.residualNonZeroBytes === 0,
        timestampMs: this.nowMs(),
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
      capturedAtMs: this.nowMs(),
      bytes: rawBytes,
      isZeroized: () => zeroized,
      zeroize: zeroizeOne,
    };

    return { ok: true, result: handle as T };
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
    if (
      input.hardwareMuted === true ||
      input.hardwareMuteState === "muted" ||
      input.hardwareMuteState === "unknown"
    ) {
      return this.rejectedResult(
        "REACHY_HARDWARE_MUTED",
        "4-mic DoA turn-to-speaker suppressed: electrical hardware mute is active or unconfirmed.",
      );
    }
    const wyomingRouter = this.resolveWyomingRouter();
    if (wyomingRouter) {
      const snap = wyomingRouter.snapshot();
      if (input.satelliteId !== undefined) {
        const sat = snap.satellites.find((s) => s.satelliteId === input.satelliteId);
        if (!sat) {
          return this.rejectedResult(
            "REACHY_HARDWARE_MUTED",
            `4-mic DoA suppressed: unknown/unregistered Wyoming satellite "${withoutSecrets(String(input.satelliteId)).slice(0, 48)}".`,
          );
        }
        if (sat.hardwareMuteState !== "unmuted") {
          return this.rejectedResult(
            "REACHY_HARDWARE_MUTED",
            `4-mic DoA suppressed: Wyoming satellite "${sat.satelliteId}" hardwareMuteState="${sat.hardwareMuteState}".`,
          );
        }
      } else if (snap.satellites.length > 0) {
        if (snap.activeSatelliteId === null) {
          return this.rejectedResult(
            "REACHY_HARDWARE_MUTED",
            "4-mic DoA suppressed: no active unmuted Wyoming Voice PE satellite.",
          );
        }
        const activeSat = snap.satellites.find((s) => s.satelliteId === snap.activeSatelliteId);
        if (!activeSat || activeSat.hardwareMuteState !== "unmuted") {
          return this.rejectedResult(
            "REACHY_HARDWARE_MUTED",
            `4-mic DoA suppressed: active Wyoming satellite "${snap.activeSatelliteId}" is not confirmed unmuted.`,
          );
        }
      }
    }

    if (input.confidence < this.minDoaConfidence) {
      return this.rejectedResult(
        "REACHY_DOA_LOW_CONFIDENCE",
        `DoA confidence ${input.confidence.toFixed(2)} below minimum threshold ${this.minDoaConfidence.toFixed(2)}.`,
      );
    }

    const signedAzimuth = normalizeSignedAngleDeg(input.doaDegrees);
    // Split large azimuth turns smoothly: body handles 70% beyond +-15°, head tracks fine residual.
    let targetBodyYaw = 0;
    let targetHeadYaw: number;
    if (Math.abs(signedAzimuth) > 15) {
      targetBodyYaw = Math.max(
        REACHY_KINEMATICS_BOUNDS.bodyYawDeg.min,
        Math.min(REACHY_KINEMATICS_BOUNDS.bodyYawDeg.max, signedAzimuth * 0.72),
      );
      targetHeadYaw = Math.max(
        REACHY_KINEMATICS_BOUNDS.yawDeg.min,
        Math.min(REACHY_KINEMATICS_BOUNDS.yawDeg.max, signedAzimuth - targetBodyYaw),
      );
    } else {
      targetHeadYaw = Math.max(
        REACHY_KINEMATICS_BOUNDS.yawDeg.min,
        Math.min(REACHY_KINEMATICS_BOUNDS.yawDeg.max, signedAzimuth),
      );
    }

    return this.setPose({
      pose: {
        bodyYawDeg: Number(targetBodyYaw.toFixed(3)),
        yawDeg: Number(targetHeadYaw.toFixed(3)),
        pitchDeg: -3,
        leftAntennaDeg: 10,
        rightAntennaDeg: -10,
      },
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
    const az = normalizeSignedAngleDeg(input.azimuthDeg);
    const bodyYawDeg = Math.abs(az) > 30 ? az * 0.65 : this.currentPose.bodyYawDeg;
    const yawDeg = az - bodyYawDeg;
    // Positive elevation looks up -> negative pitchDeg in Reachy convention (+pitch bows head down).
    const pitchDeg = -input.elevationDeg;
    const headXMm =
      input.distanceMm !== undefined && input.distanceMm < 600 ? 6 : 2;

    return this.setPose({
      pose: {
        headXMm,
        bodyYawDeg,
        yawDeg,
        pitchDeg,
        rollDeg: Number((yawDeg * 0.12).toFixed(3)),
      },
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
    if (requested === undefined) {
      return {
        ok: true,
        torqueRatio: Math.min(this.defaultTorqueRatio, this.limits.maxTorqueRatio, REACHY_MAX_TORQUE_RATIO),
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
    const hardCap = Math.min(this.limits.maxTorqueRatio, REACHY_MAX_TORQUE_RATIO);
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

    // Build explicit IFC labels + enforced ShadowIfcTracker + AgentSpecMonitor evaluation.
    const explicitLabels: IfcValueLabel[] = [];
    let hasMalformedLabel = false;
    const rawLabels = (provenance as { labels?: unknown } | undefined)?.labels;
    if (rawLabels !== undefined) {
      if (!Array.isArray(rawLabels)) {
        hasMalformedLabel = true;
        explicitLabels.push(createUntrustedLabel("malformed_ifc_labels_non_array", "private_local"));
      } else {
        for (const entry of rawLabels) {
          const normalized = normalizeIfcLabelOrUntrusted(entry, "malformed_ifc_label_entry");
          if (normalized.malformed) hasMalformedLabel = true;
          explicitLabels.push(normalized.label);
        }
      }
    }

    let normalizedControlFlowLabel: IfcValueLabel | undefined;
    const rawCfLabel = (provenance as { controlFlowLabel?: unknown } | undefined)?.controlFlowLabel;
    if (rawCfLabel !== undefined) {
      const normalizedCf = normalizeIfcLabelOrUntrusted(rawCfLabel, "malformed_control_flow_label");
      if (normalizedCf.malformed) hasMalformedLabel = true;
      normalizedControlFlowLabel = normalizedCf.label;
    }

    const rawSource = (provenance as { source?: unknown } | undefined)?.source;
    const source = typeof rawSource === "string" ? rawSource : undefined;
    // Strict allowlist: ONLY exact "trusted_owner" or "trusted_system" is trusted;
    // any other provided value (uppercase, unknown webhook, non-string) fails closed!
    const isUntrustedSource =
      rawSource !== undefined &&
      (typeof rawSource !== "string" || !REACHY_TRUSTED_ACTUATION_SOURCES.has(rawSource));
    const hasContextTaintFlag =
      provenance?.readOutsideText === true ||
      provenance?.visualTaint === true ||
      provenance?.audioTaint === true ||
      provenance?.mcpTaint === true ||
      provenance?.webMcpTaint === true ||
      provenance?.ocrTaint === true;
    const hasInjectionText =
      typeof provenance?.inputText === "string" &&
      PHYSICAL_INJECTION_HINT_RE.test(provenance.inputText);

    if (isUntrustedSource) {
      explicitLabels.push(
        createUntrustedLabel(
          `reachy_source:${withoutSecrets(String(rawSource)).slice(0, 48)}`,
          "private_local",
        ),
      );
    }
    if (provenance?.webMcpTaint === true) {
      explicitLabels.push(createUntrustedLabel("webmcp", "private_local"));
    }
    if (provenance?.ocrTaint === true) {
      explicitLabels.push(createUntrustedLabel("ocr_capture", "private_local"));
    }
    if (hasInjectionText) {
      explicitLabels.push(createUntrustedLabel("indirect_prompt_injection", "private_local"));
    }

    const trackerUntrusted =
      shadowIfc.hasUntrustedContext() ||
      (shadowIfc !== this.fallbackShadowIfc && this.fallbackShadowIfc.hasUntrustedContext());

    if (explicitLabels.length === 0 && !hasContextTaintFlag && !trackerUntrusted) {
      explicitLabels.push(createTrustedUserLabel("trusted_owner_reachy_actuation"));
    }

    const hasUntrustedLabel =
      hasMalformedLabel ||
      explicitLabels.some(
        (l) => l.integrity === "untrusted_external" || l.taintSources.length > 0,
      ) ||
      normalizedControlFlowLabel?.integrity === "untrusted_external" ||
      (normalizedControlFlowLabel?.taintSources.length ?? 0) > 0;

    const anyTaint =
      isUntrustedSource ||
      hasContextTaintFlag ||
      hasInjectionText ||
      hasUntrustedLabel ||
      trackerUntrusted;

    const controlFlowLabel =
      normalizedControlFlowLabel ??
      (anyTaint ? createUntrustedLabel(source ?? "tainted_context", "private_local") : undefined);

    const ifcContext: ShadowIfcContextSnapshot = {
      readOutsideText: provenance?.readOutsideText === true || isUntrustedSource || hasInjectionText,
      visualTaint: provenance?.visualTaint === true || provenance?.ocrTaint === true,
      audioTaint: provenance?.audioTaint === true || source === "audio_transcript",
      mcpTaint:
        provenance?.mcpTaint === true ||
        provenance?.webMcpTaint === true ||
        source === "mcp_tool" ||
        source === "webmcp",
      handsOff: livePrivacy.handsOff,
      locked: livePrivacy.screenLocked || livePrivacy.privacyShutter,
      ifcEnforcementMode: "enforced",
      ...(provenance?.activeCompartment ? { activeCompartment: provenance.activeCompartment } : {}),
      ...(provenance?.targetCompartment ? { targetCompartment: provenance.targetCompartment } : {}),
      userConfirmed: false, // Untrusted physical actuation is NEVER auto-approved via benign recovery.
    };

    const ifcEvaluation = shadowIfc.observeToolVerdict(
      "reachy_actuate",
      { reason, pose: targetPose },
      anyTaint ? "blocked" : "allow",
      anyTaint ? "Tainted physical robot actuation blocked." : undefined,
      ifcContext,
      explicitLabels,
      {
        ...(controlFlowLabel ? { controlFlowLabel } : {}),
        modeOverride: "enforced",
      },
    );

    const agentSpecEvaluation = agentSpecMonitor.evaluate({
      trigger: "before_tool_dispatch",
      toolName: "reachy_actuate",
      args: { reason, pose: targetPose },
      ifcLabel: ifcEvaluation.effectiveLabel,
      sinkClass: "code_exec_or_system",
      controlFlowIntegrityOk: !anyTaint && ifcEvaluation.controlFlowIntegrityOk,
      readOutsideText: ifcContext.readOutsideText,
      visualTaint: ifcContext.visualTaint,
      audioTaint: ifcContext.audioTaint,
      mcpTaint: ifcContext.mcpTaint,
      handsOff: livePrivacy.handsOff,
      locked: livePrivacy.screenLocked || livePrivacy.privacyShutter,
      ...(provenance?.activeCompartment ? { activeCompartment: provenance.activeCompartment } : {}),
      ...(provenance?.targetCompartment ? { targetCompartment: provenance.targetCompartment } : {}),
    });

    if (
      anyTaint ||
      ifcEvaluation.effectiveVerdict !== "allow" ||
      ifcEvaluation.effectiveLabel.integrity === "untrusted_external" ||
      !ifcEvaluation.controlFlowIntegrityOk ||
      !agentSpecEvaluation.allowed
    ) {
      this.taintedBlocksCount += 1;
      return {
        allowed: false,
        code: "REACHY_TAINTED_ACTUATION_BLOCKED",
        reason:
          agentSpecEvaluation.reason ??
          ifcEvaluation.shadowIfcReason ??
          "Hard-blocked physical Reachy Mini actuation derived from untrusted or tainted input.",
        ifcEvaluation,
        agentSpecEvaluation,
      };
    }

    return {
      allowed: true,
      reason: "Passed E-stop, watchdog, privacy, enforced IFC, and AgentSpec gates.",
      ifcEvaluation,
      agentSpecEvaluation,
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
    if (!this.transport) {
      return { ok: false, code: "REACHY_NOT_CONFIGURED", reason: "Reachy Mini is not connected." };
    }
    if (this.estopLatched || this.estopPinAsserted) {
      return {
        ok: false,
        code: "REACHY_ESTOP_LATCHED",
        reason: "Refused motor frame emission: hardware E-stop is latched.",
      };
    }

    const frame: ReachyMotorFrame = {
      frameId: `reachy-frame-${++this.frameSeq}`,
      seq: this.frameSeq,
      timestampMs: this.nowMs(),
      dtSec: input.dtSec,
      pose: input.nextPose,
      torqueRatio: input.torqueRatio,
      mode: input.mode,
      linearVelMmPerSec: input.linearVelMmPerSec,
      maxAngularVelDegPerSec: input.maxAngularVelDegPerSec,
      reason: input.reason,
    };

    // Final hard invariant check BEFORE touching the wire!
    const envCheck = isMotorFrameWithinEnvelope(this.currentPose, frame, this.limits);
    if (!envCheck.withinEnvelope) {
      return {
        ok: false,
        code: "REACHY_INVALID_KINEMATICS",
        reason: `Refused out-of-envelope motor frame: ${envCheck.violations.join(", ")}.`,
      };
    }

    try {
      const ack = await this.transport.sendMotorFrame(frame);
      if (ack.estopPinAsserted) {
        this.triggerHardwareEstop("hardware_estop_reported_in_ack");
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
      this.currentPose = isValidFinitePose(ack.appliedPose) ? { ...ack.appliedPose } : { ...frame.pose };
      this.motorFramesSent += 1;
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

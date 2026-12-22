import type { AgentSpecEvaluationResult } from "../agentSpecMonitor.ts";
import type { AiChaperoneEvaluation, MirrorGainClampResult } from "../evidenceStancePolicy.ts";
import type { HomeClusterMtlsCredentials } from "../homeClusterFabric.ts";
import type { ReflexiveAbortReceipt, Tier1SentinelPlane } from "../sentinelPlane.ts";
import type { IfcValueLabel, ShadowIfcEvaluation, ShadowIfcTracker } from "../shadowIfc.ts";
import type { WyomingMultiRoomRouter } from "../wyomingMultiRoom.ts";
import type { AgentSpecMonitor } from "../agentSpecMonitor.ts";

export type ReachyMiniAllowedLicense = "Apache-2.0" | "MIT";
export type ReachyMiniTransportKind = "usb_serial" | "offline_sim" | "pinned_mtls_lan";
export type ReachyJointName =
  | "headXMm"
  | "headYMm"
  | "headZMm"
  | "rollDeg"
  | "pitchDeg"
  | "yawDeg"
  | "bodyYawDeg"
  | "leftAntennaDeg"
  | "rightAntennaDeg";
export type ReachyCompanionCue =
  | "listening"
  | "thinking"
  | "acknowledge"
  | "curious"
  | "idle_breathe";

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
  readonly license: "Apache-2.0";
  readonly protocolVersion: "reachy-mini-local/1";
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

export interface UsbSerialPathValidation {
  readonly ok: boolean;
  readonly code?: ReachyErrorCode;
  readonly normalizedPath?: string;
  readonly reason: string;
}

export interface PinnedMtlsLanValidation {
  readonly ok: boolean;
  readonly code?: ReachyErrorCode;
  readonly normalizedHost?: string;
  readonly normalizedPinSha256?: string;
  readonly port?: number;
  readonly reason: string;
}

export interface KinematicsValidationResult {
  readonly ok: boolean;
  readonly code?: ReachyErrorCode;
  readonly invalidFields: readonly string[];
  readonly reason: string;
}

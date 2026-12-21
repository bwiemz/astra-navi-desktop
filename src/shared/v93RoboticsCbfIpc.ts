/**
 * Shared IPC contracts for Roadmap v9 Phase `v9.3` Track 2:
 * Safe Desktop Robotics (`SmolVLA` Async Host Bridge + Deterministic `>= 1000 Hz`
 * Native Rust `OSCBF` & ISO 10218 / `< 10 N` Pet-Safe Safety Kernel)
 * (`src/shared/v93RoboticsCbfIpc.ts`).
 *
 * Pure types + channel constants only (zero Node/Electron imports) so `src/preload/workbench.ts`
 * keeps `0` `out/preload/chunks/`.
 */

export const ROBOTICS_SAFETY_IPC_CHANNELS = {
  snapshot: "robotics-safety:snapshot",
  probeKernel: "robotics-safety:probe-kernel",
  updateWorkspaceBounds: "robotics-safety:update-workspace-bounds",
  configureSmolvla: "robotics-safety:configure-smolvla",
  runAdversarialSelfTest: "robotics-safety:run-adversarial-self-test",
  triggerEstop: "robotics-safety:trigger-estop",
  ownerReset: "robotics-safety:owner-reset",
} as const;

export type RoboticsHardwareArmStatus = "no_hardware_arm_attached" | "hardware_arm_attached";

export type RoboticsKernelBridgeStatus = "kernel_online" | "standby" | "binary_missing";

export type RoboticsSmolVlaStatus =
  | "smolvla_sidecar_not_configured"
  | "smolvla_sidecar_connected"
  | "smolvla_sidecar_unreachable";

export type RoboticsEventKind =
  | "cbf_step"
  | "cbf_intervention"
  | "force_clamped"
  | "smolvla_chunk"
  | "tap_denied"
  | "sel4_halted"
  | "estop_latched"
  | "tamper_halt"
  | "watchdog_brake"
  | "kill_latched"
  | "owner_reset"
  | "bounds_updated"
  | "self_test";

export interface RoboticsWorkspaceBoundsView {
  readonly minX: number;
  readonly maxX: number;
  readonly minY: number;
  readonly maxY: number;
  readonly minZ: number;
  readonly maxZ: number;
}

export interface RoboticsObstacleView {
  readonly id: string;
  readonly kind: "human" | "pet" | "keepout";
  readonly center: readonly [number, number, number];
  readonly radiusM: number;
  readonly safetyMarginM: number;
  readonly safeRadiusM: number;
}

export interface RoboticsHardwareHonestyView {
  readonly hardwareStatus: RoboticsHardwareArmStatus;
  readonly kernelBridgeStatus: RoboticsKernelBridgeStatus;
  readonly smolvlaSidecarStatus: RoboticsSmolVlaStatus;
  readonly zeroUnsafe: boolean;
  readonly zeroExternalDeps: boolean;
  readonly license: "Apache-2.0";
  readonly hardForceCeilingNewtons: number;
  readonly targetLoopHz: number;
  readonly killOverrunMs: number;
  readonly maxWatchdogBrakeMs: number;
  readonly honestyNote: string;
}

export interface RoboticsCbfRuntimeView {
  readonly binaryFound: boolean;
  readonly binaryName: string | null;
  readonly running: boolean;
  readonly pid: number | null;
  readonly version: string | null;
  readonly position: readonly [number, number, number];
  readonly velocity: readonly [number, number, number];
  readonly bounds: RoboticsWorkspaceBoundsView;
  readonly obstacles: readonly RoboticsObstacleView[];
  readonly maxForceNewtons: number;
  readonly maxSpeedMps: number;
  readonly cbfAlpha: number;
  readonly watchdogTimeoutMs: number;
  readonly estopLatched: boolean;
  readonly watchdogBraked: boolean;
  readonly killLatched: boolean;
  readonly diskStateTampered: boolean;
  readonly actuationLocked: boolean;
  readonly lockCode: string;
  readonly lockReason: string | null;
  readonly watchdogBrakeLatencyMs: number | null;
  readonly lastBarrierH: number;
  readonly lastClearanceM: number;
  readonly lastSsmCapMps: number;
  readonly lastOutputForceN: number;
  readonly stepsEvaluated: number;
  readonly cbfInterventions: number;
  readonly ssmClamps: number;
  readonly forceClamps: number;
  readonly overrunCount: number;
  readonly forceViolationCount: number;
  readonly watchdogBrakeCount: number;
  readonly postBrakeBlockedCount: number;
  readonly estopCount: number;
  readonly ownerResetCount: number;
  readonly lastError: string | null;
}

export interface RoboticsMissionGatesView {
  readonly tapGateWired: boolean;
  readonly sel4GateWired: boolean;
  readonly sel4PolicyHalted: boolean;
  readonly sel4HaltCode: string | null;
  readonly tapDenials: number;
  readonly sel4Denials: number;
  readonly approvedIntents: number;
}

export interface RoboticsSmolVlaView {
  readonly status: RoboticsSmolVlaStatus;
  readonly endpointUrl: string | null;
  readonly modelId: string;
  readonly modelLicense: "Apache-2.0";
  readonly targetChunkHz: number;
  readonly chunksReceived: number;
  readonly measuredChunkHz: number | null;
  readonly ssrfRefusals: number;
  readonly lastChunkAtMs: number | null;
}

export interface RoboticsLatencyView {
  readonly hasSamples: boolean;
  readonly sampleCount: number;
  readonly p50StepMs: number | null;
  readonly p95StepMs: number | null;
  readonly maxStepMs: number | null;
  readonly effectiveHz: number | null;
  readonly within1000HzBudget: boolean | null;
  readonly lastMeasuredAtMs: number | null;
}

export interface RoboticsStorageView {
  readonly sealedFile: string;
  readonly persisted: boolean;
  readonly sealedBytes: number;
  readonly eventCount: number;
}

export interface RoboticsInterventionEventView {
  readonly eventId: string;
  readonly timestampMs: number;
  readonly kind: RoboticsEventKind;
  readonly allowed: boolean;
  readonly actuationLocked: boolean;
  readonly code: string;
  readonly barrierH: number | null;
  readonly forceNewtons: number | null;
  readonly stepLatencyMs: number | null;
  readonly reason: string;
}

export interface RoboticsSafetySnapshotView {
  readonly vaultLocked: boolean;
  readonly hardware: RoboticsHardwareHonestyView;
  readonly runtime: RoboticsCbfRuntimeView;
  readonly gates: RoboticsMissionGatesView;
  readonly smolvla: RoboticsSmolVlaView;
  readonly latency: RoboticsLatencyView;
  readonly storage: RoboticsStorageView;
  readonly recentEvents: readonly RoboticsInterventionEventView[];
  readonly lastSelfTestSummary: string | null;
  readonly lastUpdatedAtMs: number;
}

export interface RoboticsSafetyActionResult {
  readonly ok: boolean;
  readonly code: string;
  readonly message: string;
  readonly snapshot: RoboticsSafetySnapshotView;
}

export interface RoboticsUpdateBoundsRequest {
  readonly bounds?: RoboticsWorkspaceBoundsView;
  readonly maxForceNewtons?: number;
  readonly maxSpeedMps?: number;
  readonly cbfAlpha?: number;
  readonly watchdogTimeoutMs?: number;
  readonly obstacles?: readonly {
    readonly id: string;
    readonly kind: "human" | "pet" | "keepout";
    readonly center: readonly [number, number, number];
    readonly radiusM: number;
    readonly safetyMarginM: number;
  }[];
}

export interface RoboticsConfigureSmolVlaRequest {
  readonly endpointUrl: string | null;
}

export interface RoboticsOwnerResetRequest {
  readonly ownerConfirmed: boolean;
  readonly reason?: string;
}

export interface RoboticsSafetyWorkbenchBridge {
  getSnapshot(): Promise<RoboticsSafetySnapshotView>;
  probeKernel(): Promise<RoboticsSafetyActionResult>;
  updateWorkspaceBounds(request: RoboticsUpdateBoundsRequest): Promise<RoboticsSafetyActionResult>;
  configureSmolvla(request: RoboticsConfigureSmolVlaRequest): Promise<RoboticsSafetyActionResult>;
  runAdversarialSelfTest(): Promise<RoboticsSafetyActionResult>;
  triggerEstop(reason?: string): Promise<RoboticsSafetyActionResult>;
  ownerReset(request: RoboticsOwnerResetRequest): Promise<RoboticsSafetyActionResult>;
}

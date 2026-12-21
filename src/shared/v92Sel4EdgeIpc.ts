/**
 * Shared IPC contracts for Roadmap v9 Phase `v9.2` Track 2:
 * `seL4` Microkit Rust Protection-Domain Edge Safety Supervisor (`src/shared/v92Sel4EdgeIpc.ts`).
 *
 * Pure types + channel constants only (zero Node/Electron imports) so `src/preload/workbench.ts`
 * keeps `0` `out/preload/chunks/`.
 */

export const SEL4_EDGE_IPC_CHANNELS = {
  snapshot: "sel4-edge:snapshot",
  probeSupervisor: "sel4-edge:probe-supervisor",
  sendHeartbeat: "sel4-edge:send-heartbeat",
  triggerPolicyHalt: "sel4-edge:trigger-policy-halt",
  clearPolicyHalt: "sel4-edge:clear-policy-halt",
  runSelfTest: "sel4-edge:run-self-test",
} as const;

export type Sel4HostBridgeStatus = "host_bridge_verified" | "standby" | "binary_missing";
export type Sel4HardwareBoardStatus = "hardware_board_not_attached" | "hardware_board_attached";

export type Sel4EdgeEventKind =
  | "heartbeat"
  | "frame_verified"
  | "forged_rejected"
  | "replay_rejected"
  | "stale_rejected"
  | "capability_rejected"
  | "manual_halt"
  | "halt_cleared"
  | "tier3_blocked_by_halt"
  | "self_test";

export interface Sel4EdgeAuditEventView {
  readonly eventId: string;
  readonly timestampMs: number;
  readonly kind: Sel4EdgeEventKind;
  readonly seq: number;
  readonly allowed: boolean;
  readonly halted: boolean;
  readonly code: string;
  readonly reason: string;
  readonly actionTag: string;
  readonly kernelLatencyMs: number | null;
  readonly totalCheckMs: number;
}

export interface Sel4EdgeHardwareHonestyView {
  readonly hostBridgeStatus: Sel4HostBridgeStatus;
  readonly hardwareBoardStatus: Sel4HardwareBoardStatus;
  readonly microkitSdfRelPath: string;
  readonly microkitSdfPresent: boolean;
  readonly microkitPdRelPath: string;
  readonly microkitPdPresent: boolean;
  readonly noStdCore: boolean;
  readonly zeroUnsafe: boolean;
  readonly gplFreeLicense: "Apache-2.0";
  readonly targetArchitectures: readonly ["aarch64", "riscv64"];
  readonly honestyNote: string;
}

export interface Sel4EdgeRuntimeView {
  readonly binaryFound: boolean;
  readonly binaryName: string | null;
  readonly running: boolean;
  readonly pid: number | null;
  readonly version: string | null;
  readonly keyArmed: boolean;
  readonly halted: boolean;
  readonly haltCode: string;
  readonly haltReason: string | null;
  readonly haltEpoch: number;
  readonly lastSeq: number;
  readonly lastHeartbeatAtMs: number | null;
  readonly maxFrameAgeMs: number;
  readonly heartbeatTimeoutMs: number;
  readonly capabilityMask: number;
  readonly maxForceMilliN: number;
  readonly framesAccepted: number;
  readonly framesRejected: number;
  readonly forgedRejections: number;
  readonly replayRejections: number;
  readonly staleRejections: number;
  readonly capabilityRejections: number;
  readonly manualHalts: number;
  readonly haltClears: number;
  readonly lastError: string | null;
}

export interface Sel4EdgeLatencyView {
  readonly hasSamples: boolean;
  readonly sampleCount: number;
  readonly p50HaltMs: number | null;
  readonly p95HaltMs: number | null;
  readonly maxHaltMs: number | null;
  readonly within5msBudget: boolean | null;
  readonly lastMeasuredAtMs: number | null;
}

export interface Sel4EdgeStorageView {
  readonly sealedFile: string;
  readonly persisted: boolean;
  readonly sealedBytes: number;
  readonly eventCount: number;
}

export interface Sel4EdgeSnapshotView {
  readonly vaultLocked: boolean;
  readonly hardware: Sel4EdgeHardwareHonestyView;
  readonly runtime: Sel4EdgeRuntimeView;
  readonly latency: Sel4EdgeLatencyView;
  readonly storage: Sel4EdgeStorageView;
  readonly recentEvents: readonly Sel4EdgeAuditEventView[];
  readonly lastSelfTestSummary: string | null;
  readonly lastUpdatedAtMs: number;
}

export interface Sel4EdgeActionResult {
  readonly ok: boolean;
  readonly code: string;
  readonly message: string;
  readonly snapshot: Sel4EdgeSnapshotView;
}

export interface Sel4EdgeClearHaltRequest {
  readonly ownerConfirmed: boolean;
  readonly reason?: string;
}

export interface Sel4EdgeWorkbenchBridge {
  getSnapshot(): Promise<Sel4EdgeSnapshotView>;
  probeSupervisor(): Promise<Sel4EdgeActionResult>;
  sendHeartbeat(): Promise<Sel4EdgeActionResult>;
  triggerPolicyHalt(reason?: string): Promise<Sel4EdgeActionResult>;
  clearPolicyHalt(request: Sel4EdgeClearHaltRequest): Promise<Sel4EdgeActionResult>;
  runSelfTest(): Promise<Sel4EdgeActionResult>;
}

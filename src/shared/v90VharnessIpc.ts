/**
 * Shared IPC contracts for Roadmap v9 Phase `v9.0` Track 1:
 * Verus-Verified `astra-vharness-kernel` Microkernel, Kani FFI Bounds & Lean 4 `TAP` Proof-Carrying
 * Action Tickets (`src/shared/v90VharnessIpc.ts`).
 *
 * Pure types + channel constants so `src/preload/workbench.ts` keeps 0 `out/preload/chunks/`.
 */

export const VHARNESS_IPC_CHANNELS = {
  snapshot: "vharness:snapshot",
  probeKernel: "vharness:probe-kernel",
  cancelActiveTurn: "vharness:cancel-active-turn",
  runSelfTest: "vharness:run-self-test",
} as const;

export type VHarnessCTraceConsent = "granted" | "denied" | "revoked" | "missing";
export type VHarnessCTracePurpose =
  | "owner_direct_task"
  | "durable_mission_approved"
  | "system_maintenance"
  | "external_untrusted";
export type VHarnessCTraceErasure = "none" | "scheduled_erasure" | "erased_tombstone";

export interface VHarnessCTraceTagView {
  readonly consent: VHarnessCTraceConsent;
  readonly purpose: VHarnessCTracePurpose;
  readonly erasure: VHarnessCTraceErasure;
  readonly tainted: boolean;
}

export interface VHarnessTicketAuditEntryView {
  readonly auditId: string;
  readonly ticketId: string;
  readonly timestampMs: number;
  readonly source: "brain_tool" | "durable_htn" | "direct_verify" | "self_test";
  readonly toolName: string;
  readonly targetPath: string;
  readonly tier: 0 | 1 | 2 | 3;
  readonly epoch: number;
  readonly turnId: number;
  readonly allowed: boolean;
  readonly code: string;
  readonly reason: string;
  readonly ctrace: VHarnessCTraceTagView;
  readonly specHashMatched: boolean;
  readonly kernelLatencyMs: number | null;
  readonly totalCheckMs: number;
}

export interface VHarnessCancelRejectionView {
  readonly timestampMs: number;
  readonly epoch: number;
  readonly turnId: number;
  readonly callbackSeq: number | null;
  readonly toolName: string;
  readonly code: string;
  readonly reason: string;
}

export interface VHarnessFormalAttestationView {
  readonly verusVersion: string | null;
  readonly verusVerifiedItems: number;
  readonly verusErrors: number;
  readonly zeroAdmitAssume: boolean;
  readonly kaniHarnessCount: number;
  readonly kernelCoreSha256Prefix: string | null;
  readonly attestationCommitmentPrefix: string | null;
  readonly leanSpecRelPath: string;
  readonly pinnedSpecSha256: string;
  readonly onDiskSpecMatched: boolean;
}

export interface VHarnessLatencyMetricsView {
  readonly hasSamples: boolean;
  readonly sampleCount: number;
  readonly p50KernelMs: number | null;
  readonly p95KernelMs: number | null;
  readonly p50TotalCheckMs: number | null;
  readonly p95TotalCheckMs: number | null;
  readonly lastMeasuredAtMs: number | null;
}

export interface VHarnessStorageView {
  readonly sealedFile: string;
  readonly persisted: boolean;
  readonly sealedBytes: number;
  readonly auditEntryCount: number;
  readonly cancelRejectionCount: number;
}

export interface VHarnessKernelRuntimeView {
  readonly binaryFound: boolean;
  readonly binaryName: string | null;
  readonly running: boolean;
  readonly pid: number | null;
  readonly version: string | null;
  readonly signingKeyArmed: boolean;
  readonly epoch: number;
  readonly activeTurnId: number;
  readonly cancelledEpoch: number;
  readonly turnActive: boolean;
  readonly turnCancelled: boolean;
  readonly noncesConsumed: number;
  readonly cancelRejections: number;
  readonly staleCallbackRejections: number;
  readonly ticketVerificationsOk: number;
  readonly ticketRejections: number;
  readonly lastError: string | null;
}

export interface VHarnessSnapshotView {
  readonly vaultLocked: boolean;
  readonly kernel: VHarnessKernelRuntimeView;
  readonly formal: VHarnessFormalAttestationView;
  readonly latency: VHarnessLatencyMetricsView;
  readonly storage: VHarnessStorageView;
  readonly recentTickets: readonly VHarnessTicketAuditEntryView[];
  readonly recentCancelRejections: readonly VHarnessCancelRejectionView[];
  readonly lastSelfTestSummary: string | null;
  readonly lastUpdatedAtMs: number;
}

export interface VHarnessActionResult {
  readonly ok: boolean;
  readonly code: string;
  readonly message: string;
  readonly snapshot: VHarnessSnapshotView;
}

export interface VHarnessWorkbenchBridge {
  getSnapshot(): Promise<VHarnessSnapshotView>;
  probeKernel(): Promise<VHarnessActionResult>;
  cancelActiveTurn(reason?: string): Promise<VHarnessActionResult>;
  runSelfTest(): Promise<VHarnessActionResult>;
}

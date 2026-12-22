import type { EncryptedStore } from "../encryptedStore.ts";
import type { VisualCaptureTarget } from "../riskRules.ts";

export type DurableJobStatus =
  | "queued"
  | "running"
  | "in_flight_external"
  | "unknown_after_crash"
  | "waiting_approval"
  | "verified_done"
  | "failed"
  | "cancelled";

export type DurableStepStatus =
  | "pending"
  | "running"
  | "in_flight_external"
  | "unknown_after_crash"
  | "waiting_approval"
  | "verified_done"
  | "failed"
  | "cancelled";

export type DurableWorkflowRunStatus =
  | "queued"
  | "running"
  | "in_flight_external"
  | "unknown_after_crash"
  | "waiting_approval"
  | "verified_done"
  | "failed"
  | "cancelled";

export type VerifiedOutcomeStatus =
  | "verified_done"
  | "drafted_only"
  | "recovered_verified"
  | "failed"
  | "cancelled";

export interface VerifiedOutcome {
  outcomeId: string;
  kind: string;
  status: VerifiedOutcomeStatus;
  summary: string;
  missionId?: string;
  taskId?: string;
  jobId?: string;
  runId?: string;
  workflowId?: string;
  workflowRevision?: string;
  inputsHash?: string;
  receiptBinding?: ReceiptBinding;
  stepIndex?: number;
  stepId?: string;
  idempotencyKey?: string;
  externalEffectKind?: string;
  externalEffectTarget?: string;
  receipt?: unknown;
  output?: string;
  recoveredByProbe?: boolean;
  verifiedAt: string;
}

export type ExternalProbeVerdict = "already_applied" | "not_applied" | "indeterminate";

export interface ExternalProbeSpec {
  /** Probe kind: built-in (`file_exists`, `file_sha256`, `receipt_store`, `build_artifact`, `git_status`) or custom. */
  kind: string;
  target?: string;
  params?: Record<string, unknown>;
}

export interface ReceiptBinding {
  workflowRevision: string;
  inputsHash: string;
  stepId?: string;
  idempotencyKey: string;
}

export type ReceiptValidationReason =
  | "verified"
  | "run-not-found"
  | "step-not-found"
  | "step-not-verified"
  | "missing-receipt-binding"
  | "workflow-revision-mismatch"
  | "inputs-hash-mismatch";

export interface VerifiedReceiptCheckOptions {
  expectedRevision?: string;
  expectedInputs?: unknown;
  expectedInputsHash?: string;
}

export interface VerifiedReceiptResult {
  verified: boolean;
  reusable: boolean;
  reason: ReceiptValidationReason;
  receipt?: unknown;
  output?: string;
  receiptBinding?: ReceiptBinding;
  step?: DurableWorkflowStepState;
}

/** Structural Multi-PC lease guard satisfied by `MissionExecutorLeaseManager` (zero import cycle). */
export interface DurableLeaseExecutionGuard {
  ensureLoaded(): Promise<void>;
  assertCanExecuteAction(input: {
    missionId: string;
    stepId: string;
    epoch?: number;
    actionDigest: string;
    requireActiveLease?: boolean;
    nowMs?: number;
    handsOff?: boolean;
    vaultLocked?: boolean;
  }): { allowed: true; epoch: number };
}

export interface ExternalProbeContext {
  entityType: "workflow_step" | "job";
  runId?: string;
  workflowId?: string;
  workflowRevision?: string;
  inputsHash?: string;
  stepIndex?: number;
  stepId?: string;
  jobId?: string;
  missionId?: string;
  taskId?: string;
  idempotencyKey: string;
  effectKind: string;
  target?: string;
  probeSpec?: ExternalProbeSpec;
  startedAt?: string;
}

export interface ExternalProbeResult {
  verdict: ExternalProbeVerdict;
  reason: string;
  receipt?: unknown;
  output?: string;
  outcomeSummary?: string;
}

export type ExternalStateProbe = (
  ctx: ExternalProbeContext,
) => Promise<ExternalProbeResult> | ExternalProbeResult;

export interface DurableJobRecord {
  jobId: string;
  missionId?: string;
  taskId?: string;
  kind: string;
  payload: Record<string, unknown>;
  status: DurableJobStatus;
  attempt: number;
  idempotencyKey: string;
  createdAt: string;
  updatedAt: string;
  verifiedOutcomes: VerifiedOutcome[];
  error?: string;
  /** Optional AgentQueue metadata preserved across restarts. */
  title?: string;
  priority?: number;
  workspaceId?: string;
  workflowId?: string;
  workflowRunId?: string;
  approvalId?: string;
  note?: string;
  queueState?: "paused" | "takeover";
  idempotent?: boolean;
  readOutsideText?: boolean;
  startedAt?: string | null;
  finishedAt?: string | null;
  output?: unknown;
  externalEffectKind?: string;
  externalEffectTarget?: string;
  probeSpec?: ExternalProbeSpec;
  crashRecoveryWarning?: string;
}

export interface DurableWorkflowStepState {
  stepIndex: number;
  stepId?: string;
  status: DurableStepStatus;
  attempt: number;
  idempotencyKey: string;
  workflowRevision?: string;
  inputsHash?: string;
  receiptBinding?: ReceiptBinding;
  startedAt?: string;
  completedAt?: string;
  externalEffectKind?: string;
  externalEffectTarget?: string;
  probeSpec?: ExternalProbeSpec;
  receipt?: unknown;
  verifiedOutcome?: VerifiedOutcome;
  output?: string;
  error?: string;
  crashRecoveryWarning?: string;
}

export interface DurableWorkflowRunCheckpoint {
  runId: string;
  workflowId: string;
  workflowRevision?: string;
  inputsHash?: string;
  missionId?: string;
  taskId?: string;
  jobId?: string;
  status: DurableWorkflowRunStatus;
  currentStepIndex: number;
  totalSteps: number;
  outsideText: boolean;
  visualTaint: VisualCaptureTarget | null;
  stepStates: Record<number, DurableWorkflowStepState>;
  createdAt: string;
  updatedAt: string;
  completedAt?: string;
  crashRecoveryWarning?: string;
  error?: string;
}

export interface DurableExecutionSnapshot {
  schemaVersion: 1;
  updatedAt: string;
  jobs: Record<string, DurableJobRecord>;
  runs: Record<string, DurableWorkflowRunCheckpoint>;
}

export interface MarkExternalInFlightInput {
  idempotencyKey: string;
  effectKind: string;
  target?: string;
  probeSpec?: ExternalProbeSpec;
  stepId?: string;
  workflowRevision?: string;
  inputsHash?: string;
  inputs?: unknown;
}

export interface MarkExternalVerifiedInput {
  outcome?: Partial<Omit<VerifiedOutcome, "outcomeId" | "verifiedAt">> & {
    outcomeId?: string;
    verifiedAt?: string;
  };
  receipt?: unknown;
  output?: string;
  outsideText?: boolean;
  visualTaint?: VisualCaptureTarget | null;
  workflowRevision?: string;
  inputsHash?: string;
  inputs?: unknown;
  receiptBinding?: ReceiptBinding;
}

export interface ExpectedRunBindingSpec {
  workflowRevision?: string;
  inputs?: unknown;
  inputsHash?: string;
}

export interface ReconcileAfterRestartOptions {
  /** Additional/override probes by kind for this reconciliation pass. */
  probes?: Readonly<Record<string, ExternalStateProbe>>;
  /** Optional fallback probe invoked when no probe matches `probeSpec.kind` or `effectKind`. */
  fallbackProbe?: ExternalStateProbe;
  /** Restrict reconciliation to specific workflow run IDs (reconciles all runs when omitted). */
  runIds?: readonly string[];
  /** Restrict reconciliation to specific job IDs (reconciles all jobs when omitted). */
  jobIds?: readonly string[];
  /** Whether to reload the latest durable snapshot from disk before reconciling (default: true). */
  reloadFromDisk?: boolean;
  /** Optional expected workflow revision (single value or per-runId map) to validate persisted receipts against. */
  expectedRevision?: string | Readonly<Record<string, string>>;
  /** Optional expected workflow inputs (canonicalized via `computeCanonicalInputsHash`) to validate persisted receipts against. */
  expectedInputs?: unknown;
  /** Optional precomputed expected inputs SHA-256 hash (single value or per-runId map). */
  expectedInputsHash?: string | Readonly<Record<string, string>>;
  /** Optional per-runId expected `(workflowRevision, inputs/inputsHash)` bindings. */
  expectedRunBindings?: Readonly<Record<string, ExpectedRunBindingSpec>>;
  /** Optional Multi-PC lease guard enforced before scheduling recovery replays. */
  leaseGuard?: DurableLeaseExecutionGuard | null;
  /** Require an active local lease before scheduling recovery replay. */
  requireActiveLease?: boolean;
}

export interface ReconciledItem {
  entityType: "workflow_step" | "job";
  id: string;
  stepIndex?: number;
  previousStatus: string;
  intermediateStatus?: "unknown_after_crash";
  finalStatus: string;
  probeVerdict?: ExternalProbeVerdict;
  action:
    | "resumed_from_checkpoint"
    | "recovered_already_applied"
    | "scheduled_safe_retry"
    | "escalated_waiting_approval"
    | "invalidated_stale_receipt"
    | "blocked_by_lease";
  reason: string;
  receipt?: unknown;
  warning?: string;
}

export interface ReconciliationReport {
  reconciledAt: string;
  items: ReconciledItem[];
  resumableRunIds: string[];
  resumableJobIds: string[];
  waitingApprovalIds: string[];
  recoveredVerifiedIds: string[];
}

export interface ResumableCheckpointSummary {
  entityType: "workflow_run" | "job";
  id: string;
  workflowId?: string;
  missionId?: string;
  taskId?: string;
  jobId?: string;
  status: DurableWorkflowRunStatus | DurableJobStatus;
  currentStepIndex?: number;
  totalSteps?: number;
  waitingApproval: boolean;
  crashRecoveryWarning?: string;
  updatedAt: string;
}

export interface DurableExecutionStoreOptions {
  /** Path to durable JSON state file (persisted via `writeFileDurably`, or sealed via `encryptedStore`). */
  statePath?: string;
  /** Optional EncryptedStore: seals checkpoints as `<sealedName>` inside `dataDir` with zero plaintext. */
  encryptedStore?: EncryptedStore | null;
  /** Sealed filename when `encryptedStore` is supplied (defaults to `durable-execution.enc`). */
  sealedName?: string;
  /** Clock override for deterministic tests. */
  now?: () => Date;
  /** Custom external state probes registered at construction time. */
  probes?: Readonly<Record<string, ExternalStateProbe>>;
  /** Optional Multi-PC Ed25519 lease guard enforced before scheduling recovery replays. */
  leaseGuard?: DurableLeaseExecutionGuard | (() => DurableLeaseExecutionGuard | null) | null;
  /** When true, recovery replays for mission-linked runs/jobs require an active local lease. */
  multiPcRequireLease?: boolean | (() => boolean);
}

export interface CrashRecoveryDecision {
  action: "retry" | "mark_verified" | "cancel";
  receipt?: unknown;
  output?: string;
  note?: string;
}

export interface DurableReconcilerContext {
  readonly getSnapshot: () => DurableExecutionSnapshot;
  readonly now: () => Date;
  readonly probes: Map<string, ExternalStateProbe>;
  readonly load: (options?: { force?: boolean }) => Promise<DurableExecutionSnapshot>;
  readonly persist: () => Promise<void>;
  readonly resolveLeaseGuard: (
    override?: DurableLeaseExecutionGuard | null,
  ) => DurableLeaseExecutionGuard | null;
  readonly resolveRequireActiveLease: (override?: boolean) => boolean;
}

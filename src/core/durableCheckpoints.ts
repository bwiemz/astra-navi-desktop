import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { lstat, mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import { promisify } from "node:util";
import { writeFileDurably } from "./durableFile.ts";
import type { EncryptedStore } from "./encryptedStore.ts";
import { openNoFollow } from "./noFollowOpen.ts";
import type { VisualCaptureTarget } from "./riskRules.ts";
import { SealedDocument } from "./sealedFile.ts";
import {
  hidePrivateKeyBlocks,
  PRIVATE_KEY_TRUNCATED_RE,
  withoutSecrets,
} from "./secrets.ts";

const execFileAsync = promisify(execFile);

/**
 * Durable execution store for Astra Navi's job queue and multi-step workflows.
 *
 * Every persistence write flows through `writeFileDurably` (directly for standalone plain state
 * files, or through `SealedDocument` -> `EncryptedStore.writeEncrypted` -> `writeFileDurably`
 * inside her encrypted data directory), so a sudden `SIGKILL` or power cut never leaves a torn
 * checkpoint file on disk.
 *
 * External / mutating actions are fenced in two durable phases:
 * 1. `markExternalInFlight` flushes `in_flight_external` to disk BEFORE calling the external tool.
 * 2. `markExternalVerified` flushes `verified_done` + receipt + `VerifiedOutcome` AFTER confirming
 *    completion.
 *
 * On restart, `reconcileAfterRestart` NEVER blindly retries an `in_flight_external` step or job:
 * it first records `unknown_after_crash`, runs any registered `ExternalStateProbe`, and either:
 * - `"already_applied"` -> promotes straight to `verified_done` with the recovered receipt,
 * - `"not_applied"`     -> schedules a safe retry from that exact step, or
 * - `"indeterminate"`   -> escalates to `waiting_approval` with an explicit crash-recovery warning.
 */

export const DURABLE_EXECUTION_SCHEMA_VERSION = 1;
export const SEALED_DURABLE_EXECUTION_FILE = "durable-execution.enc";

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
  schemaVersion: typeof DURABLE_EXECUTION_SCHEMA_VERSION;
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

const TERMINAL_JOB_STATUSES: ReadonlySet<DurableJobStatus> = new Set([
  "verified_done",
  "failed",
  "cancelled",
]);

const TERMINAL_RUN_STATUSES: ReadonlySet<DurableWorkflowRunStatus> = new Set([
  "verified_done",
  "failed",
  "cancelled",
]);

function isMissingError(error: unknown): boolean {
  return (error as NodeJS.ErrnoException)?.code === "ENOENT";
}

function sha256Buffer(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function canonicalizeForInputsHash(value: unknown, depth = 0): unknown {
  if (depth > 32) return "[max-depth]";
  if (value === null || value === undefined) return null;
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "bigint") return value.toString();
  if (typeof value === "boolean" || typeof value === "string") return value;
  if (value instanceof Date) return value.toISOString();
  if (Buffer.isBuffer(value)) return { __bufferBase64: value.toString("base64") };
  if (Array.isArray(value)) {
    return value.map((item) => canonicalizeForInputsHash(item, depth + 1));
  }
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    const keys = Object.keys(value as Record<string, unknown>).sort();
    for (const key of keys) {
      const v = (value as Record<string, unknown>)[key];
      if (v === undefined) continue;
      out[key] = canonicalizeForInputsHash(v, depth + 1);
    }
    return out;
  }
  return String(value);
}

/**
 * Computes a deterministic SHA-256 digest over recursively key-sorted JSON inputs so persisted
 * recovery receipts can be strictly bound to exact workflow inputs.
 */
export function computeCanonicalInputsHash(inputs: unknown): string {
  const canonical = JSON.stringify(canonicalizeForInputsHash(inputs));
  return createHash("sha256").update(canonical, "utf8").digest("hex");
}

export function buildDeterministicIdempotencyKey(parts: readonly (string | number | undefined)[]): string {
  const joined = parts.filter((p) => p !== undefined).join(":");
  const hash = createHash("sha256").update(joined).digest("hex").slice(0, 24);
  return `idem_${hash}`;
}

async function readRegularFileBytes(targetPath: string): Promise<
  | { exists: false }
  | { exists: true; bytes: Buffer }
  | { exists: "error"; reason: string }
> {
  try {
    const info = await lstat(targetPath);
    if (info.isSymbolicLink() || !info.isFile()) {
      return { exists: "error", reason: `Target "${targetPath}" is not a regular file.` };
    }
    const fh = await openNoFollow(targetPath, fsConstants.O_RDONLY);
    try {
      const bytes = await fh.readFile();
      return { exists: true, bytes };
    } finally {
      await fh.close();
    }
  } catch (error) {
    if (isMissingError(error)) return { exists: false };
    return {
      exists: "error",
      reason: error instanceof Error ? error.message : String(error),
    };
  }
}

/**
 * Built-in probe: checks whether a target file exists and optionally matches an expected
 * SHA-256 hash or expected content/marker string.
 */
export const fileStateProbe: ExternalStateProbe = async (ctx): Promise<ExternalProbeResult> => {
  const target =
    ctx.probeSpec?.target ??
    (typeof ctx.probeSpec?.params?.["path"] === "string"
      ? ctx.probeSpec.params["path"]
      : undefined) ??
    ctx.target;
  if (!target) {
    return {
      verdict: "indeterminate",
      reason: "File state probe has no target path to inspect.",
    };
  }
  const read = await readRegularFileBytes(target);
  if (read.exists === "error") {
    return {
      verdict: "indeterminate",
      reason: `Could not inspect file "${target}": ${read.reason}`,
    };
  }
  if (!read.exists) {
    return {
      verdict: "not_applied",
      reason: `Target file "${target}" does not exist.`,
    };
  }
  const actualSha256 = sha256Buffer(read.bytes);
  const expectedSha256 =
    typeof ctx.probeSpec?.params?.["expectedSha256"] === "string"
      ? ctx.probeSpec.params["expectedSha256"].toLowerCase()
      : undefined;
  if (expectedSha256) {
    if (actualSha256 === expectedSha256) {
      return {
        verdict: "already_applied",
        reason: `Target file "${target}" matches expected SHA-256 (${actualSha256.slice(0, 12)}…).`,
        receipt: { path: target, sha256: actualSha256, size: read.bytes.length },
        output: `Verified file "${target}" (sha256=${actualSha256}).`,
      };
    }
    return {
      verdict: "indeterminate",
      reason: `Target file "${target}" exists with a different SHA-256 (${actualSha256.slice(0, 12)}… != ${expectedSha256.slice(0, 12)}…).`,
    };
  }

  const expectedContains =
    typeof ctx.probeSpec?.params?.["expectedContains"] === "string"
      ? ctx.probeSpec.params["expectedContains"]
      : undefined;
  if (expectedContains !== undefined) {
    const text = read.bytes.toString("utf8");
    if (text.includes(expectedContains)) {
      return {
        verdict: "already_applied",
        reason: `Target file "${target}" contains expected marker.`,
        receipt: { path: target, sha256: actualSha256, matchedMarker: expectedContains },
        output: `Verified marker in "${target}".`,
      };
    }
    return {
      verdict: "not_applied",
      reason: `Target file "${target}" does not contain expected marker.`,
    };
  }

  return {
    verdict: "already_applied",
    reason: `Target file "${target}" already exists (${read.bytes.length} bytes).`,
    receipt: { path: target, sha256: actualSha256, size: read.bytes.length },
    output: `Verified file "${target}" exists.`,
  };
};

/**
 * Built-in probe: checks an append-only receipt ledger / sent-receipt store file (JSONL, plain
 * line-per-receipt, or JSON array/object) for the step/job's `idempotencyKey` (or explicit receiptId).
 */
export const receiptStoreProbe: ExternalStateProbe = async (ctx): Promise<ExternalProbeResult> => {
  const ledgerPath =
    ctx.probeSpec?.target ??
    (typeof ctx.probeSpec?.params?.["ledgerPath"] === "string"
      ? ctx.probeSpec.params["ledgerPath"]
      : typeof ctx.probeSpec?.params?.["path"] === "string"
        ? ctx.probeSpec.params["path"]
        : undefined) ??
    ctx.target;
  if (!ledgerPath) {
    return {
      verdict: "indeterminate",
      reason: "Receipt store probe has no ledger path to inspect.",
    };
  }
  const needle =
    typeof ctx.probeSpec?.params?.["receiptId"] === "string" && ctx.probeSpec.params["receiptId"].trim()
      ? ctx.probeSpec.params["receiptId"].trim()
      : ctx.idempotencyKey;

  const read = await readRegularFileBytes(ledgerPath);
  if (read.exists === "error") {
    return {
      verdict: "indeterminate",
      reason: `Could not read receipt store "${ledgerPath}": ${read.reason}`,
    };
  }
  if (!read.exists) {
    return {
      verdict: "not_applied",
      reason: `Receipt store "${ledgerPath}" does not exist yet.`,
    };
  }

  const text = read.bytes.toString("utf8");
  const isFailedReceiptRecord = (rec: Record<string, unknown>): boolean => {
    if (rec["ok"] === false) return true;
    const status = typeof rec["status"] === "string" ? rec["status"].trim().toLowerCase() : "";
    return status === "failed" || status === "error" || status === "cancelled" || status === "rejected";
  };

  // First check whether the whole file is a single JSON document (object or array).
  // If it parses as JSON, NEVER fall through to substring matching.
  try {
    const whole = JSON.parse(text) as unknown;
    if (Array.isArray(whole)) {
      const match = whole.find((item) => {
        if (typeof item === "string") return item === needle;
        if (typeof item === "object" && item !== null && !Array.isArray(item)) {
          const rec = item as Record<string, unknown>;
          return (
            (rec["idempotencyKey"] === needle ||
              rec["receiptId"] === needle ||
              rec["id"] === needle) &&
            !isFailedReceiptRecord(rec)
          );
        }
        return false;
      });
      if (match !== undefined) {
        return {
          verdict: "already_applied",
          reason: `Found matching receipt "${needle}" in JSON receipt store "${ledgerPath}".`,
          receipt: match,
          output: typeof match === "string" ? match : JSON.stringify(match),
        };
      }
      return {
        verdict: "not_applied",
        reason: `Receipt "${needle}" not found as a succeeded entry in JSON receipt store "${ledgerPath}".`,
      };
    }
    if (typeof whole === "object" && whole !== null) {
      const wholeRec = whole as Record<string, unknown>;
      if (
        (wholeRec["idempotencyKey"] === needle ||
          wholeRec["receiptId"] === needle ||
          wholeRec["id"] === needle) &&
        !isFailedReceiptRecord(wholeRec)
      ) {
        return {
          verdict: "already_applied",
          reason: `Found matching receipt "${needle}" in JSON receipt store "${ledgerPath}".`,
          receipt: wholeRec,
          output: typeof wholeRec["output"] === "string" ? wholeRec["output"] : JSON.stringify(wholeRec),
        };
      }
      if (Object.hasOwn(wholeRec, needle)) {
        const match = wholeRec[needle];
        const failed =
          typeof match === "object" &&
          match !== null &&
          !Array.isArray(match) &&
          isFailedReceiptRecord(match as Record<string, unknown>);
        if (!failed && match !== false && match !== null && match !== undefined) {
          return {
            verdict: "already_applied",
            reason: `Found matching receipt key "${needle}" in JSON receipt store "${ledgerPath}".`,
            receipt: match,
            output: typeof match === "string" ? match : JSON.stringify(match),
          };
        }
      }
      return {
        verdict: "not_applied",
        reason: `Receipt "${needle}" not found as a succeeded entry in JSON receipt store "${ledgerPath}".`,
      };
    }
  } catch {
    // Not a single JSON document; fall through to line-by-line NDJSON / plain-text scan.
  }

  const lines = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);

  for (const line of lines) {
    try {
      const parsed = JSON.parse(line) as unknown;
      if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
        const rec = parsed as Record<string, unknown>;
        if (
          (rec["idempotencyKey"] === needle ||
            rec["receiptId"] === needle ||
            rec["id"] === needle) &&
          !isFailedReceiptRecord(rec)
        ) {
          return {
            verdict: "already_applied",
            reason: `Found matching receipt "${needle}" in receipt store "${ledgerPath}".`,
            receipt: rec,
            output: typeof rec["output"] === "string" ? rec["output"] : line,
          };
        }
      }
      // Valid JSON line that did not match or was marked failed: NEVER fall through to substring match.
    } catch {
      // Non-JSON plain-text ledger line ONLY
      if (line.includes(needle)) {
        return {
          verdict: "already_applied",
          reason: `Found matching receipt entry "${needle}" in ledger "${ledgerPath}".`,
          receipt: { ledgerPath, entry: line, idempotencyKey: needle },
          output: line,
        };
      }
    }
  }

  return {
    verdict: "not_applied",
    reason: `Receipt "${needle}" not found in "${ledgerPath}" (${lines.length} entries scanned).`,
  };
};

/**
 * Built-in probe: verifies whether a build artifact exists and meets optional size/hash/freshness
 * constraints (never blind-retries if an artifact was already produced after step start).
 */
export const buildArtifactProbe: ExternalStateProbe = async (ctx): Promise<ExternalProbeResult> => {
  const artifactPath =
    ctx.probeSpec?.target ??
    (typeof ctx.probeSpec?.params?.["artifactPath"] === "string"
      ? ctx.probeSpec.params["artifactPath"]
      : undefined) ??
    ctx.target;
  if (!artifactPath) {
    return {
      verdict: "indeterminate",
      reason: "Build artifact probe has no artifactPath to inspect.",
    };
  }
  try {
    const info = await lstat(artifactPath);
    if (info.isSymbolicLink() || !info.isFile()) {
      return {
        verdict: "indeterminate",
        reason: `Build artifact "${artifactPath}" is not a regular file.`,
      };
    }
    const minBytes =
      typeof ctx.probeSpec?.params?.["minBytes"] === "number"
        ? ctx.probeSpec.params["minBytes"]
        : 1;
    if (info.size < minBytes) {
      return {
        verdict: "not_applied",
        reason: `Build artifact "${artifactPath}" is smaller than expected (${info.size} < ${minBytes} bytes).`,
      };
    }
    if (ctx.startedAt) {
      const startedMs = Date.parse(ctx.startedAt);
      if (Number.isFinite(startedMs) && info.mtimeMs + 1000 < startedMs) {
        return {
          verdict: "not_applied",
          reason: `Build artifact "${artifactPath}" predates the interrupted step.`,
        };
      }
    }
    const read = await readRegularFileBytes(artifactPath);
    if (read.exists !== true) {
      return {
        verdict: read.exists === false ? "not_applied" : "indeterminate",
        reason:
          read.exists === false
            ? `Build artifact "${artifactPath}" disappeared during inspection.`
            : `Could not read build artifact "${artifactPath}": ${read.reason}`,
      };
    }
    const sha256 = sha256Buffer(read.bytes);
    const expectedSha256 =
      typeof ctx.probeSpec?.params?.["expectedSha256"] === "string"
        ? ctx.probeSpec.params["expectedSha256"].toLowerCase()
        : undefined;
    if (expectedSha256 && sha256 !== expectedSha256) {
      return {
        verdict: "indeterminate",
        reason: `Build artifact "${artifactPath}" SHA-256 mismatch.`,
      };
    }
    return {
      verdict: "already_applied",
      reason: `Build artifact "${artifactPath}" already produced (${info.size} bytes).`,
      receipt: { path: artifactPath, size: info.size, sha256, mtimeMs: info.mtimeMs },
      output: `Verified build artifact "${artifactPath}" (${info.size} bytes).`,
    };
  } catch (error) {
    if (isMissingError(error)) {
      return {
        verdict: "not_applied",
        reason: `Build artifact "${artifactPath}" does not exist.`,
      };
    }
    return {
      verdict: "indeterminate",
      reason: `Could not inspect build artifact "${artifactPath}": ${error instanceof Error ? error.message : String(error)}`,
    };
  }
};

/**
 * Built-in probe: inspects git status / commit log in a repo to check whether a commit or tag
 * with an expected message/ref/idempotency marker was already applied before crash.
 */
export const gitStatusProbe: ExternalStateProbe = async (ctx): Promise<ExternalProbeResult> => {
  const repoDir =
    ctx.probeSpec?.target ??
    (typeof ctx.probeSpec?.params?.["cwd"] === "string" ? ctx.probeSpec.params["cwd"] : undefined) ??
    ctx.target;
  if (!repoDir) {
    return {
      verdict: "indeterminate",
      reason: "Git status probe has no repository path to inspect.",
    };
  }
  const expectedRef =
    typeof ctx.probeSpec?.params?.["expectedRef"] === "string"
      ? ctx.probeSpec.params["expectedRef"]
      : undefined;
  const expectedMessage =
    typeof ctx.probeSpec?.params?.["expectedMessage"] === "string"
      ? ctx.probeSpec.params["expectedMessage"]
      : undefined;

  try {
    if (expectedRef) {
      if (expectedRef.startsWith("-")) {
        return {
          verdict: "indeterminate",
          reason: `Invalid git ref "${expectedRef}": leading "-" is rejected.`,
        };
      }
      try {
        const { stdout } = await execFileAsync(
          "git",
          ["rev-parse", "--verify", "--end-of-options", expectedRef],
          {
            cwd: repoDir,
            timeout: 5000,
          },
        );
        const sha = stdout.trim();
        if (sha) {
          return {
            verdict: "already_applied",
            reason: `Git ref "${expectedRef}" already exists at ${sha.slice(0, 12)}.`,
            receipt: { cwd: repoDir, ref: expectedRef, sha },
            output: `Verified git ref ${expectedRef} (${sha}).`,
          };
        }
      } catch {
        return {
          verdict: "not_applied",
          reason: `Git ref "${expectedRef}" does not exist in "${repoDir}".`,
        };
      }
    }

    if (expectedMessage) {
      const { stdout } = await execFileAsync("git", ["log", "-n", "20", "--format=%H %s"], {
        cwd: repoDir,
        timeout: 5000,
      });
      const hit = stdout
        .split(/\r?\n/)
        .map((line) => line.trim())
        .find((line) => line.includes(expectedMessage));
      if (hit) {
        const [sha] = hit.split(" ");
        return {
          verdict: "already_applied",
          reason: `Git commit matching "${expectedMessage}" already exists (${sha?.slice(0, 12)}).`,
          receipt: { cwd: repoDir, sha, commitLine: hit },
          output: hit,
        };
      }
      return {
        verdict: "not_applied",
        reason: `No recent git commit matching "${expectedMessage}" found in "${repoDir}".`,
      };
    }

    return {
      verdict: "indeterminate",
      reason: `Git status probe for "${repoDir}" requires expectedRef or expectedMessage to decide safely.`,
    };
  } catch (error) {
    return {
      verdict: "indeterminate",
      reason: `Git status probe failed for "${repoDir}": ${error instanceof Error ? error.message : String(error)}`,
    };
  }
};

export const BUILTIN_EXTERNAL_PROBES: Readonly<Record<string, ExternalStateProbe>> = Object.freeze({
  file_exists: fileStateProbe,
  file_sha256: fileStateProbe,
  receipt_store: receiptStoreProbe,
  ledger_line: receiptStoreProbe,
  build_artifact: buildArtifactProbe,
  git_status: gitStatusProbe,
});

function createEmptySnapshot(nowIso: string): DurableExecutionSnapshot {
  return {
    schemaVersion: DURABLE_EXECUTION_SCHEMA_VERSION,
    updatedAt: nowIso,
    jobs: {},
    runs: {},
  };
}

function normalizeSnapshot(raw: unknown, nowIso: string): DurableExecutionSnapshot {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return createEmptySnapshot(nowIso);
  }
  const obj = raw as Record<string, unknown>;
  const jobs: Record<string, DurableJobRecord> = {};
  if (typeof obj["jobs"] === "object" && obj["jobs"] !== null && !Array.isArray(obj["jobs"])) {
    for (const [id, value] of Object.entries(obj["jobs"] as Record<string, unknown>)) {
      if (typeof value === "object" && value !== null && !Array.isArray(value)) {
        const rec = value as DurableJobRecord;
        if (typeof rec.jobId === "string" && rec.jobId.length > 0) {
          jobs[id] = {
            ...rec,
            verifiedOutcomes: Array.isArray(rec.verifiedOutcomes) ? rec.verifiedOutcomes : [],
          };
        }
      }
    }
  }
  const runs: Record<string, DurableWorkflowRunCheckpoint> = {};
  if (typeof obj["runs"] === "object" && obj["runs"] !== null && !Array.isArray(obj["runs"])) {
    for (const [id, value] of Object.entries(obj["runs"] as Record<string, unknown>)) {
      if (typeof value === "object" && value !== null && !Array.isArray(value)) {
        const rec = value as DurableWorkflowRunCheckpoint;
        if (typeof rec.runId === "string" && rec.runId.length > 0) {
          const normalizedSteps: Record<number, DurableWorkflowStepState> = {};
          if (typeof rec.stepStates === "object" && rec.stepStates !== null) {
            for (const [stepKey, stepVal] of Object.entries(
              rec.stepStates as Record<string, DurableWorkflowStepState>,
            )) {
              const idx = Number(stepKey);
              if (Number.isInteger(idx) && idx >= 0 && stepVal && typeof stepVal === "object") {
                normalizedSteps[idx] = { ...stepVal, stepIndex: idx };
              }
            }
          }
          runs[id] = {
            ...rec,
            outsideText: Boolean(rec.outsideText),
            visualTaint: rec.visualTaint ?? null,
            stepStates: normalizedSteps,
          };
        }
      }
    }
  }
  return {
    schemaVersion: DURABLE_EXECUTION_SCHEMA_VERSION,
    updatedAt: typeof obj["updatedAt"] === "string" ? obj["updatedAt"] : nowIso,
    jobs,
    runs,
  };
}

const DURABLE_INTEGRITY_HASH_KEYS = new Set([
  "sha",
  "sha256",
  "expectedSha256",
  "commitSha",
  "idempotencyKey",
  "receiptId",
  "outcomeId",
  "inputsHash",
  "workflowRevision",
]);

const DURABLE_SECRET_KEY_RE =
  /(?:pass(?:word|wd|phrase|code)?|secret|token(?!s$|iz|type|count|limit)|api[-_]?key|access[-_]?key|private[-_]?key|authorization|auth[-_]?header|credential|cookie|bearer|signing[-_]?key|session[-_]?id|webhook[-_]?secret)/i;

/** Scrubs credentials, bearer/API tokens, URL passwords, and PEM keys from persisted durable text. */
export function scrubDurableText(text: string): string {
  return hidePrivateKeyBlocks(withoutSecrets(text))
    .replace(PRIVATE_KEY_TRUNCATED_RE, "[redacted-private-key]")
    .replace(/\bAIza[0-9A-Za-z_-]{20,}\b/g, "[redacted-api-key]")
    .replace(/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, "[redacted-aws-key]");
}

/** Recursively scrubs secrets from durable payloads and receipts while preserving integrity hashes. */
export function scrubDurableValue<T>(value: T, depth = 0, keyHint?: string): T {
  if (depth > 16 || value === null || value === undefined) return value;
  if (typeof value === "string") {
    if (keyHint && DURABLE_INTEGRITY_HASH_KEYS.has(keyHint) && /^[a-f0-9]{40,128}$/i.test(value)) {
      return value;
    }
    if (
      keyHint &&
      !DURABLE_INTEGRITY_HASH_KEYS.has(keyHint) &&
      DURABLE_SECRET_KEY_RE.test(keyHint) &&
      value.trim().length > 0
    ) {
      return "[hidden]" as unknown as T;
    }
    return scrubDurableText(value) as unknown as T;
  }
  if (Array.isArray(value)) {
    return value.map((item) => scrubDurableValue(item, depth + 1)) as unknown as T;
  }
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = scrubDurableValue(v, depth + 1, k);
    }
    return out as T;
  }
  return value;
}

function sanitizeVerifiedOutcomeInPlace(outcome: VerifiedOutcome): void {
  outcome.summary = scrubDurableText(outcome.summary);
  if (outcome.externalEffectTarget !== undefined) {
    outcome.externalEffectTarget = scrubDurableText(outcome.externalEffectTarget);
  }
  if (outcome.output !== undefined) {
    outcome.output = scrubDurableText(outcome.output);
  }
  if (outcome.receipt !== undefined) {
    outcome.receipt = scrubDurableValue(outcome.receipt);
  }
}

function sanitizeJobRecordInPlace(job: DurableJobRecord): void {
  if (job.payload !== undefined) {
    job.payload = scrubDurableValue(job.payload) as Record<string, unknown>;
  }
  if (job.output !== undefined) {
    job.output = scrubDurableValue(job.output);
  }
  if (job.error !== undefined) {
    job.error = scrubDurableText(job.error);
  }
  if (job.note !== undefined) {
    job.note = scrubDurableText(job.note);
  }
  if (job.externalEffectTarget !== undefined) {
    job.externalEffectTarget = scrubDurableText(job.externalEffectTarget);
  }
  if (job.crashRecoveryWarning !== undefined) {
    job.crashRecoveryWarning = scrubDurableText(job.crashRecoveryWarning);
  }
  for (const outcome of job.verifiedOutcomes) {
    sanitizeVerifiedOutcomeInPlace(outcome);
  }
}

function sanitizeStepStateInPlace(step: DurableWorkflowStepState): void {
  if (step.output !== undefined) {
    step.output = scrubDurableText(step.output);
  }
  if (step.receipt !== undefined) {
    step.receipt = scrubDurableValue(step.receipt);
  }
  if (step.error !== undefined) {
    step.error = scrubDurableText(step.error);
  }
  if (step.externalEffectTarget !== undefined) {
    step.externalEffectTarget = scrubDurableText(step.externalEffectTarget);
  }
  if (step.crashRecoveryWarning !== undefined) {
    step.crashRecoveryWarning = scrubDurableText(step.crashRecoveryWarning);
  }
  if (step.verifiedOutcome) {
    sanitizeVerifiedOutcomeInPlace(step.verifiedOutcome);
  }
}

function sanitizeWorkflowRunInPlace(run: DurableWorkflowRunCheckpoint): void {
  if (run.error !== undefined) {
    run.error = scrubDurableText(run.error);
  }
  if (run.crashRecoveryWarning !== undefined) {
    run.crashRecoveryWarning = scrubDurableText(run.crashRecoveryWarning);
  }
  for (const step of Object.values(run.stepStates)) {
    sanitizeStepStateInPlace(step);
  }
}

function sanitizeSnapshotInPlace(snapshot: DurableExecutionSnapshot): void {
  for (const job of Object.values(snapshot.jobs)) {
    sanitizeJobRecordInPlace(job);
  }
  for (const run of Object.values(snapshot.runs)) {
    sanitizeWorkflowRunInPlace(run);
  }
}

function buildCrashWarning(ctx: {
  entityLabel: string;
  effectKind: string;
  target?: string;
  idempotencyKey: string;
  reason: string;
}): string {
  const safeTarget = ctx.target ? scrubDurableText(ctx.target) : undefined;
  const safeReason = scrubDurableText(ctx.reason);
  const targetNote = safeTarget ? ` on "${safeTarget}"` : "";
  return scrubDurableText(
    `Crash recovery warning: ${ctx.entityLabel} was interrupted mid-external action ` +
      `(${ctx.effectKind}${targetNote}, key=${ctx.idempotencyKey}). ` +
      `Its external status is unknown (${safeReason}). ` +
      `It was NOT automatically retried to prevent duplicate side effects; review and explicitly approve retry, mark verified, or cancel.`,
  );
}

export class DurableExecutionStore {
  readonly statePath?: string;
  private readonly sealedDoc: SealedDocument | null;
  private readonly now: () => Date;
  private readonly probes = new Map<string, ExternalStateProbe>();
  private readonly leaseGuardOption?:
    | DurableLeaseExecutionGuard
    | (() => DurableLeaseExecutionGuard | null)
    | null;
  private readonly multiPcRequireLeaseOption?: boolean | (() => boolean);
  private snapshot: DurableExecutionSnapshot;
  private loaded = false;
  private saveChain: Promise<void> = Promise.resolve();

  constructor(options: DurableExecutionStoreOptions = {}) {
    this.statePath = options.statePath;
    this.now = options.now ?? (() => new Date());
    this.leaseGuardOption = options.leaseGuard;
    this.multiPcRequireLeaseOption = options.multiPcRequireLease;
    this.snapshot = createEmptySnapshot(this.now().toISOString());

    if (options.encryptedStore) {
      const plainFallback =
        options.statePath ??
        `${options.encryptedStore.dataDir}/durable-execution.json`;
      this.sealedDoc = new SealedDocument(
        plainFallback,
        options.encryptedStore,
        options.sealedName ?? SEALED_DURABLE_EXECUTION_FILE,
      );
    } else {
      this.sealedDoc = null;
    }

    for (const [kind, probe] of Object.entries(BUILTIN_EXTERNAL_PROBES)) {
      this.probes.set(kind, probe);
    }
    if (options.probes) {
      for (const [kind, probe] of Object.entries(options.probes)) {
        this.probes.set(kind, probe);
      }
    }
  }

  /** Registers or overrides an `ExternalStateProbe` for `kind`. */
  registerProbe(kind: string, probe: ExternalStateProbe): void {
    this.probes.set(kind, probe);
  }

  /** Unregisters a probe for `kind`. */
  unregisterProbe(kind: string): boolean {
    return this.probes.delete(kind);
  }

  /** True if backed by a file path or encrypted store. */
  get persistent(): boolean {
    return Boolean(this.sealedDoc || this.statePath);
  }

  /** Loads persisted state from disk (idempotent; pass `force: true` to reload fresh from disk). */
  async load(options: { force?: boolean } = {}): Promise<DurableExecutionSnapshot> {
    if (this.loaded && !options.force) {
      return structuredClone(this.snapshot);
    }
    await this.saveChain.catch(() => undefined);
    const nowIso = this.now().toISOString();
    let rawText: string | null = null;

    if (this.sealedDoc) {
      rawText = await this.sealedDoc.read();
    } else if (this.statePath) {
      const read = await readRegularFileBytes(this.statePath);
      if (read.exists === true) {
        rawText = read.bytes.toString("utf8");
      } else if (read.exists === "error") {
        throw new Error(`Failed to read durable execution state "${this.statePath}": ${read.reason}`);
      }
    }

    if (rawText !== null && rawText.trim().length > 0) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(rawText);
      } catch (error) {
        throw new Error(
          `Durable execution state JSON is corrupted: ${error instanceof Error ? error.message : String(error)}`,
          { cause: error },
        );
      }
      const notARecord = typeof parsed !== "object" || parsed === null || Array.isArray(parsed);
      const version = notARecord ? undefined : (parsed as Record<string, unknown>)["schemaVersion"];
      const newer = typeof version === "number" && version > DURABLE_EXECUTION_SCHEMA_VERSION;
      if (notARecord || newer) {
        // It opened but is not a record of her jobs she can read (not a record at all, or
        // written by a newer version): she starts with none, and the next save keeps his
        // copy aside. (A damaged file is refused above and left alone.)
        this.sealedDoc?.keepAsideOnNextWrite();
      }
      this.snapshot = newer ? createEmptySnapshot(nowIso) : normalizeSnapshot(parsed, nowIso);
    } else {
      this.snapshot = createEmptySnapshot(nowIso);
    }
    this.loaded = true;
    return structuredClone(this.snapshot);
  }

  /** Persists the current snapshot durably via `writeFileDurably` (or `SealedDocument`). */
  async persist(): Promise<void> {
    sanitizeSnapshotInPlace(this.snapshot);
    this.snapshot.updatedAt = this.now().toISOString();
    if (!this.sealedDoc && !this.statePath) return;
    const serialized = `${JSON.stringify(this.snapshot, null, 2)}\n`;
    const sealed = this.sealedDoc;
    const targetPath = this.statePath;

    const next = this.saveChain
      .catch(() => undefined)
      .then(async () => {
        if (sealed) {
          await sealed.write(serialized);
          return;
        }
        if (targetPath) {
          await mkdir(dirname(targetPath), { recursive: true, mode: 0o700 });
          await writeFileDurably(targetPath, serialized);
        }
      });
    this.saveChain = next;
    await next;
  }

  /** Waits until all queued durable writes have flushed to disk. */
  async flush(): Promise<void> {
    await this.saveChain;
  }

  /** Returns a deep copy of the current in-memory snapshot. */
  getSnapshot(): DurableExecutionSnapshot {
    return structuredClone(this.snapshot);
  }

  // ---------- Job Queue Persistence ----------

  getJob(jobId: string): DurableJobRecord | undefined {
    const rec = this.snapshot.jobs[jobId];
    return rec ? structuredClone(rec) : undefined;
  }

  listJobs(): DurableJobRecord[] {
    return Object.values(this.snapshot.jobs).map((j) => structuredClone(j));
  }

  async upsertJob(record: DurableJobRecord): Promise<DurableJobRecord> {
    this.loaded = true;
    const nowIso = this.now().toISOString();
    const stored: DurableJobRecord = {
      ...structuredClone(record),
      updatedAt: record.updatedAt || nowIso,
      verifiedOutcomes: structuredClone(record.verifiedOutcomes ?? []),
    };
    this.snapshot.jobs[stored.jobId] = stored;
    await this.persist();
    return structuredClone(stored);
  }

  async markJobRunning(jobId: string): Promise<DurableJobRecord | undefined> {
    const rec = this.snapshot.jobs[jobId];
    if (!rec) return undefined;
    const nowIso = this.now().toISOString();
    rec.status = "running";
    rec.attempt = Math.max(0, rec.attempt) + 1;
    rec.startedAt = rec.startedAt ?? nowIso;
    rec.updatedAt = nowIso;
    delete rec.queueState;
    delete rec.crashRecoveryWarning;
    await this.persist();
    return structuredClone(rec);
  }

  /**
   * Phase 1 of two-phase external action fencing for a queued job: durably writes
   * `in_flight_external` BEFORE the external side effect begins.
   */
  async markJobExternalInFlight(
    jobId: string,
    spec: MarkExternalInFlightInput,
  ): Promise<DurableJobRecord> {
    const rec = this.snapshot.jobs[jobId];
    if (!rec) {
      throw new Error(`Cannot fence external action for unknown durable job "${jobId}".`);
    }
    const nowIso = this.now().toISOString();
    rec.status = "in_flight_external";
    rec.idempotencyKey = spec.idempotencyKey;
    rec.externalEffectKind = spec.effectKind;
    if (spec.target !== undefined) rec.externalEffectTarget = spec.target;
    else delete rec.externalEffectTarget;
    if (spec.probeSpec !== undefined) rec.probeSpec = structuredClone(spec.probeSpec);
    else delete rec.probeSpec;
    rec.startedAt = rec.startedAt ?? nowIso;
    rec.updatedAt = nowIso;
    delete rec.crashRecoveryWarning;
    await this.persist();
    return structuredClone(rec);
  }

  /**
   * Phase 2 of two-phase external action fencing for a queued job: durably writes
   * `verified_done` + receipt + `VerifiedOutcome` AFTER confirming completion.
   */
  async markJobExternalVerified(
    jobId: string,
    input: MarkExternalVerifiedInput = {},
  ): Promise<DurableJobRecord> {
    const rec = this.snapshot.jobs[jobId];
    if (!rec) {
      throw new Error(`Cannot verify external action for unknown durable job "${jobId}".`);
    }
    const nowIso = this.now().toISOString();
    const outcome: VerifiedOutcome = {
      outcomeId: input.outcome?.outcomeId ?? `out-${randomUUID().slice(0, 12)}`,
      kind: input.outcome?.kind ?? rec.externalEffectKind ?? rec.kind,
      status: input.outcome?.status ?? "verified_done",
      summary:
        input.outcome?.summary ??
        `Verified external action ${rec.externalEffectKind ?? rec.kind} for job "${jobId}".`,
      ...(rec.missionId ? { missionId: rec.missionId } : {}),
      ...(rec.taskId ? { taskId: rec.taskId } : {}),
      jobId: rec.jobId,
      ...(rec.workflowRunId ? { runId: rec.workflowRunId } : {}),
      ...(rec.workflowId ? { workflowId: rec.workflowId } : {}),
      idempotencyKey: rec.idempotencyKey,
      ...(rec.externalEffectKind ? { externalEffectKind: rec.externalEffectKind } : {}),
      ...(rec.externalEffectTarget ? { externalEffectTarget: rec.externalEffectTarget } : {}),
      ...(input.receipt !== undefined ? { receipt: structuredClone(input.receipt) } : {}),
      ...(input.output !== undefined ? { output: input.output } : {}),
      ...(input.outcome?.recoveredByProbe ? { recoveredByProbe: true } : {}),
      verifiedAt: input.outcome?.verifiedAt ?? nowIso,
    };
    rec.verifiedOutcomes.push(outcome);
    rec.status = "verified_done";
    rec.finishedAt = nowIso;
    rec.updatedAt = nowIso;
    if (input.output !== undefined) rec.output = input.output;
    delete rec.error;
    delete rec.crashRecoveryWarning;
    delete rec.queueState;
    await this.persist();
    return structuredClone(rec);
  }

  async recordJobVerifiedOutcome(
    jobId: string,
    input: Omit<VerifiedOutcome, "outcomeId" | "verifiedAt"> & {
      outcomeId?: string;
      verifiedAt?: string;
    },
  ): Promise<VerifiedOutcome> {
    const rec = this.snapshot.jobs[jobId];
    if (!rec) {
      throw new Error(`Cannot record verified outcome for unknown durable job "${jobId}".`);
    }
    const nowIso = this.now().toISOString();
    const outcome: VerifiedOutcome = {
      ...structuredClone(input),
      outcomeId: input.outcomeId ?? `out-${randomUUID().slice(0, 12)}`,
      jobId: input.jobId ?? rec.jobId,
      ...(input.missionId ?? rec.missionId ? { missionId: input.missionId ?? rec.missionId } : {}),
      ...(input.taskId ?? rec.taskId ? { taskId: input.taskId ?? rec.taskId } : {}),
      verifiedAt: input.verifiedAt ?? nowIso,
    };
    rec.verifiedOutcomes.push(outcome);
    rec.updatedAt = nowIso;
    await this.persist();
    return structuredClone(outcome);
  }

  async resolveJobWaitingApproval(
    jobId: string,
    decision: CrashRecoveryDecision,
  ): Promise<DurableJobRecord> {
    const rec = this.snapshot.jobs[jobId];
    if (!rec) {
      throw new Error(`Unknown durable job "${jobId}".`);
    }
    const nowIso = this.now().toISOString();
    if (decision.action === "retry") {
      rec.status = "queued";
      delete rec.crashRecoveryWarning;
      delete rec.note;
      delete rec.queueState;
      rec.updatedAt = nowIso;
      await this.persist();
      return structuredClone(rec);
    }
    if (decision.action === "mark_verified") {
      return this.markJobExternalVerified(jobId, {
        receipt: decision.receipt,
        output: decision.output,
        outcome: {
          status: "verified_done",
          summary:
            decision.note ??
            `User confirmed external action completed for job "${jobId}" after crash recovery.`,
        },
      });
    }
    rec.status = "cancelled";
    rec.finishedAt = nowIso;
    rec.updatedAt = nowIso;
    if (decision.note) rec.note = decision.note;
    delete rec.queueState;
    await this.persist();
    return structuredClone(rec);
  }

  // ---------- Workflow Run Checkpoints & Two-Phase External Action Fencing ----------

  getWorkflowRun(runId: string): DurableWorkflowRunCheckpoint | undefined {
    const run = this.snapshot.runs[runId];
    return run ? structuredClone(run) : undefined;
  }

  listWorkflowRuns(): DurableWorkflowRunCheckpoint[] {
    return Object.values(this.snapshot.runs).map((r) => structuredClone(r));
  }

  private resolveLeaseGuard(
    override?: DurableLeaseExecutionGuard | null,
  ): DurableLeaseExecutionGuard | null {
    if (override !== undefined) return override;
    if (typeof this.leaseGuardOption === "function") return this.leaseGuardOption() ?? null;
    return this.leaseGuardOption ?? null;
  }

  private resolveRequireActiveLease(override?: boolean): boolean {
    if (override !== undefined) return override;
    if (typeof this.multiPcRequireLeaseOption === "function") {
      return this.multiPcRequireLeaseOption() === true;
    }
    return this.multiPcRequireLeaseOption === true;
  }

  async initWorkflowRun(input: {
    runId: string;
    workflowId: string;
    workflowRevision?: string;
    inputsHash?: string;
    inputs?: unknown;
    totalSteps: number;
    currentStepIndex?: number;
    outsideText?: boolean;
    visualTaint?: VisualCaptureTarget | null;
    missionId?: string;
    taskId?: string;
    jobId?: string;
  }): Promise<DurableWorkflowRunCheckpoint> {
    this.loaded = true;
    const nowIso = this.now().toISOString();
    const resolvedInputsHash =
      input.inputsHash ??
      (input.inputs !== undefined ? computeCanonicalInputsHash(input.inputs) : undefined);
    const existing = this.snapshot.runs[input.runId];
    if (existing) {
      existing.totalSteps = input.totalSteps;
      existing.updatedAt = nowIso;
      if (input.workflowRevision !== undefined && existing.workflowRevision === undefined) {
        existing.workflowRevision = input.workflowRevision;
      }
      if (resolvedInputsHash !== undefined && existing.inputsHash === undefined) {
        existing.inputsHash = resolvedInputsHash;
      }
      if (input.missionId && !existing.missionId) existing.missionId = input.missionId;
      if (input.taskId && !existing.taskId) existing.taskId = input.taskId;
      if (input.jobId && !existing.jobId) existing.jobId = input.jobId;
      await this.persist();
      return structuredClone(existing);
    }
    const checkpoint: DurableWorkflowRunCheckpoint = {
      runId: input.runId,
      workflowId: input.workflowId,
      ...(input.workflowRevision !== undefined ? { workflowRevision: input.workflowRevision } : {}),
      ...(resolvedInputsHash !== undefined ? { inputsHash: resolvedInputsHash } : {}),
      ...(input.missionId ? { missionId: input.missionId } : {}),
      ...(input.taskId ? { taskId: input.taskId } : {}),
      ...(input.jobId ? { jobId: input.jobId } : {}),
      status: "running",
      currentStepIndex: input.currentStepIndex ?? 0,
      totalSteps: input.totalSteps,
      outsideText: Boolean(input.outsideText),
      visualTaint: input.visualTaint ? structuredClone(input.visualTaint) : null,
      stepStates: {},
      createdAt: nowIso,
      updatedAt: nowIso,
    };
    this.snapshot.runs[input.runId] = checkpoint;
    await this.persist();
    return structuredClone(checkpoint);
  }

  /** Alias for `initWorkflowRun` that binds `(workflowRevision, inputsHash)` at run start. */
  beginWorkflowRun(input: Parameters<DurableExecutionStore["initWorkflowRun"]>[0]): Promise<DurableWorkflowRunCheckpoint> {
    return this.initWorkflowRun(input);
  }

  /** Alias for `initWorkflowRun` that records a durable workflow run checkpoint. */
  recordWorkflowRun(input: Parameters<DurableExecutionStore["initWorkflowRun"]>[0]): Promise<DurableWorkflowRunCheckpoint> {
    return this.initWorkflowRun(input);
  }

  async updateRunTaint(
    runId: string,
    taint: { outsideText: boolean; visualTaint: VisualCaptureTarget | null },
  ): Promise<void> {
    const run = this.snapshot.runs[runId];
    if (!run) return;
    const changed =
      run.outsideText !== taint.outsideText ||
      JSON.stringify(run.visualTaint) !== JSON.stringify(taint.visualTaint);
    if (!changed) return;
    run.outsideText = run.outsideText || taint.outsideText;
    run.visualTaint = run.visualTaint ?? (taint.visualTaint ? structuredClone(taint.visualTaint) : null);
    run.updatedAt = this.now().toISOString();
    await this.persist();
  }

  async markStepRunning(
    runId: string,
    stepIndex: number,
    spec: {
      idempotencyKey: string;
      stepId?: string;
      workflowRevision?: string;
      inputsHash?: string;
      inputs?: unknown;
    },
  ): Promise<DurableWorkflowStepState> {
    const run = this.snapshot.runs[runId];
    if (!run) {
      throw new Error(`Cannot mark step running for unknown workflow run "${runId}".`);
    }
    const nowIso = this.now().toISOString();
    const prev = run.stepStates[stepIndex];
    const workflowRevision = spec.workflowRevision ?? run.workflowRevision;
    const inputsHash =
      spec.inputsHash ??
      (spec.inputs !== undefined ? computeCanonicalInputsHash(spec.inputs) : undefined) ??
      run.inputsHash;
    if (workflowRevision !== undefined && run.workflowRevision === undefined) {
      run.workflowRevision = workflowRevision;
    }
    if (inputsHash !== undefined && run.inputsHash === undefined) {
      run.inputsHash = inputsHash;
    }
    const next: DurableWorkflowStepState = {
      stepIndex,
      ...(spec.stepId ?? prev?.stepId ? { stepId: spec.stepId ?? prev?.stepId } : {}),
      status: "running",
      attempt: (prev?.attempt ?? 0) + 1,
      idempotencyKey: spec.idempotencyKey,
      ...(workflowRevision !== undefined ? { workflowRevision } : {}),
      ...(inputsHash !== undefined ? { inputsHash } : {}),
      startedAt: nowIso,
    };
    run.stepStates[stepIndex] = next;
    run.currentStepIndex = stepIndex;
    run.status = "running";
    run.updatedAt = nowIso;
    delete run.crashRecoveryWarning;
    await this.persist();
    return structuredClone(next);
  }

  /**
   * Phase 1 of two-phase external action fencing: writes `in_flight_external` durably to disk
   * BEFORE executing any external or mutating tool.
   */
  async markExternalInFlight(
    runId: string,
    stepIndex: number,
    spec: MarkExternalInFlightInput,
  ): Promise<DurableWorkflowStepState> {
    const run = this.snapshot.runs[runId];
    if (!run) {
      throw new Error(`Cannot fence external action for unknown workflow run "${runId}".`);
    }
    const nowIso = this.now().toISOString();
    const prev = run.stepStates[stepIndex];
    const workflowRevision = spec.workflowRevision ?? run.workflowRevision;
    const inputsHash =
      spec.inputsHash ??
      (spec.inputs !== undefined ? computeCanonicalInputsHash(spec.inputs) : undefined) ??
      run.inputsHash;
    if (workflowRevision !== undefined && run.workflowRevision === undefined) {
      run.workflowRevision = workflowRevision;
    }
    if (inputsHash !== undefined && run.inputsHash === undefined) {
      run.inputsHash = inputsHash;
    }
    const next: DurableWorkflowStepState = {
      stepIndex,
      ...(spec.stepId ?? prev?.stepId ? { stepId: spec.stepId ?? prev?.stepId } : {}),
      status: "in_flight_external",
      attempt: (prev?.attempt ?? 0) + 1,
      idempotencyKey: spec.idempotencyKey,
      ...(workflowRevision !== undefined ? { workflowRevision } : {}),
      ...(inputsHash !== undefined ? { inputsHash } : {}),
      startedAt: nowIso,
      externalEffectKind: spec.effectKind,
      ...(spec.target !== undefined ? { externalEffectTarget: spec.target } : {}),
      ...(spec.probeSpec !== undefined ? { probeSpec: structuredClone(spec.probeSpec) } : {}),
    };
    run.stepStates[stepIndex] = next;
    run.currentStepIndex = stepIndex;
    run.status = "in_flight_external";
    run.updatedAt = nowIso;
    delete run.crashRecoveryWarning;
    await this.persist();
    return structuredClone(next);
  }

  /**
   * Phase 2 of two-phase external action fencing: writes `verified_done` + receipt +
   * `VerifiedOutcome` durably to disk AFTER confirming external completion.
   */
  async markExternalVerified(
    runId: string,
    stepIndex: number,
    input: MarkExternalVerifiedInput = {},
  ): Promise<DurableWorkflowStepState> {
    const run = this.snapshot.runs[runId];
    if (!run) {
      throw new Error(`Cannot verify external action for unknown workflow run "${runId}".`);
    }
    const prev = run.stepStates[stepIndex];
    const nowIso = this.now().toISOString();
    const idempotencyKey =
      input.outcome?.idempotencyKey ??
      prev?.idempotencyKey ??
      buildDeterministicIdempotencyKey([runId, run.workflowId, stepIndex]);
    const effectKind =
      input.outcome?.externalEffectKind ?? prev?.externalEffectKind ?? "external_action";
    const effectTarget = input.outcome?.externalEffectTarget ?? prev?.externalEffectTarget;
    const workflowRevision =
      input.receiptBinding?.workflowRevision ??
      input.workflowRevision ??
      prev?.workflowRevision ??
      run.workflowRevision;
    const inputsHash =
      input.receiptBinding?.inputsHash ??
      input.inputsHash ??
      (input.inputs !== undefined ? computeCanonicalInputsHash(input.inputs) : undefined) ??
      prev?.inputsHash ??
      run.inputsHash;
    if (workflowRevision !== undefined && run.workflowRevision === undefined) {
      run.workflowRevision = workflowRevision;
    }
    if (inputsHash !== undefined && run.inputsHash === undefined) {
      run.inputsHash = inputsHash;
    }
    const receiptBinding: ReceiptBinding | undefined =
      input.receiptBinding ??
      (workflowRevision !== undefined && inputsHash !== undefined
        ? {
            workflowRevision,
            inputsHash,
            ...(prev?.stepId ? { stepId: prev.stepId } : {}),
            idempotencyKey,
          }
        : undefined);

    const outcome: VerifiedOutcome = {
      outcomeId: input.outcome?.outcomeId ?? `out-${randomUUID().slice(0, 12)}`,
      kind: input.outcome?.kind ?? effectKind,
      status: input.outcome?.status ?? "verified_done",
      summary:
        input.outcome?.summary ??
        `Verified external step ${prev?.stepId ?? `#${stepIndex}`} (${effectKind})`,
      ...(run.missionId ? { missionId: run.missionId } : {}),
      ...(run.taskId ? { taskId: run.taskId } : {}),
      ...(run.jobId ? { jobId: run.jobId } : {}),
      runId: run.runId,
      workflowId: run.workflowId,
      ...(workflowRevision !== undefined ? { workflowRevision } : {}),
      ...(inputsHash !== undefined ? { inputsHash } : {}),
      ...(receiptBinding ? { receiptBinding: structuredClone(receiptBinding) } : {}),
      stepIndex,
      ...(prev?.stepId ? { stepId: prev.stepId } : {}),
      idempotencyKey,
      externalEffectKind: effectKind,
      ...(effectTarget !== undefined ? { externalEffectTarget: effectTarget } : {}),
      ...(input.receipt !== undefined ? { receipt: structuredClone(input.receipt) } : {}),
      ...(input.output !== undefined ? { output: input.output } : {}),
      ...(input.outcome?.recoveredByProbe ? { recoveredByProbe: true } : {}),
      verifiedAt: input.outcome?.verifiedAt ?? nowIso,
    };

    const next: DurableWorkflowStepState = {
      stepIndex,
      ...(prev?.stepId ? { stepId: prev.stepId } : {}),
      status: "verified_done",
      attempt: Math.max(1, prev?.attempt ?? 1),
      idempotencyKey,
      ...(workflowRevision !== undefined ? { workflowRevision } : {}),
      ...(inputsHash !== undefined ? { inputsHash } : {}),
      ...(receiptBinding ? { receiptBinding: structuredClone(receiptBinding) } : {}),
      ...(prev?.startedAt ? { startedAt: prev.startedAt } : {}),
      completedAt: nowIso,
      externalEffectKind: effectKind,
      ...(effectTarget !== undefined ? { externalEffectTarget: effectTarget } : {}),
      ...(prev?.probeSpec ? { probeSpec: prev.probeSpec } : {}),
      ...(input.receipt !== undefined ? { receipt: structuredClone(input.receipt) } : {}),
      verifiedOutcome: outcome,
      ...(input.output !== undefined ? { output: input.output } : {}),
    };
    run.stepStates[stepIndex] = next;
    run.currentStepIndex = Math.max(run.currentStepIndex, stepIndex + 1);
    if (input.outsideText) run.outsideText = true;
    if (input.visualTaint) run.visualTaint ??= structuredClone(input.visualTaint);
    run.status = run.currentStepIndex >= run.totalSteps ? "verified_done" : "running";
    if (run.status === "verified_done") {
      run.completedAt = nowIso;
    }
    run.updatedAt = nowIso;
    delete run.crashRecoveryWarning;

    const linkedJob = run.jobId ? this.snapshot.jobs[run.jobId] : undefined;
    if (linkedJob) {
      linkedJob.verifiedOutcomes.push(structuredClone(outcome));
      linkedJob.updatedAt = nowIso;
    }

    await this.persist();
    return structuredClone(next);
  }

  /** Marks a non-external (pure/read-only) workflow step as `verified_done` durably. */
  async markStepVerified(
    runId: string,
    stepIndex: number,
    input: {
      output?: string;
      receipt?: unknown;
      outcome?: Partial<Omit<VerifiedOutcome, "outcomeId" | "verifiedAt">> & {
        outcomeId?: string;
        verifiedAt?: string;
      };
      outsideText?: boolean;
      visualTaint?: VisualCaptureTarget | null;
      workflowRevision?: string;
      inputsHash?: string;
      inputs?: unknown;
      receiptBinding?: ReceiptBinding;
    } = {},
  ): Promise<DurableWorkflowStepState> {
    const run = this.snapshot.runs[runId];
    if (!run) {
      throw new Error(`Cannot mark step verified for unknown workflow run "${runId}".`);
    }
    const prev = run.stepStates[stepIndex];
    const nowIso = this.now().toISOString();
    const idempotencyKey =
      prev?.idempotencyKey ?? buildDeterministicIdempotencyKey([runId, run.workflowId, stepIndex]);
    const workflowRevision =
      input.receiptBinding?.workflowRevision ??
      input.workflowRevision ??
      prev?.workflowRevision ??
      run.workflowRevision;
    const inputsHash =
      input.receiptBinding?.inputsHash ??
      input.inputsHash ??
      (input.inputs !== undefined ? computeCanonicalInputsHash(input.inputs) : undefined) ??
      prev?.inputsHash ??
      run.inputsHash;
    if (workflowRevision !== undefined && run.workflowRevision === undefined) {
      run.workflowRevision = workflowRevision;
    }
    if (inputsHash !== undefined && run.inputsHash === undefined) {
      run.inputsHash = inputsHash;
    }
    const receiptBinding: ReceiptBinding | undefined =
      input.receiptBinding ??
      (workflowRevision !== undefined && inputsHash !== undefined
        ? {
            workflowRevision,
            inputsHash,
            ...(prev?.stepId ? { stepId: prev.stepId } : {}),
            idempotencyKey,
          }
        : undefined);
    const outcome: VerifiedOutcome = {
      outcomeId: input.outcome?.outcomeId ?? `out-${randomUUID().slice(0, 12)}`,
      kind: input.outcome?.kind ?? "workflow_step",
      status: input.outcome?.status ?? "verified_done",
      summary:
        input.outcome?.summary ??
        `Completed workflow step ${prev?.stepId ?? `#${stepIndex}`}`,
      ...(run.missionId ? { missionId: run.missionId } : {}),
      ...(run.taskId ? { taskId: run.taskId } : {}),
      ...(run.jobId ? { jobId: run.jobId } : {}),
      runId: run.runId,
      workflowId: run.workflowId,
      ...(workflowRevision !== undefined ? { workflowRevision } : {}),
      ...(inputsHash !== undefined ? { inputsHash } : {}),
      ...(receiptBinding ? { receiptBinding: structuredClone(receiptBinding) } : {}),
      stepIndex,
      ...(prev?.stepId ? { stepId: prev.stepId } : {}),
      idempotencyKey,
      ...(input.receipt !== undefined ? { receipt: structuredClone(input.receipt) } : {}),
      ...(input.output !== undefined ? { output: input.output } : {}),
      verifiedAt: input.outcome?.verifiedAt ?? nowIso,
    };

    const next: DurableWorkflowStepState = {
      stepIndex,
      ...(prev?.stepId ? { stepId: prev.stepId } : {}),
      status: "verified_done",
      attempt: Math.max(1, prev?.attempt ?? 1),
      idempotencyKey,
      ...(workflowRevision !== undefined ? { workflowRevision } : {}),
      ...(inputsHash !== undefined ? { inputsHash } : {}),
      ...(receiptBinding ? { receiptBinding: structuredClone(receiptBinding) } : {}),
      ...(prev?.startedAt ? { startedAt: prev.startedAt } : {}),
      completedAt: nowIso,
      ...(input.receipt !== undefined ? { receipt: structuredClone(input.receipt) } : {}),
      verifiedOutcome: outcome,
      ...(input.output !== undefined ? { output: input.output } : {}),
    };
    run.stepStates[stepIndex] = next;
    run.currentStepIndex = Math.max(run.currentStepIndex, stepIndex + 1);
    if (input.outsideText) run.outsideText = true;
    if (input.visualTaint) run.visualTaint ??= structuredClone(input.visualTaint);
    run.status = run.currentStepIndex >= run.totalSteps ? "verified_done" : "running";
    if (run.status === "verified_done") {
      run.completedAt = nowIso;
    }
    run.updatedAt = nowIso;
    delete run.crashRecoveryWarning;

    const linkedJob = run.jobId ? this.snapshot.jobs[run.jobId] : undefined;
    if (linkedJob) {
      linkedJob.verifiedOutcomes.push(structuredClone(outcome));
      linkedJob.updatedAt = nowIso;
    }

    await this.persist();
    return structuredClone(next);
  }

  async markStepFailed(
    runId: string,
    stepIndex: number,
    error: string,
  ): Promise<DurableWorkflowStepState | undefined> {
    const run = this.snapshot.runs[runId];
    if (!run) return undefined;
    const prev = run.stepStates[stepIndex];
    const nowIso = this.now().toISOString();
    const next: DurableWorkflowStepState = {
      stepIndex,
      ...(prev?.stepId ? { stepId: prev.stepId } : {}),
      status: "failed",
      attempt: Math.max(1, prev?.attempt ?? 1),
      idempotencyKey:
        prev?.idempotencyKey ?? buildDeterministicIdempotencyKey([runId, run.workflowId, stepIndex]),
      ...(prev?.startedAt ? { startedAt: prev.startedAt } : {}),
      completedAt: nowIso,
      ...(prev?.externalEffectKind ? { externalEffectKind: prev.externalEffectKind } : {}),
      ...(prev?.externalEffectTarget ? { externalEffectTarget: prev.externalEffectTarget } : {}),
      ...(prev?.probeSpec ? { probeSpec: prev.probeSpec } : {}),
      error,
    };
    run.stepStates[stepIndex] = next;
    run.status = "failed";
    run.error = error;
    run.updatedAt = nowIso;
    await this.persist();
    return structuredClone(next);
  }

  async markRunCompleted(runId: string): Promise<DurableWorkflowRunCheckpoint | undefined> {
    const run = this.snapshot.runs[runId];
    if (!run) return undefined;
    const nowIso = this.now().toISOString();
    run.status = "verified_done";
    run.currentStepIndex = Math.max(run.currentStepIndex, run.totalSteps);
    run.completedAt = nowIso;
    run.updatedAt = nowIso;
    delete run.crashRecoveryWarning;
    delete run.error;
    await this.persist();
    return structuredClone(run);
  }

  async markRunFailed(runId: string, error: string): Promise<DurableWorkflowRunCheckpoint | undefined> {
    const run = this.snapshot.runs[runId];
    if (!run) return undefined;
    const nowIso = this.now().toISOString();
    run.status = "failed";
    run.error = error;
    run.updatedAt = nowIso;
    await this.persist();
    return structuredClone(run);
  }

  async markRunPaused(
    runId: string,
    pausedStepIndex: number,
  ): Promise<DurableWorkflowRunCheckpoint | undefined> {
    const run = this.snapshot.runs[runId];
    if (!run) return undefined;
    const nowIso = this.now().toISOString();
    const step = run.stepStates[pausedStepIndex];
    if (step) {
      if (step.status === "in_flight_external" && step.probeSpec) {
        // Keep `in_flight_external` when a probeSpec is configured so resume runs the
        // ExternalStateProbe first (`already_applied` -> `verified_done`, `not_applied` -> safe retry).
        delete step.error;
        delete step.crashRecoveryWarning;
      } else if (step.status === "running" || step.status === "in_flight_external") {
        step.status = "pending";
        delete step.error;
        delete step.crashRecoveryWarning;
      }
    }
    run.currentStepIndex = Math.min(run.currentStepIndex, pausedStepIndex);
    run.status = "queued";
    run.updatedAt = nowIso;
    delete run.crashRecoveryWarning;
    delete run.error;
    await this.persist();
    return structuredClone(run);
  }

  async markRunCancelled(
    runId: string,
    reason?: string,
  ): Promise<DurableWorkflowRunCheckpoint | undefined> {
    const run = this.snapshot.runs[runId];
    if (!run) return undefined;
    const nowIso = this.now().toISOString();
    run.status = "cancelled";
    if (reason) run.error = reason;
    run.completedAt = nowIso;
    run.updatedAt = nowIso;
    await this.persist();
    return structuredClone(run);
  }

  async resolveRunWaitingApproval(
    runId: string,
    stepIndex: number,
    decision: CrashRecoveryDecision,
  ): Promise<DurableWorkflowRunCheckpoint> {
    const run = this.snapshot.runs[runId];
    if (!run) {
      throw new Error(`Unknown workflow run "${runId}".`);
    }
    const step = run.stepStates[stepIndex];
    if (!step) {
      throw new Error(`Unknown step ${stepIndex} on workflow run "${runId}".`);
    }
    const nowIso = this.now().toISOString();
    if (decision.action === "retry") {
      step.status = "pending";
      delete step.crashRecoveryWarning;
      delete step.error;
      run.currentStepIndex = stepIndex;
      run.status = "queued";
      delete run.crashRecoveryWarning;
      run.updatedAt = nowIso;
      const linkedJob = run.jobId ? this.snapshot.jobs[run.jobId] : undefined;
      if (linkedJob) {
        linkedJob.status = "queued";
        delete linkedJob.crashRecoveryWarning;
        delete linkedJob.note;
        linkedJob.updatedAt = nowIso;
      }
      await this.persist();
      return structuredClone(run);
    }
    if (decision.action === "mark_verified") {
      await this.markExternalVerified(runId, stepIndex, {
        receipt: decision.receipt,
        output: decision.output,
        outcome: {
          status: "verified_done",
          summary:
            decision.note ??
            `User verified step ${step.stepId ?? `#${stepIndex}`} already completed after crash.`,
        },
      });
      const updated = this.snapshot.runs[runId];
      if (!updated) {
        throw new Error(`Unknown workflow run "${runId}".`);
      }
      const linkedJob = updated.jobId ? this.snapshot.jobs[updated.jobId] : undefined;
      if (linkedJob) {
        linkedJob.status = updated.status === "verified_done" ? "verified_done" : "queued";
        delete linkedJob.crashRecoveryWarning;
        delete linkedJob.note;
        linkedJob.updatedAt = this.now().toISOString();
        await this.persist();
      }
      return structuredClone(updated);
    }
    step.status = "cancelled";
    step.completedAt = nowIso;
    if (decision.note) step.error = decision.note;
    run.status = "cancelled";
    run.completedAt = nowIso;
    if (decision.note) run.error = decision.note;
    run.updatedAt = nowIso;
    const linkedJob = run.jobId ? this.snapshot.jobs[run.jobId] : undefined;
    if (linkedJob) {
      linkedJob.status = "cancelled";
      linkedJob.finishedAt = nowIso;
      linkedJob.updatedAt = nowIso;
    }
    await this.persist();
    return structuredClone(run);
  }

  // ---------- Crash-Recovery "Check Before Retry" Reconciler ----------

  private findProbe(
    ctx: ExternalProbeContext,
    overrideProbes?: Readonly<Record<string, ExternalStateProbe>>,
    fallbackProbe?: ExternalStateProbe,
  ): ExternalStateProbe | undefined {
    const candidates = [ctx.probeSpec?.kind, ctx.effectKind].filter(
      (k): k is string => typeof k === "string" && k.length > 0,
    );
    for (const key of candidates) {
      if (overrideProbes && Object.hasOwn(overrideProbes, key)) {
        return overrideProbes[key];
      }
      const registered = this.probes.get(key);
      if (registered) return registered;
    }
    return fallbackProbe;
  }

  private async runProbeSafely(
    ctx: ExternalProbeContext,
    overrideProbes?: Readonly<Record<string, ExternalStateProbe>>,
    fallbackProbe?: ExternalStateProbe,
  ): Promise<ExternalProbeResult> {
    const probe = this.findProbe(ctx, overrideProbes, fallbackProbe);
    if (!probe) {
      return {
        verdict: "indeterminate",
        reason: `No ExternalStateProbe registered for "${ctx.probeSpec?.kind ?? ctx.effectKind}".`,
      };
    }
    try {
      const result = await probe(ctx);
      if (
        result &&
        (result.verdict === "already_applied" ||
          result.verdict === "not_applied" ||
          result.verdict === "indeterminate")
      ) {
        return {
          verdict: result.verdict,
          reason: scrubDurableText(result.reason),
          ...(result.receipt !== undefined ? { receipt: scrubDurableValue(result.receipt) } : {}),
          ...(result.output !== undefined ? { output: scrubDurableText(result.output) } : {}),
          ...(result.outcomeSummary !== undefined
            ? { outcomeSummary: scrubDurableText(result.outcomeSummary) }
            : {}),
        };
      }
      return {
        verdict: "indeterminate",
        reason: "ExternalStateProbe returned an invalid verdict.",
      };
    } catch (error) {
      return {
        verdict: "indeterminate",
        reason: `ExternalStateProbe threw an error: ${scrubDurableText(error instanceof Error ? error.message : String(error))}`,
      };
    }
  }

  private findStepState(
    run: DurableWorkflowRunCheckpoint,
    stepIndexOrId: number | string,
  ): DurableWorkflowStepState | undefined {
    if (typeof stepIndexOrId === "number") {
      return run.stepStates[stepIndexOrId];
    }
    for (const step of Object.values(run.stepStates)) {
      if (step.stepId === stepIndexOrId) return step;
    }
    const numeric = Number(stepIndexOrId);
    if (Number.isInteger(numeric) && numeric >= 0) {
      return run.stepStates[numeric];
    }
    return undefined;
  }

  private resolveExpectedBindingForRun(
    run: DurableWorkflowRunCheckpoint,
    options: ReconcileAfterRestartOptions,
  ): { expectedRevision?: string; expectedInputsHash?: string; constrained: boolean } {
    const perRun = options.expectedRunBindings?.[run.runId];
    const optRev =
      perRun?.workflowRevision !== undefined
        ? perRun.workflowRevision
        : typeof options.expectedRevision === "string"
          ? options.expectedRevision
          : options.expectedRevision && Object.hasOwn(options.expectedRevision, run.runId)
            ? options.expectedRevision[run.runId]
            : undefined;
    const optHash =
      perRun?.inputsHash !== undefined
        ? perRun.inputsHash
        : perRun?.inputs !== undefined
          ? computeCanonicalInputsHash(perRun.inputs)
          : typeof options.expectedInputsHash === "string"
            ? options.expectedInputsHash
            : options.expectedInputsHash && Object.hasOwn(options.expectedInputsHash, run.runId)
              ? options.expectedInputsHash[run.runId]
              : options.expectedInputs !== undefined
                ? computeCanonicalInputsHash(options.expectedInputs)
                : undefined;
    const constrained = optRev !== undefined || optHash !== undefined;
    return {
      expectedRevision: optRev ?? run.workflowRevision,
      expectedInputsHash: optHash ?? run.inputsHash,
      constrained,
    };
  }

  private checkStepBindingMatch(
    step: DurableWorkflowStepState,
    expectedRevision: string | undefined,
    expectedInputsHash: string | undefined,
    requireBinding: boolean,
  ): { ok: true; binding?: ReceiptBinding } | { ok: false; reason: ReceiptValidationReason } {
    const binding = step.receiptBinding;
    const storedRevision = binding?.workflowRevision ?? step.workflowRevision;
    const storedInputsHash = binding?.inputsHash ?? step.inputsHash;
    if (requireBinding) {
      if (
        !binding ||
        !binding.workflowRevision ||
        !binding.inputsHash ||
        !binding.idempotencyKey
      ) {
        return { ok: false, reason: "missing-receipt-binding" };
      }
    }
    if (expectedRevision !== undefined) {
      if (!storedRevision) return { ok: false, reason: "missing-receipt-binding" };
      if (storedRevision !== expectedRevision) {
        return { ok: false, reason: "workflow-revision-mismatch" };
      }
    }
    if (expectedInputsHash !== undefined) {
      if (!storedInputsHash) return { ok: false, reason: "missing-receipt-binding" };
      if (storedInputsHash !== expectedInputsHash) {
        return { ok: false, reason: "inputs-hash-mismatch" };
      }
    }
    return { ok: true, ...(binding ? { binding } : {}) };
  }

  /**
   * Returns a verified step receipt ONLY when the persisted receipt carries a valid
   * `ReceiptBinding` matching the exact expected `(workflowRevision, inputsHash)`.
   * Never returns a receipt for a different workflow revision or different inputs.
   */
  getVerifiedReceipt(
    runId: string,
    stepIndexOrId: number | string,
    options: VerifiedReceiptCheckOptions = {},
  ): VerifiedReceiptResult {
    const run = this.snapshot.runs[runId];
    if (!run) {
      return { verified: false, reusable: false, reason: "run-not-found" };
    }
    const step = this.findStepState(run, stepIndexOrId);
    if (!step) {
      return { verified: false, reusable: false, reason: "step-not-found" };
    }
    if (step.status !== "verified_done") {
      return { verified: false, reusable: false, reason: "step-not-verified" };
    }
    const expectedRevision = options.expectedRevision ?? run.workflowRevision;
    const expectedInputsHash =
      options.expectedInputsHash ??
      (options.expectedInputs !== undefined
        ? computeCanonicalInputsHash(options.expectedInputs)
        : run.inputsHash);

    const check = this.checkStepBindingMatch(step, expectedRevision, expectedInputsHash, true);
    if (!check.ok) {
      return { verified: false, reusable: false, reason: check.reason };
    }
    return {
      verified: true,
      reusable: true,
      reason: "verified",
      ...(step.receipt !== undefined ? { receipt: structuredClone(step.receipt) } : {}),
      ...(step.output !== undefined ? { output: step.output } : {}),
      ...(check.binding ? { receiptBinding: structuredClone(check.binding) } : {}),
      step: structuredClone(step),
    };
  }

  /**
   * Checks whether a persisted step's receipt can be safely reused during recovery without
   * re-executing the step. Rejects missing bindings, revision mismatches, and input hash mismatches.
   */
  canReuseStepReceipt(
    runId: string,
    stepIndexOrId: number | string,
    options: VerifiedReceiptCheckOptions = {},
  ): VerifiedReceiptResult {
    return this.getVerifiedReceipt(runId, stepIndexOrId, options);
  }

  /**
   * Execution-time Multi-PC lease guard hook for callers (e.g. `WorkflowRunner`, recovery replay)
   * sharing this `DurableExecutionStore`. Throws `MissionLeaseError` when blocked.
   */
  async assertExecutionAllowedByLease(input: {
    missionId?: string;
    stepId: string;
    actionDigest: string;
    epoch?: number;
    requireActiveLease?: boolean;
  }): Promise<void> {
    if (!input.missionId) return;
    const leaseGuard = this.resolveLeaseGuard();
    if (!leaseGuard) return;
    await leaseGuard.ensureLoaded();
    leaseGuard.assertCanExecuteAction({
      missionId: input.missionId,
      stepId: input.stepId,
      actionDigest: input.actionDigest,
      ...(input.epoch !== undefined ? { epoch: input.epoch } : {}),
      requireActiveLease: this.resolveRequireActiveLease(input.requireActiveLease),
    });
  }

  private async checkLeaseForReplay(
    leaseGuardOrResolver:
      | DurableLeaseExecutionGuard
      | null
      | (() => DurableLeaseExecutionGuard | null),
    requireActiveLease: boolean,
    missionId: string | undefined,
    stepId: string,
    actionDigest: string,
  ): Promise<{ allowed: true } | { allowed: false; reason: string }> {
    if (!missionId) return { allowed: true };
    const leaseGuard =
      typeof leaseGuardOrResolver === "function" ? leaseGuardOrResolver() : leaseGuardOrResolver;
    if (!leaseGuard) return { allowed: true };
    try {
      await leaseGuard.ensureLoaded();
      leaseGuard.assertCanExecuteAction({
        missionId,
        stepId,
        actionDigest,
        requireActiveLease,
      });
      return { allowed: true };
    } catch (error) {
      const code =
        typeof (error as { code?: unknown } | null)?.code === "string"
          ? (error as { code: string }).code
          : "lease-denied";
      const message = error instanceof Error ? error.message : String(error);
      return { allowed: false, reason: `${code}: ${message}` };
    }
  }

  /**
   * Reconciles durable workflow runs and queued jobs after a process restart or crash:
   * - `running` (pure/idempotent) -> resumes cleanly from last durable checkpoint.
   * - `in_flight_external` / `unknown_after_crash` -> NEVER blindly retried! Transitions durably
   *   to `unknown_after_crash`, executes matching `ExternalStateProbe`, and promotes
   *   `"already_applied"` to `verified_done`, `"not_applied"` to safe retry, or
   *   `"indeterminate"` (or missing probe) to `waiting_approval` with an explicit warning.
   * - Persisted receipts whose `(workflowRevision, inputsHash)` do not match expected values are
   *   invalidated and NEVER reused.
   * - Optional Multi-PC `leaseGuard` blocks recovery replays when this node is not the active owner.
   */
  async reconcileAfterRestart(
    options: ReconcileAfterRestartOptions = {},
  ): Promise<ReconciliationReport> {
    if (options.reloadFromDisk !== false) {
      await this.load({ force: true });
    }
    const nowIso = this.now().toISOString();
    const runFilter = options.runIds ? new Set(options.runIds) : null;
    const jobFilter = options.jobIds ? new Set(options.jobIds) : null;
    let cachedLeaseGuard: DurableLeaseExecutionGuard | null | undefined;
    const leaseGuard = (): DurableLeaseExecutionGuard | null => {
      if (cachedLeaseGuard === undefined) {
        cachedLeaseGuard = this.resolveLeaseGuard(options.leaseGuard);
      }
      return cachedLeaseGuard;
    };
    const requireActiveLease = this.resolveRequireActiveLease(options.requireActiveLease);

    const items: ReconciledItem[] = [];
    const resumableRunIds = new Set<string>();
    const resumableJobIds = new Set<string>();
    const waitingApprovalIds = new Set<string>();
    const recoveredVerifiedIds = new Set<string>();

    // Phase 1: Reconcile workflow runs first so workflow-backed jobs can inherit their exact state.
    for (const run of Object.values(this.snapshot.runs)) {
      if (runFilter && !runFilter.has(run.runId)) continue;
      const expectedBinding = this.resolveExpectedBindingForRun(run, options);

      // Even if a run previously finished (`verified_done`), invalidate stale receipts whenever
      // the caller supplies an expected `(workflowRevision, inputs/inputsHash)` that no longer matches!
      if (TERMINAL_RUN_STATUSES.has(run.status) && !expectedBinding.constrained) continue;
      if (run.status === "failed" || run.status === "cancelled") continue;

      const stepIndices = Object.keys(run.stepStates)
        .map((k) => Number(k))
        .filter((n) => Number.isInteger(n) && n >= 0)
        .sort((a, b) => a - b);

      let invalidatedAnyStep = false;
      for (const stepIndex of stepIndices) {
        const step = run.stepStates[stepIndex];
        if (!step || step.status !== "verified_done") continue;
        const shouldCheckBinding =
          expectedBinding.constrained ||
          step.receiptBinding !== undefined ||
          run.workflowRevision !== undefined ||
          run.inputsHash !== undefined;
        if (!shouldCheckBinding) continue;
        const bindingCheck = this.checkStepBindingMatch(
          step,
          expectedBinding.expectedRevision,
          expectedBinding.expectedInputsHash,
          expectedBinding.constrained,
        );
        if (!bindingCheck.ok) {
          invalidatedAnyStep = true;
          step.status = "pending";
          delete step.receipt;
          delete step.receiptBinding;
          delete step.verifiedOutcome;
          delete step.output;
          delete step.completedAt;
          run.currentStepIndex = Math.min(run.currentStepIndex, stepIndex);
          if (run.status === "verified_done") {
            run.status = "queued";
            delete run.completedAt;
          }
          run.updatedAt = this.now().toISOString();
          await this.persist();
          items.push({
            entityType: "workflow_step",
            id: run.runId,
            stepIndex,
            previousStatus: "verified_done",
            finalStatus: "pending",
            action: "invalidated_stale_receipt",
            reason: bindingCheck.reason,
          });
        }
      }

      if (TERMINAL_RUN_STATUSES.has(run.status)) continue;

      if (run.status === "waiting_approval") {
        waitingApprovalIds.add(run.runId);
        continue;
      }

      let handledAnyStep = invalidatedAnyStep;
      let escalated = false;
      let blockedByLease = false;

      if (invalidatedAnyStep) {
        const leaseVerdict = await this.checkLeaseForReplay(
          leaseGuard,
          requireActiveLease,
          run.missionId,
          `run:${run.runId}:step:${run.currentStepIndex}`,
          buildDeterministicIdempotencyKey([
            run.runId,
            expectedBinding.expectedRevision ?? run.workflowRevision,
            expectedBinding.expectedInputsHash ?? run.inputsHash,
            run.currentStepIndex,
          ]),
        );
        if (leaseVerdict.allowed) {
          run.status = "queued";
          resumableRunIds.add(run.runId);
        } else {
          blockedByLease = true;
          items.push({
            entityType: "workflow_step",
            id: run.runId,
            stepIndex: run.currentStepIndex,
            previousStatus: run.status,
            finalStatus: run.status,
            action: "blocked_by_lease",
            reason: leaseVerdict.reason,
          });
        }
      }

      for (const stepIndex of stepIndices) {
        const step = run.stepStates[stepIndex];
        if (!step) continue;

        if (step.status === "in_flight_external" || step.status === "unknown_after_crash") {
          handledAnyStep = true;
          const prevStatus = step.status;
          // Persist `unknown_after_crash` durably BEFORE running the probe so crash provenance
          // is never lost even if probing itself is interrupted.
          step.status = "unknown_after_crash";
          run.status = "unknown_after_crash";
          run.updatedAt = this.now().toISOString();
          await this.persist();

          const effectKind = step.externalEffectKind ?? "external_action";
          const probeCtx: ExternalProbeContext = {
            entityType: "workflow_step",
            runId: run.runId,
            workflowId: run.workflowId,
            ...(step.workflowRevision ?? run.workflowRevision
              ? { workflowRevision: step.workflowRevision ?? run.workflowRevision }
              : {}),
            ...(step.inputsHash ?? run.inputsHash
              ? { inputsHash: step.inputsHash ?? run.inputsHash }
              : {}),
            stepIndex,
            ...(step.stepId ? { stepId: step.stepId } : {}),
            ...(run.jobId ? { jobId: run.jobId } : {}),
            ...(run.missionId ? { missionId: run.missionId } : {}),
            ...(run.taskId ? { taskId: run.taskId } : {}),
            idempotencyKey: step.idempotencyKey,
            effectKind,
            ...(step.externalEffectTarget !== undefined ? { target: step.externalEffectTarget } : {}),
            ...(step.probeSpec ? { probeSpec: step.probeSpec } : {}),
            ...(step.startedAt ? { startedAt: step.startedAt } : {}),
          };

          const probeRes = await this.runProbeSafely(
            probeCtx,
            options.probes,
            options.fallbackProbe,
          );

          if (probeRes.verdict === "already_applied") {
            const bindingCheck = expectedBinding.constrained
              ? this.checkStepBindingMatch(
                  step,
                  expectedBinding.expectedRevision,
                  expectedBinding.expectedInputsHash,
                  false,
                )
              : ({ ok: true } as const);

            if (!bindingCheck.ok) {
              // Never promote an already-applied external probe from a different revision/inputs!
              const invalidatedAt = this.now().toISOString();
              step.status = "pending";
              delete step.receipt;
              delete step.receiptBinding;
              delete step.verifiedOutcome;
              delete step.crashRecoveryWarning;
              run.currentStepIndex = Math.min(run.currentStepIndex, stepIndex);
              run.status = "queued";
              run.updatedAt = invalidatedAt;
              delete run.crashRecoveryWarning;
              await this.persist();

              const leaseVerdict = await this.checkLeaseForReplay(
                leaseGuard,
                requireActiveLease,
                run.missionId,
                step.stepId ?? `step-${stepIndex}`,
                step.idempotencyKey,
              );
              if (leaseVerdict.allowed) {
                resumableRunIds.add(run.runId);
              } else {
                blockedByLease = true;
                items.push({
                  entityType: "workflow_step",
                  id: run.runId,
                  stepIndex,
                  previousStatus: prevStatus,
                  finalStatus: "pending",
                  action: "blocked_by_lease",
                  reason: leaseVerdict.reason,
                });
              }

              items.push({
                entityType: "workflow_step",
                id: run.runId,
                stepIndex,
                previousStatus: prevStatus,
                intermediateStatus: "unknown_after_crash",
                finalStatus: "pending",
                probeVerdict: "already_applied",
                action: "invalidated_stale_receipt",
                reason: bindingCheck.reason,
              });
              continue;
            }

            const recoveredAt = this.now().toISOString();
            const boundRevision = step.workflowRevision ?? run.workflowRevision;
            const boundInputsHash = step.inputsHash ?? run.inputsHash;
            const recoveredBinding: ReceiptBinding | undefined =
              boundRevision !== undefined && boundInputsHash !== undefined
                ? {
                    workflowRevision: boundRevision,
                    inputsHash: boundInputsHash,
                    ...(step.stepId ? { stepId: step.stepId } : {}),
                    idempotencyKey: step.idempotencyKey,
                  }
                : undefined;
            const outcome: VerifiedOutcome = {
              outcomeId: `out-${randomUUID().slice(0, 12)}`,
              kind: effectKind,
              status: "recovered_verified",
              summary:
                probeRes.outcomeSummary ??
                `Recovered already-applied external step ${step.stepId ?? `#${stepIndex}`} via probe without re-execution.`,
              ...(run.missionId ? { missionId: run.missionId } : {}),
              ...(run.taskId ? { taskId: run.taskId } : {}),
              ...(run.jobId ? { jobId: run.jobId } : {}),
              runId: run.runId,
              workflowId: run.workflowId,
              ...(boundRevision !== undefined ? { workflowRevision: boundRevision } : {}),
              ...(boundInputsHash !== undefined ? { inputsHash: boundInputsHash } : {}),
              ...(recoveredBinding ? { receiptBinding: structuredClone(recoveredBinding) } : {}),
              stepIndex,
              ...(step.stepId ? { stepId: step.stepId } : {}),
              idempotencyKey: step.idempotencyKey,
              externalEffectKind: effectKind,
              ...(step.externalEffectTarget !== undefined
                ? { externalEffectTarget: step.externalEffectTarget }
                : {}),
              ...(probeRes.receipt !== undefined
                ? { receipt: structuredClone(probeRes.receipt) }
                : {}),
              ...(probeRes.output !== undefined ? { output: probeRes.output } : {}),
              recoveredByProbe: true,
              verifiedAt: recoveredAt,
            };
            step.status = "verified_done";
            step.completedAt = recoveredAt;
            if (recoveredBinding) step.receiptBinding = structuredClone(recoveredBinding);
            if (probeRes.receipt !== undefined) step.receipt = structuredClone(probeRes.receipt);
            if (probeRes.output !== undefined) step.output = probeRes.output;
            step.verifiedOutcome = outcome;
            delete step.crashRecoveryWarning;

            run.currentStepIndex = Math.max(run.currentStepIndex, stepIndex + 1);
            if (run.currentStepIndex >= run.totalSteps) {
              run.status = "verified_done";
              run.completedAt = recoveredAt;
              recoveredVerifiedIds.add(run.runId);
            } else {
              run.status = "queued";
              if (!blockedByLease) resumableRunIds.add(run.runId);
            }
            run.updatedAt = recoveredAt;
            delete run.crashRecoveryWarning;

            const linkedJob = run.jobId ? this.snapshot.jobs[run.jobId] : undefined;
            if (linkedJob) {
              linkedJob.verifiedOutcomes.push(structuredClone(outcome));
              linkedJob.updatedAt = recoveredAt;
            }
            await this.persist();

            items.push({
              entityType: "workflow_step",
              id: run.runId,
              stepIndex,
              previousStatus: prevStatus,
              intermediateStatus: "unknown_after_crash",
              finalStatus: "verified_done",
              probeVerdict: "already_applied",
              action: "recovered_already_applied",
              reason: probeRes.reason,
              ...(probeRes.receipt !== undefined ? { receipt: structuredClone(probeRes.receipt) } : {}),
            });
          } else if (probeRes.verdict === "not_applied") {
            const leaseVerdict = await this.checkLeaseForReplay(
              leaseGuard,
              requireActiveLease,
              run.missionId,
              step.stepId ?? `step-${stepIndex}`,
              step.idempotencyKey,
            );
            const checkedAt = this.now().toISOString();
            step.status = "pending";
            delete step.crashRecoveryWarning;
            run.currentStepIndex = Math.min(run.currentStepIndex, stepIndex);
            run.status = "queued";
            run.updatedAt = checkedAt;
            delete run.crashRecoveryWarning;
            await this.persist();

            if (!leaseVerdict.allowed) {
              blockedByLease = true;
              resumableRunIds.delete(run.runId);
              items.push({
                entityType: "workflow_step",
                id: run.runId,
                stepIndex,
                previousStatus: prevStatus,
                intermediateStatus: "unknown_after_crash",
                finalStatus: "pending",
                probeVerdict: "not_applied",
                action: "blocked_by_lease",
                reason: leaseVerdict.reason,
              });
            } else {
              resumableRunIds.add(run.runId);
              items.push({
                entityType: "workflow_step",
                id: run.runId,
                stepIndex,
                previousStatus: prevStatus,
                intermediateStatus: "unknown_after_crash",
                finalStatus: "pending",
                probeVerdict: "not_applied",
                action: "scheduled_safe_retry",
                reason: probeRes.reason,
              });
            }
          } else {
            const escalatedAt = this.now().toISOString();
            const warning = buildCrashWarning({
              entityLabel: `workflow "${run.workflowId}" step ${step.stepId ?? `#${stepIndex}`}`,
              effectKind,
              target: step.externalEffectTarget,
              idempotencyKey: step.idempotencyKey,
              reason: probeRes.reason,
            });
            step.status = "waiting_approval";
            step.crashRecoveryWarning = warning;
            run.currentStepIndex = stepIndex;
            run.status = "waiting_approval";
            run.crashRecoveryWarning = warning;
            run.updatedAt = escalatedAt;
            waitingApprovalIds.add(run.runId);
            escalated = true;
            await this.persist();

            items.push({
              entityType: "workflow_step",
              id: run.runId,
              stepIndex,
              previousStatus: prevStatus,
              intermediateStatus: "unknown_after_crash",
              finalStatus: "waiting_approval",
              probeVerdict: "indeterminate",
              action: "escalated_waiting_approval",
              reason: probeRes.reason,
              warning,
            });
          }
          continue;
        }

        if (step.status === "running") {
          handledAnyStep = true;
          const leaseVerdict = await this.checkLeaseForReplay(
            leaseGuard,
            requireActiveLease,
            run.missionId,
            step.stepId ?? `step-${stepIndex}`,
            step.idempotencyKey,
          );
          const resumedAt = this.now().toISOString();
          step.status = "pending";
          run.currentStepIndex = Math.min(run.currentStepIndex, stepIndex);
          if (!escalated) {
            run.status = "queued";
            if (leaseVerdict.allowed && !blockedByLease) {
              resumableRunIds.add(run.runId);
            } else if (!leaseVerdict.allowed) {
              blockedByLease = true;
              resumableRunIds.delete(run.runId);
            }
          }
          run.updatedAt = resumedAt;
          await this.persist();

          items.push({
            entityType: "workflow_step",
            id: run.runId,
            stepIndex,
            previousStatus: "running",
            finalStatus: "pending",
            action: leaseVerdict.allowed ? "resumed_from_checkpoint" : "blocked_by_lease",
            reason: leaseVerdict.allowed
              ? `Pure/idempotent step ${step.stepId ?? `#${stepIndex}`} reset to resume cleanly from durable checkpoint.`
              : leaseVerdict.reason,
          });
        }
      }

      if (!handledAnyStep && (run.status === "running" || run.status === "queued")) {
        // Crashed cleanly between steps (e.g. after Step 1 verified_done, before Step 2 started).
        const prevRunStatus = run.status;
        if (run.currentStepIndex >= run.totalSteps) {
          run.status = "verified_done";
          run.completedAt = this.now().toISOString();
          run.updatedAt = run.completedAt;
          recoveredVerifiedIds.add(run.runId);
          await this.persist();
        } else {
          const leaseVerdict = await this.checkLeaseForReplay(
            leaseGuard,
            requireActiveLease,
            run.missionId,
            `step-${run.currentStepIndex}`,
            buildDeterministicIdempotencyKey([run.runId, run.workflowId, run.currentStepIndex]),
          );
          run.status = "queued";
          run.updatedAt = this.now().toISOString();
          if (leaseVerdict.allowed) {
            resumableRunIds.add(run.runId);
          }
          await this.persist();
          if (!leaseVerdict.allowed) {
            items.push({
              entityType: "workflow_step",
              id: run.runId,
              stepIndex: run.currentStepIndex,
              previousStatus: prevRunStatus,
              finalStatus: "queued",
              action: "blocked_by_lease",
              reason: leaseVerdict.reason,
            });
          } else if (prevRunStatus === "running") {
            items.push({
              entityType: "workflow_step",
              id: run.runId,
              stepIndex: run.currentStepIndex,
              previousStatus: "running",
              finalStatus: "queued",
              action: "resumed_from_checkpoint",
              reason: `Workflow "${run.workflowId}" resumed cleanly at step ${run.currentStepIndex}/${run.totalSteps}.`,
            });
          }
        }
      }
    }

    // Phase 2: Reconcile queued jobs.
    for (const job of Object.values(this.snapshot.jobs)) {
      if (jobFilter && !jobFilter.has(job.jobId)) continue;
      if (TERMINAL_JOB_STATUSES.has(job.status)) continue;

      if (job.queueState === "paused") {
        // User-paused jobs remain paused until resumed.
        continue;
      }

      if (job.status === "waiting_approval") {
        waitingApprovalIds.add(job.jobId);
        continue;
      }

      // If this job is backed by a reconciled workflow run, sync its status with that run.
      const linkedRun = job.workflowRunId ? this.snapshot.runs[job.workflowRunId] : undefined;
      if (linkedRun && job.status === "running") {
        const syncedAt = this.now().toISOString();
        if (linkedRun.status === "verified_done") {
          job.status = "verified_done";
          job.finishedAt = syncedAt;
          job.updatedAt = syncedAt;
          delete job.crashRecoveryWarning;
          recoveredVerifiedIds.add(job.jobId);
          await this.persist();
          items.push({
            entityType: "job",
            id: job.jobId,
            previousStatus: "running",
            finalStatus: "verified_done",
            action: "recovered_already_applied",
            reason: `Linked workflow run "${linkedRun.runId}" completed via crash-recovery probe.`,
          });
          continue;
        }
        if (linkedRun.status === "waiting_approval") {
          job.status = "waiting_approval";
          job.crashRecoveryWarning = linkedRun.crashRecoveryWarning;
          job.note = linkedRun.crashRecoveryWarning;
          job.updatedAt = syncedAt;
          waitingApprovalIds.add(job.jobId);
          await this.persist();
          items.push({
            entityType: "job",
            id: job.jobId,
            previousStatus: "running",
            intermediateStatus: "unknown_after_crash",
            finalStatus: "waiting_approval",
            probeVerdict: "indeterminate",
            action: "escalated_waiting_approval",
            reason: linkedRun.crashRecoveryWarning ?? "Linked workflow step requires crash-recovery approval.",
            warning: linkedRun.crashRecoveryWarning,
          });
          continue;
        }
      }

      if (job.status === "in_flight_external" || job.status === "unknown_after_crash") {
        const prevStatus = job.status;
        job.status = "unknown_after_crash";
        job.updatedAt = this.now().toISOString();
        await this.persist();

        const effectKind = job.externalEffectKind ?? job.kind;
        const probeCtx: ExternalProbeContext = {
          entityType: "job",
          jobId: job.jobId,
          ...(job.missionId ? { missionId: job.missionId } : {}),
          ...(job.taskId ? { taskId: job.taskId } : {}),
          ...(job.workflowId ? { workflowId: job.workflowId } : {}),
          ...(job.workflowRunId ? { runId: job.workflowRunId } : {}),
          idempotencyKey: job.idempotencyKey,
          effectKind,
          ...(job.externalEffectTarget !== undefined ? { target: job.externalEffectTarget } : {}),
          ...(job.probeSpec ? { probeSpec: job.probeSpec } : {}),
          ...(job.startedAt ? { startedAt: job.startedAt } : {}),
        };

        const probeRes = await this.runProbeSafely(
          probeCtx,
          options.probes,
          options.fallbackProbe,
        );

        if (probeRes.verdict === "already_applied") {
          const recoveredAt = this.now().toISOString();
          const outcome: VerifiedOutcome = {
            outcomeId: `out-${randomUUID().slice(0, 12)}`,
            kind: effectKind,
            status: "recovered_verified",
            summary:
              probeRes.outcomeSummary ??
              `Recovered already-applied external job "${job.jobId}" via probe without re-execution.`,
            ...(job.missionId ? { missionId: job.missionId } : {}),
            ...(job.taskId ? { taskId: job.taskId } : {}),
            jobId: job.jobId,
            ...(job.workflowId ? { workflowId: job.workflowId } : {}),
            idempotencyKey: job.idempotencyKey,
            externalEffectKind: effectKind,
            ...(job.externalEffectTarget !== undefined
              ? { externalEffectTarget: job.externalEffectTarget }
              : {}),
            ...(probeRes.receipt !== undefined
              ? { receipt: structuredClone(probeRes.receipt) }
              : {}),
            ...(probeRes.output !== undefined ? { output: probeRes.output } : {}),
            recoveredByProbe: true,
            verifiedAt: recoveredAt,
          };
          job.verifiedOutcomes.push(outcome);
          job.status = "verified_done";
          job.finishedAt = recoveredAt;
          job.updatedAt = recoveredAt;
          if (probeRes.output !== undefined) job.output = probeRes.output;
          delete job.crashRecoveryWarning;
          delete job.note;
          recoveredVerifiedIds.add(job.jobId);
          await this.persist();

          items.push({
            entityType: "job",
            id: job.jobId,
            previousStatus: prevStatus,
            intermediateStatus: "unknown_after_crash",
            finalStatus: "verified_done",
            probeVerdict: "already_applied",
            action: "recovered_already_applied",
            reason: probeRes.reason,
            ...(probeRes.receipt !== undefined ? { receipt: structuredClone(probeRes.receipt) } : {}),
          });
        } else if (probeRes.verdict === "not_applied") {
          const leaseVerdict = await this.checkLeaseForReplay(
            leaseGuard,
            requireActiveLease,
            job.missionId,
            `job:${job.jobId}`,
            job.idempotencyKey,
          );
          job.status = "queued";
          job.updatedAt = this.now().toISOString();
          delete job.crashRecoveryWarning;
          delete job.note;
          if (leaseVerdict.allowed) {
            resumableJobIds.add(job.jobId);
          }
          await this.persist();

          items.push({
            entityType: "job",
            id: job.jobId,
            previousStatus: prevStatus,
            intermediateStatus: "unknown_after_crash",
            finalStatus: "queued",
            probeVerdict: "not_applied",
            action: leaseVerdict.allowed ? "scheduled_safe_retry" : "blocked_by_lease",
            reason: leaseVerdict.allowed ? probeRes.reason : leaseVerdict.reason,
          });
        } else {
          const warning = buildCrashWarning({
            entityLabel: `job "${job.jobId}" (${job.title ?? job.kind})`,
            effectKind,
            target: job.externalEffectTarget,
            idempotencyKey: job.idempotencyKey,
            reason: probeRes.reason,
          });
          job.status = "waiting_approval";
          job.crashRecoveryWarning = warning;
          job.note = warning;
          job.updatedAt = this.now().toISOString();
          waitingApprovalIds.add(job.jobId);
          await this.persist();

          items.push({
            entityType: "job",
            id: job.jobId,
            previousStatus: prevStatus,
            intermediateStatus: "unknown_after_crash",
            finalStatus: "waiting_approval",
            probeVerdict: "indeterminate",
            action: "escalated_waiting_approval",
            reason: probeRes.reason,
            warning,
          });
        }
        continue;
      }

      if (job.status === "running") {
        if (job.idempotent === false) {
          // Non-idempotent running job without a completed checkpoint: never blindly retry.
          const warning = buildCrashWarning({
            entityLabel: `non-idempotent job "${job.jobId}" (${job.title ?? job.kind})`,
            effectKind: job.kind,
            idempotencyKey: job.idempotencyKey,
            reason: "Job was running when the process stopped and is marked non-idempotent.",
          });
          job.status = "waiting_approval";
          job.crashRecoveryWarning = warning;
          job.note = warning;
          job.updatedAt = this.now().toISOString();
          waitingApprovalIds.add(job.jobId);
          await this.persist();

          items.push({
            entityType: "job",
            id: job.jobId,
            previousStatus: "running",
            intermediateStatus: "unknown_after_crash",
            finalStatus: "waiting_approval",
            probeVerdict: "indeterminate",
            action: "escalated_waiting_approval",
            reason: "Non-idempotent job interrupted while running; waiting for explicit user approval.",
            warning,
          });
          continue;
        }
        const leaseVerdict = await this.checkLeaseForReplay(
          leaseGuard,
          requireActiveLease,
          job.missionId,
          `job:${job.jobId}`,
          job.idempotencyKey,
        );
        job.status = "queued";
        job.updatedAt = this.now().toISOString();
        if (leaseVerdict.allowed) {
          resumableJobIds.add(job.jobId);
        }
        await this.persist();

        items.push({
          entityType: "job",
          id: job.jobId,
          previousStatus: "running",
          finalStatus: "queued",
          action: leaseVerdict.allowed ? "resumed_from_checkpoint" : "blocked_by_lease",
          reason: leaseVerdict.allowed
            ? `Resumed idempotent job "${job.jobId}" cleanly from durable queue checkpoint.`
            : leaseVerdict.reason,
        });
        continue;
      }

      if (job.status === "queued") {
        const leaseVerdict = await this.checkLeaseForReplay(
          leaseGuard,
          requireActiveLease,
          job.missionId,
          `job:${job.jobId}`,
          job.idempotencyKey,
        );
        if (leaseVerdict.allowed) {
          resumableJobIds.add(job.jobId);
        } else {
          items.push({
            entityType: "job",
            id: job.jobId,
            previousStatus: "queued",
            finalStatus: "queued",
            action: "blocked_by_lease",
            reason: leaseVerdict.reason,
          });
        }
      }
    }

    return {
      reconciledAt: nowIso,
      items,
      resumableRunIds: [...resumableRunIds],
      resumableJobIds: [...resumableJobIds],
      waitingApprovalIds: [...waitingApprovalIds],
      recoveredVerifiedIds: [...recoveredVerifiedIds],
    };
  }

  // ---------- Clean Summary Helpers for Mission Inbox & Character State ----------

  listVerifiedOutcomes(missionId?: string): VerifiedOutcome[] {
    const seenIds = new Set<string>();
    const results: VerifiedOutcome[] = [];

    const pushIfMatches = (outcome: VerifiedOutcome | undefined): void => {
      if (!outcome) return;
      if (missionId !== undefined && outcome.missionId !== missionId) return;
      if (seenIds.has(outcome.outcomeId)) return;
      seenIds.add(outcome.outcomeId);
      results.push(structuredClone(outcome));
    };

    for (const job of Object.values(this.snapshot.jobs)) {
      for (const outcome of job.verifiedOutcomes) {
        pushIfMatches(outcome);
      }
    }
    for (const run of Object.values(this.snapshot.runs)) {
      for (const step of Object.values(run.stepStates)) {
        pushIfMatches(step.verifiedOutcome);
      }
    }

    return results.sort((a, b) => a.verifiedAt.localeCompare(b.verifiedAt));
  }

  getResumableCheckpoints(): ResumableCheckpointSummary[] {
    const summaries: ResumableCheckpointSummary[] = [];

    for (const run of Object.values(this.snapshot.runs)) {
      if (TERMINAL_RUN_STATUSES.has(run.status)) continue;
      summaries.push({
        entityType: "workflow_run",
        id: run.runId,
        workflowId: run.workflowId,
        ...(run.missionId ? { missionId: run.missionId } : {}),
        ...(run.taskId ? { taskId: run.taskId } : {}),
        ...(run.jobId ? { jobId: run.jobId } : {}),
        status: run.status,
        currentStepIndex: run.currentStepIndex,
        totalSteps: run.totalSteps,
        waitingApproval: run.status === "waiting_approval",
        ...(run.crashRecoveryWarning ? { crashRecoveryWarning: run.crashRecoveryWarning } : {}),
        updatedAt: run.updatedAt,
      });
    }

    for (const job of Object.values(this.snapshot.jobs)) {
      if (TERMINAL_JOB_STATUSES.has(job.status)) continue;
      summaries.push({
        entityType: "job",
        id: job.jobId,
        ...(job.workflowId ? { workflowId: job.workflowId } : {}),
        ...(job.missionId ? { missionId: job.missionId } : {}),
        ...(job.taskId ? { taskId: job.taskId } : {}),
        jobId: job.jobId,
        status: job.status,
        waitingApproval: job.status === "waiting_approval",
        ...(job.crashRecoveryWarning ? { crashRecoveryWarning: job.crashRecoveryWarning } : {}),
        updatedAt: job.updatedAt,
      });
    }

    return summaries.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }
}

// ---------- Default Runtime Store & Top-Level Summary Helpers ----------

let defaultDurableExecutionStore: DurableExecutionStore | null = null;

export function setDefaultDurableExecutionStore(store: DurableExecutionStore | null): void {
  defaultDurableExecutionStore = store;
}

export function getDefaultDurableExecutionStore(): DurableExecutionStore | null {
  return defaultDurableExecutionStore;
}

/**
 * Lists verified outcomes from the given store (or the active runtime default store), optionally
 * filtered by `missionId`. Consumed by Mission Inbox and Character State honesty guards.
 */
export function listVerifiedOutcomes(
  missionId?: string,
  store?: DurableExecutionStore | null,
): VerifiedOutcome[] {
  const active = store ?? defaultDurableExecutionStore;
  if (!active) return [];
  return active.listVerifiedOutcomes(missionId);
}

/**
 * Lists unfinished / resumable workflow and job checkpoints (including those escalated to
 * `waiting_approval` after an indeterminate crash) from the given store or active default store.
 */
export function getResumableCheckpoints(
  store?: DurableExecutionStore | null,
): ResumableCheckpointSummary[] {
  const active = store ?? defaultDurableExecutionStore;
  if (!active) return [];
  return active.getResumableCheckpoints();
}

/** Canonical alias for `DurableExecutionStore`. */
export { DurableExecutionStore as DurableCheckpointStore };

/**
 * Convenience top-level reconciler delegating to `store.reconcileAfterRestart(...)`.
 */
export async function reconcileAfterRestart(
  store: DurableExecutionStore,
  options?: ReconcileAfterRestartOptions,
): Promise<ReconciliationReport> {
  return store.reconcileAfterRestart(options);
}

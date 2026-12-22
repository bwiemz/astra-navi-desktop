import { createHash } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { lstat } from "node:fs/promises";
import { openNoFollow } from "../noFollowOpen.ts";
import {
  hidePrivateKeyBlocks,
  PRIVATE_KEY_TRUNCATED_RE,
  withoutSecrets,
} from "../secrets.ts";
import type {
  DurableExecutionSnapshot,
  DurableJobRecord,
  DurableJobStatus,
  DurableWorkflowRunCheckpoint,
  DurableWorkflowRunStatus,
  DurableWorkflowStepState,
  VerifiedOutcome,
} from "./types.ts";

export const DURABLE_EXECUTION_SCHEMA_VERSION_NUM = 1;

export const TERMINAL_JOB_STATUSES: ReadonlySet<DurableJobStatus> = new Set([
  "verified_done",
  "failed",
  "cancelled",
]);

export const TERMINAL_RUN_STATUSES: ReadonlySet<DurableWorkflowRunStatus> = new Set([
  "verified_done",
  "failed",
  "cancelled",
]);

export function isMissingError(error: unknown): boolean {
  return (error as NodeJS.ErrnoException)?.code === "ENOENT";
}

export function sha256Buffer(bytes: Buffer): string {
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

export function computeCanonicalInputsHashImpl(inputs: unknown): string {
  const canonical = JSON.stringify(canonicalizeForInputsHash(inputs));
  return createHash("sha256").update(canonical, "utf8").digest("hex");
}

export function buildDeterministicIdempotencyKeyImpl(
  parts: readonly (string | number | undefined)[],
): string {
  const joined = parts.filter((p) => p !== undefined).join(":");
  const hash = createHash("sha256").update(joined).digest("hex").slice(0, 24);
  return `idem_${hash}`;
}

export async function readRegularFileBytes(targetPath: string): Promise<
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

export function createEmptySnapshot(nowIso: string): DurableExecutionSnapshot {
  return {
    schemaVersion: DURABLE_EXECUTION_SCHEMA_VERSION_NUM,
    updatedAt: nowIso,
    jobs: {},
    runs: {},
  };
}

export function normalizeSnapshot(raw: unknown, nowIso: string): DurableExecutionSnapshot {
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
    schemaVersion: DURABLE_EXECUTION_SCHEMA_VERSION_NUM,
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

export function sanitizeSnapshotInPlace(snapshot: DurableExecutionSnapshot): void {
  for (const job of Object.values(snapshot.jobs)) {
    sanitizeJobRecordInPlace(job);
  }
  for (const run of Object.values(snapshot.runs)) {
    sanitizeWorkflowRunInPlace(run);
  }
}

export function buildCrashWarning(ctx: {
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

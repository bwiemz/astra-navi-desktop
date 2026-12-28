import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import {
  buildArtifactProbe,
  BUILTIN_EXTERNAL_PROBES,
  fileStateProbe,
  gitStatusProbe,
  receiptStoreProbe,
} from "./durableCheckpoints/probes.ts";
import {
  checkStepBindingMatch,
  findStepState,
  reconcileAfterRestartImpl,
} from "./durableCheckpoints/reconciler.ts";
import {
  buildDeterministicIdempotencyKeyImpl,
  computeCanonicalInputsHashImpl,
  createEmptySnapshot,
  normalizeSnapshot,
  readRegularFileBytes,
  sanitizeSnapshotInPlace,
  scrubDurableText,
  scrubDurableValue,
  TERMINAL_JOB_STATUSES,
  TERMINAL_RUN_STATUSES,
} from "./durableCheckpoints/sanitization.ts";
import type {
  CrashRecoveryDecision,
  DurableExecutionSnapshot,
  DurableExecutionStoreOptions,
  DurableJobRecord,
  DurableJobStatus,
  DurableLeaseExecutionGuard,
  DurableReconcilerContext,
  DurableStepStatus,
  DurableWorkflowRunCheckpoint,
  DurableWorkflowRunStatus,
  DurableWorkflowStepState,
  ExpectedRunBindingSpec,
  ExternalProbeContext,
  ExternalProbeResult,
  ExternalProbeSpec,
  ExternalProbeVerdict,
  ExternalStateProbe,
  MarkExternalInFlightInput,
  MarkExternalVerifiedInput,
  ReceiptBinding,
  ReceiptValidationReason,
  ReconcileAfterRestartOptions,
  ReconciledItem,
  ReconciliationReport,
  ResumableCheckpointSummary,
  VerifiedOutcome,
  VerifiedOutcomeStatus,
  VerifiedReceiptCheckOptions,
  VerifiedReceiptResult,
} from "./durableCheckpoints/types.ts";
import { writeFileDurably } from "./durableFile.ts";
import type { VisualCaptureTarget } from "./riskRules.ts";
import { SealedDocument } from "./sealedFile.ts";
import {
  bringsBack,
  ERASED_FROM_RESULT,
  goes,
  listOfWords,
  readIfBusyBefore,
  textsIn,
  type Erased,
  type KeptWords,
  type WordsKept,
} from "./wordsKept.ts";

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

export {
  buildArtifactProbe,
  BUILTIN_EXTERNAL_PROBES,
  fileStateProbe,
  gitStatusProbe,
  receiptStoreProbe,
  scrubDurableText,
  scrubDurableValue,
};

export type {
  CrashRecoveryDecision,
  DurableExecutionSnapshot,
  DurableExecutionStoreOptions,
  DurableJobRecord,
  DurableJobStatus,
  DurableLeaseExecutionGuard,
  DurableStepStatus,
  DurableWorkflowRunCheckpoint,
  DurableWorkflowRunStatus,
  DurableWorkflowStepState,
  ExpectedRunBindingSpec,
  ExternalProbeContext,
  ExternalProbeResult,
  ExternalProbeSpec,
  ExternalProbeVerdict,
  ExternalStateProbe,
  MarkExternalInFlightInput,
  MarkExternalVerifiedInput,
  ReceiptBinding,
  ReceiptValidationReason,
  ReconcileAfterRestartOptions,
  ReconciledItem,
  ReconciliationReport,
  ResumableCheckpointSummary,
  VerifiedOutcome,
  VerifiedOutcomeStatus,
  VerifiedReceiptCheckOptions,
  VerifiedReceiptResult,
};

/**
 * Computes a deterministic SHA-256 digest over recursively key-sorted JSON inputs so persisted
 * recovery receipts can be strictly bound to exact workflow inputs.
 */
export function computeCanonicalInputsHash(inputs: unknown): string {
  return computeCanonicalInputsHashImpl(inputs);
}

export function buildDeterministicIdempotencyKey(
  parts: readonly (string | number | undefined)[],
): string {
  return buildDeterministicIdempotencyKeyImpl(parts);
}

/** What was given to a run's steps, and what they came back with. */
function wordsOfRun(run: DurableWorkflowRunCheckpoint): KeptWords {
  return [
    run.workflowId,
    run.error,
    ...Object.values(run.stepStates).flatMap((step) => [
      step.externalEffectTarget,
      step.output,
      step.error,
      ...textsIn(step.receipt),
    ]),
  ];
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
  private readonly reconcilerContext: DurableReconcilerContext;
  /** What was erased while a run was going, by the run: its steps save nothing of it after that. */
  private readonly erasedInRuns = new Map<string, Erased[]>();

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

    this.reconcilerContext = {
      getSnapshot: () => this.snapshot,
      now: () => this.now(),
      probes: this.probes,
      load: (opts) => this.load(opts),
      persist: () => this.persist(),
      resolveLeaseGuard: (override) => this.resolveLeaseGuard(override),
      resolveRequireActiveLease: (override) => this.resolveRequireActiveLease(override),
    };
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
    this.leaveOutErased();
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

  // ---------- What an erase takes ----------

  /** Where it is sealed; null while it is kept plain or in memory only. */
  get document(): SealedDocument | null {
    return this.sealedDoc;
  }

  /** Reads it again if it was busy when she started. Throws while it still is. */
  readIfBusyBefore(): Promise<void> {
    return readIfBusyBefore(this.sealedDoc, () => this.load({ force: true }));
  }

  /** Takes these jobs out of memory; `persist` then takes them off the disk. */
  forgetJobs(jobIds: Iterable<string>): void {
    for (const id of jobIds) Reflect.deleteProperty(this.snapshot.jobs, id);
  }

  /** Stops a run under way: set by whoever runs them. */
  stopRun: (run: DurableWorkflowRunCheckpoint) => void = () => undefined;

  private readonly listOfRuns = listOfWords<DurableWorkflowRunCheckpoint>({
    ready: async () => {
      await this.load();
      await this.readIfBusyBefore();
    },
    all: () => Object.values(this.snapshot.runs),
    words: wordsOfRun,
    at: (run) => run.createdAt,
    remove: (gone) => {
      for (const { runId } of gone) {
        Reflect.deleteProperty(this.snapshot.runs, runId);
        this.erasedInRuns.delete(runId);
      }
    },
    save: () => this.persist(),
  });

  /** The workflow runs, and what their steps came back with. */
  readonly runWords: WordsKept = {
    find: (erased) => this.listOfRuns.find(erased),
    stop: (erased) => this.stopRunsOf(erased),
    drop: (erased) => {
      this.stopRunsOf(erased);
      return this.listOfRuns.drop(erased);
    },
  };

  private stopRunsOf(erased: Erased): void {
    for (const run of Object.values(this.snapshot.runs)) {
      if (TERMINAL_RUN_STATUSES.has(run.status)) continue;
      if (goes(erased, wordsOfRun(run), run.createdAt)) this.stopRun(run);
      else if (erased.since === undefined) {
        this.erasedInRuns.set(run.runId, [...(this.erasedInRuns.get(run.runId) ?? []), erased]);
      }
    }
  }

  /** Before each save: what a run brought back of something erased since it began is left out. */
  private leaveOutErased(): void {
    for (const [runId, erased] of this.erasedInRuns) {
      const run = this.snapshot.runs[runId];
      for (const step of Object.values(run?.stepStates ?? {})) {
        if (bringsBack(erased, step.receipt)) delete step.receipt;
        if (bringsBack(erased, step.output)) delete step.output;
        if (bringsBack(erased, step.error)) step.error = ERASED_FROM_RESULT;
        if (bringsBack(erased, step.verifiedOutcome)) delete step.verifiedOutcome;
      }
      if (run && bringsBack(erased, run.error)) run.error = ERASED_FROM_RESULT;
      if (!run || TERMINAL_RUN_STATUSES.has(run.status)) this.erasedInRuns.delete(runId);
    }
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
    const step = findStepState(run, stepIndexOrId);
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

    const check = checkStepBindingMatch(step, expectedRevision, expectedInputsHash, true);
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
    return reconcileAfterRestartImpl(this.reconcilerContext, options);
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

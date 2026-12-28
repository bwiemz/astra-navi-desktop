import { randomUUID } from "node:crypto";
import {
  buildDeterministicIdempotencyKey,
  DurableExecutionStore,
  getResumableCheckpoints,
  listVerifiedOutcomes,
  type CrashRecoveryDecision,
  type DurableJobRecord,
  type DurableJobStatus,
  type ExternalProbeSpec,
  type ExternalStateProbe,
  type MarkExternalVerifiedInput,
  type ReconcileAfterRestartOptions,
  type ReconciliationReport,
  type ResumableCheckpointSummary,
  type VerifiedOutcome,
} from "./durableCheckpoints.ts";
import type { EncryptedStore } from "./encryptedStore.ts";
import type { IsolatedWorkspaceManager, WorkspaceControl } from "./isolatedWorkspace.ts";
import type { SealedDocument } from "./sealedFile.ts";
import { hasUnseen } from "./unseen.ts";
import {
  bringsBack,
  ERASED_FROM_RESULT,
  goes,
  listOfWords,
  textsIn,
  type Erased,
  type KeptWords,
  type WordsKept,
} from "./wordsKept.ts";
import type { WorkflowRunCheckpoint } from "./workflowRunner.ts";

export { getResumableCheckpoints, listVerifiedOutcomes };

export type AgentJobState =
  | "queued"
  | "running"
  | "waiting_approval"
  | "paused"
  | "takeover"
  | "done"
  | "failed"
  | "cancelled";

export const TERMINAL_AGENT_STATES: ReadonlySet<AgentJobState> = new Set([
  "done",
  "failed",
  "cancelled",
]);

export type AgentJobExecutionPlane = "ui_interactive" | "background_job" | "passive_monitor";

export interface AgentJobCommittedEffect {
  effectId: string;
  jobId: string;
  kind: string;
  target: string;
  summary: string;
  committedAtMs: number;
  reversible?: boolean;
  receiptHash?: string;
}

export interface AgentJob {
  id: string;
  title: string;
  task: string;
  priority: number;
  status: AgentJobState;
  state: AgentJobState;
  executionPlane?: AgentJobExecutionPlane;
  missionId?: string;
  taskId?: string;
  kind?: string;
  payload?: Record<string, unknown>;
  attempt?: number;
  idempotencyKey?: string;
  workspaceId?: string;
  workflowId?: string;
  workflowRunId?: string;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  output?: unknown;
  error?: string;
  approvalId?: string;
  /** Why the job is waiting for a yes, when it is not a plain approval: shown with the job. */
  note?: string;
  /** Explicit crash-recovery warning when an in-flight external action had unknown status after restart. */
  crashRecoveryWarning?: string;
  /** Durable verified outcomes attached to this job. */
  verifiedOutcomes?: VerifiedOutcome[];
  /**
   * Set once a run of this job read text from outside (a web page, a message, a file she
   * did not write). Its title, task, output and error may then carry that text, so the
   * job is kept from listeners. Never cleared.
   */
  readOutsideText?: boolean;
}

/**
 * What a job's `run` is given. `signal` aborts when the job is paused, cancelled, taken over,
 * completed or failed from outside, or runs past its time limit: a run must stop at the next
 * safe point once it fires, and a run that stops before its work is done must throw. Returning
 * means the work is done: if a pause or a takeover came in the meantime, the queue still keeps
 * what the run returned and marks the job done, so resuming it does not do the work twice. The
 * queue keeps the job's slot until `run` has really returned, so a run that ignores the signal
 * still counts against the concurrency limit.
 */
export interface AgentJobRunContext {
  job: AgentJob;
  signal: AbortSignal;
  /** Marks the job as having read outside text (see `AgentJob.readOutsideText`). */
  noteOutsideText: () => void;
  /**
   * Phase 1 external action fence: writes `in_flight_external` durably BEFORE executing an
   * external/mutating side effect so a crash never causes blind duplicate retries.
   */
  markExternalInFlight: (spec: {
    idempotencyKey?: string;
    effectKind: string;
    target?: string;
    probeSpec?: ExternalProbeSpec;
  }) => Promise<void>;
  /**
   * Phase 2 external action fence: writes `verified_done` + receipt + `VerifiedOutcome` durably
   * AFTER confirming external completion.
   */
  markExternalVerified: (input?: MarkExternalVerifiedInput) => Promise<void>;
  /** Records a durable `VerifiedOutcome` on this job. */
  recordVerifiedOutcome: (
    input: Omit<VerifiedOutcome, "outcomeId" | "verifiedAt"> & {
      outcomeId?: string;
      verifiedAt?: string;
    },
  ) => Promise<VerifiedOutcome>;
}

export interface AgentJobSpec {
  id?: string;
  title: string;
  task?: string;
  missionId?: string;
  taskId?: string;
  kind?: string;
  payload?: Record<string, unknown>;
  idempotencyKey?: string;
  priority?: number;
  workspaceId?: string;
  workflowId?: string;
  workflowRunId?: string;
  requiresApproval?: boolean;
  approvalId?: string;
  /** Optional execution plane separating UI-interactive clicks from background jobs and passive monitors. */
  executionPlane?: AgentJobExecutionPlane;
  /** Optional external side effect descriptor fenced automatically around `run`. */
  externalEffect?: {
    effectKind: string;
    target?: string;
    probeSpec?: ExternalProbeSpec;
  };
  /** Longest one run may take before it is stopped and the job failed. Defaults to the queue's. */
  timeoutMs?: number;
  /**
   * Whether running the job again from the start is harmless. Defaults to true. Set it false
   * for a job whose run acts on the world as it goes and cannot carry on from where it was
   * stopped, such as a chat task: its turn may already have done part of its work. When a
   * pause or a takeover stops such a run partway, resuming the job (or handing the workspace
   * back) does not start it again; it waits for approval first, with a `note` saying why.
   */
  idempotent?: boolean;
  run?: (ctx: AgentJobRunContext) => Promise<unknown>;
}

export interface AgentQueueEvent {
  type: "enqueued" | "started" | "paused" | "resumed" | "takeover" | "waiting_approval" | "done" | "failed" | "cancelled";
  job: AgentJob;
  at: string;
}

export interface AgentQueueManagerOptions {
  maxConcurrency?: number;
  maxQueueSize?: number;
  /** Default time limit for one run of a job (ms). Jobs without a `run` are not timed. */
  jobTimeoutMs?: number;
  workspaceManager?: IsolatedWorkspaceManager;
  now?: () => Date;
  onEvent?: (event: AgentQueueEvent) => void;
  /** Optional path to persist queue state durably via `writeFileDurably`. */
  statePath?: string;
  /** Optional shared `DurableExecutionStore` (e.g., shared with `WorkflowRunner`). */
  durableStore?: DurableExecutionStore;
  /** Optional `EncryptedStore` to seal persisted queue state when `statePath` is inside `dataDir`. */
  encryptedStore?: EncryptedStore | null;
  /** Optional external state probes for crash-recovery reconciliation. */
  externalProbes?: Readonly<Record<string, ExternalStateProbe>>;
  /** Optional factory to re-bind executable runners for unfinished jobs recovered after restart. */
  recoverRunner?: (
    record: DurableJobRecord,
  ) => ((ctx: AgentJobRunContext) => Promise<unknown>) | undefined;
}

export interface AgentQueueRecoverOptions extends ReconcileAfterRestartOptions {
  recoverRunner?: (
    record: DurableJobRecord,
  ) => ((ctx: AgentJobRunContext) => Promise<unknown>) | undefined;
}

/** A queued workflow or task that has not finished in half an hour is treated as stuck. */
export const DEFAULT_AGENT_JOB_TIMEOUT_MS = 30 * 60_000;
const MAX_AGENT_JOB_TIMEOUT_MS = 24 * 60 * 60_000;

function clampTimeout(raw: number | undefined, fallback: number): number {
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw <= 0) return fallback;
  return Math.min(MAX_AGENT_JOB_TIMEOUT_MS, Math.max(1, Math.floor(raw)));
}

interface InternalJobEntry {
  job: AgentJob;
  seq: number;
  requiresApproval: boolean;
  timeoutMs: number;
  idempotent: boolean;
  externalEffect?: {
    effectKind: string;
    target?: string;
    probeSpec?: ExternalProbeSpec;
  };
  externalInFlight: boolean;
  externalVerified: boolean;
  run?: (ctx: AgentJobRunContext) => Promise<unknown>;
  controller?: AbortController;
  /** True from the moment `run` is called until it has settled, whatever the job's state says. */
  inFlight: boolean;
  /** A run of this job was stopped before it returned, and nobody has said to run it again. */
  stoppedPartway: boolean;
  timer?: ReturnType<typeof setTimeout>;
  /** What was erased while its run was going: nothing of it is taken from what the run says. */
  erased?: Erased[];
  /** The job is gone from the queue, and nothing of it is written down any more. */
  forgotten?: true;
}

/** Fields of a payload the app fills in itself. */
const OWN_PAYLOAD_FIELDS: ReadonlySet<string> = new Set(["taskBy", "principal", "approvedStepIds"]);

/** What a job was given and came back with. What the queue itself says of it is left out. */
function wordsOfJob({ job, externalEffect }: InternalJobEntry): KeptWords {
  return [
    job.title,
    job.task,
    job.workflowId,
    job.error === ERASED_FROM_RESULT ? null : job.error,
    externalEffect?.target,
    ...Object.entries(job.payload ?? {}).flatMap(([key, value]) =>
      OWN_PAYLOAD_FIELDS.has(key) ? [] : textsIn(value),
    ),
    ...textsIn(job.output),
    ...(job.verifiedOutcomes ?? []).flatMap((outcome) => [
      outcome.output,
      outcome.externalEffectTarget,
      ...textsIn(outcome.receipt),
    ]),
  ];
}

/** A task she does as a turn of hers: his words and her answer. The rest runs without her. */
const isTalk = ({ job }: InternalJobEntry): boolean =>
  job.workflowId === undefined && (job.kind ?? "task") === "task";

const JOB_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,119}$/;

function mapAgentStateToDurableStatus(
  entry: InternalJobEntry,
): { status: DurableJobStatus; queueState?: "paused" | "takeover" } {
  switch (entry.job.state) {
    case "done":
      return { status: "verified_done" };
    case "paused":
      return { status: "waiting_approval", queueState: "paused" };
    case "takeover":
      return { status: "waiting_approval", queueState: "takeover" };
    case "waiting_approval":
      return { status: "waiting_approval" };
    case "queued":
      return { status: "queued" };
    case "running":
      return { status: entry.externalInFlight ? "in_flight_external" : "running" };
    case "failed":
      return { status: "failed" };
    case "cancelled":
      return { status: "cancelled" };
  }
}

function mapDurableRecordToAgentState(record: DurableJobRecord): AgentJobState {
  if (record.queueState === "paused") return "paused";
  if (record.queueState === "takeover") return "takeover";
  switch (record.status) {
    case "verified_done":
      return "done";
    case "queued":
      return "queued";
    case "running":
    case "in_flight_external":
      return "running";
    case "unknown_after_crash":
    case "waiting_approval":
      return "waiting_approval";
    case "failed":
      return "failed";
    case "cancelled":
      return "cancelled";
  }
}

export class AgentQueueManager {
  readonly maxConcurrency: number;
  readonly maxQueueSize: number;
  readonly jobTimeoutMs: number;
  private readonly now: () => Date;
  private readonly listeners = new Set<(event: AgentQueueEvent) => void>();
  private readonly jobs = new Map<string, InternalJobEntry>();
  /** Jobs that are gone, whose run has not returned yet: each still holds its slot. */
  private readonly leaving = new Set<InternalJobEntry>();
  /** What was taken out of the queue is still on the disk. */
  private forgetUnsaved = false;
  private readonly workspaceManager?: IsolatedWorkspaceManager;
  private readonly workspaceControls = new Map<string, WorkspaceControl>();
  private readonly committedEffects = new Map<string, AgentJobCommittedEffect[]>();
  private uiTakeoverSuspended = false;
  private readonly durableStore: DurableExecutionStore | null;
  private readonly recoverRunner?: (
    record: DurableJobRecord,
  ) => ((ctx: AgentJobRunContext) => Promise<unknown>) | undefined;
  private nextSeq = 1;
  private unsubscribeWorkspace?: () => void;
  private recovered = false;
  private recoverPromise: Promise<ReconciliationReport> | null = null;
  private disposed = false;

  constructor(options: AgentQueueManagerOptions = {}) {
    this.maxConcurrency = Math.max(1, Math.min(32, Math.floor(options.maxConcurrency ?? 3)));
    this.maxQueueSize = Math.max(1, Math.min(500, Math.floor(options.maxQueueSize ?? 50)));
    this.jobTimeoutMs = clampTimeout(options.jobTimeoutMs, DEFAULT_AGENT_JOB_TIMEOUT_MS);
    this.now = options.now ?? (() => new Date());
    this.workspaceManager = options.workspaceManager;
    this.recoverRunner = options.recoverRunner;
    if (options.durableStore) {
      this.durableStore = options.durableStore;
      if (options.externalProbes) {
        for (const [kind, probe] of Object.entries(options.externalProbes)) {
          this.durableStore.registerProbe(kind, probe);
        }
      }
    } else if (options.statePath) {
      this.durableStore = new DurableExecutionStore({
        statePath: options.statePath,
        encryptedStore: options.encryptedStore ?? null,
        now: this.now,
        probes: options.externalProbes,
      });
    } else {
      this.durableStore = null;
      this.recovered = true;
    }
    if (options.onEvent) this.listeners.add(options.onEvent);
    if (options.workspaceManager) {
      this.unsubscribeWorkspace = options.workspaceManager.onControlChange((ev) => {
        void this.onWorkspaceControlChange(ev.workspaceId, ev.control);
      });
    }
  }

  getDurableStore(): DurableExecutionStore | null {
    return this.durableStore;
  }

  registerExternalProbe(kind: string, probe: ExternalStateProbe): void {
    this.durableStore?.registerProbe(kind, probe);
  }

  listVerifiedOutcomes(missionId?: string): VerifiedOutcome[] {
    if (this.durableStore) {
      return this.durableStore.listVerifiedOutcomes(missionId);
    }
    const outcomes: VerifiedOutcome[] = [];
    for (const entry of this.jobs.values()) {
      for (const o of entry.job.verifiedOutcomes ?? []) {
        if (missionId === undefined || o.missionId === missionId) {
          outcomes.push(structuredClone(o));
        }
      }
    }
    return outcomes.sort((a, b) => a.verifiedAt.localeCompare(b.verifiedAt));
  }

  getResumableCheckpoints(): ResumableCheckpointSummary[] {
    if (this.durableStore) {
      return this.durableStore.getResumableCheckpoints();
    }
    const summaries: ResumableCheckpointSummary[] = [];
    for (const entry of this.jobs.values()) {
      if (TERMINAL_AGENT_STATES.has(entry.job.state)) continue;
      const mapped = mapAgentStateToDurableStatus(entry);
      summaries.push({
        entityType: "job",
        id: entry.job.id,
        ...(entry.job.workflowId ? { workflowId: entry.job.workflowId } : {}),
        ...(entry.job.missionId ? { missionId: entry.job.missionId } : {}),
        ...(entry.job.taskId ? { taskId: entry.job.taskId } : {}),
        jobId: entry.job.id,
        status: mapped.status,
        waitingApproval: mapped.status === "waiting_approval",
        ...(entry.job.crashRecoveryWarning
          ? { crashRecoveryWarning: entry.job.crashRecoveryWarning }
          : {}),
        updatedAt: entry.job.startedAt ?? entry.job.createdAt,
      });
    }
    return summaries;
  }

  async flush(): Promise<void> {
    await this.durableStore?.flush();
  }

  private toDurableRecord(entry: InternalJobEntry): DurableJobRecord {
    const existing = this.durableStore?.getJob(entry.job.id);
    const { status, queueState } = mapAgentStateToDurableStatus(entry);
    const nowIso = this.now().toISOString();
    return {
      jobId: entry.job.id,
      ...(entry.job.missionId ? { missionId: entry.job.missionId } : {}),
      ...(entry.job.taskId ? { taskId: entry.job.taskId } : {}),
      kind: entry.job.kind ?? (entry.job.workflowId ? "workflow" : "task"),
      payload: structuredClone(
        entry.job.payload ?? {
          title: entry.job.title,
          task: entry.job.task,
          ...(entry.job.workflowId ? { workflowId: entry.job.workflowId } : {}),
        },
      ),
      status,
      attempt: entry.job.attempt ?? existing?.attempt ?? 0,
      idempotencyKey:
        entry.job.idempotencyKey ??
        existing?.idempotencyKey ??
        buildDeterministicIdempotencyKey(["job", entry.job.id]),
      createdAt: entry.job.createdAt,
      updatedAt: nowIso,
      verifiedOutcomes: structuredClone(
        entry.job.verifiedOutcomes ?? existing?.verifiedOutcomes ?? [],
      ),
      ...(entry.job.error !== undefined ? { error: entry.job.error } : {}),
      title: entry.job.title,
      priority: entry.job.priority,
      ...(entry.job.workspaceId ? { workspaceId: entry.job.workspaceId } : {}),
      ...(entry.job.workflowId ? { workflowId: entry.job.workflowId } : {}),
      ...(entry.job.workflowRunId ? { workflowRunId: entry.job.workflowRunId } : {}),
      ...(entry.job.approvalId ? { approvalId: entry.job.approvalId } : {}),
      ...(entry.job.note !== undefined ? { note: entry.job.note } : {}),
      ...(queueState ? { queueState } : {}),
      idempotent: entry.idempotent,
      ...(entry.job.readOutsideText ? { readOutsideText: true } : {}),
      startedAt: entry.job.startedAt,
      finishedAt: entry.job.finishedAt,
      ...(entry.job.output !== undefined ? { output: structuredClone(entry.job.output) } : {}),
      ...(entry.externalEffect?.effectKind ?? existing?.externalEffectKind
        ? { externalEffectKind: entry.externalEffect?.effectKind ?? existing?.externalEffectKind }
        : {}),
      ...(entry.externalEffect?.target ?? existing?.externalEffectTarget
        ? {
            externalEffectTarget:
              entry.externalEffect?.target ?? existing?.externalEffectTarget,
          }
        : {}),
      ...(entry.externalEffect?.probeSpec ?? existing?.probeSpec
        ? { probeSpec: structuredClone(entry.externalEffect?.probeSpec ?? existing?.probeSpec) }
        : {}),
      ...(entry.job.crashRecoveryWarning
        ? { crashRecoveryWarning: entry.job.crashRecoveryWarning }
        : {}),
    };
  }

  /** Where a job is saved; null when nothing of it is to be written down (any more). */
  private savesTo(entry: InternalJobEntry): DurableExecutionStore | null {
    return this.disposed || entry.forgotten ? null : this.durableStore;
  }

  private async persistEntry(entry: InternalJobEntry): Promise<void> {
    await this.savesTo(entry)?.upsertJob(this.toDurableRecord(entry));
  }

  /**
   * The tasks she does as turns of hers, and what she answered. Only one that "carry on" started
   * came of a message of the conversation; he queued the others himself, beside it.
   */
  readonly talkWords: WordsKept = this.wordsOf(
    (entry, erased) =>
      isTalk(entry) && (erased.since === undefined || entry.job.payload?.["carryOn"] === true),
    () => this.durableStore?.document ?? null,
  );

  /** The workflows and her workers' jobs in the queue. */
  readonly workWords: WordsKept = this.wordsOf((entry) => !isTalk(entry));

  private wordsOf(
    isOne: (entry: InternalJobEntry, erased: Erased) => boolean,
    document?: () => SealedDocument | null,
  ): WordsKept {
    const among = (erased: Erased): WordsKept =>
      listOfWords<InternalJobEntry>({
        all: () => [...this.jobs.values()].filter((entry) => isOne(entry, erased)),
        words: wordsOfJob,
        at: ({ job }) => job.createdAt,
        remove: (gone) => this.forget(gone),
        save: async () => {
          await this.durableStore?.persist();
          this.forgetUnsaved = false;
        },
        unsaved: () => this.forgetUnsaved,
        ...(document ? { document } : {}),
      });
    const stop = (erased: Erased): void => {
      for (const entry of this.jobs.values()) {
        if (TERMINAL_AGENT_STATES.has(entry.job.state) || !isOne(entry, erased)) continue;
        if (goes(erased, wordsOfJob(entry), entry.job.createdAt)) this.end(entry, "Cancelled.");
        else if (entry.inFlight && erased.since === undefined) {
          entry.erased = [...(entry.erased ?? []), erased];
        }
      }
    };
    return {
      find: async (erased) => {
        await this.readyToErase();
        return among(erased).find(erased);
      },
      stop,
      drop: async (erased) => {
        await this.readyToErase();
        stop(erased);
        return among(erased).drop(erased);
      },
    };
  }

  private async readyToErase(): Promise<void> {
    await this.ensureRecovered();
    await this.durableStore?.readIfBusyBefore();
  }

  private forget(gone: ReadonlySet<InternalJobEntry>): void {
    for (const entry of gone) {
      entry.forgotten = true;
      this.jobs.delete(entry.job.id);
      this.committedEffects.delete(entry.job.id);
      if (entry.inFlight) this.leaving.add(entry);
    }
    this.durableStore?.forgetJobs([...gone].map(({ job }) => job.id));
    this.forgetUnsaved = true;
    this.pump();
  }

  /** Stops a job for good. Saving that is left to the caller. */
  private end(entry: InternalJobEntry, why: string): void {
    this.stopRun(entry, why);
    this.setState(entry, "cancelled");
    entry.job.finishedAt = this.now().toISOString();
    this.emit("cancelled", entry.job);
  }

  private hydrateEntryFromDurable(
    record: DurableJobRecord,
    runnerFactory?: (
      record: DurableJobRecord,
    ) => ((ctx: AgentJobRunContext) => Promise<unknown>) | undefined,
  ): InternalJobEntry {
    const mappedState = mapDurableRecordToAgentState(record);
    const taskFromPayload =
      typeof record.payload?.["task"] === "string" ? record.payload["task"] : undefined;
    const titleFromPayload =
      typeof record.payload?.["title"] === "string" ? record.payload["title"] : undefined;
    const title = (record.title ?? titleFromPayload ?? record.jobId).slice(0, 160);
    const job: AgentJob = {
      id: record.jobId,
      title,
      task: (taskFromPayload ?? title).slice(0, 2000),
      priority: typeof record.priority === "number" ? record.priority : 0,
      status: mappedState,
      state: mappedState,
      ...(record.missionId ? { missionId: record.missionId } : {}),
      ...(record.taskId ? { taskId: record.taskId } : {}),
      kind: record.kind,
      payload: structuredClone(record.payload),
      attempt: record.attempt,
      idempotencyKey: record.idempotencyKey,
      ...(record.workspaceId ? { workspaceId: record.workspaceId } : {}),
      ...(record.workflowId ? { workflowId: record.workflowId } : {}),
      ...(record.workflowRunId ? { workflowRunId: record.workflowRunId } : {}),
      createdAt: record.createdAt,
      startedAt: record.startedAt ?? null,
      finishedAt: record.finishedAt ?? null,
      ...(record.output !== undefined ? { output: structuredClone(record.output) } : {}),
      ...(record.error !== undefined ? { error: record.error } : {}),
      ...(record.approvalId ? { approvalId: record.approvalId } : {}),
      ...(record.note !== undefined ? { note: record.note } : {}),
      ...(record.crashRecoveryWarning
        ? { crashRecoveryWarning: record.crashRecoveryWarning }
        : {}),
      verifiedOutcomes: structuredClone(record.verifiedOutcomes),
      ...(record.readOutsideText ? { readOutsideText: true } : {}),
    };

    const existing = this.jobs.get(record.jobId);
    const recoveredRun = existing?.run ?? runnerFactory?.(record);
    const entry: InternalJobEntry = {
      job,
      seq: existing?.seq ?? this.nextSeq++,
      requiresApproval: mappedState === "waiting_approval",
      timeoutMs: existing?.timeoutMs ?? this.jobTimeoutMs,
      idempotent: record.idempotent !== false,
      ...(record.externalEffectKind
        ? {
            externalEffect: {
              effectKind: record.externalEffectKind,
              ...(record.externalEffectTarget !== undefined
                ? { target: record.externalEffectTarget }
                : {}),
              ...(record.probeSpec ? { probeSpec: structuredClone(record.probeSpec) } : {}),
            },
          }
        : {}),
      externalInFlight: false,
      externalVerified: record.status === "verified_done",
      inFlight: false,
      stoppedPartway: Boolean(record.crashRecoveryWarning),
      ...(recoveredRun ? { run: recoveredRun } : {}),
    };
    this.jobs.set(record.jobId, entry);
    return entry;
  }

  /**
   * Loads durable queue state from disk, runs crash-recovery check-before-retry reconciliation,
   * hydrates recovered jobs into memory, and pumps cleanly resumable jobs.
   */
  async recover(options: AgentQueueRecoverOptions = {}): Promise<ReconciliationReport> {
    if (!this.durableStore) {
      this.recovered = true;
      return {
        reconciledAt: this.now().toISOString(),
        items: [],
        resumableRunIds: [],
        resumableJobIds: [],
        waitingApprovalIds: [],
        recoveredVerifiedIds: [],
      };
    }
    const runnerFactory = options.recoverRunner ?? this.recoverRunner;
    const report = await this.durableStore.reconcileAfterRestart(options);
    const records = this.durableStore
      .listJobs()
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    for (const record of records) {
      this.hydrateEntryFromDurable(record, runnerFactory);
    }
    this.recovered = true;
    this.pump();
    return report;
  }

  private async ensureRecovered(): Promise<void> {
    if (this.recovered || !this.durableStore) return;
    if (!this.recoverPromise) {
      this.recoverPromise = this.recover().finally(() => {
        this.recoverPromise = null;
      });
    }
    await this.recoverPromise;
  }

  private isWorkspaceUnderUserControl(workspaceId: string | undefined): boolean {
    if (!workspaceId) return false;
    const tracked = this.workspaceControls.get(workspaceId);
    if (tracked === "user_control") return true;
    if (tracked === "agent_control" || tracked === "none") {
      return this.workspaceManager?.getControlSync(workspaceId) === "user_control";
    }
    return this.workspaceManager?.getControlSync(workspaceId) === "user_control";
  }

  onEvent(listener: (event: AgentQueueEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emit(type: AgentQueueEvent["type"], job: AgentJob): void {
    const event: AgentQueueEvent = {
      type,
      job: structuredClone(job),
      at: this.now().toISOString(),
    };
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch {
        // ignore listener failure
      }
    }
  }

  private setState(entry: InternalJobEntry, next: AgentJobState): void {
    entry.job.state = next;
    entry.job.status = next;
  }

  private activeCount(): number {
    let count = 0;
    for (const entry of this.jobs.values()) {
      if (!TERMINAL_AGENT_STATES.has(entry.job.state)) count += 1;
    }
    return count;
  }

  /**
   * Slots in use: jobs shown as running, plus any job whose `run` has not returned yet. A job
   * that was paused, cancelled or timed out keeps its slot until its work has really stopped,
   * so pausing or cancelling can never let more than `maxConcurrency` runs go at once.
   */
  private runningCount(): number {
    let count = this.leaving.size;
    for (const entry of this.jobs.values()) {
      if (entry.inFlight || entry.job.state === "running") count += 1;
    }
    return count;
  }

  /** Tells a job's run to stop, and stops timing it. The slot is freed when the run returns. */
  private stopRun(entry: InternalJobEntry, why: string): void {
    if (entry.timer !== undefined) {
      clearTimeout(entry.timer);
      entry.timer = undefined;
    }
    if (entry.inFlight) entry.stoppedPartway = true;
    entry.controller?.abort(new Error(why));
    entry.controller = undefined;
  }

  /**
   * Where a stopped job goes when it may run again: back in the queue, or, for a job that is
   * not safe to run twice and was stopped partway, to wait for a yes first.
   */
  private requeueOrAsk(entry: InternalJobEntry): "queued" | "waiting_approval" {
    if (!entry.idempotent && entry.stoppedPartway) {
      entry.job.note =
        "This job was stopped partway and may already have done some of its work. Running " +
        "it again starts it from the beginning and may repeat that work; resume it again to " +
        "go ahead.";
      this.setState(entry, "waiting_approval");
      this.emit("waiting_approval", entry.job);
      return "waiting_approval";
    }
    this.setState(entry, "queued");
    this.emit("resumed", entry.job);
    return "queued";
  }

  async enqueue(spec: AgentJobSpec): Promise<AgentJob> {
    if (!this.recovered && this.durableStore) await this.ensureRecovered();
    const rawTitle = typeof spec?.title === "string" ? spec.title.replace(/\s+/g, " ").trim() : "";
    if (!rawTitle) {
      throw new Error("Agent queue job requires a non-empty title.");
    }
    if (hasUnseen(rawTitle) || (spec.task && hasUnseen(spec.task))) {
      throw new Error("Agent queue job contains invisible control characters.");
    }
    const id = spec.id?.trim() || `job-${randomUUID().slice(0, 8)}`;
    if (!JOB_ID_RE.test(id)) {
      throw new Error(`Invalid agent job id "${id}".`);
    }
    if (this.jobs.has(id)) {
      throw new Error(`Agent job "${id}" already exists in the queue.`);
    }
    if (this.activeCount() >= this.maxQueueSize) {
      throw new Error(`Agent queue capacity limit (${this.maxQueueSize}) reached.`);
    }

    const priority =
      typeof spec.priority === "number" && Number.isFinite(spec.priority) ? spec.priority : 0;
    const executionPlane: AgentJobExecutionPlane = spec.executionPlane ?? "background_job";
    const underTakeover =
      !spec.requiresApproval &&
      (this.isWorkspaceUnderUserControl(spec.workspaceId) ||
        (this.uiTakeoverSuspended && executionPlane === "ui_interactive"));
    const initialState: AgentJobState = spec.requiresApproval
      ? "waiting_approval"
      : underTakeover
        ? "takeover"
        : "queued";
    const idempotencyKey =
      spec.idempotencyKey?.trim() ||
      buildDeterministicIdempotencyKey([
        "job",
        id,
        spec.missionId,
        spec.taskId,
        spec.workflowId,
      ]);
    const job: AgentJob = {
      id,
      title: rawTitle.slice(0, 160),
      task: (spec.task ?? rawTitle).slice(0, 2000),
      priority,
      status: initialState,
      state: initialState,
      executionPlane,
      ...(spec.missionId ? { missionId: spec.missionId } : {}),
      ...(spec.taskId ? { taskId: spec.taskId } : {}),
      ...(spec.kind ? { kind: spec.kind } : {}),
      ...(spec.payload ? { payload: structuredClone(spec.payload) } : {}),
      attempt: 0,
      idempotencyKey,
      ...(spec.workspaceId ? { workspaceId: spec.workspaceId } : {}),
      ...(spec.workflowId ? { workflowId: spec.workflowId } : {}),
      ...(spec.workflowRunId ? { workflowRunId: spec.workflowRunId } : {}),
      createdAt: this.now().toISOString(),
      startedAt: null,
      finishedAt: null,
      ...(spec.approvalId ? { approvalId: spec.approvalId } : {}),
      verifiedOutcomes: [],
    };

    const entry: InternalJobEntry = {
      job,
      seq: this.nextSeq++,
      requiresApproval: Boolean(spec.requiresApproval),
      timeoutMs: clampTimeout(spec.timeoutMs, this.jobTimeoutMs),
      idempotent: spec.idempotent !== false,
      ...(spec.externalEffect ? { externalEffect: structuredClone(spec.externalEffect) } : {}),
      externalInFlight: false,
      externalVerified: false,
      inFlight: false,
      stoppedPartway: false,
      ...(spec.run ? { run: spec.run } : {}),
    };
    this.jobs.set(id, entry);
    this.emit(
      initialState === "waiting_approval"
        ? "waiting_approval"
        : initialState === "takeover"
          ? "takeover"
          : "enqueued",
      job,
    );
    this.pump();
    if (this.durableStore && !this.disposed) {
      await this.persistEntry(entry);
    }
    return structuredClone(entry.job);
  }

  private pump(): void {
    while (this.runningCount() < this.maxConcurrency) {
      // A job whose previous run is still winding down waits for it: one job never runs twice at once.
      const queued = [...this.jobs.values()]
        .filter(
          (e) =>
            e.job.state === "queued" &&
            !e.inFlight &&
            !this.isWorkspaceUnderUserControl(e.job.workspaceId) &&
            !(this.uiTakeoverSuspended && e.job.executionPlane === "ui_interactive"),
        )
        .sort((a, b) => b.job.priority - a.job.priority || a.seq - b.seq);
      const next = queued[0];
      if (!next) break;
      this.startEntry(next);
    }
  }

  private startEntry(entry: InternalJobEntry): void {
    const controller = new AbortController();
    entry.controller = controller;
    entry.externalInFlight = false;
    entry.externalVerified = false;
    this.setState(entry, "running");
    entry.job.attempt = (entry.job.attempt ?? 0) + 1;
    if (!entry.job.startedAt) {
      entry.job.startedAt = this.now().toISOString();
    }
    this.emit("started", entry.job);

    if (!entry.run) {
      void this.persistEntry(entry).catch(() => undefined);
      return;
    }

    const runner = entry.run;
    entry.inFlight = true;
    const timer = setTimeout(() => {
      if (entry.controller !== controller || entry.job.state !== "running") return;
      entry.timer = undefined;
      const why = `Timed out after ${entry.timeoutMs} ms.`;
      this.stopRun(entry, why);
      this.setState(entry, "failed");
      entry.job.finishedAt = this.now().toISOString();
      entry.job.error = why;
      void this.persistEntry(entry).catch(() => undefined);
      this.emit("failed", entry.job);
    }, entry.timeoutMs);
    (timer as { unref?: () => void }).unref?.();
    entry.timer = timer;

    const markExternalInFlight = async (spec: {
      idempotencyKey?: string;
      effectKind: string;
      target?: string;
      probeSpec?: ExternalProbeSpec;
    }): Promise<void> => {
      const key =
        spec.idempotencyKey ??
        entry.job.idempotencyKey ??
        buildDeterministicIdempotencyKey(["job", entry.job.id]);
      entry.job.idempotencyKey = key;
      entry.externalEffect = {
        effectKind: spec.effectKind,
        ...(spec.target !== undefined ? { target: spec.target } : {}),
        ...(spec.probeSpec ? { probeSpec: structuredClone(spec.probeSpec) } : {}),
      };
      entry.externalInFlight = true;
      entry.externalVerified = false;
      const store = this.savesTo(entry);
      if (store) {
        if (!store.getJob(entry.job.id)) await store.upsertJob(this.toDurableRecord(entry));
        await store.markJobExternalInFlight(entry.job.id, {
          idempotencyKey: key,
          effectKind: spec.effectKind,
          ...(spec.target !== undefined ? { target: spec.target } : {}),
          ...(spec.probeSpec ? { probeSpec: spec.probeSpec } : {}),
        });
      }
    };

    const markExternalVerified = async (given: MarkExternalVerifiedInput = {}): Promise<void> => {
      const input = bringsBack(entry.erased, given) ? {} : given;
      entry.externalInFlight = false;
      entry.externalVerified = true;
      const store = this.savesTo(entry);
      if (store) {
        if (!store.getJob(entry.job.id)) await store.upsertJob(this.toDurableRecord(entry));
        const updated = await store.markJobExternalVerified(entry.job.id, input);
        entry.job.verifiedOutcomes = structuredClone(updated.verifiedOutcomes);
      } else {
        const nowIso = this.now().toISOString();
        const outcome: VerifiedOutcome = {
          outcomeId: input.outcome?.outcomeId ?? `out-${randomUUID().slice(0, 12)}`,
          kind: input.outcome?.kind ?? entry.externalEffect?.effectKind ?? entry.job.kind ?? "job",
          status: input.outcome?.status ?? "verified_done",
          summary:
            input.outcome?.summary ??
            `Verified external action for job "${entry.job.id}".`,
          ...(entry.job.missionId ? { missionId: entry.job.missionId } : {}),
          ...(entry.job.taskId ? { taskId: entry.job.taskId } : {}),
          jobId: entry.job.id,
          ...(entry.job.idempotencyKey ? { idempotencyKey: entry.job.idempotencyKey } : {}),
          ...(entry.externalEffect?.effectKind
            ? { externalEffectKind: entry.externalEffect.effectKind }
            : {}),
          ...(entry.externalEffect?.target !== undefined
            ? { externalEffectTarget: entry.externalEffect.target }
            : {}),
          ...(input.receipt !== undefined ? { receipt: structuredClone(input.receipt) } : {}),
          ...(input.output !== undefined ? { output: input.output } : {}),
          verifiedAt: input.outcome?.verifiedAt ?? nowIso,
        };
        entry.job.verifiedOutcomes = [...(entry.job.verifiedOutcomes ?? []), outcome];
      }
    };

    const recordVerifiedOutcome = async (
      given: Omit<VerifiedOutcome, "outcomeId" | "verifiedAt"> & {
        outcomeId?: string;
        verifiedAt?: string;
      },
    ): Promise<VerifiedOutcome> => {
      const input = bringsBack(entry.erased, given)
        ? { kind: given.kind, status: given.status, summary: ERASED_FROM_RESULT }
        : given;
      const store = this.savesTo(entry);
      if (store) {
        if (!store.getJob(entry.job.id)) await store.upsertJob(this.toDurableRecord(entry));
        const saved = await store.recordJobVerifiedOutcome(entry.job.id, input);
        const stored = store.getJob(entry.job.id);
        if (stored) entry.job.verifiedOutcomes = structuredClone(stored.verifiedOutcomes);
        return saved;
      }
      const outcome: VerifiedOutcome = {
        ...structuredClone(input),
        outcomeId: input.outcomeId ?? `out-${randomUUID().slice(0, 12)}`,
        jobId: input.jobId ?? entry.job.id,
        ...(input.missionId ?? entry.job.missionId
          ? { missionId: input.missionId ?? entry.job.missionId }
          : {}),
        ...(input.taskId ?? entry.job.taskId
          ? { taskId: input.taskId ?? entry.job.taskId }
          : {}),
        verifiedAt: input.verifiedAt ?? this.now().toISOString(),
      };
      entry.job.verifiedOutcomes = [...(entry.job.verifiedOutcomes ?? []), outcome];
      return structuredClone(outcome);
    };

    const settle = (
      outcome: { ok: true; output: unknown } | { ok: false; error: unknown },
    ): void => {
      entry.inFlight = false;
      this.leaving.delete(entry);
      const { erased } = entry;
      delete entry.erased;
      const current = entry.controller === controller;
      if (current) {
        if (entry.timer !== undefined) clearTimeout(entry.timer);
        entry.timer = undefined;
        entry.controller = undefined;
      }
      // A run stopped by a pause or a takeover that still finished has done its work: keep
      // what it returned and finish the job, rather than run it again on resume.
      const finishedAnyway =
        outcome.ok && controller.signal.aborted && !TERMINAL_AGENT_STATES.has(entry.job.state);
      if (
        (current && entry.job.state === "running" && !controller.signal.aborted) ||
        finishedAnyway
      ) {
        entry.job.finishedAt = this.now().toISOString();
        if (outcome.ok) {
          const hadExternalInFlight = entry.externalInFlight && !entry.externalVerified;
          const needsDefaultOutcome =
            !entry.externalVerified && (entry.job.verifiedOutcomes?.length ?? 0) === 0;
          entry.externalInFlight = false;
          this.setState(entry, "done");
          delete entry.job.note;
          delete entry.job.crashRecoveryWarning;
          const output = bringsBack(erased, outcome.output) ? undefined : outcome.output;
          if (output === outcome.output) entry.job.output = output;
          else entry.job.note = ERASED_FROM_RESULT;
          if (this.durableStore && !this.disposed) {
            void (async () => {
              try {
                if (hadExternalInFlight) {
                  await markExternalVerified({
                    ...(typeof output === "string" ? { output } : {}),
                  });
                } else if (needsDefaultOutcome) {
                  await recordVerifiedOutcome({
                    kind: entry.job.kind ?? (entry.job.workflowId ? "workflow" : "job_completion"),
                    status: "verified_done",
                    summary: `Completed job "${entry.job.title}".`,
                    ...(typeof output === "string" ? { output } : {}),
                  });
                }
                await this.persistEntry(entry);
              } catch {
                // Keep queue progression resilient if durable persistence fails on shutdown or I/O error.
              }
              this.emit("done", entry.job);
              this.pump();
            })();
            return;
          }
          this.emit("done", entry.job);
        } else {
          entry.externalInFlight = false;
          this.setState(entry, "failed");
          const said = outcome.error instanceof Error ? outcome.error.message : String(outcome.error);
          entry.job.error = bringsBack(erased, said) ? ERASED_FROM_RESULT : said;
          if (this.durableStore && !this.disposed) {
            void this.persistEntry(entry)
              .catch(() => undefined)
              .finally(() => {
                this.emit("failed", entry.job);
                this.pump();
              });
            return;
          }
          this.emit("failed", entry.job);
        }
      }
      // The slot this run held is free only now.
      this.pump();
    };

    const runCtx: AgentJobRunContext = {
      job: structuredClone(entry.job),
      signal: controller.signal,
      noteOutsideText: () => {
        entry.job.readOutsideText = true;
      },
      markExternalInFlight,
      markExternalVerified,
      recordVerifiedOutcome,
    };

    void Promise.resolve()
      .then(() => {
        if (this.durableStore && !this.disposed) {
          return this.persistEntry(entry)
            .then(() =>
              entry.externalEffect ? markExternalInFlight(entry.externalEffect) : undefined,
            )
            .then(() => runner(runCtx));
        }
        return runner(runCtx);
      })
      .then(
        (output) => settle({ ok: true, output }),
        (error: unknown) => settle({ ok: false, error }),
      );
  }

  async pause(id: string): Promise<AgentJob> {
    if (!this.recovered && this.durableStore) await this.ensureRecovered();
    const entry = this.jobs.get(id);
    if (!entry) throw new Error(`Unknown agent job "${id}".`);
    if (TERMINAL_AGENT_STATES.has(entry.job.state)) {
      throw new Error(`Cannot pause job "${id}" in terminal state "${entry.job.state}".`);
    }
    if (entry.job.state === "paused") {
      throw new Error(`Agent job "${id}" is already paused.`);
    }
    this.stopRun(entry, "Paused.");
    this.setState(entry, "paused");
    this.emit("paused", entry.job);
    this.pump();
    if (this.durableStore && !this.disposed) {
      await this.persistEntry(entry);
    }
    return structuredClone(entry.job);
  }

  async resume(id: string): Promise<AgentJob> {
    if (!this.recovered && this.durableStore) await this.ensureRecovered();
    const entry = this.jobs.get(id);
    if (!entry) throw new Error(`Unknown agent job "${id}".`);
    if (TERMINAL_AGENT_STATES.has(entry.job.state)) {
      throw new Error(`Cannot resume job "${id}" in terminal state "${entry.job.state}".`);
    }
    if (
      entry.job.state !== "paused" &&
      entry.job.state !== "takeover" &&
      entry.job.state !== "waiting_approval"
    ) {
      throw new Error(`Cannot resume job "${id}" from state "${entry.job.state}".`);
    }
    entry.requiresApproval = false;
    delete entry.job.approvalId;
    if (entry.job.state === "waiting_approval") {
      // The yes: to a job that needed approval, or to running a stopped job again.
      entry.stoppedPartway = false;
      delete entry.job.note;
      delete entry.job.crashRecoveryWarning;
      this.setState(entry, "queued");
      this.emit("resumed", entry.job);
    } else {
      this.requeueOrAsk(entry);
    }
    this.pump();
    if (this.durableStore && !this.disposed) {
      await this.persistEntry(entry);
    }
    return structuredClone(entry.job);
  }

  /**
   * Resolves a job escalated to `waiting_approval` after an indeterminate crash:
   * `"retry"` re-queues it safely, `"mark_verified"` records user-confirmed completion without
   * re-execution, and `"cancel"` terminates it.
   */
  async resolveCrashApproval(id: string, decision: CrashRecoveryDecision): Promise<AgentJob> {
    if (!this.recovered && this.durableStore) await this.ensureRecovered();
    const entry = this.jobs.get(id);
    if (!entry) throw new Error(`Unknown agent job "${id}".`);
    if (entry.job.state !== "waiting_approval") {
      throw new Error(
        `Cannot resolve crash recovery approval for job "${id}" in state "${entry.job.state}".`,
      );
    }
    if (this.durableStore) {
      const updated = await this.durableStore.resolveJobWaitingApproval(id, decision);
      const hydrated = this.hydrateEntryFromDurable(updated, this.recoverRunner);
      if (decision.action === "retry") {
        hydrated.stoppedPartway = false;
        this.emit("resumed", hydrated.job);
        this.pump();
      } else if (decision.action === "mark_verified") {
        this.emit("done", hydrated.job);
      } else {
        this.emit("cancelled", hydrated.job);
      }
      return structuredClone(hydrated.job);
    }
    if (decision.action === "retry") {
      return this.resume(id);
    }
    if (decision.action === "mark_verified") {
      return this.complete(id, decision.output ?? decision.receipt);
    }
    return this.cancel(id);
  }

  async cancel(id: string): Promise<AgentJob> {
    if (!this.recovered && this.durableStore) await this.ensureRecovered();
    const entry = this.jobs.get(id);
    if (!entry) throw new Error(`Unknown agent job "${id}".`);
    if (TERMINAL_AGENT_STATES.has(entry.job.state)) {
      throw new Error(`Cannot cancel job "${id}" in terminal state "${entry.job.state}".`);
    }
    this.end(entry, "Cancelled.");
    this.pump();
    if (this.durableStore && !this.disposed) {
      await this.persistEntry(entry);
    }
    return structuredClone(entry.job);
  }

  async complete(id: string, output?: unknown): Promise<AgentJob> {
    if (!this.recovered && this.durableStore) await this.ensureRecovered();
    const entry = this.jobs.get(id);
    if (!entry) throw new Error(`Unknown agent job "${id}".`);
    if (TERMINAL_AGENT_STATES.has(entry.job.state)) {
      throw new Error(`Job "${id}" is already in terminal state "${entry.job.state}".`);
    }
    this.stopRun(entry, "Marked done from outside the queue.");
    entry.externalInFlight = false;
    this.setState(entry, "done");
    entry.job.finishedAt = this.now().toISOString();
    if (output !== undefined) entry.job.output = output;
    delete entry.job.note;
    delete entry.job.crashRecoveryWarning;
    this.emit("done", entry.job);
    this.pump();
    if (this.durableStore && !this.disposed) {
      await this.persistEntry(entry);
    }
    return structuredClone(entry.job);
  }

  async fail(id: string, error: string): Promise<AgentJob> {
    if (!this.recovered && this.durableStore) await this.ensureRecovered();
    const entry = this.jobs.get(id);
    if (!entry) throw new Error(`Unknown agent job "${id}".`);
    if (TERMINAL_AGENT_STATES.has(entry.job.state)) {
      throw new Error(`Job "${id}" is already in terminal state "${entry.job.state}".`);
    }
    this.stopRun(entry, "Marked failed from outside the queue.");
    entry.externalInFlight = false;
    this.setState(entry, "failed");
    entry.job.finishedAt = this.now().toISOString();
    entry.job.error = error;
    this.emit("failed", entry.job);
    this.pump();
    if (this.durableStore && !this.disposed) {
      await this.persistEntry(entry);
    }
    return structuredClone(entry.job);
  }

  async onWorkspaceControlChange(workspaceId: string, control: WorkspaceControl): Promise<void> {
    this.workspaceControls.set(workspaceId, control);
    const touched: InternalJobEntry[] = [];
    for (const entry of this.jobs.values()) {
      if (entry.job.workspaceId !== workspaceId) continue;
      if (
        control === "user_control" &&
        (entry.job.state === "running" || entry.job.state === "queued")
      ) {
        this.stopRun(entry, "The user took over this workspace.");
        this.setState(entry, "takeover");
        this.emit("takeover", entry.job);
        touched.push(entry);
      } else if (control === "agent_control" && entry.job.state === "takeover") {
        this.requeueOrAsk(entry);
        touched.push(entry);
      }
    }
    if (touched.length > 0 || control === "agent_control") this.pump();
    if (this.durableStore && !this.disposed) {
      for (const entry of touched) {
        await this.persistEntry(entry);
      }
    }
  }

  /** Records an already-committed side effect for a job so cancellation receipts stay exact. */
  recordCommittedEffect(
    jobId: string,
    effect: Omit<AgentJobCommittedEffect, "effectId" | "jobId" | "committedAtMs"> & {
      effectId?: string;
      committedAtMs?: number;
    },
  ): AgentJobCommittedEffect {
    const rec: AgentJobCommittedEffect = {
      effectId: effect.effectId?.trim() || `job-eff-${randomUUID().slice(0, 12)}`,
      jobId,
      kind: effect.kind,
      target: effect.target,
      summary: effect.summary,
      committedAtMs: effect.committedAtMs ?? this.now().getTime(),
      ...(typeof effect.reversible === "boolean" ? { reversible: effect.reversible } : {}),
      ...(effect.receiptHash ? { receiptHash: effect.receiptHash } : {}),
    };
    const list = this.committedEffects.get(jobId) ?? [];
    list.push(rec);
    this.committedEffects.set(jobId, list);
    return { ...rec };
  }

  /** Lists all recorded committed side effects (plus verified external outcomes) for a job or the whole queue. */
  getCommittedEffects(jobId?: string): AgentJobCommittedEffect[] {
    const byId = new Map<string, AgentJobCommittedEffect>();
    const addJobEffects = (id: string): void => {
      for (const eff of this.committedEffects.get(id) ?? []) {
        byId.set(eff.effectId, { ...eff });
      }
      const entry = this.jobs.get(id);
      for (const outcome of entry?.job.verifiedOutcomes ?? []) {
        const effId = `verified:${outcome.outcomeId}`;
        if (!byId.has(effId)) {
          byId.set(effId, {
            effectId: effId,
            jobId: id,
            kind: outcome.kind,
            target: outcome.summary,
            summary: outcome.summary,
            committedAtMs: Date.parse(outcome.verifiedAt) || this.now().getTime(),
          });
        }
      }
    };

    if (jobId) {
      addJobEffects(jobId);
    } else {
      for (const id of new Set([...this.committedEffects.keys(), ...this.jobs.keys()])) {
        addJobEffects(id);
      }
    }
    return [...byId.values()].sort((a, b) => a.committedAtMs - b.committedAtMs);
  }

  isUiTakeoverSuspended(): boolean {
    return this.uiTakeoverSuspended;
  }

  /**
   * Suspends ONLY `"ui_interactive"` jobs on user pointer takeover while strictly preserving
   * `"passive_monitor"` (e.g. build/project watches) and non-UI `"background_job"` work.
   */
  async suspendUiJobsForTakeover(reason = "User pointer takeover"): Promise<{
    suspendedUiJobIds: string[];
    preservedPassiveJobIds: string[];
    preservedBackgroundJobIds: string[];
  }> {
    this.uiTakeoverSuspended = true;
    const suspendedUiJobIds: string[] = [];
    const preservedPassiveJobIds: string[] = [];
    const preservedBackgroundJobIds: string[] = [];
    const touched: InternalJobEntry[] = [];

    for (const entry of this.jobs.values()) {
      const state = entry.job.state;
      if (TERMINAL_AGENT_STATES.has(state)) continue;
      const plane = entry.job.executionPlane ?? "background_job";
      if (plane === "ui_interactive") {
        if (state === "running" || state === "queued") {
          this.stopRun(entry, reason);
          this.setState(entry, "takeover");
          this.emit("takeover", entry.job);
          suspendedUiJobIds.push(entry.job.id);
          touched.push(entry);
        }
      } else if (plane === "passive_monitor") {
        preservedPassiveJobIds.push(entry.job.id);
      } else {
        preservedBackgroundJobIds.push(entry.job.id);
      }
    }

    if (this.durableStore && !this.disposed) {
      for (const entry of touched) {
        await this.persistEntry(entry);
      }
    }

    return { suspendedUiJobIds, preservedPassiveJobIds, preservedBackgroundJobIds };
  }

  /** Clears the UI takeover latch without automatically replaying invalidated UI clicks. */
  resumeUiAfterTakeover(): void {
    this.uiTakeoverSuspended = false;
  }

  /**
   * Terminates all pending/running/paused/takeover jobs cleanly (`cancel_task`) and returns an
   * explicit receipt listing every already-committed side effect across those jobs.
   */
  async cancelAllPendingWithReceipt(reason = "Cancelled by user"): Promise<{
    cancelledJobIds: string[];
    committedSideEffects: AgentJobCommittedEffect[];
  }> {
    const cancelledJobIds: string[] = [];
    const touched: InternalJobEntry[] = [];

    for (const entry of this.jobs.values()) {
      if (TERMINAL_AGENT_STATES.has(entry.job.state)) continue;
      this.end(entry, reason);
      cancelledJobIds.push(entry.job.id);
      touched.push(entry);
    }

    if (this.durableStore && !this.disposed) {
      for (const entry of touched) {
        await this.persistEntry(entry);
      }
    }

    return {
      cancelledJobIds,
      committedSideEffects: this.getCommittedEffects(),
    };
  }

  async list(): Promise<AgentJob[]> {
    if (!this.recovered && this.durableStore) await this.ensureRecovered();
    return this.listSync();
  }

  listSync(): AgentJob[] {
    return [...this.jobs.values()]
      .sort((a, b) => b.job.priority - a.job.priority || a.seq - b.seq)
      .map((e) => structuredClone(e.job));
  }

  async get(id: string): Promise<AgentJob | undefined> {
    if (!this.recovered && this.durableStore) await this.ensureRecovered();
    const entry = this.jobs.get(id);
    return entry ? structuredClone(entry.job) : undefined;
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    this.unsubscribeWorkspace?.();
    this.unsubscribeWorkspace = undefined;
    for (const entry of this.jobs.values()) {
      if (!TERMINAL_AGENT_STATES.has(entry.job.state)) {
        this.stopRun(entry, "The queue was shut down.");
        this.setState(entry, "cancelled");
        entry.job.finishedAt = this.now().toISOString();
      }
    }
    this.listeners.clear();
    await this.durableStore?.flush();
  }
}

export interface WorkspaceWorkflowRuntimeRef {
  workspaces: IsolatedWorkspaceManager;
  agentQueue: AgentQueueManager;
  workflows: {
    list(): Promise<readonly { id: string; slug: string; name: string; version: number; status: string; mode: string; stepCount: number; updatedAt: string }[]>;
    listSync?(): readonly { id: string; slug: string; name: string; version: number; status: string; mode: string; stepCount: number; updatedAt: string }[];
    run(
      workflowId: string,
      params?: Record<string, unknown>,
      options?: {
        dryRun?: boolean;
        /**
         * Step approvals: a key from `workflow.preview` (bound to that step and its exact
         * content), or a bare step id that names exactly one step of the workflow. A bare id
         * is bound to the step's content when `run` is called; for a run that happens later
         * (a queued job), bind it when the approval is given, with `bindStepApprovals`.
         */
        approvedStepIds?: readonly string[];
        /** Stops the run between and within steps. */
        signal?: AbortSignal;
        /**
         * First step to run (0-based). Without `resumeFrom` the run is judged as having read
         * outside text: what the earlier steps read is not known.
         */
        startAtStep?: number;
        /** Carry on from where a stopped run got to, with what its steps had read. */
        resumeFrom?: WorkflowRunCheckpoint;
        /** The run's state whenever it changes; keep the last one to resume from. */
        onCheckpoint?: (checkpoint: WorkflowRunCheckpoint) => void;
        onStepComplete?: (stepIndex: number) => void;
        /** Called when a step reads text from outside. */
        onOutsideText?: () => void;
        approveStep?: (ctx: {
          stepIndex: number;
          step: { id: string };
          toolName: string;
          renderedArgs: Record<string, string | number | boolean>;
          renderedCommand?: string;
          renderedAction?: string;
          verdict: { decision: string; reason?: string; sensitive?: boolean };
        }) => Promise<boolean> | boolean;
      },
    ): Promise<unknown>;
    ratifyWorkflow?(workflowId: string): Promise<unknown>;
    /** Deletes a saved workflow; false when there is none with that id. */
    removeWorkflow?(id: string): Promise<boolean>;
    /**
     * Cancels the runs `run` started without a signal of the caller's, by run id or workflow
     * id: the step running is stopped and no later step runs. Queued jobs are cancelled
     * through the queue.
     */
    cancel?(id: string): Promise<{ cancelled: string[] }>;
    diff(workflowId: string, fromVersion: number, toVersion: number): Promise<unknown>;
    exportWorkflow(workflowId: string): Promise<string>;
    importWorkflow(rawOrPath: string): Promise<unknown>;
    /**
     * Binds bare step ids to the steps' current content (keys pass unchanged), so an approval
     * given now does not cover a step edited before the run.
     */
    bindStepApprovals?(
      workflowId: string,
      params: Record<string, unknown> | undefined,
      approvals: readonly string[],
    ): Promise<string[]>;
  };
  runTask?(
    task: string,
    signal: AbortSignal,
    jobId: string,
    onOutsideText: (() => void) | undefined,
    words: QueuedTaskWords,
  ): Promise<string>;
}

/**
 * Whether a queued chat task's words are his: "his" only when the code that queued it knows he
 * typed them (the daemon's own owner, through `queue.enqueue`); anything else vouches nothing.
 */
export type QueuedTaskWords = "his" | "not-his";

let activeWorkspaceWorkflowRuntime: WorkspaceWorkflowRuntimeRef | null = null;

export function setDefaultWorkspaceWorkflowRuntime(
  runtime: WorkspaceWorkflowRuntimeRef | null,
): void {
  activeWorkspaceWorkflowRuntime = runtime;
}

export function getDefaultWorkspaceWorkflowRuntime(): WorkspaceWorkflowRuntimeRef | null {
  return activeWorkspaceWorkflowRuntime;
}

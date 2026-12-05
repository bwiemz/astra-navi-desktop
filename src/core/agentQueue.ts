import { randomUUID } from "node:crypto";
import type { IsolatedWorkspaceManager, WorkspaceControl } from "./isolatedWorkspace.ts";
import { hasUnseen } from "./unseen.ts";
import type { WorkflowRunCheckpoint } from "./workflowRunner.ts";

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

export interface AgentJob {
  id: string;
  title: string;
  task: string;
  priority: number;
  status: AgentJobState;
  state: AgentJobState;
  workspaceId?: string;
  workflowId?: string;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  output?: unknown;
  error?: string;
  approvalId?: string;
  /** Why the job is waiting for a yes, when it is not a plain approval: shown with the job. */
  note?: string;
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
}

export interface AgentJobSpec {
  id?: string;
  title: string;
  task?: string;
  priority?: number;
  workspaceId?: string;
  workflowId?: string;
  requiresApproval?: boolean;
  approvalId?: string;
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
  run?: (ctx: AgentJobRunContext) => Promise<unknown>;
  controller?: AbortController;
  /** True from the moment `run` is called until it has settled, whatever the job's state says. */
  inFlight: boolean;
  /** A run of this job was stopped before it returned, and nobody has said to run it again. */
  stoppedPartway: boolean;
  timer?: ReturnType<typeof setTimeout>;
}

const JOB_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,119}$/;

export class AgentQueueManager {
  readonly maxConcurrency: number;
  readonly maxQueueSize: number;
  readonly jobTimeoutMs: number;
  private readonly now: () => Date;
  private readonly listeners = new Set<(event: AgentQueueEvent) => void>();
  private readonly jobs = new Map<string, InternalJobEntry>();
  private readonly workspaceManager?: IsolatedWorkspaceManager;
  private readonly workspaceControls = new Map<string, WorkspaceControl>();
  private nextSeq = 1;
  private unsubscribeWorkspace?: () => void;

  constructor(options: AgentQueueManagerOptions = {}) {
    this.maxConcurrency = Math.max(1, Math.min(32, Math.floor(options.maxConcurrency ?? 3)));
    this.maxQueueSize = Math.max(1, Math.min(500, Math.floor(options.maxQueueSize ?? 50)));
    this.jobTimeoutMs = clampTimeout(options.jobTimeoutMs, DEFAULT_AGENT_JOB_TIMEOUT_MS);
    this.now = options.now ?? (() => new Date());
    this.workspaceManager = options.workspaceManager;
    if (options.onEvent) this.listeners.add(options.onEvent);
    if (options.workspaceManager) {
      this.unsubscribeWorkspace = options.workspaceManager.onControlChange((ev) => {
        void this.onWorkspaceControlChange(ev.workspaceId, ev.control);
      });
    }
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
    let count = 0;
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
    const underTakeover = !spec.requiresApproval && this.isWorkspaceUnderUserControl(spec.workspaceId);
    const initialState: AgentJobState = spec.requiresApproval
      ? "waiting_approval"
      : underTakeover
        ? "takeover"
        : "queued";
    const job: AgentJob = {
      id,
      title: rawTitle.slice(0, 160),
      task: (spec.task ?? rawTitle).slice(0, 2000),
      priority,
      status: initialState,
      state: initialState,
      ...(spec.workspaceId ? { workspaceId: spec.workspaceId } : {}),
      ...(spec.workflowId ? { workflowId: spec.workflowId } : {}),
      createdAt: this.now().toISOString(),
      startedAt: null,
      finishedAt: null,
      ...(spec.approvalId ? { approvalId: spec.approvalId } : {}),
    };

    const entry: InternalJobEntry = {
      job,
      seq: this.nextSeq++,
      requiresApproval: Boolean(spec.requiresApproval),
      timeoutMs: clampTimeout(spec.timeoutMs, this.jobTimeoutMs),
      idempotent: spec.idempotent !== false,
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
            !this.isWorkspaceUnderUserControl(e.job.workspaceId),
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
    this.setState(entry, "running");
    if (!entry.job.startedAt) {
      entry.job.startedAt = this.now().toISOString();
    }
    this.emit("started", entry.job);

    if (!entry.run) {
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
      this.emit("failed", entry.job);
    }, entry.timeoutMs);
    (timer as { unref?: () => void }).unref?.();
    entry.timer = timer;

    const settle = (
      outcome: { ok: true; output: unknown } | { ok: false; error: unknown },
    ): void => {
      entry.inFlight = false;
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
          this.setState(entry, "done");
          entry.job.output = outcome.output;
          delete entry.job.note;
          this.emit("done", entry.job);
        } else {
          this.setState(entry, "failed");
          entry.job.error =
            outcome.error instanceof Error ? outcome.error.message : String(outcome.error);
          this.emit("failed", entry.job);
        }
      }
      // The slot this run held is free only now.
      this.pump();
    };

    void Promise.resolve()
      .then(() =>
        runner({
          job: structuredClone(entry.job),
          signal: controller.signal,
          noteOutsideText: () => {
            entry.job.readOutsideText = true;
          },
        }),
      )
      .then(
        (output) => settle({ ok: true, output }),
        (error: unknown) => settle({ ok: false, error }),
      );
  }

  async pause(id: string): Promise<AgentJob> {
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
    return structuredClone(entry.job);
  }

  async resume(id: string): Promise<AgentJob> {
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
      this.setState(entry, "queued");
      this.emit("resumed", entry.job);
    } else {
      this.requeueOrAsk(entry);
    }
    this.pump();
    return structuredClone(entry.job);
  }

  async cancel(id: string): Promise<AgentJob> {
    const entry = this.jobs.get(id);
    if (!entry) throw new Error(`Unknown agent job "${id}".`);
    if (TERMINAL_AGENT_STATES.has(entry.job.state)) {
      throw new Error(`Cannot cancel job "${id}" in terminal state "${entry.job.state}".`);
    }
    this.stopRun(entry, "Cancelled.");
    this.setState(entry, "cancelled");
    entry.job.finishedAt = this.now().toISOString();
    this.emit("cancelled", entry.job);
    this.pump();
    return structuredClone(entry.job);
  }

  async complete(id: string, output?: unknown): Promise<AgentJob> {
    const entry = this.jobs.get(id);
    if (!entry) throw new Error(`Unknown agent job "${id}".`);
    if (TERMINAL_AGENT_STATES.has(entry.job.state)) {
      throw new Error(`Job "${id}" is already in terminal state "${entry.job.state}".`);
    }
    this.stopRun(entry, "Marked done from outside the queue.");
    this.setState(entry, "done");
    entry.job.finishedAt = this.now().toISOString();
    if (output !== undefined) entry.job.output = output;
    this.emit("done", entry.job);
    this.pump();
    return structuredClone(entry.job);
  }

  async fail(id: string, error: string): Promise<AgentJob> {
    const entry = this.jobs.get(id);
    if (!entry) throw new Error(`Unknown agent job "${id}".`);
    if (TERMINAL_AGENT_STATES.has(entry.job.state)) {
      throw new Error(`Job "${id}" is already in terminal state "${entry.job.state}".`);
    }
    this.stopRun(entry, "Marked failed from outside the queue.");
    this.setState(entry, "failed");
    entry.job.finishedAt = this.now().toISOString();
    entry.job.error = error;
    this.emit("failed", entry.job);
    this.pump();
    return structuredClone(entry.job);
  }

  async onWorkspaceControlChange(workspaceId: string, control: WorkspaceControl): Promise<void> {
    this.workspaceControls.set(workspaceId, control);
    let changed = false;
    for (const entry of this.jobs.values()) {
      if (entry.job.workspaceId !== workspaceId) continue;
      if (
        control === "user_control" &&
        (entry.job.state === "running" || entry.job.state === "queued")
      ) {
        this.stopRun(entry, "The user took over this workspace.");
        this.setState(entry, "takeover");
        this.emit("takeover", entry.job);
        changed = true;
      } else if (control === "agent_control" && entry.job.state === "takeover") {
        this.requeueOrAsk(entry);
        changed = true;
      }
    }
    if (changed || control === "agent_control") this.pump();
  }

  async list(): Promise<AgentJob[]> {
    return this.listSync();
  }

  listSync(): AgentJob[] {
    return [...this.jobs.values()]
      .sort((a, b) => b.job.priority - a.job.priority || a.seq - b.seq)
      .map((e) => structuredClone(e.job));
  }

  async get(id: string): Promise<AgentJob | undefined> {
    const entry = this.jobs.get(id);
    return entry ? structuredClone(entry.job) : undefined;
  }

  async dispose(): Promise<void> {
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
    onOutsideText?: () => void,
  ): Promise<string>;
}

let activeWorkspaceWorkflowRuntime: WorkspaceWorkflowRuntimeRef | null = null;

export function setDefaultWorkspaceWorkflowRuntime(
  runtime: WorkspaceWorkflowRuntimeRef | null,
): void {
  activeWorkspaceWorkflowRuntime = runtime;
}

export function getDefaultWorkspaceWorkflowRuntime(): WorkspaceWorkflowRuntimeRef | null {
  return activeWorkspaceWorkflowRuntime;
}

export { registerWorkspaceWorkflowSubsystem } from "./workflowRunner.ts";

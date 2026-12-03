import { randomUUID } from "node:crypto";
import type { IsolatedWorkspaceManager, WorkspaceControl } from "./isolatedWorkspace.ts";
import { hasUnseen } from "./unseen.ts";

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
  run?: (ctx: { job: AgentJob; signal: AbortSignal }) => Promise<unknown>;
}

export interface AgentQueueEvent {
  type: "enqueued" | "started" | "paused" | "resumed" | "takeover" | "waiting_approval" | "done" | "failed" | "cancelled";
  job: AgentJob;
  at: string;
}

export interface AgentQueueManagerOptions {
  maxConcurrency?: number;
  maxQueueSize?: number;
  workspaceManager?: IsolatedWorkspaceManager;
  now?: () => Date;
  onEvent?: (event: AgentQueueEvent) => void;
}

interface InternalJobEntry {
  job: AgentJob;
  seq: number;
  requiresApproval: boolean;
  run?: (ctx: { job: AgentJob; signal: AbortSignal }) => Promise<unknown>;
  controller?: AbortController;
}

const JOB_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,119}$/;

export class AgentQueueManager {
  readonly maxConcurrency: number;
  readonly maxQueueSize: number;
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

  private runningCount(): number {
    let count = 0;
    for (const entry of this.jobs.values()) {
      if (entry.job.state === "running") count += 1;
    }
    return count;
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
      const queued = [...this.jobs.values()]
        .filter((e) => e.job.state === "queued" && !this.isWorkspaceUnderUserControl(e.job.workspaceId))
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
    void Promise.resolve()
      .then(() => runner({ job: structuredClone(entry.job), signal: controller.signal }))
      .then((output) => {
        if (entry.job.state !== "running" || controller.signal.aborted) return;
        this.setState(entry, "done");
        entry.job.finishedAt = this.now().toISOString();
        entry.job.output = output;
        entry.controller = undefined;
        this.emit("done", entry.job);
        this.pump();
      })
      .catch((err: unknown) => {
        if (entry.job.state !== "running" || controller.signal.aborted) return;
        this.setState(entry, "failed");
        entry.job.finishedAt = this.now().toISOString();
        entry.job.error = err instanceof Error ? err.message : String(err);
        entry.controller = undefined;
        this.emit("failed", entry.job);
        this.pump();
      });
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
    entry.controller?.abort();
    entry.controller = undefined;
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
    this.setState(entry, "queued");
    this.emit("resumed", entry.job);
    this.pump();
    return structuredClone(entry.job);
  }

  async cancel(id: string): Promise<AgentJob> {
    const entry = this.jobs.get(id);
    if (!entry) throw new Error(`Unknown agent job "${id}".`);
    if (TERMINAL_AGENT_STATES.has(entry.job.state)) {
      throw new Error(`Cannot cancel job "${id}" in terminal state "${entry.job.state}".`);
    }
    entry.controller?.abort();
    entry.controller = undefined;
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
    entry.controller = undefined;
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
    entry.controller = undefined;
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
        entry.controller?.abort();
        entry.controller = undefined;
        this.setState(entry, "takeover");
        this.emit("takeover", entry.job);
        changed = true;
      } else if (control === "agent_control" && entry.job.state === "takeover") {
        this.setState(entry, "queued");
        this.emit("resumed", entry.job);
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
        entry.controller?.abort();
        entry.controller = undefined;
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
        approvedStepIds?: readonly string[];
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
    diff(workflowId: string, fromVersion: number, toVersion: number): Promise<unknown>;
    exportWorkflow(workflowId: string): Promise<string>;
    importWorkflow(rawOrPath: string): Promise<unknown>;
  };
  runTask?(task: string, signal: AbortSignal, jobId: string): Promise<string>;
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

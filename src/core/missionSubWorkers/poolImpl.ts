import type { ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { performance } from "node:perf_hooks";
import { BuildFixCowRegistry } from "../buildFixCowSandbox.ts";
import { LocalDecodeSemaphore, resolveSubWorkerDecodePolicyImpl } from "./decodeSemaphore.ts";
import { SubWorkerRunner } from "./runner.ts";
import {
  clampToolBudget,
  createCleanSubWorkerTaint,
  DEFAULT_MAX_SUBWORKER_QUEUE_SIZE,
  MAX_CONCURRENT_SUBWORKERS_VAL,
  MAX_SUBWORKER_TOOL_CALLS_VAL,
  mergeSubWorkerTaint,
  raceWithAbort,
  SubWorkerAbortedError,
  toDreamingEligibilityRecord,
} from "./taintAndTools.ts";
import type {
  ConfinedSubWorkerLedgerEntry,
  MissionSubWorkerPoolOptions,
  SubWorkerAbortReport,
  SubWorkerDecodePolicy,
  SubWorkerDecodePolicyOptions,
  SubWorkerPoolMetrics,
  SubWorkerResult,
  SubWorkerSafetyState,
  SubWorkerTaintFlags,
  SubWorkerTaintPropagationEvent,
  SubWorkerTaintState,
  SubWorkerTask,
} from "./types.ts";

interface TrackedChildProcessEntry {
  readonly id: string;
  readonly workerId: string;
  readonly parentMissionId?: string;
  readonly child: ChildProcess;
  readonly processGroup: boolean;
}

interface TrackedAbortHookEntry {
  readonly id: string;
  readonly workerId: string;
  readonly parentMissionId?: string;
  readonly hook: (reason: string) => void;
}

interface ActiveSubWorkerEntry {
  readonly workerId: string;
  readonly parentMissionId?: string;
  readonly title: string;
  readonly controller: AbortController;
}

interface QueuedSubWorkerEntry {
  readonly workerId: string;
  readonly parentMissionId?: string;
  readonly title: string;
  readonly task: SubWorkerTask<unknown>;
  readonly enqueuedAt: string;
  readonly resolve: (result: SubWorkerResult<unknown>) => void;
}

/**
 * Bounded read-only sub-worker pool enforcing `MAX_CONCURRENT_SUBWORKERS = 2`,
 * `MAX_SUBWORKER_TOOL_CALLS = 8`, strictly `0` write tools, VRAM-tier local GPU decode
 * serialization (`<= 1` slot on `<= 16 GB` VRAM), upward taint propagation, and synchronous
 * `< 100 ms` `abortAll(reason)`.
 */
export class MissionSubWorkerPoolImpl {
  private readonly maxConcurrent: number;
  private readonly maxToolCalls: number;
  private readonly overflowPolicy: "queue" | "reject";
  private readonly maxQueueSize: number;
  private readonly decodePolicyOptions: SubWorkerDecodePolicyOptions;
  private readonly decodeSemaphore: LocalDecodeSemaphore;
  private readonly runner: SubWorkerRunner;
  private readonly getSafetyState?: () => SubWorkerSafetyState | undefined;
  private readonly onTaintPropagated?: (event: SubWorkerTaintPropagationEvent) => void;

  private readonly active = new Map<string, ActiveSubWorkerEntry>();
  private readonly queue: QueuedSubWorkerEntry[] = [];
  private readonly missionTaints = new Map<string, SubWorkerTaintState>();
  private readonly taintListeners = new Set<(event: SubWorkerTaintPropagationEvent) => void>();
  private readonly trackedProcesses = new Map<string, TrackedChildProcessEntry>();
  private readonly trackedAbortHooks = new Map<string, TrackedAbortHookEntry>();
  private readonly cowRegistry = new BuildFixCowRegistry();
  private readonly roleLedger = new Map<string, ConfinedSubWorkerLedgerEntry>();
  private lastAbortReport: SubWorkerAbortReport | null = null;
  private poolTaint: SubWorkerTaintState = createCleanSubWorkerTaint();

  private peakActiveCount = 0;
  private completedCount = 0;
  private abortedCount = 0;
  private budgetExhaustedCount = 0;
  private rejectedCount = 0;
  private refusedToolCallCount = 0;

  constructor(options: MissionSubWorkerPoolOptions = {}) {
    const rawMaxConcurrent =
      typeof options.maxConcurrent === "number" && Number.isFinite(options.maxConcurrent)
        ? Math.trunc(options.maxConcurrent)
        : MAX_CONCURRENT_SUBWORKERS_VAL;
    this.maxConcurrent = Math.max(1, Math.min(MAX_CONCURRENT_SUBWORKERS_VAL, rawMaxConcurrent));
    this.maxToolCalls = clampToolBudget(options.maxToolCalls, MAX_SUBWORKER_TOOL_CALLS_VAL);
    this.overflowPolicy = options.overflowPolicy ?? "queue";
    this.maxQueueSize = Math.max(
      0,
      Math.trunc(options.maxQueueSize ?? DEFAULT_MAX_SUBWORKER_QUEUE_SIZE),
    );
    this.decodePolicyOptions = {
      vramTier: options.vramTier,
      totalVramBytes: options.totalVramBytes,
      resourceGovernor: options.resourceGovernor,
      inferenceRoute: options.inferenceRoute,
      allowDualDecodeSlots: options.allowDualDecodeSlots,
    };
    const initialDecodePolicy = resolveSubWorkerDecodePolicyImpl(this.decodePolicyOptions);
    this.decodeSemaphore = new LocalDecodeSemaphore(initialDecodePolicy.maxActiveLocalDecodeSlots);
    this.getSafetyState = options.getSafetyState;
    this.onTaintPropagated = options.onTaintPropagated;

    this.runner = new SubWorkerRunner({
      tools: options.tools,
      decodeSemaphore: this.decodeSemaphore,
      maxToolCalls: this.maxToolCalls,
      onTaint: (event) => {
        this.recordPropagatedTaint(event);
      },
    });
  }

  /** Re-evaluates and returns the active VRAM-tier local decode policy (updates semaphore cap). */
  getDecodePolicy(): SubWorkerDecodePolicy {
    const policy = resolveSubWorkerDecodePolicyImpl(this.decodePolicyOptions);
    this.decodeSemaphore.setMaxSlots(policy.maxActiveLocalDecodeSlots);
    return policy;
  }

  /** Acquires a VRAM-tier local decode slot directly (for callers coordinating local LLM decode). */
  async withLocalDecodeSlot<T>(
    fn: (signal?: AbortSignal) => Promise<T> | T,
    signal?: AbortSignal,
  ): Promise<T> {
    this.getDecodePolicy();
    const release = await this.decodeSemaphore.acquire(signal);
    try {
      const work = Promise.resolve().then(() => fn(signal));
      return signal ? await raceWithAbort(work, signal) : await work;
    } finally {
      release();
    }
  }

  /** Returns live pool telemetry and structural cap metrics. */
  getMetrics(): SubWorkerPoolMetrics {
    const decodePolicy = this.getDecodePolicy();
    return {
      activeCount: this.active.size,
      peakActiveCount: this.peakActiveCount,
      queuedCount: this.queue.length,
      completedCount: this.completedCount,
      abortedCount: this.abortedCount,
      budgetExhaustedCount: this.budgetExhaustedCount,
      rejectedCount: this.rejectedCount,
      refusedToolCallCount: this.refusedToolCallCount,
      activeChildProcesses: this.trackedProcesses.size,
      pendingCowProposals: this.cowRegistry
        .listProposals()
        .filter((p) => p.status === "pending_review").length,
      maxConcurrent: this.maxConcurrent,
      maxToolCalls: this.maxToolCalls,
      activeDecodeSlots: this.decodeSemaphore.activeSlots,
      peakDecodeSlots: this.decodeSemaphore.peakSlots,
      maxDecodeSlots: decodePolicy.maxActiveLocalDecodeSlots,
      vramTier: decodePolicy.vramTier,
      inferenceRoute: decodePolicy.inferenceRoute,
      decodeSerialized: decodePolicy.serialized,
    };
  }

  /** Subscribes to live upward taint propagation events from sub-workers; returns an unsubscribe fn. */
  addTaintListener(listener: (event: SubWorkerTaintPropagationEvent) => void): () => void {
    this.taintListeners.add(listener);
    return () => {
      this.taintListeners.delete(listener);
    };
  }

  /** Returns aggregated upward taint state for a specific parent mission or the entire pool. */
  getPropagatedTaint(parentMissionId?: string): SubWorkerTaintState {
    if (parentMissionId) {
      return this.missionTaints.get(parentMissionId) ?? createCleanSubWorkerTaint();
    }
    return this.poolTaint;
  }

  /** Submits a single bounded read-only sub-worker task through the concurrency & safety gates. */
  submit<TResult = unknown>(task: SubWorkerTask<TResult>): Promise<SubWorkerResult<TResult>> {
    const workerId = task.id?.trim() || `sw-${randomBytes(4).toString("hex")}`;
    const title = task.title.replace(/\s+/g, " ").trim().slice(0, 120) || "Read-only sub-worker";
    const normalizedTask: SubWorkerTask<TResult> = {
      ...task,
      id: workerId,
      title,
    };

    const safetyBlock = this.checkSafetyBlock();
    if (safetyBlock) {
      this.abortedCount += 1;
      return Promise.resolve(
        this.makeImmediateResult<TResult>({
          workerId,
          parentMissionId: task.parentMissionId,
          title,
          status: "aborted",
          abortReason: safetyBlock,
          maxToolCalls: clampToolBudget(task.maxToolCalls, this.maxToolCalls),
        }),
      );
    }

    if (this.active.size < this.maxConcurrent) {
      return this.launchNow(normalizedTask);
    }

    if (this.overflowPolicy === "reject" || this.queue.length >= this.maxQueueSize) {
      this.rejectedCount += 1;
      return Promise.resolve(
        this.makeImmediateResult<TResult>({
          workerId,
          parentMissionId: task.parentMissionId,
          title,
          status: "rejected",
          error: `Sub-worker concurrency cap (${this.maxConcurrent} active, ${this.queue.length}/${this.maxQueueSize} queued) reached.`,
          maxToolCalls: clampToolBudget(task.maxToolCalls, this.maxToolCalls),
        }),
      );
    }

    return new Promise<SubWorkerResult<TResult>>((resolvePromise) => {
      this.queue.push({
        workerId,
        parentMissionId: task.parentMissionId,
        title,
        task: normalizedTask as SubWorkerTask<unknown>,
        enqueuedAt: new Date().toISOString(),
        resolve: resolvePromise as (res: SubWorkerResult<unknown>) => void,
      });
    });
  }

  /** Fans out multiple bounded read-only research/triage sub-workers cleanly through the pool. */
  fanOut<TResult = unknown>(
    tasks: readonly SubWorkerTask<TResult>[],
  ): Promise<SubWorkerResult<TResult>[]> {
    return Promise.all(tasks.map((task) => this.submit(task)));
  }

  /** Exposes the CoW `build_fix` proposal registry for Workbench diff review & Owner Apply/Discard. */
  getCowRegistry(): BuildFixCowRegistry {
    return this.cowRegistry;
  }

  /** Returns active & recent confined sub-worker ledger entries (`research`/`build_fix`/`ui_verify`). */
  getWorkerLedger(limit = 32): readonly ConfinedSubWorkerLedgerEntry[] {
    return [...this.roleLedger.values()]
      .sort((a, b) => b.startedAt.localeCompare(a.startedAt))
      .slice(0, Math.max(1, limit));
  }

  /** Upserts a confined sub-worker ledger entry (used by `research`/`build_fix`/`ui_verify` runners). */
  recordWorkerLedgerEntry(entry: ConfinedSubWorkerLedgerEntry): void {
    this.roleLedger.set(entry.workerId, entry);
    if (this.roleLedger.size > 128) {
      const oldest = [...this.roleLedger.values()].sort((a, b) =>
        a.startedAt.localeCompare(b.startedAt),
      )[0];
      if (oldest) this.roleLedger.delete(oldest.workerId);
    }
  }

  /** Returns the most recent `abortAll` telemetry report, if any. */
  getLastAbortReport(): SubWorkerAbortReport | null {
    return this.lastAbortReport;
  }

  /**
   * Registers an OS child process (e.g. `bwrap`, `wasmtime`) so `< 100 ms` `abortAll()` tears
   * down its entire process group synchronously with `SIGKILL` (`0` orphan processes).
   */
  registerChildProcess(
    workerId: string,
    child: ChildProcess,
    processGroup = process.platform !== "win32",
    parentMissionId?: string,
  ): () => void {
    const id = `proc-${randomBytes(4).toString("hex")}`;
    this.trackedProcesses.set(id, { id, workerId, parentMissionId, child, processGroup });
    const cleanup = (): void => {
      this.trackedProcesses.delete(id);
    };
    child.once("exit", cleanup);
    child.once("close", cleanup);
    return cleanup;
  }

  /** Registers an active role controller in the pool's active map so `abortAll()` cancels it. */
  registerActiveController(
    workerId: string,
    title: string,
    controller: AbortController,
    parentMissionId?: string,
  ): () => void {
    this.active.set(workerId, { workerId, parentMissionId, title, controller });
    if (this.active.size > this.peakActiveCount) {
      this.peakActiveCount = this.active.size;
    }
    return () => {
      this.active.delete(workerId);
    };
  }

  /** Registers a synchronous abort hook (e.g. for WASI `CodeAct` runs) invoked on `abortAll()`. */
  registerAbortHook(
    workerId: string,
    hook: (reason: string) => void,
    parentMissionId?: string,
  ): () => void {
    const id = `hook-${randomBytes(4).toString("hex")}`;
    this.trackedAbortHooks.set(id, { id, workerId, parentMissionId, hook });
    return () => {
      this.trackedAbortHooks.delete(id);
    };
  }

  /** Propagates taint from confined roles (`research`/`build_fix`/`ui_verify`) into pool & mission taint state. */
  propagateExternalTaint(
    workerId: string,
    flags: SubWorkerTaintFlags,
    source: string,
    parentMissionId?: string,
  ): SubWorkerTaintState {
    const merged = mergeSubWorkerTaint(createCleanSubWorkerTaint(), flags, source);
    if (merged.tainted) {
      this.recordPropagatedTaint({
        workerId,
        ...(parentMissionId ? { parentMissionId } : {}),
        source,
        taint: merged,
        dreamingRecord: toDreamingEligibilityRecord(merged),
      });
    }
    return merged;
  }

  /** Synchronously aborts EVERY active and queued sub-worker, kills tracked processes, and runs abort hooks. */
  abortAll(reason = "aborted"): SubWorkerAbortReport {
    const startMs = performance.now();
    const abortedWorkerIds: string[] = [];

    let cancelledQueuedCount = 0;
    while (this.queue.length > 0) {
      const queued = this.queue.shift();
      if (!queued) break;
      cancelledQueuedCount += 1;
      this.abortedCount += 1;
      abortedWorkerIds.push(queued.workerId);
      queued.resolve(
        this.makeImmediateResult({
          workerId: queued.workerId,
          parentMissionId: queued.parentMissionId,
          title: queued.title,
          status: "aborted",
          abortReason: reason,
          maxToolCalls: clampToolBudget(queued.task.maxToolCalls, this.maxToolCalls),
        }),
      );
    }

    const activeEntries = [...this.active.values()];
    const abortErr = new SubWorkerAbortedError(reason);
    for (const entry of activeEntries) {
      abortedWorkerIds.push(entry.workerId);
      if (!entry.controller.signal.aborted) {
        entry.controller.abort(abortErr);
      }
    }

    const killedPids = this.killMatchingProcesses(() => true);
    const abortHooksInvoked = this.invokeMatchingAbortHooks(reason, () => true);

    const nowIso = new Date().toISOString();
    for (const entry of this.roleLedger.values()) {
      if (entry.status === "running") {
        this.roleLedger.set(entry.workerId, {
          ...entry,
          status: "aborted",
          summary: `Aborted (${reason})`,
          finishedAt: nowIso,
        });
      }
    }

    const elapsedMs = Math.max(0, Number((performance.now() - startMs).toFixed(2)));
    const report: SubWorkerAbortReport = {
      reason,
      abortedActiveCount: activeEntries.length,
      cancelledQueuedCount,
      abortedWorkerIds,
      killedProcessCount: killedPids.length,
      killedPids,
      abortHooksInvoked,
      elapsedMs,
    };
    this.lastAbortReport = report;
    return report;
  }

  /** Synchronously aborts all active and queued sub-workers scoped to a single parent mission ID. */
  abortForMission(parentMissionId: string, reason = "mission-cancelled"): SubWorkerAbortReport {
    const startMs = performance.now();
    const abortedWorkerIds: string[] = [];

    let cancelledQueuedCount = 0;
    for (let i = this.queue.length - 1; i >= 0; i -= 1) {
      const queued = this.queue[i];
      if (!queued || queued.parentMissionId !== parentMissionId) continue;
      this.queue.splice(i, 1);
      cancelledQueuedCount += 1;
      this.abortedCount += 1;
      abortedWorkerIds.push(queued.workerId);
      queued.resolve(
        this.makeImmediateResult({
          workerId: queued.workerId,
          parentMissionId: queued.parentMissionId,
          title: queued.title,
          status: "aborted",
          abortReason: reason,
          maxToolCalls: clampToolBudget(queued.task.maxToolCalls, this.maxToolCalls),
        }),
      );
    }

    let abortedActiveCount = 0;
    const abortErr = new SubWorkerAbortedError(reason);
    for (const entry of this.active.values()) {
      if (entry.parentMissionId !== parentMissionId) continue;
      abortedActiveCount += 1;
      abortedWorkerIds.push(entry.workerId);
      if (!entry.controller.signal.aborted) {
        entry.controller.abort(abortErr);
      }
    }

    const killedPids = this.killMatchingProcesses((p) => p.parentMissionId === parentMissionId);
    const abortHooksInvoked = this.invokeMatchingAbortHooks(
      reason,
      (h) => h.parentMissionId === parentMissionId,
    );

    const elapsedMs = Math.max(0, Number((performance.now() - startMs).toFixed(2)));
    return {
      reason,
      abortedActiveCount,
      cancelledQueuedCount,
      abortedWorkerIds,
      killedProcessCount: killedPids.length,
      killedPids,
      abortHooksInvoked,
      elapsedMs,
    };
  }

  private killMatchingProcesses(pred: (proc: TrackedChildProcessEntry) => boolean): number[] {
    const killedPids: number[] = [];
    for (const proc of [...this.trackedProcesses.values()]) {
      if (!pred(proc)) continue;
      const pid = proc.child.pid;
      if (typeof pid === "number" && pid > 0) {
        killedPids.push(pid);
        if (proc.processGroup && process.platform !== "win32") {
          try {
            process.kill(-pid, "SIGKILL");
          } catch {
            // Fall through to direct child kill.
          }
        }
        try {
          process.kill(pid, "SIGKILL");
        } catch {
          // Process already exited.
        }
      }
      try {
        proc.child.kill("SIGKILL");
      } catch {
        // Process already exited.
      }
      this.trackedProcesses.delete(proc.id);
    }
    return killedPids;
  }

  private invokeMatchingAbortHooks(
    reason: string,
    pred: (entry: TrackedAbortHookEntry) => boolean,
  ): number {
    let abortHooksInvoked = 0;
    for (const hookEntry of [...this.trackedAbortHooks.values()]) {
      if (!pred(hookEntry)) continue;
      abortHooksInvoked += 1;
      try {
        hookEntry.hook(reason);
      } catch {
        // Never allow hook failure to interrupt abort.
      }
    }
    return abortHooksInvoked;
  }

  private checkSafetyBlock(): string | null {
    const safety = this.getSafetyState?.();
    if (safety?.handsOff === true) return "handsOff";
    if (safety?.locked === true) return "vault-locked";
    return null;
  }

  private recordPropagatedTaint(event: SubWorkerTaintPropagationEvent): void {
    this.poolTaint = mergeSubWorkerTaint(this.poolTaint, event.taint, event.source);
    if (event.parentMissionId) {
      const prev = this.missionTaints.get(event.parentMissionId) ?? createCleanSubWorkerTaint();
      this.missionTaints.set(
        event.parentMissionId,
        mergeSubWorkerTaint(prev, event.taint, event.source),
      );
    }
    this.onTaintPropagated?.(event);
    for (const listener of this.taintListeners) {
      try {
        listener(event);
      } catch {
        // Listener failures must never disrupt sub-worker execution or taint latching.
      }
    }
  }

  private makeImmediateResult<TResult>(params: {
    workerId: string;
    parentMissionId?: string;
    title: string;
    status: "aborted" | "rejected";
    maxToolCalls: number;
    abortReason?: string;
    error?: string;
  }): SubWorkerResult<TResult> {
    const nowIso = new Date().toISOString();
    const cleanTaint = createCleanSubWorkerTaint();
    return {
      workerId: params.workerId,
      ...(params.parentMissionId ? { parentMissionId: params.parentMissionId } : {}),
      title: params.title,
      status: params.status,
      output: null,
      partialResult: null,
      toolCallsUsed: 0,
      maxToolCalls: params.maxToolCalls,
      budgetExhausted: false,
      aborted: params.status === "aborted",
      ...(params.abortReason ? { abortReason: params.abortReason } : {}),
      ...(params.error ? { error: params.error } : {}),
      toolHistory: [],
      refusedToolCalls: [],
      taint: cleanTaint,
      dreamingRecord: toDreamingEligibilityRecord(cleanTaint),
      startedAt: nowIso,
      finishedAt: nowIso,
      durationMs: 0,
    };
  }

  private launchNow<TResult>(task: SubWorkerTask<TResult>): Promise<SubWorkerResult<TResult>> {
    this.getDecodePolicy();
    const workerId = task.id ?? `sw-${randomBytes(4).toString("hex")}`;
    const controller = new AbortController();
    this.active.set(workerId, {
      workerId,
      parentMissionId: task.parentMissionId,
      title: task.title,
      controller,
    });
    if (this.active.size > this.peakActiveCount) {
      this.peakActiveCount = this.active.size;
    }

    return this.runner.run(task, controller).then((result) => {
      this.active.delete(workerId);
      this.refusedToolCallCount += result.refusedToolCalls.length;
      if (result.status === "aborted") {
        this.abortedCount += 1;
      } else if (result.status === "budget_exhausted") {
        this.budgetExhaustedCount += 1;
        this.completedCount += 1;
      } else {
        this.completedCount += 1;
      }
      if (result.taint.tainted) {
        this.poolTaint = mergeSubWorkerTaint(this.poolTaint, result.taint);
        if (result.parentMissionId) {
          const prev = this.missionTaints.get(result.parentMissionId) ?? createCleanSubWorkerTaint();
          this.missionTaints.set(
            result.parentMissionId,
            mergeSubWorkerTaint(prev, result.taint),
          );
        }
      }
      this.drainQueue();
      return result;
    });
  }

  private drainQueue(): void {
    while (this.active.size < this.maxConcurrent && this.queue.length > 0) {
      const next = this.queue.shift();
      if (!next) break;
      const safetyBlock = this.checkSafetyBlock();
      if (safetyBlock) {
        this.abortedCount += 1;
        next.resolve(
          this.makeImmediateResult({
            workerId: next.workerId,
            parentMissionId: next.parentMissionId,
            title: next.title,
            status: "aborted",
            abortReason: safetyBlock,
            maxToolCalls: clampToolBudget(next.task.maxToolCalls, this.maxToolCalls),
          }),
        );
        continue;
      }
      void this.launchNow(next.task).then(next.resolve);
    }
  }
}

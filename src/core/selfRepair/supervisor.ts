/**
 * The repair supervisor: runs a job against one broken part. It tries that part's fixed fixes,
 * proves each with a harmless check, writes every attempt to the journal before it runs, and gives
 * up after a limit. No model is in the loop.
 */
import { randomUUID } from "node:crypto";
import type {
  RepairChangedEvent,
  RepairPhase,
  RepairTargetKind,
} from "../../shared/repairEvents.ts";
import type { RepairClock } from "./clock.ts";
import type {
  AttemptResult,
  JobOutcome,
  RepairAttempt,
  RepairJob,
  RepairJournal,
} from "./journal.ts";
import { targetKey, type TargetId } from "./labels.ts";
import type { ErrorClass, FailureSignature } from "./signature.ts";

export type RepairJournalLike = Pick<RepairJournal, "append" | "whenSaved" | "fixStats" | "barred">;

export type ProbeResult =
  | { state: "ok" }
  | { state: "off" }
  | { state: "blocked"; why: string }
  | { state: "busy" }
  | { state: "broken"; errorClass: ErrorClass; detail?: string };

export interface RepairFix {
  id: string;
  gpu: boolean;
  restartType: boolean;
  workaround?: boolean;
  run(signal: AbortSignal): Promise<void>;
}

export interface RepairTarget {
  id: TargetId;
  probe(): Promise<ProbeResult>;
  fixes(): readonly RepairFix[];
  verify(signal: AbortSignal): Promise<{ ok: boolean; what: string; detail?: string }>;
  verifyUsesGpu: boolean;
  verifyTimeoutMs: number;
  inUse?(): boolean;
  voiceOrHearing?: boolean;
}

export type SupervisorOptions = {
  host: "daemon" | "desktop";
  journal: RepairJournalLike;
  clock: RepairClock;
  maxAttempts: () => number | Promise<number>;
  gpuFree: () => boolean | Promise<boolean>;
  isHeld?: () => boolean;
  isSpeakerPaused?: () => boolean;
  safeMode?: () => boolean | Promise<boolean>;
  onOutcome?: (job: RepairJob) => void;
};

const MIN_ATTEMPTS = 3;
const MAX_ATTEMPTS = 20;
const DEFAULT_ATTEMPTS = 10;
/** Waits before the 1st, 2nd, ... repeat; every repeat after the last keeps the last wait. */
const REPEAT_WAITS_MS: readonly number[] = [10_000, 30_000, 60_000, 120_000, 300_000];

type FixStat = { verified: number; failedInARow: number };
type Step = { fix: RepairFix; waitMs: number };
type VerifyResult = { ok: boolean; what: string; detail?: string };
type Raced<T> = { aborted: true } | { aborted: false; value: T };
type RunningJob = { controller: AbortController; promise: Promise<JobOutcome> };

/** Settles with the promise, or at once when the signal aborts, without ever awaiting the promise. */
function raceAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<Raced<T>> {
  return new Promise<Raced<T>>((resolve, reject) => {
    if (signal.aborted) {
      resolve({ aborted: true });
      return;
    }
    const onAbort = (): void => resolve({ aborted: true });
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve({ aborted: false, value });
      },
      (error: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export class RepairSupervisor {
  private readonly targets = new Map<string, RepairTarget>();
  private readonly running = new Map<string, RunningJob>();
  private readonly listeners = new Set<(e: RepairChangedEvent) => void>();
  private stopped = false;
  private lastLimit = DEFAULT_ATTEMPTS;

  private readonly opts: SupervisorOptions;

  constructor(opts: SupervisorOptions) {
    this.opts = opts;
  }

  addTarget(t: RepairTarget): void {
    this.targets.set(targetKey(t.id), t);
  }

  removeTarget(key: string): void {
    this.targets.delete(key);
    this.running.get(key)?.controller.abort();
  }

  on(listener: (e: RepairChangedEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  runJob(key: string, signature: FailureSignature, hintKind: string): Promise<JobOutcome> {
    const target = this.targets.get(key);
    if (target === undefined) throw new Error(`unknown repair target: ${key}`);
    if (this.stopped) return Promise.resolve("cancelled");
    const existing = this.running.get(key);
    if (existing !== undefined) return existing.promise;
    const controller = new AbortController();
    const promise = this.execute(target, controller.signal, signature, hintKind).finally(() => {
      if (this.running.get(key)?.controller === controller) this.running.delete(key);
    });
    this.running.set(key, { controller, promise });
    return promise;
  }

  async stop(): Promise<void> {
    this.stopped = true;
    const jobs = [...this.running.values()];
    for (const job of jobs) job.controller.abort();
    await Promise.allSettled(jobs.map((job) => job.promise));
    try {
      await this.opts.journal.append({
        t: "host-stop",
        host: this.opts.host,
        at: this.opts.clock.now(),
      });
    } catch {
      // A failed write must not stop the flush below or the shutdown.
    } finally {
      try {
        await this.opts.journal.whenSaved();
      } catch {
        // Nothing more can be done about a journal that will not save.
      }
    }
  }

  private emit(event: RepairChangedEvent): void {
    for (const listener of [...this.listeners]) {
      try {
        listener(event);
      } catch {
        // A broken listener must not stop a repair.
      }
    }
  }

  /** The clamped limit. A failed read (the desktop asks the daemon) keeps the last good value. */
  private async limit(): Promise<number> {
    try {
      const raw = Math.floor(Number(await this.opts.maxAttempts()));
      const n = Number.isFinite(raw) ? raw : MIN_ATTEMPTS;
      this.lastLimit = Math.min(MAX_ATTEMPTS, Math.max(MIN_ATTEMPTS, n));
    } catch {
      // Keep the last good value.
    }
    return this.lastLimit;
  }

  /** Where a gate (GPU free, held, safe mode) can wait before a step. None are applied yet. */
  private beforeStep(): Promise<void> {
    // Intentionally empty: later gates plug in here (they will take the job's signal).
    return Promise.resolve();
  }

  /** The learned best fix, then the ladder, then restart-type fixes again with growing waits. */
  private async plan(
    target: RepairTarget,
    signature: FailureSignature,
  ): Promise<(index: number) => Step | undefined> {
    // Unknown history (a failed read) is not an error: run the plain ladder.
    const [stats, barred] = await Promise.all([
      this.opts.journal.fixStats(signature).catch(() => new Map<string, FixStat>()),
      this.opts.journal.barred(signature).catch(() => new Set<string>()),
    ]);
    const ladder = target.fixes().filter((f) => !barred.has(f.id));
    let learned: RepairFix | undefined;
    let bestVerified = 0;
    for (const fix of ladder) {
      const s = stats.get(fix.id);
      if (s !== undefined && s.failedInARow === 0 && s.verified > bestVerified) {
        learned = fix;
        bestVerified = s.verified;
      }
    }
    const firstPass =
      learned === undefined ? ladder : [learned, ...ladder.filter((f) => f !== learned)];
    const repeats = ladder.filter((f) => f.restartType && f.workaround !== true);
    return (index) => {
      const first = firstPass[index];
      if (first !== undefined) return { fix: first, waitMs: 0 };
      const r = index - firstPass.length;
      const fix = repeats[r % Math.max(1, repeats.length)];
      if (fix === undefined) return undefined;
      return { fix, waitMs: REPEAT_WAITS_MS[Math.min(r, REPEAT_WAITS_MS.length - 1)] ?? 0 };
    };
  }

  private async execute(
    target: RepairTarget,
    signal: AbortSignal,
    signature: FailureSignature,
    hintKind: string,
  ): Promise<JobOutcome> {
    const { journal, clock, host } = this.opts;
    const kind: RepairTargetKind = target.id.kind;
    const job: RepairJob = {
      id: randomUUID(),
      target: targetKey(target.id),
      signature,
      hintKind,
      host,
      startedAt: clock.now(),
      endedAt: null,
      attempts: [],
      outcome: null,
      fixThatWorked: null,
    };
    // Uses the last good limit, never a fresh (possibly remote, possibly failing) read.
    const event = (phase: RepairPhase, attempt: number): void => {
      this.emit({ jobId: job.id, kind, phase, attempt, maxAttempts: this.lastLimit });
    };

    let started = false;
    /** Never throws: the outcome event and `onOutcome` must go out whatever the journal does. */
    const finish = async (
      outcome: JobOutcome,
      fixId: string | null,
      detail?: string,
    ): Promise<JobOutcome> => {
      job.outcome = outcome;
      job.fixThatWorked = fixId;
      job.endedAt = clock.now();
      if (detail !== undefined) job.detail = detail;
      if (started) {
        try {
          await journal.append({
            t: "job-end",
            jobId: job.id,
            outcome,
            fixThatWorked: fixId,
            ...(detail === undefined ? {} : { detail }),
            at: job.endedAt,
          });
        } catch {
          // Best effort: the outcome still has to reach the event and `onOutcome`.
        }
      }
      event(outcome, job.attempts.length);
      try {
        this.opts.onOutcome?.(job);
      } catch {
        // A broken outcome handler must not affect the job.
      }
      return outcome;
    };

    try {
      await journal.append({
        t: "job-start",
        jobId: job.id,
        target: job.target,
        signature,
        hintKind,
        host,
        at: job.startedAt,
      });
    } catch (error) {
      return finish(signal.aborted ? "cancelled" : "gave_up", null, messageOf(error));
    }
    started = true;

    try {
      await this.limit();
      event("started", 0);
      const stepAt = await this.plan(target, signature);
      let n = 0;
      for (;;) {
        if (signal.aborted) return await finish("cancelled", null);
        if (n >= (await this.limit())) return await finish("gave_up", null);
        const step = stepAt(n);
        if (step === undefined) return await finish("gave_up", null);
        await this.beforeStep();
        if (step.waitMs > 0) await clock.sleep(step.waitMs, signal);
        if (signal.aborted) return await finish("cancelled", null);
        n += 1;
        const attempt = await this.attempt(target, job, n, step, signal, event);
        if (attempt === "cancelled") return await finish("cancelled", null);
        if (attempt === "verified") {
          return await finish(
            step.fix.workaround === true ? "worked_around" : "fixed",
            step.fix.id,
          );
        }
      }
    } catch (error) {
      // A stop or a removed part wins over a failed write: it must never read as a give-up.
      return finish(signal.aborted ? "cancelled" : "gave_up", null, messageOf(error));
    }
  }

  private async attempt(
    target: RepairTarget,
    job: RepairJob,
    n: number,
    step: Step,
    signal: AbortSignal,
    event: (phase: RepairPhase, attempt: number) => void,
  ): Promise<"verified" | "failed" | "cancelled"> {
    const { journal, clock } = this.opts;
    const record: RepairAttempt = {
      n,
      fix: step.fix.id,
      waitMs: step.waitMs,
      startedAt: clock.now(),
      endedAt: null,
      result: null,
      verify: null,
    };
    job.attempts.push(record);
    event("attempt", n);
    // Write-ahead: the fix must not run until this is on record.
    await journal.append({
      t: "attempt-start",
      jobId: job.id,
      n,
      fix: step.fix.id,
      waitMs: step.waitMs,
      at: record.startedAt,
    });

    const end = async (result: AttemptResult, verify: RepairAttempt["verify"]): Promise<void> => {
      record.result = result;
      record.verify = verify;
      record.endedAt = clock.now();
      await journal.append({
        t: "attempt-end",
        jobId: job.id,
        n,
        result,
        verify,
        at: record.endedAt,
      });
    };

    if (signal.aborted) {
      await end("interrupted", null);
      return "cancelled";
    }
    try {
      const ran = await raceAbort((async () => step.fix.run(signal))(), signal);
      if (ran.aborted) {
        await end("interrupted", null);
        return "cancelled";
      }
    } catch {
      if (signal.aborted) {
        await end("interrupted", null);
        return "cancelled";
      }
      await end("failed", null);
      return "failed";
    }

    const verifyCtl = new AbortController();
    const timerCtl = new AbortController();
    const link = (): void => {
      verifyCtl.abort();
      timerCtl.abort();
    };
    signal.addEventListener("abort", link, { once: true });
    const verifyPromise: Promise<VerifyResult> = (async () =>
      target.verify(verifyCtl.signal))().catch((error: unknown): VerifyResult => ({
      ok: false,
      what: "verify threw",
      detail: messageOf(error),
    }));
    try {
      const winner = await Promise.race([
        verifyPromise.then((value) => ({ timedOut: false as const, value })),
        clock
          .sleep(target.verifyTimeoutMs, timerCtl.signal)
          .then(() => ({ timedOut: true as const })),
      ]);
      timerCtl.abort();
      if (signal.aborted) {
        await end("interrupted", null);
        return "cancelled";
      }
      if (winner.timedOut) {
        verifyCtl.abort();
        // The next step waits for the timed-out check to let go (a stop does not).
        await raceAbort(verifyPromise, signal);
        if (signal.aborted) {
          await end("interrupted", null);
          return "cancelled";
        }
        await end("failed", null);
        return "failed";
      }
      const v = winner.value;
      const verify = v.detail === undefined ? { what: v.what, ok: v.ok } : { ...v };
      await end(v.ok ? "verified" : "failed", verify);
      return v.ok ? "verified" : "failed";
    } finally {
      signal.removeEventListener("abort", link);
    }
  }
}

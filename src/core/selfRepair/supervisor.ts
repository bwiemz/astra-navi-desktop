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
import { AsyncMutex, waitUntil } from "./gates.ts";
import type {
  AttemptResult,
  CarriedRun,
  JobOutcome,
  RepairAttempt,
  RepairJob,
  RepairJournal,
} from "./journal.ts";
import { targetKey, type TargetId } from "./labels.ts";
import { targetForTool, type ErrorClass, type FailureSignature } from "./signature.ts";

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
  /**
   * Why the part must not be repaired now, after a choice of his made during the job (a download
   * he paused), or null. Read before each try: the job then ends as stopped, with no report.
   */
  standDown?(): string | null;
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

/** What may start a repair. It carries a kind and a name, never a message, argument or result. */
export type RepairHint = {
  kind:
    | "tool-failed"
    | "turn-error"
    | "voice-error"
    | "hearing-error"
    | "saved-task-failed"
    | "own-code";
  tool?: string;
  target?: TargetId;
  /** A fixed class, never text. */
  errorClass?: ErrorClass;
  codeSuspect?: { errorClass: ErrorClass; topFrame: string; message?: string };
};

/** What her brain is handed (Task 10): hints in, and the fixed words it may add to a reply. */
export interface RepairHintSink {
  hint(h: RepairHint): void;
  /** The one pending repair aside for her next reply, given out once; null when there is none. */
  takeFixedAside(): string | null;
  /** The repairs of the last day, in one line for `self_check`; null when there were none. */
  selfCheckLine(): { ok: boolean; detail: string } | null;
  /**
   * A reply her own brain wrote worked, so a turn error kept from before is stale. Not a hint
   * kind: it starts nothing, and the supervisor never sees it.
   */
  turnOk(): void;
}

/** A gate re-checks this often. */
export const GATE_RECHECK_MS = 5_000;
const MIN_POLL_MS = 1_000;
const GIVE_UP_LIFTS_MS = 6 * 3_600_000;
const QUIET_WINDOW_MS = 24 * 3_600_000;
const FLAP_WINDOW_MS = 10 * 60_000;
const OWN_CODE_ONCE_MS = 24 * 3_600_000;
const SAFE_MODE_NOTE = "Repairs are paused in safe mode.";
const KEPT_JOBS = 200;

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
/** Holds the GPU lock (if the step needs it) until the step's own promise settles. */
type Lease = { release(): void; handedOff: boolean };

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
  private readonly stopCtl = new AbortController();
  private readonly gpu = new AsyncMutex();
  private polling: Promise<void> | null = null;
  /** Ends the current poll loop without stopping the supervisor (see `stopPolling`). */
  private pollCtl: AbortController | null = null;
  /** Targets with a probe in flight or waiting on a gate. */
  private readonly probing = new Set<string>();
  /** Key -> when the last give-up happened; lifts after 6 h, a retry or a restart. */
  private readonly givenUp = new Map<string, number>();
  private readonly lastGaveUp = new Map<string, number>();
  /** Key -> when he cancelled its job; latches like a give-up but is never reported. */
  private readonly cancelLatch = new Map<string, number>();
  /** Targets whose one safe-mode job is already recorded; cleared when safe mode reads off. */
  private readonly safeLatched = new Set<string>();
  private lastSafe: boolean | null = null;
  /** Key -> when its job last ended fixed, and the run of fixes so far (tries, fixes, start). */
  private readonly lastFixed = new Map<string, CarriedRun & { at: number }>();
  private readonly ownCodeSeen = new Map<string, number>();
  private readonly jobs: RepairJob[] = [];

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

  /** A failure hint. A probe confirms it; nothing here throws. */
  hint(h: RepairHint): void {
    try {
      if (this.stopped) return;
      void this.handleHint(h).catch(() => undefined);
    } catch {
      // A hint must never break the caller.
    }
  }

  startPolling(intervalMs = 60_000): void {
    if (this.polling !== null || this.stopped) return;
    const every = Math.max(MIN_POLL_MS, intervalMs);
    const ctl = new AbortController();
    this.pollCtl = ctl;
    this.polling = this.pollLoop(every, AbortSignal.any([this.stopCtl.signal, ctl.signal]));
  }

  /** Ends the poll at once; `startPolling` starts it again. Running jobs and hints carry on. */
  stopPolling(): void {
    this.pollCtl?.abort();
    this.pollCtl = null;
    this.polling = null;
  }

  /** Lifts the give-up for a target, then probes it at once. */
  retry(key: string): void {
    this.givenUp.delete(key);
    this.cancelLatch.delete(key);
    this.safeLatched.delete(key);
    this.lastGaveUp.delete(key);
    this.lastFixed.delete(key);
    void (async () => {
      try {
        await this.opts.journal.append({ t: "retry", target: key, at: this.opts.clock.now() });
      } catch {
        // Best effort: his "try again" still tries.
      }
      await this.probeAndStart(key, "retry");
    })().catch(() => undefined);
  }

  cancel(key: string): void {
    const job = this.running.get(key);
    if (job === undefined) return;
    this.cancelLatch.set(key, this.opts.clock.now());
    job.controller.abort();
  }

  state(): { jobs: RepairJob[]; givenUp: string[] } {
    return {
      jobs: [...this.jobs].reverse().map((j) => ({ ...j, attempts: [...j.attempts] })),
      givenUp: [...this.givenUp.keys()].filter((k) => this.latched(this.givenUp, k)),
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
    this.stopCtl.abort();
    const jobs = [...this.running.values()];
    for (const job of jobs) job.controller.abort();
    await Promise.allSettled([...jobs.map((job) => job.promise), this.polling]);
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

  private async handleHint(h: RepairHint): Promise<void> {
    const host = this.opts.host;
    switch (h.kind) {
      case "turn-error":
        return this.probeAndStart("brain", h.kind);
      case "voice-error":
      case "hearing-error":
        return this.probeAndStart(
          targetKey({ kind: h.kind === "voice-error" ? "voice" : "hearing", host }),
          h.kind,
        );
      case "saved-task-failed":
        return this.pollOnce(h.kind);
      case "tool-failed":
      case "own-code": {
        const id = h.target ?? (h.tool === undefined ? null : targetForTool(h.tool));
        if (id !== null) return this.probeAndStart(targetKey(id), h.kind);
        if (h.kind === "own-code") await this.recordOwnCode(h);
        return;
      }
    }
  }

  private isGivenUp(key: string): boolean {
    return this.latched(this.givenUp, key) || this.latched(this.cancelLatch, key);
  }

  private latched(map: Map<string, number>, key: string): boolean {
    const at = map.get(key);
    if (at === undefined) return false;
    if (this.opts.clock.now() - at >= GIVE_UP_LIFTS_MS) {
      map.delete(key);
      return false;
    }
    return true;
  }

  private isHeldNow(): boolean {
    return (this.opts.isHeld?.() ?? false) || (this.opts.isSpeakerPaused?.() ?? false);
  }

  private pollOnce(hintKind: string): void {
    for (const key of [...this.targets.keys()]) {
      void this.probeAndStart(key, hintKind).catch(() => undefined);
    }
  }

  private async pollLoop(everyMs: number, signal: AbortSignal): Promise<void> {
    while (!this.stopped && !signal.aborted) {
      await this.opts.clock.sleep(everyMs, signal);
      if (this.stopped || signal.aborted) break;
      this.pollOnce("poll");
    }
  }

  /** Probes one target (waiting out a hold first) and starts a job only for `broken`. */
  private async probeAndStart(key: string, hintKind: string): Promise<void> {
    if (this.stopped || this.running.has(key) || this.probing.has(key) || this.isGivenUp(key)) {
      return;
    }
    const target = this.targets.get(key);
    if (target === undefined) return;
    this.probing.add(key);
    try {
      const safe = await this.readSafeMode(this.stopCtl.signal);
      if (safe === null) return;
      if (!safe) this.safeLatched.delete(key);
      else if (this.safeLatched.has(key)) return;
      if (target.voiceOrHearing === true) {
        const clear = await waitUntil(
          () => !this.isHeldNow(),
          this.opts.clock,
          this.stopCtl.signal,
          GATE_RECHECK_MS,
        );
        if (!clear) return;
      }
      let result: ProbeResult;
      try {
        result = await target.probe();
      } catch {
        return;
      }
      if (result.state !== "broken") return;
      if (
        this.stopped ||
        this.targets.get(key) !== target ||
        this.running.has(key) ||
        this.isGivenUp(key)
      ) {
        return;
      }
      // In safe mode the job records one cancelled note, then the target waits for safe mode to end.
      if (safe) this.safeLatched.add(key);
      void this.runJob(key, { target: key, errorClass: result.errorClass }, hintKind);
    } catch {
      // A probe or a start that fails counts as nothing.
    } finally {
      this.probing.delete(key);
    }
  }

  /** A failure in her own code: no fix exists, so say so once a day per tool. */
  private async recordOwnCode(h: RepairHint): Promise<void> {
    const { tool, codeSuspect } = h;
    if (tool === undefined || codeSuspect === undefined) return;
    const { clock, journal, host } = this.opts;
    const now = clock.now();
    const seen = this.ownCodeSeen.get(tool);
    if (seen !== undefined && now - seen < OWN_CODE_ONCE_MS) return;
    this.ownCodeSeen.set(tool, now);
    const key = `tool:${tool}`;
    const signature: FailureSignature = { target: key, errorClass: codeSuspect.errorClass };
    const suspect = { errorClass: codeSuspect.errorClass, topFrame: codeSuspect.topFrame };
    const job: RepairJob = {
      id: randomUUID(),
      target: key,
      signature,
      hintKind: "own-code",
      host,
      startedAt: now,
      endedAt: now,
      attempts: [],
      outcome: "needs_code_fix",
      fixThatWorked: null,
      codeSuspect: suspect,
      ...(codeSuspect.message === undefined ? {} : { detail: codeSuspect.message }),
    };
    this.remember(job);
    try {
      await journal.append({
        t: "job-start",
        jobId: job.id,
        target: key,
        signature,
        hintKind: "own-code",
        host,
        at: now,
      });
      await journal.append({
        t: "job-end",
        jobId: job.id,
        outcome: "needs_code_fix",
        fixThatWorked: null,
        codeSuspect: suspect,
        ...(job.detail === undefined ? {} : { detail: job.detail }),
        at: now,
      });
    } catch {
      // Best effort: the event and the outcome still go out.
    }
    this.emit({
      jobId: job.id,
      kind: "own-tool",
      phase: "needs_code_fix",
      attempt: 0,
      maxAttempts: this.lastLimit,
    });
    try {
      this.opts.onOutcome?.(job);
    } catch {
      // A broken outcome handler must not affect anything.
    }
  }

  private remember(job: RepairJob): void {
    this.jobs.push(job);
    // The cap is for ended jobs only: a running job is always listed.
    while (this.jobs.length > KEPT_JOBS) {
      const oldest = this.jobs.findIndex((j) => j.outcome !== null);
      if (oldest < 0) break;
      this.jobs.splice(oldest, 1);
    }
  }

  /**
   * Safe mode, read with the last good value as the fallback when the read fails (the desktop asks
   * the daemon). With no good value yet it waits and re-reads. Null means the signal aborted.
   */
  private async readSafeMode(signal: AbortSignal): Promise<boolean | null> {
    const read = this.opts.safeMode;
    if (read === undefined) return false;
    for (;;) {
      if (signal.aborted) return null;
      try {
        this.lastSafe = (await read()) === true;
      } catch {
        // Keep the last good value.
      }
      if (this.lastSafe !== null) return this.lastSafe;
      await this.opts.clock.sleep(GATE_RECHECK_MS, signal);
    }
  }

  /**
   * The gates before a step: hold (voice and hearing), in use (a fix only), then the one host-wide
   * GPU lock and a free GPU. Waiting is never an attempt. Null means the job's signal aborted.
   */
  private async enter(
    target: RepairTarget,
    signal: AbortSignal,
    step: { gpu: boolean; checkInUse: boolean },
  ): Promise<Lease | null> {
    const { clock } = this.opts;
    // One predicate, re-checked together, so a hold or a use that starts during a long GPU wait
    // still stops the step.
    const ready = async (): Promise<boolean> => {
      if (target.voiceOrHearing === true && this.isHeldNow()) return false;
      if (step.checkInUse && target.inUse?.() === true) return false;
      return step.gpu ? await this.opts.gpuFree() : true;
    };
    if (!step.gpu) {
      if (!(await waitUntil(ready, clock, signal, GATE_RECHECK_MS))) return null;
      return { release: () => undefined, handedOff: false };
    }
    const release = await this.gpu.acquire(signal);
    if (release === null) return null;
    if (!(await waitUntil(ready, clock, signal, GATE_RECHECK_MS))) {
      release();
      return null;
    }
    return { release, handedOff: false };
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
    const key = targetKey(target.id);
    // A break soon after a fix is the same trouble coming back: its attempts keep counting, and
    // the report speaks for the whole run (R-M, I2).
    const prior = this.lastFixed.get(key);
    this.lastFixed.delete(key);
    const carried: CarriedRun | undefined =
      prior !== undefined && clock.now() - prior.at <= FLAP_WINDOW_MS
        ? { attempts: prior.attempts, fixes: prior.fixes, since: prior.since }
        : undefined;
    const base = carried?.attempts ?? 0;
    const job: RepairJob = {
      id: randomUUID(),
      target: key,
      signature,
      hintKind,
      host,
      startedAt: clock.now(),
      endedAt: null,
      attempts: [],
      outcome: null,
      fixThatWorked: null,
      ...(carried === undefined ? {} : { carried }),
    };
    this.remember(job);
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
      if (outcome === "gave_up") {
        const before = this.lastGaveUp.get(key);
        if (before !== undefined && job.endedAt - before <= QUIET_WINDOW_MS) job.quiet = true;
        this.lastGaveUp.set(key, job.endedAt);
        this.givenUp.set(key, job.endedAt);
      } else if (outcome === "fixed" || outcome === "worked_around") {
        this.lastFixed.set(key, {
          at: job.endedAt,
          attempts: base + job.attempts.length,
          fixes: (carried?.fixes ?? 0) + 1,
          since: carried?.since ?? job.startedAt,
        });
      }
      if (started) {
        try {
          await journal.append({
            t: "job-end",
            jobId: job.id,
            outcome,
            fixThatWorked: fixId,
            ...(detail === undefined ? {} : { detail }),
            ...(job.quiet === true ? { quiet: true } : {}),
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
        ...(carried === undefined ? {} : { carried }),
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
      let done = 0;
      for (;;) {
        if (signal.aborted) return await finish("cancelled", null);
        if (base + done >= (await this.limit())) return await finish("gave_up", null);
        const step = stepAt(done);
        if (step === undefined) return await finish("gave_up", null);
        await clock.sleep(step.waitMs, signal);
        if (signal.aborted) return await finish("cancelled", null);
        // After the wait, so a gate passed before a long wait is never stale.
        const lease = await this.enter(target, signal, { gpu: step.fix.gpu, checkInUse: true });
        if (lease === null) return await finish("cancelled", null);
        try {
          // The limit may have been lowered during the wait.
          if (base + done >= (await this.limit())) return await finish("gave_up", null);
          const safe = await this.readSafeMode(signal);
          if (safe === null) return await finish("cancelled", null);
          if (safe) return await finish("cancelled", null, SAFE_MODE_NOTE);
          if (signal.aborted) return await finish("cancelled", null);
          const why = target.standDown?.() ?? null;
          if (why !== null) return await finish("cancelled", null, why);
          done += 1;
          const attempt = await this.attempt(target, job, base + done, step, signal, event, lease);
          if (attempt === "cancelled") return await finish("cancelled", null);
          if (attempt === "verified") {
            return await finish(
              step.fix.workaround === true ? "worked_around" : "fixed",
              step.fix.id,
            );
          }
        } finally {
          if (!lease.handedOff) lease.release();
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
    lease: Lease,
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
      const runPromise = (async () => step.fix.run(signal))();
      // The GPU lock goes back only when the fix itself has let go, aborted or not.
      lease.handedOff = true;
      const free = (): void => lease.release();
      runPromise.then(free, free);
      const ran = await raceAbort(runPromise, signal);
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

    const verifyLease = await this.enter(target, signal, {
      gpu: target.verifyUsesGpu,
      checkInUse: false,
    });
    if (verifyLease === null) {
      await end("interrupted", null);
      return "cancelled";
    }
    const verifyCtl = new AbortController();
    const timerCtl = new AbortController();
    const link = (): void => {
      verifyCtl.abort();
      timerCtl.abort();
    };
    signal.addEventListener("abort", link, { once: true });
    // Checked in the same tick as the link is added, so no stop can slip between them.
    if (signal.aborted) {
      signal.removeEventListener("abort", link);
      verifyLease.release();
      await end("interrupted", null);
      return "cancelled";
    }
    const verifyPromise: Promise<VerifyResult> = (async () =>
      target.verify(verifyCtl.signal))().catch((error: unknown): VerifyResult => ({
      ok: false,
      what: "verify threw",
      detail: messageOf(error),
    }));
    // Never settles with an error, so the GPU lock always goes back.
    void verifyPromise.then(() => verifyLease.release());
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

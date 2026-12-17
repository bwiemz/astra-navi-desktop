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
import type { RepairChatControl } from "./chatControl.ts";
import type { RepairClock } from "./clock.ts";
import { AsyncMutex, waitUntil } from "./gates.ts";
import {
  isRepairHistoryUnreadable,
  type AttemptResult,
  type CarriedRun,
  type JobOutcome,
  type RepairAttempt,
  type RepairJob,
  type RepairJournal,
} from "./journal.ts";
import { targetKey, type TargetId } from "./labels.ts";
import {
  targetForTool,
  type ErrorClass,
  type ErrorName,
  type FailureSignature,
  type RawFrame,
} from "./signature.ts";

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
  /** The step's own limit; left out, `FIX_TIMEOUT_MS`. */
  timeoutMs?: number;
  /**
   * `gates` re-reads the hold, the graphics card and safe mode: a fix that waits inside its own
   * run asks it before acting, and throws `RepairStepSkipped` when it says no.
   */
  run(signal: AbortSignal, gates?: () => Promise<boolean>): Promise<void>;
}

/**
 * Thrown by a fix that did nothing because the moment passed while it waited: a hold, a game or
 * safe mode began, or the part stayed in use. The try is recorded as skipped, is not counted,
 * and runs again once the supervisor's own gates allow it (spec §5.3: a skip is not an attempt).
 * A step skipped again and again for longer than its part's in-use cap is counted after all, as
 * a failed try with `HELD_BACK_NOTE`, so every ladder ends and reports.
 */
export class RepairStepSkipped extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RepairStepSkipped";
  }
}

export interface RepairTarget {
  id: TargetId;
  probe(): Promise<ProbeResult>;
  fixes(): readonly RepairFix[];
  verify(signal: AbortSignal): Promise<{ ok: boolean; what: string; detail?: string }>;
  verifyUsesGpu: boolean;
  verifyTimeoutMs: number;
  inUse?(): boolean;
  /**
   * The longest one use may last before it reads as a flag stuck on; left out,
   * `IN_USE_WAIT_CAP_MS`. A part whose ordinary use runs longer (a turn of her brain) says so.
   */
  inUseCapMs?: number;
  voiceOrHearing?: boolean;
  /**
   * Why the part must not be repaired now, after a choice of his made during the job (a download
   * he paused) or proof it works since the job began at `since` (a good turn of her brain), or
   * null. Read before each try: the job then ends as stopped, with no report.
   */
  standDown?(since?: number): string | null;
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
  /** Turns a fault's raw frames into `src/` positions; null when the top one will not translate. */
  translateFault?: (frames: {
    top: RawFrame;
    callers: RawFrame[];
  }) => { topFrame: string; callers: string[] } | null;
};

/** A job from the journal, as far as the quiet rule reads it (`seedGiveUps`). */
export type PastJob = {
  target: string;
  host: string;
  outcome: string | null;
  endedAt: number | null;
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
  codeSuspect?: {
    errorClass: ErrorClass;
    topFrame: string;
    message?: string;
    errorName?: ErrorName;
    callers?: string[];
    /** The raw frames, for translation; never journaled. */
    frames?: { top: RawFrame; callers: RawFrame[] };
  };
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
  /**
   * G24: what her chat may do about her repairs (`repair_part`), while the host runs. Left out,
   * the tool is not offered.
   */
  control?: RepairChatControl;
}

/** A gate re-checks this often. */
export const GATE_RECHECK_MS = 5_000;
const MIN_POLL_MS = 1_000;
export const GIVE_UP_LIFTS_MS = 6 * 3_600_000;
const QUIET_WINDOW_MS = 24 * 3_600_000;
const FLAP_WINDOW_MS = 10 * 60_000;
const OWN_CODE_ONCE_MS = 24 * 3_600_000;
const SAFE_MODE_NOTE = "Repairs are paused in safe mode.";
/** Why a ladder ran out sooner (Minor 5): its GPU fixes were left out. */
export const GPU_BARRED_NOTE =
  "Her repair log could not be read, so no fix that uses the graphics card was tried.";
/**
 * Why a ladder ran out sooner when the log never answered (NB4): its GPU fixes were left out of
 * this job only. Not the log's fault, so not its wording.
 */
export const GPU_UNKNOWN_NOTE =
  "Which fixes are safe could not be checked just then, so no fix that uses the graphics card was tried this time.";
/**
 * How long a job asks again for its history when the answer did not come (NB4): a minute, as
 * long as any check gets. The desktop's link to the daemon is back well within it after a blip;
 * past it the job goes on without its GPU fixes rather than wait for ever.
 */
const HISTORY_RETRY_MS = 60_000;
const KEPT_JOBS = 200;
/**
 * A fix step's limit (I5): twice the longest wait the spec puts between tries (5 min). A restart
 * takes 20-40 s (spec §5.3), and even a step that waits out rebuild-later's 30 s and a capped
 * quiet wait (5 min) ends well inside it, so a step past it is stuck, not slow.
 */
export const FIX_TIMEOUT_MS = 10 * 60_000;
/**
 * How long a step past its limit gets to let go before the job stops waiting for it: the minute
 * every target gives its check. Until then no next step starts over it (spec §5.3).
 */
export const STUCK_SETTLE_MS = 60_000;
/**
 * The longest a fix waits for its part to fall quiet (I5): the longest wait the spec puts between
 * tries. A part in use that long while broken is a stuck flag far more often than him.
 */
export const IN_USE_WAIT_CAP_MS = 5 * 60_000;
/** Why a job gave up on a step that never ended (fixed wording: the report keys on it). */
export const STUCK_NOTE = "A repair step did not finish, so the repair stopped there.";
/** Why a job gave up because its part stayed in use (fixed wording: the report keys on it). */
export const IN_USE_NOTE = "The part stayed in use, so no fix could run without cutting it off.";
/**
 * Why a job about her brain ends untried when it reads her request too slowly on the processor
 * alone (G25): a restart would pass the short check and leave the next turn as slow. Fixed
 * wording: the report keys on it.
 */
export const TOO_SLOW_NOTE =
  "Her brain reads too slowly on this processor to answer within 10 minutes. Restarting it won't help, so nothing was tried.";
/** Why a job ended untried after its part was in use and then read well (NB3): no report. */
export const WORKS_NOW_NOTE = "It was no longer broken, so no fix was needed.";
/**
 * Why a skipped step was counted as a try after all: it kept being skipped for longer than its
 * part's in-use cap, so a hold or a gate that never settles cannot keep a ladder from ending.
 * Fixed wording: the report keys on it.
 */
export const HELD_BACK_NOTE = "This step kept being held back, so it counted as a try.";
/** The try's record for a counted skip: no check ran, and the note says why it counts. */
const HELD_BACK_CHECK = { what: "held back", ok: false, detail: HELD_BACK_NOTE } as const;

const MIN_ATTEMPTS = 3;
const MAX_ATTEMPTS = 20;
const DEFAULT_ATTEMPTS = 10;
/** Waits before the 1st, 2nd, ... repeat; every repeat after the last keeps the last wait. */
const REPEAT_WAITS_MS: readonly number[] = [10_000, 30_000, 60_000, 120_000, 300_000];

type FixStat = { verified: number; failedInARow: number };
type Step = { fix: RepairFix; waitMs: number };
type VerifyResult = { ok: boolean; what: string; detail?: string };
type Raced<T> = { aborted: true } | { aborted: false; value: T };
type AttemptEnd = "verified" | "failed" | "cancelled" | "skipped" | "stuck";
type RunningJob = { controller: AbortController; promise: Promise<JobOutcome> };
/** Holds the GPU lock (if the step needs it) until the step's own promise settles. */
type Lease = { release(): void; handedOff: boolean };
/** A lease from the gates, and whether the part was in use while the job waited at them. */
type GateLease = Lease & { wasInUse: boolean };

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

  /** The keys of the parts it watches now, in the order they were added. */
  targetKeys(): string[] {
    return [...this.targets.keys()];
  }

  /** True while a job for `key` runs: its target is not to be swapped under it. */
  isRunning(key: string): boolean {
    return this.running.has(key);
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

  /**
   * Seeds the quiet rule from the journal at start (Minor 1): a give-up of this host's in the last
   * 24 hours, from before a restart, keeps the next one for that part from being spoken again.
   * Only the quiet rule: the give-up latch itself lifts with a restart (spec). It only ever moves
   * a part's last give-up later, so a seed that lands late never undoes one made since.
   */
  seedGiveUps(jobs: readonly PastJob[]): void {
    const now = this.opts.clock.now();
    for (const { target, host, outcome, endedAt } of jobs) {
      if (host !== this.opts.host || outcome !== "gave_up" || endedAt === null) continue;
      if (now - endedAt > QUIET_WINDOW_MS) continue;
      const before = this.lastGaveUp.get(target);
      if (before === undefined || endedAt > before) this.lastGaveUp.set(target, endedAt);
    }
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
        // A fault in her own code is recorded even behind a tool with a part (Minor 2): the part
        // is probed as well, but no fix of it can mend her code.
        if (h.kind === "own-code") await this.recordOwnCode(h);
        if (id !== null) await this.probeAndStart(targetKey(id), h.kind);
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

  /** The fault's frames in `src/` terms, or null when none are given, they will not translate, or it throws. */
  private translate(
    frames: { top: RawFrame; callers: RawFrame[] } | undefined,
  ): { topFrame: string; callers: string[] } | null {
    if (frames === undefined || this.opts.translateFault === undefined) return null;
    try {
      return this.opts.translateFault(frames);
    } catch {
      return null;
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
    const translated = this.translate(codeSuspect.frames);
    const suspect = {
      errorClass: codeSuspect.errorClass,
      topFrame: translated?.topFrame ?? codeSuspect.topFrame,
      ...(codeSuspect.errorName === undefined ? {} : { errorName: codeSuspect.errorName }),
      ...(translated === null ? {} : { callers: translated.callers }),
    };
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
   * GPU lock and a free GPU. Waiting is never an attempt. Null means the job's signal aborted;
   * "in-use" means the part stayed in use for its cap (`inUseCapMs`) without a break.
   */
  private async enter(
    target: RepairTarget,
    signal: AbortSignal,
    step: { gpu: boolean; checkInUse: boolean },
  ): Promise<GateLease | null | "in-use"> {
    const { clock } = this.opts;
    const capMs = target.inUseCapMs ?? IN_USE_WAIT_CAP_MS;
    // Kept across every pass below, so the NB3 probe and the in-use cap see the whole wait.
    let busySince: number | null = null;
    let busyTooLong = false;
    let wasInUse = false;
    /** No hold and no use, or a use past its cap (which ends the wait). */
    const quiet = (): boolean => {
      if (target.voiceOrHearing === true && this.isHeldNow()) return false;
      if (step.checkInUse && target.inUse?.() === true) {
        wasInUse = true;
        busySince ??= clock.now();
        if (clock.now() - busySince < capMs) return false;
        // Ends the wait: a flag stuck on must not hold the job, and its report, for ever.
        busyTooLong = true;
        return true;
      }
      busySince = null;
      return true;
    };
    if (!step.gpu) {
      if (!(await waitUntil(quiet, clock, signal, GATE_RECHECK_MS))) return null;
      return busyTooLong ? "in-use" : { release: () => undefined, handedOff: false, wasInUse };
    }
    // A hold or a use is waited out without the GPU lock (NB-F1): a job waiting behind a long turn
    // must not keep the host's other GPU repairs waiting. Under the lock the whole check runs again,
    // so a hold or a use that starts during a long GPU wait still stops the step.
    for (;;) {
      if (!(await waitUntil(quiet, clock, signal, GATE_RECHECK_MS))) return null;
      if (busyTooLong) return "in-use";
      const release = await this.gpu.acquire(signal);
      if (release === null) return null;
      const underLock = await this.untilCardFree(quiet, () => busyTooLong, signal);
      if (underLock === "go" && !busyTooLong) return { release, handedOff: false, wasInUse };
      release();
      if (underLock === null) return null;
      if (busyTooLong) return "in-use";
      // In use or held again: the lock goes back, and the wait starts over without it.
    }
  }

  /**
   * Under the GPU lock: waits for a free card while the part stays quiet. "go" when the card is
   * free, or at once, unread, when the part's use ran past its cap (`capped`: its give-up needs no
   * card); "again" when the part is in use or held again; null when the job's signal aborted.
   */
  private async untilCardFree(
    quiet: () => boolean,
    capped: () => boolean,
    signal: AbortSignal,
  ): Promise<"go" | "again" | null> {
    for (;;) {
      if (signal.aborted) return null;
      if (!quiet()) return "again";
      if (capped()) return "go";
      let free = false;
      try {
        free = await this.opts.gpuFree();
      } catch {
        // An unanswered read is a busy card, as the gates have always taken it.
      }
      if (signal.aborted) return null;
      if (free) return "go";
      await this.opts.clock.sleep(GATE_RECHECK_MS, signal);
    }
  }

  /**
   * The part's probe read again after it was in use (NB3): a use is proof it works (spec §5.3),
   * and a good turn meanwhile clears her brain's error. A probe that fails reads as still broken.
   */
  private async probeAgain(target: RepairTarget): Promise<ProbeResult["state"]> {
    try {
      return (await target.probe()).state;
    } catch {
      return "broken";
    }
  }

  /**
   * Why a job ends untried once its part reads as not broken after a use (NB3): a healthy part is
   * "no longer broken"; one off or busy keeps its own stand-down note, if it has one.
   */
  private notBrokenNote(
    target: RepairTarget,
    state: ProbeResult["state"],
    since: number,
  ): string | undefined {
    if (state === "ok") return WORKS_NOW_NOTE;
    return target.standDown?.(since) ?? undefined;
  }

  /**
   * The bound on a step's GPU lock, whatever becomes of the job (NB1): it goes back when `work`
   * settles, or `limitMs + STUCK_SETTLE_MS` after the step began, whichever comes first. Until
   * then a stopped job's step still holds it, so nothing new loads over a step still running.
   */
  private boundLease(lease: Lease, work: Promise<unknown>, limitMs: number): void {
    const settled = new AbortController();
    const free = (): void => settled.abort();
    work.then(free, free);
    // A stopped supervisor starts nothing new, so its stop lets the lock go as well.
    const until = AbortSignal.any([settled.signal, this.stopCtl.signal]);
    void this.opts.clock.sleep(limitMs + STUCK_SETTLE_MS, until).then(() => lease.release());
  }

  /**
   * True when `work` settles within `STUCK_SETTLE_MS`, false when it is still running then, null
   * when the job's signal aborts first. Never awaits `work` past that.
   */
  private async settlesWithin(
    work: Promise<unknown>,
    signal: AbortSignal,
  ): Promise<boolean | null> {
    const timerCtl = new AbortController();
    try {
      const raced = await raceAbort(
        Promise.race([
          work.then(
            () => true,
            () => true,
          ),
          this.opts.clock.sleep(STUCK_SETTLE_MS, timerCtl.signal).then(() => false),
        ]),
        signal,
      );
      return raced.aborted ? null : raced.value;
    } finally {
      timerCtl.abort();
    }
  }

  /**
   * Which fixes crashed her for this signature (NB4). The journal's own "could not be read" is
   * unknown history, as the journal latches it for the run. Any other failure (the desktop's link
   * dropped, or an answer it could not read) says nothing about the log: it is asked again for
   * `HISTORY_RETRY_MS` when a GPU fix hangs on it, then is unknown for this job only.
   */
  private async readBarred(
    signature: FailureSignature,
    retry: boolean,
    signal: AbortSignal,
  ): Promise<Set<string> | "unreadable" | "unknown"> {
    const { clock, journal } = this.opts;
    const until = clock.now() + HISTORY_RETRY_MS;
    for (;;) {
      try {
        return await journal.barred(signature);
      } catch (error) {
        if (isRepairHistoryUnreadable(error)) return "unreadable";
        if (!retry || signal.aborted || clock.now() >= until) return "unknown";
      }
      await clock.sleep(GATE_RECHECK_MS, signal);
    }
  }

  /**
   * The learned best fix (never a workaround), then the ladder, then restart-type fixes again
   * with growing waits.
   */
  private async plan(
    target: RepairTarget,
    signature: FailureSignature,
    signal: AbortSignal,
  ): Promise<{ stepAt: (index: number) => Step | undefined; gpuNote: string | undefined }> {
    // Unknown history (a failed read): the stats only order the ladder, so it runs plain; but a
    // fix that crashed her before cannot be ruled out, so no GPU fix runs (R4 fail-safe, Minor 5).
    const all = target.fixes();
    const [stats, history] = await Promise.all([
      this.opts.journal.fixStats(signature).catch(() => new Map<string, FixStat>()),
      this.readBarred(
        signature,
        all.some((f) => f.gpu),
        signal,
      ),
    ]);
    const barred = history instanceof Set ? history : null;
    const ladder = all.filter((f) => (barred === null ? !f.gpu : !barred.has(f.id)));
    const gpuNote =
      barred === null && ladder.length < all.length
        ? history === "unreadable"
          ? GPU_BARRED_NOTE
          : GPU_UNKNOWN_NOTE
        : undefined;
    let learned: RepairFix | undefined;
    let bestVerified = 0;
    for (const fix of ladder) {
      // A workaround never goes first, however often it worked: a passing fault gets a real fix
      // tried before she settles for less (G23 Q2).
      if (fix.workaround === true) continue;
      const s = stats.get(fix.id);
      if (s !== undefined && s.failedInARow === 0 && s.verified > bestVerified) {
        learned = fix;
        bestVerified = s.verified;
      }
    }
    const firstPass =
      learned === undefined ? ladder : [learned, ...ladder.filter((f) => f !== learned)];
    const repeats = ladder.filter((f) => f.restartType && f.workaround !== true);
    const stepAt = (index: number): Step | undefined => {
      const first = firstPass[index];
      if (first !== undefined) return { fix: first, waitMs: 0 };
      const r = index - firstPass.length;
      const fix = repeats[r % Math.max(1, repeats.length)];
      if (fix === undefined) return undefined;
      return { fix, waitMs: REPEAT_WAITS_MS[Math.min(r, REPEAT_WAITS_MS.length - 1)] ?? 0 };
    };
    return { stepAt, gpuNote };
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
    /** Tries counted toward the limit: a skipped one is not. */
    let done = 0;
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
          attempts: base + done,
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
      const { stepAt, gpuNote } = await this.plan(target, signature, signal);
      // `done` counts tries toward the limit; `seq` numbers every try, a skipped one too.
      let seq = 0;
      /** When the step now due began a run of skips, try after try; null when it is not in one. */
      let skippedSince: number | null = null;
      for (;;) {
        if (signal.aborted) return await finish("cancelled", null);
        if (base + done >= (await this.limit())) return await finish("gave_up", null);
        const step = stepAt(done);
        if (step === undefined) {
          return await finish("gave_up", null, gpuNote);
        }
        await clock.sleep(step.waitMs, signal);
        if (signal.aborted) return await finish("cancelled", null);
        // After the wait, so a gate passed before a long wait is never stale.
        const lease = await this.enter(target, signal, { gpu: step.fix.gpu, checkInUse: true });
        if (lease === null) return await finish("cancelled", null);
        // Once the part was in use, the job asks again whether it is broken: one that is not now
        // ends the job with no report and no give-up (NB3). Only a part still broken gives up.
        if (lease === "in-use") {
          const now = await this.probeAgain(target);
          if (now === "broken") return await finish("gave_up", null, IN_USE_NOTE);
          return await finish("cancelled", null, this.notBrokenNote(target, now, job.startedAt));
        }
        try {
          if (lease.wasInUse) {
            const now = await this.probeAgain(target);
            if (now !== "broken") {
              return await finish(
                "cancelled",
                null,
                this.notBrokenNote(target, now, job.startedAt),
              );
            }
          }
          // The limit may have been lowered during the wait.
          if (base + done >= (await this.limit())) return await finish("gave_up", null);
          const safe = await this.readSafeMode(signal);
          if (safe === null) return await finish("cancelled", null);
          if (safe) return await finish("cancelled", null, SAFE_MODE_NOTE);
          if (signal.aborted) return await finish("cancelled", null);
          const why = target.standDown?.(job.startedAt) ?? null;
          if (why !== null) return await finish("cancelled", null, why);
          done += 1;
          seq += 1;
          const triedAt = clock.now();
          const attempt = await this.attempt(target, job, base + seq, step, signal, event, lease, {
            skippedSince,
          });
          if (attempt === "cancelled") return await finish("cancelled", null);
          if (attempt === "stuck") return await finish("gave_up", null, STUCK_NOTE);
          // Not a try: the same step runs again once the gates allow it.
          if (attempt === "skipped") {
            done -= 1;
            skippedSince ??= triedAt;
          } else {
            skippedSince = null;
          }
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
    { skippedSince }: { skippedSince: number | null },
  ): Promise<AttemptEnd> {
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
    // The step's own signal (NB6): aborted at its limit, when the job stops, and when the step is
    // over, so a fix that honours it stops; the job's signal alone is never aborted by a limit.
    const stepCtl = new AbortController();
    const stopStep = (): void => stepCtl.abort();
    signal.addEventListener("abort", stopStep, { once: true });
    if (signal.aborted) stepCtl.abort();
    const stepSignal = stepCtl.signal;
    // Read again by a fix that waited inside its own run (T11): what held at the gate may not now.
    const gates = async (): Promise<boolean> => {
      if (stepSignal.aborted) return false;
      if (target.voiceOrHearing === true && this.isHeldNow()) return false;
      if (step.fix.gpu && !(await this.opts.gpuFree())) return false;
      return (await this.readSafeMode(stepSignal)) === false;
    };
    const fixTimer = new AbortController();
    const limitMs = step.fix.timeoutMs ?? FIX_TIMEOUT_MS;
    try {
      const runPromise = (async () => step.fix.run(stepSignal, gates))();
      // The GPU lock goes back when the fix itself has let go, aborted or not, or at its limit
      // plus the settle minute, whether the job runs on, gives up or is stopped (NB1).
      lease.handedOff = true;
      this.boundLease(lease, runPromise, limitMs);
      const ran = await raceAbort(
        Promise.race([
          runPromise.then(() => "ran" as const),
          clock.sleep(limitMs, fixTimer.signal).then(() => "timed-out" as const),
        ]),
        signal,
      );
      if (ran.aborted) {
        await end("interrupted", null);
        return "cancelled";
      }
      if (ran.value === "timed-out") {
        // A hung load, synth or transcribe: the try failed at its limit (I5), and it is asked to
        // stop (NB6).
        stepCtl.abort();
        await end("failed", null);
        const letGo = await this.settlesWithin(runPromise, signal);
        if (letGo === null) return "cancelled";
        if (letGo) return "failed";
        // Still running: no next step may start over it, so the job ends here and reports.
        lease.release();
        return "stuck";
      }
    } catch (error) {
      if (signal.aborted) {
        await end("interrupted", null);
        return "cancelled";
      }
      if (error instanceof RepairStepSkipped) {
        // Skipped again, past the part's in-use cap since its first skip: a hold or a gate that
        // never settles (a lost release) must not keep the job from ending and reporting.
        const capMs = target.inUseCapMs ?? IN_USE_WAIT_CAP_MS;
        if (skippedSince !== null && clock.now() - skippedSince > capMs) {
          await end("failed", { ...HELD_BACK_CHECK });
          return "failed";
        }
        await end("skipped", null);
        return "skipped";
      }
      await end("failed", null);
      return "failed";
    } finally {
      fixTimer.abort();
      // The step is over for the job, whatever the path: a fix still running is asked to stop.
      signal.removeEventListener("abort", stopStep);
      stepCtl.abort();
    }

    const verifyLease = await this.enter(target, signal, {
      gpu: target.verifyUsesGpu,
      checkInUse: false,
    });
    if (verifyLease === null || verifyLease === "in-use") {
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
    // Never settles with an error; the GPU lock goes back then, or at the check's limit plus the
    // settle minute, even if the job is stopped meanwhile (NB1).
    this.boundLease(verifyLease, verifyPromise, target.verifyTimeoutMs);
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
        // The next step waits for the timed-out check to let go (a stop does not), for a while.
        const letGo = await this.settlesWithin(verifyPromise, signal);
        if (letGo === null || signal.aborted) {
          await end("interrupted", null);
          return "cancelled";
        }
        await end("failed", null);
        if (letGo) return "failed";
        // A check that never ends: the job reports rather than start a step over it (I5).
        verifyLease.release();
        return "stuck";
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

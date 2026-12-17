/**
 * The code-fix service: runs her own-code fix jobs one at a time, only in the window memory
 * dreaming uses (he is away, no game, dreaming done), and stops the moment he is back.
 *
 * Like part 2's supervisor, every step is written to the journal before it runs, and every timer
 * goes through the `RepairClock`, so `stop()` ends them all. While a job is queued the window is
 * checked every `CHECK_MS`; once it opens, a pass runs tries back to back while a watch checks
 * every `WATCH_MS` whether he is back. The fix brain is started once per window, lazily, and
 * stopped when the window or the queue ends.
 */
import { randomBytes } from "node:crypto";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import type { DreamingWindowState } from "../../memoryDreamer.ts";
import type { ProviderCompletionRequest } from "../../providers/types.ts";
import type { RepairClock } from "../clock.ts";
import {
  applyFix,
  applyRefusal,
  appliedInHead,
  removeLeftoverBranch,
  undoFix,
  undoRefusal,
  type ApplyRequest,
  type ApplyResult,
  type PcState,
  type UndoRequest,
  type UndoResult,
} from "./apply.ts";
import { managedServerBrain, startChildBrain } from "./brainHost.ts";
import { pickFixBrain, type FixBrainCandidate } from "./brainPick.ts";
import { markCodeFixWorking } from "./busy.ts";
import { headBranch, headCommit, removeWorktreesUnder } from "./git.ts";
import { codeFaultSchema, type CodeFixJournal, type CodeFixRecord } from "./journal.ts";
import { admit, countedTries, nextQueued, nextTryNumber } from "./queue.ts";
import { createSandboxRunner, type SandboxRunner } from "./sandbox.ts";
import { runTry as realRunTry, type TryOutcome } from "./tryRunner.ts";
import { loadTypeScript, type TsApi } from "./tsParser.ts";
import type { BaseStamp, CodeFault, CodeFixEnv, CodeFixJob, FixBrain, TryStage } from "./types.ts";
import { DREAMING_RUNNING, stopCause, windowOpen } from "./window.ts";

/** How often the window is checked while a job is queued. */
export const CHECK_MS = 5 * 60_000;
/** How often, while working, she checks that he is still away. */
export const WATCH_MS = 15_000;
/**
 * After the GPU's heat stops her, no pass starts for this long (R35). The cut-off try is still not
 * counted, so without the pause a card that heats up under generation would load, heat, stop and
 * cool for ever. In memory only: a restart clears it.
 */
export const HEAT_PAUSE_MS = 60 * 60_000;

const STOPPED_FROM_LOG = "Stopped from the Repair log.";
const MANAGED_SERVER = "managed server";
const WAIT_VRAM_UNKNOWN =
  "Deferred: she can't tell how much graphics memory is free, and she runs in process, so no brain can write the fix.";
const WAIT_NO_FIT =
  "Deferred: no local brain fits in the free graphics memory beside her, and she runs in process.";
const WAIT_NO_TS = "Deferred: the TypeScript compiler is missing from her folder.";
const WATCH_PROBE_FAILED = "Stopped: could not tell whether he is still away.";
const COOLING =
  "Deferred: the graphics card is cooling down; she tries again an hour after it got too hot.";
const NOT_READY = "This fix is not waiting for your OK any more.";
const NOT_APPLIED = "There is no applied fix here to undo.";
const SERVICE_STOPPED = "Her code fixes have stopped, so she won't change your folder now.";
const TRY_RUNNING = "She is working on this fix right now.";
/**
 * How long his OK on a ready fix waits for the try that made it to let go of the job. That try
 * writes `cf-ready` and then still reads the journal back before it lets go; its own work is done.
 */
const LET_GO_MS = 10_000;
const NO_NEW_BASE =
  "Your folder has moved on, but she could not read where it is now, so she didn't change anything.";

/** What his Discard did (T12-292; close round for "applied"). */
export type DiscardResult = "discarded" | "applied" | "unchanged";

export type CodeFixDeps = {
  journal: Pick<CodeFixJournal, "append" | "jobs">;
  env: CodeFixEnv;
  scratchDir: string;
  dataDir: string;
  clock: RepairClock;
  maxAttempts: () => number;
  probe: () => Promise<DreamingWindowState>;
  dreaming: () => { enabled: boolean; running: boolean; lastCheckedAt: number | null };
  freeVramBytes: () => Promise<number | null>;
  candidates: () => FixBrainCandidate[];
  /** The managed llama-server when she runs on it, else null. Structural: core never imports the daemon. */
  managedServer: () => {
    complete(req: ProviderCompletionRequest): Promise<{ text: string }>;
  } | null;
  /**
   * True for an applied fix the code she runs does not hold yet (I2): the same fault joins it
   * instead of starting a job. Left out, none.
   */
  notRunning?: (job: CodeFixJob) => boolean;
  /** Test seams. */
  letGoMs?: number;
  runTry?: typeof realRunTry;
  startBrain?: (candidate: FixBrainCandidate) => Promise<FixBrain>;
  loadTs?: (checkoutRoot: string) => TsApi | null;
  onChanged: (jobs: CodeFixJob[]) => void;
  onReady: (job: CodeFixJob) => void;
  onGaveUp: (job: CodeFixJob) => void;
};

/** The try running now. `cause` says who cut it off: his Stop on it, the window, or `stop()`. */
type Running = {
  jobId: string;
  ctl: AbortController;
  cause: "job" | "window" | "stop" | null;
  /** Settles once the try's records are written and the pass has moved on from it. */
  done: Promise<void>;
};
/** After a job's step, whether the pass goes on to the next job or ends. */
type Step = "next" | "end";

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Matches the journal's job id rule, `[A-Za-z0-9_-]{1,64}`. */
function newJobId(now: number): string {
  return `cf-${Math.max(0, Math.floor(now)).toString(36)}-${randomBytes(4).toString("hex")}`;
}

function isPending(job: CodeFixJob): boolean {
  return job.state === "queued" || job.state === "working";
}

/**
 * True once `done` settles; false if `ms` pass first or `signal` aborts. Real time, not the repair
 * clock: what it waits on is file I/O, which no clock schedules.
 */
async function settlesWithin(
  done: Promise<void>,
  ms: number,
  signal: AbortSignal,
): Promise<boolean> {
  if (signal.aborted) return false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort = (): void => undefined;
  const cut = new Promise<false>((resolve) => {
    timer = setTimeout(() => {
      resolve(false);
    }, ms);
    onAbort = () => {
      resolve(false);
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    return await Promise.race([done.then(() => true as const), cut]);
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", onAbort);
  }
}

export class CodeFixService {
  private readonly deps: CodeFixDeps;
  private readonly runTryImpl: typeof realRunTry;
  private readonly startBrainImpl: (candidate: FixBrainCandidate) => Promise<FixBrain>;
  private readonly loadTs: (checkoutRoot: string) => TsApi | null;
  private readonly sandbox: SandboxRunner;
  private readonly stopCtl = new AbortController();
  private starting = false;
  private started = false;
  private stopped = false;
  private stopping: Promise<void> | null = null;
  private cache: CodeFixJob[] = [];
  private reason: string | null = null;
  /** The last failed try's feedback, per job, for its next try. In memory only. */
  private readonly feedback = new Map<string, string>();
  /** Jobs his Stop is ending: no pass picks them. */
  private readonly cancelling = new Set<string>();
  /** The check loop, while a job is pending; aborting `ctl` ends its sleep early. */
  private checking: { ctl: AbortController } | null = null;
  private inPass = false;
  private pass: Promise<void> = Promise.resolve();
  /** Why the window closed during this pass, once it has. */
  private closed: string | null = null;
  /** Clock time a heat cut-off's pause ends at, or null (R35). */
  private coolUntil: number | null = null;
  private brain: FixBrain | null = null;
  private readonly brainStops = new Set<Promise<void>>();
  private running: Running | null = null;
  private admitting: Promise<void> = Promise.resolve();
  private readonly ops = new Set<Promise<unknown>>();
  /**
   * Apply, Undo and Discard run one at a time across the whole checkout, whatever their job: two
   * of them on different jobs both move his HEAD or branches (T10-229). In memory only.
   */
  private checkoutLock: Promise<void> = Promise.resolve();

  constructor(deps: CodeFixDeps) {
    this.deps = deps;
    this.runTryImpl = deps.runTry ?? realRunTry;
    this.startBrainImpl =
      deps.startBrain ??
      ((candidate) =>
        startChildBrain({
          nodeBinary: deps.env.nodeBinary,
          checkoutRoot: deps.env.checkoutRoot,
          candidate,
        }));
    this.loadTs = deps.loadTs ?? loadTypeScript;
    this.sandbox = createSandboxRunner(deps.env);
  }

  /**
   * Clears what a crash left (her try folders and git's record of their worktrees), reads the
   * journal and, when a job is queued, starts checking the window.
   */
  async start(): Promise<void> {
    if (this.starting || this.stopped) return;
    this.starting = true;
    try {
      const ownFolder = join(this.deps.scratchDir, "code-fix");
      try {
        await rm(ownFolder, { recursive: true, force: true });
      } catch {
        // A folder that will not go is cleared again at the next start; its entries still go.
      }
      // Only her own worktree entries: a prune would drop his own whose folders are missing (T10-235).
      await removeWorktreesUnder(this.deps.env.checkoutRoot, ownFolder);
      if (this.stopped) return;
      this.started = true;
      await this.refresh();
    } catch (error) {
      // A start that failed may be tried again; left set, the next start would do nothing (T9-207).
      this.started = false;
      this.starting = false;
      throw error;
    }
  }

  /** Ends everything: the running try (its end is written), the brain, every timer, the mark. */
  stop(): Promise<void> {
    this.stopping ??= this.shutdown();
    return this.stopping;
  }

  enqueue(fault: CodeFault): Promise<void> {
    const run = this.admitting.then(() => this.admitFault(fault));
    this.admitting = run.catch(() => undefined);
    return this.track(run);
  }

  jobs(): CodeFixJob[] {
    return [...this.cache];
  }

  /** Why the queued work is waiting, or null. Shown by the Repair log; never journaled. */
  waitingReason(): string | null {
    return this.reason;
  }

  /**
   * His Stop: a queued or working job ends cancelled; a working one frees the window. True when
   * it did, false when the job was in no state to stop (T12-292).
   */
  stopJob(id: string): Promise<boolean> {
    return this.track(this.cancelJob(id));
  }

  /**
   * A ready fix he does not want. Waits for an Apply or Undo already under way. "discarded" when
   * it was, "unchanged" when it was not ready (T12-292), and "applied" when her commit was already
   * in his folder (an Apply cut off after the fast-forward): then it is recorded applied, so Undo
   * is the way back, and never declined (close round). Git failing here throws: no decline unless
   * it is known the fix is not in his folder.
   */
  discard(id: string): Promise<DiscardResult> {
    return this.track(
      this.underCheckoutLock(async (): Promise<DiscardResult> => {
        if (this.stopped) return "unchanged";
        const job = (await this.deps.journal.jobs()).find((j) => j.id === id);
        if (job?.state !== "ready" || job.ready === null) return "unchanged";
        const inHead = await appliedInHead(id, job.ready, this.deps.env);
        if (inHead !== null) {
          await this.write({
            t: "cf-applied",
            jobId: id,
            at: this.deps.clock.now(),
            commit: inHead.commit,
            branch: inHead.branch,
            detachedHead: inHead.detachedHead,
          });
          return "applied";
        }
        await this.write({ t: "cf-declined", jobId: id, at: this.deps.clock.now() });
        // A declined fix leaves nothing in his folder: her branch from a crashed Apply goes (M3).
        const kept = await removeLeftoverBranch(id, job.ready, this.deps.env);
        if (kept !== null) console.warn(`[self-repair] after Discard: ${kept}`);
        return "discarded";
      }),
    );
  }

  /**
   * His OK at the PC: a ready fix goes into his checkout, and `cf-applied` is written before the
   * answer. A moved base writes `cf-remake` instead, so the fix is made again on what is there and
   * offered again; a refusal writes nothing.
   */
  apply(id: string, req: ApplyRequest, pc: PcState): Promise<ApplyResult> {
    return this.track(this.underCheckoutLock(() => this.applyJob(id, req, pc)));
  }

  /**
   * Reverts an applied fix, under Apply's PC checks without the digest. `cf-undone` is written
   * after the revert and before the answer; a lost write is caught up by the next Undo, which
   * finds her revert still standing in HEAD (M2).
   */
  undo(id: string, req: UndoRequest, pc: PcState): Promise<UndoResult> {
    return this.track(this.underCheckoutLock(() => this.undoJob(id, req, pc)));
  }

  /**
   * A declined or given-up job goes back in the queue, its try count starting afresh. True when it
   * did, false when the job was neither (T12-292).
   */
  tryAgain(id: string): Promise<boolean> {
    return this.track(
      (async () => {
        if (this.stopped) return false;
        const job = (await this.deps.journal.jobs()).find((j) => j.id === id);
        if (job?.state !== "declined" && job?.state !== "gave_up") return false;
        this.feedback.delete(id);
        await this.write({ t: "cf-try-again", jobId: id, at: this.deps.clock.now() });
        return true;
      })(),
    );
  }

  /**
   * He has heard that this job's fix is ready, or that she gave up on it (R38, R48): written so
   * a restart does not tell him again. The service owns its log, so its cache stays current.
   */
  markTold(id: string): Promise<void> {
    return this.track(
      (async () => {
        if (this.stopped) return;
        await this.write({ t: "cf-told", jobId: id, at: this.deps.clock.now() });
      })(),
    );
  }

  /** Runs `work` after every earlier locked step, of any job, has settled. */
  private underCheckoutLock<T>(work: () => Promise<T>): Promise<T> {
    const run = this.checkoutLock.then(work);
    this.checkoutLock = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private async applyJob(id: string, req: ApplyRequest, pc: PcState): Promise<ApplyResult> {
    if (this.stopped) return { kind: "refused", reason: SERVICE_STOPPED };
    let job = (await this.deps.journal.jobs()).find((j) => j.id === id);
    if (job?.state !== "ready" || job.ready === null) return { kind: "refused", reason: NOT_READY };
    // The try that made the fix writes it ready before it lets go of the job, and his OK can land
    // in between, on the card it just showed. That try's records are all written: wait it out.
    const run = this.running;
    if (run?.jobId === id) {
      // stop() ends the wait at once: her stopping must not hold his OK, nor stop() behind it.
      const settled = await settlesWithin(
        run.done,
        this.deps.letGoMs ?? LET_GO_MS,
        this.stopCtl.signal,
      );
      if (this.stopped) return { kind: "refused", reason: SERVICE_STOPPED };
      if (!settled) return { kind: "refused", reason: TRY_RUNNING };
      job = (await this.deps.journal.jobs()).find((j) => j.id === id);
      if (job?.state !== "ready" || job.ready === null) {
        return { kind: "refused", reason: NOT_READY };
      }
      // A ready job is never picked for a try, so none can have started since; refuse if one has.
      if (this.running?.jobId === id) return { kind: "refused", reason: TRY_RUNNING };
    }
    const refusal = applyRefusal(req, pc, job.ready);
    if (refusal !== null) return { kind: "refused", reason: refusal };
    const { deps } = this;
    const result = await applyFix(id, job.ready, deps.env, deps.scratchDir);
    if (result.kind === "applied") {
      await this.write({
        t: "cf-applied",
        jobId: id,
        at: deps.clock.now(),
        commit: result.commit,
        branch: result.branch,
        detachedHead: result.detachedHead,
      });
    } else if (result.kind === "remake") {
      let base: BaseStamp;
      try {
        const root = deps.env.checkoutRoot;
        base = { commit: await headCommit(root), branch: await headBranch(root) };
      } catch {
        return { kind: "refused", reason: NO_NEW_BASE };
      }
      // The job is queued again (R30: the fix moves to `remake`), and writing it wakes the check.
      await this.write({ t: "cf-remake", jobId: id, at: deps.clock.now(), base });
    }
    return result;
  }

  private async undoJob(id: string, req: UndoRequest, pc: PcState): Promise<UndoResult> {
    if (this.stopped) return { kind: "refused", reason: SERVICE_STOPPED };
    const job = (await this.deps.journal.jobs()).find((j) => j.id === id);
    if (
      job?.state !== "applied" ||
      job.applied === null ||
      job.undone !== null ||
      job.ready === null
    ) {
      return { kind: "refused", reason: NOT_APPLIED };
    }
    if (this.running?.jobId === id) return { kind: "refused", reason: TRY_RUNNING };
    const refusal = undoRefusal(req, pc);
    if (refusal !== null) return { kind: "refused", reason: refusal };
    const { applied, ready } = job;
    const result = await undoFix(
      applied.commit,
      [...ready.files, ready.testPath],
      this.deps.env,
      applied.detachedHead,
    );
    if (result.kind === "undone") {
      await this.write({
        t: "cf-undone",
        jobId: id,
        at: this.deps.clock.now(),
        commit: result.commit,
      });
    }
    return result;
  }

  private track<T>(work: Promise<T>): Promise<T> {
    this.ops.add(work);
    const forget = (): void => {
      this.ops.delete(work);
    };
    work.then(forget, forget);
    return work;
  }

  private async shutdown(): Promise<void> {
    this.stopped = true;
    this.stopCtl.abort();
    this.checking = null;
    const run = this.running;
    if (run !== null) {
      run.cause ??= "stop";
      run.ctl.abort();
    }
    await Promise.allSettled([this.stopBrain(), this.pass, ...this.ops]);
    await this.stopBrain();
    markCodeFixWorking(this.deps.dataDir, false);
  }

  private async admitFault(fault: CodeFault): Promise<void> {
    if (this.stopped) return;
    const parsed = codeFaultSchema.safeParse(fault);
    if (!parsed.success) return;
    const now = this.deps.clock.now();
    const admission = admit(await this.deps.journal.jobs(), parsed.data, now, this.deps.notRunning);
    if (admission.kind === "join" || admission.kind === "applied") {
      await this.write({ t: "cf-joined", jobId: admission.jobId, at: now });
    } else if (admission.kind === "new") {
      await this.write({ t: "cf-queued", jobId: newJobId(now), at: now, fault: parsed.data });
    }
  }

  private async cancelJob(id: string): Promise<boolean> {
    if (this.stopped || this.cancelling.has(id)) return false;
    this.cancelling.add(id);
    try {
      const before = (await this.deps.journal.jobs()).find((j) => j.id === id);
      if (before === undefined || !isPending(before)) return false;
      const run = this.running;
      if (run !== null && run.jobId === id) {
        run.cause ??= "job";
        run.ctl.abort();
        await run.done;
      }
      const job = (await this.deps.journal.jobs()).find((j) => j.id === id);
      if (job === undefined || !isPending(job)) return false;
      this.feedback.delete(id);
      await this.write({
        t: "cf-ended",
        jobId: id,
        at: this.deps.clock.now(),
        outcome: "cancelled",
        detail: STOPPED_FROM_LOG,
      });
      return true;
    } finally {
      this.cancelling.delete(id);
    }
  }

  /** Appends, then reads the jobs back (R25: the live-try set moves once the write resolves). */
  private async write(record: CodeFixRecord): Promise<CodeFixJob[]> {
    await this.deps.journal.append(record);
    return this.refresh();
  }

  private async refresh(): Promise<CodeFixJob[]> {
    const jobs = await this.deps.journal.jobs();
    this.cache = jobs;
    this.safely(() => this.deps.onChanged([...jobs]));
    this.syncChecking();
    return jobs;
  }

  private safely(callback: () => void): void {
    try {
      callback();
    } catch {
      // A broken listener must not stop a fix or leave the service half-way through a step.
    }
  }

  private pending(): boolean {
    return this.cache.some(isPending);
  }

  /** Checks the window while a job is pending, and only then. A pass ends its own loop. */
  private syncChecking(): void {
    if (!this.started || this.stopped) return;
    if (this.pending()) {
      if (this.checking === null) {
        const entry = { ctl: new AbortController() };
        this.checking = entry;
        void this.checkLoop(entry);
      }
    } else {
      this.reason = null;
      if (this.checking !== null && !this.inPass) {
        this.checking.ctl.abort();
        this.checking = null;
      }
    }
  }

  private async checkLoop(entry: { ctl: AbortController }): Promise<void> {
    const signal = AbortSignal.any([this.stopCtl.signal, entry.ctl.signal]);
    try {
      for (;;) {
        await this.deps.clock.sleep(CHECK_MS, signal);
        if (signal.aborted) return;
        this.pass = this.runPass();
        await this.pass;
        if (this.stopped || !this.pending()) return;
      }
    } finally {
      if (this.checking === entry) this.checking = null;
    }
  }

  /** One window: checks it, then runs tries back to back until the queue or the window ends. */
  private async runPass(): Promise<void> {
    this.inPass = true;
    this.closed = null;
    const passCtl = new AbortController();
    let watching: Promise<void> = Promise.resolve();
    let marked = false;
    try {
      if (!this.pending()) return;
      const { deps } = this;
      if (this.coolUntil !== null) {
        if (deps.clock.now() < this.coolUntil) {
          this.reason = COOLING;
          return;
        }
        this.coolUntil = null;
      }
      const check = await windowOpen(deps.probe, deps.dreaming(), deps.clock.now());
      if (this.stopped) return;
      if (!check.open) {
        this.reason = check.reason;
        return;
      }
      // Dreaming may have started while the window was probed. Read again right before the mark:
      // dreaming checks the mark the same way before it starts, so one of the two always yields.
      if (deps.dreaming().running) {
        this.reason = DREAMING_RUNNING;
        return;
      }
      this.reason = null;
      markCodeFixWorking(deps.dataDir, true);
      marked = true;
      watching = this.watch(AbortSignal.any([this.stopCtl.signal, passCtl.signal]));
      for (;;) {
        if (this.stopped || this.closed !== null) return;
        const jobs = await deps.journal.jobs();
        this.cache = jobs;
        const job = nextQueued(jobs.filter((j) => !this.cancelling.has(j.id)));
        if (job === null) return;
        if ((await this.runJob(job)) === "end") return;
      }
    } catch (error) {
      this.reason = `Deferred: something went wrong on her side: ${messageOf(error)}`;
    } finally {
      passCtl.abort();
      await watching;
      // The mark stays until the brain is gone, so dreaming never loads beside it.
      await this.stopBrain();
      if (marked) markCodeFixWorking(this.deps.dataDir, false);
      this.inPass = false;
    }
  }

  /** Every `WATCH_MS` while working: he is back, a game, a chat or a hot GPU closes the window. */
  private async watch(signal: AbortSignal): Promise<void> {
    while (!signal.aborted) {
      await this.deps.clock.sleep(WATCH_MS, signal);
      if (signal.aborted) return;
      let cause: { reason: string; heat: boolean } | null;
      try {
        cause = stopCause(await this.deps.probe());
      } catch {
        cause = { reason: WATCH_PROBE_FAILED, heat: false };
      }
      if (signal.aborted) return;
      if (cause !== null) {
        this.closeWindow(cause.reason, cause.heat);
        return;
      }
    }
  }

  private closeWindow(reason: string, heat: boolean): void {
    if (this.closed !== null) return;
    this.closed = reason;
    this.reason = reason;
    if (heat) {
      this.coolUntil = this.deps.clock.now() + HEAT_PAUSE_MS;
      this.reason = COOLING;
    }
    const run = this.running;
    if (run !== null) {
      run.cause ??= "window";
      run.ctl.abort();
    }
    void this.stopBrain();
  }

  private async runJob(job: CodeFixJob): Promise<Step> {
    let settle = (): void => undefined;
    const run: Running = {
      jobId: job.id,
      ctl: new AbortController(),
      cause: null,
      done: new Promise<void>((resolve) => {
        settle = resolve;
      }),
    };
    this.running = run;
    try {
      return await this.tryJob(job, run);
    } finally {
      this.running = null;
      settle();
    }
  }

  private limit(): number {
    const raw = Math.floor(Number(this.deps.maxAttempts()));
    return Number.isFinite(raw) ? Math.max(1, raw) : 1;
  }

  private async tryJob(job: CodeFixJob, run: Running): Promise<Step> {
    const { deps } = this;
    const limit = this.limit();
    // A re-made job is replayed whatever its count: its fix passed already (I1).
    if (job.remake === null && countedTries(job) >= limit) {
      await this.giveUp(job.id);
      return "next";
    }
    const ts = this.loadTs(deps.env.checkoutRoot);
    if (ts === null) {
      this.reason = WAIT_NO_TS;
      return "end";
    }
    // A re-made job replays its ready fix on the moved base: no brain is needed (R30).
    const replay = job.remake;
    const brain = replay === null ? await this.ensureBrain() : null;
    if (replay === null && brain === null) return "end";
    // A replay aims at his folder as it is now: he may have moved on since his click (M4).
    const base = replay === null ? job.base : await this.headNow(job.base);
    // Cut off before the try started (his Stop, the window closing, or stop()): nothing is written.
    if (run.ctl.signal.aborted || this.closed !== null || this.stopped) {
      return this.afterCutOff(run);
    }
    const n = nextTryNumber(job);
    await this.write({
      t: "cf-try-start",
      jobId: job.id,
      at: deps.clock.now(),
      n,
      brain: brain?.label ?? replay?.brain ?? "",
      ...(replay === null ? {} : { replay: true as const, base }),
    });
    let outcome: TryOutcome;
    try {
      outcome = await this.runTryImpl(
        {
          jobId: job.id,
          fault: job.fault,
          base,
          n,
          limit,
          // Since the last Try again, which sets the brain's temperature back to 0 (R58).
          counted: countedTries(job),
          feedback: this.feedback.get(job.id) ?? null,
          ...(replay === null ? {} : { replay }),
          env: deps.env,
          scratchDir: deps.scratchDir,
        },
        { brain, run: this.sandbox, ts, signal: run.ctl.signal, now: () => deps.clock.now() },
      );
    } catch (error) {
      const summary = `Something went wrong on her side: ${messageOf(error)}`;
      outcome = { kind: "failed", stage: "isolate", summary, feedback: summary };
    }
    if (run.ctl.signal.aborted) outcome = { kind: "interrupted" };
    return this.settleTry(job.id, n, limit, outcome, run);
  }

  /** His HEAD as it is now, or `fallback` when git cannot say. */
  private async headNow(fallback: BaseStamp): Promise<BaseStamp> {
    const root = this.deps.env.checkoutRoot;
    try {
      return { commit: await headCommit(root), branch: await headBranch(root) };
    } catch {
      return fallback;
    }
  }

  private tryEnd(
    jobId: string,
    n: number,
    result: "failed" | "passed" | "interrupted",
    stage: TryStage | null = null,
    summary: string | null = null,
  ): CodeFixRecord {
    return { t: "cf-try-end", jobId, at: this.deps.clock.now(), n, result, stage, summary };
  }

  private async settleTry(
    jobId: string,
    n: number,
    limit: number,
    outcome: TryOutcome,
    run: Running,
  ): Promise<Step> {
    const now = (): number => this.deps.clock.now();
    switch (outcome.kind) {
      case "interrupted":
        // An explicit end keeps this process's live-try set clean; the try is not counted (R31).
        await this.write(this.tryEnd(jobId, n, "interrupted"));
        return this.afterCutOff(run);
      case "passed": {
        await this.write(this.tryEnd(jobId, n, "passed"));
        this.feedback.delete(jobId);
        const jobs = await this.write({ t: "cf-ready", jobId, at: now(), ready: outcome.ready });
        const job = jobs.find((j) => j.id === jobId);
        if (job?.state === "ready") this.safely(() => this.deps.onReady(job));
        return "next";
      }
      case "failed": {
        const jobs = await this.write(
          this.tryEnd(jobId, n, "failed", outcome.stage, outcome.summary),
        );
        this.feedback.set(jobId, outcome.feedback);
        // Her brain's timeout abandons the ask without stopping it: a fresh one takes the next try.
        if (outcome.stage === "brain") await this.stopBrain();
        const job = jobs.find((j) => j.id === jobId);
        if (job?.state === "queued" && job.remake === null && countedTries(job) >= limit) {
          await this.giveUp(jobId);
        }
        return "next";
      }
      case "gone":
        // The try reached no verdict on a fix, so it is closed uncounted; the job ends.
        await this.write(this.tryEnd(jobId, n, "interrupted"));
        this.feedback.delete(jobId);
        await this.write({
          t: "cf-ended",
          jobId,
          at: now(),
          outcome: "cancelled",
          detail: outcome.reason,
        });
        return "next";
    }
  }

  /** His Stop on this job frees the window for the next; any other cut-off ends the pass. */
  private afterCutOff(run: Running): Step {
    return run.cause === "job" && !this.stopped && this.closed === null ? "next" : "end";
  }

  private async giveUp(jobId: string): Promise<void> {
    this.feedback.delete(jobId);
    const jobs = await this.write({
      t: "cf-ended",
      jobId,
      at: this.deps.clock.now(),
      outcome: "gave_up",
    });
    const job = jobs.find((j) => j.id === jobId);
    if (job?.state === "gave_up") this.safely(() => this.deps.onGaveUp(job));
  }

  /**
   * The window's brain, started on first need: the biggest local brain that fits, else the
   * managed server she runs on. Null, with a waiting reason, when there is neither.
   */
  private async ensureBrain(): Promise<FixBrain | null> {
    if (this.brain !== null) return this.brain;
    let free: number | null;
    let candidates: FixBrainCandidate[];
    try {
      free = await this.deps.freeVramBytes();
    } catch {
      free = null;
    }
    try {
      candidates = this.deps.candidates();
    } catch {
      candidates = [];
    }
    const pick = pickFixBrain(candidates, free);
    if (pick === null) {
      const server = this.deps.managedServer();
      if (server === null) {
        this.reason = free === null ? WAIT_VRAM_UNKNOWN : WAIT_NO_FIT;
        return null;
      }
      this.brain = managedServerBrain(server, MANAGED_SERVER);
      return this.brain;
    }
    let brain: FixBrain;
    try {
      brain = await this.startBrainImpl(pick);
    } catch (error) {
      this.reason = `Deferred: the fix brain could not start: ${messageOf(error)}`;
      return null;
    }
    // The window closed or she stopped while it started: it must not outlive them.
    if (this.stopped || this.closed !== null) {
      await brain.stop().catch(() => undefined);
      return null;
    }
    this.brain = brain;
    return brain;
  }

  /** Stops the window's brain, and waits for every stop already under way. */
  private async stopBrain(): Promise<void> {
    const brain = this.brain;
    this.brain = null;
    if (brain !== null) {
      const stopping = brain.stop().catch(() => undefined);
      this.brainStops.add(stopping);
      void stopping.then(() => this.brainStops.delete(stopping));
    }
    await Promise.all([...this.brainStops]);
  }
}

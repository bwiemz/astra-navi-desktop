/**
 * Her code fixes (self-repair part 3) in the daemon, for the self-repair host.
 *
 * - **The switch (D12):** one `CodeFixService` runs while `selfRepair.enabled` is on and her
 *   checkout can take fixes (`checkEligibility`). Turned off, it is stopped; turned on again, a new
 *   one is built, as `stop()` is terminal. Switching is serialised, so quick flips never leave two.
 * - **Faults:** a bug part 2 records in one of her own tools, at a `src/` frame and with an error
 *   name, is queued for a fix; part 2's aside then says she will try to fix it (R49).
 * - **Reports (R48):** each ready fix or give-up is raised as a digestible alert, which Initiative
 *   keeps until he is back, under a key of its own. It is marked told only once he has heard it:
 *   when Initiative has written that key in `alertsRaised`. A start raises again those he never
 *   heard (one lost to a restart, or one Initiative did not take), and marks told those he did.
 * - **The card:** the bodies of the `repair.codeFix.*` RPCs, which the self-repair subsystem names,
 *   and `repair:changed` events with no free text. An applied fix is `inEffect` once the code
 *   this daemon runs holds it (R54): it started after the fix went in, from her source, or from a
 *   bundle built after it.
 *
 * Only fixed wording reaches her (`codeFix/report.ts`). Every call into the service is caught: a
 * journal failure must never take the daemon or part 2 down with it.
 */
import { execFile } from "node:child_process";
import { statSync } from "node:fs";
import { basename } from "node:path";
import { fileURLToPath } from "node:url";
import { readLinuxGpuVram } from "../core/cardWatch.ts";
import { scrubCredentialTokens } from "../core/credentialScrub.ts";
import { probeDreamingWindow } from "../core/dreamingProbe.ts";
import type { EncryptedStore } from "../core/encryptedStore.ts";
import type { MissionSafetyState } from "../core/missions.ts";
import { OWN_CODE_ROOT } from "../core/ownCodeRoot.ts";
import { modelsDir } from "../core/paths.ts";
import type { RepairClock } from "../core/selfRepair/clock.ts";
import {
  undoRefusal,
  type ApplyResult,
  type PcState,
  type UndoResult,
} from "../core/selfRepair/codeFix/apply.ts";
import { listFixBrainCandidates } from "../core/selfRepair/codeFix/brainPick.ts";
import { safeMessage } from "../core/selfRepair/codeFix/brief.ts";
import {
  checkEligibility,
  readStartHead,
  type Eligibility,
} from "../core/selfRepair/codeFix/eligibility.ts";
import { CodeFixJournal } from "../core/selfRepair/codeFix/journal.ts";
import { admit, countedTries, type Admission } from "../core/selfRepair/codeFix/queue.ts";
import { codeFixCheckLine, codeFixRow, codeFixSpoken } from "../core/selfRepair/codeFix/report.ts";
import { CodeFixService, type CodeFixDeps } from "../core/selfRepair/codeFix/service.ts";
import { translateFault } from "../core/selfRepair/codeFix/translate.ts";
import type {
  BaseStamp,
  CodeFault,
  CodeFixEnv,
  CodeFixJob,
} from "../core/selfRepair/codeFix/types.ts";
import type { RepairJob } from "../core/selfRepair/journal.ts";
import { DAY_MS, targetOf } from "../core/selfRepair/report.ts";
import { isPackagedRoot } from "../core/selfRepair/signature.ts";
import type { SupervisorOptions } from "../core/selfRepair/supervisor.ts";
import type { CodeFixList, CodeFixView, RepairChangedEvent } from "../shared/repairEvents.ts";
import type { DaemonRpcContext } from "./ipcServer.ts";
import type { SelfRepairDaemon } from "./selfRepairSubsystem.ts";

const OFF = "Self-repair is turned off in settings.";
const CHECKING = "She is checking whether her code fixes can run here.";
const CHECK_FAILED = "She could not tell whether her code fixes can run here.";
/** A throw while her code fixes were being set up; the real error is in the daemon's log (T11-259). */
const START_FAILED = "Code fixes could not start: something went wrong on her side.";
const NO_SCRATCH = "Code fixes need her scratch folder.";
const NO_LOG = "Her code-fix log could not be opened, so her code fixes stay off for now.";
const LOG_UNREADABLE = "Her code-fix log could not be read just now.";
const NOT_SAVED =
  "Something went wrong on her side, so that may not have gone through. The Repair log shows how it stands.";
const BUILD_RUNNING = "A build is already running.";
const BUILD_DURING_TRY = "She is working on a fix right now, so the build waits until she is done.";
const BUILD_TIMED_OUT = "The build took longer than 5 minutes, so it was stopped.";
const BUILD_DID_NOT_START = "The build could not start.";
/** How `launch.sh` builds her: electron-vite's own bin, run by the checks' Node. */
const BUILD_ENTRY = "node_modules/electron-vite/bin/electron-vite.js";
const BUILD_TIMEOUT_MS = 5 * 60_000;
const BUILD_OUTPUT_CHARS = 4_000;
const BUILD_MAX_BUFFER = 16 * 1024 * 1024;
/** A caller that is not at the PC, whatever channel it names (as `resolveCommunityKeyCallerOrigin`). */
const REMOTE_PRINCIPAL = /^(?:station|phone|remote|plugin|mcp|a2a)[:/]/i;
const NO_DREAMING = { enabled: false, running: false, lastCheckedAt: null };

type Params = Record<string, unknown>;
type DreamingNow = ReturnType<CodeFixDeps["dreaming"]>;

/** Test seams; left out, the real ones. */
export type CodeFixSeams = {
  /** Left out, `checkEligibility` on the folder her own code runs from. */
  eligibility?: () => Promise<Eligibility>;
  /**
   * HEAD as the daemon started, read once when the host is made (T11-256). Left out, the real
   * read of the folder her own code runs from, or none when `eligibility` is a stand-in.
   */
  startHead?: () => Promise<BaseStamp | null>;
  /** Left out, `new CodeFixService(deps)`. */
  makeService?: (deps: CodeFixDeps) => CodeFixService;
  /** Where her running code was loaded from; left out, `OWN_CODE_ROOT` (`src/` from source). */
  ownCodeRoot?: string;
  /**
   * When the bundle she runs from was last written, or null when it cannot be read; asked once,
   * at start, and only when she runs from a bundle. Left out, this file's own mtime: built, it is
   * the bundle.
   */
  bundleMtime?: () => number | null;
};

export type CodeFixHostOptions = {
  daemon: Pick<
    SelfRepairDaemon,
    | "getDataDir"
    | "getConfigStore"
    | "getScratchDir"
    | "getMissions"
    | "getDreamingStatus"
    | "getCustomBrainManager"
    | "getGameWatch"
    | "getBrain"
    | "getInitiative"
  >;
  journalFile: string;
  clock: RepairClock;
  /** Part 2's switch and try limit, read live. */
  enabled: () => boolean;
  maxAttempts: () => number;
  /** The managed llama-server, only while her replies come from it. */
  managedServer: CodeFixDeps["managedServer"];
  /** Part 2's `repair:changed` broadcast. */
  broadcast: (event: RepairChangedEvent) => void;
  seams?: CodeFixSeams;
};

export interface CodeFixHost {
  /** For the supervisor: a fault's frames as `src/` positions, while code fixes run here. */
  readonly translateFault: NonNullable<SupervisorOptions["translateFault"]>;
  /** Seals her code-fix log with her store, before anything is written to it. Never throws. */
  open(store: EncryptedStore): Promise<void>;
  /** Follows part 2's switch: builds the service when it turned on, stops it when off. */
  followSwitch(): void;
  /** Queues a fix for a bug part 2 found in one of her own tools, when it is one she can fix. */
  noteOutcome(job: RepairJob): void;
  /** True when `noteOutcome` would take this job's fault now: she will try to fix it (R49). */
  willTake(job: RepairJob): boolean;
  /**
   * True when this job's fault is one whose fix is applied in his folder but not yet in the code
   * she runs (I2): `noteOutcome` joins that fix, and she says it takes effect at her next start.
   */
  fixAwaitsStart(job: RepairJob): boolean;
  /** Marks told each ready fix or give-up he has now heard (its key is in `alertsRaised`). */
  noteHeard(): void;
  /** The `self_check` line for her newest code-fix job, or null when there is none. */
  checkLine(): { ok: boolean; detail: string } | null;
  /** Resolves once switching and every report and record started so far have settled. */
  settled(): Promise<void>;
  /** Stops the service for good (it aborts a running try and stops the brain). */
  stop(): Promise<void>;
  list(): Promise<CodeFixList>;
  apply(params: Params, ctx: DaemonRpcContext): Promise<ApplyResult>;
  undo(params: Params, ctx: DaemonRpcContext): Promise<UndoResult>;
  /**
   * `ok` false when the job was in no state for it, so nothing changed (T12-292); `applied` when
   * her fix was already in his folder and is now recorded applied, not discarded (close round).
   */
  discard(params: Params): Promise<{ ok: boolean; applied?: true }>;
  stopJob(params: Params): Promise<{ ok: boolean }>;
  tryAgain(params: Params): Promise<{ ok: boolean }>;
  build(params: Params, ctx: DaemonRpcContext): Promise<{ ok: boolean; output: string }>;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function textParam(params: Params, name: string): string {
  const value = params[name];
  if (typeof value !== "string" || value.length === 0) {
    throw new Error(`"${name}" must be a non-empty string.`);
  }
  return value;
}

/**
 * The channel his click came on (R40): her window on this PC only when the request says so and
 * the caller is not his phone, a station, a plugin or another remote principal.
 */
function channelOf(params: Params, ctx: DaemonRpcContext): string {
  const { principal } = ctx;
  const remote = typeof principal === "string" && REMOTE_PRINCIPAL.test(principal.trim());
  return params["channel"] === "pc_local_console" && !remote ? "pc_local_console" : "remote";
}

/** The fault to fix for a part 2 job, or null when it is not a bug she can fix in `src/`. */
function faultOf(job: RepairJob, base: BaseStamp, now: number): CodeFault | null {
  const target = targetOf(job.target);
  const suspect = job.codeSuspect;
  if (job.outcome !== "needs_code_fix" || target?.kind !== "tool" || suspect === undefined) {
    return null;
  }
  const { errorName, topFrame } = suspect;
  if (errorName === undefined || !topFrame.startsWith("src/")) return null;
  const message = safeMessage(job.detail);
  return {
    tool: target.tool,
    errorName,
    topFrame,
    callers: suspect.callers ?? [],
    ...(message === undefined ? {} : { message }),
    base,
    recordedAt: job.endedAt ?? now,
  };
}

/**
 * Initiative's key for one outcome of a job (R48), so each is raised and heard on its own: a fix
 * made again after Try again or a re-make, and a give-up, each come after at least one more try.
 * The outcome is in it too: a re-made fix that gives up at the try limit, before any new try, has
 * the same number of tries as the ready fix before it.
 */
function outcomeKey(job: CodeFixJob): string {
  return `code-fix:${job.id}:${job.tries.length}:${job.state}`;
}

const untoldOutcome = (job: CodeFixJob): boolean =>
  !job.told && (job.state === "ready" || job.state === "gave_up");

/** True when her code runs from her source (`src/`), not from a built or packaged bundle. */
function runsFromSource(ownCodeRoot: string): boolean {
  return !isPackagedRoot(ownCodeRoot) && basename(ownCodeRoot) === "src";
}

/** This file's mtime: when built, the bundle's. Null when it cannot be read. */
function ownFileMtime(): number | null {
  try {
    return statSync(fileURLToPath(import.meta.url)).mtimeMs;
  } catch {
    return null;
  }
}

/** One job for the card, from her log's fields only; `inEffect` judges an applied fix's time. */
function viewOf(
  job: CodeFixJob,
  now: number,
  maxAttempts: number,
  inEffect: (appliedAt: number) => boolean,
): CodeFixView {
  const { ready, applied, undone } = job;
  return {
    id: job.id,
    state: job.state,
    summary: codeFixRow(job, now),
    tool: job.fault.tool,
    frame: job.fault.topFrame,
    errorName: job.fault.errorName,
    tries: job.tries.map(({ n, result, stage, summary }) => ({ n, result, stage, summary })),
    counted: countedTries(job),
    maxAttempts,
    ...(ready === null
      ? {}
      : {
          ready: {
            diff: ready.patch,
            test: ready.test,
            note: ready.note,
            checks: [...ready.checks],
            brain: ready.brain,
            swallowsError: ready.swallowsError,
            digest: ready.digest,
          },
        }),
    ...(applied === null
      ? {}
      : {
          applied: {
            branch: applied.branch,
            detachedHead: applied.detachedHead,
            inEffect: inEffect(applied.at),
          },
        }),
    ...(undone === null
      ? {}
      : { undone: { commit: undone.commit, inEffect: inEffect(undone.at) } }),
    ...(job.detail === null ? {} : { detail: job.detail }),
  };
}

/** `electron-vite build` in his checkout (R43): no shell, 5 minutes, the end of what it wrote. */
function runBuild(env: CodeFixEnv): Promise<{ ok: boolean; output: string }> {
  return new Promise((resolve) => {
    execFile(
      env.nodeBinary,
      [BUILD_ENTRY, "build"],
      {
        cwd: env.checkoutRoot,
        timeout: BUILD_TIMEOUT_MS,
        maxBuffer: BUILD_MAX_BUFFER,
        encoding: "utf8",
        windowsHide: true,
      },
      (error, stdout, stderr) => {
        const said = scrubCredentialTokens(`${stdout}${stderr}`).trim();
        const timedOut =
          error !== null &&
          error.killed === true &&
          error.code !== "ERR_CHILD_PROCESS_STDIO_MAXBUFFER";
        const note = timedOut
          ? BUILD_TIMED_OUT
          : error !== null && said === ""
            ? BUILD_DID_NOT_START
            : null;
        const room = note === null ? BUILD_OUTPUT_CHARS : BUILD_OUTPUT_CHARS - note.length - 1;
        const tail = said.slice(-room);
        const output = note === null ? tail : tail === "" ? note : `${tail}\n${note}`;
        resolve({ ok: error === null, output });
      },
    );
  });
}

export function createCodeFixHost(opts: CodeFixHostOptions): CodeFixHost {
  const { daemon, clock } = opts;
  const journal = new CodeFixJournal(opts.journalFile);
  /** This daemon's start, and when the bundle it runs was built (null from source, or unread). */
  const startedAt = clock.now();
  const fromSource = runsFromSource(opts.seams?.ownCodeRoot ?? OWN_CODE_ROOT);
  const bundleBuiltAt = fromSource ? null : (opts.seams?.bundleMtime ?? ownFileMtime)();
  /** The code this daemon runs holds a fix applied at `appliedAt` (R54). */
  const inEffect = (appliedAt: number): boolean =>
    startedAt > appliedAt && (fromSource || (bundleBuiltAt !== null && bundleBuiltAt > appliedAt));
  /** An applied fix the code she runs does not hold yet: the same fault joins it (I2). */
  const notRunning = (job: CodeFixJob): boolean =>
    job.applied !== null && !inEffect(job.applied.at);
  let logOpen = false;
  let service: CodeFixService | null = null;
  let env: CodeFixEnv | null = null;
  /**
   * HEAD as this daemon started, read now (spec §5.8 step 2, T11-256): the code that runs is from
   * it. Unread (null), the first eligible check stamps it instead.
   */
  const startHead: Promise<BaseStamp | null> = (async () => {
    const read =
      opts.seams?.startHead ??
      (opts.seams?.eligibility === undefined
        ? () => readStartHead({ ownCodeRoot: OWN_CODE_ROOT })
        : () => Promise.resolve(null));
    try {
      return await read();
    } catch {
      return null;
    }
  })();
  let startBase: BaseStamp | null = null;
  /** Why code fixes do not run, while the switch is on. */
  let reason: string | null = null;
  /** Her log as last read, for the sync self-check line. */
  let known: CodeFixJob[] = [];
  /** Each job as last broadcast, so only a job that changed is sent. */
  const sent = new Map<string, string>();
  let stopped = false;
  /** The switch as last followed, how often it was turned on, and the turn-on last checked for. */
  let followed = false;
  let turnedOn = 0;
  let checkedFor = -1;
  let switching: Promise<void> = Promise.resolve();
  const pending = new Set<Promise<void>>();
  let building = false;
  /** Outcomes he has heard whose `cf-told` is being written, so it is written once. */
  const marking = new Set<string>();

  /** A background call into the service: its failure is said in one line, never thrown. */
  const background = (what: string, work: Promise<unknown>): void => {
    const run = work.then(
      () => undefined,
      (error: unknown) => {
        console.warn(`[self-repair] ${what}:`, messageOf(error));
      },
    );
    pending.add(run);
    void run.then(() => pending.delete(run));
  };

  const remember = (jobs: CodeFixJob[]): void => {
    known = jobs;
    for (const job of jobs) sent.set(job.id, JSON.stringify(job));
  };

  /** The service's change: each job that changed goes to the card, with no free text (R44). */
  const changed = (jobs: CodeFixJob[]): void => {
    known = jobs;
    for (const job of jobs) {
      const now = JSON.stringify(job);
      if (sent.get(job.id) === now) continue;
      sent.set(job.id, now);
      opts.broadcast({
        jobId: job.id,
        kind: "own-tool",
        phase: "code_fix",
        attempt: countedTries(job),
        maxAttempts: opts.maxAttempts(),
      });
    }
  };

  /** The keys of the alerts he has heard, as Initiative writes them down (R48). */
  const heardKeys = (): Readonly<Record<string, number>> => {
    try {
      return daemon.getConfigStore().value.alertsRaised;
    } catch {
      return {};
    }
  };

  /** Each untold outcome he has heard is marked told; the rest are left for their alert. */
  const markHeard = (from: CodeFixService): void => {
    const heard = heardKeys();
    for (const job of from.jobs()) {
      if (!untoldOutcome(job)) continue;
      const key = outcomeKey(job);
      if (!Object.hasOwn(heard, key) || marking.has(key)) continue;
      marking.add(key);
      const write = from.markTold(job.id).finally(() => marking.delete(key));
      background("a code-fix report he heard could not be marked as told", write);
    }
  };

  /**
   * Tells him of an outcome (R48): a digestible alert Initiative keeps until he is back. It is
   * marked told only once he has heard it (`markHeard`); one Initiative did not take, or lost to
   * a restart before he heard it, stays untold, and the next start raises it again.
   */
  const tell = (from: CodeFixService, job: CodeFixJob): void => {
    const text = codeFixSpoken(job);
    const initiative = daemon.getInitiative();
    if (text === null || initiative === null) return;
    const key = outcomeKey(job);
    if (!Object.hasOwn(heardKeys(), key)) {
      try {
        initiative.raise({
          kind: "alert",
          urgency: "digestible",
          key,
          target: "code-fix",
          text,
          plain: text,
          requested: false,
        });
      } catch (error) {
        console.warn("[self-repair] a code-fix report could not be raised:", messageOf(error));
        return;
      }
    }
    // Heard already (before a restart cut off its note, or told as it was raised).
    markHeard(from);
  };

  const scratchFolder = (): string | null => {
    try {
      return daemon.getScratchDir?.() ?? null;
    } catch {
      return null;
    }
  };

  /** Dreaming goes first; a status that cannot be read counts as dreaming running. */
  const dreaming = (): DreamingNow => {
    let status: ReturnType<NonNullable<SelfRepairDaemon["getDreamingStatus"]>> | undefined;
    try {
      status = daemon.getDreamingStatus?.();
    } catch {
      return { enabled: true, running: true, lastCheckedAt: null };
    }
    if (status === undefined) return NO_DREAMING;
    const at = status.lastCheckedAt === null ? Number.NaN : Date.parse(status.lastCheckedAt);
    return {
      enabled: status.enabled,
      running: status.running,
      lastCheckedAt: Number.isNaN(at) ? null : at,
    };
  };

  const pcState = (): PcState => {
    let safety: MissionSafetyState | null;
    try {
      safety = daemon.getMissions?.()?.getEffectiveSafetyState() ?? null;
    } catch {
      safety = null;
    }
    return { away: safety?.away === true, safety };
  };

  const depsFor = (
    runEnv: CodeFixEnv,
    scratchDir: string,
    self: () => CodeFixService | null,
  ): CodeFixDeps => {
    const dataDir = daemon.getDataDir();
    const told = (job: CodeFixJob): void => {
      const from = self();
      if (from !== null) tell(from, job);
    };
    return {
      journal,
      env: runEnv,
      scratchDir,
      dataDir,
      clock,
      maxAttempts: opts.maxAttempts,
      probe: () =>
        probeDreamingWindow({
          enabled: true,
          yieldToGames: true,
          gameActive: (daemon.getGameWatch()?.current() ?? null) !== null,
          // A phone turn is a turn too.
          conversationActive: daemon.getBrain()?.isTurnActive() === true,
          lastTurnEndedAtMs: 0,
        }),
      dreaming,
      freeVramBytes: async () => (await readLinuxGpuVram())?.freeVramBytes ?? null,
      candidates: () =>
        listFixBrainCandidates(modelsDir(dataDir), daemon.getCustomBrainManager?.() ?? undefined),
      managedServer: opts.managedServer,
      notRunning,
      onChanged: changed,
      onReady: told,
      onGaveUp: told,
    };
  };

  const build = async (): Promise<void> => {
    reason = CHECKING;
    if (!logOpen) {
      reason = NO_LOG;
      return;
    }
    const scratchDir = scratchFolder();
    if (scratchDir === null) {
      reason = NO_SCRATCH;
      return;
    }
    let found: Eligibility;
    try {
      found = await (
        opts.seams?.eligibility ?? (() => checkEligibility({ ownCodeRoot: OWN_CODE_ROOT }))
      )();
    } catch (error) {
      console.warn("[self-repair] could not check whether code fixes can run:", messageOf(error));
      reason = CHECK_FAILED;
      return;
    }
    if (stopped || !opts.enabled()) return;
    if (!found.ok) {
      reason = found.reason;
      return;
    }
    startBase ??= (await startHead) ?? found.env.base;
    if (stopped || !opts.enabled()) return;
    const runEnv: CodeFixEnv = { ...found.env, base: startBase };
    let made: CodeFixService | null = null;
    try {
      const deps = depsFor(runEnv, scratchDir, () => made);
      made = (opts.seams?.makeService ?? ((d: CodeFixDeps) => new CodeFixService(d)))(deps);
    } catch (error) {
      console.warn("[self-repair] her code fixes could not be set up:", messageOf(error));
      reason = START_FAILED;
      return;
    }
    service = made;
    env = runEnv;
    reason = null;
    try {
      await made.start();
    } catch (error) {
      console.warn("[self-repair] her code fixes did not start:", messageOf(error));
      // Not left half-started: a plain reason, and the next turn-on tries again (T11-259).
      const failed = made;
      if (service === failed) {
        service = null;
        env = null;
        reason = START_FAILED;
      }
      await failed.stop().catch(() => undefined);
      return;
    }
    // A fix made, or a give-up, that he has not heard of: a restart came first, or Initiative did
    // not take it. One he did hear, whose note a restart cut off, is only marked told.
    for (const job of made.jobs()) {
      if (untoldOutcome(job)) tell(made, job);
    }
  };

  const tearDown = async (): Promise<void> => {
    const live = service;
    if (live === null) return;
    try {
      await live.stop();
    } catch (error) {
      console.warn("[self-repair] her code fixes did not stop cleanly:", messageOf(error));
    }
    if (service === live) {
      service = null;
      env = null;
      reason = null;
    }
  };

  /** One switching step: the service matches the switch as it is now (R39). */
  const reconcile = async (): Promise<void> => {
    if (stopped || !opts.enabled()) {
      await tearDown();
      return;
    }
    // Eligibility is checked once per turn-on; an unrelated change of settings does not redo it.
    if (service !== null || checkedFor === turnedOn) return;
    checkedFor = turnedOn;
    await build();
  };

  const currentReason = (): string => (opts.enabled() ? (reason ?? CHECKING) : OFF);

  const running = (): CodeFixService => {
    if (service !== null && opts.enabled()) return service;
    throw new Error(currentReason());
  };

  /** A call his click makes: a failure becomes one plain sentence (the real one is logged). */
  const answer = async <T>(work: Promise<T>): Promise<T> => {
    try {
      return await work;
    } catch (error) {
      console.warn("[self-repair] a code-fix request did not go through:", messageOf(error));
      throw new Error(NOT_SAVED, { cause: error });
    }
  };

  /** How the running service's queue would take this part 2 job's fault now, or null. */
  const admissionOf = (job: RepairJob): Admission | null => {
    const live = service;
    if (live === null || env === null || !opts.enabled()) return null;
    const now = clock.now();
    const fault = faultOf(job, env.base, now);
    return fault === null ? null : admit(live.jobs(), fault, now, notRunning);
  };

  const settled = async (): Promise<void> => {
    for (;;) {
      const step = switching;
      const work = [...pending];
      await step;
      await Promise.all(work);
      if (step === switching && [...pending].every((p) => work.includes(p))) return;
    }
  };

  return {
    translateFault: (frames) => (env === null ? null : translateFault(frames, env.checkoutRoot)),
    open: async (store) => {
      try {
        await journal.useEncryptedStore(store);
        logOpen = true;
        remember(await journal.jobs());
      } catch (error) {
        console.warn("[self-repair] her code-fix log could not be opened:", messageOf(error));
      }
    },
    followSwitch: () => {
      const on = opts.enabled();
      if (stopped || on === followed) return;
      followed = on;
      if (on) turnedOn += 1;
      switching = switching.then(reconcile).catch((error: unknown) => {
        console.warn("[self-repair] her code fixes could not follow the switch:", messageOf(error));
      });
    },
    noteOutcome: (job) => {
      const live = service;
      if (live === null || env === null || !opts.enabled()) return;
      const fault = faultOf(job, env.base, clock.now());
      if (fault === null) return;
      background("a bug in her own code could not be queued for a fix", live.enqueue(fault));
    },
    willTake: (job) => {
      const admission = admissionOf(job);
      // A fault whose fix he discarded lately is not tried again (the queue's quiet), and one
      // whose fix is already in his folder needs no new try (I2).
      return admission !== null && admission.kind !== "quiet" && admission.kind !== "applied";
    },
    fixAwaitsStart: (job) => admissionOf(job)?.kind === "applied",
    noteHeard: () => {
      const live = service;
      if (live !== null && !stopped) markHeard(live);
    },
    checkLine: () => {
      const newest = known.at(-1);
      if (newest === undefined) return null;
      // Part 2's window: a job that ended more than a day ago has no line (T11-257).
      const endedAt = newest.undone?.at ?? newest.applied?.at ?? newest.endedAt;
      if (endedAt !== null && clock.now() - endedAt > DAY_MS) return null;
      return { ok: newest.state !== "gave_up", detail: codeFixCheckLine(newest) };
    },
    settled,
    stop: async () => {
      stopped = true;
      await switching;
      await tearDown();
      await settled();
    },
    list: async () => {
      let jobs: CodeFixJob[] = [];
      if (logOpen) {
        try {
          jobs = await journal.jobs();
        } catch (error) {
          console.warn("[self-repair] her code-fix log could not be read:", messageOf(error));
          throw new Error(LOG_UNREADABLE, { cause: error });
        }
        known = jobs;
      }
      const enabled = opts.enabled();
      const live = enabled ? service : null;
      const waiting = live?.waitingReason() ?? null;
      const now = clock.now();
      const limit = opts.maxAttempts();
      return {
        enabled,
        eligible: live !== null,
        ...(live === null ? { reason: currentReason() } : {}),
        ...(waiting === null ? {} : { waiting }),
        jobs: [...jobs].reverse().map((job) => viewOf(job, now, limit, inEffect)),
      };
    },
    apply: async (params, ctx) => {
      const live = running();
      const jobId = textParam(params, "jobId");
      const digest = textParam(params, "digest");
      return answer(live.apply(jobId, { digest, channel: channelOf(params, ctx) }, pcState()));
    },
    undo: async (params, ctx) => {
      const live = running();
      const jobId = textParam(params, "jobId");
      return answer(live.undo(jobId, { channel: channelOf(params, ctx) }, pcState()));
    },
    discard: async (params) => {
      const live = running();
      const done = await answer(live.discard(textParam(params, "jobId")));
      return done === "applied" ? { ok: false, applied: true } : { ok: done === "discarded" };
    },
    stopJob: async (params) => {
      const live = running();
      return { ok: await answer(live.stopJob(textParam(params, "jobId"))) };
    },
    tryAgain: async (params) => {
      const live = running();
      return { ok: await answer(live.tryAgain(textParam(params, "jobId"))) };
    },
    build: async (params, ctx) => {
      const live = running();
      const runEnv = env;
      if (runEnv === null) throw new Error(currentReason());
      // Building runs code from his checkout: the PC checks of Undo (R43).
      const refusal = undoRefusal({ channel: channelOf(params, ctx) }, pcState());
      if (refusal !== null) throw new Error(refusal);
      if (building) throw new Error(BUILD_RUNNING);
      if (live.jobs().some((job) => job.state === "working")) throw new Error(BUILD_DURING_TRY);
      building = true;
      try {
        return await runBuild(runEnv);
      } finally {
        building = false;
      }
    },
  };
}

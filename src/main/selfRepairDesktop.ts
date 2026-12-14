/**
 * The desktop app's self-repair host: a second repair supervisor (host "desktop") for the voice
 * and microphone he uses in the desktop app. It keeps nothing of its own. The journal, his
 * settings and the reports stay in the daemon, reached through a link: the daemon is the journal's
 * one writer, and it checks every record the desktop sends.
 */
import { z } from "zod";
import { HOLD_CAP_MS } from "../core/interruptionHold.ts";
import { createRealClock, realClock, type RepairClock } from "../core/selfRepair/clock.ts";
import { RepairCallLate, withRepairDeadline } from "../core/selfRepair/deadline.ts";
import type { JournalRecord, RepairJob } from "../core/selfRepair/journal.ts";
import { targetKey } from "../core/selfRepair/labels.ts";
import { jobLabel, plainReport } from "../core/selfRepair/report.ts";
import type { FailureSignature } from "../core/selfRepair/signature.ts";
import {
  GATE_RECHECK_MS,
  RepairSupervisor,
  type PastJob,
  type RepairJournalLike,
  type RepairTarget,
} from "../core/selfRepair/supervisor.ts";
import { hearingTarget, voiceTarget } from "../core/selfRepair/targets/voiceAndHearing.ts";
import type { VoiceController } from "./voiceControl.ts";

/** His repair settings and the gates, as the daemon reads them (`repair.hostState`). */
export type RepairHostState = {
  gpuFree: boolean;
  safeMode: boolean;
  enabled: boolean;
  maxAttempts: number;
  held: boolean;
};

type FixStats = Map<string, { verified: number; failedInARow: number }>;

/** The daemon, as the desktop host reaches it. */
export interface DaemonRepairLink {
  record(r: JournalRecord): Promise<void>;
  report(job: RepairJob): Promise<void>;
  hostState(): Promise<RepairHostState>;
  fixStats(sig: FailureSignature): Promise<FixStats>;
  barred(sig: FailureSignature): Promise<Set<string>>;
  /** The jobs in the daemon's journal, as far as the quiet rule reads them (Minor 1). */
  pastJobs(): Promise<PastJob[]>;
}

type RpcCall = (method: string, params: Record<string, unknown>) => Promise<unknown>;

const hostStateSchema = z.object({
  gpuFree: z.boolean(),
  safeMode: z.boolean(),
  enabled: z.boolean(),
  maxAttempts: z.number(),
  held: z.boolean(),
});
// The daemon sends its Map and Set as arrays.
const fixStatsSchema = z.array(
  z.tuple([z.string(), z.object({ verified: z.number(), failedInARow: z.number() })]),
);
const barredSchema = z.array(z.string());
const pastJobSchema = z.object({
  target: z.string(),
  host: z.string(),
  outcome: z.string().nullable(),
  endedAt: z.number().nullable(),
});
const listedSchema = z.object({ jobs: z.array(z.unknown()) });

/**
 * Each read and report has a deadline (`withRepairDeadline`): her IPC client waits for an answer
 * as long as its connection lasts, and one that never comes would hold up this host's settings
 * match and its gates for good. A late one fails like a dropped link, which the host survives.
 *
 * A record has none. It is a write her daemon may still make after any deadline, and the
 * supervisor acts on a failed write (it ends the job), so a slow one given up on would leave a
 * fix that worked reported as given up, or a job left open in her log. What waits on records is
 * bounded where it waits instead: the host's start record and its stop (`createDesktopSelfRepair`).
 */
function rpcLink(raw: RpcCall, clock: RepairClock): DaemonRepairLink {
  const call: RpcCall = (method, params) => withRepairDeadline(method, raw(method, params), clock);
  return {
    record: async (record) => {
      await raw("repair.record", { record });
    },
    report: async (job) => {
      await call("repair.report", { job: job.id });
    },
    hostState: async () => hostStateSchema.parse(await call("repair.hostState", {})),
    fixStats: async (signature) =>
      new Map(fixStatsSchema.parse(await call("repair.fixStats", { signature }))),
    barred: async (signature) =>
      new Set(barredSchema.parse(await call("repair.barred", { signature }))),
    pastJobs: async () => {
      const { jobs } = listedSchema.parse(await call("repair.list", {}));
      // A job this app cannot read (a daemon of another version) is left out, not the rest.
      return jobs.flatMap((job) => {
        const parsed = pastJobSchema.safeParse(job);
        return parsed.success ? [parsed.data] : [];
      });
    },
  };
}

/** The daemon in this process: its self-repair RPC handlers, called directly. */
export function embeddedLink(
  daemon: {
    invokeRpc(method: string, params?: Record<string, unknown>): Promise<unknown>;
  },
  clock: RepairClock = realClock,
): DaemonRepairLink {
  return rpcLink((method, params) => daemon.invokeRpc(method, params), clock);
}

/** The background daemon the app attached to, over its socket. */
export function attachedLink(
  client: {
    call(method: string, params?: Record<string, unknown>): Promise<unknown>;
  },
  clock: RepairClock = realClock,
): DaemonRepairLink {
  return rpcLink((method, params) => client.call(method, params), clock);
}

/** The main window's end-of-session event (Windows only; elsewhere it never comes). */
export interface SessionEndSource {
  on(event: "session-end", listener: () => void): unknown;
  removeListener(event: "session-end", listener: () => void): unknown;
}

export interface DesktopSelfRepairDeps {
  voice: Pick<VoiceController, "repair">;
  link: DaemonRepairLink;
  clock?: RepairClock;
  /** Shown when a repair gave up and the daemon could not be told. */
  showNotice: (text: string) => void;
  mainWindow?: () => SessionEndSource | null;
}

export interface DesktopSelfRepair {
  /** A voice or listening error: the kind only. A probe confirms it before anything runs. */
  hint(kind: "voice-error" | "hearing-error"): void;
  stop(): Promise<void>;
}

/** How often his settings are read again, and an unanswered start tried again. */
const RECONCILE_MS = 60_000;
const POLL_MS = 60_000;
/**
 * A hold this app still reads after this long has ended unseen: her brain ends every hold by
 * `HOLD_CAP_MS`, and 15 s more is room for the word of it to arrive. That word can be lost (a link
 * that came back without its events), and voice and hearing repairs must not wait on it for ever.
 */
const HOLD_BOUND_MS = HOLD_CAP_MS + 15_000;
/** A hold read again this long after the last reading is a new one: waiting gates read every 5 s. */
const HOLD_READ_GAP_MS = 3 * GATE_RECHECK_MS;
const VOICE_KEY = targetKey({ kind: "voice", host: "desktop" });
const HEARING_KEY = targetKey({ kind: "hearing", host: "desktop" });

export function createDesktopSelfRepair(deps: DesktopSelfRepairDeps): DesktopSelfRepair {
  const { link } = deps;
  const clock = deps.clock ?? createRealClock();
  const { repair } = deps.voice;

  let last: RepairHostState | null = null;
  let hostStarted = false;
  let active = false;
  let stopped = false;
  let stopping: Promise<void> | null = null;
  let reconciling: Promise<void> = Promise.resolve();
  let reporting: Promise<void> = Promise.resolve();
  /** The host-start record, while it is on its way to the daemon. */
  let starting: Promise<void> | null = null;
  /** The hold check's own read of the daemon, while one is out: never more than one at a time. */
  let refreshing: Promise<unknown> | null = null;
  const tickCtl = new AbortController();

  /** The daemon's settings now, or the last it gave when it cannot be reached (Task 4, I2). */
  const state = async (): Promise<RepairHostState | null> => {
    try {
      last = await link.hostState();
    } catch {
      // Keep the last known state.
    }
    return last;
  };

  /**
   * A hold, as the gates take it: true for at most `HOLD_BOUND_MS` of unbroken readings, then false
   * (said once in the log) until it reads false, or is read again after a gap, as a new hold.
   */
  const boundedHold = (what: string, read: () => boolean): (() => boolean) => {
    let since: number | null = null;
    let lastRead = 0;
    let told = false;
    return () => {
      const now = clock.now();
      if (!read()) {
        since = null;
        return false;
      }
      if (since === null || now - lastRead > HOLD_READ_GAP_MS) {
        since = now;
        told = false;
      }
      lastRead = now;
      if (now - since <= HOLD_BOUND_MS) return true;
      if (!told) {
        told = true;
        console.warn(
          `[self-repair] ${what} has lasted longer than any hold can: voice and hearing repairs go ahead.`,
        );
      }
      return false;
    };
  };

  // The link is this supervisor's journal: every record goes to the daemon, which writes it.
  const unsaved = new Set<Promise<void>>();
  const journal: RepairJournalLike = {
    append: (record) => {
      // A stop with no start would make the last run's open attempts read as a clean end.
      if (record.t === "host-stop" && !hostStarted) return Promise.resolve();
      const sent = link.record(record);
      const settled = sent.then(
        () => undefined,
        () => undefined,
      );
      unsaved.add(settled);
      void settled.then(() => unsaved.delete(settled));
      return sent;
    },
    // At a stop. Records still out by the deadline are left to land on their own: a daemon that
    // stopped answering must not hold up the stop (the supervisor goes on to its end).
    whenSaved: async () => {
      await withRepairDeadline(
        "repair.record",
        Promise.all([...unsaved]).then(() => undefined),
        clock,
      );
    },
    fixStats: (sig) => link.fixStats(sig),
    barred: (sig) => link.barred(sig),
  };

  const report = (job: RepairJob): void => {
    // A stopped repair says nothing, as in the daemon.
    if (job.outcome === "cancelled") return;
    reporting = reporting.then(async () => {
      try {
        await link.report(job);
      } catch {
        // The daemon cannot say it, so a repair that ended badly is shown here.
        if (job.outcome !== "gave_up" && job.outcome !== "needs_code_fix") return;
        try {
          deps.showNotice(plainReport(job, jobLabel(job), last?.maxAttempts));
        } catch {
          // Nothing more can be done.
        }
      }
    });
  };

  const supervisor = new RepairSupervisor({
    host: "desktop",
    journal,
    clock,
    // Read fresh before each try, not from the minute's settings read: a limit he lowers during
    // a job holds at the next try. Unanswered, the supervisor keeps its last good limit.
    maxAttempts: async () => {
      const now = await state();
      if (now === null) throw new Error("The daemon has not said how many attempts to make.");
      return now.maxAttempts;
    },
    gpuFree: async () => (await state())?.gpuFree === true,
    // 8B-1: voice and hearing repairs wait while her brain holds its work for his words (as this
    // voice asked, or as the daemon says) or her speech is paused for his barge-in, never longer
    // than a hold can last.
    isHeld: boundedHold("A hold on her work", () => {
      if (repair.held()) return true;
      if (last?.held !== true) return false;
      // Read again for the next check: a hold that ended is seen then, not at the next tick. One
      // read at a time: an answer that never comes must not pile up a call at every check.
      refreshing ??= state().finally(() => {
        refreshing = null;
      });
      return true;
    }),
    isSpeakerPaused: boundedHold("Her speech paused for his barge-in", () =>
      repair.speakerPaused(),
    ),
    // With no answer yet the supervisor waits: safe mode never fails open.
    safeMode: async () => {
      const now = await state();
      if (now === null) throw new Error("The daemon has not said whether safe mode is on.");
      return now.safeMode;
    },
    onOutcome: report,
  });

  /** Task 8's target, plus what only the desktop knows: when a rebuild would cut him off. */
  const desktopTarget = (target: RepairTarget): RepairTarget => {
    // Mutated, not spread: the target's GPU flags are getters that must stay live.
    const probe = target.probe.bind(target);
    // Turned off in his settings since the last read: nothing new starts.
    target.probe = async () => ((await state())?.enabled === true ? probe() : { state: "off" });
    target.inUse = () => repair.inUse();
    return target;
  };

  let watched: SessionEndSource | null = null;
  const onSessionEnd = (): void => {
    // R4: Windows may end the app before a clean stop finishes. Best effort; nothing relies on it.
    void journal
      .append({ t: "host-stop", host: "desktop", at: clock.now() })
      .catch(() => undefined);
    void stop();
  };
  const watchWindow = (win: SessionEndSource | null): void => {
    if (win === watched) return;
    try {
      watched?.removeListener("session-end", onSessionEnd);
    } catch {
      // A window already gone holds no listener.
    }
    watched = win;
    win?.on("session-end", onSessionEnd);
  };

  /** Minor 1: a give-up from before the app restarted keeps the next one quiet for 24 hours. */
  const seedQuietRule = async (): Promise<void> => {
    try {
      supervisor.seedGiveUps(await link.pastJobs());
    } catch (error) {
      console.warn(
        "[self-repair] the desktop could not read past repairs, so a give-up from before it restarted may be said again:",
        error instanceof Error ? error.message : String(error),
      );
    }
  };

  /** Starts the run, then matches targets and the poll to his settings. */
  const reconcile = async (): Promise<void> => {
    if (stopped) return;
    watchWindow(deps.mainWindow?.() ?? null);
    const now = await state();
    if (stopped) return;
    if (!hostStarted) {
      // First, before any job: the daemon judges the last run's open attempts by it. Sent once
      // and waited for again at each match until it lands: a second host-start, landing after a
      // late first, would wipe what the daemon knows of the last run's unclean end.
      starting ??= journal.append({ t: "host-start", host: "desktop", at: clock.now() });
      try {
        await withRepairDeadline("repair.record", starting, clock);
        hostStarted = true;
      } catch (error) {
        // Refused, or the link dropped: sent again at the next match. Still on its way: waited
        // for again then.
        if (!(error instanceof RepairCallLate)) starting = null;
        return;
      } finally {
        if (hostStarted) starting = null;
      }
      // Not waited for: a give-up takes a whole ladder of tries, and a read that never answers
      // must not hold up the run. A seed that lands late never undoes a give-up made since.
      void seedQuietRule();
    }
    if (stopped) return;
    if (now?.enabled === true) {
      if (active) return;
      active = true;
      supervisor.addTarget(desktopTarget(voiceTarget("desktop", repair.voice, clock)));
      supervisor.addTarget(
        desktopTarget(hearingTarget("desktop", repair.hearing, clock, repair.voice)),
      );
      supervisor.startPolling(POLL_MS);
    } else if (active) {
      active = false;
      supervisor.stopPolling();
      supervisor.removeTarget(VOICE_KEY);
      supervisor.removeTarget(HEARING_KEY);
    }
  };

  const runReconcile = (): Promise<void> => {
    reconciling = reconciling.then(reconcile).catch((error: unknown) => {
      console.warn("[self-repair] the desktop could not match repairs to the settings:", error);
    });
    return reconciling;
  };

  const tick = async (): Promise<void> => {
    while (!tickCtl.signal.aborted) {
      await clock.sleep(RECONCILE_MS, tickCtl.signal);
      if (tickCtl.signal.aborted) return;
      await runReconcile();
    }
  };

  const stop = (): Promise<void> => {
    stopping ??= (async () => {
      stopped = true;
      tickCtl.abort();
      watchWindow(null);
      await reconciling;
      // Ends any job, then writes host-stop and waits for every record to land.
      await supervisor.stop();
      await reporting;
    })();
    return stopping;
  };

  void runReconcile();
  void tick();

  return {
    hint: (kind) => {
      if (stopped || !active) return;
      supervisor.hint({ kind });
    },
    stop,
  };
}

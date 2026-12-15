/**
 * The live soak's waits (phase 10 slice 2): when the run ends, how it sits out a card that is
 * taken, how a loop waits out its time, and the limit on each step and turn (R26). Every wait is
 * on the run's own clock through `until`, looking at the stop file and the card every half
 * minute, and a step's watch every minute; nothing here sleeps on its own.
 */
import type { SoakArgs } from "./args.ts";
import { whyPause, type GpuState } from "./preflight.ts";

/** How often a wait looks at the stop file and the card. */
export const POLL_MS = 30_000;
const MINUTE = 60_000;
const HOUR = 3_600_000;

/** How often a wait for a killed server to be gone looks again. */
export const GONE_POLL_MS = 250;

/** The longest one step of a script may take before the run gives it up (R26). */
export const STEP_LIMIT_MS = 15 * MINUTE;
/** The longest one of his turns may take: a plant, the correction, a chat turn (R26). */
export const TURN_LIMIT_MS = 5 * MINUTE;
/** How often a step's watch looks at the stop file and the clock while the step runs. */
export const WATCH_MS = MINUTE;

export type EndReason = "time" | "stop-file";

/** Ends the work in hand on purpose: never a failure of hers, and never caught as one. */
export class RunStop extends Error {}

/** A step or turn given up: its limit passed (`step-timeout`), or the run ended inside it. */
export class StepCut extends RunStop {
  readonly by: EndReason | "step-timeout";
  constructor(by: EndReason | "step-timeout", message: string) {
    super(message);
    this.name = "StepCut";
    this.by = by;
  }
}

/**
 * How the loop plays one of his turns: the run's checks before it (the stop file, `--hours`, the
 * card), then the turn within `TURN_LIMIT_MS` (R26, I1, M12). `what` names it for a cut.
 */
export type TurnRunner = <T>(what: string, turn: () => Promise<T>) => Promise<T>;

/** What `withinLimit` is told about the work it watches. */
export interface Watched {
  /** The step or turn, for the error: `step "game"`, `chat turn 3`. */
  name: string;
  limitMs: number;
  /** True: the stop file and `--hours` cut it too. False for a sample or the end checks. */
  watchEnd: boolean;
  /** What it is waiting for right now, read at the moment it is cut. */
  waitingOn(): string;
}

/** What the waits need of the outside world. */
export interface WaitDeps {
  /** The run's clock, in epoch milliseconds. */
  now(): number;
  gpuState(): Promise<GpuState>;
  /** True once the stop file is there (SIGINT and SIGTERM write it too). */
  stopRequested(): boolean;
  /** Resolves when the run's clock reaches `ms`, at once when it already has. */
  until(ms: number): Promise<void>;
}

/** Why the run ends now: the stop file first, then its hours. Null while it goes on. */
export function endCheck(
  args: Pick<SoakArgs, "hours">,
  deps: WaitDeps,
  startedAtMs: number,
): () => EndReason | null {
  return () => {
    if (deps.stopRequested()) return "stop-file";
    return deps.now() - startedAtMs >= args.hours * HOUR ? "time" : null;
  };
}

/**
 * Sits out a pause until the card is free (null), or until the run ends inside it (why). The run's
 * end is looked at again after each sleep, before the card: a card freed by then never starts the
 * next loop of a run that ended meanwhile (I1).
 */
export async function untilCardIsFree(
  deps: WaitDeps,
  whyEnd: () => EndReason | null,
): Promise<EndReason | null> {
  for (;;) {
    const end = whyEnd();
    if (end) return end;
    await deps.until(deps.now() + POLL_MS);
    const ended = whyEnd();
    if (ended) return ended;
    if (whyPause(await deps.gpuState()) === null) return null;
  }
}

/**
 * The rest of a loop's time, her daemon still up. Each wake looks at the stop file and then runs
 * `look` (the card, a sample when one is due), waking early for `nextWake`. What ends the loop
 * early, or null once its time is out.
 */
export async function waitOutLoop<T>(
  deps: WaitDeps,
  loopEnd: number,
  nextWake: () => number,
  whyEnd: () => EndReason | null,
  look: () => Promise<T | null>,
): Promise<EndReason | T | null> {
  for (;;) {
    const ended = whyEnd();
    if (ended) return ended;
    if (deps.now() >= loopEnd) return null;
    await deps.until(Math.min(loopEnd, nextWake(), deps.now() + POLL_MS));
    const found = await look();
    if (found !== null) return found;
  }
}

/**
 * Runs `work` with a deadline on the run's clock (R26), looking every `WATCH_MS` at the run's end
 * too when `watched.watchEnd`. When either comes first, `cut` runs (the loop stops her rig, which
 * turns down every open wait and stops its pokes) and the work is given up with a `StepCut`
 * naming it and what it waited for. A failure of the work itself passes up unchanged. `work` is
 * given a signal that is aborted at the cut, for what it makes after it was given up.
 */
export async function withinLimit<T>(
  deps: Pick<WaitDeps, "now" | "until">,
  whyEnd: () => EndReason | null,
  watched: Watched,
  cut: () => Promise<void>,
  work: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const deadline = deps.now() + watched.limitMs;
  const given = new AbortController();
  let settled = false;
  const watch = new Promise<never>((_, reject) => {
    void (async (): Promise<void> => {
      while (!settled) {
        await deps.until(Math.min(deadline, deps.now() + WATCH_MS));
        if (settled) return;
        const end = watched.watchEnd ? whyEnd() : null;
        if (end === null && deps.now() < deadline) continue;
        settled = true;
        given.abort();
        // Read before the cut: stopping her rig closes the ledger, and its waits go with it.
        const waiting = watched.waitingOn();
        reject(
          end === null
            ? new StepCut(
                "step-timeout",
                `${watched.name} did not finish within ${watched.limitMs / MINUTE} minutes; it was waiting for ${waiting}.`,
              )
            : new StepCut(
                end,
                `${watched.name} was cut short by the run's end (${end}) while waiting for ${waiting}.`,
              ),
        );
        // The loop's own stop awaits this same stop and reports a failure of it.
        await cut().catch(() => undefined);
      }
    })();
  });
  try {
    return await Promise.race([work(given.signal), watch]);
  } finally {
    settled = true;
  }
}

/**
 * How long `gone()` took to hold, looked at every `GONE_POLL_MS` on the run's clock, or null if
 * it still did not at `limitMs`. Never waits past the limit.
 */
export async function untilGone(
  gone: () => boolean,
  deps: Pick<WaitDeps, "now" | "until">,
  limitMs: number,
): Promise<number | null> {
  const from = deps.now();
  for (;;) {
    if (gone()) return deps.now() - from;
    if (deps.now() - from >= limitMs) return null;
    await deps.until(Math.min(deps.now() + GONE_POLL_MS, from + limitMs));
  }
}

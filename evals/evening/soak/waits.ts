/**
 * The live soak's waits (phase 10 slice 2): when the run ends, how it sits out a card that is
 * taken, and how a loop waits out its time. Every wait is on the run's own clock through `until`,
 * looking at the stop file and the card every half minute; nothing here sleeps on its own.
 */
import type { SoakArgs } from "./args.ts";
import { whyPause, type GpuState } from "./preflight.ts";

/** How often a wait looks at the stop file and the card. */
export const POLL_MS = 30_000;
const HOUR = 3_600_000;

/** How often a wait for a killed server to be gone looks again. */
export const GONE_POLL_MS = 250;

export type EndReason = "time" | "stop-file";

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

/** Sits out a pause until the card is free (null), or until the run ends inside it (why). */
export async function untilCardIsFree(
  deps: WaitDeps,
  whyEnd: () => EndReason | null,
): Promise<EndReason | null> {
  for (;;) {
    const end = whyEnd();
    if (end) return end;
    await deps.until(deps.now() + POLL_MS);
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

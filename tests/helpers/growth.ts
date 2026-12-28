/**
 * A check for runaway (super-linear) cost that holds on a slow machine as on a fast one: how much
 * longer some work takes when its input grows, never how long it takes against a fixed budget.
 * A budget in milliseconds is a measure of the machine as much as of the code: a Windows PC took
 * 167 ms over a 100 ms budget with nothing wrong, while a quadratic cost that stays under the
 * budget at the one size tried goes unseen.
 */

import { busyMs } from "./fastestRun.ts";

/** How the time of one piece of work grew from a small input to a large one. */
export interface Growth {
  readonly label: string;
  /** The fastest run at the small size and at the large one, in ms. */
  readonly smallMs: number;
  readonly largeMs: number;
  /** `largeMs / smallMs`. */
  readonly ratio: number;
  /** `large / small`: what a linear cost's ratio is. */
  readonly sizeRatio: number;
}

/** What `superLinear` allows by default: see there. */
const SLACK = 2.5;
const FLOOR_MS = 2;
/** The most rounds `measureGrowth` takes while a growth still looks faster than linear. */
const MOST_REPEATS = 50;
/**
 * How much time the runs of `measureGrowth` may have taken and it still measures on: room for all
 * 50 rounds of runs of a few ms, the length that noise distorts most. Slow work gets no more: its
 * input is a little larger each round, so a cost that doubles with each step of the input would
 * otherwise stop the run instead of failing.
 */
const MOST_MEASURING_MS = 1_000;

/** True when `largeMs` is past `floorMs` and grew from `smallMs` by more than `slack` times `sizeRatio`. */
function fasterThanLinear(
  smallMs: number,
  largeMs: number,
  sizeRatio: number,
  slack: number,
  floorMs: number,
): boolean {
  return largeMs >= floorMs && largeMs / Math.max(smallMs, 1e-3) > slack * sizeRatio;
}

/**
 * Times `work` on inputs `make` builds for the `small` size and for the `large` one, `repeats`
 * times each, alternating, and keeps the fastest run of each size, timed by `busyMs`: waiting for a
 * core or for another process is not the code's, and a run longer than the scheduler's slice is held
 * up far more often than a short one, in every round alike. Each run gets an input of its own, one character
 * apart in size (`small + i`), so a memo of earlier answers (the exclusion checks keep one) cannot
 * answer a run that is timed. Inputs are built before the clock starts.
 *
 * While the growth so far looks faster than linear (by `superLinear`'s defaults) it measures on,
 * up to 50 rounds and for as long as its runs have taken under a second: more rounds only bring each size
 * nearer its own cost, never below it, so work that does grow faster than linear is still reported.
 * That is for what is left of the noise, such as cores and caches shared with other programs, and
 * for Windows, where the wall clock is all there is for runs this short.
 */
export function measureGrowth<T>(
  label: string,
  make: (size: number) => T,
  work: (input: T) => void,
  sizes: { readonly small: number; readonly large: number },
  repeats = 5,
): Growth {
  const sizeRatio = sizes.large / sizes.small;
  const mostRepeats = Math.max(repeats, MOST_REPEATS);
  let smallMs = Number.POSITIVE_INFINITY;
  let largeMs = Number.POSITIVE_INFINITY;
  let spentMs = 0;
  for (let i = 0; i < mostRepeats; i += 1) {
    const measureOn =
      fasterThanLinear(smallMs, largeMs, sizeRatio, SLACK, FLOOR_MS) &&
      spentMs < MOST_MEASURING_MS;
    if (i >= repeats && !measureOn) break;
    const smallInput = make(sizes.small + i);
    const largeInput = make(sizes.large + i);
    const smallRunMs = busyMs(() => work(smallInput));
    const largeRunMs = busyMs(() => work(largeInput));
    smallMs = Math.min(smallMs, smallRunMs);
    largeMs = Math.min(largeMs, largeRunMs);
    spentMs += smallRunMs + largeRunMs;
  }
  return {
    label,
    smallMs,
    largeMs,
    ratio: largeMs / Math.max(smallMs, 1e-3),
    sizeRatio,
  };
}

/**
 * Those of `growths` that grew faster than linear, as lines that say so; empty when none did.
 * Linear growth has a ratio near the size ratio and quadratic near its square, so `slack` (2.5
 * times the size ratio, by default) passes linear work with room for noise, and at a size ratio
 * of 4 fails quadratic work (16) and anything worse. Work whose large input took under `floorMs`
 * is left out: it is cheap at that size whatever it does, and so short a time is mostly the
 * clock's own noise.
 */
export function superLinear(
  growths: readonly Growth[],
  options: { readonly slack?: number; readonly floorMs?: number } = {},
): string[] {
  const slack = options.slack ?? SLACK;
  const floorMs = options.floorMs ?? FLOOR_MS;
  return growths
    .filter((g) => fasterThanLinear(g.smallMs, g.largeMs, g.sizeRatio, slack, floorMs))
    .map(
      (g) =>
        `${g.label}: ${g.smallMs.toFixed(2)} ms -> ${g.largeMs.toFixed(2)} ms, ` +
        `${g.ratio.toFixed(1)}x for ${g.sizeRatio}x the input (at most ${(slack * g.sizeRatio).toFixed(1)}x)`,
    );
}

/**
 * A check for runaway (super-linear) cost that holds on a slow machine as on a fast one: how much
 * longer some work takes when its input grows, never how long it takes against a fixed budget.
 * A budget in milliseconds is a measure of the machine as much as of the code: a Windows PC took
 * 167 ms over a 100 ms budget with nothing wrong, while a quadratic cost that stays under the
 * budget at the one size tried goes unseen.
 */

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

/**
 * Times `work` on inputs `make` builds for the `small` size and for the `large` one, `repeats`
 * times each, alternating, and keeps the fastest run of each size: a pause for garbage collection
 * or for another process is not the code's. Each run gets an input of its own, one character
 * apart in size (`small + i`), so a memo of earlier answers (the exclusion checks keep one) cannot
 * answer a run that is timed. Inputs are built before the clock starts.
 */
export function measureGrowth<T>(
  label: string,
  make: (size: number) => T,
  work: (input: T) => void,
  sizes: { readonly small: number; readonly large: number },
  repeats = 5,
): Growth {
  let smallMs = Number.POSITIVE_INFINITY;
  let largeMs = Number.POSITIVE_INFINITY;
  for (let i = 0; i < repeats; i += 1) {
    const smallInput = make(sizes.small + i);
    const largeInput = make(sizes.large + i);
    const t0 = performance.now();
    work(smallInput);
    const t1 = performance.now();
    work(largeInput);
    const t2 = performance.now();
    smallMs = Math.min(smallMs, t1 - t0);
    largeMs = Math.min(largeMs, t2 - t1);
  }
  return {
    label,
    smallMs,
    largeMs,
    ratio: largeMs / Math.max(smallMs, 1e-3),
    sizeRatio: sizes.large / sizes.small,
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
  const slack = options.slack ?? 2.5;
  const floorMs = options.floorMs ?? 2;
  return growths
    .filter((g) => g.largeMs >= floorMs && g.ratio > slack * g.sizeRatio)
    .map(
      (g) =>
        `${g.label}: ${g.smallMs.toFixed(2)} ms -> ${g.largeMs.toFixed(2)} ms, ` +
        `${g.ratio.toFixed(1)}x for ${g.sizeRatio}x the input (at most ${(slack * g.sizeRatio).toFixed(1)}x)`,
    );
}

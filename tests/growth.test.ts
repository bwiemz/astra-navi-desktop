import { describe, expect, it } from "vitest";
import { measureGrowth, superLinear } from "./helpers/growth.ts";

/** Holds the thread for `ms`, as work does. */
function busyFor(ms: number): void {
  const until = performance.now() + ms;
  while (performance.now() < until) {
    // working
  }
}

/** Blocks the thread for `ms` without using the CPU, as a thread waiting for a core does. */
function blockedFor(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

describe("measuring how work grows with its input", () => {
  it("measures on past large runs held up waiting for a core, and finds linear work linear", () => {
    // Held up in each of the first five rounds, as a run longer than the scheduler's slice is on
    // a machine with more work than cores, while a short one is not.
    let largeRuns = 0;
    const growth = measureGrowth(
      "linear work, its first large runs held up",
      (size) => size,
      (size) => {
        if (size >= 4000) {
          largeRuns += 1;
          if (largeRuns <= 5) blockedFor(30);
        }
        busyFor(size / 1000);
      },
      { small: 1000, large: 4000 },
    );
    expect(superLinear([growth])).toEqual([]);
    expect(largeRuns).toBeGreaterThan(5);
    // And stops once it looks linear.
    expect(largeRuns).toBeLessThan(50);
  });

  it("still reports work that grows faster than linear, having measured every round", () => {
    let largeRuns = 0;
    const growth = measureGrowth(
      "quadratic work",
      (size) => size,
      (size) => {
        if (size >= 2000) largeRuns += 1;
        busyFor((size / 1000) ** 2);
      },
      { small: 500, large: 2000 },
    );
    expect(superLinear([growth])).toHaveLength(1);
    expect(largeRuns).toBe(50);
  });

  it("stops measuring on slow work, whose input grows each round, and still reports it", () => {
    // A cost that doubles with each step of the input: 4 ms for the large size at first, and as
    // much again each round. Fifty rounds of it would never end; its first second is enough.
    let runs = 0;
    const growth = measureGrowth(
      "exponential work",
      (size) => size,
      (size) => {
        runs += 1;
        busyFor(2 ** size / 64);
      },
      { small: 4, large: 8 },
    );
    expect(superLinear([growth])).toHaveLength(1);
    // A small and a large run a round.
    expect(runs / 2).toBeGreaterThan(5);
    expect(runs / 2).toBeLessThanOrEqual(10);
  });
});

import { describe, expect, it } from "vitest";
import { fastestRunMs } from "./helpers/fastestRun.ts";

/** Holds the thread for `ms`, as slow work does. */
function busyFor(ms: number): void {
  const until = performance.now() + ms;
  while (performance.now() < until) {
    // waiting
  }
}

describe("timing work at its fastest", () => {
  it("rides over one pause, and stops timing once a run is under the budget", () => {
    let runs = 0;
    const ms = fastestRunMs(() => {
      runs += 1;
      busyFor(runs === 1 ? 250 : 0);
    }, 200);
    expect(ms).toBeLessThan(200);
    // Once past the pause; a busy machine may pause a later run too, but not one of 0 ms for
    // 200 ms every time.
    expect(runs).toBeGreaterThanOrEqual(2);
    expect(runs).toBeLessThan(5);
  });

  it("still finds work that is slow every time", () => {
    let runs = 0;
    const ms = fastestRunMs(() => {
      runs += 1;
      busyFor(15);
    }, 5);
    expect(ms).toBeGreaterThanOrEqual(15);
    expect(runs).toBe(5);
  });
});

import { describe, expect, it } from "vitest";
import {
  CPU_TIME_IS_FINE,
  fastestBusyMs,
  fastestCpuMs,
  fastestRunMs,
  threadCpuMs,
} from "./helpers/fastestRun.ts";

/** Holds the thread for `ms`, as slow work does. */
function busyFor(ms: number): void {
  const until = performance.now() + ms;
  while (performance.now() < until) {
    // waiting
  }
}

/** Blocks the thread for `ms` without using the CPU, as a thread waiting for a core does. */
function blockedFor(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** Works until this thread has used `ms` of CPU, however long that takes on the wall clock. */
function cpuFor(ms: number): void {
  const until = threadCpuMs() + ms;
  while (threadCpuMs() < until) {
    // working
  }
}

/** As `cpuFor`, by the CPU time of the process, which is read finely enough for a few ms. */
function cpuTimeOfProcess(ms: number): void {
  const now = (): number => {
    if (!CPU_TIME_IS_FINE) return performance.now();
    const { user, system } = process.cpuUsage();
    return (user + system) / 1000;
  };
  const until = now() + ms;
  while (now() < until) {
    // working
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

describe("timing work by the CPU it uses", () => {
  it("does not count time the thread spent waiting, which the wall clock does", () => {
    // Every run waits alike, as every run does on a machine with more work than cores.
    expect(fastestRunMs(() => blockedFor(120), 60)).toBeGreaterThanOrEqual(100);
    let runs = 0;
    const ms = fastestCpuMs(() => {
      runs += 1;
      blockedFor(120);
    }, 60);
    expect(ms).toBeLessThan(60);
    expect(runs).toBe(1);
  });

  it("still finds work that uses the CPU every time", () => {
    let runs = 0;
    const ms = fastestCpuMs(() => {
      runs += 1;
      cpuFor(30);
    }, 5);
    expect(ms).toBeGreaterThanOrEqual(30);
    expect(runs).toBe(5);
  });
});

describe("timing work by how long it kept the thread busy", () => {
  it.runIf(CPU_TIME_IS_FINE)("does not count time the thread spent waiting", () => {
    let runs = 0;
    const ms = fastestBusyMs(() => {
      runs += 1;
      blockedFor(60);
    }, 15);
    expect(ms).toBeLessThan(15);
    expect(runs).toBe(1);
  });

  it("does not let slower work pass because it is run again, when its code is compiled", () => {
    const fastest = (timesSlower: number): number => {
      let runs = 0;
      return fastestBusyMs(() => {
        runs += 1;
        cpuTimeOfProcess((runs === 1 ? 10 : 5) * timesSlower);
      }, 16);
    };
    expect(fastest(1)).toBeLessThan(16);
    // 30 ms the first time, and 15 ms after it.
    expect(fastest(3)).toBeGreaterThanOrEqual(16);
  });

  it("finds work that is only a little too slow every time, down to a few ms", () => {
    for (const [took, budget] of [
      [30, 15],
      [6, 5],
    ] as const) {
      let runs = 0;
      const ms = fastestBusyMs(() => {
        runs += 1;
        cpuTimeOfProcess(took);
      }, budget);
      expect(ms).toBeGreaterThanOrEqual(took * 0.99);
      expect(runs).toBe(5);
    }
  });
});

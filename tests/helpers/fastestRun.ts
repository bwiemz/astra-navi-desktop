/**
 * How long some work takes at best, in ms: the fastest of up to `tries` runs, stopping as soon
 * as one comes in under `budgetMs`. For checks that work stays fast (a pattern that does not
 * backtrack, a schema that does not expand). A real blow-up is slow on every run; a pause on a
 * busy machine (a garbage collection, another process, a first run's compile) is not, and one
 * was enough for a CI run on main to measure 17 ms against a 10 ms budget with nothing wrong.
 *
 * Check what the work answers apart from this: the work is run again only while it looks slow.
 * The work must be synchronous (only what runs before an `await` would be timed), and must not
 * be answered from a cache on its second run (time a fresh copy of its input each run).
 */
export function fastestRunMs(work: () => unknown, budgetMs: number, tries = 5): number {
  return fastestBy(byClock(() => performance.now()), work, budgetMs, tries);
}

/**
 * As `fastestRunMs`, timed by the CPU this thread spent on the work rather than by the clock on
 * the wall. For a budget that is a claim about the work's CPU cost: on a machine running a whole
 * test suite, each process waits its turn for a core, and the wall clock keeps running while it
 * waits, every run alike, so even the fastest of several runs measures the machine. The CPU time
 * of the thread does not count the waiting. (A Windows PC under a full run read 33 ms against a
 * 25 ms budget for work that takes a few ms.)
 *
 * Windows counts thread time in clock ticks of about 16 ms: give it budgets well above that.
 */
export function fastestCpuMs(work: () => unknown, budgetMs: number, tries = 5): number {
  return fastestBy(byClock(threadCpuMs), work, budgetMs, tries);
}

/**
 * As `fastestRunMs`, timed by `busyMs`: for budgets of any length, on a busy machine too. For a
 * budget that was set for one run: see `asFirstRunMs`.
 */
export function fastestBusyMs(work: () => unknown, budgetMs: number, tries = 5): number {
  let run = 0;
  return fastestBy((once) => asFirstRunMs(busyMs(once), run++), work, budgetMs, tries);
}

/**
 * What run number `run` (from 0) says about the first one. By then the code is compiled and the
 * caches are filled, which takes a third to more than half off, so its time counts double: work
 * that is too slow must not pass because it was run again.
 */
export function asFirstRunMs(ms: number, run: number): number {
  return run === 0 ? ms : 2 * ms;
}

/** Windows counts CPU time in clock ticks of about 16 ms, too coarse for a run of a few ms. */
export const CPU_TIME_IS_FINE = process.platform !== "win32";

/**
 * How long one run of `work` kept this thread busy, in ms: the smaller of its wall-clock time and
 * of the CPU time the process used meanwhile. The first also counts waiting for a core, the second
 * the process's other threads (garbage collection, compiling); neither is ever less than the work
 * itself took, so work that is too slow still measures too slow. (The thread's own CPU time would
 * be the exact thing, but Linux brings it up to date only every few ms and reads 0 for a short
 * run.) On Windows it is the wall-clock time.
 */
export function busyMs(work: () => unknown): number {
  const spent = busySince();
  work();
  return spent();
}

/** Starts such a measurement; what it gives says how long the thread has been busy since. */
export function busySince(): () => number {
  const cpu = process.cpuUsage();
  const started = performance.now();
  return () => {
    const wallMs = performance.now() - started;
    if (!CPU_TIME_IS_FINE) return wallMs;
    const { user, system } = process.cpuUsage(cpu);
    return Math.min(wallMs, (user + system) / 1000);
  };
}

/** The CPU time this thread has used, user and system, in ms. */
export function threadCpuMs(): number {
  const { user, system } = process.threadCpuUsage();
  return (user + system) / 1000;
}

function byClock(clock: () => number): (work: () => unknown) => number {
  return (work) => {
    const started = clock();
    work();
    return clock() - started;
  };
}

function fastestBy(
  time: (work: () => unknown) => number,
  work: () => unknown,
  budgetMs: number,
  tries: number,
): number {
  let fastest = Number.POSITIVE_INFINITY;
  for (let run = 0; run < tries && fastest >= budgetMs; run += 1) {
    fastest = Math.min(fastest, time(work));
  }
  return fastest;
}

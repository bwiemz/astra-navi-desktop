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
  return fastestBy(() => performance.now(), work, budgetMs, tries);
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
  return fastestBy(threadCpuMs, work, budgetMs, tries);
}

/** The CPU time this thread has used, user and system, in ms. */
export function threadCpuMs(): number {
  const { user, system } = process.threadCpuUsage();
  return (user + system) / 1000;
}

function fastestBy(
  clock: () => number,
  work: () => unknown,
  budgetMs: number,
  tries: number,
): number {
  let fastest = Number.POSITIVE_INFINITY;
  for (let run = 0; run < tries && fastest >= budgetMs; run += 1) {
    const started = clock();
    work();
    fastest = Math.min(fastest, clock() - started);
  }
  return fastest;
}

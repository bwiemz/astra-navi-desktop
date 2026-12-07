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
  let fastest = Number.POSITIVE_INFINITY;
  for (let run = 0; run < tries && fastest >= budgetMs; run += 1) {
    const started = performance.now();
    work();
    fastest = Math.min(fastest, performance.now() - started);
  }
  return fastest;
}

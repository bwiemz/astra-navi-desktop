/** The queue rules for code-fix jobs: who joins whom, how long a decline stays quiet, who goes next. */
import type { CodeFault, CodeFixJob } from "./types.ts";

/** A fix he declined is not offered again for the same fault for 30 days, unless he asks (Try again). */
export const DECLINE_QUIET_MS = 30 * 24 * 60 * 60 * 1000;

export function faultKey(f: CodeFault): string {
  return `${f.errorName}|${f.topFrame}`;
}

export type Admission =
  | { kind: "join"; jobId: string }
  | { kind: "applied"; jobId: string }
  | { kind: "new" }
  | { kind: "quiet"; until: number };

/**
 * Joins a queued, working or ready job with the same fault key. A ready job counts: its fix is
 * already waiting for his OK, so a second job would only duplicate it (R27). So does an applied
 * fix, not undone, that the code she runs does not hold yet (`notRunning`, I2): the bug is already
 * fixed in his folder, and comes back only until her next start. Otherwise it is quiet when the
 * newest job with that key was declined less than `DECLINE_QUIET_MS` ago (a Try again puts that
 * job back to queued, which ends the quiet), and new when none of these.
 */
export function admit(
  jobs: readonly CodeFixJob[],
  fault: CodeFault,
  now: number,
  notRunning: (job: CodeFixJob) => boolean = () => false,
): Admission {
  const key = faultKey(fault);
  const same = jobs.filter((job) => faultKey(job.fault) === key);
  const open = same.find(
    (job) => job.state === "queued" || job.state === "working" || job.state === "ready",
  );
  if (open) return { kind: "join", jobId: open.id };
  const applied = same.find(
    (job) => job.state === "applied" && job.undone === null && notRunning(job),
  );
  if (applied) return { kind: "applied", jobId: applied.id };
  let newest: CodeFixJob | null = null;
  for (const job of same) if (newest === null || job.createdAt >= newest.createdAt) newest = job;
  if (newest?.state === "declined" && newest.endedAt !== null) {
    const until = newest.endedAt + DECLINE_QUIET_MS;
    if (now < until) return { kind: "quiet", until };
  }
  return { kind: "new" };
}

/** The queued job that was queued first; ties go to the earlier in the list (file order). */
export function nextQueued(jobs: readonly CodeFixJob[]): CodeFixJob | null {
  let best: CodeFixJob | null = null;
  for (const job of jobs) {
    if (job.state === "queued" && (best === null || job.createdAt < best.createdAt)) best = job;
  }
  return best;
}

/**
 * Tries that came to a verdict (failed or passed) since the last Try again. Cut-off and open ones
 * never count, and nor does a replay of a re-made fix: it asks no brain, and a fix made on the
 * last allowed try must still be replayable once his folder moves (I1).
 */
export function countedTries(job: CodeFixJob): number {
  return job.tries
    .slice(job.countFrom)
    .filter((t) => !t.replay && (t.result === "failed" || t.result === "passed")).length;
}

/**
 * The number for a job's next try: one past the highest used, or 1 for none. Try numbers are
 * unique per job (R29); the runner (Task 9) takes its next `n` from here, never from a count.
 */
export function nextTryNumber(job: CodeFixJob): number {
  return job.tries.reduce((max, t) => Math.max(max, t.n), 0) + 1;
}

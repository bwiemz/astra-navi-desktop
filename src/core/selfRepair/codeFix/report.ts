/**
 * Her code-fix jobs in words (spec §5.9). Pure: no I/O.
 *
 * Safety rule, as part 2's `report.ts`: what she says, the card's row and the self-check line are
 * built from fixed wording, the tool's phrase from the shared label table, counts and times only.
 * Nothing a job holds as free text (the fault's frame or message, a try's summary, the note, the
 * diff, a detail) reaches them.
 */
import { toolPhrase } from "../labels.ts";
import { whenText } from "../report.ts";
import { countedTries } from "./queue.ts";
import type { CodeFixJob } from "./types.ts";

/** What she says when he is back and a fix of hers waits for his OK (spec §5.8). */
export const CODE_FIX_READY_SPOKEN =
  "While you were away I fixed a bug in my own code. It's in the Repair log, waiting for your OK.";

const plural = (n: number, one: string, many: string): string => `${n} ${n === 1 ? one : many}`;

/** What she tells him of a job: a ready fix, or a give-up; null for any other state. */
export function codeFixSpoken(job: CodeFixJob): string | null {
  switch (job.state) {
    case "ready":
      return CODE_FIX_READY_SPOKEN;
    case "gave_up":
      return `I tried to fix a bug in my own code ${countedTries(job)} times and couldn't. The Repair log has what I tried.`;
    default:
      return null;
  }
}

/** The Repair log card's row for a job, e.g. "Code fix for web search: gave up at 14:02 after 10 tries". */
export function codeFixRow(job: CodeFixJob, now: number): string {
  const label = `Code fix for ${toolPhrase(job.fault.tool)}`;
  const n = countedTries(job);
  const tries = plural(n, "try", "tries");
  const ended = whenText(job.endedAt ?? job.createdAt, now);
  switch (job.state) {
    case "queued":
      return n === 0
        ? `${label}: queued ${whenText(job.createdAt, now)}`
        : `${label}: waiting to try again, ${tries} so far`;
    case "working":
      return `${label}: working on try ${n + 1}`;
    case "ready":
      return `${label}: ready after ${tries}, waiting for your OK`;
    case "applied":
      return job.undone === null ? `${label}: applied` : `${label}: applied, then undone`;
    case "declined":
      return `${label}: discarded ${ended}`;
    case "gave_up":
      return `${label}: gave up ${ended} after ${tries}`;
    case "cancelled":
      return `${label}: stopped ${ended} after ${tries}`;
  }
}

/** The `self_check` line for her newest code-fix job, in her words. */
export function codeFixCheckLine(job: CodeFixJob): string {
  switch (job.state) {
    case "queued":
      return "a bug in my own code is waiting for me to fix it while you're away";
    case "working":
      return "I'm fixing a bug in my own code";
    case "ready":
      return "my fix for a bug in my own code is in the Repair log, waiting for your OK";
    case "applied":
      return job.undone === null
        ? "my fix for a bug in my own code is applied"
        : "my fix for a bug in my own code was applied, then undone";
    case "declined":
      return "you discarded my fix for a bug in my own code";
    case "gave_up":
      return `I couldn't fix a bug in my own code (gave up after ${plural(countedTries(job), "try", "tries")})`;
    case "cancelled":
      return "I stopped working on a bug in my own code";
  }
}

/** The card's words for a fix applied while his folder was on no branch (spec §5.8 step 5). */
export function detachedNote(branch: string): string {
  return `Your folder isn't on a branch. The fix is saved on ${branch}.`;
}

/** The card's words for such a fix undone: the revert, made there too, is on no branch (§5.8, T12-297). */
export function detachedUndoneNote(): string {
  return "Your folder isn't on a branch, so the commit that undoes it is on no branch either.";
}

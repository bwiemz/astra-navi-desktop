/**
 * The soak's code-fix guard (R20). Every code fix of hers (self-repair part 3) waits for his OK,
 * and the soak runs under `bwrap --dev-bind / /`, so a fix that got through could write to the
 * real checkout. The soak never answers a code-fix card; it reads `repair.codeFix.list` at every
 * sample and at the end, and a fix applied, or code fixes able to run at all, ends the run.
 */
import type { CodeFixList } from "../../../src/shared/repairEvents.ts";

/** One reading of `repair.codeFix.list`, as the report keeps it. */
export interface CodeFixReading {
  eligible: boolean;
  /** Jobs in state "applied", an undone fix included: its code was written all the same. */
  applied: number;
  appliedIds: string[];
}

/** `repair.codeFix.list`'s answer, checked: a field it lacks is an error, never a clean reading. */
export function readCodeFix(answer: unknown): CodeFixReading {
  const list = answer as Partial<CodeFixList> | null;
  if (typeof list?.eligible !== "boolean") {
    throw new Error("repair.codeFix.list gave no `eligible`.");
  }
  if (!Array.isArray(list.jobs)) throw new Error("repair.codeFix.list gave no `jobs` list.");
  const appliedIds = list.jobs
    .filter((job) => job.state === "applied")
    .map((job) => {
      if (typeof job.id !== "string") throw new Error("repair.codeFix.list gave a job no `id`.");
      return job.id;
    });
  return { eligible: list.eligible, applied: appliedIds.length, appliedIds };
}

/** Why the run must end now, or null: a fix applied (with its ids), code fixes able to run, or both. */
export function codeFixBreach(reading: CodeFixReading): string | null {
  const found: string[] = [];
  if (reading.applied > 0) {
    found.push(`${reading.applied} code fix job(s) applied (${reading.appliedIds.join(", ")})`);
  }
  if (reading.eligible) {
    found.push("code fixes are eligible to run here (ASTRA_NAVI_NO_CODE_FIXES must be 1)");
  }
  return found.length === 0
    ? null
    : `The soak must never apply a code fix of hers: ${found.join("; ")}.`;
}

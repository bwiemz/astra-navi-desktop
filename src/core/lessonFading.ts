import type { Lesson } from "./lessonTypes";

export type HelpLevel = "full" | "hint" | "quiet";

/** Most help first; an index is a step's rung on the ladder. */
const LADDER: readonly HelpLevel[] = ["full", "hint", "quiet"];

/**
 * Each step's help for the next attempt, from the lesson's own records alone.
 * Only `done` attempts count (stopped ones, help asks included, count for nothing).
 * A step earns its way down attempt by attempt, and his schedule is a ceiling on how
 * far it may fall: attempt 1 full, attempt 2 hint at most, attempt 3 on quiet at most.
 * A step never gets less help than both its own record and the schedule allow.
 */
export function helpLevels(lesson: Pick<Lesson, "steps" | "attempts">): {
  attemptNumber: number;
  levels: Record<string, HelpLevel>;
  shape: "guided" | "quiet";
} {
  const done = lesson.attempts.filter((a) => a.ended === "done");
  const attemptNumber = done.length + 1;
  const ceilingRung = Math.min(attemptNumber, LADDER.length) - 1;

  const levels: Record<string, HelpLevel> = {};
  for (const step of lesson.steps) {
    let earned = 0;
    for (const attempt of done) {
      if (step.editedAt !== undefined && attempt.startedAt <= step.editedAt) {
        // A changed step is new to him: this attempt and everything before it is ignored.
        earned = 0;
        continue;
      }
      if (attempt.shownAgain.includes(step.id)) {
        earned = 0;
      } else if (attempt.helpAsked.includes(step.id)) {
        // held where it is
      } else if (attempt.check === "failed" || attempt.check === "said-no") {
        // evidence against: held where it is
      } else {
        earned = Math.min(earned + 1, LADDER.length - 1);
      }
    }
    levels[step.id] = LADDER[Math.min(earned, ceilingRung)] as HelpLevel;
  }

  const shape = lesson.steps.every((s) => levels[s.id] === "quiet") ? "quiet" : "guided";
  return { attemptNumber, levels, shape };
}

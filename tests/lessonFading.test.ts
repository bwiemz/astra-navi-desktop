import { describe, expect, it } from "vitest";
import { helpLevels } from "../src/core/lessonFading";
import type { Lesson, LessonAttempt } from "../src/core/lessonTypes";

function att(
  ended: LessonAttempt["ended"],
  check: LessonAttempt["check"],
  helpAsked: string[] = [],
  shownAgain: string[] = [],
  startedAt = 100,
): LessonAttempt {
  return { startedAt, endedAt: startedAt + 10, ended, check, helpAsked, shownAgain };
}

function lesson(
  attempts: LessonAttempt[],
  stepIds: string[] = ["a", "b"],
  editedAt: Record<string, number> = {},
): Pick<Lesson, "steps" | "attempts"> {
  return {
    steps: stepIds.map((id) => ({
      id,
      title: id,
      instruction: id,
      ...(editedAt[id] === undefined ? {} : { editedAt: editedAt[id] }),
    })),
    attempts,
  };
}

describe("helpLevels", () => {
  it("no attempts: attempt 1, everything full", () => {
    expect(helpLevels(lesson([]))).toEqual({
      attemptNumber: 1,
      levels: { a: "full", b: "full" },
      shape: "guided",
    });
  });

  it("one passed attempt: attempt 2, hint", () => {
    const r = helpLevels(lesson([att("done", "passed")]));
    expect(r.attemptNumber).toBe(2);
    expect(r.levels).toEqual({ a: "hint", b: "hint" });
    expect(r.shape).toBe("guided");
  });

  it("two passed attempts: attempt 3, quiet", () => {
    const r = helpLevels(
      lesson([att("done", "passed", [], [], 100), att("done", "passed", [], [], 200)]),
    );
    expect(r.attemptNumber).toBe(3);
    expect(r.levels).toEqual({ a: "quiet", b: "quiet" });
    expect(r.shape).toBe("quiet");
  });

  it("no check is not a failure", () => {
    const r = helpLevels(
      lesson([att("done", "none", [], [], 100), att("done", "none", [], [], 200)]),
    );
    expect(r.attemptNumber).toBe(3);
    expect(r.levels).toEqual({ a: "quiet", b: "quiet" });
  });

  it("said-yes fades like passed", () => {
    const r = helpLevels(
      lesson([att("done", "said-yes", [], [], 100), att("done", "said-yes", [], [], 200)]),
    );
    expect(r.levels).toEqual({ a: "quiet", b: "quiet" });
  });

  it("passed then failed: held at hint", () => {
    const r = helpLevels(
      lesson([att("done", "passed", [], [], 100), att("done", "failed", [], [], 200)]),
    );
    expect(r.attemptNumber).toBe(3);
    expect(r.levels).toEqual({ a: "hint", b: "hint" });
  });

  it("passed then said-no: held at hint", () => {
    const r = helpLevels(
      lesson([att("done", "passed", [], [], 100), att("done", "said-no", [], [], 200)]),
    );
    expect(r.levels).toEqual({ a: "hint", b: "hint" });
  });

  it("help asked on a step holds it where it was (full)", () => {
    const r = helpLevels(lesson([att("done", "passed", ["a"])]));
    expect(r.attemptNumber).toBe(2);
    expect(r.levels).toEqual({ a: "full", b: "hint" });
  });

  it("show-again sends a step back to full; shape stays guided", () => {
    const r = helpLevels(
      lesson([att("done", "passed", [], [], 100), att("done", "passed", ["b"], ["b"], 200)]),
    );
    expect(r.levels).toEqual({ a: "quiet", b: "full" });
    expect(r.shape).toBe("guided");
  });

  it("stopped attempts count for nothing, help asks included", () => {
    const r = helpLevels(
      lesson([
        att("stopped", "none", ["a"], [], 100),
        att("stopped", "none", ["a"], [], 200),
        att("stopped", "none", ["a"], [], 300),
      ]),
    );
    expect(r.attemptNumber).toBe(1);
    expect(r.levels).toEqual({ a: "full", b: "full" });
  });

  it("a step edited after the attempt starts again at full", () => {
    const r = helpLevels(lesson([att("done", "passed", [], [], 100)], ["a", "b"], { a: 150 }));
    expect(r.levels).toEqual({ a: "full", b: "hint" });
  });

  it("a step edited at the attempt's own start ignores that attempt", () => {
    const r = helpLevels(lesson([att("done", "passed", [], [], 100)], ["a", "b"], { a: 100 }));
    expect(r.levels.a).toBe("full");
  });

  it("an edit ignores that attempt and everything before it, not later ones", () => {
    const r = helpLevels(
      lesson([att("done", "passed", [], [], 100), att("done", "passed", [], [], 200)], ["a", "b"], {
        a: 150,
      }),
    );
    expect(r.attemptNumber).toBe(3);
    // a earns one level from the attempt at 200 only, so hint; the ceiling (quiet) does not add help
    expect(r.levels).toEqual({ a: "hint", b: "quiet" });
    expect(r.shape).toBe("guided");
  });

  it("a step added later (editedAt after both attempts) is full", () => {
    const r = helpLevels(
      lesson(
        [att("done", "passed", [], [], 100), att("done", "passed", [], [], 200)],
        ["a", "b", "c"],
        { c: 300 },
      ),
    );
    expect(r.levels).toEqual({ a: "quiet", b: "quiet", c: "full" });
    expect(r.shape).toBe("guided");
  });

  it("attempt 2 gives hint", () => {
    // The ceiling never binds through helpLevels: a step cannot earn more than one
    // level per done attempt, so earned is always at or above the ceiling's help.
    const r = helpLevels(lesson([att("done", "passed")]));
    expect(Object.values(r.levels)).toEqual(["hint", "hint"]);
  });

  it("help asked without show-again holds that step at hint on attempt 3", () => {
    const r = helpLevels(
      lesson([att("done", "passed", [], [], 100), att("done", "passed", ["a"], [], 200)]),
    );
    expect(r.attemptNumber).toBe(3);
    expect(r.levels).toEqual({ a: "hint", b: "quiet" });
    expect(r.shape).toBe("guided");
  });

  it("an attempt starting one ms after the edit is walked", () => {
    const r = helpLevels(lesson([att("done", "passed", [], [], 151)], ["a", "b"], { a: 150 }));
    expect(r.levels).toEqual({ a: "hint", b: "hint" });
  });

  it("ceiling at attempt 3 does not lift a full step", () => {
    const r = helpLevels(
      lesson([att("done", "passed", [], [], 100), att("done", "passed", ["a"], ["a"], 200)]),
    );
    expect(r.attemptNumber).toBe(3);
    expect(r.levels.a).toBe("full");
  });
});

import { describe, expect, it, vi } from "vitest";
import { looksLikeFailedResult, type ToolHost } from "../src/core/agentTools.ts";
import { createLessonTools, namedInOwnWords } from "../src/core/lessonTools.ts";
import { normalizeLessonName, type LessonsStore } from "../src/core/lessons.ts";
import type { Lesson } from "../src/core/lessonTypes.ts";
import { TOOLS, type PolicyContext } from "../src/core/permissions.ts";
import type { PracticeRuns } from "../src/core/practiceRun.ts";

const EXPORT = "Export the hero to FBX";
const BLENDER = "ブレンダーの書き出し";

describe("namedInOwnWords", () => {
  it("accepts his words naming the whole lesson", () => {
    expect(namedInOwnWords(EXPORT, "let's practise export the hero to fbx")).toBe(true);
  });
  it("accepts every significant word of the name in any order", () => {
    expect(namedInOwnWords(EXPORT, "practise the hero fbx export")).toBe(true);
  });
  it("refuses a part of the name", () => {
    expect(namedInOwnWords(EXPORT, "practise the export")).toBe(false);
  });
  it("matches a name in an unspaced script as plain text", () => {
    expect(namedInOwnWords(BLENDER, "ブレンダーの書き出しを練習")).toBe(true);
    expect(namedInOwnWords(BLENDER, "練習")).toBe(false);
  });
  it("matches whole words only", () => {
    expect(namedInOwnWords("Pan", "practise the panel")).toBe(false);
    expect(namedInOwnWords("Pan", "practise pan")).toBe(true);
  });
  it("lets a name with no significant word count only on a whole-name match", () => {
    expect(namedInOwnWords("To do", "practise to do now")).toBe(true);
    expect(namedInOwnWords("To do", "practise the to-do thing")).toBe(true);
    expect(namedInOwnWords("On it", "practise it")).toBe(false);
  });
  it("counts a short token with a digit as significant", () => {
    expect(namedInOwnWords("Export v2", "practise export")).toBe(false);
    expect(namedInOwnWords("Export v2", "practise export v2")).toBe(true);
    expect(namedInOwnWords("Export v2", "practise the v2 export")).toBe(true);
  });
  it("ignores punctuation and full-width letters", () => {
    expect(namedInOwnWords("Export: hero", "practise export hero")).toBe(true);
    expect(namedInOwnWords("ＦＢＸ export", "practise fbx export")).toBe(true);
  });
  it("is false for empty words", () => {
    expect(namedInOwnWords(EXPORT, "")).toBe(false);
  });
});

function rig(names: string[], ownTurnWords?: string, opts: { unavailable?: boolean } = {}) {
  const lessons = names.map((name, i) => ({ id: `l${i}`, name }) as Lesson);
  const store = {
    list: () => lessons,
    findByName: (name: string) =>
      lessons.find((l) => normalizeLessonName(l.name) === normalizeLessonName(name)) ?? null,
  } as unknown as LessonsStore;
  const start = vi.fn((id: string) =>
    Promise.resolve({ started: true as const, attemptNumber: id.length + 1 }),
  );
  const practice = { start } as unknown as PracticeRuns;
  const policy: Partial<PolicyContext> = {
    workspace: "/home/alice/work",
    home: "/home/alice",
    ...(ownTurnWords === undefined ? {} : { ownTurnWords }),
  };
  const host = {
    policy: () => policy,
    memory: undefined as never,
    learnAddresses: () => undefined,
    noteOutsideText: () => undefined,
    noteChange: () => undefined,
    signal: () => undefined,
    activity: () => undefined,
    ran: () => undefined,
    audit: () => undefined,
    ask: () => Promise.resolve(true),
    step: () => 1,
  } as ToolHost;
  const tools = createLessonTools(
    host,
    opts.unavailable
      ? { practice: () => null, lessons: () => null }
      : { practice: () => practice, lessons: () => store },
  );
  const tool = tools[TOOLS.lessonPractice];
  const call = (input: Record<string, unknown>): Promise<string> =>
    (tool?.handler as (i: unknown) => Promise<string>)(input);
  return { call, start, tool };
}

describe("lesson_practice", () => {
  it("starts the lesson his own words name", async () => {
    const { call, start } = rig([EXPORT, "Rig a hand"], "let's practise export the hero to fbx");
    expect(await call({ name: "export the hero to fbx" })).toBe(`Started ${EXPORT} (attempt 3)`);
    expect(start).toHaveBeenCalledWith("l0");
  });

  it("refuses with no words of his, and lists the names", async () => {
    const { call, start } = rig([EXPORT, "Rig a hand"]);
    const answer = await call({ name: EXPORT });
    expect(answer).toContain("Say the lesson's name and I'll start it.");
    expect(answer).toContain("Rig a hand");
    expect(start).not.toHaveBeenCalled();
  });

  it("refuses when the words are not about the lesson (a page said it)", async () => {
    const { call, start } = rig([EXPORT], "read this page");
    expect(await call({ name: EXPORT })).toContain("Say the lesson's name");
    expect(start).not.toHaveBeenCalled();
  });

  it("lists the names for an unknown name", async () => {
    const { call, start } = rig([EXPORT, "Rig a hand"], "practise something");
    const answer = await call({ name: "nothing like it" });
    expect(answer).toContain(EXPORT);
    expect(start).not.toHaveBeenCalled();
  });

  it("starts the one lesson his words name when the brain paraphrases the name", async () => {
    const { call, start } = rig([EXPORT, "Rig a hand"], "practise rig a hand");
    expect(await call({ name: "hand rigging" })).toBe("Started Rig a hand (attempt 3)");
    expect(start).toHaveBeenCalledWith("l1");
  });

  it("does not guess when his words fit two lessons", async () => {
    const { call, start } = rig(["Rig a hand", "Rig a foot"], "practise rig a hand and rig a foot");
    await call({ name: "rigging" });
    expect(start).not.toHaveBeenCalled();
  });

  it("refuses a non-exact name when his words fit two lessons", async () => {
    const { call, start } = rig(["Export hero", "Export hero FBX"], "practise export hero fbx");
    const answer = await call({ name: "exporting the hero" });
    expect(answer).toContain("Export hero, Export hero FBX");
    expect(start).not.toHaveBeenCalled();
  });

  it("gives PracticeRuns' reason when it will not start", async () => {
    const { call, start } = rig([EXPORT], "practise export the hero to fbx");
    start.mockResolvedValueOnce({ started: false, reason: "Not now." } as never);
    expect(await call({ name: EXPORT })).toBe("Not run: no practice was started. Not now.");
  });

  it("words every answer where no practice started as a failure, and a start as none", async () => {
    const refusals: string[] = [];
    // No words of his, an unknown name, and none saved at all.
    refusals.push(await rig([EXPORT]).call({ name: EXPORT }));
    refusals.push(await rig([EXPORT], "practise something").call({ name: "nothing like it" }));
    refusals.push(await rig([], "practise export").call({ name: EXPORT }));
    // PracticeRuns would not start it.
    const refused = rig([EXPORT], "practise export the hero to fbx");
    refused.start.mockResolvedValueOnce({
      started: false,
      reason: "That window is private.",
    } as never);
    refusals.push(await refused.call({ name: EXPORT }));
    // No store or no practice runs.
    refusals.push(
      await rig([EXPORT], "practise export", { unavailable: true }).call({ name: EXPORT }),
    );
    for (const answer of refusals) {
      expect(answer).toMatch(/^Not run: no practice was started\. /);
      expect(looksLikeFailedResult(answer), answer).toBe(true);
    }
    const started = await rig([EXPORT], "practise export the hero to fbx").call({ name: EXPORT });
    expect(looksLikeFailedResult(started)).toBe(false);
  });

  it("lists at most 20 names", async () => {
    const names = Array.from({ length: 25 }, (_v, i) => `Lesson number ${i}`);
    const { call } = rig(names);
    const answer = await call({ name: "x" });
    expect(answer).toContain("Lesson number 19");
    expect(answer).not.toContain("Lesson number 20");
  });

  it("takes only a name: nothing else is in its schema", () => {
    const { tool } = rig([EXPORT]);
    expect(tool?.params).toMatchObject({
      type: "object",
      required: ["name"],
      additionalProperties: false,
      properties: { name: { type: "string", maxLength: 60 } },
    });
    expect(Object.keys((tool?.params as { properties: object }).properties)).toEqual(["name"]);
  });
});

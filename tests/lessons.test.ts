import { randomBytes } from "node:crypto";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { isSelfCheckedSealedFile, selfCheckedFileNotice } from "../src/core/cryptoPrimitives.ts";
import { EncryptedStore } from "../src/core/encryptedStore.ts";
import { LessonRefusedError, type OutcomeDeps } from "../src/core/lessonOutcome.ts";
import type { LessonAttempt } from "../src/core/lessonTypes.ts";
import {
  LESSONS_SEALED_FILE,
  LessonsStore,
  normalizeLessonName,
  type LessonDraft,
} from "../src/core/lessons.ts";

const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await fn();
  }
});

async function makeDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "astra-lessons-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

/** Real folder checks are Task 2's; here the validator only passes folders through or refuses one. */
const outcomeDeps: OutcomeDeps = {
  fs: {
    realpath: async (p: string) => p,
    lstat: async () => ({ isDirectory: () => true }),
  } as unknown as OutcomeDeps["fs"],
  dataDir: "/nowhere/data",
  exclusionPolicy: () => null,
  wait: async () => undefined,
  platform: "linux",
  insideDataDir: async () => false,
};

interface Rig {
  dir: string;
  enc: EncryptedStore;
  store: LessonsStore;
  clock: { t: number };
  reopen: () => LessonsStore;
}

async function makeRig(): Promise<Rig> {
  const dir = await makeDir();
  const enc = new EncryptedStore({ dataDir: dir, key: randomBytes(32) });
  const clock = { t: 1000 };
  const make = (): LessonsStore =>
    new LessonsStore(join(dir, "lessons.json"), {
      encryptedStore: enc,
      now: () => clock.t,
      outcomeDeps,
    });
  const store = make();
  await store.load();
  return { dir, enc, store, clock, reopen: make };
}

function draft(over: Partial<LessonDraft> = {}): LessonDraft {
  return {
    name: "Export the hero",
    steps: [
      { title: "Open File", instruction: "Click the File menu.", control: "File" },
      { title: "Export", instruction: "Choose Export, then FBX." },
    ],
    outcome: null,
    ...over,
  };
}

function attempt(over: Partial<LessonAttempt> = {}): LessonAttempt {
  return {
    startedAt: 1,
    endedAt: 2,
    ended: "done",
    check: "none",
    helpAsked: [],
    shownAgain: [],
    ...over,
  };
}

async function refusal(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (error) {
    expect(error).toBeInstanceOf(LessonRefusedError);
    return (error as Error).message;
  }
  throw new Error("expected a refusal");
}

describe("LessonsStore add", () => {
  it("stamps ids, source and time, and trims and sanitizes", async () => {
    const { store, clock } = await makeRig();
    clock.t = 5000;
    const lesson = await store.addLesson(
      draft({
        name: "  Export   the <b>hero</b>  ",
        app: " Blender ",
        steps: [{ title: " Open ", instruction: " <i>Click</i> File. ", control: "  " }],
      }),
    );
    expect(lesson.id).toMatch(/\S/);
    expect(lesson.steps[0]?.id).toMatch(/\S/);
    expect(lesson.addedBy).toBe("settings");
    expect(lesson.addedAt).toBe(5000);
    expect(lesson.name).toBe("Export the hero");
    expect(lesson.app).toBe("Blender");
    expect(lesson.steps[0]).toEqual({
      id: lesson.steps[0]?.id,
      title: "Open",
      instruction: "Click File.",
    });
    expect(lesson.steps[0]?.editedAt).toBeUndefined();
    expect(lesson.attempts).toEqual([]);
  });

  it("refuses a duplicate normalized name", async () => {
    const { store } = await makeRig();
    await store.addLesson(draft({ name: "export the hero" }));
    await refusal(store.addLesson(draft({ name: "  Export   The Hero " })));
    expect(store.list()).toHaveLength(1);
    expect(normalizeLessonName("  A  b ")).toBe("a b");
  });

  it("refuses 0 or 21 steps", async () => {
    const { store } = await makeRig();
    await refusal(store.addLesson(draft({ steps: [] })));
    const many = Array.from({ length: 21 }, (_, i) => ({ title: `t${i}`, instruction: "x" }));
    await refusal(store.addLesson(draft({ steps: many })));
    await store.addLesson(draft({ steps: many.slice(0, 20) }));
  });

  it("refuses over-long fields and empty required ones", async () => {
    const { store } = await makeRig();
    await refusal(store.addLesson(draft({ name: "n".repeat(61) })));
    await refusal(store.addLesson(draft({ name: "   " })));
    await refusal(store.addLesson(draft({ app: "a".repeat(81) })));
    await refusal(store.addLesson(draft({ steps: [{ title: "t".repeat(81), instruction: "x" }] })));
    await refusal(
      store.addLesson(draft({ steps: [{ title: "t", instruction: "i".repeat(281) }] })),
    );
    await refusal(
      store.addLesson(
        draft({ steps: [{ title: "t", instruction: "i", control: "c".repeat(81) }] }),
      ),
    );
    await refusal(store.addLesson(draft({ steps: [{ title: "", instruction: "i" }] })));
    expect(store.list()).toEqual([]);
  });

  it("refuses a line break in any field", async () => {
    const { store } = await makeRig();
    await refusal(store.addLesson(draft({ name: "two\nlines" })));
    await refusal(store.addLesson(draft({ app: "a\r\nb" })));
    await refusal(store.addLesson(draft({ steps: [{ title: "a\nb", instruction: "i" }] })));
    await refusal(store.addLesson(draft({ steps: [{ title: "a", instruction: "i\nj" }] })));
    await refusal(
      store.addLesson(draft({ steps: [{ title: "a", instruction: "i", control: "c d" }] })),
    );
  });

  it("refuses a 51st lesson", async () => {
    const { store } = await makeRig();
    for (let i = 0; i < 50; i++) await store.addLesson(draft({ name: `lesson ${i}` }));
    await refusal(store.addLesson(draft({ name: "one too many" })));
    expect(store.list()).toHaveLength(50);
  });

  it("passes an outcome refusal's message through unchanged", async () => {
    const dir = await makeDir();
    const store = new LessonsStore(join(dir, "lessons.json"), {
      outcomeDeps: {
        ...outcomeDeps,
        insideDataDir: async () => {
          throw new LessonRefusedError("That's one of her own folders. Pick a folder of yours.");
        },
      },
    });
    await store.load();
    const message = await refusal(
      store.addLesson(draft({ outcome: { folder: "/tmp/x", pattern: "*.fbx" } })),
    );
    expect(message).toBe("That's one of her own folders. Pick a folder of yours.");
    expect(store.list()).toEqual([]);
  });

  it("stores the validated outcome", async () => {
    const { store } = await makeRig();
    const lesson = await store.addLesson(
      draft({ outcome: { folder: "/work/out", pattern: " *.fbx " } }),
    );
    expect(lesson.outcome).toEqual({ kind: "file", folder: "/work/out", pattern: "*.fbx" });
  });
});

describe("LessonsStore reviewLesson (the editor's summary)", () => {
  it("returns the lesson as a save would store it, with the real folder, and writes nothing", async () => {
    const dir = await makeDir();
    const enc = new EncryptedStore({ dataDir: dir, key: randomBytes(32) });
    const store = new LessonsStore(join(dir, "lessons.json"), {
      encryptedStore: enc,
      outcomeDeps: {
        ...outcomeDeps,
        fs: {
          realpath: async (p: string) => (p === "/work/link" ? "/work/real" : p),
          lstat: async () => ({ isDirectory: () => true }),
        } as unknown as OutcomeDeps["fs"],
      },
    });
    await store.load();
    const reviewed = await store.reviewLesson(
      draft({
        name: "  Export   the <b>hero</b>  ",
        app: " Blender ",
        steps: [
          { id: "kept", title: " Open ", instruction: " <i>Click</i>   File. ", control: "  " },
          { title: "Save", instruction: "Press Save.", control: " Save " },
        ],
        outcome: { folder: "/work/link", pattern: " *.fbx " },
      }),
      null,
    );
    expect(reviewed).toEqual({
      name: "Export the hero",
      app: "Blender",
      steps: [
        { id: "kept", title: "Open", instruction: "Click File." },
        { title: "Save", instruction: "Press Save.", control: "Save" },
      ],
      outcome: { folder: "/work/real", pattern: "*.fbx" },
    });
    expect(store.list()).toEqual([]);
    expect(await readdir(dir)).toEqual([]);
    // Saving what was shown stores exactly that.
    const saved = await store.addLesson(reviewed);
    expect(saved).toMatchObject({
      name: reviewed.name,
      app: reviewed.app,
      outcome: { kind: "file", ...reviewed.outcome },
    });
    expect(
      saved.steps.map(({ title, instruction, control }) => ({ title, instruction, control })),
    ).toEqual([
      { title: "Open", instruction: "Click File.", control: undefined },
      { title: "Save", instruction: "Press Save.", control: "Save" },
    ]);
  });

  it("refuses what a save refuses, with the save's reason, and writes nothing", async () => {
    const { store, dir } = await makeRig();
    const first = await store.addLesson(draft());
    const before = await readFile(join(dir, LESSONS_SEALED_FILE));
    const cases: [Promise<unknown>, Promise<unknown>][] = [
      [store.reviewLesson(draft({ name: "   " }), null), store.addLesson(draft({ name: "   " }))],
      [
        store.reviewLesson(draft({ steps: [{ title: "a\nb", instruction: "i" }] }), null),
        store.addLesson(draft({ steps: [{ title: "a\nb", instruction: "i" }] })),
      ],
      [
        store.reviewLesson(draft({ outcome: { folder: "relative", pattern: "*.fbx" } }), null),
        store.addLesson(draft({ outcome: { folder: "relative", pattern: "*.fbx" } })),
      ],
      [store.reviewLesson(draft(), null), store.addLesson(draft())],
      [store.reviewLesson(draft(), "gone"), store.editLesson("gone", draft())],
    ];
    for (const [review, save] of cases) {
      const reason = await refusal(review);
      expect(reason).toBe(await refusal(save));
    }
    // An edit may keep its own name.
    await expect(store.reviewLesson(draft(), first.id)).resolves.toMatchObject({
      name: "Export the hero",
    });
    expect(store.list()).toHaveLength(1);
    expect(await readFile(join(dir, LESSONS_SEALED_FILE))).toEqual(before);
  });

  it("refuses a new lesson past the 50th, as a save does", async () => {
    const { store } = await makeRig();
    for (let i = 0; i < 50; i++) await store.addLesson(draft({ name: `lesson ${i}` }));
    expect(await refusal(store.reviewLesson(draft({ name: "one too many" }), null))).toContain(
      "at most 50",
    );
    // An edit of one of them still reviews.
    const id = store.list()[0]?.id ?? "";
    await expect(store.reviewLesson(draft({ name: "lesson 0" }), id)).resolves.toBeTruthy();
  });
});

describe("LessonsStore edit", () => {
  it("keeps unchanged step ids and editedAt, stamps changed and new steps", async () => {
    const { store, clock } = await makeRig();
    const first = await store.addLesson(draft());
    const [a, b] = first.steps;
    if (!a || !b) throw new Error("steps");
    clock.t = 2000;
    const second = await store.editLesson(
      first.id,
      draft({
        steps: [
          { id: a.id, title: a.title, instruction: a.instruction, control: a.control },
          { id: b.id, title: b.title, instruction: "Choose Export, then glTF." },
          { title: "Save", instruction: "Press Save." },
        ],
      }),
    );
    expect(second.id).toBe(first.id);
    expect(second.addedAt).toBe(first.addedAt);
    expect(second.editedAt).toBe(2000);
    expect(second.steps[0]).toEqual(a);
    expect(second.steps[1]?.id).toBe(b.id);
    expect(second.steps[1]?.editedAt).toBe(2000);
    expect(second.steps[2]?.id).not.toBe(a.id);
    expect(second.steps[2]?.id).not.toBe(b.id);
    expect(second.steps[2]?.editedAt).toBe(2000);

    clock.t = 3000;
    const third = await store.editLesson(
      first.id,
      draft({
        steps: second.steps.map((s) => ({
          id: s.id,
          title: s.title,
          instruction: s.instruction,
          control: s.control,
        })),
      }),
    );
    expect(third.steps[0]?.editedAt).toBeUndefined();
    expect(third.steps[1]?.editedAt).toBe(2000);
    expect(third.steps[2]?.editedAt).toBe(2000);
    expect(third.editedAt).toBe(3000);
  });

  it("treats a changed title or control as a change, and an unknown id as a new step", async () => {
    const { store, clock } = await makeRig();
    const first = await store.addLesson(draft());
    const [a, b] = first.steps;
    if (!a || !b) throw new Error("steps");
    clock.t = 2000;
    const next = await store.editLesson(
      first.id,
      draft({
        steps: [
          { id: a.id, title: "Open the File menu", instruction: a.instruction, control: a.control },
          { id: b.id, title: b.title, instruction: b.instruction, control: "Export" },
          { id: "not-a-step-of-hers", title: "Extra", instruction: "More." },
        ],
      }),
    );
    expect(next.steps[0]?.editedAt).toBe(2000);
    expect(next.steps[1]?.editedAt).toBe(2000);
    expect(next.steps[2]?.id).not.toBe("not-a-step-of-hers");
    expect(next.steps[2]?.editedAt).toBe(2000);
  });

  it("keeps attempts, allows its own name, refuses another lesson's, and refuses an unknown lesson", async () => {
    const { store } = await makeRig();
    const one = await store.addLesson(draft({ name: "one" }));
    await store.addLesson(draft({ name: "two" }));
    await store.recordAttempt(one.id, attempt());
    const edited = await store.editLesson(one.id, draft({ name: "ONE" }));
    expect(edited.attempts).toHaveLength(1);
    await refusal(store.editLesson(one.id, draft({ name: "Two" })));
    await refusal(store.editLesson("missing", draft({ name: "three" })));
  });
});

describe("LessonsStore recordAttempt", () => {
  it("appends, and keeps the last 20 done and the last 5 stopped, in order", async () => {
    const { store } = await makeRig();
    const lesson = await store.addLesson(draft());
    for (let i = 0; i < 25; i++) {
      await store.recordAttempt(lesson.id, attempt({ startedAt: i, endedAt: i, ended: "done" }));
      if (i % 2 === 0) {
        await store.recordAttempt(
          lesson.id,
          attempt({ startedAt: 100 + i, endedAt: 100 + i, ended: "stopped" }),
        );
      }
    }
    const kept = store.get(lesson.id)?.attempts ?? [];
    const done = kept.filter((a) => a.ended === "done").map((a) => a.startedAt);
    const stopped = kept.filter((a) => a.ended === "stopped").map((a) => a.startedAt);
    expect(done).toEqual(Array.from({ length: 20 }, (_, i) => i + 5));
    expect(stopped).toEqual([116, 118, 120, 122, 124]);
    // Interleaved as they were recorded: each stopped one sits after the done one before it.
    expect(kept.map((a) => a.startedAt)).toEqual(
      [...kept.map((a) => a.startedAt)].sort((x, y) => (x % 100) - (y % 100) || x - y),
    );
  });

  it("returns false on an unknown id and writes nothing", async () => {
    const { store, dir } = await makeRig();
    expect(await store.recordAttempt("nope", attempt())).toBe(false);
    expect(await readdir(dir)).not.toContain(LESSONS_SEALED_FILE);
  });

  it("drops step ids that are no longer in the lesson", async () => {
    const { store } = await makeRig();
    const lesson = await store.addLesson(draft());
    const gone = lesson.steps[0]?.id ?? "";
    const stays = lesson.steps[1]?.id ?? "";
    await store.editLesson(
      lesson.id,
      draft({ steps: [{ id: stays, title: "Export", instruction: "Choose Export, then FBX." }] }),
    );
    expect(
      await store.recordAttempt(
        lesson.id,
        attempt({ helpAsked: [gone, stays], shownAgain: [gone, stays] }),
      ),
    ).toBe(true);
    const recorded = store.get(lesson.id)?.attempts[0];
    expect(recorded?.helpAsked).toEqual([stays]);
    expect(recorded?.shownAgain).toEqual([stays]);
  });
});

describe("LessonsStore before load and bad input", () => {
  it("reads the file first when changed before load(), so nothing is replaced", async () => {
    const { store, reopen } = await makeRig();
    await store.addLesson(draft({ name: "first" }));
    const fresh = reopen();
    await fresh.addLesson(draft({ name: "second" }));
    const again = reopen();
    await again.load();
    expect(again.list().map((l) => l.name)).toEqual(["first", "second"]);
  });

  it("refuses an attempt that is not well formed and writes nothing", async () => {
    const { store, enc } = await makeRig();
    const lesson = await store.addLesson(draft());
    const before = await enc.readEncrypted(LESSONS_SEALED_FILE);
    const bad = [
      attempt({ ended: "x" as "done" }),
      attempt({ check: "x" as "none" }),
      attempt({ startedAt: Number.NaN }),
      attempt({ startedAt: 5, endedAt: 4 }),
      attempt({ helpAsked: "a" as unknown as string[] }),
      attempt({ shownAgain: [1] as unknown as string[] }),
    ];
    for (const a of bad) expect(await store.recordAttempt(lesson.id, a)).toBe(false);
    expect((await enc.readEncrypted(LESSONS_SEALED_FILE)).equals(before)).toBe(true);
    expect(store.get(lesson.id)?.attempts).toEqual([]);
  });

  it("loads the good lesson beside a bad one and keeps the copy aside on the next write", async () => {
    const { store, enc, dir, reopen } = await makeRig();
    const good = await store.addLesson(draft({ name: "good" }));
    await enc.writeEncrypted(
      LESSONS_SEALED_FILE,
      JSON.stringify({ version: 1, lessons: [good, { id: 7 }] }),
    );
    const fresh = reopen();
    await fresh.load();
    expect(fresh.list().map((l) => l.name)).toEqual(["good"]);
    await fresh.addLesson(draft({ name: "later" }));
    const names = await readdir(dir);
    expect(names.some((n) => n.startsWith(`${LESSONS_SEALED_FILE}.unopened-`))).toBe(true);
  });

  it("gives a step id used twice in a draft a new id and a stamp the second time", async () => {
    const { store, clock } = await makeRig();
    const first = await store.addLesson(draft());
    const a = first.steps[0];
    if (!a) throw new Error("steps");
    clock.t = 9000;
    const next = await store.editLesson(
      first.id,
      draft({
        steps: [
          { id: a.id, title: a.title, instruction: a.instruction, control: a.control },
          { id: a.id, title: a.title, instruction: a.instruction, control: a.control },
        ],
      }),
    );
    expect(next.steps[0]?.id).toBe(a.id);
    expect(next.steps[1]?.id).not.toBe(a.id);
    expect(next.steps[1]?.editedAt).toBe(9000);
  });
});

describe("LessonsStore forgetLessonAttemptsSince", () => {
  it("drops by endedAt, keeps lessons, counts, and writes only when something went", async () => {
    const { store, enc } = await makeRig();
    const lesson = await store.addLesson(draft());
    await store.recordAttempt(lesson.id, attempt({ startedAt: 10, endedAt: 20 }));
    await store.recordAttempt(lesson.id, attempt({ startedAt: 40, endedAt: 60 }));
    await store.recordAttempt(lesson.id, attempt({ startedAt: 70, endedAt: 80 }));
    const before = await enc.readEncrypted(LESSONS_SEALED_FILE);
    expect(await store.forgetLessonAttemptsSince(1000)).toBe(0);
    expect((await enc.readEncrypted(LESSONS_SEALED_FILE)).equals(before)).toBe(true);
    // Started before the cut, ended after it: dropped. Ended before it: kept.
    expect(await store.forgetLessonAttemptsSince(50)).toBe(2);
    const left = store.get(lesson.id);
    expect(left?.attempts.map((a) => a.endedAt)).toEqual([20]);
    expect(store.list()).toHaveLength(1);
  });
});

describe("LessonsStore reset and delete", () => {
  it("resets one lesson's progress, deletes one, deletes all and removes the file", async () => {
    const { store, dir } = await makeRig();
    const one = await store.addLesson(draft({ name: "one" }));
    const two = await store.addLesson(draft({ name: "two" }));
    await store.recordAttempt(one.id, attempt());
    const reset = await store.resetLessonProgress(one.id);
    expect(reset?.attempts).toEqual([]);
    expect(store.get(one.id)?.attempts).toEqual([]);
    expect(await store.resetLessonProgress("nope")).toBeNull();
    expect(await store.deleteLesson(two.id)).toBe(true);
    expect(await store.deleteLesson(two.id)).toBe(false);
    expect(store.list().map((l) => l.id)).toEqual([one.id]);
    await store.deleteAllLessons();
    expect(store.list()).toEqual([]);
    expect(await readdir(dir)).not.toContain(LESSONS_SEALED_FILE);
  });
});

describe("LessonsStore sealed file", () => {
  it("is lessons.enc on disk, sealed, and survives a reload with the exact shape", async () => {
    const { store, dir, reopen, clock } = await makeRig();
    clock.t = 4000;
    const lesson = await store.addLesson(draft({ app: "Blender" }));
    await store.recordAttempt(lesson.id, attempt({ helpAsked: [lesson.steps[0]?.id ?? ""] }));
    const bytes = await readFile(join(dir, LESSONS_SEALED_FILE));
    expect(bytes.includes("Export the hero")).toBe(false);
    const again = reopen();
    await again.load();
    expect(again.list()).toEqual(store.list());
    const stored = again.list()[0];
    expect(Object.keys(stored ?? {}).sort()).toEqual(
      ["addedAt", "addedBy", "app", "attempts", "id", "name", "outcome", "steps"].sort(),
    );
    expect(Object.keys(stored?.steps[0] ?? {}).sort()).toEqual(
      ["control", "id", "instruction", "title"].sort(),
    );
    expect(Object.keys(stored?.attempts[0] ?? {}).sort()).toEqual(
      ["check", "endedAt", "ended", "helpAsked", "shownAgain", "startedAt"].sort(),
    );
  });

  it("hands out clones that cannot change what is stored", async () => {
    const { store } = await makeRig();
    const lesson = await store.addLesson(draft());
    lesson.name = "changed";
    store.list()[0]?.steps.pop();
    const got = store.get(lesson.id);
    if (got?.steps[0]) got.steps[0].title = "changed";
    const found = store.findByName("EXPORT the hero");
    expect(found?.name).toBe("Export the hero");
    expect(found?.steps).toHaveLength(2);
    expect(found?.steps[0]?.title).toBe("Open File");
    expect(store.findByName("nothing")).toBeNull();
  });

  it.each([
    ["bad JSON", "{not json"],
    ["a newer version", JSON.stringify({ version: 2 })],
    ["lessons that is not a list", JSON.stringify({ version: 1, lessons: "x" })],
    ["a lesson that cannot be read", JSON.stringify({ version: 1, lessons: [{ id: 5 }] })],
  ])("loads %s as empty and keeps that copy beside the next write", async (_label, text) => {
    const { store, enc, dir, reopen } = await makeRig();
    await enc.writeEncrypted(LESSONS_SEALED_FILE, text);
    const original = await readFile(join(dir, LESSONS_SEALED_FILE));
    const fresh = reopen();
    await fresh.load();
    expect(fresh.list()).toEqual([]);
    await fresh.addLesson(draft());
    const names = await readdir(dir);
    expect(names).toContain(LESSONS_SEALED_FILE);
    const aside = names.filter((n) => n.startsWith(`${LESSONS_SEALED_FILE}.unopened-`));
    expect(aside).toHaveLength(1);
    expect((await readFile(join(dir, aside[0] ?? ""))).equals(original)).toBe(true);
    expect(store.list()).toEqual([]);
  });

  it("loads a file that does not open as empty and keeps it beside the next write", async () => {
    const { dir, reopen } = await makeRig();
    await writeFile(join(dir, LESSONS_SEALED_FILE), "not sealed at all");
    const fresh = reopen();
    await fresh.load();
    expect(fresh.list()).toEqual([]);
    await fresh.addLesson(draft());
    const names = await readdir(dir);
    expect(names.some((n) => n.startsWith(`${LESSONS_SEALED_FILE}.unopened-`))).toBe(true);
  });
});

describe("lessons.enc and her start", () => {
  it("is a self-checked sealed file with its own wording", () => {
    expect(isSelfCheckedSealedFile("lessons.enc")).toBe(true);
    expect(selfCheckedFileNotice("lessons.enc", "left out")).toMatch(
      /^Your practice lessons no longer open, so they were left out\. Saving a lesson/,
    );
  });

  it("does not stop the start-time key check when its file is damaged", async () => {
    const dir = await makeDir();
    const enc = new EncryptedStore({ dataDir: dir, key: randomBytes(32) });
    await enc.writeEncrypted("exclusions.enc", "{}");
    await writeFile(join(dir, "lessons.enc"), "not sealed at all");
    const check = (enc as unknown as { verifyExistingCiphertextAccess(): void })
      .verifyExistingCiphertextAccess;
    expect(() => check.call(enc)).not.toThrow();
  });
});

import { join } from "node:path";
import type { HTMLButtonElement, HTMLElement, HTMLInputElement } from "happy-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import { openSettingsPage, type SettingsPage } from "./helpers/rendererHarness.ts";
import type { OutcomeDeps } from "../src/core/lessonOutcome.ts";
import type { LessonAttempt } from "../src/core/lessonTypes.ts";
import { LessonsStore, type LessonDraft } from "../src/core/lessons.ts";
import type { PracticeRuns } from "../src/core/practiceRun.ts";

vi.mock("electron", async () => (await import("./helpers/electronStandIn.ts")).electronStandIn());

/**
 * The Lessons section of Settings, driven on the real page and the real Settings IPC: the
 * list, the editor, saving as the review, the refusals, Reset, Delete and Practise.
 */

let page: SettingsPage | null = null;

afterEach(async () => {
  const closing = page;
  page = null;
  await closing?.close();
});

/** The save-time outcome check, faked: every absolute folder exists. */
const SAVE_DEPS: OutcomeDeps = {
  fs: {
    realpath: async (p: string) => p,
    readdir: async () => [],
    lstat: async () => ({
      isFile: () => false,
      isSymbolicLink: () => false,
      isDirectory: () => true,
      size: 0,
      mtimeMs: 0,
    }),
  },
  dataDir: "/nowhere/data",
  exclusionPolicy: () => null,
  wait: async () => undefined,
  platform: "linux",
  insideDataDir: async () => false,
};

const HERO: LessonDraft = {
  name: "Export the hero",
  steps: [
    { title: "Open File", instruction: "Click the File menu." },
    { title: "Export", instruction: "Choose FBX." },
  ],
  outcome: { folder: "/home/owner/Exports", pattern: "*.fbx" },
};

const attempt = (ended: LessonAttempt["ended"], check: LessonAttempt["check"]): LessonAttempt => ({
  startedAt: 1,
  endedAt: 2,
  ended,
  check,
  helpAsked: [],
  shownAgain: [],
});

interface Opened {
  settings: SettingsPage;
  store: LessonsStore;
  practised: string[];
}

type PractiseReply = { started: false; reason: string } | { started: true; attemptNumber: number };

async function open(
  seed: { draft: LessonDraft; attempts?: LessonAttempt[] }[] = [],
  practiseReply: PractiseReply | Promise<PractiseReply> = {
    started: true,
    attemptNumber: 1,
  },
  fs: Partial<OutcomeDeps["fs"]> = {},
): Promise<Opened> {
  const practised: string[] = [];
  let store: LessonsStore | null = null;
  page = await openSettingsPage({
    deps: async ({ dataDir }) => {
      const made = new LessonsStore(join(dataDir, "lessons.json"), {
        outcomeDeps: { ...SAVE_DEPS, fs: { ...SAVE_DEPS.fs, ...fs } },
      });
      await made.load();
      for (const { draft, attempts } of seed) {
        const lesson = await made.addLesson(draft);
        for (const each of attempts ?? []) await made.recordAttempt(lesson.id, each);
      }
      store = made;
      return {
        lessons: () => made,
        practice: () =>
          ({
            start: async (id: string) => {
              practised.push(id);
              return await practiseReply;
            },
          }) as unknown as PracticeRuns,
      };
    },
  });
  if (!store) throw new Error("the store was not made");
  return { settings: page, store, practised };
}

function rows(settings: SettingsPage) {
  return settings.queryAll("#lessons-list li");
}

function fillNewHero(settings: SettingsPage): void {
  settings.click("lessons-new");
  settings.fill("lesson-name", HERO.name);
  settings.click("lesson-step-add");
  const titles = settings.queryAll<HTMLInputElement>(".lesson-step-title");
  const instructions = settings.queryAll<HTMLInputElement>(".lesson-step-instruction");
  HERO.steps.forEach((step, index) => {
    settings.fill(titles[index] as HTMLInputElement, step.title);
    settings.fill(instructions[index] as HTMLInputElement, step.instruction);
  });
}

async function pickFolderAndPattern(settings: SettingsPage): Promise<void> {
  settings.setChecked("lesson-check", true);
  settings.electron.dialog.open.push({ canceled: false, filePaths: ["/home/owner/Exports"] });
  settings.click("lesson-folder-pick");
  await settings.settle();
  settings.fill("lesson-pattern", "*.fbx");
}

describe("Settings: Lessons", () => {
  it("shows the title and a New lesson button, and no rows, when none is written", async () => {
    const { settings } = await open();
    expect(settings.byId("lessons-title").textContent).toBe("Lessons");
    expect(rows(settings)).toHaveLength(0);
    expect(settings.isShown("lessons-new")).toBe(true);
    expect(settings.isShown("lesson-form")).toBe(false);
    expect(settings.missingIds).toEqual([]);
  });

  it("shows a lesson with its steps, its check and its record", async () => {
    const { settings } = await open([
      {
        draft: HERO,
        attempts: [attempt("done", "failed"), attempt("done", "passed"), attempt("done", "passed")],
      },
    ]);
    const [row] = rows(settings);
    expect(row?.textContent).toContain("Export the hero");
    expect(row?.textContent).toContain("2 steps");
    expect(row?.textContent).toContain("checks for *.fbx in Exports");
    expect(row?.textContent).toContain("3 practices · last: it worked");
  });

  it.each([
    ["the last done attempt passed", [attempt("done", "passed")], "1 practice · last: it worked"],
    [
      "the last done attempt failed",
      [attempt("done", "passed"), attempt("done", "failed")],
      "2 practices · last: it didn't",
    ],
    ["he said no", [attempt("done", "said-no")], "1 practice · last: it didn't"],
    [
      "he said yes (his word is not a check)",
      [attempt("done", "said-yes")],
      "1 practice · last: not checked",
    ],
    ["no check ran", [attempt("done", "none")], "1 practice · last: not checked"],
    [
      "a stopped attempt came last",
      [attempt("done", "passed"), attempt("stopped", "none")],
      "1 practice · last: it worked",
    ],
    ["only a stopped attempt", [attempt("stopped", "none")], "not practised yet"],
    ["no attempt at all", [], "not practised yet"],
  ])("the row says the record when %s", async (_what, attempts, line) => {
    const { settings } = await open([{ draft: HERO, attempts }]);
    expect(rows(settings)[0]?.textContent).toContain(line);
  });

  it("says no check when the lesson has none", async () => {
    const { settings } = await open([{ draft: { ...HERO, outcome: null } }]);
    expect(rows(settings)[0]?.textContent).toContain("no check");
  });

  it("saving shows the review first, with every step in order and where she will look, and stores nothing", async () => {
    const { settings, store } = await open();
    fillNewHero(settings);
    await pickFolderAndPattern(settings);
    settings.click("lesson-review-btn");
    await settings.settle();
    expect(settings.isShown("lesson-review")).toBe(true);
    const review = settings.text("lesson-review");
    expect(review).toContain("Export the hero");
    expect(review.indexOf("Open File")).toBeGreaterThan(-1);
    expect(review.indexOf("Click the File menu.")).toBeGreaterThan(review.indexOf("Open File"));
    const second = review.indexOf("Export ", review.indexOf("Click the File menu."));
    expect(second).toBeGreaterThan(-1);
    expect(review.indexOf("Choose FBX.")).toBeGreaterThan(second);
    expect(review).toContain("She will look in /home/owner/Exports for a new file matching *.fbx");
    expect(settings.calls("settings:lesson-save")).toHaveLength(0);
    expect(store.list()).toEqual([]);
  });

  it("the summary shows the text as it will be stored and the real folder, and that is what is saved", async () => {
    const { settings, store } = await open([], undefined, {
      realpath: async (p: string) => (p === "/home/owner/Link" ? "/home/owner/Exports" : p),
    });
    fillNewHero(settings);
    settings.fill("lesson-name", "  Export   the <b>hero</b> ");
    settings.fill(
      settings.queryAll<HTMLInputElement>(".lesson-step-instruction")[0] as HTMLInputElement,
      "Click   the <i>File</i> menu.",
    );
    settings.setChecked("lesson-check", true);
    settings.fill("lesson-folder", "/home/owner/Link");
    settings.fill("lesson-pattern", " *.fbx ");
    settings.click("lesson-review-btn");
    await settings.settle();
    const review = settings.text("lesson-review");
    expect(review).toContain("Export the hero");
    expect(review).not.toContain("<b>");
    expect(review).toContain("Click the File menu.");
    expect(review).toContain("She will look in /home/owner/Exports for a new file matching *.fbx");
    expect(review).not.toContain("/home/owner/Link");
    expect(store.list()).toEqual([]);
    settings.click("lesson-save-confirm");
    await settings.settle();
    expect(settings.calls("settings:lesson-save")[0]?.args[0]).toMatchObject({
      name: "Export the hero",
      outcome: { folder: "/home/owner/Exports", pattern: "*.fbx" },
    });
    expect(store.list()[0]).toMatchObject({
      name: "Export the hero",
      outcome: { folder: "/home/owner/Exports", pattern: "*.fbx" },
    });
    expect(store.list()[0]?.steps[0]?.instruction).toBe("Click the File menu.");
  });

  it("only 'Save this lesson' stores it, and the row appears", async () => {
    const { settings, store } = await open();
    fillNewHero(settings);
    await pickFolderAndPattern(settings);
    settings.click("lesson-review-btn");
    await settings.settle();
    settings.click("lesson-save-confirm");
    await settings.settle();
    expect(settings.calls("settings:lesson-save")).toHaveLength(1);
    expect(store.list()).toHaveLength(1);
    expect(store.list()[0]).toMatchObject({
      name: "Export the hero",
      outcome: { folder: "/home/owner/Exports", pattern: "*.fbx" },
    });
    expect(store.list()[0]?.steps.map((step) => step.title)).toEqual(["Open File", "Export"]);
    expect(rows(settings)).toHaveLength(1);
    expect(settings.isShown("lesson-form")).toBe(false);
  });

  it("the review says she will ask when the lesson has no check", async () => {
    const { settings } = await open();
    fillNewHero(settings);
    settings.click("lesson-review-btn");
    await settings.settle();
    expect(settings.text("lesson-review")).toContain(
      "She won't be able to check the result, so she will ask you",
    );
  });

  it("'Keep editing' goes back to the form with what he typed, and stores nothing", async () => {
    const { settings, store } = await open();
    fillNewHero(settings);
    settings.click("lesson-review-btn");
    await settings.settle();
    settings.click("lesson-review-back");
    expect(settings.isShown("lesson-review")).toBe(false);
    expect(settings.input("lesson-name").value).toBe("Export the hero");
    expect(store.list()).toEqual([]);
  });

  it("shows a refusal inline on Save, before any summary, and keeps what he typed", async () => {
    const { settings, store } = await open();
    fillNewHero(settings);
    settings.fill("lesson-name", "   ");
    settings.click("lesson-review-btn");
    await settings.settle();
    expect(settings.text("lesson-form-note")).toContain("Give the lesson a name.");
    expect(settings.isShown("lesson-form")).toBe(true);
    expect(settings.isShown("lesson-review")).toBe(false);
    expect(settings.calls("settings:lesson-save")).toHaveLength(0);
    expect(store.list()).toEqual([]);
    expect(settings.queryAll<HTMLInputElement>(".lesson-step-title")[0]?.value).toBe("Open File");
  });

  it("refuses a folder the store refuses, with its reason", async () => {
    const { settings } = await open();
    fillNewHero(settings);
    settings.setChecked("lesson-check", true);
    settings.fill("lesson-folder", "not/absolute");
    settings.fill("lesson-pattern", "*.fbx");
    settings.click("lesson-review-btn");
    await settings.settle();
    expect(settings.text("lesson-form-note")).toContain("Pick a folder that exists.");
    expect(settings.isShown("lesson-review")).toBe(false);
  });

  it("edits a lesson: the form holds it, and saving sends its id", async () => {
    const { settings, store } = await open([{ draft: HERO }]);
    const id = store.list()[0]?.id ?? "";
    settings.click(settings.button("Edit"));
    expect(settings.input("lesson-name").value).toBe("Export the hero");
    expect(settings.queryAll<HTMLInputElement>(".lesson-step-title").map((e) => e.value)).toEqual([
      "Open File",
      "Export",
    ]);
    settings.fill("lesson-name", "Export the hero twice");
    settings.click("lesson-review-btn");
    await settings.settle();
    expect(settings.calls("settings:lesson-review")[0]?.args[1]).toBe(id);
    settings.click("lesson-save-confirm");
    await settings.settle();
    expect(settings.calls("settings:lesson-save")[0]?.args[1]).toBe(id);
    expect(store.list()).toHaveLength(1);
    expect(store.list()[0]).toMatchObject({ id, name: "Export the hero twice" });
  });

  it("moves and removes steps in the form", async () => {
    const { settings } = await open();
    fillNewHero(settings);
    settings.click(settings.queryAll<HTMLButtonElement>(".lesson-step-down")[0] as HTMLElement);
    expect(settings.queryAll<HTMLInputElement>(".lesson-step-title").map((e) => e.value)).toEqual([
      "Export",
      "Open File",
    ]);
    settings.click(settings.queryAll<HTMLButtonElement>(".lesson-step-remove")[0] as HTMLElement);
    expect(settings.queryAll<HTMLInputElement>(".lesson-step-title").map((e) => e.value)).toEqual([
      "Open File",
    ]);
  });

  it("Reset asks once and clears the record only on a yes", async () => {
    const { settings, store } = await open([
      { draft: HERO, attempts: [attempt("done", "passed")] },
    ]);
    settings.click(settings.button("Reset"));
    await settings.settle();
    expect(settings.electron.dialog.calls.filter((c) => c.kind === "message")).toHaveLength(1);
    expect(store.list()[0]?.attempts).toHaveLength(1);
    settings.electron.dialog.message.push({ response: 0 });
    settings.click(settings.button("Reset"));
    await settings.settle();
    expect(store.list()[0]?.attempts).toEqual([]);
    expect(rows(settings)[0]?.textContent).toContain("not practised yet");
  });

  it("Delete asks once and removes the lesson only on a yes", async () => {
    const { settings, store } = await open([{ draft: HERO }]);
    settings.click(settings.button("Delete"));
    await settings.settle();
    expect(store.list()).toHaveLength(1);
    expect(rows(settings)).toHaveLength(1);
    settings.electron.dialog.message.push({ response: 0 });
    settings.click(settings.button("Delete"));
    await settings.settle();
    expect(store.list()).toEqual([]);
    expect(rows(settings)).toHaveLength(0);
    expect(settings.electron.dialog.calls.filter((c) => c.kind === "message")).toHaveLength(2);
  });

  it("Practise calls practiseLesson with the lesson's id", async () => {
    const { settings, store, practised } = await open([{ draft: HERO }]);
    settings.click(settings.button("Practise"));
    await settings.settle();
    expect(settings.calls("settings:lesson-practise").map((c) => c.args)).toEqual([
      [store.list()[0]?.id],
    ]);
    expect(practised).toEqual([store.list()[0]?.id]);
  });

  it("disables Practise while its call runs, so a double click starts one practice", async () => {
    let answer: (reply: PractiseReply) => void = () => undefined;
    const reply = new Promise<PractiseReply>((resolve) => {
      answer = resolve;
    });
    const { settings, practised } = await open([{ draft: HERO }], reply);
    const practise = settings.button("Practise");
    settings.click(practise);
    expect(practise.disabled).toBe(true);
    expect(() => settings.click(practise)).toThrow(/disabled/);
    answer({ started: true, attemptNumber: 1 });
    await settings.settle();
    expect(practised).toHaveLength(1);
    expect(practise.disabled).toBe(false);
    expect(settings.text("lessons-note")).toContain("Practice started.");
  });

  it("enables Practise again when the practice did not start", async () => {
    const { settings } = await open([{ draft: HERO }], {
      started: false,
      reason: "A practice is running on the PC.",
    });
    const practise = settings.button("Practise");
    settings.click(practise);
    await settings.settle();
    expect(practise.disabled).toBe(false);
  });

  it("shows the reason inline when a practice did not start", async () => {
    const { settings } = await open([{ draft: HERO }], {
      started: false,
      reason: "A practice is running on the PC.",
    });
    settings.click(settings.button("Practise"));
    await settings.settle();
    expect(settings.text("lessons-note")).toContain("A practice is running on the PC.");
  });
});

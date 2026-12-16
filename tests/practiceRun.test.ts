import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { EncryptedStore } from "../src/core/encryptedStore.ts";
import {
  GuidedCoach,
  GuidedCoachBlockedError,
  type CoachOverlayPayload,
  type CoachWindowTarget,
  type GuidedCoachOptions,
} from "../src/core/guidedCoachCore.ts";
import type { OutcomeDeps } from "../src/core/lessonOutcome.ts";
import type { Lesson, LessonAttempt } from "../src/core/lessonTypes.ts";
import { LessonsStore, type LessonDraft } from "../src/core/lessons.ts";
import {
  ANSWER_WINDOW_MS,
  CHECK_LIMIT_MS,
  PRACTICE_LINES,
  PracticeRuns,
  START_LIMIT_MS,
} from "../src/core/practiceRun.ts";
import type { SpatialContextBinder } from "../src/core/spatialBinding.ts";
import { manualTimers } from "./helpers/manualTimers.ts";

const FOLDER = "/home/alice/Exports";
const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await fn();
  }
});

/** What the fake folder holds; each test sets the verdict by changing it. */
interface FakeFolder {
  gone: boolean;
  files: Map<string, { size: number; mtimeMs: number }>;
  growing: boolean;
  /** When set, the check's waits hold here until it resolves. */
  gate: Promise<void> | null;
}

function fakeDeps(folder: FakeFolder): OutcomeDeps {
  let reads = 0;
  return {
    fs: {
      realpath: async (p: string) => {
        if (folder.gone) throw new Error("ENOENT");
        return p;
      },
      readdir: async () => [...folder.files.keys()],
      lstat: async (p: string) => {
        // The check joins with the platform's separator (a backslash on Windows).
        const name = basename(p);
        const f = folder.files.get(name);
        if (!f) throw new Error("ENOENT");
        reads += 1;
        return {
          isFile: () => true,
          isSymbolicLink: () => false,
          isDirectory: () => false,
          size: folder.growing ? f.size + reads : f.size,
          mtimeMs: f.mtimeMs,
        };
      },
    },
    dataDir: "/nowhere/data",
    exclusionPolicy: () => null,
    wait: async () => {
      if (folder.gate) await folder.gate;
    },
    platform: "linux",
    insideDataDir: async () => false,
  };
}

const WIN = (over: Partial<CoachWindowTarget> = {}): CoachWindowTarget => ({
  id: "w1",
  app: "blender",
  title: "Blender",
  x: 0,
  y: 0,
  width: 800,
  height: 600,
  ...over,
});

function draft(over: Partial<LessonDraft> = {}): LessonDraft {
  return {
    name: "Export the hero",
    steps: [
      { title: "Open File", instruction: "Click the File menu.", control: "File" },
      { title: "Choose Export", instruction: "Choose Export, then FBX." },
      { title: "Name it", instruction: "Type hero.fbx." },
      { title: "Save", instruction: "Press Save." },
    ],
    outcome: { folder: FOLDER, pattern: "*.fbx" },
    ...over,
  };
}

async function makeRig(
  opts: {
    lesson?: Partial<LessonDraft>;
    windows?: CoachWindowTarget[];
    ownWindow?: (w: CoachWindowTarget) => boolean;
    coachExtra?: GuidedCoachOptions;
    /** Runs on each window lookup, with its 1-based number, before the windows are returned. */
    onLayout?: (n: number) => Promise<void> | void;
  } = {},
) {
  const dir = await mkdtemp(join(tmpdir(), "astra-practice-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const enc = new EncryptedStore({ dataDir: dir, key: randomBytes(32) });
  const clock = { t: 10_000 };
  const folder: FakeFolder = {
    gone: false,
    files: new Map([["hero.fbx", { size: 100, mtimeMs: 20_000 }]]),
    growing: false,
    gate: null,
  };
  const saveDeps: OutcomeDeps = {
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
  const store = new LessonsStore(join(dir, "lessons.json"), {
    encryptedStore: enc,
    now: () => clock.t,
    outcomeDeps: saveDeps,
  });
  await store.load();
  const lesson = await store.addLesson(draft(opts.lesson));

  const payloads: CoachOverlayPayload[] = [];
  /** What the overlay shows now: the latest highlight, null once hidden. */
  const shown: { now: CoachOverlayPayload | null } = { now: null };
  const timers = manualTimers();
  const layoutCalls = { n: 0 };
  const newCoach = (): GuidedCoach =>
    new GuidedCoach({
      spatialBinder: {
        capture: async () => ({ window: null, excluded: false }),
      } as unknown as SpatialContextBinder,
      platformAdapter: {
        platform: "linux",
        windowManager: { layout: async () => ({ windows: [] }) },
        accessibilityTree: {
          controls: async () => ({ window: "w", more: 0, text: [], controls: [] }),
        },
      } as unknown as NonNullable<GuidedCoachOptions["platformAdapter"]>,
      onHighlight: (p) => {
        shown.now = p;
        if (p) payloads.push(p);
      },
      ...opts.coachExtra,
    });
  const coach = newCoach();
  const deps = fakeDeps(folder);
  const makeRuns = (c: GuidedCoach = coach) =>
    new PracticeRuns({
      store,
      coach: c,
      outcomeDeps: deps,
      layout: async () => {
        layoutCalls.n += 1;
        await opts.onLayout?.(layoutCalls.n);
        return opts.windows ?? [];
      },
      isOwnWindow: opts.ownWindow ?? (() => false),
      now: () => clock.t,
      setTimer: timers.set,
    });
  const runs = makeRuns();
  const last = (): CoachOverlayPayload => {
    const p = payloads[payloads.length - 1];
    if (!p) throw new Error("no payload yet");
    return p;
  };
  const attempts = (): LessonAttempt[] => store.get(lesson.id)?.attempts ?? [];
  /** Seeds finished attempts the fading rule reads. */
  const seed = async (n: number, over: Partial<LessonAttempt> = {}): Promise<void> => {
    for (let i = 0; i < n; i += 1) {
      await store.recordAttempt(lesson.id, {
        startedAt: 1 + i,
        endedAt: 2 + i,
        ended: "done",
        check: "passed",
        helpAsked: [],
        shownAgain: [],
        ...over,
      });
    }
  };
  return {
    dir,
    enc,
    store,
    lesson,
    coach,
    runs,
    makeRuns,
    newCoach,
    clock,
    folder,
    payloads,
    last,
    attempts,
    seed,
    layoutCalls,
    shown,
    timers,
  };
}

const ids = (l: Lesson): string[] => l.steps.map((s) => s.id);

describe("PracticeRuns", () => {
  it("shows every step in full on the first attempt and ends with the passed line", async () => {
    const r = await makeRig();
    const res = await r.runs.start(r.lesson.id);
    expect(res).toEqual({ started: true, attemptNumber: 1 });
    expect(r.last().label).toBe("Open File");
    expect(r.last().instruction).toBe("Click the File menu.");
    expect(r.last().practice?.asking).toBeUndefined();
    for (let i = 0; i < 3; i += 1) expect(await r.runs.command("next")).toBe(true);
    expect(r.last().label).toBe("Save");
    expect(r.attempts()).toHaveLength(0);
    expect(await r.runs.command("done")).toBe(true);
    expect(r.last().practice?.say).toBe("That worked: I can see hero.fbx in Exports.");
    expect(r.attempts()).toEqual([
      expect.objectContaining({ ended: "done", check: "passed", helpAsked: [], shownAgain: [] }),
    ]);
    expect(r.runs.active()).toBeNull();
  });

  it("gives hint copy on the second attempt, and hint and again are recorded without stopping", async () => {
    const r = await makeRig();
    await r.seed(1);
    const res = await r.runs.start(r.lesson.id);
    expect(res).toEqual({ started: true, attemptNumber: 2 });
    expect(r.last().label).toBe("Step 1 of 4");
    expect(r.last().instruction).toBe(PRACTICE_LINES.hintInstruction);
    expect(await r.runs.command("hint")).toBe(true);
    expect(r.last().label).toBe("Open File");
    expect(r.last().instruction).toBe(PRACTICE_LINES.titleOnlyInstruction);
    expect(r.last().active).toBe(true);
    expect(await r.runs.command("again")).toBe(true);
    expect(r.last().instruction).toBe("Click the File menu.");
    await r.runs.command("done");
    const a = r.attempts().at(-1);
    const first = ids(r.store.get(r.lesson.id) as Lesson)[0];
    expect(a?.helpAsked).toEqual([first]);
    expect(a?.shownAgain).toEqual([first]);
  });

  it("keeps a full step full and refuses hint on it, and records no duplicates", async () => {
    const r = await makeRig();
    await r.runs.start(r.lesson.id);
    expect(await r.runs.command("hint")).toBe(false);
    expect(await r.runs.command("again")).toBe(false);
    await r.runs.command("done");
    expect(r.attempts().at(-1)?.helpAsked).toEqual([]);
  });

  it("runs the quiet card after two clean attempts and asks which part", async () => {
    const r = await makeRig();
    await r.seed(2);
    const res = await r.runs.start(r.lesson.id);
    expect(res).toEqual({ started: true, attemptNumber: 3 });
    expect(r.last().totalSteps).toBe(1);
    expect(r.last().label).toBe("Practising Export the hero");
    expect(r.last().instruction).toBe(PRACTICE_LINES.quietRunInstruction);
    expect(await r.runs.command("again")).toBe(true);
    expect(r.runs.active()?.asking).toBe("which-part");
    expect(r.last().practice?.asking).toBe("which-part");
    expect(r.last().instruction).toBe(
      "1. Open File 2. Choose Export 3. Name it 4. Save Say its number.",
    );
    // The card's buttons: every part by number, with its whole title (R37).
    const parts = [
      { number: 1, title: "Open File" },
      { number: 2, title: "Choose Export" },
      { number: 3, title: "Name it" },
      { number: 4, title: "Save" },
    ];
    expect(r.last().practice?.parts).toEqual(parts);
    expect(await r.runs.command("pick", "zebra")).toBe(true);
    expect(r.last().label).toBe(PRACTICE_LINES.whichPartRetry);
    expect(r.runs.active()?.asking).toBe("which-part");
    expect(r.last().practice?.parts).toEqual(parts);
    expect(await r.runs.command("pick", "2")).toBe(true);
    expect(r.last().label).toBe("Choose Export");
    expect(r.last().instruction).toBe("Choose Export, then FBX.");
    expect(r.runs.active()?.asking).toBeNull();
    expect(r.last().practice?.parts).toBeUndefined();
    // "next" goes back to the quiet card and is not an end.
    expect(await r.runs.command("next")).toBe(true);
    expect(r.last().label).toBe("Practising Export the hero");
    expect(r.attempts()).toHaveLength(2);
    // Now "next" on the quiet card ends it.
    await r.runs.command("next");
    expect(r.attempts()).toHaveLength(3);
    const a = r.attempts().at(-1);
    expect(a?.helpAsked).toEqual([ids(r.lesson)[1]]);
    expect(a?.shownAgain).toEqual([ids(r.lesson)[1]]);
  });

  it("shows only the title for hint in the quiet run, and matches a title's words", async () => {
    const r = await makeRig();
    await r.seed(2);
    await r.runs.start(r.lesson.id);
    await r.runs.command("hint");
    await r.runs.command("pick", "name");
    expect(r.last().label).toBe("Name it");
    expect(r.last().instruction).toBe(PRACTICE_LINES.titleOnlyInstruction);
    await r.runs.command("done");
    const a = r.attempts().at(-1);
    expect(a?.helpAsked).toEqual([ids(r.lesson)[2]]);
    expect(a?.shownAgain).toEqual([]);
  });

  it("builds every verdict's line only from PRACTICE_LINES, and only passed says it worked", async () => {
    const lines = [
      PRACTICE_LINES.failed("*.fbx", "Exports"),
      PRACTICE_LINES.cannotCheck,
      PRACTICE_LINES.couldNotRun("Exports", PRACTICE_LINES.reasons["folder-gone"]),
      PRACTICE_LINES.couldNotRun("Exports", PRACTICE_LINES.reasons["folder-excluded"]),
      PRACTICE_LINES.couldNotRun("Exports", PRACTICE_LINES.reasons["folder-too-big"]),
      PRACTICE_LINES.stillWriting("hero.fbx", "Exports"),
      PRACTICE_LINES.saidYes,
      PRACTICE_LINES.saidNo,
    ];
    for (const line of lines) {
      expect(line).not.toMatch(/that worked|you did it|well done|done right|nailed|it worked/i);
    }
    expect(PRACTICE_LINES.passed("a.fbx", "Exports")).toMatch(/^That worked: /);
  });

  it("marks only the passed line and the still-being-written line as naming his file", async () => {
    const r = await makeRig();
    const endLine = async (answer?: "yes" | "no") => {
      await r.runs.start(r.lesson.id);
      await r.runs.command("done");
      const asked = r.last().practice;
      if (answer) await r.runs.command(answer);
      await r.runs.settled();
      return answer ? r.last().practice : asked;
    };
    expect(await endLine()).toMatchObject({
      say: PRACTICE_LINES.passed("hero.fbx", "Exports"),
      sayNamesFile: true,
    });
    r.folder.growing = true;
    expect(await endLine()).toMatchObject({
      say: PRACTICE_LINES.stillWriting("hero.fbx", "Exports"),
      sayNamesFile: true,
    });
    // His answer replaces the line, and the mark goes with it.
    const yes = await endLine("yes");
    r.folder.growing = false;
    expect(yes?.say).toBe(PRACTICE_LINES.saidYes);
    expect(yes).not.toHaveProperty("sayNamesFile");
    r.folder.files.clear();
    const failed = await endLine();
    expect(failed?.say).toBe(PRACTICE_LINES.failed("*.fbx", "Exports"));
    expect(failed).not.toHaveProperty("sayNamesFile");
    r.folder.gone = true;
    const gone = await endLine();
    expect(gone?.say).toBe(PRACTICE_LINES.couldNotRun("Exports", "it isn't there any more"));
    expect(gone).not.toHaveProperty("sayNamesFile");
    const no = await endLine("no");
    expect(no?.say).toBe(PRACTICE_LINES.saidNo);
    expect(no).not.toHaveProperty("sayNamesFile");

    const unchecked = await makeRig({ lesson: { outcome: null } });
    await unchecked.runs.start(unchecked.lesson.id);
    await unchecked.runs.command("done");
    expect(unchecked.last().practice?.say).toBe(PRACTICE_LINES.cannotCheck);
    expect(unchecked.last().practice).not.toHaveProperty("sayNamesFile");
  });

  it("says the failed line and holds the step back for a failed check", async () => {
    const r = await makeRig();
    r.folder.files.clear();
    await r.runs.start(r.lesson.id);
    await r.runs.command("done");
    expect(r.last().practice?.say).toBe(PRACTICE_LINES.failed("*.fbx", "Exports"));
    expect(r.attempts().at(-1)?.check).toBe("failed");
  });

  it("asks when the folder is gone, and a yes stores said-yes", async () => {
    const r = await makeRig();
    r.folder.gone = true;
    await r.runs.start(r.lesson.id);
    expect(r.runs.active()).not.toHaveProperty("askedAt");
    await r.runs.command("done");
    expect(r.last().practice?.say).toBe(
      "I couldn't look in Exports (it isn't there any more). Did it work?",
    );
    expect(r.runs.active()?.asking).toBe("did-it-work");
    // When it asked, so his voice can tell an answer from later words (ANSWER_WINDOW_MS).
    expect(r.runs.active()?.askedAt).toBe(r.clock.t);
    expect(r.attempts()).toHaveLength(0);
    expect(await r.runs.command("yes")).toBe(true);
    expect(r.last().practice?.say).toBe("Okay.");
    expect(r.last().practice?.asking).toBeUndefined();
    expect(r.attempts().at(-1)?.check).toBe("said-yes");
    expect(r.runs.active()).toBeNull();
  });

  it("asks when a file is still being written, and said-yes fades like no check", async () => {
    const r = await makeRig();
    r.folder.growing = true;
    await r.runs.start(r.lesson.id);
    await r.runs.command("done");
    expect(r.last().practice?.say).toBe(
      "hero.fbx in Exports was still being written. Did it work?",
    );
    expect(r.runs.active()?.asking).toBe("did-it-work");
    await r.runs.command("yes");
    r.folder.growing = false;
    const res = await r.runs.start(r.lesson.id);
    expect(res).toEqual({ started: true, attemptNumber: 2 });
    expect(r.last().label).toBe("Step 1 of 4");
  });

  it("asks for a lesson with no outcome; no stores said-no with its line", async () => {
    const r = await makeRig({ lesson: { outcome: null } });
    await r.runs.start(r.lesson.id);
    await r.runs.command("done");
    expect(r.last().practice?.say).toBe(PRACTICE_LINES.cannotCheck);
    expect(await r.runs.command("no")).toBe(true);
    expect(r.last().practice?.say).toBe(PRACTICE_LINES.saidNo);
    expect(r.attempts().at(-1)?.check).toBe("said-no");
  });

  it("stores a held question as none when a new start comes", async () => {
    const r = await makeRig({ lesson: { outcome: null } });
    await r.runs.start(r.lesson.id);
    await r.runs.command("done");
    await r.runs.start(r.lesson.id);
    expect(r.attempts()).toEqual([expect.objectContaining({ ended: "done", check: "none" })]);
    expect(r.last().practice?.asking).toBeUndefined();
    expect(r.last().practice?.say).toBeUndefined();
  });

  it("refuses an answer after 60 s and stores none", async () => {
    const r = await makeRig({ lesson: { outcome: null } });
    await r.runs.start(r.lesson.id);
    await r.runs.command("done");
    r.clock.t += 60_001;
    expect(await r.runs.command("yes")).toBe(false);
    expect(r.attempts()).toEqual([expect.objectContaining({ ended: "done", check: "none" })]);
    expect(r.runs.active()).toBeNull();
  });

  it("accepts an answer exactly at 60 s", async () => {
    const r = await makeRig({ lesson: { outcome: null } });
    await r.runs.start(r.lesson.id);
    await r.runs.command("done");
    r.clock.t += 60_000;
    expect(await r.runs.command("yes")).toBe(true);
  });

  it("stores the card closing on an open question as none, saying nothing", async () => {
    const r = await makeRig({ lesson: { outcome: null } });
    const s = await r.runs.start(r.lesson.id);
    expect(s.started).toBe(true);
    await r.runs.command("done");
    await r.coach.stop();
    await r.runs.settled();
    expect(r.attempts()).toEqual([expect.objectContaining({ ended: "done", check: "none" })]);
    expect(await r.runs.command("yes")).toBe(false);
  });

  it("stores stopped with no line for endAsStopped and for the coach stopping", async () => {
    const r = await makeRig();
    await r.runs.start(r.lesson.id);
    r.runs.endAsStopped();
    await r.runs.settled();
    expect(r.attempts()).toEqual([expect.objectContaining({ ended: "stopped", check: "none" })]);
    expect(r.last().practice?.say).toBeUndefined();

    await r.runs.start(r.lesson.id);
    await r.coach.stop();
    await r.runs.settled();
    expect(r.attempts()).toHaveLength(2);
    expect(r.attempts()[1]).toEqual(expect.objectContaining({ ended: "stopped", check: "none" }));
    expect(r.last().practice?.say).toBeUndefined();
    expect(await r.runs.command("done")).toBe(false);
  });

  it("stops by command and writes once", async () => {
    const r = await makeRig();
    await r.runs.start(r.lesson.id);
    expect(await r.runs.command("stop")).toBe(true);
    expect(r.attempts()).toHaveLength(1);
    expect(r.attempts()[0]?.ended).toBe("stopped");
  });

  it("ends as done and checks when the overlay's Next is pressed on the last step", async () => {
    const r = await makeRig();
    await r.runs.start(r.lesson.id);
    await r.coach.nextStep();
    await r.coach.nextStep();
    await r.coach.nextStep();
    expect(r.attempts()).toHaveLength(0);
    await r.coach.nextStep();
    await r.runs.settled();
    expect(r.last().practice?.say).toBe("That worked: I can see hero.fbx in Exports.");
    // Another press after the end changes nothing.
    await r.coach.nextStep();
    await r.runs.settled();
    expect(r.attempts()).toHaveLength(1);
  });

  it("writes once when next is pressed on the last step through the command", async () => {
    const r = await makeRig();
    await r.runs.start(r.lesson.id);
    for (let i = 0; i < 4; i += 1) await r.runs.command("next");
    expect(r.attempts()).toHaveLength(1);
    expect(r.attempts()[0]?.check).toBe("passed");
  });

  it("stores nothing for a dropped run, and the next start reports the same attempt number", async () => {
    const r = await makeRig();
    await r.runs.start(r.lesson.id);
    // A real restart has no old listener: the restarted instance gets its own coach.
    const again = r.makeRuns(r.newCoach());
    const res = await again.start(r.lesson.id);
    expect(res).toEqual({ started: true, attemptNumber: 1 });
    await r.runs.settled();
    await again.settled();
    expect(r.attempts()).toHaveLength(0);
  });

  it("stores the first run as stopped when another lesson starts, with a clean first payload", async () => {
    const r = await makeRig();
    const b = await r.store.addLesson(draft({ name: "Another one", outcome: null }));
    await r.runs.start(r.lesson.id);
    await r.runs.start(b.id);
    expect(r.attempts()).toEqual([expect.objectContaining({ ended: "stopped", check: "none" })]);
    expect(r.last().practice?.asking).toBeUndefined();
    expect(r.runs.active()?.lessonId).toBe(b.id);
  });

  it("still says the line and ends when the store rejects", async () => {
    const r = await makeRig();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    vi.spyOn(r.store, "recordAttempt").mockRejectedValue(new Error("locked"));
    await r.runs.start(r.lesson.id);
    await expect(r.runs.command("done")).resolves.toBe(true);
    expect(r.last().practice?.say).toBe("That worked: I can see hero.fbx in Exports.");
    expect(r.runs.active()).toBeNull();
    expect(warn).toHaveBeenCalled();
    for (const call of warn.mock.calls) expect(call.join(" ")).not.toContain("Export the hero");
    vi.restoreAllMocks();
    const res = await r.runs.start(r.lesson.id);
    expect(res).toEqual({ started: true, attemptNumber: 1 });
  });

  it("returns started false for an unknown lesson and when the coach refuses", async () => {
    const r = await makeRig();
    expect(await r.runs.start("nope")).toEqual({
      started: false,
      reason: PRACTICE_LINES.noSuchLesson,
    });
    vi.spyOn(r.coach, "start").mockRejectedValue(
      new GuidedCoachBlockedError("excluded-window", "That window is private."),
    );
    const res = await r.runs.start(r.lesson.id);
    expect(res).toEqual({ started: false, reason: "That window is private." });
    expect(r.attempts()).toHaveLength(0);
    expect(r.runs.active()).toBeNull();
  });

  it("anchors to the first whole-word app window and never her own", async () => {
    const r = await makeRig({
      lesson: { app: "blender" },
      windows: [
        WIN({ id: "own", app: "astra-navi", title: "Blender notes" }),
        WIN({ id: "bl", app: "blenderfoo", title: "x" }),
        WIN({ id: "good", app: "org.Blender.app", title: "Scene - Blender" }),
        WIN({ id: "later", app: "blender", title: "Second" }),
      ],
      ownWindow: (w) => w.app === "astra-navi",
    });
    const res = await r.runs.start(r.lesson.id);
    expect(res.started).toBe(true);
    expect(r.layoutCalls.n).toBeGreaterThan(0);
    expect(r.coach.getSession()?.currentStep?.windowTitle).toBe("Scene - Blender");
  });

  it("never looks up a window for a lesson without an app", async () => {
    const r = await makeRig({ windows: [WIN()] });
    await r.runs.start(r.lesson.id);
    expect(r.layoutCalls.n).toBe(0);
  });

  it("looks up no window at the start of a quiet run, or of a run where no step can highlight", async () => {
    const quiet = await makeRig({ lesson: { app: "blender" }, windows: [WIN()] });
    await quiet.seed(2);
    await quiet.runs.start(quiet.lesson.id);
    expect(quiet.last().practice).toBeDefined();
    expect(quiet.layoutCalls.n).toBe(0);

    const hints = await makeRig({ lesson: { app: "blender" }, windows: [WIN()] });
    await hints.seed(1);
    await hints.runs.start(hints.lesson.id);
    expect(hints.last().label).toBe("Step 1 of 4");
    expect(hints.layoutCalls.n).toBe(0);
    // A step he asks to see in full later still anchors to the lesson's app.
    expect(await hints.runs.command("again")).toBe(true);
    expect(hints.layoutCalls.n).toBeGreaterThan(0);
    expect(hints.coach.getSession()?.currentStep?.windowTitle).toBe("Blender");
  });
  it("closes the question as none on any other command, so a later yes is not recorded", async () => {
    const r = await makeRig({ lesson: { outcome: null } });
    await r.runs.start(r.lesson.id);
    await r.runs.command("done");
    expect(await r.runs.command("next")).toBe(false);
    expect(await r.runs.command("yes")).toBe(false);
    expect(r.attempts()).toEqual([expect.objectContaining({ ended: "done", check: "none" })]);
    expect(r.runs.active()).toBeNull();
  });

  it("says nothing and closes the card when stopped during the check; the verdict is kept", async () => {
    const r = await makeRig();
    let release: () => void = () => undefined;
    r.folder.gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    await r.runs.start(r.lesson.id);
    const done = r.runs.command("done");
    await Promise.resolve();
    expect(await r.runs.command("stop")).toBe(true);
    expect(r.coach.isPracticeActive()).toBe(false);
    release();
    await done;
    await r.runs.settled();
    expect(r.last().practice?.say).toBeUndefined();
    expect(r.attempts()).toEqual([expect.objectContaining({ ended: "done", check: "passed" })]);
  });

  it("stores a question as none, with no question, when stopped during the check", async () => {
    const r = await makeRig();
    await r.runs.start(r.lesson.id);
    r.folder.gone = true;
    const done = r.runs.command("done");
    r.runs.endAsStopped();
    await done;
    await r.runs.settled();
    expect(r.attempts()).toEqual([expect.objectContaining({ ended: "done", check: "none" })]);
    expect(r.last().practice?.asking).toBeUndefined();
    expect(r.coach.isPracticeActive()).toBe(false);
  });

  it("puts the quiet card back and leaves no which-part on the end card", async () => {
    const r = await makeRig();
    await r.seed(2);
    await r.runs.start(r.lesson.id);
    await r.runs.command("hint");
    expect(r.last().practice?.asking).toBe("which-part");
    await r.runs.command("done");
    expect(r.runs.active()).toBeNull();
    expect(r.last().practice?.say).toBe("That worked: I can see hero.fbx in Exports.");
    expect(r.last().practice?.asking).toBeUndefined();
    expect(r.last().label).toBe("Practising Export the hero");
  });

  it("closes the card when endAsStopped ends a run, and for a late stop", async () => {
    const r = await makeRig();
    await r.runs.start(r.lesson.id);
    r.runs.endAsStopped();
    await r.runs.settled();
    expect(r.coach.isPracticeActive()).toBe(false);

    const q = await makeRig({ lesson: { outcome: null } });
    await q.runs.start(q.lesson.id);
    await q.runs.command("done");
    q.clock.t += 60_001;
    expect(await q.runs.command("stop")).toBe(true);
    expect(q.coach.isPracticeActive()).toBe(false);
    expect(q.attempts()).toEqual([expect.objectContaining({ ended: "done", check: "none" })]);
  });

  it("leaves no practice card when the coach refuses a start after ending a run", async () => {
    const r = await makeRig();
    await r.runs.start(r.lesson.id);
    vi.spyOn(r.coach, "start").mockRejectedValue(new Error("no"));
    expect((await r.runs.start(r.lesson.id)).started).toBe(false);
    expect(r.coach.isPracticeActive()).toBe(false);
    expect(r.attempts()).toEqual([expect.objectContaining({ ended: "stopped" })]);
  });

  it("fits twenty long step titles on the which-part card, every number present", async () => {
    const steps = Array.from({ length: 20 }, (_v, i) => ({
      title: `${"word ".repeat(15)}${i}`.slice(0, 80),
      instruction: "Do it.",
    }));
    const r = await makeRig({ lesson: { steps } });
    await r.seed(2);
    await r.runs.start(r.lesson.id);
    await r.runs.command("hint");
    const text = r.last().instruction;
    expect(text.length).toBeLessThanOrEqual(280);
    for (let n = 1; n <= 20; n += 1) expect(text).toContain(`${n}. `);
    expect(text.endsWith("Say its number.")).toBe(true);
    // The voice match still uses the full title.
    expect(await r.runs.command("pick", "word word word")).toBe(true);
    expect(r.runs.active()?.asking).toBeNull();
  });

  it("stamps endedAt at done, moves it to the answer time on yes, and keeps it when unanswered", async () => {
    const a = await makeRig({ lesson: { outcome: null } });
    await a.runs.start(a.lesson.id);
    a.clock.t = 11_000;
    await a.runs.command("done");
    a.clock.t = 15_000;
    await a.runs.command("yes");
    expect(a.attempts()[0]).toEqual(
      expect.objectContaining({ startedAt: 10_000, endedAt: 15_000 }),
    );

    const b = await makeRig({ lesson: { outcome: null } });
    await b.runs.start(b.lesson.id);
    b.clock.t = 11_000;
    await b.runs.command("done");
    b.clock.t = 90_000;
    await b.runs.command("yes");
    expect(b.attempts()[0]).toEqual(expect.objectContaining({ check: "none", endedAt: 11_000 }));
  });
  it("closes a lingering end card on endAsStopped and on stop, writing nothing more", async () => {
    const r = await makeRig();
    await r.runs.start(r.lesson.id);
    await r.runs.command("done");
    expect(r.coach.isPracticeActive()).toBe(true);
    expect(r.runs.endAsStopped()).toBe(true);
    await r.runs.settled();
    expect(r.coach.isPracticeActive()).toBe(false);
    expect(r.attempts()).toHaveLength(1);
    expect(r.runs.endAsStopped()).toBe(false);

    await r.runs.start(r.lesson.id);
    await r.runs.command("done");
    expect(await r.runs.command("stop")).toBe(true);
    expect(r.coach.isPracticeActive()).toBe(false);
    expect(r.attempts()).toHaveLength(2);
    expect(await r.runs.command("stop")).toBe(false);
  });
  it("still checks and stores when putting the quiet card back throws", async () => {
    const r = await makeRig();
    await r.seed(2);
    await r.runs.start(r.lesson.id);
    await r.runs.command("hint");
    vi.spyOn(r.coach, "replaceStep").mockRejectedValue(new Error("hands-off"));
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    await expect(r.runs.command("done")).resolves.toBe(true);
    expect(r.runs.active()).toBeNull();
    expect(r.attempts()).toHaveLength(3);
    expect(r.attempts()[2]?.check).toBe("passed");
  });

  it("closes a lingering end card before a start the coach refuses", async () => {
    const r = await makeRig();
    await r.runs.start(r.lesson.id);
    await r.runs.command("done");
    expect(r.coach.isPracticeActive()).toBe(true);
    vi.spyOn(r.coach, "start").mockRejectedValue(new Error("no"));
    expect((await r.runs.start(r.lesson.id)).started).toBe(false);
    expect(r.coach.isPracticeActive()).toBe(false);
    expect(r.attempts()).toHaveLength(1);
  });

  it("does not throw when the coach's stop throws on a stop command", async () => {
    const r = await makeRig();
    await r.runs.start(r.lesson.id);
    vi.spyOn(r.coach, "stop").mockRejectedValue(new Error("boom"));
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    await expect(r.runs.command("stop")).resolves.toBe(true);
    expect(r.attempts()[0]?.ended).toBe("stopped");
  });

  it("takes the question off the card when another command or a late answer closes it", async () => {
    const r = await makeRig({ lesson: { outcome: null } });
    await r.runs.start(r.lesson.id);
    await r.runs.command("done");
    await r.runs.command("next");
    expect(r.last().practice?.asking).toBeUndefined();
    expect(r.last().practice?.say).toBeUndefined();

    await r.runs.start(r.lesson.id);
    await r.runs.command("done");
    r.clock.t += 60_001;
    await r.runs.command("yes");
    expect(r.last().practice?.asking).toBeUndefined();
  });
});

describe("PracticeRuns time limits (injected timers)", () => {
  it("asks, saying it took too long, when the check runs past its limit; a late result changes nothing", async () => {
    const r = await makeRig();
    let release: () => void = () => undefined;
    r.folder.gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    await r.runs.start(r.lesson.id);
    const done = r.runs.command("done");
    await r.timers.armed(CHECK_LIMIT_MS);
    expect(r.timers.fire(CHECK_LIMIT_MS)).toBe(1);
    expect(await done).toBe(true);
    expect(r.runs.active()?.asking).toBe("did-it-work");
    expect(r.last().practice?.say).toBe(
      "I couldn't look in Exports (it took too long). Did it work?",
    );
    expect(r.attempts()).toHaveLength(0);
    // The check finishing late (it would have passed) neither speaks nor stores.
    release();
    await r.runs.settled();
    expect(r.last().practice?.say).toBe(
      "I couldn't look in Exports (it took too long). Did it work?",
    );
    expect(await r.runs.command("yes")).toBe(true);
    await r.runs.settled();
    expect(r.attempts().map((a) => a.check)).toEqual(["said-yes"]);
  });

  it("clears the check's limit when the check finishes in time", async () => {
    const r = await makeRig();
    await r.runs.start(r.lesson.id);
    expect(await r.runs.command("done")).toBe(true);
    expect(r.attempts().map((a) => a.check)).toEqual(["passed"]);
    expect(r.timers.count(CHECK_LIMIT_MS)).toBe(0);
  });

  it("a start during a check that never finishes waits only for the limit, and stores the first as none", async () => {
    const r = await makeRig();
    r.folder.gate = new Promise<void>(() => undefined);
    await r.runs.start(r.lesson.id);
    const done = r.runs.command("done");
    await r.timers.armed(CHECK_LIMIT_MS);
    const second = r.runs.start(r.lesson.id);
    r.timers.fire(CHECK_LIMIT_MS);
    // The first, closed unanswered, is a done attempt with no check: it counts.
    expect(await second).toEqual({ started: true, attemptNumber: 2 });
    expect(await done).toBe(true);
    await r.runs.settled();
    expect(r.attempts()).toEqual([expect.objectContaining({ ended: "done", check: "none" })]);
    expect(r.runs.active()).toMatchObject({ lessonId: r.lesson.id, asking: null });
    expect(r.coach.isPracticeActive()).toBe(true);
  });

  it("closes an unanswered did-it-work question as none after 60 s: written, card closed, no practice active", async () => {
    const r = await makeRig({ lesson: { outcome: null } });
    const s = await r.runs.start(r.lesson.id);
    expect(s.started).toBe(true);
    await r.runs.command("done");
    expect(r.runs.active()?.asking).toBe("did-it-work");
    expect(r.timers.count(ANSWER_WINDOW_MS)).toBe(1);
    expect(r.timers.fire(ANSWER_WINDOW_MS)).toBe(1);
    await r.runs.settled();
    expect(r.attempts()).toEqual([expect.objectContaining({ ended: "done", check: "none" })]);
    expect(r.runs.active()).toBeNull();
    expect(r.coach.isPracticeActive()).toBe(false);
    expect(r.coach.getSession(r.last().sessionId)?.active).toBe(false);
    expect(r.shown.now).toBeNull();
    // A late yes is not recorded.
    expect(await r.runs.command("yes")).toBe(false);
    expect(r.attempts()).toHaveLength(1);
  });

  it("clears the 60 s close when he answers, so it never closes a later question", async () => {
    const r = await makeRig({ lesson: { outcome: null } });
    await r.runs.start(r.lesson.id);
    await r.runs.command("done");
    expect(await r.runs.command("yes")).toBe(true);
    expect(r.timers.count(ANSWER_WINDOW_MS)).toBe(0);
    await r.runs.start(r.lesson.id);
    await r.runs.command("done");
    expect(r.timers.count(ANSWER_WINDOW_MS)).toBe(1);
    await r.runs.command("next");
    expect(r.timers.count(ANSWER_WINDOW_MS)).toBe(0);
    await r.runs.settled();
    expect(r.attempts().map((a) => a.check)).toEqual(["said-yes", "none"]);
  });
});

describe("PracticeRuns overlapping starts", () => {
  it("two overlapping starts leave the second run live and its card shown", async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let reachedSecond: () => void = () => undefined;
    const second = new Promise<void>((resolve) => {
      reachedSecond = resolve;
    });
    // The first start's step lookup (its second window lookup) holds until released.
    const r = await makeRig({
      lesson: { app: "blender" },
      windows: [WIN()],
      onLayout: async (n) => {
        if (n !== 2) return;
        reachedSecond();
        await gate;
      },
    });
    const other = await r.store.addLesson(draft({ name: "Rename the hero" }));
    const first = r.runs.start(r.lesson.id);
    await second;
    const next = r.runs.start(other.id);
    release();
    expect(await first).toMatchObject({ started: true });
    expect(await next).toMatchObject({ started: true });
    await r.runs.settled();
    expect(r.runs.active()?.lessonId).toBe(other.id);
    expect(r.coach.isPracticeActive()).toBe(true);
    expect(r.shown.now?.practice?.lessonId).toBe(other.id);
    expect(r.shown.now?.active).toBe(true);
    expect(r.attempts()).toEqual([expect.objectContaining({ ended: "stopped" })]);
  });

  /** Holds the window lookup numbered `n` (1: before the session exists, 2: its first step). */
  async function heldStart(n: number) {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let arrived: () => void = () => undefined;
    const reached = new Promise<void>((resolve) => {
      arrived = resolve;
    });
    const r = await makeRig({
      lesson: { app: "blender" },
      windows: [WIN()],
      onLayout: async (call) => {
        if (call !== n) return;
        arrived();
        await gate;
      },
    });
    return { r, reached, release };
  }

  it("does not start when other coaching takes the card while the practice is starting", async () => {
    const { r, reached, release } = await heldStart(2);
    const starting = r.runs.start(r.lesson.id);
    await reached;
    const other = await r.coach.start("Bake a cake", {
      steps: [{ label: "Mix", instruction: "Mix the eggs.", highlight: false }],
    });
    release();
    expect(await starting).toEqual({ started: false, reason: PRACTICE_LINES.couldNotStart });
    // No run is left on the closed card: his words go elsewhere, and "done" stores nothing.
    expect(r.runs.active()).toBeNull();
    expect(await r.runs.command("done")).toBe(false);
    await r.runs.settled();
    expect(r.attempts()).toHaveLength(0);
    // The other coaching is untouched.
    expect(r.coach.getSession()?.sessionId).toBe(other.sessionId);
    expect(r.shown.now?.sessionId).toBe(other.sessionId);
  });

  it("does not start when the coach is stopped while the practice is starting", async () => {
    const { r, reached, release } = await heldStart(2);
    const starting = r.runs.start(r.lesson.id);
    await reached;
    await r.coach.stop();
    release();
    expect(await starting).toEqual({ started: false, reason: PRACTICE_LINES.couldNotStart });
    expect(r.runs.active()).toBeNull();
    expect(r.shown.now).toBeNull();
    expect(r.attempts()).toHaveLength(0);
  });

  it.each([
    ["before its card is up", 1],
    ["on its first step", 2],
  ])("gives up on a start that hangs %s, so the next one works", async (_where, n) => {
    const { r, reached, release } = await heldStart(n);
    const other = await r.store.addLesson(draft({ name: "Rename the hero" }));
    const hung = r.runs.start(r.lesson.id);
    await reached;
    const next = r.runs.start(other.id);
    await r.timers.armed(START_LIMIT_MS);
    expect(r.timers.fire(START_LIMIT_MS)).toBe(1);
    expect(await hung).toEqual({ started: false, reason: PRACTICE_LINES.startTooSlow });
    expect(await next).toMatchObject({ started: true });
    expect(r.runs.active()?.lessonId).toBe(other.id);
    // The hung lookup answering late neither takes the live card nor stores anything.
    release();
    await new Promise((resolve) => setImmediate(resolve));
    expect(r.runs.active()?.lessonId).toBe(other.id);
    expect(r.coach.isPracticeActive()).toBe(true);
    expect(r.shown.now?.practice?.lessonId).toBe(other.id);
    await r.runs.settled();
    expect(r.attempts()).toHaveLength(0);
  });

  it("clears the start's limit once the card is up", async () => {
    const r = await makeRig();
    expect(await r.runs.start(r.lesson.id)).toMatchObject({ started: true });
    expect(r.timers.count(START_LIMIT_MS)).toBe(0);
  });
});

describe("PracticeRuns under a Forget (forgetOpenRunSince)", () => {
  it("marks a run started after the cut without touching the card, and its end stores nothing", async () => {
    const r = await makeRig();
    await r.runs.start(r.lesson.id); // started at 10_000
    const shown = r.payloads.length;
    expect(r.runs.forgetOpenRunSince(9_000)).toBe(true);
    expect(r.payloads.length).toBe(shown);
    expect(r.runs.active()?.lessonId).toBe(r.lesson.id);
    expect(await r.runs.command("done")).toBe(true);
    await r.runs.settled();
    // The practice ends as it would have, with its line, but nothing of it is kept.
    expect(r.last().practice?.say).toBe("That worked: I can see hero.fbx in Exports.");
    expect(r.attempts()).toEqual([]);
  });

  it("marks a run started before the cut when he asked for help after it", async () => {
    const r = await makeRig();
    await r.seed(1);
    await r.runs.start(r.lesson.id); // started at 10_000, hint copy
    r.clock.t = 13_000;
    expect(await r.runs.command("hint")).toBe(true);
    expect(r.runs.forgetOpenRunSince(12_000)).toBe(true);
    await r.runs.command("done");
    await r.runs.settled();
    expect(r.attempts()).toHaveLength(1); // only the seeded one
  });

  it("leaves a run whose last activity is before the cut, and its end stores normally", async () => {
    const r = await makeRig();
    await r.runs.start(r.lesson.id); // started at 10_000
    r.clock.t = 13_000;
    expect(r.runs.forgetOpenRunSince(12_000)).toBe(false);
    await r.runs.command("done");
    await r.runs.settled();
    expect(r.attempts()).toEqual([
      expect.objectContaining({ startedAt: 10_000, endedAt: 13_000, check: "passed" }),
    ]);
  });

  it("measures a held question by its done time, and its answer then stores nothing", async () => {
    const r = await makeRig({ lesson: { outcome: null } });
    await r.runs.start(r.lesson.id);
    r.clock.t = 11_000;
    await r.runs.command("done");
    expect(r.runs.active()?.asking).toBe("did-it-work");
    r.clock.t = 20_000;
    expect(r.runs.forgetOpenRunSince(11_001)).toBe(false);
    expect(r.runs.forgetOpenRunSince(11_000)).toBe(true);
    expect(await r.runs.command("yes")).toBe(true);
    await r.runs.settled();
    expect(r.attempts()).toEqual([]);
    // Nothing is open any more, so a later Forget has nothing to mark.
    expect(r.runs.forgetOpenRunSince(0)).toBe(false);
  });
});

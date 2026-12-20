import { randomBytes } from "node:crypto";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createDaemonCommandHandlers,
  type CrossDeviceCommandContext,
} from "../src/core/crossDevice.ts";
import { EncryptedStore } from "../src/core/encryptedStore.ts";
import { GuidedCoach, type GuidedCoachOptions } from "../src/core/guidedCoachCore.ts";
import type { OutcomeDeps } from "../src/core/lessonOutcome.ts";
import type { Lesson } from "../src/core/lessonTypes.ts";
import { LessonsStore } from "../src/core/lessons.ts";
import { PracticeRuns } from "../src/core/practiceRun.ts";
import type { SpatialContextBinder } from "../src/core/spatialBinding.ts";
import { COMMAND_REPLY_MS, createLessonsHandlers } from "../src/daemon/handlers/lessonsHandlers.ts";
import type { DaemonRpcHandler } from "../src/daemon/ipcServer.ts";
import { AstraDaemon } from "../src/daemon/runtime.ts";
import { manualTimers } from "./helpers/manualTimers.ts";

const ROOT = resolve(import.meta.dirname, "..");
const PRACTICE_RUNNING = "A practice is running on the PC.";
const LESSON_METHODS = [
  "lessons.list",
  "lessons.review",
  "lessons.add",
  "lessons.edit",
  "lessons.delete",
  "lessons.resetProgress",
  "lessons.deleteAll",
  "lessons.practise",
  "lessons.command",
];
const STORE_WRITERS = [
  "addLesson",
  "editLesson",
  "deleteLesson",
  "resetLessonProgress",
  "deleteAllLessons",
  "recordAttempt",
  "forgetLessonAttemptsSince",
] as const;
type StoreWriter = (typeof STORE_WRITERS)[number];

const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await fn();
  }
});

async function tempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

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

const STEPS = [
  { title: "Open File", instruction: "Click the File menu." },
  { title: "Save", instruction: "Press Save." },
];

function newCoach(): GuidedCoach {
  return new GuidedCoach({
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
  });
}

async function makeRig(opts: { locked?: boolean; practice?: boolean } = {}) {
  const dir = await tempDir("astra-lessons-rpc-");
  const enc = new EncryptedStore({ dataDir: dir, key: randomBytes(32) });
  const store = new LessonsStore(join(dir, "lessons.json"), {
    encryptedStore: enc,
    outcomeDeps: SAVE_DEPS,
  });
  await store.load();
  const coach = newCoach();
  const runs = new PracticeRuns({
    store,
    coach,
    outcomeDeps: SAVE_DEPS,
    layout: async () => [],
    isOwnWindow: () => false,
    now: () => Date.now(),
  });
  const state = { locked: opts.locked === true };
  const handlers = createLessonsHandlers({
    lessons: () => store,
    practice: () => (opts.practice === false ? null : runs),
    isDataLocked: () => state.locked,
  });
  const call = async (method: string, params: Record<string, unknown> = {}): Promise<unknown> => {
    const fn: DaemonRpcHandler | undefined = handlers[method];
    if (!fn) throw new Error(`no handler ${method}`);
    return fn(params, { emitEvent: () => undefined });
  };
  return { dir, store, coach, runs, state, handlers, call };
}

async function addOne(call: (m: string, p?: Record<string, unknown>) => Promise<unknown>) {
  const res = (await call("lessons.add", {
    name: "Export the hero",
    steps: STEPS,
    outcome: null,
  })) as {
    lesson: Lesson;
  };
  return res.lesson;
}

describe("lessons.* daemon calls", () => {
  it("has exactly the nine calls", async () => {
    const { handlers } = await makeRig();
    expect(Object.keys(handlers).sort()).toEqual([...LESSON_METHODS].sort());
  });

  it("adds, lists, edits, resets, deletes and deletes all", async () => {
    const { call, store } = await makeRig();
    const added = await addOne(call);
    expect(added.name).toBe("Export the hero");
    expect(added.steps.map((s) => s.title)).toEqual(["Open File", "Save"]);

    const listed = (await call("lessons.list")) as { lessons: Lesson[] };
    expect(listed.lessons.map((l) => l.id)).toEqual([added.id]);

    const edited = (await call("lessons.edit", {
      id: added.id,
      name: "Export the hero to FBX",
      app: "Blender",
      steps: [
        { id: added.steps[0]?.id, title: "Open File", instruction: "Click File.", control: "File" },
      ],
      outcome: { folder: "/home/alice/Exports", pattern: "*.fbx" },
    })) as { lesson: Lesson };
    expect(edited.lesson.name).toBe("Export the hero to FBX");
    expect(edited.lesson.app).toBe("Blender");
    expect(edited.lesson.steps[0]?.id).toBe(added.steps[0]?.id);
    expect(edited.lesson.steps[0]?.control).toBe("File");
    expect(edited.lesson.outcome).toEqual({
      kind: "file",
      folder: "/home/alice/Exports",
      pattern: "*.fbx",
    });

    await store.recordAttempt(added.id, {
      startedAt: 1,
      endedAt: 2,
      ended: "done",
      check: "none",
      helpAsked: [],
      shownAgain: [],
    });
    const reset = (await call("lessons.resetProgress", { id: added.id })) as { lesson: Lesson };
    expect(reset.lesson.attempts).toEqual([]);
    expect(store.get(added.id)?.attempts).toEqual([]);

    expect(await call("lessons.delete", { id: added.id })).toEqual({ deleted: true });
    expect(await call("lessons.delete", { id: added.id })).toEqual({ deleted: false });

    await addOne(call);
    expect(await call("lessons.deleteAll")).toEqual({ ok: true });
    expect(store.list()).toEqual([]);
  });

  it("stores only the known fields, so a lesson is always stamped from settings", async () => {
    const { call, store } = await makeRig();
    const res = (await call("lessons.add", {
      name: "Export the hero",
      steps: STEPS,
      outcome: null,
      addedBy: "agent",
      id: "chosen-by-caller",
      attempts: [{ startedAt: 1, endedAt: 2, ended: "done", check: "passed" }],
    })) as { lesson: Lesson };
    const stored = store.get(res.lesson.id);
    expect(stored?.addedBy).toBe("settings");
    expect(stored?.id).not.toBe("chosen-by-caller");
    expect(stored?.attempts).toEqual([]);
  });

  it("reviews a lesson as a save would store it, writing nothing, and refuses as a save does", async () => {
    const { call, store } = await makeRig();
    const reviewed = (await call("lessons.review", {
      name: "  Export   the <b>hero</b> ",
      steps: [{ id: "s1", title: " Open ", instruction: "Click  File.", control: null }],
      outcome: { folder: "/home/alice/Exports", pattern: " *.fbx " },
      addedBy: "brain",
    })) as { draft: unknown };
    expect(reviewed).toEqual({
      draft: {
        name: "Export the hero",
        steps: [{ id: "s1", title: "Open", instruction: "Click File." }],
        outcome: { folder: "/home/alice/Exports", pattern: "*.fbx" },
      },
    });
    expect(store.list()).toEqual([]);
    const lesson = await addOne(call);
    await expect(
      call("lessons.review", { name: "export the HERO", steps: STEPS, outcome: null }),
    ).rejects.toThrow(/^A lesson with that name already exists\.$/);
    // An edit (its id given) may keep its own name; an id that names none is refused.
    await expect(
      call("lessons.review", {
        id: lesson.id,
        name: "Export the hero",
        steps: STEPS,
        outcome: null,
      }),
    ).resolves.toMatchObject({ draft: { name: "Export the hero" } });
    await expect(
      call("lessons.review", { id: "gone", name: "B", steps: STEPS, outcome: null }),
    ).rejects.toThrow(/not there any more/);
    await expect(call("lessons.review", { id: "", name: "B", steps: STEPS })).rejects.toThrow(
      /"id"/,
    );
    expect(store.list()).toHaveLength(1);
  });

  it("passes a store refusal on with its message unchanged", async () => {
    const { call } = await makeRig();
    await expect(
      call("lessons.add", { name: "Two\nlines", steps: STEPS, outcome: null }),
    ).rejects.toThrow(/^The name must be on one line\.$/);
    await addOne(call);
    await expect(
      call("lessons.add", { name: "export the HERO", steps: STEPS, outcome: null }),
    ).rejects.toThrow(/^A lesson with that name already exists\.$/);
  });

  it("refuses params of the wrong kind", async () => {
    const { call } = await makeRig();
    await expect(call("lessons.add", { steps: STEPS, outcome: null })).rejects.toThrow(/"name"/);
    await expect(call("lessons.add", { name: "A", steps: "one", outcome: null })).rejects.toThrow(
      /"steps"/,
    );
    await expect(
      call("lessons.add", { name: "A", steps: [{ title: 1, instruction: "x" }], outcome: null }),
    ).rejects.toThrow(/step/);
    await expect(
      call("lessons.add", { name: "A", steps: STEPS, outcome: "/home/alice" }),
    ).rejects.toThrow(/"outcome"/);
    await expect(
      call("lessons.add", { name: "A", app: 7, steps: STEPS, outcome: null }),
    ).rejects.toThrow(/"app"/);
    await expect(call("lessons.edit", { name: "A", steps: STEPS })).rejects.toThrow(/"id"/);
    await expect(call("lessons.practise", {})).rejects.toThrow(/"id"/);
    // An optional field sent as null counts as not given.
    const added = (await call("lessons.add", {
      name: "A",
      app: null,
      steps: [{ id: null, title: "T", instruction: "I", control: null }],
      outcome: null,
    })) as { lesson: Lesson };
    expect(added.lesson.app).toBeUndefined();
    expect(added.lesson.steps[0]?.control).toBeUndefined();
  });

  it("refuses every call while her data is locked, and writes nothing", async () => {
    const { call, store, state } = await makeRig();
    const lesson = await addOne(call);
    state.locked = true;
    const write = vi.spyOn(store, "addLesson");
    for (const method of LESSON_METHODS) {
      await expect(
        call(method, { id: lesson.id, name: "B", steps: STEPS, outcome: null, action: "stop" }),
        method,
      ).rejects.toThrow(/locked/);
    }
    expect(write).not.toHaveBeenCalled();
    expect(store.list().map((l) => l.id)).toEqual([lesson.id]);
  });

  it("practises a lesson and drives it with the practice words", async () => {
    const { call, coach, runs, store } = await makeRig();
    const lesson = await addOne(call);
    expect(await call("lessons.practise", { id: lesson.id })).toEqual({
      started: true,
      attemptNumber: 1,
    });
    expect(coach.isPracticeActive()).toBe(true);
    expect(await call("lessons.command", { action: "next" })).toEqual({
      acted: true,
      running: true,
    });
    expect(coach.getSession()?.currentStep?.stepIndex).toBe(1);
    expect(await call("lessons.command", { action: "stop" })).toEqual({
      acted: true,
      running: false,
    });
    await runs.settled();
    expect(store.get(lesson.id)?.attempts.map((a) => a.ended)).toEqual(["stopped"]);
    // Nothing is running any more, so a word does nothing.
    expect(await call("lessons.command", { action: "next" })).toEqual({
      acted: false,
      running: false,
    });
    expect(await call("lessons.practise", { id: "missing" })).toEqual({
      started: false,
      reason: "I can't find that lesson.",
    });
  });

  it("refuses an unknown practice word and an over-long pick", async () => {
    const { call } = await makeRig();
    await expect(call("lessons.command", { action: "jump" })).rejects.toThrow(/action/);
    await expect(call("lessons.command", {})).rejects.toThrow(/action/);
    await expect(call("lessons.command", { action: "pick" })).rejects.toThrow(/pick/);
    await expect(
      call("lessons.command", { action: "pick", pick: "x".repeat(201) }),
    ).rejects.toThrow(/pick/);
    expect(await call("lessons.command", { action: "pick", pick: "2" })).toEqual({
      acted: false,
      running: false,
    });
  });

  it("says whether a practice still runs after each word, through the check and the question", async () => {
    const { call, runs } = await makeRig();
    const checked = (
      (await call("lessons.add", {
        name: "Export the hero with a check",
        steps: STEPS,
        outcome: { folder: "/home/alice/Exports", pattern: "*.fbx" },
      })) as { lesson: Lesson }
    ).lesson;
    await call("lessons.practise", { id: checked.id });
    // A first attempt shows each step in full: a hint adds nothing, and the practice runs on.
    expect(await call("lessons.command", { action: "hint" })).toEqual({
      acted: false,
      running: true,
    });
    // While the outcome check runs, a second "done" does nothing, and the practice still runs.
    const first = call("lessons.command", { action: "done" });
    expect(await call("lessons.command", { action: "done" })).toEqual({
      acted: false,
      running: true,
    });
    expect(await first).toMatchObject({ acted: true });
    await runs.settled();
    expect(runs.active()).toBeNull();
    expect(await call("lessons.command", { action: "done" })).toEqual({
      acted: false,
      running: false,
    });

    // With no check, "Did it work?" is asked and stays open; his yes ends it.
    const asked = await addOne(call);
    await call("lessons.practise", { id: asked.id });
    expect(await call("lessons.command", { action: "done" })).toEqual({
      acted: true,
      running: true,
    });
    expect(runs.active()?.asking).toBe("did-it-work");
    expect(await call("lessons.command", { action: "yes" })).toEqual({
      acted: true,
      running: false,
    });
  });

  it("replies acted and running when a word has not settled in 1.5 s, and logs a late failure", async () => {
    const { store } = await makeRig();
    const timers = manualTimers();
    let fail: (error: Error) => void = () => undefined;
    const runs = {
      command: vi.fn(
        () =>
          new Promise<boolean>((_resolve, reject) => {
            fail = reject;
          }),
      ),
      active: () => null,
    } as unknown as PracticeRuns;
    const handlers = createLessonsHandlers({
      lessons: () => store,
      practice: () => runs,
      isDataLocked: () => false,
      setTimer: timers.set,
    });
    const reply = handlers["lessons.command"]?.({ action: "done" }, { emitEvent: () => undefined });
    await timers.armed(COMMAND_REPLY_MS);
    expect(timers.fire(COMMAND_REPLY_MS)).toBe(1);
    expect(await reply).toEqual({ acted: true, running: true });
    const warned = new Promise<unknown[]>((resolve) => {
      vi.spyOn(console, "warn").mockImplementation((...args: unknown[]) => resolve(args));
    });
    fail(new Error("the check broke"));
    expect((await warned).join(" ")).toContain("the check broke");
  });

  it("replies at once with what a word did when it settles in time, and clears its limit", async () => {
    const { store } = await makeRig();
    const timers = manualTimers();
    const runs = {
      command: vi.fn(async () => true),
      active: () => ({ lessonId: "l", name: "n", asking: null }),
    } as unknown as PracticeRuns;
    const handlers = createLessonsHandlers({
      lessons: () => store,
      practice: () => runs,
      isDataLocked: () => false,
      setTimer: timers.set,
    });
    const ctx = { emitEvent: () => undefined };
    expect(await handlers["lessons.command"]?.({ action: "hint" }, ctx)).toEqual({
      acted: true,
      running: true,
    });
    expect(timers.count(COMMAND_REPLY_MS)).toBe(0);
    // A word that fails before its reply still fails the call.
    (runs.command as ReturnType<typeof vi.fn>).mockImplementationOnce(async () => {
      throw new Error("refused");
    });
    await expect(
      Promise.resolve(handlers["lessons.command"]?.({ action: "next" }, ctx)),
    ).rejects.toThrow("refused");
    expect(timers.count(COMMAND_REPLY_MS)).toBe(0);
  });

  it("says plainly when there is no store or no coach", async () => {
    const bare = createLessonsHandlers({
      lessons: () => null,
      practice: () => null,
      isDataLocked: () => false,
    });
    const ctx = { emitEvent: () => undefined };
    await expect(Promise.resolve().then(() => bare["lessons.list"]?.({}, ctx))).rejects.toThrow(
      /still starting/,
    );
    const { call } = await makeRig({ practice: false });
    const lesson = await addOne(call);
    await expect(call("lessons.practise", { id: lesson.id })).rejects.toThrow(/guided coach/);
    await expect(call("lessons.command", { action: "next" })).rejects.toThrow(/guided coach/);
  });
});

describe("only the editor writes a lesson; only a practice writes an attempt", () => {
  it("lists every daemon method, and the lessons calls are exactly the nine", async () => {
    const dir = await tempDir("astra-lessons-inventory-");
    const daemon = new AstraDaemon({
      dataDirOverride: join(dir, "data"),
      workspaceDirOverride: join(dir, "workspace"),
      cacheDirOverride: join(dir, "cache"),
      startIpcServer: false,
      skipBackgroundTimers: true,
    });
    // Not started: the full method table of every handler module, built in the constructor.
    const all = Object.keys(
      (
        daemon as unknown as { buildCoreRpcHandlers(): Record<string, unknown> }
      ).buildCoreRpcHandlers(),
    );
    expect(all.length).toBeGreaterThan(100);
    expect(all.filter((m) => m.startsWith("lessons.")).sort()).toEqual([...LESSON_METHODS].sort());
    for (const method of LESSON_METHODS)
      expect(daemon.getRegisteredRpcHandler(method)).toBeDefined();
  });

  it("each lessons call reaches only its own writer, and an attempt is written only by the practice run", async () => {
    const { call, store, runs } = await makeRig();
    const reached: { method: string; writer: StoreWriter; fromPractice: boolean }[] = [];
    let current = "";
    for (const writer of STORE_WRITERS) {
      const original = store[writer].bind(store) as (...args: unknown[]) => Promise<unknown>;
      vi.spyOn(store, writer).mockImplementation(((...args: unknown[]) => {
        const stack = new Error().stack ?? "";
        reached.push({ method: current, writer, fromPractice: stack.includes("practiceRun.ts") });
        return original(...args);
      }) as never);
    }
    const lesson = await addOne(call);
    reached.length = 0;
    const minimal: Record<string, Record<string, unknown>> = {
      "lessons.list": {},
      "lessons.review": { name: "Another", steps: STEPS, outcome: null },
      "lessons.add": { name: "Another", steps: STEPS, outcome: null },
      "lessons.edit": { id: lesson.id, name: "Export the hero", steps: STEPS, outcome: null },
      "lessons.resetProgress": { id: lesson.id },
      "lessons.practise": { id: lesson.id },
      "lessons.command": { action: "stop" },
      "lessons.delete": { id: lesson.id },
      "lessons.deleteAll": {},
    };
    for (const method of Object.keys(minimal)) {
      current = method;
      await call(method, minimal[method]).catch(() => undefined);
      await runs.settled();
    }
    expect(Object.keys(minimal).sort()).toEqual([...LESSON_METHODS].sort());
    expect(reached.map(({ method, writer }) => `${method} -> ${writer}`)).toEqual([
      "lessons.add -> addLesson",
      "lessons.edit -> editLesson",
      "lessons.resetProgress -> resetLessonProgress",
      "lessons.command -> recordAttempt",
      "lessons.delete -> deleteLesson",
      "lessons.deleteAll -> deleteAllLessons",
    ]);
    const attempts = reached.filter((r) => r.writer === "recordAttempt");
    expect(attempts.every((r) => r.fromPractice)).toBe(true);
  });

  it("no other source file names a writer of the store", async () => {
    // Each writer and the only files that may call it: the editor's calls (and, in a later
    // task, the settings window's own module), the practice run, and the two forgets.
    // `deleteLesson` and `deleteAllLessons` are also the names of the settings bridge's
    // methods (preload, its type, the page's panel); those ask main and never reach the store.
    const SETTINGS_BRIDGE_FILES = [
      "src/preload/settings.ts",
      "src/renderer/src/settings/lessonsPanel.ts",
      "src/shared/settings.ts",
    ];
    const allowed: Record<StoreWriter, string[]> = {
      addLesson: [
        "src/daemon/handlers/lessonsHandlers.ts",
        "src/main/settingsHandlers/lessonsIpc.ts",
      ],
      editLesson: [
        "src/daemon/handlers/lessonsHandlers.ts",
        "src/main/settingsHandlers/lessonsIpc.ts",
      ],
      deleteLesson: [
        "src/daemon/handlers/lessonsHandlers.ts",
        "src/main/settingsHandlers/lessonsIpc.ts",
        ...SETTINGS_BRIDGE_FILES,
      ],
      resetLessonProgress: [
        "src/daemon/handlers/lessonsHandlers.ts",
        "src/main/settingsHandlers/lessonsIpc.ts",
      ],
      deleteAllLessons: [
        "src/daemon/handlers/lessonsHandlers.ts",
        "src/main/settingsHandlers/lessonsIpc.ts",
        ...SETTINGS_BRIDGE_FILES,
      ],
      recordAttempt: ["src/core/practiceRun.ts"],
      forgetLessonAttemptsSince: [
        "src/daemon/handlers/companionHandlers.ts",
        "src/main/settingsHandlers/companionSoulIpc.ts",
      ],
    };
    const files = await sourceFiles(join(ROOT, "src"));
    const found: Record<string, string[]> = {};
    for (const file of files) {
      const rel = relative(ROOT, file).split("\\").join("/");
      if (rel === "src/core/lessons.ts") continue;
      const text = await readFile(file, "utf8");
      for (const writer of STORE_WRITERS) {
        if (new RegExp(`\\b${writer}\\b`).test(text)) (found[writer] ??= []).push(rel);
      }
    }
    for (const writer of STORE_WRITERS) {
      expect((found[writer] ?? []).sort(), writer).toEqual([...allowed[writer]].sort());
    }
  });
});

async function sourceFiles(dir: string): Promise<string[]> {
  const out: string[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...(await sourceFiles(full)));
    else if (/\.(ts|mts|js|mjs|html)$/.test(entry.name)) out.push(full);
  }
  return out;
}

describe("the coach while a practice runs (daemon)", () => {
  it("refuses the station's and the daemon's coach calls, and still takes the overlay's buttons", async () => {
    const dir = await tempDir("astra-lessons-daemon-");
    const daemon = new AstraDaemon({
      dataDirOverride: join(dir, "data"),
      workspaceDirOverride: join(dir, "workspace"),
      cacheDirOverride: join(dir, "cache"),
      startIpcServer: false,
      skipBackgroundTimers: true,
      encryptionPassphrase: "lessons-daemon-pass",
    });
    await daemon.start();
    let stopped = false;
    cleanups.push(async () => {
      if (!stopped) await daemon.stop();
    });

    expect(daemon.getLessons()).not.toBeNull();
    const runs = daemon.getPracticeRuns();
    expect(runs).not.toBeNull();
    expect(daemon.getPracticeRuns()).toBe(runs);

    const added = (await daemon.invokeRpc("lessons.add", {
      name: "Export the hero",
      steps: STEPS,
      outcome: null,
      addedBy: "agent",
    })) as { lesson: Lesson };
    expect(added.lesson.addedBy).toBe("settings");
    expect(await daemon.invokeRpc("lessons.practise", { id: added.lesson.id })).toEqual({
      started: true,
      attemptNumber: 1,
    });
    const coach = daemon.getGuidedCoach();
    expect(coach?.isPracticeActive()).toBe(true);

    for (const method of ["coach.start", "coach.nextStep", "coach.prevStep", "coach.stop"]) {
      await expect(daemon.invokeRpc(method, {}), method).rejects.toThrow(PRACTICE_RUNNING);
    }
    const station = createDaemonCommandHandlers(daemon);
    for (const command of ["coach_start", "coach_next", "coach_stop"]) {
      const ctx: CrossDeviceCommandContext = {
        commandId: `command-${command}`,
        command,
        deviceId: "phone-1",
        policyContext: { workspace: join(dir, "workspace") },
      };
      await expect(
        Promise.resolve().then(() => station[command]?.({}, ctx)),
        command,
      ).rejects.toThrow(PRACTICE_RUNNING);
    }
    expect(coach?.getSession()?.currentStep?.stepIndex).toBe(0);

    // Read-only status still answers, and the overlay's own Next still drives the practice.
    expect(
      ((await daemon.invokeRpc("coach.status", {})) as { session: { active: boolean } }).session
        .active,
    ).toBe(true);
    expect(await daemon.invokeRpc("coach.action", { action: "next" })).toEqual({ ok: true });
    expect(coach?.getSession()?.currentStep?.stepIndex).toBe(1);

    expect(await daemon.invokeRpc("lessons.command", { action: "stop" })).toEqual({
      acted: true,
      running: false,
    });
    await runs?.settled();
    expect(coach?.isPracticeActive()).toBe(false);
    const listed = (await daemon.invokeRpc("lessons.list", {})) as { lessons: Lesson[] };
    expect(listed.lessons[0]?.attempts.map((a) => a.ended)).toEqual(["stopped"]);

    // With no practice running the coach calls act again.
    await expect(daemon.invokeRpc("coach.stop", {})).resolves.toMatchObject({ ok: true });

    await daemon.stop();
    stopped = true;
    expect(daemon.getLessons()).toBeNull();
    expect(daemon.getPracticeRuns()).toBeNull();
  }, 60_000);
});

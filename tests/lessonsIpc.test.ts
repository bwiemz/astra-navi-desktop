import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

type IpcHandler = (event: { sender: unknown }, ...args: unknown[]) => unknown;

const { invokeHandlers, mockWebContents } = vi.hoisted(() => {
  const invokeHandlers = new Map<string, IpcHandler>();
  const mockWebContents = { id: 42, send: vi.fn(), setWindowOpenHandler: vi.fn(), on: vi.fn() };
  return { invokeHandlers, mockWebContents };
});

vi.mock("electron", () => {
  class MockBrowserWindow {
    webContents = mockWebContents;
    isDestroyed(): boolean {
      return false;
    }
    removeMenu(): void {}
    once(): void {}
    on(): void {}
    show(): void {}
    focus(): void {}
    loadURL(): Promise<void> {
      return Promise.resolve();
    }
  }
  return {
    app: {
      isPackaged: false,
      getVersion: () => "1.0.0-test",
      getAppPath: () => process.cwd(),
      getPath: () => tmpdir(),
    },
    BrowserWindow: MockBrowserWindow,
    dialog: { showOpenDialog: vi.fn(), showSaveDialog: vi.fn(), showMessageBox: vi.fn() },
    ipcMain: {
      handle: (channel: string, handler: IpcHandler) => {
        invokeHandlers.set(channel, handler);
      },
      on: vi.fn(),
    },
    shell: { showItemInFolder: vi.fn() },
  };
});

import { dialog } from "electron";
import { ConfigStore } from "../src/core/config.ts";
import type { OutcomeDeps } from "../src/core/lessonOutcome.ts";
import type { Lesson } from "../src/core/lessonTypes.ts";
import { LessonsStore, type LessonDraft } from "../src/core/lessons.ts";
import type { PracticeRuns } from "../src/core/practiceRun.ts";
import { TraceKeeper } from "../src/core/trace.ts";
import { createSettingsController } from "../src/main/settingsIpc.ts";

const tempDirs: string[] = [];
const prevDataDir = process.env["ASTRA_NAVI_DATA_DIR"];

beforeEach(() => {
  invokeHandlers.clear();
  vi.mocked(dialog.showMessageBox).mockReset();
  vi.mocked(dialog.showOpenDialog).mockReset();
});

afterEach(async () => {
  if (prevDataDir === undefined) delete process.env["ASTRA_NAVI_DATA_DIR"];
  else process.env["ASTRA_NAVI_DATA_DIR"] = prevDataDir;
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

const validEvent = { sender: mockWebContents };
const attackerEvent = { sender: { id: 999 } };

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

const DRAFT: LessonDraft = {
  name: "Export the hero",
  steps: [
    { title: "Open File", instruction: "Click the File menu." },
    { title: "Export", instruction: "Choose FBX." },
  ],
  outcome: { folder: "/home/owner/Exports", pattern: "*.fbx" },
};

type Remote = {
  call: <T = unknown>(method: string, params?: Record<string, unknown>) => Promise<T>;
};

interface RigOptions {
  locked?: boolean;
  attached?: Remote;
  practice?: PracticeRuns | null;
  noStore?: boolean;
}

async function rig(options: RigOptions = {}) {
  const dir = await mkdtemp(join(tmpdir(), "astra-lessons-ipc-"));
  tempDirs.push(dir);
  process.env["ASTRA_NAVI_DATA_DIR"] = dir;
  const config = new ConfigStore(join(dir, "config.json"));
  await config.load();
  const store = new LessonsStore(join(dir, "lessons.json"), { outcomeDeps: SAVE_DEPS });
  await store.load();
  const controller = createSettingsController({
    appOrigin: "app://astra-navi",
    config,
    engine: () => null,
    memoryStore: () => null,
    archive: () => null,
    traces: new TraceKeeper(10),
    noticeWatch: () => null,
    initiative: () => null,
    reach: () => null,
    searchBudget: () => null,
    designedVoices: () => [],
    sayWord: async () => null,
    fullVoiceReady: () => false,
    createVoice: async () => undefined,
    chooseBrain: () => undefined,
    chooseLean: () => undefined,
    chooseLanguage: () => undefined,
    chooseVoice: () => undefined,
    setHandsOff: async () => undefined,
    forgetConversations: async () => undefined,
    showLearned: async () => undefined,
    showActions: async () => undefined,
    showSelfCheck: async () => undefined,
    onMemoryChanged: () => undefined,
    onCharacterChanged: () => undefined,
    sendToWindow: () => undefined,
    rebuildTrayMenu: () => undefined,
    lessons: () => (options.noStore ? null : store),
    practice: () => options.practice ?? null,
    ...(options.locked === true
      ? {
          encryptionLockState: () => ({
            locked: true,
            reason: "locked",
            message: "locked",
            existingCiphertextFiles: [],
            dataDir: dir,
          }),
        }
      : {}),
    ...(options.attached ? { attachedClient: () => options.attached ?? null } : {}),
  });
  controller.openSettings();
  controller.registerSettingsIpc();
  const call = <T>(channel: string, ...args: unknown[]): Promise<T> => {
    const handler = invokeHandlers.get(channel);
    if (!handler) throw new Error(`No handler for ${channel}`);
    return Promise.resolve().then(() => handler(validEvent, ...args) as T);
  };
  const callFrom = (event: { sender: unknown }, channel: string, ...args: unknown[]) => {
    const handler = invokeHandlers.get(channel);
    if (!handler) throw new Error(`No handler for ${channel}`);
    return Promise.resolve().then(() => handler(event, ...args));
  };
  return { store, call, callFrom };
}

function recordingRemote(replies: Record<string, unknown> = {}) {
  const seen: { method: string; params: Record<string, unknown> | undefined }[] = [];
  const remote: Remote = {
    call: async <T>(method: string, params?: Record<string, unknown>): Promise<T> => {
      seen.push({ method, params });
      return (replies[method] ?? {}) as T;
    },
  };
  return { remote, seen };
}

const asked = (response: number) =>
  vi.mocked(dialog.showMessageBox).mockResolvedValue({ response, checkboxChecked: false });

const CHANNELS = [
  ["settings:lessons-list", []],
  ["settings:lesson-review", [DRAFT]],
  ["settings:lesson-save", [DRAFT]],
  ["settings:lesson-delete", ["x"]],
  ["settings:lesson-reset", ["x"]],
  ["settings:lessons-delete-all", []],
  ["settings:lesson-practise", ["x"]],
  ["settings:lesson-pick-folder", []],
] as const;

describe("settings lessons calls, embedded", () => {
  it("saves a new lesson through the store and lists it", async () => {
    const { call, store } = await rig();
    const saved = await call<Lesson[]>("settings:lesson-save", DRAFT);
    expect(saved).toHaveLength(1);
    expect(saved[0]).toMatchObject({ name: "Export the hero", addedBy: "settings" });
    expect(store.list()).toHaveLength(1);
    expect(await call<Lesson[]>("settings:lessons-list")).toEqual(store.list());
  });

  it("edits when an id is given, keeping the lesson's id", async () => {
    const { call, store } = await rig();
    const [first] = await call<Lesson[]>("settings:lesson-save", DRAFT);
    const id = first?.id ?? "";
    const edited = await call<Lesson[]>("settings:lesson-save", { ...DRAFT, name: "Renamed" }, id);
    expect(edited).toHaveLength(1);
    expect(edited[0]).toMatchObject({ id, name: "Renamed" });
    expect(store.list()).toHaveLength(1);
  });

  it("shows the store's refusal as the error", async () => {
    const { call, store } = await rig();
    await expect(
      call("settings:lesson-save", { ...DRAFT, outcome: { folder: "relative", pattern: "*.fbx" } }),
    ).rejects.toThrow(/folder/i);
    expect(store.list()).toEqual([]);
  });

  it("reviews a lesson as it would be stored, writing nothing, and gives a refusal as the error", async () => {
    const { call, store } = await rig();
    const reviewed = await call<LessonDraft>("settings:lesson-review", {
      ...DRAFT,
      name: "  Export  the <b>hero</b> ",
    });
    expect(reviewed).toEqual({ ...DRAFT, name: "Export the hero" });
    expect(store.list()).toEqual([]);
    await expect(
      call("settings:lesson-review", {
        ...DRAFT,
        outcome: { folder: "relative", pattern: "*.fbx" },
      }),
    ).rejects.toThrow(/folder/i);
    const [first] = await call<Lesson[]>("settings:lesson-save", DRAFT);
    await expect(call("settings:lesson-review", DRAFT)).rejects.toThrow(/already exists/);
    await expect(call("settings:lesson-review", DRAFT, first?.id)).resolves.toMatchObject({
      name: "Export the hero",
    });
    await expect(call("settings:lesson-review", { name: 4, steps: [] })).rejects.toThrow(
      /could not be understood/,
    );
    expect(store.list()).toHaveLength(1);
  });

  it("refuses a draft that is not a lesson", async () => {
    const { call, store } = await rig();
    await expect(call("settings:lesson-save", { name: 4, steps: [] })).rejects.toThrow(
      /could not be understood/,
    );
    await expect(call("settings:lesson-save", null)).rejects.toThrow(/could not be understood/);
    await expect(call("settings:lesson-save", DRAFT, 7)).rejects.toThrow(/could not be understood/);
    expect(store.list()).toEqual([]);
  });

  it("deletes only after he says yes, and asks once", async () => {
    const { call, store } = await rig();
    const [lesson] = await call<Lesson[]>("settings:lesson-save", DRAFT);
    asked(1);
    expect(await call<Lesson[]>("settings:lesson-delete", lesson?.id)).toHaveLength(1);
    expect(store.list()).toHaveLength(1);
    asked(0);
    expect(await call<Lesson[]>("settings:lesson-delete", lesson?.id)).toEqual([]);
    expect(store.list()).toEqual([]);
    expect(dialog.showMessageBox).toHaveBeenCalledTimes(2);
  });

  it("resets progress only after he says yes", async () => {
    const { call, store } = await rig();
    const [lesson] = await call<Lesson[]>("settings:lesson-save", DRAFT);
    const id = lesson?.id ?? "";
    await store.recordAttempt(id, {
      startedAt: 1,
      endedAt: 2,
      ended: "done",
      check: "passed",
      helpAsked: [],
      shownAgain: [],
    });
    asked(1);
    await call("settings:lesson-reset", id);
    expect(store.get(id)?.attempts).toHaveLength(1);
    asked(0);
    const after = await call<Lesson[]>("settings:lesson-reset", id);
    expect(after[0]?.attempts).toEqual([]);
    expect(store.get(id)?.attempts).toEqual([]);
  });

  it("deletes every lesson only after he says yes", async () => {
    const { call, store } = await rig();
    await call("settings:lesson-save", DRAFT);
    asked(1);
    await call("settings:lessons-delete-all");
    expect(store.list()).toHaveLength(1);
    asked(0);
    expect(await call<Lesson[]>("settings:lessons-delete-all")).toEqual([]);
    expect(store.list()).toEqual([]);
  });

  it("practises through the one PracticeRuns, and gives its reason back", async () => {
    const started: string[] = [];
    const practice = {
      start: async (id: string) => {
        started.push(id);
        return { started: false as const, reason: "A practice is running on the PC." };
      },
    } as unknown as PracticeRuns;
    const { call } = await rig({ practice });
    expect(await call("settings:lesson-practise", "abc")).toEqual({
      started: false,
      reason: "A practice is running on the PC.",
    });
    expect(started).toEqual(["abc"]);
  });

  it("says why when there is no practice to start, or no store yet", async () => {
    const none = await rig();
    expect(await none.call("settings:lesson-practise", "abc")).toEqual({
      started: false,
      reason: "Practice is unavailable: the guided coach is not running.",
    });
    const noStore = await rig({ noStore: true });
    await expect(noStore.call("settings:lessons-list")).rejects.toThrow(
      "Lessons are unavailable while Astra is still starting.",
    );
  });

  it("returns the picked folder, or null when he cancels", async () => {
    const { call } = await rig();
    vi.mocked(dialog.showOpenDialog).mockResolvedValue({
      canceled: false,
      filePaths: ["/home/owner/Exports"],
    });
    expect(await call("settings:lesson-pick-folder")).toBe("/home/owner/Exports");
    expect(vi.mocked(dialog.showOpenDialog).mock.calls[0]?.at(-1)).toMatchObject({
      properties: ["openDirectory"],
    });
    vi.mocked(dialog.showOpenDialog).mockResolvedValue({ canceled: true, filePaths: [] });
    expect(await call("settings:lesson-pick-folder")).toBeNull();
  });
});

describe("settings lessons calls, attached", () => {
  it("lists, adds and edits through the daemon and never writes the desktop's store", async () => {
    const { remote, seen } = recordingRemote({ "lessons.list": { lessons: [] } });
    const { call, store } = await rig({ attached: remote });
    await call("settings:lesson-save", DRAFT);
    await call("settings:lesson-save", DRAFT, "abc");
    await call("settings:lessons-list");
    expect(seen.map((s) => s.method)).toEqual([
      "lessons.add",
      "lessons.list",
      "lessons.edit",
      "lessons.list",
      "lessons.list",
    ]);
    expect(seen[0]?.params).toMatchObject({ name: "Export the hero", outcome: DRAFT.outcome });
    expect(seen[2]?.params).toMatchObject({ id: "abc", name: "Export the hero" });
    expect(store.list()).toEqual([]);
  });

  it("reviews through the daemon, and takes back only a lesson's known fields", async () => {
    const { remote, seen } = recordingRemote({
      "lessons.review": {
        draft: { ...DRAFT, name: "Export the hero", addedBy: "brain", extra: 1 },
      },
    });
    const { call, store } = await rig({ attached: remote });
    expect(await call("settings:lesson-review", DRAFT, "abc")).toEqual(DRAFT);
    expect(seen).toEqual([{ method: "lessons.review", params: { id: "abc", ...DRAFT } }]);
    expect(store.list()).toEqual([]);
  });

  it("deletes, resets, deletes all and practises through the daemon", async () => {
    const { remote, seen } = recordingRemote({
      "lessons.list": { lessons: [] },
      "lessons.practise": { started: true, attemptNumber: 1 },
    });
    const { call } = await rig({ attached: remote });
    asked(0);
    await call("settings:lesson-delete", "a");
    await call("settings:lesson-reset", "b");
    await call("settings:lessons-delete-all");
    expect(await call("settings:lesson-practise", "c")).toEqual({
      started: true,
      attemptNumber: 1,
    });
    expect(seen.filter((s) => s.method !== "lessons.list")).toEqual([
      { method: "lessons.delete", params: { id: "a" } },
      { method: "lessons.resetProgress", params: { id: "b" } },
      { method: "lessons.deleteAll", params: undefined },
      { method: "lessons.practise", params: { id: "c" } },
    ]);
  });

  it("asks before it calls the daemon, and does not call it on a no", async () => {
    const { remote, seen } = recordingRemote({ "lessons.list": { lessons: [] } });
    const { call } = await rig({ attached: remote });
    asked(1);
    await call("settings:lesson-delete", "a");
    expect(seen.filter((s) => s.method !== "lessons.list")).toEqual([]);
  });
});

describe("settings lessons calls, who and when", () => {
  it.each(CHANNELS)("%s is refused from another window", async (channel, args) => {
    const { callFrom } = await rig();
    await expect(callFrom(attackerEvent, channel, ...args)).rejects.toThrow(
      "Not allowed from here.",
    );
  });

  it.each(CHANNELS.filter(([channel]) => channel !== "settings:lesson-pick-folder"))(
    "%s is refused while her data is locked, and touches nothing",
    async (channel, args) => {
      const { remote, seen } = recordingRemote();
      const { call, store } = await rig({ locked: true, attached: remote });
      asked(0);
      await expect(call(channel, ...args)).rejects.toThrow("locked");
      expect(seen).toEqual([]);
      expect(store.list()).toEqual([]);
      expect(dialog.showMessageBox).not.toHaveBeenCalled();
    },
  );
});

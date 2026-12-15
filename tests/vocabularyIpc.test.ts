import { mkdtemp, readFile, rm } from "node:fs/promises";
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

import { ConfigStore, SETTINGS_LOCKED_NOTHING_SAVED } from "../src/core/config.ts";
import { TraceKeeper } from "../src/core/trace.ts";
import type { VocabularyEntry } from "../src/core/vocabulary.ts";
import { createSettingsController } from "../src/main/settingsIpc.ts";
import type { SettingsView } from "../src/shared/settings.ts";

const tempDirs: string[] = [];
const prevDataDir = process.env["ASTRA_NAVI_DATA_DIR"];

beforeEach(() => {
  invokeHandlers.clear();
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

const NSL: VocabularyEntry = {
  id: "nsl-id",
  term: "NSL",
  heardAs: ["en es el"],
  sayAs: "N S L",
  addedBy: "settings",
  addedAt: "2026-12-15T00:00:00.000Z",
};

interface RigOptions {
  vocabulary?: VocabularyEntry[];
  locked?: boolean;
  attached?: {
    call: <T = unknown>(method: string, params?: Record<string, unknown>) => Promise<T>;
  };
}

async function rig(options: RigOptions = {}) {
  const dir = await mkdtemp(join(tmpdir(), "astra-vocabulary-ipc-"));
  tempDirs.push(dir);
  process.env["ASTRA_NAVI_DATA_DIR"] = dir;
  const config = new ConfigStore(join(dir, "config.json"));
  await config.load();
  if (options.vocabulary) await config.setVocabulary(options.vocabulary);
  const spoken: [string, string, readonly string[]][] = [];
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
    sayWord: async (shown, voiceText, heardAs) => {
      spoken.push([shown, voiceText, heardAs]);
      return "data:audio/wav;base64,AAAA";
    },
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
  return { config, call, spoken, dir };
}

describe("settings vocabulary calls, embedded", () => {
  it("adds an entry the book stamps and returns the view holding it", async () => {
    const { config, call } = await rig();
    const view = await call<SettingsView>("settings:vocabulary-add", {
      term: " NSL ",
      heardAs: ["en es el"],
      sayAs: "N S L",
    });
    expect(view.vocabulary).toHaveLength(1);
    expect(view.vocabulary[0]).toMatchObject({
      term: "NSL",
      heardAs: ["en es el"],
      sayAs: "N S L",
      addedBy: "settings",
    });
    expect(view.vocabulary[0]?.id).toMatch(/\S/);
    expect(config.value.voice.vocabulary).toEqual(view.vocabulary);
  });

  it("refuses a candidate with the guard's reason and writes nothing", async () => {
    const { config, call } = await rig();
    await expect(
      call("settings:vocabulary-add", { term: "stop", heardAs: ["stap"] }),
    ).rejects.toThrow("That's one of her stop words; it always keeps its meaning.");
    expect(config.value.voice.vocabulary).toEqual([]);
  });

  it("with a default character, refuses her name as a heard-as form", async () => {
    const { config, call } = await rig();
    expect(config.value.character.displayName).toBe("");
    await expect(
      call("settings:vocabulary-add", { term: "Hello", heardAs: ["astra"] }),
    ).rejects.toThrow("That holds her name. Leave her name out.");
    expect(config.value.voice.vocabulary).toEqual([]);
  });

  it("refuses a request that is not a candidate", async () => {
    const { config, call } = await rig();
    await expect(call("settings:vocabulary-add", { term: 4, heardAs: [] })).rejects.toThrow(
      /could not be understood/,
    );
    await expect(call("settings:vocabulary-add", null)).rejects.toThrow(/could not be understood/);
    expect(config.value.voice.vocabulary).toEqual([]);
  });

  it("forgets by id, and leaves the list alone for an unknown id", async () => {
    const { config, call } = await rig({ vocabulary: [NSL] });
    const unchanged = await call<SettingsView>("settings:vocabulary-forget", "no-such-id");
    expect(unchanged.vocabulary).toEqual([NSL]);
    expect(config.value.voice.vocabulary).toEqual([NSL]);
    const view = await call<SettingsView>("settings:vocabulary-forget", NSL.id);
    expect(view.vocabulary).toEqual([]);
    expect(config.value.voice.vocabulary).toEqual([]);
  });

  it("the settings view lists the words she knows", async () => {
    const { call } = await rig({ vocabulary: [NSL] });
    expect((await call<SettingsView>("settings:load")).vocabulary).toEqual([NSL]);
  });
});

describe("settings vocabulary calls, attached", () => {
  it("goes through the daemon's calls and writes no config of its own", async () => {
    const added: VocabularyEntry = { ...NSL, id: "from-daemon" };
    const call = vi.fn(async (method: string) =>
      method === "vocabulary.add" ? added : { forgotten: true },
    ) as unknown as NonNullable<RigOptions["attached"]>["call"] & ReturnType<typeof vi.fn>;
    const { config, call: invoke } = await rig({ attached: { call }, vocabulary: [NSL] });
    const setVocabulary = vi.spyOn(config, "setVocabulary");
    const update = vi.spyOn(config, "update");

    const view = await invoke<SettingsView>("settings:vocabulary-add", {
      term: "NSL",
      heardAs: ["en es el"],
      sayAs: "N S L",
    });
    expect(call).toHaveBeenCalledWith("vocabulary.add", {
      term: "NSL",
      heardAs: ["en es el"],
      sayAs: "N S L",
    });
    // The view holds the change before the daemon's snapshot reaches the desktop's copy.
    expect(view.vocabulary.map((entry) => entry.id)).toEqual(["nsl-id", "from-daemon"]);

    const afterForget = await invoke<SettingsView>("settings:vocabulary-forget", "nsl-id");
    expect(call).toHaveBeenCalledWith("vocabulary.forget", { id: "nsl-id" });
    expect(afterForget.vocabulary).toEqual([]);

    expect(setVocabulary).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
    expect(config.value.voice.vocabulary).toEqual([NSL]);
  });

  it("passes the daemon's refusal on", async () => {
    const call = vi.fn(async () => {
      throw new Error("That's one of her stop words; it always keeps its meaning.");
    }) as unknown as NonNullable<RigOptions["attached"]>["call"];
    const { call: invoke } = await rig({ attached: { call } });
    await expect(
      invoke("settings:vocabulary-add", { term: "stop", heardAs: ["stap"] }),
    ).rejects.toThrow(/stop words/);
  });
});

describe("settings vocabulary calls, guards", () => {
  it("refuses every call from a window that is not settings", async () => {
    await rig({ vocabulary: [NSL] });
    for (const [channel, arg] of [
      ["settings:vocabulary-add", { term: "NSL", heardAs: ["en es el"] }],
      ["settings:vocabulary-forget", NSL.id],
      ["settings:say-word", NSL.id],
    ] as const) {
      const handler = invokeHandlers.get(channel);
      expect(handler, channel).toBeDefined();
      await expect(
        Promise.resolve().then(() => handler?.(attackerEvent, arg)),
        channel,
      ).rejects.toThrow(/Not allowed/i);
    }
  });

  it("refuses add and forget while her data is locked, and attached calls nothing", async () => {
    const call = vi.fn() as unknown as NonNullable<RigOptions["attached"]>["call"];
    const { call: invoke } = await rig({ locked: true, attached: { call } });
    await expect(
      invoke("settings:vocabulary-add", { term: "NSL", heardAs: ["en es el"] }),
    ).rejects.toThrow(SETTINGS_LOCKED_NOTHING_SAVED);
    await expect(invoke("settings:vocabulary-forget", "x")).rejects.toThrow(
      SETTINGS_LOCKED_NOTHING_SAVED,
    );
    expect(call).not.toHaveBeenCalled();
  });
});

describe("settings:say-word", () => {
  it("answers null for an id she does not know", async () => {
    const { call, spoken } = await rig({ vocabulary: [NSL] });
    expect(await call("settings:say-word", "nope")).toBeNull();
    expect(await call("settings:say-word", 7)).toBeNull();
    expect(spoken).toEqual([]);
  });

  it("says the say-as form, shown as the term", async () => {
    const { call, spoken } = await rig({ vocabulary: [NSL] });
    expect(await call("settings:say-word", NSL.id)).toBe("data:audio/wav;base64,AAAA");
    expect(spoken).toEqual([["NSL", "N S L", ["en es el"]]]);
  });

  it("says the term when there is no say-as", async () => {
    const plain: VocabularyEntry = { ...NSL, id: "plain", term: "Qwen", sayAs: undefined };
    delete plain.sayAs;
    const { call, spoken } = await rig({ vocabulary: [plain] });
    await call("settings:say-word", "plain");
    expect(spoken).toEqual([["Qwen", "Qwen", ["en es el"]]]);
  });

  it("refuses while her data is locked, as add and forget do, and says nothing", async () => {
    const call = vi.fn() as unknown as NonNullable<RigOptions["attached"]>["call"];
    const { call: invoke, spoken } = await rig({
      locked: true,
      attached: { call },
      vocabulary: [NSL],
    });
    await expect(invoke("settings:say-word", NSL.id)).rejects.toThrow(
      SETTINGS_LOCKED_NOTHING_SAVED,
    );
    // The window guard still comes first.
    const handler = invokeHandlers.get("settings:say-word");
    await expect(Promise.resolve().then(() => handler?.(attackerEvent, NSL.id))).rejects.toThrow(
      /Not allowed/i,
    );
    expect(spoken).toEqual([]);
    expect(call).not.toHaveBeenCalled();
  });

  it("in attached mode, says the word from the desktop's copy and calls nothing", async () => {
    const call = vi.fn() as unknown as NonNullable<RigOptions["attached"]>["call"];
    const { call: invoke, spoken } = await rig({ attached: { call }, vocabulary: [NSL] });
    expect(await invoke("settings:say-word", NSL.id)).not.toBeNull();
    expect(spoken).toEqual([["NSL", "N S L", ["en es el"]]]);
    expect(call).not.toHaveBeenCalled();
  });
});

describe("the support bundle", () => {
  it("holds none of the words she knows", async () => {
    const secret: VocabularyEntry = {
      ...NSL,
      id: "q",
      term: "QZXTERM",
      heardAs: ["qzx heard"],
      sayAs: "QZX SAY",
    };
    const { call } = await rig({ vocabulary: [secret] });
    const exported = await call<{ path: string }>("settings:export-support-bundle");
    const text = await readFile(exported.path, "utf8");
    expect(text.length).toBeGreaterThan(100);
    for (const word of ["QZXTERM", "qzx heard", "QZX SAY"]) expect(text).not.toContain(word);
  });
});

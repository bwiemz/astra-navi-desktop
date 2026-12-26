import { readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { env as hfEnv } from "@huggingface/transformers";
import { afterEach, describe, expect, it, vi } from "vitest";

/**
 * The helper models in Settings and in the setup wizard, from the page's own code to the
 * settings file: the renderer module (`settings/helperModels.ts`) runs against the elements of
 * the real `settings.html`, and every call it makes to the main process goes to the real
 * Settings IPC handlers (`createSettingsController`), which are given a real `AstraDaemon`
 * the way `main/index.ts` gives them one.
 *
 * The repo has no DOM library, so the page is a small stand-in built from `settings.html`:
 * each `id` becomes an element of its tag. Every request the model library makes goes through
 * the global `fetch`, replaced here by a recorder that refuses: nothing reaches outside.
 */

type IpcHandler = (event: { sender: unknown }, ...args: unknown[]) => unknown;

const { invokeHandlers, mockWebContents } = vi.hoisted(() => ({
  invokeHandlers: new Map<string, IpcHandler>(),
  mockWebContents: {
    id: 78,
    send: () => undefined,
    setWindowOpenHandler: () => undefined,
    on: () => undefined,
  },
}));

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
      on: () => undefined,
    },
    shell: { showItemInFolder: () => undefined },
  };
});

import { HELPER_MODEL_KEYS, type HelperModelKey } from "../src/core/helperModels.ts";
import { MemoryStore } from "../src/core/memory.ts";
import { TraceKeeper } from "../src/core/trace.ts";
import { AstraDaemon } from "../src/daemon/runtime.ts";
import { createSettingsController } from "../src/main/settingsIpc.ts";
import type { SettingsView } from "../src/shared/settings.ts";
import {
  pinnedHelperUrls as pinnedUrls,
  putHelperModelOnDisk,
} from "./helpers/helperModelFiles.ts";

const ROOT = join(import.meta.dirname, "..");
const SETTINGS_HTML = readFileSync(join(ROOT, "src/renderer/settings.html"), "utf8");

// --- A stand-in for the Settings page, built from settings.html -----------------------------

type Listener = () => void;

class FakeElement {
  id = "";
  hidden = false;
  disabled = false;
  type = "";
  className = "";
  textContent: string | null = "";
  dataset: Record<string, string> = {};
  children: FakeElement[] = [];
  private readonly listeners = new Map<string, Listener[]>();
  readonly tagName: string;

  constructor(tagName: string) {
    this.tagName = tagName;
  }
  replaceChildren(...nodes: FakeElement[]): void {
    this.children = [...nodes];
  }
  append(...nodes: FakeElement[]): void {
    this.children.push(...nodes);
  }
  addEventListener(type: string, listener: Listener): void {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
  }
  click(): void {
    if (this.disabled) return;
    for (const listener of this.listeners.get("click") ?? []) listener();
  }
}

interface FakePage {
  byId(id: string): FakeElement;
}

function installSettingsPage(bridge: Record<string, unknown>): FakePage {
  const elements = new Map<string, FakeElement>();
  for (const match of SETTINGS_HTML.matchAll(/<([a-zA-Z][a-zA-Z0-9]*)(\s[^>]*?)?>/g)) {
    const id = /\sid="([^"]+)"/.exec(match[2] ?? "")?.[1];
    if (!id || elements.has(id)) continue;
    const el = new FakeElement((match[1] ?? "").toUpperCase());
    el.id = id;
    elements.set(id, el);
  }
  vi.stubGlobal("document", {
    getElementById: (id: string) => elements.get(id) ?? null,
    createElement: (tag: string) => new FakeElement(tag.toUpperCase()),
  });
  vi.stubGlobal("window", {
    aichanSettings: bridge,
    // The page looks again a few seconds into a download; these tests look again themselves.
    setTimeout: () => 0,
    clearTimeout: () => undefined,
  });
  return {
    byId: (id) => {
      const el = elements.get(id);
      if (!el) throw new Error(`settings.html has no #${id}`);
      return el;
    },
  };
}

interface HelperModelsModule {
  renderHelperModels(
    listId: string,
    noteId: string,
    view: SettingsView,
    onView: (fresh: SettingsView) => void,
  ): void;
}

/** Both places that list the helper models, as the brain page and the set-up draw them. */
function showIn(helpers: HelperModelsModule): (view: SettingsView) => void {
  const show = (view: SettingsView): void => {
    helpers.renderHelperModels("helper-models-list", "helper-models-note", view, show);
    helpers.renderHelperModels("wiz-helper-models", "wiz-helper-models-note", view, show);
  };
  return show;
}

async function importRenderer<T>(rel: string): Promise<T> {
  // A computed specifier keeps the DOM-typed renderer code out of the Node type check.
  const specifier = join(ROOT, rel);
  return (await import(/* @vite-ignore */ specifier)) as T;
}

/** What one row of the list shows: the model's name, the words about it, and its button. */
interface Row {
  key: string;
  name: string;
  words: string;
  button: FakeElement | null;
}

function rowsOf(list: FakeElement): Row[] {
  return list.children.map((row) => ({
    key: row.dataset["helperModel"] ?? "",
    name: row.children[0]?.children[0]?.textContent ?? "",
    words: row.children[0]?.children[1]?.textContent ?? "",
    button: row.children.find((child) => child.tagName === "BUTTON") ?? null,
  }));
}

// --- The real Settings IPC, over a real daemon ----------------------------------------------

const cleanups: (() => Promise<void>)[] = [];
const prevDataDir = process.env["ASTRA_NAVI_DATA_DIR"];
const realAllowRemoteModels = hfEnv.allowRemoteModels;

afterEach(async () => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.resetModules();
  invokeHandlers.clear();
  hfEnv.allowRemoteModels = realAllowRemoteModels;
  if (prevDataDir === undefined) delete process.env["ASTRA_NAVI_DATA_DIR"];
  else process.env["ASTRA_NAVI_DATA_DIR"] = prevDataDir;
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await fn().catch(() => undefined);
  }
});

/** Records every request made through the global `fetch` and refuses it. */
function recordFetches(): string[] {
  // As in a real install, the model library may fetch (tests/setup.ts forbids it).
  hfEnv.allowRemoteModels = true;
  const urls: string[] = [];
  vi.spyOn(globalThis, "fetch").mockImplementation((input: string | URL | Request) => {
    urls.push(input instanceof Request ? input.url : String(input));
    return Promise.reject(new Error("test: no network"));
  });
  return urls;
}

function newDaemon(dataDir: string): AstraDaemon {
  return new AstraDaemon({
    dataDirOverride: dataDir,
    startIpcServer: false,
    skipBackgroundTimers: true,
    encryptionPassphrase: "settings-helper-models",
  });
}

async function startSettings(onDisk: readonly HelperModelKey[] = []): Promise<{
  daemon: AstraDaemon;
  dataDir: string;
  invoke: (channel: string, ...args: unknown[]) => Promise<unknown>;
  bridge: Record<string, unknown>;
  calls: string[];
  withoutDaemon: () => void;
}> {
  const dataDir = await mkdtemp(join(tmpdir(), "astra-settings-helpers-"));
  cleanups.push(() => rm(dataDir, { recursive: true, force: true }));
  process.env["ASTRA_NAVI_DATA_DIR"] = dataDir;
  for (const key of onDisk) await putHelperModelOnDisk(key, join(dataDir, "models", "speech"));
  const daemon = newDaemon(dataDir);
  cleanups.push(() => daemon.stop());
  await daemon.start();
  const config = daemon.getConfigStore();
  // The daemon Settings asks, or null as in the app before its daemon exists.
  let attached: AstraDaemon | null = daemon;
  const memory = new MemoryStore(join(dataDir, "settings-test-memory.json"));
  await memory.load();
  const controller = createSettingsController({
    appOrigin: "app://astra-navi",
    config,
    engine: () => null,
    memoryStore: () => memory,
    archive: () => null,
    traces: new TraceKeeper(10),
    noticeWatch: () => null,
    initiative: () => null,
    reach: () => null,
    searchBudget: () => null,
    designedVoices: () => [],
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
    // As main/index.ts wires them to its daemon.
    helperModels: () => attached?.helperModelStatus(),
    allowHelperModel: async (key) => {
      if (attached) {
        await attached.allowHelperModelDownload([key]);
        return;
      }
      await config.update({ helperModels: { ...config.value.helperModels, [key]: true } });
    },
    sendToWindow: () => undefined,
    rebuildTrayMenu: () => undefined,
  });
  controller.openSettings();
  controller.registerSettingsIpc();

  const calls: string[] = [];
  const invoke = async (channel: string, ...args: unknown[]): Promise<unknown> => {
    const handler = invokeHandlers.get(channel);
    if (!handler) throw new Error(`No IPC handler for ${channel}`);
    calls.push(channel);
    return handler({ sender: mockWebContents }, ...args);
  };
  // The preload bridge's methods, each sent to the channel the real preload uses.
  const bridge: Record<string, unknown> = {
    load: () => invoke("settings:load"),
    allowHelperModel: (key: string) => invoke("settings:allow-helper-model", key),
  };
  const withoutDaemon = (): void => {
    attached = null;
  };
  return { daemon, dataDir, invoke, bridge, calls, withoutDaemon };
}

describe("Helper models in Settings and the setup wizard, page to settings file", () => {
  it("lists every helper model with what it is for and its pinned size, in Settings and in the wizard's optional-helpers step, and fetches nothing by showing them", async () => {
    const fetched = recordFetches();
    // One model is already on this computer, as after an upgrade.
    const { invoke, bridge } = await startSettings(["kokoro"]);
    const page = installSettingsPage(bridge);
    const helpers = await importRenderer<HelperModelsModule>(
      "src/renderer/src/settings/helperModels.ts",
    );
    const show = showIn(helpers);

    show((await invoke("settings:load")) as SettingsView);

    const rows = rowsOf(page.byId("helper-models-list"));
    expect(rows.map((row) => [row.key, row.name, row.button?.textContent ?? null])).toEqual([
      ["recall", "Finding notes by meaning", "Allow download (135 MB)"],
      ["florence2", "Seeing what a picture shows", "Allow download (360 MB)"],
      ["moonshine", "Hearing English", "Allow download (67 MB)"],
      ["whisper", "Hearing other languages and recordings", "Allow download (512 MB)"],
      ["vad", "Noticing when someone speaks", "Allow download (2 MB)"],
      // Already here: used without asking, so there is nothing to allow.
      ["kokoro", "Her built-in voice", null],
      ["qwenTts", "Her designed voice", "Allow download (2.5 GB)"],
      ["nliSpanVerifier", "Checking her own answers", "Allow download (99 MB)"],
    ]);
    expect(rows.find((row) => row.key === "florence2")?.words).toBe(
      "Florence-2, about 360 MB from Hugging Face. Until you allow this one download, she reads " +
        "only the text on the screen.",
    );
    expect(rows.find((row) => row.key === "kokoro")?.words).toBe(
      "Kokoro-82M. It is on this computer, so nothing is downloaded.",
    );

    // The setup wizard offers the same, in its optional-helpers step (step 3).
    const wizardRows = rowsOf(page.byId("wiz-helper-models"));
    expect(wizardRows.map((row) => [row.key, row.words, row.button?.textContent ?? null])).toEqual(
      rows.map((row) => [row.key, row.words, row.button?.textContent ?? null]),
    );
    const stepThree = /<div id="wiz-step-3"[\s\S]*?<div id="wiz-step-4"/.exec(SETTINGS_HTML)?.[0];
    expect(stepThree).toContain('id="wiz-helper-models"');
    expect(stepThree).toMatch(
      /Each helper is downloaded from Hugging Face only after you allow that one\.\s+Switching a\s+feature on does not download anything/,
    );

    expect(fetched).toEqual([]);
  }, 60_000);

  it("pressing a model's button in the wizard is the yes: it is saved for that model only, kept across a restart, and only that model's pinned files are asked for", async () => {
    const fetched = recordFetches();
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const { daemon, dataDir, invoke, bridge, calls } = await startSettings();
    const page = installSettingsPage(bridge);
    const helpers = await importRenderer<HelperModelsModule>(
      "src/renderer/src/settings/helperModels.ts",
    );
    const show = showIn(helpers);
    show((await invoke("settings:load")) as SettingsView);
    expect(fetched).toEqual([]);

    const whisper = rowsOf(page.byId("wiz-helper-models")).find((row) => row.key === "whisper");
    whisper?.button?.click();

    await vi.waitFor(() =>
      expect(page.byId("wiz-helper-models-note").textContent).toBe(
        "Whisper Small: download allowed.",
      ),
    );
    expect(calls).toContain("settings:allow-helper-model");
    expect(daemon.getConfigStore().value.helperModels).toEqual({
      recall: false,
      florence2: false,
      moonshine: false,
      whisper: true,
      vad: false,
      kokoro: false,
      qwenTts: false,
      nliSpanVerifier: false,
    });

    // The download was started (the recorder refuses it); the page says how it went.
    await vi.waitFor(
      async () => {
        show((await invoke("settings:load")) as SettingsView);
        const now = rowsOf(page.byId("helper-models-list")).find((row) => row.key === "whisper");
        expect(now?.words).toMatch(/Whisper Small could not be downloaded \(.*test: no network/);
        expect(now?.button?.textContent).toBe("Try again (512 MB)");
      },
      { timeout: 10_000 },
    );
    expect(fetched.length).toBeGreaterThan(0);
    for (const url of fetched) expect(pinnedUrls("whisper")).toContain(url);
    // The others still wait for a yes of their own.
    expect(
      rowsOf(page.byId("helper-models-list"))
        .filter((row) => row.button?.textContent?.startsWith("Allow download"))
        .map((row) => row.key),
    ).toEqual(HELPER_MODEL_KEYS.filter((key) => key !== "whisper"));

    // Something that is not a helper model is refused, and saves nothing.
    await expect(invoke("settings:allow-helper-model", "all")).rejects.toThrow(
      "That is not one of the helper models.",
    );

    // The yes is in the settings file: a daemon started on the same folder has it.
    await daemon.stop();
    const again = newDaemon(dataDir);
    cleanups.push(() => again.stop());
    await again.start();
    expect(
      Object.entries(again.getConfigStore().value.helperModels)
        .filter(([, allowed]) => allowed)
        .map(([key]) => key),
    ).toEqual(["whisper"]);
  }, 60_000);

  it("before the app's daemon exists, the models are still listed and a yes is still kept, with nothing fetched", async () => {
    const fetched = recordFetches();
    const { daemon, invoke, bridge, withoutDaemon } = await startSettings(["vad"]);
    withoutDaemon();
    const page = installSettingsPage(bridge);
    const helpers = await importRenderer<HelperModelsModule>(
      "src/renderer/src/settings/helperModels.ts",
    );
    const show = showIn(helpers);

    // Read from the settings file and the models folder, not left empty.
    show((await invoke("settings:load")) as SettingsView);
    const rows = rowsOf(page.byId("helper-models-list"));
    expect(rows.map((row) => row.key)).toEqual([...HELPER_MODEL_KEYS]);
    expect(rows.find((row) => row.key === "vad")?.button).toBeNull();

    rows.find((row) => row.key === "florence2")?.button?.click();
    await vi.waitFor(() =>
      expect(page.byId("helper-models-note").textContent).toBe("Florence-2: download allowed."),
    );

    // Kept for when it is next needed; there is nothing here that could fetch it yet.
    expect(daemon.getConfigStore().value.helperModels.florence2).toBe(true);
    expect(
      rowsOf(page.byId("helper-models-list")).find((row) => row.key === "florence2")?.words,
    ).toBe(
      "Florence-2, about 360 MB from Hugging Face. You allowed it. It downloads the next time " +
        "it is needed.",
    );
    expect(fetched).toEqual([]);
  }, 60_000);
});

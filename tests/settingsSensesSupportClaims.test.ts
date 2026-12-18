import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { installFakeSettingsDom, type FakeSettingsPage } from "./helpers/fakeSettingsDom.ts";

/**
 * CLM-47: the Settings page's senses switches and its support-bundle button, driven the way
 * a person uses them. The real `settings.html` is turned into a stand-in DOM, the real
 * renderer (`src/renderer/src/settings.ts`) runs on it, its bridge is the real preload
 * (`src/preload/settings.ts`), and every call goes to the real IPC handlers registered by
 * `createSettingsController`. Only Electron's transport between the three is replaced, by
 * direct calls in this process.
 */

type IpcHandler = (event: { sender: unknown }, ...args: unknown[]) => unknown;

const ipc = vi.hoisted(() => {
  const invokeHandlers = new Map<string, IpcHandler>();
  const onHandlers = new Map<
    string,
    ((event: { sender: unknown }, ...args: unknown[]) => void)[]
  >();
  const rendererListeners = new Map<string, ((event: unknown, ...args: unknown[]) => void)[]>();
  const exposed = new Map<string, unknown>();
  const unanswered: string[] = [];
  const inFlight = { count: 0 };
  const mockWebContents = {
    id: 47,
    send: (channel: string, ...args: unknown[]) => {
      for (const fn of rendererListeners.get(channel) ?? []) fn({}, ...args);
    },
    setWindowOpenHandler: () => undefined,
    on: () => undefined,
  };
  return {
    invokeHandlers,
    onHandlers,
    rendererListeners,
    exposed,
    unanswered,
    inFlight,
    mockWebContents,
  };
});

vi.mock("electron", () => {
  class MockBrowserWindow {
    webContents = ipc.mockWebContents;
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
    shell: { showItemInFolder: vi.fn(), openExternal: vi.fn() },
    ipcMain: {
      handle: (channel: string, handler: IpcHandler) => ipc.invokeHandlers.set(channel, handler),
      on: (channel: string, handler: (event: { sender: unknown }, ...args: unknown[]) => void) => {
        ipc.onHandlers.set(channel, [...(ipc.onHandlers.get(channel) ?? []), handler]);
      },
      removeHandler: (channel: string) => ipc.invokeHandlers.delete(channel),
    },
    ipcRenderer: {
      invoke: (channel: string, ...args: unknown[]) => {
        const handler = ipc.invokeHandlers.get(channel);
        if (!handler) {
          // Nothing in this test answers it (another window's module registers it in the app).
          ipc.unanswered.push(channel);
          return new Promise(() => undefined);
        }
        ipc.inFlight.count += 1;
        return Promise.resolve()
          .then(() => handler({ sender: ipc.mockWebContents }, ...args))
          .finally(() => {
            ipc.inFlight.count -= 1;
          });
      },
      send: (channel: string, ...args: unknown[]) => {
        for (const fn of ipc.onHandlers.get(channel) ?? [])
          fn({ sender: ipc.mockWebContents }, ...args);
      },
      on: (channel: string, fn: (event: unknown, ...args: unknown[]) => void) => {
        ipc.rendererListeners.set(channel, [...(ipc.rendererListeners.get(channel) ?? []), fn]);
      },
      removeListener: () => undefined,
    },
    contextBridge: {
      exposeInMainWorld: (name: string, api: unknown) => ipc.exposed.set(name, api),
    },
  };
});

import { ConfigStore } from "../src/core/config.ts";
import { MemoryStore } from "../src/core/memory.ts";
import { supportBundlesDir } from "../src/core/paths.ts";
import { TraceKeeper } from "../src/core/trace.ts";
import { registerBetaTelemetryIpc } from "../src/main/betaTelemetryIpc.ts";
import { registerMemoryV7Ipc } from "../src/main/memoryV7Ipc.ts";
import { registerProactivityV7Ipc } from "../src/main/proactivityV7Ipc.ts";
import { registerPluginConnectionsIpc } from "../src/main/pluginConnectionsIpc.ts";
import { createSettingsController } from "../src/main/settingsIpc.ts";
import { testLimit } from "./helpers/testLimit.ts";

const ROOT = join(import.meta.dirname, "..");

async function until(check: () => boolean, what: string, ms = 5000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 5));
  }
}

interface OpenPage {
  page: FakeSettingsPage;
  config: ConfigStore;
  memory: MemoryStore;
  dataDir: string;
  /** What the controller reports as recent errors; the support bundle reads it on export. */
  recentErrors: string[];
  close(): Promise<void>;
}

/**
 * Opens the Settings window against a fresh data directory: the real controller registers
 * its IPC handlers, the real preload builds the bridge, and the real renderer loads the page
 * and shows the settings it is sent. One page serves the file, as one window serves the app.
 */
async function openSettingsPage(): Promise<OpenPage> {
  const dataDir = await mkdtemp(join(tmpdir(), "astra-clm47-"));
  const prevDataDir = process.env["ASTRA_NAVI_DATA_DIR"];
  process.env["ASTRA_NAVI_DATA_DIR"] = dataDir;

  const config = new ConfigStore(join(dataDir, "config.json"));
  await config.load();
  const memory = new MemoryStore(join(dataDir, "memory.json"));
  await memory.load();
  const recentErrors: string[] = [];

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
    recentErrors: () => recentErrors,
    sendToWindow: () => undefined,
    rebuildTrayMenu: () => undefined,
  });
  controller.openSettings();
  controller.registerSettingsIpc();
  // The Plugins section asks for its view when the page loads. main/index.ts registers
  // these handlers beside the Settings ones; there is no daemon in this test.
  registerPluginConnectionsIpc({
    plugins: () => null,
    fromSettingsWindow: controller.fromSettingsWindow,
  });
  registerBetaTelemetryIpc({
    fromTrustedWindow: controller.fromSettingsWindow,
    assertDataUnlocked: () => undefined,
    signedUpdater: () => null,
    crashHealthStore: () => null,
    interruptionTelemetry: () => null,
    crashDumpsDir: () => join(dataDir, "..", "crash-dumps"),
    appVersion: () => "0.0.0-test",
  });
  registerMemoryV7Ipc({
    config,
    fromSettingsWindow: controller.fromSettingsWindow,
    assertDataUnlocked: () => undefined,
    isLocked: () => false,
    getEncryptedStore: () => null,
    getMemoryV7Controller: () => null,
    getDataDir: () => dataDir,
  });
  registerProactivityV7Ipc({
    fromSettingsWindow: controller.fromSettingsWindow,
    assertDataUnlocked: () => undefined,
    isLocked: () => false,
    getProactivityV7Controller: () => null,
  });

  await import("../src/preload/settings.ts");
  const bridge = ipc.exposed.get("aichanSettings");
  if (!bridge) throw new Error("the preload did not expose the settings bridge");

  const { page, uninstall } = installFakeSettingsDom(ROOT, bridge);
  // Loaded by path, not by a literal import, so the Node type check (which has no DOM types)
  // does not take in the renderer; the web type check covers it.
  await import(pathToFileURL(join(ROOT, "src/renderer/src/settings.ts")).href);
  // The page asks for the settings once loaded; "days" is filled from the view it is sent.
  await until(() => page.byId("days").textContent.startsWith("Day "), "the first settings view");

  const close = async (): Promise<void> => {
    // Let every answered call finish and its page update run before the page goes away.
    await until(() => ipc.inFlight.count === 0, "Settings calls to finish", 30_000);
    await new Promise((r) => setTimeout(r, 50));
    uninstall();
    if (prevDataDir === undefined) delete process.env["ASTRA_NAVI_DATA_DIR"];
    else process.env["ASTRA_NAVI_DATA_DIR"] = prevDataDir;
    await rm(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  };
  return { page, config, memory, dataDir, recentErrors, close };
}

let opened: OpenPage | null = null;

beforeAll(async () => {
  opened = await openSettingsPage();
}, testLimit(30_000));

// The test setup points the data directory at its own temp dir before each test; this page's
// controller writes into the directory it was opened with.
beforeEach(() => {
  if (opened) process.env["ASTRA_NAVI_DATA_DIR"] = opened.dataDir;
});

afterAll(async () => {
  await opened?.close();
}, testLimit(40_000));

function settingsPage(): OpenPage {
  if (!opened) throw new Error("the Settings page did not open");
  return opened;
}

describe("CLM-47: senses switches and the support bundle button on the real Settings page", () => {
  it("shows the screen, notification, PC-audio, look and wake-word switches off on a new install, and saves a switch through the bridge", async () => {
    const { page, config, dataDir } = settingsPage();

    // A new install: every sense that reads the screen, sound or notifications is off.
    for (const id of [
      "watch",
      "readNotices",
      "hearPc",
      "liveSubtitles",
      "liveSubtitles-includeMicInCalls",
      "webcamPresence",
      "hologramMode",
      "windowPerching",
      "lookWithoutAsking",
      "alwaysListening",
      "workInPrograms",
    ]) {
      expect(page.byId(id).checked, `#${id} on a new install`).toBe(false);
    }
    expect(config.value.sight.watch).toBe(false);
    expect(config.value.notices.read).toBe(false);
    expect(config.value.hearing.pcAudio).toBe(false);
    expect(config.value.liveSubtitles.enabled).toBe(false);
    expect(config.value.liveSubtitles.includeMicInCalls).toBe(false);
    expect(config.value.webcamPresence).toBe(false);
    expect(config.value.hologramMode).toBe(false);
    expect(config.value.windowPerching).toBe(false);
    expect(config.value.sight.withoutAsking).toBe(false);
    expect(config.value.voice.alwaysListening).toBe(false);

    // What each switch tells the user about where its data stays.
    const why = (id: string): string =>
      page.byId(id).closest("label")?.querySelector(".why")?.shownText ?? "";
    expect(why("lookWithoutAsking")).toContain("The picture never leaves this computer.");
    expect(why("hearPc")).toContain("Never saved");
    expect(why("readNotices")).toContain("kept in memory only and never saved");
    expect(why("alwaysListening")).toContain("checked for her name on this computer and dropped");
    expect(page.byId("wiz-always-listening").closest("label")?.shownText).toContain(
      "Checked on this computer. Her speech models are downloaded only when you allow them below.",
    );

    // Turning one on goes through the preload and the real save handler into config.json.
    page.byId("watch").click();
    await until(() => config.value.sight.watch, "the watch switch to be saved");
    await until(() => page.byId("saved").textContent === "Saved", "the saved stamp");
    expect(page.byId("watch").checked).toBe(true);
    const onDisk = JSON.parse(await readFile(join(dataDir, "config.json"), "utf8")) as {
      sight?: { watch?: boolean };
    };
    expect(onDisk.sight?.watch).toBe(true);

    page.byId("watch").click();
    await until(() => !config.value.sight.watch, "the watch switch to be turned off again");
    // Every call the page made on load was answered by the real handlers.
    expect(ipc.unanswered).toEqual([]);
  });

  it("exports a redacted support bundle when the Settings button is pressed, through the bridge and the real IPC handler", async () => {
    const apiKey = "sk-live-clm47-support-0123456789";
    const sshHost = "nas-clm47.homelab.example";
    const note = "The spare key is under the blue flowerpot by the shed.";
    const { page, config, memory, dataDir, recentErrors } = settingsPage();
    await config.update({
      providers: {
        ...config.value.providers,
        openai: { enabled: false, baseUrl: "https://api.openai.com/v1", model: "gpt-4.1", apiKey },
      },
      fleet: {
        machines: [
          {
            id: "a1b2c3d4",
            name: "nas-clm47",
            host: sshHost,
            port: 22,
            user: "keeper",
            lookWithoutAsking: false,
          },
        ],
      },
    });
    recentErrors.push(`OpenAI said 401 for key ${apiKey}`, `ssh keeper@${sshHost} timed out`);
    await memory.save({ kind: "fact", text: note, source: "explicit", reason: "test" });

    const button = page.byId("export-support-bundle");
    const status = page.byId("support-bundle-status");
    expect(button.shownText).toBe("Export Support Bundle (Redacted)");
    expect(status.shownText).toBe(
      "Exports hardware, self-check, bootstrap status, and recent error lines with keys, SSH hosts and paths scrubbed; it does not collect chat history or memory notes.",
    );

    button.click();
    expect(button.disabled).toBe(true);
    expect(status.textContent).toBe("Building redacted diagnostics bundle…");
    await until(
      () => status.textContent.startsWith("Saved redacted bundle"),
      "the bundle to be saved",
      30_000,
    );
    expect(button.disabled).toBe(false);

    // The whole path after the counts: a Windows one has a ":" after its drive, and a folder
    // name with a space in it is still part of it.
    const shownPath = /scrubbed\): (.+\.json)$/.exec(status.textContent)?.[1] ?? "";
    // Readable on purpose: in her exports folder, not among the data folder's sealed files.
    expect(shownPath.startsWith(`${dataDir}${sep}`)).toBe(false);
    expect(shownPath.startsWith(`${supportBundlesDir()}${sep}`)).toBe(true);
    expect(existsSync(shownPath)).toBe(true);
    const bundle = await readFile(shownPath, "utf8");
    // It carries the redacted errors, not what they named.
    expect(bundle).toContain("401");
    expect(bundle).not.toContain(apiKey);
    expect(bundle).not.toContain(sshHost);
    expect(bundle).not.toContain("blue flowerpot");
    expect(status.textContent).toMatch(/\(\d+ B, [1-9]\d* secrets\/paths scrubbed\)/);
  }, testLimit(40_000));
});

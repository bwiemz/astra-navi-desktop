import { existsSync, readdirSync, readFileSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

type IpcHandler = (event: { sender: unknown }, ...args: unknown[]) => unknown;

const { invokeHandlers, mockWebContents } = vi.hoisted(() => {
  const invokeHandlers = new Map<string, IpcHandler>();
  const mockWebContents = {
    id: 42,
    send: vi.fn(),
    setWindowOpenHandler: vi.fn(),
    on: vi.fn(),
  };
  return { invokeHandlers, mockWebContents };
});

vi.mock("electron", () => {
  class MockBrowserWindow {
    webContents = mockWebContents;
    isDestroyed(): boolean {
      return false;
    }
    removeMenu(): void {
      // no-op
    }
    once(): void {
      // no-op
    }
    on(): void {
      // no-op
    }
    show(): void {
      // no-op
    }
    focus(): void {
      // no-op
    }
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
    dialog: {
      showOpenDialog: vi.fn(),
      showSaveDialog: vi.fn(),
      showMessageBox: vi.fn(),
    },
    ipcMain: {
      handle: (channel: string, handler: IpcHandler) => {
        invokeHandlers.set(channel, handler);
      },
      on: vi.fn(),
    },
    shell: {
      showItemInFolder: vi.fn(),
    },
  };
});

import { SETTINGS_LOCKED_NOTHING_SAVED } from "../src/core/config.ts";
import { KeyUnavailableError } from "../src/core/encryptedStore.ts";
import { TraceKeeper } from "../src/core/trace.ts";
import { AstraDaemon } from "../src/daemon/runtime.ts";
import { createSettingsController } from "../src/main/settingsIpc.ts";
import type { SettingsView, SupportBundleResultView } from "../src/shared/settings.ts";

/**
 * The Settings window writes through the daemon's `ConfigStore`. What it saves must be sealed
 * like every other setting, shown again after a restart, and absent from a support bundle;
 * and while her data is locked it must save nothing.
 */

const PASSPHRASE = "settings-ipc-sealed-config-pass";
const ADDRESS = "CanarySettingsAddressWombat";
const NAME = "CanarySettingsNameCaracal";
const SEARXNG = "http://127.0.0.1:9/CanarySettingsSearxngBongo";
const PLUGIN_TOKEN = "CanarySettingsPluginTokenUrial0123456789";
const PLUGIN_URL = "http://127.0.0.1:9/CanarySettingsPluginUrlNyala";
const CANARIES = [ADDRESS, NAME, SEARXNG, PLUGIN_TOKEN, PLUGIN_URL];

const tempDirs: string[] = [];
const daemons: AstraDaemon[] = [];
const prevDataDir = process.env["ASTRA_NAVI_DATA_DIR"];
const validEvent = { sender: mockWebContents };

beforeEach(() => {
  invokeHandlers.clear();
});

afterEach(async () => {
  for (const daemon of daemons.splice(0)) await daemon.stop().catch(() => undefined);
  if (prevDataDir === undefined) delete process.env["ASTRA_NAVI_DATA_DIR"];
  else process.env["ASTRA_NAVI_DATA_DIR"] = prevDataDir;
  for (const dir of tempDirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

function listFiles(dir: string): string[] {
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listFiles(full));
    else if (entry.isFile()) out.push(full);
  }
  return out.sort();
}

function findCanaries(dir: string): string[] {
  const hits: string[] = [];
  for (const file of listFiles(dir)) {
    const buf = readFileSync(file);
    for (const value of CANARIES) {
      if (buf.includes(Buffer.from(value))) hits.push(`${file.slice(dir.length + 1)}: ${value}`);
    }
  }
  return hits;
}

/** A daemon on `dataDir`, with the Settings window's handlers wired to its ConfigStore. */
function settingsOn(
  dataDir: string,
  passphrase: string,
  recentErrors: readonly string[] = [],
): { daemon: AstraDaemon; invoke: (channel: string, ...args: unknown[]) => Promise<unknown> } {
  process.env["ASTRA_NAVI_DATA_DIR"] = dataDir;
  invokeHandlers.clear();
  const daemon = new AstraDaemon({
    dataDirOverride: dataDir,
    workspaceDirOverride: join(dataDir, "..", "workspace"),
    startIpcServer: false,
    skipBackgroundTimers: true,
    encryptionPassphrase: passphrase,
  });
  daemons.push(daemon);
  const controller = createSettingsController({
    appOrigin: "app://astra-navi",
    config: daemon.getConfigStore(),
    engine: () => daemon.getEngine(),
    memoryStore: () => daemon.getMemoryStore(),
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
  const invoke = async (channel: string, ...args: unknown[]): Promise<unknown> => {
    const handler = invokeHandlers.get(channel);
    if (!handler) throw new Error(`No handler for ${channel}.`);
    return handler(validEvent, ...args);
  };
  return { daemon, invoke };
}

describe("what Settings saves is sealed with the rest of her settings", () => {
  it("seals what Settings saves, shows it again after a restart, and keeps it out of a support bundle", async () => {
    const root = await mkdtemp(join(tmpdir(), "astra-settings-sealed-"));
    tempDirs.push(root);
    const dataDir = join(root, "data");

    const first = settingsOn(dataDir, PASSPHRASE);
    await first.daemon.start();
    const saved = (await first.invoke("settings:save", {
      character: { userAddress: ADDRESS, displayName: NAME },
      searxngUrl: SEARXNG,
      doNotDisturb: true,
    })) as SettingsView;
    expect(saved.character.userAddress).toBe(ADDRESS);
    // What a plugin was connected with is saved from the Workbench, through the same store.
    const config = first.daemon.getConfigStore();
    await config.update({
      wave2: {
        ...config.value.wave2,
        pluginConnections: {
          "home-assistant-mqtt": {
            destinations: ["127.0.0.1:8123"],
            settings: { url: PLUGIN_URL, token: PLUGIN_TOKEN },
          },
        },
      },
    });
    expect(findCanaries(dataDir)).toEqual([]);
    expect(existsSync(join(dataDir, "config.json"))).toBe(false);
    await first.daemon.stop();
    expect(findCanaries(dataDir)).toEqual([]);

    // Restarted: Settings shows what was saved, read from the sealed settings.
    const second = settingsOn(dataDir, PASSPHRASE, [
      `plugin home-assistant-mqtt failed: GET ${PLUGIN_URL} with Bearer ${PLUGIN_TOKEN}`,
    ]);
    await second.daemon.start();
    const view = (await second.invoke("settings:load")) as SettingsView;
    expect(view.character.userAddress).toBe(ADDRESS);
    expect(view.character.displayName).toBe(NAME);
    expect(view.searxngUrl).toBe(SEARXNG);
    expect(view.doNotDisturb).toBe(true);
    expect(
      second.daemon.getConfigStore().value.wave2.pluginConnections["home-assistant-mqtt"]?.settings,
    ).toEqual({ url: PLUGIN_URL, token: PLUGIN_TOKEN });

    // A support bundle is a readable file by design. It says nothing the settings hold: the
    // plugin's token and address are scrubbed even from an error line that quoted them.
    const bundle = (await second.invoke(
      "settings:export-support-bundle",
    )) as SupportBundleResultView;
    const bundleText = await readFile(bundle.path, "utf8");
    for (const canary of CANARIES) expect(bundleText).not.toContain(canary);
    expect(bundleText).toContain("plugin home-assistant-mqtt failed");
    expect(findCanaries(dataDir)).toEqual([]);
  }, 90_000);

  it("saves nothing from Settings while her data is locked, and says why", async () => {
    const root = await mkdtemp(join(tmpdir(), "astra-settings-locked-"));
    tempDirs.push(root);
    const dataDir = join(root, "data");
    const first = settingsOn(dataDir, PASSPHRASE);
    await first.daemon.start();
    await first.invoke("settings:save", { character: { userAddress: ADDRESS, displayName: NAME } });
    await first.daemon.stop();
    const before = listFiles(dataDir).map((file) => [file, readFileSync(file).toString("hex")]);

    const locked = settingsOn(dataDir, "not-the-passphrase");
    await expect(locked.daemon.start()).rejects.toThrow(KeyUnavailableError);
    // The locked window shows the built-in defaults, not the owner's settings.
    const view = (await locked.invoke("settings:load")) as SettingsView;
    expect(view.character.userAddress).toBe("Captain");
    expect(view.character.displayName).toBe("");
    await expect(locked.invoke("settings:save", { doNotDisturb: true })).rejects.toThrow(
      SETTINGS_LOCKED_NOTHING_SAVED,
    );
    await expect(
      locked.invoke("settings:save", { character: { userAddress: "CanaryTypedWhileLocked" } }),
    ).rejects.toThrow(SETTINGS_LOCKED_NOTHING_SAVED);
    await locked.daemon.stop();
    expect(listFiles(dataDir).map((file) => [file, readFileSync(file).toString("hex")])).toEqual(
      before,
    );

    const again = settingsOn(dataDir, PASSPHRASE);
    await again.daemon.start();
    const reopened = (await again.invoke("settings:load")) as SettingsView;
    expect(reopened.character.userAddress).toBe(ADDRESS);
    expect(reopened.character.displayName).toBe(NAME);
    expect(reopened.doNotDisturb).toBe(false);
  }, 90_000);
});

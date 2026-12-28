import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

/**
 * CLM-48: the app notice (`APP_NOTICE` / `UNOFFICIAL_NOTICE` in `src/shared/ipc.ts`) and the
 * places it is shown. The first-launch decision runs in the real `app:ready` handler
 * (`registerDesktopIpc`) and reaches the window through the real preload bridge; the tray's
 * About entry is clicked in the real tray menu (`createTrayMenu`) and its message reaches the
 * same bridge. Electron's transport is replaced by direct calls in this process. The two
 * pieces that cannot run here, `appState()` in `src/main/index.ts` (the whole Electron main
 * process) and the companion window's renderer (`src/renderer/src/main.ts`, which needs a
 * 3D stage), are checked by their source text.
 */

type IpcHandler = (event: { sender: unknown }, ...args: unknown[]) => unknown;
interface MenuItem {
  label?: string;
  click?: (item: { checked: boolean }) => void;
  submenu?: MenuItem[];
}

const h = vi.hoisted(() => {
  const invokeHandlers = new Map<string, IpcHandler>();
  const rendererListeners = new Map<string, ((event: unknown, ...args: unknown[]) => void)[]>();
  const exposed = new Map<string, unknown>();
  const trayMenus: MenuItem[][] = [];
  const mainWebContents = {
    send: (channel: string, ...args: unknown[]) => {
      for (const fn of rendererListeners.get(channel) ?? []) fn({}, ...args);
    },
  };
  return { invokeHandlers, rendererListeners, exposed, trayMenus, mainWebContents };
});

vi.mock("electron", () => ({
  app: {
    isPackaged: false,
    getVersion: () => "1.0.0-test",
    getAppPath: () => process.cwd(),
    getPath: () => tmpdir(),
    quit: vi.fn(),
    getLoginItemSettings: () => ({ openAtLogin: false }),
  },
  Menu: {
    buildFromTemplate: (template: MenuItem[]) => {
      h.trayMenus.push(template);
      return { template };
    },
  },
  nativeImage: { createFromBitmap: () => ({}) },
  Tray: class {
    setToolTip(): void {}
    on(): void {}
    setContextMenu(): void {}
  },
  clipboard: { writeText: vi.fn() },
  dialog: { showMessageBox: vi.fn(), showOpenDialog: vi.fn() },
  shell: { openExternal: vi.fn() },
  ipcMain: {
    handle: (channel: string, handler: IpcHandler) => h.invokeHandlers.set(channel, handler),
    on: () => undefined,
  },
  ipcRenderer: {
    invoke: (channel: string, ...args: unknown[]) => {
      const handler = h.invokeHandlers.get(channel);
      if (!handler) return Promise.reject(new Error(`No handler registered for '${channel}'`));
      return Promise.resolve().then(() => handler({ sender: h.mainWebContents }, ...args));
    },
    send: () => undefined,
    on: (channel: string, fn: (event: unknown, ...args: unknown[]) => void) => {
      h.rendererListeners.set(channel, [...(h.rendererListeners.get(channel) ?? []), fn]);
    },
  },
  contextBridge: {
    exposeInMainWorld: (name: string, api: unknown) => h.exposed.set(name, api),
  },
  webUtils: { getPathForFile: () => "" },
}));

import { ConfigStore } from "../src/core/config.ts";
import { stationPage } from "../src/core/stationPage.ts";
import { registerDesktopIpc, type DesktopIpcDeps } from "../src/main/desktopIpc.ts";
import { createTrayMenu, type TrayDeps } from "../src/main/tray.ts";
import type { VoiceController } from "../src/main/voiceControl.ts";
import {
  APP_NOTICE,
  UNOFFICIAL_NOTICE,
  type AichanBridge,
  type AppState,
} from "../src/shared/ipc.ts";

const ROOT = join(import.meta.dirname, "..");
const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.();
  h.invokeHandlers.clear();
  h.rendererListeners.clear();
  h.exposed.clear();
  h.trayMenus.length = 0;
  vi.resetModules();
});

async function tempConfig(): Promise<{ config: ConfigStore; file: string }> {
  const dir = await mkdtemp(join(tmpdir(), "astra-clm48-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, "config.json");
  const config = new ConfigStore(file);
  await config.load();
  return { config, file };
}

/** The companion window's bridge, as the real preload builds it. */
async function windowBridge(): Promise<AichanBridge> {
  await import("../src/preload/index.ts");
  const bridge = h.exposed.get("aichan") as AichanBridge | undefined;
  if (!bridge) throw new Error("the preload did not expose its bridge");
  return bridge;
}

/** What `appState()` in src/main/index.ts puts in the notice fields (see the source test below). */
function stateWith(showNotice: boolean): AppState {
  return { notice: UNOFFICIAL_NOTICE, showNotice } as unknown as AppState;
}

function registerAppReady(config: ConfigStore): void {
  const deps: DesktopIpcDeps = {
    config,
    fromMainWindow: () => true,
    appState: stateWith,
    sendPresence: () => undefined,
    resetTyped: () => undefined,
    noteTyped: () => undefined,
    brain: () => null,
    archive: () => null,
    voice: {} as VoiceController,
    interruptBrain: () => undefined,
    resizeWindow: () => undefined,
    openSettings: () => undefined,
    importModel: async () => undefined,
  };
  registerDesktopIpc(deps);
}

function findItem(items: MenuItem[], label: string): MenuItem | undefined {
  for (const item of items) {
    if (item.label === label) return item;
    const inner = item.submenu ? findItem(item.submenu, label) : undefined;
    if (inner) return inner;
  }
  return undefined;
}

describe("CLM-48: the app notice on first launch, in About, and on the Station page", () => {
  it("says the app runs locally by default and names every way data leaves this computer", () => {
    expect(UNOFFICIAL_NOTICE).toBe(APP_NOTICE);
    expect(APP_NOTICE).toBe(
      "Astra Navi Desktop is an open-source, local-first AI desktop companion. " +
        "Local LLM inference, local voice, local memory, and explicit user approvals run on your own hardware by default; " +
        "data leaves this computer only when you explicitly opt into a LAN or cloud provider, public web lookup, or paired device.",
    );
    // The Station page (served to paired phones) carries the same text in full.
    expect(stationPage("abc")).toContain(APP_NOTICE);
  });

  it("hands the window the notice to show on first launch only, through app:ready and the preload bridge", async () => {
    const { config, file } = await tempConfig();
    expect(config.value.noticeShown).toBe(false);
    registerAppReady(config);
    const bridge = await windowBridge();

    const first = await bridge.ready();
    expect(first.showNotice).toBe(true);
    expect(first.notice).toBe(APP_NOTICE);
    // Recorded, so a restart does not show it again.
    expect(config.value.noticeShown).toBe(true);
    const onDisk = JSON.parse(await readFile(file, "utf8")) as { noticeShown?: boolean };
    expect(onDisk.noticeShown).toBe(true);

    const second = await bridge.ready();
    expect(second.showNotice).toBe(false);
    expect(second.notice).toBe(APP_NOTICE);
  });

  it("shows the notice again from the tray's About entry, through the window's bridge", async () => {
    const { config } = await tempConfig();
    const bridge = await windowBridge();
    let noticeRequests = 0;
    bridge.onShowNotice(() => {
      noticeRequests += 1;
    });

    const shown: boolean[] = [];
    const sent: string[] = [];
    const deps = {
      config,
      windowTitle: "Astra Navi Desktop",
      mainWindow: () => null,
      brain: () => null,
      reach: () => null,
      initiative: () => null,
      speakingVoice: () => "light",
      designedVoices: () => [],
      fullVoiceReady: () => false,
      startAtLogin: () => false,
      noteStartAtLogin: () => undefined,
      nameRequired: () => false,
      showWindow: (focusInput: boolean) => shown.push(focusInput),
      openSettings: () => undefined,
      sendToWindow: (channel: string, payload?: unknown) => {
        sent.push(channel);
        h.mainWebContents.send(channel, payload);
      },
      chooseBrain: () => undefined,
      chooseLanguage: () => undefined,
      chooseVoice: () => undefined,
      setWatching: async () => undefined,
      setHearingPc: async () => undefined,
      setStationOpen: async () => undefined,
      setHandsOff: async () => undefined,
      showSelfCheck: async () => undefined,
      showActions: async () => undefined,
      showLearned: async () => undefined,
      forgetConversations: async () => undefined,
      toldStopped: () => undefined,
      importModel: async () => undefined,
      removeModel: async () => undefined,
    } satisfies TrayDeps;
    createTrayMenu(deps).createTray();

    const menu = h.trayMenus.at(-1) ?? [];
    const about = findItem(menu, "About this fan project");
    expect(about, "the tray menu has an About entry").toBeDefined();
    about?.click?.({ checked: false });

    expect(shown).toEqual([false]);
    expect(sent).toEqual(["ui:notice"]);
    expect(noticeRequests).toBe(1);
  });

  it("puts the shared notice in the window's state and shows it on first launch and on request (main process and renderer checked by source)", async () => {
    const [main, renderer] = await Promise.all([
      readFile(join(ROOT, "src/main/index.ts"), "utf8"),
      readFile(join(ROOT, "src/renderer/src/main.ts"), "utf8"),
    ]);
    const appStateFn = /function appState\(showNotice: boolean\): AppState \{[\s\S]*?\n\}/.exec(
      main,
    )?.[0];
    expect(appStateFn).toBeDefined();
    expect(appStateFn).toContain("notice: UNOFFICIAL_NOTICE,");
    expect(appStateFn).toContain("showNotice,");
    expect(main).toMatch(/registerDesktopIpc\(\{[\s\S]*?\bappState,/);

    // The window shows what it is handed: on first launch, and whenever About asks.
    expect(renderer).toContain("if (state.showNotice) setReply(state.notice);");
    expect(renderer).toContain("bridge.onShowNotice(() => setReply(notice));");
    expect(renderer).toMatch(/notice = state\.modelCredit\s*\?[\s\S]*?: state\.notice;/);
  });
});

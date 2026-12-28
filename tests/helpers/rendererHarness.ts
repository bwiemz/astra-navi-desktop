import { existsSync, readdirSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
  BrowserErrorCaptureEnum,
  PropertySymbol,
  Window,
  type Document,
  type Element,
  type HTMLButtonElement,
  type HTMLElement,
  type HTMLInputElement,
  type HTMLSelectElement,
  type HTMLTextAreaElement,
} from "happy-dom";
import { afterAll, beforeEach, vi } from "vitest";
import type { ConfigStore } from "../../src/core/config.ts";
import type { EncryptedStore } from "../../src/core/encryptedStore.ts";
import type { HardwareProfile } from "../../src/core/hardwareTuner.ts";
import type { MemoryStore } from "../../src/core/memory.ts";
import type { Reach } from "../../src/core/reach.ts";
import type {
  SpatialContextBinderOptions,
  SpatialCoordinates,
} from "../../src/core/spatialBinding.ts";
import type { PairedDevice, Station } from "../../src/core/station.ts";
import type { AstraDaemon, AstraDaemonOptions } from "../../src/daemon/runtime.ts";
import type { SettingsController, SettingsIpcDeps } from "../../src/main/settingsIpc.ts";
import type { VoiceController, VoiceControllerDeps } from "../../src/main/voiceControl.ts";
import { FORGET_CONVERSATIONS_DETAIL } from "../../src/shared/erasureSurfaceSummary.ts";
import type { WorkbenchController, WorkbenchDeps } from "../../src/main/workbenchIpc.ts";
import type {
  ActiveWindowDirection,
  AppState,
  PerchTelemetry,
  Presence,
  WebcamPresenceStatus,
} from "../../src/shared/ipc.ts";
import type { FasterRepliesView } from "../../src/shared/fasterReplies.ts";
import type { StageCropState } from "../../src/shared/stageCrop.ts";
import type { WorkbenchTab } from "../../src/shared/workbench.ts";
import {
  electronBus,
  resetElectronBus,
  type ElectronBus,
  type IpcCall,
  type StandInBrowserWindow,
  type StandInWindowOptions,
} from "./electronStandIn.ts";

/**
 * A real page for renderer tests.
 *
 * The app's windows are HTML pages with a script that finds its controls by id, listens to
 * them, and talks to the main process through a preload bridge. This harness runs all of that
 * for real in one process: the real HTML is parsed into a DOM (happy-dom), the real preload
 * builds the bridge, the real renderer script wires the page, and every call it makes goes to
 * the real IPC handlers the main process registers. Only Electron is replaced
 * (`tests/helpers/electronStandIn.ts`). A click in a test therefore travels
 *
 *   button -> renderer handler -> preload -> IPC handler -> config and stores on disk
 *
 * and what comes back is drawn by the renderer's own code.
 *
 * HOW TO USE IT
 *
 *   import { describe, expect, it, vi } from "vitest";
 *   import { openSettingsPage } from "./helpers/rendererHarness.ts";
 *
 *   // In the test file itself (vi.mock is hoisted there):
 *   vi.mock("electron", async () => (await import("./helpers/electronStandIn.ts")).electronStandIn());
 *
 *   it("saves the switch", async () => {
 *     const page = await openSettingsPage();           // a temp data folder, the real controller
 *     const senses = page.section("sec-senses");       // any <section id> of settings.html
 *     page.click("watch");                             // by id, or pass an element
 *     await page.settle();                             // every IPC call answered and drawn
 *     expect(page.input("watch").checked).toBe(true);  // what the user sees
 *     expect(page.config.value.sight.watch).toBe(true); // what was saved
 *     expect(senses.text()).toContain("...");
 *     await page.close();                              // (also closed after the file's tests)
 *   });
 *
 * - `openSettingsPage({ daemon: true })` runs the Settings controller on a real `AstraDaemon`
 *   with the dependencies `src/main/index.ts` gives it; without it the controller has the
 *   stores only (config, memory), which is enough for most controls.
 * - `openSettingsPage({ deps })` replaces single dependencies (an engine, a fleet).
 * - `page.electron` holds what Electron was asked: scripted file dialogs
 *   (`page.electron.dialog.save.push({ canceled: false, filePath })`), the clipboard, the
 *   windows opened, every IPC call (`page.calls("settings:save")`).
 * - `page.failNext(channel, message)` makes the next call on a channel fail, to see what the
 *   page does when the main process says no.
 * - `page.click` refuses a control the user could not use (hidden or disabled), so a test
 *   cannot pass by pressing what is not on screen.
 *
 * THE OTHER WINDOWS
 *
 * - `openWorkbenchPage({ tab: "extensions" })` opens the Workbench (`workbench.html`) through
 *   its real controller on a real daemon; `page.status()` is its status line.
 * - `openCompanionPage()` opens her own window (`index.html`) on a real daemon, with the real
 *   handlers of `src/main/desktopIpc.ts` and the real voice controller. It has a stand-in
 *   microphone (`page.microphone.hear(samples)`), and takes what the desktop reports under the
 *   pointer (`pointer`) and the model the main process says is imported (`model`). Her 3D
 *   stage needs a graphics card: replace it in the test file with
 *   `vi.mock("../src/renderer/src/stage.ts", async () =>
 *     (await import("./helpers/stageStandIn.ts")).stageStandIn());`
 *
 * RULES
 *
 * - One page at a time. Opening a page starts the app's modules afresh (`vi.resetModules()`),
 *   as a new window starts with fresh script state. So take app objects from the page
 *   (`page.config`, `page.daemon`), and import app code a test needs with `await import(...)`
 *   inside `seed`, `deps` or after the page is open; an object built from a static import
 *   belongs to the previous module graph.
 * - Tests run in the Node environment; the DOM globals (`document`, `window`, ...) exist only
 *   while a page is open, and Node's own `fetch`, `URL`, `AbortController` and timers stay in
 *   place for the main-process code.
 * - From before the daemon behind a page is built until the page is closed, the global `fetch`
 *   reaches this computer only (what it refused is in `page.refusedRequests`), and the home
 *   folder is an empty temp folder. Not covered: code handed its own `fetchImpl`, a redirect
 *   a loopback server answers with, and anything that opens a socket itself.
 * - `page.settle()` waits for IPC calls only. For anything else (a timer, a download, a turn
 *   of hers) wait with `page.until(check, what)`.
 * - A rejected promise nobody handled, or an error thrown in a timer, fails `page.close()`.
 */

const ROOT = resolve(import.meta.dirname, "../..");
const RENDERER_DIR = join(ROOT, "src/renderer");
const PRELOAD_DIR = join(ROOT, "src/preload");

/** The passphrase every daemon of the harness seals its data folder with. Not a real one. */
/** The passphrase a page's daemon seals with (a test value, used nowhere else). */
export const HARNESS_PASSPHRASE = "renderer-harness-passphrase";

/** Names both Node and the page define, where the page's must win for DOM events to work. */
const PAGE_OVER_NODE = new Set(["Event", "CustomEvent", "navigator"]);

/**
 * happy-dom's `:empty` matches an element that holds text and no element, which is not what
 * a browser does and hides every status line the page's CSS shows only once it has words.
 * The page's stylesheets are given this attribute in place of `:empty`, and the harness keeps
 * the attribute true to the browser's rule on each element it reads a style from.
 */
const EMPTY_MARK = "data-harness-empty";

/** What happy-dom (21) asks the document for, to the letter, to find its style sheets. */
const SHEETS_QUERY = 'style,link[rel="stylesheet"]';

/** Where the harness notes, on an element, the event types the renderer listens for. */
const LISTENED = Symbol("astra-navi.test.listened");

type Target = string | Element;

export interface ListedButton {
  id: string;
  text: string;
  element: HTMLButtonElement;
}

export interface SectionHandle {
  readonly root: HTMLElement;
  /** The text a user can read in this section now (hidden parts left out). */
  text(): string;
  /** Every button in the section, shown or not. */
  buttons(): ListedButton[];
  /** The one button with exactly this label that is on screen. */
  button(label: string): HTMLButtonElement;
  query<T extends Element = HTMLElement>(selector: string): T;
  queryAll<T extends Element = HTMLElement>(selector: string): T[];
}

export interface RendererPage {
  readonly window: Window;
  readonly document: Document;
  /** The Electron window the main process opened for this page. */
  readonly browserWindow: StandInBrowserWindow;
  /** Everything Electron was asked, and the answers scripted for it. */
  readonly electron: ElectronBus;
  /** Addresses `fetch` was asked for and refused because they are not on this computer. */
  readonly refusedRequests: string[];

  byId<T extends HTMLElement = HTMLElement>(id: string): T;
  input(id: string): HTMLInputElement;
  select(id: string): HTMLSelectElement;
  textarea(id: string): HTMLTextAreaElement;
  buttonById(id: string): HTMLButtonElement;
  query<T extends Element = HTMLElement>(selector: string): T;
  queryAll<T extends Element = HTMLElement>(selector: string): T[];
  /** A `<section id>` (or any container by id) of the page, for reading and finding in it. */
  section(id: string): SectionHandle;
  /** The one button on screen with exactly this label, in the page or in `within`. */
  button(label: string, within?: Target): HTMLButtonElement;

  /** True when neither it nor anything around it is hidden (attribute or the page's CSS). */
  isShown(target: Target): boolean;
  /** The text a user can read in it now, with runs of white space as one space. */
  text(target: Target): string;
  /** What the "Saved" stamp at the foot of the page says, and whether it is a failure. */
  stamp(): { text: string; failed: boolean; on: boolean };

  /** Clicks as the user would; refuses a hidden or disabled control. */
  click(target: Target): void;
  /** Types into a text box and leaves it (input, then change), as typing and tabbing away. */
  fill(target: Target, text: string): void;
  /** Sets a checkbox by clicking it, if it is not already so. */
  setChecked(target: Target, on: boolean): void;
  /** Picks an option of a `<select>` that the page offers. */
  choose(target: Target, value: string): void;
  /** Presses a key in a control. */
  press(target: Target, key: string): void;
  /** Fires any other event on a control. */
  fire(target: Target, type: string): void;

  /** Waits until every call and push has been answered and drawn. */
  settle(): Promise<void>;
  /** Waits for something that takes longer than the calls themselves (a download, a timer). */
  until(check: () => boolean | Promise<boolean>, what: string, ms?: number): Promise<void>;
  /** The renderer's calls so far, all or on one channel. */
  calls(channel?: string): IpcCall[];
  /** Makes the next call on this channel fail with this message instead of running. */
  failNext(channel: string, message: string): void;
  /** Sends a message from the main process to the page, as `webContents.send` does. */
  push(channel: string, ...args: unknown[]): void;

  /** Event types the renderer listens for on this element. */
  listenersOn(target: Target): string[];
  /** Ids the renderer asked the document for and did not find. */
  readonly missingIds: string[];
  /** Promises rejected with nobody handling them, and errors thrown outside a call. */
  readonly strayErrors: unknown[];

  close(): Promise<void>;
}

export interface SettingsContext {
  config: ConfigStore;
  dataDir: string;
  daemon: AstraDaemon | null;
}

export interface SettingsPageOptions {
  /**
   * "set-up" (the default) is an install whose setup wizard was finished, so the page is not
   * under the wizard. "new" is the first launch: the wizard is open over the page.
   */
  install?: "new" | "set-up";
  /**
   * "all" (the default) shows every page of Settings below one another, so that each control
   * is there. "one-page" is the window as the app opens it: only the first page is built.
   */
  show?: "all" | "one-page";
  /** Run on a real `AstraDaemon`, with the dependencies `src/main/index.ts` gives Settings. */
  daemon?: boolean | Partial<AstraDaemonOptions>;
  /**
   * Her data sealed under a key this start does not have. A first daemon seals what `seed`
   * set and stops; the page then opens on a second one, given the wrong passphrase, whose
   * start was refused, with the lock state `src/main/index.ts` reports for that refusal.
   */
  locked?: boolean;
  /** Changes settings or files before anything starts. */
  seed?(context: { config: ConfigStore; dataDir: string }): void | Promise<void>;
  /** Controller dependencies to replace or add; import app code inside with `await import`. */
  deps?(context: SettingsContext): Partial<SettingsIpcDeps> | Promise<Partial<SettingsIpcDeps>>;
  /** Runs once the controller exists and before the page loads (`setCanAskPassword`, ...). */
  beforeLoad?(context: SettingsContext & { controller: SettingsController }): void | Promise<void>;
  /**
   * The hardware the wizard reports, read by the real handler from its cache file
   * (`hardware-profile.json` in the cache folder, which is the page's own: nothing about
   * the computer is kept under the data folder). `false` leaves the cache out, and the
   * handler probes this machine (GPU tools, a memory benchmark): do not do that in a
   * routine test.
   */
  hardwareProfile?: HardwareProfile | false;
}

export interface SettingsPage extends RendererPage {
  readonly config: ConfigStore;
  readonly dataDir: string;
  readonly controller: SettingsController;
  readonly daemon: AstraDaemon | null;
  /** The store of her notes that Settings reads and writes. */
  readonly memory: MemoryStore | null;
  /** Her settings as they are kept on disk now: see `settingsOnDisk`. */
  savedConfig(): Promise<Record<string, unknown>>;
}

/** The machine a test's wizard reports: a mid-range PC, so no probe of the real one runs. */
export const TEST_HARDWARE: HardwareProfile = {
  gpuName: "Test GPU 8GB",
  totalVramBytes: 8 * 1024 ** 3,
  freeVramBytes: 7 * 1024 ** 3,
  systemRamBytes: 16 * 1024 ** 3,
  cpuThreads: 8,
  activeGameOrRender: false,
  platform: "linux",
  memoryBandwidthGbps: 40,
  gpuVendor: "nvidia",
};

// ---------- one page at a time, and the hooks that keep it honest ----------

let open: { page: RendererPage; dataDir: string | null; cacheDir: string | null } | null = null;

// tests/setup.ts points the data folder and the cache folder at its own temp dirs before each
// test; a page opened in `beforeAll` keeps writing to the folders it was opened on.
beforeEach(() => {
  if (open?.dataDir) process.env["ASTRA_NAVI_DATA_DIR"] = open.dataDir;
  if (open?.cacheDir) process.env["ASTRA_NAVI_CACHE_DIR"] = open.cacheDir;
});

afterAll(async () => {
  await open?.page.close();
});

function isLoopback(hostname: string): boolean {
  const host = hostname.replace(/^\[|\]$/g, "");
  return host === "localhost" || host === "::1" || /^127\.\d+\.\d+\.\d+$/.test(host);
}

/** While a page is open, `fetch` reaches this computer only; anything else fails as a network error. */
function guardFetch(refused: string[]): () => void {
  const real = globalThis.fetch;
  const guarded: typeof fetch = (input, init) => {
    const href = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    // An address that does not parse goes to the real fetch, which refuses it itself.
    if (!URL.canParse(href)) return real(input, init);
    const { hostname } = new URL(href);
    if (!isLoopback(hostname)) {
      refused.push(href);
      return Promise.reject(
        new TypeError(
          `fetch failed (the renderer harness keeps tests on this computer: ${hostname})`,
        ),
      );
    }
    return real(input, init);
  };
  globalThis.fetch = guarded;
  return () => {
    globalThis.fetch = real;
  };
}

/**
 * Her settings as they are kept on disk now, as they were written (before the settings schema
 * reads them).
 *
 * A daemon seals them whole in `config.enc` and leaves no settings file anyone could read:
 * this opens the sealed file with the daemon's own key, and fails if a readable `config.json`
 * lies beside it. Once the daemon has let go of her data (stopped for a profile restore), the
 * file is opened as the next start would open it, with the passphrase the harness gives its
 * daemons. With no daemon (Settings on its stores alone) nothing seals them, and they are the
 * plain file.
 *
 * Read it once a save is done (`config.whenSaved()`, or the page saying it saved), never in an
 * `until` loop: each read holds the file open for a moment, Windows refuses a rename over an open
 * file, and a read every 10 ms in the same process can outlast every try of the save's rename
 * (measured on a Windows runner: 40% of renames refused while polled, none without the reader).
 */
async function settingsOnDisk(
  dataDir: string,
  daemon: AstraDaemon | null,
): Promise<Record<string, unknown>> {
  const plainFile = join(dataDir, "config.json");
  if (!daemon) return JSON.parse(readFileSync(plainFile, "utf8")) as Record<string, unknown>;
  if (existsSync(plainFile)) {
    throw new Error("A settings file anyone could read lies beside the sealed one.");
  }
  const { EncryptedStore } = await import("../../src/core/encryptedStore.ts");
  const store =
    daemon.getEncryptedStore() ?? new EncryptedStore({ dataDir, passphrase: HARNESS_PASSPHRASE });
  const { SealedConfigFile } = await import("../../src/core/sealedConfigFile.ts");
  const sealed = await new SealedConfigFile(store).read();
  if (sealed === null) throw new Error("There is no config.enc to read.");
  return JSON.parse(sealed) as Record<string, unknown>;
}

/**
 * The files of a page's data folder, in any of its folders, that hold `text` in readable form
 * (`topLevelFilesHolding` of `tests/helpers/sealedConfig.ts`, folder by folder). For a secret
 * that was just saved: it must be in none.
 */
export async function readableFilesHolding(dataDir: string, text: string): Promise<string[]> {
  const { topLevelFilesHolding } = await import("./sealedConfig.ts");
  const found: string[] = [];
  const look = (dir: string): void => {
    for (const name of topLevelFilesHolding(dir, text))
      found.push(relative(dataDir, join(dir, name)));
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory()) look(join(dir, entry.name));
    }
  };
  look(dataDir);
  return found.sort();
}

/** What a page and the main process behind it start on. */
interface TestComputer {
  bus: ElectronBus;
  /** The app's data folder: a temp folder of this page's own. */
  dataDir: string;
  /** The app's cache folder (the hardware it measured, working folders): this page's own. */
  cacheDir: string;
  /** Addresses off this computer that `fetch` was asked for, and refused. */
  refusedRequests: string[];
  /** Undone newest first by `cleanUp`. */
  cleanups: (() => Promise<void>)[];
  cleanUp(): Promise<void>;
}

/**
 * Fresh app modules, a fresh Electron, a data folder and a home folder of the page's own, and
 * `fetch` kept on this computer. All of it before anything of the app is built: a daemon keeps
 * the `fetch` and the home folder it finds when it starts.
 */
async function freshComputer(prefix: string): Promise<TestComputer> {
  if (open) throw new Error("A page is already open: close it before opening another.");
  vi.resetModules();
  const bus = resetElectronBus();
  const dataDir = await mkdtemp(join(tmpdir(), prefix));
  const home = await mkdtemp(join(tmpdir(), "astra-renderer-home-"));
  bus.app.userData = dataDir;
  const before = new Map<string, string | undefined>();
  const setEnv = (name: string, value: string): void => {
    before.set(name, process.env[name]);
    process.env[name] = value;
  };
  setEnv("ASTRA_NAVI_DATA_DIR", dataDir);
  // The app looks in the user's home folder (skills, documents, keys): an empty one here,
  // so a test neither reads nor depends on what the person running it keeps there.
  setEnv("HOME", home);
  setEnv("USERPROFILE", home);
  setEnv("XDG_DATA_HOME", join(home, ".local", "share"));
  setEnv("XDG_CONFIG_HOME", join(home, ".config"));
  setEnv("XDG_CACHE_HOME", join(home, ".cache"));
  // tests/setup.ts gives each test file one cache folder; a page gets its own, so what one
  // page's computer was measured to have is not what the next page finds.
  const cacheDir = join(home, ".cache", "astra-navi");
  setEnv("ASTRA_NAVI_CACHE_DIR", cacheDir);
  const refusedRequests: string[] = [];
  const unguardFetch = guardFetch(refusedRequests);
  const cleanups: (() => Promise<void>)[] = [
    () => rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }),
    () => rm(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }),
    async () => {
      for (const [name, value] of before) {
        if (value === undefined) Reflect.deleteProperty(process.env, name);
        else process.env[name] = value;
      }
    },
    async () => unguardFetch(),
  ];
  const cleanUp = async (): Promise<void> => {
    while (cleanups.length > 0)
      await cleanups
        .pop()?.()
        .catch(() => undefined);
  };
  return { bus, dataDir, cacheDir, refusedRequests, cleanups, cleanUp };
}

/**
 * The last step of opening a page: gives it what its kind of page has (`extras`), has its
 * `close()` also stop the daemon and remove the folders, and runs its scripts. If any of that
 * fails the page is closed again, so nothing of it is left behind.
 */
async function finishOpening<T extends RendererPage>(
  loaded: LoadedPage,
  computer: TestComputer,
  extras: (page: RendererPage) => Omit<T, keyof RendererPage>,
): Promise<T> {
  const { page, runScripts } = loaded;
  const baseClose = page.close;
  try {
    const whole = Object.assign(page, extras(page)) as T;
    whole.close = async () => {
      try {
        await baseClose();
      } finally {
        await computer.cleanUp();
      }
    };
    open = { page: whole, dataDir: computer.dataDir, cacheDir: computer.cacheDir };
    await runScripts();
    return whole;
  } catch (error) {
    await baseClose().catch(() => undefined);
    throw error;
  }
}

/** Puts the page's names (`document`, `window`, `HTMLElement`, ...) where renderer code finds them. */
function installPageGlobals(win: Window): () => void {
  const source = win as unknown as Record<string, unknown>;
  const target = globalThis as unknown as Record<string, unknown>;
  const names = new Set<string>();
  for (
    let level: object | null = win;
    level !== null && level !== Object.prototype;
    level = Object.getPrototypeOf(level) as object | null
  ) {
    for (const name of Object.getOwnPropertyNames(level)) names.add(name);
  }
  const undo: (() => void)[] = [];
  const bound = new Map<string, unknown>();
  for (const name of names) {
    if (name === "constructor") continue;
    if (name in target && !PAGE_OVER_NODE.has(name)) continue; // Node's own stays
    const before = Object.getOwnPropertyDescriptor(target, name);
    Object.defineProperty(target, name, {
      configurable: true,
      enumerable: false,
      get: () => {
        const value = source[name];
        // A class is used as it is; a function of the window is called on the window.
        if (typeof value !== "function" || /^[A-Z]/.test(name)) return value;
        if (bound.get(`${name}:from`) !== value) {
          bound.set(`${name}:from`, value);
          bound.set(name, (value as (...args: unknown[]) => unknown).bind(win));
        }
        return bound.get(name);
      },
      set: (value: unknown) => {
        source[name] = value;
      },
    });
    undo.push(() => {
      if (before) Object.defineProperty(target, name, before);
      else Reflect.deleteProperty(target, name);
    });
  }
  return () => {
    for (const step of undo) step();
  };
}

interface LoadedPage {
  page: RendererPage;
  /** Loads the page's scripts; split from building the page so a caller can prepare first. */
  runScripts(): Promise<void>;
}

/**
 * Builds the page for a window the main process opened: the HTML it loaded, the preload its
 * `webPreferences` name, and the module scripts the HTML lists.
 */
async function loadPage(
  browserWindow: StandInBrowserWindow,
  computer: TestComputer,
  prepare?: (win: Window) => void,
): Promise<LoadedPage> {
  if (open) throw new Error("A page is already open: close it before opening another.");
  const bus = electronBus();
  const loaded = browserWindow.loadedUrl;
  if (!loaded) throw new Error("The main process loaded no page into this window.");
  const htmlFile = join(RENDERER_DIR, basename(new URL(loaded).pathname));
  if (!existsSync(htmlFile)) throw new Error(`The window loads ${loaded}, which is not a page.`);
  const preloadPath = browserWindow.options.webPreferences?.preload;
  if (!preloadPath) throw new Error("The window was opened without a preload.");
  const preloadFile = join(PRELOAD_DIR, `${basename(preloadPath).replace(/\.[a-z]+$/, "")}.ts`);
  if (!existsSync(preloadFile)) throw new Error(`No preload source for ${preloadPath}.`);

  const win = new Window({
    url: loaded,
    width: 760,
    height: 800,
    settings: {
      // A handler that throws fails the click that ran it, where the test can see it.
      errorCapture: BrowserErrorCaptureEnum.disabled,
      disableJavaScriptFileLoading: true,
      navigation: { disableMainFrameNavigation: true, disableChildPageNavigation: true },
    },
  });
  const document = win.document;
  document.write(readFileSync(htmlFile, "utf8"));
  const scripts = [...document.querySelectorAll('script[type="module"][src]')].map((script) =>
    join(dirname(htmlFile), script.getAttribute("src") ?? ""),
  );
  // Vite puts a script's imported stylesheet on the page; the same sheet, so that what the
  // page's CSS hides (`.advanced-only`, `.search-miss`) counts as hidden here too.
  for (const script of scripts) {
    for (const match of readFileSync(script, "utf8").matchAll(/^import "(\.[^"]+\.css)";$/gm)) {
      const style = document.createElement("style");
      style.textContent = readFileSync(join(dirname(script), match[1] ?? ""), "utf8").replaceAll(
        ":empty",
        `[${EMPTY_MARK}]`,
      );
      document.head.append(style);
    }
  }

  // happy-dom looks for the style sheets of the page again for every style it works out, and goes
  // through every element for that. The pages keep theirs in the head, so only that is searched:
  // for a test that looks at every page of Settings this was more than half of its work.
  const allElements = document.querySelectorAll.bind(document);
  if (allElements(SHEETS_QUERY).length !== document.head.querySelectorAll(SHEETS_QUERY).length) {
    throw new Error(
      "A style sheet of this page is not in its head; what is shown would be misread.",
    );
  }
  document.querySelectorAll = ((selector: string) =>
    selector === SHEETS_QUERY
      ? document.head.querySelectorAll(selector)
      : allElements(selector)) as typeof document.querySelectorAll;

  // What the renderer listens to and looks up, for tests that check the page's wiring.
  // happy-dom's elements share one `addEventListener`, on the class they all extend.
  // The record is kept on the element itself: happy-dom hands out a form as a proxy, so the
  // object a script listens on and the object a test finds are not always the same one.
  type AddListener = (this: object, type: string, ...rest: unknown[]) => void;
  type Listened = Record<symbol, Set<string> | undefined>;
  let listenerOwner = document.body as unknown as Record<string, unknown>;
  while (!Object.hasOwn(listenerOwner, "addEventListener")) {
    listenerOwner = Object.getPrototypeOf(listenerOwner) as Record<string, unknown>;
  }
  const realAdd = listenerOwner["addEventListener"] as AddListener;
  listenerOwner["addEventListener"] = function (this: object, type: string, ...rest: unknown[]) {
    const holder = this as Listened;
    (holder[LISTENED] ??= new Set<string>()).add(type);
    realAdd.call(this, type, ...rest);
  } satisfies AddListener;
  const unrecordListeners = (): void => {
    listenerOwner["addEventListener"] = realAdd;
  };
  const missingIds: string[] = [];
  const realGetById = document.getElementById.bind(document);
  document.getElementById = ((id: string) => {
    const found = realGetById(id);
    if (!found && !missingIds.includes(id)) missingIds.push(id);
    return found;
  }) as typeof document.getElementById;

  const strayErrors: unknown[] = [];
  const onStray = (reason: unknown): void => {
    strayErrors.push(reason);
  };
  process.on("unhandledRejection", onStray);
  process.on("uncaughtException", onStray);

  const { refusedRequests } = computer;
  let uninstallGlobals: () => void = () => undefined;
  try {
    // What the page's computer has and happy-dom does not (a microphone) goes on first.
    prepare?.(win);
    uninstallGlobals = installPageGlobals(win);
  } catch (error) {
    // Half a page: take back what was put in place, as close() would.
    uninstallGlobals();
    unrecordListeners();
    process.off("unhandledRejection", onStray);
    process.off("uncaughtException", onStray);
    await win.happyDOM.close();
    throw error;
  }
  bus.page = browserWindow.webContents;

  const find = (target: Target): HTMLElement => {
    if (typeof target !== "string") return target as HTMLElement;
    const found = realGetById(target);
    if (!found) throw new Error(`The page has no #${target}.`);
    return found as HTMLElement;
  };
  const describe = (element: Element): string =>
    element.id
      ? `#${element.id}`
      : `<${element.tagName.toLowerCase()}> "${(element.textContent ?? "").trim().slice(0, 40)}"`;

  // happy-dom keeps an element's computed style and selector matches until that element
  // changes, and misses a change to an attribute of something around it
  // (`body[data-advanced="false"] .advanced-only`). Its own cache reset, before each reading.
  const markEmpty = (node: Element): void => {
    // A browser's `:empty`: no element and no text inside (a comment does not count).
    const empty = ![...node.childNodes].some(
      (child) => child.nodeType === 1 || (child.nodeType === 3 && child.textContent !== ""),
    );
    if (empty === node.hasAttribute(EMPTY_MARK)) return;
    if (empty) node.setAttribute(EMPTY_MARK, "");
    else node.removeAttribute(EMPTY_MARK);
  };
  const freshStyle = (node: Element): void => {
    // The element itself, and those before it that a `:empty + .next` rule looks back at.
    for (let each: Element | null = node; each !== null; each = each.previousElementSibling) {
      markEmpty(each);
    }
    const reset = (node as unknown as Record<symbol, (() => void) | undefined>)[
      PropertySymbol.clearCache
    ];
    if (typeof reset !== "function") {
      throw new Error("This happy-dom has no cache reset; isShown() would read stale styles.");
    }
    reset.call(node);
  };

  /** Whether `node` hides itself, leaving aside what it is inside. */
  const shownItself = (node: Element): boolean => {
    if (node.hasAttribute("hidden")) return false;
    if (node.tagName === "DIALOG" && !node.hasAttribute("open")) return false;
    freshStyle(node);
    if (win.getComputedStyle(node as HTMLElement).display === "none") return false;
    // A closed <details> shows its <summary> only.
    const parent = node.parentElement;
    return !(
      parent?.tagName === "DETAILS" &&
      !parent.hasAttribute("open") &&
      node.tagName !== "SUMMARY"
    );
  };

  const isShown = (target: Target): boolean => {
    for (
      let node: Element | null = find(target);
      node !== null;
      node = node.parentElement as Element | null
    ) {
      if (!shownItself(node)) return false;
    }
    return true;
  };

  const shownText = (root: Element): string => {
    if (!isShown(root)) return "";
    const parts: string[] = [];
    // The walk goes into shown elements only, so each element is judged by itself: what it is
    // inside was judged on the way down. Judging every element with isShown() judged all its
    // ancestors again, and the cache reset of each one (up to <html>) made happy-dom work the
    // styles of the whole chain out afresh: the text of Settings' memory section took 2 s
    // here, and a page test ran past 60 s on a busy Windows PC.
    const walk = (node: Element): void => {
      for (const child of node.childNodes) {
        if (child.nodeType === 3) parts.push(child.textContent ?? "");
        else if (child.nodeType === 1) {
          const element = child as unknown as Element;
          if (["SCRIPT", "STYLE", "TEMPLATE"].includes(element.tagName)) continue;
          if (shownItself(element)) walk(element);
        }
      }
    };
    walk(root);
    return parts.join(" ").replace(/\s+/g, " ").trim();
  };

  const listButtons = (root: Element): ListedButton[] =>
    [...root.querySelectorAll("button")].map((element) => ({
      id: element.id,
      text: (element.textContent ?? "").replace(/\s+/g, " ").trim(),
      element: element as HTMLButtonElement,
    }));

  const buttonByLabel = (label: string, root: Element): HTMLButtonElement => {
    const matches = listButtons(root).filter(
      (button) => button.text === label && isShown(button.element),
    );
    if (matches.length !== 1) {
      const all = listButtons(root)
        .filter((button) => isShown(button.element))
        .map((button) => `"${button.text}"`);
      throw new Error(
        `Expected one "${label}" button on screen in ${describe(root)}, found ${matches.length}. On screen: ${all.join(", ") || "none"}.`,
      );
    }
    return (matches[0] as ListedButton).element;
  };

  const usable = (element: HTMLElement, doing: string): void => {
    if (!isShown(element))
      throw new Error(`${describe(element)} is not on screen, so the user cannot ${doing} it.`);
    if ((element as HTMLButtonElement).disabled || element.closest("fieldset[disabled]")) {
      throw new Error(`${describe(element)} is disabled, so the user cannot ${doing} it.`);
    }
  };

  /**
   * A click as his own hand makes it. happy-dom has no `isTrusted`, so the click is marked trusted
   * as it reaches the element, before the page's listeners, the way Chromium marks a real press.
   * Page code cannot do this in Chromium, where `isTrusted` is an unforgeable own property of every
   * event, so the Repair log card's check that a press came from him (R65) holds there.
   */
  const clickByHand = (element: HTMLElement): void => {
    const mark = (event: object): void => {
      Object.defineProperty(event, "isTrusted", { value: true });
    };
    element.addEventListener("click", mark, { capture: true });
    try {
      element.click();
    } finally {
      // happy-dom's removeEventListener finds a capturing listener without being told.
      element.removeEventListener("click", mark);
    }
  };

  const settle = async (ms = 20_000): Promise<void> => {
    const deadline = Date.now() + ms;
    let quietTurns = 0;
    while (quietTurns < 4) {
      await new Promise<void>((done) => setImmediate(done));
      quietTurns = bus.pending.length === 0 ? quietTurns + 1 : 0;
      if (Date.now() > deadline) {
        throw new Error(`Still waiting on the main process for: ${bus.pending.join(", ")}`);
      }
    }
  };

  let closed = false;
  const page: RendererPage = {
    window: win,
    document,
    browserWindow,
    electron: bus,
    refusedRequests,
    missingIds,
    strayErrors,
    byId: <T extends HTMLElement = HTMLElement>(id: string) => find(id) as T,
    input: (id) => find(id) as HTMLInputElement,
    select: (id) => find(id) as HTMLSelectElement,
    textarea: (id) => find(id) as HTMLTextAreaElement,
    buttonById: (id) => find(id) as HTMLButtonElement,
    query: <T extends Element = HTMLElement>(selector: string) => {
      const found = document.querySelector(selector);
      if (!found) throw new Error(`The page has nothing matching ${selector}.`);
      return found as unknown as T;
    },
    queryAll: <T extends Element = HTMLElement>(selector: string) =>
      [...document.querySelectorAll(selector)] as unknown as T[],
    section: (id) => {
      const root = find(id);
      return {
        root,
        text: () => shownText(root),
        buttons: () => listButtons(root),
        button: (label) => buttonByLabel(label, root),
        query: <T extends Element = HTMLElement>(selector: string) => {
          const found = root.querySelector(selector);
          if (!found) throw new Error(`#${id} has nothing matching ${selector}.`);
          return found as unknown as T;
        },
        queryAll: <T extends Element = HTMLElement>(selector: string) =>
          [...root.querySelectorAll(selector)] as unknown as T[],
      };
    },
    button: (label, within) => buttonByLabel(label, within ? find(within) : document.body),
    isShown,
    text: (target) => shownText(find(target)),
    stamp: () => {
      const saved = find("saved");
      return {
        text: saved.textContent ?? "",
        failed: saved.classList.contains("failed"),
        on: saved.classList.contains("on"),
      };
    },
    click: (target) => {
      const element = find(target);
      usable(element, "click");
      clickByHand(element);
    },
    fill: (target, text) => {
      const element = find(target) as HTMLInputElement;
      usable(element, "type in");
      element.focus();
      element.value = text;
      element.dispatchEvent(new win.Event("input", { bubbles: true }));
      element.dispatchEvent(new win.Event("change", { bubbles: true }));
      element.blur();
    },
    setChecked: (target, on) => {
      const element = find(target) as HTMLInputElement;
      if (element.type !== "checkbox") throw new Error(`${describe(element)} is not a checkbox.`);
      if (element.checked === on) return;
      usable(element, "switch");
      clickByHand(element);
    },
    choose: (target, value) => {
      const element = find(target) as HTMLSelectElement;
      usable(element, "choose in");
      if (![...element.options].some((option) => option.value === value)) {
        const offered = [...element.options].map((option) => option.value).join(", ");
        throw new Error(`${describe(element)} does not offer "${value}" (it offers: ${offered}).`);
      }
      element.value = value;
      element.dispatchEvent(new win.Event("input", { bubbles: true }));
      element.dispatchEvent(new win.Event("change", { bubbles: true }));
    },
    press: (target, key) => {
      const element = find(target);
      usable(element, "press a key in");
      element.dispatchEvent(
        new win.KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }),
      );
    },
    fire: (target, type) => {
      find(target).dispatchEvent(new win.Event(type, { bubbles: true, cancelable: true }));
    },
    settle,
    until: async (check, what, ms = 10_000) => {
      const deadline = Date.now() + ms;
      while (!(await check())) {
        if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}.`);
        await new Promise<void>((done) => setTimeout(done, 10));
      }
      await settle();
    },
    calls: (channel) =>
      channel === undefined ? [...bus.calls] : bus.calls.filter((call) => call.channel === channel),
    failNext: (channel, message) => {
      bus.failNext.set(channel, message);
    },
    push: (channel, ...args) => {
      browserWindow.webContents.send(channel, ...args);
    },
    listenersOn: (target) => [
      ...((find(target) as unknown as Record<symbol, Set<string> | undefined>)[LISTENED] ?? []),
    ],
    close: async () => {
      if (closed) return;
      closed = true;
      let stillWaiting: unknown = null;
      try {
        // Let every answered call finish and draw before the page goes away.
        await settle(30_000).catch((error: unknown) => {
          stillWaiting = error;
        });
        await new Promise<void>((done) => setTimeout(done, 20));
      } finally {
        bus.page = null;
        if (open?.page === page) open = null;
        uninstallGlobals();
        unrecordListeners();
        process.off("unhandledRejection", onStray);
        process.off("uncaughtException", onStray);
        await win.happyDOM.close();
      }
      // A call the main process never answered is a fault too, not something to close over.
      if (stillWaiting !== null) throw stillWaiting;
      if (strayErrors.length > 0) {
        const first = strayErrors[0];
        throw new Error(
          `The page left ${strayErrors.length} error(s) nobody handled; the first: ${first instanceof Error ? (first.stack ?? first.message) : String(first)}`,
        );
      }
    },
  };

  return {
    page,
    runScripts: async () => {
      open = { page, dataDir: open?.dataDir ?? null, cacheDir: open?.cacheDir ?? null };
      await import(/* @vite-ignore */ pathToFileURL(preloadFile).href);
      // contextBridge.exposeInMainWorld: the bridge is on the page before its scripts run.
      for (const [name, api] of bus.exposed) {
        (win as unknown as Record<string, unknown>)[name] = api;
      }
      for (const script of scripts) await import(/* @vite-ignore */ pathToFileURL(script).href);
      await settle();
      // The main process hears that the page is up (a tab to show, the window to bring up).
      browserWindow.finishLoad();
      await settle();
    },
  };
}

/**
 * Opens the Settings window on a fresh data folder: the real controller (and the fleet,
 * calendar and MCP handlers `src/main/index.ts` registers beside it) opens the window, and
 * the page it loads is built and run. See the notes at the top of this file.
 */
export async function openSettingsPage(options: SettingsPageOptions = {}): Promise<SettingsPage> {
  const computer = await freshComputer("astra-renderer-settings-");
  const { bus, dataDir, cleanups, cleanUp } = computer;

  try {
    const { ConfigStore } = await import("../../src/core/config.ts");
    const configFile = join(dataDir, "config.json");
    let config = new ConfigStore(configFile);
    // Before the folder goes, and after the daemon: a change nobody waited for is still being saved.
    cleanups.push(() => config.whenSaved());
    await config.load();
    if ((options.install ?? "set-up") === "set-up")
      await config.update({ onboardingComplete: true });
    if (options.hardwareProfile !== false) {
      // Where the real handler reads it: the cache folder, not the data folder.
      const { hardwareProfileFile } = await import("../../src/core/transientDirs.ts");
      await mkdir(dirname(hardwareProfileFile()), { recursive: true, mode: 0o700 });
      await writeFile(
        hardwareProfileFile(),
        JSON.stringify({
          version: 1,
          benchmarkedAt: new Date().toISOString(),
          profile: options.hardwareProfile ?? TEST_HARDWARE,
        }),
        { mode: 0o600 },
      );
    }
    await options.seed?.({ config, dataDir });

    let daemon: AstraDaemon | null = null;
    let lockState: ReturnType<NonNullable<SettingsIpcDeps["encryptionLockState"]>> = null;
    if (options.locked) {
      const { AstraDaemon: Daemon } = await import("../../src/daemon/runtime.ts");
      const { KeyUnavailableError } = await import("../../src/core/encryptedStore.ts");
      const quiet = { dataDirOverride: dataDir, startIpcServer: false, skipBackgroundTimers: true };
      // The start that seals her settings and notes under the key this page will not have.
      const sealing = new Daemon({ ...quiet, config, encryptionPassphrase: HARNESS_PASSPHRASE });
      await sealing.start();
      await sealing.stop();
      // The start the page is opened on: the wrong passphrase, so it is refused. It makes its
      // own settings store, as a start of the app does.
      const refused = new Daemon({ ...quiet, encryptionPassphrase: "not-the-harness-passphrase" });
      cleanups.push(() => refused.stop());
      const why = await refused.start().then(
        () => null,
        (error: unknown) => error,
      );
      if (!(why instanceof KeyUnavailableError)) {
        throw new Error(`The locked start was not refused for its key: ${String(why)}`);
      }
      lockState = {
        locked: true,
        reason: why.reason,
        message: why.message,
        existingCiphertextFiles: [...why.existingCiphertextFiles],
        dataDir: why.dataDir,
      };
      daemon = refused;
      config = refused.getConfigStore();
    } else if (options.daemon) {
      const { AstraDaemon: Daemon } = await import("../../src/daemon/runtime.ts");
      let pushTacticalStatus: ((status: Parameters<SettingsController["sendTacticalStatus"]>[0]) => void) | null = null;
      let pushWindowsAgentStatus: ((status: Parameters<SettingsController["sendWindowsAgentStatus"]>[0]) => void) | null = null;
      const started = new Daemon({
        dataDirOverride: dataDir,
        config,
        encryptionPassphrase: HARNESS_PASSPHRASE,
        startIpcServer: false,
        skipBackgroundTimers: true,
        ...(typeof options.daemon === "object" ? options.daemon : {}),
        uiBridge: {
          ...(typeof options.daemon === "object" ? options.daemon.uiBridge : undefined),
          onTacticalStatusChange: (status) => {
            if (typeof options.daemon === "object") {
              options.daemon.uiBridge?.onTacticalStatusChange?.(status);
            }
            pushTacticalStatus?.(status);
          },
          onWindowsAgentStatusChange: (status) => {
            if (typeof options.daemon === "object") {
              options.daemon.uiBridge?.onWindowsAgentStatusChange?.(status);
            }
            pushWindowsAgentStatus?.(status);
          },
        },
      });
      await started.start();
      cleanups.push(() => started.stop());
      daemon = started;
      (started as unknown as { __bindTacticalPush?: (fn: typeof pushTacticalStatus) => void }).__bindTacticalPush =
        (fn) => {
          pushTacticalStatus = fn;
        };
      (started as unknown as { __bindWindowsAgentPush?: (fn: typeof pushWindowsAgentStatus) => void }).__bindWindowsAgentPush =
        (fn) => {
          pushWindowsAgentStatus = fn;
        };
    }

    const context: SettingsContext = { config, dataDir, daemon };
    const { createSettingsController } = await import("../../src/main/settingsIpc.ts");
    const base = daemon
      ? await daemonBackedDeps(config, daemon)
      : await storesOnlyDeps(config, dataDir);
    const controller = createSettingsController({
      ...base,
      ...(lockState ? { encryptionLockState: () => lockState } : {}),
      ...(await options.deps?.(context)),
    });
    if (daemon) {
      (
        daemon as unknown as {
          __bindTacticalPush?: (
            fn: (status: Parameters<SettingsController["sendTacticalStatus"]>[0]) => void,
          ) => void;
          __bindWindowsAgentPush?: (
            fn: (status: Parameters<SettingsController["sendWindowsAgentStatus"]>[0]) => void,
          ) => void;
        }
      ).__bindTacticalPush?.((status) => controller.sendTacticalStatus(status));
      (
        daemon as unknown as {
          __bindWindowsAgentPush?: (
            fn: (status: Parameters<SettingsController["sendWindowsAgentStatus"]>[0]) => void,
          ) => void;
        }
      ).__bindWindowsAgentPush?.((status) => controller.sendWindowsAgentStatus(status));
      const unsubSync = daemon.onSyncStateChange(() => controller.sendSyncStatus());
      cleanups.push(async () => unsubSync());
    }

    // As src/main/index.ts registers what the Settings window may ask.
    controller.registerSettingsIpc();
    const { registerFleetIpc } = await import("../../src/main/fleetIpc.ts");
    const { registerAgendaIpc } = await import("../../src/main/agendaIpc.ts");
    const { registerMcpIpc } = await import("../../src/main/mcpIpc.ts");
    const shared = {
      config,
      fromSettingsWindow: controller.fromSettingsWindow,
      settingsView: controller.settingsView,
    };
    registerFleetIpc({ ...shared, fleet: () => daemon?.getFleet() ?? null });
    registerAgendaIpc({ ...shared, agenda: () => daemon?.getAgenda() ?? null });
    registerMcpIpc({
      ...shared,
      mcpHub: () => daemon?.getMcpHub() ?? null,
      mcpServersToConnect: async (servers) =>
        daemon ? daemon.mcpServersToConnect(servers) : [...servers],
    });
    const { registerPluginConnectionsIpc } = await import("../../src/main/pluginConnectionsIpc.ts");
    registerPluginConnectionsIpc({
      plugins: () => daemon,
      fromSettingsWindow: controller.fromSettingsWindow,
    });
    const { registerBetaTelemetryIpc } = await import("../../src/main/betaTelemetryIpc.ts");
    registerBetaTelemetryIpc({
      fromTrustedWindow: controller.fromSettingsWindow,
      assertDataUnlocked: (actionLabel) => {
        if (lockState?.locked) {
          throw new Error(
            lockState.reason || `Her encrypted data is locked; unlock it before ${actionLabel}.`,
          );
        }
      },
      signedUpdater: () => null,
      crashHealthStore: () => null,
      interruptionTelemetry: () => daemon?.getInterruptionTelemetry() ?? null,
      crashDumpsDir: () => join(dataDir, "..", "crash-dumps"),
      appVersion: () => "0.0.0-test",
    });
    const { registerMemoryV7Ipc } = await import("../../src/main/memoryV7Ipc.ts");
    registerMemoryV7Ipc({
      config,
      fromSettingsWindow: controller.fromSettingsWindow,
      assertDataUnlocked: (actionLabel) => {
        if (lockState?.locked) {
          throw new Error(
            lockState.reason || `Her encrypted data is locked; unlock it before ${actionLabel}.`,
          );
        }
      },
      isLocked: () => Boolean(lockState?.locked || daemon?.isLocked()),
      getEncryptedStore: () => daemon?.getEncryptedStore() ?? null,
      getMemoryV7Controller: () => daemon?.getMemoryV7() ?? null,
      getDataDir: () => dataDir,
    });
    const { registerProactivityV7Ipc } = await import("../../src/main/proactivityV7Ipc.ts");
    registerProactivityV7Ipc({
      fromSettingsWindow: controller.fromSettingsWindow,
      assertDataUnlocked: (actionLabel) => {
        if (lockState?.locked) {
          throw new Error(
            lockState.reason || `Her encrypted data is locked; unlock it before ${actionLabel}.`,
          );
        }
      },
      isLocked: () => Boolean(lockState?.locked || daemon?.isLocked()),
      getProactivityV7Controller: () => daemon?.getProactivityV7() ?? null,
    });
    await options.beforeLoad?.({ ...context, controller });

    controller.openSettings();
    const browserWindow = bus.windows.at(-1);
    if (!browserWindow) throw new Error("openSettings() opened no window.");
    // The app opens the window with `?tab=companion`, which shows one page at a time.
    if (browserWindow.loadedUrl && options.show !== "one-page") {
      const parsed = new URL(browserWindow.loadedUrl);
      if (parsed.searchParams.get("tab") === "companion") {
        parsed.searchParams.delete("tab");
        browserWindow.loadedUrl = parsed.toString();
      }
    }
    const loaded = await loadPage(browserWindow, computer);
    return await finishOpening<SettingsPage>(loaded, computer, () => ({
      config,
      dataDir,
      controller,
      daemon,
      memory: base.memoryStore(),
      savedConfig: () => settingsOnDisk(dataDir, daemon),
    }));
  } catch (error) {
    await cleanUp();
    throw error;
  }
}

/** Without a daemon: the stores Settings reads and writes, and nothing running behind them. */
async function storesOnlyDeps(config: ConfigStore, dataDir: string): Promise<SettingsIpcDeps> {
  const { MemoryStore } = await import("../../src/core/memory.ts");
  const { TraceKeeper } = await import("../../src/core/trace.ts");
  const memory = new MemoryStore(join(dataDir, "memory.json"));
  await memory.load();
  return {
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
    // What main/index.ts's own versions record (the rest reloads her voice and prompt).
    chooseLanguage: (language) => {
      void config.update({ language });
    },
    chooseVoice: () => undefined,
    setHandsOff: async (off) => {
      await config.update({ handsOff: off });
    },
    forgetConversations: async () => undefined,
    showLearned: (await reportsFor(config, () => memory, null)).showLearned,
    showActions: async () => undefined,
    showSelfCheck: async () => undefined,
    sendToWindow: () => undefined,
    rebuildTrayMenu: () => undefined,
  };
}

/**
 * The pages she writes out for the user (`src/main/reports.ts`, the real one). Only the two
 * that read her own stores are given to Settings: the self-check also asks the web and the
 * graphics card, which a test must not.
 */
async function reportsFor(
  config: ConfigStore,
  memoryStore: SettingsIpcDeps["memoryStore"],
  daemon: AstraDaemon | null,
): Promise<Pick<SettingsIpcDeps, "showLearned" | "showActions">> {
  const { createReports } = await import("../../src/main/reports.ts");
  const { showLearned, showActions } = createReports({
    config,
    engine: () => daemon?.getEngine() ?? null,
    memoryStore,
    archive: () => daemon?.getArchive() ?? null,
    actions: () => daemon?.getActionLog() ?? null,
    learner: () => daemon?.getLearner() ?? null,
    noticeWatch: () => daemon?.getNoticeWatch() ?? null,
    agenda: () => daemon?.getAgenda() ?? null,
    gameWatch: () => daemon?.getGameWatch() ?? null,
    initiative: () => daemon?.getInitiative() ?? null,
    reach: () => daemon?.getReach() ?? null,
    voiceName: () => null,
    speaker: () => null,
    listening: () => false,
    brainAsleepFor: () => null,
    describeBraveUse: () => "",
  });
  return { showLearned, showActions };
}

/**
 * "Forget them all": `forgetConversations` of `src/main/index.ts`, which cannot be imported
 * (it starts the app). Kept word for word the same, so the question it asks is the app's.
 */
async function forgetConversationsOn(
  daemon: AstraDaemon,
  sendToWindow: (channel: string) => void = () => undefined,
): Promise<void> {
  const { dialog } = await import("electron");
  const archive = daemon.getArchive();
  if (!archive) {
    await daemon.forgetPastExchanges();
    return;
  }
  const { response } = await dialog.showMessageBox({
    type: "question",
    buttons: ["Forget them", "Cancel"],
    defaultId: 1,
    cancelId: 1,
    message: `Forget all ${archive.count} past exchanges?`,
    detail: FORGET_CONVERSATIONS_DETAIL,
  });
  if (response !== 0) return;
  // Stops a reply still being written first: it would be put on record again as it ended.
  try {
    await daemon.forgetPastExchanges();
  } finally {
    sendToWindow("chat:forgotten");
  }
}

/** On a daemon: each dependency is the call `src/main/index.ts` makes on its own daemon. */
async function daemonBackedDeps(
  config: ConfigStore,
  daemon: AstraDaemon,
): Promise<SettingsIpcDeps> {
  const { app } = await import("electron");
  return {
    appOrigin: "app://astra-navi",
    config,
    engine: () => daemon.getEngine() ?? null,
    memoryStore: () => daemon.getMemoryStore() ?? null,
    archive: () => daemon.getArchive() ?? null,
    traces: daemon.traces,
    noticeWatch: () => daemon.getNoticeWatch() ?? null,
    initiative: () => daemon.getInitiative() ?? null,
    reach: () => daemon.getReach() ?? null,
    recall: () => daemon.getRecall() ?? null,
    mcpHub: () => daemon.getMcpHub() ?? null,
    board: () => daemon.getMissionBoard() ?? null,
    searchBudget: () => daemon.getSearchBudget() ?? null,
    designedVoices: () => [],
    fullVoiceReady: () => false,
    createVoice: async () => undefined,
    chooseBrain: () => undefined,
    chooseLean: () => undefined,
    chooseLanguage: (language) => {
      void config.update({ language });
    },
    chooseVoice: () => undefined,
    setHandsOff: async (off) => {
      await config.update({ handsOff: off });
      daemon.getTacticalOfficer()?.syncGates();
    },
    forgetConversations: () => forgetConversationsOn(daemon),
    ...(await reportsFor(config, () => daemon.getMemoryStore() ?? null, daemon)),
    showSelfCheck: async () => undefined,
    clearSafeMode: async () => {
      await daemon.getStartupGuard()?.exitSafeMode();
    },
    // She is stopped for good and her data folder frozen before a restore replaces anything
    // in it; this throws, and nothing is replaced, when she cannot be stopped.
    beforeProfileRestore: async () => {
      await daemon
        .getActionLog()
        ?.flush()
        .catch(() => undefined);
      await daemon.quiesceForProfileReplace();
    },
    // As the app does; the stand-in only notes that it was asked to relaunch and exit.
    relaunchAfterRestore: () => {
      app.relaunch();
      app.exit(0);
    },
    allowRecallModel: async () => {
      await daemon.allowRecallModelDownload();
    },
    helperModels: () => daemon.helperModelStatus(),
    allowHelperModel: async (key) => {
      await daemon.allowHelperModelDownload([key]);
    },
    fasterReplies: async (change) =>
      (await daemon.invokeRpc(
        `model.faster.${change?.do ?? "status"}`,
        change ? { id: change.id } : {},
      )) as FasterRepliesView,
    encryptedStore: () => daemon.getEncryptedStore() ?? null,
    onMemoryChanged: () => {
      daemon.getBrain()?.markInstructionsDirty();
    },
    listenersStatus: () => daemon.getListenersStatus(),
    onListenersChanged: async () => {
      await daemon.syncListenersFromConfig();
    },
    tacticalOfficerStatus: () => daemon.getTacticalOfficerStatus(),
    onTacticalOfficerChanged: async () => {
      await daemon.syncTacticalOfficerFromConfig();
    },
    windowsAgentPlatform: () => daemon.getWindowsAgentPlatform(),
    windowsAgentPlatformStatus: () => daemon.getWindowsAgentPlatformStatus(),
    onWindowsAgentPlatformChanged: async () => {
      await daemon.syncWindowsAgentPlatformFromConfig();
    },
    connectorManager: () => daemon.getConnectorManager() ?? null,
    onConnectorsChanged: async () => {
      await daemon.syncConnectorsFromConfig();
    },
    dreamingStatus: () => daemon.getDreamingStatus(),
    onDreamingChanged: () => {
      daemon.syncRoutingAndOfflineFromConfig();
    },
    runDreamingNow: async () => daemon.runDreamingNow(),
    offlineState: () => daemon.getOfflineCoordinator()?.getState() ?? null,
    onOfflineChanged: () => {
      daemon.syncRoutingAndOfflineFromConfig();
    },
    checkConnectivity: async () => {
      const coordinator = daemon.getOfflineCoordinator();
      return coordinator ? coordinator.checkConnectivity({ forceProbe: true }) : null;
    },
    replayOfflineOutbox: async () => {
      const coordinator = daemon.getOfflineCoordinator();
      if (!coordinator) return { replayed: 0, failed: 0, remaining: 0, skippedOffline: false };
      return coordinator.replayOutbox();
    },
    syncStatus: () => daemon.getSyncStatus(),
    syncPairBegin: async () => daemon.getSyncPairing().begin({ requireLocalConfirm: true }),
    syncPairCancel: () => daemon.cancelSyncPairingIfActive(),
    syncPairConfirmIncoming: async (nodeId) => daemon.getSyncPairing().confirmIncoming(nodeId),
    syncPairRejectIncoming: (nodeId) => daemon.getSyncPairing().rejectIncoming(nodeId),
    syncPairJoinStart: async (input) => daemon.getSyncPairing().startJoin(input),
    syncPairJoinConfirm: async (ticket) => daemon.getSyncPairing().confirmJoin(ticket),
    syncPairJoinCancel: (ticket) => daemon.getSyncPairing().cancelJoin(ticket),
    syncRunNow: async () => daemon.runSyncNow(),
    syncUnpairPeer: async (peerId) => daemon.revokeSyncPeer(peerId),
    listSkills: async () => daemon.listSkills(),
    previewMigration: async (input) => daemon.previewMigration(input),
    applyMigration: async (input) => daemon.applyMigration(input),
    safeModeStatus: () => {
      const safe = daemon.getSafeModeStatus();
      return {
        active: safe.safeMode,
        consecutiveCrashes: safe.consecutiveCrashes,
        reason: safe.reason ?? null,
      };
    },
    sendToWindow: () => undefined,
    rebuildTrayMenu: () => undefined,
  };
}

// ---------- her own window ----------

export interface CompanionContext {
  config: ConfigStore;
  dataDir: string;
  daemon: AstraDaemon;
}

export interface CompanionPageOptions {
  /** Options for the real `AstraDaemon` behind the window (a `fetchImpl`, a keyring). */
  daemon?: Partial<AstraDaemonOptions>;
  /** Changes settings or files before anything starts. */
  seed?(context: { config: ConfigStore; dataDir: string }): void | Promise<void>;
  /** Runs once the daemon has started and before the page loads (a scripted model, a route). */
  beforeLoad?(context: CompanionContext): void | Promise<void>;
  /**
   * The character model the main process says is imported. None unless given: the page then
   * shows its "import a model" card, as on a new install.
   */
  model?: { url: string; hash: string };
  /**
   * What the desktop reports under the pointer, for Point-and-Talk: the probes of the real
   * `SpatialContextBinder`. Unset, there is nothing under the pointer. The computer's own
   * pointer and windows are never read.
   */
  pointer?: Pick<
    SpatialContextBinderOptions,
    "getCursorPosition" | "getWindowAt" | "getElementAtPoint"
  >;
  /**
   * The part of her fixed page that her window shows, as `src/main/index.ts` puts it in every
   * `AppState` (Linux crop mode). Unset, `AppState` carries none, as before crop mode.
   */
  stageCrop?: StageCropState;
  /** Her window keeps one size (`AppState.fixedSize`), as on Wayland without the KWin helper. */
  fixedSize?: boolean;
  /** Puts in the page what happy-dom lacks (a working `ResizeObserver`), before its script runs. */
  prepare?(win: Window): void;
  /**
   * The opt-in spoken auto-answer (`voice.talkerReasoner`): a set graphics card, so whether it
   * may run does not depend on the card of the computer running the test, and what runs its
   * tools.
   */
  voice?: Pick<VoiceControllerDeps, "talkerReasonerConfig" | "talkerReasonerExecutor">;
}

/** The page's microphone: what a test makes it hear reaches the page's own capture code. */
export interface StandInMicrophone {
  /** True while the page holds the microphone open. */
  readonly open: boolean;
  /** Mono samples at 16 kHz, as the capture worklet posts them to the page. */
  hear(samples: Float32Array): void;
}

export interface CompanionPage extends RendererPage {
  readonly config: ConfigStore;
  readonly dataDir: string;
  readonly daemon: AstraDaemon;
  /** The main process's real voice controller, with a silent voice. */
  readonly voice: VoiceController;
  readonly microphone: StandInMicrophone;
  /** Webcam status snapshots reported from the companion window over `stage:webcam-status`. */
  readonly webcamStatuses: WebcamPresenceStatus[];
  /** Pushes fresh `app:state` from current config into the companion window. */
  pushAppState(): void;
  /** Pushes a `stage:presence` event into the companion window (optionally overriding fields). */
  pushPresence(overrides?: Partial<Presence>): void;
  /** Pushes a geometry-only active-window direction vector into the companion window. */
  pushActiveWindowDirection(dir: ActiveWindowDirection | null): void;
  /** Pushes purely geometric Window Perching telemetry into the companion window. */
  pushPerchTelemetry(telemetry: PerchTelemetry): void;
  /** Sends `stage:crop`, as main does after a crop change; later `AppState`s carry it too. */
  pushStageCrop(state: StageCropState): void;
  /** Her settings as they are kept on disk now: see `settingsOnDisk`. */
  savedConfig(): Promise<Record<string, unknown>>;
}

/**
 * A microphone and the audio classes the page's capture code asks for, which happy-dom does
 * not have. There are no speakers: a test whose reply would be spoken sets `voice.speak` to
 * "never", or the page's playback fails loudly on the missing parts.
 */
function installMicrophone(win: Window): StandInMicrophone {
  const ports = new Set<{ onmessage: ((event: { data: Float32Array }) => void) | null }>();
  let streams = 0;
  class StandInAudioContext {
    readonly audioWorklet = { addModule: (): Promise<void> => Promise.resolve() };
    createMediaStreamSource(): { connect(): void } {
      return { connect: () => undefined };
    }
    close(): Promise<void> {
      return Promise.resolve();
    }
  }
  class StandInAudioWorkletNode {
    readonly port: { onmessage: ((event: { data: Float32Array }) => void) | null } = {
      onmessage: null,
    };
    constructor() {
      ports.add(this.port);
    }
  }
  const page = win as unknown as Record<string, unknown>;
  page["AudioContext"] = StandInAudioContext;
  page["AudioWorkletNode"] = StandInAudioWorkletNode;
  Object.defineProperty(win.navigator, "mediaDevices", {
    configurable: true,
    value: {
      getUserMedia: (): Promise<unknown> => {
        streams += 1;
        let live = true;
        return Promise.resolve({
          getTracks: () => [
            {
              stop: (): void => {
                if (live) streams -= 1;
                live = false;
              },
            },
          ],
        });
      },
    },
  });
  return {
    get open(): boolean {
      return streams > 0;
    },
    hear: (samples) => {
      if (streams === 0) throw new Error("The page has not opened the microphone.");
      for (const port of ports) port.onmessage?.({ data: samples });
    },
  };
}

/**
 * Opens her own window (`index.html`) on a real `AstraDaemon`: the real handlers of
 * `src/main/desktopIpc.ts` and the real voice controller answer the page, and the daemon tells
 * the window what `src/main/index.ts` has it tell (her events, a changed route, what she is
 * sensing). The glue between them is repeated here from `src/main/index.ts`, which cannot be
 * imported (it starts the app): `appState()` is its function without the model files and
 * the Windows overlay guard.
 *
 * The 3D stage needs a graphics card, so a test file replaces it:
 *
 *   vi.mock("../src/renderer/src/stage.ts", async () =>
 *     (await import("./helpers/stageStandIn.ts")).stageStandIn());
 *
 * Without that line the page runs as it does where 3D cannot start: no stage, her stand-in
 * picture, everything else working.
 */
export async function openCompanionPage(
  options: CompanionPageOptions = {},
): Promise<CompanionPage> {
  const computer = await freshComputer("astra-renderer-companion-");
  const { dataDir, cleanups, cleanUp } = computer;

  try {
    const { ConfigStore } = await import("../../src/core/config.ts");
    const configFile = join(dataDir, "config.json");
    const config = new ConfigStore(configFile);
    cleanups.push(() => config.whenSaved()); // before the folder goes: see `openSettingsPage`
    await config.load();
    await config.update({ onboardingComplete: true });
    await options.seed?.({ config, dataDir });

    // The stage stand-in (tests/helpers/stageStandIn.ts) keeps the stage a page made here; the
    // last page's is forgotten, so a page that makes none is not read as having one.
    Reflect.deleteProperty(globalThis, Symbol.for("astra-navi.test.stage"));

    // As in src/main/index.ts: the window, and what is sent to it.
    let browserWindow: StandInBrowserWindow | null = null;
    let voice: VoiceController | null = null;
    let typedTaken = 0;
    let clickThrough = false;
    let stageCrop = options.stageCrop;
    const sendToWindow = (channel: string, payload?: unknown): void => {
      if (browserWindow && !browserWindow.isDestroyed()) {
        browserWindow.webContents.send(channel, payload);
      }
    };

    const { AstraDaemon: Daemon } = await import("../../src/daemon/runtime.ts");
    const daemon: AstraDaemon = new Daemon({
      dataDirOverride: dataDir,
      config,
      encryptionPassphrase: HARNESS_PASSPHRASE,
      startIpcServer: false,
      skipBackgroundTimers: true,
      ...options.daemon,
      uiBridge: {
        supportsPermissionPrompts: true,
        onRouteChanged: () => {
          queueMicrotask(() => sendToWindow("app:state", appState(false)));
        },
        onBrainEvent: (event) => {
          sendToWindow("brain:event", event);
          voice?.onBrainEvent(event);
        },
        onPresenceChanged: () => {
          queueMicrotask(sendPresence);
        },
        onStageReaction: (event, detail) => sendToWindow("stage:reaction", { event, detail }),
        onVoiceSpeak: (text, from) => voice?.sendVoice({ type: "heard", text, from }),
        onVoiceStopSpeaking: (stopOptions) => voice?.stopSpeaking(stopOptions),
        onAwayStop: () => interruptBrain(),
        ...options.daemon?.uiBridge,
      },
    });

    const { UNOFFICIAL_NOTICE } = await import("../../src/shared/ipc.ts");
    function appState(showNotice: boolean): AppState {
      const modelHash = options.model?.hash ?? null;
      return {
        modelUrl: options.model?.url ?? null,
        modelHash,
        modelFraming: modelHash ? (config.value.avatarFraming[modelHash] ?? null) : null,
        modelCredit: null,
        notice: UNOFFICIAL_NOTICE,
        showNotice,
        autoListen: config.value.voice.alwaysListening,
        fixedSize: options.fixedSize ?? false,
        windowMode: config.value.windowMode,
        lowPowerStage: config.value.lowPowerStage,
        stageFullFrameRate: config.value.stageFullFrameRate,
        webcamPresence: config.value.webcamPresence,
        hologramMode: config.value.hologramMode,
        windowPerching: config.value.windowPerching,
        liveSubtitles: config.value.liveSubtitles.enabled,
        clickThrough,
        inferenceBackend: daemon.getEffectiveInferenceLocality(),
        ...(stageCrop !== undefined ? { stageCrop } : {}),
      };
    }
    const webcamStatuses: WebcamPresenceStatus[] = [];
    function buildPresence(overrides?: Partial<Presence>): Presence {
      const reach = daemon.getReach();
      const activeJobs =
        (daemon.getMissions()?.running ?? 0) +
        (daemon.getResearch()?.busy ? 1 : 0) +
        (daemon
          .getMissionBoard()
          ?.list()
          .filter((mission) => mission.state === "running").length ?? 0) +
        (daemon
          .getAgentQueue()
          ?.listSync()
          .filter((job) => job.state === "running").length ?? 0);
      const basePausedReason = overrides?.webcamPausedReason ?? (config.value.handsOff ? "hands-off" : null);
      const baseVisible = overrides?.visible ?? browserWindow?.isVisible() ?? false;
      const base: Presence = {
        visible: baseVisible,
        asleep: overrides?.asleep ?? false,
        ...(overrides?.asleepFor !== undefined ? { asleepFor: overrides.asleepFor } : {}),
        ...(overrides?.contextTainted !== undefined
          ? { contextTainted: overrides.contextTainted }
          : {}),
        ...(overrides?.attached !== undefined ? { attached: overrides.attached } : {}),
        webcamPausedReason: basePausedReason,
        activeJobs: overrides?.activeJobs ?? activeJobs,
        senses: {
          watching: config.value.sight.watch,
          hearingPc: config.value.hearing.pcAudio,
          liveSubtitles: config.value.liveSubtitles.enabled && !config.value.handsOff,
          webcamPresence: config.value.webcamPresence && basePausedReason === null && baseVisible,
          hologramMode: config.value.hologramMode && basePausedReason === null && baseVisible,
          windowPerching: config.value.windowPerching && basePausedReason === null && baseVisible,
          station: {
            open: reach?.station?.running ?? false,
            paired: reach?.station?.devices().length ?? 0,
          },
          handsOff: config.value.handsOff,
          doNotDisturb: config.value.doNotDisturb,
          waitingForName: config.value.voice.alwaysListening,
          machines: config.value.fleet.machines.map((machine) => machine.name).slice(0, 6),
          hasCalendar: config.value.agenda.calendars.length > 0,
          ...(overrides?.senses ?? {}),
        },
      };
      return base;
    }
    function sendPresence(overrides?: Partial<Presence>): void {
      sendToWindow("stage:presence", buildPresence(overrides));
    }
    function interruptBrain(): void {
      daemon.getBrain()?.interrupt();
      sendToWindow("chat:dropped", typedTaken);
    }

    await daemon.start();
    cleanups.push(() => daemon.stop());

    const { SpatialContextBinder } = await import("../../src/core/spatialBinding.ts");
    const { createVoiceController } = await import("../../src/main/voiceControl.ts");
    const nothingThere = (): Promise<null> => Promise.resolve(null);
    // Given no pointer, the binder asks the desktop itself (xdotool, then X11 from Python):
    // a set spot, with nothing there, keeps it from reading this computer's pointer.
    const pointerOnNothing = (): Promise<SpatialCoordinates> => Promise.resolve({ x: 0, y: 0 });
    const controller = createVoiceController({
      config,
      mainWindow: () => browserWindow as unknown as Electron.BrowserWindow | null,
      brain: () => daemon.getBrain(),
      guidedCoach: () => daemon.getGuidedCoach(),
      spatialBinder: new SpatialContextBinder({
        getCursorPosition: options.pointer?.getCursorPosition ?? pointerOnNothing,
        getWindowAt: options.pointer?.getWindowAt ?? nothingThere,
        getElementAtPoint: options.pointer?.getElementAtPoint ?? nothingThere,
      }),
      ...options.voice,
      sendToWindow,
      interruptBrain,
      rebuildTrayMenu: () => undefined,
      // A voice that makes no sound and loads nothing.
      createBackendOverride: () => ({
        label: "silent test voice",
        supports: () => true,
        warm: async () => undefined,
        synthesize: async () => ({ samples: new Float32Array(160), sampleRate: 16_000 }),
        rest: async () => undefined,
        dispose: async () => undefined,
      }),
    });
    voice = controller;
    cleanups.push(() => controller.dispose());
    await controller.createVoice();

    const { registerDesktopIpc } = await import("../../src/main/desktopIpc.ts");
    registerDesktopIpc({
      config,
      fromMainWindow: (event) =>
        browserWindow !== null &&
        (event.sender as unknown) === (browserWindow.webContents as unknown),
      appState,
      sendPresence,
      resetTyped: () => {
        typedTaken = 0;
      },
      noteTyped: () => {
        typedTaken += 1;
      },
      brain: () => daemon.getBrain(),
      archive: () => daemon.getArchive(),
      agenda: () => daemon.getAgenda(),
      workspaceDir: dataDir,
      privateDirs: [dataDir],
      voice: controller,
      interruptBrain,
      resizeWindow: () => undefined,
      setClickThrough: (on) => {
        clickThrough = on;
        sendToWindow("app:state", appState(false));
      },
      setHandsOff: async (off) => {
        await config.update({ handsOff: off });
        sendPresence();
      },
      onWebcamStatus: (status) => {
        webcamStatuses.push(status);
      },
      openSettings: () => undefined,
      importModel: async () => undefined,
    });
    await options.beforeLoad?.({ config, dataDir, daemon });

    const { BrowserWindow } = (await import("electron")) as unknown as {
      BrowserWindow: new (options: StandInWindowOptions) => StandInBrowserWindow;
    };
    const opened = new BrowserWindow({
      title: "Astra Navi",
      webPreferences: { preload: join(ROOT, "out/preload/index.cjs") },
    });
    browserWindow = opened;
    void opened.loadURL("app://astra-navi/index.html");
    opened.show();

    const microphones: StandInMicrophone[] = [];
    const loaded = await loadPage(opened, computer, (win) => {
      microphones.push(installMicrophone(win));
      options.prepare?.(win);
    });
    const companion = await finishOpening<CompanionPage>(loaded, computer, () => {
      const [microphone] = microphones;
      if (!microphone) throw new Error("The page was built without its microphone.");
      return {
        config,
        dataDir,
        daemon,
        voice: controller,
        microphone,
        webcamStatuses,
        pushAppState: () => sendToWindow("app:state", appState(false)),
        pushPresence: (overrides) => sendPresence(overrides),
        pushActiveWindowDirection: (dir: ActiveWindowDirection | null) =>
          sendToWindow("stage:active-window-dir", dir),
        pushPerchTelemetry: (telemetry: PerchTelemetry) =>
          sendToWindow("stage:perch-telemetry", telemetry),
        pushStageCrop: (state: StageCropState) => {
          stageCrop = state;
          sendToWindow("stage:crop", state);
        },
        savedConfig: () => settingsOnDisk(dataDir, daemon),
      };
    });
    // "app:ready" is followed by what she is sensing. A test that sends its own comes after that.
    await new Promise((resolve) => setTimeout(resolve, 0));
    return companion;
  } catch (error) {
    await cleanUp();
    throw error;
  }
}

// ---------- the Workbench window ----------

export interface WorkbenchPageOptions {
  /** The tab the main process opens the window on; the missions tab unless given. */
  tab?: WorkbenchTab;
  /** Options for the real `AstraDaemon` behind the window (a plugins folder, a sandbox probe). */
  daemon?: Partial<AstraDaemonOptions>;
  /** Changes settings or files before anything starts. */
  seed?(context: { config: ConfigStore; dataDir: string }): void | Promise<void>;
  /** Controller dependencies to replace; import app code inside with `await import`. */
  deps?(context: CompanionContext): Partial<WorkbenchDeps> | Promise<Partial<WorkbenchDeps>>;
}

export interface WorkbenchPage extends RendererPage {
  readonly config: ConfigStore;
  readonly dataDir: string;
  readonly daemon: AstraDaemon;
  readonly controller: WorkbenchController;
  /** The line at the foot of the window that says what the last action did. */
  status(): string;
  /** Her settings as they are kept on disk now: see `settingsOnDisk`. */
  savedConfig(): Promise<Record<string, unknown>>;
}

/**
 * Opens the Workbench window (`workbench.html`: missions, memory, policy, the turn X-ray,
 * audio, avatar, extensions) on a real `AstraDaemon`: the real controller
 * (`createWorkbenchController`) with the dependencies `src/main/index.ts` gives it opens the
 * window, and the page it loads is built and run.
 */
export async function openWorkbenchPage(
  options: WorkbenchPageOptions = {},
): Promise<WorkbenchPage> {
  const computer = await freshComputer("astra-renderer-workbench-");
  const { bus, dataDir, cleanups, cleanUp } = computer;

  try {
    const { ConfigStore } = await import("../../src/core/config.ts");
    const configFile = join(dataDir, "config.json");
    const config = new ConfigStore(configFile);
    cleanups.push(() => config.whenSaved()); // before the folder goes: see `openSettingsPage`
    await config.load();
    await config.update({ onboardingComplete: true });
    await options.seed?.({ config, dataDir });

    const { AstraDaemon: Daemon } = await import("../../src/daemon/runtime.ts");
    const daemon: AstraDaemon = new Daemon({
      dataDirOverride: dataDir,
      config,
      encryptionPassphrase: HARNESS_PASSPHRASE,
      startIpcServer: false,
      skipBackgroundTimers: true,
      ...options.daemon,
    });
    await daemon.start();
    cleanups.push(() => daemon.stop());

    // As src/main/index.ts builds the Workbench controller on its daemon.
    const { createWorkbenchController } = await import("../../src/main/workbenchIpc.ts");
    const controller = createWorkbenchController({
      appOrigin: "app://astra-navi",
      config,
      dataDir: () => dataDir,
      workspaceDir: daemon.getWorkspaceDir(),
      pluginsDir: daemon.getPluginsDir(),
      // Plugin approvals are pinned in the daemon's sealed pin file, beside the MCP tool pins.
      pluginPins: async () => (await daemon.getMcpHub()?.loadedLockfile()) ?? null,
      onPluginsChanged: () => daemon.syncPluginsFromConfig(),
      onVaultChanged: () => daemon.syncRoutingAndOfflineFromConfig(),
      reindexVault: () => daemon.reindexVault(),
      encryptedStore: () => daemon.getEncryptedStore(),
      exclusionPolicy: () => daemon.getMemoryStore()?.getExclusionPolicy() ?? null,
      syncEngine: () => daemon.getSyncEngine(),
      syncBridge: () => daemon.getSyncBridge(),
      ensureSync: () => daemon.ensureSyncSubsystem(),
      board: () => daemon.getMissionBoard(),
      approvalDesk: () => daemon.getApprovalDesk(),
      memoryStore: () => daemon.getMemoryStore(),
      episodic: () => daemon.getEpisodicGraph(),
      orders: () => daemon.getStandingOrders(),
      skills: () => daemon.getCompiledSkills(),
      traces: daemon.traces,
      recall: () => daemon.getRecall(),
      brain: () => daemon.getBrain(),
      visualGrounder: () => daemon.getVisualGrounder(),
      actionTransactionRunner: () => daemon.getActionTransactionRunner(),
      reach: () => daemon.getReach(),
      durableHtn: () => daemon.getDurableHtn(),
      everydayCall: (method, params) => daemon.invokeRpc(method, params),
      ...(await options.deps?.({ config, dataDir, daemon })),
    });
    controller.registerIpc();

    controller.open(options.tab);
    const browserWindow = bus.windows.at(-1);
    if (!browserWindow) throw new Error("open() opened no window.");
    const loaded = await loadPage(browserWindow, computer);
    return await finishOpening<WorkbenchPage>(loaded, computer, (page) => ({
      config,
      dataDir,
      daemon,
      controller,
      status: () => page.byId("wb-status").textContent ?? "",
      savedConfig: () => settingsOnDisk(dataDir, daemon),
    }));
  } catch (error) {
    await cleanUp();
    throw error;
  }
}

/** A form a test submits by pressing its own submit button. */
export function submitButton(form: Element): HTMLButtonElement {
  const button = form.querySelector('button[type="submit"]');
  if (!button) throw new Error(`The form #${form.id} has no submit button.`);
  return button as HTMLButtonElement;
}

/**
 * What Settings asks of `Reach` for "Your other devices", over a real `Station` that listens
 * on 127.0.0.1 only. The app's own `Reach` opens the station on the PC's home-network address
 * and fixed port, which a test must not do; everything behind the switch (the certificate,
 * pairing codes, the sign-in account, the device list) is the real station's. Give it to
 * `openSettingsPage({ deps })` as `reach`, with the daemon's `encryptedStore` as the app's
 * `Reach` gives it: the station then keeps its certificate, devices and account sealed, and
 * nothing readable in `dir`.
 */
export async function loopbackStationReach(options: {
  dir: string;
  encryptedStore?: EncryptedStore | null;
  onResetAsked?(device: PairedDevice): void;
}): Promise<{ reach: SettingsIpcDeps["reach"]; station(): Station | null }> {
  const { Station: StationClass } = await import("../../src/core/station.ts");
  let station: Station | null = null;
  const holder = {
    get station(): Station | null {
      return station;
    },
    setStation: async (on: boolean): Promise<void> => {
      if (!on) {
        const closing = station;
        station = null;
        await closing?.stop();
        return;
      }
      if (station) return;
      const opened = new StationClass({
        dir: options.dir,
        port: 0,
        encryptedStore: options.encryptedStore ?? null,
        onSay: () => true,
        onStop: () => undefined,
        // The least the account takes: a third of a second a sign-in is too long here.
        passwordCost: 1 << 14,
        localAddresses: () => ["127.0.0.1"],
        // A real Station announces itself on the local network; a test must not.
        mdns: false,
        ...(options.onResetAsked ? { onResetAsked: options.onResetAsked } : {}),
      });
      await opened.start();
      station = opened;
    },
    setWatching: async (): Promise<void> => undefined,
    setHearing: (): void => undefined,
  };
  // Only these four members of Reach are asked for by the Settings controller.
  return { reach: () => holder as unknown as Reach, station: () => station };
}

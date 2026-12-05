import { tmpdir } from "node:os";

/**
 * Electron, replaced for a test: the one part of the app the renderer harness
 * (`tests/helpers/rendererHarness.ts`) does not run for real.
 *
 * It keeps Electron's contract between the three sides of a window:
 *
 * - main:     `ipcMain.handle/on` register the real handlers; `new BrowserWindow(...)` records
 *             the options, the URL and the preload the real code asked for.
 * - preload:  `contextBridge.exposeInMainWorld` hands the real bridge object to the page.
 * - renderer: `ipcRenderer.invoke/send/on` reach those handlers, with arguments and results
 *             copied by structured clone and a thrown error reworded the way Electron does
 *             ("Error invoking remote method 'channel': Error: ..."), because the renderer's
 *             own code strips that wording before showing a message.
 *
 * Use it from a test file with one line (it must be in the test file: `vi.mock` is hoisted):
 *
 *   vi.mock("electron", async () => (await import("./helpers/electronStandIn.ts")).electronStandIn());
 *
 * This file imports nothing from `src/`, so the mock factory can load it before any app code.
 * Its state lives on `globalThis`, so it survives `vi.resetModules()`.
 */

export type IpcMainHandler = (event: { sender: StandInWebContents }, ...args: unknown[]) => unknown;
type RendererListener = (event: Record<string, never>, ...args: unknown[]) => void;
type Listener = (...args: unknown[]) => void;

export interface IpcCall {
  kind: "invoke" | "send";
  channel: string;
  args: unknown[];
}

export interface DialogCall {
  kind: "open" | "save" | "message";
  options: Record<string, unknown>;
}

export interface OpenDialogAnswer {
  canceled: boolean;
  filePaths: string[];
}
export interface SaveDialogAnswer {
  canceled: boolean;
  filePath?: string;
}
export interface MessageBoxAnswer {
  response: number;
  checkboxChecked?: boolean;
}

export interface StandInWebContents {
  readonly id: number;
  /** Everything the main process sent to this window, in order. */
  readonly sent: { channel: string; args: unknown[] }[];
  send(channel: string, ...args: unknown[]): void;
  setWindowOpenHandler(handler: unknown): void;
  on(event: string, listener: Listener): StandInWebContents;
  once(event: string, listener: Listener): StandInWebContents;
  isDestroyed(): boolean;
}

export interface StandInWindowOptions {
  title?: string;
  webPreferences?: Record<string, unknown> & { preload?: string };
  [key: string]: unknown;
}

/** What `new BrowserWindow(...)` gives the main process, and what a test can read back. */
export class StandInBrowserWindow {
  readonly options: StandInWindowOptions;
  readonly webContents: StandInWebContents;
  /** The address the main process loaded into the window, if any. */
  loadedUrl: string | null = null;
  shown = false;
  private destroyed = false;
  private readonly listeners = new Map<string, Listener[]>();
  private readonly contentsListeners = new Map<string, Listener[]>();

  constructor(options: StandInWindowOptions = {}) {
    this.options = options;
    const bus = electronBus();
    bus.nextWebContentsId += 1;
    const sent: { channel: string; args: unknown[] }[] = [];
    const contents: StandInWebContents = {
      id: bus.nextWebContentsId,
      sent,
      send: (channel, ...args) => {
        if (this.destroyed) return;
        sent.push({ channel, args });
        deliverToRenderer(contents, channel, args);
      },
      setWindowOpenHandler: () => undefined,
      on: (event, listener) => {
        this.contentsListeners.set(event, [...(this.contentsListeners.get(event) ?? []), listener]);
        return contents;
      },
      once: (event, listener) => contents.on(event, listener),
      isDestroyed: () => this.destroyed,
    };
    this.webContents = contents;
    bus.windows.push(this);
  }

  static getAllWindows(): StandInBrowserWindow[] {
    return electronBus().windows.filter((window) => !window.isDestroyed());
  }

  static fromWebContents(contents: StandInWebContents): StandInBrowserWindow | null {
    return electronBus().windows.find((window) => window.webContents === contents) ?? null;
  }

  isDestroyed(): boolean {
    return this.destroyed;
  }
  removeMenu(): void {}
  setMenu(): void {}
  show(): void {
    this.shown = true;
  }
  hide(): void {
    this.shown = false;
  }
  showInactive(): void {
    this.shown = true;
  }
  focus(): void {}
  isVisible(): boolean {
    return this.shown;
  }
  on(event: string, listener: Listener): this {
    this.listeners.set(event, [...(this.listeners.get(event) ?? []), listener]);
    return this;
  }
  once(event: string, listener: Listener): this {
    return this.on(event, listener);
  }
  loadURL(url: string): Promise<void> {
    this.loadedUrl = url;
    return Promise.resolve();
  }
  loadFile(path: string): Promise<void> {
    this.loadedUrl = path;
    return Promise.resolve();
  }
  /**
   * The page has loaded and its scripts have run: the main process hears "ready-to-show" and
   * "did-finish-load", once (the harness calls this; a window loads one page).
   */
  finishLoad(): void {
    if (this.destroyed) return;
    for (const listener of this.listeners.get("ready-to-show") ?? []) listener();
    this.listeners.delete("ready-to-show");
    for (const listener of this.contentsListeners.get("did-finish-load") ?? []) listener();
    this.contentsListeners.delete("did-finish-load");
  }
  /** Closes the window as the user would: the main process hears "closed". */
  close(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    for (const listener of this.listeners.get("closed") ?? []) listener();
  }
  destroy(): void {
    this.close();
  }
}

export interface ElectronBus {
  invokeHandlers: Map<string, IpcMainHandler>;
  onHandlers: Map<string, IpcMainHandler[]>;
  rendererListeners: Map<string, RendererListener[]>;
  /** What the preload exposed to the page (`contextBridge.exposeInMainWorld`). */
  exposed: Map<string, unknown>;
  windows: StandInBrowserWindow[];
  nextWebContentsId: number;
  /** The window whose page is loaded: the sender of every renderer call. */
  page: StandInWebContents | null;
  /** Every call the renderer made, in order. */
  calls: IpcCall[];
  /** Calls sent on a channel that nothing in this test answers. */
  unanswered: string[];
  /** Channels of the calls and pushes still on their way. `settle()` in the harness waits for none. */
  pending: string[];
  /** Channels whose next `invoke` is to fail with this message instead of running. */
  failNext: Map<string, string>;
  dialog: {
    calls: DialogCall[];
    open: OpenDialogAnswer[];
    save: SaveDialogAnswer[];
    message: MessageBoxAnswer[];
  };
  clipboard: { text: string; writes: string[] };
  shell: { shown: string[]; opened: string[] };
  app: {
    version: string;
    packaged: boolean;
    /** Where `app.getPath(...)` points; the harness sets it to the page's own temp folder. */
    userData: string;
    loginItem: { openAtLogin: boolean };
    relaunched: number;
    exited: number[];
  };
}

const BUS_KEY = Symbol.for("astra-navi.test.electron-stand-in");

function freshBus(): ElectronBus {
  return {
    invokeHandlers: new Map(),
    onHandlers: new Map(),
    rendererListeners: new Map(),
    exposed: new Map(),
    windows: [],
    nextWebContentsId: 100,
    page: null,
    calls: [],
    unanswered: [],
    pending: [],
    failNext: new Map(),
    dialog: { calls: [], open: [], save: [], message: [] },
    clipboard: { text: "", writes: [] },
    shell: { shown: [], opened: [] },
    app: {
      version: "1.0.0-test",
      packaged: false,
      userData: tmpdir(),
      loginItem: { openAtLogin: false },
      relaunched: 0,
      exited: [],
    },
  };
}

/** The one stand-in shared by the main, preload and renderer sides of a test. */
export function electronBus(): ElectronBus {
  const holder = globalThis as unknown as Record<symbol, ElectronBus | undefined>;
  holder[BUS_KEY] ??= freshBus();
  return holder[BUS_KEY];
}

/** Forgets every handler, window, call and scripted answer: a fresh Electron for the next page. */
export function resetElectronBus(): ElectronBus {
  const holder = globalThis as unknown as Record<symbol, ElectronBus | undefined>;
  const fresh = freshBus();
  holder[BUS_KEY] = fresh;
  return fresh;
}

/** As Electron copies what crosses between processes; a value it cannot copy is refused. */
function copyAcross<T>(value: T, what: string): T {
  try {
    return structuredClone(value);
  } catch (error) {
    throw new Error(`An object could not be cloned (${what}).`, { cause: error });
  }
}

/** Notes a call or push as on its way; the returned function notes it as finished. */
function began(bus: ElectronBus, channel: string): () => void {
  bus.pending.push(channel);
  return () => {
    const at = bus.pending.indexOf(channel);
    if (at >= 0) bus.pending.splice(at, 1);
  };
}

function deliverToRenderer(contents: StandInWebContents, channel: string, args: unknown[]): void {
  const bus = electronBus();
  if (bus.page !== contents) return; // no page is loaded in that window
  const copied = copyAcross(args, `sending ${channel} to the window`);
  const done = began(bus, channel);
  // Electron delivers a message after the sender's current turn, never inside it.
  queueMicrotask(() => {
    try {
      for (const listener of bus.rendererListeners.get(channel) ?? []) listener({}, ...copied);
    } finally {
      done();
    }
  });
}

function rendererInvoke(channel: string, args: unknown[]): Promise<unknown> {
  const bus = electronBus();
  const sender = bus.page;
  if (!sender) return Promise.reject(new Error(`No page is loaded to call ${channel} from.`));
  bus.calls.push({ kind: "invoke", channel, args });
  const handler = bus.invokeHandlers.get(channel);
  if (!handler) {
    bus.unanswered.push(channel);
    return Promise.reject(
      new Error(
        `Error invoking remote method '${channel}': Error: No handler registered for '${channel}'`,
      ),
    );
  }
  const done = began(bus, channel);
  return Promise.resolve()
    .then(() => {
      const scripted = bus.failNext.get(channel);
      if (scripted !== undefined) {
        bus.failNext.delete(channel);
        throw new Error(scripted);
      }
      return handler({ sender }, ...copyAcross(args, `calling ${channel}`));
    })
    .then(
      (result) => copyAcross(result, `the answer to ${channel}`),
      (error: unknown) => {
        throw new Error(`Error invoking remote method '${channel}': ${String(error)}`);
      },
    )
    .finally(done);
}

function rendererSend(channel: string, args: unknown[]): void {
  const bus = electronBus();
  const sender = bus.page;
  if (!sender) throw new Error(`No page is loaded to send ${channel} from.`);
  bus.calls.push({ kind: "send", channel, args });
  const handlers = bus.onHandlers.get(channel) ?? [];
  if (handlers.length === 0) {
    bus.unanswered.push(channel);
    return;
  }
  const copied = copyAcross(args, `sending ${channel}`);
  const done = began(bus, channel);
  queueMicrotask(() => {
    try {
      for (const handler of handlers) handler({ sender }, ...copied);
    } finally {
      done();
    }
  });
}

/** The module `vi.mock("electron", ...)` returns. */
export function electronStandIn(): Record<string, unknown> {
  const bus = electronBus;
  return {
    app: {
      get isPackaged(): boolean {
        return bus().app.packaged;
      },
      getVersion: () => bus().app.version,
      getName: () => "Astra Navi Desktop",
      getAppPath: () => process.cwd(),
      getPath: () => bus().app.userData,
      getLoginItemSettings: () => ({ ...bus().app.loginItem }),
      setLoginItemSettings: (settings: { openAtLogin?: boolean }) => {
        bus().app.loginItem.openAtLogin = settings.openAtLogin === true;
      },
      relaunch: () => {
        bus().app.relaunched += 1;
      },
      exit: (code = 0) => {
        bus().app.exited.push(code);
      },
      quit: () => {
        bus().app.exited.push(0);
      },
      on: () => undefined,
      whenReady: () => Promise.resolve(),
    },
    BrowserWindow: StandInBrowserWindow,
    ipcMain: {
      handle: (channel: string, handler: IpcMainHandler) => {
        if (bus().invokeHandlers.has(channel)) {
          // Electron itself refuses this; a second registration is a real fault.
          throw new Error(`Attempted to register a second handler for '${channel}'`);
        }
        bus().invokeHandlers.set(channel, handler);
      },
      on: (channel: string, handler: IpcMainHandler) => {
        bus().onHandlers.set(channel, [...(bus().onHandlers.get(channel) ?? []), handler]);
      },
      removeHandler: (channel: string) => {
        bus().invokeHandlers.delete(channel);
      },
    },
    ipcRenderer: {
      invoke: (channel: string, ...args: unknown[]) => rendererInvoke(channel, args),
      send: (channel: string, ...args: unknown[]) => rendererSend(channel, args),
      on: (channel: string, listener: RendererListener) => {
        const map = bus().rendererListeners;
        map.set(channel, [...(map.get(channel) ?? []), listener]);
      },
      removeListener: (channel: string, listener: RendererListener) => {
        const map = bus().rendererListeners;
        map.set(
          channel,
          (map.get(channel) ?? []).filter((kept) => kept !== listener),
        );
      },
      off: (channel: string, listener: RendererListener) => {
        const map = bus().rendererListeners;
        map.set(
          channel,
          (map.get(channel) ?? []).filter((kept) => kept !== listener),
        );
      },
    },
    contextBridge: {
      exposeInMainWorld: (name: string, api: unknown) => {
        bus().exposed.set(name, api);
      },
    },
    webUtils: {
      getPathForFile: (file: { path?: string }) => file.path ?? "",
    },
    dialog: {
      showOpenDialog: (...given: unknown[]): Promise<OpenDialogAnswer> => {
        bus().dialog.calls.push({ kind: "open", options: dialogOptions(given) });
        return Promise.resolve(bus().dialog.open.shift() ?? { canceled: true, filePaths: [] });
      },
      showSaveDialog: (...given: unknown[]): Promise<SaveDialogAnswer> => {
        bus().dialog.calls.push({ kind: "save", options: dialogOptions(given) });
        return Promise.resolve(bus().dialog.save.shift() ?? { canceled: true });
      },
      showMessageBox: (...given: unknown[]): Promise<MessageBoxAnswer> => {
        bus().dialog.calls.push({ kind: "message", options: dialogOptions(given) });
        // Unscripted, a question is answered with its last button: "Cancel" by convention.
        const options = dialogOptions(given);
        const buttons = Array.isArray(options["buttons"]) ? options["buttons"].length : 1;
        return Promise.resolve(bus().dialog.message.shift() ?? { response: buttons - 1 });
      },
    },
    clipboard: {
      writeText: (text: string) => {
        bus().clipboard.text = text;
        bus().clipboard.writes.push(text);
      },
      readText: () => bus().clipboard.text,
    },
    shell: {
      showItemInFolder: (path: string) => {
        bus().shell.shown.push(path);
      },
      openExternal: (url: string) => {
        bus().shell.opened.push(url);
        return Promise.resolve();
      },
      openPath: (path: string) => {
        bus().shell.opened.push(path);
        return Promise.resolve("");
      },
    },
  };
}

/** A dialog is called as `(options)` or `(window, options)`; either way these are the options. */
function dialogOptions(given: unknown[]): Record<string, unknown> {
  const last = given.at(-1);
  return typeof last === "object" && last !== null ? (last as Record<string, unknown>) : {};
}

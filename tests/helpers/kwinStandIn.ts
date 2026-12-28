/**
 * KWin, stood in for on a private session bus: it holds the name `org.kde.KWin`, serves
 * `/Scripting` (loadScript, start, unloadScript) as KWin does, and runs the very script
 * text her program writes in a sandbox with KWin's scripting globals: `workspace`,
 * `print`, `console` and `callDBus`. Everything a script prints is recorded (in real KWin
 * that is what reaches the journal or KWin's own log), every uncaught error too (KWin logs
 * those), and every `callDBus` it makes is recorded and then really sent from this
 * connection, so the receiver sees it come from the name KWin holds.
 */
import { readFileSync } from "node:fs";
import { createContext, runInContext } from "node:vm";
import {
  BusError,
  DBUS_INTERFACE,
  DBUS_PATH,
  DBUS_SERVICE,
  SessionBus,
} from "../../src/core/sessionBus.ts";

export interface FakeScreen {
  name: string;
  geometry: { x: number; y: number; width: number; height: number };
  workArea?: { x: number; y: number; width: number; height: number };
  devicePixelRatio?: number;
}

export interface FakeWindow {
  internalId: string;
  caption: string;
  resourceClass: string;
  normalWindow?: boolean;
  skipTaskbar?: boolean;
  minimized?: boolean;
  pid?: number;
  fullScreen?: boolean;
  dialog?: boolean;
  maximizeMode?: number;
  keepAbove?: boolean;
  outputName?: string;
  frameGeometry?: { x: number; y: number; width: number; height: number };
  /** Where the client area is; real KWin always has it, so a window without it is the odd one. */
  clientGeometry?: { x: number; y: number; width: number; height: number };
  /** On a virtual desktop that is not showing; otherwise the window is on all of them. */
  onOtherDesktop?: boolean;
  /** Reading its place throws an error that quotes its title, as a failing script might. */
  broken?: boolean;
}

export interface SentCall {
  destination: string;
  path: string;
  iface: string;
  member: string;
  args: string[];
}

/** How the stand-in treats the calls scripts make: send them, hold them until `release`, or drop them. */
export type CallMode = "send" | "hold" | "drop";

/**
 * How long a script's `callDBus` waits for its answer. Real KWin sends it with Qt D-Bus's
 * default, 25 s, and her perch bridge holds a `NextCmd` poll up to 12 s before it answers. KWin
 * runs a script's callback only on an answer, and the perch script sends its next poll from that
 * callback: a shorter wait here would end a poll KWin keeps, and the script would stop polling.
 */
const KWIN_CALL_TIMEOUT_MS = 25_000;

interface Signal {
  connect(handler: (...args: unknown[]) => void): void;
  fire(...args: unknown[]): void;
}

/** A KWin signal. An error thrown by a script's handler is passed to `onError`: KWin logs it. */
function signal(onError: (error: unknown) => void): Signal {
  const handlers: ((...args: unknown[]) => void)[] = [];
  return {
    connect: (handler) => {
      handlers.push(handler);
    },
    fire: (...args) => {
      for (const handler of handlers) {
        try {
          handler(...args);
        } catch (error) {
          onError(error);
        }
      }
    },
  };
}

interface KwinWindow {
  internalId: string;
  caption: string;
  resourceClass: string;
  normalWindow: boolean;
  skipTaskbar: boolean;
  minimized: boolean;
  pid: number;
  fullScreen: boolean;
  dialog: boolean;
  transient: boolean;
  deleted: boolean;
  onAllDesktops: boolean;
  keepAbove: boolean;
  maximizeMode: number;
  desktops: unknown[];
  output: { name: string } | null;
  frameGeometry: { x: number; y: number; width: number; height: number };
  clientGeometry?: { x: number; y: number; width: number; height: number };
  captionChanged: Signal;
  frameGeometryChanged: Signal;
  interactiveMoveResizeStarted: Signal;
  interactiveMoveResizeStepped: Signal;
  interactiveMoveResizeFinished: Signal;
  maximizedChanged: Signal;
  minimizedChanged: Signal;
  fullScreenChanged: Signal;
  outputChanged: Signal;
  closed: Signal;
  setMaximize(horizontal: boolean, vertical: boolean): void;
  closeWindow(): void;
}

export interface KwinStandIn {
  /** Every line a script printed, through `print` or `console`, and every uncaught script error. */
  readonly printed: string[];
  /** Every call a script made with `callDBus`, as it left KWin. */
  readonly sent: SentCall[];
  /**
   * Every sent call that came back with an error, or with no answer in time, as "Member: reason".
   * KWin runs no callback for those, so a failed `NextCmd` is the end of a perch script's polling.
   */
  readonly failedCalls: string[];
  /** The text of every script loaded. */
  readonly scripts: string[];
  /** Names of the scripts loaded and not yet unloaded. */
  loadedNames(): string[];
  mode: CallMode;
  /** Sends the calls held while `mode` was "hold". */
  release(): void;
  /** Makes a window the active one, as KWin does when the user clicks it. */
  activate(id: string): void;
  /** Changes a window's title, as a program does. */
  rename(id: string, caption: string): void;
  /** Moves or resizes a window and fires KWin's geometry signals. */
  moveWindow(
    id: string,
    rect: { x: number; y: number; width: number; height: number },
    options?: { interactive?: boolean; outputName?: string },
  ): void;
  /** Updates global pointer coordinates and fires `workspace.cursorPosChanged`. */
  setCursor(x: number, y: number): void;
  /** Toggles window fullscreen state and fires `fullScreenChanged`. */
  setFullScreen(id: string, fullScreen: boolean): void;
  /** Updates window maximizeMode and fires `maximizedChanged`. */
  setMaximizeMode(id: string, mode: number): void;
  /** Simulates the user dragging a window interactively. */
  setUserDragging(
    id: string,
    dragging: boolean,
    rect?: { x: number; y: number; width: number; height: number },
  ): void;
  /** Adds a newly mapped window and fires `workspace.windowAdded`. */
  addWindow(w: FakeWindow): void;
  /** The windows as scripts see them; what scripts do to them shows here. */
  windows(): readonly KwinWindow[];
  stop(): void;
}

export async function startKwinStandIn(
  address: string,
  initial: readonly FakeWindow[],
  options: {
    activeId?: string;
    mode?: CallMode;
    screens?: readonly FakeScreen[];
    cursorPos?: { x: number; y: number };
    /** Called with each script file's path as KWin is handed it, before it is read. */
    onLoad?: (file: string) => void;
    /** Turns every script down, as KWin does one it cannot load. */
    refuseLoad?: boolean;
  } = {},
): Promise<KwinStandIn> {
  const bus = await SessionBus.open(address);
  const [taken] = await bus.call(DBUS_SERVICE, DBUS_PATH, DBUS_INTERFACE, "RequestName", "su", [
    "org.kde.KWin",
    4, // DBUS_NAME_FLAG_DO_NOT_QUEUE
  ]);
  if (taken !== 1) throw new Error("The KWin stand-in could not take the name org.kde.KWin.");

  const printed: string[] = [];
  const scriptError = (error: unknown): void => {
    // KWin writes an uncaught script error to its log.
    printed.push(`script error: ${error instanceof Error ? error.message : String(error)}`);
  };
  const sent: SentCall[] = [];
  const failedCalls: string[] = [];
  let stopped = false;
  const scripts: string[] = [];
  const held: (() => void)[] = [];
  const loaded = new Map<string, { text: string; started: boolean }>();
  let nextId = 0;

  const screens = (
    options.screens && options.screens.length > 0
      ? options.screens
      : [
          {
            name: "DP-1",
            geometry: { x: 0, y: 0, width: 1920, height: 1080 },
            workArea: { x: 0, y: 0, width: 1920, height: 1040 },
            devicePixelRatio: 1,
          },
        ]
  ).map((s) => ({
    name: s.name,
    geometry: { ...s.geometry },
    workArea: s.workArea ? { ...s.workArea } : { ...s.geometry },
    devicePixelRatio: s.devicePixelRatio ?? 1,
  }));

  const windows: KwinWindow[] = initial.map((w) => {
    const made = makeWindow(w);
    if (w.broken) {
      Object.defineProperty(made, "frameGeometry", {
        get: () => {
          throw new Error(`cannot place "${made.caption}"`);
        },
      });
    }
    return made;
  });

  let cursorPos = options.cursorPos ? { ...options.cursorPos } : { x: 400, y: 400 };
  const cursorPosChanged = signal(scriptError);
  const windowAdded = signal(scriptError);
  const screensChanged = signal(scriptError);
  const virtualScreenSizeChanged = signal(scriptError);

  function makeWindow(w: FakeWindow): KwinWindow {
    const geomChanged = signal(scriptError);
    let rect = w.frameGeometry ? { ...w.frameGeometry } : { x: 0, y: 0, width: 800, height: 600 };
    const win: KwinWindow = {
      internalId: w.internalId,
      caption: w.caption,
      resourceClass: w.resourceClass,
      normalWindow: w.normalWindow ?? true,
      skipTaskbar: w.skipTaskbar ?? false,
      minimized: w.minimized ?? false,
      pid: w.pid ?? 1000,
      fullScreen: w.fullScreen ?? false,
      dialog: w.dialog ?? false,
      transient: false,
      deleted: false,
      onAllDesktops: w.onOtherDesktop !== true,
      keepAbove: w.keepAbove ?? false,
      maximizeMode: w.maximizeMode ?? 0,
      desktops: w.onOtherDesktop ? [{ id: "desktop-2" }] : [],
      output: { name: w.outputName ?? screens[0]?.name ?? "DP-1" },
      get frameGeometry() {
        return rect;
      },
      set frameGeometry(next: { x: number; y: number; width: number; height: number }) {
        const prev = rect;
        rect = {
          x: Math.round(next.x),
          y: Math.round(next.y),
          width: Math.round(next.width),
          height: Math.round(next.height),
        };
        geomChanged.fire(prev);
      },
      ...(w.clientGeometry ? { clientGeometry: { ...w.clientGeometry } } : {}),
      captionChanged: signal(scriptError),
      frameGeometryChanged: geomChanged,
      interactiveMoveResizeStarted: signal(scriptError),
      interactiveMoveResizeStepped: signal(scriptError),
      interactiveMoveResizeFinished: signal(scriptError),
      maximizedChanged: signal(scriptError),
      minimizedChanged: signal(scriptError),
      fullScreenChanged: signal(scriptError),
      outputChanged: signal(scriptError),
      closed: signal(scriptError),
      setMaximize: () => undefined,
      closeWindow(this: KwinWindow) {
        this.deleted = true;
        const at = windows.indexOf(this);
        if (at !== -1) windows.splice(at, 1);
        this.closed.fire();
      },
    };
    return win;
  }
  const windowActivated = signal(scriptError);
  let active: KwinWindow | null =
    windows.find((w) => w.internalId === options.activeId) ?? windows[0] ?? null;

  const virtualWidth = Math.max(1920, ...screens.map((s) => s.geometry.x + s.geometry.width));
  const virtualHeight = Math.max(1080, ...screens.map((s) => s.geometry.y + s.geometry.height));

  const workspace = {
    windowList: () => windows,
    get activeWindow() {
      return active;
    },
    set activeWindow(w: KwinWindow | null) {
      active = w;
    },
    get stackingOrder() {
      return windows;
    },
    get cursorPos() {
      return cursorPos;
    },
    get screens() {
      return screens;
    },
    clientArea: (_area: number, screenOrWin: unknown, desktop?: unknown) => {
      const matched = screens.find((s) => s === screenOrWin);
      if (matched) {
        // Real KWin 6 requires the 3-argument overload (area, screen, desktop).
        if (desktop === undefined) {
          throw new TypeError(
            "Passing incompatible arguments to C++ functions from JavaScript is not allowed.",
          );
        }
        return { ...matched.workArea };
      }
      return { ...(screens[0]?.workArea ?? { x: 0, y: 0, width: 1920, height: 1040 }) };
    },
    virtualScreenSize: { width: virtualWidth, height: virtualHeight },
    currentDesktop: { id: "desktop-1" },
    windowActivated,
    windowAdded,
    cursorPosChanged,
    screensChanged,
    virtualScreenSizeChanged,
  };

  const record = (line: string): void => {
    printed.push(line);
  };
  const say = (...args: unknown[]): void => record(args.map((arg) => String(arg)).join(" "));

  const standIn: KwinStandIn = {
    printed,
    sent,
    failedCalls,
    scripts,
    mode: options.mode ?? "send",
    loadedNames: () => [...loaded.keys()],
    release: () => {
      for (const send of held.splice(0)) send();
    },
    activate: (id) => {
      const w = windows.find((candidate) => candidate.internalId === id) ?? null;
      active = w;
      windowActivated.fire(w);
    },
    rename: (id, caption) => {
      const w = windows.find((candidate) => candidate.internalId === id);
      if (!w) return;
      w.caption = caption;
      w.captionChanged.fire();
    },
    moveWindow: (id, rect, moveOpts) => {
      const w = windows.find((candidate) => candidate.internalId === id);
      if (!w) return;
      if (moveOpts?.outputName && w.output?.name !== moveOpts.outputName) {
        w.output = { name: moveOpts.outputName };
        w.outputChanged.fire();
      }
      w.frameGeometry = { ...rect };
      if (moveOpts?.interactive) {
        w.interactiveMoveResizeStepped.fire(w, rect);
      }
    },
    setCursor: (x, y) => {
      cursorPos = { x, y };
      cursorPosChanged.fire();
    },
    setFullScreen: (id, fullScreen) => {
      const w = windows.find((candidate) => candidate.internalId === id);
      if (!w) return;
      w.fullScreen = fullScreen;
      w.fullScreenChanged.fire();
    },
    setMaximizeMode: (id, mode) => {
      const w = windows.find((candidate) => candidate.internalId === id);
      if (!w) return;
      w.maximizeMode = mode;
      w.maximizedChanged.fire();
    },
    setUserDragging: (id, dragging, rect) => {
      const w = windows.find((candidate) => candidate.internalId === id);
      if (!w) return;
      if (dragging) {
        w.interactiveMoveResizeStarted.fire();
        if (rect) {
          w.frameGeometry = { ...rect };
          w.interactiveMoveResizeStepped.fire(w, rect);
        }
      } else {
        if (rect) {
          w.frameGeometry = { ...rect };
        }
        w.interactiveMoveResizeFinished.fire();
      }
    },
    addWindow: (fake) => {
      const made = makeWindow(fake);
      windows.push(made);
      windowAdded.fire(made);
    },
    windows: () => windows,
    stop: () => {
      stopped = true;
      bus.close();
    },
  };

  const callDBus = (
    destination: string,
    path: string,
    iface: string,
    member: string,
    ...args: unknown[]
  ): void => {
    // Real KWin passes a script's numbers and objects on as other D-Bus types; her side
    // takes strings only, so anything else here is a script bug, and is made loud.
    if (args.some((arg) => typeof arg !== "string" && typeof arg !== "function")) {
      throw new TypeError("The stand-in passes strings only.");
    }
    const callback = args.find(
      (arg): arg is (...replyArgs: unknown[]) => void => typeof arg === "function",
    );
    const values = args.filter((arg): arg is string => typeof arg === "string");
    sent.push({ destination, path, iface, member, args: values });
    const send = (): void => {
      void bus
        .call(destination, path, iface, member, "s".repeat(values.length), values, {
          timeoutMs: KWIN_CALL_TIMEOUT_MS,
        })
        .then((reply) => {
          if (!callback) return;
          try {
            callback(...reply);
          } catch (error) {
            scriptError(error);
          }
        })
        .catch((error: unknown) => {
          // Calls cut off by stopping the stand-in are not failures of the script's.
          if (stopped) return;
          failedCalls.push(`${member}: ${error instanceof Error ? error.message : String(error)}`);
        });
    };
    if (standIn.mode === "send") send();
    else if (standIn.mode === "hold") held.push(send);
  };

  const sandbox = createContext({
    workspace,
    print: say,
    console: { log: say, info: say, warn: say, error: say, debug: say },
    callDBus,
    KWin: { PlacementArea: 0, WorkArea: 7 },
  });

  bus.serve("/Scripting", (call) => {
    if (call.interface !== "org.kde.kwin.Scripting") {
      throw new BusError("org.freedesktop.DBus.Error.UnknownInterface", "");
    }
    if (call.member === "loadScript") {
      const [file, name] = call.body.map(String);
      if (options.refuseLoad || !file || !name || loaded.has(name)) {
        return { signature: "i", body: [-1] };
      }
      options.onLoad?.(file);
      const text = readFileSync(file, "utf8");
      scripts.push(text);
      loaded.set(name, { text, started: false });
      return { signature: "i", body: [nextId++] };
    }
    if (call.member === "start") {
      for (const [name, script] of loaded) {
        if (script.started) continue;
        script.started = true;
        try {
          runInContext(script.text, sandbox, { filename: name, timeout: 2000 });
        } catch (error) {
          // KWin writes an uncaught script error to its log.
          record(`script error: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
      return undefined;
    }
    if (call.member === "unloadScript") {
      return { signature: "b", body: [loaded.delete(String(call.body[0]))] };
    }
    throw new BusError("org.freedesktop.DBus.Error.UnknownMethod", "");
  });

  return standIn;
}

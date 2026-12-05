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
  frameGeometry?: { x: number; y: number; width: number; height: number };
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
  desktops: unknown[];
  frameGeometry: { x: number; y: number; width: number; height: number };
  captionChanged: Signal;
  setMaximize(horizontal: boolean, vertical: boolean): void;
  closeWindow(): void;
}

export interface KwinStandIn {
  /** Every line a script printed, through `print` or `console`, and every uncaught script error. */
  readonly printed: string[];
  /** Every call a script made with `callDBus`, as it left KWin. */
  readonly sent: SentCall[];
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
  const scripts: string[] = [];
  const held: (() => void)[] = [];
  const loaded = new Map<string, { text: string; started: boolean }>();
  let nextId = 0;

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
  function makeWindow(w: FakeWindow): KwinWindow {
    return {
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
      onAllDesktops: true,
      desktops: [],
      frameGeometry: w.frameGeometry ?? { x: 0, y: 0, width: 800, height: 600 },
      captionChanged: signal(scriptError),
      setMaximize: () => undefined,
      closeWindow(this: KwinWindow) {
        const at = windows.indexOf(this);
        if (at !== -1) windows.splice(at, 1);
      },
    };
  }
  const windowActivated = signal(scriptError);
  let active: KwinWindow | null =
    windows.find((w) => w.internalId === options.activeId) ?? windows[0] ?? null;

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
    virtualScreenSize: { width: 1920, height: 1080 },
    currentDesktop: {},
    windowActivated,
  };

  const record = (line: string): void => {
    printed.push(line);
  };
  const say = (...args: unknown[]): void => record(args.map((arg) => String(arg)).join(" "));

  const standIn: KwinStandIn = {
    printed,
    sent,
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
    windows: () => windows,
    stop: () => bus.close(),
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
    const values = args.filter((arg): arg is string => typeof arg === "string");
    sent.push({ destination, path, iface, member, args: values });
    const send = (): void => {
      void bus
        .call(destination, path, iface, member, "s".repeat(values.length), values)
        .catch(() => undefined);
    };
    if (standIn.mode === "send") send();
    else if (standIn.mode === "hold") held.push(send);
  };

  const sandbox = createContext({
    workspace,
    print: say,
    console: { log: say, info: say, warn: say, error: say, debug: say },
    callDBus,
    KWin: {},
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

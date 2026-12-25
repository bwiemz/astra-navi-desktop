import { execFile, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { assertAntiCheatBoundary, type AntiCheatBoundaryGuard } from "./antiCheatGuard.ts";
import type { PlatformAdapter } from "./platform/adapter.ts";
import {
  CANONICAL_BANKING_WINDOW_TITLE_RE,
  CANONICAL_PRIVATE_APP_NAME_WORDS,
  CANONICAL_PRIVATE_APPS,
  CANONICAL_SENSITIVE_WINDOW_TITLE_RE,
  isBankingWindowTitle,
  isPrivateAppName,
  isPrivateWindowTitle,
} from "./privacyDefaults.ts";
import {
  BusError,
  DBUS_INTERFACE,
  DBUS_PATH,
  DBUS_SERVICE,
  openSessionBus,
  type SessionBus,
} from "./sessionBus.ts";
import { isSurelyAbove } from "./windowStacking.ts";

/**
 * Working the desktop directly: its windows, what is playing, the volume, the
 * clipboard, the lock screen. Each goes through the desktop's own published interface
 * (KWin, Hyprland, Sway, X11 EWMH, AT-SPI2, MPRIS, PipeWire, Klipper, logind),
 * started with fixed arguments and no shell.
 */

export type DesktopRunner = (
  program: string,
  args: readonly string[],
  timeoutMs?: number,
  stdinText?: string,
) => Promise<string>;

export type LinuxWindowBackend = "kwin" | "hyprland" | "sway" | "x11" | "wayland-atspi";

export interface DesktopQueryOptions {
  env?: NodeJS.ProcessEnv;
  runner?: DesktopRunner;
  antiCheatGuard?: AntiCheatBoundaryGuard;
  targetWindow?: { app?: string; title?: string };
}

const X11_ID_RE = /^0x[0-9a-fA-F]+$/;
const SWAY_CON_ID_RE = /^\d+$/;

export function run(
  program: string,
  args: readonly string[],
  timeoutMs = 6000,
  stdinText?: string,
  signal?: AbortSignal,
): Promise<string> {
  if (signal?.aborted) return Promise.reject(new Error(`Not run: "${program}" was stopped.`));
  return new Promise((resolve, reject) => {
    const child = execFile(
      program,
      args,
      {
        timeout: timeoutMs,
        encoding: "utf8",
        maxBuffer: 2 * 1024 * 1024,
        ...(signal ? { signal } : {}),
      },
      (error, stdout) => {
        if (!error) return resolve(stdout);
        const missing = (error as NodeJS.ErrnoException).code === "ENOENT";
        const fail = (): void =>
          reject(
            new Error(
              missing
                ? `This needs "${program}", which is not installed.`
                : (error.message.split("\n")[0] ?? "failed"),
            ),
          );
        if (signal?.aborted) afterStopped(child, fail);
        else fail();
      },
    );
    if (stdinText !== undefined && child.stdin) {
      child.stdin.end(stdinText);
    }
  });
}

/**
 * Calls `settle` once a stopped command's process has gone, so whoever waits on the command
 * then leaves nothing running: the stop itself is reported as soon as the kill is sent. One
 * that never started, or has already exited, settles at once; one still there 2 s after the
 * stop (it ignored the kill) is killed outright, and settles once gone (or 500 ms later).
 */
export function afterStopped(child: ChildProcess, settle: () => void): void {
  if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) {
    settle();
    return;
  }
  let settled = false;
  const finish = (): void => {
    if (settled) return;
    settled = true;
    clearTimeout(outright);
    settle();
  };
  const outright = setTimeout(() => {
    child.kill("SIGKILL");
    // Waited for briefly as well: one stuck in the kernel may not go even then.
    setTimeout(finish, 500).unref();
  }, 2_000);
  outright.unref();
  child.once("exit", finish);
}

/**
 * The commands of this file, stopped once `signal` aborts: one still running then is ended, and
 * one asked for after is not started. For whoever puts her away and must leave nothing running.
 */
export function runUntil(signal: AbortSignal): DesktopRunner {
  return (program, args, timeoutMs, stdinText) => run(program, args, timeoutMs, stdinText, signal);
}

/**
 * With AI_CHAN_REHEARSE_DESKTOP set, nothing here changes the desktop: each action
 * reports what it would have done. For trying her out while someone is using the PC.
 */
export function rehearsing(): boolean {
  return Boolean(process.env["AI_CHAN_REHEARSE_DESKTOP"]);
}

// ---------- windows ----------

export interface DesktopWindow {
  id: string;
  title: string;
  /** The program it belongs to, as the desktop names it ("firefox", "org.kde.dolphin"). */
  app: string;
  active: boolean;
  /** Not on the screen: minimized, or, with `otherWorkspace`, on a workspace that is not showing. */
  minimized: boolean;
  /** Open on a workspace (virtual desktop) that is not showing now. Always `minimized` as well. */
  otherWorkspace?: true;
}

export type WindowAction = "focus" | "minimize" | "maximize" | "close";

const KWIN_UNAVAILABLE =
  "Window listing and management currently require KDE Plasma (KWin) on Linux; unavailable on this desktop session.";

export function mapKwinError(error: unknown): Error {
  const message = error instanceof Error ? error.message : String(error);
  if (
    /org\.kde\.KWin/i.test(message) ||
    /ServiceUnknown/i.test(message) ||
    /was not provided by any \.service files/i.test(message) ||
    /This needs "dbus-send", which is not installed/i.test(message)
  ) {
    return new Error(KWIN_UNAVAILABLE);
  }
  return error instanceof Error ? error : new Error(message);
}

function isKwinUnavailableError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return (
    /org\.kde\.KWin/i.test(message) ||
    /ServiceUnknown/i.test(message) ||
    /was not provided by any \.service files/i.test(message) ||
    /require KDE Plasma \(KWin\)/i.test(message) ||
    /This needs "dbus-send", which is not installed/i.test(message)
  );
}

/** Classifies which Linux window backend should handle desktop queries for the current session. */
export function detectLinuxWindowBackend(
  env: NodeJS.ProcessEnv = process.env,
): LinuxWindowBackend {
  if (env["HYPRLAND_INSTANCE_SIGNATURE"]) {
    return "hyprland";
  }
  if (env["SWAYSOCK"]) {
    return "sway";
  }
  const desktop = (env["XDG_CURRENT_DESKTOP"] ?? env["DESKTOP_SESSION"] ?? "").toUpperCase();
  const sessionType = (env["XDG_SESSION_TYPE"] ?? "").trim().toLowerCase();
  if (desktop.includes("KDE") || desktop.includes("PLASMA")) {
    return "kwin";
  }
  if (sessionType === "x11" || (!env["WAYLAND_DISPLAY"] && Boolean(env["DISPLAY"]))) {
    return "x11";
  }
  return "wayland-atspi";
}

function fallbackAfterKwin(env: NodeJS.ProcessEnv = process.env): Exclude<LinuxWindowBackend, "kwin"> {
  const sessionType = (env["XDG_SESSION_TYPE"] ?? "").trim().toLowerCase();
  if (sessionType === "x11" || (!env["WAYLAND_DISPLAY"] && Boolean(env["DISPLAY"]))) {
    return "x11";
  }
  return "wayland-atspi";
}

const KWIN_SERVICE = "org.kde.KWin";
const ANSWER_INTERFACE = "app.astranavi.WindowAnswer";
const ANSWER_PATH = "/app/astranavi/WindowAnswer";
/** How long KWin has to run a script and answer. */
const KWIN_ANSWER_MS = 3000;

/**
 * The title a private window is given inside the window manager, before anything about it
 * leaves: its own title never does. Every private-window check reads this one as private
 * (`tests/kwinWindowChannel.test.ts` holds them to it).
 */
export const PRIVATE_WINDOW_TITLE = "Private window";

/** JSON that is plain ASCII, so a script's file encoding can never change what it says. */
function asciiJson(value: unknown): string {
  return JSON.stringify(value).replace(
    /[^ -~]/g,
    (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );
}

/**
 * For a KWin script: `shownTitle(w, most)`, a window's title, or `PRIVATE_WINDOW_TITLE` for
 * a private one, judged inside KWin from the same lists as `isPrivate` in watch.ts (password
 * managers and other private programs by name; private browsing, sign-in and banking by
 * title, as written and percent-decoded). Her own check still runs on whatever arrives,
 * with the user's own skip list and exclusions, which KWin is not given.
 */
export const KWIN_PRIVACY_FILTER = `
  var PRIVATE_APPS = ${asciiJson(CANONICAL_PRIVATE_APPS.map((app) => app.toLowerCase()))};
  var PRIVATE_APP_WORDS = ${asciiJson(CANONICAL_PRIVATE_APP_NAME_WORDS)};
  var PRIVATE_TITLE = new RegExp(${asciiJson(CANONICAL_SENSITIVE_WINDOW_TITLE_RE.source)}, "i");
  var BANKING_TITLE = new RegExp(${asciiJson(CANONICAL_BANKING_WINDOW_TITLE_RE.source)}, "i");
  function privateWindow(app, title) {
    var lower = app.toLowerCase();
    for (var i = 0; i < PRIVATE_APPS.length; i++) {
      if (lower.indexOf(PRIVATE_APPS[i]) !== -1) return true;
    }
    var words = app.replace(/([a-z0-9])([A-Z])/g, "$1 $2").toLowerCase().split(/[^a-z0-9]+/);
    for (var j = 0; j < PRIVATE_APP_WORDS.length; j++) {
      if (words.indexOf(PRIVATE_APP_WORDS[j]) !== -1) return true;
    }
    var plain = decoded(title);
    return PRIVATE_TITLE.test(title) || BANKING_TITLE.test(title) ||
      PRIVATE_TITLE.test(plain) || BANKING_TITLE.test(plain);
  }
  // Percent escapes undone as privacyDefaults.ts undoes them: run by run, a byte at a time
  // where a run is not valid UTF-8, again and again until nothing changes.
  function decodedOnce(text) {
    return text.replace(/(?:%[0-9A-Fa-f]{2})+/g, function (run) {
      try { return decodeURIComponent(run); } catch (e) {
        return run.replace(/%[0-9A-Fa-f]{2}/g, function (one) {
          try { return decodeURIComponent(one); } catch (e2) { return one; }
        });
      }
    });
  }
  function decoded(text) {
    var current = text;
    for (var pass = 0; pass < 64; pass++) {
      var next = decodedOnce(current);
      if (next === current) break;
      current = next;
    }
    return current;
  }
  function shownTitle(w, most) {
    var title = String(w.caption);
    return privateWindow(String(w.resourceClass), title) ? ${asciiJson(PRIVATE_WINDOW_TITLE)} : title.slice(0, most);
  }
`;

/**
 * A script for KWin that hands its answer to `answer(value)`. The answer goes over the
 * session bus straight to the one connection of hers that asked: the script prints
 * nothing, and an error inside it is reported without its text, which could quote a window.
 */
export function kwinQueryScript(
  body: string,
  to: { bus: string; path: string; mark: string },
): string {
  const target = `${asciiJson(to.bus)}, ${asciiJson(to.path)}, ${asciiJson(ANSWER_INTERFACE)}`;
  return `(function () {
  var MARK = ${asciiJson(to.mark)};
  function answer(value) {
    callDBus(${target}, "Answer", MARK, JSON.stringify(value));
  }
${KWIN_PRIVACY_FILTER}
  try {
${body}
  } catch (e) {
    callDBus(${target}, "Failed", MARK);
  }
})();
`;
}

function within<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    promise,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(message)), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

/**
 * Asks KWin a question by handing it a small script. KWin runs it and the script calls
 * back over the session bus to an object this one connection of hers serves for the
 * moment, so the answer is never written anywhere: not to the journal, not to KWin's own
 * log, not to a file. Only a call from the bus name KWin holds, carrying the random mark
 * of this question, is taken; no answer in time is an error, never a guess.
 */
async function askKwin(scriptDir: string, body: string, env: NodeJS.ProcessEnv): Promise<unknown> {
  let bus: SessionBus;
  try {
    bus = await openSessionBus(env);
  } catch (error) {
    throw new Error(KWIN_UNAVAILABLE, { cause: error });
  }
  const mark = `AICHAN${randomBytes(8).toString("hex")}`;
  const name = `ai-chan-task-${mark.toLowerCase()}`;
  const file = join(scriptDir, `${name}.js`);
  const path = `${ANSWER_PATH}/${mark}`;
  const scripting = (method: string, signature = "", args: string[] = []) =>
    bus.call(KWIN_SERVICE, "/Scripting", "org.kde.kwin.Scripting", method, signature, args);
  let handedOver = false;
  try {
    const [owner] = await bus.call(DBUS_SERVICE, DBUS_PATH, DBUS_INTERFACE, "GetNameOwner", "s", [
      KWIN_SERVICE,
    ]);
    const kwin = String(owner);
    const answered = new Promise<string>((resolve, reject) => {
      bus.serve(path, (call) => {
        if (call.sender !== kwin || call.interface !== ANSWER_INTERFACE || call.body[0] !== mark) {
          throw new BusError("org.freedesktop.DBus.Error.AccessDenied", "");
        }
        if (call.member === "Answer" && call.signature === "ss") {
          resolve(String(call.body[1]));
        } else if (call.member === "Failed" && call.signature === "s") {
          reject(new Error("The window manager could not answer."));
        } else {
          throw new BusError("org.freedesktop.DBus.Error.UnknownMethod", "");
        }
        return undefined;
      });
    });
    // Left unread when something before the wait fails; that failure is the one reported.
    answered.catch(() => undefined);
    await mkdir(scriptDir, { recursive: true, mode: 0o700 });
    await writeFile(file, kwinQueryScript(body, { bus: bus.uniqueName, path, mark }), {
      mode: 0o600,
    });
    handedOver = true;
    const [id] = await scripting("loadScript", "ss", [file, name]);
    if (typeof id !== "number" || id < 0) {
      throw new Error("The window manager would not take the request.");
    }
    await scripting("start");
    const text = await within(answered, KWIN_ANSWER_MS, "The window manager did not answer.");
    try {
      return JSON.parse(text) as unknown;
    } catch {
      // A parse error quotes the text it choked on, which could be a window's title.
      throw new Error("The window manager's answer could not be read.");
    }
  } catch (error) {
    throw mapKwinError(error);
  } finally {
    if (handedOver) await scripting("unloadScript", "s", [name]).catch(() => undefined);
    bus.close();
    await rm(file, { force: true });
  }
}

/** For a KWin script: whether a window is on a virtual desktop that is not showing. */
const KWIN_ELSEWHERE = `
  function elsewhere(w) {
    var on = w.desktops;
    return !w.onAllDesktops && !!on && on.length > 0 && on.indexOf(workspace.currentDesktop) === -1;
  }
`;

const LIST_WINDOWS = `${KWIN_ELSEWHERE}
  var out = [];
  var all = workspace.windowList();
  for (var i = 0; i < all.length; i++) {
    var w = all[i];
    if (!w.normalWindow || w.skipTaskbar) continue;
    out.push({
      id: String(w.internalId),
      title: shownTitle(w, 160),
      app: String(w.resourceClass),
      active: w === workspace.activeWindow,
      minimized: !!w.minimized || elsewhere(w),
      otherWorkspace: elsewhere(w) || undefined
    });
  }
  answer(out);
`;

function isWindow(value: unknown): value is DesktopWindow {
  if (typeof value !== "object" || value === null) return false;
  const window = value as Record<string, unknown>;
  return (
    typeof window["id"] === "string" &&
    typeof window["title"] === "string" &&
    typeof window["app"] === "string" &&
    typeof window["active"] === "boolean" &&
    typeof window["minimized"] === "boolean"
  );
}

// ---------- X11 EWMH (`xprop`) & non-KWin Wayland parsers ----------

export interface XpropRootInfo {
  desktopWidth: number;
  desktopHeight: number;
  activeWindowId: string | null;
  clientIds: string[];
  hasStackingOrder: boolean;
}

export interface XpropWindowProps {
  title: string;
  app: string;
  pid: number;
  minimized: boolean;
  fullScreen: boolean;
  dialog: boolean;
  skipWindow: boolean;
}

export interface XpropGeometry {
  x: number;
  y: number;
  width: number;
  height: number;
}

function normalizeXid(raw: string): string | null {
  const trimmed = raw.trim();
  if (!X11_ID_RE.test(trimmed)) return null;
  const num = BigInt(trimmed);
  if (num <= 0n) return null;
  return `0x${num.toString(16)}`;
}

/** Parses `xprop -root _NET_DESKTOP_GEOMETRY _NET_ACTIVE_WINDOW _NET_CLIENT_LIST_STACKING _NET_CLIENT_LIST` output. */
export function parseXpropRootIds(raw: string): XpropRootInfo {
  let desktopWidth = 0;
  let desktopHeight = 0;
  let activeWindowId: string | null = null;
  let stackingIds: string[] = [];
  let clientListIds: string[] = [];

  for (const line of raw.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (trimmed.startsWith("_NET_DESKTOP_GEOMETRY")) {
      const m = /=\s*(\d+)\s*,\s*(\d+)/.exec(trimmed);
      if (m?.[1] && m[2]) {
        desktopWidth = Number(m[1]);
        desktopHeight = Number(m[2]);
      }
    } else if (trimmed.startsWith("_NET_WORKAREA") && (desktopWidth <= 0 || desktopHeight <= 0)) {
      const m = /=\s*\d+\s*,\s*\d+\s*,\s*(\d+)\s*,\s*(\d+)/.exec(trimmed);
      if (m?.[1] && m[2]) {
        desktopWidth = Number(m[1]);
        desktopHeight = Number(m[2]);
      }
    } else if (trimmed.startsWith("_NET_ACTIVE_WINDOW")) {
      const m = /(0x[0-9a-fA-F]+)/.exec(trimmed);
      if (m?.[1]) activeWindowId = normalizeXid(m[1]);
    } else if (trimmed.startsWith("_NET_CLIENT_LIST_STACKING")) {
      const ids = [...trimmed.matchAll(/0x[0-9a-fA-F]+/g)]
        .map((m) => normalizeXid(m[0]))
        .filter((v): v is string => v !== null);
      if (ids.length > 0) stackingIds = ids;
    } else if (trimmed.startsWith("_NET_CLIENT_LIST")) {
      const ids = [...trimmed.matchAll(/0x[0-9a-fA-F]+/g)]
        .map((m) => normalizeXid(m[0]))
        .filter((v): v is string => v !== null);
      if (ids.length > 0) clientListIds = ids;
    }
  }

  return {
    desktopWidth: desktopWidth > 0 ? desktopWidth : 1920,
    desktopHeight: desktopHeight > 0 ? desktopHeight : 1080,
    activeWindowId,
    clientIds: stackingIds.length > 0 ? stackingIds : clientListIds,
    hasStackingOrder: stackingIds.length > 0,
  };
}

/** Parses geometry from `xwininfo -id <xid>` or JSON `{ x, y, width, height }`. */
export function parseXpropGeometry(raw: string): XpropGeometry | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith("{")) {
    try {
      const parsed = JSON.parse(trimmed) as Record<string, unknown>;
      const x = Number(parsed["x"]);
      const y = Number(parsed["y"]);
      const width = Number(parsed["width"]);
      const height = Number(parsed["height"]);
      if (
        Number.isFinite(x) &&
        Number.isFinite(y) &&
        Number.isFinite(width) &&
        Number.isFinite(height) &&
        width > 0 &&
        height > 0
      ) {
        return { x: Math.round(x), y: Math.round(y), width: Math.round(width), height: Math.round(height) };
      }
    } catch {
      return null;
    }
  }
  const absX = /Absolute upper-left X:\s*(-?\d+)/i.exec(trimmed);
  const absY = /Absolute upper-left Y:\s*(-?\d+)/i.exec(trimmed);
  const widthM = /Width:\s*(\d+)/i.exec(trimmed);
  const heightM = /Height:\s*(\d+)/i.exec(trimmed);
  if (absX?.[1] && absY?.[1] && widthM?.[1] && heightM?.[1]) {
    const width = Number(widthM[1]);
    const height = Number(heightM[1]);
    if (width > 0 && height > 0) {
      return {
        x: Number(absX[1]),
        y: Number(absY[1]),
        width,
        height,
      };
    }
  }
  return null;
}

/** Parses `xprop -id <xid> _NET_WM_NAME WM_NAME WM_CLASS _NET_WM_PID _NET_WM_STATE _NET_WM_WINDOW_TYPE`. */
export function parseXpropWindowProps(raw: string): XpropWindowProps {
  let netName = "";
  let wmName = "";
  let app = "";
  let pid = -1;
  let minimized = false;
  let fullScreen = false;
  let dialog = false;
  let skipWindow = false;

  for (const line of raw.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (trimmed.startsWith("_NET_WM_NAME")) {
      const m = /=\s*"((?:[^"\\]|\\.)*)"/.exec(trimmed);
      if (m?.[1] !== undefined) netName = m[1].replaceAll('\\"', '"');
    } else if (trimmed.startsWith("WM_NAME")) {
      const m = /=\s*"((?:[^"\\]|\\.)*)"/.exec(trimmed);
      if (m?.[1] !== undefined) wmName = m[1].replaceAll('\\"', '"');
    } else if (trimmed.startsWith("WM_CLASS")) {
      const strings = [...trimmed.matchAll(/"((?:[^"\\]|\\.)*)"/g)].map((m) => m[1] ?? "");
      const candidate = strings[1] || strings[0] || "";
      if (candidate) app = candidate;
    } else if (trimmed.startsWith("_NET_WM_PID")) {
      const m = /=\s*(\d+)/.exec(trimmed);
      if (m?.[1]) pid = Number(m[1]);
    } else if (trimmed.startsWith("_NET_WM_STATE")) {
      if (trimmed.includes("_NET_WM_STATE_HIDDEN")) minimized = true;
      if (trimmed.includes("_NET_WM_STATE_FULLSCREEN")) fullScreen = true;
      if (trimmed.includes("_NET_WM_STATE_SKIP_TASKBAR")) skipWindow = true;
    } else if (trimmed.startsWith("_NET_WM_WINDOW_TYPE")) {
      if (
        trimmed.includes("_NET_WM_WINDOW_TYPE_DOCK") ||
        trimmed.includes("_NET_WM_WINDOW_TYPE_DESKTOP") ||
        trimmed.includes("_NET_WM_WINDOW_TYPE_SPLASH")
      ) {
        skipWindow = true;
      }
      if (trimmed.includes("_NET_WM_WINDOW_TYPE_DIALOG")) {
        dialog = true;
      }
    }
  }

  return {
    title: (netName || wmName).slice(0, 160),
    app: app || "unknown",
    pid,
    minimized,
    fullScreen,
    dialog,
    skipWindow,
  };
}

const PYTHON_X11_GEOM_SCRIPT = [
  "import ctypes, json, sys",
  "class XWindowAttributes(ctypes.Structure):",
  "    _fields_ = [",
  "        ('x', ctypes.c_int), ('y', ctypes.c_int), ('width', ctypes.c_int), ('height', ctypes.c_int),",
  "        ('border_width', ctypes.c_int), ('depth', ctypes.c_int), ('visual', ctypes.c_void_p),",
  "        ('root', ctypes.c_ulong), ('c_class', ctypes.c_int), ('bit_gravity', ctypes.c_int),",
  "        ('win_gravity', ctypes.c_int), ('backing_store', ctypes.c_int), ('backing_planes', ctypes.c_ulong),",
  "        ('backing_pixel', ctypes.c_ulong), ('save_under', ctypes.c_int), ('colormap', ctypes.c_ulong),",
  "        ('map_installed', ctypes.c_int), ('map_state', ctypes.c_int), ('all_event_masks', ctypes.c_long),",
  "        ('your_event_mask', ctypes.c_long), ('do_not_propagate_mask', ctypes.c_long), ('override_redirect', ctypes.c_int),",
  "        ('screen', ctypes.c_void_p),",
  "    ]",
  "x11 = ctypes.CDLL('libX11.so.6')",
  "x11.XOpenDisplay.restype = ctypes.c_void_p",
  "x11.XOpenDisplay.argtypes = [ctypes.c_char_p]",
  "x11.XDefaultRootWindow.restype = ctypes.c_ulong",
  "x11.XDefaultRootWindow.argtypes = [ctypes.c_void_p]",
  "x11.XGetWindowAttributes.argtypes = [ctypes.c_void_p, ctypes.c_ulong, ctypes.POINTER(XWindowAttributes)]",
  "x11.XTranslateCoordinates.argtypes = [ctypes.c_void_p, ctypes.c_ulong, ctypes.c_ulong, ctypes.c_int, ctypes.c_int, ctypes.POINTER(ctypes.c_int), ctypes.POINTER(ctypes.c_int), ctypes.POINTER(ctypes.c_ulong)]",
  "x11.XCloseDisplay.argtypes = [ctypes.c_void_p]",
  "dpy = x11.XOpenDisplay(None)",
  "out = {}",
  "if dpy:",
  "    root = x11.XDefaultRootWindow(dpy)",
  "    for raw in sys.argv[1:]:",
  "        try:",
  "            wid = int(raw, 16)",
  "            attrs = XWindowAttributes()",
  "            if x11.XGetWindowAttributes(dpy, wid, ctypes.byref(attrs)):",
  "                rx, ry, child = ctypes.c_int(), ctypes.c_int(), ctypes.c_ulong()",
  "                x11.XTranslateCoordinates(dpy, wid, root, 0, 0, ctypes.byref(rx), ctypes.byref(ry), ctypes.byref(child))",
  "                out[raw] = {'x': rx.value, 'y': ry.value, 'width': max(1, attrs.width), 'height': max(1, attrs.height)}",
  "        except Exception:",
  "            pass",
  "    x11.XCloseDisplay(dpy)",
  "print(json.dumps(out))",
].join("\n");

const PYTHON_X11_ACT_SCRIPT = [
  "import ctypes, sys",
  "class XClientMessageEvent(ctypes.Structure):",
  "    _fields_ = [",
  "        ('type', ctypes.c_int), ('serial', ctypes.c_ulong), ('send_event', ctypes.c_int),",
  "        ('display', ctypes.c_void_p), ('window', ctypes.c_ulong), ('message_type', ctypes.c_ulong),",
  "        ('format', ctypes.c_int), ('l', ctypes.c_long * 5),",
  "    ]",
  "class XEvent(ctypes.Union):",
  "    _fields_ = [('xclient', XClientMessageEvent), ('pad', ctypes.c_long * 24)]",
  "x11 = ctypes.CDLL('libX11.so.6')",
  "x11.XOpenDisplay.restype = ctypes.c_void_p",
  "x11.XOpenDisplay.argtypes = [ctypes.c_char_p]",
  "x11.XDefaultRootWindow.restype = ctypes.c_ulong",
  "x11.XDefaultRootWindow.argtypes = [ctypes.c_void_p]",
  "x11.XDefaultScreen.argtypes = [ctypes.c_void_p]",
  "x11.XInternAtom.restype = ctypes.c_ulong",
  "x11.XInternAtom.argtypes = [ctypes.c_void_p, ctypes.c_char_p, ctypes.c_int]",
  "x11.XSendEvent.argtypes = [ctypes.c_void_p, ctypes.c_ulong, ctypes.c_int, ctypes.c_long, ctypes.POINTER(XEvent)]",
  "x11.XIconifyWindow.argtypes = [ctypes.c_void_p, ctypes.c_ulong, ctypes.c_int]",
  "x11.XFlush.argtypes = [ctypes.c_void_p]",
  "x11.XCloseDisplay.argtypes = [ctypes.c_void_p]",
  "wid = int(sys.argv[1], 16)",
  "action = sys.argv[2]",
  "dpy = x11.XOpenDisplay(None)",
  "if not dpy:",
  "    sys.exit(1)",
  "root = x11.XDefaultRootWindow(dpy)",
  "def send_msg(atom_name, data):",
  "    atom = x11.XInternAtom(dpy, atom_name, 0)",
  "    ev = XEvent()",
  "    ev.xclient.type = 33",
  "    ev.xclient.window = wid",
  "    ev.xclient.message_type = atom",
  "    ev.xclient.format = 32",
  "    for idx, val in enumerate(data[:5]):",
  "        ev.xclient.l[idx] = val",
  "    x11.XSendEvent(dpy, root, 0, (1 << 19) | (1 << 20), ctypes.byref(ev))",
  "if action == 'focus':",
  "    send_msg(b'_NET_ACTIVE_WINDOW', [1, 0, 0, 0, 0])",
  "elif action == 'minimize':",
  "    x11.XIconifyWindow(dpy, wid, x11.XDefaultScreen(dpy))",
  "elif action == 'maximize':",
  "    h = x11.XInternAtom(dpy, b'_NET_WM_STATE_MAXIMIZED_HORZ', 0)",
  "    v = x11.XInternAtom(dpy, b'_NET_WM_STATE_MAXIMIZED_VERT', 0)",
  "    send_msg(b'_NET_WM_STATE', [1, h, v, 1, 0])",
  "    send_msg(b'_NET_ACTIVE_WINDOW', [1, 0, 0, 0, 0])",
  "elif action == 'close':",
  "    send_msg(b'_NET_CLOSE_WINDOW', [0, 1, 0, 0, 0])",
  "x11.XFlush(dpy)",
  "x11.XCloseDisplay(dpy)",
  "print('true')",
].join("\n");

const PYTHON_ATSPI_LAYOUT_SCRIPT = [
  "import json, gi",
  "gi.require_version('Atspi', '2.0')",
  "from gi.repository import Atspi",
  // GNOME's own word on its monitors: the size of the only one, in the units windows are told in.
  "def only_monitor():",
  "    try:",
  "        from gi.repository import Gio",
  "        name = 'org.gnome.Mutter.DisplayConfig'",
  "        bus = Gio.bus_get_sync(Gio.BusType.SESSION, None)",
  "        _, monitors, logical, props = bus.call_sync(name, '/org/gnome/Mutter/DisplayConfig', name,",
  "            'GetCurrentState', None, None, Gio.DBusCallFlags.NO_AUTO_START, 1000, None).unpack()",
  "        if len(logical) != 1:",
  "            return None",
  "        _, _, scale, transform, _, shown, _ = logical[0]",
  "        modes = [m for spec, modes, _ in monitors if spec == shown[0] for m in modes]",
  "        w, h = next((m[1], m[2]) for m in modes if m[6].get('is-current'))",
  "        if transform % 2:",
  "            w, h = h, w",
  "        if props.get('layout-mode', 1) == 1:",
  "            w, h = w / scale, h / scale",
  "        return {'width': round(w), 'height': round(h)}",
  "    except Exception:",
  "        return None",
  "desktop = Atspi.get_desktop(0)",
  "windows = []",
  "for i in range(desktop.get_child_count()):",
  "    app = desktop.get_child_at_index(i)",
  "    if not app:",
  "        continue",
  "    app_name = app.get_name() or 'unknown'",
  "    try:",
  "        pid = int(app.get_process_id())",
  "    except Exception:",
  "        pid = -1",
  "    for j in range(app.get_child_count()):",
  "        win = app.get_child_at_index(j)",
  "        if not win:",
  "            continue",
  "        role = win.get_role_name()",
  "        if role not in ('frame', 'dialog', 'window'):",
  "            continue",
  "        st = win.get_state_set()",
  "        iconified = bool(st.contains(Atspi.StateType.ICONIFIED))",
  "        showing = bool(st.contains(Atspi.StateType.SHOWING))",
  // One that is neither iconified nor visible was never opened: programs keep such windows ready.
  "        if not (showing or iconified or st.contains(Atspi.StateType.VISIBLE)):",
  "            continue",
  "        x, y, w, h = 0, 0, 800, 600",
  "        try:",
  "            comp = win.get_component_iface()",
  "            if comp:",
  "                ext = comp.get_extents(Atspi.CoordType.SCREEN)",
  "                if ext.width > 0 and ext.height > 0:",
  "                    x, y, w, h = int(ext.x), int(ext.y), int(ext.width), int(ext.height)",
  "        except Exception:",
  "            pass",
  "        windows.append({",
  "            'id': f'atspi:{pid}:{j}',",
  "            'title': (win.get_name() or '')[:160],",
  "            'app': app_name,",
  "            'active': bool(st.contains(Atspi.StateType.ACTIVE)),",
  "            'minimized': iconified or not showing,",
  "            'pid': pid,",
  "            'fullScreen': False,",
  "            'dialog': role == 'dialog',",
  "            'x': x, 'y': y, 'width': w, 'height': h,",
  "        })",
  "print(json.dumps({'windows': windows, 'width': 1920, 'height': 1080, 'onlyMonitor': only_monitor()}))",
].join("\n");

/**
 * The layer of a window on a tiling desktop (Hyprland, Sway): tiled windows lie under floating
 * ones, pinned ones over both. `place` (0 to 1) is where a floating window stands in the
 * desktop's list, which holds them bottom first. Beside a full-screen window that no longer
 * tells: older floating windows are under it, newer ones over it, so all of them share its layer.
 */
function tilingLayer(w: {
  floating: boolean;
  fullScreen: boolean;
  besideFullScreen: boolean;
  pinned?: boolean;
  overlayWorkspace?: boolean;
  place: number;
}): number {
  const base = w.overlayWorkspace ? 3 : 0;
  if (w.pinned) return base + 2 + w.place;
  if (w.fullScreen) return base + 1;
  if (!w.floating) return base;
  return base + 1 + (w.besideFullScreen ? 0 : w.place);
}

/** The desktop that monitors make up together. One left of or above the first starts below 0. */
function desktopOf(
  monitors: readonly { x: number; y: number; width: number; height: number }[],
): Pick<DesktopLayout, "width" | "height" | "originX" | "originY" | "edgesKnown"> {
  const shown = monitors.filter((m) => m.width > 0 && m.height > 0);
  if (shown.length === 0) return { width: 1920, height: 1080 };
  const originX = Math.min(0, ...shown.map((m) => m.x));
  const originY = Math.min(0, ...shown.map((m) => m.y));
  return {
    width: Math.max(...shown.map((m) => m.x + m.width)) - originX,
    height: Math.max(...shown.map((m) => m.y + m.height)) - originY,
    ...(originX < 0 ? { originX } : {}),
    ...(originY < 0 ? { originY } : {}),
    edgesKnown: true,
  };
}

/** Parses `hyprctl -j clients` + optional `hyprctl -j monitors` into `DesktopLayout`. */
export function parseHyprlandClientsJson(
  clientsJson: string,
  monitorsJson?: string,
  activeAddress?: string,
): DesktopLayout {
  let desktop = desktopOf([]);
  const visibleWorkspaceIds = new Set<number>();
  if (monitorsJson) {
    try {
      const monitors = JSON.parse(monitorsJson) as unknown;
      if (Array.isArray(monitors)) {
        const boxes: { x: number; y: number; width: number; height: number }[] = [];
        for (const m of monitors) {
          if (typeof m !== "object" || m === null) continue;
          const rec = m as Record<string, unknown>;
          const told = (key: string): number => (typeof rec[key] === "number" ? rec[key] : 0);
          // Its size is told in the panel's own pixels, all else (places, windows) scaled and turned.
          const scale = told("scale") > 0 ? told("scale") : 1;
          const [w, h] = [told("width") / scale, told("height") / scale];
          const turned = told("transform") % 2 === 1;
          boxes.push({
            x: told("x"),
            y: told("y"),
            width: Math.round(turned ? h : w),
            height: Math.round(turned ? w : h),
          });
          const activeWs = rec["activeWorkspace"];
          if (activeWs && typeof activeWs === "object") {
            const wsId = (activeWs as Record<string, unknown>)["id"];
            if (typeof wsId === "number" && Number.isFinite(wsId)) {
              visibleWorkspaceIds.add(wsId);
            }
          }
          const specialWs = rec["specialWorkspace"];
          if (specialWs && typeof specialWs === "object") {
            const swsId = (specialWs as Record<string, unknown>)["id"];
            if (typeof swsId === "number" && Number.isFinite(swsId) && swsId !== 0) {
              visibleWorkspaceIds.add(swsId);
            }
          }
        }
        desktop = desktopOf(boxes);
      }
    } catch {
      // Keep default dimensions.
    }
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(clientsJson);
  } catch {
    return { windows: [], ...desktop };
  }
  if (!Array.isArray(parsed)) return { windows: [], ...desktop };

  const clientWorkspaceId = (c: Record<string, unknown>): number | null => {
    const ws = c["workspace"];
    if (ws && typeof ws === "object") {
      const id = (ws as Record<string, unknown>)["id"];
      if (typeof id === "number" && Number.isFinite(id)) return id;
    }
    return null;
  };

  const clientWorkspaceName = (c: Record<string, unknown>): string => {
    const name = (c["workspace"] as Record<string, unknown> | null | undefined)?.["name"];
    return typeof name === "string" ? name : "";
  };

  // Fallback when monitorsJson omitted activeWorkspace: infer the active workspace from the focused client.
  if (visibleWorkspaceIds.size === 0) {
    for (let i = 0; i < parsed.length; i += 1) {
      const item = parsed[i];
      if (typeof item !== "object" || item === null) continue;
      const c = item as Record<string, unknown>;
      const addr = typeof c["address"] === "string" ? c["address"] : "";
      const focusId = typeof c["focusHistoryID"] === "number" ? c["focusHistoryID"] : i;
      const isFocused = activeAddress ? addr === activeAddress : focusId === 0;
      if (!isFocused) continue;
      const wsId = clientWorkspaceId(c);
      if (wsId !== null) visibleWorkspaceIds.add(wsId);
      break;
    }
  }

  const isFullScreen = (c: Record<string, unknown>): boolean =>
    c["fullscreen"] === true || c["fullscreen"] === 1 || c["fullscreen"] === 2;
  const fullScreenWorkspaceIds = new Set(
    parsed
      .filter((c): c is Record<string, unknown> => typeof c === "object" && c !== null)
      .filter(isFullScreen)
      .map(clientWorkspaceId),
  );

  const windows: WindowDetail[] = [];
  for (let i = 0; i < parsed.length; i += 1) {
    const item = parsed[i];
    if (typeof item !== "object" || item === null) continue;
    const c = item as Record<string, unknown>;
    const addr = typeof c["address"] === "string" ? c["address"] : "";
    if (!addr) continue;
    const wsId = clientWorkspaceId(c);
    const isPinned = c["pinned"] === true;
    const elsewhere =
      !isPinned && wsId !== null && visibleWorkspaceIds.size > 0 && !visibleWorkspaceIds.has(wsId);
    const fullScreen = isFullScreen(c);
    const at = Array.isArray(c["at"]) ? (c["at"] as unknown[]) : [0, 0];
    const size = Array.isArray(c["size"]) ? (c["size"] as unknown[]) : [0, 0];
    const w = typeof size[0] === "number" ? size[0] : 0;
    const h = typeof size[1] === "number" ? size[1] : 0;
    if (w <= 0 || h <= 0) continue;
    const focusId = typeof c["focusHistoryID"] === "number" ? c["focusHistoryID"] : i;
    windows.push({
      id: addr,
      title: (typeof c["title"] === "string" ? c["title"] : "").slice(0, 160),
      app:
        (typeof c["class"] === "string" && c["class"]) ||
        (typeof c["initialClass"] === "string" && c["initialClass"]) ||
        "unknown",
      active: activeAddress ? addr === activeAddress : focusId === 0,
      minimized: c["mapped"] === false || c["hidden"] === true || elsewhere,
      ...(elsewhere ? { otherWorkspace: true as const } : {}),
      pid: typeof c["pid"] === "number" ? c["pid"] : -1,
      fullScreen,
      dialog: c["floating"] === true && Boolean(c["transient"]),
      layer: tilingLayer({
        floating: c["floating"] === true,
        fullScreen,
        besideFullScreen: fullScreenWorkspaceIds.has(wsId),
        pinned: isPinned,
        // A special workspace (the scratchpad) opens over the ordinary one.
        overlayWorkspace: /^special(?::|$)/.test(clientWorkspaceName(c)),
        place: i / parsed.length,
      }),
      ...(fullScreen ? {} : { mayBeSeeThrough: true as const }),
      x: typeof at[0] === "number" ? at[0] : 0,
      y: typeof at[1] === "number" ? at[1] : 0,
      width: w,
      height: h,
    });
  }
  // Hyprland exposes focusHistoryID, not visual z-order (floating windows sit above focused tiled
  // windows): `layer` says what is known.
  return { windows, ...desktop, stackingOrderReliable: false };
}

/** Parses `swaymsg -t get_tree` + optional `swaymsg -t get_outputs` into `DesktopLayout`. */
export function parseSwayTreeJson(treeJson: string, outputsJson?: string): DesktopLayout {
  let desktop = desktopOf([]);
  const visibleWorkspaces = new Set<string>();
  if (outputsJson) {
    try {
      const outputs = JSON.parse(outputsJson) as unknown;
      if (Array.isArray(outputs)) {
        const boxes: { x: number; y: number; width: number; height: number }[] = [];
        for (const o of outputs) {
          if (typeof o !== "object" || o === null) continue;
          const shown = (o as Record<string, unknown>)["current_workspace"];
          if (typeof shown === "string") visibleWorkspaces.add(shown);
          const rect = (o as Record<string, unknown>)["rect"] as Record<string, unknown> | undefined;
          if (!rect) continue;
          const told = (key: string): number => (typeof rect[key] === "number" ? rect[key] : 0);
          boxes.push({
            x: told("x"),
            y: told("y"),
            width: told("width"),
            height: told("height"),
          });
        }
        desktop = desktopOf(boxes);
      }
    } catch {
      // Keep default dimensions.
    }
  }

  let root: unknown;
  try {
    root = JSON.parse(treeJson);
  } catch {
    return { windows: [], ...desktop };
  }

  const windows: WindowDetail[] = [];
  let order = 0;
  interface Place {
    scratchpad: boolean;
    elsewhere: boolean;
    besideFullScreen: boolean;
    /** Where a floating window stands among the others, bottom first (0 to 1); null when tiled. */
    floating: number | null;
  }
  const holdsFullScreen = (node: unknown): boolean => {
    if (typeof node !== "object" || node === null) return false;
    const n = node as Record<string, unknown>;
    return (
      n["fullscreen_mode"] === 1 ||
      [n["nodes"], n["floating_nodes"]].some((list) => Array.isArray(list) && list.some(holdsFullScreen))
    );
  };
  const visit = (node: unknown, at: Place): void => {
    if (typeof node !== "object" || node === null) return;
    const n = node as Record<string, unknown>;
    const name = typeof n["name"] === "string" ? n["name"] : "";
    const type = typeof n["type"] === "string" ? n["type"] : "";
    const here: Place = { ...at, scratchpad: at.scratchpad || name === "__i3_scratch" };
    if (type === "workspace" && !here.scratchpad) {
      here.elsewhere = visibleWorkspaces.size > 0 && !visibleWorkspaces.has(name);
      here.besideFullScreen = holdsFullScreen(n);
    }
    const pid = typeof n["pid"] === "number" ? n["pid"] : -1;
    const rect = n["rect"] as Record<string, unknown> | undefined;
    if ((type === "con" || type === "floating_con") && pid > 0 && rect) {
      const w = typeof rect["width"] === "number" ? rect["width"] : 0;
      const h = typeof rect["height"] === "number" ? rect["height"] : 0;
      if (w > 0 && h > 0) {
        order += 1;
        const fullScreen = n["fullscreen_mode"] === 1;
        const winProps = n["window_properties"] as Record<string, unknown> | undefined;
        const app =
          (typeof n["app_id"] === "string" && n["app_id"]) ||
          (typeof winProps?.["class"] === "string" && winProps["class"]) ||
          "unknown";
        windows.push({
          id: String(n["id"] ?? order),
          title: name.slice(0, 160),
          app,
          active: n["focused"] === true,
          minimized: here.scratchpad || here.elsewhere || n["visible"] === false,
          ...(here.elsewhere ? { otherWorkspace: true as const } : {}),
          pid,
          fullScreen,
          dialog: n["window_role"] === "dialog" || type === "floating_con",
          layer: tilingLayer({
            floating: here.floating !== null,
            fullScreen,
            besideFullScreen: here.besideFullScreen,
            place: here.floating ?? 0,
          }),
          ...(fullScreen ? {} : { mayBeSeeThrough: true as const }),
          x: typeof rect["x"] === "number" ? rect["x"] : 0,
          y: typeof rect["y"] === "number" ? rect["y"] : 0,
          width: w,
          height: h,
        });
      }
    }
    if (Array.isArray(n["nodes"])) {
      for (const child of n["nodes"]) visit(child, here);
    }
    if (Array.isArray(n["floating_nodes"])) {
      const floats = n["floating_nodes"];
      floats.forEach((child, i) => visit(child, { ...here, floating: i / floats.length }));
    }
  };
  visit(root, { scratchpad: false, elsewhere: false, besideFullScreen: false, floating: null });
  return { windows, ...desktop, stackingOrderReliable: false };
}

/** Parses AT-SPI2 JSON layout output produced by `PYTHON_ATSPI_LAYOUT_SCRIPT`. */
export function parseAtspiWindowsJson(rawJson: string): DesktopLayout {
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(rawJson) as Record<string, unknown>;
  } catch {
    return { windows: [], width: 1920, height: 1080 };
  }
  const sizeOf = (told: unknown): { width: number; height: number } | null => {
    const { width, height } = (told ?? {}) as Record<string, unknown>;
    return typeof width === "number" && width > 0 && typeof height === "number" && height > 0
      ? { width, height }
      : null;
  };
  const monitor = sizeOf(parsed["onlyMonitor"]);
  const { width, height } = monitor ?? sizeOf(parsed) ?? { width: 1920, height: 1080 };
  const rawList = Array.isArray(parsed["windows"]) ? parsed["windows"] : [];
  // AT-SPI2 reports application/window registration order, not compositor stacking order.
  const windows = rawList.filter(isDetail).map((win) => {
    const { order: _unreliableOrder, ...rest } = win;
    void _unreliableOrder;
    return rest;
  });
  return {
    windows,
    width,
    height,
    stackingOrderReliable: false,
    placesReliable: false,
    ...(monitor ? { oneMonitor: true } : {}),
  };
}

async function x11DesktopLayout(runner: DesktopRunner): Promise<DesktopLayout> {
  const rootRaw = await runner("xprop", [
    "-root",
    "_NET_DESKTOP_GEOMETRY",
    "_NET_WORKAREA",
    "_NET_ACTIVE_WINDOW",
    "_NET_CLIENT_LIST_STACKING",
    "_NET_CLIENT_LIST",
  ]);
  const rootInfo = parseXpropRootIds(rootRaw);
  const validIds = rootInfo.clientIds.filter((id) => X11_ID_RE.test(id));
  if (validIds.length === 0) {
    return { windows: [], width: rootInfo.desktopWidth, height: rootInfo.desktopHeight };
  }

  let geomMap: Record<string, XpropGeometry> = {};
  try {
    const geomOut = await runner("python3", ["-I", "-c", PYTHON_X11_GEOM_SCRIPT, ...validIds]);
    const parsed = JSON.parse(geomOut) as Record<string, unknown>;
    for (const [k, v] of Object.entries(parsed)) {
      if (typeof v === "object" && v !== null) {
        const g = parseXpropGeometry(JSON.stringify(v));
        if (g) geomMap[k] = g;
      }
    }
  } catch {
    geomMap = {};
  }

  const windows: WindowDetail[] = [];
  for (let idx = 0; idx < validIds.length; idx += 1) {
    const xid = validIds[idx];
    if (!xid) continue;
    let propsRaw: string;
    try {
      propsRaw = await runner("xprop", [
        "-id",
        xid,
        "_NET_WM_NAME",
        "WM_NAME",
        "WM_CLASS",
        "_NET_WM_PID",
        "_NET_WM_STATE",
        "_NET_WM_WINDOW_TYPE",
      ]);
    } catch {
      continue;
    }
    const props = parseXpropWindowProps(propsRaw);
    if (props.skipWindow) continue;

    let geom = geomMap[xid] ?? null;
    if (!geom) {
      try {
        const infoRaw = await runner("xwininfo", ["-id", xid]);
        geom = parseXpropGeometry(infoRaw);
      } catch {
        geom = null;
      }
    }
    const rect = geom ?? { x: 0, y: 0, width: 800, height: 600 };
    windows.push({
      id: xid,
      title: props.title,
      app: props.app,
      active: rootInfo.activeWindowId !== null && xid.toLowerCase() === rootInfo.activeWindowId.toLowerCase(),
      minimized: props.minimized,
      pid: props.pid,
      fullScreen: props.fullScreen,
      dialog: props.dialog,
      ...(rootInfo.hasStackingOrder ? { order: idx } : {}),
      x: rect.x,
      y: rect.y,
      width: rect.width,
      height: rect.height,
    });
  }

  return {
    windows,
    width: rootInfo.desktopWidth,
    height: rootInfo.desktopHeight,
    stackingOrderReliable: rootInfo.hasStackingOrder,
  };
}

async function x11ActOnWindow(
  id: string,
  action: WindowAction,
  runner: DesktopRunner,
): Promise<boolean> {
  const normalized = normalizeXid(id);
  if (!normalized) return false;
  if (action === "focus" || action === "close") {
    try {
      await runner("wmctrl", ["-i", action === "focus" ? "-a" : "-c", normalized]);
      return true;
    } catch {
      // Fall back to fixed X11 EWMH ClientMessage helper.
    }
  }
  await runner("python3", ["-I", "-c", PYTHON_X11_ACT_SCRIPT, normalized, action]);
  return true;
}

async function hyprlandDesktopLayout(runner: DesktopRunner): Promise<DesktopLayout> {
  const [clients, monitors, active] = await Promise.all([
    runner("hyprctl", ["-j", "clients"]),
    runner("hyprctl", ["-j", "monitors"]).catch(() => "[]"),
    runner("hyprctl", ["-j", "activewindow"]).catch(() => "{}"),
  ]);
  let activeAddr: string | undefined;
  try {
    const parsed = JSON.parse(active) as Record<string, unknown>;
    if (typeof parsed["address"] === "string") activeAddr = parsed["address"];
  } catch {
    activeAddr = undefined;
  }
  return parseHyprlandClientsJson(clients, monitors, activeAddr);
}

async function hyprlandActOnWindow(
  id: string,
  action: WindowAction,
  runner: DesktopRunner,
): Promise<boolean> {
  const normalized = normalizeXid(id);
  if (!normalized) return false;
  if (action === "focus") {
    await runner("hyprctl", ["dispatch", "focuswindow", `address:${normalized}`]);
    return true;
  }
  if (action === "close") {
    await runner("hyprctl", ["dispatch", "closewindow", `address:${normalized}`]);
    return true;
  }
  if (action === "maximize") {
    await runner("hyprctl", ["dispatch", "focuswindow", `address:${normalized}`]);
    await runner("hyprctl", ["dispatch", "fullscreen", "1"]);
    return true;
  }
  return false;
}

async function swayDesktopLayout(runner: DesktopRunner): Promise<DesktopLayout> {
  const [tree, outputs] = await Promise.all([
    runner("swaymsg", ["-t", "get_tree"]),
    runner("swaymsg", ["-t", "get_outputs"]).catch(() => "[]"),
  ]);
  return parseSwayTreeJson(tree, outputs);
}

async function swayActOnWindow(
  id: string,
  action: WindowAction,
  runner: DesktopRunner,
): Promise<boolean> {
  if (!SWAY_CON_ID_RE.test(id)) return false;
  const selector = `[con_id=${id}]`;
  if (action === "focus") {
    await runner("swaymsg", [selector, "focus"]);
    return true;
  }
  if (action === "close") {
    await runner("swaymsg", [selector, "kill"]);
    return true;
  }
  if (action === "maximize") {
    await runner("swaymsg", [selector, "fullscreen", "toggle"]);
    return true;
  }
  if (action === "minimize") {
    await runner("swaymsg", [selector, "move", "scratchpad"]);
    return true;
  }
  return false;
}

async function waylandAtspiDesktopLayout(runner: DesktopRunner): Promise<DesktopLayout> {
  const out = await runner("python3", ["-I", "-c", PYTHON_ATSPI_LAYOUT_SCRIPT], 8_000);
  return parseAtspiWindowsJson(out);
}

function isPrivateLayoutWindow(w: Pick<WindowDetail, "app" | "title">): boolean {
  return isPrivateAppName(w.app) || isPrivateWindowTitle(w.title) || isBankingWindowTitle(w.title);
}

export function hitTestFromLayout(
  layout: DesktopLayout,
  x: number,
  y: number,
): { id: string; app: string; title: string } | null {
  const covering = layout.windows.filter(
    (w) => !w.minimized && x >= w.x && x < w.x + w.width && y >= w.y && y < w.y + w.height,
  );
  if (covering.length === 0) return null;

  if (layout.stackingOrderReliable !== false) {
    covering.sort((a, b) => (b.order ?? 0) - (a.order ?? 0));
    const top = covering[0];
    return top ? { id: top.id, app: top.app, title: top.title } : null;
  }

  // Without a full order (GNOME AT-SPI2, Hyprland, Sway): whatever is beneath another window at
  // this point for certain cannot take the click. Among the rest, fail closed on a private
  // program, then prefer the window in use to the order of the list. A title alone does not
  // outweigh the window in use: "How to open a bank account" is the name of a video as well.
  const onTop = covering.filter(
    (w) => !covering.some((other) => other.id !== w.id && isSurelyAbove(other, w, layout)),
  );
  const candidates = onTop.length > 0 ? onTop : covering;
  const hit =
    candidates.find((w) => isPrivateAppName(w.app)) ??
    candidates.find((w) => w.active) ??
    candidates.find(isPrivateLayoutWindow) ??
    candidates.find((w) => w.dialog) ??
    candidates[0];
  return hit ? { id: hit.id, app: hit.app, title: hit.title } : null;
}

async function dispatchBackendLayout(
  backend: Exclude<LinuxWindowBackend, "kwin">,
  runner: DesktopRunner,
): Promise<DesktopLayout> {
  if (backend === "hyprland") return hyprlandDesktopLayout(runner);
  if (backend === "sway") return swayDesktopLayout(runner);
  if (backend === "x11") return x11DesktopLayout(runner);
  return waylandAtspiDesktopLayout(runner);
}

function listedWindow(w: WindowDetail): DesktopWindow {
  const { id, title, app, active, minimized } = w;
  return { id, title, app, active, minimized, ...(w.otherWorkspace ? { otherWorkspace: true } : {}) };
}

/** The windows open on the desktop. Her own companion window is not among them. */
export async function listWindows(
  scriptDir: string,
  options: DesktopQueryOptions = {},
): Promise<DesktopWindow[]> {
  const env = options.env ?? process.env;
  const runner = options.runner ?? run;
  const backend = detectLinuxWindowBackend(env);

  if (backend === "kwin") {
    try {
      const answer = await askKwin(scriptDir, LIST_WINDOWS, env);
      return Array.isArray(answer) ? answer.filter(isWindow) : [];
    } catch (kwinErr) {
      if (!isKwinUnavailableError(kwinErr)) throw kwinErr;
      const fb = fallbackAfterKwin(env);
      try {
        const layout = await dispatchBackendLayout(fb, runner);
        return layout.windows.map(listedWindow);
      } catch (fbErr) {
        throw new Error(
          `KWin unavailable and fallback backend "${fb}" failed: ${fbErr instanceof Error ? fbErr.message : String(fbErr)}`,
          { cause: fbErr },
        );
      }
    }
  }

  const layout = await dispatchBackendLayout(backend, runner);
  return layout.windows.map(listedWindow);
}

/**
 * The windows meant by a few words (a title or a program's name): every window that
 * matches as well as the best one does. More than one means the words were not enough to tell.
 */
const WINDOW_APP_ALIASES: readonly { query: RegExp; apps: RegExp }[] = [
  { query: /^calc(?:ulator)?$/, apps: /(?:^|[._-])(?:kcalc|calc|calculator|gnome-calculator|qalculate|galculator|speedcrunch)(?:$|[._-])/ },
  { query: /^(?:text\s+)?editor$/, apps: /(?:^|[._-])(?:kate|kwrite|gedit|mousepad|xed|pluma|notepad)(?:$|[._-])/ },
  { query: /^file\s+manager$/, apps: /(?:^|[._-])(?:dolphin|nautilus|thunar|nemo|pcmanfm|explorer)(?:$|[._-])/ },
  { query: /^music(?:\s+player)?$/, apps: /(?:^|[._-])(?:elisa|rhythmbox|spotify|amarok|clementine|strawberry|vlc)(?:$|[._-])/ },
];

export function matchWindows(windows: readonly DesktopWindow[], wanted: string): DesktopWindow[] {
  const words = wanted.toLowerCase().trim();
  if (!words) return [];
  const score = (window: DesktopWindow): number => {
    const title = window.title.toLowerCase();
    const app = window.app.toLowerCase();
    if (window.id === wanted) return 100;
    if (app === words || app.endsWith(`.${words}`)) return 50;
    if (title === words) return 45;
    if (app.includes(words)) return 30;
    if (title.includes(words)) return 20;
    // Every word appears somewhere: "unreal editor" for "MyGame - Unreal Editor".
    const parts = words.split(/\s+/);
    if (parts.every((part) => title.includes(part) || app.includes(part))) return 10;
    // Generic desktop category fallback (e.g. "calculator" -> org.kde.kcalc).
    for (const alias of WINDOW_APP_ALIASES) {
      if (alias.query.test(words) && (alias.apps.test(app) || alias.apps.test(title))) return 5;
    }
    return 0;
  };
  const ranked = windows
    .map((window) => ({ window, score: score(window) }))
    .filter((entry) => entry.score > 0)
    .sort((a, b) => b.score - a.score);
  const best = ranked[0]?.score ?? 0;
  return ranked.filter((entry) => entry.score === best).map((entry) => entry.window);
}

/** The single best match, or null. */
export function matchWindow(
  windows: readonly DesktopWindow[],
  wanted: string,
): DesktopWindow | null {
  return matchWindows(windows, wanted)[0] ?? null;
}

export async function actOnWindow(
  scriptDir: string,
  id: string,
  action: WindowAction,
  options: DesktopQueryOptions = {},
): Promise<boolean> {
  assertAntiCheatBoundary(`window:${action}`, {
    guard: options.antiCheatGuard,
    targets: [options.targetWindow?.app, options.targetWindow?.title, id],
  });
  if (rehearsing()) return true;
  const env = options.env ?? process.env;
  const runner = options.runner ?? run;
  const backend = detectLinuxWindowBackend(env);

  if (backend === "kwin") {
    const act = {
      focus: "w.minimized = false; workspace.activeWindow = w;",
      minimize: "w.minimized = true;",
      maximize: "w.minimized = false; w.setMaximize(true, true); workspace.activeWindow = w;",
      close: "w.closeWindow();",
    }[action];
    try {
      const answer = await askKwin(
        scriptDir,
        `
  var done = false;
  var all = workspace.windowList();
  for (var i = 0; i < all.length; i++) {
    var w = all[i];
    if (String(w.internalId) === ${asciiJson(id)}) { ${act} done = true; break; }
  }
  answer(done);
`,
        env,
      );
      return answer === true;
    } catch (kwinErr) {
      if (!isKwinUnavailableError(kwinErr)) throw kwinErr;
      const fb = fallbackAfterKwin(env);
      if (fb === "x11") return x11ActOnWindow(id, action, runner);
      return false;
    }
  }

  if (backend === "hyprland") return hyprlandActOnWindow(id, action, runner);
  if (backend === "sway") return swayActOnWindow(id, action, runner);
  if (backend === "x11") return x11ActOnWindow(id, action, runner);
  return false;
}

// ---------- windows in detail, for working inside them ----------

/** A window with what is needed to work inside it: whose it is and where it sits. */
export interface WindowDetail extends DesktopWindow {
  /** The process that owns it. */
  pid: number;
  fullScreen: boolean;
  /** A dialog or another window that belongs to a bigger one. */
  dialog: boolean;
  /** Its place in the pile of windows; the highest is on top. */
  order?: number;
  /**
   * Where the desktop tells no full pile: a window of a higher layer is drawn above one of a
   * lower layer. Windows of the same layer may be either way round.
   */
  layer?: number;
  /**
   * Listed as open, yet what lies beneath it may be on show: a see-through or undrawn overlay on
   * Windows, a translucent window on a tiling desktop.
   */
  mayBeSeeThrough?: true;
  /** Where it is, in the desktop's own units. */
  x: number;
  y: number;
  width: number;
  height: number;
  /** Where the client area starts, in the same units as `x`/`y` (differs from them under a title bar). */
  clientX?: number;
  clientY?: number;
  /** Optional DPI scaling factor reported by high-DPI / mixed-DPI compositors (e.g. Windows). */
  dpiScale?: number;
}

export interface DesktopLayout {
  windows: WindowDetail[];
  /** The size of the whole desktop, all screens together. */
  width: number;
  height: number;
  /** Optional virtual-desktop origin (may be negative on multi-monitor setups; defaults to 0). */
  originX?: number;
  originY?: number;
  /** The size and origin were told by the monitors, not taken for granted. */
  edgesKnown?: boolean;
  /**
   * True when `WindowDetail.order` reflects true compositor visual stacking order (e.g. KWin
   * `stackingOrder`, X11 `_NET_CLIENT_LIST_STACKING`, Win32 Z-order, macOS CGWindowList).
   * False on backends whose ordering is focus history or registration list order (Hyprland,
   * GNOME/AT-SPI2, Sway, X11 `_NET_CLIENT_LIST` fallback).
   */
  stackingOrderReliable?: boolean;
  /**
   * False where windows may be told at a place they are not: a Wayland program knows its size but
   * not where it stands, and gives AT-SPI2 a position of its own, so two windows side by side can
   * both be listed at 0,0.
   */
  placesReliable?: boolean;
  /** Known to be a single monitor, `width` by `height`. Only told where places are not reliable. */
  oneMonitor?: boolean;
}

/** Converts desktop pixel coordinates to normalized `[0..1]` virtual-desktop coordinates, honoring multi-monitor origins. */
export function screenPointToNormalized(
  px: number,
  py: number,
  layout: Pick<DesktopLayout, "width" | "height" | "originX" | "originY">,
): { normX: number; normY: number } {
  const ox = typeof layout.originX === "number" && Number.isFinite(layout.originX) ? layout.originX : 0;
  const oy = typeof layout.originY === "number" && Number.isFinite(layout.originY) ? layout.originY : 0;
  return {
    normX: (px - ox) / layout.width,
    normY: (py - oy) / layout.height,
  };
}

/** Converts normalized `[0..1]` virtual-desktop coordinates back into desktop pixel coordinates, honoring multi-monitor origins. */
export function normalizedToScreenPoint(
  normX: number,
  normY: number,
  layout: Pick<DesktopLayout, "width" | "height" | "originX" | "originY">,
): { screenX: number; screenY: number } {
  const ox = typeof layout.originX === "number" && Number.isFinite(layout.originX) ? layout.originX : 0;
  const oy = typeof layout.originY === "number" && Number.isFinite(layout.originY) ? layout.originY : 0;
  return {
    screenX: ox + normX * layout.width,
    screenY: oy + normY * layout.height,
  };
}

const LIST_DETAIL = `${KWIN_ELSEWHERE}
  var out = [];
  var all = workspace.windowList();
  var pile = workspace.stackingOrder;
  for (var i = 0; i < all.length; i++) {
    var w = all[i];
    if (!w.normalWindow && !w.dialog) continue;
    var g = w.frameGeometry;
    var c = w.clientGeometry;
    out.push({
      id: String(w.internalId),
      title: shownTitle(w, 160),
      app: String(w.resourceClass),
      active: w === workspace.activeWindow,
      minimized: !!w.minimized || elsewhere(w),
      otherWorkspace: elsewhere(w) || undefined,
      pid: w.pid,
      fullScreen: !!w.fullScreen,
      dialog: !!w.dialog || !!w.transient,
      order: pile.indexOf(w),
      x: g.x, y: g.y, width: g.width, height: g.height,
      clientX: c ? c.x : g.x, clientY: c ? c.y : g.y
    });
  }
  var size = workspace.virtualScreenSize;
  answer({ windows: out, width: size.width, height: size.height });
`;

function isDetail(value: unknown): value is WindowDetail {
  if (!isWindow(value)) return false;
  const window = value as unknown as Record<string, unknown>;
  return (
    typeof window["pid"] === "number" &&
    ["x", "y", "width", "height"].every((key) => typeof window[key] === "number") &&
    ["clientX", "clientY"].every(
      (key) => window[key] === undefined || typeof window[key] === "number",
    )
  );
}

/** Every window and dialog with its owner and place. Her own windows are among them. */
export async function desktopLayout(
  scriptDir: string,
  options: DesktopQueryOptions = {},
): Promise<DesktopLayout> {
  const env = options.env ?? process.env;
  const runner = options.runner ?? run;
  const backend = detectLinuxWindowBackend(env);

  if (backend === "kwin") {
    try {
      const answer = (await askKwin(scriptDir, LIST_DETAIL, env)) as Record<string, unknown> | null;
      const windows = Array.isArray(answer?.["windows"]) ? answer["windows"].filter(isDetail) : [];
      const width = typeof answer?.["width"] === "number" ? answer["width"] : 0;
      const height = typeof answer?.["height"] === "number" ? answer["height"] : 0;
      if (width <= 0 || height <= 0)
        throw new Error("The window manager did not say how big the desktop is.");
      return { windows, width, height, stackingOrderReliable: true };
    } catch (kwinErr) {
      if (!isKwinUnavailableError(kwinErr)) throw kwinErr;
      const fb = fallbackAfterKwin(env);
      try {
        return await dispatchBackendLayout(fb, runner);
      } catch (fbErr) {
        throw new Error(
          `KWin unavailable and fallback backend "${fb}" failed: ${fbErr instanceof Error ? fbErr.message : String(fbErr)}`,
          { cause: fbErr },
        );
      }
    }
  }

  return dispatchBackendLayout(backend, runner);
}

/**
 * The window that would take a click at this spot: the topmost one covering it, panels
 * and her own window included. Null when nothing is there.
 */
export async function windowAt(
  scriptDir: string,
  x: number,
  y: number,
  options: DesktopQueryOptions = {},
): Promise<{ id: string; app: string; title: string } | null> {
  const env = options.env ?? process.env;
  const runner = options.runner ?? run;
  const backend = detectLinuxWindowBackend(env);

  if (backend === "kwin") {
    try {
      const answer = await askKwin(
        scriptDir,
        `${KWIN_ELSEWHERE}
  var X = ${Math.round(x)}, Y = ${Math.round(y)};
  var order = workspace.stackingOrder;
  var hit = null;
  for (var i = order.length - 1; i >= 0; i--) {
    var w = order[i];
    if (w.minimized || w.deleted || elsewhere(w)) continue;
    var g = w.frameGeometry;
    if (X >= g.x && X < g.x + g.width && Y >= g.y && Y < g.y + g.height) { hit = w; break; }
  }
  answer(hit ? { id: String(hit.internalId), app: String(hit.resourceClass), title: shownTitle(hit, 160) } : null);
`,
        env,
      );
      if (typeof answer !== "object" || answer === null) return null;
      const hit = answer as Record<string, unknown>;
      return typeof hit["id"] === "string"
        ? { id: hit["id"], app: String(hit["app"]), title: String(hit["title"]) }
        : null;
    } catch (kwinErr) {
      if (!isKwinUnavailableError(kwinErr)) throw kwinErr;
      const fb = fallbackAfterKwin(env);
      const layout = await dispatchBackendLayout(fb, runner);
      return hitTestFromLayout(layout, x, y);
    }
  }

  const layout = await dispatchBackendLayout(backend, runner);
  return hitTestFromLayout(layout, x, y);
}

/** Resolves desktop layout via `PlatformAdapter` when present, falling back to KWin. */
export function resolveDesktopLayout(
  scriptDir: string,
  adapter?: PlatformAdapter,
): Promise<DesktopLayout> {
  return adapter ? adapter.windowManager.layout() : desktopLayout(scriptDir);
}

/** Resolves window actions via `PlatformAdapter` when present, falling back to KWin. */
export function resolveActOnWindow(
  scriptDir: string,
  id: string,
  action: WindowAction,
  adapter?: PlatformAdapter,
  options?: Pick<DesktopQueryOptions, "antiCheatGuard" | "targetWindow">,
): Promise<boolean> {
  assertAntiCheatBoundary(`window:${action}`, {
    guard: options?.antiCheatGuard,
    targets: [options?.targetWindow?.app, options?.targetWindow?.title, id],
  });
  if (rehearsing()) return Promise.resolve(true);
  return adapter ? adapter.windowManager.act(id, action) : actOnWindow(scriptDir, id, action, options);
}

/** Resolves hit-test under screen coordinates via `PlatformAdapter` when present. */
export function resolveWindowAt(
  scriptDir: string,
  x: number,
  y: number,
  adapter?: PlatformAdapter,
): Promise<{ id: string; app: string; title: string } | null> {
  return adapter ? adapter.windowManager.windowAt(x, y) : windowAt(scriptDir, x, y);
}

const WATCH_SCRIPT = "ai-chan-watch";

/**
 * Has the window manager report the window in front, and every change of it or of its
 * title, to the given address on the session bus. The reports go straight to her helper
 * and are written nowhere; a private window's title is replaced inside the window manager
 * and never leaves it. Returns a function that ends the reporting.
 */
export async function reportFrontWindow(
  scriptDir: string,
  to: { bus: string; path: string; interface: string },
): Promise<() => Promise<void>> {
  const file = join(scriptDir, `${WATCH_SCRIPT}.js`);
  await mkdir(scriptDir, { recursive: true, mode: 0o700 });
  await writeFile(
    file,
    `(function () {
${KWIN_PRIVACY_FILTER}
  var hooked = [];
  // An error in here is dropped, never left for KWin to log: its text could quote a window.
  function tell(w) {
    try {
      if (!w) return;
      var g = w.frameGeometry;
      callDBus(${asciiJson(to.bus)}, ${asciiJson(to.path)}, ${asciiJson(to.interface)}, "Seen", JSON.stringify({
        id: String(w.internalId), app: String(w.resourceClass), title: shownTitle(w, 200),
        pid: w.pid, fullScreen: !!w.fullScreen, dialog: !!w.dialog || !!w.transient,
        width: g.width, height: g.height
      }));
    } catch (e) {}
  }
  function hook(w) {
    try {
      if (!w) return;
      var id = String(w.internalId);
      if (hooked.indexOf(id) !== -1) return;
      hooked.push(id);
      if (hooked.length > 400) hooked.shift();
      w.captionChanged.connect(function () { if (w === workspace.activeWindow) tell(w); });
    } catch (e) {}
  }
  workspace.windowActivated.connect(function (w) { hook(w); tell(w); });
  hook(workspace.activeWindow);
  tell(workspace.activeWindow);
})();
`,
    { mode: 0o600 },
  );
  const scripting = (method: string, ...args: string[]): Promise<string> =>
    run("dbus-send", [
      "--session",
      "--print-reply",
      "--dest=org.kde.KWin",
      "/Scripting",
      `org.kde.kwin.Scripting.${method}`,
      ...args.map((arg) => `string:${arg}`),
    ]);
  // One left behind by a run that crashed would report to an address nobody holds.
  await scripting("unloadScript", WATCH_SCRIPT).catch(() => undefined);
  const stop = async (): Promise<void> => {
    await scripting("unloadScript", WATCH_SCRIPT).catch(() => undefined);
    await rm(file, { force: true });
  };
  try {
    const reply = await scripting("loadScript", file, WATCH_SCRIPT);
    if (!/int32\s+\d+/.test(reply)) {
      throw new Error("The window manager would not take the request.");
    }
    await scripting("start");
  } catch (error) {
    await stop();
    throw error;
  }
  return stop;
}

// ---------- what is playing, and how loud ----------

export type MediaAction = "play" | "pause" | "play_pause" | "next" | "previous";

export interface NowPlaying {
  player: string;
  status: string;
  title: string;
  artist: string;
}

const MPRIS = "org.mpris.MediaPlayer2";

async function players(): Promise<string[]> {
  const listed = await run("busctl", ["--user", "list", "--no-legend", "--no-pager"]);
  return listed
    .split("\n")
    .map((line) => line.trim().split(/\s+/)[0] ?? "")
    .filter((name) => name.startsWith(`${MPRIS}.`));
}

async function playerProperty(player: string, property: string): Promise<unknown> {
  const raw = await run("busctl", [
    "--user",
    "--json=short",
    "get-property",
    player,
    "/org/mpris/MediaPlayer2",
    `${MPRIS}.Player`,
    property,
  ]);
  return (JSON.parse(raw) as { data?: unknown }).data;
}

/** Reads the title and artist out of the player's description of its track. */
export function readTrack(metadata: unknown): { title: string; artist: string } {
  const entry = (key: string): unknown => {
    if (typeof metadata !== "object" || metadata === null) return undefined;
    const field = (metadata as Record<string, unknown>)[key];
    return typeof field === "object" && field !== null ? (field as { data?: unknown }).data : field;
  };
  const artist = entry("xesam:artist");
  return {
    title:
      typeof entry("xesam:title") === "string"
        ? (entry("xesam:title") as string).slice(0, 160)
        : "",
    artist: (Array.isArray(artist)
      ? artist.filter((name) => typeof name === "string").join(", ")
      : ""
    ).slice(0, 120),
  };
}

/** Every player with its state; the one that is playing comes first. */
export async function nowPlaying(): Promise<NowPlaying[]> {
  const found: NowPlaying[] = [];
  for (const player of await players()) {
    try {
      const status = String(await playerProperty(player, "PlaybackStatus"));
      const track = readTrack(await playerProperty(player, "Metadata"));
      found.push({ player, status, ...track });
    } catch {
      // a player that vanished or does not answer is simply left out
    }
  }
  // A browser shows up twice (itself, and through the desktop's browser bridge); one is enough.
  const seen = new Set<string>();
  return found
    .sort((a, b) => Number(b.status === "Playing") - Number(a.status === "Playing"))
    .filter((entry) => {
      const key = `${entry.status}|${entry.title}|${entry.artist}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
}

export async function controlMedia(action: MediaAction): Promise<NowPlaying | null> {
  const [target] = await nowPlaying();
  if (!target) return null;
  if (rehearsing()) return target;
  const method = {
    play: "Play",
    pause: "Pause",
    play_pause: "PlayPause",
    next: "Next",
    previous: "Previous",
  }[action];
  await run("busctl", [
    "--user",
    "call",
    target.player,
    "/org/mpris/MediaPlayer2",
    `${MPRIS}.Player`,
    method,
  ]);
  await new Promise((resolve) => setTimeout(resolve, 400));
  return (await nowPlaying())[0] ?? target;
}

const SINK = "@DEFAULT_AUDIO_SINK@";

export async function getVolume(): Promise<{ percent: number; muted: boolean }> {
  const raw = await run("wpctl", ["get-volume", SINK]);
  const level = Number(/Volume:\s*([\d.]+)/.exec(raw)?.[1] ?? Number.NaN);
  if (!Number.isFinite(level)) throw new Error("The volume could not be read.");
  return { percent: Math.round(level * 100), muted: raw.includes("[MUTED]") };
}

/** Sets the volume, never above 100%: she must not be able to blast the speakers. */
export async function setVolume(percent: number): Promise<{ percent: number; muted: boolean }> {
  const level = Math.min(100, Math.max(0, Math.round(percent)));
  if (rehearsing()) return { ...(await getVolume()), percent: level };
  await run("wpctl", ["set-volume", SINK, `${level}%`]);
  return getVolume();
}

export async function setMuted(muted: boolean): Promise<{ percent: number; muted: boolean }> {
  if (rehearsing()) return { ...(await getVolume()), muted };
  await run("wpctl", ["set-mute", SINK, muted ? "1" : "0"]);
  return getVolume();
}

// ---------- clipboard and lock ----------

const KLIPPER = ["org.kde.klipper", "/klipper", "org.kde.klipper.klipper"] as const;

export async function readClipboard(runner: DesktopRunner = run): Promise<string> {
  try {
    const raw = await runner("busctl", [
      "--user",
      "--json=short",
      "call",
      ...KLIPPER,
      "getClipboardContents",
    ]);
    const data = (JSON.parse(raw) as { data?: unknown }).data;
    return Array.isArray(data) && typeof data[0] === "string" ? data[0] : "";
  } catch {
    // Klipper is unavailable on non-KDE sessions; try standard Wayland/X11 clipboard tools.
  }

  const fallbacks: readonly [string, readonly string[]][] = [
    ["wl-paste", ["--no-newline"]],
    ["xclip", ["-selection", "clipboard", "-o"]],
    ["xsel", ["--clipboard", "--output"]],
  ];
  for (const [program, args] of fallbacks) {
    try {
      return await runner(program, args, 4000);
    } catch {
      // Try next clipboard utility.
    }
  }
  throw new Error(
    "Could not read the clipboard: org.kde.klipper, wl-paste, xclip, and xsel are all unavailable or failed.",
  );
}

export async function writeClipboard(
  text: string,
  runner: DesktopRunner = run,
  options?: {
    antiCheatGuard?: AntiCheatBoundaryGuard;
    activeWindow?: { app?: string; title?: string } | null;
  },
): Promise<void> {
  if (options?.antiCheatGuard?.isVirtualHidLocked() || options?.activeWindow) {
    assertAntiCheatBoundary("clipboard:write", {
      guard: options?.antiCheatGuard,
      targets: [options?.activeWindow?.app, options?.activeWindow?.title],
    });
  }
  if (rehearsing()) return;
  try {
    // The "--" matters: without it, text starting with a dash is read as an option.
    await runner("busctl", ["--user", "call", ...KLIPPER, "setClipboardContents", "--", "s", text]);
    return;
  } catch {
    // Klipper is unavailable on non-KDE sessions; try standard Wayland/X11 clipboard tools.
  }

  const fallbacks: readonly [string, readonly string[]][] = [
    ["wl-copy", []],
    ["xclip", ["-selection", "clipboard", "-i"]],
    ["xsel", ["--clipboard", "--input"]],
  ];
  for (const [program, args] of fallbacks) {
    try {
      await runner(program, args, 4000, text);
      return;
    } catch {
      // Try next clipboard utility.
    }
  }
  throw new Error(
    "Could not write to the clipboard: org.kde.klipper, wl-copy, xclip, and xsel are all unavailable or failed.",
  );
}

export async function lockScreen(): Promise<void> {
  if (rehearsing()) return;
  await run("loginctl", ["lock-session"]);
}

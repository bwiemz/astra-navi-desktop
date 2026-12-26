import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { isWaylandSession } from "./a11yScreenRects.ts";
import { unlessAbsent } from "./absentPrograms.ts";
import { openSessionBus, sessionBusAddress, unixSocketOf, type SessionBus } from "./sessionBus.ts";

/**
 * Checks whether someone is actively at the desktop before starting an unattended background
 * eval chunk. Falls back cleanly to null on headless machines so automated timers still run.
 */

const run = promisify(execFile);

/** Parses `gdbus call ... GetSessionIdleTime` output like `(uint32 125000,)`. */
export function parseGdbusIdleMs(stdout: string): number | null {
  const match = /\(\s*(?:uint32|uint64|int32|int64)?\s*(\d+)\s*,?\s*\)/.exec(stdout);
  if (!match) return null;
  const value = Number(match[1]);
  return Number.isFinite(value) && value >= 0 ? value : null;
}

/** Parses plain integer millisecond output from `xprintidle` or `qdbus6`. */
export function parseIdleNumber(stdout: string): number | null {
  const trimmed = stdout.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const value = Number(trimmed);
  return Number.isFinite(value) && value >= 0 ? value : null;
}

/** Parses `gdbus call` boolean output like `(true,)`. */
export function parseGdbusBool(stdout: string): boolean | null {
  const match = /\(\s*(true|false)\s*,?\s*\)/.exec(stdout);
  return match ? match[1] === "true" : null;
}

/**
 * Runs a desktop query and returns its standard output; throws when it cannot answer, or when it
 * takes longer than `timeoutMs` (3 s when not given).
 */
export type IdleCommandRunner = (
  command: string,
  args: readonly string[],
  options?: { timeoutMs?: number },
) => Promise<string>;

const DEFAULT_QUERY_TIMEOUT_MS = 3000;

/**
 * Linux's desktop tools (gdbus, xprintidle), started by bare name: never on Windows, where a
 * program started by its bare name may be one planted in the current folder, and where these
 * are not found anyway. There the idle time is unknown here.
 */
const runDesktopTool: IdleCommandRunner = async (command, args, options) => {
  if (process.platform === "win32") throw new Error(`${command} is not asked on Windows.`);
  // On Wayland it only knows of the input that X11 programs got: somebody at work in any other
  // would read as away.
  if (command === "xprintidle" && isWaylandSession(process.env)) {
    throw new Error("xprintidle does not know the idle time of a Wayland desktop.");
  }
  const { stdout } = await unlessAbsent(command, () =>
    run(command, [...args], { timeout: options?.timeoutMs ?? DEFAULT_QUERY_TIMEOUT_MS }),
  );
  return stdout;
};

/**
 * How long the lock question may take where the idle time already answered. It is asked at every
 * poll of her OS bus, so a desktop that is slow to answer costs at most this each time.
 */
const LOCK_QUERY_TIMEOUT_MS = 1000;

const SCREEN_SAVER = "org.freedesktop.ScreenSaver";
const SCREEN_SAVER_PATH = "/org/freedesktop/ScreenSaver";

type ScreenSaverMethod = "GetSessionIdleTime" | "GetActive" | "GetActiveTime";

function screenSaverArgs(method: ScreenSaverMethod): string[] {
  return [
    "call",
    "--session",
    "--dest",
    SCREEN_SAVER,
    "--object-path",
    SCREEN_SAVER_PATH,
    "--method",
    `${SCREEN_SAVER}.${method}`,
  ];
}

/** Her connection for these questions, kept open: they are asked every few seconds. */
let line: { address: string; bus: SessionBus | null; opened: Promise<SessionBus> } | null = null;

/** Her connection to the bus at `address`, opened anew when it has closed. */
function screenSaverLine(address: string): Promise<SessionBus> {
  if (line?.address === address && (line.bus === null || line.bus.isOpen)) return line.opened;
  line?.bus?.close();
  const opened = openSessionBus();
  const next: NonNullable<typeof line> = { address, bus: null, opened };
  line = next;
  opened.then(
    (bus) => {
      bus.unref();
      next.bus = bus;
    },
    () => {
      if (line === next) line = null;
    },
  );
  return opened;
}

/**
 * Where these questions go: over her own connection, or to `gdbus`, which can reach a bus that
 * she cannot (one that is not on a Unix socket, or that X11 starts when it is first asked).
 * Null where there is no bus for either.
 */
async function screenSaverBus(): Promise<SessionBus | "gdbus" | null> {
  const address = sessionBusAddress();
  if (address !== null && unixSocketOf(address) !== null) {
    try {
      return await screenSaverLine(address);
    } catch {
      return process.env["DISPLAY"] ? "gdbus" : null;
    }
  }
  return address !== null || process.env["DISPLAY"] ? "gdbus" : null;
}

/** What the screen saver service answers, or null: not there, too slow, or not knowing the question. */
async function askScreenSaver(
  runner: IdleCommandRunner,
  method: ScreenSaverMethod,
  options?: { timeoutMs: number },
): Promise<number | boolean | null> {
  if (runner === runDesktopTool && process.platform === "win32") return null;
  try {
    const bus = runner === runDesktopTool ? await screenSaverBus() : "gdbus";
    if (bus === null) return null;
    if (bus === "gdbus") {
      const stdout = await runner("gdbus", screenSaverArgs(method), options);
      return method === "GetActive" ? parseGdbusBool(stdout) : parseGdbusIdleMs(stdout);
    }
    const [answer] = await bus.call(SCREEN_SAVER, SCREEN_SAVER_PATH, SCREEN_SAVER, method, "", [], {
      timeoutMs: options?.timeoutMs ?? DEFAULT_QUERY_TIMEOUT_MS,
      // As `gdbus call` does: a desktop may start its screen saver service when it is asked.
      mayStartService: true,
    });
    return typeof answer === "number" || typeof answer === "boolean" ? answer : null;
  } catch {
    return null;
  }
}

/** Best-effort desktop idle time in milliseconds, or null when unsupported/headless. */
export async function sessionIdleMs(
  runner: IdleCommandRunner = runDesktopTool,
): Promise<number | null> {
  const idle = await askScreenSaver(runner, "GetSessionIdleTime");
  if (typeof idle === "number" && idle >= 0) return idle;
  try {
    const parsed = parseIdleNumber(await runner("xprintidle", []));
    if (parsed !== null) return parsed;
  } catch {
    // not installed or no X display
  }
  return null;
}

/**
 * How long the desktop has been idle, and what says so:
 * - `desktop`: the desktop reports idle time (X11 via xprintidle; desktops that implement
 *   `GetSessionIdleTime`). GNOME and KDE on X11 do, and their screen saver also answers
 *   whether the lock screen is up, so that is asked too.
 * - `screen-lock`: it does not, but the screen lock can be read. KDE Plasma and GNOME on
 *   Wayland answer only this. Locked for N ms reads as N ms idle; unlocked reads as present
 *   (`idleMs: 0`), since nothing tells how long ago the screen was last used.
 * - `none`: neither can be read; `idleMs` is null.
 */
export interface DesktopIdle {
  idleMs: number | null;
  signal: "desktop" | "screen-lock" | "none";
  /**
   * Whether the lock screen is up, as the screen saver's `GetActive` answered it. Absent when it
   * did not answer: then the lock is unknown, never taken for unlocked.
   */
  locked?: boolean;
}

/** The screen saver's `GetActive` (read only): true when the lock screen is up, null unanswered. */
async function screenSaverActive(
  runner: IdleCommandRunner,
  options?: { timeoutMs: number },
): Promise<boolean | null> {
  const active = await askScreenSaver(runner, "GetActive", options);
  return typeof active === "boolean" ? active : null;
}

export async function desktopIdle(
  runner: IdleCommandRunner = runDesktopTool,
): Promise<DesktopIdle> {
  const idleMs = await sessionIdleMs(runner);
  if (idleMs !== null) {
    const locked = await screenSaverActive(runner, { timeoutMs: LOCK_QUERY_TIMEOUT_MS });
    return locked === null ? { idleMs, signal: "desktop" } : { idleMs, signal: "desktop", locked };
  }
  const locked = await screenSaverActive(runner);
  if (locked === false) return { idleMs: 0, signal: "screen-lock", locked };
  if (locked === true) {
    // Seconds the lock has been on; the same `(uint32 N,)` shape as the idle time.
    const seconds = await askScreenSaver(runner, "GetActiveTime");
    return {
      idleMs: (typeof seconds === "number" ? seconds : 0) * 1000,
      signal: "screen-lock",
      locked,
    };
  }
  return { idleMs: null, signal: "none" };
}

/** Reason not to start an unattended chunk right now, or null when idle long enough. */
export function unattendedReason(idleMs: number | null, minIdleMinutes: number): string | null {
  if (minIdleMinutes <= 0 || idleMs === null) return null;
  const neededMs = minIdleMinutes * 60_000;
  if (idleMs >= neededMs) return null;
  const idleMinutes = Math.floor(idleMs / 60_000);
  return `someone was active ${
    idleMinutes === 0 ? "just now" : `${idleMinutes} minute${idleMinutes === 1 ? "" : "s"} ago`
  } (waiting for ${minIdleMinutes} idle minutes)`;
}

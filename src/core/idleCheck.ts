import { execFile } from "node:child_process";
import { promisify } from "node:util";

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

/**
 * Linux's desktop tools (gdbus, xprintidle), started by bare name: never on Windows, where a
 * program started by its bare name may be one planted in the current folder, and where these
 * are not found anyway. There the idle time is unknown here.
 */
const defaultIdleRunner: IdleCommandRunner = async (command, args, options) => {
  if (process.platform === "win32") throw new Error(`${command} is not asked on Windows.`);
  return (await run(command, [...args], { timeout: options?.timeoutMs ?? 3000 })).stdout;
};

/**
 * How long the lock question may take where the idle time already answered. It is asked at every
 * poll of her OS bus, so a desktop that is slow to answer costs at most this each time.
 */
const LOCK_QUERY_TIMEOUT_MS = 1000;

function screenSaverArgs(method: string): string[] {
  return [
    "call",
    "--session",
    "--dest",
    "org.freedesktop.ScreenSaver",
    "--object-path",
    "/org/freedesktop/ScreenSaver",
    "--method",
    `org.freedesktop.ScreenSaver.${method}`,
  ];
}

/** Best-effort desktop idle time in milliseconds, or null when unsupported/headless. */
export async function sessionIdleMs(
  runner: IdleCommandRunner = defaultIdleRunner,
): Promise<number | null> {
  try {
    const parsed = parseGdbusIdleMs(await runner("gdbus", screenSaverArgs("GetSessionIdleTime")));
    if (parsed !== null) return parsed;
  } catch {
    // try other helpers below
  }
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
  try {
    return parseGdbusBool(await runner("gdbus", screenSaverArgs("GetActive"), options));
  } catch {
    // no screen saver service on the session bus, or it did not answer in time
    return null;
  }
}

export async function desktopIdle(
  runner: IdleCommandRunner = defaultIdleRunner,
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
    const seconds = await runner("gdbus", screenSaverArgs("GetActiveTime"))
      .then(parseGdbusIdleMs)
      .catch(() => null);
    return { idleMs: (seconds ?? 0) * 1000, signal: "screen-lock", locked };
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

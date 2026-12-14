/**
 * The screen lock as the desktop finds it when it starts.
 *
 * The desktop learns of a lock from the OS's lock and unlock events, so one that starts while
 * the screen is already locked (relaunched after a crash while he is away, say) would take it
 * as unlocked until the next event. And a daemon told "locked" by a desktop that then crashed
 * stays locked until a new desktop sees a lock or an unlock: nothing else tells it.
 *
 * Only Windows can be asked here. What Electron's `powerMonitor.getSystemIdleState` reads:
 * - Windows: the session's lock state, read from the system when first asked and then kept up
 *   by the session's lock and unlock. It also says "locked" while a screen saver runs, whether
 *   or not the session is locked, and no unlock event follows when such a screen saver ends.
 * - macOS: only the locks and unlocks seen since the app started, so a lock that was already
 *   on reads as unlocked.
 * - Linux: Electron sends no lock or unlock events there, so a state read once would never be
 *   put right. The daemon reads the lock itself (its OS bus asks the screen saver service), and
 *   a state the desktop sent would override that reading.
 */

export type ScreenLockReading = "locked" | "unlocked" | "unknown";

/** How often a lock read at start is checked again while no event has come. */
const DEFAULT_RECHECK_MS = 5_000;

/**
 * The lock as `idleState` (Electron's `powerMonitor.getSystemIdleState`) reports it, where that
 * can be trusted at start: Windows only. Elsewhere, or when it cannot answer, "unknown".
 */
export function readScreenLockAtStart(
  platform: NodeJS.Platform,
  idleState: () => string,
): ScreenLockReading {
  if (platform !== "win32") return "unknown";
  let state: string;
  try {
    state = idleState();
  } catch {
    return "unknown";
  }
  if (state === "locked") return "locked";
  // The lock is read before the idle time, so "idle" is an unlocked screen nobody is using.
  if (state === "active" || state === "idle") return "unlocked";
  return "unknown";
}

export interface ScreenLockAtStartOptions {
  platform: NodeJS.Platform;
  /** Electron's `powerMonitor.getSystemIdleState`, with any threshold: the lock is read first. */
  idleState: () => string;
  /** Locked at start: does what a lock event does. */
  onLocked: () => void;
  /** Not locked at start: tells an attached daemon, which may hold an older desktop's lock. */
  onUnlocked: () => void;
  /**
   * Locked at start, and the OS no longer says so, with no event in between: a screen saver
   * that ran without locking has ended, which sends no unlock event. Does what an unlock does.
   */
  onLockEnded: () => void;
  /** How often a lock read at start is checked again. Default 5 s. */
  recheckMs?: number;
}

export interface ScreenLockAtStart {
  readonly reading: ScreenLockReading;
  /** A lock, unlock, sleep or wake event came: from here on the events say it. Idempotent. */
  stop(): void;
}

/**
 * Reads the lock once and acts on it. Call it after the lock and unlock events are listened
 * to, so a lock that comes after the reading is not missed either, and call `stop()` on each
 * of those events. A "locked" reading is checked again every `recheckMs` until `stop()`, or
 * until the OS no longer says locked: a screen saver can say "locked" without a lock.
 */
export function applyScreenLockAtStart(options: ScreenLockAtStartOptions): ScreenLockAtStart {
  const { platform, idleState } = options;
  const reading = readScreenLockAtStart(platform, idleState);
  let recheck: ReturnType<typeof setInterval> | null = null;
  const stop = (): void => {
    if (recheck) clearInterval(recheck);
    recheck = null;
  };
  if (reading === "locked") {
    options.onLocked();
    recheck = setInterval(() => {
      // Only a reading that says unlocked ends it: one that cannot answer says nothing.
      if (readScreenLockAtStart(platform, idleState) !== "unlocked") return;
      stop();
      options.onLockEnded();
    }, options.recheckMs ?? DEFAULT_RECHECK_MS);
    recheck.unref?.();
  } else if (reading === "unlocked") {
    options.onUnlocked();
  }
  return { reading, stop };
}

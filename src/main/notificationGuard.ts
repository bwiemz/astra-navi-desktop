/**
 * Desktop notifications that never block the main thread.
 *
 * On Linux, Electron shows a notification through libnotify, whose D-Bus calls are synchronous on
 * the browser's UI thread, the same thread that runs Node's event loop. When nothing owns
 * `org.freedesktop.Notifications` but the bus can still try to start it (a notification service
 * that never comes up), each of those calls waits out GDBus's 25 s timeout, and one notification
 * freezes the whole app for about 100 s.
 *
 * So on Linux a notification goes out only after an asynchronous check, in a child process, that
 * the name has an owner right now. With no owner, or a check that fails or takes too long, the
 * fallback runs instead. A `show()` that still takes too long turns desktop notifications off for
 * the rest of the session. Off Linux nothing changes.
 *
 * It holds no app state and imports nothing from the app: Electron's pieces are injected.
 */
import { execFile } from "node:child_process";

/** The part of Electron's `Notification` this uses. */
export interface NoticeLike {
  on(event: "click", listener: () => void): unknown;
  show(): void;
}

export interface NotificationGuardDeps {
  platform: NodeJS.Platform;
  /** Electron's `Notification.isSupported()`. */
  isSupported(): boolean;
  /** Makes (does not show) one notification with this body. */
  create(body: string): NoticeLike;
  /** What happens when no notification can go out (the app's: show its window if hidden). */
  fallback(): void;
  /**
   * True when `org.freedesktop.Notifications` has an owner. Must not block the thread; may reject.
   * Left out, `notificationServiceHasOwner` (a `gdbus` or `busctl` child process).
   */
  hasOwner?: () => Promise<boolean>;
  /** Left out, `Date.now`. */
  now?: () => number;
  /** Resolves after `ms`. Left out, an unref'd timer. */
  delay?: (ms: number) => Promise<void>;
  /** Left out, `console.warn`. */
  log?: (message: string) => void;
}

export interface NotificationGuard {
  /** Shows `body` as a desktop notification, now or a moment later; never blocks or throws. */
  show(body: string, onClick: () => void): void;
}

/** The well-known name a Linux notification service owns on the session bus. */
export const NOTIFICATIONS_NAME = "org.freedesktop.Notifications";
/** How long an owner check's answer is trusted: a service that starts or stops is seen within it. */
export const OWNER_CACHE_MS = 60_000;
/** The longest an owner check may take before it counts as "no owner". */
export const OWNER_CHECK_TIMEOUT_MS = 2_000;
/**
 * A `show()` slower than this means the service answers but hangs. A working service returns in
 * milliseconds; one frozen app is the most this may ever cost.
 */
export const SLOW_SHOW_MS = 2_000;

const NAME_HAS_OWNER_GDBUS: readonly string[] = [
  "call",
  "--session",
  "--dest",
  "org.freedesktop.DBus",
  "--object-path",
  "/org/freedesktop/DBus",
  "--method",
  "org.freedesktop.DBus.NameHasOwner",
  NOTIFICATIONS_NAME,
];
const NAME_HAS_OWNER_BUSCTL: readonly string[] = [
  "--user",
  "call",
  "org.freedesktop.DBus",
  "/org/freedesktop/DBus",
  "org.freedesktop.DBus",
  "NameHasOwner",
  "s",
  NOTIFICATIONS_NAME,
];

function run(file: string, args: readonly string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      file,
      [...args],
      { timeout: OWNER_CHECK_TIMEOUT_MS, windowsHide: true },
      (error, stdout) => {
        if (error) reject(error);
        else resolve(String(stdout));
      },
    );
  });
}

function isMissingProgram(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | null)?.code === "ENOENT";
}

/**
 * Asks the session bus, from a child process, whether the notification service has an owner.
 * `NameHasOwner` never starts the service. Uses `gdbus`, or `busctl` where `gdbus` is missing;
 * rejects when neither answers.
 */
export async function notificationServiceHasOwner(): Promise<boolean> {
  try {
    // gdbus prints "(true,)" or "(false,)".
    return /\btrue\b/.test(await run("gdbus", NAME_HAS_OWNER_GDBUS));
  } catch (error) {
    if (!isMissingProgram(error)) throw error;
  }
  // busctl prints "b true" or "b false".
  return /\btrue\b/.test(await run("busctl", NAME_HAS_OWNER_BUSCTL));
}

function unrefDelay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms).unref();
  });
}

export function createNotificationGuard(deps: NotificationGuardDeps): NotificationGuard {
  const hasOwner = deps.hasOwner ?? notificationServiceHasOwner;
  const now = deps.now ?? Date.now;
  const delay = deps.delay ?? unrefDelay;
  const log = deps.log ?? ((message: string) => console.warn(message));

  let cached: { owner: boolean; at: number } | null = null;
  /** The one check in flight; every notification meanwhile waits on it. */
  let checking: Promise<boolean> | null = null;
  /** Set once a `show()` was too slow: the rest of the session uses the fallback. */
  let tripped = false;

  const fallback = (): void => {
    try {
      deps.fallback();
    } catch {
      // Nothing more can be done.
    }
  };

  /** True only when the check said "owner" within its time; a failure or a timeout is "no". */
  const checkOwner = async (): Promise<boolean> => {
    try {
      return await Promise.race([
        hasOwner().then((owner) => owner === true),
        delay(OWNER_CHECK_TIMEOUT_MS).then(() => false),
      ]);
    } catch {
      return false;
    }
  };

  const ownerNow = (): Promise<boolean> => {
    if (cached !== null && now() - cached.at < OWNER_CACHE_MS) {
      return Promise.resolve(cached.owner);
    }
    checking ??= checkOwner().then((owner) => {
      cached = { owner, at: now() };
      checking = null;
      return owner;
    });
    return checking;
  };

  const showNow = (body: string, onClick: () => void, timed: boolean): void => {
    const notice = deps.create(body);
    notice.on("click", onClick);
    const before = now();
    notice.show();
    if (!timed) return;
    const took = now() - before;
    if (took > SLOW_SHOW_MS && !tripped) {
      tripped = true;
      log(
        `[notify] a desktop notification took ${Math.round(took)} ms to show, so desktop ` +
          "notifications are off until the app restarts.",
      );
    }
  };

  return {
    show(body, onClick) {
      try {
        if (!deps.isSupported()) {
          fallback();
          return;
        }
        // Off Linux the notification service is the system's own: nothing here changes it.
        if (deps.platform !== "linux") {
          showNow(body, onClick, false);
          return;
        }
        if (tripped) {
          fallback();
          return;
        }
        void ownerNow()
          .then((owner) => {
            if (owner && !tripped) showNow(body, onClick, true);
            else fallback();
          })
          .catch(() => fallback());
      } catch {
        fallback();
      }
    },
  };
}

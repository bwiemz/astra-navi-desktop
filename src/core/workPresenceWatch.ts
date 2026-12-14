/**
 * Watches for a window that opens a moment after an app is started, so she can go to it. Bounded
 * and quiet: it polls a few times, then stops. It never reads or keeps a title.
 */
import { LATE_WINDOW_POLL_MS, LATE_WINDOW_WATCH_MS } from "../shared/workPresence.ts";
import type { DesktopLayout, WindowDetail } from "./desktop.ts";
import { classTail } from "./ideWindowMatch.ts";

export interface WatchForNewWindowOptions {
  getLayout: () => Promise<DesktopLayout>;
  /** Ids of the windows that were there before the app started. */
  before: ReadonlySet<string>;
  /** A desktop entry id such as `org.kde.dolphin.desktop`; without one any new window counts. */
  appId?: string;
  isExcluded: (w: WindowDetail) => boolean;
  onWindow: (w: WindowDetail) => void;
  signal: AbortSignal;
  pollMs?: number;
  watchMs?: number;
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const done = (): void => {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener("abort", done, { once: true });
  });
}

function appMatcher(appId: string | undefined): (w: WindowDetail) => boolean {
  if (!appId) return () => true;
  const id = appId
    .trim()
    .toLowerCase()
    .replace(/\.desktop$/, "");
  const tail = classTail(id);
  return (w) => {
    const app = w.app.trim().toLowerCase();
    return app === id || app === tail || classTail(app) === tail;
  };
}

export async function watchForNewWindow(opts: WatchForNewWindowOptions): Promise<void> {
  const pollMs = opts.pollMs ?? LATE_WINDOW_POLL_MS;
  const watchMs = opts.watchMs ?? LATE_WINDOW_WATCH_MS;
  const matches = appMatcher(opts.appId);
  for (let elapsed = 0; elapsed <= watchMs; elapsed += pollMs) {
    if (opts.signal.aborted) return;
    if (elapsed > 0) {
      await sleep(pollMs, opts.signal);
      if (opts.signal.aborted) return;
    }
    let layout: DesktopLayout;
    try {
      layout = await opts.getLayout();
    } catch {
      continue;
    }
    const fresh = layout.windows.filter(
      (w) => !opts.before.has(w.id) && !w.minimized && !opts.isExcluded(w) && matches(w),
    );
    const chosen = fresh.find((w) => w.active) ?? fresh[0];
    if (chosen) {
      opts.onWindow(chosen);
      return;
    }
  }
}

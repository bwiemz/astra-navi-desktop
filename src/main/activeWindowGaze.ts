import type { DesktopLayout, WindowDetail } from "../core/desktop.ts";
import type { ExclusionPolicy } from "../core/exclusionPolicy.ts";
import { isPrivate } from "../core/watch.ts";
import {
  computeActiveWindowDirection,
  type ScreenRect,
} from "../shared/hologramCamera.ts";
import type { ActiveWindowDirection } from "../shared/ipc.ts";

export interface ActiveWindowDirectionTrackerOptions {
  /** Reads the current desktop window layout (via PlatformAdapter or desktopLayout). */
  getLayout(): Promise<DesktopLayout | null>;
  /**
   * Optional shared in-RAM layout provider (e.g. from `WindowPerchController` while Window
   * Perching is active) to avoid duplicate KWin/OS layout polls. Still filtered locally.
   */
  getCachedLayout?: () => DesktopLayout | null;
  /** Reads Astra's stage BrowserWindow bounds (fallback when compositor geometry lacks own window). */
  getStageBounds(): ScreenRect | null;
  /** Main process PID so Astra's own windows are recognized and never glanced at as work windows. */
  ownPid?: number;
  /** Additional app identifiers belonging to Astra herself. */
  ownApps?: readonly string[];
  /** Optional user skip list for private/excluded windows. */
  skipApps?: () => readonly string[];
  /** Optional unified ExclusionPolicy so password managers/private windows are never glanced at. */
  exclusionPolicy?: () => ExclusionPolicy | null;
  /** Poll cadence while active (ms). Default 1250ms. */
  pollIntervalMs?: number;
  /** Called with strictly geometric `{ dx, dy, windowSeq }` or `null` (never titles or app names). */
  onDirection(dir: ActiveWindowDirection | null): void;
}

const DEFAULT_OWN_APPS = ["astra-navi", "astra-navi-desktop", "ai-chan", "ai-chan-desktop"];

function isOwnWindow(win: WindowDetail, ownPid: number, ownApps: readonly string[]): boolean {
  if (ownPid > 0 && win.pid === ownPid) return true;
  const appLower = win.app.trim().toLowerCase();
  return ownApps.some((own) => appLower === own || appLower.endsWith(`.${own}`));
}

function resolveStageBoundsFromLayout(
  layout: DesktopLayout,
  fallback: ScreenRect | null,
  ownPid: number,
  ownApps: readonly string[],
): ScreenRect | null {
  const candidates = layout.windows.filter(
    (w) =>
      !w.minimized &&
      w.width > 0 &&
      w.height > 0 &&
      isOwnWindow(w, ownPid, ownApps),
  );
  if (candidates.length === 0) return fallback;
  const first = candidates[0];
  if (!first) return fallback;
  if (!fallback) {
    return { x: first.x, y: first.y, width: first.width, height: first.height };
  }
  // Pick the window belonging to Astra whose size best matches the companion stage (not Settings).
  let best = first;
  let bestScore =
    Math.abs(best.width - fallback.width) + Math.abs(best.height - fallback.height);
  for (const c of candidates.slice(1)) {
    const score = Math.abs(c.width - fallback.width) + Math.abs(c.height - fallback.height);
    if (score < bestScore) {
      best = c;
      bestScore = score;
    }
  }
  return { x: best.x, y: best.y, width: best.width, height: best.height };
}

/**
 * Lightweight main-process poller that streams ONLY the normalized screen-relative vector
 * `{ dx, dy, windowSeq }` from Astra's stage window center to the active work window center
 * while Hologram Mode is enabled and unpaused.
 *
 * Privacy invariants:
 * - Zero polling and zero OS queries while disabled or paused (including default boot).
 * - Zero window titles, app names, PIDs, or window IDs ever leave the main process.
 * - Skips Astra's own windows as well as private/excluded windows (password managers, incognito, banking).
 */
export class ActiveWindowDirectionTracker {
  private readonly options: ActiveWindowDirectionTrackerOptions;
  private readonly ownPid: number;
  private readonly ownApps: readonly string[];
  private readonly pollIntervalMs: number;
  private enabled = false;
  private disposed = false;
  private timer: NodeJS.Timeout | null = null;
  private inFlight = false;
  private windowSeq = 0;
  private lastWindowKey: string | null = null;
  private lastEmitted: ActiveWindowDirection | null = null;

  constructor(options: ActiveWindowDirectionTrackerOptions) {
    this.options = options;
    this.ownPid = options.ownPid ?? process.pid;
    this.ownApps = (options.ownApps ?? DEFAULT_OWN_APPS).map((a) => a.toLowerCase());
    this.pollIntervalMs = Math.max(250, options.pollIntervalMs ?? 1250);
  }

  get active(): boolean {
    return this.enabled && !this.disposed;
  }

  setEnabled(on: boolean): void {
    if (this.disposed) return;
    if (on === this.enabled) return;
    this.enabled = on;
    if (!on) {
      this.stopTimer();
      this.lastWindowKey = null;
      if (this.lastEmitted !== null) {
        this.lastEmitted = null;
        this.options.onDirection(null);
      }
      return;
    }
    this.startTimer();
    void this.pollOnce();
  }

  /** Runs one geometry sample; exposed for deterministic unit tests. */
  async pollOnce(): Promise<ActiveWindowDirection | null> {
    if (!this.enabled || this.disposed || this.inFlight) {
      return this.lastEmitted;
    }
    this.inFlight = true;
    try {
      const cached = this.options.getCachedLayout?.() ?? null;
      const layout = cached ?? (await this.options.getLayout().catch(() => null));
      if (!this.enabled || this.disposed || !layout) {
        return this.lastEmitted;
      }

      const activeWin =
        layout.windows.find((w) => w.active && !w.minimized && w.width > 0 && w.height > 0) ??
        null;

      if (!activeWin || isOwnWindow(activeWin, this.ownPid, this.ownApps)) {
        this.emitIfChanged(null, null);
        return null;
      }

      // Skip private/excluded windows (password managers, incognito/private tabs, banking).
      const skip = this.options.skipApps?.() ?? [];
      const policy = this.options.exclusionPolicy?.() ?? null;
      if (
        isPrivate({ app: activeWin.app, title: activeWin.title }, skip) ||
        policy?.isExcluded({ app: activeWin.app, title: activeWin.title }) === true
      ) {
        this.emitIfChanged(null, null);
        return null;
      }

      const stageBounds = resolveStageBoundsFromLayout(
        layout,
        this.options.getStageBounds(),
        this.ownPid,
        this.ownApps,
      );
      if (!stageBounds) {
        this.emitIfChanged(null, null);
        return null;
      }

      const vec = computeActiveWindowDirection({
        stageBounds,
        activeWindowBounds: {
          x: activeWin.x,
          y: activeWin.y,
          width: activeWin.width,
          height: activeWin.height,
        },
        desktopSize: { width: layout.width, height: layout.height },
      });
      if (!vec) {
        this.emitIfChanged(null, null);
        return null;
      }

      // Opaque in-RAM focus change key (never transmitted to renderer).
      const key = `${activeWin.id}:${activeWin.pid}`;
      this.emitIfChanged(vec, key);
      return this.lastEmitted;
    } finally {
      this.inFlight = false;
    }
  }

  private emitIfChanged(vec: { dx: number; dy: number } | null, key: string | null): void {
    if (vec === null) {
      this.lastWindowKey = null;
      if (this.lastEmitted !== null) {
        this.lastEmitted = null;
        this.options.onDirection(null);
      }
      return;
    }

    const switched = key !== this.lastWindowKey;
    if (switched) {
      this.lastWindowKey = key;
      this.windowSeq += 1;
    }

    const movedSignificantly =
      this.lastEmitted === null ||
      Math.abs(vec.dx - this.lastEmitted.dx) >= 0.04 ||
      Math.abs(vec.dy - this.lastEmitted.dy) >= 0.04;

    if (switched || movedSignificantly) {
      const payload: ActiveWindowDirection = {
        dx: vec.dx,
        dy: vec.dy,
        windowSeq: this.windowSeq,
      };
      this.lastEmitted = payload;
      this.options.onDirection(payload);
    }
  }

  private startTimer(): void {
    this.stopTimer();
    this.timer = setInterval(() => {
      void this.pollOnce();
    }, this.pollIntervalMs);
    this.timer.unref();
  }

  private stopTimer(): void {
    if (this.timer !== null) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.enabled = false;
    this.stopTimer();
    this.lastWindowKey = null;
    this.lastEmitted = null;
  }
}

import { createHash } from "node:crypto";
import type { EncryptedStore } from "../encryptedStore.ts";
import type { ExclusionPolicy } from "../exclusionPolicy.ts";
import { detectMemoryPoisoning, type MemoryStore } from "../memory.ts";
import { withoutSecrets } from "../secrets.ts";
import type { HerStore } from "../store.ts";
import { withoutUnseen } from "../unseen.ts";
import { isPrivate } from "../watch.ts";

const MAX_RAM_TIMELINE_ENTRIES = 1000;

export interface ScreenTimelineEntry {
  readonly app: string;
  readonly title: string;
  readonly timestamp: string;
  readonly url?: string;
  readonly path?: string;
}

/** The focused window as the desktop reports it. */
export interface ActiveWindowInfo {
  app: string;
  title: string;
}

/**
 * Where the timeline learns which window has focus. It is only asked while the connector is
 * enabled and started, never while a game is running.
 */
export interface ScreenTimelineObserver {
  /** The focused window now, or null when there is none or it cannot be told. */
  readActiveWindow(): Promise<ActiveWindowInfo | null>;
  /** True while a game is running: the desktop is not looked at then. */
  isGameActive?(): boolean;
  /** How often to look, in milliseconds (default 15 s, at least 1 s). */
  intervalMs?: number;
  /** False to never look on a timer; `observeOnce` still works. */
  autoPoll?: boolean;
}

export const SCREEN_TIMELINE_INTERVAL_MS = 15_000;

export interface ScreenTimelineConnectorOptions {
  dataDir: string;
  memoryStore?: MemoryStore;
  store?: HerStore;
  encryptedStore?: EncryptedStore;
  exclusionPolicy?: ExclusionPolicy;
  enabled?: boolean;
  /** Without one, nothing is observed: entries come only from `recordActivity`. */
  observer?: ScreenTimelineObserver;
}

export type ObserveOutcome =
  "recorded" | "not-started" | "game" | "no-window" | "unchanged" | "skipped";

export class ScreenTimelineConnector {
  readonly kind = "screen_timeline" as const;
  readonly dataDir: string;
  private _enabled: boolean;

  private readonly memoryStore?: MemoryStore;
  private readonly exclusionPolicy?: ExclusionPolicy;
  private readonly recorded: ScreenTimelineEntry[] = [];
  private active = false;
  private readonly observer?: ScreenTimelineObserver;
  private timer: ReturnType<typeof setInterval> | null = null;
  private observing = false;
  /** A digest of the last window looked at, so an unchanged window is not recorded again. */
  private lastSeen: string | null = null;

  constructor(options: ScreenTimelineConnectorOptions) {
    this.dataDir = options.dataDir;
    this.memoryStore = options.memoryStore;
    this.exclusionPolicy = options.exclusionPolicy;
    this._enabled = options.enabled === true;
    this.observer = options.observer;
  }

  /** True while the focused window is being looked at on a timer. */
  get isObserving(): boolean {
    return this.timer !== null;
  }

  get enabled(): boolean {
    return this._enabled;
  }

  get isActive(): boolean {
    return this.active;
  }

  setOptInEnabled(enabled: boolean): void {
    this._enabled = enabled;
    if (!enabled) {
      this.stopTimer();
      this.active = false;
      this.recorded.length = 0;
      this.lastSeen = null;
    }
  }

  /**
   * Forgets everything recorded; returns how many entries there were. The digest of the last
   * window looked at is kept (it holds no words), so a purge is not undone on the next look by
   * the window that is still focused.
   */
  clear(): number {
    const count = this.recorded.length;
    this.recorded.length = 0;
    return count;
  }

  /** Forgets the entries recorded at `timestamp`; returns how many were removed. */
  forgetAt(timestamp: string): number {
    const before = this.recorded.length;
    const kept = this.recorded.filter((entry) => entry.timestamp !== timestamp);
    this.recorded.length = 0;
    this.recorded.push(...kept);
    return before - kept.length;
  }

  private assertEnabled(): void {
    if (!this._enabled) {
      throw new Error("ScreenTimelineConnector is opt-in and currently disabled.");
    }
  }

  async start(): Promise<void> {
    this.assertEnabled();
    this.active = true;
    if (this.observer && this.observer.autoPoll !== false && this.timer === null) {
      const every = Math.max(1000, this.observer.intervalMs ?? SCREEN_TIMELINE_INTERVAL_MS);
      this.timer = setInterval(() => void this.observeOnce().catch(() => undefined), every);
      this.timer.unref?.();
    }
  }

  async stop(): Promise<void> {
    this.stopTimer();
    this.active = false;
    this.recorded.length = 0;
    this.lastSeen = null;
  }

  private stopTimer(): void {
    if (this.timer !== null) clearInterval(this.timer);
    this.timer = null;
  }

  /**
   * Looks once at the focused window and records it in RAM if it changed. Nothing is looked
   * at unless the connector is enabled and started, or while a game is running; private and
   * excluded windows are dropped by `recordActivity`.
   */
  async observeOnce(now: Date = new Date()): Promise<ObserveOutcome> {
    if (!this.observer || !this._enabled || !this.active) return "not-started";
    if (this.observer.isGameActive?.() === true) return "game";
    if (this.observing) return "skipped";
    this.observing = true;
    try {
      const seen = await this.observer.readActiveWindow().catch(() => null);
      // Stopped, disabled or a game started while the desktop was being asked.
      if (!this._enabled || !this.active) return "not-started";
      if (this.observer.isGameActive?.() === true) return "game";
      if (!seen || !seen.app.trim()) return "no-window";
      const digest = createHash("sha256").update(`${seen.app}\u0000${seen.title}`).digest("hex");
      if (digest === this.lastSeen) return "unchanged";
      this.lastSeen = digest;
      const result = await this.recordActivity({
        app: seen.app,
        title: seen.title,
        timestamp: now.toISOString(),
      });
      return result.recorded ? "recorded" : "skipped";
    } finally {
      this.observing = false;
    }
  }

  async captureFrame(): Promise<{ persisted: boolean; recorded: boolean }> {
    this.assertEnabled();
    return { persisted: false, recorded: false };
  }

  private isEntryExcluded(entry: {
    app: string;
    title: string;
    url?: string;
    path?: string;
  }): boolean {
    const policy = this.exclusionPolicy ?? this.memoryStore?.getExclusionPolicy() ?? null;
    if (!policy) return false;
    const app = entry.app.trim();
    const title = entry.title.trim();
    const cleanTitle = withoutSecrets(withoutUnseen(title)).replace(/\s+/g, " ").trim();
    const cleanUrl = entry.url ? withoutSecrets(withoutUnseen(entry.url)).trim() : "";
    const cleanPath = entry.path ? withoutSecrets(withoutUnseen(entry.path)).trim() : "";
    if (
      policy.isExcluded({
        app,
        url: entry.url,
        path: entry.path,
      })
    ) {
      return true;
    }
    if (cleanUrl && policy.isExcluded({ url: cleanUrl })) return true;
    if (cleanPath && policy.isExcluded({ path: cleanPath })) return true;
    const tags = [
      "screen-timeline",
      `app:${app}`,
      ...(entry.url ? [`url:${entry.url}`] : []),
      ...(entry.path ? [`path:${entry.path}`] : []),
      ...(cleanUrl && cleanUrl !== entry.url ? [`url:${cleanUrl}`] : []),
      ...(cleanPath && cleanPath !== entry.path ? [`path:${cleanPath}`] : []),
    ];
    return policy.isMemoryExcluded({
      sourceUri: entry.url ?? entry.path,
      text: title,
      sourceExcerpt: cleanTitle || title,
      points: cleanTitle && cleanTitle !== title ? [cleanTitle] : undefined,
      tags,
    });
  }

  async recordActivity(
    entry: ScreenTimelineEntry,
  ): Promise<{ persisted: boolean; recorded: boolean }> {
    this.assertEnabled();
    const app = entry.app.trim();
    const title = entry.title.trim();
    const timestamp = entry.timestamp.trim() || new Date().toISOString();

    if (
      !app ||
      isPrivate({ app, title }, []) ||
      this.isEntryExcluded({
        app,
        title,
        url: entry.url,
        path: entry.path,
      })
    ) {
      return { persisted: false, recorded: false };
    }

    const cleanTitle = withoutSecrets(withoutUnseen(title)).replace(/\s+/g, " ").trim();
    const cleanUrl = entry.url ? withoutSecrets(withoutUnseen(entry.url)).trim() : "";
    const cleanPath = entry.path ? withoutSecrets(withoutUnseen(entry.path)).trim() : "";
    const poison = detectMemoryPoisoning(
      `${app} ${cleanTitle}`,
      [cleanUrl, cleanPath].filter(Boolean),
    );
    if (poison.poisoned) {
      return { persisted: false, recorded: false };
    }

    const stored: ScreenTimelineEntry = {
      app,
      title: cleanTitle,
      timestamp,
      ...(cleanUrl ? { url: cleanUrl } : {}),
      ...(cleanPath ? { path: cleanPath } : {}),
    };
    while (this.recorded.length >= MAX_RAM_TIMELINE_ENTRIES) {
      this.recorded.shift();
    }
    this.recorded.push(stored);

    return { persisted: false, recorded: true };
  }

  entries(): readonly ScreenTimelineEntry[] {
    return this.recorded.filter((entry) => !this.isEntryExcluded(entry));
  }
}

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

export interface ScreenTimelineConnectorOptions {
  dataDir: string;
  memoryStore?: MemoryStore;
  store?: HerStore;
  encryptedStore?: EncryptedStore;
  exclusionPolicy?: ExclusionPolicy;
  enabled?: boolean;
}

export class ScreenTimelineConnector {
  readonly kind = "screen_timeline" as const;
  readonly dataDir: string;
  private _enabled: boolean;

  private readonly memoryStore?: MemoryStore;
  private readonly exclusionPolicy?: ExclusionPolicy;
  private readonly recorded: ScreenTimelineEntry[] = [];
  private active = false;

  constructor(options: ScreenTimelineConnectorOptions) {
    this.dataDir = options.dataDir;
    this.memoryStore = options.memoryStore;
    this.exclusionPolicy = options.exclusionPolicy;
    this._enabled = options.enabled === true;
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
      this.active = false;
      this.recorded.length = 0;
    }
  }

  /** Forgets everything recorded; returns how many entries there were. */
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
  }

  async stop(): Promise<void> {
    this.active = false;
    this.recorded.length = 0;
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

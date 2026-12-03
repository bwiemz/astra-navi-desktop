import type { EncryptedStore } from "../encryptedStore.ts";
import type { ExclusionPolicy } from "../exclusionPolicy.ts";
import { detectMemoryPoisoning, type MemoryStore } from "../memory.ts";
import { withoutSecrets } from "../secrets.ts";
import type { HerStore } from "../store.ts";
import { withoutUnseen } from "../unseen.ts";
import { isPrivate } from "../watch.ts";

export interface ScreenTimelineEntry {
  readonly app: string;
  readonly title: string;
  readonly timestamp: string;
  readonly url?: string;
  readonly path?: string;
}

export interface ScreenTimelineConnectorOptions {
  dataDir: string;
  memoryStore: MemoryStore;
  store?: HerStore;
  encryptedStore?: EncryptedStore;
  exclusionPolicy?: ExclusionPolicy;
  enabled?: boolean;
}

export class ScreenTimelineConnector {
  readonly kind = "screen_timeline" as const;
  readonly dataDir: string;
  private _enabled: boolean;

  private readonly memoryStore: MemoryStore;
  private readonly store?: HerStore;
  private readonly encryptedStore?: EncryptedStore;
  private readonly exclusionPolicy?: ExclusionPolicy;
  private readonly recorded: ScreenTimelineEntry[] = [];
  private active = false;

  constructor(options: ScreenTimelineConnectorOptions) {
    this.dataDir = options.dataDir;
    this.memoryStore = options.memoryStore;
    this.store = options.store;
    this.encryptedStore = options.encryptedStore ?? options.store?.getEncryptedStore() ?? undefined;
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

  clear(): void {
    this.recorded.length = 0;
  }

  private assertEnabled(): void {
    if (!this._enabled) {
      throw new Error("ScreenTimelineConnector is opt-in and currently disabled.");
    }
  }

  async start(): Promise<void> {
    this.assertEnabled();
    this.store?.ensureM2Tables();
    this.active = true;
  }

  async stop(): Promise<void> {
    this.active = false;
  }

  async captureFrame(): Promise<{ persisted: boolean }> {
    this.assertEnabled();
    return { persisted: this.active && false };
  }

  private isEntryExcluded(entry: {
    app: string;
    title: string;
    url?: string;
    path?: string;
  }): boolean {
    if (!this.exclusionPolicy) return false;
    const app = entry.app.trim();
    const title = entry.title.trim();
    const cleanTitle = withoutSecrets(withoutUnseen(title)).replace(/\s+/g, " ").trim();
    const cleanUrl = entry.url ? withoutSecrets(withoutUnseen(entry.url)).trim() : "";
    const cleanPath = entry.path ? withoutSecrets(withoutUnseen(entry.path)).trim() : "";
    if (
      this.exclusionPolicy.isExcluded({
        app,
        url: entry.url,
        path: entry.path,
      })
    ) {
      return true;
    }
    if (cleanUrl && this.exclusionPolicy.isExcluded({ url: cleanUrl })) return true;
    if (cleanPath && this.exclusionPolicy.isExcluded({ path: cleanPath })) return true;
    const tags = [
      "screen-timeline",
      `app:${app}`,
      ...(entry.url ? [`url:${entry.url}`] : []),
      ...(entry.path ? [`path:${entry.path}`] : []),
      ...(cleanUrl && cleanUrl !== entry.url ? [`url:${cleanUrl}`] : []),
      ...(cleanPath && cleanPath !== entry.path ? [`path:${cleanPath}`] : []),
    ];
    return this.exclusionPolicy.isMemoryExcluded({
      sourceUri: entry.url ?? entry.path,
      text: title,
      sourceExcerpt: cleanTitle || title,
      points: cleanTitle && cleanTitle !== title ? [cleanTitle] : undefined,
      tags,
    });
  }

  async recordActivity(entry: ScreenTimelineEntry): Promise<{ persisted: boolean }> {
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
      return { persisted: false };
    }

    const cleanTitle = withoutSecrets(withoutUnseen(title)).replace(/\s+/g, " ").trim();
    const cleanUrl = entry.url ? withoutSecrets(withoutUnseen(entry.url)).trim() : "";
    const cleanPath = entry.path ? withoutSecrets(withoutUnseen(entry.path)).trim() : "";
    const poison = detectMemoryPoisoning(
      `${app} ${cleanTitle}`,
      [cleanUrl, cleanPath].filter(Boolean),
    );
    if (poison.poisoned) {
      return { persisted: false };
    }

    const memText = cleanTitle
      ? `Screen timeline (${app}): ${cleanTitle} at ${timestamp}`
      : `Screen timeline (${app}) at ${timestamp}`;
    const tags = [
      "screen-timeline",
      `app:${app}`,
      ...(cleanUrl ? [`url:${cleanUrl}`] : []),
      ...(cleanPath ? [`path:${cleanPath}`] : []),
    ];
    const sourceExcerpt = `${app} — ${cleanTitle || "(untitled)"} (${timestamp})`;
    if (
      this.exclusionPolicy?.isMemoryExcluded({
        text: memText,
        tags,
        sourceExcerpt,
      })
    ) {
      return { persisted: false };
    }

    await this.memoryStore.save({
      kind: "episode",
      text: memText,
      source: "imported",
      provenanceClass: "imported",
      trust: "untrusted",
      tainted: true,
      classification: "local-only",
      connectorKind: "screen_timeline",
      tags,
      sourceExcerpt,
      validFrom: timestamp,
      ingestedAt: timestamp,
      enforcePoisonCheck: true,
    });

    if (this.store && this.store.isOpen) {
      const store = this.store;
      store.ensureM2Tables();
      const enc = this.encryptedStore ?? store.getEncryptedStore();
      if (enc) {
        store.together(() => {
          const rowId = store.run(
            `INSERT INTO screen_timeline (app, title, url, path, timestamp, duration_ms)
             VALUES ('', '', '', '', ?, ?)`,
            timestamp,
            0,
          );
          store.run(
            `UPDATE screen_timeline SET app = ?, title = ?, url = ?, path = ? WHERE id = ?`,
            enc.sealField(app, `st:${rowId}:app`),
            cleanTitle ? enc.sealField(cleanTitle, `st:${rowId}:title`) : "",
            cleanUrl ? enc.sealField(cleanUrl, `st:${rowId}:url`) : "",
            cleanPath ? enc.sealField(cleanPath, `st:${rowId}:path`) : "",
            rowId,
          );
        });
      } else {
        store.run(
          `INSERT INTO screen_timeline (app, title, url, path, timestamp, duration_ms)
           VALUES (?, ?, ?, ?, ?, ?)`,
          app,
          cleanTitle,
          cleanUrl,
          cleanPath,
          timestamp,
          0,
        );
      }
    }

    const stored: ScreenTimelineEntry = {
      app,
      title: cleanTitle,
      timestamp,
      ...(cleanUrl ? { url: cleanUrl } : {}),
      ...(cleanPath ? { path: cleanPath } : {}),
    };
    this.recorded.push(stored);

    return { persisted: true };
  }

  entries(): readonly ScreenTimelineEntry[] {
    return this.recorded.filter((entry) => !this.isEntryExcluded(entry));
  }
}

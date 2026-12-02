import { randomUUID } from "node:crypto";
import { chmod, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { ProviderLocality } from "./providers/types.ts";

export interface OfflineState {
  online: boolean;
  mode: "normal" | "offline_reduced";
  reason: string | null;
  forcedOffline: boolean;
  lastCheckedAt: string | null;
  queuedJobs: number;
}

export interface DeferredOutboxJob {
  id: string;
  idempotencyKey: string;
  kind: "web_request" | "cloud_sync" | "remote_mcp" | "cross_device";
  payload: Record<string, unknown>;
  createdAt: string;
  attempts: number;
}

export type OutboxReplayHandler = (job: DeferredOutboxJob) => Promise<boolean>;

export interface OfflineCoordinatorOptions {
  outboxFile?: string;
  forcedOffline?: boolean;
  initialOnline?: boolean;
  probeConnectivity?: () => Promise<boolean>;
  onReplayJob?: OutboxReplayHandler;
  onStateChange?: (state: OfflineState) => void;
}

export class OfflineCoordinator {
  private readonly outboxFile?: string;
  private readonly probeConnectivity?: () => Promise<boolean>;
  private readonly onStateChange?: (state: OfflineState) => void;
  private onReplayJob?: OutboxReplayHandler;
  private online: boolean;
  private forcedOffline: boolean;
  private reason: string | null;
  private lastCheckedAt: string | null = null;
  private outbox: DeferredOutboxJob[] = [];
  private loaded = false;
  private loadPromise: Promise<void> | null = null;
  private writeChain: Promise<void> = Promise.resolve();

  constructor(options: OfflineCoordinatorOptions = {}) {
    this.outboxFile = options.outboxFile;
    this.probeConnectivity = options.probeConnectivity;
    this.onReplayJob = options.onReplayJob;
    this.onStateChange = options.onStateChange;
    this.forcedOffline = options.forcedOffline === true;
    this.online = options.initialOnline ?? true;
    this.reason = this.forcedOffline
      ? "Offline reduced mode forced by user."
      : this.online
        ? null
        : "External connectivity unavailable.";
  }

  setReplayHandler(handler: OutboxReplayHandler): void {
    this.onReplayJob = handler;
  }

  async load(): Promise<void> {
    if (this.loaded || !this.outboxFile) {
      this.loaded = true;
      return;
    }
    const file = this.outboxFile;
    this.loadPromise ??= (async () => {
      try {
        const raw = await readFile(file, "utf8");
        await chmod(file, 0o600).catch(() => undefined);
        const parsed = JSON.parse(raw) as unknown;
        if (Array.isArray(parsed)) {
          const fromDisk = parsed.filter(
            (item): item is DeferredOutboxJob =>
              typeof item === "object" &&
              item !== null &&
              typeof (item as Record<string, unknown>)["id"] === "string" &&
              typeof (item as Record<string, unknown>)["idempotencyKey"] === "string",
          );
          if (this.outbox.length === 0) {
            this.outbox = fromDisk;
          } else {
            const seen = new Set(this.outbox.map((j) => j.idempotencyKey));
            for (const item of fromDisk) {
              if (!seen.has(item.idempotencyKey)) {
                seen.add(item.idempotencyKey);
                this.outbox.push(item);
              }
            }
          }
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
          console.warn(`[offline] failed to load outbox ${file}:`, error);
        }
      } finally {
        this.loaded = true;
      }
    })();
    await this.loadPromise;
  }

  private async persistOutbox(): Promise<void> {
    if (!this.outboxFile) return;
    const file = this.outboxFile;
    const payload = JSON.stringify(this.outbox, null, 2);
    this.writeChain = this.writeChain
      .catch(() => undefined)
      .then(async () => {
        await mkdir(dirname(file), { recursive: true, mode: 0o700 });
        const tmp = `${file}.tmp`;
        await writeFile(tmp, payload, { encoding: "utf8", mode: 0o600 });
        await chmod(tmp, 0o600).catch(() => undefined);
        await rename(tmp, file);
      });
    await this.writeChain;
  }

  getState(): OfflineState {
    const mode: OfflineState["mode"] =
      this.forcedOffline || !this.online ? "offline_reduced" : "normal";
    return {
      online: this.online && !this.forcedOffline,
      mode,
      reason: this.reason,
      forcedOffline: this.forcedOffline,
      lastCheckedAt: this.lastCheckedAt,
      queuedJobs: this.outbox.length,
    };
  }

  isOffline(): boolean {
    return this.forcedOffline || !this.online;
  }

  shouldUseLexicalFallback(): boolean {
    return this.isOffline();
  }

  isProviderLocalityAvailable(locality: ProviderLocality): boolean {
    if (!this.isOffline()) return true;
    return locality === "local-gguf" || locality === "local-loopback";
  }

  shouldSkipRemoteMcp(transport: "stdio" | "http" | "sse"): boolean {
    if (transport === "stdio") return false;
    return this.isOffline();
  }

  guardExternalWebCall(label: string): { allowed: true } | { allowed: false; reason: string } {
    if (!this.isOffline()) return { allowed: true };
    return {
      allowed: false,
      reason: `Offline reduced mode: "${label}" requires external network access and is currently disabled.`,
    };
  }

  setForcedOffline(forced: boolean, reason?: string): OfflineState {
    this.forcedOffline = forced;
    if (forced) {
      this.reason = reason ?? "Offline reduced mode enabled by user.";
    } else if (!this.online) {
      this.reason = "External connectivity unavailable.";
    } else {
      this.reason = null;
    }
    const state = this.getState();
    this.onStateChange?.(state);
    return state;
  }

  setOnline(online: boolean, reason?: string): OfflineState {
    this.online = online;
    this.lastCheckedAt = new Date().toISOString();
    if (this.forcedOffline) {
      this.reason = "Offline reduced mode forced by user.";
    } else if (!online) {
      this.reason = reason ?? "External connectivity lost; running in offline reduced mode.";
    } else {
      this.reason = null;
    }
    const state = this.getState();
    this.onStateChange?.(state);
    return state;
  }

  async checkConnectivity(): Promise<OfflineState> {
    await this.load();
    if (!this.probeConnectivity) {
      this.lastCheckedAt = new Date().toISOString();
      if (!this.isOffline() && this.onReplayJob && this.outbox.length > 0) {
        await this.replayOutbox(this.onReplayJob);
      }
      return this.getState();
    }
    let reachable: boolean;
    try {
      reachable = await this.probeConnectivity();
    } catch {
      reachable = false;
    }
    this.setOnline(reachable);
    if (!this.isOffline() && this.onReplayJob && this.outbox.length > 0) {
      await this.replayOutbox(this.onReplayJob);
    }
    return this.getState();
  }

  async enqueueDeferredJob(input: {
    kind: DeferredOutboxJob["kind"];
    payload: Record<string, unknown>;
    idempotencyKey?: string;
  }): Promise<DeferredOutboxJob> {
    await this.load();
    const key = input.idempotencyKey?.trim() || `${input.kind}:${randomUUID()}`;
    const existing = this.outbox.find((j) => j.idempotencyKey === key);
    if (existing) return existing;

    const job: DeferredOutboxJob = {
      id: randomUUID(),
      idempotencyKey: key,
      kind: input.kind,
      payload: input.payload,
      createdAt: new Date().toISOString(),
      attempts: 0,
    };
    this.outbox.push(job);
    await this.persistOutbox();
    this.onStateChange?.(this.getState());
    return job;
  }

  async listOutbox(): Promise<DeferredOutboxJob[]> {
    await this.load();
    return this.outbox.map((j) => ({ ...j }));
  }

  async replayOutbox(handler?: OutboxReplayHandler): Promise<{
    replayed: number;
    failed: number;
    remaining: number;
    skippedOffline: boolean;
  }> {
    await this.load();
    const fn = handler ?? this.onReplayJob;
    if (this.isOffline()) {
      return {
        replayed: 0,
        failed: 0,
        remaining: this.outbox.length,
        skippedOffline: true,
      };
    }
    if (!fn || this.outbox.length === 0) {
      return {
        replayed: 0,
        failed: 0,
        remaining: this.outbox.length,
        skippedOffline: false,
      };
    }

    let replayed = 0;
    let failed = 0;
    const remaining: DeferredOutboxJob[] = [];
    for (const job of this.outbox) {
      let ok: boolean;
      try {
        ok = await fn(job);
      } catch {
        ok = false;
      }
      if (ok) {
        replayed += 1;
      } else {
        failed += 1;
        remaining.push({ ...job, attempts: job.attempts + 1 });
      }
    }
    this.outbox = remaining;
    await this.persistOutbox();
    this.onStateChange?.(this.getState());
    return {
      replayed,
      failed,
      remaining: remaining.length,
      skippedOffline: false,
    };
  }
}

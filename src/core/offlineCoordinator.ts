import { randomUUID } from "node:crypto";
import { chmod, mkdir, readFile } from "node:fs/promises";
import { networkInterfaces, type NetworkInterfaceInfo } from "node:os";
import { dirname } from "node:path";
import { writeFileDurably } from "./durableFile.ts";
import type { EncryptedStore } from "./encryptedStore.ts";
import type { ProviderLocality } from "./providers/types.ts";
import { SealedDocument } from "./sealedFile.ts";
import { listOfWords, readIfBusyBefore, textsIn, type WordsKept } from "./wordsKept.ts";

export type NetworkInterfacesProvider = () => NodeJS.Dict<NetworkInterfaceInfo[]>;

/** Said when a remote MCP server saved, enabled or approved offline is left to connect later. */
export const REMOTE_MCP_WAITS_OFFLINE =
  "Offline mode is on, so this remote MCP server connects when you are back online " +
  "(astra offline replay, or Replay Outbox in Settings).";

/** Said to a plugin run while offline, for an address away from this computer. */
export const PLUGIN_REMOTE_WAITS_OFFLINE =
  "Offline mode is on, so a plugin reaches only this computer until you are back online " +
  "(astra offline off).";

/**
 * Zero-packet, zero-DNS synchronous check inspecting OS network interfaces.
 * Returns `true` iff at least one non-internal, non-link-local IPv4/IPv6 address exists.
 */
export function hasRoutableNetworkInterface(
  interfacesProvider: NetworkInterfacesProvider = networkInterfaces,
): boolean {
  try {
    const map = interfacesProvider();
    for (const entries of Object.values(map)) {
      if (!entries) continue;
      for (const entry of entries) {
        if (entry.internal) continue;
        const addr = entry.address.trim().toLowerCase();
        if (!addr) continue;
        const fam = entry.family as string | number;
        if (fam === "IPv4" || fam === 4) {
          if (addr.startsWith("169.254.") || addr === "127.0.0.1" || addr === "0.0.0.0") continue;
          return true;
        }
        if (fam === "IPv6" || fam === 6) {
          if (addr === "::1" || addr === "::" || addr.startsWith("fe80:")) continue;
          return true;
        }
      }
    }
    return false;
  } catch {
    return false;
  }
}

export interface OfflineState {
  online: boolean;
  mode: "normal" | "offline_reduced";
  reason: string | null;
  forcedOffline: boolean;
  autoDetect: boolean;
  lastCheckedAt: string | null;
  /**
   * Whether the last connectivity check reached the network (null before one has run). With
   * auto-detection off it is only reported: the app stays online unless forced offline.
   */
  reachable: boolean | null;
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

export type OutboxReplayResult = boolean | "skip";
export type OutboxReplayHandler = (job: DeferredOutboxJob) => Promise<OutboxReplayResult>;

export interface OfflineCoordinatorOptions {
  outboxFile?: string;
  /** With a store the outbox (what waits to be sent) is kept sealed, as `offline-outbox.enc`. */
  encryptedStore?: EncryptedStore;
  forcedOffline?: boolean;
  /** Probe connectivity (`checkConnectivity`). Off unless true. */
  autoDetect?: boolean;
  initialOnline?: boolean;
  probeConnectivity?: () => Promise<boolean>;
  onReplayJob?: OutboxReplayHandler;
  onStateChange?: (state: OfflineState) => void;
}

export class OfflineCoordinator {
  private readonly outboxFile?: string;
  private readonly sealedOutbox: SealedDocument | null;
  private readonly probeConnectivity?: () => Promise<boolean>;
  private readonly onStateChange?: (state: OfflineState) => void;
  private onReplayJob?: OutboxReplayHandler;
  private online: boolean;
  private forcedOffline: boolean;
  private autoDetect: boolean;
  private reason: string | null;
  private lastCheckedAt: string | null = null;
  private reachable: boolean | null = null;
  private outbox: DeferredOutboxJob[] = [];
  private loaded = false;
  private loadPromise: Promise<void> | null = null;
  private writeChain: Promise<void> = Promise.resolve();

  constructor(options: OfflineCoordinatorOptions = {}) {
    this.outboxFile = options.outboxFile;
    this.sealedOutbox =
      options.outboxFile && options.encryptedStore
        ? new SealedDocument(options.outboxFile, options.encryptedStore)
        : null;
    this.probeConnectivity = options.probeConnectivity;
    this.onReplayJob = options.onReplayJob;
    this.onStateChange = options.onStateChange;
    this.forcedOffline = options.forcedOffline === true;
    // Off unless asked for: a caller that does not say gets no probes and no packets.
    this.autoDetect = options.autoDetect === true;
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
        const sealed = this.sealedOutbox;
        let raw: string | null;
        if (sealed) {
          raw = await sealed.read();
        } else {
          raw = await readFile(file, "utf8");
          await chmod(file, 0o600).catch(() => undefined);
        }
        let parsed: unknown = null;
        if (raw !== null) {
          try {
            parsed = JSON.parse(raw) as unknown;
          } catch (error) {
            console.warn(`[offline] failed to load outbox ${file}:`, error);
          }
          if (!Array.isArray(parsed)) {
            // It opened but is not a list she can read (damaged, or written by a newer
            // version): she starts with an empty outbox, and the next save keeps his copy aside.
            sealed?.keepAsideOnNextWrite();
          }
        }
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
    const sealed = this.sealedOutbox;
    this.writeChain = this.writeChain
      .catch(() => undefined)
      .then(async () => {
        if (sealed) {
          await sealed.write(payload);
          return;
        }
        await mkdir(dirname(file), { recursive: true, mode: 0o700 });
        await writeFileDurably(file, payload);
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
      autoDetect: this.autoDetect,
      lastCheckedAt: this.lastCheckedAt,
      reachable: this.reachable,
      queuedJobs: this.outbox.length,
    };
  }

  setAutoDetect(enabled: boolean): OfflineState {
    this.autoDetect = enabled;
    if (!enabled && !this.online) {
      // What auto-detection last saw no longer decides anything, and with it off nothing
      // would ever look again: so the app is not left offline. Forced offline stays.
      this.online = true;
      this.reason = this.forcedOffline ? "Offline reduced mode forced by user." : null;
    }
    const state = this.getState();
    this.onStateChange?.(state);
    return state;
  }

  /** Zero-packet passive interface update without emitting outbound probes. */
  refreshFromNetworkInterfaces(
    interfacesProvider: NetworkInterfacesProvider = networkInterfaces,
  ): OfflineState {
    const hasNic = hasRoutableNetworkInterface(interfacesProvider);
    if (!hasNic) {
      return this.setOnline(false, "No active non-loopback network interface detected.");
    }
    return this.setOnline(true);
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

  async checkConnectivity(options?: { forceProbe?: boolean }): Promise<OfflineState> {
    await this.load();
    if (!this.autoDetect && !options?.forceProbe) {
      return this.getState();
    }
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
    this.reachable = reachable;
    if (this.autoDetect) {
      this.setOnline(reachable);
    } else {
      // A check the user asked for with auto-detection off reports what it found and changes
      // nothing else: with it off nothing would ever look again, so an unreachable result
      // would leave the app offline for good. Offline mode is the user's to force.
      this.lastCheckedAt = new Date().toISOString();
      this.onStateChange?.(this.getState());
    }
    if (reachable && !this.isOffline() && this.onReplayJob && this.outbox.length > 0) {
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

  readonly words: WordsKept = listOfWords<DeferredOutboxJob>({
    ready: async () => {
      await this.load();
      await readIfBusyBefore(this.sealedOutbox, () => {
        this.loaded = false;
        this.loadPromise = null;
        return this.load();
      });
    },
    all: () => this.outbox,
    words: (job) => textsIn(job.payload),
    at: (job) => job.createdAt,
    remove: (gone) => {
      this.outbox = this.outbox.filter((job) => !gone.has(job));
      this.onStateChange?.(this.getState());
    },
    save: () => this.persistOutbox(),
    document: () => this.sealedOutbox,
  });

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
      let outcome: OutboxReplayResult;
      try {
        outcome = await fn(job);
      } catch {
        outcome = false;
      }
      if (outcome === true) {
        replayed += 1;
      } else if (outcome === "skip") {
        remaining.push(job);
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

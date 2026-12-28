import { totalmem } from "node:os";
import {
  computeOnnxPoolRamBudgetBytes,
  DEFAULT_IDLE_SWEEP_INTERVAL_MS,
  DEFAULT_ONNX_IDLE_EVICT_MS,
  MIB,
} from "./tierProfiles.ts";
import type {
  OnnxExecutionProvider,
  OnnxPoolBudgetDecision,
  OnnxPoolOwnerKind,
  OnnxPoolRegistration,
  OnnxPoolSessionEntry,
  OnnxPoolSessionSnapshot,
  OnnxRuntimePoolOptions,
} from "./types.ts";

// --- Shared ONNX Runtime Pool & Idle Eviction Scheduler ------------------

interface InternalOnnxSession {
  id: string;
  label: string;
  owner: OnnxPoolOwnerKind;
  executionProvider: OnnxExecutionProvider;
  estimatedRamBytes: number;
  estimatedVramBytes: number;
  idleEvictMs: number;
  priority: number;
  activeUsers: number;
  registeredAt: number;
  lastUsedAt: number;
  inUse?: () => boolean;
  dispose: () => Promise<void> | void;
  evicting: boolean;
}

/**
 * Shared ONNX runtime session pool tracker + hard RAM cap + LRU idle eviction scheduler
 * (`idleEvictMs = 300_000`). Prevents `LocalEmbedder`, `Sight` (Florence-2), `FastOcr`,
 * `ClipTranscriber`, `LiveSubtitles` (Silero VAD), `OnnxVoice`, and `Listener` from accumulating
 * unbounded RSS on 8–16 GB consumer hosts.
 */
export class OnnxRuntimePool {
  private readonly sessions = new Map<string, InternalOnnxSession>();
  private readonly defaultIdleEvictMs: number;
  private readonly sweepIntervalMs: number;
  private maxRamBytesSource?: number | (() => number);
  private readonly now: () => number;
  private readonly onEvict?: OnnxRuntimePoolOptions["onEvict"];
  private sweepTimer: NodeJS.Timeout | null = null;

  constructor(options: OnnxRuntimePoolOptions = {}) {
    this.defaultIdleEvictMs = Math.max(0, options.defaultIdleEvictMs ?? DEFAULT_ONNX_IDLE_EVICT_MS);
    this.sweepIntervalMs = Math.max(100, options.sweepIntervalMs ?? DEFAULT_IDLE_SWEEP_INTERVAL_MS);
    this.maxRamBytesSource = options.maxRamBytes;
    this.now = options.now ?? (() => Date.now());
    this.onEvict = options.onEvict;
  }

  /** Returns the active hard CPU RAM budget ceiling for all pooled ONNX sessions combined. */
  getMaxRamBytes(): number {
    const raw =
      typeof this.maxRamBytesSource === "function"
        ? this.maxRamBytesSource()
        : this.maxRamBytesSource;
    if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) {
      return Math.round(raw);
    }
    return computeOnnxPoolRamBudgetBytes(totalmem());
  }

  /** Updates the hard ONNX pool RAM cap dynamically (e.g. after hardware profile detection). */
  setMaxRamBytes(limit: number | (() => number) | undefined): void {
    this.maxRamBytesSource = limit;
  }

  /** Returns remaining CPU RAM headroom inside the hard ONNX pool ceiling. */
  remainingRamBytes(): number {
    return Math.max(0, this.getMaxRamBytes() - this.totalRamBytes());
  }

  /**
   * Enforces the hard ONNX pool RAM budget BEFORE allocating a new session:
   * 1. Evicts expired idle sessions (`now - lastUsedAt >= idleEvictMs`).
   * 2. If `totalRamBytes() - existing + request.estimatedRamBytes > maxRamBytes`, evicts idle
   *    (`activeUsers === 0`) sessions in strict LRU order (`lastUsedAt` ascending, tie-breaking by
   *    lowest priority) until the new session fits cleanly inside the RAM cap.
   */
  async prepareAllocation(
    request: Pick<OnnxPoolSessionEntry, "id" | "estimatedRamBytes"> & { label?: string },
  ): Promise<OnnxPoolBudgetDecision> {
    const maxRamBytes = this.getMaxRamBytes();
    const evictedIds: string[] = [];
    let freedBytes = 0;

    // 1. Reclaim any sessions past their idle window first.
    const idleReaped = await this.evictIdle(this.now());
    evictedIds.push(...idleReaped);

    const requestedBytes = Math.max(0, Math.round(request.estimatedRamBytes));
    const existingBytes = this.sessions.get(request.id)?.estimatedRamBytes ?? 0;
    const projectedBefore = Math.max(0, this.totalRamBytes() - existingBytes) + requestedBytes;
    const overflow = projectedBefore - maxRamBytes;

    // 2. Evict least-recently-used idle sessions until the new allocation fits inside the hard cap.
    if (overflow > 0) {
      const pressure = await this.evictForRamPressure(overflow, [request.id], "lru");
      evictedIds.push(...pressure.evictedIds);
      freedBytes += pressure.freedBytes;
    }

    const projectedAfter =
      Math.max(0, this.totalRamBytes() - (this.sessions.get(request.id)?.estimatedRamBytes ?? 0)) +
      requestedBytes;
    const granted = projectedAfter <= maxRamBytes;
    const label = request.label ?? request.id;

    return {
      granted,
      evictedIds,
      freedBytes,
      projectedRamBytes: projectedAfter,
      maxRamBytes,
      reason: granted
        ? `ONNX pool budget granted for "${label}" (${Math.round(projectedAfter / MIB)}/${Math.round(maxRamBytes / MIB)} MiB${evictedIds.length > 0 ? `, evicted: ${evictedIds.join(", ")}` : ""}).`
        : `ONNX pool RAM cap (${Math.round(maxRamBytes / MIB)} MiB) exceeded for "${label}" (projected ${Math.round(projectedAfter / MIB)} MiB; remaining sessions are actively in flight).`,
    };
  }

  /** Runs `prepareAllocation()` pressure eviction first, then registers the session entry. */
  async registerWithBudget(entry: OnnxPoolRegistration): Promise<OnnxPoolBudgetDecision> {
    const decision = await this.prepareAllocation(entry);
    this.register(entry);
    return decision;
  }

  /** Acquires an in-flight lease on `id` for the duration of `fn()`, always releasing in `finally`. */
  async withLease<T>(id: string, fn: () => Promise<T>): Promise<T> {
    const leased = this.acquire(id);
    try {
      return await fn();
    } finally {
      if (leased) this.release(id);
    }
  }

  /** Registers (or refreshes) an active ONNX session in the shared pool. */
  register(entry: OnnxPoolSessionEntry): void {
    const ts = this.now();
    const existing = this.sessions.get(entry.id);
    this.sessions.set(entry.id, {
      id: entry.id,
      label: entry.label,
      owner: entry.owner ?? existing?.owner ?? "other",
      executionProvider: entry.executionProvider,
      estimatedRamBytes: Math.max(0, Math.round(entry.estimatedRamBytes)),
      estimatedVramBytes: Math.max(0, Math.round(entry.estimatedVramBytes ?? 0)),
      idleEvictMs: Math.max(0, entry.idleEvictMs ?? this.defaultIdleEvictMs),
      priority: entry.priority ?? 10,
      activeUsers: existing?.activeUsers ?? 0,
      registeredAt: existing?.registeredAt ?? ts,
      lastUsedAt: ts,
      ...(entry.inUse ? { inUse: entry.inUse } : {}),
      dispose: entry.dispose,
      evicting: false,
    });
  }

  /** Removes a session from tracking without calling `dispose()` (used when caller already disposed it). */
  unregister(id: string): boolean {
    return this.sessions.delete(id);
  }

  /** Marks a session as recently used so its idle eviction countdown resets. */
  touch(id: string): void {
    const entry = this.sessions.get(id);
    if (entry) entry.lastUsedAt = this.now();
  }

  /** Marks a session in-flight so eviction never disposes it mid-inference. */
  acquire(id: string): boolean {
    const entry = this.sessions.get(id);
    if (!entry || entry.evicting) return false;
    entry.activeUsers += 1;
    entry.lastUsedAt = this.now();
    return true;
  }

  /** Releases an in-flight lease on a session and updates `lastUsedAt`. */
  release(id: string): void {
    const entry = this.sessions.get(id);
    if (!entry) return;
    entry.activeUsers = Math.max(0, entry.activeUsers - 1);
    entry.lastUsedAt = this.now();
  }

  has(id: string): boolean {
    return this.sessions.has(id);
  }

  /** Lists snapshots of all currently tracked ONNX sessions. */
  list(): OnnxPoolSessionSnapshot[] {
    return [...this.sessions.values()].map((s) => ({
      id: s.id,
      label: s.label,
      owner: s.owner,
      executionProvider: s.executionProvider,
      estimatedRamBytes: s.estimatedRamBytes,
      estimatedVramBytes: s.estimatedVramBytes,
      idleEvictMs: s.idleEvictMs,
      priority: s.priority,
      activeUsers: s.activeUsers,
      registeredAt: s.registeredAt,
      lastUsedAt: s.lastUsedAt,
    }));
  }

  totalRamBytes(): number {
    let sum = 0;
    for (const s of this.sessions.values()) sum += s.estimatedRamBytes;
    return sum;
  }

  totalVramBytes(): number {
    let sum = 0;
    for (const s of this.sessions.values()) sum += s.estimatedVramBytes;
    return sum;
  }

  /** Starts the periodic `unref()`'d idle eviction sweep timer. */
  startIdleScheduler(sweepIntervalMs = this.sweepIntervalMs): void {
    this.stopIdleScheduler();
    const interval = Math.max(50, sweepIntervalMs);
    this.sweepTimer = setInterval(() => {
      void this.evictIdle();
    }, interval);
    this.sweepTimer.unref();
  }

  /** Stops the periodic idle eviction sweep timer. */
  stopIdleScheduler(): void {
    if (this.sweepTimer) {
      clearInterval(this.sweepTimer);
      this.sweepTimer = null;
    }
  }

  /** Disposes every idle session whose `now - lastUsedAt >= idleEvictMs` and `activeUsers === 0` (oldest LRU first). */
  async evictIdle(nowMs = this.now()): Promise<string[]> {
    const evicted: string[] = [];
    const candidates = [...this.sessions.values()]
      .filter(
        (s) =>
          s.idleEvictMs > 0 &&
          this.isFree(s) &&
          nowMs - s.lastUsedAt >= s.idleEvictMs,
      )
      .sort((a, b) => a.lastUsedAt - b.lastUsedAt || a.priority - b.priority);
    for (const entry of candidates) {
      if (await this.evictEntry(entry, "idle")) {
        evicted.push(entry.id);
      }
    }
    return evicted;
  }

  /**
   * Evicts idle (`activeUsers === 0`) sessions until `bytesToFree` of CPU RAM is reclaimed.
   * Supports `"priority"` (lowest priority then oldest LRU, default) or `"lru"` (oldest LRU then lowest priority).
   */
  async evictForRamPressure(
    bytesToFree: number,
    excludeIds: readonly string[] = [],
    strategy: "priority" | "lru" = "priority",
  ): Promise<{ evictedIds: string[]; freedBytes: number }> {
    const exclude = new Set(excludeIds);
    const candidates = [...this.sessions.values()]
      .filter(
        (s) => !exclude.has(s.id) && s.estimatedRamBytes > 0 && this.isFree(s),
      )
      .sort((a, b) =>
        strategy === "lru"
          ? a.lastUsedAt - b.lastUsedAt || a.priority - b.priority
          : a.priority - b.priority || a.lastUsedAt - b.lastUsedAt,
      );

    let freedBytes = 0;
    const evictedIds: string[] = [];
    for (const entry of candidates) {
      if (freedBytes >= bytesToFree) break;
      if (await this.evictEntry(entry, "ram-pressure")) {
        evictedIds.push(entry.id);
        freedBytes += entry.estimatedRamBytes;
      }
    }
    return { evictedIds, freedBytes };
  }

  /** Evicts lowest-priority / oldest idle GPU sessions until `bytesToFree` of VRAM is reclaimed. */
  async evictForVramPressure(
    bytesToFree: number,
    excludeIds: readonly string[] = [],
  ): Promise<{ evictedIds: string[]; freedBytes: number }> {
    const exclude = new Set(excludeIds);
    const candidates = [...this.sessions.values()]
      .filter(
        (s) => !exclude.has(s.id) && s.estimatedVramBytes > 0 && this.isFree(s),
      )
      .sort((a, b) => a.priority - b.priority || a.lastUsedAt - b.lastUsedAt);

    let freedBytes = 0;
    const evictedIds: string[] = [];
    for (const entry of candidates) {
      if (freedBytes >= bytesToFree) break;
      if (await this.evictEntry(entry, "vram-pressure")) {
        evictedIds.push(entry.id);
        freedBytes += entry.estimatedVramBytes;
      }
    }
    return { evictedIds, freedBytes };
  }

  /** Disposes all tracked ONNX sessions and stops the scheduler. */
  async dispose(): Promise<void> {
    this.stopIdleScheduler();
    const all = [...this.sessions.values()];
    for (const entry of all) {
      await this.evictEntry(entry, "dispose");
    }
  }

  /** Whether nothing needs the session now; one still needed is used as of now. */
  private isFree(session: InternalOnnxSession): boolean {
    if (session.evicting || session.activeUsers > 0) return false;
    if (!session.inUse?.()) return true;
    session.lastUsedAt = this.now();
    return false;
  }

  private async evictEntry(
    entry: InternalOnnxSession,
    reason: "idle" | "ram-pressure" | "vram-pressure" | "dispose",
  ): Promise<boolean> {
    if (entry.evicting || this.sessions.get(entry.id) !== entry) return false;
    entry.evicting = true;
    this.sessions.delete(entry.id);
    try {
      await entry.dispose();
    } catch {
      // Best-effort disposal: session is already removed from pool accounting.
    }
    this.onEvict?.({ id: entry.id, reason });
    return true;
  }
}

import { resolveVramBudgetTierId, type VramBudgetTierId } from "../resourceGovernor.ts";
import { SubWorkerAbortedError } from "./taintAndTools.ts";
import type {
  SubWorkerDecodePolicy,
  SubWorkerDecodePolicyOptions,
  SubWorkerInferenceRoute,
} from "./types.ts";

export const CONSTRAINED_VRAM_MAX_LOCAL_DECODE_SLOTS_VAL = 1;
export const HIGH_VRAM_MAX_LOCAL_DECODE_SLOTS = 2;

/** VRAM tiers where local GPU decode MUST be strictly serialized to `<= 1` active slot. */
export const CONSTRAINED_VRAM_DECODE_TIERS: ReadonlySet<VramBudgetTierId> = new Set([
  "8gb",
  "12gb",
  "16gb",
]);

/** Resolves the hard local decode concurrency ceiling for sub-workers. */
export function resolveSubWorkerDecodePolicyImpl(
  options: SubWorkerDecodePolicyOptions = {},
): SubWorkerDecodePolicy {
  const inferenceRoute: SubWorkerInferenceRoute = options.inferenceRoute ?? "local-gpu";
  const vramTier: VramBudgetTierId =
    options.vramTier ??
    options.resourceGovernor?.getTierProfile().tier ??
    resolveVramBudgetTierId(options.totalVramBytes ?? null, "auto");

  if (inferenceRoute === "local-gpu" && CONSTRAINED_VRAM_DECODE_TIERS.has(vramTier)) {
    return Object.freeze({
      vramTier,
      inferenceRoute,
      maxActiveLocalDecodeSlots: CONSTRAINED_VRAM_MAX_LOCAL_DECODE_SLOTS_VAL,
      serialized: true,
      reason: `Local GPU decode strictly serialized to <= 1 active slot on ${vramTier} VRAM tier to prevent VRAM OOM and interactive chat starvation.`,
    });
  }

  if (options.allowDualDecodeSlots === true) {
    return Object.freeze({
      vramTier,
      inferenceRoute,
      maxActiveLocalDecodeSlots: HIGH_VRAM_MAX_LOCAL_DECODE_SLOTS,
      serialized: false,
      reason:
        inferenceRoute === "local-gpu"
          ? `Permitted 2 concurrent local decode slots on ${vramTier} VRAM tier (>= 24 GB explicitly permitted).`
          : `Permitted 2 concurrent decode slots on ${inferenceRoute} route (explicitly permitted).`,
    });
  }

  return Object.freeze({
    vramTier,
    inferenceRoute,
    maxActiveLocalDecodeSlots: CONSTRAINED_VRAM_MAX_LOCAL_DECODE_SLOTS_VAL,
    serialized: true,
    reason: `Decode serialized to 1 active slot on ${vramTier} (${inferenceRoute}); set allowDualDecodeSlots: true on >= 24 GB / LAN / cloud to enable 2 slots.`,
  });
}

interface DecodeWaiter {
  resolve: (release: () => void) => void;
  reject: (err: Error) => void;
  signal?: AbortSignal;
  onAbort?: () => void;
}

/**
 * Shared local-decode semaphore enforcing `<= 1` active decode slot on `<= 16 GB` VRAM tiers
 * (and `<= 2` when explicitly permitted on `>= 24 GB` / LAN / cloud), with synchronous abort
 * wakeup so `abortAll()` drains pending decode waits in `< 1 ms`.
 */
export class LocalDecodeSemaphore {
  private maxPermits: 1 | 2;
  private active = 0;
  private peakActive = 0;
  private readonly waiters: DecodeWaiter[] = [];

  constructor(maxPermits: 1 | 2) {
    this.maxPermits = maxPermits === 2 ? 2 : 1;
  }

  get maxSlots(): 1 | 2 {
    return this.maxPermits;
  }

  get activeSlots(): number {
    return this.active;
  }

  get peakSlots(): number {
    return this.peakActive;
  }

  get queuedWaiters(): number {
    return this.waiters.length;
  }

  setMaxSlots(next: 1 | 2): void {
    this.maxPermits = next === 2 ? 2 : 1;
    this.drainWaiters();
  }

  acquire(signal?: AbortSignal): Promise<() => void> {
    if (signal?.aborted) {
      const reason =
        signal.reason instanceof SubWorkerAbortedError
          ? signal.reason
          : new SubWorkerAbortedError(
              typeof signal.reason === "string" ? signal.reason : "decode-aborted",
            );
      return Promise.reject(reason);
    }

    if (this.active < this.maxPermits) {
      return Promise.resolve(this.grantPermit());
    }

    return new Promise<() => void>((resolvePromise, rejectPromise) => {
      const waiter: DecodeWaiter = {
        resolve: resolvePromise,
        reject: rejectPromise,
        signal,
      };
      if (signal) {
        const onAbort = (): void => {
          const idx = this.waiters.indexOf(waiter);
          if (idx !== -1) this.waiters.splice(idx, 1);
          const err =
            signal.reason instanceof SubWorkerAbortedError
              ? signal.reason
              : new SubWorkerAbortedError(
                  typeof signal.reason === "string" ? signal.reason : "decode-aborted",
                );
          rejectPromise(err);
        };
        waiter.onAbort = onAbort;
        signal.addEventListener("abort", onAbort, { once: true });
      }
      this.waiters.push(waiter);
    });
  }

  private grantPermit(): () => void {
    this.active += 1;
    if (this.active > this.peakActive) {
      this.peakActive = this.active;
    }
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.active = Math.max(0, this.active - 1);
      this.drainWaiters();
    };
  }

  private drainWaiters(): void {
    while (this.active < this.maxPermits && this.waiters.length > 0) {
      const next = this.waiters.shift();
      if (!next) break;
      if (next.signal && next.onAbort) {
        next.signal.removeEventListener("abort", next.onAbort);
      }
      if (next.signal?.aborted) {
        const err =
          next.signal.reason instanceof SubWorkerAbortedError
            ? next.signal.reason
            : new SubWorkerAbortedError(
                typeof next.signal.reason === "string" ? next.signal.reason : "decode-aborted",
              );
        next.reject(err);
        continue;
      }
      next.resolve(this.grantPermit());
    }
  }
}

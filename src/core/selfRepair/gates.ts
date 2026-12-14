/** Small waiting tools for the repair supervisor: a polling wait and a host-level GPU mutex. */
import type { RepairClock } from "./clock.ts";

/**
 * Waits until the predicate is true, re-checking every `everyMs` on the clock. Resolves true when it
 * holds, false when the signal aborts first. A predicate that throws counts as "not yet".
 */
export async function waitUntil(
  predicate: () => boolean | Promise<boolean>,
  clock: RepairClock,
  signal: AbortSignal,
  everyMs: number,
): Promise<boolean> {
  for (;;) {
    if (signal.aborted) return false;
    if (await holds(predicate)) return !signal.aborted;
    await clock.sleep(everyMs, signal);
  }
}

async function holds(predicate: () => boolean | Promise<boolean>): Promise<boolean> {
  try {
    return await predicate();
  } catch {
    return false;
  }
}

/** One holder at a time. A waiter that is aborted leaves the queue and gets `null`. */
export class AsyncMutex {
  private locked = false;
  private readonly queue: (() => void)[] = [];

  acquire(signal: AbortSignal): Promise<(() => void) | null> {
    if (signal.aborted) return Promise.resolve(null);
    if (!this.locked) {
      this.locked = true;
      return Promise.resolve(this.makeRelease());
    }
    return new Promise<(() => void) | null>((resolve) => {
      const onAbort = (): void => {
        const at = this.queue.indexOf(grant);
        if (at >= 0) this.queue.splice(at, 1);
        resolve(null);
      };
      const grant = (): void => {
        signal.removeEventListener("abort", onAbort);
        resolve(this.makeRelease());
      };
      signal.addEventListener("abort", onAbort, { once: true });
      this.queue.push(grant);
    });
  }

  private makeRelease(): () => void {
    let done = false;
    return () => {
      if (done) return;
      done = true;
      const next = this.queue.shift();
      if (next === undefined) this.locked = false;
      else next();
    };
  }
}

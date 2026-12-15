/**
 * Pure, timer-injected interruption hold for voice barge-in and control-plane coordination.
 *
 * One hold per interruption: the voice side reports listener state into it and the first settle
 * wins. Self-contained so core control separation has zero dependency on IPC channel tables.
 */

export type HoldListenerState = "busy" | "idle" | "called";

export type HoldEnd =
  | "words"
  | "limit"
  | "cap"
  | "stop"
  | "silence_voice"
  | "pointer_takeover"
  | "cancel_task";

/** Unbroken idle listening that ends a hold with no words. */
export const HOLD_IDLE_LIMIT_MS = 3_000;
/** How long a hold waits once the listener has been called to a phrase. */
export const HOLD_CALLED_LIMIT_MS = 10_000;
/** Hard cap on any hold. */
export const HOLD_CAP_MS = 45_000;

export interface HoldTimers {
  now(): number;
  setTimer(fn: () => void, ms: number): unknown;
  clearTimer(handle: unknown): void;
}

export interface InterruptionHold {
  isHeld(): boolean;
  listenerState(): HoldListenerState;
  /** Outcome once settled, or `null` while still held. */
  settledOutcome(): HoldEnd | null;
  /** No-op once settled. */
  setListener(state: HoldListenerState): void;
  /** True only for the first settle. */
  settle(end: HoldEnd): boolean;
  /** Resolves on settle or abort, whichever comes first. */
  wait(signal?: AbortSignal): Promise<void>;
  /** A listener added after the settle is called at once. */
  onSettled(listener: (end: HoldEnd, heldMs: number) => void): void;
  pendingWaits(): number;
}

function defaultTimers(): HoldTimers {
  return {
    now: () => performance.now(),
    setTimer: (fn, ms) => {
      const handle = setTimeout(fn, ms);
      if (typeof handle === "object" && typeof handle.unref === "function") handle.unref();
      return handle;
    },
    clearTimer: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
  };
}

export function createInterruptionHold(timers: Partial<HoldTimers> = {}): InterruptionHold {
  const given = Object.fromEntries(Object.entries(timers).filter(([, fn]) => fn !== undefined));
  const t: HoldTimers = { ...defaultTimers(), ...given };
  const createdAt = t.now();
  const listeners: Array<(end: HoldEnd, heldMs: number) => void> = [];
  const waits = new Set<() => void>();
  let state: HoldListenerState = "busy";
  let outcome: HoldEnd | null = null;
  let heldMs = 0;
  let limitTimer: unknown = null;
  let capTimer: unknown = null;

  function clearLimit(): void {
    if (limitTimer !== null) t.clearTimer(limitTimer);
    limitTimer = null;
  }

  function settle(end: HoldEnd): boolean {
    if (outcome !== null) return false;
    outcome = end;
    heldMs = Math.max(0, t.now() - createdAt);
    clearLimit();
    if (capTimer !== null) t.clearTimer(capTimer);
    capTimer = null;
    for (const release of [...waits]) release();
    // One listener throwing must never stop the rest or block a stop/takeover settle.
    for (const listener of listeners.splice(0)) {
      try {
        listener(end, heldMs);
      } catch (error) {
        console.error("[hold] settle listener failed:", error);
      }
    }
    return true;
  }

  function startLimit(ms: number): void {
    limitTimer = t.setTimer(() => {
      limitTimer = null;
      settle("limit");
    }, ms);
  }

  capTimer = t.setTimer(() => {
    capTimer = null;
    settle("cap");
  }, HOLD_CAP_MS);

  return {
    isHeld: () => outcome === null,
    listenerState: () => state,
    settledOutcome: () => outcome,
    setListener(next) {
      if (outcome !== null) return;
      const wasCalled = state === "called";
      state = next;
      if (next === "idle") {
        if (wasCalled) clearLimit();
        if (limitTimer === null) startLimit(HOLD_IDLE_LIMIT_MS);
      } else if (next === "called") {
        clearLimit();
        startLimit(HOLD_CALLED_LIMIT_MS);
      } else {
        clearLimit();
      }
    },
    settle,
    wait(signal) {
      if (outcome !== null || signal?.aborted) return Promise.resolve();
      return new Promise<void>((resolve) => {
        const release = (): void => {
          waits.delete(release);
          signal?.removeEventListener("abort", release);
          resolve();
        };
        waits.add(release);
        signal?.addEventListener("abort", release, { once: true });
      });
    },
    onSettled(listener) {
      if (outcome !== null) listener(outcome, heldMs);
      else listeners.push(listener);
    },
    pendingWaits: () => waits.size,
  };
}

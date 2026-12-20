/**
 * Injected one-off timers, as `setTimer(fn, ms) => clear` takes them: none fires until a test
 * fires it, so a limit is reached by a call, never by waiting. No real timers.
 */
export interface ManualTimers {
  set: (fn: () => void, ms: number) => () => void;
  /** Resolves once a timer of `ms` is set and not yet fired or cleared. */
  armed: (ms: number) => Promise<void>;
  /** Fires every live timer of `ms`; returns how many fired. */
  fire: (ms: number) => number;
  /** How many timers of `ms` are live. */
  count: (ms: number) => number;
}

export function manualTimers(): ManualTimers {
  const live: { fn: () => void; ms: number }[] = [];
  const waiting: { ms: number; resolve: () => void }[] = [];
  return {
    set: (fn, ms) => {
      const timer = { fn, ms };
      live.push(timer);
      for (const w of waiting.filter((x) => x.ms === ms)) {
        waiting.splice(waiting.indexOf(w), 1);
        w.resolve();
      }
      return () => {
        const i = live.indexOf(timer);
        if (i >= 0) live.splice(i, 1);
      };
    },
    armed: (ms) =>
      live.some((t) => t.ms === ms)
        ? Promise.resolve()
        : new Promise((resolve) => {
            waiting.push({ ms, resolve });
          }),
    fire: (ms) => {
      const due = live.filter((t) => t.ms === ms);
      for (const t of due) {
        live.splice(live.indexOf(t), 1);
        t.fn();
      }
      return due.length;
    },
    count: (ms) => live.filter((t) => t.ms === ms).length,
  };
}

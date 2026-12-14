/** Time for the repair supervisor, so tests can step it by hand. */

export interface RepairClock {
  now(): number;
  /** Resolves (never rejects) when the time has passed or the signal aborts. Check `signal.aborted`. */
  sleep(ms: number, signal: AbortSignal): Promise<void>;
}

/** `onTimer` is a test seam: it is handed every timer so a test can check it is unref'd. */
export function createRealClock(onTimer?: (timer: NodeJS.Timeout) => void): RepairClock {
  return {
    now: () => Date.now(),
    sleep: (ms, signal) =>
      new Promise<void>((resolve) => {
        if (signal.aborted || ms <= 0) {
          resolve();
          return;
        }
        const done = (): void => {
          clearTimeout(timer);
          signal.removeEventListener("abort", done);
          resolve();
        };
        const timer = setTimeout(done, Math.max(0, ms));
        timer.unref();
        onTimer?.(timer);
        signal.addEventListener("abort", done, { once: true });
      }),
  };
}

export const realClock: RepairClock = createRealClock();

type Sleeper = { due: number; seq: number; resolve: () => void };

export class FakeRepairClock implements RepairClock {
  private time: number;
  private seq = 0;
  private sleepers: Sleeper[] = [];

  constructor(startMs = 0) {
    this.time = startMs;
  }

  now(): number {
    return this.time;
  }

  sleep(ms: number, signal: AbortSignal): Promise<void> {
    return new Promise<void>((resolve) => {
      if (signal.aborted || ms <= 0) {
        resolve();
        return;
      }
      const sleeper: Sleeper = {
        due: this.time + Math.max(0, ms),
        seq: this.seq++,
        resolve: () => {
          signal.removeEventListener("abort", onAbort);
          resolve();
        },
      };
      const onAbort = (): void => {
        this.sleepers = this.sleepers.filter((s) => s !== sleeper);
        sleeper.resolve();
      };
      signal.addEventListener("abort", onAbort, { once: true });
      this.sleepers.push(sleeper);
    });
  }

  pendingSleeps(): number {
    return this.sleepers.length;
  }

  /**
   * Steps through due sleepers in time order, letting woken work run (and sleep again) between them.
   * It flushes once with `setImmediate` between wake-ups, so a woken chain that reaches its next
   * sleep only after real I/O needs a further `advance`.
   */
  async advance(ms: number): Promise<void> {
    const target = this.time + Math.max(0, ms);
    await flush();
    for (;;) {
      const next = this.sleepers
        .filter((s) => s.due <= target)
        .sort((a, b) => a.due - b.due || a.seq - b.seq)[0];
      if (next === undefined) break;
      this.sleepers = this.sleepers.filter((s) => s !== next);
      this.time = Math.max(this.time, next.due);
      next.resolve();
      await flush();
    }
    this.time = target;
    await flush();
  }
}

function flush(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

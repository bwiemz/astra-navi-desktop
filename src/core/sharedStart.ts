/**
 * One start of a helper program for everyone who needs it: whoever asks while it starts waits for
 * the same one. It is given up only when nobody waits any more, and until it is really over no
 * other one begins, so there are never two programs at a time.
 */
export class SharedStart<T> {
  private running: { result: Promise<T>; abort: AbortController; waiting: number } | null = null;

  get isRunning(): boolean {
    return this.running !== null && !this.running.abort.signal.aborted;
  }

  /** The result of `start`, or null for a caller whose `signal` said stop first. */
  async join(start: (signal: AbortSignal) => Promise<T>, signal?: AbortSignal): Promise<T | null> {
    while (this.running?.abort.signal.aborted === true) {
      if (
        (await orStopped(
          this.running.result.catch(() => null),
          signal,
        )) === STOPPED
      )
        return null;
    }
    if (signal?.aborted) return null;
    const run = (this.running ??= this.begin(start));
    run.waiting += 1;
    try {
      const result = await orStopped(run.result, signal);
      return result === STOPPED ? null : result;
    } finally {
      run.waiting -= 1;
      if (run.waiting === 0) run.abort.abort();
    }
  }

  /** Gives it up for everyone. */
  cancel(): void {
    this.running?.abort.abort();
  }

  private begin(start: (signal: AbortSignal) => Promise<T>): NonNullable<typeof this.running> {
    const abort = new AbortController();
    // Begun a moment later, so that it is known here before it does anything.
    const result = Promise.resolve()
      .then(() => start(abort.signal))
      .finally(() => {
        this.running = null;
      });
    result.catch(() => undefined);
    return { result, abort, waiting: 0 };
  }
}

const STOPPED = Symbol("stopped");

async function orStopped<T>(
  result: Promise<T>,
  signal: AbortSignal | undefined,
): Promise<T | typeof STOPPED> {
  if (!signal) return result;
  let stop = (): void => undefined;
  const stopped = new Promise<typeof STOPPED>((resolve) => {
    stop = () => resolve(STOPPED);
    if (signal.aborted) stop();
    else signal.addEventListener("abort", stop, { once: true });
  });
  try {
    return await Promise.race([result, stopped]);
  } finally {
    signal.removeEventListener("abort", stop);
  }
}

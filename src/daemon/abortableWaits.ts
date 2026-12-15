// Waits the daemon races against an abort or a time limit, moved unchanged from runtime.ts so
// that file stays under its size ceiling.

/**
 * Settles as `work` does, or rejects the moment `signal` aborts. Abandoned work goes on alone
 * (its own checks stop it), and its later failure is not left unhandled.
 */
export function unlessAborted<T>(
  work: Promise<T>,
  signal: AbortSignal | undefined,
  why: string,
): Promise<T> {
  if (!signal) return work;
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => {
      void work.catch(() => undefined);
      reject(new Error(why));
    };
    if (signal.aborted) {
      onAbort();
      return;
    }
    signal.addEventListener("abort", onAbort, { once: true });
    work.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(error instanceof Error ? error : new Error(String(error)));
      },
    );
  });
}

/** True when `work` settled (either way) within `timeoutMs`; false when time ran out first. */
export async function settledWithin(work: Promise<unknown>, timeoutMs: number): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  const timedOut = new Promise<boolean>((resolve) => {
    timer = setTimeout(() => resolve(false), timeoutMs);
  });
  try {
    return await Promise.race([work.then(() => true).catch(() => true), timedOut]);
  } finally {
    clearTimeout(timer);
  }
}

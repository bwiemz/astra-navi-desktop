/**
 * Lets callers through one at a time, in the order they came; an urgent one goes ahead of those
 * still waiting. For a server that runs a single slot: the wait happens here, before a request is
 * sent, so that its timeout measures the server and not the queue in front of it.
 */
export class TurnQueue {
  private busy = false;
  private readonly waiting: { readonly urgent: boolean; readonly grant: () => void }[] = [];

  /** Resolves with the function that ends the turn, or null when `signal` ends the wait first. */
  take(signal: AbortSignal | undefined, urgent = false): Promise<(() => void) | null> {
    if (signal?.aborted) return Promise.resolve(null);
    if (!this.busy) {
      this.busy = true;
      return Promise.resolve(this.turnEnd());
    }
    return new Promise((resolve) => {
      const leave = (): void => {
        this.waiting.splice(this.waiting.indexOf(entry), 1);
        resolve(null);
      };
      const entry = {
        urgent,
        grant: (): void => {
          signal?.removeEventListener("abort", leave);
          resolve(this.turnEnd());
        },
      };
      signal?.addEventListener("abort", leave, { once: true });
      const behind = urgent ? this.waiting.findIndex((other) => !other.urgent) : -1;
      this.waiting.splice(behind === -1 ? this.waiting.length : behind, 0, entry);
    });
  }

  private turnEnd(): () => void {
    let ended = false;
    return () => {
      if (ended) return;
      ended = true;
      const next = this.waiting.shift();
      if (next) next.grant();
      else this.busy = false;
    };
  }
}

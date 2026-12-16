/**
 * After her data is unlocked over a socket that was opened while it was locked, her start
 * is still reading her files. A call from another client in that time would reach stores
 * that have not been read yet and could save over what is there. Calls wait for that start
 * here, and a start that failed keeps refusing them with its reason.
 */

/** The calls that need nothing of her stores, so they answer at any time. */
export const START_GATE_EXEMPT_METHODS: ReadonlySet<string> = new Set([
  "ping",
  "health",
  "shutdown",
]);

/** How long a call waits for her start before it is told she is still starting. */
export const START_GATE_WAIT_MS = 60_000;

type StartState =
  | { kind: "none" }
  | { kind: "running"; done: Promise<void> }
  | { kind: "done" }
  | { kind: "failed"; reason: string };

export class StartGate {
  private readonly waitMs: number;
  private state: StartState = { kind: "none" };

  constructor(options: { waitMs?: number } = {}) {
    this.waitMs = options.waitMs ?? START_GATE_WAIT_MS;
  }

  /** Calls now wait for `start`. A newer start replaces the one before it. */
  begin(start: Promise<void>): void {
    // Its own handlers: whoever awaits the start sees its error, and the gate never leaves
    // one unhandled.
    const done = start.then(
      () => {
        if (this.state.kind === "running" && this.state.done === done)
          this.state = { kind: "done" };
      },
      (error: unknown) => {
        if (this.state.kind === "running" && this.state.done === done) {
          this.state = {
            kind: "failed",
            reason: error instanceof Error ? error.message : String(error),
          };
        }
      },
    );
    this.state = { kind: "running", done };
  }

  /** Resolves when `method` may run now; rejects when her start failed or is taking too long. */
  async pass(method: string): Promise<void> {
    if (START_GATE_EXEMPT_METHODS.has(method)) return;
    if (this.state.kind === "running") {
      let timer: NodeJS.Timeout | undefined;
      const timedOut = new Promise<"timeout">((resolve) => {
        timer = setTimeout(() => resolve("timeout"), this.waitMs);
      });
      try {
        // A newer start replaces the one waited on: wait again, inside the same bound.
        while (this.state.kind === "running") {
          const waited = this.state.done;
          const winner = await Promise.race([waited.then(() => "finished" as const), timedOut]);
          if (winner === "timeout") {
            throw new Error(
              `She is still starting, so "${method}" did not run. Try again in a moment.`,
            );
          }
        }
      } finally {
        clearTimeout(timer);
      }
    }
    if (this.state.kind === "failed") {
      throw new Error(
        `Her start did not finish (${this.state.reason}), so "${method}" did not run. Restart her to try again.`,
      );
    }
  }
}

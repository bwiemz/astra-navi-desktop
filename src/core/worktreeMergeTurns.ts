import type { CopyMerger } from "./worktreeMerging.ts";

/** Closing the whole app takes at most five seconds. */
const CLOSE_WAITS_MS = 3000;

/**
 * Has merges, and what one that was cut short still needs, done one after the other: two at once
 * would each see the other's half-done work.
 */
export class MergeTurns {
  private readonly merger: CopyMerger;
  private last: Promise<unknown> = Promise.resolve();
  private mergesWaiting = 0;

  constructor(merger: CopyMerger) {
    this.merger = merger;
  }

  merge<T>(work: () => Promise<T>): Promise<T> {
    this.mergesWaiting += 1;
    return this.inTurn(() =>
      work().finally(() => {
        this.mergesWaiting -= 1;
      }),
    );
  }

  /**
   * Ends a merge into a project that was cut short, before anything else is done with it. What
   * the owner is to know when that is not possible is returned (`CopyMerger.settle`).
   */
  async settle(repoRoot: string): Promise<string | null> {
    // Those that wait see to it themselves.
    if (this.mergesWaiting > 0) return null;
    return this.inTurn(() => this.settleNow(repoRoot));
  }

  /** As `settle`, for a merge whose turn it is. */
  settleNow(repoRoot: string): Promise<string | null> {
    return this.merger
      .settle(repoRoot)
      .catch(
        (error: unknown) =>
          `A merge into ${repoRoot} was cut short, and could not be looked at: ${error instanceof Error ? error.message : String(error)}`,
      );
  }

  /**
   * To be told when the app closes. Git goes on when the app is gone, but what comes after it
   * would have to wait for the next start; so this waits for a merge under way, if not for long.
   */
  async close(waitMs = CLOSE_WAITS_MS): Promise<void> {
    this.merger.close();
    let timer: NodeJS.Timeout | undefined;
    const enough = new Promise<void>((done) => {
      timer = setTimeout(done, waitMs);
    });
    await Promise.race([this.last, enough]);
    clearTimeout(timer);
  }

  private inTurn<T>(work: () => Promise<T>): Promise<T> {
    const done = this.last.then(work);
    this.last = done.catch(() => undefined);
    return done;
  }
}

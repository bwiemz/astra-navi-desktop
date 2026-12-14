/**
 * How long a call to her daemon's self-repair RPCs may go unanswered. Her IPC client waits for an
 * answer as long as its connection lasts, and a stalled journal or a hung daemon never closes it:
 * each caller here gives up at a deadline instead, with an error that says so. The call itself is
 * not stopped (her daemon may still finish it), so a caller words a late answer as unknown, not as
 * failed.
 */
import type { RepairClock } from "./clock.ts";

/** A read, a record, a report or a stop: her daemon answers these at once when it is well. */
export const REPAIR_CALL_DEADLINE_MS = 15_000;
/**
 * A retry of her brain moves her replies back to her brain's server, which first waits for her
 * built-in model to leave the graphics card: a load in progress holds that up.
 */
export const REPAIR_RETRY_DEADLINE_MS = 60_000;
/** After this long, a person waiting on a call is told it is still going. */
export const REPAIR_SLOW_NOTE_MS = 2_000;
/** A page that shows her repair state beside other things waits only this long for it. */
export const REPAIR_GLANCE_MS = 2_500;

/** Her daemon did not answer a self-repair call in time. Whether it did the work is not known. */
export class RepairCallLate extends Error {
  readonly method: string;
  readonly afterMs: number;

  constructor(method: string, afterMs: number) {
    super(`Her daemon did not answer ${method} within ${Math.round(afterMs / 1000)} s.`);
    this.name = "RepairCallLate";
    this.method = method;
    this.afterMs = afterMs;
  }
}

/** The deadline of one self-repair RPC. */
export function repairCallDeadline(method: string): number {
  return method === "repair.retry" ? REPAIR_RETRY_DEADLINE_MS : REPAIR_CALL_DEADLINE_MS;
}

export interface RepairDeadlineOptions {
  /** The deadline, when not the method's own. */
  ms?: number;
  /** Called once if no answer has come by `slowMs`; a throw from it is ignored. */
  onSlow?: () => void;
  slowMs?: number;
}

/**
 * `work`'s answer or error, or a `RepairCallLate` at the deadline. Every timer it set is gone once
 * it settles, and an answer that comes after the deadline is dropped unseen.
 */
export async function withRepairDeadline<T>(
  method: string,
  work: Promise<T>,
  clock: RepairClock,
  options: RepairDeadlineOptions = {},
): Promise<T> {
  const ms = options.ms ?? repairCallDeadline(method);
  const settled = new AbortController();
  let giveUp!: (error: RepairCallLate) => void;
  // Never settles when the answer comes first: nothing then waits on it.
  const late = new Promise<never>((_resolve, reject) => {
    giveUp = reject;
  });
  void clock.sleep(ms, settled.signal).then(() => {
    if (!settled.signal.aborted) giveUp(new RepairCallLate(method, ms));
  });
  const { onSlow } = options;
  if (onSlow !== undefined) {
    void clock.sleep(options.slowMs ?? REPAIR_SLOW_NOTE_MS, settled.signal).then(() => {
      if (settled.signal.aborted) return;
      try {
        onSlow();
      } catch {
        // A note that could not be shown changes nothing about the call.
      }
    });
  }
  try {
    return await Promise.race([work, late]);
  } finally {
    settled.abort();
  }
}

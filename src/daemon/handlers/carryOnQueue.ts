import { randomBytes } from "node:crypto";
import type { AgentQueueManager, QueuedTaskWords } from "../../core/agentQueueCore.ts";
import {
  carryOnTitle,
  oneLine,
  type CarryOnJob,
  type CarryOnQueue,
  type CarryOnSettled,
} from "../../core/turnBudget.ts";

/** Runs a queued task as one of her turns (`runQueuedTask` in agencyMissionHandlers.ts). */
export type RunQueuedTask = (
  task: string,
  signal: AbortSignal | undefined,
  jobId: string | undefined,
  onOutsideText: (() => void) | undefined,
  words: QueuedTaskWords,
) => Promise<string>;

/**
 * The queueing behind `continueInBackground.start`, kept out of agencyMissionHandlers.ts so that
 * file stays under its size ceiling (p3ArchitectureBoundaries).
 */
export function queueCarryOnWith(
  getAgentQueue: () => AgentQueueManager | null,
  runQueuedTask: RunQueuedTask,
): CarryOnQueue["start"] {
  /**
   * Queues the chat job "carry on" starts after a budget stop, and calls `onSettled` once it is
   * done, has failed or was cancelled. Null when there is no queue or it refuses the job.
   */
  return async function queueCarryOn(
    job: CarryOnJob,
    onSettled: (outcome: CarryOnSettled) => void,
  ): Promise<{ id: string; title: string } | null> {
    const queue = getAgentQueue();
    if (!queue) return null;
    const { words, task } = job;
    // Named from his words as the queue keeps them: it refuses what does not show.
    const title = carryOnTitle(words);
    // Named here so that its end is heard even when it comes before `enqueue` returns.
    const id = `job-${randomBytes(4).toString("hex")}`;
    /** The queue has told of this job: it holds it, and may have started it. */
    let taken = false;
    const unsubscribe = queue.onEvent(({ type, job: ended }) => {
      if (ended.id !== id) return;
      taken = true;
      if (type !== "done" && type !== "failed" && type !== "cancelled") return;
      unsubscribe();
      onSettled({
        status: type,
        ...(typeof ended.output === "string" ? { output: ended.output } : {}),
        ...(ended.error !== undefined ? { error: ended.error } : {}),
        readOutsideText: ended.readOutsideText === true,
      });
    });
    try {
      const queued = await queue.enqueue({
        id,
        title,
        // His words alone, on one line: what was done can hold text read from outside, and the
        // queue keeps, shows and tells its task before the run marks the job. The turn gets it all.
        task: oneLine(words),
        // No task here: a restart could only run it again without what his turn gave it, so
        // `carryOn` has it fail then (`carryOnRunAfterRestart`) instead of hang as running.
        payload: { title, carryOn: true },
        idempotent: false,
        // His words ride in the brain's continuation map, not in this text of what was done.
        run: ({ job: running, signal, noteOutsideText }) =>
          runQueuedTask(task, signal, running.id, noteOutsideText, "not-his"),
      });
      return { id: queued.id, title: queued.title };
    } catch (error) {
      unsubscribe();
      // Taken and started before it failed (saving it, say): she says it could not start, so
      // it must not run on with no turn to carry it and no report.
      if (taken) void queue.cancel(id).catch(() => undefined);
      console.warn("[agency] could not queue the job to carry on:", error);
      return null;
    }
  };
}

/**
 * The task id a background job's turn runs under. A job queued with an id runs as
 * `queue:<job id>`, one queued without as bare `queue` (agencyMissionHandlers.ts). Both are her
 * background work, not his words, so every check of "is this a background job's turn?" goes
 * through `isQueueTaskId`, and only `queueJobIdOf` reads the job id out of one.
 */

const QUEUE_TASK_ID = /^queue(?::|$)/;
const QUEUE_PREFIX = "queue:";

/** Whether `taskId` marks a background job's turn: `queue`, or `queue:<job id>`. */
export function isQueueTaskId(taskId: string | undefined): boolean {
  return QUEUE_TASK_ID.test(taskId ?? "");
}

/** The job id in `queue:<job id>`, or undefined: bare `queue` has none, and nothing else is a job. */
export function queueJobIdOf(taskId: string | undefined): string | undefined {
  if (!taskId?.startsWith(QUEUE_PREFIX)) return undefined;
  const jobId = taskId.slice(QUEUE_PREFIX.length);
  return jobId.length > 0 ? jobId : undefined;
}

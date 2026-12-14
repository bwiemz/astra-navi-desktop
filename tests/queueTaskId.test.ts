import { describe, expect, it } from "vitest";
import { isQueueTaskId, queueJobIdOf } from "../src/core/queueTaskId.ts";

describe("queue task ids", () => {
  it("marks a background job's turn in both forms: `queue`, and `queue:<job id>`", () => {
    expect(isQueueTaskId("queue")).toBe(true);
    expect(isQueueTaskId("queue:job-1")).toBe(true);
    expect(isQueueTaskId("queue:")).toBe(true);
  });

  it("marks nothing else, however close", () => {
    for (const id of [
      undefined,
      "",
      "default",
      "queued",
      "queues",
      "queue-1",
      " queue",
      "Queue",
      "my-queue:1",
    ]) {
      expect(isQueueTaskId(id), String(id)).toBe(false);
    }
  });

  it("gives the job id only where there is one", () => {
    expect(queueJobIdOf("queue:job-1")).toBe("job-1");
    expect(queueJobIdOf("queue:a:b")).toBe("a:b");
    // A job queued with no id runs as bare `queue`: a background turn, but no job to look up.
    expect(queueJobIdOf("queue")).toBeUndefined();
    expect(queueJobIdOf("queue:")).toBeUndefined();
    expect(queueJobIdOf(undefined)).toBeUndefined();
    expect(queueJobIdOf("default")).toBeUndefined();
    expect(queueJobIdOf("queued:job-1")).toBeUndefined();
  });
});

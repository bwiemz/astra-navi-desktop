/**
 * A call to her daemon's self-repair RPCs never waits for ever: it has an answer, its own error,
 * or a late error at its deadline, and a person waiting is told it is still going. All of it on
 * the fake repair clock: no wall time.
 */
import { describe, expect, it, vi } from "vitest";
import { FakeRepairClock } from "../src/core/selfRepair/clock.ts";
import {
  REPAIR_CALL_DEADLINE_MS,
  REPAIR_RETRY_DEADLINE_MS,
  REPAIR_SLOW_NOTE_MS,
  RepairCallLate,
  repairCallDeadline,
  withRepairDeadline,
} from "../src/core/selfRepair/deadline.ts";

/** A promise this test settles by hand. */
function deferred<T>(): {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (error: unknown) => void;
} {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/** Watches a promise without awaiting it: what it settled to, once it has. */
function watch<T>(promise: Promise<T>): { settled: () => boolean; outcome: () => unknown } {
  let done = false;
  let outcome: unknown;
  promise.then(
    (value) => {
      done = true;
      outcome = value;
    },
    (error: unknown) => {
      done = true;
      outcome = error;
    },
  );
  return { settled: () => done, outcome: () => outcome };
}

describe("the deadlines", () => {
  it("are 15 s for a call and 60 s for a retry, which may wait for her built-in model to leave", () => {
    expect(REPAIR_CALL_DEADLINE_MS).toBe(15_000);
    expect(REPAIR_RETRY_DEADLINE_MS).toBe(60_000);
    expect(REPAIR_SLOW_NOTE_MS).toBe(2_000);
    for (const method of [
      "repair.list",
      "repair.stop",
      "repair.record",
      "repair.report",
      "repair.hostState",
      "repair.fixStats",
      "repair.barred",
    ]) {
      expect(repairCallDeadline(method)).toBe(REPAIR_CALL_DEADLINE_MS);
    }
    expect(repairCallDeadline("repair.retry")).toBe(REPAIR_RETRY_DEADLINE_MS);
  });
});

describe("withRepairDeadline", () => {
  it("passes an answer that comes in time through, and leaves no timer behind", async () => {
    const clock = new FakeRepairClock();
    const answer = deferred<string>();
    const call = watch(withRepairDeadline("repair.list", answer.promise, clock));
    await clock.advance(REPAIR_CALL_DEADLINE_MS - 1);
    answer.resolve("listed");
    await clock.advance(0);
    expect(call.settled()).toBe(true);
    expect(call.outcome()).toBe("listed");
    expect(clock.pendingSleeps()).toBe(0);
  });

  it("passes the call's own error through as it is", async () => {
    const clock = new FakeRepairClock();
    const refused = new Error("Self-repair is turned off in settings.");
    await expect(withRepairDeadline("repair.retry", Promise.reject(refused), clock)).rejects.toBe(
      refused,
    );
    expect(clock.pendingSleeps()).toBe(0);
  });

  it("gives up at the deadline, not a moment before, with a late error naming the call", async () => {
    const clock = new FakeRepairClock();
    const call = watch(withRepairDeadline("repair.list", new Promise(() => undefined), clock));
    await clock.advance(REPAIR_CALL_DEADLINE_MS - 1);
    expect(call.settled()).toBe(false);
    await clock.advance(1);
    expect(call.settled()).toBe(true);
    const late = call.outcome();
    expect(late).toBeInstanceOf(RepairCallLate);
    expect(late).toMatchObject({ method: "repair.list", afterMs: REPAIR_CALL_DEADLINE_MS });
    expect((late as Error).message).toBe("Her daemon did not answer repair.list within 15 s.");
    expect(clock.pendingSleeps()).toBe(0);
  });

  it("gives a retry its own, longer deadline", async () => {
    const clock = new FakeRepairClock();
    const call = watch(withRepairDeadline("repair.retry", new Promise(() => undefined), clock));
    await clock.advance(REPAIR_RETRY_DEADLINE_MS - 1);
    expect(call.settled()).toBe(false);
    await clock.advance(1);
    expect(call.outcome()).toMatchObject({ method: "repair.retry", afterMs: 60_000 });
  });

  it("takes a deadline the caller gives instead", async () => {
    const clock = new FakeRepairClock();
    const call = watch(
      withRepairDeadline("repair.list", new Promise(() => undefined), clock, { ms: 2_500 }),
    );
    await clock.advance(2_499);
    expect(call.settled()).toBe(false);
    await clock.advance(1);
    expect(call.outcome()).toMatchObject({ method: "repair.list", afterMs: 2_500 });
  });

  it("says once that it is still waiting, after the slow mark, and not for a quick answer", async () => {
    const clock = new FakeRepairClock();
    const slow = vi.fn();
    const call = watch(
      withRepairDeadline("repair.list", new Promise(() => undefined), clock, { onSlow: slow }),
    );
    await clock.advance(REPAIR_SLOW_NOTE_MS - 1);
    expect(slow).not.toHaveBeenCalled();
    await clock.advance(1);
    expect(slow).toHaveBeenCalledTimes(1);
    await clock.advance(REPAIR_CALL_DEADLINE_MS);
    expect(slow).toHaveBeenCalledTimes(1);
    expect(call.outcome()).toBeInstanceOf(RepairCallLate);

    const quick = vi.fn();
    const answer = deferred<string>();
    const answered = watch(
      withRepairDeadline("repair.list", answer.promise, clock, { onSlow: quick }),
    );
    answer.resolve("listed");
    await clock.advance(REPAIR_CALL_DEADLINE_MS);
    expect(answered.outcome()).toBe("listed");
    expect(quick).not.toHaveBeenCalled();
    expect(clock.pendingSleeps()).toBe(0);
  });

  it("a slow-mark handler that throws does not change the call's outcome", async () => {
    const clock = new FakeRepairClock();
    const answer = deferred<string>();
    const call = watch(
      withRepairDeadline("repair.list", answer.promise, clock, {
        onSlow: () => {
          throw new Error("the terminal went away");
        },
      }),
    );
    await clock.advance(REPAIR_SLOW_NOTE_MS);
    answer.resolve("listed");
    await clock.advance(0);
    expect(call.outcome()).toBe("listed");
  });

  it("an answer that comes after the deadline changes nothing, and its error goes unseen", async () => {
    const clock = new FakeRepairClock();
    const answer = deferred<string>();
    const call = watch(withRepairDeadline("repair.record", answer.promise, clock));
    await clock.advance(REPAIR_CALL_DEADLINE_MS);
    expect(call.outcome()).toBeInstanceOf(RepairCallLate);
    // Rejected late: vitest fails the run on an unhandled rejection, so this also checks there
    // is none.
    answer.reject(new Error("Daemon IPC connection closed."));
    await clock.advance(0);
    expect(call.outcome()).toBeInstanceOf(RepairCallLate);
  });
});

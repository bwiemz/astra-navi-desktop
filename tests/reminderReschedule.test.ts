/**
 * Moving a reminder (8B-2, spec §7): `ReminderStore.reschedule`, the store's one clock, and the
 * tool word in `settleWhen`'s problem text.
 *
 * How these tests wait (group conditions G16 F1 and adbb97):
 * - A firing test fakes `setTimeout` and so never awaits a real save: `writeFileDurably` retries a
 *   held file on Windows with a real `setTimeout`, which never comes under fake timers. Those tests
 *   save through the injected `write` seam instead.
 * - A test that reads the real file uses the store's injected clock with real timers, and fakes
 *   nothing.
 * - "Not saved" is an injected writer that rejects, never an unwritable folder: chmod does nothing
 *   on Windows or for root, so such a test would pass without testing anything.
 * - Every store is flushed, after the real timers are back, before its folder is removed.
 */
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ReminderStore, settleWhen, type Reminder } from "../src/core/reminders.ts";

interface Deferred {
  promise: Promise<void>;
  resolve: () => void;
  reject: (error: Error) => void;
}

function deferred(): Deferred {
  let resolve: () => void = () => undefined;
  let reject: (error: Error) => void = () => undefined;
  const promise = new Promise<void>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/** A save seam that keeps every payload; its next call can be made to fail, or to wait. */
interface FakeWriter {
  write: (payload: string) => Promise<void>;
  payloads: string[];
  /** Calls that have not settled yet. */
  pending: () => number;
  /** The next call rejects. */
  failNext: () => void;
  /** The next call settles only when the returned deferred does. */
  holdNext: () => Deferred;
}

function fakeWriter(): FakeWriter {
  const payloads: string[] = [];
  let pending = 0;
  let next: Deferred | "fail" | null = null;
  const write = async (payload: string): Promise<void> => {
    payloads.push(payload);
    pending += 1;
    const plan = next;
    next = null;
    try {
      // A real save is never instant. Settling on a later turn of the event loop (setImmediate is
      // not faked here) means a save queued too late is still pending when the test looks.
      await new Promise<void>((resolve) => setImmediate(resolve));
      if (plan === "fail") throw new Error("disk full");
      if (plan) await plan.promise;
    } finally {
      pending -= 1;
    }
  };
  return {
    write,
    payloads,
    pending: () => pending,
    failNext: () => {
      next = "fail";
    },
    holdNext: () => {
      const held = deferred();
      next = held;
      return held;
    },
  };
}

interface SavedFile {
  version: unknown;
  reminders: Reminder[];
}

function parseSaved(text: string | undefined): SavedFile {
  return JSON.parse(text ?? "null") as SavedFile;
}

describe("ReminderStore.reschedule, on the real file (real timers, the store's own clock)", () => {
  let dir: string;
  let file: string;
  let stores: ReminderStore[];
  let clock: number;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "aichan-move-"));
    file = join(dir, "reminders.json");
    stores = [];
    clock = new Date(2026, 10, 20, 15, 0, 0).getTime();
  });
  afterEach(async () => {
    for (const s of stores) {
      s.stop();
      await s.flush();
    }
    await rm(dir, { recursive: true, force: true });
  });
  const store = (onDue: (reminder: Reminder) => void = () => undefined): ReminderStore => {
    const s = new ReminderStore(file, onDue, { now: () => clock });
    stores.push(s);
    return s;
  };
  const onDisk = async (): Promise<SavedFile> => parseSaved(await readFile(file, "utf8"));

  it("reschedule keeps the id, createdAt and what isn't changed", async () => {
    const reminders = store();
    await reminders.start();
    const set = await reminders.add("take the bins out", new Date(clock + 60 * 60_000), true);
    // Later, so a createdAt written afresh would show.
    clock += 5 * 60_000;
    const newDue = new Date(clock + 3 * 60 * 60_000);

    // Blank words keep the old words; daily is not touched.
    const moved = await reminders.reschedule(set.id, { due: newDue, text: "   " });
    const expectedMoved: Reminder = {
      id: set.id,
      text: "take the bins out",
      dueAt: newDue.toISOString(),
      daily: true,
      createdAt: set.createdAt,
    };
    expect(moved).toEqual({ ok: true, reminder: expectedMoved });

    // Only the words this time: the time stays where the move put it.
    const reworded = await reminders.reschedule(set.id, { text: "  put the   bins out " });
    const expectedReworded: Reminder = { ...expectedMoved, text: "put the bins out" };
    expect(reworded).toEqual({ ok: true, reminder: expectedReworded });

    expect(reminders.list()).toEqual([expectedReworded]);
    await reminders.flush();
    expect((await onDisk()).reminders).toEqual([expectedReworded]);
    const again = store();
    await again.start();
    expect(again.list()).toEqual([expectedReworded]);
  });

  it("the file stays version 1", async () => {
    const reminders = store();
    await reminders.start();
    const { id } = await reminders.add("stretch", new Date(clock + 10 * 60_000));
    await reminders.reschedule(id, {
      due: new Date(clock + 20 * 60_000),
      text: "stretch, then walk",
    });
    await reminders.flush();
    const raw = JSON.parse(await readFile(file, "utf8")) as Record<string, unknown> & {
      reminders: Record<string, unknown>[];
    };
    expect(raw.version).toBe(1);
    expect(Object.keys(raw)).toEqual(["version", "reminders"]);
    expect(raw.reminders.map((r) => Object.keys(r).sort())).toEqual([
      ["createdAt", "daily", "dueAt", "id", "text"],
    ]);
  });

  it("a fired one-off is not found", async () => {
    let delivered: (reminder: Reminder) => void = () => undefined;
    const fired = new Promise<Reminder>((resolve) => (delivered = resolve));
    const first = store();
    await first.start();
    const { id } = await first.add("call mom", new Date(clock + 10 * 60_000));
    first.stop();

    // It comes due while the app is closed, and is delivered at the next start.
    clock += 11 * 60_000;
    const second = store((reminder) => delivered(reminder));
    await second.start();
    expect((await fired).id).toBe(id);

    expect(await second.reschedule(id, { due: new Date(clock + 60 * 60_000) })).toEqual({
      ok: false,
      reason: "not-found",
    });
    await second.flush();
    expect(second.list()).toEqual([]);
    expect((await onDisk()).reminders).toEqual([]);
  });
});

describe("ReminderStore.reschedule, firing (fake timers, the injected writer)", () => {
  let dir: string;
  let file: string;
  let due: { reminder: Reminder; late: number }[];
  let stores: ReminderStore[];
  let writer: FakeWriter;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "aichan-move-"));
    file = join(dir, "reminders.json");
    due = [];
    stores = [];
    writer = fakeWriter();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    vi.setSystemTime(new Date(2026, 10, 20, 15, 0, 0));
  });
  afterEach(async () => {
    vi.useRealTimers();
    for (const s of stores) {
      s.stop();
      await s.flush();
    }
    await rm(dir, { recursive: true, force: true });
  });
  const store = (options: { now?: () => number } = {}): ReminderStore => {
    const s = new ReminderStore(file, (reminder, late) => due.push({ reminder, late }), {
      ...options,
      write: writer.write,
    });
    stores.push(s);
    return s;
  };

  it("a moved reminder fires at its new time", async () => {
    const reminders = store();
    await reminders.start();
    const { id } = await reminders.add("check the oven", new Date(Date.now() + 60 * 60_000));

    // Sooner than the next 30 s look at the clock: only re-arming makes it fire on time.
    const moved = await reminders.reschedule(id, { due: new Date(Date.now() + 10_000) });
    expect(moved.ok).toBe(true);
    await vi.advanceTimersByTimeAsync(9_000);
    expect(due).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(due.map((entry) => entry.reminder.id)).toEqual([id]);
    expect(due[0]?.late).toBeLessThan(2_000);
    expect(reminders.list()).toEqual([]);
  });

  it("not saved means not moved", async () => {
    const reminders = store();
    await reminders.start();
    const oldDue = new Date(Date.now() + 60_000);
    const { id } = await reminders.add("check the oven", oldDue);

    writer.failNext();
    const newDue = new Date(Date.now() + 10_000);
    const moved = await reminders.reschedule(id, { due: newDue, text: "check the stew" });
    expect(moved).toEqual({ ok: false, reason: "not-saved" });
    expect(reminders.list().map((r) => [r.id, r.text, r.dueAt])).toEqual([
      [id, "check the oven", oldDue.toISOString()],
    ]);

    // The catch-up save was queued before reschedule resolved, so the caller's flush waits for it:
    // nothing is still being written when the folder would be removed (adbb97 (b), #87).
    await reminders.flush();
    expect(writer.pending()).toBe(0);
    expect(writer.payloads).toHaveLength(3); // the add, the move that failed, the catch-up
    expect(parseSaved(writer.payloads[1]).reminders[0]?.dueAt).toBe(newDue.toISOString());
    expect(parseSaved(writer.payloads[2]).reminders).toEqual(reminders.list());

    // It fires at the old time, not the new one.
    await vi.advanceTimersByTimeAsync(11_000);
    expect(due).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(50_000);
    expect(due.map((entry) => entry.reminder.text)).toEqual(["check the oven"]);
  });

  it("a move that is not saved is re-armed for the old time", async () => {
    const reminders = store();
    await reminders.start();
    const { id } = await reminders.add("check the oven", new Date(Date.now() + 45_000));

    const held = writer.holdNext();
    const moving = reminders.reschedule(id, { due: new Date(Date.now() + 10 * 60_000) });
    // The look at the clock during the write sees the new, later time and waits another 30 s.
    await vi.advanceTimersByTimeAsync(31_000);
    expect(due).toHaveLength(0);
    held.reject(new Error("disk full"));
    expect(await moving).toEqual({ ok: false, reason: "not-saved" });

    // Due at 45 s again, so it fires then, not at the next look at 60 s.
    await vi.advanceTimersByTimeAsync(13_000);
    expect(due).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(due.map((entry) => entry.reminder.id)).toEqual([id]);
    expect(due[0]?.late).toBeLessThan(1_000);
  });

  it("fired during the write is not resurrected", async () => {
    const reminders = store();
    await reminders.start();
    const { id } = await reminders.add("check the oven", new Date(Date.now() + 60 * 60_000));

    const held = writer.holdNext();
    const moving = reminders.reschedule(id, { due: new Date(Date.now() + 10_000) });
    // While the move is being written, the clock passes the new time: the next look at the clock
    // delivers it, and the one-off is gone.
    await vi.advanceTimersByTimeAsync(31_000);
    expect(due.map((entry) => entry.reminder.id)).toEqual([id]);
    expect(reminders.list()).toEqual([]);

    held.reject(new Error("disk full"));
    expect(await moving).toEqual({ ok: false, reason: "not-saved" });
    expect(reminders.list()).toEqual([]);

    await reminders.flush();
    expect(writer.pending()).toBe(0);
    expect(parseSaved(writer.payloads.at(-1)).reminders).toEqual([]);
    await vi.advanceTimersByTimeAsync(2 * 60 * 60_000);
    expect(due).toHaveLength(1);
  });

  it("one injected clock", async () => {
    // Years behind the system clock: by Date.now() this reminder would be long overdue.
    let clock = new Date(2020, 0, 1, 9, 0, 0).getTime();
    const reminders = store({ now: () => clock });
    await reminders.start();
    expect(reminders.now()).toEqual(new Date(clock));
    const set = await reminders.add("drink water", new Date(clock + 60_000));
    expect(set.createdAt).toBe(new Date(clock).toISOString());

    await vi.advanceTimersByTimeAsync(30_000);
    expect(due).toHaveLength(0);
    clock += 61_000;
    await vi.advanceTimersByTimeAsync(30_000);
    expect(due.map((entry) => [entry.reminder.id, entry.late])).toEqual([[set.id, 1_000]]);
  });
});

describe("settleWhen's problem text names the tool that asked", () => {
  const now = new Date(2026, 10, 21, 15, 55, 0);
  const problem = (
    when: Parameters<typeof settleWhen>[0],
    tool?: "set_reminder" | "move",
  ): string => {
    const settled = settleWhen(when, now, tool);
    return "problem" in settled ? settled.problem : `settled at ${settled.due.toISOString()}`;
  };
  // "tomorrow at 8" with a day of minutes beside it: two different times.
  const mismatch = { in_minutes: 1440, at: "08:00" };

  it("settleWhen names move when asked", () => {
    expect(problem(mismatch, "move")).toMatch(/^Nothing was moved: /);
    expect(problem(mismatch, "move")).not.toContain("set_reminder");
    expect(problem(mismatch, "move")).toContain("move");
    const unreadable = problem({ in_minutes: 0, at: "" }, "move");
    expect(unreadable).toMatch(/^That time could not be understood/);
    expect(unreadable).not.toContain("set_reminder");
  });

  it("keeps today's text by default", () => {
    expect(problem(mismatch)).toMatch(/^Nothing was set: /);
    expect(problem(mismatch)).toContain(
      "Call set_reminder again with only the one Captain actually said",
    );
    expect(problem(mismatch, "set_reminder")).toBe(problem(mismatch));
  });
});

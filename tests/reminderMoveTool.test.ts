/**
 * The `reminders` tool's `move` (8B-2, spec section 7): she moves a reminder by id, keeping the
 * id, on the store's own clock. Every store is flushed before its folder is removed, and the
 * clock is the store's injected `now`, never fake timers.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ToolHost } from "../src/core/agentTools.ts";
import {
  changesSomething,
  TOOLS,
  toolVerdict,
  type PolicyContext,
} from "../src/core/permissions.ts";
import { ReminderStore } from "../src/core/reminders.ts";
import { describeRequest } from "../src/core/requestWords.ts";
import { createShipTools, type ShipServices } from "../src/core/shipTools.ts";

const context: PolicyContext = { workspace: "/tmp", home: "/tmp", machines: () => [] };

describe("the reminders tool's move", () => {
  let dir: string;
  let clock: number;
  let store: ReminderStore;
  let orderIds: string[];
  let watchIds: string[];
  /** How many of the next saves reject. */
  let failures: number;

  const call = (input: unknown, tool: string = TOOLS.reminders): Promise<string> => {
    const host: ToolHost = {
      policy: () => context,
      memory: undefined as never,
      learnAddresses: () => undefined,
      noteOutsideText: () => undefined,
      noteChange: () => undefined,
      signal: () => undefined,
      activity: () => undefined,
      ran: () => undefined,
      ask: () => Promise.resolve(true),
      step: () => 1,
    };
    const services = {
      reminders: store,
      missions: undefined as never,
      deckLogFile: join(dir, "log.md"),
      orders: {
        ensureLoaded: () => Promise.resolve(),
        list: () => orderIds.map((id) => ({ id })),
        cancel: () => Promise.resolve(false),
      },
      buildWatch: {
        list: () => watchIds.map((id) => ({ id, status: "watching", promise: "p" })),
        cancel: () => Promise.resolve({ ok: false }),
      },
    } as unknown as ShipServices;
    const handler = createShipTools(host, services)[tool]?.handler as (
      input: unknown,
    ) => Promise<string>;
    return handler(input);
  };

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "aichan-movetool-"));
    clock = new Date(2026, 10, 20, 15, 0, 0).getTime();
    orderIds = [];
    watchIds = [];
    failures = 0;
    store = new ReminderStore(join(dir, "reminders.json"), () => undefined, {
      now: () => clock,
      write: () => {
        if (failures > 0) {
          failures -= 1;
          return Promise.reject(new Error("disk full"));
        }
        return Promise.resolve();
      },
    });
    await store.start();
  });
  afterEach(async () => {
    store.stop();
    await store.flush();
    await rm(dir, { recursive: true, force: true });
  });

  const at = (hour: number, minute = 0): Date => new Date(2026, 10, 20, hour, minute, 0);

  it("replies with the stored time, on the store's clock", async () => {
    const set = await store.add("take the bins out", at(16), false);
    const reply = await call({ move: set.id, at: "18:00", in_minutes: 0 });
    expect(reply).toBe(`Moved reminder [${set.id}] to 18:00 today: take the bins out`);
    // "Today" is judged on the store's clock, not the machine's: a day later it is another date.
    clock = new Date(2026, 10, 22, 9, 0, 0).getTime();
    const later = await call({ move: set.id, at: "2026-11-23 07:30" });
    expect(later).toBe(`Moved reminder [${set.id}] to 07:30 on 2026-11-23: take the bins out`);
  });

  it("says a daily one still repeats daily", async () => {
    const set = await store.add("stretch", at(16), true);
    const reply = await call({ move: set.id, at: "18:00" });
    expect(reply).toBe(`Moved reminder [${set.id}] to 18:00 today, repeating daily: stretch`);
  });

  it("moves by minutes and may change the words", async () => {
    const set = await store.add("bins", at(16), false);
    const reply = await call({ move: set.id, in_minutes: 20, at: "", text: "bins and glass" });
    expect(reply).toBe(`Moved reminder [${set.id}] to 15:20 today: bins and glass`);
  });

  it("never makes a second reminder", async () => {
    const set = await store.add("bins", at(16), false);
    await call({ move: set.id, at: "18:00" });
    expect(store.list()).toHaveLength(1);
    expect(store.list()[0]?.id).toBe(set.id);
    expect(new Date(store.list()[0]?.dueAt ?? 0).getHours()).toBe(18);
  });

  it("will not move a standing order or a build watch", async () => {
    orderIds = ["w-12ab34"];
    watchIds = ["cmt-9f2c11"];
    const cant = "That one can't be moved; cancel it and set a new one.";
    expect(await call({ move: "w-12ab34", at: "18:00" })).toBe(cant);
    expect(await call({ move: "cmt-9f2c11", at: "18:00" })).toBe(cant);
    // Told by membership, not by the id's look: an order id that is not set is just missing.
    expect(await call({ move: "w-nothere", at: "18:00" })).toBe(
      "No reminder has the id w-nothere.",
    );
  });

  it("says so for a missing id", async () => {
    expect(await call({ move: "zzzz", at: "18:00" })).toBe("No reminder has the id zzzz.");
  });

  it("moves an ambiguous clock with the same note set_reminder gives", async () => {
    const set = await store.add("bins", at(16), false);
    const reply = await call({ move: set.id, at: "5:30" });
    expect(reply).toBe(
      `Moved reminder [${set.id}] to 05:30 on 2026-11-21 ("5:30" was read on the 24-hour clock, so that is in the morning; tell Captain which, in case the other was meant): bins`,
    );
  });

  it("set_reminder gives the ambiguous-clock note it always gave", async () => {
    // set_reminder settles the time on the machine's clock, so the day it names may vary.
    const set = (at: string): Promise<string> =>
      call({ text: "bins", at, in_minutes: 0 }, TOOLS.setReminder);
    const morning = await set("5:30");
    expect(morning).toMatch(
      /^Reminder \[[0-9a-f]+\] set for 05:30 (?:today|on \d{4}-\d\d-\d\d) \(/,
    );
    expect(morning).toContain(
      ' ("5:30" was read on the 24-hour clock, so that is in the morning; tell Captain which, in case the other was meant): bins',
    );
    expect(await set("12:15")).toContain(
      ' ("12:15" was read on the 24-hour clock, so that is after noon; tell Captain which, in case the other was meant): bins',
    );
    expect(await set("17:30")).not.toContain("24-hour clock");
  });

  it("never tells a small model to call set_reminder when the times disagree", async () => {
    const set = await store.add("bins", at(16), false);
    const reply = await call({ move: set.id, at: "18:00", in_minutes: 5 });
    expect(reply).toMatch(/^Nothing was moved/);
    expect(reply).not.toContain("set_reminder");
    expect(store.list()[0]?.dueAt).toBe(at(16).toISOString());
  });

  it("needs a time", async () => {
    const set = await store.add("bins", at(16), false);
    expect(await call({ move: set.id })).toMatch(/could not be understood/);
  });

  it("keeps the old time when the change could not be saved", async () => {
    const set = await store.add("bins", at(16), false);
    // The first save rejects; the store's catch-up save then succeeds.
    failures = 1;
    expect(await call({ move: set.id, at: "18:00" })).toBe(
      `Nothing was moved: the change could not be saved, so reminder [${set.id}] keeps its old time.`,
    );
    expect(store.list()[0]?.dueAt).toBe(at(16).toISOString());
    // afterEach flushes the catch-up save before the folder goes.
  });

  it("lets cancel win when a call carries both", async () => {
    const set = await store.add("bins", at(16), false);
    expect(await call({ cancel: set.id, move: set.id, at: "18:00" })).toBe(
      `Cancelled reminder ${set.id}.`,
    );
    expect(store.list()).toHaveLength(0);
  });
});

describe("move's permissions and card", () => {
  it("is gated by cancel's rule", async () => {
    const after = { ...context, readOutsideText: true };
    expect(await toolVerdict(TOOLS.reminders, { move: "ab12", at: "18:00" }, context)).toEqual({
      decision: "allow",
    });
    expect(await toolVerdict(TOOLS.reminders, { move: "ab12", at: "18:00" }, after)).toMatchObject({
      decision: "ask",
    });
    // Local models send an empty cancel beside a real move; that must not slip past the gate.
    expect(
      await toolVerdict(TOOLS.reminders, { cancel: "", move: "ab12", at: "18:00" }, after),
    ).toMatchObject({ decision: "ask" });
    expect(changesSomething(TOOLS.reminders, { move: "ab12", at: "18:00" })).toBe(true);
    expect(changesSomething(TOOLS.reminders, { move: "" })).toBe(false);
  });

  it("shows the move card", () => {
    const byClock = describeRequest(TOOLS.reminders, { move: "ab12", at: "18:00", in_minutes: 0 });
    expect(byClock).toEqual({
      title: "Move this reminder?",
      detail: "ab12",
      note: "New time: at 18:00.",
    });
    expect(describeRequest(TOOLS.reminders, { move: "ab12", in_minutes: 20 }).note).toBe(
      "New time: in 20 minutes.",
    );
    expect(
      describeRequest(TOOLS.reminders, { move: "ab12", at: "18:00", text: "bins and glass" }).note,
    ).toBe("New time: at 18:00. New words: bins and glass");
    for (const text of ["", "  "]) {
      expect(
        describeRequest(TOOLS.reminders, { move: "ab12", at: "18:00", in_minutes: 0, text }).note,
      ).toBe("New time: at 18:00.");
    }
    // Local models send every field: an empty at beside in_minutes 0 names no time.
    expect(describeRequest(TOOLS.reminders, { move: "ab12", at: "", in_minutes: 0 }).note).toBe(
      "New time: at an unstated time.",
    );
  });

  it("names what the handler will do when cancel and move both come", () => {
    expect(
      describeRequest(TOOLS.reminders, { cancel: "ab12", move: "ab12", at: "18:00" }).title,
    ).toBe("Cancel this reminder?");
  });
});

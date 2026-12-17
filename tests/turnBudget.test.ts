import { describe, expect, it } from "vitest";
import {
  BUDGET_DECLINE_RESULT,
  DEFAULT_TURN_BUDGETS,
  OFFER_LAPSE_MS,
  WRAP_UP_LINES,
  CARRY_ON_STOPPED_BY_RESTART,
  budgetKindOf,
  carryOnRunAfterRestart,
  carryOnTitle,
  createTurnBudget,
  cutWhole,
  matchesCarryOn,
  oneLine,
} from "../src/core/turnBudget";
import { hasUnseen } from "../src/core/unseen";

function fakeClocks() {
  const t = { mono: 1_000, wall: 1_700_000_000_000 };
  return {
    t,
    now: () => t.mono,
    wallNow: () => t.wall,
    advance(ms: number) {
      t.mono += ms;
      t.wall += ms;
    },
  };
}

describe("createTurnBudget", () => {
  it("the first call always goes ahead and starts the clock", () => {
    const c = fakeClocks();
    const b = createTurnBudget({ kind: "spoken", limitMs: 1_000, now: c.now, wallNow: c.wallNow });
    c.advance(5_000);
    expect(b.noteCallStarting("web_search")).toBe("go");
    expect(b.usedMs()).toBe(0);
    expect(b.isStopped()).toBe(false);
  });

  it("a call past the limit is declined, then the next one stops", () => {
    const c = fakeClocks();
    const b = createTurnBudget({ kind: "typed", limitMs: 1_000, now: c.now, wallNow: c.wallNow });
    let fired = 0;
    b.onStop(() => {
      fired += 1;
    });
    expect(b.noteCallStarting("a")).toBe("go");
    c.advance(1_001);
    const declinedAt = c.t.wall;
    expect(b.noteCallStarting("b")).toBe("decline");
    expect(fired).toBe(0);
    c.advance(50);
    expect(b.noteCallStarting("c")).toBe("stop");
    expect(b.notStarted()).toEqual(["b", "c"]);
    expect(b.isStopped()).toBe(true);
    expect(b.stoppedAt()).toBe(declinedAt);
    expect(fired).toBe(1);
  });

  it("onStop returns an unsubscribe function", () => {
    const c = fakeClocks();
    const b = createTurnBudget({ kind: "typed", limitMs: 10, now: c.now, wallNow: c.wallNow });
    let fired = 0;
    const off = b.onStop(() => {
      fired += 1;
    });
    off();
    b.noteCallStarting("a");
    c.advance(11);
    b.noteCallStarting("b");
    b.noteCallStarting("c");
    expect(fired).toBe(0);
  });

  it("paused time is not counted", () => {
    const c = fakeClocks();
    const b = createTurnBudget({ kind: "spoken", limitMs: 1_000, now: c.now, wallNow: c.wallNow });
    expect(b.noteCallStarting("a")).toBe("go");
    b.pause();
    c.advance(10_000);
    b.resume();
    c.advance(500);
    expect(b.usedMs()).toBe(500);
    expect(b.noteCallStarting("b")).toBe("go");
  });

  it("nested pauses stay paused until every one is resumed", () => {
    const c = fakeClocks();
    const b = createTurnBudget({ kind: "spoken", limitMs: 1_000, now: c.now, wallNow: c.wallNow });
    b.noteCallStarting("a");
    b.pause();
    b.pause();
    b.resume();
    c.advance(5_000);
    expect(b.usedMs()).toBe(0);
    b.resume();
    c.advance(200);
    expect(b.usedMs()).toBe(200);
  });

  it("shouldWrapUp is false before the first call and true past the limit", () => {
    const c = fakeClocks();
    const b = createTurnBudget({ kind: "event", limitMs: 1_000, now: c.now, wallNow: c.wallNow });
    c.advance(9_000);
    expect(b.shouldWrapUp()).toBe(false);
    expect(b.isStopped()).toBe(false);
    b.noteCallStarting("a");
    c.advance(900);
    expect(b.shouldWrapUp()).toBe(false);
    c.advance(200);
    const at = c.t.wall;
    expect(b.shouldWrapUp()).toBe(true);
    expect(b.isStopped()).toBe(true);
    expect(b.stoppedAt()).toBe(at);
    expect(b.notStarted()).toEqual([]);
  });

  it("elapsed uses the monotonic clock and never goes negative", () => {
    const c = fakeClocks();
    const b = createTurnBudget({ kind: "away", limitMs: 1_000, now: c.now, wallNow: c.wallNow });
    b.noteCallStarting("a");
    c.t.mono -= 5_000;
    expect(b.usedMs()).toBeGreaterThanOrEqual(0);
    c.t.mono += 5_000;
    c.t.wall += 3_600_000;
    expect(b.usedMs()).toBe(0);
    expect(b.noteCallStarting("b")).toBe("go");
  });
});

describe("budgetKindOf", () => {
  it("follows the precedence", () => {
    const base = { event: false, spoken: false };
    expect(budgetKindOf({ ...base, taskId: "queue:abc", spoken: true })).toBeNull();
    // A job queued with no id runs as bare `queue`, and is just as much a background job.
    expect(budgetKindOf({ ...base, taskId: "queue", spoken: true })).toBeNull();
    expect(budgetKindOf({ ...base, taskId: "queued", spoken: true })).toBe("spoken");
    expect(budgetKindOf({ ...base, away: true, spoken: true })).toBe("away");
    expect(budgetKindOf({ ...base, event: true })).toBe("event");
    expect(budgetKindOf({ ...base, spoken: true })).toBe("spoken");
    expect(budgetKindOf(base)).toBe("typed");
    expect(budgetKindOf({ ...base, event: true, correction: true, spoken: true })).toBe("spoken");
    expect(budgetKindOf({ ...base, event: true, correction: true })).toBe("typed");
  });
});

describe("constants", () => {
  it("DEFAULT_TURN_BUDGETS has the agreed values", () => {
    expect(DEFAULT_TURN_BUDGETS).toEqual({
      spoken: 20_000,
      typed: 120_000,
      event: 30_000,
      away: 600_000,
    });
    expect(OFFER_LAPSE_MS).toBe(120_000);
  });

  it("the decline result reads as a failure", () => {
    expect(BUDGET_DECLINE_RESULT.startsWith("That failed:")).toBe(true);
    expect(BUDGET_DECLINE_RESULT).toBe(
      "That failed: there is no time left in this reply to start this. Stop using tools now and answer with what you have: say what you found and what you did not get to. Do not end with a question.",
    );
  });

  it("the wrap-up has a tool-free line for each finding it folds, none asking for a tool", () => {
    for (const found of ["claimed", "looked", "unchecked", "stopped", "sum"]) {
      const line = WRAP_UP_LINES[found];
      expect(line, found).toBeTruthy();
      expect(line).not.toMatch(/tools? (are|is) allowed|call (the|a|any) tool/i);
    }
    expect(WRAP_UP_LINES["no-way"]).toBeUndefined();
  });
});

describe("matchesCarryOn", () => {
  it("takes only the named phrases", () => {
    for (const ok of [
      "carry on",
      "Carry on.",
      "yes, keep going",
      "please finish it",
      "Do it!",
      "yeah go ahead",
      "continue, thanks",
      "go ahead please",
    ]) {
      expect(matchesCarryOn(ok), ok).toBe(true);
    }
    expect(matchesCarryOn("Astra, go ahead please", "Astra")).toBe(true);
    for (const no of [
      "yes",
      "yeah",
      "sure",
      "ok",
      "carry on with the email and also check X",
      "",
      "no",
    ]) {
      expect(matchesCarryOn(no), no).toBe(false);
    }
    expect(matchesCarryOn("Astra, go ahead please")).toBe(false);
  });
});

describe("the carry-on job's text", () => {
  it("cutWhole never parts the halves of an emoji, and counts the mark", () => {
    const before = "a".repeat(79);
    expect(cutWhole(`${before}😀 more`, 80)).toBe(`${before}😀`);
    expect(`${before}😀 more`.slice(0, 80)).not.toBe(`${before}😀`);
    expect(cutWhole(`${"b".repeat(118)}😀😀 more`, 120, "…")).toBe(`${"b".repeat(118)}😀…`);
    expect(cutWhole("short", 120, "…")).toBe("short");
    expect(cutWhole("x".repeat(121), 120, "…")).toHaveLength(120);
  });

  it("oneLine leaves nothing the queue refuses", () => {
    expect(oneLine("Check ☀️ the\nforecast\t now")).toBe("Check ☀ the forecast now");
    expect(oneLine("a\u200db\u202ec")).toBe("a b c");
    expect(hasUnseen(oneLine("Plan for 👨‍👩‍👧 \ud800 ok"))).toBe(false);
  });

  it("carryOnTitle is his words on one line, cut at 80 without a space at the end", () => {
    expect(carryOnTitle("Add up\nthe invoices.")).toBe("Add up the invoices.");
    expect(carryOnTitle(`${"word ".repeat(16)}and more`)).toBe("word ".repeat(16).trimEnd());
    expect(Array.from(carryOnTitle("😀".repeat(100)))).toHaveLength(80);
  });
});

describe("a carry-on job after a restart", () => {
  it("fails at once, saying why, and only for a job marked carryOn", async () => {
    const run = carryOnRunAfterRestart({ title: "Add up the invoices.", carryOn: true });
    if (!run) throw new Error("no run for a carry-on job");
    await expect(run()).rejects.toThrow(CARRY_ON_STOPPED_BY_RESTART);
    expect(carryOnRunAfterRestart({ title: "Add up the invoices." })).toBeUndefined();
    expect(carryOnRunAfterRestart({ carryOn: "true" })).toBeUndefined();
    expect(carryOnRunAfterRestart(undefined)).toBeUndefined();
  });
});

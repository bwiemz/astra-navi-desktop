import { describe, expect, it } from "vitest";
import { createRealClock, FakeRepairClock } from "../src/core/selfRepair/clock.ts";
import type { JournalRecord } from "../src/core/selfRepair/journal.ts";
import {
  RepairSupervisor,
  type RepairFix,
  type RepairJournalLike,
  type RepairTarget,
} from "../src/core/selfRepair/supervisor.ts";
import type { RepairChangedEvent } from "../src/shared/repairEvents.ts";
import type { RepairJob } from "../src/core/selfRepair/journal.ts";

const SIG = { target: "brain", errorClass: "exit" } as const;

type Stats = Map<string, { verified: number; failedInARow: number }>;

class FakeJournal implements RepairJournalLike {
  records: JournalRecord[] = [];
  stats: Stats = new Map();
  barredIds = new Set<string>();
  saved = 0;
  /** When set, appends of this record type wait for `release()`. */
  holdType: string | null = null;
  /** Appends of these record types reject. */
  failTypes = new Set<string>();
  failStats = false;
  private held: (() => void)[] = [];
  log: string[] = [];

  async append(r: JournalRecord): Promise<void> {
    if (r.t === this.holdType) {
      await new Promise<void>((resolve) => this.held.push(resolve));
    }
    if (this.failTypes.has(r.t)) throw new Error(`disk full (${r.t})`);
    this.records.push(r);
    this.log.push(`append:${r.t}`);
  }
  release(): void {
    for (const r of this.held.splice(0)) r();
  }
  async whenSaved(): Promise<void> {
    this.saved += 1;
    this.log.push("saved");
  }
  fixStats(): Promise<Stats> {
    if (this.failStats) return Promise.reject(new Error("daemon unreachable"));
    return Promise.resolve(this.stats);
  }
  barred(): Promise<Set<string>> {
    return Promise.resolve(this.barredIds);
  }
  types(): string[] {
    return this.records.map((r) => r.t);
  }
}

function fix(id: string, over: Partial<RepairFix> = {}, run?: () => Promise<void>): RepairFix {
  return {
    id,
    gpu: false,
    restartType: false,
    run: run ?? (() => Promise.resolve()),
    ...over,
  };
}

type VerifyFn = (n: number, signal: AbortSignal) => Promise<{ ok: boolean; what: string }>;

function makeTarget(
  fixes: RepairFix[],
  verify: VerifyFn,
  timeoutMs = 1000,
): RepairTarget & { verifyCalls: number } {
  const t = {
    id: { kind: "brain" } as const,
    probe: () => Promise.resolve({ state: "ok" } as const),
    fixes: () => fixes,
    verifyCalls: 0,
    verify(signal: AbortSignal) {
      t.verifyCalls += 1;
      return verify(t.verifyCalls, signal);
    },
    verifyUsesGpu: false,
    verifyTimeoutMs: timeoutMs,
  };
  return t;
}

const never: VerifyFn = () => Promise.resolve({ ok: false, what: "check" });
const always: VerifyFn = () => Promise.resolve({ ok: true, what: "check" });

function setup(opts: { max?: () => number | Promise<number>; journal?: FakeJournal } = {}) {
  const clock = new FakeRepairClock();
  const journal = opts.journal ?? new FakeJournal();
  const outcomes: RepairJob[] = [];
  const sup = new RepairSupervisor({
    host: "daemon",
    journal,
    clock,
    maxAttempts: opts.max ?? (() => 10),
    gpuFree: () => true,
    onOutcome: (j) => outcomes.push(j),
  });
  const events: RepairChangedEvent[] = [];
  sup.on((e) => events.push(e));
  return { clock, journal, sup, events, outcomes };
}

function fixOrder(journal: FakeJournal): string[] {
  return journal.records.flatMap((r) => (r.t === "attempt-start" ? [r.fix] : []));
}

function waits(journal: FakeJournal): number[] {
  return journal.records.flatMap((r) => (r.t === "attempt-start" ? [r.waitMs] : []));
}

describe("RepairSupervisor job loop", () => {
  it("ends fixed after 2 attempts when the second fix verifies, in start/end order", async () => {
    const { sup, journal, clock, events, outcomes } = setup();
    sup.addTarget(
      makeTarget([fix("a"), fix("b")], (n) =>
        n === 2 ? always(n, undefined as never) : never(n, undefined as never),
      ),
    );
    const p = sup.runJob("brain", SIG, "hint");
    expect(await p).toBe("fixed");
    expect(journal.types()).toEqual([
      "job-start",
      "attempt-start",
      "attempt-end",
      "attempt-start",
      "attempt-end",
      "job-end",
    ]);
    const end = journal.records.at(-1);
    expect(end).toMatchObject({ t: "job-end", outcome: "fixed", fixThatWorked: "b" });
    expect(journal.records[0]).toMatchObject({ t: "job-start", host: "daemon" });
    expect(events.map((e) => e.phase)).toEqual(["started", "attempt", "attempt", "fixed"]);
    expect(events.map((e) => e.attempt)).toEqual([0, 1, 2, 2]);
    expect(events.every((e) => e.maxAttempts === 10 && e.kind === "brain")).toBe(true);
    expect(outcomes).toHaveLength(1);
    expect(outcomes[0]).toMatchObject({ outcome: "fixed", fixThatWorked: "b", host: "daemon" });
    expect(outcomes[0]?.attempts.map((a) => a.result)).toEqual(["failed", "verified"]);
    expect(clock.pendingSleeps()).toBe(0);
  });

  it("tries the learned best fix first, then the ladder, then restart fixes with growing waits", async () => {
    const journal = new FakeJournal();
    journal.stats = new Map([
      ["c", { verified: 3, failedInARow: 0 }],
      ["b", { verified: 5, failedInARow: 1 }],
    ]);
    const { sup, clock } = setup({ journal, max: () => 20 });
    sup.addTarget(
      makeTarget(
        [
          fix("a", { restartType: true }),
          fix("b"),
          fix("c", { restartType: true }),
          fix("w", { restartType: true, workaround: true }),
        ],
        never,
      ),
    );
    const p = sup.runJob("brain", SIG, "h");
    await clock.advance(0);
    for (let i = 0; i < 20; i++) await clock.advance(300_000);
    expect(await p).toBe("gave_up");
    expect(fixOrder(journal).slice(0, 8)).toEqual(["c", "a", "b", "w", "a", "c", "a", "c"]);
    expect(waits(journal).slice(0, 10)).toEqual([
      0, 0, 0, 0, 10_000, 30_000, 60_000, 120_000, 300_000, 300_000,
    ]);
    expect(fixOrder(journal)).toHaveLength(20);
  });

  it("ties on verified go to ladder order; no learned fix when none has a verified run", async () => {
    const journal = new FakeJournal();
    journal.stats = new Map([
      ["b", { verified: 2, failedInARow: 0 }],
      ["c", { verified: 2, failedInARow: 0 }],
    ]);
    const first = setup({ journal });
    first.sup.addTarget(makeTarget([fix("a"), fix("b"), fix("c")], always));
    await first.sup.runJob("brain", SIG, "h");
    expect(fixOrder(journal)).toEqual(["b"]);

    const j2 = new FakeJournal();
    j2.stats = new Map([["b", { verified: 0, failedInARow: 0 }]]);
    const second = setup({ journal: j2 });
    second.sup.addTarget(makeTarget([fix("a"), fix("b")], always));
    await second.sup.runJob("brain", SIG, "h");
    expect(fixOrder(j2)).toEqual(["a"]);
  });

  it.each([
    [3, 3],
    [10, 10],
    [20, 20],
    [1, 3],
    [99, 20],
  ])("limit %i gives up after %i attempts", async (limit, expected) => {
    const { sup, clock, journal, events } = setup({ max: () => limit });
    sup.addTarget(makeTarget([fix("a", { restartType: true })], never));
    const p = sup.runJob("brain", SIG, "h");
    for (let i = 0; i < 30; i++) await clock.advance(300_000);
    expect(await p).toBe("gave_up");
    expect(fixOrder(journal)).toHaveLength(expected);
    expect(events.at(-1)).toMatchObject({ phase: "gave_up", maxAttempts: expected });
  });

  it("gives up early when the sequence runs out (no restart-type fixes)", async () => {
    const { sup, journal } = setup({ max: () => 10 });
    sup.addTarget(makeTarget([fix("a"), fix("b")], never));
    expect(await sup.runJob("brain", SIG, "h")).toBe("gave_up");
    expect(fixOrder(journal)).toEqual(["a", "b"]);
  });

  it("lowering maxAttempts mid-job gives up at the next step", async () => {
    let limit = 10;
    const { sup, journal } = setup({ max: () => limit });
    sup.addTarget(
      makeTarget([fix("a"), fix("b"), fix("c"), fix("d"), fix("e")], (n) => {
        if (n === 3) limit = 3;
        return never(n, undefined as never);
      }),
    );
    expect(await sup.runJob("brain", SIG, "h")).toBe("gave_up");
    expect(fixOrder(journal)).toHaveLength(3);
  });

  it("a workaround that verifies ends worked_around", async () => {
    const { sup, journal } = setup();
    sup.addTarget(makeTarget([fix("w", { workaround: true })], always));
    expect(await sup.runJob("brain", SIG, "h")).toBe("worked_around");
    expect(journal.records.at(-1)).toMatchObject({ outcome: "worked_around", fixThatWorked: "w" });
  });

  it("leaves a barred fix out entirely", async () => {
    const journal = new FakeJournal();
    journal.barredIds = new Set(["a"]);
    const { sup, outcomes } = setup({ journal });
    sup.addTarget(makeTarget([fix("a"), fix("b")], always));
    expect(await sup.runJob("brain", SIG, "h")).toBe("fixed");
    expect(fixOrder(journal)).toEqual(["b"]);
    expect(outcomes[0]?.attempts).toHaveLength(1);
  });

  it("awaits attempt-start before the fix runs", async () => {
    const journal = new FakeJournal();
    journal.holdType = "attempt-start";
    const { sup, clock } = setup({ journal });
    sup.addTarget(
      makeTarget(
        [
          fix("a", {}, () => {
            journal.log.push("run");
            return Promise.resolve();
          }),
        ],
        always,
      ),
    );
    const p = sup.runJob("brain", SIG, "h");
    await clock.advance(0);
    expect(journal.log).not.toContain("run");
    journal.release();
    await p;
    expect(journal.log.indexOf("append:attempt-start")).toBeLessThan(journal.log.indexOf("run"));
  });

  it("a fix that throws is failed with no verify", async () => {
    const { sup, outcomes } = setup();
    const t = makeTarget([fix("a", {}, () => Promise.reject(new Error("boom")))], always);
    sup.addTarget(t);
    await sup.runJob("brain", SIG, "h");
    expect(t.verifyCalls).toBe(0);
    expect(outcomes[0]?.attempts[0]).toMatchObject({ result: "failed", verify: null });
  });

  it("times out a verify that never settles and waits for it before the next attempt", async () => {
    const { sup, clock, journal } = setup();
    let release: (() => void) | undefined;
    let secondRan = false;
    const t = makeTarget(
      [
        fix("a"),
        fix("b", {}, () => {
          secondRan = true;
          return Promise.resolve();
        }),
      ],
      (n, signal) =>
        n === 1
          ? new Promise((resolve) => {
              // Settles only when the test says so, even after it is told to abort.
              signal.addEventListener("abort", () => undefined);
              release = () => resolve({ ok: true, what: "late" });
            })
          : always(n, signal),
      500,
    );
    sup.addTarget(t);
    const p = sup.runJob("brain", SIG, "h");
    await clock.advance(0);
    await clock.advance(500);
    expect(secondRan).toBe(false);
    expect(journal.types().filter((x) => x === "attempt-end")).toHaveLength(0);
    release?.();
    expect(await p).toBe("fixed");
    expect(secondRan).toBe(true);
    const ends = journal.records.filter((r) => r.t === "attempt-end");
    expect(ends[0]).toMatchObject({ result: "failed", verify: null });
    expect(ends[1]).toMatchObject({ result: "verified" });
  });

  it("stop() during a 300 s wait cancels, records host-stop, awaits whenSaved, leaves no sleep", async () => {
    const { sup, clock, journal, events } = setup({ max: () => 10 });
    sup.addTarget(makeTarget([fix("a", { restartType: true })], never));
    const p = sup.runJob("brain", SIG, "h");
    for (const ms of [0, 10_000, 30_000, 60_000, 120_000]) await clock.advance(ms);
    expect(clock.pendingSleeps()).toBe(1);
    const stopped = sup.stop();
    await clock.advance(0);
    await stopped;
    expect(await p).toBe("cancelled");
    expect(journal.records.filter((r) => r.t === "job-end")).toHaveLength(1);
    expect(journal.records.at(-1)).toMatchObject({ t: "host-stop", host: "daemon" });
    expect(journal.log.at(-1)).toBe("saved");
    expect(events.at(-1)?.phase).toBe("cancelled");
    expect(clock.pendingSleeps()).toBe(0);
  });

  it("stop() does not wait for a fix that ignores its abort", async () => {
    const { sup, clock } = setup();
    sup.addTarget(makeTarget([fix("a", {}, () => new Promise<void>(() => undefined))], always));
    const p = sup.runJob("brain", SIG, "h");
    await clock.advance(0);
    await sup.stop();
    expect(await p).toBe("cancelled");
  });

  it("stop() does not wait for a verify that ignores its abort", async () => {
    const { sup, clock } = setup();
    sup.addTarget(makeTarget([fix("a")], () => new Promise(() => undefined)));
    const p = sup.runJob("brain", SIG, "h");
    await clock.advance(0);
    await sup.stop();
    expect(await p).toBe("cancelled");
    expect(clock.pendingSleeps()).toBe(0);
  });

  it("runJob after stop() resolves cancelled and writes nothing", async () => {
    const { sup, journal } = setup();
    sup.addTarget(makeTarget([fix("a")], always));
    await sup.stop();
    const before = journal.records.length;
    expect(await sup.runJob("brain", SIG, "h")).toBe("cancelled");
    expect(journal.records).toHaveLength(before);
  });

  it("removeTarget mid-job ends the job cancelled", async () => {
    const { sup, clock } = setup();
    sup.addTarget(makeTarget([fix("a", {}, () => new Promise<void>(() => undefined))], always));
    const p = sup.runJob("brain", SIG, "h");
    await clock.advance(0);
    sup.removeTarget("brain");
    expect(await p).toBe("cancelled");
    expect(() => sup.runJob("brain", SIG, "h")).toThrow(/unknown/);
  });

  it("throws for an unknown key and shares one job per key", async () => {
    const { sup } = setup();
    expect(() => sup.runJob("nope", SIG, "h")).toThrow();
    sup.addTarget(makeTarget([fix("a")], always));
    const a = sup.runJob("brain", SIG, "h");
    const b = sup.runJob("brain", SIG, "h");
    expect(b).toBe(a);
    await a;
  });
});

describe("RepairSupervisor failure handling", () => {
  it("an attempt-start write failure never runs the fix and ends gave_up with the reason", async () => {
    const journal = new FakeJournal();
    journal.failTypes.add("attempt-start");
    const { sup, events, outcomes } = setup({ journal });
    let ran = false;
    sup.addTarget(
      makeTarget(
        [
          fix("a", {}, () => {
            ran = true;
            return Promise.resolve();
          }),
        ],
        always,
      ),
    );
    expect(await sup.runJob("brain", SIG, "h")).toBe("gave_up");
    expect(ran).toBe(false);
    expect(outcomes).toHaveLength(1);
    expect(events.at(-1)?.phase).toBe("gave_up");
    expect(journal.records.at(-1)).toMatchObject({ t: "job-end", outcome: "gave_up" });
    expect(outcomes[0]?.detail).toContain("disk full");
  });

  it("a write that fails after stop() aborted the job ends cancelled, never gave_up", async () => {
    const journal = new FakeJournal();
    journal.holdType = "attempt-start";
    journal.failTypes.add("attempt-start");
    const { sup, clock, events, outcomes } = setup({ journal });
    let ran = false;
    sup.addTarget(
      makeTarget(
        [
          fix("a", {}, () => {
            ran = true;
            return Promise.resolve();
          }),
        ],
        always,
      ),
    );
    const p = sup.runJob("brain", SIG, "h");
    await clock.advance(0);
    const stopped = sup.stop();
    journal.release();
    await stopped;
    expect(await p).toBe("cancelled");
    expect(ran).toBe(false);
    expect(outcomes[0]?.outcome).toBe("cancelled");
    expect(outcomes[0]?.detail).toContain("disk full");
    expect(events.at(-1)?.phase).toBe("cancelled");
  });

  it("a job-start write failure resolves gave_up with the event and onOutcome, writing nothing", async () => {
    const journal = new FakeJournal();
    journal.failTypes.add("job-start");
    const { sup, events, outcomes } = setup({ journal });
    sup.addTarget(makeTarget([fix("a")], always));
    expect(await sup.runJob("brain", SIG, "h")).toBe("gave_up");
    expect(journal.records).toHaveLength(0);
    expect(outcomes).toHaveLength(1);
    expect(events.map((e) => e.phase)).toEqual(["gave_up"]);
  });

  it("a job-end write failure still sends the event and onOutcome", async () => {
    const journal = new FakeJournal();
    journal.failTypes.add("job-end");
    const { sup, events, outcomes } = setup({ journal });
    sup.addTarget(makeTarget([fix("a")], always));
    expect(await sup.runJob("brain", SIG, "h")).toBe("fixed");
    expect(outcomes).toHaveLength(1);
    expect(events.at(-1)?.phase).toBe("fixed");
  });

  it("maxAttempts rejecting mid-job keeps the last good value", async () => {
    let calls = 0;
    const { sup, journal, events } = setup({
      max: () => {
        calls += 1;
        if (calls > 2) return Promise.reject(new Error("daemon unreachable"));
        return 4;
      },
    });
    sup.addTarget(makeTarget([fix("a"), fix("b"), fix("c"), fix("d"), fix("e"), fix("f")], never));
    expect(await sup.runJob("brain", SIG, "h")).toBe("gave_up");
    expect(fixOrder(journal)).toHaveLength(4);
    expect(events.every((e) => e.maxAttempts === 4)).toBe(true);
  });

  it("maxAttempts failing from the start uses the default of 10", async () => {
    const { sup, journal } = setup({ max: () => Promise.reject(new Error("down")) });
    const ids = Array.from({ length: 12 }, (_, k) => `f${k}`);
    sup.addTarget(
      makeTarget(
        ids.map((id) => fix(id)),
        never,
      ),
    );
    expect(await sup.runJob("brain", SIG, "h")).toBe("gave_up");
    expect(fixOrder(journal)).toHaveLength(10);
  });

  it("fixStats rejecting runs the ladder with no learned fix", async () => {
    const journal = new FakeJournal();
    journal.failStats = true;
    journal.stats = new Map([["b", { verified: 9, failedInARow: 0 }]]);
    const { sup } = setup({ journal });
    sup.addTarget(makeTarget([fix("a"), fix("b")], never));
    expect(await sup.runJob("brain", SIG, "h")).toBe("gave_up");
    expect(fixOrder(journal)).toEqual(["a", "b"]);
  });

  it("a throwing onOutcome does not affect the job", async () => {
    const clock = new FakeRepairClock();
    const journal = new FakeJournal();
    const sup = new RepairSupervisor({
      host: "daemon",
      journal,
      clock,
      maxAttempts: () => 10,
      gpuFree: () => true,
      onOutcome: () => {
        throw new Error("handler broke");
      },
    });
    sup.addTarget(makeTarget([fix("a")], always));
    expect(await sup.runJob("brain", SIG, "h")).toBe("fixed");
    expect(journal.records.at(-1)).toMatchObject({ t: "job-end", outcome: "fixed" });
  });

  it("stop() resolves and still flushes when the host-stop append rejects", async () => {
    const journal = new FakeJournal();
    journal.failTypes.add("host-stop");
    const { sup } = setup({ journal });
    await sup.stop();
    expect(journal.saved).toBe(1);
  });
});

describe("clock", () => {
  it("FakeRepairClock advance chains sleeps and resolves aborted sleeps at once", async () => {
    const clock = new FakeRepairClock(100);
    const order: number[] = [];
    const ctl = new AbortController();
    void clock.sleep(10, ctl.signal).then(async () => {
      order.push(clock.now());
      await clock.sleep(5, ctl.signal);
      order.push(clock.now());
    });
    await clock.advance(20);
    expect(order).toEqual([110, 115]);
    expect(clock.now()).toBe(120);
    const ctl2 = new AbortController();
    const done = clock.sleep(1000, ctl2.signal);
    expect(clock.pendingSleeps()).toBe(1);
    ctl2.abort();
    await done;
    expect(clock.pendingSleeps()).toBe(0);
  });

  it("realClock timers are unref'd and cleared on abort", async () => {
    const timers: NodeJS.Timeout[] = [];
    const clock = createRealClock((t) => timers.push(t));
    const ctl = new AbortController();
    const p = clock.sleep(3_600_000, ctl.signal);
    expect(timers).toHaveLength(1);
    expect(timers[0]?.hasRef()).toBe(false);
    ctl.abort();
    await p;
  });
});

import { describe, expect, it } from "vitest";
import { createRealClock, FakeRepairClock } from "../src/core/selfRepair/clock.ts";
import { RepairHistoryUnreadable, type JournalRecord } from "../src/core/selfRepair/journal.ts";
import { spokenReport } from "../src/core/selfRepair/report.ts";
import {
  FIX_TIMEOUT_MS,
  GATE_RECHECK_MS,
  GPU_BARRED_NOTE,
  GPU_UNKNOWN_NOTE,
  HELD_BACK_NOTE,
  IN_USE_NOTE,
  IN_USE_WAIT_CAP_MS,
  RepairStepSkipped,
  RepairSupervisor,
  STUCK_NOTE,
  STUCK_SETTLE_MS,
  WORKS_NOW_NOTE,
  type RepairFix,
  type RepairJournalLike,
  type RepairTarget,
  type SupervisorOptions,
} from "../src/core/selfRepair/supervisor.ts";
import {
  voiceTarget,
  type VoiceRepairApi,
} from "../src/core/selfRepair/targets/voiceAndHearing.ts";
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
  /** `barred` refuses, as the real journal does once its log could not be read (Minor 5). */
  failBarred = false;
  private held: (() => void)[] = [];
  private waiters: { match: (r: JournalRecord) => boolean; resolve: (r: JournalRecord) => void }[] =
    [];
  log: string[] = [];

  async append(r: JournalRecord): Promise<void> {
    if (r.t === this.holdType) {
      await new Promise<void>((resolve) => this.held.push(resolve));
    }
    if (this.failTypes.has(r.t)) throw new Error(`disk full (${r.t})`);
    this.records.push(r);
    this.log.push(`append:${r.t}`);
    for (const w of [...this.waiters]) {
      if (!w.match(r)) continue;
      this.waiters.splice(this.waiters.indexOf(w), 1);
      w.resolve(r);
    }
  }
  /** The first record `match` accepts, already written or still to come: a journal event. */
  recorded(match: (r: JournalRecord) => boolean): Promise<JournalRecord> {
    const seen = this.records.find(match);
    if (seen !== undefined) return Promise.resolve(seen);
    return new Promise((resolve) => this.waiters.push({ match, resolve }));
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
  /** The next `barred` calls refuse with these, in order: a link that dropped (NB4). */
  barredRefusals: Error[] = [];
  barredCalls = 0;
  barred(): Promise<Set<string>> {
    this.barredCalls += 1;
    if (this.failBarred) return Promise.reject(new RepairHistoryUnreadable());
    const refusal = this.barredRefusals.shift();
    if (refusal !== undefined) return Promise.reject(refusal);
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

function setup(
  opts: {
    max?: () => number | Promise<number>;
    journal?: FakeJournal;
    over?: Partial<SupervisorOptions>;
  } = {},
) {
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
    ...opts.over,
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

  it("isRunning is true only while the target's job runs", async () => {
    const { sup, clock } = setup();
    sup.addTarget(makeTarget([fix("a", { restartType: true })], never));
    expect(sup.isRunning("brain")).toBe(false);
    const p = sup.runJob("brain", SIG, "h");
    expect(sup.isRunning("brain")).toBe(true);
    await clock.advance(0);
    for (let i = 0; i < 20 && sup.isRunning("brain"); i++) await clock.advance(300_000);
    await p;
    expect(sup.isRunning("brain")).toBe(false);
  });

  it("never puts a workaround first, however often it worked (G23 Q2)", async () => {
    const journal = new FakeJournal();
    journal.stats = new Map([
      ["w", { verified: 9, failedInARow: 0 }],
      ["b", { verified: 1, failedInARow: 0 }],
    ]);
    const first = setup({ journal });
    first.sup.addTarget(makeTarget([fix("a"), fix("b"), fix("w", { workaround: true })], always));
    await first.sup.runJob("brain", SIG, "h");
    expect(fixOrder(journal)).toEqual(["b"]);

    // Only the workaround has a record: the ladder runs in its own order, the workaround last.
    const j2 = new FakeJournal();
    j2.stats = new Map([["w", { verified: 9, failedInARow: 0 }]]);
    const second = setup({ journal: j2 });
    second.sup.addTarget(makeTarget([fix("a"), fix("w", { workaround: true })], always));
    await second.sup.runJob("brain", SIG, "h");
    expect(fixOrder(j2)).toEqual(["a"]);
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

  it("with the repair log unreadable, leaves every GPU fix out and runs the rest (Minor 5)", async () => {
    const journal = new FakeJournal();
    journal.failBarred = true;
    const { sup } = setup({ journal });
    sup.addTarget(makeTarget([fix("gpu", { gpu: true }), fix("cpu")], always));
    expect(await sup.runJob("brain", SIG, "h")).toBe("fixed");
    expect(fixOrder(journal)).toEqual(["cpu"]);
  });

  it("with only GPU fixes and the log unreadable, gives up at once and says why (Minor 5)", async () => {
    const journal = new FakeJournal();
    journal.failBarred = true;
    const { sup, outcomes } = setup({ journal });
    sup.addTarget(makeTarget([fix("gpu", { gpu: true })], always));
    expect(await sup.runJob("brain", SIG, "h")).toBe("gave_up");
    expect(fixOrder(journal)).toEqual([]);
    const [job] = outcomes;
    expect(job).toMatchObject({ attempts: [], detail: GPU_BARRED_NOTE });
    expect(spokenReport(job as RepairJob, "my brain")).toContain("there was no fix I could try");
  });

  it("a history read that fails for another reason is asked again, and the GPU fix runs once it answers (NB4)", async () => {
    const journal = new FakeJournal();
    journal.barredRefusals = [new Error("Daemon IPC connection closed."), new Error("Timed out")];
    const { sup, clock } = setup({ journal });
    sup.addTarget(makeTarget([fix("gpu", { gpu: true }), fix("cpu")], always));
    const start = clock.now();
    expect(await drive(clock, sup.runJob("brain", SIG, "h"))).toBe("fixed");
    expect(fixOrder(journal)).toEqual(["gpu"]);
    expect(journal.barredCalls).toBe(3);
    expect(journal.records.find((r) => r.t === "attempt-start")?.at).toBe(
      start + 2 * GATE_RECHECK_MS,
    );
  });

  it("a history read that keeps failing leaves GPU fixes out of that job only, in words that do not blame the log (NB4)", async () => {
    const journal = new FakeJournal();
    journal.barredRefusals = Array.from({ length: 100 }, () => new Error("Timed out"));
    const { sup, clock, outcomes } = setup({ journal });
    sup.addTarget(makeTarget([fix("gpu", { gpu: true })], always));
    const start = clock.now();
    expect(await drive(clock, sup.runJob("brain", SIG, "h"))).toBe("gave_up");
    const [job] = outcomes;
    expect(job).toMatchObject({ attempts: [], detail: GPU_UNKNOWN_NOTE });
    expect(job?.detail).not.toMatch(/could not be read/);
    // Asked again for a minute, then given up on for this job.
    expect((job?.endedAt ?? 0) - start).toBe(60_000);

    // Nothing is latched: the next job asks again, and runs its GPU fix on the answer.
    journal.barredRefusals = [];
    expect(await sup.runJob("brain", SIG, "h")).toBe("fixed");
    expect(fixOrder(journal)).toEqual(["gpu"]);
  });

  it("the journal's own answer, known by its words alone as the daemon's socket carries it, is not asked again (NB4)", async () => {
    const journal = new FakeJournal();
    journal.barredRefusals = [new Error(new RepairHistoryUnreadable().message)];
    const { sup, outcomes } = setup({ journal });
    sup.addTarget(makeTarget([fix("gpu", { gpu: true }), fix("cpu")], never));
    expect(await sup.runJob("brain", SIG, "h")).toBe("gave_up");
    expect(journal.barredCalls).toBe(1);
    expect(fixOrder(journal)).toEqual(["cpu"]);
    expect(outcomes[0]?.detail).toBe(GPU_BARRED_NOTE);
  });

  it("a target with no GPU fix never waits on a history read that failed (NB4)", async () => {
    const journal = new FakeJournal();
    journal.barredRefusals = [new Error("Timed out")];
    const { sup } = setup({ journal });
    sup.addTarget(makeTarget([fix("cpu")], always));
    expect(await sup.runJob("brain", SIG, "h")).toBe("fixed");
    expect(journal.barredCalls).toBe(1);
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

/** Steps the fake clock until `done` settles. Bounded: it throws rather than spin for ever. */
async function drive<T>(
  clock: FakeRepairClock,
  done: Promise<T>,
  stepMs = GATE_RECHECK_MS,
): Promise<T> {
  let settled = false;
  const watched = done.finally(() => {
    settled = true;
  });
  for (let i = 0; i < 2_000 && !settled; i += 1) await clock.advance(stepMs);
  if (!settled) throw new Error("did not settle");
  return watched;
}

const isEnd = (r: JournalRecord): boolean => r.t === "attempt-end";

/** A voice the test steers: broken until a rebuild heals it (when `heals`). */
function steeredVoice() {
  const v = {
    state: "broken" as "ok" | "broken",
    heals: false,
    rebuilds: 0,
    api: undefined as unknown as VoiceRepairApi,
  };
  v.api = {
    rebuild: () => {
      v.rebuilds += 1;
      if (v.heals) v.state = "ok";
      return Promise.resolve();
    },
    synthTest: () =>
      Promise.resolve({
        samples: new Float32Array(24_000).fill(v.state === "ok" ? 0.5 : 0),
        sampleRate: 24_000,
      }),
    state: () => v.state,
    lastErrorClass: () => "exit",
  };
  return v;
}

describe("every step ends (I5)", () => {
  it("a fix that never resolves fails its try at the limit, then frees the GPU lock and reports", async () => {
    const { sup, clock, journal, outcomes } = setup();
    const hung = makeTarget(
      [fix("reload", { gpu: true }, () => new Promise<void>(() => undefined))],
      always,
    );
    sup.addTarget(hung);
    let otherRanAt: number | null = null;
    sup.addTarget({
      id: { kind: "voice", host: "daemon" },
      probe: () => Promise.resolve({ state: "ok" }),
      fixes: () => [
        fix("rebuild", { gpu: true }, () => {
          otherRanAt = clock.now();
          return Promise.resolve();
        }),
      ],
      verify: () => Promise.resolve({ ok: true, what: "check" }),
      verifyUsesGpu: false,
      verifyTimeoutMs: 1_000,
    });
    const start = clock.now();
    const job = sup.runJob("brain", SIG, "h");
    await journal.recorded((r) => r.t === "attempt-start");
    // The other part's GPU step waits on the host's one lock meanwhile.
    const other = sup.runJob("voice:daemon", { target: "voice:daemon", errorClass: "exit" }, "h");

    await clock.advance(FIX_TIMEOUT_MS);
    const failed = await journal.recorded(isEnd);
    expect(failed).toMatchObject({ result: "failed", at: start + FIX_TIMEOUT_MS });
    expect(otherRanAt).toBeNull();

    await clock.advance(STUCK_SETTLE_MS);
    expect(await job).toBe("gave_up");
    // The lock goes back in the same instant, so the other part's job may end first.
    const brain = outcomes.find((j) => j.target === "brain");
    expect(brain).toMatchObject({ outcome: "gave_up", detail: STUCK_NOTE });
    expect(spokenReport(brain as RepairJob, "my brain")).toMatch(/I tried 1 fix over 11 minutes/);
    expect(await drive(clock, other)).toBe("fixed");
    expect(otherRanAt).toBe(start + FIX_TIMEOUT_MS + STUCK_SETTLE_MS);
  });

  it("a fix past its limit that lets go within the minute leaves the job its next step", async () => {
    const { sup, clock, journal } = setup();
    let letGo: () => void = () => undefined;
    const t = makeTarget(
      [
        fix("slow", { timeoutMs: 1_000 }, () => new Promise<void>((resolve) => (letGo = resolve))),
        fix("next"),
      ],
      (n) => Promise.resolve({ ok: n === 1, what: "check" }),
    );
    sup.addTarget(t);
    const job = sup.runJob("brain", SIG, "h");
    await journal.recorded((r) => r.t === "attempt-start");
    await clock.advance(1_000);
    await journal.recorded(isEnd);
    letGo();
    expect(await job).toBe("fixed");
    expect(fixOrder(journal)).toEqual(["slow", "next"]);
  });

  it("a check that never ends is given up on a minute after its limit, freeing the lock", async () => {
    const { sup, clock, journal, outcomes } = setup();
    const t = makeTarget([fix("a")], () => new Promise(() => undefined), 1_000);
    t.verifyUsesGpu = true;
    sup.addTarget(t);
    const job = sup.runJob("brain", SIG, "h");
    await journal.recorded((r) => r.t === "attempt-start");
    await clock.advance(1_000);
    await clock.advance(STUCK_SETTLE_MS);
    expect(await job).toBe("gave_up");
    expect(outcomes[0]?.detail).toBe(STUCK_NOTE);
    expect(journal.records.find(isEnd)).toMatchObject({ result: "failed" });
    // The lock is free: another GPU step gets it at once.
    sup.addTarget({
      ...makeTarget([fix("b", { gpu: true })], always),
      id: { kind: "voice", host: "daemon" },
    });
    expect(
      await sup.runJob("voice:daemon", { target: "voice:daemon", errorClass: "exit" }, "h"),
    ).toBe("fixed");
  });

  it("a part stuck in use is waited on for at most the cap, then the job reports that it never tried", async () => {
    const { sup, clock, journal, outcomes } = setup();
    let ran = false;
    const t = makeTarget(
      [
        fix("rebuild", {}, () => {
          ran = true;
          return Promise.resolve();
        }),
      ],
      always,
    );
    t.inUse = () => true;
    t.probe = () => Promise.resolve({ state: "broken", errorClass: "load" });
    sup.addTarget(t);
    const start = clock.now();
    expect(await drive(clock, sup.runJob("brain", SIG, "h"))).toBe("gave_up");
    expect(ran).toBe(false);
    expect(journal.records.some((r) => r.t === "attempt-start")).toBe(false);
    const job = outcomes[0] as RepairJob;
    expect(job.detail).toBe(IN_USE_NOTE);
    expect((job.endedAt ?? 0) - start).toBeGreaterThanOrEqual(IN_USE_WAIT_CAP_MS);
    expect((job.endedAt ?? 0) - start).toBeLessThan(IN_USE_WAIT_CAP_MS + 2 * GATE_RECHECK_MS);
    expect(spokenReport(job, "my voice")).toBe(
      "I couldn't try to repair my voice: it stayed in use the whole time. The details are in the repair log.",
    );
  });

  it("a part in use past the cap that reads well by then ends untried, with no give-up (NB3)", async () => {
    const { sup, clock, journal, outcomes } = setup();
    let ran = false;
    const t = makeTarget(
      [
        fix("rebuild", {}, () => {
          ran = true;
          return Promise.resolve();
        }),
      ],
      always,
    );
    t.inUse = () => true;
    let probes = 0;
    t.probe = () => {
      probes += 1;
      return Promise.resolve({ state: "ok" });
    };
    sup.addTarget(t);
    expect(await drive(clock, sup.runJob("brain", SIG, "h"))).toBe("cancelled");
    expect(probes).toBe(1);
    expect(ran).toBe(false);
    const job = outcomes[0] as RepairJob;
    expect(job.detail).toBe(WORKS_NOW_NOTE);
    expect(journal.records.find((r) => r.t === "job-end")).toMatchObject({
      outcome: "cancelled",
      detail: WORKS_NOW_NOTE,
    });
    // No give-up latch: the next breakage is repaired at once.
    expect(sup.state().givenUp).toEqual([]);
  });

  it("a part that was in use, then fell quiet, is probed again before its fix: one that works now is left alone (NB3)", async () => {
    const { sup, clock, outcomes } = setup();
    let ran = false;
    let busy = true;
    let broken = true;
    const t = makeTarget(
      [
        fix("rebuild", {}, () => {
          ran = true;
          return Promise.resolve();
        }),
      ],
      always,
    );
    t.inUse = () => busy;
    t.probe = () =>
      Promise.resolve(broken ? { state: "broken", errorClass: "load" } : { state: "ok" });
    sup.addTarget(t);
    const job = sup.runJob("brain", SIG, "h");
    await clock.advance(60_000);
    // A turn went well and ended: the part works.
    broken = false;
    busy = false;
    expect(await drive(clock, job)).toBe("cancelled");
    expect(ran).toBe(false);
    expect(outcomes[0]?.detail).toBe(WORKS_NOW_NOTE);
  });

  it("a part in use past the cap that reads off keeps its own stand-down note, not 'no longer broken'", async () => {
    const { sup, clock, outcomes } = setup();
    const t = makeTarget([fix("rebuild")], always);
    t.inUse = () => true;
    t.probe = () => Promise.resolve({ state: "off" });
    t.standDown = () => "He turned it off meanwhile.";
    sup.addTarget(t);
    expect(await drive(clock, sup.runJob("brain", SIG, "h"))).toBe("cancelled");
    expect(outcomes[0]?.detail).toBe("He turned it off meanwhile.");
    expect(sup.state().givenUp).toEqual([]);
  });

  it("a part that was in use and reads busy once quiet ends untried, without the 'no longer broken' note", async () => {
    const { sup, clock, outcomes } = setup();
    let ran = false;
    let busy = true;
    const t = makeTarget(
      [
        fix("rebuild", {}, () => {
          ran = true;
          return Promise.resolve();
        }),
      ],
      always,
    );
    t.inUse = () => busy;
    t.probe = () =>
      Promise.resolve(busy ? { state: "broken", errorClass: "load" } : { state: "busy" });
    sup.addTarget(t);
    const job = sup.runJob("brain", SIG, "h");
    await clock.advance(60_000);
    busy = false;
    expect(await drive(clock, job)).toBe("cancelled");
    expect(ran).toBe(false);
    expect(outcomes[0]?.detail).toBeUndefined();
  });

  it("a part that was in use and still reads broken once quiet gets its fix", async () => {
    const { sup, clock } = setup();
    let busy = true;
    const t = makeTarget([fix("rebuild")], always);
    t.inUse = () => busy;
    t.probe = () => Promise.resolve({ state: "broken", errorClass: "load" });
    sup.addTarget(t);
    const job = sup.runJob("brain", SIG, "h");
    await clock.advance(60_000);
    busy = false;
    expect(await drive(clock, job)).toBe("fixed");
  });

  it("a rebuild whose part stays in use past the cap is skipped, not counted, and nothing is rebuilt", async () => {
    const { sup, clock, journal, outcomes } = setup();
    const v = steeredVoice();
    const t = voiceTarget("daemon", v.api, clock);
    // Quiet at the supervisor's gate, then in use for good: the rebuild's own wait must end.
    let reads = 0;
    t.inUse = () => {
      reads += 1;
      return reads > 1;
    };
    sup.addTarget(t);
    expect(
      await drive(
        clock,
        sup.runJob("voice:daemon", { target: "voice:daemon", errorClass: "exit" }, "h"),
      ),
    ).toBe("gave_up");
    expect(v.rebuilds).toBe(0);
    const job = outcomes[0] as RepairJob;
    expect(job.attempts.map((a) => a.result)).toEqual(["skipped"]);
    expect(job.detail).toBe(IN_USE_NOTE);
    expect(journal.records.find(isEnd)).toMatchObject({ result: "skipped" });
  });

  it("a hold that began during rebuild-later's wait skips the step; it runs again once the hold ends", async () => {
    let held = false;
    const { sup, clock, journal, outcomes } = setup({ over: { isHeld: () => held } });
    const v = steeredVoice();
    sup.addTarget(voiceTarget("daemon", v.api, clock));
    const job = sup.runJob("voice:daemon", { target: "voice:daemon", errorClass: "exit" }, "h");
    // Try 1 (rebuild) fails its check; try 2 is rebuild-later, which waits 30 s first.
    await journal.recorded((r) => r.t === "attempt-start" && r.n === 2);
    held = true;
    v.heals = true;
    await clock.advance(30_000);
    expect(await journal.recorded((r) => r.t === "attempt-end" && r.n === 2)).toMatchObject({
      result: "skipped",
    });
    expect(v.rebuilds).toBe(1);
    held = false;
    expect(await drive(clock, job)).toBe("fixed");
    expect(v.rebuilds).toBe(2);
    expect(outcomes[0]?.attempts.map((a) => [a.n, a.fix, a.result])).toEqual([
      [1, "rebuild", "failed"],
      [2, "rebuild-later", "skipped"],
      [3, "rebuild-later", "verified"],
    ]);
  });

  it("safe mode that began during rebuild-later's wait stops the step, and the job stands down", async () => {
    let safe = false;
    const { sup, clock, journal, outcomes } = setup({ over: { safeMode: () => safe } });
    const v = steeredVoice();
    sup.addTarget(voiceTarget("daemon", v.api, clock));
    const job = sup.runJob("voice:daemon", { target: "voice:daemon", errorClass: "exit" }, "h");
    await journal.recorded((r) => r.t === "attempt-start" && r.n === 2);
    safe = true;
    expect(await drive(clock, job)).toBe("cancelled");
    expect(v.rebuilds).toBe(1);
    expect(outcomes[0]?.detail).toBe("Repairs are paused in safe mode.");
  });

  it("a step skipped try after try counts once its skips outlast the part's own in-use cap, and the ladder goes on", async () => {
    const { sup, clock, outcomes } = setup();
    // Each try waits a minute inside its own run, then finds the moment gone (a hold that never
    // settles): never counted, it would run again for ever.
    const held = fix("held", {}, async () => {
      await clock.sleep(60_000, new AbortController().signal);
      throw new RepairStepSkipped("A hold began while it waited.");
    });
    const t = makeTarget([held, fix("next")], always);
    t.inUseCapMs = 150_000;
    sup.addTarget(t);
    expect(await drive(clock, sup.runJob("brain", SIG, "h"))).toBe("fixed");
    const job = outcomes[0] as RepairJob;
    // Skipped at 1 and 2 minutes in; the skip at 3, past the 2.5 minute cap, counts.
    expect(job.attempts.map((a) => [a.fix, a.result])).toEqual([
      ["held", "skipped"],
      ["held", "skipped"],
      ["held", "failed"],
      ["next", "verified"],
    ]);
    expect(job.attempts[2]?.verify).toEqual({
      what: "held back",
      ok: false,
      detail: HELD_BACK_NOTE,
    });
    expect(job.fixThatWorked).toBe("next");
  });
});

describe("a stopped or timed-out step lets the GPU lock go, and is asked to stop (NB1, NB6)", () => {
  const VOICE_SIG = { target: "voice:daemon", errorClass: "exit" } as const;

  /** A second part on the same host whose one GPU step records when it ran. */
  function laterGpuPart(clock: FakeRepairClock): RepairTarget & { ranAt: number | null } {
    const part = {
      ...makeTarget([], always),
      id: { kind: "voice", host: "daemon" } as const,
      ranAt: null as number | null,
    };
    part.fixes = () => [
      fix("rebuild", { gpu: true }, () => {
        part.ranAt = clock.now();
        return Promise.resolve();
      }),
    ];
    return part;
  }

  /** A GPU step that never ends and ignores its signal; `started` settles once it runs. */
  function hungGpuFix(over: Partial<RepairFix> = {}): {
    step: RepairFix;
    started: Promise<AbortSignal>;
  } {
    let began: (signal: AbortSignal) => void = () => undefined;
    const started = new Promise<AbortSignal>((resolve) => {
      began = resolve;
    });
    const step = fix("reload", {
      gpu: true,
      ...over,
      run: (signal) => {
        began(signal);
        return new Promise<void>(() => undefined);
      },
    });
    return { step, started };
  }

  it("a stop during a hung step frees the lock at its limit plus a minute, and a later GPU job runs", async () => {
    const { sup, clock } = setup();
    const { step, started } = hungGpuFix();
    sup.addTarget(makeTarget([step], always));
    const later = laterGpuPart(clock);
    sup.addTarget(later);
    const start = clock.now();
    const job = sup.runJob("brain", SIG, "h");
    await started;
    // He stops the stuck reload, then a repair of another part on this host wants the card.
    sup.cancel("brain");
    expect(await job).toBe("cancelled");
    const other = sup.runJob("voice:daemon", VOICE_SIG, "h");
    await clock.advance(FIX_TIMEOUT_MS + STUCK_SETTLE_MS - 1);
    // Held while the stopped load may still run: nothing loads over it.
    expect(later.ranAt).toBeNull();
    await clock.advance(1);
    expect(await drive(clock, other)).toBe("fixed");
    expect(later.ranAt).toBe(start + FIX_TIMEOUT_MS + STUCK_SETTLE_MS);
  });

  it("a stop in the settle minute frees the lock at the same bound, not later", async () => {
    const { sup, clock, journal } = setup();
    const { step, started } = hungGpuFix();
    sup.addTarget(makeTarget([step], always));
    const later = laterGpuPart(clock);
    sup.addTarget(later);
    const start = clock.now();
    const job = sup.runJob("brain", SIG, "h");
    await started;
    await clock.advance(FIX_TIMEOUT_MS);
    await journal.recorded(isEnd);
    await clock.advance(STUCK_SETTLE_MS / 2);
    sup.cancel("brain");
    expect(await job).toBe("cancelled");
    const other = sup.runJob("voice:daemon", VOICE_SIG, "h");
    expect(await drive(clock, other, 1_000)).toBe("fixed");
    expect(later.ranAt).toBe(start + FIX_TIMEOUT_MS + STUCK_SETTLE_MS);
  });

  it("a stop during a hung GPU check frees the lock at the check's limit plus a minute", async () => {
    const { sup, clock } = setup();
    let checking: () => void = () => undefined;
    const checkStarted = new Promise<void>((resolve) => {
      checking = resolve;
    });
    const t = makeTarget(
      [fix("a")],
      () => {
        checking();
        return new Promise(() => undefined);
      },
      1_000,
    );
    t.verifyUsesGpu = true;
    sup.addTarget(t);
    const later = laterGpuPart(clock);
    sup.addTarget(later);
    const job = sup.runJob("brain", SIG, "h");
    await checkStarted;
    const checkAt = clock.now();
    sup.cancel("brain");
    expect(await job).toBe("cancelled");
    const other = sup.runJob("voice:daemon", VOICE_SIG, "h");
    await clock.advance(1_000 + STUCK_SETTLE_MS - 1);
    expect(later.ranAt).toBeNull();
    expect(await drive(clock, other, 1)).toBe("fixed");
    expect(later.ranAt).toBe(checkAt + 1_000 + STUCK_SETTLE_MS);
  });

  it("the step's own signal is aborted at its limit, while the job runs on", async () => {
    const { sup, clock, journal } = setup();
    const { step, started } = hungGpuFix({ gpu: false, timeoutMs: 1_000 });
    sup.addTarget(makeTarget([step], always));
    const job = sup.runJob("brain", SIG, "h");
    const stepSignal = await started;
    expect(stepSignal.aborted).toBe(false);
    await clock.advance(1_000);
    await journal.recorded(isEnd);
    expect(stepSignal.aborted).toBe(true);
    await clock.advance(STUCK_SETTLE_MS);
    // The job ran on past the step's abort to its own report.
    expect(await job).toBe("gave_up");
  });

  it("a brain job waiting behind a long turn holds no GPU lock: a voice GPU repair on the host runs meanwhile (NB-F1)", async () => {
    const { sup, clock } = setup();
    let turn = true;
    let reloaded = false;
    const brain = makeTarget(
      [
        fix("reload", { gpu: true }, () => {
          reloaded = true;
          return Promise.resolve();
        }),
      ],
      always,
    );
    brain.inUse = () => turn;
    brain.inUseCapMs = 60 * 60_000;
    brain.probe = () => Promise.resolve({ state: "broken", errorClass: "load" });
    sup.addTarget(brain);
    const later = laterGpuPart(clock);
    sup.addTarget(later);
    const job = sup.runJob("brain", SIG, "h");
    await clock.advance(60_000);
    expect(await drive(clock, sup.runJob("voice:daemon", VOICE_SIG, "h"))).toBe("fixed");
    expect(later.ranAt).not.toBeNull();
    expect(reloaded).toBe(false);
    // The turn ends and the brain still reads broken: its job takes the lock and runs its fix.
    turn = false;
    expect(await drive(clock, job)).toBe("fixed");
    expect(reloaded).toBe(true);
  });

  it("a use that starts while the job waits under the lock for a free card gives the lock back (NB-F1)", async () => {
    let free = false;
    const { sup, clock } = setup({ over: { gpuFree: () => free } });
    let turn = false;
    let reloaded = false;
    const brain = makeTarget(
      [
        fix("reload", { gpu: true }, () => {
          reloaded = true;
          return Promise.resolve();
        }),
      ],
      always,
    );
    brain.inUse = () => turn;
    brain.inUseCapMs = 60 * 60_000;
    brain.probe = () => Promise.resolve({ state: "broken", errorClass: "load" });
    sup.addTarget(brain);
    const later = laterGpuPart(clock);
    sup.addTarget(later);
    // The brain's job takes the lock and waits for the card (a game is on it).
    const job = sup.runJob("brain", SIG, "h");
    await clock.advance(30_000);
    // A turn begins, then the card comes free: the voice repair gets the lock, not the brain.
    turn = true;
    await clock.advance(GATE_RECHECK_MS);
    const other = sup.runJob("voice:daemon", VOICE_SIG, "h");
    free = true;
    expect(await drive(clock, other)).toBe("fixed");
    expect(reloaded).toBe(false);
    turn = false;
    expect(await drive(clock, job)).toBe("fixed");
    expect(reloaded).toBe(true);
  });

  it("under the lock, a use past its cap gives up at once, without waiting for a free card", async () => {
    let cardReads = 0;
    const { sup, clock, outcomes } = setup({
      over: {
        gpuFree: () => {
          cardReads += 1;
          return false;
        },
      },
    });
    const brain = makeTarget([fix("reload", { gpu: true })], always);
    // Quiet at the wait before the lock, in use from the first look under it: with a cap of 0,
    // that use is past its cap at once, and the card (a game on it for good) is never asked.
    let looks = 0;
    brain.inUse = () => {
      looks += 1;
      return looks > 1;
    };
    brain.inUseCapMs = 0;
    brain.probe = () => Promise.resolve({ state: "broken", errorClass: "load" });
    sup.addTarget(brain);
    expect(await drive(clock, sup.runJob("brain", SIG, "h"))).toBe("gave_up");
    expect(outcomes[0]?.detail).toBe(IN_USE_NOTE);
    expect(looks).toBe(2);
    expect(cardReads).toBe(0);
  });

  it("a step that honours its signal stops at the limit, and the next step runs at once", async () => {
    const { sup, clock, journal } = setup();
    const t = makeTarget(
      [
        fix("download", {
          gpu: true,
          timeoutMs: 1_000,
          run: (signal) =>
            new Promise<void>((resolve) => {
              signal.addEventListener("abort", () => resolve());
            }),
        }),
        fix("next", { gpu: true }),
      ],
      always,
    );
    sup.addTarget(t);
    const start = clock.now();
    const job = sup.runJob("brain", SIG, "h");
    await journal.recorded((r) => r.t === "attempt-start");
    await clock.advance(1_000);
    expect(await job).toBe("fixed");
    expect(fixOrder(journal)).toEqual(["download", "next"]);
    expect(journal.records.at(-1)?.at).toBe(start + 1_000);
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

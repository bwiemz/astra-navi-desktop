import { describe, expect, expectTypeOf, it } from "vitest";
import { createRealClock, FakeRepairClock } from "../src/core/selfRepair/clock.ts";
import type { JournalRecord, RepairJob } from "../src/core/selfRepair/journal.ts";
import type { TargetId } from "../src/core/selfRepair/labels.ts";
import {
  RepairSupervisor,
  type ProbeResult,
  type RepairFix,
  type RepairHint,
  type RepairJournalLike,
  type RepairTarget,
  type SupervisorOptions,
} from "../src/core/selfRepair/supervisor.ts";
import { spokenReport, summaryRow } from "../src/core/selfRepair/report.ts";
import type { RepairChangedEvent } from "../src/shared/repairEvents.ts";

class FakeJournal implements RepairJournalLike {
  records: JournalRecord[] = [];
  failTypes = new Set<string>();
  append(r: JournalRecord): Promise<void> {
    if (this.failTypes.has(r.t)) return Promise.reject(new Error("disk full"));
    this.records.push(r);
    return Promise.resolve();
  }
  whenSaved(): Promise<void> {
    return Promise.resolve();
  }
  fixStats(): Promise<Map<string, { verified: number; failedInARow: number }>> {
    return Promise.resolve(new Map());
  }
  barred(): Promise<Set<string>> {
    return Promise.resolve(new Set());
  }
  of<T extends JournalRecord["t"]>(t: T): Extract<JournalRecord, { t: T }>[] {
    return this.records.filter((r): r is Extract<JournalRecord, { t: T }> => r.t === t);
  }
}

type FakeTarget = RepairTarget & {
  probeCalls: number;
  verifyCalls: number;
  fixRuns: string[];
  state: ProbeResult;
  verifyOk: boolean;
  probeThrows: boolean;
};

const BROKEN: ProbeResult = { state: "broken", errorClass: "exit" };

function fx(id: string, over: Partial<RepairFix> = {}): RepairFix {
  return { id, gpu: false, restartType: false, run: () => Promise.resolve(), ...over };
}

function makeTarget(
  id: TargetId,
  fixes: (t: FakeTarget) => RepairFix[],
  over: Partial<RepairTarget> = {},
): FakeTarget {
  const t: FakeTarget = {
    id,
    probeCalls: 0,
    verifyCalls: 0,
    fixRuns: [],
    state: BROKEN,
    verifyOk: true,
    probeThrows: false,
    probe() {
      t.probeCalls += 1;
      if (t.probeThrows) return Promise.reject(new Error("probe blew up"));
      return Promise.resolve(t.state);
    },
    fixes: () => fixes(t),
    verify() {
      t.verifyCalls += 1;
      return Promise.resolve({ ok: t.verifyOk, what: "check" });
    },
    verifyUsesGpu: false,
    verifyTimeoutMs: 1000,
    ...over,
  };
  return t;
}

/** A fix that records its own run and succeeds. */
function recFix(t: FakeTarget, id: string, over: Partial<RepairFix> = {}): RepairFix {
  return fx(id, {
    run: () => {
      t.fixRuns.push(id);
      return Promise.resolve();
    },
    ...over,
  });
}

const MCP_A: TargetId = { kind: "mcp", serverId: "a" };
const BRAIN: TargetId = { kind: "brain" };

function setup(over: Partial<SupervisorOptions> = {}) {
  const clock = new FakeRepairClock(1_000_000);
  const journal = new FakeJournal();
  const outcomes: RepairJob[] = [];
  const events: RepairChangedEvent[] = [];
  const sup = new RepairSupervisor({
    host: "daemon",
    journal,
    clock,
    maxAttempts: () => 10,
    gpuFree: () => true,
    onOutcome: (j) => outcomes.push(j),
    ...over,
  });
  sup.on((e) => events.push(e));
  return { clock, journal, sup, outcomes, events };
}

async function settled(clock: FakeRepairClock): Promise<void> {
  for (let i = 0; i < 30; i += 1) await clock.advance(0);
}

const HINT_A: RepairHint = { kind: "tool-failed", target: MCP_A };
const MIN = 60_000;
const HOUR = 3_600_000;

describe("probe-confirmed triggers", () => {
  it.each([
    ["ok", { state: "ok" } as ProbeResult],
    ["off (voice off)", { state: "off" } as ProbeResult],
    ["blocked (MCP lockfile drift)", { state: "blocked", why: "lockfile drift" } as ProbeResult],
    ["busy (out of memory)", { state: "busy" } as ProbeResult],
  ])("a hint whose probe says %s starts no job", async (_name, state) => {
    const { sup, clock, journal } = setup();
    const t = makeTarget(MCP_A, (x) => [recFix(x, "a")]);
    t.state = state;
    sup.addTarget(t);
    sup.hint(HINT_A);
    await settled(clock);
    expect(t.probeCalls).toBe(1);
    expect(journal.records).toEqual([]);
  });

  it("only broken starts a job, with the probe's error class and the hint kind", async () => {
    const { sup, clock, journal, outcomes } = setup();
    const t = makeTarget(MCP_A, (x) => [recFix(x, "a")]);
    t.state = { state: "broken", errorClass: "econnrefused" };
    sup.addTarget(t);
    sup.hint(HINT_A);
    await settled(clock);
    expect(journal.of("job-start")[0]).toMatchObject({
      target: "mcp:a",
      hintKind: "tool-failed",
      signature: { target: "mcp:a", errorClass: "econnrefused" },
    });
    expect(outcomes.map((j) => j.outcome)).toEqual(["fixed"]);
  });

  it("a busy probe is a wait: the next poll probes again, and no attempt is counted", async () => {
    const { sup, clock, journal } = setup();
    const t = makeTarget(MCP_A, (x) => [recFix(x, "a")]);
    t.state = { state: "busy" };
    sup.addTarget(t);
    sup.startPolling();
    await clock.advance(MIN);
    await clock.advance(MIN);
    expect(t.probeCalls).toBe(2);
    expect(journal.records).toEqual([]);
    t.state = BROKEN;
    await clock.advance(MIN);
    expect(journal.of("job-start")[0]?.hintKind).toBe("poll");
    expect(journal.of("attempt-start")).toHaveLength(1);
    await sup.stop();
  });

  it("a probe that throws counts as nothing", async () => {
    const { sup, clock, journal } = setup();
    const t = makeTarget(MCP_A, (x) => [recFix(x, "a")]);
    t.probeThrows = true;
    sup.addTarget(t);
    expect(() => {
      sup.hint(HINT_A);
    }).not.toThrow();
    await settled(clock);
    expect(journal.records).toEqual([]);
  });

  it("maps hints to targets", async () => {
    const { sup, clock } = setup();
    const brain = makeTarget(BRAIN, (x) => [recFix(x, "a")]);
    brain.state = { state: "ok" };
    const voice = makeTarget({ kind: "voice", host: "daemon" }, (x) => [recFix(x, "a")]);
    voice.state = { state: "ok" };
    const hearingOther = makeTarget({ kind: "hearing", host: "desktop" }, (x) => [recFix(x, "a")]);
    hearingOther.state = { state: "ok" };
    const mcp = makeTarget(MCP_A, (x) => [recFix(x, "a")]);
    mcp.state = { state: "ok" };
    for (const t of [brain, voice, hearingOther, mcp]) sup.addTarget(t);
    sup.hint({ kind: "turn-error", errorClass: "timeout" });
    await settled(clock);
    expect([brain.probeCalls, voice.probeCalls, hearingOther.probeCalls, mcp.probeCalls]).toEqual([
      1, 0, 0, 0,
    ]);
    sup.hint({ kind: "voice-error" });
    sup.hint({ kind: "hearing-error" }); // this host is the daemon: hearing:daemon is not registered
    await settled(clock);
    expect([brain.probeCalls, voice.probeCalls, hearingOther.probeCalls]).toEqual([1, 1, 0]);
    sup.hint({ kind: "tool-failed", tool: "mcp:a.search" });
    // No target hosts what listen_to_pc hears through (Minor 2): dropped on purpose.
    sup.hint({ kind: "tool-failed", tool: "listen_to_pc" });
    sup.hint({ kind: "tool-failed", tool: "web_search" });
    await settled(clock);
    expect([mcp.probeCalls, hearingOther.probeCalls]).toEqual([1, 0]);
    sup.hint({ kind: "tool-failed", target: { kind: "mcp", serverId: "nope" } });
    await settled(clock);
    sup.hint({ kind: "saved-task-failed" });
    await settled(clock);
    expect([brain.probeCalls, voice.probeCalls, hearingOther.probeCalls, mcp.probeCalls]).toEqual([
      2, 2, 1, 2,
    ]);
  });

  it("a hint never starts a second job for a target whose job is running", async () => {
    const { sup, clock, journal } = setup();
    let release: () => void = () => undefined;
    const t = makeTarget(MCP_A, () => [
      fx("a", { run: () => new Promise<void>((r) => (release = r)) }),
    ]);
    sup.addTarget(t);
    sup.hint(HINT_A);
    await settled(clock);
    sup.hint(HINT_A);
    sup.hint({
      kind: "own-code",
      target: MCP_A,
      codeSuspect: { errorClass: "other", topFrame: "x" },
    });
    await settled(clock);
    expect(journal.of("job-start")).toHaveLength(1);
    release();
    await settled(clock);
    expect(journal.of("job-end")).toHaveLength(1);
  });
});

describe("polling", () => {
  it("probes every target each 60 s on the clock, and one loop only", async () => {
    const { sup, clock } = setup();
    const a = makeTarget(MCP_A, (x) => [recFix(x, "a")]);
    a.state = { state: "ok" };
    const b = makeTarget(BRAIN, (x) => [recFix(x, "a")]);
    b.state = { state: "ok" };
    sup.addTarget(a);
    sup.addTarget(b);
    sup.startPolling();
    sup.startPolling();
    await clock.advance(MIN - 1);
    expect(a.probeCalls).toBe(0);
    await clock.advance(1);
    expect([a.probeCalls, b.probeCalls]).toEqual([1, 1]);
    await clock.advance(MIN);
    expect([a.probeCalls, b.probeCalls]).toEqual([2, 2]);
    await sup.stop();
    expect(clock.pendingSleeps()).toBe(0);
    await clock.advance(10 * MIN);
    expect(a.probeCalls).toBe(2);
  });

  it("stop() ends the loop within one tick", async () => {
    const { sup, clock } = setup();
    sup.startPolling(1000);
    await settled(clock);
    expect(clock.pendingSleeps()).toBe(1);
    await sup.stop();
    expect(clock.pendingSleeps()).toBe(0);
  });

  it("stopPolling() ends the loop at once, and startPolling() starts it again", async () => {
    const { sup, clock } = setup();
    const a = makeTarget(MCP_A, (x) => [recFix(x, "a")]);
    a.state = { state: "ok" };
    sup.addTarget(a);
    sup.startPolling();
    await clock.advance(MIN);
    expect(a.probeCalls).toBe(1);
    sup.stopPolling();
    await settled(clock);
    expect(clock.pendingSleeps()).toBe(0);
    await clock.advance(10 * MIN);
    expect(a.probeCalls).toBe(1);
    sup.startPolling();
    await clock.advance(MIN);
    expect(a.probeCalls).toBe(2);
    await sup.stop();
    expect(clock.pendingSleeps()).toBe(0);
  });

  it("its real-clock timer is unref'd", async () => {
    const timers: NodeJS.Timeout[] = [];
    const { sup } = setup({ clock: createRealClock((t) => timers.push(t)) });
    sup.startPolling();
    await Promise.resolve();
    expect(timers.length).toBeGreaterThan(0);
    expect(timers.every((t) => !t.hasRef())).toBe(true);
    await sup.stop();
  });
});

describe("gates", () => {
  it("a gpu fix waits while gpuFree() is false, and the wait is not an attempt", async () => {
    let free = false;
    const { sup, clock, journal } = setup({ gpuFree: () => free });
    const t = makeTarget(MCP_A, (x) => [recFix(x, "g", { gpu: true })]);
    sup.addTarget(t);
    sup.hint(HINT_A);
    await settled(clock);
    await clock.advance(5000);
    await clock.advance(5000);
    expect(t.fixRuns).toEqual([]);
    expect(journal.of("attempt-start")).toEqual([]);
    free = true;
    await clock.advance(5000);
    expect(t.fixRuns).toEqual(["g"]);
    expect(journal.of("attempt-start")).toHaveLength(1);
    expect(journal.of("job-end")[0]?.outcome).toBe("fixed");
  });

  it("a gpu verify waits for gpuFree() inside the one attempt", async () => {
    let free = true;
    const { sup, clock, journal } = setup({ gpuFree: () => free });
    const t = makeTarget(
      MCP_A,
      (x) => [
        recFix(x, "g", {
          run: () => {
            free = false;
            return Promise.resolve();
          },
        }),
      ],
      { verifyUsesGpu: true },
    );
    sup.addTarget(t);
    sup.hint(HINT_A);
    await settled(clock);
    await clock.advance(5000);
    expect(t.verifyCalls).toBe(0);
    free = true;
    await clock.advance(5000);
    expect(t.verifyCalls).toBe(1);
    expect(journal.of("attempt-start")).toHaveLength(1);
    expect(journal.of("job-end")[0]?.outcome).toBe("fixed");
  });

  it("two gpu jobs due together never run their fixes or verifies at once", async () => {
    const { sup, clock, journal } = setup();
    let active = 0;
    let max = 0;
    const gates: (() => void)[] = [];
    const step = async (): Promise<void> => {
      active += 1;
      max = Math.max(max, active);
      await new Promise<void>((r) => gates.push(r));
      active -= 1;
    };
    const a = makeTarget(MCP_A, () => [fx("g", { gpu: true, run: step })], {
      verifyUsesGpu: true,
    });
    const b = makeTarget(
      { kind: "mcp", serverId: "b" },
      () => [fx("g", { gpu: true, run: step })],
      {
        verifyUsesGpu: true,
      },
    );
    const origVerifyA = a.verify.bind(a);
    a.verify = async (s) => {
      await step();
      return origVerifyA(s);
    };
    const origVerifyB = b.verify.bind(b);
    b.verify = async (s) => {
      await step();
      return origVerifyB(s);
    };
    sup.addTarget(a);
    sup.addTarget(b);
    sup.hint(HINT_A);
    sup.hint({ kind: "tool-failed", target: { kind: "mcp", serverId: "b" } });
    for (let i = 0; i < 40 && journal.of("job-end").length < 2; i += 1) {
      await settled(clock);
      for (const g of gates.splice(0)) g();
    }
    expect(journal.of("job-end").map((r) => r.outcome)).toEqual(["fixed", "fixed"]);
    expect(max).toBe(1);
  });

  it("a timed-out gpu verify keeps the lock until it lets go", async () => {
    const { sup, clock, journal } = setup();
    let loadDone: () => void = () => undefined;
    let otherRan = false;
    const a = makeTarget(MCP_A, (x) => [recFix(x, "g")], {
      verifyUsesGpu: true,
      verifyTimeoutMs: 100,
    });
    a.verify = () => new Promise((r) => (loadDone = () => r({ ok: false, what: "late" })));
    const b = makeTarget({ kind: "mcp", serverId: "b" }, () => [
      fx("g", {
        gpu: true,
        run: () => {
          otherRan = true;
          return Promise.resolve();
        },
      }),
    ]);
    sup.addTarget(a);
    sup.hint(HINT_A);
    await settled(clock);
    await clock.advance(100);
    sup.addTarget(b);
    sup.hint({ kind: "tool-failed", target: { kind: "mcp", serverId: "b" } });
    await settled(clock);
    expect(otherRan).toBe(false);
    loadDone();
    await settled(clock);
    expect(otherRan).toBe(true);
    expect(journal.of("attempt-end")[0]?.result).toBe("failed");
  });

  it.each(["isHeld", "isSpeakerPaused"])(
    "a voice target's probe waits while %s is true, then runs",
    async (name) => {
      let on = true;
      const flag = name === "isHeld" ? { isHeld: () => on } : { isSpeakerPaused: () => on };
      const { sup, clock, journal } = setup(flag);
      const t = makeTarget({ kind: "voice", host: "daemon" }, (x) => [recFix(x, "a")], {
        voiceOrHearing: true,
      });
      sup.addTarget(t);
      sup.hint({ kind: "voice-error" });
      await settled(clock);
      await clock.advance(5000);
      await clock.advance(5000);
      expect(t.probeCalls).toBe(0);
      on = false;
      await clock.advance(5000);
      expect(t.probeCalls).toBe(1);
      expect(t.fixRuns).toEqual(["a"]);
      expect(journal.of("attempt-start")).toHaveLength(1);
    },
  );

  it("a held voice target's fix and verify wait too, without counting an attempt", async () => {
    let held = true;
    const { sup, clock, journal } = setup({ isHeld: () => held });
    const t = makeTarget({ kind: "hearing", host: "daemon" }, (x) => [recFix(x, "a")], {
      voiceOrHearing: true,
    });
    sup.addTarget(t);
    const job = sup.runJob("hearing:daemon", { target: "hearing:daemon", errorClass: "exit" }, "x");
    await settled(clock);
    await clock.advance(5000);
    expect(t.fixRuns).toEqual([]);
    expect(journal.of("attempt-start")).toEqual([]);
    held = false;
    await clock.advance(5000);
    expect(await job).toBe("fixed");
    expect(journal.of("attempt-start")).toHaveLength(1);
  });

  it("a hold that starts between fix and verify holds the verify back", async () => {
    let held = false;
    const { sup, clock } = setup({ isHeld: () => held });
    const t = makeTarget({ kind: "voice", host: "daemon" }, (x) => [
      recFix(x, "a", {
        run: () => {
          held = true;
          return Promise.resolve();
        },
      }),
    ]);
    t.voiceOrHearing = true;
    sup.addTarget(t);
    const job = sup.runJob("voice:daemon", { target: "voice:daemon", errorClass: "exit" }, "x");
    await settled(clock);
    await clock.advance(5000);
    expect(t.verifyCalls).toBe(0);
    held = false;
    await clock.advance(5000);
    expect(await job).toBe("fixed");
  });

  it("a fix waits while the target is in use", async () => {
    let busy = true;
    const { sup, clock, journal } = setup();
    const t = makeTarget(MCP_A, (x) => [recFix(x, "a")], { inUse: () => busy });
    sup.addTarget(t);
    sup.hint(HINT_A);
    await settled(clock);
    await clock.advance(5000);
    expect(t.fixRuns).toEqual([]);
    expect(journal.of("attempt-start")).toEqual([]);
    busy = false;
    await clock.advance(5000);
    expect(t.fixRuns).toEqual(["a"]);
  });

  it("a gate wait aborts promptly on cancel and ends cancelled", async () => {
    const { sup, clock, outcomes } = setup({ gpuFree: () => false });
    const t = makeTarget(MCP_A, (x) => [recFix(x, "g", { gpu: true })]);
    sup.addTarget(t);
    sup.hint(HINT_A);
    await settled(clock);
    sup.cancel("mcp:a");
    await settled(clock);
    expect(outcomes.map((j) => j.outcome)).toEqual(["cancelled"]);
  });

  it("safe mode runs no fix, ends cancelled with the note, and tells onOutcome", async () => {
    const { sup, clock, journal, outcomes } = setup({ safeMode: () => true });
    const t = makeTarget(MCP_A, (x) => [recFix(x, "a")]);
    sup.addTarget(t);
    sup.hint(HINT_A);
    await settled(clock);
    expect(t.fixRuns).toEqual([]);
    expect(journal.of("job-end")[0]).toMatchObject({
      outcome: "cancelled",
      detail: "Repairs are paused in safe mode.",
    });
    expect(outcomes[0]).toMatchObject({
      outcome: "cancelled",
      detail: "Repairs are paused in safe mode.",
    });
  });

  it("re-reads the limit after the wait: lowering it during a backoff gives up at the next step", async () => {
    let max = 10;
    const { sup, clock, journal } = setup({ maxAttempts: () => max });
    const t = makeTarget(MCP_A, (x) => [recFix(x, "r", { restartType: true })]);
    t.verifyOk = false;
    sup.addTarget(t);
    const job = sup.runJob("mcp:a", { target: "mcp:a", errorClass: "exit" }, "x");
    await settled(clock);
    expect(journal.of("attempt-start")).toHaveLength(1);
    await clock.advance(10_000 - 1);
    max = 3;
    // two more attempts fit before the lowered limit
    await clock.advance(10_000);
    await clock.advance(30_000);
    await settled(clock);
    expect(await job).toBe("gave_up");
    expect(journal.of("attempt-start")).toHaveLength(3);
  });

  it("a stop landing as the fix resolves never starts the verify", async () => {
    const { sup } = setup();
    const t = makeTarget(MCP_A, (x) => [recFix(x, "a")]);
    t.verify = () => {
      t.verifyCalls += 1;
      return new Promise(() => undefined);
    };
    t.fixes = () => [
      fx("a", {
        run: () => {
          void sup.stop();
          return Promise.resolve();
        },
      }),
    ];
    sup.addTarget(t);
    const job = sup.runJob("mcp:a", { target: "mcp:a", errorClass: "exit" }, "x");
    expect(await job).toBe("cancelled");
    expect(t.verifyCalls).toBe(0);
  });
});

describe("fake clock zero waits", () => {
  it("sleep(0) resolves at once on both clocks", async () => {
    const ctl = new AbortController();
    await new FakeRepairClock().sleep(0, ctl.signal);
    await createRealClock().sleep(0, ctl.signal);
    await createRealClock().sleep(-5, ctl.signal);
  });
});

describe("flapping", () => {
  const sig = { target: "mcp:a", errorClass: "exit" } as const;

  it("a break within 10 min of fixed starts a new job whose attempts continue the count", async () => {
    const { sup, clock, journal } = setup({ maxAttempts: () => 3 });
    const t = makeTarget(MCP_A, (x) => [recFix(x, "a"), recFix(x, "b")]);
    sup.addTarget(t);
    t.verifyOk = true;
    t.state = BROKEN;
    t.verify = () => {
      t.verifyCalls += 1;
      return Promise.resolve({ ok: t.verifyCalls === 2, what: "check" });
    };
    expect(await sup.runJob("mcp:a", sig, "x")).toBe("fixed");
    await clock.advance(5 * MIN);
    t.verify = () => Promise.resolve({ ok: false, what: "check" });
    sup.hint(HINT_A);
    await settled(clock);
    const starts = journal.of("job-start");
    expect(starts).toHaveLength(2);
    expect(starts[1]?.jobId).not.toBe(starts[0]?.jobId);
    expect(journal.of("attempt-start").map((r) => r.n)).toEqual([1, 2, 3]);
    const ends = journal.of("job-end");
    expect(ends[1]?.outcome).toBe("gave_up");
    expect(journal.records.at(-1)?.t).toBe("job-end");
  });

  it("after 10 minutes the count starts fresh", async () => {
    const { sup, clock, journal } = setup({ maxAttempts: () => 3 });
    const t = makeTarget(MCP_A, (x) => [recFix(x, "a")]);
    sup.addTarget(t);
    await sup.runJob("mcp:a", sig, "x");
    await clock.advance(10 * MIN + 1);
    await sup.runJob("mcp:a", sig, "x");
    expect(journal.of("attempt-start").map((r) => r.n)).toEqual([1, 1]);
  });
});

describe("give-up", () => {
  const failing = (): FakeTarget => {
    const t = makeTarget(MCP_A, (x) => [recFix(x, "a")]);
    t.verifyOk = false;
    return t;
  };

  it("starts nothing after a give-up until retry", async () => {
    const { sup, clock, journal } = setup({ maxAttempts: () => 3 });
    const t = failing();
    sup.addTarget(t);
    sup.hint(HINT_A);
    await settled(clock);
    expect(journal.of("job-end")[0]?.outcome).toBe("gave_up");
    expect(sup.state().givenUp).toEqual(["mcp:a"]);
    const probes = t.probeCalls;
    sup.hint(HINT_A);
    sup.startPolling();
    await clock.advance(MIN);
    await clock.advance(MIN);
    expect(t.probeCalls).toBe(probes);
    expect(journal.of("job-start")).toHaveLength(1);
    sup.retry("mcp:a");
    await settled(clock);
    expect(journal.of("retry")).toEqual([{ t: "retry", target: "mcp:a", at: expect.any(Number) }]);
    expect(journal.of("job-start")).toHaveLength(2);
    await sup.stop();
  });

  it("retry probes at once and survives a failing journal write", async () => {
    const { sup, clock, journal } = setup({ maxAttempts: () => 3 });
    const t = failing();
    sup.addTarget(t);
    sup.hint(HINT_A);
    await settled(clock);
    journal.failTypes.add("retry");
    t.state = { state: "ok" };
    sup.retry("mcp:a");
    await settled(clock);
    expect(t.probeCalls).toBe(2);
    expect(sup.state().givenUp).toEqual([]);
  });

  it("lifts after 6 h on the clock", async () => {
    const { sup, clock, journal } = setup({ maxAttempts: () => 3 });
    sup.addTarget(failing());
    sup.hint(HINT_A);
    await settled(clock);
    await clock.advance(6 * HOUR - 1);
    sup.hint(HINT_A);
    await settled(clock);
    expect(journal.of("job-start")).toHaveLength(1);
    await clock.advance(1);
    sup.hint(HINT_A);
    await settled(clock);
    expect(journal.of("job-start")).toHaveLength(2);
  });

  it("a new supervisor starts clean", async () => {
    const a = setup({ maxAttempts: () => 3 });
    a.sup.addTarget(failing());
    a.sup.hint(HINT_A);
    await settled(a.clock);
    const b = setup({ maxAttempts: () => 3 });
    b.sup.addTarget(failing());
    b.sup.hint(HINT_A);
    await settled(b.clock);
    expect(b.journal.of("job-start")).toHaveLength(1);
  });

  it("a second give-up within 24 h is quiet, in memory and in the journal", async () => {
    const { sup, clock, journal, outcomes } = setup({ maxAttempts: () => 3 });
    sup.addTarget(failing());
    sup.hint(HINT_A);
    await settled(clock);
    await clock.advance(6 * HOUR);
    sup.hint(HINT_A);
    await settled(clock);
    await clock.advance(24 * HOUR + 1);
    sup.hint(HINT_A);
    await settled(clock);
    const ends = journal.of("job-end");
    expect(ends.map((e) => e.quiet)).toEqual([undefined, true, undefined]);
    expect(outcomes.map((j) => j.quiet)).toEqual([undefined, true, undefined]);
  });
});

describe("the quiet rule across a restart (Minor 1)", () => {
  const failingAt = (serverId: string): FakeTarget => {
    const t = makeTarget({ kind: "mcp", serverId }, (x) => [recFix(x, "a")]);
    t.verifyOk = false;
    return t;
  };

  it("a give-up of this host's in the last 24 h, seeded from the journal, keeps the next one quiet", async () => {
    const { sup, clock, outcomes } = setup({ maxAttempts: () => 3 });
    const now = clock.now();
    sup.seedGiveUps([
      { target: "mcp:a", host: "daemon", outcome: "gave_up", endedAt: now - 2 * HOUR },
      // Another host's give-up, an older one, one still running and one that was fixed: not.
      { target: "mcp:b", host: "desktop", outcome: "gave_up", endedAt: now - HOUR },
      { target: "mcp:c", host: "daemon", outcome: "gave_up", endedAt: now - 25 * HOUR },
      { target: "mcp:d", host: "daemon", outcome: null, endedAt: null },
      { target: "mcp:e", host: "daemon", outcome: "fixed", endedAt: now - HOUR },
    ]);
    for (const id of ["a", "b", "c", "d", "e"]) {
      sup.addTarget(failingAt(id));
      sup.hint({ kind: "tool-failed", target: { kind: "mcp", serverId: id } });
    }
    await settled(clock);
    const quiet = Object.fromEntries(outcomes.map((j) => [j.target, j.quiet === true]));
    expect(quiet).toEqual({
      "mcp:a": true,
      "mcp:b": false,
      "mcp:c": false,
      "mcp:d": false,
      "mcp:e": false,
    });
  });

  it("a seed that lands late never undoes a give-up made since", async () => {
    const { sup, clock, outcomes } = setup({ maxAttempts: () => 3 });
    sup.addTarget(failingAt("a"));
    sup.hint(HINT_A);
    await settled(clock);
    const madeAt = outcomes[0]?.endedAt ?? 0;
    // An older give-up, read late: the newer one still decides.
    sup.seedGiveUps([
      { target: "mcp:a", host: "daemon", outcome: "gave_up", endedAt: madeAt - 23 * HOUR },
    ]);
    await clock.advance(23 * HOUR);
    sup.hint(HINT_A);
    await settled(clock);
    expect(outcomes.map((j) => j.quiet)).toEqual([undefined, true]);
  });
});

describe("removed, cancelled, state", () => {
  it("removeTarget mid-repair ends cancelled and onOutcome still hears it", async () => {
    const { sup, clock, outcomes } = setup();
    const t = makeTarget(MCP_A, () => [fx("a", { run: () => new Promise<void>(() => undefined) })]);
    sup.addTarget(t);
    sup.hint(HINT_A);
    await settled(clock);
    sup.removeTarget("mcp:a");
    await settled(clock);
    expect(outcomes.map((j) => j.outcome)).toEqual(["cancelled"]);
  });

  it("cancel(key) ends that job cancelled, and state() lists jobs newest first", async () => {
    const { sup, clock } = setup();
    const a = makeTarget(MCP_A, () => [fx("a", { run: () => new Promise<void>(() => undefined) })]);
    const b = makeTarget(BRAIN, (x) => [recFix(x, "a")]);
    sup.addTarget(a);
    sup.addTarget(b);
    sup.hint(HINT_A);
    await settled(clock);
    expect(sup.state().jobs.map((j) => [j.target, j.outcome])).toEqual([["mcp:a", null]]);
    await clock.advance(1000);
    sup.hint({ kind: "turn-error" });
    await settled(clock);
    sup.cancel("mcp:a");
    await settled(clock);
    const jobs = sup.state().jobs;
    expect(jobs.map((j) => [j.target, j.outcome])).toEqual([
      ["brain", "fixed"],
      ["mcp:a", "cancelled"],
    ]);
  });
});

describe("own code", () => {
  const suspect = {
    errorClass: "programming",
    topFrame: "at x (a.ts:1)",
    message: "boom",
  } as const;

  const frames = {
    top: { path: "/o/out/main/index.js", line: 5, column: 7 },
    callers: [{ path: "/o/out/main/index.js", line: 9, column: 1 }],
  };
  const suspectWithFrames = {
    ...suspect,
    errorName: "TypeError",
    frames,
  } as const;

  it("an own-code fault records the translated top frame, errorName and callers in job-end", async () => {
    const { sup, clock, journal } = setup({
      translateFault: () => ({ topFrame: "src/core/a.ts:12", callers: ["src/core/b.ts:3"] }),
    });
    sup.hint({ kind: "own-code", tool: "web_search", codeSuspect: suspectWithFrames });
    await settled(clock);
    const end = journal.of("job-end")[0];
    expect(end).toMatchObject({
      codeSuspect: {
        errorClass: "programming",
        topFrame: "src/core/a.ts:12",
        errorName: "TypeError",
        callers: ["src/core/b.ts:3"],
      },
    });
    expect(JSON.stringify(end)).not.toContain("/o/out");
  });

  it("a fault that does not translate still records part 2's raw frame", async () => {
    for (const translateFault of [
      () => null,
      () => {
        throw new Error("no map");
      },
    ]) {
      const { sup, clock, journal } = setup({ translateFault });
      sup.hint({ kind: "own-code", tool: "web_search", codeSuspect: suspectWithFrames });
      await settled(clock);
      const end = journal.of("job-end")[0] as { codeSuspect?: Record<string, unknown> } | undefined;
      expect(end?.codeSuspect).toEqual({
        errorClass: "programming",
        topFrame: "at x (a.ts:1)",
        errorName: "TypeError",
      });
    }
  });

  it("writes one needs_code_fix job, with no attempts, once per tool per 24 h", async () => {
    const { sup, clock, journal, events, outcomes } = setup();
    sup.hint({ kind: "own-code", tool: "web_search", codeSuspect: suspect });
    sup.hint({ kind: "own-code", tool: "web_search", codeSuspect: suspect });
    await settled(clock);
    expect(journal.records.map((r) => r.t)).toEqual(["job-start", "job-end"]);
    expect(journal.records[0]).toMatchObject({
      t: "job-start",
      target: "tool:web_search",
      signature: { target: "tool:web_search", errorClass: "programming" },
      hintKind: "own-code",
      host: "daemon",
    });
    expect(journal.records[1]).toMatchObject({
      t: "job-end",
      outcome: "needs_code_fix",
      fixThatWorked: null,
      codeSuspect: { errorClass: "programming", topFrame: "at x (a.ts:1)" },
      detail: "boom",
    });
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ kind: "own-tool", phase: "needs_code_fix", attempt: 0 });
    expect(outcomes).toHaveLength(1);
    sup.hint({ kind: "own-code", tool: "other_tool", codeSuspect: suspect });
    await settled(clock);
    expect(journal.of("job-start")).toHaveLength(2);
    await clock.advance(24 * HOUR);
    sup.hint({ kind: "own-code", tool: "web_search", codeSuspect: suspect });
    await settled(clock);
    expect(journal.of("job-start")).toHaveLength(3);
  });

  it("behind a tool with a part, records the fault once per tool per 24 h and probes the part too (Minor 2)", async () => {
    const { sup, clock, journal } = setup();
    const t = makeTarget(MCP_A, (x) => [recFix(x, "a")]);
    t.state = { state: "ok" };
    sup.addTarget(t);
    sup.hint({ kind: "own-code", tool: "mcp:a.search", codeSuspect: suspect });
    await settled(clock);
    sup.hint({ kind: "own-code", tool: "mcp:a.search", codeSuspect: suspect });
    await settled(clock);
    expect(t.probeCalls).toBe(2);
    expect(journal.records.map((r) => r.t)).toEqual(["job-start", "job-end"]);
    expect(journal.records[0]).toMatchObject({ target: "tool:mcp:a.search", hintKind: "own-code" });
    expect(journal.records[1]).toMatchObject({ outcome: "needs_code_fix" });
    // listen_to_pc, which has no part, is recorded the same way.
    sup.hint({ kind: "own-code", tool: "listen_to_pc", codeSuspect: suspect });
    await settled(clock);
    expect(journal.of("job-end")).toHaveLength(2);
    await clock.advance(24 * HOUR);
    sup.hint({ kind: "own-code", tool: "mcp:a.search", codeSuspect: suspect });
    await settled(clock);
    expect(journal.of("job-end")).toHaveLength(3);
  });

  it("survives a journal that fails", async () => {
    const { sup, clock, journal, outcomes } = setup();
    journal.failTypes.add("job-start");
    journal.failTypes.add("job-end");
    sup.hint({ kind: "own-code", tool: "web_search", codeSuspect: suspect });
    await settled(clock);
    expect(outcomes).toHaveLength(1);
  });
});

describe("hint type", () => {
  it("carries only a kind, a tool, a target, an error class and a code suspect", () => {
    expectTypeOf<keyof RepairHint>().toEqualTypeOf<
      "kind" | "tool" | "target" | "codeSuspect" | "errorClass"
    >();
    type Suspect = NonNullable<RepairHint["codeSuspect"]>;
    expectTypeOf<keyof Suspect>().toEqualTypeOf<
      "errorClass" | "topFrame" | "message" | "errorName" | "callers" | "frames"
    >();
  });
});

describe("fix round 1", () => {
  const sigA = { target: "mcp:a", errorClass: "exit" } as const;

  it("a hold that starts during a gpu wait stops the fix until it ends", async () => {
    let free = false;
    let held = false;
    const { sup, clock, journal } = setup({ gpuFree: () => free, isHeld: () => held });
    const t = makeTarget(
      { kind: "voice", host: "daemon" },
      (x) => [recFix(x, "g", { gpu: true })],
      { voiceOrHearing: true },
    );
    sup.addTarget(t);
    sup.hint({ kind: "voice-error" });
    await settled(clock);
    await clock.advance(5000);
    held = true;
    free = true;
    await clock.advance(5000);
    await clock.advance(5000);
    expect(t.fixRuns).toEqual([]);
    expect(journal.of("attempt-start")).toEqual([]);
    held = false;
    await clock.advance(5000);
    expect(t.fixRuns).toEqual(["g"]);
  });

  it("an in-use that starts during a gpu wait stops the fix too", async () => {
    let free = false;
    let used = false;
    const { sup, clock } = setup({ gpuFree: () => free });
    const t = makeTarget(MCP_A, (x) => [recFix(x, "g", { gpu: true })], { inUse: () => used });
    sup.addTarget(t);
    sup.hint(HINT_A);
    await settled(clock);
    used = true;
    free = true;
    await clock.advance(5000);
    expect(t.fixRuns).toEqual([]);
    used = false;
    await clock.advance(5000);
    expect(t.fixRuns).toEqual(["g"]);
  });

  it("a safeMode() that throws with a last good false proceeds", async () => {
    let calls = 0;
    const { sup, clock, outcomes } = setup({
      safeMode: () => {
        calls += 1;
        if (calls > 1) throw new Error("daemon struggling");
        return false;
      },
    });
    const t = makeTarget(MCP_A, (x) => [recFix(x, "a")]);
    t.verifyOk = false;
    t.fixes = () => [recFix(t, "a"), recFix(t, "b")];
    sup.addTarget(t);
    sup.hint(HINT_A);
    await settled(clock);
    expect(t.fixRuns).toEqual(["a", "b"]);
    expect(outcomes.at(-1)?.detail).toBeUndefined();
  });

  it("a safeMode() that throws with no good value waits, then proceeds", async () => {
    let state: "throw" | "off" = "throw";
    const { sup, clock, journal } = setup({
      safeMode: () => {
        if (state === "throw") throw new Error("down");
        return false;
      },
    });
    const t = makeTarget(MCP_A, (x) => [recFix(x, "a")]);
    sup.addTarget(t);
    sup.hint(HINT_A);
    await settled(clock);
    await clock.advance(5000);
    await clock.advance(5000);
    expect(t.probeCalls).toBe(0);
    expect(journal.records).toEqual([]);
    state = "off";
    await clock.advance(5000);
    expect(t.fixRuns).toEqual(["a"]);
  });

  it("a safeMode() that throws after a good true is the safe-mode cancel", async () => {
    let calls = 0;
    const { sup, clock, outcomes } = setup({
      safeMode: () => {
        calls += 1;
        if (calls > 1) throw new Error("down");
        return true;
      },
    });
    const t = makeTarget(MCP_A, (x) => [recFix(x, "a")]);
    sup.addTarget(t);
    const out = await sup.runJob("mcp:a", sigA, "x");
    await settled(clock);
    expect(out).toBe("cancelled");
    const second = await sup.runJob("mcp:a", sigA, "x");
    expect(second).toBe("cancelled");
    expect(t.fixRuns).toEqual([]);
    expect(outcomes.map((j) => j.detail)).toEqual([
      "Repairs are paused in safe mode.",
      "Repairs are paused in safe mode.",
    ]);
  });

  it("a user cancel latches the target until retry or 6 h, with no give-up", async () => {
    const { sup, clock, journal, outcomes } = setup();
    const t = makeTarget(MCP_A, () => [fx("a", { run: () => new Promise<void>(() => undefined) })]);
    sup.addTarget(t);
    sup.hint(HINT_A);
    await settled(clock);
    sup.cancel("mcp:a");
    await settled(clock);
    expect(outcomes.map((j) => j.outcome)).toEqual(["cancelled"]);
    expect(sup.state().givenUp).toEqual([]);
    sup.startPolling();
    await clock.advance(MIN);
    await clock.advance(MIN);
    sup.hint(HINT_A);
    await settled(clock);
    expect(journal.of("job-start")).toHaveLength(1);
    sup.retry("mcp:a");
    await settled(clock);
    expect(journal.of("job-start")).toHaveLength(2);
    sup.cancel("mcp:a");
    await settled(clock);
    await clock.advance(6 * HOUR);
    expect(journal.of("job-start")).toHaveLength(3);
    await sup.stop();
  });

  it("a cancel does not count toward the quiet rule", async () => {
    const { sup, clock, outcomes } = setup({ maxAttempts: () => 3 });
    const t = makeTarget(MCP_A, (x) => [recFix(x, "a")]);
    t.verifyOk = false;
    sup.addTarget(t);
    sup.hint(HINT_A);
    await settled(clock);
    sup.retry("mcp:a");
    await settled(clock);
    expect(outcomes.map((j) => [j.outcome, j.quiet])).toEqual([
      ["gave_up", undefined],
      ["gave_up", undefined],
    ]);
  });

  it("safe mode with polls records one cancelled job per target, then starts once it clears", async () => {
    let safe = true;
    const { sup, clock, journal, outcomes } = setup({ safeMode: () => safe });
    const t = makeTarget(MCP_A, (x) => [recFix(x, "a")]);
    sup.addTarget(t);
    sup.startPolling();
    await clock.advance(MIN);
    await clock.advance(MIN);
    await clock.advance(MIN);
    expect(journal.of("job-start")).toHaveLength(1);
    expect(outcomes.map((j) => j.outcome)).toEqual(["cancelled"]);
    expect(t.probeCalls).toBe(1);
    safe = false;
    await clock.advance(MIN);
    expect(outcomes.map((j) => j.outcome)).toEqual(["cancelled", "fixed"]);
    await sup.stop();
  });

  it("flapping follows a worked_around job and hits the total limit", async () => {
    const { sup, clock, journal, outcomes } = setup({ maxAttempts: () => 3 });
    const t = makeTarget(MCP_A, (x) => [recFix(x, "w", { workaround: true })]);
    sup.addTarget(t);
    const firstStart = clock.now();
    expect(await sup.runJob("mcp:a", sigA, "x")).toBe("worked_around");
    await clock.advance(MIN);
    await sup.runJob("mcp:a", sigA, "x");
    await clock.advance(MIN);
    await sup.runJob("mcp:a", sigA, "x");
    expect(journal.of("attempt-start").map((r) => r.n)).toEqual([1, 2, 3]);
    await clock.advance(5 * MIN);
    expect(await sup.runJob("mcp:a", sigA, "x")).toBe("gave_up");

    // The give-up speaks for the whole run, never "I tried 0 fixes over 1 minute" (I2).
    const gaveUp = outcomes.at(-1);
    expect(gaveUp?.attempts).toEqual([]);
    expect(gaveUp?.carried).toEqual({ attempts: 3, fixes: 3, since: firstStart });
    expect(journal.of("job-start").at(-1)?.carried).toEqual(gaveUp?.carried);
    const spoken = spokenReport(gaveUp as RepairJob, "the a connection");
    expect(spoken).toBe(
      "I couldn't keep the a connection working: I got it working 3 times in 7 minutes, and it keeps breaking (3 tries in all). The details are in the repair log.",
    );
    expect(spoken).not.toMatch(/\b0 fixes\b/);
    expect(summaryRow(gaveUp as RepairJob, "A", clock.now())).toMatch(
      /gave up at \d\d:\d\d after 3 tries in all; it kept breaking after each fix$/,
    );
  });

  it("retry clears the quiet memory, so his try-again give-up is spoken", async () => {
    const { sup, clock, outcomes } = setup({ maxAttempts: () => 3 });
    const t = makeTarget(MCP_A, (x) => [recFix(x, "a")]);
    t.verifyOk = false;
    sup.addTarget(t);
    sup.hint(HINT_A);
    await settled(clock);
    await clock.advance(6 * HOUR);
    sup.hint(HINT_A);
    await settled(clock);
    expect(outcomes.map((j) => j.quiet)).toEqual([undefined, true]);
    sup.retry("mcp:a");
    await settled(clock);
    expect(outcomes.at(-1)?.quiet).toBeUndefined();
  });

  it("state() always lists running jobs; the cap is for ended ones", async () => {
    const { sup, clock } = setup();
    const stuck = makeTarget(BRAIN, () => [
      fx("a", { run: () => new Promise<void>(() => undefined) }),
    ]);
    sup.addTarget(stuck);
    sup.hint({ kind: "turn-error" });
    await settled(clock);
    for (let i = 0; i < 210; i += 1) {
      sup.hint({
        kind: "own-code",
        tool: `t${i}`,
        codeSuspect: { errorClass: "other", topFrame: "x" },
      });
    }
    await settled(clock);
    const jobs = sup.state().jobs;
    expect(jobs).toHaveLength(200);
    expect(jobs.some((j) => j.target === "brain" && j.outcome === null)).toBe(true);
    expect(jobs[0]?.target).toBe("tool:t209");
  });
});

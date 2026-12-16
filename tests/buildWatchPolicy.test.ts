import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import type { BuildLineage } from "../src/core/attention.ts";
import type { DetailItem } from "../src/shared/ipc.ts";
import {
  cancelled,
  errorKey,
  GRACE_MS,
  graceFor,
  initialPolicyState,
  onResult,
  onResumeResult,
  onTick,
  parsePolicyState,
  SOURCE_LOST_MS,
  type BuildResult,
  type PendingTell,
  type PolicyEffect,
  type PolicyWatch,
  type TellMoment,
  type WatchPolicyState,
} from "../src/core/buildWatchPolicy.ts";

const MIN = 60_000;
const T0 = Date.UTC(2026, 11, 11, 15, 0, 0);
const ERR = {
  file: "Source/Orbit/Foo.cpp",
  line: 12,
  message: "use of undeclared identifier 'x'",
};
const OTHER_ERR = {
  file: "Source/Orbit/Bar.cpp",
  line: 40,
  message: "no matching function for call to 'Spin'",
};
const MAIN = "main\u0000OrbitEditor";
const FAIL_TEXT =
  "The Orbit build failed on main: Source/Orbit/Foo.cpp:12: use of undeclared identifier 'x'.";
const FIXED_TEXT = "Orbit: a failed build on main was fixed by a later run.";

const WATCH: PolicyWatch = {
  id: "w1",
  projectName: "Orbit",
  projectDir: "/w/Orbit",
  startedAt: T0 - 60 * MIN,
  endsAt: T0 + 12 * 60 * MIN,
};

/** How a tell key names an error: a short hash, never the compiler's words. */
function keyHash(key: string): string {
  return createHash("sha256").update(key, "utf8").digest("hex").slice(0, 12);
}

function hhmm(at: number): string {
  return new Date(at).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" });
}

function failure(at: number, over: Partial<BuildResult> = {}): BuildResult {
  return {
    at,
    outcome: "failed",
    branch: "main",
    target: "OrbitEditor",
    runKey: `run-${at}`,
    source: "editor",
    firstError: ERR,
    ...over,
  };
}

function success(at: number, over: Partial<BuildResult> = {}): BuildResult {
  return {
    at,
    outcome: "passed",
    branch: "main",
    target: "OrbitEditor",
    runKey: `run-${at}`,
    source: "editor",
    ...over,
  };
}

function lineage(result: BuildResult, run: string): BuildLineage {
  return {
    workspace: "/w/Orbit",
    branch: result.branch,
    target: result.target,
    run,
    outcome: result.outcome,
    sequence: result.at,
  };
}

type Step =
  { result: BuildResult } | { tick: number; moment?: TellMoment; sourceSeenAt?: number | null };

/** Feeds results and ticks in order. A tick sees its sources as readable unless told otherwise. */
function play(
  steps: readonly Step[],
  options: { state?: WatchPolicyState; watch?: PolicyWatch } = {},
): { state: WatchPolicyState; effects: PolicyEffect[] } {
  const watch = options.watch ?? WATCH;
  let state = options.state ?? initialPolicyState();
  const effects: PolicyEffect[] = [];
  for (const step of steps) {
    const out =
      "result" in step
        ? onResult(state, step.result, watch)
        : onTick(state, watch, {
            now: step.tick,
            moment: step.moment ?? "busy",
            phone: false,
            sourceSeenAt: step.sourceSeenAt === undefined ? step.tick : step.sourceSeenAt,
          });
    state = out.state;
    effects.push(...out.effects);
  }
  return { state, effects };
}

function tick(
  state: WatchPolicyState,
  now: number,
  interruptible: boolean,
  watch: PolicyWatch = WATCH,
): { state: WatchPolicyState; effects: PolicyEffect[] } {
  return onTick(state, watch, {
    now,
    moment: interruptible ? "free" : "busy",
    phone: false,
    sourceSeenAt: now,
  });
}

function kinds(effects: readonly PolicyEffect[]): PolicyEffect["kind"][] {
  return effects.map((effect) => effect.kind);
}

function tellsIn(effects: readonly PolicyEffect[]): PendingTell[] {
  return effects.flatMap((effect) => (effect.kind === "tell" ? [effect.tell] : []));
}

function quietsIn(effects: readonly PolicyEffect[]): Extract<PolicyEffect, { kind: "quiet" }>[] {
  return effects.flatMap((effect) => (effect.kind === "quiet" ? [effect] : []));
}

function recordsIn(effects: readonly PolicyEffect[]): Extract<PolicyEffect, { kind: "record" }>[] {
  return effects.flatMap((effect) => (effect.kind === "record" ? [effect] : []));
}

/** A failure on main at T0, held past its grace and not yet told. */
function pendingFailure(): WatchPolicyState {
  return play([{ result: failure(T0) }, { tick: T0 + GRACE_MS }]).state;
}

/** A failure on main at T0, told the moment its grace ended (T0 + GRACE_MS). */
function toldFailure(): WatchPolicyState {
  return play([{ result: failure(T0) }, { tick: T0 + GRACE_MS, moment: "free" }]).state;
}

/** The failure line she would say for a failure on main carrying `firstError`. */
function failureLine(firstError: BuildResult["firstError"]): string | undefined {
  const { state } = play([{ result: failure(T0, { firstError }) }, { tick: T0 + GRACE_MS }]);
  return state.pendingTell?.text;
}

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === "object") {
    for (const inner of Object.values(value)) deepFreeze(inner);
    Object.freeze(value);
  }
  return value;
}

describe("build watch policy rules", () => {
  it("failure", () => {
    const first = failure(T0);
    const out = onResult(initialPolicyState(), first, WATCH);
    expect(out.effects).toEqual([
      {
        kind: "record",
        record: {
          at: new Date(T0).toISOString(),
          outcome: "failed",
          branch: "main",
          run: `run-${T0}`,
          source: "editor",
          firstError: ERR,
        },
        lineage: lineage(first, `run-${T0}`),
      },
    ]);
    expect(out.state.hold).toEqual({
      chainKey: MAIN,
      chain: `run-${T0}`,
      result: first,
      until: T0 + GRACE_MS,
    });
    expect(out.state.status).toBe("watching");
    expect(out.state.pendingTell).toBeUndefined();

    // A retry that fails on the same branch and target replaces the hold and restarts its grace.
    const retry = failure(T0 + MIN, { firstError: OTHER_ERR });
    const again = onResult(out.state, retry, WATCH);
    expect(kinds(again.effects)).toEqual(["record"]);
    expect(again.state.hold).toEqual({
      chainKey: MAIN,
      chain: `run-${T0}`,
      result: retry,
      until: T0 + MIN + GRACE_MS,
    });

    // The watch's own grace period is used when it has one.
    const quick = onResult(initialPolicyState(), first, { ...WATCH, graceMs: 50 });
    expect(quick.state.hold?.until).toBe(T0 + 50);
  });

  it("pass during a hold for the same chainKey", () => {
    const held = play([{ result: failure(T0) }]).state;
    const fix = success(T0 + MIN);
    const out = onResult(held, fix, WATCH);
    expect(kinds(out.effects)).toEqual(["record", "quiet"]);
    expect(quietsIn(out.effects)).toEqual([
      { kind: "quiet", text: FIXED_TEXT, lineage: lineage(fix, `run-${T0}`) },
    ]);
    expect(out.state.hold).toBeUndefined();
    expect(out.state.openChains).toEqual({});
    expect(out.state.status).toBe("watching");

    // When the grace would have ended, there is nothing to tell.
    expect(play([{ tick: T0 + GRACE_MS, moment: "free" }], { state: out.state }).effects).toEqual(
      [],
    );
  });

  it("tick: hold expired, errorKey !== told?.errorKey", () => {
    const held = play([{ result: failure(T0) }]).state;

    // One millisecond before the grace ends, the hold still stands.
    const early = tick(held, T0 + GRACE_MS - 1, true);
    expect(early.effects).toEqual([]);
    expect(early.state.hold).toBeDefined();

    const out = tick(held, T0 + GRACE_MS, false);
    expect(out.effects).toEqual([{ kind: "status", status: "needs_you" }]);
    expect(out.state.status).toBe("needs_you");
    expect(out.state.hold).toBeUndefined();
    expect(out.state.pendingTell).toEqual({
      reason: "failure",
      text: FAIL_TEXT,
      key: `watch:w1:run-${T0}:${keyHash(errorKey(ERR))}:${T0}`,
      lineage: lineage(failure(T0), `run-${T0}`),
      errorKey: errorKey(ERR),
      chain: `run-${T0}`,
    });
  });

  it("tick: hold expired, same errorKey as told", () => {
    const againAt = T0 + 10 * MIN;
    const out = play([{ result: failure(againAt) }, { tick: againAt + GRACE_MS, moment: "free" }], {
      state: toldFailure(),
    });
    expect(kinds(out.effects)).toEqual(["record", "quiet"]);
    expect(quietsIn(out.effects)).toEqual([
      {
        kind: "quiet",
        text: "The Orbit build failed again with the same error.",
        lineage: lineage(failure(againAt), `run-${T0}`),
      },
    ]);
    expect(out.state.hold).toBeUndefined();
    expect(out.state.pendingTell).toBeUndefined();
    expect(out.state.status).toBe("needs_you");
  });

  it("tick with pendingTell and interruptible", () => {
    const pending = pendingFailure();
    const at = T0 + GRACE_MS + 20_000;
    const out = tick(pending, at, true);
    expect(out.effects).toEqual([{ kind: "tell", tell: pending.pendingTell }]);
    expect(out.state.pendingTell).toBeUndefined();
    expect(out.state.told).toEqual({ chain: `run-${T0}`, errorKey: errorKey(ERR), at });
    expect(out.state.lastFailureTellAt).toBe(at);

    // Told once: the next good moment has nothing more to say.
    expect(tick(out.state, at + 20_000, true).effects).toEqual([]);

    // A grace that ends at a good moment is told in that same check.
    const direct = play([{ result: failure(T0) }, { tick: T0 + GRACE_MS, moment: "free" }]);
    expect(kinds(direct.effects)).toEqual(["record", "status", "tell"]);
  });

  it("tick with pendingTell, not interruptible", () => {
    const pending = pendingFailure();
    const steps: Step[] = Array.from({ length: 30 }, (_, i) => ({
      tick: T0 + GRACE_MS + (i + 1) * 20_000,
      moment: "busy",
    }));
    const out = play(steps, { state: pending });
    expect(out.effects).toEqual([]);
    expect(out.state.pendingTell).toEqual(pending.pendingTell);
    expect(out.state.status).toBe("needs_you");
  });

  it("pass while a failure tell is pending for the same chainKey", () => {
    const fix = success(T0 + 5 * MIN);
    const out = onResult(pendingFailure(), fix, WATCH);
    expect(kinds(out.effects)).toEqual(["record", "status", "quiet"]);
    expect(out.effects[1]).toEqual({ kind: "status", status: "watching" });
    expect(quietsIn(out.effects)).toEqual([
      { kind: "quiet", text: FIXED_TEXT, lineage: lineage(fix, `run-${T0}`) },
    ]);
    expect(out.state.pendingTell).toBeUndefined();
    expect(out.state.status).toBe("watching");

    // It is never told, however good the moments that follow.
    const later = play(
      [
        { tick: T0 + 5 * MIN + 20_000, moment: "free" },
        { tick: T0 + 60 * MIN, moment: "free" },
      ],
      { state: out.state },
    );
    expect(tellsIn(later.effects)).toEqual([]);
  });

  it("pass after told, same chainKey", () => {
    const told = toldFailure();
    const passAt = T0 + 10 * MIN;
    const fix = success(passAt);
    const out = onResult(told, fix, WATCH);
    expect(kinds(out.effects)).toEqual(["record", "status"]);
    expect(out.effects[1]).toEqual({ kind: "status", status: "watching" });
    expect(out.state.pendingTell).toEqual({
      reason: "green_again",
      text: "The Orbit build is green again.",
      key: `watch:w1:run-${T0}:green:${passAt}`,
      lineage: lineage(fix, `run-${T0}`),
      chain: `run-${T0}`,
      fixed: {
        items: [],
        startedAt: T0,
        failedRuns: 1,
        steps: [{ at: T0, outcome: "failed", branch: "main" }],
        passedAt: passAt,
        branch: "main",
        target: "OrbitEditor",
      },
    });
    expect(out.state.told).toBeUndefined();
    expect(out.state.status).toBe("watching");

    // It waits for a good moment, then is said once. The 30-minute gap between failure tells
    // (the failure was told 7 minutes ago) does not delay it.
    expect(tick(out.state, passAt + 20_000, false).effects).toEqual([]);
    const said = play(
      [
        { tick: passAt + 40_000, moment: "free" },
        { tick: passAt + 60_000, moment: "free" },
      ],
      { state: out.state },
    );
    expect(tellsIn(said.effects)).toEqual([out.state.pendingTell]);
    expect(said.state.pendingTell).toBeUndefined();
    expect(said.state.lastFailureTellAt).toBe(T0 + GRACE_MS);
  });

  it("result on another branch", () => {
    const fixElsewhere = success(T0 + MIN, { branch: "feature/rings", runKey: "feat-1" });
    const out = play([{ result: failure(T0) }, { result: fixElsewhere }]);
    expect(kinds(out.effects)).toEqual(["record", "record"]);
    expect(recordsIn(out.effects)[1]?.lineage).toEqual(lineage(fixElsewhere, "feat-1"));
    expect(out.state.hold?.chainKey).toBe(MAIN);
    expect(out.state.openChains).toEqual({ [MAIN]: `run-${T0}` });

    // A pass on another branch does not fix main: its failure still stands when the grace ends.
    const after = tick(out.state, T0 + GRACE_MS, false);
    expect(after.state.pendingTell?.chain).toBe(`run-${T0}`);

    // A failure on another branch, or for another target, opens its own chain.
    const elsewhere = play([
      { result: failure(T0, { runKey: "main-1" }) },
      { result: failure(T0 + MIN, { branch: "feature/rings", runKey: "feat-2" }) },
      { result: failure(T0 + 2 * MIN, { target: "OrbitServer", runKey: "server-1" }) },
    ]);
    expect(recordsIn(elsewhere.effects).map((r) => r.lineage.run)).toEqual([
      "main-1",
      "feat-2",
      "server-1",
    ]);
    expect(elsewhere.state.openChains).toEqual({
      [MAIN]: "main-1",
      "feature/rings\u0000OrbitEditor": "feat-2",
      "main\u0000OrbitServer": "server-1",
    });

    // The old branch's held failure does not carry over to the new branch's hold.
    const moved = play([
      { result: failure(T0) },
      { result: failure(T0 + MIN, { branch: "feature/rings", runKey: "feat-3" }) },
      { tick: T0 + GRACE_MS, moment: "free" },
    ]);
    expect(tellsIn(moved.effects)).toEqual([]);
    expect(moved.state.hold?.chainKey).toBe("feature/rings\u0000OrbitEditor");
  });

  it("tick: now >= endsAt", () => {
    const end = WATCH.endsAt;
    const passed = play([{ result: success(T0) }]).state;

    // Not yet.
    expect(tick(passed, end - 1, true).effects).toEqual([]);

    // Nothing standing and no deadline: the end line is quiet.
    const quiet = tick(passed, end, true);
    expect(quiet.effects).toEqual([
      { kind: "end", reason: "lifetime" },
      {
        kind: "quiet",
        text: `I've stopped watching the Orbit build. The last build passed at ${hhmm(T0)}.`,
      },
    ]);
    expect(quiet.state.ended).toBe(true);
    expect(quiet.state.pendingTell).toBeUndefined();

    // No build ran at all.
    expect(tick(initialPolicyState(), end, true).effects).toEqual([
      { kind: "end", reason: "lifetime" },
      {
        kind: "quiet",
        text: "I've stopped watching the Orbit build. No build ran while I watched.",
      },
    ]);

    // A failure she told you about still stands: the end is said at the next good moment.
    const standing = tick(toldFailure(), end, false);
    expect(standing.effects).toEqual([{ kind: "end", reason: "lifetime" }]);
    expect(standing.state.pendingTell).toEqual({
      reason: "end",
      text: `I've stopped watching the Orbit build. It was still failing at ${hhmm(T0)}.`,
      key: "watch:w1:end",
    });
    expect(standing.state.ended).toBe(true);
    expect(tick(standing.state, end + 20_000, true).effects).toEqual([
      { kind: "tell", tell: standing.state.pendingTell },
    ]);

    // A deadline you gave ends as "deadline", and is said even with nothing standing.
    const byDeadline = tick(passed, end, false, { ...WATCH, deadline: end });
    expect(byDeadline.effects).toEqual([{ kind: "end", reason: "deadline" }]);
    expect(byDeadline.state.pendingTell?.reason).toBe("end");

    // A failure tell still waiting is replaced by the end line, which says the last build failed.
    const replaced = tick(pendingFailure(), end, true);
    expect(kinds(replaced.effects)).toEqual(["end", "tell"]);
    expect(tellsIn(replaced.effects)).toEqual([
      {
        reason: "end",
        text: `I've stopped watching the Orbit build. It was still failing at ${hhmm(T0)}.`,
        key: "watch:w1:end",
      },
    ]);

    // A failure still inside its grace when the watch ends is standing too: nothing can fix it now.
    const held = play([{ result: failure(end - MIN) }]).state;
    const heldEnd = tick(held, end, false);
    expect(heldEnd.effects).toEqual([{ kind: "end", reason: "lifetime" }]);
    expect(heldEnd.state.pendingTell?.text).toBe(
      `I've stopped watching the Orbit build. It was still failing at ${hhmm(end - MIN)}.`,
    );
    expect(heldEnd.state.hold).toBeUndefined();
  });

  it("tick: sourceSeenAt older than SOURCE_LOST_MS", () => {
    const seen = T0;
    const quietTick = onTick(initialPolicyState(), WATCH, {
      now: seen + SOURCE_LOST_MS - 1,
      moment: "free",
      phone: false,
      sourceSeenAt: seen,
    });
    expect(quietTick.effects).toEqual([]);

    const lost = onTick(initialPolicyState(), WATCH, {
      now: seen + SOURCE_LOST_MS,
      moment: "busy",
      phone: false,
      sourceSeenAt: seen,
    });
    expect(lost.effects).toEqual([{ kind: "end", reason: "source_lost" }]);
    expect(lost.state.pendingTell).toEqual({
      reason: "source_lost",
      text: "I've stopped watching the Orbit build: I can't read its logs any more.",
      key: "watch:w1:lost",
    });
    expect(lost.state.ended).toBe(true);
    const said = play(
      [
        { tick: seen + SOURCE_LOST_MS + 20_000, moment: "free", sourceSeenAt: seen },
        { tick: seen + SOURCE_LOST_MS + 40_000, moment: "free", sourceSeenAt: seen },
      ],
      { state: lost.state },
    );
    expect(said.effects).toEqual([{ kind: "tell", tell: lost.state.pendingTell }]);

    // Never readable since the watch began: counted from its start.
    const neverEarly = onTick(initialPolicyState(), WATCH, {
      now: WATCH.startedAt + SOURCE_LOST_MS - 1,
      moment: "free",
      phone: false,
      sourceSeenAt: null,
    });
    expect(neverEarly.effects).toEqual([]);
    const never = onTick(initialPolicyState(), WATCH, {
      now: WATCH.startedAt + SOURCE_LOST_MS,
      moment: "free",
      phone: false,
      sourceSeenAt: null,
    });
    expect(kinds(never.effects)).toEqual(["end", "tell"]);

    // A held failure is dropped with the watch: the lost line is what she says.
    const held = play([{ result: failure(T0) }]).state;
    const heldLost = onTick(held, WATCH, {
      now: T0 + SOURCE_LOST_MS,
      moment: "free",
      phone: false,
      sourceSeenAt: T0,
    });
    expect(tellsIn(heldLost.effects).map((t) => t.reason)).toEqual(["source_lost"]);
    expect(heldLost.state.hold).toBeUndefined();
  });

  it("any call once ended and no pendingTell", () => {
    const ended = tick(play([{ result: success(T0) }]).state, WATCH.endsAt, true).state;
    expect(ended.ended).toBe(true);
    expect(ended.pendingTell).toBeUndefined();

    expect(onResult(ended, failure(WATCH.endsAt + MIN), WATCH)).toEqual({
      state: ended,
      effects: [],
    });
    expect(
      onTick(ended, WATCH, {
        now: WATCH.endsAt + 60 * MIN,
        moment: "free",
        phone: false,
        sourceSeenAt: null,
      }),
    ).toEqual({ state: ended, effects: [] });
    expect(cancelled(ended, WATCH)).toEqual({ state: ended, effects: [] });
  });
});

describe("build watch policy scenarios", () => {
  it("a retry chain shares one run", () => {
    const out = play([
      { result: failure(T0, { runKey: "A" }) },
      { result: failure(T0 + MIN, { runKey: "B" }) },
      { result: success(T0 + 2 * MIN, { runKey: "C" }) },
    ]);
    const records = recordsIn(out.effects);
    expect(records.map((r) => r.lineage.run)).toEqual(["A", "A", "A"]);
    expect(records.map((r) => r.record.run)).toEqual(["A", "A", "A"]);
    expect(out.state.openChains).toEqual({});

    // The chain is closed: the next failure opens a new one.
    const next = onResult(out.state, failure(T0 + 3 * MIN, { runKey: "D" }), WATCH);
    expect(recordsIn(next.effects)[0]?.lineage.run).toBe("D");
  });

  it("the computer slept through the grace period and the fix", () => {
    // Failed at t0; the fix ran at t0 + 1 min but is only delivered on wake at t0 + 10 min,
    // in order, before the first tick after the sleep.
    const out = play([
      { result: failure(T0) },
      { result: success(T0 + MIN) },
      { tick: T0 + 10 * MIN, moment: "free" },
    ]);
    expect(tellsIn(out.effects)).toEqual([]);
    expect(quietsIn(out.effects).map((q) => q.text)).toEqual([FIXED_TEXT]);
  });

  it("one end line after a long sleep", () => {
    const watch: PolicyWatch = { ...WATCH, endsAt: T0 + 30 * MIN };
    const wake = watch.endsAt + 3 * 60 * MIN;
    // The sources were last read before the sleep; the watch's end, not lost logs, is the reason.
    const steps: Step[] = Array.from({ length: 50 }, (_, i) => ({
      tick: wake + i * 20_000,
      moment: "free",
      phone: false,
      sourceSeenAt: T0 + 20 * MIN,
    }));

    const told = play(steps, { state: toldFailure(), watch });
    expect(told.effects.filter((e) => e.kind === "end")).toEqual([
      { kind: "end", reason: "lifetime" },
    ]);
    expect(tellsIn(told.effects).map((t) => t.reason)).toEqual(["end"]);

    const calm = play(steps, { state: play([{ result: success(T0) }]).state, watch });
    expect(calm.effects.filter((e) => e.kind === "end")).toEqual([
      { kind: "end", reason: "lifetime" },
    ]);
    expect(tellsIn(calm.effects)).toEqual([]);
    expect(quietsIn(calm.effects)).toHaveLength(1);
  });

  it("a second different failure inside 30 minutes waits", () => {
    const t = T0 + GRACE_MS;
    const told = toldFailure();
    expect(told.told?.at).toBe(t);

    const newErrorAt = t + 5 * MIN;
    const steps: Step[] = [{ result: failure(newErrorAt, { firstError: OTHER_ERR }) }];
    for (let now = newErrorAt + 20_000; now <= t + 29 * MIN; now += 20_000) {
      steps.push({ tick: now, moment: "free" });
    }
    const waiting = play(steps, { state: told });
    expect(tellsIn(waiting.effects)).toEqual([]);
    expect(waiting.state.pendingTell?.errorKey).toBe(errorKey(OTHER_ERR));

    const atGap = tick(waiting.state, t + 30 * MIN, true);
    expect(tellsIn(atGap.effects)).toEqual([waiting.state.pendingTell]);
    expect(atGap.state.told).toEqual({
      chain: `run-${T0}`,
      errorKey: errorKey(OTHER_ERR),
      at: t + 30 * MIN,
    });
    expect(atGap.state.lastFailureTellAt).toBe(t + 30 * MIN);
  });

  it("a fix on another branch leaves the failure she told you about standing", () => {
    const featureFix = success(T0 + 15 * MIN, { branch: "feature/rings" });
    const out = play(
      [
        {
          result: failure(T0 + 10 * MIN, {
            branch: "feature/rings",
            runKey: "feat-1",
            firstError: OTHER_ERR,
          }),
        },
        { tick: T0 + 10 * MIN + GRACE_MS },
        { result: featureFix },
      ],
      { state: toldFailure() },
    );
    expect(out.state.pendingTell).toBeUndefined();
    expect(out.state.status).toBe("needs_you");
    expect(out.state.told?.chain).toBe(`run-${T0}`);
    expect(out.effects.filter((e) => e.kind === "status")).toEqual([
      { kind: "status", status: "needs_you" },
    ]);
    expect(quietsIn(out.effects)).toEqual([
      {
        kind: "quiet",
        text: "Orbit: a failed build on feature/rings was fixed by a later run.",
        lineage: lineage(featureFix, "feat-1"),
      },
    ]);
  });

  it("a newer failure with the told error makes a waiting different error stale", () => {
    // E1 told at T0 + 3 min; E2 waits out the 30-minute gap; a retry fails with E1 again.
    const out = play(
      [
        { result: failure(T0 + 5 * MIN, { firstError: OTHER_ERR }) },
        { tick: T0 + 5 * MIN + GRACE_MS, moment: "free" },
        { result: failure(T0 + 10 * MIN) },
        { tick: T0 + 10 * MIN + GRACE_MS, moment: "free" },
        { tick: T0 + GRACE_MS + 30 * MIN, moment: "free" },
        { tick: T0 + GRACE_MS + 40 * MIN, moment: "free" },
      ],
      { state: toldFailure() },
    );
    expect(tellsIn(out.effects)).toEqual([]);
    expect(quietsIn(out.effects).map((q) => q.text)).toEqual([
      "The Orbit build failed again with the same error.",
    ]);
    expect(out.state.pendingTell).toBeUndefined();
    expect(out.state.status).toBe("needs_you");
    expect(out.state.told?.errorKey).toBe(errorKey(ERR));
  });

  it("green again on one target never hides a failure waiting on another", () => {
    // OrbitEditor's failure is told at T0 + 3 min. The game target fails with a different error,
    // and its tell waits out the 30-minute gap. Then OrbitEditor passes.
    const gameFailure = failure(T0 + 5 * MIN, {
      target: "Orbit",
      runKey: "game-1",
      firstError: OTHER_ERR,
    });
    const waiting = play([{ result: gameFailure }, { tick: T0 + 5 * MIN + GRACE_MS }], {
      state: toldFailure(),
    }).state;
    expect(waiting.pendingTell?.chain).toBe("game-1");

    const editorFix = success(T0 + 10 * MIN);
    const fixed = onResult(waiting, editorFix, WATCH);
    expect(fixed.effects).toEqual([
      expect.objectContaining({ kind: "record" }),
      {
        kind: "quiet",
        text: "Orbit: OrbitEditor succeeded on main; Orbit still failing at Source/Orbit/Bar.cpp:40.",
        lineage: lineage(editorFix, `run-${T0}`),
      },
    ]);
    expect(fixed.state.told).toBeUndefined();
    expect(fixed.state.status).toBe("needs_you");
    expect(fixed.state.pendingTell).toEqual(waiting.pendingTell);

    // Every good moment until the gap passes keeps it waiting, and never shows an all-clear.
    let state = fixed.state;
    const effects: PolicyEffect[] = [];
    for (let now = T0 + 10 * MIN + 20_000; now <= T0 + GRACE_MS + 30 * MIN; now += 20_000) {
      const out = tick(state, now, true);
      state = out.state;
      effects.push(...out.effects);
      if (state.pendingTell) expect(state.status).toBe("needs_you");
    }
    expect(effects.filter((e) => e.kind === "status")).toEqual([]);
    expect(tellsIn(effects)).toEqual([waiting.pendingTell]);
    expect(state.told).toEqual({
      chain: "game-1",
      errorKey: errorKey(OTHER_ERR),
      at: T0 + GRACE_MS + 30 * MIN,
    });
  });

  it("each tell has its own key, even when an error comes back", () => {
    // E1 told; then E2 told after the gap; then E1 again, told after the next gap.
    const out = play([
      { result: failure(T0) },
      { tick: T0 + GRACE_MS, moment: "free" },
      { result: failure(T0 + 10 * MIN, { firstError: OTHER_ERR }) },
      { tick: T0 + 10 * MIN + GRACE_MS, moment: "free" },
      { tick: T0 + GRACE_MS + 30 * MIN, moment: "free" },
      { result: failure(T0 + 40 * MIN) },
      { tick: T0 + 40 * MIN + GRACE_MS, moment: "free" },
      { tick: T0 + GRACE_MS + 60 * MIN, moment: "free" },
      { result: success(T0 + 70 * MIN) },
      { tick: T0 + 70 * MIN, moment: "free" },
    ]);
    const tells = tellsIn(out.effects);
    expect(tells.map((t) => t.reason)).toEqual(["failure", "failure", "failure", "green_again"]);
    expect(tells.map((t) => t.errorKey)).toEqual([
      errorKey(ERR),
      errorKey(OTHER_ERR),
      errorKey(ERR),
      undefined,
    ]);
    expect(new Set(tells.map((t) => t.key)).size).toBe(4);
    expect(tells[2]?.key).toBe(`watch:w1:run-${T0}:${keyHash(errorKey(ERR))}:${T0 + 40 * MIN}`);
    // Initiative keeps told keys for good: they carry no compiler text.
    for (const t of tells) expect(t.key).not.toContain("undeclared");
    expect(tells[3]?.key).toBe(`watch:w1:run-${T0}:green:${T0 + 70 * MIN}`);
  });

  it("a pass that ends a hold after told is green again, not a fixed line", () => {
    const out = play(
      [
        { result: failure(T0 + 10 * MIN, { firstError: OTHER_ERR }) },
        { result: success(T0 + 11 * MIN) },
      ],
      { state: toldFailure() },
    );
    expect(quietsIn(out.effects)).toEqual([]);
    expect(out.state.hold).toBeUndefined();
    expect(out.state.pendingTell?.reason).toBe("green_again");

    // The same when a different failure is still waiting out the 30-minute gap.
    const waiting = play(
      [
        { result: failure(T0 + 10 * MIN, { firstError: OTHER_ERR }) },
        { tick: T0 + 10 * MIN + GRACE_MS, moment: "free" },
      ],
      { state: toldFailure() },
    ).state;
    expect(waiting.pendingTell?.reason).toBe("failure");
    const fixed = onResult(waiting, success(T0 + 15 * MIN), WATCH);
    expect(quietsIn(fixed.effects)).toEqual([]);
    expect(fixed.state.pendingTell?.reason).toBe("green_again");
    expect(fixed.state.status).toBe("watching");
  });

  it("a cancel you asked for ends the watch without a line", () => {
    const out = cancelled(pendingFailure(), WATCH);
    expect(out.effects).toEqual([{ kind: "end", reason: "cancelled" }]);
    expect(out.state.ended).toBe(true);
    expect(out.state.pendingTell).toBeUndefined();
    expect(tick(out.state, T0 + 60 * MIN, true).effects).toEqual([]);

    const held = cancelled(play([{ result: failure(T0) }]).state, WATCH);
    expect(held.state.hold).toBeUndefined();
    expect(tick(held.state, T0 + GRACE_MS, true).effects).toEqual([]);

    // An end line still waiting is dropped too: you asked her to stop.
    const lost = onTick(initialPolicyState(), WATCH, {
      now: WATCH.startedAt + SOURCE_LOST_MS,
      moment: "busy",
      phone: false,
      sourceSeenAt: null,
    }).state;
    const afterLost = cancelled(lost, WATCH);
    expect(afterLost.effects).toEqual([]);
    expect(tick(afterLost.state, WATCH.startedAt + SOURCE_LOST_MS + MIN, true).effects).toEqual([]);
  });

  it("the failure line names what it can and stays short", () => {
    expect(failureLine(undefined)).toBe("The Orbit build failed on main.");
    expect(failureLine({ file: "Source/Orbit/Foo.cpp", message: "bad" })).toBe(
      "The Orbit build failed on main: Source/Orbit/Foo.cpp: bad.",
    );
    expect(failureLine({ line: 12, message: "bad" })).toBe("The Orbit build failed on main: bad.");
    expect(failureLine({ message: "x was not declared." })).toBe(
      "The Orbit build failed on main: x was not declared.",
    );

    const long = failureLine({ file: "Source/Orbit/Foo.cpp", line: 12, message: "y".repeat(400) });
    expect(long).toHaveLength(160);
    expect(long?.endsWith("…")).toBe(true);
    expect(long?.startsWith("The Orbit build failed on main: Source/Orbit/Foo.cpp:12: yyy")).toBe(
      true,
    );
  });

  it("errorKey is the file's name, line and message, lowercased", () => {
    expect(errorKey({ file: "Source/Foo.CPP", line: 12, message: "Bad Thing" })).toBe(
      "foo.cpp:12:bad thing",
    );
    // The editor names the file within the project, UnrealBuildTool often by its full path:
    // the same error keys alike from both.
    expect(errorKey({ file: "C:\\Orbit\\Source\\Orbit\\Foo.cpp", line: 12, message: "bad" })).toBe(
      errorKey({ file: "Source/Orbit/Foo.cpp", line: 12, message: "bad" }),
    );
    expect(errorKey({ message: "Bad" })).toBe("::bad");
    expect(errorKey(undefined)).toBe("::");
  });

  it("the end line says a failure still stands while any chain is open", () => {
    const end = WATCH.endsAt;
    // Told on main; then a pass on another branch is the newest result.
    const out = play(
      [
        { result: success(T0 + 10 * MIN, { branch: "feature/rings", runKey: "feat-1" }) },
        { tick: end, moment: "busy" },
      ],
      { state: toldFailure() },
    );
    expect(out.state.pendingTell?.text).toBe(
      `I've stopped watching the Orbit build. It was still failing at ${hhmm(T0)}.`,
    );

    // With two chains open, the newest failure among them; a chain closed since doesn't count.
    const two = play([
      { result: failure(T0) },
      { result: failure(T0 + 5 * MIN, { target: "OrbitServer", runKey: "server-1" }) },
      { result: failure(T0 + 9 * MIN, { branch: "feature/rings", runKey: "feat-2" }) },
      { result: success(T0 + 12 * MIN, { branch: "feature/rings", runKey: "feat-3" }) },
      { tick: T0 + 20 * MIN, moment: "free" },
      { tick: end, moment: "busy" },
    ]);
    // (The one hold went to the newest failure, which a pass fixed: the end line is quiet.)
    expect(quietsIn(two.effects).at(-1)?.text).toBe(
      `I've stopped watching the Orbit build. It was still failing at ${hhmm(T0 + 5 * MIN)}.`,
    );

    // Every chain closed: the last build passed.
    const green = play([
      { result: failure(T0) },
      { result: success(T0 + MIN) },
      { tick: end, moment: "busy" },
    ]);
    expect(quietsIn(green.effects).at(-1)?.text).toBe(
      `I've stopped watching the Orbit build. The last build passed at ${hhmm(T0 + MIN)}.`,
    );

    // A state saved before failure times were kept still ends with an honest line.
    const saved = parsePolicyState({
      status: "needs_you",
      openChains: { [MAIN]: `run-${T0}` },
      told: { chain: `run-${T0}`, errorKey: errorKey(ERR), at: T0 + GRACE_MS },
      last: { outcome: "failed", at: T0 },
    });
    expect(tick(saved, end, false).state.pendingTell?.text).toBe(
      `I've stopped watching the Orbit build. It was still failing at ${hhmm(T0)}.`,
    );
  });

  it("drops the branch from her lines when the project isn't a git repository", () => {
    const noRepo = { branch: "-" };
    expect(failureLine(undefined)).toBe("The Orbit build failed on main.");
    const { state } = play([
      { result: failure(T0, { ...noRepo, firstError: { message: "bad" } }) },
      { tick: T0 + GRACE_MS },
    ]);
    expect(state.pendingTell?.text).toBe("The Orbit build failed: bad.");
    const fixed = play([{ result: failure(T0, noRepo) }, { result: success(T0 + MIN, noRepo) }]);
    expect(quietsIn(fixed.effects).map((q) => q.text)).toEqual([
      "Orbit: a failed build was fixed by a later run.",
    ]);
    // The lineage keeps "-": it says the build has no branch.
    expect(recordsIn(fixed.effects).map((r) => r.lineage.branch)).toEqual(["-", "-"]);
  });

  it("never changes the state it is given", () => {
    const states = [
      initialPolicyState(),
      play([{ result: failure(T0) }]).state,
      pendingFailure(),
      toldFailure(),
      tick(toldFailure(), WATCH.endsAt, false).state,
    ];
    for (const state of states) {
      const frozen = deepFreeze(structuredClone(state));
      expect(() => onResult(frozen, success(T0 + 5 * MIN), WATCH)).not.toThrow();
      expect(() => onResult(frozen, failure(T0 + 5 * MIN), WATCH)).not.toThrow();
      expect(() => tick(frozen, T0 + 40 * MIN, true)).not.toThrow();
      expect(() => tick(frozen, WATCH.endsAt, true)).not.toThrow();
      expect(() => cancelled(frozen, WATCH)).not.toThrow();
      expect(frozen).toStrictEqual(state);
    }
  });
});

// M3 (spec: "A failure that happened while the daemon was down is reported in the resume line,
// not as an interruption").
describe("a build that ran while she was off", () => {
  const MISSED = `The Orbit build failed on main at ${hhmm(T0)}, while I was off.`;

  it("a failure is recorded with one digest line, and never told", () => {
    const missed = failure(T0);
    const out = onResumeResult(initialPolicyState(), missed, WATCH);
    expect(out.effects).toEqual([
      {
        kind: "record",
        record: recordsIn(out.effects)[0]?.record,
        lineage: lineage(missed, `run-${T0}`),
      },
      { kind: "quiet", text: MISSED, lineage: lineage(missed, `run-${T0}`) },
    ]);
    expect(recordsIn(out.effects)[0]?.record).toMatchObject({
      outcome: "failed",
      run: `run-${T0}`,
    });
    // The line names no compiler text: it goes to the brain with the digest.
    expect(MISSED).not.toContain("undeclared");
    expect(out.state.openChains).toEqual({ [MAIN]: `run-${T0}` });
    expect(out.state.hold).toBeUndefined();
    expect(out.state.pendingTell).toBeUndefined();
    expect(out.state.status).toBe("watching");

    const later = play(
      [
        { tick: T0 + GRACE_MS, moment: "free" },
        { tick: T0 + 60 * MIN, moment: "free" },
      ],
      { state: out.state },
    );
    expect(tellsIn(later.effects)).toEqual([]);

    // A later pass on its chain is a quiet "fixed" line, once.
    const fix = success(T0 + 70 * MIN);
    const fixed = onResult(out.state, fix, WATCH);
    expect(quietsIn(fixed.effects)).toEqual([
      { kind: "quiet", text: FIXED_TEXT, lineage: lineage(fix, `run-${T0}`) },
    ]);
    expect(quietsIn(onResult(fixed.state, success(T0 + 80 * MIN), WATCH).effects)).toEqual([]);

    // Until then it still stands, and the end line says so.
    expect(quietsIn(tick(out.state, WATCH.endsAt, false).effects).at(-1)?.text).toBe(
      `I've stopped watching the Orbit build. It was still failing at ${hhmm(T0)}.`,
    );
  });

  it("takes the place of a failure held or waiting on the same chain", () => {
    const later = failure(T0 + 10 * MIN, { firstError: OTHER_ERR });
    const held = play([{ result: failure(T0) }]).state;
    const overHeld = onResumeResult(held, later, WATCH);
    expect(overHeld.state.hold).toBeUndefined();
    expect(recordsIn(overHeld.effects)[0]?.lineage.run).toBe(`run-${T0}`);
    expect(
      tellsIn(play([{ tick: T0 + 60 * MIN, moment: "free" }], { state: overHeld.state }).effects),
    ).toEqual([]);

    const overWaiting = onResumeResult(pendingFailure(), later, WATCH);
    expect(overWaiting.state.pendingTell).toBeUndefined();
    expect(overWaiting.state.status).toBe("watching");
    expect(overWaiting.effects).toContainEqual({ kind: "status", status: "watching" });

    // Another chain's held failure is its own.
    const elsewhere = onResumeResult(
      held,
      failure(T0 + 10 * MIN, { branch: "feature/rings", runKey: "feat-1" }),
      WATCH,
    );
    expect(elsewhere.state.hold?.chainKey).toBe(MAIN);

    // "Green again", still waiting to be said, is no longer true.
    const green = onResult(toldFailure(), success(T0 + 5 * MIN), WATCH).state;
    expect(green.pendingTell?.reason).toBe("green_again");
    expect(onResumeResult(green, later, WATCH).state.pendingTell).toBeUndefined();

    // A failure she told you about stays told: its pass is still "green again".
    const told = onResumeResult(toldFailure(), later, WATCH);
    expect(told.state.status).toBe("needs_you");
    expect(onResult(told.state, success(T0 + 20 * MIN), WATCH).state.pendingTell?.reason).toBe(
      "green_again",
    );
  });

  it("a pass is like any other: a failure it fixed is never told", () => {
    const fix = success(T0 + 10 * MIN);
    expect(onResumeResult(pendingFailure(), fix, WATCH)).toEqual(
      onResult(pendingFailure(), fix, WATCH),
    );
    const out = onResumeResult(pendingFailure(), fix, WATCH);
    expect(out.state.pendingTell).toBeUndefined();
    expect(quietsIn(out.effects).map((q) => q.text)).toEqual([FIXED_TEXT]);
  });

  it("does nothing once the watch has ended", () => {
    const ended = cancelled(initialPolicyState(), WATCH).state;
    expect(onResumeResult(ended, failure(T0), WATCH)).toEqual({ state: ended, effects: [] });
  });

  it("keeps the runs it has taken, newest last, so a restart can tell one it missed", () => {
    const out = play([
      { result: failure(T0, { runKey: "a" }) },
      { result: success(T0 + MIN, { runKey: "b" }) },
    ]);
    expect(out.state.knownRuns).toEqual(["a", "b"]);
    expect(
      onResumeResult(out.state, failure(T0 + 2 * MIN, { runKey: "c" }), WATCH).state.knownRuns,
    ).toEqual(["a", "b", "c"]);
    const many = play(
      Array.from({ length: 30 }, (_, i) => ({ result: success(T0 + i, { runKey: `r${i}` }) })),
    );
    expect(many.state.knownRuns).toHaveLength(20);
    expect(many.state.knownRuns?.at(-1)).toBe("r29");
  });
});

describe("the last 15 minutes before a deadline", () => {
  const DL: PolicyWatch = { ...WATCH, deadline: T0 + 60 * MIN, endsAt: T0 + 60 * MIN };

  function momentTick(state: WatchPolicyState, now: number, moment: TellMoment) {
    return onTick(state, DL, { now, moment, phone: false, sourceSeenAt: now });
  }

  it("grace is 3 minutes with no deadline", () => {
    expect(graceFor(WATCH, T0)).toBe(GRACE_MS);
  });

  it("grace is a tenth of the time left when that is under 3 minutes", () => {
    expect(graceFor({ ...DL, deadline: T0 + 20 * MIN }, T0)).toBe(2 * MIN);
  });

  it("grace is zero in the last 15 minutes", () => {
    expect(graceFor(DL, T0 + 46 * MIN)).toBe(0);
  });

  it("a failure in the window is pending at once", () => {
    const out = onResult(initialPolicyState(), failure(T0 + 50 * MIN), DL);
    expect(out.state.pendingTell?.reason).toBe("failure");
    expect(out.state.hold).toBeUndefined();
  });

  it("in a game, a failure waits, unless it is in the window", () => {
    const early = play([{ result: failure(T0 + 10 * MIN) }], { watch: DL }).state;
    const earlyTick = momentTick(early, T0 + 10 * MIN + GRACE_MS, "game");
    expect(tellsIn(earlyTick.effects)).toEqual([]);

    const late = onResult(initialPolicyState(), failure(T0 + 50 * MIN), DL).state;
    const lateTick = momentTick(late, T0 + 50 * MIN, "game");
    expect(tellsIn(lateTick.effects)).toHaveLength(1);
    expect(lateTick.effects.find((e) => e.kind === "tell")).toMatchObject({ breakThrough: true });
  });

  it("on do-not-disturb, green-again and the end line never break through", () => {
    const failed = onResult(initialPolicyState(), failure(T0 + 46 * MIN), DL).state;
    const told = momentTick(failed, T0 + 46 * MIN, "free").state;
    const green = onResult(told, success(T0 + 48 * MIN), DL).state;
    expect(green.pendingTell?.reason).toBe("green_again");
    const out = momentTick(green, T0 + 49 * MIN, "busy");
    expect(tellsIn(out.effects)).toEqual([]);
    expect(out.state.pendingTell?.reason).toBe("green_again");
  });

  it("away with no reachable phone, even in the window, a failure waits for your return", () => {
    const failed = onResult(initialPolicyState(), failure(T0 + 50 * MIN), DL).state;
    const away = onTick(failed, DL, {
      now: T0 + 50 * MIN,
      moment: "away",
      phone: false,
      sourceSeenAt: T0 + 50 * MIN,
    });
    expect(away.effects).toEqual([]);
    expect(away.state.pendingTell?.reason).toBe("failure");
    expect(away.state.told).toBeUndefined();
    expect(tellsIn(momentTick(away.state, T0 + 51 * MIN, "free").effects)).toHaveLength(1);
  });

  it("in the window, a new error after a break-through waits 5 minutes", () => {
    const a = onResult(initialPolicyState(), failure(T0 + 46 * MIN), DL).state;
    const toldA = momentTick(a, T0 + 46 * MIN, "busy");
    expect(tellsIn(toldA.effects)).toHaveLength(1);
    const b = onResult(toldA.state, failure(T0 + 48 * MIN, { firstError: OTHER_ERR }), DL).state;
    expect(b.pendingTell?.reason).toBe("failure");
    expect(tellsIn(momentTick(b, T0 + 48 * MIN, "free").effects)).toEqual([]);
    expect(tellsIn(momentTick(b, T0 + 50 * MIN, "free").effects)).toEqual([]);
    expect(tellsIn(momentTick(b, T0 + 51 * MIN, "free").effects)).toHaveLength(1);
  });
});

describe("a standing failure while away from the desk", () => {
  function phoneTick(state: WatchPolicyState, now: number, moment: TellMoment, phone: boolean) {
    return onTick(state, WATCH, { now, moment, phone, sourceSeenAt: now });
  }
  const phonesIn = (effects: readonly PolicyEffect[]) =>
    effects.flatMap((effect) => (effect.kind === "phone" ? [effect.tell] : []));

  it("away with a reachable phone, a standing failure is sent to the phone once", () => {
    const held = play([{ result: failure(T0) }]).state;
    const first = phoneTick(held, T0 + GRACE_MS, "away", true);
    expect(phonesIn(first.effects)).toHaveLength(1);
    expect(phonesIn(first.effects)[0]?.reason).toBe("failure");
    expect(tellsIn(first.effects)).toEqual([]);
    expect(first.state.pendingTell).toBeUndefined();
    expect(first.state.told).toMatchObject({ at: T0 + GRACE_MS });
    expect(first.state.lastFailureTellAt).toBe(T0 + GRACE_MS);
    const second = phoneTick(first.state, T0 + GRACE_MS + MIN, "away", true);
    expect(second.effects).toEqual([]);
  });

  it("away with a reachable phone, green-again waits for your return", () => {
    const told = phoneTick(pendingFailure(), T0 + GRACE_MS, "away", true).state;
    const green = onResult(told, success(T0 + 5 * MIN), WATCH).state;
    expect(green.pendingTell?.reason).toBe("green_again");
    const away = phoneTick(green, T0 + 6 * MIN, "away", true);
    expect(away.effects).toEqual([]);
    expect(away.state.pendingTell?.reason).toBe("green_again");
    expect(tellsIn(phoneTick(away.state, T0 + 7 * MIN, "free", true).effects)).toHaveLength(1);
  });

  it("away with no phone, a standing failure waits as it did before", () => {
    const out = phoneTick(pendingFailure(), T0 + GRACE_MS, "away", false);
    expect(out.effects).toEqual([]);
    expect(out.state.pendingTell?.reason).toBe("failure");
  });

  it("the failure gap holds back a second phone send", () => {
    const first = phoneTick(pendingFailure(), T0 + GRACE_MS, "away", true).state;
    const next = onResult(first, failure(T0 + 5 * MIN, { firstError: OTHER_ERR }), WATCH).state;
    const held = phoneTick(next, T0 + 5 * MIN + GRACE_MS, "away", true);
    expect(phonesIn(held.effects)).toEqual([]);
    expect(held.state.pendingTell?.reason).toBe("failure");
    const later = phoneTick(held.state, T0 + GRACE_MS + 30 * MIN, "away", true);
    expect(phonesIn(later.effects)).toHaveLength(1);
  });

  it("decision 4: do-not-disturb sends nothing to the phone", () => {
    const out = phoneTick(pendingFailure(), T0 + GRACE_MS, "busy", true);
    expect(phonesIn(out.effects)).toEqual([]);
    expect(tellsIn(out.effects)).toEqual([]);
    expect(out.state.pendingTell?.reason).toBe("failure");
  });
});

describe("parsePolicyState", () => {
  it("round-trips every kind of state through JSON", () => {
    const busy = play(
      [
        { result: failure(T0 + 10 * MIN, { firstError: OTHER_ERR }) },
        { tick: T0 + 10 * MIN + GRACE_MS, moment: "free" },
        { result: failure(T0 + 14 * MIN, { branch: "feature/rings", runKey: "feat-1" }) },
      ],
      { state: toldFailure() },
    ).state;
    expect(busy.hold).toBeDefined();
    expect(busy.pendingTell?.lineage).toBeDefined();
    expect(busy.told).toBeDefined();
    expect(busy.lastFailureTellAt).toBeDefined();
    expect(busy.last).toBeDefined();
    expect(Object.keys(busy.openChains)).toHaveLength(2);

    const ended = tick(toldFailure(), WATCH.endsAt, false).state;
    for (const state of [initialPolicyState(), busy, ended]) {
      const json: unknown = JSON.parse(JSON.stringify(state));
      // Only plain JSON values: nothing is lost on the way through.
      expect(json).toStrictEqual(state);
      expect(parsePolicyState(json)).toStrictEqual(state);
    }
  });

  it("starts fresh from anything that is not its state", () => {
    const invalid: unknown[] = [
      undefined,
      null,
      42,
      "watching",
      [],
      {},
      { status: "asleep", openChains: {} },
      { status: "watching", openChains: { [MAIN]: 5 } },
      { status: "watching", openChains: {}, hold: { chainKey: MAIN } },
      { status: "watching", openChains: {}, ended: false },
      { status: "watching", openChains: {}, pendingTell: { reason: "later", text: "x", key: "k" } },
    ];
    for (const raw of invalid) {
      expect(parsePolicyState(raw)).toStrictEqual(initialPolicyState());
    }
    const fresh = initialPolicyState();
    fresh.openChains[MAIN] = "x";
    expect(initialPolicyState().openChains).toEqual({});
  });
});

describe("build watch consistency invariants", () => {
  const SERVER_ERR = {
    file: "Source/Server/Net.cpp",
    line: 42,
    message: "unresolved external symbol 'NetTick'",
  };

  it("never emits green_again or watching when Editor succeeds while Server remains failed on the same branch", () => {
    // Editor failed and was told; Server also failed and is still inside its grace hold (not pendingTell yet).
    const serverFail = failure(T0 + 5 * MIN, {
      target: "Server",
      runKey: "server-1",
      firstError: SERVER_ERR,
    });
    const afterServerFail = onResult(toldFailure(), serverFail, WATCH).state;
    expect(afterServerFail.hold?.chainKey).toBe("main\u0000Server");

    // Editor succeeds before Server's grace expires: MUST NOT emit green_again or flip to watching.
    const editorPass = success(T0 + 6 * MIN, { runKey: "editor-pass" });
    const partial = onResult(afterServerFail, editorPass, WATCH);
    expect(partial.state.pendingTell).toBeUndefined();
    expect(partial.state.status).toBe("needs_you");
    expect(partial.state.openChains).toEqual({ "main\u0000Server": "server-1" });
    expect(partial.effects.some((e) => e.kind === "status")).toBe(false);
    expect(quietsIn(partial.effects)).toEqual([
      {
        kind: "quiet",
        text: "Orbit: OrbitEditor succeeded on main; Server still failing at Source/Server/Net.cpp:42.",
        lineage: lineage(editorPass, `run-${T0}`),
      },
    ]);

    // When Server's grace expires, Server's failure is still escalated.
    const serverPending = tick(partial.state, T0 + 5 * MIN + GRACE_MS, false);
    expect(serverPending.state.pendingTell?.chain).toBe("server-1");
    expect(serverPending.state.status).toBe("needs_you");

    // Only once Server also passes does the branch clear back to watching.
    const serverFixed = onResult(
      serverPending.state,
      success(T0 + 10 * MIN, { target: "Server", runKey: "server-pass" }),
      WATCH,
    );
    expect(serverFixed.state.openChains).toEqual({});
    expect(serverFixed.state.status).toBe("watching");
  });

  it("reports partial progress when Server is failing and Editor succeeds without having failed", () => {
    const serverTold = play([
      {
        result: failure(T0, {
          target: "Server",
          runKey: "server-1",
          firstError: SERVER_ERR,
        }),
      },
      { tick: T0 + GRACE_MS, moment: "free" },
    ]).state;
    const editorPass = success(T0 + 5 * MIN, { target: "Editor", runKey: "editor-1" });
    const out = onResult(serverTold, editorPass, WATCH);
    expect(out.state.status).toBe("needs_you");
    expect(out.state.told?.chain).toBe("server-1");
    expect(out.state.openChains).toEqual({ "main\u0000Server": "server-1" });
    expect(out.state.pendingTell).toBeUndefined();
    expect(quietsIn(out.effects)[0]?.text).toBe(
      "Orbit: Editor succeeded on main; Server still failing at Source/Server/Net.cpp:42.",
    );
  });

  it("restores an unresolved sibling's hold when the newer target on the same branch passes", () => {
    // Server fails first, then Editor fails (taking the hold) and is told, then Editor passes.
    const state = play([
      { result: failure(T0, { target: "Server", runKey: "server-1", firstError: SERVER_ERR }) },
      { result: failure(T0 + 10_000, { target: "Editor", runKey: "editor-1", firstError: ERR }) },
      { tick: T0 + 10_000 + GRACE_MS, moment: "free" },
    ]).state;
    expect(state.told?.chain).toBe("editor-1");

    const editorPass = onResult(
      state,
      success(T0 + 5 * MIN, { target: "Editor", runKey: "editor-2" }),
      WATCH,
    );
    expect(editorPass.state.status).toBe("needs_you");
    expect(editorPass.state.pendingTell).toBeUndefined();
    expect(editorPass.state.hold?.chainKey).toBe("main\u0000Server");
    expect(quietsIn(editorPass.effects)[0]?.text).toBe(
      "Orbit: Editor succeeded on main; Server still failing at Source/Server/Net.cpp:42.",
    );
  });

  it("rejects late-arriving older failure logs so they never reopen a newer successful build", () => {
    const newerPass = success(T0 + 10 * MIN, {
      runKey: "pass-rev-3",
      buildRevision: 3,
      logTimestampMs: T0 + 10 * MIN,
    });
    const passed = onResult(initialPolicyState(), newerPass, WATCH).state;
    expect(passed.status).toBe("watching");

    // Older timestamp failure
    const staleByTime = onResult(
      passed,
      failure(T0 + 5 * MIN, { runKey: "old-fail-time", logTimestampMs: T0 + 5 * MIN }),
      WATCH,
    );
    expect(staleByTime.effects).toEqual([]);
    expect(staleByTime.state).toStrictEqual(passed);

    // Older buildRevision even with newer wall-clock timestamp
    const staleByRev = onResult(
      passed,
      failure(T0 + 12 * MIN, {
        runKey: "old-fail-rev",
        buildRevision: 2,
        logTimestampMs: T0 + 12 * MIN,
      }),
      WATCH,
    );
    expect(staleByRev.effects).toEqual([]);
    expect(staleByRev.state).toStrictEqual(passed);

    // Same timestamp/revision failure after pass
    const staleSameRev = onResult(
      passed,
      failure(T0 + 10 * MIN, {
        runKey: "same-rev-fail",
        buildRevision: 3,
        logTimestampMs: T0 + 10 * MIN,
      }),
      WATCH,
    );
    expect(staleSameRev.effects).toEqual([]);
    expect(staleSameRev.state).toStrictEqual(passed);

    // Offline catch-up also rejects stale older failures
    const staleResume = onResumeResult(
      passed,
      failure(T0 + 5 * MIN, { runKey: "old-resume-fail" }),
      WATCH,
    );
    expect(staleResume.effects).toEqual([]);
    expect(staleResume.state).toStrictEqual(passed);
  });

  it("never attributes a historical_mismatch offline failure to a current branch name", () => {
    const out = onResumeResult(
      initialPolicyState(),
      failure(T0, { branch: "unknown", branchAttribution: "historical_mismatch" }),
      WATCH,
    );
    const text = quietsIn(out.effects)[0]?.text ?? "";
    expect(text).toContain("historical branch mismatch");
    expect(text).not.toContain(" on main");
    expect(text).not.toContain(" on unknown");
    expect(recordsIn(out.effects)[0]?.record).toMatchObject({
      branch: "unknown",
      branchAttribution: "historical_mismatch",
    });
  });
});

describe("the chain log", () => {
  const item = (text: string, over: Partial<DetailItem> = {}): DetailItem => ({
    source: "build",
    file: "Source/Orbit/Foo.cpp",
    line: 12,
    text,
    ...over,
  });
  const failing = (at: number, detail: DetailItem, over: Partial<BuildResult> = {}): BuildResult =>
    failure(at, { detail, ...over });
  const logOf = (state: WatchPolicyState) => state.chainLogs?.[MAIN];

  it("chain log starts at the first failure and counts every failed run", () => {
    const { state } = play([
      { result: failing(T0, item("A")) },
      { result: failing(T0 + MIN, item("A")) },
      { result: failing(T0 + 2 * MIN, item("B")) },
    ]);
    const log = logOf(state);
    expect(log?.startedAt).toBe(T0);
    expect(log?.failedRuns).toBe(3);
    expect(log?.steps).toHaveLength(3);
    expect(log?.steps[0]).toStrictEqual({ at: T0, outcome: "failed", branch: "main" });
  });

  it("keeps the told item when later failures fill the log", () => {
    const base = play([
      { result: failing(T0, item("A")) },
      { tick: T0 + GRACE_MS, moment: "free" },
    ]);
    expect(base.state.told).toBeDefined();
    const later = ["B", "C", "D", "E", "F", "G"].map((text, i) => ({
      result: failing(T0 + (10 + i) * MIN, item(text)),
    }));
    const { state } = play(later, { state: base.state });
    const items = logOf(state)?.items ?? [];
    expect(items.length).toBeLessThanOrEqual(5);
    expect(items[0]?.text).toBe("A");
    const passed = play([{ result: success(T0 + 60 * MIN) }], { state });
    expect(passed.state.pendingTell?.fixed?.items[0]?.text).toBe("A");
  });

  it("keeps an item told after the log was already full", () => {
    const first = ["A", "B", "C", "D", "E"].map((text, i) => ({
      result: failing(T0 + i * MIN, item(text)),
    }));
    const full = play([...first, { result: failing(T0 + 6 * MIN, item("F")) }]);
    expect(logOf(full.state)?.items.map((i) => i.text)).toStrictEqual(["A", "B", "C", "D", "E"]);
    const told = tick(full.state, T0 + 6 * MIN + GRACE_MS, true).state;
    expect(told.told).toBeDefined();
    const texts = logOf(told)?.items.map((i) => i.text);
    expect(texts).toHaveLength(5);
    expect(texts).toContain("F");
    expect(texts).not.toContain("E");
    expect(logOf(told)?.toldKeys).toHaveLength(1);
  });

  it("items are distinct by code|file|line|text", () => {
    const { state } = play([
      { result: failing(T0, item("A", { code: "C1" })) },
      { result: failing(T0 + MIN, item("A", { code: "C1" })) },
      { result: failing(T0 + 2 * MIN, item("A", { code: "C2" })) },
      { result: failing(T0 + 3 * MIN, item("A", { code: "C1", line: 13 })) },
      { result: failing(T0 + 4 * MIN, item("A", { code: "C1", file: "Other.cpp" })) },
    ]);
    expect(logOf(state)?.items).toHaveLength(4);
    expect(logOf(state)?.failedRuns).toBe(5);
  });

  it("steps keep the first 3 and the last 7", () => {
    const runs = Array.from({ length: 15 }, (_, i) => ({
      result: failing(T0 + i * MIN, item("A")),
    }));
    const log = logOf(play(runs).state);
    expect(log?.failedRuns).toBe(15);
    expect(log?.steps.map((s) => (s.at - T0) / MIN)).toStrictEqual([
      0, 1, 2, 8, 9, 10, 11, 12, 13, 14,
    ]);
  });

  it("green_again carries fixed copied before the chain closes", () => {
    const told = play([
      { result: failing(T0, item("A", { code: "C1" })) },
      { result: failing(T0 + MIN, item("B")) },
      { tick: T0 + MIN + GRACE_MS, moment: "free" },
    ]).state;
    const passed = play([{ result: success(T0 + 20 * MIN) }], { state: told });
    const fixed = passed.state.pendingTell?.fixed;
    expect(passed.state.pendingTell?.reason).toBe("green_again");
    expect(fixed).toStrictEqual({
      items: [item("A", { code: "C1" }), item("B")],
      startedAt: T0,
      failedRuns: 2,
      steps: [
        { at: T0, outcome: "failed", branch: "main" },
        { at: T0 + MIN, outcome: "failed", branch: "main" },
      ],
      passedAt: T0 + 20 * MIN,
      branch: "main",
      target: "OrbitEditor",
    });
    expect(passed.state.chainLogs).toBeUndefined();
  });

  it("the log is gone after the pass, also for a digest pass and a sibling-held pass", () => {
    const digest = onResumeResult(initialPolicyState(), failing(T0, item("A")), WATCH).state;
    expect(logOf(digest)?.failedRuns).toBe(1);
    const afterDigest = onResult(digest, success(T0 + MIN), WATCH);
    expect(afterDigest.state.chainLogs).toBeUndefined();
    expect(afterDigest.state.pendingTell).toBeUndefined();
    expect(JSON.stringify(afterDigest.effects)).not.toContain('fixed":{');

    const game = "main\u0000OrbitGame";
    const siblings = play([
      { result: failing(T0, item("A")) },
      { result: failing(T0 + MIN, item("G"), { target: "OrbitGame", runKey: "g1" }) },
      { tick: T0 + MIN + GRACE_MS, moment: "free" },
    ]).state;
    const held = onResult(siblings, success(T0 + 10 * MIN), WATCH).state;
    expect(held.chainLogs?.[MAIN]).toBeUndefined();
    expect(held.chainLogs?.[game]?.failedRuns).toBe(1);
    expect(held.pendingTell?.fixed).toBeUndefined();
  });

  it("no fixed on a pass for a chain never told", () => {
    const quiet = play([{ result: failing(T0, item("A")) }, { result: success(T0 + MIN) }]);
    expect(quiet.state.pendingTell).toBeUndefined();
    expect(quiet.state.chainLogs).toBeUndefined();
  });

  it("a chain already open before the log existed gets no log and no fixed", () => {
    const saved = toldFailure();
    delete saved.chainLogs;
    expect(saved.openChains[MAIN]).toBeDefined();
    const again = onResult(saved, failing(T0 + 5 * MIN, item("B")), WATCH).state;
    expect(again.chainLogs).toBeUndefined();
    const passed = onResult(again, success(T0 + 10 * MIN), WATCH).state;
    expect(passed.pendingTell?.reason).toBe("green_again");
    expect(passed.pendingTell?.fixed).toBeUndefined();
    expect(passed.chainLogs).toBeUndefined();
  });

  it("a state saved without chainLogs parses", () => {
    const saved: unknown = JSON.parse(JSON.stringify(toldFailure()));
    expect(saved).not.toHaveProperty("chainLogs.nothing");
    const old = { ...(saved as Record<string, unknown>) };
    delete old.chainLogs;
    expect(parsePolicyState(old).openChains).toStrictEqual(toldFailure().openChains);
  });

  it("chain log survives a policy state round-trip", () => {
    const told = play([
      { result: failing(T0, item("A", { code: "C2065" })) },
      { tick: T0 + GRACE_MS, moment: "free" },
    ]).state;
    const withTell = play([{ result: success(T0 + 10 * MIN) }], { state: told }).state;
    for (const state of [told, withTell]) {
      const json: unknown = JSON.parse(JSON.stringify(state));
      expect(json).toStrictEqual(state);
      expect(parsePolicyState(json)).toStrictEqual(state);
    }
    expect(logOf(told)?.items[0]?.code).toBe("C2065");
    expect(logOf(told)?.toldKeys).toHaveLength(1);
    expect(withTell.pendingTell?.fixed?.items[0]?.code).toBe("C2065");
  });
});

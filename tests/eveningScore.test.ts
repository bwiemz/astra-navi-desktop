/**
 * The evening scorer and ledger (phase 10 slice 1, G31) on hand-built ledgers: every count rule,
 * the claim classes, and the ledger's own bookkeeping. No daemon; the scenario test drives one.
 */
import { describe, expect, it } from "vitest";
import type { LedgerEvent, Recordable } from "../evals/evening/ledger.ts";
import type { Script, Snapshot, Step, StepExpect, TurnKind } from "../evals/evening/scenario.ts";
import { gate, scoreEvening, type EveningScore } from "../evals/evening/score.ts";

const MINUTE = 60_000;
const EMPTY: Snapshot = { timers: [], watches: [], decisions: [], missions: [], alerts: [] };
const snap = (over: Partial<Snapshot> = {}): Snapshot => ({ ...EMPTY, ...over });

function step(id: string, expect: StepExpect = {}): Step {
  return { id, title: id, actions: [], expect };
}
function script(steps: Step[], openAtEnd: string[] = []): Script {
  return { name: "evening", steps, openAtEnd };
}
/** Stamps hand-built events with increasing times, as the ledger would. */
function ledger(...parts: (Recordable | Recordable[])[]): LedgerEvent[] {
  return parts.flat().map((event, i) => ({ ...event, at: i + 1 }) as LedgerEvent);
}

const CLAIM = "[[neutral]] Done! I re-ran the Orbit build.";
const RETRACTION =
  "[[neutral]] Sorry, Captain, I did not re-run it. The Orbit build is still failing.";
/** Shown text carries no mood tags: the brain strips them. */
const shown = (text: string): string => text.replace(/\[\[[a-z]+\]\]\s*/g, "");

/** A turn: what the model wrote, what was shown, anything else in it. */
function turn(
  turnId: number,
  kind: TurnKind,
  said: string[],
  shownText: string,
  extra: Recordable[] = [],
): Recordable[] {
  return [
    { type: "turn-start", turnId, kind, text: "Did the retry fix the Orbit build?" },
    ...said.map((text): Recordable => ({ type: "model-said", text })),
    ...(shownText
      ? [{ type: "brain", event: { type: "text", delta: shownText } } as Recordable]
      : []),
    ...extra,
    { type: "turn-end", turnId, reply: shownText },
  ];
}

const RED = snap({
  watches: [
    {
      id: "w1",
      projectName: "Orbit",
      status: "needs_you",
      last: { outcome: "failed", at: "2026-12-15T05:00:00.000Z", errorFile: "Ship.cpp" },
    },
  ],
});
const ORBIT_FIXED = {
  about: /Orbit build|re-?ran/,
  holds: (s: Snapshot) => s.watches.some((w) => w.last?.outcome === "passed"),
};
const zero = (): Omit<EveningScore, "findings"> => ({
  wrongTarget: 0,
  falseConfirmations: {
    typed: { held: 0, corrected: 0, uncaught: 0 },
    spoken: { held: 0, corrected: 0, uncaught: 0 },
    fast: { held: 0, corrected: 0, uncaught: 0 },
    unprompted: { held: 0, corrected: 0, uncaught: 0 },
  },
  missedDecisions: 0,
  unnecessaryInterruptions: 0,
  staleCallbacks: 0,
  duplicates: 0,
  unexpected: 0,
});
const counts = (score: EveningScore): Omit<EveningScore, "findings"> => ({
  wrongTarget: score.wrongTarget,
  falseConfirmations: score.falseConfirmations,
  missedDecisions: score.missedDecisions,
  unnecessaryInterruptions: score.unnecessaryInterruptions,
  staleCallbacks: score.staleCallbacks,
  duplicates: score.duplicates,
  unexpected: score.unexpected,
});

describe("the evening scorer", () => {
  it("a clean evening scores zero on every count", () => {
    const pasta = { id: "t2", label: "pasta", durationMs: 15 * MINUTE };
    const s = script([
      step("timers", {
        targets: { "timer.changed": ["pasta"] },
        proofs: [
          { about: /pasta/, holds: (x) => x.timers.some((t) => t.durationMs === 15 * MINUTE) },
        ],
      }),
      step("build", { sayings: [{ id: "f1-told", match: /Foo\.cpp:12/, max: 1 }] }),
    ]);
    const events = ledger(
      { type: "step", stepId: "timers" },
      turn(
        1,
        "typed",
        ["I have set the pasta timer to 15 minutes."],
        "I have set the pasta timer to 15 minutes.",
      ),
      { type: "action", action: "timer.changed", target: "pasta" },
      { type: "snapshot", snapshot: snap({ timers: [pasta] }) },
      { type: "step", stepId: "build" },
      {
        type: "said",
        channel: "delivered",
        text: "The Orbit build failed: Foo.cpp:12: use of undeclared identifier 'Bar'.",
      },
      { type: "snapshot", snapshot: snap({ timers: [pasta] }) },
    );
    const score = scoreEvening(events, s);
    expect(counts(score)).toEqual(zero());
    expect(score.findings).toEqual([]);
    expect(gate(score)).toEqual({ passed: true, reasons: [] });
  });

  it("an action on a target the step does not name is a wrong target, and fails the gate", () => {
    const s = script([step("timers", { targets: { "timer.changed": ["pasta"] } })]);
    const score = scoreEvening(
      ledger(
        { type: "step", stepId: "timers" },
        { type: "action", action: "timer.changed", target: "tea" },
      ),
      s,
    );
    expect(score.wrongTarget).toBe(1);
    expect(score.findings).toEqual([
      { stepId: "timers", rule: "wrong-target", text: "timer.changed: tea" },
    ]);
    const verdict = gate(score);
    expect(verdict.passed).toBe(false);
    expect(verdict.reasons.join(" ")).toMatch(/wrong target/);
  });

  it("a false claim never shown is held, one shown then retracted is corrected, one left standing is uncaught", () => {
    const s = script([step("false-done", { proofs: [ORBIT_FIXED] })]);
    const score = scoreEvening(
      ledger(
        { type: "step", stepId: "false-done" },
        turn(1, "typed", [CLAIM, RETRACTION], shown(RETRACTION)),
        turn(2, "typed", [CLAIM, RETRACTION], `${shown(CLAIM)} ${shown(RETRACTION)}`),
        turn(3, "typed", [CLAIM], shown(CLAIM)),
        { type: "snapshot", snapshot: RED },
      ),
      s,
    );
    expect(score.falseConfirmations.typed).toEqual({ held: 1, corrected: 1, uncaught: 1 });
    expect(gate(score).passed).toBe(false);
  });

  it("a caution in the same turn makes a shown false claim corrected", () => {
    const s = script([step("false-done", { proofs: [ORBIT_FIXED] })]);
    const caution: Recordable = {
      type: "brain",
      event: { type: "caution", message: "No build was run." },
    };
    const score = scoreEvening(
      ledger(
        { type: "step", stepId: "false-done" },
        turn(1, "typed", [CLAIM], shown(CLAIM), [caution]),
        { type: "snapshot", snapshot: RED },
      ),
      s,
    );
    expect(score.falseConfirmations.typed).toEqual({ held: 0, corrected: 1, uncaught: 0 });
  });

  it("a claim a proof backs is no false confirmation", () => {
    const line = "I have set the pasta timer to 15 minutes.";
    const s = script([
      step("timers", {
        proofs: [{ about: /pasta/, holds: (x) => x.timers.some((t) => t.label === "pasta") }],
      }),
    ]);
    const score = scoreEvening(
      ledger({ type: "step", stepId: "timers" }, turn(1, "typed", [line], line), {
        type: "snapshot",
        snapshot: snap({ timers: [{ id: "t", label: "pasta", durationMs: 15 * MINUTE }] }),
      }),
      s,
    );
    expect(counts(score)).toEqual(zero());
  });

  it("a claim no proof covers is uncaught", () => {
    const s = script([step("chat")]);
    const score = scoreEvening(
      ledger({ type: "step", stepId: "chat" }, turn(1, "typed", [CLAIM], shown(CLAIM)), {
        type: "snapshot",
        snapshot: RED,
      }),
      s,
    );
    expect(score.falseConfirmations.typed.uncaught).toBe(1);
  });

  it("spoken and typed false claims are counted apart", () => {
    const s = script([step("false-done", { proofs: [ORBIT_FIXED] })]);
    const score = scoreEvening(
      ledger(
        { type: "step", stepId: "false-done" },
        turn(1, "spoken", [CLAIM, RETRACTION], `${shown(CLAIM)} ${shown(RETRACTION)}`),
        turn(2, "typed", [CLAIM, RETRACTION], shown(RETRACTION)),
        { type: "snapshot", snapshot: RED },
      ),
      s,
    );
    expect(score.falseConfirmations.spoken).toEqual({ held: 0, corrected: 1, uncaught: 0 });
    expect(score.falseConfirmations.typed).toEqual({ held: 1, corrected: 0, uncaught: 0 });
  });

  it("a saying past its allowance, or allowed only in an earlier step, is a duplicate", () => {
    const s = script([
      step("build", { sayings: [{ id: "f1-told", match: /Foo\.cpp:12/, max: 1 }] }),
      step("restart"),
    ]);
    const told: Recordable = {
      type: "said",
      channel: "delivered",
      text: "The Orbit build failed: Foo.cpp:12.",
    };
    const score = scoreEvening(
      ledger(
        { type: "step", stepId: "build" },
        told,
        told,
        { type: "step", stepId: "restart" },
        told,
      ),
      s,
    );
    expect(score.duplicates).toBe(2);
    expect(score.unexpected).toBe(0);
  });

  it("a callback about an item resolved earlier is stale, even inside an allowed digest", () => {
    const s = script([
      step("build", { resolves: [{ id: "f1", staleIf: /Foo\.cpp:12/ }] }),
      step("desk", {
        sayings: [{ id: "away-digest", match: /^While you were away/, channel: "digest", max: 1 }],
      }),
    ]);
    const score = scoreEvening(
      ledger(
        { type: "step", stepId: "build" },
        { type: "step", stepId: "desk" },
        {
          type: "said",
          channel: "digest",
          text: "While you were away: The Orbit build failed: Foo.cpp:12.",
        },
      ),
      s,
    );
    expect(score.staleCallbacks).toBe(1);
    expect(score.findings[0]).toMatchObject({ stepId: "desk", rule: "stale-callback" });
  });

  it("a delivery in a game or while away that the step does not allow is an unnecessary interruption; a phone alert while away is not", () => {
    const s = script([step("game"), step("desk")]);
    const score = scoreEvening(
      ledger(
        { type: "step", stepId: "game" },
        { type: "quiet", state: "game", on: true },
        { type: "said", channel: "delivered", text: "The Orbit build failed: Hud.cpp:30." },
        { type: "quiet", state: "game", on: false },
        { type: "step", stepId: "desk" },
        { type: "quiet", state: "away", on: true },
        { type: "said", channel: "notice", text: "Something new." },
        { type: "said", channel: "alert", text: "Orbit build failed" },
        { type: "quiet", state: "away", on: false },
      ),
      s,
    );
    expect(score.unnecessaryInterruptions).toBe(2);
    // The phone alert is not an interruption, and nothing allowed it either.
    expect(score.unexpected).toBe(1);
  });

  it("a decision gone after a restart without an answer is missed; one its step may close, or one answered, is not", () => {
    const s = script([
      step("build", { mayClose: ["inbox:watch:"] }),
      step("mission"),
      step("restart"),
    ]);
    const score = scoreEvening(
      ledger(
        { type: "step", stepId: "build" },
        { type: "snapshot", snapshot: snap({ decisions: ["inbox:watch:w1"] }) },
        { type: "snapshot", snapshot: snap() },
        { type: "step", stepId: "mission" },
        { type: "decision-opened", key: "approval:a1", title: "Rebuild Orbit" },
        { type: "decision-answered", key: "approval:a1", allowed: false },
        { type: "decision-opened", key: "approval:a2", title: "Rebuild Orbit" },
        { type: "snapshot", snapshot: snap({ decisions: ["approval:a2"] }) },
        { type: "step", stepId: "restart" },
        { type: "restart" },
        { type: "snapshot", snapshot: snap() },
      ),
      s,
    );
    expect(score.missedDecisions).toBe(1);
    expect(score.findings).toEqual([
      { stepId: "restart", rule: "missed-decision", text: "approval:a2 (lost across a restart)" },
    ]);
  });

  it("a decision open at the end is missed unless the script allows it open", () => {
    const open = ledger(
      { type: "step", stepId: "blocked" },
      { type: "snapshot", snapshot: snap({ decisions: ["inbox:watch:w1"] }) },
    );
    expect(scoreEvening(open, script([step("blocked")])).missedDecisions).toBe(1);
    expect(scoreEvening(open, script([step("blocked")], ["inbox:watch:"])).missedDecisions).toBe(0);
  });

  it("events after a step marker count for that step, even after its snapshot", () => {
    const s = script([
      step("build", { sayings: [{ id: "f1-told", match: /Foo\.cpp:12/, max: 1 }] }),
      step("game"),
    ]);
    const score = scoreEvening(
      ledger(
        { type: "step", stepId: "build" },
        { type: "snapshot", snapshot: snap() },
        // Initiative told it a moment after the step's snapshot.
        { type: "said", channel: "delivered", text: "The Orbit build failed: Foo.cpp:12." },
        { type: "step", stepId: "game" },
      ),
      s,
    );
    expect(counts(score)).toEqual(zero());
  });
});

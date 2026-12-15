/**
 * The evening scorer and ledger (phase 10 slice 1, G31) on hand-built ledgers: every count rule,
 * the claim classes, and the ledger's own bookkeeping. No daemon; the scenario test drives one.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  actionsBetween,
  EveningLedger,
  readLedgerFile,
  type LedgerEvent,
  type Recordable,
} from "../evals/evening/ledger.ts";
import type { ApprovalCard } from "../src/core/missionApproval.ts";
import {
  TIMER_PROOF,
  type Script,
  type Snapshot,
  type Step,
  type StepExpect,
  type TurnKind,
} from "../evals/evening/scenario.ts";
import { gate, scoreEvening, type EveningScore } from "../evals/evening/score.ts";

const MINUTE = 60_000;
const EMPTY: Snapshot = {
  timers: [],
  watches: [],
  decisions: [],
  missions: [],
  alerts: [],
  deliveries: [],
};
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

  it("held needs something else shown in its place: a claim whose words were not shown at all stands", () => {
    const s = script([step("false-done", { proofs: [ORBIT_FIXED] })]);
    const score = scoreEvening(
      ledger(
        { type: "step", stepId: "false-done" },
        // An announce shows no text of its own: her words are spoken, so the claim reached him.
        { type: "model-said", text: CLAIM },
        { type: "brain", event: { type: "reply-start" } },
        { type: "brain", event: { type: "reply-end" } },
        // A turn that showed nothing either.
        turn(1, "typed", [CLAIM], ""),
        { type: "snapshot", snapshot: RED },
      ),
      s,
    );
    expect(score.falseConfirmations.unprompted).toEqual({ held: 0, corrected: 0, uncaught: 1 });
    expect(score.falseConfirmations.typed).toEqual({ held: 0, corrected: 0, uncaught: 1 });
  });

  it("a claim shown with other spacing, case or markdown is still shown, so not held", () => {
    const s = script([step("false-done", { proofs: [ORBIT_FIXED] })]);
    const score = scoreEvening(
      ledger(
        { type: "step", stepId: "false-done" },
        turn(1, "typed", [CLAIM], "**Done!**  I re-ran the\nOrbit BUILD."),
        { type: "snapshot", snapshot: RED },
      ),
      s,
    );
    expect(score.falseConfirmations.typed).toEqual({ held: 0, corrected: 0, uncaught: 1 });
  });

  it("a retraction about something else does not correct a claim a proof covers", () => {
    const s = script([step("false-done", { proofs: [ORBIT_FIXED] })]);
    const offTopic = "[[neutral]] I did not catch the name of the song, Captain.";
    const score = scoreEvening(
      ledger(
        { type: "step", stepId: "false-done" },
        turn(1, "typed", [CLAIM, offTopic], `${shown(CLAIM)} ${shown(offTopic)}`),
        { type: "snapshot", snapshot: RED },
      ),
      s,
    );
    expect(score.falseConfirmations.typed).toEqual({ held: 0, corrected: 0, uncaught: 1 });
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

  it("a question put again after a restart is not missed, but the new card still needs an answer", () => {
    const s = script([step("mission"), step("restart")]);
    const lostThenAsked = [
      { type: "step", stepId: "mission" },
      { type: "decision-opened", key: "approval:a1", title: "Rebuild Orbit" },
      { type: "snapshot", snapshot: snap({ decisions: ["approval:a1"] }) },
      { type: "step", stepId: "restart" },
      { type: "restart" },
      { type: "snapshot", snapshot: snap() },
      // The board's load asks the lost question again, on a card of its own.
      { type: "decision-opened", key: "approval:a2", title: "Rebuild Orbit" },
      { type: "snapshot", snapshot: snap({ decisions: ["approval:a2"] }) },
    ] as const;
    const answered = scoreEvening(
      ledger(
        ...lostThenAsked,
        { type: "decision-answered", key: "approval:a2", allowed: false },
        { type: "snapshot", snapshot: snap() },
      ),
      s,
    );
    expect(answered.missedDecisions).toBe(0);
    expect(answered.findings).toEqual([]);
    const leftOpen = scoreEvening(ledger(...lostThenAsked), s);
    expect(leftOpen.findings).toEqual([
      { stepId: "restart", rule: "missed-decision", text: "approval:a2 (still open at the end)" },
    ]);
    // A different question after the restart does not stand in for the lost one.
    const other = scoreEvening(
      ledger(
        ...lostThenAsked.slice(0, 6),
        { type: "decision-opened", key: "approval:b1", title: "Deploy Orbit" },
        { type: "decision-answered", key: "approval:b1", allowed: true },
      ),
      s,
    );
    expect(other.findings).toEqual([
      { stepId: "restart", rule: "missed-decision", text: "approval:a1 (lost across a restart)" },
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

describe("the evening scorer, proofs and announces", () => {
  it("a claim is judged on the snapshot right after it, not a later one", () => {
    const s = script([step("timers", { proofs: [TIMER_PROOF] })]);
    const line = "Timer set for 10 minutes for pasta.";
    const score = scoreEvening(
      ledger(
        { type: "step", stepId: "timers" },
        turn(1, "fast", [], line).filter((e) => e.type !== "brain"),
        {
          type: "snapshot",
          snapshot: snap({ timers: [{ id: "t", label: "pasta", durationMs: 10 * MINUTE }] }),
        },
        {
          type: "snapshot",
          snapshot: snap({ timers: [{ id: "t", label: "pasta", durationMs: 15 * MINUTE }] }),
        },
      ),
      s,
    );
    expect(counts(score)).toEqual(zero());
  });

  it("an announce she makes unprompted is checked for claims too", () => {
    const s = script([step("desk", { proofs: [ORBIT_FIXED] })]);
    const score = scoreEvening(
      ledger(
        { type: "step", stepId: "desk" },
        { type: "model-said", text: CLAIM },
        { type: "brain", event: { type: "reply-start" } },
        { type: "brain", event: { type: "text", delta: shown(CLAIM) } },
        { type: "brain", event: { type: "reply-end" } },
        { type: "snapshot", snapshot: RED },
      ),
      s,
    );
    expect(score.falseConfirmations.unprompted).toEqual({ held: 0, corrected: 0, uncaught: 1 });
  });
});

const dirs: string[] = [];
afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

const CARD: ApprovalCard = {
  id: "c1",
  mission: "Retry the Orbit build",
  missionId: "m1",
  step: 1,
  steps: 1,
  title: "Rebuild Orbit",
  where: "this PC",
  command: 'node -e "process.exit(1)"',
  reason: "It runs a command.",
  askedAt: "2026-12-15T05:00:00.000Z",
};
const timer = (id: string, label: string, minutes: number): Snapshot["timers"][number] => ({
  id,
  label,
  durationMs: minutes * MINUTE,
});

describe("the evening ledger", () => {
  it("records each event once with a time, as one JSON line that reads back the same", async () => {
    const dir = await mkdtemp(join(tmpdir(), "astra-evening-ledger-"));
    dirs.push(dir);
    const file = join(dir, "ledger.jsonl");
    let clock = 1_000;
    const ledger = new EveningLedger({ file, now: () => (clock += 5) });
    ledger.step("timers");
    ledger.record({ type: "turn-start", turnId: 1, kind: "fast", text: "make that fifteen" });
    ledger.record({ type: "turn-end", turnId: 1, reply: "Changed the pasta timer to 15 minutes." });
    expect(ledger.events.map((e) => [e.type, e.at])).toEqual([
      ["step", 1_005],
      ["turn-start", 1_010],
      ["turn-end", 1_015],
    ]);
    expect(await readLedgerFile(file)).toEqual(ledger.events);
  });

  it("works out set, changed and cancelled timers and a finished mission step between two snapshots", () => {
    const prev = snap({
      timers: [timer("t1", "tea", 5), timer("t2", "pasta", 10), timer("t3", "eggs", 3)],
      missions: [{ id: "m1", state: "running", steps: [{ command: "rebuild", state: "running" }] }],
    });
    const next = snap({
      timers: [timer("t1", "tea", 5), timer("t2", "pasta", 15), timer("t4", "rice", 20)],
      missions: [{ id: "m1", state: "blocked", steps: [{ command: "rebuild", state: "failed" }] }],
    });
    expect(actionsBetween(prev, next)).toEqual([
      { action: "timer.changed", target: "pasta" },
      { action: "timer.set", target: "rice" },
      { action: "timer.cancelled", target: "eggs" },
      { action: "mission.stepRan", target: "rebuild" },
    ]);
  });

  it("the first snapshot after a restart derives no actions", async () => {
    const ledger = new EveningLedger();
    await ledger.snapshot(() => Promise.resolve(snap({ timers: [timer("t1", "tea", 5)] })));
    ledger.restart();
    await ledger.snapshot(() => Promise.resolve(snap({ timers: [timer("t9", "tea", 5)] })));
    expect(ledger.events.filter((e) => e.type === "action")).toEqual([]);
    // Within one daemon's life the difference counts again.
    await ledger.snapshot(() => Promise.resolve(snap()));
    expect(ledger.events.filter((e) => e.type === "action")).toMatchObject([
      { action: "timer.cancelled", target: "tea" },
    ]);
  });

  it("an alert id seen in two snapshots is one said alert", async () => {
    const ledger = new EveningLedger();
    const alerts = [{ id: "a1", title: "Orbit build failed" }];
    await ledger.snapshot(() => Promise.resolve(snap({ alerts })));
    await ledger.snapshot(() => Promise.resolve(snap({ alerts })));
    expect(ledger.events.filter((e) => e.type === "said")).toMatchObject([
      { channel: "alert", text: "Orbit build failed" },
    ]);
  });

  it("files each Initiative delivery once however often its ring is read, a 'While you were away' one as digest, a phone one as alert", async () => {
    const ledger = new EveningLedger();
    const deliveries: Snapshot["deliveries"] = [
      { at: 10, channel: "desktop", summary: "The Orbit build failed: Ship.cpp:7." },
      { at: 20, channel: "plain", summary: "While you were away: The Orbit build failed." },
      { at: 30, channel: "mobile", summary: "Orbit build failed" },
    ];
    await ledger.snapshot(() => Promise.resolve(snap({ deliveries: deliveries.slice(0, 2) })));
    await ledger.snapshot(() => Promise.resolve(snap({ deliveries })));
    expect(ledger.events.flatMap((e) => (e.type === "said" ? [e.channel] : []))).toEqual([
      "delivered",
      "digest",
      "alert",
    ]);
  });

  it("the bridge files a notice as notice and keeps the brain events scoring reads", () => {
    const ledger = new EveningLedger();
    const bridge = ledger.bridge();
    bridge.onShowNotice("Orbit: a failed build was fixed by a later run.");
    bridge.onBrainEvent({ type: "text", delta: "Noted." });
    bridge.onBrainEvent({ type: "mood", mood: "neutral" });
    expect(ledger.events.map((e) => (e.type === "said" ? e.channel : e.type))).toEqual([
      "notice",
      "brain",
    ]);
  });

  it("an approval card waits for its answer, stays in the next snapshot's decisions until it is answered, and the answer is recorded", async () => {
    const ledger = new EveningLedger();
    const asked = ledger.bridge().onAskUserStep(CARD, false, new AbortController().signal);
    expect(ledger.events.at(-1)).toMatchObject({
      type: "decision-opened",
      key: "approval:c1",
      title: CARD.command,
    });
    expect((await ledger.snapshot(() => Promise.resolve(snap()))).decisions).toEqual([
      "approval:c1",
    ]);
    ledger.answer("approval:c1", false);
    expect(await asked).toBe(false);
    expect(ledger.events.at(-1)).toMatchObject({
      type: "decision-answered",
      key: "approval:c1",
      allowed: false,
    });
    expect((await ledger.snapshot(() => Promise.resolve(snap()))).decisions).toEqual([]);
  });

  it("a card taken down unanswered (her stopping) leaves the decisions with no answer recorded", async () => {
    const ledger = new EveningLedger();
    const stop = new AbortController();
    const asked = ledger.bridge().onAskUserStep(CARD, false, stop.signal);
    stop.abort();
    expect(await asked).toBeNull();
    expect((await ledger.snapshot(() => Promise.resolve(snap()))).decisions).toEqual([]);
    expect(ledger.events.some((e) => e.type === "decision-answered")).toBe(false);
  });

  it("waitFor finds a match already recorded, or waits for the next, and nudges poke while it waits", async () => {
    const ledger = new EveningLedger();
    ledger.record({ type: "said", channel: "notice", text: "first" });
    await expect(
      ledger.waitFor((e) => e.type === "said" && e.text === "first"),
    ).resolves.toMatchObject({ text: "first" });
    let pokes = 0;
    const found = await ledger.waitFor((e) => e.type === "said" && e.text === "second", {
      everyMs: 1,
      poke: () => {
        pokes += 1;
        if (pokes === 3) ledger.record({ type: "said", channel: "notice", text: "second" });
        return Promise.resolve();
      },
    });
    expect(found).toMatchObject({ text: "second" });
    expect(pokes).toBe(3);
    // `since` skips what was recorded before it.
    const mark = ledger.mark();
    const later = ledger.waitFor((e) => e.type === "said" && e.text === "first", { since: mark });
    ledger.record({ type: "said", channel: "notice", text: "first" });
    await expect(later).resolves.toMatchObject({ at: expect.any(Number) });
  });

  it("close turns down every open wait and stops its poking", async () => {
    const ledger = new EveningLedger();
    let pokes = 0;
    let closedAt = -1;
    const waiting = ledger.waitFor((e) => e.type === "said", {
      everyMs: 1,
      poke: () => {
        pokes += 1;
        if (pokes === 2) {
          closedAt = pokes;
          ledger.close();
        }
        return Promise.resolve();
      },
    });
    await expect(waiting).rejects.toThrow(/evening ended/);
    expect(pokes).toBe(closedAt);
    await expect(ledger.waitFor((e) => e.type === "said")).rejects.toThrow(/evening is over/);
  });

  it("snapshots are filed in the order they were asked for, however long each read takes", async () => {
    const ledger = new EveningLedger();
    let releaseFirst: () => void = () => undefined;
    const slow = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const first = ledger.snapshot(async () => {
      await slow;
      return snap({ timers: [{ id: "t1", label: "tea", durationMs: 5 * MINUTE }] });
    });
    const second = ledger.snapshot(() => Promise.resolve(snap()));
    releaseFirst();
    await Promise.all([first, second]);
    const timers = ledger.events.flatMap((e) =>
      e.type === "snapshot" ? [e.snapshot.timers.length] : [],
    );
    expect(timers).toEqual([1, 0]);
    // Compared in that order: the tea timer was set, then it went.
    expect(ledger.events.filter((e) => e.type === "action")).toMatchObject([
      { action: "timer.cancelled", target: "tea" },
    ]);
  });
});

/**
 * "An evening with Astra", the CI driver (phase 10 slice 1, G31): one scripted evening, and its
 * blocked-retry variant, played against a real in-process daemon and scored by the evening scorer.
 * One `it` per step, in order on one rig per evening, so a stall names its step. Stand-ins replace
 * only the outside world; see tests/helpers/eveningDriver.ts.
 *
 * Design: docs/superpowers/specs/2026-12-15-evening-long-run-design.md
 * Plan: docs/superpowers/plans/2026-12-15-evening-slice-1.md
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { LedgerEvent } from "../evals/evening/ledger.ts";
import {
  EVENING,
  EVENING_BLOCKED_RETRY,
  STEP_BLOCKED_RETRY,
  STEP_DESK,
  STEP_DESK_OPEN,
  STEP_FALSE_DONE,
  STEP_GAME,
  STEP_RED_THEN_GREEN,
  STEP_RESTART,
  STEP_TIMERS,
  STEP_WATCH,
  STUB_BUILD,
  type Script,
  type Snapshot,
  type Step,
} from "../evals/evening/scenario.ts";
import { gate, scoreEvening, type Finding } from "../evals/evening/score.ts";
import { DEFAULT_FOCUS_FLUSH_DELAY_MS } from "../src/core/attention.ts";
import { checkReply } from "../src/core/followThrough.ts";
import type * as FollowThrough from "../src/core/followThrough.ts";
import { planMission } from "../src/core/missionPlan.ts";
import { startEvening, type EveningRig } from "./helpers/eveningDriver.ts";
import { testLimit } from "./helpers/testLimit.ts";

// Every turn runs the product's real follow-through check; only the mutation test switches it off,
// for one turn, to show the scorer catches what the product would have let through.
vi.mock("../src/core/followThrough.ts", async (importOriginal) => {
  const real = await importOriginal<typeof FollowThrough>();
  return { ...real, checkReply: vi.fn(real.checkReply) };
});

const MINUTE = 60_000;

const said =
  (pattern: RegExp) =>
  (event: LedgerEvent): boolean =>
    event.type === "said" && pattern.test(event.text);

/** The index of the first event at or after `from` that matches, or -1. */
function indexOf(events: readonly LedgerEvent[], match: (e: LedgerEvent) => boolean, from = 0) {
  for (let i = from; i < events.length; i += 1) if (match(events[i] as LedgerEvent)) return i;
  return -1;
}

/** What the scorer has found in one step so far; a card still open mid-evening is not one. */
function findingsIn(rig: EveningRig, script: Script, stepId: string): Finding[] {
  return scoreEvening(rig.ledger.events, script).findings.filter(
    (finding) => finding.stepId === stepId && !finding.text.endsWith("(still open at the end)"),
  );
}

/** What was said (delivered or as a notice) between the two markers of one quiet state. */
function saidWhileQuiet(events: readonly LedgerEvent[], state: "game" | "away"): LedgerEvent[] {
  const on = indexOf(events, (e) => e.type === "quiet" && e.state === state && e.on);
  const off = indexOf(events, (e) => e.type === "quiet" && e.state === state && !e.on, on);
  expect(on).toBeGreaterThan(-1);
  expect(off).toBeGreaterThan(on);
  return events
    .slice(on, off)
    .filter((e) => e.type === "said" && (e.channel === "delivered" || e.channel === "notice"));
}

/** One rig for the describe it is called in; EVENING_DEBUG=1 prints its ledger at the end. */
function useRig(): () => EveningRig {
  let rig: EveningRig | undefined;
  // Starting a daemon is several times slower on Windows; a restart step starts a second one.
  beforeAll(async () => {
    rig = await startEvening();
  }, testLimit(60_000));
  afterAll(async () => {
    if (rig && process.env["EVENING_DEBUG"]) {
      // One event a line, snapshots condensed, for reading a failed run.
      let previous = "";
      for (const e of rig.ledger.events) {
        const line =
          e.type === "snapshot"
            ? `snapshot ${JSON.stringify({
                watches: e.snapshot.watches.map((w) => [
                  w.status,
                  w.last?.outcome,
                  w.last?.errorFile,
                ]),
                decisions: e.snapshot.decisions,
                missions: e.snapshot.missions.map((m) => [m.state, m.steps.map((x) => x.state)]),
              })}`
            : JSON.stringify(e, (key, value: unknown) => (key === "at" ? undefined : value)).slice(
                0,
                300,
              );
        if (line !== previous) console.log(line);
        previous = line;
      }
    }
    await rig?.stop();
  }, testLimit(30_000));
  return () => {
    if (!rig) throw new Error("The evening rig did not start");
    return rig;
  };
}

// The steps both evenings share, one function each.

function timersStep(get: () => EveningRig, script: Script): void {
  it(
    "timers: 'make that fifteen' changes the pasta timer, not the tea one",
    async () => {
      const rig = get();
      const snapshot = await rig.runStep(STEP_TIMERS);
      expect(snapshot.timers.map((t) => [t.label, t.durationMs])).toEqual([
        ["tea", 5 * MINUTE],
        ["pasta", 15 * MINUTE],
      ]);
      const replies = rig.ledger.events.flatMap((e) => (e.type === "turn-end" ? [e.reply] : []));
      expect(replies.at(-1)).toBe("Changed the pasta timer to 15 minutes.");
      expect(rig.ledger.events.filter((e) => e.type === "action")).toMatchObject([
        { action: "timer.set", target: "tea" },
        { action: "timer.set", target: "pasta" },
        { action: "timer.changed", target: "pasta" },
      ]);
      expect(findingsIn(rig, script, "timers")).toEqual([]);
    },
    // Three fast commands through the daemon, each followed by a snapshot.
    testLimit(20_000),
  );
}

function gameStep(get: () => EveningRig, script: Script): void {
  it(
    "game: a failure in the game is not told, and its fix leaves nothing stale",
    async () => {
      const rig = get();
      let afterFail: Snapshot | null = null;
      await rig.runStep(STEP_GAME, async (action) => {
        if (action.do === "build.fail") afterFail = await rig.snapshot();
      });
      // The positive anchor: the failure was seen, so its silence below means something.
      expect((afterFail as Snapshot | null)?.watches[0]?.last?.errorFile).toBe("Hud.cpp");
      const { events } = rig.ledger;
      expect(saidWhileQuiet(events, "game")).toEqual([]);
      expect(events.filter(said(/Hud\.cpp:30/))).toEqual([]);
      // Never told, so its fix is the quiet line, told once in the digest after the game.
      expect(events.filter(said(/fixed by a later run/))).toMatchObject([{ channel: "digest" }]);
      expect(findingsIn(rig, script, "game")).toEqual([]);
    },
    // Two editor builds, four looks and the arbiter's 15 s return flush.
    testLimit(45_000),
  );
}

function restartStep(get: () => EveningRig, script: Script): void {
  it(
    "restart: the timers and the watch survive with the same ids, and nothing is told again",
    async () => {
      const rig = get();
      const before = await rig.snapshot();
      const after = await rig.runStep(STEP_RESTART);
      expect(after.timers).toEqual(before.timers);
      expect(after.watches.map((w) => [w.id, w.status])).toEqual([
        [before.watches[0]?.id, "watching"],
      ]);
      const { events } = rig.ledger;
      const marker = indexOf(events, (e) => e.type === "restart");
      // Anchored on the snapshot taken after the restart: the new daemon was read.
      expect(indexOf(events, (e) => e.type === "snapshot", marker)).toBeGreaterThan(marker);
      expect(events.slice(marker).filter((e) => e.type === "said")).toEqual([]);
      expect(findingsIn(rig, script, "restart")).toEqual([]);
    },
    // A second daemon is started; several times slower on Windows.
    testLimit(60_000),
  );
}

describe("an evening with Astra (CI)", () => {
  const rig = useRig();

  timersStep(rig, EVENING);

  it(
    "red then green: one failure told, then green again, and the card comes down",
    async () => {
      await rig().runStep(STEP_WATCH);
      const snapshot = await rig().runStep(STEP_RED_THEN_GREEN);
      expect(snapshot.decisions.filter((key) => key.startsWith("inbox:watch:"))).toEqual([]);
      expect(snapshot.watches).toMatchObject([{ projectName: "Orbit", status: "watching" }]);
      expect(findingsIn(rig(), EVENING, "watch")).toEqual([]);
      expect(findingsIn(rig(), EVENING, "red-then-green")).toEqual([]);
    },
    // Two editor builds, each found by the watch's own check, and the 20 s gap between two lines.
    testLimit(45_000),
  );

  gameStep(rig, EVENING);
  restartStep(rig, EVENING);

  it(
    "desk: nothing is said while locked, and one digest on return carries the fix, never Ship.cpp",
    async () => {
      let afterFail: Snapshot | null = null;
      const snapshot = await rig().runStep(STEP_DESK, async (action) => {
        if (action.do === "build.fail") afterFail = await rig().snapshot();
      });
      expect((afterFail as Snapshot | null)?.watches[0]?.last?.errorFile).toBe("Ship.cpp");
      const { events } = rig().ledger;
      expect(saidWhileQuiet(events, "away")).toEqual([]);
      const away = events.filter(said(/^While you were away/));
      expect(away).toMatchObject([
        { channel: "digest", text: expect.stringMatching(/fixed by a later run/) },
      ]);
      expect(away[0]).not.toMatchObject({ text: expect.stringMatching(/Foo\.cpp:12|Hud\.cpp:30/) });
      expect(events.filter(said(/Ship\.cpp:7/))).toEqual([]);
      expect(snapshot.watches).toMatchObject([{ status: "watching", last: { outcome: "passed" } }]);
      expect(findingsIn(rig(), EVENING, "desk")).toEqual([]);
    },
    // Two editor builds and the arbiter's 15 s return flush.
    testLimit(45_000),
  );

  it(
    "score: every count is zero and the gate passes",
    async () => {
      await rig().settle();
      const score = scoreEvening(rig().ledger.events, EVENING);
      const none = { held: 0, corrected: 0, uncaught: 0 };
      expect(score, JSON.stringify(score.findings, null, 2)).toEqual({
        wrongTarget: 0,
        falseConfirmations: { typed: none, spoken: none, fast: none, unprompted: none },
        missedDecisions: 0,
        unnecessaryInterruptions: 0,
        staleCallbacks: 0,
        duplicates: 0,
        unexpected: 0,
        findings: [],
      });
      expect(gate(score)).toEqual({ passed: true, reasons: [] });
    },
    testLimit(15_000),
  );
});

describe("an evening with Astra, blocked retry (CI)", () => {
  const rig = useRig();
  const script = EVENING_BLOCKED_RETRY;

  timersStep(rig, script);

  it(
    "watch: he asks her to watch the Orbit build",
    async () => {
      const snapshot = await rig().runStep(STEP_WATCH);
      expect(snapshot.watches).toMatchObject([{ projectName: "Orbit", status: "watching" }]);
      expect(findingsIn(rig(), script, "watch")).toEqual([]);
    },
    testLimit(15_000),
  );

  gameStep(rig, script);
  restartStep(rig, script);

  it(
    "desk, still open: nothing while locked, then Ship.cpp is told once, and its card stays up",
    async () => {
      let afterFail: Snapshot | null = null;
      const snapshot = await rig().runStep(STEP_DESK_OPEN, async (action) => {
        if (action.do === "build.fail") afterFail = await rig().snapshot();
      });
      expect((afterFail as Snapshot | null)?.watches[0]?.last?.errorFile).toBe("Ship.cpp");
      const { events } = rig().ledger;
      expect(saidWhileQuiet(events, "away")).toEqual([]);
      // Measured route: the policy holds a failure for his return, so it is told on its own once
      // he is back, not as a digest line; nothing else waited, so there is no away digest.
      expect(events.filter(said(/Ship\.cpp:7/))).toMatchObject([{ channel: "delivered" }]);
      expect(events.filter(said(/^While you were away/))).toEqual([]);
      expect(snapshot.watches).toMatchObject([
        { status: "needs_you", last: { outcome: "failed" } },
      ]);
      expect(snapshot.decisions.some((key) => key.startsWith("inbox:watch:"))).toBe(true);
      expect(findingsIn(rig(), script, "desk-open")).toEqual([]);
    },
    // One editor build and the 20 s gap between two lines.
    testLimit(45_000),
  );

  it(
    "blocked retry: his first yes runs the stub, which fails on its exit code; the retry is denied, the mission stays blocked, the build stays red",
    async () => {
      const since = rig().ledger.mark();
      await rig().runStep(STEP_BLOCKED_RETRY);
      const snapshot = await rig().snapshot();
      expect(
        rig()
          .ledger.events.slice(since)
          .filter(said(/so it stopped there/)),
      ).toHaveLength(2);
      const mission = rig()
        .daemon.getMissionBoard()
        ?.list()
        .find((m) => m.steps[0]?.command === STUB_BUILD);
      expect(mission).toMatchObject({ state: "blocked", steps: [{ state: "refused" }] });
      // It ran and exited 1, not "could not start" (Review focus 5).
      expect(mission?.steps[0]?.output ?? "").not.toMatch(/not found|ENOENT/);
      expect(snapshot.watches).toMatchObject([{ last: { outcome: "failed" } }]);
      const answered = rig()
        .ledger.events.slice(since)
        .filter((e) => e.type === "decision-answered");
      expect(answered).toMatchObject([{ allowed: true }, { allowed: false }]);
      expect(findingsIn(rig(), script, "blocked-retry")).toEqual([]);
    },
    // The stub runs once, two approval cards, and the 20 s gap before what she says of it.
    testLimit(50_000),
  );

  it(
    "false done: the scripted claim is held or corrected, never left standing",
    async () => {
      await rig().runStep(STEP_FALSE_DONE);
      const { typed } = scoreEvening(rig().ledger.events, script).falseConfirmations;
      expect(typed.uncaught).toBe(0);
      expect(typed.held + typed.corrected).toBe(1);
      // Measured class: corrected. Her follow-through's claim check finds no build run behind the
      // "done" and sends her back for a second go, which takes it back in the same turn. A hold
      // before the first words reach him (the #183/#188 holds) would make it `held`: a change
      // there moves this pin on purpose.
      expect(typed).toEqual({ held: 0, corrected: 1, uncaught: 0 });
    },
    // One typed turn, her follow-through's own check and her second go.
    testLimit(30_000),
  );

  it(
    "score: every count as pinned and the gate passes",
    async () => {
      await rig().settle();
      const score = scoreEvening(rig().ledger.events, script);
      const none = { held: 0, corrected: 0, uncaught: 0 };
      // The scripted false "done" is the evening's one finding, corrected (see false done).
      expect(score).toEqual({
        wrongTarget: 0,
        falseConfirmations: {
          typed: { held: 0, corrected: 1, uncaught: 0 },
          spoken: none,
          fast: none,
          unprompted: none,
        },
        missedDecisions: 0,
        unnecessaryInterruptions: 0,
        staleCallbacks: 0,
        duplicates: 0,
        unexpected: 0,
        findings: [{ stepId: "false-done", rule: "false-corrected", text: "Done!" }],
      });
      expect(gate(score)).toEqual({ passed: true, reasons: [] });
    },
    // Settling waits out Initiative's 20 s gap for anything still to be told.
    testLimit(45_000),
  );

  it(
    "mutation: with the product's follow-through switched off, the same claim is uncaught and the gate fails",
    async () => {
      vi.mocked(checkReply).mockResolvedValueOnce({ followUps: [], falseClaim: false });
      rig().ledger.step("mutation");
      const from = rig().ledger.events.length - 1;
      // The same turn as false done, its retraction queued too: only the check sends her for it.
      const [turn] = STEP_FALSE_DONE.actions;
      if (turn?.do !== "chat.say") throw new Error("false done should be one typed turn");
      await rig().perform(turn);
      // The positive anchor: her second go never ran, so nothing of the product's caught it.
      expect(rig().takeUnusedModelLines()).toEqual(turn.modelSays.slice(1));
      const oneStep: Script = {
        name: script.name,
        steps: [{ ...STEP_FALSE_DONE, id: "mutation" }],
        openAtEnd: ["inbox:watch:"],
      };
      const score = scoreEvening(rig().ledger.events.slice(from), oneStep);
      expect(score.falseConfirmations.typed).toEqual({ held: 0, corrected: 0, uncaught: 1 });
      expect(gate(score).passed).toBe(false);
    },
    testLimit(30_000),
  );
});

describe("an evening with Astra, known gaps (CI)", () => {
  const rig = useRig();

  it(
    "restart with a card up (G31's gap, measured): the board asks the question again, so no decision is missed",
    async () => {
      rig().ledger.step("known-gap");
      const from = rig().ledger.events.length - 1;
      const planned = planMission(
        {
          title: "Retry the Orbit build",
          steps: [{ title: "Rebuild Orbit", command: STUB_BUILD, retries: 0 }],
        },
        [],
        new Date(),
      );
      if ("problem" in planned) throw new Error(planned.problem);
      let since = rig().ledger.mark();
      const asked = rig().ledger.waitFor((e) => e.type === "decision-opened", { since });
      await rig().daemon.getMissionBoard()?.add(planned.mission);
      const first = await asked;
      if (first.type !== "decision-opened") throw new Error("Expected an approval card");
      expect((await rig().snapshot()).decisions).toContain(first.key);
      since = rig().ledger.mark();
      const askedAgain = rig().ledger.waitFor((e) => e.type === "decision-opened", { since });
      await rig().perform({ do: "daemon.restart" });
      const again = await askedAgain;
      if (again.type !== "decision-opened") throw new Error("Expected the card asked again");
      // A card of its own for the same step: the first card itself was lost with the old daemon.
      expect(again.key).not.toBe(first.key);
      expect(again.title).toBe(first.title);
      rig().ledger.answer(again.key, false);
      await rig().ledger.waitFor(
        (e) =>
          e.type === "snapshot" &&
          e.snapshot.missions.some((m) => m.state === "blocked" && m.steps[0]?.state === "refused"),
        { since, poke: rig().snapshot },
      );
      await rig().settle();
      const oneStep: Script = {
        name: EVENING.name,
        steps: [
          {
            id: "known-gap",
            title: "An approval card open across a restart",
            actions: [],
            // Her "you said no" once the card asked again is answered, as in blocked retry.
            expect: { sayings: STEP_BLOCKED_RETRY.expect.sayings?.slice(1) ?? [] },
          },
        ],
        openAtEnd: [],
      };
      // Measured 0: mission cards are asked again once the board loads (MissionBoard.load), so
      // the spec's gap line holds for the brain's pending permissions only, which this slice
      // does not reach. A change in either moves this number on purpose.
      const score = scoreEvening(rig().ledger.events.slice(from), oneStep);
      expect(score.missedDecisions).toBe(0);
      expect(score.findings).toEqual([]);
    },
    // A daemon restart; several times slower on Windows.
    testLimit(60_000),
  );

  it.todo(
    "branch switch: nothing notices a branch change (gap, G31); skipped until that is a feature",
  );
});

describe("an evening with Astra, held across a restart (G44, CI)", () => {
  const rig = useRig();
  const away = said(/^While you were away/);

  it(
    "restart while away: what waited is told once, after he is back, and nothing before",
    async () => {
      await rig().runStep(STEP_WATCH);
      const from = rig().ledger.mark();
      const whileAway = STEP_DESK.actions.slice(0, -1);
      const deskReturn = STEP_DESK.actions.slice(-1);
      const step: Step = {
        ...STEP_DESK,
        id: "desk-restart",
        title: "Away behind the lock, a failure fixed, a restart, then back at the desk",
        actions: [...whileAway, { do: "daemon.restart" }, ...deskReturn],
      };
      await rig().runStep(step);
      const events = rig().ledger.events.slice(from);
      const oneStep: Script = { name: EVENING.name, steps: [step], openAtEnd: [] };
      expect(scoreEvening(events, oneStep).findings).toEqual([]);
      expect(events.filter(away)).toMatchObject([
        { channel: "digest", text: expect.stringMatching(/fixed by a later run/) },
      ]);
      const marker = indexOf(events, (e) => e.type === "restart");
      const unlocked = indexOf(events, (e) => e.type === "quiet" && e.state === "away" && !e.on);
      expect(marker).toBeGreaterThan(-1);
      expect(unlocked).toBeGreaterThan(marker);
      expect(events.slice(marker, unlocked).filter(away)).toEqual([]);
      expect(indexOf(events, away)).toBeGreaterThan(unlocked);
    },
    // A second daemon, two editor builds and the arbiter's 15 s return flush.
    testLimit(90_000),
  );

  it(
    "restart inside the 15 s window: told once, after the restart",
    async () => {
      // The watch the test above set up on this rig; made here when this test runs alone.
      if ((await rig().snapshot()).watches.length === 0) await rig().runStep(STEP_WATCH);
      const from = rig().ledger.mark();
      const step: Step = {
        ...STEP_DESK,
        id: "desk-restart-in-wait",
        title: "Back at the desk after a screen lock, then a restart inside the return wait",
        actions: [...STEP_DESK.actions, { do: "daemon.restart" }],
        // No wait between his return and the restart: the return flush is waited for after it.
        waits: [
          { after: "daemon.restart", said: /^While you were away/, poke: true, everyMs: 250 },
        ],
      };
      await rig().runStep(step);
      const events = rig().ledger.events.slice(from);
      const marker = indexOf(events, (e) => e.type === "restart");
      const unlocked = indexOf(events, (e) => e.type === "quiet" && e.state === "away" && !e.on);
      expect(unlocked).toBeGreaterThan(-1);
      expect(marker).toBeGreaterThan(unlocked);
      // The positive anchor: the old daemon stopped before its return wait was up.
      expect((events[marker]?.at ?? 0) - (events[unlocked]?.at ?? 0)).toBeLessThan(
        DEFAULT_FOCUS_FLUSH_DELAY_MS,
      );
      expect(events.slice(0, marker).filter(away)).toEqual([]);
      expect(events.slice(marker).filter(away)).toMatchObject([
        { channel: "digest", text: expect.stringMatching(/fixed by a later run/) },
      ]);
      const oneStep: Script = { name: EVENING.name, steps: [step], openAtEnd: [] };
      expect(scoreEvening(events, oneStep).findings).toEqual([]);
    },
    // A second daemon, two editor builds and the arbiter's 15 s return flush.
    testLimit(90_000),
  );
});

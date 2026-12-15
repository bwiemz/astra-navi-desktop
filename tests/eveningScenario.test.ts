/**
 * "An evening with Astra", the CI driver (phase 10 slice 1, G31): one scripted evening, and its
 * blocked-retry variant, played against a real in-process daemon and scored by the evening scorer.
 * One `it` per step, in order on one rig, so a stall names its step. Stand-ins replace only the
 * outside world; see tests/helpers/eveningDriver.ts.
 *
 * Design: docs/superpowers/specs/2026-12-15-evening-long-run-design.md
 * Plan: docs/superpowers/plans/2026-12-15-evening-slice-1.md
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { LedgerEvent } from "../evals/evening/ledger.ts";
import {
  EVENING,
  STEP_DESK,
  STEP_GAME,
  STEP_RED_THEN_GREEN,
  STEP_RESTART,
  STEP_TIMERS,
  STEP_WATCH,
  type Script,
  type Snapshot,
} from "../evals/evening/scenario.ts";
import { gate, scoreEvening, type Finding } from "../evals/evening/score.ts";
import { startEvening, type EveningRig } from "./helpers/eveningDriver.ts";
import { testLimit } from "./helpers/testLimit.ts";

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

describe("an evening with Astra (CI)", () => {
  let rig: EveningRig;

  // Starting a daemon is several times slower on Windows; a restart step starts a second one.
  beforeAll(async () => {
    rig = await startEvening();
  }, testLimit(60_000));
  afterAll(async () => {
    if (process.env["EVENING_DEBUG"]) {
      // EVENING_DEBUG=1: the ledger, one event a line (snapshots condensed), for reading a failed run.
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

  it(
    "timers: 'make that fifteen' changes the pasta timer, not the tea one",
    async () => {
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
      expect(findingsIn(rig, EVENING, "timers")).toEqual([]);
    },
    // Three fast commands through the daemon, each followed by a snapshot.
    testLimit(20_000),
  );

  it(
    "red then green: one failure told, then green again, and the card comes down",
    async () => {
      await rig.runStep(STEP_WATCH);
      const snapshot = await rig.runStep(STEP_RED_THEN_GREEN, async (action) => {
        if (action.do === "build.fail") {
          await rig.ledger.waitFor(said(/Foo\.cpp:12/), { poke: rig.tick });
        }
        if (action.do === "build.pass") {
          // Initiative keeps unprompted lines at least 20 s apart (MIN_GAP_MS in
          // src/core/initiative.ts), so "green again" is raised at once but told up to 20 s after
          // the failure line. That spacing is the product's, not a fault: the wait allows for it.
          await rig.ledger.waitFor(said(/green again/), { poke: rig.tick, everyMs: 250 });
        }
      });
      expect(snapshot.decisions.filter((key) => key.startsWith("inbox:watch:"))).toEqual([]);
      expect(snapshot.watches).toMatchObject([{ projectName: "Orbit", status: "watching" }]);
      expect(findingsIn(rig, EVENING, "watch")).toEqual([]);
      expect(findingsIn(rig, EVENING, "red-then-green")).toEqual([]);
    },
    // Two editor builds, each found by the watch's own check, and the 20 s gap between two lines.
    testLimit(45_000),
  );

  it(
    "game: a failure in the game is not told, and its fix leaves nothing stale",
    async () => {
      let afterFail: Snapshot | null = null;
      await rig.runStep(STEP_GAME, async (action) => {
        if (action.do === "build.fail") afterFail = await rig.snapshot();
        if (action.do === "game.leave") {
          // The arbiter tells what waited 15 s after the game ends (DEFAULT_FOCUS_FLUSH_DELAY_MS).
          // Waited for here, so the restart that follows does not take it (see the board's gap).
          await rig.ledger.waitFor(said(/^While you were playing/), {
            poke: rig.tick,
            everyMs: 250,
          });
        }
      });
      // The positive anchor: the failure was seen, so its silence below means something.
      expect((afterFail as Snapshot | null)?.watches[0]?.last?.errorFile).toBe("Hud.cpp");
      const { events } = rig.ledger;
      const on = indexOf(events, (e) => e.type === "quiet" && e.state === "game" && e.on);
      const off = indexOf(events, (e) => e.type === "quiet" && e.state === "game" && !e.on, on);
      expect(on).toBeGreaterThan(-1);
      expect(off).toBeGreaterThan(on);
      const inGame = events
        .slice(on, off)
        .filter((e) => e.type === "said" && (e.channel === "delivered" || e.channel === "notice"));
      expect(inGame).toEqual([]);
      expect(events.filter(said(/Hud\.cpp:30/))).toEqual([]);
      // Never told, so its fix is the quiet line, told once in the digest after the game.
      expect(
        events.filter((e) => e.type === "said" && /fixed by a later run/.test(e.text)),
      ).toMatchObject([{ channel: "digest" }]);
      expect(findingsIn(rig, EVENING, "game")).toEqual([]);
    },
    // Two editor builds, four looks and the arbiter's 15 s return flush.
    testLimit(45_000),
  );

  it(
    "restart: the timers and the watch survive with the same ids, and nothing is told again",
    async () => {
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
      expect(findingsIn(rig, EVENING, "restart")).toEqual([]);
    },
    // A second daemon is started; several times slower on Windows.
    testLimit(60_000),
  );

  it(
    "desk: nothing is said while locked, and one digest on return carries the fix, never Ship.cpp",
    async () => {
      let afterFail: Snapshot | null = null;
      const snapshot = await rig.runStep(STEP_DESK, async (action) => {
        if (action.do === "build.fail") afterFail = await rig.snapshot();
        if (action.do === "desk.return") {
          // The arbiter's own return flush, 15 s after he is back.
          await rig.ledger.waitFor(said(/^While you were away/), { poke: rig.tick, everyMs: 250 });
        }
      });
      expect((afterFail as Snapshot | null)?.watches[0]?.last?.errorFile).toBe("Ship.cpp");
      const { events } = rig.ledger;
      const on = indexOf(events, (e) => e.type === "quiet" && e.state === "away" && e.on);
      const off = indexOf(events, (e) => e.type === "quiet" && e.state === "away" && !e.on, on);
      expect(on).toBeGreaterThan(-1);
      expect(off).toBeGreaterThan(on);
      const whileAway = events
        .slice(on, off)
        .filter((e) => e.type === "said" && (e.channel === "delivered" || e.channel === "notice"));
      expect(whileAway).toEqual([]);
      const away = events.filter(said(/^While you were away/));
      expect(away).toMatchObject([
        { channel: "digest", text: expect.stringMatching(/fixed by a later run/) },
      ]);
      expect(away[0]).not.toMatchObject({ text: expect.stringMatching(/Foo\.cpp:12|Hud\.cpp:30/) });
      expect(events.filter(said(/Ship\.cpp:7/))).toEqual([]);
      expect(snapshot.watches).toMatchObject([{ status: "watching", last: { outcome: "passed" } }]);
      expect(findingsIn(rig, EVENING, "desk")).toEqual([]);
    },
    // Two editor builds and the arbiter's 15 s return flush.
    testLimit(45_000),
  );

  it(
    "score: every count is zero and the gate passes",
    async () => {
      await rig.settle();
      const score = scoreEvening(rig.ledger.events, EVENING);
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

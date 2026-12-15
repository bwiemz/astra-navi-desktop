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
  STEP_RED_THEN_GREEN,
  STEP_TIMERS,
  type Script,
} from "../evals/evening/scenario.ts";
import { scoreEvening, type Finding } from "../evals/evening/score.ts";
import { startEvening, type EveningRig } from "./helpers/eveningDriver.ts";
import { testLimit } from "./helpers/testLimit.ts";

const MINUTE = 60_000;

const said =
  (pattern: RegExp) =>
  (event: LedgerEvent): boolean =>
    event.type === "said" && pattern.test(event.text);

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
      expect(findingsIn(rig, EVENING, "red-then-green")).toEqual([]);
    },
    // Two editor builds, each found by the watch's own check, and the 20 s gap between two lines.
    testLimit(45_000),
  );
});

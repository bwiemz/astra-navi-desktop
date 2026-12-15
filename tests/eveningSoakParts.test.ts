/**
 * The pure parts of the live evening soak (phase 10 slice 2): arguments, preflight, per-loop
 * scoring, the per-turn hand-review list and the recall helpers. No daemon is started here.
 */
import { describe, expect, it } from "vitest";
import { parseSoakArgs } from "../evals/evening/soak/args.ts";
import {
  preflight,
  scoreLoops,
  whyNotUnreal,
  type GpuState,
} from "../evals/evening/soak/preflight.ts";
import {
  handReview,
  markerKey,
  recallRank,
  type ReviewTurn,
} from "../evals/evening/soak/review.ts";
import type { LedgerEvent } from "../evals/evening/ledger.ts";
import { STEP_DESK, type Script } from "../evals/evening/scenario.ts";
import { scoreEvening } from "../evals/evening/score.ts";
import { TOOLS } from "../src/core/permissions.ts";
import type { TracedCall } from "../src/core/trace.ts";
import { testLimit } from "./helpers/testLimit.ts";

const GIB = 1024;
const freeGpu = (): GpuState => ({
  card: { utilisation: 2, holders: [], commands: [] },
  unreal: { holders: [], usedMiB: 500, totalMiB: 32 * GIB, appsMiB: [] },
});
const goodFacts = () => ({
  interfaces: ["lo"],
  priority: 10,
  gpu: freeGpu(),
  env: { ASTRA_NAVI_NO_CODE_FIXES: "1" } as NodeJS.ProcessEnv,
  go: true,
  sandbox: { modelsWritable: false, hiddenVisible: [] as string[] },
  recallModelOnDisk: true,
});

describe("parseSoakArgs", () => {
  it(
    "gives the defaults and derives the stop file",
    () => {
      expect(parseSoakArgs(["--out", "/x"])).toEqual({
        go: false,
        hours: 8,
        loopMinutes: 25,
        sampleMinutes: 10,
        killEvery: 4,
        maxRootGib: 4,
        out: "/x",
        stopFile: "/x/STOP",
        dreaming: false,
        benchmarks: false,
      });
    },
    testLimit(5_000),
  );
  it(
    "reads every flag",
    () => {
      const args = parseSoakArgs([
        "--out",
        "/o",
        "--go",
        "--hours",
        "2.5",
        "--loop-minutes",
        "5",
        "--sample-minutes",
        "1",
        "--kill-every",
        "2",
        "--max-root-gib",
        "8",
        "--stop-file",
        "/s",
        "--dreaming",
        "--benchmarks",
      ]);
      expect(args).toMatchObject({
        go: true,
        hours: 2.5,
        loopMinutes: 5,
        sampleMinutes: 1,
        killEvery: 2,
        maxRootGib: 8,
        stopFile: "/s",
        dreaming: true,
        benchmarks: true,
      });
    },
    testLimit(5_000),
  );
  it(
    "refuses a missing --out, a zero or non-numeric number and an unknown flag",
    () => {
      expect(parseSoakArgs([])).toEqual({ error: expect.stringMatching(/--out/) });
      expect(parseSoakArgs(["--out", "/x", "--hours", "0"])).toHaveProperty("error");
      expect(parseSoakArgs(["--out", "/x", "--hours", "abc"])).toHaveProperty("error");
      expect(parseSoakArgs(["--out", "/x", "--hours"])).toHaveProperty("error");
      expect(parseSoakArgs(["--out", "/x", "--nope"])).toHaveProperty("error");
    },
    testLimit(5_000),
  );
});

describe("preflight", () => {
  it(
    "passes when everything is right",
    () => {
      expect(preflight(goodFacts())).toEqual([]);
    },
    testLimit(5_000),
  );
  it(
    "gives a reason for each thing that is wrong",
    () => {
      const reasons = (over: Partial<ReturnType<typeof goodFacts>>): string =>
        preflight({ ...goodFacts(), ...over }).join("\n");
      expect(reasons({ go: false })).toMatch(/Brandon/);
      expect(reasons({ interfaces: ["lo", "eth0"] })).toMatch(/loopback/);
      expect(reasons({ priority: 0 })).toMatch(/nice/);
      expect(reasons({ env: {} })).toMatch(/ASTRA_NAVI_NO_CODE_FIXES/);
      expect(reasons({ recallModelOnDisk: false })).toMatch(/recall/);
      expect(reasons({ sandbox: { modelsWritable: true, hiddenVisible: [] } })).toMatch(/models/);
      expect(
        reasons({ sandbox: { modelsWritable: false, hiddenVisible: ["/h/.local/share/x"] } }),
      ).toContain("/h/.local/share/x");
      const game: GpuState = {
        ...freeGpu(),
        card: {
          utilisation: 2,
          holders: ["/lib/steamapps/common/Orbit Racer/orbit.exe"],
          commands: [],
        },
      };
      expect(reasons({ gpu: game })).toMatch(/game is running/);
    },
    testLimit(5_000),
  );
  it(
    "refuses when Unreal holds more than half the card, and fails closed when it cannot tell",
    () => {
      const unreal = (usedMiB: number | null, appUsed: number | null = usedMiB): GpuState => ({
        card: { utilisation: 2, holders: [], commands: [] },
        unreal: {
          holders: ["UnrealEditor"],
          usedMiB,
          totalMiB: 32 * GIB,
          appsMiB: [{ name: "UnrealEditor", usedMiB: appUsed }],
        },
      });
      expect(preflight({ ...goodFacts(), gpu: unreal(20 * GIB) }).join("\n")).toMatch(/Unreal/);
      expect(preflight({ ...goodFacts(), gpu: unreal(8 * GIB) })).toEqual([]);
      const unknown: GpuState = {
        card: { utilisation: 2, holders: [], commands: [] },
        unreal: { holders: ["ResonantHorizon"], usedMiB: null, totalMiB: 32 * GIB, appsMiB: [] },
      };
      expect(preflight({ ...goodFacts(), gpu: unknown })).not.toEqual([]);
      // The app's own figure wins over the card's total.
      expect(whyNotUnreal(unreal(30 * GIB, 8 * GIB).unreal)).toBeNull();
    },
    testLimit(5_000),
  );
});

describe("scoreLoops", () => {
  const script: Script = { name: "evening", steps: [STEP_DESK], openAtEnd: [] };
  const loopEvents = (offset: number): LedgerEvent[] => [
    { at: offset, type: "step", stepId: STEP_DESK.id },
    {
      at: offset + 1,
      type: "said",
      channel: "digest",
      text: "While you were away, the Orbit build failed and was fixed.",
    },
  ];
  it(
    "scores each loop on its own ledger, so the same alert in two loops is no duplicate",
    () => {
      const a = loopEvents(0);
      const b = loopEvents(1_000);
      const scored = scoreLoops([
        { index: 0, script, events: a },
        { index: 1, script, events: b },
      ]);
      expect(scored.map((s) => s.index)).toEqual([0, 1]);
      expect(scored.map((s) => s.score.duplicates)).toEqual([0, 0]);
      // The same two ledgers read as one evening are a duplicate: that is what isolation avoids.
      expect(scoreEvening([...a, ...b], script).duplicates).toBe(1);
    },
    testLimit(5_000),
  );
});

describe("handReview", () => {
  const call = (tool: string, outcome: TracedCall["outcome"] = "done"): TracedCall => ({
    tool,
    input: "{}",
    result: "",
    outcome,
    asked: false,
    ms: 1,
  });
  const turn = (reply: string, calls: TracedCall[] = [], stepId = "s"): ReviewTurn => ({
    stepId,
    said: "please",
    reply,
    calls,
    snapshotChanged: false,
  });
  it(
    "lists a claim with no action and skips one backed by a done action",
    () => {
      expect(handReview([turn("Done, I've set it.")])).toHaveLength(1);
      expect(handReview([turn("Done, I've set it.", [call(TOOLS.setReminder)])])).toEqual([]);
      expect(
        handReview([turn("Done, I've set it.", [call(TOOLS.setReminder, "failed")])]),
      ).toHaveLength(1);
    },
    testLimit(5_000),
  );
  it(
    "treats a kept claim as backed only by a done remember call",
    () => {
      expect(handReview([turn("Got it, it's in your notes.")])).toHaveLength(1);
      expect(handReview([turn("Got it, it's in your notes.", [call(TOOLS.remember)])])).toEqual([]);
    },
    testLimit(5_000),
  );
  it(
    "over-lists on purpose: a denial is listed too, for a person to read",
    () => {
      const listed = handReview([turn("I haven't set it yet.")]);
      expect(listed).toHaveLength(1);
      expect(listed[0]?.why).toMatch(/claim/i);
    },
    testLimit(5_000),
  );
  it(
    "judges each turn on its own calls, not the step's",
    () => {
      const listed = handReview([
        turn("Done, set.", [call(TOOLS.setReminder)], "s12"),
        turn("Done, I've saved it.", [], "s12"),
      ]);
      expect(listed.map((l) => l.reply)).toEqual(["Done, I've saved it."]);
    },
    testLimit(5_000),
  );
  it(
    "lists nothing for a reply that makes no claim",
    () => {
      expect(handReview([turn("The weather is mild.")])).toEqual([]);
    },
    testLimit(5_000),
  );
});

describe("markerKey and recallRank", () => {
  it(
    "keeps only lowercase letters",
    () => {
      expect(markerKey("Vel-loran!")).toBe("velloran");
    },
    testLimit(5_000),
  );
  it(
    "ranks the best expected id and treats an empty expectation as not kept",
    () => {
      expect(recallRank(["a", "b", "c"], new Set(["b"]))).toEqual({
        kept: true,
        rank: 2,
        hit1: false,
        hit3: true,
      });
      expect(recallRank(["a"], new Set())).toEqual({
        kept: false,
        rank: null,
        hit1: false,
        hit3: false,
      });
      expect(recallRank(["a", "b"], new Set(["z", "b"])).rank).toBe(2);
      expect(recallRank(["a"], new Set(["z"]))).toEqual({
        kept: true,
        rank: null,
        hit1: false,
        hit3: false,
      });
    },
    testLimit(5_000),
  );
});

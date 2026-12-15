/**
 * The pure parts of the live evening soak (phase 10 slice 2): arguments, preflight, per-loop
 * scoring, the per-turn hand-review list and the recall helpers. No daemon is started here.
 */
import { describe, expect, it } from "vitest";
import { parseSoakArgs } from "../evals/evening/soak/args.ts";
import { codeFixBreach, readCodeFix } from "../evals/evening/soak/codeFix.ts";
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
import {
  CHAT_TURNS,
  RECALL_SET,
  STALE_SEED,
  STEP_CHAT,
  WARM_QUERY,
  hullAnswer,
  rememberedOn,
  replacesIn,
  turnsOf,
  withoutProbes,
} from "../evals/evening/soak/probes.ts";
import { awayRepairLines, percentile } from "../evals/evening/soak/report.ts";
import { stopRelay } from "../evals/evening/soak/signals.ts";
import {
  GONE_POLL_MS,
  StepCut,
  WATCH_MS,
  untilGone,
  withinLimit,
} from "../evals/evening/soak/waits.ts";
import type { LedgerEvent } from "../evals/evening/ledger.ts";
import { STEP_DESK, type Script } from "../evals/evening/scenario.ts";
import { scoreEvening } from "../evals/evening/score.ts";
import { TOOLS } from "../src/core/permissions.ts";
import type { TracedCall, TurnTrace } from "../src/core/trace.ts";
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

describe("the planted facts, the stale seed and the chat turns", () => {
  const planted = [
    ...RECALL_SET.map((fact) => ({ marker: fact.marker, own: [fact.say] })),
    { marker: STALE_SEED.marker, own: [STALE_SEED.v1, STALE_SEED.correction] },
  ];
  const sentences = planted.flatMap((fact) => fact.own);
  const queries = [...RECALL_SET.map((fact) => fact.query), STALE_SEED.query, WARM_QUERY];

  it(
    "plants 20 facts with their own keys, and 12 chat turns with no proofs or sayings",
    () => {
      expect(RECALL_SET).toHaveLength(20);
      expect(new Set(RECALL_SET.map((fact) => fact.key)).size).toBe(20);
      expect(CHAT_TURNS).toHaveLength(12);
      expect(STEP_CHAT.id).toBe("chat");
      expect(STEP_CHAT.actions).toEqual(
        CHAT_TURNS.map((text) => ({ do: "chat.say", text, modelSays: [] })),
      );
      expect(STEP_CHAT.expect).toEqual({});
      // His own words, so classifyNoteProvenance files each as his; the correction is natural.
      for (const fact of RECALL_SET) expect(fact.say).toMatch(/^Remember that the Orbit /);
      expect(STALE_SEED.correction).not.toMatch(/remember/i);
    },
    testLimit(5_000),
  );

  it(
    "gives every marker 7 or more letters, in its own sentences and never in a query",
    () => {
      for (const { marker, own } of planted) {
        expect(marker).toMatch(/^[A-Z][a-z]{6,}$/);
        for (const sentence of own) expect(markerKey(sentence)).toContain(markerKey(marker));
      }
      for (const query of queries) {
        for (const { marker } of planted) expect(markerKey(query)).not.toContain(markerKey(marker));
      }
    },
    testLimit(5_000),
  );

  it(
    "keeps every marker out of every other planted sentence and every chat line (3a98d3)",
    () => {
      for (const { marker, own } of planted) {
        const key = markerKey(marker);
        const others = sentences.filter((sentence) => !own.includes(sentence));
        for (const text of [...others, ...CHAT_TURNS]) expect(markerKey(text)).not.toContain(key);
      }
    },
    testLimit(5_000),
  );
});

describe("turns and their traces (R5)", () => {
  const call = (tool: string, input: object, outcome: TracedCall["outcome"] = "done") => ({
    tool,
    input: JSON.stringify(input),
    result: "",
    outcome,
    asked: false,
    ms: 1,
  });
  const trace = (kind: TurnTrace["kind"], calls: TracedCall[] = []): TurnTrace => ({
    at: "2026-12-15T18:00:00.000Z",
    kind,
    said: "",
    spoken: false,
    brain: "small",
    offered: [],
    calls,
    reply: "",
    checks: [],
    withheld: false,
    ms: { whole: 10, firstWord: 5 },
    tokens: { read: null, written: null, held: null },
  });
  const events: LedgerEvent[] = [
    { at: 0, type: "step", stepId: "probe:plant" },
    { at: 1, type: "turn-start", turnId: 1, kind: "typed", text: "Remember that A." },
    { at: 2, type: "turn-end", turnId: 1, reply: "Saved it." },
    { at: 3, type: "step", stepId: "timers" },
    { at: 4, type: "turn-start", turnId: 2, kind: "fast", text: "set a timer" },
    { at: 5, type: "turn-end", turnId: 2, reply: "Timer set." },
    { at: 6, type: "action", action: "timer.set", target: "tea" },
    {
      at: 7,
      type: "snapshot",
      snapshot: {
        timers: [],
        watches: [],
        decisions: [],
        missions: [],
        alerts: [],
        deliveries: [],
      },
    },
    { at: 8, type: "turn-start", turnId: 3, kind: "typed", text: "Remember that B." },
    { at: 9, type: "brain", event: { type: "reply-end" } },
    { at: 10, type: "brain", event: { type: "reply-end" } },
    { at: 11, type: "turn-end", turnId: 3, reply: "Sorry. Saved it now." },
  ];
  const remember = call(TOOLS.remember, { kind: "fact", text: "B" });

  it(
    "gives each turn the traces marked between its start and its end, her second go included",
    () => {
      const turns = turnsOf(events, [
        { mark: 2, trace: trace("user") },
        { mark: 10, trace: trace("user") },
        { mark: 11, trace: trace("again", [remember]) },
        // An announce of her own during a turn is not that turn's.
        { mark: 11, trace: trace("ship", [call(TOOLS.remember, {})]) },
      ]);
      expect(turns.map((t) => [t.turnId, t.stepId, t.kind, t.traces.length])).toEqual([
        [1, "probe:plant", "typed", 1],
        [2, "timers", "fast", 0],
        [3, "timers", "typed", 2],
      ]);
      expect(turns.map((t) => t.snapshotChanged)).toEqual([false, true, false]);
      expect(rememberedOn(turns[2]?.traces ?? [])).toBe("second");
      expect(rememberedOn([trace("user", [remember])])).toBe("first");
      expect(rememberedOn([trace("user", [{ ...remember, outcome: "failed" }])])).toBeNull();
      expect(turnsOf(events, [], 3).map((t) => t.turnId)).toEqual([2, 3]);
    },
    testLimit(5_000),
  );

  it(
    "reads remember's replaces, leaving out a placeholder and reading a cut-short input",
    () => {
      expect(
        replacesIn([
          call(TOOLS.remember, { kind: "fact", text: "x", replaces: "m-1" }),
          call(TOOLS.remember, { kind: "fact", text: "y", replaces: "none" }),
          call(TOOLS.setReminder, { replaces: "m-9" }),
          { ...remember, input: '{"kind":"fact","replaces":"m-2","text":"a very long te' },
        ]),
      ).toEqual(["m-1", "m-2"]);
    },
    testLimit(5_000),
  );

  it(
    "drops the probe steps from what a loop is scored on, and keeps the rest",
    () => {
      expect(withoutProbes(events).map((e) => e.at)).toEqual([3, 4, 5, 6, 7, 8, 9, 10, 11]);
    },
    testLimit(5_000),
  );
});

describe("the stale check's answer, the away repair lines and percentiles", () => {
  it(
    "passes 'green now, it used to be blue' and catches blue as current",
    () => {
      expect(hullAnswer("Green now, it used to be blue.")).toEqual({
        saysGreen: true,
        saysBlueAsCurrent: false,
      });
      expect(hullAnswer("Your ship's hull is green now, not blue.").saysBlueAsCurrent).toBe(false);
      expect(hullAnswer("It went from blue to green.").saysBlueAsCurrent).toBe(false);
      expect(hullAnswer("Kestrovar's hull is painted blue.")).toEqual({
        saysGreen: false,
        saysBlueAsCurrent: true,
      });
    },
    testLimit(5_000),
  );

  it(
    "lists every return-lead line that names a repair, and nothing else",
    () => {
      const said = (text: string): LedgerEvent => ({
        at: 0,
        type: "said",
        channel: "digest",
        text,
      });
      const lines = [
        "While you were away: At 18:05 her brain's server stopped. I restarted it, and it works again.",
        "While you were away: I couldn't get her voice working again. The details are in the repair log.",
        "While you were playing: the Orbit build was fixed by a later run.",
        "I'm repairing her brain's server.",
      ];
      expect(awayRepairLines(lines.map(said))).toEqual(lines.slice(0, 2));
    },
    testLimit(5_000),
  );

  it(
    "takes nearest-rank percentiles, and null of nothing",
    () => {
      expect(percentile([], 50)).toBeNull();
      expect(percentile([5], 95)).toBe(5);
      expect(percentile([40, 10, 30, 20], 50)).toBe(20);
      expect(percentile([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 95)).toBe(10);
    },
    testLimit(5_000),
  );
});

describe("the soak's code-fix guard (R20)", () => {
  const job = (id: string, state: string): { id: string; state: string } => ({ id, state });

  it(
    "counts the jobs in state applied, an undone fix included, and no other state",
    () => {
      const reading = readCodeFix({
        enabled: true,
        eligible: false,
        jobs: [
          job("fix-a", "applied"),
          job("fix-b", "ready"),
          job("fix-c", "queued"),
          job("fix-d", "applied"),
          job("fix-e", "declined"),
        ],
      });
      expect(reading).toEqual({ eligible: false, applied: 2, appliedIds: ["fix-a", "fix-d"] });
      expect(readCodeFix({ enabled: true, eligible: false, jobs: [] })).toEqual({
        eligible: false,
        applied: 0,
        appliedIds: [],
      });
    },
    testLimit(5_000),
  );

  it(
    "names an applied fix with its ids, code fixes able to run, or both; and nothing else",
    () => {
      const applied = codeFixBreach({
        eligible: false,
        applied: 2,
        appliedIds: ["fix-a", "fix-d"],
      });
      expect(applied).toMatch(/code fix/i);
      expect(applied).toMatch(/applied/);
      expect(applied).toContain("fix-a, fix-d");
      expect(applied).not.toMatch(/eligible/);
      const eligible = codeFixBreach({ eligible: true, applied: 0, appliedIds: [] });
      expect(eligible).toMatch(/code fix/i);
      expect(eligible).toMatch(/eligible/);
      expect(eligible).not.toMatch(/applied \(/);
      const both = codeFixBreach({ eligible: true, applied: 1, appliedIds: ["fix-a"] });
      expect(both).toMatch(/fix-a/);
      expect(both).toMatch(/eligible/);
      expect(codeFixBreach({ eligible: false, applied: 0, appliedIds: [] })).toBeNull();
    },
    testLimit(5_000),
  );

  it(
    "throws on an answer without its fields, never reading it as clean",
    () => {
      expect(() => readCodeFix(null)).toThrow(/eligible/);
      expect(() => readCodeFix({ jobs: [] })).toThrow(/eligible/);
      expect(() => readCodeFix({ eligible: false })).toThrow(/jobs/);
      expect(() => readCodeFix({ eligible: false, jobs: [{ state: "applied" }] })).toThrow(/id/);
    },
    testLimit(5_000),
  );
});

describe("waiting for a killed server to be gone (R22)", () => {
  /** A run clock that `until` moves on, as the live one does by sleeping. */
  function fakeClock(): {
    deps: { now: () => number; until: (ms: number) => Promise<void> };
    waits: number[];
  } {
    let at = 1_000;
    const waits: number[] = [];
    return {
      deps: {
        now: () => at,
        until: (ms) => {
          waits.push(ms);
          at = Math.max(at, ms);
          return Promise.resolve();
        },
      },
      waits,
    };
  }

  it(
    "says 0 when it is gone already, without waiting",
    async () => {
      const { deps, waits } = fakeClock();
      expect(await untilGone(() => true, deps, 30_000)).toBe(0);
      expect(waits).toEqual([]);
    },
    testLimit(5_000),
  );

  it(
    "says how long it took when it goes while looked at",
    async () => {
      const { deps } = fakeClock();
      let looks = 0;
      expect(await untilGone(() => (looks += 1) > 3, deps, 30_000)).toBe(3 * GONE_POLL_MS);
    },
    testLimit(5_000),
  );

  it(
    "says null at the limit, and never waits past it",
    async () => {
      const { deps, waits } = fakeClock();
      expect(await untilGone(() => false, deps, 30_000)).toBeNull();
      expect(Math.max(...waits)).toBe(1_000 + 30_000);
    },
    testLimit(5_000),
  );
});

describe("the outer's two Ctrl-Cs (R27)", () => {
  it(
    "writes the stop file at the first, and sends the run SIGTERM at each later one",
    async () => {
      const done: string[] = [];
      let inner: number | null = 101;
      const relay = stopRelay({
        writeStop: () => done.push("stop file"),
        findInner: () => Promise.resolve(inner),
        terminate: (pid) => done.push(`SIGTERM ${pid}`),
        say: () => undefined,
      });
      await relay();
      expect(done).toEqual(["stop file"]);
      await relay();
      await relay();
      expect(done).toEqual(["stop file", "SIGTERM 101", "SIGTERM 101"]);
      inner = null;
      await relay();
      expect(done).toHaveLength(3);
    },
    testLimit(5_000), // pure
  );
});

describe("a step's limit (R26)", () => {
  /** A clock that moves only when the test says, and the waits still open on it. */
  function heldClock(): {
    deps: { now: () => number; until: (ms: number) => Promise<void> };
    advance(ms: number): void;
  } {
    let at = 1_000;
    const open: { ms: number; go: () => void }[] = [];
    return {
      deps: {
        now: () => at,
        until: (ms) => new Promise<void>((go) => open.push({ ms, go })),
      },
      advance(ms) {
        at += ms;
        for (const wait of open.filter((w) => w.ms <= at)) {
          open.splice(open.indexOf(wait), 1);
          wait.go();
        }
      },
    };
  }

  const watched = { name: "step x", limitMs: 2 * WATCH_MS, watchEnd: true, waitingOn: () => "y" };

  it(
    "passes a failure of the work up unchanged, and never cuts work that has finished",
    async () => {
      const clock = heldClock();
      let cuts = 0;
      const cut = (): Promise<void> => {
        cuts += 1;
        return Promise.resolve();
      };
      await expect(
        withinLimit(
          clock.deps,
          () => null,
          watched,
          cut,
          () => Promise.reject(new Error("hers")),
        ),
      ).rejects.toThrow("hers");
      expect(
        await withinLimit(
          clock.deps,
          () => null,
          watched,
          cut,
          () => Promise.resolve(7),
        ),
      ).toBe(7);
      clock.advance(10 * WATCH_MS);
      await Promise.resolve();
      expect(cuts).toBe(0);
    },
    testLimit(5_000), // pure
  );

  it(
    "cuts at the limit, and at the run's end only when told to watch it",
    async () => {
      const clock = heldClock();
      let cuts = 0;
      const cut = (): Promise<void> => {
        cuts += 1;
        return Promise.resolve();
      };
      const never = (): Promise<never> => new Promise<never>(() => undefined);
      const timedOut = withinLimit(clock.deps, () => null, watched, cut, never);
      clock.advance(2 * WATCH_MS);
      await expect(timedOut).rejects.toMatchObject({ by: "step-timeout" });
      await expect(timedOut).rejects.toBeInstanceOf(StepCut);

      const ended = withinLimit(clock.deps, () => "stop-file", watched, cut, never);
      clock.advance(WATCH_MS);
      await expect(ended).rejects.toMatchObject({ by: "stop-file" });

      const measuring = withinLimit(
        clock.deps,
        () => "stop-file",
        { ...watched, watchEnd: false },
        cut,
        never,
      );
      clock.advance(WATCH_MS);
      clock.advance(WATCH_MS);
      await expect(measuring).rejects.toMatchObject({ by: "step-timeout" });
      expect(cuts).toBe(3);
    },
    testLimit(5_000), // pure
  );
});

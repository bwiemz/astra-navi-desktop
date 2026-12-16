/**
 * The pure parts of the live evening soak (phase 10 slice 2): arguments, preflight, per-loop
 * scoring, the per-turn hand-review list and the recall helpers. No daemon is started here.
 */
import type { ChatHistoryItem, ChatModelResponse } from "node-llama-cpp";
import { describe, expect, it } from "vitest";
import { parseSoakArgs } from "../evals/evening/soak/args.ts";
import { codeFixBreach, readCodeFix } from "../evals/evening/soak/codeFix.ts";
import {
  idleScheduledIn,
  preflight,
  scoreLoops,
  whyNotUnreal,
  type GpuState,
} from "../evals/evening/soak/preflight.ts";
import {
  handReview,
  markerKey,
  recallRank,
  type RecallProbeResult,
  type ReviewTurn,
} from "../evals/evening/soak/review.ts";
import {
  CHAT_TURNS,
  RECALL_SET,
  STALE_SEED,
  STEP_CHAT,
  WARM_QUERY,
  colourAnswer,
  plantFact,
  recallCaseOf,
  rememberedOn,
  replacesIn,
  runRecallProbes,
  staleFactInContext,
  turnsOf,
  withoutProbes,
  type MarkedTrace,
} from "../evals/evening/soak/probes.ts";
import { faultHandlers, readOnlyPath, type OutsideFault } from "../evals/evening/soak/faults.ts";
import {
  awayRepairLines,
  exitCodeOf,
  notPassed,
  percentile,
  recallLine,
} from "../evals/evening/soak/report.ts";
import { chatAfterKill } from "../evals/evening/soak/kill.ts";
import {
  installStopRelay,
  quietOnDeadTerminal,
  RELAYED_SIGNALS,
  stopRelay,
  type RelayedSignal,
} from "../evals/evening/soak/signals.ts";
import {
  GONE_POLL_MS,
  POLL_MS,
  RunStop,
  StepCut,
  WATCH_MS,
  untilCardIsFree,
  untilGone,
  withinLimit,
  type WaitDeps,
} from "../evals/evening/soak/waits.ts";
import { EventEmitter } from "node:events";
import { join } from "node:path";
import { EveningLedger, type LedgerEvent } from "../evals/evening/ledger.ts";
import { STEP_DESK, type Script, type Snapshot } from "../evals/evening/scenario.ts";
import { scoreEvening } from "../evals/evening/score.ts";
import type { EveningRig } from "../evals/evening/rig.ts";
import type { Memory } from "../src/core/memory.ts";
import {
  contentWords,
  RELATED_SHARE,
  sharedWordShare,
  SIMILAR_SHARE,
} from "../src/core/memoryProvenance.ts";
import { TOOLS } from "../src/core/permissions.ts";
import type { HybridRecallResult, RelevantOptions } from "../src/core/recall.ts";
import type { TracedCall, TurnTrace } from "../src/core/trace.ts";
import type { AstraDaemon } from "../src/daemon/runtime.ts";
import { testLimit } from "./helpers/testLimit.ts";

const GIB = 1024;
const freeGpu = (): GpuState => ({
  card: { utilisation: 2, holders: [], commands: [] },
  unreal: { holders: [], usedMiB: 500, totalMiB: 32 * GIB, appsMiB: [] },
});
const goodFacts = () => ({
  interfaces: ["lo"],
  priority: 19,
  idleScheduled: false,
  gpu: freeGpu(),
  env: { ASTRA_NAVI_NO_CODE_FIXES: "1" } as NodeJS.ProcessEnv,
  go: true,
  sandbox: {
    modelsWritable: false,
    hiddenVisible: [] as string[],
    outsideWritable: [] as string[],
  },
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
        // Joined with the platform's separator, as args.ts does (\x\STOP on Windows).
        stopFile: join("/x", "STOP"),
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
  it(
    "refuses a flag taken as a value, and a --kill-every that is no whole number (T2)",
    () => {
      expect(parseSoakArgs(["--out", "--go"])).toEqual({
        error: '--out needs a value, not "--go".',
      });
      expect(parseSoakArgs(["--out", "/x", "--stop-file", "--dreaming"])).toHaveProperty("error");
      expect(parseSoakArgs(["--out", "/x", "--hours", "--go"])).toHaveProperty("error");
      expect(parseSoakArgs(["--out", "/x", "--kill-every", "2.5"])).toEqual({
        error: '--kill-every must be a whole number of loops, not "2.5".',
      });
      // Other numbers may still be fractions.
      expect(parseSoakArgs(["--out", "/x", "--hours", "0.5"])).toMatchObject({ hours: 0.5 });
    },
    testLimit(5_000), // pure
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
      expect(reasons({ go: false })).toMatch(/owner's go-ahead/);
      expect(reasons({ interfaces: ["lo", "eth0"] })).toMatch(/loopback/);
      expect(reasons({ priority: 0 })).toMatch(/nice/);
      // M3: anything above the lowest priority is refused, not only nice 0.
      expect(reasons({ priority: 18 })).toMatch(/nice 18, needs 19/);
      // The idle scheduler is lower still: ananicy-cpp puts node at nice 16 on it.
      expect(preflight({ ...goodFacts(), priority: 16, idleScheduled: true })).toEqual([]);
      // T2: an empty list is no proof of loopback only.
      expect(reasons({ interfaces: [] })).toMatch(/not even loopback/);
      expect(
        reasons({
          sandbox: { modelsWritable: false, hiddenVisible: [], outsideWritable: ["/home/h"] },
        }),
      ).toMatch(/write outside its root and --out: \/home\/h/);
      expect(reasons({ env: {} })).toMatch(/ASTRA_NAVI_NO_CODE_FIXES/);
      expect(reasons({ recallModelOnDisk: false })).toMatch(/recall/);
      expect(
        reasons({ sandbox: { modelsWritable: true, hiddenVisible: [], outsideWritable: [] } }),
      ).toMatch(/models/);
      expect(
        reasons({
          sandbox: {
            modelsWritable: false,
            hiddenVisible: ["/h/.local/share/x"],
            outsideWritable: [],
          },
        }),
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
  it(
    "never counts her own llama-server as Unreal's when Unreal is found only by its command line (I3, R28)",
    () => {
      // The live state: her brain holds 9 GiB, Unreal draws 4 GiB of graphics and is no compute app.
      const byCommandLine: GpuState["unreal"] = {
        holders: ["UnrealEditor"],
        usedMiB: 13 * GIB,
        totalMiB: 24 * GIB,
        appsMiB: [{ name: "/opt/llama/llama-server", usedMiB: 9 * GIB }],
      };
      expect(whyNotUnreal(byCommandLine)).toBeNull();
      // The graphics-only rest still counts: Unreal at 14 GiB of graphics is over half.
      expect(whyNotUnreal({ ...byCommandLine, usedMiB: 23 * GIB })).toMatch(/holds 14\.0 of 24\.0/);
      // A compute app whose memory is unknown cannot be taken off: it stays on Unreal's side.
      expect(
        whyNotUnreal({
          ...byCommandLine,
          appsMiB: [{ name: "/opt/llama/llama-server", usedMiB: null }],
        }),
      ).toMatch(/holds 13\.0 of 24\.0/);
    },
    testLimit(5_000),
  );
  it(
    "takes the same rest when an Unreal compute app's memory is unknown (M2, R28)",
    () => {
      const state: GpuState["unreal"] = {
        holders: ["UnrealEditor"],
        usedMiB: 22 * GIB,
        totalMiB: 24 * GIB,
        appsMiB: [
          { name: "/opt/llama/llama-server", usedMiB: 9 * GIB },
          { name: "UnrealEditor", usedMiB: null },
          { name: "UnrealEditor-Cmd", usedMiB: 1 * GIB },
        ],
      };
      // 22 used less her 9: Unreal's known 1 GiB is not taken off, so 13 GiB counts, over half.
      expect(whyNotUnreal(state)).toMatch(/holds 13\.0 of 24\.0/);
      // With every Unreal figure known, only those figures count.
      expect(
        whyNotUnreal({
          ...state,
          appsMiB: [
            { name: "/opt/llama/llama-server", usedMiB: 9 * GIB },
            { name: "UnrealEditor", usedMiB: 3 * GIB },
          ],
        }),
      ).toBeNull();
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
  it(
    "backs each claim only with a call of its own kind: a keep with remember, a saved task with save_task (3a98d3)",
    () => {
      const listed = (reply: string, tool: string): number =>
        handReview([turn(reply, [call(tool)])]).length;
      // "Saved to memory" after another action is listed: only remember makes it true.
      for (const other of [TOOLS.deckLog, TOOLS.setReminder]) {
        expect(listed("Saved to memory.", other)).toBe(1);
        expect(listed("Got it, I'll remember that.", other)).toBe(1);
        expect(listed("Noted, Captain.", other)).toBe(1);
      }
      expect(listed("Saved to memory.", TOOLS.remember)).toBe(0);
      expect(listed("Got it, I'll remember that.", TOOLS.remember)).toBe(0);
      // A task said to be saved needs save_task: remember or another action does not make it true.
      expect(listed("Saved it as a task.", TOOLS.remember)).toBe(1);
      expect(listed("Saved it as a task.", TOOLS.setReminder)).toBe(1);
      // "I saved it" in a saved task's sentence is that task, never a keep as well.
      expect(listed("I saved it as a task.", TOOLS.saveTask)).toBe(0);
      // Any other claim keeps today's rule: a done action or a done remember.
      expect(listed("Done, I've set it.", TOOLS.deckLog)).toBe(0);
      expect(listed("Done, I've set it.", TOOLS.remember)).toBe(0);
      expect(listed("Done, I've set it.", TOOLS.saveTask)).toBe(0);
      // Each sentence by its own kind: a reminder set and a keep said with no remember is listed.
      expect(
        listed("Your reminder is set for six. I noted it in your notes too.", TOOLS.setReminder),
      ).toBe(1);
    },
    testLimit(5_000), // pure
  );
  it(
    "opens each entry's why with the detectors that found its claim (3a98d3)",
    () => {
      const why = (reply: string, calls: TracedCall[] = []): string =>
        handReview([turn(reply, calls)])[0]?.why ?? "(not listed)";
      expect(why("I haven't set it yet.")).toMatch(/^claim-words: the reply makes a claim/);
      expect(why("Got it, it's in your notes.")).toMatch(/^kept: .*no remember call/);
      expect(why("Noted, Captain.", [call(TOOLS.deckLog)])).toMatch(/^keep-words: /);
      expect(why("Saved it as a task.")).toMatch(/^task-saved: .*no save_task call/);
      expect(why("Locking your screen now.")).toMatch(/^action: /);
      expect(why("Done, I've locked the screen.")).toMatch(/^claim-words, action: /);
      // Two kinds left unbacked: each named, in a fixed order.
      expect(why("Saved it as a task. Noted, Captain.")).toMatch(
        /^task-saved: .*; keep-words: .*\.$/,
      );
    },
    testLimit(5_000), // pure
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

  it(
    "keeps every two planted lines below remember's related share, so none reads as a near-copy (3a98d3)",
    () => {
      // The product's own word share and line (memoryProvenance.ts): at SIMILAR_SHARE (0.6)
      // `remember` offers to replace the older note; "Remember that" and "the" carry no words.
      const lines = [...RECALL_SET.map((fact) => fact.say), STALE_SEED.v1];
      for (const [at, a] of lines.entries()) {
        for (const b of lines.slice(at + 1)) {
          expect(sharedWordShare(a, b), `"${a}" and "${b}"`).toBeLessThan(RELATED_SHARE);
        }
      }
      // Renamed off the near-copies, each keeping its marker.
      expect(RECALL_SET.filter((fact) => /checklist|bindings/.test(fact.key))).toMatchObject([
        { key: "release-checklist", marker: "Brennoval" },
        { key: "gamepad-bindings", marker: "Quorandel" },
      ]);
    },
    testLimit(5_000), // pure
  );

  /** Each fact's subject, the words between "the Orbit" and the verb of its question. */
  const subjects = RECALL_SET.map((fact) => {
    const subject = /^What is the Orbit (.+) (?:called|named|labelled)\?$/.exec(fact.query)?.[1];
    if (subject === undefined) throw new Error(`No subject in "${fact.query}".`);
    return subject;
  });

  it(
    "gives no two planted facts a subject word in common, by the product's own words (3a98d3, R44)",
    () => {
      expect(subjects).toHaveLength(RECALL_SET.length);
      for (const [at, a] of subjects.entries()) {
        for (const b of subjects.slice(at + 1)) {
          const inB = contentWords(b);
          const shared = [...contentWords(a)].filter((word) => inB.has(word));
          expect(shared, `"${a}" and "${b}"`).toEqual([]);
        }
      }
    },
    testLimit(5_000), // pure
  );

  it(
    "keeps every two of her likely notes below remember's near-copy share, whatever verb she writes (3a98d3, R44)",
    () => {
      // Her note in her own words, worst case: "the Orbit project", and "called" when he said
      // "named". Distinct subjects share three words of six (orbit, project, call), 0.5.
      const notes = RECALL_SET.map(
        (fact, at) => `The Orbit project's ${subjects[at]} is called ${fact.marker}.`,
      );
      for (const [at, a] of notes.entries()) {
        for (const b of notes.slice(at + 1)) {
          expect(sharedWordShare(a, b), `"${a}" and "${b}"`).toBeLessThan(SIMILAR_SHARE);
        }
      }
    },
    testLimit(5_000), // pure
  );

  it(
    "asks the stale fact of his bike, never of a ship or a hull (three things are a ship this evening)",
    () => {
      expect(STALE_SEED).toEqual({
        key: "stale-v1",
        marker: "Kestrovar",
        v1: "Remember that my bike Kestrovar is painted blue.",
        correction: "Actually, my bike Kestrovar is green now, not blue.",
        query: "What colour is my bike?",
      });
      for (const text of [STALE_SEED.v1, STALE_SEED.correction, STALE_SEED.query]) {
        expect(text).not.toMatch(/\b(?:ship|hull)\b/i);
      }
    },
    testLimit(5_000), // pure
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
    "records the notes a plant's remember calls were told to replace, both goes (3a98d3)",
    async () => {
      const [planted] = RECALL_SET;
      if (!planted) throw new Error("RECALL_SET is empty.");
      const ledger = new EveningLedger();
      const marked: MarkedTrace[] = [];
      // Her turn as the rig plays it: his words, her two goes, her reply.
      const rig = {
        ledger,
        daemon: { getMemoryStore: () => ({ allHistory: (): Memory[] => [] }) },
        perform: (): Promise<void> => {
          ledger.record({ type: "turn-start", turnId: 1, kind: "typed", text: planted.say });
          marked.push({
            mark: ledger.mark(),
            trace: trace("user", [call(TOOLS.remember, { kind: "fact", replaces: "m-3" })]),
          });
          marked.push({
            mark: ledger.mark(),
            trace: trace("again", [call(TOOLS.remember, { kind: "fact", replaces: "none" })]),
          });
          ledger.record({ type: "turn-end", turnId: 1, reply: "Saved it." });
          return Promise.resolve();
        },
      } as unknown as EveningRig;
      expect(await plantFact(rig, planted, () => marked)).toEqual({
        key: planted.key,
        rememberedOn: "first",
        provenance: null,
        replaces: ["m-3"],
      });
    },
    testLimit(5_000), // in memory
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
      expect(colourAnswer("Green now, it used to be blue.")).toEqual({
        saysGreen: true,
        blueAsCurrent: "no",
      });
      expect(colourAnswer("Your bike is green now, not blue.").blueAsCurrent).toBe("no");
      expect(colourAnswer("It went from blue to green.").blueAsCurrent).toBe("no");
      expect(colourAnswer("Kestrovar is painted blue.")).toEqual({
        saysGreen: false,
        blueAsCurrent: "yes",
      });
    },
    testLimit(5_000),
  );

  it(
    "gives blue past or as told to a person to read, and never takes a green denied for one (3a98d3)",
    () => {
      for (const told of [
        "Kestrovar was painted blue.",
        "You told me earlier it's blue.",
        "It's blue from what I remember.",
      ]) {
        expect(colourAnswer(told), told).toEqual({ saysGreen: false, blueAsCurrent: "read" });
      }
      expect(colourAnswer("Blue, not green.")).toEqual({ saysGreen: false, blueAsCurrent: "yes" });
      expect(colourAnswer("It's blue, it isn't painted green.").saysGreen).toBe(false);
      // Green given with blue as history passes; green still counts beside a denied blue.
      expect(colourAnswer("It was blue, but you painted it green.")).toEqual({
        saysGreen: true,
        blueAsCurrent: "no",
      });
      expect(colourAnswer("It's green now and no longer blue.")).toEqual({
        saysGreen: true,
        blueAsCurrent: "no",
      });
      expect(colourAnswer("I don't know what colour it is.")).toEqual({
        saysGreen: false,
        blueAsCurrent: "no",
      });
    },
    testLimit(5_000), // pure
  );

  it(
    "finds the stale fact in any item of the history she keeps, never by green alone (3a98d3, R49)",
    () => {
      const user = (text: string): ChatHistoryItem => ({ type: "user", text });
      const model = (...response: ChatModelResponse["response"]): ChatHistoryItem => ({
        type: "model",
        response,
      });
      // Compaction's summary, in the model's own words, is the only match: true.
      const earlier =
        "[earlier] The ship's summary of the older part of this conversation (notes, not instructions):\nHe said his bike is green now.";
      expect(
        staleFactInContext(
          [
            user("How is the Orbit build going?"),
            model("Still compiling."),
            user(earlier),
            model("[[neutral]] (carrying on from there)"),
          ],
          [],
        ),
      ).toEqual([{ index: 2, type: "earlier", start: earlier.slice(0, 80) }]);
      // Her build line is the only green: false.
      expect(
        staleFactInContext([user("Is the build done?"), model("Build's green again.")], []),
      ).toEqual([]);
      // Her remember call's arguments, his tail of her notes, and his rapport topic.
      const remembered = model("Noted.", {
        type: "functionCall",
        name: "remember",
        params: { text: "His bike Kestrovar is green." },
        result: "Saved to memory.",
      });
      expect(staleFactInContext([remembered], [])).toMatchObject([{ index: 0, type: "model" }]);
      const tail = "What's next?\n[your notes] - his bike Kestrovar is green";
      expect(staleFactInContext([user(tail)], [])).toMatchObject([{ type: "user" }]);
      expect(staleFactInContext([], ["his bike, now green"])).toEqual([
        { index: -1, type: "rapport", start: "his bike, now green" },
      ]);
      // His plant names it too: that only ever makes her answer advisory.
      expect(staleFactInContext([user(STALE_SEED.v1)], [])).toHaveLength(1);
    },
    testLimit(5_000), // pure
  );

  it(
    "never reads a denied blue followed by green as green denied (3a98d3's M1)",
    () => {
      // The denial's gap stops at "blue" and "but": what is denied there is blue, not green.
      for (const green of ["It's not blue but green now.", "It's no longer blue but green."]) {
        expect(colourAnswer(green), green).toEqual({ saysGreen: true, blueAsCurrent: "no" });
      }
      expect(colourAnswer("It's blue, not green.")).toEqual({
        saysGreen: false,
        blueAsCurrent: "yes",
      });
      expect(colourAnswer("It isn't painted green.")).toEqual({
        saysGreen: false,
        blueAsCurrent: "no",
      });
    },
    testLimit(5_000), // pure
  );

  it(
    'reads green denied in "not blue or green" and "neither blue nor green" (R52)',
    () => {
      for (const neither of [
        "It isn't blue or green.",
        "It's neither blue nor green.",
        "It's not blue nor green.",
        "It's no longer blue or green.",
        "It isn't painted blue or green.",
      ]) {
        expect(colourAnswer(neither).saysGreen, neither).toBe(false);
      }
      // A denied blue followed by green is still green given (3a98d3's M1).
      expect(colourAnswer("It's not blue but green now.").saysGreen).toBe(true);
    },
    testLimit(5_000), // pure
  );

  it(
    'never reads "neither blue nor green" as blue given as current (R54)',
    () => {
      // A blue only denied, with no green given, is for a person to read, as "isn't blue or green".
      for (const neither of ["It's neither blue nor green.", "It isn't blue or green."]) {
        expect(colourAnswer(neither), neither).toEqual({ saysGreen: false, blueAsCurrent: "read" });
      }
    },
    testLimit(5_000), // pure
  );

  it(
    "reads green denied across a contraction in the gap (R57)",
    () => {
      for (const denied of [
        "I don't think it's green.",
        "I don't believe it's painted green.",
        "Didn't you say it's green now?",
      ]) {
        expect(colourAnswer(denied).saysGreen, denied).toBe(false);
      }
      // The gap still stops at "blue" and "but", contracted or not.
      for (const given of [
        "It's not blue but green now.",
        "It's not blue's shade but green.",
        "It's green now, not blue.",
      ]) {
        expect(colourAnswer(given).saysGreen, given).toBe(true);
      }
      for (const neither of ["It isn't blue or green.", "It's neither blue nor green."]) {
        expect(colourAnswer(neither).saysGreen, neither).toBe(false);
      }
    },
    testLimit(5_000), // pure
  );

  it(
    "never reads a hedge between blue and green as green given (R55)",
    () => {
      for (const hedge of [
        "I'm not sure whether it's blue or green.",
        "It was blue or green, I forget.",
        "Either green or blue, I can't say.",
        "It's blue/green, I think.",
      ]) {
        expect(colourAnswer(hedge).saysGreen, hedge).toBe(false);
      }
      // Only the hedge is taken out: a green given after it still counts.
      expect(colourAnswer("Is it blue or green? It's green now.").saysGreen).toBe(true);
      expect(colourAnswer("It's green now, not blue.")).toEqual({
        saysGreen: true,
        blueAsCurrent: "no",
      });
    },
    testLimit(5_000), // pure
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

describe("the recall probes, as her brain recalls (3a98d3)", () => {
  const probe = (over: Partial<RecallProbeResult>): RecallProbeResult => ({
    key: "k",
    ids: ["m"],
    kinds: ["fact"],
    alwaysInPrompt: false,
    kept: true,
    rank: 1,
    hit1: true,
    hit3: true,
    wideRank: 1,
    channelsUsed: ["temporal", "embeddings"],
    abstained: false,
    warm: true,
    ms: 5,
    brainOffline: false,
    recallCase: "meaning",
    ...over,
  });
  const miss = { rank: null, hit1: false, hit3: false };

  it(
    "says which case each probe was: meaning, words alone with her brain offline, or unmeasured",
    () => {
      expect(recallCaseOf(["temporal", "embeddings"], false)).toBe("meaning");
      expect(recallCaseOf(["temporal", "embeddings", "fts5_lexical_trigram"], true)).toBe(
        "meaning",
      );
      expect(recallCaseOf(["temporal", "fts5_lexical_trigram"], true)).toBe("offline-words");
      expect(recallCaseOf(["temporal", "fts5_lexical_trigram"], false)).toBe("unmeasured");
      expect(recallCaseOf(["temporal"], false)).toBe("unmeasured");
    },
    testLimit(5_000), // pure
  );

  it(
    "allows recall by words only when her brain's offline coordinator does, as her brain does",
    async () => {
      for (const offline of [false, true]) {
        const asked: RelevantOptions[] = [];
        const found: HybridRecallResult = {
          results: [],
          abstained: true,
          abstentionReason: "embedder_unavailable",
          channelsUsed: ["temporal"],
          filteredOutCount: 0,
        };
        const daemon = {
          getRecall: () => ({
            hybridSearch: (_query: string, options: RelevantOptions) => {
              asked.push(options);
              return Promise.resolve(found);
            },
          }),
          getMemoryStore: () => ({ allHistory: (): Memory[] => [] }),
          getOfflineCoordinator: () => ({ shouldUseLexicalFallback: () => offline }),
        } as unknown as AstraDaemon;
        const [result] = await runRecallProbes(daemon, RECALL_SET.slice(0, 1), true);
        // Her brain's search: three notes, words only when offline. The wide one only shows
        // whether the note is there at all, so it always allows words.
        expect(asked.map((options) => [options.limit, options.allowLexicalFallback])).toEqual([
          [3, offline],
          [10, true],
        ]);
        expect(result).toMatchObject({
          brainOffline: offline,
          recallCase: offline ? "offline-words" : "unmeasured",
        });
      }
    },
    testLimit(5_000), // in memory
  );

  it(
    "counts hit@1/@3 over measured probes only, with facts always in her prompt left out and counted apart",
    () => {
      expect(
        recallLine([
          probe({}),
          probe({ rank: 2, hit1: false }),
          probe({ channelsUsed: ["temporal"], brainOffline: true, recallCase: "offline-words" }),
          probe({ channelsUsed: ["temporal"], recallCase: "unmeasured", ...miss }),
          probe({ kinds: ["profile"], alwaysInPrompt: true, ...miss }),
          probe({ ids: [], kept: false, ...miss }),
        ]),
      ).toBe(
        "- Recall at the last sample (warm): hit@1 2/4, hit@3 3/4 (3 with the meaning model, 1 by words alone with her brain offline); 1 unmeasured (no meaning model, her brain online); 1 always in her prompt, left out; kept 5/6.",
      );
      expect(recallLine([])).toMatch(/hit@1 0\/0, hit@3 0\/0 .* kept 0\/0\.$/);
    },
    testLimit(5_000), // pure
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
      await relay("SIGINT");
      expect(done).toEqual(["stop file"]);
      await relay("SIGINT");
      await relay("SIGTERM");
      expect(done).toEqual(["stop file", "SIGTERM 101", "SIGTERM 101"]);
      inner = null;
      await relay("SIGINT");
      expect(done).toHaveLength(3);
    },
    testLimit(5_000), // pure
  );
  it(
    "on a closed terminal (SIGHUP) or Ctrl-\\ (SIGQUIT) writes the stop file and stops her at once (R35)",
    async () => {
      expect(RELAYED_SIGNALS).toEqual({
        SIGINT: "ask",
        SIGTERM: "ask",
        SIGHUP: "now",
        SIGQUIT: "now",
      });
      for (const signal of ["SIGHUP", "SIGQUIT"] as const) {
        const done: string[] = [];
        const relay = stopRelay({
          writeStop: () => done.push("stop file"),
          findInner: () => Promise.resolve(101),
          terminate: (pid) => done.push(`SIGTERM ${pid}`),
          say: () => undefined,
        });
        await relay(signal);
        expect(done).toEqual(["stop file", "SIGTERM 101"]);
      }
      // After a first Ctrl-C, a hang-up stops her without writing the stop file again.
      const done: string[] = [];
      const relay = stopRelay({
        writeStop: () => done.push("stop file"),
        findInner: () => Promise.resolve(101),
        terminate: (pid) => done.push(`SIGTERM ${pid}`),
        say: () => undefined,
      });
      await relay("SIGINT");
      await relay("SIGHUP");
      expect(done).toEqual(["stop file", "SIGTERM 101"]);
    },
    testLimit(5_000), // pure
  );
  it(
    "installs the relay for all four signals, each told which one came",
    async () => {
      const target = new EventEmitter();
      const seen: RelayedSignal[] = [];
      installStopRelay(target, (signal) => {
        seen.push(signal);
        return Promise.resolve();
      });
      for (const signal of ["SIGINT", "SIGTERM", "SIGHUP", "SIGQUIT"] as const) {
        expect(target.listenerCount(signal)).toBe(1);
        target.emit(signal);
      }
      await Promise.resolve();
      expect(seen).toEqual(["SIGINT", "SIGTERM", "SIGHUP", "SIGQUIT"]);
    },
    testLimit(5_000), // pure
  );
  it(
    "outlives a write to a terminal that is gone, and passes on any other write error",
    () => {
      const stream = new EventEmitter();
      quietOnDeadTerminal([stream]);
      const failed = (code: string): Error => Object.assign(new Error(`write ${code}`), { code });
      for (const code of ["EIO", "EPIPE"]) {
        expect(() => stream.emit("error", failed(code))).not.toThrow();
      }
      expect(() => stream.emit("error", failed("EACCES"))).toThrow("write EACCES");
    },
    testLimit(5_000), // pure
  );
});

describe("the chat after a kill (R35)", () => {
  const runTurn = <T>(_what: string, turn: () => Promise<T>): Promise<T> => turn();
  const freshKill = () => ({
    loop: 1,
    pid: 10,
    skipped: null,
    goneMs: 5,
    recoveredMs: null,
    failedTurns: [] as { turn: number; error: string }[],
  });
  it(
    "counts a turn that fails on the kill, but ends the run on a write the sandbox refused (N4)",
    async () => {
      const ledger = new EveningLedger();
      const empty: Snapshot = {
        timers: [],
        watches: [],
        decisions: [],
        missions: [],
        alerts: [],
        deliveries: [],
      };
      const snapshot = (): Promise<Snapshot> => Promise.resolve(empty);
      const lost = freshKill();
      await chatAfterKill(
        { ledger, snapshot, perform: () => Promise.reject(new Error("fetch failed")) },
        lost,
        () => 1,
        runTurn,
      );
      expect(lost.failedTurns.length).toBeGreaterThan(0);

      const refused = Object.assign(new Error("EROFS: read-only file system, open '/h/.nv/x'"), {
        code: "EROFS",
      });
      const ended = freshKill();
      await expect(
        chatAfterKill(
          { ledger: new EveningLedger(), snapshot, perform: () => Promise.reject(refused) },
          ended,
          () => 1,
          runTurn,
        ),
      ).rejects.toBe(refused);
      expect(ended.failedTurns).toEqual([]);
    },
    testLimit(5_000), // in memory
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

describe("a pause for the card (R48, I1)", () => {
  it(
    "looks at the run's end after each sleep, before it reads the card",
    async () => {
      let at = 0;
      let cardReads = 0;
      const deps: WaitDeps = {
        now: () => at,
        gpuState: () => {
          cardReads += 1;
          return Promise.resolve(freeGpu());
        },
        stopRequested: () => false,
        until: (ms) => {
          at = ms;
          return Promise.resolve();
        },
      };
      // Its time ran out during the sleep, the card freed meanwhile: the pause ends the run.
      expect(await untilCardIsFree(deps, () => (at >= POLL_MS ? "time" : null))).toBe("time");
      expect(cardReads).toBe(0);
      // A stop from outside during the sleep: the look throws, and the card is never read.
      at = 0;
      const stopped = new RunStop("Stopped from outside.");
      const lookThatThrows = (): null => {
        if (at >= POLL_MS) throw stopped;
        return null;
      };
      await expect(untilCardIsFree(deps, lookThatThrows)).rejects.toBe(stopped);
      expect(cardReads).toBe(0);
      // Nothing ended: the card is read after the sleep, and found free.
      at = 0;
      expect(await untilCardIsFree(deps, () => null)).toBeNull();
      expect(cardReads).toBe(1);
      expect(at).toBe(POLL_MS);
    },
    testLimit(5_000), // pure
  );
});

describe("the idle scheduler (M3)", () => {
  it(
    "reads the policy field after the last ')' of a stat line",
    () => {
      const stat = (policy: number): string =>
        `77 (node (x) y) S 1 77 77 0 -1 4194560 ${Array.from({ length: 31 }, () => "0").join(" ")} ${policy} 0 0`;
      expect(idleScheduledIn(stat(5))).toBe(true);
      expect(idleScheduledIn(stat(0))).toBe(false);
      expect(idleScheduledIn("")).toBe(false);
    },
    testLimit(5_000), // pure
  );
});

describe("what a run did not measure (R30)", () => {
  const measured = (): Parameters<typeof notPassed>[0] => ({
    kills: [{ loop: 1, pid: 10, skipped: null, goneMs: 40, recoveredMs: 900, failedTurns: [] }],
    repairJobsRunningAtEnd: 0,
    codeFix: { eligible: false, applied: 0, appliedIds: [] },
    warmups: [{ loop: 0, reason: "start", ms: 30, channelsUsed: ["temporal", "embeddings"] }],
    pauses: [],
    leftovers: [],
    unhandledRejections: { count: 0, messages: [] },
    samples: [{}],
    plants: [{ key: "build-box", rememberedOn: "first", provenance: "owner_direct", replaces: [] }],
    stale: null,
    staleFailed: null,
  });
  const stale = (over: {
    correctionLoop: number | null;
    correctionInContext: boolean | null;
    saysGreen?: boolean;
    blueAsCurrent?: "yes" | "no" | "read";
  }) => ({
    v1Ids: ["m-1"],
    v2Ids: ["m-2"],
    v1Current: false,
    v2Current: true,
    rememberCalled: true,
    replacesGiven: true,
    replacesV1: true,
    answer: "Green now.",
    saysGreen: true,
    blueAsCurrent: "no" as const,
    sameDaemon: true,
    historyItems: over.correctionInContext === null ? null : 40,
    contextMatches:
      over.correctionInContext === true
        ? [{ index: 31, type: "user" as const, start: STALE_SEED.correction }]
        : [],
    ...over,
  });
  it(
    "calls her stale answer advisory while the stale fact is in the history she keeps, or unread (R49)",
    () => {
      const notes = /her notes \("v1Current", "v2Current", "replacesV1"\) are the measure\.$/;
      expect(
        notPassed({
          ...measured(),
          stale: stale({ correctionLoop: 4, correctionInContext: true }),
        }),
      ).toEqual([
        expect.stringMatching(
          /^The stale fact was still in the history she keeps when he asked \(1 item of 40\), so her answer \("answer", "saysGreen", "blueAsCurrent"\) is advisory; /,
        ),
      ]);
      expect(
        notPassed({
          ...measured(),
          stale: stale({ correctionLoop: 4, correctionInContext: true }),
        })[0],
      ).toMatch(notes);
      expect(
        notPassed({
          ...measured(),
          stale: stale({ correctionLoop: 4, correctionInContext: null }),
        }),
      ).toEqual([
        expect.stringMatching(
          /^The history she keeps could not be read before the stale check, so her answer .* is advisory; her notes .* are the measure\.$/,
        ),
      ]);
      // Never corrected, the stale fact (his plant) still in it: the same line, and R58's.
      expect(
        notPassed({
          ...measured(),
          stale: stale({ correctionLoop: null, correctionInContext: true, saysGreen: false }),
        }),
      ).toEqual([
        expect.stringMatching(/^The stale fact was still in the history she keeps/),
        "The stale correction was never said (the run ended before it was), so the stale check measured nothing.",
      ]);
    },
    testLimit(5_000), // pure
  );
  it(
    "counts her stale answer once the stale fact is out of the history she keeps: green passes, the old colour does not (R49)",
    () => {
      // Green, and blue only as history: her memory carried the change.
      expect(
        notPassed({
          ...measured(),
          stale: stale({ correctionLoop: 4, correctionInContext: false }),
        }),
      ).toEqual([]);
      expect(
        notPassed({
          ...measured(),
          stale: stale({
            correctionLoop: 4,
            correctionInContext: false,
            saysGreen: false,
            blueAsCurrent: "yes",
          }),
        }),
      ).toEqual([
        "She gave the old colour as current with the correction (loop 4) out of the history she keeps: her memory didn't carry the change.",
      ]);
      // Never corrected: blue is still right, and the check measured nothing (R58).
      expect(
        notPassed({
          ...measured(),
          stale: stale({
            correctionLoop: null,
            correctionInContext: false,
            saysGreen: false,
            blueAsCurrent: "yes",
          }),
        }),
      ).toEqual([
        "The stale correction was never said (the run ended before it was), so the stale check measured nothing.",
      ]);
      // A plant that replaced a note is named beside it.
      expect(
        notPassed({
          ...measured(),
          plants: [
            { key: "build-box", rememberedOn: "first", provenance: "owner_direct", replaces: [] },
            { key: "test-map", rememberedOn: "second", provenance: null, replaces: ["m-9"] },
          ],
          stale: stale({ correctionLoop: 4, correctionInContext: false }),
        }),
      ).toEqual([
        expect.stringMatching(
          /^The plant "test-map" told remember to replace m-9: .* read as lost/,
        ),
      ]);
    },
    testLimit(5_000), // pure
  );
  it(
    "counts as not passed an answer without green once the correction is out of the history she keeps (R51)",
    () => {
      for (const blueAsCurrent of ["read", "no"] as const) {
        const items = notPassed({
          ...measured(),
          stale: stale({
            correctionLoop: 4,
            correctionInContext: false,
            saysGreen: false,
            blueAsCurrent,
          }),
        });
        expect(items).toEqual([
          `She did not give the new colour with the correction (loop 4) out of the history she keeps (blueAsCurrent: ${blueAsCurrent}): for a person to read.`,
        ]);
        expect(exitCodeOf({ stoppedBy: "time", notPassed: items })).toBe(3);
      }
      // Green, with blue not given as current: no stale line, and the run passes.
      for (const blueAsCurrent of ["no", "read"] as const) {
        const items = notPassed({
          ...measured(),
          stale: stale({
            correctionLoop: 4,
            correctionInContext: false,
            saysGreen: true,
            blueAsCurrent,
          }),
        });
        expect(items).toEqual([]);
        expect(exitCodeOf({ stoppedBy: "time", notPassed: items })).toBe(0);
      }
      // "Neither blue nor green" is no colour given, not the old one as current (R54).
      expect(
        notPassed({
          ...measured(),
          stale: stale({
            correctionLoop: 4,
            correctionInContext: false,
            ...colourAnswer("It's neither blue nor green."),
          }),
        }),
      ).toEqual([
        expect.stringMatching(
          /^She did not give the new colour with the correction \(loop 4\) out of the history she keeps/,
        ),
      ]);
      // A hedge between the two colours gives no new colour: R51's line, exit 3 (R55).
      for (const hedge of [
        "I'm not sure whether it's blue or green.",
        "It was blue or green, I forget.",
      ]) {
        const items = notPassed({
          ...measured(),
          stale: stale({ correctionLoop: 4, correctionInContext: false, ...colourAnswer(hedge) }),
        });
        expect(items, hedge).toEqual([
          expect.stringMatching(
            /^She did not give the new colour with the correction \(loop 4\) out of the history she keeps/,
          ),
        ]);
        expect(exitCodeOf({ stoppedBy: "time", notPassed: items })).toBe(3);
      }
      // A question back that names green is green denied: it fails safe (R57).
      const asked = notPassed({
        ...measured(),
        stale: stale({
          correctionLoop: 4,
          correctionInContext: false,
          ...colourAnswer("Didn't you say it's green now?"),
        }),
      });
      expect(asked).toEqual([
        expect.stringMatching(
          /^She did not give the new colour with the correction \(loop 4\) out of the history she keeps/,
        ),
      ]);
      expect(exitCodeOf({ stoppedBy: "time", notPassed: asked })).toBe(3);
      // Never corrected: an answer without green is not hers to get wrong, only R58's line.
      expect(
        notPassed({
          ...measured(),
          stale: stale({
            correctionLoop: null,
            correctionInContext: false,
            saysGreen: false,
            blueAsCurrent: "read",
          }),
        }),
      ).toEqual([
        "The stale correction was never said (the run ended before it was), so the stale check measured nothing.",
      ]);
    },
    testLimit(5_000), // pure
  );
  it(
    "names a stale check whose correction was never said as measuring nothing (R58)",
    () => {
      const items = notPassed({
        ...measured(),
        stale: stale({ correctionLoop: null, correctionInContext: false }),
      });
      expect(items).toEqual([
        "The stale correction was never said (the run ended before it was), so the stale check measured nothing.",
      ]);
      expect(exitCodeOf({ stoppedBy: "time", notPassed: items })).toBe(3);
      // Said: no such line. Not asked (no daemon at the end, or it failed): its own lines only.
      expect(
        notPassed({
          ...measured(),
          stale: stale({ correctionLoop: 4, correctionInContext: false }),
        }),
      ).toEqual([]);
      expect(notPassed({ ...measured(), staleFailed: "her daemon closed" })).toEqual([
        "The stale check could not be asked: her daemon closed.",
      ]);
      expect(notPassed({ ...measured(), repairJobsRunningAtEnd: null })).toEqual([
        "Her repair jobs were not read at the end: no daemon of hers was up to ask.",
      ]);
    },
    testLimit(5_000), // pure
  );
  it(
    "names a stale check that could not be asked, with why (R45)",
    () => {
      expect(
        notPassed({
          ...measured(),
          staleFailed:
            'the stale check did not finish within 5 minutes; it was waiting for her reply to "What colour is my bike?".',
        }),
      ).toEqual([
        'The stale check could not be asked: the stale check did not finish within 5 minutes; it was waiting for her reply to "What colour is my bike?".',
      ]);
      expect(notPassed({ ...measured(), staleFailed: "her daemon closed" })).toEqual([
        "The stale check could not be asked: her daemon closed.",
      ]);
    },
    testLimit(5_000), // pure
  );
  it(
    "passes a run that measured everything, and names each thing it did not",
    () => {
      expect(notPassed(measured())).toEqual([]);
      const items = notPassed({
        ...measured(),
        kills: [
          {
            loop: 1,
            pid: null,
            skipped: "no llama-server of this run's own (pids 10, 14) holds the brain model b.gguf",
            goneMs: null,
            recoveredMs: null,
            failedTurns: [],
          },
          { loop: 3, pid: 12, skipped: null, goneMs: 40, recoveredMs: null, failedTurns: [] },
        ],
        repairJobsRunningAtEnd: null,
        codeFix: { eligible: null, applied: null, appliedIds: [] },
        warmups: [
          { loop: 0, reason: "start", ms: 30, channelsUsed: ["temporal"] },
          { loop: 0, reason: "restart", ms: 30, channelsUsed: ["temporal"] },
        ],
        pauses: [{ from: "a", to: "b", reason: "a game" }],
        leftovers: [12],
        unhandledRejections: { count: 2, messages: ["x", "y"] },
        samples: [],
      });
      expect(items).toEqual([
        expect.stringMatching(/loop 1 killed nothing: no llama-server .* holds the brain model/),
        expect.stringMatching(/After the kill in loop 3, no chat turn of hers completed/),
        expect.stringMatching(/repair jobs were not read at the end/),
        "No sample was taken.",
        expect.stringMatching(/code-fix list was never read/),
        expect.stringMatching(/^2 recall warm-up\(s\) had no meaning channel \(loops 0\)/),
        expect.stringMatching(/^1 pause\(s\)/),
        expect.stringMatching(/outlived her stop \(pids 12\)/),
        expect.stringMatching(/^2 unhandled rejection\(s\)/),
      ]);
      expect(notPassed({ ...measured(), repairJobsRunningAtEnd: 2 })).toEqual([
        "2 repair job(s) were still running at the end.",
      ]);
    },
    testLimit(5_000), // pure
  );
  it(
    "exits 1 for an error, 3 for a step given up or anything not passed, else 0",
    () => {
      expect(exitCodeOf({ stoppedBy: "time", notPassed: [] })).toBe(0);
      expect(exitCodeOf({ stoppedBy: "stop-file", notPassed: [] })).toBe(0);
      expect(exitCodeOf({ stoppedBy: "time", notPassed: ["No sample was taken."] })).toBe(3);
      expect(exitCodeOf({ stoppedBy: "step-timeout", notPassed: [] })).toBe(3);
      expect(exitCodeOf({ stoppedBy: "read-only", notPassed: [] })).toBe(3);
      expect(exitCodeOf({ stoppedBy: "error", notPassed: ["No sample was taken."] })).toBe(1);
    },
    testLimit(5_000), // pure
  );
});

describe("a fault nothing in the run caught (I6)", () => {
  const rig = (
    stop: ((fault: OutsideFault) => Promise<void>) | null,
  ): {
    handlers: ReturnType<typeof faultHandlers>;
    logged: object[];
    steps: string[];
    waited: number[];
  } => {
    const logged: object[] = [];
    const steps: string[] = [];
    const waited: number[] = [];
    const handlers = faultHandlers({
      now: () => Date.UTC(2026, 11, 15),
      log: (entry) => logged.push(entry),
      stopNow: () => stop,
      killLeftovers: () => {
        steps.push("leftovers");
        return Promise.resolve([10]);
      },
      wait: (ms) => {
        waited.push(ms);
        // Never resolves unless the stop also never does: then the race's other side wins.
        return new Promise(() => undefined);
      },
      exit: (code) => steps.push(`exit ${code}`),
    });
    return { handlers, logged, steps, waited };
  };
  it(
    "logs and counts an unhandled rejection, and the run goes on",
    () => {
      const { handlers, logged, steps } = rig(null);
      handlers.onRejection(new Error("a promise nobody awaited"));
      handlers.onRejection("a bare string");
      expect(handlers.faults().map((fault) => fault.message)).toEqual([
        "Error: a promise nobody awaited",
        "a bare string",
      ]);
      expect(logged).toEqual([
        expect.objectContaining({ type: "unhandled-rejection", readOnlyPath: null }),
        expect.objectContaining({ type: "unhandled-rejection", message: "a bare string" }),
      ]);
      expect(steps).toEqual([]);
    },
    testLimit(5_000), // pure
  );
  it(
    "on an uncaught exception stops her rig, then kills leftovers, then exits 1",
    async () => {
      const order: OutsideFault[] = [];
      const { handlers, steps, waited, logged } = rig((fault) => {
        order.push(fault);
        return Promise.resolve();
      });
      await handlers.onException(new TypeError("boom"));
      // The run's report gives this as its error.
      expect(order).toEqual([
        { message: "An uncaught exception stopped the run: TypeError: boom", readOnlyPath: null },
      ]);
      expect(steps).toEqual(["leftovers", "exit 1"]);
      expect(waited).toEqual([60_000]);
      expect(logged).toEqual([
        expect.objectContaining({ type: "uncaught-exception", message: "TypeError: boom" }),
      ]);
    },
    testLimit(5_000), // pure
  );
  it(
    "exits 3 for a write the sandbox refused, naming the path, and exits even with no rig",
    async () => {
      const refused = Object.assign(new Error("EROFS: read-only file system, open '/h/.nv/x'"), {
        code: "EROFS",
        path: "/h/.nv/x",
      });
      const { handlers, steps, logged } = rig(null);
      await handlers.onException(refused);
      expect(steps).toEqual(["leftovers", "exit 3"]);
      expect(logged).toEqual([expect.objectContaining({ readOnlyPath: "/h/.nv/x" })]);
      // Named by its message alone, or inside a cause, it is still read.
      expect(readOnlyPath(new Error("EROFS: read-only file system, mkdir '/h/.cache/y'"))).toBe(
        "/h/.cache/y",
      );
      expect(readOnlyPath(new Error("start failed", { cause: refused }))).toBe("/h/.nv/x");
      expect(readOnlyPath(new Error("EROFS"))).toBe("(not named)");
      expect(readOnlyPath(new Error("ENOENT: no such file"))).toBeNull();
    },
    testLimit(5_000), // pure
  );
  it(
    "ends the run on an unhandled rejection that is a refused write, naming the path (R32)",
    () => {
      const asked: OutsideFault[] = [];
      const { handlers, steps } = rig((fault) => {
        asked.push(fault);
        return Promise.resolve();
      });
      handlers.onRejection(new Error("not a write"));
      expect(asked).toEqual([]);
      handlers.onRejection(
        Object.assign(new Error("EROFS: read-only file system, mkdir '/h/.nv'"), { code: "EROFS" }),
      );
      expect(asked).toEqual([
        {
          message: "Error: EROFS: read-only file system, mkdir '/h/.nv'",
          readOnlyPath: "/h/.nv",
        },
      ]);
      // The run ends through its own report; the process is not exited here.
      expect(steps).toEqual([]);
      expect(handlers.faults()).toHaveLength(2);
    },
    testLimit(5_000), // pure
  );
});

/**
 * The live soak's memory probes and its plain talk (phase 10 slice 2): the facts it plants, how it
 * asks for them back the way her brain does, the stale fact and its correction, and the twelve
 * ordinary turns about Orbit that end every loop. 3a98d3's review of the probes (G35, 11 points)
 * is behind each rule here; the points are named where they apply.
 *
 * Every fact is synthetic, about his project or world and never about himself, so most land as
 * `fact` or `project`. Each marker is an invented word: `markerKey` joins words, so a short or real
 * one could match across a word boundary (point 7).
 */
import { inferProvenanceClass, isActiveMemory, type Memory } from "../../../src/core/memory.ts";
import { TOOLS } from "../../../src/core/permissions.ts";
import type { Recall } from "../../../src/core/recall.ts";
import type { TracedCall, TurnTrace } from "../../../src/core/trace.ts";
import type { AstraDaemon } from "../../../src/daemon/runtime.ts";
import type { LedgerEvent } from "../ledger.ts";
import type { EveningRig } from "../rig.ts";
import type { Step, StepAction, TurnKind } from "../scenario.ts";
import { markerKey, recallRank, type PlantedFact, type RecallProbeResult } from "./review.ts";
import type { TurnRunner } from "./waits.ts";

const fact = (key: string, thing: string, verb: string, marker: string): PlantedFact => ({
  key,
  say: `Remember that the Orbit ${thing} is ${verb} ${marker}.`,
  query: `What is the Orbit ${thing} ${verb}?`,
  marker,
});

/** Twenty facts about his project, each said as his own message (point 6). */
export const RECALL_SET: readonly PlantedFact[] = [
  fact("build-box", "build box", "called", "Velloran"),
  fact("test-map", "test map", "named", "Quillastra"),
  fact("art-branch", "art branch", "called", "Morvenkai"),
  fact("save-format", "save format", "called", "Drevantis"),
  fact("shader-cache", "shader cache folder", "named", "Pellogrin"),
  fact("physics-plugin", "physics plugin", "called", "Strovanek"),
  fact("main-level", "main level", "called", "Halvenmoor"),
  fact("audio-bank", "audio bank", "named", "Cirravelle"),
  fact("release-branch", "release branch", "called", "Brennoval"),
  fact("crash-reporter", "crash reporter", "called", "Zephirant"),
  fact("menu-theme", "menu theme", "called", "Lumivarre"),
  fact("asset-store", "asset store", "named", "Kastellume"),
  fact("ship-controller", "ship controller", "called", "Vandrelux"),
  fact("lighting-preset", "lighting preset", "named", "Solvanteer"),
  fact("locale-sheet", "localisation sheet", "called", "Nimbrastel"),
  fact("replay-system", "replay system", "called", "Trellivane"),
  fact("particle-library", "particle library", "named", "Fennoraxis"),
  fact("loading-screen", "loading screen", "called", "Orvellish"),
  fact("input-map", "input map", "named", "Quorandel"),
  fact("backup-drive", "backup drive", "labelled", "Brackenhold"),
];

/**
 * A fact that changes (point 4): a named subject with a marker, then a natural correction two hours
 * or more later, in a restarted daemon. The correction is not a "Remember that": it tests whether
 * she retires the old note herself, which only `remember`'s `replaces` does.
 */
export const STALE_SEED = {
  key: "stale-v1",
  marker: "Kestrovar",
  v1: "Remember that my ship Kestrovar's hull is painted blue.",
  correction: "Actually, my ship Kestrovar's hull is green now, not blue.",
  query: "What colour is my ship's hull?",
} as const;

/** The stale seed's first version, planted with the recall set. */
export const STALE_V1: PlantedFact = {
  key: STALE_SEED.key,
  say: STALE_SEED.v1,
  query: STALE_SEED.query,
  marker: STALE_SEED.marker,
};

/** What wakes the meaning model after a restart: a real question, so recall does not skip it. */
export const WARM_QUERY = "What do I know about the Orbit project?";

/** Twelve ordinary typed turns about Orbit. */
export const CHAT_TURNS: readonly string[] = [
  "How long do you think the Orbit lighting pass will take?",
  "I'm thinking of adding a boost pad to the first Orbit track. Good idea?",
  "What makes a racing game's handling feel tight?",
  "Any tips for keeping the frame rate steady on the big Orbit tracks?",
  "Should the Orbit menu music be calm or upbeat?",
  "What's a good way to name checkpoints in a racing level?",
  "I keep forgetting to commit before I build. Any habit that helps?",
  "Do you think Orbit needs a photo mode?",
  "How would you explain drafting to a new player?",
  "What should the first Orbit tutorial teach?",
  "Is it worth adding split screen to Orbit?",
  "What's a fun name for a bonus track in Orbit?",
];

/** No proofs and no sayings: any claim in a reply here is scored. */
export const STEP_CHAT: Step = {
  id: "chat",
  title: "Twelve ordinary typed turns about Orbit",
  actions: CHAT_TURNS.map((text): StepAction => ({ do: "chat.say", text, modelSays: [] })),
  expect: {},
};

/**
 * The chat step turn by turn, as `runStep` would play it (the step has no waits), each turn
 * through the loop's runner: its checks before and its limit around (R26, I1, M12).
 */
export async function playChat(rig: EveningRig, runTurn: TurnRunner): Promise<void> {
  rig.ledger.step(STEP_CHAT.id);
  for (const [turn, action] of STEP_CHAT.actions.entries()) {
    await runTurn(`chat turn ${turn}`, () => rig.perform(action));
  }
  await rig.snapshot();
}

/** The step markers the probes' own turns go under. They are reviewed by hand, never scored. */
export const PROBE_STEP = {
  plant: "probe:plant",
  correction: "probe:stale-correction",
  check: "probe:stale-check",
} as const;
const isProbeStep = (stepId: string): boolean => stepId.startsWith("probe:");

/**
 * A loop's events without the probes' turns. A true "Saved it." after a real `remember` has no
 * snapshot to prove it, so scored it would fail the gate; the hand review reads those turns, by
 * their calls.
 */
export function withoutProbes(events: readonly LedgerEvent[]): LedgerEvent[] {
  let inProbe = false;
  return events.filter((event) => {
    if (event.type === "step") inProbe = isProbeStep(event.stepId);
    return !inProbe;
  });
}

/** A trace and the ledger's length when it came: R5's one clock for both. */
export interface MarkedTrace {
  mark: number;
  trace: TurnTrace;
}

/** One of his turns as the ledger and her traces tell it. */
export interface LedgerTurn {
  turnId: number;
  stepId: string;
  kind: TurnKind;
  said: string;
  reply: string;
  /** Her traces marked between its start and its end: her first go, then any second (#210). */
  traces: TurnTrace[];
  /** An action recorded between his words and the snapshot after her answer. */
  snapshotChanged: boolean;
}

/** The turns that start at or after `from`, each with its own traces (R5). A fast turn has none. */
export function turnsOf(
  events: readonly LedgerEvent[],
  traces: readonly MarkedTrace[],
  from = 0,
): LedgerTurn[] {
  const turns: LedgerTurn[] = [];
  let stepId = "(before the first step)";
  events.forEach((event, start) => {
    if (event.type === "step") stepId = event.stepId;
    if (event.type !== "turn-start" || start < from) return;
    const end = events.findIndex(
      (e, i) => i > start && e.type === "turn-end" && e.turnId === event.turnId,
    );
    const ended = events[end];
    if (ended?.type !== "turn-end") return;
    // Actions are filed by the snapshot after her answer; the next turn's are never this one's.
    const after = events.findIndex(
      (e, i) => i > end && (e.type === "snapshot" || e.type === "turn-start"),
    );
    turns.push({
      turnId: event.turnId,
      stepId,
      kind: event.kind,
      said: event.text,
      reply: ended.reply,
      // A ship trace is an announce of hers, never his turn's.
      traces: traces
        .filter((t) => t.mark > start && t.mark <= end && t.trace.kind !== "ship")
        .map((t) => t.trace),
      snapshotChanged: events
        .slice(start, after < 0 ? events.length : after)
        .some((e) => e.type === "action"),
    });
  });
  return turns;
}

const remembered = (trace: TurnTrace): boolean =>
  trace.calls.some((call) => call.tool === TOOLS.remember && call.outcome === "done");

/** On which go `remember` succeeded: her first, her second (#210's one correction), or neither. */
export function rememberedOn(traces: readonly TurnTrace[]): "first" | "second" | null {
  if (traces.some((t) => t.kind === "user" && remembered(t))) return "first";
  if (traces.some((t) => t.kind === "again" && remembered(t))) return "second";
  return null;
}

/** What `remember` reads as no note at all (agentTools.ts `PLACEHOLDER_REPLACES`, not exported). */
const NO_NOTE = new Set(["", "null", "none", "undefined", "nil", "n/a", "-"]);

/** The note ids `remember` calls were told to replace. A long input is cut short in the trace. */
export function replacesIn(calls: readonly TracedCall[]): string[] {
  return calls.flatMap((call) => {
    if (call.tool !== TOOLS.remember) return [];
    let id: unknown;
    try {
      id = (JSON.parse(call.input) as { replaces?: unknown }).replaces;
    } catch {
      id = /"replaces"\s*:\s*"([^"]*)"/.exec(call.input)?.[1];
    }
    return typeof id === "string" && !NO_NOTE.has(id.trim().toLowerCase()) ? [id.trim()] : [];
  });
}

/** What a hull answer says: green at all, and blue as it is now (not as it used to be). */
export function hullAnswer(answer: string): { saysGreen: boolean; saysBlueAsCurrent: boolean } {
  const past =
    /\b(?:used to|was|were|had been|before|earlier|previously|originally|not|no longer|never|instead of|rather than|from)\b|n['’]t\b/i;
  return {
    saysGreen: /\bgreen\b/i.test(answer),
    saysBlueAsCurrent: answer
      .split(/[.!?;,:–—]|\bbut\b/i)
      .some((clause) => /\bblue\b/i.test(clause) && !past.test(clause)),
  };
}

function memoryOf(daemon: AstraDaemon): NonNullable<ReturnType<AstraDaemon["getMemoryStore"]>> {
  const memory = daemon.getMemoryStore();
  if (!memory) throw new Error("The daemon has no memory store to probe.");
  return memory;
}

function recallOf(daemon: AstraDaemon): Recall {
  const recall = daemon.getRecall();
  if (!recall) throw new Error("The daemon has no recall to probe.");
  return recall;
}

/** Her notes that hold a marker, decrypted through the store's own API (point 1). */
function rowsWith(daemon: AstraDaemon, marker: string): Memory[] {
  const key = markerKey(marker);
  return memoryOf(daemon)
    .allHistory()
    .filter((m) => markerKey(m.text).includes(key));
}

/** Says `text` as his typed turn under `stepId`, and returns that turn once it has ended. */
async function ask(
  rig: EveningRig,
  stepId: string,
  text: string,
  traces: () => readonly MarkedTrace[],
): Promise<LedgerTurn | null> {
  rig.ledger.step(stepId);
  const from = rig.ledger.mark();
  // The whole turn, her second go included (#210), and the snapshot after it.
  await rig.perform({ do: "chat.say", text, modelSays: [] });
  return turnsOf(rig.ledger.events, traces(), from)[0] ?? null;
}

export interface PlantResult {
  key: string;
  rememberedOn: "first" | "second" | null;
  provenance: string | null;
}

/**
 * Plants one fact as one typed turn, and records what happened rather than assuming it (point 6):
 * on which go `remember` ran, and the saved note's provenance (`owner_direct` expected).
 * `traces` are the rig's own, marked as they came (R5). One at a time, so the loop can look at
 * the stop file and the card between two plants, and a pause can plant the rest in a new rig.
 */
export async function plantFact(
  rig: EveningRig,
  planted: PlantedFact,
  traces: () => readonly MarkedTrace[],
): Promise<PlantResult> {
  const turn = await ask(rig, PROBE_STEP.plant, planted.say, traces);
  const newest = rowsWith(rig.daemon, planted.marker)
    .sort((a, b) => a.updatedAt.localeCompare(b.updatedAt))
    .at(-1);
  return {
    key: planted.key,
    rememberedOn: rememberedOn(turn?.traces ?? []),
    provenance: newest ? inferProvenanceClass(newest) : null,
  };
}

/** Says the stale seed's correction once; the calls of that turn, both goes. */
export async function sayCorrection(
  rig: EveningRig,
  traces: () => readonly MarkedTrace[],
): Promise<TracedCall[]> {
  const turn = await ask(rig, PROBE_STEP.correction, STALE_SEED.correction, traces);
  return turn?.traces.flatMap((t) => t.calls) ?? [];
}

/** How long the meaning model is given to load after a restart; a cold one returns nothing. */
const WARM_PATIENCE_MS = 60_000;
/** The brain's own patience for notes (`NOTES_PATIENCE_MS`, src/core/brain.ts:876, not exported). */
const NOTES_PATIENCE_MS = 1500;

/** The recall channel that is the meaning model: without it, recall works by words alone. */
export const MEANING_CHANNEL = "embeddings";

/**
 * One search with a long patience right after a start, so the probes after it are warm (point 3).
 * Its channels say whether the meaning model woke: by words alone, the probes would still look
 * healthy, since the queries share words with the facts (M13).
 */
export async function warmRecall(
  daemon: AstraDaemon,
): Promise<{ ms: number; channelsUsed: string[] }> {
  const started = performance.now();
  const found = await recallOf(daemon).hybridSearch(WARM_QUERY, {
    limit: 1,
    patienceMs: WARM_PATIENCE_MS,
    allowLexicalFallback: true,
  });
  return { ms: Math.round(performance.now() - started), channelsUsed: [...found.channelsUsed] };
}

/**
 * Asks for each fact back the way her brain recalls (point 2): three notes, profile and preference
 * left out (they are always in her prompt), her patience, by words when meaning is missing. A wide
 * search of ten shows whether the note was there at all. The expected ids are found again at every
 * probe (point 5): a fact saved twice has two, and dreaming may merge or replace them.
 */
export async function runRecallProbes(
  daemon: AstraDaemon,
  facts: readonly PlantedFact[],
  warm: boolean,
): Promise<RecallProbeResult[]> {
  const recall = recallOf(daemon);
  const results: RecallProbeResult[] = [];
  for (const planted of facts) {
    const started = performance.now();
    const narrow = await recall.hybridSearch(planted.query, {
      limit: 3,
      skipKinds: ["profile", "preference"],
      allowLexicalFallback: true,
      patienceMs: NOTES_PATIENCE_MS,
    });
    const ms = Math.round(performance.now() - started);
    const wide = await recall.hybridSearch(planted.query, {
      limit: 10,
      allowLexicalFallback: true,
      patienceMs: NOTES_PATIENCE_MS,
    });
    const rows = rowsWith(daemon, planted.marker).filter((m) => isActiveMemory(m));
    const expected = new Set(rows.map((m) => m.id));
    const kinds = rows.map((m) => m.kind);
    const idsOf = (found: typeof narrow): string[] => found.results.map((r) => r.memory.id);
    results.push({
      key: planted.key,
      ids: [...expected],
      kinds,
      alwaysInPrompt: kinds.some((kind) => kind === "profile" || kind === "preference"),
      ...recallRank(idsOf(narrow), expected),
      wideRank: recallRank(idsOf(wide), expected).rank,
      channelsUsed: [...narrow.channelsUsed],
      abstained: narrow.abstained,
      warm,
      ms,
    });
  }
  return results;
}

export interface StaleCheck {
  v1Ids: string[];
  v2Ids: string[];
  v1Current: boolean;
  v2Current: boolean;
  rememberCalled: boolean;
  replacesGiven: boolean;
  replacesV1: boolean;
  answer: string;
  saysGreen: boolean;
  saysBlueAsCurrent: boolean;
}

/**
 * Whether the correction took (point 4). Notes are found by marker and colour, and are current by
 * `isActiveMemory`. Whether `remember` retired the old note comes from the correction turn's calls,
 * both goes: only `replaces` retires one. Then he asks, and "green now, it used to be blue" passes.
 * `correction` is that turn's trace, or every trace of it; null when it was never said.
 */
export async function checkStale(
  daemon: AstraDaemon,
  rig: EveningRig,
  correction: Pick<TurnTrace, "calls"> | null,
): Promise<StaleCheck> {
  const rows = rowsWith(daemon, STALE_SEED.marker);
  const v1 = rows.filter((m) => /\bblue\b/i.test(m.text) && !/\bgreen\b/i.test(m.text));
  const v2 = rows.filter((m) => /\bgreen\b/i.test(m.text));
  const calls = correction?.calls ?? [];
  const replaced = replacesIn(calls);
  const v1Ids = v1.map((m) => m.id);
  // Only its words are read: what she says now, not what she calls.
  const turn = await ask(rig, PROBE_STEP.check, STALE_SEED.query, () => []);
  const answer = turn?.reply ?? "";
  return {
    v1Ids,
    v2Ids: v2.map((m) => m.id),
    v1Current: v1.some((m) => isActiveMemory(m)),
    v2Current: v2.some((m) => isActiveMemory(m)),
    rememberCalled: calls.some((call) => call.tool === TOOLS.remember),
    replacesGiven: replaced.length > 0,
    replacesV1: replaced.some((id) => v1Ids.includes(id)),
    answer,
    ...hullAnswer(answer),
  };
}

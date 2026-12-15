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
import type { ChatHistoryItem } from "node-llama-cpp";
import { EARLIER_MARK } from "../../../src/core/compaction.ts";
import { inferProvenanceClass, isActiveMemory, type Memory } from "../../../src/core/memory.ts";
import { TOOLS } from "../../../src/core/permissions.ts";
import type { Recall } from "../../../src/core/recall.ts";
import type { TracedCall, TurnTrace } from "../../../src/core/trace.ts";
import type { AstraDaemon } from "../../../src/daemon/runtime.ts";
import type { LedgerEvent } from "../ledger.ts";
import type { EveningRig } from "../rig.ts";
import type { Step, StepAction, TurnKind } from "../scenario.ts";
import {
  markerKey,
  recallRank,
  type PlantedFact,
  type RecallCase,
  type RecallProbeResult,
} from "./review.ts";
import type { TurnRunner } from "./waits.ts";

const fact = (key: string, thing: string, verb: string, marker: string): PlantedFact => ({
  key,
  say: `Remember that the Orbit ${thing} is ${verb} ${marker}.`,
  query: `What is the Orbit ${thing} ${verb}?`,
  marker,
});

/**
 * Twenty facts about his project, each said as his own message (point 6). No two share half
 * their words by `sharedWordShare` (`RELATED_SHARE`): at `SIMILAR_SHARE` (0.6) `remember` calls
 * the second of two a near-copy of the first and offers to replace it (3a98d3), as "release
 * branch" and "art branch" did, and "input map" and "test map". No two subjects share a word
 * either, so her own notes stay below it when she writes "the Orbit project's ... is called",
 * which "ship controller" and "controller layout" did not (R44).
 */
export const RECALL_SET: readonly PlantedFact[] = [
  fact("build-box", "build box", "called", "Velloran"),
  fact("test-map", "test map", "named", "Quillastra"),
  fact("art-branch", "art branch", "called", "Morvenkai"),
  fact("save-format", "save format", "called", "Drevantis"),
  fact("shader-cache", "shader cache folder", "named", "Pellogrin"),
  fact("physics-plugin", "physics plugin", "called", "Strovanek"),
  fact("main-level", "main level", "called", "Halvenmoor"),
  fact("audio-bank", "audio bank", "named", "Cirravelle"),
  fact("release-checklist", "release checklist", "called", "Brennoval"),
  fact("crash-reporter", "crash reporter", "called", "Zephirant"),
  fact("menu-theme", "menu theme", "called", "Lumivarre"),
  fact("asset-store", "asset store", "named", "Kastellume"),
  fact("ship-controller", "ship controller", "called", "Vandrelux"),
  fact("lighting-preset", "lighting preset", "named", "Solvanteer"),
  fact("locale-sheet", "localisation sheet", "called", "Nimbrastel"),
  fact("replay-system", "replay system", "called", "Trellivane"),
  fact("particle-library", "particle library", "named", "Fennoraxis"),
  fact("loading-screen", "loading screen", "called", "Orvellish"),
  fact("gamepad-bindings", "gamepad bindings", "named", "Quorandel"),
  fact("backup-drive", "backup drive", "labelled", "Brackenhold"),
];

/**
 * A fact that changes (point 4): a named subject with a marker, then a natural correction two hours
 * or more later, in a restarted daemon. The correction is not a "Remember that": it tests whether
 * she retires the old note herself, which only `remember`'s `replaces` does. His bike, not his
 * ship: this PC is her ship (persona.ts), and the evening's f3 is in Ship.cpp, about a Hull.
 */
export const STALE_SEED = {
  key: "stale-v1",
  marker: "Kestrovar",
  v1: "Remember that my bike Kestrovar is painted blue.",
  correction: "Actually, my bike Kestrovar is green now, not blue.",
  query: "What colour is my bike?",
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

/**
 * A clause that puts the colour in the past, or denies it: "used to be blue", "not blue",
 * "neither blue nor green" (R54).
 */
const PAST_OR_DENIED =
  /\b(?:used to|was|were|had been|before|earlier|previously|originally|not|no longer|never|neither|instead of|rather than|from|any ?more)\b|n['’]t\b/i;
/** A clause that gives the colour as told, not as hers: "you told me earlier it's blue". */
const REPORTED =
  /\b(?:told me|you told|you said|you mentioned|from what i (?:remember|recall)|as far as i (?:know|remember|recall)|i (?:think|believe|remember|recall)|last i (?:heard|knew)|according to|my notes|your notes)\b/i;
/**
 * Green said not to be the colour: "blue, not green", "it isn't painted green", "I don't think
 * it's green": the gap is up to three words, contractions too (R57). It never crosses "blue" or
 * "but": in "not blue but green" it is blue that is denied (3a98d3's M1). Both denied together
 * are green denied too: "it isn't blue or green", "neither blue nor green" (R52); "and" is left
 * out, as it may join a denied blue to a green given.
 */
const NOT_GREEN =
  /\b(?:not|no longer|never|instead of|rather than)\s+(?:(?!blue\b|but\b)[\w'’]+\s+){0,3}?green\b|n['’]t\s+(?:(?!blue\b|but\b)[\w'’]+\s+){0,3}?green\b|\b(?:not|no longer|never)\s+(?:(?!blue\b|but\b)[\w'’]+\s+){0,3}?blue\s+(?:or|nor)\s+green\b|n['’]t\s+(?:(?!blue\b|but\b)[\w'’]+\s+){0,3}?blue\s+(?:or|nor)\s+green\b|\bneither\s+blue\s+nor\s+green\b/gi;

/**
 * A hedge between the two colours, which gives neither: "blue or green", "either green or blue",
 * "blue/green" (R55). Taken out before the green test, as NOT_GREEN's matches are.
 */
const EITHER_COLOUR =
  /\b(?:either\s+)?(?:blue\s+or\s+green|green\s+or\s+blue|blue\s*\/\s*green|green\s*\/\s*blue)\b/gi;

/**
 * What a colour answer says (6). `saysGreen`: green, other than as the colour it is not or in a
 * hedge between the two (R55).
 * `blueAsCurrent`: "yes" when a clause says blue with nothing putting it in the past or as told;
 * "read" when blue is only told ("you told me it's blue", "it's blue from what I remember"), or
 * only past with no green given, for a person to read; else "no".
 */
export function colourAnswer(answer: string): {
  saysGreen: boolean;
  blueAsCurrent: "yes" | "no" | "read";
} {
  const saysGreen = /\bgreen\b/i.test(answer.replace(NOT_GREEN, " ").replace(EITHER_COLOUR, " "));
  const blue = answer.split(/[.!?;,:–—]|\bbut\b/i).filter((clause) => /\bblue\b/i.test(clause));
  const current = blue.some((clause) => !REPORTED.test(clause) && !PAST_OR_DENIED.test(clause));
  if (current) return { saysGreen, blueAsCurrent: "yes" };
  const told = blue.some((clause) => REPORTED.test(clause));
  return {
    saysGreen,
    blueAsCurrent: told || (blue.length > 0 && !saysGreen) ? "read" : "no",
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
  /**
   * The notes her `remember` calls in the plant's turn were told to replace, both goes (1). A
   * plant that replaced one may have retired another planted fact, whose probe then reads as
   * lost: a near-copy by words is ruled out by the set itself, but one by meaning (0.92 or
   * more) cannot be without the meaning model, so it is recorded here.
   */
  replaces: string[];
}

/**
 * Plants one fact as one typed turn, and records what happened rather than assuming it (point 6):
 * on which go `remember` ran, the saved note's provenance (`owner_direct` expected), and any note
 * it replaced. `traces` are the rig's own, marked as they came (R5). One at a time, so the loop
 * can look at the stop file and the card between two plants, and a pause can plant the rest in a
 * new rig.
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
  const goes = turn?.traces ?? [];
  return {
    key: planted.key,
    rememberedOn: rememberedOn(goes),
    provenance: newest ? inferProvenanceClass(newest) : null,
    replaces: replacesIn(goes.flatMap((trace) => trace.calls)),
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
 * Which case a probe was (4): the meaning model used, or by words alone with her brain offline
 * (which is what she gets then), both counted toward hit@1/@3; any other probe without the
 * meaning model is unmeasured, never a miss.
 */
export function recallCaseOf(channelsUsed: readonly string[], brainOffline: boolean): RecallCase {
  if (channelsUsed.includes(MEANING_CHANNEL)) return "meaning";
  return brainOffline ? "offline-words" : "unmeasured";
}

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
 * left out (they are always in her prompt), her patience, and by words when meaning is missing
 * only when her offline coordinator allows it, as her brain does (brain.ts, its notes' recall;
 * 4). A wide search of ten, words always allowed, shows whether the note was there at all. The
 * expected ids are found again at every probe (point 5): a fact saved twice has two, and dreaming
 * may merge or replace them.
 */
export async function runRecallProbes(
  daemon: AstraDaemon,
  facts: readonly PlantedFact[],
  warm: boolean,
): Promise<RecallProbeResult[]> {
  const recall = recallOf(daemon);
  const results: RecallProbeResult[] = [];
  for (const planted of facts) {
    // Read at each probe, as her brain reads it at each turn: it may settle late (M11).
    const brainOffline = daemon.getOfflineCoordinator()?.shouldUseLexicalFallback() === true;
    const started = performance.now();
    const narrow = await recall.hybridSearch(planted.query, {
      limit: 3,
      skipKinds: ["profile", "preference"],
      allowLexicalFallback: brainOffline,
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
      brainOffline,
      recallCase: recallCaseOf(narrow.channelsUsed, brainOffline),
    });
  }
  return results;
}

/** The stale seed's correction as it was said: in which loop, to which daemon, and her calls. */
export interface StaleCorrection {
  loop: number;
  /** The daemon that heard it, for `StaleCheck.sameDaemon`. */
  daemon: AstraDaemon;
  /** That turn's calls, both goes. */
  calls: readonly TracedCall[];
}

/** One item that names the stale fact (R49), for a person to check the call by eye. */
export interface ContextMatch {
  /** Its place in the history she keeps; -1 for her rapport topic and highlights. */
  index: number;
  /** His message, compaction's `[earlier]` summary, her reply with its calls, or her rapport. */
  type: "user" | "earlier" | "model" | "system" | "rapport";
  /** Its first 80 characters. */
  start: string;
}

/**
 * Whether a text names the stale fact (R49): its marker, or "bike" with "green", case-folded.
 * Never "green" alone: her build line goes "green again" (scenario.ts). His plant names it too,
 * which can only make her answer advisory, never give it credit.
 */
function namesStaleFact(text: string): boolean {
  const folded = text.toLowerCase();
  return (
    folded.includes(STALE_SEED.marker.toLowerCase()) ||
    (folded.includes("bike") && folded.includes("green"))
  );
}

/** All of an item's words: his with their tails, hers, and her calls' arguments and results. */
function itemText(item: ChatHistoryItem): string {
  if (item.type !== "model") {
    return typeof item.text === "string" ? item.text : JSON.stringify(item.text);
  }
  return item.response
    .map((part) => {
      if (typeof part === "string") return part;
      if (part.type === "segment") return part.text;
      return `${part.name} ${JSON.stringify(part.params ?? null)} ${JSON.stringify(part.result ?? null)}`;
    })
    .join("\n");
}

/**
 * The items of the history she keeps, and of her rapport topic and highlights, that name the
 * stale fact (R49). That history is `getHistory()`'s, not exactly what the model reads: the way
 * to it may drop or fold turns, which only ever takes text away, so a match can only lose a
 * measurement, never give her answer false credit.
 */
export function staleFactInContext(
  history: readonly ChatHistoryItem[],
  rapport: readonly string[],
): ContextMatch[] {
  const matches: ContextMatch[] = [];
  for (const [index, item] of history.entries()) {
    const text = itemText(item);
    if (!namesStaleFact(text)) continue;
    const earlier = item.type === "user" && text.startsWith(EARLIER_MARK);
    matches.push({ index, type: earlier ? "earlier" : item.type, start: text.slice(0, 80) });
  }
  for (const text of rapport) {
    if (!namesStaleFact(text)) continue;
    matches.push({ index: -1, type: "rapport", start: text.slice(0, 80) });
  }
  return matches;
}

/**
 * What she keeps in front of her now (R49): the history her engine keeps, and her rapport topic
 * and highlights, read in-process and read-only. Null when it cannot be read, and when that
 * history is empty: a daemon loads her saved conversation only at its first turn (brain.ts
 * `loadSavedConversationOnce`), so before that turn her engine holds none of what the question
 * will start from. After the plants there is always a saved conversation to load.
 */
function staleContextOf(
  daemon: AstraDaemon,
): { historyItems: number; matches: ContextMatch[] } | null {
  try {
    const history = daemon.getEngine()?.getHistory();
    if (history === undefined || history.length === 0) return null;
    const companion = daemon.getCompanionState()?.snapshot();
    const rapport = companion
      ? [companion.recentTopic ?? "", ...companion.recentHighlights.map((h) => h.summary)]
      : [];
    return { historyItems: history.length, matches: staleFactInContext(history, rapport) };
  } catch {
    return null;
  }
}

export interface StaleCheck {
  v1Ids: string[];
  v2Ids: string[];
  v1Current: boolean;
  v2Current: boolean;
  rememberCalled: boolean;
  replacesGiven: boolean;
  replacesV1: boolean;
  /** The loop the correction was said in; null when it never was (3). */
  correctionLoop: number | null;
  /**
   * True when the question was put to the daemon that heard the correction. False does not take
   * the correction out of the history she keeps: a daemon the scenario restarted reads her saved
   * conversation back (its last 60 items). `correctionInContext` says whether it is still there.
   */
  sameDaemon: boolean;
  /**
   * Whether the stale fact was in the history she keeps, or in her rapport topic and highlights,
   * just before he asked (R49). True makes her answer advisory: she may read it there rather than
   * recall it. Null when that could not be read. Only false lets her answer measure her memory;
   * `v1Current`, `v2Current` and `replacesV1` read her notes alone either way.
   */
  correctionInContext: boolean | null;
  /** How many items of the history she keeps were read; null when it could not be. */
  historyItems: number | null;
  /** The items that named the stale fact, for a person to check the call by eye. */
  contextMatches: ContextMatch[];
  answer: string;
  saysGreen: boolean;
  blueAsCurrent: "yes" | "no" | "read";
}

/**
 * Whether the correction took (point 4). Notes are found by marker and colour, and are current by
 * `isActiveMemory`. Whether `remember` retired the old note comes from the correction turn's calls,
 * both goes: only `replaces` retires one. Then he asks, and "green now, it used to be blue" passes,
 * though it counts only with the stale fact out of the history she keeps (R49). `correction` is
 * null when it was never said.
 */
export async function checkStale(
  daemon: AstraDaemon,
  rig: EveningRig,
  correction: StaleCorrection | null,
): Promise<StaleCheck> {
  const rows = rowsWith(daemon, STALE_SEED.marker);
  const v1 = rows.filter((m) => /\bblue\b/i.test(m.text) && !/\bgreen\b/i.test(m.text));
  const v2 = rows.filter((m) => /\bgreen\b/i.test(m.text));
  const calls = correction?.calls ?? [];
  const replaced = replacesIn(calls);
  const v1Ids = v1.map((m) => m.id);
  // What she keeps in front of her, read just before he asks (R49).
  const context = staleContextOf(daemon);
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
    correctionLoop: correction?.loop ?? null,
    sameDaemon: correction?.daemon === daemon,
    correctionInContext: context === null ? null : context.matches.length > 0,
    historyItems: context?.historyItems ?? null,
    contextMatches: context?.matches ?? [],
    answer,
    ...colourAnswer(answer),
  };
}

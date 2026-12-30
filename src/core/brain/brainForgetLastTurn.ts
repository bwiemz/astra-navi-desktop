/** "Forget that last message": takes it, and what came of it, out of every place that kept it. */
import type { ChatHistoryItem } from "node-llama-cpp";
import type { ForgotLastTurn } from "../../shared/ipc.ts";
import { WORD_PLACES, type WordPlaceId } from "../../shared/wordPlaces.ts";
import { companionSlotsOf } from "../companionState.ts";
import { ownCharsIn, ownerWordsIn } from "../erasureHiddenNotes.ts";
import type { JournalTurn } from "../learner.ts";
import { markOf } from "../memory/madeOf.ts";
import { extractOpenLoopCandidate } from "../openLoops.ts";
import { EVENT_MARK } from "../persona.ts";
import type { RetryWhenFree } from "../sealedFile.ts";
import { withoutSecrets } from "../secrets.ts";
import { EVERYTHING, type Erased } from "../wordsKept.ts";
import { splitHistoryExchanges } from "./brainHelpers.ts";
import { addressKeysIn, type BrainTurnRuntime } from "./brainTurnRuntime.ts";
import type { QueuedMessage, TurnTaintProvenance } from "./brainTypes.ts";
import type { ForgetsLeft } from "./forgetsLeft.ts";

/** What a "forget that last message" empties itself, in plain words. */
const FORGET_STEPS = {
  conversation: "the saved conversation",
  exchanges: "the record of past exchanges",
  journal: "her journal",
  notes: "her notes",
  companionState: "her sense of how things stand between you",
  openLoops: "unfinished matters",
} as const;

/** Where a turn of talk leaves its words beside that. */
const PLACES_OF_A_TURN = [
  "justNow",
  "wordForWord",
  "repliesRecord",
  "trainingExamples",
  "failover",
  "jobs",
  "research",
  "deckLog",
] as const satisfies readonly WordPlaceId[];

type ForgetStep = keyof typeof FORGET_STEPS | WordPlaceId;

const isOwnStep = (step: ForgetStep): step is keyof typeof FORGET_STEPS => step in FORGET_STEPS;
const nameOfStep = (step: ForgetStep): string =>
  isOwnStep(step) ? FORGET_STEPS[step] : WORD_PLACES[step].name;

/** One "forget that last message". */
interface ForgetUnderWay {
  /** When he said it; unknown for one that was saved before this was kept with it. */
  readonly since: string | undefined;
  /** When he asked (ms): what was said after that is no part of it. */
  readonly until: number;
  /** Its words, while it is known by nothing else and until they are erased in another way. */
  said: string;
  /** Digests of what other stores make of its words (`marksOfMessage`). */
  readonly marks: readonly string[];
  /** What is left to do; each step may be done again after it threw. */
  readonly steps: Map<ForgetStep, () => Promise<void>>;
  /** How many of her notes went. */
  notes: number;
  /** The last run left it, and he has not asked for it in this one. */
  takenUp?: boolean;
}

/** What is kept beside a conversation for each "forget that last message" that is not finished. */
export interface ForgetState {
  /** The latest save did not reach the disk, which still has what was there before. */
  saveFailed: boolean;
  /** Each one with a step left. */
  forgets: ForgetUnderWay[];
  /** The last one, while he was told that it is not finished: asking again takes no other. */
  lastForget: ForgetUnderWay | null;
  /** Those, kept for the next start. */
  readonly forgetsLeft: ForgetsLeft;
  /** Those being read. */
  takingUp: Promise<void> | null;
  /** One round of finishing them after the other. */
  forgetting: Promise<void>;
  /** Finishes an erase, or a forget, that a busy file held up. */
  readonly saveRetry: RetryWhenFree;
}

/** Where each exchange of `history` came from; one with no record of its own has the session's marks. */
export function exchangeTaintsOf(
  brain: BrainTurnRuntime,
  history: readonly ChatHistoryItem[],
): TurnTaintProvenance[] {
  const totalExchanges = splitHistoryExchanges(history).exchanges.length;
  return brain.exchangeTaints.length === totalExchanges
    ? brain.exchangeTaints
    : Array.from({ length: totalExchanges }, (_, idx) => {
        const existing = brain.exchangeTaints[idx];
        if (existing) return existing;
        return {
          outsideText: brain.readOutsideText,
          externalOutsideText: brain.externalOutsideText,
          visualTaint: brain.visualTaint !== null,
          ...(brain.visualTaint?.source ? { visualTaintSource: brain.visualTaint.source } : {}),
        };
      });
}

/**
 * A turn that was cut off leaves in the conversation what had been said in it. Its exchanges are
 * marked with when it began, and as a job's where it was one, as those of a finished turn are.
 */
export function markCutOffExchanges(
  brain: BrainTurnRuntime,
  turn: { readonly exchangesBefore: number; readonly beganMs: number; readonly isJob: boolean },
): void {
  // It was finished, and has its marks.
  if (brain.exchangeTaints.length > turn.exchangesBefore) return;
  const taints = exchangeTaintsOf(brain, brain.deps.engine.getHistory());
  const began = new Date(turn.beganMs).toISOString();
  brain.exchangeTaints = taints.map((taint, index) =>
    index < turn.exchangesBefore || taint.began !== undefined
      ? taint
      : { ...taint, began, ...(turn.isJob ? { job: true } : {}) },
  );
}

/** Which of these exchanges is the first that came between the two times; -1 for none. */
export function firstExchangeSince(
  taints: readonly TurnTaintProvenance[],
  since: string,
  until: number,
): number {
  return taints.findIndex(({ began }) => {
    const at = Date.parse(began ?? "");
    return at >= Date.parse(since) && at <= until;
  });
}

/** His last message in the conversation, with which of its exchanges it is. */
function hisLastExchange(
  brain: BrainTurnRuntime,
  history: readonly ChatHistoryItem[],
): { index: number; text: string; words: string; began?: string } | null {
  const taints = exchangeTaintsOf(brain, history);
  const last = brain.lastTurnRecord?.startedAtIso;
  const known = last === undefined ? -1 : taints.findIndex((taint) => taint.began === last);
  let index = splitHistoryExchanges(history).exchanges.length;
  for (let at = history.length - 1; at >= 0; at -= 1) {
    const item = history[at];
    if (item?.type !== "user") continue;
    index -= 1;
    const { compactedSummary, ownChars, began, job } = taints[index] ?? {};
    const isHis =
      !job && (began !== undefined || !(compactedSummary || item.text.startsWith(EVENT_MARK)));
    if (known === -1 ? !isHis : index !== known) continue;
    const words = ownerWordsIn(item.text, ownChars);
    return { index, text: item.text, words, ...(began ? { began } : {}) };
  }
  return null;
}

/** Digests of what her sense of him and the unfinished matters keep of a message. */
function marksOfMessage(message: string): string[] {
  const made = [extractOpenLoopCandidate(message) ?? "", ...companionSlotsOf(message)];
  return [...new Set(made.filter(Boolean).map(markOf))];
}

/** Whether a store kept `kept` for this message of his: a long one is cut, a mark can follow it. */
function sameMessage(kept: string, message: string): boolean {
  const said = withoutSecrets(message).trim();
  const words = kept.trim();
  if (words === said || words.startsWith(`${said}\n`)) return true;
  const start = words.slice(0, SURELY_THE_SAME);
  return start.length === SURELY_THE_SAME && said.startsWith(start);
}
const SURELY_THE_SAME = 200;

/** Lets go of the last turn: his words in it, her reply, and what her tools were given and found. */
export function letGoOfLastTurn(brain: BrainTurnRuntime): void {
  brain.lastTurnOwnWords = null;
  brain.requestOwnWords = "";
  brain.lastTurnRecord = null;
  brain.saidBefore = undefined;
  brain.replyText = "";
  brain.turnTools = [];
  brain.tracedCalls = [];
  brain.pendingOffer = null;
  brain.turnAsk = null;
  brain.cutCall = null;
  brain.inFlight = null;
  brain.lastStanceEvaluation = null;
  brain.lastChaperoneEvaluation = null;
  brain.lastTurnReceipts = [];
  letGoOfTools(brain);
  brain.deps.engine.eraseFromTaskContext?.(() => true);
}

/** Lets go of the tools of the last turn: each has what that turn was given at hand. */
export function letGoOfTools(brain: BrainTurnRuntime): void {
  brain.uncataloguedTools = null;
  brain.deferredCatalog.forgetTools();
}

/** Lets go of what waits its turn to be told. What he said himself is left. */
export function dropUntold(brain: BrainTurnRuntime, goes: (event: QueuedMessage) => boolean): void {
  brain.backlog = brain.backlog.filter((waiting) => !(waiting.event && goes(waiting)));
}

/**
 * Removes the latest user turn and its reply from everywhere they are kept, with the notes she
 * made since. A step that meets a busy file is finished as soon as it is free, whatever is said
 * meanwhile, and `waiting` names it. Asking again before anything more was said finishes that one
 * and never takes the message before it.
 */
export function forgetLastTurn(
  brain: BrainTurnRuntime,
  state: ForgetState,
): Promise<ForgotLastTurn> {
  const since = Date.parse(brain.lastTurnRecord?.startedAtIso ?? "");
  // First, as stopping her ends the turn of a job it began, which would then report what it had.
  if (since) brain.deps.wordPlaces?.stopWork({ ...EVERYTHING, since }, PLACES_OF_A_TURN);
  // Held till it is done: something that waits to be told would begin a turn meanwhile.
  const held = brain.hold();
  const forget = async (): Promise<ForgotLastTurn> => {
    await held;
    return forgetLastTurnNow(brain, state);
  };
  const dreamer = brain.deps.memoryDreamer?.();
  return (dreamer ? dreamer.whileStill(forget) : forget()).finally(() => brain.release());
}

async function forgetLastTurnNow(
  brain: BrainTurnRuntime,
  state: ForgetState,
): Promise<ForgotLastTurn> {
  // The last run left it and it is done: what he asks for now is another message.
  if (state.lastForget?.takenUp && state.lastForget.steps.size === 0) state.lastForget = null;
  await brain.loadSavedConversationOnce();
  const record = brain.lastTurnRecord;
  const asked = state.lastForget;
  if (asked && record === null) {
    asked.takenUp = false;
    await finishForgets(brain, state).catch(() => undefined);
    const { since } = asked;
    const waiting = waitingFor(asked);
    if (waiting.length === 0) state.lastForget = null;
    return {
      removed: false,
      userText: null,
      forgottenMemories: 0,
      waiting,
      ...(waiting.length > 0 && !state.forgetsLeft.goesOnWith(since) ? { endsWithHer: true } : {}),
    };
  }
  const history = brain.deps.engine.getHistory();
  const exchange = hisLastExchange(brain, history);
  const unfinished = record?.unfinished === true;
  // A message whose turn was not finished may not have come into the conversation: the last one
  // there is then the one before it.
  const inHistory =
    exchange !== null &&
    (record === null ||
      exchange.began === record.startedAtIso ||
      (exchange.began === undefined &&
        (!unfinished || ownCharsIn(exchange.text, record.userText) !== undefined)));
  if (!exchange && !record) return { removed: false, userText: null, forgottenMemories: 0 };
  const userText = record?.userText ?? exchange?.words ?? "";
  // One from before `began` was kept with it is known by its words only.
  const since = record?.startedAtIso ?? exchange?.began;
  // Found before anything is changed: while her records can't be read, nothing is.
  const { archive } = brain.deps;
  const newest = archive?.newest() ?? null;
  const isIt = (turn: { at: string; said: string }): boolean =>
    since === undefined
      ? sameMessage(turn.said, userText)
      : Date.parse(turn.at) >= Date.parse(since);
  const archived = newest?.turn && isIt(newest.turn) ? newest : null;
  const taints = exchangeTaintsOf(brain, history);
  // Where it is not in the conversation itself, what a job of hers that it began said there is.
  const from = inHistory
    ? exchange.index
    : since === undefined
      ? -1
      : firstExchangeSince(taints, since, Date.now());
  if (from !== -1) {
    const { leading, exchanges } = splitHistoryExchanges(history);
    brain.exchangeTaints = taints.slice(0, from);
    brain.deps.engine.setHistory([...leading, ...exchanges.slice(0, from).flat()]);
    brain.turnsBegun += 1;
  }
  const taken = brain.lastTurnOwnWords;
  if (taken) {
    brain.ownerWordsThisConversation = brain.ownerWordsThisConversation.filter(
      (entry) => entry !== taken,
    );
    const isLeft = (key: string): boolean =>
      brain.ownerWordsThisConversation.some(({ words }) => addressKeysIn(words).includes(key));
    for (const key of addressKeysIn(taken.words)) if (!isLeft(key)) brain.knownAddresses.delete(key);
  }
  if (since !== undefined) {
    brain.shadowIfc.forgetLastMessage(taken?.words ?? "", Date.parse(since));
  }
  letGoOfLastTurn(brain);
  dropUntold(
    brain,
    ({ askedAtMs }) =>
      since !== undefined && askedAtMs !== undefined && askedAtMs >= Date.parse(since),
  );
  brain.sessionReadReceipts = brain.sessionReadReceipts.filter(
    ({ recordedAtIso }) => since === undefined || Date.parse(recordedAtIso) < Date.parse(since),
  );

  const forget: ForgetUnderWay = {
    since,
    until: Date.now(),
    said: since === undefined ? userText : "",
    marks: unfinished ? [] : marksOfMessage(userText),
    steps: new Map(),
    notes: 0,
  };
  addForgetSteps(brain, state, forget, {
    inHistory: from !== -1,
    // With what a job of hers said since, which is no message of his.
    takeOutArchived:
      archived &&
      (() =>
        archive && since !== undefined
          ? archive.removeBetween(Date.parse(since), forget.until)
          : archived.remove()),
    // As it was before the message; where that is not known any more, without what came of it.
    rollBackTo: record !== null && !unfinished ? record.turnId : null,
  });
  state.forgets.push(forget);
  await finishForgets(brain, state).catch(() => state.saveRetry.schedule());
  const waiting = waitingFor(forget);
  state.lastForget = waiting.length > 0 ? forget : null;
  const kept = since === undefined ? [] : await keptSince(brain, Date.parse(since));
  return {
    removed: true,
    userText,
    forgottenMemories: forget.notes,
    ...(kept.length > 0 ? { kept } : {}),
    ...(waiting.length > 0 ? { waiting } : {}),
    ...(waiting.length > 0 && !state.forgetsLeft.goesOnWith(since) ? { endsWithHer: true } : {}),
  };
}

/** What was added since then and stays, in plain words. */
async function keptSince(brain: BrainTurnRuntime, sinceMs: number): Promise<string[]> {
  const { memory, wordPlaces } = brain.deps;
  const typed = memory
    .all()
    .some((note) => note.source === "user-edited" && Date.parse(note.updatedAt) >= sinceMs);
  return [
    ...(typed ? ["what you wrote into her notes yourself"] : []),
    ...((await wordPlaces?.keptSince(sinceMs)) ?? []),
  ];
}

/** Everything that forgetting this message comes to. */
function addForgetSteps(
  brain: BrainTurnRuntime,
  state: ForgetState,
  forget: ForgetUnderWay,
  known: {
    readonly inHistory: boolean;
    readonly takeOutArchived: (() => Promise<unknown>) | null;
    /** The turn whose changes are the last ones, so that they can be undone. */
    readonly rollBackTo: string | null;
  },
): void {
  const { since, until, steps } = forget;
  const { learner, memory, recall, companionState, openLoops, wordPlaces } = brain.deps;
  if (known.inHistory) {
    steps.set("conversation", async () => {
      await brain.saveHistory();
      if (state.saveFailed) {
        throw new Error("The saved conversation is in use by another program.");
      }
    });
  }
  const { takeOutArchived, rollBackTo } = known;
  if (takeOutArchived) steps.set("exchanges", async () => void (await takeOutArchived()));
  if (learner) {
    // Found once: a second try must not go on to an earlier message with the same words.
    let at: string | null = null;
    const isTheTurn = (turn: JournalTurn, i: number, turns: readonly JournalTurn[]): boolean => {
      if (since !== undefined) {
        return Date.parse(turn.at) >= Date.parse(since) && Date.parse(turn.at) <= until;
      }
      const isIt = ({ said }: JournalTurn): boolean => sameMessage(said, forget.said);
      if (at === null && i === turns.findLastIndex(isIt)) at = turn.at;
      return turn.at === at;
    };
    steps.set("journal", () => learner.forgetTurns(isTheTurn));
  }
  if (since !== undefined) {
    // After the journal: a write-up under way has ended by then, and saves nothing more.
    steps.set("notes", async () => {
      const dropped = await memory.forgetCreatedSince(since, until);
      forget.notes += dropped.length;
      recall?.drop(dropped);
    });
  }
  if (rollBackTo !== null || forget.marks.length > 0) {
    const isMadeOfIt = (text: string): boolean => forget.marks.includes(markOf(text));
    steps.set("companionState", async () => {
      if (rollBackTo !== null && (await companionState?.rollbackLastTurn(rollBackTo))) return;
      await companionState?.forgetSlots(isMadeOfIt, until);
    });
    steps.set("openLoops", async () => {
      if (rollBackTo !== null && (await openLoops?.rollbackLastTurn(rollBackTo))) return;
      await openLoops?.words.drop({ holds: isMadeOfIt, holdsTool: () => false, until });
    });
  }
  if (!wordPlaces) return;
  const erased: Erased =
    since !== undefined
      ? { ...EVERYTHING, since: Date.parse(since), until }
      : { holds: (text) => sameMessage(text, forget.said), holdsTool: () => false, until };
  // What his other devices said is told apart from this message by its time alone.
  for (const place of [
    ...PLACES_OF_A_TURN,
    ...(since === undefined ? [] : (["otherDevices"] as const)),
  ]) {
    steps.set(place, () => wordPlaces.empty(place, erased));
  }
}

/** What of it still waits for a busy file, in plain words. */
function waitingFor(forget: ForgetUnderWay): string[] {
  return [...new Set([...forget.steps.keys()].map(nameOfStep))];
}

/** Does what is left of each "forget that last message"; throws while a file is still busy. */
export function finishForgets(brain: BrainTurnRuntime, state: ForgetState): Promise<void> {
  const round = async (): Promise<void> => {
    let last: unknown = null;
    const attempt = async (what: string, work: () => Promise<void>): Promise<boolean> => {
      try {
        await work();
        return true;
      } catch (error) {
        console.warn(`[brain] the last message could not be forgotten yet (${what}):`, error);
        last = error;
        return false;
      }
    };
    const isRead = await attempt("what was left of it", () => takeUpForgetsLeft(brain, state));
    // First: she may be closed in the middle of it.
    if (isRead) await keepForgetsLeft(state).catch(() => undefined);
    for (const { steps } of state.forgets) {
      for (const [step, work] of steps) {
        if (await attempt(nameOfStep(step), work)) steps.delete(step);
      }
    }
    state.forgets = state.forgets.filter(({ steps }) => steps.size > 0);
    if (isRead) await attempt("a note of what is left", () => keepForgetsLeft(state));
    if (last !== null) throw last;
  };
  state.forgetting = state.forgetting.catch(() => undefined).then(round);
  return state.forgetting;
}

/** Steps that find what came of a message by what they make of its words. */
const BY_ITS_WORDS: readonly ForgetStep[] = ["companionState", "openLoops"];

/** Notes what is left for the next start, in case she closes before the files are free. */
function keepForgetsLeft({ forgets, forgetsLeft }: ForgetState): Promise<void> {
  return forgetsLeft.keep(
    forgets.flatMap(({ since, until, marks, steps }) => {
      // Known by its words alone, it could be taken for an earlier one with the same words.
      if (since === undefined) return [];
      const byWords = marks.length > 0 && BY_ITS_WORDS.some((step) => steps.has(step));
      return [
        { since, until, left: [...steps.keys()], ...(byWords ? { marks: [...marks] } : {}) },
      ];
    }),
  );
}

/** Goes on with what the last run left; throws while it can't be read. */
export function takeUpForgetsLeft(brain: BrainTurnRuntime, state: ForgetState): Promise<void> {
  state.takingUp ??= addForgetsLeft(brain, state).finally(() => {
    state.takingUp = null;
  });
  return state.takingUp;
}

async function addForgetsLeft(brain: BrainTurnRuntime, state: ForgetState): Promise<void> {
  const { archive } = brain.deps;
  for (const { since, until, marks = [], left } of await state.forgetsLeft.takeUp()) {
    const forget: ForgetUnderWay = {
      since,
      until,
      said: "",
      marks,
      steps: new Map(),
      notes: 0,
      takenUp: true,
    };
    addForgetSteps(brain, state, forget, {
      inHistory: true,
      takeOutArchived: archive ? () => archive.removeBetween(Date.parse(since), until) : null,
      rollBackTo: null,
    });
    for (const step of forget.steps.keys()) if (!left.includes(step)) forget.steps.delete(step);
    state.forgets.push(forget);
    // Until something new is said, asking again means this one.
    if (brain.lastTurnRecord === null) state.lastForget = forget;
  }
}

/**
 * At her start: goes on with a "forget that last message" that was not finished when she closed.
 * The conversation it is taken out of is read for that; otherwise nothing is.
 */
export async function finishForgetsLeft(
  brain: BrainTurnRuntime,
  state: ForgetState,
): Promise<void> {
  try {
    await takeUpForgetsLeft(brain, state);
  } catch {
    state.saveRetry.schedule();
  }
  if (state.forgets.length > 0) await brain.loadSavedConversationOnce();
}

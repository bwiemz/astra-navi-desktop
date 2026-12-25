import type { ChatHistoryItem } from "node-llama-cpp";
import type { ForgotLastTurn, HoldForWordsResult } from "../../shared/ipc.ts";
import { WORD_PLACES, type WordPlaceId } from "../../shared/wordPlaces.ts";
import { CLOCK_MARK } from "../clock.ts";
import { EARLIER_MARK, trimOldResults, withoutTails } from "../compaction.ts";
import { companionSlotsOf, RAPPORT_MARK } from "../companionState.ts";
import { CONTEXT_PULSE_MARK } from "../contextPulse.ts";
import { KeyUnavailableError } from "../encryptedStore.ts";
import { ownCharsIn, ownerWordsIn } from "../erasureHiddenNotes.ts";
import { INTERRUPTION_MARK } from "../interruptionRecord.ts";
import type { JournalTurn } from "../learner.ts";
import {
  isTransientSealedReadError,
  leftAfterErase,
  RetryWhenFree,
  type SealedDocument,
} from "../sealedFile.ts";
import { carriesFiles, ownerWordsOf } from "../memoryProvenance.ts";
import {
  consentRequiredMessage,
  OffMachineRefusedError,
  type ModelCallPurpose,
} from "../modelCallGate.ts";
import { offMachineConsentKey, type InferenceScope } from "../openaiBackend.ts";
import { extractOpenLoopCandidate } from "../openLoops.ts";
import { EVENT_MARK, FORM_MARK, NOTES_MARK } from "../persona.ts";
import { isQueueTaskId } from "../queueTaskId.ts";
import { CONVERSATION_SEQUENCE_SESSION } from "../riskRules.ts";
import { withoutSecrets } from "../secrets.ts";
import {
  formatPlainEnglishTaintLineage,
  type TaintLineageSnapshot,
} from "../shadowIfc.ts";
import { createInterruptionHold } from "../talkOverHold.ts";
import { historyWithMarksStubbed } from "../theseTwo/markedPrompt.ts";
import {
  CARRY_ON_CONFIRMATION,
  CARRY_ON_FAILED,
  type CarryOnSettled,
  carryOnTitle,
  matchesCarryOn,
  OFFER_LAPSE_MS,
} from "../turnBudget.ts";
import {
  eraseFromConversation,
  type LiveSurfacePreview,
  type OwnerWordsPurgeResult,
  erasedHolding,
} from "../erasureLiveSurfaces.ts";
import { markOf } from "../memory/madeOf.ts";
import { compileErasureTokenMatcher, savedTextMatches } from "../memory/policy.ts";
import { TONE_MARK } from "../voice/expressiveAudio.ts";
import { EVERYTHING, goes, textsIn, type Erased, type KeptWords } from "../wordsKept.ts";
import {
  ALREADY_DONE,
  isHistory,
  isLockedHistory,
  isNewerHistoryEnvelope,
  isProvenanceEnvelope,
  mergeTaint,
  offersNoTools,
  readLocalOnlyData,
  SAVED_HISTORY_ITEMS,
  splitHistoryExchanges,
  withoutUnsavedResults,
  wordsForRawChecks,
} from "./brainHelpers.ts";
import type { BrainTurnRuntime } from "./brainTurnRuntime.ts";
import { ForgetsLeft } from "./forgetsLeft.ts";
import type {
  ContextTaintExcisionResult,
  PersistedConversationEnvelope,
  QueuedMessage,
  TurnTaintProvenance,
} from "./brainTypes.ts";

/** Enforces off-machine model consent for a turn, escalation, summary, or side question. */
export async function authorizeBrainOffMachine(
  brain: BrainTurnRuntime,
  view: { provider: string; scope: InferenceScope; host?: string | null; label?: string },
  call: { signal?: AbortSignal; purpose?: ModelCallPurpose } = {},
): Promise<string> {
  if (view.scope === "local-gguf" || view.scope === "local-loopback") return "on this computer";
  if (call.signal !== undefined && brain.marksKeptHere.has(call.signal)) {
    brain.keepTurnOnThisPc(call.signal);
  }
  const consentKey = offMachineConsentKey(view);
  const current = brain.turnConsent;
  const turn =
    current !== null && call.signal !== undefined && call.signal === current.signal
      ? current
      : null;
  const known = turn?.targets.get(consentKey);
  if (known) return known;
  if (brain.offMachineConsentedTargets.has(consentKey)) {
    turn?.targets.set(consentKey, "this session");
    return "this session";
  }
  if (turn && turn.messageTarget === consentKey) {
    turn.targets.set(consentKey, "this message");
    return "this message";
  }
  if (!turn || brain.turnAway || brain.deps.canPromptOffMachineConsent === false) {
    throw new OffMachineRefusedError(
      turn
        ? consentRequiredMessage(view)
        : `${consentRequiredMessage(view)} Work that runs on its own (a summary, research, a side question) is sent only once that model is allowed for the session.`,
    );
  }
  const purpose = call.purpose ?? "turn";
  const decision = await brain.askUserDecision({
    title: "Send prompt to off-machine model?",
    detail: view.label ?? `${view.provider} (${view.host ?? view.scope})`,
    note:
      purpose === "turn"
        ? "This turn will send your prompt off this computer. Saved memories remain excluded by default."
        : "This turn will send what one of her tools read (a file, a page, a search) off this computer to be summarised. Saved memories remain excluded by default.",
    sensitive: false,
    rememberable: true,
    notRememberedForChat: true,
    risk: "high-impact",
  });
  if (decision === "deny") {
    throw new OffMachineRefusedError(
      `Off-machine inference denied for ${view.provider} (${view.host ?? view.scope}).`,
    );
  }
  if (decision === "allow-session") brain.grantOffMachineConsent(consentKey);
  const basis =
    decision === "allow-session" ? "asked, allowed for the session" : "asked, allowed once";
  if (brain.turnConsent === turn) turn.targets.set(consentKey, basis);
  return basis;
}

/** Returns live `ShadowIfcTracker` plain-English taint lineage metadata (`v6.1`). */
export function getBrainTaintLineageSnapshot(brain: BrainTurnRuntime): TaintLineageSnapshot {
  const base = brain.shadowIfc.getTaintLineageSnapshot();
  const visualActive =
    brain.visualTaint !== null || brain.deps.desktop?.sight?.isVisuallyTainted?.() === true;
  const isTainted = base.tainted || brain.readOutsideText || visualActive;
  if (!isTainted || base.entries.length > 0) {
    return { ...base, tainted: isTainted };
  }
  const fallbackEntries = [
    {
      id: "ifc-latch-fallback",
      tool: visualActive ? "look_at_screen" : "signal:outside_text",
      kind: (visualActive ? "visual" : "other") as "visual" | "other",
      sourceLabel: visualActive ? (brain.visualTaint?.source ?? "screen capture") : "outside_text",
      integrity: "untrusted_external" as const,
      confidentiality: (visualActive ? "private_local" : "public") as "private_local" | "public",
      turnIndex: base.currentTurn,
      turnsAgo: 0,
      recordedAtMs: Date.now(),
    },
  ];
  const formatted = formatPlainEnglishTaintLineage(fallbackEntries);
  return {
    ...base,
    tainted: true,
    entries: fallbackEntries,
    summary: formatted.summary,
    chipLabel: visualActive ? "Using screen info" : formatted.chipLabel,
  };
}

/** Issues a 1-click bounded single-target declassification (2m / 1 use) keeping session taint intact. */
export function issueBrainSingleTargetDeclassification(
  brain: BrainTurnRuntime,
  input: {
    permissionId?: string;
    toolName: string;
    target: string;
    ttlMs?: number;
  },
): {
  ok: boolean;
  grantId?: string;
  toolName?: string;
  normalizedTarget?: string;
  expiresAt?: number;
  maxInvocations?: 1;
  remainingInvocations?: 0 | 1;
  answeredPendingPermission?: boolean;
  sessionTaintIntact: true;
  error?: string;
} {
  if (!brain.capabilityGrants) {
    return {
      ok: false,
      sessionTaintIntact: true,
      error: "CapabilityGrantStore is unavailable in this session.",
    };
  }
  try {
    const grant = brain.capabilityGrants.issueSingleTargetDeclassification({
      taskId: brain.activeTaskId,
      principal: brain.principal,
      toolName: input.toolName,
      target: input.target,
      captainConfirmed: true,
      ...(input.ttlMs !== undefined ? { ttlMs: input.ttlMs } : {}),
      callerOrigin: "pc-local",
      away: brain.turnAway,
      handsOff: brain.deps.config.value.handsOff === true,
      home: brain.deps.environment.home,
      workspace: brain.deps.environment.workspace,
      ...(brain.deps.privateDirs ? { privateDirs: brain.deps.privateDirs } : {}),
    });
    let answeredPendingPermission = false;
    if (input.permissionId && brain.pendingPermissions.has(input.permissionId)) {
      brain.answerPermission(input.permissionId, "allow");
      // Answering the pending prompt IS the single permitted use: exhaust the grant immediately
      // so a second action on the same target must ask again instead of getting two approvals.
      brain.capabilityGrants.consume(grant.grantId);
      answeredPendingPermission = true;
    }
    return {
      ok: true,
      grantId: grant.grantId,
      toolName: grant.tools[0] ?? input.toolName,
      ...(grant.exactTarget ? { normalizedTarget: grant.exactTarget } : {}),
      expiresAt: grant.expiresAt,
      maxInvocations: 1,
      remainingInvocations: answeredPendingPermission ? 0 : 1,
      answeredPendingPermission,
      sessionTaintIntact: true,
    };
  } catch (error) {
    return {
      ok: false,
      sessionTaintIntact: true,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

/** Holds an active user-facing turn when the user starts talking over Astra (8B-1). */
export function holdBrainForWords(
  brain: BrainTurnRuntime,
  link?: AbortSignal,
): HoldForWordsResult {
  if (!brain.turnActive) return "none";
  if (isQueueTaskId(brain.activeTaskId)) return "none";
  if (!brain.answerIsHis) {
    brain.interrupt();
    return "interrupted";
  }
  if (brain.wordsHold) return "held";
  const message = brain.currentMessage;
  if (brain.turnBudget?.isStopped() || !message || offersNoTools(message)) return "none";
  if (brain.abort?.signal.aborted) return "none";
  const hold = createInterruptionHold(brain.deps.holdTimers);
  brain.wordsHold = hold;
  brain.denyAllPending("spoke-over");
  const budget = brain.turnBudget;
  budget?.pause();
  const linkClosed = (): void => void hold.settle("link-closed");
  hold.onSettled((end, ms) => {
    brain.wordsHold = null;
    brain.segmentHolds.push({ endedBy: end, ms });
    budget?.resume();
    brain.unlinkHoldSegment?.();
    brain.unlinkHoldSegment = null;
    link?.removeEventListener("abort", linkClosed);
    brain.deps.emit({ type: "hold", state: "settled", how: end });
  });
  brain.linkHoldToSegment(hold, brain.abort?.signal);
  try {
    if (hold.isHeld()) {
      link?.addEventListener("abort", linkClosed, { once: true });
      brain.deps.emit({ type: "hold", state: "held" });
    }
  } finally {
    if (link?.aborted) hold.settle("link-closed");
  }
  return "held";
}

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

/** His last message in the conversation, with where its exchange begins. */
function hisLastExchange(
  brain: BrainTurnRuntime,
  history: readonly ChatHistoryItem[],
): { at: number; index: number; text: string; words: string; began?: string } | null {
  const taints = exchangeTaintsOf(brain, history);
  const last = brain.lastTurnRecord?.startedAtIso;
  const known = last === undefined ? -1 : taints.findIndex((taint) => taint.began === last);
  let index = splitHistoryExchanges(history).exchanges.length;
  for (let at = history.length - 1; at >= 0; at -= 1) {
    const item = history[at];
    if (item?.type !== "user") continue;
    index -= 1;
    const { compactedSummary, ownChars, began } = taints[index] ?? {};
    const isHis = began !== undefined || !(compactedSummary || item.text.startsWith(EVENT_MARK));
    if (known === -1 ? !isHis : index !== known) continue;
    const words = ownerWordsIn(item.text, ownChars);
    return { at, index, text: item.text, words, ...(began ? { began } : {}) };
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

/**
 * Removes the latest user turn and its reply from everywhere they are kept, with the notes she
 * made since. A step that meets a busy file is finished as soon as it is free, whatever is said
 * meanwhile, and `waiting` names it. Asking again before anything more was said finishes that one
 * and never takes the message before it.
 */
export function forgetBrainLastTurn(brain: BrainTurnRuntime): Promise<ForgotLastTurn> {
  brain.interrupt();
  const forget = (): Promise<ForgotLastTurn> => forgetLastTurnNow(brain);
  const dreamer = brain.deps.memoryDreamer?.();
  return dreamer ? dreamer.whileStill(forget) : forget();
}

async function forgetLastTurnNow(brain: BrainTurnRuntime): Promise<ForgotLastTurn> {
  const state = getRecoveryState(brain);
  // The last run left it and it is done: what he asks for now is another message.
  if (state.lastForget?.takenUp && state.lastForget.steps.size === 0) state.lastForget = null;
  await brain.whenIdle();
  await brain.loadSavedConversationOnce();
  const record = brain.lastTurnRecord;
  const asked = state.lastForget;
  if (asked && record === null) {
    asked.takenUp = false;
    await finishForgets(brain).catch(() => undefined);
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
  const newest = unfinished ? null : (brain.deps.archive?.newest() ?? null);
  const isIt = (turn: { at: string; said: string }): boolean =>
    since === undefined
      ? sameMessage(turn.said, userText)
      : Date.parse(turn.at) >= Date.parse(since);
  const archived = newest?.turn && isIt(newest.turn) ? newest : null;
  if (inHistory) {
    const remaining = history.slice(0, exchange.at);
    brain.exchangeTaints = exchangeTaintsOf(brain, history).slice(0, exchange.index);
    brain.deps.engine.setHistory(remaining);
    brain.turnsBegun += 1;
  }
  const taken = brain.lastTurnOwnWords;
  if (taken) {
    brain.ownerWordsThisConversation = brain.ownerWordsThisConversation.filter(
      (entry) => entry !== taken,
    );
  }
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
  addForgetSteps(brain, forget, {
    inHistory,
    takeOutArchived: archived && (() => archived.remove()),
    // As it was before the message; where that is not known any more, without what came of it.
    rollBackTo: record !== null && !unfinished ? record.turnId : null,
  });
  state.forgets.push(forget);
  await finishForgets(brain).catch(() => state.saveRetry.schedule());
  const waiting = waitingFor(forget);
  state.lastForget = waiting.length > 0 ? forget : null;
  const kept = since === undefined ? [] : await brain.deps.wordPlaces?.keptSince(Date.parse(since));
  return {
    removed: true,
    userText,
    forgottenMemories: forget.notes,
    ...(kept?.length ? { kept } : {}),
    ...(waiting.length > 0 ? { waiting } : {}),
    ...(waiting.length > 0 && !state.forgetsLeft.goesOnWith(since) ? { endsWithHer: true } : {}),
  };
}

/** Everything that forgetting this message comes to. */
function addForgetSteps(
  brain: BrainTurnRuntime,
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
      if (getRecoveryState(brain).saveFailed) {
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
function finishForgets(brain: BrainTurnRuntime): Promise<void> {
  const state = getRecoveryState(brain);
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
    const isRead = await attempt("what was left of it", () => takeUpForgetsLeft(brain));
    for (const { steps } of state.forgets) {
      for (const [step, work] of steps) {
        if (await attempt(nameOfStep(step), work)) steps.delete(step);
      }
    }
    state.forgets = state.forgets.filter(({ steps }) => steps.size > 0);
    if (isRead) await attempt("a note of what is left", () => keepForgetsLeft(brain));
    if (last !== null) throw last;
  };
  state.forgetting = state.forgetting.catch(() => undefined).then(round);
  return state.forgetting;
}

/** Steps that find what came of a message by what they make of its words. */
const BY_ITS_WORDS: readonly ForgetStep[] = ["companionState", "openLoops"];

/** Notes what is left for the next start, in case she closes before the files are free. */
function keepForgetsLeft(brain: BrainTurnRuntime): Promise<void> {
  const { forgets, forgetsLeft } = getRecoveryState(brain);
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
function takeUpForgetsLeft(brain: BrainTurnRuntime): Promise<void> {
  const state = getRecoveryState(brain);
  state.takingUp ??= addForgetsLeft(brain, state).finally(() => {
    state.takingUp = null;
  });
  return state.takingUp;
}

async function addForgetsLeft(brain: BrainTurnRuntime, state: HistoryRecoveryState): Promise<void> {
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
    addForgetSteps(brain, forget, {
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
export async function finishBrainForgetsLeft(brain: BrainTurnRuntime): Promise<void> {
  const state = getRecoveryState(brain);
  try {
    await takeUpForgetsLeft(brain);
  } catch {
    state.saveRetry.schedule();
  }
  if (state.forgets.length > 0) await brain.loadSavedConversationOnce();
}

/** Excision-backed context taint reset (`T-1`). */
export async function clearBrainContextTaintWithExcision(
  brain: BrainTurnRuntime,
): Promise<ContextTaintExcisionResult> {
  brain.interrupt();
  await brain.whenIdle();
  brain.savedTasks.clear();
  brain.makingRoom?.abort();
  await brain.loadSavedConversationOnce();

  const hadOutsideText = brain.readOutsideText;
  const hadVisualTaint =
    brain.visualTaint !== null || brain.deps.desktop?.sight?.isVisuallyTainted?.() === true;
  const history = brain.deps.engine.getHistory();
  const { leading, exchanges } = splitHistoryExchanges(history);

  const aligned = brain.exchangeTaints.length === exchanges.length;
  const keptItems: ChatHistoryItem[] = [];
  const keptTaints: TurnTaintProvenance[] = [];
  let excisedExchanges = 0;
  let hadCompactionSummaryExcised = false;

  for (let i = 0; i < exchanges.length; i += 1) {
    const exchange = exchanges[i];
    if (!exchange) continue;
    const prov = aligned ? brain.exchangeTaints[i] : undefined;
    const firstUser = exchange[0];
    const isSummaryExchange =
      prov?.compactedSummary === true ||
      (firstUser?.type === "user" &&
        typeof firstUser.text === "string" &&
        firstUser.text.trimStart().startsWith(EARLIER_MARK));
    const isTainted =
      !aligned ||
      !prov ||
      prov.outsideText ||
      prov.visualTaint ||
      (isSummaryExchange && (hadOutsideText || hadVisualTaint));

    if (isTainted) {
      excisedExchanges += 1;
      if (isSummaryExchange) hadCompactionSummaryExcised = true;
    } else {
      keptItems.push(...exchange);
      keptTaints.push({ ...prov });
    }
  }

  brain.deps.engine.setHistory([...leading, ...keptItems]);
  brain.deps.engine.refresh?.();
  brain.exchangeTaints = keptTaints;
  brain.toldAsleep = [];
  brain.turnsBegun += 1;
  brain.notesGiven.clear();
  brain.allowedForChat.clear();
  if (excisedExchanges > 0) {
    brain.knownAddresses.clear();
  }
  brain.usedMcpOfLate.length = 0;
  brain.pickedMcpLastTurn = [];
  brain.saidBefore = undefined;
  brain.ownerWordsThisConversation = [];
  brain.lastTurnOwnWords = null;
  if (keptTaints.length === 0) {
    brain.sequenceGuard.clear(CONVERSATION_SEQUENCE_SESSION);
    brain.shadowIfc.clear();
  }
  brain.deps.desktop?.sight?.resetVisualTaint?.();

  await brain.saveHistory();

  brain.readOutsideText = false;
  brain.externalOutsideText = false;
  brain.nonPulseOutsideText = false;
  brain.contextPulseTaint = false;
  brain.mcpTaint = false;
  brain.visualTaint = null;
  brain.approvalBudget.resetEpisode({ source: "trusted_owner_reset" });
  brain.lastEmittedBudgetTripGen = brain.approvalBudget.snapshot().tripGeneration;

  return {
    cleared: true,
    excisedExchanges,
    keptExchanges: keptTaints.length,
    hadOutsideText,
    hadVisualTaint,
    hadCompactionSummaryExcised,
  };
}

/**
 * Resets conversation state while leaving long-term memory untouched. With `forgetSaved` the
 * saved conversation is written over even when it could not be read, and copies of it that were
 * kept aside go too; it throws while the file is in use, and is written over once it is free.
 */
export async function resetBrainNewConversation(
  brain: BrainTurnRuntime,
  options: { keepLoaded?: boolean; forgetSaved?: boolean } = {},
): Promise<void> {
  brain.interrupt();
  await brain.whenIdle();
  brain.savedTasks.clear();
  brain.saveOfferPending = false;
  brain.turnsBegun += 1;
  brain.makingRoom?.abort();
  brain.turnsSinceTool = 99;
  brain.allowedForChat.clear();
  brain.offMachineConsentedTargets.clear();
  brain.deps.onOffMachineConsentCleared?.();
  brain.knownAddresses.clear();
  brain.notesGiven.clear();
  brain.toolsOfLate.length = 0;
  brain.pinnedBuiltinOrder.length = 0;
  brain.pinnedBuiltinSet.clear();
  brain.usedMcpOfLate.length = 0;
  brain.pickedMcpLastTurn = [];
  brain.exchangeTaints = [];
  brain.toldAsleep = [];
  brain.saidBefore = undefined;
  brain.ownerWordsThisConversation = [];
  brain.lastTurnOwnWords = null;
  brain.lastTurnRecord = null;
  brain.pendingOffer = null;
  brain.turnAsk = null;
  brain.clock.reset();
  brain.deps.screen?.reset();
  brain.sequenceGuard.clear(CONVERSATION_SEQUENCE_SESSION);
  brain.shadowIfc.clear();
  brain.approvalBudget.resetEpisode({ source: "trusted_owner_reset" });
  brain.lastEmittedBudgetTripGen = brain.approvalBudget.snapshot().tripGeneration;
  brain.evidenceStancePolicy.clear();
  brain.sessionReadReceipts = [];
  brain.lastStanceEvaluation = null;
  brain.lastChaperoneEvaluation = null;
  brain.lastTtcDecision = null;
  brain.lastTurnEntropyMean = null;
  brain.lastTurnUncertaintyScore = null;
  brain.lastTurnUncertaintySpike = false;
  brain.lastTurnInferenceTelemetry = null;
  if (brain.deps.mcp && brain.deps.mcp.sequenceGuard !== brain.sequenceGuard) {
    brain.deps.mcp.sequenceGuard.clear();
  }
  brain.revokeAllSessionGrants();
  brain.deps.desktop?.sight?.resetVisualTaint?.();
  brain.readOutsideText = false;
  brain.externalOutsideText = false;
  brain.nonPulseOutsideText = false;
  brain.visualTaint = null;
  brain.turnReadLocalOnly = false;
  brain.sessionReadLocalOnly = false;
  brain.sessionReadUntrustedLocalOnly = false;
  brain.lanOwnerHandoffBlocked = false;
  brain.nonPulseLanHandoffBlocked = false;
  brain.audioTaint = false;
  brain.contextPulseTaint = false;
  brain.mcpTaint = false;
  brain.exclusionPolicyHit = false;
  brain.sessionLocalOnlySources.clear();
  brain.deps.engine.clearSessionLocalOnly?.();
  brain.instructionsDirty = false;
  brain.conversationsStarted += 1;
  markReplaceAfterTransient(brain, brain.conversationsStarted);
  const recState = getRecoveryState(brain);
  recState.pendingErasures = [];
  recState.historyMutationVersion += 1;
  brain.savedConversationLoad = Promise.resolve();
  brain.deps.engine.setHistory([]);
  if (options.keepLoaded) brain.deps.engine.renew();
  else await brain.deps.engine.unload();
  if (options.forgetSaved) {
    recState.forgetSaved = true;
    for (const forget of recState.forgets) forget.said = "";
    recState.lastForget = null;
  }
  await saveBrainHistory(brain, { replaceAfterTransient: true });
  if (options.forgetSaved) await finishForgets(brain).catch(() => recState.saveRetry.schedule());
  if (options.forgetSaved && recState.forgetSaved) {
    recState.saveRetry.schedule();
    throw new Error("The saved conversation is in use by another program.");
  }
}

/** Handles the user's "carry on" reply to a budget-stopped background continuation offer. */
export async function takeUpBrainCarryOnOffer(
  brain: BrainTurnRuntime,
  message: QueuedMessage,
  dryRun: boolean,
): Promise<boolean> {
  if (
    message.event ||
    message.correction ||
    message.away ||
    isQueueTaskId(message.taskId) ||
    message.overReadOut === true
  ) {
    return false;
  }
  const offer = brain.pendingOffer;
  brain.pendingOffer = null;
  if (
    offer === null ||
    (message.seq ?? 0) <= offer.after ||
    dryRun ||
    brain.offerClock() - offer.endedAt > OFFER_LAPSE_MS ||
    !matchesCarryOn(ownerWordsOf(wordsForRawChecks(message.text, message)), brain.herName()) ||
    carriesFiles(wordsForRawChecks(message.text, message))
  ) {
    return false;
  }
  const taint = mergeTaint(offer.taint, brain.taintSnapshot());
  const title = carryOnTitle(offer.words);
  const job: { id: string | null; settled: boolean } = { id: null, settled: false };
  const onSettled = (outcome: CarryOnSettled): void => {
    job.settled = true;
    if (job.id !== null) brain.continuations.delete(job.id);
    brain.reportContinuation(title, taint, outcome);
  };
  let started: { id: string; title: string } | null = null;
  try {
    started =
      (await brain.deps.continueInBackground?.start(
        {
          words: offer.words,
          task: `${offer.words}${ALREADY_DONE}${offer.done}\n\nCarry on from there. Do not redo a change that already went through.`,
        },
        onSettled,
      )) ?? null;
  } catch (error) {
    console.warn("[brain] could not start the background job:", error);
  }
  if (started !== null) {
    job.id = started.id;
    if (!job.settled) {
      brain.continuations.set(started.id, { ownerWords: offer.words, taint });
    }
  }
  brain.openReply();
  brain.moodStream.push(started !== null ? CARRY_ON_CONFIRMATION : CARRY_ON_FAILED);
  brain.moodStream.flush();
  return true;
}

type ParsedHistoryLoad = {
  items: ChatHistoryItem[];
  localOnly: boolean;
  lanOwnerHandoffBlocked?: boolean;
  turnTaints: TurnTaintProvenance[] | null;
  transientReadFailed?: boolean;
};

/** An erase the saved conversation was too busy for. */
interface PendingConversationErasure {
  readonly tokens: readonly string[];
  /** When he asked for it: what he says after that is no part of it. */
  readonly askedAtMs: number;
  /** The owner's words in what it took out of the saved conversation, once that could be read. */
  readonly erasedTexts: string[];
}

interface HistoryRecoveryState {
  recoveredGeneration: number;
  replaceAfterTransientGeneration: number | null;
  /** The saved conversation being taken into hers (`joinSavedConversation`). */
  joining: { readonly generation: number; readonly done: Promise<boolean> } | null;
  /** It could not be taken in when it was asked for: what was said since comes after it. */
  joinHeldUp: boolean;
  historyMutationVersion: number;
  pendingErasures: PendingConversationErasure[];
  /** He asked for the conversation to be forgotten: the next save writes over whatever is there. */
  forgetSaved: boolean;
  /** The latest save did not reach the disk, which still has what was there before. */
  saveFailed: boolean;
  /** Each "forget that last message" with a step left. */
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
  saveRetry: RetryWhenFree;
}

const recoveryStates = new WeakMap<BrainTurnRuntime, HistoryRecoveryState>();

function getRecoveryState(brain: BrainTurnRuntime): HistoryRecoveryState {
  let state = recoveryStates.get(brain);
  if (!state) {
    state = {
      recoveredGeneration: -1,
      replaceAfterTransientGeneration: null,
      joining: null,
      joinHeldUp: false,
      historyMutationVersion: 0,
      pendingErasures: [],
      forgetSaved: false,
      saveFailed: false,
      forgets: [],
      lastForget: null,
      forgetsLeft: new ForgetsLeft(brain.deps.historyFile, brain.deps.encryptedStore),
      takingUp: null,
      forgetting: Promise.resolve(),
      saveRetry: new RetryWhenFree(async () => {
        if (brain.disposed) return;
        await finishForgets(brain);
        if (stillToFinish(brain)) await saveBrainHistory(brain);
        if (stillToFinish(brain)) throw new Error("The saved conversation is still in use.");
      }),
    };
    recoveryStates.set(brain, state);
  }
  return state;
}

/** Whether a save, a forget or an erase still waits for the saved conversation to be free. */
function stillToFinish(brain: BrainTurnRuntime): boolean {
  const { saveFailed, forgetSaved, pendingErasures, forgets } = getRecoveryState(brain);
  return saveFailed || forgetSaved || pendingErasures.length > 0 || forgets.length > 0;
}

/** Monotonic version incremented whenever recovered disk history or erasure mutates live history. */
export function getBrainHistoryMutationVersion(brain: BrainTurnRuntime): number {
  return getRecoveryState(brain).historyMutationVersion;
}

/** At her stop: waits for the saves asked for, and tries once more what a busy file held up. */
export async function finishBrainSaves(brain: BrainTurnRuntime): Promise<void> {
  await brain.saveChain.catch(() => undefined);
  getRecoveryState(brain).saveRetry.stop();
  await finishForgets(brain).catch(() => undefined);
  if (stillToFinish(brain)) await saveBrainHistory(brain);
}

/** Stops her and starts no turn until `release`. Resolves once what she had to save is written. */
export async function holdBrain(brain: BrainTurnRuntime, closing: boolean): Promise<void> {
  // A second hold stops nothing: what waits in line by then was sent after the first.
  const first = !brain.held;
  brain.holds += 1;
  if (closing) brain.closing = true;
  if (first || closing) {
    brain.makingRoom?.abort();
    brain.interrupt();
  }
  await brain.whenIdle();
  await brain.costAudit?.flush().catch(() => undefined);
  await brain.saveChain.catch(() => undefined);
  const { causalGround } = brain.deps;
  const ground = typeof causalGround === "function" ? causalGround() : causalGround;
  await ground?.flushPersistence?.().catch(() => undefined);
}

/** Waits for any in-flight history save (including transient-lock recovery) to settle. */
export async function waitForBrainPendingSave(brain: BrainTurnRuntime): Promise<void> {
  await brain.saveChain.catch(() => undefined);
}

function markReplaceAfterTransient(brain: BrainTurnRuntime, generation: number): void {
  getRecoveryState(brain).replaceAfterTransientGeneration = generation;
}

const HISTORY_TRIM_MARKS = [
  NOTES_MARK,
  INTERRUPTION_MARK,
  FORM_MARK,
  RAPPORT_MARK,
  TONE_MARK,
  CONTEXT_PULSE_MARK,
] as const;

function parseDiskHistoryText(text: string, historyDoc: SealedDocument): ParsedHistoryLoad {
  const parsed: unknown = JSON.parse(text);
  if (isNewerHistoryEnvelope(parsed)) {
    historyDoc.keepAsideOnNextWrite();
    console.warn("[brain] the saved conversation is from a newer version; starting fresh.");
    const locked = parsed["localOnly"] === true;
    return { items: [], localOnly: locked, lanOwnerHandoffBlocked: locked, turnTaints: [] };
  }
  if (isProvenanceEnvelope(parsed)) {
    return {
      items: parsed.items,
      localOnly: parsed.localOnly,
      ...(parsed.lanOwnerHandoffBlocked !== undefined
        ? { lanOwnerHandoffBlocked: parsed.lanOwnerHandoffBlocked }
        : {}),
      turnTaints: parsed.turnTaints,
    };
  }
  if (isHistory(parsed)) return { items: parsed, localOnly: false, turnTaints: null };
  if (isLockedHistory(parsed)) {
    return { items: parsed.items, localOnly: true, lanOwnerHandoffBlocked: true, turnTaints: null };
  }
  historyDoc.keepAsideOnNextWrite();
  console.warn("[brain] the saved conversation is not in a usable form; starting fresh.");
  return { items: [], localOnly: false, lanOwnerHandoffBlocked: false, turnTaints: [] };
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

function applyRecoveredDiskHistory(
  brain: BrainTurnRuntime,
  loaded: ParsedHistoryLoad,
  mergeWithLive: boolean,
): void {
  const state = getRecoveryState(brain);
  let saved = trimOldResults(loaded.items, undefined, [...HISTORY_TRIM_MARKS]);
  const savedExchangeCount = splitHistoryExchanges(saved).exchanges.length;
  let diskTaints: TurnTaintProvenance[];
  if (savedExchangeCount === 0) {
    diskTaints = [];
  } else if (loaded.turnTaints !== null && loaded.turnTaints.length === savedExchangeCount) {
    diskTaints = loaded.turnTaints.map((t) => ({ ...t }));
  } else {
    diskTaints = Array.from({ length: savedExchangeCount }, () => ({
      outsideText: true,
      externalOutsideText: true,
      visualTaint: false,
    }));
  }

  // His last message when he asked for it to be forgotten: all from there on is of it.
  for (const { since, steps } of state.forgets) {
    if (since === undefined || !steps.has("conversation")) continue;
    const from = diskTaints.findIndex(({ began }) => began === since);
    if (from === -1) continue;
    const { leading, exchanges } = splitHistoryExchanges(saved);
    saved = [...leading, ...exchanges.slice(0, from).flat()];
    diskTaints = diskTaints.slice(0, from);
  }

  // Apply any erasures that were requested while `conversation.enc` was transiently locked
  // BEFORE merging recovered history back into live chat or persisting to disk.
  if (state.pendingErasures.length > 0 && saved.length > 0) {
    for (const { tokens, erasedTexts } of state.pendingErasures) {
      const matcher = compileErasureTokenMatcher(tokens);
      if (matcher.tokens.length === 0) continue;
      const erased = eraseFromConversation(saved, diskTaints, matcher);
      saved = erased.items;
      diskTaints = erased.taints;
      erasedTexts.push(...erased.erasedTexts);
    }
  }

  if (diskTaints.some((t) => t.outsideText || t.visualTaint)) {
    brain.readOutsideText = true;
    brain.lanOwnerHandoffBlocked = true;
    // Preserve distinction between external untrusted text (web/MCP/visual) and local-only
    // workspace reads (`externalOutsideText === false`); legacy v2 records without the field
    // remain fail-closed (`externalOutsideText === undefined` -> true).
    const hasExternalOrLegacyTaint = diskTaints.some(
      (t) =>
        t.visualTaint ||
        t.externalOutsideText === true ||
        (t.outsideText && t.externalOutsideText === undefined),
    );
    if (hasExternalOrLegacyTaint) {
      brain.externalOutsideText = true;
    } else if (!loaded.localOnly) {
      // Saved taint came strictly from local workspace/read-only reads (no external/visual/local-only
      // taint): rehydrate a clean local-read provenance record in ShadowIfc so read-only commands
      // (`ls`, `git status`) stay auto-allowed across restarts while mutating/exfil calls still prompt.
      brain.shadowIfc.recordToolResult("read_file", { path: "reloaded-workspace-history" }, "");
    }
  }
  const lastVisual = [...diskTaints].reverse().find((t) => t.visualTaint);
  if (lastVisual) {
    brain.visualTaint = { source: lastVisual.visualTaintSource ?? "reloaded-screen" };
  }

  if (mergeWithLive) {
    // Without her notes: what she recalled until now can be of a message that is to be forgotten.
    const notes = [CLOCK_MARK, ...HISTORY_TRIM_MARKS];
    const liveItems = brain.deps.engine
      .getHistory()
      .map((item) =>
        item.type === "user" ? { ...item, text: withoutTails(item.text, notes) } : item,
      );
    if (liveItems.length > 0) {
      brain.deps.engine.setHistory(liveItems);
      const liveTaints = exchangeTaintsOf(brain, liveItems);
      // Keep recovered disk history strictly local when an isolated off-machine (cloud or
      // Home Cluster) session is active so unconsented earlier turns are never sent off-PC.
      const handledLocalPrepend =
        typeof brain.deps.engine.prependRecoveredLocalHistory === "function" &&
        brain.deps.engine.prependRecoveredLocalHistory(saved) === true;
      if (!handledLocalPrepend) {
        brain.deps.engine.setHistory([...saved, ...liveItems]);
      }
      brain.exchangeTaints = [...diskTaints, ...liveTaints];
    } else {
      const handledLocalPrepend =
        saved.length > 0 &&
        typeof brain.deps.engine.prependRecoveredLocalHistory === "function" &&
        brain.deps.engine.prependRecoveredLocalHistory(saved) === true;
      if (!handledLocalPrepend) {
        brain.deps.engine.setHistory(saved);
      }
      brain.exchangeTaints = diskTaints;
    }
  } else {
    brain.deps.engine.setHistory(saved);
    brain.exchangeTaints = diskTaints;
  }
  state.historyMutationVersion += 1;

  const historyReadLocalOnly = saved.some(readLocalOnlyData);
  if (loaded.localOnly || historyReadLocalOnly) {
    brain.sessionReadLocalOnly = true;
    brain.sessionLocalOnlySources.add("saved-session");
    const lanBlocked =
      loaded.lanOwnerHandoffBlocked !== undefined
        ? loaded.lanOwnerHandoffBlocked || historyReadLocalOnly
        : true;
    if (lanBlocked) {
      brain.sessionReadUntrustedLocalOnly = true;
      brain.lanOwnerHandoffBlocked = true;
    }
    brain.deps.engine.markSessionLocalOnly?.({ cloudOnly: !lanBlocked });
  } else if (loaded.lanOwnerHandoffBlocked === true) {
    brain.lanOwnerHandoffBlocked = true;
  }
}

/** Loads persisted conversation items & taint provenance from sealed history storage. */
export async function loadBrainHistory(brain: BrainTurnRuntime): Promise<ParsedHistoryLoad> {
  const historyDoc = brain.getHistoryDocument();
  try {
    const text = await historyDoc.read();
    if (text === null) {
      return { items: [], localOnly: false, lanOwnerHandoffBlocked: false, turnTaints: [] };
    }
    return parseDiskHistoryText(text, historyDoc);
  } catch (error) {
    if (isTransientSealedReadError(error) || error instanceof KeyUnavailableError) {
      // Never mark a transiently locked file as damaged/keepAside; retry on next load/save.
      console.warn(
        "[brain] saved conversation temporarily unreadable; will retry once unlocked:",
        error,
      );
      return {
        items: [],
        localOnly: false,
        lanOwnerHandoffBlocked: false,
        turnTaints: [],
        transientReadFailed: true,
      };
    }
    historyDoc.keepAsideOnNextWrite();
    console.warn("[brain] could not read the saved conversation:", error);
  }
  return { items: [], localOnly: false, lanOwnerHandoffBlocked: false, turnTaints: [] };
}

/**
 * Takes the saved conversation into hers, once: before that, nothing may be written over it.
 * False while it can't be read, or while it is not known what of it is to be forgotten.
 * Waits for no save, as a save may wait for this.
 */
function joinSavedConversation(
  brain: BrainTurnRuntime,
  options: { beforeSave?: boolean } = {},
): Promise<boolean> {
  const generation = brain.conversationsStarted;
  const state = getRecoveryState(brain);
  if (
    state.recoveredGeneration === generation ||
    state.replaceAfterTransientGeneration === generation
  ) {
    return Promise.resolve(true);
  }
  if (state.joining?.generation === generation) return state.joining.done;
  const join = async (): Promise<boolean> => {
    try {
      await takeUpForgetsLeft(brain);
    } catch (error) {
      console.warn("[brain] what was left to forget can't be read yet:", error);
      state.saveRetry.schedule();
      state.joinHeldUp = true;
      return false;
    }
    const loaded = await brain.loadHistory();
    if (brain.conversationsStarted !== generation) return true;
    if (loaded.transientReadFailed) {
      state.joinHeldUp = true;
      return false;
    }
    const saidSince = state.joinHeldUp && brain.deps.engine.getHistory().length > 0;
    applyRecoveredDiskHistory(brain, loaded, options.beforeSave === true || saidSince);
    state.recoveredGeneration = generation;
    return true;
  };
  const joining = {
    generation,
    done: join().finally(() => {
      if (state.joining === joining) state.joining = null;
    }),
  };
  state.joining = joining;
  return joining.done;
}

/** Hydrates saved conversation history once per launch, restoring exact taint provenance. */
export function loadBrainSavedConversationOnce(brain: BrainTurnRuntime): Promise<void> {
  if (brain.savedConversationLoad) return brain.savedConversationLoad;
  const conversation = brain.conversationsStarted;
  const state = getRecoveryState(brain);
  // After what is being saved, WITHOUT putting this read onto `brain.saveChain` (otherwise
  // `newConversation()` saving generation N+1 would deadlock on generation N's read).
  const priorSave = brain.saveChain.catch(() => undefined);
  const loadWork = priorSave.then(async () => {
    if (brain.conversationsStarted !== conversation) return;
    // Later turns, saves and erases try again.
    if (!(await joinSavedConversation(brain))) brain.savedConversationLoad = null;
    if (state.forgets.length === 0) return;
    await finishForgets(brain).catch(() => state.saveRetry.schedule());
  });
  brain.savedConversationLoad = loadWork;
  return loadWork;
}

function buildConversationEnvelopePayload(brain: BrainTurnRuntime): string {
  const fullHistory = brain.deps.engine.getHistory();
  const alignedTaints = exchangeTaintsOf(brain, fullHistory);
  const items = withoutUnsavedResults(
    historyWithMarksStubbed(fullHistory.slice(-SAVED_HISTORY_ITEMS)),
    brain.deps.config.value.character.userAddress,
  );
  const firstUser = items.findIndex((item) => item.type === "user");
  const kept = firstUser === -1 ? [] : items.slice(firstUser);
  const keptExchangeCount = splitHistoryExchanges(kept).exchanges.length;
  const keptTaints =
    keptExchangeCount === 0
      ? []
      : alignedTaints.slice(Math.max(0, alignedTaints.length - keptExchangeCount));
  const locked = brain.sessionReadLocalOnly || brain.deps.engine.isSessionLocalOnly?.() === true;
  const lanBlocked = brain.getSessionPrivacyState().lanOwnerHandoffBlocked;
  const envelope: PersistedConversationEnvelope = {
    version: 2,
    localOnly: locked,
    lanOwnerHandoffBlocked: lanBlocked,
    items: kept,
    turnTaints: keptTaints,
  };
  return JSON.stringify(envelope);
}

/** Previews whole-term matches inside the live conversation history without mutating. */
export function previewBrainConversationErasure(
  brain: BrainTurnRuntime,
  matchTokens: readonly string[],
): LiveSurfacePreview {
  const matcher = compileErasureTokenMatcher(matchTokens);
  if (matcher.tokens.length === 0) return { count: 0, excerpts: [] };
  const { count, excerpts, erasedTexts } = eraseFromConversation(
    brain.deps.engine.getHistory(),
    brain.exchangeTaints,
    matcher,
  );
  // Told while her model slept, and still to be read before it may enter the conversation.
  const told = brain.toldAsleep.filter((entry) => matcher.matches(entry.text));
  return {
    count: count + told.length,
    excerpts,
    erasedTexts: [...erasedTexts, ...told.map((entry) => entry.text)],
  };
}

/**
 * Lets go of what a later turn would take up again, or a page would still show, of words that are
 * erased: what was asked and answered of late, what her tools were given and found, and the parts
 * of the last reply.
 */
export function dropWorkingWords(brain: BrainTurnRuntime, erased: Erased): void {
  const holds = (...words: KeptWords): boolean => goes(erased, words);
  brain.savedTasks.eraseHolding((args) => erased.holds(args));
  brain.ownerWordsThisConversation = brain.ownerWordsThisConversation.filter(
    (entry) => !holds(entry.words),
  );
  if (holds(brain.lastTurnOwnWords?.words)) brain.lastTurnOwnWords = null;
  if (holds(brain.requestOwnWords)) brain.requestOwnWords = "";
  if (holds(brain.saidBefore)) brain.saidBefore = undefined;
  if (holds(brain.lastTurnRecord?.userText)) brain.lastTurnRecord = null;
  for (const forget of getRecoveryState(brain).forgets) if (holds(forget.said)) forget.said = "";
  const offer = brain.pendingOffer;
  if (offer && holds(offer.words, offer.done)) brain.pendingOffer = null;
  const ask = brain.turnAsk;
  if (ask && holds(ask.words, ask.shown, ...ask.done, ...ask.calls.map((call) => call.result))) {
    brain.turnAsk = null;
    brain.cutCall = null;
    brain.inFlight = null;
  }
  if (holds(brain.replyText)) brain.replyText = "";
  brain.turnTools = brain.turnTools.filter(
    ({ tool, detail }) => !goes(erased, [detail], undefined, [tool]),
  );
  brain.tracedCalls = brain.tracedCalls.filter(
    ({ tool, input, result }) => !goes(erased, [input, result], undefined, [tool]),
  );
  brain.sessionReadReceipts = brain.sessionReadReceipts.filter(
    (receipt) => !holds(...textsIn(receipt)),
  );
  if (holds(...textsIn(brain.lastStanceEvaluation))) brain.lastStanceEvaluation = null;
  if (holds(...textsIn(brain.lastChaperoneEvaluation))) brain.lastChaperoneEvaluation = null;
  brain.deps.engine.eraseFromTaskContext?.((text) => erased.holds(text));
}

/** The saved conversation, or null when there is none she can read; throws while it is busy. */
async function readSavedConversation(historyDoc: SealedDocument): Promise<ParsedHistoryLoad | null> {
  let text: string | null;
  try {
    text = await historyDoc.read();
  } catch (error) {
    if (historyDoc.hasTransientReadFailure()) throw error;
    return null;
  }
  if (text === null) return null;
  try {
    return parseDiskHistoryText(text, historyDoc);
  } catch {
    historyDoc.keepAsideOnNextWrite();
    return null;
  }
}

/**
 * Purges matching exchanges from live brain history and from `conversation.enc`. `executed` is
 * false only while that file cannot be read or written; the erase is then done on what it holds
 * before it is joined to the live conversation, once it is free.
 */
export async function purgeBrainConversationForErasure(
  brain: BrainTurnRuntime,
  matchTokens: readonly string[],
): Promise<OwnerWordsPurgeResult> {
  const matcher = compileErasureTokenMatcher(matchTokens);
  const erased = erasedHolding(matchTokens);
  if (erased === null) return { executed: false, purgedCount: 0, residualCount: 0 };
  await brain.hold();
  const state = getRecoveryState(brain);
  const historyDoc = brain.getHistoryDocument();
  const pending = { tokens: matcher.tokens, askedAtMs: Date.now(), erasedTexts: [] as string[] };
  const erasedTexts: string[] = [];
  let purgedCount = 0;
  try {
    await brain.loadSavedConversationOnce();
    dropWorkingWords(brain, erased);
    const told = brain.toldAsleep.filter((entry) => matcher.matches(entry.text));
    brain.toldAsleep = brain.toldAsleep.filter((entry) => !told.includes(entry));
    const live = eraseFromConversation(
      brain.deps.engine.getHistory(),
      brain.exchangeTaints,
      matcher,
    );
    if (live.count > 0) {
      const last = brain.lastTurnRecord?.startedAtIso;
      const isIn = (taints: readonly TurnTaintProvenance[]): boolean =>
        last !== undefined && taints.some(({ began }) => began === last);
      // His last message went with what she answered: the one before it is his last now.
      if (isIn(brain.exchangeTaints) && !isIn(live.taints)) brain.lastTurnRecord = null;
      brain.deps.engine.setHistory(live.items);
      brain.deps.engine.refresh?.();
      brain.exchangeTaints = live.taints;
      state.historyMutationVersion += 1;
      brain.turnsBegun += 1;
    }
    purgedCount = live.count + told.length;
    erasedTexts.push(...live.erasedTexts, ...told.map((entry) => entry.text));

    // Applied to what the file holds before it is joined to the live one, now or once it is free.
    const unfinished = stillToFinish(brain);
    state.pendingErasures.push(pending);
    if (live.count > 0 || unfinished || historyDoc.hasTransientReadFailure()) {
      await brain.saveHistory();
    }
    if (historyDoc.hasTransientReadFailure()) {
      throw new Error(`"${historyDoc.sealedName}" is in use.`);
    }
    let saved = await readSavedConversation(historyDoc);
    if (historyDoc.movesAsideOnNextWrite) {
      await brain.saveHistory();
      saved = await readSavedConversation(historyDoc);
    }
    if (saved) {
      const onDisk = eraseFromConversation(saved.items, saved.turnTaints, matcher);
      if (onDisk.count > 0) {
        purgedCount += onDisk.count;
        erasedTexts.push(...onDisk.erasedTexts);
        await historyDoc.write(
          JSON.stringify({
            version: 2,
            localOnly: saved.localOnly,
            ...(saved.lanOwnerHandoffBlocked !== undefined
              ? { lanOwnerHandoffBlocked: saved.lanOwnerHandoffBlocked }
              : {}),
            items: onDisk.items,
            turnTaints:
              onDisk.taints.length === splitHistoryExchanges(onDisk.items).exchanges.length
                ? onDisk.taints
                : [],
          }),
        );
        saved = await readSavedConversation(historyDoc);
      }
    }
    const aside = await historyDoc.dropKeptAside((text) => savedTextMatches(matcher, text));
    purgedCount += aside.dropped;
    const left = Math.max(
      saved ? eraseFromConversation(saved.items, saved.turnTaints, matcher).count : 0,
      previewBrainConversationErasure(brain, matchTokens).count,
    );
    state.pendingErasures = state.pendingErasures.filter((entry) => entry !== pending);
    return { executed: true, purgedCount, ...leftAfterErase(left, aside), erasedTexts };
  } catch (error) {
    console.warn("[brain] the saved conversation could not be erased from for now:", error);
    state.saveRetry.schedule();
    return { executed: false, purgedCount, residualCount: 1, erasedTexts };
  } finally {
    brain.release();
  }
}

/** What an erase could not do while the saved conversation was busy, now that it is written. */
async function finishPendingErasures(brain: BrainTurnRuntime, history: SealedDocument): Promise<void> {
  const state = getRecoveryState(brain);
  for (const { tokens, askedAtMs, erasedTexts } of state.pendingErasures) {
    const matcher = compileErasureTokenMatcher(tokens);
    await history.dropKeptAside((text) => savedTextMatches(matcher, text));
    // What she made of a message that is only now erased goes with it, and nothing said since.
    if (erasedTexts.length > 0) {
      await brain.deps.learner?.purgeJournalForErasure(tokens, erasedTexts, askedAtMs);
      await brain.deps.companionState?.purgeForErasure(tokens, erasedTexts, askedAtMs);
    }
  }
  state.pendingErasures = [];
}

/** Persists conversation history and aligned per-turn taint provenance to sealed storage. */
export function saveBrainHistory(
  brain: BrainTurnRuntime,
  options?: { replaceAfterTransient?: boolean },
): Promise<void> {
  const startConversation = brain.conversationsStarted;
  const replaceAfterTransient = options?.replaceAfterTransient === true;
  if (replaceAfterTransient) {
    markReplaceAfterTransient(brain, startConversation);
  }
  const initialPayload = buildConversationEnvelopePayload(brain);
  const history = brain.getHistoryDocument();
  brain.saveChain = brain.saveChain
    .catch(() => undefined)
    .then(async () => {
      const state = getRecoveryState(brain);
      state.saveFailed = true;
      const replaceNow =
        replaceAfterTransient || state.replaceAfterTransientGeneration === startConversation;
      let payload = initialPayload;
      if (state.forgetSaved) {
        await history.replace(buildConversationEnvelopePayload(brain));
        state.saveFailed = false;
        state.forgetSaved = false;
        state.pendingErasures = [];
        state.saveRetry.settle();
        return;
      }
      const deferred = (why: unknown): void =>
        console.warn(
          `[brain] conversation save deferred; "${history.sealedName}" can't be read yet and was not overwritten:`,
          why,
        );
      const isCurrent = (): boolean => brain.conversationsStarted === startConversation;
      if (isCurrent() && !replaceNow && state.recoveredGeneration !== startConversation) {
        if (!(await joinSavedConversation(brain, { beforeSave: true }))) {
          deferred("what it holds is not in the conversation yet");
          return;
        }
        // It was put away meanwhile: the save of the one that began is next in line.
        if (!isCurrent()) return;
        if (state.forgets.length > 0) state.saveRetry.schedule();
        brain.savedConversationLoad = Promise.resolve();
        payload = buildConversationEnvelopePayload(brain);
      } else if (history.hasTransientReadFailure()) {
        try {
          await history.read();
        } catch (error) {
          deferred(error);
          return;
        }
        if (isCurrent()) payload = buildConversationEnvelopePayload(brain);
      }
      await history.write(payload);
      state.saveFailed = false;
      if (state.replaceAfterTransientGeneration === startConversation) {
        state.replaceAfterTransientGeneration = null;
      }
      if (brain.conversationsStarted === startConversation) {
        state.recoveredGeneration = startConversation;
        await finishPendingErasures(brain, history);
      }
    })
    .catch((error: unknown) => console.warn("[brain] could not save the conversation:", error));
  return brain.saveChain;
}

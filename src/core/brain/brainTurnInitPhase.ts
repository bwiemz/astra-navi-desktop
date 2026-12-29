import { randomUUID } from "node:crypto";
import { ClusterTurnLedger } from "../clusterTurnLedger.ts";
import { filesSoFar } from "../compaction.ts";
import {
  canClearContextPulseTaintForNextTurn,
  evaluateContextPulseTurnPolicy,
} from "../contextPulseTaint.ts";
import {
  collectOffMachinePrivacySignals,
  findExclusionPolicyViolation,
} from "../exclusionPolicy.ts";
import type { ProvenanceClass } from "../memory.ts";
import {
  OWNER_MESSAGES_KEPT,
  carriesFiles,
  ownerWordsOf,
  pointsAtScreen,
} from "../memoryProvenance.ts";
import {
  buildAudioTaintContext,
  scrubAudioBuffer,
  type AudioTaintContext,
} from "../omniAudioInput.ts";
import { isQueueTaskId } from "../queueTaskId.ts";
import { CONVERSATION_SEQUENCE_SESSION } from "../riskRules.ts";
import { CACHEABLE_SAFE_TOOLS } from "../semanticCache.ts";
import { staysOnThisPc } from "../theseTwo/markedPrompt.ts";
import type { TracedCall } from "../trace.ts";
import { languageOfMessage } from "../writtenIn.ts";
import {
  isDeterministicReadOnlyCacheDispatch,
  type TurnHookContext,
} from "../turnHooks.ts";
import { splitHistoryExchanges } from "./brainHelpers.ts";
import { tryConsumeBrainSecondThoughtHit } from "./brainExecutionEngine.ts";
import { repeatedCallRules } from "./brainTurnSupport.ts";
import {
  addressKeysIn,
  type BrainTurnRuntime,
  type PhaseOutcome,
  type TurnRunContext,
} from "./brainTurnRuntime.ts";
import type { OffMachineCall, OwnerWordsEntry, QueuedMessage } from "./brainTypes.ts";
import { readFromOutside, recordTold } from "./plainTelling.ts";

/**
 * Phase 1: Initializes per-turn `Brain` state, owner-word provenance, saved-task latches,
 * URL vouching, abort controller, and status event, returning the shared `TurnRunContext`.
 */
export function beginTurnPhase(brain: BrainTurnRuntime, message: QueuedMessage): TurnRunContext {
  const { deps } = brain;
  // An edit of the answer he cut in on: what that answer did, taken before anything is reset.
  const interrupted = message.interruption ? brain.takeInterruptedAnswer() : null;
  brain.turnActive = true;
  brain.turnsBegun += 1;
  brain.makingRoom?.abort();
  // A correction keeps the standing of the message it corrects.
  if (!message.correction) brain.turnAway = message.away === true;
  // A hold carries into a correction of its answer, never past it: one still here is stale.
  if (!message.correction && brain.wordsHold) {
    brain.wordsHold.settle("turn-ended");
    brain.wordsHold = null;
  }
  if (!message.correction) brain.turnBudget = brain.freshTurnBudget(message);
  // Only an answer to his own words is held when he talks over it: never an event's, nor a
  // queued job's, whose text a planner wrote.
  if (!message.correction) {
    brain.answerIsHis = !message.event && !isQueueTaskId(message.taskId);
  }
  brain.currentMessage = message;
  // A follow-up of hers and an edit he cut in with go on with the turn before, where the model may
  // start its job over: what was done in it is not done again unasked.
  const goneOnWith =
    message.correction || message.interruption ? brain.turnAsk?.ledger : undefined;
  goneOnWith?.interrupted({ byUser: message.interruption === true });
  const ledger = goneOnWith ?? new ClusterTurnLedger(deps.environment);
  // Only his words: what he heard her say as he cut in, what he pointed at and a dropped
  // file's text ride along with them, and a job "carry on" starts keeps and shows them (R19).
  // Words heard over her read-out may be her own voice: none of his (G26).
  if (!message.correction) {
    brain.turnAsk = {
      words: message.overReadOut === true ? "" : ownerWordsOf(message.text),
      done: [],
      keptOut: carriesFiles(message.text) || pointsAtScreen(message.text),
      calls: [],
      shown: "",
      readUnsaved: false,
      readLocalOnly: false,
      readOutside: false,
      ledger,
    };
    // A call cut off in an answer before belongs to that answer, not this one.
    brain.cutCall = null;
  }
  const turnTaskId =
    message.taskId ?? brain.deps.engine.routeSummary?.()?.activeTaskId ?? "default";
  brain.activeTaskId = turnTaskId;
  brain.currentTicket = message.ticket ?? null;
  brain.sessionTaskIds.add(turnTaskId);
  const turnDryRun = brain.dryRunMode || message.dryRun === true;
  brain.turnDryRun = turnDryRun;
  brain.steps = 0;
  brain.saidBeforeLastTool = 0;
  // His own message, read now: a clip of audio is dropped later in the turn with her hands off.
  const ownTurn =
    !message.event &&
    !message.correction &&
    !message.lookup &&
    !message.emptyRetry &&
    !message.omniAudio &&
    message.overReadOut !== true;
  let ownWords = "";
  let ownWordsEntry: OwnerWordsEntry | null = null;
  if (ownTurn) {
    // A queued background job's text counts as his only when the code that queued it says he
    // typed it, or a job "carry on" started brings his words along: kept here, never taken
    // from the message, they count even after a new conversation has forgotten them; once is enough.
    const queued = isQueueTaskId(message.taskId);
    ownWords = queued ? brain.queuedWordsOf(message) : ownerWordsOf(message.text);
    if (
      ownWords.length > 0 &&
      !(queued && brain.ownerWordsThisConversation.some((entry) => entry.words === ownWords))
    ) {
      const entry = { words: ownWords, turn: brain.turnsBegun };
      brain.ownerWordsThisConversation = [...brain.ownerWordsThisConversation, entry].slice(
        -OWNER_MESSAGES_KEPT,
      );
      ownWordsEntry = entry;
    }
  }
  // Her second goes (a correction, a look done properly, an empty or cut-short reply tried
  // again, a continuation) carry on his request, so his words for it stand; anything else
  // starts a request of its own, which an event or a clip of audio makes without words of his.
  if (!message.correction) {
    brain.requestOwnWords = ownWords;
    // Taking back his last message means the one before a dry run, whose turn is not kept (below),
    // and before what she told or did by herself since.
    if (!turnDryRun && !message.event && !isQueueTaskId(turnTaskId)) {
      brain.lastTurnOwnWords = ownWordsEntry;
    }
  }
  brain.toolsDone = 0;
  brain.turnRefused = false;
  brain.turnReadUnsaved = false;
  brain.turnReadLocalOnly = false;
  brain.actionsRun = 0;
  brain.turnTools = [];
  brain.turnSavedTask = false;
  if (!message.correction) {
    brain.turnRepairActed.clear();
    brain.turnRepairDeclined.clear();
  }
  brain.tracedCalls = [];
  brain.turnMarks = null;
  brain.turnMarksSent = false;
  brain.segmentHolds = [];
  brain.untracedRuns = [];
  brain.turnDetail = message.detail ? message.detail.map((item) => ({ ...item })) : [];
  brain.segmentFollowUps = [];
  // Only a real new message from him starts a new request; events, corrections and
  // empty-retries continue the one before.
  // The offer at the end of her last reply puts `save_task` on offer for this one message
  // of his, so his "yes" can be acted on, and for no other.
  let offerSaveTask = false;
  if (!message.event && !message.correction && !message.emptyRetry) {
    brain.savedTasks.noteUserRequest();
    brain.savedTasks.noteLatches(brain.currentLatchState());
    // A queued job can run between her offer and his reply: it is not his answer, so the
    // offer stays for his next message. So does a read-out heard back: not his answer either.
    if (!isQueueTaskId(turnTaskId) && message.overReadOut !== true) {
      offerSaveTask = brain.saveOfferPending;
      brain.saveOfferPending = false;
    }
  }
  // Something that came in (a notification, a job's output, what was on screen, sound) is
  // text from outside his own machines, whatever the latches already say.
  if (message.event) {
    if (message.outsideText) brain.savedTasks.noteEvent("text");
    if (message.seenOnScreen && message.seenOnScreen.length > 0) {
      brain.savedTasks.noteEvent("screen");
    }
    if (message.audioTaint === true || message.omniAudio) brain.savedTasks.noteEvent("audio");
  }
  brain.tracedChecks = [];
  brain.firstWordAt = null;
  brain.offeredNow = [];
  brain.pickedFor = null;
  brain.savedTaskPicks = [];
  const traceBegan = Date.now();
  const turnRecordId = randomUUID();
  // From here on, as a turn can end in many ways before it is finished. (An empty reply tried
  // again is of the message on record.)
  if (
    !message.event &&
    !message.correction &&
    !message.emptyRetry &&
    !turnDryRun &&
    !isQueueTaskId(turnTaskId)
  ) {
    brain.lastTurnRecord = {
      turnId: turnRecordId,
      startedAtIso: new Date(traceBegan).toISOString(),
      userText: message.text,
      unfinished: true,
    };
  }
  const meterBefore = brain.deps.engine.meter();
  brain.replyText = "";
  brain.activeTurnApprovalBudgetPaused = false;
  const isNonCorrectionEvent = message.event === true && message.correction !== true;
  brain.currentTurnIsEvent = isNonCorrectionEvent;
  brain.conformalEvaluatedInTurn = false;
  deps.learner?.busy();
  // Only what the user wrote can vouch for a web address; an event's text cannot, nor can
  // what was done in the text of a job "carry on" started: only his words in it. Nor can
  // what rides along with his words (what was under his pointer, what she was saying when
  // he cut in, a dropped file's text): an address there is read only once he says yes. A
  // queued job's text vouches only as `queuedWordsOf` allows, whoever wrote it.
  if (!message.event && message.overReadOut !== true) {
    const vouched = isQueueTaskId(message.taskId)
      ? brain.queuedWordsOf(message)
      : ownerWordsOf(message.text);
    brain.shadowIfc.registerUserInput(vouched);
    if (!message.correction && !message.emptyRetry && !brain.turnAway && !isQueueTaskId(message.taskId)) {
      brain.approvalBudget.beginTrustedOwnerTurn({ source: "trusted_owner" });
    }
    for (const key of addressKeysIn(vouched)) brain.knownAddresses.add(key);
  }
  brain.abort = new AbortController();
  brain.resetPresenceTurn();
  const { signal } = brain.abort;
  // A segment of a message whose call here carried his marks is held as that call was.
  if (message.marksHold) brain.marksKeptHere.set(signal, message.marksHold);
  // A hold carried over from the segment before now ends with this one's stop.
  if (brain.wordsHold) brain.linkHoldToSegment(brain.wordsHold, signal);
  // Each segment its own: a discarded one is reported as not read aloud by this id, and its
  // card (8B-3b) goes out under it.
  const replyId = randomUUID();
  const { language } = deps.config.value;
  const asked = message.event ? null : languageOfMessage(ownerWordsOf(message.text), language);
  deps.emit({
    type: "status",
    state: "thinking",
    spoken: message.spoken,
    initiated: message.event,
    away: brain.turnAway,
    ...(message.correction ? { correction: true } : {}),
    reply: replyId,
    ...(asked !== null && asked !== language ? { otherLanguage: true } : {}),
  });

  const attemptNote = (call: OffMachineCall | null): string =>
    call?.attemptSeq !== undefined ? `; attempt #${call.attemptSeq}` : "";

  const turnPaths = new Set<string>();
  const turnUrls = new Set<string>();
  const turnApps = new Set<string>();
  const turnTitles = new Set<string>();
  const turnProvenance = new Set<ProvenanceClass>();
  const turnDataKinds = new Set<string>(["prompt"]);

  const heldCalls: TracedCall[] = [];
  return {
    message,
    interrupted,
    turnTaskId,
    turnDryRun,
    ownTurn,
    ownWords,
    ownWordsEntry,
    offerSaveTask,
    traceBegan,
    meterBefore,
    isNonCorrectionEvent,
    signal,
    replyId,
    offMachine: { call: null, first: null },
    attemptNote,
    endModelOverride: null,
    turnFailure: null,
    paramGuardTrippedReason: null,
    historyBeforeDryRun: null,
    // Not counted yet.
    exchangesBeforeTurn: Infinity,
    taintBeforeTurn: { outsideText: false, externalOutsideText: false, visualTaint: false },
    turnRecordId,
    effectiveMessageText: message.text,
    latchOmniAudioTaint: () => undefined,
    activeExclusion: null,
    turnPaths,
    turnUrls,
    turnApps,
    turnTitles,
    turnProvenance,
    turnDataKinds,
    privacyBuckets: {
      paths: turnPaths,
      urls: turnUrls,
      apps: turnApps,
      titles: turnTitles,
      dataKinds: turnDataKinds,
    },
    onScreen: "",
    visualTaintedNow: false,
    pendingContextPulseAside: null,
    antiCheatLockedNow: false,
    cacheBypassActive: false,
    assertOffMachineClipboardAllowed: null,
    hookPipeline: null,
    hookCtx: null,
    routedOfferedOverride: undefined,
    repeatedCalls: repeatedCallRules(brain, ledger, heldCalls),
    heldCalls,
    activeLocality: null,
    marksKept: { off: false },
    keepMarksOff: () => undefined,
    toProviderKind: () => undefined,
    assertOffMachineStepAllowed: async () => undefined,
    ensureOffMachineConsent: async () => undefined,
    consentNote: () => "",
    session: null,
    effectiveMaxToolSteps: 0,
    host: null,
    everyTool: {},
    loopGuard: null,
    functions: {},
    notes: null,
    isQueuedBackgroundTask: isQueueTaskId(turnTaskId),
    contextPulseAside: null,
    prompt: "",
    promptTokens: null,
    beforeModelStep: null,
    budget: null,
    budgetStop: { ended: false },
    promptBegan: 0,
    receivedTextChunk: false,
    receivedResponseChunk: false,
    waiting: null,
    strictCfg: brain.readStrictVerifiedConfig(),
    wantsConformalCapture: false,
    truthCfg: deps.config.value.truthfulness,
    activeOnnxVerifier: undefined,
    preFlushVerifier: null,
    spokenProseSentencesEmitted: 0,
    customCharOverride: undefined,
    speakThird: true,
    compactGreeting: false,
    turnLogprobs: [],
    stepTelemetries: [],
    ttcDecision: null,
    rawPromptReturn: undefined,
    sawFoldedBranchEcho: false,
    promptWallMs: 0,
    deepVerifierResult: null,
    probeEscalated: false,
    whiteBoxProbeEvent: null,
    turnReceipts: [],
    earlierReceipts: [],
    earlierFiles: undefined,
    guardReason: null,
    honestNote: null,
    preFlushGuarded: false,
    verifiedMutated: false,
    spokenSanitized: false,
    unmatchedCompletionClaim: false,
    conformalAbstained: false,
    rawFullReplyForFollowThrough: "",
    followUps: [],
    falseClaim: false,
    wrapUp: false,
  };
}

/**
 * Phase 2: Handles carry-on offers, saved history hydration, workspace setup, omni-audio
 * taint/hands-off gating, quarantined untrusted announcements, marks intake, exclusion
 * signal collection, and context-pulse taint policy.
 */
export async function prepareTurnIngressPhase(
  brain: BrainTurnRuntime,
  ctx: TurnRunContext,
): Promise<PhaseOutcome> {
  const { deps } = brain;
  const { message, turnTaskId, turnDryRun, signal, ownTurn, interrupted } = ctx;

  // "Carry on" after her offer starts the background job, and that is all its turn does.
  if (await brain.takeUpOffer(message, turnDryRun)) return { earlyReturn: true };
  brain.carryOverContinuation(message);
  // A one-off model is bound for this message's turn alone and taken off again in
  // `finally`, before the next message in line starts: that one uses the task's own model.
  if (message.modelOverride) {
    ctx.endModelOverride = brain.beginTurnModelOverride(turnTaskId, message.modelOverride);
  }
  const activeCausalGround =
    typeof deps.causalGround === "function" ? deps.causalGround() : (deps.causalGround ?? null);
  await Promise.all([
    brain.loadSavedConversationOnce(),
    brain.ensureWorkspaceDir(),
    activeCausalGround
      ? activeCausalGround.hydrateIfPersisted().catch(() => undefined)
      : Promise.resolve(),
  ]);
  if (brain.toldAsleep.length > 0) {
    const staysHere = deps.engine.effectiveLocality(turnTaskId).leavesMachine === false;
    await recordTold(brain, staysHere ? { taskId: turnTaskId, signal } : undefined);
  }
  ctx.exchangesBeforeTurn = splitHistoryExchanges(deps.engine.getHistory()).exchanges.length;
  ctx.earlierFiles = filesSoFar(deps.engine.getHistory());
  ctx.taintBeforeTurn = {
    outsideText: brain.readOutsideText,
    externalOutsideText: brain.externalOutsideText,
    visualTaint:
      brain.visualTaint !== null || deps.desktop?.sight?.isVisuallyTainted?.() === true,
    visualTaintSource: brain.visualTaint?.source,
  };
  if (turnDryRun) ctx.historyBeforeDryRun = [...deps.engine.getHistory()];
  ctx.effectiveMessageText = message.text;
  // Latched again here: a new conversation may have begun since it was announced, and
  // this turn puts the text into whichever conversation is current.
  if (message.seenOnScreen) brain.latchScreenSeen(message.seenOnScreen);

  const latchOmniAudioTaint = (taint?: AudioTaintContext): void => {
    const resolved =
      taint ??
      message.omniAudio?.taint ??
      message.omniAudio?.payload?.taint ??
      buildAudioTaintContext(
        message.omniAudio?.source === "ambient" ? "ambient-audio" : "omni-audio-input",
      );
    brain.audioTaint = true;
    brain.readOutsideText = true;
    brain.nonPulseOutsideText = true;
    brain.sessionReadLocalOnly = true;
    brain.sessionReadUntrustedLocalOnly = true;
    brain.lanOwnerHandoffBlocked = true;
    brain.nonPulseLanHandoffBlocked = true;
    brain.sessionLocalOnlySources.add(`audio:${resolved.source}`);
    deps.engine.markSessionLocalOnly?.();
  };
  ctx.latchOmniAudioTaint = latchOmniAudioTaint;

  if (message.omniAudio || message.audioTaint === true) {
    latchOmniAudioTaint();
    if (message.omniAudio && deps.config.value.handsOff) {
      message.omniAudio.payload?.scrub();
      if (message.omniAudio.wavBytes) {
        scrubAudioBuffer(message.omniAudio.wavBytes);
      }
      message.omniAudio = undefined;
      brain.openReply();
      brain.moodStream.push("Hands-off mode is active, so audio input is disabled.");
      brain.moodStream.flush();
      return { earlyReturn: true };
    }
  }
  if (message.outsideText && brain.quarantinedReader) {
    brain.readOutsideText = true;
    brain.nonPulseOutsideText = true;
    brain.nonPulseLanHandoffBlocked = true;
    ctx.effectiveMessageText = await readFromOutside(brain, message.text, {
      taskId: turnTaskId,
      signal,
    });
  }
  if (signal.aborted) return { earlyReturn: true };

  // His marks A and B (8A) go with his own words at this PC only: never with an event, a
  // queued job, a second go of hers, words heard over her read-out or only heard, nor with
  // a message from his phone or another device (they never leave this PC). They are text
  // from his screen, not his words, kept out of a job "carry on" would start; outside text
  // once a model on this PC has them (below, where the route is known: R64).
  const marksFor = deps.marksForTurn;
  if (ownTurn && !isQueueTaskId(message.taskId) && message.away !== true && marksFor) {
    brain.turnMarks = await brain.marksForThisTurn(marksFor, signal);
    if (signal.aborted) return { earlyReturn: true };
    if (brain.turnMarks !== null && brain.turnAsk) brain.turnAsk.keptOut = true;
  }

  ctx.activeExclusion =
    brain.exclusionPolicy ??
    deps.memory?.getExclusionPolicy?.() ??
    deps.engine.getExclusionPolicy?.() ??
    null;
  if (brain.readOutsideText || brain.sessionReadLocalOnly) {
    ctx.turnProvenance.add("outside_tainted");
  }
  if (brain.sessionReadLocalOnly) ctx.turnDataKinds.add("local-only");
  if (brain.audioTaint || message.omniAudio || message.audioTaint === true) {
    ctx.turnDataKinds.add("local-only");
    ctx.turnProvenance.add("outside_tainted");
  }
  // An announcement carrying outside text (a notification, a job's output, a calendar
  // entry someone else wrote) is told by the local model: that text is local-only.
  if (message.outsideText) ctx.turnDataKinds.add("local-only");
  if (message.allowHistoryTransfer === true) ctx.turnDataKinds.add("history");

  collectOffMachinePrivacySignals([ctx.effectiveMessageText], ctx.privacyBuckets, ctx.activeExclusion);
  ctx.onScreen = message.event ? "" : (deps.screen?.next() ?? "");
  if (ctx.onScreen) {
    ctx.turnDataKinds.add("screen");
    collectOffMachinePrivacySignals([ctx.onScreen], ctx.privacyBuckets, ctx.activeExclusion);
  }
  if (ctx.activeExclusion && findExclusionPolicyViolation(ctx.privacyBuckets, ctx.activeExclusion)) {
    brain.exclusionPolicyHit = true;
    brain.lanOwnerHandoffBlocked = true;
    brain.nonPulseLanHandoffBlocked = true;
  }
  deps.engine.setActiveTask?.(turnTaskId, {
    paths: [...ctx.turnPaths],
    apps: [...ctx.turnApps],
    urls: [...ctx.turnUrls],
    titles: [...ctx.turnTitles],
    provenance: [...ctx.turnProvenance],
    dataKinds: [...ctx.turnDataKinds],
  });

  ctx.visualTaintedNow =
    brain.visualTaint !== null || deps.desktop?.sight?.isVisuallyTainted?.() === true;
  const resolvedPulse =
    typeof deps.contextPulse === "function" ? deps.contextPulse() : deps.contextPulse;
  const preliminaryLocality =
    deps.engine.effectiveLocality?.(turnTaskId) ?? deps.engine.inferenceLocality?.();
  ctx.pendingContextPulseAside =
    !message.event &&
    !preliminaryLocality?.leavesMachine &&
    !deps.config.value.handsOff &&
    resolvedPulse?.isEnabled()
      ? resolvedPulse.formatTurnAside({
          handsOff: deps.config.value.handsOff,
          leavesMachine: preliminaryLocality?.leavesMachine === true,
        })
      : null;
  if (brain.contextPulseTaint && !message.event) {
    const pulseClear = canClearContextPulseTaintForNextTurn({
      history: deps.engine.getHistory(),
      nextTurnHasPulse: Boolean(ctx.pendingContextPulseAside),
      nextTurnReadOutsideText:
        Boolean(message.outsideText) ||
        (brain.turnMarks !== null && staysOnThisPc(preliminaryLocality)),
      nextTurnVisualTaint: ctx.visualTaintedNow,
      nextTurnAudioTaint: brain.audioTaint,
      nextTurnOfferedMcp: false,
      priorExchangeNonPulseTaint: brain.nonPulseOutsideText,
      // An edit's record copies her words from the answer he cut in on, pulse and all.
      nextTurnCarriesTaintedRecord: interrupted?.readOutside === true,
    });
    if (pulseClear.canClear) {
      brain.contextPulseTaint = false;
      brain.readOutsideText = false;
      ctx.taintBeforeTurn.outsideText = false;
      if (!brain.nonPulseLanHandoffBlocked) {
        brain.lanOwnerHandoffBlocked = false;
      }
    }
  }
  const preTurnPulsePolicy = evaluateContextPulseTurnPolicy({
    contextPulseTaint: brain.contextPulseTaint || Boolean(ctx.pendingContextPulseAside),
    nonPulseOutsideText: brain.nonPulseOutsideText,
    visualTaint: ctx.visualTaintedNow,
    audioTaint: brain.audioTaint,
  });
  ctx.antiCheatLockedNow =
    deps.desktop?.antiCheatGuard?.isVirtualHidLocked?.() === true ||
    deps.hands?.antiCheatGuard?.isVirtualHidLocked?.() === true;
  ctx.cacheBypassActive =
    message.event ||
    brain.readOutsideText ||
    // His marks are for a model to weigh, wherever it runs: never a cached answer.
    brain.turnMarks !== null ||
    preTurnPulsePolicy.cacheBypassActive ||
    ctx.visualTaintedNow ||
    brain.turnAway ||
    turnDryRun ||
    deps.config.value.handsOff ||
    ctx.antiCheatLockedNow;

  return { earlyReturn: false };
}

/**
 * Phase 3: Evaluates pre-route turn hooks and guarded semantic-cache lookup (short-circuiting
 * strictly through `guarded()` / `ToolSequenceGuard` / `AntiCheatBoundaryGuard` / `ActionLog`).
 */
export async function runPreRouteAndCachePhase(
  brain: BrainTurnRuntime,
  ctx: TurnRunContext,
): Promise<PhaseOutcome> {
  const { deps } = brain;
  const { message, signal, turnTaskId, turnDryRun, visualTaintedNow, antiCheatLockedNow } = ctx;

  const dispatchCachedToolThroughGates = async (
    toolName: string,
    args: Record<string, unknown>,
  ): Promise<string | null> => {
    await brain.waitWhileHeld(signal);
    if (signal.aborted) return null;
    if (ctx.cacheBypassActive || !CACHEABLE_SAFE_TOOLS.has(toolName)) return null;
    const cacheHost = brain.toolHost();
    const builtIns = brain.buildBuiltInTools(
      cacheHost,
      message,
      turnTaskId,
      signal,
      ctx.turnDataKinds,
      ctx.turnProvenance,
      () => ctx.assertOffMachineClipboardAllowed,
    );
    const target = builtIns[toolName];
    if (!target || typeof target.handler !== "function") return null;
    const out = await target.handler(args as never);
    return typeof out === "string" ? out : JSON.stringify(out);
  };

  if (tryConsumeBrainSecondThoughtHit(brain, ctx)) {
    return { earlyReturn: true };
  }

  const hookPipeline = deps.engine.hooks?.() ?? brain.ownTurnHooks;
  brain.ensureRuntimeTurnHooks(hookPipeline);
  ctx.hookPipeline = hookPipeline;
  const hookCtx: TurnHookContext | null =
    hookPipeline && hookPipeline.list().length > 0
      ? {
          userText: ctx.effectiveMessageText,
          spoken: message.spoken === true,
          isEvent: message.event === true,
          away: brain.turnAway,
          readOutsideText: brain.readOutsideText || visualTaintedNow,
          handsOff: deps.config.value.handsOff,
          offeredTools: [],
          usedTools: [],
          replyText: "",
          falseClaim: false,
          flags: {
            visualTaint: visualTaintedNow,
            dryRun: turnDryRun,
            antiCheatLocked: antiCheatLockedNow,
            antiCheatGuard:
              deps.desktop?.antiCheatGuard ?? deps.hands?.antiCheatGuard ?? null,
            sequenceGuard: brain.sequenceGuard,
            sequenceSession: CONVERSATION_SEQUENCE_SESSION,
            policyContext: brain.toolHost().policy(),
          },
        }
      : null;
  ctx.hookCtx = hookCtx;

  if (hookCtx && hookPipeline) {
    const routed = await hookPipeline.runBeforeRoute(hookCtx);
    ctx.routedOfferedOverride = routed.offeredTools;
    // R-3 / P4-1 Security Gate: NEVER short-circuit a semantic cache hit before `guarded()`,
    // `ToolSequenceGuard`, `AntiCheatBoundaryGuard`, `ActionLog`, and read-only enforcement!
    if (
      !ctx.cacheBypassActive &&
      hookCtx.cachedHit?.hit &&
      hookCtx.cachedHit.tool &&
      isDeterministicReadOnlyCacheDispatch(
        hookCtx.cachedHit.tool,
        hookCtx.cachedHit.args ?? {},
      )
    ) {
      const guardedResult = await dispatchCachedToolThroughGates(
        hookCtx.cachedHit.tool,
        hookCtx.cachedHit.args ?? {},
      );
      if (guardedResult !== null) {
        brain.openReply();
        brain.moodStream.push(`[[neutral]] ${guardedResult}`);
        brain.moodStream.flush();
        return { earlyReturn: true };
      }
    } else if (!ctx.cacheBypassActive && !hookCtx.cachedHit && routed.shortCircuitReply !== undefined) {
      brain.openReply();
      brain.moodStream.push(routed.shortCircuitReply);
      brain.moodStream.flush();
      return { earlyReturn: true };
    }
  }

  if (!ctx.cacheBypassActive && deps.semanticCache) {
    const cacheHostPolicy = brain.toolHost().policy();
    const hit = await deps.semanticCache.lookup(ctx.effectiveMessageText, {
      readOutsideText: brain.readOutsideText,
      visualTaint: visualTaintedNow,
      handsOff: deps.config.value.handsOff,
      away: brain.turnAway,
      dryRun: turnDryRun,
      antiCheatLocked: antiCheatLockedNow,
      sequenceGuard: brain.sequenceGuard,
      sequenceSession: CONVERSATION_SEQUENCE_SESSION,
      policyContext: cacheHostPolicy,
    });
    if (hit.hit && hit.tool) {
      const guardedResult = await dispatchCachedToolThroughGates(hit.tool, hit.args ?? {});
      if (guardedResult !== null) {
        brain.openReply();
        brain.moodStream.push(`[[neutral]] ${guardedResult}`);
        brain.moodStream.flush();
        return { earlyReturn: true };
      }
    }
  }

  return { earlyReturn: false };
}

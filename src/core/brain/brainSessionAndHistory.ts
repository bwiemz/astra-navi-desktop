import type { ChatHistoryItem } from "node-llama-cpp";
import type { HoldForWordsResult } from "../../shared/ipc.ts";
import { EARLIER_MARK, trimOldResults } from "../compaction.ts";
import { RAPPORT_MARK } from "../companionState.ts";
import { CONTEXT_PULSE_MARK } from "../contextPulse.ts";
import { KeyUnavailableError } from "../encryptedStore.ts";
import { INTERRUPTION_MARK } from "../interruptionRecord.ts";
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
import { FORM_MARK, NOTES_MARK } from "../persona.ts";
import { isQueueTaskId } from "../queueTaskId.ts";
import { CONVERSATION_SEQUENCE_SESSION } from "../riskRules.ts";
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
} from "../erasureLiveSurfaces.ts";
import {
  compileErasureTokenMatcher,
  savedTextMatches,
  type ErasureMatcher,
} from "../memory/policy.ts";
import { TONE_MARK } from "../voice/expressiveAudio.ts";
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

/** Removes the latest user turn and its reply/memory notes from context, archive, and recall. */
export async function forgetBrainLastTurn(brain: BrainTurnRuntime): Promise<{
  removed: boolean;
  userText: string | null;
  forgottenMemories: number;
}> {
  brain.interrupt();
  await brain.whenIdle();
  await brain.loadSavedConversationOnce();
  const history = brain.deps.engine.getHistory();
  let lastUserIdx = -1;
  for (let i = history.length - 1; i >= 0; i -= 1) {
    if (history[i]?.type === "user") {
      lastUserIdx = i;
      break;
    }
  }
  const record = brain.lastTurnRecord;
  if (lastUserIdx === -1 && !record) {
    return { removed: false, userText: null, forgottenMemories: 0 };
  }
  let userText = record?.userText ?? null;
  if (lastUserIdx !== -1) {
    if (userText === null) {
      const entry = history[lastUserIdx] as { type: "user"; text?: unknown } | undefined;
      if (typeof entry?.text === "string") userText = entry.text;
    }
    const remaining = history.slice(0, lastUserIdx);
    brain.deps.engine.setHistory(remaining);
    const remainingExchanges = splitHistoryExchanges(remaining).exchanges.length;
    if (brain.exchangeTaints.length > remainingExchanges) {
      brain.exchangeTaints = brain.exchangeTaints.slice(0, remainingExchanges);
    }
    brain.turnsBegun += 1;
    await brain.saveHistory();
  }
  if (record?.archived || (brain.deps.archive && lastUserIdx !== -1)) {
    const removedArchive = await brain.deps.archive?.removeLast();
    if (userText === null && removedArchive?.said) userText = removedArchive.said;
  }
  let forgottenMemories = 0;
  if (record?.startedAtIso) {
    const droppedIds = await brain.deps.memory.forgetCreatedSince(record.startedAtIso);
    forgottenMemories = droppedIds.length;
    brain.deps.recall?.drop(droppedIds);
  }
  await brain.deps.companionState?.rollbackLastTurn(record?.turnId);
  await brain.deps.openLoops?.rollbackLastTurn(record?.turnId);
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
  return { removed: true, userText, forgottenMemories };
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
  recState.pendingErasureTokenSets = [];
  recState.historyMutationVersion += 1;
  brain.savedConversationLoad = Promise.resolve();
  brain.deps.engine.setHistory([]);
  if (options.keepLoaded) brain.deps.engine.renew();
  else await brain.deps.engine.unload();
  if (options.forgetSaved) recState.forgetSaved = true;
  await saveBrainHistory(brain, { replaceAfterTransient: true });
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

interface HistoryRecoveryState {
  recoveredGeneration: number;
  replaceAfterTransientGeneration: number | null;
  activeDiskRead: { generation: number; promise: Promise<void> } | null;
  historyMutationVersion: number;
  pendingErasureTokenSets: string[][];
  /** The owner's words in what a pending erase took out of the saved conversation. */
  erasedOnRecovery: string[];
  /** He asked for the conversation to be forgotten: the next save writes over whatever is there. */
  forgetSaved: boolean;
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
      activeDiskRead: null,
      historyMutationVersion: 0,
      pendingErasureTokenSets: [],
      erasedOnRecovery: [],
      forgetSaved: false,
      saveRetry: new RetryWhenFree(async () => {
        if (brain.disposed) return;
        await saveBrainHistory(brain);
        if (stillToFinish(brain)) throw new Error("The saved conversation is still in use.");
      }),
    };
    recoveryStates.set(brain, state);
  }
  return state;
}

/** Whether a forget or an erase still waits for the saved conversation to be free. */
function stillToFinish(brain: BrainTurnRuntime): boolean {
  const state = getRecoveryState(brain);
  return state.forgetSaved || state.pendingErasureTokenSets.length > 0;
}

/** Monotonic version incremented whenever recovered disk history or erasure mutates live history. */
export function getBrainHistoryMutationVersion(brain: BrainTurnRuntime): number {
  return getRecoveryState(brain).historyMutationVersion;
}

/** At her stop: waits for the saves asked for, and tries once more what a busy file held up. */
export async function finishBrainSaves(brain: BrainTurnRuntime): Promise<void> {
  await brain.saveChain.catch(() => undefined);
  getRecoveryState(brain).saveRetry.stop();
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

  // Apply any erasures that were requested while `conversation.enc` was transiently locked
  // BEFORE merging recovered history back into live chat or persisting to disk.
  if (state.pendingErasureTokenSets.length > 0 && saved.length > 0) {
    for (const tokens of state.pendingErasureTokenSets) {
      const matcher = compileErasureTokenMatcher(tokens);
      if (matcher.tokens.length === 0) continue;
      const erased = eraseFromConversation(saved, diskTaints, matcher);
      saved = erased.items;
      diskTaints = erased.taints;
      state.erasedOnRecovery.push(...erased.erasedTexts);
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
    const liveItems = brain.deps.engine.getHistory();
    if (liveItems.length > 0) {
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

/** Hydrates saved conversation history once per launch, restoring exact taint provenance. */
export function loadBrainSavedConversationOnce(brain: BrainTurnRuntime): Promise<void> {
  if (brain.savedConversationLoad) return brain.savedConversationLoad;
  const conversation = brain.conversationsStarted;
  const state = getRecoveryState(brain);
  // Wait for any prior queued save before starting disk read so concurrent save-time recovery
  // and turn-start load never double-merge, WITHOUT putting this read onto `brain.saveChain`
  // (otherwise `newConversation()` saving generation N+1 would deadlock on generation N's read).
  const priorSave = brain.saveChain.catch(() => undefined);
  let resolveActiveRead!: () => void;
  const activeReadPromise = new Promise<void>((resolve) => {
    resolveActiveRead = resolve;
  });
  const loadWork = priorSave.then(async () => {
    if (brain.conversationsStarted !== conversation) return;
    if (state.recoveredGeneration === conversation) return;
    if (state.replaceAfterTransientGeneration === conversation) return;
    const activeEntry = { generation: conversation, promise: activeReadPromise };
    state.activeDiskRead = activeEntry;
    try {
      const recoveringFromTransient = brain.getHistoryDocument().hasTransientReadFailure();
      const loaded = await brain.loadHistory();
      if (brain.conversationsStarted !== conversation) return;
      if (loaded.transientReadFailed) {
        // Allow future turns/saves/erasures to retry once the transient lock clears.
        brain.savedConversationLoad = null;
        return;
      }
      const shouldMergeLive =
        recoveringFromTransient && brain.deps.engine.getHistory().length > 0;
      applyRecoveredDiskHistory(brain, loaded, shouldMergeLive);
      state.recoveredGeneration = conversation;
    } finally {
      if (state.activeDiskRead === activeEntry) state.activeDiskRead = null;
      resolveActiveRead();
    }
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

/** Lets go of what a later turn would take up again of words that are erased. */
function dropWorkingWords(brain: BrainTurnRuntime, matcher: ErasureMatcher): void {
  const holds = (words: string | null | undefined): boolean => matcher.matches(words ?? "");
  brain.savedTasks.eraseHolding((args) => savedTextMatches(matcher, args));
  brain.ownerWordsThisConversation = brain.ownerWordsThisConversation.filter(
    (entry) => !holds(entry.words),
  );
  if (holds(brain.lastTurnOwnWords?.words)) brain.lastTurnOwnWords = null;
  if (holds(brain.requestOwnWords)) brain.requestOwnWords = "";
  if (holds(brain.saidBefore)) brain.saidBefore = undefined;
  if (holds(brain.lastTurnRecord?.userText)) brain.lastTurnRecord = null;
  const offer = brain.pendingOffer;
  if (offer && holds(`${offer.words}\n${offer.done}`)) brain.pendingOffer = null;
  const ask = brain.turnAsk;
  if (
    ask &&
    holds([ask.words, ask.shown, ...ask.done, ...ask.calls.map((call) => call.result)].join("\n"))
  ) {
    brain.turnAsk = null;
    brain.cutCall = null;
    brain.inFlight = null;
  }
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
  if (matcher.tokens.length === 0) return { executed: false, purgedCount: 0, residualCount: 0 };
  await brain.hold();
  const state = getRecoveryState(brain);
  const historyDoc = brain.getHistoryDocument();
  const tokens = [...matcher.tokens];
  const erasedTexts: string[] = [];
  let purgedCount = 0;
  try {
    await brain.loadSavedConversationOnce();
    dropWorkingWords(brain, matcher);
    const told = brain.toldAsleep.filter((entry) => matcher.matches(entry.text));
    brain.toldAsleep = brain.toldAsleep.filter((entry) => !told.includes(entry));
    const live = eraseFromConversation(
      brain.deps.engine.getHistory(),
      brain.exchangeTaints,
      matcher,
    );
    if (live.count > 0) {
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
    state.pendingErasureTokenSets.push(tokens);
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
    state.pendingErasureTokenSets = state.pendingErasureTokenSets.filter((set) => set !== tokens);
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
  for (const tokens of state.pendingErasureTokenSets) {
    const matcher = compileErasureTokenMatcher(tokens);
    await history.dropKeptAside((text) => savedTextMatches(matcher, text));
    // What she made of a message that is only now erased goes with it.
    if (state.erasedOnRecovery.length > 0) {
      await brain.deps.learner?.purgeJournalForErasure(tokens, state.erasedOnRecovery);
      await brain.deps.companionState?.purgeForErasure(tokens, state.erasedOnRecovery);
    }
  }
  state.pendingErasureTokenSets = [];
  state.erasedOnRecovery = [];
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
      const activeRead = state.activeDiskRead;
      if (activeRead !== null && activeRead.generation === startConversation) {
        await activeRead.promise.catch(() => undefined);
      }
      const replaceNow =
        replaceAfterTransient ||
        (state.replaceAfterTransientGeneration !== null &&
          state.replaceAfterTransientGeneration === startConversation);
      let payload = initialPayload;
      if (state.forgetSaved) {
        await history.replace(buildConversationEnvelopePayload(brain));
        state.forgetSaved = false;
        state.pendingErasureTokenSets = [];
        state.saveRetry.settle();
        return;
      }
      if (history.hasTransientReadFailure()) {
        let diskText: string | null;
        try {
          diskText = await history.read();
        } catch (error) {
          console.warn(
            `[brain] conversation save deferred; "${history.sealedName}" is still unreadable and was not overwritten:`,
            error,
          );
          return;
        }
        if (
          diskText !== null &&
          !replaceNow &&
          state.recoveredGeneration !== startConversation &&
          brain.conversationsStarted === startConversation
        ) {
          try {
            const recovered = parseDiskHistoryText(diskText, history);
            applyRecoveredDiskHistory(brain, recovered, true);
            state.recoveredGeneration = startConversation;
            brain.savedConversationLoad = Promise.resolve();
            payload = buildConversationEnvelopePayload(brain);
          } catch (error) {
            history.keepAsideOnNextWrite();
            console.warn(
              "[brain] recovered saved conversation could not be parsed; keeping aside before saving:",
              error,
            );
          }
        } else if (brain.conversationsStarted === startConversation) {
          // Disk was either empty, already recovered, or intentionally replaced after newConversation().
          payload = buildConversationEnvelopePayload(brain);
        }
      }
      await history.write(payload);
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

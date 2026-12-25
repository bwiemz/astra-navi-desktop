import { existsSync } from "node:fs";
import type { ChatHistoryItem } from "node-llama-cpp";
import type { HoldForWordsResult } from "../../shared/ipc.ts";
import { EARLIER_MARK, trimOldResults } from "../compaction.ts";
import { RAPPORT_MARK } from "../companionState.ts";
import { CONTEXT_PULSE_MARK } from "../contextPulse.ts";
import { KeyUnavailableError } from "../encryptedStore.ts";
import { INTERRUPTION_MARK } from "../interruptionRecord.ts";
import { isTransientSealedReadError, type SealedDocument } from "../sealedFile.ts";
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
  evaluateExchangeForErasure,
  extractErasureSearchTextFromExchange,
  stripAppSideMarkLines,
  type LiveSurfaceExcerpt,
  type LiveSurfacePreview,
  type LiveSurfacePurgeResult,
} from "../erasureLiveSurfaces.ts";
import { compileErasureTokenMatcher } from "../memory/policy.ts";
import { withoutSecrets } from "../secrets.ts";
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

/** Resets conversation state while leaving long-term memory untouched. */
export async function resetBrainNewConversation(
  brain: BrainTurnRuntime,
  options: { keepLoaded?: boolean } = {},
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
  await saveBrainHistory(brain, { replaceAfterTransient: true });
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
    };
    recoveryStates.set(brain, state);
  }
  return state;
}

/** Monotonic version incremented whenever recovered disk history or erasure mutates live history. */
export function getBrainHistoryMutationVersion(brain: BrainTurnRuntime): number {
  return getRecoveryState(brain).historyMutationVersion;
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
      const purged = purgeMatchingExchangesFromList(saved, diskTaints, matcher);
      if (purged.purgedCount > 0) {
        saved = purged.keptHistory;
        diskTaints = purged.keptTaints;
      }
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
  const { exchanges } = splitHistoryExchanges(brain.deps.engine.getHistory());
  const excerpts: LiveSurfaceExcerpt[] = [];
  // Told while her model slept, and still to be read before it may enter the conversation.
  let count = brain.toldAsleep.filter((one) => matcher.matches(one.text)).length;
  for (let i = 0; i < exchanges.length; i += 1) {
    const exchange = exchanges[i] ?? [];
    const hay = extractErasureSearchTextFromExchange(exchange);
    if (matcher.matches(hay)) {
      count += 1;
      if (excerpts.length < 5) {
        const userEntry = exchange.find((e) => e.type === "user") as { text?: unknown } | undefined;
        const raw = typeof userEntry?.text === "string" ? stripAppSideMarkLines(userEntry.text) : hay;
        excerpts.push({
          surface: "conversation",
          id: `conv:${i}`,
          snippet: withoutSecrets(raw.replace(/\s+/g, " ").trim()).slice(0, 120),
        });
      }
    }
  }
  return { count, excerpts };
}

function purgeMatchingExchangesFromList(
  history: readonly ChatHistoryItem[],
  taints: readonly TurnTaintProvenance[] | null,
  matcher: ReturnType<typeof compileErasureTokenMatcher>,
): {
  purgedCount: number;
  keptHistory: ChatHistoryItem[];
  keptTaints: TurnTaintProvenance[];
} {
  const { leading, exchanges } = splitHistoryExchanges(history);
  const keptItems: ChatHistoryItem[] = [];
  const keptTaints: TurnTaintProvenance[] = [];
  let purgedCount = 0;
  for (let i = 0; i < exchanges.length; i += 1) {
    const exchange = exchanges[i] ?? [];
    const evalRes = evaluateExchangeForErasure(
      exchange as Array<ChatHistoryItem & { type?: string; text?: unknown }>,
      matcher,
    );
    if (evalRes.action === "drop") {
      purgedCount += 1;
    } else if (evalRes.action === "scrub") {
      purgedCount += 1;
      keptItems.push(...(evalRes.exchange as ChatHistoryItem[]));
      const priorTaint = taints?.[i];
      if (priorTaint) {
        keptTaints.push({ ...priorTaint });
      }
    } else {
      keptItems.push(...exchange);
      const priorTaint = taints?.[i];
      if (priorTaint) {
        keptTaints.push({ ...priorTaint });
      }
    }
  }
  return { purgedCount, keptHistory: [...leading, ...keptItems], keptTaints };
}

/** Purges matching exchanges from live brain history and persists the cleaned `conversation.enc`. */
export async function purgeBrainConversationForErasure(
  brain: BrainTurnRuntime,
  matchTokens: readonly string[],
): Promise<LiveSurfacePurgeResult> {
  const matcher = compileErasureTokenMatcher(matchTokens);
  if (matcher.tokens.length === 0) return { executed: false, purgedCount: 0, residualCount: 0 };
  const acquiredHold = !brain.held;
  if (acquiredHold) {
    await brain.hold();
  } else {
    brain.interrupt();
    await brain.whenIdle();
    await brain.saveChain.catch(() => undefined);
  }
  try {
    await brain.loadSavedConversationOnce();
    const historyDoc = brain.getHistoryDocument();
    const toldKept = brain.toldAsleep.filter((one) => !matcher.matches(one.text));
    let totalPurged = brain.toldAsleep.length - toldKept.length;
    brain.toldAsleep = toldKept;
    let diskResidual = 0;

    for (let pass = 0; pass < 2; pass += 1) {
      const history = brain.deps.engine.getHistory();
      const liveRes = purgeMatchingExchangesFromList(
        history,
        brain.exchangeTaints.length > 0 ? brain.exchangeTaints : null,
        matcher,
      );
      if (liveRes.purgedCount > 0) {
        totalPurged += liveRes.purgedCount;
        brain.deps.engine.setHistory(liveRes.keptHistory);
        brain.deps.engine.refresh?.();
        if (brain.exchangeTaints.length > 0) {
          brain.exchangeTaints = liveRes.keptTaints;
        }
        getRecoveryState(brain).historyMutationVersion += 1;
        brain.turnsBegun += 1;
        await brain.saveHistory();
      } else if (historyDoc.hasTransientReadFailure()) {
        // Retry loading/merging once before verifying disk residual.
        await brain.saveHistory();
      }

      if (!historyDoc.sealed && !existsSync(historyDoc.plainFile)) {
        diskResidual = 0;
        break;
      }

      let diskText: string | null = null;
      try {
        diskText = await historyDoc.read();
      } catch (error) {
        if (isTransientSealedReadError(error) || error instanceof KeyUnavailableError) {
          // Queue this erasure so when `conversation.enc` unlocks and merges back in,
          // matching exchanges are stripped before reaching live history or disk.
          getRecoveryState(brain).pendingErasureTokenSets.push([...matcher.tokens]);
          const liveResidual = previewBrainConversationErasure(brain, matchTokens).count;
          return {
            executed: false,
            purgedCount: totalPurged,
            residualCount: Math.max(liveResidual, 1),
          };
        }
        // Damaged file cannot be verified as clean.
        const liveResidual = previewBrainConversationErasure(brain, matchTokens).count;
        return {
          executed: false,
          purgedCount: totalPurged,
          residualCount: Math.max(liveResidual, 1),
        };
      }

      if (diskText === null) {
        diskResidual = 0;
        break;
      }

      let parsedDisk: ParsedHistoryLoad;
      try {
        parsedDisk = parseDiskHistoryText(diskText, historyDoc);
      } catch {
        const liveResidual = previewBrainConversationErasure(brain, matchTokens).count;
        return { executed: false, purgedCount: totalPurged, residualCount: liveResidual };
      }
      const diskRes = purgeMatchingExchangesFromList(parsedDisk.items, parsedDisk.turnTaints, matcher);
      diskResidual = diskRes.purgedCount;
      if (diskRes.purgedCount === 0) {
        break;
      }
      // Strip newly discovered on-disk matches directly and re-verify on the next pass.
      totalPurged += diskRes.purgedCount;
      const diskPayload = JSON.stringify({
        version: 2,
        localOnly: parsedDisk.localOnly,
        ...(parsedDisk.lanOwnerHandoffBlocked !== undefined
          ? { lanOwnerHandoffBlocked: parsedDisk.lanOwnerHandoffBlocked }
          : {}),
        items: diskRes.keptHistory,
        turnTaints:
          parsedDisk.turnTaints !== null &&
          parsedDisk.turnTaints.length === splitHistoryExchanges(parsedDisk.items).exchanges.length
            ? diskRes.keptTaints
            : [],
      });
      await historyDoc.write(diskPayload);
      diskResidual = 0;
    }

    const liveResidual = previewBrainConversationErasure(brain, matchTokens).count;
    // Final disk confirmation when we rewrote the disk directly.
    if (historyDoc.sealed || existsSync(historyDoc.plainFile)) {
      try {
        const finalText = await historyDoc.read();
        if (finalText !== null) {
          const parsedFinal = parseDiskHistoryText(finalText, historyDoc);
          diskResidual = purgeMatchingExchangesFromList(
            parsedFinal.items,
            parsedFinal.turnTaints,
            matcher,
          ).purgedCount;
        }
      } catch {
        return { executed: false, purgedCount: totalPurged, residualCount: Math.max(liveResidual, 1) };
      }
    }
    return {
      executed: true,
      purgedCount: totalPurged,
      residualCount: Math.max(liveResidual, diskResidual),
    };
  } finally {
    if (acquiredHold) {
      brain.release();
    }
  }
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
        state.pendingErasureTokenSets = [];
      }
    })
    .catch((error: unknown) => console.warn("[brain] could not save the conversation:", error));
  return brain.saveChain;
}

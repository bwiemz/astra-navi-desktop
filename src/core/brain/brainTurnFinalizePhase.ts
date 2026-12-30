import { replaceInternalCaptain } from "../characterLayer.ts";
import type { ConformalAbstentionDecision } from "../conformalCalibration.ts";
import { plainTurnError } from "../contextFit.ts";
import { stripFoldedBranchMarkup } from "../contextFolding.ts";
import { computeCostUsd, disclosedKindsForTool } from "../costAudit.ts";
import { CLAIM_CHECK, checkReply } from "../followThrough.ts";
import { doneLine } from "../interruptionRecord.ts";
import { failureWords } from "../failureWords.ts";
import { withoutSecrets } from "../learner.ts";
import {
  isLoopbackProbeUrl,
  LlamaHiddenStateProbeClient,
  type HiddenStateProbeEvaluation,
} from "../llamaHiddenStateProbe.ts";
import { describeCallFailure } from "../modelCallGate.ts";
import { scrubAudioBuffer } from "../omniAudioInput.ts";
import { offMachineConsentKey, stripThinkingBlocks } from "../openaiBackend.ts";
import type { ProviderKind, ProviderLocality } from "../providers/types.ts";
import { APPROVAL_BUDGET_PAUSE_MESSAGE } from "../riskRules.ts";
import { saveOfferLine, shouldOfferSave } from "../savedTasks.ts";
import { toldOfBefore } from "./toldOfBefore.ts";
import { noteOfFailedLookUp } from "../runtimeTruth/failedLookUps.ts";
import { noteOnWhatIsNotInTheText } from "../runtimeTruth/notInTheText.ts";
import { withNote } from "../runtimeTruth/replyCut.ts";
import { classifyError } from "../selfRepair/signature.ts";
import {
  FOLDED_BRANCH_ECHO_SAFE_FALLBACK,
  resolveMaxAutoContinuations,
  shouldAutoContinueStepLimitedTurn,
  STEP_LIMIT_CONTINUATION_PROMPT,
} from "../sharedToolLoop.ts";
import { aggregateTurnStepTelemetry } from "../ttcRouter.ts";
import { BUDGET_WRAP_UP_PROMPT, WRAP_UP_LINES } from "../turnBudget.ts";
import { applyTurnOutcomeHonesty, type TurnHookContext } from "../turnHooks.ts";
import {
  callsInOrder,
  keptForFollowUp,
  mayBeHerBrain,
  readFromOutside,
  TURNS_A_TOOL_STAYS_ON_OFFER,
  withoutUnsavedResults,
} from "./brainHelpers.ts";
import { markCutOffExchanges } from "./brainForgetLastTurn.ts";
import { syncPostTurnStateHelper } from "./brainToolLoopHelpers.ts";
import type {
  BrainFollowUpEntry,
  BrainTurnRuntime,
  TurnRunContext,
} from "./brainTurnRuntime.ts";

/** Why a check stepped in, without the brackets that name his files and quote what tools answered. */
function reasonForTheLog(reason: string): string {
  return reason.replace(/^(Runtime truth guard: [^(]*)\([^]*$/, "$1").trim();
}

/**
 * Phase 8: Executes follow-through checks, outcome-honesty hooks, wrap-up / empty-reply /
 * folded-branch / auto-continuation scheduling, save-task offers, tool-recency updates,
 * post-turn state synchronization, and `beforeCommit` hooks.
 */
export async function runFollowThroughAndRecoveriesPhase(
  brain: BrainTurnRuntime,
  ctx: TurnRunContext,
): Promise<void> {
  const { deps } = brain;
  const {
    message,
    signal,
    session,
    functions,
    everyTool,
    notes,
    onScreen,
    offerSaveTask,
    isNonCorrectionEvent,
    turnDryRun,
    budget,
    budgetStop,
    hookCtx,
    hookPipeline,
    effectiveMaxToolSteps,
    wantsConformalCapture,
    turnLogprobs,
    strictCfg,
  } = ctx;

  const { followUps, falseClaim: checkFalseClaim } = ctx.conformalAbstained
    ? { followUps: [] as BrainFollowUpEntry[], falseClaim: true }
    : await checkReply({
        message,
        reply: brain.replyText,
        rawReply: ctx.rawFullReplyForFollowThrough,
        unmatchedCompletionClaim: ctx.unmatchedCompletionClaim,
        saidBeforeLastTool: brain.saidBeforeLastTool,
        steps: brain.steps,
        toolsDone: brain.toolsDone,
        actionsRun: brain.actionsRun,
        refused: brain.turnRefused,
        taskSaved: brain.turnSavedTask,
        repairAsked: brain.turnRepairActed.size > 0,
        repairActed: [...brain.turnRepairActed],
        repairDeclined: [...brain.turnRepairDeclined],
        answeredSaveOffer: offerSaveTask,
        language: deps.config.value.language,
        handsOff: deps.config.value.handsOff,
        hadNotes: notes !== null,
        hasSavedNotes: deps.memory.all().length > 0,
        ...(message.event ? {} : toldOfBefore(ctx.effectiveMessageText, ctx.rawFullReplyForFollowThrough, ctx.earlierFiles, ctx.unmatchedCompletionClaim)),
        onScreen,
        turnsSinceTool: brain.turnsSinceTool,
        offeredFewer: brain.offeredFewer,
        userAddress: deps.config.value.character.userAddress,
        has: (tool) => Object.hasOwn(everyTool, tool),
        offered: (tool) => Object.hasOwn(functions, tool),
        offeredCount: Object.keys(functions).length,
        aborted: () => signal.aborted,
        userWentOn: () => brain.backlog.some((waiting) => !waiting.event),
        onEpistemicDecision: (record) => brain.recordEpistemicDecision(record),
        secondLook: async () => {
          if (!session) return null;
          try {
            const answer = await session.decide(CLAIM_CHECK, {
              functions,
              signal,
              ...({ beforeModelStep: ctx.beforeModelStep ?? undefined } as Record<string, unknown>),
            });
            deps.lab?.onClaimCheck?.(answer.claimed.value, ctx.rawFullReplyForFollowThrough);
            return answer.claimed.value;
          } catch (error) {
            if (!signal.aborted) {
              console.warn("[brain] the follow-through check could not run:", error);
              brain.tracedChecks.push({ found: "check-failed", did: "skipped" });
            }
            return null;
          }
        },
      });
  ctx.followUps = followUps;

  if (ctx.guardReason !== null && !signal.aborted) {
    console.warn(`[brain] her reply did not hold up against the turn: ${reasonForTheLog(ctx.guardReason)}`);
  }

  let falseClaim = checkFalseClaim || ctx.preFlushGuarded;
  let honestyEvaluated = false;
  if (hookCtx && hookPipeline && !signal.aborted) {
    hookCtx.usedTools = brain.turnTools.map((record) => record.tool);
    hookCtx.tracedCalls = [...brain.tracedCalls];
    hookCtx.replyText = brain.replyText;
    hookCtx.falseClaim = falseClaim;
    if (brain.tracedCalls.length > 0) {
      hookCtx.flags.lastToolInput = brain.tracedCalls[brain.tracedCalls.length - 1]?.input;
    }
    const afterPlan = await hookPipeline.runAfterPlan(hookCtx);
    if (afterPlan.outcomeHonesty) {
      honestyEvaluated = true;
      if (afterPlan.guardedReplyText !== undefined) {
        brain.replyText = afterPlan.guardedReplyText;
        falseClaim = true;
      }
      if (afterPlan.cautionNotice && ctx.guardReason === null) {
        deps.emit({ type: "caution", message: afterPlan.cautionNotice });
      }
    }
    if (afterPlan.characterStateFrame) {
      brain.moodStream.pushCharacterState(afterPlan.characterStateFrame);
    }
  }
  if (
    !honestyEvaluated &&
    !signal.aborted &&
    !isNonCorrectionEvent &&
    brain.tracedCalls.length > 0
  ) {
    const honestyCtx: Pick<
      TurnHookContext,
      | "replyText"
      | "falseClaim"
      | "tracedCalls"
      | "outcomeLedger"
      | "outcomeHonesty"
      | "characterStateFrame"
      | "flags"
    > = {
      replyText: brain.replyText,
      falseClaim,
      tracedCalls: brain.tracedCalls,
      flags: {},
    };
    const decision = applyTurnOutcomeHonesty(honestyCtx);
    if (decision.guardedReplyText !== undefined) {
      brain.replyText = decision.guardedReplyText;
      falseClaim = true;
    }
    if (decision.cautionNotice && ctx.guardReason === null) {
      deps.emit({ type: "caution", message: decision.cautionNotice });
    }
  }

  const hasVisibleNonStreamReturn =
    !ctx.receivedTextChunk &&
    typeof ctx.rawPromptReturn === "string" &&
    stripFoldedBranchMarkup(stripThinkingBlocks(ctx.rawPromptReturn))
      .replace(/\[\[\s*[a-z]{3,14}\s*\]\]/gi, " ")
      .trim().length > 0;

  const wrapUp =
    !signal.aborted &&
    !message.wrapUp &&
    (budgetStop.ended ||
      (budget?.isStopped() === true &&
        ((!brain.replyHasText && !hasVisibleNonStreamReturn) ||
          followUps.some((followUp) => followUp.correction !== undefined))));
  ctx.wrapUp = wrapUp;

  const foldedCorrections: string[] = [];
  for (const followUp of followUps) {
    brain.tracedChecks.push({
      found: followUp.found,
      did: wrapUp && followUp.correction ? "wrap-up" : followUp.did,
    });
    if (followUp.notice !== undefined) {
      deps.emit({ type: "caution", message: followUp.notice });
    }
    if (followUp.correction && wrapUp) {
      const line = WRAP_UP_LINES[followUp.found];
      if (line !== undefined && !foldedCorrections.includes(line)) foldedCorrections.push(line);
    } else if (followUp.correction && !signal.aborted && !brain.activeTurnApprovalBudgetPaused) {
      brain.queueFollowUp({
        text: followUp.correction.text,
        spoken: message.spoken,
        event: true,
        correction: true,
        ...(followUp.correction.lookup ? { lookup: true } : {}),
        ...(followUp.correction.keep ? { keep: true } : {}),
        ...(followUp.correction.hintTool ? { hintTool: followUp.correction.hintTool } : {}),
        ...keptForFollowUp(message, brain.tracedCalls),
      });
    }
  }
  if (wrapUp) {
    brain.queueFollowUp({
      text: [...foldedCorrections, BUDGET_WRAP_UP_PROMPT].join("\n\n"),
      spoken: message.spoken,
      event: true,
      correction: true,
      wrapUp: true,
      ...(followUps.some((followUp) => followUp.correction?.keep === true) ? { keep: true } : {}),
      ...keptForFollowUp(message, brain.tracedCalls),
    });
  }

  // A second go is told of the calls before it, and says it then.
  const isSaidLater = followUps.some((f) => f.notice !== undefined || f.correction !== undefined);
  const honestNote =
    ctx.honestNote ??
    (signal.aborted || isSaidLater || wrapUp || isNonCorrectionEvent || ctx.conformalAbstained
      ? null
      : (noteOfFailedLookUp(
          [...(message.earlierCalls ?? []), ...ctx.heldCalls, ...brain.tracedCalls],
          brain.replyText,
          brain.requestOwnWords || ctx.effectiveMessageText,
          deps.config.value.language,
        ) ??
        noteOnWhatIsNotInTheText(brain.replyText, {
          history: deps.engine.getHistory(),
          instructions: () => brain.instructions(ctx.activeLocality ?? undefined),
          request: brain.requestOwnWords || ctx.effectiveMessageText,
          language: deps.config.value.language,
        })));
  if (honestNote !== null && !signal.aborted && !isSaidLater) {
    // Through her own stream, so that he hears what he sees.
    brain.moodStream.addToEnded(withNote(brain.replyText, honestNote).slice(brain.replyText.length));
    ctx.verifiedMutated = true;
  }

  // A line of the app's that stays in the talk is copied again in the next reply.
  const tookOutLines = brain.moodStream.takeCutLines();
  if (
    !signal.aborted &&
    (ctx.verifiedMutated || ctx.spokenSanitized || tookOutLines) &&
    typeof deps.engine.setHistory === "function"
  ) {
    const hist = deps.engine.getHistory();
    const lastIdx = hist.length - 1;
    const lastItem = lastIdx >= 0 ? hist[lastIdx] : undefined;
    if (lastItem && lastItem.type === "model" && Array.isArray(lastItem.response)) {
      const nonStringParts = lastItem.response.filter((part) => typeof part !== "string");
      const saw = brain.replyText.trim().length > 0 ? [brain.replyText] : [];
      // Where all she wrote after a call was a thought, he saw nothing, and is answered anew.
      if (saw.length > 0 || (tookOutLines && nonStringParts.length > 0)) {
        const updated = [...hist];
        updated[lastIdx] = { ...lastItem, response: [...nonStringParts, ...saw] };
        deps.engine.setHistory(updated);
      }
    }
  }
  if (!signal.aborted && message.event && !message.correction) {
    brain.moodStream.flush();
    if (!brain.replyHasText) {
      deps.emit({ type: "caution", message: ctx.effectiveMessageText.slice(0, 600) });
    }
  }
  if (
    !signal.aborted &&
    brain.activeTurnApprovalBudgetPaused &&
    !brain.replyHasText &&
    !hasVisibleNonStreamReturn
  ) {
    brain.openReply();
    brain.moodStream.push(`${APPROVAL_BUDGET_PAUSE_MESSAGE}.`);
    brain.moodStream.flush();
  }

  const willQueueEmptyOrFoldRetry =
    !wrapUp &&
    !signal.aborted &&
    !message.event &&
    !message.correction &&
    !message.emptyRetry &&
    !brain.replyHasText &&
    !hasVisibleNonStreamReturn &&
    (ctx.receivedTextChunk ||
      ctx.receivedResponseChunk ||
      brain.toolsDone > 0 ||
      ctx.sawFoldedBranchEcho) &&
    !brain.turnRefused &&
    !followUps.some((followUp) => followUp.correction !== undefined) &&
    !brain.backlog.some((waiting) => !waiting.event);

  if (!signal.aborted && ctx.sawFoldedBranchEcho && typeof deps.engine.setHistory === "function") {
    const hist = deps.engine.getHistory();
    const cleaned = hist
      .map((item) => {
        if (item.type !== "model" || !Array.isArray(item.response)) return item;
        const parts = item.response
          .map((part) => (typeof part === "string" ? stripFoldedBranchMarkup(part) : part))
          .filter((part) => (typeof part === "string" ? part.length > 0 : true));
        return { ...item, response: parts };
      })
      .filter((item) => !(item.type === "model" && item.response.length === 0));
    if (!willQueueEmptyOrFoldRetry && !wrapUp && !brain.replyHasText && brain.toolsDone === 0) {
      while (cleaned.length > 0 && cleaned.at(-1)?.type === "user") {
        cleaned.pop();
      }
    }
    deps.engine.setHistory(cleaned);
  }
  if (
    !signal.aborted &&
    ctx.sawFoldedBranchEcho &&
    message.emptyRetry &&
    !brain.replyHasText &&
    !hasVisibleNonStreamReturn
  ) {
    brain.openReply();
    brain.moodStream.push(FOLDED_BRANCH_ECHO_SAFE_FALLBACK);
    brain.moodStream.flush();
  }
  if (willQueueEmptyOrFoldRetry) {
    const recoveryBase = ctx.sawFoldedBranchEcho
      ? "Your last reply echoed internal context-archive XML markup instead of a real response. Never output context-archive tags. Answer Captain's last message directly in plain text or call a tool now."
      : brain.toolsDone > 0
        ? message.spoken
          ? "Your last reply came out empty after running a tool, so Captain heard nothing. Answer Captain's last message now using the tool result you already have, in one or two plain spoken sentences without code blocks or lists."
          : "Your last reply came out empty after running a tool, so Captain saw nothing. Answer Captain's last message directly now using the tool result you already have."
        : message.spoken
          ? "Your last reply came out empty, so Captain heard nothing. Answer Captain's last message directly now in one or two plain spoken sentences without code blocks or lists."
          : "Your last reply came out empty, so Captain saw nothing. Answer Captain's last message directly now.";
    const recoveryText = replaceInternalCaptain(
      recoveryBase,
      deps.config.value.character.userAddress,
    );
    falseClaim = true;
    brain.queueFollowUp({
      text: recoveryText,
      spoken: message.spoken,
      event: true,
      correction: true,
      emptyRetry: true,
      emptyRetryHadTools: brain.toolsDone > 0,
      ...keptForFollowUp(message, brain.tracedCalls),
    });
  }

  const loopStats = ctx.loopGuard?.stats();
  const maxAutoContinuations = resolveMaxAutoContinuations(deps.maxAutoContinuations);
  const currentContinuationIndex = message.continuationIndex ?? 0;
  const hasQueuedContinuationOrFollowUp =
    followUps.some((followUp) => followUp.correction !== undefined) ||
    brain.backlog.some(
      (waiting) => waiting.ticket !== undefined && waiting.ticket === message.ticket,
    );
  if (
    !budget?.isStopped() &&
    !brain.activeTurnApprovalBudgetPaused &&
    !brain.approvalBudget.isTripped() &&
    shouldAutoContinueStepLimitedTurn({
      aborted: signal.aborted,
      spoken: message.spoken,
      dryRun: turnDryRun,
      isEvent: message.event,
      isContinuation: message.continuation === true,
      isEmptyRetry: message.emptyRetry === true,
      continuationIndex: currentContinuationIndex,
      maxAutoContinuations,
      stepsExecuted: brain.steps,
      stepLimit: effectiveMaxToolSteps,
      successfulToolCalls: brain.toolsDone,
      loopGuardBreaks: loopStats ? loopStats.loopBreaks + Number(loopStats.goingInCircles) : 0,
      userDeclined: brain.turnRefused,
      hasPendingFollowUp: hasQueuedContinuationOrFollowUp,
      hasWaitingUserMessage: brain.backlog.some((waiting) => !waiting.event),
      replyText: brain.replyText,
    })
  ) {
    const nextIndex = currentContinuationIndex + 1;
    brain.tracedChecks.push({ found: "stopped", did: "again" });
    deps.emit({
      type: "activity",
      label: `Continuing multi-step work (segment ${nextIndex + 1}/${maxAutoContinuations + 1})`,
    });
    brain.queueFollowUp({
      text: STEP_LIMIT_CONTINUATION_PROMPT,
      spoken: false,
      event: true,
      correction: true,
      continuation: true,
      continuationIndex: nextIndex,
      ...keptForFollowUp(message, brain.tracedCalls),
    });
  }

  if (
    !signal.aborted &&
    !turnDryRun &&
    !message.event &&
    !ctx.isQueuedBackgroundTask &&
    !brain.turnBudget?.isStopped() &&
    !message.correction &&
    !message.emptyRetry &&
    !falseClaim &&
    !followUps.some((followUp) => followUp.correction !== undefined) &&
    !brain.backlog.some((waiting) => waiting.correction === true)
  ) {
    brain.savedTasks.noteLatches(brain.currentLatchState());
    if (shouldOfferSave(brain.savedTasks)) {
      const line = `\n\n${saveOfferLine(deps.config.value.language, brain.replyText)}`;
      brain.replyHasText = true;
      brain.replyText += line;
      deps.emit({ type: "text", delta: line });
      try {
        const history = deps.engine.getHistory();
        const last = history.at(-1);
        if (last?.type === "model") {
          const parts = last.response;
          const tail = parts.at(-1);
          const response =
            typeof tail === "string"
              ? [...parts.slice(0, -1), `${tail}${line}`]
              : [...parts, line.trimStart()];
          deps.engine.setHistory([...history.slice(0, -1), { ...last, response }]);
        }
      } catch (error) {
        console.warn("[brain] could not put the offer into the conversation:", error);
      }
      brain.savedTasks.markOffered();
      brain.saveOfferPending = true;
    }
  }

  if (!signal.aborted && !message.event) {
    const used = brain.turnTools.map((record) => record.tool);
    const usedBuiltins = used.filter((t) => !t.startsWith("mcp:"));
    const usedMcp = used.filter((t) => t.startsWith("mcp:"));
    const pickedBuiltins = brain.pickedOut.filter((t) => !t.startsWith("mcp:"));
    const pickedMcp = brain.pickedOut.filter((t) => t.startsWith("mcp:"));
    brain.toolsOfLate.push([...new Set([...usedBuiltins, ...pickedBuiltins])]);
    while (brain.toolsOfLate.length > TURNS_A_TOOL_STAYS_ON_OFFER) brain.toolsOfLate.shift();
    brain.usedMcpOfLate.push([...new Set(usedMcp)]);
    while (brain.usedMcpOfLate.length > TURNS_A_TOOL_STAYS_ON_OFFER) brain.usedMcpOfLate.shift();
    brain.pickedMcpLastTurn = [...new Set(pickedMcp)];
    brain.saidBefore = ctx.effectiveMessageText.slice(0, 400);
  } else if (!signal.aborted && message.correction) {
    const last = brain.toolsOfLate.at(-1);
    const lastMcp = brain.usedMcpOfLate.at(-1);
    for (const record of brain.turnTools) {
      if (record.tool.startsWith("mcp:")) {
        if (lastMcp && !lastMcp.includes(record.tool)) lastMcp.push(record.tool);
      } else if (last && !last.includes(record.tool)) {
        last.push(record.tool);
      }
    }
  }
  if (!signal.aborted && brain.toolsDone > 0 && (!message.event || message.correction)) {
    brain.turnsSinceTool = 0;
  } else if (!signal.aborted && !message.event) {
    brain.turnsSinceTool += 1;
  }

  if (!signal.aborted) {
    await syncPostTurnStateHelper({
      deps,
      message,
      effectiveMessageText: ctx.effectiveMessageText,
      falseClaim,
      turnDryRun,
      exchangesBeforeTurn: ctx.exchangesBeforeTurn,
      taintBeforeTurn: ctx.taintBeforeTurn,
      exchangeTaints: brain.exchangeTaints,
      setExchangeTaints: (next) => {
        brain.exchangeTaints = next;
      },
      setLastTurnRecord: (rec) => {
        brain.lastTurnRecord = rec;
      },
      turnRecordId: ctx.turnRecordId,
      traceBegan: ctx.traceBegan,
      turnReadUnsaved: brain.turnReadUnsaved,
      turnReadLocalOnly: brain.turnReadLocalOnly,
      turnRefused: brain.turnRefused,
      turnAway: brain.turnAway,
      antiCheatLockedNow: ctx.antiCheatLockedNow,
      readOutsideText: brain.readOutsideText,
      externalOutsideText: brain.externalOutsideText,
      nonPulseOutsideText: brain.nonPulseOutsideText,
      visualTaint: brain.visualTaint,
      audioTaint: brain.audioTaint,
      contextPulseTaint: brain.contextPulseTaint,
      hasContextPulseAside: Boolean(ctx.contextPulseAside),
      offeredNow: brain.offeredNow,
      replyText: brain.replyText,
      tracedCalls: brain.tracedCalls,
      isQueuedBackgroundTask: ctx.isQueuedBackgroundTask,
      activeExclusion: ctx.activeExclusion,
      journal: (msg, fc) => brain.journal(msg, fc),
    });
  }

  if (hookCtx && hookPipeline && !signal.aborted) {
    const visualTaintCommit =
      brain.visualTaint !== null || deps.desktop?.sight?.isVisuallyTainted?.() === true;
    const antiCheatCommit =
      deps.desktop?.antiCheatGuard?.isVirtualHidLocked?.() === true ||
      deps.hands?.antiCheatGuard?.isVirtualHidLocked?.() === true;
    hookCtx.usedTools = brain.turnTools.map((record) => record.tool);
    hookCtx.tracedCalls = [...brain.tracedCalls];
    hookCtx.readOutsideText = brain.readOutsideText || visualTaintCommit;
    hookCtx.flags.visualTaint = visualTaintCommit;
    hookCtx.flags.antiCheatLocked = antiCheatCommit;
    hookCtx.replyText = brain.replyText;
    hookCtx.falseClaim = falseClaim;
    if (!brain.conformalEvaluatedInTurn && (wantsConformalCapture || turnLogprobs.length > 0)) {
      await brain.ensureConformalCalibrationLoaded();
      if (turnLogprobs.length > 0) {
        hookCtx.flags.tokenLogprobs = turnLogprobs;
      }
      if (!deps.hiddenStateProbeClient && session) {
        const sessionProbeCfg = (
          session as {
            getLoopbackProbeClientConfig?: () => {
              baseUrl: string;
              fetchImpl: typeof fetch;
            } | null;
          }
        ).getLoopbackProbeClientConfig?.();
        if (sessionProbeCfg && isLoopbackProbeUrl(sessionProbeCfg.baseUrl)) {
          brain.turnProbeClient = new LlamaHiddenStateProbeClient({
            baseUrl: sessionProbeCfg.baseUrl,
            fetchImpl: sessionProbeCfg.fetchImpl,
          });
        } else if (
          strictCfg.hiddenStateProbeUrl &&
          isLoopbackProbeUrl(strictCfg.hiddenStateProbeUrl)
        ) {
          brain.turnProbeClient = new LlamaHiddenStateProbeClient({
            baseUrl: strictCfg.hiddenStateProbeUrl,
          });
        }
      }
    }
    await hookPipeline.runBeforeCommit(hookCtx);
    if (!brain.conformalEvaluatedInTurn) {
      const conformalDecision = hookCtx.flags.conformalDecision as
        | ConformalAbstentionDecision
        | undefined;
      const probeEval = hookCtx.flags.hiddenStateProbeEval as
        | HiddenStateProbeEvaluation
        | undefined;
      if (conformalDecision) {
        brain.lastConformalDecision = conformalDecision;
        if (conformalDecision.action === "abstain" || conformalDecision.action === "hedge") {
          brain.replyText = hookCtx.replyText;
          falseClaim = hookCtx.falseClaim;
          console.warn(`[brain] her reply was not sure enough: ${conformalDecision.reason}`);
        }
      }
      if (probeEval) {
        brain.lastHiddenStateProbeEval = probeEval;
      }
    }
  }
  ctx.falseClaim = falseClaim;
}

/**
 * Phase 9: Computes token/cost telemetry, writes cost-audit & escalated off-machine entries,
 * settles word holds, emits turn traces, updates `turnAsk.done`, and offers background carry-on.
 */
export async function recordTurnTelemetryAndCarryOnPhase(
  brain: BrainTurnRuntime,
  ctx: TurnRunContext,
): Promise<void> {
  const { deps } = brain;
  const {
    message,
    signal,
    activeLocality,
    turnTaskId,
    turnDryRun,
    traceBegan,
    meterBefore,
    offMachine,
    prompt,
    promptTokens,
    stepTelemetries,
    deepVerifierResult,
    wrapUp,
  } = ctx;

  const needsTurnStats = !signal.aborted && Boolean(brain.costAudit || deps.onTrace);
  const meterAfter = needsTurnStats ? (deps.engine.meter?.() ?? null) : null;
  const routeInfo = needsTurnStats ? (deps.engine.routeSummary?.() ?? null) : null;
  const brainLabel = needsTurnStats
    ? ((await deps.engine.brainInfo?.())?.label ?? "unknown")
    : "";
  const effectiveRouteBinding =
    routeInfo?.binding &&
    !(
      activeLocality?.provider === "openai-compatible" &&
      routeInfo.binding.provider === "local-llama"
    )
      ? routeInfo.binding
      : null;
  const traceProvider: ProviderKind =
    effectiveRouteBinding?.provider ??
    ctx.toProviderKind(activeLocality?.provider) ??
    "local-llama";
  const traceModelId =
    effectiveRouteBinding?.modelId ??
    (activeLocality?.provider === "openai-compatible" &&
    deps.config.value.inference.model.trim()
      ? deps.config.value.inference.model.trim()
      : brainLabel);
  const traceLocality: ProviderLocality = activeLocality?.scope ?? "local-gguf";
  const auditDataKinds = new Set<string>(["prompt", ...ctx.turnDataKinds]);
  if (!activeLocality?.leavesMachine) auditDataKinds.add("memory");
  for (const record of brain.turnTools) {
    for (const k of disclosedKindsForTool(record.tool)) {
      auditDataKinds.add(k);
    }
  }
  const meteredRead =
    meterAfter && meterBefore ? Math.max(0, meterAfter.input - meterBefore.input) : null;
  const meteredWritten =
    meterAfter && meterBefore ? Math.max(0, meterAfter.output - meterBefore.output) : null;
  const estimatedRead = Math.ceil(
    (prompt.length + brain.tracedCalls.reduce((sum, call) => sum + call.result.length, 0)) / 4,
  );
  const estimatedWritten = Math.ceil(brain.replyText.length / 4);
  const auditInputTokens = meteredRead ?? estimatedRead;
  const auditOutputTokens = meteredWritten ?? estimatedWritten;
  const turnCostUsd = computeCostUsd(
    traceProvider,
    traceModelId,
    auditInputTokens,
    auditOutputTokens,
  );
  if (!signal.aborted && brain.costAudit) {
    brain.costAudit.record({
      at: new Date(traceBegan).toISOString(),
      taskId: turnTaskId,
      kind: "model_call",
      provider: traceProvider,
      modelId: traceModelId,
      locality: traceLocality,
      seenSummary: `turn:${message.correction ? "again" : message.event ? "ship" : "user"}${
        activeLocality?.leavesMachine ? ctx.consentNote(offMachineConsentKey(activeLocality)) : ""
      }${ctx.attemptNote(offMachine.first)}`,
      disclosedDataKinds: [...auditDataKinds],
      disclosedTargets: [`${traceProvider}:${traceModelId}`],
      inputTokens: auditInputTokens,
      outputTokens: auditOutputTokens,
      promptTokens,
      estimatedTokens: meteredRead === null,
      explicitCostUsd: turnCostUsd,
      dryRun: turnDryRun,
    });
    const call = offMachine.call;
    if (call?.sent && (call.provider !== traceProvider || call.locality !== traceLocality)) {
      brain.recordOffMachineCall(
        turnTaskId,
        call,
        "model_call",
        `turn:escalated${ctx.consentNote(call.consentKey)}${ctx.attemptNote(call)}`,
        brain.offMachineDataKinds(call),
      );
    }
  }
  if (!signal.aborted) {
    if (offMachine.call) offMachine.call.settled = true;
    if (offMachine.first) offMachine.first.settled = true;
  }
  brain.settleHoldAtAnswerEnd();

  if (!signal.aborted && deps.onTrace && ctx.ttcDecision) {
    const budget = brain.turnBudget;
    const budgetStoppedAt = budget?.stoppedAt() ?? null;
    const withheld = brain.turnReadUnsaved;
    const toolsMs = brain.tracedCalls.reduce((sum, call) => sum + call.ms, 0);
    const llmMs = Math.max(0, ctx.promptWallMs - toolsMs);
    const turnVisualTaint =
      brain.visualTaint !== null || brain.deps.desktop?.sight?.isVisuallyTainted?.() === true;
    const turnMcpTaint =
      brain.mcpTaint || brain.tracedCalls.some((call) => call.tool.startsWith("mcp:"));
    const turnTainted =
      brain.readOutsideText ||
      brain.audioTaint ||
      turnVisualTaint ||
      brain.contextPulseTaint ||
      turnMcpTaint;
    const turnInferenceTelemetry = aggregateTurnStepTelemetry({
      ttcDecision: ctx.ttcDecision,
      steps: stepTelemetries,
      fallbackTtftMs: brain.firstWordAt !== null ? brain.firstWordAt - traceBegan : null,
      deepVerifierResult,
    });
    brain.lastTurnInferenceTelemetry = turnInferenceTelemetry;
    try {
      deps.onTrace({
        at: new Date(traceBegan).toISOString(),
        kind: message.correction ? "again" : message.event ? "ship" : "user",
        away: brain.turnAway,
        said: withoutSecrets(
          brain.turnMarks === null
            ? ctx.effectiveMessageText
            : `${ctx.effectiveMessageText}\n${brain.turnMarks.stub}`,
        ).slice(0, 4000),
        ...(message.heardRaw !== undefined
          ? { heardRaw: withoutSecrets(message.heardRaw).slice(0, 4000) }
          : {}),
        spoken: message.spoken === true,
        brain: brainLabel,
        offered: brain.offeredNow,
        ...(brain.pickedFor ? { pickedFor: brain.pickedFor } : {}),
        calls: withheld
          ? brain.tracedCalls.map((call) => ({
              ...call,
              input: "",
              result: "",
              ...(call.gateReason
                ? { gateReason: withoutSecrets(call.gateReason).slice(0, 300) }
                : {}),
            }))
          : brain.tracedCalls,
        reply: withheld ? "" : withoutSecrets(brain.replyText),
        checks: brain.tracedChecks,
        withheld,
        ...(brain.readOutsideText ? { outside: true } : {}),
        ...(brain.audioTaint ? { audioTaint: true } : {}),
        ...(turnVisualTaint ? { visualTaint: true } : {}),
        ...(brain.contextPulseTaint ? { contextPulseTaint: true } : {}),
        ...(turnTainted ? { tainted: true } : {}),
        inferenceTelemetry: turnInferenceTelemetry,
        ...(ctx.whiteBoxProbeEvent ? { whiteBoxProbe: ctx.whiteBoxProbeEvent } : {}),
        ...(ctx.probeEscalated ? { probeEscalated: true } : {}),
        ms: {
          whole: Date.now() - traceBegan,
          firstWord: brain.firstWordAt === null ? null : brain.firstWordAt - traceBegan,
          stt: message.sttMs ?? null,
          llm: llmMs,
          tools: toolsMs,
          tts: null,
        },
        tokens: {
          read: meterAfter && meterBefore ? meterAfter.input - meterBefore.input : null,
          written: meterAfter && meterBefore ? meterAfter.output - meterBefore.output : null,
          held: meterAfter?.held ?? null,
          prompt: promptTokens,
        },
        dryRun: turnDryRun,
        provider: traceProvider,
        modelId: traceModelId,
        costUsd: turnCostUsd,
        ...(budget && budgetStoppedAt !== null
          ? {
              budget: {
                kind: budget.kind,
                limitMs: budget.limitMs,
                usedMs: budget.usedMs(),
                stoppedAt: budgetStoppedAt,
                notStarted: [...budget.notStarted()],
              },
            }
          : {}),
        ...(brain.segmentHolds.length > 0 ? { holds: [...brain.segmentHolds] } : {}),
        ...(message.interruption ? { afterInterruption: true as const } : {}),
      });
    } catch (error) {
      console.warn("[brain] the record of that reply could not be kept:", error);
    }
  }

  const withheldFromJob = brain.turnReadUnsaved || readFromOutside(brain.taintSnapshot());

  // Roadmap v9 Phase v9.1 Track 2: Observe live executed tool calls into CausalComposeGraph &
  // record local-only cognitive-offloading Agency telemetry (0 outbound bytes, skipped on dry-run/event).
  const activeCausalGround =
    typeof deps.causalGround === "function" ? deps.causalGround() : (deps.causalGround ?? null);
  if (activeCausalGround && !turnDryRun && !message.event && !signal.aborted) {
    const turnEventId = `turn-${traceBegan}`;
    for (const call of brain.tracedCalls) {
      if (call.outcome !== "done" && call.outcome !== "failed") continue;
      let targetPaths: string[] = [];
      let command: string | undefined;
      try {
        const parsed = JSON.parse(call.input) as Record<string, unknown>;
        const pathCandidate =
          typeof parsed["path"] === "string"
            ? parsed["path"]
            : typeof parsed["file"] === "string"
              ? parsed["file"]
              : typeof parsed["targetPath"] === "string"
                ? parsed["targetPath"]
                : null;
        if (pathCandidate) targetPaths = [pathCandidate];
        if (typeof parsed["command"] === "string") command = parsed["command"];
      } catch {
        // non-JSON tool input
      }
      activeCausalGround.causalGraph.observeToolExecution({
        toolName: call.tool,
        targetPaths,
        ...(command ? { command } : {}),
        succeeded: call.outcome === "done",
        latencyMs: call.ms,
        outputExcerpt: withheldFromJob ? "" : call.result.slice(0, 240),
        provenance: "tool_execution",
        sourceEventId: turnEventId,
      });
    }
    if (brain.tracedCalls.length > 0) {
      void activeCausalGround
        .recordAgencyOutcome({
          mode: deps.config.value.companion?.agencyMode ?? "copilot",
          delegated: true,
          unaidedAttempt: false,
        })
        .catch(() => undefined);
    }
  }

  brain.turnAsk?.done.push(
    ...callsInOrder(brain.tracedCalls, brain.untracedRuns)
      .filter((call) => call.outcome === "done" || call.outcome === "failed")
      .map((call) => doneLine(call, withheldFromJob)),
  );
  brain.offerToCarryOn(signal, wrapUp);
}

/** Phase 10a: Handles thrown turn errors, off-machine blocked audits, UI error emission, and self-repair hints. */
export function handleTurnErrorPhase(
  brain: BrainTurnRuntime,
  ctx: TurnRunContext,
  error: unknown,
): void {
  const { deps } = brain;
  const { signal, offMachine, turnTaskId } = ctx;
  ctx.turnFailure = error;
  brain.stillThinkingNote?.end();
  const call = offMachine.call;
  if (call && !call.sent && !call.settled) {
    call.settled = true;
    const reason = error instanceof Error ? error.message : String(error);
    brain.recordOffMachineCall(turnTaskId, call, "model_call_blocked", reason, []);
  }
  if (!signal.aborted) {
    console.error("[brain]", error);
    const surfacedError =
      ctx.paramGuardTrippedReason &&
      error instanceof Error &&
      (error.name === "AbortError" || /\babort(?:ed)?\b/i.test(error.message))
        ? new Error(ctx.paramGuardTrippedReason)
        : error;
    deps.emit({
      type: "error",
      message: plainTurnError(surfacedError),
      failure: failureWords(surfacedError),
    });
    if (offMachine.first === null && offMachine.call === null && mayBeHerBrain(error)) {
      brain.repairHint({ kind: "turn-error", errorClass: classifyError(error) });
    }
  }
}

/** Phase 10b: Unconditional `finally` teardown, stubbing marks, dry-run/unsaved scrubbing, and reply completion. */
export function cleanupTurnFinallyPhase(
  brain: BrainTurnRuntime,
  ctx: TurnRunContext,
): void {
  const { deps } = brain;
  const { message, signal, offMachine, turnTaskId, turnDryRun, ownWordsEntry, replyId } = ctx;

  brain.stillThinkingNote?.end();
  brain.stillThinkingNote = null;
  if (brain.turnMarks !== null) brain.leaveMarksStub(brain.turnMarks.stub);
  brain.turnMarks = null;
  brain.turnMarksSent = false;
  brain.currentTurnMessageText = "";
  brain.currentTurnIsEvent = false;
  brain.conformalEvaluatedInTurn = false;
  brain.activeTurnApprovalBudgetPaused = false;
  if (!brain.backlog.some((waiting) => waiting.correction === true)) brain.turnEphemeralToolOutputs.length = 0;
  brain.turnProbeClient = null;
  if (brain.moodStream.isHoldingForVerification() || brain.moodStream.isSentenceGateArmed()) {
    brain.moodStream.discardHold();
  }
  for (const call of new Set([offMachine.first, offMachine.call])) {
    if (!call?.sent || call.settled) continue;
    call.settled = true;
    brain.recordOffMachineCall(
      turnTaskId,
      call,
      "model_call_aborted",
      `${describeCallFailure(ctx.turnFailure, signal.aborted)}${ctx.attemptNote(call)}`,
      brain.offMachineDataKinds(call),
    );
  }
  const untold = signal.aborted && message.event && !message.correction && !brain.replyHasText;
  if (untold && !message.retold && !brain.disposed) {
    brain.backlog.unshift({ ...message, retold: true });
  }
  if (!message.event && !message.correction && !turnDryRun) {
    try {
      markCutOffExchanges(brain, {
        exchangesBefore: ctx.exchangesBeforeTurn,
        beganMs: ctx.traceBegan,
        isJob: ctx.isQueuedBackgroundTask,
      });
    } catch (error) {
      console.warn("[brain] could not mark what a turn that was cut off has left:", error);
    }
  }
  brain.abort = null;
  const activeVhTurn = brain.activeVHarnessTurn;
  brain.activeVHarnessTurn = null;
  brain.activeVHarnessTurnPromise = null;
  if (activeVhTurn) {
    const vhGate =
      typeof deps.vharnessGate === "function" ? deps.vharnessGate() : (deps.vharnessGate ?? null);
    if (vhGate) {
      if (signal.aborted) {
        void vhGate.cancelTurn("turn_aborted").catch(() => undefined);
      } else {
        void vhGate.finishTurn(activeVhTurn).catch(() => undefined);
      }
    }
  }
  brain.resetPresenceTurn();
  brain.turnConsent = null;
  brain.denyAllPending();
  if (turnDryRun && ctx.historyBeforeDryRun !== null) {
    try {
      deps.engine.setHistory(ctx.historyBeforeDryRun);
    } catch {
      // ignore if engine disposed
    }
  }
  if (turnDryRun && ownWordsEntry !== null) {
    const dryRunWords = ownWordsEntry;
    brain.ownerWordsThisConversation = brain.ownerWordsThisConversation.filter(
      (entry) => entry !== dryRunWords,
    );
  }
  if (brain.turnReadUnsaved) {
    try {
      deps.engine.setHistory(
        withoutUnsavedResults(
          deps.engine.getHistory(),
          deps.config.value.character.userAddress,
        ),
      );
    } catch (error) {
      console.warn("[brain] could not put the notifications out of mind:", error);
    }
  }
  if (ctx.endModelOverride) {
    try {
      ctx.endModelOverride();
    } catch (error) {
      console.warn("[brain] could not put the task's own model back:", error);
    }
  }
  if (message.omniAudio) {
    message.omniAudio.payload?.scrub();
    if (message.omniAudio.wavBytes) {
      scrubAudioBuffer(message.omniAudio.wavBytes);
    }
    message.omniAudio = undefined;
  }
  brain.turnDryRun = false;
  brain.settleHoldAtAnswerEnd();
  brain.currentMessage = null;
  brain.moodStream.flush();
  brain.keepUnsaidRepairAside(signal.aborted);
  brain.noteSegmentForEdit();
  brain.sendDetail(replyId, !signal.aborted && ctx.turnFailure === null);
  brain.finishReply(turnDryRun);
}

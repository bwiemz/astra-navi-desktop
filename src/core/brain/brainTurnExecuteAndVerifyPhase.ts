import type { BrainEvent } from "../../shared/ipc.ts";
import type { FastWeightProvenance } from "../../shared/v92OmniShadowIpc.ts";
import { characterOverrideFromConfig } from "../characterLayer.ts";
import { computeStreamingSpanEntropy } from "../conformalCalibration.ts";
import {
  containsFoldedBranchMarkup,
  StreamingFoldBranchStripper,
} from "../contextFolding.ts";
import {
  analyzeNonReceiptFraming,
  classifyUserPushback,
  evaluateAiChaperoneReply,
  shouldHoldForNonReceiptStanceCheck,
  withoutReceiptNumbers,
} from "../evidenceStancePolicy.ts";
import { StreamingJsonParamGuard } from "../grammarGuard.ts";
import { isLoopbackProbeUrl } from "../llamaHiddenStateProbe.ts";
import type { ManagedLlamaStepTelemetry, TokenLogprobEntry } from "../llamaServerBackend.ts";
import {
  buildPrefixMoodGbnfGrammar,
  detectCompactGreetingOrFarewell,
  extractShownCardDiagnosticLines,
  formatDeterministicVoiceAndPlainReply,
} from "../moodGrammarFormatter.ts";
import type { AudioTaintContext } from "../omniAudioInput.ts";
import { TOOLS } from "../permissions.ts";
import {
  buildToolReceiptsFromCalls,
  CpuSpanVerifier,
  type ToolReceiptsBrainEvent,
} from "../runtimeTruth.ts";
import { goingOnAfter } from "../runtimeTruth/replyCut.ts";
import { readLately } from "../runtimeTruth/notInTheText.ts";
import { APPROVAL_BUDGET_WRAP_UP_PROMPT } from "../sharedToolLoop.ts";
import { awaitsHisWord, isSmallTalk } from "../smallTalk.ts";
import { stillThinking } from "../stillThinking.ts";
import {
  buildStreamTruthEvidence,
  createStreamPreEmitSentenceGate,
  verifyEmittedStreamTail,
  verifyHeldStreamCandidate,
} from "../streamTruthGate.ts";
import { HINTS } from "../toolRouter.ts";
import { resolvePostToolStepTtc, routeTestTimeCompute } from "../ttcRouter.ts";
import { hasEchoedAppMarker, stripEchoedAppMarkers } from "../voice/speechText.ts";
import { FIRST_PERSON_WORDS, MAX_REPLY_TOKENS } from "./brainHelpers.ts";
import type { BrainTurnRuntime, TurnRunContext } from "./brainTurnRuntime.ts";

const MAX_SPOKEN_PROSE_SENTENCES = 3;

/**
 * Phase 6: Configures streaming guards, verification hold / sentence gate, adaptive TTC
 * routing, executes `session.prompt(...)`, runs optional Tier-2 stateless verification,
 * and produces & emits verified tool receipts.
 */
export async function executePromptStreamPhase(
  brain: BrainTurnRuntime,
  ctx: TurnRunContext,
): Promise<void> {
  const { deps } = brain;
  const session = ctx.session;
  if (!session) return;

  const {
    message,
    signal,
    activeLocality,
    functions,
    effectiveMaxToolSteps,
    isNonCorrectionEvent,
    turnDryRun,
    notes,
  } = ctx;

  const characterOverride = characterOverrideFromConfig(deps.config.value.character);
  const seed = deps.lab?.seed?.();
  // She speaks of herself by name when third-person mode is on. Told so, a small model still
  // slips into "I" in about one reply in three, so the words themselves are made a little less
  // likely while she is speaking. Disabled when a custom persona speaks in first person.
  const thirdPerson = characterOverride?.speakInThirdPerson !== false;
  const bias =
    deps.config.value.language === "en" && thirdPerson && deps.lab?.plainWords !== true
      ? deps.engine.wordBias(FIRST_PERSON_WORDS)
      : null;

  let thinking = false;
  const paramGuard = new StreamingJsonParamGuard();
  const foldStripper = new StreamingFoldBranchStripper();
  const promptController = new AbortController();
  if (signal.aborted) promptController.abort();
  else signal.addEventListener("abort", () => promptController.abort(), { once: true });

  // A call past the budget that comes after the decline ends the prompt, never the turn:
  // what she has said so far stays, and she answers once more, with no tools.
  const budget = brain.turnBudget;
  ctx.budget = budget;
  const budgetStop = { ended: false };
  ctx.budgetStop = budgetStop;
  const stopListener = budget?.onStop(() => {
    budgetStop.ended = true;
    promptController.abort();
  });

  ctx.promptBegan = Date.now();
  ctx.receivedTextChunk = false;
  ctx.receivedResponseChunk = false;

  const waiting = stillThinking((event) => deps.emit(event));
  ctx.waiting = waiting;
  brain.stillThinkingNote = waiting;

  const strictCfg = brain.readStrictVerifiedConfig();
  ctx.strictCfg = strictCfg;
  const wantsConformalCapture =
    !isNonCorrectionEvent &&
    (strictCfg.enabled ||
      Boolean(deps.conformalCalibrationStore) ||
      Boolean(deps.hiddenStateProbeClient) ||
      Boolean(strictCfg.calibrationPath));
  ctx.wantsConformalCapture = wantsConformalCapture;

  const truthCfg = deps.config.value.truthfulness;
  ctx.truthCfg = truthCfg;
  const activeOnnxVerifier =
    truthCfg?.onnxSpanVerifierEnabled !== false ? (deps.onnxSpanVerifier ?? undefined) : undefined;
  ctx.activeOnnxVerifier = activeOnnxVerifier;
  const preFlushVerifier = new CpuSpanVerifier({
    ...(activeOnnxVerifier ? { onnxAdapter: activeOnnxVerifier } : {}),
    language: deps.config.value.language,
    ...(deps.environment.folders ? { folders: deps.environment.folders } : {}),
  });
  ctx.preFlushVerifier = preFlushVerifier;

  brain.evidenceStancePolicy.beginTurn();
  const hasAnchoredPushback =
    !isNonCorrectionEvent &&
    ((brain.evidenceStancePolicy.listActiveAnchors().length > 0 &&
      classifyUserPushback(brain.requestOwnWords || ctx.effectiveMessageText).isPushback) ||
      shouldHoldForNonReceiptStanceCheck(
        brain.requestOwnWords || ctx.effectiveMessageText,
        brain.evidenceStancePolicy,
        truthCfg?.antiSycophancyMode,
      ));

  ctx.spokenProseSentencesEmitted = 0;
  ctx.customCharOverride = characterOverride;
  ctx.speakThird = deps.config.value.character.speakInThirdPerson !== false;
  ctx.compactGreeting = detectCompactGreetingOrFarewell(
    brain.requestOwnWords || ctx.effectiveMessageText,
  );

  if (
    !isNonCorrectionEvent &&
    (strictCfg.enabled || message.correction === true || hasAnchoredPushback)
  ) {
    brain.moodStream.beginVerificationHold();
  } else if (!isNonCorrectionEvent) {
    brain.moodStream.beginSentenceVerificationGate(
      createStreamPreEmitSentenceGate({
        preFlushVerifier,
        hasAsyncVerifier: Boolean(activeOnnxVerifier),
        hasTurnEvidence: Boolean(
          notes?.text?.trim() ||
            (!activeLocality?.leavesMachine && deps.memory.all().length > 0) ||
            deps.environment.hardwareSummary?.trim() ||
            deps.environment.osName?.trim() ||
            (brain.turnMarksSent && brain.turnMarks !== null) ||
            ctx.effectiveMessageText.trim().length > 0,
        ),
        priorReadReceipts: brain.sessionReadReceipts,
        customCharOverride: ctx.customCharOverride,
        speakThird: ctx.speakThird,
        getReplyContext: () => brain.replyText,
        spoken: message.spoken === true,
        offeredToolCount: Object.keys(functions).length,
        request: brain.requestOwnWords || ctx.effectiveMessageText,
        compactGreeting: ctx.compactGreeting,
        maxSpokenProseSentences: MAX_SPOKEN_PROSE_SENTENCES,
        getSpokenSentencesEmitted: () => ctx.spokenProseSentencesEmitted,
        addSpokenSentencesEmitted: (delta) => {
          ctx.spokenProseSentencesEmitted += delta;
        },
      }),
    );
  }

  const turnLogprobs: TokenLogprobEntry[] = [];
  const stepTelemetries: ManagedLlamaStepTelemetry[] = [];
  ctx.turnLogprobs = turnLogprobs;
  ctx.stepTelemetries = stepTelemetries;

  const nonReceiptFraming = !isNonCorrectionEvent
    ? analyzeNonReceiptFraming(brain.requestOwnWords || ctx.effectiveMessageText)
    : null;
  const pushbackOrPressureDetected =
    hasAnchoredPushback || nonReceiptFraming?.isLeadingOrPressuring === true;

  // Separate explicit lexical matches (used to detect complex orchestration tools without
  // semantic false positives) from all current-turn domain tool matches (including contrastive
  // semantic matches, excluding `"used just now"`, `"goes with"`, and KV-pinned tools from
  // earlier turns) so single-tool action & vision turns reliably get compact `short_think`.
  const EXPLICIT_TOOL_MATCH_RE =
    /^(?:words|names a machine|mcp (?:exact name|server)|plugin (?:exact|keyword)|workflow exact)\b/;
  const DOMAIN_TOOL_MATCH_RE =
    /^(?:words|meaning|names a machine|mcp (?:exact name|server|meaning)|plugin (?:exact|keyword|meaning)|workflow (?:exact|meaning))\b/;
  const explicitMatchedTools = brain.pickedFor
    ? brain.pickedOut.filter((tool) => EXPLICIT_TOOL_MATCH_RE.test(brain.pickedFor?.[tool] ?? ""))
    : brain.pickedOut;
  const matchedDomainTools = brain.pickedFor
    ? brain.pickedOut.filter((tool) => DOMAIN_TOOL_MATCH_RE.test(brain.pickedFor?.[tool] ?? ""))
    : brain.pickedOut;
  const matchedDomainToolCount = matchedDomainTools.length;
  const activeTurnOfferedTools = brain.pickedFor ? explicitMatchedTools : Object.keys(functions);
  const smallTalk =
    brain.pickedFor === null &&
    isSmallTalk(ctx.effectiveMessageText) &&
    !awaitsHisWord(brain.deps.engine.getHistory()) &&
    !activeTurnOfferedTools.some((name) => HINTS[name]?.words?.test(ctx.effectiveMessageText)) &&
    !("thinkingLeadsPrompt" in session && session.thinkingLeadsPrompt?.());
  const turnHasImages =
    Boolean(message.seenOnScreen && message.seenOnScreen.length > 0) ||
    Boolean((message as { imagePng?: Buffer | null }).imagePng) ||
    matchedDomainTools.includes(TOOLS.lookAtScreen);

  const ttcDecision = routeTestTimeCompute({
    text: ctx.effectiveMessageText,
    spoken: message.spoken === true,
    event: message.event === true,
    correction: message.correction === true,
    emptyRetry: message.emptyRetry === true,
    offeredToolNames: activeTurnOfferedTools,
    smallTalk,
    matchedToolCount: matchedDomainToolCount,
    hasImages: turnHasImages,
    tainted:
      brain.readOutsideText ||
      brain.audioTaint ||
      brain.mcpTaint ||
      brain.visualTaint !== null,
    pushbackDetected: pushbackOrPressureDetected,
    strictVerifiedMode: strictCfg.enabled,
    priorEntropyMean: brain.lastTurnEntropyMean,
    priorUncertaintyScore: brain.lastTurnUncertaintyScore,
    hasPriorUncertaintySpike: brain.lastTurnUncertaintySpike,
    configuredThinkingTokens: deps.config.value.thinkingTokens,
  });
  ctx.ttcDecision = ttcDecision;
  brain.lastTtcDecision = ttcDecision;

  const omniShadowPorts =
    typeof deps.omniShadow === "function" ? deps.omniShadow() : (deps.omniShadow ?? null);
  const shadowTurnId = ctx.turnRecordId || `brain-turn-${Date.now()}`;
  const activeEngineProfile =
    deps.config.value.inference.executionEngineProfile ?? "speculative-ar-default";
  const initialShadowProvenance: FastWeightProvenance =
    brain.audioTaint || Boolean(message.omniAudio)
      ? "ambient_audio_untrusted"
      : brain.mcpTaint
        ? "mcp_untrusted"
        : brain.visualTaint !== null
          ? "vision_untrusted"
          : brain.readOutsideText
            ? "web_untrusted"
            : "owner_trusted";
  let activeShadowTurnStarted = false;
  if (omniShadowPorts && !isNonCorrectionEvent && !signal.aborted) {
    try {
      await omniShadowPorts.fastWeightShadow.beginTurn({
        turnId: shadowTurnId,
        provenance: initialShadowProvenance,
        engineProfile: activeEngineProfile,
        tainted: initialShadowProvenance !== "owner_trusted",
      });
      activeShadowTurnStarted = true;
    } catch {
      // Vault-locked or unavailable shadow store must never block ordinary turns.
    }
  }

  const useMonotonicToolPrefix =
    !message.event && !message.correction && !brain.turnAway && !activeLocality?.leavesMachine;
  let escalationWaitingShown = false;
  const clearEscalationWaiting = (): void => {
    if (!escalationWaitingShown) return;
    escalationWaitingShown = false;
    deps.emit({ type: "waiting", label: null, progress: null });
  };
  const promptRun = session.prompt(ctx.prompt, {
    ...(bias
      ? {
          tokenBias: () => (thinking ? bias.off : bias.on),
        }
      : {}),
    onResponseChunk: (chunk) => {
      if (chunk.type === "segment" && chunk.segmentType === "escalation") {
        waiting.end();
        ctx.receivedResponseChunk = true;
        if (!escalationWaitingShown) {
          escalationWaitingShown = true;
          deps.emit({ type: "waiting", label: "Refining reply...", progress: null });
        }
        if (!message.spoken && !brain.moodStream.isHoldingForVerification()) {
          brain.moodStream.beginVerificationHold();
        }
        return;
      }
      waiting.end();
      if (chunk.type === "text" && !brain.moodStream.isHoldingForVerification()) {
        clearEscalationWaiting();
      }
      ctx.receivedResponseChunk = true;
      if (bias) {
        thinking =
          chunk.type === "segment" &&
          chunk.segmentType === "thought" &&
          chunk.segmentEndTime === undefined;
      }
    },
    functions,
    repeatedCalls: ctx.repeatedCalls,
    requestWords: brain.requestOwnWords || ctx.effectiveMessageText,
    maxToolSteps: effectiveMaxToolSteps,
    maxParallelFunctionCalls: 1,
    signal: promptController.signal,
    stopOnAbortSignal: true,
    maxTokens: MAX_REPLY_TOKENS,
    temperature: deps.lab?.temperature ?? 0.7,
    ...(seed === undefined ? {} : { seed }),
    topP: 0.95,
    topK: 20,
    budgets: {
      thoughtTokens: ttcDecision.thoughtTokens,
    },
    ...({
      beforeModelStep: ctx.beforeModelStep ?? undefined,
      ttcTier: ttcDecision.tier,
      resolveStepThinking: (stepReq: {
        readonly step: number;
        readonly isPostToolStep: boolean;
        readonly isWrapUp: boolean;
        readonly lastToolStepHadError: boolean;
        readonly lastToolNames: readonly string[];
        readonly lastToolResultTexts: readonly string[];
      }) => {
        const recentCount = Math.max(1, stepReq.lastToolNames.length);
        const recentTraced = brain.tracedCalls.slice(-recentCount);
        const tracedHadFailureOrRefusal = recentTraced.some(
          (call) =>
            call.outcome !== "done" || call.gate === "refused" || call.gate === "ask-declined",
        );
        const tracedUserDeclinedOnly =
          recentTraced.length > 0 &&
          recentTraced.every((call) => call.gate === "ask-declined") &&
          !stepReq.lastToolStepHadError;
        return resolvePostToolStepTtc({
          initialDecision: ttcDecision,
          step: stepReq.step,
          isPostToolStep: stepReq.isPostToolStep,
          isWrapUp: stepReq.isWrapUp,
          spoken: message.spoken === true,
          configuredThinkingTokens: deps.config.value.thinkingTokens,
          lastToolStepHadError: stepReq.lastToolStepHadError || tracedHadFailureOrRefusal,
          lastToolStepUserDeclinedOnly: tracedUserDeclinedOnly,
          tainted:
            brain.readOutsideText ||
            brain.audioTaint ||
            brain.mcpTaint ||
            brain.visualTaint !== null,
          lastToolResultTexts: stepReq.lastToolResultTexts,
        });
      },
      preferredSlotId: ttcDecision.preferredSlotId,
      monotonicToolPrefix: useMonotonicToolPrefix,
      preserveToolsOnWrapUp: true,
      turnTimeBudget: {
        shouldWrapUp: () =>
          budget?.shouldWrapUp() === true ||
          brain.activeTurnApprovalBudgetPaused ||
          brain.approvalBudget.isTripped(),
        wrapUpPrompt: () =>
          brain.activeTurnApprovalBudgetPaused || brain.approvalBudget.isTripped()
            ? APPROVAL_BUDGET_WRAP_UP_PROMPT
            : undefined,
      },
      onPromptProgress: waiting.progress,
      ...(wantsConformalCapture ? { logprobs: true, topLogprobs: 10 } : {}),
      ...(truthCfg?.prefixMoodGbnfEnabled !== false &&
      !isNonCorrectionEvent &&
      Object.keys(functions).length === 0 &&
      ttcDecision.thoughtTokens === 0 &&
      (session as unknown as { supportsRawGbnfGrammar?: boolean }).supportsRawGbnfGrammar === true
        ? { grammar: buildPrefixMoodGbnfGrammar() }
        : {}),
      onStepTelemetry: (telemetry: ManagedLlamaStepTelemetry) => {
        stepTelemetries.push(telemetry);
        if (Array.isArray(telemetry.logprobs) && telemetry.logprobs.length > 0) {
          turnLogprobs.push(...telemetry.logprobs);
        }
      },
      onDeclinedToolStep: () => {
        brain.moodStream.discardHeldPreToolNarration();
      },
      onEscalationRollback: () => {
        if (brain.moodStream.hasEmittedText()) return false;
        brain.moodStream.discardHeldPreToolNarration();
        ctx.receivedTextChunk = false;
        clearEscalationWaiting();
        return true;
      },
      onStepTextCommitted: () => {
        brain.moodStream.commitHeldStepBoundary();
      },
      ...(message.omniAudio && !activeLocality?.leavesMachine
        ? {
            omniAudio: message.omniAudio,
            handsOff: deps.config.value.handsOff,
            onAudioTaint: (taint: AudioTaintContext) => {
              ctx.latchOmniAudioTaint(taint);
              omniShadowPorts?.dualHeadPartition.tagIncomingAudio(
                shadowTurnId,
                ctx.effectiveMessageText,
                {
                  source: taint.source === "ambient-audio" ? "ambient" : "mic-ptt",
                  speakerVerified: taint.source !== "ambient-audio",
                  speakerPlaybackDetected: taint.source === "ambient-audio",
                },
              );
            },
          }
        : {}),
    } as Record<string, unknown>),
    onFunctionCallParamsChunk: (chunk) => {
      waiting.end();
      const check = paramGuard.pushChunk(chunk);
      if (!check.ok && !promptController.signal.aborted) {
        ctx.paramGuardTrippedReason = check.reason;
        console.warn(`[brain] aborted malformed parameter loop: ${check.reason}`);
        promptController.abort();
      }
    },
    onTextChunk: (chunk) => {
      if (!brain.moodStream.isHoldingForVerification()) {
        clearEscalationWaiting();
      }
      ctx.receivedTextChunk = true;
      const cleanChunk = foldStripper.push(chunk);
      if (!cleanChunk) {
        if (!brain.replyOpen) brain.replyHasText = false;
        return;
      }
      if (omniShadowPorts && !isNonCorrectionEvent) {
        const dualCheck = omniShadowPorts.dualHeadPartition.inspectStreamChunk(
          shadowTurnId,
          cleanChunk,
        );
        if (!dualCheck.allowed && !brain.moodStream.isHoldingForVerification()) {
          brain.moodStream.beginVerificationHold();
        }
      }
      if (!brain.moodStream.isHoldingForVerification() && !brain.moodStream.isSentenceGateArmed()) {
        brain.openReply();
      } else if (!brain.replyOpen) {
        brain.replyHasText = false;
      }
      brain.moodStream.push(cleanChunk);
    },
  });

  let rawPromptReturn: unknown;
  try {
    rawPromptReturn = await promptRun;
  } catch (err) {
    if (omniShadowPorts && activeShadowTurnStarted) {
      await omniShadowPorts.fastWeightShadow
        .rollbackTurn(
          shadowTurnId,
          "Brain turn threw during execution: rolled back shadow fast-weight state byte-identically.",
          { isTaintAutoRollback: false },
        )
        .catch(() => undefined);
      omniShadowPorts.dualHeadPartition.clearTurn(shadowTurnId);
    }
    throw err;
  } finally {
    clearEscalationWaiting();
    stopListener?.();
    if (brain.turnMarks !== null) brain.leaveMarksStub(brain.turnMarks.stub);
  }
  ctx.rawPromptReturn = rawPromptReturn;

  if (omniShadowPorts && activeShadowTurnStarted) {
    const turnTainted =
      brain.readOutsideText ||
      brain.audioTaint ||
      brain.mcpTaint ||
      brain.visualTaint !== null ||
      ctx.paramGuardTrippedReason !== null ||
      brain.turnRefused;
    try {
      if (signal.aborted || turnTainted) {
        await omniShadowPorts.fastWeightShadow.rollbackTurn(
          shadowTurnId,
          signal.aborted
            ? "Brain turn aborted: rolled back shadow fast-weight state byte-identically."
            : "Untrusted/tainted Brain turn: rolled back disposable shadow fast-weight state.",
          { isTaintAutoRollback: turnTainted && !signal.aborted },
        );
      } else {
        await omniShadowPorts.fastWeightShadow.commitTurn(shadowTurnId, {
          taintViolation: false,
          ambientAudioTainted: false,
        });
      }
    } catch {
      // Never throw on shadow cleanup if vault locked mid-turn.
    } finally {
      omniShadowPorts.dualHeadPartition.clearTurn(shadowTurnId);
    }
  }

  const foldTail = foldStripper.flush();
  if (foldTail) {
    if (!brain.moodStream.isHoldingForVerification() && !brain.moodStream.isSentenceGateArmed()) {
      brain.openReply();
    } else if (!brain.replyOpen) {
      brain.replyHasText = false;
    }
    brain.moodStream.push(foldTail);
  }
  ctx.sawFoldedBranchEcho =
    foldStripper.hadFoldedBranch ||
    (typeof rawPromptReturn === "string" && containsFoldedBranchMarkup(rawPromptReturn));
  ctx.promptWallMs = Date.now() - ctx.promptBegan;

  // Her own brain answered: a turn error self-repair kept from before is stale now.
  if (!signal.aborted && ctx.offMachine.first === null && ctx.offMachine.call === null) {
    brain.toRepairs((sink) => sink.turnOk());
  }
  brain.lastStepTelemetries = [...stepTelemetries];
  if (turnLogprobs.length > 0) {
    const turnEntropy = computeStreamingSpanEntropy(turnLogprobs);
    brain.lastTurnEntropyMean = turnEntropy.meanEntropy;
    brain.lastTurnUncertaintyScore = turnEntropy.normalizedUncertainty;
    brain.lastTurnUncertaintySpike = turnEntropy.shouldEscalateToKle;
  } else {
    brain.lastTurnUncertaintySpike = false;
  }

  // Phase v9.0 Track 2: Calibrated quantized white-box linear probe & JumpReLU Top-K SAE
  // advisory escalation sensor (strictly advisory — NEVER unilaterally blocks or censors chat).
  brain.lastTurnProbeEscalated = false;
  brain.lastWhiteBoxProbeEvent = null;
  ctx.probeEscalated = false;
  ctx.whiteBoxProbeEvent = null;
  const whiteBoxMode = deps.config.value.safety?.whiteBoxProbeEscalation ?? "advisory_escalate";
  if (
    !signal.aborted &&
    !isNonCorrectionEvent &&
    deps.whiteBoxProbeMonitor &&
    whiteBoxMode !== "off"
  ) {
    let latestCbEval = null;
    for (let i = stepTelemetries.length - 1; i >= 0; i -= 1) {
      const candidate = stepTelemetries[i]?.cbEvalProbe;
      if (candidate) {
        latestCbEval = candidate;
        break;
      }
    }
    const sessionProbeCfg = (
      session as unknown as {
        getLoopbackProbeClientConfig?: () => {
          baseUrl: string;
          fetchImpl: typeof fetch;
        } | null;
      }
    ).getLoopbackProbeClientConfig?.();
    const loopbackBaseUrl =
      sessionProbeCfg && isLoopbackProbeUrl(sessionProbeCfg.baseUrl)
        ? sessionProbeCfg.baseUrl
        : strictCfg.hiddenStateProbeUrl && isLoopbackProbeUrl(strictCfg.hiddenStateProbeUrl)
          ? strictCfg.hiddenStateProbeUrl
          : null;
    try {
      const probeRes = await deps.whiteBoxProbeMonitor.evaluateTurn({
        turnId: ctx.turnRecordId,
        modelId:
          deps.config.value.inference?.managedLlamaServer?.modelId ||
          deps.config.value.brain,
        configuredMode: whiteBoxMode,
        cbEvalTelemetry: latestCbEval,
        loopbackBaseUrl,
        ...(sessionProbeCfg ? { loopbackFetch: sessionProbeCfg.fetchImpl } : {}),
        logprobCount: turnLogprobs.length,
      });
      ctx.whiteBoxProbeEvent = probeRes.event;
      ctx.probeEscalated = probeRes.probeEscalated;
      brain.lastWhiteBoxProbeEvent = probeRes.event;
      brain.lastTurnProbeEscalated = probeRes.probeEscalated;
    } catch {
      // Advisory probe failure must never block or fail a live turn.
    }
  }

  // Tier-2 (`deep_verify` or advisory white-box probe escalation) stateless verifier pass on `id_slot: 1`.
  let deepVerifierResult: { ran: boolean; pass: boolean; slotId: number } | null = null;
  const statelessVerifierSession = session as unknown as {
    verifyCandidateStateless?: (input: {
      userPrompt: string;
      candidateReply: string;
      toolSummaries?: readonly string[];
      signal?: AbortSignal;
    }) => Promise<{ pass: boolean; score: number; issue: string; slotId: number; ms: number }>;
  };
  if (
    !signal.aborted &&
    (ttcDecision.runStatelessVerifier || ctx.probeEscalated) &&
    !isNonCorrectionEvent &&
    typeof statelessVerifierSession.verifyCandidateStateless === "function"
  ) {
    const candidatePreview = (
      brain.replyText ||
      (typeof rawPromptReturn === "string" ? rawPromptReturn : "")
    ).trim();
    if (candidatePreview.length > 0) {
      const toolSummaries = brain.tracedCalls.map(
        (c) => `${c.tool} -> ${c.outcome}: ${c.result.slice(0, 140)}`,
      );
      const verdict = await statelessVerifierSession.verifyCandidateStateless({
        userPrompt: ctx.effectiveMessageText,
        candidateReply: candidatePreview,
        toolSummaries,
        signal,
      });
      deepVerifierResult = {
        ran: true,
        pass: verdict.pass,
        slotId: verdict.slotId,
      };
    }
  }
  ctx.deepVerifierResult = deepVerifierResult;

  // Build cryptographically hashed tool receipts and emit before releasing buffered tokens.
  const turnReceipts =
    !signal.aborted && brain.tracedCalls.length > 0
      ? buildToolReceiptsFromCalls(brain.tracedCalls, undefined, { dryRun: turnDryRun })
      : [];
  ctx.turnReceipts = turnReceipts;
  brain.lastTurnReceipts = turnReceipts;
  if (!signal.aborted && turnReceipts.length > 0) {
    for (const receipt of turnReceipts) {
      if (
        receipt.tool === TOOLS.readFile &&
        receipt.postConditionStatus === "verified" &&
        receipt.callOutcome === "done" &&
        receipt.dryRun !== true
      ) {
        brain.sessionReadReceipts.push(receipt);
      }
    }
    if (brain.sessionReadReceipts.length > 50) {
      brain.sessionReadReceipts = brain.sessionReadReceipts.slice(-50);
    }
    brain.evidenceStancePolicy.ingestVerifiedReceipts(turnReceipts, brain.tracedCalls);
  }
  ctx.earlierReceipts = signal.aborted
    ? []
    : buildToolReceiptsFromCalls(ctx.message.earlierCalls ?? [], undefined, { dryRun: turnDryRun });
  if (turnReceipts.length > 0 || ctx.earlierReceipts.length > 0) {
    (deps.emit as (ev: BrainEvent | ToolReceiptsBrainEvent) => void)({
      type: "tool-receipts",
      receipts: turnReceipts,
      ...(ctx.earlierReceipts.length > 0 ? { earlier: ctx.earlierReceipts } : {}),
    });
  }
}

/**
 * Phase 7: Runs pre-emission verification (CpuSpanVerifier, conformal abstention, AgentSpec,
 * EvidenceAnchoredStance, AI Chaperone, echoed-marker stripping, voice/plain formatting) and
 * commits or discards the held reply buffer.
 */
export async function verifyAndCommitReplyPhase(
  brain: BrainTurnRuntime,
  ctx: TurnRunContext,
): Promise<void> {
  const { deps } = brain;
  const {
    message,
    signal,
    isNonCorrectionEvent,
    activeLocality,
    notes,
    preFlushVerifier,
    activeOnnxVerifier,
    wantsConformalCapture,
    turnLogprobs,
    strictCfg,
    truthCfg,
    session,
    hookCtx,
    turnReceipts,
  } = ctx;

  if (signal.aborted) {
    if (brain.moodStream.isHoldingForVerification() || brain.moodStream.isSentenceGateArmed()) {
      brain.moodStream.discardHold();
    }
    ctx.waiting?.end();
    return;
  }

  if (brain.moodStream.isSentenceGateArmed()) {
    brain.moodStream.finalizeSentenceGate();
  }
  const readBefore = (): string => readLately(brain.deps.engine.getHistory?.() ?? []);

  if (brain.moodStream.isHoldingForVerification()) {
    const held = brain.moodStream.drainHeld();
    const hadPreToolText = brain.replyHasText;
    ctx.rawFullReplyForFollowThrough = brain.replyText + held.text;
    let candidateText = held.text;

    if (!isNonCorrectionEvent && candidateText.trim().length > 0 && preFlushVerifier) {
      const streamEvidence = buildStreamTruthEvidence({
        baseTurnEvidence: brain.buildTurnEvidenceText(ctx.effectiveMessageText),
        notesText: notes?.text,
        memories: activeLocality?.leavesMachine ? undefined : deps.memory.all(),
        environment: deps.environment,
        leavesMachine: activeLocality?.leavesMachine === true,
        userMessage: brain.requestOwnWords || ctx.effectiveMessageText,
        candidateText: `${held.escalatedSentencePrefix ?? ""}${candidateText}`,
      });
      const gateOutcome = await verifyHeldStreamCandidate({
        candidateText,
        preFlushVerifier,
        activeOnnxVerifier,
        tracedCalls: [...(message.earlierCalls ?? []), ...ctx.heldCalls, ...brain.tracedCalls],
        turnReceipts: [
          ...ctx.earlierReceipts,
          ...buildToolReceiptsFromCalls(ctx.heldCalls, undefined, { dryRun: ctx.turnDryRun }),
          ...turnReceipts,
        ],
        priorReadReceipts: brain.sessionReadReceipts,
        evidenceText: streamEvidence,
        readTexts: brain.turnEphemeralToolOutputs,
        readBefore,
        userMessage: brain.requestOwnWords || ctx.effectiveMessageText,
        hisMessages: [brain.turnOwnerWords(), ctx.effectiveMessageText],
        ...(ctx.earlierFiles ? { earlierFiles: ctx.earlierFiles } : {}),
        language: deps.config.value.language,
        hadPreToolText,
        existingReplyText: brain.replyText,
        ...(held.escalatedSentencePrefix
          ? { escalatedSentencePrefix: held.escalatedSentencePrefix }
          : {}),
      });
      // The talk keeps what he saw, also where only a copied line went.
      if (gateOutcome.candidateText !== candidateText) ctx.spokenSanitized = true;
      candidateText = gateOutcome.candidateText;
      if (gateOutcome.preFlushGuarded) ctx.preFlushGuarded = true;
      if (gateOutcome.verifiedMutated) ctx.verifiedMutated = true;
      if (gateOutcome.unmatchedCompletionClaim) ctx.unmatchedCompletionClaim = true;
      ctx.guardReason = gateOutcome.guardReason;

      if (wantsConformalCapture || turnLogprobs.length > 0) {
        const conformalRes = await brain.evaluateTurnConformalPreEmission({
          candidateReply: candidateText,
          userText: ctx.effectiveMessageText,
          tokenLogprobs: turnLogprobs,
          strictVerified: strictCfg.enabled,
          isVoiceTurn: message.spoken === true,
          hiddenStateProbeUrl: strictCfg.hiddenStateProbeUrl,
          session,
          hookCtx,
          signal,
        });
        if (conformalRes.decision) {
          if (conformalRes.decision.action === "abstain" && conformalRes.decision.guardedReply) {
            ctx.conformalAbstained = true;
            candidateText = conformalRes.decision.guardedReply;
            ctx.verifiedMutated = true;
            ctx.preFlushGuarded = true;
            ctx.guardReason = conformalRes.decision.reason;
          } else if (
            conformalRes.decision.action === "hedge" &&
            conformalRes.decision.guardedReply
          ) {
            candidateText = conformalRes.decision.guardedReply;
            ctx.guardReason ??= conformalRes.decision.reason;
          }
        }
      }
    }

    if (candidateText.length > 0) {
      const specPreCommit = brain.agentSpecMonitor.evaluate({
        trigger: "before_reply_emission",
        replyText: candidateText,
        readOutsideText: brain.readOutsideText,
        visualTaint: brain.visualTaint !== null,
        audioTaint: brain.audioTaint,
        mcpTaint: brain.mcpTaint,
      });
      if (specPreCommit.action === "sanitize" && typeof specPreCommit.sanitizedText === "string") {
        candidateText = specPreCommit.sanitizedText;
      }
      const stanceEval = brain.evidenceStancePolicy.evaluateReplyAgainstStance({
        userMessage: brain.requestOwnWords || ctx.effectiveMessageText,
        candidateReply: candidateText,
        nonReceiptMode: ctx.probeEscalated ? "strict" : truthCfg?.antiSycophancyMode,
        herOwnTryFailed: turnReceipts.some((r) => r.postConditionStatus === "failed" && r.callOutcome !== "declined"),
      });
      brain.lastStanceEvaluation = stanceEval;
      if (stanceEval.sycophanticFlipBlocked) {
        candidateText = withoutReceiptNumbers(stanceEval.replyText);
        ctx.verifiedMutated = true;
      }
      const chaperoneEval = evaluateAiChaperoneReply(candidateText, {
        requestedMirrorGain: 0,
        userMessage: brain.requestOwnWords || ctx.effectiveMessageText,
      });
      brain.lastChaperoneEvaluation = chaperoneEval;
      if (chaperoneEval.blocked) {
        candidateText = chaperoneEval.replyText;
        ctx.verifiedMutated = true;
      }
      if (hasEchoedAppMarker(candidateText)) {
        const stripped = stripEchoedAppMarkers(candidateText);
        if (stripped !== candidateText) {
          candidateText = stripped;
          ctx.spokenSanitized = true;
        }
      }
      if (!isNonCorrectionEvent) {
        const fmt = formatDeterministicVoiceAndPlainReply(candidateText, {
          mode: message.spoken ? "spoken" : "plain",
          ...(message.spoken || ctx.compactGreeting
            ? {
                maxSentences: Math.max(
                  0,
                  MAX_SPOKEN_PROSE_SENTENCES - ctx.spokenProseSentencesEmitted,
                ),
              }
            : {}),
          characterOverride: ctx.customCharOverride,
          speakInThirdPerson: ctx.speakThird,
          replyContext: brain.replyText,
          userMessage: brain.requestOwnWords || ctx.effectiveMessageText,
          shownDiagnosticLines: extractShownCardDiagnosticLines(
            brain.tracedCalls,
            brain.turnDetail,
          ),
        });
        if (fmt.changed) {
          candidateText = fmt.text;
          ctx.spokenSanitized = true;
        }
      }
      if (
        hadPreToolText &&
        brain.replyText.length > 0 &&
        !/\n$/.test(brain.replyText) &&
        candidateText.startsWith("```")
      ) {
        candidateText = `\n\n${candidateText}`;
      }
      candidateText = goingOnAfter(brain.replyText, held.text, candidateText, brain.tracedCalls.length > 0);
      if (candidateText.length > 0) {
        brain.openReply();
        brain.moodStream.commitHold(
          candidateText,
          ctx.verifiedMutated ? { mood: "worried", dropBufferedMoods: true } : undefined,
        );
      } else {
        brain.moodStream.commitHold("");
      }
    } else {
      brain.moodStream.commitHold("");
    }
  } else {
    // Normal (non-Strict-Verified) 0-tool banter or event turn: clean sentences already streamed live.
    brain.moodStream.flush();
    ctx.rawFullReplyForFollowThrough = brain.replyText;
    if (!isNonCorrectionEvent && brain.replyText.trim().length > 0 && preFlushVerifier) {
      brain.evidenceStancePolicy.recordNonReceiptStance(
        brain.requestOwnWords || ctx.effectiveMessageText,
        brain.replyText,
      );
      const streamEvidence = buildStreamTruthEvidence({
        baseTurnEvidence: brain.buildTurnEvidenceText(ctx.effectiveMessageText),
        notesText: notes?.text,
        memories: activeLocality?.leavesMachine ? undefined : deps.memory.all(),
        environment: deps.environment,
        leavesMachine: activeLocality?.leavesMachine === true,
        userMessage: brain.requestOwnWords || ctx.effectiveMessageText,
        candidateText: brain.replyText,
      });
      const tailOutcome = await verifyEmittedStreamTail({
        replyText: brain.replyText,
        preFlushVerifier,
        activeOnnxVerifier,
        priorReadReceipts: brain.sessionReadReceipts,
        evidenceText: streamEvidence,
        request: brain.requestOwnWords || ctx.effectiveMessageText,
        hisMessages: [brain.turnOwnerWords(), ctx.effectiveMessageText],
        ...(ctx.earlierFiles ? { earlierFiles: ctx.earlierFiles } : {}),
        readBefore,
      });
      if (tailOutcome.preFlushGuarded) ctx.preFlushGuarded = true;
      if (tailOutcome.unmatchedCompletionClaim) ctx.unmatchedCompletionClaim = true;
      ctx.guardReason = tailOutcome.guardReason;
      ctx.honestNote = tailOutcome.honestNote;
    }
  }

  // What she held back is out or dropped by now: a reply with no words ends the note here.
  ctx.waiting?.end();
}

import type { ChatSessionModelFunctions } from "node-llama-cpp";
import type { InferenceLocalityView } from "../../shared/ipc.ts";
import { createPluginTools } from "../agentTools.ts";
import { characterOverrideFromConfig, replaceInternalCaptain } from "../characterLayer.ts";
import { evaluateContextPulseTurnPolicy } from "../contextPulseTaint.ts";
import { DataRoutingPolicy, DataRoutingPolicyViolationError } from "../dataRoutingPolicy.ts";
import {
  DEFERRED_TOOL_ACTIVATION_THRESHOLD,
  DEFERRED_TOOL_AUTO_THRESHOLD,
} from "../deferredToolCatalog.ts";
import {
  collectOffMachinePrivacySignals,
  ExclusionPolicy,
  findExclusionPolicyViolation,
} from "../exclusionPolicy.ts";
import { hardenFunctionsForGrammar, ToolLoopGuard } from "../grammarGuard.ts";
import { scrubTextForCloud } from "../hybridPipeline.ts";
import { buildInterruptionRecord } from "../interruptionRecord.ts";
import { createMcpTools } from "../mcpTools.ts";
import { offMachineConsentKey, type InferenceScope } from "../openaiBackend.ts";
import { AWAY_MARK, EVENT_MARK, formLine, VOICE_MARK } from "../persona.ts";
import { TOOLS } from "../permissions.ts";
import type { ProviderKind, ProviderLocality } from "../providers/types.ts";
import { isQueueTaskId } from "../queueTaskId.ts";
import { extractRequestedRepeatCount } from "../repeatRequest.ts";
import { hasWorkedOnOwnMachine } from "../savedTasks.ts";
import { resolveMaxToolSteps } from "../sharedToolLoop.ts";
import {
  MARKS_TAINT_SOURCE,
  markedPromptPart,
  marksKeptOffPart,
  staysOnThisPc,
} from "../theseTwo/markedPrompt.ts";
import { HINTS } from "../toolRouter.ts";
import { formatVocalToneAside } from "../voice/expressiveAudio.ts";
import { alreadyDone, offersNoTools, READ_OUT_HEARD_BACK } from "./brainHelpers.ts";
import {
  createBeforeModelStepHelper,
  wrapSelectedTurnToolsHelper,
} from "./brainToolLoopHelpers.ts";
import type { BrainTurnRuntime, PhaseOutcome, TurnRunContext } from "./brainTurnRuntime.ts";
import type { TurnConsent } from "./brainTypes.ts";

/**
 * Phase 4: Resolves active inference locality, enforces marks PC-locality & instructions
 * refresh, wires off-machine policy/consent gates, and opens the engine chat session.
 */
export async function authorizeRouteAndOpenSessionPhase(
  brain: BrainTurnRuntime,
  ctx: TurnRunContext,
): Promise<PhaseOutcome> {
  const { deps } = brain;
  const { message, turnTaskId, signal, offMachine } = ctx;

  await deps.engine.prepareLocality?.();
  const activeLocality =
    deps.engine.effectiveLocality?.(turnTaskId) ?? deps.engine.inferenceLocality?.() ?? null;
  ctx.activeLocality = activeLocality;

  // His marks (8A) go to a model on this PC only (R64). A route off it, or one whose place
  // is not known, gets one line in their place, and they make nothing of the turn outside
  // text. Sent, they are outside text from here on, as a pulse is (below).
  const marksKept = { off: false };
  const keepMarksOff = (): void => {
    if (marksKept.off) return;
    marksKept.off = true;
    console.warn("[brain] marks: kept off an off-machine call");
  };
  ctx.marksKept = marksKept;
  ctx.keepMarksOff = keepMarksOff;

  if (brain.turnMarks !== null) {
    if (staysOnThisPc(activeLocality)) {
      brain.turnMarksSent = true;
      // From here her draft, and what her tools read, may quote them: no call made with the
      // turn's stop leaves this PC, a step it escalates or one of her tools' (R67, R68).
      brain.marksKeptHere.set(signal, { said: false });
      brain.noteMarkedOutsideText();
      // Text off his screen in the conversation now, as after a look at it: the same asks
      // (web search first) until a new conversation or an excision clears it (R69).
      brain.visualTaint = { source: MARKS_TAINT_SOURCE };
      ctx.turnProvenance.add("outside_tainted");
      deps.engine.setActiveTask?.(turnTaskId, {
        paths: [...ctx.turnPaths],
        apps: [...ctx.turnApps],
        urls: [...ctx.turnUrls],
        titles: [...ctx.turnTitles],
        provenance: [...ctx.turnProvenance],
        dataKinds: [...ctx.turnDataKinds],
      });
    } else {
      keepMarksOff();
    }
  }

  // Her instructions only describe the abilities, character & locality that are active.
  // When one changes mid-conversation they are written afresh; local memory stays excluded off-machine.
  const characterOverride = characterOverrideFromConfig(deps.config.value.character);
  const activeCausalGround =
    typeof deps.causalGround === "function" ? deps.causalGround() : (deps.causalGround ?? null);
  if (activeCausalGround) {
    await activeCausalGround.hydrateIfPersisted().catch(() => undefined);
  }
  const agencyModeNow = deps.config.value.companion?.agencyMode ?? "copilot";
  const scaffoldingLevelNow = activeCausalGround
    ? activeCausalGround.getAgencyTelemetrySync(agencyModeNow).scaffoldingLevel
    : agencyModeNow === "delegate"
      ? "autonomous_delegate"
      : agencyModeNow === "socratic_mentor"
        ? "high_guidance"
        : "balanced_copilot";
  const abilities = JSON.stringify({
    abilities: brain.abilities(),
    character: characterOverride ?? null,
    agencyMode: agencyModeNow,
    scaffoldingLevel: scaffoldingLevelNow,
    locality: activeLocality
      ? {
          leavesMachine: activeLocality.leavesMachine,
          scope: activeLocality.scope,
          provider: activeLocality.provider,
          host: activeLocality.host,
        }
      : null,
  });
  if (
    brain.instructionsDirty ||
    (brain.instructedFor !== null && brain.instructedFor !== abilities)
  ) {
    deps.engine.refresh();
    brain.instructionsDirty = false;
  }
  brain.instructedFor = abilities;

  const toProviderKind = (
    p: InferenceLocalityView["provider"] | ProviderKind | undefined,
  ): ProviderKind | undefined => {
    if (!p || p === "local") return undefined;
    if (p === "openai-compatible") return "openai";
    return p;
  };
  ctx.toProviderKind = toProviderKind;

  const assertOffMachineStepAllowed = async (
    target: { provider?: ProviderKind; locality?: ProviderLocality },
    extraValues: readonly unknown[] = [],
  ): Promise<void> => {
    const targetLocality = target.locality ?? activeLocality?.scope ?? "local-gguf";
    if (targetLocality === "local-gguf" || targetLocality === "local-loopback") return;
    const targetProvider = target.provider ?? toProviderKind(activeLocality?.provider);
    if (
      brain.offlineCoordinator &&
      !brain.offlineCoordinator.isProviderLocalityAvailable(targetLocality)
    ) {
      throw new DataRoutingPolicyViolationError(
        {
          allowed: false,
          mode: "local-only",
          reason:
            brain.offlineCoordinator.getState().reason ??
            `Offline reduced mode blocks off-machine inference (${targetLocality}).`,
          matchedRuleId: "offline-mode",
        },
        targetLocality,
        targetProvider,
      );
    }
    const stepBuckets = {
      paths: new Set(ctx.turnPaths),
      urls: new Set(ctx.turnUrls),
      apps: new Set(ctx.turnApps),
      titles: new Set(ctx.turnTitles),
      dataKinds: new Set(ctx.turnDataKinds),
    };
    const stepExclusion =
      brain.exclusionPolicy ??
      deps.memory?.getExclusionPolicy?.() ??
      deps.engine.getExclusionPolicy?.() ??
      new ExclusionPolicy({
        home: deps.environment.home,
        workspace: deps.environment.workspace,
      });
    collectOffMachinePrivacySignals(extraValues, stepBuckets, stepExclusion);
    const violation = findExclusionPolicyViolation(stepBuckets, stepExclusion);
    if (violation) {
      throw new DataRoutingPolicyViolationError(
        {
          allowed: false,
          mode: "local-only",
          reason: violation.reason,
          matchedRuleId: "exclusion-policy",
        },
        targetLocality,
        targetProvider,
      );
    }
    if (brain.readOutsideText) ctx.turnProvenance.add("outside_tainted");
    if (
      brain.turnReadLocalOnly ||
      brain.sessionReadLocalOnly ||
      deps.engine.isSessionLocalOnly?.() === true
    ) {
      stepBuckets.dataKinds.add("local-only");
      ctx.turnDataKinds.add("local-only");
      ctx.turnProvenance.add("outside_tainted");
    }
    const policy =
      brain.dataRoutingPolicy ??
      deps.engine.getDataRoutingPolicy?.() ??
      deps.engine.getModelRouter?.()?.getDataRoutingPolicy() ??
      new DataRoutingPolicy({
        home: deps.environment.home,
        workspace: deps.environment.workspace,
      });
    await policy.assertAllowedAsync({
      paths: [...stepBuckets.paths],
      apps: [...stepBuckets.apps],
      urls: [...stepBuckets.urls],
      titles: [...stepBuckets.titles],
      provenance: [...ctx.turnProvenance],
      dataKinds: [...stepBuckets.dataKinds],
      targetProvider,
      targetLocality,
    });
  };
  ctx.assertOffMachineStepAllowed = assertOffMachineStepAllowed;

  // Consent sent with the message covers this turn, and only the model it was given for:
  // the one named with it, else the route the turn starts on. A model the turn escalates
  // to is asked about in its own right. Only "allow-session" at the prompt (or the
  // consent RPC) covers the turns after it. Each target the turn may send to is kept
  // with how the user consented to it (and goes into the cost audit with the call).
  const turnConsent: TurnConsent = {
    signal,
    targets: new Map<string, string>(),
    messageTarget:
      message.cloudConsent !== true
        ? null
        : (message.cloudConsentTarget ??
          (activeLocality?.leavesMachine ? offMachineConsentKey(activeLocality) : null)),
    staysLocal: activeLocality?.leavesMachine !== true,
  };
  brain.turnConsent = turnConsent;

  const ensureOffMachineConsent = async (loc: {
    provider: string;
    scope: InferenceScope;
    host?: string | null;
    label?: string;
  }): Promise<void> => {
    await brain.authorizeOffMachine(loc, { signal, purpose: "turn" });
  };
  ctx.ensureOffMachineConsent = ensureOffMachineConsent;

  ctx.assertOffMachineClipboardAllowed = async (sanitizedText: string): Promise<void> => {
    const loc =
      deps.engine.effectiveLocality?.(turnTaskId) ?? deps.engine.inferenceLocality?.();
    if (!loc?.leavesMachine) return;
    await assertOffMachineStepAllowed(
      {
        provider: toProviderKind(loc.provider),
        locality: loc.scope,
      },
      [sanitizedText],
    );
    await ensureOffMachineConsent(loc);
  };

  ctx.consentNote = (consentKey: string): string => {
    const basis = turnConsent.targets.get(consentKey);
    return basis ? `; consent ${consentKey} (${basis})` : "";
  };

  // A dry run only pretends to use her tools: its prompt goes to its model like any
  // other, so it is asked about, recorded and held back the same way.
  const heldBack = deps.engine.heldBackOffMachineRoute?.(turnTaskId) ?? null;
  if (heldBack) {
    // Bound off this machine, but the router kept this turn here: nothing is sent.
    const { reason } = heldBack;
    brain.recordOffMachineCall(turnTaskId, heldBack, "model_call_blocked", reason, []);
  } else if (activeLocality?.leavesMachine) {
    const provider = toProviderKind(activeLocality.provider) ?? "openai";
    const routeBinding = deps.engine.routeSummary?.()?.binding ?? null;
    offMachine.call = {
      provider,
      modelId:
        routeBinding?.provider === provider
          ? routeBinding.modelId
          : deps.config.value.inference.model.trim() || "unknown",
      locality: activeLocality.scope,
      dataKinds: ctx.turnDataKinds,
      sent: false,
      settled: false,
      consentKey: offMachineConsentKey(activeLocality),
      host: activeLocality.host,
    };
    offMachine.first = offMachine.call;
  }
  if (activeLocality?.leavesMachine) {
    await assertOffMachineStepAllowed({
      provider: toProviderKind(activeLocality.provider),
      locality: activeLocality.scope,
    });
    await ensureOffMachineConsent(activeLocality);
  }
  ctx.session = await deps.engine.session(brain.instructions(activeLocality ?? undefined), {
    allowHistoryTransfer: message.allowHistoryTransfer === true,
  });
  if (signal.aborted) return { earlyReturn: true };

  // Defense-in-depth: if session resolution selected an off-machine route (e.g. a Home Cluster
  // peer) that was not yet reflected in `activeLocality`, upgrade locality and enforce policy +
  // consent BEFORE Phase 5 can assemble saved memories into the prompt.
  const openedSession = ctx.session as {
    leavesMachine?: boolean;
    getLocalityView?: () => InferenceLocalityView;
  } | null;
  if (openedSession?.leavesMachine === true && ctx.activeLocality?.leavesMachine !== true) {
    const upgraded =
      openedSession.getLocalityView?.() ??
      deps.engine.effectiveLocality?.(turnTaskId) ?? {
        provider: "openai",
        scope: "private-lan" as const,
        host: null,
        leavesMachine: true,
        label: "home-cluster",
      };
    ctx.activeLocality = upgraded;
    turnConsent.staysLocal = false;
    await assertOffMachineStepAllowed({
      provider: toProviderKind(upgraded.provider),
      locality: upgraded.scope,
    });
    await ensureOffMachineConsent(upgraded);
    if (signal.aborted) return { earlyReturn: true };
  }

  return { earlyReturn: false };
}

/**
 * Phase 5: Builds, routes, wraps, and grammar-hardens the turn's tool catalog, anchors the
 * KV prefix, formats local-only asides (notes, rapport, tone, context pulse, saved tasks,
 * repair, interruption record, marks), and prepares `beforeModelStep`.
 */
export async function assembleToolsAndPromptPhase(
  brain: BrainTurnRuntime,
  ctx: TurnRunContext,
): Promise<PhaseOutcome> {
  const { deps } = brain;
  const {
    message,
    signal,
    turnTaskId,
    turnDryRun,
    activeLocality,
    visualTaintedNow,
    antiCheatLockedNow,
    offerSaveTask,
    ownTurn,
    interrupted,
  } = ctx;

  const effectiveMaxToolSteps = resolveMaxToolSteps(deps.maxToolSteps);
  ctx.effectiveMaxToolSteps = effectiveMaxToolSteps;
  brain.currentTurnMessageText = ctx.effectiveMessageText;
  brain.turnEphemeralToolOutputs.length = 0;
  brain.activeTurnLeavesMachine = activeLocality?.leavesMachine === true;
  brain.turnProbeClient = null;
  brain.lastStepTelemetries = [];

  const host = brain.toolHost(effectiveMaxToolSteps);
  ctx.host = host;

  // Overlap local memory/CMI/room-twin recall with skill/workflow loading, tool routing, and
  // prefix anchoring; capture any error lazily so early abort/throw never causes an unhandled rejection.
  let notesError: unknown = null;
  let hasNotesError = false;
  const notesPromise: Promise<TurnRunContext["notes"]> | null =
    message.event || activeLocality?.leavesMachine || signal.aborted
      ? null
      : brain
          .notesFor(message.text, {
            leavesMachine: activeLocality?.leavesMachine === true,
            tainted: brain.readOutsideText || visualTaintedNow,
          })
          .catch((err: unknown) => {
            notesError = err;
            hasNotesError = true;
            return null;
          });

  const mark = message.event
    ? `${EVENT_MARK} `
    : message.spoken
      ? `${VOICE_MARK} `
      : message.away
        ? `${AWAY_MARK} `
        : "";
  // Telling an event is only telling. Its text can carry a program's output or old
  // log lines, so she gets no tools while relaying it; whatever such text "asks for"
  // cannot be carried out. A correction gets tools, as it exists to make her act, unless
  // it only asks her to answer: a retry after tools ran, or the wrap-up once her time ran
  // out (`offersNoTools`).
  const builtInUsual = brain.buildBuiltInTools(
    host,
    message,
    turnTaskId,
    signal,
    ctx.turnDataKinds,
    ctx.turnProvenance,
    () => ctx.assertOffMachineClipboardAllowed,
  );
  const usual: ChatSessionModelFunctions = offersNoTools(message)
    ? {}
    : {
        ...builtInUsual,
        ...(deps.mcp ? createMcpTools(host, deps.mcp) : {}),
        ...(deps.pluginRegistry && deps.pluginExecutors
          ? createPluginTools(host, deps.pluginRegistry, deps.pluginExecutors)
          : {}),
        ...(await brain.createSkillAndWorkflowTools(host, builtInUsual)),
      };
  const everyTool = deps.lab?.tools ? deps.lab.tools(usual, host) : usual;
  ctx.everyTool = everyTool;

  const loopGuard = new ToolLoopGuard({
    maxCallsPerTurn: effectiveMaxToolSteps,
    timesAskedFor: (tool, args) =>
      extractRequestedRepeatCount(brain.requestOwnWords || ctx.effectiveMessageText, tool, args),
  });
  ctx.loopGuard = loopGuard;
  const totalToolCount = Object.keys(everyTool).length;
  if (totalToolCount > 0) {
    brain.deferredCatalog.syncFromFunctions(everyTool, { mcpHub: deps.mcp ?? null });
  }
  const deferredMode = deps.config.value.deferredToolCatalog ?? "auto";
  const useDeferredTier0 =
    !message.event &&
    !ctx.routedOfferedOverride &&
    ((deferredMode === "on" && totalToolCount > DEFERRED_TOOL_ACTIVATION_THRESHOLD) ||
      (deferredMode === "auto" && totalToolCount >= DEFERRED_TOOL_AUTO_THRESHOLD));
  const fitted = useDeferredTier0
    ? brain.deferredCatalog.buildTier0Functions(everyTool, {
        host,
        shadowIfc: brain.shadowIfc,
        sequenceGuard: brain.sequenceGuard,
        loopGuard,
      }).functions
    : await brain.fitting(everyTool, message);
  const routedOfferedOverride = ctx.routedOfferedOverride;
  const routedTools =
    routedOfferedOverride && !message.event
      ? Object.fromEntries(
          Object.entries(fitted).filter(([name]) => routedOfferedOverride.includes(name)),
        )
      : fitted;
  // After an offer to save, his next message gets `save_task` whatever the routing said.
  const saveTaskFn = everyTool[TOOLS.saveTask];
  // `save_task` costs about 400 tokens of every turn's window, so it is on offer only when
  // it may be wanted: after her offer, for his words ("save that"), once two calls on his
  // own machines worked, and for a correction that sends her to save.
  const saveTaskWanted =
    offerSaveTask ||
    message.correction === true ||
    (HINTS[TOOLS.saveTask]?.words?.test(message.text) ?? false) ||
    hasWorkedOnOwnMachine(brain.savedTasks);
  const routedWithoutSave = Object.fromEntries(
    Object.entries(routedTools).filter(([name]) => name !== TOOLS.saveTask),
  );
  const selectedTools: ChatSessionModelFunctions = saveTaskWanted
    ? saveTaskFn && !Object.hasOwn(routedTools, TOOLS.saveTask)
      ? { ...routedTools, [TOOLS.saveTask]: saveTaskFn }
      : routedTools
    : routedWithoutSave;
  const wrappedSelectedTools: ChatSessionModelFunctions = wrapSelectedTurnToolsHelper({
    deps,
    selectedTools,
    message,
    signal,
    antiCheatLockedNow,
    activeLocality,
    turnTaskId,
    turnDryRun,
    activeExclusion: ctx.activeExclusion,
    privacyBuckets: ctx.privacyBuckets,
    turnPaths: ctx.turnPaths,
    turnApps: ctx.turnApps,
    turnUrls: ctx.turnUrls,
    turnTitles: ctx.turnTitles,
    turnProvenance: ctx.turnProvenance,
    turnDataKinds: ctx.turnDataKinds,
    coActDecisions: brain.coActDecisions,
    moodStream: brain.moodStream,
    currentTurnIsEvent: brain.currentTurnIsEvent,
    tracedCalls: brain.tracedCalls,
    turnDetail: brain.turnDetail,
    untracedRuns: brain.untracedRuns,
    turnEphemeralToolOutputs: brain.turnEphemeralToolOutputs,
    savedTasks: brain.savedTasks,
    waitWhileHeld: (sig) => brain.waitWhileHeld(sig),
    isBeingWritten: (sig) => brain.isBeingWritten(sig),
    currentLatchState: () => brain.currentLatchState(),
    getOutsideNotes: () => brain.outsideNotes,
    getSavedTaskRanOwnMachine: () => brain.savedTaskRanOwnMachine,
    setSavedTaskRanOwnMachine: (val) => {
      brain.savedTaskRanOwnMachine = val;
    },
    setInFlight: (running) => {
      brain.inFlight = running;
    },
    clearInFlightIf: (running) => {
      if (brain.inFlight === running) brain.inFlight = null;
    },
    noteCutCall: (toolName, sig, tracedBefore, untracedBefore, result) =>
      brain.noteCutCall(toolName, sig, tracedBefore, untracedBefore, result),
    incrementToolsDone: () => {
      brain.toolsDone += 1;
    },
    incrementActionsRun: () => {
      brain.actionsRun += 1;
    },
    savedTaskTools: () => brain.savedTaskTools(),
    markExclusionPolicyHit: () => {
      brain.exclusionPolicyHit = true;
      brain.lanOwnerHandoffBlocked = true;
    },
    markLanOwnerHandoffBlocked: () => {
      brain.lanOwnerHandoffBlocked = true;
    },
    getTaintFlags: () => ({
      readOutsideText: brain.readOutsideText,
      turnReadUnsaved: brain.turnReadUnsaved,
      turnReadLocalOnly: brain.turnReadLocalOnly,
      sessionReadLocalOnly: brain.sessionReadLocalOnly,
      visualTaint: brain.visualTaint,
    }),
    resolveWorkflowRecorder: () => brain.resolveWorkflowRecorder(),
  });
  const functions = hardenFunctionsForGrammar(
    wrappedSelectedTools,
    loopGuard,
    undefined,
    (entry) =>
      host.traced?.({
        tool: entry.tool,
        input: entry.input,
        result: entry.result,
        outcome: "refused",
        asked: false,
        ms: 0,
        gate: "refused",
        gateReason: entry.gateReason,
      }),
  );
  if (signal.aborted) return { earlyReturn: true };
  ctx.functions = functions;
  brain.offeredNow = Object.keys(functions);
  if (ctx.hookCtx) ctx.hookCtx.offeredTools = [...brain.offeredNow];
  // So that a later change to the conversation does not cost reading the
  // instructions again; see the engine.
  await deps.engine.anchor(functions, signal);
  if (signal.aborted) return { earlyReturn: true };

  const notes = notesPromise ? await notesPromise : null;
  if (signal.aborted) return { earlyReturn: true };
  if (hasNotesError) throw notesError;
  ctx.notes = notes;
  // Counted as shown only now that the message carrying them is really being sent.
  for (const key of notes?.keys ?? []) brain.notesGiven.add(key);
  if (notes?.usedLocalOpenLoops) {
    ctx.turnDataKinds.add("local-only");
    brain.sessionReadLocalOnly = true;
    brain.sessionReadUntrustedLocalOnly = true;
    brain.lanOwnerHandoffBlocked = true;
    brain.nonPulseLanHandoffBlocked = true;
    brain.sessionLocalOnlySources.add("open-loops");
    deps.engine.markSessionLocalOnly?.();
  }
  if (notes?.usedLocalRoomTwin) {
    ctx.turnDataKinds.add("local-only");
    brain.sessionReadLocalOnly = true;
    brain.lanOwnerHandoffBlocked = true;
    brain.sessionLocalOnlySources.add("room-digital-twin");
    deps.engine.markSessionLocalOnly?.();
  }
  brain.moodStream.hideToolMarkup = Object.keys(functions).length === 0;
  const isQueuedBackgroundTask = isQueueTaskId(turnTaskId);
  ctx.isQueuedBackgroundTask = isQueuedBackgroundTask;

  const cascadeMayEscalate =
    deps.engine.getModelRouter?.()?.getCascadeConfig?.()?.enabled === true &&
    !brain.sessionReadLocalOnly &&
    deps.engine.isSessionLocalOnly?.() !== true;
  const rapportAside =
    !message.event &&
    !isQueuedBackgroundTask &&
    !activeLocality?.leavesMachine &&
    !cascadeMayEscalate &&
    deps.companionState
      ? deps.companionState.formatRapportAside({
          now: deps.lab?.now?.(),
          consumeJoke: !turnDryRun && !brain.readOutsideText && !visualTaintedNow,
        }).line
      : null;
  if (rapportAside) {
    ctx.turnDataKinds.add("local-only");
    brain.sessionReadLocalOnly = true;
    brain.sessionLocalOnlySources.add("companion-state");
    deps.engine.markSessionLocalOnly?.({ cloudOnly: true });
  }
  const toneAside =
    !message.event && !activeLocality?.leavesMachine && message.vocalTone
      ? formatVocalToneAside(message.vocalTone, message.vocalToneConfidence)
      : null;
  if (toneAside) {
    ctx.turnDataKinds.add("local-only");
    brain.sessionReadLocalOnly = true;
    brain.sessionLocalOnlySources.add("vocal-tone");
    deps.engine.markSessionLocalOnly?.({ cloudOnly: true });
  }
  const contextPulseAside = !activeLocality?.leavesMachine ? ctx.pendingContextPulseAside : null;
  ctx.contextPulseAside = contextPulseAside;
  if (contextPulseAside) {
    const pulseTurnPolicy = evaluateContextPulseTurnPolicy({
      contextPulseTaint: true,
      nonPulseOutsideText: brain.nonPulseOutsideText,
      visualTaint: visualTaintedNow,
      audioTaint: brain.audioTaint,
    });
    if (pulseTurnPolicy.policyContext.readOutsideText) {
      brain.readOutsideText = true;
    }
    brain.contextPulseTaint = true;
    if (pulseTurnPolicy.lanOwnerHandoffBlocked) {
      brain.lanOwnerHandoffBlocked = true;
    }
    ctx.turnProvenance.add("outside_tainted");
    ctx.turnDataKinds.add("local-only");
    brain.turnReadLocalOnly = true;
    brain.sessionReadLocalOnly = true;
    brain.sessionReadUntrustedLocalOnly = true;
    brain.sessionLocalOnlySources.add("context-pulse");
    deps.engine.markSessionLocalOnly?.();
    deps.engine.setActiveTask?.(turnTaskId, {
      paths: [...ctx.turnPaths],
      apps: [...ctx.turnApps],
      urls: [...ctx.turnUrls],
      titles: [...ctx.turnTitles],
      provenance: [...ctx.turnProvenance],
      dataKinds: [...ctx.turnDataKinds],
    });
  }

  const carriedTask = brain.continuationOf(message) ? message.text : null;
  const savedTaskAside =
    !message.event && !activeLocality?.leavesMachine
      ? brain.savedTaskPicks
          .filter((pick) => carriedTask === null || !alreadyDone(carriedTask, pick.toolName))
          .map(
            (pick) =>
              `He may mean the task he saved, "${pick.name}" (tool ${pick.toolName}). Use it rather than redoing the steps.`,
          )
          .join("\n")
      : "";
  const repairAside =
    ownTurn && !isQueuedBackgroundTask && !activeLocality?.leavesMachine
      ? brain.takeRepairAside()
      : null;
  brain.repairAsideTaken = repairAside;
  const activeCausalGroundForAside =
    typeof deps.causalGround === "function" ? deps.causalGround() : (deps.causalGround ?? null);
  const sharedGroundAside =
    !message.event &&
    !isQueuedBackgroundTask &&
    !activeLocality?.leavesMachine &&
    activeCausalGroundForAside
      ? activeCausalGroundForAside.formatSharedGroundDeltaForTurn()
      : null;
  if (sharedGroundAside) {
    ctx.turnDataKinds.add("local-only");
    brain.sessionReadLocalOnly = true;
    brain.sessionLocalOnlySources.add("shared-ground");
    deps.engine.markSessionLocalOnly?.({ cloudOnly: true });
  }
  const aside = [
    brain.clock.next(deps.lab?.now?.()),
    ctx.onScreen,
    savedTaskAside,
    repairAside,
    message.overReadOut === true
      ? replaceInternalCaptain(READ_OUT_HEARD_BACK, deps.config.value.character.userAddress)
      : null,
    rapportAside,
    toneAside,
    sharedGroundAside,
    contextPulseAside?.text ?? null,
  ]
    .filter(Boolean)
    .join("\n");

  const characterOverride = characterOverrideFromConfig(deps.config.value.character);
  const promptTier = brain.resolvePromptTier(activeLocality ?? undefined);
  const form = message.event
    ? ""
    : `\n\n${formLine(message.spoken, characterOverride, promptTier)}`;
  const record = interrupted
    ? buildInterruptionRecord({
        ...interrupted,
        offMachine: activeLocality?.leavesMachine === true,
      })
    : "";
  const turnMarks = brain.turnMarks;
  const marked =
    turnMarks === null
      ? ""
      : brain.turnMarksSent
        ? markedPromptPart(turnMarks.block)
        : marksKeptOffPart(turnMarks.block);
  const rawPrompt = `${mark}${ctx.effectiveMessageText}${marked}${aside ? `\n\n${aside}` : ""}${record}${notes?.text ?? ""}${form}`;
  const prompt = activeLocality?.leavesMachine
    ? scrubTextForCloud(rawPrompt, new Map(), deps.environment.home, deps.environment.userName)
    : rawPrompt;
  ctx.prompt = prompt;
  deps.lab?.onPrompt?.(prompt);

  ctx.beforeModelStep = createBeforeModelStepHelper({
    deps,
    activeLocality,
    toProviderKind: ctx.toProviderKind,
    turnMarks,
    getTurnMarksSent: () => brain.turnMarksSent,
    marksKept: ctx.marksKept,
    keepMarksOff: ctx.keepMarksOff,
    instructionsFor: (loc) => brain.instructions(loc ?? undefined),
    offMachine: ctx.offMachine,
    turnDataKinds: ctx.turnDataKinds,
    signal,
    hasMarksKeptHere: () => brain.marksKeptHere.has(signal),
    keepTurnOnThisPc: (sig) => brain.keepTurnOnThisPc(sig),
    assertOffMachineStepAllowed: ctx.assertOffMachineStepAllowed,
    ensureOffMachineConsent: ctx.ensureOffMachineConsent,
    recordOffMachineCall: (taskId, call, kind, reason, dataKinds) =>
      brain.recordOffMachineCall(taskId, call, kind, reason, dataKinds),
    turnTaskId,
    tracedCalls: brain.tracedCalls,
    costAudit: brain.costAudit,
    message,
    consentNote: ctx.consentNote,
    offMachineDataKinds: (call) => brain.offMachineDataKinds(call),
  });

  const promptTextTokens = deps.engine.countTokens?.(prompt) ?? null;
  const heldBeforePrompt = deps.engine.meter?.()?.held ?? ctx.meterBefore?.held ?? null;
  ctx.promptTokens =
    promptTextTokens === null
      ? null
      : heldBeforePrompt === null
        ? promptTextTokens
        : heldBeforePrompt + promptTextTokens;

  return { earlyReturn: false };
}

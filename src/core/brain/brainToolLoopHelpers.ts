import type { ChatHistoryItem, ChatSessionModelFunctions } from "node-llama-cpp";
import type { InferenceLocalityView } from "../../shared/ipc.ts";
import { looksLikeFailedResult } from "../agentTools.ts";
import { EscalationRefusedError } from "../cascade.ts";
import { OutcomeLedger, outcomePromptDirective } from "../characterState.ts";
import { selectCoActExecutionTier, type CoActTierSelection } from "../coactRouter.ts";
import {
  applyDeterministicOwnerTurnCues,
  evaluateContextPulseTurnPolicy,
  extractDeterministicOwnerTurnCues,
  hasContextPulseInHistory,
  stripContextPulseFromHistory,
} from "../contextPulseTaint.ts";
import { disclosedKindsForTool, type CostAuditLog } from "../costAudit.ts";
import {
  collectPrivacySignalsFromValue,
  findExclusionPolicyViolation,
  type ExclusionPolicy,
} from "../exclusionPolicy.ts";
import { ownCharsIn } from "../erasureHiddenNotes.ts";
import { scrubTextForCloud } from "../hybridPipeline.ts";
import { withoutSecrets } from "../learner.ts";
import type { ProvenanceClass } from "../memory.ts";
import { OffMachineRefusedError, recordModelCallAttempt } from "../modelCallGate.ts";
import type { MoodStream } from "../moodStream.ts";
import {
  offMachineConsentKey,
  scrubJsonValueStrings,
  type BeforeModelStepContext,
  type BeforeModelStepResult,
  type InferenceScope,
} from "../openaiBackend.ts";
import { TOOLS } from "../permissions.ts";
import type { ProviderKind, ProviderLocality } from "../providers/types.ts";
import type { LatchState, SavedTaskJournal } from "../savedTaskJournal.ts";
import { CACHEABLE_SAFE_TOOLS } from "../semanticCache.ts";
import { onThisPc, withMarksKeptOff, type MarkedTurn } from "../theseTwo/markedPrompt.ts";
import { clipForTrace, type TracedCall } from "../trace.ts";
import type { WorkflowRecorder } from "../workflowRecorder.ts";
import {
  ACTION_TOOLS,
  DETAIL_SHOWN_NOTE,
  NEVER_SAVED,
  NOT_STARTED_AFTER_STOP,
  savedTasksAreNotNotes,
  splitHistoryExchanges,
} from "./brainHelpers.ts";
import type {
  BrainDeps,
  OffMachineCall,
  QueuedMessage,
  TurnTaintProvenance,
  UntracedRun,
} from "./brainTypes.ts";

export function wrapSelectedTurnToolsHelper(ctx: {
  deps: BrainDeps;
  selectedTools: ChatSessionModelFunctions;
  message: QueuedMessage;
  signal: AbortSignal;
  antiCheatLockedNow: boolean;
  activeLocality: InferenceLocalityView | null;
  turnTaskId: string;
  turnDryRun: boolean;
  activeExclusion: ExclusionPolicy | null;
  privacyBuckets: {
    paths: Set<string>;
    urls: Set<string>;
    apps: Set<string>;
    titles: Set<string>;
    dataKinds: Set<string>;
  };
  turnPaths: Set<string>;
  turnApps: Set<string>;
  turnUrls: Set<string>;
  turnTitles: Set<string>;
  turnProvenance: Set<ProvenanceClass>;
  turnDataKinds: Set<string>;
  coActDecisions: CoActTierSelection[];
  moodStream: MoodStream;
  currentTurnIsEvent: boolean;
  tracedCalls: TracedCall[];
  turnDetail: { length: number };
  untracedRuns: UntracedRun[];
  turnEphemeralToolOutputs: { tool: string; text: string }[];
  savedTasks: SavedTaskJournal;
  waitWhileHeld: (signal: AbortSignal) => Promise<void>;
  isBeingWritten: (signal: AbortSignal) => boolean;
  currentLatchState: () => LatchState;
  getOutsideNotes: () => number;
  getSavedTaskRanOwnMachine: () => boolean;
  setSavedTaskRanOwnMachine: (val: boolean) => void;
  setInFlight: (running: { tool: string; startedAt: number } | null) => void;
  clearInFlightIf: (running: { tool: string; startedAt: number }) => void;
  noteCutCall: (
    toolName: string,
    signal: AbortSignal,
    tracedBefore: number,
    untracedBefore: number,
    result: unknown,
  ) => void;
  incrementToolsDone: () => void;
  incrementActionsRun: () => void;
  savedTaskTools: () => Promise<{ toolName: string; name: string }[]>;
  markExclusionPolicyHit: () => void;
  markLanOwnerHandoffBlocked: () => void;
  getTaintFlags: () => {
    readOutsideText: boolean;
    turnReadUnsaved: boolean;
    turnReadLocalOnly: boolean;
    sessionReadLocalOnly: boolean;
    visualTaint: { source: string } | null;
  };
  resolveWorkflowRecorder: () => WorkflowRecorder | undefined;
}): ChatSessionModelFunctions {
  const { deps, selectedTools, message, signal, privacyBuckets, activeExclusion } = ctx;
  return Object.fromEntries(
    Object.entries(selectedTools).map(([toolName, def]) => {
      if (!def || typeof def.handler !== "function") return [toolName, def];
      const isScreenOrWindowTool =
        toolName.includes("screen") ||
        toolName.includes("window") ||
        toolName.includes("desktop") ||
        toolName.includes("notice") ||
        toolName === "see" ||
        toolName === "open_app";
      const origHandler = def.handler;
      const isCoActGuiTool = toolName === TOOLS.operate || toolName === TOOLS.arrangeWindows;
      return [
        toolName,
        {
          ...def,
          handler: async (params: unknown) => {
            // While he is talking over her, a call that has not begun waits for his words.
            await ctx.waitWhileHeld(signal);
            if (signal.aborted) return NOT_STARTED_AFTER_STOP;
            if (isCoActGuiTool) {
              const pRec =
                params && typeof params === "object" && !Array.isArray(params)
                  ? (params as Record<string, unknown>)
                  : {};
              const targetDesc =
                typeof pRec["name"] === "string"
                  ? pRec["name"]
                  : typeof pRec["control"] === "string"
                    ? pRec["control"]
                    : typeof pRec["target"] === "string"
                      ? pRec["target"]
                      : typeof pRec["text"] === "string"
                        ? pRec["text"]
                        : toolName;
              const winTitle =
                typeof pRec["window"] === "string"
                  ? pRec["window"]
                  : typeof pRec["app"] === "string"
                    ? pRec["app"]
                    : undefined;
              const rawAct = typeof pRec["action"] === "string" ? pRec["action"].trim() : "";
              const mappedAction =
                rawAct === "click" ||
                rawAct === "press" ||
                rawAct === "fill" ||
                rawAct === "type" ||
                rawAct === "key" ||
                rawAct === "scroll" ||
                rawAct === "inspect"
                  ? rawAct
                  : "press";
              const coActSelection = selectCoActExecutionTier({
                intent: `${toolName} ${targetDesc}`,
                targetDescription: targetDesc,
                action: mappedAction,
                safety: {
                  handsOff: deps.config.value.handsOff,
                  antiCheatLocked: ctx.antiCheatLockedNow,
                  ...(winTitle ? { windowTitle: winTitle } : {}),
                },
                semanticApiAvailable: Boolean(deps.desktop?.mcpBridge || deps.hands?.mcpBridge),
                visualGroundingAvailable: Boolean(deps.desktop?.sight),
              });
              ctx.coActDecisions.push(coActSelection);
              if (ctx.coActDecisions.length > 50) {
                ctx.coActDecisions.splice(0, ctx.coActDecisions.length - 50);
              }
              if (!coActSelection.allowed) {
                return `That failed: ${coActSelection.blockedReason ?? coActSelection.reason}`;
              }
            }
            for (const k of disclosedKindsForTool(toolName)) ctx.turnDataKinds.add(k);
            collectPrivacySignalsFromValue(params, privacyBuckets, {
              scanAppsInStrings: true,
              scanDomainCandidates: true,
              treatStringsAsTitles: isScreenOrWindowTool,
              ...(activeExclusion ? { exclusionPolicy: activeExclusion } : {}),
            });
            deps.engine.setActiveTask?.(ctx.turnTaskId, {
              paths: [...ctx.turnPaths],
              apps: [...ctx.turnApps],
              urls: [...ctx.turnUrls],
              titles: [...ctx.turnTitles],
              provenance: [...ctx.turnProvenance],
              dataKinds: [...ctx.turnDataKinds],
            });
            if (!ctx.currentTurnIsEvent && !ctx.moodStream.isHoldingForVerification()) {
              ctx.moodStream.afterTool();
              ctx.moodStream.beginVerificationHold();
            }
            const tracedBefore = ctx.tracedCalls.length;
            ctx.setSavedTaskRanOwnMachine(false);
            const latchesBefore = ctx.currentLatchState();
            // Whether this call itself brings outside text in, even once the latches are on.
            const notesBefore = ctx.getOutsideNotes();
            // Whether this call noted items for the card (8B-3b), read the same way.
            const detailBefore = ctx.turnDetail.length;
            // Running from here, past its wait: cut in on now, it may partly happen.
            const untracedBefore = ctx.untracedRuns.length;
            const running = { tool: toolName, startedAt: Date.now() };
            ctx.setInFlight(running);
            const callBegan = Date.now();
            let result: Awaited<ReturnType<typeof origHandler>>;
            try {
              result = await origHandler(params as never);
            } catch (error) {
              const failedCall = {
                tool: toolName,
                args: params,
                ok: false,
                asked: false,
                before: latchesBefore,
                after: ctx.currentLatchState(),
                notedOutside: ctx.getOutsideNotes() > notesBefore,
              };
              // Back after his edit cut it off: filed under no request (see below).
              if (ctx.isBeingWritten(signal)) ctx.savedTasks.record(failedCall);
              else ctx.savedTasks.noteUnfiled(failedCall);
              ctx.noteCutCall(toolName, signal, tracedBefore, untracedBefore, undefined);
              throw error;
            } finally {
              ctx.clearInFlightIf(running);
            }
            // A call whose handler writes no trace record still gets one (#183), so the reply's
            // receipts can back a true claim about it.
            const savedRun = toolName.startsWith("workflow:") || toolName.startsWith("skill:");
            let synthesized = false;
            if (
              ctx.tracedCalls.length === tracedBefore &&
              ctx.isBeingWritten(signal) &&
              !(savedRun && (typeof result !== "string" || looksLikeFailedResult(result)))
            ) {
              const resStr =
                typeof result === "string"
                  ? result
                  : (() => {
                      try {
                        return JSON.stringify(result ?? "");
                      } catch {
                        return String(result ?? "");
                      }
                    })();
              const inpStr = (() => {
                try {
                  return JSON.stringify(params ?? {});
                } catch {
                  return "{}";
                }
              })();
              const failedPrefix = /^(?:that failed:|error:|failed to\b|could not\b)/i.test(
                resStr.trim(),
              );
              ctx.tracedCalls.push({
                tool: toolName,
                input: clipForTrace(withoutSecrets(inpStr)),
                result: NEVER_SAVED.has(toolName) ? "" : clipForTrace(withoutSecrets(resStr)),
                outcome: failedPrefix || looksLikeFailedResult(resStr) ? "failed" : "done",
                asked: false,
                ms: Math.max(0, Date.now() - callBegan),
                endedAt: Date.now(),
              });
              synthesized = true;
              if (!failedPrefix) {
                ctx.incrementToolsDone();
                if (
                  ACTION_TOOLS.has(toolName) ||
                  (toolName.startsWith("mcp:") && !deps.mcp?.isReadOnlyTool(toolName))
                ) {
                  ctx.incrementActionsRun();
                }
              }
            }
            if (
              typeof result === "string" &&
              result.length > 0 &&
              ctx.turnEphemeralToolOutputs.length < 32
            ) {
              ctx.turnEphemeralToolOutputs.push({
                tool: toolName,
                text: result.slice(0, 8_000),
              });
            }
            const stoppedUnderIt = signal.aborted;
            // She believes saved tasks live in her notes. When a recall finds nothing and
            // a task is saved, point her at the tool it is, never at "not saved".
            if (toolName === TOOLS.recall && result === "Nothing saved matches that.") {
              const saved = await ctx.savedTaskTools();
              if (saved.length > 0) result = savedTasksAreNotNotes(saved.slice(0, 2));
            }
            if (!ctx.isBeingWritten(signal)) {
              ctx.savedTasks.noteUnfiled({
                tool: toolName,
                args: params,
                ok: typeof result === "string" && !looksLikeFailedResult(result),
                asked: false,
                before: latchesBefore,
                after: ctx.currentLatchState(),
                notedOutside: ctx.getOutsideNotes() > notesBefore,
                ...(toolName.startsWith("workflow:") && ctx.getSavedTaskRanOwnMachine()
                  ? { ownMachine: true }
                  : {}),
              });
            } else {
              const tracedNow =
                ctx.tracedCalls.length > tracedBefore
                  ? ctx.tracedCalls[ctx.tracedCalls.length - 1]
                  : undefined;
              ctx.savedTasks.record({
                tool: toolName,
                args: params,
                ok: tracedNow
                  ? tracedNow.outcome === "done"
                  : typeof result === "string" && !looksLikeFailedResult(result),
                asked: tracedNow?.asked === true,
                before: latchesBefore,
                after: ctx.currentLatchState(),
                notedOutside: ctx.getOutsideNotes() > notesBefore,
                ...(toolName.startsWith("workflow:") && ctx.getSavedTaskRanOwnMachine()
                  ? { ownMachine: true }
                  : {}),
              });
            }
            if (
              (toolName.startsWith("workflow:") || toolName.startsWith("skill:")) &&
              typeof result === "string" &&
              !looksLikeFailedResult(result) &&
              ctx.isBeingWritten(signal)
            ) {
              ctx.incrementActionsRun();
              if (!synthesized) {
                ctx.untracedRuns.push({
                  tool: toolName,
                  result: clipForTrace(withoutSecrets(result)),
                  outcome: "done",
                  after: ctx.tracedCalls.length,
                });
              }
            }
            if (stoppedUnderIt) {
              ctx.noteCutCall(toolName, signal, tracedBefore, untracedBefore, result);
            }
            collectPrivacySignalsFromValue(result, privacyBuckets, {
              scanAppsInStrings: true,
              scanDomainCandidates: true,
              treatStringsAsTitles: isScreenOrWindowTool,
              ...(activeExclusion ? { exclusionPolicy: activeExclusion } : {}),
            });
            if (
              activeExclusion &&
              findExclusionPolicyViolation(privacyBuckets, activeExclusion)
            ) {
              ctx.markExclusionPolicyHit();
            }
            if (
              toolName === TOOLS.readFile ||
              (typeof result === "string" && withoutSecrets(result) !== result)
            ) {
              ctx.markLanOwnerHandoffBlocked();
            }
            const taints = ctx.getTaintFlags();
            if (taints.readOutsideText) ctx.turnProvenance.add("outside_tainted");
            if (taints.turnReadUnsaved || taints.turnReadLocalOnly || taints.sessionReadLocalOnly) {
              ctx.turnDataKinds.add("local-only");
            }
            if (taints.turnReadLocalOnly || taints.sessionReadLocalOnly) {
              ctx.turnProvenance.add("outside_tainted");
            }
            deps.engine.setActiveTask?.(ctx.turnTaskId, {
              paths: [...ctx.turnPaths],
              apps: [...ctx.turnApps],
              urls: [...ctx.turnUrls],
              titles: [...ctx.turnTitles],
              provenance: [...ctx.turnProvenance],
              dataKinds: [...ctx.turnDataKinds],
            });
            // O-5: Live tool-call trace capture into active WorkflowRecorder (zero OS input hooks).
            if (!ctx.turnDryRun && !message.event) {
              const liveRecorder = ctx.resolveWorkflowRecorder();
              if (liveRecorder?.isRecording()) {
                const lastTraced =
                  ctx.tracedCalls.length > tracedBefore
                    ? ctx.tracedCalls[ctx.tracedCalls.length - 1]
                    : undefined;
                const callFailed = lastTraced !== undefined && lastTraced.outcome !== "done";
                if (!callFailed) {
                  await liveRecorder
                    .recordLiveToolCall({
                      tool: toolName,
                      args: params,
                      result,
                      ok: true,
                      readOutsideText: taints.readOutsideText,
                      visualTaint: taints.visualTaint !== null,
                      provenanceClass:
                        taints.readOutsideText || taints.visualTaint !== null
                          ? "outside_tainted"
                          : "owner_direct",
                    })
                    .catch(() => undefined);
                }
              }
            }
            // Items this call noted are on his screen word for word (8B-3b)
            const shownNote =
              message.showsCards === true &&
              ctx.isBeingWritten(signal) &&
              ctx.turnDetail.length > detailBefore
                ? `\n${DETAIL_SHOWN_NOTE}`
                : "";
            if (ctx.activeLocality?.leavesMachine && typeof result === "string") {
              return `${scrubTextForCloud(
                result,
                new Map(),
                deps.environment.home,
                deps.environment.userName,
              )}${shownNote}`;
            }
            return typeof result === "string" ? `${result}${shownNote}` : result;
          },
        },
      ];
    }),
  );
}

export function createBeforeModelStepHelper(ctx: {
  deps: Pick<BrainDeps, "engine" | "environment">;
  activeLocality: InferenceLocalityView | null;
  toProviderKind: (
    p: InferenceLocalityView["provider"] | ProviderKind | undefined,
  ) => ProviderKind | undefined;
  turnMarks: MarkedTurn | null;
  getTurnMarksSent: () => boolean;
  marksKept: { off: boolean };
  keepMarksOff: () => void;
  instructionsFor: (locality: InferenceLocalityView) => string;
  offMachine: { call: OffMachineCall | null };
  turnDataKinds: ReadonlySet<string>;
  signal: AbortSignal;
  hasMarksKeptHere: () => boolean;
  keepTurnOnThisPc: (signal: AbortSignal) => void;
  assertOffMachineStepAllowed: (
    target: { provider?: ProviderKind; locality?: ProviderLocality },
    extraValues?: readonly unknown[],
  ) => Promise<void>;
  ensureOffMachineConsent: (loc: {
    provider: string;
    scope: InferenceScope;
    host?: string | null;
    label?: string;
  }) => Promise<void>;
  recordOffMachineCall: (
    taskId: string,
    call: OffMachineCall,
    kind: "model_call_blocked",
    reason: string,
    dataKinds: readonly string[],
  ) => void;
  turnTaskId: string;
  tracedCalls: readonly TracedCall[];
  costAudit: CostAuditLog | null;
  message: QueuedMessage;
  consentNote: (consentKey: string) => string;
  offMachineDataKinds: (call: OffMachineCall) => string[];
}): (stepCtx: BeforeModelStepContext) => Promise<BeforeModelStepResult> {
  const { deps, activeLocality, toProviderKind, turnMarks, marksKept, offMachine } = ctx;
  return async (stepCtx: BeforeModelStepContext): Promise<BeforeModelStepResult> => {
    const targetLocality = stepCtx.locality ?? activeLocality?.scope ?? "local-gguf";
    const targetProvider = stepCtx.provider ?? toProviderKind(activeLocality?.provider);
    const targetLeavesMachine =
      targetLocality !== "local-gguf" && targetLocality !== "local-loopback";
    // His marks (8A) never go to a model off this PC (R64): from the first step to one, or to
    // one whose place is not known, this step and every later one has the line in their place.
    // A turn whose call here carried them is refused such a step instead (R67, below).
    const stepOffPc = !onThisPc(stepCtx.locality ?? activeLocality?.scope);
    if (turnMarks !== null && stepOffPc && !ctx.getTurnMarksSent()) ctx.keepMarksOff();
    const marksOff = turnMarks !== null && marksKept.off ? withMarksKeptOff : null;
    const effectiveSystem =
      targetLeavesMachine && !activeLocality?.leavesMachine
        ? ctx.instructionsFor({
            provider: targetProvider ?? "openai-compatible",
            scope: targetLocality,
            host: stepCtx.host ?? null,
            leavesMachine: true,
            label: `${targetProvider ?? "openai-compatible"} (${stepCtx.host ?? targetLocality})`,
          })
        : stepCtx.systemPrompt;
    const sameAsInitialTarget = Boolean(
      activeLocality?.leavesMachine &&
        toProviderKind(activeLocality.provider) === targetProvider &&
        activeLocality.scope === targetLocality &&
        (stepCtx.host === undefined || stepCtx.host === activeLocality.host),
    );
    const stepTarget = {
      provider: targetProvider ?? stepCtx.provider ?? "openai-compatible",
      scope: targetLocality,
      host: stepCtx.host ?? null,
    };
    // The call this step replaced, when it starts one to a model off this machine that
    // the turn did not start on (the cascade escalated); undefined otherwise.
    let replacedCall: OffMachineCall | null | undefined;
    if (targetLeavesMachine) {
      const provider = targetProvider ?? "openai";
      const current = offMachine.call;
      if (!current || current.provider !== provider || current.locality !== targetLocality) {
        const escalation = deps.engine.getModelRouter?.()?.getEscalationTarget();
        replacedCall = current;
        offMachine.call = {
          provider,
          modelId: escalation?.provider === provider ? escalation.modelId : "unknown",
          locality: targetLocality,
          dataKinds: ctx.turnDataKinds,
          sent: false,
          settled: false,
          consentKey: offMachineConsentKey(stepTarget),
          host: stepCtx.host ?? null,
        };
      }
    }
    try {
      if (stepOffPc && ctx.hasMarksKeptHere()) ctx.keepTurnOnThisPc(ctx.signal);
      await ctx.assertOffMachineStepAllowed(
        { provider: targetProvider, locality: targetLocality },
        [
          effectiveSystem,
          marksOff ? scrubJsonValueStrings(stepCtx.messages, marksOff) : stepCtx.messages,
        ],
      );
      // Consent is per model: one given for the route the turn started on does not
      // carry it on to a different model it escalates to. It is looked at again at every
      // step, so consent taken back while the turn runs stops what is still to be sent.
      if (targetLeavesMachine) {
        await ctx.ensureOffMachineConsent(
          sameAsInitialTarget && activeLocality ? activeLocality : stepTarget,
        );
      }
    } catch (error) {
      const refused = offMachine.call;
      if (
        replacedCall !== undefined &&
        !sameAsInitialTarget &&
        stepCtx.step === 0 &&
        refused &&
        !refused.sent
      ) {
        // An escalation refused before it sent anything: kept as held back, and the
        // reply the turn already has stands.
        const reason = error instanceof Error ? error.message : String(error);
        refused.settled = true;
        ctx.recordOffMachineCall(ctx.turnTaskId, refused, "model_call_blocked", reason, []);
        offMachine.call = replacedCall;
        throw new EscalationRefusedError(reason);
      }
      throw error;
    }
    let stepSystem = effectiveSystem;
    let stepUserTurnTail: string | null = null;
    if (stepCtx.step > 0 && stepCtx.kind === "prompt" && ctx.tracedCalls.length > 0) {
      const ledger = OutcomeLedger.fromTracedCalls(ctx.tracedCalls);
      const summary = ledger.summarize();
      // Relocate risky-outcome directives into the current user turn tail on local sessions
      // so `messages[0]` stays 100% byte-identical and slot-0 KV cache is never invalidated.
      if (
        summary.hasDraftedOnly ||
        summary.hasFailures ||
        summary.executedUnverified.length > 0 ||
        summary.cancelled.length > 0
      ) {
        const directive = outcomePromptDirective(ledger);
        if (directive.length > 0) {
          if (!targetLeavesMachine) {
            stepUserTurnTail = directive;
          } else if (!stepSystem.includes(directive)) {
            stepSystem = `${stepSystem}\n\n${directive}`;
          }
        }
      }
    }
    if (!targetLeavesMachine) {
      return {
        ...(stepUserTurnTail ? { userTurnTail: stepUserTurnTail } : {}),
        ...(marksOff ? { scrubText: marksOff } : {}),
      };
    }
    // Allowed and consented: this step's prompt now goes, its attempt written first (if
    // that cannot be written, nothing goes).
    const going = offMachine.call;
    if (going) {
      if (!going.sent) {
        if (!ctx.costAudit) {
          throw new OffMachineRefusedError(
            `Nothing was sent to ${going.provider} (${going.host ?? going.locality}): the cost log is not open, so no call leaves this computer.`,
          );
        }
        going.attemptSeq = recordModelCallAttempt(ctx.costAudit, {
          taskId: ctx.turnTaskId,
          purpose: ctx.message.correction ? "again" : ctx.message.event ? "ship" : "turn",
          provider: going.provider,
          modelId: going.modelId,
          locality: going.locality,
          host: going.host,
          consent: ctx.consentNote(going.consentKey).replace(/^; /, "") || "consent unknown",
          dataKinds: ctx.offMachineDataKinds(going),
        });
      }
      going.sent = true;
    }
    const scrub = (text: string): string =>
      scrubTextForCloud(
        marksOff ? marksOff(text) : text,
        new Map(),
        deps.environment.home,
        deps.environment.userName,
      );
    return {
      systemPrompt: scrub(stepSystem),
      scrubText: scrub,
    };
  };
}

export async function syncPostTurnStateHelper(ctx: {
  deps: BrainDeps;
  message: QueuedMessage;
  effectiveMessageText: string;
  falseClaim: boolean;
  turnDryRun: boolean;
  exchangesBeforeTurn: number;
  taintBeforeTurn: TurnTaintProvenance;
  exchangeTaints: TurnTaintProvenance[];
  setExchangeTaints: (next: TurnTaintProvenance[]) => void;
  setLastTurnRecord: (rec: {
    turnId: string;
    startedAtIso: string;
    userText: string;
  }) => void;
  turnRecordId: string;
  traceBegan: number;
  turnReadUnsaved: boolean;
  turnReadLocalOnly: boolean;
  turnRefused: boolean;
  turnAway: boolean;
  antiCheatLockedNow: boolean;
  readOutsideText: boolean;
  externalOutsideText?: boolean;
  nonPulseOutsideText: boolean;
  visualTaint: { source: string } | null;
  audioTaint: boolean;
  contextPulseTaint: boolean;
  hasContextPulseAside: boolean;
  offeredNow: readonly string[];
  replyText: string;
  tracedCalls: readonly TracedCall[];
  isQueuedBackgroundTask: boolean;
  activeExclusion: ExclusionPolicy | null;
  journal: (message: QueuedMessage, falseClaim: boolean) => void;
}): Promise<void> {
  if (ctx.turnDryRun) return;
  const { deps, message, falseClaim } = ctx;
  // T-1: Sync per-exchange taint provenance aligned 1-to-1 with engine history.
  const dropped = deps.engine.consumeDroppedExchanges?.() ?? 0;
  let liveTaints =
    dropped > 0 ? ctx.exchangeTaints.slice(dropped) : ctx.exchangeTaints.slice();
  const expectedBefore = Math.max(0, ctx.exchangesBeforeTurn - dropped);
  const afterExchanges = splitHistoryExchanges(deps.engine.getHistory()).exchanges;
  const visualAfter =
    ctx.visualTaint !== null ||
    ctx.taintBeforeTurn.visualTaint ||
    deps.desktop?.sight?.isVisuallyTainted?.() === true;
  const outsideAfter =
    ctx.readOutsideText ||
    ctx.taintBeforeTurn.outsideText ||
    Boolean(message.outsideText) ||
    visualAfter;
  const externalOutsideAfter =
    Boolean(ctx.externalOutsideText) ||
    Boolean(ctx.taintBeforeTurn.externalOutsideText) ||
    Boolean(message.outsideText) ||
    visualAfter;
  const visualSource = ctx.visualTaint?.source ?? ctx.taintBeforeTurn.visualTaintSource;
  const ownCharsOf = (exchange: readonly ChatHistoryItem[]): { ownChars?: number } => {
    const sent = exchange.find((item) => item.type === "user");
    const ownChars = sent && ownCharsIn(sent.text, ctx.effectiveMessageText);
    return ownChars === undefined ? {} : { ownChars };
  };
  if (afterExchanges.length > expectedBefore) {
    while (liveTaints.length < expectedBefore) {
      liveTaints.push({
        outsideText: ctx.taintBeforeTurn.outsideText || outsideAfter,
        externalOutsideText: Boolean(ctx.taintBeforeTurn.externalOutsideText) || externalOutsideAfter,
        visualTaint: ctx.taintBeforeTurn.visualTaint,
        ...(ctx.taintBeforeTurn.visualTaintSource
          ? { visualTaintSource: ctx.taintBeforeTurn.visualTaintSource }
          : {}),
      });
    }
    for (let i = expectedBefore; i < afterExchanges.length; i += 1) {
      liveTaints.push({
        outsideText: outsideAfter,
        externalOutsideText: externalOutsideAfter,
        visualTaint: visualAfter,
        ...(visualSource ? { visualTaintSource: visualSource } : {}),
        ...ownCharsOf(afterExchanges[i] ?? []),
      });
    }
    if (liveTaints.length > afterExchanges.length) {
      liveTaints = liveTaints.slice(0, afterExchanges.length);
    }
    ctx.setExchangeTaints(liveTaints);
  } else if (afterExchanges.length > 0 && (outsideAfter || visualAfter)) {
    // Silent trimming occurred (no reliable drop count or turn count shrank/stayed flat):
    // fail closed by marking surviving exchanges tainted so outside text never loses its mark.
    liveTaints = afterExchanges.map((exchange, idx) => {
      const prior = liveTaints[idx];
      const markAll = dropped === 0 && afterExchanges.length <= ctx.exchangesBeforeTurn;
      const isNewest = idx === afterExchanges.length - 1;
      if (markAll || isNewest || !prior) {
        return {
          outsideText: outsideAfter || prior?.outsideText === true,
          externalOutsideText:
            externalOutsideAfter ||
            prior?.externalOutsideText === true ||
            (prior?.outsideText === true && prior?.externalOutsideText === undefined),
          visualTaint: visualAfter || prior?.visualTaint === true,
          ...(visualSource ?? prior?.visualTaintSource
            ? { visualTaintSource: visualSource ?? prior?.visualTaintSource }
            : {}),
          ...(isNewest ? ownCharsOf(exchange) : {}),
        };
      }
      return { ...prior };
    });
    ctx.setExchangeTaints(liveTaints);
  } else if (dropped > 0) {
    if (liveTaints.length > afterExchanges.length) {
      liveTaints = liveTaints.slice(0, afterExchanges.length);
    }
    ctx.setExchangeTaints(liveTaints);
  }
  if (!message.event && !message.correction) {
    const began = new Date(ctx.traceBegan).toISOString();
    const job = ctx.isQueuedBackgroundTask;
    const newest = liveTaints.at(-1);
    if (newest && liveTaints.length === afterExchanges.length) {
      const marked = { ...newest, began, ...(job ? { job } : {}) };
      ctx.setExchangeTaints([...liveTaints.slice(0, -1), marked]);
    }
    if (!job) {
      ctx.setLastTurnRecord({
        turnId: ctx.turnRecordId,
        startedAtIso: began,
        userText: message.text,
      });
    }
  }
  ctx.journal(message, falseClaim);
  const turnOfferedMcp = ctx.offeredNow.some((name) => name.startsWith("mcp:"));
  const visualTaintAfter =
    ctx.visualTaint !== null || deps.desktop?.sight?.isVisuallyTainted?.() === true;
  const postTurnHasPulse = ctx.hasContextPulseAside || ctx.contextPulseTaint;
  const postTurnPulsePolicy = evaluateContextPulseTurnPolicy({
    contextPulseTaint: postTurnHasPulse,
    nonPulseOutsideText: ctx.nonPulseOutsideText || (ctx.readOutsideText && !postTurnHasPulse),
    visualTaint: visualTaintAfter,
    audioTaint: ctx.audioTaint,
    turnOfferedMcp,
    replyText: ctx.replyText,
  });
  if (!message.event && !message.correction && !falseClaim && !ctx.isQueuedBackgroundTask) {
    if (
      deps.companionState &&
      !postTurnPulsePolicy.llmCompanionWriteBlocked &&
      !ctx.readOutsideText &&
      !turnOfferedMcp &&
      !visualTaintAfter
    ) {
      const skipTopicSynthesis =
        ctx.turnReadLocalOnly ||
        ctx.turnRefused ||
        ctx.tracedCalls.some(
          (c) =>
            c.tool === TOOLS.activateSkill ||
            c.outcome === "declined" ||
            c.outcome === "refused",
        );
      if (skipTopicSynthesis) {
        // Memory/connector lookup or declined/skill-activation turn: increment clean turn
        // count without echoing the lookup/command verbatim into `recentTopic`.
        await deps.companionState
          .update({
            incrementCleanTurn: true,
            readOutsideText: false,
            turnOfferedMcp: false,
            visualTaint: false,
            exclusionPolicy: ctx.activeExclusion,
            turnId: ctx.turnRecordId,
          })
          .catch(() => undefined);
      } else {
        await deps.companionState
          .applyCleanTurnSynthesis({
            ownerText: ctx.effectiveMessageText,
            replyText: ctx.replyText,
            ...(message.vocalTone ? { vocalTone: message.vocalTone } : {}),
            readOutsideText: false,
            turnOfferedMcp: false,
            visualTaint: false,
            audioTaint: ctx.audioTaint,
            contextPulseTaint: false,
            exclusionPolicy: ctx.activeExclusion,
            turnId: ctx.turnRecordId,
            ...(deps.lab?.now ? { now: deps.lab.now() } : {}),
          })
          .catch(() => undefined);
      }
      if (deps.openLoops) {
        await deps.openLoops
          .processOwnerTurn(ctx.effectiveMessageText, {
            readOutsideText: false,
            turnOfferedMcp: false,
            visualTaint: false,
            exclusionPolicy: ctx.activeExclusion,
            turnId: ctx.turnRecordId,
          })
          .catch(() => undefined);
      }
    } else if (postTurnHasPulse && postTurnPulsePolicy.deterministicOwnerExtractionAllowed) {
      const cues = extractDeterministicOwnerTurnCues(ctx.effectiveMessageText, {
        exclusionPolicy: ctx.activeExclusion,
      });
      await applyDeterministicOwnerTurnCues(cues, {
        openLoops: deps.openLoops,
        companionState: deps.companionState,
        nonPulseOutsideText: ctx.nonPulseOutsideText,
        visualTaint: visualTaintAfter,
        audioTaint: ctx.audioTaint,
        turnOfferedMcp,
        exclusionPolicy: ctx.activeExclusion,
        turnId: ctx.turnRecordId,
      }).catch(() => undefined);
    } else if (deps.openLoops) {
      await deps.openLoops
        .processOwnerTurn(ctx.effectiveMessageText, {
          readOutsideText: ctx.readOutsideText,
          turnOfferedMcp,
          visualTaint: visualTaintAfter,
          exclusionPolicy: ctx.activeExclusion,
          turnId: ctx.turnRecordId,
        })
        .catch(() => undefined);
    }
  }
  if (postTurnHasPulse || hasContextPulseInHistory(deps.engine.getHistory())) {
    deps.engine.setHistory(stripContextPulseFromHistory(deps.engine.getHistory()));
  }
  if (
    deps.semanticCache &&
    !message.event &&
    !message.correction &&
    !falseClaim &&
    !ctx.readOutsideText &&
    !visualTaintAfter &&
    !ctx.turnAway &&
    !deps.config.value.handsOff &&
    !ctx.antiCheatLockedNow &&
    ctx.tracedCalls.length === 1 &&
    ctx.tracedCalls[0]?.outcome === "done"
  ) {
    const onlyCall = ctx.tracedCalls[0];
    if (onlyCall && CACHEABLE_SAFE_TOOLS.has(onlyCall.tool)) {
      try {
        const parsedArgs: unknown = onlyCall.input ? JSON.parse(onlyCall.input) : {};
        if (parsedArgs && typeof parsedArgs === "object" && !Array.isArray(parsedArgs)) {
          await deps.semanticCache.record(
            ctx.effectiveMessageText,
            onlyCall.tool,
            parsedArgs as Record<string, unknown>,
          );
        }
      } catch {
        // Skip caching if traced input was truncated or non-JSON.
      }
    }
  }
}

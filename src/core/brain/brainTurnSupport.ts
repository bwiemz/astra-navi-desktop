import type { ChatSessionModelFunctions } from "node-llama-cpp";
import { cardHoldsError } from "../../shared/ipc.ts";
import { getDefaultWorkspaceWorkflowRuntime } from "../agentQueueCore.ts";
import { createBridgeOfficerTools, createTools, type ToolHost } from "../agentTools.ts";
import type { ClusterTurnLedger } from "../clusterTurnLedger.ts";
import { createDesktopTools } from "../desktopTools.ts";
import { capDetail } from "../detailItems.ts";
import { createDirectHandTools } from "../directHands.ts";
import { createFleetTools } from "../fleetTools.ts";
import { createHandsTools } from "../handsTools.ts";
import { createKnowledgeTools } from "../knowledgeTools.ts";
import { withoutSecrets } from "../learner.ts";
import { createLessonTools } from "../lessonTools.ts";
import type { ProvenanceClass } from "../memory.ts";
import {
  createOrchestrationTools,
  type OrchestrationToolsServices,
} from "../orchestrationTools.ts";
import { createPhoneTools } from "../phoneTools.ts";
import type { ProviderKind, ProviderLocality } from "../providers/types.ts";
import { createRlmPythonReplTools } from "../rlmPythonRepl.ts";
import { isFailedToolResult } from "../sharedToolLoop.ts";
import { createShipTools } from "../shipTools.ts";
import type { MarkedTurn } from "../theseTwo/markedPrompt.ts";
import { clipForTrace, type TracedCall } from "../trace.ts";
import { BUDGET_OFFER_LINE } from "../turnBudget.ts";
import {
  callsInOrder,
  MARKS_WAIT_MS,
  NEVER_SAVED,
  readFromOutside,
} from "./brainHelpers.ts";
import { dispatchClipboardQuickActionHelper } from "./brainSkillDispatchHelpers.ts";
import type { BrainTurnRuntime, TurnRunContext } from "./brainTurnRuntime.ts";

/** Assembles built-in tools excluding notice tools (which `brain.ts` wires directly). */
export function buildCoreBuiltInToolsMap(
  brain: BrainTurnRuntime,
  host: ToolHost,
  turnTaskId: string,
  signal: AbortSignal,
  turnDataKinds: Set<string>,
  turnProvenance: Set<ProvenanceClass>,
  getAssertOffMachineClipboardAllowed: () => ((sanitizedText: string) => Promise<void>) | null,
): ChatSessionModelFunctions {
  const { deps } = brain;
  const orchServices: OrchestrationToolsServices | null =
    deps.orchestration ??
    (deps.ship?.missions
      ? {
          missions: deps.ship.missions,
          agentQueue: getDefaultWorkspaceWorkflowRuntime()?.agentQueue ?? null,
          leaseGuard: deps.ship.missions.getLeaseGuard(),
          ...(brain.exclusionPolicy ? { exclusionPolicy: brain.exclusionPolicy } : {}),
        }
      : null);
  return {
    ...createTools(host),
    ...createKnowledgeTools(host),
    ...(deps.desktop
      ? {
          ...createDesktopTools(host, {
            ...deps.desktop,
            ...(brain.exclusionPolicy && !deps.desktop.exclusionPolicy
              ? { exclusionPolicy: brain.exclusionPolicy }
              : {}),
            ...(deps.semanticResolver && !deps.desktop.semanticResolver
              ? { semanticResolver: deps.semanticResolver }
              : {}),
          }),
          ...createBridgeOfficerTools(host, {
            adapter: deps.desktop.adapter,
            scriptDir: deps.desktop.scriptDir,
            ownApps: deps.desktop.ownApps,
            antiCheatGuard: deps.desktop.antiCheatGuard,
            exclusionPolicy: deps.desktop.exclusionPolicy ?? deps.exclusionPolicy,
            snapshotUndo: brain.snapshotUndo ?? undefined,
            dispatchClipboardAction: (payload) =>
              dispatchClipboardQuickActionHelper({
                deps,
                quarantinedReader: brain.quarantinedReader,
                turnTaskId,
                signal,
                turnDataKinds,
                turnProvenance,
                getAssertOffMachineClipboardAllowed,
                payload,
              }),
          }),
        }
      : {}),
    ...(deps.hands && deps.config.value.hands.inPrograms
      ? createHandsTools(host, {
          ...deps.hands,
          ...(brain.exclusionPolicy && !deps.hands.exclusionPolicy
            ? { exclusionPolicy: brain.exclusionPolicy }
            : {}),
          isHandsOff: () =>
            deps.hands?.isHandsOff?.() === true || deps.isPointerTakenOver?.() === true,
          ...(deps.semanticResolver && !deps.hands.semanticResolver
            ? { semanticResolver: deps.semanticResolver }
            : {}),
        })
      : {}),
    ...(deps.phone || deps.cameraTransport
      ? createPhoneTools(host, {
          ...(deps.cameraTransport ? { cameraTransport: deps.cameraTransport } : {}),
          includePhoneActions: deps.phone === true,
        })
      : {}),
    ...(deps.fleet && deps.fleet.machines().length > 0
      ? createFleetTools(host, deps.fleet)
      : {}),
    ...(deps.ship
      ? createShipTools(host, {
          ...deps.ship,
          repairs: () => brain.toRepairs((sink) => sink.selfCheckLine()),
          repairControl: () => brain.toRepairs((sink) => sink.control ?? null),
        })
      : {}),
    ...(deps.lessons ? createLessonTools(host, deps.lessons) : {}),
    ...createRlmPythonReplTools(host, {
      ...(brain.exclusionPolicy ? { exclusionPolicy: brain.exclusionPolicy } : {}),
      ...(deps.rlm ?? {}),
    }),
    ...(orchServices ? createOrchestrationTools(host, orchServices) : {}),
    ...(deps.directHands
      ? createDirectHandTools(host, {
          ...deps.directHands,
          onAudioTaint: (taint) => {
            brain.outsideNotes += 1;
            brain.audioTaint = true;
            brain.readOutsideText = true;
            brain.nonPulseOutsideText = true;
            brain.lanOwnerHandoffBlocked = true;
            brain.nonPulseLanHandoffBlocked = true;
            deps.engine.markSessionLocalOnly?.();
            deps.directHands?.onAudioTaint?.(taint);
          },
        })
      : {}),
  };
}

/** Fetches his marks for this turn with bounded timeout and abort support. */
export async function marksForBrainTurn(
  brain: BrainTurnRuntime,
  marksFor: () => Promise<MarkedTurn | null>,
  signal: AbortSignal,
): Promise<MarkedTurn | null> {
  type Outcome = { marks: MarkedTurn | null } | "failed" | "slow" | "stopped";
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  const outcome = await new Promise<Outcome>((resolve) => {
    if (signal.aborted) {
      resolve("stopped");
      return;
    }
    onAbort = () => resolve("stopped");
    signal.addEventListener("abort", onAbort, { once: true });
    timer = setTimeout(() => resolve("slow"), brain.deps.marksWaitMs ?? MARKS_WAIT_MS);
    Promise.resolve()
      .then(marksFor)
      .then(
        (marks): Outcome => ({ marks }),
        (): Outcome => "failed",
      )
      .then(resolve, () => undefined);
  });
  clearTimeout(timer);
  if (onAbort) signal.removeEventListener("abort", onAbort);
  if (outcome === "stopped") return null;
  if (typeof outcome === "object") return outcome.marks;
  if (outcome === "slow") {
    console.warn("[brain] marks: refresh slow, sent as held");
    try {
      return brain.deps.marksAsHeld?.() ?? null;
    } catch {
      // Told below, as any failing source is.
    }
  }
  console.warn("[brain] marks: source failed");
  return null;
}

/** Emits or forwards the segment's one detail card (8B-3b). */
export function sendBrainDetail(brain: BrainTurnRuntime, reply: string, finished: boolean): void {
  const noted = brain.turnDetail;
  brain.turnDetail = [];
  const followUps = brain.segmentFollowUps;
  brain.segmentFollowUps = [];
  if (!finished || noted.length === 0) return;
  const carrier = followUps.find((followUp) => brain.backlog.includes(followUp));
  if (carrier) {
    carrier.detail = [...(carrier.detail ?? []), ...noted];
    return;
  }
  const { items, more } = capDetail(noted);
  brain.openReply(cardHoldsError(noted));
  brain.deps.emit({ type: "detail", reply, items, more });
}

/** Records a made, blocked, or aborted off-machine model call in the cost audit log. */
export function recordBrainOffMachineCall(
  brain: BrainTurnRuntime,
  taskId: string,
  call: { provider: ProviderKind; modelId: string; locality: ProviderLocality },
  kind: "model_call" | "model_call_blocked" | "model_call_aborted",
  reason: string,
  dataKinds: readonly string[],
): void {
  if (!brain.costAudit) return;
  const sentNothing = kind === "model_call_blocked";
  try {
    brain.costAudit.record({
      taskId,
      kind,
      provider: call.provider,
      modelId: call.modelId,
      locality: call.locality,
      seenSummary:
        kind === "model_call_blocked"
          ? `turn: blocked, nothing sent (${reason})`
          : kind === "model_call_aborted"
            ? `turn: sent, then ${reason}`
            : reason,
      disclosedDataKinds: sentNothing ? [] : [...dataKinds],
      disclosedTargets: sentNothing ? [] : [`${call.provider}:${call.modelId}`],
      estimatedTokens: true,
    });
  } catch (error) {
    console.warn("[brain] could not record the off-machine call in the cost audit:", error);
  }
}

/** Opens the current reply stream with cardError and marks provenance metadata. */
export function openBrainReply(
  brain: BrainTurnRuntime,
  cardError = cardHoldsError(brain.turnDetail),
): void {
  if (brain.replyOpen) return;
  brain.replyOpen = true;
  brain.replyHasText = false;
  const carried = brain.turnMarksSent ? brain.turnMarks : null;
  brain.deps.emit({
    type: "reply-start",
    ...(cardError ? { cardError: true } : {}),
    ...(carried === null
      ? {}
      : {
          marked: {
            marks: carried.shown.map(({ label, place }) => ({ label, place })),
            evidence: carried.evidence.map(({ tag, text }) => ({ tag, text })),
          },
        }),
  });
}

/** Offers to carry on a budget-stopped turn in the background. */
export function offerBrainToCarryOn(
  brain: BrainTurnRuntime,
  signal: AbortSignal,
  wrapUpQueued: boolean,
): void {
  const budget = brain.turnBudget;
  const ask = brain.turnAsk;
  if (
    signal.aborted ||
    wrapUpQueued ||
    brain.turnDryRun ||
    ask === null ||
    ask.words === "" ||
    ask.keptOut ||
    budget?.isStopped() !== true ||
    (budget.kind !== "spoken" && budget.kind !== "typed") ||
    budget.notStarted().length === 0 ||
    brain.deps.continueInBackground?.ready() !== true
  ) {
    return;
  }
  brain.openReply();
  brain.replyDelta(`${brain.replyHasText ? "\n\n" : ""}${BUDGET_OFFER_LINE}`);
  brain.pendingOffer = {
    words: ask.words,
    done: ask.done.join("\n"),
    endedAt: brain.offerClock(),
    taint: brain.taintSnapshot(),
    after: brain.sent,
  };
}

/** Notes a tool call cut off when its turn was aborted (8B-1). */
export function noteBrainCutCall(
  brain: BrainTurnRuntime,
  tool: string,
  signal: AbortSignal,
  tracedBefore: number,
  untracedBefore: number,
  returned: unknown,
): void {
  if (!signal.aborted || brain.abort?.signal !== signal) return;
  const traced = brain.tracedCalls.length > tracedBefore ? brain.tracedCalls.at(-1) : undefined;
  const ended = traced?.outcome;
  if (ended === "done" || ended === "declined" || ended === "refused") return;
  if (brain.untracedRuns.length > untracedBefore) return;
  brain.cutCall = traced
    ? { tool, result: traced.result, traced }
    : {
        tool,
        result: typeof returned === "string" ? clipForTrace(withoutSecrets(returned)) : "",
      };
}

/** Records a finished segment's calls and shown text for interruption-edit continuity (8B-1). */
export function noteBrainSegmentForEdit(brain: BrainTurnRuntime): void {
  const ask = brain.turnAsk;
  if (ask === null) return;
  const cut = brain.cutCall?.traced;
  ask.calls.push(
    ...callsInOrder(brain.tracedCalls, brain.untracedRuns).filter((call) => call !== cut),
  );
  if (brain.replyText) ask.shown = ask.shown ? `${ask.shown}\n${brain.replyText}` : brain.replyText;
  ask.readUnsaved ||= brain.turnReadUnsaved;
  ask.readLocalOnly ||= brain.turnReadLocalOnly;
  ask.readOutside ||= readFromOutside(brain.taintSnapshot());
}

/** How the brain has a call judged that `ledger` knows to have run already in this turn. */
export function repeatedCallRules(
  brain: BrainTurnRuntime,
  ledger: ClusterTurnLedger,
  heldCalls: TracedCall[],
): TurnRunContext["repeatedCalls"] {
  const began = Date.now();
  return {
    ledger,
    onlyLooks: (toolName) => brain.deps.mcp?.isReadOnlyTool(toolName) === true,
    // The rules that judge the call read this, so that no earlier yes covers it. One call
    // runs at a time (`maxParallelFunctionCalls`).
    askFirst: async (reason, run) => {
      brain.callAlreadyRan = reason;
      try {
        return await run();
      } finally {
        brain.callAlreadyRan = null;
      }
    },
    watchCall: () => {
      const before = brain.tracedCalls.length;
      return () => {
        const calls = brain.tracedCalls.slice(before);
        return (
          calls.length > 0 &&
          calls.every((call) => call.gate === "refused" || call.gate === "ask-declined")
        );
      };
    },
    onHeld: ({ toolName, args, made }) => {
      brain.steps += 1;
      // What was made in this segment is in its own trace.
      if (made === null || made.endedAt >= began) return;
      const input = clipForTrace(withoutSecrets(JSON.stringify(args)));
      if (heldCalls.some((call) => call.tool === toolName && call.input === input)) return;
      heldCalls.push({
        tool: toolName,
        input,
        result: NEVER_SAVED.has(toolName) ? "" : clipForTrace(withoutSecrets(made.result)),
        outcome: isFailedToolResult(made.result) ? "failed" : "done",
        asked: false,
        ms: 0,
        endedAt: made.endedAt,
      });
    },
    canAsk: () => !brain.turnAway,
  };
}

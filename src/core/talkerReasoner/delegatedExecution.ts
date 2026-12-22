import type { OutcomeLedger } from "../characterState.ts";
import type { EvidenceAnchoredStanceController } from "../evidenceStancePolicy.ts";
import { evaluateAudioTaintAction } from "../omniAudioInput.ts";
import type {
  ReceiptBoundUtteranceBus,
  ToolExecutionReceipt,
} from "../receiptUtteranceBus.ts";
import type { ToolSequenceGuard } from "../riskRules/sequenceGuard.ts";
import { withoutSecrets } from "../secrets.ts";
import { classifyAudioTaintRestrictedAction } from "./helpers.ts";
import type {
  DelegatedToolCallOutcome,
  DelegatedToolCallRequest,
  DelegationToken,
  DelegationTokenVerification,
  System2ToolExecutor,
  TalkerReasonerEligibility,
} from "./types.ts";

export interface DelegatedExecutionContext {
  handsOff: boolean;
  locked: boolean;
  sequenceGuard: ToolSequenceGuard;
  utteranceBus: ReceiptBoundUtteranceBus;
  stancePolicy: EvidenceAnchoredStanceController;
  turnAborts: Map<string, AbortController>;
  executor?: System2ToolExecutor;
  onVerifiedPrefillChunk?: (chunk: { turnId: string; text: string; receipt?: string }) => void;
  ensureLedger: (turnId: string) => OutcomeLedger;
  getEligibility: () => TalkerReasonerEligibility;
  verifyAndConsumeToken: (
    token: DelegationToken,
    expected: {
      turnId: string;
      sessionId: string;
      toolName: string;
      input: unknown;
      audioTaint: boolean;
    },
  ) => DelegationTokenVerification;
  onBlocked: () => void;
  onExecuted: () => void;
}

export async function runExecuteDelegatedTool(
  ctx: DelegatedExecutionContext,
  request: DelegatedToolCallRequest,
): Promise<DelegatedToolCallOutcome> {
  const ledger = ctx.ensureLedger(request.turnId);

  if (ctx.handsOff || ctx.locked) {
    ctx.onBlocked();
    const rec = ledger.recordToolResult({
      tool: request.toolName,
      input:
        typeof request.input === "object" && request.input !== null
          ? (request.input as Record<string, unknown>)
          : String(request.input ?? ""),
      callOutcome: "refused",
      ok: false,
      result: ctx.locked ? "Blocked: vault locked." : "Blocked: Hands-Off active.",
    });
    return {
      executed: false,
      outcome: "blocked",
      blockedBy: "hands-off",
      reason: ctx.locked
        ? "Refused System-2 delegated execution while vault/screen lock is active."
        : "Refused System-2 delegated execution while Hands-Off is active.",
      outcomeRecord: rec,
    };
  }

  const eligibility = ctx.getEligibility();
  if (!eligibility.allowed) {
    ctx.onBlocked();
    const rec = ledger.recordToolResult({
      tool: request.toolName,
      callOutcome: "refused",
      ok: false,
      result: eligibility.reason,
    });
    return {
      executed: false,
      outcome: "blocked",
      blockedBy: "ineligible",
      reason: eligibility.reason,
      outcomeRecord: rec,
    };
  }

  const audioTainted = request.audioTaint?.audioTaint === true;
  const tokenCheck = ctx.verifyAndConsumeToken(request.token, {
    turnId: request.turnId,
    sessionId: request.sessionId,
    toolName: request.toolName,
    input: request.input,
    audioTaint: audioTainted,
  });
  if (!tokenCheck.valid) {
    ctx.onBlocked();
    const rec = ledger.recordToolResult({
      tool: request.toolName,
      callOutcome: "refused",
      ok: false,
      result: tokenCheck.reason,
    });
    return {
      executed: false,
      outcome: "blocked",
      blockedBy: "token",
      reason: tokenCheck.reason,
      outcomeRecord: rec,
    };
  }

  // Fail-closed WhisperInject taint check: NEVER trust caller-supplied `isPrivileged: false`!
  // Every tool outside `AUDIO_TAINT_SAFE_LOCAL_READ_TOOLS` is unconditionally classified & blocked.
  if (audioTainted) {
    const restrictedAction = classifyAudioTaintRestrictedAction(
      request.toolName,
      request.taintRestrictedAction ?? (request.isPrivileged ? "privileged-tool" : undefined),
    );
    if (restrictedAction) {
      const taintDecision = evaluateAudioTaintAction(request.audioTaint, restrictedAction);
      if (!taintDecision.allowed) {
        ctx.onBlocked();
        const rec = ledger.recordToolResult({
          tool: request.toolName,
          callOutcome: "refused",
          ok: false,
          result: taintDecision.reason,
        });
        return {
          executed: false,
          outcome: "blocked",
          blockedBy: "audio-taint",
          reason: taintDecision.reason,
          outcomeRecord: rec,
        };
      }
    }
  }

  // OWASP MCP10 ToolSequenceGuard check — System-1 can NEVER bypass this!
  const seqEval = ctx.sequenceGuard.evaluate(request.toolName, request.input, {
    ...request.classifyOptions,
    session: request.sessionId,
  });
  if (seqEval.blocked || (seqEval.stepUpRequired && request.stepUpApproved !== true)) {
    ctx.onBlocked();
    const rec = ledger.recordToolResult({
      tool: request.toolName,
      callOutcome: "refused",
      ok: false,
      result: seqEval.reason ?? "Blocked by OWASP MCP10 ToolSequenceGuard.",
    });
    return {
      executed: false,
      outcome: "blocked",
      blockedBy: "sequence-guard",
      reason: seqEval.reason ?? "Blocked toxic cross-tool sequence [MCP10].",
      sequenceEvaluation: seqEval,
      outcomeRecord: rec,
    };
  }

  const abortCtrl = ctx.turnAborts.get(request.turnId) ?? new AbortController();
  if (abortCtrl.signal.aborted) {
    ctx.onBlocked();
    const rec = ledger.recordToolResult({
      tool: request.toolName,
      callOutcome: "cancelled",
      ok: false,
      result: "Aborted by barge-in.",
    });
    return {
      executed: false,
      outcome: "blocked",
      blockedBy: "aborted",
      reason: "Delegated tool call aborted by user barge-in.",
      sequenceEvaluation: seqEval,
      outcomeRecord: rec,
    };
  }

  // Record into sliding window BEFORE running (matching ToolSequenceGuard contract)
  const seqEvent = ctx.sequenceGuard.record(request.toolName, request.input, {
    ...request.classifyOptions,
    session: request.sessionId,
  });

  if (typeof ctx.executor !== "function") {
    ctx.onBlocked();
    const message = `No System-2 executor configured for delegated tool "${request.toolName}".`;
    const outcomeRecord = ledger.recordToolResult({
      tool: request.toolName,
      callOutcome: "failed",
      ok: false,
      explicitKind: "failed",
      result: message,
    });
    return {
      executed: false,
      outcome: "failed",
      blockedBy: "executor-error",
      reason: message,
      sequenceEvaluation: seqEval,
      outcomeRecord,
    };
  }

  try {
    const execResult = await ctx.executor({
      toolName: request.toolName,
      input: request.input,
      turnId: request.turnId,
      sessionId: request.sessionId,
      audioTaint: request.audioTaint ?? null,
      signal: abortCtrl.signal,
    });
    ctx.sequenceGuard.refresh(seqEvent);

    const ledgerResultPayload: string | Record<string, unknown> =
      typeof execResult.result === "number" ? String(execResult.result) : execResult.result;
    const failedExecution =
      execResult.ok !== true ||
      execResult.explicitKind === "failed" ||
      execResult.explicitKind === "cancelled";

    if (failedExecution) {
      ctx.onBlocked();
      const outcomeRecord = ledger.recordToolResult({
        tool: request.toolName,
        input:
          typeof request.input === "object" && request.input !== null
            ? (request.input as Record<string, unknown>)
            : String(request.input ?? ""),
        result: ledgerResultPayload,
        callOutcome: execResult.explicitKind === "cancelled" ? "cancelled" : "failed",
        ok: false,
        explicitKind: execResult.explicitKind ?? "failed",
        target: execResult.target,
        receipt: execResult.receipt,
      });
      const failureReason = withoutSecrets(
        typeof execResult.result === "string" && execResult.result.trim().length > 0
          ? execResult.result
          : `Delegated tool "${request.toolName}" failed in System-2 executor.`,
      );
      return {
        executed: false,
        outcome: "failed",
        blockedBy: "executor-error",
        reason: failureReason,
        result: execResult.result,
        sequenceEvaluation: seqEval,
        outcomeRecord,
      };
    }

    ctx.onExecuted();
    const outcomeRecord = ledger.recordToolResult({
      tool: request.toolName,
      input:
        typeof request.input === "object" && request.input !== null
          ? (request.input as Record<string, unknown>)
          : String(request.input ?? ""),
      result: ledgerResultPayload,
      callOutcome: "done",
      ok: true,
      explicitKind: execResult.explicitKind,
      target: execResult.target,
      receipt: execResult.receipt,
    });

    const serializedInput =
      typeof request.input === "string" ? request.input : JSON.stringify(request.input ?? {});
    const serializedResult =
      typeof execResult.result === "string"
        ? execResult.result
        : JSON.stringify(execResult.result);
    const busReceipt: ToolExecutionReceipt = ctx.utteranceBus.recordTracedCallReceipt({
      turnId: request.turnId,
      sessionId: request.sessionId,
      call: {
        tool: request.toolName,
        input: serializedInput,
        outcome: "done",
        result: serializedResult,
      },
      explicitKind: outcomeRecord.kind,
      target: outcomeRecord.target,
      receiptToken: outcomeRecord.receipt,
    });
    if (busReceipt.outcome === "verified") {
      ctx.stancePolicy.anchorFromToolReceipt({
        claimKey: `${request.toolName}:${outcomeRecord.target ?? request.turnId}`,
        stanceSummary: outcomeRecord.summary,
        canonicalValue:
          typeof execResult.result === "number" || typeof execResult.result === "string"
            ? String(execResult.result)
            : outcomeRecord.summary,
        receipt: busReceipt.verifiedToolReceipt,
      });
    }

    const prefillText = withoutSecrets(
      `[Verified ${outcomeRecord.kind}] ${outcomeRecord.tool}${outcomeRecord.target ? ` (${outcomeRecord.target})` : ""}: ${outcomeRecord.summary}${outcomeRecord.receipt ? ` [receipt=${outcomeRecord.receipt}]` : ""}`,
    );
    ctx.onVerifiedPrefillChunk?.({
      turnId: request.turnId,
      text: prefillText,
      receipt: outcomeRecord.receipt,
    });

    return {
      executed: true,
      outcome: "ok",
      blockedBy: "none",
      reason: `Executed "${request.toolName}" through System-2 ToolSequenceGuard & OutcomeLedger.`,
      result: execResult.result,
      sequenceEvaluation: seqEval,
      outcomeRecord,
      verifiedPrefillChunk: prefillText,
    };
  } catch (err) {
    ctx.onBlocked();
    const message = withoutSecrets(err instanceof Error ? err.message : String(err));
    const outcomeRecord = ledger.recordToolResult({
      tool: request.toolName,
      callOutcome: "failed",
      ok: false,
      explicitKind: "failed",
      result: message,
    });
    return {
      executed: false,
      outcome: "failed",
      blockedBy: "executor-error",
      reason: message,
      sequenceEvaluation: seqEval,
      outcomeRecord,
    };
  }
}

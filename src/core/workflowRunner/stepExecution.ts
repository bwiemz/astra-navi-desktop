import { createHash } from "node:crypto";
import type { ActionOutcome } from "../actionLog.ts";
import {
  arePathsAllowedByGlobs,
  extractPolicyRequestPaths,
} from "../capabilityGrants.ts";
import {
  buildDeterministicIdempotencyKey,
  computeCanonicalInputsHash,
  type DurableExecutionStore,
} from "../durableCheckpoints.ts";
import {
  changesSomething,
  TOOLS,
  toolVerdict,
  type PolicyContext,
  type Verdict,
} from "../permissions.ts";
import { describeRequest } from "../requestWords.ts";
import type { VisualCaptureTarget } from "../riskRules.ts";
import {
  compileSafeRegex,
  type WorkflowSpec,
  type WorkflowStep,
} from "../workflowRecorder.ts";
import {
  assertSafeCheckTarget,
  enforceBlockCriticalSequenceGuard,
  evaluateCheck,
} from "./checkEvaluator.ts";
import { formatStepRepairDiff } from "./repair.ts";
import {
  describeStepSubject,
  invocationFingerprint,
  mergePolicyContext,
  normalizeOperateStepInput,
  OPERATE_ACTION_SET,
  renderStepPlan,
  workflowStepApprovalKey,
} from "./stepPlanning.ts";
import {
  answerUnlessStopped,
  stoppedReason,
  type ApprovedStepInvocation,
  type ExecuteWorkflowOptions,
  type ExternalStepEffectDescriptor,
  type ExternalStepRecord,
  type RepairApprovalFn,
  type StepApprovalFn,
  type WorkflowCheckDeps,
  type WorkflowStepExecutor,
  type WorkflowStepInvocation,
} from "./types.ts";

export interface StepExecutionContext {
  readonly workspaceDir: string;
  readonly checkDeps: WorkflowCheckDeps;
  readonly policyContext: () => PolicyContext;
  readonly stepExecutor: WorkflowStepExecutor;
  readonly approveStep?: StepApprovalFn;
  readonly approveRepair?: RepairApprovalFn;
  readonly recordExternalStep?: (record: ExternalStepRecord) => void;
  readonly durableStore: DurableExecutionStore | null;
}

export type StepGateResult =
  | { ok: false; reason: string }
  | {
      ok: true;
      policy: PolicyContext;
      renderedArgs: Record<string, string | number | boolean>;
      renderedAction?: string;
      renderedCommand?: string;
      /** What runs; null when the step names nothing to run (its executor decides). */
      invocation: WorkflowStepInvocation | null;
      /** What was judged, shown and keyed: the invocation, or an empty step's bare args. */
      subject: WorkflowStepInvocation;
      primaryVerdict: Verdict;
      asks: Verdict[];
    };

export interface SingleStepResult {
  ok: boolean;
  output?: string;
  receipt?: unknown;
  externalEffect?: ExternalStepEffectDescriptor | null;
  reason?: string;
  nonRepairable?: boolean;
  /** The step's tool was called (whatever came of it). */
  reachedTool?: boolean;
}

export function classifyStepExternalEffect(
  workflow: WorkflowSpec,
  step: WorkflowStep,
  stepIndex: number,
  invocation: WorkflowStepInvocation | null,
  renderedArgs: Record<string, string | number | boolean>,
  renderedCommand: string | undefined,
  renderedAction: string | undefined,
  options: ExecuteWorkflowOptions,
): ExternalStepEffectDescriptor | null {
  if (options.dryRun) return null;
  if (options.describeExternalEffect) {
    return options.describeExternalEffect({
      workflow,
      step,
      stepIndex,
      invocation,
      renderedArgs,
      ...(renderedCommand !== undefined ? { renderedCommand } : {}),
      ...(renderedAction !== undefined ? { renderedAction } : {}),
    });
  }
  if (step.tool?.startsWith("mcp:")) {
    return { effectKind: "mcp_tool", target: step.tool };
  }
  if (step.tool?.startsWith("plugin:")) {
    return { effectKind: "plugin_tool", target: step.tool };
  }
  if (invocation && changesSomething(invocation.tool, invocation.input)) {
    if (invocation.tool === TOOLS.writeFile) {
      const target =
        typeof invocation.input["path"] === "string" ? invocation.input["path"] : undefined;
      const content =
        typeof invocation.input["content"] === "string" ? invocation.input["content"] : undefined;
      return {
        effectKind: "file_write",
        ...(target ? { target } : {}),
        ...(target
          ? {
              probeSpec: {
                kind: content !== undefined ? "file_sha256" : "file_exists",
                target,
                ...(content !== undefined
                  ? {
                      params: {
                        expectedSha256: createHash("sha256").update(content, "utf8").digest("hex"),
                      },
                    }
                  : {}),
              },
            }
          : {}),
      };
    }
    if (invocation.tool === TOOLS.runCommand) {
      const cmd =
        typeof invocation.input["command"] === "string"
          ? invocation.input["command"]
          : renderedCommand;
      return {
        effectKind: "run_command",
        ...(cmd ? { target: cmd.slice(0, 200) } : {}),
      };
    }
    const target =
      typeof invocation.input["path"] === "string"
        ? invocation.input["path"]
        : typeof invocation.input["url"] === "string"
          ? invocation.input["url"]
          : undefined;
    return {
      effectKind: invocation.tool,
      ...(target ? { target } : {}),
    };
  }
  return null;
}

/**
 * Everything decided before a step may run, without running it or asking anyone: the exact
 * invocation, the CapabilityGrant path limits, hands-off, whether its checks look somewhere
 * private, and every permission verdict. "blocked" refuses; each "ask" is collected so the
 * user is asked once, about the exact invocation.
 */
export async function gateWorkflowStep(
  ctx: Pick<StepExecutionContext, "policyContext" | "workspaceDir">,
  workflow: WorkflowSpec,
  step: WorkflowStep,
  params: Readonly<Record<string, unknown>>,
  options: ExecuteWorkflowOptions,
  turnState?: {
    readonly outsideText: boolean;
    readonly visualTaint?: VisualCaptureTarget | null;
  },
): Promise<StepGateResult> {
  const { renderedArgs, renderedAction, renderedCommand, plan, invocation, subject } =
    renderStepPlan(workflow.id, step, params);
  const basePolicy = ctx.policyContext();
  const overridePolicy =
    typeof options.policyContext === "function"
      ? options.policyContext()
      : options.policyContext;
  const isImportedWorkflow =
    workflow.imported === true || workflow.provenanceClass === "imported";
  const merged = mergePolicyContext(
    basePolicy,
    overridePolicy,
    isImportedWorkflow || Boolean(turnState?.outsideText),
    ctx.workspaceDir,
  );
  // An earlier step of this run pictured the screen: what it saw may steer this one.
  const seen = turnState?.visualTaint;
  const isUnattendedBackground =
    options.unattended === true ||
    options.background === true ||
    (Boolean(options.jobId) && options.unattended !== false);
  const effectiveSequenceGuard =
    isUnattendedBackground && merged.sequenceGuard
      ? enforceBlockCriticalSequenceGuard(merged.sequenceGuard)
      : merged.sequenceGuard;
  const policyWithGuard: PolicyContext =
    effectiveSequenceGuard !== merged.sequenceGuard
      ? { ...merged, sequenceGuard: effectiveSequenceGuard }
      : merged;
  const policy: PolicyContext = seen
    ? {
        ...policyWithGuard,
        readOutsideText: true,
        visualTaint: true,
        visualTaintSource: policyWithGuard.visualTaintSource ?? seen.app ?? seen.source,
      }
    : policyWithGuard;
  const refuse = (why: string): { ok: false; reason: string } => ({
    ok: false,
    reason: `Permission gate blocked step "${step.id}": ${why}`,
  });

  if (!plan.ok && plan.nothingToRun !== true) return refuse(plan.reason);
  if (!subject) return refuse(plan.ok ? "nothing to run." : plan.reason);

  if (options.enforcedPathGlobs && options.enforcedPathGlobs.length > 0) {
    const stepPaths = extractPolicyRequestPaths([
      renderedArgs,
      subject.input,
      renderedCommand ? { command: renderedCommand } : undefined,
      renderedAction ? { action: renderedAction } : undefined,
      step.selector !== undefined ? { selector: step.selector } : undefined,
      step.preCheck,
      step.postCheck,
    ]);
    if (
      stepPaths.length > 0 &&
      !arePathsAllowedByGlobs(stepPaths, options.enforcedPathGlobs, {
        home: options.enforcedHome ?? policy.home,
        workspace: options.enforcedWorkspace ?? policy.workspace ?? ctx.workspaceDir,
      })
    ) {
      return refuse("CapabilityGrant pathGlobs do not permit step paths.");
    }
  }

  const argAction =
    typeof renderedArgs["action"] === "string" && renderedArgs["action"].length > 0
      ? renderedArgs["action"]
      : undefined;
  const argCommand =
    typeof renderedArgs["command"] === "string" && renderedArgs["command"].trim().length > 0
      ? renderedArgs["command"]
      : undefined;

  if (policy.handsOff === true) {
    const effectiveOperateAction =
      renderedAction && OPERATE_ACTION_SET.has(renderedAction)
        ? renderedAction
        : argAction && OPERATE_ACTION_SET.has(argAction)
          ? argAction
          : undefined;
    const toolInputForChange =
      step.tool === TOOLS.operate && effectiveOperateAction
        ? normalizeOperateStepInput(step, renderedArgs, effectiveOperateAction)
        : renderedAction && !argAction
          ? { ...renderedArgs, action: renderedAction }
          : renderedArgs;
    const blockedByHandsOff =
      step.tool === TOOLS.runCommand ||
      step.tool === TOOLS.startMission ||
      step.tool === TOOLS.planMission ||
      step.tool === TOOLS.keepWatch ||
      Boolean(renderedCommand?.trim()) ||
      Boolean(argCommand) ||
      (invocation ? changesSomething(invocation.tool, invocation.input) : false) ||
      (step.tool ? changesSomething(step.tool, toolInputForChange) : false) ||
      (renderedAction !== undefined &&
        OPERATE_ACTION_SET.has(renderedAction) &&
        renderedAction !== "controls") ||
      (!step.tool?.startsWith("mcp:") &&
        !step.tool?.startsWith("plugin:") &&
        argAction !== undefined &&
        OPERATE_ACTION_SET.has(argAction) &&
        argAction !== "controls");
    if (blockedByHandsOff) {
      return refuse("blocked by handsOff mode.");
    }
  }

  if (step.preCheck) {
    const safePre = await assertSafeCheckTarget(step.preCheck, policy, "preCheck");
    if (!safePre.ok) return { ok: false, reason: safePre.reason };
  }
  if (step.postCheck) {
    const safePost = await assertSafeCheckTarget(step.postCheck, policy, "postCheck");
    if (!safePost.ok) return { ok: false, reason: safePost.reason };
  }

  const asks: Verdict[] = [];
  // Collects one verdict: a refusal ends the step; an "ask" is put to the user once, below.
  const judge = (verdict: Verdict): string | null => {
    const decision: string = verdict.decision;
    if (decision === "blocked") {
      return "reason" in verdict ? verdict.reason : "blocked";
    }
    if (verdict.decision === "ask") asks.push(verdict);
    return null;
  };
  const isSequenceBlockError = (err: unknown): boolean =>
    err instanceof Error && /\[MCP10\]|Blocked toxic cross-tool sequence/i.test(err.message);
  const judgeCall = async (toolName: string, input: unknown): Promise<string | null> => {
    try {
      return judge(await toolVerdict(toolName, input, policy));
    } catch (err) {
      if (isSequenceBlockError(err)) {
        return (err as Error).message;
      }
      throw err;
    }
  };

  // What really runs is judged first. The checks after it judge every other way the step's
  // fields could be read, so a step cannot pass by hiding a command or action in its args.
  let primaryVerdict: Verdict;
  try {
    primaryVerdict = invocation
      ? await toolVerdict(invocation.tool, invocation.input, policy)
      : { decision: "allow" };
  } catch (err) {
    if (isSequenceBlockError(err)) {
      return refuse((err as Error).message);
    }
    throw err;
  }
  const primaryDenied = judge(primaryVerdict);
  if (primaryDenied !== null) return refuse(primaryDenied);

  const isExtTool = Boolean(step.tool?.startsWith("mcp:") || step.tool?.startsWith("plugin:"));
  if (step.tool) {
    const checks: Array<[string, unknown]> = [];
    if (!isExtTool && renderedAction !== undefined) {
      if (!argAction) {
        checks.push([
          step.tool,
          step.tool === TOOLS.operate && OPERATE_ACTION_SET.has(renderedAction)
            ? normalizeOperateStepInput(step, renderedArgs, renderedAction)
            : { ...renderedArgs, action: renderedAction },
        ]);
      } else {
        checks.push([
          step.tool,
          step.tool === TOOLS.operate && OPERATE_ACTION_SET.has(argAction)
            ? normalizeOperateStepInput(step, renderedArgs, argAction)
            : renderedArgs,
        ]);
        if (argAction !== renderedAction) {
          checks.push([
            step.tool,
            step.tool === TOOLS.operate && OPERATE_ACTION_SET.has(renderedAction)
              ? normalizeOperateStepInput(step, renderedArgs, renderedAction)
              : { ...renderedArgs, action: renderedAction },
          ]);
        }
      }
    } else {
      checks.push([
        step.tool,
        step.tool === TOOLS.operate && argAction && OPERATE_ACTION_SET.has(argAction)
          ? normalizeOperateStepInput(step, renderedArgs, argAction)
          : renderedArgs,
      ]);
    }
    for (const [toolName, input] of checks) {
      const denied = await judgeCall(toolName, input);
      if (denied !== null) return refuse(denied);
    }
  }

  if (step.tool !== TOOLS.operate) {
    if (renderedAction && OPERATE_ACTION_SET.has(renderedAction)) {
      const denied = await judgeCall(
        TOOLS.operate,
        normalizeOperateStepInput(step, renderedArgs, renderedAction),
      );
      if (denied !== null) return refuse(denied);
    }
    if (
      !isExtTool &&
      argAction &&
      argAction !== renderedAction &&
      OPERATE_ACTION_SET.has(argAction)
    ) {
      const denied = await judgeCall(
        TOOLS.operate,
        normalizeOperateStepInput(step, renderedArgs, argAction),
      );
      if (denied !== null) return refuse(denied);
    }
  }

  if (renderedCommand && renderedCommand.trim().length > 0) {
    const denied = await judgeCall(TOOLS.runCommand, { command: renderedCommand });
    if (denied !== null) return refuse(denied);
  }
  const isCommandOrExtTool =
    step.tool === TOOLS.runCommand ||
    step.tool === TOOLS.startMission ||
    (step.tool === TOOLS.remote && renderedArgs["action"] === "run") ||
    isExtTool;
  if (!isCommandOrExtTool && argCommand && argCommand !== renderedCommand) {
    const denied = await judgeCall(TOOLS.runCommand, { command: argCommand });
    if (denied !== null) return refuse(denied);
  }

  return {
    ok: true,
    policy,
    renderedArgs,
    ...(renderedAction !== undefined ? { renderedAction } : {}),
    ...(renderedCommand !== undefined ? { renderedCommand } : {}),
    invocation,
    subject,
    primaryVerdict,
    asks,
  };
}

export async function runSingleWorkflowStep(
  ctx: StepExecutionContext,
  workflow: WorkflowSpec,
  step: WorkflowStep,
  stepIndex: number,
  params: Readonly<Record<string, unknown>>,
  options: ExecuteWorkflowOptions,
  repairApprovalContext?: { originalStep: WorkflowStep },
  turnState?: {
    readonly outsideText: boolean;
    noteOutsideText: () => void;
    readonly visualTaint?: VisualCaptureTarget | null;
    noteVisualTaint?: (seen: VisualCaptureTarget) => void;
  },
  durableRunId?: string,
): Promise<SingleStepResult> {
  const gate = await gateWorkflowStep(ctx, workflow, step, params, options, turnState);
  // An MCP or plugin step that ends before its executor runs it is written down here; one
  // that runs is written down by the executor.
  const external =
    step.tool?.startsWith("mcp:") === true || step.tool?.startsWith("plugin:") === true;
  const noteUnrun = (outcome: ActionOutcome, asked: boolean): void => {
    if (external && step.tool) {
      ctx.recordExternalStep?.({ tool: step.tool, input: step.args, outcome, asked });
    }
  };
  if (!gate.ok) {
    noteUnrun("refused", false);
    return { ok: false, nonRepairable: true, reason: gate.reason };
  }
  const {
    policy,
    renderedArgs,
    renderedAction,
    renderedCommand,
    invocation,
    subject,
    primaryVerdict,
    asks,
  } = gate;

  const approveStepFn = options.approveStep ?? ctx.approveStep;
  const approveRepairFn = options.approveRepair ?? ctx.approveRepair;

  let approved: ApprovedStepInvocation | undefined;
  const firstAsk = asks[0];
  if (repairApprovalContext) {
    // O-5 invariant: EVERY repaired workflow step requires unconditional human diff
    // confirmation via `approveRepair` before executing OR persisting — NEVER skipped
    // just because the patched step evaluates "allow".
    const shown =
      firstAsk && firstAsk.decision === "ask"
        ? primaryVerdict.decision === "ask"
          ? primaryVerdict
          : firstAsk
        : primaryVerdict;
    const plain =
      primaryVerdict.decision === "ask" && primaryVerdict.summary
        ? primaryVerdict.summary
        : invocation
          ? describeRequest(invocation.tool, invocation.input)
          : (firstAsk && firstAsk.decision === "ask" ? firstAsk.summary : undefined) ?? {
              title: `Repair workflow step "${step.id}"`,
              detail: describeStepSubject(subject),
              note: null,
            };
    const summary = {
      title: plain.title,
      detail: String(plain.detail),
      note: plain.note ?? null,
    };
    const reasons = [
      ...new Set(asks.map((v) => (v.decision === "ask" ? v.reason : "")).filter(Boolean)),
    ].join(" ");
    const verdict: Verdict =
      shown.decision === "ask" ? { ...shown, reason: reasons || shown.reason } : shown;
    const exactAction = describeStepSubject(subject);
    const approvalKey = workflowStepApprovalKey(workflow.id, stepIndex, step.id, subject);
    const diff = formatStepRepairDiff(repairApprovalContext.originalStep, step);
    const answer = approveRepairFn
      ? await answerUnlessStopped(
          approveRepairFn({
            workflow,
            originalStep: repairApprovalContext.originalStep,
            patchedStep: step,
            verdict,
            ...(invocation ? { invocation } : {}),
            exactAction,
            diff,
          }),
          options.signal,
        )
      : false;
    if (options.signal?.aborted) {
      noteUnrun("cancelled", false);
      return { ok: false, nonRepairable: true, reason: stoppedReason(options.signal) };
    }
    if (!answer) {
      noteUnrun(!approveRepairFn ? "refused" : "declined", Boolean(approveRepairFn));
      const why = !approveRepairFn
        ? "explicit approveRepair confirmation is required before executing or persisting a repaired workflow."
        : verdict.decision === "ask"
          ? verdict.reason
          : "workflow repair diff was declined.";
      return {
        ok: false,
        nonRepairable: true,
        reason: `Permission gate blocked step "${step.id}": ${why}`,
      };
    }
    if (invocation) {
      approved = { approvalKey, invocation, title: summary.title, detail: summary.detail };
    }
  } else if (firstAsk && firstAsk.decision === "ask") {
    // One question, about exactly what runs: the tool's own wording for this invocation
    // (which names the target window and the text), plus every reason a rule gave.
    const shown = primaryVerdict.decision === "ask" ? primaryVerdict : firstAsk;
    const plain =
      primaryVerdict.decision === "ask" && primaryVerdict.summary
        ? primaryVerdict.summary
        : invocation
          ? describeRequest(invocation.tool, invocation.input)
          : (firstAsk.summary ?? {
              title: `Workflow step "${step.id}" names nothing to run`,
              detail: describeStepSubject(subject),
              note: null,
            });
    const summary = {
      title: plain.title,
      detail: String(plain.detail),
      note: plain.note ?? null,
    };
    const reasons = [
      ...new Set(asks.map((v) => (v.decision === "ask" ? v.reason : "")).filter(Boolean)),
    ].join(" ");
    const verdict: Verdict = { ...shown, reason: reasons || shown.reason };
    const exactAction = describeStepSubject(subject);
    const approvalKey = workflowStepApprovalKey(workflow.id, stepIndex, step.id, subject);
    let nobodyToAsk = false;
    const answer = approveStepFn
      ? await answerUnlessStopped(
          approveStepFn({
            workflow,
            stepIndex,
            step,
            toolName: invocation?.tool ?? step.tool ?? "step",
            renderedArgs,
            ...(renderedCommand !== undefined ? { renderedCommand } : {}),
            ...(renderedAction !== undefined ? { renderedAction } : {}),
            verdict,
            invocation,
            exactAction,
            summary,
            approvalKey,
            ...(options.signal ? { signal: options.signal } : {}),
            noteNobodyToAsk: () => {
              nobodyToAsk = true;
            },
          }),
          options.signal,
        )
      : false;
    if (options.signal?.aborted) {
      noteUnrun("cancelled", false);
      return { ok: false, nonRepairable: true, reason: stoppedReason(options.signal) };
    }
    if (!answer) {
      noteUnrun(nobodyToAsk || !approveStepFn ? "refused" : "declined", !nobodyToAsk);
      return {
        ok: false,
        nonRepairable: true,
        reason: `Permission gate blocked step "${step.id}": ${verdict.reason}`,
      };
    }
    if (invocation) {
      approved = { approvalKey, invocation, title: summary.title, detail: summary.detail };
    }
  }

  if (step.preCheck) {
    const checkRes = await evaluateCheck(step.preCheck, ctx.checkDeps, policy, "preCheck");
    if (checkRes.usedVisualFallback) {
      (turnState?.noteVisualTaint ?? options.onVisualTaint)?.({
        source: "find_on_screen",
        app: "workflow_ocr_fallback",
      });
      (turnState?.noteOutsideText ?? options.onOutsideText)?.();
    }
    if (!checkRes.ok) {
      noteUnrun("failed", approved !== undefined);
      return { ok: false, reason: checkRes.reason ?? "PreCheck failed." };
    }
    // T-5b: A `file_contains` preCheck just read a local file and recorded a `private_read`
    // in `policy.sequenceGuard`; re-evaluate the step's outbound action BEFORE executing it.
    if (step.preCheck.kind === "file_contains" && invocation && policy.sequenceGuard) {
      const postPreSeq = policy.sequenceGuard.evaluate(invocation.tool, invocation.input, {
        context: policy,
      });
      if (postPreSeq.blocked || (postPreSeq.stepUpRequired && approved === undefined)) {
        noteUnrun("refused", approved !== undefined);
        return {
          ok: false,
          nonRepairable: true,
          reason: `Permission gate blocked step "${step.id}": ${postPreSeq.reason ?? "Blocked toxic cross-tool sequence [MCP10] after file_contains preCheck."}`,
        };
      }
    }
  }

  if (options.signal?.aborted) {
    noteUnrun("cancelled", approved !== undefined);
    return { ok: false, nonRepairable: true, reason: stoppedReason(options.signal) };
  }

  const externalEffect = classifyStepExternalEffect(
    workflow,
    step,
    stepIndex,
    invocation,
    renderedArgs,
    renderedCommand,
    renderedAction,
    options,
  );

  if (ctx.durableStore && durableRunId) {
    const workflowRevision = `v${workflow.version}:${computeCanonicalInputsHash({
      id: workflow.id,
      version: workflow.version,
      steps: workflow.steps,
    }).slice(0, 16)}`;
    const inputsHash = computeCanonicalInputsHash(params);
    const idempotencyKey =
      externalEffect?.idempotencyKey ??
      buildDeterministicIdempotencyKey([
        durableRunId,
        workflow.id,
        stepIndex,
        step.id,
        invocation ? invocationFingerprint(invocation) : "",
      ]);
    if (externalEffect) {
      // Phase 1 external action fence: durably persist `in_flight_external` BEFORE invoking
      // the external/mutating executor so a crash can never trigger a blind duplicate retry.
      await ctx.durableStore.markExternalInFlight(durableRunId, stepIndex, {
        stepId: step.id,
        idempotencyKey,
        workflowRevision,
        inputsHash,
        effectKind: externalEffect.effectKind,
        ...(externalEffect.target !== undefined ? { target: externalEffect.target } : {}),
        ...(externalEffect.probeSpec ? { probeSpec: externalEffect.probeSpec } : {}),
      });
    } else {
      await ctx.durableStore.markStepRunning(durableRunId, stepIndex, {
        stepId: step.id,
        idempotencyKey,
        workflowRevision,
        inputsHash,
      });
    }
  }

  if (ctx.durableStore && options.missionId) {
    try {
      await ctx.durableStore.assertExecutionAllowedByLease({
        missionId: options.missionId,
        stepId: step.id,
        actionDigest: buildDeterministicIdempotencyKey([
          durableRunId ?? workflow.id,
          workflow.id,
          stepIndex,
          step.id,
          invocation ? invocationFingerprint(invocation) : renderedCommand ?? renderedAction ?? "",
        ]),
      });
    } catch (err) {
      return {
        ok: false,
        externalEffect,
        nonRepairable: true,
        reason: `Multi-PC lease guard blocked step "${step.id}": ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }

  const execRes = await ctx.stepExecutor({
    workflow,
    step,
    renderedArgs,
    params,
    dryRun: Boolean(options.dryRun),
    policyContext: policy,
    onOutsideText: turnState?.noteOutsideText ?? options.onOutsideText,
    onVisualTaint: turnState?.noteVisualTaint ?? options.onVisualTaint,
    stepIndex,
    ...(invocation ? { invocation } : {}),
    ...(approved ? { approved } : {}),
    ...(options.signal ? { signal: options.signal } : {}),
  });
  if (!execRes.ok) {
    return {
      ok: false,
      externalEffect,
      reachedTool: true,
      reason: execRes.error ?? `Step "${step.id}" failed.`,
      ...(options.signal?.aborted ? { nonRepairable: true } : {}),
    };
  }

  if (step.expectedOutputPattern) {
    let matched: boolean;
    try {
      const re = compileSafeRegex(
        step.expectedOutputPattern,
        `step "${step.id}" expectedOutputPattern`,
      );
      matched = re.test(execRes.output ?? "");
    } catch (err) {
      // The step has already run; only its check could not be made (output too long for
      // this pattern). A repair would run the step again, so this failure is final.
      return {
        ok: false,
        nonRepairable: true,
        externalEffect,
        reachedTool: true,
        reason: err instanceof Error ? err.message : String(err),
      };
    }
    if (!matched) {
      return {
        ok: false,
        externalEffect,
        reachedTool: true,
        reason: `Step "${step.id}" output did not match expectedOutputPattern "${step.expectedOutputPattern}".`,
      };
    }
  }

  if (step.postCheck) {
    const postRes = await evaluateCheck(step.postCheck, ctx.checkDeps, policy, "postCheck");
    if (postRes.usedVisualFallback) {
      (turnState?.noteVisualTaint ?? options.onVisualTaint)?.({
        source: "find_on_screen",
        app: "workflow_ocr_fallback",
      });
      (turnState?.noteOutsideText ?? options.onOutsideText)?.();
    }
    if (!postRes.ok) {
      return {
        ok: false,
        externalEffect,
        reachedTool: true,
        reason: postRes.reason ?? "PostCheck failed.",
      };
    }
  }

  return {
    ok: true,
    output: execRes.output,
    ...(execRes.receipt !== undefined ? { receipt: execRes.receipt } : {}),
    externalEffect,
    reachedTool: true,
  };
}

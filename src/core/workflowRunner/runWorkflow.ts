import { randomUUID } from "node:crypto";
import { DataRoutingPolicyViolationError } from "../dataRoutingPolicy.ts";
import {
  computeCanonicalInputsHash,
  scrubDurableText,
  scrubDurableValue,
  type DurableWorkflowRunCheckpoint,
  type VerifiedOutcome,
} from "../durableCheckpoints.ts";
import { verifyWorkflowDagBoundedCtl } from "../formalPolicySeam.ts";
import { OffMachineRefusedError } from "../modelCallGate.ts";
import type { VisualCaptureTarget } from "../riskRules.ts";
import {
  detectUiSelectorDrift,
  localizeWorkflowRootCause,
  VigilEfsmShield,
  type ObservedGuiState,
  type StepTraceOutcome,
  type VigilShieldVerdict,
} from "../vigilEfsmRepair.ts";
import {
  computeWorkflowDigest,
  WorkflowSpecSchema,
  type WorkflowPreCheck,
  type WorkflowRecorder,
  type WorkflowSpec,
} from "../workflowRecorder.ts";
import { validateWorkflowParams } from "./bundleSanitization.ts";
import { compileWorkflowSpecToCtlNodes } from "./ctlCompiler.ts";
import {
  applyValidatedRepairPatch,
  invokeRepairModel,
  type RepairInvocationConfig,
} from "./repair.ts";
import {
  runSingleWorkflowStep,
  type SingleStepResult,
  type StepExecutionContext,
} from "./stepExecution.ts";
import {
  issueCheckpoint,
  issuedCheckpoints,
  RepairModelUnavailableError,
  stoppedReason,
  UNKNOWN_EARLIER_SCREEN,
  type ExecuteWorkflowOptions,
  type WorkflowExecutionResult,
  type WorkflowRunnerOptions,
  type WorkflowStepExecutionResult,
} from "./types.ts";

export interface WorkflowRunExecutionContext extends StepExecutionContext, RepairInvocationConfig {
  readonly dataDir?: string;
  readonly recorder: WorkflowRecorder;
  readonly maxRepairAttempts: number;
  readonly now: () => Date;
  readonly observeGuiState?: WorkflowRunnerOptions["observeGuiState"];
  readonly enableVigilEfsm: boolean;
}

export function collectRunOutcomes(
  run: DurableWorkflowRunCheckpoint | undefined,
): VerifiedOutcome[] {
  if (!run) return [];
  const out: VerifiedOutcome[] = [];
  for (const idx of Object.keys(run.stepStates)
    .map((k) => Number(k))
    .sort((a, b) => a - b)) {
    const stepState = run.stepStates[idx];
    if (stepState?.verifiedOutcome) {
      out.push(structuredClone(stepState.verifiedOutcome));
    }
  }
  return out;
}

export async function executeWorkflowRun(
  ctx: WorkflowRunExecutionContext,
  workflowOrId: WorkflowSpec | Record<string, unknown> | string,
  params: Readonly<Record<string, unknown>> = {},
  options: ExecuteWorkflowOptions = {},
): Promise<WorkflowExecutionResult> {
  let loaded: WorkflowSpec | null;
  if (typeof workflowOrId === "string") {
    loaded = await ctx.recorder.load(workflowOrId);
    if (!loaded) {
      return {
        ok: false,
        workflowId: workflowOrId,
        version: 0,
        llmCalls: 0,
        repaired: false,
        stepResults: [],
        reason: `Workflow "${workflowOrId}" not found.`,
      };
    }
  } else {
    const rawStatus = (workflowOrId as { status?: unknown })?.status;
    if (
      rawStatus === "revoked" ||
      rawStatus === "needs_recalibration" ||
      rawStatus === "proposed"
    ) {
      throw new Error(`Workflow is in non-executable status "${String(rawStatus)}".`);
    }
    loaded = WorkflowSpecSchema.parse(workflowOrId);
  }

  if (loaded.status !== "active") {
    throw new Error(`Workflow "${loaded.id}" is "${loaded.status}" and cannot execute.`);
  }
  if (
    loaded.untrusted === true ||
    ((loaded.imported === true || loaded.provenanceClass === "imported") && !loaded.ratifiedAt)
  ) {
    throw new Error(
      `Workflow "${loaded.id}" is untrusted/unratified and cannot execute until ratified.`,
    );
  }
  validateWorkflowParams(loaded, params);

  // Phase v5.1 Pre-Flight Bounded CTL Model Check (<= 16-step DAG) BEFORE Step 1 executes.
  const resolvedPolicyForCtl =
    typeof options.policyContext === "function"
      ? options.policyContext()
      : options.policyContext;
  const confirmedSet = options.confirmedStepIds ? new Set(options.confirmedStepIds) : undefined;
  const ctlNodes = compileWorkflowSpecToCtlNodes(loaded, {
    params,
    ...(confirmedSet ? { confirmedStepIds: confirmedSet } : {}),
    ...(options.resumeFrom?.outsideText ? { initialTainted: true } : {}),
    ...(resolvedPolicyForCtl?.workspace ? { workspace: resolvedPolicyForCtl.workspace } : {}),
    ...(resolvedPolicyForCtl?.home ? { home: resolvedPolicyForCtl.home } : {}),
    ...(resolvedPolicyForCtl?.privateDirs
      ? { privateDirs: resolvedPolicyForCtl.privateDirs }
      : {}),
  });
  const ctlVerification = verifyWorkflowDagBoundedCtl(ctlNodes, {
    initialTainted: Boolean(options.resumeFrom?.outsideText),
    interactiveApprovalGate: Boolean(options.approveStep),
  });
  if (!ctlVerification.ok) {
    const violationSummary = ctlVerification.violations
      .map((v) => `${v.formula} (${v.nodeId})`)
      .join("; ");
    return {
      ok: false,
      ...(options.runId ? { runId: options.runId } : {}),
      workflowId: loaded.id,
      version: loaded.version,
      llmCalls: 0,
      repaired: false,
      stepResults: [],
      workflow: structuredClone(loaded),
      reason: `Pre-flight bounded CTL verification blocked unsafe workflow before Step 1: ${violationSummary}.`,
      ctlVerification,
    };
  }

  let activeWorkflow = structuredClone(loaded);
  const computeCurrentRevision = (): string =>
    `v${activeWorkflow.version}:${computeCanonicalInputsHash({
      id: activeWorkflow.id,
      version: activeWorkflow.version,
      steps: activeWorkflow.steps,
    }).slice(0, 16)}`;
  let workflowRevision = computeCurrentRevision();
  const inputsHash = computeCanonicalInputsHash(params);
  let llmCalls = 0;
  let repairedAny = false;
  const runId = ctx.durableStore ? (options.runId ?? `wfrun-${randomUUID().slice(0, 12)}`) : options.runId;
  const stepResults: WorkflowStepExecutionResult[] = [];
  // A resume brings what the run had read with it. One that brings no checkpoint the runner
  // made for this workflow, but starts past the first step, cannot say what the steps before
  // read, and is judged as having read outside text and seen the screen.
  const given = options.resumeFrom;
  const resumed =
    given && issuedCheckpoints.has(given) && given.workflowId === loaded.id ? given : null;
  let startAt = resumed?.nextStep ?? given?.nextStep ?? options.startAtStep ?? 0;
  const stateUnknown = !resumed && (given !== undefined || startAt > 0);
  let turnOutsideText = resumed?.outsideText ?? stateUnknown;
  let turnVisualTaint: VisualCaptureTarget | null =
    resumed?.visualTaint ?? (stateUnknown ? UNKNOWN_EARLIER_SCREEN : null);

  if (ctx.durableStore && runId) {
    await ctx.durableStore.load();
    let durableRun = ctx.durableStore.getWorkflowRun(runId);
    if (durableRun && durableRun.workflowId === activeWorkflow.id) {
      if (options.crashRecoveryDecision) {
        durableRun = await ctx.durableStore.resolveRunWaitingApproval(
          runId,
          options.crashRecoveryDecision.stepIndex,
          options.crashRecoveryDecision,
        );
        if (options.crashRecoveryDecision.action === "cancel") {
          return {
            ok: false,
            runId,
            workflowId: activeWorkflow.id,
            version: activeWorkflow.version,
            llmCalls: 0,
            repaired: false,
            stepResults,
            workflow: activeWorkflow,
            reason:
              options.crashRecoveryDecision.note ??
              "Cancelled during crash-recovery review.",
            cancelled: true,
            verifiedOutcomes: collectRunOutcomes(durableRun),
          };
        }
      }

      const hasPersistedBinding =
        durableRun.workflowRevision !== undefined ||
        durableRun.inputsHash !== undefined ||
        Object.values(durableRun.stepStates).some(
          (s) =>
            s.receiptBinding !== undefined ||
            s.workflowRevision !== undefined ||
            s.inputsHash !== undefined,
        );
      const needsReconcile =
        durableRun.status === "running" ||
        durableRun.status === "in_flight_external" ||
        durableRun.status === "unknown_after_crash" ||
        (hasPersistedBinding &&
          (durableRun.workflowRevision !== workflowRevision ||
            durableRun.inputsHash !== inputsHash)) ||
        Object.values(durableRun.stepStates).some(
          (s) =>
            s.status === "running" ||
            s.status === "in_flight_external" ||
            s.status === "unknown_after_crash",
        );
      if (needsReconcile) {
        await ctx.durableStore.reconcileAfterRestart({
          runIds: [runId],
          probes: options.externalProbes,
          fallbackProbe: options.fallbackExternalProbe,
          reloadFromDisk: false,
          ...(hasPersistedBinding
            ? { expectedRevision: workflowRevision, expectedInputsHash: inputsHash }
            : {}),
        });
        durableRun = ctx.durableStore.getWorkflowRun(runId);
      }

      if (durableRun) {
        for (let idx = 0; idx < activeWorkflow.steps.length; idx += 1) {
          const st = durableRun.stepStates[idx];
          if (!st || st.status !== "verified_done") continue;
          if (hasPersistedBinding) {
            const reuse = ctx.durableStore.canReuseStepReceipt(runId, idx, {
              expectedRevision: workflowRevision,
              expectedInputsHash: inputsHash,
            });
            if (!reuse.reusable) continue;
          }
          const wfStep = activeWorkflow.steps[idx];
          stepResults.push({
            stepId: st.stepId ?? wfStep?.id ?? `step-${idx + 1}`,
            index: idx,
            ok: true,
            repaired: false,
            ...(st.output !== undefined ? { output: st.output } : {}),
            ...(st.receipt !== undefined ? { receipt: structuredClone(st.receipt) } : {}),
            ...(st.verifiedOutcome?.recoveredByProbe ? { recoveredByProbe: true } : {}),
          });
        }

        if (durableRun.status === "waiting_approval") {
          const waitIdx = durableRun.currentStepIndex;
          const waitStep = activeWorkflow.steps[waitIdx];
          const waitState = durableRun.stepStates[waitIdx];
          const warning =
            durableRun.crashRecoveryWarning ??
            waitState?.crashRecoveryWarning ??
            "Workflow interrupted mid-external action with unknown status; approval required before retrying.";
          if (waitStep) {
            stepResults.push({
              stepId: waitStep.id,
              index: waitIdx,
              ok: false,
              repaired: false,
              waitingApproval: true,
              crashRecoveryWarning: warning,
              reason: warning,
            });
          }
          return {
            ok: false,
            runId,
            workflowId: activeWorkflow.id,
            version: activeWorkflow.version,
            llmCalls: 0,
            repaired: false,
            stepResults,
            workflow: activeWorkflow,
            waitingApproval: true,
            crashRecoveryWarning: warning,
            reason: warning,
            verifiedOutcomes: collectRunOutcomes(durableRun),
          };
        }

        if (durableRun.status === "verified_done") {
          return {
            ok: true,
            runId,
            workflowId: activeWorkflow.id,
            version: activeWorkflow.version,
            llmCalls: 0,
            repaired: false,
            stepResults,
            workflow: activeWorkflow,
            verifiedOutcomes: collectRunOutcomes(durableRun),
          };
        }

        startAt = Math.max(durableRun.currentStepIndex, resumed?.nextStep ?? 0);
        turnOutsideText = Boolean(resumed?.outsideText || durableRun.outsideText);
        turnVisualTaint = resumed?.visualTaint ?? durableRun.visualTaint ?? null;
      }
    } else {
      await ctx.durableStore.initWorkflowRun({
        runId,
        workflowId: activeWorkflow.id,
        workflowRevision,
        inputsHash,
        totalSteps: activeWorkflow.steps.length,
        currentStepIndex: startAt,
        outsideText: turnOutsideText,
        visualTaint: turnVisualTaint,
        ...(options.missionId ? { missionId: options.missionId } : {}),
        ...(options.taskId ? { taskId: options.taskId } : {}),
        ...(options.jobId ? { jobId: options.jobId } : {}),
      });
    }
  }

  let nextStep = startAt;
  const saveCheckpoint = (): void => {
    options.onCheckpoint?.(
      issueCheckpoint({
        workflowId: activeWorkflow.id,
        nextStep,
        outsideText: turnOutsideText,
        visualTaint: turnVisualTaint,
      }),
    );
  };
  const turnState = {
    get outsideText(): boolean {
      return turnOutsideText;
    },
    noteOutsideText: (): void => {
      turnOutsideText = true;
      saveCheckpoint();
      if (ctx.durableStore && runId) {
        void ctx.durableStore.updateRunTaint(runId, {
          outsideText: turnOutsideText,
          visualTaint: turnVisualTaint,
        });
      }
      options.onOutsideText?.();
    },
    get visualTaint(): VisualCaptureTarget | null {
      return turnVisualTaint;
    },
    noteVisualTaint: (seen: VisualCaptureTarget): void => {
      turnVisualTaint ??= seen;
      saveCheckpoint();
      if (ctx.durableStore && runId) {
        void ctx.durableStore.updateRunTaint(runId, {
          outsideText: turnOutsideText,
          visualTaint: turnVisualTaint,
        });
      }
      options.onVisualTaint?.(seen);
    },
  };
  const hasRepair =
    options.noRepair !== true &&
    Boolean(options.repairModel || ctx.repairModel || ctx.endpointUrl);
  const maxAttempts = Math.min(
    3,
    Math.max(1, options.maxRepairAttempts ?? ctx.maxRepairAttempts),
  );
  const signal = options.signal;
  if (!Number.isInteger(startAt) || startAt < 0 || startAt > activeWorkflow.steps.length) {
    throw new Error(
      `startAtStep must be a whole number from 0 to ${activeWorkflow.steps.length}.`,
    );
  }
  // Ends the run at step `idx`, which was cut off (`detail` says how) or never started.
  // `reachedTool`: that step's tool had been called, so it may have partly happened.
  const stopped = async (
    idx: number,
    detail?: string,
    reachedTool = false,
  ): Promise<WorkflowExecutionResult> => {
    const reason = signal ? stoppedReason(signal) : "Stopped.";
    const isPauseOrTakeover = /\b(?:paused|took over)\b/i.test(reason);
    if (ctx.durableStore && runId) {
      if (isPauseOrTakeover) {
        await ctx.durableStore.markRunPaused(runId, idx);
      } else {
        await ctx.durableStore.markRunCancelled(runId, detail ?? reason);
      }
    }
    const step = activeWorkflow.steps[idx];
    if (step) {
      stepResults.push({
        stepId: step.id,
        index: idx,
        ok: false,
        repaired: false,
        reason: detail ?? reason,
        cancelled: true,
        ...(reachedTool ? { reachedTool: true } : {}),
      });
    }
    const latestRun = ctx.durableStore && runId ? ctx.durableStore.getWorkflowRun(runId) : undefined;
    return {
      ok: false,
      ...(runId ? { runId } : {}),
      workflowId: activeWorkflow.id,
      version: activeWorkflow.version,
      llmCalls,
      repaired: repairedAny,
      stepResults,
      workflow: activeWorkflow,
      reason,
      cancelled: true,
      ...(ctx.durableStore ? { verifiedOutcomes: collectRunOutcomes(latestRun) } : {}),
    };
  };

  const vigilEnabled = options.enableVigilEfsm ?? ctx.enableVigilEfsm;
  const guiObserver = options.observeGuiState ?? ctx.observeGuiState;
  const buildAlignedVigilShield = (wf: WorkflowSpec, upToStep: number): VigilEfsmShield => {
    const shield = VigilEfsmShield.fromWorkflow(wf);
    for (let s = 0; s < upToStep; s += 1) {
      shield.commitTransition(s);
    }
    return shield;
  };
  let vigilShield = vigilEnabled ? buildAlignedVigilShield(activeWorkflow, startAt) : null;
  const vigilVerdicts: VigilShieldVerdict[] = [];
  const traceOutcomes: StepTraceOutcome[] = [];

  for (let idx = startAt; idx < activeWorkflow.steps.length; idx += 1) {
    const step = activeWorkflow.steps[idx];
    if (!step) continue;
    // Never re-execute a step already recorded as `verified_done` with a valid receipt binding
    // matching the exact current `(workflowRevision, inputsHash)`.
    const currentDurableRun =
      ctx.durableStore && runId ? ctx.durableStore.getWorkflowRun(runId) : undefined;
    const existingStepState = currentDurableRun?.stepStates[idx];
    const stepHasBinding =
      currentDurableRun?.workflowRevision !== undefined ||
      currentDurableRun?.inputsHash !== undefined ||
      existingStepState?.receiptBinding !== undefined ||
      existingStepState?.workflowRevision !== undefined ||
      existingStepState?.inputsHash !== undefined;
    const canReuseExisting =
      existingStepState?.status === "verified_done" &&
      ctx.durableStore &&
      runId &&
      (!stepHasBinding ||
        ctx.durableStore.canReuseStepReceipt(runId, idx, {
          expectedRevision: workflowRevision,
          expectedInputsHash: inputsHash,
        }).reusable);
    if (canReuseExisting && existingStepState) {
      if (!stepResults.some((r) => r.index === idx)) {
        stepResults.push({
          stepId: step.id,
          index: idx,
          ok: true,
          repaired: false,
          ...(existingStepState.output !== undefined ? { output: existingStepState.output } : {}),
          ...(existingStepState.receipt !== undefined
            ? { receipt: structuredClone(existingStepState.receipt) }
            : {}),
          ...(existingStepState.verifiedOutcome?.recoveredByProbe
            ? { recoveredByProbe: true }
            : {}),
        });
      }
      vigilShield?.commitTransition(idx);
      traceOutcomes.push({ stepId: step.id, stepIndex: idx, ok: true });
      nextStep = idx + 1;
      saveCheckpoint();
      continue;
    }
    // Nothing new starts once the run has been told to stop, or while a hold waits for his words.
    await options.beforeStep?.(idx);
    if (signal?.aborted) return stopped(idx);

    let observedGui: ObservedGuiState | undefined;
    let firstTry: SingleStepResult;
    if (vigilShield) {
      if (guiObserver) {
        const maybeObserved = await guiObserver({
          workflow: activeWorkflow,
          step,
          stepIndex: idx,
        });
        if (maybeObserved) observedGui = maybeObserved;
      }
      const vigilVerdict = vigilShield.shieldStep(idx, step, observedGui ?? {});
      vigilVerdicts.push(vigilVerdict);
      if (vigilVerdict.status === "blocked_out_of_state") {
        const blockReason = scrubDurableText(vigilVerdict.reason);
        if (ctx.durableStore && runId) {
          await ctx.durableStore.markStepFailed(runId, idx, blockReason);
          await ctx.durableStore.markRunFailed(runId, blockReason);
        }
        stepResults.push({
          stepId: step.id,
          index: idx,
          ok: false,
          repaired: false,
          reason: blockReason,
        });
        traceOutcomes.push({
          stepId: step.id,
          stepIndex: idx,
          ok: false,
          error: blockReason,
          preCheckPassed: false,
        });
        const latestRun =
          ctx.durableStore && runId ? ctx.durableStore.getWorkflowRun(runId) : undefined;
        return {
          ok: false,
          ...(runId ? { runId } : {}),
          workflowId: activeWorkflow.id,
          version: activeWorkflow.version,
          llmCalls,
          repaired: repairedAny,
          stepResults,
          workflow: activeWorkflow,
          reason: blockReason,
          rootCause: localizeWorkflowRootCause(activeWorkflow, traceOutcomes),
          vigilVerdicts,
          ...(ctx.durableStore ? { verifiedOutcomes: collectRunOutcomes(latestRun) } : {}),
        };
      }
      if (vigilVerdict.status === "drift_detected") {
        firstTry = {
          ok: false,
          externalEffect: null,
          nonRepairable: false,
          reason: vigilVerdict.reason,
        };
      } else {
        firstTry = await runSingleWorkflowStep(
          ctx,
          activeWorkflow,
          step,
          idx,
          params,
          options,
          undefined,
          turnState,
          runId,
        );
      }
    } else {
      firstTry = await runSingleWorkflowStep(
        ctx,
        activeWorkflow,
        step,
        idx,
        params,
        options,
        undefined,
        turnState,
        runId,
      );
    }
    if (firstTry.ok) {
      const safeOutput =
        firstTry.output !== undefined ? scrubDurableText(firstTry.output) : undefined;
      const safeReceipt =
        firstTry.receipt !== undefined ? scrubDurableValue(firstTry.receipt) : undefined;
      if (ctx.durableStore && runId) {
        if (firstTry.externalEffect && !options.dryRun) {
          // Phase 2 external action fence: durably persist `verified_done` + receipt AFTER confirmation.
          await ctx.durableStore.markExternalVerified(runId, idx, {
            ...(safeOutput !== undefined ? { output: safeOutput } : {}),
            ...(safeReceipt !== undefined ? { receipt: safeReceipt } : {}),
            workflowRevision,
            inputsHash,
            outsideText: turnOutsideText,
            visualTaint: turnVisualTaint,
          });
        } else {
          await ctx.durableStore.markStepVerified(runId, idx, {
            ...(safeOutput !== undefined ? { output: safeOutput } : {}),
            ...(safeReceipt !== undefined ? { receipt: safeReceipt } : {}),
            workflowRevision,
            inputsHash,
            outsideText: turnOutsideText,
            visualTaint: turnVisualTaint,
          });
        }
      }
      stepResults.push({
        stepId: step.id,
        index: idx,
        ok: true,
        repaired: false,
        ...(safeOutput !== undefined ? { output: safeOutput } : {}),
        ...(safeReceipt !== undefined ? { receipt: structuredClone(safeReceipt) } : {}),
      });
      vigilShield?.commitTransition(idx);
      traceOutcomes.push({ stepId: step.id, stepIndex: idx, ok: true });
      nextStep = idx + 1;
      saveCheckpoint();
      options.onStepComplete?.(idx);
      continue;
    }
    if (signal?.aborted) return stopped(idx, firstTry.reason, firstTry.reachedTool === true);

    if (!hasRepair || firstTry.nonRepairable) {
      const failReason = scrubDurableText(firstTry.reason ?? `Step "${step.id}" failed.`);
      if (ctx.durableStore && runId) {
        await ctx.durableStore.markStepFailed(runId, idx, failReason);
        await ctx.durableStore.markRunFailed(runId, failReason);
      }
      stepResults.push({
        stepId: step.id,
        index: idx,
        ok: false,
        repaired: false,
        reason: firstTry.reason !== undefined ? scrubDurableText(firstTry.reason) : undefined,
      });
      traceOutcomes.push({ stepId: step.id, stepIndex: idx, ok: false, error: failReason });
      const latestRun = ctx.durableStore && runId ? ctx.durableStore.getWorkflowRun(runId) : undefined;
      return {
        ok: false,
        ...(runId ? { runId } : {}),
        workflowId: activeWorkflow.id,
        version: activeWorkflow.version,
        llmCalls,
        repaired: repairedAny,
        stepResults,
        workflow: activeWorkflow,
        reason: firstTry.reason !== undefined ? scrubDurableText(firstTry.reason) : undefined,
        rootCause: localizeWorkflowRootCause(activeWorkflow, traceOutcomes),
        ...(vigilVerdicts.length > 0 ? { vigilVerdicts } : {}),
        ...(ctx.durableStore ? { verifiedOutcomes: collectRunOutcomes(latestRun) } : {}),
      };
    }

    let lastFailure = firstTry.reason ?? "Step check failed.";
    const tentativeRootCause = localizeWorkflowRootCause(activeWorkflow, [
      ...traceOutcomes,
      { stepId: step.id, stepIndex: idx, ok: false, error: lastFailure },
    ]);
    let stepRepaired = false;
    // Whether any try of this step (the first, or a patched one) called its tool: if the run
    // is stopped now, what that call did may have partly happened.
    let reachedTool = firstTry.reachedTool === true;
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      await options.beforeStep?.(idx);
      if (signal?.aborted) return stopped(idx, undefined, reachedTool);
      llmCalls += 1;
      try {
        const patch = await invokeRepairModel(
          ctx,
          {
            workflow: activeWorkflow,
            stepIndex: idx,
            step,
            failureReason: lastFailure,
            attempt,
            ...(observedGui ? { observedGuiState: observedGui } : {}),
            rootCause: tentativeRootCause,
          },
          {
            overrideRepairModel: options.repairModel,
            ...(signal ? { signal } : {}),
            ...(options.sessionReadLocalOnly !== undefined
              ? { sessionReadLocalOnly: options.sessionReadLocalOnly }
              : {}),
            outsideText: turnOutsideText,
            visualTaint: turnVisualTaint !== null,
          },
        );
        const patchedStep = applyValidatedRepairPatch(activeWorkflow, step, patch);
        if (observedGui?.availableElements && observedGui.availableElements.length > 0) {
          const postPatchDrift = detectUiSelectorDrift(patchedStep, observedGui.availableElements);
          if (postPatchDrift.drifted) {
            lastFailure = scrubDurableText(
              `Repaired selector still drifted against live UI: ${postPatchDrift.reason}`,
            );
            continue;
          }
        }
        const recheck = await runSingleWorkflowStep(
          ctx,
          activeWorkflow,
          patchedStep,
          idx,
          params,
          { ...options, approveStep: undefined },
          { originalStep: step },
          turnState,
          runId,
        );
        if (recheck.reachedTool === true) reachedTool = true;
        if (recheck.ok) {
          const nowIso = ctx.now().toISOString();
          const nextSteps = activeWorkflow.steps.map((s, sIdx) =>
            sIdx === idx ? patchedStep : s,
          );
          const nextPreChecks = nextSteps
            .map((s) => s.preCheck)
            .filter((c): c is WorkflowPreCheck => c !== undefined);
          const nextVersion = activeWorkflow.version + 1;
          const digest = computeWorkflowDigest({
            preChecks: nextPreChecks,
            steps: nextSteps,
            paramsSchema: activeWorkflow.paramsSchema,
            requiredCapabilities: activeWorkflow.requiredCapabilities,
          });
          activeWorkflow = {
            ...activeWorkflow,
            version: nextVersion,
            steps: nextSteps,
            preChecks: nextPreChecks,
            updatedAt: nowIso,
            revisions: [
              ...activeWorkflow.revisions,
              {
                version: nextVersion,
                createdAt: nowIso,
                digest,
                reason: `Repaired step ${idx + 1} (${step.id}): ${lastFailure}`.slice(0, 240),
                createdBy: "repair",
                preChecks: structuredClone(nextPreChecks),
                steps: structuredClone(nextSteps),
                requiredCapabilities: [...activeWorkflow.requiredCapabilities],
              },
            ],
          };
          if (ctx.dataDir) {
            await ctx.recorder.save(activeWorkflow);
          }
          workflowRevision = computeCurrentRevision();
          const safeRecheckOutput =
            recheck.output !== undefined ? scrubDurableText(recheck.output) : undefined;
          const safeRecheckReceipt =
            recheck.receipt !== undefined ? scrubDurableValue(recheck.receipt) : undefined;
          if (ctx.durableStore && runId) {
            if (recheck.externalEffect && !options.dryRun) {
              await ctx.durableStore.markExternalVerified(runId, idx, {
                ...(safeRecheckOutput !== undefined ? { output: safeRecheckOutput } : {}),
                ...(safeRecheckReceipt !== undefined ? { receipt: safeRecheckReceipt } : {}),
                workflowRevision,
                inputsHash,
                outsideText: turnOutsideText,
                visualTaint: turnVisualTaint,
              });
            } else {
              await ctx.durableStore.markStepVerified(runId, idx, {
                ...(safeRecheckOutput !== undefined ? { output: safeRecheckOutput } : {}),
                ...(safeRecheckReceipt !== undefined ? { receipt: safeRecheckReceipt } : {}),
                workflowRevision,
                inputsHash,
                outsideText: turnOutsideText,
                visualTaint: turnVisualTaint,
              });
            }
          }
          repairedAny = true;
          stepRepaired = true;
          if (vigilEnabled) {
            vigilShield = buildAlignedVigilShield(activeWorkflow, idx + 1);
          }
          traceOutcomes.push({ stepId: patchedStep.id, stepIndex: idx, ok: true });
          stepResults.push({
            stepId: patchedStep.id,
            index: idx,
            ok: true,
            repaired: true,
            ...(safeRecheckOutput !== undefined ? { output: safeRecheckOutput } : {}),
            ...(safeRecheckReceipt !== undefined
              ? { receipt: structuredClone(safeRecheckReceipt) }
              : {}),
          });
          nextStep = idx + 1;
          saveCheckpoint();
          options.onStepComplete?.(idx);
          break;
        }
        lastFailure = scrubDurableText(recheck.reason ?? "Patched step failed verification.");
        if (recheck.nonRepairable) {
          break;
        }
      } catch (err) {
        if (err instanceof RepairModelUnavailableError) {
          llmCalls = Math.max(0, llmCalls - 1);
          break;
        }
        lastFailure = scrubDurableText(err instanceof Error ? err.message : String(err));
        if (
          err instanceof DataRoutingPolicyViolationError ||
          err instanceof OffMachineRefusedError
        ) {
          break;
        }
      }
    }

    // Stopped during a repair (the patched step, or the repair model's answer, was cut off):
    // a stop, not a failure, whichever ended the loop.
    if (!stepRepaired && signal?.aborted) return stopped(idx, lastFailure, reachedTool);

    if (!stepRepaired) {
      const safeLastFailure = scrubDurableText(lastFailure);
      if (ctx.durableStore && runId) {
        await ctx.durableStore.markStepFailed(runId, idx, safeLastFailure);
        await ctx.durableStore.markRunFailed(runId, safeLastFailure);
      }
      stepResults.push({
        stepId: step.id,
        index: idx,
        ok: false,
        repaired: false,
        reason: safeLastFailure,
      });
      traceOutcomes.push({ stepId: step.id, stepIndex: idx, ok: false, error: safeLastFailure });
      const latestRun = ctx.durableStore && runId ? ctx.durableStore.getWorkflowRun(runId) : undefined;
      return {
        ok: false,
        ...(runId ? { runId } : {}),
        workflowId: activeWorkflow.id,
        version: activeWorkflow.version,
        llmCalls,
        repaired: repairedAny,
        stepResults,
        workflow: activeWorkflow,
        reason: lastFailure,
        rootCause: localizeWorkflowRootCause(activeWorkflow, traceOutcomes),
        ...(vigilVerdicts.length > 0 ? { vigilVerdicts } : {}),
        ...(ctx.durableStore ? { verifiedOutcomes: collectRunOutcomes(latestRun) } : {}),
      };
    }
  }

  let finalRun: DurableWorkflowRunCheckpoint | undefined;
  if (ctx.durableStore && runId) {
    finalRun = await ctx.durableStore.markRunCompleted(runId);
  }
  return {
    ok: true,
    ...(runId ? { runId } : {}),
    workflowId: activeWorkflow.id,
    version: activeWorkflow.version,
    llmCalls,
    repaired: repairedAny,
    stepResults,
    workflow: activeWorkflow,
    ...(vigilVerdicts.length > 0 ? { vigilVerdicts } : {}),
    ...(ctx.durableStore ? { verifiedOutcomes: collectRunOutcomes(finalRun) } : {}),
  };
}

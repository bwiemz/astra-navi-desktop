import { randomUUID } from "node:crypto";
import {
  buildCrashWarning,
  buildDeterministicIdempotencyKeyImpl,
  computeCanonicalInputsHashImpl,
  scrubDurableText,
  scrubDurableValue,
  TERMINAL_JOB_STATUSES,
  TERMINAL_RUN_STATUSES,
} from "./sanitization.ts";
import type {
  DurableLeaseExecutionGuard,
  DurableReconcilerContext,
  DurableWorkflowRunCheckpoint,
  DurableWorkflowStepState,
  ExternalProbeContext,
  ExternalProbeResult,
  ExternalStateProbe,
  ReceiptBinding,
  ReceiptValidationReason,
  ReconcileAfterRestartOptions,
  ReconciledItem,
  ReconciliationReport,
  VerifiedOutcome,
} from "./types.ts";

function findProbe(
  probes: Map<string, ExternalStateProbe>,
  ctx: ExternalProbeContext,
  overrideProbes?: Readonly<Record<string, ExternalStateProbe>>,
  fallbackProbe?: ExternalStateProbe,
): ExternalStateProbe | undefined {
  const candidates = [ctx.probeSpec?.kind, ctx.effectKind].filter(
    (k): k is string => typeof k === "string" && k.length > 0,
  );
  for (const key of candidates) {
    if (overrideProbes && Object.hasOwn(overrideProbes, key)) {
      return overrideProbes[key];
    }
    const registered = probes.get(key);
    if (registered) return registered;
  }
  return fallbackProbe;
}

async function runProbeSafely(
  probes: Map<string, ExternalStateProbe>,
  ctx: ExternalProbeContext,
  overrideProbes?: Readonly<Record<string, ExternalStateProbe>>,
  fallbackProbe?: ExternalStateProbe,
): Promise<ExternalProbeResult> {
  const probe = findProbe(probes, ctx, overrideProbes, fallbackProbe);
  if (!probe) {
    return {
      verdict: "indeterminate",
      reason: `No ExternalStateProbe registered for "${ctx.probeSpec?.kind ?? ctx.effectKind}".`,
    };
  }
  try {
    const result = await probe(ctx);
    if (
      result &&
      (result.verdict === "already_applied" ||
        result.verdict === "not_applied" ||
        result.verdict === "indeterminate")
    ) {
      return {
        verdict: result.verdict,
        reason: scrubDurableText(result.reason),
        ...(result.receipt !== undefined ? { receipt: scrubDurableValue(result.receipt) } : {}),
        ...(result.output !== undefined ? { output: scrubDurableText(result.output) } : {}),
        ...(result.outcomeSummary !== undefined
          ? { outcomeSummary: scrubDurableText(result.outcomeSummary) }
          : {}),
      };
    }
    return {
      verdict: "indeterminate",
      reason: "ExternalStateProbe returned an invalid verdict.",
    };
  } catch (error) {
    return {
      verdict: "indeterminate",
      reason: `ExternalStateProbe threw an error: ${scrubDurableText(error instanceof Error ? error.message : String(error))}`,
    };
  }
}

export function findStepState(
  run: DurableWorkflowRunCheckpoint,
  stepIndexOrId: number | string,
): DurableWorkflowStepState | undefined {
  if (typeof stepIndexOrId === "number") {
    return run.stepStates[stepIndexOrId];
  }
  for (const step of Object.values(run.stepStates)) {
    if (step.stepId === stepIndexOrId) return step;
  }
  const numeric = Number(stepIndexOrId);
  if (Number.isInteger(numeric) && numeric >= 0) {
    return run.stepStates[numeric];
  }
  return undefined;
}

function resolveExpectedBindingForRun(
  run: DurableWorkflowRunCheckpoint,
  options: ReconcileAfterRestartOptions,
): { expectedRevision?: string; expectedInputsHash?: string; constrained: boolean } {
  const perRun = options.expectedRunBindings?.[run.runId];
  const optRev =
    perRun?.workflowRevision !== undefined
      ? perRun.workflowRevision
      : typeof options.expectedRevision === "string"
        ? options.expectedRevision
        : options.expectedRevision && Object.hasOwn(options.expectedRevision, run.runId)
          ? options.expectedRevision[run.runId]
          : undefined;
  const optHash =
    perRun?.inputsHash !== undefined
      ? perRun.inputsHash
      : perRun?.inputs !== undefined
        ? computeCanonicalInputsHashImpl(perRun.inputs)
        : typeof options.expectedInputsHash === "string"
          ? options.expectedInputsHash
          : options.expectedInputsHash && Object.hasOwn(options.expectedInputsHash, run.runId)
            ? options.expectedInputsHash[run.runId]
            : options.expectedInputs !== undefined
              ? computeCanonicalInputsHashImpl(options.expectedInputs)
              : undefined;
  const constrained = optRev !== undefined || optHash !== undefined;
  return {
    expectedRevision: optRev ?? run.workflowRevision,
    expectedInputsHash: optHash ?? run.inputsHash,
    constrained,
  };
}

export function checkStepBindingMatch(
  step: DurableWorkflowStepState,
  expectedRevision: string | undefined,
  expectedInputsHash: string | undefined,
  requireBinding: boolean,
): { ok: true; binding?: ReceiptBinding } | { ok: false; reason: ReceiptValidationReason } {
  const binding = step.receiptBinding;
  const storedRevision = binding?.workflowRevision ?? step.workflowRevision;
  const storedInputsHash = binding?.inputsHash ?? step.inputsHash;
  if (requireBinding) {
    if (
      !binding ||
      !binding.workflowRevision ||
      !binding.inputsHash ||
      !binding.idempotencyKey
    ) {
      return { ok: false, reason: "missing-receipt-binding" };
    }
  }
  if (expectedRevision !== undefined) {
    if (!storedRevision) return { ok: false, reason: "missing-receipt-binding" };
    if (storedRevision !== expectedRevision) {
      return { ok: false, reason: "workflow-revision-mismatch" };
    }
  }
  if (expectedInputsHash !== undefined) {
    if (!storedInputsHash) return { ok: false, reason: "missing-receipt-binding" };
    if (storedInputsHash !== expectedInputsHash) {
      return { ok: false, reason: "inputs-hash-mismatch" };
    }
  }
  return { ok: true, ...(binding ? { binding } : {}) };
}

async function checkLeaseForReplay(
  leaseGuardOrResolver:
    | DurableLeaseExecutionGuard
    | null
    | (() => DurableLeaseExecutionGuard | null),
  requireActiveLease: boolean,
  missionId: string | undefined,
  stepId: string,
  actionDigest: string,
): Promise<{ allowed: true } | { allowed: false; reason: string }> {
  if (!missionId) return { allowed: true };
  const leaseGuard =
    typeof leaseGuardOrResolver === "function" ? leaseGuardOrResolver() : leaseGuardOrResolver;
  if (!leaseGuard) return { allowed: true };
  try {
    await leaseGuard.ensureLoaded();
    leaseGuard.assertCanExecuteAction({
      missionId,
      stepId,
      actionDigest,
      requireActiveLease,
    });
    return { allowed: true };
  } catch (error) {
    const code =
      typeof (error as { code?: unknown } | null)?.code === "string"
        ? (error as { code: string }).code
        : "lease-denied";
    const message = error instanceof Error ? error.message : String(error);
    return { allowed: false, reason: `${code}: ${message}` };
  }
}

export async function reconcileAfterRestartImpl(
  ctx: DurableReconcilerContext,
  options: ReconcileAfterRestartOptions = {},
): Promise<ReconciliationReport> {
  if (options.reloadFromDisk !== false) {
    await ctx.load({ force: true });
  }
  const snapshot = ctx.getSnapshot();
  const nowIso = ctx.now().toISOString();
  const runFilter = options.runIds ? new Set(options.runIds) : null;
  const jobFilter = options.jobIds ? new Set(options.jobIds) : null;
  let cachedLeaseGuard: DurableLeaseExecutionGuard | null | undefined;
  const leaseGuard = (): DurableLeaseExecutionGuard | null => {
    if (cachedLeaseGuard === undefined) {
      cachedLeaseGuard = ctx.resolveLeaseGuard(options.leaseGuard);
    }
    return cachedLeaseGuard;
  };
  const requireActiveLease = ctx.resolveRequireActiveLease(options.requireActiveLease);

  const items: ReconciledItem[] = [];
  const resumableRunIds = new Set<string>();
  const resumableJobIds = new Set<string>();
  const waitingApprovalIds = new Set<string>();
  const recoveredVerifiedIds = new Set<string>();

  // Phase 1: Reconcile workflow runs first so workflow-backed jobs can inherit their exact state.
  for (const run of Object.values(snapshot.runs)) {
    if (runFilter && !runFilter.has(run.runId)) continue;
    const expectedBinding = resolveExpectedBindingForRun(run, options);

    // Even if a run previously finished (`verified_done`), invalidate stale receipts whenever
    // the caller supplies an expected `(workflowRevision, inputs/inputsHash)` that no longer matches!
    if (TERMINAL_RUN_STATUSES.has(run.status) && !expectedBinding.constrained) continue;
    if (run.status === "failed" || run.status === "cancelled") continue;

    const stepIndices = Object.keys(run.stepStates)
      .map((k) => Number(k))
      .filter((n) => Number.isInteger(n) && n >= 0)
      .sort((a, b) => a - b);

    let invalidatedAnyStep = false;
    for (const stepIndex of stepIndices) {
      const step = run.stepStates[stepIndex];
      if (!step || step.status !== "verified_done") continue;
      const shouldCheckBinding =
        expectedBinding.constrained ||
        step.receiptBinding !== undefined ||
        run.workflowRevision !== undefined ||
        run.inputsHash !== undefined;
      if (!shouldCheckBinding) continue;
      const bindingCheck = checkStepBindingMatch(
        step,
        expectedBinding.expectedRevision,
        expectedBinding.expectedInputsHash,
        expectedBinding.constrained,
      );
      if (!bindingCheck.ok) {
        invalidatedAnyStep = true;
        step.status = "pending";
        delete step.receipt;
        delete step.receiptBinding;
        delete step.verifiedOutcome;
        delete step.output;
        delete step.completedAt;
        run.currentStepIndex = Math.min(run.currentStepIndex, stepIndex);
        if (run.status === "verified_done") {
          run.status = "queued";
          delete run.completedAt;
        }
        run.updatedAt = ctx.now().toISOString();
        await ctx.persist();
        items.push({
          entityType: "workflow_step",
          id: run.runId,
          stepIndex,
          previousStatus: "verified_done",
          finalStatus: "pending",
          action: "invalidated_stale_receipt",
          reason: bindingCheck.reason,
        });
      }
    }

    if (TERMINAL_RUN_STATUSES.has(run.status)) continue;

    if (run.status === "waiting_approval") {
      waitingApprovalIds.add(run.runId);
      continue;
    }

    let handledAnyStep = invalidatedAnyStep;
    let escalated = false;
    let blockedByLease = false;

    if (invalidatedAnyStep) {
      const leaseVerdict = await checkLeaseForReplay(
        leaseGuard,
        requireActiveLease,
        run.missionId,
        `run:${run.runId}:step:${run.currentStepIndex}`,
        buildDeterministicIdempotencyKeyImpl([
          run.runId,
          expectedBinding.expectedRevision ?? run.workflowRevision,
          expectedBinding.expectedInputsHash ?? run.inputsHash,
          run.currentStepIndex,
        ]),
      );
      if (leaseVerdict.allowed) {
        run.status = "queued";
        resumableRunIds.add(run.runId);
      } else {
        blockedByLease = true;
        items.push({
          entityType: "workflow_step",
          id: run.runId,
          stepIndex: run.currentStepIndex,
          previousStatus: run.status,
          finalStatus: run.status,
          action: "blocked_by_lease",
          reason: leaseVerdict.reason,
        });
      }
    }

    for (const stepIndex of stepIndices) {
      const step = run.stepStates[stepIndex];
      if (!step) continue;

      if (step.status === "in_flight_external" || step.status === "unknown_after_crash") {
        handledAnyStep = true;
        const prevStatus = step.status;
        // Persist `unknown_after_crash` durably BEFORE running the probe so crash provenance
        // is never lost even if probing itself is interrupted.
        step.status = "unknown_after_crash";
        run.status = "unknown_after_crash";
        run.updatedAt = ctx.now().toISOString();
        await ctx.persist();

        const effectKind = step.externalEffectKind ?? "external_action";
        const probeCtx: ExternalProbeContext = {
          entityType: "workflow_step",
          runId: run.runId,
          workflowId: run.workflowId,
          ...(step.workflowRevision ?? run.workflowRevision
            ? { workflowRevision: step.workflowRevision ?? run.workflowRevision }
            : {}),
          ...(step.inputsHash ?? run.inputsHash
            ? { inputsHash: step.inputsHash ?? run.inputsHash }
            : {}),
          stepIndex,
          ...(step.stepId ? { stepId: step.stepId } : {}),
          ...(run.jobId ? { jobId: run.jobId } : {}),
          ...(run.missionId ? { missionId: run.missionId } : {}),
          ...(run.taskId ? { taskId: run.taskId } : {}),
          idempotencyKey: step.idempotencyKey,
          effectKind,
          ...(step.externalEffectTarget !== undefined ? { target: step.externalEffectTarget } : {}),
          ...(step.probeSpec ? { probeSpec: step.probeSpec } : {}),
          ...(step.startedAt ? { startedAt: step.startedAt } : {}),
        };

        const probeRes = await runProbeSafely(
          ctx.probes,
          probeCtx,
          options.probes,
          options.fallbackProbe,
        );

        if (probeRes.verdict === "already_applied") {
          const bindingCheck = expectedBinding.constrained
            ? checkStepBindingMatch(
                step,
                expectedBinding.expectedRevision,
                expectedBinding.expectedInputsHash,
                false,
              )
            : ({ ok: true } as const);

          if (!bindingCheck.ok) {
            // Never promote an already-applied external probe from a different revision/inputs!
            const invalidatedAt = ctx.now().toISOString();
            step.status = "pending";
            delete step.receipt;
            delete step.receiptBinding;
            delete step.verifiedOutcome;
            delete step.crashRecoveryWarning;
            run.currentStepIndex = Math.min(run.currentStepIndex, stepIndex);
            run.status = "queued";
            run.updatedAt = invalidatedAt;
            delete run.crashRecoveryWarning;
            await ctx.persist();

            const leaseVerdict = await checkLeaseForReplay(
              leaseGuard,
              requireActiveLease,
              run.missionId,
              step.stepId ?? `step-${stepIndex}`,
              step.idempotencyKey,
            );
            if (leaseVerdict.allowed) {
              resumableRunIds.add(run.runId);
            } else {
              blockedByLease = true;
              items.push({
                entityType: "workflow_step",
                id: run.runId,
                stepIndex,
                previousStatus: prevStatus,
                finalStatus: "pending",
                action: "blocked_by_lease",
                reason: leaseVerdict.reason,
              });
            }

            items.push({
              entityType: "workflow_step",
              id: run.runId,
              stepIndex,
              previousStatus: prevStatus,
              intermediateStatus: "unknown_after_crash",
              finalStatus: "pending",
              probeVerdict: "already_applied",
              action: "invalidated_stale_receipt",
              reason: bindingCheck.reason,
            });
            continue;
          }

          const recoveredAt = ctx.now().toISOString();
          const boundRevision = step.workflowRevision ?? run.workflowRevision;
          const boundInputsHash = step.inputsHash ?? run.inputsHash;
          const recoveredBinding: ReceiptBinding | undefined =
            boundRevision !== undefined && boundInputsHash !== undefined
              ? {
                  workflowRevision: boundRevision,
                  inputsHash: boundInputsHash,
                  ...(step.stepId ? { stepId: step.stepId } : {}),
                  idempotencyKey: step.idempotencyKey,
                }
              : undefined;
          const outcome: VerifiedOutcome = {
            outcomeId: `out-${randomUUID().slice(0, 12)}`,
            kind: effectKind,
            status: "recovered_verified",
            summary:
              probeRes.outcomeSummary ??
              `Recovered already-applied external step ${step.stepId ?? `#${stepIndex}`} via probe without re-execution.`,
            ...(run.missionId ? { missionId: run.missionId } : {}),
            ...(run.taskId ? { taskId: run.taskId } : {}),
            ...(run.jobId ? { jobId: run.jobId } : {}),
            runId: run.runId,
            workflowId: run.workflowId,
            ...(boundRevision !== undefined ? { workflowRevision: boundRevision } : {}),
            ...(boundInputsHash !== undefined ? { inputsHash: boundInputsHash } : {}),
            ...(recoveredBinding ? { receiptBinding: structuredClone(recoveredBinding) } : {}),
            stepIndex,
            ...(step.stepId ? { stepId: step.stepId } : {}),
            idempotencyKey: step.idempotencyKey,
            externalEffectKind: effectKind,
            ...(step.externalEffectTarget !== undefined
              ? { externalEffectTarget: step.externalEffectTarget }
              : {}),
            ...(probeRes.receipt !== undefined
              ? { receipt: structuredClone(probeRes.receipt) }
              : {}),
            ...(probeRes.output !== undefined ? { output: probeRes.output } : {}),
            recoveredByProbe: true,
            verifiedAt: recoveredAt,
          };
          step.status = "verified_done";
          step.completedAt = recoveredAt;
          if (recoveredBinding) step.receiptBinding = structuredClone(recoveredBinding);
          if (probeRes.receipt !== undefined) step.receipt = structuredClone(probeRes.receipt);
          if (probeRes.output !== undefined) step.output = probeRes.output;
          step.verifiedOutcome = outcome;
          delete step.crashRecoveryWarning;

          run.currentStepIndex = Math.max(run.currentStepIndex, stepIndex + 1);
          if (run.currentStepIndex >= run.totalSteps) {
            run.status = "verified_done";
            run.completedAt = recoveredAt;
            recoveredVerifiedIds.add(run.runId);
          } else {
            run.status = "queued";
            if (!blockedByLease) resumableRunIds.add(run.runId);
          }
          run.updatedAt = recoveredAt;
          delete run.crashRecoveryWarning;

          const linkedJob = run.jobId ? snapshot.jobs[run.jobId] : undefined;
          if (linkedJob) {
            linkedJob.verifiedOutcomes.push(structuredClone(outcome));
            linkedJob.updatedAt = recoveredAt;
          }
          await ctx.persist();

          items.push({
            entityType: "workflow_step",
            id: run.runId,
            stepIndex,
            previousStatus: prevStatus,
            intermediateStatus: "unknown_after_crash",
            finalStatus: "verified_done",
            probeVerdict: "already_applied",
            action: "recovered_already_applied",
            reason: probeRes.reason,
            ...(probeRes.receipt !== undefined ? { receipt: structuredClone(probeRes.receipt) } : {}),
          });
        } else if (probeRes.verdict === "not_applied") {
          const leaseVerdict = await checkLeaseForReplay(
            leaseGuard,
            requireActiveLease,
            run.missionId,
            step.stepId ?? `step-${stepIndex}`,
            step.idempotencyKey,
          );
          const checkedAt = ctx.now().toISOString();
          step.status = "pending";
          delete step.crashRecoveryWarning;
          run.currentStepIndex = Math.min(run.currentStepIndex, stepIndex);
          run.status = "queued";
          run.updatedAt = checkedAt;
          delete run.crashRecoveryWarning;
          await ctx.persist();

          if (!leaseVerdict.allowed) {
            blockedByLease = true;
            resumableRunIds.delete(run.runId);
            items.push({
              entityType: "workflow_step",
              id: run.runId,
              stepIndex,
              previousStatus: prevStatus,
              intermediateStatus: "unknown_after_crash",
              finalStatus: "pending",
              probeVerdict: "not_applied",
              action: "blocked_by_lease",
              reason: leaseVerdict.reason,
            });
          } else {
            resumableRunIds.add(run.runId);
            items.push({
              entityType: "workflow_step",
              id: run.runId,
              stepIndex,
              previousStatus: prevStatus,
              intermediateStatus: "unknown_after_crash",
              finalStatus: "pending",
              probeVerdict: "not_applied",
              action: "scheduled_safe_retry",
              reason: probeRes.reason,
            });
          }
        } else {
          const escalatedAt = ctx.now().toISOString();
          const warning = buildCrashWarning({
            entityLabel: `workflow "${run.workflowId}" step ${step.stepId ?? `#${stepIndex}`}`,
            effectKind,
            target: step.externalEffectTarget,
            idempotencyKey: step.idempotencyKey,
            reason: probeRes.reason,
          });
          step.status = "waiting_approval";
          step.crashRecoveryWarning = warning;
          run.currentStepIndex = stepIndex;
          run.status = "waiting_approval";
          run.crashRecoveryWarning = warning;
          run.updatedAt = escalatedAt;
          waitingApprovalIds.add(run.runId);
          escalated = true;
          await ctx.persist();

          items.push({
            entityType: "workflow_step",
            id: run.runId,
            stepIndex,
            previousStatus: prevStatus,
            intermediateStatus: "unknown_after_crash",
            finalStatus: "waiting_approval",
            probeVerdict: "indeterminate",
            action: "escalated_waiting_approval",
            reason: probeRes.reason,
            warning,
          });
        }
        continue;
      }

      if (step.status === "running") {
        handledAnyStep = true;
        const leaseVerdict = await checkLeaseForReplay(
          leaseGuard,
          requireActiveLease,
          run.missionId,
          step.stepId ?? `step-${stepIndex}`,
          step.idempotencyKey,
        );
        const resumedAt = ctx.now().toISOString();
        step.status = "pending";
        run.currentStepIndex = Math.min(run.currentStepIndex, stepIndex);
        if (!escalated) {
          run.status = "queued";
          if (leaseVerdict.allowed && !blockedByLease) {
            resumableRunIds.add(run.runId);
          } else if (!leaseVerdict.allowed) {
            blockedByLease = true;
            resumableRunIds.delete(run.runId);
          }
        }
        run.updatedAt = resumedAt;
        await ctx.persist();

        items.push({
          entityType: "workflow_step",
          id: run.runId,
          stepIndex,
          previousStatus: "running",
          finalStatus: "pending",
          action: leaseVerdict.allowed ? "resumed_from_checkpoint" : "blocked_by_lease",
          reason: leaseVerdict.allowed
            ? `Pure/idempotent step ${step.stepId ?? `#${stepIndex}`} reset to resume cleanly from durable checkpoint.`
            : leaseVerdict.reason,
        });
      }
    }

    if (!handledAnyStep && (run.status === "running" || run.status === "queued")) {
      // Crashed cleanly between steps (e.g. after Step 1 verified_done, before Step 2 started).
      const prevRunStatus = run.status;
      if (run.currentStepIndex >= run.totalSteps) {
        run.status = "verified_done";
        run.completedAt = ctx.now().toISOString();
        run.updatedAt = run.completedAt;
        recoveredVerifiedIds.add(run.runId);
        await ctx.persist();
      } else {
        const leaseVerdict = await checkLeaseForReplay(
          leaseGuard,
          requireActiveLease,
          run.missionId,
          `step-${run.currentStepIndex}`,
          buildDeterministicIdempotencyKeyImpl([run.runId, run.workflowId, run.currentStepIndex]),
        );
        run.status = "queued";
        run.updatedAt = ctx.now().toISOString();
        if (leaseVerdict.allowed) {
          resumableRunIds.add(run.runId);
        }
        await ctx.persist();
        if (!leaseVerdict.allowed) {
          items.push({
            entityType: "workflow_step",
            id: run.runId,
            stepIndex: run.currentStepIndex,
            previousStatus: prevRunStatus,
            finalStatus: "queued",
            action: "blocked_by_lease",
            reason: leaseVerdict.reason,
          });
        } else if (prevRunStatus === "running") {
          items.push({
            entityType: "workflow_step",
            id: run.runId,
            stepIndex: run.currentStepIndex,
            previousStatus: "running",
            finalStatus: "queued",
            action: "resumed_from_checkpoint",
            reason: `Workflow "${run.workflowId}" resumed cleanly at step ${run.currentStepIndex}/${run.totalSteps}.`,
          });
        }
      }
    }
  }

  // Phase 2: Reconcile queued jobs.
  for (const job of Object.values(snapshot.jobs)) {
    if (jobFilter && !jobFilter.has(job.jobId)) continue;
    if (TERMINAL_JOB_STATUSES.has(job.status)) continue;

    if (job.queueState === "paused") {
      // User-paused jobs remain paused until resumed.
      continue;
    }

    if (job.status === "waiting_approval") {
      waitingApprovalIds.add(job.jobId);
      continue;
    }

    // If this job is backed by a reconciled workflow run, sync its status with that run.
    const linkedRun = job.workflowRunId ? snapshot.runs[job.workflowRunId] : undefined;
    if (linkedRun && job.status === "running") {
      const syncedAt = ctx.now().toISOString();
      if (linkedRun.status === "verified_done") {
        job.status = "verified_done";
        job.finishedAt = syncedAt;
        job.updatedAt = syncedAt;
        delete job.crashRecoveryWarning;
        recoveredVerifiedIds.add(job.jobId);
        await ctx.persist();
        items.push({
          entityType: "job",
          id: job.jobId,
          previousStatus: "running",
          finalStatus: "verified_done",
          action: "recovered_already_applied",
          reason: `Linked workflow run "${linkedRun.runId}" completed via crash-recovery probe.`,
        });
        continue;
      }
      if (linkedRun.status === "waiting_approval") {
        job.status = "waiting_approval";
        job.crashRecoveryWarning = linkedRun.crashRecoveryWarning;
        job.note = linkedRun.crashRecoveryWarning;
        job.updatedAt = syncedAt;
        waitingApprovalIds.add(job.jobId);
        await ctx.persist();
        items.push({
          entityType: "job",
          id: job.jobId,
          previousStatus: "running",
          intermediateStatus: "unknown_after_crash",
          finalStatus: "waiting_approval",
          probeVerdict: "indeterminate",
          action: "escalated_waiting_approval",
          reason: linkedRun.crashRecoveryWarning ?? "Linked workflow step requires crash-recovery approval.",
          warning: linkedRun.crashRecoveryWarning,
        });
        continue;
      }
    }

    if (job.status === "in_flight_external" || job.status === "unknown_after_crash") {
      const prevStatus = job.status;
      job.status = "unknown_after_crash";
      job.updatedAt = ctx.now().toISOString();
      await ctx.persist();

      const effectKind = job.externalEffectKind ?? job.kind;
      const probeCtx: ExternalProbeContext = {
        entityType: "job",
        jobId: job.jobId,
        ...(job.missionId ? { missionId: job.missionId } : {}),
        ...(job.taskId ? { taskId: job.taskId } : {}),
        ...(job.workflowId ? { workflowId: job.workflowId } : {}),
        ...(job.workflowRunId ? { runId: job.workflowRunId } : {}),
        idempotencyKey: job.idempotencyKey,
        effectKind,
        ...(job.externalEffectTarget !== undefined ? { target: job.externalEffectTarget } : {}),
        ...(job.probeSpec ? { probeSpec: job.probeSpec } : {}),
        ...(job.startedAt ? { startedAt: job.startedAt } : {}),
      };

      const probeRes = await runProbeSafely(
        ctx.probes,
        probeCtx,
        options.probes,
        options.fallbackProbe,
      );

      if (probeRes.verdict === "already_applied") {
        const recoveredAt = ctx.now().toISOString();
        const outcome: VerifiedOutcome = {
          outcomeId: `out-${randomUUID().slice(0, 12)}`,
          kind: effectKind,
          status: "recovered_verified",
          summary:
            probeRes.outcomeSummary ??
            `Recovered already-applied external job "${job.jobId}" via probe without re-execution.`,
          ...(job.missionId ? { missionId: job.missionId } : {}),
          ...(job.taskId ? { taskId: job.taskId } : {}),
          jobId: job.jobId,
          ...(job.workflowId ? { workflowId: job.workflowId } : {}),
          idempotencyKey: job.idempotencyKey,
          externalEffectKind: effectKind,
          ...(job.externalEffectTarget !== undefined
            ? { externalEffectTarget: job.externalEffectTarget }
            : {}),
          ...(probeRes.receipt !== undefined
            ? { receipt: structuredClone(probeRes.receipt) }
            : {}),
          ...(probeRes.output !== undefined ? { output: probeRes.output } : {}),
          recoveredByProbe: true,
          verifiedAt: recoveredAt,
        };
        job.verifiedOutcomes.push(outcome);
        job.status = "verified_done";
        job.finishedAt = recoveredAt;
        job.updatedAt = recoveredAt;
        if (probeRes.output !== undefined) job.output = probeRes.output;
        delete job.crashRecoveryWarning;
        delete job.note;
        recoveredVerifiedIds.add(job.jobId);
        await ctx.persist();

        items.push({
          entityType: "job",
          id: job.jobId,
          previousStatus: prevStatus,
          intermediateStatus: "unknown_after_crash",
          finalStatus: "verified_done",
          probeVerdict: "already_applied",
          action: "recovered_already_applied",
          reason: probeRes.reason,
          ...(probeRes.receipt !== undefined ? { receipt: structuredClone(probeRes.receipt) } : {}),
        });
      } else if (probeRes.verdict === "not_applied") {
        const leaseVerdict = await checkLeaseForReplay(
          leaseGuard,
          requireActiveLease,
          job.missionId,
          `job:${job.jobId}`,
          job.idempotencyKey,
        );
        job.status = "queued";
        job.updatedAt = ctx.now().toISOString();
        delete job.crashRecoveryWarning;
        delete job.note;
        if (leaseVerdict.allowed) {
          resumableJobIds.add(job.jobId);
        }
        await ctx.persist();

        items.push({
          entityType: "job",
          id: job.jobId,
          previousStatus: prevStatus,
          intermediateStatus: "unknown_after_crash",
          finalStatus: "queued",
          probeVerdict: "not_applied",
          action: leaseVerdict.allowed ? "scheduled_safe_retry" : "blocked_by_lease",
          reason: leaseVerdict.allowed ? probeRes.reason : leaseVerdict.reason,
        });
      } else {
        const warning = buildCrashWarning({
          entityLabel: `job "${job.jobId}" (${job.title ?? job.kind})`,
          effectKind,
          target: job.externalEffectTarget,
          idempotencyKey: job.idempotencyKey,
          reason: probeRes.reason,
        });
        job.status = "waiting_approval";
        job.crashRecoveryWarning = warning;
        job.note = warning;
        job.updatedAt = ctx.now().toISOString();
        waitingApprovalIds.add(job.jobId);
        await ctx.persist();

        items.push({
          entityType: "job",
          id: job.jobId,
          previousStatus: prevStatus,
          intermediateStatus: "unknown_after_crash",
          finalStatus: "waiting_approval",
          probeVerdict: "indeterminate",
          action: "escalated_waiting_approval",
          reason: probeRes.reason,
          warning,
        });
      }
      continue;
    }

    if (job.status === "running") {
      if (job.idempotent === false) {
        // Non-idempotent running job without a completed checkpoint: never blindly retry.
        const warning = buildCrashWarning({
          entityLabel: `non-idempotent job "${job.jobId}" (${job.title ?? job.kind})`,
          effectKind: job.kind,
          idempotencyKey: job.idempotencyKey,
          reason: "Job was running when the process stopped and is marked non-idempotent.",
        });
        job.status = "waiting_approval";
        job.crashRecoveryWarning = warning;
        job.note = warning;
        job.updatedAt = ctx.now().toISOString();
        waitingApprovalIds.add(job.jobId);
        await ctx.persist();

        items.push({
          entityType: "job",
          id: job.jobId,
          previousStatus: "running",
          intermediateStatus: "unknown_after_crash",
          finalStatus: "waiting_approval",
          probeVerdict: "indeterminate",
          action: "escalated_waiting_approval",
          reason: "Non-idempotent job interrupted while running; waiting for explicit user approval.",
          warning,
        });
        continue;
      }
      const leaseVerdict = await checkLeaseForReplay(
        leaseGuard,
        requireActiveLease,
        job.missionId,
        `job:${job.jobId}`,
        job.idempotencyKey,
      );
      job.status = "queued";
      job.updatedAt = ctx.now().toISOString();
      if (leaseVerdict.allowed) {
        resumableJobIds.add(job.jobId);
      }
      await ctx.persist();

      items.push({
        entityType: "job",
        id: job.jobId,
        previousStatus: "running",
        finalStatus: "queued",
        action: leaseVerdict.allowed ? "resumed_from_checkpoint" : "blocked_by_lease",
        reason: leaseVerdict.allowed
          ? `Resumed idempotent job "${job.jobId}" cleanly from durable queue checkpoint.`
          : leaseVerdict.reason,
      });
      continue;
    }

    if (job.status === "queued") {
      const leaseVerdict = await checkLeaseForReplay(
        leaseGuard,
        requireActiveLease,
        job.missionId,
        `job:${job.jobId}`,
        job.idempotencyKey,
      );
      if (leaseVerdict.allowed) {
        resumableJobIds.add(job.jobId);
      } else {
        items.push({
          entityType: "job",
          id: job.jobId,
          previousStatus: "queued",
          finalStatus: "queued",
          action: "blocked_by_lease",
          reason: leaseVerdict.reason,
        });
      }
    }
  }

  return {
    reconciledAt: nowIso,
    items,
    resumableRunIds: [...resumableRunIds],
    resumableJobIds: [...resumableJobIds],
    waitingApprovalIds: [...waitingApprovalIds],
    recoveredVerifiedIds: [...recoveredVerifiedIds],
  };
}

import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { z } from "zod";
import type { AstraDaemon } from "../../daemon/runtime.ts";
import { lazySchema } from "../../shared/lazySchema.ts";
import {
  AgentQueueManager,
  setDefaultWorkspaceWorkflowRuntime,
  type QueuedTaskWords,
} from "../agentQueueCore.ts";
import type { DataRoutingPolicy } from "../dataRoutingPolicy.ts";
import {
  DurableExecutionStore,
  SEALED_DURABLE_EXECUTION_FILE,
  setDefaultDurableExecutionStore,
} from "../durableCheckpoints.ts";
import type { ExclusionPolicy } from "../exclusionPolicy.ts";
import {
  IsolatedWorkspaceManager,
  WorkspaceInputEventSchema,
  WorkspaceMountSpecSchema,
} from "../isolatedWorkspace.ts";
import type { ModelCallGate } from "../modelCallGate.ts";
import { SealedDocument } from "../sealedFile.ts";
import { carryOnRunAfterRestart } from "../turnBudget.ts";
import {
  detectUiSelectorDrift,
  proposeMemoryRepairPatch,
  type ObservedUiElement,
} from "../vigilEfsmRepair.ts";
import {
  WorkflowRecorder,
  type RecordStepInput,
  type StartRecordingOptions,
} from "../workflowRecorder.ts";
import type { WorkflowRunner } from "../workflowRunner.ts";
import { WORKER_COPIES_SEALED_FILE } from "../worktreeNotes.ts";
import {
  buildDaemonInteractiveApproveRepair,
  buildDaemonInteractiveApproveStep,
  buildDaemonPolicyContext,
  createDaemonBoundedRepairModel,
  createDaemonGuiStateObserver,
  principalContextStore,
  recordExternalStepIn,
} from "./daemonHelpers.ts";
import { approveStepForKeys, isStepApprovalKey } from "./stepPlanning.ts";
import type {
  RepairApprovalFn,
  RepairModelFn,
  StepApprovalFn,
  WorkflowRunCheckpoint,
  WorkflowRunnerOptions,
  WorkflowStepExecutor,
} from "./types.ts";

export interface WorkspaceWorkflowSubsystemDeps {
  workspaces?: IsolatedWorkspaceManager;
  agentQueue?: AgentQueueManager;
  recorder?: WorkflowRecorder;
  runner?: WorkflowRunner;
  durableStore?: DurableExecutionStore;
  stepExecutor?: WorkflowStepExecutor;
  approveStep?: StepApprovalFn;
  repairModel?: RepairModelFn;
  approveRepair?: RepairApprovalFn;
  observeGuiState?: WorkflowRunnerOptions["observeGuiState"];
  modelCallGate?: ModelCallGate;
  dataRoutingPolicy?: DataRoutingPolicy;
  exclusionPolicy?: ExclusionPolicy;
  isSessionLocalOnly?: () => boolean;
}

export interface WorkflowSubsystemFactories {
  readonly createRunner: (options: WorkflowRunnerOptions) => WorkflowRunner;
  readonly createStepExecutor: (daemon: AstraDaemon) => WorkflowStepExecutor;
}

const ObservedUiElementParamSchema = lazySchema(() => z.object({
  role: z.string().min(1).max(64),
  name: z.string().min(1).max(256),
  text: z.string().max(512).optional(),
  ariaLabel: z.string().max(256).optional(),
  testId: z.string().max(128).optional(),
  automationId: z.string().max(128).optional(),
  window: z.string().max(256).optional(),
  app: z.string().max(128).optional(),
  nearbyLandmarks: z.array(z.string().min(1).max(128)).max(16).optional(),
}));

const MemoryRepairProbeParamSchema = lazySchema(() => z.object({
  workflowId: z.string().min(1).max(128).optional(),
  id: z.string().min(1).max(128).optional(),
  stepId: z.string().min(1).max(128).optional(),
  stepIndex: z.number().int().min(0).max(256).optional(),
  observedElements: z.array(ObservedUiElementParamSchema).max(128),
  minConfidence: z.number().min(0.3).max(0.99).optional(),
}));

const IdParamSchema = lazySchema(() => z.object({ id: z.string().min(1) }));
/** A run id a caller may choose for `workflow.run`, to cancel it by. */
const RUN_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const WorkflowIdParamSchema = lazySchema(() => z.object({
  workflowId: z.string().min(1).optional(),
  id: z.string().min(1).optional(),
}));
const WorkspaceCreateParamsSchema = lazySchema(() => z.object({
  id: z.string().min(1).optional(),
  name: z.string().min(1).optional(),
  backend: z.string().min(1).optional(),
  width: z.number().finite().optional(),
  height: z.number().finite().optional(),
  mounts: z.array(z.union([z.string().min(1), WorkspaceMountSpecSchema])).optional(),
  appCommand: z.string().min(1).optional(),
  appArgs: z.array(z.string()).optional(),
}));

function requireStringId(params: Record<string, unknown>): string {
  const raw = params["id"] ?? params["workflowId"];
  if (typeof raw !== "string" || !raw.trim()) {
    throw new Error("Missing required id parameter.");
  }
  return raw.trim();
}

export function registerWorkspaceWorkflowSubsystemWithFactories(
  daemon: AstraDaemon,
  deps: WorkspaceWorkflowSubsystemDeps,
  factories: WorkflowSubsystemFactories,
): void {
  let workspaces = deps.workspaces ?? null;
  let agentQueue = deps.agentQueue ?? null;
  let recorder = deps.recorder ?? null;
  let runner = deps.runner ?? null;
  let durableStore = deps.durableStore ?? null;

  const buildApproveStepForIds = (
    approvedStepIds?: readonly string[],
    override?: StepApprovalFn,
  ): StepApprovalFn => {
    const fallback = override ?? deps.approveStep ?? buildDaemonInteractiveApproveStep(daemon);
    if (!approvedStepIds || approvedStepIds.length === 0) {
      return fallback;
    }
    // Only keys count here: a bare id must be bound to the step's content first
    // (`bindStepApprovals`), when the approval is given rather than when the step runs.
    return approveStepForKeys(approvedStepIds.filter(isStepApprovalKey), fallback);
  };

  // Runs started directly (the workflow.run RPC, Run in Mission Control), so a cancel can
  // stop them. A queued job's run is stopped through the queue instead.
  const directRuns = new Map<string, { workflowId: string; controller: AbortController }>();
  const startDirectRun = (
    workflowId: string,
    requestedId: string | undefined,
    callerSignal?: AbortSignal,
  ): { runId: string; signal: AbortSignal; done: () => void } => {
    const runId = requestedId ?? `run-${randomUUID().slice(0, 12)}`;
    if (directRuns.has(runId)) throw new Error(`A run "${runId}" is already going.`);
    const controller = new AbortController();
    // The caller went away (the CLI was stopped, the app closed): nobody waits for the run.
    const callerGone = (): void => {
      const raw: unknown = callerSignal?.reason;
      controller.abort(raw instanceof Error ? raw : new Error("Cancelled: the caller went away."));
    };
    if (callerSignal?.aborted) callerGone();
    else callerSignal?.addEventListener("abort", callerGone, { once: true });
    directRuns.set(runId, { workflowId, controller });
    return {
      runId,
      signal: controller.signal,
      done: () => {
        callerSignal?.removeEventListener("abort", callerGone);
        directRuns.delete(runId);
      },
    };
  };
  /** Cancels every direct run with this run id, or of this workflow. */
  const cancelDirectRuns = (id: string): { cancelled: string[] } => {
    const cancelled: string[] = [];
    for (const [runId, run] of directRuns) {
      if (runId !== id && run.workflowId !== id) continue;
      if (run.controller.signal.aborted) continue;
      run.controller.abort(new Error("Cancelled."));
      cancelled.push(runId);
    }
    return { cancelled };
  };

  let worktreeNotes: SealedDocument | null = null;

  const ensureReady = (ctx?: { dataDir: string; workspaceDir: string }) => {
    const dataDir = ctx?.dataDir ?? daemon.getDataDir();
    const workspaceDir = ctx?.workspaceDir ?? daemon.getWorkspaceDir();
    const encryptedStore = daemon.getEncryptedStore();
    if (!workspaces) {
      workspaces = new IsolatedWorkspaceManager({
        // Working folders are ordinary files other programs open, so they cannot be sealed:
        // they live outside the data folder and go when the workspace or the daemon stops.
        // Pending unmerged git worktrees live in the dedicated persistent worktrees folder
        // outside `dataDir` and outside per-instance transient folders so normal shutdowns keep them.
        runtimeDir: daemon.getWorkspacesRuntimeDir(),
        worktreesDir: daemon.getWorktreesRuntimeDir(),
        workspaceDir,
        dataDir,
        preservePendingWorktreesOnDispose: true,
        worktreeNotes: () => {
          const store = daemon.getEncryptedStore();
          if (store === null) return null;
          worktreeNotes ??= new SealedDocument(
            join(dataDir, "worker-copies.json"),
            store,
            WORKER_COPIES_SEALED_FILE,
          );
          return worktreeNotes;
        },
      });
    }
    if (!durableStore && encryptedStore) {
      durableStore = new DurableExecutionStore({
        statePath: join(dataDir, "durable-execution.json"),
        encryptedStore,
        sealedName: SEALED_DURABLE_EXECUTION_FILE,
        leaseGuard: () => daemon.getActiveMissionLeaseManager(),
        multiPcRequireLease: () => daemon.getConfigStore().value.wave2.lanPeers.length > 0,
      });
    }
    // Recorded workflows and the key their exports are signed with are sealed with the rest
    // of her. Without her key (her data is locked) there is nothing to seal them with, and
    // they are neither read nor run.
    if ((!recorder || !runner) && !encryptedStore) {
      throw new Error("Her data is locked, so recorded workflows cannot be read or run.");
    }
    if (!recorder) {
      recorder = new WorkflowRecorder({ dataDir, encryptedStore });
    }
    if (!runner) {
      const routingPolicy = deps.dataRoutingPolicy ?? daemon.getDataRoutingPolicy() ?? undefined;
      const exclPolicy =
        deps.exclusionPolicy ?? daemon.getMemoryStore()?.getExclusionPolicy() ?? undefined;
      runner = factories.createRunner({
        dataDir,
        encryptedStore,
        workspaceDir,
        recorder,
        ...(durableStore ? { durableStore } : {}),
        ...(deps.modelCallGate ? { modelCallGate: deps.modelCallGate } : {}),
        ...(routingPolicy ? { dataRoutingPolicy: routingPolicy } : {}),
        ...(exclPolicy ? { exclusionPolicy: exclPolicy } : {}),
        ...(deps.isSessionLocalOnly ? { isSessionLocalOnly: deps.isSessionLocalOnly } : {}),
        observeGuiState: deps.observeGuiState ?? createDaemonGuiStateObserver(daemon),
        repairModel: deps.repairModel ?? createDaemonBoundedRepairModel(daemon),
        approveRepair: deps.approveRepair ?? buildDaemonInteractiveApproveRepair(daemon),
        policyContext: () => buildDaemonPolicyContext(daemon),
        platformAdapter: daemon.getPlatformAdapter() ?? undefined,
        semanticResolver: daemon.getSemanticResolver() ?? undefined,
        stepExecutor: deps.stepExecutor ?? factories.createStepExecutor(daemon),
        approveStep: deps.approveStep ?? buildDaemonInteractiveApproveStep(daemon),
        recordExternalStep: (record) => recordExternalStepIn(daemon, record),
      });
    }
    if (!agentQueue) {
      const boundRunner = runner;
      agentQueue = new AgentQueueManager({
        maxConcurrency: 3,
        workspaceManager: workspaces,
        ...(durableStore ? { durableStore } : {}),
        recoverRunner: (record) => {
          if (record.workflowId) {
            const wfId = record.workflowId;
            const wfParams =
              typeof record.payload?.["params"] === "object" &&
              record.payload["params"] !== null &&
              !Array.isArray(record.payload["params"])
                ? (record.payload["params"] as Record<string, unknown>)
                : {};
            const dryRun = record.payload?.["dryRun"] === true;
            const approvedStepIds = Array.isArray(record.payload?.["approvedStepIds"])
              ? record.payload["approvedStepIds"].filter(
                  (x): x is string => typeof x === "string",
                )
              : undefined;
            const principal =
              typeof record.payload?.["principal"] === "string"
                ? record.payload["principal"]
                : undefined;
            const wfRunId = record.workflowRunId ?? `wfrun-${record.jobId}`;
            return async ({ signal, noteOutsideText }) => {
              if (signal.aborted || daemon.getConfigStore().value.handsOff) {
                throw new Error("Queue job paused/aborted by hands-off or cancellation.");
              }
              const res = await principalContextStore.run({ principal }, () =>
                boundRunner.execute(wfId, wfParams, {
                  runId: wfRunId,
                  jobId: record.jobId,
                  unattended: true,
                  ...(record.missionId ? { missionId: record.missionId } : {}),
                  ...(record.taskId ? { taskId: record.taskId } : {}),
                  dryRun,
                  approveStep: buildApproveStepForIds(approvedStepIds),
                  signal,
                  onOutsideText: noteOutsideText,
                }),
              );
              if (!res.ok) {
                throw new Error(res.reason ?? `Workflow "${wfId}" failed.`);
              }
              return res;
            };
          }
          const taskStr =
            typeof record.payload?.["task"] === "string" && record.payload["task"].trim()
              ? record.payload["task"].trim()
              : undefined;
          if (taskStr) {
            // His only when the daemon marked it so as it was queued: an unmarked record (queued
            // by anyone else, or before the mark existed) vouches for nothing.
            const words: QueuedTaskWords =
              record.payload?.["taskBy"] === "owner" ? "his" : "not-his";
            return async ({ job, signal, noteOutsideText }) =>
              daemon.runQueuedTask(taskStr, signal, job.id, noteOutsideText, words);
          }
          // A job "carry on" started kept its task in memory only: it fails rather than hang.
          return carryOnRunAfterRestart(record.payload);
        },
      });
    }
    if (durableStore) {
      const queue = agentQueue;
      durableStore.stopRun = ({ runId, jobId }) => {
        cancelDirectRuns(runId);
        // A job that has ended meanwhile can't be cancelled, and need not be.
        if (jobId) void queue.cancel(jobId).catch(() => undefined);
      };
    }
    daemon.setWorkspaceWorkflowHandles({ workspaces, agentQueue, recorder, runner });
    return { workspaces, agentQueue, recorder, runner, durableStore };
  };

  daemon.registerSubsystem("workspace-workflow", {
    start: async (ctx) => {
      const ready = ensureReady(ctx);
      if (ready.durableStore) {
        setDefaultDurableExecutionStore(ready.durableStore);
        await ready.agentQueue.recover();
      }
      setDefaultWorkspaceWorkflowRuntime({
        workspaces: ready.workspaces,
        agentQueue: ready.agentQueue,
        workflows: {
          list: async () =>
            (await ready.recorder.list()).map((w) => ({
              id: w.id,
              slug: w.slug,
              name: w.name,
              version: w.version,
              status: w.status,
              mode: w.mode,
              stepCount: w.steps.length,
              updatedAt: w.updatedAt,
            })),
          listSync: () =>
            ready.recorder.listSync().map((w) => ({
              id: w.id,
              slug: w.slug,
              name: w.name,
              version: w.version,
              status: w.status,
              mode: w.mode,
              stepCount: w.steps.length,
              updatedAt: w.updatedAt,
            })),
          run: async (workflowId, params, options) => {
            // Bare ids not bound earlier (by bindStepApprovals) are bound to what the steps
            // hold now, which is what this run executes.
            const approvals = options?.approvedStepIds
              ? await ready.runner.bindStepApprovals(
                  workflowId,
                  params ?? {},
                  options.approvedStepIds,
                )
              : undefined;
            // A run its caller cannot stop itself (Run in Mission Control) can be cancelled.
            const direct = options?.signal ? null : startDirectRun(workflowId, undefined);
            try {
              const res = await ready.runner.execute(workflowId, params ?? {}, {
                ...(options?.dryRun !== undefined ? { dryRun: options.dryRun } : {}),
                ...(options?.signal ? { signal: options.signal } : {}),
                ...(direct ? { signal: direct.signal } : {}),
                ...(options?.startAtStep !== undefined ? { startAtStep: options.startAtStep } : {}),
                ...(options?.resumeFrom ? { resumeFrom: options.resumeFrom } : {}),
                ...(options?.onCheckpoint ? { onCheckpoint: options.onCheckpoint } : {}),
                ...(options?.onStepComplete ? { onStepComplete: options.onStepComplete } : {}),
                ...(options?.onOutsideText ? { onOutsideText: options.onOutsideText } : {}),
                approveStep: buildApproveStepForIds(
                  approvals,
                  options?.approveStep as StepApprovalFn | undefined,
                ),
              });
              return direct ? { ...res, runId: direct.runId } : res;
            } finally {
              direct?.done();
            }
          },
          cancel: async (id) => cancelDirectRuns(id),
          bindStepApprovals: (workflowId, params, approvals) =>
            ready.runner.bindStepApprovals(workflowId, params ?? {}, approvals),
          ratifyWorkflow: (workflowId) => ready.runner.ratifyWorkflow(workflowId),
          removeWorkflow: (workflowId) => ready.runner.removeWorkflow(workflowId),
          diff: (workflowId, fromVersion, toVersion) =>
            ready.runner.diff(workflowId, fromVersion, toVersion),
          exportWorkflow: (workflowId) => ready.runner.exportWorkflow(workflowId),
          importWorkflow: (rawOrPath) => ready.runner.importWorkflow(rawOrPath),
        },
        runTask: (task, signal, jobId, onOutsideText, words) =>
          daemon.runQueuedTask(task, signal, jobId, onOutsideText, words),
      });
    },
    stop: async () => {
      setDefaultWorkspaceWorkflowRuntime(null);
      setDefaultDurableExecutionStore(null);
      daemon.setWorkspaceWorkflowHandles(null);
      await agentQueue?.dispose();
      await durableStore?.flush();
      await workspaces?.dispose();
    },
    health: async () => {
      const wsCount = workspaces ? (await workspaces.list()).length : 0;
      const jobs = agentQueue ? await agentQueue.list() : [];
      return {
        ok: true,
        detail: `workspaces=${wsCount}, queue=${jobs.length}`,
      };
    },
    rpcHandlers: {
      "workspace.list": async () => {
        const { workspaces: ws } = ensureReady();
        return { workspaces: await ws.list() };
      },
      // Whether a workspace can be had on this computer, and if not, why and what to install.
      "workspace.availability": async () => {
        const { workspaces: ws } = ensureReady();
        return ws.availability();
      },
      "workspace.backends": async () => {
        const { workspaces: ws } = ensureReady();
        const agentWs = daemon.getWindowsAgentPlatformStatus().agentWorkspace;
        return ws.crossOsBackendsSummary(agentWs);
      },
      "workspace.create": async (params) => {
        const { workspaces: ws } = ensureReady();
        const parsed = WorkspaceCreateParamsSchema.parse(params ?? {});
        return ws.create(parsed);
      },
      "workspace.watch": async (params) => {
        const { workspaces: ws } = ensureReady();
        const { id } = IdParamSchema.parse(params);
        return ws.watch(id);
      },
      "workspace.takeover": async (params) => {
        const { workspaces: ws } = ensureReady();
        const { id } = IdParamSchema.parse(params);
        return ws.takeover(id);
      },
      "workspace.handback": async (params) => {
        const { workspaces: ws } = ensureReady();
        const { id } = IdParamSchema.parse(params);
        return ws.handback(id);
      },
      "workspace.frame": async (params) => {
        const { workspaces: ws } = ensureReady();
        const { id } = IdParamSchema.parse(params);
        return ws.captureFrame(id);
      },
      "workspace.input": async (params) => {
        const { workspaces: ws } = ensureReady();
        const id = requireStringId(params);
        const parsedEvent = WorkspaceInputEventSchema.parse(params["event"]);
        if (parsedEvent.source === "agent") {
          throw new Error('workspace.input RPC does not allow source "agent".');
        }
        await ws.sendInput(id, { ...parsedEvent, source: "user" });
        return { ok: true };
      },
      "workspace.stop": async (params) => {
        const { workspaces: ws } = ensureReady();
        const { id } = IdParamSchema.parse(params);
        return ws.stop(id);
      },
      "queue.list": async () => {
        const { agentQueue: q } = ensureReady();
        return { jobs: await q.list() };
      },
      "queue.enqueue": async (params, rpcCtx) => {
        const { agentQueue: q, runner: r } = ensureReady();
        const workflowId =
          typeof params["workflowId"] === "string" && params["workflowId"].trim()
            ? params["workflowId"].trim()
            : undefined;
        const taskStr =
          typeof params["task"] === "string" && params["task"].trim()
            ? params["task"].trim()
            : undefined;
        const wfParams =
          typeof params["params"] === "object" && params["params"] !== null && !Array.isArray(params["params"])
            ? (params["params"] as Record<string, unknown>)
            : {};
        const dryRun = params["dryRun"] === true;
        const rawApprovals = Array.isArray(params["approvedStepIds"])
          ? params["approvedStepIds"].filter((x): x is string => typeof x === "string")
          : undefined;
        // Bound now, to what the steps hold when the job is queued: the job may run much
        // later, and an edit made meanwhile must not ride on this approval.
        const approvedStepIds =
          workflowId && rawApprovals
            ? await r.bindStepApprovals(workflowId, wfParams, rawApprovals)
            : undefined;
        const principal = rpcCtx?.principal;
        // A chat task is his only from the person who owns this daemon (the brain holds the
        // principal the local socket stamps on each of its requests), and never when she ran the
        // command herself: `notHis` can only lower trust, so any caller may send it.
        const typedByOwner =
          !workflowId &&
          taskStr !== undefined &&
          principal !== undefined &&
          principal === daemon.getBrain()?.getPrincipal() &&
          params["notHis"] !== true;

        // Where an earlier run of this job got to, with what it had read: a resume after a
        // pause or a takeover carries on from the next step, judged as the unbroken run.
        const requestedJobId =
          typeof params["id"] === "string" && params["id"].trim()
            ? params["id"].trim()
            : `job-${randomUUID().slice(0, 8)}`;
        const workflowRunId = workflowId ? `wfrun-${requestedJobId}` : undefined;
        let checkpoint: WorkflowRunCheckpoint | undefined;
        const run = workflowId
          ? async ({
              job,
              signal,
              noteOutsideText,
            }: {
              job: { id: string };
              signal: AbortSignal;
              noteOutsideText: () => void;
            }) => {
              if (signal.aborted || daemon.getConfigStore().value.handsOff) {
                throw new Error("Queue job paused/aborted by hands-off or cancellation.");
              }
              const res = await principalContextStore.run({ principal }, () =>
                r.execute(workflowId, wfParams, {
                  ...(workflowRunId ? { runId: workflowRunId } : {}),
                  jobId: job.id,
                  unattended: true,
                  dryRun,
                  approveStep: buildApproveStepForIds(approvedStepIds),
                  signal,
                  onOutsideText: noteOutsideText,
                  ...(checkpoint ? { resumeFrom: checkpoint } : {}),
                  onCheckpoint: (saved) => {
                    checkpoint = saved;
                  },
                }),
              );
              if (!res.ok) {
                throw new Error(res.reason ?? `Workflow "${workflowId}" failed.`);
              }
              return res;
            }
          : taskStr
            ? async ({
                job,
                signal,
                noteOutsideText,
              }: {
                job: { id: string };
                signal: AbortSignal;
                noteOutsideText: () => void;
              }) =>
                daemon.runQueuedTask(
                  taskStr,
                  signal,
                  job.id,
                  noteOutsideText,
                  typedByOwner ? "his" : "not-his",
                )
            : undefined;

        return q.enqueue({
          id: requestedJobId,
          title: String(params["title"] ?? ""),
          ...(taskStr ? { task: taskStr } : {}),
          ...(typeof params["priority"] === "number" ? { priority: params["priority"] } : {}),
          ...(typeof params["workspaceId"] === "string"
            ? { workspaceId: params["workspaceId"] }
            : {}),
          ...(workflowId ? { workflowId } : {}),
          ...(workflowRunId ? { workflowRunId } : {}),
          payload: {
            title: String(params["title"] ?? ""),
            ...(taskStr ? { task: taskStr } : {}),
            ...(workflowId ? { workflowId, params: wfParams, dryRun } : {}),
            ...(approvedStepIds ? { approvedStepIds } : {}),
            ...(principal ? { principal } : {}),
            // Written here only: a restart reads it to know the job is still his.
            ...(typedByOwner ? { taskBy: "owner" } : {}),
          },
          ...(params["requiresApproval"] === true ? { requiresApproval: true } : {}),
          ...(typeof params["timeoutMs"] === "number" ? { timeoutMs: params["timeoutMs"] } : {}),
          // A chat task cannot carry on from where it was stopped: running it again repeats it.
          ...(!workflowId && taskStr ? { idempotent: false } : {}),
          ...(run ? { run } : {}),
        });
      },
      "queue.pause": async (params) => {
        const { agentQueue: q } = ensureReady();
        const { id } = IdParamSchema.parse(params);
        return q.pause(id);
      },
      "queue.resume": async (params) => {
        const { agentQueue: q } = ensureReady();
        const { id } = IdParamSchema.parse(params);
        return q.resume(id);
      },
      "queue.cancel": async (params) => {
        const { agentQueue: q } = ensureReady();
        const { id } = IdParamSchema.parse(params);
        return q.cancel(id);
      },
      "workflow.list": async () => {
        const { recorder: rec } = ensureReady();
        return { workflows: await rec.list() };
      },
      "workflow.recordStart": async (params) => {
        const { recorder: rec } = ensureReady();
        await rec.startRecording(params as StartRecordingOptions);
        return { ok: true };
      },
      "workflow.recordStep": async (params) => {
        const { recorder: rec } = ensureReady();
        await rec.recordStep(params as RecordStepInput);
        return { ok: true };
      },
      "workflow.recordStop": async () => {
        const { recorder: rec } = ensureReady();
        const spec = await rec.stopRecording();
        await rec.save(spec);
        return spec;
      },
      "workflow.run": async (params, rpcCtx) => {
        const { runner: r } = ensureReady();
        const parsed = WorkflowIdParamSchema.parse(params);
        const wfId = parsed.workflowId ?? parsed.id;
        if (!wfId) throw new Error("Missing workflowId.");
        const wfParams =
          typeof params["params"] === "object" && params["params"] !== null && !Array.isArray(params["params"])
            ? (params["params"] as Record<string, unknown>)
            : {};
        const dryRun = params["dryRun"] === true;
        const rawApprovals = Array.isArray(params["approvedStepIds"])
          ? params["approvedStepIds"].filter((x): x is string => typeof x === "string")
          : undefined;
        const approvedStepIds = rawApprovals
          ? await r.bindStepApprovals(wfId, wfParams, rawApprovals)
          : undefined;
        const requestedId =
          typeof params["runId"] === "string" && params["runId"].trim()
            ? params["runId"].trim()
            : undefined;
        if (requestedId !== undefined && !RUN_ID_RE.test(requestedId)) {
          throw new Error(`Invalid runId "${requestedId}".`);
        }
        // `workflow.cancel` with this run's id (or the workflow's) stops it, and so does the
        // caller going away; the step running then is stopped too, not only the steps after.
        const direct = startDirectRun(wfId, requestedId, rpcCtx?.signal);
        try {
          rpcCtx?.emitEvent("workflow.run.started", { runId: direct.runId, workflowId: wfId });
          const res = await principalContextStore.run({ principal: rpcCtx?.principal }, () =>
            r.execute(wfId, wfParams, {
              runId: direct.runId,
              dryRun,
              approveStep: buildApproveStepForIds(approvedStepIds),
              signal: direct.signal,
            }),
          );
          return { ...res, runId: direct.runId };
        } finally {
          direct.done();
        }
      },
      "workflow.cancel": async (params) => {
        ensureReady();
        const raw = params["runId"] ?? params["id"] ?? params["workflowId"];
        if (typeof raw !== "string" || !raw.trim()) {
          throw new Error("Missing run or workflow id.");
        }
        return cancelDirectRuns(raw.trim());
      },
      "workflow.preview": async (params, rpcCtx) => {
        const { runner: r } = ensureReady();
        const parsed = WorkflowIdParamSchema.parse(params);
        const wfId = parsed.workflowId ?? parsed.id;
        if (!wfId) throw new Error("Missing workflowId.");
        const wfParams =
          typeof params["params"] === "object" &&
          params["params"] !== null &&
          !Array.isArray(params["params"])
            ? (params["params"] as Record<string, unknown>)
            : {};
        return principalContextStore.run({ principal: rpcCtx?.principal }, () =>
          r.preview(wfId, wfParams),
        );
      },
      "workflow.remove": async (params) => {
        const { runner: r } = ensureReady();
        const wfId = requireStringId(params);
        return { removed: await r.removeWorkflow(wfId) };
      },
      "workflow.ratify": async (params) => {
        const { runner: r } = ensureReady();
        const parsed = WorkflowIdParamSchema.parse(params);
        const wfId = parsed.workflowId ?? parsed.id;
        if (!wfId) throw new Error("Missing workflowId.");
        return r.ratifyWorkflow(wfId);
      },
      "workflow.diff": async (params) => {
        const { runner: r } = ensureReady();
        const wfId = requireStringId(params);
        const fromVersion = Number(params["fromVersion"] ?? 1);
        const toVersion = Number(params["toVersion"] ?? 2);
        return r.diff(wfId, fromVersion, toVersion);
      },
      "workflow.export": async (params) => {
        const { runner: r } = ensureReady();
        const wfId = requireStringId(params);
        const outPath = typeof params["outputPath"] === "string" ? params["outputPath"] : undefined;
        const bundleJson = await r.exportWorkflow(wfId, outPath);
        return { workflowId: wfId, bundleJson, bundle: JSON.parse(bundleJson) as unknown };
      },
      "workflow.import": async (params) => {
        const { runner: r } = ensureReady();
        const rawOrPath = String(params["rawOrPath"] ?? params["bundle"] ?? params["path"] ?? "");
        if (!rawOrPath.trim()) throw new Error("Missing workflow bundle or path.");
        return r.importWorkflow(rawOrPath);
      },
      "workflow.vigil.inspect": async (params) => {
        const { recorder: rec, runner: r } = ensureReady();
        const parsed = WorkflowIdParamSchema.parse(params);
        const wfId = parsed.workflowId ?? parsed.id;
        if (!wfId) throw new Error("Missing workflowId.");
        const wf = await rec.load(wfId);
        if (!wf) throw new Error(`Unknown workflow "${wfId}".`);
        return { efsm: r.inspectVigilEfsm(wf) };
      },
      "workflow.memoryRepair.probe": async (params) => {
        const { recorder: rec } = ensureReady();
        const parsed = MemoryRepairProbeParamSchema.parse(params);
        const wfId = parsed.workflowId ?? parsed.id;
        if (!wfId) throw new Error("Missing workflowId.");
        const wf = await rec.load(wfId);
        if (!wf) throw new Error(`Unknown workflow "${wfId}".`);
        const step =
          parsed.stepId !== undefined
            ? wf.steps.find((s) => s.id === parsed.stepId)
            : parsed.stepIndex !== undefined
              ? wf.steps[parsed.stepIndex]
              : wf.steps[0];
        if (!step) {
          throw new Error(`Step not found on workflow "${wfId}".`);
        }
        const elements: ObservedUiElement[] = parsed.observedElements.map((el) => ({
          role: el.role,
          name: el.name,
          ...(el.text !== undefined ? { text: el.text } : {}),
          ...(el.ariaLabel !== undefined ? { ariaLabel: el.ariaLabel } : {}),
          ...(el.testId !== undefined ? { testId: el.testId } : {}),
          ...(el.automationId !== undefined ? { automationId: el.automationId } : {}),
          ...(el.window !== undefined ? { window: el.window } : {}),
          ...(el.app !== undefined ? { app: el.app } : {}),
          ...(el.nearbyLandmarks !== undefined ? { nearbyLandmarks: el.nearbyLandmarks } : {}),
        }));
        const drift = detectUiSelectorDrift(step, elements);
        const proposal = proposeMemoryRepairPatch(step, elements, {
          ...(parsed.minConfidence !== undefined ? { minConfidence: parsed.minConfidence } : {}),
        });
        return {
          workflowId: wf.id,
          stepId: step.id,
          drift,
          proposal,
        };
      },
    },
  });
}

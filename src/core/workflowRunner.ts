import { rmdir } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { AstraDaemon } from "../daemon/runtime.ts";
import type { ActionOutcome } from "./actionLog.ts";
import { createTools, pluginExecutorKey, type ToolHost } from "./agentTools.ts";
import type { DataRoutingPolicy } from "./dataRoutingPolicy.ts";
import { createDesktopTools } from "./desktopTools.ts";
import {
  DurableExecutionStore,
  getResumableCheckpoints,
  listVerifiedOutcomes,
  type ExternalStateProbe,
  type ReconcileAfterRestartOptions,
  type ReconciliationReport,
  type ResumableCheckpointSummary,
  type VerifiedOutcome,
} from "./durableCheckpoints.ts";
import type { EncryptedStore } from "./encryptedStore.ts";
import type { ExclusionPolicy } from "./exclusionPolicy.ts";
import type { Fleet } from "./fleet.ts";
import { createFleetTools } from "./fleetTools.ts";
import { createHandsTools } from "./handsTools.ts";
import { searchEverywhere } from "./knowledge.ts";
import { createKnowledgeTools } from "./knowledgeTools.ts";
import type { ModelCallGate } from "./modelCallGate.ts";
import { createOrchestrationTools } from "./orchestrationTools.ts";
import { deckLogFile, herPrivateDirs } from "./paths.ts";
import { noteToolSequence, type PolicyContext } from "./permissions.ts";
import { createPhoneTools } from "./phoneTools.ts";
import { resolvePluginTool } from "./pluginSdk.ts";
import type { VisualCaptureTarget } from "./riskRules.ts";
import { createRlmPythonReplTools } from "./rlmPythonRepl.ts";
import { sameOriginRedirectsOnly } from "./sameOriginFetch.ts";
import { createShipTools } from "./shipTools.ts";
import { diffWorkflows, type WorkflowDiffResult } from "./textDiff.ts";
import {
  extractEfsmFromWorkflow,
  type VigilEfsmModel,
} from "./vigilEfsmRepair.ts";
import { readWebPage } from "./web.ts";
import { WorkflowRecorder, type WorkflowSpec } from "./workflowRecorder.ts";
import {
  exportWorkflowBundle,
  importWorkflowBundle,
  ratifyWorkflowSpec,
  type BundlePortabilityContext,
} from "./workflowRunner/bundlePortability.ts";
import {
  substituteTemplateString,
  validateWorkflowParams,
} from "./workflowRunner/bundleSanitization.ts";
import { enforceBlockCriticalSequenceGuard } from "./workflowRunner/checkEvaluator.ts";
import { compileWorkflowSpecToCtlNodes as compileWorkflowSpecToCtlNodesImpl } from "./workflowRunner/ctlCompiler.ts";
import {
  askDaemonUserAboutStep,
  buildDaemonInteractiveApproveRepair as buildDaemonInteractiveApproveRepairImpl,
  buildDaemonPolicyContext,
  createDaemonBoundedRepairModel as createDaemonBoundedRepairModelImpl,
  createDaemonGuiStateObserver as createDaemonGuiStateObserverImpl,
  DAEMON_STEP_FAILED_RE,
  putStepToUser,
  recordExternalStepIn,
} from "./workflowRunner/daemonHelpers.ts";
import {
  registerWorkspaceWorkflowSubsystemWithFactories,
  type WorkspaceWorkflowSubsystemDeps,
} from "./workflowRunner/daemonSubsystem.ts";
import {
  executeWorkflowRun,
  type WorkflowRunExecutionContext,
} from "./workflowRunner/runWorkflow.ts";
import { gateWorkflowStep } from "./workflowRunner/stepExecution.ts";
import {
  approveStepForKeys,
  describeStepSubject,
  describeWorkflowInvocation,
  invocationCallKey,
  isStepApprovalKey,
  planWorkflowStepInvocation,
  renderStepPlan,
  workflowStepApprovalKey,
} from "./workflowRunner/stepPlanning.ts";
import {
  AstraWorkflowBundleSchema,
  signingKeyDocument,
  stoppedReason,
  WORKFLOW_SIGNING_KEY_FILE,
  WorkflowSigningKeyUnreadableError,
  type ApprovedStepInvocation,
  type AstraWorkflowBundle,
  type ExecuteWorkflowOptions,
  type ExternalStepEffectDescriptor,
  type ExternalStepRecord,
  type RepairApprovalFn,
  type RepairContext,
  type RepairModelFn,
  type StepApprovalContext,
  type StepApprovalFn,
  type WorkflowCheckDeps,
  type WorkflowExecutionResult,
  type WorkflowRunCheckpoint,
  type WorkflowRunnerOptions,
  type WorkflowStepExecutionResult,
  type WorkflowStepExecutor,
  type WorkflowStepInvocation,
  type WorkflowStepPreview,
  type WorkflowWindowInfo,
} from "./workflowRunner/types.ts";

export const buildDaemonInteractiveApproveRepair = buildDaemonInteractiveApproveRepairImpl;
export const compileWorkflowSpecToCtlNodes = compileWorkflowSpecToCtlNodesImpl;
export const createDaemonBoundedRepairModel = createDaemonBoundedRepairModelImpl;
export const createDaemonGuiStateObserver = createDaemonGuiStateObserverImpl;

export {
  approveStepForKeys,
  AstraWorkflowBundleSchema,
  DAEMON_STEP_FAILED_RE,
  describeWorkflowInvocation,
  enforceBlockCriticalSequenceGuard,
  getResumableCheckpoints,
  isStepApprovalKey,
  listVerifiedOutcomes,
  planWorkflowStepInvocation,
  WORKFLOW_SIGNING_KEY_FILE,
  WorkflowSigningKeyUnreadableError,
  workflowStepApprovalKey,
};
export type {
  ApprovedStepInvocation,
  AstraWorkflowBundle,
  ExecuteWorkflowOptions,
  ExternalStepEffectDescriptor,
  ExternalStepRecord,
  RepairApprovalFn,
  RepairContext,
  RepairModelFn,
  StepApprovalContext,
  StepApprovalFn,
  WorkflowCheckDeps,
  WorkflowExecutionResult,
  WorkflowRunCheckpoint,
  WorkflowRunnerOptions,
  WorkflowStepExecutionResult,
  WorkflowStepExecutor,
  WorkflowStepInvocation,
  WorkflowStepPreview,
  WorkflowWindowInfo,
  WorkspaceWorkflowSubsystemDeps,
};

/**
 * Seals what an older version left readable in `workflows/` (each recorded workflow and the
 * key exports are signed with), deletes the readable files and removes the folder. Her daemon
 * does this at every start, so that nothing readable waits there for the day workflows are
 * next used.
 */
export async function sealLegacyWorkflowFiles(dataDir: string, enc: EncryptedStore): Promise<void> {
  new WorkflowRecorder({ dataDir, encryptedStore: enc }).moveInLegacySync();
  await signingKeyDocument(dataDir, enc).read();
  await rmdir(join(dataDir, "workflows")).catch(() => undefined);
}

export class WorkflowRunner {
  private readonly dataDir?: string;
  private readonly encryptedStore: EncryptedStore | null;
  private readonly workspaceDir: string;
  private readonly recorder: WorkflowRecorder;
  private readonly checkDeps: WorkflowCheckDeps;
  private readonly policyContext: () => PolicyContext;
  private readonly stepExecutor: WorkflowStepExecutor;
  private readonly approveStep?: StepApprovalFn;
  private readonly recordExternalStep?: (record: ExternalStepRecord) => void;
  private readonly repairModel?: RepairModelFn;
  private readonly approveRepair?: RepairApprovalFn;
  private readonly endpointUrl?: string;
  private readonly apiKey?: string;
  private readonly model: string;
  private readonly maxRepairAttempts: number;
  private readonly modelCallGate?: ModelCallGate;
  private readonly dataRoutingPolicy?: DataRoutingPolicy;
  private readonly exclusionPolicy?: ExclusionPolicy;
  private readonly isSessionLocalOnly?: () => boolean;
  private readonly home: string;
  private readonly userName?: string;
  private readonly trustedPublicKeysPem?: readonly string[];
  private signingKeyPair?: { publicKeyPem: string; privateKeyPem: string };
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => Date;
  private readonly durableStore: DurableExecutionStore | null;
  private readonly observeGuiState?: WorkflowRunnerOptions["observeGuiState"];
  private readonly enableVigilEfsm: boolean;
  /** Imports take turns, so two at once cannot both find a slug free and both keep it. */
  private importChain: Promise<unknown> = Promise.resolve();

  constructor(options: WorkflowRunnerOptions = {}) {
    this.dataDir = options.dataDir;
    this.encryptedStore = options.encryptedStore ?? null;
    this.workspaceDir = options.workspaceDir ?? process.cwd();
    this.home = options.home ?? homedir();
    this.userName = options.userName;
    this.modelCallGate = options.modelCallGate;
    this.dataRoutingPolicy = options.dataRoutingPolicy;
    this.exclusionPolicy = options.exclusionPolicy;
    this.isSessionLocalOnly = options.isSessionLocalOnly;
    this.recorder =
      options.recorder ??
      new WorkflowRecorder({
        dataDir: options.dataDir,
        now: options.now,
        encryptedStore: this.encryptedStore,
      });
    this.checkDeps = {
      ...(options.semanticResolver ? { semanticResolver: options.semanticResolver } : {}),
      ...(options.platformAdapter ? { platformAdapter: options.platformAdapter } : {}),
      ...(options.mcpBridge ? { mcpBridge: options.mcpBridge } : {}),
      ...(options.editorLsp ? { editorLsp: options.editorLsp } : {}),
      ...(options.browserDom ? { browserDom: options.browserDom } : {}),
      ...(options.pipeWire ? { pipeWire: options.pipeWire } : {}),
      ...(options.getWindows ? { getWindows: options.getWindows } : {}),
      ...(options.checkSelector ? { checkSelector: options.checkSelector } : {}),
      ...(options.accessibilityControls ? { accessibilityControls: options.accessibilityControls } : {}),
      ...(options.screenshotInspect ? { screenshotInspect: options.screenshotInspect } : {}),
      ...(options.evaluateCustomCheck ? { evaluateCustomCheck: options.evaluateCustomCheck } : {}),
    };
    this.policyContext =
      options.policyContext ??
      (() => ({
        workspace: this.workspaceDir,
        home: homedir(),
        ...(this.dataDir ? { privateDirs: herPrivateDirs(this.dataDir, this.workspaceDir) } : {}),
        windows: async () => {
          if (this.checkDeps.getWindows) {
            const list = await this.checkDeps.getWindows();
            return list.map((w, idx) => ({
              id: w.id ?? `win-${idx}`,
              app: w.app ?? "workflow",
              title: w.title,
              active: w.active ?? idx === 0,
              minimized: w.minimized ?? false,
              pid: w.pid ?? 0,
              fullScreen: false,
              dialog: false,
              x: 0,
              y: 0,
              width: 800,
              height: 600,
            }));
          }
          if (this.checkDeps.platformAdapter) {
            const layout = await this.checkDeps.platformAdapter.windowManager.layout();
            return layout.windows;
          }
          return [
            {
              id: "workflow-default-window",
              app: "workflow",
              title: "Workflow Target",
              active: true,
              minimized: false,
              pid: 0,
              fullScreen: false,
              dialog: false,
              x: 0,
              y: 0,
              width: 800,
              height: 600,
            },
          ];
        },
      }));
    this.stepExecutor =
      options.stepExecutor ??
      (async ({ step, renderedArgs, dryRun }) => ({
        ok: true,
        output: JSON.stringify({
          stepId: step.id,
          tier: step.tier,
          tool: step.tool ?? step.action ?? "step",
          args: renderedArgs,
          dryRun,
        }),
      }));
    this.approveStep = options.approveStep;
    this.recordExternalStep = options.recordExternalStep;
    this.repairModel = options.repairModel;
    this.approveRepair = options.approveRepair;
    this.endpointUrl = options.endpointUrl;
    this.apiKey = options.apiKey;
    this.model = options.model ?? "qwen3.5-9b";
    this.maxRepairAttempts = Math.min(3, Math.max(1, options.maxRepairAttempts ?? 2));
    this.trustedPublicKeysPem = options.trustedPublicKeysPem;
    this.signingKeyPair = options.signingKeyPair;
    this.fetchImpl = sameOriginRedirectsOnly(options.fetchImpl ?? fetch);
    this.now = options.now ?? (() => new Date());
    this.observeGuiState = options.observeGuiState;
    this.enableVigilEfsm = options.enableVigilEfsm ?? true;
    if (options.durableStore) {
      this.durableStore = options.durableStore;
      if (options.externalProbes) {
        for (const [kind, probe] of Object.entries(options.externalProbes)) {
          this.durableStore.registerProbe(kind, probe);
        }
      }
    } else if (options.checkpointStatePath) {
      this.durableStore = new DurableExecutionStore({
        statePath: options.checkpointStatePath,
        encryptedStore: this.encryptedStore,
        now: this.now,
        probes: options.externalProbes,
      });
    } else {
      this.durableStore = null;
    }
  }

  private runExecutionContext(): WorkflowRunExecutionContext {
    return {
      dataDir: this.dataDir,
      workspaceDir: this.workspaceDir,
      recorder: this.recorder,
      checkDeps: this.checkDeps,
      policyContext: this.policyContext,
      stepExecutor: this.stepExecutor,
      approveStep: this.approveStep,
      approveRepair: this.approveRepair,
      recordExternalStep: this.recordExternalStep,
      durableStore: this.durableStore,
      repairModel: this.repairModel,
      endpointUrl: this.endpointUrl,
      apiKey: this.apiKey,
      model: this.model,
      maxRepairAttempts: this.maxRepairAttempts,
      modelCallGate: this.modelCallGate,
      dataRoutingPolicy: this.dataRoutingPolicy,
      exclusionPolicy: this.exclusionPolicy,
      isSessionLocalOnly: this.isSessionLocalOnly,
      home: this.home,
      userName: this.userName,
      fetchImpl: this.fetchImpl,
      now: this.now,
      observeGuiState: this.observeGuiState,
      enableVigilEfsm: this.enableVigilEfsm,
    };
  }

  private portabilityContext(): BundlePortabilityContext {
    return {
      dataDir: this.dataDir,
      encryptedStore: this.encryptedStore,
      workspaceDir: this.workspaceDir,
      recorder: this.recorder,
      trustedPublicKeysPem: this.trustedPublicKeysPem,
      getSigningKeyPair: () => this.signingKeyPair,
      setSigningKeyPair: (pair) => {
        this.signingKeyPair = pair;
      },
      now: this.now,
      enqueueImport: <T>(task: () => Promise<T>): Promise<T> => {
        const next = this.importChain.then(task);
        this.importChain = next.catch(() => undefined);
        return next;
      },
    };
  }

  getDurableStore(): DurableExecutionStore | null {
    return this.durableStore;
  }

  registerExternalProbe(kind: string, probe: ExternalStateProbe): void {
    this.durableStore?.registerProbe(kind, probe);
  }

  /** Extracts the zero-overhead H2.1b Vigil EFSM automaton for a workflow without running it. */
  inspectVigilEfsm(workflow: WorkflowSpec): VigilEfsmModel {
    return extractEfsmFromWorkflow(workflow);
  }

  async reconcileAfterRestart(
    options?: ReconcileAfterRestartOptions,
  ): Promise<ReconciliationReport> {
    if (!this.durableStore) {
      return {
        reconciledAt: this.now().toISOString(),
        items: [],
        resumableRunIds: [],
        resumableJobIds: [],
        waitingApprovalIds: [],
        recoveredVerifiedIds: [],
      };
    }
    return this.durableStore.reconcileAfterRestart(options);
  }

  listVerifiedOutcomes(missionId?: string): VerifiedOutcome[] {
    return this.durableStore ? this.durableStore.listVerifiedOutcomes(missionId) : [];
  }

  getResumableCheckpoints(): ResumableCheckpointSummary[] {
    return this.durableStore ? this.durableStore.getResumableCheckpoints() : [];
  }

  /**
   * Binds step approvals to what each step holds now. A preview key is kept as it is. A bare
   * step id that names exactly one step becomes that step's key for its current content and
   * these parameters, so an approval given now does not cover the step once it is edited,
   * re-recorded or repaired. An id that names no step, or several, approves nothing.
   * Call this when the approval is given (a queued job runs later), not when the step runs.
   */
  async bindStepApprovals(
    workflowId: string,
    params: Readonly<Record<string, unknown>>,
    approvals: readonly string[],
  ): Promise<string[]> {
    const keys = new Set(approvals.filter(isStepApprovalKey));
    const bare = new Set(approvals.filter((a) => !isStepApprovalKey(a)));
    if (bare.size === 0) return [...keys];
    const workflow = await this.recorder.load(workflowId);
    if (!workflow) return [...keys];
    validateWorkflowParams(workflow, params);
    for (const id of bare) {
      const indexes = workflow.steps.flatMap((s, i) => (s.id === id ? [i] : []));
      const index = indexes[0];
      const step = index === undefined ? undefined : workflow.steps[index];
      if (indexes.length !== 1 || index === undefined || !step) continue;
      try {
        const { subject } = renderStepPlan(workflow.id, step, params);
        if (subject) keys.add(workflowStepApprovalKey(workflow.id, index, step.id, subject));
      } catch {
        // A step that cannot be rendered with these parameters is not approved.
      }
    }
    return [...keys];
  }

  /**
   * Shows, for every step of a workflow with these parameters, exactly what it would run and
   * whether it needs approval, with the key that approves that step and only that content.
   * Nothing is run and nobody is asked.
   */
  async preview(
    workflowId: string,
    params: Readonly<Record<string, unknown>> = {},
    options: Pick<ExecuteWorkflowOptions, "policyContext"> = {},
  ): Promise<{ workflowId: string; version: number; steps: WorkflowStepPreview[] }> {
    const workflow = await this.recorder.load(workflowId);
    if (!workflow) throw new Error(`Unknown workflow "${workflowId}".`);
    return this.previewSpec(workflow, params, options);
  }

  /**
   * The same preview for a spec that is not saved yet, in any status, so a task can be shown
   * to the user (and approved by its keys) before anything is written to disk. Nothing is
   * run and nobody is asked.
   */
  async previewSpec(
    workflow: WorkflowSpec,
    params: Readonly<Record<string, unknown>> = {},
    options: Pick<ExecuteWorkflowOptions, "policyContext"> = {},
  ): Promise<{ workflowId: string; version: number; steps: WorkflowStepPreview[] }> {
    validateWorkflowParams(workflow, params);
    const origPolicyContext = options.policyContext;
    // Nothing is run and nobody is asked in previewSpec: never burn approvalBudget escalations.
    const previewOptions: Pick<ExecuteWorkflowOptions, "policyContext"> = origPolicyContext
      ? {
          policyContext:
            typeof origPolicyContext === "function"
              ? () => ({ ...origPolicyContext(), previewOnly: true })
              : { ...origPolicyContext, previewOnly: true },
        }
      : {};
    const steps: WorkflowStepPreview[] = [];
    const gateCtx = {
      policyContext: this.policyContext,
      workspaceDir: this.workspaceDir,
    };
    for (let idx = 0; idx < workflow.steps.length; idx += 1) {
      const step = workflow.steps[idx];
      if (!step) continue;
      try {
        const gate = await gateWorkflowStep(gateCtx, workflow, step, params, previewOptions);
        if (!gate.ok) {
          steps.push({ index: idx, stepId: step.id, ok: false, reason: gate.reason });
          continue;
        }
        steps.push({
          index: idx,
          stepId: step.id,
          ok: true,
          ...(gate.invocation ? { invocation: gate.invocation } : {}),
          exactAction: describeStepSubject(gate.subject),
          decision: gate.asks.length > 0 ? "ask" : "allow",
          ...(gate.asks.some((v) => v.decision === "ask" && v.sensitive === true)
            ? { sensitive: true }
            : {}),
          approvalKey: workflowStepApprovalKey(workflow.id, idx, step.id, gate.subject),
        });
      } catch (err) {
        steps.push({
          index: idx,
          stepId: step.id,
          ok: false,
          reason: err instanceof Error ? err.message : String(err),
        });
      }
    }
    return { workflowId: workflow.id, version: workflow.version, steps };
  }

  /** Deletes a saved workflow; false when there is no workflow with that id. */
  async removeWorkflow(workflowId: string): Promise<boolean> {
    return this.recorder.delete(workflowId);
  }

  async getWorkflow(workflowId: string): Promise<WorkflowSpec | null> {
    return this.recorder.load(workflowId);
  }

  async execute(
    workflowOrId: WorkflowSpec | Record<string, unknown> | string,
    params: Readonly<Record<string, unknown>> = {},
    options: ExecuteWorkflowOptions = {},
  ): Promise<WorkflowExecutionResult> {
    return executeWorkflowRun(this.runExecutionContext(), workflowOrId, params, options);
  }

  async diff(
    workflowId: string,
    fromVersion: number,
    toVersion: number,
  ): Promise<WorkflowDiffResult> {
    const workflow = await this.recorder.load(workflowId);
    if (!workflow) {
      throw new Error(`Unknown workflow "${workflowId}".`);
    }
    const revA = workflow.revisions.find((r) => r.version === fromVersion);
    const revB = workflow.revisions.find((r) => r.version === toVersion);
    if (!revA || !revB) {
      throw new Error(
        `Missing revision(s) for workflow "${workflowId}": requested v${fromVersion} -> v${toVersion}.`,
      );
    }
    return diffWorkflows(revA, revB);
  }

  async exportWorkflow(workflowId: string, outputPath?: string): Promise<string> {
    return exportWorkflowBundle(this.portabilityContext(), workflowId, outputPath);
  }

  async importWorkflow(rawOrPath: string): Promise<WorkflowSpec> {
    return importWorkflowBundle(this.portabilityContext(), rawOrPath);
  }

  async ratifyWorkflow(workflowId: string): Promise<WorkflowSpec> {
    return ratifyWorkflowSpec(this.portabilityContext(), workflowId);
  }
}

/**
 * Builds a real `WorkflowStepExecutor` backed by live `AstraDaemon` tools,
 * `McpHub`, `PluginRegistry`/`PluginExecutors`, `CausalDryRunner`, `SnapshotUndoManager`,
 * `CostAuditLog`, and `ActionLog`.
 *
 * It runs exactly the invocation the runner judged (`ctx.invocation`), never a merge of it
 * with anything else. Its tools still pass through their own permission gate: a question
 * that gate asks is answered yes without showing it only when it is the very call the user
 * already approved, worded the same way (same target, same text). Any other question is
 * put to the user for real, and refused when there is nobody to ask.
 */
export function createDaemonWorkflowStepExecutor(daemon: AstraDaemon): WorkflowStepExecutor {
  return async ({
    workflow,
    step,
    renderedArgs,
    params,
    dryRun,
    policyContext,
    onOutsideText,
    onVisualTaint,
    stepIndex = 0,
    invocation: plannedInvocation,
    approved,
    signal,
  }) => {
    let localOutsideText = false;
    let localVisualTaint: VisualCaptureTarget | null = null;
    const policy = (): PolicyContext => {
      const planned = policyContext ?? buildDaemonPolicyContext(daemon);
      // Read live: he may have taken his mouse back after the step was planned (while it waited
      // for his yes, say).
      const base =
        daemon.isPointerTakenOver?.() === true && planned.pointerTakenOver !== true
          ? { ...planned, pointerTakenOver: true }
          : planned;
      const withText =
        localOutsideText && !base.readOutsideText ? { ...base, readOutsideText: true } : base;
      return localVisualTaint && !withText.visualTaint
        ? {
            ...withText,
            readOutsideText: true,
            visualTaint: true,
            visualTaintSource: localVisualTaint.app ?? localVisualTaint.source,
          }
        : withText;
    };
    // Latches this step's policy and tells the run (a queued job, or her conversation).
    const noteOutsideText = (): void => {
      localOutsideText = true;
      onOutsideText?.();
    };
    // The same for a picture of the screen taken by one of this step's tools.
    const noteVisualTaint = (seen: VisualCaptureTarget): void => {
      localVisualTaint ??= seen;
      onVisualTaint?.(seen);
    };

    let invocation = plannedInvocation;
    if (!invocation) {
      const plan = planWorkflowStepInvocation(
        workflow.id,
        step,
        renderedArgs,
        step.action ? substituteTemplateString(step.action, step.id, params) : undefined,
        step.command ? substituteTemplateString(step.command, step.id, params) : undefined,
      );
      if (!plan.ok) {
        return { ok: false, error: plan.reason };
      }
      invocation = plan.invocation;
    }
    if (signal?.aborted) {
      return { ok: false, error: stoppedReason(signal) };
    }
    const toolName = invocation.tool;
    const toolInput = invocation.input;

    // Every MCP and plugin call is written to her action record, as her tools' calls are.
    const record = (outcome: ActionOutcome, asked: boolean, extra: { dryRun?: true } = {}) =>
      recordExternalStepIn(daemon, { tool: toolName, input: toolInput, outcome, asked, ...extra });

    if (toolName.startsWith("mcp:")) {
      const mcpHub = daemon.getMcpHub();
      if (!mcpHub) {
        record("failed", approved !== undefined);
        return { ok: false, error: `MCP hub unavailable for step tool "${toolName}".` };
      }
      if (dryRun) {
        record("done", approved !== undefined, { dryRun: true });
        return {
          ok: true,
          output: `[DRY-RUN] Simulated MCP tool ${toolName} (${JSON.stringify(toolInput)}) — zero external side effects.`,
        };
      }
      // The server's own question is skipped only for the very call the user approved for
      // this step (a step approval for the run, or the question the runner asked). Any other
      // call gets that question, as it does in her conversation: put to the user now, or
      // refused when there is nobody to ask.
      const approvedHere =
        approved !== undefined &&
        invocationCallKey(approved.invocation.tool, approved.invocation.input) ===
          invocationCallKey(toolName, toolInput);
      // Whether a person saw this call's question (the runner's, or the server's put now).
      let asked = approvedHere;
      let nobodyToAsk = false;
      try {
        const res = await mcpHub.callPrefixedTool(toolName, toolInput, {
          policyContext: policy(),
          ...(approvedHere
            ? { callerApproved: true }
            : {
                confirm: async (reason: string, sensitive: boolean) => {
                  if (policy().away === true) {
                    nobodyToAsk = true;
                    return false;
                  }
                  const answer = await putStepToUser(daemon, {
                    workflow,
                    step,
                    stepIndex,
                    title: `Workflow step "${step.id}": run ${toolName}`,
                    command: describeWorkflowInvocation({ tool: toolName, input: toolInput }),
                    reason: `${reason}\nThis was not part of what you approved for this step.`,
                    sensitive,
                    ...(signal ? { signal } : {}),
                  });
                  if (answer === "nobody") nobodyToAsk = true;
                  else asked = true;
                  return answer === "yes";
                },
              }),
          // A pause or cancel gives the call up: the server is told, and nothing waits for it.
          ...(signal ? { signal } : {}),
        });
        const text =
          typeof res.content === "string" ? res.content : JSON.stringify(res.content ?? res);
        record(res.isError ? "failed" : "done", asked);
        return res.isError ? { ok: false, error: text } : { ok: true, output: text };
      } catch (error) {
        if (signal?.aborted) {
          record("cancelled", asked);
          return { ok: false, error: stoppedReason(signal) };
        }
        const message = error instanceof Error ? error.message : String(error);
        // A no is the step not done, as for her other tools, not a broken run.
        if (message.startsWith("Permission denied for MCP tool")) {
          record(nobodyToAsk ? "refused" : "declined", asked);
          return { ok: false, error: `Refused: ${message}` };
        }
        // Stopped by a rule before anything was sent (a pin that changed, a scope, a sequence).
        record(/^(?:Refused|Blocked)\b/.test(message) ? "refused" : "failed", asked);
        throw error;
      } finally {
        // An external MCP server's answer or error is outside text, as it is in chat.
        noteOutsideText();
      }
    }

    if (toolName.startsWith("plugin:")) {
      const registry = daemon.getPluginRegistry();
      const executors = daemon.getPluginExecutors();
      if (!registry || !registry.enabled) {
        record("refused", approved !== undefined);
        return { ok: false, error: `Plugin runtime disabled for step tool "${toolName}".` };
      }
      // The one rule her permission traits use too (`resolvePluginTool`): the step runs the
      // plugin it was judged as, and a name that could mean two plugins runs neither.
      const resolved = resolvePluginTool(registry.listApprovedDeclaredTools(), toolName);
      if (!resolved.ok) {
        record("refused", approved !== undefined);
        return {
          ok: false,
          error:
            resolved.why === "ambiguous"
              ? `Plugin tool "${toolName}" could mean more than one approved plugin (${resolved.pluginIds.join(", ")}). Name the plugin in the step (plugin:<plugin>:<tool>), or turn one of them off.`
              : `Plugin tool "${toolName}" is not approved or registered.`,
        };
      }
      const matched = resolved.tool;
      if (!registry.hasPermission(matched.pluginId, matched.spec.requiredScope)) {
        record("refused", approved !== undefined);
        return {
          ok: false,
          error: `Plugin "${matched.pluginId}" lacks required permission scope "${matched.spec.requiredScope}".`,
        };
      }
      const executor = executors.get(pluginExecutorKey(matched.pluginId, matched.spec.name));
      if (!executor) {
        record("refused", approved !== undefined);
        return { ok: false, error: `Plugin executor missing for "${toolName}".` };
      }
      if (dryRun) {
        record("done", approved !== undefined, { dryRun: true });
        return {
          ok: true,
          output: `[DRY-RUN] Simulated plugin tool ${toolName} (${JSON.stringify(toolInput)}) — zero external side effects.`,
        };
      }
      // A plugin step runs here and not through her tools' gate, so it is written down for
      // the sequence guard here (the runner put it to the guard when it judged the step).
      const stepPolicy = policy();
      const written = noteToolSequence(toolName, toolInput, stepPolicy);
      try {
        // A pause or cancel kills the plugin's sandbox.
        const out = await executor(matched.spec.name, toolInput, signal ? { signal } : undefined);
        record("done", approved !== undefined);
        return { ok: true, output: out };
      } catch (error) {
        if (signal?.aborted) {
          record("cancelled", approved !== undefined);
          return { ok: false, error: stoppedReason(signal) };
        }
        record("failed", approved !== undefined);
        throw error;
      } finally {
        if (written) stepPolicy.sequenceGuard?.refresh(written);
        // A plugin's output is outside text, as it is in chat.
        noteOutsideText();
      }
    }

    const memory = daemon.getMemoryStore();
    if (!memory) {
      return { ok: false, error: "Daemon memoryStore is not initialized." };
    }
    const cfg = daemon.getConfigStore().value;
    const safety = daemon.getSafetyHandle();
    const reach = daemon.getReach();
    const fleet = daemon.getFleet();
    const env = daemon.getEnvironment();
    const offline = daemon.getOfflineCoordinator();
    const searchBudget = daemon.getSearchBudget();
    const snapshotUndo = safety?.snapshotUndo;
    const costAudit = safety?.costAudit;
    const sight = daemon.getSight();
    const knownAddresses = new Set<string>();
    let stepsCount = 0;
    const approvedCall = approved
      ? invocationCallKey(approved.invocation.tool, approved.invocation.input)
      : null;
    let approvalUsed = false;
    let currentCall: string | null = null;

    const exclusionPolicy = memory.getExclusionPolicy?.() ?? undefined;
    const host: ToolHost = {
      policy: () => {
        const eff = policy();
        return {
          ...eff,
          ...(exclusionPolicy && !eff.exclusionPolicy ? { exclusionPolicy } : {}),
          isKnownAddress: (url) =>
            knownAddresses.has(url) || Boolean(eff.isKnownAddress?.(url)),
        };
      },
      ...(exclusionPolicy ? { exclusionPolicy } : {}),
      memory,
      recall: daemon.getRecall() ?? undefined,
      archive: cfg.keepConversations ? (daemon.getArchive() ?? undefined) : undefined,
      web: {
        search: async (query, signal) => {
          const guard = offline?.guardExternalWebCall("workflow_web_search");
          if (guard && !guard.allowed) return [];
          return searchEverywhere(
            query,
            {
              language: cfg.language,
              linux: env?.commands.has("pacman") ?? false,
              searxngUrl: cfg.search.searxngUrl,
              braveApiKey: cfg.search.braveApiKey,
              mayAskBrave: () => searchBudget?.take() ?? true,
            },
            signal,
          );
        },
        read: async (url, signal, options) => {
          const guard = offline?.guardExternalWebCall(`workflow_read_web_page(${url})`);
          if (guard && !guard.allowed) throw new Error(guard.reason);
          const isUrlExcluded = (candidate: string): boolean =>
            Boolean(
              options?.isUrlExcluded?.(candidate) || exclusionPolicy?.isExcluded({ url: candidate }),
            );
          return readWebPage(url, signal, { isUrlExcluded });
        },
      },
      learnAddresses: (urls) => {
        for (const u of urls) knownAddresses.add(u);
      },
      noteOutsideText,
      noteVisualTaint,
      noteChange: () => undefined,
      // Tools that can be interrupted stop when the queue pauses or cancels this run.
      signal: () => signal,
      activity: () => undefined,
      ran: () => undefined,
      dryRun,
      ...(safety?.dryRunner ? { dryRunner: safety.dryRunner } : {}),
      // Deterministic workflow replay runs with llmCalls: 0 and does not feed raw outputs
      // into an LLM prompt, so skip QuarantinedReader LLM summarization here.
      ...(safety?.grantStore
        ? { consumeGrant: (grantId: string) => safety.grantStore.consume(grantId) }
        : {}),
      ...(snapshotUndo
        ? {
            snapshotsAvailable: (bytes) => snapshotUndo.assertCanKeepCopies(bytes),
            snapshotBeforeChange: async (req) => {
              const snap = await snapshotUndo.capturePreChange({
                tool: req.tool,
                paths: req.paths,
                ...(req.leftOut ? { leftOut: req.leftOut } : {}),
                ...(req.sources ? { sources: req.sources } : {}),
                ...(req.command ? { command: req.command } : {}),
                ...(req.workspace ? { workspace: req.workspace } : {}),
                reason: req.reason,
              });
              return { snapshotId: snap.snapshotId, ...(snap.partial ? { partial: true } : {}) };
            },
            snapshotAfterChange: async (snapshotId) => {
              await snapshotUndo.recordPostChange(snapshotId);
            },
          }
        : {}),
      ...(costAudit ? { recordAuditEvent: (ev) => costAudit.record(ev) } : {}),
      audit: (entry) => {
        daemon.getActionLog()?.add({
          at: new Date().toISOString(),
          tool: entry.tool,
          detail: entry.detail,
          outcome: entry.outcome,
          asked: entry.asked,
          by: "system",
          ...(entry.snapshotId ? { snapshotId: entry.snapshotId } : {}),
          ...(entry.dryRun !== undefined ? { dryRun: entry.dryRun } : {}),
        });
      },
      userAddress: () => cfg.character.userAddress,
      ask: async (request) => {
        // The one call the user already said yes to, put the same way (same target, same
        // text): answered from that yes, once. The runner asked about exactly this.
        if (
          approved &&
          !approvalUsed &&
          currentCall !== null &&
          currentCall === approvedCall &&
          request.title === approved.title &&
          String(request.detail) === approved.detail
        ) {
          approvalUsed = true;
          return true;
        }
        // Anything else was never shown to the user: ask now, or refuse.
        if (policy().away === true) return false;
        return askDaemonUserAboutStep(daemon, {
          workflow,
          step,
          stepIndex,
          title: `Workflow step "${step.id}": ${request.title}`,
          command: String(request.detail),
          reason: [request.note, "This was not part of what you approved for this step."]
            .filter((part): part is string => typeof part === "string" && part.length > 0)
            .join("\n"),
          sensitive: request.sensitive,
          ...(signal ? { signal } : {}),
        });
      },
      step: () => {
        stepsCount += 1;
        return stepsCount;
      },
    };

    const workspace = daemon.getWorkspaceDir();
    const adapter = daemon.getPlatformAdapter() ?? undefined;
    const antiCheatGuard = daemon.getAntiCheatGuard() ?? undefined;
    const semanticResolver = daemon.getSemanticResolver() ?? undefined;
    const reminders = daemon.getReminders();
    const missions = daemon.getMissions();
    const research = daemon.getResearch();
    const hasPhoneLink = env?.commands.has("kdeconnect-cli") ?? false;

    const toolMap = {
      ...createTools(host),
      ...createKnowledgeTools(host),
      ...createRlmPythonReplTools(host, {
        ...(exclusionPolicy ? { exclusionPolicy } : {}),
      }),
      ...(sight && reach
        ? createDesktopTools(host, {
            sight,
            hands: reach.hands,
            adapter,
            antiCheatGuard,
            ...(exclusionPolicy ? { exclusionPolicy } : {}),
            ownApps: ["Astra Navi"],
            scriptDir: join(daemon.getScratchDir(), "scripts"),
            ...reach.desktopExtras,
            ...(semanticResolver ? { semanticResolver } : {}),
          })
        : {}),
      ...(reach
        ? createHandsTools(host, {
            ...reach.handsServices,
            ...(exclusionPolicy ? { exclusionPolicy } : {}),
            ...(adapter ? { adapter } : {}),
            ...(semanticResolver ? { semanticResolver } : {}),
          })
        : {}),
      ...(hasPhoneLink ? createPhoneTools(host) : {}),
      ...(fleet && fleet.machines().length > 0 ? createFleetTools(host, fleet as Fleet) : {}),
      ...(missions
        ? createOrchestrationTools(host, {
            missions,
            agentQueue: daemon.getAgentQueue(),
            leaseGuard: missions.getLeaseGuard(),
            ...(exclusionPolicy ? { exclusionPolicy } : {}),
          })
        : {}),
      ...(reminders && missions
        ? createShipTools(host, {
            reminders,
            missions,
            board: daemon.getMissionBoard() ?? undefined,
            deckLogFile: deckLogFile(workspace),
            research: research ?? undefined,
            selfCheck: () => Promise.resolve({ lines: [], storage: [], freeBytes: null }),
            orders: daemon.getStandingOrders() ?? undefined,
            games: daemon.getGameWatch() ?? undefined,
            agenda: daemon.getAgenda() ?? undefined,
          })
        : {}),
    };

    const fn = (
      toolMap as Record<
        string,
        {
          handler?: (arg: unknown) => Promise<unknown>;
          params?: { properties?: Record<string, { enum?: unknown }>; required?: unknown };
        }
      >
    )[toolName];
    if (!fn || typeof fn.handler !== "function") {
      return { ok: false, error: `Tool "${toolName}" is unavailable in daemon runtime.` };
    }
    // An action the tool does not declare is refused, not handed to the tool to interpret.
    const actionEnum = fn.params?.properties?.["action"]?.enum;
    if (Array.isArray(actionEnum)) {
      const action = toolInput["action"];
      const required = Array.isArray(fn.params?.required) && fn.params.required.includes("action");
      if (action === undefined ? required : !actionEnum.includes(action)) {
        return {
          ok: false,
          error: `Workflow step "${step.id}" cannot execute: unsupported action ${JSON.stringify(action ?? null)} for ${toolName}.`,
        };
      }
    }
    currentCall = invocationCallKey(toolName, toolInput);
    let rawOut: unknown;
    try {
      rawOut = await fn.handler(toolInput);
    } finally {
      currentCall = null;
    }
    const text = typeof rawOut === "string" ? rawOut : JSON.stringify(rawOut);
    if (DAEMON_STEP_FAILED_RE.test(text)) {
      return { ok: false, error: text };
    }
    // A call that finished counts as done even if a stop came in meanwhile: running it again
    // on resume would do it twice. The runner stops before the next step.
    return { ok: true, output: text };
  };
}

/**
 * Registers the headless M4 `"workspace-workflow"` subsystem on `AstraDaemon` via
 * `daemon.registerSubsystem(...)`, exposing `workspace.*`, `queue.*`, and `workflow.*` RPCs.
 */
export function registerWorkspaceWorkflowSubsystem(
  daemon: AstraDaemon,
  deps: WorkspaceWorkflowSubsystemDeps = {},
): void {
  registerWorkspaceWorkflowSubsystemWithFactories(daemon, deps, {
    createRunner: (options) => new WorkflowRunner(options),
    createStepExecutor: createDaemonWorkflowStepExecutor,
  });
}

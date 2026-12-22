import { randomBytes, randomUUID } from "node:crypto";
import {
  verifyWorkflowDagBoundedCtl,
  type PlannedActionGraphNode,
} from "./formalPolicySeam.ts";
import { ToolSequenceGuard } from "./riskRules/sequenceGuard.ts";
import {
  createWasi03ConnectorPipeline,
  evaluateWasi03RuntimeCapability,
  type Wasi03PipelineOptions,
  type Wasi03PipelineRunResult,
  type Wasi03StreamChunk,
  type Wasi03StreamChunkInput,
} from "./wasi03Streams.ts";
import {
  executeWasiCodeAct,
  killActiveCodeActRuns,
  type WasiCodeActRunOptions,
  type WasiCodeActRunResult,
} from "./wasiCodeAct.ts";
import type { WasmActiveProcessRegistry } from "./wasmPluginHost.ts";
import {
  diffPluginCapabilities,
  isPluginRevoked,
  type WasmCapabilityDiff,
  type WasmCapabilityLockEntry,
  type WasmCapabilityLockfile,
  type WasmRegistryCrl,
} from "./wasmRegistry.ts";
import {
  computeJsonSha256Hex,
  computeWorkflowActionEntryHmac,
  verifyWorkflowActionLog,
} from "./wasmWorkflowRunner/actionLog.ts";
import {
  SHA256_HEX_RE,
  WASM_WORKFLOW_DEFAULT_FUEL_BUDGET,
  WASM_WORKFLOW_DEFAULT_STEP_FUEL,
  WASM_WORKFLOW_DEFAULT_TIMEOUT_MS,
  WASM_WORKFLOW_KILL_BUDGET_MS,
  WASM_WORKFLOW_LOG_GENESIS_HASH,
  WASM_WORKFLOW_MAX_BINDING_JSON_BYTES,
  WASM_WORKFLOW_MAX_CONCURRENT_STEPS,
  WASM_WORKFLOW_MAX_FUEL_BUDGET,
  WASM_WORKFLOW_MAX_JSON_DEPTH,
  WASM_WORKFLOW_MAX_STEPS,
  WASM_WORKFLOW_MAX_TIMEOUT_MS,
  WASM_WORKFLOW_STEP_CAPABILITIES,
} from "./wasmWorkflowRunner/constants.ts";
import { createWasmPluginHostStepExecutor } from "./wasmWorkflowRunner/hostAdapter.ts";
import type {
  ActiveWorkflowRunHandle,
  KillActiveWorkflowsResult,
  ResolvedWasmHostPluginBundle,
  RunWasmWorkflowOptions,
  ValidatedWorkflowPlan,
  VerifyWorkflowActionLogResult,
  WasmStepExecutionRequest,
  WasmStepExecutionResponse,
  WasmStepExecutor,
  WasmStepOutcome,
  WasmWorkflowActionStatus,
  WasmWorkflowDefinition,
  WasmWorkflowReasonCode,
  WasmWorkflowRunResult,
  WasmWorkflowRunStatus,
  WasmWorkflowRunnerOptions,
  WasmWorkflowStepCapability,
  WasmWorkflowStepSpec,
  WorkflowActionLog,
  WorkflowActionLogEntry,
} from "./wasmWorkflowRunner/types.ts";
import {
  extractPathValue,
  normalizeAbortReasonCode,
  parseBindingExpression,
  validateJsonBindingObject,
  validateWasmWorkflowDefinition,
} from "./wasmWorkflowRunner/validation.ts";

/**
 * Phase 6 `P6-4` (`WASM-6`): Composable Multi-Plugin WASI `WorkflowRunner` Pipelines.
 *
 * Security invariants (strictly fail-closed, zero circular value imports):
 * 1. Bounded declarative sequential / DAG execution: `maxSteps <= 16`, `maxConcurrentSteps <= 4`,
 *    total wall-clock timeout and WASI fuel budget enforcement, cycle rejection, and typed JSON
 *    input/output bindings with strict byte-size & nesting-depth caps (ZERO raw host filesystem
 *    handles or `--dir` preopens passed between steps).
 * 2. OWASP MCP10 `ToolSequenceGuard` & sticky taint propagation:
 *    - Blocks `read_untrusted` -> `write_vfs` (direct or transitive through intermediate steps).
 *    - Blocks `sensitive_data` -> `network` exfiltration chains (direct or transitive).
 *    - Propagates `tainted: true` downstream so tainted data can never trigger untainted
 *      privileged steps (`write_vfs` / `network`).
 *    - Blocks any step referencing a CRL-revoked plugin/publisher or an unapproved MCP03
 *      capability diff.
 * 3. Tamper-evident HMAC-SHA256 chained `WorkflowActionLog`:
 *    - Per-run ephemeral 256-bit key (`crypto.randomBytes(32)`) chaining
 *      `hmac(key, prevHash || stepIndex || pluginId || action || inputSha256 || outputSha256 || status || timestampMs)`.
 *    - NEVER stores raw payloads, secrets, or PII inside log entries.
 *    - `verifyWorkflowActionLog(log, hmacKey)` detects tampering, reordering, deletion, or injection.
 * 4. `<100 ms` `handsOff` / Revocation / GameMode kill-switch:
 *    - Hooks `AbortSignal` + `killActiveWorkflows(reason)` so flipping `handsOff`, revoking a
 *      plugin/publisher key, or entering GameMode aborts active execution cleanly in `<100 ms`
 *      and appends an `"aborted"` terminal HMAC entry.
 */

export {
  WASM_WORKFLOW_MAX_STEPS,
  WASM_WORKFLOW_MAX_CONCURRENT_STEPS,
  WASM_WORKFLOW_DEFAULT_TIMEOUT_MS,
  WASM_WORKFLOW_MAX_TIMEOUT_MS,
  WASM_WORKFLOW_DEFAULT_FUEL_BUDGET,
  WASM_WORKFLOW_MAX_FUEL_BUDGET,
  WASM_WORKFLOW_DEFAULT_STEP_FUEL,
  WASM_WORKFLOW_MAX_BINDING_JSON_BYTES,
  WASM_WORKFLOW_MAX_JSON_DEPTH,
  WASM_WORKFLOW_LOG_GENESIS_HASH,
  WASM_WORKFLOW_KILL_BUDGET_MS,
  WASM_WORKFLOW_STEP_CAPABILITIES,
  computeJsonSha256Hex,
  computeWorkflowActionEntryHmac,
  verifyWorkflowActionLog,
  validateWasmWorkflowDefinition,
  createWasmPluginHostStepExecutor,
};

export type {
  WasmWorkflowStepCapability,
  WasmWorkflowActionStatus,
  WasmWorkflowRunStatus,
  WasmWorkflowReasonCode,
  WasmWorkflowStepSpec,
  WasmWorkflowDefinition,
  WasmStepExecutionRequest,
  WasmStepExecutionResponse,
  WasmStepExecutor,
  WasmStepOutcome,
  WorkflowActionLogEntry,
  WorkflowActionLog,
  VerifyWorkflowActionLogResult,
  KillActiveWorkflowsResult,
  WasmWorkflowRunnerOptions,
  RunWasmWorkflowOptions,
  WasmWorkflowRunResult,
  ResolvedWasmHostPluginBundle,
};

// ---------- Global Active Run Registry (`<100 ms` Kill-Switch) ----------

const globalActiveWorkflowRuns = new Set<ActiveWorkflowRunHandle>();

/**
 * Kills ALL active `WasmWorkflowRunner` executions globally in `<100 ms`, triggering
 * `AbortSignal` on every in-flight WASI step and waiting for terminal `"aborted"` HMAC log entries.
 */
export async function killActiveWorkflows(
  reason = "manual",
  filter?: { pluginId?: string; publisherFingerprintSha256?: string },
): Promise<KillActiveWorkflowsResult> {
  const startedAt = Date.now();
  const cleanPlugin = filter?.pluginId?.trim().toLowerCase();
  const cleanFp = filter?.publisherFingerprintSha256?.trim().toLowerCase();

  const targets = [...globalActiveWorkflowRuns].filter((run) => {
    if (!cleanPlugin && !cleanFp) return true;
    if (cleanPlugin && run.pluginIds.has(cleanPlugin)) return true;
    if (cleanFp && run.publisherFingerprints.has(cleanFp)) return true;
    return false;
  });

  // Also synchronously terminate active WASI-0.3 CodeAct runs when doing an unfiltered killAll.
  const codeActKilled =
    !cleanPlugin && !cleanFp ? killActiveCodeActRuns(reason).killedCount : 0;

  if (targets.length === 0) {
    return {
      matched: codeActKilled,
      killed: codeActKilled,
      elapsedMs: Date.now() - startedAt,
      runIds: [],
      reason,
    };
  }

  for (const target of targets) {
    target.abort(reason);
  }
  await Promise.allSettled(targets.map((t) => t.settledPromise));

  return {
    matched: targets.length + codeActKilled,
    killed: targets.length + codeActKilled,
    elapsedMs: Date.now() - startedAt,
    runIds: targets.map((t) => t.runId),
    reason,
  };
}

// ---------- WasmWorkflowRunner ----------

/** Compiles a validated WASI workflow plan into bounded CTL action-graph nodes. */
export function compileWasmPlanToCtlNodes(
  plan: ValidatedWorkflowPlan,
): PlannedActionGraphNode[] {
  return plan.steps.map((step) => {
    const caps = new Set<WasmWorkflowStepCapability>(step.capabilities);
    const deps = [...(plan.effectiveDeps.get(step.id) ?? [])];
    return {
      id: step.id,
      tool: `plugin:${step.pluginId}:${step.action}`,
      capability: step.capabilities[0] ?? "pure_compute",
      ...(deps.length > 0 ? { dependsOn: deps } : {}),
      introducesOutsideTaint: caps.has("read_untrusted"),
      readsPrivateData: caps.has("sensitive_data"),
      readsSecretData: caps.has("sensitive_data"),
      performsEgress: caps.has("network"),
      mutatesState: caps.has("write_vfs"),
      isDestructive: caps.has("write_vfs"),
      humanConfirmed: step.humanConfirmed === true,
      isConfirmationBarrier: step.isConfirmationBarrier === true,
    };
  });
}

export class WasmWorkflowRunner {
  private readonly executor: WasmStepExecutor;
  private readonly sharedSequenceGuard: ToolSequenceGuard | null;
  private readonly baseCrl: WasmRegistryCrl | null;
  private readonly getCrl: (() => WasmRegistryCrl | null | undefined) | null;
  private readonly capabilityLockfile:
    | WasmCapabilityLockfile
    | ReadonlyMap<string, WasmCapabilityLockEntry>
    | null;
  private readonly resolveCandidateCapabilities:
    | ((step: WasmWorkflowStepSpec) => WasmCapabilityLockEntry | null | undefined)
    | null;
  private readonly activeProcessRegistry: WasmActiveProcessRegistry | null;
  private readonly nowMs: () => number;
  private readonly ownActiveRuns = new Set<ActiveWorkflowRunHandle>();
  private readonly dynamicRevokedPlugins = new Set<string>();
  private readonly dynamicRevokedPublishers = new Set<string>();
  private handsOffActive: boolean;
  private gameModeActive: boolean;

  constructor(options: WasmWorkflowRunnerOptions) {
    this.executor = options.executor;
    this.sharedSequenceGuard = options.sequenceGuard ?? null;
    this.baseCrl = options.crl ?? null;
    this.getCrl = options.getCrl ?? null;
    this.capabilityLockfile = options.capabilityLockfile ?? null;
    this.resolveCandidateCapabilities = options.resolveCandidateCapabilities ?? null;
    this.activeProcessRegistry = options.activeProcessRegistry ?? null;
    this.nowMs = options.nowMs ?? Date.now;
    this.handsOffActive = options.handsOff === true;
    this.gameModeActive = options.gameMode === true;
  }

  get activeCount(): number {
    return this.ownActiveRuns.size;
  }

  get isHandsOff(): boolean {
    return this.handsOffActive;
  }

  get isGameMode(): boolean {
    return this.gameModeActive;
  }

  /** Flips `handsOff`; when enabled, kills all active workflows in `<100 ms`. */
  async setHandsOff(enabled: boolean): Promise<KillActiveWorkflowsResult | null> {
    this.handsOffActive = enabled;
    if (enabled) {
      return this.killActiveWorkflows("handsOff");
    }
    return null;
  }

  /** Flips `gameMode`; when enabled, kills all active workflows in `<100 ms`. */
  async setGameMode(enabled: boolean): Promise<KillActiveWorkflowsResult | null> {
    this.gameModeActive = enabled;
    if (enabled) {
      return this.killActiveWorkflows("gameMode");
    }
    return null;
  }

  /** Dynamically revokes a plugin (`pluginId@version` or `pluginId@*`) and kills matching live workflows in `<100 ms`. */
  async revokePlugin(pluginSpec: string): Promise<KillActiveWorkflowsResult> {
    const clean = pluginSpec.trim();
    if (clean) {
      this.dynamicRevokedPlugins.add(clean);
    }
    const pluginId = clean.split("@")[0]?.trim() ?? "";
    if (this.activeProcessRegistry && pluginId) {
      await this.activeProcessRegistry.abortByPluginId(pluginId, "Plugin revoked via CRL.");
    }
    return this.killActiveWorkflows("revocation", pluginId ? { pluginId } : undefined);
  }

  /** Dynamically revokes a publisher key fingerprint and kills matching live workflows in `<100 ms`. */
  async revokePublisherKey(publisherFingerprintSha256: string): Promise<KillActiveWorkflowsResult> {
    const clean = publisherFingerprintSha256.trim().toLowerCase();
    if (SHA256_HEX_RE.test(clean)) {
      this.dynamicRevokedPublishers.add(clean);
    }
    if (this.activeProcessRegistry && clean) {
      await this.activeProcessRegistry.abortByPublisherKey(
        { fingerprintSha256: clean },
        "Publisher key revoked.",
      );
    }
    return this.killActiveWorkflows(
      "revocation",
      clean ? { publisherFingerprintSha256: clean } : undefined,
    );
  }

  /** Aborts all active runs owned by this runner cleanly in `<100 ms`. */
  async killActiveWorkflows(
    reason = "manual",
    filter?: { pluginId?: string; publisherFingerprintSha256?: string },
  ): Promise<KillActiveWorkflowsResult> {
    const startedAt = Date.now();
    const cleanPlugin = filter?.pluginId?.trim().toLowerCase();
    const cleanFp = filter?.publisherFingerprintSha256?.trim().toLowerCase();

    if (this.activeProcessRegistry && !cleanPlugin && !cleanFp) {
      void this.activeProcessRegistry.abortAll(`Workflow kill-switch: ${reason}`);
    }

    const targets = [...this.ownActiveRuns].filter((run) => {
      if (!cleanPlugin && !cleanFp) return true;
      if (cleanPlugin && run.pluginIds.has(cleanPlugin)) return true;
      if (cleanFp && run.publisherFingerprints.has(cleanFp)) return true;
      return false;
    });

    if (targets.length === 0) {
      return {
        matched: 0,
        killed: 0,
        elapsedMs: Date.now() - startedAt,
        runIds: [],
        reason,
      };
    }

    for (const target of targets) {
      target.abort(reason);
    }
    await Promise.allSettled(targets.map((t) => t.settledPromise));

    return {
      matched: targets.length,
      killed: targets.length,
      elapsedMs: Date.now() - startedAt,
      runIds: targets.map((t) => t.runId),
      reason,
    };
  }

  private getEffectiveCrl(perRunCrl?: WasmRegistryCrl | null): WasmRegistryCrl {
    const dynamicCrl = this.getCrl?.() ?? null;
    const revokedPlugins = new Set<string>(this.dynamicRevokedPlugins);
    const revokedPublishers = new Set<string>(this.dynamicRevokedPublishers);
    for (const src of [this.baseCrl, dynamicCrl, perRunCrl]) {
      if (!src) continue;
      for (const p of src.revokedPlugins) revokedPlugins.add(p);
      for (const fp of src.revokedPublishers) revokedPublishers.add(fp.toLowerCase());
    }
    return {
      revokedPlugins: [...revokedPlugins],
      revokedPublishers: [...revokedPublishers],
    };
  }

  private lookupLockedCapability(pluginId: string): WasmCapabilityLockEntry | undefined {
    if (!this.capabilityLockfile) return undefined;
    return this.capabilityLockfile.get(pluginId);
  }

  async run(
    definition: WasmWorkflowDefinition,
    options: RunWasmWorkflowOptions = {},
  ): Promise<WasmWorkflowRunResult> {
    const wallStartMs = Date.now();
    const runId = `wfr-${randomUUID()}`;
    const hmacKey = randomBytes(32);
    const actionLog: WorkflowActionLog = {
      runId,
      workflowId: typeof definition?.id === "string" ? definition.id : "invalid",
      genesisHash: WASM_WORKFLOW_LOG_GENESIS_HASH,
      entries: [],
    };
    let lastHmac = WASM_WORKFLOW_LOG_GENESIS_HASH;
    let terminalAbortLogged = false;

    const appendLogEntry = (params: {
      stepId: string;
      pluginId: string;
      action: string;
      inputValue: unknown;
      outputValue: unknown;
      status: WasmWorkflowActionStatus;
      tainted: boolean;
      reasonCode: WasmWorkflowReasonCode;
    }): WorkflowActionLogEntry => {
      const stepIndex = actionLog.entries.length;
      const timestampMs = this.nowMs();
      const inputSha256 = computeJsonSha256Hex(params.inputValue);
      const outputSha256 = computeJsonSha256Hex(params.outputValue);
      const prevHash = lastHmac;
      const hmac = computeWorkflowActionEntryHmac(hmacKey, {
        prevHash,
        stepIndex,
        pluginId: params.pluginId,
        action: params.action,
        inputSha256,
        outputSha256,
        status: params.status,
        timestampMs,
      });
      const entry: WorkflowActionLogEntry = {
        stepIndex,
        stepId: params.stepId,
        pluginId: params.pluginId,
        action: params.action,
        inputSha256,
        outputSha256,
        status: params.status,
        tainted: params.tainted,
        timestampMs,
        prevHash,
        hmac,
        reasonCode: params.reasonCode,
      };
      actionLog.entries.push(entry);
      lastHmac = hmac;
      return entry;
    };

    const stepOutcomes: Record<string, WasmStepOutcome> = {};
    const finalOutputs: Record<string, Record<string, unknown>> = {};

    // Validate workflow definition structure, bounds, DAG acyclicity, and zero raw preopens.
    const validated = validateWasmWorkflowDefinition(definition);
    if (!validated.ok) {
      appendLogEntry({
        stepId: "__workflow__",
        pluginId: "workflow-runner",
        action: "validate",
        inputValue: { workflowId: actionLog.workflowId },
        outputValue: null,
        status: "blocked",
        tainted: options.initialTainted === true,
        reasonCode: validated.code,
      });
      return {
        ok: false,
        runId,
        workflowId: actionLog.workflowId,
        status: "invalid",
        reasonCode: validated.code,
        reason: validated.reason,
        elapsedMs: Date.now() - wallStartMs,
        totalFuelConsumed: 0,
        stepOutcomes,
        finalOutputs,
        actionLog,
        hmacKey,
      };
    }
    const plan = validated.plan;

    // Validate initial workflow input JSON (no raw host handles, bounded bytes & depth).
    const workflowInputCheck = validateJsonBindingObject(
      options.workflowInput ?? {},
      plan.maxBindingBytes,
      "Workflow initial input",
    );
    if (!workflowInputCheck.ok) {
      appendLogEntry({
        stepId: "__workflow__",
        pluginId: "workflow-runner",
        action: "validate_input",
        inputValue: null,
        outputValue: null,
        status: "blocked",
        tainted: options.initialTainted === true,
        reasonCode: workflowInputCheck.code,
      });
      return {
        ok: false,
        runId,
        workflowId: plan.id,
        status: "invalid",
        reasonCode: workflowInputCheck.code,
        reason: workflowInputCheck.reason,
        elapsedMs: Date.now() - wallStartMs,
        totalFuelConsumed: 0,
        stepOutcomes,
        finalOutputs,
        actionLog,
        hmacKey,
      };
    }
    const cleanWorkflowInput = workflowInputCheck.value;

    // Fail-closed before launching if handsOff, gameMode, or caller signal is already active.
    if (this.handsOffActive || this.gameModeActive || options.signal?.aborted) {
      const abortReason = this.handsOffActive
        ? "handsOff"
        : this.gameModeActive
          ? "gameMode"
          : String(options.signal?.reason ?? "signal");
      const reasonCode = normalizeAbortReasonCode(abortReason);
      appendLogEntry({
        stepId: "__workflow__",
        pluginId: "workflow-runner",
        action: "abort",
        inputValue: cleanWorkflowInput,
        outputValue: null,
        status: "aborted",
        tainted: options.initialTainted === true,
        reasonCode,
      });
      return {
        ok: false,
        runId,
        workflowId: plan.id,
        status: "aborted",
        reasonCode,
        reason: `Workflow aborted before start (${abortReason}).`,
        abortReason,
        elapsedMs: Date.now() - wallStartMs,
        totalFuelConsumed: 0,
        stepOutcomes,
        finalOutputs,
        actionLog,
        hmacKey,
      };
    }

    // Phase v5.1 Pre-Flight Bounded CTL Model Check (<= 16-step DAG) BEFORE Step 1 executes.
    const ctlNodes = compileWasmPlanToCtlNodes(plan);
    const ctlVerification = verifyWorkflowDagBoundedCtl(ctlNodes, {
      initialTainted: options.initialTainted === true,
    });
    if (!ctlVerification.ok) {
      const violationSummary = ctlVerification.violations
        .map((v) => `${v.formula} (${v.nodeId})`)
        .join("; ");
      appendLogEntry({
        stepId: "__workflow__",
        pluginId: "workflow-runner",
        action: "ctl_preflight",
        inputValue: cleanWorkflowInput,
        outputValue: { violations: ctlVerification.violations.map((v) => v.formula) },
        status: "blocked",
        tainted: options.initialTainted === true,
        reasonCode: "CTL_PREFLIGHT_BLOCKED",
      });
      return {
        ok: false,
        runId,
        workflowId: plan.id,
        status: "blocked",
        reasonCode: "CTL_PREFLIGHT_BLOCKED",
        reason: `Pre-flight bounded CTL verification blocked unsafe workflow DAG before Step 1: ${violationSummary}.`,
        elapsedMs: Date.now() - wallStartMs,
        totalFuelConsumed: 0,
        stepOutcomes,
        finalOutputs,
        actionLog,
        hmacKey,
        ctlVerification,
      };
    }

    // Set up run abort controller & register for `<100 ms` kill-switch.
    const runController = new AbortController();
    let abortReasonText: string | null = null;
    let resolveSettled: () => void = () => undefined;
    const settledPromise = new Promise<void>((res) => {
      resolveSettled = res;
    });

    const triggerRunAbort = (reason: string): void => {
      if (abortReasonText === null) {
        abortReasonText = reason;
      }
      if (!runController.signal.aborted) {
        runController.abort(reason);
      }
    };

    const externalSignal = options.signal;
    const onExternalAbort = (): void => {
      const r = externalSignal?.reason;
      triggerRunAbort(typeof r === "string" && r.trim() ? r : "signal");
    };
    if (externalSignal) {
      externalSignal.addEventListener("abort", onExternalAbort, { once: true });
    }

    const pluginIdSet = new Set<string>(plan.steps.map((s) => s.pluginId.toLowerCase()));
    const publisherFpSet = new Set<string>();
    for (const step of plan.steps) {
      if (step.publisherFingerprintSha256) {
        publisherFpSet.add(step.publisherFingerprintSha256.toLowerCase());
      }
      const cand = step.candidateCapabilities ?? this.resolveCandidateCapabilities?.(step);
      if (cand?.publisherFingerprintSha256) {
        publisherFpSet.add(cand.publisherFingerprintSha256.toLowerCase());
      }
      const locked = this.lookupLockedCapability(step.pluginId);
      if (locked?.publisherFingerprintSha256) {
        publisherFpSet.add(locked.publisherFingerprintSha256.toLowerCase());
      }
    }

    const activeHandle: ActiveWorkflowRunHandle = {
      runId,
      workflowId: plan.id,
      pluginIds: pluginIdSet,
      publisherFingerprints: publisherFpSet,
      abort: triggerRunAbort,
      settledPromise,
    };
    this.ownActiveRuns.add(activeHandle);
    globalActiveWorkflowRuns.add(activeHandle);

    const sequenceGuard =
      this.sharedSequenceGuard ?? new ToolSequenceGuard({ blockCritical: true, now: this.nowMs });

    let totalFuelConsumed = 0;
    let workflowSensitiveRead = false;
    let haltStatus: WasmWorkflowRunStatus | null = null;
    let haltReasonCode: WasmWorkflowReasonCode = "OK";
    let haltReasonText: string | undefined;

    const recordHalt = (
      status: WasmWorkflowRunStatus,
      code: WasmWorkflowReasonCode,
      reason: string,
      force = false,
    ): void => {
      if (haltStatus === null || force) {
        haltStatus = status;
        haltReasonCode = code;
        haltReasonText = reason;
      }
    };

    const stepTainted = new Map<string, boolean>();
    const stepSensitive = new Map<string, boolean>();
    const completedSteps = new Set<string>();
    const runningSteps = new Set<string>();
    const remainingSteps = new Set<string>(plan.steps.map((s) => s.id));
    const stepOrdinal = new Map<string, number>();
    plan.steps.forEach((s, idx) => stepOrdinal.set(s.id, idx));

    let timedOut = false;
    const totalTimer = setTimeout(() => {
      timedOut = true;
      triggerRunAbort("timeout");
    }, plan.totalTimeoutMs);
    if (typeof totalTimer.unref === "function") totalTimer.unref();

    const checkStepPolicy = (
      step: WasmWorkflowStepSpec,
      inputTainted: boolean,
      inputSensitive: boolean,
    ):
      | { ok: true }
      | {
          ok: false;
          reasonCode: WasmWorkflowReasonCode;
          reason: string;
          capabilityDiff?: WasmCapabilityDiff;
        } => {
      // 1. CRL revocation check (static + dynamic + per-run).
      const effectiveCrl = this.getEffectiveCrl(options.crl);
      const locked = this.lookupLockedCapability(step.pluginId);
      const candidate = step.candidateCapabilities ?? this.resolveCandidateCapabilities?.(step) ?? null;
      const effectiveVersion = step.pluginVersion ?? candidate?.version ?? locked?.version;
      const effectivePubFp =
        step.publisherFingerprintSha256 ??
        candidate?.publisherFingerprintSha256 ??
        locked?.publisherFingerprintSha256;

      const rev = isPluginRevoked(effectiveCrl, {
        pluginId: step.pluginId,
        ...(effectiveVersion ? { version: effectiveVersion } : {}),
        ...(effectivePubFp ? { publisherFingerprintSha256: effectivePubFp } : {}),
      });
      if (rev.revoked && rev.code) {
        return {
          ok: false,
          reasonCode: rev.code,
          reason: rev.reason ?? `Plugin "${step.pluginId}" is revoked by CRL.`,
        };
      }

      // 2. MCP03 capability-diff lockfile check.
      if (this.capabilityLockfile || candidate) {
        if (!locked) {
          return {
            ok: false,
            reasonCode: "UNAPPROVED_PLUGIN",
            reason: `Plugin "${step.pluginId}" is not present in the MCP03 capability lockfile.`,
          };
        }
        if (candidate) {
          const diff = diffPluginCapabilities(locked, candidate);
          if (diff.requiresExplicitReapproval && step.capabilityDiffApproved !== true) {
            return {
              ok: false,
              reasonCode: "CAPABILITY_DIFF_UNAPPROVED",
              reason: `Step "${step.id}" blocked by MCP03 capability-diff gate: ${diff.reasons.join("; ")}.`,
              capabilityDiff: diff,
            };
          }
        }
      }

      // 3. Capability, ToolSequenceGuard, and sticky taint enforcement.
      const caps = new Set<WasmWorkflowStepCapability>(step.capabilities);
      const hasReadUntrusted = caps.has("read_untrusted");
      const hasSensitive = caps.has("sensitive_data");
      const hasWriteVfs = caps.has("write_vfs");
      const hasNetwork = caps.has("network");

      // Block same-step lethal combinations.
      if (hasReadUntrusted && hasWriteVfs) {
        return {
          ok: false,
          reasonCode: "TAINTED_PRIVILEGED_STEP_BLOCKED",
          reason: `Step "${step.id}" combines untrusted read ("read_untrusted") with privileged write ("write_vfs").`,
        };
      }
      if (hasSensitive && hasNetwork) {
        return {
          ok: false,
          reasonCode: "SEQUENCE_GUARD_BLOCKED",
          reason: `Step "${step.id}" combines sensitive data read ("sensitive_data") with network egress ("network").`,
        };
      }

      // Block untrusted/tainted data flowing into privileged steps (`write_vfs` or `network`).
      if (inputTainted && (hasWriteVfs || hasNetwork)) {
        return {
          ok: false,
          reasonCode: "TAINTED_PRIVILEGED_STEP_BLOCKED",
          reason: `Step "${step.id}" (${hasWriteVfs ? "write_vfs" : "network"}) blocked: tainted upstream data cannot trigger untainted privileged steps.`,
        };
      }

      // Enforce OWASP MCP10 ToolSequenceGuard across steps (`sensitive_data` -> `network` exfiltration).
      const seqToolName = `plugin:${step.pluginId}:${step.action}`;
      if (hasNetwork) {
        const evaluation = sequenceGuard.evaluate(seqToolName, {}, {
          session: runId,
          classified: {
            role: "exfil_egress",
            sensitive: true,
            target: `${step.pluginId}:${step.action}`,
            plugin: step.pluginId,
          },
        });
        if (evaluation.toxic || evaluation.blocked || workflowSensitiveRead || inputSensitive) {
          return {
            ok: false,
            reasonCode: "SEQUENCE_GUARD_BLOCKED",
            reason:
              evaluation.reason ??
              `Step "${step.id}" blocked by ToolSequenceGuard: sensitive-data read followed by network egress ("${seqToolName}").`,
          };
        }
      }

      return { ok: true };
    };

    const resolveStepInput = (
      step: WasmWorkflowStepSpec,
    ):
      | { ok: true; input: Record<string, unknown> }
      | { ok: false; code: WasmWorkflowReasonCode; reason: string } => {
      const merged: Record<string, unknown> = step.input ? { ...step.input } : {};
      if (step.inputBindings) {
        for (const [destKey, expr] of Object.entries(step.inputBindings)) {
          if (typeof expr !== "string") {
            return {
              ok: false,
              code: "INVALID_BINDING_REFERENCE",
              reason: `Step "${step.id}" has non-string binding expression for "${destKey}".`,
            };
          }
          const parsed = parseBindingExpression(expr);
          if (!parsed) {
            return {
              ok: false,
              code: "INVALID_BINDING_REFERENCE",
              reason: `Step "${step.id}" has invalid binding "${expr}".`,
            };
          }
          if (parsed.kind === "input") {
            merged[destKey] =
              parsed.segments.length === 0
                ? cleanWorkflowInput
                : extractPathValue(cleanWorkflowInput, parsed.segments);
          } else {
            const upstreamOut = finalOutputs[parsed.stepId];
            if (!upstreamOut) {
              return {
                ok: false,
                code: "INVALID_BINDING_REFERENCE",
                reason: `Step "${step.id}" references missing output from "$steps.${parsed.stepId}".`,
              };
            }
            merged[destKey] =
              parsed.segments.length === 0
                ? upstreamOut
                : extractPathValue(upstreamOut, parsed.segments);
          }
        }
      }
      const checked = validateJsonBindingObject(
        merged,
        plan.maxBindingBytes,
        `Step "${step.id}" resolved input`,
      );
      if (!checked.ok) return checked;
      return { ok: true, input: checked.value };
    };

    const executeOneStep = async (step: WasmWorkflowStepSpec): Promise<void> => {
      const stepStartMs = Date.now();
      const deps = plan.effectiveDeps.get(step.id) ?? [];
      const inputTainted =
        options.initialTainted === true || deps.some((depId) => stepTainted.get(depId) === true);
      const inputSensitive = deps.some((depId) => stepSensitive.get(depId) === true);

      const resolvedIn = resolveStepInput(step);
      if (!resolvedIn.ok) {
        recordHalt("blocked", resolvedIn.code, resolvedIn.reason);
        stepOutcomes[step.id] = {
          stepId: step.id,
          pluginId: step.pluginId,
          action: step.action,
          status: "blocked",
          tainted: inputTainted,
          fuelConsumed: 0,
          durationMs: Date.now() - stepStartMs,
          reasonCode: resolvedIn.code,
          reason: resolvedIn.reason,
        };
        appendLogEntry({
          stepId: step.id,
          pluginId: step.pluginId,
          action: step.action,
          inputValue: null,
          outputValue: null,
          status: "blocked",
          tainted: inputTainted,
          reasonCode: resolvedIn.code,
        });
        return;
      }
      const stepInput = resolvedIn.input;

      // Enforce CRL, MCP03 capability diff, ToolSequenceGuard, and taint propagation.
      const policy = checkStepPolicy(step, inputTainted, inputSensitive);
      if (!policy.ok) {
        recordHalt("blocked", policy.reasonCode, policy.reason);
        stepOutcomes[step.id] = {
          stepId: step.id,
          pluginId: step.pluginId,
          action: step.action,
          status: "blocked",
          tainted: inputTainted,
          fuelConsumed: 0,
          durationMs: Date.now() - stepStartMs,
          reasonCode: policy.reasonCode,
          reason: policy.reason,
          ...(policy.capabilityDiff ? { capabilityDiff: policy.capabilityDiff } : {}),
        };
        appendLogEntry({
          stepId: step.id,
          pluginId: step.pluginId,
          action: step.action,
          inputValue: stepInput,
          outputValue: null,
          status: "blocked",
          tainted: inputTainted,
          reasonCode: policy.reasonCode,
        });
        return;
      }

      // Check remaining fuel & wall-clock budgets.
      const remainingFuel = plan.totalFuelBudget - totalFuelConsumed;
      if (remainingFuel <= 0) {
        const fuelMsg = `Workflow "${plan.id}" exhausted its total WASI fuel budget (${plan.totalFuelBudget}).`;
        recordHalt("fuel_exhausted", "FUEL_EXHAUSTED", fuelMsg);
        stepOutcomes[step.id] = {
          stepId: step.id,
          pluginId: step.pluginId,
          action: step.action,
          status: "fuel_exhausted",
          tainted: inputTainted,
          fuelConsumed: 0,
          durationMs: Date.now() - stepStartMs,
          reasonCode: "FUEL_EXHAUSTED",
          reason: fuelMsg,
        };
        appendLogEntry({
          stepId: step.id,
          pluginId: step.pluginId,
          action: step.action,
          inputValue: stepInput,
          outputValue: null,
          status: "fuel_exhausted",
          tainted: inputTainted,
          reasonCode: "FUEL_EXHAUSTED",
        });
        return;
      }

      const elapsedSoFar = Date.now() - wallStartMs;
      const remainingWallMs = plan.totalTimeoutMs - elapsedSoFar;
      if (remainingWallMs <= 0 || timedOut) {
        timedOut = true;
        const timeoutMsg = `Workflow "${plan.id}" exceeded total timeout (${plan.totalTimeoutMs} ms).`;
        recordHalt("timeout", "TIMEOUT", timeoutMsg);
        stepOutcomes[step.id] = {
          stepId: step.id,
          pluginId: step.pluginId,
          action: step.action,
          status: "timeout",
          tainted: inputTainted,
          fuelConsumed: 0,
          durationMs: Date.now() - stepStartMs,
          reasonCode: "TIMEOUT",
          reason: timeoutMsg,
        };
        appendLogEntry({
          stepId: step.id,
          pluginId: step.pluginId,
          action: step.action,
          inputValue: stepInput,
          outputValue: null,
          status: "timeout",
          tainted: inputTainted,
          reasonCode: "TIMEOUT",
        });
        return;
      }

      const stepFuelBudget = Math.min(remainingFuel, step.maxFuel ?? WASM_WORKFLOW_DEFAULT_STEP_FUEL);
      const stepTimeoutMs = Math.min(remainingWallMs, step.timeoutMs ?? remainingWallMs);

      // Record `sensitive_data` reads into ToolSequenceGuard BEFORE running so concurrent steps see it too.
      const caps = new Set<WasmWorkflowStepCapability>(step.capabilities);
      if (caps.has("sensitive_data")) {
        workflowSensitiveRead = true;
        sequenceGuard.record(`plugin:${step.pluginId}:${step.action}`, {}, {
          session: runId,
          classified: {
            role: "private_read",
            sensitive: true,
            target: `${step.pluginId}:${step.action}`,
            plugin: step.pluginId,
          },
        });
      }

      const stepController = new AbortController();
      const onRunAbort = (): void => {
        if (!stepController.signal.aborted) {
          stepController.abort(runController.signal.reason ?? "aborted");
        }
      };
      if (runController.signal.aborted) {
        onRunAbort();
      } else {
        runController.signal.addEventListener("abort", onRunAbort, { once: true });
      }

      let stepTimedOut = false;
      const stepTimer = setTimeout(() => {
        stepTimedOut = true;
        if (!stepController.signal.aborted) {
          stepController.abort("step-timeout");
        }
      }, stepTimeoutMs);
      if (typeof stepTimer.unref === "function") stepTimer.unref();

      let execResponse: WasmStepExecutionResponse;
      try {
        // Race executor against immediate abort promise so kill-switches always resolve in <100 ms.
        const abortPromise = new Promise<WasmStepExecutionResponse>((resolveAbort) => {
          if (stepController.signal.aborted) {
            resolveAbort({ ok: false, aborted: true, error: String(stepController.signal.reason ?? "aborted") });
            return;
          }
          stepController.signal.addEventListener(
            "abort",
            () => {
              resolveAbort({
                ok: false,
                aborted: true,
                error: String(stepController.signal.reason ?? "aborted"),
              });
            },
            { once: true },
          );
        });

        const execPromise = Promise.resolve()
          .then(() =>
            this.executor({
              runId,
              workflowId: plan.id,
              stepId: step.id,
              stepIndex: stepOrdinal.get(step.id) ?? 0,
              pluginId: step.pluginId,
              ...(step.pluginVersion ? { pluginVersion: step.pluginVersion } : {}),
              ...(step.publisherFingerprintSha256
                ? { publisherFingerprintSha256: step.publisherFingerprintSha256 }
                : {}),
              action: step.action,
              input: stepInput,
              capabilities: step.capabilities,
              tainted: inputTainted,
              fuelBudget: stepFuelBudget,
              timeoutMs: stepTimeoutMs,
              signal: stepController.signal,
            }),
          )
          .catch((err: unknown): WasmStepExecutionResponse => ({
            ok: false,
            aborted: stepController.signal.aborted,
            error: err instanceof Error ? err.message : String(err),
          }));

        execResponse = await Promise.race([execPromise, abortPromise]);
      } finally {
        clearTimeout(stepTimer);
        runController.signal.removeEventListener("abort", onRunAbort);
      }

      const fuelUsed =
        typeof execResponse.fuelConsumed === "number" &&
        Number.isFinite(execResponse.fuelConsumed) &&
        execResponse.fuelConsumed >= 0
          ? Math.round(execResponse.fuelConsumed)
          : 0;
      totalFuelConsumed += fuelUsed;

      // Handle timeout vs kill-switch abort cleanly.
      if (timedOut || stepTimedOut) {
        const timeoutMsg = `Step "${step.id}" timed out.`;
        recordHalt("timeout", "TIMEOUT", timeoutMsg);
        stepOutcomes[step.id] = {
          stepId: step.id,
          pluginId: step.pluginId,
          action: step.action,
          status: "timeout",
          tainted: inputTainted,
          fuelConsumed: fuelUsed,
          durationMs: Date.now() - stepStartMs,
          reasonCode: "TIMEOUT",
          reason: timeoutMsg,
        };
        if (!terminalAbortLogged) {
          appendLogEntry({
            stepId: step.id,
            pluginId: step.pluginId,
            action: step.action,
            inputValue: stepInput,
            outputValue: null,
            status: "timeout",
            tainted: inputTainted,
            reasonCode: "TIMEOUT",
          });
        }
        return;
      }

      if (runController.signal.aborted || execResponse.aborted) {
        const reason = abortReasonText ?? String(runController.signal.reason ?? "aborted");
        const reasonCode = normalizeAbortReasonCode(reason);
        const abortMsg = `Workflow aborted during step "${step.id}" (${reason}).`;
        // Only overwrite prior haltStatus if an explicit kill-switch triggered the abort.
        recordHalt("aborted", reasonCode, abortMsg, abortReasonText !== null);
        stepOutcomes[step.id] = {
          stepId: step.id,
          pluginId: step.pluginId,
          action: step.action,
          status: "aborted",
          tainted: inputTainted,
          fuelConsumed: fuelUsed,
          durationMs: Date.now() - stepStartMs,
          reasonCode,
          reason: abortMsg,
        };
        return;
      }

      if (totalFuelConsumed > plan.totalFuelBudget || fuelUsed > stepFuelBudget) {
        const fuelMsg = `Step "${step.id}" exceeded WASI fuel budget.`;
        recordHalt("fuel_exhausted", "FUEL_EXHAUSTED", fuelMsg);
        stepOutcomes[step.id] = {
          stepId: step.id,
          pluginId: step.pluginId,
          action: step.action,
          status: "fuel_exhausted",
          tainted: inputTainted,
          fuelConsumed: fuelUsed,
          durationMs: Date.now() - stepStartMs,
          reasonCode: "FUEL_EXHAUSTED",
          reason: fuelMsg,
        };
        appendLogEntry({
          stepId: step.id,
          pluginId: step.pluginId,
          action: step.action,
          inputValue: stepInput,
          outputValue: null,
          status: "fuel_exhausted",
          tainted: inputTainted,
          reasonCode: "FUEL_EXHAUSTED",
        });
        return;
      }

      if (!execResponse.ok) {
        const errMsg = execResponse.error ?? `Step "${step.id}" failed.`;
        recordHalt("failed", "STEP_EXECUTION_ERROR", errMsg);
        stepOutcomes[step.id] = {
          stepId: step.id,
          pluginId: step.pluginId,
          action: step.action,
          status: "error",
          tainted: inputTainted,
          fuelConsumed: fuelUsed,
          durationMs: Date.now() - stepStartMs,
          reasonCode: "STEP_EXECUTION_ERROR",
          reason: errMsg,
        };
        appendLogEntry({
          stepId: step.id,
          pluginId: step.pluginId,
          action: step.action,
          inputValue: stepInput,
          outputValue: null,
          status: "error",
          tainted: inputTainted,
          reasonCode: "STEP_EXECUTION_ERROR",
        });
        return;
      }

      // Validate step output is strictly bounded plain JSON (zero raw host handles or --dir preopens!).
      const outputCheck = validateJsonBindingObject(
        execResponse.output ?? {},
        plan.maxBindingBytes,
        `Step "${step.id}" output`,
      );
      if (!outputCheck.ok) {
        recordHalt("blocked", outputCheck.code, outputCheck.reason);
        stepOutcomes[step.id] = {
          stepId: step.id,
          pluginId: step.pluginId,
          action: step.action,
          status: "blocked",
          tainted: inputTainted,
          fuelConsumed: fuelUsed,
          durationMs: Date.now() - stepStartMs,
          reasonCode: outputCheck.code,
          reason: outputCheck.reason,
        };
        appendLogEntry({
          stepId: step.id,
          pluginId: step.pluginId,
          action: step.action,
          inputValue: stepInput,
          outputValue: null,
          status: "blocked",
          tainted: inputTainted,
          reasonCode: outputCheck.code,
        });
        return;
      }

      const outTainted =
        inputTainted || caps.has("read_untrusted") || execResponse.outputTainted === true;
      const outSensitive = inputSensitive || caps.has("sensitive_data");

      stepTainted.set(step.id, outTainted);
      stepSensitive.set(step.id, outSensitive);
      finalOutputs[step.id] = outputCheck.value;
      completedSteps.add(step.id);

      stepOutcomes[step.id] = {
        stepId: step.id,
        pluginId: step.pluginId,
        action: step.action,
        status: "ok",
        tainted: outTainted,
        fuelConsumed: fuelUsed,
        durationMs: Date.now() - stepStartMs,
        output: outputCheck.value,
        reasonCode: "OK",
      };
      appendLogEntry({
        stepId: step.id,
        pluginId: step.pluginId,
        action: step.action,
        inputValue: stepInput,
        outputValue: outputCheck.value,
        status: "ok",
        tainted: outTainted,
        reasonCode: "OK",
      });
    };

    try {
      // Bounded DAG / Sequential scheduler respecting `maxConcurrentSteps <= 4`.
      const inFlight = new Map<string, Promise<void>>();

      const scheduleReadySteps = (): void => {
        if (haltStatus !== null || runController.signal.aborted || timedOut) return;
        for (const step of plan.steps) {
          if (inFlight.size >= plan.maxConcurrentSteps) break;
          if (!remainingSteps.has(step.id) || runningSteps.has(step.id)) continue;
          const deps = plan.effectiveDeps.get(step.id) ?? [];
          if (!deps.every((d) => completedSteps.has(d))) continue;

          remainingSteps.delete(step.id);
          runningSteps.add(step.id);
          const task = executeOneStep(step).finally(() => {
            runningSteps.delete(step.id);
            inFlight.delete(step.id);
          });
          inFlight.set(step.id, task);
        }
      };

      scheduleReadySteps();
      while (inFlight.size > 0) {
        await Promise.race(inFlight.values());
        if (haltStatus !== null || runController.signal.aborted || timedOut) {
          if (haltStatus !== null && !runController.signal.aborted) {
            // Stop sibling concurrent steps promptly when a step blocks/fails/exhausts budget.
            runController.abort(haltReasonCode);
          }
          await Promise.allSettled(inFlight.values());
          break;
        }
        scheduleReadySteps();
      }

      // If aborted via handsOff / revocation / gameMode / signal, record exactly one terminal
      // `"aborted"` HMAC-chained entry so the chain ends deterministically on `"aborted"`.
      if (!timedOut && (abortReasonText !== null || haltStatus === "aborted")) {
        const reason = abortReasonText ?? "aborted";
        const reasonCode = normalizeAbortReasonCode(reason);
        haltStatus = "aborted";
        haltReasonCode = reasonCode;
        haltReasonText = haltReasonText ?? `Workflow aborted (${reason}).`;
        if (!terminalAbortLogged) {
          terminalAbortLogged = true;
          appendLogEntry({
            stepId: "__workflow__",
            pluginId: "workflow-runner",
            action: "abort",
            inputValue: { workflowId: plan.id, completedSteps: completedSteps.size },
            outputValue: null,
            status: "aborted",
            tainted: [...stepTainted.values()].some(Boolean),
            reasonCode,
          });
        }
      }
    } finally {
      clearTimeout(totalTimer);
      if (externalSignal) {
        externalSignal.removeEventListener("abort", onExternalAbort);
      }
      this.ownActiveRuns.delete(activeHandle);
      globalActiveWorkflowRuns.delete(activeHandle);
      resolveSettled();
    }

    const finalStatus: WasmWorkflowRunStatus =
      haltStatus ?? (completedSteps.size === plan.steps.length ? "completed" : "failed");

    return {
      ok: finalStatus === "completed",
      runId,
      workflowId: plan.id,
      status: finalStatus,
      reasonCode: finalStatus === "completed" ? "OK" : haltReasonCode,
      ...(haltReasonText ? { reason: haltReasonText } : {}),
      ...(abortReasonText && !timedOut ? { abortReason: abortReasonText } : {}),
      elapsedMs: Date.now() - wallStartMs,
      totalFuelConsumed,
      stepOutcomes,
      finalOutputs,
      actionLog,
      hmacKey,
      ctlVerification,
    };
  }

  /**
   * Executes a bounded WASI 0.3 (`Wasmtime 46+`) chained untrusted connector stream under this
   * runner's CRL revocation policy, `handsOff` / `gameMode` `< 100 ms` abort kill-switch,
   * bounded CTL pre-flight verification, and immutable `untrusted_external` IFC taint.
   */
  async runWasi03ConnectorStream(
    options: Wasi03PipelineOptions,
    source: AsyncIterable<Wasi03StreamChunkInput> | Iterable<Wasi03StreamChunkInput>,
    runOptions: {
      signal?: AbortSignal;
      onChunk?: (chunk: Wasi03StreamChunk) => Promise<void> | void;
      crl?: WasmRegistryCrl | null;
    } = {},
  ): Promise<Wasi03PipelineRunResult> {
    const runtime = evaluateWasi03RuntimeCapability(options.wasmtimeProbe);
    const pipelineId = options.pipelineId?.trim() || `wasi03-${randomUUID().slice(0, 12)}`;
    const baseFail = (
      status: Wasi03PipelineRunResult["status"],
      reasonCode: Wasi03PipelineRunResult["reasonCode"],
      reason: string,
    ): Wasi03PipelineRunResult => ({
      ok: false,
      pipelineId,
      status,
      reasonCode,
      reason,
      runtime,
      chunks: [],
      finalLabel: {
        integrity: "untrusted_external",
        confidentiality: options.sourceConfidentiality ?? "private_local",
        provenanceChain: [`untrusted:wasi03:source:${options.sourceId}`],
        taintSources: [`wasi03:source:${options.sourceId}`],
        compartments: ["wasi03", "connector"],
      },
      telemetry: {
        chunksIn: 0,
        chunksOut: 0,
        totalBytesIn: 0,
        totalBytesOut: 0,
        peakQueueDepth: 0,
        backpressurePauses: 0,
        totalBackpressureWaitMs: 0,
        taintDowngradeAttemptsBlocked: 0,
        elapsedMs: 0,
      },
    });

    if (this.handsOffActive || this.gameModeActive || runOptions.signal?.aborted) {
      const why = this.handsOffActive
        ? "handsOff"
        : this.gameModeActive
          ? "gameMode"
          : String(runOptions.signal?.reason ?? "signal");
      return baseFail("aborted", "WASI03_ABORTED", `WASI 0.3 connector stream aborted before start (${why}).`);
    }

    const crl = this.getEffectiveCrl(runOptions.crl);
    for (const stage of options.stages) {
      const revoked = isPluginRevoked(crl, { pluginId: stage.pluginId });
      if (revoked.revoked) {
        return baseFail(
          "blocked",
          "WASI03_INVALID_PIPELINE",
          `Stage "${stage.id}" references CRL-revoked plugin "${stage.pluginId}": ${revoked.reason ?? "revoked"}.`,
        );
      }
    }

    const runController = new AbortController();
    let resolveSettled: () => void = () => undefined;
    const settledPromise = new Promise<void>((res) => {
      resolveSettled = res;
    });

    const onExternalAbort = (): void => {
      if (!runController.signal.aborted) {
        runController.abort(runOptions.signal?.reason ?? "signal");
      }
    };
    runOptions.signal?.addEventListener("abort", onExternalAbort, { once: true });

    const activeHandle: ActiveWorkflowRunHandle = {
      runId: pipelineId,
      workflowId: pipelineId,
      pluginIds: new Set(options.stages.map((s) => s.pluginId.toLowerCase())),
      publisherFingerprints: new Set(),
      abort: (reason) => {
        if (!runController.signal.aborted) runController.abort(reason);
      },
      settledPromise,
    };
    this.ownActiveRuns.add(activeHandle);
    globalActiveWorkflowRuns.add(activeHandle);

    try {
      const pipeline = createWasi03ConnectorPipeline({
        ...options,
        pipelineId,
        signal: options.signal,
      });
      return await pipeline.run(source, {
        signal: runController.signal,
        ...(runOptions.onChunk ? { onChunk: runOptions.onChunk } : {}),
      });
    } finally {
      runOptions.signal?.removeEventListener("abort", onExternalAbort);
      this.ownActiveRuns.delete(activeHandle);
      globalActiveWorkflowRuns.delete(activeHandle);
      resolveSettled();
    }
  }

  /**
   * Executes a deterministic, zero-network, fuel-and-memory-metered WASI-0.3 `CodeAct` script
   * wired into this runner's `handsOff` / `GameMode` / `< 100 ms` `killActiveWorkflows` lifecycle.
   */
  async runCodeActScript(options: WasiCodeActRunOptions): Promise<WasiCodeActRunResult> {
    if (this.handsOffActive || this.gameModeActive || options.signal?.aborted) {
      const why = this.handsOffActive
        ? "handsOff"
        : this.gameModeActive
          ? "gameMode"
          : String(options.signal?.reason ?? "signal");
      const abortController = new AbortController();
      abortController.abort(why);
      return executeWasiCodeAct({ ...options, signal: abortController.signal });
    }
    const runController = new AbortController();
    let resolveSettled: () => void = () => undefined;
    const settledPromise = new Promise<void>((res) => {
      resolveSettled = res;
    });
    const onExternalAbort = (): void => {
      if (!runController.signal.aborted) {
        runController.abort(options.signal?.reason ?? "signal");
      }
    };
    options.signal?.addEventListener("abort", onExternalAbort, { once: true });

    const runId = options.runId ?? `codeact-${randomUUID().slice(0, 8)}`;
    const activeHandle: ActiveWorkflowRunHandle = {
      runId,
      workflowId: "wasi-codeact",
      pluginIds: new Set(["wasi-codeact"]),
      publisherFingerprints: new Set(),
      abort: (reason) => {
        if (!runController.signal.aborted) runController.abort(reason);
      },
      settledPromise,
    };
    this.ownActiveRuns.add(activeHandle);
    globalActiveWorkflowRuns.add(activeHandle);

    try {
      return await executeWasiCodeAct({
        ...options,
        runId,
        signal: runController.signal,
      });
    } finally {
      options.signal?.removeEventListener("abort", onExternalAbort);
      this.ownActiveRuns.delete(activeHandle);
      globalActiveWorkflowRuns.delete(activeHandle);
      resolveSettled();
    }
  }
}

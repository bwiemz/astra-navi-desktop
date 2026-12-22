import type { BoundedCtlVerificationResult } from "../formalPolicySeam.ts";
import type { PluginManifest } from "../pluginSdk.ts";
import type { ToolSequenceGuard } from "../riskRules/sequenceGuard.ts";
import type {
  WasmActiveProcessRegistry,
  WasmPluginExecuteOptions,
} from "../wasmPluginHost.ts";
import type {
  WasmCapabilityDiff,
  WasmCapabilityLockEntry,
  WasmCapabilityLockfile,
  WasmRegistryCrl,
} from "../wasmRegistry.ts";

/**
 * Pure type definitions for `wasmWorkflowRunner` (zero runtime imports/exports).
 */

export type WasmWorkflowStepCapability =
  | "read_untrusted"
  | "network"
  | "write_vfs"
  | "sensitive_data"
  | "pure_compute";

export type WasmWorkflowActionStatus =
  | "ok"
  | "error"
  | "blocked"
  | "aborted"
  | "timeout"
  | "fuel_exhausted";

export type WasmWorkflowRunStatus =
  | "completed"
  | "blocked"
  | "failed"
  | "aborted"
  | "timeout"
  | "fuel_exhausted"
  | "invalid";

export type WasmWorkflowReasonCode =
  | "OK"
  | "MAX_STEPS_EXCEEDED"
  | "MAX_CONCURRENCY_EXCEEDED"
  | "INVALID_WORKFLOW"
  | "DAG_CYCLE_DETECTED"
  | "INVALID_BINDING_REFERENCE"
  | "BINDING_SIZE_EXCEEDED"
  | "BINDING_DEPTH_EXCEEDED"
  | "RAW_HOST_HANDLE_FORBIDDEN"
  | "PLUGIN_REVOKED"
  | "PUBLISHER_REVOKED"
  | "UNAPPROVED_PLUGIN"
  | "CAPABILITY_DIFF_UNAPPROVED"
  | "SEQUENCE_GUARD_BLOCKED"
  | "TAINTED_PRIVILEGED_STEP_BLOCKED"
  | "CTL_PREFLIGHT_BLOCKED"
  | "STEP_EXECUTION_ERROR"
  | "FUEL_EXHAUSTED"
  | "TIMEOUT"
  | "ABORTED_HANDS_OFF"
  | "ABORTED_REVOCATION"
  | "ABORTED_GAME_MODE"
  | "ABORTED_SIGNAL"
  | "ABORTED_MANUAL";

// ---------- Pipeline Types ----------

export interface WasmWorkflowStepSpec {
  id: string;
  pluginId: string;
  pluginVersion?: string;
  publisherFingerprintSha256?: string;
  action: string;
  dependsOn?: readonly string[];
  capabilities: readonly WasmWorkflowStepCapability[];
  input?: Record<string, unknown>;
  /**
   * Typed JSON input bindings referencing `$input.<path>` or `$steps.<stepId>.<path>`.
   * Keys are destination top-level property names on the step's input JSON object.
   */
  inputBindings?: Readonly<Record<string, string>>;
  maxFuel?: number;
  timeoutMs?: number;
  /** Optional capability metadata checked against `capabilityLockfile` (MCP03). */
  candidateCapabilities?: WasmCapabilityLockEntry;
  /** Explicit user confirmation overriding a capability diff on this step. */
  capabilityDiffApproved?: boolean;
  /** Explicit human confirmation barrier attached to this step for pre-flight CTL verification. */
  humanConfirmed?: boolean;
  /** Optional explicit confirmation barrier flag (no side effects; confirms upstream taint). */
  isConfirmationBarrier?: boolean;
  /** Forbidden untrusted fields detected and hard-rejected if present. */
  preopens?: unknown;
  dirPreopens?: unknown;
  wasiArgs?: readonly string[];
}

export interface WasmWorkflowDefinition {
  id: string;
  name?: string;
  mode?: "sequential" | "dag";
  steps: readonly WasmWorkflowStepSpec[];
  maxConcurrentSteps?: number;
  totalTimeoutMs?: number;
  totalFuelBudget?: number;
  maxBindingBytes?: number;
}

export interface WasmStepExecutionRequest {
  runId: string;
  workflowId: string;
  stepId: string;
  stepIndex: number;
  pluginId: string;
  pluginVersion?: string;
  publisherFingerprintSha256?: string;
  action: string;
  input: Readonly<Record<string, unknown>>;
  capabilities: readonly WasmWorkflowStepCapability[];
  tainted: boolean;
  fuelBudget: number;
  timeoutMs: number;
  signal: AbortSignal;
}

export interface WasmStepExecutionResponse {
  ok: boolean;
  output?: Record<string, unknown>;
  fuelConsumed?: number;
  error?: string;
  aborted?: boolean;
  outputTainted?: boolean;
}

export type WasmStepExecutor = (
  request: WasmStepExecutionRequest,
) => Promise<WasmStepExecutionResponse>;

export interface WasmStepOutcome {
  stepId: string;
  pluginId: string;
  action: string;
  status: WasmWorkflowActionStatus;
  tainted: boolean;
  fuelConsumed: number;
  durationMs: number;
  output?: Record<string, unknown>;
  reasonCode: WasmWorkflowReasonCode;
  reason?: string;
  capabilityDiff?: WasmCapabilityDiff;
}

// ---------- Tamper-Evident HMAC-Chained WorkflowActionLog ----------

export interface WorkflowActionLogEntry {
  stepIndex: number;
  stepId: string;
  pluginId: string;
  action: string;
  inputSha256: string;
  outputSha256: string;
  status: WasmWorkflowActionStatus;
  tainted: boolean;
  timestampMs: number;
  prevHash: string;
  hmac: string;
  reasonCode: WasmWorkflowReasonCode;
}

export interface WorkflowActionLog {
  runId: string;
  workflowId: string;
  genesisHash: string;
  entries: WorkflowActionLogEntry[];
}

export interface VerifyWorkflowActionLogResult {
  valid: boolean;
  brokenAtIndex?: number;
  reason?: string;
}

// ---------- Internal Validated Plan & Active Run Handle ----------

export interface ValidatedWorkflowPlan {
  id: string;
  mode: "sequential" | "dag";
  steps: readonly WasmWorkflowStepSpec[];
  stepById: ReadonlyMap<string, WasmWorkflowStepSpec>;
  effectiveDeps: ReadonlyMap<string, readonly string[]>;
  ancestors: ReadonlyMap<string, ReadonlySet<string>>;
  maxConcurrentSteps: number;
  totalTimeoutMs: number;
  totalFuelBudget: number;
  maxBindingBytes: number;
}

export interface ActiveWorkflowRunHandle {
  runId: string;
  workflowId: string;
  pluginIds: ReadonlySet<string>;
  publisherFingerprints: ReadonlySet<string>;
  abort: (reason: string) => void;
  settledPromise: Promise<void>;
}

// ---------- Runner Options & Results ----------

export interface KillActiveWorkflowsResult {
  matched: number;
  killed: number;
  elapsedMs: number;
  runIds: string[];
  reason: string;
}

export interface WasmWorkflowRunnerOptions {
  /** Injected WASI component step executor (cleanly compatible with `WasmPluginHost`). */
  executor: WasmStepExecutor;
  /** Optional shared `ToolSequenceGuard` (defaults to a fresh per-run strict `blockCritical: true` guard). */
  sequenceGuard?: ToolSequenceGuard;
  /** Optional signed registry CRL (or dynamic getter). */
  crl?: WasmRegistryCrl | null;
  getCrl?: () => WasmRegistryCrl | null | undefined;
  /** Optional MCP03 capability lockfile enforcing zero silent privilege escalation. */
  capabilityLockfile?: WasmCapabilityLockfile | ReadonlyMap<string, WasmCapabilityLockEntry> | null;
  /** Optional candidate capability resolver for steps that omit inline `candidateCapabilities`. */
  resolveCandidateCapabilities?: (step: WasmWorkflowStepSpec) => WasmCapabilityLockEntry | null | undefined;
  /** Optional `WasmActiveProcessRegistry` notified on `killActiveWorkflows` / revocation. */
  activeProcessRegistry?: WasmActiveProcessRegistry;
  /** Initial `handsOff` state (default `false`). */
  handsOff?: boolean;
  /** Initial `gameMode` state (default `false`). */
  gameMode?: boolean;
  /** Optional clock provider for deterministic tests. */
  nowMs?: () => number;
}

export interface RunWasmWorkflowOptions {
  /** Initial typed JSON input exposed as `$input` to step bindings. */
  workflowInput?: Record<string, unknown>;
  /** Mark initial input as already tainted (e.g. from external/untrusted source). */
  initialTainted?: boolean;
  /** Optional external `AbortSignal` hooked into the workflow kill-switch. */
  signal?: AbortSignal;
  /** Optional per-run CRL override merged with runner CRL & live revocations. */
  crl?: WasmRegistryCrl | null;
}

export interface WasmWorkflowRunResult {
  ok: boolean;
  runId: string;
  workflowId: string;
  status: WasmWorkflowRunStatus;
  reasonCode: WasmWorkflowReasonCode;
  reason?: string;
  abortReason?: string;
  elapsedMs: number;
  totalFuelConsumed: number;
  stepOutcomes: Readonly<Record<string, WasmStepOutcome>>;
  finalOutputs: Readonly<Record<string, Record<string, unknown>>>;
  actionLog: WorkflowActionLog;
  /** Ephemeral 256-bit per-run HMAC-SHA256 key for verifying `actionLog`. */
  hmacKey: Buffer;
  /** Pre-flight bounded CTL model-checking result over the `<= 16`-step workflow DAG. */
  ctlVerification?: BoundedCtlVerificationResult;
}

// ---------- Host Adapter Bundle ----------

export interface ResolvedWasmHostPluginBundle {
  manifest: PluginManifest;
  entryBytes: Uint8Array;
  baseExecuteOptions: Omit<
    WasmPluginExecuteOptions,
    "manifest" | "entryBytes" | "action" | "input" | "fuel" | "timeoutMs" | "signal"
  >;
}

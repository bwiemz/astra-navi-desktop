import { join } from "node:path";
import { z } from "zod";
import type { ActionOutcome } from "../actionLog.ts";
import type { DataRoutingPolicy } from "../dataRoutingPolicy.ts";
import type {
  CrashRecoveryDecision,
  DurableExecutionStore,
  ExternalProbeSpec,
  ExternalStateProbe,
  VerifiedOutcome,
} from "../durableCheckpoints.ts";
import type { EncryptedStore } from "../encryptedStore.ts";
import type { ExclusionPolicy } from "../exclusionPolicy.ts";
import type { BoundedCtlVerificationResult } from "../formalPolicySeam.ts";
import type { ModelCallGate } from "../modelCallGate.ts";
import type { PolicyContext, Verdict } from "../permissions.ts";
import type { PlatformAdapter } from "../platform/adapter.ts";
import type { VisualCaptureTarget } from "../riskRules.ts";
import { SealedDocument } from "../sealedFile.ts";
import type {
  EditorLspBridge,
  McpSemanticBridge,
  NativeBrowserDomClient,
  PipeWireAudioBridge,
  SemanticResolver,
} from "../semanticBridge.ts";
import type {
  FlowFixerLocalization,
  ObservedGuiState,
  VigilShieldVerdict,
} from "../vigilEfsmRepair.ts";
import type {
  WorkflowPreCheck,
  WorkflowRecorder,
  WorkflowSpec,
  WorkflowStep,
} from "../workflowRecorder.ts";

export interface ExternalStepEffectDescriptor {
  effectKind: string;
  target?: string;
  probeSpec?: ExternalProbeSpec;
  idempotencyKey?: string;
}

export interface WorkflowStepExecutionResult {
  stepId: string;
  index: number;
  ok: boolean;
  repaired: boolean;
  output?: string;
  reason?: string;
  /** The run was stopped (cancelled, paused or timed out) while this step ran or before it. */
  cancelled?: boolean;
  /**
   * With `cancelled`: this step's tool had been called when the run stopped, so what it does
   * may have partly happened. Without it, a cancelled step never started.
   */
  reachedTool?: boolean;
  /** True when crash-recovery probe confirmed this external step was already applied before restart. */
  recoveredByProbe?: boolean;
  /** External completion receipt recorded or recovered for this step. */
  receipt?: unknown;
  /** True when this step was escalated to user approval after an indeterminate crash. */
  waitingApproval?: boolean;
  crashRecoveryWarning?: string;
}

/** Exactly what one step runs: the tool and the input it is handed, nothing merged in later. */
export interface WorkflowStepInvocation {
  tool: string;
  input: Record<string, unknown>;
}

/**
 * The user's yes to one step, as the executor receives it. It covers one call of
 * `invocation.tool` with exactly `invocation.input`, put to the user as `title`/`detail`.
 */
export interface ApprovedStepInvocation {
  approvalKey: string;
  invocation: WorkflowStepInvocation;
  title: string;
  detail: string;
}

/** What `WorkflowRunner.previewStep` reports for one step, without running anything. */
export interface WorkflowStepPreview {
  index: number;
  stepId: string;
  ok: boolean;
  reason?: string;
  invocation?: WorkflowStepInvocation;
  /** The invocation spelled out in full, as the approval question shows it. */
  exactAction?: string;
  decision?: "allow" | "ask";
  /** True when the gate rates what this step does as sensitive: its question must be clicked, never answered with Enter. */
  sensitive?: boolean;
  /** Pass this in `approvedStepIds` to approve this step, and only while its content is unchanged. */
  approvalKey?: string;
}

export interface WorkflowExecutionResult {
  ok: boolean;
  runId?: string;
  workflowId: string;
  version: number;
  llmCalls: number;
  repaired: boolean;
  stepResults: WorkflowStepExecutionResult[];
  workflow?: WorkflowSpec;
  reason?: string;
  /** The run was stopped before it finished (`reason` says why); no step after it ran. */
  cancelled?: boolean;
  /** True when crash-recovery escalated an indeterminate external step to explicit user approval. */
  waitingApproval?: boolean;
  crashRecoveryWarning?: string;
  /** Durable verified outcomes produced or recovered during this workflow run. */
  verifiedOutcomes?: VerifiedOutcome[];
  /** Symbolic FlowFixer root-cause localization when a workflow run fails. */
  rootCause?: FlowFixerLocalization;
  /** Vigil EFSM verdicts captured for guarded steps during this run. */
  vigilVerdicts?: VigilShieldVerdict[];
  /** Phase v5.1 pre-flight bounded CTL model-checking verification result. */
  ctlVerification?: BoundedCtlVerificationResult;
}

export interface RepairContext {
  workflow: WorkflowSpec;
  stepIndex: number;
  step: WorkflowStep;
  failureReason: string;
  attempt: number;
  /** Live observed GUI state (when provided by `observeGuiState`) for MemoryRepair selector patching. */
  observedGuiState?: ObservedGuiState;
  /** Symbolic FlowFixer localization for the current failure trace. */
  rootCause?: FlowFixerLocalization;
}

export type RepairModelFn = (ctx: RepairContext) => Promise<Record<string, unknown> | string>;

export type RepairApprovalFn = (ctx: {
  workflow: WorkflowSpec;
  originalStep: WorkflowStep;
  patchedStep: WorkflowStep;
  verdict: Verdict;
  /** Exactly what the patched step runs if this is approved. */
  invocation?: WorkflowStepInvocation;
  exactAction?: string;
  /** Human-readable selector diff between originalStep and patchedStep. */
  diff?: string;
}) => Promise<boolean> | boolean;

export type WorkflowStepExecutor = (ctx: {
  workflow: WorkflowSpec;
  step: WorkflowStep;
  renderedArgs: Record<string, string | number | boolean>;
  params: Readonly<Record<string, unknown>>;
  dryRun: boolean;
  policyContext?: PolicyContext;
  onOutsideText?: () => void;
  /** A tool in this step pictured the screen (a window off the safe-window allowlist). */
  onVisualTaint?: (seen: VisualCaptureTarget) => void;
  /** Index of the step in the workflow. */
  stepIndex?: number;
  /** The exact call the runner judged. An executor must run this and nothing else. */
  invocation?: WorkflowStepInvocation;
  /** Present when the user approved `invocation`; absent when no question was needed. */
  approved?: ApprovedStepInvocation;
  /** Aborts when the run is paused, cancelled or timed out. */
  signal?: AbortSignal;
}) => Promise<{ ok: boolean; output?: string; error?: string; receipt?: unknown }>;

export interface WorkflowWindowInfo {
  id?: string;
  title: string;
  app?: string;
  pid?: number;
  active?: boolean;
  minimized?: boolean;
}

export interface WorkflowCheckDeps {
  semanticResolver?: SemanticResolver;
  platformAdapter?: PlatformAdapter;
  mcpBridge?: McpSemanticBridge;
  editorLsp?: EditorLspBridge;
  browserDom?: NativeBrowserDomClient;
  pipeWire?: PipeWireAudioBridge;
  getWindows?: () => Promise<readonly WorkflowWindowInfo[]>;
  checkSelector?: (
    check: Extract<WorkflowPreCheck, { kind: "selector_present" }>,
    resolver?: SemanticResolver,
  ) => Promise<boolean | { ok: boolean; reason?: string }>;
  accessibilityControls?: (
    target: { pid?: number; title?: string },
    words?: string,
  ) => Promise<{ controls: readonly { name?: string; kind?: string; role?: string; hidden?: boolean }[] }>;
  screenshotInspect?: (
    check: Extract<WorkflowPreCheck, { kind: "selector_present" }>,
  ) => Promise<boolean | { ok: boolean; reason?: string }>;
  evaluateCustomCheck?: (
    check: Extract<WorkflowPreCheck, { kind: "custom" }>,
  ) => Promise<boolean | { ok: boolean; reason?: string }>;
}

export interface StepApprovalContext {
  workflow: WorkflowSpec;
  stepIndex: number;
  step: WorkflowStep;
  toolName: string;
  renderedArgs: Record<string, string | number | boolean>;
  renderedCommand?: string;
  renderedAction?: string;
  verdict: Verdict;
  /**
   * Exactly what runs if this is approved; null when the step names nothing to run (no tool,
   * command or supported action), which the daemon's executor then refuses.
   */
  invocation: WorkflowStepInvocation | null;
  /** The invocation spelled out in full (tool, target, text): show this to the user. */
  exactAction: string;
  /** The plain question for the invocation, as the tool's own gate would put it. */
  summary: { title: string; detail: string; note: string | null };
  /** Identifies this step of this workflow with exactly this content. */
  approvalKey: string;
  /** Aborts when the run is paused, cancelled or timed out: withdraw the question then. */
  signal?: AbortSignal;
  /**
   * Call before answering no when the question could not be put to anyone (no window to show
   * it in, or nobody answered): the step is then written down as refused, not as declined.
   */
  noteNobodyToAsk?: () => void;
}

export type StepApprovalFn = (ctx: StepApprovalContext) => Promise<boolean> | boolean;

/**
 * One MCP or plugin step for her action record: what it called (never what it was given),
 * how it ended, and whether the user was asked. See `WorkflowRunnerOptions.recordExternalStep`.
 */
export interface ExternalStepRecord {
  tool: string;
  input: Readonly<Record<string, unknown>>;
  outcome: ActionOutcome;
  asked: boolean;
  dryRun?: boolean;
}

/** The key her workflow exports are signed with, sealed; top-level so key rotation re-seals it. */
export const WORKFLOW_SIGNING_KEY_FILE = "workflows-signing-key.enc";

/**
 * The key her workflow exports are signed with is there but does not hold a key. No new key is
 * made over it: a new one would lose it, and every workflow it signed would stop verifying.
 */
export class WorkflowSigningKeyUnreadableError extends Error {
  constructor(fileName: string, cause?: unknown) {
    super(
      `The key her workflow exports are signed with ("${fileName}") cannot be read, so no new ` +
        "key was made over it, and no workflow can be exported. To start over, move that file " +
        "out of her data folder: a new key is made at the next export, and the workflows the " +
        "old key signed will no longer verify.",
      { cause },
    );
    this.name = "WorkflowSigningKeyUnreadableError";
  }
}

/** The signing key's document: sealed, with the file an older version kept readable. */
export function signingKeyDocument(dataDir: string, enc: EncryptedStore): SealedDocument {
  return new SealedDocument(
    join(dataDir, "workflows", ".signing-key.json"),
    enc,
    WORKFLOW_SIGNING_KEY_FILE,
  );
}

export interface WorkflowRunnerOptions extends WorkflowCheckDeps {
  dataDir?: string;
  /**
   * Seals the signing key (and, through the recorder it makes, the workflows). The daemon
   * always gives one; without it (her test rigs) they stay plain files under `workflows/`.
   */
  encryptedStore?: EncryptedStore | null;
  workspaceDir?: string;
  recorder?: WorkflowRecorder;
  policyContext?: () => PolicyContext;
  stepExecutor?: WorkflowStepExecutor;
  approveStep?: StepApprovalFn;
  /**
   * Writes an MCP or plugin step that ended before its executor ran it (refused by the gate,
   * declined or unanswered, stopped while asked) to her action record. The daemon's executor
   * writes down the ones it runs.
   */
  recordExternalStep?: (record: ExternalStepRecord) => void;
  repairModel?: RepairModelFn;
  approveRepair?: RepairApprovalFn;
  endpointUrl?: string;
  apiKey?: string;
  model?: string;
  maxRepairAttempts?: number;
  /** Consent & cost-audit gate required for any off-machine repair model call (`O-5`). */
  modelCallGate?: ModelCallGate;
  /** Data routing policy evaluated before any off-machine repair call (`O-5`). */
  dataRoutingPolicy?: DataRoutingPolicy;
  /** Exclusion policy evaluated before any off-machine repair call (`O-5`). */
  exclusionPolicy?: ExclusionPolicy;
  /** Returns true when the active session has read local-only data (`sessionReadLocalOnly`). */
  isSessionLocalOnly?: () => boolean;
  /** Home directory used for routing rules and cloud text scrubbing. */
  home?: string;
  /** OS username scrubbed from cloud-bound repair payloads. */
  userName?: string;
  trustedPublicKeysPem?: readonly string[];
  signingKeyPair?: { publicKeyPem: string; privateKeyPem: string };
  fetchImpl?: typeof fetch;
  now?: () => Date;
  /** Optional durable checkpoint JSON path (persisted via `writeFileDurably`). */
  checkpointStatePath?: string;
  /** Optional shared `DurableExecutionStore` instance. */
  durableStore?: DurableExecutionStore;
  /** Optional external state probes registered for crash-recovery reconciliation. */
  externalProbes?: Readonly<Record<string, ExternalStateProbe>>;
  /** Optional live GUI state observer used by the H2.1b Vigil EFSM shield before GUI steps. */
  observeGuiState?: (ctx: {
    workflow: WorkflowSpec;
    step: WorkflowStep;
    stepIndex: number;
  }) => Promise<ObservedGuiState | null | undefined> | ObservedGuiState | null | undefined;
  /** Enables/disables the H2.1b Vigil EFSM symbolic GUI state-machine shield (default: true). */
  enableVigilEfsm?: boolean;
}

/**
 * Where a stopped run carries on, and what its steps had read by then. The outside-text and
 * screen flags travel with the step index, so a resumed run judges its next step exactly as
 * the unbroken run would have. Only the runner makes these (frozen, and known to it): a resume
 * that brings no checkpoint it made is judged as having read outside text and seen the screen.
 * Kept in memory by whoever queued the run; nothing of it is written to disk.
 */
export interface WorkflowRunCheckpoint {
  readonly workflowId: string;
  /** First step not finished yet. */
  readonly nextStep: number;
  /** A step of the run read text from outside (a file, a page, an MCP or plugin answer). */
  readonly outsideText: boolean;
  /** A step of the run pictured the screen, and what. */
  readonly visualTaint: VisualCaptureTarget | null;
}

export const issuedCheckpoints = new WeakSet<WorkflowRunCheckpoint>();

export function issueCheckpoint(state: WorkflowRunCheckpoint): WorkflowRunCheckpoint {
  const checkpoint = Object.freeze({
    ...state,
    visualTaint: state.visualTaint ? Object.freeze({ ...state.visualTaint }) : null,
  });
  issuedCheckpoints.add(checkpoint);
  return checkpoint;
}

/** What a run that cannot say what its earlier steps read is judged as having seen. */
export const UNKNOWN_EARLIER_SCREEN: VisualCaptureTarget = Object.freeze({ source: "screen" });

export interface ExecuteWorkflowOptions {
  approveStep?: StepApprovalFn;
  repairModel?: RepairModelFn;
  approveRepair?: RepairApprovalFn;
  maxRepairAttempts?: number;
  /**
   * A preview or other run that must report a failed step as failed: never repair it and
   * never persist the workflow, whatever repair model or endpoint the runner has.
   */
  noRepair?: boolean;
  dryRun?: boolean;
  enforcedPathGlobs?: readonly string[];
  enforcedHome?: string;
  enforcedWorkspace?: string;
  policyContext?: PolicyContext | (() => PolicyContext);
  onOutsideText?: () => void;
  /**
   * A step pictured the screen. The steps after it are gated as visually tainted, and the
   * caller (her conversation, when she runs it) latches too: its output may hold what was seen.
   */
  onVisualTaint?: (seen: VisualCaptureTarget) => void;
  /** Stops the run: checked before every step and repair, and handed to the step being run. */
  signal?: AbortSignal;
  /**
   * Awaited before every step and every repair attempt, before the stop check. A hold for his
   * words waits here: the step in flight finishes, and none starts until this resolves.
   */
  beforeStep?: (index: number) => Promise<void>;
  /**
   * First step to run (0-based). Without `resumeFrom` what the earlier steps read is not known,
   * so a run that starts past step 0 is judged as having read outside text and seen the screen.
   */
  startAtStep?: number;
  /** Carry on from where a stopped run of this workflow got to, with what it had read. */
  resumeFrom?: WorkflowRunCheckpoint;
  /** Called with the run's state whenever it changes: a step finished, or read something. */
  onCheckpoint?: (checkpoint: WorkflowRunCheckpoint) => void;
  /** Called after each step that finished successfully. */
  onStepComplete?: (stepIndex: number) => void;
  /** Durable run id (auto-generated when omitted; pass an existing runId to resume after crash). */
  runId?: string;
  /** Optional mission id associated with this workflow run for VerifiedOutcome attribution. */
  missionId?: string;
  /** Optional task id associated with this workflow run. */
  taskId?: string;
  /** Optional queue job id linked to this workflow run. */
  jobId?: string;
  /**
   * Marks an unattended background workflow run (`T-5b`): automatically enforces
   * `ToolSequenceGuard` `blockCritical: true` on the shared guard so critical
   * private-read -> egress pairs hard-block even when steps were pre-approved.
   */
  unattended?: boolean;
  /** Alias for `unattended` on queued/background workflow runs. */
  background?: boolean;
  /** Optional external probe overrides used during crash-recovery reconciliation before retry. */
  externalProbes?: Readonly<Record<string, ExternalStateProbe>>;
  /** Optional live GUI state observer override for the H2.1b Vigil EFSM shield. */
  observeGuiState?: WorkflowRunnerOptions["observeGuiState"];
  /** Enables/disables the H2.1b Vigil EFSM symbolic GUI state-machine shield for this run. */
  enableVigilEfsm?: boolean;
  /** Optional fallback external probe when no probe matches by kind. */
  fallbackExternalProbe?: ExternalStateProbe;
  /**
   * Optional custom classifier returning external side-effect metadata + probe spec for a step.
   * Return `null` for pure/read-only steps. When omitted, mutating/external tools are fenced
   * automatically.
   */
  describeExternalEffect?: (ctx: {
    workflow: WorkflowSpec;
    step: WorkflowStep;
    stepIndex: number;
    invocation: WorkflowStepInvocation | null;
    renderedArgs: Record<string, string | number | boolean>;
    renderedCommand?: string;
    renderedAction?: string;
  }) => ExternalStepEffectDescriptor | null;
  /** Explicit user decision resolving a step escalated to `waiting_approval` after a crash. */
  crashRecoveryDecision?: CrashRecoveryDecision & { stepIndex: number };
  /** Forces workflow repair calls to remain local-only when the session read local-only data. */
  sessionReadLocalOnly?: boolean;
  /** Explicit step IDs already confirmed by the owner for pre-flight bounded CTL verification. */
  confirmedStepIds?: readonly string[];
}

export const AstraWorkflowBundleSchema = z.object({
  schema: z.literal("astra.workflow.v1"),
  exportedAt: z.string(),
  workflow: z.record(z.string(), z.unknown()),
  digestSha256: z.string().regex(/^(?:[0-9a-f]{64}|sha256:[0-9a-f]{16}-[0-9a-f]{16}-[0-9a-f]{16}-[0-9a-f]{16})$/),
  signerPublicKeyPem: z.string().min(1),
  signature: z.string().min(1),
});
export type AstraWorkflowBundle = z.infer<typeof AstraWorkflowBundleSchema>;

export class RepairModelUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RepairModelUnavailableError";
  }
}

/**
 * The approver's answer, or false the moment `signal` aborts: a question nobody answers must
 * not keep a paused, cancelled or timed-out run (and its queue slot) waiting.
 */
export async function answerUnlessStopped(
  answer: Promise<boolean> | boolean,
  signal: AbortSignal | undefined,
): Promise<boolean> {
  const pending = Promise.resolve(answer);
  if (!signal) return (await pending) === true;
  if (signal.aborted) {
    void pending.catch(() => undefined);
    return false;
  }
  let onAbort: (() => void) | undefined;
  const stopped = new Promise<false>((resolve) => {
    onAbort = () => resolve(false);
    signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    const result = await Promise.race([pending, stopped]);
    // An answer that comes (or fails) after the stop is ignored.
    if (signal.aborted) void pending.catch(() => undefined);
    return result === true;
  } finally {
    if (onAbort) signal.removeEventListener("abort", onAbort);
  }
}

/** Why a run stopped, from its abort signal, in words for the step result. */
export function stoppedReason(signal: AbortSignal): string {
  const raw: unknown = signal.reason;
  const why = raw instanceof Error ? raw.message : typeof raw === "string" ? raw : "";
  return `Stopped: ${why || "the run was aborted."}`;
}

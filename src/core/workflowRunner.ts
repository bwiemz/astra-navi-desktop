import { AsyncLocalStorage } from "node:async_hooks";
import {
  createHash,
  generateKeyPairSync,
  randomUUID,
  sign,
  timingSafeEqual,
  verify,
} from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { access, lstat, mkdir, readFile, rmdir } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, parse, relative, resolve } from "node:path";
import { z } from "zod";
import type { AstraDaemon } from "../daemon/runtime.ts";
import type { ActionOutcome } from "./actionLog.ts";
import {
  AgentQueueManager,
  setDefaultWorkspaceWorkflowRuntime,
  type QueuedTaskWords,
} from "./agentQueueCore.ts";
import { createTools, pluginExecutorKey, type ToolHost } from "./agentTools.ts";
import { createRlmPythonReplTools } from "./rlmPythonRepl.ts";
import {
  arePathsAllowedByGlobs,
  extractPolicyRequestPaths,
} from "./capabilityGrants.ts";
import { desktopLayout } from "./desktop.ts";
import { createDesktopTools } from "./desktopTools.ts";
import {
  DataRoutingPolicy,
  DataRoutingPolicyViolationError,
} from "./dataRoutingPolicy.ts";
import {
  buildDeterministicIdempotencyKey,
  computeCanonicalInputsHash,
  DurableExecutionStore,
  getResumableCheckpoints,
  listVerifiedOutcomes,
  scrubDurableText,
  scrubDurableValue,
  SEALED_DURABLE_EXECUTION_FILE,
  setDefaultDurableExecutionStore,
  type CrashRecoveryDecision,
  type DurableWorkflowRunCheckpoint,
  type ExternalProbeSpec,
  type ExternalStateProbe,
  type ReconcileAfterRestartOptions,
  type ReconciliationReport,
  type ResumableCheckpointSummary,
  type VerifiedOutcome,
} from "./durableCheckpoints.ts";
import { writeFileDurably } from "./durableFile.ts";
import type { EncryptedStore } from "./encryptedStore.ts";
import {
  collectOffMachinePrivacySignals,
  ExclusionPolicy,
  findExclusionPolicyViolation,
  type PrivacySignalBuckets,
} from "./exclusionPolicy.ts";
import type { Fleet, Machine } from "./fleet.ts";
import {
  verifyWorkflowDagBoundedCtl,
  type BoundedCtlVerificationResult,
  type PlannedActionGraphNode,
} from "./formalPolicySeam.ts";
import { createFleetTools } from "./fleetTools.ts";
import { createHandsTools } from "./handsTools.ts";
import { createOrchestrationTools } from "./orchestrationTools.ts";
import { scrubTextForCloud } from "./hybridPipeline.ts";
import {
  IsolatedWorkspaceManager,
  WorkspaceInputEventSchema,
  WorkspaceMountSpecSchema,
} from "./isolatedWorkspace.ts";
import { assertExportTargetOutsideDataDir } from "./exportFiles.ts";
import { searchEverywhere } from "./knowledge.ts";
import { createKnowledgeTools } from "./knowledgeTools.ts";
import {
  detectMemoryPoisoning,
  MemoryContractError,
  type ProvenanceClass,
} from "./memory.ts";
import {
  noGateRefusal,
  OffMachineRefusedError,
  serverCallTarget,
  type ModelCallGate,
  type ModelCallPermit,
} from "./modelCallGate.ts";
import { openNoFollow } from "./noFollowOpen.ts";
import { classifyInferenceEndpoint } from "./openaiBackend.ts";
import { forgetListed, OPERATE_ACTIONS } from "./operateRules.ts";
import { deckLogFile, herPrivateDirs } from "./paths.ts";
import {
  changesSomething,
  noteToolSequence,
  TOOLS,
  toolVerdict,
  type PolicyContext,
  type Verdict,
} from "./permissions.ts";
import type { PlatformAdapter } from "./platform/adapter.ts";
import { createPhoneTools } from "./phoneTools.ts";
import { resolvePluginTool } from "./pluginSdk.ts";
import {
  isBankingWindowTitle,
  isPrivateAppName,
  isPrivateWindowTitle,
} from "./privacyDefaults.ts";
import { isLocalOnlyLocality } from "./providers/types.ts";
import { describeRequest } from "./requestWords.ts";
import {
  isDarwinRootSystemSymlink,
  isPrivatePath,
  isSensitivePath,
  resolvePath,
  type ToolSequenceClassifyOptions,
  type ToolSequenceEvaluation,
  type ToolSequenceGuard,
  type VisualCaptureTarget,
} from "./riskRules.ts";
import { SealedDocument } from "./sealedFile.ts";
import { withoutSecrets } from "./secrets.ts";
import {
  SemanticResolver,
  type EditorLspBridge,
  type McpSemanticBridge,
  type NativeBrowserDomClient,
  type PipeWireAudioBridge,
} from "./semanticBridge.ts";
import { createShipTools } from "./shipTools.ts";
import { diffWorkflows, type WorkflowDiffResult } from "./textDiff.ts";
import { carryOnRunAfterRestart } from "./turnBudget.ts";
import {
  VigilEfsmShield,
  detectUiSelectorDrift,
  extractEfsmFromWorkflow,
  localizeWorkflowRootCause,
  proposeMemoryRepairPatch,
  type FlowFixerLocalization,
  type ObservedGuiState,
  type ObservedUiElement,
  type StepTraceOutcome,
  type VigilEfsmModel,
  type VigilShieldVerdict,
} from "./vigilEfsmRepair.ts";
import { hasUnseen } from "./unseen.ts";
import { sanitizeVisionOutput } from "./visionSidecar.ts";
import { readWebPage } from "./web.ts";
import {
  compileSafeRegex,
  computeWorkflowDigest,
  FORBIDDEN_PARAM_NAMES,
  normalizeMultiCueSelector,
  OCR_FALLBACK_MATCH_MODES,
  OCR_FALLBACK_REGIONS,
  RELATIVE_ANCHOR_RELATIONS,
  WorkflowRecorder,
  WorkflowSpecSchema,
  WorkflowStepSchema,
  type OcrFallbackCue,
  type RecordStepInput,
  type RelativeAnchor,
  type StartRecordingOptions,
  type WorkflowPreCheck,
  type WorkflowSpec,
  type WorkflowStep,
} from "./workflowRecorder.ts";
import { sameOriginRedirectsOnly } from "./sameOriginFetch.ts";

export { getResumableCheckpoints, listVerifiedOutcomes };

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
function signingKeyDocument(dataDir: string, enc: EncryptedStore): SealedDocument {
  return new SealedDocument(
    join(dataDir, "workflows", ".signing-key.json"),
    enc,
    WORKFLOW_SIGNING_KEY_FILE,
  );
}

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

const issuedCheckpoints = new WeakSet<WorkflowRunCheckpoint>();

function issueCheckpoint(state: WorkflowRunCheckpoint): WorkflowRunCheckpoint {
  const checkpoint = Object.freeze({
    ...state,
    visualTaint: state.visualTaint ? Object.freeze({ ...state.visualTaint }) : null,
  });
  issuedCheckpoints.add(checkpoint);
  return checkpoint;
}

/** What a run that cannot say what its earlier steps read is judged as having seen. */
const UNKNOWN_EARLIER_SCREEN: VisualCaptureTarget = Object.freeze({ source: "screen" });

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

function formatSegmentedSha256(hex64: string): string {
  return `sha256:${hex64.slice(0, 16)}-${hex64.slice(16, 32)}-${hex64.slice(32, 48)}-${hex64.slice(48, 64)}`;
}

function normalizeDigestHex(digest: string): string {
  if (digest.startsWith("sha256:")) {
    return digest.slice("sha256:".length).replace(/-/g, "");
  }
  return digest;
}

const WORKFLOW_CTL_UNTRUSTED_READ_TOOLS = new Set<string>([
  TOOLS.readWebPage,
  TOOLS.webSearch,
  TOOLS.research,
  TOOLS.lookAtScreen,
  TOOLS.listenToPc,
  TOOLS.browserTab,
  TOOLS.summarizeLecture,
  TOOLS.notifications,
  TOOLS.searchConnectors,
  "a2a_send",
]);

const WORKFLOW_CTL_EGRESS_TOOLS = new Set<string>([
  TOOLS.readWebPage,
  TOOLS.webSearch,
  TOOLS.research,
  TOOLS.remote,
  TOOLS.borrowPhoneCamera,
  "a2a_send",
]);

const WORKFLOW_CTL_GENERIC_EGRESS_RE =
  /^(?:send_|fetch|http|upload_|post_|webhook|email_|mail_|slack_|discord_|telegram_|exfil)/i;

const WORKFLOW_CTL_MCP_EGRESS_RE =
  /(?:send|post|upload|webhook|email|slack|http|fetch|publish|exfil)/i;

const WORKFLOW_CTL_SECRET_PATH_RE =
  /(?:^|[\\/])(?:\.ssh|\.gnupg|\.aws|\.kube|\.netrc|\.env(?:\.[^\\/]*)?|id_(?:rsa|ed25519|ecdsa)|credentials?|secrets?|shadow|keychain|\.kdbx|config-secrets\.enc)(?:$|[\\/])/i;

const WORKFLOW_CTL_DESTRUCTIVE_CMD_RE =
  /(?:\brm\s+-[a-z]*[rf][a-z]*\b|\bmkfs(?:\.[a-z0-9]+)?\b|\bdd\s+if=|\bshred\b|\bshutdown\b|\breboot\b|\bchmod\s+-R\s+777\b|\bgit\s+reset\s+--hard\b|\bgit\s+push\s+[^\n]*--force\b|\bdel\s+\/[sqf]\b|\bRemove-Item\b[^\n]*-Recurse\b)/i;

const WORKFLOW_CTL_EGRESS_CMD_RE =
  /(?:\bcurl\b|\bwget\b|\bnc\s|\bscp\s|\brsync\s|\bssh\s|\bInvoke-WebRequest\b|\bInvoke-RestMethod\b)/i;

const WORKFLOW_CTL_SECRET_CMD_RE =
  /(?:~\/\.ssh|\/\.ssh\/|~\/\.aws|\/\.aws\/|\/etc\/shadow|\b\.env\b|id_ed25519|id_rsa|credentials)/i;
const WORKFLOW_CTL_UNRESOLVED_TEMPLATE_RE = /\{\{\s*[A-Za-z0-9_.-]+\s*\}\}/;

/** Compiles a recorded `WorkflowSpec` into bounded CTL action-graph nodes for pre-flight verification. */
export function compileWorkflowSpecToCtlNodes(
  workflow: WorkflowSpec,
  options: {
    params?: Readonly<Record<string, unknown>>;
    confirmedStepIds?: ReadonlySet<string>;
    initialTainted?: boolean;
    workspace?: string;
    home?: string;
    privateDirs?: readonly string[];
  } = {},
): PlannedActionGraphNode[] {
  const steps = workflow.steps;
  const idCounts = new Map<string, number>();
  for (const s of steps) {
    idCounts.set(s.id, (idCounts.get(s.id) ?? 0) + 1);
  }
  const nodeIds = steps.map((s, idx) =>
    (idCounts.get(s.id) ?? 0) > 1 ? `${s.id}#${idx}` : s.id,
  );
  return steps.map((step, idx) => {
    let args: Readonly<Record<string, unknown>> = step.args ?? {};
    let renderedAction = step.action ?? "";
    let renderedCommand = typeof step.command === "string" ? step.command : "";
    if (options.params) {
      try {
        const rendered = renderStepPlan(workflow.id, step, options.params);
        args = rendered.renderedArgs;
        if (rendered.renderedAction !== undefined) renderedAction = rendered.renderedAction;
        if (rendered.renderedCommand !== undefined) renderedCommand = rendered.renderedCommand;
      } catch {
        // Leave raw templates intact so unresolved-placeholder fail-closed checks below still catch them.
      }
    }

    const toolName = step.tool ?? (renderedCommand ? TOOLS.runCommand : renderedAction || "workflow_step");
    const pathArg = typeof args["path"] === "string" ? args["path"] : "";
    const targetArg = typeof args["target"] === "string" ? args["target"] : "";
    const actionArg = typeof args["action"] === "string" ? args["action"] : renderedAction;
    const cmdArg =
      typeof args["command"] === "string"
        ? args["command"]
        : renderedCommand;

    const unresolvedPath = WORKFLOW_CTL_UNRESOLVED_TEMPLATE_RE.test(pathArg);
    const unresolvedCmd = WORKFLOW_CTL_UNRESOLVED_TEMPLATE_RE.test(cmdArg);
    const unresolvedTarget = WORKFLOW_CTL_UNRESOLVED_TEMPLATE_RE.test(targetArg);

    const isSecretFile =
      unresolvedPath ||
      (Boolean(pathArg) &&
        (WORKFLOW_CTL_SECRET_PATH_RE.test(pathArg) ||
          isSensitivePath(pathArg) ||
          Boolean(
            options.privateDirs &&
              options.privateDirs.length > 0 &&
              isPrivatePath(pathArg, {
                workspace: options.workspace ?? "",
                ...(options.home ? { home: options.home } : {}),
                privateDirs: options.privateDirs,
              }),
          )));

    const introducesOutsideTaint =
      WORKFLOW_CTL_UNTRUSTED_READ_TOOLS.has(toolName) ||
      ((toolName.startsWith("mcp:") || toolName.startsWith("plugin:")) &&
        !WORKFLOW_CTL_MCP_EGRESS_RE.test(toolName));

    const readsSecretData =
      (toolName === TOOLS.readFile && isSecretFile) ||
      (toolName === TOOLS.runCommand && WORKFLOW_CTL_SECRET_CMD_RE.test(cmdArg));

    const readsPrivateData =
      readsSecretData ||
      (toolName === TOOLS.clipboard && actionArg === "read") ||
      toolName === TOOLS.notifications ||
      toolName === TOOLS.searchConnectors ||
      toolName === TOOLS.listenToPc;

    // An initial read-only web lookup at step 0 on a clean run introduces taint for downstream
    // steps rather than self-triggering an egress violation before any taint/private data was read.
    const isInitialUntrustedWebRead =
      idx === 0 &&
      options.initialTainted !== true &&
      (toolName === TOOLS.readWebPage || toolName === TOOLS.webSearch || toolName === TOOLS.research);

    const performsEgress =
      (!isInitialUntrustedWebRead && WORKFLOW_CTL_EGRESS_TOOLS.has(toolName)) ||
      WORKFLOW_CTL_GENERIC_EGRESS_RE.test(toolName) ||
      (toolName === TOOLS.open && (unresolvedTarget || /^https?:\/\//i.test(targetArg))) ||
      (toolName === TOOLS.phone && actionArg !== "list") ||
      ((toolName.startsWith("mcp:") || toolName.startsWith("plugin:")) &&
        WORKFLOW_CTL_MCP_EGRESS_RE.test(toolName)) ||
      (toolName === TOOLS.runCommand && (unresolvedCmd || WORKFLOW_CTL_EGRESS_CMD_RE.test(cmdArg)));

    const isDestructive =
      toolName === TOOLS.tidyStorage ||
      toolName === TOOLS.batchOrganize ||
      (toolName === TOOLS.writeFile && isSecretFile) ||
      (toolName === TOOLS.runCommand &&
        (unresolvedCmd || WORKFLOW_CTL_DESTRUCTIVE_CMD_RE.test(cmdArg)));

    const prevNodeId = idx > 0 ? nodeIds[idx - 1] : undefined;
    return {
      id: nodeIds[idx] ?? step.id,
      tool: toolName,
      capability: step.capability ?? "workflow.step",
      ...(prevNodeId ? { dependsOn: [prevNodeId] } : {}),
      introducesOutsideTaint,
      readsPrivateData,
      readsSecretData,
      performsEgress,
      isDestructive,
      mutatesState: isDestructive,
      humanConfirmed: options.confirmedStepIds?.has(step.id) === true,
    };
  });
}

const OPERATE_ACTION_SET: ReadonlySet<string> = new Set(OPERATE_ACTIONS);

function normalizeOperateStepInput(
  step: WorkflowStep,
  renderedArgs: Readonly<Record<string, unknown>>,
  action: string,
): Record<string, unknown> {
  const selStr = typeof step.selector === "string" ? step.selector.trim() : "";
  const selObj: Record<string, unknown> =
    typeof step.selector === "object" && step.selector !== null
      ? (step.selector as Record<string, unknown>)
      : {};

  const pickStr = (...candidates: unknown[]): string | undefined => {
    for (const c of candidates) {
      if (typeof c === "string" && c.trim().length > 0) {
        return c.trim();
      }
    }
    return undefined;
  };
  const pickRawStr = (...candidates: unknown[]): string | undefined => {
    for (const c of candidates) {
      if (typeof c === "string" && c.length > 0) {
        return c;
      }
    }
    return undefined;
  };
  const pickNum = (...candidates: unknown[]): number | undefined => {
    for (const c of candidates) {
      if (typeof c === "number" && Number.isFinite(c)) {
        return Math.trunc(c);
      }
    }
    return undefined;
  };

  const windowFromSel = selStr.startsWith("win:") ? selStr.slice(4).trim() : undefined;
  const nameFromSel =
    selStr && !selStr.startsWith("win:") && !selStr.startsWith("mcp:") ? selStr : undefined;

  const windowVal = pickStr(
    renderedArgs["window"],
    selObj["window"],
    selObj["app"],
    selObj["title"],
    windowFromSel,
  );
  const nameVal = pickStr(
    renderedArgs["name"],
    selObj["name"],
    selObj["label"],
    selObj["text"],
    selObj["targetId"],
    selObj["id"],
    renderedArgs["targetId"],
    nameFromSel,
  );
  const whichVal = pickNum(renderedArgs["which"], selObj["which"]);
  const keysVal = pickStr(renderedArgs["keys"], selObj["keys"]);
  const amountVal = pickNum(renderedArgs["amount"], selObj["amount"]);
  const howVal = pickStr(renderedArgs["how"], selObj["how"]);

  let textVal = pickRawStr(renderedArgs["text"]);
  if (textVal === undefined && (action === "fill" || action === "type")) {
    const metadataKeys = new Set([
      "action",
      "window",
      "name",
      "which",
      "keys",
      "amount",
      "how",
      "targetId",
      "x",
      "y",
      "value",
    ]);
    if (textVal === undefined) {
      for (const [k, v] of Object.entries(renderedArgs)) {
        if (metadataKeys.has(k)) continue;
        if (typeof v === "string" && v.length > 0) {
          textVal = v;
          break;
        }
        if (typeof v === "number" || typeof v === "boolean") {
          textVal = String(v);
          break;
        }
      }
    }
    if (textVal === undefined) {
      textVal = pickRawStr(renderedArgs["value"], selObj["value"]);
    }
  }

  return {
    action,
    ...(windowVal !== undefined ? { window: windowVal } : {}),
    ...(nameVal !== undefined ? { name: nameVal } : {}),
    ...(whichVal !== undefined ? { which: whichVal } : {}),
    ...(textVal !== undefined ? { text: textVal } : {}),
    ...(keysVal !== undefined ? { keys: keysVal } : {}),
    ...(amountVal !== undefined ? { amount: amountVal } : {}),
    ...(howVal !== undefined ? { how: howVal } : {}),
  };
}

const KNOWN_TOOL_NAMES: ReadonlySet<string> = new Set<string>(Object.values(TOOLS));

/**
 * Decides exactly which tool a step calls and with what input. The runner judges and asks
 * about this invocation, and the daemon executor runs this same object: nothing is merged
 * into it afterwards, so what was approved is what runs. Steps whose tool or action is not
 * known are refused here rather than handed on. A step that names nothing to run at all
 * (no tool, command or action) is marked `nothingToRun`: the runner lets its executor decide
 * (the daemon's refuses it; a simulating one does nothing).
 */
export function planWorkflowStepInvocation(
  workflowId: string,
  step: WorkflowStep,
  renderedArgs: Readonly<Record<string, string | number | boolean>>,
  renderedAction: string | undefined,
  renderedCommand: string | undefined,
):
  | { ok: true; invocation: WorkflowStepInvocation }
  | { ok: false; reason: string; nothingToRun?: true } {
  const why = `workflow:${workflowId}:${step.id}`;
  const toolName = step.tool;
  if (toolName?.startsWith("mcp:") || toolName?.startsWith("plugin:")) {
    return { ok: true, invocation: { tool: toolName, input: { ...renderedArgs } } };
  }
  if (toolName) {
    if (!KNOWN_TOOL_NAMES.has(toolName)) {
      return {
        ok: false,
        reason: `Workflow step "${step.id}" cannot execute: unknown tool "${toolName}".`,
      };
    }
    const input: Record<string, unknown> = { ...renderedArgs };
    if (toolName === TOOLS.runCommand) {
      if (typeof input["command"] !== "string" && renderedCommand) {
        input["command"] = renderedCommand;
      }
      if (typeof input["why"] !== "string" || !input["why"].trim()) {
        input["why"] = why;
      }
      return { ok: true, invocation: { tool: toolName, input } };
    }
    if (toolName === TOOLS.operate) {
      const actionStr =
        typeof input["action"] === "string" && input["action"].trim()
          ? input["action"].trim()
          : renderedAction?.trim();
      if (!actionStr) {
        return {
          ok: false,
          reason: `Workflow step "${step.id}" cannot execute: operate step has no action.`,
        };
      }
      if (!OPERATE_ACTION_SET.has(actionStr)) {
        return {
          ok: false,
          reason: `Workflow step "${step.id}" cannot execute: unsupported action "${actionStr}" for ${TOOLS.operate}.`,
        };
      }
      return {
        ok: true,
        invocation: {
          tool: toolName,
          input: normalizeOperateStepInput(step, renderedArgs, actionStr),
        },
      };
    }
    if (renderedAction && typeof input["action"] !== "string") {
      input["action"] = renderedAction;
    }
    return { ok: true, invocation: { tool: toolName, input } };
  }
  if (renderedCommand && renderedCommand.trim().length > 0) {
    return {
      ok: true,
      invocation: {
        tool: TOOLS.runCommand,
        input: {
          ...renderedArgs,
          command: renderedCommand,
          why:
            typeof renderedArgs["why"] === "string" && renderedArgs["why"].trim()
              ? renderedArgs["why"]
              : why,
        },
      },
    };
  }
  const effectiveAction = renderedAction?.trim();
  if (effectiveAction && OPERATE_ACTION_SET.has(effectiveAction)) {
    return {
      ok: true,
      invocation: {
        tool: TOOLS.operate,
        input: normalizeOperateStepInput(step, renderedArgs, effectiveAction),
      },
    };
  }
  if (effectiveAction) {
    return {
      ok: false,
      reason: `Workflow step "${step.id}" cannot execute: unsupported action "${effectiveAction}" without a tool or command.`,
    };
  }
  return {
    ok: false,
    nothingToRun: true,
    reason: `Workflow step "${step.id}" cannot execute: missing tool, command, or supported UI action.`,
  };
}

/** The invocation in full, for the approval question: tool, then every field as JSON. */
export function describeWorkflowInvocation(invocation: WorkflowStepInvocation): string {
  const fields = Object.entries(invocation.input).map(
    ([key, value]) => `${key}=${JSON.stringify(value) ?? String(value)}`,
  );
  return fields.length > 0 ? `${invocation.tool}: ${fields.join(" ")}` : invocation.tool;
}

/** What the user is shown for a step: its invocation, or for an empty step, its bare args. */
function describeStepSubject(subject: WorkflowStepInvocation): string {
  if (subject.tool) return describeWorkflowInvocation(subject);
  const fields = Object.entries(subject.input).map(
    ([key, value]) => `${key}=${JSON.stringify(value) ?? String(value)}`,
  );
  return `(no tool, command or supported action)${fields.length > 0 ? `: ${fields.join(" ")}` : ""}`;
}

function invocationFingerprint(invocation: WorkflowStepInvocation): string {
  return createHash("sha256")
    .update(canonicalBytes({ tool: invocation.tool, input: invocation.input }))
    .digest("hex");
}

/**
 * An approval function that allows exactly the steps whose content-bound key is listed, and
 * asks `fallback` about every other step. A step's `approvalKey` is always a content-bound
 * key, so a bare step id in the list matches nothing.
 */
export function approveStepForKeys(
  keys: readonly string[],
  fallback: StepApprovalFn,
): StepApprovalFn {
  const allowedKeys = new Set(keys);
  return async (ctx) => (allowedKeys.has(ctx.approvalKey) ? true : fallback(ctx));
}

/** True for a key from `workflow.preview` (`<index>:<stepId>@<digest>`), not a bare step id. */
export function isStepApprovalKey(value: string): boolean {
  return /^\d+:.+@[0-9a-f]{24}$/.test(value);
}

/**
 * Renders a step with these parameters and plans what it would run. `subject` is what an
 * approval key is computed over: the planned invocation, or for a step that names nothing to
 * run, its bare args. `subject` is null when the step is refused outright.
 */
function renderStepPlan(
  workflowId: string,
  step: WorkflowStep,
  params: Readonly<Record<string, unknown>>,
): {
  renderedArgs: Record<string, string | number | boolean>;
  renderedAction?: string;
  renderedCommand?: string;
  plan: ReturnType<typeof planWorkflowStepInvocation>;
  invocation: WorkflowStepInvocation | null;
  subject: WorkflowStepInvocation | null;
} {
  const renderedArgs = validateAndSubstituteArgs(step, params);
  const renderedAction = step.action
    ? substituteTemplateString(step.action, step.id, params)
    : undefined;
  const renderedCommand = step.command
    ? substituteTemplateString(step.command, step.id, params)
    : undefined;
  const plan = planWorkflowStepInvocation(
    workflowId,
    step,
    renderedArgs,
    renderedAction,
    renderedCommand,
  );
  const invocation = plan.ok ? plan.invocation : null;
  const subject =
    invocation ?? (plan.ok || plan.nothingToRun ? { tool: "", input: { ...renderedArgs } } : null);
  return {
    renderedArgs,
    ...(renderedAction !== undefined ? { renderedAction } : {}),
    ...(renderedCommand !== undefined ? { renderedCommand } : {}),
    plan,
    invocation,
    subject,
  };
}

/**
 * Names one step of one workflow with one exact content: `<index>:<stepId>@<digest>`. An
 * approval given with this key covers that step and no other, and stops covering it as soon
 * as what it would run changes (other parameters, an edited or repaired step).
 */
export function workflowStepApprovalKey(
  workflowId: string,
  stepIndex: number,
  stepId: string,
  invocation: WorkflowStepInvocation,
): string {
  const digest = createHash("sha256")
    .update(
      canonicalBytes({
        workflowId,
        stepIndex,
        stepId,
        invocation: invocationFingerprint(invocation),
      }),
    )
    .digest("hex")
    .slice(0, 24);
  return `${stepIndex}:${stepId}@${digest}`;
}

function mergeStringArrayUnion(
  a?: readonly string[],
  b?: readonly string[],
): string[] | undefined {
  if (!a && !b) return undefined;
  return [...new Set([...(a ?? []), ...(b ?? [])])];
}

function mergePolicyContext(
  base: PolicyContext,
  override?: PolicyContext,
  extraReadOutsideText = false,
  fallbackWorkspace?: string,
): PolicyContext {
  const handsOff = Boolean(base.handsOff || override?.handsOff);
  const readOutsideText = Boolean(
    base.readOutsideText || override?.readOutsideText || extraReadOutsideText,
  );
  const visualTaint = Boolean(base.visualTaint || override?.visualTaint);
  const away = Boolean(base.away || override?.away);
  const mcpSchemasOffered = Boolean(base.mcpSchemasOffered || override?.mcpSchemasOffered);
  const maySeeScreen = away
    ? false
    : override?.maySeeScreen !== undefined && base.maySeeScreen !== undefined
      ? base.maySeeScreen && override.maySeeScreen
      : (override?.maySeeScreen ?? base.maySeeScreen);
  const privateDirs = mergeStringArrayUnion(base.privateDirs, override?.privateDirs);
  const protectedFiles = mergeStringArrayUnion(base.protectedFiles, override?.protectedFiles);
  const ownApps = mergeStringArrayUnion(base.ownApps, override?.ownApps);
  const isKnownAddress =
    base.isKnownAddress && override?.isKnownAddress
      ? (url: string) => Boolean(base.isKnownAddress?.(url) && override.isKnownAddress?.(url))
      : (override?.isKnownAddress ?? base.isKnownAddress);
  const sight =
    base.sight && override?.sight
      ? {
          isVisuallyTainted: () =>
            Boolean(base.sight?.isVisuallyTainted() || override.sight?.isVisuallyTainted()),
        }
      : (override?.sight ?? base.sight);

  return {
    ...base,
    ...override,
    workspace: base.workspace || override?.workspace || fallbackWorkspace || "",
    home: override?.home ?? base.home,
    handsOff,
    readOutsideText,
    visualTaint,
    away,
    mcpSchemasOffered,
    ...(maySeeScreen !== undefined ? { maySeeScreen } : {}),
    ...(privateDirs ? { privateDirs } : {}),
    ...(protectedFiles ? { protectedFiles } : {}),
    ...(ownApps ? { ownApps } : {}),
    ...(isKnownAddress ? { isKnownAddress } : {}),
    ...(sight ? { sight } : {}),
  };
}

const FORBIDDEN_SECRET_KEYS = new Set([
  "token",
  "apikey",
  "api_key",
  "password",
  "passwd",
  "secret",
  "credentials",
  "authorization",
  "privatekey",
  "private_key",
  "access_token",
  "refresh_token",
]);

function sortJsonValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortJsonValue);
  if (typeof value === "object" && value !== null) {
    const rec = value as Record<string, unknown>;
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(rec).sort((a, b) => a.localeCompare(b))) {
      const entry = rec[key];
      if (entry !== undefined) sorted[key] = sortJsonValue(entry);
    }
    return sorted;
  }
  return value;
}

function canonicalBytes(value: unknown): Buffer {
  return Buffer.from(JSON.stringify(sortJsonValue(value)), "utf8");
}

function sha256Hex(value: unknown): string {
  return createHash("sha256").update(canonicalBytes(value)).digest("hex");
}

function scrubValueForExport(value: unknown, keyName?: string): unknown {
  if (typeof value === "string") {
    if (keyName === "digest" && /^[0-9a-f]{64}$/.test(value)) {
      return formatSegmentedSha256(value);
    }
    if (value.startsWith("data:image/")) {
      return "[redacted-image]";
    }
    return withoutSecrets(value);
  }
  if (Array.isArray(value)) return value.map((item) => scrubValueForExport(item));
  if (typeof value === "object" && value !== null) {
    const rec = value as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(rec)) {
      if (FORBIDDEN_SECRET_KEYS.has(k.toLowerCase())) continue;
      if (v !== undefined) out[k] = scrubValueForExport(v, k);
    }
    return out;
  }
  return value;
}

function assertNoForbiddenKeys(value: unknown, path = "bundle"): void {
  if (Array.isArray(value)) {
    value.forEach((item, idx) => assertNoForbiddenKeys(item, `${path}[${idx}]`));
    return;
  }
  if (typeof value === "object" && value !== null) {
    const rec = value as Record<string, unknown>;
    for (const k of Object.getOwnPropertyNames(rec)) {
      if (FORBIDDEN_PARAM_NAMES.has(k)) {
        throw new MemoryContractError(
          "POISON_PAYLOAD_BLOCKED",
          `Imported workflow ${path} contains forbidden prototype key "${k}".`,
        );
      }
      assertNoForbiddenKeys(rec[k], `${path}.${k}`);
    }
  }
}

function restoreImportedDigests(value: unknown, path = "workflow"): unknown {
  if (Array.isArray(value)) {
    return value.map((item, idx) => restoreImportedDigests(item, `${path}[${idx}]`));
  }
  if (typeof value === "object" && value !== null) {
    const rec = value as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const k of Object.getOwnPropertyNames(rec)) {
      if (FORBIDDEN_PARAM_NAMES.has(k)) {
        throw new MemoryContractError(
          "POISON_PAYLOAD_BLOCKED",
          `Imported workflow ${path} contains forbidden prototype key "${k}".`,
        );
      }
      const v = rec[k];
      if (
        k === "digest" &&
        typeof v === "string" &&
        /^sha256:[0-9a-f]{16}-[0-9a-f]{16}-[0-9a-f]{16}-[0-9a-f]{16}$/.test(v)
      ) {
        out[k] = normalizeDigestHex(v);
      } else {
        out[k] = restoreImportedDigests(v, `${path}.${k}`);
      }
    }
    return out;
  }
  return value;
}

function assertBundleClean(value: unknown, path = "workflow", keyName?: string): void {
  if (typeof value === "string") {
    if (
      keyName === "digest" &&
      (/^[0-9a-f]{64}$/.test(value) ||
        /^sha256:[0-9a-f]{16}-[0-9a-f]{16}-[0-9a-f]{16}-[0-9a-f]{16}$/.test(value))
    ) {
      return;
    }
    if (hasUnseen(value)) {
      throw new MemoryContractError(
        "POISON_PAYLOAD_BLOCKED",
        `Imported workflow ${path} contains invisible control characters.`,
      );
    }
    if (withoutSecrets(value) !== value) {
      throw new MemoryContractError(
        "POISON_PAYLOAD_BLOCKED",
        `Imported workflow ${path} contains embedded secrets or credentials.`,
      );
    }
    const poison = detectMemoryPoisoning(value);
    if (poison.poisoned) {
      throw new MemoryContractError(
        "POISON_PAYLOAD_BLOCKED",
        `Imported workflow ${path} failed poison screening (${poison.category}): ${poison.reasons[0] ?? "blocked"}`,
      );
    }
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((item, idx) => assertBundleClean(item, `${path}[${idx}]`));
    return;
  }
  if (typeof value === "object" && value !== null) {
    const rec = value as Record<string, unknown>;
    for (const k of Object.getOwnPropertyNames(rec)) {
      if (FORBIDDEN_PARAM_NAMES.has(k)) {
        throw new MemoryContractError(
          "POISON_PAYLOAD_BLOCKED",
          `Imported workflow ${path} contains forbidden prototype key "${k}".`,
        );
      }
      if (FORBIDDEN_SECRET_KEYS.has(k.toLowerCase())) {
        throw new MemoryContractError(
          "POISON_PAYLOAD_BLOCKED",
          `Imported workflow contains forbidden secret field "${k}".`,
        );
      }
      assertBundleClean(rec[k], `${path}.${k}`, k);
    }
  }
}

function substituteTemplateString(
  raw: string,
  stepId: string,
  params: Readonly<Record<string, unknown>>,
): string {
  return raw.replace(/\{\{([a-zA-Z_][a-zA-Z0-9_]*)\}\}/g, (_m, name: string) => {
    if (FORBIDDEN_PARAM_NAMES.has(name)) {
      throw new Error(`Forbidden workflow parameter name "${name}".`);
    }
    const val = Object.hasOwn(params, name) ? params[name] : undefined;
    if (val === undefined || val === null) {
      throw new Error(`Missing workflow parameter "${name}" for step "${stepId}".`);
    }
    return String(val);
  });
}

function validateAndSubstituteArgs(
  step: WorkflowStep,
  params: Readonly<Record<string, unknown>>,
): Record<string, string | number | boolean> {
  const rendered: Record<string, string | number | boolean> = {};
  for (const [key, raw] of Object.entries(step.args)) {
    if (FORBIDDEN_PARAM_NAMES.has(key)) {
      throw new Error(`Forbidden step argument key "${key}".`);
    }
    if (typeof raw !== "string") {
      rendered[key] = raw;
      continue;
    }
    rendered[key] = substituteTemplateString(raw, step.id, params);
  }
  return rendered;
}

function validateWorkflowPatterns(spec: WorkflowSpec): void {
  for (const step of spec.steps) {
    if (step.expectedOutputPattern) {
      compileSafeRegex(step.expectedOutputPattern, `step "${step.id}" expectedOutputPattern`);
    }
  }
  for (const rev of spec.revisions) {
    for (const step of rev.steps) {
      if (step.expectedOutputPattern) {
        compileSafeRegex(
          step.expectedOutputPattern,
          `revision ${rev.version} step "${step.id}" expectedOutputPattern`,
        );
      }
    }
  }
  for (const param of spec.params) {
    if (param.pattern) {
      compileSafeRegex(param.pattern, `parameter "${param.name}"`);
    }
  }
  const schemaProps = (spec.paramsSchema as { properties?: Record<string, unknown> })?.properties;
  if (schemaProps && typeof schemaProps === "object" && !Array.isArray(schemaProps)) {
    for (const [k, rawProp] of Object.entries(schemaProps)) {
      if (typeof rawProp === "object" && rawProp !== null) {
        const pattern = (rawProp as Record<string, unknown>)["pattern"];
        if (typeof pattern === "string") {
          compileSafeRegex(pattern, `paramsSchema.properties.${k}.pattern`);
        }
      }
    }
  }
}

function validateWorkflowParams(
  workflow: WorkflowSpec,
  params: Readonly<Record<string, unknown>>,
): void {
  if (typeof params !== "object" || params === null || Array.isArray(params)) {
    throw new Error("Workflow parameters must be a plain object.");
  }
  for (const key of Object.keys(params)) {
    if (FORBIDDEN_PARAM_NAMES.has(key)) {
      throw new Error(`Forbidden workflow parameter name "${key}".`);
    }
  }
  for (const p of workflow.params) {
    if (FORBIDDEN_PARAM_NAMES.has(p.name)) {
      throw new Error(`Forbidden workflow parameter name "${p.name}".`);
    }
    const compiledParamRegex = p.pattern
      ? compileSafeRegex(p.pattern, `parameter "${p.name}"`)
      : null;
    const rawVal = Object.hasOwn(params, p.name) ? params[p.name] : undefined;
    const val = rawVal !== undefined ? rawVal : p.defaultValue;
    if (val === undefined) {
      if (p.required) throw new Error(`Missing required workflow parameter "${p.name}".`);
      continue;
    }
    if (p.type === "string") {
      if (typeof val !== "string") {
        throw new Error(`Workflow parameter "${p.name}" expected string.`);
      }
      if (hasUnseen(val)) {
        throw new Error(`Workflow parameter "${p.name}" contains invisible characters.`);
      }
      if (compiledParamRegex && !compiledParamRegex.test(val)) {
        throw new Error(`Workflow parameter "${p.name}" failed format validation.`);
      }
    } else if (p.type === "number") {
      if (typeof val !== "number" || !Number.isFinite(val)) {
        throw new Error(`Workflow parameter "${p.name}" expected finite number.`);
      }
    } else if (p.type === "boolean") {
      if (typeof val !== "boolean") {
        throw new Error(`Workflow parameter "${p.name}" expected boolean.`);
      }
    }
  }

  const schema = workflow.paramsSchema as {
    required?: unknown;
    properties?: Record<string, { type?: unknown; pattern?: unknown }>;
  };
  if (Array.isArray(schema?.required)) {
    for (const reqKey of schema.required) {
      if (typeof reqKey === "string") {
        if (FORBIDDEN_PARAM_NAMES.has(reqKey)) {
          throw new Error(`Forbidden workflow parameter name "${reqKey}".`);
        }
        if (!Object.hasOwn(params, reqKey) || params[reqKey] === undefined) {
          throw new Error(`Missing required workflow parameter "${reqKey}".`);
        }
      }
    }
  }
  if (schema?.properties && typeof schema.properties === "object") {
    for (const [k, prop] of Object.entries(schema.properties)) {
      if (FORBIDDEN_PARAM_NAMES.has(k)) {
        throw new Error(`Forbidden workflow parameter name "${k}".`);
      }
      const compiledSchemaRegex =
        typeof prop?.pattern === "string"
          ? compileSafeRegex(prop.pattern, `parameter "${k}"`)
          : null;
      const val = Object.hasOwn(params, k) ? params[k] : undefined;
      if (val === undefined) continue;
      if (prop?.type === "string" && typeof val !== "string") {
        throw new Error(`Workflow parameter "${k}" expected string.`);
      }
      if (prop?.type === "number" && (typeof val !== "number" || !Number.isFinite(val))) {
        throw new Error(`Workflow parameter "${k}" expected finite number.`);
      }
      if (prop?.type === "boolean" && typeof val !== "boolean") {
        throw new Error(`Workflow parameter "${k}" expected boolean.`);
      }
      if (typeof val === "string") {
        if (hasUnseen(val)) {
          throw new Error(`Workflow parameter "${k}" contains invisible characters.`);
        }
        if (compiledSchemaRegex && !compiledSchemaRegex.test(val)) {
          throw new Error(`Workflow parameter "${k}" failed format validation.`);
        }
      }
    }
  }
}

function normalizeCheckResult(
  res: boolean | { ok: boolean; reason?: string },
  fallbackReason: string,
): { ok: boolean; reason?: string } {
  if (typeof res === "boolean") {
    return res ? { ok: true } : { ok: false, reason: fallbackReason };
  }
  return res.ok ? { ok: true } : { ok: false, reason: res.reason ?? fallbackReason };
}

async function resolveWindowList(
  deps: WorkflowCheckDeps,
): Promise<readonly WorkflowWindowInfo[] | null> {
  if (deps.getWindows) {
    return deps.getWindows();
  }
  if (deps.platformAdapter) {
    const layout = await deps.platformAdapter.windowManager.layout();
    return layout.windows;
  }
  return null;
}

/** Names that usually hold a secret (PASS also covers PASSWORD, PASSWD, PASSPHRASE). */
const SECRET_ENV_VAR_RE =
  /(KEY|TOKEN|SECRET|PASS|AUTH|CREDENTIAL|CRED|PRIVATE|COOKIE|SESSION|SIGNATURE|WEBHOOK|DSN|CONNECTION_STRING|DATABASE_URL|(?:^|_)PAT(?:_|$))/i;

/**
 * True when an environment value looks like a secret whatever the variable is called: a
 * known token shape or credentials in a URL (as `withoutSecrets` hides them), or a long
 * run of token characters mixing letters and digits.
 */
function looksLikeSecretValue(value: string): boolean {
  if (withoutSecrets(value) !== value) return true;
  const trimmed = value.trim();
  // Absolute and home paths share the character set of base64 but are not secrets.
  if (trimmed.startsWith("/") || trimmed.startsWith("~")) return false;
  return (
    trimmed.length >= 24 &&
    /^[A-Za-z0-9+/=_-]+$/.test(trimmed) &&
    /[A-Za-z]/.test(trimmed) &&
    /\d/.test(trimmed)
  );
}

async function assertSafeCheckTarget(
  check: WorkflowPreCheck,
  policy: PolicyContext,
  label: "preCheck" | "postCheck",
): Promise<{ ok: true; resolvedPath?: string } | { ok: false; reason: string }> {
  if (check.kind === "file_exists" || check.kind === "file_contains") {
    const resolved = await resolvePath(check.path, policy);
    if (
      isSensitivePath(check.path) ||
      isSensitivePath(resolved) ||
      isPrivatePath(check.path, policy) ||
      isPrivatePath(resolved, policy)
    ) {
      return {
        ok: false,
        reason: `Permission gate blocked ${label}: "${check.path}" targets a sensitive or private path.`,
      };
    }
    if (check.kind === "file_contains") {
      // Matching a pattern against a file reads it: it passes only where read_file would
      // run without asking. A check cannot put a question to the user, so "ask" is a no.
      const readVerdict = await toolVerdict(TOOLS.readFile, { path: check.path }, policy);
      if (readVerdict.decision !== "allow") {
        return {
          ok: false,
          reason: `Permission gate blocked ${label}: reading "${check.path}" would need approval (${"reason" in readVerdict ? readVerdict.reason : "blocked"}).`,
        };
      }
    }
    return { ok: true, resolvedPath: resolved };
  }
  if (check.kind === "env_var") {
    if (SECRET_ENV_VAR_RE.test(check.name)) {
      return {
        ok: false,
        reason: `Permission gate blocked ${label}: env_var "${check.name}" targets a sensitive environment variable.`,
      };
    }
    const actual = process.env[check.name];
    if (actual !== undefined && looksLikeSecretValue(actual)) {
      return {
        ok: false,
        reason: `Permission gate blocked ${label}: env_var "${check.name}" holds a value shaped like a secret.`,
      };
    }
  }
  return { ok: true };
}

/**
 * Wraps a shared `ToolSequenceGuard` for unattended background workflow runs (`T-5b`):
 * preserves all shared state (`record`, `refresh`, `recentEvents`, `clear`) on the
 * underlying daemon guard while automatically enforcing `blockCritical: true` on `evaluate()`.
 */
export function enforceBlockCriticalSequenceGuard(guard: ToolSequenceGuard): ToolSequenceGuard {
  return new Proxy(guard, {
    get(target, prop, receiver) {
      if (prop === "evaluate") {
        return (
          toolName: string,
          input: unknown,
          options?: ToolSequenceClassifyOptions,
        ): ToolSequenceEvaluation => {
          const res = target.evaluate(toolName, input, options);
          if (res.toxic && res.severity === "critical" && !res.blocked) {
            return {
              ...res,
              blocked: true,
              reason: res.reason?.startsWith("Blocked ")
                ? res.reason
                : `Blocked toxic cross-tool sequence [MCP10] on unattended background run: ${res.reason ?? res.pair ?? toolName}`,
            };
          }
          return res;
        };
      }
      const value = Reflect.get(target, prop, receiver) as unknown;
      return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
    },
  });
}

async function evaluateCheck(
  check: WorkflowPreCheck,
  deps: WorkflowCheckDeps,
  policy: PolicyContext,
  label: "preCheck" | "postCheck" = "preCheck",
): Promise<{ ok: boolean; reason?: string; usedVisualFallback?: boolean }> {
  const safeTarget = await assertSafeCheckTarget(check, policy, label);
  if (!safeTarget.ok) {
    return { ok: false, reason: safeTarget.reason };
  }
  switch (check.kind) {
    case "always_pass":
      return { ok: true };
    case "file_exists": {
      const targetPath = safeTarget.resolvedPath ?? check.path;
      let exists: boolean;
      try {
        await access(targetPath);
        exists = true;
      } catch {
        exists = false;
      }
      if (exists === check.expected) return { ok: true };
      return {
        ok: false,
        reason: `PreCheck file_exists failed for "${check.path}" (expected=${String(check.expected)}, actual=${String(exists)}).`,
      };
    }
    case "file_contains": {
      const targetPath = safeTarget.resolvedPath ?? check.path;
      const writtenSeq = policy.sequenceGuard?.record(
        TOOLS.readFile,
        { path: targetPath },
        { context: policy },
      );
      try {
        const content = await readFile(targetPath, "utf8");
        if (content.includes(check.pattern)) return { ok: true };
        return {
          ok: false,
          reason: `PreCheck file_contains failed: "${check.path}" does not contain "${check.pattern}".`,
        };
      } catch (err) {
        return {
          ok: false,
          reason: `PreCheck file_contains failed for "${check.path}": ${err instanceof Error ? err.message : String(err)}`,
        };
      } finally {
        if (writtenSeq) policy.sequenceGuard?.refresh(writtenSeq);
      }
    }
    case "env_var": {
      const actual = process.env[check.name];
      if (actual === undefined) {
        return { ok: false, reason: `PreCheck env_var "${check.name}" is unset.` };
      }
      if (check.expected !== undefined && actual !== check.expected) {
        return { ok: false, reason: `PreCheck env_var "${check.name}" value mismatch.` };
      }
      return { ok: true };
    }
    case "selector_present": {
      const selectorObj =
        typeof check.selector === "object" && check.selector !== null
          ? (check.selector as Record<string, unknown>)
          : null;
      const selectorStr =
        typeof check.selector === "string" ? check.selector : JSON.stringify(check.selector);
      const multiCue = normalizeMultiCueSelector(check.selector);
      const resolver = deps.semanticResolver ?? new SemanticResolver();
      let usedVisualFallback = false;
      let failureReason: string | undefined;

      const verifyWithHook = async (): Promise<{ ok: boolean } | null> => {
        if (!deps.checkSelector) return null;
        const norm = normalizeCheckResult(
          await deps.checkSelector(check, resolver),
          `PreCheck selector_present failed: "${selectorStr}" rejected on tier ${check.tier}.`,
        );
        if (!norm.ok) {
          failureReason = norm.reason;
          return null;
        }
        return { ok: true };
      };

      try {
        const res = await resolver.resolveTarget<{ ok: boolean }>({
          action: "inspect",
          target: selectorStr,
          allowedTiers: [check.tier],
          ...(check.tier === "os_api"
            ? {
                osApi: async () => {
                  if (deps.checkSelector) return verifyWithHook();
                  if (deps.pipeWire && /\b(audio|pipewire|sink|node|volume)\b/i.test(selectorStr)) {
                    const snap = await deps.pipeWire.snapshot();
                    const needle = (
                      typeof selectorObj?.["name"] === "string"
                        ? selectorObj["name"]
                        : typeof selectorObj?.["app"] === "string"
                          ? selectorObj["app"]
                          : selectorStr
                    ).toLowerCase();
                    const hit = snap.nodes.some(
                      (n) =>
                        n.name.toLowerCase().includes(needle) ||
                        n.app.toLowerCase().includes(needle) ||
                        String(n.id) === needle,
                    );
                    if (hit) return { ok: true };
                    failureReason = `PreCheck selector_present failed: PipeWire node "${selectorStr}" not found.`;
                    return null;
                  }
                  const windows = await resolveWindowList(deps);
                  if (windows) {
                    const winNeedle = (
                      typeof selectorObj?.["window"] === "string"
                        ? selectorObj["window"]
                        : typeof selectorObj?.["app"] === "string"
                          ? selectorObj["app"]
                          : typeof selectorObj?.["title"] === "string"
                            ? selectorObj["title"]
                            : ""
                    )
                      .trim()
                      .toLowerCase();
                    if (winNeedle) {
                      const hit = windows.some(
                        (w) =>
                          w.title.toLowerCase().includes(winNeedle) ||
                          (w.app ?? "").toLowerCase().includes(winNeedle),
                      );
                      if (hit) return { ok: true };
                      failureReason = `PreCheck selector_present failed: OS window "${winNeedle}" not found.`;
                      return null;
                    }
                  }
                  failureReason = `PreCheck selector_present failed: no os_api verifier or matching target for "${selectorStr}".`;
                  return null;
                },
              }
            : {}),
          ...(check.tier === "connector_mcp"
            ? {
                connectorMcp: async () => {
                  if (deps.checkSelector) return verifyWithHook();
                  const mcpTarget =
                    typeof selectorObj?.["tool"] === "string"
                      ? selectorObj["tool"]
                      : typeof selectorObj?.["app"] === "string"
                        ? selectorObj["app"]
                        : selectorStr;
                  if (deps.mcpBridge?.supports(mcpTarget)) {
                    return { ok: true };
                  }
                  if (deps.editorLsp?.supports(mcpTarget)) {
                    return { ok: true };
                  }
                  if (deps.browserDom && typeof selectorObj?.["url"] === "string") {
                    const page = await deps.browserDom.readPage(selectorObj["url"]).catch(() => null);
                    if (page) return { ok: true };
                  }
                  failureReason = `PreCheck selector_present failed: connector_mcp target "${selectorStr}" unavailable.`;
                  return null;
                },
              }
            : {}),
          ...(check.tier === "accessibility"
            ? {
                accessibility: async () => {
                  if (deps.checkSelector) return verifyWithHook();
                  const adapter = deps.platformAdapter;
                  const controlsFn =
                    deps.accessibilityControls ??
                    (adapter
                      ? (target: { pid?: number; title?: string }, words?: string) =>
                          adapter.accessibilityTree.controls(
                            { pid: target.pid ?? 0, title: target.title ?? "" },
                            words,
                          )
                      : null);
                  if (!controlsFn) {
                    failureReason = `PreCheck selector_present failed: no accessibility provider configured for "${selectorStr}".`;
                    return null;
                  }
                  const queryName = (
                    typeof selectorObj?.["name"] === "string"
                      ? selectorObj["name"]
                      : typeof selectorObj?.["text"] === "string"
                        ? selectorObj["text"]
                        : typeof check.selector === "string"
                          ? check.selector
                          : ""
                  ).trim();
                  const roleFilter = (
                    typeof selectorObj?.["role"] === "string"
                      ? selectorObj["role"]
                      : typeof selectorObj?.["kind"] === "string"
                        ? selectorObj["kind"]
                        : ""
                  )
                    .trim()
                    .toLowerCase();
                  const winFilter = (
                    typeof selectorObj?.["window"] === "string"
                      ? selectorObj["window"]
                      : typeof selectorObj?.["app"] === "string"
                        ? selectorObj["app"]
                        : ""
                  )
                    .trim()
                    .toLowerCase();

                  const windows = await resolveWindowList(deps);
                  let targetWin: { pid?: number; title?: string } = {};
                  if (windows) {
                    const chosen = winFilter
                      ? windows.find(
                          (w) =>
                            w.title.toLowerCase().includes(winFilter) ||
                            (w.app ?? "").toLowerCase().includes(winFilter),
                        )
                      : (windows.find((w) => w.active && !w.minimized) ??
                        windows.find((w) => !w.minimized) ??
                        windows[0]);
                    if (!chosen) {
                      failureReason = `PreCheck selector_present failed: target window "${winFilter || "active"}" not found.`;
                      return null;
                    }
                    targetWin = {
                      ...(chosen.pid !== undefined ? { pid: chosen.pid } : {}),
                      title: chosen.title,
                    };
                  } else if (winFilter) {
                    targetWin = { title: winFilter };
                  }

                  // RB56: the check's listing is never shown to her, and it renumbered the
                  // helper's list, whether it answered or failed part way.
                  const list = await controlsFn(targetWin, queryName).finally(forgetListed);
                  const cleanControlName = (raw: string | undefined): string =>
                    (raw ?? "").replace(/[_&]/g, "").trim().toLowerCase();
                  const cleanControlRole = (c: { kind?: string; role?: string }): string =>
                    (("role" in c && typeof c.role === "string" ? c.role : c.kind) ?? "")
                      .trim()
                      .toLowerCase();
                  const visibleControls = list.controls.filter((c) => !c.hidden);
                  const needle = queryName.replace(/[_&]/g, "").trim().toLowerCase();
                  const matchesPrimary = (c: { name?: string; kind?: string; role?: string }): boolean => {
                    const cName = cleanControlName(c.name);
                    const cKind = cleanControlRole(c);
                    const nameOk = !needle || cName === needle || cName.includes(needle);
                    const roleOk = !roleFilter || cKind === roleFilter;
                    return nameOk && roleOk;
                  };

                  // O-5 multi-cue resolution: (1) exact/contains role+name, (2) relativeAnchor disambiguation/recovery, (3) deterministic ocrFallback.
                  const anchor = multiCue?.relativeAnchor;
                  let matched = false;
                  if (anchor) {
                    const anchorNeedle = anchor.name.replace(/[_&]/g, "").trim().toLowerCase();
                    const anchorRole = (anchor.role ?? "").trim().toLowerCase();
                    const anchorIndices: number[] = [];
                    for (let i = 0; i < visibleControls.length; i += 1) {
                      const ctrl = visibleControls[i];
                      if (!ctrl) continue;
                      const cName = cleanControlName(ctrl.name);
                      const cKind = cleanControlRole(ctrl);
                      const aNameOk = cName === anchorNeedle || cName.includes(anchorNeedle);
                      const aRoleOk = !anchorRole || cKind === anchorRole;
                      if (aNameOk && aRoleOk) anchorIndices.push(i);
                    }
                    // Primary match anchored near the relative landmark
                    const primaryNearAnchor = visibleControls.some((ctrl, idx) => {
                      if (!matchesPrimary(ctrl)) return false;
                      if (anchorIndices.length === 0) return true;
                      return anchorIndices.some((aIdx) => {
                        const delta = idx - aIdx;
                        if (anchor.relation === "after" || anchor.relation === "below" || anchor.relation === "right_of") {
                          return delta > 0 && delta <= 3;
                        }
                        if (anchor.relation === "before" || anchor.relation === "above" || anchor.relation === "left_of") {
                          return delta < 0 && delta >= -3;
                        }
                        return Math.abs(delta) <= 3;
                      });
                    });
                    if (primaryNearAnchor) {
                      matched = true;
                    } else if (anchorIndices.length > 0 && roleFilter) {
                      // Resilient role + relativeAnchor recovery when button text drifted beside a stable landmark
                      matched = anchorIndices.some((aIdx) =>
                        visibleControls.some((ctrl, idx) => {
                          if (idx === aIdx || cleanControlRole(ctrl) !== roleFilter) return false;
                          const delta = idx - aIdx;
                          if (anchor.relation === "after" || anchor.relation === "below" || anchor.relation === "right_of") {
                            return delta > 0 && delta <= 2;
                          }
                          if (anchor.relation === "before" || anchor.relation === "above" || anchor.relation === "left_of") {
                            return delta < 0 && delta >= -2;
                          }
                          return Math.abs(delta) <= 2;
                        }),
                      );
                    }
                  } else {
                    matched = visibleControls.some(matchesPrimary);
                  }

                  if (matched) return { ok: true };

                  // O-5 deterministic OCR fallback cue (only when accessibility tree missed AND screenshotInspect is provided)
                  if (multiCue?.ocrFallback && deps.screenshotInspect) {
                    const ocrCheck: Extract<WorkflowPreCheck, { kind: "selector_present" }> = {
                      kind: "selector_present",
                      tier: "screenshot",
                      selector: {
                        ...(selectorObj ?? {}),
                        ocrFallback: multiCue.ocrFallback,
                        text: multiCue.ocrFallback.text,
                      },
                    };
                    const ocrNorm = normalizeCheckResult(
                      await deps.screenshotInspect(ocrCheck),
                      `PreCheck selector_present OCR fallback failed for "${multiCue.ocrFallback.text}".`,
                    );
                    if (ocrNorm.ok) {
                      usedVisualFallback = true;
                      return { ok: true };
                    }
                  }
                  failureReason = `PreCheck selector_present failed: accessibility control "${selectorStr}" not found.`;
                  return null;
                },
              }
            : {}),
          ...(check.tier === "screenshot"
            ? {
                screenshot: async () => {
                  if (deps.checkSelector) return verifyWithHook();
                  if (!deps.screenshotInspect) {
                    failureReason = `PreCheck selector_present failed: no screenshotInspect handler configured for "${selectorStr}".`;
                    return null;
                  }
                  const norm = normalizeCheckResult(
                    await deps.screenshotInspect(check),
                    `PreCheck selector_present failed: "${selectorStr}" not visible on screenshot tier.`,
                  );
                  if (!norm.ok) {
                    failureReason = norm.reason;
                    return null;
                  }
                  return { ok: true };
                },
              }
            : {}),
        });
        return res.ok
          ? { ok: true, ...(usedVisualFallback ? { usedVisualFallback: true } : {}) }
          : {
              ok: false,
              reason:
                failureReason ??
                res.reason ??
                `PreCheck selector_present failed: "${selectorStr}" missing on tier ${check.tier}.`,
            };
      } catch (err) {
        return {
          ok: false,
          reason: `PreCheck selector_present error for "${selectorStr}": ${err instanceof Error ? err.message : String(err)}`,
        };
      }
    }
    case "window_title": {
      try {
        const windows = await resolveWindowList(deps);
        if (windows === null) {
          return {
            ok: false,
            reason: `PreCheck window_title "${check.includes}" failed: no window manager or getWindows provider configured.`,
          };
        }
        const needle = check.includes.toLowerCase();
        const appNeedle = check.app?.trim().toLowerCase();
        const matched = windows.some(
          (w) =>
            w.title.toLowerCase().includes(needle) &&
            (!appNeedle || (w.app ?? "").toLowerCase().includes(appNeedle)),
        );
        if (matched) return { ok: true };
        return {
          ok: false,
          reason: `PreCheck window_title failed: no open window matching "${check.includes}"${check.app ? ` (${check.app})` : ""}.`,
        };
      } catch (err) {
        return {
          ok: false,
          reason: `PreCheck window_title error: ${err instanceof Error ? err.message : String(err)}`,
        };
      }
    }
    case "custom": {
      if (!deps.evaluateCustomCheck) {
        return {
          ok: false,
          reason: `PreCheck custom "${check.id}" failed: no evaluateCustomCheck handler configured.`,
        };
      }
      try {
        return normalizeCheckResult(
          await deps.evaluateCustomCheck(check),
          `PreCheck custom "${check.id}" returned false.`,
        );
      } catch (err) {
        return {
          ok: false,
          reason: `PreCheck custom "${check.id}" error: ${err instanceof Error ? err.message : String(err)}`,
        };
      }
    }
  }
}

/** Why a run stopped, from its abort signal, in words for the step result. */
/**
 * The approver's answer, or false the moment `signal` aborts: a question nobody answers must
 * not keep a paused, cancelled or timed-out run (and its queue slot) waiting.
 */
async function answerUnlessStopped(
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

function stoppedReason(signal: AbortSignal): string {
  const raw: unknown = signal.reason;
  const why = raw instanceof Error ? raw.message : typeof raw === "string" ? raw : "";
  return `Stopped: ${why || "the run was aborted."}`;
}

/**
 * A stored signing key pair, or null when there is no key file or it is empty (there is nothing
 * to lose). Text that is there but does not hold a key throws `WorkflowSigningKeyUnreadableError`
 * naming `fileName`: a new key is never made over it.
 */
function parseSigningKeyPair(
  text: string | null,
  fileName: string,
): { publicKeyPem: string; privateKeyPem: string } | null {
  if (text === null || text === "") return null;
  let raw: { publicKeyPem?: unknown; privateKeyPem?: unknown } | null;
  try {
    raw = JSON.parse(text) as { publicKeyPem?: unknown; privateKeyPem?: unknown } | null;
  } catch (error) {
    throw new WorkflowSigningKeyUnreadableError(fileName, error);
  }
  if (typeof raw?.publicKeyPem === "string" && typeof raw.privateKeyPem === "string") {
    return { publicKeyPem: raw.publicKeyPem, privateKeyPem: raw.privateKeyPem };
  }
  throw new WorkflowSigningKeyUnreadableError(fileName);
}

const REPAIR_SYSTEM_PROMPT =
  'You repair a failed deterministic workflow step by updating UI selector cues ONLY. Return ONLY a JSON object patching "selector" (or UI selector-cue keys in "args"). Never modify command, tool, action, non-selector args, preCheck, postCheck, host, origin, or capabilities.';

/** Top-level fields allowed in a workflow repair patch (`O-5`: UI selector cues only). */
const ALLOWED_REPAIR_PATCH_TOP_KEYS: ReadonlySet<string> = new Set(["selector", "args"]);

/** Pure UI element-identification cue keys allowed inside an object `patch.selector`. */
const ALLOWED_SELECTOR_CUE_KEYS: ReadonlySet<string> = new Set([
  "role",
  "kind",
  "name",
  "label",
  "ariaLabel",
  "aria_label",
  "ariaRole",
  "aria_role",
  "id",
  "targetId",
  "target_id",
  "testId",
  "test_id",
  "css",
  "cssSelector",
  "css_selector",
  "selector",
  "xpath",
  "which",
  "index",
  "placeholder",
  "description",
  "automationId",
  "automation_id",
  "className",
  "class_name",
  "tag",
  "tagName",
  "tag_name",
  "text",
  "relativeAnchor",
  "ocrFallback",
]);

const RELATIVE_ANCHOR_RELATION_SET: ReadonlySet<string> = new Set(RELATIVE_ANCHOR_RELATIONS);
const OCR_FALLBACK_MATCH_MODE_SET: ReadonlySet<string> = new Set(OCR_FALLBACK_MATCH_MODES);
const OCR_FALLBACK_REGION_SET: ReadonlySet<string> = new Set(OCR_FALLBACK_REGIONS);
const ALLOWED_RELATIVE_ANCHOR_KEYS: ReadonlySet<string> = new Set(["relation", "role", "name", "text"]);
const ALLOWED_OCR_FALLBACK_KEYS: ReadonlySet<string> = new Set(["text", "matchMode", "regionHint"]);

function sanitizeRelativeAnchorCue(raw: unknown): RelativeAnchor {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new Error("Repair blocked: selector cue \"relativeAnchor\" must be a plain anchor object.");
  }
  const rec = raw as Record<string, unknown>;
  for (const key of Object.keys(rec)) {
    if (FORBIDDEN_PARAM_NAMES.has(key) || !ALLOWED_RELATIVE_ANCHOR_KEYS.has(key)) {
      throw new Error(
        `Repair blocked: unsupported key "${key}" inside repairPatch.selector.relativeAnchor.`,
      );
    }
  }
  const rawName = rec["name"];
  if (typeof rawName !== "string") {
    throw new Error("Repair blocked: repairPatch.selector.relativeAnchor.name must be a string.");
  }
  assertSafeSelectorCueString(rawName, "repairPatch.selector.relativeAnchor.name");
  const relationRaw = rec["relation"] ?? "near";
  if (typeof relationRaw !== "string" || !RELATIVE_ANCHOR_RELATION_SET.has(relationRaw)) {
    throw new Error(
      `Repair blocked: invalid relation "${String(relationRaw)}" in repairPatch.selector.relativeAnchor.`,
    );
  }
  const out: RelativeAnchor = {
    relation: relationRaw as RelativeAnchor["relation"],
    name: rawName.trim().slice(0, 200),
  };
  if (rec["role"] !== undefined) {
    if (typeof rec["role"] !== "string") {
      throw new Error("Repair blocked: repairPatch.selector.relativeAnchor.role must be a string.");
    }
    assertSafeSelectorCueString(rec["role"], "repairPatch.selector.relativeAnchor.role");
    out.role = rec["role"].trim().slice(0, 80);
  }
  if (rec["text"] !== undefined) {
    if (typeof rec["text"] !== "string") {
      throw new Error("Repair blocked: repairPatch.selector.relativeAnchor.text must be a string.");
    }
    assertSafeSelectorCueString(rec["text"], "repairPatch.selector.relativeAnchor.text");
    out.text = rec["text"].trim().slice(0, 200);
  }
  return out;
}

function sanitizeOcrFallbackCue(raw: unknown): string | OcrFallbackCue {
  if (typeof raw === "string") {
    assertSafeSelectorCueString(raw, "repairPatch.selector.ocrFallback");
    return raw.trim().slice(0, 200);
  }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new Error(
      'Repair blocked: selector cue "ocrFallback" must be a string or { text, matchMode?, regionHint? }.',
    );
  }
  const rec = raw as Record<string, unknown>;
  for (const key of Object.keys(rec)) {
    if (FORBIDDEN_PARAM_NAMES.has(key) || !ALLOWED_OCR_FALLBACK_KEYS.has(key)) {
      throw new Error(
        `Repair blocked: unsupported key "${key}" inside repairPatch.selector.ocrFallback.`,
      );
    }
  }
  const rawText = rec["text"];
  if (typeof rawText !== "string") {
    throw new Error("Repair blocked: repairPatch.selector.ocrFallback.text must be a string.");
  }
  assertSafeSelectorCueString(rawText, "repairPatch.selector.ocrFallback.text");
  const matchModeRaw = rec["matchMode"] ?? "case_insensitive";
  if (typeof matchModeRaw !== "string" || !OCR_FALLBACK_MATCH_MODE_SET.has(matchModeRaw)) {
    throw new Error(
      `Repair blocked: invalid matchMode "${String(matchModeRaw)}" in repairPatch.selector.ocrFallback.`,
    );
  }
  const out: OcrFallbackCue = {
    text: rawText.trim().slice(0, 200),
    matchMode: matchModeRaw as OcrFallbackCue["matchMode"],
  };
  if (rec["regionHint"] !== undefined) {
    if (typeof rec["regionHint"] !== "string" || !OCR_FALLBACK_REGION_SET.has(rec["regionHint"])) {
      throw new Error(
        `Repair blocked: invalid regionHint "${String(rec["regionHint"])}" in repairPatch.selector.ocrFallback.`,
      );
    }
    out.regionHint = rec["regionHint"] as OcrFallbackCue["regionHint"];
  }
  return out;
}

/** Target-binding / origin keys in an existing selector that a repair may never mutate or drop. */
const IMMUTABLE_SELECTOR_BINDING_KEYS: ReadonlySet<string> = new Set([
  "window",
  "app",
  "title",
  "host",
  "origin",
  "url",
  "uri",
  "href",
  "domain",
]);

/** Unambiguous UI selector-cue argument keys allowed in `patch.args`. */
const ALLOWED_REPAIR_ARG_SELECTOR_KEYS: ReadonlySet<string> = new Set([
  "selector",
  "targetId",
  "target_id",
  "control",
  "controlName",
  "control_name",
  "ariaLabel",
  "aria_label",
  "testId",
  "test_id",
  "cssSelector",
  "css_selector",
  "xpath",
  "role",
  "which",
  "label",
]);

const SELECTOR_URL_OR_SCHEME_RE =
  /[a-z][a-z0-9+.-]*:\/\/|(?:^|[\s"'`(,=])(?:https?|wss?|ftp|file|javascript|data|ssh|mailto|win|mcp):/i;
const SELECTOR_HOST_ORIGIN_ASSIGN_RE =
  /(?:^|[;,&\s"'`({[])(?:host|origin|url|href|uri|domain|endpoint)\s*[:=]/i;

function isUiSelectorStep(step: WorkflowStep): boolean {
  if (step.tool === TOOLS.operate) return true;
  if (step.tool !== undefined) return false;
  return (
    step.tier === "accessibility" ||
    step.tier === "screenshot" ||
    (step.action !== undefined && OPERATE_ACTION_SET.has(step.action))
  );
}

function assertSafeSelectorCueString(value: string, label: string): void {
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 400) {
    throw new Error(`Repair blocked: ${label} must be a non-empty UI selector string (<= 400 chars).`);
  }
  if (SELECTOR_URL_OR_SCHEME_RE.test(trimmed) || SELECTOR_HOST_ORIGIN_ASSIGN_RE.test(trimmed)) {
    throw new Error(
      `Repair blocked: ${label} may not introduce URLs, hosts, origins, or protocol targets.`,
    );
  }
}

function extractSelectorArgsForPrompt(
  step: WorkflowStep,
): Record<string, string | number | boolean> {
  const out: Record<string, string | number | boolean> = {};
  const allowName = isUiSelectorStep(step);
  for (const [k, v] of Object.entries(step.args)) {
    if (ALLOWED_REPAIR_ARG_SELECTOR_KEYS.has(k) || (allowName && k === "name")) {
      out[k] = v;
    }
  }
  return out;
}

function formatStepRepairDiff(originalStep: WorkflowStep, patchedStep: WorkflowStep): string {
  const lines: string[] = [`step "${originalStep.id}" UI selector repair:`];
  const origSel = JSON.stringify(originalStep.selector ?? null);
  const nextSel = JSON.stringify(patchedStep.selector ?? null);
  if (origSel !== nextSel) {
    lines.push(`- selector: ${origSel}`);
    lines.push(`+ selector: ${nextSel}`);
  }
  const argKeys = new Set([...Object.keys(originalStep.args), ...Object.keys(patchedStep.args)]);
  for (const key of [...argKeys].sort((a, b) => a.localeCompare(b))) {
    const before = originalStep.args[key];
    const after = patchedStep.args[key];
    if (before !== after) {
      lines.push(`- args.${key}: ${JSON.stringify(before ?? null)}`);
      lines.push(`+ args.${key}: ${JSON.stringify(after ?? null)}`);
    }
  }
  return lines.join("\n");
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

  private classifyStepExternalEffect(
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

  private collectRunOutcomes(run: DurableWorkflowRunCheckpoint | undefined): VerifiedOutcome[] {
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

  private async ensureSigningKeyPair(): Promise<{ publicKeyPem: string; privateKeyPem: string }> {
    if (this.signingKeyPair) return this.signingKeyPair;
    if (this.dataDir) {
      const keyPath = join(this.dataDir, "workflows", ".signing-key.json");
      if (this.encryptedStore) {
        // Sealed, and handed to Node from memory. The key an older version kept readable is
        // moved in once and deleted. A sealed key that does not open, or opens but holds no
        // key, throws here: a new one is never made over it.
        const document = signingKeyDocument(this.dataDir, this.encryptedStore);
        const text = await document.read();
        await rmdir(dirname(keyPath)).catch(() => undefined);
        const kept = parseSigningKeyPair(text, document.sealedName);
        if (kept) {
          this.signingKeyPair = kept;
          return kept;
        }
        const fresh = generateKeyPairSync("ed25519", {
          publicKeyEncoding: { type: "spki", format: "pem" },
          privateKeyEncoding: { type: "pkcs8", format: "pem" },
        });
        const made = { publicKeyPem: fresh.publicKey, privateKeyPem: fresh.privateKey };
        await document.write(JSON.stringify(made));
        this.signingKeyPair = made;
        return made;
      }
      // Only a key file that is not there is made anew. One that cannot be read, or is read but
      // holds no key, throws here, as the sealed one does: it is never written over.
      let text: string | null = null;
      try {
        text = await readFile(keyPath, "utf8");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
      const kept = parseSigningKeyPair(text, keyPath);
      if (kept) {
        this.signingKeyPair = kept;
        return kept;
      }
      const pair = generateKeyPairSync("ed25519", {
        publicKeyEncoding: { type: "spki", format: "pem" },
        privateKeyEncoding: { type: "pkcs8", format: "pem" },
      });
      this.signingKeyPair = { publicKeyPem: pair.publicKey, privateKeyPem: pair.privateKey };
      await mkdir(join(this.dataDir, "workflows"), { recursive: true, mode: 0o700 });
      // A secret: owner-only, flushed, at a temporary name never written through a link, and
      // put in place by a rename tried again while Windows refuses it for a moment.
      await writeFileDurably(keyPath, JSON.stringify(this.signingKeyPair, null, 2));
      return this.signingKeyPair;
    }
    const pair = generateKeyPairSync("ed25519", {
      publicKeyEncoding: { type: "spki", format: "pem" },
      privateKeyEncoding: { type: "pkcs8", format: "pem" },
    });
    this.signingKeyPair = { publicKeyPem: pair.publicKey, privateKeyPem: pair.privateKey };
    return this.signingKeyPair;
  }

  private async invokeRepairModel(
    ctx: RepairContext,
    options: {
      overrideRepairModel?: RepairModelFn;
      signal?: AbortSignal;
      sessionReadLocalOnly?: boolean;
      outsideText?: boolean;
      visualTaint?: boolean;
    } = {},
  ): Promise<Record<string, unknown>> {
    const fn = options.overrideRepairModel ?? this.repairModel;
    let rawResponse: unknown;
    if (fn) {
      rawResponse = await fn(ctx);
    } else if (this.endpointUrl) {
      const checked = classifyInferenceEndpoint(this.endpointUrl);
      if (!checked.ok) {
        throw new Error(`Repair endpoint refused: ${checked.reason}`);
      }
      const target = serverCallTarget({
        provider: "openai-compatible",
        preset: "custom",
        baseUrl: this.endpointUrl,
        model: this.model,
        apiKey: this.apiKey ?? "",
      });
      const leavesMachine = checked.leavesMachine || !isLocalOnlyLocality(target.locality);
      const taskId = `workflow_repair:${ctx.workflow.id}:${ctx.step.id}`;
      const carried = this.modelCallGate?.routingContext({
        taskId,
        ...(options.signal ? { signal: options.signal } : {}),
      });
      const effectiveExclusion =
        this.exclusionPolicy ??
        new ExclusionPolicy({ home: this.home, workspace: this.workspaceDir });
      const buckets: PrivacySignalBuckets = {
        paths: new Set<string>(carried?.paths ?? []),
        urls: new Set<string>(carried?.urls ?? []),
        apps: new Set<string>(carried?.apps ?? []),
        titles: new Set<string>(carried?.titles ?? []),
        dataKinds: new Set<string>(["workflow_repair", ...(carried?.dataKinds ?? [])]),
      };
      const sessionLocalOnly =
        this.isSessionLocalOnly?.() === true ||
        options.sessionReadLocalOnly === true ||
        buckets.dataKinds.has("local-only");
      if (sessionLocalOnly) {
        buckets.dataKinds.add("local-only");
      }
      collectOffMachinePrivacySignals(
        [ctx.workflow.name, ctx.workflow.description, ctx.step, ctx.failureReason],
        buckets,
        effectiveExclusion,
      );

      const provenance: ProvenanceClass[] = [ctx.workflow.provenanceClass];
      if (
        options.outsideText ||
        options.visualTaint ||
        ctx.workflow.imported === true ||
        ctx.workflow.provenanceClass === "imported"
      ) {
        provenance.push("outside_tainted");
      }

      if (leavesMachine) {
        if (sessionLocalOnly) {
          throw new DataRoutingPolicyViolationError(
            {
              allowed: false,
              mode: "local-only",
              reason:
                "Session has read local-only data; workflow repair cannot leave this machine.",
              matchedRuleId: "session-local-only",
            },
            target.locality,
            target.provider,
          );
        }
        const effectiveRouting =
          this.dataRoutingPolicy ??
          new DataRoutingPolicy({ home: this.home, workspace: this.workspaceDir });
        await effectiveRouting.assertAllowedAsync({
          paths: [...buckets.paths],
          apps: [...buckets.apps],
          urls: [...buckets.urls],
          titles: [...buckets.titles],
          provenance,
          dataKinds: [...buckets.dataKinds],
          targetProvider: target.provider,
          targetLocality: target.locality,
        });
        const exclViolation = findExclusionPolicyViolation(buckets, effectiveExclusion);
        if (exclViolation) {
          throw new DataRoutingPolicyViolationError(
            {
              allowed: false,
              mode: "local-only",
              reason: exclViolation.reason,
              matchedRuleId: "exclusion-policy",
            },
            target.locality,
            target.provider,
          );
        }
        if (!this.modelCallGate) {
          throw noGateRefusal(target);
        }
      }

      let permit: ModelCallPermit | null = null;
      if (this.modelCallGate) {
        permit = await this.modelCallGate.open({
          taskId,
          purpose: "side-question",
          target,
          dataKinds: [...buckets.dataKinds],
          ...(options.signal ? { signal: options.signal } : {}),
        });
      }

      const rawUserPayload = JSON.stringify({
        workflowName: ctx.workflow.name,
        stepIndex: ctx.stepIndex,
        step: {
          id: ctx.step.id,
          tier: ctx.step.tier,
          ...(ctx.step.tool !== undefined ? { tool: ctx.step.tool } : {}),
          ...(ctx.step.action !== undefined ? { action: ctx.step.action } : {}),
          ...(ctx.step.selector !== undefined ? { selector: ctx.step.selector } : {}),
          args: extractSelectorArgsForPrompt(ctx.step),
        },
        failureReason: ctx.failureReason,
      });
      const systemContent = leavesMachine
        ? scrubTextForCloud(REPAIR_SYSTEM_PROMPT, new Map(), this.home, this.userName)
        : REPAIR_SYSTEM_PROMPT;
      const userContent = leavesMachine
        ? scrubTextForCloud(rawUserPayload, new Map(), this.home, this.userName)
        : withoutSecrets(rawUserPayload);

      const url = `${checked.apiBaseUrl}/chat/completions`;
      const headers: Record<string, string> = { "Content-Type": "application/json" };
      if (this.apiKey) headers["Authorization"] = `Bearer ${this.apiKey}`;
      const baseBody = {
        model: this.model,
        messages: [
          {
            role: "system",
            content: systemContent,
          },
          {
            role: "user",
            content: userContent,
          },
        ],
        temperature: 0,
        max_tokens: 512,
        stream: false,
      };
      const reqSignal = options.signal
        ? AbortSignal.any([options.signal, AbortSignal.timeout(15_000)])
        : AbortSignal.timeout(15_000);
      try {
        let res = await this.fetchImpl(url, {
          method: "POST",
          headers,
          body: JSON.stringify({
            ...baseBody,
            chat_template_kwargs: { enable_thinking: false },
          }),
          signal: reqSignal,
        });
        if (!res.ok && (res.status === 400 || res.status === 422)) {
          const errBody = await res.text().catch(() => "");
          if (
            /chat_template_kwargs|enable_thinking|extra_body|unknown[\s_-]*field|unrecognized|additional[\s_-]*propert|extra_forbidden|unexpected[\s_-]*field/i.test(
              errBody,
            )
          ) {
            res = await this.fetchImpl(url, {
              method: "POST",
              headers,
              body: JSON.stringify(baseBody),
              signal: reqSignal,
            });
          }
        }
        if (!res.ok) {
          throw new Error(`Repair endpoint returned HTTP ${res.status}.`);
        }
        const data = (await res.json()) as {
          choices?: { message?: { content?: unknown } }[];
          usage?: { prompt_tokens?: number; completion_tokens?: number };
        };
        rawResponse = data?.choices?.[0]?.message?.content ?? "";
        permit?.settle({
          ok: true,
          inputTokens:
            typeof data?.usage?.prompt_tokens === "number" ? data.usage.prompt_tokens : undefined,
          outputTokens:
            typeof data?.usage?.completion_tokens === "number"
              ? data.usage.completion_tokens
              : undefined,
          estimated: data?.usage?.prompt_tokens === undefined,
        });
      } catch (error) {
        permit?.settle({ ok: false, error, stopped: options.signal?.aborted === true });
        throw error;
      }
    } else {
      throw new Error("No repair model or endpoint configured.");
    }

    if (typeof rawResponse === "object" && rawResponse !== null && !Array.isArray(rawResponse)) {
      return rawResponse as Record<string, unknown>;
    }
    const cleaned = sanitizeVisionOutput(String(rawResponse ?? ""));
    const jsonBlock = cleaned.match(/\{[\s\S]*\}/)?.[0] ?? cleaned;
    const parsed: unknown = JSON.parse(jsonBlock);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      throw new Error("Repair response was not a JSON object.");
    }
    return parsed as Record<string, unknown>;
  }

  private applyValidatedRepairPatch(
    workflow: WorkflowSpec,
    step: WorkflowStep,
    patch: Record<string, unknown>,
  ): WorkflowStep {
    for (const key of Object.keys(patch)) {
      if (FORBIDDEN_PARAM_NAMES.has(key)) {
        throw new Error(`Repair blocked: forbidden key "${key}".`);
      }
    }
    // Preserve F17e ReDoS rejection before the selector-only key allowlist rejects `expectedOutputPattern`.
    if (typeof patch["expectedOutputPattern"] === "string") {
      compileSafeRegex(patch["expectedOutputPattern"], "repairPatch.expectedOutputPattern");
    }
    if (typeof patch["capability"] === "string") {
      if (!workflow.requiredCapabilities.includes(patch["capability"])) {
        throw new Error(
          `Repair blocked: capability "${patch["capability"]}" exceeds workflow ceiling [${workflow.requiredCapabilities.join(", ")}].`,
        );
      }
    }

    assertBundleClean(patch, "repairPatch");

    for (const key of Object.keys(patch)) {
      if (!ALLOWED_REPAIR_PATCH_TOP_KEYS.has(key)) {
        throw new Error(
          `Repair blocked: only UI selector cues may be patched ("${key}" mutation is forbidden).`,
        );
      }
    }

    let nextSelector: WorkflowStep["selector"] = step.selector;
    let selectorUpdated = false;
    if (Object.hasOwn(patch, "selector") && patch["selector"] !== undefined) {
      const rawSelector = patch["selector"];
      const origSelStr = typeof step.selector === "string" ? step.selector.trim() : "";
      const origSelObj =
        typeof step.selector === "object" && step.selector !== null && !Array.isArray(step.selector)
          ? (step.selector as Record<string, unknown>)
          : null;

      if (typeof rawSelector === "string") {
        if (/^(?:win|mcp):/i.test(origSelStr)) {
          throw new Error(
            "Repair blocked: cannot replace a target window or MCP selector binding.",
          );
        }
        if (origSelObj) {
          for (const origKey of Object.keys(origSelObj)) {
            if (IMMUTABLE_SELECTOR_BINDING_KEYS.has(origKey.toLowerCase())) {
              throw new Error(
                `Repair blocked: cannot drop immutable target/origin selector field "${origKey}".`,
              );
            }
          }
        }
        assertSafeSelectorCueString(rawSelector, "repairPatch.selector");
        nextSelector = rawSelector.trim();
        selectorUpdated = true;
      } else if (
        typeof rawSelector === "object" &&
        rawSelector !== null &&
        !Array.isArray(rawSelector)
      ) {
        const sanitizedSel: Record<string, unknown> = {};
        let cueCount = 0;
        for (const [k, v] of Object.entries(rawSelector as Record<string, unknown>)) {
          if (FORBIDDEN_PARAM_NAMES.has(k)) {
            throw new Error(`Repair blocked: forbidden selector key "${k}".`);
          }
          const lowerK = k.toLowerCase();
          if (IMMUTABLE_SELECTOR_BINDING_KEYS.has(lowerK)) {
            if (origSelObj && Object.hasOwn(origSelObj, k) && origSelObj[k] === v) {
              if (typeof v === "string" || typeof v === "number" || typeof v === "boolean") {
                sanitizedSel[k] = v;
              }
              continue;
            }
            throw new Error(
              `Repair blocked: immutable target/origin selector field "${k}" cannot be mutated.`,
            );
          }
          if (!ALLOWED_SELECTOR_CUE_KEYS.has(k)) {
            throw new Error(
              `Repair blocked: non-selector key "${k}" is forbidden in repairPatch.selector.`,
            );
          }
          if (k === "relativeAnchor") {
            sanitizedSel[k] = sanitizeRelativeAnchorCue(v);
            cueCount += 1;
            continue;
          }
          if (k === "ocrFallback") {
            sanitizedSel[k] = sanitizeOcrFallbackCue(v);
            cueCount += 1;
            continue;
          }
          if (typeof v !== "string" && typeof v !== "number" && typeof v !== "boolean") {
            throw new Error(
              `Repair blocked: selector cue "${k}" must be a primitive string, number, or boolean.`,
            );
          }
          if (typeof v === "string") {
            assertSafeSelectorCueString(v, `repairPatch.selector.${k}`);
            sanitizedSel[k] = v.trim();
          } else {
            sanitizedSel[k] = v;
          }
          cueCount += 1;
        }
        if (cueCount === 0) {
          throw new Error("Repair blocked: selector object must include at least one UI selector cue.");
        }
        // Preserve immutable target-binding fields from the original step selector so repair
        // cannot unbind a step from its original window, app, host, or origin.
        if (origSelObj) {
          for (const [origKey, origVal] of Object.entries(origSelObj)) {
            if (
              IMMUTABLE_SELECTOR_BINDING_KEYS.has(origKey.toLowerCase()) &&
              !Object.hasOwn(sanitizedSel, origKey) &&
              (typeof origVal === "string" ||
                typeof origVal === "number" ||
                typeof origVal === "boolean")
            ) {
              sanitizedSel[origKey] = origVal;
            }
          }
        }
        nextSelector = sanitizedSel;
        selectorUpdated = true;
      } else {
        throw new Error("Repair blocked: selector must be a string or UI selector cue object.");
      }
    }

    let mergedArgs = step.args;
    let argsUpdated = false;
    if (Object.hasOwn(patch, "args") && patch["args"] !== undefined) {
      if (typeof patch["args"] !== "object" || patch["args"] === null || Array.isArray(patch["args"])) {
        throw new Error("Repair blocked: args patch must be a plain object.");
      }
      const allowNameArg = isUiSelectorStep(step);
      const nextArgs: Record<string, string | number | boolean> = { ...step.args };
      let patchedArgCount = 0;
      for (const [k, v] of Object.entries(patch["args"] as Record<string, unknown>)) {
        if (FORBIDDEN_PARAM_NAMES.has(k)) {
          throw new Error(`Repair blocked: forbidden argument key "${k}".`);
        }
        const allowedKey =
          ALLOWED_REPAIR_ARG_SELECTOR_KEYS.has(k) || (allowNameArg && k === "name");
        if (!allowedKey) {
          throw new Error(
            `Repair blocked: non-selector argument "${k}" cannot be mutated by workflow repair.`,
          );
        }
        if (typeof v !== "string" && typeof v !== "number" && typeof v !== "boolean") {
          throw new Error(
            `Repair blocked: selector argument "${k}" must be a string, number, or boolean.`,
          );
        }
        if (typeof v === "string") {
          assertSafeSelectorCueString(v, `repairPatch.args.${k}`);
          nextArgs[k] = v.trim();
        } else {
          nextArgs[k] = v;
        }
        patchedArgCount += 1;
      }
      if (patchedArgCount > 0) {
        mergedArgs = nextArgs;
        argsUpdated = true;
      }
    }

    if (!selectorUpdated && !argsUpdated) {
      throw new Error("Repair blocked: patch contained no UI selector cue changes.");
    }

    const merged = {
      ...step,
      ...(selectorUpdated ? { selector: nextSelector } : {}),
      ...(argsUpdated ? { args: mergedArgs } : {}),
    };
    return WorkflowStepSchema.parse(merged);
  }

  /**
   * Everything decided before a step may run, without running it or asking anyone: the exact
   * invocation, the CapabilityGrant path limits, hands-off, whether its checks look somewhere
   * private, and every permission verdict. "blocked" refuses; each "ask" is collected so the
   * user is asked once, about the exact invocation.
   */
  private async gateStep(
    workflow: WorkflowSpec,
    step: WorkflowStep,
    params: Readonly<Record<string, unknown>>,
    options: ExecuteWorkflowOptions,
    turnState?: {
      readonly outsideText: boolean;
      readonly visualTaint?: VisualCaptureTarget | null;
    },
  ): Promise<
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
      }
  > {
    const { renderedArgs, renderedAction, renderedCommand, plan, invocation, subject } =
      renderStepPlan(workflow.id, step, params);
    const basePolicy = this.policyContext();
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
      this.workspaceDir,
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
          workspace: options.enforcedWorkspace ?? policy.workspace ?? this.workspaceDir,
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

  private async runSingleStep(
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
  ): Promise<{
    ok: boolean;
    output?: string;
    receipt?: unknown;
    externalEffect?: ExternalStepEffectDescriptor | null;
    reason?: string;
    nonRepairable?: boolean;
    /** The step's tool was called (whatever came of it). */
    reachedTool?: boolean;
  }> {
    const gate = await this.gateStep(workflow, step, params, options, turnState);
    // An MCP or plugin step that ends before its executor runs it is written down here; one
    // that runs is written down by the executor.
    const external =
      step.tool?.startsWith("mcp:") === true || step.tool?.startsWith("plugin:") === true;
    const noteUnrun = (outcome: ActionOutcome, asked: boolean): void => {
      if (external && step.tool) {
        this.recordExternalStep?.({ tool: step.tool, input: step.args, outcome, asked });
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

    const approveStepFn = options.approveStep ?? this.approveStep;
    const approveRepairFn = options.approveRepair ?? this.approveRepair;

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
      const checkRes = await evaluateCheck(step.preCheck, this.checkDeps, policy, "preCheck");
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

    const externalEffect = this.classifyStepExternalEffect(
      workflow,
      step,
      stepIndex,
      invocation,
      renderedArgs,
      renderedCommand,
      renderedAction,
      options,
    );

    if (this.durableStore && durableRunId) {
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
        await this.durableStore.markExternalInFlight(durableRunId, stepIndex, {
          stepId: step.id,
          idempotencyKey,
          workflowRevision,
          inputsHash,
          effectKind: externalEffect.effectKind,
          ...(externalEffect.target !== undefined ? { target: externalEffect.target } : {}),
          ...(externalEffect.probeSpec ? { probeSpec: externalEffect.probeSpec } : {}),
        });
      } else {
        await this.durableStore.markStepRunning(durableRunId, stepIndex, {
          stepId: step.id,
          idempotencyKey,
          workflowRevision,
          inputsHash,
        });
      }
    }

    if (this.durableStore && options.missionId) {
      try {
        await this.durableStore.assertExecutionAllowedByLease({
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

    const execRes = await this.stepExecutor({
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
      const postRes = await evaluateCheck(step.postCheck, this.checkDeps, policy, "postCheck");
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
    for (let idx = 0; idx < workflow.steps.length; idx += 1) {
      const step = workflow.steps[idx];
      if (!step) continue;
      try {
        const gate = await this.gateStep(workflow, step, params, previewOptions);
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
    let loaded: WorkflowSpec | null;
    if (typeof workflowOrId === "string") {
      loaded = await this.recorder.load(workflowOrId);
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
    const runId = this.durableStore ? (options.runId ?? `wfrun-${randomUUID().slice(0, 12)}`) : options.runId;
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

    if (this.durableStore && runId) {
      await this.durableStore.load();
      let durableRun = this.durableStore.getWorkflowRun(runId);
      if (durableRun && durableRun.workflowId === activeWorkflow.id) {
        if (options.crashRecoveryDecision) {
          durableRun = await this.durableStore.resolveRunWaitingApproval(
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
              verifiedOutcomes: this.collectRunOutcomes(durableRun),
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
          await this.durableStore.reconcileAfterRestart({
            runIds: [runId],
            probes: options.externalProbes,
            fallbackProbe: options.fallbackExternalProbe,
            reloadFromDisk: false,
            ...(hasPersistedBinding
              ? { expectedRevision: workflowRevision, expectedInputsHash: inputsHash }
              : {}),
          });
          durableRun = this.durableStore.getWorkflowRun(runId);
        }

        if (durableRun) {
          for (let idx = 0; idx < activeWorkflow.steps.length; idx += 1) {
            const st = durableRun.stepStates[idx];
            if (!st || st.status !== "verified_done") continue;
            if (hasPersistedBinding) {
              const reuse = this.durableStore.canReuseStepReceipt(runId, idx, {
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
              verifiedOutcomes: this.collectRunOutcomes(durableRun),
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
              verifiedOutcomes: this.collectRunOutcomes(durableRun),
            };
          }

          startAt = Math.max(durableRun.currentStepIndex, resumed?.nextStep ?? 0);
          turnOutsideText = Boolean(resumed?.outsideText || durableRun.outsideText);
          turnVisualTaint = resumed?.visualTaint ?? durableRun.visualTaint ?? null;
        }
      } else {
        await this.durableStore.initWorkflowRun({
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
        if (this.durableStore && runId) {
          void this.durableStore.updateRunTaint(runId, {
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
        if (this.durableStore && runId) {
          void this.durableStore.updateRunTaint(runId, {
            outsideText: turnOutsideText,
            visualTaint: turnVisualTaint,
          });
        }
        options.onVisualTaint?.(seen);
      },
    };
    const hasRepair =
      options.noRepair !== true &&
      Boolean(options.repairModel || this.repairModel || this.endpointUrl);
    const maxAttempts = Math.min(
      3,
      Math.max(1, options.maxRepairAttempts ?? this.maxRepairAttempts),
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
      if (this.durableStore && runId) {
        if (isPauseOrTakeover) {
          await this.durableStore.markRunPaused(runId, idx);
        } else {
          await this.durableStore.markRunCancelled(runId, detail ?? reason);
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
      const latestRun = this.durableStore && runId ? this.durableStore.getWorkflowRun(runId) : undefined;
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
        ...(this.durableStore ? { verifiedOutcomes: this.collectRunOutcomes(latestRun) } : {}),
      };
    };

    const vigilEnabled = options.enableVigilEfsm ?? this.enableVigilEfsm;
    const guiObserver = options.observeGuiState ?? this.observeGuiState;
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
        this.durableStore && runId ? this.durableStore.getWorkflowRun(runId) : undefined;
      const existingStepState = currentDurableRun?.stepStates[idx];
      const stepHasBinding =
        currentDurableRun?.workflowRevision !== undefined ||
        currentDurableRun?.inputsHash !== undefined ||
        existingStepState?.receiptBinding !== undefined ||
        existingStepState?.workflowRevision !== undefined ||
        existingStepState?.inputsHash !== undefined;
      const canReuseExisting =
        existingStepState?.status === "verified_done" &&
        this.durableStore &&
        runId &&
        (!stepHasBinding ||
          this.durableStore.canReuseStepReceipt(runId, idx, {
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
      let firstTry: Awaited<ReturnType<WorkflowRunner["runSingleStep"]>>;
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
          if (this.durableStore && runId) {
            await this.durableStore.markStepFailed(runId, idx, blockReason);
            await this.durableStore.markRunFailed(runId, blockReason);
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
            this.durableStore && runId ? this.durableStore.getWorkflowRun(runId) : undefined;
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
            ...(this.durableStore ? { verifiedOutcomes: this.collectRunOutcomes(latestRun) } : {}),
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
          firstTry = await this.runSingleStep(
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
        firstTry = await this.runSingleStep(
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
        if (this.durableStore && runId) {
          if (firstTry.externalEffect && !options.dryRun) {
            // Phase 2 external action fence: durably persist `verified_done` + receipt AFTER confirmation.
            await this.durableStore.markExternalVerified(runId, idx, {
              ...(safeOutput !== undefined ? { output: safeOutput } : {}),
              ...(safeReceipt !== undefined ? { receipt: safeReceipt } : {}),
              workflowRevision,
              inputsHash,
              outsideText: turnOutsideText,
              visualTaint: turnVisualTaint,
            });
          } else {
            await this.durableStore.markStepVerified(runId, idx, {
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
        if (this.durableStore && runId) {
          await this.durableStore.markStepFailed(runId, idx, failReason);
          await this.durableStore.markRunFailed(runId, failReason);
        }
        stepResults.push({
          stepId: step.id,
          index: idx,
          ok: false,
          repaired: false,
          reason: firstTry.reason !== undefined ? scrubDurableText(firstTry.reason) : undefined,
        });
        traceOutcomes.push({ stepId: step.id, stepIndex: idx, ok: false, error: failReason });
        const latestRun = this.durableStore && runId ? this.durableStore.getWorkflowRun(runId) : undefined;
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
          ...(this.durableStore ? { verifiedOutcomes: this.collectRunOutcomes(latestRun) } : {}),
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
          const patch = await this.invokeRepairModel(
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
          const patchedStep = this.applyValidatedRepairPatch(activeWorkflow, step, patch);
          if (observedGui?.availableElements && observedGui.availableElements.length > 0) {
            const postPatchDrift = detectUiSelectorDrift(patchedStep, observedGui.availableElements);
            if (postPatchDrift.drifted) {
              lastFailure = scrubDurableText(
                `Repaired selector still drifted against live UI: ${postPatchDrift.reason}`,
              );
              continue;
            }
          }
          const recheck = await this.runSingleStep(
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
            const nowIso = this.now().toISOString();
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
            if (this.dataDir) {
              await this.recorder.save(activeWorkflow);
            }
            workflowRevision = computeCurrentRevision();
            const safeRecheckOutput =
              recheck.output !== undefined ? scrubDurableText(recheck.output) : undefined;
            const safeRecheckReceipt =
              recheck.receipt !== undefined ? scrubDurableValue(recheck.receipt) : undefined;
            if (this.durableStore && runId) {
              if (recheck.externalEffect && !options.dryRun) {
                await this.durableStore.markExternalVerified(runId, idx, {
                  ...(safeRecheckOutput !== undefined ? { output: safeRecheckOutput } : {}),
                  ...(safeRecheckReceipt !== undefined ? { receipt: safeRecheckReceipt } : {}),
                  workflowRevision,
                  inputsHash,
                  outsideText: turnOutsideText,
                  visualTaint: turnVisualTaint,
                });
              } else {
                await this.durableStore.markStepVerified(runId, idx, {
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
        if (this.durableStore && runId) {
          await this.durableStore.markStepFailed(runId, idx, safeLastFailure);
          await this.durableStore.markRunFailed(runId, safeLastFailure);
        }
        stepResults.push({
          stepId: step.id,
          index: idx,
          ok: false,
          repaired: false,
          reason: safeLastFailure,
        });
        traceOutcomes.push({ stepId: step.id, stepIndex: idx, ok: false, error: safeLastFailure });
        const latestRun = this.durableStore && runId ? this.durableStore.getWorkflowRun(runId) : undefined;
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
          ...(this.durableStore ? { verifiedOutcomes: this.collectRunOutcomes(latestRun) } : {}),
        };
      }
    }

    let finalRun: DurableWorkflowRunCheckpoint | undefined;
    if (this.durableStore && runId) {
      finalRun = await this.durableStore.markRunCompleted(runId);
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
      ...(this.durableStore ? { verifiedOutcomes: this.collectRunOutcomes(finalRun) } : {}),
    };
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

  private async assertNoSymlinkPath(
    targetPath: string,
    rawLabel: string,
    op: "export" | "import",
  ): Promise<void> {
    const leafStat = await lstat(targetPath).catch(() => null);
    if (leafStat?.isSymbolicLink()) {
      throw new Error(`Refused symlink workflow ${op} path "${rawLabel}".`);
    }
    const parentDir = dirname(targetPath);
    const wsNorm = resolve(this.workspaceDir);
    const relFromWs = relative(wsNorm, parentDir);
    const insideWs =
      relFromWs === "" || (!relFromWs.startsWith("..") && !isAbsolute(relFromWs));
    let checkBase: string;
    let checkRel: string;
    if (insideWs) {
      checkBase = wsNorm;
      checkRel = relFromWs;
    } else {
      checkBase = parse(parentDir).root;
      checkRel = relative(checkBase, parentDir);
    }
    if (checkRel && checkRel !== ".") {
      let cur = checkBase;
      for (const part of checkRel.split(/[/\\]/).filter(Boolean)) {
        if (part === ".") continue;
        cur = join(cur, part);
        const partStat = await lstat(cur).catch(() => null);
        if (partStat?.isSymbolicLink() && !(await isDarwinRootSystemSymlink(cur))) {
          throw new Error(`Refused symlink ancestor in workflow ${op} path "${rawLabel}".`);
        }
      }
    }
  }

  async exportWorkflow(workflowId: string, outputPath?: string): Promise<string> {
    const workflow = await this.recorder.load(workflowId);
    if (!workflow) {
      throw new Error(`Unknown workflow "${workflowId}".`);
    }
    const cleanWorkflow = scrubValueForExport(workflow) as Record<string, unknown>;
    const digestSha256 = formatSegmentedSha256(sha256Hex(cleanWorkflow));
    const exportedAt = this.now().toISOString();
    const { publicKeyPem, privateKeyPem } = await this.ensureSigningKeyPair();
    const signedPayload = canonicalBytes({
      schema: "astra.workflow.v1",
      exportedAt,
      workflow: cleanWorkflow,
      digestSha256,
    });
    const signature = sign(null, signedPayload, privateKeyPem).toString("base64");
    const bundle: AstraWorkflowBundle = {
      schema: "astra.workflow.v1",
      exportedAt,
      workflow: cleanWorkflow,
      digestSha256,
      signerPublicKeyPem: publicKeyPem,
      signature,
    };
    const json = JSON.stringify(bundle, null, 2);
    if (outputPath) {
      const targetPath = isAbsolute(outputPath)
        ? resolve(outputPath)
        : resolve(this.workspaceDir, outputPath);
      await this.assertNoSymlinkPath(targetPath, outputPath, "export");
      // A readable bundle is never written under the data folder, where only sealed files are.
      if (this.dataDir) await assertExportTargetOutsideDataDir(targetPath, this.dataDir);
      await mkdir(dirname(targetPath), { recursive: true });
      const flags = fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_TRUNC;
      const fh = await openNoFollow(targetPath, flags, 0o600);
      try {
        await fh.writeFile(json, { encoding: "utf8" });
        await fh.chmod(0o600).catch(() => undefined);
      } finally {
        await fh.close();
      }
    }
    return json;
  }

  async importWorkflow(rawOrPath: string): Promise<WorkflowSpec> {
    const trimmed = rawOrPath.trim();
    let rawJson: string;
    if (trimmed.startsWith("{")) {
      rawJson = trimmed;
    } else {
      const targetPath = isAbsolute(trimmed)
        ? resolve(trimmed)
        : resolve(this.workspaceDir, trimmed);
      await this.assertNoSymlinkPath(targetPath, trimmed, "import");
      const fh = await openNoFollow(targetPath, fsConstants.O_RDONLY);
      try {
        rawJson = await fh.readFile({ encoding: "utf8" });
      } finally {
        await fh.close();
      }
    }

    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(rawJson);
    } catch {
      throw new Error("Corrupted JSON in .astraworkflow.json bundle.");
    }

    assertNoForbiddenKeys(parsedJson, "bundle");

    const bundle = AstraWorkflowBundleSchema.parse(parsedJson);
    assertBundleClean(bundle.workflow, "workflow");

    const actualDigest = sha256Hex(bundle.workflow);
    const expectedBuf = Buffer.from(normalizeDigestHex(bundle.digestSha256), "hex");
    const actualBuf = Buffer.from(actualDigest, "hex");
    if (expectedBuf.length !== actualBuf.length || !timingSafeEqual(expectedBuf, actualBuf)) {
      throw new Error("Workflow bundle SHA-256 digest mismatch.");
    }

    const signedPayload = canonicalBytes({
      schema: bundle.schema,
      exportedAt: bundle.exportedAt,
      workflow: bundle.workflow,
      digestSha256: bundle.digestSha256,
    });
    const sigBytes = Buffer.from(bundle.signature, "base64");
    const candidateKeys =
      this.trustedPublicKeysPem && this.trustedPublicKeysPem.length > 0
        ? this.trustedPublicKeysPem
        : [bundle.signerPublicKeyPem];
    const sigOk = candidateKeys.some((pub) => {
      try {
        return verify(null, signedPayload, pub, sigBytes);
      } catch {
        return false;
      }
    });
    if (!sigOk) {
      throw new Error("Workflow bundle Ed25519 signature verification failed.");
    }

    const restoredWorkflow = restoreImportedDigests(bundle.workflow) as Record<string, unknown>;
    // "A task he saved" is something he approved here, in a save prompt; a bundle from anywhere
    // else cannot carry that approval in, so its marker is dropped (see savedTasks.ts).
    delete restoredWorkflow["savedTask"];
    const validatedSpec = WorkflowSpecSchema.parse({
      ...restoredWorkflow,
      status: "proposed",
      imported: true,
      provenanceClass: "imported",
      untrusted: true,
      ratifiedAt: null,
      signature: bundle.signature,
    });
    validateWorkflowPatterns(validatedSpec);
    if (!this.dataDir) {
      return validatedSpec;
    }
    // An import never replaces a workflow already here (ratified or not): it takes a new id,
    // and a new slug when its slug is taken, so it cannot shadow a trusted `workflow:<slug>`
    // tool either. The file is created exclusively, so a race cannot overwrite one.
    const saved = this.importChain.then(() => this.saveImported(validatedSpec));
    this.importChain = saved.catch(() => undefined);
    return saved;
  }

  private async saveImported(spec: WorkflowSpec): Promise<WorkflowSpec> {
    let candidate = spec;
    for (let attempt = 0; ; attempt += 1) {
      // Listed afresh on every try: whatever took the id since may have taken the slug too.
      const takenSlugs = new Set((await this.recorder.list()).map((w) => w.slug));
      if (
        attempt > 0 ||
        takenSlugs.has(candidate.slug) ||
        (await this.recorder.load(candidate.id)) !== null
      ) {
        candidate = this.renamedImport(spec, takenSlugs);
      }
      try {
        await this.recorder.saveNew(candidate);
        return candidate;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "EEXIST" || attempt >= 4) throw err;
      }
    }
  }

  private renamedImport(spec: WorkflowSpec, takenSlugs: ReadonlySet<string>): WorkflowSpec {
    const suffix = randomUUID().replace(/-/g, "").slice(0, 8);
    return WorkflowSpecSchema.parse({
      ...spec,
      id: `${spec.id.slice(0, 100)}-import-${suffix}`,
      slug: takenSlugs.has(spec.slug) ? `${spec.slug.slice(0, 64)}-import-${suffix}` : spec.slug,
    });
  }

  async ratifyWorkflow(workflowId: string): Promise<WorkflowSpec> {
    const existing = await this.recorder.load(workflowId);
    if (!existing) {
      throw new Error(`Unknown workflow "${workflowId}".`);
    }
    if (existing.status === "revoked") {
      throw new Error(`Workflow "${workflowId}" is revoked and cannot be ratified.`);
    }
    assertBundleClean(existing, "workflow");
    validateWorkflowPatterns(existing);
    const nowIso = this.now().toISOString();
    const updated: WorkflowSpec = {
      ...existing,
      status: "active",
      untrusted: false,
      ratifiedAt: nowIso,
      updatedAt: nowIso,
    };
    await this.recorder.save(updated);
    return updated;
  }
}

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

class RepairModelUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RepairModelUnavailableError";
  }
}

const ObservedUiElementParamSchema = z.object({
  role: z.string().min(1).max(64),
  name: z.string().min(1).max(256),
  text: z.string().max(512).optional(),
  ariaLabel: z.string().max(256).optional(),
  testId: z.string().max(128).optional(),
  automationId: z.string().max(128).optional(),
  window: z.string().max(256).optional(),
  app: z.string().max(128).optional(),
  nearbyLandmarks: z.array(z.string().min(1).max(128)).max(16).optional(),
});

const MemoryRepairProbeParamSchema = z.object({
  workflowId: z.string().min(1).max(128).optional(),
  id: z.string().min(1).max(128).optional(),
  stepId: z.string().min(1).max(128).optional(),
  stepIndex: z.number().int().min(0).max(256).optional(),
  observedElements: z.array(ObservedUiElementParamSchema).max(128),
  minConfidence: z.number().min(0.3).max(0.99).optional(),
});

const principalContextStore = new AsyncLocalStorage<{ principal?: string }>();

export const DAEMON_STEP_FAILED_RE =
  /^(?:That failed:|Not saved\b|Not run\b|Not done\.|The user said no|Too many steps|Refused\b|Exit code \S+ \(failed\)|It was stopped after running too long|No open window matches|That window is gone|Nothing was (?:set|added|removed|listed|closed|changed|copied|pressed|clicked|typed|filled in|sent|scrolled|heard)|That time could not be understood|No player is open|No running mission|Nothing running has the id|No memory has the id|No installed application matches|There is nothing unused|No phone is (?:paired|in reach)|No machine is called|No other machines have been added|No control matches|Several controls match|This program does not describe)/;

function buildDaemonPolicyContext(daemon: AstraDaemon): PolicyContext {
  const cfg = daemon.getConfigStore().value;
  const env = daemon.getEnvironment();
  const fleet = daemon.getFleet();
  const mcpHub = daemon.getMcpHub();
  const safety = daemon.getSafetyHandle();
  const adapter = daemon.getPlatformAdapter();
  const reach = daemon.getReach();
  const principal = principalContextStore.getStore()?.principal;
  const workspace = daemon.getWorkspaceDir();
  const home = env?.home ?? homedir();
  const handsOff = cfg.handsOff;

  return {
    workspace,
    home,
    privateDirs: daemon.getPrivateDirs(),
    handsOff,
    sight: daemon.getSight() ?? undefined,
    maySeeScreen: cfg.sight.withoutAsking,
    pictureModel: () => daemon.getSight()?.pictureModelState() ?? "here",
    userAddress: cfg.character.userAddress,
    protectedFiles: [deckLogFile(workspace)],
    // The daemon's one sequence guard, under no session: a step of a run in the background
    // is judged against everything read of late, and what it reads stands against her
    // conversation too (see `ToolSequenceGuard`).
    sequenceGuard: daemon.getSequenceGuard(),
    pluginAction: (toolName: string) => daemon.pluginActionTraitsFor(toolName),
    ...(adapter
      ? { windows: async () => (await adapter.windowManager.layout()).windows }
      : reach
        ? { windows: async () => (await desktopLayout(reach.handsServices.scriptDir)).windows }
        : {}),
    ownApps: reach?.handsServices.ownApps ?? ["Astra Navi", "astra-navi-desktop", "ai-chan-desktop"],
    ...(fleet
      ? {
          findMachine: (name: string) => fleet.find(name) as Machine,
          machines: () => fleet.machines(),
        }
      : {}),
    ...(mcpHub
      ? {
          mcpAnnotations: (toolName: string) => mcpHub.annotationsForTool(toolName),
          // Judged in the context of the call: a step after outside text, or after a picture
          // of the screen, is asked about as the same call is in her conversation.
          mcpPolicy: mcpHub.policyHook(() => ({
            workspace,
            handsOff,
            sequenceGuard: daemon.getSequenceGuard(),
            ...(principal ? { principal } : {}),
            ...(safety?.grantStore ? { capabilityGrants: safety.grantStore } : {}),
          })),
        }
      : {}),
    ...(safety?.grantStore ? { capabilityGrants: safety.grantStore } : {}),
    ...(principal ? { principal } : {}),
  };
}

/**
 * Puts one workflow action to the user through the daemon's approval card. Only an explicit
 * yes allows; no card handler, an away caller, or any other answer is a no.
 */
async function askDaemonUserAboutStep(
  daemon: AstraDaemon,
  card: StepCardRequest,
): Promise<boolean> {
  return (await putStepToUser(daemon, card)) === "yes";
}

interface StepCardRequest {
  workflow: WorkflowSpec;
  step: WorkflowStep;
  stepIndex: number;
  title: string;
  command: string;
  reason: string;
  sensitive: boolean;
  signal?: AbortSignal;
}

/**
 * The same question, with who answered: `nobody` when it could not be shown or nobody gave an
 * answer (her action record then says refused, not that the user said no).
 */
async function putStepToUser(
  daemon: AstraDaemon,
  card: StepCardRequest,
): Promise<"yes" | "no" | "nobody"> {
  const uiBridge = daemon.getUiBridge();
  if (!uiBridge.onAskUserStep) {
    return "nobody";
  }
  const answer = await uiBridge.onAskUserStep(
    {
      id: `wf-${card.workflow.id}-${card.step.id}-${card.stepIndex}`,
      missionId: card.workflow.id,
      mission: card.workflow.name,
      step: card.stepIndex + 1,
      steps: card.workflow.steps.length,
      title: card.title,
      where: "here",
      command: card.command,
      reason: card.reason,
      askedAt: new Date().toISOString(),
    },
    card.sensitive,
    card.signal ?? new AbortController().signal,
  );
  return answer === true ? "yes" : answer === false ? "no" : "nobody";
}

function buildDaemonInteractiveApproveStep(daemon: AstraDaemon): StepApprovalFn {
  return async (ctx) => {
    const verdictReason =
      "reason" in ctx.verdict ? ctx.verdict.reason : "Step requires explicit approval.";
    const verdictSensitive =
      "sensitive" in ctx.verdict ? Boolean(ctx.verdict.sensitive) : false;
    // The card shows the exact call (tool, target window, text) as `command`, and the
    // plain question the tool itself would ask, so nothing that runs is left out.
    const plain = [ctx.summary.title, ctx.summary.detail, ctx.summary.note]
      .filter((part): part is string => typeof part === "string" && part.length > 0)
      .join(" — ");
    const answer = await putStepToUser(daemon, {
      workflow: ctx.workflow,
      step: ctx.step,
      stepIndex: ctx.stepIndex,
      title: `Workflow step "${ctx.step.id}" (${ctx.invocation?.tool ?? "nothing to run"})`,
      command: ctx.exactAction,
      reason: plain ? `${plain}\n${verdictReason}` : verdictReason,
      sensitive: verdictSensitive,
      ...(ctx.signal ? { signal: ctx.signal } : {}),
    });
    if (answer === "nobody") ctx.noteNobodyToAsk?.();
    return answer === "yes";
  };
}

/**
 * Interactive O-5 human diff confirmation gate for daemon-repaired workflow steps.
 * Always fails closed during Hands-Off mode or when no human confirmation surface is open.
 */
export function buildDaemonInteractiveApproveRepair(daemon: AstraDaemon): RepairApprovalFn {
  return async (ctx) => {
    if (daemon.getConfigStore().value.handsOff) {
      return false;
    }
    const stepIndex = Math.max(
      0,
      ctx.workflow.steps.findIndex((s) => s.id === ctx.originalStep.id),
    );
    const safeAction = withoutSecrets(
      ctx.exactAction ??
        ctx.patchedStep.tool ??
        ctx.patchedStep.action ??
        ctx.patchedStep.command ??
        "step",
    ).slice(0, 400);
    const safeDiff = withoutSecrets(
      ctx.diff ??
        `Repaired workflow step "${ctx.originalStep.id}" selector; confirm before executing or persisting.`,
    ).slice(0, 1200);
    const answer = await putStepToUser(daemon, {
      workflow: ctx.workflow,
      step: ctx.patchedStep,
      stepIndex,
      title: `Approve repaired step "${ctx.originalStep.id}"`,
      command: safeAction,
      reason: safeDiff,
      sensitive: true,
    });
    return answer === "yes";
  };
}

/**
 * Default read-only live GUI state observer for `VigilEfsmShield` and zero-LLM `MemoryRepair`
 * (`H2.1b`). Queries `PlatformAdapter.windowManager.layout()` and `accessibilityTree.controls(...)`
 * strictly for GUI steps, failing closed on Hands-Off, vault-lock, `ExclusionPolicy`, or
 * private/banking windows.
 */
export function createDaemonGuiStateObserver(
  daemon: AstraDaemon,
): NonNullable<WorkflowRunnerOptions["observeGuiState"]> {
  return async (ctx) => {
    const hasExecutableAction = Boolean(
      ctx.step.action?.trim() || ctx.step.tool?.trim() || ctx.step.command?.trim(),
    );
    if (!hasExecutableAction) return null;
    const isGuiStep =
      ctx.step.tier === "accessibility" ||
      ctx.step.tier === "screenshot" ||
      ctx.step.selector !== undefined ||
      ctx.step.preCheck?.kind === "selector_present";
    if (!isGuiStep) return null;
    if (daemon.getConfigStore().value.handsOff || daemon.isLocked()) return null;

    const adapter = daemon.getPlatformAdapter();
    if (!adapter) return null;

    try {
      const layout = await adapter.windowManager.layout();
      const openWindows = layout.windows.filter((w) => !w.minimized);
      const selObj =
        typeof ctx.step.selector === "object" && ctx.step.selector !== null
          ? ctx.step.selector
          : null;
      const wantedWin =
        typeof selObj?.["window"] === "string" ? selObj["window"].trim().toLowerCase() : "";
      const wantedApp =
        typeof selObj?.["app"] === "string" ? selObj["app"].trim().toLowerCase() : "";
      let target = openWindows.find((w) => w.active) ?? null;
      if (wantedWin || wantedApp) {
        target =
          openWindows.find((w) => {
            const app = w.app.toLowerCase();
            const title = w.title.toLowerCase();
            const winOk = !wantedWin || title.includes(wantedWin) || app.includes(wantedWin);
            const appOk = !wantedApp || app.includes(wantedApp);
            return winOk && appOk;
          }) ?? null;
      }
      if (!target) return null;

      if (
        isPrivateAppName(target.app) ||
        isPrivateWindowTitle(target.title) ||
        isBankingWindowTitle(target.title)
      ) {
        return null;
      }
      const excl = daemon.getMemoryStore()?.getExclusionPolicy() ?? null;
      if (excl?.isExcluded({ app: target.app, title: target.title })) {
        return null;
      }

      const observed: ObservedGuiState = {
        activeApp: target.app,
        windowTitle: target.title,
      };
      if (typeof target.pid === "number" && target.pid > 0) {
        try {
          const list = await adapter.accessibilityTree
            .controls({
              pid: target.pid,
              title: target.title,
              app: target.app,
            })
            // RB56: a watch's reading, never shown to her, and it renumbered the helper's list.
            .finally(forgetListed);
          if (list && Array.isArray(list.controls)) {
            observed.availableElements = list.controls
              .filter((c) => !c.hidden)
              .slice(0, 120)
              .map(
                (c): ObservedUiElement => ({
                  role: c.kind || "control",
                  name: c.name || "",
                  ...(c.value ? { text: c.value } : {}),
                  window: target.title,
                  app: target.app,
                }),
              );
          }
        } catch {
          // Preserve activeApp + windowTitle for Vigil EFSM app/window checks when AT-SPI/UIA is unavailable.
        }
      }
      return observed;
    } catch {
      return null;
    }
  };
}

/**
 * Bounded H2.1b daemon workflow repair model:
 * 1. Tries zero-LLM deterministic `MemoryRepair` surgical selector patching against live
 *    observed UI accessibility cues first.
 * 2. Falls back ONLY to a strictly local loaded engine (`sideQuestion`) for selector/waitMs
 *    patches on GUI steps — never sending workflow data off-machine and failing closed during
 *    Hands-Off mode. Every returned patch is still validated by `applyValidatedRepairPatch`
 *    and gated by `approveRepair` (O-5).
 */
export function createDaemonBoundedRepairModel(daemon: AstraDaemon): RepairModelFn {
  return async (ctx) => {
    if (daemon.getConfigStore().value.handsOff) {
      throw new RepairModelUnavailableError("Hands-off mode blocks workflow repair.");
    }
    const observed = ctx.observedGuiState?.availableElements;
    if (observed && observed.length > 0) {
      const proposal = proposeMemoryRepairPatch(ctx.step, observed);
      if (proposal.ok && proposal.patchedSelector) {
        return { selector: proposal.patchedSelector };
      }
    }

    const isGuiSelectorStep =
      ctx.step.selector !== undefined ||
      ctx.step.preCheck?.kind === "selector_present" ||
      ctx.step.tier === "accessibility" ||
      ctx.step.tier === "screenshot";
    if (!isGuiSelectorStep) {
      throw new RepairModelUnavailableError(
        "Daemon bounded repair only patches drifted GUI selectors or wait thresholds.",
      );
    }

    const engine = daemon.getEngine();
    if (!engine || !engine.isLoaded()) {
      throw new RepairModelUnavailableError("No local model loaded for bounded workflow repair.");
    }
    const eff = engine.effectiveLocality();
    if (eff.leavesMachine || (!engine.isLocalModelLoaded() && !isLocalOnlyLocality(eff.scope))) {
      throw new RepairModelUnavailableError(
        `Refusing off-machine daemon repair call (scope=${eff.scope}).`,
      );
    }

    const scrubbedStep = withoutSecrets(
      JSON.stringify({
        id: ctx.step.id,
        tier: ctx.step.tier,
        selector: ctx.step.selector ?? null,
        preCheck: ctx.step.preCheck ?? null,
        failureReason: ctx.failureReason,
        rootCause: ctx.rootCause?.recommendation ?? null,
      }),
    ).slice(0, 1500);
    const instructions =
      "You repair ONLY drifted GUI selector cues on a single desktop workflow step. " +
      'Return strict JSON with only allowed key: {"selector": {...}}. ' +
      "Never change tool, action, command, app, window, host, origin, or capability.";
    const reply = await engine.sideQuestion(instructions, scrubbedStep);
    if (!reply || !reply.trim()) {
      throw new RepairModelUnavailableError("Local bounded repair returned an empty patch.");
    }
    return reply;
  };
}

/**
 * How an MCP or plugin step is written in her action record: the server or plugin and the
 * tool, and the names of what it was given. Never the values, which may hold a token.
 */
function describeExternalStep(
  daemon: AstraDaemon,
  tool: string,
  input: Readonly<Record<string, unknown>>,
): string {
  const names = Object.keys(input)
    .sort()
    .slice(0, 12)
    .map((name) => name.slice(0, 40));
  const given = names.length > 0 ? `given ${names.join(", ")}` : "given nothing";
  if (tool.startsWith("mcp:")) {
    const rest = tool.slice("mcp:".length);
    const dot = rest.indexOf(".");
    const server = dot > 0 ? rest.slice(0, dot) : rest;
    const name = dot > 0 ? rest.slice(dot + 1) : "";
    return `MCP server ${server}, tool ${name || "(none)"}; ${given} (workflow step)`;
  }
  const resolved = resolvePluginTool(
    daemon.getPluginRegistry()?.listApprovedDeclaredTools() ?? [],
    tool,
  );
  return resolved.ok
    ? `plugin ${resolved.tool.pluginId}, tool ${resolved.tool.spec.name}; ${given} (workflow step)`
    : `plugin tool ${tool}, not one approved plugin's; ${given} (workflow step)`;
}

/** Writes an MCP or plugin workflow step to her action record (see `describeExternalStep`). */
function recordExternalStepIn(daemon: AstraDaemon, record: ExternalStepRecord): void {
  daemon.getActionLog()?.add({
    at: new Date().toISOString(),
    tool: record.tool,
    detail: describeExternalStep(daemon, record.tool, record.input),
    outcome: record.outcome,
    asked: record.asked,
    by: "system",
    ...(record.dryRun === true ? { dryRun: true } : {}),
  });
}

/** Same call, same input: the tool name and the input in canonical JSON. */
function invocationCallKey(tool: string, input: unknown): string {
  return `${tool}\u0000${canonicalBytes(input).toString("utf8")}`;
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

    const host: ToolHost = {
      policy: () => {
        const eff = policy();
        return {
          ...eff,
          isKnownAddress: (url) =>
            knownAddresses.has(url) || Boolean(eff.isKnownAddress?.(url)),
        };
      },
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
        read: async (url, signal) => {
          const guard = offline?.guardExternalWebCall(`workflow_read_web_page(${url})`);
          if (guard && !guard.allowed) throw new Error(guard.reason);
          return readWebPage(url, signal);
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
            snapshotsAvailable: () => snapshotUndo.assertCanKeepCopies(),
            snapshotBeforeChange: async (req) => {
              const snap = await snapshotUndo.capturePreChange({
                tool: req.tool,
                paths: req.paths,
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
      ...createRlmPythonReplTools(host),
      ...(sight && reach
        ? createDesktopTools(host, {
            sight,
            hands: reach.hands,
            adapter,
            antiCheatGuard,
            ownApps: ["Astra Navi"],
            scriptDir: join(daemon.getScratchDir(), "scripts"),
            ...reach.desktopExtras,
            ...(semanticResolver ? { semanticResolver } : {}),
          })
        : {}),
      ...(reach
        ? createHandsTools(host, {
            ...reach.handsServices,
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

const IdParamSchema = z.object({ id: z.string().min(1) });
/** A run id a caller may choose for `workflow.run`, to cancel it by. */
const RUN_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const WorkflowIdParamSchema = z.object({
  workflowId: z.string().min(1).optional(),
  id: z.string().min(1).optional(),
});
const WorkspaceCreateParamsSchema = z.object({
  id: z.string().min(1).optional(),
  name: z.string().min(1).optional(),
  backend: z.string().min(1).optional(),
  width: z.number().finite().optional(),
  height: z.number().finite().optional(),
  mounts: z.array(z.union([z.string().min(1), WorkspaceMountSpecSchema])).optional(),
  appCommand: z.string().min(1).optional(),
  appArgs: z.array(z.string()).optional(),
});

function requireStringId(params: Record<string, unknown>): string {
  const raw = params["id"] ?? params["workflowId"];
  if (typeof raw !== "string" || !raw.trim()) {
    throw new Error("Missing required id parameter.");
  }
  return raw.trim();
}

/**
 * Registers the headless M4 `"workspace-workflow"` subsystem on `AstraDaemon` via
 * `daemon.registerSubsystem(...)`, exposing `workspace.*`, `queue.*`, and `workflow.*` RPCs.
 */
export function registerWorkspaceWorkflowSubsystem(
  daemon: AstraDaemon,
  deps: WorkspaceWorkflowSubsystemDeps = {},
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

  const ensureReady = (ctx?: { dataDir: string; workspaceDir: string }) => {
    const dataDir = ctx?.dataDir ?? daemon.getDataDir();
    const workspaceDir = ctx?.workspaceDir ?? daemon.getWorkspaceDir();
    const encryptedStore = daemon.getEncryptedStore();
    if (!workspaces) {
      workspaces = new IsolatedWorkspaceManager({
        // Working folders are ordinary files other programs open, so they cannot be sealed:
        // they live outside the data folder and go when the workspace or the daemon stops.
        runtimeDir: daemon.getWorkspacesRuntimeDir(),
        workspaceDir,
        dataDir,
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
      runner = new WorkflowRunner({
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
        stepExecutor: deps.stepExecutor ?? createDaemonWorkflowStepExecutor(daemon),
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

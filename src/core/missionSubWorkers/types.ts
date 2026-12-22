import type { z } from "zod";
import type {
  BuildFixApplyResult,
  BuildFixCommandSpec,
  BuildFixCowProposal,
  BuildFixDiscardResult,
  BuildFixFileEdit,
  BuildFixSandboxBackend,
  BuildFixTestReceipt,
} from "../buildFixCowSandbox.ts";
import type { DeclarativePolicyIrInput } from "../formalPolicySeam.ts";
import type { ResourceGovernor, VramBudgetTierId } from "../resourceGovernor.ts";
import type { IfcValueLabel } from "../shadowIfc.ts";

export type SubWorkerInferenceRoute = "local-gpu" | "lan-offload" | "cloud";

export interface SubWorkerTaintFlags {
  readOutsideText?: boolean;
  audioTaint?: boolean;
  visualTaint?: boolean;
  contextPulseTaint?: boolean;
  vaultRagTaint?: boolean;
}

export interface SubWorkerTaintState {
  readonly tainted: boolean;
  readonly readOutsideText: boolean;
  readonly audioTaint: boolean;
  readonly visualTaint: boolean;
  readonly contextPulseTaint: boolean;
  readonly vaultRagTaint: boolean;
  readonly grantBlocked: boolean;
  readonly cloudEgressBlocked: boolean;
  readonly lanOwnerHandoffBlocked: boolean;
  readonly dreamingExcluded: boolean;
  readonly provenanceClass: "clean_internal" | "outside_tainted";
  readonly sources: readonly string[];
}

export interface SubWorkerDreamingRecord {
  readonly tainted: boolean;
  readonly audioTaint: boolean;
  readonly visualTaint: boolean;
  readonly contextPulseTaint: boolean;
  readonly outside: boolean;
  readonly provenanceClass: "clean_internal" | "outside_tainted";
  readonly sourceKind?: "vault_rag";
}

export type SubWorkerRefusalCode =
  | "write-tool-refused"
  | "non-allowlisted-tool-refused"
  | "tool-not-registered";

export interface SubWorkerToolValidationResult {
  readonly allowed: boolean;
  readonly normalizedToolName: string;
  readonly code: "allowed" | "write-tool-refused" | "non-allowlisted-tool-refused";
  readonly reason: string;
}

export type SubWorkerToolResult =
  | string
  | {
      output: unknown;
      taint?: SubWorkerTaintFlags;
      readOutsideText?: boolean;
      audioTaint?: boolean;
      visualTaint?: boolean;
      contextPulseTaint?: boolean;
      vaultRagTaint?: boolean;
    }
  | unknown;

export type SubWorkerToolHandler = (
  input: unknown,
  meta: {
    workerId: string;
    toolName: string;
    signal: AbortSignal;
  },
) => Promise<SubWorkerToolResult> | SubWorkerToolResult;

export interface SubWorkerDecodePolicyOptions {
  vramTier?: VramBudgetTierId;
  totalVramBytes?: number | null;
  resourceGovernor?: Pick<ResourceGovernor, "getTierProfile">;
  inferenceRoute?: SubWorkerInferenceRoute;
  allowDualDecodeSlots?: boolean;
}

export interface SubWorkerDecodePolicy {
  readonly vramTier: VramBudgetTierId;
  readonly inferenceRoute: SubWorkerInferenceRoute;
  readonly maxActiveLocalDecodeSlots: 1 | 2;
  readonly serialized: boolean;
  readonly reason: string;
}

export interface SubWorkerToolCallRecord {
  readonly index: number;
  readonly toolName: string;
  readonly durationMs: number;
  readonly taintAdded: SubWorkerTaintFlags;
}

export interface SubWorkerRefusedToolRecord {
  readonly toolName: string;
  readonly code: SubWorkerRefusalCode;
  readonly reason: string;
}

export type SubWorkerStatus =
  | "succeeded"
  | "budget_exhausted"
  | "aborted"
  | "failed"
  | "rejected";

export interface SubWorkerContext {
  readonly workerId: string;
  readonly parentMissionId?: string;
  readonly title: string;
  readonly signal: AbortSignal;
  readonly maxToolCalls: number;
  readonly toolCallsUsed: number;
  readonly remainingToolCalls: number;
  readonly allowedTools: readonly string[];
  readonly taint: SubWorkerTaintState;
  callTool(toolName: string, input?: unknown): Promise<unknown>;
  runLocalDecode<T>(fn: (signal: AbortSignal) => Promise<T> | T): Promise<T>;
  setPartialResult(value: unknown): void;
  markTainted(flags: SubWorkerTaintFlags, source?: string): SubWorkerTaintState;
}

export interface SubWorkerTask<TResult = unknown> {
  id?: string;
  parentMissionId?: string;
  title: string;
  maxToolCalls?: number;
  tools?: Readonly<Record<string, SubWorkerToolHandler>>;
  initialTaint?: SubWorkerTaintFlags;
  execute: (ctx: SubWorkerContext) => Promise<TResult> | TResult;
}

export interface SubWorkerResult<TResult = unknown> {
  readonly workerId: string;
  readonly parentMissionId?: string;
  readonly title: string;
  readonly status: SubWorkerStatus;
  readonly output: TResult | null;
  readonly partialResult: unknown;
  readonly toolCallsUsed: number;
  readonly maxToolCalls: number;
  readonly budgetExhausted: boolean;
  readonly aborted: boolean;
  readonly abortReason?: string;
  readonly error?: string;
  readonly toolHistory: readonly SubWorkerToolCallRecord[];
  readonly refusedToolCalls: readonly SubWorkerRefusedToolRecord[];
  readonly taint: SubWorkerTaintState;
  readonly dreamingRecord: SubWorkerDreamingRecord;
  readonly startedAt: string;
  readonly finishedAt: string;
  readonly durationMs: number;
}

export interface SubWorkerTaintPropagationEvent {
  readonly workerId: string;
  readonly parentMissionId?: string;
  readonly source: string;
  readonly taint: SubWorkerTaintState;
  readonly dreamingRecord: SubWorkerDreamingRecord;
}

export interface SubWorkerDecodeAcquireLike {
  acquire(signal?: AbortSignal): Promise<() => void>;
}

export interface SubWorkerRunnerOptions {
  tools?: Readonly<Record<string, SubWorkerToolHandler>>;
  decodeSemaphore?: SubWorkerDecodeAcquireLike;
  maxToolCalls?: number;
  onTaint?: (event: SubWorkerTaintPropagationEvent) => void;
}

export interface SubWorkerSafetyState {
  handsOff?: boolean;
  locked?: boolean;
}

export interface MissionSubWorkerPoolOptions extends SubWorkerDecodePolicyOptions {
  maxConcurrent?: number;
  maxToolCalls?: number;
  overflowPolicy?: "queue" | "reject";
  maxQueueSize?: number;
  tools?: Readonly<Record<string, SubWorkerToolHandler>>;
  getSafetyState?: () => SubWorkerSafetyState | undefined;
  onTaintPropagated?: (event: SubWorkerTaintPropagationEvent) => void;
}

export interface SubWorkerAbortReport {
  readonly reason: string;
  readonly abortedActiveCount: number;
  readonly cancelledQueuedCount: number;
  readonly abortedWorkerIds: readonly string[];
  readonly killedProcessCount: number;
  readonly killedPids: readonly number[];
  readonly abortHooksInvoked: number;
  readonly elapsedMs: number;
}

export interface SubWorkerPoolMetrics {
  readonly activeCount: number;
  readonly peakActiveCount: number;
  readonly queuedCount: number;
  readonly completedCount: number;
  readonly abortedCount: number;
  readonly budgetExhaustedCount: number;
  readonly rejectedCount: number;
  readonly refusedToolCallCount: number;
  readonly activeChildProcesses: number;
  readonly pendingCowProposals: number;
  readonly maxConcurrent: number;
  readonly maxToolCalls: number;
  readonly activeDecodeSlots: number;
  readonly peakDecodeSlots: number;
  readonly maxDecodeSlots: 1 | 2;
  readonly vramTier: VramBudgetTierId;
  readonly inferenceRoute: SubWorkerInferenceRoute;
  readonly decodeSerialized: boolean;
}

export type SubWorkerRole = "research" | "build_fix" | "ui_verify";

export interface ConfinedSubWorkerLedgerEntry {
  readonly workerId: string;
  readonly role: SubWorkerRole;
  readonly title: string;
  readonly status: "running" | "succeeded" | "blocked" | "aborted" | "failed";
  readonly compartment: string;
  readonly monotonicConfined: boolean;
  readonly confinementCheckMs: number;
  readonly confinementViolations: readonly string[];
  readonly allowNetworkEgress: boolean;
  readonly tainted: boolean;
  readonly cowProposalId?: string;
  readonly stagingOrigin?: string;
  readonly stagingWindowPid?: number;
  readonly summary: string;
  readonly startedAt: string;
  readonly finishedAt?: string;
  readonly durationMs?: number;
}

export interface ConfusedDeputyCheckResult {
  readonly safe: boolean;
  readonly reason?: string;
  readonly ruleId?: string;
  readonly fieldPath?: string;
}

export interface LoopbackOriginCheck {
  readonly ok: boolean;
  readonly normalizedOrigin?: string;
  readonly host?: string;
  readonly reason?: string;
}

export interface LoopbackStagingProbeResult {
  readonly status: number;
  readonly ok: boolean;
  readonly origin: string;
  readonly contentType: string;
  readonly bodyText: string;
  readonly byteLength: number;
  readonly truncated: boolean;
}

export interface ConfinedResearchWorkerOptions<TSchema extends z.ZodTypeAny> {
  readonly id?: string;
  readonly parentMissionId?: string;
  readonly title: string;
  readonly parentPolicy: DeclarativePolicyIrInput;
  readonly childPolicy: DeclarativePolicyIrInput;
  readonly outputSchema: TSchema;
  readonly maxStringLength?: number;
  readonly tools?: Readonly<Record<string, SubWorkerToolHandler>>;
  readonly execute: (ctx: {
    readonly workerId: string;
    readonly compartment: "web_research";
    readonly signal: AbortSignal;
    readonly allowedTools: readonly string[];
    callTool(toolName: string, input?: unknown): Promise<unknown>;
    runLocalDecode<T>(fn: (signal: AbortSignal) => Promise<T> | T): Promise<T>;
  }) => Promise<unknown> | unknown;
}

export interface ConfinedResearchWorkerResult<TOutput> {
  readonly ok: boolean;
  readonly workerId: string;
  readonly role: "research";
  readonly status: "succeeded" | "blocked" | "aborted" | "failed";
  readonly compartment: "web_research";
  readonly monotonicConfined: boolean;
  readonly confinementCheckMs: number;
  readonly confinementViolations: readonly string[];
  readonly data: TOutput | null;
  readonly ifcLabel: IfcValueLabel;
  readonly smugglingBlocked: boolean;
  readonly smugglingRuleId?: string;
  readonly error?: string;
  readonly toolCallsUsed: number;
  readonly durationMs: number;
}

export interface ConfinedBuildFixWorkerOptions {
  readonly id?: string;
  readonly parentMissionId?: string;
  readonly title: string;
  readonly repoDir: string;
  readonly allowedRootPrefix?: string;
  readonly parentPolicy: DeclarativePolicyIrInput;
  readonly childPolicy: DeclarativePolicyIrInput;
  readonly edits?: readonly BuildFixFileEdit[];
  readonly command?: BuildFixCommandSpec;
  readonly testCommand?: BuildFixCommandSpec;
  readonly bwrapBinaryPath?: string;
  readonly requireLinuxBwrap?: boolean;
}

export interface ConfinedBuildFixWorkerResult {
  readonly ok: boolean;
  readonly workerId: string;
  readonly role: "build_fix";
  readonly status: "succeeded" | "blocked" | "aborted" | "failed";
  readonly compartment: "cow_build_fix";
  readonly monotonicConfined: boolean;
  readonly confinementCheckMs: number;
  readonly confinementViolations: readonly string[];
  readonly hostMutated: false;
  readonly proposal: BuildFixCowProposal | null;
  readonly error?: string;
  readonly durationMs: number;
}

export interface UiVerifyStagingTarget {
  readonly allowedOrigin: string;
  readonly windowPid?: number;
  readonly allowScopedClicks?: boolean;
}

export interface ConfinedUiVerifyWorkerOptions<TResult = unknown> {
  readonly id?: string;
  readonly parentMissionId?: string;
  readonly title: string;
  readonly parentPolicy: DeclarativePolicyIrInput;
  readonly childPolicy: DeclarativePolicyIrInput;
  readonly stagingTarget: UiVerifyStagingTarget;
  readonly tools?: Readonly<Record<string, SubWorkerToolHandler>>;
  readonly execute: (ctx: {
    readonly workerId: string;
    readonly compartment: "ui_verify_staging";
    readonly stagingOrigin: string;
    readonly pinnedWindowPid?: number;
    readonly signal: AbortSignal;
    loopbackProbe(pathOrUrl: string, method?: "GET" | "HEAD"): Promise<LoopbackStagingProbeResult>;
    callTool(toolName: string, input?: { origin?: string; windowPid?: number; [k: string]: unknown }): Promise<unknown>;
  }) => Promise<TResult> | TResult;
}

export interface ConfinedUiVerifyWorkerResult<TResult = unknown> {
  readonly ok: boolean;
  readonly workerId: string;
  readonly role: "ui_verify";
  readonly status: "succeeded" | "blocked" | "aborted" | "failed";
  readonly compartment: "ui_verify_staging";
  readonly stagingOrigin: string;
  readonly pinnedWindowPid?: number;
  readonly monotonicConfined: boolean;
  readonly confinementCheckMs: number;
  readonly confinementViolations: readonly string[];
  readonly output: TResult | null;
  readonly ifcLabel: IfcValueLabel;
  readonly toolCallsUsed: number;
  readonly error?: string;
  readonly durationMs: number;
}

export type {
  BuildFixApplyResult,
  BuildFixCommandSpec,
  BuildFixCowProposal,
  BuildFixDiscardResult,
  BuildFixFileEdit,
  BuildFixSandboxBackend,
  BuildFixTestReceipt,
};

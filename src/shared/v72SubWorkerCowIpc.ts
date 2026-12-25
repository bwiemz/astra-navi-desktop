/**
 * Shared IPC & Workbench Bridge Contract for Phase v7.2 Track 2:
 * Monotonically Confined Sub-Workers (`research` / CoW `build_fix` / staging `ui_verify`),
 * Isolated CoW Diff Review & Owner Gate, and Sandboxed WASI-0.3 `CodeAct` Fuel/IFC Audit Log
 * (`src/shared/v72SubWorkerCowIpc.ts`).
 */

export const SUBWORKER_COW_IPC_CHANNELS = {
  snapshot: "subworker-cow:snapshot",
  dispatch: "subworker-cow:dispatch",
  approveApply: "subworker-cow:approve-apply",
  discardWorktree: "subworker-cow:discard-worktree",
  mergeIsolatedWorktree: "subworker-cow:merge-isolated-worktree",
  cleanupIsolatedWorktree: "subworker-cow:cleanup-isolated-worktree",
  acceptProjectPrograms: "subworker-cow:accept-project-programs",
  runCodeAct: "subworker-cow:run-codeact",
  abortAll: "subworker-cow:abort-all",
} as const;

export type SubWorkerCowRole = "research" | "build_fix" | "ui_verify";

export interface SubWorkerLedgerView {
  readonly workerId: string;
  readonly role: SubWorkerCowRole;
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

export interface BuildFixTestReceiptView {
  readonly command: string;
  readonly args: readonly string[];
  readonly exitCode: number | null;
  readonly signal: string | null;
  readonly passed: boolean;
  readonly timedOut: boolean;
  readonly aborted: boolean;
  readonly durationMs: number;
  readonly stdoutSha256: string;
  readonly stderrSha256: string;
  readonly stdoutExcerpt: string;
  readonly stderrExcerpt: string;
  readonly sandboxBackend: string;
  readonly networkDisabled: boolean;
  readonly sandboxEnforced?: boolean;
  readonly completedAt: string;
}

export interface BuildFixProposalView {
  readonly proposalId: string;
  readonly workerId: string;
  readonly title: string;
  readonly repoRoot: string;
  readonly baseCommit: string;
  readonly sandboxBackend: string;
  readonly changedFiles: readonly string[];
  readonly unifiedDiff: string;
  readonly diffDigest: string;
  readonly truncated: boolean;
  readonly securityViolations?: readonly string[];
  readonly testReceipt: BuildFixTestReceiptView;
  readonly hostMutated: false;
  readonly status: "pending_review" | "applied" | "discarded" | "aborted" | "blocked";
  readonly createdAt: string;
  readonly appliedAt?: string;
  readonly discardedAt?: string;
}

export interface CodeActAuditEntryView {
  readonly callId: number;
  readonly stub: string;
  readonly sinkClass: string;
  readonly decision: "allowed" | "blocked";
  readonly code: string;
  readonly reason: string;
  readonly integrity: string;
  readonly confidentiality: string;
  readonly sideEffectExecuted: boolean;
  readonly durationMs: number;
  readonly timestampMs: number;
}

export interface CodeActRunAuditView {
  readonly runId: string;
  readonly ok: boolean;
  readonly status: string;
  readonly reasonCode: string;
  readonly error?: string;
  readonly resultPreview: string;
  readonly resultIntegrity: string;
  readonly resultConfidentiality: string;
  readonly wasmtimeVersion: string | null;
  readonly executionMode: string;
  readonly fuelBudget: number;
  readonly memoryBytesCap: number;
  readonly opsExecuted: number;
  readonly hostcallsMade: number;
  readonly ifcBlockedCount: number;
  readonly auditLog: readonly CodeActAuditEntryView[];
  readonly elapsedMs: number;
  readonly startedAt: string;
  readonly finishedAt: string;
}

export interface SubWorkerAbortTelemetryView {
  readonly reason: string;
  readonly abortedActiveCount: number;
  readonly cancelledQueuedCount: number;
  readonly killedProcessCount: number;
  readonly abortHooksInvoked: number;
  readonly elapsedMs: number;
}

/** A setting of git's that names a program. */
export interface GitProgramView {
  readonly name: string;
  readonly value: string;
}

export interface IsolatedWorkerWorktreeView {
  readonly missionId: string;
  readonly branch: string;
  readonly baseBranch: string;
  readonly repoRoot: string;
  readonly createdAt: string;
  readonly hasChanges: boolean;
  readonly changedFiles: readonly string[];
  readonly stat: string;
  readonly unifiedDiff: string;
  /** True whenever the diff leaves anything out; `cutFiles` and `unreadableFiles` say what. */
  readonly truncated: boolean;
  readonly diffDigest: string;
  // A daemon older than the app does not send the fields below.
  readonly worktreePath?: string;
  /** The worker's command still runs, so its copy may still change. */
  readonly running?: boolean;
  /** The worker's command has ended, but something it started still works in the copy. */
  readonly backgroundRunning?: boolean;
  /** True when it can't be told whether a worker that a crash cut loose has ended. */
  readonly workerUnknown?: boolean;
  /** False when the worker left its own branch; merging then needs `mergeInspectedCommit`. */
  readonly onOwnBranch?: boolean;
  /** The branch the copy is on; null when it is on none. */
  readonly actualBranch?: string | null;
  /** The commit the shown changes rest on. */
  readonly worktreeHead?: string;
  /** Commits the worker's own branch holds that are not shown, once the worker left it. */
  readonly unshownCommits?: number;
  /** Commits that no branch holds and that are not shown: they go when the copy goes. */
  readonly looseCommits?: readonly string[];
  /** Text files not shown in full; merging then needs `mergeNotShownInFull`. */
  readonly cutFiles?: readonly string[];
  /** Files a merge could not carry. */
  readonly unreadableFiles?: readonly string[];
  /** Files git ignores, the first of them: never merged, and lost when the copy goes. */
  readonly ignoredPaths?: readonly string[];
  /** How many of them there are in all. */
  readonly ignoredCount?: number;
  /**
   * Programs that the project's git settings name since the worker was at work, and that Astra
   * does not start until the owner says that they are his (`acceptProjectPrograms`).
   */
  readonly laterPrograms?: readonly GitProgramView[];
  /** Why the copy could not be looked at; the other fields are then empty. */
  readonly problem?: string;
}

export interface SubWorkerCowMergeWorktreeRequest {
  readonly missionId: string;
  readonly expectedDiffDigest: string;
  readonly ownerConfirmed: boolean;
  /** Merge exactly what was shown although the worker left its own branch. */
  readonly mergeInspectedCommit?: boolean;
  /** Merge although the diff does not show everything: the owner was told which files. */
  readonly mergeNotShownInFull?: boolean;
  readonly commitMessage?: string;
}

export interface SubWorkerCowAcceptProgramsRequest {
  readonly missionId: string;
  /** Exactly what the owner was shown; nothing is accepted when there is something else by now. */
  readonly programs: readonly GitProgramView[];
  readonly ownerConfirmed: boolean;
}

export interface SubWorkerCowSnapshot {
  readonly handsOff: boolean;
  readonly vaultLocked: boolean;
  readonly vramTier: string;
  readonly maxLocalDecodeSlots: 1 | 2;
  readonly decodeSerialized: boolean;
  readonly constrainedVramMaxDecodeSlots: 1;
  readonly activeWorkers: number;
  readonly activeChildProcesses: number;
  readonly pendingCowProposals: number;
  readonly linuxBwrapAvailable: boolean;
  readonly wasi03Available: boolean;
  readonly wasmtimeVersion: string | null;
  readonly workers: readonly SubWorkerLedgerView[];
  readonly cowProposals: readonly BuildFixProposalView[];
  readonly isolatedWorktrees?: readonly IsolatedWorkerWorktreeView[];
  readonly codeActRuns: readonly CodeActRunAuditView[];
  readonly lastAbort: SubWorkerAbortTelemetryView | null;
  readonly lastUpdatedAtMs: number;
}

export interface SubWorkerCowDispatchRequest {
  readonly role: SubWorkerCowRole;
  readonly title: string;
  readonly repoDir?: string;
  readonly edits?: readonly { readonly relativePath: string; readonly content: string }[];
  readonly command?: { readonly command: string; readonly args?: readonly string[]; readonly timeoutMs?: number };
  readonly testCommand?: { readonly command: string; readonly args?: readonly string[]; readonly timeoutMs?: number };
  readonly stagingOrigin?: string;
  readonly stagingWindowPid?: number;
  readonly probePath?: string;
  readonly researchQuery?: string;
}

export interface SubWorkerCowApproveApplyRequest {
  readonly proposalId: string;
  readonly expectedDiffDigest: string;
  readonly ownerConfirmed: boolean;
}

export interface SubWorkerCowCodeActRequest {
  readonly script: string;
  readonly params?: Record<string, unknown>;
  readonly workspaceDir?: string;
  readonly fuelBudget?: number;
  readonly memoryMb?: number;
  readonly timeoutMs?: number;
  readonly allowedLoopbackOrigins?: readonly string[];
}

export interface SubWorkerCowActionResult {
  readonly ok: boolean;
  readonly code: string;
  readonly message: string;
  readonly workerId?: string;
  readonly proposalId?: string;
  readonly runId?: string;
  readonly abortReport?: SubWorkerAbortTelemetryView;
}

export interface SubWorkerCowWorkbenchBridge {
  getSnapshot(): Promise<SubWorkerCowSnapshot>;
  dispatch(request: SubWorkerCowDispatchRequest): Promise<SubWorkerCowActionResult>;
  approveApply(request: SubWorkerCowApproveApplyRequest): Promise<SubWorkerCowActionResult>;
  discardWorktree(proposalId: string): Promise<SubWorkerCowActionResult>;
  mergeIsolatedWorktree(request: SubWorkerCowMergeWorktreeRequest): Promise<SubWorkerCowActionResult>;
  cleanupIsolatedWorktree(missionId: string): Promise<SubWorkerCowActionResult>;
  acceptProjectPrograms(
    request: SubWorkerCowAcceptProgramsRequest,
  ): Promise<SubWorkerCowActionResult>;
  runCodeAct(request: SubWorkerCowCodeActRequest): Promise<SubWorkerCowActionResult>;
  abortAll(reason?: string): Promise<SubWorkerCowActionResult>;
}

/** Reads such a list as it came over from another process; null when it is anything else. */
export function asGitPrograms(value: unknown): GitProgramView[] | null {
  if (!Array.isArray(value)) return null;
  const programs: GitProgramView[] = [];
  for (const one of value as unknown[]) {
    const { name, value: command } = (one ?? {}) as Partial<Record<string, unknown>>;
    if (typeof name !== "string" || typeof command !== "string") return null;
    programs.push({ name, value: command });
  }
  return programs;
}

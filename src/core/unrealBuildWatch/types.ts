import type { ProjectAmbiguity } from "../../shared/sharedAttention.ts";
import type { IdeBridgeServer } from "../ideBridge.ts";
import type { ProactiveEvaluationResult, ProactiveTuningEngine } from "../proactiveTuning.ts";
import type {
  BuildBranchAttribution,
  BuildNotificationDeliveryStatus,
  BuildNotificationDispatcher,
  ProjectWatchLedger,
  ProjectWatchRecordBuildResult,
  ProjectWatchUnresolvedFailure,
} from "../projectWatchLedger.ts";
import type { SharedAttention } from "../sharedAttention.ts";

/**
 * Pure type definitions for Unreal Engine build watching, diagnosis, and async long-build tracking.
 */

export type UnrealBuildPhase = "UHT" | "UBT" | "Compile" | "Link";
export type UnrealBuildStatus = "red" | "green" | "unknown";

export interface UnrealBuildError {
  file: string;
  relativeFile?: string;
  line: number;
  column: number;
  code?: string;
  message: string;
  phase: UnrealBuildPhase;
  inProject: boolean;
  rawLine: string;
}

export interface UnrealBuildParseResult {
  status: UnrealBuildStatus;
  /** Detected Unreal target name (e.g. `"Server"`, `"Editor"`, `"Client"`, `"Game"`) when present in log output. */
  targetName?: string;
  firstError: UnrealBuildError | null;
  errors: UnrealBuildError[];
  warningsCount: number;
  summaryLine?: string;
  buildSegmentHash: string;
  segmentStartLine: number;
  segmentHeaderLine: string;
  segmentLineCount: number;
}

export interface UnrealProjectInfo {
  projectName: string;
  projectPath: string;
  projectDir: string;
  logsDir: string;
  source: "shared_attention" | "ide_bridge" | "workspace_scan" | "explicit";
}

export interface DetectUnrealProjectContext {
  explicitProjectPath?: string;
  sharedAttention?: SharedAttention;
  ideBridge?: Pick<IdeBridgeServer, "listWorkspaces">;
  allowedWorkspaces?: readonly string[];
}

/** One project, none, or several that nothing tells apart (ask the user; act on none). */
export type UnrealProjectResolution =
  | { status: "resolved"; project: UnrealProjectInfo }
  | { status: "ambiguous"; ambiguity: ProjectAmbiguity }
  | { status: "none" };

export interface UnrealWatchedBuildEvent {
  project: UnrealProjectInfo;
  logFile: string;
  parseResult: UnrealBuildParseResult;
  targetName?: string;
  branch?: string | null;
  branchAttribution?: BuildBranchAttribution;
  allClearSuppressed?: boolean;
  unresolvedSiblingFailures?: ProjectWatchUnresolvedFailure[];
  summary?: string;
  notificationDeliveryStatus?: BuildNotificationDeliveryStatus;
  delivered?: boolean;
  notificationDeliveryReason?: string;
  ledgerResult?: ProjectWatchRecordBuildResult;
  evaluation?: ProactiveEvaluationResult;
}

export interface WatchNextBuildOptions {
  projectPath: string;
  proactiveEngine?: ProactiveTuningEngine;
  sharedAttention?: SharedAttention;
  projectWatchLedger?: ProjectWatchLedger;
  /** Default build target name when a log file does not declare one explicitly (e.g. `"Server"` or `"Editor"`). */
  targetName?: string;
  /** Optional explicit branch override (otherwise resolved honestly via log metadata / `.git/logs/HEAD` reflog). */
  branch?: string;
  /** Optional explicit commit SHA override. */
  commitSha?: string;
  pollIntervalMs?: number;
  /** Optional explicit log filename filter (defaults to all `*.log` inside `Saved/Logs/`). */
  logFileName?: string;
  /** Optional notification dispatcher whose accept/reject result is recorded honestly (`delivered` vs `rejected`/`suppressed`). */
  notify?: BuildNotificationDispatcher;
  handsOff?: () => boolean;
  doNotDisturb?: () => boolean;
  isGameMode?: () => boolean;
  onBuildDetected?: (event: UnrealWatchedBuildEvent) => void;
}

export interface DiagnoseRedBuildContext {
  utterance?: string;
  projectPath?: string;
  logPath?: string;
  sharedAttention?: SharedAttention;
  ideBridge?: Pick<IdeBridgeServer, "listWorkspaces" | "openLocation">;
  proactiveEngine?: ProactiveTuningEngine;
  projectWatchLedger?: ProjectWatchLedger;
  targetName?: string;
  branch?: string;
  commitSha?: string;
  buildRevision?: number;
  allowedWorkspaces?: readonly string[];
  /** Start watching `Saved/Logs/` for the next build run automatically (default: true when `proactiveEngine` is given). */
  watchNext?: boolean;
  pollIntervalMs?: number;
  /** Optional notification dispatcher whose accept/reject result is recorded honestly (`delivered` vs `rejected`/`suppressed`). */
  notify?: BuildNotificationDispatcher;
  handsOff?: () => boolean;
  doNotDisturb?: () => boolean;
  isGameMode?: () => boolean;
  onNextBuild?: (event: UnrealWatchedBuildEvent) => void;
}

export type LongBuildTool =
  | "unreal"
  | "cmake"
  | "ctest"
  | "gradle"
  | "maven"
  | "cargo"
  | "npm"
  | "pytest";
export type LongBuildStatus = "queued" | "building" | "failed" | "succeeded" | "cancelled";

export interface LongBuildErrorDiagnostic {
  file: string;
  relativeFile?: string;
  line: number;
  column?: number;
  code?: string;
  message: string;
}

export interface LongBuildJumpTarget {
  workspace?: string;
  file: string;
  line: number;
  column: number;
}

export interface LongBuildSnapshot {
  buildId: string;
  tool: LongBuildTool;
  projectName: string;
  workspace?: string;
  status: LongBuildStatus;
  progressPct: number;
  elapsedMs: number;
  errorCount: number;
  warningCount: number;
  firstError: LongBuildErrorDiagnostic | null;
  diagnostics: readonly LongBuildErrorDiagnostic[];
  currentStep?: string;
  cancelReason?: string;
  startedAtMs: number;
  updatedAtMs: number;
  completedAtMs?: number;
}

export interface LongBuildCompanionUpdate {
  buildId: string;
  tool: LongBuildTool;
  projectName: string;
  status: LongBuildStatus;
  progressPct: number;
  elapsedMs: number;
  errorCount: number;
  warningCount: number;
  firstError: LongBuildErrorDiagnostic | null;
  /** Concise Phone/Watch card headline, e.g. `"Unreal Build: 42% (2 errors — Player.cpp:118)"`. */
  cardTitle: string;
  cardSummary: string;
  watchLine: string;
  /** True when this target succeeded while a sibling target on the same project remains failed. */
  allClearSuppressed?: boolean;
  /** Unresolved failing sibling targets preventing an all-clear green announcement. */
  unresolvedSiblingFailures?: ProjectWatchUnresolvedFailure[];
  /** Populated automatically on red build when `firstError` identifies a source file and line. */
  jumpToError?: LongBuildJumpTarget;
  /** Ready-to-upsert Mission Inbox payload for Phone/Watch continuity. */
  inboxTask: {
    taskId: string;
    title: string;
    summary: string;
    status: "running" | "failed" | "completed" | "stopped";
    progress: string;
  };
}

export interface StartLongBuildInput {
  buildId?: string;
  tool: LongBuildTool;
  projectName: string;
  workspace?: string;
  /** Optional build target name recorded in `ProjectWatchLedger` (e.g. `"Server"`, `"Editor"`). */
  targetName?: string;
  /** Optional git branch for branch-switch validation in `ProjectWatchLedger`. */
  branch?: string;
  /** Optional git commit SHA for inspectable build continuity. */
  commitSha?: string;
  /** Optional monotonic build revision for late-log rejection in `ProjectWatchLedger`. */
  buildRevision?: number;
  /** Optional expected task/step count for Gradle/Maven/CTest percentage estimation. */
  expectedSteps?: number;
  /** Initial status (defaults to `"building"`). */
  initialStatus?: "queued" | "building";
  /** Optional cancellation callback invoked when `cancelBuild` or `cancelAll` (`handsOff`) fires. */
  onCancel?: (reason: string) => void;
}

export interface AsyncLongBuildTrackerOptions {
  /** Maximum tracked builds in memory (hard-clamped to `<= 8`, default `8`). */
  maxTrackedBuilds?: number;
  /** Maximum diagnostics stored per build (hard-clamped to `<= 100`, default `100`). */
  maxDiagnosticsPerBuild?: number;
  /** Clock override in epoch milliseconds (for deterministic long-build tests > 25 s). */
  now?: () => number;
  /** Streamed update callback for Phone/Watch Mission Inbox continuity. */
  onCompanionProgress?: (snapshot: LongBuildCompanionUpdate) => void;
  /** Optional IDE Bridge for automatic workspace-contained jump-to-first-error on red build. */
  ideBridge?: Pick<IdeBridgeServer, "openLocation">;
  /** Optional `ProjectWatchLedger` synced on build terminal transitions. */
  projectWatchLedger?: ProjectWatchLedger;
  /** Whether to auto-invoke `ideBridge.openLocation` on red build (default: true when `ideBridge` given). */
  autoJumpOnRedBuild?: boolean;
}

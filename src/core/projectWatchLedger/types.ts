import type { EncryptedStore } from "../encryptedStore.ts";

export type ProjectTargetBuildStatus =
  | "unknown"
  | "queued"
  | "building"
  | "failed"
  | "succeeded"
  | "cancelled";

export type BuildBranchAttribution =
  | "explicit"
  | "log_metadata"
  | "git_reflog"
  | "current_head"
  | "historical_mismatch"
  | "unknown";

export interface BuildBranchProvenance {
  /** Attributed branch name for this log, or `null` when unknown / historical mismatch. */
  branch: string | null;
  /** Commit SHA attributed to this log when known, or `null`. */
  commitSha: string | null;
  /** Current active git HEAD branch (for mismatch comparison), or `null`. */
  currentHeadBranch: string | null;
  /** Current active git HEAD commit SHA, or `null`. */
  currentHeadCommitSha: string | null;
  /** Provenance source used to resolve branch attribution. */
  branchAttribution: BuildBranchAttribution;
  /** True when the log belongs to a different branch than current HEAD or predates/ties checkout. */
  mismatchedWithHead: boolean;
  /** Known checkout / branch-switch timestamp in ms when available. */
  checkoutTimestampMs?: number;
  /** Previous branch from git reflog before checkout when known. */
  previousBranch?: string | null;
  /** Human-readable explanation when mismatched or indeterminate. */
  reason?: string;
}

export type BuildNotificationDeliveryStatus =
  | "delivered"
  | "rejected"
  | "suppressed"
  | "not_attempted";

export interface BuildNotificationDeliveryRecord {
  notificationDeliveryStatus: BuildNotificationDeliveryStatus;
  delivered: boolean;
  reason?: string;
  recordedAtMs: number;
}

export type BuildNotificationDispatchOutcome =
  | boolean
  | {
      delivered?: boolean;
      status?: "delivered" | "sent" | "rejected" | "declined" | "suppressed" | "failed";
      reason?: string;
    };

export type BuildNotificationDispatcher = (payload: {
  projectId?: string;
  projectName: string;
  targetName: string;
  status: string;
  title: string;
  summary: string;
  alertId?: string | null;
  branch?: string | null;
}) => Promise<BuildNotificationDispatchOutcome> | BuildNotificationDispatchOutcome;

export interface ProjectBuildError {
  file: string;
  line: number;
  column?: number;
  code?: string;
  message: string;
}

export interface ProjectTargetState {
  status: ProjectTargetBuildStatus;
  buildRevision: number;
  logTimestampMs: number;
  firstError: ProjectBuildError | null;
  alertId: string | null;
  alertRetired: boolean;
  outcome: string;
  updatedAtMs: number;
  retiredAtMs?: number | null;
  lastRetiredAlertId?: string | null;
  lastRetiredRevision?: number;
  lastRetiredTimestampMs?: number;
  heldDuringGame?: boolean;
  branchAttribution?: BuildBranchAttribution;
  notificationDeliveryStatus?: BuildNotificationDeliveryStatus;
  notificationDelivered?: boolean;
  notificationDeliveryReason?: string;
}

export interface WatchedProjectRecord {
  projectId: string;
  displayName: string;
  canonicalPath: string;
  branch: string;
  commitSha: string;
  branchSwitchedAtMs?: number;
  previousBranch?: string;
  selectedTarget: string | null;
  targets: Record<string, ProjectTargetState>;
  quietDuringGame: boolean;
  userNotes: string;
  updatedAtMs: number;
}

export interface ProjectAmbiguousCandidate {
  projectId: string;
  displayName: string;
  canonicalPath: string;
  branch: string;
}

export interface ProjectWatchSelectInput {
  projectId?: string;
  canonicalPath?: string;
  displayName?: string;
  branch?: string;
  commitSha?: string;
  branchSwitchedAtMs?: number;
  selectedTarget?: string | null;
  quietDuringGame?: boolean;
  userNotes?: string;
}

export interface ProjectWatchSelectResult {
  ok: boolean;
  project: WatchedProjectRecord | null;
  selectedProjectId: string | null;
  created?: boolean;
  branchSwitched?: boolean;
  previousBranch?: string;
  reason?:
    | "ambiguous_project"
    | "project_not_found"
    | "project_path_mismatch"
    | "missing_project_identity"
    | "vault_locked";
  candidates?: ProjectAmbiguousCandidate[];
}

export interface ProjectWatchRecordBuildInput {
  projectId?: string;
  canonicalPath?: string;
  displayName?: string;
  targetName: string;
  status: ProjectTargetBuildStatus;
  buildRevision?: number;
  logTimestampMs?: number;
  branch?: string;
  commitSha?: string;
  branchAttribution?: BuildBranchAttribution;
  historicalBranchMismatch?: boolean;
  firstError?: ProjectBuildError | null;
  outcome?: string;
  alertId?: string;
  selectTarget?: boolean;
  quietDuringGame?: boolean;
}

export type ProjectWatchAnnouncementAction =
  | "announce_failure"
  | "announce_recovery"
  | "held_quiet_in_game"
  | "silent";

export type ProjectWatchRejectReason =
  | "ambiguous_project"
  | "project_not_found"
  | "project_path_mismatch"
  | "missing_project_identity"
  | "invalid_target"
  | "branch_mismatch"
  | "stale_build_revision"
  | "stale_log_timestamp"
  | "retired_alert_resurrection_blocked"
  | "alert_already_retired"
  | "duplicate_build_event"
  | "vault_locked";

export interface ProjectWatchRecordBuildResult {
  accepted: boolean;
  reason?: ProjectWatchRejectReason;
  project: WatchedProjectRecord | null;
  targetName: string | null;
  target: ProjectTargetState | null;
  announcementAction: ProjectWatchAnnouncementAction;
  heldDuringGame: boolean;
  alertId: string | null;
  retiredAlertId: string | null;
  retiredNow: boolean;
  alreadyRetired: boolean;
  duplicate: boolean;
  duplicateRetirementSuppressed: boolean;
  duplicateOperations: number;
  /** True when this target succeeded while at least one sibling target on the same project remains failed. */
  allClearSuppressed?: boolean;
  /** Unresolved failing sibling targets on the same project preventing an all-clear summary. */
  unresolvedSiblingFailures?: ProjectWatchUnresolvedFailure[];
  /** Honest notification delivery status (`"rejected"` / `"suppressed"` never recorded as `"delivered"`). */
  notificationDeliveryStatus?: BuildNotificationDeliveryStatus;
  delivered?: boolean;
  notificationDeliveryReason?: string;
  candidates?: ProjectAmbiguousCandidate[];
}

export interface ProjectWatchUpdateMemoryInput {
  projectId: string;
  displayName?: string;
  branch?: string;
  commitSha?: string;
  branchSwitchedAtMs?: number;
  selectedTarget?: string | null;
  quietDuringGame?: boolean;
  userNotes?: string;
  targetName?: string;
  targetPatch?: {
    outcome?: string;
    status?: ProjectTargetBuildStatus;
    clearError?: boolean;
  };
}

export interface ProjectWatchUpdateMemoryResult {
  ok: boolean;
  project: WatchedProjectRecord | null;
  branchSwitched?: boolean;
  previousBranch?: string;
  retiredAlertId?: string | null;
  retiredNow?: boolean;
  targetName?: string | null;
  reason?: "project_not_found" | "target_not_found" | "invalid_target" | "vault_locked";
}

export interface ProjectWatchRetireAlertInput {
  projectId?: string;
  canonicalPath?: string;
  targetName?: string;
  alertId?: string;
  buildRevision?: number;
  logTimestampMs?: number;
  outcome?: string;
}

export interface ProjectWatchRetireAlertResult {
  ok: boolean;
  retiredNow: boolean;
  alreadyRetired: boolean;
  duplicateRetirementSuppressed: boolean;
  duplicateOperations: number;
  alertId: string | null;
  projectId: string | null;
  targetName: string | null;
  project: WatchedProjectRecord | null;
  reason?:
    | "alert_not_found"
    | "project_not_found"
    | "target_not_found"
    | "stale_build_revision"
    | "stale_log_timestamp"
    | "vault_locked";
}

export interface ProjectWatchUnresolvedFailure {
  projectId: string;
  displayName: string;
  canonicalPath: string;
  branch: string;
  commitSha: string;
  targetName: string;
  buildRevision: number;
  logTimestampMs: number;
  firstError: ProjectBuildError | null;
  fileLine: string | null;
  alertId: string | null;
  outcome: string;
  heldDuringGame: boolean;
  updatedAtMs: number;
}

export interface ProjectWatchGameSummary {
  gameModeActive: boolean;
  selectedProjectId: string | null;
  generatedAtMs: number;
  unresolvedCount: number;
  unresolvedFailures: ProjectWatchUnresolvedFailure[];
  suppressedSucceededTargets: Array<{
    projectId: string;
    displayName: string;
    targetName: string;
    buildRevision: number;
  }>;
  summaryText: string;
  notificationDeliveryStatus?: BuildNotificationDeliveryStatus;
  delivered?: boolean;
  notificationDeliveryReason?: string;
}

export interface ProjectWatchListSnapshot {
  projects: WatchedProjectRecord[];
  selectedProjectId: string | null;
  gameModeActive: boolean;
  stats: {
    totalProjects: number;
    unresolvedFailures: number;
    heldDuringGame: number;
    retiredAlertsTotal: number;
    duplicateRetirementsSuppressed: number;
  };
}

export interface ProjectWatchForgetResult {
  ok: boolean;
  removed: boolean;
  projectId: string;
  targetName?: string;
  selectedProjectId: string | null;
  reason?: "project_not_found" | "target_not_found" | "vault_locked";
}

export interface ProjectWatchLedgerOptions {
  encryptedStore?: EncryptedStore | null;
  isLocked?: () => boolean;
  now?: () => number;
}

export interface PersistedProjectWatchLedger {
  version: 1;
  selectedProjectId: string | null;
  projects: WatchedProjectRecord[];
  retiredAlertIds: string[];
  retiredAlertsTotal: number;
  duplicateRetirementsSuppressed: number;
  updatedAtMs: number;
}

export interface ProjectWatchLookupResult {
  status: "found";
  project: WatchedProjectRecord;
}

export type ResolveProjectOutcome =
  | ProjectWatchLookupResult
  | { status: "not_found"; canonicalPath?: string; inferredName?: string }
  | { status: "ambiguous"; candidates: ProjectAmbiguousCandidate[] }
  | { status: "mismatch" };

export interface ProjectWatchBuildAcceptanceInput {
  projectId?: string;
  canonicalPath?: string;
  displayName?: string;
  targetName: string;
  status: ProjectTargetBuildStatus;
  buildRevision?: number;
  logTimestampMs?: number;
  branch?: string;
  branchAttribution?: BuildBranchAttribution;
  historicalBranchMismatch?: boolean;
  alertId?: string;
}

export interface ProjectWatchBuildAcceptanceResult {
  accepted: boolean;
  reason?: ProjectWatchRejectReason;
  heldQuietInGame: boolean;
}

export interface ProjectWatchStateAccess {
  readonly projects: Map<string, WatchedProjectRecord>;
  readonly retiredAlertIds: Set<string>;
  selectedProjectId: string | null;
  readonly gameModeActive: boolean;
  retiredAlertsTotal: number;
  duplicateRetirementsSuppressed: number;
  readonly isLoaded: () => boolean;
  readonly ensureLoaded: () => Promise<void>;
  readonly isLocked: () => boolean;
  readonly now: () => number;
  readonly rememberRetiredAlert: (alertId: string) => void;
  readonly persist: () => Promise<void>;
}

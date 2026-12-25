import type { ProgramSetting } from "./worktreeSettings.ts";

/** What `MissionWorktreeManager` and the modules it is made of tell and are told. */

export interface MissionWorktreeInfo {
  missionId: string;
  repoRoot: string;
  worktreePath: string;
  branch: string;
  baseBranch: string;
  baseCommit: string;
  createdAt: string;
  state: "active" | "merged" | "cleaned";
}

export interface CreateMissionWorktreeOptions {
  /** Unique mission identifier (validated against strict alphanumeric/dot/dash/underscore rules). */
  missionId: string;
  /** Path to the base local git repository (non-bare, non-symlink, non-network). */
  repoPath: string;
  /** Optional base branch/ref (defaults to repository's current HEAD branch or commit). */
  baseRef?: string;
}

export interface WorktreeDiffPreview {
  missionId: string;
  repoRoot: string;
  worktreePath: string;
  branch: string;
  baseBranch: string;
  baseCommit: string;
  worktreeHead: string;
  /** False when the worker switched or detached its copy: `branch` is then not what is shown. */
  onOwnBranch: boolean;
  /** The branch the copy is on now; null when its HEAD is detached. */
  actualBranch: string | null;
  /** Commits only the worker's own branch still holds, when the copy is no longer on it. */
  unshownCommits: number;
  /** The last commits of work done without a branch and then left. Only the copy holds them. */
  looseCommits: string[];
  committedCount: number;
  hasChanges: boolean;
  changedFiles: string[];
  untrackedFiles: string[];
  /** Files git ignores, the first of them. A merge never carries them, and they go when the copy goes. */
  ignoredPaths: string[];
  /** How many there are in all; a folder that is ignored as a whole counts once. */
  ignoredCount: number;
  stat: string;
  unifiedDiff: string;
  /** True whenever `unifiedDiff` leaves anything out: see `cutFiles` and `unreadableFiles`. */
  truncated: boolean;
  /**
   * Changed files the diff shows in part or not at all: long or hidden text, and files a filter
   * such as Git LFS fills in only when they come into the owner's folder; see
   * `mergeNotShownInFull`.
   */
  cutFiles: string[];
  /**
   * Files a merge could not carry, so it is refused: unreadable, a git repository inside the
   * copy, or in need of a filter program that must not run on a worker's files.
   */
  unreadableFiles: string[];
  /** Programs that the project's git settings name and that may be a worker's; none was started. */
  laterPrograms: readonly ProgramSetting[];
  /** SHA-256 digest binding this inspected diff/status snapshot to a `pcOnly` merge approval token. */
  diffDigest: string;
}

export interface PcOnlyMergeApprovalToken {
  tokenId: string;
  missionId: string;
  branch: string;
  baseBranch: string;
  diffDigest: string;
  readonly pcOnly: true;
  readonly channel: "pc_local_console";
  issuedAt: string;
  expiresAt: number;
  signature: string;
}

export interface IssuePcOnlyMergeApprovalOptions {
  /** MUST be `"pc_local_console"` (local PC console owner approval). */
  channel: "pc_local_console" | "remote" | "mobile" | "lan" | string;
  /** Optional explicit TTL in ms (clamped 1s..10m, default 5m). */
  ttlMs?: number;
  /** Refuses minting when user is away. */
  away?: boolean;
  /** Refuses minting when request originated remotely. */
  remote?: boolean;
  /** Refuses minting when hands-off is enabled. */
  handsOff?: boolean;
  /** Refuses minting when session/turn is tainted. */
  tainted?: boolean;
  readOutsideText?: boolean;
  audioTaint?: boolean;
  visualTaint?: boolean;
  contextPulseTaint?: boolean;
}

export interface WorktreeMergeRequest {
  /** Mandatory `pcOnly` local-console owner approval token minted by `issuePcOnlyMergeApproval()`. */
  approvalToken?: PcOnlyMergeApprovalToken | null;
  /** Origin channel performing the merge (must be `"pc_local_console"` when provided). */
  channel?: "pc_local_console" | "remote" | "mobile" | "lan" | string;
  /** Blocks merge when user is away. */
  away?: boolean;
  /** Blocks merge when triggered from a remote device/session. */
  remote?: boolean;
  /** Blocks merge when hands-off kill switch is enabled. */
  handsOff?: boolean;
  /** Blocks merge when ANY taint flag is active. */
  tainted?: boolean;
  readOutsideText?: boolean;
  audioTaint?: boolean;
  visualTaint?: boolean;
  contextPulseTaint?: boolean;
  /**
   * The owner saw that the worker left its own branch and wants the inspected content merged
   * anyway. Without it such a merge is refused.
   */
  mergeInspectedCommit?: boolean;
  /**
   * The owner knows that the diff does not show everything (`cutFiles`) and wants it all merged
   * anyway. Without it such a merge is refused.
   */
  mergeNotShownInFull?: boolean;
  /** Remove worktree + temporary branch once all they hold is in the base branch (default true). */
  cleanupAfterMerge?: boolean;
  /** Custom commit message used when committing pending worktree changes. */
  commitMessage?: string;
  /** Optional Multi-PC fencing epoch asserted against `MissionExecutorLeaseManager`. */
  leaseEpoch?: number;
}

export type WorktreeMergeBlockReason =
  | "unknown_worktree"
  | "not_active"
  | "handsOff"
  | "away"
  | "remote"
  | "tainted"
  | "missing_pc_only_approval"
  | "invalid_pc_only_approval"
  | "diff_changed"
  | "worker_running"
  | "worker_left_branch"
  | "diff_truncated"
  | "incomplete_copy"
  | "nothing_to_merge"
  | "dirty_base_repo"
  | "wrong_base_branch"
  | "owner_files_in_the_way"
  /** Git would have written something else than what was shown. */
  | "not_as_shown"
  | "merge_conflict"
  | "lease_denied"
  | "git_error";

export interface WorktreeMergeResult {
  ok: boolean;
  merged: boolean;
  missionId: string;
  branch?: string;
  baseBranch?: string;
  actualBranch?: string;
  mergeCommit?: string;
  cleanedUp?: boolean;
  /** Why something was kept after a merge: work that is not in the base branch. */
  keptReason?: string;
  blockedBy?: WorktreeMergeBlockReason;
  reason?: string;
}

export interface WorktreeCleanupOptions {
  /** Keep the temporary mission branch instead of running `git branch -D` (default false). */
  keepBranch?: boolean;
  /** Reason recorded for diagnostics (e.g. "abort", "handsOff", "post-merge"). */
  reason?: string;
}

export interface WorktreeCleanupResult {
  ok: boolean;
  missionId: string;
  removedWorktree: boolean;
  deletedBranch: boolean;
  reason?: string;
}

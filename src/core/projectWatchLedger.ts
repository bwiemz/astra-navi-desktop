import { createHash, randomBytes } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import type { EncryptedStore } from "./encryptedStore.ts";
import { resolveCanonicalPathSync } from "./ideBridge.ts";
import { sanitizeVisualText } from "./riskRules.ts";
import { SealedDocument } from "./sealedFile.ts";
import { withoutSecrets } from "./secrets.ts";

/**
 * Inspectable, Editable, Restart-Durable Multi-Project & Per-Target Build Watch Ledger.
 *
 * Key invariants:
 * - Disambiguates same-named projects (e.g. `/ws-a/OrionGame` vs `/ws-b/OrionGame`) strictly by
 *   canonical path + deterministic `projectId`; ambiguous display-name-only lookups fail closed.
 * - Tracks every build target independently (`Editor`, `Server`, `Client`, etc.) so `Editor`
 *   succeeding NEVER masks an unresolved `Server` failure.
 * - Rejects stale/late-arriving logs whose `branch !== activeBranch`, whose
 *   `buildRevision < target.buildRevision`, or whose `logTimestampMs < target.logTimestampMs`,
 *   and NEVER allows a late log to overwrite newer state or resurrect a retired alert.
 * - Retires each failing target alert strictly ONCE across repeated events, desktop/Phone SSE,
 *   and daemon restarts (`retiredAlertIds` persisted sealed).
 * - Persists via `SealedDocument` / `EncryptedStore` (`project-watch-ledger.enc`, `writeFileDurably`)
 *   with zero cold-boot disk writes (`CLM-60`) until a project is explicitly tracked.
 * - Honors protected Game Mode quiet hold (zero game-surface touch, recording external build-log
 *   state silently while holding non-urgent announcements until the game ends, then surfacing
 *   ONLY unresolved failing targets + exact `file:line`).
 */

/** Sealed filename inside `EncryptedStore`'s data directory. */
export const PROJECT_WATCH_LEDGER_SEALED_FILE = "project-watch-ledger.enc" as const;

export const MAX_WATCHED_PROJECTS = 32;
export const MAX_TARGETS_PER_PROJECT = 24;
const MAX_RETIRED_ALERT_IDS = 512;
const MAX_DISPLAY_NAME_CHARS = 80;
const MAX_BRANCH_CHARS = 120;
const MAX_COMMIT_SHA_CHARS = 64;
const MAX_TARGET_NAME_CHARS = 64;
const MAX_OUTCOME_CHARS = 240;
const MAX_USER_NOTES_CHARS = 600;
const MAX_ERROR_FILE_CHARS = 512;
const MAX_ERROR_CODE_CHARS = 64;
const MAX_ERROR_MESSAGE_CHARS = 300;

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

interface PersistedProjectWatchLedger {
  version: 1;
  selectedProjectId: string | null;
  projects: WatchedProjectRecord[];
  retiredAlertIds: string[];
  retiredAlertsTotal: number;
  duplicateRetirementsSuppressed: number;
  updatedAtMs: number;
}

const VALID_STATUSES = new Set<ProjectTargetBuildStatus>([
  "unknown",
  "queued",
  "building",
  "failed",
  "succeeded",
  "cancelled",
]);

function scrubText(raw: string, maxChars: number): string {
  const withoutSec = withoutSecrets(raw);
  const visible = sanitizeVisualText(withoutSec, maxChars * 2);
  return visible
    .replace(/[\r\n\t]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxChars);
}

function scrubPath(raw: string, maxChars: number): string {
  const withoutSec = withoutSecrets(raw);
  return withoutSec
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f]+/g, "")
    .trim()
    .slice(0, maxChars);
}

function scrubCommitSha(raw: string): string {
  const trimmed = raw.trim();
  if (/^[0-9a-f]{7,40}$/i.test(trimmed)) return trimmed.toLowerCase();
  return scrubText(trimmed, MAX_COMMIT_SHA_CHARS);
}

function stripTrailingSeparators(pathValue: string): string {
  let end = pathValue.length;
  while (end > 1 && (pathValue[end - 1] === "/" || pathValue[end - 1] === "\\")) {
    end -= 1;
  }
  return pathValue.slice(0, end);
}

function trimEdgeDashes(value: string): string {
  let start = 0;
  let end = value.length;
  while (start < end && value[start] === "-") start += 1;
  while (end > start && value[end - 1] === "-") end -= 1;
  return value.slice(start, end);
}

function normalizePathForCompare(pathValue: string): string {
  const normalized = stripTrailingSeparators(pathValue) || pathValue;
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

/**
 * Canonicalizes a project path (collapsing `.uproject` file paths to their containing project
 * directory so `/ws-a/OrionGame` and `/ws-a/OrionGame/OrionGame.uproject` share one canonical
 * identity, while `/ws-a/OrionGame` and `/ws-b/OrionGame` stay strictly distinct).
 */
export function canonicalizeProjectPath(rawPath: string): {
  canonicalPath: string;
  inferredName: string;
} {
  const cleaned = scrubPath(rawPath, MAX_ERROR_FILE_CHARS);
  if (!cleaned) {
    return { canonicalPath: "", inferredName: "" };
  }
  const abs = resolve(cleaned);
  const canonRes = resolveCanonicalPathSync(abs);
  const resolvedPath = canonRes.loop ? abs : canonRes.path;
  const lower = resolvedPath.toLowerCase();
  if (lower.endsWith(".uproject")) {
    const dir = dirname(resolvedPath);
    const name = basename(resolvedPath).replace(/\.uproject$/i, "");
    return {
      canonicalPath: dir,
      inferredName: scrubText(name, MAX_DISPLAY_NAME_CHARS) || basename(dir),
    };
  }
  return {
    canonicalPath: resolvedPath,
    inferredName: scrubText(basename(resolvedPath), MAX_DISPLAY_NAME_CHARS) || "Project",
  };
}

/** Computes a deterministic, collision-resistant `projectId` from a canonical project path. */
export function deriveProjectId(canonicalPath: string, displayName?: string): string {
  const key = normalizePathForCompare(canonicalPath);
  const hash = createHash("sha256").update(key, "utf8").digest("hex").slice(0, 12);
  const base = trimEdgeDashes(
    (displayName?.trim() || basename(canonicalPath) || "project")
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-"),
  ).slice(0, 24);
  return `proj-${base || "project"}-${hash}`;
}

const VALID_BRANCH_ATTRIBUTIONS = new Set<BuildBranchAttribution>([
  "explicit",
  "log_metadata",
  "git_reflog",
  "current_head",
  "historical_mismatch",
  "unknown",
]);

const VALID_DELIVERY_STATUSES = new Set<BuildNotificationDeliveryStatus>([
  "delivered",
  "rejected",
  "suppressed",
  "not_attempted",
]);

/**
 * Normalizes a build notification dispatch result/error or suppression reason into an honest
 * `BuildNotificationDeliveryRecord`. Rejected, declined, suppressed, or thrown outcomes ALWAYS
 * produce `delivered: false` and `notificationDeliveryStatus: "rejected" | "suppressed"` — NEVER `"delivered"`.
 */
export function normalizeBuildNotificationOutcome(
  outcome: BuildNotificationDispatchOutcome | Error | null | undefined,
  options?: { suppressedReason?: string; nowMs?: number },
): BuildNotificationDeliveryRecord {
  const recordedAtMs = options?.nowMs ?? Date.now();
  if (options?.suppressedReason) {
    return {
      notificationDeliveryStatus: "suppressed",
      delivered: false,
      reason: scrubText(options.suppressedReason, MAX_OUTCOME_CHARS),
      recordedAtMs,
    };
  }
  if (outcome instanceof Error) {
    return {
      notificationDeliveryStatus: "rejected",
      delivered: false,
      reason: scrubText(outcome.message || "Notification delivery rejected", MAX_OUTCOME_CHARS),
      recordedAtMs,
    };
  }
  if (outcome === undefined || outcome === null) {
    return {
      notificationDeliveryStatus: "not_attempted",
      delivered: false,
      recordedAtMs,
    };
  }
  if (typeof outcome === "boolean") {
    return outcome
      ? { notificationDeliveryStatus: "delivered", delivered: true, recordedAtMs }
      : {
          notificationDeliveryStatus: "rejected",
          delivered: false,
          reason: "Notification callback returned false (rejected/declined).",
          recordedAtMs,
        };
  }
  const status = outcome.status;
  const reason = outcome.reason ? scrubText(outcome.reason, MAX_OUTCOME_CHARS) : undefined;
  if (status === "suppressed") {
    return {
      notificationDeliveryStatus: "suppressed",
      delivered: false,
      ...(reason ? { reason } : { reason: "Notification suppressed." }),
      recordedAtMs,
    };
  }
  if (
    outcome.delivered === false ||
    status === "rejected" ||
    status === "declined" ||
    status === "failed"
  ) {
    return {
      notificationDeliveryStatus: "rejected",
      delivered: false,
      ...(reason ? { reason } : { reason: `Notification ${status ?? "rejected"}.` }),
      recordedAtMs,
    };
  }
  if (outcome.delivered === true || status === "delivered" || status === "sent") {
    return {
      notificationDeliveryStatus: "delivered",
      delivered: true,
      ...(reason ? { reason } : {}),
      recordedAtMs,
    };
  }
  return {
    notificationDeliveryStatus: "rejected",
    delivered: false,
    reason: reason ?? "Notification outcome did not confirm delivery.",
    recordedAtMs,
  };
}

/** Formats an honest partial-success message when one target succeeds while sibling targets remain failed. */
export function formatPartialTargetSuccessSummary(
  projectName: string,
  succeededTargetName: string,
  unresolvedSiblings: readonly ProjectWatchUnresolvedFailure[],
): string {
  const details = unresolvedSiblings.map((f) => {
    const loc = f.fileLine ? ` at ${f.fileLine}` : "";
    const msg = f.firstError?.message ? ` (${f.firstError.message})` : "";
    return `${f.targetName} still failing${loc}${msg}`;
  });
  return scrubText(
    `${projectName} ${succeededTargetName} succeeded; ${details.join("; ")} (all-clear suppressed).`,
    MAX_OUTCOME_CHARS * 2,
  );
}

function resolveGitDirSync(projectDir: string): string | null {
  try {
    const gitEntry = join(projectDir, ".git");
    if (!existsSync(gitEntry)) return null;
    try {
      const maybeFile = readFileSync(gitEntry, "utf8").slice(0, 1024).trim();
      const m = /^gitdir:\s*(.+)$/i.exec(maybeFile);
      if (m?.[1]) {
        return resolve(projectDir, m[1].trim());
      }
    } catch {
      // Directory `.git` throws EISDIR on readFileSync; use `gitEntry` directly.
    }
    return gitEntry;
  } catch {
    return null;
  }
}

const VALID_GIT_BRANCH_TOKEN_RE = /^[A-Za-z0-9._/@+-]{1,120}$/;
const FULL_SHA_RE = /^[0-9a-f]{40}$/i;
const SHORT_OR_FULL_SHA_RE = /^[0-9a-f]{7,40}$/i;
const ZERO_SHA = "0".repeat(40);
const MAX_REFLOG_TAIL_BYTES = 256 * 1024;
const MAX_PACKED_REFS_BYTES = 512 * 1024;

function commitShaMatches(a: string | null | undefined, b: string | null | undefined): boolean {
  if (!a || !b) return false;
  const na = a.trim().toLowerCase();
  const nb = b.trim().toLowerCase();
  if (!SHORT_OR_FULL_SHA_RE.test(na) || !SHORT_OR_FULL_SHA_RE.test(nb)) return false;
  if (na === ZERO_SHA || nb === ZERO_SHA) return false;
  return na === nb || na.startsWith(nb) || nb.startsWith(na);
}

function readPackedRefShaSync(gitDir: string, fullRef: string): string | undefined {
  try {
    const packedPath = join(gitDir, "packed-refs");
    if (!existsSync(packedPath)) return undefined;
    const raw = readFileSync(packedPath, "utf8").slice(0, MAX_PACKED_REFS_BYTES);
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#") || trimmed.startsWith("^")) continue;
      const spaceIdx = trimmed.indexOf(" ");
      if (spaceIdx < 7) continue;
      const sha = trimmed.slice(0, spaceIdx);
      const refName = trimmed.slice(spaceIdx + 1).trim();
      if (refName === fullRef && SHORT_OR_FULL_SHA_RE.test(sha)) {
        return sha.slice(0, 40).toLowerCase();
      }
    }
    return undefined;
  } catch {
    return undefined;
  }
}

/**
 * Best-effort pure-fs `.git/HEAD` + `.git/logs/HEAD` reader (zero shell spawn, strictly bounded).
 * Detects the active git branch, commit SHA, checkout timestamp, and previous branch/SHA when present.
 */
export function readGitHeadContextSync(projectDir: string): {
  branch?: string;
  commitSha?: string;
  checkoutTimestampMs?: number;
  previousBranch?: string;
  previousCommitSha?: string;
} {
  try {
    const gitDir = resolveGitDirSync(projectDir);
    if (!gitDir) return {};
    const headFile = join(gitDir, "HEAD");
    if (!existsSync(headFile)) return {};
    const headMtimeMs = (() => {
      try {
        const m = statSync(headFile).mtimeMs;
        return Number.isFinite(m) && m > 0 ? Math.trunc(m) : 0;
      } catch {
        return 0;
      }
    })();
    const head = readFileSync(headFile, "utf8").slice(0, 512).trim();

    const reflog = parseGitHeadReflogSync(gitDir);
    const checkouts = reflog.filter((e) => e.checkoutFrom && e.checkoutTo);
    const latestCheckout = checkouts.length > 0 ? checkouts[checkouts.length - 1] : undefined;
    const reflogCheckoutMs = latestCheckout ? latestCheckout.timestampSec * 1000 : 0;
    const checkoutTimestampMs =
      headMtimeMs > 0 && latestCheckout && Math.floor(headMtimeMs / 1000) === latestCheckout.timestampSec
        ? headMtimeMs
        : Math.max(headMtimeMs, reflogCheckoutMs) || undefined;
    const previousBranch =
      latestCheckout?.checkoutFrom &&
      !FULL_SHA_RE.test(latestCheckout.checkoutFrom) &&
      VALID_GIT_BRANCH_TOKEN_RE.test(latestCheckout.checkoutFrom)
        ? scrubText(latestCheckout.checkoutFrom, MAX_BRANCH_CHARS)
        : undefined;
    const previousCommitSha =
      latestCheckout?.oldSha && latestCheckout.oldSha !== ZERO_SHA
        ? latestCheckout.oldSha
        : undefined;

    const refMatch = /^ref:\s*(refs\/heads\/(.+))$/i.exec(head);
    if (refMatch?.[1] && refMatch[2]) {
      const branch = scrubText(refMatch[2], MAX_BRANCH_CHARS);
      let commitSha: string | undefined;
      const commonGitDir = (() => {
        try {
          const commonFile = join(gitDir, "commondir");
          if (!existsSync(commonFile)) return gitDir;
          const rel = readFileSync(commonFile, "utf8").slice(0, 512).trim();
          return rel ? resolve(gitDir, rel) : gitDir;
        } catch {
          return gitDir;
        }
      })();
      const refPath = join(gitDir, refMatch[1]);
      const commonRefPath = join(commonGitDir, refMatch[1]);
      const resolvedRefPath = existsSync(refPath)
        ? refPath
        : existsSync(commonRefPath)
          ? commonRefPath
          : null;
      if (resolvedRefPath) {
        const shaRaw = readFileSync(resolvedRefPath, "utf8").slice(0, 128).trim();
        if (/^[0-9a-f]{7,40}$/i.test(shaRaw)) {
          commitSha = shaRaw.slice(0, 40).toLowerCase();
        }
      } else {
        commitSha =
          readPackedRefShaSync(gitDir, refMatch[1]) ??
          (commonGitDir !== gitDir ? readPackedRefShaSync(commonGitDir, refMatch[1]) : undefined);
      }
      return {
        ...(branch ? { branch } : {}),
        ...(commitSha ? { commitSha } : {}),
        ...(checkoutTimestampMs !== undefined ? { checkoutTimestampMs } : {}),
        ...(previousBranch ? { previousBranch } : {}),
        ...(previousCommitSha ? { previousCommitSha } : {}),
      };
    }
    if (/^[0-9a-f]{7,40}$/i.test(head)) {
      return {
        branch: "detached",
        commitSha: head.slice(0, 40).toLowerCase(),
        ...(checkoutTimestampMs !== undefined ? { checkoutTimestampMs } : {}),
        ...(previousBranch ? { previousBranch } : {}),
        ...(previousCommitSha ? { previousCommitSha } : {}),
      };
    }
    return {};
  } catch {
    return {};
  }
}

/** Extracts explicit branch/commit metadata lines from a build log header/body when present. */
export function extractBuildLogBranchMetadata(logText?: string): {
  branch?: string;
  commitSha?: string;
} {
  if (!logText || !logText.trim()) return {};
  const lines = logText.split(/\r?\n/);
  // Inspect leading header lines and trailing segment lines cleanly without scanning megabytes.
  const sampled =
    lines.length <= 200 ? lines : [...lines.slice(0, 80), ...lines.slice(-120)];
  let branch: string | undefined;
  let commitSha: string | undefined;
  for (const raw of sampled) {
    const line = raw
      .replace(/^\s*\[\d{4}\.\d{2}\.\d{2}-\d{2}\.\d{2}\.\d{2}:\d{3}\]\[\s*\d+\]/, "")
      .replace(/^\s*Log[A-Za-z0-9_]+:\s*(?:(?:Display|Warning|Error|Verbose):\s*)?/, "")
      .trim();
    if (!line) continue;
    const branchMatch =
      /^(?:(?:Git|SCM|Source|Build)\s+)?Branch\s*[:=]\s*["']?([A-Za-z0-9._/@+-]{1,120})["']?(?:\s|$)/i.exec(
        line,
      ) ??
      /\b(?:GitBranch|git_branch)\s*[:=]\s*["']?([A-Za-z0-9._/@+-]{1,120})["']?/i.exec(line) ??
      /\[branch=([A-Za-z0-9._/@+-]{1,120})\]/i.exec(line);
    if (branchMatch?.[1]) {
      const candidate = branchMatch[1].replace(/^refs\/heads\//i, "").trim();
      if (candidate && VALID_GIT_BRANCH_TOKEN_RE.test(candidate)) {
        branch = scrubText(candidate, MAX_BRANCH_CHARS);
      }
    }
    const shaMatch =
      /^(?:(?:Git|SCM)\s+)?(?:Commit|CommitSha|Revision)\s*[:=]\s*["']?([0-9a-f]{7,40})["']?(?:\s|$)/i.exec(
        line,
      ) ?? /\b(?:GitCommit|git_commit|commit_sha)\s*[:=]\s*["']?([0-9a-f]{7,40})["']?/i.exec(line);
    if (shaMatch?.[1]) {
      commitSha = shaMatch[1].toLowerCase();
    }
  }
  return {
    ...(branch ? { branch } : {}),
    ...(commitSha ? { commitSha } : {}),
  };
}

interface ParsedGitReflogEntry {
  oldSha: string;
  newSha: string;
  timestampSec: number;
  message: string;
  checkoutFrom?: string;
  checkoutTo?: string;
}

function parseGitHeadReflogSync(gitDir: string): ParsedGitReflogEntry[] {
  try {
    const reflogPath = join(gitDir, "logs", "HEAD");
    if (!existsSync(reflogPath)) return [];
    const raw = readFileSync(reflogPath, "utf8");
    const bounded = raw.length > MAX_REFLOG_TAIL_BYTES ? raw.slice(-MAX_REFLOG_TAIL_BYTES) : raw;
    const entries: ParsedGitReflogEntry[] = [];
    for (const line of bounded.split(/\r?\n/)) {
      if (!line.trim()) continue;
      const tabIdx = line.indexOf("\t");
      if (tabIdx < 0) continue;
      const meta = line.slice(0, tabIdx).trim();
      const message = line.slice(tabIdx + 1).trim();
      const metaMatch = /^([0-9a-f]{40})\s+([0-9a-f]{40})\s+.+?\s+(\d{9,12})\s+[+-]\d{4}$/i.exec(
        meta,
      );
      if (!metaMatch?.[1] || !metaMatch[2] || !metaMatch[3]) continue;
      const timestampSec = Number.parseInt(metaMatch[3], 10);
      if (!Number.isFinite(timestampSec)) continue;
      const checkoutMatch = /^checkout:\s+moving\s+from\s+(\S+)\s+to\s+(\S+)/i.exec(message);
      const checkoutFrom = checkoutMatch?.[1]?.replace(/^refs\/heads\//i, "");
      const checkoutTo = checkoutMatch?.[2]?.replace(/^refs\/heads\//i, "");
      entries.push({
        oldSha: metaMatch[1].toLowerCase(),
        newSha: metaMatch[2].toLowerCase(),
        timestampSec,
        message,
        ...(checkoutFrom ? { checkoutFrom } : {}),
        ...(checkoutTo ? { checkoutTo } : {}),
      });
    }
    return entries;
  } catch {
    return [];
  }
}

/**
 * Resolves honest branch provenance for an offline or live build log without blindly stamping
 * the currently checked-out `.git/HEAD` onto a historical pre-switch or same-timestamp build log:
 * 1. Explicit caller branch (when supplied),
 * 2. Explicit build log header/metadata (`Branch:`, `GitBranch=`, `[branch=...]`, or a commit SHA
 *    that uniquely proves the newly checked-out commit rather than the pre-checkout commit),
 * 3. Strict causality (`logTimestampMs <= checkoutTimestampMs` ALWAYS rejects exact ties!) across
 *    `.git/logs/HEAD` reflog timestamps, `.git/HEAD` mtime, and optional ledger `branchCheckoutTimestampMs`,
 * 4. Fails closed to `branchAttribution: "git_reflog"` (previous branch) or `"historical_mismatch"`
 *    (with `branch: null` and `mismatchedWithHead: true`) whenever a build log is older than or has
 *    the exact same timestamp as the branch checkout.
 */
export function resolveBuildLogBranchProvenance(input: {
  projectDir: string;
  logText?: string;
  logTimestampMs: number;
  explicitBranch?: string;
  explicitCommitSha?: string;
  /** Optional known branch-switch / checkout timestamp (ms) tracked by the ledger or caller. */
  branchCheckoutTimestampMs?: number;
  /** Optional proof that this build run started/created strictly after the latest branch checkout. */
  provenPostCheckout?: boolean;
}): BuildBranchProvenance {
  const gitHead = readGitHeadContextSync(input.projectDir);
  const currentHeadBranch = gitHead.branch ?? null;
  const currentHeadCommitSha = gitHead.commitSha ?? null;

  const explicitBranch = input.explicitBranch?.trim()
    ? scrubText(input.explicitBranch, MAX_BRANCH_CHARS)
    : null;
  const explicitCommitSha = input.explicitCommitSha?.trim()
    ? scrubCommitSha(input.explicitCommitSha)
    : null;
  if (explicitBranch) {
    const mismatchedWithHead = Boolean(currentHeadBranch && explicitBranch !== currentHeadBranch);
    return {
      branch: explicitBranch,
      commitSha: explicitCommitSha ?? (mismatchedWithHead ? null : currentHeadCommitSha),
      currentHeadBranch,
      currentHeadCommitSha,
      branchAttribution: "explicit",
      mismatchedWithHead,
      ...(gitHead.checkoutTimestampMs !== undefined
        ? { checkoutTimestampMs: gitHead.checkoutTimestampMs }
        : {}),
      ...(gitHead.previousBranch ? { previousBranch: gitHead.previousBranch } : {}),
      ...(mismatchedWithHead
        ? {
            reason: `Build log explicitly attributed to branch "${explicitBranch}" while current HEAD is "${currentHeadBranch}".`,
          }
        : {}),
    };
  }

  // 1. Build log metadata / header (explicit branch always wins over timestamp ambiguity)
  const logMeta = extractBuildLogBranchMetadata(input.logText);
  if (logMeta.branch) {
    const mismatchedWithHead = Boolean(currentHeadBranch && logMeta.branch !== currentHeadBranch);
    return {
      branch: logMeta.branch,
      commitSha:
        explicitCommitSha ??
        logMeta.commitSha ??
        (mismatchedWithHead ? null : currentHeadCommitSha),
      currentHeadBranch,
      currentHeadCommitSha,
      branchAttribution: "log_metadata",
      mismatchedWithHead,
      ...(gitHead.checkoutTimestampMs !== undefined
        ? { checkoutTimestampMs: gitHead.checkoutTimestampMs }
        : {}),
      ...(gitHead.previousBranch ? { previousBranch: gitHead.previousBranch } : {}),
      ...(mismatchedWithHead
        ? {
            reason: `Build log metadata attributes failure to branch "${logMeta.branch}" (not current HEAD "${currentHeadBranch}").`,
          }
        : {}),
    };
  }

  const callerCheckoutMs =
    input.branchCheckoutTimestampMs !== undefined &&
    Number.isFinite(input.branchCheckoutTimestampMs) &&
    input.branchCheckoutTimestampMs > 0
      ? Math.trunc(input.branchCheckoutTimestampMs)
      : 0;
  const logMs = Math.trunc(input.logTimestampMs);
  const gitDir = resolveGitDirSync(input.projectDir);

  if (!gitDir || !currentHeadBranch) {
    if (callerCheckoutMs > 0 && logMs <= callerCheckoutMs && input.provenPostCheckout !== true) {
      return {
        branch: null,
        commitSha: explicitCommitSha ?? logMeta.commitSha ?? null,
        currentHeadBranch,
        currentHeadCommitSha,
        branchAttribution: "historical_mismatch",
        mismatchedWithHead: true,
        checkoutTimestampMs: callerCheckoutMs,
        reason: `Build log timestamp (${logMs}) is not strictly newer than recorded branch checkout timestamp (${callerCheckoutMs}).`,
      };
    }
    return {
      branch: null,
      commitSha: explicitCommitSha ?? logMeta.commitSha ?? null,
      currentHeadBranch,
      currentHeadCommitSha,
      branchAttribution: "unknown",
      mismatchedWithHead: false,
      ...(callerCheckoutMs > 0 ? { checkoutTimestampMs: callerCheckoutMs } : {}),
      reason: "No git repository HEAD metadata found for this build log.",
    };
  }

  const headMtimeMs = (() => {
    try {
      const m = statSync(join(gitDir, "HEAD")).mtimeMs;
      return Number.isFinite(m) && m > 0 ? Math.trunc(m) : 0;
    } catch {
      return 0;
    }
  })();

  const reflog = parseGitHeadReflogSync(gitDir);
  const checkouts = reflog.filter((e) => e.checkoutFrom && e.checkoutTo);
  const latestCheckout = checkouts.length > 0 ? checkouts[checkouts.length - 1] : undefined;
  const latestReflogCheckoutMs = latestCheckout ? latestCheckout.timestampSec * 1000 : 0;
  const gitCheckoutMs =
    headMtimeMs > 0 && latestCheckout && Math.floor(headMtimeMs / 1000) === latestCheckout.timestampSec
      ? headMtimeMs
      : Math.max(headMtimeMs, latestReflogCheckoutMs);
  const knownCheckoutMs = Math.max(gitCheckoutMs, callerCheckoutMs);
  const cleanPrevBranch =
    latestCheckout?.checkoutFrom &&
    !FULL_SHA_RE.test(latestCheckout.checkoutFrom) &&
    VALID_GIT_BRANCH_TOKEN_RE.test(latestCheckout.checkoutFrom)
      ? scrubText(latestCheckout.checkoutFrom, MAX_BRANCH_CHARS)
      : null;

  // 1b. Commit SHA provenance binding: if the log explicitly carries a commit SHA that UNIQUELY
  //     proves the new HEAD commit (and does NOT match the pre-checkout commit), accept even on
  //     an identical timestamp; if it matches the pre-checkout commit, reject immediately!
  const logSha = explicitCommitSha ?? logMeta.commitSha ?? null;
  if (logSha && currentHeadCommitSha) {
    const matchesCurrentHeadSha = commitShaMatches(logSha, currentHeadCommitSha);
    const matchesOldCheckoutSha = Boolean(
      latestCheckout?.oldSha &&
        latestCheckout.oldSha !== ZERO_SHA &&
        commitShaMatches(logSha, latestCheckout.oldSha),
    );
    if (matchesCurrentHeadSha && !matchesOldCheckoutSha) {
      return {
        branch: currentHeadBranch,
        commitSha: currentHeadCommitSha,
        currentHeadBranch,
        currentHeadCommitSha,
        branchAttribution: explicitCommitSha ? "explicit" : "log_metadata",
        mismatchedWithHead: false,
        ...(knownCheckoutMs > 0 ? { checkoutTimestampMs: knownCheckoutMs } : {}),
        ...(cleanPrevBranch ? { previousBranch: cleanPrevBranch } : {}),
      };
    }
    if (!matchesCurrentHeadSha && matchesOldCheckoutSha) {
      const prevMismatch = Boolean(!cleanPrevBranch || cleanPrevBranch !== currentHeadBranch);
      return {
        branch: cleanPrevBranch,
        commitSha: latestCheckout?.oldSha ?? logSha,
        currentHeadBranch,
        currentHeadCommitSha,
        branchAttribution: cleanPrevBranch ? "git_reflog" : "historical_mismatch",
        mismatchedWithHead: prevMismatch,
        ...(knownCheckoutMs > 0 ? { checkoutTimestampMs: knownCheckoutMs } : {}),
        ...(cleanPrevBranch ? { previousBranch: cleanPrevBranch } : {}),
        reason: cleanPrevBranch
          ? `Build log commit SHA (${logSha}) matches pre-checkout branch "${cleanPrevBranch}" (not current HEAD "${currentHeadBranch}").`
          : `Build log commit SHA (${logSha}) matches pre-checkout commit and is not attributed to "${currentHeadBranch}".`,
      };
    }
  }

  // 2. Strict causality (`<=` rejects tie!) across `.git/logs/HEAD`, `.git/HEAD` mtime,
  //    and ledger `branchCheckoutTimestampMs`.
  const logSec = Math.floor(logMs / 1000);
  const headAtOrAfterLog = headMtimeMs > 0 && headMtimeMs >= logMs;
  const callerCheckoutAtOrAfterLog = callerCheckoutMs > 0 && callerCheckoutMs >= logMs;

  if (input.provenPostCheckout === true) {
    if (latestCheckout?.checkoutTo && latestCheckout.checkoutTo !== currentHeadBranch) {
      return {
        branch: null,
        commitSha: logSha,
        currentHeadBranch,
        currentHeadCommitSha,
        branchAttribution: "historical_mismatch",
        mismatchedWithHead: true,
        ...(knownCheckoutMs > 0 ? { checkoutTimestampMs: knownCheckoutMs } : {}),
        ...(cleanPrevBranch ? { previousBranch: cleanPrevBranch } : {}),
        reason: `Current HEAD "${currentHeadBranch}" does not match latest reflog checkout "${latestCheckout.checkoutTo}".`,
      };
    }
    return {
      branch: currentHeadBranch,
      commitSha: logSha ?? currentHeadCommitSha,
      currentHeadBranch,
      currentHeadCommitSha,
      branchAttribution: "current_head",
      mismatchedWithHead: false,
      ...(knownCheckoutMs > 0 ? { checkoutTimestampMs: knownCheckoutMs } : {}),
      ...(cleanPrevBranch ? { previousBranch: cleanPrevBranch } : {}),
    };
  }

  if (checkouts.length > 0) {
    const sameSecCheckouts = checkouts.filter((e) => e.timestampSec === logSec);
    const strictlyAfterCheckouts = checkouts.filter((e) => e.timestampSec > logSec);
    const latestSameSecProvenAfter =
      latestCheckout !== undefined &&
      headMtimeMs > 0 &&
      Math.floor(headMtimeMs / 1000) >= latestCheckout.timestampSec &&
      logMs > headMtimeMs &&
      !callerCheckoutAtOrAfterLog;

    if (
      strictlyAfterCheckouts.length === 0 &&
      sameSecCheckouts.length > 1 &&
      !latestSameSecProvenAfter
    ) {
      return {
        branch: null,
        commitSha: logSha,
        currentHeadBranch,
        currentHeadCommitSha,
        branchAttribution: "historical_mismatch",
        mismatchedWithHead: true,
        ...(knownCheckoutMs > 0 ? { checkoutTimestampMs: knownCheckoutMs } : {}),
        ...(cleanPrevBranch ? { previousBranch: cleanPrevBranch } : {}),
        reason: `Multiple git checkouts occurred within the same second as this build log before or at active HEAD "${currentHeadBranch}"; original branch cannot be uniquely determined.`,
      };
    }

    let firstCheckoutAtOrAfterLog: ParsedGitReflogEntry | null = null;
    for (let i = 0; i < checkouts.length; i += 1) {
      const entry = checkouts[i];
      if (!entry) continue;
      const isLast = i === checkouts.length - 1;
      const strictlyAfterSec = entry.timestampSec > logSec;
      const sameSecProvenStrictlyAfter =
        isLast &&
        entry.timestampSec === logSec &&
        headMtimeMs > 0 &&
        Math.floor(headMtimeMs / 1000) >= entry.timestampSec &&
        logMs > headMtimeMs &&
        !callerCheckoutAtOrAfterLog;
      const sameSecNotProvenAfter = entry.timestampSec === logSec && !sameSecProvenStrictlyAfter;
      if (strictlyAfterSec || sameSecNotProvenAfter) {
        firstCheckoutAtOrAfterLog = entry;
        break;
      }
    }

    if (firstCheckoutAtOrAfterLog) {
      const fromBranch = firstCheckoutAtOrAfterLog.checkoutFrom ?? "";
      const historicalSha =
        firstCheckoutAtOrAfterLog.oldSha && firstCheckoutAtOrAfterLog.oldSha !== ZERO_SHA
          ? firstCheckoutAtOrAfterLog.oldSha
          : null;
      if (
        fromBranch &&
        !FULL_SHA_RE.test(fromBranch) &&
        VALID_GIT_BRANCH_TOKEN_RE.test(fromBranch)
      ) {
        const cleanFrom = scrubText(fromBranch, MAX_BRANCH_CHARS);
        const mismatchedWithHead = cleanFrom !== currentHeadBranch;
        return {
          branch: cleanFrom,
          commitSha: logSha ?? historicalSha,
          currentHeadBranch,
          currentHeadCommitSha,
          branchAttribution: "git_reflog",
          mismatchedWithHead,
          ...(knownCheckoutMs > 0 ? { checkoutTimestampMs: knownCheckoutMs } : {}),
          previousBranch: cleanFrom,
          ...(mismatchedWithHead
            ? {
                reason: `Build log timestamp (${logMs}) predates or ties git checkout to "${currentHeadBranch}"; reflog attributes it to branch "${cleanFrom}".`,
              }
            : {}),
        };
      }
      return {
        branch: null,
        commitSha: logSha ?? historicalSha,
        currentHeadBranch,
        currentHeadCommitSha,
        branchAttribution: "historical_mismatch",
        mismatchedWithHead: true,
        ...(knownCheckoutMs > 0 ? { checkoutTimestampMs: knownCheckoutMs } : {}),
        reason: `Build log timestamp (${logMs}) predates or ties git checkout to "${currentHeadBranch}" and original branch could not be determined.`,
      };
    }

    if (latestCheckout?.checkoutTo && latestCheckout.checkoutTo !== currentHeadBranch) {
      return {
        branch: null,
        commitSha: logSha,
        currentHeadBranch,
        currentHeadCommitSha,
        branchAttribution: "historical_mismatch",
        mismatchedWithHead: true,
        ...(knownCheckoutMs > 0 ? { checkoutTimestampMs: knownCheckoutMs } : {}),
        ...(cleanPrevBranch ? { previousBranch: cleanPrevBranch } : {}),
        reason: `Current HEAD "${currentHeadBranch}" does not match latest reflog checkout "${latestCheckout.checkoutTo}".`,
      };
    }

    // Even when reflog checkouts precede logSec, if `.git/HEAD` or the ledger recorded a branch
    // switch at or after `logMs`, refuse to attribute the log to `currentHeadBranch`!
    if (headAtOrAfterLog || callerCheckoutAtOrAfterLog) {
      return {
        branch: null,
        commitSha: logSha,
        currentHeadBranch,
        currentHeadCommitSha,
        branchAttribution: "historical_mismatch",
        mismatchedWithHead: true,
        ...(knownCheckoutMs > 0 ? { checkoutTimestampMs: knownCheckoutMs } : {}),
        ...(cleanPrevBranch ? { previousBranch: cleanPrevBranch } : {}),
        reason: `Build log timestamp (${logMs}) is not strictly newer than active git HEAD / branch-switch timestamp (${knownCheckoutMs}) for "${currentHeadBranch}".`,
      };
    }

    return {
      branch: currentHeadBranch,
      commitSha: logSha ?? currentHeadCommitSha,
      currentHeadBranch,
      currentHeadCommitSha,
      branchAttribution: "current_head",
      mismatchedWithHead: false,
      ...(knownCheckoutMs > 0 ? { checkoutTimestampMs: knownCheckoutMs } : {}),
      ...(cleanPrevBranch ? { previousBranch: cleanPrevBranch } : {}),
    };
  }

  // 3. No reflog checkout entries: if `.git/HEAD` or ledger branch switch occurred AT OR AFTER
  //    `logMs` (`<=` rejects exact timestamp ties!), fail closed and NEVER attribute to current HEAD!
  if (headAtOrAfterLog || callerCheckoutAtOrAfterLog) {
    return {
      branch: null,
      commitSha: logSha,
      currentHeadBranch,
      currentHeadCommitSha,
      branchAttribution: "historical_mismatch",
      mismatchedWithHead: true,
      ...(knownCheckoutMs > 0 ? { checkoutTimestampMs: knownCheckoutMs } : {}),
      reason: `Build log timestamp (${logMs}) is not strictly newer than active git HEAD update (${knownCheckoutMs}) for "${currentHeadBranch}"; original branch is unknown and not attributed to "${currentHeadBranch}".`,
    };
  }

  return {
    branch: currentHeadBranch,
    commitSha: logSha ?? currentHeadCommitSha,
    currentHeadBranch,
    currentHeadCommitSha,
    branchAttribution: "current_head",
    mismatchedWithHead: false,
    ...(knownCheckoutMs > 0 ? { checkoutTimestampMs: knownCheckoutMs } : {}),
  };
}

function sanitizeBuildError(err: ProjectBuildError | null | undefined): ProjectBuildError | null {
  if (!err || typeof err !== "object") return null;
  const file = scrubPath(typeof err.file === "string" ? err.file : "", MAX_ERROR_FILE_CHARS);
  const line =
    typeof err.line === "number" && Number.isFinite(err.line)
      ? Math.max(1, Math.trunc(err.line))
      : 1;
  const column =
    typeof err.column === "number" && Number.isFinite(err.column) && err.column >= 1
      ? Math.trunc(err.column)
      : undefined;
  const code =
    typeof err.code === "string" && err.code.trim()
      ? scrubText(err.code, MAX_ERROR_CODE_CHARS)
      : undefined;
  const message =
    scrubText(typeof err.message === "string" ? err.message : "", MAX_ERROR_MESSAGE_CHARS) ||
    "Build error";
  return {
    file,
    line,
    ...(column !== undefined ? { column } : {}),
    ...(code ? { code } : {}),
    message,
  };
}

function formatErrorFileLine(err: ProjectBuildError | null): string | null {
  if (!err) return null;
  if (!err.file) return err.code ? `[${err.code}]` : null;
  const normalized = err.file.replace(/\\/g, "/");
  return `${normalized}:${err.line}${err.column ? `:${err.column}` : ""}`;
}

function defaultOutcomeFor(
  targetName: string,
  status: ProjectTargetBuildStatus,
  firstError: ProjectBuildError | null,
): string {
  if (status === "succeeded") return `${targetName} build succeeded`;
  if (status === "failed") {
    const loc = formatErrorFileLine(firstError);
    if (loc && firstError?.message) {
      return scrubText(`${targetName} failed at ${loc}: ${firstError.message}`, MAX_OUTCOME_CHARS);
    }
    if (firstError?.message) {
      return scrubText(`${targetName} failed: ${firstError.message}`, MAX_OUTCOME_CHARS);
    }
    return `${targetName} build failed`;
  }
  if (status === "building") return `${targetName} building`;
  if (status === "queued") return `${targetName} queued`;
  if (status === "cancelled") return `${targetName} build cancelled`;
  return `${targetName} status unknown`;
}

function cloneTarget(t: ProjectTargetState): ProjectTargetState {
  return {
    ...t,
    firstError: t.firstError ? { ...t.firstError } : null,
  };
}

function cloneProject(p: WatchedProjectRecord): WatchedProjectRecord {
  const targets: Record<string, ProjectTargetState> = {};
  for (const [k, v] of Object.entries(p.targets)) {
    targets[k] = cloneTarget(v);
  }
  return {
    ...p,
    targets,
  };
}

const RESERVED_TARGET_KEYS = new Set([
  "__proto__",
  "prototype",
  "constructor",
  "tostring",
  "valueof",
  "hasownproperty",
  "isprototypeof",
  "propertyisenumerable",
  "tolocalestring",
  "__definegetter__",
  "__definesetter__",
  "__lookupgetter__",
  "__lookupsetter__",
]);

function sanitizeTargetName(raw: string): string {
  const cleaned = scrubText(raw, MAX_TARGET_NAME_CHARS);
  if (!cleaned || RESERVED_TARGET_KEYS.has(cleaned.toLowerCase())) return "";
  return cleaned;
}

function getOwnTarget(
  targets: Record<string, ProjectTargetState>,
  key: string,
): ProjectTargetState | null {
  return key && Object.hasOwn(targets, key) ? (targets[key] ?? null) : null;
}

function resolveTargetKey(
  targets: Record<string, ProjectTargetState>,
  requestedName: string,
): string {
  const cleaned = sanitizeTargetName(requestedName);
  if (!cleaned) return "";
  const lower = cleaned.toLowerCase();
  for (const key of Object.keys(targets)) {
    if (key.toLowerCase() === lower) return key;
  }
  return cleaned;
}

/** The saved ledger, or null when the whole document is not one she can read. */
function parsePersisted(raw: unknown, nowMs: number): PersistedProjectWatchLedger | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  if (obj["version"] !== 1) return null;

  const projects: WatchedProjectRecord[] = [];
  const seenIds = new Set<string>();
  const seenPaths = new Set<string>();
  if (Array.isArray(obj["projects"])) {
    for (const item of obj["projects"]) {
      if (!item || typeof item !== "object" || Array.isArray(item)) continue;
      const rec = item as Record<string, unknown>;
      const rawPath = typeof rec["canonicalPath"] === "string" ? rec["canonicalPath"] : "";
      if (!rawPath.trim()) continue;
      const { canonicalPath, inferredName } = canonicalizeProjectPath(rawPath);
      if (!canonicalPath) continue;
      const pathNorm = normalizePathForCompare(canonicalPath);
      if (seenPaths.has(pathNorm)) continue;
      const displayName =
        typeof rec["displayName"] === "string" && rec["displayName"].trim()
          ? scrubText(rec["displayName"], MAX_DISPLAY_NAME_CHARS)
          : inferredName;
      const rawId = typeof rec["projectId"] === "string" ? rec["projectId"].trim() : "";
      const projectId =
        rawId && /^[a-zA-Z0-9._-]{4,80}$/.test(rawId) && !seenIds.has(rawId)
          ? rawId
          : deriveProjectId(canonicalPath, displayName);
      if (seenIds.has(projectId)) continue;
      seenIds.add(projectId);
      seenPaths.add(pathNorm);

      const targets: Record<string, ProjectTargetState> = {};
      if (rec["targets"] && typeof rec["targets"] === "object" && !Array.isArray(rec["targets"])) {
        const entries = Object.entries(rec["targets"] as Record<string, unknown>).slice(
          0,
          MAX_TARGETS_PER_PROJECT,
        );
        for (const [rawKey, rawVal] of entries) {
          const targetKey = sanitizeTargetName(rawKey);
          if (!targetKey || !rawVal || typeof rawVal !== "object" || Array.isArray(rawVal)) continue;
          const tObj = rawVal as Record<string, unknown>;
          const statusCandidate = tObj["status"] as ProjectTargetBuildStatus;
          const status: ProjectTargetBuildStatus = VALID_STATUSES.has(statusCandidate)
            ? statusCandidate
            : "unknown";
          const buildRevision =
            typeof tObj["buildRevision"] === "number" &&
            Number.isFinite(tObj["buildRevision"]) &&
            tObj["buildRevision"] >= 0
              ? Math.trunc(tObj["buildRevision"])
              : 0;
          const logTimestampMs =
            typeof tObj["logTimestampMs"] === "number" && Number.isFinite(tObj["logTimestampMs"])
              ? Math.trunc(tObj["logTimestampMs"])
              : 0;
          const firstError = sanitizeBuildError(tObj["firstError"] as ProjectBuildError | null);
          const alertId =
            typeof tObj["alertId"] === "string" && tObj["alertId"].trim()
              ? scrubText(tObj["alertId"], 120)
              : null;
          const alertRetired = tObj["alertRetired"] === true;
          const outcome =
            typeof tObj["outcome"] === "string" && tObj["outcome"].trim()
              ? scrubText(tObj["outcome"], MAX_OUTCOME_CHARS)
              : defaultOutcomeFor(targetKey, status, firstError);
          const updatedAtMs =
            typeof tObj["updatedAtMs"] === "number" && Number.isFinite(tObj["updatedAtMs"])
              ? Math.trunc(tObj["updatedAtMs"])
              : nowMs;
          const retiredAtMs =
            typeof tObj["retiredAtMs"] === "number" && Number.isFinite(tObj["retiredAtMs"])
              ? Math.trunc(tObj["retiredAtMs"])
              : null;
          const lastRetiredAlertId =
            typeof tObj["lastRetiredAlertId"] === "string" && tObj["lastRetiredAlertId"].trim()
              ? scrubText(tObj["lastRetiredAlertId"], 120)
              : null;
          const lastRetiredRevision =
            typeof tObj["lastRetiredRevision"] === "number" &&
            Number.isFinite(tObj["lastRetiredRevision"])
              ? Math.trunc(tObj["lastRetiredRevision"])
              : undefined;
          const lastRetiredTimestampMs =
            typeof tObj["lastRetiredTimestampMs"] === "number" &&
            Number.isFinite(tObj["lastRetiredTimestampMs"])
              ? Math.trunc(tObj["lastRetiredTimestampMs"])
              : undefined;

          const rawAttr = tObj["branchAttribution"] as BuildBranchAttribution | undefined;
          const branchAttribution =
            rawAttr && VALID_BRANCH_ATTRIBUTIONS.has(rawAttr) ? rawAttr : undefined;
          const rawDeliveryStatus = tObj["notificationDeliveryStatus"] as
            | BuildNotificationDeliveryStatus
            | undefined;
          const notificationDeliveryStatus =
            rawDeliveryStatus && VALID_DELIVERY_STATUSES.has(rawDeliveryStatus)
              ? rawDeliveryStatus
              : undefined;
          const notificationDelivered =
            typeof tObj["notificationDelivered"] === "boolean"
              ? notificationDeliveryStatus === "delivered" && tObj["notificationDelivered"]
              : undefined;
          const notificationDeliveryReason =
            typeof tObj["notificationDeliveryReason"] === "string" &&
            tObj["notificationDeliveryReason"].trim()
              ? scrubText(tObj["notificationDeliveryReason"], MAX_OUTCOME_CHARS)
              : undefined;

          targets[targetKey] = {
            status,
            buildRevision,
            logTimestampMs,
            firstError,
            alertId,
            alertRetired,
            outcome,
            updatedAtMs,
            ...(retiredAtMs !== null ? { retiredAtMs } : {}),
            ...(lastRetiredAlertId !== null ? { lastRetiredAlertId } : {}),
            ...(lastRetiredRevision !== undefined ? { lastRetiredRevision } : {}),
            ...(lastRetiredTimestampMs !== undefined ? { lastRetiredTimestampMs } : {}),
            ...(tObj["heldDuringGame"] === true ? { heldDuringGame: true } : {}),
            ...(branchAttribution ? { branchAttribution } : {}),
            ...(notificationDeliveryStatus ? { notificationDeliveryStatus } : {}),
            ...(notificationDelivered !== undefined ? { notificationDelivered } : {}),
            ...(notificationDeliveryReason ? { notificationDeliveryReason } : {}),
          };
        }
      }

      const selectedTarget =
        typeof rec["selectedTarget"] === "string" && rec["selectedTarget"].trim()
          ? sanitizeTargetName(rec["selectedTarget"])
          : null;

      const branchSwitchedAtMs =
        typeof rec["branchSwitchedAtMs"] === "number" &&
        Number.isFinite(rec["branchSwitchedAtMs"]) &&
        rec["branchSwitchedAtMs"] > 0
          ? Math.trunc(rec["branchSwitchedAtMs"])
          : undefined;
      const previousBranch =
        typeof rec["previousBranch"] === "string" && rec["previousBranch"].trim()
          ? scrubText(rec["previousBranch"], MAX_BRANCH_CHARS)
          : undefined;

      projects.push({
        projectId,
        displayName,
        canonicalPath,
        branch: typeof rec["branch"] === "string" ? scrubText(rec["branch"], MAX_BRANCH_CHARS) : "",
        commitSha:
          typeof rec["commitSha"] === "string" ? scrubCommitSha(rec["commitSha"]) : "",
        ...(branchSwitchedAtMs !== undefined ? { branchSwitchedAtMs } : {}),
        ...(previousBranch ? { previousBranch } : {}),
        selectedTarget,
        targets,
        quietDuringGame: rec["quietDuringGame"] !== false,
        userNotes:
          typeof rec["userNotes"] === "string"
            ? scrubText(rec["userNotes"], MAX_USER_NOTES_CHARS)
            : "",
        updatedAtMs:
          typeof rec["updatedAtMs"] === "number" && Number.isFinite(rec["updatedAtMs"])
            ? Math.trunc(rec["updatedAtMs"])
            : nowMs,
      });
      if (projects.length >= MAX_WATCHED_PROJECTS) break;
    }
  }

  const retiredAlertIds: string[] = [];
  if (Array.isArray(obj["retiredAlertIds"])) {
    for (const id of obj["retiredAlertIds"]) {
      if (typeof id === "string" && id.trim()) {
        retiredAlertIds.push(scrubText(id, 120));
      }
    }
  }
  const selectedProjectIdRaw =
    typeof obj["selectedProjectId"] === "string" ? obj["selectedProjectId"].trim() : null;
  const selectedProjectId =
    selectedProjectIdRaw && projects.some((p) => p.projectId === selectedProjectIdRaw)
      ? selectedProjectIdRaw
      : (projects[0]?.projectId ?? null);

  return {
    version: 1,
    selectedProjectId,
    projects,
    retiredAlertIds: [...new Set(retiredAlertIds)].slice(-MAX_RETIRED_ALERT_IDS),
    retiredAlertsTotal:
      typeof obj["retiredAlertsTotal"] === "number" &&
      Number.isFinite(obj["retiredAlertsTotal"]) &&
      obj["retiredAlertsTotal"] >= 0
        ? Math.trunc(obj["retiredAlertsTotal"])
        : retiredAlertIds.length,
    duplicateRetirementsSuppressed:
      typeof obj["duplicateRetirementsSuppressed"] === "number" &&
      Number.isFinite(obj["duplicateRetirementsSuppressed"]) &&
      obj["duplicateRetirementsSuppressed"] >= 0
        ? Math.trunc(obj["duplicateRetirementsSuppressed"])
        : 0,
    updatedAtMs:
      typeof obj["updatedAtMs"] === "number" && Number.isFinite(obj["updatedAtMs"])
        ? Math.trunc(obj["updatedAtMs"])
        : nowMs,
  };
}

export class ProjectWatchLedger {
  private readonly doc: SealedDocument;
  private readonly nowFn: () => number;
  private readonly isLockedFn: () => boolean;
  private readonly projects = new Map<string, WatchedProjectRecord>();
  private readonly retiredAlertIds = new Set<string>();
  private selectedProjectId: string | null = null;
  private gameModeActive = false;
  private retiredAlertsTotal = 0;
  private duplicateRetirementsSuppressed = 0;
  private loaded = false;
  private dirty = false;
  private writeChain: Promise<void> = Promise.resolve();

  constructor(plainFile: string, options: ProjectWatchLedgerOptions = {}) {
    this.nowFn = options.now ?? (() => Date.now());
    this.isLockedFn = options.isLocked ?? (() => false);
    this.doc = new SealedDocument(
      plainFile,
      options.encryptedStore ?? null,
      PROJECT_WATCH_LEDGER_SEALED_FILE,
    );
  }

  get sealed(): boolean {
    return this.doc.sealed;
  }

  isLocked(): boolean {
    return this.isLockedFn();
  }

  isGameModeActive(): boolean {
    return this.gameModeActive;
  }

  setGameModeActive(active: boolean): void {
    this.gameModeActive = Boolean(active);
  }

  /**
   * Loads persisted sealed ledger state if it already exists on disk.
   * Performs ZERO disk writes on cold boot (`CLM-60`) when no ledger file exists yet.
   */
  async load(): Promise<ProjectWatchListSnapshot> {
    if (this.isLockedFn()) {
      return this.list();
    }
    const raw = await this.doc.read();
    this.projects.clear();
    this.retiredAlertIds.clear();
    if (raw !== null) {
      let parsed: PersistedProjectWatchLedger | null;
      try {
        parsed = parsePersisted(JSON.parse(raw), this.nowFn());
      } catch {
        parsed = null;
      }
      if (parsed) {
        for (const proj of parsed.projects) {
          this.projects.set(proj.projectId, proj);
        }
        for (const id of parsed.retiredAlertIds) {
          this.retiredAlertIds.add(id);
        }
        this.selectedProjectId = parsed.selectedProjectId;
        this.retiredAlertsTotal = parsed.retiredAlertsTotal;
        this.duplicateRetirementsSuppressed = parsed.duplicateRetirementsSuppressed;
      } else {
        // It opened but is not a ledger she can read (damaged, or written by a newer
        // version): she starts with nothing watched, and the next save keeps his copy aside.
        this.doc.keepAsideOnNextWrite();
        this.selectedProjectId = null;
        this.retiredAlertsTotal = 0;
        this.duplicateRetirementsSuppressed = 0;
      }
    } else {
      this.selectedProjectId = null;
      this.retiredAlertsTotal = 0;
      this.duplicateRetirementsSuppressed = 0;
    }
    this.loaded = true;
    this.dirty = false;
    return this.list();
  }

  /** Lazily loads persisted state once unlocked if `load()` was skipped during locked boot. */
  async ensureLoaded(): Promise<void> {
    if (!this.loaded && !this.isLockedFn()) {
      await this.load().catch(() => undefined);
    }
  }

  /**
   * Synchronous acceptance pre-check for build events (used by synchronous watchers like
   * `UniversalBuildWatcher.recordExitResult` before raising alerts).
   */
  checkBuildAcceptanceSync(input: {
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
  }): {
    accepted: boolean;
    reason?: ProjectWatchRejectReason;
    heldQuietInGame: boolean;
  } {
    if (this.isLockedFn()) {
      return { accepted: false, reason: "vault_locked", heldQuietInGame: false };
    }
    if (input.historicalBranchMismatch === true || input.branchAttribution === "historical_mismatch") {
      return { accepted: false, reason: "branch_mismatch", heldQuietInGame: false };
    }
    const cleanTargetRaw = sanitizeTargetName(input.targetName ?? "");
    if (!cleanTargetRaw) {
      return { accepted: false, reason: "invalid_target", heldQuietInGame: false };
    }
    const resolved = this.resolveExistingOrAmbiguous(input);
    if (resolved.status === "ambiguous") {
      return { accepted: false, reason: "ambiguous_project", heldQuietInGame: false };
    }
    if (resolved.status === "mismatch") {
      return { accepted: false, reason: "project_path_mismatch", heldQuietInGame: false };
    }
    const project = resolved.status === "found" ? resolved.project : null;
    const heldQuietInGame = this.gameModeActive && (project ? project.quietDuringGame : true);
    if (!project) {
      return { accepted: true, heldQuietInGame };
    }
    const targetKey = resolveTargetKey(project.targets, cleanTargetRaw);
    const existing = getOwnTarget(project.targets, targetKey);
    const incomingBranch =
      input.branch !== undefined ? scrubText(input.branch, MAX_BRANCH_CHARS) : undefined;
    if (project.branch && incomingBranch !== undefined && incomingBranch !== project.branch) {
      return { accepted: false, reason: "branch_mismatch", heldQuietInGame };
    }
    const incomingAlertId =
      typeof input.alertId === "string" && input.alertId.trim()
        ? scrubText(input.alertId, 120)
        : undefined;
    if (incomingAlertId && this.retiredAlertIds.has(incomingAlertId)) {
      return {
        accepted: false,
        reason:
          input.status === "failed" ? "retired_alert_resurrection_blocked" : "alert_already_retired",
        heldQuietInGame,
      };
    }
    const incomingRevision =
      typeof input.buildRevision === "number" &&
      Number.isFinite(input.buildRevision) &&
      input.buildRevision >= 0
        ? Math.trunc(input.buildRevision)
        : undefined;
    const incomingTs =
      typeof input.logTimestampMs === "number" && Number.isFinite(input.logTimestampMs)
        ? Math.trunc(input.logTimestampMs)
        : this.nowFn();
    // Strict branch-switch causality (`<=` rejects exact ties!): a log without explicit/log-metadata
    // provenance for the new branch MUST be strictly newer than the recorded branch switch OR live
    // `.git/HEAD` / `.git/logs/HEAD` checkout timestamp!
    const hasExplicitBranchProof =
      input.branchAttribution === "explicit" ||
      input.branchAttribution === "log_metadata" ||
      (incomingBranch !== undefined && input.branchAttribution === undefined);
    if (!hasExplicitBranchProof) {
      const liveGitCheckoutMs = project.canonicalPath
        ? readGitHeadContextSync(project.canonicalPath).checkoutTimestampMs
        : undefined;
      const effectiveCheckoutMs = Math.max(
        project.branchSwitchedAtMs ?? 0,
        liveGitCheckoutMs ?? 0,
      );
      if (effectiveCheckoutMs > 0 && incomingTs <= effectiveCheckoutMs) {
        return { accepted: false, reason: "branch_mismatch", heldQuietInGame };
      }
    }
    if (existing) {
      if (incomingRevision !== undefined && incomingRevision < existing.buildRevision) {
        return { accepted: false, reason: "stale_build_revision", heldQuietInGame };
      }
      if (
        incomingRevision !== undefined &&
        existing.lastRetiredRevision !== undefined &&
        incomingRevision < existing.lastRetiredRevision
      ) {
        return { accepted: false, reason: "stale_build_revision", heldQuietInGame };
      }
      if (
        incomingRevision !== undefined &&
        existing.lastRetiredRevision !== undefined &&
        incomingRevision === existing.lastRetiredRevision &&
        input.status === "failed"
      ) {
        return { accepted: false, reason: "retired_alert_resurrection_blocked", heldQuietInGame };
      }
      if (incomingTs < existing.logTimestampMs) {
        return { accepted: false, reason: "stale_log_timestamp", heldQuietInGame };
      }
      if (
        existing.lastRetiredTimestampMs !== undefined &&
        incomingTs < existing.lastRetiredTimestampMs
      ) {
        return { accepted: false, reason: "stale_log_timestamp", heldQuietInGame };
      }
      // Strict monotonic guard: a failure without a strictly newer timestamp/revision NEVER reopens a succeeded build!
      if (existing.status === "succeeded" && input.status === "failed") {
        if (incomingRevision !== undefined && incomingRevision <= existing.buildRevision) {
          return { accepted: false, reason: "stale_build_revision", heldQuietInGame };
        }
        if (incomingTs <= existing.logTimestampMs) {
          return { accepted: false, reason: "stale_log_timestamp", heldQuietInGame };
        }
      }
      if (incomingRevision === existing.buildRevision) {
        if (existing.status === "succeeded" && input.status === "failed") {
          return { accepted: false, reason: "stale_build_revision", heldQuietInGame };
        }
        if (existing.status === input.status && incomingTs <= existing.logTimestampMs) {
          return { accepted: false, reason: "duplicate_build_event", heldQuietInGame };
        }
      }
    }
    return { accepted: true, heldQuietInGame };
  }

  /** Returns the recorded branch-switch / checkout timestamp (ms) for a tracked project when known. */
  getBranchCheckoutTimestampMs(input: {
    projectId?: string;
    canonicalPath?: string;
    displayName?: string;
  }): number | undefined {
    if (this.isLockedFn()) return undefined;
    const resolved = this.resolveExistingOrAmbiguous(input);
    if (resolved.status !== "found") return undefined;
    const liveGitCheckoutMs = resolved.project.canonicalPath
      ? readGitHeadContextSync(resolved.project.canonicalPath).checkoutTimestampMs
      : undefined;
    const combined = Math.max(
      resolved.project.branchSwitchedAtMs ?? 0,
      liveGitCheckoutMs ?? 0,
    );
    return combined > 0 ? combined : undefined;
  }

  /**
   * Returns all currently unresolved failing targets for a project, optionally excluding one
   * target (e.g., excluding `"Editor"` when checking whether `"Server"` is still broken).
   */
  getUnresolvedSiblingFailures(input: {
    projectId?: string;
    canonicalPath?: string;
    displayName?: string;
    excludeTargetName?: string;
    branch?: string;
  }): ProjectWatchUnresolvedFailure[] {
    if (this.isLockedFn()) return [];
    const resolved = this.resolveExistingOrAmbiguous(input);
    if (resolved.status !== "found") return [];
    const proj = resolved.project;
    if (input.branch && proj.branch && scrubText(input.branch, MAX_BRANCH_CHARS) !== proj.branch) {
      return [];
    }
    const excludedLower = input.excludeTargetName?.trim().toLowerCase() ?? "";
    const out: ProjectWatchUnresolvedFailure[] = [];
    for (const [targetName, target] of Object.entries(proj.targets)) {
      if (excludedLower && targetName.toLowerCase() === excludedLower) continue;
      if (target.status === "failed" && !target.alertRetired) {
        out.push({
          projectId: proj.projectId,
          displayName: proj.displayName,
          canonicalPath: proj.canonicalPath,
          branch: proj.branch,
          commitSha: proj.commitSha,
          targetName,
          buildRevision: target.buildRevision,
          logTimestampMs: target.logTimestampMs,
          firstError: target.firstError ? { ...target.firstError } : null,
          fileLine: formatErrorFileLine(target.firstError),
          alertId: target.alertId,
          outcome: target.outcome,
          heldDuringGame: target.heldDuringGame === true,
          updatedAtMs: target.updatedAtMs,
        });
      }
    }
    return out;
  }

  /**
   * Records honest notification delivery status for a tracked target (`"delivered"`, `"rejected"`,
   * `"suppressed"`, or `"not_attempted"`). Strictly refuses to record `"delivered"` when
   * `delivered === false` or the status is rejected/suppressed.
   */
  async recordNotificationDelivery(input: {
    projectId?: string;
    canonicalPath?: string;
    displayName?: string;
    targetName: string;
    status: BuildNotificationDeliveryStatus;
    delivered: boolean;
    reason?: string;
  }): Promise<{
    ok: boolean;
    notificationDeliveryStatus: BuildNotificationDeliveryStatus;
    delivered: boolean;
    reason?: string;
  }> {
    // Enforce honesty invariant even if a caller passes contradictory fields.
    const honestStatus: BuildNotificationDeliveryStatus =
      input.status === "suppressed"
        ? "suppressed"
        : input.status === "not_attempted"
          ? "not_attempted"
          : input.status === "rejected" || input.delivered !== true
            ? "rejected"
            : "delivered";
    const honestDelivered = honestStatus === "delivered" && input.delivered === true;
    const cleanReason = input.reason ? scrubText(input.reason, MAX_OUTCOME_CHARS) : undefined;
    if (this.isLockedFn()) {
      return {
        ok: false,
        notificationDeliveryStatus: honestStatus,
        delivered: honestDelivered,
        reason: "vault_locked",
      };
    }
    if (!this.loaded) {
      await this.load().catch(() => undefined);
    }
    const resolved = this.resolveExistingOrAmbiguous(input);
    if (resolved.status !== "found") {
      return {
        ok: false,
        notificationDeliveryStatus: honestStatus,
        delivered: honestDelivered,
        reason: "project_not_found",
      };
    }
    const targetKey = resolveTargetKey(resolved.project.targets, input.targetName);
    const target = targetKey ? getOwnTarget(resolved.project.targets, targetKey) : null;
    if (!target) {
      return {
        ok: false,
        notificationDeliveryStatus: honestStatus,
        delivered: honestDelivered,
        reason: "target_not_found",
      };
    }
    target.notificationDeliveryStatus = honestStatus;
    target.notificationDelivered = honestDelivered;
    if (cleanReason) {
      target.notificationDeliveryReason = cleanReason;
    } else {
      delete target.notificationDeliveryReason;
    }
    target.updatedAtMs = this.nowFn();
    resolved.project.updatedAtMs = target.updatedAtMs;
    await this.persist();
    return {
      ok: true,
      notificationDeliveryStatus: honestStatus,
      delivered: honestDelivered,
      ...(cleanReason ? { reason: cleanReason } : {}),
    };
  }

  async flush(): Promise<void> {
    await this.writeChain.catch(() => undefined);
  }

  private assertUnlocked(): void {
    if (this.isLockedFn()) {
      throw new Error("Project watch ledger is locked; unlock encrypted storage before modifying.");
    }
  }

  private rememberRetiredAlert(alertId: string): void {
    this.retiredAlertIds.add(alertId);
    while (this.retiredAlertIds.size > MAX_RETIRED_ALERT_IDS) {
      const oldest = this.retiredAlertIds.values().next().value;
      if (!oldest) break;
      this.retiredAlertIds.delete(oldest);
    }
  }

  private snapshotForDisk(): PersistedProjectWatchLedger {
    return {
      version: 1,
      selectedProjectId: this.selectedProjectId,
      projects: [...this.projects.values()].map(cloneProject),
      retiredAlertIds: [...this.retiredAlertIds],
      retiredAlertsTotal: this.retiredAlertsTotal,
      duplicateRetirementsSuppressed: this.duplicateRetirementsSuppressed,
      updatedAtMs: this.nowFn(),
    };
  }

  private persist(): Promise<void> {
    this.assertUnlocked();
    this.dirty = true;
    const payload = `${JSON.stringify(this.snapshotForDisk(), null, 2)}\n`;
    this.writeChain = this.writeChain
      .catch(() => undefined)
      .then(() => this.doc.write(payload))
      .then(() => {
        this.dirty = false;
      });
    return this.writeChain;
  }

  private findByCanonicalPath(canonicalPath: string): WatchedProjectRecord | null {
    const targetNorm = normalizePathForCompare(canonicalPath);
    for (const proj of this.projects.values()) {
      if (normalizePathForCompare(proj.canonicalPath) === targetNorm) {
        return proj;
      }
    }
    return null;
  }

  private evictIfAtCap(): void {
    while (this.projects.size >= MAX_WATCHED_PROJECTS) {
      let evictKey: string | undefined;
      let oldestMs = Number.MAX_SAFE_INTEGER;
      for (const [id, proj] of this.projects) {
        if (id === this.selectedProjectId) continue;
        if (proj.updatedAtMs < oldestMs) {
          oldestMs = proj.updatedAtMs;
          evictKey = id;
        }
      }
      if (!evictKey) {
        evictKey = this.projects.keys().next().value;
      }
      if (!evictKey) break;
      this.projects.delete(evictKey);
    }
  }

  private resolveExistingOrAmbiguous(input: {
    projectId?: string;
    canonicalPath?: string;
    displayName?: string;
  }):
    | { status: "found"; project: WatchedProjectRecord }
    | { status: "not_found"; canonicalPath?: string; inferredName?: string }
    | { status: "ambiguous"; candidates: ProjectAmbiguousCandidate[] }
    | { status: "mismatch" } {
    const reqId = input.projectId?.trim() || undefined;
    const canon = input.canonicalPath?.trim()
      ? canonicalizeProjectPath(input.canonicalPath)
      : null;

    if (reqId) {
      const byId = this.projects.get(reqId) ?? null;
      if (byId) {
        if (
          canon?.canonicalPath &&
          normalizePathForCompare(byId.canonicalPath) !==
            normalizePathForCompare(canon.canonicalPath)
        ) {
          return { status: "mismatch" };
        }
        return { status: "found", project: byId };
      }
      if (canon?.canonicalPath) {
        const byPath = this.findByCanonicalPath(canon.canonicalPath);
        if (byPath) {
          if (byPath.projectId !== reqId) return { status: "mismatch" };
          return { status: "found", project: byPath };
        }
        return {
          status: "not_found",
          canonicalPath: canon.canonicalPath,
          inferredName: canon.inferredName,
        };
      }
      return { status: "not_found" };
    }

    if (canon?.canonicalPath) {
      const byPath = this.findByCanonicalPath(canon.canonicalPath);
      if (byPath) return { status: "found", project: byPath };
      return {
        status: "not_found",
        canonicalPath: canon.canonicalPath,
        inferredName: canon.inferredName,
      };
    }

    const reqName = input.displayName?.trim();
    if (reqName) {
      const lower = reqName.toLowerCase();
      const matches = [...this.projects.values()].filter(
        (p) => p.displayName.toLowerCase() === lower,
      );
      if (matches.length === 1 && matches[0]) {
        return { status: "found", project: matches[0] };
      }
      if (matches.length > 1) {
        return {
          status: "ambiguous",
          candidates: matches.map((p) => ({
            projectId: p.projectId,
            displayName: p.displayName,
            canonicalPath: p.canonicalPath,
            branch: p.branch,
          })),
        };
      }
      return { status: "not_found" };
    }

    return { status: "not_found" };
  }

  /** Lists all tracked projects, active selection, and ledger telemetry (zero disk writes; fail-closed when locked). */
  list(): ProjectWatchListSnapshot {
    if (this.isLockedFn()) {
      return {
        projects: [],
        selectedProjectId: null,
        gameModeActive: this.gameModeActive,
        stats: {
          totalProjects: 0,
          unresolvedFailures: 0,
          heldDuringGame: 0,
          retiredAlertsTotal: 0,
          duplicateRetirementsSuppressed: 0,
        },
      };
    }
    const projects = [...this.projects.values()]
      .sort((a, b) => b.updatedAtMs - a.updatedAtMs || a.projectId.localeCompare(b.projectId))
      .map(cloneProject);
    let unresolvedFailures = 0;
    let heldDuringGame = 0;
    for (const proj of projects) {
      for (const target of Object.values(proj.targets)) {
        if (target.status === "failed" && !target.alertRetired) {
          unresolvedFailures += 1;
          if (target.heldDuringGame) heldDuringGame += 1;
        }
      }
    }
    return {
      projects,
      selectedProjectId: this.selectedProjectId,
      gameModeActive: this.gameModeActive,
      stats: {
        totalProjects: projects.length,
        unresolvedFailures,
        heldDuringGame,
        retiredAlertsTotal: this.retiredAlertsTotal,
        duplicateRetirementsSuppressed: this.duplicateRetirementsSuppressed,
      },
    };
  }

  getProject(projectId: string): WatchedProjectRecord | null {
    if (this.isLockedFn()) return null;
    const found = this.projects.get(projectId);
    return found ? cloneProject(found) : null;
  }

  getSelectedProject(): WatchedProjectRecord | null {
    if (this.isLockedFn()) return null;
    if (!this.selectedProjectId) return null;
    return this.getProject(this.selectedProjectId);
  }

  isDirty(): boolean {
    return this.dirty;
  }

  /**
   * Registers or selects a watched project by canonical path or `projectId`.
   * Rejects ambiguous `displayName`-only lookups when two same-named projects are tracked.
   */
  async selectProject(input: ProjectWatchSelectInput): Promise<ProjectWatchSelectResult> {
    if (this.isLockedFn()) {
      return {
        ok: false,
        project: null,
        selectedProjectId: this.selectedProjectId,
        reason: "vault_locked",
      };
    }
    if (!this.loaded) {
      await this.load().catch(() => undefined);
    }

    const resolved = this.resolveExistingOrAmbiguous(input);
    if (resolved.status === "ambiguous") {
      return {
        ok: false,
        project: null,
        selectedProjectId: this.selectedProjectId,
        reason: "ambiguous_project",
        candidates: resolved.candidates,
      };
    }
    if (resolved.status === "mismatch") {
      return {
        ok: false,
        project: null,
        selectedProjectId: this.selectedProjectId,
        reason: "project_path_mismatch",
      };
    }

    const now = this.nowFn();
    let project: WatchedProjectRecord;
    let created = false;
    let branchSwitched = false;
    let previousBranch: string | undefined;

    if (resolved.status === "found") {
      project = resolved.project;
      if (input.displayName !== undefined && input.displayName.trim()) {
        project.displayName = scrubText(input.displayName, MAX_DISPLAY_NAME_CHARS) || project.displayName;
      }
      if (input.branch !== undefined) {
        const nextBranch = scrubText(input.branch, MAX_BRANCH_CHARS);
        if (nextBranch && project.branch && nextBranch !== project.branch) {
          branchSwitched = true;
          previousBranch = project.branch;
          project.previousBranch = previousBranch;
          const liveGit = project.canonicalPath
            ? readGitHeadContextSync(project.canonicalPath)
            : {};
          project.branchSwitchedAtMs =
            input.branchSwitchedAtMs !== undefined && Number.isFinite(input.branchSwitchedAtMs)
              ? Math.trunc(input.branchSwitchedAtMs)
              : liveGit.branch === nextBranch && liveGit.checkoutTimestampMs !== undefined
                ? liveGit.checkoutTimestampMs
                : now;
        }
        project.branch = nextBranch;
      }
      if (input.commitSha !== undefined) {
        project.commitSha = scrubCommitSha(input.commitSha);
      }
      if (input.selectedTarget !== undefined) {
        project.selectedTarget =
          input.selectedTarget === null
            ? null
            : resolveTargetKey(project.targets, input.selectedTarget) || null;
      }
      if (input.quietDuringGame !== undefined) {
        project.quietDuringGame = Boolean(input.quietDuringGame);
      }
      if (input.userNotes !== undefined) {
        project.userNotes = scrubText(input.userNotes, MAX_USER_NOTES_CHARS);
      }
      project.updatedAtMs = now;
    } else {
      if (!resolved.canonicalPath) {
        return {
          ok: false,
          project: null,
          selectedProjectId: this.selectedProjectId,
          reason: input.projectId || input.displayName ? "project_not_found" : "missing_project_identity",
        };
      }
      this.evictIfAtCap();
      const displayName =
        input.displayName?.trim()
          ? scrubText(input.displayName, MAX_DISPLAY_NAME_CHARS)
          : resolved.inferredName || basename(resolved.canonicalPath) || "Project";
      const customId =
        input.projectId?.trim() && /^[a-zA-Z0-9._-]{4,80}$/.test(input.projectId.trim())
          ? input.projectId.trim()
          : null;
      const projectId =
        customId && !this.projects.has(customId)
          ? customId
          : deriveProjectId(resolved.canonicalPath, displayName);
      const gitHead = readGitHeadContextSync(resolved.canonicalPath);
      const branch =
        input.branch !== undefined
          ? scrubText(input.branch, MAX_BRANCH_CHARS)
          : (gitHead.branch ?? "");
      const commitSha =
        input.commitSha !== undefined
          ? scrubCommitSha(input.commitSha)
          : (gitHead.commitSha ?? "");
      const initialCheckoutMs =
        input.branchSwitchedAtMs !== undefined && Number.isFinite(input.branchSwitchedAtMs)
          ? Math.trunc(input.branchSwitchedAtMs)
          : gitHead.checkoutTimestampMs;

      project = {
        projectId,
        displayName,
        canonicalPath: resolved.canonicalPath,
        branch,
        commitSha,
        ...(initialCheckoutMs !== undefined ? { branchSwitchedAtMs: initialCheckoutMs } : {}),
        ...(gitHead.previousBranch ? { previousBranch: gitHead.previousBranch } : {}),
        selectedTarget:
          input.selectedTarget !== undefined && input.selectedTarget !== null
            ? sanitizeTargetName(input.selectedTarget) || null
            : null,
        targets: {},
        quietDuringGame: input.quietDuringGame !== false,
        userNotes: input.userNotes ? scrubText(input.userNotes, MAX_USER_NOTES_CHARS) : "",
        updatedAtMs: now,
      };
      this.projects.set(projectId, project);
      created = true;
    }

    this.selectedProjectId = project.projectId;
    await this.persist();
    return {
      ok: true,
      project: cloneProject(project),
      selectedProjectId: this.selectedProjectId,
      created,
      ...(branchSwitched ? { branchSwitched: true, previousBranch } : {}),
    };
  }

  /**
   * Records an incoming build event for a single `(project, targetName)`.
   * Enforces canonical-path disambiguation, per-target independence, active-branch validation,
   * monotonic `buildRevision` & `logTimestampMs`, retired-alert anti-resurrection, single verified
   * retirement, and protected Game Mode quiet hold.
   */
  async recordBuild(input: ProjectWatchRecordBuildInput): Promise<ProjectWatchRecordBuildResult> {
    const emptyReject = (
      reason: ProjectWatchRejectReason,
      extra: Partial<ProjectWatchRecordBuildResult> = {},
    ): ProjectWatchRecordBuildResult => ({
      accepted: false,
      reason,
      project: extra.project ?? null,
      targetName: extra.targetName ?? null,
      target: extra.target ?? null,
      announcementAction: "silent",
      heldDuringGame: false,
      alertId: extra.alertId ?? null,
      retiredAlertId: null,
      retiredNow: false,
      alreadyRetired: extra.alreadyRetired ?? false,
      duplicate: extra.duplicate ?? false,
      duplicateRetirementSuppressed: extra.duplicateRetirementSuppressed ?? false,
      duplicateOperations: 0,
      notificationDeliveryStatus: "suppressed",
      delivered: false,
      ...(extra.candidates ? { candidates: extra.candidates } : {}),
    });

    if (this.isLockedFn()) {
      return emptyReject("vault_locked");
    }
    if (input.historicalBranchMismatch === true || input.branchAttribution === "historical_mismatch") {
      return emptyReject("branch_mismatch");
    }
    if (!this.loaded) {
      await this.load().catch(() => undefined);
    }

    const cleanTargetRaw = sanitizeTargetName(input.targetName ?? "");
    if (!cleanTargetRaw) {
      return emptyReject("invalid_target");
    }

    const resolved = this.resolveExistingOrAmbiguous(input);
    if (resolved.status === "ambiguous") {
      return emptyReject("ambiguous_project", { candidates: resolved.candidates });
    }
    if (resolved.status === "mismatch") {
      return emptyReject("project_path_mismatch");
    }

    const now = this.nowFn();
    let project: WatchedProjectRecord;
    let createdProject = false;
    if (resolved.status === "found") {
      project = resolved.project;
    } else {
      if (!resolved.canonicalPath) {
        return emptyReject(
          input.projectId || input.displayName ? "project_not_found" : "missing_project_identity",
        );
      }
      this.evictIfAtCap();
      const displayName =
        input.displayName?.trim()
          ? scrubText(input.displayName, MAX_DISPLAY_NAME_CHARS)
          : resolved.inferredName || basename(resolved.canonicalPath) || "Project";
      const customId =
        input.projectId?.trim() && /^[a-zA-Z0-9._-]{4,80}$/.test(input.projectId.trim())
          ? input.projectId.trim()
          : null;
      const projectId =
        customId && !this.projects.has(customId)
          ? customId
          : deriveProjectId(resolved.canonicalPath, displayName);
      const gitHead = readGitHeadContextSync(resolved.canonicalPath);
      project = {
        projectId,
        displayName,
        canonicalPath: resolved.canonicalPath,
        branch:
          input.branch !== undefined
            ? scrubText(input.branch, MAX_BRANCH_CHARS)
            : (gitHead.branch ?? ""),
        commitSha:
          input.commitSha !== undefined
            ? scrubCommitSha(input.commitSha)
            : (gitHead.commitSha ?? ""),
        ...(gitHead.checkoutTimestampMs !== undefined
          ? { branchSwitchedAtMs: gitHead.checkoutTimestampMs }
          : {}),
        ...(gitHead.previousBranch ? { previousBranch: gitHead.previousBranch } : {}),
        selectedTarget: cleanTargetRaw,
        targets: {},
        quietDuringGame: input.quietDuringGame !== false,
        userNotes: "",
        updatedAtMs: now,
      };
      this.projects.set(projectId, project);
      if (!this.selectedProjectId) {
        this.selectedProjectId = projectId;
      }
      createdProject = true;
    }

    const targetKey = resolveTargetKey(project.targets, cleanTargetRaw);
    const existing = getOwnTarget(project.targets, targetKey);

    // 1. Branch validation: once an active branch is set, reject any build log from another branch!
    const incomingBranch =
      input.branch !== undefined ? scrubText(input.branch, MAX_BRANCH_CHARS) : undefined;
    if (project.branch && incomingBranch !== undefined && incomingBranch !== project.branch) {
      return emptyReject("branch_mismatch", {
        project: cloneProject(project),
        targetName: targetKey,
        target: existing ? cloneTarget(existing) : null,
        alertId: existing?.alertId ?? null,
      });
    }

    const incomingAlertId =
      typeof input.alertId === "string" && input.alertId.trim()
        ? scrubText(input.alertId, 120)
        : undefined;
    const status: ProjectTargetBuildStatus = VALID_STATUSES.has(input.status)
      ? input.status
      : "unknown";

    // 2. Retired-alert resurrection guard (survives daemon restarts via persisted `retiredAlertIds`).
    if (incomingAlertId && this.retiredAlertIds.has(incomingAlertId)) {
      if (status === "failed") {
        return emptyReject("retired_alert_resurrection_blocked", {
          project: cloneProject(project),
          targetName: targetKey,
          target: existing ? cloneTarget(existing) : null,
          alertId: existing?.alertId ?? incomingAlertId,
          alreadyRetired: true,
        });
      }
      this.duplicateRetirementsSuppressed += 1;
      await this.persist();
      return emptyReject("alert_already_retired", {
        project: cloneProject(project),
        targetName: targetKey,
        target: existing ? cloneTarget(existing) : null,
        alertId: incomingAlertId,
        alreadyRetired: true,
        duplicate: true,
        duplicateRetirementSuppressed: true,
      });
    }

    // 3. Monotonic buildRevision & logTimestampMs defense (late-arriving old log defense).
    const incomingRevision =
      typeof input.buildRevision === "number" &&
      Number.isFinite(input.buildRevision) &&
      input.buildRevision >= 0
        ? Math.trunc(input.buildRevision)
        : undefined;
    const incomingTs =
      typeof input.logTimestampMs === "number" && Number.isFinite(input.logTimestampMs)
        ? Math.trunc(input.logTimestampMs)
        : now;

    // 3a. Strict branch-switch causality (`<=` rejects exact ties!): a log without explicit/log-metadata
    //     branch provenance MUST be strictly newer than the ledger's recorded branch switch OR live
    //     `.git/HEAD` / `.git/logs/HEAD` checkout timestamp!
    const hasExplicitBranchProof =
      input.branchAttribution === "explicit" ||
      input.branchAttribution === "log_metadata" ||
      (incomingBranch !== undefined && input.branchAttribution === undefined);
    if (!hasExplicitBranchProof) {
      const liveGitCheckoutMs = project.canonicalPath
        ? readGitHeadContextSync(project.canonicalPath).checkoutTimestampMs
        : undefined;
      const effectiveCheckoutMs = Math.max(
        project.branchSwitchedAtMs ?? 0,
        liveGitCheckoutMs ?? 0,
      );
      if (effectiveCheckoutMs > 0 && incomingTs <= effectiveCheckoutMs) {
        return emptyReject("branch_mismatch", {
          project: cloneProject(project),
          targetName: targetKey,
          target: existing ? cloneTarget(existing) : null,
          alertId: existing?.alertId ?? null,
        });
      }
    }

    if (existing) {
      if (incomingRevision !== undefined && incomingRevision < existing.buildRevision) {
        return emptyReject("stale_build_revision", {
          project: cloneProject(project),
          targetName: targetKey,
          target: cloneTarget(existing),
          alertId: existing.alertId,
        });
      }
      if (
        incomingRevision !== undefined &&
        existing.lastRetiredRevision !== undefined &&
        incomingRevision < existing.lastRetiredRevision
      ) {
        return emptyReject("stale_build_revision", {
          project: cloneProject(project),
          targetName: targetKey,
          target: cloneTarget(existing),
          alertId: existing.alertId,
          alreadyRetired: existing.alertRetired,
        });
      }
      if (
        incomingRevision !== undefined &&
        existing.lastRetiredRevision !== undefined &&
        incomingRevision === existing.lastRetiredRevision &&
        status === "failed"
      ) {
        return emptyReject("retired_alert_resurrection_blocked", {
          project: cloneProject(project),
          targetName: targetKey,
          target: cloneTarget(existing),
          alertId: existing.alertId,
          alreadyRetired: true,
        });
      }
      if (incomingTs < existing.logTimestampMs) {
        return emptyReject("stale_log_timestamp", {
          project: cloneProject(project),
          targetName: targetKey,
          target: cloneTarget(existing),
          alertId: existing.alertId,
        });
      }
      if (
        existing.lastRetiredTimestampMs !== undefined &&
        incomingTs < existing.lastRetiredTimestampMs
      ) {
        return emptyReject("stale_log_timestamp", {
          project: cloneProject(project),
          targetName: targetKey,
          target: cloneTarget(existing),
          alertId: existing.alertId,
          alreadyRetired: existing.alertRetired,
        });
      }
      // Strict monotonic guard: a failure without a strictly newer revision/timestamp NEVER reopens a succeeded target!
      if (existing.status === "succeeded" && status === "failed") {
        if (incomingRevision !== undefined && incomingRevision <= existing.buildRevision) {
          return emptyReject("stale_build_revision", {
            project: cloneProject(project),
            targetName: targetKey,
            target: cloneTarget(existing),
            alertId: existing.alertId,
            alreadyRetired: existing.alertRetired,
          });
        }
        if (incomingTs <= existing.logTimestampMs) {
          return emptyReject("stale_log_timestamp", {
            project: cloneProject(project),
            targetName: targetKey,
            target: cloneTarget(existing),
            alertId: existing.alertId,
            alreadyRetired: existing.alertRetired,
          });
        }
      }
    }

    const effectiveRevision =
      incomingRevision !== undefined
        ? incomingRevision
        : existing
          ? existing.buildRevision + (existing.status === status && incomingTs === existing.logTimestampMs ? 0 : 1)
          : 1;

    if (existing && effectiveRevision === existing.buildRevision) {
      if (existing.status === "succeeded" && status === "failed") {
        return emptyReject("stale_build_revision", {
          project: cloneProject(project),
          targetName: targetKey,
          target: cloneTarget(existing),
          alertId: existing.alertId,
          alreadyRetired: existing.alertRetired,
        });
      }
      if (existing.status === status && incomingTs <= existing.logTimestampMs) {
        const suppressedRetirement = status === "succeeded" && existing.alertRetired;
        if (suppressedRetirement) {
          this.duplicateRetirementsSuppressed += 1;
          await this.persist();
        }
        return emptyReject("duplicate_build_event", {
          project: cloneProject(project),
          targetName: targetKey,
          target: cloneTarget(existing),
          alertId: existing.alertId,
          alreadyRetired: existing.alertRetired,
          duplicate: true,
          duplicateRetirementSuppressed: suppressedRetirement,
        });
      }
    }

    // 4. Apply accepted per-target update (never clobbering sibling targets!).
    if (!project.branch && incomingBranch) {
      project.branch = incomingBranch;
    }
    if (input.commitSha !== undefined && input.commitSha.trim()) {
      project.commitSha = scrubCommitSha(input.commitSha);
    }
    if (input.quietDuringGame !== undefined && !createdProject) {
      project.quietDuringGame = Boolean(input.quietDuringGame);
    }
    if (input.selectTarget === true || project.selectedTarget === null) {
      project.selectedTarget = targetKey;
    }

    const quietNow = this.gameModeActive && project.quietDuringGame;
    let firstError = status === "succeeded" ? null : sanitizeBuildError(input.firstError);
    if (status === "failed" && !firstError && existing?.status === "failed" && existing.firstError) {
      firstError = { ...existing.firstError };
    }
    const outcome =
      typeof input.outcome === "string" && input.outcome.trim()
        ? scrubText(input.outcome, MAX_OUTCOME_CHARS)
        : defaultOutcomeFor(targetKey, status, firstError);

    let alertId: string | null = existing?.alertId ?? null;
    let alertRetired = existing?.alertRetired ?? false;
    let retiredAtMs: number | null = existing?.retiredAtMs ?? null;
    let lastRetiredAlertId: string | null = existing?.lastRetiredAlertId ?? null;
    let lastRetiredRevision = existing?.lastRetiredRevision;
    let lastRetiredTimestampMs = existing?.lastRetiredTimestampMs;
    let heldDuringGame = existing?.heldDuringGame ?? false;

    let retiredAlertId: string | null = null;
    let retiredNow = false;
    let alreadyRetired = false;
    let duplicateRetirementSuppressed = false;
    let announcementAction: ProjectWatchAnnouncementAction;

    if (status === "failed") {
      if (incomingAlertId) {
        alertId = incomingAlertId;
      } else if (!existing || existing.status !== "failed" || existing.alertRetired || !existing.alertId) {
        const shortHash = createHash("sha256")
          .update(`${project.projectId}:${targetKey}`, "utf8")
          .digest("hex")
          .slice(0, 8);
        alertId = `pw-${shortHash}-r${effectiveRevision}-${randomBytes(3).toString("hex")}`;
      }
      alertRetired = false;
      retiredAtMs = null;
      if (quietNow) {
        heldDuringGame = true;
        announcementAction = "held_quiet_in_game";
      } else {
        heldDuringGame = false;
        announcementAction = "announce_failure";
      }
    } else if (status === "succeeded") {
      firstError = null;
      heldDuringGame = false;
      if (existing?.alertId && !existing.alertRetired && !this.retiredAlertIds.has(existing.alertId)) {
        // Retire this failing target's alert strictly ONCE!
        retiredAlertId = existing.alertId;
        this.rememberRetiredAlert(retiredAlertId);
        this.retiredAlertsTotal += 1;
        alertId = retiredAlertId;
        alertRetired = true;
        retiredAtMs = now;
        lastRetiredAlertId = retiredAlertId;
        lastRetiredRevision = effectiveRevision;
        lastRetiredTimestampMs = incomingTs;
        retiredNow = true;
        announcementAction = quietNow ? "held_quiet_in_game" : "announce_recovery";
      } else if (existing?.alertId && (existing.alertRetired || this.retiredAlertIds.has(existing.alertId))) {
        alertId = existing.alertId;
        alertRetired = true;
        alreadyRetired = true;
        duplicateRetirementSuppressed = true;
        this.duplicateRetirementsSuppressed += 1;
        announcementAction = quietNow ? "held_quiet_in_game" : "silent";
      } else {
        alertId = null;
        alertRetired = false;
        announcementAction = quietNow ? "held_quiet_in_game" : "silent";
      }
    } else {
      // queued / building / cancelled / unknown
      if (status === "cancelled") {
        heldDuringGame = false;
      }
      announcementAction = "silent";
    }

    // Cap target count per project cleanly without evicting failing targets.
    if (!Object.hasOwn(project.targets, targetKey)) {
      const keys = Object.keys(project.targets);
      if (keys.length >= MAX_TARGETS_PER_PROJECT) {
        const evictable = keys
          .filter((k) => project.targets[k]?.status !== "failed")
          .sort((a, b) => (project.targets[a]?.updatedAtMs ?? 0) - (project.targets[b]?.updatedAtMs ?? 0))[0];
        if (evictable) Reflect.deleteProperty(project.targets, evictable);
      }
    }

    const initialDeliveryStatus: BuildNotificationDeliveryStatus =
      announcementAction === "held_quiet_in_game"
        ? "suppressed"
        : announcementAction === "silent"
          ? "not_attempted"
          : "not_attempted";
    const initialDeliveryReason =
      announcementAction === "held_quiet_in_game"
        ? "Held quietly during protected Game Mode."
        : undefined;

    const nextTarget: ProjectTargetState = {
      status,
      buildRevision: effectiveRevision,
      logTimestampMs: incomingTs,
      firstError,
      alertId,
      alertRetired,
      outcome,
      updatedAtMs: now,
      ...(retiredAtMs !== null ? { retiredAtMs } : {}),
      ...(lastRetiredAlertId !== null ? { lastRetiredAlertId } : {}),
      ...(lastRetiredRevision !== undefined ? { lastRetiredRevision } : {}),
      ...(lastRetiredTimestampMs !== undefined ? { lastRetiredTimestampMs } : {}),
      ...(heldDuringGame ? { heldDuringGame: true } : {}),
      ...(input.branchAttribution ? { branchAttribution: input.branchAttribution } : {}),
      notificationDeliveryStatus: initialDeliveryStatus,
      notificationDelivered: false,
      ...(initialDeliveryReason ? { notificationDeliveryReason: initialDeliveryReason } : {}),
    };

    project.targets[targetKey] = nextTarget;
    project.updatedAtMs = now;
    await this.persist();

    const unresolvedSiblingFailures =
      status === "succeeded"
        ? this.getUnresolvedSiblingFailures({
            projectId: project.projectId,
            excludeTargetName: targetKey,
          })
        : [];
    const allClearSuppressed = status === "succeeded" && unresolvedSiblingFailures.length > 0;

    return {
      accepted: true,
      project: cloneProject(project),
      targetName: targetKey,
      target: cloneTarget(nextTarget),
      announcementAction,
      heldDuringGame,
      alertId: nextTarget.alertId,
      retiredAlertId,
      retiredNow,
      alreadyRetired,
      duplicate: false,
      duplicateRetirementSuppressed,
      duplicateOperations: 0,
      ...(allClearSuppressed ? { allClearSuppressed: true, unresolvedSiblingFailures } : {}),
      notificationDeliveryStatus: initialDeliveryStatus,
      delivered: false,
      ...(initialDeliveryReason ? { notificationDeliveryReason: initialDeliveryReason } : {}),
    };
  }

  /**
   * Lets the user inspect and edit tracked project memory (`displayName`, `branch`, `commitSha`,
   * `selectedTarget`, `quietDuringGame`, `userNotes`, or target outcome/status) at runtime.
   */
  async updateMemory(input: ProjectWatchUpdateMemoryInput): Promise<ProjectWatchUpdateMemoryResult> {
    if (this.isLockedFn()) {
      return { ok: false, project: null, reason: "vault_locked" };
    }
    if (!this.loaded) {
      await this.load().catch(() => undefined);
    }
    const project = this.projects.get(input.projectId.trim());
    if (!project) {
      return { ok: false, project: null, reason: "project_not_found" };
    }

    let branchSwitched = false;
    let previousBranch: string | undefined;

    if (input.displayName !== undefined && input.displayName.trim()) {
      project.displayName = scrubText(input.displayName, MAX_DISPLAY_NAME_CHARS) || project.displayName;
    }
    if (input.branch !== undefined) {
      const nextBranch = scrubText(input.branch, MAX_BRANCH_CHARS);
      if (nextBranch && project.branch && nextBranch !== project.branch) {
        branchSwitched = true;
        previousBranch = project.branch;
        project.previousBranch = previousBranch;
        const liveGit = project.canonicalPath
          ? readGitHeadContextSync(project.canonicalPath)
          : {};
        project.branchSwitchedAtMs =
          input.branchSwitchedAtMs !== undefined && Number.isFinite(input.branchSwitchedAtMs)
            ? Math.trunc(input.branchSwitchedAtMs)
            : liveGit.branch === nextBranch && liveGit.checkoutTimestampMs !== undefined
              ? liveGit.checkoutTimestampMs
              : this.nowFn();
      }
      project.branch = nextBranch;
    }
    if (input.commitSha !== undefined) {
      project.commitSha = scrubCommitSha(input.commitSha);
    }
    if (input.selectedTarget !== undefined) {
      project.selectedTarget =
        input.selectedTarget === null
          ? null
          : resolveTargetKey(project.targets, input.selectedTarget) || null;
    }
    if (input.quietDuringGame !== undefined) {
      project.quietDuringGame = Boolean(input.quietDuringGame);
    }
    if (input.userNotes !== undefined) {
      project.userNotes = scrubText(input.userNotes, MAX_USER_NOTES_CHARS);
    }

    let retiredAlertId: string | null = null;
    let retiredNow = false;
    let updatedTargetName: string | null = null;

    if (input.targetName && input.targetPatch) {
      const key = resolveTargetKey(project.targets, input.targetName);
      if (!key) {
        return { ok: false, project: cloneProject(project), reason: "invalid_target" };
      }
      const target = getOwnTarget(project.targets, key);
      if (!target) {
        return { ok: false, project: cloneProject(project), reason: "target_not_found" };
      }
      updatedTargetName = key;
      if (input.targetPatch.outcome !== undefined) {
        target.outcome = scrubText(input.targetPatch.outcome, MAX_OUTCOME_CHARS);
      }
      if (
        input.targetPatch.status !== undefined &&
        VALID_STATUSES.has(input.targetPatch.status)
      ) {
        target.status = input.targetPatch.status;
        if (target.status === "succeeded") {
          target.firstError = null;
          target.heldDuringGame = false;
          if (target.alertId && !target.alertRetired && !this.retiredAlertIds.has(target.alertId)) {
            this.rememberRetiredAlert(target.alertId);
            this.retiredAlertsTotal += 1;
            target.alertRetired = true;
            target.retiredAtMs = this.nowFn();
            target.lastRetiredAlertId = target.alertId;
            target.lastRetiredRevision = target.buildRevision;
            target.lastRetiredTimestampMs = target.logTimestampMs;
            retiredAlertId = target.alertId;
            retiredNow = true;
          }
        }
      }
      if (input.targetPatch.clearError === true) {
        target.firstError = null;
      }
      target.updatedAtMs = this.nowFn();
    }

    project.updatedAtMs = this.nowFn();
    await this.persist();
    return {
      ok: true,
      project: cloneProject(project),
      ...(branchSwitched ? { branchSwitched: true, previousBranch } : {}),
      ...(retiredNow ? { retiredNow: true, retiredAlertId, targetName: updatedTargetName } : {}),
    };
  }

  /**
   * Explicitly retires a failing build alert **strictly once** (idempotent across repeated calls,
   * multi-surface replays, and daemon restarts).
   */
  async retireAlert(input: ProjectWatchRetireAlertInput): Promise<ProjectWatchRetireAlertResult> {
    if (this.isLockedFn()) {
      return {
        ok: false,
        retiredNow: false,
        alreadyRetired: false,
        duplicateRetirementSuppressed: false,
        duplicateOperations: 0,
        alertId: input.alertId ?? null,
        projectId: input.projectId ?? null,
        targetName: input.targetName ?? null,
        project: null,
        reason: "vault_locked",
      };
    }
    if (!this.loaded) {
      await this.load().catch(() => undefined);
    }

    let project: WatchedProjectRecord | null = null;
    let targetKey: string | null = null;
    let target: ProjectTargetState | null = null;

    if (input.projectId || input.canonicalPath) {
      const res = this.resolveExistingOrAmbiguous({
        projectId: input.projectId,
        canonicalPath: input.canonicalPath,
      });
      if (res.status !== "found") {
        return {
          ok: false,
          retiredNow: false,
          alreadyRetired: false,
          duplicateRetirementSuppressed: false,
          duplicateOperations: 0,
          alertId: input.alertId ?? null,
          projectId: input.projectId ?? null,
          targetName: input.targetName ?? null,
          project: null,
          reason: "project_not_found",
        };
      }
      project = res.project;
      if (input.targetName) {
        const key = resolveTargetKey(project.targets, input.targetName);
        targetKey = key || null;
        target = key ? getOwnTarget(project.targets, key) : null;
      } else if (input.alertId) {
        for (const [k, t] of Object.entries(project.targets)) {
          if (t.alertId === input.alertId || t.lastRetiredAlertId === input.alertId) {
            targetKey = k;
            target = t;
            break;
          }
        }
      }
    } else if (input.alertId) {
      for (const proj of this.projects.values()) {
        for (const [k, t] of Object.entries(proj.targets)) {
          if (t.alertId === input.alertId || t.lastRetiredAlertId === input.alertId) {
            project = proj;
            targetKey = k;
            target = t;
            break;
          }
        }
        if (project) break;
      }
    }

    const requestedAlertId = input.alertId?.trim() || target?.alertId || null;

    if (!target) {
      if (requestedAlertId && this.retiredAlertIds.has(requestedAlertId)) {
        this.duplicateRetirementsSuppressed += 1;
        await this.persist();
        return {
          ok: true,
          retiredNow: false,
          alreadyRetired: true,
          duplicateRetirementSuppressed: true,
          duplicateOperations: 0,
          alertId: requestedAlertId,
          projectId: project?.projectId ?? null,
          targetName: targetKey,
          project: project ? cloneProject(project) : null,
        };
      }
      return {
        ok: false,
        retiredNow: false,
        alreadyRetired: false,
        duplicateRetirementSuppressed: false,
        duplicateOperations: 0,
        alertId: requestedAlertId,
        projectId: project?.projectId ?? null,
        targetName: targetKey,
        project: project ? cloneProject(project) : null,
        reason: project ? "target_not_found" : "alert_not_found",
      };
    }

    if (
      input.buildRevision !== undefined &&
      Number.isFinite(input.buildRevision) &&
      Math.trunc(input.buildRevision) < target.buildRevision
    ) {
      return {
        ok: false,
        retiredNow: false,
        alreadyRetired: target.alertRetired,
        duplicateRetirementSuppressed: false,
        duplicateOperations: 0,
        alertId: target.alertId,
        projectId: project?.projectId ?? null,
        targetName: targetKey,
        project: project ? cloneProject(project) : null,
        reason: "stale_build_revision",
      };
    }
    if (
      input.logTimestampMs !== undefined &&
      Number.isFinite(input.logTimestampMs) &&
      Math.trunc(input.logTimestampMs) < target.logTimestampMs
    ) {
      return {
        ok: false,
        retiredNow: false,
        alreadyRetired: target.alertRetired,
        duplicateRetirementSuppressed: false,
        duplicateOperations: 0,
        alertId: target.alertId,
        projectId: project?.projectId ?? null,
        targetName: targetKey,
        project: project ? cloneProject(project) : null,
        reason: "stale_log_timestamp",
      };
    }

    const effectiveAlertId = requestedAlertId ?? target.alertId;
    if (!effectiveAlertId) {
      return {
        ok: false,
        retiredNow: false,
        alreadyRetired: false,
        duplicateRetirementSuppressed: false,
        duplicateOperations: 0,
        alertId: null,
        projectId: project?.projectId ?? null,
        targetName: targetKey,
        project: project ? cloneProject(project) : null,
        reason: "alert_not_found",
      };
    }

    if (target.alertRetired || this.retiredAlertIds.has(effectiveAlertId)) {
      this.duplicateRetirementsSuppressed += 1;
      await this.persist();
      return {
        ok: true,
        retiredNow: false,
        alreadyRetired: true,
        duplicateRetirementSuppressed: true,
        duplicateOperations: 0,
        alertId: effectiveAlertId,
        projectId: project?.projectId ?? null,
        targetName: targetKey,
        project: project ? cloneProject(project) : null,
      };
    }

    const now = this.nowFn();
    const nextRev =
      input.buildRevision !== undefined && Number.isFinite(input.buildRevision)
        ? Math.max(target.buildRevision, Math.trunc(input.buildRevision))
        : target.buildRevision;
    const nextTs =
      input.logTimestampMs !== undefined && Number.isFinite(input.logTimestampMs)
        ? Math.max(target.logTimestampMs, Math.trunc(input.logTimestampMs))
        : now;

    this.rememberRetiredAlert(effectiveAlertId);
    this.retiredAlertsTotal += 1;
    target.status = "succeeded";
    target.firstError = null;
    target.alertId = effectiveAlertId;
    target.alertRetired = true;
    target.retiredAtMs = now;
    target.lastRetiredAlertId = effectiveAlertId;
    target.lastRetiredRevision = nextRev;
    target.lastRetiredTimestampMs = nextTs;
    target.buildRevision = nextRev;
    target.logTimestampMs = nextTs;
    target.heldDuringGame = false;
    target.outcome = input.outcome?.trim()
      ? scrubText(input.outcome, MAX_OUTCOME_CHARS)
      : `${targetKey ?? "Target"} build recovered (alert retired)`;
    target.updatedAtMs = now;
    if (project) project.updatedAtMs = now;
    await this.persist();

    return {
      ok: true,
      retiredNow: true,
      alreadyRetired: false,
      duplicateRetirementSuppressed: false,
      duplicateOperations: 0,
      alertId: effectiveAlertId,
      projectId: project?.projectId ?? null,
      targetName: targetKey,
      project: project ? cloneProject(project) : null,
    };
  }

  /**
   * Produces a post-game (or on-demand) summary reporting **ONLY** unresolved failing targets
   * with their exact `file:line`, NEVER letting a sibling target's success (e.g. `Editor`) mask
   * an unresolved failure (e.g. `Server`).
   */
  async buildPostGameSummary(
    options: { projectId?: string; markSurfaced?: boolean } = {},
  ): Promise<ProjectWatchGameSummary> {
    if (this.isLockedFn()) {
      return {
        gameModeActive: this.gameModeActive,
        selectedProjectId: null,
        generatedAtMs: this.nowFn(),
        unresolvedCount: 0,
        unresolvedFailures: [],
        suppressedSucceededTargets: [],
        summaryText: "Project watch ledger is locked.",
      };
    }
    if (!this.loaded) {
      await this.load().catch(() => undefined);
    }
    const scopeProjects = options.projectId
      ? [this.projects.get(options.projectId)].filter(
          (p): p is WatchedProjectRecord => Boolean(p),
        )
      : [...this.projects.values()].sort((a, b) => {
          if (a.projectId === this.selectedProjectId) return -1;
          if (b.projectId === this.selectedProjectId) return 1;
          return b.updatedAtMs - a.updatedAtMs;
        });

    const unresolvedFailures: ProjectWatchUnresolvedFailure[] = [];
    const suppressedSucceededTargets: ProjectWatchGameSummary["suppressedSucceededTargets"] = [];
    let clearedHeld = false;

    for (const proj of scopeProjects) {
      for (const [targetName, target] of Object.entries(proj.targets)) {
        if (target.status === "failed" && !target.alertRetired) {
          unresolvedFailures.push({
            projectId: proj.projectId,
            displayName: proj.displayName,
            canonicalPath: proj.canonicalPath,
            branch: proj.branch,
            commitSha: proj.commitSha,
            targetName,
            buildRevision: target.buildRevision,
            logTimestampMs: target.logTimestampMs,
            firstError: target.firstError ? { ...target.firstError } : null,
            fileLine: formatErrorFileLine(target.firstError),
            alertId: target.alertId,
            outcome: target.outcome,
            heldDuringGame: target.heldDuringGame === true,
            updatedAtMs: target.updatedAtMs,
          });
          if (options.markSurfaced && target.heldDuringGame) {
            target.heldDuringGame = false;
            clearedHeld = true;
          }
        } else if (target.status === "succeeded") {
          suppressedSucceededTargets.push({
            projectId: proj.projectId,
            displayName: proj.displayName,
            targetName,
            buildRevision: target.buildRevision,
          });
        }
      }
    }

    if (clearedHeld && !this.isLockedFn()) {
      await this.persist();
    }

    let summaryText: string;
    if (unresolvedFailures.length === 0) {
      summaryText = "All watched project targets are clean with no unresolved build failures.";
    } else {
      const parts = unresolvedFailures.map((f) => {
        const branchPart = f.branch ? ` [${f.branch}]` : "";
        const locPart = f.fileLine ? ` at ${f.fileLine}` : "";
        const msgPart = f.firstError?.message ? ` — ${f.firstError.message}` : "";
        return `${f.displayName} ${f.targetName}${branchPart} still failed${locPart}${msgPart}`;
      });
      summaryText =
        unresolvedFailures.length === 1
          ? `Unresolved build failure: ${parts[0]}.`
          : `${unresolvedFailures.length} unresolved build failures: ${parts.join("; ")}.`;
    }

    return {
      gameModeActive: this.gameModeActive,
      selectedProjectId: this.selectedProjectId,
      generatedAtMs: this.nowFn(),
      unresolvedCount: unresolvedFailures.length,
      unresolvedFailures,
      suppressedSucceededTargets,
      summaryText,
    };
  }

  /** Forgets a watched project (or a single target within it) and persists durably. */
  async forget(input: { projectId: string; targetName?: string }): Promise<ProjectWatchForgetResult> {
    if (this.isLockedFn()) {
      return {
        ok: false,
        removed: false,
        projectId: input.projectId,
        selectedProjectId: this.selectedProjectId,
        reason: "vault_locked",
      };
    }
    if (!this.loaded) {
      await this.load().catch(() => undefined);
    }
    const id = input.projectId.trim();
    const project = this.projects.get(id);
    if (!project) {
      return {
        ok: false,
        removed: false,
        projectId: id,
        selectedProjectId: this.selectedProjectId,
        reason: "project_not_found",
      };
    }

    if (input.targetName?.trim()) {
      const key = resolveTargetKey(project.targets, input.targetName);
      if (!key || !Object.hasOwn(project.targets, key)) {
        return {
          ok: false,
          removed: false,
          projectId: id,
          targetName: input.targetName.trim(),
          selectedProjectId: this.selectedProjectId,
          reason: "target_not_found",
        };
      }
      Reflect.deleteProperty(project.targets, key);
      if (project.selectedTarget === key) {
        project.selectedTarget = Object.keys(project.targets)[0] ?? null;
      }
      project.updatedAtMs = this.nowFn();
      await this.persist();
      return {
        ok: true,
        removed: true,
        projectId: id,
        targetName: key,
        selectedProjectId: this.selectedProjectId,
      };
    }

    this.projects.delete(id);
    if (this.selectedProjectId === id) {
      const remaining = [...this.projects.values()].sort((a, b) => b.updatedAtMs - a.updatedAtMs);
      this.selectedProjectId = remaining[0]?.projectId ?? null;
    }
    await this.persist();
    return {
      ok: true,
      removed: true,
      projectId: id,
      selectedProjectId: this.selectedProjectId,
    };
  }
}

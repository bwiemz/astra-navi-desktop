import {
  computeListSnapshot,
  computePostGameSummary,
  computeUnresolvedSiblingFailures,
  evaluateBuildAcceptanceSync,
  resolveExistingOrAmbiguous,
} from "./projectWatchLedger/buildAcceptance.ts";
import {
  applyForget,
  applyRecordBuild,
  applyRecordNotificationDelivery,
  applyRetireAlert,
  applySelectProject,
  applyUpdateMemory,
} from "./projectWatchLedger/buildMutations.ts";
import {
  extractBuildLogBranchMetadataImpl,
  readGitHeadContextSyncImpl,
  resolveBuildLogBranchProvenanceImpl,
} from "./projectWatchLedger/gitProvenance.ts";
import {
  canonicalizeProjectPathImpl,
  cloneProject,
  deriveProjectIdImpl,
  formatPartialTargetSuccessSummaryImpl,
  MAX_RETIRED_ALERT_IDS,
  MAX_TARGETS_PER_PROJECT,
  MAX_WATCHED_PROJECTS,
  normalizeBuildNotificationOutcomeImpl,
  parsePersisted,
} from "./projectWatchLedger/sanitizeAndPersist.ts";
import type {
  BuildBranchAttribution,
  BuildBranchProvenance,
  BuildNotificationDeliveryRecord,
  BuildNotificationDeliveryStatus,
  BuildNotificationDispatcher,
  BuildNotificationDispatchOutcome,
  PersistedProjectWatchLedger,
  ProjectAmbiguousCandidate,
  ProjectBuildError,
  ProjectTargetBuildStatus,
  ProjectTargetState,
  ProjectWatchAnnouncementAction,
  ProjectWatchForgetResult,
  ProjectWatchGameSummary,
  ProjectWatchLedgerOptions,
  ProjectWatchListSnapshot,
  ProjectWatchRecordBuildInput,
  ProjectWatchRecordBuildResult,
  ProjectWatchRejectReason,
  ProjectWatchRetireAlertInput,
  ProjectWatchRetireAlertResult,
  ProjectWatchSelectInput,
  ProjectWatchSelectResult,
  ProjectWatchStateAccess,
  ProjectWatchUnresolvedFailure,
  ProjectWatchUpdateMemoryInput,
  ProjectWatchUpdateMemoryResult,
  WatchedProjectRecord,
} from "./projectWatchLedger/types.ts";
import { SealedDocument } from "./sealedFile.ts";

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

export { MAX_WATCHED_PROJECTS, MAX_TARGETS_PER_PROJECT };

export type {
  BuildBranchAttribution,
  BuildBranchProvenance,
  BuildNotificationDeliveryRecord,
  BuildNotificationDeliveryStatus,
  BuildNotificationDispatcher,
  BuildNotificationDispatchOutcome,
  ProjectAmbiguousCandidate,
  ProjectBuildError,
  ProjectTargetBuildStatus,
  ProjectTargetState,
  ProjectWatchAnnouncementAction,
  ProjectWatchForgetResult,
  ProjectWatchGameSummary,
  ProjectWatchLedgerOptions,
  ProjectWatchListSnapshot,
  ProjectWatchRecordBuildInput,
  ProjectWatchRecordBuildResult,
  ProjectWatchRejectReason,
  ProjectWatchRetireAlertInput,
  ProjectWatchRetireAlertResult,
  ProjectWatchSelectInput,
  ProjectWatchSelectResult,
  ProjectWatchUnresolvedFailure,
  ProjectWatchUpdateMemoryInput,
  ProjectWatchUpdateMemoryResult,
  WatchedProjectRecord,
};

/**
 * Canonicalizes a project path (collapsing `.uproject` file paths to their containing project
 * directory so `/ws-a/OrionGame` and `/ws-a/OrionGame/OrionGame.uproject` share one canonical
 * identity, while `/ws-a/OrionGame` and `/ws-b/OrionGame` stay strictly distinct).
 */
export function canonicalizeProjectPath(rawPath: string): {
  canonicalPath: string;
  inferredName: string;
} {
  return canonicalizeProjectPathImpl(rawPath);
}

/** Computes a deterministic, collision-resistant `projectId` from a canonical project path. */
export function deriveProjectId(canonicalPath: string, displayName?: string): string {
  return deriveProjectIdImpl(canonicalPath, displayName);
}

/**
 * Normalizes a build notification dispatch result/error or suppression reason into an honest
 * `BuildNotificationDeliveryRecord`. Rejected, declined, suppressed, or thrown outcomes ALWAYS
 * produce `delivered: false` and `notificationDeliveryStatus: "rejected" | "suppressed"` — NEVER `"delivered"`.
 */
export function normalizeBuildNotificationOutcome(
  outcome: BuildNotificationDispatchOutcome | Error | null | undefined,
  options?: { suppressedReason?: string; nowMs?: number },
): BuildNotificationDeliveryRecord {
  return normalizeBuildNotificationOutcomeImpl(outcome, options);
}

/** Formats an honest partial-success message when one target succeeds while sibling targets remain failed. */
export function formatPartialTargetSuccessSummary(
  projectName: string,
  succeededTargetName: string,
  unresolvedSiblings: readonly ProjectWatchUnresolvedFailure[],
): string {
  return formatPartialTargetSuccessSummaryImpl(
    projectName,
    succeededTargetName,
    unresolvedSiblings,
  );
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
  return readGitHeadContextSyncImpl(projectDir);
}

/** Extracts explicit branch/commit metadata lines from a build log header/body when present. */
export function extractBuildLogBranchMetadata(logText?: string): {
  branch?: string;
  commitSha?: string;
} {
  return extractBuildLogBranchMetadataImpl(logText);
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
  return resolveBuildLogBranchProvenanceImpl(input);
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
  private readonly stateAccess: ProjectWatchStateAccess;

  constructor(plainFile: string, options: ProjectWatchLedgerOptions = {}) {
    this.nowFn = options.now ?? (() => Date.now());
    this.isLockedFn = options.isLocked ?? (() => false);
    this.doc = new SealedDocument(
      plainFile,
      options.encryptedStore ?? null,
      PROJECT_WATCH_LEDGER_SEALED_FILE,
    );
    const access: ProjectWatchStateAccess = {
      projects: this.projects,
      retiredAlertIds: this.retiredAlertIds,
      selectedProjectId: null,
      gameModeActive: false,
      retiredAlertsTotal: 0,
      duplicateRetirementsSuppressed: 0,
      isLoaded: () => this.loaded,
      ensureLoaded: async () => {
        if (!this.loaded) {
          await this.load().catch(() => undefined);
        }
      },
      isLocked: () => this.isLockedFn(),
      now: () => this.nowFn(),
      rememberRetiredAlert: (alertId: string) => this.rememberRetiredAlert(alertId),
      persist: () => this.persist(),
    };
    Object.defineProperties(access, {
      selectedProjectId: {
        get: () => this.selectedProjectId,
        set: (value: string | null) => {
          this.selectedProjectId = value;
        },
        enumerable: true,
      },
      gameModeActive: {
        get: () => this.gameModeActive,
        enumerable: true,
      },
      retiredAlertsTotal: {
        get: () => this.retiredAlertsTotal,
        set: (value: number) => {
          this.retiredAlertsTotal = value;
        },
        enumerable: true,
      },
      duplicateRetirementsSuppressed: {
        get: () => this.duplicateRetirementsSuppressed,
        set: (value: number) => {
          this.duplicateRetirementsSuppressed = value;
        },
        enumerable: true,
      },
    });
    this.stateAccess = access;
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
    return evaluateBuildAcceptanceSync(this.stateAccess, input);
  }

  /** Returns the recorded branch-switch / checkout timestamp (ms) for a tracked project when known. */
  getBranchCheckoutTimestampMs(input: {
    projectId?: string;
    canonicalPath?: string;
    displayName?: string;
  }): number | undefined {
    if (this.isLockedFn()) return undefined;
    const resolved = resolveExistingOrAmbiguous(this.projects, input);
    if (resolved.status !== "found") return undefined;
    const liveGitCheckoutMs = resolved.project.canonicalPath
      ? readGitHeadContextSyncImpl(resolved.project.canonicalPath).checkoutTimestampMs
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
    return computeUnresolvedSiblingFailures(this.stateAccess, input);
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
    return applyRecordNotificationDelivery(this.stateAccess, input);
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

  /** Lists all tracked projects, active selection, and ledger telemetry (zero disk writes; fail-closed when locked). */
  list(): ProjectWatchListSnapshot {
    return computeListSnapshot(this.stateAccess);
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
    return applySelectProject(this.stateAccess, input);
  }

  /**
   * Records an incoming build event for a single `(project, targetName)`.
   * Enforces canonical-path disambiguation, per-target independence, active-branch validation,
   * monotonic `buildRevision` & `logTimestampMs`, retired-alert anti-resurrection, single verified
   * retirement, and protected Game Mode quiet hold.
   */
  async recordBuild(input: ProjectWatchRecordBuildInput): Promise<ProjectWatchRecordBuildResult> {
    return applyRecordBuild(this.stateAccess, input);
  }

  /**
   * Lets the user inspect and edit tracked project memory (`displayName`, `branch`, `commitSha`,
   * `selectedTarget`, `quietDuringGame`, `userNotes`, or target outcome/status) at runtime.
   */
  async updateMemory(input: ProjectWatchUpdateMemoryInput): Promise<ProjectWatchUpdateMemoryResult> {
    return applyUpdateMemory(this.stateAccess, input);
  }

  /**
   * Explicitly retires a failing build alert **strictly once** (idempotent across repeated calls,
   * multi-surface replays, and daemon restarts).
   */
  async retireAlert(input: ProjectWatchRetireAlertInput): Promise<ProjectWatchRetireAlertResult> {
    return applyRetireAlert(this.stateAccess, input);
  }

  /**
   * Produces a post-game (or on-demand) summary reporting **ONLY** unresolved failing targets
   * with their exact `file:line`, NEVER letting a sibling target's success (e.g. `Editor`) mask
   * an unresolved failure (e.g. `Server`).
   */
  async buildPostGameSummary(
    options: { projectId?: string; markSurfaced?: boolean } = {},
  ): Promise<ProjectWatchGameSummary> {
    return computePostGameSummary(this.stateAccess, options);
  }

  /** Forgets a watched project (or a single target within it) and persists durably. */
  async forget(input: { projectId: string; targetName?: string }): Promise<ProjectWatchForgetResult> {
    return applyForget(this.stateAccess, input);
  }
}

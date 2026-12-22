import { readGitHeadContextSyncImpl } from "./gitProvenance.ts";
import {
  canonicalizeProjectPathImpl,
  cloneProject,
  formatErrorFileLine,
  getOwnTarget,
  MAX_BRANCH_CHARS,
  MAX_WATCHED_PROJECTS,
  normalizePathForCompare,
  resolveTargetKey,
  sanitizeTargetName,
  scrubText,
} from "./sanitizeAndPersist.ts";
import type {
  ProjectWatchBuildAcceptanceInput,
  ProjectWatchBuildAcceptanceResult,
  ProjectWatchGameSummary,
  ProjectWatchListSnapshot,
  ProjectWatchStateAccess,
  ProjectWatchUnresolvedFailure,
  ResolveProjectOutcome,
  WatchedProjectRecord,
} from "./types.ts";

export function findByCanonicalPath(
  projects: Map<string, WatchedProjectRecord>,
  canonicalPath: string,
): WatchedProjectRecord | null {
  const targetNorm = normalizePathForCompare(canonicalPath);
  for (const proj of projects.values()) {
    if (normalizePathForCompare(proj.canonicalPath) === targetNorm) {
      return proj;
    }
  }
  return null;
}

export function evictIfAtCap(
  projects: Map<string, WatchedProjectRecord>,
  selectedProjectId: string | null,
): void {
  while (projects.size >= MAX_WATCHED_PROJECTS) {
    let evictKey: string | undefined;
    let oldestMs = Number.MAX_SAFE_INTEGER;
    for (const [id, proj] of projects) {
      if (id === selectedProjectId) continue;
      if (proj.updatedAtMs < oldestMs) {
        oldestMs = proj.updatedAtMs;
        evictKey = id;
      }
    }
    if (!evictKey) {
      evictKey = projects.keys().next().value;
    }
    if (!evictKey) break;
    projects.delete(evictKey);
  }
}

export function resolveExistingOrAmbiguous(
  projects: Map<string, WatchedProjectRecord>,
  input: {
    projectId?: string;
    canonicalPath?: string;
    displayName?: string;
  },
): ResolveProjectOutcome {
  const reqId = input.projectId?.trim() || undefined;
  const canon = input.canonicalPath?.trim()
    ? canonicalizeProjectPathImpl(input.canonicalPath)
    : null;

  if (reqId) {
    const byId = projects.get(reqId) ?? null;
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
      const byPath = findByCanonicalPath(projects, canon.canonicalPath);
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
    const byPath = findByCanonicalPath(projects, canon.canonicalPath);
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
    const matches = [...projects.values()].filter(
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

export function evaluateBuildAcceptanceSync(
  state: ProjectWatchStateAccess,
  input: ProjectWatchBuildAcceptanceInput,
): ProjectWatchBuildAcceptanceResult {
  if (state.isLocked()) {
    return { accepted: false, reason: "vault_locked", heldQuietInGame: false };
  }
  if (input.historicalBranchMismatch === true || input.branchAttribution === "historical_mismatch") {
    return { accepted: false, reason: "branch_mismatch", heldQuietInGame: false };
  }
  const cleanTargetRaw = sanitizeTargetName(input.targetName ?? "");
  if (!cleanTargetRaw) {
    return { accepted: false, reason: "invalid_target", heldQuietInGame: false };
  }
  const resolved = resolveExistingOrAmbiguous(state.projects, input);
  if (resolved.status === "ambiguous") {
    return { accepted: false, reason: "ambiguous_project", heldQuietInGame: false };
  }
  if (resolved.status === "mismatch") {
    return { accepted: false, reason: "project_path_mismatch", heldQuietInGame: false };
  }
  const project = resolved.status === "found" ? resolved.project : null;
  const heldQuietInGame = state.gameModeActive && (project ? project.quietDuringGame : true);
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
  if (incomingAlertId && state.retiredAlertIds.has(incomingAlertId)) {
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
      : state.now();
  // Strict branch-switch causality (`<=` rejects exact ties!): a log without explicit/log-metadata
  // provenance for the new branch MUST be strictly newer than the recorded branch switch OR live
  // `.git/HEAD` / `.git/logs/HEAD` checkout timestamp!
  const hasExplicitBranchProof =
    input.branchAttribution === "explicit" ||
    input.branchAttribution === "log_metadata" ||
    (incomingBranch !== undefined && input.branchAttribution === undefined);
  if (!hasExplicitBranchProof) {
    const liveGitCheckoutMs = project.canonicalPath
      ? readGitHeadContextSyncImpl(project.canonicalPath).checkoutTimestampMs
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

export function computeUnresolvedSiblingFailures(
  state: ProjectWatchStateAccess,
  input: {
    projectId?: string;
    canonicalPath?: string;
    displayName?: string;
    excludeTargetName?: string;
    branch?: string;
  },
): ProjectWatchUnresolvedFailure[] {
  if (state.isLocked()) return [];
  const resolved = resolveExistingOrAmbiguous(state.projects, input);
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

export function computeListSnapshot(state: ProjectWatchStateAccess): ProjectWatchListSnapshot {
  if (state.isLocked()) {
    return {
      projects: [],
      selectedProjectId: null,
      gameModeActive: state.gameModeActive,
      stats: {
        totalProjects: 0,
        unresolvedFailures: 0,
        heldDuringGame: 0,
        retiredAlertsTotal: 0,
        duplicateRetirementsSuppressed: 0,
      },
    };
  }
  const projects = [...state.projects.values()]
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
    selectedProjectId: state.selectedProjectId,
    gameModeActive: state.gameModeActive,
    stats: {
      totalProjects: projects.length,
      unresolvedFailures,
      heldDuringGame,
      retiredAlertsTotal: state.retiredAlertsTotal,
      duplicateRetirementsSuppressed: state.duplicateRetirementsSuppressed,
    },
  };
}

export async function computePostGameSummary(
  state: ProjectWatchStateAccess,
  options: { projectId?: string; markSurfaced?: boolean } = {},
): Promise<ProjectWatchGameSummary> {
  if (state.isLocked()) {
    return {
      gameModeActive: state.gameModeActive,
      selectedProjectId: null,
      generatedAtMs: state.now(),
      unresolvedCount: 0,
      unresolvedFailures: [],
      suppressedSucceededTargets: [],
      summaryText: "Project watch ledger is locked.",
    };
  }
  await state.ensureLoaded();
  const scopeProjects = options.projectId
    ? [state.projects.get(options.projectId)].filter(
        (p): p is WatchedProjectRecord => Boolean(p),
      )
    : [...state.projects.values()].sort((a, b) => {
        if (a.projectId === state.selectedProjectId) return -1;
        if (b.projectId === state.selectedProjectId) return 1;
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

  if (clearedHeld && !state.isLocked()) {
    await state.persist();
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
    gameModeActive: state.gameModeActive,
    selectedProjectId: state.selectedProjectId,
    generatedAtMs: state.now(),
    unresolvedCount: unresolvedFailures.length,
    unresolvedFailures,
    suppressedSucceededTargets,
    summaryText,
  };
}

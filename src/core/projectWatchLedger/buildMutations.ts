import { createHash, randomBytes } from "node:crypto";
import { basename } from "node:path";
import {
  computeUnresolvedSiblingFailures,
  evictIfAtCap,
  resolveExistingOrAmbiguous,
} from "./buildAcceptance.ts";
import { readGitHeadContextSyncImpl } from "./gitProvenance.ts";
import {
  cloneProject,
  cloneTarget,
  defaultOutcomeFor,
  deriveProjectIdImpl,
  getOwnTarget,
  MAX_BRANCH_CHARS,
  MAX_DISPLAY_NAME_CHARS,
  MAX_OUTCOME_CHARS,
  MAX_TARGETS_PER_PROJECT,
  MAX_USER_NOTES_CHARS,
  resolveTargetKey,
  sanitizeBuildError,
  sanitizeTargetName,
  scrubCommitSha,
  scrubText,
  VALID_STATUSES,
} from "./sanitizeAndPersist.ts";
import type {
  BuildNotificationDeliveryStatus,
  ProjectTargetBuildStatus,
  ProjectTargetState,
  ProjectWatchAnnouncementAction,
  ProjectWatchForgetResult,
  ProjectWatchRecordBuildInput,
  ProjectWatchRecordBuildResult,
  ProjectWatchRejectReason,
  ProjectWatchRetireAlertInput,
  ProjectWatchRetireAlertResult,
  ProjectWatchSelectInput,
  ProjectWatchSelectResult,
  ProjectWatchStateAccess,
  ProjectWatchUpdateMemoryInput,
  ProjectWatchUpdateMemoryResult,
  WatchedProjectRecord,
} from "./types.ts";

export async function applyRecordNotificationDelivery(
  state: ProjectWatchStateAccess,
  input: {
    projectId?: string;
    canonicalPath?: string;
    displayName?: string;
    targetName: string;
    status: BuildNotificationDeliveryStatus;
    delivered: boolean;
    reason?: string;
  },
): Promise<{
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
  if (state.isLocked()) {
    return {
      ok: false,
      notificationDeliveryStatus: honestStatus,
      delivered: honestDelivered,
      reason: "vault_locked",
    };
  }
  await state.ensureLoaded();
  const resolved = resolveExistingOrAmbiguous(state.projects, input);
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
  target.updatedAtMs = state.now();
  resolved.project.updatedAtMs = target.updatedAtMs;
  await state.persist();
  return {
    ok: true,
    notificationDeliveryStatus: honestStatus,
    delivered: honestDelivered,
    ...(cleanReason ? { reason: cleanReason } : {}),
  };
}

export async function applySelectProject(
  state: ProjectWatchStateAccess,
  input: ProjectWatchSelectInput,
): Promise<ProjectWatchSelectResult> {
  if (state.isLocked()) {
    return {
      ok: false,
      project: null,
      selectedProjectId: state.selectedProjectId,
      reason: "vault_locked",
    };
  }
  await state.ensureLoaded();

  const resolved = resolveExistingOrAmbiguous(state.projects, input);
  if (resolved.status === "ambiguous") {
    return {
      ok: false,
      project: null,
      selectedProjectId: state.selectedProjectId,
      reason: "ambiguous_project",
      candidates: resolved.candidates,
    };
  }
  if (resolved.status === "mismatch") {
    return {
      ok: false,
      project: null,
      selectedProjectId: state.selectedProjectId,
      reason: "project_path_mismatch",
    };
  }

  const now = state.now();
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
          ? readGitHeadContextSyncImpl(project.canonicalPath)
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
        selectedProjectId: state.selectedProjectId,
        reason: input.projectId || input.displayName ? "project_not_found" : "missing_project_identity",
      };
    }
    evictIfAtCap(state.projects, state.selectedProjectId);
    const displayName =
      input.displayName?.trim()
        ? scrubText(input.displayName, MAX_DISPLAY_NAME_CHARS)
        : resolved.inferredName || basename(resolved.canonicalPath) || "Project";
    const customId =
      input.projectId?.trim() && /^[a-zA-Z0-9._-]{4,80}$/.test(input.projectId.trim())
        ? input.projectId.trim()
        : null;
    const projectId =
      customId && !state.projects.has(customId)
        ? customId
        : deriveProjectIdImpl(resolved.canonicalPath, displayName);
    const gitHead = readGitHeadContextSyncImpl(resolved.canonicalPath);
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
    state.projects.set(projectId, project);
    created = true;
  }

  state.selectedProjectId = project.projectId;
  await state.persist();
  return {
    ok: true,
    project: cloneProject(project),
    selectedProjectId: state.selectedProjectId,
    created,
    ...(branchSwitched ? { branchSwitched: true, previousBranch } : {}),
  };
}

export async function applyRecordBuild(
  state: ProjectWatchStateAccess,
  input: ProjectWatchRecordBuildInput,
): Promise<ProjectWatchRecordBuildResult> {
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

  if (state.isLocked()) {
    return emptyReject("vault_locked");
  }
  if (input.historicalBranchMismatch === true || input.branchAttribution === "historical_mismatch") {
    return emptyReject("branch_mismatch");
  }
  await state.ensureLoaded();

  const cleanTargetRaw = sanitizeTargetName(input.targetName ?? "");
  if (!cleanTargetRaw) {
    return emptyReject("invalid_target");
  }

  const resolved = resolveExistingOrAmbiguous(state.projects, input);
  if (resolved.status === "ambiguous") {
    return emptyReject("ambiguous_project", { candidates: resolved.candidates });
  }
  if (resolved.status === "mismatch") {
    return emptyReject("project_path_mismatch");
  }

  const now = state.now();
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
    evictIfAtCap(state.projects, state.selectedProjectId);
    const displayName =
      input.displayName?.trim()
        ? scrubText(input.displayName, MAX_DISPLAY_NAME_CHARS)
        : resolved.inferredName || basename(resolved.canonicalPath) || "Project";
    const customId =
      input.projectId?.trim() && /^[a-zA-Z0-9._-]{4,80}$/.test(input.projectId.trim())
        ? input.projectId.trim()
        : null;
    const projectId =
      customId && !state.projects.has(customId)
        ? customId
        : deriveProjectIdImpl(resolved.canonicalPath, displayName);
    const gitHead = readGitHeadContextSyncImpl(resolved.canonicalPath);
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
    state.projects.set(projectId, project);
    if (!state.selectedProjectId) {
      state.selectedProjectId = projectId;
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
  if (incomingAlertId && state.retiredAlertIds.has(incomingAlertId)) {
    if (status === "failed") {
      return emptyReject("retired_alert_resurrection_blocked", {
        project: cloneProject(project),
        targetName: targetKey,
        target: existing ? cloneTarget(existing) : null,
        alertId: existing?.alertId ?? incomingAlertId,
        alreadyRetired: true,
      });
    }
    state.duplicateRetirementsSuppressed += 1;
    await state.persist();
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
      ? readGitHeadContextSyncImpl(project.canonicalPath).checkoutTimestampMs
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
        state.duplicateRetirementsSuppressed += 1;
        await state.persist();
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

  const quietNow = state.gameModeActive && project.quietDuringGame;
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
    if (existing?.alertId && !existing.alertRetired && !state.retiredAlertIds.has(existing.alertId)) {
      // Retire this failing target's alert strictly ONCE!
      retiredAlertId = existing.alertId;
      state.rememberRetiredAlert(retiredAlertId);
      state.retiredAlertsTotal += 1;
      alertId = retiredAlertId;
      alertRetired = true;
      retiredAtMs = now;
      lastRetiredAlertId = retiredAlertId;
      lastRetiredRevision = effectiveRevision;
      lastRetiredTimestampMs = incomingTs;
      retiredNow = true;
      announcementAction = quietNow ? "held_quiet_in_game" : "announce_recovery";
    } else if (existing?.alertId && (existing.alertRetired || state.retiredAlertIds.has(existing.alertId))) {
      alertId = existing.alertId;
      alertRetired = true;
      alreadyRetired = true;
      duplicateRetirementSuppressed = true;
      state.duplicateRetirementsSuppressed += 1;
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
    announcementAction === "held_quiet_in_game" ? "suppressed" : "not_attempted";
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
  await state.persist();

  const unresolvedSiblingFailures =
    status === "succeeded"
      ? computeUnresolvedSiblingFailures(state, {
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

export async function applyUpdateMemory(
  state: ProjectWatchStateAccess,
  input: ProjectWatchUpdateMemoryInput,
): Promise<ProjectWatchUpdateMemoryResult> {
  if (state.isLocked()) {
    return { ok: false, project: null, reason: "vault_locked" };
  }
  await state.ensureLoaded();
  const project = state.projects.get(input.projectId.trim());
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
        ? readGitHeadContextSyncImpl(project.canonicalPath)
        : {};
      project.branchSwitchedAtMs =
        input.branchSwitchedAtMs !== undefined && Number.isFinite(input.branchSwitchedAtMs)
          ? Math.trunc(input.branchSwitchedAtMs)
          : liveGit.branch === nextBranch && liveGit.checkoutTimestampMs !== undefined
            ? liveGit.checkoutTimestampMs
            : state.now();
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
        if (target.alertId && !target.alertRetired && !state.retiredAlertIds.has(target.alertId)) {
          state.rememberRetiredAlert(target.alertId);
          state.retiredAlertsTotal += 1;
          target.alertRetired = true;
          target.retiredAtMs = state.now();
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
    target.updatedAtMs = state.now();
  }

  project.updatedAtMs = state.now();
  await state.persist();
  return {
    ok: true,
    project: cloneProject(project),
    ...(branchSwitched ? { branchSwitched: true, previousBranch } : {}),
    ...(retiredNow ? { retiredNow: true, retiredAlertId, targetName: updatedTargetName } : {}),
  };
}

export async function applyRetireAlert(
  state: ProjectWatchStateAccess,
  input: ProjectWatchRetireAlertInput,
): Promise<ProjectWatchRetireAlertResult> {
  if (state.isLocked()) {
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
  await state.ensureLoaded();

  let project: WatchedProjectRecord | null = null;
  let targetKey: string | null = null;
  let target: ProjectTargetState | null = null;

  if (input.projectId || input.canonicalPath) {
    const res = resolveExistingOrAmbiguous(state.projects, {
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
    for (const proj of state.projects.values()) {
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
    if (requestedAlertId && state.retiredAlertIds.has(requestedAlertId)) {
      state.duplicateRetirementsSuppressed += 1;
      await state.persist();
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

  if (target.alertRetired || state.retiredAlertIds.has(effectiveAlertId)) {
    state.duplicateRetirementsSuppressed += 1;
    await state.persist();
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

  const now = state.now();
  const nextRev =
    input.buildRevision !== undefined && Number.isFinite(input.buildRevision)
      ? Math.max(target.buildRevision, Math.trunc(input.buildRevision))
      : target.buildRevision;
  const nextTs =
    input.logTimestampMs !== undefined && Number.isFinite(input.logTimestampMs)
      ? Math.max(target.logTimestampMs, Math.trunc(input.logTimestampMs))
      : now;

  state.rememberRetiredAlert(effectiveAlertId);
  state.retiredAlertsTotal += 1;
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
  await state.persist();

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

export async function applyForget(
  state: ProjectWatchStateAccess,
  input: { projectId: string; targetName?: string },
): Promise<ProjectWatchForgetResult> {
  if (state.isLocked()) {
    return {
      ok: false,
      removed: false,
      projectId: input.projectId,
      selectedProjectId: state.selectedProjectId,
      reason: "vault_locked",
    };
  }
  await state.ensureLoaded();
  const id = input.projectId.trim();
  const project = state.projects.get(id);
  if (!project) {
    return {
      ok: false,
      removed: false,
      projectId: id,
      selectedProjectId: state.selectedProjectId,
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
        selectedProjectId: state.selectedProjectId,
        reason: "target_not_found",
      };
    }
    Reflect.deleteProperty(project.targets, key);
    if (project.selectedTarget === key) {
      project.selectedTarget = Object.keys(project.targets)[0] ?? null;
    }
    project.updatedAtMs = state.now();
    await state.persist();
    return {
      ok: true,
      removed: true,
      projectId: id,
      targetName: key,
      selectedProjectId: state.selectedProjectId,
    };
  }

  state.projects.delete(id);
  if (state.selectedProjectId === id) {
    const remaining = [...state.projects.values()].sort((a, b) => b.updatedAtMs - a.updatedAtMs);
    state.selectedProjectId = remaining[0]?.projectId ?? null;
  }
  await state.persist();
  return {
    ok: true,
    removed: true,
    projectId: id,
    selectedProjectId: state.selectedProjectId,
  };
}

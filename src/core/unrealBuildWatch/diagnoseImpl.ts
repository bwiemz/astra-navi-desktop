import { statSync } from "node:fs";
import { basename } from "node:path";
import type { ProjectAmbiguity } from "../../shared/sharedAttention.ts";
import { isPathInsideWorkspace, type IdeOpenLocationResponse } from "../ideBridge.ts";
import {
  formatPartialTargetSuccessSummary,
  normalizeBuildNotificationOutcome,
  resolveBuildLogBranchProvenance,
  type BuildBranchAttribution,
  type BuildNotificationDeliveryRecord,
  type BuildNotificationDeliveryStatus,
  type ProjectWatchRecordBuildResult,
  type ProjectWatchUnresolvedFailure,
} from "../projectWatchLedger.ts";
import {
  findLatestUnrealBuildLog,
  parseUnrealBuildLogImpl,
  readLogTail,
  resolveActiveUnrealProject,
} from "./logParsing.ts";
import type {
  DiagnoseRedBuildContext,
  UnrealBuildError,
  UnrealBuildParseResult,
  UnrealBuildStatus,
  UnrealProjectInfo,
  WatchNextBuildOptions,
} from "./types.ts";

export interface RedBuildDiagnosisBase<TWatcher> {
  ok: boolean;
  status: UnrealBuildStatus;
  project: UnrealProjectInfo | null;
  targetName?: string;
  branch?: string | null;
  currentHeadBranch?: string | null;
  branchAttribution?: BuildBranchAttribution;
  branchMismatched?: boolean;
  staleRejected?: boolean;
  allClearSuppressed?: boolean;
  unresolvedSiblingFailures?: ProjectWatchUnresolvedFailure[];
  notificationDeliveryStatus?: BuildNotificationDeliveryStatus;
  delivered?: boolean;
  notificationDeliveryReason?: string;
  logFile?: string;
  parseResult?: UnrealBuildParseResult;
  firstError: UnrealBuildError | null;
  navigation?: IdeOpenLocationResponse;
  ledgerResult?: ProjectWatchRecordBuildResult;
  attentionSummary: string;
  summary: string;
  watcher?: TWatcher;
  reason?: string;
  /** With `reason: "ambiguous_project"`: the projects to choose between; nothing was acted on. */
  ambiguity?: ProjectAmbiguity;
}

/**
 * Executes Astra's flagship Unreal red-build workflow:
 * 1. Identifies the active `.uproject` from Shared Attention / IDE Bridge / workspace roots.
 * 2. Parses the latest build log in `Saved/Logs/` to find the first root-cause source error.
 * 3. Updates Shared Attention so the user sees the project + failing file:line (and can pin/correct).
 * 4. Navigates VS Code directly to `file:line:col` via workspace-contained `IdeBridgeServer.openLocation`.
 * 5. Starts `watchNextBuild(...)` so the next build run is evaluated through `ProactiveTuningEngine`.
 */
export async function diagnoseRedBuildImpl<TWatcher>(
  ctx: DiagnoseRedBuildContext,
  startWatcher: (options: WatchNextBuildOptions) => Promise<TWatcher>,
): Promise<RedBuildDiagnosisBase<TWatcher>> {
  // Resolve deictic utterance ("what failed?") against Shared Attention first; a reply that
  // answers a pending "which one?" question pins the chosen project here.
  const deictic = ctx.sharedAttention?.resolveDeicticThis(ctx.utterance ?? "what failed?");
  const resolution = resolveActiveUnrealProject({
    ...(ctx.projectPath ? { explicitProjectPath: ctx.projectPath } : {}),
    ...(ctx.sharedAttention ? { sharedAttention: ctx.sharedAttention } : {}),
    ...(ctx.ideBridge ? { ideBridge: ctx.ideBridge } : {}),
    ...(ctx.allowedWorkspaces ? { allowedWorkspaces: ctx.allowedWorkspaces } : {}),
  });

  if (resolution.status === "ambiguous") {
    // Several projects fit: read no log, open no file, watch no build until the user picks one.
    const { ambiguity } = resolution;
    return {
      ok: false,
      status: "unknown",
      project: null,
      firstError: null,
      attentionSummary: ambiguity.question,
      summary: ambiguity.question,
      reason: "ambiguous_project",
      ambiguity,
    };
  }

  const project = resolution.status === "resolved" ? resolution.project : null;
  if (!project) {
    return {
      ok: false,
      status: "unknown",
      project: null,
      firstError: null,
      attentionSummary: deictic?.summary ?? "No Unreal project focused.",
      summary:
        "Could not identify an active Unreal `.uproject` in Shared Attention or open workspaces.",
      reason: "no_unreal_project",
    };
  }

  const logFile = await findLatestUnrealBuildLog(project.projectDir, ctx.logPath);
  if (!logFile) {
    return {
      ok: false,
      status: "unknown",
      project,
      firstError: null,
      attentionSummary:
        ctx.sharedAttention?.resolveDeicticThis("this project").summary ??
        `Looking at ${project.projectName}.uproject`,
      summary: `Found ${project.projectName}.uproject, but no build logs exist under Saved/Logs/.`,
      reason: "no_build_logs",
    };
  }

  const rawLog = await readLogTail(logFile);
  const parseResult = parseUnrealBuildLogImpl(rawLog, {
    projectDir: project.projectDir,
    logFileName: basename(logFile),
  });
  const firstError = parseResult.firstError;
  const targetName = ctx.targetName ?? parseResult.targetName ?? "Editor";
  const logMtimeMs = (() => {
    try {
      return Math.trunc(statSync(logFile).mtimeMs);
    } catch {
      return Date.now();
    }
  })();

  const ledgerCheckoutTs = ctx.projectWatchLedger?.getBranchCheckoutTimestampMs({
    canonicalPath: project.projectDir,
  });
  const branchProvenance = resolveBuildLogBranchProvenance({
    projectDir: project.projectDir,
    logText: rawLog,
    logTimestampMs: logMtimeMs,
    explicitBranch: ctx.branch,
    explicitCommitSha: ctx.commitSha,
    ...(ledgerCheckoutTs !== undefined ? { branchCheckoutTimestampMs: ledgerCheckoutTs } : {}),
  });

  let ledgerResult: ProjectWatchRecordBuildResult | undefined;
  if (
    ctx.projectWatchLedger &&
    !ctx.projectWatchLedger.isLocked() &&
    (parseResult.status === "red" || parseResult.status === "green")
  ) {
    ledgerResult = await ctx.projectWatchLedger.recordBuild({
      canonicalPath: project.projectDir,
      displayName: project.projectName,
      targetName,
      status: parseResult.status === "red" ? "failed" : "succeeded",
      ...(ctx.buildRevision !== undefined ? { buildRevision: ctx.buildRevision } : {}),
      logTimestampMs: logMtimeMs,
      ...(branchProvenance.branch ? { branch: branchProvenance.branch } : {}),
      ...(branchProvenance.commitSha ? { commitSha: branchProvenance.commitSha } : {}),
      branchAttribution: branchProvenance.branchAttribution,
      historicalBranchMismatch: branchProvenance.mismatchedWithHead,
      firstError: firstError
        ? {
            file: firstError.relativeFile ?? firstError.file,
            line: firstError.line,
            column: firstError.column,
            ...(firstError.code ? { code: firstError.code } : {}),
            message: firstError.message,
          }
        : null,
      selectTarget: true,
    });
  }

  const attentionSummaryBase =
    ctx.sharedAttention?.resolveDeicticThis("this").summary ??
    `Looking at ${project.projectName}.uproject`;

  // 1. Offline historical branch mismatch: NEVER attribute an old pre-switch log to current HEAD!
  if (branchProvenance.mismatchedWithHead || ledgerResult?.reason === "branch_mismatch") {
    const loc = firstError
      ? firstError.relativeFile
        ? `${firstError.relativeFile}:${firstError.line}:${firstError.column}`
        : firstError.file
          ? `${basename(firstError.file)}:${firstError.line}:${firstError.column}`
          : firstError.phase
      : "";
    const originDesc = branchProvenance.branch
      ? `branch "${branchProvenance.branch}"`
      : "an earlier unknown branch";
    const headDesc = branchProvenance.currentHeadBranch
      ? ` (not attributed to current branch "${branchProvenance.currentHeadBranch}")`
      : "";
    const detailPart = loc && firstError ? ` at ${loc}: ${firstError.message}` : "";
    const summary = `Historical ${project.projectName} ${targetName} log belongs to ${originDesc}${headDesc}${detailPart}.`;
    const suppressReason =
      branchProvenance.reason ??
      `Historical build log belongs to ${originDesc}, not active branch "${branchProvenance.currentHeadBranch ?? "HEAD"}".`;
    return {
      ok: false,
      status: "unknown",
      project,
      targetName,
      branch: branchProvenance.branch,
      currentHeadBranch: branchProvenance.currentHeadBranch,
      branchAttribution: branchProvenance.branchAttribution,
      branchMismatched: true,
      logFile,
      parseResult,
      firstError,
      ...(ledgerResult ? { ledgerResult } : {}),
      attentionSummary: attentionSummaryBase,
      summary,
      reason: "historical_branch_mismatch",
      notificationDeliveryStatus: "suppressed",
      delivered: false,
      notificationDeliveryReason: suppressReason,
    };
  }

  // 2. Stale older failure / retired alert: NEVER reopen a newer successful build!
  if (
    ledgerResult &&
    !ledgerResult.accepted &&
    (ledgerResult.reason === "stale_build_revision" ||
      ledgerResult.reason === "stale_log_timestamp" ||
      ledgerResult.reason === "retired_alert_resurrection_blocked")
  ) {
    const preservedStatus = ledgerResult.target?.status ?? "succeeded";
    const suppressReason = `Suppressed older ${targetName} build log (${ledgerResult.reason}); newer ${preservedStatus} build preserved.`;
    return {
      ok: false,
      status: "unknown",
      project,
      targetName,
      branch: branchProvenance.branch,
      currentHeadBranch: branchProvenance.currentHeadBranch,
      branchAttribution: branchProvenance.branchAttribution,
      branchMismatched: false,
      staleRejected: true,
      logFile,
      parseResult,
      firstError: null,
      ledgerResult,
      attentionSummary: attentionSummaryBase,
      summary: `Ignored older ${project.projectName} ${targetName} build log (${ledgerResult.reason}): newer ${targetName} status (${preservedStatus}) remains intact.`,
      reason: ledgerResult.reason,
      notificationDeliveryStatus: "suppressed",
      delivered: false,
      notificationDeliveryReason: suppressReason,
    };
  }

  // Update Shared Attention with the active project + failing source file:line
  if (ctx.sharedAttention) {
    ctx.sharedAttention.setUnrealBuildContext({
      projectPath: project.projectPath,
      ...(firstError?.file ? { file: firstError.file } : {}),
      ...(firstError ? { line: firstError.line, column: firstError.column } : {}),
    });
  }

  // Navigate editor straight to the first root-cause error inside the project workspace
  let navigation: IdeOpenLocationResponse | undefined;
  if (
    ctx.ideBridge &&
    firstError &&
    firstError.file &&
    isPathInsideWorkspace(firstError.file, project.projectDir)
  ) {
    navigation = await ctx.ideBridge.openLocation({
      workspace: project.projectDir,
      file: firstError.file,
      line: firstError.line,
      column: firstError.column,
    });
  }

  // Optionally arm the next-build watcher
  const shouldWatch = ctx.watchNext ?? Boolean(ctx.proactiveEngine || ctx.onNextBuild);
  let watcher: TWatcher | undefined;
  if (shouldWatch) {
    watcher = await startWatcher({
      projectPath: project.projectPath,
      ...(ctx.proactiveEngine ? { proactiveEngine: ctx.proactiveEngine } : {}),
      ...(ctx.sharedAttention ? { sharedAttention: ctx.sharedAttention } : {}),
      ...(ctx.projectWatchLedger ? { projectWatchLedger: ctx.projectWatchLedger } : {}),
      ...(ctx.targetName ? { targetName: ctx.targetName } : {}),
      ...(ctx.branch ? { branch: ctx.branch } : {}),
      ...(ctx.commitSha ? { commitSha: ctx.commitSha } : {}),
      ...(ctx.pollIntervalMs !== undefined ? { pollIntervalMs: ctx.pollIntervalMs } : {}),
      ...(ctx.notify ? { notify: ctx.notify } : {}),
      ...(ctx.handsOff ? { handsOff: ctx.handsOff } : {}),
      ...(ctx.doNotDisturb ? { doNotDisturb: ctx.doNotDisturb } : {}),
      ...(ctx.isGameMode ? { isGameMode: ctx.isGameMode } : {}),
      ...(ctx.onNextBuild ? { onBuildDetected: ctx.onNextBuild } : {}),
    });
  }

  const attentionSummary =
    ctx.sharedAttention?.resolveDeicticThis("this").summary ??
    `Looking at ${project.projectName}.uproject`;

  // 3. Check unresolved sibling failures BEFORE emitting any all-clear green summary!
  const unresolvedSiblingFailures =
    parseResult.status === "green" &&
    ctx.projectWatchLedger &&
    !ctx.projectWatchLedger.isLocked()
      ? ctx.projectWatchLedger.getUnresolvedSiblingFailures({
          canonicalPath: project.projectDir,
          excludeTargetName: targetName,
          ...(branchProvenance.branch ? { branch: branchProvenance.branch } : {}),
        })
      : [];
  const allClearSuppressed =
    parseResult.status === "green" && unresolvedSiblingFailures.length > 0;

  let summary: string;
  if (parseResult.status === "red" && firstError) {
    const loc = firstError.relativeFile
      ? `${firstError.relativeFile}:${firstError.line}:${firstError.column}`
      : firstError.file
        ? `${basename(firstError.file)}:${firstError.line}:${firstError.column}`
        : firstError.phase;
    const codePart = firstError.code ? ` [${firstError.code}]` : "";
    const navPart = navigation?.ok ? ` Opened in VS Code at line ${navigation.line}.` : "";
    const watchPart = watcher ? " Watching Saved/Logs for the next build." : "";
    summary = `${project.projectName} build failed (${firstError.phase}) at ${loc}${codePart}: ${firstError.message}.${navPart}${watchPart}`;
  } else if (parseResult.status === "green") {
    summary = allClearSuppressed
      ? formatPartialTargetSuccessSummary(
          project.projectName,
          targetName,
          unresolvedSiblingFailures,
        )
      : `${project.projectName}'s latest build succeeded cleanly.`;
  } else {
    summary = `No conclusive build failure was found in ${basename(logFile)} for ${project.projectName}.`;
  }

  // 4. Honest notification delivery tracking (rejected / suppressed NEVER recorded as delivered).
  const handsOffActive = ctx.handsOff?.() === true;
  const gameModeActive =
    ctx.isGameMode?.() === true ||
    ledgerResult?.heldDuringGame === true ||
    ctx.projectWatchLedger?.isGameModeActive() === true;
  const dndActive = ctx.doNotDisturb?.() === true;

  let deliveryRecord: BuildNotificationDeliveryRecord;
  if (handsOffActive) {
    deliveryRecord = normalizeBuildNotificationOutcome(null, {
      suppressedReason: "Hands-Off is active.",
    });
  } else if (gameModeActive) {
    deliveryRecord = normalizeBuildNotificationOutcome(null, {
      suppressedReason: "Held quietly during protected Game Mode.",
    });
  } else if (dndActive) {
    deliveryRecord = normalizeBuildNotificationOutcome(null, {
      suppressedReason: "Do Not Disturb is active.",
    });
  } else if (ctx.notify && (parseResult.status === "red" || parseResult.status === "green")) {
    const title =
      parseResult.status === "red"
        ? `${project.projectName} ${targetName} build failed`
        : allClearSuppressed
          ? `${project.projectName} ${targetName} succeeded (${unresolvedSiblingFailures.map((s) => s.targetName).join(", ")} still failed)`
          : `${project.projectName} ${targetName} build succeeded`;
    try {
      const rawOutcome = await ctx.notify({
        projectId: ledgerResult?.project?.projectId,
        projectName: project.projectName,
        targetName,
        status: parseResult.status,
        title,
        summary,
        alertId: ledgerResult?.alertId ?? null,
        branch: branchProvenance.branch,
      });
      deliveryRecord = normalizeBuildNotificationOutcome(rawOutcome);
    } catch (notifyErr) {
      deliveryRecord = normalizeBuildNotificationOutcome(
        notifyErr instanceof Error ? notifyErr : new Error(String(notifyErr)),
      );
    }
  } else {
    deliveryRecord = {
      notificationDeliveryStatus: "not_attempted",
      delivered: false,
      recordedAtMs: Date.now(),
    };
  }

  if (
    ctx.projectWatchLedger &&
    !ctx.projectWatchLedger.isLocked() &&
    (parseResult.status === "red" || parseResult.status === "green") &&
    (ctx.notify || deliveryRecord.notificationDeliveryStatus === "suppressed")
  ) {
    await ctx.projectWatchLedger
      .recordNotificationDelivery({
        canonicalPath: project.projectDir,
        targetName,
        status: deliveryRecord.notificationDeliveryStatus,
        delivered: deliveryRecord.delivered,
        ...(deliveryRecord.reason ? { reason: deliveryRecord.reason } : {}),
      })
      .catch(() => undefined);
  }

  return {
    ok: parseResult.status === "red" ? Boolean(firstError) : parseResult.status === "green",
    status: parseResult.status,
    project,
    targetName,
    branch: branchProvenance.branch,
    currentHeadBranch: branchProvenance.currentHeadBranch,
    branchAttribution: branchProvenance.branchAttribution,
    branchMismatched: false,
    ...(allClearSuppressed ? { allClearSuppressed: true, unresolvedSiblingFailures } : {}),
    notificationDeliveryStatus: deliveryRecord.notificationDeliveryStatus,
    delivered: deliveryRecord.delivered,
    ...(deliveryRecord.reason ? { notificationDeliveryReason: deliveryRecord.reason } : {}),
    logFile,
    parseResult,
    firstError,
    ...(navigation ? { navigation } : {}),
    ...(ledgerResult ? { ledgerResult } : {}),
    attentionSummary,
    summary,
    ...(watcher ? { watcher } : {}),
  };
}

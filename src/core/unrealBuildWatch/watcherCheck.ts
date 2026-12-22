import { createHash } from "node:crypto";
import { statSync } from "node:fs";
import { basename } from "node:path";
import type { ProactiveEvaluationResult } from "../proactiveTuning.ts";
import {
  formatPartialTargetSuccessSummary,
  normalizeBuildNotificationOutcome,
  resolveBuildLogBranchProvenance,
  type BuildNotificationDeliveryRecord,
  type ProjectWatchRecordBuildResult,
} from "../projectWatchLedger.ts";
import {
  MAX_UNREAL_LOG_TAIL_BYTES,
  extractLatestBuildSegmentInfo,
  parseUnrealBuildLogImpl,
  readLogTail,
} from "./logParsing.ts";
import type {
  UnrealBuildStatus,
  UnrealProjectInfo,
  UnrealWatchedBuildEvent,
  WatchNextBuildOptions,
} from "./types.ts";

export interface LogBaseline {
  size: number;
  mtimeMs: number;
  buildSegmentHash: string;
  segmentStartLine: number;
  segmentHeaderLine: string;
  segmentChars: number;
  segmentFullHash: string;
  status: UnrealBuildStatus;
}

export async function snapshotWatcherBaselineImpl(params: {
  files: readonly string[];
  project: UnrealProjectInfo;
  options: WatchNextBuildOptions;
  baselines: Map<string, LogBaseline>;
  targetMonotonicState: Map<string, { status: UnrealBuildStatus; logTimestampMs: number }>;
}): Promise<void> {
  const { files, project, options, baselines, targetMonotonicState } = params;
  for (const file of files) {
    try {
      const st = statSync(file);
      const text = await readLogTail(file);
      const segInfo = extractLatestBuildSegmentInfo(text);
      const parsed = parseUnrealBuildLogImpl(text, {
        projectDir: project.projectDir,
        logFileName: basename(file),
      });
      baselines.set(file, {
        size: st.size,
        mtimeMs: st.mtimeMs,
        buildSegmentHash: parsed.buildSegmentHash,
        segmentStartLine: parsed.segmentStartLine,
        segmentHeaderLine: parsed.segmentHeaderLine,
        segmentChars: segInfo.segment.length,
        segmentFullHash: createHash("sha256").update(segInfo.segment, "utf8").digest("hex"),
        status: parsed.status,
      });
      if (parsed.status === "green" || parsed.status === "red") {
        const targetKey = (parsed.targetName ?? options.targetName ?? "Editor").toLowerCase();
        const ts = Math.trunc(st.mtimeMs);
        const prev = targetMonotonicState.get(targetKey);
        if (!prev || ts > prev.logTimestampMs) {
          targetMonotonicState.set(targetKey, { status: parsed.status, logTimestampMs: ts });
        }
      }
    } catch {
      // ignore transient read error
    }
  }
}

export async function evaluateWatchedBuildLogImpl(params: {
  file: string;
  project: UnrealProjectInfo;
  options: WatchNextBuildOptions;
  baselines: Map<string, LogBaseline>;
  targetMonotonicState: Map<string, { status: UnrealBuildStatus; logTimestampMs: number }>;
  isRunning: () => boolean;
}): Promise<UnrealWatchedBuildEvent | null> {
  const { file, project, options, baselines, targetMonotonicState, isRunning } = params;
  let st;
  try {
    st = statSync(file);
  } catch {
    return null;
  }
  const prev = baselines.get(file);
  if (prev && prev.size === st.size && prev.mtimeMs === st.mtimeMs) {
    return null;
  }

  let text: string;
  try {
    text = await readLogTail(file);
  } catch {
    return null;
  }
  if (!isRunning()) return null;

  const segInfo = extractLatestBuildSegmentInfo(text);
  const parsed = parseUnrealBuildLogImpl(text, {
    projectDir: project.projectDir,
    logFileName: basename(file),
  });
  const nextBaseline: LogBaseline = {
    size: st.size,
    mtimeMs: st.mtimeMs,
    buildSegmentHash: parsed.buildSegmentHash,
    segmentStartLine: parsed.segmentStartLine,
    segmentHeaderLine: parsed.segmentHeaderLine,
    segmentChars: segInfo.segment.length,
    segmentFullHash: createHash("sha256").update(segInfo.segment, "utf8").digest("hex"),
    status: parsed.status,
  };

  const sameSegment =
    prev !== undefined &&
    prev.buildSegmentHash === parsed.buildSegmentHash &&
    (prev.segmentStartLine === parsed.segmentStartLine ||
      st.size > MAX_UNREAL_LOG_TAIL_BYTES);
  if (sameSegment) {
    baselines.set(file, nextBaseline);
    return null;
  }

  if (parsed.status === "unknown") {
    baselines.set(file, nextBaseline);
    return null;
  }

  // Suppress duplicate emissions ONLY when trailing lines were genuinely appended to the
  // SAME build run (verified by exact prefix hash match), NEVER when a log file was
  // overwritten with a fresh build at line 0 of equal or larger size!
  const prefixMatchesPrev =
    prev !== undefined &&
    prev.segmentChars > 0 &&
    segInfo.segment.length >= prev.segmentChars &&
    createHash("sha256")
      .update(segInfo.segment.slice(0, prev.segmentChars), "utf8")
      .digest("hex") === prev.segmentFullHash;
  const sameStreamedBuildRun =
    prev !== undefined &&
    prev.status === parsed.status &&
    prev.segmentStartLine === parsed.segmentStartLine &&
    prev.segmentHeaderLine === parsed.segmentHeaderLine &&
    st.size >= prev.size &&
    prefixMatchesPrev;
  if (sameStreamedBuildRun) {
    baselines.set(file, nextBaseline);
    return null;
  }

  baselines.set(file, nextBaseline);
  if (!isRunning()) return null;

  const targetName = parsed.targetName ?? options.targetName ?? "Editor";
  const logTimestampMs = Math.trunc(st.mtimeMs);
  const ledgerCheckoutTs = options.projectWatchLedger?.getBranchCheckoutTimestampMs({
    canonicalPath: project.projectDir,
  });
  const branchProvenance = resolveBuildLogBranchProvenance({
    projectDir: project.projectDir,
    logText: text,
    logTimestampMs,
    explicitBranch: options.branch,
    explicitCommitSha: options.commitSha,
    ...(ledgerCheckoutTs !== undefined ? { branchCheckoutTimestampMs: ledgerCheckoutTs } : {}),
  });
  // Never attribute an offline/pre-switch historical log to the newly checked-out branch!
  if (branchProvenance.mismatchedWithHead) {
    return null;
  }
  // Standalone monotonic guard: an older/same-timestamp failure NEVER reopens a newer green build!
  const targetKeyLower = targetName.toLowerCase();
  const prevMonotonic = targetMonotonicState.get(targetKeyLower);
  if (
    prevMonotonic &&
    prevMonotonic.status === "green" &&
    parsed.status === "red" &&
    logTimestampMs <= prevMonotonic.logTimestampMs
  ) {
    return null;
  }
  if (prevMonotonic && logTimestampMs < prevMonotonic.logTimestampMs) {
    return null;
  }

  let ledgerResult: ProjectWatchRecordBuildResult | undefined;
  if (options.projectWatchLedger && !options.projectWatchLedger.isLocked()) {
    const err = parsed.firstError;
    ledgerResult = await options.projectWatchLedger.recordBuild({
      canonicalPath: project.projectDir,
      displayName: project.projectName,
      targetName,
      status: parsed.status === "red" ? "failed" : "succeeded",
      logTimestampMs,
      ...(branchProvenance.branch ? { branch: branchProvenance.branch } : {}),
      ...(branchProvenance.commitSha ? { commitSha: branchProvenance.commitSha } : {}),
      branchAttribution: branchProvenance.branchAttribution,
      historicalBranchMismatch: branchProvenance.mismatchedWithHead,
      firstError: err
        ? {
            file: err.relativeFile ?? err.file,
            line: err.line,
            column: err.column,
            ...(err.code ? { code: err.code } : {}),
            message: err.message,
          }
        : null,
    });
    // Reject stale/out-of-branch/duplicate build logs cleanly so they NEVER trigger false alerts.
    if (!ledgerResult.accepted) {
      return null;
    }
  }
  targetMonotonicState.set(targetKeyLower, {
    status: parsed.status,
    logTimestampMs,
  });

  if (parsed.status === "red" && parsed.firstError?.file && options.sharedAttention) {
    options.sharedAttention.setUnrealBuildContext(
      {
        projectPath: project.projectPath,
        file: parsed.firstError.file,
        line: parsed.firstError.line,
        column: parsed.firstError.column,
      },
      { background: true },
    );
  }

  // Check sibling targets before emitting any all-clear green summary!
  const unresolvedSiblingFailures =
    parsed.status === "green" &&
    options.projectWatchLedger &&
    !options.projectWatchLedger.isLocked()
      ? options.projectWatchLedger.getUnresolvedSiblingFailures({
          canonicalPath: project.projectDir,
          excludeTargetName: targetName,
          ...(branchProvenance.branch ? { branch: branchProvenance.branch } : {}),
        })
      : [];
  const allClearSuppressed =
    parsed.status === "green" && unresolvedSiblingFailures.length > 0;

  const err = parsed.firstError;
  const loc = err
    ? `${err.relativeFile ?? basename(err.file)}:${err.line}:${err.column}`
    : "";
  const eventSummary =
    parsed.status === "red"
      ? err
        ? `${project.projectName} (${err.phase}) failed at ${loc}: ${err.message}`
        : `${project.projectName} build failed.`
      : allClearSuppressed
        ? formatPartialTargetSuccessSummary(
            project.projectName,
            targetName,
            unresolvedSiblingFailures,
          )
        : `${project.projectName} build succeeded (green).`;
  const eventTitle =
    parsed.status === "red"
      ? `${project.projectName} build failed`
      : allClearSuppressed
        ? `${project.projectName} ${targetName} succeeded (${unresolvedSiblingFailures.map((s) => s.targetName).join(", ")} still failed)`
        : `${project.projectName} build succeeded`;

  const handsOffActive = options.handsOff?.() === true;
  const dndActive = options.doNotDisturb?.() === true;
  const holdQuiet =
    ledgerResult?.announcementAction === "held_quiet_in_game" ||
    options.isGameMode?.() === true ||
    options.projectWatchLedger?.isGameModeActive() === true;

  let evaluation: ProactiveEvaluationResult | undefined;
  if (options.proactiveEngine && !holdQuiet && !handsOffActive) {
    evaluation = options.proactiveEngine.evaluateEvent({
      category: "build_result",
      title: eventTitle,
      summary: eventSummary,
      streakKey: options.projectWatchLedger
        ? `${project.projectName}:${targetName}`
        : project.projectName,
      outcome: allClearSuppressed ? "info" : parsed.status,
      metadata: {
        projectName: project.projectName,
        projectPath: project.projectPath,
        targetName,
        logFile: file,
        ...(allClearSuppressed
          ? {
              allClearSuppressed: true,
              unresolvedSiblingFailures: unresolvedSiblingFailures.map((f) => ({
                targetName: f.targetName,
                fileLine: f.fileLine,
              })),
            }
          : {}),
        ...(err
          ? {
              file: err.file,
              relativeFile: err.relativeFile,
              line: err.line,
              column: err.column,
              phase: err.phase,
              code: err.code,
            }
          : {}),
      },
    });
  }

  // Honest notification delivery tracking: rejected/suppressed NEVER recorded as delivered.
  let deliveryRecord: BuildNotificationDeliveryRecord;
  if (handsOffActive) {
    deliveryRecord = normalizeBuildNotificationOutcome(null, {
      suppressedReason: "Hands-Off is active.",
    });
  } else if (holdQuiet) {
    deliveryRecord = normalizeBuildNotificationOutcome(null, {
      suppressedReason: "Held quietly during protected Game Mode.",
    });
  } else if (dndActive) {
    deliveryRecord = normalizeBuildNotificationOutcome(null, {
      suppressedReason: "Do Not Disturb is active.",
    });
  } else if (evaluation && evaluation.action !== "emit") {
    deliveryRecord = normalizeBuildNotificationOutcome(null, {
      suppressedReason: evaluation.reason,
    });
  } else if (options.notify) {
    try {
      const rawOutcome = await options.notify({
        projectId: ledgerResult?.project?.projectId,
        projectName: project.projectName,
        targetName,
        status: parsed.status,
        title: eventTitle,
        summary: eventSummary,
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
    options.projectWatchLedger &&
    !options.projectWatchLedger.isLocked() &&
    (options.notify || deliveryRecord.notificationDeliveryStatus === "suppressed")
  ) {
    await options.projectWatchLedger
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
    project: { ...project },
    logFile: file,
    parseResult: parsed,
    targetName,
    branch: branchProvenance.branch,
    branchAttribution: branchProvenance.branchAttribution,
    summary: eventSummary,
    ...(allClearSuppressed ? { allClearSuppressed: true, unresolvedSiblingFailures } : {}),
    notificationDeliveryStatus: deliveryRecord.notificationDeliveryStatus,
    delivered: deliveryRecord.delivered,
    ...(deliveryRecord.reason ? { notificationDeliveryReason: deliveryRecord.reason } : {}),
    ...(ledgerResult ? { ledgerResult } : {}),
    ...(evaluation ? { evaluation } : {}),
  };
}

import { randomUUID } from "node:crypto";
import { withoutSecrets } from "../secrets.ts";
import { compareRuntimeSemver, parseRuntimeSemver, type UpdateFloorStore } from "../signedRuntimeManifest.ts";
import { MAX_BLOCKED_VERSIONS, MAX_ROLLBACK_HISTORY } from "./schemas.ts";
import type {
  BootCrashCheckOutcome,
  BootHealthCheckResult,
  RollbackEvent,
  SafeModeRollbackNotice,
  SignedUpdaterState,
  SignedUpdaterStatus,
} from "./types.ts";

export interface BootHealthOpsContext {
  currentVersionDefault: string;
  nowMs: () => number;
  floorStore: UpdateFloorStore;
  applyRollbackHook?: (event: RollbackEvent) => Promise<void> | void;
  recordBootAttempt: (options: { version: string; nowMs?: number }) => Promise<BootCrashCheckOutcome>;
  recordRapidCrash: (options?: { nowMs?: number; reason?: string }) => Promise<BootCrashCheckOutcome>;
  markExternalBootHealthy: () => Promise<unknown>;
  getSafeModeNotice: () => Promise<SafeModeRollbackNotice | null>;
  saveState: (state: SignedUpdaterState) => Promise<SignedUpdaterState>;
  formatStatus: (
    state: SignedUpdaterState,
    safeModeRollbackNotice?: SafeModeRollbackNotice | null,
  ) => SignedUpdaterStatus;
}

export async function runExecuteRollback(
  ctx: BootHealthOpsContext,
  state: SignedUpdaterState,
  reason: string,
): Promise<RollbackEvent> {
  const failedVersion = state.pendingActivation?.version ?? state.currentVersion;
  const targetVersion =
    state.pendingActivation?.previousVersion ?? state.previousVersion ?? ctx.currentVersionDefault;
  const targetArtifactPath =
    state.pendingActivation?.previousArtifactPath ?? state.previousArtifactPath ?? null;

  if (
    failedVersion !== targetVersion &&
    !state.blockedVersions.includes(failedVersion) &&
    parseRuntimeSemver(failedVersion)
  ) {
    state.blockedVersions.push(failedVersion);
    if (state.blockedVersions.length > MAX_BLOCKED_VERSIONS) {
      state.blockedVersions.splice(0, state.blockedVersions.length - MAX_BLOCKED_VERSIONS);
    }
  }

  const event: RollbackEvent = {
    id: `rb-${randomUUID().slice(0, 12)}`,
    at: new Date(ctx.nowMs()).toISOString(),
    failedVersion,
    rolledBackToVersion: targetVersion,
    rolledBackToArtifactPath: targetArtifactPath,
    channel: state.channel,
    attempts: Math.max(state.pendingBootAttempts, state.failedBootCount),
    maxBootFailures: state.maxBootFailures,
    reason: withoutSecrets(reason).slice(0, 400),
  };

  if (ctx.applyRollbackHook) {
    await ctx.applyRollbackHook({ ...event });
  }

  state.currentVersion = targetVersion;
  state.currentArtifactPath = targetArtifactPath;
  // Clear previousVersion/previousArtifactPath after rollback so a second rollback cannot
  // self-rollback and quarantine the healthy restored version.
  state.previousVersion = null;
  state.previousArtifactPath = null;
  state.pendingActivation = null;
  state.stagedUpdate = null;
  state.pendingBootAttempts = 0;
  state.failedBootCount = 0;
  state.bootInProgress = false;
  state.bootHealthy = true;
  state.rollbackHistory.push(event);
  if (state.rollbackHistory.length > MAX_ROLLBACK_HISTORY) {
    state.rollbackHistory.splice(0, state.rollbackHistory.length - MAX_ROLLBACK_HISTORY);
  }

  await ctx.saveState(state);
  return event;
}

export async function runRecordBootStartup(
  ctx: BootHealthOpsContext,
  state: SignedUpdaterState,
): Promise<BootHealthCheckResult> {
  const externalCheck = await ctx.recordBootAttempt({
    version: state.pendingActivation?.version ?? state.currentVersion,
  });

  if (!state.pendingActivation || state.bootHealthy) {
    if (externalCheck.rollbackTriggered && externalCheck.safeModeNotice) {
      const event = await runExecuteRollback(ctx, state, externalCheck.safeModeNotice.reason);
      return {
        action: "rolled-back",
        currentVersion: event.rolledBackToVersion,
        pendingBootAttempts: 0,
        failedBootCount: 0,
        maxBootFailures: state.maxBootFailures,
        rolledBack: true,
        rollbackEvent: event,
        quarantinedVersion: externalCheck.safeModeNotice.failedVersion,
        safeModeNotice: externalCheck.safeModeNotice,
      };
    }
    return {
      action: "healthy-no-pending",
      currentVersion: state.currentVersion,
      pendingBootAttempts: state.pendingBootAttempts,
      failedBootCount: state.failedBootCount,
      maxBootFailures: state.maxBootFailures,
      rolledBack: false,
      rollbackEvent: null,
      quarantinedVersion: null,
      safeModeNotice: externalCheck.safeModeNotice,
    };
  }

  if (state.bootInProgress) {
    state.failedBootCount += 1;
  }

  if (externalCheck.rollbackTriggered || state.failedBootCount >= state.maxBootFailures) {
    const failedVer = state.pendingActivation.version;
    const reason =
      externalCheck.safeModeNotice?.reason ??
      `Automatic boot-health rollback: v${failedVer} failed to reach healthy startup across ${state.failedBootCount}/${state.maxBootFailures} boot attempts.`;
    const event = await runExecuteRollback(ctx, state, reason);
    let safeModeNotice = externalCheck.safeModeNotice;
    if (!safeModeNotice) {
      const triggered = await ctx.recordRapidCrash({ reason });
      safeModeNotice = triggered.safeModeNotice;
    }
    return {
      action: "rolled-back",
      currentVersion: event.rolledBackToVersion,
      pendingBootAttempts: 0,
      failedBootCount: 0,
      maxBootFailures: state.maxBootFailures,
      rolledBack: true,
      rollbackEvent: event,
      quarantinedVersion: failedVer,
      safeModeNotice,
    };
  }

  state.pendingBootAttempts += 1;
  state.bootInProgress = true;
  await ctx.saveState(state);

  return {
    action: "boot-attempt-recorded",
    currentVersion: state.currentVersion,
    pendingBootAttempts: state.pendingBootAttempts,
    failedBootCount: state.failedBootCount,
    maxBootFailures: state.maxBootFailures,
    rolledBack: false,
    rollbackEvent: null,
    quarantinedVersion: null,
    safeModeNotice: externalCheck.safeModeNotice,
  };
}

export async function runRecordBootFailure(
  ctx: BootHealthOpsContext,
  state: SignedUpdaterState,
  reason: string,
): Promise<BootHealthCheckResult> {
  if (!state.pendingActivation || state.bootHealthy) {
    return {
      action: "healthy-no-pending",
      currentVersion: state.currentVersion,
      pendingBootAttempts: state.pendingBootAttempts,
      failedBootCount: state.failedBootCount,
      maxBootFailures: state.maxBootFailures,
      rolledBack: false,
      rollbackEvent: null,
      quarantinedVersion: null,
    };
  }

  state.failedBootCount += 1;
  state.bootInProgress = false;
  const extCrash = await ctx.recordRapidCrash({ reason });

  if (extCrash.rollbackTriggered || state.failedBootCount >= state.maxBootFailures) {
    const failedVer = state.pendingActivation.version;
    const event = await runExecuteRollback(
      ctx,
      state,
      extCrash.safeModeNotice?.reason ??
        `Automatic boot-health rollback after ${state.failedBootCount}/${state.maxBootFailures} boot failures: ${reason}`,
    );
    return {
      action: "rolled-back",
      currentVersion: event.rolledBackToVersion,
      pendingBootAttempts: 0,
      failedBootCount: 0,
      maxBootFailures: state.maxBootFailures,
      rolledBack: true,
      rollbackEvent: event,
      quarantinedVersion: failedVer,
      safeModeNotice: extCrash.safeModeNotice,
    };
  }

  await ctx.saveState(state);
  return {
    action: "boot-attempt-recorded",
    currentVersion: state.currentVersion,
    pendingBootAttempts: state.pendingBootAttempts,
    failedBootCount: state.failedBootCount,
    maxBootFailures: state.maxBootFailures,
    rolledBack: false,
    rollbackEvent: null,
    quarantinedVersion: null,
    safeModeNotice: extCrash.safeModeNotice,
  };
}

export async function runMarkBootHealthy(
  ctx: BootHealthOpsContext,
  state: SignedUpdaterState,
): Promise<SignedUpdaterStatus> {
  const pending = state.pendingActivation;
  if (pending) {
    const existingFloor = await ctx.floorStore.load();
    const nextMinVersion =
      existingFloor && compareRuntimeSemver(existingFloor.minInstalledVersion, pending.version) > 0
        ? existingFloor.minInstalledVersion
        : pending.version;
    await ctx.floorStore.advanceFloor({
      sequenceNumber: pending.sequenceNumber,
      rootSequenceNumber: pending.rootSequenceNumber ?? pending.sequenceNumber,
      minInstalledVersion: nextMinVersion,
      lastManifestIssuedAt: pending.issuedAt,
    });
  }
  await ctx.markExternalBootHealthy();
  const notice = await ctx.getSafeModeNotice();
  if (
    pending !== null ||
    !state.bootHealthy ||
    state.bootInProgress ||
    state.pendingBootAttempts > 0 ||
    state.failedBootCount > 0
  ) {
    state.pendingActivation = null;
    state.pendingBootAttempts = 0;
    state.failedBootCount = 0;
    state.bootInProgress = false;
    state.bootHealthy = true;
    const saved = await ctx.saveState(state);
    return ctx.formatStatus(saved, notice);
  }
  return ctx.formatStatus(state, notice);
}

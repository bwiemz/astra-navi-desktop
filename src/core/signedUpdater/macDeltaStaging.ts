import { randomUUID } from "node:crypto";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { withoutSecrets } from "../secrets.ts";
import {
  compareRuntimeSemver,
  downloadPinnedArtifact,
  stageVerifiedBytesAtomically,
  verifyBytesSha256,
  type PinnedOriginRule,
  type SignedRuntimeArtifact,
  type UpdateFloorStore,
} from "../signedRuntimeManifest.ts";
import type { ManagedDistributionChannel } from "../updateCheck.ts";
import { findUpdateRollback } from "../updateFloor.ts";
import { isPrereleaseVersion, safeStagedFilename } from "./helpers.ts";
import { DeltaFallbackAuditEventSchema, MAX_DELTA_FALLBACK_HISTORY } from "./schemas.ts";
import type {
  DeltaFallbackAuditEvent,
  SignedUpdaterOptions,
  SignedUpdaterState,
  StageMacBinaryDeltaInput,
  StageMacBinaryDeltaOutcome,
  StagedUpdateRecord,
  VerifyMacDeltaFeedResult,
} from "./types.ts";

export interface MacDeltaStagingContext {
  options: SignedUpdaterOptions;
  platform: NodeJS.Platform;
  nowMs: () => number;
  trustedKeysPem: readonly string[];
  floorStore: UpdateFloorStore;
  managedDistribution: () => ManagedDistributionChannel;
  isDisabledByDistribution: () => boolean;
  resolveSafeStagingDir: () => Promise<string>;
  saveState: (state: SignedUpdaterState) => Promise<SignedUpdaterState>;
  verifyFeed: (
    rawFeed: unknown,
    options?: {
      trustedPublicKeysPem?: readonly string[];
      currentVersion?: string;
      pinnedOrigins?: readonly PinnedOriginRule[];
      nowMs?: () => number;
    },
  ) => VerifyMacDeltaFeedResult;
  verifyPackageSignature: (
    deltaBytes: Uint8Array,
    signatureBase64: string,
    trustedPublicKeysPem?: readonly string[],
  ) => boolean;
  applyPatch: (
    baseBytes: Uint8Array,
    deltaBytes: Uint8Array,
  ) => { ok: true; targetBytes: Buffer; targetSha256: string } | { ok: false; code: string; reason: string };
}

export async function runStageMacBinaryDeltaUpdate(
  ctx: MacDeltaStagingContext,
  state: SignedUpdaterState,
  input: StageMacBinaryDeltaInput,
): Promise<StageMacBinaryDeltaOutcome> {
  if (ctx.isDisabledByDistribution()) {
    return {
      ok: false,
      code: "CHANNEL_DISABLED",
      reason: `In-app updates are disabled on ${ctx.managedDistribution()} distribution channel.`,
      fallbackTriggered: false,
      fallbackAudit: null,
    };
  }

  const floorState = await ctx.floorStore.load();
  const verifiedFeed = ctx.verifyFeed(input.rawFeed, {
    trustedPublicKeysPem: ctx.trustedKeysPem,
    currentVersion: state.currentVersion,
    ...(ctx.options.pinnedArtifactOrigins?.app
      ? { pinnedOrigins: ctx.options.pinnedArtifactOrigins.app }
      : {}),
    nowMs: ctx.nowMs,
  });
  if (!verifiedFeed.ok) {
    return {
      ok: false,
      code: verifiedFeed.code,
      reason: verifiedFeed.reason,
      fallbackTriggered: false,
      fallbackAudit: null,
    };
  }
  const { feed } = verifiedFeed;
  // The feed is signed by the release key and carries no weekly timestamp of its own.
  const rollback = floorState
    ? findUpdateRollback(
        floorState,
        { version: feed.version, rootSequenceNumber: feed.sequenceNumber },
        state.currentVersion,
      )
    : null;
  if (rollback) {
    return {
      ok: false,
      code: rollback.code,
      reason: `macOS delta feed: ${rollback.reason}`,
      fallbackTriggered: false,
      fallbackAudit: null,
    };
  }
  if (state.channel === "stable" && isPrereleaseVersion(feed.version)) {
    return {
      ok: false,
      code: "PRERELEASE_BLOCKED_ON_STABLE",
      reason: `Refused prerelease macOS delta feed v${feed.version} on "stable" channel.`,
      fallbackTriggered: false,
      fallbackAudit: null,
    };
  }
  if (compareRuntimeSemver(feed.version, state.currentVersion) <= 0) {
    return {
      ok: false,
      code: "ALREADY_UP_TO_DATE",
      reason: `macOS delta feed v${feed.version} is not newer than installed v${state.currentVersion}.`,
      fallbackTriggered: false,
      fallbackAudit: null,
    };
  }
  if (state.blockedVersions.includes(feed.version)) {
    return {
      ok: false,
      code: "VERSION_QUARANTINED",
      reason: `Refused quarantined macOS version v${feed.version}.`,
      fallbackTriggered: false,
      fallbackAudit: null,
    };
  }

  const matchingDelta = feed.deltas.find((d) => d.fromVersion === state.currentVersion) ?? null;

  let verifiedZipBytes: Uint8Array | null = null;
  let usedDelta = false;
  let deltaFailure: {
    stage: DeltaFallbackAuditEvent["failureStage"];
    code: string;
    reason: string;
    deltaUrl: string;
  } | null = null;

  if (matchingDelta && input.baseArchiveBytes) {
    let rawDeltaBytes: Uint8Array | null = input.deltaBytes ?? null;
    if (!rawDeltaBytes) {
      const downloadedDelta = await downloadPinnedArtifact({
        url: matchingDelta.deltaUrl,
        expectedSha256: matchingDelta.deltaSha256,
        kind: "app",
        ...(ctx.options.pinnedArtifactOrigins?.app
          ? { pinnedOrigins: ctx.options.pinnedArtifactOrigins.app }
          : {}),
        ...(ctx.options.allowedRedirectOrigins
          ? { allowedRedirectOrigins: ctx.options.allowedRedirectOrigins }
          : {}),
        ...(ctx.options.fetchImpl ? { fetchImpl: ctx.options.fetchImpl } : {}),
      });
      if (!downloadedDelta.ok) {
        deltaFailure = {
          stage: downloadedDelta.code === "SHA256_MISMATCH" ? "delta-sha256" : "delta-download",
          code: downloadedDelta.code,
          reason: downloadedDelta.reason,
          deltaUrl: matchingDelta.deltaUrl,
        };
      } else {
        rawDeltaBytes = downloadedDelta.bytes;
      }
    }

    if (rawDeltaBytes && !deltaFailure) {
      const requireSig =
        input.requireDeltaSignature !== false || matchingDelta.deltaSignature !== undefined;
      if (requireSig) {
        const sigOk =
          typeof matchingDelta.deltaSignature === "string" &&
          ctx.verifyPackageSignature(
            rawDeltaBytes,
            matchingDelta.deltaSignature,
            ctx.trustedKeysPem,
          );
        if (!sigOk) {
          deltaFailure = {
            stage: "delta-signature",
            code: "DELTA_SIGNATURE_FAILED",
            reason: "Squirrel.Mac .delta package failed Ed25519 signature verification.",
            deltaUrl: matchingDelta.deltaUrl,
          };
        }
      }
    }

    if (rawDeltaBytes && !deltaFailure) {
      const deltaHash = verifyBytesSha256(rawDeltaBytes, matchingDelta.deltaSha256);
      if (!deltaHash.ok) {
        deltaFailure = {
          stage: "delta-sha256",
          code: "DELTA_SHA256_MISMATCH",
          reason: deltaHash.reason ?? "Squirrel.Mac .delta package failed SHA-256 verification.",
          deltaUrl: matchingDelta.deltaUrl,
        };
      }
    }

    if (rawDeltaBytes && !deltaFailure) {
      const applied = input.applyDelta
        ? await input.applyDelta(input.baseArchiveBytes, rawDeltaBytes)
        : ctx.applyPatch(input.baseArchiveBytes, rawDeltaBytes);
      if (!applied.ok) {
        deltaFailure = {
          stage: "delta-patch-apply",
          code: applied.code ?? "DELTA_PATCH_APPLY_FAILED",
          reason: applied.reason,
          deltaUrl: matchingDelta.deltaUrl,
        };
      } else {
        const targetHash = verifyBytesSha256(applied.targetBytes, feed.fullZip.sha256);
        if (!targetHash.ok) {
          deltaFailure = {
            stage: "delta-patch-apply",
            code: "DELTA_TARGET_SHA256_MISMATCH",
            reason:
              targetHash.reason ??
              "Reconstructed macOS archive failed post-delta SHA-256 check.",
            deltaUrl: matchingDelta.deltaUrl,
          };
        } else {
          verifiedZipBytes = applied.targetBytes;
          usedDelta = true;
        }
      }
    }
  }

  let fallbackAudit: DeltaFallbackAuditEvent | null = null;
  const fallbackTriggered = deltaFailure !== null;

  if (!verifiedZipBytes) {
    let fullBytes: Uint8Array | null = null;
    let fullFailCode = "FULL_ZIP_VERIFICATION_FAILED";
    let fullFailReason = "Full macOS .zip fallback verification failed.";

    if (input.fullZipBytes) {
      const check = verifyBytesSha256(input.fullZipBytes, feed.fullZip.sha256);
      if (check.ok) {
        fullBytes = input.fullZipBytes;
      } else {
        fullFailCode = "FULL_ZIP_SHA256_MISMATCH";
        fullFailReason = check.reason ?? "Full macOS .zip fallback failed SHA-256 verification.";
      }
    } else {
      const downloadedFull = await downloadPinnedArtifact({
        url: feed.fullZip.url,
        expectedSha256: feed.fullZip.sha256,
        kind: "app",
        ...(ctx.options.pinnedArtifactOrigins?.app
          ? { pinnedOrigins: ctx.options.pinnedArtifactOrigins.app }
          : {}),
        ...(ctx.options.allowedRedirectOrigins
          ? { allowedRedirectOrigins: ctx.options.allowedRedirectOrigins }
          : {}),
        ...(ctx.options.fetchImpl ? { fetchImpl: ctx.options.fetchImpl } : {}),
      });
      if (downloadedFull.ok) {
        fullBytes = downloadedFull.bytes;
      } else {
        fullFailCode =
          downloadedFull.code === "SHA256_MISMATCH"
            ? "FULL_ZIP_SHA256_MISMATCH"
            : downloadedFull.code;
        fullFailReason = downloadedFull.reason;
      }
    }

    if (deltaFailure) {
      fallbackAudit = DeltaFallbackAuditEventSchema.parse({
        id: `dfb-${randomUUID().slice(0, 12)}`,
        at: new Date(ctx.nowMs()).toISOString(),
        version: feed.version,
        fromVersion: state.currentVersion,
        arch: feed.arch,
        deltaUrl: deltaFailure.deltaUrl,
        failureStage: deltaFailure.stage,
        failureCode: deltaFailure.code,
        reason: withoutSecrets(deltaFailure.reason).slice(0, 400),
        fallbackUrl: feed.fullZip.url,
        fallbackSucceeded: fullBytes !== null,
        fallbackSha256: fullBytes ? feed.fullZip.sha256 : null,
      });
      const history = state.deltaFallbackHistory ?? [];
      history.push(fallbackAudit);
      if (history.length > MAX_DELTA_FALLBACK_HISTORY) {
        history.splice(0, history.length - MAX_DELTA_FALLBACK_HISTORY);
      }
      state.deltaFallbackHistory = history;
      ctx.options.onDeltaFallbackAudit?.({ ...fallbackAudit });
    }

    if (!fullBytes) {
      if (fallbackAudit) {
        await ctx.saveState(state);
      }
      return {
        ok: false,
        code: fullFailCode,
        reason: fullFailReason,
        fallbackTriggered,
        fallbackAudit,
      };
    }

    verifiedZipBytes = fullBytes;
  }

  let stagingDir: string;
  try {
    stagingDir = await ctx.resolveSafeStagingDir();
  } catch (error) {
    return {
      ok: false,
      code: "UNSAFE_STAGING_DIR",
      reason: error instanceof Error ? error.message : String(error),
      fallbackTriggered,
      fallbackAudit,
    };
  }

  const syntheticArtifact: SignedRuntimeArtifact = {
    kind: "app",
    id: `astra-darwin-${feed.arch}`,
    version: feed.version,
    platform: "darwin",
    arch: feed.arch,
    format: "zip",
    url: feed.fullZip.url,
    sha256: feed.fullZip.sha256,
    sizeBytes: feed.fullZip.sizeBytes,
    osSignaturePolicy: "codesign-notarized",
  };
  const destPath = join(stagingDir, safeStagedFilename(syntheticArtifact, state.channel));
  const stagedWrite = await stageVerifiedBytesAtomically(
    destPath,
    verifiedZipBytes,
    feed.fullZip.sha256,
    {
      mode: 0o600,
      platform: ctx.platform,
    },
  );
  if (!stagedWrite.ok) {
    await rm(destPath, { force: true }).catch(() => undefined);
    return {
      ok: false,
      code: "STAGING_FAILED",
      reason: stagedWrite.reason,
      fallbackTriggered,
      fallbackAudit,
    };
  }

  const stagedRecord: StagedUpdateRecord = {
    version: feed.version,
    channel: state.channel,
    sequenceNumber: feed.sequenceNumber,
    issuedAt: feed.issuedAt,
    artifactId: syntheticArtifact.id,
    artifactPath: stagedWrite.path,
    sha256: stagedWrite.sha256,
    previousVersion: state.currentVersion,
    previousArtifactPath: state.currentArtifactPath,
    stagedAt: new Date(ctx.nowMs()).toISOString(),
    appliedAt: null,
  };
  state.stagedUpdate = stagedRecord;
  await ctx.saveState(state);

  return {
    ok: true,
    usedDelta,
    fallbackTriggered,
    fallbackAudit,
    staged: { ...stagedRecord },
  };
}

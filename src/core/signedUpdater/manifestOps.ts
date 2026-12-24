import { rm } from "node:fs/promises";
import { join } from "node:path";
import { withoutSecrets } from "../secrets.ts";
import {
  DEFAULT_PINNED_MANIFEST_ORIGINS,
  downloadPinnedArtifact,
  effectiveManifestFreshness,
  selectManifestArtifact,
  stageVerifiedBytesAtomically,
  validatePinnedHttpsUrl,
  verifyBytesSha256,
  verifyPinnedBinaryBeforeSpawn,
  verifySignedRuntimeManifest,
  type SignedRuntimeArtifact,
  type UpdateFloorStore,
} from "../signedRuntimeManifest.ts";
import type { ManagedDistributionChannel } from "../updateCheck.ts";
import {
  isPrereleaseVersion,
  normalizeArch,
  normalizePlatform,
  readBoundedManifestText,
  safeStagedFilename,
} from "./helpers.ts";
import { MAX_MANIFEST_BYTES } from "./schemas.ts";
import type {
  ActivateSignedUpdateOutcome,
  ReleaseChannel,
  SignedUpdateCheckOutcome,
  SignedUpdaterOptions,
  SignedUpdaterState,
  StageSignedUpdateOutcome,
  StagedUpdateRecord,
} from "./types.ts";

export interface ManifestOpsContext {
  options: SignedUpdaterOptions;
  platform: NodeJS.Platform;
  arch: string;
  nowMs: () => number;
  trustedKeysPem: readonly string[];
  floorStore: UpdateFloorStore;
  managedDistribution: () => ManagedDistributionChannel;
  isDisabledByDistribution: () => boolean;
  resolveChannelManifestUrl: (
    channel: ReleaseChannel,
    overrides?: Readonly<Partial<Record<ReleaseChannel, string>>>,
  ) => string;
  resolveSafeStagingDir: () => Promise<string>;
  saveState: (state: SignedUpdaterState) => Promise<SignedUpdaterState>;
  armPostUpdateWatch: (input: {
    targetVersion: string;
    previousStableVersion: string;
    previousArtifactPath?: string | null;
  }) => Promise<unknown>;
}

export async function runCheckForUpdate(
  ctx: ManifestOpsContext,
  state: SignedUpdaterState,
): Promise<SignedUpdateCheckOutcome> {
  const managedDistribution = ctx.managedDistribution();
  if (ctx.isDisabledByDistribution()) {
    return {
      ok: true,
      status: "disabled",
      channel: state.channel,
      managedDistribution,
      currentVersion: state.currentVersion,
      reason: `In-app updates are disabled on managed distribution channel "${managedDistribution}".`,
    };
  }

  const manifestUrl = ctx.resolveChannelManifestUrl(state.channel, ctx.options.channelManifestUrls);
  const pinnedOrigins = ctx.options.pinnedManifestOrigins ?? DEFAULT_PINNED_MANIFEST_ORIGINS;
  const validatedUrl = validatePinnedHttpsUrl(manifestUrl, pinnedOrigins);
  if (!validatedUrl) {
    return {
      ok: false,
      code: "UNTRUSTED_MANIFEST_URL",
      channel: state.channel,
      managedDistribution,
      reason: `Manifest URL for channel "${state.channel}" is not on a pinned HTTPS origin.`,
    };
  }

  const fetchFn = ctx.options.fetchImpl ?? fetch;
  let rawManifest: unknown;
  try {
    const response = await fetchFn(validatedUrl, {
      redirect: "error",
      headers: {
        Accept: "application/json",
        "User-Agent": `AstraNaviDesktop/${state.currentVersion} (${state.channel})`,
      },
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      return {
        ok: false,
        code: "HTTP_ERROR",
        channel: state.channel,
        managedDistribution,
        reason: `Manifest fetch returned HTTP ${response.status}.`,
      };
    }
    const text = await readBoundedManifestText(response, MAX_MANIFEST_BYTES);
    rawManifest = JSON.parse(text);
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    if (msg.startsWith("MANIFEST_TOO_LARGE:")) {
      return {
        ok: false,
        code: "MANIFEST_TOO_LARGE",
        channel: state.channel,
        managedDistribution,
        reason: `Signed manifest exceeded ${MAX_MANIFEST_BYTES} byte limit.`,
      };
    }
    return {
      ok: false,
      code: "NETWORK_ERROR",
      channel: state.channel,
      managedDistribution,
      reason: withoutSecrets(msg),
    };
  }

  const floorState = await ctx.floorStore.load();
  const verified = verifySignedRuntimeManifest(rawManifest, {
    trustedPublicKeysPem: ctx.trustedKeysPem,
    currentVersion: state.currentVersion,
    floorState,
    nowMs: ctx.nowMs,
    ...(ctx.options.pinnedArtifactOrigins
      ? { pinnedArtifactOrigins: ctx.options.pinnedArtifactOrigins }
      : {}),
  });

  state.lastCheckedAt = new Date(ctx.nowMs()).toISOString();
  await ctx.saveState(state);

  if (!verified.ok) {
    return {
      ok: false,
      code: verified.code,
      channel: state.channel,
      managedDistribution,
      reason: verified.reason,
    };
  }

  if (state.channel === "stable" && isPrereleaseVersion(verified.manifest.appVersion)) {
    return {
      ok: false,
      code: "PRERELEASE_BLOCKED_ON_STABLE",
      channel: state.channel,
      managedDistribution,
      reason: `Refused prerelease version v${verified.manifest.appVersion} on "stable" channel; switch to "beta" channel to opt in.`,
    };
  }

  if (state.blockedVersions.includes(verified.manifest.appVersion)) {
    return {
      ok: true,
      status: "quarantined",
      channel: state.channel,
      managedDistribution,
      currentVersion: state.currentVersion,
      latestVersion: verified.manifest.appVersion,
      reason: `Version v${verified.manifest.appVersion} is quarantined after repeated boot failures and will not be re-applied.`,
    };
  }

  const runtimePlatform = normalizePlatform(ctx.platform);
  const runtimeArch = normalizeArch(ctx.arch);
  const selectedArtifact =
    runtimePlatform && runtimeArch
      ? selectManifestArtifact(verified.manifest, {
          kind: "app",
          platform: runtimePlatform,
          arch: runtimeArch,
          deltaFromVersion: state.currentVersion,
        })
      : null;

  if (!verified.updateAvailable) {
    return {
      ok: true,
      status: "up-to-date",
      channel: state.channel,
      managedDistribution,
      currentVersion: state.currentVersion,
      latestVersion: verified.manifest.appVersion,
      manifest: verified.manifest,
      selectedArtifact,
      reason: `Already running latest ${state.channel} release v${state.currentVersion}.`,
    };
  }

  return {
    ok: true,
    status: "available",
    channel: state.channel,
    managedDistribution,
    currentVersion: state.currentVersion,
    latestVersion: verified.manifest.appVersion,
    manifest: verified.manifest,
    selectedArtifact,
    reason: `Verified ${state.channel} update v${verified.manifest.appVersion} is available.`,
  };
}

export async function runStageManifestUpdate(
  ctx: ManifestOpsContext,
  state: SignedUpdaterState,
  input: {
    rawManifest: unknown;
    artifactBytes?: Uint8Array;
    explicitArtifact?: SignedRuntimeArtifact;
  },
): Promise<StageSignedUpdateOutcome> {
  if (ctx.isDisabledByDistribution()) {
    return {
      ok: false,
      code: "CHANNEL_DISABLED",
      reason: `In-app updates are disabled on ${ctx.managedDistribution()} distribution channel.`,
    };
  }

  const floorState = await ctx.floorStore.load();
  const verified = verifySignedRuntimeManifest(input.rawManifest, {
    trustedPublicKeysPem: ctx.trustedKeysPem,
    currentVersion: state.currentVersion,
    floorState,
    nowMs: ctx.nowMs,
    ...(ctx.options.pinnedArtifactOrigins
      ? { pinnedArtifactOrigins: ctx.options.pinnedArtifactOrigins }
      : {}),
  });
  if (!verified.ok) {
    return { ok: false, code: verified.code, reason: verified.reason };
  }

  if (state.channel === "stable" && isPrereleaseVersion(verified.manifest.appVersion)) {
    return {
      ok: false,
      code: "PRERELEASE_BLOCKED_ON_STABLE",
      reason: `Refused staging prerelease version v${verified.manifest.appVersion} while on "stable" channel.`,
    };
  }

  if (!verified.updateAvailable) {
    return {
      ok: false,
      code: "ALREADY_UP_TO_DATE",
      reason: `Manifest version v${verified.manifest.appVersion} is not newer than installed v${state.currentVersion}.`,
    };
  }

  if (state.blockedVersions.includes(verified.manifest.appVersion)) {
    return {
      ok: false,
      code: "VERSION_QUARANTINED",
      reason: `Refused quarantined version v${verified.manifest.appVersion} (previously rolled back after boot failures).`,
    };
  }

  const runtimePlatform = normalizePlatform(ctx.platform);
  const runtimeArch = normalizeArch(ctx.arch);
  const artifact =
    input.explicitArtifact ??
    (runtimePlatform && runtimeArch
      ? selectManifestArtifact(verified.manifest, {
          kind: "app",
          platform: runtimePlatform,
          arch: runtimeArch,
          deltaFromVersion: state.currentVersion,
        })
      : null);

  if (!artifact || artifact.kind !== "app") {
    return {
      ok: false,
      code: "ARTIFACT_NOT_FOUND",
      reason: `No signed app artifact in manifest for ${ctx.platform}-${ctx.arch}.`,
    };
  }

  if (
    !verified.manifest.artifacts.some(
      (a) => a.id === artifact.id && a.url === artifact.url && a.sha256 === artifact.sha256,
    )
  ) {
    return {
      ok: false,
      code: "ARTIFACT_NOT_IN_MANIFEST",
      reason: "Refused artifact not signed inside the verified manifest.",
    };
  }

  let bytes: Uint8Array;
  if (input.artifactBytes) {
    const check = verifyBytesSha256(input.artifactBytes, artifact.sha256);
    if (!check.ok) {
      return {
        ok: false,
        code: "SHA256_MISMATCH",
        reason: check.reason ?? "Supplied artifact bytes failed SHA-256 verification.",
      };
    }
    bytes = input.artifactBytes;
  } else {
    const downloaded = await downloadPinnedArtifact({
      url: artifact.url,
      expectedSha256: artifact.sha256,
      kind: "app",
      ...(ctx.options.pinnedArtifactOrigins?.app
        ? { pinnedOrigins: ctx.options.pinnedArtifactOrigins.app }
        : {}),
      ...(ctx.options.allowedRedirectOrigins
        ? { allowedRedirectOrigins: ctx.options.allowedRedirectOrigins }
        : {}),
      ...(ctx.options.fetchImpl ? { fetchImpl: ctx.options.fetchImpl } : {}),
    });
    if (!downloaded.ok) {
      return { ok: false, code: downloaded.code, reason: downloaded.reason };
    }
    bytes = downloaded.bytes;
  }

  let stagingDir: string;
  try {
    stagingDir = await ctx.resolveSafeStagingDir();
  } catch (error) {
    return {
      ok: false,
      code: "UNSAFE_STAGING_DIR",
      reason: error instanceof Error ? error.message : String(error),
    };
  }

  const destPath = join(stagingDir, safeStagedFilename(artifact, state.channel));
  const stagedWrite = await stageVerifiedBytesAtomically(destPath, bytes, artifact.sha256, {
    mode: ctx.platform === "win32" ? 0o600 : 0o700,
    platform: ctx.platform,
  });
  if (!stagedWrite.ok) {
    await rm(destPath, { force: true }).catch(() => undefined);
    return { ok: false, code: "STAGING_FAILED", reason: stagedWrite.reason };
  }

  const freshness = effectiveManifestFreshness(verified.manifest);
  const stagedRecord: StagedUpdateRecord = {
    version: verified.manifest.appVersion,
    channel: state.channel,
    sequenceNumber: freshness.sequenceNumber,
    rootSequenceNumber: verified.manifest.sequenceNumber,
    issuedAt: freshness.issuedAt,
    artifactId: artifact.id,
    artifactPath: stagedWrite.path,
    sha256: stagedWrite.sha256,
    previousVersion: state.currentVersion,
    previousArtifactPath: state.currentArtifactPath,
    stagedAt: new Date(ctx.nowMs()).toISOString(),
    appliedAt: null,
  };

  state.stagedUpdate = stagedRecord;
  await ctx.saveState(state);

  return { ok: true, staged: { ...stagedRecord }, floor: floorState };
}

export async function runActivateStagedUpdate(
  ctx: ManifestOpsContext,
  state: SignedUpdaterState,
): Promise<ActivateSignedUpdateOutcome> {
  if (ctx.isDisabledByDistribution()) {
    return {
      ok: false,
      code: "CHANNEL_DISABLED",
      reason: `In-app updates are disabled on ${ctx.managedDistribution()} distribution channel.`,
    };
  }

  const staged = state.stagedUpdate;
  if (!staged) {
    return { ok: false, code: "NO_STAGED_UPDATE", reason: "No verified staged update to activate." };
  }
  if (state.channel === "stable" && isPrereleaseVersion(staged.version)) {
    return {
      ok: false,
      code: "PRERELEASE_BLOCKED_ON_STABLE",
      reason: `Refused activating prerelease version v${staged.version} on "stable" channel.`,
    };
  }
  if (state.blockedVersions.includes(staged.version)) {
    return {
      ok: false,
      code: "VERSION_QUARANTINED",
      reason: `Version v${staged.version} is quarantined and cannot be activated.`,
    };
  }

  const preSpawn = await verifyPinnedBinaryBeforeSpawn(staged.artifactPath, {
    expectedSha256: staged.sha256,
    platform: ctx.platform,
  });
  if (!preSpawn.ok) {
    return { ok: false, code: preSpawn.code, reason: preSpawn.reason };
  }

  const activated: StagedUpdateRecord = {
    ...staged,
    appliedAt: new Date(ctx.nowMs()).toISOString(),
  };
  if (ctx.options.applyArtifactHook) {
    await ctx.options.applyArtifactHook({ ...activated });
  }

  state.previousVersion = staged.previousVersion;
  state.previousArtifactPath = staged.previousArtifactPath;
  state.currentVersion = activated.version;
  state.currentArtifactPath = activated.artifactPath;
  state.pendingActivation = activated;
  state.stagedUpdate = null;
  state.pendingBootAttempts = 0;
  state.failedBootCount = 0;
  state.bootInProgress = false;
  state.bootHealthy = false;

  const saved = await ctx.saveState(state);
  await ctx.armPostUpdateWatch({
    targetVersion: activated.version,
    previousStableVersion: staged.previousVersion,
    previousArtifactPath: staged.previousArtifactPath,
  });
  return { ok: true, activated, state: saved };
}

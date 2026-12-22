import { createHash, sign as ed25519Sign, verify as ed25519Verify } from "node:crypto";
import { constants as fsConstants, existsSync } from "node:fs";
import { lstat, mkdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import { shouldCheckGithubUpdates } from "../shared/distribution.ts";
import { writeFileDurably } from "./durableFile.ts";
import type { EncryptedStore } from "./encryptedStore.ts";
import { openNoFollow } from "./noFollowOpen.ts";
import { BUNDLED_PLUGIN_RELEASE_PUBLIC_KEY_PEM } from "./pluginWasmMeta.ts";
import { SealedDocument } from "./sealedFile.ts";
import { withoutSecrets } from "./secrets.ts";
import {
  DEFAULT_PINNED_ARTIFACT_ORIGINS,
  DEFAULT_SIGNED_MANIFEST_URL,
  MAX_MANIFEST_LIFETIME_DAYS,
  MAX_MANIFEST_LIFETIME_MS,
  UpdateFloorStore,
  compareRuntimeSemver,
  computeSha256Hex,
  constantTimeSha256Equal,
  validatePinnedHttpsUrl,
  type PinnedOriginRule,
  type SignedRuntimeArtifact,
} from "./signedRuntimeManifest.ts";
import {
  runExecuteRollback,
  runMarkBootHealthy,
  runRecordBootFailure,
  runRecordBootStartup,
  type BootHealthOpsContext,
} from "./signedUpdater/bootHealthOps.ts";
import { canonicalSortObject, resolveDefaultExternalRecoveryDir } from "./signedUpdater/helpers.ts";
import { runStageMacBinaryDeltaUpdate } from "./signedUpdater/macDeltaStaging.ts";
import {
  runActivateStagedUpdate,
  runCheckForUpdate,
  runStageManifestUpdate,
  type ManifestOpsContext,
} from "./signedUpdater/manifestOps.ts";
import {
  BINARY_DELTA_MAGIC,
  DeltaFallbackAuditEventSchema,
  ExternalBootHealthStateSchema,
  MAX_BINARY_DELTA_TARGET_BYTES,
  MAX_EXTERNAL_BOOT_HEALTH_BYTES,
  MacDeltaEntrySchema,
  SafeModeRollbackNoticeSchema,
  SignedMacDeltaFeedSchema,
  SignedUpdaterStateSchema,
  UnsignedMacDeltaFeedSchema,
} from "./signedUpdater/schemas.ts";
import type {
  ActivateSignedUpdateOutcome,
  BootCrashCheckOutcome,
  BootCrashTrackerOptions,
  BootHealthCheckResult,
  DeltaFallbackAuditEvent,
  ExternalBootHealthState,
  GenerateMacDeltaFeedInput,
  MacDeltaEntry,
  ReleaseChannel,
  RollbackEvent,
  SafeModeRollbackNotice,
  SignedMacDeltaFeed,
  SignedUpdateCheckOutcome,
  SignedUpdaterOptions,
  SignedUpdaterState,
  SignedUpdaterStatus,
  StageMacBinaryDeltaInput,
  StageMacBinaryDeltaOutcome,
  StageSignedUpdateOutcome,
  StagedUpdateRecord,
  UnsignedMacDeltaFeed,
  VerifyMacDeltaFeedResult,
} from "./signedUpdater/types.ts";
import { isInsideDataDir, userCacheDir } from "./transientDirs.ts";
import {
  IN_APP_UPDATE_DISABLED_CHANNELS,
  detectManagedDistributionChannel,
  type ManagedDistributionChannel,
} from "./updateCheck.ts";

export {
  DeltaFallbackAuditEventSchema,
  MacDeltaEntrySchema,
  SafeModeRollbackNoticeSchema,
  SignedMacDeltaFeedSchema,
  UnsignedMacDeltaFeedSchema,
  resolveDefaultExternalRecoveryDir,
};

export type {
  ActivateSignedUpdateOutcome,
  BootCrashCheckOutcome,
  BootCrashTrackerOptions,
  BootHealthCheckResult,
  DeltaFallbackAuditEvent,
  ExternalBootHealthState,
  GenerateMacDeltaFeedInput,
  MacDeltaEntry,
  ReleaseChannel,
  RollbackEvent,
  SafeModeRollbackNotice,
  SignedMacDeltaFeed,
  SignedUpdateCheckOutcome,
  SignedUpdaterOptions,
  SignedUpdaterState,
  SignedUpdaterStatus,
  StageMacBinaryDeltaInput,
  StageMacBinaryDeltaOutcome,
  StageSignedUpdateOutcome,
  StagedUpdateRecord,
  UnsignedMacDeltaFeed,
  VerifyMacDeltaFeedResult,
};

/**
 * Signed Updater with `"stable" | "beta"` Channels, Sealed State (`updater-state.enc`),
 * and Automatic Boot-Health Rollback (`Phase v5.0`).
 *
 * Security & Reliability Invariants:
 * 1. Respects `distribution.ts` / `updateCheck.ts` storefront and OS package-manager disablement.
 * 2. Zero background network requests on cold boot (`CLM-60` default boot silence).
 * 3. Verifies Ed25519 `SignedRuntimeManifest` (pinned `BUNDLED_PLUGIN_RELEASE_PUBLIC_KEY_PEM`
 *    by default), monotonic `update-floor.enc` TUF floor, and constant-time SHA-256 digests.
 * 4. Persists staged/active/quarantined updater state exclusively sealed in `updater-state.enc`
 *    (zero plaintext writes in `dataDir`), while staging installers strictly outside `dataDir`.
 * 5. Automatic boot-health rollback: tracks `pendingBootAttempts` and `failedBootCount` after
 *    applying a staged update; if startup fails to call `markBootHealthy()` across
 *    `maxBootFailures` (default `2`), automatically rolls back to `previousVersion` /
 *    `previousArtifactPath`, quarantines the failed version in `blockedVersions`, and records
 *    a structured `RollbackEvent`.
 */

/** Sealed updater channel/staging/rollback state filename stored inside `dataDir`. */
export const UPDATER_STATE_SEALED_FILE = "updater-state.enc" as const;

export const DEFAULT_MAX_BOOT_FAILURES = 2 as const;
export const BOOT_CRASH_WINDOW_MS = 15_000 as const;
export const EXTERNAL_BOOT_HEALTH_FILENAME = "boot-health.json" as const;

/** Domain-separation prefix for Ed25519-signed Squirrel.Mac BinaryDelta feed manifests. */
export const MAC_DELTA_FEED_SIGNATURE_CONTEXT = "astra-navi mac binary-delta feed v1\n" as const;

/** Domain-separation prefix for Ed25519 signatures over individual `.delta` packages. */
export const MAC_DELTA_PACKAGE_SIGNATURE_CONTEXT =
  "astra-navi mac binary-delta package v1\n" as const;

/** Creates a deterministic `ANDELTA1` binary patch from `baseBytes` to `targetBytes`. */
export function createBinaryDeltaPatch(
  baseBytes: Uint8Array,
  targetBytes: Uint8Array,
): Buffer {
  const baseSha = createHash("sha256").update(baseBytes).digest();
  const targetSha = createHash("sha256").update(targetBytes).digest();
  const xored = Buffer.alloc(targetBytes.length);
  for (let i = 0; i < targetBytes.length; i += 1) {
    const baseByte = i < baseBytes.length ? (baseBytes[i] ?? 0) : 0;
    xored[i] = (targetBytes[i] ?? 0) ^ baseByte;
  }
  const compressed = gzipSync(xored);
  const header = Buffer.alloc(BINARY_DELTA_MAGIC.length + 32 + 32 + 4);
  BINARY_DELTA_MAGIC.copy(header, 0);
  baseSha.copy(header, 8);
  targetSha.copy(header, 40);
  header.writeUInt32LE(targetBytes.length >>> 0, 72);
  return Buffer.concat([header, compressed]);
}

/**
 * Applies an `ANDELTA1` binary patch to `baseBytes` and verifies BOTH source and target SHA-256
 * digests in constant time (`timingSafeEqual` via `constantTimeSha256Equal`).
 */
export function applyBinaryDeltaPatch(
  baseBytes: Uint8Array,
  deltaBytes: Uint8Array,
): { ok: true; targetBytes: Buffer; targetSha256: string } | { ok: false; code: string; reason: string } {
  const buf = Buffer.isBuffer(deltaBytes) ? deltaBytes : Buffer.from(deltaBytes);
  const headerLen = BINARY_DELTA_MAGIC.length + 32 + 32 + 4;
  if (buf.length < headerLen) {
    return {
      ok: false,
      code: "DELTA_TRUNCATED",
      reason: "Binary delta package is truncated (smaller than header).",
    };
  }
  if (!buf.subarray(0, 8).equals(BINARY_DELTA_MAGIC)) {
    return {
      ok: false,
      code: "DELTA_BAD_MAGIC",
      reason: "Binary delta package has an invalid header signature.",
    };
  }
  const expectedBaseSha = buf.subarray(8, 40).toString("hex");
  const expectedTargetSha = buf.subarray(40, 72).toString("hex");
  const targetLen = buf.readUInt32LE(72);
  if (targetLen > MAX_BINARY_DELTA_TARGET_BYTES) {
    return {
      ok: false,
      code: "DELTA_TARGET_TOO_LARGE",
      reason: `Binary delta declared target length ${targetLen} exceeds safety ceiling.`,
    };
  }
  const actualBaseSha = computeSha256Hex(baseBytes);
  if (!constantTimeSha256Equal(actualBaseSha, expectedBaseSha)) {
    return {
      ok: false,
      code: "DELTA_BASE_MISMATCH",
      reason: "Installed base archive SHA-256 does not match binary delta source digest.",
    };
  }
  let xored: Buffer;
  try {
    // Bound decompression strictly to declared targetLen (already <= MAX_BINARY_DELTA_TARGET_BYTES)
    // so crafted gzip bombs abort inside zlib without allocating multi-megabyte buffers.
    xored = gunzipSync(buf.subarray(headerLen), { maxOutputLength: Math.max(1, targetLen) });
  } catch (err) {
    const isLimitErr =
      err !== null &&
      typeof err === "object" &&
      "code" in err &&
      (err as { code?: unknown }).code === "ERR_BUFFER_TOO_LARGE";
    return {
      ok: false,
      code: isLimitErr ? "DELTA_DECOMPRESS_LIMIT" : "DELTA_CORRUPT_PAYLOAD",
      reason: isLimitErr
        ? `Binary delta payload exceeded declared decompressed output ceiling (${targetLen} bytes).`
        : "Binary delta payload failed decompression (corrupt bytes).",
    };
  }
  if (xored.length !== targetLen) {
    return {
      ok: false,
      code: "DELTA_LENGTH_MISMATCH",
      reason: `Binary delta decompressed length ${xored.length} != expected ${targetLen}.`,
    };
  }
  const target = Buffer.alloc(targetLen);
  for (let i = 0; i < targetLen; i += 1) {
    const baseByte = i < baseBytes.length ? (baseBytes[i] ?? 0) : 0;
    target[i] = (xored[i] ?? 0) ^ baseByte;
  }
  const actualTargetSha = computeSha256Hex(target);
  if (!constantTimeSha256Equal(actualTargetSha, expectedTargetSha)) {
    return {
      ok: false,
      code: "DELTA_TARGET_SHA256_MISMATCH",
      reason: "Patched binary archive SHA-256 failed post-apply integrity verification.",
    };
  }
  return { ok: true, targetBytes: target, targetSha256: actualTargetSha };
}

/** Signs raw `.delta` bytes with Ed25519 using the domain-separated delta package context. */
export function signMacDeltaPackage(deltaBytes: Uint8Array, privateKeyPem: string): string {
  const payload = Buffer.concat([
    Buffer.from(MAC_DELTA_PACKAGE_SIGNATURE_CONTEXT, "utf8"),
    Buffer.from(deltaBytes),
  ]);
  return ed25519Sign(null, payload, privateKeyPem).toString("base64");
}

/** Verifies an Ed25519 signature over raw `.delta` bytes against pinned public keys. */
export function verifyMacDeltaPackageSignature(
  deltaBytes: Uint8Array,
  signatureBase64: string,
  trustedPublicKeysPem: readonly string[] = [BUNDLED_PLUGIN_RELEASE_PUBLIC_KEY_PEM],
): boolean {
  const sig = Buffer.from(signatureBase64.trim(), "base64");
  if (sig.length !== 64) return false;
  const payload = Buffer.concat([
    Buffer.from(MAC_DELTA_PACKAGE_SIGNATURE_CONTEXT, "utf8"),
    Buffer.from(deltaBytes),
  ]);
  for (const keyPem of trustedPublicKeysPem) {
    try {
      if (ed25519Verify(null, payload, keyPem, sig)) return true;
    } catch {
      // Try next trusted key.
    }
  }
  return false;
}

/** Signs an unsigned Squirrel.Mac BinaryDelta feed with Ed25519 domain separation. */
export function signMacDeltaFeed(
  unsigned: UnsignedMacDeltaFeed,
  privateKeyPem: string,
): SignedMacDeltaFeed {
  const parsed = UnsignedMacDeltaFeedSchema.parse(unsigned);
  const canonical = Buffer.concat([
    Buffer.from(MAC_DELTA_FEED_SIGNATURE_CONTEXT, "utf8"),
    Buffer.from(JSON.stringify(canonicalSortObject(parsed)), "utf8"),
  ]);
  const signature = ed25519Sign(null, canonical, privateKeyPem).toString("base64");
  return { ...parsed, signature };
}

/**
 * Generates a Squirrel.Mac `BinaryDelta` feed manifest referencing optional `.delta`
 * upgrades and the mandatory full signed `.zip` fallback. Signs with Ed25519 when
 * `privateKeyPem` is supplied.
 */
export function generateMacDeltaFeed(
  input: GenerateMacDeltaFeedInput & { privateKeyPem: string },
): SignedMacDeltaFeed;
export function generateMacDeltaFeed(
  input: GenerateMacDeltaFeedInput & { privateKeyPem?: undefined },
): UnsignedMacDeltaFeed;
export function generateMacDeltaFeed(
  input: GenerateMacDeltaFeedInput,
): UnsignedMacDeltaFeed | SignedMacDeltaFeed {
  const now = input.issuedAt ? Date.parse(input.issuedAt) : Date.now();
  const issuedAt = new Date(Number.isFinite(now) ? now : Date.now()).toISOString();
  const expiresAt =
    input.expiresAt ??
    new Date(Date.parse(issuedAt) + 14 * 24 * 60 * 60 * 1000).toISOString();
  const cleanVersion = input.version.trim().replace(/^v/, "");
  const unsigned = UnsignedMacDeltaFeedSchema.parse({
    schemaVersion: 1,
    format: "squirrel-mac-binary-delta",
    appId: "app.astranavi.Desktop",
    version: cleanVersion,
    tag: input.tag ?? `v${cleanVersion}`,
    arch: input.arch,
    sequenceNumber: input.sequenceNumber,
    issuedAt,
    expiresAt,
    fullZip: {
      url: input.fullZipUrl,
      sha256: input.fullZipSha256.toLowerCase(),
      sizeBytes: input.fullZipSizeBytes,
    },
    deltas: input.deltas ?? [],
    squirrelReleases: {
      currentRelease: cleanVersion,
      releases: [
        {
          version: cleanVersion,
          updateTo: {
            version: cleanVersion,
            url: input.fullZipUrl,
            sha256: input.fullZipSha256.toLowerCase(),
            ...(input.releaseNotes ? { notes: input.releaseNotes } : {}),
          },
        },
      ],
    },
  });
  return input.privateKeyPem ? signMacDeltaFeed(unsigned, input.privateKeyPem) : unsigned;
}

/**
 * Verifies a Squirrel.Mac `SignedMacDeltaFeed` fail-closed:
 * schema, pinned HTTPS URLs (full zip + every delta), `<= 30d` expiry, Ed25519 signature,
 * and SemVer non-downgrade when `currentVersion` is provided.
 */
export function verifyMacDeltaFeed(
  rawFeed: unknown,
  options: {
    trustedPublicKeysPem?: readonly string[];
    currentVersion?: string;
    pinnedOrigins?: readonly PinnedOriginRule[];
    nowMs?: () => number;
  } = {},
): VerifyMacDeltaFeedResult {
  const keys = options.trustedPublicKeysPem ?? [BUNDLED_PLUGIN_RELEASE_PUBLIC_KEY_PEM];
  if (keys.length === 0) {
    return {
      ok: false,
      code: "NO_TRUSTED_KEYS",
      reason: "No trusted Ed25519 keys configured for macOS delta feed verification.",
    };
  }
  const parsed = SignedMacDeltaFeedSchema.safeParse(rawFeed);
  if (!parsed.success) {
    return {
      ok: false,
      code: "INVALID_DELTA_FEED_SCHEMA",
      reason: `macOS delta feed failed schema validation: ${parsed.error.message}`,
    };
  }
  const feed = parsed.data;
  const rules = options.pinnedOrigins ?? DEFAULT_PINNED_ARTIFACT_ORIGINS.app;
  if (validatePinnedHttpsUrl(feed.fullZip.url, rules) !== feed.fullZip.url) {
    return {
      ok: false,
      code: "UNTRUSTED_URL",
      reason: "macOS delta feed fullZip URL is not on a pinned HTTPS origin.",
    };
  }
  for (const delta of feed.deltas) {
    if (validatePinnedHttpsUrl(delta.deltaUrl, rules) !== delta.deltaUrl) {
      return {
        ok: false,
        code: "UNTRUSTED_URL",
        reason: `macOS delta entry (${delta.fromVersion}) URL is not on a pinned HTTPS origin.`,
      };
    }
  }
  const issuedMs = Date.parse(feed.issuedAt);
  const expiresMs = Date.parse(feed.expiresAt);
  if (!Number.isFinite(issuedMs) || !Number.isFinite(expiresMs) || expiresMs <= issuedMs) {
    return {
      ok: false,
      code: "INVALID_TIMESTAMPS",
      reason: "macOS delta feed timestamps are invalid.",
    };
  }
  if (expiresMs - issuedMs > MAX_MANIFEST_LIFETIME_MS) {
    return {
      ok: false,
      code: "LIFETIME_EXCEEDED",
      reason: `macOS delta feed exceeds maximum ${MAX_MANIFEST_LIFETIME_DAYS}-day validity window.`,
    };
  }
  const now = (options.nowMs ?? Date.now)();
  if (now >= expiresMs) {
    return {
      ok: false,
      code: "MANIFEST_EXPIRED",
      reason: `macOS delta feed expired at ${feed.expiresAt}.`,
    };
  }
  const sig = Buffer.from(feed.signature.trim(), "base64");
  if (sig.length !== 64) {
    return {
      ok: false,
      code: "SIGNATURE_FAILED",
      reason: "macOS delta feed signature is not a valid 64-byte Ed25519 signature.",
    };
  }
  const { signature: _sig, ...unsigned } = feed;
  void _sig;
  const canonical = Buffer.concat([
    Buffer.from(MAC_DELTA_FEED_SIGNATURE_CONTEXT, "utf8"),
    Buffer.from(JSON.stringify(canonicalSortObject(unsigned)), "utf8"),
  ]);
  let verified = false;
  for (const keyPem of keys) {
    try {
      if (ed25519Verify(null, canonical, keyPem, sig)) {
        verified = true;
        break;
      }
    } catch {
      // Try next key.
    }
  }
  if (!verified) {
    return {
      ok: false,
      code: "SIGNATURE_FAILED",
      reason: "macOS delta feed Ed25519 signature verification failed.",
    };
  }
  if (
    options.currentVersion &&
    compareRuntimeSemver(feed.version, options.currentVersion) < 0
  ) {
    return {
      ok: false,
      code: "VERSION_ROLLBACK",
      reason: `Refused macOS delta feed downgrading v${options.currentVersion} -> v${feed.version}.`,
    };
  }
  return { ok: true, feed };
}

/**
 * Post-update boot-health & 2× `<15s` rapid-crash tracker persisting recovery state
 * strictly OUTSIDE `dataDir` (`boot-health.json`, `0o600`, symlink-refusing `openNoFollow`).
 *
 * Security & Reliability Invariants:
 * 1. ZERO writes on virgin cold boot before an update is armed (`CLM-60`).
 * 2. Persists `previousStableVersion` outside `dataDir` so recovery survives keyring/vault
 *    or schema regressions in a broken update.
 * 3. Automatically triggers rollback + emits a `SafeModeRollbackNotice` after `2` consecutive
 *    rapid crashes (`< 15s`) post-update.
 */
export class BootCrashTracker {
  readonly recoveryDir: string;
  readonly stateFilePath: string;
  private readonly dataDir: string;
  private readonly windowMs: number;
  private readonly threshold: number;
  private readonly nowMs: () => number;
  private readonly onAutoRollback?: (notice: SafeModeRollbackNotice) => Promise<void> | void;
  private readonly onSafeModeNotice?: (notice: SafeModeRollbackNotice) => void;
  private state: ExternalBootHealthState | null = null;
  private loadedFromDisk = false;

  constructor(options: BootCrashTrackerOptions) {
    this.dataDir = resolve(options.dataDir);
    this.recoveryDir = resolve(
      options.externalRecoveryDir ??
        resolveDefaultExternalRecoveryDir({
          dataDir: this.dataDir,
          platform: options.platform,
          env: options.env,
        }),
    );
    this.stateFilePath = join(this.recoveryDir, EXTERNAL_BOOT_HEALTH_FILENAME);
    this.windowMs = Math.max(1_000, Math.trunc(options.windowMs ?? BOOT_CRASH_WINDOW_MS));
    this.threshold = Math.max(1, Math.min(10, Math.trunc(options.threshold ?? DEFAULT_MAX_BOOT_FAILURES)));
    this.nowMs = options.nowMs ?? Date.now;
    this.onAutoRollback = options.onAutoRollback;
    this.onSafeModeNotice = options.onSafeModeNotice;
  }

  private createEmptyState(): ExternalBootHealthState {
    return {
      schemaVersion: 1,
      previousStableVersion: null,
      previousArtifactPath: null,
      postUpdateWatch: null,
      activeBoot: null,
      consecutiveRapidCrashes: 0,
      rapidCrashTimestampsMs: [],
      safeModeNotice: null,
      updatedAt: new Date(this.nowMs()).toISOString(),
    };
  }

  private cloneState(state: ExternalBootHealthState): ExternalBootHealthState {
    return {
      ...state,
      postUpdateWatch: state.postUpdateWatch ? { ...state.postUpdateWatch } : null,
      activeBoot: state.activeBoot ? { ...state.activeBoot } : null,
      rapidCrashTimestampsMs: [...state.rapidCrashTimestampsMs],
      safeModeNotice: state.safeModeNotice ? { ...state.safeModeNotice } : null,
    };
  }

  async load(): Promise<ExternalBootHealthState> {
    if (this.state && this.loadedFromDisk) return this.cloneState(this.state);
    this.loadedFromDisk = true;
    try {
      const handle = await openNoFollow(this.stateFilePath, fsConstants.O_RDONLY);
      try {
        const st = await handle.stat();
        if (st.isFile() && st.size <= MAX_EXTERNAL_BOOT_HEALTH_BYTES) {
          const parsed = ExternalBootHealthStateSchema.safeParse(
            JSON.parse(await handle.readFile("utf8")),
          );
          if (parsed.success) {
            this.state = parsed.data;
            return this.cloneState(this.state);
          }
        }
      } finally {
        await handle.close().catch(() => undefined);
      }
    } catch {
      // Missing file on virgin cold boot -> keep in-memory default without creating any files!
    }
    this.state = this.createEmptyState();
    return this.cloneState(this.state);
  }

  private async persist(state: ExternalBootHealthState): Promise<ExternalBootHealthState> {
    if (await isInsideDataDir(this.stateFilePath, this.dataDir)) {
      throw new Error(
        `Refused writing external BootCrashTracker recovery state inside sealed dataDir (${this.stateFilePath}).`,
      );
    }
    const parentStat = await lstat(this.recoveryDir).catch(() => null);
    if (parentStat?.isSymbolicLink()) {
      throw new Error("Refused symlinked externalRecoveryDir for BootCrashTracker.");
    }
    if (parentStat && !parentStat.isDirectory()) {
      throw new Error("externalRecoveryDir path exists and is not a directory.");
    }
    await mkdir(this.recoveryDir, { recursive: true, mode: 0o700 });

    const targetStat = await lstat(this.stateFilePath).catch(() => null);
    if (targetStat) {
      if (targetStat.isSymbolicLink() || !targetStat.isFile()) {
        throw new Error("Refused non-regular or symlinked boot-health.json in externalRecoveryDir.");
      }
      const existing = await openNoFollow(this.stateFilePath, fsConstants.O_RDONLY);
      await existing.close().catch(() => undefined);
    }

    state.updatedAt = new Date(this.nowMs()).toISOString();
    const validated = ExternalBootHealthStateSchema.parse(state);
    await writeFileDurably(this.stateFilePath, `${JSON.stringify(validated, null, 2)}\n`, 0o600);
    this.state = validated;
    this.loadedFromDisk = true;
    return this.cloneState(validated);
  }

  /**
   * Arms external post-update boot-health tracking when a new update is activated.
   * Persists `previousStableVersion` outside `dataDir` before the updated build boots.
   */
  async armPostUpdateWatch(input: {
    targetVersion: string;
    previousStableVersion: string;
    previousArtifactPath?: string | null;
  }): Promise<ExternalBootHealthState> {
    const state = await this.load();
    state.previousStableVersion = input.previousStableVersion;
    state.previousArtifactPath = input.previousArtifactPath ?? null;
    state.postUpdateWatch = {
      targetVersion: input.targetVersion,
      previousStableVersion: input.previousStableVersion,
      previousArtifactPath: input.previousArtifactPath ?? null,
      armedAtMs: this.nowMs(),
    };
    state.activeBoot = null;
    state.consecutiveRapidCrashes = 0;
    state.rapidCrashTimestampsMs = [];
    state.safeModeNotice = null;
    return this.persist(state);
  }

  private async triggerAutoRollback(
    state: ExternalBootHealthState,
    now: number,
    extraReason?: string,
  ): Promise<BootCrashCheckOutcome> {
    const watch = state.postUpdateWatch;
    const failedVersion = watch?.targetVersion ?? state.activeBoot?.version ?? "unknown";
    const rolledBackToVersion =
      watch?.previousStableVersion ?? state.previousStableVersion ?? "unknown";
    const rolledBackToArtifactPath =
      watch?.previousArtifactPath ?? state.previousArtifactPath ?? null;
    const notice: SafeModeRollbackNotice = SafeModeRollbackNoticeSchema.parse({
      active: true,
      failedVersion,
      rolledBackToVersion,
      rolledBackToArtifactPath,
      consecutiveRapidCrashes: state.consecutiveRapidCrashes,
      windowMs: this.windowMs,
      triggeredAtIso: new Date(now).toISOString(),
      reason: withoutSecrets(
        extraReason ??
          `Safe Mode: automatically rolled back v${failedVersion} to v${rolledBackToVersion} after ${state.consecutiveRapidCrashes} consecutive rapid crashes (<${Math.round(this.windowMs / 1000)}s).`,
      ).slice(0, 400),
    });

    state.postUpdateWatch = null;
    state.activeBoot = null;
    state.consecutiveRapidCrashes = 0;
    state.rapidCrashTimestampsMs = [];
    state.safeModeNotice = notice;
    await this.persist(state);

    if (this.onAutoRollback) {
      await this.onAutoRollback({ ...notice });
    }
    this.onSafeModeNotice?.({ ...notice });

    return {
      action: "auto-rollback-triggered",
      consecutiveRapidCrashes: notice.consecutiveRapidCrashes,
      threshold: this.threshold,
      windowMs: this.windowMs,
      rollbackTriggered: true,
      previousStableVersion: rolledBackToVersion,
      safeModeNotice: notice,
    };
  }

  /**
   * Records a startup attempt. Performs ZERO disk writes on virgin cold boot when no update
   * watch is armed. When a post-update watch IS armed and 2 consecutive startups crash within
   * `< 15s`, automatically triggers rollback + emits a `SafeModeRollbackNotice`.
   */
  async recordBootAttempt(options: {
    version: string;
    nowMs?: number;
  }): Promise<BootCrashCheckOutcome> {
    const state = await this.load();
    const now = options.nowMs ?? this.nowMs();
    if (!state.postUpdateWatch) {
      return {
        action: "idle-no-update",
        consecutiveRapidCrashes: state.consecutiveRapidCrashes,
        threshold: this.threshold,
        windowMs: this.windowMs,
        rollbackTriggered: false,
        previousStableVersion: state.previousStableVersion,
        safeModeNotice: state.safeModeNotice ? { ...state.safeModeNotice } : null,
      };
    }

    const prev = state.activeBoot;
    if (prev && !prev.healthy) {
      const elapsed = now - prev.startedAtMs;
      if (elapsed >= 0 && elapsed < this.windowMs) {
        state.consecutiveRapidCrashes += 1;
        state.rapidCrashTimestampsMs.push(now);
      } else {
        state.consecutiveRapidCrashes = 0;
        state.rapidCrashTimestampsMs = [];
      }
    }

    if (state.consecutiveRapidCrashes >= this.threshold) {
      return this.triggerAutoRollback(state, now);
    }

    state.activeBoot = {
      version: options.version,
      startedAtMs: now,
      healthy: false,
    };
    await this.persist(state);

    return {
      action: "watching-boot",
      consecutiveRapidCrashes: state.consecutiveRapidCrashes,
      threshold: this.threshold,
      windowMs: this.windowMs,
      rollbackTriggered: false,
      previousStableVersion: state.postUpdateWatch.previousStableVersion,
      safeModeNotice: state.safeModeNotice ? { ...state.safeModeNotice } : null,
    };
  }

  /**
   * Explicitly records a caught crash during the active post-update boot window (`< 15s`).
   * Triggers immediate rollback + Safe Mode notice once `consecutiveRapidCrashes >= threshold`.
   */
  async recordRapidCrash(options?: {
    nowMs?: number;
    reason?: string;
  }): Promise<BootCrashCheckOutcome> {
    const state = await this.load();
    const now = options?.nowMs ?? this.nowMs();
    if (!state.postUpdateWatch) {
      return {
        action: "idle-no-update",
        consecutiveRapidCrashes: state.consecutiveRapidCrashes,
        threshold: this.threshold,
        windowMs: this.windowMs,
        rollbackTriggered: false,
        previousStableVersion: state.previousStableVersion,
        safeModeNotice: state.safeModeNotice ? { ...state.safeModeNotice } : null,
      };
    }

    const active = state.activeBoot;
    if (active && !active.healthy) {
      const elapsed = now - active.startedAtMs;
      if (elapsed >= 0 && elapsed < this.windowMs) {
        state.consecutiveRapidCrashes += 1;
        state.rapidCrashTimestampsMs.push(now);
      } else {
        state.consecutiveRapidCrashes = 0;
        state.rapidCrashTimestampsMs = [];
      }
      state.activeBoot = { ...active, healthy: true };
    } else {
      state.consecutiveRapidCrashes += 1;
      state.rapidCrashTimestampsMs.push(now);
    }

    if (state.consecutiveRapidCrashes >= this.threshold) {
      return this.triggerAutoRollback(state, now, options?.reason);
    }

    await this.persist(state);
    return {
      action: "watching-boot",
      consecutiveRapidCrashes: state.consecutiveRapidCrashes,
      threshold: this.threshold,
      windowMs: this.windowMs,
      rollbackTriggered: false,
      previousStableVersion: state.postUpdateWatch.previousStableVersion,
      safeModeNotice: state.safeModeNotice ? { ...state.safeModeNotice } : null,
    };
  }

  /** Marks boot healthy, disarming post-update watch (zero writes on virgin cold boot). */
  async markBootHealthy(): Promise<ExternalBootHealthState> {
    const state = await this.load();
    if (
      state.postUpdateWatch !== null ||
      (state.activeBoot !== null && !state.activeBoot.healthy) ||
      state.consecutiveRapidCrashes > 0
    ) {
      state.postUpdateWatch = null;
      if (state.activeBoot) state.activeBoot = { ...state.activeBoot, healthy: true };
      state.consecutiveRapidCrashes = 0;
      state.rapidCrashTimestampsMs = [];
      return this.persist(state);
    }
    return state;
  }

  async getSafeModeNotice(): Promise<SafeModeRollbackNotice | null> {
    const state = await this.load();
    return state.safeModeNotice ? { ...state.safeModeNotice } : null;
  }

  async dismissSafeModeNotice(): Promise<boolean> {
    const state = await this.load();
    if (!state.safeModeNotice) return false;
    state.safeModeNotice = null;
    await this.persist(state);
    return true;
  }
}

export const DEFAULT_CHANNEL_MANIFEST_URLS: Readonly<Record<ReleaseChannel, string>> = {
  stable: DEFAULT_SIGNED_MANIFEST_URL,
  beta: "https://github.com/bwiemz/astra-navi-desktop/releases/download/beta/runtime-manifest.json",
};

export function resolveChannelManifestUrl(
  channel: ReleaseChannel,
  overrides?: Readonly<Partial<Record<ReleaseChannel, string>>>,
): string {
  return overrides?.[channel] ?? DEFAULT_CHANNEL_MANIFEST_URLS[channel];
}

/**
 * Production core `SignedUpdater` managing `"stable" | "beta"` release channels,
 * cryptographic Ed25519 + SHA-256 verification, sealed `updater-state.enc` persistence,
 * and automatic boot-health crash-loop rollback with version quarantine.
 */
export class SignedUpdater {
  readonly bootCrashTracker: BootCrashTracker;
  private readonly enc: EncryptedStore;
  private readonly doc: SealedDocument;
  private readonly floorStore: UpdateFloorStore;
  private readonly options: SignedUpdaterOptions;
  private readonly platform: NodeJS.Platform;
  private readonly arch: string;
  private readonly nowMs: () => number;
  private readonly trustedKeysPem: readonly string[];
  private state: SignedUpdaterState | null = null;
  private opQueue: Promise<void> = Promise.resolve();

  constructor(options: SignedUpdaterOptions) {
    this.options = options;
    this.enc = options.encryptedStore;
    this.platform = options.platform ?? process.platform;
    this.arch = options.arch ?? process.arch;
    this.nowMs = options.nowMs ?? Date.now;
    this.trustedKeysPem = options.trustedPublicKeysPem ?? [BUNDLED_PLUGIN_RELEASE_PUBLIC_KEY_PEM];
    this.doc = new SealedDocument(
      join(this.enc.dataDir, "updater-state.json"),
      this.enc,
      UPDATER_STATE_SEALED_FILE,
    );
    this.floorStore =
      options.floorStore ??
      new UpdateFloorStore({ encryptedStore: this.enc, nowMs: this.nowMs });
    this.bootCrashTracker = new BootCrashTracker({
      dataDir: this.enc.dataDir,
      ...(options.externalRecoveryDir ? { externalRecoveryDir: options.externalRecoveryDir } : {}),
      ...(options.rapidCrashWindowMs ? { windowMs: options.rapidCrashWindowMs } : {}),
      ...(options.maxBootFailures ? { threshold: options.maxBootFailures } : {}),
      platform: this.platform,
      ...(options.env ? { env: options.env } : {}),
      nowMs: this.nowMs,
      ...(options.onSafeModeRollbackNotice
        ? { onSafeModeNotice: options.onSafeModeRollbackNotice }
        : {}),
    });
  }

  private runSerialized<T>(fn: () => Promise<T>): Promise<T> {
    const result = this.opQueue.then(fn);
    this.opQueue = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  async flush(): Promise<void> {
    await this.opQueue;
  }

  private managedDistribution(): ManagedDistributionChannel {
    return detectManagedDistributionChannel(
      this.options.env,
      this.options.exists ?? existsSync,
      {
        ...(this.options.execPath !== undefined ? { execPath: this.options.execPath } : {}),
        platform: this.platform,
        ...(this.options.windowsStore !== undefined
          ? { windowsStore: this.options.windowsStore }
          : {}),
      },
    );
  }

  isDisabledByDistribution(): boolean {
    const checkExists = this.options.exists ?? existsSync;
    if (!shouldCheckGithubUpdates(this.options.env, checkExists)) return true;
    return IN_APP_UPDATE_DISABLED_CHANNELS.has(this.managedDistribution());
  }

  private createDefaultState(): SignedUpdaterState {
    const maxBootFailures = Math.max(
      1,
      Math.min(10, Math.trunc(this.options.maxBootFailures ?? DEFAULT_MAX_BOOT_FAILURES)),
    );
    return {
      schemaVersion: 1,
      channel: this.options.defaultChannel ?? "stable",
      currentVersion: this.options.currentVersion,
      currentArtifactPath: this.options.currentArtifactPath ?? null,
      previousVersion: null,
      previousArtifactPath: null,
      stagedUpdate: null,
      pendingActivation: null,
      pendingBootAttempts: 0,
      failedBootCount: 0,
      bootInProgress: false,
      maxBootFailures,
      bootHealthy: true,
      blockedVersions: [],
      rollbackHistory: [],
      deltaFallbackHistory: [],
      lastCheckedAt: null,
      updatedAt: new Date(this.nowMs()).toISOString(),
    };
  }

  private async loadStateInternal(): Promise<SignedUpdaterState> {
    if (this.state) return this.cloneState(this.state);
    try {
      const raw = await this.enc.readEncrypted(UPDATER_STATE_SEALED_FILE);
      const parsedJson: unknown = JSON.parse(raw.toString("utf8"));
      const parsed = SignedUpdaterStateSchema.safeParse(parsedJson);
      if (!parsed.success) {
        throw new Error(
          `Invalid schema inside sealed ${UPDATER_STATE_SEALED_FILE}: ${parsed.error.message}`,
        );
      }
      this.state = parsed.data;
      return this.cloneState(this.state);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        this.state = this.createDefaultState();
        return this.cloneState(this.state);
      }
      throw new Error(
        `Failed to unseal ${UPDATER_STATE_SEALED_FILE} (fail-closed): ${withoutSecrets(
          error instanceof Error ? error.message : String(error),
        )}`,
        { cause: error },
      );
    }
  }

  /**
   * Loads sealed updater state from `updater-state.enc` without writing on cold boot.
   * Throws fail-closed if `updater-state.enc` exists but is tampered or corrupt.
   */
  loadState(): Promise<SignedUpdaterState> {
    return this.runSerialized(() => this.loadStateInternal());
  }

  private cloneState(state: SignedUpdaterState): SignedUpdaterState {
    return {
      ...state,
      stagedUpdate: state.stagedUpdate ? { ...state.stagedUpdate } : null,
      pendingActivation: state.pendingActivation ? { ...state.pendingActivation } : null,
      blockedVersions: [...state.blockedVersions],
      rollbackHistory: state.rollbackHistory.map((e) => ({ ...e })),
      deltaFallbackHistory: (state.deltaFallbackHistory ?? []).map((e) => ({ ...e })),
    };
  }

  private async saveState(state: SignedUpdaterState): Promise<SignedUpdaterState> {
    state.updatedAt = new Date(this.nowMs()).toISOString();
    const validated = SignedUpdaterStateSchema.parse(state);
    await this.doc.write(`${JSON.stringify(validated, null, 2)}\n`);
    this.state = validated;
    return this.cloneState(validated);
  }

  private formatStatus(
    state: SignedUpdaterState,
    safeModeRollbackNotice: SafeModeRollbackNotice | null = null,
  ): SignedUpdaterStatus {
    const managedDistribution = this.managedDistribution();
    return {
      channel: state.channel,
      managedDistribution,
      updatesDisabledByDistribution: this.isDisabledByDistribution(),
      currentVersion: state.currentVersion,
      currentArtifactPath: state.currentArtifactPath,
      previousVersion: state.previousVersion,
      previousArtifactPath: state.previousArtifactPath,
      stagedVersion: state.stagedUpdate?.version ?? null,
      pendingActivationVersion: state.pendingActivation?.version ?? null,
      pendingBootAttempts: state.pendingBootAttempts,
      failedBootCount: state.failedBootCount,
      maxBootFailures: state.maxBootFailures,
      bootHealthy: state.bootHealthy,
      blockedVersions: [...state.blockedVersions],
      rollbackCount: state.rollbackHistory.length,
      lastRollback: state.rollbackHistory[state.rollbackHistory.length - 1] ?? null,
      deltaFallbackCount: (state.deltaFallbackHistory ?? []).length,
      lastDeltaFallback:
        (state.deltaFallbackHistory ?? [])[(state.deltaFallbackHistory ?? []).length - 1] ?? null,
      lastCheckedAt: state.lastCheckedAt,
      safeModeRollbackNotice,
      externalRecoveryPath: this.bootCrashTracker.stateFilePath,
    };
  }

  private manifestOpsContext(): ManifestOpsContext {
    return {
      options: this.options,
      platform: this.platform,
      arch: this.arch,
      nowMs: this.nowMs,
      trustedKeysPem: this.trustedKeysPem,
      floorStore: this.floorStore,
      managedDistribution: () => this.managedDistribution(),
      isDisabledByDistribution: () => this.isDisabledByDistribution(),
      resolveChannelManifestUrl,
      resolveSafeStagingDir: () => this.resolveSafeStagingDir(),
      saveState: (s) => this.saveState(s),
      armPostUpdateWatch: (input) => this.bootCrashTracker.armPostUpdateWatch(input),
    };
  }

  private bootHealthOpsContext(): BootHealthOpsContext {
    return {
      currentVersionDefault: this.options.currentVersion,
      nowMs: this.nowMs,
      floorStore: this.floorStore,
      applyRollbackHook: this.options.applyRollbackHook,
      recordBootAttempt: (opts) => this.bootCrashTracker.recordBootAttempt(opts),
      recordRapidCrash: (opts) => this.bootCrashTracker.recordRapidCrash(opts),
      markExternalBootHealthy: () => this.bootCrashTracker.markBootHealthy(),
      getSafeModeNotice: () => this.bootCrashTracker.getSafeModeNotice(),
      saveState: (s) => this.saveState(s),
      formatStatus: (s, n) => this.formatStatus(s, n),
    };
  }

  getStatus(): Promise<SignedUpdaterStatus> {
    return this.runSerialized(async () => {
      const [state, notice] = await Promise.all([
        this.loadStateInternal(),
        this.bootCrashTracker.getSafeModeNotice(),
      ]);
      return this.formatStatus(state, notice);
    });
  }

  getSafeModeRollbackNotice(): Promise<SafeModeRollbackNotice | null> {
    return this.runSerialized(() => this.bootCrashTracker.getSafeModeNotice());
  }

  dismissSafeModeRollbackNotice(): Promise<boolean> {
    return this.runSerialized(() => this.bootCrashTracker.dismissSafeModeNotice());
  }

  /** Switches release channel (`"stable" | "beta"`) and persists atomically in `updater-state.enc`. */
  setChannel(channel: ReleaseChannel): Promise<SignedUpdaterStatus> {
    if (channel !== "stable" && channel !== "beta") {
      return Promise.reject(
        new Error(`Unsupported update channel "${String(channel)}"; expected "stable" or "beta".`),
      );
    }
    return this.runSerialized(async () => {
      const state = await this.loadStateInternal();
      state.channel = channel;
      const saved = await this.saveState(state);
      return this.formatStatus(saved);
    });
  }

  private async resolveSafeStagingDir(): Promise<string> {
    const dir = resolve(
      this.options.stagingDir ??
        join(
          userCacheDir({
            platform: this.platform,
            ...(this.options.env ? { env: this.options.env } : {}),
          }),
          "updates",
        ),
    );
    if (await isInsideDataDir(dir, this.enc.dataDir)) {
      throw new Error(`Refused update staging directory inside sealed dataDir (${dir}).`);
    }
    await mkdir(dir, { recursive: true, mode: 0o700 });
    return dir;
  }

  /**
   * Explicitly checks the active channel (`"stable"` or `"beta"`) manifest URL over HTTPS.
   * NEVER invoked automatically on cold boot.
   */
  checkForUpdate(): Promise<SignedUpdateCheckOutcome> {
    return this.runSerialized(async () =>
      runCheckForUpdate(this.manifestOpsContext(), await this.loadStateInternal()),
    );
  }

  /**
   * Verifies a signed manifest (Ed25519 + channel isolation + TUF floor + quarantine check),
   * verifies the artifact bytes SHA-256, stages atomically outside `dataDir`, and persists
   * sealed state in `updater-state.enc`.
   *
   * NOTE: Does NOT advance the sealed TUF floor (`update-floor.enc`) until `markBootHealthy()`
   * confirms the activated update booted cleanly, so a rolled-back broken release never blocks
   * subsequent legitimate hotfixes.
   */
  stageManifestUpdate(input: {
    rawManifest: unknown;
    artifactBytes?: Uint8Array;
    explicitArtifact?: SignedRuntimeArtifact;
  }): Promise<StageSignedUpdateOutcome> {
    return this.runSerialized(async () =>
      runStageManifestUpdate(this.manifestOpsContext(), await this.loadStateInternal(), input),
    );
  }

  /**
   * Activates a verified staged update after mandatory distribution & `openNoFollow` pre-spawn
   * SHA-256 re-check, recording `previousVersion` / `previousArtifactPath` and arming
   * boot-health rollback monitoring.
   */
  activateStagedUpdate(): Promise<ActivateSignedUpdateOutcome> {
    return this.runSerialized(async () =>
      runActivateStagedUpdate(this.manifestOpsContext(), await this.loadStateInternal()),
    );
  }

  /**
   * Called on desktop startup. Zero-network and zero-write when no pending activation exists.
   *
   * When a staged update is pending boot-health confirmation:
   * - If the prior boot attempt never reached `markBootHealthy()`, increments `failedBootCount`.
   * - If `failedBootCount >= maxBootFailures` (default `2`), automatically rolls back to
   *   `previousVersion` / `previousArtifactPath`, quarantines the failed version in
   *   `blockedVersions`, and records a structured `RollbackEvent`.
   * - Otherwise increments `pendingBootAttempts` and persists atomically before app load.
   */
  recordBootStartup(): Promise<BootHealthCheckResult> {
    return this.runSerialized(async () =>
      runRecordBootStartup(this.bootHealthOpsContext(), await this.loadStateInternal()),
    );
  }

  /**
   * Explicitly records a caught fatal boot crash for a pending update. Triggers immediate
   * automatic rollback once `failedBootCount >= maxBootFailures`.
   */
  recordBootFailure(
    reason = "Uncaught boot crash before markBootHealthy().",
  ): Promise<BootHealthCheckResult> {
    return this.runSerialized(async () =>
      runRecordBootFailure(this.bootHealthOpsContext(), await this.loadStateInternal(), reason),
    );
  }

  /**
   * Confirms the current boot succeeded cleanly, advancing the sealed TUF anti-rollback floor
   * ONLY after healthy confirmation and clearing pending rollback counters.
   * Zero-write on cold boot when already healthy.
   */
  markBootHealthy(): Promise<SignedUpdaterStatus> {
    return this.runSerialized(async () =>
      runMarkBootHealthy(this.bootHealthOpsContext(), await this.loadStateInternal()),
    );
  }

  /**
   * Squirrel.Mac signed `BinaryDelta` update staging with automatic corrupt-delta fallback:
   * 1. Verifies the Ed25519-signed `SignedMacDeltaFeed` (expiry, pinned HTTPS URLs, channel, TUF floor).
   * 2. Attempts the matching `.delta` upgrade (verifying Ed25519 package signature, SHA-256,
   *    and binary patch-apply integrity against `fullZip.sha256`).
   * 3. If `.delta` fails signature, SHA-256, download, OR patch-apply integrity, records a
   *    `DeltaFallbackAuditEvent` and AUTOMATICALLY falls back to downloading & verifying the
   *    full signed `.zip` from `fullZip.url`.
   * 4. Fails closed (staging nothing) if the full `.zip` is ALSO tampered or unverifiable.
   */
  stageMacBinaryDeltaUpdate(
    input: StageMacBinaryDeltaInput,
  ): Promise<StageMacBinaryDeltaOutcome> {
    return this.runSerialized(async () =>
      runStageMacBinaryDeltaUpdate(
        {
          options: this.options,
          platform: this.platform,
          nowMs: this.nowMs,
          trustedKeysPem: this.trustedKeysPem,
          floorStore: this.floorStore,
          managedDistribution: () => this.managedDistribution(),
          isDisabledByDistribution: () => this.isDisabledByDistribution(),
          resolveSafeStagingDir: () => this.resolveSafeStagingDir(),
          saveState: (s) => this.saveState(s),
          verifyFeed: verifyMacDeltaFeed,
          verifyPackageSignature: verifyMacDeltaPackageSignature,
          applyPatch: applyBinaryDeltaPatch,
        },
        await this.loadStateInternal(),
        input,
      ),
    );
  }

  /** Operator-initiated manual rollback to `previousVersion` / `previousArtifactPath`. */
  rollbackNow(reason = "Operator requested manual rollback."): Promise<{
    ok: boolean;
    event?: RollbackEvent;
    reason?: string;
  }> {
    return this.runSerialized(async () => {
      const state = await this.loadStateInternal();
      const targetVersion = state.pendingActivation?.previousVersion ?? state.previousVersion;
      if (!targetVersion || targetVersion === state.currentVersion) {
        return {
          ok: false,
          reason: "No distinct previous version is recorded to roll back to.",
        };
      }
      const event = await runExecuteRollback(this.bootHealthOpsContext(), state, reason);
      return { ok: true, event };
    });
  }
}

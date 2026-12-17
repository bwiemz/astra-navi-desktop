import { randomUUID } from "node:crypto";
import { constants as fsConstants, existsSync } from "node:fs";
import { lstat, mkdir, rm } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { z } from "zod";
import { shouldCheckGithubUpdates } from "../shared/distribution.ts";
import { writeFileDurably } from "./durableFile.ts";
import type { EncryptedStore } from "./encryptedStore.ts";
import { openNoFollow } from "./noFollowOpen.ts";
import { BUNDLED_PLUGIN_RELEASE_PUBLIC_KEY_PEM } from "./pluginWasmMeta.ts";
import { SealedDocument } from "./sealedFile.ts";
import { withoutSecrets } from "./secrets.ts";
import {
  DEFAULT_PINNED_MANIFEST_ORIGINS,
  DEFAULT_SIGNED_MANIFEST_URL,
  UpdateFloorStore,
  compareRuntimeSemver,
  downloadPinnedArtifact,
  parseRuntimeSemver,
  selectManifestArtifact,
  stageVerifiedBytesAtomically,
  validatePinnedHttpsUrl,
  verifyBytesSha256,
  verifyPinnedBinaryBeforeSpawn,
  verifySignedRuntimeManifest,
  type PinnedOriginRule,
  type SignedRuntimeArch,
  type SignedRuntimeArtifact,
  type SignedRuntimeManifest,
  type SignedRuntimePlatform,
  type UpdateFloorState,
} from "./signedRuntimeManifest.ts";
import { isInsideDataDir, userCacheDir } from "./transientDirs.ts";
import {
  IN_APP_UPDATE_DISABLED_CHANNELS,
  detectManagedDistributionChannel,
  type ManagedDistributionChannel,
} from "./updateCheck.ts";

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
const MAX_EXTERNAL_BOOT_HEALTH_BYTES = 16 * 1024;
const MAX_ROLLBACK_HISTORY = 25;
const MAX_BLOCKED_VERSIONS = 64;
const MAX_MANIFEST_BYTES = 256 * 1024;

export const SafeModeRollbackNoticeSchema = z.object({
  active: z.boolean(),
  failedVersion: z.string().min(1).max(64),
  rolledBackToVersion: z.string().min(1).max(64),
  rolledBackToArtifactPath: z.string().max(1024).nullable(),
  consecutiveRapidCrashes: z.number().int().min(0),
  windowMs: z.number().int().min(1_000),
  triggeredAtIso: z.string().min(1).max(64),
  reason: z.string().min(1).max(400),
});

export type SafeModeRollbackNotice = z.infer<typeof SafeModeRollbackNoticeSchema>;

const ExternalBootHealthStateSchema = z.object({
  schemaVersion: z.literal(1),
  previousStableVersion: z.string().max(64).nullable(),
  previousArtifactPath: z.string().max(1024).nullable(),
  postUpdateWatch: z
    .object({
      targetVersion: z.string().min(1).max(64),
      previousStableVersion: z.string().min(1).max(64),
      previousArtifactPath: z.string().max(1024).nullable(),
      armedAtMs: z.number().finite(),
    })
    .nullable(),
  activeBoot: z
    .object({
      version: z.string().min(1).max(64),
      startedAtMs: z.number().finite(),
      healthy: z.boolean(),
    })
    .nullable(),
  consecutiveRapidCrashes: z.number().int().min(0).max(100),
  rapidCrashTimestampsMs: z.array(z.number().finite()).max(32),
  safeModeNotice: SafeModeRollbackNoticeSchema.nullable(),
  updatedAt: z.string().min(1).max(64),
});

export type ExternalBootHealthState = z.infer<typeof ExternalBootHealthStateSchema>;

export interface BootCrashTrackerOptions {
  /** Directory STRICTLY OUTSIDE sealed `dataDir` for crash-loop recovery state. */
  externalRecoveryDir?: string;
  /** Sealed `dataDir` path used to derive sibling recovery dir & assert strict separation. */
  dataDir: string;
  /** Rapid crash window in ms (default 15,000 ms). */
  windowMs?: number;
  /** Consecutive rapid crashes required to trigger auto-rollback + Safe Mode notice (default 2). */
  threshold?: number;
  platform?: NodeJS.Platform;
  env?: Record<string, string | undefined>;
  nowMs?: () => number;
  onAutoRollback?: (notice: SafeModeRollbackNotice) => Promise<void> | void;
  onSafeModeNotice?: (notice: SafeModeRollbackNotice) => void;
}

export interface BootCrashCheckOutcome {
  action: "idle-no-update" | "watching-boot" | "auto-rollback-triggered";
  consecutiveRapidCrashes: number;
  threshold: number;
  windowMs: number;
  rollbackTriggered: boolean;
  previousStableVersion: string | null;
  safeModeNotice: SafeModeRollbackNotice | null;
}

/**
 * Resolves the default external recovery state directory strictly OUTSIDE `dataDir`
 * (sibling OS app-state directory `<dirname(dataDir)>/astra-recovery`, falling back to
 * `<userCacheDir>/recovery` if `dataDir` sits at a filesystem root).
 */
export function resolveDefaultExternalRecoveryDir(options: {
  dataDir: string;
  platform?: NodeJS.Platform;
  env?: Record<string, string | undefined>;
}): string {
  const absDataDir = resolve(options.dataDir);
  const parent = dirname(absDataDir);
  if (parent && parent !== absDataDir) {
    return join(parent, "astra-recovery");
  }
  return join(
    userCacheDir({
      ...(options.platform ? { platform: options.platform } : {}),
      ...(options.env ? { env: options.env } : {}),
    }),
    "recovery",
  );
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

export type ReleaseChannel = "stable" | "beta";

export const DEFAULT_CHANNEL_MANIFEST_URLS: Readonly<Record<ReleaseChannel, string>> = {
  stable: DEFAULT_SIGNED_MANIFEST_URL,
  beta: "https://github.com/bwiemz/astra-navi-desktop/releases/download/beta/runtime-manifest.json",
};

const StagedUpdateRecordSchema = z.object({
  version: z.string().min(1).max(64),
  channel: z.enum(["stable", "beta"]),
  sequenceNumber: z.number().int().min(1),
  issuedAt: z.string().min(1).max(64),
  artifactId: z.string().min(1).max(128),
  artifactPath: z.string().min(1).max(1024),
  sha256: z.string().regex(/^[0-9a-f]{64}$/i),
  previousVersion: z.string().min(1).max(64),
  previousArtifactPath: z.string().max(1024).nullable(),
  stagedAt: z.string().min(1).max(64),
  appliedAt: z.string().min(1).max(64).nullable(),
});

export type StagedUpdateRecord = z.infer<typeof StagedUpdateRecordSchema>;

const RollbackEventSchema = z.object({
  id: z.string().min(1).max(64),
  at: z.string().min(1).max(64),
  failedVersion: z.string().min(1).max(64),
  rolledBackToVersion: z.string().min(1).max(64),
  rolledBackToArtifactPath: z.string().max(1024).nullable(),
  channel: z.enum(["stable", "beta"]),
  attempts: z.number().int().min(0),
  maxBootFailures: z.number().int().min(1),
  reason: z.string().min(1).max(400),
});

export type RollbackEvent = z.infer<typeof RollbackEventSchema>;

const SignedUpdaterStateSchema = z.object({
  schemaVersion: z.literal(1),
  channel: z.enum(["stable", "beta"]),
  currentVersion: z.string().min(1).max(64),
  currentArtifactPath: z.string().max(1024).nullable(),
  previousVersion: z.string().max(64).nullable(),
  previousArtifactPath: z.string().max(1024).nullable(),
  stagedUpdate: StagedUpdateRecordSchema.nullable(),
  pendingActivation: StagedUpdateRecordSchema.nullable(),
  pendingBootAttempts: z.number().int().min(0),
  failedBootCount: z.number().int().min(0),
  bootInProgress: z.boolean(),
  maxBootFailures: z.number().int().min(1).max(10),
  bootHealthy: z.boolean(),
  blockedVersions: z.array(z.string().min(1).max(64)).max(MAX_BLOCKED_VERSIONS),
  rollbackHistory: z.array(RollbackEventSchema).max(MAX_ROLLBACK_HISTORY),
  lastCheckedAt: z.string().max(64).nullable(),
  updatedAt: z.string().min(1).max(64),
});

export type SignedUpdaterState = z.infer<typeof SignedUpdaterStateSchema>;

export interface SignedUpdaterStatus {
  channel: ReleaseChannel;
  managedDistribution: ManagedDistributionChannel;
  updatesDisabledByDistribution: boolean;
  currentVersion: string;
  currentArtifactPath: string | null;
  previousVersion: string | null;
  previousArtifactPath: string | null;
  stagedVersion: string | null;
  pendingActivationVersion: string | null;
  pendingBootAttempts: number;
  failedBootCount: number;
  maxBootFailures: number;
  bootHealthy: boolean;
  blockedVersions: readonly string[];
  rollbackCount: number;
  lastRollback: RollbackEvent | null;
  lastCheckedAt: string | null;
  safeModeRollbackNotice?: SafeModeRollbackNotice | null;
  externalRecoveryPath?: string;
}

export interface BootHealthCheckResult {
  action: "healthy-no-pending" | "boot-attempt-recorded" | "rolled-back";
  currentVersion: string;
  pendingBootAttempts: number;
  failedBootCount: number;
  maxBootFailures: number;
  rolledBack: boolean;
  rollbackEvent: RollbackEvent | null;
  quarantinedVersion: string | null;
  safeModeNotice?: SafeModeRollbackNotice | null;
}

export type SignedUpdateCheckOutcome =
  | {
      ok: true;
      status: "disabled" | "up-to-date" | "available" | "quarantined";
      channel: ReleaseChannel;
      managedDistribution: ManagedDistributionChannel;
      currentVersion: string;
      latestVersion?: string;
      manifest?: SignedRuntimeManifest;
      selectedArtifact?: SignedRuntimeArtifact | null;
      reason: string;
    }
  | {
      ok: false;
      code: string;
      channel: ReleaseChannel;
      managedDistribution: ManagedDistributionChannel;
      reason: string;
    };

export type StageSignedUpdateOutcome =
  | {
      ok: true;
      staged: StagedUpdateRecord;
      floor: UpdateFloorState | null;
    }
  | {
      ok: false;
      code: string;
      reason: string;
    };

export type ActivateSignedUpdateOutcome =
  | {
      ok: true;
      activated: StagedUpdateRecord;
      state: SignedUpdaterState;
    }
  | {
      ok: false;
      code: string;
      reason: string;
    };

export interface SignedUpdaterOptions {
  encryptedStore: EncryptedStore;
  currentVersion: string;
  currentArtifactPath?: string | null;
  defaultChannel?: ReleaseChannel;
  maxBootFailures?: number;
  trustedPublicKeysPem?: readonly string[];
  channelManifestUrls?: Readonly<Partial<Record<ReleaseChannel, string>>>;
  pinnedManifestOrigins?: readonly PinnedOriginRule[];
  pinnedArtifactOrigins?: Readonly<
    Partial<Record<"app" | "wasmtime" | "llama-server" | "companion", readonly PinnedOriginRule[]>>
  >;
  allowedRedirectOrigins?: readonly string[];
  stagingDir?: string;
  /** Directory STRICTLY OUTSIDE `dataDir` for external `BootCrashTracker` recovery state. */
  externalRecoveryDir?: string;
  /** Rapid crash window in ms for post-update auto-rollback (default `15_000`). */
  rapidCrashWindowMs?: number;
  platform?: NodeJS.Platform;
  arch?: string;
  env?: Record<string, string | undefined>;
  exists?: (path: string) => boolean;
  execPath?: string;
  windowsStore?: boolean;
  nowMs?: () => number;
  fetchImpl?: typeof fetch;
  floorStore?: UpdateFloorStore | null;
  applyArtifactHook?: (staged: StagedUpdateRecord) => Promise<void> | void;
  applyRollbackHook?: (event: RollbackEvent) => Promise<void> | void;
  onSafeModeRollbackNotice?: (notice: SafeModeRollbackNotice) => void;
}

export function resolveChannelManifestUrl(
  channel: ReleaseChannel,
  overrides?: Readonly<Partial<Record<ReleaseChannel, string>>>,
): string {
  return overrides?.[channel] ?? DEFAULT_CHANNEL_MANIFEST_URLS[channel];
}

function normalizePlatform(p: NodeJS.Platform): SignedRuntimePlatform | null {
  if (p === "linux" || p === "win32" || p === "darwin") return p;
  return null;
}

function normalizeArch(a: string): SignedRuntimeArch | null {
  if (a === "x64" || a === "arm64") return a;
  return null;
}

function safeStagedFilename(artifact: SignedRuntimeArtifact, channel: ReleaseChannel): string {
  const urlPath = new URL(artifact.url).pathname;
  const rawBase = basename(urlPath).replace(/[^A-Za-z0-9._-]/g, "_");
  const clean = rawBase && rawBase !== "." && rawBase !== ".." ? rawBase : `${artifact.id}.bin`;
  return `${channel}-${artifact.version}-${clean}`;
}

function isPrereleaseVersion(version: string): boolean {
  const parsed = parseRuntimeSemver(version);
  return parsed !== null && parsed.prerelease.length > 0;
}

async function readBoundedManifestText(response: Response, maxBytes: number): Promise<string> {
  const contentLen = response.headers.get("content-length");
  if (contentLen !== null) {
    const parsed = Number(contentLen);
    if (Number.isFinite(parsed) && parsed > maxBytes) {
      await response.body?.cancel().catch(() => undefined);
      throw new Error(`MANIFEST_TOO_LARGE: Content-Length ${parsed} exceeds ${maxBytes} byte limit.`);
    }
  }
  const reader = response.body?.getReader();
  if (reader) {
    const decoder = new TextDecoder("utf-8");
    const chunks: string[] = [];
    let total = 0;
    try {
      for (;;) {
        const next = await reader.read();
        if (next.done) break;
        if (next.value) {
          total += next.value.byteLength;
          if (total > maxBytes) {
            await reader.cancel().catch(() => undefined);
            throw new Error(`MANIFEST_TOO_LARGE: Stream exceeded ${maxBytes} byte limit.`);
          }
          chunks.push(decoder.decode(next.value, { stream: true }));
        }
      }
      chunks.push(decoder.decode());
      return chunks.join("");
    } catch (err) {
      await reader.cancel().catch(() => undefined);
      throw err;
    }
  }
  const text = await response.text();
  if (Buffer.byteLength(text, "utf8") > maxBytes) {
    throw new Error(`MANIFEST_TOO_LARGE: Payload exceeded ${maxBytes} byte limit.`);
  }
  return text;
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
      lastCheckedAt: state.lastCheckedAt,
      safeModeRollbackNotice,
      externalRecoveryPath: this.bootCrashTracker.stateFilePath,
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
    return this.runSerialized(async () => {
      const state = await this.loadStateInternal();
      const managedDistribution = this.managedDistribution();
      if (this.isDisabledByDistribution()) {
        return {
          ok: true,
          status: "disabled",
          channel: state.channel,
          managedDistribution,
          currentVersion: state.currentVersion,
          reason: `In-app updates are disabled on managed distribution channel "${managedDistribution}".`,
        };
      }

      const manifestUrl = resolveChannelManifestUrl(state.channel, this.options.channelManifestUrls);
      const pinnedOrigins = this.options.pinnedManifestOrigins ?? DEFAULT_PINNED_MANIFEST_ORIGINS;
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

      const fetchFn = this.options.fetchImpl ?? fetch;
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

      const floorState = await this.floorStore.load();
      const verified = verifySignedRuntimeManifest(rawManifest, {
        trustedPublicKeysPem: this.trustedKeysPem,
        currentVersion: state.currentVersion,
        floorState,
        nowMs: this.nowMs,
        ...(this.options.pinnedArtifactOrigins
          ? { pinnedArtifactOrigins: this.options.pinnedArtifactOrigins }
          : {}),
      });

      state.lastCheckedAt = new Date(this.nowMs()).toISOString();
      await this.saveState(state);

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

      const runtimePlatform = normalizePlatform(this.platform);
      const runtimeArch = normalizeArch(this.arch);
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
    });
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
    return this.runSerialized(async () => {
      if (this.isDisabledByDistribution()) {
        return {
          ok: false,
          code: "CHANNEL_DISABLED",
          reason: `In-app updates are disabled on ${this.managedDistribution()} distribution channel.`,
        };
      }

      const state = await this.loadStateInternal();
      const floorState = await this.floorStore.load();
      const verified = verifySignedRuntimeManifest(input.rawManifest, {
        trustedPublicKeysPem: this.trustedKeysPem,
        currentVersion: state.currentVersion,
        floorState,
        nowMs: this.nowMs,
        ...(this.options.pinnedArtifactOrigins
          ? { pinnedArtifactOrigins: this.options.pinnedArtifactOrigins }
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

      const runtimePlatform = normalizePlatform(this.platform);
      const runtimeArch = normalizeArch(this.arch);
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
          reason: `No signed app artifact in manifest for ${this.platform}-${this.arch}.`,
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
          ...(this.options.pinnedArtifactOrigins?.app
            ? { pinnedOrigins: this.options.pinnedArtifactOrigins.app }
            : {}),
          ...(this.options.allowedRedirectOrigins
            ? { allowedRedirectOrigins: this.options.allowedRedirectOrigins }
            : {}),
          ...(this.options.fetchImpl ? { fetchImpl: this.options.fetchImpl } : {}),
        });
        if (!downloaded.ok) {
          return { ok: false, code: downloaded.code, reason: downloaded.reason };
        }
        bytes = downloaded.bytes;
      }

      let stagingDir: string;
      try {
        stagingDir = await this.resolveSafeStagingDir();
      } catch (error) {
        return {
          ok: false,
          code: "UNSAFE_STAGING_DIR",
          reason: error instanceof Error ? error.message : String(error),
        };
      }

      const destPath = join(stagingDir, safeStagedFilename(artifact, state.channel));
      const stagedWrite = await stageVerifiedBytesAtomically(destPath, bytes, artifact.sha256, {
        mode: this.platform === "win32" ? 0o600 : 0o700,
        platform: this.platform,
      });
      if (!stagedWrite.ok) {
        await rm(destPath, { force: true }).catch(() => undefined);
        return { ok: false, code: "STAGING_FAILED", reason: stagedWrite.reason };
      }

      const stagedRecord: StagedUpdateRecord = {
        version: verified.manifest.appVersion,
        channel: state.channel,
        sequenceNumber: verified.manifest.sequenceNumber,
        issuedAt: verified.manifest.issuedAt,
        artifactId: artifact.id,
        artifactPath: stagedWrite.path,
        sha256: stagedWrite.sha256,
        previousVersion: state.currentVersion,
        previousArtifactPath: state.currentArtifactPath,
        stagedAt: new Date(this.nowMs()).toISOString(),
        appliedAt: null,
      };

      state.stagedUpdate = stagedRecord;
      await this.saveState(state);

      return { ok: true, staged: { ...stagedRecord }, floor: floorState };
    });
  }

  /**
   * Activates a verified staged update after mandatory distribution & `openNoFollow` pre-spawn
   * SHA-256 re-check, recording `previousVersion` / `previousArtifactPath` and arming
   * boot-health rollback monitoring.
   */
  activateStagedUpdate(): Promise<ActivateSignedUpdateOutcome> {
    return this.runSerialized(async () => {
      if (this.isDisabledByDistribution()) {
        return {
          ok: false,
          code: "CHANNEL_DISABLED",
          reason: `In-app updates are disabled on ${this.managedDistribution()} distribution channel.`,
        };
      }

      const state = await this.loadStateInternal();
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
        platform: this.platform,
      });
      if (!preSpawn.ok) {
        return { ok: false, code: preSpawn.code, reason: preSpawn.reason };
      }

      const activated: StagedUpdateRecord = {
        ...staged,
        appliedAt: new Date(this.nowMs()).toISOString(),
      };
      if (this.options.applyArtifactHook) {
        await this.options.applyArtifactHook({ ...activated });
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

      const saved = await this.saveState(state);
      await this.bootCrashTracker.armPostUpdateWatch({
        targetVersion: activated.version,
        previousStableVersion: staged.previousVersion,
        previousArtifactPath: staged.previousArtifactPath,
      });
      return { ok: true, activated, state: saved };
    });
  }

  private async executeRollback(
    state: SignedUpdaterState,
    reason: string,
  ): Promise<RollbackEvent> {
    const failedVersion = state.pendingActivation?.version ?? state.currentVersion;
    const targetVersion =
      state.pendingActivation?.previousVersion ??
      state.previousVersion ??
      this.options.currentVersion;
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
      at: new Date(this.nowMs()).toISOString(),
      failedVersion,
      rolledBackToVersion: targetVersion,
      rolledBackToArtifactPath: targetArtifactPath,
      channel: state.channel,
      attempts: Math.max(state.pendingBootAttempts, state.failedBootCount),
      maxBootFailures: state.maxBootFailures,
      reason: withoutSecrets(reason).slice(0, 400),
    };

    if (this.options.applyRollbackHook) {
      await this.options.applyRollbackHook({ ...event });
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

    await this.saveState(state);
    return event;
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
    return this.runSerialized(async () => {
      const state = await this.loadStateInternal();
      const externalCheck = await this.bootCrashTracker.recordBootAttempt({
        version: state.pendingActivation?.version ?? state.currentVersion,
      });

      if (!state.pendingActivation || state.bootHealthy) {
        if (externalCheck.rollbackTriggered && externalCheck.safeModeNotice) {
          const event = await this.executeRollback(
            state,
            externalCheck.safeModeNotice.reason,
          );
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
        const event = await this.executeRollback(state, reason);
        let safeModeNotice = externalCheck.safeModeNotice;
        if (!safeModeNotice) {
          const triggered = await this.bootCrashTracker.recordRapidCrash({ reason });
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
      await this.saveState(state);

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
    });
  }

  /**
   * Explicitly records a caught fatal boot crash for a pending update. Triggers immediate
   * automatic rollback once `failedBootCount >= maxBootFailures`.
   */
  recordBootFailure(
    reason = "Uncaught boot crash before markBootHealthy().",
  ): Promise<BootHealthCheckResult> {
    return this.runSerialized(async () => {
      const state = await this.loadStateInternal();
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
      const extCrash = await this.bootCrashTracker.recordRapidCrash({ reason });

      if (extCrash.rollbackTriggered || state.failedBootCount >= state.maxBootFailures) {
        const failedVer = state.pendingActivation.version;
        const event = await this.executeRollback(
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

      await this.saveState(state);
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
    });
  }

  /**
   * Confirms the current boot succeeded cleanly, advancing the sealed TUF anti-rollback floor
   * ONLY after healthy confirmation and clearing pending rollback counters.
   * Zero-write on cold boot when already healthy.
   */
  markBootHealthy(): Promise<SignedUpdaterStatus> {
    return this.runSerialized(async () => {
      const state = await this.loadStateInternal();
      const pending = state.pendingActivation;
      if (pending) {
        const existingFloor = await this.floorStore.load();
        const nextMinVersion =
          existingFloor && compareRuntimeSemver(existingFloor.minInstalledVersion, pending.version) > 0
            ? existingFloor.minInstalledVersion
            : pending.version;
        await this.floorStore.advanceFloor({
          sequenceNumber: pending.sequenceNumber,
          minInstalledVersion: nextMinVersion,
          lastManifestIssuedAt: pending.issuedAt,
        });
      }
      await this.bootCrashTracker.markBootHealthy();
      const notice = await this.bootCrashTracker.getSafeModeNotice();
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
        const saved = await this.saveState(state);
        return this.formatStatus(saved, notice);
      }
      return this.formatStatus(state, notice);
    });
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
      const event = await this.executeRollback(state, reason);
      return { ok: true, event };
    });
  }
}

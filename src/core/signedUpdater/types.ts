import type { z } from "zod";
import type { EncryptedStore } from "../encryptedStore.ts";
import type {
  PinnedOriginRule,
  SignedRuntimeArtifact,
  SignedRuntimeManifest,
  UpdateFloorState,
  UpdateFloorStore,
} from "../signedRuntimeManifest.ts";
import type { ManagedDistributionChannel } from "../updateCheck.ts";
import type {
  DeltaFallbackAuditEventSchema,
  ExternalBootHealthStateSchema,
  MacDeltaEntrySchema,
  RollbackEventSchema,
  SafeModeRollbackNoticeSchema,
  SignedMacDeltaFeedSchema,
  SignedUpdaterStateSchema,
  StagedUpdateRecordSchema,
  UnsignedMacDeltaFeedSchema,
} from "./schemas.ts";

export type MacDeltaEntry = z.infer<typeof MacDeltaEntrySchema>;
export type UnsignedMacDeltaFeed = z.infer<typeof UnsignedMacDeltaFeedSchema>;
export type SignedMacDeltaFeed = z.infer<typeof SignedMacDeltaFeedSchema>;
export type DeltaFallbackAuditEvent = z.infer<typeof DeltaFallbackAuditEventSchema>;

export interface GenerateMacDeltaFeedInput {
  readonly version: string;
  readonly tag?: string;
  readonly arch: "arm64" | "x64";
  readonly sequenceNumber: number;
  readonly fullZipUrl: string;
  readonly fullZipSha256: string;
  readonly fullZipSizeBytes: number;
  readonly deltas?: readonly MacDeltaEntry[];
  readonly releaseNotes?: string;
  readonly issuedAt?: string;
  readonly expiresAt?: string;
  readonly privateKeyPem?: string;
}

export type VerifyMacDeltaFeedResult =
  | { ok: true; feed: SignedMacDeltaFeed }
  | { ok: false; code: string; reason: string };

export type SafeModeRollbackNotice = z.infer<typeof SafeModeRollbackNoticeSchema>;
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

export type ReleaseChannel = "stable" | "beta";

export type StagedUpdateRecord = z.infer<typeof StagedUpdateRecordSchema>;
export type RollbackEvent = z.infer<typeof RollbackEventSchema>;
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
  deltaFallbackCount?: number;
  lastDeltaFallback?: DeltaFallbackAuditEvent | null;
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

export type StageMacBinaryDeltaOutcome =
  | {
      ok: true;
      usedDelta: boolean;
      fallbackTriggered: boolean;
      fallbackAudit: DeltaFallbackAuditEvent | null;
      staged: StagedUpdateRecord;
    }
  | {
      ok: false;
      code: string;
      reason: string;
      fallbackTriggered: boolean;
      fallbackAudit: DeltaFallbackAuditEvent | null;
    };

export interface StageMacBinaryDeltaInput {
  readonly rawFeed: unknown;
  readonly baseArchiveBytes?: Uint8Array;
  readonly deltaBytes?: Uint8Array;
  readonly fullZipBytes?: Uint8Array;
  readonly requireDeltaSignature?: boolean;
  readonly applyDelta?: (
    baseBytes: Uint8Array,
    deltaBytes: Uint8Array,
  ) =>
    | Promise<{ ok: true; targetBytes: Uint8Array } | { ok: false; code?: string; reason: string }>
    | { ok: true; targetBytes: Uint8Array }
    | { ok: false; code?: string; reason: string };
}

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
  onDeltaFallbackAudit?: (event: DeltaFallbackAuditEvent) => void;
}

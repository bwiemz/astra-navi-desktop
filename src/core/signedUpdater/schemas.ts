import { z } from "zod";
import { lazySchema } from "../../shared/lazySchema.ts";
import { parseRuntimeSemver } from "../signedRuntimeManifest.ts";

export const MAX_EXTERNAL_BOOT_HEALTH_BYTES = 16 * 1024;
export const MAX_ROLLBACK_HISTORY = 25;
export const MAX_DELTA_FALLBACK_HISTORY = 25;
export const MAX_BLOCKED_VERSIONS = 64;
export const MAX_MANIFEST_BYTES = 256 * 1024;
export const SHA256_HEX64_RE = /^[0-9a-f]{64}$/i;

export const BINARY_DELTA_MAGIC = Buffer.from("ANDELTA1", "ascii");
export const MAX_BINARY_DELTA_TARGET_BYTES = 512 * 1024 * 1024;

export const MacDeltaEntrySchema = lazySchema(() => z.object({
  fromVersion: z
    .string()
    .refine((v) => parseRuntimeSemver(v) !== null, "fromVersion must be valid SemVer"),
  deltaUrl: z.string().min(1).max(2048),
  deltaSha256: z
    .string()
    .regex(SHA256_HEX64_RE, "deltaSha256 must be 64 hex chars")
    .transform((v) => v.toLowerCase()),
  deltaSizeBytes: z.number().int().positive(),
  deltaSignature: z.string().min(1).max(512).optional(),
}));

export const UnsignedMacDeltaFeedSchema = lazySchema(() => z.object({
  schemaVersion: z.literal(1),
  format: z.literal("squirrel-mac-binary-delta"),
  appId: z.literal("app.astranavi.Desktop"),
  version: z
    .string()
    .refine((v) => parseRuntimeSemver(v) !== null, "version must be valid SemVer"),
  tag: z.string().min(1).max(128),
  arch: z.enum(["arm64", "x64"]),
  sequenceNumber: z.number().int().min(1),
  issuedAt: z.string().min(1).max(64),
  expiresAt: z.string().min(1).max(64),
  fullZip: z.object({
    url: z.string().min(1).max(2048),
    sha256: z
      .string()
      .regex(SHA256_HEX64_RE, "fullZip.sha256 must be 64 hex chars")
      .transform((v) => v.toLowerCase()),
    sizeBytes: z.number().int().positive(),
  }),
  deltas: z.array(MacDeltaEntrySchema),
  squirrelReleases: z.object({
    currentRelease: z.string().min(1).max(64),
    releases: z
      .array(
        z.object({
          version: z.string().min(1).max(64),
          updateTo: z.object({
            version: z.string().min(1).max(64),
            url: z.string().min(1).max(2048),
            sha256: z.string().regex(SHA256_HEX64_RE),
            notes: z.string().max(1000).optional(),
          }),
        }),
      )
      .min(1),
  }),
}));

export const SignedMacDeltaFeedSchema = lazySchema(() => UnsignedMacDeltaFeedSchema.extend({
  signature: z.string().min(1).max(512),
}));

export const DeltaFallbackAuditEventSchema = lazySchema(() => z.object({
  id: z.string().min(1).max(64),
  at: z.string().min(1).max(64),
  version: z.string().min(1).max(64),
  fromVersion: z.string().min(1).max(64),
  arch: z.enum(["arm64", "x64"]),
  deltaUrl: z.string().min(1).max(2048),
  failureStage: z.enum([
    "delta-signature",
    "delta-sha256",
    "delta-download",
    "delta-patch-apply",
  ]),
  failureCode: z.string().min(1).max(64),
  reason: z.string().min(1).max(400),
  fallbackUrl: z.string().min(1).max(2048),
  fallbackSucceeded: z.boolean(),
  fallbackSha256: z.string().regex(SHA256_HEX64_RE).nullable(),
}));

export const SafeModeRollbackNoticeSchema = lazySchema(() => z.object({
  active: z.boolean(),
  failedVersion: z.string().min(1).max(64),
  rolledBackToVersion: z.string().min(1).max(64),
  rolledBackToArtifactPath: z.string().max(1024).nullable(),
  consecutiveRapidCrashes: z.number().int().min(0),
  windowMs: z.number().int().min(1_000),
  triggeredAtIso: z.string().min(1).max(64),
  reason: z.string().min(1).max(400),
}));

export const ExternalBootHealthStateSchema = lazySchema(() => z.object({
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
}));

export const StagedUpdateRecordSchema = lazySchema(() => z.object({
  version: z.string().min(1).max(64),
  channel: z.enum(["stable", "beta"]),
  sequenceNumber: z.number().int().min(1),
  rootSequenceNumber: z.number().int().min(1).optional(),
  issuedAt: z.string().min(1).max(64),
  artifactId: z.string().min(1).max(128),
  artifactPath: z.string().min(1).max(1024),
  sha256: z.string().regex(/^[0-9a-f]{64}$/i),
  previousVersion: z.string().min(1).max(64),
  previousArtifactPath: z.string().max(1024).nullable(),
  stagedAt: z.string().min(1).max(64),
  appliedAt: z.string().min(1).max(64).nullable(),
}));

export const RollbackEventSchema = lazySchema(() => z.object({
  id: z.string().min(1).max(64),
  at: z.string().min(1).max(64),
  failedVersion: z.string().min(1).max(64),
  rolledBackToVersion: z.string().min(1).max(64),
  rolledBackToArtifactPath: z.string().max(1024).nullable(),
  channel: z.enum(["stable", "beta"]),
  attempts: z.number().int().min(0),
  maxBootFailures: z.number().int().min(1),
  reason: z.string().min(1).max(400),
}));

export const SignedUpdaterStateSchema = lazySchema(() => z.object({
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
  deltaFallbackHistory: z.array(DeltaFallbackAuditEventSchema).max(MAX_DELTA_FALLBACK_HISTORY).optional(),
  lastCheckedAt: z.string().max(64).nullable(),
  updatedAt: z.string().min(1).max(64),
}));

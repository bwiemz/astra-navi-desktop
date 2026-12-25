import { createHash, randomUUID, sign, timingSafeEqual, verify } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { lstat, readdir, readFile, realpath, unlink, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { gunzipSync } from "node:zlib";
import { z } from "zod";
import { lazySchema } from "../shared/lazySchema.ts";
import type { CrashHealthStore } from "./crashReport.ts";
import type { Dreaming3CompartmentManager } from "./dreaming3Compartments.ts";
import { writeFileDurably } from "./durableFile.ts";
import type { EncryptedStore } from "./encryptedStore.ts";
import {
  previewLiveErasureSurfaces,
  previewProjectGraphSurface,
  purgeLiveErasureSurfaces,
  type ErasureLiveSurfacesInput,
} from "./erasureLiveSurfaces.ts";
import type { FastWeightShadowErasureReport } from "./fastWeightShadowState.ts";
import type { HostRamKvTierManager } from "./hostRamKvTiering.ts";
import type { InterruptionTelemetryStore } from "./interruptionTelemetry.ts";
import type { LessonsStore } from "./lessons.ts";
import type { MemoryStore } from "./memory.ts";
import { compileErasureTokenMatcher, keptTextHolds } from "./memory/policy.ts";
import { digestErasureIdentifier, type MemoryOsStore } from "./memoryOs.ts";
import type { PeerStateSyncEngine, SignedErasureTombstone } from "./peerSync.ts";
import type { ProjectKnowledgeGraphStore } from "./projectKnowledgeGraph.ts";
import type { ProjectLoraAdapterManager } from "./projectLoraAdapters.ts";
import { SealedDocument } from "./sealedFile.ts";
import { withoutSecrets } from "./secrets.ts";
import {
  MAX_VCR_UNCOMPRESSED_BYTES,
  purgeSessionVcrCassettes,
  SESSION_VCR_EXTENSION,
  SESSION_VCR_GZ_EXTENSION,
} from "./sessionVcr.ts";
import type { HerStore } from "./store.ts";

/**
 * Phase v5.1 Widened 7-Surface Cryptographic Erasure Cascade (`src/core/erasureCascade.ts`).
 *
 * Atomically executes and audits cryptographic erasure across ALL 7 surfaces in one cascade:
 * 1. SQLite rows & vectors (`MemoryStore` / `HerStore` row delete + `secure_delete = ON` + `VACUUM` + vector purge)
 * 2. HKDF compartment keys (`MemoryOsStore.shredCompartment` key deletion + buffer zeroization + epoch bump)
 * 3. Provenance-hypergraph descendants (BFS transitive closure across `provenanceParents[]` across all 6 tiers)
 * 4. Session-replay VCR cassettes (`purgeSessionVcrCassettes` + targeted zero-overwrite + unlink)
 * 5. Eval / telemetry logs (`interruption-log.enc`, `crash-health.enc`, shadow-IFC buffers, eval log files)
 * 6. E2E-synced LAN peer tombstones (Ed25519-signed `erasure_tombstone` CRDT record + anti-resurrection watermarks)
 * 7. CoW / filesystem snapshot invalidation hook (btrfs/ZFS/APFS detection + actionable purge commands/receipt)
 *
 * Returns a SHA-256 hash-chained (and optionally Ed25519-signed) `ErasureCascadeReceipt`
 * containing ZERO raw target/canary plaintext, sealed in `erasure-receipts.enc`.
 */

export { formatProjectErasureSummary, summarizeExecutedErasureSurfaces } from "../shared/erasureSurfaceSummary.ts";
/** Sealed erasure cascade receipt ledger inside `dataDir` (registered in `zpDataDir.ts` & `profileBackup.ts`). */
export const ERASURE_RECEIPTS_SEALED_FILE = "erasure-receipts.enc" as const;

/** Registered dedicated HKDF compartments participating in the 7-surface erasure cascade. */
export const REGISTERED_HKDF_ERASURE_COMPARTMENTS = [
  "visual_episodic",
  "spatial_object_memory",
  "room_digital_twin",
] as const;
export type RegisteredHkdfErasureCompartment = (typeof REGISTERED_HKDF_ERASURE_COMPARTMENTS)[number];

export interface SpatialObjectMemorySurfaceReport {
  readonly executed: boolean;
  readonly purgedRows: number;
  readonly vacuumed: boolean;
  readonly resealed: boolean;
  readonly residualRows: number;
}

export interface SpatialObjectMemoryErasureSurface {
  purgeForErasureCascade(options?: {
    readonly targetIds?: readonly string[];
    readonly matchTokens?: readonly string[];
    readonly objectLabels?: readonly string[];
    readonly roomZones?: readonly string[];
    readonly sinceMs?: number;
    readonly untilMs?: number;
    readonly wipeAll?: boolean;
  }): Promise<SpatialObjectMemorySurfaceReport>;
  inspectSpatialTextForAudit(): Promise<string> | string;
}

export interface CausalGroundSurfaceReport {
  readonly executed: boolean;
  readonly purgedSharedGroundRows: number;
  readonly purgedCausalEdges: number;
  readonly purgedCmiEvents: number;
  readonly purgedAgencyEvents: number;
  readonly vacuumed: boolean;
  readonly resealed: boolean;
  readonly residualRows: number;
}

export interface CausalGroundErasureSurface {
  purgeForErasureCascade(options?: {
    readonly targetIds?: readonly string[];
    readonly matchTokens?: readonly string[];
    readonly wipeAll?: boolean;
  }): Promise<CausalGroundSurfaceReport>;
  inspectTextForAudit(): Promise<string> | string;
}

export interface FastWeightShadowErasureSurface {
  zeroizeForErasureCascade(reason?: string): Promise<FastWeightShadowErasureReport>;
  inspectFastWeightTextForAudit(): string;
}

export interface RoomDigitalTwinSurfaceReport {
  readonly executed: boolean;
  readonly purgedRows: number;
  readonly vacuumed: boolean;
  readonly resealed: boolean;
  readonly residualRows: number;
}

export interface RoomDigitalTwinErasureSurface {
  purgeForErasureCascade(options?: {
    readonly targetIds?: readonly string[];
    readonly matchTokens?: readonly string[];
    readonly objectLabels?: readonly string[];
    readonly roomZones?: readonly string[];
    readonly sinceMs?: number;
    readonly untilMs?: number;
    readonly wipeAll?: boolean;
  }): Promise<RoomDigitalTwinSurfaceReport>;
  inspectRoomTwinTextForAudit(): Promise<string> | string;
}

export interface VisualEpisodicSurfaceReport {
  readonly executed: boolean;
  readonly scope: "last_minutes" | "app" | "shred_all" | "cascade";
  readonly compartmentId: string;
  readonly purgedRows: number;
  readonly purgedVectors: number;
  readonly purgedThumbnails: number;
  readonly hkdfKeyShredded: boolean;
  readonly vacuumed: boolean;
  readonly residualRows: number;
}

export interface VisualEpisodicErasureSurface {
  shredAll(): Promise<{
    readonly purgedRows: number;
    readonly purgedVectors: number;
    readonly purgedThumbnails: number;
    readonly hkdfKeyShredded: boolean;
    readonly vacuumed: boolean;
    readonly residualRows: number;
  }>;
  inspectVisualTextForAudit(): string;
}

const SHA256_RE = /^[0-9a-f]{64}$/i;

export type CowSnapshotStatusKind =
  | "none_detected"
  | "cow_without_snapshots"
  | "cow_snapshots_present"
  | "unknown";

export interface CowSnapshotAudit {
  readonly status: CowSnapshotStatusKind;
  readonly filesystemType: string;
  readonly mountPoint: string | null;
  readonly isCowFilesystem: boolean;
  readonly detectedSnapshots: readonly string[];
  readonly invalidationCommands: readonly string[];
  readonly advisory: string;
}

export const CowSnapshotAuditSchema = lazySchema(() => z.object({
  status: z.enum(["none_detected", "cow_without_snapshots", "cow_snapshots_present", "unknown"]),
  filesystemType: z.string().min(1).max(64),
  mountPoint: z.string().max(1024).nullable(),
  isCowFilesystem: z.boolean(),
  detectedSnapshots: z.array(z.string().max(512)).max(256),
  invalidationCommands: z.array(z.string().max(512)).max(256),
  advisory: z.string().max(1000),
}));

export const ErasureCascadeReceiptSchema = lazySchema(() => z.object({
  schemaVersion: z.literal(1),
  receiptId: z.string().min(1).max(64),
  executedAt: z.string().min(1).max(64),
  requestedBy: z.enum(["owner", "policy", "peer_tombstone"]),
  reason: z.string().min(1).max(240),
  /** SHA-256 digests of erased IDs (NEVER raw sensitive text or canary tokens). */
  targetIdDigests: z.array(z.string().regex(SHA256_RE)).max(4096),
  compartmentDigest: z.string().regex(SHA256_RE).nullable(),
  surfaces: z.object({
    sqliteAndVectors: z.object({
      executed: z.boolean(),
      purgedMemoryCount: z.number().int().min(0),
      purgedVectorRows: z.number().int().min(0),
      secureDeleteEnabled: z.boolean(),
      vacuumed: z.boolean(),
    }),
    hkdfCompartmentKeys: z.object({
      executed: z.boolean(),
      keyDestroyed: z.boolean(),
      bumpedEpoch: z.number().int().min(0),
      purgedVaultEntries: z.number().int().min(0),
    }),
    provenanceHypergraph: z.object({
      executed: z.boolean(),
      rootCount: z.number().int().min(0),
      descendantCount: z.number().int().min(0),
      totalPurgedNodes: z.number().int().min(0),
    }),
    sessionVcrCassettes: z.object({
      executed: z.boolean(),
      purgedCount: z.number().int().min(0),
      skippedCount: z.number().int().min(0),
    }),
    evalAndTelemetryLogs: z.object({
      executed: z.boolean(),
      purgedInterruptionEvents: z.number().int().min(0),
      purgedCrashRecords: z.number().int().min(0),
      shadowIfcCleared: z.boolean(),
      scrubbedEvalLogFiles: z.number().int().min(0),
      scrubbedEvalLogLines: z.number().int().min(0),
    }),
    lanPeerTombstones: z.object({
      executed: z.boolean(),
      tombstoneId: z.string().max(128).nullable(),
      issuerNodeId: z.string().max(160).nullable(),
      purgedLocalPeerRecords: z.number().int().min(0),
      signed: z.boolean(),
    }),
    cowFilesystemSnapshots: CowSnapshotAuditSchema,
    hostRamKvTier: z
      .object({
        executed: z.boolean(),
        evictedPages: z.number().int().min(0),
        zeroizedBytes: z.number().int().min(0),
        residualNonZeroBytes: z.number().int().min(0),
        bumpedEpoch: z.number().int().min(0),
      })
      .optional(),
    dreaming3Adapters: z
      .object({
        executed: z.boolean(),
        shreddedCompartmentCount: z.number().int().min(0),
        shreddedAdapterFiles: z.number().int().min(0),
        zeroizedBytes: z.number().int().min(0),
        residualAdapterFiles: z.number().int().min(0),
        retrainedCompartmentCount: z.number().int().min(0),
        bumpedEpochs: z.number().int().min(0),
        stagingManifestsCleared: z.number().int().min(0),
      })
      .optional(),
    projectKnowledgeGraph: z
      .object({
        executed: z.boolean(),
        purgedFactNodes: z.number().int().min(0),
        purgedAstSymbols: z.number().int().min(0),
        purgedAstEdges: z.number().int().min(0),
        purgedResolutionEpisodes: z.number().int().min(0),
        purgedMasteryRecords: z.number().int().min(0),
        residualRows: z.number().int().min(0),
      })
      .optional(),
    visualEpisodic: z
      .object({
        executed: z.boolean(),
        scope: z.enum(["last_minutes", "app", "shred_all", "cascade"]),
        compartmentId: z.string().min(1).max(96),
        purgedRows: z.number().int().min(0),
        purgedVectors: z.number().int().min(0),
        purgedThumbnails: z.number().int().min(0),
        hkdfKeyShredded: z.boolean(),
        vacuumed: z.boolean(),
        residualRows: z.number().int().min(0),
      })
      .optional(),
    spatialObjectMemory: z
      .object({
        executed: z.boolean(),
        purgedRows: z.number().int().min(0),
        vacuumed: z.boolean(),
        resealed: z.boolean(),
        residualRows: z.number().int().min(0),
      })
      .optional(),
    projectLoraAdapters: z
      .object({
        executed: z.boolean(),
        shreddedAdapterCount: z.number().int().min(0),
        shreddedFiles: z.number().int().min(0),
        shreddedBytes: z.number().int().min(0),
        unloadedFromServer: z.boolean(),
        residualFiles: z.number().int().min(0),
      })
      .optional(),
    causalGround: z
      .object({
        executed: z.boolean(),
        purgedSharedGroundRows: z.number().int().min(0),
        purgedCausalEdges: z.number().int().min(0),
        purgedCmiEvents: z.number().int().min(0),
        purgedAgencyEvents: z.number().int().min(0),
        vacuumed: z.boolean(),
        resealed: z.boolean(),
        residualRows: z.number().int().min(0),
      })
      .optional(),
    fastWeightShadow: z
      .object({
        executed: z.boolean(),
        zeroizedBytes: z.number().int().min(0),
        shreddedActiveShadows: z.number().int().min(0),
        residualNonZeroBytes: z.number().int().min(0),
        wipedDiskFile: z.boolean(),
        erasureEpoch: z.number().int().min(0),
      })
      .optional(),
    roomDigitalTwin: z
      .object({
        executed: z.boolean(),
        purgedRows: z.number().int().min(0),
        vacuumed: z.boolean(),
        resealed: z.boolean(),
        residualRows: z.number().int().min(0),
      })
      .optional(),
    liveConversation: z
      .object({ executed: z.boolean(), purgedCount: z.number().int().min(0), residualCount: z.number().int().min(0) })
      .optional(),
    journal: z
      .object({ executed: z.boolean(), purgedCount: z.number().int().min(0), residualCount: z.number().int().min(0) })
      .optional(),
    companionState: z
      .object({ executed: z.boolean(), purgedCount: z.number().int().min(0), residualCount: z.number().int().min(0) })
      .optional(),
  }),
  prevReceiptHash: z.string().regex(SHA256_RE).nullable(),
  receiptHash: z.string().regex(SHA256_RE),
  signatureB64: z.string().max(256).nullable(),
}));
export type ErasureCascadeReceipt = z.infer<typeof ErasureCascadeReceiptSchema>;

const ErasureReceiptLedgerSchema = lazySchema(() => z.object({
  schemaVersion: z.literal(1),
  receipts: z.array(ErasureCascadeReceiptSchema).max(2_000),
  updatedAt: z.string().min(1).max(64),
}));
type ErasureReceiptLedger = z.infer<typeof ErasureReceiptLedgerSchema>;

export interface CowFilesystemProbeInput {
  readonly dataDir: string;
}

export type CowFilesystemProbeFn = (
  input: CowFilesystemProbeInput,
) => Promise<CowSnapshotAudit> | CowSnapshotAudit;

export interface ErasureCascadeSurfaces extends ErasureLiveSurfacesInput {
  readonly memoryStore?: MemoryStore | null;
  readonly herStore?: HerStore | null;
  readonly memoryOs?: MemoryOsStore | null;
  readonly vcrDir?: string | null;
  readonly interruptionTelemetry?: InterruptionTelemetryStore | null;
  readonly crashHealth?: CrashHealthStore | null;
  readonly shadowIfcTracker?: { clear(): void } | null;
  readonly evalLogPaths?: readonly string[];
  readonly peerSync?: PeerStateSyncEngine | null;
  readonly dataDir?: string | null;
  readonly probeCowFilesystem?: CowFilesystemProbeFn;
  readonly receiptStore?: ErasureReceiptStore | null;
  readonly signingPrivateKeyPem?: string;
  /** Optional Phase v5.3 Host-RAM KV Tier Manager zeroized immediately on compartment erasure. */
  readonly hostRamKvTier?: HostRamKvTierManager | null;
  /** Optional Phase v5.4 Dreaming 3.0 compartment adapter manager shredded atomically on erasure (`DurableUn` Rule 3). */
  readonly dreaming3Compartments?: Pick<
    Dreaming3CompartmentManager,
    "shredForErasureCascade"
  > | null;
  /** Optional frozen base model SHA-256 used if clean remaining records retrain after single-record cascade deletion. */
  readonly dreaming3BaseModelSha256?: string;
  /** Whether to retrain remaining clean records after shredding affected compartment adapters (default `false` for full wipe). */
  readonly dreaming3RetrainRemaining?: boolean;
  /** Optional Phase v6.4 Bi-Temporal Project Knowledge Graph purged atomically across all 7 surfaces. */
  readonly projectKnowledgeGraph?: Pick<
    ProjectKnowledgeGraphStore,
    "purgeProject" | "inspectProjectTextForAudit" | "queryFacts" | "getProjectAstGraph" | "listResolutionEpisodes" | "listSkillMastery"
  > | null;
  /** Optional LessonsStore whose project-scoped mastery records are purged alongside project erasure. */
  readonly lessonsStore?: Pick<LessonsStore, "purgeProjectMastery"> | null;
  /** Optional Phase v7.1 Opt-In Visual Episodic Memory surface (`visual_episodic` HKDF compartment). */
  readonly visualEpisodic?: VisualEpisodicErasureSurface | null;
  /** Pre-computed visual episodic erasure report when invoked directly from `ScreenTimelineConnector`. */
  readonly visualEpisodicReport?: VisualEpisodicSurfaceReport | null;
  /** Optional Phase v8.1 Local-Only Encrypted 3D Semantic Object-Memory SQLite surface (`spatial-object-memory.enc`). */
  readonly spatialObjectMemory?: SpatialObjectMemoryErasureSurface | null;
  /** Optional Phase v9.1 Per-Project Deletable `.lora` Adapter Manager shredded atomically on project erasure. */
  readonly projectLoraAdapters?: Pick<
    ProjectLoraAdapterManager,
    "shredForErasureCascade"
  > | null;
  /** Optional Phase v9.1 Track 2 Shared-Ground & Causal Compose SQLite surface (`causal-ground.enc`). */
  readonly causalGround?: CausalGroundErasureSurface | null;
  /** Optional Phase v9.2 Track 1 IFC-Isolated Fast-Weight Shadow-State surface (`fast-weight-shadow.enc`). */
  readonly fastWeightShadow?: FastWeightShadowErasureSurface | null;
  /** Optional Phase v9.3 Track 1 Local Encrypted 3D Room Digital Twin surface (`room-digital-twin.enc`). */
  readonly roomDigitalTwin?: RoomDigitalTwinErasureSurface | null;
}

export interface ErasureCascadeRequest {
  readonly targetIds?: readonly string[];
  readonly compartmentId?: string;
  readonly projectId?: string;
  readonly sessionId?: string;
  readonly cassetteId?: string;
  readonly matchTokens?: readonly string[];
  readonly spatialObjectLabels?: readonly string[];
  readonly spatialRoomZones?: readonly string[];
  readonly spatialSinceMs?: number;
  readonly spatialUntilMs?: number;
  readonly wipeSpatialMemory?: boolean;
  readonly wipeRoomDigitalTwin?: boolean;
  readonly wipeCausalGround?: boolean;
  readonly reason: string;
  readonly requestedBy?: "owner" | "policy" | "peer_tombstone";
  readonly surfaces: ErasureCascadeSurfaces;
  readonly nowMs?: () => number;
}

export interface ErasureCascadeExecutionResult {
  readonly receipt: ErasureCascadeReceipt;
  readonly emittedPeerTombstone: SignedErasureTombstone | null;
  readonly purgedVcrPaths: readonly string[];
}

export interface ErasurePreviewExcerpt {
  readonly surface:
    | "memory"
    | "episode"
    | "turn"
    | "memory_os"
    | "vcr"
    | "eval_log"
    | "conversation"
    | "journal"
    | "companion_state";
  readonly id: string;
  readonly snippet: string;
}

export interface ErasureCascadePreviewResult {
  readonly targetIds: readonly string[];
  readonly matchTokens: readonly string[];
  readonly compartmentId: string | null;
  readonly counts: {
    readonly memoryFacts: number;
    readonly memoryEdges: number;
    readonly episodes: number;
    readonly turns: number;
    readonly memoryOsNodes: number;
    readonly vcrCassettes: number;
    readonly evalLogLines: number;
    readonly conversationExchanges?: number;
    readonly journalTurns?: number;
    readonly companionEntries?: number;
    readonly projectGraphFacts?: number;
    readonly projectGraphSymbols?: number;
    readonly projectGraphEpisodes?: number;
    readonly projectGraphMastery?: number;
    readonly totalMatches: number;
  };
  readonly excerpts: readonly ErasurePreviewExcerpt[];
}

// ─── CoW / Filesystem Snapshot Detection Hook (Surface 7) ─────────────────────

const COW_FS_TYPES: ReadonlySet<string> = new Set(["btrfs", "zfs", "apfs", "bcachefs"]);

function parseProcMounts(procMountsText: string): Array<{ mountPoint: string; fsType: string; source: string }> {
  const entries: Array<{ mountPoint: string; fsType: string; source: string }> = [];
  for (const rawLine of procMountsText.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const parts = line.split(/\s+/);
    const [source, rawMount, rawFs] = parts;
    if (!source || !rawMount || !rawFs) continue;
    const mountPoint = rawMount.replace(/\\040/g, " ");
    const fsType = rawFs.toLowerCase();
    entries.push({ source, mountPoint, fsType });
  }
  return entries;
}

/**
 * Inspects the backing filesystem for `dataDir` to detect Copy-on-Write (CoW) filesystems
 * (`btrfs`, `zfs`, `apfs`) and snapshot references, returning explicit status and actionable
 * snapshot purge commands so cryptographic erasure never silently leaves CoW snapshots unaddressed.
 */
export async function probeCowFilesystemSnapshots(
  dataDir: string,
  options: {
    procMountsContent?: string;
    detectedSnapshots?: readonly string[];
    overrideFsType?: string;
    overrideMountPoint?: string;
  } = {},
): Promise<CowSnapshotAudit> {
  let resolvedDir = resolve(dataDir);
  try {
    resolvedDir = await realpath(resolvedDir);
  } catch {
    // Keep resolved lexical path if directory does not exist yet.
  }

  let fsType = options.overrideFsType?.toLowerCase() ?? "unknown";
  let mountPoint: string | null = options.overrideMountPoint ?? null;

  if (!options.overrideFsType) {
    if (process.platform === "darwin") {
      fsType = "apfs";
      mountPoint = "/";
    } else if (process.platform === "linux") {
      try {
        const mountsText =
          options.procMountsContent ?? (await readFile("/proc/mounts", "utf8"));
        const mounts = parseProcMounts(mountsText);
        let bestMatch: { mountPoint: string; fsType: string } | null = null;
        for (const m of mounts) {
          const matches =
            m.mountPoint === "/" ||
            resolvedDir === m.mountPoint ||
            resolvedDir.startsWith(`${m.mountPoint}/`);
          if (matches && (!bestMatch || m.mountPoint.length > bestMatch.mountPoint.length)) {
            bestMatch = m;
          }
        }
        if (bestMatch) {
          fsType = bestMatch.fsType;
          mountPoint = bestMatch.mountPoint;
        }
      } catch {
        fsType = "unknown";
      }
    } else if (process.platform === "win32") {
      fsType = "ntfs";
      mountPoint = resolvedDir.slice(0, 3);
    }
  }

  const isCowFilesystem = COW_FS_TYPES.has(fsType);
  const detectedSnapshots = [...(options.detectedSnapshots ?? [])];
  const invalidationCommands: string[] = [];

  if (fsType === "btrfs") {
    if (detectedSnapshots.length > 0) {
      for (const snap of detectedSnapshots) {
        invalidationCommands.push(`sudo btrfs subvolume delete "${snap}"`);
      }
    } else {
      invalidationCommands.push(
        `sudo btrfs subvolume list -s "${mountPoint ?? "/"}"`,
      );
    }
  } else if (fsType === "zfs") {
    if (detectedSnapshots.length > 0) {
      for (const snap of detectedSnapshots) {
        invalidationCommands.push(`sudo zfs destroy "${snap}"`);
      }
    } else {
      invalidationCommands.push("zfs list -t snapshot");
    }
  } else if (fsType === "apfs") {
    if (detectedSnapshots.length > 0) {
      for (const snap of detectedSnapshots) {
        invalidationCommands.push(`tmutil deletelocalsnapshots "${snap}"`);
      }
    } else {
      invalidationCommands.push(`tmutil listlocalsnapshots "${mountPoint ?? "/"}"`);
    }
  }

  if (!isCowFilesystem) {
    return {
      status: fsType === "unknown" ? "unknown" : "none_detected",
      filesystemType: fsType,
      mountPoint,
      isCowFilesystem: false,
      detectedSnapshots: [],
      invalidationCommands: [],
      advisory:
        fsType === "unknown"
          ? "Could not determine backing filesystem type; verify manually whether external OS backups/snapshots exist."
          : `Backing filesystem (${fsType}) is not a CoW snapshot filesystem; in-place deletion + SQLite VACUUM/secure_delete applied.`,
    };
  }

  if (detectedSnapshots.length > 0) {
    return {
      status: "cow_snapshots_present",
      filesystemType: fsType,
      mountPoint,
      isCowFilesystem: true,
      detectedSnapshots,
      invalidationCommands,
      advisory: `CoW filesystem (${fsType}) has ${detectedSnapshots.length} snapshot(s) referencing this data mount. Run the listed invalidationCommands to purge pre-erasure blocks from historical snapshots; HKDF compartment key destruction already renders vaulted ciphertexts unrecoverable without prior key snapshots.`,
    };
  }

  return {
    status: "cow_without_snapshots",
    filesystemType: fsType,
    mountPoint,
    isCowFilesystem: true,
    detectedSnapshots: [],
    invalidationCommands,
    advisory: `CoW filesystem (${fsType}) detected with no enumerated snapshots; verify with the listed command that no OS/Time Machine/Snapper snapshots retain prior extents.`,
  };
}

// ─── Receipt Hashing, Signing & Sealed Ledger (`erasure-receipts.enc`) ────────

function canonicalizeReceiptForHash(
  unsigned: Omit<ErasureCascadeReceipt, "receiptHash" | "signatureB64">,
): string {
  return JSON.stringify(unsigned);
}

export function computeErasureReceiptHash(
  unsigned: Omit<ErasureCascadeReceipt, "receiptHash" | "signatureB64">,
): string {
  return createHash("sha256")
    .update(canonicalizeReceiptForHash(unsigned), "utf8")
    .digest("hex");
}

function constantTimeHexEqual(a: string, b: string): boolean {
  const ca = a.trim().toLowerCase();
  const cb = b.trim().toLowerCase();
  if (!SHA256_RE.test(ca) || !SHA256_RE.test(cb)) return false;
  return timingSafeEqual(Buffer.from(ca, "hex"), Buffer.from(cb, "hex"));
}

export function verifyErasureCascadeReceipt(
  receipt: ErasureCascadeReceipt,
  publicKeyPem?: string,
): boolean {
  const parsed = ErasureCascadeReceiptSchema.safeParse(receipt);
  if (!parsed.success) return false;
  const { receiptHash, signatureB64, ...unsigned } = parsed.data;
  const expected = computeErasureReceiptHash(unsigned);
  if (!constantTimeHexEqual(expected, receiptHash)) return false;
  if (publicKeyPem !== undefined) {
    // Fail closed when caller requests signature verification: refuse missing/stripped signatures.
    if (!signatureB64) return false;
    try {
      return verify(
        null,
        Buffer.from(receiptHash, "utf8"),
        publicKeyPem,
        Buffer.from(signatureB64, "base64"),
      );
    } catch {
      return false;
    }
  }
  return true;
}

/** Sealed SHA-256-chained ledger of `ErasureCascadeReceipt`s (`erasure-receipts.enc`). */
export class ErasureReceiptStore {
  private readonly enc: EncryptedStore | null;
  private readonly doc: SealedDocument | null;
  private readonly plainFilePath: string | null;
  private readonly nowMs: () => number;
  private state: ErasureReceiptLedger | null = null;
  private opQueue: Promise<void> = Promise.resolve();

  constructor(options: {
    encryptedStore?: EncryptedStore | null;
    plainFilePath?: string;
    nowMs?: () => number;
  } = {}) {
    this.enc = options.encryptedStore ?? null;
    this.nowMs = options.nowMs ?? Date.now;
    if (this.enc) {
      this.plainFilePath = join(this.enc.dataDir, "erasure-receipts.json");
      this.doc = new SealedDocument(this.plainFilePath, this.enc, ERASURE_RECEIPTS_SEALED_FILE);
    } else {
      this.plainFilePath = options.plainFilePath ?? null;
      this.doc = null;
    }
  }

  private runSerialized<T>(fn: () => Promise<T>): Promise<T> {
    const res = this.opQueue.then(fn);
    this.opQueue = res.then(
      () => undefined,
      () => undefined,
    );
    return res;
  }

  private async loadInternal(): Promise<ErasureReceiptLedger> {
    if (this.state) return this.state;
    if (this.enc) {
      try {
        const raw = await this.enc.readEncrypted(ERASURE_RECEIPTS_SEALED_FILE);
        const parsed = ErasureReceiptLedgerSchema.safeParse(JSON.parse(raw.toString("utf8")));
        if (!parsed.success) {
          throw new Error(
            `Invalid schema in ${ERASURE_RECEIPTS_SEALED_FILE}: ${parsed.error.message}`,
          );
        }
        this.state = parsed.data;
        return this.state;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") {
          this.state = {
            schemaVersion: 1,
            receipts: [],
            updatedAt: new Date(this.nowMs()).toISOString(),
          };
          return this.state;
        }
        throw new Error(
          `Failed to unseal ${ERASURE_RECEIPTS_SEALED_FILE} (fail-closed): ${withoutSecrets(
            err instanceof Error ? err.message : String(err),
          )}`,
          { cause: err },
        );
      }
    }
    if (this.plainFilePath) {
      try {
        const text = await readFile(this.plainFilePath, "utf8");
        const parsed = ErasureReceiptLedgerSchema.safeParse(JSON.parse(text));
        if (!parsed.success) {
          throw new Error(`Invalid schema in erasure receipt file: ${parsed.error.message}`);
        }
        this.state = parsed.data;
        return this.state;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") {
          this.state = {
            schemaVersion: 1,
            receipts: [],
            updatedAt: new Date(this.nowMs()).toISOString(),
          };
          return this.state;
        }
        throw err;
      }
    }
    this.state = {
      schemaVersion: 1,
      receipts: [],
      updatedAt: new Date(this.nowMs()).toISOString(),
    };
    return this.state;
  }

  async latestReceiptHash(): Promise<string | null> {
    return this.runSerialized(async () => {
      const state = await this.loadInternal();
      return state.receipts[state.receipts.length - 1]?.receiptHash ?? null;
    });
  }

  async appendReceipt(receipt: ErasureCascadeReceipt): Promise<ErasureCascadeReceipt> {
    return this.runSerialized(async () => {
      const state = await this.loadInternal();
      const validated = ErasureCascadeReceiptSchema.parse(receipt);
      state.receipts.push(validated);
      if (state.receipts.length > 2_000) {
        state.receipts.splice(0, state.receipts.length - 2_000);
      }
      state.updatedAt = new Date(this.nowMs()).toISOString();
      const serialized = `${JSON.stringify(state, null, 2)}\n`;
      if (this.doc) {
        await this.doc.write(serialized);
      } else if (this.plainFilePath) {
        await writeFileDurably(this.plainFilePath, serialized);
      }
      return validated;
    });
  }

  async listReceipts(): Promise<ErasureCascadeReceipt[]> {
    return this.runSerialized(async () => {
      const state = await this.loadInternal();
      return state.receipts.map((r) => ({ ...r }));
    });
  }
}

// ─── Targeted VCR & Eval Log Scrubbing Helpers ────────────────────────────────

async function purgeTargetedVcrCassettes(
  vcrDir: string,
  options: {
    sessionId?: string;
    cassetteId?: string;
    matchNeedles: readonly string[];
  },
): Promise<{ purgedCount: number; purgedPaths: string[]; skippedCount: number }> {
  const purgedPaths: string[] = [];
  let skippedCount = 0;

  // Step 1: Invoke canonical `purgeSessionVcrCassettes` when sessionId or cassetteId is targeted.
  if (options.sessionId || options.cassetteId) {
    const res = await purgeSessionVcrCassettes(vcrDir, {
      ...(options.sessionId ? { sessionId: options.sessionId } : {}),
      ...(options.cassetteId ? { cassetteId: options.cassetteId } : {}),
    });
    purgedPaths.push(...res.purgedPaths);
    skippedCount = res.skippedCount;
  }

  // Step 2: Content-aware targeted zero-overwrite + unlink for any cassette referencing erased IDs/tokens.
  const matcher = compileErasureTokenMatcher(options.matchNeedles);
  if (matcher.tokens.length === 0 || !existsSync(vcrDir)) {
    return { purgedCount: purgedPaths.length, purgedPaths, skippedCount };
  }

  const entries = await readdir(vcrDir, { withFileTypes: true });
  skippedCount = 0;
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    if (
      !entry.name.endsWith(SESSION_VCR_EXTENSION) &&
      !entry.name.endsWith(SESSION_VCR_GZ_EXTENSION)
    ) {
      continue;
    }
    const fullPath = join(vcrDir, entry.name);
    let raw: Buffer;
    try {
      raw = await readFile(fullPath);
    } catch {
      continue;
    }
    let text: string;
    try {
      const isGz =
        entry.name.endsWith(".gz") || (raw.length >= 2 && raw[0] === 0x1f && raw[1] === 0x8b);
      text = isGz
        ? gunzipSync(raw, { maxOutputLength: MAX_VCR_UNCOMPRESSED_BYTES }).toString("utf8")
        : raw.toString("utf8");
    } catch {
      text = raw.toString("utf8");
    }
    if (matcher.matches(text)) {
      try {
        await writeFile(fullPath, Buffer.alloc(raw.length, 0));
      } catch {
        // Proceed straight to unlink
      }
      await unlink(fullPath);
      purgedPaths.push(fullPath);
    } else {
      skippedCount += 1;
    }
  }

  return { purgedCount: purgedPaths.length, purgedPaths, skippedCount };
}

async function scrubEvalLogFiles(
  paths: readonly string[],
  matchNeedles: readonly string[],
): Promise<{ scrubbedFiles: number; scrubbedLines: number }> {
  const matcher = compileErasureTokenMatcher(matchNeedles);
  if (paths.length === 0 || matcher.tokens.length === 0) {
    return { scrubbedFiles: 0, scrubbedLines: 0 };
  }
  let scrubbedFiles = 0;
  let scrubbedLines = 0;
  for (const filePath of paths) {
    let st: Awaited<ReturnType<typeof lstat>>;
    try {
      st = await lstat(filePath);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw err;
    }
    if (st.isSymbolicLink()) {
      throw new Error(`Refused to scrub symlink eval/telemetry log file: "${filePath}".`);
    }
    if (!st.isFile()) {
      throw new Error(`Refused to scrub non-regular eval/telemetry log file: "${filePath}".`);
    }
    const raw = await readFile(filePath, "utf8");
    const lines = raw.split(/\r?\n/);
    const kept: string[] = [];
    let removedHere = 0;
    for (const line of lines) {
      if (line.length > 0 && matcher.matches(line)) {
        removedHere += 1;
      } else {
        kept.push(line);
      }
    }
    if (removedHere > 0) {
      scrubbedFiles += 1;
      scrubbedLines += removedHere;
      const nextText = kept.join("\n");
      await writeFileDurably(filePath, nextText);
    }
  }
  return { scrubbedFiles, scrubbedLines };
}

/**
 * Read-only preview of what `executeCryptographicErasure` would remove for the given criteria.
 * Uses the exact same whole-term matching rules without deleting, zeroing, or issuing receipts.
 */
export async function previewCryptographicErasure(input: {
  readonly targetIds?: readonly string[];
  readonly compartmentId?: string;
  readonly projectId?: string;
  readonly matchTokens?: readonly string[];
  readonly surfaces: Pick<
    ErasureCascadeSurfaces,
    | "memoryStore"
    | "herStore"
    | "memoryOs"
    | "vcrDir"
    | "evalLogPaths"
    | "projectKnowledgeGraph"
    | "brain"
    | "learner"
    | "companionState"
    | "encryptedStore"
    | "dataDir"
  >;
}): Promise<ErasureCascadePreviewResult> {
  const initialTargetIds = [
    ...new Set((input.targetIds ?? []).map((id) => id.trim()).filter(Boolean)),
  ];
  const compartmentId = input.compartmentId?.trim() || undefined;
  const projectId = input.projectId?.trim() || undefined;
  const rawMatchTokens = [
    ...new Set((input.matchTokens ?? []).map((t) => t.trim()).filter(Boolean)),
  ];
  const matcher = compileErasureTokenMatcher(rawMatchTokens);
  const expandedIds = new Set<string>(initialTargetIds);
  if (projectId) expandedIds.add(projectId);

  const excerpts: ErasurePreviewExcerpt[] = [];
  const pushExcerpt = (item: ErasurePreviewExcerpt): void => {
    if (excerpts.length < 5) excerpts.push(item);
  };

  let memoryOsNodes = 0;
  if (input.surfaces.memoryOs) {
    if (compartmentId) {
      const compIds = await input.surfaces.memoryOs.listIdsInCompartment(compartmentId);
      for (const id of compIds) expandedIds.add(id);
    }
    if (expandedIds.size > 0 || rawMatchTokens.length > 0) {
      const preview = await input.surfaces.memoryOs.previewProvenanceSubgraph(
        [...expandedIds],
        rawMatchTokens,
      );
      memoryOsNodes = preview.nodeCount;
      for (const id of preview.nodeIds) expandedIds.add(id);
      for (const ex of preview.excerpts) {
        pushExcerpt({ surface: "memory_os", id: ex.id, snippet: ex.snippet });
      }
    }
  }

  const allCascadeIds = [...expandedIds];
  const allMatcher = compileErasureTokenMatcher([
    ...new Set([...initialTargetIds, ...rawMatchTokens]),
  ]);
  let memoryFacts = 0;
  let memoryEdges = 0;
  let turns = 0;
  if (input.surfaces.memoryStore) {
    const memPreview = input.surfaces.memoryStore.previewForErasureCascade({
      targetIds: allCascadeIds,
      ...(compartmentId ? { compartmentId } : {}),
      ...(projectId ? { projectId } : {}),
      matchTokens: rawMatchTokens,
    });
    memoryFacts = memPreview.memoryCount;
    memoryEdges = memPreview.edgeCount;
    turns = memPreview.turnCount;
    for (const ex of memPreview.excerpts) {
      pushExcerpt(ex);
    }
  }

  let episodes = 0;
  if (input.surfaces.herStore && input.surfaces.herStore.isOpen) {
    const db = input.surfaces.herStore;
    const enc = db.getEncryptedStore();
    if (db.hasTable("episodes") && matcher.tokens.length > 0) {
      const rows = db.all<{ id: number; summary: string }>("SELECT id, summary FROM episodes");
      for (const row of rows) {
        let plainSummary = "";
        if (typeof row.summary === "string" && row.summary.startsWith("enc:v1:")) {
          if (!enc) continue;
          try {
            plainSummary = enc.openSealedField(row.summary, `ep:${row.id}:summary`);
          } catch {
            continue;
          }
        } else if (typeof row.summary === "string") {
          plainSummary = row.summary;
        }
        if (plainSummary && matcher.matches(plainSummary)) {
          episodes += 1;
          pushExcerpt({
            surface: "episode",
            id: `episode:${row.id}`,
            snippet: withoutSecrets(plainSummary.replace(/\s+/g, " ").trim()).slice(0, 120),
          });
        }
      }
    }
    if (!input.surfaces.memoryStore && db.hasTable("turns") && matcher.tokens.length > 0) {
      const turnRows = db.all<{ id: number; said: string; reply: string }>(
        "SELECT id, said, reply FROM turns",
      );
      const openTurnCol = (raw: string, id: number, col: "said" | "reply"): string => {
        if (typeof raw !== "string" || !raw) return "";
        if (raw.startsWith("enc:v1:")) {
          if (!enc) return "";
          try {
            return enc.openTurnField(raw, id, col);
          } catch {
            return "";
          }
        }
        return raw;
      };
      for (const row of turnRows) {
        const said = openTurnCol(row.said, row.id, "said");
        const reply = openTurnCol(row.reply, row.id, "reply");
        if (keptTextHolds(matcher, said) || keptTextHolds(matcher, reply)) {
          turns += 1;
          pushExcerpt({
            surface: "turn",
            id: `turn:${row.id}`,
            snippet: withoutSecrets((said || reply).replace(/\s+/g, " ").trim()).slice(0, 120),
          });
        }
      }
    }
  }

  let vcrCassettes = 0;
  if (input.surfaces.vcrDir && allMatcher.tokens.length > 0 && existsSync(input.surfaces.vcrDir)) {
    const entries = await readdir(input.surfaces.vcrDir, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isFile()) continue;
      if (
        !entry.name.endsWith(SESSION_VCR_EXTENSION) &&
        !entry.name.endsWith(SESSION_VCR_GZ_EXTENSION)
      ) {
        continue;
      }
      const fullPath = join(input.surfaces.vcrDir, entry.name);
      try {
        const raw = await readFile(fullPath);
        const isGz =
          entry.name.endsWith(".gz") || (raw.length >= 2 && raw[0] === 0x1f && raw[1] === 0x8b);
        const text = isGz
          ? gunzipSync(raw, { maxOutputLength: MAX_VCR_UNCOMPRESSED_BYTES }).toString("utf8")
          : raw.toString("utf8");
        if (allMatcher.matches(text)) {
          vcrCassettes += 1;
          pushExcerpt({ surface: "vcr", id: entry.name, snippet: `VCR cassette ${entry.name}` });
        }
      } catch {
        continue;
      }
    }
  }

  let evalLogLines = 0;
  if (input.surfaces.evalLogPaths && allMatcher.tokens.length > 0) {
    for (const filePath of input.surfaces.evalLogPaths) {
      try {
        const st = await lstat(filePath);
        if (!st.isFile() || st.isSymbolicLink()) continue;
        const raw = await readFile(filePath, "utf8");
        for (const line of raw.split(/\r?\n/)) {
          if (line.length > 0 && allMatcher.matches(line)) {
            evalLogLines += 1;
            pushExcerpt({
              surface: "eval_log",
              id: filePath,
              snippet: withoutSecrets(line.replace(/\s+/g, " ").trim()).slice(0, 120),
            });
          }
        }
      } catch {
        continue;
      }
    }
  }

  const {
    projectGraphFacts,
    projectGraphSymbols,
    projectGraphEpisodes,
    projectGraphMastery,
  } = await previewProjectGraphSurface(input.surfaces.projectKnowledgeGraph, projectId);

  const livePreview = await previewLiveErasureSurfaces(input.surfaces, rawMatchTokens);
  for (const ex of livePreview.excerpts) pushExcerpt(ex);

  const totalMatches =
    memoryFacts +
    memoryEdges +
    episodes +
    turns +
    memoryOsNodes +
    vcrCassettes +
    evalLogLines +
    livePreview.conversationExchanges +
    livePreview.journalTurns +
    livePreview.companionEntries +
    projectGraphFacts +
    projectGraphSymbols +
    projectGraphEpisodes +
    projectGraphMastery;
  return {
    targetIds: initialTargetIds,
    matchTokens: [...matcher.tokens],
    compartmentId: compartmentId ?? null,
    counts: {
      memoryFacts,
      memoryEdges,
      episodes,
      turns,
      memoryOsNodes,
      vcrCassettes,
      evalLogLines,
      conversationExchanges: livePreview.conversationExchanges,
      journalTurns: livePreview.journalTurns,
      companionEntries: livePreview.companionEntries,
      projectGraphFacts,
      projectGraphSymbols,
      projectGraphEpisodes,
      projectGraphMastery,
      totalMatches,
    },
    excerpts,
  };
}

// ─── Main Widened 7-Surface Cryptographic Erasure Cascade ─────────────────────

/**
 * Executes the widened 7-surface cryptographic erasure cascade in a single audited flow
 * and returns a SHA-256-chained (and optionally Ed25519-signed) `ErasureCascadeReceipt`.
 */
export async function executeCryptographicErasure(
  request: ErasureCascadeRequest,
): Promise<ErasureCascadeExecutionResult> {
  const nowFn = request.nowMs ?? Date.now;
  const nowMs = nowFn();
  const executedAt = new Date(nowMs).toISOString();
  const surfaces = request.surfaces;

  const initialTargetIds = [
    ...new Set((request.targetIds ?? []).map((id) => id.trim()).filter(Boolean)),
  ];
  const compartmentId = request.compartmentId?.trim() || undefined;
  const projectId = request.projectId?.trim() || undefined;
  const matchTokens = [
    ...new Set((request.matchTokens ?? []).map((t) => t.trim()).filter(Boolean)),
  ];

  // Expand cascade IDs across Surfaces 2 & 3 first so downstream surfaces purge descendants too.
  // IMPORTANT: Compute provenance-hypergraph BFS closure BEFORE `shredCompartment()` prunes
  // dangling references, so cross-compartment derived summaries/notes/skills are discovered
  // and purged cleanly even when no `matchTokens` are provided!
  const expandedCascadeIds = new Set<string>(initialTargetIds);
  if (projectId) expandedCascadeIds.add(projectId);

  // Phase v6.4 Project Knowledge Graph + Mastery purge (runs before downstream cascade so purged
  // fact/episode IDs also propagate into SQLite, MemoryOs, VCR, logs, and peer tombstones).
  let projectGraphSurface:
    | {
        executed: boolean;
        purgedFactNodes: number;
        purgedAstSymbols: number;
        purgedAstEdges: number;
        purgedResolutionEpisodes: number;
        purgedMasteryRecords: number;
        residualRows: number;
      }
    | undefined;
  if (surfaces.projectKnowledgeGraph && (projectId || matchTokens.length > 0)) {
    const pgRes = await surfaces.projectKnowledgeGraph.purgeProject(projectId ?? "", {
      matchTokens,
    });
    for (const nid of pgRes.purgedNodeIds) expandedCascadeIds.add(nid);
    let lessonMasteryPurged = 0;
    if (surfaces.lessonsStore && (projectId || matchTokens.length > 0)) {
      lessonMasteryPurged = await surfaces.lessonsStore.purgeProjectMastery(projectId ?? "", {
        matchTokens,
      });
    }
    projectGraphSurface = {
      executed: true,
      purgedFactNodes: pgRes.purgedFactNodes,
      purgedAstSymbols: pgRes.purgedAstSymbols,
      purgedAstEdges: pgRes.purgedAstEdges,
      purgedResolutionEpisodes: pgRes.purgedResolutionEpisodes,
      purgedMasteryRecords: pgRes.purgedMasteryRecords + lessonMasteryPurged,
      residualRows: pgRes.residualRows,
    };
  } else if (surfaces.lessonsStore && (projectId || matchTokens.length > 0)) {
    const lessonMasteryPurged = await surfaces.lessonsStore.purgeProjectMastery(projectId ?? "", {
      matchTokens,
    });
    projectGraphSurface = {
      executed: true,
      purgedFactNodes: 0,
      purgedAstSymbols: 0,
      purgedAstEdges: 0,
      purgedResolutionEpisodes: 0,
      purgedMasteryRecords: lessonMasteryPurged,
      residualRows: 0,
    };
  }
  let preShredDescendants: string[] = [];
  if (surfaces.memoryOs) {
    if (compartmentId) {
      const compIds = await surfaces.memoryOs.listIdsInCompartment(compartmentId);
      for (const id of compIds) expandedCascadeIds.add(id);
    }
    if (expandedCascadeIds.size > 0) {
      preShredDescendants = await surfaces.memoryOs.findProvenanceDescendants([...expandedCascadeIds]);
    }
  }

  // Surface 2: HKDF Compartment Keys (`MemoryOsStore.shredCompartment`)
  let hkdfExecuted = false;
  let hkdfKeyDestroyed = false;
  let hkdfBumpedEpoch = 0;
  let hkdfPurgedVaultEntries = 0;
  if (surfaces.memoryOs && compartmentId) {
    hkdfExecuted = true;
    const shredRes = await surfaces.memoryOs.shredCompartment(compartmentId);
    hkdfKeyDestroyed = shredRes.keyDestroyed;
    hkdfBumpedEpoch = shredRes.bumpedEpoch;
    hkdfPurgedVaultEntries = shredRes.purgedVaultEntries;
    for (const id of shredRes.purgedIds) expandedCascadeIds.add(id);
  }

  // Surface 3: Provenance-Hypergraph Descendants (BFS transitive closure across all 6 tiers)
  let provExecuted = false;
  let provRootCount = 0;
  let provDescendantCount = 0;
  let provTotalPurgedNodes = 0;
  if (
    surfaces.memoryOs &&
    (expandedCascadeIds.size > 0 || preShredDescendants.length > 0 || matchTokens.length > 0)
  ) {
    provExecuted = true;
    const provRes = await surfaces.memoryOs.purgeProvenanceSubgraph(
      [...expandedCascadeIds, ...preShredDescendants],
      matchTokens,
    );
    const allDescendants = new Set<string>([...preShredDescendants, ...provRes.descendantIds]);
    provRootCount = expandedCascadeIds.size;
    provDescendantCount = allDescendants.size;
    provTotalPurgedNodes = provRes.totalPurgedCount;
    for (const id of provRes.rootIds) expandedCascadeIds.add(id);
    for (const id of allDescendants) expandedCascadeIds.add(id);
  }

  const allCascadeIds = [...expandedCascadeIds];
  const allMatchNeedles = [...new Set([...initialTargetIds, ...matchTokens])];
  // Surface 1: SQLite rows & vectors (`MemoryStore` / `HerStore` + `secure_delete = ON` + `VACUUM`)
  let sqliteExecuted = false;
  let purgedMemoryCount = 0;
  let purgedVectorRows = 0;
  let secureDeleteEnabled = false;
  let vacuumed = false;

  if (surfaces.memoryStore) {
    sqliteExecuted = true;
    const memRes = await surfaces.memoryStore.purgeForErasureCascade({
      targetIds: allCascadeIds,
      ...(compartmentId ? { compartmentId } : {}),
      ...(projectId ? { projectId } : {}),
      matchTokens,
    });
    purgedMemoryCount += memRes.purgedMemoryIds.length;
    purgedVectorRows += memRes.purgedVectorRows;
    vacuumed = memRes.vacuumed || vacuumed;
    secureDeleteEnabled = true;
    for (const id of memRes.purgedMemoryIds) expandedCascadeIds.add(id);
  }

  if (surfaces.herStore && surfaces.herStore.isOpen) {
    sqliteExecuted = true;
    const db = surfaces.herStore;
    const hasFacts = db.hasTable("memory_facts");
    const hasEdges = db.hasTable("memory_edges");
    const hasWords = db.hasTable("memory_words");
    const hasTrigrams = db.hasTable("memory_trigrams");
    const hasVectors = db.hasTable("memory_vectors");
    const hasEpisodes = db.hasTable("episodes");

    db.together(() => {
      for (const id of expandedCascadeIds) {
        if (hasFacts) db.run("DELETE FROM memory_facts WHERE id = ?", id);
        if (hasEdges) db.run("DELETE FROM memory_edges WHERE fact_id = ? OR id = ?", id, id);
        if (hasWords) db.run("DELETE FROM memory_words WHERE id = ?", id);
        if (hasTrigrams) db.run("DELETE FROM memory_trigrams WHERE id = ?", id);
        if (hasVectors) {
          const row = db.one<{ c: number }>(
            "SELECT COUNT(*) AS c FROM memory_vectors WHERE id = ?",
            id,
          );
          purgedVectorRows += Number(row?.c ?? 0);
          db.run("DELETE FROM memory_vectors WHERE id = ?", id);
        }
      }
      if (hasEpisodes && matchTokens.length > 0) {
        const enc = db.getEncryptedStore();
        const hasEpisodeFeedback = db.hasTable("episode_feedback");
        const hasEpisodeContexts = db.hasTable("episode_contexts");
        const hasEpisodeWords = db.hasTable("episode_words");
        const episodeMatcher = compileErasureTokenMatcher(matchTokens);
        if (episodeMatcher.tokens.length > 0) {
          const rows = db.all<{ id: number; summary: string }>("SELECT id, summary FROM episodes");
          for (const row of rows) {
            let plainSummary = "";
            if (typeof row.summary === "string" && row.summary.startsWith("enc:v1:")) {
              if (!enc) continue;
              try {
                plainSummary = enc.openSealedField(row.summary, `ep:${row.id}:summary`);
              } catch {
                continue;
              }
            } else if (typeof row.summary === "string") {
              plainSummary = row.summary;
            }
            if (plainSummary && episodeMatcher.matches(plainSummary)) {
              db.run("DELETE FROM episodes WHERE id = ?", row.id);
              if (hasEpisodeFeedback) {
                db.run("DELETE FROM episode_feedback WHERE episode_id = ?", row.id);
              }
              if (hasEpisodeContexts) {
                db.run("DELETE FROM episode_contexts WHERE episode_id = ?", row.id);
              }
              if (hasEpisodeWords) {
                db.run("DELETE FROM episode_words WHERE episode_id = ?", row.id);
              }
            }
          }
        }
      }
      if (db.hasTable("turns") && matchTokens.length > 0) {
        const enc = db.getEncryptedStore();
        const hasTurnWords = db.hasTable("turn_words");
        const turnMatcher = compileErasureTokenMatcher(matchTokens);
        if (turnMatcher.tokens.length > 0) {
          const turnRows = db.all<{ id: number; said: string; reply: string }>(
            "SELECT id, said, reply FROM turns",
          );
          const openTurnCol = (raw: string, id: number, col: "said" | "reply"): string => {
            if (typeof raw !== "string" || !raw) return "";
            if (raw.startsWith("enc:v1:")) {
              if (!enc) return "";
              try {
                return enc.openTurnField(raw, id, col);
              } catch {
                return "";
              }
            }
            return raw;
          };
          for (const row of turnRows) {
            const kept = [
              openTurnCol(row.said, row.id, "said"),
              openTurnCol(row.reply, row.id, "reply"),
            ];
            if (kept.some((text) => keptTextHolds(turnMatcher, text))) {
              db.run("DELETE FROM turns WHERE id = ?", row.id);
              if (hasTurnWords) db.run("DELETE FROM turn_words WHERE rowid = ?", row.id);
            }
          }
        }
      }
    });
    secureDeleteEnabled = true;
    vacuumed = db.vacuum() || vacuumed;
  }

  // Surface 4: Session-replay VCR cassettes (`purgeSessionVcrCassettes` + targeted zero-overwrite)
  let vcrExecuted = false;
  let vcrPurgedCount = 0;
  let vcrSkippedCount = 0;
  let purgedVcrPaths: string[] = [];
  if (surfaces.vcrDir) {
    vcrExecuted = true;
    const vcrRes = await purgeTargetedVcrCassettes(surfaces.vcrDir, {
      ...(request.sessionId ? { sessionId: request.sessionId } : {}),
      ...(request.cassetteId ? { cassetteId: request.cassetteId } : {}),
      matchNeedles: allMatchNeedles,
    });
    vcrPurgedCount = vcrRes.purgedCount;
    vcrSkippedCount = vcrRes.skippedCount;
    purgedVcrPaths = vcrRes.purgedPaths;
  }

  // Surface 5: Eval / telemetry logs (`interruption-log.enc`, `crash-health.enc`, shadow-IFC, eval logs)
  let logsExecuted = false;
  let purgedInterruptionEvents = 0;
  let purgedCrashRecords = 0;
  let shadowIfcCleared = false;
  let scrubbedEvalLogFiles = 0;
  let scrubbedEvalLogLines = 0;

  if (surfaces.interruptionTelemetry) {
    logsExecuted = true;
    purgedInterruptionEvents = await surfaces.interruptionTelemetry.purgeEvents({
      eventIds: [...expandedCascadeIds],
      epistemicDecisionIds: [...expandedCascadeIds],
      matchTokens: allMatchNeedles,
    });
  }
  if (surfaces.crashHealth) {
    logsExecuted = true;
    purgedCrashRecords = await surfaces.crashHealth.purgeCrashRecords({
      crashIds: [...expandedCascadeIds],
      matchLiterals: allMatchNeedles,
    });
  }
  if (surfaces.shadowIfcTracker) {
    logsExecuted = true;
    surfaces.shadowIfcTracker.clear();
    shadowIfcCleared = true;
  }
  if (surfaces.evalLogPaths && surfaces.evalLogPaths.length > 0) {
    logsExecuted = true;
    const logRes = await scrubEvalLogFiles(surfaces.evalLogPaths, allMatchNeedles);
    scrubbedEvalLogFiles = logRes.scrubbedFiles;
    scrubbedEvalLogLines = logRes.scrubbedLines;
  }

  // Surface 6: E2E-synced LAN peer tombstones (`PeerStateSyncEngine`)
  let peerExecuted = false;
  let tombstoneId: string | null = null;
  let issuerNodeId: string | null = null;
  let purgedLocalPeerRecords = 0;
  let emittedPeerTombstone: SignedErasureTombstone | null = null;

  if (surfaces.peerSync) {
    peerExecuted = true;
    const peerRes = surfaces.peerSync.emitErasureTombstone({
      targetKeys: [...expandedCascadeIds],
      ...(compartmentId ? { compartmentId } : {}),
      reason: request.reason,
      erasedAtMs: nowMs,
    });
    emittedPeerTombstone = peerRes.tombstone;
    tombstoneId = peerRes.tombstone.tombstoneId;
    issuerNodeId = peerRes.tombstone.issuerNodeId;
    purgedLocalPeerRecords = peerRes.purgedLocalCount;
  }

  // Surface 7: CoW / filesystem snapshot invalidation hook
  const cowAudit: CowSnapshotAudit = surfaces.probeCowFilesystem
    ? await surfaces.probeCowFilesystem({ dataDir: surfaces.dataDir ?? process.cwd() })
    : await probeCowFilesystemSnapshots(surfaces.dataDir ?? process.cwd());

  // Optional Phase v5.3 Host-RAM KV Tier immediate zeroization + epoch bump
  let hostRamKvTierSurface:
    | {
        executed: boolean;
        evictedPages: number;
        zeroizedBytes: number;
        residualNonZeroBytes: number;
        bumpedEpoch: number;
      }
    | undefined;
  if (surfaces.hostRamKvTier) {
    if (compartmentId) {
      const kvRes = surfaces.hostRamKvTier.evictCompartment(compartmentId, request.reason);
      hostRamKvTierSurface = {
        executed: true,
        evictedPages: kvRes.evictedPages,
        zeroizedBytes: kvRes.zeroizedBytes,
        residualNonZeroBytes: kvRes.residualNonZeroBytes,
        bumpedEpoch: kvRes.newPolicyEpoch,
      };
    } else {
      const kvRes = surfaces.hostRamKvTier.evictAll(request.reason);
      hostRamKvTierSurface = {
        executed: true,
        evictedPages: kvRes.evictedPages,
        zeroizedBytes: kvRes.zeroizedBytes,
        residualNonZeroBytes: kvRes.residualNonZeroBytes,
        bumpedEpoch: kvRes.newGlobalMinEpoch,
      };
    }
  }

  // Optional Phase v5.4 Dreaming 3.0 compartment adapters + staging manifests atomic shredding (Exact-Deletion Rule 3)
  let dreaming3AdaptersSurface:
    | {
        executed: boolean;
        shreddedCompartmentCount: number;
        shreddedAdapterFiles: number;
        zeroizedBytes: number;
        residualAdapterFiles: number;
        retrainedCompartmentCount: number;
        bumpedEpochs: number;
        stagingManifestsCleared: number;
      }
    | undefined;
  if (surfaces.dreaming3Compartments) {
    const d3Res = await surfaces.dreaming3Compartments.shredForErasureCascade({
      ...(compartmentId ? { compartmentId } : {}),
      targetIds: [...expandedCascadeIds],
      matchTokens: allMatchNeedles,
      ...(surfaces.dreaming3BaseModelSha256
        ? { baseModelSha256: surfaces.dreaming3BaseModelSha256 }
        : {}),
      ...(surfaces.dreaming3RetrainRemaining !== undefined
        ? { retrainRemaining: surfaces.dreaming3RetrainRemaining }
        : {}),
    });
    dreaming3AdaptersSurface = {
      executed: d3Res.executed,
      shreddedCompartmentCount: d3Res.shreddedCompartmentCount,
      shreddedAdapterFiles: d3Res.shreddedAdapterFiles,
      zeroizedBytes: d3Res.zeroizedBytes,
      residualAdapterFiles: d3Res.residualAdapterFiles,
      retrainedCompartmentCount: d3Res.retrainedCompartmentCount,
      bumpedEpochs: d3Res.bumpedEpochs,
      stagingManifestsCleared: d3Res.stagingManifestsCleared,
    };
  }

  let visualEpisodicSurface: VisualEpisodicSurfaceReport | undefined =
    surfaces.visualEpisodicReport ?? undefined;
  if (!visualEpisodicSurface && surfaces.visualEpisodic && compartmentId === "visual_episodic") {
    const vRes = await surfaces.visualEpisodic.shredAll();
    visualEpisodicSurface = {
      executed: true,
      scope: "cascade",
      compartmentId: "visual_episodic",
      purgedRows: vRes.purgedRows,
      purgedVectors: vRes.purgedVectors,
      purgedThumbnails: vRes.purgedThumbnails,
      hkdfKeyShredded: vRes.hkdfKeyShredded,
      vacuumed: vRes.vacuumed,
      residualRows: vRes.residualRows,
    };
  }

  let spatialObjectMemorySurface: SpatialObjectMemorySurfaceReport | undefined;
  const spatialRequested =
    request.wipeSpatialMemory === true ||
    compartmentId === "spatial_object_memory" ||
    (request.spatialObjectLabels?.length ?? 0) > 0 ||
    (request.spatialRoomZones?.length ?? 0) > 0 ||
    request.spatialSinceMs !== undefined ||
    request.spatialUntilMs !== undefined ||
    allCascadeIds.length > 0 ||
    allMatchNeedles.length > 0;
  if (surfaces.spatialObjectMemory && spatialRequested) {
    spatialObjectMemorySurface = await surfaces.spatialObjectMemory.purgeForErasureCascade({
      targetIds: allCascadeIds,
      matchTokens: allMatchNeedles,
      ...(request.spatialObjectLabels ? { objectLabels: request.spatialObjectLabels } : {}),
      ...(request.spatialRoomZones ? { roomZones: request.spatialRoomZones } : {}),
      ...(request.spatialSinceMs !== undefined ? { sinceMs: request.spatialSinceMs } : {}),
      ...(request.spatialUntilMs !== undefined ? { untilMs: request.spatialUntilMs } : {}),
      wipeAll: request.wipeSpatialMemory === true || compartmentId === "spatial_object_memory",
    });
  }

  let projectLoraAdaptersSurface:
    | {
        executed: boolean;
        shreddedAdapterCount: number;
        shreddedFiles: number;
        shreddedBytes: number;
        unloadedFromServer: boolean;
        residualFiles: number;
      }
    | undefined;
  if (surfaces.projectLoraAdapters) {
    projectLoraAdaptersSurface = await surfaces.projectLoraAdapters.shredForErasureCascade({
      ...(request.projectId ? { projectId: request.projectId } : {}),
      ...(compartmentId ? { compartmentId } : {}),
      targetIds: [...expandedCascadeIds],
      matchTokens: allMatchNeedles,
      reason: request.reason,
    });
  }

  let causalGroundSurface: CausalGroundSurfaceReport | undefined;
  const causalGroundRequested =
    request.wipeCausalGround === true ||
    compartmentId === "causal_ground" ||
    allCascadeIds.length > 0 ||
    allMatchNeedles.length > 0;
  if (surfaces.causalGround && causalGroundRequested) {
    causalGroundSurface = await surfaces.causalGround.purgeForErasureCascade({
      targetIds: allCascadeIds,
      matchTokens: allMatchNeedles,
      wipeAll: request.wipeCausalGround === true || compartmentId === "causal_ground",
    });
  }

  let fastWeightShadowSurface: FastWeightShadowErasureReport | undefined;
  if (surfaces.fastWeightShadow) {
    fastWeightShadowSurface = await surfaces.fastWeightShadow.zeroizeForErasureCascade(
      request.reason,
    );
  }

  let roomDigitalTwinSurface: RoomDigitalTwinSurfaceReport | undefined;
  const roomTwinRequested =
    request.wipeRoomDigitalTwin === true ||
    request.wipeSpatialMemory === true ||
    compartmentId === "room_digital_twin" ||
    compartmentId === "spatial_object_memory" ||
    (request.spatialObjectLabels?.length ?? 0) > 0 ||
    (request.spatialRoomZones?.length ?? 0) > 0 ||
    request.spatialSinceMs !== undefined ||
    request.spatialUntilMs !== undefined ||
    allCascadeIds.length > 0 ||
    allMatchNeedles.length > 0;
  if (surfaces.roomDigitalTwin && roomTwinRequested) {
    roomDigitalTwinSurface = await surfaces.roomDigitalTwin.purgeForErasureCascade({
      targetIds: allCascadeIds,
      matchTokens: allMatchNeedles,
      ...(request.spatialObjectLabels ? { objectLabels: request.spatialObjectLabels } : {}),
      ...(request.spatialRoomZones ? { roomZones: request.spatialRoomZones } : {}),
      ...(request.spatialSinceMs !== undefined ? { sinceMs: request.spatialSinceMs } : {}),
      ...(request.spatialUntilMs !== undefined ? { untilMs: request.spatialUntilMs } : {}),
      wipeAll:
        request.wipeRoomDigitalTwin === true ||
        request.wipeSpatialMemory === true ||
        compartmentId === "room_digital_twin",
    });
  }

  const prevReceiptHash = surfaces.receiptStore
    ? await surfaces.receiptStore.latestReceiptHash()
    : null;

  const unsignedReceipt: Omit<ErasureCascadeReceipt, "receiptHash" | "signatureB64"> = {
    schemaVersion: 1,
    receiptId: `erase-${randomUUID().slice(0, 12)}`,
    executedAt,
    requestedBy: request.requestedBy ?? "owner",
    reason: withoutSecrets(request.reason).slice(0, 240) || "Cryptographic erasure cascade",
    targetIdDigests: [...expandedCascadeIds].map((id) => digestErasureIdentifier(id)).sort(),
    compartmentDigest: compartmentId ? digestErasureIdentifier(compartmentId) : null,
    surfaces: {
      sqliteAndVectors: {
        executed: sqliteExecuted,
        purgedMemoryCount,
        purgedVectorRows,
        secureDeleteEnabled,
        vacuumed,
      },
      hkdfCompartmentKeys: {
        executed: hkdfExecuted,
        keyDestroyed: hkdfKeyDestroyed,
        bumpedEpoch: hkdfBumpedEpoch,
        purgedVaultEntries: hkdfPurgedVaultEntries,
      },
      provenanceHypergraph: {
        executed: provExecuted,
        rootCount: provRootCount,
        descendantCount: provDescendantCount,
        totalPurgedNodes: provTotalPurgedNodes,
      },
      sessionVcrCassettes: {
        executed: vcrExecuted,
        purgedCount: vcrPurgedCount,
        skippedCount: vcrSkippedCount,
      },
      evalAndTelemetryLogs: {
        executed: logsExecuted,
        purgedInterruptionEvents,
        purgedCrashRecords,
        shadowIfcCleared,
        scrubbedEvalLogFiles,
        scrubbedEvalLogLines,
      },
      lanPeerTombstones: {
        executed: peerExecuted,
        tombstoneId,
        issuerNodeId,
        purgedLocalPeerRecords,
        signed: emittedPeerTombstone !== null,
      },
      cowFilesystemSnapshots: {
        ...cowAudit,
        detectedSnapshots: [...cowAudit.detectedSnapshots],
        invalidationCommands: [...cowAudit.invalidationCommands],
      },
      ...(hostRamKvTierSurface ? { hostRamKvTier: hostRamKvTierSurface } : {}),
      ...(dreaming3AdaptersSurface ? { dreaming3Adapters: dreaming3AdaptersSurface } : {}),
      ...(projectGraphSurface ? { projectKnowledgeGraph: projectGraphSurface } : {}),
      ...(visualEpisodicSurface ? { visualEpisodic: visualEpisodicSurface } : {}),
      ...(spatialObjectMemorySurface ? { spatialObjectMemory: spatialObjectMemorySurface } : {}),
      ...(projectLoraAdaptersSurface ? { projectLoraAdapters: projectLoraAdaptersSurface } : {}),
      ...(causalGroundSurface ? { causalGround: causalGroundSurface } : {}),
      ...(fastWeightShadowSurface ? { fastWeightShadow: fastWeightShadowSurface } : {}),
      ...(roomDigitalTwinSurface ? { roomDigitalTwin: roomDigitalTwinSurface } : {}),
    },
    prevReceiptHash,
  };

  const liveSurfaceReports = await purgeLiveErasureSurfaces(surfaces, matchTokens);
  const receiptHash = computeErasureReceiptHash({
    ...unsignedReceipt,
    surfaces: { ...unsignedReceipt.surfaces, ...liveSurfaceReports },
  });
  const signatureB64 = surfaces.signingPrivateKeyPem
    ? sign(null, Buffer.from(receiptHash, "utf8"), surfaces.signingPrivateKeyPem).toString("base64")
    : null;

  const receipt: ErasureCascadeReceipt = ErasureCascadeReceiptSchema.parse({
    ...unsignedReceipt,
    surfaces: { ...unsignedReceipt.surfaces, ...liveSurfaceReports },
    receiptHash,
    signatureB64,
  });

  if (surfaces.receiptStore) {
    await surfaces.receiptStore.appendReceipt(receipt);
  }

  return {
    receipt,
    emittedPeerTombstone,
    purgedVcrPaths,
  };
}

// ─── Mandatory Multi-Surface Canary Residual Auditor ──────────────────────────

export interface ErasureCanarySpec {
  readonly id: string;
  readonly token: string;
}

export interface ErasureCanaryLeak {
  readonly surface: string;
  readonly location: string;
  readonly canaryId: string;
  readonly encoding: "utf8" | "utf16le" | "hex" | "base64";
}

export interface ErasureCanaryAuditReport {
  readonly totalCanaries: number;
  readonly leakedCanaries: number;
  readonly scannedSurfaces: readonly string[];
  readonly leaks: readonly ErasureCanaryLeak[];
  readonly passed: boolean;
}

function buildCanaryNeedles(canary: ErasureCanarySpec): Array<{
  encoding: ErasureCanaryLeak["encoding"];
  needle: Buffer;
}> {
  const utf8 = Buffer.from(canary.token, "utf8");
  return [
    { encoding: "utf8", needle: utf8 },
    { encoding: "utf16le", needle: Buffer.from(canary.token, "utf16le") },
    { encoding: "hex", needle: Buffer.from(utf8.toString("hex"), "utf8") },
    { encoding: "base64", needle: Buffer.from(utf8.toString("base64"), "utf8") },
  ];
}

function scanBufferForCanaries(
  surface: string,
  location: string,
  bytes: Buffer,
  canaries: readonly ErasureCanarySpec[],
  leaks: ErasureCanaryLeak[],
): void {
  for (const canary of canaries) {
    for (const { encoding, needle } of buildCanaryNeedles(canary)) {
      if (needle.length > 0 && bytes.includes(needle)) {
        leaks.push({ surface, location, canaryId: canary.id, encoding });
        break;
      }
    }
  }
}

/**
 * Scans EVERY erasure surface (raw SQLite bytes, `.enc` ciphertext AND decrypted logical stores,
 * VCR cassette directory, eval/telemetry logs, peer sync replicas, and Memory OS hypergraph JSON)
 * for any residual UTF-8 / UTF-16LE / hex / base64 occurrence of planted cryptographic canaries.
 */
export async function auditErasureCanaryResiduals(input: {
  readonly canaries: readonly ErasureCanarySpec[];
  readonly rawFilesToScan?: readonly { surface: string; path: string }[];
  readonly directoriesToScan?: readonly { surface: string; dir: string }[];
  readonly memoryOs?: MemoryOsStore | null;
  readonly memoryStore?: MemoryStore | null;
  readonly projectKnowledgeGraph?: Pick<
    ProjectKnowledgeGraphStore,
    "inspectProjectTextForAudit"
  > | null;
  readonly visualEpisodic?: Pick<VisualEpisodicErasureSurface, "inspectVisualTextForAudit"> | null;
  readonly spatialObjectMemory?: Pick<
    SpatialObjectMemoryErasureSurface,
    "inspectSpatialTextForAudit"
  > | null;
  readonly fastWeightShadow?: Pick<
    FastWeightShadowErasureSurface,
    "inspectFastWeightTextForAudit"
  > | null;
  readonly roomDigitalTwin?: Pick<
    RoomDigitalTwinErasureSurface,
    "inspectRoomTwinTextForAudit"
  > | null;
  readonly interruptionTelemetry?: InterruptionTelemetryStore | null;
  readonly crashHealth?: CrashHealthStore | null;
  readonly receiptStore?: ErasureReceiptStore | null;
  readonly peerEngines?: readonly { label: string; engine: PeerStateSyncEngine }[];
  readonly extraTextSurfaces?: readonly { surface: string; text: string }[];
}): Promise<ErasureCanaryAuditReport> {
  const leaks: ErasureCanaryLeak[] = [];
  const scannedSurfaces: string[] = [];

  for (const item of input.rawFilesToScan ?? []) {
    scannedSurfaces.push(`${item.surface}:${item.path}`);
    if (!existsSync(item.path)) continue;
    try {
      const bytes = readFileSync(item.path);
      scanBufferForCanaries(item.surface, item.path, bytes, input.canaries, leaks);
    } catch {
      // Unreadable or removed file
    }
  }

  for (const dirSpec of input.directoriesToScan ?? []) {
    scannedSurfaces.push(`${dirSpec.surface}:${dirSpec.dir}`);
    if (!existsSync(dirSpec.dir)) continue;
    const entries = await readdir(dirSpec.dir, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isFile()) continue;
      const fullPath = join(dirSpec.dir, entry.name);
      const raw = await readFile(fullPath);
      scanBufferForCanaries(dirSpec.surface, fullPath, raw, input.canaries, leaks);
      if (entry.name.endsWith(".gz") || (raw.length >= 2 && raw[0] === 0x1f && raw[1] === 0x8b)) {
        try {
          const unzipped = gunzipSync(raw, { maxOutputLength: MAX_VCR_UNCOMPRESSED_BYTES });
          scanBufferForCanaries(dirSpec.surface, `${fullPath} (gunzip)`, unzipped, input.canaries, leaks);
        } catch {
          // Ignore invalid gzip
        }
      }
    }
  }

  if (input.memoryOs) {
    scannedSurfaces.push("memoryOs:logical_hypergraph");
    const json = await input.memoryOs.inspectActiveTextForAudit();
    scanBufferForCanaries("memoryOs", "logical_hypergraph", Buffer.from(json, "utf8"), input.canaries, leaks);
  }

  if (input.projectKnowledgeGraph) {
    scannedSurfaces.push("projectKnowledgeGraph:logical");
    const json = await input.projectKnowledgeGraph.inspectProjectTextForAudit();
    scanBufferForCanaries(
      "projectKnowledgeGraph",
      "logical",
      Buffer.from(json, "utf8"),
      input.canaries,
      leaks,
    );
  }

  if (input.visualEpisodic) {
    scannedSurfaces.push("visualEpisodic:logical");
    const json = input.visualEpisodic.inspectVisualTextForAudit();
    scanBufferForCanaries(
      "visualEpisodic",
      "logical",
      Buffer.from(json, "utf8"),
      input.canaries,
      leaks,
    );
  }

  if (input.spatialObjectMemory) {
    scannedSurfaces.push("spatialObjectMemory:logical");
    const json = await input.spatialObjectMemory.inspectSpatialTextForAudit();
    scanBufferForCanaries(
      "spatialObjectMemory",
      "logical",
      Buffer.from(json, "utf8"),
      input.canaries,
      leaks,
    );
  }

  if (input.fastWeightShadow) {
    scannedSurfaces.push("fastWeightShadow:logical");
    const json = input.fastWeightShadow.inspectFastWeightTextForAudit();
    scanBufferForCanaries(
      "fastWeightShadow",
      "logical",
      Buffer.from(json, "utf8"),
      input.canaries,
      leaks,
    );
  }

  if (input.roomDigitalTwin) {
    scannedSurfaces.push("roomDigitalTwin:logical");
    const json = await input.roomDigitalTwin.inspectRoomTwinTextForAudit();
    scanBufferForCanaries(
      "roomDigitalTwin",
      "logical",
      Buffer.from(json, "utf8"),
      input.canaries,
      leaks,
    );
  }

  if (input.memoryStore) {
    scannedSurfaces.push("memoryStore:logical_records");
    const json = JSON.stringify({
      memories: input.memoryStore.all(),
      edges: input.memoryStore.getEdges({ includeInvalidated: true, includeQuarantined: true, includeOutsideTainted: true }),
    });
    scanBufferForCanaries("memoryStore", "logical_records", Buffer.from(json, "utf8"), input.canaries, leaks);
  }

  if (input.interruptionTelemetry) {
    scannedSurfaces.push("interruptionTelemetry:logical");
    const json = JSON.stringify(await input.interruptionTelemetry.listEvents());
    scanBufferForCanaries("interruptionTelemetry", "logical", Buffer.from(json, "utf8"), input.canaries, leaks);
  }

  if (input.crashHealth) {
    scannedSurfaces.push("crashHealth:logical");
    const json = JSON.stringify(await input.crashHealth.listCrashRecords());
    scanBufferForCanaries("crashHealth", "logical", Buffer.from(json, "utf8"), input.canaries, leaks);
  }

  if (input.receiptStore) {
    scannedSurfaces.push("receiptStore:logical");
    const json = JSON.stringify(await input.receiptStore.listReceipts());
    scanBufferForCanaries("receiptStore", "logical", Buffer.from(json, "utf8"), input.canaries, leaks);
  }

  for (const peer of input.peerEngines ?? []) {
    scannedSurfaces.push(`peerSync:${peer.label}`);
    const json = JSON.stringify({
      records: peer.engine.allRecords(true),
      tombstones: peer.engine.listErasureTombstones(),
    });
    scanBufferForCanaries("peerSync", peer.label, Buffer.from(json, "utf8"), input.canaries, leaks);
  }

  for (const extra of input.extraTextSurfaces ?? []) {
    scannedSurfaces.push(extra.surface);
    scanBufferForCanaries(extra.surface, extra.surface, Buffer.from(extra.text, "utf8"), input.canaries, leaks);
  }

  const uniqueLeakedIds = new Set(leaks.map((l) => l.canaryId));
  return {
    totalCanaries: input.canaries.length,
    leakedCanaries: uniqueLeakedIds.size,
    scannedSurfaces,
    leaks,
    passed: uniqueLeakedIds.size === 0,
  };
}

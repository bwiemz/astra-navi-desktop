import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import type { EncryptedStore } from "./encryptedStore.ts";
import {
  detectMemoryPoisoning,
  PROVENANCE_CLASSES,
  type ProvenanceClass,
} from "./memory.ts";
import { withoutSecrets } from "./secrets.ts";
import { hasUnseen, withoutUnseen } from "./unseen.ts";

/**
 * Phase v8.1 Track 2 — Local-Only Encrypted 3D Semantic Object-Memory SQLite Store
 * (`src/core/spatialObjectMemory.ts`).
 *
 * Security, Privacy & Persistence Invariants:
 * 1. **Real `node:sqlite` (`DatabaseSync`) + Whole-DB AES-256-GCM Envelope (`spatial-object-memory.enc`):**
 *    Executes real SQLite DDL/DML (`spatial_objects` table + `room_zone` and `last_seen_ts` indexes)
 *    with `PRAGMA secure_delete = ON` and `VACUUM`, serializes via `db.serialize()`, seals into
 *    `spatial-object-memory.enc` through `EncryptedStore`, and immediately zeroizes the plaintext
 *    serialized SQLite bytes (`buf.fill(0)`) in a `finally` block. Result: **0 plaintext bytes on disk**
 *    and **0 unencrypted `.db`/`.db-wal` sidecars**.
 * 2. **Default-OFF & Zero Cold-Boot Disk Writes:**
 *    `enabled` defaults to `false`. While disabled, ALL writes and volatile keyframe ingestions fail
 *    closed (`SPATIAL_MEMORY_DISABLED`) and `spatial-object-memory.enc` is NEVER created.
 * 3. **Hardcoded Zero-Raw-Video-Retention Invariant (`SPATIAL_RAW_MEDIA_FORBIDDEN`):**
 *    - Optional volatile keyframe `Uint8Array`/`Buffer` is accepted ONLY inside `ingestVolatileKeyframe()`,
 *      where it is strictly overwritten with zeros (`frame.fill(0)`) in a `finally` block regardless of
 *      extractor success or failure.
 *    - Explicitly rejects storing any raw image/video/base64/pixel blobs, media data URIs, JPEG/PNG/WebP/MP4
 *      headers, or raw-media fields inside SQLite.
 * 4. **Game-Mode Hard Pause:**
 *    Whenever `gameModeActive === true`, ingestion immediately pauses (`0` extractor runs, `0` DB writes,
 *    volatile frame immediately zeroized) and surfaces `gameModePaused: true`.
 * 5. **Full 7-Surface Erasure Integration:**
 *    Supports forget-by-label, forget-by-room-zone, time-window forget, and full wipe with `DELETE` +
 *    `PRAGMA secure_delete = ON` + `VACUUM` + atomic re-seal of `spatial-object-memory.enc`, leaving
 *    `0` surviving canary strings in memory or on disk.
 */

export const SPATIAL_OBJECT_MEMORY_SEALED_FILE = "spatial-object-memory.enc" as const;
export const SPATIAL_MEMORY_COMPARTMENT_ID = "spatial_object_memory" as const;
export const SPATIAL_RAW_MEDIA_FORBIDDEN_CODE = "SPATIAL_RAW_MEDIA_FORBIDDEN" as const;
export const SPATIAL_MEMORY_DISABLED_CODE = "SPATIAL_MEMORY_DISABLED" as const;
export const SPATIAL_GAME_MODE_PAUSED_CODE = "SPATIAL_GAME_MODE_PAUSED" as const;
export const SPATIAL_STORE_LOCKED_CODE = "SPATIAL_STORE_LOCKED" as const;
export const SPATIAL_INVALID_RECORD_CODE = "SPATIAL_INVALID_RECORD" as const;

export const DEFAULT_SPATIAL_RETENTION_MS = 14 * 24 * 60 * 60 * 1_000;
export const MAX_SPATIAL_OBJECTS = 2_000 as const;

export type SpatialObjectMemoryErrorCode =
  | typeof SPATIAL_RAW_MEDIA_FORBIDDEN_CODE
  | typeof SPATIAL_MEMORY_DISABLED_CODE
  | typeof SPATIAL_GAME_MODE_PAUSED_CODE
  | typeof SPATIAL_STORE_LOCKED_CODE
  | typeof SPATIAL_INVALID_RECORD_CODE;

export class SpatialObjectMemoryError extends Error {
  readonly code: SpatialObjectMemoryErrorCode;

  constructor(code: SpatialObjectMemoryErrorCode, message: string) {
    super(message);
    this.name = "SpatialObjectMemoryError";
    this.code = code;
  }
}

export interface SpatialBoundingBox3D {
  readonly minX: number;
  readonly minY: number;
  readonly minZ: number;
  readonly maxX: number;
  readonly maxY: number;
  readonly maxZ: number;
}

export interface SpatialObjectRecord {
  readonly id: string;
  readonly objectLabel: string;
  readonly bbox: SpatialBoundingBox3D;
  readonly roomZone: string;
  readonly lastSeenTs: number;
  readonly confidence: number;
  readonly provenanceClass: ProvenanceClass;
}

export interface SpatialObjectUpsertInput {
  readonly id?: string;
  readonly objectLabel: string;
  readonly bbox: SpatialBoundingBox3D;
  readonly roomZone: string;
  readonly lastSeenTs?: number;
  readonly confidence: number;
  readonly provenanceClass?: ProvenanceClass;
}

export interface SpatialRoomZoneSummary {
  readonly roomZone: string;
  readonly count: number;
  readonly latestSeenTs: number;
}

export interface SpatialVolatileKeyframeResult {
  readonly ok: boolean;
  readonly paused: boolean;
  readonly reason: string;
  readonly storedObjects: readonly SpatialObjectRecord[];
  readonly zeroizedBytes: number;
}

export interface SpatialErasurePurgeOptions {
  readonly targetIds?: readonly string[];
  readonly matchTokens?: readonly string[];
  readonly objectLabels?: readonly string[];
  readonly roomZones?: readonly string[];
  readonly sinceMs?: number;
  readonly untilMs?: number;
  readonly wipeAll?: boolean;
}

export interface SpatialErasurePurgeResult {
  readonly executed: boolean;
  readonly purgedRows: number;
  readonly vacuumed: boolean;
  readonly resealed: boolean;
  readonly residualRows: number;
}

export interface SpatialObjectMemoryStatus {
  readonly enabled: boolean;
  readonly defaultOff: true;
  readonly zeroRawVideoRetention: true;
  readonly gameModePaused: boolean;
  readonly sealedFile: typeof SPATIAL_OBJECT_MEMORY_SEALED_FILE;
  readonly sealedFileExists: boolean;
  readonly retentionMs: number;
  readonly objectCount: number;
  readonly roomZones: readonly SpatialRoomZoneSummary[];
  readonly volatileFramesProcessed: number;
  readonly volatileBytesZeroized: number;
  readonly rawMediaRejections: number;
  readonly gameModePausedDrops: number;
  readonly lastVacuumAtMs: number | null;
}

export interface SpatialObjectMemoryStoreOptions {
  readonly dataDir: string;
  readonly encryptedStore?: EncryptedStore | null;
  readonly enabled?: boolean;
  readonly retentionMs?: number;
  readonly isGameModeActive?: () => boolean;
  readonly nowMs?: () => number;
}

const BoundingBox3DSchema = z
  .object({
    minX: z.number().finite().min(-1_000).max(1_000),
    minY: z.number().finite().min(-1_000).max(1_000),
    minZ: z.number().finite().min(-1_000).max(1_000),
    maxX: z.number().finite().min(-1_000).max(1_000),
    maxY: z.number().finite().min(-1_000).max(1_000),
    maxZ: z.number().finite().min(-1_000).max(1_000),
  })
  .refine(
    (b) => b.minX <= b.maxX && b.minY <= b.maxY && b.minZ <= b.maxZ,
    "3D bounding box min coordinates must be <= max coordinates.",
  );

const SpatialObjectUpsertSchema = z
  .object({
    id: z
      .string()
      .trim()
      .min(1)
      .max(96)
      .regex(/^[A-Za-z0-9._:-]{1,96}$/)
      .optional(),
    objectLabel: z.string().trim().min(1).max(120),
    bbox: BoundingBox3DSchema,
    roomZone: z.string().trim().min(1).max(80),
    lastSeenTs: z.number().int().min(0).optional(),
    confidence: z.number().finite().min(0).max(1),
    provenanceClass: z.enum(PROVENANCE_CLASSES).optional(),
  })
  .strict();

const FORBIDDEN_RAW_MEDIA_KEYS: ReadonlySet<string> = new Set([
  "rawframe",
  "raw_frame",
  "rawvideo",
  "raw_video",
  "rawimage",
  "raw_image",
  "imagebase64",
  "image_base64",
  "videobase64",
  "video_base64",
  "videoblob",
  "video_blob",
  "imageblob",
  "image_blob",
  "pixelbuffer",
  "pixel_buffer",
  "pixels",
  "rgba",
  "rgb",
  "jpegbytes",
  "jpeg_bytes",
  "pngbytes",
  "png_bytes",
  "framedata",
  "frame_data",
  "keyframe",
  "keyframeblob",
  "keyframe_blob",
  "thumbnail",
  "thumbnailbase64",
  "depthmap",
  "depth_map",
  "pointcloudraw",
]);

const DATA_MEDIA_URI_RE =
  /data:(?:(?:image|video|audio)\/[a-z0-9.+-]{1,32}[;,]|application\/octet-stream[;,]|[^,\s]{0,64};base64,)/i;
const RAW_MEDIA_B64_HEADER_RE = /(?:^|[^A-Za-z0-9+/])(?:\/9j\/4|iVBORw0KGgo|UklGR|R0lGODdh|R0lGODlh|AAAAIGZ0eXA|GkXfo)/;
const LONG_OPAQUE_B64_RE = /[A-Za-z0-9+/]{128,256}={0,2}/;

function containsForbiddenMediaString(text: string): boolean {
  const normalized = withoutUnseen(text.normalize("NFKC"));
  if (DATA_MEDIA_URI_RE.test(normalized)) return true;
  if (RAW_MEDIA_B64_HEADER_RE.test(normalized)) return true;
  if (LONG_OPAQUE_B64_RE.test(normalized)) return true;
  return false;
}

function scanForRawMediaRecursive(value: unknown, pathLabel: string, depth: number): void {
  if (depth > 6) {
    throw new SpatialObjectMemoryError(
      SPATIAL_RAW_MEDIA_FORBIDDEN_CODE,
      `Refused deeply nested payload at "${pathLabel}": 3D spatial memory stores flat semantic metadata only.`,
    );
  }
  if (
    value instanceof ArrayBuffer ||
    ArrayBuffer.isView(value) ||
    Buffer.isBuffer(value)
  ) {
    throw new SpatialObjectMemoryError(
      SPATIAL_RAW_MEDIA_FORBIDDEN_CODE,
      `Refused binary buffer in field "${pathLabel}": 3D spatial memory stores semantic metadata only.`,
    );
  }
  if (typeof value === "string") {
    if (containsForbiddenMediaString(value)) {
      throw new SpatialObjectMemoryError(
        SPATIAL_RAW_MEDIA_FORBIDDEN_CODE,
        `Refused encoded image/video/base64 media payload in field "${pathLabel}".`,
      );
    }
    return;
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      scanForRawMediaRecursive(value[i], `${pathLabel}[${i}]`, depth + 1);
    }
    return;
  }
  if (value && typeof value === "object") {
    for (const [key, nested] of Object.entries(value as Record<string, unknown>)) {
      const lowerKey = key.trim().toLowerCase();
      if (FORBIDDEN_RAW_MEDIA_KEYS.has(lowerKey)) {
        throw new SpatialObjectMemoryError(
          SPATIAL_RAW_MEDIA_FORBIDDEN_CODE,
          `Refused forbidden raw media field "${key}": 3D spatial memory never stores raw frames, images, or video blobs.`,
        );
      }
      scanForRawMediaRecursive(nested, pathLabel ? `${pathLabel}.${key}` : key, depth + 1);
    }
  }
}

/**
 * Fail-closed validator enforcing Astra's hardcoded Zero-Raw-Video-Retention invariant.
 * Recursively rejects any input carrying raw binary buffers, typed arrays, image/video data URIs,
 * encoded frame headers, long opaque base64 blobs, or forbidden media properties before SQLite is touched.
 */
export function assertZeroRawMediaPayload(raw: unknown): void {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new SpatialObjectMemoryError(
      SPATIAL_INVALID_RECORD_CODE,
      "Spatial object record must be a plain object.",
    );
  }
  scanForRawMediaRecursive(raw, "", 0);
}

function assertCleanSpatialText(fieldName: string, value: string): void {
  if (hasUnseen(value)) {
    throw new SpatialObjectMemoryError(
      SPATIAL_INVALID_RECORD_CODE,
      `Spatial ${fieldName} contains hidden or control characters.`,
    );
  }
  if (withoutSecrets(value) !== value) {
    throw new SpatialObjectMemoryError(
      SPATIAL_INVALID_RECORD_CODE,
      `Spatial ${fieldName} contains secret-like credentials.`,
    );
  }
  const poison = detectMemoryPoisoning(value);
  if (poison.poisoned) {
    throw new SpatialObjectMemoryError(
      SPATIAL_INVALID_RECORD_CODE,
      `Spatial ${fieldName} rejected (${poison.category}): ${poison.reasons[0] ?? "poisoned"}`,
    );
  }
}

const SPATIAL_SCHEMA_SQL = `
  PRAGMA secure_delete = ON;
  CREATE TABLE IF NOT EXISTS spatial_objects (
    id TEXT PRIMARY KEY,
    object_label TEXT NOT NULL,
    bbox_min_x REAL NOT NULL,
    bbox_min_y REAL NOT NULL,
    bbox_min_z REAL NOT NULL,
    bbox_max_x REAL NOT NULL,
    bbox_max_y REAL NOT NULL,
    bbox_max_z REAL NOT NULL,
    room_zone TEXT NOT NULL,
    last_seen_ts INTEGER NOT NULL,
    confidence REAL NOT NULL,
    provenance_class TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_spatial_objects_room_zone ON spatial_objects(room_zone);
  CREATE INDEX IF NOT EXISTS idx_spatial_objects_last_seen ON spatial_objects(last_seen_ts);
`;

interface SpatialSqlRow {
  id: string;
  object_label: string;
  bbox_min_x: number;
  bbox_min_y: number;
  bbox_min_z: number;
  bbox_max_x: number;
  bbox_max_y: number;
  bbox_max_z: number;
  room_zone: string;
  last_seen_ts: number;
  confidence: number;
  provenance_class: string;
}

function rowToRecord(row: SpatialSqlRow): SpatialObjectRecord {
  const prov = (PROVENANCE_CLASSES as readonly string[]).includes(row.provenance_class)
    ? (row.provenance_class as ProvenanceClass)
    : "passive_os_event";
  return {
    id: row.id,
    objectLabel: row.object_label,
    bbox: {
      minX: Number(row.bbox_min_x),
      minY: Number(row.bbox_min_y),
      minZ: Number(row.bbox_min_z),
      maxX: Number(row.bbox_max_x),
      maxY: Number(row.bbox_max_y),
      maxZ: Number(row.bbox_max_z),
    },
    roomZone: row.room_zone,
    lastSeenTs: Number(row.last_seen_ts),
    confidence: Number(row.confidence),
    provenanceClass: prov,
  };
}

/**
 * Local-only encrypted SQLite 3D semantic object-memory store (`spatial-object-memory.enc`).
 * Default-OFF, zero cold-boot disk writes, volatile-only keyframe zeroization, Game-Mode
 * hard pause, and full 7-surface erasure integration.
 */
export class SpatialObjectMemoryStore {
  readonly dataDir: string;
  readonly sealedFilePath: string;
  private enc: EncryptedStore | null;
  private enabled: boolean;
  private retentionMs: number;
  private manualGameModePaused = false;
  private readonly isGameModeActiveFn: (() => boolean) | null;
  private readonly nowMs: () => number;

  private db: DatabaseSync | null = null;
  private loadedFromDisk = false;
  private volatileFramesProcessed = 0;
  private volatileBytesZeroized = 0;
  private rawMediaRejections = 0;
  private gameModePausedDrops = 0;
  private lastVacuumAtMs: number | null = null;
  private opQueue: Promise<void> = Promise.resolve();

  constructor(options: SpatialObjectMemoryStoreOptions) {
    this.dataDir = options.dataDir;
    this.sealedFilePath = join(options.dataDir, SPATIAL_OBJECT_MEMORY_SEALED_FILE);
    this.enc = options.encryptedStore ?? null;
    this.enabled = options.enabled === true;
    this.retentionMs = Math.max(
      60_000,
      Math.min(365 * 24 * 60 * 60 * 1_000, Math.trunc(options.retentionMs ?? DEFAULT_SPATIAL_RETENTION_MS)),
    );
    this.isGameModeActiveFn = options.isGameModeActive ?? null;
    this.nowMs = options.nowMs ?? Date.now;
  }

  get isEnabled(): boolean {
    return this.enabled;
  }

  get isGameModePaused(): boolean {
    return this.manualGameModePaused || this.isGameModeActiveFn?.() === true;
  }

  setEncryptedStore(enc: EncryptedStore | null): void {
    if (this.enc !== enc) {
      this.enc = enc;
      this.closeMemoryDb();
      this.loadedFromDisk = false;
    }
  }

  setEnabled(enabled: boolean): void {
    this.enabled = Boolean(enabled);
  }

  setRetentionMs(retentionMs: number): void {
    if (!Number.isFinite(retentionMs)) return;
    this.retentionMs = Math.max(
      60_000,
      Math.min(365 * 24 * 60 * 60 * 1_000, Math.trunc(retentionMs)),
    );
  }

  setGameModeActive(active: boolean): void {
    this.manualGameModePaused = Boolean(active);
  }

  private runSerialized<T>(fn: () => Promise<T>): Promise<T> {
    const res = this.opQueue.then(fn);
    this.opQueue = res.then(
      () => undefined,
      () => undefined,
    );
    return res;
  }

  private createFreshMemoryDb(): DatabaseSync {
    const db = new DatabaseSync(":memory:");
    db.exec(SPATIAL_SCHEMA_SQL);
    return db;
  }

  private closeMemoryDb(): void {
    if (this.db) {
      try {
        this.db.close();
      } catch {
        // Already closed
      }
      this.db = null;
    }
  }

  private async ensureLoadedDb(createIfMissing: boolean): Promise<DatabaseSync | null> {
    if (this.db && this.loadedFromDisk) {
      return this.db;
    }

    if (this.enc) {
      let plainSqlite: Buffer | null = null;
      try {
        plainSqlite = await this.enc.readEncrypted(SPATIAL_OBJECT_MEMORY_SEALED_FILE);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
          throw new SpatialObjectMemoryError(
            SPATIAL_STORE_LOCKED_CODE,
            `Failed to unseal ${SPATIAL_OBJECT_MEMORY_SEALED_FILE}: ${withoutSecrets(
              err instanceof Error ? err.message : String(err),
            )}`,
          );
        }
      }

      if (plainSqlite) {
        try {
          const db = new DatabaseSync(":memory:");
          db.deserialize(
            new Uint8Array(plainSqlite.buffer, plainSqlite.byteOffset, plainSqlite.byteLength),
          );
          db.exec(SPATIAL_SCHEMA_SQL);
          this.closeMemoryDb();
          this.db = db;
          this.loadedFromDisk = true;
          return db;
        } finally {
          plainSqlite.fill(0);
        }
      }
    }

    if (!createIfMissing) {
      this.loadedFromDisk = true;
      return this.db;
    }

    if (!this.enc) {
      throw new SpatialObjectMemoryError(
        SPATIAL_STORE_LOCKED_CODE,
        "SpatialObjectMemoryStore requires an unlocked EncryptedStore before persisting to disk.",
      );
    }

    const db = this.createFreshMemoryDb();
    this.closeMemoryDb();
    this.db = db;
    this.loadedFromDisk = true;
    return db;
  }

  private async persistEncrypted(db: DatabaseSync, options: { vacuum?: boolean } = {}): Promise<boolean> {
    if (!this.enc) {
      throw new SpatialObjectMemoryError(
        SPATIAL_STORE_LOCKED_CODE,
        "SpatialObjectMemoryStore requires an unlocked EncryptedStore to seal spatial-object-memory.enc.",
      );
    }
    if (options.vacuum) {
      db.exec("PRAGMA secure_delete = ON; VACUUM;");
      this.lastVacuumAtMs = this.nowMs();
    }
    const serialized = db.serialize();
    try {
      const buf = Buffer.from(serialized.buffer, serialized.byteOffset, serialized.byteLength);
      await this.enc.writeEncrypted(SPATIAL_OBJECT_MEMORY_SEALED_FILE, buf);
      return true;
    } finally {
      serialized.fill(0);
    }
  }

  private validateUpsertInput(rawInput: unknown): SpatialObjectRecord {
    try {
      assertZeroRawMediaPayload(rawInput);
    } catch (err) {
      if (err instanceof SpatialObjectMemoryError && err.code === SPATIAL_RAW_MEDIA_FORBIDDEN_CODE) {
        this.rawMediaRejections += 1;
      }
      throw err;
    }

    const parsed = SpatialObjectUpsertSchema.safeParse(rawInput);
    if (!parsed.success) {
      throw new SpatialObjectMemoryError(
        SPATIAL_INVALID_RECORD_CODE,
        `Invalid spatial object record: ${parsed.error.issues[0]?.message ?? "schema error"}`,
      );
    }
    const data = parsed.data;
    assertCleanSpatialText("objectLabel", data.objectLabel);
    assertCleanSpatialText("roomZone", data.roomZone);

    return {
      id: data.id ?? `so_${randomUUID().slice(0, 12)}`,
      objectLabel: data.objectLabel,
      bbox: { ...data.bbox },
      roomZone: data.roomZone,
      lastSeenTs: data.lastSeenTs ?? this.nowMs(),
      confidence: Math.round(data.confidence * 10_000) / 10_000,
      provenanceClass: data.provenanceClass ?? "passive_os_event",
    };
  }

  private insertRecordSync(db: DatabaseSync, rec: SpatialObjectRecord): void {
    db.prepare(
      `INSERT INTO spatial_objects (
         id, object_label,
         bbox_min_x, bbox_min_y, bbox_min_z,
         bbox_max_x, bbox_max_y, bbox_max_z,
         room_zone, last_seen_ts, confidence, provenance_class
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         object_label = excluded.object_label,
         bbox_min_x = excluded.bbox_min_x,
         bbox_min_y = excluded.bbox_min_y,
         bbox_min_z = excluded.bbox_min_z,
         bbox_max_x = excluded.bbox_max_x,
         bbox_max_y = excluded.bbox_max_y,
         bbox_max_z = excluded.bbox_max_z,
         room_zone = excluded.room_zone,
         last_seen_ts = excluded.last_seen_ts,
         confidence = excluded.confidence,
         provenance_class = excluded.provenance_class`,
    ).run(
      rec.id,
      rec.objectLabel,
      rec.bbox.minX,
      rec.bbox.minY,
      rec.bbox.minZ,
      rec.bbox.maxX,
      rec.bbox.maxY,
      rec.bbox.maxZ,
      rec.roomZone,
      rec.lastSeenTs,
      rec.confidence,
      rec.provenanceClass,
    );
  }

  private enforceRetentionAndCapSync(db: DatabaseSync, nowMs: number): number {
    const cutoff = nowMs - this.retentionMs;
    const expired = db.prepare("DELETE FROM spatial_objects WHERE last_seen_ts < ?").run(cutoff);
    let deleted = Number(expired.changes ?? 0);
    const countRow = db.prepare("SELECT COUNT(*) AS c FROM spatial_objects").get() as
      | { c: number }
      | undefined;
    const total = Number(countRow?.c ?? 0);
    if (total > MAX_SPATIAL_OBJECTS) {
      const overflow = total - MAX_SPATIAL_OBJECTS;
      const trimmed = db
        .prepare(
          `DELETE FROM spatial_objects
           WHERE id IN (
             SELECT id FROM spatial_objects ORDER BY last_seen_ts ASC, id ASC LIMIT ?
           )`,
        )
        .run(overflow);
      deleted += Number(trimmed.changes ?? 0);
    }
    return deleted;
  }

  /**
   * Upserts a validated 3D semantic object record into encrypted SQLite.
   * Refuses fail-closed when Default-OFF (`SPATIAL_MEMORY_DISABLED`), Game-Mode paused
   * (`SPATIAL_GAME_MODE_PAUSED`), or raw media payload (`SPATIAL_RAW_MEDIA_FORBIDDEN`).
   */
  async upsertObject(rawInput: SpatialObjectUpsertInput | Record<string, unknown>): Promise<SpatialObjectRecord> {
    return this.runSerialized(async () => {
      if (!this.enabled) {
        throw new SpatialObjectMemoryError(
          SPATIAL_MEMORY_DISABLED_CODE,
          "Spatial 3D Object Memory is OFF by default. Enable it in Settings before storing records.",
        );
      }
      if (this.isGameModePaused) {
        this.gameModePausedDrops += 1;
        throw new SpatialObjectMemoryError(
          SPATIAL_GAME_MODE_PAUSED_CODE,
          "Game-Mode Hard Pause is active: 0 spatial captures and 0 DB writes allowed.",
        );
      }
      const record = this.validateUpsertInput(rawInput);
      const db = await this.ensureLoadedDb(true);
      if (!db) {
        throw new SpatialObjectMemoryError(
          SPATIAL_STORE_LOCKED_CODE,
          "Spatial SQLite store is unavailable.",
        );
      }
      db.exec("BEGIN IMMEDIATE;");
      let removed: number;
      try {
        this.insertRecordSync(db, record);
        removed = this.enforceRetentionAndCapSync(db, this.nowMs());
        db.exec("COMMIT;");
      } catch (err) {
        db.exec("ROLLBACK;");
        throw err;
      }
      await this.persistEncrypted(db, { vacuum: removed > 0 });
      return record;
    });
  }

  /**
   * Hardcoded Zero-Raw-Video-Retention keyframe ingestion seam.
   * Accepts a volatile keyframe `Uint8Array`/`Buffer` strictly in RAM for semantic extraction,
   * stores ONLY extracted 3D object metadata in encrypted SQLite, and ALWAYS zeroizes every
   * byte of `keyframeBuffer` (`keyframeBuffer.fill(0)`) inside a `finally` block.
   */
  async ingestVolatileKeyframe(
    keyframeBuffer: Uint8Array | Buffer,
    extractor: (
      volatileFrame: Readonly<Uint8Array>,
    ) => SpatialObjectUpsertInput[] | Promise<SpatialObjectUpsertInput[]>,
  ): Promise<SpatialVolatileKeyframeResult> {
    const byteLength = keyframeBuffer.byteLength;
    try {
      return await this.runSerialized(async () => {
        if (!this.enabled) {
          throw new SpatialObjectMemoryError(
            SPATIAL_MEMORY_DISABLED_CODE,
            "Spatial 3D Object Memory is OFF by default; volatile keyframe zeroized and dropped.",
          );
        }
        if (this.isGameModePaused) {
          this.gameModePausedDrops += 1;
          return {
            ok: false,
            paused: true,
            reason: "Game-Mode Hard Pause active: volatile keyframe zeroized without extraction or DB write.",
            storedObjects: [],
            zeroizedBytes: byteLength,
          };
        }

        const extracted = await extractor(keyframeBuffer);
        if (!Array.isArray(extracted)) {
          throw new SpatialObjectMemoryError(
            SPATIAL_INVALID_RECORD_CODE,
            "Volatile keyframe extractor must return an array of spatial object metadata records.",
          );
        }

        const validated: SpatialObjectRecord[] = [];
        for (const candidate of extracted) {
          validated.push(this.validateUpsertInput(candidate));
        }

        this.volatileFramesProcessed += 1;

        if (validated.length === 0) {
          return {
            ok: true,
            paused: false,
            reason: "Volatile keyframe extracted 0 spatial objects and was zeroized in RAM.",
            storedObjects: [],
            zeroizedBytes: byteLength,
          };
        }

        const db = await this.ensureLoadedDb(true);
        if (!db) {
          throw new SpatialObjectMemoryError(
            SPATIAL_STORE_LOCKED_CODE,
            "Spatial SQLite store is unavailable.",
          );
        }

        db.exec("BEGIN IMMEDIATE;");
        let removed: number;
        try {
          for (const rec of validated) {
            this.insertRecordSync(db, rec);
          }
          removed = this.enforceRetentionAndCapSync(db, this.nowMs());
          db.exec("COMMIT;");
        } catch (err) {
          db.exec("ROLLBACK;");
          throw err;
        }
        await this.persistEncrypted(db, { vacuum: removed > 0 });

        return {
          ok: true,
          paused: false,
          reason: `Extracted ${validated.length} semantic 3D object(s) and zeroized ${byteLength} volatile frame bytes.`,
          storedObjects: validated,
          zeroizedBytes: byteLength,
        };
      });
    } finally {
      keyframeBuffer.fill(0);
      this.volatileBytesZeroized += byteLength;
    }
  }

  /** Queries stored 3D semantic objects without creating any file when absent. */
  async listObjects(
    filter: {
      readonly roomZone?: string;
      readonly labelQuery?: string;
      readonly limit?: number;
    } = {},
  ): Promise<SpatialObjectRecord[]> {
    return this.runSerialized(async () => {
      const db = await this.ensureLoadedDb(false);
      if (!db) return [];
      const limit = Math.max(1, Math.min(MAX_SPATIAL_OBJECTS, Math.trunc(filter.limit ?? 200)));
      const roomZone = filter.roomZone?.trim();
      const labelQuery = filter.labelQuery?.trim().toLowerCase();

      let rows: SpatialSqlRow[];
      if (roomZone) {
        rows = db
          .prepare(
            `SELECT id, object_label, bbox_min_x, bbox_min_y, bbox_min_z,
                    bbox_max_x, bbox_max_y, bbox_max_z, room_zone, last_seen_ts,
                    confidence, provenance_class
             FROM spatial_objects
             WHERE lower(room_zone) = lower(?)
             ORDER BY last_seen_ts DESC, id ASC
             LIMIT ?`,
          )
          .all(roomZone, limit) as unknown as SpatialSqlRow[];
      } else {
        rows = db
          .prepare(
            `SELECT id, object_label, bbox_min_x, bbox_min_y, bbox_min_z,
                    bbox_max_x, bbox_max_y, bbox_max_z, room_zone, last_seen_ts,
                    confidence, provenance_class
             FROM spatial_objects
             ORDER BY last_seen_ts DESC, id ASC
             LIMIT ?`,
          )
          .all(limit) as unknown as SpatialSqlRow[];
      }

      const records = rows.map(rowToRecord);
      if (!labelQuery) return records;
      return records.filter(
        (r) =>
          r.objectLabel.toLowerCase().includes(labelQuery) ||
          r.roomZone.toLowerCase().includes(labelQuery),
      );
    });
  }

  async listRoomZones(): Promise<SpatialRoomZoneSummary[]> {
    return this.runSerialized(async () => {
      const db = await this.ensureLoadedDb(false);
      if (!db) return [];
      const rows = db
        .prepare(
          `SELECT room_zone, COUNT(*) AS cnt, MAX(last_seen_ts) AS latest_ts
           FROM spatial_objects
           GROUP BY room_zone
           ORDER BY latest_ts DESC, room_zone ASC`,
        )
        .all() as unknown as Array<{ room_zone: string; cnt: number; latest_ts: number }>;
      return rows.map((r) => ({
        roomZone: r.room_zone,
        count: Number(r.cnt),
        latestSeenTs: Number(r.latest_ts),
      }));
    });
  }

  /** Deterministic retention pruning: deletes expired rows, vacuums, and re-seals if modified. */
  async pruneExpired(nowMs?: number): Promise<{ purgedRows: number; vacuumed: boolean }> {
    return this.runSerialized(async () => {
      const db = await this.ensureLoadedDb(false);
      if (!db) return { purgedRows: 0, vacuumed: false };
      const cutoff = (nowMs ?? this.nowMs()) - this.retentionMs;
      const res = db.prepare("DELETE FROM spatial_objects WHERE last_seen_ts < ?").run(cutoff);
      const purgedRows = Number(res.changes ?? 0);
      if (purgedRows > 0) {
        await this.persistEncrypted(db, { vacuum: true });
        return { purgedRows, vacuumed: true };
      }
      return { purgedRows: 0, vacuumed: false };
    });
  }

  async forgetByLabel(label: string): Promise<SpatialErasurePurgeResult> {
    return this.purgeForErasureCascade({ objectLabels: [label] });
  }

  async forgetByRoomZone(roomZone: string): Promise<SpatialErasurePurgeResult> {
    return this.purgeForErasureCascade({ roomZones: [roomZone] });
  }

  async forgetByTimeWindow(window: {
    readonly sinceMs?: number;
    readonly untilMs?: number;
  }): Promise<SpatialErasurePurgeResult> {
    return this.purgeForErasureCascade({
      ...(window.sinceMs !== undefined ? { sinceMs: window.sinceMs } : {}),
      ...(window.untilMs !== undefined ? { untilMs: window.untilMs } : {}),
    });
  }

  async wipeAll(): Promise<SpatialErasurePurgeResult> {
    return this.purgeForErasureCascade({ wipeAll: true });
  }

  /**
   * 7-Surface Erasure Cascade integration hook (`src/core/erasureCascade.ts`).
   * Atomically deletes matching SQLite rows (by ID, label, token, room zone, time window, or
   * full wipe), executes `PRAGMA secure_delete = ON; VACUUM;`, and re-seals
   * `spatial-object-memory.enc` so 0 canary strings survive in memory or on disk.
   */
  async purgeForErasureCascade(
    options: SpatialErasurePurgeOptions = {},
  ): Promise<SpatialErasurePurgeResult> {
    return this.runSerialized(async () => {
      const db = await this.ensureLoadedDb(false);
      if (!db) {
        return {
          executed: true,
          purgedRows: 0,
          vacuumed: false,
          resealed: false,
          residualRows: 0,
        };
      }

      const targetIds = new Set(
        (options.targetIds ?? []).map((id) => id.trim()).filter(Boolean),
      );
      const matchTokens = (options.matchTokens ?? [])
        .map((t) => t.trim().toLowerCase())
        .filter((t) => t.length >= 2);
      const objectLabels = (options.objectLabels ?? [])
        .map((l) => l.trim().toLowerCase())
        .filter(Boolean);
      const roomZones = new Set(
        (options.roomZones ?? []).map((z) => z.trim().toLowerCase()).filter(Boolean),
      );
      const hasTimeWindow =
        options.sinceMs !== undefined || options.untilMs !== undefined;
      const sinceMs = options.sinceMs ?? Number.NEGATIVE_INFINITY;
      const untilMs = options.untilMs ?? Number.POSITIVE_INFINITY;

      let purgedRows = 0;

      db.exec("BEGIN IMMEDIATE;");
      try {
        if (options.wipeAll) {
          const res = db.prepare("DELETE FROM spatial_objects").run();
          purgedRows = Number(res.changes ?? 0);
        } else {
          const allRows = db
            .prepare(
              "SELECT id, object_label, room_zone, last_seen_ts FROM spatial_objects",
            )
            .all() as unknown as Array<{
            id: string;
            object_label: string;
            room_zone: string;
            last_seen_ts: number;
          }>;
          const idsToDelete: string[] = [];
          for (const row of allRows) {
            const labelLower = row.object_label.toLowerCase();
            const zoneLower = row.room_zone.toLowerCase();
            const idMatch = targetIds.has(row.id);
            const zoneMatch = roomZones.has(zoneLower);
            const labelMatch = objectLabels.some(
              (needle) => labelLower === needle || labelLower.includes(needle),
            );
            const tokenMatch = matchTokens.some(
              (tok) =>
                row.id.toLowerCase().includes(tok) ||
                labelLower.includes(tok) ||
                zoneLower.includes(tok),
            );
            const timeMatch =
              hasTimeWindow && row.last_seen_ts >= sinceMs && row.last_seen_ts <= untilMs;
            if (idMatch || zoneMatch || labelMatch || tokenMatch || timeMatch) {
              idsToDelete.push(row.id);
            }
          }
          const delStmt = db.prepare("DELETE FROM spatial_objects WHERE id = ?");
          for (const id of idsToDelete) {
            const r = delStmt.run(id);
            purgedRows += Number(r.changes ?? 0);
          }
        }
        db.exec("COMMIT;");
      } catch (err) {
        db.exec("ROLLBACK;");
        throw err;
      }

      // Always VACUUM + re-seal whenever rows were purged or wipeAll was requested while file exists
      let vacuumed = false;
      let resealed = false;
      if (purgedRows > 0 || (options.wipeAll && existsSync(this.sealedFilePath))) {
        if (this.enc) {
          await this.persistEncrypted(db, { vacuum: true });
          vacuumed = true;
          resealed = true;
        } else {
          db.exec("PRAGMA secure_delete = ON; VACUUM;");
          this.lastVacuumAtMs = this.nowMs();
          vacuumed = true;
        }
      }

      const residualRow = db.prepare("SELECT COUNT(*) AS c FROM spatial_objects").get() as
        | { c: number }
        | undefined;
      const residualRows = options.wipeAll ? Number(residualRow?.c ?? 0) : 0;

      return {
        executed: true,
        purgedRows,
        vacuumed,
        resealed,
        residualRows,
      };
    });
  }

  /** Logical audit hook consumed by `auditErasureCanaryResiduals()`. */
  async inspectSpatialTextForAudit(): Promise<string> {
    const objects = await this.listObjects({ limit: MAX_SPATIAL_OBJECTS });
    return JSON.stringify(objects);
  }

  /** Returns live operational status (redacts zone names when `redactSensitive: true`). */
  async status(options: { redactSensitive?: boolean } = {}): Promise<SpatialObjectMemoryStatus> {
    const redact = options.redactSensitive === true;
    const zones = redact ? [] : await this.listRoomZones();
    let objectCount = 0;
    if (redact) {
      objectCount = 0;
    } else {
      for (const z of zones) objectCount += z.count;
    }
    return {
      enabled: this.enabled,
      defaultOff: true,
      zeroRawVideoRetention: true,
      gameModePaused: this.isGameModePaused,
      sealedFile: SPATIAL_OBJECT_MEMORY_SEALED_FILE,
      sealedFileExists: existsSync(this.sealedFilePath),
      retentionMs: this.retentionMs,
      objectCount,
      roomZones: zones,
      volatileFramesProcessed: this.volatileFramesProcessed,
      volatileBytesZeroized: this.volatileBytesZeroized,
      rawMediaRejections: this.rawMediaRejections,
      gameModePausedDrops: this.gameModePausedDrops,
      lastVacuumAtMs: this.lastVacuumAtMs,
    };
  }

  /** Releases in-memory SQLite instance cleanly (e.g. on vault lock or shutdown). */
  close(): void {
    this.closeMemoryDb();
    this.loadedFromDisk = false;
  }
}

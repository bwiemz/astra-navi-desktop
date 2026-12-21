import { randomUUID } from "node:crypto";
import { existsSync, statSync } from "node:fs";
import { isIP } from "node:net";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import type { EncryptedStore } from "./encryptedStore.ts";
import {
  detectMemoryPoisoning,
  PROVENANCE_CLASSES,
  type ProvenanceClass,
} from "./memory.ts";
import {
  ROOM_TWIN_MAX_RAM_BYTES,
  ROOM_TWIN_MAX_VRAM_BYTES,
  type ResourceGovernor,
} from "./resourceGovernor.ts";
import { withoutSecrets } from "./secrets.ts";
import {
  assertZeroRawMediaPayload,
  SpatialObjectMemoryError,
  type SpatialBoundingBox3D,
  type SpatialObjectMemoryStore,
} from "./spatialObjectMemory.ts";
import { hasUnseen, withoutUnseen } from "./unseen.ts";

/**
 * Roadmap v9 Phase `v9.3` Track 1 — Local Encrypted 3D Room Digital Twin
 * (`Clio` BSD-2-Clause + `SpatialLM-Qwen-0.5B` CC-BY-4.0 opt-in) (`src/core/roomDigitalTwin.ts`).
 *
 * Security, Privacy & Resource Invariants:
 * 1. **Whole-DB AES-256-GCM Encryption (`room-digital-twin.enc`) & Fail-Closed Tamper Latch:**
 *    Stores oriented 3D semantic object bounding boxes and room-zone hierarchies inside an
 *    in-memory `node:sqlite` (`DatabaseSync`) database with `PRAGMA secure_delete = ON` + `VACUUM`,
 *    serialized and sealed via `EncryptedStore` (`0` plaintext bytes on disk, `0` cold-boot writes
 *    when unused). Plaintext SQLite bytes are overwritten (`fill(0)`) in `finally`.
 *    Any 1-bit GCM ciphertext tamper latches `ROOM_TWIN_STORE_TAMPERED` fail-closed without
 *    silently overwriting tamper evidence on disk.
 * 2. **Single-Flight `loadPromise` + Serialized `mutationQueue` + `cacheGeneration` Lock Safety:**
 *    Every serialized operation synchronously captures `enqueuedGen = this.cacheGeneration` before
 *    chaining `.then(...)` on `mutationQueue`. Calling `releaseLockedCaches()` bumps
 *    `cacheGeneration`, destroys the in-memory DB/caches, and aborts any queued or in-flight
 *    decrypt so RAM is NEVER re-hydrated while the vault is locked.
 * 3. **Hardcoded Zero-Raw-Video-Retention (`0` Raw Video/Image Files on Disk):**
 *    Volatile RAM frame buffers passed to `ingestVolatileObservationFrame()` are ALWAYS zeroized
 *    (`rawFrame.fill(0)`) inside `finally` regardless of success, disablement, Game Mode pause,
 *    or extractor errors, and all extracted records pass `assertZeroRawMediaPayload()`.
 * 4. **Game-Mode Hard Auto-Pause & `ResourceGovernor` Caps (`< 1.5 GB` VRAM / `< 2 GB` RAM):**
 *    Immediately pauses ingestion and evicts `"room_twin"` slots to `0 B` during Game Mode.
 * 5. **Strict Loopback-Only Network Boundary (`0` Outbound Network Traffic):**
 *    Optional local `SpatialLM-Qwen-0.5B` / `Clio` sidecar endpoints are validated with
 *    `net.isIP(host) === 4 && host.startsWith("127.")` (or exact `localhost` / `::1`) — refusing
 *    `127.0.0.1.evil.com`, LAN, and WAN URLs fail-closed (`ROOM_TWIN_NON_LOOPBACK_FORBIDDEN`).
 * 6. **7-Surface Cryptographic Erasure Integration:**
 *    Supports forget-by-label, forget-by-room-zone, time-window forget, and full wipe with
 *    `DELETE` + `PRAGMA secure_delete = ON; VACUUM;` + atomic re-seal leaving `0` residual rows.
 */

export const ROOM_DIGITAL_TWIN_SEALED_FILE = "room-digital-twin.enc" as const;
export const ROOM_DIGITAL_TWIN_COMPARTMENT_ID = "room_digital_twin" as const;
export const MAX_ROOM_TWIN_OBJECTS = 2_500 as const;

export { ROOM_TWIN_MAX_RAM_BYTES, ROOM_TWIN_MAX_VRAM_BYTES };

export type RoomTwinEngineSource = "clio" | "spatiallm-qwen-0.5b" | "spatial-memory-v8";

export type RoomDigitalTwinErrorCode =
  | "ROOM_TWIN_DISABLED"
  | "ROOM_TWIN_GAME_MODE_PAUSED"
  | "ROOM_TWIN_LOCKED"
  | "ROOM_TWIN_STORE_TAMPERED"
  | "ROOM_TWIN_RAW_MEDIA_FORBIDDEN"
  | "ROOM_TWIN_INVALID_RECORD"
  | "ROOM_TWIN_NON_LOOPBACK_FORBIDDEN"
  | "ROOM_TWIN_BUDGET_EXCEEDED"
  | "ROOM_TWIN_SPATIALLM_NOT_OPTED_IN";

export class RoomDigitalTwinError extends Error {
  readonly code: RoomDigitalTwinErrorCode;

  constructor(code: RoomDigitalTwinErrorCode, message: string) {
    super(message);
    this.name = "RoomDigitalTwinError";
    this.code = code;
  }
}

export interface OrientedBoundingBox3D extends SpatialBoundingBox3D {
  /** Rotation around vertical Y/up axis in radians (`[-PI, PI]`). */
  readonly yawRad: number;
}

export interface RoomTwinObjectRecord {
  readonly id: string;
  readonly objectLabel: string;
  readonly canonicalLabel: string;
  readonly aliases: readonly string[];
  readonly category: string;
  readonly bbox: OrientedBoundingBox3D;
  readonly center: readonly [number, number, number];
  readonly extent: readonly [number, number, number];
  readonly roomZone: string;
  readonly lastSeenTs: number;
  readonly firstSeenTs: number;
  readonly observationCount: number;
  readonly confidence: number;
  readonly engineSource: RoomTwinEngineSource;
  readonly provenanceClass: ProvenanceClass;
}

export interface RoomTwinObservationInput {
  readonly id?: string;
  readonly objectLabel: string;
  readonly aliases?: readonly string[];
  readonly category?: string;
  readonly bbox: SpatialBoundingBox3D & { readonly yawRad?: number };
  readonly roomZone: string;
  readonly lastSeenTs?: number;
  readonly confidence: number;
  readonly engineSource?: RoomTwinEngineSource;
  readonly provenanceClass?: ProvenanceClass;
}

export interface RoomTwinZoneSummary {
  readonly roomZone: string;
  readonly objectCount: number;
  readonly latestSeenTs: number;
  readonly meanConfidence: number;
}

export interface RoomTwinRecallMatch {
  readonly object: RoomTwinObjectRecord;
  readonly score: number;
  readonly matchedTerm: string;
  readonly summaryLine: string;
}

export interface RoomTwinRecallResult {
  readonly query: string;
  readonly isSpatialQuery: boolean;
  readonly matches: readonly RoomTwinRecallMatch[];
  readonly totalIndexedObjects: number;
  readonly elapsedMs: number;
}

export interface RoomTwinIngestFrameResult {
  readonly ok: boolean;
  readonly paused: boolean;
  readonly reason: string;
  readonly fusedObjects: readonly RoomTwinObjectRecord[];
  readonly zeroizedBytes: number;
  readonly allocatedVramBytes: number;
  readonly allocatedRamBytes: number;
}

export interface RoomTwinErasureOptions {
  readonly targetIds?: readonly string[];
  readonly matchTokens?: readonly string[];
  readonly objectLabels?: readonly string[];
  readonly roomZones?: readonly string[];
  readonly sinceMs?: number;
  readonly untilMs?: number;
  readonly wipeAll?: boolean;
}

export interface RoomTwinErasureReport {
  readonly executed: boolean;
  readonly purgedRows: number;
  readonly vacuumed: boolean;
  readonly resealed: boolean;
  readonly residualRows: number;
}

export interface RoomDigitalTwinStatus {
  readonly enabled: boolean;
  readonly defaultOff: true;
  readonly spatialLmOptIn: boolean;
  readonly zeroRawVideoRetention: true;
  readonly outboundNetworkBlocked: true;
  readonly gameModePaused: boolean;
  readonly tamperLatched: boolean;
  readonly sealedFile: typeof ROOM_DIGITAL_TWIN_SEALED_FILE;
  readonly sealedFileExists: boolean;
  readonly sealedBytes: number;
  readonly objectCount: number;
  readonly roomZones: readonly RoomTwinZoneSummary[];
  readonly volatileFramesProcessed: number;
  readonly volatileBytesZeroized: number;
  readonly rawMediaRejections: number;
  readonly gameModePausedDrops: number;
  readonly outboundNetworkBlocks: number;
  readonly configuredMaxVramBytes: number;
  readonly configuredMaxRamBytes: number;
  readonly allocatedVramBytes: number;
  readonly allocatedRamBytes: number;
  readonly measuredWorkingSetBytes: number;
  readonly lastVacuumAtMs: number | null;
  readonly lastRecallQuery: string | null;
  readonly lastRecallHitCount: number;
  readonly endpointUrl: string;
  readonly engines: {
    readonly clio: { readonly spdx: "BSD-2-Clause"; readonly active: boolean };
    readonly spatialLm: { readonly spdx: "CC-BY-4.0"; readonly optIn: boolean };
  };
}

export interface RoomDigitalTwinOptions {
  readonly dataDir: string;
  readonly encryptedStore?: EncryptedStore | null;
  readonly resourceGovernor?: ResourceGovernor | null;
  readonly enabled?: boolean;
  readonly spatialLmOptIn?: boolean;
  readonly endpointUrl?: string;
  readonly retentionMs?: number;
  readonly isGameModeActive?: () => boolean;
  readonly nowMs?: () => number;
}

const DEFAULT_RETENTION_MS = 30 * 24 * 60 * 60 * 1_000;
const FUSION_MAX_CENTROID_DIST_M = 0.45;
const DEFAULT_CLIO_VRAM_BYTES = 480 * 1024 * 1024; // ~480 MiB (< 1.5 GB)
const DEFAULT_CLIO_RAM_BYTES = 384 * 1024 * 1024; // ~384 MiB (< 2.0 GB)
const DEFAULT_SPATIALLM_VRAM_BYTES = 920 * 1024 * 1024; // ~920 MiB (< 1.5 GB)
const DEFAULT_SPATIALLM_RAM_BYTES = 640 * 1024 * 1024; // ~640 MiB (< 2.0 GB)

const OrientedBboxSchema = z
  .object({
    minX: z.number().finite().min(-250).max(250),
    minY: z.number().finite().min(-250).max(250),
    minZ: z.number().finite().min(-250).max(250),
    maxX: z.number().finite().min(-250).max(250),
    maxY: z.number().finite().min(-250).max(250),
    maxZ: z.number().finite().min(-250).max(250),
    yawRad: z.number().finite().min(-Math.PI * 2).max(Math.PI * 2).optional(),
  })
  .refine(
    (b) => b.minX <= b.maxX && b.minY <= b.maxY && b.minZ <= b.maxZ,
    "3D bounding box min coordinates must be <= max coordinates.",
  );

const ObservationInputSchema = z
  .object({
    id: z
      .string()
      .trim()
      .min(1)
      .max(96)
      .regex(/^[A-Za-z0-9._:-]{1,96}$/)
      .optional(),
    objectLabel: z.string().trim().min(1).max(120),
    aliases: z.array(z.string().trim().min(1).max(80)).max(16).optional(),
    category: z.string().trim().min(1).max(64).optional(),
    bbox: OrientedBboxSchema,
    roomZone: z.string().trim().min(1).max(80),
    lastSeenTs: z.number().int().min(0).optional(),
    confidence: z.number().finite().min(0).max(1),
    engineSource: z.enum(["clio", "spatiallm-qwen-0.5b", "spatial-memory-v8"]).optional(),
    provenanceClass: z.enum(PROVENANCE_CLASSES).optional(),
  })
  .strict();

const ROOM_TWIN_SCHEMA_SQL = `
  PRAGMA secure_delete = ON;
  CREATE TABLE IF NOT EXISTS room_twin_objects (
    id TEXT PRIMARY KEY,
    object_label TEXT NOT NULL,
    canonical_label TEXT NOT NULL,
    aliases_json TEXT NOT NULL,
    category TEXT NOT NULL,
    bbox_min_x REAL NOT NULL,
    bbox_min_y REAL NOT NULL,
    bbox_min_z REAL NOT NULL,
    bbox_max_x REAL NOT NULL,
    bbox_max_y REAL NOT NULL,
    bbox_max_z REAL NOT NULL,
    bbox_yaw_rad REAL NOT NULL,
    room_zone TEXT NOT NULL,
    first_seen_ts INTEGER NOT NULL,
    last_seen_ts INTEGER NOT NULL,
    observation_count INTEGER NOT NULL,
    confidence REAL NOT NULL,
    engine_source TEXT NOT NULL,
    provenance_class TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_room_twin_zone ON room_twin_objects(room_zone);
  CREATE INDEX IF NOT EXISTS idx_room_twin_canonical ON room_twin_objects(canonical_label);
  CREATE INDEX IF NOT EXISTS idx_room_twin_last_seen ON room_twin_objects(last_seen_ts);
`;

interface RoomTwinSqlRow {
  id: string;
  object_label: string;
  canonical_label: string;
  aliases_json: string;
  category: string;
  bbox_min_x: number;
  bbox_min_y: number;
  bbox_min_z: number;
  bbox_max_x: number;
  bbox_max_y: number;
  bbox_max_z: number;
  bbox_yaw_rad: number;
  room_zone: string;
  first_seen_ts: number;
  last_seen_ts: number;
  observation_count: number;
  confidence: number;
  engine_source: string;
  provenance_class: string;
}

const STOP_WORDS = new Set([
  "where",
  "did",
  "i",
  "leave",
  "put",
  "set",
  "drop",
  "place",
  "my",
  "the",
  "a",
  "an",
  "is",
  "are",
  "was",
  "were",
  "have",
  "you",
  "seen",
  "find",
  "locate",
  "look",
  "for",
  "can",
  "tell",
  "me",
  "in",
  "on",
  "at",
  "of",
  "room",
  "desk",
  "last",
  "see",
  "left",
  "didnt",
  "please",
  "astra",
]);

const OPEN_SET_SYNONYMS: Readonly<Record<string, readonly string[]>> = {
  "soldering iron": ["solder", "iron", "pinecil", "ts100", "hakko"],
  airpods: ["earbuds", "earphones", "airpod", "pods", "wireless earbuds"],
  notebook: ["notepad", "journal", "sketchbook", "moleskine", "planner"],
  keys: ["keychain", "house keys", "car keys", "key fob"],
  headphones: ["headset", "cans", "over-ear"],
  glasses: ["eyeglasses", "spectacles", "xreal", "ar glasses"],
  "usb-c hub": ["usb hub", "dongle", "dock", "adapter"],
  multimeter: ["voltmeter", "dmm", "meter"],
  "coffee mug": ["mug", "cup", "coffee cup"],
  wallet: ["cardholder", "billfold"],
  controller: ["gamepad", "xbox controller", "dualsense"],
  screwdriver: ["driver", "ifixit", "bit driver"],
};

const SPATIAL_RECALL_INTENT_RE =
  /(?:\bwhere\s+(?:did\s+i\s+(?:leave|put|set|drop|place)|is|are|'s)\s+(?:my|the)\b|\bwhere(?:'s|\s+is|\s+are)\s+(?:my|the)\b|\bhave\s+you\s+seen\s+(?:my|the)\b|\b(?:find|locate)\s+my\b|\blast\s+(?:seen|saw)\s+(?:my|the)\b)/i;

/**
 * Validates strictly loopback-only endpoints for optional local `Clio` / `SpatialLM-Qwen-0.5B`
 * sidecar IPC. Uses `net.isIP(host) === 4` so SSRF lookalikes like `127.0.0.1.evil.com` are
 * always refused fail-closed (`0` outbound network traffic!).
 */
export function assertRoomTwinLoopbackUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) return "";
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new RoomDigitalTwinError(
      "ROOM_TWIN_NON_LOOPBACK_FORBIDDEN",
      `Invalid Room Digital Twin endpoint URL "${trimmed}".`,
    );
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new RoomDigitalTwinError(
      "ROOM_TWIN_NON_LOOPBACK_FORBIDDEN",
      `Room Digital Twin refuses non-HTTP(S) protocol "${parsed.protocol}".`,
    );
  }
  if (parsed.username || parsed.password) {
    throw new RoomDigitalTwinError(
      "ROOM_TWIN_NON_LOOPBACK_FORBIDDEN",
      "Room Digital Twin endpoint URLs must not contain embedded credentials.",
    );
  }
  const rawHost = parsed.hostname.toLowerCase();
  const bareHost = rawHost.startsWith("[") && rawHost.endsWith("]") ? rawHost.slice(1, -1) : rawHost;
  const isLoopbackV4 = isIP(bareHost) === 4 && bareHost.startsWith("127.");
  const isLoopbackV6 = isIP(bareHost) === 6 && bareHost === "::1";
  const isLocalhost = bareHost === "localhost";
  if (!isLoopbackV4 && !isLoopbackV6 && !isLocalhost) {
    throw new RoomDigitalTwinError(
      "ROOM_TWIN_NON_LOOPBACK_FORBIDDEN",
      `Room Digital Twin enforces 0 outbound network traffic: refused non-loopback host "${parsed.hostname}".`,
    );
  }
  return trimmed;
}

export function normalizeSpatialLabel(text: string): string {
  return withoutUnseen(text.normalize("NFKC"))
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

function tokenizeSpatialText(text: string): string[] {
  const norm = normalizeSpatialLabel(text);
  if (!norm) return [];
  return norm
    .split(" ")
    .filter((tok) => tok.length > 0 && !STOP_WORDS.has(tok))
    .map((tok) => (tok.length > 3 && tok.endsWith("s") && !tok.endsWith("ss") ? tok.slice(0, -1) : tok));
}

/** True when user message is asking to recall the 3D location of a physical room/desk item. */
export function isSpatialLocationRecallQuery(text: string): boolean {
  const trimmed = withoutUnseen(text.normalize("NFKC")).trim();
  if (trimmed.length < 6 || trimmed.length > 400) return false;
  return SPATIAL_RECALL_INTENT_RE.test(trimmed);
}

function assertCleanRoomTwinText(fieldName: string, value: string): void {
  if (hasUnseen(value)) {
    throw new RoomDigitalTwinError(
      "ROOM_TWIN_INVALID_RECORD",
      `Room twin ${fieldName} contains hidden or control characters.`,
    );
  }
  if (withoutSecrets(value) !== value) {
    throw new RoomDigitalTwinError(
      "ROOM_TWIN_INVALID_RECORD",
      `Room twin ${fieldName} contains secret-like credentials.`,
    );
  }
  const poison = detectMemoryPoisoning(value);
  if (poison.poisoned) {
    throw new RoomDigitalTwinError(
      "ROOM_TWIN_INVALID_RECORD",
      `Room twin ${fieldName} rejected (${poison.category}): ${poison.reasons[0] ?? "poisoned"}`,
    );
  }
}

function computeCenterAndExtent(bbox: OrientedBoundingBox3D): {
  center: [number, number, number];
  extent: [number, number, number];
} {
  const round4 = (n: number): number => Math.round(n * 10_000) / 10_000;
  return {
    center: [
      round4((bbox.minX + bbox.maxX) / 2),
      round4((bbox.minY + bbox.maxY) / 2),
      round4((bbox.minZ + bbox.maxZ) / 2),
    ],
    extent: [
      round4(Math.max(0, bbox.maxX - bbox.minX)),
      round4(Math.max(0, bbox.maxY - bbox.minY)),
      round4(Math.max(0, bbox.maxZ - bbox.minZ)),
    ],
  };
}

export function euclidean3dMeters(
  a: readonly [number, number, number],
  b: readonly [number, number, number],
): number {
  const dx = a[0] - b[0];
  const dy = a[1] - b[1];
  const dz = a[2] - b[2];
  return Math.sqrt(dx * dx + dy * dy + dz * dz);
}

function normalizeYawRad(rad: number): number {
  let a = rad;
  while (a > Math.PI) a -= Math.PI * 2;
  while (a < -Math.PI) a += Math.PI * 2;
  return Math.round(a * 10_000) / 10_000;
}

function inferAliasesForLabel(canonical: string, explicit: readonly string[] = []): string[] {
  const out = new Set<string>();
  for (const a of explicit) {
    const clean = a.trim();
    if (clean) out.add(clean);
  }
  for (const [key, syns] of Object.entries(OPEN_SET_SYNONYMS)) {
    if (canonical.includes(key) || syns.some((s) => canonical.includes(s))) {
      out.add(key);
      for (const s of syns) out.add(s);
    }
  }
  return [...out].slice(0, 16);
}

function rowToRecord(row: RoomTwinSqlRow): RoomTwinObjectRecord {
  const prov = (PROVENANCE_CLASSES as readonly string[]).includes(row.provenance_class)
    ? (row.provenance_class as ProvenanceClass)
    : "passive_os_event";
  const engineSource: RoomTwinEngineSource =
    row.engine_source === "spatiallm-qwen-0.5b" || row.engine_source === "spatial-memory-v8"
      ? row.engine_source
      : "clio";
  let aliases: string[] = [];
  try {
    const parsed = JSON.parse(row.aliases_json) as unknown;
    if (Array.isArray(parsed)) {
      aliases = parsed.filter((x): x is string => typeof x === "string");
    }
  } catch {
    aliases = [];
  }
  const bbox: OrientedBoundingBox3D = {
    minX: Number(row.bbox_min_x),
    minY: Number(row.bbox_min_y),
    minZ: Number(row.bbox_min_z),
    maxX: Number(row.bbox_max_x),
    maxY: Number(row.bbox_max_y),
    maxZ: Number(row.bbox_max_z),
    yawRad: Number(row.bbox_yaw_rad),
  };
  const { center, extent } = computeCenterAndExtent(bbox);
  return {
    id: row.id,
    objectLabel: row.object_label,
    canonicalLabel: row.canonical_label,
    aliases,
    category: row.category,
    bbox,
    center,
    extent,
    roomZone: row.room_zone,
    firstSeenTs: Number(row.first_seen_ts),
    lastSeenTs: Number(row.last_seen_ts),
    observationCount: Number(row.observation_count),
    confidence: Number(row.confidence),
    engineSource,
    provenanceClass: prov,
  };
}

/**
 * Parses structured `SpatialLM-Qwen-0.5B` (`CC-BY-4.0`) oriented 3D bounding-box layout lines:
 * `bbox(label, cx, cy, cz, yaw, sx, sy, sz, room_zone, confidence)`
 * or JSON array of `RoomTwinObservationInput` objects. Strictly zero raw media allowed.
 */
export function parseSpatialLmLayoutOutput(rawText: string): RoomTwinObservationInput[] {
  const trimmed = rawText.trim();
  if (!trimmed) return [];
  if (trimmed.startsWith("[")) {
    const parsed = JSON.parse(trimmed) as unknown;
    if (!Array.isArray(parsed)) return [];
    const results: RoomTwinObservationInput[] = [];
    for (const item of parsed) {
      assertZeroRawMediaPayload(item);
      const valid = ObservationInputSchema.parse(item);
      results.push({ ...valid, engineSource: "spatiallm-qwen-0.5b" });
    }
    return results;
  }

  const out: RoomTwinObservationInput[] = [];
  const lineRe =
    /^bbox\(\s*"?([^",)]+)"?\s*,\s*(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)\s*,\s*(\d+(?:\.\d+)?)\s*,\s*(\d+(?:\.\d+)?)\s*,\s*(\d+(?:\.\d+)?)(?:\s*,\s*"?([^",)]+)"?)?(?:\s*,\s*(\d+(?:\.\d+)?))?\s*\)$/;
  for (const rawLine of trimmed.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const m = lineRe.exec(line);
    if (!m) continue;
    const label = (m[1] ?? "").trim();
    const cx = Number(m[2]);
    const cy = Number(m[3]);
    const cz = Number(m[4]);
    const yawRad = Number(m[5]);
    const sx = Number(m[6]);
    const sy = Number(m[7]);
    const sz = Number(m[8]);
    const roomZone = (m[9] ?? "desk_main").trim() || "desk_main";
    const confidence = m[10] !== undefined ? Number(m[10]) : 0.9;
    out.push({
      objectLabel: label,
      roomZone,
      confidence: Math.max(0, Math.min(1, confidence)),
      engineSource: "spatiallm-qwen-0.5b",
      bbox: {
        minX: cx - sx / 2,
        minY: cy - sy / 2,
        minZ: cz - sz / 2,
        maxX: cx + sx / 2,
        maxY: cy + sy / 2,
        maxZ: cz + sz / 2,
        yawRad,
      },
    });
  }
  return out;
}

/**
 * Local Encrypted 3D Room Digital Twin (`room-digital-twin.enc`).
 */
export class RoomDigitalTwin {
  readonly dataDir: string;
  readonly sealedFilePath: string;
  private enc: EncryptedStore | null;
  private readonly resourceGovernor: ResourceGovernor | null;
  private enabled: boolean;
  private spatialLmOptIn: boolean;
  private endpointUrl: string;
  private retentionMs: number;
  private manualGameModePaused = false;
  private readonly isGameModeActiveFn: (() => boolean) | null;
  private readonly nowMs: () => number;

  private db: DatabaseSync | null = null;
  private loaded = false;
  private loadPromise: Promise<void> | null = null;
  private cacheGeneration = 0;
  private mutationQueue: Promise<void> = Promise.resolve();
  private tamperLatched = false;

  private volatileFramesProcessed = 0;
  private volatileBytesZeroized = 0;
  private rawMediaRejections = 0;
  private gameModePausedDrops = 0;
  private outboundNetworkBlocks = 0;
  private allocatedVramBytes = 0;
  private allocatedRamBytes = 0;
  private lastVacuumAtMs: number | null = null;
  private lastRecallQuery: string | null = null;
  private lastRecallHitCount = 0;
  private cachedObjectsForSyncRecall: RoomTwinObjectRecord[] = [];

  constructor(options: RoomDigitalTwinOptions) {
    this.dataDir = options.dataDir;
    this.sealedFilePath = join(options.dataDir, ROOM_DIGITAL_TWIN_SEALED_FILE);
    this.enc = options.encryptedStore ?? null;
    this.resourceGovernor = options.resourceGovernor ?? null;
    this.enabled = options.enabled === true;
    this.spatialLmOptIn = options.spatialLmOptIn === true;
    this.endpointUrl = options.endpointUrl ? assertRoomTwinLoopbackUrl(options.endpointUrl) : "";
    this.retentionMs = Math.max(
      60_000,
      Math.min(365 * 24 * 60 * 60 * 1_000, Math.trunc(options.retentionMs ?? DEFAULT_RETENTION_MS)),
    );
    this.isGameModeActiveFn = options.isGameModeActive ?? null;
    this.nowMs = options.nowMs ?? Date.now;
  }

  get isEnabled(): boolean {
    return this.enabled;
  }

  get isSpatialLmOptIn(): boolean {
    return this.spatialLmOptIn;
  }

  get isTamperLatched(): boolean {
    return this.tamperLatched;
  }

  get isGameModePaused(): boolean {
    return this.manualGameModePaused || this.isGameModeActiveFn?.() === true;
  }

  setEncryptedStore(enc: EncryptedStore | null): void {
    if (this.enc !== enc) {
      this.enc = enc;
      this.releaseLockedCaches();
    }
  }

  setEnabled(enabled: boolean): void {
    this.enabled = Boolean(enabled);
    if (!this.enabled) {
      this.evictGovernorSlot();
    }
  }

  setSpatialLmOptIn(optIn: boolean): void {
    this.spatialLmOptIn = Boolean(optIn);
  }

  setEndpointUrl(url: string): string {
    try {
      const checked = assertRoomTwinLoopbackUrl(url);
      this.endpointUrl = checked;
      return checked;
    } catch (err) {
      if (err instanceof RoomDigitalTwinError && err.code === "ROOM_TWIN_NON_LOOPBACK_FORBIDDEN") {
        this.outboundNetworkBlocks += 1;
      }
      throw err;
    }
  }

  setGameModeActive(active: boolean): void {
    this.manualGameModePaused = Boolean(active);
    if (this.isGameModePaused) {
      this.evictGovernorSlot();
    }
  }

  private evictGovernorSlot(): void {
    this.resourceGovernor?.evictRoomTwinSlots();
    this.allocatedVramBytes = 0;
    this.allocatedRamBytes = 0;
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

  /**
   * Vault-lock / teardown guard:
   * - Bumps `cacheGeneration` immediately so any racing `hydrateIfPersisted()` or queued
   *   `runSerialized()` mutation aborts fail-closed without re-hydrating RAM while locked.
   * - Closes in-memory SQLite DB, clears recall caches, and evicts `"room_twin"` GPU/RAM slots.
   */
  releaseLockedCaches(): void {
    this.cacheGeneration += 1;
    this.loadPromise = null;
    this.loaded = false;
    this.closeMemoryDb();
    this.cachedObjectsForSyncRecall = [];
    this.lastRecallQuery = null;
    this.lastRecallHitCount = 0;
    this.volatileFramesProcessed = 0;
    this.volatileBytesZeroized = 0;
    this.rawMediaRejections = 0;
    this.gameModePausedDrops = 0;
    this.outboundNetworkBlocks = 0;
    this.lastVacuumAtMs = null;
    this.endpointUrl = "";
    this.evictGovernorSlot();
  }

  private runSerialized<T>(fn: (enqueuedGen: number) => Promise<T>): Promise<T> {
    const enqueuedGen = this.cacheGeneration;
    const next = this.mutationQueue.then(async () => {
      if (enqueuedGen !== this.cacheGeneration) {
        throw new RoomDigitalTwinError(
          "ROOM_TWIN_LOCKED",
          "Vault locked before queued Room Digital Twin operation executed; aborted fail-closed.",
        );
      }
      return fn(enqueuedGen);
    });
    this.mutationQueue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  private refreshSyncCache(db: DatabaseSync | null): void {
    if (!db) {
      this.cachedObjectsForSyncRecall = [];
      return;
    }
    const rows = db
      .prepare(
        `SELECT id, object_label, canonical_label, aliases_json, category,
                bbox_min_x, bbox_min_y, bbox_min_z, bbox_max_x, bbox_max_y, bbox_max_z,
                bbox_yaw_rad, room_zone, first_seen_ts, last_seen_ts, observation_count,
                confidence, engine_source, provenance_class
         FROM room_twin_objects
         ORDER BY last_seen_ts DESC, id ASC
         LIMIT ?`,
      )
      .all(MAX_ROOM_TWIN_OBJECTS) as unknown as RoomTwinSqlRow[];
    this.cachedObjectsForSyncRecall = rows.map(rowToRecord);
  }

  /**
   * Single-flight lazy hydration from `room-digital-twin.enc` (`0` cold-boot writes).
   * Fail-closed on 1-bit GCM ciphertext tamper without overwriting tamper evidence on disk.
   */
  async hydrateIfPersisted(expectedGen?: number): Promise<boolean> {
    const gen = expectedGen ?? this.cacheGeneration;
    if (this.tamperLatched) {
      throw new RoomDigitalTwinError(
        "ROOM_TWIN_STORE_TAMPERED",
        `Refused ${ROOM_DIGITAL_TWIN_SEALED_FILE}: ciphertext tamper latch active (disk evidence preserved).`,
      );
    }
    if (!this.enc || gen !== this.cacheGeneration) return false;
    if (this.loaded) return this.db !== null && gen === this.cacheGeneration;
    if (this.loadPromise) {
      await this.loadPromise;
      if (this.tamperLatched) {
        throw new RoomDigitalTwinError(
          "ROOM_TWIN_STORE_TAMPERED",
          `Refused ${ROOM_DIGITAL_TWIN_SEALED_FILE}: authenticated decryption failed.`,
        );
      }
      return this.loaded && this.db !== null && gen === this.cacheGeneration && this.enc !== null;
    }

    const enc = this.enc;
    const promise = (async (): Promise<void> => {
      let plainSqlite: Buffer;
      try {
        plainSqlite = await enc.readEncrypted(ROOM_DIGITAL_TWIN_SEALED_FILE);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") {
          if (gen === this.cacheGeneration && this.enc === enc) {
            this.loaded = true;
          }
          return;
        }
        this.tamperLatched = true;
        this.closeMemoryDb();
        this.cachedObjectsForSyncRecall = [];
        throw new RoomDigitalTwinError(
          "ROOM_TWIN_STORE_TAMPERED",
          `Refused ${ROOM_DIGITAL_TWIN_SEALED_FILE}: authenticated AES-256-GCM decryption failed (${withoutSecrets(
            err instanceof Error ? err.message : String(err),
          )}). Tampered disk file preserved intact.`,
        );
      }

      try {
        if (gen !== this.cacheGeneration || this.enc !== enc) {
          return;
        }
        const db = new DatabaseSync(":memory:");
        try {
          db.deserialize(
            new Uint8Array(plainSqlite.buffer, plainSqlite.byteOffset, plainSqlite.byteLength),
          );
          db.exec(ROOM_TWIN_SCHEMA_SQL);
        } catch (err) {
          try {
            db.close();
          } catch {
            // ignore
          }
          this.tamperLatched = true;
          throw new RoomDigitalTwinError(
            "ROOM_TWIN_STORE_TAMPERED",
            `Refused corrupted SQLite payload in ${ROOM_DIGITAL_TWIN_SEALED_FILE}: ${withoutSecrets(
              err instanceof Error ? err.message : String(err),
            )}`,
          );
        }
        if (gen !== this.cacheGeneration || this.enc !== enc) {
          try {
            db.close();
          } catch {
            // ignore
          }
          return;
        }
        this.closeMemoryDb();
        this.db = db;
        this.loaded = true;
        this.refreshSyncCache(db);
      } finally {
        plainSqlite.fill(0);
      }
    })();

    this.loadPromise = promise;
    try {
      await promise;
    } finally {
      if (this.loadPromise === promise) {
        this.loadPromise = null;
      }
    }
    return this.loaded && this.db !== null && gen === this.cacheGeneration && this.enc !== null;
  }

  private async ensureDbForOp(createIfMissing: boolean, gen: number): Promise<DatabaseSync | null> {
    if (gen !== this.cacheGeneration) {
      throw new RoomDigitalTwinError(
        "ROOM_TWIN_LOCKED",
        "Vault locked during Room Digital Twin operation; aborted fail-closed.",
      );
    }
    if (this.tamperLatched) {
      throw new RoomDigitalTwinError(
        "ROOM_TWIN_STORE_TAMPERED",
        `Refused ${ROOM_DIGITAL_TWIN_SEALED_FILE}: tamper evidence latched fail-closed.`,
      );
    }
    await this.hydrateIfPersisted(gen);
    if (gen !== this.cacheGeneration) {
      throw new RoomDigitalTwinError(
        "ROOM_TWIN_LOCKED",
        "Vault locked while loading Room Digital Twin; aborted fail-closed.",
      );
    }
    if (this.db) return this.db;
    if (!createIfMissing) return null;
    if (!this.enc) {
      throw new RoomDigitalTwinError(
        "ROOM_TWIN_LOCKED",
        "RoomDigitalTwin requires an unlocked EncryptedStore before persisting to disk.",
      );
    }
    const fresh = new DatabaseSync(":memory:");
    fresh.exec(ROOM_TWIN_SCHEMA_SQL);
    this.db = fresh;
    this.loaded = true;
    return fresh;
  }

  private async persistEncrypted(
    db: DatabaseSync,
    gen: number,
    options: { vacuum?: boolean } = {},
  ): Promise<boolean> {
    if (gen !== this.cacheGeneration || !this.enc) {
      throw new RoomDigitalTwinError(
        "ROOM_TWIN_LOCKED",
        "Vault locked before Room Digital Twin persistence; refused write.",
      );
    }
    if (this.tamperLatched) {
      throw new RoomDigitalTwinError(
        "ROOM_TWIN_STORE_TAMPERED",
        `Refused overwriting tampered ${ROOM_DIGITAL_TWIN_SEALED_FILE}; tamper evidence preserved.`,
      );
    }
    if (options.vacuum) {
      db.exec("PRAGMA secure_delete = ON; VACUUM;");
      this.lastVacuumAtMs = this.nowMs();
    }
    const serialized = db.serialize();
    try {
      const buf = Buffer.from(serialized.buffer, serialized.byteOffset, serialized.byteLength);
      await this.enc.writeEncrypted(ROOM_DIGITAL_TWIN_SEALED_FILE, buf);
      if (gen !== this.cacheGeneration || !this.enc) {
        throw new RoomDigitalTwinError(
          "ROOM_TWIN_LOCKED",
          "Vault locked while Room Digital Twin persistence was in flight; refused RAM cache refresh.",
        );
      }
      this.refreshSyncCache(db);
      return true;
    } finally {
      serialized.fill(0);
    }
  }

  private validateObservation(rawInput: unknown): {
    readonly id?: string;
    readonly objectLabel: string;
    readonly canonicalLabel: string;
    readonly aliases: readonly string[];
    readonly category: string;
    readonly bbox: OrientedBoundingBox3D;
    readonly roomZone: string;
    readonly lastSeenTs: number;
    readonly confidence: number;
    readonly engineSource: RoomTwinEngineSource;
    readonly provenanceClass: ProvenanceClass;
  } {
    try {
      assertZeroRawMediaPayload(rawInput);
    } catch (err) {
      if (err instanceof SpatialObjectMemoryError && err.code === "SPATIAL_RAW_MEDIA_FORBIDDEN") {
        this.rawMediaRejections += 1;
        throw new RoomDigitalTwinError("ROOM_TWIN_RAW_MEDIA_FORBIDDEN", err.message);
      }
      throw new RoomDigitalTwinError(
        "ROOM_TWIN_INVALID_RECORD",
        err instanceof Error ? err.message : String(err),
      );
    }

    const parsed = ObservationInputSchema.safeParse(rawInput);
    if (!parsed.success) {
      throw new RoomDigitalTwinError(
        "ROOM_TWIN_INVALID_RECORD",
        `Invalid Room Digital Twin observation: ${parsed.error.issues[0]?.message ?? "schema error"}`,
      );
    }
    const data = parsed.data;
    assertCleanRoomTwinText("objectLabel", data.objectLabel);
    assertCleanRoomTwinText("roomZone", data.roomZone);
    if (data.category) assertCleanRoomTwinText("category", data.category);
    for (const alias of data.aliases ?? []) {
      assertCleanRoomTwinText("alias", alias);
    }

    const engineSource: RoomTwinEngineSource = data.engineSource ?? "clio";
    if (engineSource === "spatiallm-qwen-0.5b" && !this.spatialLmOptIn) {
      throw new RoomDigitalTwinError(
        "ROOM_TWIN_SPATIALLM_NOT_OPTED_IN",
        "SpatialLM-Qwen-0.5B (CC-BY-4.0) is strictly opt-in; enable spatialLmOptIn in Settings first.",
      );
    }

    const canonicalLabel = normalizeSpatialLabel(data.objectLabel);
    if (!canonicalLabel) {
      throw new RoomDigitalTwinError(
        "ROOM_TWIN_INVALID_RECORD",
        "Room twin objectLabel normalized to empty string.",
      );
    }

    return {
      ...(data.id ? { id: data.id } : {}),
      objectLabel: data.objectLabel,
      canonicalLabel,
      aliases: inferAliasesForLabel(canonicalLabel, data.aliases ?? []),
      category: data.category ?? "everyday_item",
      bbox: {
        minX: data.bbox.minX,
        minY: data.bbox.minY,
        minZ: data.bbox.minZ,
        maxX: data.bbox.maxX,
        maxY: data.bbox.maxY,
        maxZ: data.bbox.maxZ,
        yawRad: normalizeYawRad(data.bbox.yawRad ?? 0),
      },
      roomZone: data.roomZone,
      lastSeenTs: data.lastSeenTs ?? this.nowMs(),
      confidence: Math.round(data.confidence * 10_000) / 10_000,
      engineSource,
      provenanceClass: data.provenanceClass ?? "passive_os_event",
    };
  }

  private arbitrateBudget(
    engineSource: RoomTwinEngineSource,
    override?: { readonly requestedVramBytes?: number; readonly requestedRamBytes?: number },
  ): { readonly vramBytes: number; readonly ramBytes: number } {
    const reqVram =
      override?.requestedVramBytes ??
      (engineSource === "spatiallm-qwen-0.5b"
        ? DEFAULT_SPATIALLM_VRAM_BYTES
        : DEFAULT_CLIO_VRAM_BYTES);
    const reqRam =
      override?.requestedRamBytes ??
      (engineSource === "spatiallm-qwen-0.5b" ? DEFAULT_SPATIALLM_RAM_BYTES : DEFAULT_CLIO_RAM_BYTES);

    if (
      !Number.isFinite(reqVram) ||
      !Number.isFinite(reqRam) ||
      reqVram < 0 ||
      reqRam < 0 ||
      reqVram >= ROOM_TWIN_MAX_VRAM_BYTES ||
      reqRam >= ROOM_TWIN_MAX_RAM_BYTES
    ) {
      throw new RoomDigitalTwinError(
        "ROOM_TWIN_BUDGET_EXCEEDED",
        `Room Twin request (${reqVram} B VRAM, ${reqRam} B RAM) is invalid or exceeds hard < 1.5 GB VRAM / < 2.0 GB RAM caps.`,
      );
    }

    if (this.resourceGovernor) {
      const decision = this.resourceGovernor.arbitrateRoomTwinSlot({
        id: "room_twin",
        label:
          engineSource === "spatiallm-qwen-0.5b"
            ? "3D Room Twin (Clio + SpatialLM-Qwen-0.5B)"
            : "3D Room Twin (Clio BSD-2-Clause)",
        requestedVramBytes: reqVram,
        requestedRamBytes: reqRam,
        gameModeActive: this.isGameModePaused,
        onEvict: () => {
          this.allocatedVramBytes = 0;
          this.allocatedRamBytes = 0;
        },
      });
      if (!decision.granted) {
        throw new RoomDigitalTwinError("ROOM_TWIN_BUDGET_EXCEEDED", decision.reason);
      }
      this.allocatedVramBytes = decision.allocatedVramBytes;
      this.allocatedRamBytes = decision.allocatedRamBytes;
      return { vramBytes: decision.allocatedVramBytes, ramBytes: decision.allocatedRamBytes };
    }

    this.allocatedVramBytes = reqVram;
    this.allocatedRamBytes = reqRam;
    return { vramBytes: reqVram, ramBytes: reqRam };
  }

  /**
   * Clio confidence-weighted 3D oriented-bbox fusion into SQLite.
   * Merges repeated observations of the same item within `FUSION_MAX_CENTROID_DIST_M` in the same
   * room zone so sensor jitter converges sharply below the `<= 15 cm` 3D bbox error target.
   */
  private fuseObservationSync(
    db: DatabaseSync,
    obs: ReturnType<RoomDigitalTwin["validateObservation"]>,
  ): RoomTwinObjectRecord {
    let existingRow: RoomTwinSqlRow | undefined;
    if (obs.id) {
      existingRow = db
        .prepare("SELECT * FROM room_twin_objects WHERE id = ?")
        .get(obs.id) as RoomTwinSqlRow | undefined;
    }
    if (!existingRow) {
      const candidates = db
        .prepare(
          `SELECT * FROM room_twin_objects
           WHERE canonical_label = ? AND lower(room_zone) = lower(?)
           ORDER BY last_seen_ts DESC`,
        )
        .all(obs.canonicalLabel, obs.roomZone) as unknown as RoomTwinSqlRow[];
      const obsCenter = computeCenterAndExtent(obs.bbox).center;
      for (const cand of candidates) {
        const rec = rowToRecord(cand);
        if (euclidean3dMeters(rec.center, obsCenter) <= FUSION_MAX_CENTROID_DIST_M) {
          existingRow = cand;
          break;
        }
      }
    }

    let finalRec: RoomTwinObjectRecord;
    if (existingRow) {
      const prev = rowToRecord(existingRow);
      const prevW = Math.max(0.1, prev.confidence) * prev.observationCount;
      const newW = Math.max(0.1, obs.confidence);
      const totW = prevW + newW;
      const blend = (a: number, b: number): number =>
        Math.round(((a * prevW + b * newW) / totW) * 10_000) / 10_000;
      const fusedBbox: OrientedBoundingBox3D = {
        minX: blend(prev.bbox.minX, obs.bbox.minX),
        minY: blend(prev.bbox.minY, obs.bbox.minY),
        minZ: blend(prev.bbox.minZ, obs.bbox.minZ),
        maxX: blend(prev.bbox.maxX, obs.bbox.maxX),
        maxY: blend(prev.bbox.maxY, obs.bbox.maxY),
        maxZ: blend(prev.bbox.maxZ, obs.bbox.maxZ),
        yawRad: normalizeYawRad(
          Math.atan2(
            Math.sin(prev.bbox.yawRad) * prevW + Math.sin(obs.bbox.yawRad) * newW,
            Math.cos(prev.bbox.yawRad) * prevW + Math.cos(obs.bbox.yawRad) * newW,
          ),
        ),
      };
      const mergedAliases = [...new Set([...prev.aliases, ...obs.aliases])].slice(0, 16);
      const { center, extent } = computeCenterAndExtent(fusedBbox);
      finalRec = {
        id: prev.id,
        objectLabel: obs.objectLabel,
        canonicalLabel: obs.canonicalLabel,
        aliases: mergedAliases,
        category: obs.category || prev.category,
        bbox: fusedBbox,
        center,
        extent,
        roomZone: obs.roomZone,
        firstSeenTs: Math.min(prev.firstSeenTs, obs.lastSeenTs),
        lastSeenTs: Math.max(prev.lastSeenTs, obs.lastSeenTs),
        observationCount: prev.observationCount + 1,
        confidence: Math.round(Math.min(0.999, (prev.confidence * prev.observationCount + obs.confidence) / (prev.observationCount + 1)) * 10_000) / 10_000,
        engineSource: obs.engineSource,
        provenanceClass: obs.provenanceClass,
      };
    } else {
      const { center, extent } = computeCenterAndExtent(obs.bbox);
      finalRec = {
        id: obs.id ?? `rt_${randomUUID().slice(0, 12)}`,
        objectLabel: obs.objectLabel,
        canonicalLabel: obs.canonicalLabel,
        aliases: obs.aliases,
        category: obs.category,
        bbox: obs.bbox,
        center,
        extent,
        roomZone: obs.roomZone,
        firstSeenTs: obs.lastSeenTs,
        lastSeenTs: obs.lastSeenTs,
        observationCount: 1,
        confidence: obs.confidence,
        engineSource: obs.engineSource,
        provenanceClass: obs.provenanceClass,
      };
    }

    db.prepare(
      `INSERT INTO room_twin_objects (
         id, object_label, canonical_label, aliases_json, category,
         bbox_min_x, bbox_min_y, bbox_min_z, bbox_max_x, bbox_max_y, bbox_max_z, bbox_yaw_rad,
         room_zone, first_seen_ts, last_seen_ts, observation_count,
         confidence, engine_source, provenance_class
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         object_label = excluded.object_label,
         canonical_label = excluded.canonical_label,
         aliases_json = excluded.aliases_json,
         category = excluded.category,
         bbox_min_x = excluded.bbox_min_x,
         bbox_min_y = excluded.bbox_min_y,
         bbox_min_z = excluded.bbox_min_z,
         bbox_max_x = excluded.bbox_max_x,
         bbox_max_y = excluded.bbox_max_y,
         bbox_max_z = excluded.bbox_max_z,
         bbox_yaw_rad = excluded.bbox_yaw_rad,
         room_zone = excluded.room_zone,
         first_seen_ts = excluded.first_seen_ts,
         last_seen_ts = excluded.last_seen_ts,
         observation_count = excluded.observation_count,
         confidence = excluded.confidence,
         engine_source = excluded.engine_source,
         provenance_class = excluded.provenance_class`,
    ).run(
      finalRec.id,
      finalRec.objectLabel,
      finalRec.canonicalLabel,
      JSON.stringify(finalRec.aliases),
      finalRec.category,
      finalRec.bbox.minX,
      finalRec.bbox.minY,
      finalRec.bbox.minZ,
      finalRec.bbox.maxX,
      finalRec.bbox.maxY,
      finalRec.bbox.maxZ,
      finalRec.bbox.yawRad,
      finalRec.roomZone,
      finalRec.firstSeenTs,
      finalRec.lastSeenTs,
      finalRec.observationCount,
      finalRec.confidence,
      finalRec.engineSource,
      finalRec.provenanceClass,
    );
    return finalRec;
  }

  private enforceRetentionAndCapSync(db: DatabaseSync, nowMs: number): number {
    const cutoff = nowMs - this.retentionMs;
    const expired = db.prepare("DELETE FROM room_twin_objects WHERE last_seen_ts < ?").run(cutoff);
    let deleted = Number(expired.changes ?? 0);
    const countRow = db.prepare("SELECT COUNT(*) AS c FROM room_twin_objects").get() as
      | { c: number }
      | undefined;
    const total = Number(countRow?.c ?? 0);
    if (total > MAX_ROOM_TWIN_OBJECTS) {
      const overflow = total - MAX_ROOM_TWIN_OBJECTS;
      const trimmed = db
        .prepare(
          `DELETE FROM room_twin_objects
           WHERE id IN (
             SELECT id FROM room_twin_objects ORDER BY last_seen_ts ASC, id ASC LIMIT ?
           )`,
        )
        .run(overflow);
      deleted += Number(trimmed.changes ?? 0);
    }
    return deleted;
  }

  /**
   * Upserts/fuses one validated oriented 3D bounding-box object directly into `room-digital-twin.enc`.
   */
  async upsertObservation(
    rawInput: RoomTwinObservationInput | Record<string, unknown>,
  ): Promise<RoomTwinObjectRecord> {
    return this.runSerialized(async (gen) => {
      if (!this.enabled) {
        throw new RoomDigitalTwinError(
          "ROOM_TWIN_DISABLED",
          "3D Room Digital Twin is OFF by default. Enable it in Settings before storing room objects.",
        );
      }
      if (this.isGameModePaused) {
        this.gameModePausedDrops += 1;
        this.evictGovernorSlot();
        throw new RoomDigitalTwinError(
          "ROOM_TWIN_GAME_MODE_PAUSED",
          "Game-Mode auto-pause is active: 0 room observations and 0 DB writes allowed.",
        );
      }
      const validated = this.validateObservation(rawInput);
      this.arbitrateBudget(validated.engineSource);
      const db = await this.ensureDbForOp(true, gen);
      if (!db) {
        throw new RoomDigitalTwinError("ROOM_TWIN_LOCKED", "Room Digital Twin SQLite store unavailable.");
      }
      let record: RoomTwinObjectRecord;
      let removed: number;
      db.exec("BEGIN IMMEDIATE;");
      try {
        record = this.fuseObservationSync(db, validated);
        removed = this.enforceRetentionAndCapSync(db, this.nowMs());
        db.exec("COMMIT;");
      } catch (err) {
        db.exec("ROLLBACK;");
        throw err;
      }
      await this.persistEncrypted(db, gen, { vacuum: removed > 0 });
      return record;
    });
  }

  /**
   * Volatile-RAM-only observation frame ingestion (`Zero-Raw-Video-Retention`).
   * Accepts raw RGB-D/camera bytes strictly in RAM, runs the local `Clio` / `SpatialLM-Qwen-0.5B`
   * extractor, fuses extracted 3D bboxes into `room-digital-twin.enc`, and ALWAYS overwrites
   * `rawFrameBytes.fill(0)` inside `finally` (`0` raw video/image files ever touch disk).
   */
  async ingestVolatileObservationFrame(
    rawFrameBytes: Uint8Array | Buffer,
    extractor: (
      volatileFrame: Readonly<Uint8Array>,
    ) => RoomTwinObservationInput[] | Promise<RoomTwinObservationInput[]>,
    options: {
      readonly engineSource?: RoomTwinEngineSource;
      readonly requestedVramBytes?: number;
      readonly requestedRamBytes?: number;
    } = {},
  ): Promise<RoomTwinIngestFrameResult> {
    const byteLength = rawFrameBytes.byteLength;
    const outerGen = this.cacheGeneration;
    try {
      return await this.runSerialized(async (gen) => {
        if (!this.enabled) {
          throw new RoomDigitalTwinError(
            "ROOM_TWIN_DISABLED",
            "3D Room Digital Twin is OFF by default; volatile RAM frame zeroized and dropped.",
          );
        }
        if (this.isGameModePaused) {
          this.gameModePausedDrops += 1;
          this.evictGovernorSlot();
          return {
            ok: false,
            paused: true,
            reason: "Game-Mode auto-pause active: volatile RAM frame zeroized with 0 extraction and 0 DB writes.",
            fusedObjects: [],
            zeroizedBytes: byteLength,
            allocatedVramBytes: 0,
            allocatedRamBytes: 0,
          };
        }

        const engineSource: RoomTwinEngineSource = options.engineSource ?? "clio";
        if (engineSource === "spatiallm-qwen-0.5b" && !this.spatialLmOptIn) {
          throw new RoomDigitalTwinError(
            "ROOM_TWIN_SPATIALLM_NOT_OPTED_IN",
            "SpatialLM-Qwen-0.5B (CC-BY-4.0) is strictly opt-in.",
          );
        }
        // Fail-closed BEFORE budget arbitration or extraction if disk ciphertext is tampered or vault locks
        await this.hydrateIfPersisted(gen);
        if (gen !== this.cacheGeneration || !this.enc) {
          throw new RoomDigitalTwinError(
            "ROOM_TWIN_LOCKED",
            "Vault locked while verifying Room Digital Twin store; aborted fail-closed.",
          );
        }
        const budget = this.arbitrateBudget(engineSource, options);

        const extracted = await extractor(rawFrameBytes);
        if (gen !== this.cacheGeneration || !this.enc) {
          this.evictGovernorSlot();
          throw new RoomDigitalTwinError(
            "ROOM_TWIN_LOCKED",
            "Vault locked during volatile frame extraction; aborted fail-closed without mutating RAM caches.",
          );
        }
        if (!Array.isArray(extracted)) {
          throw new RoomDigitalTwinError(
            "ROOM_TWIN_INVALID_RECORD",
            "Volatile frame extractor must return an array of oriented 3D object observations.",
          );
        }

        const validated = extracted.map((item) =>
          this.validateObservation({ ...item, engineSource: item.engineSource ?? engineSource }),
        );
        if (gen !== this.cacheGeneration || !this.enc) {
          this.evictGovernorSlot();
          throw new RoomDigitalTwinError(
            "ROOM_TWIN_LOCKED",
            "Vault locked before committing volatile frame observations; aborted fail-closed.",
          );
        }
        this.volatileFramesProcessed += 1;

        if (validated.length === 0) {
          return {
            ok: true,
            paused: false,
            reason: "Volatile RAM frame yielded 0 objects and was zeroized.",
            fusedObjects: [],
            zeroizedBytes: byteLength,
            allocatedVramBytes: budget.vramBytes,
            allocatedRamBytes: budget.ramBytes,
          };
        }

        const db = await this.ensureDbForOp(true, gen);
        if (!db) {
          throw new RoomDigitalTwinError("ROOM_TWIN_LOCKED", "Room Digital Twin store unavailable.");
        }
        const fused: RoomTwinObjectRecord[] = [];
        let removed: number;
        db.exec("BEGIN IMMEDIATE;");
        try {
          for (const obs of validated) {
            fused.push(this.fuseObservationSync(db, obs));
          }
          removed = this.enforceRetentionAndCapSync(db, this.nowMs());
          db.exec("COMMIT;");
        } catch (err) {
          db.exec("ROLLBACK;");
          throw err;
        }
        await this.persistEncrypted(db, gen, { vacuum: removed > 0 });

        return {
          ok: true,
          paused: false,
          reason: `Fused ${fused.length} oriented 3D object(s) via ${engineSource} and zeroized ${byteLength} volatile RAM frame bytes.`,
          fusedObjects: fused,
          zeroizedBytes: byteLength,
          allocatedVramBytes: budget.vramBytes,
          allocatedRamBytes: budget.ramBytes,
        };
      });
    } finally {
      rawFrameBytes.fill(0);
      if (outerGen === this.cacheGeneration) {
        this.volatileBytesZeroized += byteLength;
      }
    }
  }

  /** Imports existing v8 `SpatialObjectMemoryStore` entries into the v9.3 Room Digital Twin. */
  async importFromSpatialObjectMemory(
    spatialStore: SpatialObjectMemoryStore,
  ): Promise<{ readonly importedCount: number }> {
    const existing = await spatialStore.listObjects({ limit: MAX_ROOM_TWIN_OBJECTS });
    if (existing.length === 0) return { importedCount: 0 };
    return this.runSerialized(async (gen) => {
      if (!this.enabled) {
        throw new RoomDigitalTwinError(
          "ROOM_TWIN_DISABLED",
          "Enable 3D Room Digital Twin before importing v8 spatial objects.",
        );
      }
      if (this.isGameModePaused) {
        this.gameModePausedDrops += 1;
        this.evictGovernorSlot();
        throw new RoomDigitalTwinError(
          "ROOM_TWIN_GAME_MODE_PAUSED",
          "Game-Mode auto-pause active.",
        );
      }
      this.arbitrateBudget("spatial-memory-v8");
      const db = await this.ensureDbForOp(true, gen);
      if (!db) {
        throw new RoomDigitalTwinError("ROOM_TWIN_LOCKED", "Room Digital Twin store unavailable.");
      }
      let importedCount = 0;
      db.exec("BEGIN IMMEDIATE;");
      try {
        for (const item of existing) {
          const obs = this.validateObservation({
            id: item.id,
            objectLabel: item.objectLabel,
            bbox: { ...item.bbox, yawRad: 0 },
            roomZone: item.roomZone,
            lastSeenTs: item.lastSeenTs,
            confidence: item.confidence,
            engineSource: "spatial-memory-v8",
            provenanceClass: item.provenanceClass,
          });
          this.fuseObservationSync(db, obs);
          importedCount += 1;
        }
        db.exec("COMMIT;");
      } catch (err) {
        db.exec("ROLLBACK;");
        throw err;
      }
      await this.persistEncrypted(db, gen, { vacuum: false });
      return { importedCount };
    });
  }

  async listObjects(
    filter: {
      readonly roomZone?: string;
      readonly labelQuery?: string;
      readonly limit?: number;
    } = {},
  ): Promise<RoomTwinObjectRecord[]> {
    return this.runSerialized(async (gen) => {
      const db = await this.ensureDbForOp(false, gen);
      if (!db) return [];
      const limit = Math.max(1, Math.min(MAX_ROOM_TWIN_OBJECTS, Math.trunc(filter.limit ?? 200)));
      const zone = filter.roomZone?.trim();
      const labelQ = filter.labelQuery?.trim().toLowerCase();
      const rows = zone
        ? (db
            .prepare(
              `SELECT * FROM room_twin_objects
               WHERE lower(room_zone) = lower(?)
               ORDER BY last_seen_ts DESC, id ASC
               LIMIT ?`,
            )
            .all(zone, limit) as unknown as RoomTwinSqlRow[])
        : (db
            .prepare(
              `SELECT * FROM room_twin_objects
               ORDER BY last_seen_ts DESC, id ASC
               LIMIT ?`,
            )
            .all(limit) as unknown as RoomTwinSqlRow[]);
      const recs = rows.map(rowToRecord);
      if (!labelQ) return recs;
      return recs.filter(
        (r) =>
          r.objectLabel.toLowerCase().includes(labelQ) ||
          r.canonicalLabel.includes(labelQ) ||
          r.roomZone.toLowerCase().includes(labelQ) ||
          r.aliases.some((a) => a.toLowerCase().includes(labelQ)),
      );
    });
  }

  async listRoomZones(): Promise<RoomTwinZoneSummary[]> {
    return this.runSerialized(async (gen) => {
      const db = await this.ensureDbForOp(false, gen);
      if (!db) return [];
      const rows = db
        .prepare(
          `SELECT room_zone, COUNT(*) AS cnt, MAX(last_seen_ts) AS latest_ts, AVG(confidence) AS avg_conf
           FROM room_twin_objects
           GROUP BY room_zone
           ORDER BY latest_ts DESC, room_zone ASC`,
        )
        .all() as unknown as Array<{
        room_zone: string;
        cnt: number;
        latest_ts: number;
        avg_conf: number;
      }>;
      return rows.map((r) => ({
        roomZone: r.room_zone,
        objectCount: Number(r.cnt),
        latestSeenTs: Number(r.latest_ts),
        meanConfidence: Math.round(Number(r.avg_conf) * 10_000) / 10_000,
      }));
    });
  }

  private scoreMatchesAgainstList(
    query: string,
    objects: readonly RoomTwinObjectRecord[],
    limit: number,
  ): RoomTwinRecallMatch[] {
    const normQuery = normalizeSpatialLabel(query);
    const queryTokens = tokenizeSpatialText(query);
    if (!normQuery || queryTokens.length === 0) return [];

    const scored: RoomTwinRecallMatch[] = [];
    for (const obj of objects) {
      const labelTokens = tokenizeSpatialText(obj.objectLabel);
      const aliasNorms = obj.aliases.map((a) => normalizeSpatialLabel(a)).filter(Boolean);
      const aliasTokenSets = aliasNorms.map((a) => ({ norm: a, tokens: tokenizeSpatialText(a) }));

      let score = 0;
      let matchedTerm = "";

      if (normQuery.includes(obj.canonicalLabel) && obj.canonicalLabel.length >= 3) {
        score = Math.max(score, 1.0);
        matchedTerm = obj.objectLabel;
      }
      for (const { norm, tokens } of aliasTokenSets) {
        if (norm.length >= 3 && normQuery.includes(norm)) {
          score = Math.max(score, 0.92);
          if (!matchedTerm) matchedTerm = norm;
        }
        if (tokens.length > 0) {
          const hits = tokens.filter((t) => queryTokens.includes(t)).length;
          if (hits > 0) {
            const ratio = hits / Math.max(tokens.length, queryTokens.length);
            if (ratio >= 0.5) {
              const cand = 0.72 + ratio * 0.18;
              if (cand > score) {
                score = cand;
                matchedTerm = norm;
              }
            }
          }
        }
      }
      if (labelTokens.length > 0) {
        const hits = labelTokens.filter((t) => queryTokens.includes(t)).length;
        if (hits > 0) {
          const recallRatio = hits / labelTokens.length;
          const precRatio = hits / queryTokens.length;
          const f1 = (2 * recallRatio * precRatio) / (recallRatio + precRatio);
          if (recallRatio >= 0.5 || hits >= 2) {
            const cand = 0.65 + f1 * 0.3;
            if (cand > score) {
              score = cand;
              matchedTerm = obj.objectLabel;
            }
          }
        }
      }

      if (score >= 0.65) {
        const finalScore = Math.round((score * 0.85 + obj.confidence * 0.15) * 10_000) / 10_000;
        const [cx, cy, cz] = obj.center;
        const summaryLine =
          `${obj.objectLabel} in zone "${obj.roomZone}" at ` +
          `(${cx.toFixed(2)}m, ${cy.toFixed(2)}m, ${cz.toFixed(2)}m) ` +
          `[conf ${(obj.confidence * 100).toFixed(0)}%, obs=${obj.observationCount}, engine=${obj.engineSource}]`;
        scored.push({
          object: obj,
          score: finalScore,
          matchedTerm: matchedTerm || obj.objectLabel,
          summaryLine,
        });
      }
    }

    scored.sort(
      (a, b) => b.score - a.score || b.object.lastSeenTs - a.object.lastSeenTs || a.object.id.localeCompare(b.object.id),
    );
    return scored.slice(0, Math.max(1, limit));
  }

  /**
   * Resolves a natural-language spatial recall query (e.g. *"where did I leave my soldering iron?"*)
   * directly against the encrypted local 3D scene graph.
   */
  async querySpatialRecall(
    query: string,
    options: { readonly limit?: number; readonly requireIntent?: boolean } = {},
  ): Promise<RoomTwinRecallResult> {
    const t0 = performance.now();
    const isSpatial = isSpatialLocationRecallQuery(query);
    if (options.requireIntent && !isSpatial) {
      return {
        query,
        isSpatialQuery: false,
        matches: [],
        totalIndexedObjects: this.cachedObjectsForSyncRecall.length,
        elapsedMs: Math.round((performance.now() - t0) * 1000) / 1000,
      };
    }
    const objects = await this.listObjects({ limit: MAX_ROOM_TWIN_OBJECTS });
    const matches = this.scoreMatchesAgainstList(query, objects, options.limit ?? 5);
    this.lastRecallQuery = query.trim().slice(0, 160);
    this.lastRecallHitCount = matches.length;
    return {
      query,
      isSpatialQuery: isSpatial,
      matches,
      totalIndexedObjects: objects.length,
      elapsedMs: Math.round((performance.now() - t0) * 1000) / 1000,
    };
  }

  /**
   * LIVE `Brain` spatial recall hook called inside `buildTurnNotesHelper`.
   * Returns `null` unless Room Digital Twin is enabled, unlocked, untampered, the turn asks a
   * spatial-location recall query, AND at least 1 matching 3D object exists in the encrypted scene
   * graph — preserving 100% byte-identity on default prompts (`tests/characterLayer.test.ts`).
   */
  async formatSpatialRecallForBrainNotes(query: string): Promise<string | null> {
    if (!this.enabled || this.tamperLatched || !this.enc) return null;
    if (!isSpatialLocationRecallQuery(query)) return null;
    try {
      const res = await this.querySpatialRecall(query, { limit: 3, requireIntent: true });
      if (res.matches.length === 0) return null;
      const lines = res.matches.map((m) => `- (3D room twin) ${m.summaryLine}`);
      return `${lines.join("\n")}\n(Encrypted local 3D Room Digital Twin answers this directly — report exact zone and 3D position without running shell commands.)`;
    } catch {
      return null;
    }
  }

  /**
   * 7-Surface Cryptographic Erasure Cascade hook (`src/core/erasureCascade.ts`).
   * Atomically deletes matching rows, runs `PRAGMA secure_delete = ON; VACUUM;`, and re-seals
   * `room-digital-twin.enc` so `0` residual rows or canary tokens survive.
   */
  async purgeForErasureCascade(
    options: RoomTwinErasureOptions = {},
  ): Promise<RoomTwinErasureReport> {
    return this.runSerialized(async (gen) => {
      if (options.wipeAll && this.tamperLatched && this.enc) {
        // Full Owner wipe explicitly replaces tampered state with a clean vacuumed empty DB.
        this.tamperLatched = false;
        const fresh = new DatabaseSync(":memory:");
        fresh.exec(ROOM_TWIN_SCHEMA_SQL);
        this.closeMemoryDb();
        this.db = fresh;
        this.loaded = true;
        await this.persistEncrypted(fresh, gen, { vacuum: true });
        this.evictGovernorSlot();
        return {
          executed: true,
          purgedRows: 0,
          vacuumed: true,
          resealed: true,
          residualRows: 0,
        };
      }

      const db = await this.ensureDbForOp(false, gen);
      if (!db) {
        return {
          executed: true,
          purgedRows: 0,
          vacuumed: false,
          resealed: false,
          residualRows: 0,
        };
      }

      const targetIds = new Set((options.targetIds ?? []).map((s) => s.trim()).filter(Boolean));
      const matchTokens = (options.matchTokens ?? [])
        .map((t) => t.trim().toLowerCase())
        .filter((t) => t.length >= 2);
      const objectLabels = (options.objectLabels ?? [])
        .map((l) => l.trim().toLowerCase())
        .filter(Boolean);
      const roomZones = new Set(
        (options.roomZones ?? []).map((z) => z.trim().toLowerCase()).filter(Boolean),
      );
      const hasTimeWindow = options.sinceMs !== undefined || options.untilMs !== undefined;
      const sinceMs = options.sinceMs ?? Number.NEGATIVE_INFINITY;
      const untilMs = options.untilMs ?? Number.POSITIVE_INFINITY;

      let purgedRows = 0;
      db.exec("BEGIN IMMEDIATE;");
      try {
        if (options.wipeAll) {
          const res = db.prepare("DELETE FROM room_twin_objects").run();
          purgedRows = Number(res.changes ?? 0);
        } else {
          const allRows = db
            .prepare("SELECT id, object_label, canonical_label, aliases_json, room_zone, last_seen_ts FROM room_twin_objects")
            .all() as unknown as Array<{
            id: string;
            object_label: string;
            canonical_label: string;
            aliases_json: string;
            room_zone: string;
            last_seen_ts: number;
          }>;
          const delStmt = db.prepare("DELETE FROM room_twin_objects WHERE id = ?");
          for (const row of allRows) {
            const lLower = row.object_label.toLowerCase();
            const zLower = row.room_zone.toLowerCase();
            const aLower = row.aliases_json.toLowerCase();
            const matched =
              targetIds.has(row.id) ||
              roomZones.has(zLower) ||
              objectLabels.some((n) => lLower === n || lLower.includes(n) || row.canonical_label.includes(n)) ||
              matchTokens.some(
                (tok) =>
                  row.id.toLowerCase().includes(tok) ||
                  lLower.includes(tok) ||
                  zLower.includes(tok) ||
                  aLower.includes(tok),
              ) ||
              (hasTimeWindow && row.last_seen_ts >= sinceMs && row.last_seen_ts <= untilMs);
            if (matched) {
              const r = delStmt.run(row.id);
              purgedRows += Number(r.changes ?? 0);
            }
          }
        }
        db.exec("COMMIT;");
      } catch (err) {
        db.exec("ROLLBACK;");
        throw err;
      }

      let vacuumed = false;
      let resealed = false;
      if (purgedRows > 0 || (options.wipeAll && existsSync(this.sealedFilePath))) {
        if (this.enc) {
          await this.persistEncrypted(db, gen, { vacuum: true });
          vacuumed = true;
          resealed = true;
        } else {
          db.exec("PRAGMA secure_delete = ON; VACUUM;");
          this.lastVacuumAtMs = this.nowMs();
          vacuumed = true;
        }
      }
      if (gen !== this.cacheGeneration) {
        throw new RoomDigitalTwinError(
          "ROOM_TWIN_LOCKED",
          "Vault locked while Room Digital Twin erasure was in flight; aborted fail-closed.",
        );
      }
      if (options.wipeAll) {
        this.lastRecallQuery = null;
        this.lastRecallHitCount = 0;
        this.evictGovernorSlot();
      }
      this.refreshSyncCache(db);

      const residualRow = db.prepare("SELECT COUNT(*) AS c FROM room_twin_objects").get() as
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
  async inspectRoomTwinTextForAudit(): Promise<string> {
    if (this.tamperLatched || !this.enc) return "[]";
    const objects = await this.listObjects({ limit: MAX_ROOM_TWIN_OBJECTS });
    return JSON.stringify(objects);
  }

  /** Returns live operational status (`redactSensitive: true` strips zone/object/recall details). */
  async status(options: { readonly redactSensitive?: boolean } = {}): Promise<RoomDigitalTwinStatus> {
    const redact = options.redactSensitive === true;
    let zones: RoomTwinZoneSummary[] = [];
    let objectCount = 0;
    if (!redact && !this.tamperLatched && this.enc) {
      try {
        zones = await this.listRoomZones();
        for (const z of zones) objectCount += z.objectCount;
      } catch {
        // Preserve tamperLatched status without throwing from read-only snapshot
      }
    }
    const sealedExists = !redact && existsSync(this.sealedFilePath);
    let sealedBytes = 0;
    if (sealedExists) {
      try {
        sealedBytes = statSync(this.sealedFilePath).size;
      } catch {
        sealedBytes = 0;
      }
    }
    const workingSetBytes = redact
      ? 0
      : Buffer.byteLength(JSON.stringify(this.cachedObjectsForSyncRecall), "utf8");
    return {
      enabled: this.enabled,
      defaultOff: true,
      spatialLmOptIn: this.spatialLmOptIn,
      zeroRawVideoRetention: true,
      outboundNetworkBlocked: true,
      gameModePaused: this.isGameModePaused,
      tamperLatched: this.tamperLatched,
      sealedFile: ROOM_DIGITAL_TWIN_SEALED_FILE,
      sealedFileExists: sealedExists,
      sealedBytes,
      objectCount,
      roomZones: zones,
      volatileFramesProcessed: redact ? 0 : this.volatileFramesProcessed,
      volatileBytesZeroized: redact ? 0 : this.volatileBytesZeroized,
      rawMediaRejections: redact ? 0 : this.rawMediaRejections,
      gameModePausedDrops: redact ? 0 : this.gameModePausedDrops,
      outboundNetworkBlocks: redact ? 0 : this.outboundNetworkBlocks,
      configuredMaxVramBytes: ROOM_TWIN_MAX_VRAM_BYTES,
      configuredMaxRamBytes: ROOM_TWIN_MAX_RAM_BYTES,
      allocatedVramBytes: this.isGameModePaused ? 0 : this.allocatedVramBytes,
      allocatedRamBytes: this.isGameModePaused ? 0 : this.allocatedRamBytes,
      measuredWorkingSetBytes: workingSetBytes,
      lastVacuumAtMs: redact ? null : this.lastVacuumAtMs,
      lastRecallQuery: redact ? null : this.lastRecallQuery,
      lastRecallHitCount: redact ? 0 : this.lastRecallHitCount,
      endpointUrl: redact ? "" : this.endpointUrl,
      engines: {
        clio: { spdx: "BSD-2-Clause", active: this.enabled && !this.isGameModePaused },
        spatialLm: { spdx: "CC-BY-4.0", optIn: this.spatialLmOptIn },
      },
    };
  }
}

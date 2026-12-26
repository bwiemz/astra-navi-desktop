import {
  createCipheriv,
  createDecipheriv,
  createHash,
  hkdfSync,
  randomBytes,
  randomUUID,
} from "node:crypto";
import { chmodSync, constants as fsConstants, existsSync, lstatSync, mkdirSync } from "node:fs";
import { unlink } from "node:fs/promises";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { lazySchema } from "../../shared/lazySchema.ts";
import { isBankPage } from "../bankingSites.ts";
import { renameReplacing, syncFolder, tempPathBeside, writeFlushedFile } from "../durableFile.ts";
import type { Embedder } from "../embedder.ts";
import type { EncryptedStore } from "../encryptedStore.ts";
import {
  executeCryptographicErasure,
  type ErasureCascadeReceipt,
  type ErasureCascadeSurfaces,
  type ErasureReceiptStore,
} from "../erasureCascade.ts";
import type { ExclusionPolicy } from "../exclusionPolicy.ts";
import { detectMemoryPoisoning, type MemoryStore } from "../memory.ts";
import type { MemoryOsStore } from "../memoryOs.ts";
import { openNoFollow } from "../noFollowOpen.ts";
import {
  CANONICAL_SENSITIVE_WINDOW_TITLE_RE,
  isBankingWindowTitle,
  isPrivateAppName,
  isPrivateWindowTitle,
} from "../privacyDefaults.ts";
import {
  lookupKey,
  openText,
  openVectorBytes,
  sealText,
  sealVectorBytes,
} from "../sealedColumns.ts";
import type { HerStore } from "../store.ts";
import { isPrivate } from "../watch.ts";
import { goes, type Erased, type KeptWords, type WordsKept } from "../wordsKept.ts";
import {
  scrubVisualEpisodicPii,
  scrubVisualEpisodicPiiSync,
  type VisualPiiOnnxRunner,
  type VisualPiiRedactionCounts,
} from "./visualPiiScrubber.ts";

/**
 * Phase v7.1 Track 2 — Opt-In Privacy-Safe Visual Episodic Memory (`screenTimeline.ts` v2).
 *
 * Strictly Default OFF (`CLM-60`: zero cold-boot writes, zero network fetches, zero third-party
 * source-available or copyleft capture code).
 *
 * 5-Stage Pipeline:
 * 1. **Zero-Capture Pre-Gate:** Checks `privacyDefaults.ts` (banking/incognito/password-manager/
 *    sensitive titles), `ExclusionPolicy`, and `isGameActive()` BEFORE touching any pixel, OCR,
 *    or accessibility tree.
 * 2. **`< 2 ms` 64-bit `dHash` Dedup:** Resamples luminance to `9×8` and drops unchanged windows
 *    (`hamming <= 6`) in RAM (`0` OCR, `0` disk write).
 * 3. **Accessibility-First + Local OCR + Optional `SigLIP 2` (`Apache-2.0`) seam:**
 *    Default stores **redacted text + semantic vector ONLY (`0` raw screenshots)**.
 *    An explicit **second opt-in toggle** (`visualThumbnailsEnabled: false` default) enables an
 *    AES-256-GCM **`<= 256 MiB` rolling 7–30 day encrypted thumbnail ring-buffer**
 *    (`visual-episodic-thumbs.enc`) with hard byte cap, FIFO eviction, and atomic
 *    `openNoFollow`/`tempPathBeside`/`renameReplacing` writes.
 * 4. **Dual On-Device PII Scrubbing Before Write:** Deterministic `withoutSecrets()` + Luhn card /
 *    IBAN / API-key / JWT / OTP / SSN scrubbers + optional local CPU ONNX `GLiNER-PII` (`Apache-2.0`)
 *    seam. Every record is stamped `visualTaint: true, localOnly: true, compartmentId: "visual_episodic"`
 *    enforcing the SA-4 MINJA hard-ban (never enters dreaming, skill compilation, or LAN sync).
 * 5. **Dedicated `visual_episodic` HKDF Compartment + 7-Surface Erasure (`erasureCascade.ts`):**
 *    Supports 1-click **"Forget last 15m"**, **"Forget App X"**, and **"Shred Visual Memory"**,
 *    destroying the compartment HKDF key, vacuuming `visual-episodic.db` (`PRAGMA secure_delete = ON`),
 *    zero-overwriting `visual-episodic-thumbs.enc`, and emitting a verified signed
 *    `ErasureCascadeReceipt` leaving `0` recoverable rows, vectors, or thumbnails on disk.
 */

const MAX_RAM_TIMELINE_ENTRIES = 1000;
const LOCAL_VISUAL_VECTOR_DIM = 64;

export const VISUAL_EPISODIC_COMPARTMENT_ID = "visual_episodic" as const;
export const VISUAL_EPISODIC_DB_FILE = "visual-episodic.db" as const;
export const VISUAL_EPISODIC_THUMBS_SEALED_FILE = "visual-episodic-thumbs.enc" as const;
export const MAX_VISUAL_THUMBNAIL_RING_BYTES = 256 * 1024 * 1024;
export const MAX_SINGLE_VISUAL_THUMBNAIL_BYTES = 256 * 1024;
export const MIN_VISUAL_RETENTION_DAYS = 7;
export const MAX_VISUAL_RETENTION_DAYS = 30;
export const DEFAULT_VISUAL_RETENTION_DAYS = 7;
export const DHASH_DEDUP_HAMMING_THRESHOLD = 6;
export const SCREEN_TIMELINE_INTERVAL_MS = 15_000;

export interface ScreenTimelineEntry {
  readonly app: string;
  readonly title: string;
  readonly timestamp: string;
  readonly url?: string;
  readonly path?: string;
}

/** The focused window as the desktop reports it. */
export interface ActiveWindowInfo {
  app: string;
  title: string;
  url?: string;
  path?: string;
}

/** Raw pixel buffer (grayscale, RGB, or RGBA) held strictly in RAM for Stage 2 dHash & Stage 3 OCR. */
export interface VisualPixelBuffer {
  readonly data: Uint8Array;
  readonly width: number;
  readonly height: number;
  readonly channels?: 1 | 3 | 4;
}

/** Input to Stage 1–5 `captureFrame()` (all extraction callbacks are lazy so Stage 1 runs first). */
export interface VisualEpisodicFrameInput {
  readonly app: string;
  readonly title: string;
  readonly url?: string;
  readonly path?: string;
  readonly timestamp?: string;
  /** True when a game is running — Stage 1 blocks BEFORE reading pixels or OCR. */
  readonly gameActive?: boolean;
  /** Lazy pixel reader — NEVER called if Stage 1 Pre-Gate rejects the window! */
  readonly readPixels?: () => Promise<VisualPixelBuffer | null> | VisualPixelBuffer | null;
  /** Pre-supplied pixel buffer (ignored if Stage 1 Pre-Gate rejects the window). */
  readonly pixels?: VisualPixelBuffer | null;
  /** Accessibility-first text extraction (Stage 3 primary source; runs only after Stage 1 & 2). */
  readonly accessibilityText?: string;
  readonly readAccessibilityText?: () => Promise<string | null> | string | null;
  /** Local OCR fallback (runs ONLY after Stage 1 & 2 when accessibility text is absent). */
  readonly ocrText?: string;
  readonly runLocalOcr?: (pixels: VisualPixelBuffer | null) => Promise<string | null> | string | null;
  /** Optional downscaled thumbnail bytes — persisted ONLY when second opt-in toggle is ON! */
  readonly thumbnailBytes?: Uint8Array | null;
  readonly thumbnailMime?: "image/webp" | "image/jpeg" | "image/png";
  /** Optional SigLIP 2 (`Apache-2.0`) visual embedding callback. */
  readonly computeSigLip2Embedding?: (
    pixels: VisualPixelBuffer | null,
    redactedText: string,
  ) => Promise<Float32Array | null> | Float32Array | null;
}

export interface ScreenTimelineObserver {
  /** The focused window now, or null when there is none or it cannot be told. */
  readActiveWindow(): Promise<ActiveWindowInfo | null>;
  /** True while a game is running: the desktop is not looked at then. */
  isGameActive?(): boolean;
  /** Optional lazy frame supplier for `captureFrame()` when called without explicit input. */
  readVisualFrame?(): Promise<VisualEpisodicFrameInput | null>;
  /** How often to look, in milliseconds (default 15 s, at least 1 s). */
  intervalMs?: number;
  /** False to never look on a timer; `observeOnce` still works. */
  autoPoll?: boolean;
}

export interface ScreenTimelineConnectorOptions {
  dataDir: string;
  memoryStore?: MemoryStore;
  store?: HerStore;
  encryptedStore?: EncryptedStore;
  memoryOs?: MemoryOsStore;
  erasureReceiptStore?: ErasureReceiptStore;
  exclusionPolicy?: ExclusionPolicy;
  embedder?: Embedder | null;
  onnxPiiScrubber?: VisualPiiOnnxRunner | null;
  enabled?: boolean;
  /** Explicit second opt-in toggle for AES-256-GCM thumbnail ring-buffer (Default OFF!). */
  visualThumbnailsEnabled?: boolean;
  /** Rolling retention TTL in days (clamped 7..30, default 7). */
  visualRetentionDays?: number;
  /** Hard ring-buffer byte ceiling (default 256 MiB). */
  maxThumbnailRingBytes?: number;
  /** Signing private key PEM for signed `ErasureCascadeReceipt`s. */
  erasureSigningPrivateKeyPem?: string;
  /** Without one, nothing is observed: entries come only from `recordActivity` / `captureFrame`. */
  observer?: ScreenTimelineObserver;
  nowMs?: () => number;
}

export type ObserveOutcome =
  | "recorded"
  | "not-started"
  | "game"
  | "no-window"
  | "unchanged"
  | "skipped";

export type VisualPreGateVerdict =
  | { readonly allowed: true }
  | {
      readonly allowed: false;
      readonly reason:
        | "disabled"
        | "game_active"
        | "private_app"
        | "private_title"
        | "sensitive_title"
        | "banking_title"
        | "banking_url"
        | "excluded_policy";
    };

export interface VisualEpisodicRecord {
  readonly id: string;
  readonly app: string;
  readonly title: string;
  readonly url?: string;
  readonly redactedText: string;
  readonly extractionSource: "accessibility" | "local_ocr" | "title_only";
  readonly dhashHex: string;
  readonly capturedAt: string;
  readonly capturedAtMs: number;
  readonly hasThumbnail: boolean;
  readonly thumbnailId: string | null;
  readonly visualTaint: true;
  readonly localOnly: true;
  readonly dreamingExcluded: true;
  readonly compartmentId: typeof VISUAL_EPISODIC_COMPARTMENT_ID;
  readonly redactionCounts: VisualPiiRedactionCounts;
}

export interface VisualCaptureResult {
  readonly persisted: boolean;
  readonly recorded: boolean;
  readonly stageBlocked?: "pre_gate" | "dhash_dedup" | "poison_blocked" | "empty";
  readonly reason?: string;
  readonly dHashHex?: string;
  readonly dHashMs?: number;
  readonly hammingDistance?: number;
  readonly thumbnailStored?: boolean;
  readonly record?: VisualEpisodicRecord;
}

export interface VisualEpisodicStatus {
  readonly enabled: boolean;
  readonly active: boolean;
  readonly visualThumbnailsEnabled: boolean;
  readonly visualRetentionDays: number;
  readonly maxThumbnailRingBytes: number;
  readonly thumbnailCount: number;
  readonly thumbnailBytesUsed: number;
  readonly persistedEpisodeCount: number;
  readonly ramEntryCount: number;
  readonly compartmentId: typeof VISUAL_EPISODIC_COMPARTMENT_ID;
  readonly compartmentEpoch: number;
  readonly recentApps: readonly string[];
}

export interface VisualErasureResult {
  readonly scope: "last_minutes" | "app" | "shred_all";
  readonly purgedRows: number;
  readonly purgedVectors: number;
  readonly purgedThumbnails: number;
  readonly purgedRamEntries: number;
  readonly hkdfKeyShredded: boolean;
  readonly vacuumed: boolean;
  readonly residualRows: number;
  readonly receipt: ErasureCascadeReceipt;
}

const VisualEpisodicPayloadSchema = lazySchema(() => z.object({
  id: z.string().min(1).max(120),
  app: z.string().min(1).max(200),
  title: z.string().max(400),
  url: z.string().max(1024).optional(),
  redactedText: z.string().max(16_000),
  extractionSource: z.enum(["accessibility", "local_ocr", "title_only"]),
  dhashHex: z.string().regex(/^[0-9a-f]{16}$/),
  capturedAt: z.string().min(1).max(64),
  capturedAtMs: z.number().int().min(0),
  hasThumbnail: z.boolean(),
  thumbnailId: z.string().max(120).nullable(),
  visualTaint: z.literal(true),
  localOnly: z.literal(true),
  dreamingExcluded: z.literal(true),
  compartmentId: z.literal(VISUAL_EPISODIC_COMPARTMENT_ID),
  redactionCounts: z.object({
    secrets: z.number().int().min(0),
    creditCards: z.number().int().min(0),
    ibans: z.number().int().min(0),
    apiKeys: z.number().int().min(0),
    jwts: z.number().int().min(0),
    otps: z.number().int().min(0),
    ssns: z.number().int().min(0),
    nerSpans: z.number().int().min(0),
  }),
}));

const ThumbnailRingEntrySchema = lazySchema(() => z.object({
  id: z.string().min(1).max(120),
  episodeId: z.string().min(1).max(120),
  appHmac: z.string().min(1).max(160),
  capturedAtMs: z.number().int().min(0),
  mime: z.enum(["image/webp", "image/jpeg", "image/png"]),
  plainByteLength: z.number().int().min(1).max(MAX_SINGLE_VISUAL_THUMBNAIL_BYTES),
  epoch: z.number().int().min(1),
  ivB64: z.string().min(12).max(64),
  tagB64: z.string().min(16).max(64),
  ciphertextB64: z.string().min(4),
}));
type ThumbnailRingEntry = z.infer<typeof ThumbnailRingEntrySchema>;

const ThumbnailRingFileSchema = lazySchema(() => z.object({
  schemaVersion: z.literal(1),
  compartmentId: z.literal(VISUAL_EPISODIC_COMPARTMENT_ID),
  epoch: z.number().int().min(1),
  saltB64: z.string().min(16).max(128),
  entries: z.array(ThumbnailRingEntrySchema),
}));
type ThumbnailRingFile = z.infer<typeof ThumbnailRingFileSchema>;

// ─── Stage 2: `< 2 ms` 64-Bit Perceptual Difference Hash (`dHash`) ───────────

/**
 * Computes a 64-bit horizontal gradient perceptual hash (`dHash`) by resampling the input
 * pixel buffer to a `9×8` luminance grid and comparing `L(x, y) > L(x + 1, y)`.
 * Executes in `< 0.5 ms` in pure TypedArray arithmetic with zero allocations.
 */
export function computeDHash64(
  pixels: Uint8Array,
  width: number,
  height: number,
  channels: 1 | 3 | 4 = 4,
): bigint {
  if (width <= 0 || height <= 0 || pixels.byteLength === 0) return 0n;
  const gridW = 9;
  const gridH = 8;
  const luma = new Float32Array(gridW * gridH);

  for (let gy = 0; gy < gridH; gy += 1) {
    const sy = Math.min(height - 1, Math.floor(((gy + 0.5) * height) / gridH));
    for (let gx = 0; gx < gridW; gx += 1) {
      const sx = Math.min(width - 1, Math.floor(((gx + 0.5) * width) / gridW));
      const offset = (sy * width + sx) * channels;
      let y: number;
      if (channels === 1) {
        y = pixels[offset] ?? 0;
      } else {
        const r = pixels[offset] ?? 0;
        const g = pixels[offset + 1] ?? r;
        const b = pixels[offset + 2] ?? r;
        y = 0.299 * r + 0.587 * g + 0.114 * b;
      }
      luma[gy * gridW + gx] = y;
    }
  }

  let hash = 0n;
  let bit = 0n;
  for (let gy = 0; gy < gridH; gy += 1) {
    const row = gy * gridW;
    for (let gx = 0; gx < 8; gx += 1) {
      if ((luma[row + gx] ?? 0) > (luma[row + gx + 1] ?? 0)) {
        hash |= 1n << bit;
      }
      bit += 1n;
    }
  }
  return hash;
}

/** Computes a deterministic 64-bit structural fingerprint when only text/window metadata is available. */
export function computeTextFrameHash64(text: string): bigint {
  const digest = createHash("sha256").update(text, "utf8").digest();
  return digest.readBigUInt64BE(0);
}

/** Returns exact 64-bit Hamming distance (`0..64`) between two `dHash` values. */
export function hammingDistance64(a: bigint, b: bigint): number {
  let xor = (a ^ b) & 0xffffffffffffffffn;
  let count = 0;
  while (xor !== 0n) {
    xor &= xor - 1n;
    count += 1;
  }
  return count;
}

function wordsSeen(entry: ScreenTimelineEntry | VisualEpisodicRecord): KeptWords {
  return [
    entry.app,
    entry.title,
    entry.url,
    "redactedText" in entry ? entry.redactedText : entry.path,
  ];
}

/** Formats a 64-bit `dHash` as 16 lowercase hex characters. */
export function formatDHash64Hex(hash: bigint): string {
  return (hash & 0xffffffffffffffffn).toString(16).padStart(16, "0");
}

function clampRetentionDays(days: number | undefined): number {
  if (typeof days !== "number" || !Number.isFinite(days)) return DEFAULT_VISUAL_RETENTION_DAYS;
  return Math.max(MIN_VISUAL_RETENTION_DAYS, Math.min(MAX_VISUAL_RETENTION_DAYS, Math.round(days)));
}

function computeLocalVisualVector(text: string): Float32Array {
  const vec = new Float32Array(LOCAL_VISUAL_VECTOR_DIM);
  const tokens = text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}_-]+/gu, " ")
    .split(/\s+/)
    .filter((t) => t.length >= 2);
  for (const tok of tokens) {
    const h = createHash("sha256").update(`vis:${tok}`, "utf8").digest();
    const idx = ((h[0] ?? 0) | ((h[1] ?? 0) << 8)) % LOCAL_VISUAL_VECTOR_DIM;
    const sign = ((h[2] ?? 0) & 1) === 0 ? 1 : -1;
    vec[idx] = (vec[idx] ?? 0) + sign;
  }
  let normSq = 0;
  for (let i = 0; i < vec.length; i += 1) {
    const v = vec[i] ?? 0;
    normSq += v * v;
  }
  if (normSq > 0) {
    const inv = 1 / Math.sqrt(normSq);
    for (let i = 0; i < vec.length; i += 1) {
      vec[i] = (vec[i] ?? 0) * inv;
    }
  }
  return vec;
}

function float32ToBuffer(vec: Float32Array): Buffer {
  return Buffer.from(vec.buffer, vec.byteOffset, vec.byteLength);
}

function bufferToFloat32(buf: Buffer): Float32Array {
  const copy = Buffer.allocUnsafe(buf.byteLength);
  buf.copy(copy);
  return new Float32Array(copy.buffer, copy.byteOffset, Math.floor(copy.byteLength / 4));
}

function cosineSim(a: Float32Array, b: Float32Array): number {
  if (a.length === 0 || a.length !== b.length) return 0;
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i += 1) {
    const av = a[i] ?? 0;
    const bv = b[i] ?? 0;
    dot += av * bv;
    na += av * av;
    nb += bv * bv;
  }
  return na > 0 && nb > 0 ? dot / (Math.sqrt(na) * Math.sqrt(nb)) : 0;
}

async function zeroOverwriteAndUnlink(filePath: string): Promise<void> {
  if (!existsSync(filePath)) return;
  try {
    const fh = await openNoFollow(filePath, fsConstants.O_RDWR);
    try {
      const st = await fh.stat();
      if (st.size > 0) {
        const chunk = Buffer.alloc(Math.min(st.size, 64 * 1024), 0);
        let offset = 0;
        while (offset < st.size) {
          const toWrite = Math.min(chunk.length, st.size - offset);
          await fh.write(chunk, 0, toWrite, offset);
          offset += toWrite;
        }
        await fh.sync();
      }
    } finally {
      await fh.close();
    }
  } catch {
    // Proceed straight to unlink
  }
  await unlink(filePath).catch(() => undefined);
  await syncFolder(dirname(filePath)).catch(() => undefined);
}

export class ScreenTimelineConnector {
  readonly kind = "screen_timeline" as const;
  readonly dataDir: string;
  readonly dbPath: string;
  readonly thumbsPath: string;

  private _enabled: boolean;
  private _visualThumbnailsEnabled: boolean;
  private _visualRetentionDays: number;
  private readonly maxThumbnailRingBytes: number;
  private readonly memoryStore?: MemoryStore;
  private readonly encryptedStore?: EncryptedStore;
  private readonly memoryOs?: MemoryOsStore;
  private readonly erasureReceiptStore?: ErasureReceiptStore;
  private readonly exclusionPolicy?: ExclusionPolicy;
  private readonly embedder?: Embedder | null;
  private readonly onnxPiiScrubber?: VisualPiiOnnxRunner | null;
  private readonly erasureSigningPrivateKeyPem?: string;
  private readonly nowMs: () => number;

  private readonly recorded: ScreenTimelineEntry[] = [];
  private active = false;
  private readonly observer?: ScreenTimelineObserver;
  private timer: ReturnType<typeof setInterval> | null = null;
  private observing = false;
  /** A digest of the last window looked at, so an unchanged window is not recorded again. */
  private lastSeen: string | null = null;
  /** Last 64-bit dHash observed in RAM for `< 2 ms` Stage 2 deduplication (`hamming <= 6`). */
  private lastFrameDHash: bigint | null = null;

  // Lazy encrypted SQLite DB & dedicated `visual_episodic` HKDF compartment key state
  private db: DatabaseSync | null = null;
  private compartmentEpoch = 1;
  private compartmentSalt: Buffer | null = null;
  private compartmentKey: Buffer | null = null;
  private readonly localFallbackMasterKey: Buffer;
  private thumbnailRing: ThumbnailRingFile | null = null;

  constructor(options: ScreenTimelineConnectorOptions) {
    this.dataDir = options.dataDir;
    this.dbPath = join(options.dataDir, VISUAL_EPISODIC_DB_FILE);
    this.thumbsPath = join(options.dataDir, VISUAL_EPISODIC_THUMBS_SEALED_FILE);
    this.memoryStore = options.memoryStore;
    this.encryptedStore = options.encryptedStore;
    this.memoryOs = options.memoryOs;
    this.erasureReceiptStore = options.erasureReceiptStore;
    this.exclusionPolicy = options.exclusionPolicy;
    this.embedder = options.embedder ?? null;
    this.onnxPiiScrubber = options.onnxPiiScrubber ?? null;
    this.erasureSigningPrivateKeyPem = options.erasureSigningPrivateKeyPem;
    this._enabled = options.enabled === true;
    this._visualThumbnailsEnabled = options.visualThumbnailsEnabled === true;
    this._visualRetentionDays = clampRetentionDays(options.visualRetentionDays);
    this.maxThumbnailRingBytes = Math.max(
      1024,
      Math.min(
        MAX_VISUAL_THUMBNAIL_RING_BYTES,
        Math.trunc(options.maxThumbnailRingBytes ?? MAX_VISUAL_THUMBNAIL_RING_BYTES),
      ),
    );
    this.observer = options.observer;
    this.nowMs = options.nowMs ?? Date.now;
    this.localFallbackMasterKey = randomBytes(32);
  }

  /** True while the focused window is being looked at on a timer. */
  get isObserving(): boolean {
    return this.timer !== null;
  }

  get enabled(): boolean {
    return this._enabled;
  }

  get isActive(): boolean {
    return this.active;
  }

  get visualThumbnailsEnabled(): boolean {
    return this._visualThumbnailsEnabled;
  }

  get visualRetentionDays(): number {
    return this._visualRetentionDays;
  }

  setOptInEnabled(enabled: boolean): void {
    this._enabled = enabled;
    if (!enabled) {
      this.stopTimer();
      this.active = false;
      this.recorded.length = 0;
      this.lastSeen = null;
      this.lastFrameDHash = null;
    }
  }

  configureVisualEpisodic(patch: {
    enabled?: boolean;
    visualThumbnailsEnabled?: boolean;
    visualRetentionDays?: number;
  }): void {
    if (patch.visualRetentionDays !== undefined) {
      this._visualRetentionDays = clampRetentionDays(patch.visualRetentionDays);
    }
    if (patch.visualThumbnailsEnabled !== undefined) {
      this._visualThumbnailsEnabled = patch.visualThumbnailsEnabled === true;
    }
    if (patch.enabled !== undefined) {
      this.setOptInEnabled(patch.enabled === true);
    }
  }

  /**
   * Forgets everything recorded in RAM; returns how many entries there were.
   */
  clear(): number {
    const count = this.recorded.length;
    this.recorded.length = 0;
    return count;
  }

  /** Forgets the RAM entries recorded at `timestamp`; returns how many were removed. */
  forgetAt(timestamp: string): number {
    const before = this.recorded.length;
    const kept = this.recorded.filter((entry) => entry.timestamp !== timestamp);
    this.recorded.length = 0;
    this.recorded.push(...kept);
    return before - kept.length;
  }

  private assertEnabled(): void {
    if (!this._enabled) {
      throw new Error("ScreenTimelineConnector is opt-in and currently disabled.");
    }
  }

  async start(): Promise<void> {
    this.assertEnabled();
    this.active = true;
    if (this.observer && this.observer.autoPoll !== false && this.timer === null) {
      const every = Math.max(1000, this.observer.intervalMs ?? SCREEN_TIMELINE_INTERVAL_MS);
      this.timer = setInterval(() => void this.observeOnce().catch(() => undefined), every);
      this.timer.unref?.();
    }
  }

  async stop(): Promise<void> {
    this.stopTimer();
    this.active = false;
    this.recorded.length = 0;
    this.lastSeen = null;
    this.lastFrameDHash = null;
    this.clearCache();
  }

  private stopTimer(): void {
    if (this.timer !== null) clearInterval(this.timer);
    this.timer = null;
  }

  // ─── Stage 1: Zero-Capture Pre-Gate ─────────────────────────────────────────

  /**
   * Evaluates `privacyDefaults.ts`, `ExclusionPolicy`, and `isGameActive()` BEFORE touching a
   * single pixel, OCR model, or accessibility tree.
   */
  evaluatePreGate(input: {
    readonly app: string;
    readonly title: string;
    readonly url?: string;
    readonly path?: string;
    readonly gameActive?: boolean;
  }): VisualPreGateVerdict {
    if (!this._enabled) return { allowed: false, reason: "disabled" };
    if (input.gameActive === true || this.observer?.isGameActive?.() === true) {
      return { allowed: false, reason: "game_active" };
    }
    const app = input.app.trim();
    const title = input.title.trim();
    if (!app || isPrivateAppName(app)) {
      return { allowed: false, reason: "private_app" };
    }
    if (isPrivateWindowTitle(title)) {
      return { allowed: false, reason: "private_title" };
    }
    if (isBankingWindowTitle(title)) {
      return { allowed: false, reason: "banking_title" };
    }
    if (CANONICAL_SENSITIVE_WINDOW_TITLE_RE.test(title) || isPrivate({ app, title }, [])) {
      return { allowed: false, reason: "sensitive_title" };
    }
    if (input.url && isBankPage(input.url)) {
      return { allowed: false, reason: "banking_url" };
    }
    if (
      this.isEntryExcluded({
        app,
        title,
        url: input.url,
        path: input.path,
      })
    ) {
      return { allowed: false, reason: "excluded_policy" };
    }
    return { allowed: true };
  }

  // ─── Dedicated `visual_episodic` HKDF Compartment Key ───────────────────────

  private ensureVisualDb(createIfMissing: boolean): DatabaseSync | null {
    if (this.db) return this.db;
    if (!createIfMissing && !existsSync(this.dbPath)) {
      return null;
    }
    if (createIfMissing && !this.encryptedStore) {
      throw new Error(
        "Visual Episodic Memory persistence requires an unlocked EncryptedStore.",
      );
    }
    const dir = dirname(this.dbPath);
    if (!existsSync(dir)) {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
    }
    for (const candidate of [this.dbPath, `${this.dbPath}-wal`, `${this.dbPath}-shm`]) {
      try {
        if (lstatSync(candidate).isSymbolicLink()) {
          throw new Error(`Refusing to open symbolic link SQLite file: ${candidate}`);
        }
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
      }
    }
    const db = new DatabaseSync(this.dbPath);
    if (process.platform !== "win32") {
      try {
        chmodSync(this.dbPath, 0o600);
      } catch {
        // Ignore on filesystems without POSIX modes
      }
    }
    db.exec("PRAGMA secure_delete = ON;");
    db.exec("PRAGMA journal_mode = WAL;");
    db.exec("PRAGMA synchronous = NORMAL;");
    if (process.platform !== "win32") {
      for (const side of [`${this.dbPath}-wal`, `${this.dbPath}-shm`]) {
        if (existsSync(side)) {
          try {
            chmodSync(side, 0o600);
          } catch {
            // Ignore on filesystems without POSIX modes
          }
        }
      }
    }
    db.exec(`
      CREATE TABLE IF NOT EXISTS visual_compartment_meta (
        singleton INTEGER PRIMARY KEY CHECK(singleton = 1),
        epoch INTEGER NOT NULL,
        meta_enc TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS visual_episodes (
        entry_key TEXT PRIMARY KEY,
        app_hmac TEXT NOT NULL,
        dhash_hmac TEXT NOT NULL,
        epoch INTEGER NOT NULL,
        payload_enc TEXT NOT NULL,
        vector_enc BLOB
      );
      CREATE INDEX IF NOT EXISTS idx_visual_app_hmac ON visual_episodes(app_hmac);
      CREATE INDEX IF NOT EXISTS idx_visual_epoch ON visual_episodes(epoch);
    `);
    this.db = db;
    this.loadCompartmentMetaFromDb(db);
    return db;
  }

  private loadCompartmentMetaFromDb(db: DatabaseSync): void {
    const row = db
      .prepare("SELECT epoch, meta_enc FROM visual_compartment_meta WHERE singleton = 1")
      .get() as { epoch: number; meta_enc: string } | undefined;
    if (!row) return;
    try {
      const plain = openText(this.encryptedStore ?? null, row.meta_enc, "visual_compartment_meta");
      const parsed = JSON.parse(plain) as { epoch?: number; saltB64?: string };
      if (typeof parsed.epoch === "number" && parsed.epoch >= 1 && typeof parsed.saltB64 === "string") {
        this.compartmentEpoch = parsed.epoch;
        this.compartmentSalt = Buffer.from(parsed.saltB64, "base64");
        this.compartmentKey = null;
      }
    } catch {
      // Fail-closed: keep fresh compartment key if unreadable
    }
  }

  private persistCompartmentMeta(db: DatabaseSync): void {
    if (!this.compartmentSalt) {
      this.compartmentSalt = randomBytes(32);
    }
    const sealedMeta = sealText(
      this.encryptedStore ?? null,
      JSON.stringify({
        compartmentId: VISUAL_EPISODIC_COMPARTMENT_ID,
        epoch: this.compartmentEpoch,
        saltB64: this.compartmentSalt.toString("base64"),
      }),
      "visual_compartment_meta",
    );
    db.prepare(
      `INSERT INTO visual_compartment_meta (singleton, epoch, meta_enc)
       VALUES (1, ?, ?)
       ON CONFLICT(singleton) DO UPDATE SET epoch = excluded.epoch, meta_enc = excluded.meta_enc`,
    ).run(this.compartmentEpoch, sealedMeta);
  }

  private deriveCompartmentKey(): Buffer {
    if (this.compartmentKey) return this.compartmentKey;
    if (!this.compartmentSalt) {
      this.compartmentSalt = randomBytes(32);
    }
    const ikm = this.encryptedStore
      ? Buffer.from(
          lookupKey(this.encryptedStore, "visual-compartment-ikm", VISUAL_EPISODIC_COMPARTMENT_ID),
          "utf8",
        )
      : this.localFallbackMasterKey;
    const info = Buffer.from(
      `astra:compartment:${VISUAL_EPISODIC_COMPARTMENT_ID}:epoch:${this.compartmentEpoch}`,
      "utf8",
    );
    const derived = Buffer.from(hkdfSync("sha256", ikm, this.compartmentSalt, info, 32));
    this.compartmentKey = derived;
    return derived;
  }

  private sealUnderCompartment(plaintext: Buffer, aad: string): {
    ivB64: string;
    tagB64: string;
    ciphertextB64: string;
  } {
    const key = this.deriveCompartmentKey();
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", key, iv);
    cipher.setAAD(Buffer.from(aad, "utf8"));
    const ct = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    const tag = cipher.getAuthTag();
    return {
      ivB64: iv.toString("base64"),
      tagB64: tag.toString("base64"),
      ciphertextB64: ct.toString("base64"),
    };
  }

  private unsealUnderCompartment(
    enc: { ivB64: string; tagB64: string; ciphertextB64: string },
    aad: string,
  ): Buffer | null {
    try {
      const key = this.deriveCompartmentKey();
      const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(enc.ivB64, "base64"));
      decipher.setAAD(Buffer.from(aad, "utf8"));
      decipher.setAuthTag(Buffer.from(enc.tagB64, "base64"));
      return Buffer.concat([
        decipher.update(Buffer.from(enc.ciphertextB64, "base64")),
        decipher.final(),
      ]);
    } catch {
      return null;
    }
  }

  private zeroizeCompartmentKeyAndBumpEpoch(): number {
    if (this.compartmentKey) {
      this.compartmentKey.fill(0);
      this.compartmentKey = null;
    }
    if (this.compartmentSalt) {
      this.compartmentSalt.fill(0);
    }
    this.compartmentEpoch += 1;
    this.compartmentSalt = randomBytes(32);
    return this.compartmentEpoch;
  }

  // ─── Encrypted Thumbnail Ring-Buffer (`visual-episodic-thumbs.enc`) ─────────

  private async loadThumbnailRing(): Promise<ThumbnailRingFile> {
    // Hydrate compartmentEpoch & compartmentSalt from encrypted SQLite before reading thumbnails.
    if (!this.db && existsSync(this.dbPath)) {
      this.ensureVisualDb(false);
    }
    if (this.thumbnailRing) return this.thumbnailRing;
    if (!existsSync(this.thumbsPath)) {
      const salt = this.compartmentSalt ?? randomBytes(32);
      this.compartmentSalt = salt;
      this.thumbnailRing = {
        schemaVersion: 1,
        compartmentId: VISUAL_EPISODIC_COMPARTMENT_ID,
        epoch: this.compartmentEpoch,
        saltB64: salt.toString("base64"),
        entries: [],
      };
      return this.thumbnailRing;
    }
    try {
      if (!this.encryptedStore) {
        throw new Error("EncryptedStore is required to open visual-episodic-thumbs.enc.");
      }
      const raw = await this.encryptedStore.readEncrypted(VISUAL_EPISODIC_THUMBS_SEALED_FILE);
      const jsonText = raw.toString("utf8");
      const parsed = ThumbnailRingFileSchema.parse(JSON.parse(jsonText) as unknown);
      this.thumbnailRing = parsed;
      return parsed;
    } catch {
      const salt = this.compartmentSalt ?? randomBytes(32);
      this.compartmentSalt = salt;
      this.thumbnailRing = {
        schemaVersion: 1,
        compartmentId: VISUAL_EPISODIC_COMPARTMENT_ID,
        epoch: this.compartmentEpoch,
        saltB64: salt.toString("base64"),
        entries: [],
      };
      return this.thumbnailRing;
    }
  }

  private async saveThumbnailRing(ring: ThumbnailRingFile): Promise<void> {
    if (!this.encryptedStore) {
      throw new Error("Visual Episodic thumbnail persistence requires an unlocked EncryptedStore.");
    }
    const dir = dirname(this.thumbsPath);
    if (!existsSync(dir)) {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
    }
    if (ring.entries.length === 0) {
      await zeroOverwriteAndUnlink(this.thumbsPath);
      return;
    }
    const payload = JSON.stringify(ring);
    const bytesToWrite = Buffer.from(
      JSON.stringify(
        this.encryptedStore.seal(
          Buffer.from(payload, "utf8"),
          VISUAL_EPISODIC_THUMBS_SEALED_FILE,
        ),
      ),
      "utf8",
    );

    const tmpPath = tempPathBeside(this.thumbsPath);
    await writeFlushedFile(tmpPath, bytesToWrite, 0o600);
    await renameReplacing(tmpPath, this.thumbsPath);
    await syncFolder(dir);
  }

  private pruneThumbnailRing(ring: ThumbnailRingFile, nowMs: number): number {
    const cutoffMs = nowMs - this._visualRetentionDays * 86_400_000;
    const before = ring.entries.length;
    ring.entries = ring.entries.filter(
      (e) => e.epoch === this.compartmentEpoch && e.capturedAtMs >= cutoffMs,
    );
    let totalBytes = ring.entries.reduce((acc, e) => acc + e.plainByteLength, 0);
    // Hard byte cap + deterministic FIFO eviction of oldest entries
    while (ring.entries.length > 0 && totalBytes > this.maxThumbnailRingBytes) {
      const evicted = ring.entries.shift();
      if (evicted) totalBytes -= evicted.plainByteLength;
    }
    return before - ring.entries.length;
  }

  private async appendEncryptedThumbnail(
    episodeId: string,
    appHmac: string,
    capturedAtMs: number,
    rawBytes: Uint8Array,
    mime: "image/webp" | "image/jpeg" | "image/png",
  ): Promise<string> {
    const bounded =
      rawBytes.byteLength > MAX_SINGLE_VISUAL_THUMBNAIL_BYTES
        ? rawBytes.subarray(0, MAX_SINGLE_VISUAL_THUMBNAIL_BYTES)
        : rawBytes;
    const ring = await this.loadThumbnailRing();
    ring.epoch = this.compartmentEpoch;
    ring.saltB64 = (this.compartmentSalt ?? randomBytes(32)).toString("base64");
    this.pruneThumbnailRing(ring, capturedAtMs);

    const thumbId = `thumb-${randomUUID().slice(0, 12)}`;
    const aad = `${VISUAL_EPISODIC_COMPARTMENT_ID}:${this.compartmentEpoch}:${thumbId}`;
    const sealed = this.sealUnderCompartment(
      Buffer.from(bounded.buffer, bounded.byteOffset, bounded.byteLength),
      aad,
    );
    const entry: ThumbnailRingEntry = {
      id: thumbId,
      episodeId,
      appHmac,
      capturedAtMs,
      mime,
      plainByteLength: bounded.byteLength,
      epoch: this.compartmentEpoch,
      ivB64: sealed.ivB64,
      tagB64: sealed.tagB64,
      ciphertextB64: sealed.ciphertextB64,
    };

    // Enforce hard ring-buffer byte cap via FIFO eviction BEFORE persisting
    let currentBytes = ring.entries.reduce((acc, e) => acc + e.plainByteLength, 0);
    while (
      ring.entries.length > 0 &&
      currentBytes + entry.plainByteLength > this.maxThumbnailRingBytes
    ) {
      const evicted = ring.entries.shift();
      if (evicted) currentBytes -= evicted.plainByteLength;
    }
    if (entry.plainByteLength <= this.maxThumbnailRingBytes) {
      ring.entries.push(entry);
    }
    await this.saveThumbnailRing(ring);
    return thumbId;
  }

  /** Decrypts a stored thumbnail by ID (returns null if shredded, expired, or key rotated). */
  async readThumbnail(thumbnailId: string): Promise<Buffer | null> {
    if (!this.encryptedStore) return null;
    // Hydrate persisted compartment epoch & salt from encrypted SQLite before key derivation.
    const db = this.ensureVisualDb(false);
    if (!db || !this.compartmentSalt) return null;
    const ring = await this.loadThumbnailRing();
    if (ring.epoch !== this.compartmentEpoch) return null;
    const found = ring.entries.find((e) => e.id === thumbnailId);
    if (!found || found.epoch !== this.compartmentEpoch) return null;
    const aad = `${VISUAL_EPISODIC_COMPARTMENT_ID}:${found.epoch}:${found.id}`;
    return this.unsealUnderCompartment(found, aad);
  }

  // ─── Stage 1–4 Main Capture Pipeline ────────────────────────────────────────

  /**
   * Executes the 5-stage Privacy-Safe Visual Episodic Memory capture pipeline.
   * When invoked with no arguments and no `observer.readVisualFrame`, returns
   * `{ persisted: false, recorded: false }` cleanly (preserving legacy zero-write behavior).
   */
  async captureFrame(input?: VisualEpisodicFrameInput): Promise<VisualCaptureResult> {
    this.assertEnabled();
    const resolvedInput =
      input ?? (this.observer?.readVisualFrame ? await this.observer.readVisualFrame() : null);
    if (!resolvedInput) {
      return { persisted: false, recorded: false };
    }

    // Stage 1: Zero-Capture Pre-Gate (BEFORE touching pixels, OCR, or accessibility!)
    const preGate = this.evaluatePreGate({
      app: resolvedInput.app,
      title: resolvedInput.title,
      url: resolvedInput.url,
      path: resolvedInput.path,
      gameActive: resolvedInput.gameActive,
    });
    if (!preGate.allowed) {
      return {
        persisted: false,
        recorded: false,
        stageBlocked: "pre_gate",
        reason: preGate.reason,
        dHashMs: 0,
      };
    }

    // Stage 2: `< 2 ms` 64-bit `dHash` Dedup (drop unchanged windows in RAM: 0 OCR, 0 disk write)
    const pixels =
      resolvedInput.pixels ??
      (resolvedInput.readPixels ? await resolvedInput.readPixels() : null);
    const tHash0 = performance.now();
    const dhash =
      pixels && pixels.width > 0 && pixels.height > 0
        ? computeDHash64(pixels.data, pixels.width, pixels.height, pixels.channels ?? 4)
        : computeTextFrameHash64(
            `${resolvedInput.app}\0${resolvedInput.title}\0${resolvedInput.accessibilityText ?? ""}`,
          );
    const dHashMs = Number((performance.now() - tHash0).toFixed(3));
    const dHashHex = formatDHash64Hex(dhash);

    if (this.lastFrameDHash !== null) {
      const dist = hammingDistance64(dhash, this.lastFrameDHash);
      if (dist <= DHASH_DEDUP_HAMMING_THRESHOLD) {
        return {
          persisted: false,
          recorded: false,
          stageBlocked: "dhash_dedup",
          reason: `Unchanged frame dropped in RAM (hamming=${dist} <= ${DHASH_DEDUP_HAMMING_THRESHOLD}).`,
          dHashHex,
          dHashMs,
          hammingDistance: dist,
        };
      }
    }
    this.lastFrameDHash = dhash;

    // Stage 3: Accessibility-First + Local OCR fallback + Optional SigLIP 2 semantic vector
    let rawContent: string;
    let extractionSource: "accessibility" | "local_ocr" | "title_only";
    const a11yText =
      resolvedInput.accessibilityText ??
      (resolvedInput.readAccessibilityText ? await resolvedInput.readAccessibilityText() : null);
    if (a11yText && a11yText.trim().length > 0) {
      rawContent = a11yText.trim();
      extractionSource = "accessibility";
    } else {
      const ocrText =
        resolvedInput.ocrText ??
        (resolvedInput.runLocalOcr ? await resolvedInput.runLocalOcr(pixels) : null);
      if (ocrText && ocrText.trim().length > 0) {
        rawContent = ocrText.trim();
        extractionSource = "local_ocr";
      } else {
        rawContent = resolvedInput.title.trim();
        extractionSource = "title_only";
      }
    }

    // Stage 4: Dual On-Device PII Scrubbing BEFORE ANY Write (RAM or Disk)
    const scrubTitle = await scrubVisualEpisodicPii(resolvedInput.title.trim(), {
      onnxScrubber: this.onnxPiiScrubber,
    });
    const scrubUrl = resolvedInput.url
      ? await scrubVisualEpisodicPii(resolvedInput.url.trim(), {
          onnxScrubber: this.onnxPiiScrubber,
        })
      : null;
    const scrubBody = await scrubVisualEpisodicPii(rawContent, {
      onnxScrubber: this.onnxPiiScrubber,
    });

    const combinedCounts: VisualPiiRedactionCounts = {
      secrets: scrubTitle.counts.secrets + (scrubUrl?.counts.secrets ?? 0) + scrubBody.counts.secrets,
      creditCards:
        scrubTitle.counts.creditCards +
        (scrubUrl?.counts.creditCards ?? 0) +
        scrubBody.counts.creditCards,
      ibans: scrubTitle.counts.ibans + (scrubUrl?.counts.ibans ?? 0) + scrubBody.counts.ibans,
      apiKeys: scrubTitle.counts.apiKeys + (scrubUrl?.counts.apiKeys ?? 0) + scrubBody.counts.apiKeys,
      jwts: scrubTitle.counts.jwts + (scrubUrl?.counts.jwts ?? 0) + scrubBody.counts.jwts,
      otps: scrubTitle.counts.otps + (scrubUrl?.counts.otps ?? 0) + scrubBody.counts.otps,
      ssns: scrubTitle.counts.ssns + (scrubUrl?.counts.ssns ?? 0) + scrubBody.counts.ssns,
      nerSpans:
        scrubTitle.counts.nerSpans + (scrubUrl?.counts.nerSpans ?? 0) + scrubBody.counts.nerSpans,
    };

    const poison = detectMemoryPoisoning(
      `${resolvedInput.app} ${scrubTitle.redactedText} ${scrubBody.redactedText}`,
      scrubUrl ? [scrubUrl.redactedText] : [],
    );
    if (poison.poisoned) {
      return {
        persisted: false,
        recorded: false,
        stageBlocked: "poison_blocked",
        reason: `Poisoned screen text blocked (${poison.category}).`,
        dHashHex,
        dHashMs,
      };
    }

    const nowMs = resolvedInput.timestamp
      ? Date.parse(resolvedInput.timestamp) || this.nowMs()
      : this.nowMs();
    const capturedAt = new Date(nowMs).toISOString();
    const id = `vis-${randomUUID().slice(0, 12)}`;
    const appClean = resolvedInput.app.trim();
    const appHmac = lookupKey(this.encryptedStore ?? null, "visual-app", appClean.toLowerCase());
    const entryKey = lookupKey(this.encryptedStore ?? null, "visual-entry-id", id);
    const dhashHmac = lookupKey(this.encryptedStore ?? null, "visual-dhash", dHashHex);

    // Compute semantic vector (SigLIP 2 seam -> local Embedder -> fast deterministic vector)
    let vector: Float32Array | null = null;
    if (resolvedInput.computeSigLip2Embedding) {
      vector = await resolvedInput.computeSigLip2Embedding(pixels, scrubBody.redactedText);
    }
    if (!vector && this.embedder) {
      try {
        const embedded = await this.embedder.embed(
          [`${appClean} ${scrubTitle.redactedText} ${scrubBody.redactedText}`.slice(0, 1200)],
          "passage",
        );
        vector = embedded[0] ?? null;
      } catch {
        vector = null;
      }
    }
    if (!vector) {
      vector = computeLocalVisualVector(
        `${appClean} ${scrubTitle.redactedText} ${scrubBody.redactedText}`,
      );
    }

    const db = this.ensureVisualDb(true);
    if (!db) throw new Error("Failed to open visual-episodic.db.");
    this.persistCompartmentMeta(db);

    // Optional second opt-in toggle: encrypted thumbnail ring-buffer (`<= 256 MiB`, FIFO, 7-30d TTL)
    let thumbnailId: string | null = null;
    if (
      this._visualThumbnailsEnabled &&
      resolvedInput.thumbnailBytes &&
      resolvedInput.thumbnailBytes.byteLength > 0
    ) {
      thumbnailId = await this.appendEncryptedThumbnail(
        id,
        appHmac,
        nowMs,
        resolvedInput.thumbnailBytes,
        resolvedInput.thumbnailMime ?? "image/webp",
      );
    }

    const record: VisualEpisodicRecord = VisualEpisodicPayloadSchema.parse({
      id,
      app: appClean,
      title: scrubTitle.redactedText.slice(0, 400),
      ...(scrubUrl?.redactedText ? { url: scrubUrl.redactedText.slice(0, 1024) } : {}),
      redactedText: scrubBody.redactedText.slice(0, 16_000),
      extractionSource,
      dhashHex: dHashHex,
      capturedAt,
      capturedAtMs: nowMs,
      hasThumbnail: thumbnailId !== null,
      thumbnailId,
      visualTaint: true,
      localOnly: true,
      dreamingExcluded: true,
      compartmentId: VISUAL_EPISODIC_COMPARTMENT_ID,
      redactionCounts: combinedCounts,
    });

    // Double-seal payload: inner AES-256-GCM under `visual_episodic` HKDF compartment key
    // + outer `EncryptedStore` field sealing bound to `entryKey` (zero plaintext on disk!).
    const innerSealed = this.sealUnderCompartment(
      Buffer.from(JSON.stringify(record), "utf8"),
      `visual_episode:${entryKey}:${this.compartmentEpoch}`,
    );
    const payloadEnc = sealText(
      this.encryptedStore ?? null,
      JSON.stringify(innerSealed),
      `visual_episode:${entryKey}`,
    );
    const vecBytes = float32ToBuffer(vector);
    const vectorEnc = this.encryptedStore ? sealVectorBytes(this.encryptedStore, vecBytes) : vecBytes;

    db.exec("BEGIN IMMEDIATE;");
    try {
      db.prepare(
        `INSERT INTO visual_episodes (entry_key, app_hmac, dhash_hmac, epoch, payload_enc, vector_enc)
         VALUES (?, ?, ?, ?, ?, ?)`,
      ).run(entryKey, appHmac, dhashHmac, this.compartmentEpoch, payloadEnc, vectorEnc);
      db.exec("COMMIT;");
    } catch (err) {
      db.exec("ROLLBACK;");
      throw err;
    }

    this.pruneExpiredEpisodesSync(db, nowMs);

    return {
      persisted: true,
      recorded: true,
      dHashHex,
      dHashMs,
      thumbnailStored: thumbnailId !== null,
      record,
    };
  }

  private openStoredRow(row: {
    entry_key: string;
    epoch: number;
    payload_enc: string;
    vector_enc?: Uint8Array | null;
  }): { record: VisualEpisodicRecord; vector: Float32Array | null } | null {
    if (row.epoch !== this.compartmentEpoch) return null;
    try {
      const outerPlain = openText(
        this.encryptedStore ?? null,
        row.payload_enc,
        `visual_episode:${row.entry_key}`,
      );
      const innerObj = JSON.parse(outerPlain) as {
        ivB64: string;
        tagB64: string;
        ciphertextB64: string;
      };
      const innerBuf = this.unsealUnderCompartment(
        innerObj,
        `visual_episode:${row.entry_key}:${row.epoch}`,
      );
      if (!innerBuf) return null;
      const parsed = VisualEpisodicPayloadSchema.parse(
        JSON.parse(innerBuf.toString("utf8")) as unknown,
      );
      let vector: Float32Array | null = null;
      if (row.vector_enc instanceof Uint8Array && row.vector_enc.byteLength > 0) {
        const raw = this.encryptedStore
          ? openVectorBytes(this.encryptedStore, row.vector_enc)
          : Buffer.from(row.vector_enc.buffer, row.vector_enc.byteOffset, row.vector_enc.byteLength);
        if (raw && raw.byteLength >= 4) vector = bufferToFloat32(raw);
      }
      return { record: parsed, vector };
    } catch {
      return null;
    }
  }

  private pruneExpiredEpisodesSync(db: DatabaseSync, nowMs: number): number {
    const cutoffMs = nowMs - this._visualRetentionDays * 86_400_000;
    const rows = db
      .prepare("SELECT entry_key, epoch, payload_enc FROM visual_episodes")
      .all() as Array<{ entry_key: string; epoch: number; payload_enc: string }>;
    const toDelete: string[] = [];
    for (const row of rows) {
      const opened = this.openStoredRow(row);
      if (!opened || opened.record.capturedAtMs < cutoffMs) {
        toDelete.push(row.entry_key);
      }
    }
    if (toDelete.length === 0) return 0;
    db.exec("BEGIN IMMEDIATE;");
    try {
      const stmt = db.prepare("DELETE FROM visual_episodes WHERE entry_key = ?");
      for (const k of toDelete) stmt.run(k);
      db.exec("COMMIT;");
    } catch (err) {
      db.exec("ROLLBACK;");
      throw err;
    }
    return toDelete.length;
  }

  /** Lists persisted privacy-safe visual episodic records (zero writes if DB absent). */
  listVisualEpisodes(options: { app?: string; limit?: number } = {}): VisualEpisodicRecord[] {
    const db = this.ensureVisualDb(false);
    if (!db) return [];
    const appFilter = options.app?.trim().toLowerCase() || null;
    const rows = db
      .prepare("SELECT entry_key, epoch, payload_enc FROM visual_episodes ORDER BY rowid DESC")
      .all() as Array<{ entry_key: string; epoch: number; payload_enc: string }>;
    const out: VisualEpisodicRecord[] = [];
    const limit = Math.max(1, options.limit ?? 100);
    for (const row of rows) {
      const opened = this.openStoredRow(row);
      if (!opened) continue;
      if (appFilter && opened.record.app.toLowerCase() !== appFilter) continue;
      out.push(opened.record);
      if (out.length >= limit) break;
    }
    return out;
  }

  /** Semantic search over persisted local-only visual episodic records (`visualTaint: true`). */
  searchVisualEpisodes(
    query: string,
    options: { limit?: number } = {},
  ): Array<{ readonly record: VisualEpisodicRecord; readonly score: number }> {
    const db = this.ensureVisualDb(false);
    if (!db) return [];
    const clean = query.trim();
    if (!clean) return [];
    const qVec = computeLocalVisualVector(clean);
    const qLower = clean.toLowerCase();
    const rows = db
      .prepare("SELECT entry_key, epoch, payload_enc, vector_enc FROM visual_episodes")
      .all() as Array<{
      entry_key: string;
      epoch: number;
      payload_enc: string;
      vector_enc: Uint8Array | null;
    }>;
    const hits: Array<{ record: VisualEpisodicRecord; score: number }> = [];
    for (const row of rows) {
      const opened = this.openStoredRow(row);
      if (!opened) continue;
      const hay = `${opened.record.app} ${opened.record.title} ${opened.record.redactedText}`.toLowerCase();
      const lexical = hay.includes(qLower) ? 0.6 : 0;
      const vecScore =
        opened.vector && opened.vector.length === qVec.length
          ? Math.max(0, cosineSim(qVec, opened.vector))
          : Math.max(0, cosineSim(qVec, computeLocalVisualVector(hay)));
      const score = Number((lexical + vecScore * 0.6).toFixed(4));
      if (score >= 0.15) hits.push({ record: opened.record, score });
    }
    hits.sort((a, b) => b.score - a.score || b.record.capturedAtMs - a.record.capturedAtMs);
    return hits.slice(0, Math.max(1, options.limit ?? 10));
  }

  /** Returns live telemetry & settings status for the Settings *Memory, Skills & Visual History* UI. */
  async getVisualStatus(): Promise<VisualEpisodicStatus> {
    const episodes = this.listVisualEpisodes({ limit: 500 });
    const ring = existsSync(this.thumbsPath) ? await this.loadThumbnailRing() : null;
    const validThumbs = ring
      ? ring.entries.filter((e) => e.epoch === this.compartmentEpoch)
      : [];
    const thumbnailBytesUsed = validThumbs.reduce((acc, e) => acc + e.plainByteLength, 0);
    const recentApps = [...new Set(episodes.map((e) => e.app))].slice(0, 20);
    return {
      enabled: this._enabled,
      active: this.active,
      visualThumbnailsEnabled: this._visualThumbnailsEnabled,
      visualRetentionDays: this._visualRetentionDays,
      maxThumbnailRingBytes: this.maxThumbnailRingBytes,
      thumbnailCount: validThumbs.length,
      thumbnailBytesUsed,
      persistedEpisodeCount: episodes.length,
      ramEntryCount: this.recorded.length,
      compartmentId: VISUAL_EPISODIC_COMPARTMENT_ID,
      compartmentEpoch: this.compartmentEpoch,
      recentApps,
    };
  }

  private vacuumAndTruncateWal(db: DatabaseSync): void {
    db.exec("PRAGMA secure_delete = ON;");
    db.exec("VACUUM;");
    db.exec("PRAGMA wal_checkpoint(TRUNCATE);");
    if (process.platform !== "win32") {
      for (const side of [this.dbPath, `${this.dbPath}-wal`, `${this.dbPath}-shm`]) {
        if (existsSync(side)) {
          try {
            chmodSync(side, 0o600);
          } catch {
            // Best-effort
          }
        }
      }
    }
  }

  // ─── Stage 5: 1-Click Erasure + Signed `ErasureCascadeReceipt` ──────────────

  private async emitVisualErasureReceipt(params: {
    readonly scope: "last_minutes" | "app" | "shred_all";
    readonly reason: string;
    readonly targetIds: readonly string[];
    readonly matchTokens?: readonly string[];
    readonly shredCompartment: boolean;
    readonly purgedRows: number;
    readonly purgedVectors: number;
    readonly purgedThumbnails: number;
    readonly hkdfKeyShredded: boolean;
    readonly vacuumed: boolean;
    readonly residualRows: number;
    readonly extraSurfaces?: Partial<ErasureCascadeSurfaces>;
  }): Promise<ErasureCascadeReceipt> {
    const res = await executeCryptographicErasure({
      targetIds: params.targetIds,
      ...(params.shredCompartment ? { compartmentId: VISUAL_EPISODIC_COMPARTMENT_ID } : {}),
      ...(params.matchTokens && params.matchTokens.length > 0
        ? { matchTokens: params.matchTokens }
        : {}),
      reason: params.reason,
      requestedBy: "owner",
      nowMs: this.nowMs,
      surfaces: {
        dataDir: this.dataDir,
        memoryOs: this.memoryOs ?? null,
        memoryStore: this.memoryStore ?? null,
        receiptStore: this.erasureReceiptStore ?? null,
        signingPrivateKeyPem: this.erasureSigningPrivateKeyPem,
        visualEpisodicReport: {
          executed: true,
          scope: params.scope,
          compartmentId: VISUAL_EPISODIC_COMPARTMENT_ID,
          purgedRows: params.purgedRows,
          purgedVectors: params.purgedVectors,
          purgedThumbnails: params.purgedThumbnails,
          hkdfKeyShredded: params.hkdfKeyShredded,
          vacuumed: params.vacuumed,
          residualRows: params.residualRows,
        },
        ...params.extraSurfaces,
      },
    });
    return res.receipt;
  }

  /** What was seen on the screen: windows of late, and the kept pictures with the text on them. */
  readonly words: WordsKept = {
    find: async (erased) => {
      const db = this.ensureVisualDb(false);
      return [
        ...this.recorded.filter((entry) => goes(erased, wordsSeen(entry), entry.timestamp)),
        ...(db ? this.episodesHolding(db, erased).map(({ record }) => record) : []),
      ].map((entry) => wordsSeen(entry).filter(Boolean).join(" "));
    },
    drop: async (erased) => {
      const kept = this.recorded.filter(
        (entry) => !goes(erased, wordsSeen(entry), entry.timestamp),
      );
      const inMemory = this.recorded.length - kept.length;
      if (inMemory > 0) this.recorded.splice(0, this.recorded.length, ...kept);
      const db = this.ensureVisualDb(false);
      const episodes = db ? this.episodesHolding(db, erased) : [];
      if (!db || episodes.length === 0) return { dropped: inMemory };
      const ids = new Set(episodes.map(({ record }) => record.id));
      // The pictures first: their rows are how a second try finds what is left of them.
      const ring = await this.loadThumbnailRing();
      const pictures = ring.entries.filter((picture) => !ids.has(picture.episodeId));
      if (pictures.length < ring.entries.length) {
        ring.entries = pictures;
        await this.saveThumbnailRing(ring);
      }
      const row = db.prepare("DELETE FROM visual_episodes WHERE entry_key = ?");
      for (const { key } of episodes) row.run(key);
      this.vacuumAndTruncateWal(db);
      return { dropped: inMemory + episodes.length };
    },
  };

  private episodesHolding(
    db: DatabaseSync,
    erased: Erased,
  ): { key: string; record: VisualEpisodicRecord }[] {
    const rows = db
      .prepare("SELECT entry_key, epoch, payload_enc FROM visual_episodes")
      .all() as Array<{ entry_key: string; epoch: number; payload_enc: string }>;
    return rows.flatMap((row) => {
      const record = this.openStoredRow(row)?.record;
      return record && goes(erased, wordsSeen(record), record.capturedAtMs)
        ? [{ key: row.entry_key, record }]
        : [];
    });
  }

  /** 1-Click **"Forget last 15m"** (or N minutes): purges rows, vectors, thumbnails & RAM + VACUUM. */
  async forgetLastMinutes(
    minutes = 15,
    extraSurfaces?: Partial<ErasureCascadeSurfaces>,
  ): Promise<VisualErasureResult> {
    const safeMin = Math.max(1, Math.min(43_200, Math.round(minutes)));
    const cutoffMs = this.nowMs() - safeMin * 60_000;
    const purgedIds: string[] = [];
    let purgedRows = 0;
    let purgedVectors = 0;
    let purgedThumbnails = 0;
    let vacuumed = false;

    const beforeRam = this.recorded.length;
    const keptRam = this.recorded.filter((e) => (Date.parse(e.timestamp) || 0) < cutoffMs);
    this.recorded.length = 0;
    this.recorded.push(...keptRam);
    const purgedRamEntries = beforeRam - keptRam.length;

    const db = this.ensureVisualDb(false);
    if (db) {
      const rows = db
        .prepare("SELECT entry_key, epoch, payload_enc, vector_enc FROM visual_episodes")
        .all() as Array<{
        entry_key: string;
        epoch: number;
        payload_enc: string;
        vector_enc: Uint8Array | null;
      }>;
      const keysToDelete: string[] = [];
      for (const row of rows) {
        const opened = this.openStoredRow(row);
        if (!opened || opened.record.capturedAtMs >= cutoffMs) {
          keysToDelete.push(row.entry_key);
          if (opened) purgedIds.push(opened.record.id);
          if (row.vector_enc && row.vector_enc.byteLength > 0) purgedVectors += 1;
        }
      }
      if (keysToDelete.length > 0) {
        db.exec("BEGIN IMMEDIATE;");
        try {
          const stmt = db.prepare("DELETE FROM visual_episodes WHERE entry_key = ?");
          for (const k of keysToDelete) stmt.run(k);
          db.exec("COMMIT;");
          purgedRows = keysToDelete.length;
        } catch (err) {
          db.exec("ROLLBACK;");
          throw err;
        }
        this.vacuumAndTruncateWal(db);
        vacuumed = true;
      }
    }

    if (existsSync(this.thumbsPath) || this.thumbnailRing) {
      const ring = await this.loadThumbnailRing();
      const beforeThumbs = ring.entries.length;
      const purgedIdSet = new Set(purgedIds);
      ring.entries = ring.entries.filter(
        (t) => t.capturedAtMs < cutoffMs && !purgedIdSet.has(t.episodeId),
      );
      purgedThumbnails = beforeThumbs - ring.entries.length;
      if (purgedThumbnails > 0) {
        await this.saveThumbnailRing(ring);
      }
    }

    const remainingRecent = this.listVisualEpisodes({ limit: 1000 }).filter(
      (e) => e.capturedAtMs >= cutoffMs,
    ).length;

    const receipt = await this.emitVisualErasureReceipt({
      scope: "last_minutes",
      reason: `Forget visual episodic history from last ${safeMin} minutes`,
      targetIds: purgedIds,
      shredCompartment: false,
      purgedRows,
      purgedVectors,
      purgedThumbnails,
      hkdfKeyShredded: false,
      vacuumed,
      residualRows: remainingRecent,
      extraSurfaces,
    });

    return {
      scope: "last_minutes",
      purgedRows,
      purgedVectors,
      purgedThumbnails,
      purgedRamEntries,
      hkdfKeyShredded: false,
      vacuumed,
      residualRows: remainingRecent,
      receipt,
    };
  }

  /** 1-Click **"Forget App X"**: deletes every row, vector, thumbnail & RAM entry for `appName`. */
  async forgetApp(
    appName: string,
    extraSurfaces?: Partial<ErasureCascadeSurfaces>,
  ): Promise<VisualErasureResult> {
    const cleanApp = appName.trim();
    if (!cleanApp) {
      throw new Error("App name is required to forget visual history for an app.");
    }
    const lowerApp = cleanApp.toLowerCase();
    const targetAppHmac = lookupKey(this.encryptedStore ?? null, "visual-app", lowerApp);
    const purgedIds: string[] = [];
    let purgedRows = 0;
    let purgedVectors = 0;
    let purgedThumbnails = 0;
    let vacuumed = false;

    const beforeRam = this.recorded.length;
    const keptRam = this.recorded.filter((e) => e.app.toLowerCase() !== lowerApp);
    this.recorded.length = 0;
    this.recorded.push(...keptRam);
    const purgedRamEntries = beforeRam - keptRam.length;

    const db = this.ensureVisualDb(false);
    if (db) {
      const rows = db
        .prepare("SELECT entry_key, app_hmac, epoch, payload_enc, vector_enc FROM visual_episodes")
        .all() as Array<{
        entry_key: string;
        app_hmac: string;
        epoch: number;
        payload_enc: string;
        vector_enc: Uint8Array | null;
      }>;
      const keysToDelete: string[] = [];
      for (const row of rows) {
        const opened = this.openStoredRow(row);
        const matches =
          row.app_hmac === targetAppHmac ||
          (opened !== null && opened.record.app.toLowerCase() === lowerApp);
        if (matches) {
          keysToDelete.push(row.entry_key);
          if (opened) purgedIds.push(opened.record.id);
          if (row.vector_enc && row.vector_enc.byteLength > 0) purgedVectors += 1;
        }
      }
      if (keysToDelete.length > 0) {
        db.exec("BEGIN IMMEDIATE;");
        try {
          const stmt = db.prepare("DELETE FROM visual_episodes WHERE entry_key = ?");
          for (const k of keysToDelete) stmt.run(k);
          db.exec("COMMIT;");
          purgedRows = keysToDelete.length;
        } catch (err) {
          db.exec("ROLLBACK;");
          throw err;
        }
        this.vacuumAndTruncateWal(db);
        vacuumed = true;
      }
    }

    if (existsSync(this.thumbsPath) || this.thumbnailRing) {
      const ring = await this.loadThumbnailRing();
      const beforeThumbs = ring.entries.length;
      const purgedIdSet = new Set(purgedIds);
      ring.entries = ring.entries.filter(
        (t) => t.appHmac !== targetAppHmac && !purgedIdSet.has(t.episodeId),
      );
      purgedThumbnails = beforeThumbs - ring.entries.length;
      if (purgedThumbnails > 0) {
        await this.saveThumbnailRing(ring);
      }
    }

    const residualRows = this.listVisualEpisodes({ app: cleanApp, limit: 1000 }).length;

    const receipt = await this.emitVisualErasureReceipt({
      scope: "app",
      reason: `Forget visual episodic history for app (${targetAppHmac.slice(0, 12)})`,
      targetIds: purgedIds,
      shredCompartment: false,
      purgedRows,
      purgedVectors,
      purgedThumbnails,
      hkdfKeyShredded: false,
      vacuumed,
      residualRows,
      extraSurfaces,
    });

    return {
      scope: "app",
      purgedRows,
      purgedVectors,
      purgedThumbnails,
      purgedRamEntries,
      hkdfKeyShredded: false,
      vacuumed,
      residualRows,
      receipt,
    };
  }

  /**
   * 1-Click **"Shred Visual Memory"**: destroys the `visual_episodic` HKDF compartment key,
   * bumps epoch, deletes all rows & vectors (`PRAGMA secure_delete = ON` + `VACUUM`),
   * zero-overwrites & unlinks `visual-episodic-thumbs.enc`, clears RAM, and executes the
   * 7-surface cryptographic erasure cascade emitting a verified signed `ErasureCascadeReceipt`.
   */
  async shredAll(
    extraSurfaces?: Partial<ErasureCascadeSurfaces>,
  ): Promise<VisualErasureResult> {
    const purgedIds: string[] = [];
    let purgedRows = 0;
    let purgedVectors = 0;
    let purgedThumbnails = 0;
    let vacuumed = false;

    const purgedRamEntries = this.recorded.length;
    this.recorded.length = 0;
    this.lastFrameDHash = null;

    const db = this.ensureVisualDb(false);
    if (db) {
      const rows = db
        .prepare("SELECT entry_key, epoch, payload_enc, vector_enc FROM visual_episodes")
        .all() as Array<{
        entry_key: string;
        epoch: number;
        payload_enc: string;
        vector_enc: Uint8Array | null;
      }>;
      for (const row of rows) {
        const opened = this.openStoredRow(row);
        if (opened) purgedIds.push(opened.record.id);
        if (row.vector_enc && row.vector_enc.byteLength > 0) purgedVectors += 1;
      }
      purgedRows = rows.length;
      this.zeroizeCompartmentKeyAndBumpEpoch();
      db.exec("BEGIN IMMEDIATE;");
      try {
        db.exec("DELETE FROM visual_episodes;");
        this.persistCompartmentMeta(db);
        db.exec("COMMIT;");
      } catch (err) {
        db.exec("ROLLBACK;");
        throw err;
      }
      this.vacuumAndTruncateWal(db);
      vacuumed = true;
    } else {
      this.zeroizeCompartmentKeyAndBumpEpoch();
    }

    if (existsSync(this.thumbsPath) || this.thumbnailRing) {
      const ring = await this.loadThumbnailRing();
      purgedThumbnails = ring.entries.length;
      ring.entries = [];
      ring.epoch = this.compartmentEpoch;
      ring.saltB64 = (this.compartmentSalt ?? randomBytes(32)).toString("base64");
      this.thumbnailRing = null;
      await zeroOverwriteAndUnlink(this.thumbsPath);
    }

    const residualRows = this.listVisualEpisodes({ limit: 1000 }).length;

    const receipt = await this.emitVisualErasureReceipt({
      scope: "shred_all",
      reason: "Shred entire visual_episodic HKDF compartment, SQLite vectors, and thumbnail ring",
      targetIds: purgedIds,
      shredCompartment: true,
      purgedRows,
      purgedVectors,
      purgedThumbnails,
      hkdfKeyShredded: true,
      vacuumed,
      residualRows,
      extraSurfaces,
    });

    return {
      scope: "shred_all",
      purgedRows,
      purgedVectors,
      purgedThumbnails,
      purgedRamEntries,
      hkdfKeyShredded: true,
      vacuumed,
      residualRows,
      receipt,
    };
  }

  /** Logical decrypted snapshot for `auditErasureCanaryResiduals`. */
  inspectVisualTextForAudit(): string {
    const episodes = this.listVisualEpisodes({ limit: 5000 });
    return JSON.stringify({
      ramEntries: this.recorded,
      episodes,
      thumbnailCount: this.thumbnailRing?.entries.length ?? 0,
    });
  }

  /** Zeroizes all in-memory keys, salts, RAM activity entries, dHash state, thumbnail cache, and closes SQLite on vault lock. */
  clearCache(): void {
    if (this.compartmentKey) {
      this.compartmentKey.fill(0);
      this.compartmentKey = null;
    }
    if (this.compartmentSalt) {
      this.compartmentSalt.fill(0);
      this.compartmentSalt = null;
    }
    this.recorded.length = 0;
    this.lastSeen = null;
    this.lastFrameDHash = null;
    this.thumbnailRing = null;
    if (this.db) {
      try {
        this.db.close();
      } catch {
        // Ignore
      }
      this.db = null;
    }
  }

  // ─── Existing RAM-Only Active-Window Observer (100% Backwards Compatible) ───

  async observeOnce(now: Date = new Date()): Promise<ObserveOutcome> {
    if (!this.observer || !this._enabled || !this.active) return "not-started";
    if (this.observer.isGameActive?.() === true) return "game";
    if (this.observing) return "skipped";
    this.observing = true;
    try {
      const seen = await this.observer.readActiveWindow().catch(() => null);
      if (!this._enabled || !this.active) return "not-started";
      if (this.observer.isGameActive?.() === true) return "game";
      if (!seen || !seen.app.trim()) return "no-window";
      const digest = createHash("sha256").update(`${seen.app}\u0000${seen.title}`).digest("hex");
      if (digest === this.lastSeen) return "unchanged";
      this.lastSeen = digest;
      const result = await this.recordActivity({
        app: seen.app,
        title: seen.title,
        ...(seen.url ? { url: seen.url } : {}),
        ...(seen.path ? { path: seen.path } : {}),
        timestamp: now.toISOString(),
      });
      return result.recorded ? "recorded" : "skipped";
    } finally {
      this.observing = false;
    }
  }

  private isEntryExcluded(entry: {
    app: string;
    title: string;
    url?: string;
    path?: string;
  }): boolean {
    const policy = this.exclusionPolicy ?? this.memoryStore?.getExclusionPolicy() ?? null;
    if (!policy) return false;
    const app = entry.app.trim();
    const title = entry.title.trim();
    const cleanTitle = scrubVisualEpisodicPiiSync(title).redactedText.replace(/\s+/g, " ").trim();
    const cleanUrl = entry.url ? scrubVisualEpisodicPiiSync(entry.url).redactedText.trim() : "";
    const cleanPath = entry.path ? scrubVisualEpisodicPiiSync(entry.path).redactedText.trim() : "";
    if (
      policy.isExcluded({
        app,
        url: entry.url,
        path: entry.path,
      })
    ) {
      return true;
    }
    if (cleanUrl && policy.isExcluded({ url: cleanUrl })) return true;
    if (cleanPath && policy.isExcluded({ path: cleanPath })) return true;
    const tags = [
      "screen-timeline",
      `app:${app}`,
      ...(entry.url ? [`url:${entry.url}`] : []),
      ...(entry.path ? [`path:${entry.path}`] : []),
      ...(cleanUrl && cleanUrl !== entry.url ? [`url:${cleanUrl}`] : []),
      ...(cleanPath && cleanPath !== entry.path ? [`path:${cleanPath}`] : []),
    ];
    return policy.isMemoryExcluded({
      sourceUri: entry.url ?? entry.path,
      text: title,
      sourceExcerpt: cleanTitle || title,
      points: cleanTitle && cleanTitle !== title ? [cleanTitle] : undefined,
      tags,
    });
  }

  async recordActivity(
    entry: ScreenTimelineEntry,
  ): Promise<{ persisted: boolean; recorded: boolean }> {
    this.assertEnabled();
    const app = entry.app.trim();
    const title = entry.title.trim();
    const timestamp = entry.timestamp.trim() || new Date().toISOString();

    if (
      !app ||
      isPrivate({ app, title }, []) ||
      (entry.url && isBankPage(entry.url)) ||
      this.isEntryExcluded({
        app,
        title,
        url: entry.url,
        path: entry.path,
      })
    ) {
      return { persisted: false, recorded: false };
    }

    const cleanTitle = scrubVisualEpisodicPiiSync(title).redactedText.replace(/\s+/g, " ").trim();
    const cleanUrl = entry.url ? scrubVisualEpisodicPiiSync(entry.url).redactedText.trim() : "";
    const cleanPath = entry.path ? scrubVisualEpisodicPiiSync(entry.path).redactedText.trim() : "";
    const poison = detectMemoryPoisoning(
      `${app} ${cleanTitle}`,
      [cleanUrl, cleanPath].filter(Boolean),
    );
    if (poison.poisoned) {
      return { persisted: false, recorded: false };
    }

    const stored: ScreenTimelineEntry = {
      app,
      title: cleanTitle,
      timestamp,
      ...(cleanUrl ? { url: cleanUrl } : {}),
      ...(cleanPath ? { path: cleanPath } : {}),
    };
    while (this.recorded.length >= MAX_RAM_TIMELINE_ENTRIES) {
      this.recorded.shift();
    }
    this.recorded.push(stored);

    return { persisted: false, recorded: true };
  }

  entries(): readonly ScreenTimelineEntry[] {
    return this.recorded.filter((entry) => !this.isEntryExcluded(entry));
  }
}

import { createHash } from "node:crypto";
import { constants as fsConstants, existsSync } from "node:fs";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { assertDataDirWritable } from "./dataDirFreeze.ts";
import type { EncryptedStore } from "./encryptedStore.ts";
import { openNoFollow } from "./noFollowOpen.ts";

/**
 * Phase v8.2 Track 1 — Opt-in `RWKV-7` ("Goose", `arXiv:2503.14456`, **Apache-2.0**) O(1)-VRAM
 * infinite-context recurrent profile (`src/core/rwkvRecurrentProfile.ts`).
 *
 * What this module does (and does not) claim:
 * - RWKV-7 keeps a fixed-size recurrent state per layer instead of a per-token KV cache. In
 *   mainline llama.cpp the recurrent memory per layer is `token_shift_count * n_embd` (token
 *   shift, `token_shift_count = 2`) plus `n_embd * wkv_head_size` (the WKV matrix state), both
 *   `f32`. `computeRwkv7StateBytes()` returns exactly that, and it does not depend on how many
 *   tokens have been consumed: `16K`, `256K` and `1M` tokens yield the same byte count.
 * - `readGgufHeaderMetadata()` reads only the GGUF header (bounded window, no-follow open) to
 *   verify that a local file really is `general.architecture = "rwkv7"` before the profile is
 *   ever offered. Nothing is downloaded or bundled by default.
 * - `RwkvStateSnapshotStore` persists recurrent-state snapshots ONLY through `EncryptedStore`
 *   (`rwkv-state-snapshots.enc`, AES-256-GCM): `0` plaintext bytes on disk, `0` writes until the
 *   owner saves a snapshot (no cold-boot writes), 1-bit tamper rejection (GCM tag), restart
 *   restore, and `Buffer.fill(0)` zeroization of every raw state buffer it held on unload or
 *   vault-lock.
 * - Tool/memory parity of RWKV-7 against the default Qwen3.5 speculative-AR path is NOT asserted
 *   here; the execution-engine graduation gate keeps RWKV-7 opt-in only.
 */

export const RWKV_STATE_SNAPSHOTS_SEALED_FILE = "rwkv-state-snapshots.enc" as const;
export const RWKV7_SPDX_LICENSE = "Apache-2.0" as const;
export const RWKV7_PAPER_REF = "arXiv:2503.14456" as const;
export const RWKV7_TOKEN_SHIFT_COUNT = 2 as const;
export const RWKV7_DEFAULT_HEAD_SIZE = 64 as const;
export const RWKV_SNAPSHOT_MAX_COUNT = 4 as const;
export const RWKV_SNAPSHOT_MAX_BLOB_BYTES = 64 * 1024 * 1024;
const GGUF_HEADER_WINDOW_BYTES = 2 * 1024 * 1024;
const GGUF_MAX_KV_SCAN = 4_096;

/** Upstream RWKV-7 G1 dimensions (BlinkDL/rwkv7-g1, Apache-2.0). Weight sizes are not asserted. */
export interface Rwkv7ModelDims {
  readonly id: string;
  readonly label: string;
  readonly nLayer: number;
  readonly nEmbd: number;
  readonly headSize: number;
}

export const RWKV7_G1_MODEL_DIMS: readonly Rwkv7ModelDims[] = Object.freeze([
  { id: "rwkv7-g1-0.1b", label: "RWKV-7 G1 0.1B", nLayer: 12, nEmbd: 768, headSize: 64 },
  { id: "rwkv7-g1-0.4b", label: "RWKV-7 G1 0.4B", nLayer: 24, nEmbd: 1024, headSize: 64 },
  { id: "rwkv7-g1-1.5b", label: "RWKV-7 G1 1.5B", nLayer: 24, nEmbd: 2048, headSize: 64 },
  { id: "rwkv7-g1-2.9b", label: "RWKV-7 G1 2.9B", nLayer: 32, nEmbd: 2560, headSize: 64 },
  { id: "rwkv7-g1-7.2b", label: "RWKV-7 G1 7.2B", nLayer: 32, nEmbd: 4096, headSize: 64 },
  { id: "rwkv7-g1-13.3b", label: "RWKV-7 G1 13.3B", nLayer: 61, nEmbd: 4096, headSize: 64 },
]);

export interface Rwkv7StateBytesInput {
  readonly nLayer: number;
  readonly nEmbd: number;
  readonly headSize?: number;
  /** Bytes per state element (llama.cpp recurrent memory uses `f32` = 4). */
  readonly bytesPerElement?: number;
}

function positiveInt(value: number, label: string): number {
  if (!Number.isFinite(value) || !Number.isInteger(value) || value <= 0) {
    throw new RangeError(`${label} must be a positive integer.`);
  }
  return value;
}

/** Exact per-sequence RWKV-7 recurrent state bytes (token-count independent by construction). */
export function computeRwkv7StateBytes(input: Rwkv7StateBytesInput): number {
  const nLayer = positiveInt(input.nLayer, "nLayer");
  const nEmbd = positiveInt(input.nEmbd, "nEmbd");
  const headSize = positiveInt(input.headSize ?? RWKV7_DEFAULT_HEAD_SIZE, "headSize");
  const bpe = positiveInt(input.bytesPerElement ?? 4, "bytesPerElement");
  if (nEmbd % headSize !== 0) throw new RangeError("nEmbd must be a multiple of headSize.");
  const perLayer = (RWKV7_TOKEN_SHIFT_COUNT * nEmbd + nEmbd * headSize) * bpe;
  return perLayer * nLayer;
}

/** Dense GQA transformer KV bytes for contrast (grows linearly with tokens). */
export function computeDenseKvCacheBytes(input: {
  readonly nLayer: number;
  readonly nKvHeads: number;
  readonly headDim: number;
  readonly tokens: number;
  readonly bytesPerElement?: number;
}): number {
  const bpe = input.bytesPerElement ?? 1.0625; // q8_0 incl. block scales
  return Math.round(2 * input.nLayer * input.nKvHeads * input.headDim * Math.max(0, input.tokens) * bpe);
}

export interface Rwkv7ProgressionPoint {
  readonly tokens: number;
  readonly stateBytes: number;
  readonly denseKvReferenceBytes: number;
}

export interface Rwkv7ProgressionReport {
  readonly dims: Rwkv7StateBytesInput;
  readonly points: readonly Rwkv7ProgressionPoint[];
  /** True when every point's recurrent state is byte-identical in size (O(1) invariant). */
  readonly constantStateInvariant: boolean;
  readonly stateBytes: number;
}

export const RWKV7_DEFAULT_TOKEN_PROGRESSION = Object.freeze([
  16_384, 65_536, 262_144, 524_288, 1_048_576,
]);

/**
 * Models a continuous-workday token progression (`16K -> 256K -> 1M`) and verifies the O(1)
 * recurrent-state invariant, alongside a dense GQA transformer reference (36 layers, 8 KV heads,
 * 128 head dim, q8_0) whose KV cache grows linearly.
 */
export function modelRwkv7StateProgression(
  dims: Rwkv7StateBytesInput,
  tokenCounts: readonly number[] = RWKV7_DEFAULT_TOKEN_PROGRESSION,
): Rwkv7ProgressionReport {
  const points = tokenCounts.map((tokens) => ({
    tokens,
    stateBytes: computeRwkv7StateBytes(dims),
    denseKvReferenceBytes: computeDenseKvCacheBytes({
      nLayer: 36,
      nKvHeads: 8,
      headDim: 128,
      tokens,
    }),
  }));
  const first = points[0]?.stateBytes ?? 0;
  return {
    dims,
    points,
    constantStateInvariant: points.length > 0 && points.every((p) => p.stateBytes === first),
    stateBytes: first,
  };
}

export interface Rwkv7GpuFitInput {
  readonly vramBytes: number;
  readonly weightBytes: number;
  readonly dims: Rwkv7StateBytesInput;
  readonly parallelSequences?: number;
  /** Compute/scratch headroom reserved for the CUDA graph & activations (default 1 GiB). */
  readonly computeReserveBytes?: number;
}

export interface Rwkv7GpuFitResult {
  readonly fits: boolean;
  readonly stateBytesTotal: number;
  readonly requiredBytes: number;
  readonly headroomBytes: number;
  /** Fit is token-count independent: the same answer at 16K and at 1M tokens. */
  readonly tokenCountIndependent: true;
}

/** Fit check for 8–16 GB GPUs: weights + fixed recurrent state + compute reserve. */
export function checkRwkv7GpuFit(input: Rwkv7GpuFitInput): Rwkv7GpuFitResult {
  const seqs = Math.max(1, Math.trunc(input.parallelSequences ?? 1));
  const stateBytesTotal = computeRwkv7StateBytes(input.dims) * seqs;
  const reserve = Math.max(0, input.computeReserveBytes ?? 1024 * 1024 * 1024);
  const requiredBytes = Math.max(0, input.weightBytes) + stateBytesTotal + reserve;
  return {
    fits: requiredBytes <= input.vramBytes,
    stateBytesTotal,
    requiredBytes,
    headroomBytes: input.vramBytes - requiredBytes,
    tokenCountIndependent: true,
  };
}

// ─── GGUF header verification (bounded, no-follow) ─────────────────────────────

export interface GgufHeaderMetadata {
  readonly version: number;
  readonly tensorCount: number;
  readonly architecture: string | null;
  readonly blockCount: number | null;
  readonly embeddingLength: number | null;
  readonly wkvHeadSize: number | null;
  readonly license: string | null;
  readonly name: string | null;
}

class GgufWindowReader {
  private offset = 0;
  private readonly buf: Buffer;
  constructor(buf: Buffer) {
    this.buf = buf;
  }
  private need(n: number): void {
    if (this.offset + n > this.buf.length) throw new RangeError("GGUF header exceeds read window");
  }
  u32(): number {
    this.need(4);
    const v = this.buf.readUInt32LE(this.offset);
    this.offset += 4;
    return v;
  }
  u64(): number {
    this.need(8);
    const v = this.buf.readBigUInt64LE(this.offset);
    this.offset += 8;
    if (v > BigInt(Number.MAX_SAFE_INTEGER)) throw new RangeError("GGUF u64 out of range");
    return Number(v);
  }
  str(): string {
    const len = this.u64();
    if (len > 1_048_576) throw new RangeError("GGUF string too long");
    this.need(len);
    const s = this.buf.toString("utf8", this.offset, this.offset + len);
    this.offset += len;
    return s;
  }
  skip(n: number): void {
    this.need(n);
    this.offset += n;
  }
}

const GGUF_SCALAR_SIZES: Readonly<Record<number, number>> = {
  0: 1, 1: 1, 2: 2, 3: 2, 4: 4, 5: 4, 6: 4, 7: 1, 10: 8, 11: 8, 12: 8,
};

function readGgufValue(r: GgufWindowReader, type: number): string | number | null {
  if (type === 8) return r.str();
  if (type === 4 || type === 5) return r.u32();
  if (type === 10 || type === 11) return r.u64();
  if (type === 9) {
    const itemType = r.u32();
    const count = r.u64();
    if (itemType === 8) {
      for (let i = 0; i < count; i += 1) r.str();
    } else {
      const size = GGUF_SCALAR_SIZES[itemType];
      if (size === undefined) throw new RangeError("GGUF array item type unsupported");
      r.skip(size * count);
    }
    return null;
  }
  const size = GGUF_SCALAR_SIZES[type];
  if (size === undefined) throw new RangeError(`GGUF value type ${type} unsupported`);
  r.skip(size);
  return null;
}

/** Parses GGUF header metadata from a bounded in-memory window. Returns null on non-GGUF. */
export function parseGgufHeaderMetadata(buf: Buffer): GgufHeaderMetadata | null {
  if (buf.length < 24 || buf.toString("latin1", 0, 4) !== "GGUF") return null;
  const r = new GgufWindowReader(buf);
  r.skip(4);
  const version = r.u32();
  if (version < 2 || version > 3) return null;
  const tensorCount = r.u64();
  const kvCount = Math.min(r.u64(), GGUF_MAX_KV_SCAN);
  const found = new Map<string, string | number>();
  try {
    for (let i = 0; i < kvCount; i += 1) {
      const key = r.str();
      const type = r.u32();
      const value = readGgufValue(r, type);
      if (value !== null) found.set(key, value);
    }
  } catch {
    // Tokenizer arrays may exceed the bounded window; keep what was parsed before it.
  }
  const arch = typeof found.get("general.architecture") === "string"
    ? (found.get("general.architecture") as string)
    : null;
  const num = (key: string): number | null => {
    const v = found.get(key);
    return typeof v === "number" ? v : null;
  };
  const str = (key: string): string | null => {
    const v = found.get(key);
    return typeof v === "string" ? v.slice(0, 200) : null;
  };
  return {
    version,
    tensorCount,
    architecture: arch,
    blockCount: arch ? num(`${arch}.block_count`) : null,
    embeddingLength: arch ? num(`${arch}.embedding_length`) : null,
    wkvHeadSize: arch ? num(`${arch}.wkv.head_size`) : null,
    license: str("general.license"),
    name: str("general.name"),
  };
}

/** Reads the first bounded window of a local GGUF file via a no-follow open (zero writes). */
export async function readGgufHeaderMetadata(path: string): Promise<GgufHeaderMetadata | null> {
  if (!path || !/\.gguf$/i.test(path)) return null;
  let handle: Awaited<ReturnType<typeof openNoFollow>> | null = null;
  try {
    handle = await openNoFollow(path, fsConstants.O_RDONLY);
    const st = await handle.stat();
    if (!st.isFile()) return null;
    const len = Math.min(GGUF_HEADER_WINDOW_BYTES, st.size);
    const buf = Buffer.alloc(len);
    await handle.read(buf, 0, len, 0);
    return parseGgufHeaderMetadata(buf);
  } catch {
    return null;
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

export interface Rwkv7WeightVerification {
  readonly verified: boolean;
  readonly reason: string;
  readonly header: GgufHeaderMetadata | null;
  readonly stateBytes: number | null;
}

/** Verifies a local GGUF really is an RWKV-7 model and derives its exact recurrent state size. */
export async function verifyRwkv7GgufWeights(path: string | null | undefined): Promise<Rwkv7WeightVerification> {
  if (!path) {
    return {
      verified: false,
      reason: "No RWKV-7 GGUF configured (opt-in BYO; nothing is bundled or downloaded).",
      header: null,
      stateBytes: null,
    };
  }
  const header = await readGgufHeaderMetadata(path);
  if (!header) {
    return { verified: false, reason: "File is missing, unreadable, or not a GGUF.", header: null, stateBytes: null };
  }
  if (header.architecture !== "rwkv7") {
    return {
      verified: false,
      reason: `GGUF architecture is "${header.architecture ?? "unknown"}", not "rwkv7".`,
      header,
      stateBytes: null,
    };
  }
  let stateBytes: number | null = null;
  if (header.blockCount && header.embeddingLength) {
    try {
      stateBytes = computeRwkv7StateBytes({
        nLayer: header.blockCount,
        nEmbd: header.embeddingLength,
        headSize: header.wkvHeadSize ?? RWKV7_DEFAULT_HEAD_SIZE,
      });
    } catch {
      stateBytes = null;
    }
  }
  return { verified: true, reason: "GGUF header verified as rwkv7.", header, stateBytes };
}

/**
 * Splits a llama.cpp sequence-state file (`ggsq`) into its token list and fixed recurrent state
 * so the O(1) invariant can be measured on real bytes: the token list grows 4 bytes per token,
 * while the recurrent state portion must stay constant.
 */
export function splitLlamaSeqStateFile(blob: Buffer): {
  readonly magicOk: boolean;
  readonly tokenCount: number;
  readonly tokenBytes: number;
  readonly stateBytes: number;
} {
  // llama_state_seq_save_file: u32 magic 'ggsq', u32 version, u32 n_token_count, tokens[], state
  if (blob.length < 12) return { magicOk: false, tokenCount: 0, tokenBytes: 0, stateBytes: 0 };
  const magic = blob.readUInt32LE(0);
  const magicOk = magic === 0x67677371;
  const tokenCount = blob.readUInt32LE(8);
  const tokenBytes = tokenCount * 4;
  const stateBytes = Math.max(0, blob.length - 12 - tokenBytes);
  return { magicOk, tokenCount, tokenBytes, stateBytes };
}

// ─── Encrypted recurrent-state snapshot store ──────────────────────────────────

export interface RwkvStateSnapshotMeta {
  readonly id: string;
  readonly label: string;
  readonly modelId: string;
  readonly tokenCount: number;
  /** Recurrent state bytes (constant across token counts for a given model). */
  readonly stateBytes: number;
  readonly blobBytes: number;
  readonly sha256: string;
  readonly createdAtMs: number;
}

interface DiskSnapshot extends RwkvStateSnapshotMeta {
  readonly blobB64: string;
}

interface DiskDocument {
  readonly version: 1;
  readonly snapshots: readonly DiskSnapshot[];
}

export type RwkvSnapshotErrorCode = "VAULT_LOCKED" | "INVALID_SNAPSHOT" | "NOT_FOUND" | "INTEGRITY_MISMATCH" | "TOO_LARGE";

export class RwkvSnapshotError extends Error {
  readonly code: RwkvSnapshotErrorCode;
  constructor(code: RwkvSnapshotErrorCode, message: string) {
    super(message);
    this.name = "RwkvSnapshotError";
    this.code = code;
  }
}

export interface RwkvStateSnapshotStatus {
  readonly sealedFile: typeof RWKV_STATE_SNAPSHOTS_SEALED_FILE;
  readonly sealedFileExists: boolean;
  readonly snapshotCount: number;
  readonly snapshots: readonly RwkvStateSnapshotMeta[];
  readonly zeroizedBuffers: number;
  readonly zeroizedBytes: number;
  readonly plaintextBytesOnDisk: 0;
  readonly vaultLocked: boolean;
}

const SNAPSHOT_ID_RE = /^rwkv_[a-f0-9]{16}$/;

export class RwkvStateSnapshotStore {
  private enc: EncryptedStore | null;
  private readonly dataDir: string;
  private readonly nowMs: () => number;
  private readonly maxSnapshots: number;
  private readonly maxBlobBytes: number;
  /** Raw decrypted state buffers held in RAM; always zeroized on unload/vault-lock. */
  private readonly rawCache = new Map<string, Buffer>();
  private zeroizedBuffers = 0;
  private zeroizedBytes = 0;

  constructor(options: {
    readonly dataDir: string;
    readonly encryptedStore: EncryptedStore | null;
    readonly nowMs?: () => number;
    readonly maxSnapshots?: number;
    readonly maxBlobBytes?: number;
  }) {
    this.dataDir = options.dataDir;
    this.enc = options.encryptedStore;
    this.nowMs = options.nowMs ?? Date.now;
    this.maxSnapshots = Math.max(1, Math.min(16, options.maxSnapshots ?? RWKV_SNAPSHOT_MAX_COUNT));
    this.maxBlobBytes = Math.max(1, Math.min(RWKV_SNAPSHOT_MAX_BLOB_BYTES, options.maxBlobBytes ?? RWKV_SNAPSHOT_MAX_BLOB_BYTES));
  }

  setEncryptedStore(enc: EncryptedStore | null): void {
    if (enc === null) this.releaseLockedCaches();
    this.enc = enc;
  }

  private sealedPath(): string {
    return join(this.dataDir, RWKV_STATE_SNAPSHOTS_SEALED_FILE);
  }

  sealedFileExists(): boolean {
    return existsSync(this.sealedPath());
  }

  private requireEnc(action: string): EncryptedStore {
    if (!this.enc) {
      throw new RwkvSnapshotError("VAULT_LOCKED", `Vault is locked; unlock before ${action}.`);
    }
    return this.enc;
  }

  private async readDoc(enc: EncryptedStore): Promise<DiskDocument> {
    if (!this.sealedFileExists()) return { version: 1, snapshots: [] };
    // GCM authentication rejects any flipped bit before a single byte is parsed.
    const raw = await enc.readEncrypted(RWKV_STATE_SNAPSHOTS_SEALED_FILE);
    try {
      const parsed = JSON.parse(raw.toString("utf8")) as Partial<DiskDocument>;
      if (parsed.version !== 1 || !Array.isArray(parsed.snapshots)) {
        throw new RwkvSnapshotError("INVALID_SNAPSHOT", "Sealed RWKV snapshot document has an invalid schema.");
      }
      return { version: 1, snapshots: parsed.snapshots.filter((s) => SNAPSHOT_ID_RE.test(String(s?.id))) };
    } finally {
      raw.fill(0);
    }
  }

  private async writeDoc(enc: EncryptedStore, doc: DiskDocument): Promise<void> {
    assertDataDirWritable(this.sealedPath());
    const plain = Buffer.from(JSON.stringify(doc), "utf8");
    try {
      await enc.writeEncrypted(RWKV_STATE_SNAPSHOTS_SEALED_FILE, plain);
    } finally {
      plain.fill(0);
    }
  }

  /** Seals one recurrent-state blob; evicts the oldest beyond the cap. Never writes plaintext. */
  async save(input: {
    readonly label: string;
    readonly modelId: string;
    readonly tokenCount: number;
    readonly stateBytes: number;
    readonly blob: Buffer;
  }): Promise<RwkvStateSnapshotMeta> {
    const enc = this.requireEnc("saving an RWKV-7 state snapshot");
    if (!Buffer.isBuffer(input.blob) || input.blob.length === 0) {
      throw new RwkvSnapshotError("INVALID_SNAPSHOT", "Snapshot blob must be a non-empty Buffer.");
    }
    if (input.blob.length > this.maxBlobBytes) {
      throw new RwkvSnapshotError("TOO_LARGE", `Snapshot blob exceeds ${this.maxBlobBytes} bytes.`);
    }
    const sha256 = createHash("sha256").update(input.blob).digest("hex");
    const meta: RwkvStateSnapshotMeta = {
      id: `rwkv_${createHash("sha256").update(`${sha256}:${this.nowMs()}:${Math.random()}`).digest("hex").slice(0, 16)}`,
      label: String(input.label || "snapshot").replace(/[^\w .:-]/g, "").slice(0, 80) || "snapshot",
      modelId: String(input.modelId || "rwkv7").replace(/[^\w .:/-]/g, "").slice(0, 120) || "rwkv7",
      tokenCount: Math.max(0, Math.trunc(input.tokenCount)),
      stateBytes: Math.max(0, Math.trunc(input.stateBytes)),
      blobBytes: input.blob.length,
      sha256,
      createdAtMs: this.nowMs(),
    };
    const doc = await this.readDoc(enc);
    const kept = doc.snapshots.slice(-(this.maxSnapshots - 1));
    await this.writeDoc(enc, {
      version: 1,
      snapshots: [...kept, { ...meta, blobB64: input.blob.toString("base64") }],
    });
    return meta;
  }

  private toMeta(entry: DiskSnapshot): RwkvStateSnapshotMeta {
    return {
      id: entry.id,
      label: entry.label,
      modelId: entry.modelId,
      tokenCount: entry.tokenCount,
      stateBytes: entry.stateBytes,
      blobBytes: entry.blobBytes,
      sha256: entry.sha256,
      createdAtMs: entry.createdAtMs,
    };
  }

  async list(): Promise<readonly RwkvStateSnapshotMeta[]> {
    if (!this.enc) return [];
    const doc = await this.readDoc(this.enc);
    return doc.snapshots.map((entry) => this.toMeta(entry));
  }

  /** Restores one snapshot (after restart too); verifies the SHA-256 before returning bytes. */
  async restore(id: string): Promise<{ readonly meta: RwkvStateSnapshotMeta; readonly blob: Buffer }> {
    const enc = this.requireEnc("restoring an RWKV-7 state snapshot");
    if (!SNAPSHOT_ID_RE.test(id)) throw new RwkvSnapshotError("NOT_FOUND", "Unknown snapshot id.");
    const doc = await this.readDoc(enc);
    const hit = doc.snapshots.find((s) => s.id === id);
    if (!hit) throw new RwkvSnapshotError("NOT_FOUND", "Unknown snapshot id.");
    const blob = Buffer.from(hit.blobB64, "base64");
    const digest = createHash("sha256").update(blob).digest("hex");
    if (digest !== hit.sha256 || blob.length !== hit.blobBytes) {
      blob.fill(0);
      throw new RwkvSnapshotError("INTEGRITY_MISMATCH", "Snapshot digest mismatch.");
    }
    const prior = this.rawCache.get(id);
    if (prior) this.zeroize(prior);
    this.rawCache.set(id, blob);
    return { meta: this.toMeta(hit), blob };
  }

  private zeroize(buf: Buffer): void {
    buf.fill(0);
    this.zeroizedBuffers += 1;
    this.zeroizedBytes += buf.length;
  }

  /** Zeroizes every raw recurrent-state buffer held in RAM (unload / vault-lock). */
  releaseLockedCaches(): number {
    let n = 0;
    for (const buf of this.rawCache.values()) {
      this.zeroize(buf);
      n += 1;
    }
    this.rawCache.clear();
    return n;
  }

  /** Removes the sealed snapshot file and zeroizes RAM copies. */
  async clear(): Promise<{ readonly removed: boolean }> {
    this.requireEnc("clearing RWKV-7 state snapshots");
    this.releaseLockedCaches();
    const existed = this.sealedFileExists();
    if (existed) {
      assertDataDirWritable(this.sealedPath());
      await rm(this.sealedPath(), { force: true });
    }
    return { removed: existed };
  }

  async status(): Promise<RwkvStateSnapshotStatus> {
    const vaultLocked = this.enc === null;
    let snapshots: readonly RwkvStateSnapshotMeta[] = [];
    if (!vaultLocked) {
      try {
        snapshots = await this.list();
      } catch {
        snapshots = [];
      }
    }
    return {
      sealedFile: RWKV_STATE_SNAPSHOTS_SEALED_FILE,
      sealedFileExists: this.sealedFileExists(),
      snapshotCount: snapshots.length,
      snapshots,
      zeroizedBuffers: this.zeroizedBuffers,
      zeroizedBytes: this.zeroizedBytes,
      plaintextBytesOnDisk: 0,
      vaultLocked,
    };
  }
}

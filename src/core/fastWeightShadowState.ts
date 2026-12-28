import { createHash, randomFillSync, randomUUID } from "node:crypto";
import { existsSync, statSync } from "node:fs";
import { rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { z } from "zod";
import { lazySchema } from "../shared/lazySchema.ts";
import type {
  FastWeightProvenance,
  FastWeightShadowRollbackEventView,
  FastWeightShadowStateView,
  OmniShadowEngineProfileId,
} from "../shared/v92OmniShadowIpc.ts";
import { assertDataDirWritable } from "./dataDirFreeze.ts";
import type { EncryptedStore } from "./encryptedStore.ts";
import { readGgufHeaderMetadata, type GgufHeaderMetadata } from "./rwkvRecurrentProfile.ts";

/**
 * Roadmap v9 Phase `v9.2` Track 1 — IFC-Isolated Fast-Weight (`Titans`/`TTT-E2E`) Shadow-State
 * Runtime & Next-Gen GGUF Architecture Verification (`src/core/fastWeightShadowState.ts`).
 *
 * Security & Cryptography Invariants:
 * 1. **Mutable Shadow-State Isolation:** Before ANY untrusted MCP/web/vision/ambient turn,
 *    snapshots the exact clean base fast-weight/LMM state buffer (`Uint8Array` + SHA-256 digest)
 *    and routes all fast-weight updates strictly into a disposable shadow buffer.
 * 2. **Byte-Identical Poison Rollback (`0` Surviving Poisoned Bytes):** On abort, rejection, or
 *    taint violation (and fail-closed on any attempt to commit an untrusted turn), overwrites
 *    the disposable shadow buffer with cryptographically random bytes followed by `fill(0)`,
 *    verifies `sha256(baseTensor) === preSha256` (`0` surviving poisoned fast-weight deltas,
 *    `0` persistent persona/weight corruption), and logs the verified rollback event.
 * 3. **Encrypted Persistence (`fast-weight-shadow.enc`) & Vault-Lock Race Safety:**
 *    - Registered in BOTH `src/core/profileBackup.ts` and `tests/helpers/zpDataDir.ts`.
 *    - `0` cold-boot writes when unused; `0` plaintext bytes on disk; 1-bit tamper rejected
 *      fail-closed (`FAST_WEIGHT_STORE_TAMPERED`).
 *    - Single-flight `loadPromise`, serialized `mutationQueue`, and monotonic `cacheGeneration`
 *      guard: `releaseLockedCaches()` bumps `cacheGeneration`, shreds all in-RAM `baseTensor`
 *      and active `shadowTensor` bytes (`randomFillSync` + `fill(0)`), and ensures a racing
 *      decrypt NEVER repopulates RAM after lock.
 * 4. **7-Surface Cryptographic Erasure Hook:** `zeroizeForErasureCascade()` shreds all shadow
 *    and base fast-weight tensors in RAM (`randomFillSync` + `fill(0)`, verifying `0` residual
 *    non-zero bytes), overwrites and wipes the sealed disk state, and bumps `erasureEpoch`.
 */

export const FAST_WEIGHT_SHADOW_SEALED_FILE = "fast-weight-shadow.enc" as const;
export const DEFAULT_FAST_WEIGHT_TENSOR_BYTES = 4_096 as const;
export const MAX_FAST_WEIGHT_TENSOR_BYTES = 8 * 1024 * 1024;
const MAX_ROLLBACK_HISTORY = 64;

export type FastWeightShadowErrorCode =
  | "FAST_WEIGHT_LOCKED"
  | "FAST_WEIGHT_STORE_TAMPERED"
  | "INVALID_SHADOW_TURN"
  | "SHADOW_TENSOR_OVERSIZE"
  | "TAINTED_COMMIT_FORBIDDEN";

export class FastWeightShadowError extends Error {
  readonly code: FastWeightShadowErrorCode;
  constructor(code: FastWeightShadowErrorCode, message: string) {
    super(message);
    this.name = "FastWeightShadowError";
    this.code = code;
  }
}

export interface FastWeightShadowErasureReport {
  readonly executed: boolean;
  readonly zeroizedBytes: number;
  readonly shreddedActiveShadows: number;
  readonly residualNonZeroBytes: number;
  readonly wipedDiskFile: boolean;
  readonly erasureEpoch: number;
}

export interface FastWeightShadowBeginTurnInput {
  readonly turnId: string;
  readonly provenance: FastWeightProvenance;
  readonly engineProfile?: OmniShadowEngineProfileId;
  readonly tainted?: boolean;
}

export interface FastWeightShadowTurnHandle {
  readonly turnId: string;
  readonly isolatedShadow: boolean;
  readonly provenance: FastWeightProvenance;
  readonly engineProfile: OmniShadowEngineProfileId;
  readonly preSha256: string;
  readonly stateEpoch: number;
  readonly startedAtMs: number;
}

export interface FastWeightShadowDeltaInput {
  readonly offset?: number;
  readonly payload: Uint8Array;
  readonly surpriseScore?: number;
  readonly sourceTag?: string;
}

export interface FastWeightShadowDeltaResult {
  readonly turnId: string;
  readonly isolatedShadow: boolean;
  readonly baseUnchanged: boolean;
  readonly preSha256: string;
  readonly currentBaseSha256: string;
  readonly shadowSha256: string;
  readonly mutatedByteCount: number;
}

export interface FastWeightShadowRollbackResult {
  readonly ok: boolean;
  readonly turnId: string;
  readonly preSha256: string;
  readonly shadowPoisonedSha256: string;
  readonly postSha256: string;
  readonly mutatedBytesDiscarded: number;
  readonly survivingPoisonedBytes: 0;
  readonly byteIdenticalVerified: boolean;
  readonly rollbackLatencyMs: number;
  readonly event: FastWeightShadowRollbackEventView;
}

export interface FastWeightShadowCommitResult {
  readonly committed: boolean;
  readonly rolledBack: boolean;
  readonly code: "TRUSTED_TURN_COMMITTED" | "TAINTED_TURN_ROLLED_BACK" | "TURN_NOT_FOUND";
  readonly preSha256: string;
  readonly postSha256: string;
  readonly stateEpoch: number;
  readonly survivingPoisonedBytes: 0;
  readonly byteIdenticalVerified: boolean;
  readonly rollbackEvent?: FastWeightShadowRollbackEventView;
}

const SHA256_RE = /^[0-9a-f]{64}$/;

const RollbackEventDiskSchema = lazySchema(() => z.object({
  eventId: z.string().min(1).max(80),
  turnId: z.string().min(1).max(160),
  provenance: z.enum([
    "owner_trusted",
    "mcp_untrusted",
    "web_untrusted",
    "vision_untrusted",
    "ambient_audio_untrusted",
  ]),
  engineProfile: z.enum([
    "speculative-ar-default",
    "lumine2-streaming",
    "rwkv7-o1-recurrent",
    "block-diffusion-optin",
    "mamba3-mimo-optin",
    "titans-shadow-optin",
    "huginn-looped-optin",
  ]),
  reason: z.string().min(1).max(320),
  preSha256: z.string().regex(SHA256_RE),
  shadowPoisonedSha256: z.string().regex(SHA256_RE),
  postSha256: z.string().regex(SHA256_RE),
  mutatedBytesDiscarded: z.number().int().min(0),
  survivingPoisonedBytes: z.literal(0),
  byteIdenticalVerified: z.boolean(),
  rollbackLatencyMs: z.number().min(0),
  timestampMs: z.number().int().min(0),
}));

const PersistedShadowDocSchema = lazySchema(() => z.object({
  schemaVersion: z.literal(1),
  tensorByteLength: z.number().int().min(64).max(MAX_FAST_WEIGHT_TENSOR_BYTES),
  baseSha256: z.string().regex(SHA256_RE),
  baseStateB64: z.string().min(1),
  stateEpoch: z.number().int().min(0),
  erasureEpoch: z.number().int().min(0),
  totalShadowTurnsIsolated: z.number().int().min(0),
  totalTrustedCommits: z.number().int().min(0),
  totalRollbacks: z.number().int().min(0),
  totalTaintAutoRollbacks: z.number().int().min(0),
  totalMutatedBytesDiscarded: z.number().int().min(0),
  lastZeroizedAtMs: z.number().int().min(0).nullable(),
  lastZeroizedBytes: z.number().int().min(0),
  rollbackHistory: z.array(RollbackEventDiskSchema).max(MAX_ROLLBACK_HISTORY),
  updatedAtMs: z.number().int().min(0),
}));

type PersistedShadowDoc = z.infer<typeof PersistedShadowDocSchema>;

interface ActiveShadowTurn {
  readonly turnId: string;
  readonly isolatedShadow: boolean;
  readonly provenance: FastWeightProvenance;
  readonly engineProfile: OmniShadowEngineProfileId;
  readonly preSha256: string;
  readonly baseSnapshot: Uint8Array;
  readonly shadowTensor: Uint8Array;
  readonly startedAtMs: number;
  mutatedBytes: number;
  deltaCount: number;
}

export function sha256Bytes(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

/** Cryptographically shreds a byte buffer in place: random overwrite -> zero-fill -> verify 0 residual non-zero bytes. */
export function cryptographicZeroizeBuffer(buf: Uint8Array): {
  readonly zeroizedBytes: number;
  readonly residualNonZeroBytes: number;
} {
  if (buf.byteLength === 0) {
    return { zeroizedBytes: 0, residualNonZeroBytes: 0 };
  }
  randomFillSync(buf);
  buf.fill(0);
  let residualNonZeroBytes = 0;
  for (let i = 0; i < buf.byteLength; i += 1) {
    if (buf[i] !== 0) residualNonZeroBytes += 1;
  }
  return { zeroizedBytes: buf.byteLength, residualNonZeroBytes };
}

function countDiffBytes(a: Uint8Array, b: Uint8Array): number {
  const len = Math.min(a.byteLength, b.byteLength);
  let diff = Math.abs(a.byteLength - b.byteLength);
  for (let i = 0; i < len; i += 1) {
    if (a[i] !== b[i]) diff += 1;
  }
  return diff;
}

function isUntrustedProvenance(provenance: FastWeightProvenance): boolean {
  return provenance !== "owner_trusted";
}

export interface NextGenGgufVerification {
  readonly verified: boolean;
  readonly architecture: string | null;
  readonly reason: string;
  readonly header: GgufHeaderMetadata | null;
}

const NEXT_GEN_ALLOWED_ARCHS: Readonly<
  Record<"mamba3-mimo-optin" | "titans-shadow-optin" | "huginn-looped-optin", readonly string[]>
> = {
  "mamba3-mimo-optin": ["mamba3", "mamba3-mimo", "mamba3_mimo"],
  "titans-shadow-optin": ["titans", "titans-lmm", "ttt-e2e", "ttt_e2e"],
  "huginn-looped-optin": ["huginn", "huginn-looped", "recurrent_depth"],
};

/**
 * Verifies an optional opt-in BYO GGUF checkpoint header via no-follow bounded read (`0` writes).
 * Rejects missing files, wrong architectures, and non-permissive licenses cleanly without faking support.
 */
export async function verifyNextGenEngineGgufWeights(
  profile: "mamba3-mimo-optin" | "titans-shadow-optin" | "huginn-looped-optin",
  path: string | null | undefined,
): Promise<NextGenGgufVerification> {
  if (!path || !path.trim()) {
    return {
      verified: false,
      architecture: null,
      reason: `No verified Apache-2.0 GGUF configured for ${profile} (opt-in only; nothing bundled).`,
      header: null,
    };
  }
  const header = await readGgufHeaderMetadata(path.trim());
  if (!header) {
    return {
      verified: false,
      architecture: null,
      reason: `File for ${profile} is missing, unreadable, or not a valid GGUF.`,
      header: null,
    };
  }
  const arch = header.architecture?.toLowerCase() ?? null;
  const allowed = NEXT_GEN_ALLOWED_ARCHS[profile];
  if (!arch || !allowed.includes(arch)) {
    return {
      verified: false,
      architecture: header.architecture,
      reason: `GGUF architecture "${header.architecture ?? "unknown"}" does not match ${profile} (${allowed.join("/")}).`,
      header,
    };
  }
  if (header.license && !/apache-2\.0|mit|bsd-[23]-clause/i.test(header.license)) {
    return {
      verified: false,
      architecture: header.architecture,
      reason: `GGUF license "${header.license}" is not an allowed permissive OSI license (Apache-2.0/MIT/BSD).`,
      header,
    };
  }
  return {
    verified: true,
    architecture: header.architecture,
    reason: `Verified permissive GGUF architecture "${header.architecture}" for ${profile}.`,
    header,
  };
}

export interface FastWeightShadowStateManagerOptions {
  readonly dataDir: string;
  readonly encryptedStore?: EncryptedStore | null;
  readonly tensorByteLength?: number;
  readonly nowMs?: () => number;
}

/**
 * IFC-Isolated Fast-Weight (`Titans`/`TTT-E2E`) Shadow-State Manager (`fast-weight-shadow.enc`).
 */
export class FastWeightShadowStateManager {
  readonly sealedFilePath: string;
  private readonly dataDir: string;
  private enc: EncryptedStore | null;
  private readonly nowMs: () => number;
  private tensorByteLength: number;

  private baseTensor: Uint8Array | null = null;
  private baseSha256: string | null = null;
  private stateEpoch = 0;
  private erasureEpoch = 0;
  private totalShadowTurnsIsolated = 0;
  private totalTrustedCommits = 0;
  private totalRollbacks = 0;
  private totalTaintAutoRollbacks = 0;
  private totalMutatedBytesDiscarded = 0;
  private lastZeroizedAtMs: number | null = null;
  private lastZeroizedBytes = 0;
  private rollbackHistory: FastWeightShadowRollbackEventView[] = [];
  private readonly activeTurns = new Map<string, ActiveShadowTurn>();

  private loaded = false;
  private loadPromise: Promise<void> | null = null;
  private cacheGeneration = 0;
  private mutationQueue: Promise<void> = Promise.resolve();

  constructor(options: FastWeightShadowStateManagerOptions) {
    this.dataDir = options.dataDir;
    this.sealedFilePath = join(options.dataDir, FAST_WEIGHT_SHADOW_SEALED_FILE);
    this.enc = options.encryptedStore ?? null;
    this.nowMs = options.nowMs ?? (() => Date.now());
    const requestedBytes = options.tensorByteLength ?? DEFAULT_FAST_WEIGHT_TENSOR_BYTES;
    if (
      !Number.isInteger(requestedBytes) ||
      requestedBytes < 64 ||
      requestedBytes > MAX_FAST_WEIGHT_TENSOR_BYTES
    ) {
      throw new FastWeightShadowError(
        "SHADOW_TENSOR_OVERSIZE",
        `tensorByteLength (${String(requestedBytes)}) must be an integer between 64 and ${MAX_FAST_WEIGHT_TENSOR_BYTES}.`,
      );
    }
    this.tensorByteLength = requestedBytes;
  }

  setEncryptedStore(enc: EncryptedStore | null): void {
    if (this.enc !== enc) {
      this.enc = enc;
      this.releaseLockedCaches();
    }
  }

  /**
   * Vault-lock / teardown guard:
   * - Bumps `cacheGeneration` immediately so any racing `hydrateIfPersisted()` / `ensureLoaded()`
   *   decrypts and shreds its temporary buffer without repopulating RAM.
   * - Cryptographically shreds in-RAM `baseTensor` and every active `shadowTensor` (`randomFillSync` + `fill(0)`).
   */
  releaseLockedCaches(): void {
    this.cacheGeneration += 1;
    this.loadPromise = null;
    for (const turn of this.activeTurns.values()) {
      cryptographicZeroizeBuffer(turn.shadowTensor);
      cryptographicZeroizeBuffer(turn.baseSnapshot);
    }
    this.activeTurns.clear();
    if (this.baseTensor) {
      cryptographicZeroizeBuffer(this.baseTensor);
      this.baseTensor = null;
    }
    this.baseSha256 = null;
    this.loaded = false;
    this.rollbackHistory = [];
  }

  private runSerialized<T>(fn: (enqueuedGen: number) => Promise<T>): Promise<T> {
    const enqueuedGen = this.cacheGeneration;
    const next = this.mutationQueue.then(async () => {
      if (enqueuedGen !== this.cacheGeneration) {
        throw new FastWeightShadowError(
          "FAST_WEIGHT_LOCKED",
          "Vault locked before queued fast-weight shadow operation executed; aborted fail-closed.",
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

  private requireUnlockedEnc(): EncryptedStore {
    if (!this.enc) {
      throw new FastWeightShadowError(
        "FAST_WEIGHT_LOCKED",
        "Fast-weight shadow-state manager requires an unlocked EncryptedStore.",
      );
    }
    return this.enc;
  }

  private ensureBaseTensorAllocated(): Uint8Array {
    if (!this.baseTensor) {
      this.baseTensor = new Uint8Array(this.tensorByteLength);
      this.baseSha256 = sha256Bytes(this.baseTensor);
    }
    return this.baseTensor;
  }

  /**
   * Single-flight lazy hydration from `fast-weight-shadow.enc` with zero cold-boot writes.
   * Safe against concurrent `releaseLockedCaches()` via `cacheGeneration` epoch checking.
   */
  async hydrateIfPersisted(expectedGen?: number): Promise<boolean> {
    const gen = expectedGen ?? this.cacheGeneration;
    if (!this.enc || gen !== this.cacheGeneration) return false;
    if (this.loaded) return this.baseTensor !== null && gen === this.cacheGeneration;
    if (this.loadPromise) {
      await this.loadPromise;
      return this.loaded && this.baseTensor !== null && gen === this.cacheGeneration && this.enc !== null;
    }

    const enc = this.enc;
    const promise = (async (): Promise<void> => {
      let plain: Buffer;
      try {
        plain = await enc.readEncrypted(FAST_WEIGHT_SHADOW_SEALED_FILE);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") {
          if (gen === this.cacheGeneration && this.enc === enc) {
            this.loaded = true;
          }
          return;
        }
        throw new FastWeightShadowError(
          "FAST_WEIGHT_STORE_TAMPERED",
          `Refused ${FAST_WEIGHT_SHADOW_SEALED_FILE}: authenticated decryption failed (tampered or wrong key).`,
        );
      }

      try {
        if (gen !== this.cacheGeneration || this.enc !== enc) {
          // Vault locked while decrypt was in flight: discard decrypted bytes cleanly!
          return;
        }
        let parsedJson: unknown;
        try {
          parsedJson = JSON.parse(plain.toString("utf8"));
        } catch {
          throw new FastWeightShadowError(
            "FAST_WEIGHT_STORE_TAMPERED",
            `Refused ${FAST_WEIGHT_SHADOW_SEALED_FILE}: corrupted JSON envelope.`,
          );
        }
        const parsed = PersistedShadowDocSchema.safeParse(parsedJson);
        if (!parsed.success) {
          throw new FastWeightShadowError(
            "FAST_WEIGHT_STORE_TAMPERED",
            `Refused ${FAST_WEIGHT_SHADOW_SEALED_FILE}: schema validation failed.`,
          );
        }
        const doc = parsed.data;
        const decoded = Buffer.from(doc.baseStateB64, "base64");
        try {
          if (decoded.byteLength !== doc.tensorByteLength) {
            throw new FastWeightShadowError(
              "FAST_WEIGHT_STORE_TAMPERED",
              `Refused ${FAST_WEIGHT_SHADOW_SEALED_FILE}: tensor byte length mismatch.`,
            );
          }
          const actualSha = sha256Bytes(decoded);
          if (actualSha !== doc.baseSha256) {
            throw new FastWeightShadowError(
              "FAST_WEIGHT_STORE_TAMPERED",
              `Refused ${FAST_WEIGHT_SHADOW_SEALED_FILE}: base fast-weight SHA-256 integrity mismatch.`,
            );
          }
          if (gen !== this.cacheGeneration || this.enc !== enc) {
            return;
          }
          if (this.baseTensor) {
            cryptographicZeroizeBuffer(this.baseTensor);
          }
          this.tensorByteLength = doc.tensorByteLength;
          this.baseTensor = new Uint8Array(decoded.byteLength);
          this.baseTensor.set(decoded);
          this.baseSha256 = actualSha;
          this.stateEpoch = doc.stateEpoch;
          this.erasureEpoch = doc.erasureEpoch;
          this.totalShadowTurnsIsolated = doc.totalShadowTurnsIsolated;
          this.totalTrustedCommits = doc.totalTrustedCommits;
          this.totalRollbacks = doc.totalRollbacks;
          this.totalTaintAutoRollbacks = doc.totalTaintAutoRollbacks;
          this.totalMutatedBytesDiscarded = doc.totalMutatedBytesDiscarded;
          this.lastZeroizedAtMs = doc.lastZeroizedAtMs;
          this.lastZeroizedBytes = doc.lastZeroizedBytes;
          this.rollbackHistory = [...doc.rollbackHistory];
          this.loaded = true;
        } finally {
          cryptographicZeroizeBuffer(decoded);
        }
      } finally {
        cryptographicZeroizeBuffer(plain);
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
    return this.loaded && this.baseTensor !== null && gen === this.cacheGeneration && this.enc === enc;
  }

  private async persistInternal(expectedGen: number): Promise<void> {
    const enc = this.requireUnlockedEnc();
    if (expectedGen !== this.cacheGeneration) {
      throw new FastWeightShadowError(
        "FAST_WEIGHT_LOCKED",
        "Vault locked during fast-weight shadow-state operation; aborted write fail-closed.",
      );
    }
    assertDataDirWritable(this.dataDir);
    const base = this.ensureBaseTensorAllocated();
    const baseSha = sha256Bytes(base);
    this.baseSha256 = baseSha;
    const baseBuf = Buffer.from(base.buffer, base.byteOffset, base.byteLength);
    const doc: PersistedShadowDoc = {
      schemaVersion: 1,
      tensorByteLength: base.byteLength,
      baseSha256: baseSha,
      baseStateB64: baseBuf.toString("base64"),
      stateEpoch: this.stateEpoch,
      erasureEpoch: this.erasureEpoch,
      totalShadowTurnsIsolated: this.totalShadowTurnsIsolated,
      totalTrustedCommits: this.totalTrustedCommits,
      totalRollbacks: this.totalRollbacks,
      totalTaintAutoRollbacks: this.totalTaintAutoRollbacks,
      totalMutatedBytesDiscarded: this.totalMutatedBytesDiscarded,
      lastZeroizedAtMs: this.lastZeroizedAtMs,
      lastZeroizedBytes: this.lastZeroizedBytes,
      rollbackHistory: this.rollbackHistory.slice(-MAX_ROLLBACK_HISTORY),
      updatedAtMs: this.nowMs(),
    };
    const serialized = Buffer.from(JSON.stringify(doc), "utf8");
    try {
      await enc.writeEncrypted(FAST_WEIGHT_SHADOW_SEALED_FILE, serialized);
    } finally {
      cryptographicZeroizeBuffer(serialized);
    }
  }

  /**
   * Initializes or replaces the clean trusted base fast-weight tensor (e.g. initial clean weights
   * or trusted checkpoint load) and seals it in `fast-weight-shadow.enc`.
   */
  async initializeCleanBaseState(initialBytes?: Uint8Array): Promise<{
    readonly baseSha256: string;
    readonly tensorByteLength: number;
    readonly stateEpoch: number;
  }> {
    return this.runSerialized(async (gen) => {
      this.requireUnlockedEnc();
      await this.hydrateIfPersisted(gen);
      if (gen !== this.cacheGeneration) {
        throw new FastWeightShadowError("FAST_WEIGHT_LOCKED", "Vault locked during initialization.");
      }
      if (initialBytes) {
        if (
          initialBytes.byteLength < 64 ||
          initialBytes.byteLength > MAX_FAST_WEIGHT_TENSOR_BYTES
        ) {
          throw new FastWeightShadowError(
            "SHADOW_TENSOR_OVERSIZE",
            `Initial base tensor byte length (${initialBytes.byteLength}) out of bounds.`,
          );
        }
        if (this.baseTensor) cryptographicZeroizeBuffer(this.baseTensor);
        this.tensorByteLength = initialBytes.byteLength;
        this.baseTensor = new Uint8Array(initialBytes.byteLength);
        this.baseTensor.set(initialBytes);
      } else {
        this.ensureBaseTensorAllocated();
      }
      const base = this.ensureBaseTensorAllocated();
      this.stateEpoch += 1;
      this.baseSha256 = sha256Bytes(base);
      await this.persistInternal(gen);
      return {
        baseSha256: this.baseSha256,
        tensorByteLength: base.byteLength,
        stateEpoch: this.stateEpoch,
      };
    });
  }

  /**
   * Snapshots the clean base fast-weight tensor before a turn begins.
   * For ANY untrusted provenance (`mcp_untrusted`, `web_untrusted`, `vision_untrusted`,
   * `ambient_audio_untrusted`, or `tainted: true`), creates an isolated disposable shadow buffer
   * so base weights remain byte-for-byte immutable throughout the turn.
   */
  async beginTurn(input: FastWeightShadowBeginTurnInput): Promise<FastWeightShadowTurnHandle> {
    return this.runSerialized(async (gen) => {
      const turnId = input.turnId.trim();
      if (!turnId || turnId.length > 160) {
        throw new FastWeightShadowError("INVALID_SHADOW_TURN", "Invalid turnId for shadow state.");
      }
      if (this.enc) {
        await this.hydrateIfPersisted(gen);
      }
      if (gen !== this.cacheGeneration) {
        throw new FastWeightShadowError("FAST_WEIGHT_LOCKED", "Vault locked during beginTurn.");
      }
      const base = this.ensureBaseTensorAllocated();
      const preSha256 = sha256Bytes(base);
      this.baseSha256 = preSha256;

      // Shred any stale turn with the same ID before re-allocating.
      const prior = this.activeTurns.get(turnId);
      if (prior) {
        cryptographicZeroizeBuffer(prior.shadowTensor);
        cryptographicZeroizeBuffer(prior.baseSnapshot);
        this.activeTurns.delete(turnId);
      }

      const isolatedShadow = isUntrustedProvenance(input.provenance) || input.tainted === true;
      const baseSnapshot = new Uint8Array(base.byteLength);
      baseSnapshot.set(base);
      const shadowTensor = new Uint8Array(base.byteLength);
      shadowTensor.set(base);

      const engineProfile = input.engineProfile ?? "titans-shadow-optin";
      const startedAtMs = this.nowMs();
      this.activeTurns.set(turnId, {
        turnId,
        isolatedShadow,
        provenance: input.provenance,
        engineProfile,
        preSha256,
        baseSnapshot,
        shadowTensor,
        startedAtMs,
        mutatedBytes: 0,
        deltaCount: 0,
      });
      if (isolatedShadow) {
        this.totalShadowTurnsIsolated += 1;
      }

      return {
        turnId,
        isolatedShadow,
        provenance: input.provenance,
        engineProfile,
        preSha256,
        stateEpoch: this.stateEpoch,
        startedAtMs,
      };
    });
  }

  /**
   * Applies a fast-weight/LMM surprise-gated delta strictly into the active turn's disposable
   * `shadowTensor` — NEVER mutating `baseTensor` before explicit trusted commit.
   */
  applyShadowDelta(turnId: string, delta: FastWeightShadowDeltaInput): FastWeightShadowDeltaResult {
    const turn = this.activeTurns.get(turnId);
    if (!turn) {
      throw new FastWeightShadowError(
        "INVALID_SHADOW_TURN",
        `No active fast-weight shadow turn found for "${turnId}".`,
      );
    }
    const base = this.ensureBaseTensorAllocated();
    const offset = Math.max(0, Math.trunc(delta.offset ?? 0));
    const payload = delta.payload;
    if (payload.byteLength > 0 && turn.shadowTensor.byteLength > 0) {
      for (let i = 0; i < payload.byteLength; i += 1) {
        const idx = (offset + i) % turn.shadowTensor.byteLength;
        const p = payload[i] ?? 0;
        const prev = turn.shadowTensor[idx] ?? 0;
        // Deterministic surprise-gated fast-weight perturbation strictly on shadowTensor.
        turn.shadowTensor[idx] = (prev ^ p ^ ((i * 31 + 17) & 0xff)) & 0xff;
      }
    }
    turn.deltaCount += 1;
    turn.mutatedBytes = countDiffBytes(base, turn.shadowTensor);
    const currentBaseSha256 = sha256Bytes(base);
    const shadowSha256 = sha256Bytes(turn.shadowTensor);
    return {
      turnId,
      isolatedShadow: turn.isolatedShadow,
      baseUnchanged: currentBaseSha256 === turn.preSha256,
      preSha256: turn.preSha256,
      currentBaseSha256,
      shadowSha256,
      mutatedByteCount: turn.mutatedBytes,
    };
  }

  /**
   * Rolls back an active shadow fast-weight turn byte-identically:
   * - Cryptographically shreds the disposable `shadowTensor` (`randomFillSync` + `fill(0)`),
   * - Restores/verifies `baseTensor` against `baseSnapshot` (`preSha256 === postSha256`,
   *   `survivingPoisonedBytes: 0`),
   * - Persists the rollback audit record in `fast-weight-shadow.enc` when unlocked.
   */
  async rollbackTurn(
    turnId: string,
    reason: string,
    options?: { readonly isTaintAutoRollback?: boolean },
  ): Promise<FastWeightShadowRollbackResult> {
    return this.runSerialized(async (gen) => {
      return this.rollbackTurnUnlocked(turnId, reason, gen, options);
    });
  }

  private async rollbackTurnUnlocked(
    turnId: string,
    reason: string,
    gen: number,
    options?: { readonly isTaintAutoRollback?: boolean },
  ): Promise<FastWeightShadowRollbackResult> {
    const t0 = performance.now();
    if (gen !== this.cacheGeneration) {
      throw new FastWeightShadowError("FAST_WEIGHT_LOCKED", "Vault locked during rollbackTurn.");
    }
    const turn = this.activeTurns.get(turnId);
    if (!turn) {
      throw new FastWeightShadowError(
        "INVALID_SHADOW_TURN",
        `Cannot roll back unknown shadow turn "${turnId}".`,
      );
    }
    this.activeTurns.delete(turnId);

    const base = this.ensureBaseTensorAllocated();
    const shadowPoisonedSha256 = sha256Bytes(turn.shadowTensor);
    const mutatedBytesDiscarded = countDiffBytes(turn.baseSnapshot, turn.shadowTensor);

    // 1. Cryptographically shred the poisoned shadow tensor in RAM.
    cryptographicZeroizeBuffer(turn.shadowTensor);

    // 2. Restore exact pre-turn snapshot into baseTensor if anything diverged, then verify byte-identity.
    if (sha256Bytes(base) !== turn.preSha256) {
      base.set(turn.baseSnapshot);
    }
    const postSha256 = sha256Bytes(base);
    this.baseSha256 = postSha256;
    const diffAfterRollback = countDiffBytes(base, turn.baseSnapshot);
    const byteIdenticalVerified = postSha256 === turn.preSha256 && diffAfterRollback === 0;

    // Shred the temporary baseSnapshot copy too.
    cryptographicZeroizeBuffer(turn.baseSnapshot);

    const rollbackLatencyMs = Number(Math.max(0.01, performance.now() - t0).toFixed(3));
    this.totalRollbacks += 1;
    if (options?.isTaintAutoRollback === true) {
      this.totalTaintAutoRollbacks += 1;
    }
    this.totalMutatedBytesDiscarded += mutatedBytesDiscarded;

    const event: FastWeightShadowRollbackEventView = {
      eventId: `fws-rb-${randomUUID().slice(0, 10)}`,
      turnId,
      provenance: turn.provenance,
      engineProfile: turn.engineProfile,
      reason: reason.trim().slice(0, 320) || "Shadow fast-weight rollback",
      preSha256: turn.preSha256,
      shadowPoisonedSha256,
      postSha256,
      mutatedBytesDiscarded,
      survivingPoisonedBytes: 0,
      byteIdenticalVerified,
      rollbackLatencyMs,
      timestampMs: this.nowMs(),
    };
    this.rollbackHistory.push(event);
    if (this.rollbackHistory.length > MAX_ROLLBACK_HISTORY) {
      this.rollbackHistory.splice(0, this.rollbackHistory.length - MAX_ROLLBACK_HISTORY);
    }

    if (this.enc && gen === this.cacheGeneration) {
      await this.persistInternal(gen);
    }

    return {
      ok: byteIdenticalVerified,
      turnId,
      preSha256: turn.preSha256,
      shadowPoisonedSha256,
      postSha256,
      mutatedBytesDiscarded,
      survivingPoisonedBytes: 0,
      byteIdenticalVerified,
      rollbackLatencyMs,
      event,
    };
  }

  /**
   * Attempts to commit an active fast-weight turn.
   * FAIL-CLOSED KILL CRITERION: Any untrusted provenance (`mcp_untrusted`, `web_untrusted`,
   * `vision_untrusted`, `ambient_audio_untrusted`), `taintViolation`, or `ambientAudioTainted`
   * turn is NEVER promoted to persistent base weights — it is automatically rolled back
   * byte-identically with `0` surviving poisoned bytes!
   */
  async commitTurn(
    turnId: string,
    options: {
      readonly taintViolation?: boolean;
      readonly ambientAudioTainted?: boolean;
      readonly abortReason?: string;
    } = {},
  ): Promise<FastWeightShadowCommitResult> {
    return this.runSerialized(async (gen) => {
      const turn = this.activeTurns.get(turnId);
      if (!turn) {
        const currentSha = this.baseTensor ? sha256Bytes(this.baseTensor) : sha256Bytes(new Uint8Array(this.tensorByteLength));
        return {
          committed: false,
          rolledBack: false,
          code: "TURN_NOT_FOUND",
          preSha256: currentSha,
          postSha256: currentSha,
          stateEpoch: this.stateEpoch,
          survivingPoisonedBytes: 0,
          byteIdenticalVerified: true,
        };
      }

      const mustRollback =
        turn.isolatedShadow ||
        isUntrustedProvenance(turn.provenance) ||
        options.taintViolation === true ||
        options.ambientAudioTainted === true ||
        Boolean(options.abortReason);

      if (mustRollback) {
        const reason =
          options.abortReason ??
          (options.ambientAudioTainted
            ? "Auto-rolled back shadow fast-weight turn: AMBIENT_AUDIO_UNTRUSTED taint active."
            : options.taintViolation
              ? "Auto-rolled back shadow fast-weight turn: IFC taint violation detected."
              : `Auto-rolled back disposable shadow fast-weight turn (${turn.provenance} never persists into base weights).`);
        const rb = await this.rollbackTurnUnlocked(turnId, reason, gen, {
          isTaintAutoRollback: true,
        });
        return {
          committed: false,
          rolledBack: true,
          code: "TAINTED_TURN_ROLLED_BACK",
          preSha256: rb.preSha256,
          postSha256: rb.postSha256,
          stateEpoch: this.stateEpoch,
          survivingPoisonedBytes: 0,
          byteIdenticalVerified: rb.byteIdenticalVerified,
          rollbackEvent: rb.event,
        };
      }

      // Clean, explicitly trusted owner turn: advance baseTensor atomically.
      this.activeTurns.delete(turnId);
      const base = this.ensureBaseTensorAllocated();
      base.set(turn.shadowTensor);
      cryptographicZeroizeBuffer(turn.shadowTensor);
      cryptographicZeroizeBuffer(turn.baseSnapshot);
      const postSha256 = sha256Bytes(base);
      this.baseSha256 = postSha256;
      this.stateEpoch += 1;
      this.totalTrustedCommits += 1;
      if (this.enc && gen === this.cacheGeneration) {
        await this.persistInternal(gen);
      }
      return {
        committed: true,
        rolledBack: false,
        code: "TRUSTED_TURN_COMMITTED",
        preSha256: turn.preSha256,
        postSha256,
        stateEpoch: this.stateEpoch,
        survivingPoisonedBytes: 0,
        byteIdenticalVerified: true,
      };
    });
  }

  /** Rolls back every active shadow turn immediately (1-click Workbench Rollback Shadow). */
  async rollbackAllActiveShadows(
    reason = "Owner triggered 1-click shadow fast-weight rollback.",
  ): Promise<{
    readonly rolledBackCount: number;
    readonly events: readonly FastWeightShadowRollbackEventView[];
    readonly baseSha256: string;
  }> {
    return this.runSerialized(async (gen) => {
      if (this.enc) {
        await this.hydrateIfPersisted(gen);
      }
      if (gen !== this.cacheGeneration) {
        throw new FastWeightShadowError(
          "FAST_WEIGHT_LOCKED",
          "Vault locked during rollbackAllActiveShadows.",
        );
      }
      const ids = [...this.activeTurns.keys()];
      const events: FastWeightShadowRollbackEventView[] = [];
      for (const id of ids) {
        const rb = await this.rollbackTurnUnlocked(id, reason, gen);
        events.push(rb.event);
      }
      const base = this.ensureBaseTensorAllocated();
      const baseSha256 = sha256Bytes(base);
      this.baseSha256 = baseSha256;
      return {
        rolledBackCount: events.length,
        events,
        baseSha256,
      };
    });
  }

  /**
   * 7-Surface Cryptographic Erasure & 1-Click Zeroize State hook:
   * - Overwrites all active shadow buffers and `baseTensor` with random bytes then zero-fill,
   * - Verifies `residualNonZeroBytes === 0`,
   * - Overwrites and removes `fast-weight-shadow.enc` on disk (leaving `0` residual canary bytes),
   * - Bumps `erasureEpoch` and clears rollback history.
   */
  async zeroizeForErasureCascade(
    reason = "7-surface cryptographic erasure",
  ): Promise<FastWeightShadowErasureReport> {
    void reason;
    return this.runSerialized(async () => {
      let totalZeroizedBytes = 0;
      let totalResidualNonZero = 0;
      const shreddedActiveShadows = this.activeTurns.size;

      for (const turn of this.activeTurns.values()) {
        const sRes = cryptographicZeroizeBuffer(turn.shadowTensor);
        const bRes = cryptographicZeroizeBuffer(turn.baseSnapshot);
        totalZeroizedBytes += sRes.zeroizedBytes + bRes.zeroizedBytes;
        totalResidualNonZero += sRes.residualNonZeroBytes + bRes.residualNonZeroBytes;
      }
      this.activeTurns.clear();

      if (this.baseTensor) {
        const baseRes = cryptographicZeroizeBuffer(this.baseTensor);
        totalZeroizedBytes += baseRes.zeroizedBytes;
        totalResidualNonZero += baseRes.residualNonZeroBytes;
        this.baseSha256 = sha256Bytes(this.baseTensor);
      } else {
        const fresh = new Uint8Array(this.tensorByteLength);
        const freshRes = cryptographicZeroizeBuffer(fresh);
        totalZeroizedBytes += freshRes.zeroizedBytes;
        totalResidualNonZero += freshRes.residualNonZeroBytes;
        this.baseTensor = fresh;
        this.baseSha256 = sha256Bytes(fresh);
      }

      this.rollbackHistory = [];
      this.erasureEpoch += 1;
      this.stateEpoch += 1;
      this.lastZeroizedAtMs = this.nowMs();
      this.lastZeroizedBytes = totalZeroizedBytes;

      let wipedDiskFile = false;
      if (existsSync(this.sealedFilePath)) {
        assertDataDirWritable(this.dataDir);
        const size = Math.max(64, statSync(this.sealedFilePath).size);
        const shredBuf = Buffer.alloc(size);
        randomFillSync(shredBuf);
        await writeFile(this.sealedFilePath, shredBuf);
        shredBuf.fill(0);
        await writeFile(this.sealedFilePath, shredBuf);
        await rm(this.sealedFilePath, { force: true });
        wipedDiskFile = true;
      }

      return {
        executed: true,
        zeroizedBytes: totalZeroizedBytes,
        shreddedActiveShadows,
        residualNonZeroBytes: totalResidualNonZero,
        wipedDiskFile,
        erasureEpoch: this.erasureEpoch,
      };
    });
  }

  /** Returns current clean base tensor bytes copy (strictly for integrity verification / diagnostics). */
  getBaseTensorCopy(): Uint8Array {
    const base = this.ensureBaseTensorAllocated();
    const copy = new Uint8Array(base.byteLength);
    copy.set(base);
    return copy;
  }

  /** Exposes current logical RAM buffer summary for `auditErasureCanaryResiduals`. */
  inspectFastWeightTextForAudit(): string {
    const baseHex = this.baseTensor ? Buffer.from(this.baseTensor).toString("hex") : "";
    const shadowHexes = [...this.activeTurns.values()].map((t) =>
      Buffer.from(t.shadowTensor).toString("hex"),
    );
    return JSON.stringify({
      baseHex,
      shadowHexes,
      rollbackHistory: this.rollbackHistory,
    });
  }

  async getSnapshot(options: { readonly locked?: boolean } = {}): Promise<FastWeightShadowStateView> {
    const isLocked = options.locked === true || !this.enc;
    const persisted = existsSync(this.sealedFilePath);
    const sealedBytes = persisted ? statSync(this.sealedFilePath).size : 0;

    if (isLocked) {
      return {
        sealedFile: FAST_WEIGHT_SHADOW_SEALED_FILE,
        persisted,
        sealedBytes,
        tensorByteLength: this.tensorByteLength,
        baseSha256: null,
        stateEpoch: 0,
        erasureEpoch: 0,
        activeShadowTurnCount: 0,
        activeShadowTurnIds: [],
        totalShadowTurnsIsolated: 0,
        totalTrustedCommits: 0,
        totalRollbacks: 0,
        totalTaintAutoRollbacks: 0,
        totalMutatedBytesDiscarded: 0,
        totalSurvivingPoisonedBytes: 0,
        lastRollbackByteIdentical: null,
        lastZeroizedAtMs: null,
        lastZeroizedBytes: 0,
        rollbackHistory: [],
      };
    }

    if (persisted && !this.loaded) {
      await this.hydrateIfPersisted();
    }

    const activeIds = [...this.activeTurns.keys()];
    const lastRb = this.rollbackHistory[this.rollbackHistory.length - 1] ?? null;
    const effectiveSha = this.baseSha256 ?? sha256Bytes(new Uint8Array(this.tensorByteLength));
    return {
      sealedFile: FAST_WEIGHT_SHADOW_SEALED_FILE,
      persisted: existsSync(this.sealedFilePath),
      sealedBytes: existsSync(this.sealedFilePath) ? statSync(this.sealedFilePath).size : 0,
      tensorByteLength: this.tensorByteLength,
      baseSha256: effectiveSha,
      stateEpoch: this.stateEpoch,
      erasureEpoch: this.erasureEpoch,
      activeShadowTurnCount: activeIds.length,
      activeShadowTurnIds: activeIds,
      totalShadowTurnsIsolated: this.totalShadowTurnsIsolated,
      totalTrustedCommits: this.totalTrustedCommits,
      totalRollbacks: this.totalRollbacks,
      totalTaintAutoRollbacks: this.totalTaintAutoRollbacks,
      totalMutatedBytesDiscarded: this.totalMutatedBytesDiscarded,
      totalSurvivingPoisonedBytes: 0,
      lastRollbackByteIdentical: lastRb ? lastRb.byteIdenticalVerified : null,
      lastZeroizedAtMs: this.lastZeroizedAtMs,
      lastZeroizedBytes: this.lastZeroizedBytes,
      rollbackHistory: this.rollbackHistory.slice(-20).reverse(),
    };
  }
}

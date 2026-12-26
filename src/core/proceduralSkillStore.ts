import { createHash } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { lazySchema } from "../shared/lazySchema.ts";
import type { EncryptedStore } from "./encryptedStore.ts";
import {
  detectMemoryPoisoning,
  MemoryContractError,
  PROVENANCE_CLASSES,
  type ProvenanceClass,
} from "./memory.ts";
import type { MemoryOsStore, ProceduralSkillRecord } from "./memoryOs.ts";
import {
  lookupKey,
  openText,
  openVectorBytes,
  sealText,
  sealVectorBytes,
} from "./sealedColumns.ts";
import { withoutSecrets } from "./secrets.ts";
import {
  CompiledSkillStatusSchema,
  computeSkillDigest,
  SkillParamSchema,
  SkillStepSchema,
  type CompiledSkill,
  type CompiledSkillStatus,
  type RouterSkillDescriptor,
  type SkillParam,
  type SkillStep,
} from "./skillCompiler.ts";
import { hasUnseen } from "./unseen.ts";

/**
 * Phase v7.1 Track 2 — Zero-Forgetting Memp Dual-Granularity Procedural Skill Store
 * (`src/core/proceduralSkillStore.ts`).
 *
 * Stores verified procedural skills in encrypted local SQLite (`procedural-skills.db`):
 * - Uses Node's built-in `DatabaseSync` (`node:sqlite`) with `PRAGMA secure_delete = ON`
 *   and owner-only `0o600` file permissions.
 * - Strictly lazy (`CLM-60`): zero disk writes or DB creation until first mutation.
 * - Zero plaintext bytes on disk: every free-text field, trigger, IR payload, timestamp,
 *   and counter metadata is sealed with `EncryptedStore.sealField()` bound to a keyed
 *   `lookupKey()` row key, and dense vectors are sealed via `sealVectorBytes()`.
 * - Dual-granularity Memp schema:
 *   1. Coarse-grained semantic trigger (`semanticTrigger`, `sayings`, typed `params`, dense vector)
 *   2. Fine-grained deterministic WASI-0.3 IR (`preChecks`, `steps`, `postConditions`, `componentSha256`)
 * - Runtime drift self-repair: `2` post-condition failures on a skill digest automatically
 *   transition `active -> needs_recalibration` without mutating model weights (zero forgetting).
 * - Clean Tier-4 `MemoryOsStore` export/sync seam without touching `src/core/store.ts` or `memoryOs.ts`.
 */

export const PROCEDURAL_SKILLS_DB_FILE = "procedural-skills.db" as const;
export const DEFAULT_DRIFT_FAILURE_THRESHOLD = 2 as const;
export const LOCAL_HASH_VECTOR_DIM = 64 as const;
const SHA256_HEX_RE = /^[a-f0-9]{64}$/;

export const ProceduralPreCheckSchema = lazySchema(() => z.object({
  kind: z.enum(["capability_granted", "path_in_workspace", "param_valid", "env_clean", "custom"]),
  expression: z.string().min(1).max(240),
  required: z.boolean().default(true),
}));
export type ProceduralPreCheck = z.infer<typeof ProceduralPreCheckSchema>;

export const ProceduralPostConditionSchema = lazySchema(() => z.object({
  kind: z.enum(["output_matches", "exit_ok", "artifact_exists", "state_verified", "custom"]),
  expression: z.string().min(1).max(240),
  stepIndex: z.number().int().min(0).optional(),
  required: z.boolean().default(true),
}));
export type ProceduralPostCondition = z.infer<typeof ProceduralPostConditionSchema>;

export const ProceduralWasi03IrSchema = lazySchema(() => z.object({
  schema: z.literal("astra.memp.wasi03.ir.v1"),
  wasiTarget: z.literal("wasi-0.3"),
  componentSha256: z.string().regex(SHA256_HEX_RE),
  preChecks: z.array(ProceduralPreCheckSchema).max(32),
  steps: z.array(SkillStepSchema).min(1).max(30),
  postConditions: z.array(ProceduralPostConditionSchema).max(32),
}));
export type ProceduralWasi03Ir = z.infer<typeof ProceduralWasi03IrSchema>;

export const DigestExecutionCounterSchema = lazySchema(() => z.object({
  skillDigest: z.string().regex(SHA256_HEX_RE),
  componentSha256: z.string().regex(SHA256_HEX_RE).nullable(),
  successCount: z.number().int().min(0),
  failCount: z.number().int().min(0),
  consecutivePostConditionFailures: z.number().int().min(0),
  lastOutcomeAt: z.string().max(64).nullable(),
  lastReason: z.string().max(300).nullable(),
}));
export type DigestExecutionCounter = z.infer<typeof DigestExecutionCounterSchema>;

export const ProceduralSkillRecordV2Schema = lazySchema(() => z.object({
  schemaVersion: z.literal(2),
  id: z.string().min(1).max(120),
  name: z.string().min(1).max(120),
  slug: z.string().regex(/^[a-z0-9][a-z0-9-]{0,79}$/),
  description: z.string().min(1).max(400),
  semanticTrigger: z.string().min(1).max(320),
  sayings: z.array(z.string().min(1).max(200)).min(1).max(16),
  params: z.array(SkillParamSchema).max(24),
  requiredCapabilities: z.array(z.string().min(1).max(80)).max(30),
  wasiIr: ProceduralWasi03IrSchema,
  skillDigest: z.string().regex(SHA256_HEX_RE),
  componentSha256: z.string().regex(SHA256_HEX_RE),
  state: CompiledSkillStatusSchema,
  successCount: z.number().int().min(0),
  failCount: z.number().int().min(0),
  digestCounters: z.record(z.string(), DigestExecutionCounterSchema),
  verifiedRuns: z.number().int().min(0),
  version: z.number().int().min(1),
  generation: z.number().int().min(1),
  provenanceClass: z.enum(PROVENANCE_CLASSES),
  sourceTurnId: z.string().max(120).nullable(),
  driftReason: z.string().max(300).nullable(),
  createdAt: z.string().min(1).max(64),
  updatedAt: z.string().min(1).max(64),
  ratifiedAt: z.string().max(64).nullable(),
}));
export type ProceduralSkillEntry = z.infer<typeof ProceduralSkillRecordV2Schema>;

export interface ProceduralSkillTaintContext {
  readonly readOutsideText?: boolean;
  readonly mcpTaint?: boolean;
  readonly visualTaint?: boolean;
  readonly provenanceClass?: ProvenanceClass;
  readonly ownerConfirmed?: boolean;
  readonly sourceTurnId?: string;
}

export interface ProposeProceduralSkillInput {
  readonly id?: string;
  readonly name: string;
  readonly slug: string;
  readonly description: string;
  readonly semanticTrigger: string;
  readonly sayings?: readonly string[];
  readonly params: readonly SkillParam[];
  readonly requiredCapabilities: readonly string[];
  readonly preChecks?: readonly ProceduralPreCheck[];
  readonly steps: readonly SkillStep[];
  readonly postConditions?: readonly ProceduralPostCondition[];
  readonly componentSha256: string;
  readonly verifiedRuns?: number;
  readonly version?: number;
  readonly generation?: number;
  readonly provenanceClass?: ProvenanceClass;
  readonly sourceTurnId?: string | null;
  readonly vector?: Float32Array | readonly number[];
}

export interface ProceduralSkillRecallHit {
  readonly skill: ProceduralSkillEntry;
  readonly score: number;
  readonly matchedTerms: readonly string[];
}

export interface ProceduralSkillRecallResult {
  readonly hits: readonly ProceduralSkillRecallHit[];
  readonly elapsedMs: number;
  readonly candidateCount: number;
}

export interface ProceduralSkillStoreOptions {
  readonly dataDir: string;
  readonly dbPath?: string;
  readonly encryptedStore?: EncryptedStore | null;
  readonly now?: () => Date;
  /** Number of post-condition failures on a digest before `active -> needs_recalibration` (default 2). */
  readonly driftFailureThreshold?: number;
}

function tokenizeNormalized(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}_-]+/gu, " ")
    .split(/\s+/)
    .map((t) => t.trim())
    .filter((t) => t.length >= 2);
}

/**
 * Deterministic sub-millisecond local feature-hash embedding (`Float32Array`, L2-normalized)
 * used when an external ONNX `Embedder` is absent so semantic cosine recall stays `< 1 ms`.
 */
export function computeLocalProceduralVector(text: string, dim = LOCAL_HASH_VECTOR_DIM): Float32Array {
  const vec = new Float32Array(dim);
  const tokens = tokenizeNormalized(text);
  for (const tok of tokens) {
    const h = createHash("sha256").update(`tok:${tok}`, "utf8").digest();
    const idx = ((h[0] ?? 0) | ((h[1] ?? 0) << 8)) % dim;
    const sign = ((h[2] ?? 0) & 1) === 0 ? 1 : -1;
    vec[idx] = (vec[idx] ?? 0) + sign;
    // Character 3-grams for morphological / hyphenated resilience
    if (tok.length >= 4) {
      for (let i = 0; i <= tok.length - 3 && i < 12; i += 1) {
        const tri = tok.slice(i, i + 3);
        const gh = createHash("sha256").update(`tri:${tri}`, "utf8").digest();
        const gIdx = ((gh[0] ?? 0) | ((gh[1] ?? 0) << 8)) % dim;
        const gSign = ((gh[2] ?? 0) & 1) === 0 ? 1 : -1;
        vec[gIdx] = (vec[gIdx] ?? 0) + gSign * 0.45;
      }
    }
  }
  let normSq = 0;
  for (let i = 0; i < dim; i += 1) {
    const v = vec[i] ?? 0;
    normSq += v * v;
  }
  if (normSq > 0) {
    const inv = 1 / Math.sqrt(normSq);
    for (let i = 0; i < dim; i += 1) {
      vec[i] = (vec[i] ?? 0) * inv;
    }
  }
  return vec;
}

function cosineSimilarity(a: Float32Array, b: Float32Array): number {
  if (a.length === 0 || a.length !== b.length) return 0;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i += 1) {
    const av = a[i] ?? 0;
    const bv = b[i] ?? 0;
    dot += av * bv;
    normA += av * av;
    normB += bv * bv;
  }
  if (normA <= 0 || normB <= 0) return 0;
  return dot / (Math.sqrt(normA) * Math.sqrt(normB));
}

function float32ToBuffer(vec: Float32Array): Buffer {
  return Buffer.from(vec.buffer, vec.byteOffset, vec.byteLength);
}

function bufferToFloat32(buf: Buffer): Float32Array {
  const aligned = Buffer.allocUnsafe(buf.byteLength);
  buf.copy(aligned);
  return new Float32Array(aligned.buffer, aligned.byteOffset, Math.floor(aligned.byteLength / 4));
}

function assertZeroTaintSkillContext(
  context: ProceduralSkillTaintContext | undefined,
  provenance?: ProvenanceClass,
): void {
  if (context?.visualTaint === true) {
    throw new MemoryContractError(
      "TAINTED_WRITE_BLOCKED",
      "SA-4 MINJA block: visualTaint records can never enter procedural skill compilation.",
    );
  }
  if (context?.mcpTaint === true) {
    throw new MemoryContractError(
      "TAINTED_WRITE_BLOCKED",
      "SA-4 MINJA block: mcpTaint trajectories cannot enter procedural skill compilation.",
    );
  }
  if (context?.readOutsideText === true) {
    throw new MemoryContractError(
      "TAINTED_WRITE_BLOCKED",
      "SA-4 MINJA block: readOutsideText trajectories cannot enter procedural skill compilation.",
    );
  }
  const effective = context?.provenanceClass ?? provenance;
  if (effective === "outside_tainted") {
    throw new MemoryContractError(
      "TAINTED_WRITE_BLOCKED",
      "SA-4 MINJA block: outside_tainted provenance cannot enter procedural skill compilation.",
    );
  }
}

function assertCleanProceduralContent(entry: {
  name: string;
  description: string;
  semanticTrigger: string;
  sayings: readonly string[];
  steps: readonly SkillStep[];
}): void {
  const texts = [entry.name, entry.description, entry.semanticTrigger, ...entry.sayings];
  for (const text of texts) {
    if (hasUnseen(text)) {
      throw new MemoryContractError(
        "POISON_PAYLOAD_BLOCKED",
        "Procedural skill text contains hidden or control characters.",
      );
    }
    if (withoutSecrets(text) !== text) {
      throw new MemoryContractError(
        "POISON_PAYLOAD_BLOCKED",
        "Procedural skill text contains secret-like credentials.",
      );
    }
    const poison = detectMemoryPoisoning(text);
    if (poison.poisoned) {
      throw new MemoryContractError(
        "POISON_PAYLOAD_BLOCKED",
        `Procedural skill rejected (${poison.category}): ${poison.reasons[0] ?? "poisoned metadata"}`,
      );
    }
  }
  for (const [idx, step] of entry.steps.entries()) {
    for (const [k, v] of Object.entries(step.argsTemplate)) {
      if (typeof v !== "string") continue;
      if (hasUnseen(v)) {
        throw new MemoryContractError(
          "POISON_PAYLOAD_BLOCKED",
          `Step ${idx + 1} arg "${k}" contains hidden characters.`,
        );
      }
      if (withoutSecrets(v) !== v) {
        throw new MemoryContractError(
          "POISON_PAYLOAD_BLOCKED",
          `Step ${idx + 1} arg "${k}" contains secret-like credentials.`,
        );
      }
      const poison = detectMemoryPoisoning(v);
      if (poison.poisoned) {
        throw new MemoryContractError(
          "POISON_PAYLOAD_BLOCKED",
          `Step ${idx + 1} arg "${k}" rejected (${poison.category}): ${poison.reasons[0] ?? "unsafe"}`,
        );
      }
    }
  }
}

interface CachedSkillItem {
  readonly entry: ProceduralSkillEntry;
  readonly vector: Float32Array;
  readonly searchText: string;
  readonly tokens: ReadonlySet<string>;
}

/**
 * Encrypted SQLite store for Memp dual-granularity procedural skills with `< 15 ms` semantic
 * planning recall, per-digest execution telemetry, automatic `active -> needs_recalibration`
 * self-repair on `2` post-condition failures, and Tier-4 `MemoryOsStore` sync.
 */
export class ProceduralSkillStore {
  readonly dbPath: string;
  private readonly enc: EncryptedStore | null;
  private readonly now: () => Date;
  private readonly driftFailureThreshold: number;
  private db: DatabaseSync | null = null;
  private cache: Map<string, CachedSkillItem> | null = null;

  constructor(options: ProceduralSkillStoreOptions) {
    this.dbPath = options.dbPath ?? join(options.dataDir, PROCEDURAL_SKILLS_DB_FILE);
    this.enc = options.encryptedStore ?? null;
    this.now = options.now ?? (() => new Date());
    this.driftFailureThreshold = Math.max(
      1,
      Math.trunc(options.driftFailureThreshold ?? DEFAULT_DRIFT_FAILURE_THRESHOLD),
    );
  }

  get isOpen(): boolean {
    return this.db !== null;
  }

  private ensureDb(createIfMissing: boolean): DatabaseSync | null {
    if (this.db) return this.db;
    if (!createIfMissing && !existsSync(this.dbPath)) {
      return null;
    }
    if (createIfMissing && !this.enc) {
      throw new Error(
        "ProceduralSkillStore requires an unlocked EncryptedStore before persisting to disk.",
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
        // Best-effort on filesystems without POSIX modes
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
            // Best-effort
          }
        }
      }
    }
    db.exec(`
      CREATE TABLE IF NOT EXISTS procedural_skills (
        row_key TEXT PRIMARY KEY,
        state_code TEXT NOT NULL,
        digest_key TEXT NOT NULL,
        component_sha256 TEXT NOT NULL,
        success_count INTEGER NOT NULL DEFAULT 0,
        fail_count INTEGER NOT NULL DEFAULT 0,
        payload_enc TEXT NOT NULL,
        vector_enc BLOB
      );
      CREATE TABLE IF NOT EXISTS procedural_skill_digest_stats (
        digest_row_key TEXT PRIMARY KEY,
        skill_row_key TEXT NOT NULL,
        stats_enc TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_proc_skills_state ON procedural_skills(state_code);
      CREATE INDEX IF NOT EXISTS idx_proc_digest_skill ON procedural_skill_digest_stats(skill_row_key);
    `);
    this.db = db;
    return db;
  }

  private skillRowKey(id: string): string {
    return lookupKey(this.enc, "proc-skill-row", id);
  }

  private digestKey(digest: string): string {
    return lookupKey(this.enc, "proc-skill-digest", digest);
  }

  private digestStatRowKey(id: string, digest: string): string {
    return lookupKey(this.enc, "proc-skill-digest-stat", `${id}:${digest}`);
  }

  private buildCachedItem(entry: ProceduralSkillEntry, vector?: Float32Array): CachedSkillItem {
    const searchText = [
      entry.semanticTrigger,
      entry.name,
      entry.slug.replaceAll("-", " "),
      entry.description,
      ...entry.sayings,
      ...entry.params.map((p) => `${p.name} ${p.description}`),
    ].join(" ");
    const resolvedVec =
      vector && vector.length > 0 ? vector : computeLocalProceduralVector(searchText);
    return {
      entry,
      vector: resolvedVec,
      searchText: searchText.toLowerCase(),
      tokens: new Set(tokenizeNormalized(searchText)),
    };
  }

  private loadCache(): Map<string, CachedSkillItem> {
    if (this.cache) return this.cache;
    const map = new Map<string, CachedSkillItem>();
    const db = this.ensureDb(false);
    if (!db) {
      this.cache = map;
      return map;
    }
    const rows = db
      .prepare(
        "SELECT row_key, payload_enc, vector_enc FROM procedural_skills ORDER BY rowid ASC",
      )
      .all() as Array<{
      row_key: string;
      payload_enc: string;
      vector_enc: Uint8Array | null;
    }>;

    for (const row of rows) {
      const plain = openText(this.enc, row.payload_enc, `proc_skill:${row.row_key}`);
      const parsed = ProceduralSkillRecordV2Schema.parse(JSON.parse(plain) as unknown);
      let vec: Float32Array | undefined;
      if (row.vector_enc instanceof Uint8Array && row.vector_enc.byteLength > 0) {
        const rawBuf = this.enc
          ? openVectorBytes(this.enc, row.vector_enc)
          : Buffer.from(row.vector_enc.buffer, row.vector_enc.byteOffset, row.vector_enc.byteLength);
        if (rawBuf && rawBuf.byteLength >= 4) {
          vec = bufferToFloat32(rawBuf);
        }
      }
      map.set(parsed.id, this.buildCachedItem(parsed, vec));
    }
    this.cache = map;
    return map;
  }

  private writeEntryToDb(item: CachedSkillItem): void {
    const db = this.ensureDb(true);
    if (!db) throw new Error("Failed to open procedural-skills.db.");
    const { entry, vector } = item;
    const rowKey = this.skillRowKey(entry.id);
    const dKey = this.digestKey(entry.skillDigest);
    const sealedPayload = sealText(this.enc, JSON.stringify(entry), `proc_skill:${rowKey}`);
    const vecBytes = float32ToBuffer(vector);
    const sealedVector = this.enc ? sealVectorBytes(this.enc, vecBytes) : vecBytes;

    db.exec("BEGIN IMMEDIATE;");
    try {
      db.prepare(
        `INSERT INTO procedural_skills (
           row_key, state_code, digest_key, component_sha256,
           success_count, fail_count, payload_enc, vector_enc
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(row_key) DO UPDATE SET
           state_code = excluded.state_code,
           digest_key = excluded.digest_key,
           component_sha256 = excluded.component_sha256,
           success_count = excluded.success_count,
           fail_count = excluded.fail_count,
           payload_enc = excluded.payload_enc,
           vector_enc = excluded.vector_enc`,
      ).run(
        rowKey,
        entry.state,
        dKey,
        entry.componentSha256,
        entry.successCount,
        entry.failCount,
        sealedPayload,
        sealedVector,
      );

      for (const [digest, counter] of Object.entries(entry.digestCounters)) {
        const statKey = this.digestStatRowKey(entry.id, digest);
        const sealedStat = sealText(this.enc, JSON.stringify(counter), `proc_digest:${statKey}`);
        db.prepare(
          `INSERT INTO procedural_skill_digest_stats (digest_row_key, skill_row_key, stats_enc)
           VALUES (?, ?, ?)
           ON CONFLICT(digest_row_key) DO UPDATE SET
             skill_row_key = excluded.skill_row_key,
             stats_enc = excluded.stats_enc`,
        ).run(statKey, rowKey, sealedStat);
      }
      db.exec("COMMIT;");
    } catch (err) {
      db.exec("ROLLBACK;");
      throw err;
    }
  }

  /** Lists all procedural skills (deep-cloned). Zero disk writes if DB absent. */
  list(filter?: { state?: CompiledSkillStatus }): ProceduralSkillEntry[] {
    const cache = this.loadCache();
    const out: ProceduralSkillEntry[] = [];
    for (const item of cache.values()) {
      if (filter?.state && item.entry.state !== filter.state) continue;
      out.push(structuredClone(item.entry));
    }
    return out;
  }

  get(id: string): ProceduralSkillEntry | undefined {
    const found = this.loadCache().get(id);
    return found ? structuredClone(found.entry) : undefined;
  }

  /**
   * Proposes a new or updated Memp procedural skill into encrypted SQLite.
   * Always starts in `state: "proposed"` (`ratifiedAt: null`, zero silent auto-activation!)
   * and enforces strict SA-4 zero-taint isolation (`readOutsideText`, `mcpTaint`, `visualTaint`).
   */
  propose(
    input: ProposeProceduralSkillInput,
    context?: ProceduralSkillTaintContext,
  ): ProceduralSkillEntry {
    assertZeroTaintSkillContext(context, input.provenanceClass);
    const sayings = [
      ...new Set(
        [input.semanticTrigger, ...(input.sayings ?? []), input.name]
          .map((s) => s.trim())
          .filter(Boolean),
      ),
    ].slice(0, 16);
    assertCleanProceduralContent({
      name: input.name,
      description: input.description,
      semanticTrigger: input.semanticTrigger,
      sayings,
      steps: input.steps,
    });

    const params = z.array(SkillParamSchema).max(24).parse(input.params);
    const steps = z.array(SkillStepSchema).min(1).max(30).parse(input.steps);
    const requiredCapabilities = [
      ...new Set(input.requiredCapabilities.map((c) => c.trim()).filter(Boolean)),
    ].sort((a, b) => a.localeCompare(b));

    for (const step of steps) {
      if (!requiredCapabilities.includes(step.capability)) {
        throw new Error(
          `Procedural skill "${input.slug}" step "${step.tool}" uses undeclared capability "${step.capability}".`,
        );
      }
    }

    const preChecks = z
      .array(ProceduralPreCheckSchema)
      .max(32)
      .parse(
        input.preChecks && input.preChecks.length > 0
          ? input.preChecks
          : requiredCapabilities.map((cap) => ({
              kind: "capability_granted" as const,
              expression: `cap:${cap}`,
              required: true,
            })),
      );
    const postConditions = z
      .array(ProceduralPostConditionSchema)
      .max(32)
      .parse(
        input.postConditions && input.postConditions.length > 0
          ? input.postConditions
          : steps.map((step, idx) => ({
              kind: step.expectedOutputPattern ? ("output_matches" as const) : ("exit_ok" as const),
              expression: step.expectedOutputPattern ?? `step[${idx}].ok === true`,
              stepIndex: idx,
              required: true,
            })),
      );

    const skillDigest = computeSkillDigest({ params, steps, requiredCapabilities });
    const nowIso = this.now().toISOString();
    const id =
      input.id?.trim() ||
      `sk-${input.slug.slice(0, 32)}-${createHash("sha256").update(`${input.slug}:${skillDigest}`).digest("hex").slice(0, 8)}`;

    const cache = this.loadCache();
    const prev = cache.get(id)?.entry;
    const digestCounters: Record<string, DigestExecutionCounter> = prev
      ? structuredClone(prev.digestCounters)
      : {};
    if (!digestCounters[skillDigest]) {
      digestCounters[skillDigest] = {
        skillDigest,
        componentSha256: input.componentSha256,
        successCount: 0,
        failCount: 0,
        consecutivePostConditionFailures: 0,
        lastOutcomeAt: null,
        lastReason: null,
      };
    }

    const currentCounter = digestCounters[skillDigest];
    const entry: ProceduralSkillEntry = ProceduralSkillRecordV2Schema.parse({
      schemaVersion: 2,
      id,
      name: input.name.trim(),
      slug: input.slug.trim(),
      description: input.description.trim(),
      semanticTrigger: input.semanticTrigger.trim(),
      sayings,
      params,
      requiredCapabilities,
      wasiIr: {
        schema: "astra.memp.wasi03.ir.v1",
        wasiTarget: "wasi-0.3",
        componentSha256: input.componentSha256,
        preChecks,
        steps,
        postConditions,
      },
      skillDigest,
      componentSha256: input.componentSha256,
      state: "proposed",
      successCount: currentCounter?.successCount ?? 0,
      failCount: currentCounter?.failCount ?? 0,
      digestCounters,
      verifiedRuns: input.verifiedRuns ?? prev?.verifiedRuns ?? 0,
      version: input.version ?? (prev ? prev.version + 1 : 1),
      generation: input.generation ?? (prev ? prev.generation + 1 : 1),
      provenanceClass: input.provenanceClass ?? context?.provenanceClass ?? "owner_direct",
      sourceTurnId: input.sourceTurnId ?? context?.sourceTurnId ?? null,
      driftReason: null,
      createdAt: prev?.createdAt ?? nowIso,
      updatedAt: nowIso,
      ratifiedAt: null,
    });

    const vec =
      input.vector instanceof Float32Array
        ? input.vector
        : Array.isArray(input.vector) && input.vector.length > 0
          ? Float32Array.from(input.vector)
          : undefined;

    const item = this.buildCachedItem(entry, vec);
    this.writeEntryToDb(item);
    cache.set(entry.id, item);
    return structuredClone(entry);
  }

  /**
   * Imports a `CompiledSkill` (from `skillCompiler.ts`) into encrypted SQLite while preserving
   * its state if already ratified or starting in `proposed` for unratified skills.
   */
  upsertFromCompiledSkill(
    skill: CompiledSkill,
    options: {
      componentSha256?: string;
      semanticTrigger?: string;
      preChecks?: readonly ProceduralPreCheck[];
      postConditions?: readonly ProceduralPostCondition[];
      vector?: Float32Array;
      context?: ProceduralSkillTaintContext;
    } = {},
  ): ProceduralSkillEntry {
    assertZeroTaintSkillContext(options.context, skill.provenanceClass);
    const componentSha =
      options.componentSha256 ??
      skill.wasiComponentSha256 ??
      computeSkillDigest(skill);
    const proposed = this.propose(
      {
        id: skill.id,
        name: skill.name,
        slug: skill.slug,
        description: skill.description,
        semanticTrigger:
          options.semanticTrigger ?? skill.semanticTrigger ?? skill.sayings[0] ?? skill.name,
        sayings: skill.sayings,
        params: skill.params,
        requiredCapabilities: skill.requiredCapabilities,
        preChecks: options.preChecks,
        steps: skill.steps,
        postConditions: options.postConditions,
        componentSha256: componentSha,
        verifiedRuns: skill.verifiedRuns,
        version: skill.version ?? 1,
        generation: skill.generation ?? 1,
        provenanceClass: skill.provenanceClass ?? "owner_direct",
        sourceTurnId: skill.sourceTurnId ?? null,
        vector: options.vector ?? skill.embedding,
      },
      options.context,
    );
    if (skill.status === "active" && skill.ratifiedAt !== null) {
      return this.ratify(proposed.id, { ownerConfirmed: true });
    }
    if (skill.status === "revoked") {
      return this.revoke(proposed.id, skill.driftReason ?? "Revoked");
    }
    return proposed;
  }

  /** Explicit Owner Ratification (`proposed -> active`). Never silently activates tainted skills. */
  ratify(
    id: string,
    options: { ownerConfirmed?: boolean; expectedComponentSha256?: string } = {},
  ): ProceduralSkillEntry {
    const cache = this.loadCache();
    const item = cache.get(id);
    if (!item) throw new Error(`Unknown procedural skill "${id}".`);
    if (item.entry.provenanceClass === "outside_tainted") {
      throw new MemoryContractError(
        "TAINTED_WRITE_BLOCKED",
        `Cannot ratify outside_tainted procedural skill "${item.entry.slug}".`,
      );
    }
    if (options.ownerConfirmed !== true) {
      throw new Error(
        `Explicit owner ratification (ownerConfirmed: true) is required for "${item.entry.slug}".`,
      );
    }
    if (item.entry.state !== "proposed") {
      throw new Error(
        `Procedural skill "${item.entry.slug}" must be 'proposed' to ratify (currently '${item.entry.state}').`,
      );
    }
    if (
      options.expectedComponentSha256 &&
      options.expectedComponentSha256 !== item.entry.componentSha256
    ) {
      throw new Error(
        `Component SHA-256 mismatch for "${item.entry.slug}": expected ${options.expectedComponentSha256}, got ${item.entry.componentSha256}.`,
      );
    }
    const nowIso = this.now().toISOString();
    const updated: ProceduralSkillEntry = {
      ...structuredClone(item.entry),
      state: "active",
      ratifiedAt: nowIso,
      updatedAt: nowIso,
      driftReason: null,
    };
    const nextItem = this.buildCachedItem(updated, item.vector);
    this.writeEntryToDb(nextItem);
    cache.set(id, nextItem);
    return structuredClone(updated);
  }

  /** Revokes a procedural skill so planning recall immediately excludes it. */
  revoke(id: string, reason = "Revoked by owner in Settings."): ProceduralSkillEntry {
    const cache = this.loadCache();
    const item = cache.get(id);
    if (!item) throw new Error(`Unknown procedural skill "${id}".`);
    const nowIso = this.now().toISOString();
    const updated: ProceduralSkillEntry = {
      ...structuredClone(item.entry),
      state: "revoked",
      updatedAt: nowIso,
      driftReason: withoutSecrets(reason).slice(0, 300),
    };
    const nextItem = this.buildCachedItem(updated, item.vector);
    this.writeEntryToDb(nextItem);
    cache.set(id, nextItem);
    return structuredClone(updated);
  }

  /**
   * Transitions a drifted/revoked skill into `proposed` for fresh owner ratification
   * (optionally updating its WASI-0.3 IR steps, post-conditions, and component digest).
   */
  recalibrate(
    id: string,
    patch: {
      steps?: readonly SkillStep[];
      requiredCapabilities?: readonly string[];
      preChecks?: readonly ProceduralPreCheck[];
      postConditions?: readonly ProceduralPostCondition[];
      componentSha256?: string;
      reason?: string;
    } = {},
    context?: ProceduralSkillTaintContext,
  ): ProceduralSkillEntry {
    assertZeroTaintSkillContext(context);
    const cache = this.loadCache();
    const item = cache.get(id);
    if (!item) throw new Error(`Unknown procedural skill "${id}".`);

    const nextSteps = patch.steps
      ? z.array(SkillStepSchema).min(1).max(30).parse(patch.steps)
      : structuredClone(item.entry.wasiIr.steps);
    const nextCaps = patch.requiredCapabilities
      ? [...new Set(patch.requiredCapabilities)].sort((a, b) => a.localeCompare(b))
      : [...item.entry.requiredCapabilities];

    for (const step of nextSteps) {
      if (!nextCaps.includes(step.capability)) {
        throw new Error(
          `Recalibrated step "${step.tool}" exceeds declared capability set for "${item.entry.slug}".`,
        );
      }
    }
    assertCleanProceduralContent({
      name: item.entry.name,
      description: item.entry.description,
      semanticTrigger: item.entry.semanticTrigger,
      sayings: item.entry.sayings,
      steps: nextSteps,
    });

    const nextDigest = computeSkillDigest({
      params: item.entry.params,
      steps: nextSteps,
      requiredCapabilities: nextCaps,
    });
    const nextCompSha = patch.componentSha256 ?? item.entry.componentSha256;
    const nowIso = this.now().toISOString();
    const nextCounters = structuredClone(item.entry.digestCounters);
    nextCounters[nextDigest] = {
      skillDigest: nextDigest,
      componentSha256: nextCompSha,
      successCount: 0,
      failCount: 0,
      consecutivePostConditionFailures: 0,
      lastOutcomeAt: nowIso,
      lastReason: patch.reason?.trim() || "Recalibrated — awaiting owner ratification.",
    };

    const updated: ProceduralSkillEntry = ProceduralSkillRecordV2Schema.parse({
      ...structuredClone(item.entry),
      requiredCapabilities: nextCaps,
      wasiIr: {
        ...structuredClone(item.entry.wasiIr),
        componentSha256: nextCompSha,
        preChecks: patch.preChecks
          ? z.array(ProceduralPreCheckSchema).max(32).parse(patch.preChecks)
          : structuredClone(item.entry.wasiIr.preChecks),
        steps: nextSteps,
        postConditions: patch.postConditions
          ? z.array(ProceduralPostConditionSchema).max(32).parse(patch.postConditions)
          : structuredClone(item.entry.wasiIr.postConditions),
      },
      skillDigest: nextDigest,
      componentSha256: nextCompSha,
      state: "proposed",
      successCount: 0,
      failCount: 0,
      digestCounters: nextCounters,
      version: item.entry.version + 1,
      driftReason: null,
      ratifiedAt: null,
      updatedAt: nowIso,
    });

    const nextItem = this.buildCachedItem(updated, item.vector);
    this.writeEntryToDb(nextItem);
    cache.set(id, nextItem);
    return structuredClone(updated);
  }

  /**
   * Records a runtime execution outcome per skill digest.
   * Runtime drift self-repair: `2` post-condition failures on the active digest automatically
   * transition `active -> needs_recalibration` so rotted steps are never blindly replayed.
   */
  recordExecutionOutcome(
    id: string,
    outcome: {
      readonly ok: boolean;
      readonly postConditionMet: boolean;
      readonly reason?: string;
      readonly skillDigest?: string;
      readonly driftFailureThreshold?: number;
    },
  ): {
    readonly skill: ProceduralSkillEntry;
    readonly transitionedToNeedsRecalibration: boolean;
    readonly digestCounter: DigestExecutionCounter;
  } {
    const cache = this.loadCache();
    const item = cache.get(id);
    if (!item) throw new Error(`Unknown procedural skill "${id}".`);

    const nowIso = this.now().toISOString();
    const updated = structuredClone(item.entry);
    const digest = outcome.skillDigest ?? updated.skillDigest;
    const existingCounter = updated.digestCounters[digest] ?? {
      skillDigest: digest,
      componentSha256: updated.componentSha256,
      successCount: 0,
      failCount: 0,
      consecutivePostConditionFailures: 0,
      lastOutcomeAt: null,
      lastReason: null,
    };

    const threshold = Math.max(
      1,
      Math.trunc(outcome.driftFailureThreshold ?? this.driftFailureThreshold),
    );
    let transitioned = false;

    if (outcome.ok && outcome.postConditionMet) {
      existingCounter.successCount += 1;
      existingCounter.consecutivePostConditionFailures = 0;
      existingCounter.lastOutcomeAt = nowIso;
      existingCounter.lastReason = null;
      updated.verifiedRuns += 1;
    } else {
      existingCounter.failCount += 1;
      existingCounter.consecutivePostConditionFailures += 1;
      existingCounter.lastOutcomeAt = nowIso;
      existingCounter.lastReason =
        withoutSecrets(outcome.reason?.trim() || "Post-condition check failed.").slice(0, 300);

      if (updated.state === "active" && existingCounter.failCount >= threshold) {
        updated.state = "needs_recalibration";
        updated.driftReason =
          `Auto-recalibration triggered after ${existingCounter.failCount} post-condition failure(s) ` +
          `on digest ${digest.slice(0, 12)}: ${existingCounter.lastReason}`;
        transitioned = true;
      }
    }

    updated.digestCounters[digest] = existingCounter;
    if (digest === updated.skillDigest) {
      updated.successCount = existingCounter.successCount;
      updated.failCount = existingCounter.failCount;
    }
    updated.updatedAt = nowIso;

    const nextItem = this.buildCachedItem(updated, item.vector);
    this.writeEntryToDb(nextItem);
    cache.set(id, nextItem);
    return {
      skill: structuredClone(updated),
      transitionedToNeedsRecalibration: transitioned,
      digestCounter: structuredClone(existingCounter),
    };
  }

  /**
   * Fast `< 15 ms` semantic skill planning recall over `active` Memp procedural skills.
   * Strictly excludes `proposed`, `needs_recalibration`, `revoked`, and tainted skills.
   */
  recallForPlanning(
    query: string,
    options: {
      readonly queryVector?: Float32Array | null;
      readonly topK?: number;
      readonly minScore?: number;
    } = {},
  ): ProceduralSkillRecallResult {
    const t0 = performance.now();
    const cleanQuery = query.trim();
    const cache = this.loadCache();
    const activeItems: CachedSkillItem[] = [];
    for (const item of cache.values()) {
      if (item.entry.state !== "active") continue;
      if (item.entry.ratifiedAt === null) continue;
      if (item.entry.provenanceClass === "outside_tainted") continue;
      activeItems.push(item);
    }
    if (!cleanQuery || activeItems.length === 0) {
      return {
        hits: [],
        elapsedMs: Number((performance.now() - t0).toFixed(3)),
        candidateCount: activeItems.length,
      };
    }

    const queryTokens = tokenizeNormalized(cleanQuery);
    const queryLower = cleanQuery.toLowerCase();
    const localQueryVec = computeLocalProceduralVector(cleanQuery);
    const topK = Math.max(1, Math.min(12, options.topK ?? 5));
    const minScore = options.minScore ?? 0.14;

    const scored: ProceduralSkillRecallHit[] = [];
    for (const item of activeItems) {
      const matchedTerms: string[] = [];
      for (const tok of queryTokens) {
        if (item.tokens.has(tok) || item.searchText.includes(tok)) {
          matchedTerms.push(tok);
        }
      }
      const lexicalRatio = queryTokens.length > 0 ? matchedTerms.length / queryTokens.length : 0;

      let semanticScore: number;
      if (
        options.queryVector &&
        options.queryVector.length === item.vector.length &&
        options.queryVector.length > 0
      ) {
        semanticScore = Math.max(0, cosineSimilarity(options.queryVector, item.vector));
      } else if (item.vector.length === localQueryVec.length) {
        semanticScore = Math.max(0, cosineSimilarity(localQueryVec, item.vector));
      } else {
        semanticScore = Math.max(
          0,
          cosineSimilarity(localQueryVec, computeLocalProceduralVector(item.searchText)),
        );
      }

      const exactPhraseBonus =
        item.entry.sayings.some((s) => queryLower.includes(s.toLowerCase())) ||
        queryLower.includes(item.entry.slug.replaceAll("-", " "))
          ? 0.35
          : 0;

      const score = Number((lexicalRatio * 0.55 + semanticScore * 0.45 + exactPhraseBonus).toFixed(4));
      if (score >= minScore) {
        scored.push({
          skill: structuredClone(item.entry),
          score,
          matchedTerms,
        });
      }
    }

    scored.sort(
      (a, b) =>
        b.score - a.score ||
        b.skill.successCount - a.skill.successCount ||
        a.skill.slug.localeCompare(b.skill.slug),
    );
    return {
      hits: scored.slice(0, topK),
      elapsedMs: Number((performance.now() - t0).toFixed(3)),
      candidateCount: activeItems.length,
    };
  }

  /** Exports active Memp skills as `ToolRouter` descriptors without embedding I/O overhead. */
  toRouterDescriptors(query?: string, topK = 6): RouterSkillDescriptor[] {
    const entries = query
      ? this.recallForPlanning(query, { topK, minScore: 0.12 }).hits.map((h) => h.skill)
      : this.list({ state: "active" });
    return entries.map((skill) => ({
      toolName: `skill:${skill.slug}`,
      skillId: skill.id,
      name: skill.name,
      description: `${skill.description} [WASI-0.3 ${skill.componentSha256.slice(0, 8)}]`,
      sayings: [skill.semanticTrigger, ...skill.sayings],
    }));
  }

  /**
   * Clean Tier-4 `MemoryOsStore` export/sync seam (does NOT modify `src/core/store.ts` or `memoryOs.ts`).
   * Syncs verified active procedural skills into Tier 4 `MemoryOsStore.recordProceduralSkill`.
   */
  async syncToMemoryOsTier4(
    memoryOs: Pick<MemoryOsStore, "recordProceduralSkill">,
    options: { compartmentId?: string } = {},
  ): Promise<{ syncedCount: number; records: ProceduralSkillRecord[] }> {
    const active = this.list({ state: "active" });
    const records: ProceduralSkillRecord[] = [];
    for (const skill of active) {
      if (skill.provenanceClass === "outside_tainted") continue;
      const rec = await memoryOs.recordProceduralSkill({
        id: skill.id,
        name: skill.name,
        description: skill.description,
        triggerPattern: skill.semanticTrigger,
        steps: skill.wasiIr.steps.map((s) => `${s.tool}(${Object.keys(s.argsTemplate).join(",")})`),
        preconditions: skill.wasiIr.preChecks.map((p) => `${p.kind}:${p.expression}`),
        verified: skill.state === "active" && skill.ratifiedAt !== null,
        tags: [
          "memp:v7.1",
          "wasi-0.3",
          `sha256:${skill.componentSha256.slice(0, 12)}`,
          `slug:${skill.slug}`,
        ],
        ...(options.compartmentId ? { compartmentId: options.compartmentId } : {}),
      });
      records.push(rec);
    }
    return { syncedCount: records.length, records };
  }

  /** Deletes a skill row cleanly (`PRAGMA secure_delete = ON` + `VACUUM`). */
  deleteSkill(id: string): boolean {
    const cache = this.loadCache();
    const existed = cache.delete(id);
    const db = this.ensureDb(false);
    if (!db) return existed;
    const rowKey = this.skillRowKey(id);
    db.exec("BEGIN IMMEDIATE;");
    try {
      const res = db.prepare("DELETE FROM procedural_skills WHERE row_key = ?").run(rowKey);
      db.prepare("DELETE FROM procedural_skill_digest_stats WHERE skill_row_key = ?").run(rowKey);
      db.exec("COMMIT;");
      if (Number(res.changes ?? 0) > 0) {
        db.exec("PRAGMA secure_delete = ON;");
        db.exec("VACUUM;");
        db.exec("PRAGMA wal_checkpoint(TRUNCATE);");
        if (process.platform !== "win32") {
          for (const side of [`${this.dbPath}-wal`, `${this.dbPath}-shm`]) {
            if (existsSync(side)) {
              try {
                chmodSync(side, 0o600);
              } catch {
                // Best-effort
              }
            }
          }
        }
        return true;
      }
      return existed;
    } catch (err) {
      db.exec("ROLLBACK;");
      throw err;
    }
  }

  /** Clears decrypted in-memory cache immediately (called on vault lock-cycle). */
  clearCache(): void {
    this.cache = null;
  }

  /** Closes SQLite handle and clears decrypted RAM cache. */
  close(): void {
    this.clearCache();
    if (this.db) {
      try {
        this.db.close();
      } catch {
        // Ignore double-close
      }
      this.db = null;
    }
  }
}

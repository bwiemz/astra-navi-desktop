import {
  createCipheriv,
  createDecipheriv,
  createHash,
  hkdfSync,
  randomBytes,
  randomUUID,
} from "node:crypto";
import { mkdir, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { z } from "zod";
import { writeFileDurably } from "./durableFile.ts";
import type { EncryptedStore } from "./encryptedStore.ts";
import {
  DEFAULT_SYNONYMY_COSINE,
  EncryptedHippoRagSqliteIndex,
  type AssociativeSearchResult,
  type SynonymyEdge,
} from "./hippoRagPpr.ts";
import { isUntrustedOrLocalOnlyMemory, type Memory, type MemoryStore } from "./memory.ts";
import { compileErasureTokenMatcher } from "./memory/policy.ts";
import { SealedDocument } from "./sealedFile.ts";
import { withoutSecrets } from "./secrets.ts";
import type { HerStore } from "./store.ts";

/**
 * Phase v5.1 6-Tier Local Encrypted Memory OS (`MIRIX-2.0` / `A-MEM` / `Graphiti`).
 *
 * Persisted strictly sealed in `memory-os.enc` (via `EncryptedStore` / `SealedDocument`,
 * zero plaintext in `dataDir`, zero cold-boot writes) using `opQueue` serialization and
 * crash-durable writes (`writeFileDurably`).
 *
 * The 6 Tiers:
 * 1. Core / Working Tier: active persona facts & hot scratchpad.
 * 2. Episodic Bitemporal Tier (`Graphiti`): event/fact records with
 *    `(validFrom, validTo, ingestedAt, supersededAt)` supporting fact updates,
 *    supersession/contradictions, and exact point-in-time `(asOfValid, asOfIngested)` queries.
 * 3. Semantic Knowledge Graph Tier (`A-MEM`): atomic Zettelkasten notes with evolving
 *    bidirectional cross-links (`links[]`, `tags[]`, `provenanceParents[]`) and multi-hop
 *    provenance hypergraph traversal.
 * 4. Procedural / Skill Tier: verified workflow/skill procedures isolated from personal facts.
 * 5. Resource / Artifact Index Tier: pointers & SHA-256 digests to local docs/builds/code.
 * 6. Encrypted Compartment Vault Tier: per-compartment HKDF-SHA256 derived AES-256-GCM keys
 *    so shredding a compartment key cryptographically destroys its encrypted payload.
 */

/** Sealed Memory OS filename inside `dataDir` (registered in `zpDataDir.ts` & `profileBackup.ts`). */
export const MEMORY_OS_SEALED_FILE = "memory-os.enc" as const;

export const DEFAULT_COMPARTMENT_ID = "default" as const;

const SHA256_HEX_RE = /^[0-9a-f]{64}$/i;

// ─── Zod Schemas for All 6 Tiers ──────────────────────────────────────────────

export const CoreWorkingFactSchema = z.object({
  id: z.string().min(1).max(128),
  key: z.string().min(1).max(160),
  value: z.string().max(4000),
  priority: z.number().int().min(0).max(100).default(50),
  pinned: z.boolean().default(false),
  compartmentId: z.string().min(1).max(96).default(DEFAULT_COMPARTMENT_ID),
  provenanceParents: z.array(z.string().min(1).max(128)).max(64).default([]),
  createdAt: z.string().min(1).max(64),
  updatedAt: z.string().min(1).max(64),
});
export type CoreWorkingFact = z.infer<typeof CoreWorkingFactSchema>;

export const WorkingScratchpadItemSchema = z.object({
  id: z.string().min(1).max(128),
  text: z.string().max(4000),
  compartmentId: z.string().min(1).max(96).default(DEFAULT_COMPARTMENT_ID),
  provenanceParents: z.array(z.string().min(1).max(128)).max(64).default([]),
  createdAt: z.string().min(1).max(64),
  expiresAt: z.string().max(64).nullable().default(null),
});
export type WorkingScratchpadItem = z.infer<typeof WorkingScratchpadItemSchema>;

export const BitemporalEpisodicRecordSchema = z.object({
  id: z.string().min(1).max(128),
  entity: z.string().min(1).max(160),
  attribute: z.string().min(1).max(160),
  value: z.string().max(4000),
  summary: z.string().max(4000),
  compartmentId: z.string().min(1).max(96).default(DEFAULT_COMPARTMENT_ID),
  sourceTurnId: z.string().max(128).nullable().default(null),
  turnNumber: z.number().int().min(0).default(0),
  provenanceParents: z.array(z.string().min(1).max(128)).max(64).default([]),
  tags: z.array(z.string().min(1).max(80)).max(32).default([]),
  confidence: z.number().min(0).max(1).default(1),
  /** Start of real-world validity interval (ISO 8601). */
  validFrom: z.string().min(1).max(64),
  /** End of real-world validity interval (ISO 8601, or null if open-ended). */
  validTo: z.string().max(64).nullable().default(null),
  /** Original explicit validTo before any later supersession closed it. */
  explicitValidTo: z.string().max(64).nullable().default(null),
  /** Transaction/ingestion timestamp when Astra learned this fact (ISO 8601). */
  ingestedAt: z.string().min(1).max(64),
  /** Transaction timestamp when a newer fact superseded this record (ISO 8601, or null). */
  supersededAt: z.string().max(64).nullable().default(null),
  supersededById: z.string().max(128).nullable().default(null),
});
export type BitemporalEpisodicRecord = z.infer<typeof BitemporalEpisodicRecordSchema>;

export const SemanticCrossLinkSchema = z.object({
  targetId: z.string().min(1).max(128),
  relation: z.string().min(1).max(96),
  weight: z.number().min(0).max(10).default(1),
  createdAt: z.string().min(1).max(64),
});
export type SemanticCrossLink = z.infer<typeof SemanticCrossLinkSchema>;

export const SemanticNoteSchema = z.object({
  id: z.string().min(1).max(128),
  title: z.string().min(1).max(240),
  content: z.string().max(8000),
  keywords: z.array(z.string().min(1).max(80)).max(48).default([]),
  tags: z.array(z.string().min(1).max(80)).max(32).default([]),
  links: z.array(SemanticCrossLinkSchema).max(128).default([]),
  provenanceParents: z.array(z.string().min(1).max(128)).max(64).default([]),
  compartmentId: z.string().min(1).max(96).default(DEFAULT_COMPARTMENT_ID),
  createdAt: z.string().min(1).max(64),
  updatedAt: z.string().min(1).max(64),
  accessCount: z.number().int().min(0).default(0),
});
export type SemanticNote = z.infer<typeof SemanticNoteSchema>;

export const ProceduralSkillRecordSchema = z.object({
  id: z.string().min(1).max(128),
  name: z.string().min(1).max(180),
  description: z.string().max(1000).default(""),
  triggerPattern: z.string().min(1).max(240),
  steps: z.array(z.string().min(1).max(500)).min(1).max(64),
  preconditions: z.array(z.string().min(1).max(240)).max(32).default([]),
  verified: z.boolean().default(false),
  successCount: z.number().int().min(0).default(0),
  failureCount: z.number().int().min(0).default(0),
  tags: z.array(z.string().min(1).max(80)).max(32).default([]),
  compartmentId: z.string().min(1).max(96).default(DEFAULT_COMPARTMENT_ID),
  provenanceParents: z.array(z.string().min(1).max(128)).max(64).default([]),
  createdAt: z.string().min(1).max(64),
  updatedAt: z.string().min(1).max(64),
});
export type ProceduralSkillRecord = z.infer<typeof ProceduralSkillRecordSchema>;

export const ResourceArtifactRecordSchema = z.object({
  id: z.string().min(1).max(128),
  kind: z.enum(["doc", "build", "code", "dataset", "other"]),
  uriOrPath: z.string().min(1).max(1024),
  sha256: z.string().regex(SHA256_HEX_RE),
  title: z.string().min(1).max(240),
  summary: z.string().max(2000).default(""),
  tags: z.array(z.string().min(1).max(80)).max(32).default([]),
  compartmentId: z.string().min(1).max(96).default(DEFAULT_COMPARTMENT_ID),
  provenanceParents: z.array(z.string().min(1).max(128)).max(64).default([]),
  indexedAt: z.string().min(1).max(64),
});
export type ResourceArtifactRecord = z.infer<typeof ResourceArtifactRecordSchema>;

export const CompartmentKeyRecordSchema = z.object({
  compartmentId: z.string().min(1).max(96),
  label: z.string().min(1).max(160),
  epoch: z.number().int().min(1),
  saltB64: z.string().min(16).max(128),
  createdAt: z.string().min(1).max(64),
  updatedAt: z.string().min(1).max(64),
});
export type CompartmentKeyRecord = z.infer<typeof CompartmentKeyRecordSchema>;

export const CompartmentVaultEntrySchema = z.object({
  entryId: z.string().min(1).max(128),
  compartmentId: z.string().min(1).max(96),
  epoch: z.number().int().min(1),
  label: z.string().min(1).max(160),
  tags: z.array(z.string().min(1).max(80)).max(32).default([]),
  provenanceParents: z.array(z.string().min(1).max(128)).max(64).default([]),
  ivB64: z.string().min(12).max(64),
  tagB64: z.string().min(16).max(64),
  ciphertextB64: z.string().min(4),
  createdAt: z.string().min(1).max(64),
  updatedAt: z.string().min(1).max(64),
});
export type CompartmentVaultEntry = z.infer<typeof CompartmentVaultEntrySchema>;

export const ErasedCompartmentTombstoneSchema = z.object({
  compartmentId: z.string().min(1).max(96),
  lastEpoch: z.number().int().min(1),
  shreddedAt: z.string().min(1).max(64),
});
export type ErasedCompartmentTombstone = z.infer<typeof ErasedCompartmentTombstoneSchema>;

export const MemoryOsStateSchema = z.object({
  schemaVersion: z.literal(1),
  masterKeyB64: z.string().min(32).max(128),
  coreWorking: z.object({
    facts: z.array(CoreWorkingFactSchema),
    scratchpad: z.array(WorkingScratchpadItemSchema),
  }),
  episodicEvents: z.array(BitemporalEpisodicRecordSchema),
  semanticNotes: z.array(SemanticNoteSchema),
  proceduralSkills: z.array(ProceduralSkillRecordSchema),
  resourceArtifacts: z.array(ResourceArtifactRecordSchema),
  compartmentVault: z.object({
    compartments: z.array(CompartmentKeyRecordSchema),
    entries: z.array(CompartmentVaultEntrySchema),
    erasedCompartments: z.array(ErasedCompartmentTombstoneSchema),
  }),
  erasedNodeIdDigests: z.array(z.string().regex(SHA256_HEX_RE)).default([]),
  erasedCompartmentDigests: z.array(z.string().regex(SHA256_HEX_RE)).default([]),
  updatedAt: z.string().min(1).max(64),
});
export type MemoryOsState = z.infer<typeof MemoryOsStateSchema>;

// ─── Query & Summary Types ────────────────────────────────────────────────────

export interface BitemporalQueryOptions {
  readonly entity?: string;
  readonly attribute?: string;
  readonly query?: string;
  /** Point-in-time valid timestamp (ISO string or epoch ms). Defaults to latest currently valid. */
  readonly asOfValid?: string | number;
  /** Point-in-time ingestion/knowledge timestamp (ISO string or epoch ms). Defaults to now/all ingested. */
  readonly asOfIngested?: string | number;
  readonly compartmentId?: string;
  readonly includeSuperseded?: boolean;
  readonly limit?: number;
}

export interface SemanticTraversalHit {
  readonly note: SemanticNote;
  readonly hopDistance: number;
  readonly path: readonly string[];
  readonly score: number;
}

export interface CompartmentShredResult {
  readonly compartmentId: string;
  readonly keyDestroyed: boolean;
  readonly bumpedEpoch: number;
  readonly purgedVaultEntries: number;
  readonly purgedCoreFacts: number;
  readonly purgedScratchpad: number;
  readonly purgedEpisodicEvents: number;
  readonly purgedSemanticNotes: number;
  readonly purgedProceduralSkills: number;
  readonly purgedResourceArtifacts: number;
  readonly purgedIds: readonly string[];
  readonly shreddedAt: string;
}

export interface ProvenanceSubgraphPurgeResult {
  readonly rootIds: readonly string[];
  readonly descendantIds: readonly string[];
  readonly totalPurgedCount: number;
  readonly purgedByTier: {
    readonly coreFacts: number;
    readonly scratchpad: number;
    readonly episodicEvents: number;
    readonly semanticNotes: number;
    readonly proceduralSkills: number;
    readonly resourceArtifacts: number;
    readonly vaultEntries: number;
  };
}

export interface MemoryOsStats {
  readonly coreFactCount: number;
  readonly scratchpadCount: number;
  readonly episodicTotalCount: number;
  readonly episodicActiveCount: number;
  readonly semanticNoteCount: number;
  readonly semanticLinkCount: number;
  readonly proceduralSkillCount: number;
  readonly resourceArtifactCount: number;
  readonly activeCompartmentCount: number;
  readonly vaultEntryCount: number;
  readonly erasedCompartmentCount: number;
  readonly erasedNodeDigestCount: number;
}

export interface MemoryOsPortableExportSnapshot {
  readonly coreWorking: MemoryOsState["coreWorking"];
  readonly episodicEvents: BitemporalEpisodicRecord[];
  readonly semanticNotes: SemanticNote[];
  readonly proceduralSkills: ProceduralSkillRecord[];
  readonly resourceArtifacts: ResourceArtifactRecord[];
  readonly activeCompartments: Array<{
    readonly compartmentId: string;
    readonly label: string;
    readonly epoch: number;
    readonly createdAt: string;
    readonly updatedAt: string;
  }>;
  readonly decryptedVaultEntries: Array<{
    readonly entryId: string;
    readonly compartmentId: string;
    readonly label: string;
    readonly tags: readonly string[];
    readonly provenanceParents: readonly string[];
    readonly payloadJson: string;
    readonly createdAt: string;
    readonly updatedAt: string;
  }>;
  readonly erasedCompartmentDigests: readonly string[];
  readonly erasedNodeIdDigests: readonly string[];
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

const STOP_WORDS: ReadonlySet<string> = new Set([
  "a", "an", "and", "are", "as", "at", "be", "by", "do", "for", "from", "has", "have",
  "in", "is", "it", "of", "on", "or", "that", "the", "this", "to", "was", "were", "with",
]);

function normalizeKey(raw: string): string {
  return raw.trim().toLowerCase().replace(/\s+/g, " ");
}

function tokenizeMemoryText(text: string): string[] {
  const matches = text.toLowerCase().match(/[\p{L}\p{N}_-]{2,}/gu) ?? [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const tok of matches) {
    if (STOP_WORDS.has(tok) || seen.has(tok)) continue;
    seen.add(tok);
    out.push(tok);
    if (out.length >= 48) break;
  }
  return out;
}

function parseTimestampMs(ts: string | number | null | undefined): number | null {
  if (ts === null || ts === undefined) return null;
  if (typeof ts === "number") return Number.isFinite(ts) ? ts : null;
  const parsed = Date.parse(ts);
  return Number.isFinite(parsed) ? parsed : null;
}

function toIsoTimestamp(ts: string | number | undefined, fallbackMs: number): string {
  if (typeof ts === "number" && Number.isFinite(ts)) return new Date(ts).toISOString();
  if (typeof ts === "string" && ts.trim().length > 0) {
    const parsed = Date.parse(ts);
    if (Number.isFinite(parsed)) return new Date(parsed).toISOString();
  }
  return new Date(fallbackMs).toISOString();
}

export function digestErasureIdentifier(id: string): string {
  return createHash("sha256").update(`astra-erased-id:v1:${id}`, "utf8").digest("hex");
}

function compartmentAad(compartmentId: string, entryId: string, epoch: number): Buffer {
  return Buffer.from(`astra-memory-os:v1|${compartmentId}|${entryId}|${epoch}`, "utf8");
}

function deriveCompartmentAesKey(
  masterKey: Buffer,
  salt: Buffer,
  compartmentId: string,
  epoch: number,
): Buffer {
  const info = Buffer.from(`astra-memory-os:compartment:${compartmentId}:epoch:${epoch}`, "utf8");
  const raw = hkdfSync("sha256", masterKey, salt, info, 32);
  return Buffer.from(raw);
}

// ─── 6-Tier Memory OS Store ───────────────────────────────────────────────────

export interface MemoryOsStoreOptions {
  /** Sealed store (`EncryptedStore`) for zero-plaintext `memory-os.enc` persistence. */
  readonly encryptedStore?: EncryptedStore | null;
  /** Optional encrypted `HerStore` SQLite DB backing `memory_os_notes`, `entity_edges`, and `synonymy_edges` (`v7.1`). */
  readonly db?: HerStore | null;
  /** Plain JSON fallback path used ONLY when `encryptedStore` is omitted (test rigs/scripts). */
  readonly plainFilePath?: string;
  readonly nowMs?: () => number;
  /** Optional pre-read barrier awaiting any in-flight `MemoryStore` -> `MemoryOsStore` auto-sync. */
  readonly beforeRead?: () => Promise<void>;
}

/**
 * 6-Tier Local Encrypted Memory OS (`MIRIX-2.0` / `A-MEM` / `Graphiti`).
 * All mutations serialize through `opQueue` and persist atomically via `SealedDocument` /
 * `writeFileDurably`. Maintains fast in-memory entity, bitemporal, semantic, and provenance
 * indexes for sub-millisecond queries at 10,000+ turn scale.
 */
export class MemoryOsStore {
  private readonly enc: EncryptedStore | null;
  private db: HerStore | null;
  private sqliteIndex: EncryptedHippoRagSqliteIndex | null;
  private readonly doc: SealedDocument | null;
  private readonly plainFilePath: string | null;
  private readonly nowMs: () => number;
  private readonly beforeRead?: () => Promise<void>;
  private runningBeforeRead = false;

  private state: MemoryOsState | null = null;
  private opQueue: Promise<void> = Promise.resolve();

  // Fast incremental in-memory indexes rebuilt on load/hydrate
  private readonly episodicBySlot = new Map<string, BitemporalEpisodicRecord[]>();
  private readonly episodicByEntity = new Map<string, BitemporalEpisodicRecord[]>();
  private readonly episodicById = new Map<string, BitemporalEpisodicRecord>();
  private readonly semanticById = new Map<string, SemanticNote>();
  private readonly semanticTokenIndex = new Map<string, Set<string>>();
  private readonly episodicTokenIndex = new Map<string, Set<string>>();

  constructor(options: MemoryOsStoreOptions = {}) {
    this.enc = options.encryptedStore ?? null;
    this.db = options.db ?? null;
    this.sqliteIndex = this.db
      ? new EncryptedHippoRagSqliteIndex(this.db, this.enc ?? this.db.getEncryptedStore())
      : null;
    this.nowMs = options.nowMs ?? Date.now;
    this.beforeRead = options.beforeRead;
    if (this.enc) {
      this.plainFilePath = join(this.enc.dataDir, "memory-os.json");
      this.doc = new SealedDocument(this.plainFilePath, this.enc, MEMORY_OS_SEALED_FILE);
    } else {
      this.plainFilePath = options.plainFilePath ?? null;
      this.doc = null;
    }
  }

  /** Attaches (or detaches) an encrypted `HerStore` SQLite DB for hot HippoRAG-2 indexing (`v7.1`). */
  attachHerStore(db: HerStore | null): void {
    this.db = db;
    this.sqliteIndex = db
      ? new EncryptedHippoRagSqliteIndex(db, this.enc ?? db.getEncryptedStore())
      : null;
  }

  /** Returns the attached encrypted SQLite HippoRAG-2 associative index, or null when detached. */
  getSqliteAssociativeIndex(): EncryptedHippoRagSqliteIndex | null {
    return this.sqliteIndex;
  }

  private runSerialized<T>(fn: () => Promise<T>): Promise<T> {
    const res = this.opQueue.then(fn);
    this.opQueue = res.then(
      () => undefined,
      () => undefined,
    );
    return res;
  }

  async flush(): Promise<void> {
    await this.runSerialized(async () => {
      if (this.state) {
        await this.persistInternal(this.state);
      }
    });
  }

  private emptyState(): MemoryOsState {
    return {
      schemaVersion: 1,
      masterKeyB64: randomBytes(32).toString("base64"),
      coreWorking: { facts: [], scratchpad: [] },
      episodicEvents: [],
      semanticNotes: [],
      proceduralSkills: [],
      resourceArtifacts: [],
      compartmentVault: {
        compartments: [],
        entries: [],
        erasedCompartments: [],
      },
      erasedNodeIdDigests: [],
      erasedCompartmentDigests: [],
      updatedAt: new Date(this.nowMs()).toISOString(),
    };
  }

  private rebuildIndexes(state: MemoryOsState): void {
    this.episodicBySlot.clear();
    this.episodicByEntity.clear();
    this.episodicById.clear();
    this.semanticById.clear();
    this.semanticTokenIndex.clear();
    this.episodicTokenIndex.clear();

    for (const ev of state.episodicEvents) {
      this.indexEpisodicRecord(ev);
    }
    for (const note of state.semanticNotes) {
      this.indexSemanticNote(note);
    }
  }

  private slotKey(compartmentId: string, entity: string, attribute: string): string {
    return `${normalizeKey(compartmentId)}\u0000${normalizeKey(entity)}\u0000${normalizeKey(attribute)}`;
  }

  private indexEpisodicRecord(ev: BitemporalEpisodicRecord): void {
    this.episodicById.set(ev.id, ev);
    const sk = this.slotKey(ev.compartmentId, ev.entity, ev.attribute);
    const slotArr = this.episodicBySlot.get(sk) ?? [];
    slotArr.push(ev);
    this.episodicBySlot.set(sk, slotArr);

    const ek = normalizeKey(ev.entity);
    const entArr = this.episodicByEntity.get(ek) ?? [];
    entArr.push(ev);
    this.episodicByEntity.set(ek, entArr);

    const tokens = tokenizeMemoryText(
      `${ev.entity} ${ev.attribute} ${ev.value} ${ev.summary} ${ev.tags.join(" ")}`,
    );
    for (const tok of tokens) {
      let bucket = this.episodicTokenIndex.get(tok);
      if (!bucket) {
        bucket = new Set();
        this.episodicTokenIndex.set(tok, bucket);
      }
      bucket.add(ev.id);
    }
  }

  private indexSemanticNote(note: SemanticNote): void {
    this.semanticById.set(note.id, note);
    const tokens = tokenizeMemoryText(
      `${note.title} ${note.content} ${note.keywords.join(" ")} ${note.tags.join(" ")}`,
    );
    for (const tok of tokens) {
      let bucket = this.semanticTokenIndex.get(tok);
      if (!bucket) {
        bucket = new Set();
        this.semanticTokenIndex.set(tok, bucket);
      }
      bucket.add(note.id);
    }
  }

  private async ensureLoadedInternal(): Promise<MemoryOsState> {
    if (this.state) return this.state;
    if (this.enc) {
      try {
        const raw = await this.enc.readEncrypted(MEMORY_OS_SEALED_FILE);
        const parsed = MemoryOsStateSchema.safeParse(JSON.parse(raw.toString("utf8")));
        if (!parsed.success) {
          throw new Error(
            `Invalid schema in ${MEMORY_OS_SEALED_FILE}: ${parsed.error.message}`,
          );
        }
        this.state = parsed.data;
        this.rebuildIndexes(this.state);
        return this.state;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") {
          this.state = this.emptyState();
          this.rebuildIndexes(this.state);
          return this.state;
        }
        throw new Error(
          `Failed to unseal ${MEMORY_OS_SEALED_FILE} (fail-closed): ${withoutSecrets(
            error instanceof Error ? error.message : String(error),
          )}`,
          { cause: error },
        );
      }
    }

    if (this.plainFilePath) {
      try {
        const text = await readFile(this.plainFilePath, "utf8");
        const parsed = MemoryOsStateSchema.safeParse(JSON.parse(text));
        if (!parsed.success) {
          throw new Error(`Invalid MemoryOsStore file schema: ${parsed.error.message}`);
        }
        this.state = parsed.data;
        this.rebuildIndexes(this.state);
        return this.state;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") {
          this.state = this.emptyState();
          this.rebuildIndexes(this.state);
          return this.state;
        }
        throw error;
      }
    }

    this.state = this.emptyState();
    this.rebuildIndexes(this.state);
    return this.state;
  }

  private async persistInternal(state: MemoryOsState): Promise<void> {
    state.updatedAt = new Date(this.nowMs()).toISOString();
    const serialized = `${JSON.stringify(state)}\n`;
    if (this.doc) {
      await this.doc.write(serialized);
    } else if (this.plainFilePath) {
      await mkdir(dirname(this.plainFilePath), { recursive: true, mode: 0o700 });
      await writeFileDurably(this.plainFilePath, serialized);
    }
  }

  load(): Promise<MemoryOsStats> {
    return this.runSerialized(async () => {
      const state = await this.ensureLoadedInternal();
      return this.computeStats(state);
    });
  }

  private computeStats(state: MemoryOsState): MemoryOsStats {
    let episodicActiveCount = 0;
    for (const ev of state.episodicEvents) {
      if (ev.supersededAt === null && ev.validTo === null) episodicActiveCount += 1;
    }
    let semanticLinkCount = 0;
    for (const n of state.semanticNotes) {
      semanticLinkCount += n.links.length;
    }
    return {
      coreFactCount: state.coreWorking.facts.length,
      scratchpadCount: state.coreWorking.scratchpad.length,
      episodicTotalCount: state.episodicEvents.length,
      episodicActiveCount,
      semanticNoteCount: state.semanticNotes.length,
      semanticLinkCount,
      proceduralSkillCount: state.proceduralSkills.length,
      resourceArtifactCount: state.resourceArtifacts.length,
      activeCompartmentCount: state.compartmentVault.compartments.length,
      vaultEntryCount: state.compartmentVault.entries.length,
      erasedCompartmentCount: state.compartmentVault.erasedCompartments.length,
      erasedNodeDigestCount: state.erasedNodeIdDigests.length,
    };
  }

  private async awaitBeforeRead(): Promise<void> {
    if (!this.beforeRead || this.runningBeforeRead) return;
    this.runningBeforeRead = true;
    try {
      await this.beforeRead();
    } finally {
      this.runningBeforeRead = false;
    }
  }

  getStats(): Promise<MemoryOsStats> {
    return this.awaitBeforeRead().then(() =>
      this.runSerialized(async () => this.computeStats(await this.ensureLoadedInternal())),
    );
  }

  /**
   * Read-only sanitized inspection snapshot across all 6 Memory OS tiers for the Settings
   * *Memory & Privacy* panel. Never writes on cold boot and never exposes raw HKDF salts or
   * decrypted compartment vault payloads.
   */
  getInspectionSnapshot(options: {
    limit?: number;
    compartmentId?: string;
  } = {}): Promise<{
    stats: MemoryOsStats;
    tiers: {
      coreFacts: CoreWorkingFact[];
      scratchpad: WorkingScratchpadItem[];
      episodicEvents: BitemporalEpisodicRecord[];
      semanticNotes: SemanticNote[];
      proceduralSkills: ProceduralSkillRecord[];
      resourceArtifacts: ResourceArtifactRecord[];
      compartments: Array<{
        compartmentId: string;
        label: string;
        epoch: number;
        entryCount: number;
        createdAt: string;
        updatedAt: string;
      }>;
      erasedCompartmentCount: number;
    };
  }> {
    const limit = Math.max(1, Math.min(100, Math.trunc(options.limit ?? 25)));
    const compFilter = options.compartmentId?.trim() || undefined;
    return this.awaitBeforeRead().then(() =>
      this.runSerialized(async () => {
        const state = await this.ensureLoadedInternal();
        const stats = this.computeStats(state);
        const matchComp = <T extends { compartmentId: string }>(item: T): boolean =>
          !compFilter || item.compartmentId === compFilter;

        const coreFacts = state.coreWorking.facts
          .filter(matchComp)
          .sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.priority - a.priority)
          .slice(0, limit)
          .map((f) => ({ ...f, provenanceParents: [...f.provenanceParents] }));

        const scratchpad = state.coreWorking.scratchpad
          .filter(matchComp)
          .slice(-limit)
          .reverse()
          .map((s) => ({ ...s, provenanceParents: [...s.provenanceParents] }));

        const episodicEvents = state.episodicEvents
          .filter(matchComp)
          .slice()
          .sort((a, b) => Date.parse(b.ingestedAt) - Date.parse(a.ingestedAt))
          .slice(0, limit)
          .map((e) => ({
            ...e,
            tags: [...e.tags],
            provenanceParents: [...e.provenanceParents],
          }));

        const semanticNotes = state.semanticNotes
          .filter(matchComp)
          .slice(-limit)
          .reverse()
          .map((n) => this.cloneSemanticNote(n));

        const proceduralSkills = state.proceduralSkills
          .filter(matchComp)
          .slice(-limit)
          .reverse()
          .map((sk) => this.cloneProceduralSkill(sk));

        const resourceArtifacts = state.resourceArtifacts
          .filter(matchComp)
          .slice(-limit)
          .reverse()
          .map((r) => ({
            ...r,
            tags: [...r.tags],
            provenanceParents: [...r.provenanceParents],
          }));

        const entryCountByComp = new Map<string, number>();
        for (const entry of state.compartmentVault.entries) {
          entryCountByComp.set(
            entry.compartmentId,
            (entryCountByComp.get(entry.compartmentId) ?? 0) + 1,
          );
        }
        const compartments = state.compartmentVault.compartments
          .filter((c) => !compFilter || c.compartmentId === compFilter)
          .slice(0, limit)
          .map((c) => ({
            compartmentId: c.compartmentId,
            label: c.label,
            epoch: c.epoch,
            entryCount: entryCountByComp.get(c.compartmentId) ?? 0,
            createdAt: c.createdAt,
            updatedAt: c.updatedAt,
          }));

        return {
          stats,
          tiers: {
            coreFacts,
            scratchpad,
            episodicEvents,
            semanticNotes,
            proceduralSkills,
            resourceArtifacts,
            compartments,
            erasedCompartmentCount: state.compartmentVault.erasedCompartments.length,
          },
        };
      }),
    );
  }

  // ─── Tier 1: Core / Working Tier ────────────────────────────────────────────

  upsertCoreFact(
    input: {
      id?: string;
      key: string;
      value: string;
      priority?: number;
      pinned?: boolean;
      compartmentId?: string;
      provenanceParents?: readonly string[];
    },
    options: { deferPersist?: boolean } = {},
  ): Promise<CoreWorkingFact> {
    return this.runSerialized(async () => {
      const state = await this.ensureLoadedInternal();
      const nowIso = new Date(this.nowMs()).toISOString();
      const compartmentId = input.compartmentId?.trim() || DEFAULT_COMPARTMENT_ID;
      const keyNorm = normalizeKey(input.key);
      const existing = state.coreWorking.facts.find(
        (f) =>
          (input.id && f.id === input.id) ||
          (f.compartmentId === compartmentId && normalizeKey(f.key) === keyNorm),
      );
      if (existing) {
        existing.value = input.value;
        if (input.priority !== undefined) existing.priority = input.priority;
        if (input.pinned !== undefined) existing.pinned = input.pinned;
        if (input.provenanceParents) {
          existing.provenanceParents = [...new Set([...existing.provenanceParents, ...input.provenanceParents])];
        }
        existing.updatedAt = nowIso;
        if (!options.deferPersist) await this.persistInternal(state);
        return { ...existing, provenanceParents: [...existing.provenanceParents] };
      }
      const created = CoreWorkingFactSchema.parse({
        id: input.id ?? `core-${randomUUID().slice(0, 12)}`,
        key: input.key.trim(),
        value: input.value,
        priority: input.priority ?? 50,
        pinned: input.pinned ?? false,
        compartmentId,
        provenanceParents: [...(input.provenanceParents ?? [])],
        createdAt: nowIso,
        updatedAt: nowIso,
      });
      state.coreWorking.facts.push(created);
      if (!options.deferPersist) await this.persistInternal(state);
      return { ...created, provenanceParents: [...created.provenanceParents] };
    });
  }

  addScratchpadItem(
    input: {
      id?: string;
      text: string;
      compartmentId?: string;
      provenanceParents?: readonly string[];
      ttlMs?: number;
    },
    options: { deferPersist?: boolean } = {},
  ): Promise<WorkingScratchpadItem> {
    return this.runSerialized(async () => {
      const state = await this.ensureLoadedInternal();
      const now = this.nowMs();
      const item = WorkingScratchpadItemSchema.parse({
        id: input.id ?? `scratch-${randomUUID().slice(0, 12)}`,
        text: input.text,
        compartmentId: input.compartmentId?.trim() || DEFAULT_COMPARTMENT_ID,
        provenanceParents: [...(input.provenanceParents ?? [])],
        createdAt: new Date(now).toISOString(),
        expiresAt:
          typeof input.ttlMs === "number" && input.ttlMs > 0
            ? new Date(now + input.ttlMs).toISOString()
            : null,
      });
      state.coreWorking.scratchpad.push(item);
      if (state.coreWorking.scratchpad.length > 256) {
        state.coreWorking.scratchpad.splice(0, state.coreWorking.scratchpad.length - 256);
      }
      if (!options.deferPersist) await this.persistInternal(state);
      return { ...item, provenanceParents: [...item.provenanceParents] };
    });
  }

  listCoreFacts(compartmentId?: string): Promise<CoreWorkingFact[]> {
    return this.awaitBeforeRead().then(() =>
      this.runSerialized(async () => {
        const state = await this.ensureLoadedInternal();
        return state.coreWorking.facts
          .filter((f) => !compartmentId || f.compartmentId === compartmentId)
          .sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.priority - a.priority)
          .map((f) => ({ ...f, provenanceParents: [...f.provenanceParents] }));
      }),
    );
  }

  // ─── Tier 2: Episodic Bitemporal Tier (`Graphiti`) ──────────────────────────

  /**
   * Records a bitemporal episodic fact. Automatically supersedes any active overlapping record
   * for the same `(compartmentId, entity, attribute)` whose `validFrom <= newFact.validFrom`,
   * setting `validTo = newFact.validFrom`, `supersededAt = newFact.ingestedAt`, and
   * `supersededById = newFact.id` while preserving the original historical truth for point-in-time queries.
   */
  recordEpisodicFact(
    input: {
      id?: string;
      entity: string;
      attribute: string;
      value: string;
      summary?: string;
      compartmentId?: string;
      sourceTurnId?: string | null;
      turnNumber?: number;
      provenanceParents?: readonly string[];
      tags?: readonly string[];
      confidence?: number;
      validFrom?: string | number;
      validTo?: string | number | null;
      ingestedAt?: string | number;
      supersedeExisting?: boolean;
    },
    options: { deferPersist?: boolean } = {},
  ): Promise<{ record: BitemporalEpisodicRecord; supersededIds: string[] }> {
    return this.runSerialized(async () => {
      const state = await this.ensureLoadedInternal();
      const now = this.nowMs();
      const ingestedAt = toIsoTimestamp(input.ingestedAt, now);
      const validFrom = toIsoTimestamp(input.validFrom, now);
      const explicitValidTo =
        input.validTo === null || input.validTo === undefined
          ? null
          : toIsoTimestamp(input.validTo, now);
      const compartmentId = input.compartmentId?.trim() || DEFAULT_COMPARTMENT_ID;

      const record: BitemporalEpisodicRecord = {
        id: input.id ?? `ep-${randomUUID().slice(0, 12)}`,
        entity: input.entity.trim(),
        attribute: input.attribute.trim(),
        value: input.value,
        summary: input.summary ?? `${input.entity.trim()}.${input.attribute.trim()} = ${input.value}`,
        compartmentId,
        sourceTurnId: input.sourceTurnId ?? null,
        turnNumber: Math.max(0, Math.trunc(input.turnNumber ?? 0)),
        provenanceParents: [...(input.provenanceParents ?? [])],
        tags: [...(input.tags ?? [])],
        confidence: Math.max(0, Math.min(1, input.confidence ?? 1)),
        validFrom,
        validTo: explicitValidTo,
        explicitValidTo,
        ingestedAt,
        supersededAt: null,
        supersededById: null,
      };

      const supersededIds: string[] = [];
      const sk = this.slotKey(compartmentId, record.entity, record.attribute);
      const existingSlot = this.episodicBySlot.get(sk) ?? [];
      const newValidFromMs = Date.parse(record.validFrom);

      if (input.supersedeExisting !== false) {
        for (const prev of existingSlot) {
          if (prev.supersededAt !== null) continue;
          const prevValidFromMs = Date.parse(prev.validFrom);
          const prevValidToMs = parseTimestampMs(prev.validTo);
          // Supersede currently-open or overlapping prior facts when new fact starts at or after prev.
          if (
            prevValidFromMs <= newValidFromMs &&
            (prevValidToMs === null || prevValidToMs > newValidFromMs)
          ) {
            prev.validTo = record.validFrom;
            prev.supersededAt = record.ingestedAt;
            prev.supersededById = record.id;
            supersededIds.push(prev.id);
          }
        }
      }

      state.episodicEvents.push(record);
      this.indexEpisodicRecord(record);

      if (!options.deferPersist) {
        await this.persistInternal(state);
      }
      return {
        record: { ...record, provenanceParents: [...record.provenanceParents], tags: [...record.tags] },
        supersededIds,
      };
    });
  }

  /**
   * Point-in-time bitemporal query (`Graphiti` semantics):
   * - `asOfIngested`: reconstructs Astra's knowledge state as of transaction time `T_i`
   *   (`ingestedAt <= T_i`; records superseded only *after* `T_i` remain active as of `T_i`!).
   * - `asOfValid`: filters to facts valid at world time `T_v` (`validFrom <= T_v < effectiveValidTo`).
   * - When both are omitted, returns currently active (non-superseded, currently open) facts!
   */
  queryBitemporal(options: BitemporalQueryOptions = {}): Promise<BitemporalEpisodicRecord[]> {
    return this.awaitBeforeRead().then(() =>
      this.runSerialized(async () => {
        await this.ensureLoadedInternal();
        return this.queryBitemporalSyncInternal(options);
      }),
    );
  }

  /** Alias for `queryBitemporal()` querying the bitemporal Memory OS timeline. */
  queryTimeline(options: BitemporalQueryOptions = {}): Promise<BitemporalEpisodicRecord[]> {
    return this.queryBitemporal(options);
  }

  private queryBitemporalSyncInternal(options: BitemporalQueryOptions): BitemporalEpisodicRecord[] {
    const state = this.state;
    if (!state) return [];

    const asOfIngestedMs = parseTimestampMs(options.asOfIngested);
    const asOfValidMs = parseTimestampMs(options.asOfValid);
    const compartmentFilter = options.compartmentId?.trim() || null;
    const entityNorm = options.entity ? normalizeKey(options.entity) : null;
    const attrNorm = options.attribute ? normalizeKey(options.attribute) : null;
    const queryTokens = options.query ? tokenizeMemoryText(options.query) : [];
    const limit = Math.max(1, options.limit ?? 20);

    // Narrow candidate pool via fast in-memory indexes.
    let candidates: BitemporalEpisodicRecord[];
    if (compartmentFilter && entityNorm && attrNorm) {
      candidates = this.episodicBySlot.get(this.slotKey(compartmentFilter, entityNorm, attrNorm)) ?? [];
    } else if (entityNorm) {
      candidates = this.episodicByEntity.get(entityNorm) ?? [];
    } else if (queryTokens.length > 0) {
      const idCounts = new Map<string, number>();
      for (const tok of queryTokens) {
        const ids = this.episodicTokenIndex.get(tok);
        if (!ids) continue;
        for (const id of ids) {
          idCounts.set(id, (idCounts.get(id) ?? 0) + 1);
        }
      }
      candidates = [];
      for (const id of idCounts.keys()) {
        const rec = this.episodicById.get(id);
        if (rec) candidates.push(rec);
      }
    } else {
      candidates = state.episodicEvents;
    }

    const scored: Array<{ rec: BitemporalEpisodicRecord; score: number; validFromMs: number }> = [];
    for (const rec of candidates) {
      if (compartmentFilter && rec.compartmentId !== compartmentFilter) continue;
      if (entityNorm && normalizeKey(rec.entity) !== entityNorm) continue;
      if (attrNorm && normalizeKey(rec.attribute) !== attrNorm) continue;

      const ingestedMs = Date.parse(rec.ingestedAt);
      const supersededMs = parseTimestampMs(rec.supersededAt);
      const validFromMs = Date.parse(rec.validFrom);

      // Transaction-time filter (asOfIngested)
      if (asOfIngestedMs !== null && ingestedMs > asOfIngestedMs) {
        continue;
      }

      // Was this record already superseded as of `asOfIngestedMs` (or now)?
      const isSupersededAtQueryTime =
        supersededMs !== null && (asOfIngestedMs === null || supersededMs <= asOfIngestedMs);

      if (!options.includeSuperseded) {
        if (asOfValidMs === null) {
          // Current-state query: exclude superseded records (and records explicitly ended before now).
          if (isSupersededAtQueryTime) continue;
          const effEnd = parseTimestampMs(rec.explicitValidTo ?? rec.validTo);
          if (effEnd !== null && effEnd <= this.nowMs()) continue;
        } else {
          // Point-in-time valid query `(asOfValid, asOfIngested)`:
          // If superseded *after* `asOfIngestedMs`, its validTo at `asOfIngestedMs` was still `explicitValidTo`!
          const effectiveValidToMs = isSupersededAtQueryTime
            ? parseTimestampMs(rec.validTo)
            : parseTimestampMs(rec.explicitValidTo);
          if (validFromMs > asOfValidMs) continue;
          if (effectiveValidToMs !== null && asOfValidMs >= effectiveValidToMs) continue;
        }
      }

      let score = rec.confidence;
      if (queryTokens.length > 0) {
        const haystack = `${rec.entity} ${rec.attribute} ${rec.value} ${rec.summary} ${rec.tags.join(" ")}`.toLowerCase();
        let hits = 0;
        for (const tok of queryTokens) {
          if (haystack.includes(tok)) hits += 1;
        }
        if (hits === 0) continue;
        score += hits * 2;
      }

      scored.push({ rec, score, validFromMs });
    }

    scored.sort((a, b) => b.score - a.score || b.validFromMs - a.validFromMs || b.rec.turnNumber - a.rec.turnNumber);
    return scored.slice(0, limit).map(({ rec }) => ({
      ...rec,
      provenanceParents: [...rec.provenanceParents],
      tags: [...rec.tags],
    }));
  }

  // ─── Tier 3: Semantic Knowledge Graph Tier (`A-MEM` Zettelkasten) ───────────

  /**
   * Adds an atomic Zettelkasten note to Tier 3 (`A-MEM`) with optional automatic bidirectional
   * cross-linking to existing notes sharing tags/keywords.
   */
  addSemanticNote(
    input: {
      id?: string;
      title: string;
      content: string;
      keywords?: readonly string[];
      tags?: readonly string[];
      links?: readonly { targetId: string; relation: string; weight?: number }[];
      provenanceParents?: readonly string[];
      compartmentId?: string;
      autoLink?: boolean;
      maxAutoLinks?: number;
    },
    options: { deferPersist?: boolean } = {},
  ): Promise<SemanticNote> {
    return this.runSerialized(async () => {
      const state = await this.ensureLoadedInternal();
      const nowIso = new Date(this.nowMs()).toISOString();
      const compartmentId = input.compartmentId?.trim() || DEFAULT_COMPARTMENT_ID;
      const derivedKeywords =
        input.keywords && input.keywords.length > 0
          ? [...new Set(input.keywords.map((k) => k.trim().toLowerCase()).filter(Boolean))].slice(0, 48)
          : tokenizeMemoryText(`${input.title} ${input.content}`).slice(0, 20);
      const tags = [...new Set((input.tags ?? []).map((t) => t.trim().toLowerCase()).filter(Boolean))].slice(0, 32);

      const note: SemanticNote = {
        id: input.id ?? `note-${randomUUID().slice(0, 12)}`,
        title: input.title.trim(),
        content: input.content,
        keywords: derivedKeywords,
        tags,
        links: [],
        provenanceParents: [...(input.provenanceParents ?? [])],
        compartmentId,
        createdAt: nowIso,
        updatedAt: nowIso,
        accessCount: 0,
      };

      // Explicit bidirectional links
      for (const link of input.links ?? []) {
        const target = this.semanticById.get(link.targetId);
        if (!target || target.id === note.id) continue;
        this.attachBidirectionalLink(note, target, link.relation, link.weight ?? 1, nowIso);
      }

      // Evolving A-MEM automatic bidirectional cross-linking via shared tokens/tags
      if (input.autoLink !== false) {
        const maxAuto = Math.max(0, Math.min(8, input.maxAutoLinks ?? 4));
        if (maxAuto > 0) {
          const overlapScores = new Map<string, number>();
          const probeTerms = [...new Set([...note.tags, ...note.keywords.slice(0, 12)])];
          for (const term of probeTerms) {
            const ids = this.semanticTokenIndex.get(term);
            if (!ids) continue;
            for (const candId of ids) {
              if (candId === note.id) continue;
              const cand = this.semanticById.get(candId);
              if (!cand || cand.compartmentId !== compartmentId) continue;
              overlapScores.set(candId, (overlapScores.get(candId) ?? 0) + 1);
            }
          }
          const ranked = [...overlapScores.entries()]
            .filter(([, score]) => score >= 2)
            .sort((a, b) => b[1] - a[1])
            .slice(0, maxAuto);
          for (const [targetId, sharedCount] of ranked) {
            const target = this.semanticById.get(targetId);
            if (!target) continue;
            this.attachBidirectionalLink(
              note,
              target,
              "related_concept",
              Math.min(10, Number((sharedCount * 0.5).toFixed(2))),
              nowIso,
            );
          }
        }
      }

      state.semanticNotes.push(note);
      this.indexSemanticNote(note);

      if (!options.deferPersist) {
        await this.persistInternal(state);
      }
      return this.cloneSemanticNote(note);
    });
  }

  private attachBidirectionalLink(
    a: SemanticNote,
    b: SemanticNote,
    relation: string,
    weight: number,
    nowIso: string,
  ): void {
    const cleanRel = relation.trim().slice(0, 96) || "related";
    if (!a.links.some((l) => l.targetId === b.id && l.relation === cleanRel)) {
      if (a.links.length < 128) {
        a.links.push({ targetId: b.id, relation: cleanRel, weight, createdAt: nowIso });
        a.updatedAt = nowIso;
      }
    }
    if (!b.links.some((l) => l.targetId === a.id && l.relation === cleanRel)) {
      if (b.links.length < 128) {
        b.links.push({ targetId: a.id, relation: cleanRel, weight, createdAt: nowIso });
        b.updatedAt = nowIso;
      }
    }
  }

  linkSemanticNotes(
    fromId: string,
    toId: string,
    relation = "related",
    weight = 1,
    options: { deferPersist?: boolean } = {},
  ): Promise<boolean> {
    return this.runSerialized(async () => {
      const state = await this.ensureLoadedInternal();
      const a = this.semanticById.get(fromId);
      const b = this.semanticById.get(toId);
      if (!a || !b || a.id === b.id) return false;
      this.attachBidirectionalLink(a, b, relation, weight, new Date(this.nowMs()).toISOString());
      if (!options.deferPersist) await this.persistInternal(state);
      return true;
    });
  }

  /** Multi-hop BFS traversal across `A-MEM` bidirectional Zettelkasten cross-links. */
  traverseSemanticGraph(
    seedIds: readonly string[],
    options: { maxHops?: number; compartmentId?: string; limit?: number } = {},
  ): Promise<SemanticTraversalHit[]> {
    return this.runSerialized(async () => {
      await this.ensureLoadedInternal();
      const maxHops = Math.max(0, Math.min(6, options.maxHops ?? 2));
      const limit = Math.max(1, options.limit ?? 32);
      const compartmentFilter = options.compartmentId?.trim() || null;

      const visited = new Set<string>();
      const queue: Array<{ id: string; hop: number; path: string[]; score: number }> = [];
      const hits: SemanticTraversalHit[] = [];

      for (const id of seedIds) {
        const note = this.semanticById.get(id);
        if (!note || visited.has(id)) continue;
        if (compartmentFilter && note.compartmentId !== compartmentFilter) continue;
        visited.add(id);
        queue.push({ id, hop: 0, path: [id], score: 1 });
      }

      while (queue.length > 0 && hits.length < limit) {
        const curr = queue.shift();
        if (!curr) break;
        const note = this.semanticById.get(curr.id);
        if (!note) continue;
        hits.push({
          note: this.cloneSemanticNote(note),
          hopDistance: curr.hop,
          path: curr.path,
          score: curr.score,
        });
        if (curr.hop >= maxHops) continue;
        for (const link of note.links) {
          if (visited.has(link.targetId)) continue;
          const nextNote = this.semanticById.get(link.targetId);
          if (!nextNote) continue;
          if (compartmentFilter && nextNote.compartmentId !== compartmentFilter) continue;
          visited.add(link.targetId);
          queue.push({
            id: link.targetId,
            hop: curr.hop + 1,
            path: [...curr.path, link.targetId],
            score: Number((curr.score * 0.7 * Math.min(2, link.weight)).toFixed(4)),
          });
        }
      }

      return hits;
    });
  }

  /** Searches `A-MEM` notes by tokens and optionally expands multi-hop linked concepts. */
  querySemanticNotes(
    query: string,
    options: { compartmentId?: string; maxHops?: number; limit?: number } = {},
  ): Promise<SemanticTraversalHit[]> {
    return this.runSerialized(async () => {
      await this.ensureLoadedInternal();
      const tokens = tokenizeMemoryText(query);
      if (tokens.length === 0) return [];
      const compartmentFilter = options.compartmentId?.trim() || null;
      const maxHops = Math.max(0, Math.min(4, options.maxHops ?? 2));
      const limit = Math.max(1, options.limit ?? 16);

      const scores = new Map<string, number>();
      for (const tok of tokens) {
        const ids = this.semanticTokenIndex.get(tok);
        if (!ids) continue;
        for (const id of ids) {
          const note = this.semanticById.get(id);
          if (!note) continue;
          if (compartmentFilter && note.compartmentId !== compartmentFilter) continue;
          scores.set(id, (scores.get(id) ?? 0) + 1);
        }
      }

      const topSeeds = [...scores.entries()]
        .sort((a, b) => b[1] - a[1])
        .slice(0, Math.min(6, limit));

      const visited = new Set<string>();
      const hits: SemanticTraversalHit[] = [];
      const queue: Array<{ id: string; hop: number; path: string[]; score: number }> = [];

      for (const [id, rawScore] of topSeeds) {
        visited.add(id);
        queue.push({ id, hop: 0, path: [id], score: rawScore });
      }

      while (queue.length > 0 && hits.length < limit) {
        const curr = queue.shift();
        if (!curr) break;
        const note = this.semanticById.get(curr.id);
        if (!note) continue;
        note.accessCount += 1;
        hits.push({
          note: this.cloneSemanticNote(note),
          hopDistance: curr.hop,
          path: curr.path,
          score: curr.score,
        });
        if (curr.hop >= maxHops) continue;
        for (const link of note.links) {
          if (visited.has(link.targetId)) continue;
          const next = this.semanticById.get(link.targetId);
          if (!next) continue;
          if (compartmentFilter && next.compartmentId !== compartmentFilter) continue;
          visited.add(link.targetId);
          queue.push({
            id: link.targetId,
            hop: curr.hop + 1,
            path: [...curr.path, link.targetId],
            score: Number((curr.score * 0.65 * Math.min(2, link.weight)).toFixed(4)),
          });
        }
      }

      hits.sort((a, b) => b.score - a.score || a.hopDistance - b.hopDistance);
      return hits.slice(0, limit);
    });
  }

  private cloneSemanticNote(note: SemanticNote): SemanticNote {
    return {
      ...note,
      keywords: [...note.keywords],
      tags: [...note.tags],
      links: note.links.map((l) => ({ ...l })),
      provenanceParents: [...note.provenanceParents],
    };
  }

  // ─── Tier 4: Procedural / Skill Tier (Isolated from Personal Facts) ─────────

  recordProceduralSkill(
    input: {
      id?: string;
      name: string;
      description?: string;
      triggerPattern: string;
      steps: readonly string[];
      preconditions?: readonly string[];
      verified?: boolean;
      tags?: readonly string[];
      compartmentId?: string;
      provenanceParents?: readonly string[];
    },
    options: { deferPersist?: boolean } = {},
  ): Promise<ProceduralSkillRecord> {
    return this.runSerialized(async () => {
      const state = await this.ensureLoadedInternal();
      const nowIso = new Date(this.nowMs()).toISOString();
      const compartmentId = input.compartmentId?.trim() || DEFAULT_COMPARTMENT_ID;
      const existing = state.proceduralSkills.find(
        (s) =>
          (input.id && s.id === input.id) ||
          (s.compartmentId === compartmentId && normalizeKey(s.name) === normalizeKey(input.name)),
      );
      if (existing) {
        existing.description = input.description ?? existing.description;
        existing.triggerPattern = input.triggerPattern;
        existing.steps = [...input.steps];
        if (input.preconditions) existing.preconditions = [...input.preconditions];
        if (input.verified !== undefined) existing.verified = input.verified;
        if (input.tags) existing.tags = [...new Set([...existing.tags, ...input.tags])];
        if (input.provenanceParents) {
          existing.provenanceParents = [
            ...new Set([...existing.provenanceParents, ...input.provenanceParents]),
          ];
        }
        existing.updatedAt = nowIso;
        if (!options.deferPersist) await this.persistInternal(state);
        return this.cloneProceduralSkill(existing);
      }

      const created = ProceduralSkillRecordSchema.parse({
        id: input.id ?? `skill-${randomUUID().slice(0, 12)}`,
        name: input.name.trim(),
        description: input.description ?? "",
        triggerPattern: input.triggerPattern.trim(),
        steps: [...input.steps],
        preconditions: [...(input.preconditions ?? [])],
        verified: input.verified ?? false,
        successCount: 0,
        failureCount: 0,
        tags: [...(input.tags ?? [])],
        compartmentId,
        provenanceParents: [...(input.provenanceParents ?? [])],
        createdAt: nowIso,
        updatedAt: nowIso,
      });
      state.proceduralSkills.push(created);
      if (!options.deferPersist) await this.persistInternal(state);
      return this.cloneProceduralSkill(created);
    });
  }

  queryProceduralSkills(
    query: string,
    options: { verifiedOnly?: boolean; compartmentId?: string; limit?: number } = {},
  ): Promise<ProceduralSkillRecord[]> {
    return this.awaitBeforeRead().then(() =>
      this.runSerialized(async () => {
        const state = await this.ensureLoadedInternal();
        const tokens = tokenizeMemoryText(query);
        const limit = Math.max(1, options.limit ?? 10);
        const matches: Array<{ skill: ProceduralSkillRecord; score: number }> = [];
        for (const skill of state.proceduralSkills) {
          if (options.verifiedOnly && !skill.verified) continue;
          if (options.compartmentId && skill.compartmentId !== options.compartmentId) continue;
          if (tokens.length === 0) {
            matches.push({ skill, score: skill.verified ? 2 : 1 });
            continue;
          }
          const hay = `${skill.name} ${skill.description} ${skill.triggerPattern} ${skill.steps.join(" ")} ${skill.tags.join(" ")}`.toLowerCase();
          let score = 0;
          for (const tok of tokens) {
            if (hay.includes(tok)) score += 1;
          }
          if (score > 0) matches.push({ skill, score: score + (skill.verified ? 0.5 : 0) });
        }
        matches.sort((a, b) => b.score - a.score || b.skill.successCount - a.skill.successCount);
        return matches.slice(0, limit).map((m) => this.cloneProceduralSkill(m.skill));
      }),
    );
  }

  private cloneProceduralSkill(skill: ProceduralSkillRecord): ProceduralSkillRecord {
    return {
      ...skill,
      steps: [...skill.steps],
      preconditions: [...skill.preconditions],
      tags: [...skill.tags],
      provenanceParents: [...skill.provenanceParents],
    };
  }

  // ─── Tier 5: Resource / Artifact Index Tier ─────────────────────────────────

  indexResourceArtifact(
    input: {
      id?: string;
      kind: ResourceArtifactRecord["kind"];
      uriOrPath: string;
      sha256?: string;
      contentForHash?: string | Buffer;
      title: string;
      summary?: string;
      tags?: readonly string[];
      compartmentId?: string;
      provenanceParents?: readonly string[];
    },
    options: { deferPersist?: boolean } = {},
  ): Promise<ResourceArtifactRecord> {
    return this.runSerialized(async () => {
      const state = await this.ensureLoadedInternal();
      const nowIso = new Date(this.nowMs()).toISOString();
      const sha256 =
        input.sha256 && SHA256_HEX_RE.test(input.sha256)
          ? input.sha256.toLowerCase()
          : createHash("sha256")
              .update(input.contentForHash ?? input.uriOrPath)
              .digest("hex");
      const record = ResourceArtifactRecordSchema.parse({
        id: input.id ?? `art-${randomUUID().slice(0, 12)}`,
        kind: input.kind,
        uriOrPath: input.uriOrPath,
        sha256,
        title: input.title.trim(),
        summary: input.summary ?? "",
        tags: [...(input.tags ?? [])],
        compartmentId: input.compartmentId?.trim() || DEFAULT_COMPARTMENT_ID,
        provenanceParents: [...(input.provenanceParents ?? [])],
        indexedAt: nowIso,
      });
      const idx = state.resourceArtifacts.findIndex((a) => a.id === record.id);
      if (idx >= 0) state.resourceArtifacts[idx] = record;
      else state.resourceArtifacts.push(record);
      if (!options.deferPersist) await this.persistInternal(state);
      return {
        ...record,
        tags: [...record.tags],
        provenanceParents: [...record.provenanceParents],
      };
    });
  }

  listResourceArtifacts(options: { compartmentId?: string; kind?: ResourceArtifactRecord["kind"] } = {}): Promise<
    ResourceArtifactRecord[]
  > {
    return this.runSerialized(async () => {
      const state = await this.ensureLoadedInternal();
      return state.resourceArtifacts
        .filter(
          (a) =>
            (!options.compartmentId || a.compartmentId === options.compartmentId) &&
            (!options.kind || a.kind === options.kind),
        )
        .map((a) => ({ ...a, tags: [...a.tags], provenanceParents: [...a.provenanceParents] }));
    });
  }

  // ─── Tier 6: Encrypted Compartment Vault Tier (HKDF-SHA256 + AES-256-GCM) ───

  private ensureCompartmentKeyInternal(
    state: MemoryOsState,
    compartmentId: string,
    label?: string,
  ): CompartmentKeyRecord {
    const cleanId = compartmentId.trim();
    if (!cleanId) throw new Error("Compartment ID cannot be empty.");
    const existing = state.compartmentVault.compartments.find((c) => c.compartmentId === cleanId);
    if (existing) return existing;

    const priorErased = state.compartmentVault.erasedCompartments.find(
      (e) => e.compartmentId === cleanId,
    );
    const nextEpoch = (priorErased?.lastEpoch ?? 0) + 1;
    const nowIso = new Date(this.nowMs()).toISOString();
    const created: CompartmentKeyRecord = {
      compartmentId: cleanId,
      label: label?.trim() || cleanId,
      epoch: nextEpoch,
      saltB64: randomBytes(32).toString("base64"),
      createdAt: nowIso,
      updatedAt: nowIso,
    };
    state.compartmentVault.compartments.push(created);
    return created;
  }

  createCompartment(
    compartmentId: string,
    label?: string,
    options: { deferPersist?: boolean } = {},
  ): Promise<Omit<CompartmentKeyRecord, "saltB64">> {
    return this.runSerialized(async () => {
      const state = await this.ensureLoadedInternal();
      const rec = this.ensureCompartmentKeyInternal(state, compartmentId, label);
      if (!options.deferPersist) await this.persistInternal(state);
      return {
        compartmentId: rec.compartmentId,
        label: rec.label,
        epoch: rec.epoch,
        createdAt: rec.createdAt,
        updatedAt: rec.updatedAt,
      };
    });
  }

  /**
   * Encrypts and stores a compartment-isolated payload using a per-compartment HKDF-SHA256
   * derived AES-256-GCM key with authenticated AAD bound to `(compartmentId, entryId, epoch)`.
   */
  storeCompartmentSecret(
    input: {
      compartmentId: string;
      entryId?: string;
      label: string;
      payload: unknown;
      tags?: readonly string[];
      provenanceParents?: readonly string[];
    },
    options: { deferPersist?: boolean } = {},
  ): Promise<{ entryId: string; compartmentId: string; epoch: number }> {
    return this.runSerialized(async () => {
      const state = await this.ensureLoadedInternal();
      const comp = this.ensureCompartmentKeyInternal(state, input.compartmentId);
      const entryId = input.entryId?.trim() || `vault-${randomUUID().slice(0, 12)}`;
      const nowIso = new Date(this.nowMs()).toISOString();

      const masterKey = Buffer.from(state.masterKeyB64, "base64");
      const salt = Buffer.from(comp.saltB64, "base64");
      const derivedKey = deriveCompartmentAesKey(masterKey, salt, comp.compartmentId, comp.epoch);
      try {
        const iv = randomBytes(12);
        const aad = compartmentAad(comp.compartmentId, entryId, comp.epoch);
        const cipher = createCipheriv("aes-256-gcm", derivedKey, iv);
        cipher.setAAD(aad);
        const plainBytes = Buffer.from(JSON.stringify(input.payload), "utf8");
        const ciphertext = Buffer.concat([cipher.update(plainBytes), cipher.final()]);
        plainBytes.fill(0);
        const authTag = cipher.getAuthTag();

        const entry: CompartmentVaultEntry = {
          entryId,
          compartmentId: comp.compartmentId,
          epoch: comp.epoch,
          label: input.label.trim().slice(0, 160) || entryId,
          tags: [...(input.tags ?? [])],
          provenanceParents: [...(input.provenanceParents ?? [])],
          ivB64: iv.toString("base64"),
          tagB64: authTag.toString("base64"),
          ciphertextB64: ciphertext.toString("base64"),
          createdAt: nowIso,
          updatedAt: nowIso,
        };

        const idx = state.compartmentVault.entries.findIndex(
          (e) => e.compartmentId === comp.compartmentId && e.entryId === entryId,
        );
        if (idx >= 0) state.compartmentVault.entries[idx] = entry;
        else state.compartmentVault.entries.push(entry);

        if (!options.deferPersist) await this.persistInternal(state);
        return { entryId, compartmentId: comp.compartmentId, epoch: comp.epoch };
      } finally {
        derivedKey.fill(0);
        masterKey.fill(0);
        salt.fill(0);
      }
    });
  }

  /** Decrypts a compartment vault entry using the compartment's live HKDF key (fails closed if shredded). */
  readCompartmentSecret<T = unknown>(compartmentId: string, entryId: string): Promise<T | null> {
    return this.runSerialized(async () => {
      const state = await this.ensureLoadedInternal();
      const comp = state.compartmentVault.compartments.find(
        (c) => c.compartmentId === compartmentId,
      );
      if (!comp) return null;
      const entry = state.compartmentVault.entries.find(
        (e) => e.compartmentId === compartmentId && e.entryId === entryId,
      );
      if (!entry) return null;
      if (entry.epoch !== comp.epoch) {
        throw new Error(
          `Compartment "${compartmentId}" key epoch mismatch (entry=${entry.epoch}, active=${comp.epoch}).`,
        );
      }
      return this.decryptVaultEntryInternal<T>(state, comp, entry);
    });
  }

  private decryptVaultEntryInternal<T = unknown>(
    state: MemoryOsState,
    comp: CompartmentKeyRecord,
    entry: CompartmentVaultEntry,
  ): T {
    const masterKey = Buffer.from(state.masterKeyB64, "base64");
    const salt = Buffer.from(comp.saltB64, "base64");
    const derivedKey = deriveCompartmentAesKey(masterKey, salt, comp.compartmentId, entry.epoch);
    try {
      const iv = Buffer.from(entry.ivB64, "base64");
      const tag = Buffer.from(entry.tagB64, "base64");
      const ct = Buffer.from(entry.ciphertextB64, "base64");
      const aad = compartmentAad(comp.compartmentId, entry.entryId, entry.epoch);
      const decipher = createDecipheriv("aes-256-gcm", derivedKey, iv);
      decipher.setAAD(aad);
      decipher.setAuthTag(tag);
      const plain = Buffer.concat([decipher.update(ct), decipher.final()]).toString("utf8");
      return JSON.parse(plain) as T;
    } finally {
      derivedKey.fill(0);
      masterKey.fill(0);
      salt.fill(0);
    }
  }

  /**
   * Cryptographically shreds a compartment:
   * 1. Zeroizes compartment salt & derived key buffers in memory (`fill(0)`),
   * 2. Deletes the compartment key record and bumps `erasedCompartments` epoch,
   * 3. Purges ALL vault entries and ALL records across Tiers 1–5 tagged with `compartmentId`,
   * 4. Persists durably so zero bytes of the compartment key or payloads remain on disk.
   */
  shredCompartment(compartmentId: string): Promise<CompartmentShredResult> {
    return this.runSerialized(async () => {
      const state = await this.ensureLoadedInternal();
      const cleanId = compartmentId.trim();
      const shreddedAt = new Date(this.nowMs()).toISOString();

      let keyDestroyed = false;
      let prevEpoch = 0;
      const compIdx = state.compartmentVault.compartments.findIndex(
        (c) => c.compartmentId === cleanId,
      );
      const comp = compIdx >= 0 ? state.compartmentVault.compartments[compIdx] : undefined;
      if (comp) {
        prevEpoch = comp.epoch;
        // Explicitly derive & zeroize key + salt buffers before dropping references.
        const masterKey = Buffer.from(state.masterKeyB64, "base64");
        const saltBuf = Buffer.from(comp.saltB64, "base64");
        const derived = deriveCompartmentAesKey(masterKey, saltBuf, comp.compartmentId, comp.epoch);
        derived.fill(0);
        saltBuf.fill(0);
        masterKey.fill(0);
        state.compartmentVault.compartments.splice(compIdx, 1);
        keyDestroyed = true;
      }

      const existingErased = state.compartmentVault.erasedCompartments.find(
        (e) => e.compartmentId === cleanId,
      );
      const bumpedEpoch = Math.max(prevEpoch, existingErased?.lastEpoch ?? 0) + 1;
      if (existingErased) {
        existingErased.lastEpoch = bumpedEpoch;
        existingErased.shreddedAt = shreddedAt;
      } else {
        state.compartmentVault.erasedCompartments.push({
          compartmentId: cleanId,
          lastEpoch: bumpedEpoch,
          shreddedAt,
        });
      }

      const purgedIds: string[] = [];

      const keptVault: CompartmentVaultEntry[] = [];
      let purgedVaultEntries = 0;
      for (const e of state.compartmentVault.entries) {
        if (e.compartmentId === cleanId) {
          purgedVaultEntries += 1;
          purgedIds.push(e.entryId);
        } else {
          keptVault.push(e);
        }
      }
      state.compartmentVault.entries = keptVault;

      const beforeCore = state.coreWorking.facts.length;
      state.coreWorking.facts = state.coreWorking.facts.filter((f) => {
        if (f.compartmentId === cleanId) {
          purgedIds.push(f.id);
          return false;
        }
        return true;
      });
      const purgedCoreFacts = beforeCore - state.coreWorking.facts.length;

      const beforeScratch = state.coreWorking.scratchpad.length;
      state.coreWorking.scratchpad = state.coreWorking.scratchpad.filter((s) => {
        if (s.compartmentId === cleanId) {
          purgedIds.push(s.id);
          return false;
        }
        return true;
      });
      const purgedScratchpad = beforeScratch - state.coreWorking.scratchpad.length;

      const beforeEp = state.episodicEvents.length;
      state.episodicEvents = state.episodicEvents.filter((e) => {
        if (e.compartmentId === cleanId) {
          purgedIds.push(e.id);
          return false;
        }
        return true;
      });
      const purgedEpisodicEvents = beforeEp - state.episodicEvents.length;

      const beforeSem = state.semanticNotes.length;
      state.semanticNotes = state.semanticNotes.filter((n) => {
        if (n.compartmentId === cleanId) {
          purgedIds.push(n.id);
          return false;
        }
        return true;
      });
      const purgedSemanticNotes = beforeSem - state.semanticNotes.length;

      const beforeProc = state.proceduralSkills.length;
      state.proceduralSkills = state.proceduralSkills.filter((p) => {
        if (p.compartmentId === cleanId) {
          purgedIds.push(p.id);
          return false;
        }
        return true;
      });
      const purgedProceduralSkills = beforeProc - state.proceduralSkills.length;

      const beforeRes = state.resourceArtifacts.length;
      state.resourceArtifacts = state.resourceArtifacts.filter((r) => {
        if (r.compartmentId === cleanId) {
          purgedIds.push(r.id);
          return false;
        }
        return true;
      });
      const purgedResourceArtifacts = beforeRes - state.resourceArtifacts.length;

      const purgedSet = new Set(purgedIds);
      this.pruneDanglingReferencesInternal(state, purgedSet);
      this.recordErasedDigestsInternal(state, [cleanId, ...purgedIds]);
      const compDigest = digestErasureIdentifier(cleanId);
      if (!state.erasedCompartmentDigests.includes(compDigest)) {
        state.erasedCompartmentDigests.push(compDigest);
      }
      this.rebuildIndexes(state);
      await this.persistInternal(state);

      return {
        compartmentId: cleanId,
        keyDestroyed,
        bumpedEpoch,
        purgedVaultEntries,
        purgedCoreFacts,
        purgedScratchpad,
        purgedEpisodicEvents,
        purgedSemanticNotes,
        purgedProceduralSkills,
        purgedResourceArtifacts,
        purgedIds,
        shreddedAt,
      };
    });
  }

  // ─── Provenance Hypergraph Transitive Closure & Purging ─────────────────────

  /** Lists all node/entry IDs tagged with `compartmentId` across all 6 tiers (before shredding). */
  listIdsInCompartment(compartmentId: string): Promise<string[]> {
    return this.runSerialized(async () => {
      const state = await this.ensureLoadedInternal();
      const cleanId = compartmentId.trim();
      const ids: string[] = [];
      for (const f of state.coreWorking.facts) {
        if (f.compartmentId === cleanId) ids.push(f.id);
      }
      for (const s of state.coreWorking.scratchpad) {
        if (s.compartmentId === cleanId) ids.push(s.id);
      }
      for (const e of state.episodicEvents) {
        if (e.compartmentId === cleanId) ids.push(e.id);
      }
      for (const n of state.semanticNotes) {
        if (n.compartmentId === cleanId) ids.push(n.id);
      }
      for (const sk of state.proceduralSkills) {
        if (sk.compartmentId === cleanId) ids.push(sk.id);
      }
      for (const r of state.resourceArtifacts) {
        if (r.compartmentId === cleanId) ids.push(r.id);
      }
      for (const v of state.compartmentVault.entries) {
        if (v.compartmentId === cleanId) ids.push(v.entryId);
      }
      return ids;
    });
  }

  /**
   * Computes BFS transitive closure over `provenanceParents[]` (plus `sourceTurnId` and
   * `supersededById` derivations) across ALL 6 tiers starting from `rootIds`.
   */
  findProvenanceDescendants(rootIds: readonly string[]): Promise<string[]> {
    return this.runSerialized(async () => {
      const state = await this.ensureLoadedInternal();
      return this.computeProvenanceClosureInternal(state, rootIds);
    });
  }

  private computeProvenanceClosureInternal(
    state: MemoryOsState,
    rootIds: readonly string[],
  ): string[] {
    const childrenByParent = new Map<string, Set<string>>();
    const addEdge = (parent: string, child: string): void => {
      if (!parent || !child || parent === child) return;
      let set = childrenByParent.get(parent);
      if (!set) {
        set = new Set();
        childrenByParent.set(parent, set);
      }
      set.add(child);
    };

    for (const f of state.coreWorking.facts) {
      for (const p of f.provenanceParents) addEdge(p, f.id);
    }
    for (const s of state.coreWorking.scratchpad) {
      for (const p of s.provenanceParents) addEdge(p, s.id);
    }
    for (const e of state.episodicEvents) {
      for (const p of e.provenanceParents) addEdge(p, e.id);
      if (e.sourceTurnId) addEdge(e.sourceTurnId, e.id);
    }
    for (const n of state.semanticNotes) {
      for (const p of n.provenanceParents) addEdge(p, n.id);
    }
    for (const sk of state.proceduralSkills) {
      for (const p of sk.provenanceParents) addEdge(p, sk.id);
    }
    for (const r of state.resourceArtifacts) {
      for (const p of r.provenanceParents) addEdge(p, r.id);
    }
    for (const v of state.compartmentVault.entries) {
      for (const p of v.provenanceParents) addEdge(p, v.entryId);
    }

    const visited = new Set<string>();
    const queue: string[] = [];
    for (const root of rootIds) {
      const clean = root.trim();
      if (!clean || visited.has(clean)) continue;
      visited.add(clean);
      queue.push(clean);
    }

    const descendants: string[] = [];
    while (queue.length > 0) {
      const current = queue.shift();
      if (current === undefined) break;
      const kids = childrenByParent.get(current);
      if (!kids) continue;
      for (const child of kids) {
        if (visited.has(child)) continue;
        visited.add(child);
        descendants.push(child);
        queue.push(child);
      }
    }
    return descendants;
  }

  /**
   * Read-only preview of provenance-hypergraph erasure across ALL 6 tiers using whole-term matching.
   * Never mutates state or writes to disk.
   */
  previewProvenanceSubgraph(
    rootIds: readonly string[],
    matchTokens: readonly string[] = [],
  ): Promise<{
    nodeCount: number;
    nodeIds: string[];
    excerpts: Array<{ id: string; snippet: string }>;
  }> {
    return this.runSerialized(async () => {
      const state = await this.ensureLoadedInternal();
      const matcher = compileErasureTokenMatcher(matchTokens);
      const tokenHits = new Set<string>();
      const excerptById = new Map<string, string>();
      const recordExcerpt = (id: string, text: string): void => {
        if (!excerptById.has(id)) {
          excerptById.set(id, withoutSecrets(text.replace(/\s+/g, " ").trim()).slice(0, 120));
        }
      };
      const containsToken = (text: string): boolean => matcher.matches(text);

      for (const f of state.coreWorking.facts) {
        if (containsToken(`${f.key} ${f.value}`)) {
          tokenHits.add(f.id);
          recordExcerpt(f.id, `${f.key}: ${f.value}`);
        }
      }
      for (const s of state.coreWorking.scratchpad) {
        if (containsToken(s.text)) {
          tokenHits.add(s.id);
          recordExcerpt(s.id, s.text);
        }
      }
      for (const e of state.episodicEvents) {
        if (containsToken(`${e.entity} ${e.attribute} ${e.value} ${e.summary} ${e.tags.join(" ")}`)) {
          tokenHits.add(e.id);
          recordExcerpt(e.id, e.summary || `${e.entity}.${e.attribute}=${e.value}`);
        }
      }
      for (const n of state.semanticNotes) {
        if (containsToken(`${n.title} ${n.content} ${n.keywords.join(" ")} ${n.tags.join(" ")}`)) {
          tokenHits.add(n.id);
          recordExcerpt(n.id, `${n.title}: ${n.content}`);
        }
      }
      for (const sk of state.proceduralSkills) {
        if (containsToken(`${sk.name} ${sk.description} ${sk.steps.join(" ")} ${sk.tags.join(" ")}`)) {
          tokenHits.add(sk.id);
          recordExcerpt(sk.id, sk.name);
        }
      }
      for (const r of state.resourceArtifacts) {
        if (containsToken(`${r.title} ${r.summary} ${r.uriOrPath} ${r.tags.join(" ")}`)) {
          tokenHits.add(r.id);
          recordExcerpt(r.id, `${r.title} (${r.uriOrPath})`);
        }
      }
      if (matcher.tokens.length > 0 && state.compartmentVault.entries.length > 0) {
        const compMap = new Map(
          state.compartmentVault.compartments.map((c) => [c.compartmentId, c]),
        );
        for (const v of state.compartmentVault.entries) {
          if (containsToken(`${v.entryId} ${v.compartmentId} ${v.label} ${v.tags.join(" ")}`)) {
            tokenHits.add(v.entryId);
            recordExcerpt(v.entryId, v.label);
            continue;
          }
          const comp = compMap.get(v.compartmentId);
          if (comp && comp.epoch === v.epoch) {
            try {
              const plain = this.decryptVaultEntryInternal<unknown>(state, comp, v);
              if (containsToken(JSON.stringify(plain))) {
                tokenHits.add(v.entryId);
                recordExcerpt(v.entryId, v.label);
              }
            } catch {
              // Unopenable/shredded vault entry cannot be decrypted; leave to compartment shred.
            }
          }
        }
      }

      const seedRoots = [...new Set([...rootIds.map((r) => r.trim()).filter(Boolean), ...tokenHits])];
      const descendants = this.computeProvenanceClosureInternal(state, seedRoots);
      const dropSet = new Set<string>([...seedRoots, ...descendants]);
      const matchedIds: string[] = [];
      const excerpts: Array<{ id: string; snippet: string }> = [];
      const checkNode = (id: string, text: string): void => {
        if (!dropSet.has(id)) return;
        matchedIds.push(id);
        if (excerpts.length < 5) {
          excerpts.push({
            id,
            snippet: excerptById.get(id) ?? withoutSecrets(text.replace(/\s+/g, " ").trim()).slice(0, 120),
          });
        }
      };
      for (const f of state.coreWorking.facts) checkNode(f.id, `${f.key}: ${f.value}`);
      for (const s of state.coreWorking.scratchpad) checkNode(s.id, s.text);
      for (const e of state.episodicEvents) checkNode(e.id, e.summary || `${e.entity}.${e.attribute}=${e.value}`);
      for (const n of state.semanticNotes) checkNode(n.id, `${n.title}: ${n.content}`);
      for (const sk of state.proceduralSkills) checkNode(sk.id, sk.name);
      for (const r of state.resourceArtifacts) checkNode(r.id, `${r.title} (${r.uriOrPath})`);
      for (const v of state.compartmentVault.entries) checkNode(v.entryId, v.label);
      return { nodeCount: matchedIds.length, nodeIds: matchedIds, excerpts };
    });
  }

  /**
   * Purges `rootIds` AND every transitive provenance-hypergraph descendant across ALL 6 tiers,
   * removing dangling semantic cross-links & provenance references and persisting durably.
   */
  purgeProvenanceSubgraph(
    rootIds: readonly string[],
    matchTokens: readonly string[] = [],
  ): Promise<ProvenanceSubgraphPurgeResult> {
    return this.runSerialized(async () => {
      const state = await this.ensureLoadedInternal();
      const matcher = compileErasureTokenMatcher(matchTokens);
      const loweredTokens = matcher.tokens;
      const tokenHits = new Set<string>();
      const containsToken = (text: string): boolean => matcher.matches(text);

      // Also seed BFS with any node across Tiers 1-5 matching explicit matchTokens.
      for (const f of state.coreWorking.facts) {
        if (containsToken(`${f.key} ${f.value}`)) tokenHits.add(f.id);
      }
      for (const s of state.coreWorking.scratchpad) {
        if (containsToken(s.text)) tokenHits.add(s.id);
      }
      for (const e of state.episodicEvents) {
        if (containsToken(`${e.entity} ${e.attribute} ${e.value} ${e.summary} ${e.tags.join(" ")}`)) {
          tokenHits.add(e.id);
        }
      }
      for (const n of state.semanticNotes) {
        if (containsToken(`${n.title} ${n.content} ${n.keywords.join(" ")} ${n.tags.join(" ")}`)) {
          tokenHits.add(n.id);
        }
      }
      for (const sk of state.proceduralSkills) {
        if (containsToken(`${sk.name} ${sk.description} ${sk.steps.join(" ")} ${sk.tags.join(" ")}`)) {
          tokenHits.add(sk.id);
        }
      }
      for (const r of state.resourceArtifacts) {
        if (containsToken(`${r.title} ${r.summary} ${r.uriOrPath} ${r.tags.join(" ")}`)) {
          tokenHits.add(r.id);
        }
      }
      // Also scan Tier-6 Encrypted Compartment Vault entries (metadata + decrypted payload when key is active).
      if (loweredTokens.length > 0 && state.compartmentVault.entries.length > 0) {
        const compMap = new Map(
          state.compartmentVault.compartments.map((c) => [c.compartmentId, c]),
        );
        for (const v of state.compartmentVault.entries) {
          if (containsToken(`${v.entryId} ${v.compartmentId} ${v.label} ${v.tags.join(" ")}`)) {
            tokenHits.add(v.entryId);
            continue;
          }
          const comp = compMap.get(v.compartmentId);
          if (comp && comp.epoch === v.epoch) {
            try {
              const plain = this.decryptVaultEntryInternal<unknown>(state, comp, v);
              if (containsToken(JSON.stringify(plain))) {
                tokenHits.add(v.entryId);
              }
            } catch {
              // Unopenable/shredded vault entry cannot be decrypted; leave to compartment shred.
            }
          }
        }
      }

      const seedRoots = [...new Set([...rootIds.map((r) => r.trim()).filter(Boolean), ...tokenHits])];
      const descendants = this.computeProvenanceClosureInternal(state, seedRoots);
      const dropSet = new Set<string>([...seedRoots, ...descendants]);

      const beforeCore = state.coreWorking.facts.length;
      state.coreWorking.facts = state.coreWorking.facts.filter((f) => !dropSet.has(f.id));
      const coreFacts = beforeCore - state.coreWorking.facts.length;

      const beforeScratch = state.coreWorking.scratchpad.length;
      state.coreWorking.scratchpad = state.coreWorking.scratchpad.filter((s) => !dropSet.has(s.id));
      const scratchpad = beforeScratch - state.coreWorking.scratchpad.length;

      const beforeEp = state.episodicEvents.length;
      state.episodicEvents = state.episodicEvents.filter(
        (e) => !dropSet.has(e.id) && !(e.sourceTurnId && dropSet.has(e.sourceTurnId)),
      );
      const episodicEvents = beforeEp - state.episodicEvents.length;

      const beforeSem = state.semanticNotes.length;
      state.semanticNotes = state.semanticNotes.filter((n) => !dropSet.has(n.id));
      const semanticNotes = beforeSem - state.semanticNotes.length;

      const beforeProc = state.proceduralSkills.length;
      state.proceduralSkills = state.proceduralSkills.filter((sk) => !dropSet.has(sk.id));
      const proceduralSkills = beforeProc - state.proceduralSkills.length;

      const beforeRes = state.resourceArtifacts.length;
      state.resourceArtifacts = state.resourceArtifacts.filter((r) => !dropSet.has(r.id));
      const resourceArtifacts = beforeRes - state.resourceArtifacts.length;

      const beforeVault = state.compartmentVault.entries.length;
      state.compartmentVault.entries = state.compartmentVault.entries.filter(
        (v) => !dropSet.has(v.entryId),
      );
      const vaultEntries = beforeVault - state.compartmentVault.entries.length;

      this.pruneDanglingReferencesInternal(state, dropSet);
      this.recordErasedDigestsInternal(state, [...dropSet]);
      this.rebuildIndexes(state);
      await this.persistInternal(state);

      const totalPurgedCount =
        coreFacts +
        scratchpad +
        episodicEvents +
        semanticNotes +
        proceduralSkills +
        resourceArtifacts +
        vaultEntries;

      return {
        rootIds: seedRoots,
        descendantIds: descendants,
        totalPurgedCount,
        purgedByTier: {
          coreFacts,
          scratchpad,
          episodicEvents,
          semanticNotes,
          proceduralSkills,
          resourceArtifacts,
          vaultEntries,
        },
      };
    });
  }

  private pruneDanglingReferencesInternal(state: MemoryOsState, dropSet: ReadonlySet<string>): void {
    if (dropSet.size === 0) return;
    for (const f of state.coreWorking.facts) {
      f.provenanceParents = f.provenanceParents.filter((p) => !dropSet.has(p));
    }
    for (const s of state.coreWorking.scratchpad) {
      s.provenanceParents = s.provenanceParents.filter((p) => !dropSet.has(p));
    }
    for (const e of state.episodicEvents) {
      e.provenanceParents = e.provenanceParents.filter((p) => !dropSet.has(p));
      if (e.supersededById && dropSet.has(e.supersededById)) {
        e.supersededById = null;
      }
    }
    for (const n of state.semanticNotes) {
      n.links = n.links.filter((l) => !dropSet.has(l.targetId));
      n.provenanceParents = n.provenanceParents.filter((p) => !dropSet.has(p));
    }
    for (const sk of state.proceduralSkills) {
      sk.provenanceParents = sk.provenanceParents.filter((p) => !dropSet.has(p));
    }
    for (const r of state.resourceArtifacts) {
      r.provenanceParents = r.provenanceParents.filter((p) => !dropSet.has(p));
    }
    for (const v of state.compartmentVault.entries) {
      v.provenanceParents = v.provenanceParents.filter((p) => !dropSet.has(p));
    }
  }

  private recordErasedDigestsInternal(state: MemoryOsState, ids: readonly string[]): void {
    const existing = new Set(state.erasedNodeIdDigests);
    for (const id of ids) {
      const d = digestErasureIdentifier(id);
      if (!existing.has(d)) {
        existing.add(d);
        state.erasedNodeIdDigests.push(d);
      }
    }
    if (state.erasedNodeIdDigests.length > 10_000) {
      state.erasedNodeIdDigests.splice(0, state.erasedNodeIdDigests.length - 10_000);
    }
  }

  // ─── Bridge to Legacy `MemoryStore` / `HerStore` ────────────────────────────

  /**
   * Mirrors verified non-quarantined facts & skills from `MemoryStore` into the 6-Tier Memory OS
   * without mutating `MemoryStore`, importing untrusted/tainted rows, or resurrecting erased items.
   * Synchronizes additions, edits/updates, bitemporal invalidations, and `forget`/quarantine removals.
   */
  syncFromMemoryStore(memoryStore: MemoryStore): Promise<{
    importedFacts: number;
    importedSkills: number;
    updatedFacts: number;
    updatedSkills: number;
    removedFacts: number;
    removedSkills: number;
  }> {
    return this.runSerialized(async () => {
      const state = await this.ensureLoadedInternal();
      const exclusionPolicy = memoryStore.getExclusionPolicy();
      const history = memoryStore.allHistory();

      const erasedNodeDigests = new Set(state.erasedNodeIdDigests);
      const activeCompartmentSet = new Set(
        state.compartmentVault.compartments.map((c) => c.compartmentId),
      );
      const erasedCompDigests = new Set<string>([
        ...state.erasedCompartmentDigests,
        ...state.compartmentVault.erasedCompartments
          .filter((e) => !activeCompartmentSet.has(e.compartmentId))
          .map((e) => digestErasureIdentifier(e.compartmentId)),
      ]);
      const isErased = (memId: string, compId: string): boolean =>
        erasedNodeDigests.has(digestErasureIdentifier(memId)) ||
        erasedNodeDigests.has(digestErasureIdentifier(`mem-${memId}`)) ||
        erasedCompDigests.has(digestErasureIdentifier(compId));

      const arraysEqual = (a: readonly string[], b: readonly string[]): boolean =>
        a.length === b.length && a.every((v, i) => v === b[i]);

      const clampStr = (raw: string | undefined | null, max: number, fallback: string): string => {
        const trimmed = (raw ?? "").trim();
        const out = trimmed.length > 0 ? trimmed : fallback;
        return out.length > max ? out.slice(0, max) : out;
      };
      const clampTags = (tags: readonly string[]): string[] => {
        const out: string[] = [];
        const seen = new Set<string>();
        for (const raw of tags) {
          const t = raw.trim().slice(0, 80);
          if (!t || seen.has(t)) continue;
          seen.add(t);
          out.push(t);
          if (out.length >= 32) break;
        }
        return out;
      };
      const clampSteps = (points: readonly string[], fallback: string): string[] => {
        const src = points.length > 0 ? points : [fallback];
        const out = src
          .map((s) => s.trim().slice(0, 500))
          .filter((s) => s.length > 0)
          .slice(0, 64);
        return out.length > 0 ? out : [clampStr(fallback, 500, "skill")];
      };
      const fallbackIso = new Date(this.nowMs()).toISOString();

      // Track newest active replacement per (compartmentId, entity, attribute) for supersession linkage.
      const activeSlotWinner = new Map<string, string>();
      for (const mem of history) {
        if (mem.kind === "skill") continue;
        if (mem.validUntil !== undefined && mem.validUntil !== null) continue;
        if (isUntrustedOrLocalOnlyMemory(mem) || exclusionPolicy?.isMemoryExcluded(mem)) continue;
        const compId = clampStr(mem.namespace, 96, DEFAULT_COMPARTMENT_ID);
        if (isErased(mem.id, compId)) continue;
        const entity = clampStr(mem.subject, 160, "owner");
        const attribute = clampStr(mem.field, 160, clampStr(mem.kind, 160, "fact"));
        activeSlotWinner.set(
          this.slotKey(compId, entity, attribute),
          clampStr(`mem-${mem.id}`, 128, "mem-unknown"),
        );
      }

      const retainedEpisodicIds = new Set<string>();
      const retainedSkillIds = new Set<string>();
      const skillById = new Map(state.proceduralSkills.map((s) => [s.id, s]));

      let importedFacts = 0;
      let importedSkills = 0;
      let updatedFacts = 0;
      let updatedSkills = 0;
      let removedFacts = 0;
      let removedSkills = 0;
      let mutated = false;
      let needsReindex = false;

      for (const mem of history) {
        if (isUntrustedOrLocalOnlyMemory(mem) || exclusionPolicy?.isMemoryExcluded(mem)) continue;
        const compId = clampStr(mem.namespace, 96, DEFAULT_COMPARTMENT_ID);
        if (isErased(mem.id, compId)) continue;
        const mirrorId = clampStr(`mem-${mem.id}`, 128, "mem-unknown");
        const provenanceParent = clampStr(mem.id, 128, mirrorId);
        const invalidatedAt =
          mem.validUntil !== undefined && mem.validUntil !== null
            ? mem.validUntil.trim().slice(0, 64) || null
            : null;

        if (mem.kind === "skill") {
          if (invalidatedAt !== null) continue;
          retainedSkillIds.add(mirrorId);
          const nextName = clampStr(mem.text, 180, "skill");
          const nextDesc = (mem.reason ?? "").slice(0, 1000);
          const nextTrigger = clampStr(mem.text, 240, nextName);
          const nextSteps = clampSteps(mem.points, mem.text);
          const nextVerified =
            mem.provenanceClass === "owner_direct" || mem.source === "explicit";
          const nextTags = clampTags(mem.tags);
          const nextCreatedAt = clampStr(mem.createdAt, 64, fallbackIso);
          const nextUpdatedAt = clampStr(mem.updatedAt, 64, nextCreatedAt);
          const nextHits = Math.max(0, Math.trunc(mem.hits));
          const existingSkill = skillById.get(mirrorId);
          if (!existingSkill) {
            const createdSkill: ProceduralSkillRecord = {
              id: mirrorId,
              name: nextName,
              description: nextDesc,
              triggerPattern: nextTrigger,
              steps: nextSteps,
              preconditions: [],
              verified: nextVerified,
              successCount: nextHits,
              failureCount: 0,
              tags: nextTags,
              compartmentId: compId,
              provenanceParents: [provenanceParent],
              createdAt: nextCreatedAt,
              updatedAt: nextUpdatedAt,
            };
            state.proceduralSkills.push(createdSkill);
            skillById.set(mirrorId, createdSkill);
            importedSkills += 1;
            mutated = true;
          } else if (
            existingSkill.name !== nextName ||
            existingSkill.description !== nextDesc ||
            existingSkill.triggerPattern !== nextTrigger ||
            !arraysEqual(existingSkill.steps, nextSteps) ||
            existingSkill.verified !== nextVerified ||
            existingSkill.successCount !== nextHits ||
            !arraysEqual(existingSkill.tags, nextTags) ||
            existingSkill.compartmentId !== compId ||
            existingSkill.updatedAt !== nextUpdatedAt
          ) {
            existingSkill.name = nextName;
            existingSkill.description = nextDesc;
            existingSkill.triggerPattern = nextTrigger;
            existingSkill.steps = nextSteps;
            existingSkill.verified = nextVerified;
            existingSkill.successCount = nextHits;
            existingSkill.tags = nextTags;
            existingSkill.compartmentId = compId;
            existingSkill.updatedAt = nextUpdatedAt;
            updatedSkills += 1;
            mutated = true;
          }
          continue;
        }

        const existingEp = this.episodicById.get(mirrorId);
        // Only retain invalidated MemoryStore notes if they were already mirrored (preserving
        // bitemporal supersession lineage) or if they have explicit typed-mutation metadata.
        if (invalidatedAt !== null && !existingEp && !(mem.subject && mem.field)) {
          continue;
        }
        retainedEpisodicIds.add(mirrorId);

        const nextEntity = clampStr(mem.subject, 160, "owner");
        const nextAttribute = clampStr(mem.field, 160, clampStr(mem.kind, 160, "fact"));
        const rawMemValue = mem.value?.trim() || "";
        const staleEditedValue =
          mem.source === "user-edited" &&
          rawMemValue.length > 0 &&
          !mem.text.toLowerCase().includes(rawMemValue.toLowerCase());
        const nextValue = (!staleEditedValue && rawMemValue ? rawMemValue : mem.text).slice(0, 4000);
        const nextSummary = mem.text.slice(0, 4000);
        const nextSourceTurnId = mem.sourceTurnId ? mem.sourceTurnId.slice(0, 128) : null;
        const nextTags = clampTags(mem.tags);
        const nextConfidence = mem.provenanceClass === "owner_direct" ? 1 : 0.85;
        const nextValidFrom = clampStr(mem.validFrom ?? mem.createdAt, 64, fallbackIso);
        const nextValidTo = invalidatedAt;
        const nextIngestedAt = clampStr(mem.ingestedAt ?? mem.createdAt, 64, nextValidFrom);
        const nextSupersededAt = invalidatedAt;
        const slotWinner = activeSlotWinner.get(this.slotKey(compId, nextEntity, nextAttribute));
        const nextSupersededById =
          invalidatedAt !== null && slotWinner && slotWinner !== mirrorId
            ? slotWinner.slice(0, 128)
            : null;

        if (!existingEp) {
          const ep: BitemporalEpisodicRecord = {
            id: mirrorId,
            entity: nextEntity,
            attribute: nextAttribute,
            value: nextValue,
            summary: nextSummary,
            compartmentId: compId,
            sourceTurnId: nextSourceTurnId,
            turnNumber: 0,
            provenanceParents: [provenanceParent],
            tags: nextTags,
            confidence: nextConfidence,
            validFrom: nextValidFrom,
            validTo: nextValidTo,
            explicitValidTo: null,
            ingestedAt: nextIngestedAt,
            supersededAt: nextSupersededAt,
            supersededById: nextSupersededById,
          };
          state.episodicEvents.push(ep);
          this.indexEpisodicRecord(ep);
          if (invalidatedAt === null) importedFacts += 1;
          else updatedFacts += 1;
          mutated = true;
        } else if (
          existingEp.entity !== nextEntity ||
          existingEp.attribute !== nextAttribute ||
          existingEp.value !== nextValue ||
          existingEp.summary !== nextSummary ||
          existingEp.compartmentId !== compId ||
          existingEp.sourceTurnId !== nextSourceTurnId ||
          !arraysEqual(existingEp.tags, nextTags) ||
          existingEp.confidence !== nextConfidence ||
          existingEp.validFrom !== nextValidFrom ||
          existingEp.validTo !== nextValidTo ||
          existingEp.supersededAt !== nextSupersededAt ||
          existingEp.supersededById !== nextSupersededById
        ) {
          existingEp.entity = nextEntity;
          existingEp.attribute = nextAttribute;
          existingEp.value = nextValue;
          existingEp.summary = nextSummary;
          existingEp.compartmentId = compId;
          existingEp.sourceTurnId = nextSourceTurnId;
          existingEp.tags = nextTags;
          existingEp.confidence = nextConfidence;
          existingEp.validFrom = nextValidFrom;
          existingEp.validTo = nextValidTo;
          existingEp.explicitValidTo = null;
          existingEp.supersededAt = nextSupersededAt;
          existingEp.supersededById = nextSupersededById;
          updatedFacts += 1;
          mutated = true;
          needsReindex = true;
        }
      }

      // Propagate deletions (`forget`), quarantine, untrusted/local-only marks, and exclusions.
      const removedIds = new Set<string>();
      const nextEpisodic: BitemporalEpisodicRecord[] = [];
      for (const ep of state.episodicEvents) {
        if (ep.id.startsWith("mem-") && !retainedEpisodicIds.has(ep.id)) {
          removedIds.add(ep.id);
          removedFacts += 1;
          mutated = true;
          needsReindex = true;
        } else {
          nextEpisodic.push(ep);
        }
      }
      if (removedFacts > 0) {
        state.episodicEvents = nextEpisodic;
      }

      const nextSkills: ProceduralSkillRecord[] = [];
      for (const sk of state.proceduralSkills) {
        if (sk.id.startsWith("mem-") && !retainedSkillIds.has(sk.id)) {
          removedIds.add(sk.id);
          removedSkills += 1;
          mutated = true;
        } else {
          nextSkills.push(sk);
        }
      }
      if (removedSkills > 0) {
        state.proceduralSkills = nextSkills;
      }

      if (removedIds.size > 0) {
        this.pruneDanglingReferencesInternal(state, removedIds);
      }
      if (needsReindex) {
        this.rebuildIndexes(state);
      }
      if (mutated) {
        await this.persistInternal(state);
      }
      return {
        importedFacts,
        importedSkills,
        updatedFacts,
        updatedSkills,
        removedFacts,
        removedSkills,
      };
    });
  }

  /** Serializes clean, active-only Memory OS state for portable `.anlife` export (zero erased data). */
  exportPortableSnapshot(): Promise<MemoryOsPortableExportSnapshot> {
    return this.runSerialized(async () => {
      const state = await this.ensureLoadedInternal();
      const erasedCompSet = new Set(
        state.compartmentVault.erasedCompartments.map((e) => e.compartmentId),
      );
      const activeComps = state.compartmentVault.compartments.filter(
        (c) => !erasedCompSet.has(c.compartmentId) || c.epoch > (state.compartmentVault.erasedCompartments.find((e) => e.compartmentId === c.compartmentId)?.lastEpoch ?? 0),
      );
      const activeCompMap = new Map(activeComps.map((c) => [c.compartmentId, c]));

      const decryptedVaultEntries: MemoryOsPortableExportSnapshot["decryptedVaultEntries"] = [];
      for (const entry of state.compartmentVault.entries) {
        const comp = activeCompMap.get(entry.compartmentId);
        if (!comp || entry.epoch !== comp.epoch) continue;
        const payload = this.decryptVaultEntryInternal<unknown>(state, comp, entry);
        decryptedVaultEntries.push({
          entryId: entry.entryId,
          compartmentId: entry.compartmentId,
          label: entry.label,
          tags: [...entry.tags],
          provenanceParents: [...entry.provenanceParents],
          payloadJson: JSON.stringify(payload),
          createdAt: entry.createdAt,
          updatedAt: entry.updatedAt,
        });
      }

      const isAllowedComp = (compId: string): boolean => {
        if (compId === DEFAULT_COMPARTMENT_ID) return true;
        if (activeCompMap.has(compId)) return true;
        return !erasedCompSet.has(compId);
      };

      return {
        coreWorking: {
          facts: state.coreWorking.facts
            .filter((f) => isAllowedComp(f.compartmentId))
            .map((f) => ({ ...f, provenanceParents: [...f.provenanceParents] })),
          scratchpad: state.coreWorking.scratchpad
            .filter((s) => isAllowedComp(s.compartmentId))
            .map((s) => ({ ...s, provenanceParents: [...s.provenanceParents] })),
        },
        episodicEvents: state.episodicEvents
          .filter((e) => isAllowedComp(e.compartmentId))
          .map((e) => ({ ...e, provenanceParents: [...e.provenanceParents], tags: [...e.tags] })),
        semanticNotes: state.semanticNotes
          .filter((n) => isAllowedComp(n.compartmentId))
          .map((n) => this.cloneSemanticNote(n)),
        proceduralSkills: state.proceduralSkills
          .filter((sk) => isAllowedComp(sk.compartmentId))
          .map((sk) => this.cloneProceduralSkill(sk)),
        resourceArtifacts: state.resourceArtifacts
          .filter((r) => isAllowedComp(r.compartmentId))
          .map((r) => ({ ...r, tags: [...r.tags], provenanceParents: [...r.provenanceParents] })),
        activeCompartments: activeComps.map((c) => ({
          compartmentId: c.compartmentId,
          label: c.label,
          epoch: c.epoch,
          createdAt: c.createdAt,
          updatedAt: c.updatedAt,
        })),
        decryptedVaultEntries,
        erasedCompartmentDigests: [
          ...new Set([
            ...state.compartmentVault.erasedCompartments.map((e) =>
              digestErasureIdentifier(e.compartmentId),
            ),
            ...state.erasedCompartmentDigests,
          ]),
        ].sort(),
        erasedNodeIdDigests: [...state.erasedNodeIdDigests],
      };
    });
  }

  /**
   * Imports a verified portable `.anlife` Memory OS snapshot, generating fresh local HKDF
   * compartment keys on the destination machine and refusing to resurrect any tombstoned IDs
   * or compartments across multi-hop exports.
   */
  importPortableSnapshot(snapshot: MemoryOsPortableExportSnapshot): Promise<MemoryOsStats> {
    return this.runSerialized(async () => {
      const state = await this.ensureLoadedInternal();
      const preservedCompartmentDigests = new Set<string>([
        ...state.compartmentVault.erasedCompartments.map((e) =>
          digestErasureIdentifier(e.compartmentId),
        ),
        ...state.erasedCompartmentDigests,
        ...snapshot.erasedCompartmentDigests,
      ]);
      const forbiddenDigests = new Set<string>([
        ...state.erasedNodeIdDigests,
        ...snapshot.erasedNodeIdDigests,
        ...preservedCompartmentDigests,
      ]);
      const isForbidden = (id: string, compId: string): boolean =>
        forbiddenDigests.has(digestErasureIdentifier(id)) ||
        forbiddenDigests.has(digestErasureIdentifier(compId));

      const freshState = this.emptyState();
      freshState.compartmentVault.erasedCompartments = state.compartmentVault.erasedCompartments.map(
        (e) => ({ ...e }),
      );
      freshState.erasedCompartmentDigests = [...preservedCompartmentDigests].sort();
      freshState.erasedNodeIdDigests = [...forbiddenDigests].sort();

      freshState.coreWorking.facts = snapshot.coreWorking.facts
        .filter((f) => !isForbidden(f.id, f.compartmentId))
        .map((f) => ({ ...f, provenanceParents: [...f.provenanceParents] }));
      freshState.coreWorking.scratchpad = snapshot.coreWorking.scratchpad
        .filter((s) => !isForbidden(s.id, s.compartmentId))
        .map((s) => ({ ...s, provenanceParents: [...s.provenanceParents] }));
      freshState.episodicEvents = snapshot.episodicEvents
        .filter((e) => !isForbidden(e.id, e.compartmentId))
        .map((e) => ({ ...e, provenanceParents: [...e.provenanceParents], tags: [...e.tags] }));
      freshState.semanticNotes = snapshot.semanticNotes
        .filter((n) => !isForbidden(n.id, n.compartmentId))
        .map((n) => this.cloneSemanticNote(n));
      freshState.proceduralSkills = snapshot.proceduralSkills
        .filter((sk) => !isForbidden(sk.id, sk.compartmentId))
        .map((sk) => this.cloneProceduralSkill(sk));
      freshState.resourceArtifacts = snapshot.resourceArtifacts
        .filter((r) => !isForbidden(r.id, r.compartmentId))
        .map((r) => ({ ...r, tags: [...r.tags], provenanceParents: [...r.provenanceParents] }));

      // Re-create active compartments with fresh random HKDF salts on destination machine!
      for (const compMeta of snapshot.activeCompartments) {
        if (forbiddenDigests.has(digestErasureIdentifier(compMeta.compartmentId))) continue;
        freshState.compartmentVault.compartments.push({
          compartmentId: compMeta.compartmentId,
          label: compMeta.label,
          epoch: compMeta.epoch,
          saltB64: randomBytes(32).toString("base64"),
          createdAt: compMeta.createdAt,
          updatedAt: compMeta.updatedAt,
        });
      }

      // Re-seal decrypted vault entries under the destination's freshly derived HKDF keys!
      const masterKey = Buffer.from(freshState.masterKeyB64, "base64");
      try {
        for (const plainEntry of snapshot.decryptedVaultEntries) {
          if (isForbidden(plainEntry.entryId, plainEntry.compartmentId)) continue;
          const comp = freshState.compartmentVault.compartments.find(
            (c) => c.compartmentId === plainEntry.compartmentId,
          );
          if (!comp) continue;
          const salt = Buffer.from(comp.saltB64, "base64");
          const derived = deriveCompartmentAesKey(masterKey, salt, comp.compartmentId, comp.epoch);
          try {
            const iv = randomBytes(12);
            const aad = compartmentAad(comp.compartmentId, plainEntry.entryId, comp.epoch);
            const cipher = createCipheriv("aes-256-gcm", derived, iv);
            cipher.setAAD(aad);
            const ct = Buffer.concat([
              cipher.update(Buffer.from(plainEntry.payloadJson, "utf8")),
              cipher.final(),
            ]);
            const tag = cipher.getAuthTag();
            freshState.compartmentVault.entries.push({
              entryId: plainEntry.entryId,
              compartmentId: comp.compartmentId,
              epoch: comp.epoch,
              label: plainEntry.label,
              tags: [...plainEntry.tags],
              provenanceParents: [...plainEntry.provenanceParents],
              ivB64: iv.toString("base64"),
              tagB64: tag.toString("base64"),
              ciphertextB64: ct.toString("base64"),
              createdAt: plainEntry.createdAt,
              updatedAt: plainEntry.updatedAt,
            });
          } finally {
            derived.fill(0);
            salt.fill(0);
          }
        }
      } finally {
        masterKey.fill(0);
      }

      this.state = freshState;
      this.rebuildIndexes(freshState);
      await this.persistInternal(freshState);
      return this.computeStats(freshState);
    });
  }

  /** Serialized snapshot JSON for canary residual verification (returns full active state minus raw keys). */
  inspectActiveTextForAudit(): Promise<string> {
    return this.runSerialized(async () => {
      const state = await this.ensureLoadedInternal();
      return JSON.stringify({
        coreWorking: state.coreWorking,
        episodicEvents: state.episodicEvents,
        semanticNotes: state.semanticNotes,
        proceduralSkills: state.proceduralSkills,
        resourceArtifacts: state.resourceArtifacts,
        compartments: state.compartmentVault.compartments.map((c) => ({
          compartmentId: c.compartmentId,
          label: c.label,
          epoch: c.epoch,
        })),
        vaultEntries: state.compartmentVault.entries,
        erasedCompartments: state.compartmentVault.erasedCompartments,
      });
    });
  }

  /** Helper exposing current Memory[] bridge export for legacy callers if needed. */
  exportCoreMemoriesForLegacyPrompt(compartmentId?: string): Promise<Pick<Memory, "id" | "kind" | "text">[]> {
    return this.runSerialized(async () => {
      const state = await this.ensureLoadedInternal();
      return state.coreWorking.facts
        .filter((f) => !compartmentId || f.compartmentId === compartmentId)
        .map((f) => ({ id: f.id, kind: "fact" as const, text: `${f.key}: ${f.value}` }));
    });
  }

  /**
   * Mirrors active Tier 1–3 `MemoryOsStore` hot indexes and optional vectors into the encrypted
   * `HerStore` SQLite tables (`memory_os_notes`, `entity_edges`, `synonymy_edges`) so associative
   * HippoRAG-2 retrieval runs in `< 50 ms` p95 with `0` plaintext bytes on disk (`v7.1`).
   */
  syncHotIndexToSqlite(
    vectors?: ReadonlyMap<string, Float32Array>,
    options: { materializeSynonyms?: boolean; minSynonymCosine?: number } = {},
  ): Promise<{ notesSynced: number; entityEdgesSynced: number; synonymyEdgesSynced: number }> {
    return this.runSerialized(async () => {
      if (!this.sqliteIndex || !this.db?.isOpen) {
        return { notesSynced: 0, entityEdgesSynced: 0, synonymyEdgesSynced: 0 };
      }
      const state = await this.ensureLoadedInternal();
      const noteEntries = [
        ...state.semanticNotes.map((n) => ({
          id: n.id,
          tier: "semantic" as const,
          title: n.title,
          content: n.content,
          entities: n.keywords,
          tags: n.tags,
          provenanceClass: "owner_direct" as const,
          updatedAt: n.updatedAt,
          ...(vectors?.get(n.id) ? { vector: vectors.get(n.id) } : {}),
        })),
        ...state.episodicEvents
          .filter((e) => e.supersededAt === null && e.validTo === null)
          .map((e) => ({
            id: e.id,
            tier: "episodic" as const,
            title: `${e.entity} ${e.attribute}`,
            content: e.summary || `${e.entity} ${e.attribute}: ${e.value}`,
            entities: [e.entity, e.attribute, e.value].filter(Boolean),
            tags: e.tags,
            provenanceClass: "owner_direct" as const,
            updatedAt: e.ingestedAt,
            ...(vectors?.get(e.id) ? { vector: vectors.get(e.id) } : {}),
          })),
      ];
      this.sqliteIndex.upsertNotesBatch(noteEntries);

      const entityEdges = [
        ...state.episodicEvents
          .filter((e) => e.supersededAt === null && e.validTo === null)
          .map((e) => ({
            sourceEntity: e.entity,
            relation: e.attribute,
            targetEntity: e.value,
            factId: e.id,
            provenanceClass: "owner_direct" as const,
            weight: e.confidence,
            validFrom: e.validFrom,
            validUntil: e.validTo,
          })),
        ...state.semanticNotes.flatMap((n) =>
          n.links.map((lnk) => ({
            sourceEntity: n.id,
            relation: lnk.relation,
            targetEntity: lnk.targetId,
            factId: n.id,
            provenanceClass: "owner_direct" as const,
            weight: lnk.weight,
            validFrom: lnk.createdAt,
            validUntil: null,
          })),
        ),
      ];
      const writtenEdges = this.sqliteIndex.upsertEntityEdgesBatch(entityEdges);
      let synCount = 0;
      if (options.materializeSynonyms === true) {
        const pairs = this.sqliteIndex.vectorIndex.computeSynonymyPairs({
          minCosine: options.minSynonymCosine ?? DEFAULT_SYNONYMY_COSINE,
        });
        const writtenSyn = this.sqliteIndex.upsertSynonymyEdgesBatch(pairs);
        synCount = writtenSyn.length;
      }
      return {
        notesSynced: noteEntries.length,
        entityEdgesSynced: writtenEdges.length,
        synonymyEdgesSynced: synCount,
      };
    });
  }

  /** Runs `< 50 ms` associative retrieval directly over the encrypted SQLite HippoRAG-2 index. */
  searchAssociativeSqlite(
    query: string,
    queryVector: Float32Array | null,
    options: { limit?: number } = {},
  ): AssociativeSearchResult | null {
    if (!this.sqliteIndex || !this.db?.isOpen) return null;
    return this.sqliteIndex.searchAssociative(query, queryVector, options);
  }

  /** Stores a precomputed Tier-1 Core working brief during idle dreaming (`0 ms` interactive read). */
  upsertPrecomputedCoreBrief(briefText: string, at?: string): Promise<CoreWorkingFact> {
    return this.runSerialized(async () => {
      const state = await this.ensureLoadedInternal();
      const nowIso = toIsoTimestamp(at, this.nowMs());
      const cleanBrief = withoutSecrets(briefText).trim().slice(0, 3800);
      const existingIdx = state.coreWorking.facts.findIndex(
        (f) => f.key === "tier1_precomputed_brief" && f.compartmentId === DEFAULT_COMPARTMENT_ID,
      );
      const existing = existingIdx >= 0 ? state.coreWorking.facts[existingIdx] : undefined;
      const fact: CoreWorkingFact = {
        id: existing?.id ?? `core-brief-${randomUUID().slice(0, 8)}`,
        key: "tier1_precomputed_brief",
        value: cleanBrief,
        priority: 95,
        pinned: true,
        compartmentId: DEFAULT_COMPARTMENT_ID,
        provenanceParents: existing?.provenanceParents ?? [],
        createdAt: existing?.createdAt ?? nowIso,
        updatedAt: nowIso,
      };
      if (existingIdx >= 0) {
        state.coreWorking.facts[existingIdx] = fact;
      } else {
        state.coreWorking.facts.push(fact);
      }
      await this.persistInternal(state);
      return fact;
    });
  }

  /** Reads the precomputed Tier-1 Core brief (`0 ms` interactive cost once loaded). */
  getPrecomputedCoreBrief(): string | null {
    if (!this.state) return null;
    const found = this.state.coreWorking.facts.find(
      (f) => f.key === "tier1_precomputed_brief" && f.compartmentId === DEFAULT_COMPARTMENT_ID,
    );
    return found?.value ?? null;
  }

  /** Returns materialized dense synonymy edges from the attached SQLite index. */
  listSqliteSynonymyEdges(): SynonymyEdge[] {
    if (!this.sqliteIndex || !this.db?.isOpen) return [];
    return this.sqliteIndex.listSynonymyEdges();
  }

  /** Zeroizes hydrated Float32 vectors and drops volatile in-memory state on vault lock cycles. */
  clearVolatileCache(): void {
    this.state = null;
    this.episodicById.clear();
    this.episodicBySlot.clear();
    this.episodicByEntity.clear();
    this.episodicTokenIndex.clear();
    this.semanticById.clear();
    this.semanticTokenIndex.clear();
    this.sqliteIndex?.clear();
  }
}

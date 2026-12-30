import { createCipheriv, createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdir, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { writeFileDurably } from "./durableFile.ts";
import type { EncryptedStore } from "./encryptedStore.ts";
import {
  EncryptedHippoRagSqliteIndex,
  type AssociativeSearchResult,
  type SynonymyEdge,
} from "./hippoRagPpr.ts";
import type { Memory, MemoryStore } from "./memory.ts";
import { SealedDocument } from "./sealedFile.ts";
import { withoutSecrets } from "./secrets.ts";
import type { HerStore } from "./store.ts";
import {
  computeProvenanceClosure,
  listIdsInCompartmentSync,
  previewProvenanceSubgraphSync,
  purgeProvenanceSubgraphMutation,
  shredCompartmentMutation,
} from "./memoryOs/erasure.ts";
import {
  cloneProceduralSkill,
  cloneSemanticNote,
  compartmentAad,
  computeStats,
  decryptVaultEntryInternal,
  deriveCompartmentAesKey,
  digestErasureIdentifierImpl,
  emptyMemoryOsState,
  ensureCompartmentKeyInternal,
  indexEpisodicRecord,
  indexSemanticNote,
  normalizeKey,
  parseTimestampMs,
  rebuildMemoryOsIndexes,
  slotKey,
  toIsoTimestamp,
  tokenizeMemoryText,
} from "./memoryOs/helpers.ts";
import { CORE_BRIEF_KEY } from "./memoryOs/noteMirror.ts";
import {
  attachBidirectionalLink,
  buildInspectionSnapshot,
  queryBitemporalSync,
  queryProceduralSkillsSync,
  querySemanticNotesSync,
  traverseSemanticGraphSync,
} from "./memoryOs/queries.ts";
import {
  BitemporalEpisodicRecordSchema,
  CompartmentKeyRecordSchema,
  CompartmentVaultEntrySchema,
  CoreWorkingFactSchema,
  DEFAULT_COMPARTMENT_ID,
  ErasedCompartmentTombstoneSchema,
  MemoryOsStateSchema,
  ProceduralSkillRecordSchema,
  ResourceArtifactRecordSchema,
  SemanticCrossLinkSchema,
  SemanticNoteSchema,
  SHA256_HEX_RE,
  WorkingScratchpadItemSchema,
  type BitemporalEpisodicRecord,
  type CompartmentKeyRecord,
  type CompartmentVaultEntry,
  type CoreWorkingFact,
  type ErasedCompartmentTombstone,
  type MemoryOsState,
  type ProceduralSkillRecord,
  type ResourceArtifactRecord,
  type SemanticCrossLink,
  type SemanticNote,
  type WorkingScratchpadItem,
} from "./memoryOs/schemas.ts";
import {
  buildImportedPortableState,
  exportPortableSnapshotSync,
  syncFromMemoryStoreMutation,
  syncHotIndexToSqliteInternal,
} from "./memoryOs/syncBridge.ts";
import type {
  BitemporalQueryOptions,
  CompartmentShredResult,
  MemoryOsIndexes,
  MemoryOsPortableExportSnapshot,
  MemoryOsStats,
  MemoryOsStoreOptions,
  ProvenanceSubgraphPurgeResult,
  SemanticTraversalHit,
} from "./memoryOs/types.ts";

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

export {
  DEFAULT_COMPARTMENT_ID,
  CoreWorkingFactSchema,
  WorkingScratchpadItemSchema,
  BitemporalEpisodicRecordSchema,
  SemanticCrossLinkSchema,
  SemanticNoteSchema,
  ProceduralSkillRecordSchema,
  ResourceArtifactRecordSchema,
  CompartmentKeyRecordSchema,
  CompartmentVaultEntrySchema,
  ErasedCompartmentTombstoneSchema,
  MemoryOsStateSchema,
};
export type {
  CoreWorkingFact,
  WorkingScratchpadItem,
  BitemporalEpisodicRecord,
  SemanticCrossLink,
  SemanticNote,
  ProceduralSkillRecord,
  ResourceArtifactRecord,
  CompartmentKeyRecord,
  CompartmentVaultEntry,
  ErasedCompartmentTombstone,
  MemoryOsState,
  BitemporalQueryOptions,
  SemanticTraversalHit,
  CompartmentShredResult,
  ProvenanceSubgraphPurgeResult,
  MemoryOsStats,
  MemoryOsPortableExportSnapshot,
  MemoryOsStoreOptions,
};

export function digestErasureIdentifier(id: string): string {
  return digestErasureIdentifierImpl(id);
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
  /** The last write failed: the file may still hold what `state` no longer does. */
  private unsaved = false;
  private opQueue: Promise<void> = Promise.resolve();

  // Fast incremental in-memory indexes rebuilt on load/hydrate
  private readonly episodicBySlot = new Map<string, BitemporalEpisodicRecord[]>();
  private readonly episodicByEntity = new Map<string, BitemporalEpisodicRecord[]>();
  private readonly episodicById = new Map<string, BitemporalEpisodicRecord>();
  private readonly semanticById = new Map<string, SemanticNote>();
  private readonly semanticTokenIndex = new Map<string, Set<string>>();
  private readonly episodicTokenIndex = new Map<string, Set<string>>();
  private readonly indexes: MemoryOsIndexes;

  constructor(options: MemoryOsStoreOptions = {}) {
    this.enc = options.encryptedStore ?? null;
    this.db = options.db ?? null;
    this.sqliteIndex = this.db
      ? new EncryptedHippoRagSqliteIndex(this.db, this.enc ?? this.db.getEncryptedStore())
      : null;
    this.nowMs = options.nowMs ?? Date.now;
    this.beforeRead = options.beforeRead;
    this.indexes = {
      episodicBySlot: this.episodicBySlot,
      episodicByEntity: this.episodicByEntity,
      episodicById: this.episodicById,
      semanticById: this.semanticById,
      semanticTokenIndex: this.semanticTokenIndex,
      episodicTokenIndex: this.episodicTokenIndex,
    };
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
        rebuildMemoryOsIndexes(this.indexes, this.state);
        return this.state;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") {
          this.state = emptyMemoryOsState(this.nowMs());
          rebuildMemoryOsIndexes(this.indexes, this.state);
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
        rebuildMemoryOsIndexes(this.indexes, this.state);
        return this.state;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") {
          this.state = emptyMemoryOsState(this.nowMs());
          rebuildMemoryOsIndexes(this.indexes, this.state);
          return this.state;
        }
        throw error;
      }
    }

    this.state = emptyMemoryOsState(this.nowMs());
    rebuildMemoryOsIndexes(this.indexes, this.state);
    return this.state;
  }

  private async persistInternal(state: MemoryOsState): Promise<void> {
    state.updatedAt = new Date(this.nowMs()).toISOString();
    const serialized = `${JSON.stringify(state)}\n`;
    this.unsaved = true;
    if (this.doc) {
      await this.doc.write(serialized);
    } else if (this.plainFilePath) {
      await mkdir(dirname(this.plainFilePath), { recursive: true, mode: 0o700 });
      await writeFileDurably(this.plainFilePath, serialized);
    }
    this.unsaved = false;
  }

  load(): Promise<MemoryOsStats> {
    return this.runSerialized(async () => {
      const state = await this.ensureLoadedInternal();
      return computeStats(state);
    });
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
      this.runSerialized(async () => computeStats(await this.ensureLoadedInternal())),
    );
  }

  /**
   * Read-only sanitized inspection snapshot across all 6 Memory OS tiers for the Settings
   * *Memory & Privacy* panel. Never writes on cold boot and never exposes raw HKDF salts or
   * decrypted compartment vault payloads.
   */
  getInspectionSnapshot(
    options: {
      limit?: number;
      compartmentId?: string;
    } = {},
  ): Promise<{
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
    return this.awaitBeforeRead().then(() =>
      this.runSerialized(async () =>
        buildInspectionSnapshot(await this.ensureLoadedInternal(), options),
      ),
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
          existing.provenanceParents = [
            ...new Set([...existing.provenanceParents, ...input.provenanceParents]),
          ];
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
      const sk = slotKey(compartmentId, record.entity, record.attribute);
      const existingSlot = this.episodicBySlot.get(sk) ?? [];
      const newValidFromMs = Date.parse(record.validFrom);

      if (input.supersedeExisting !== false) {
        let earliestAfter: BitemporalEpisodicRecord | null = null;
        let earliestAfterMs = Number.POSITIVE_INFINITY;
        for (const prev of existingSlot) {
          const prevValidFromMs = Date.parse(prev.validFrom);
          if (prevValidFromMs > newValidFromMs && prevValidFromMs < earliestAfterMs) {
            earliestAfter = prev;
            earliestAfterMs = prevValidFromMs;
          }
          if (prev.supersededAt !== null) continue;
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
        // Backdated historical fact inserted out of order: NEVER overwrite later facts,
        // and cap an open or overlapping historical interval at the earliest subsequent fact.
        if (earliestAfter !== null) {
          const recExplicitEndMs = parseTimestampMs(record.explicitValidTo);
          if (recExplicitEndMs === null || recExplicitEndMs > earliestAfterMs) {
            record.validTo = earliestAfter.validFrom;
            record.supersededAt = earliestAfter.ingestedAt;
            record.supersededById = earliestAfter.id;
          }
        }
      }

      state.episodicEvents.push(record);
      indexEpisodicRecord(this.indexes, record);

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
        return queryBitemporalSync(this.state, this.indexes, this.nowMs(), options);
      }),
    );
  }

  /** Alias for `queryBitemporal()` querying the bitemporal Memory OS timeline. */
  queryTimeline(options: BitemporalQueryOptions = {}): Promise<BitemporalEpisodicRecord[]> {
    return this.queryBitemporal(options);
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
      const tags = [
        ...new Set((input.tags ?? []).map((t) => t.trim().toLowerCase()).filter(Boolean)),
      ].slice(0, 32);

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
        attachBidirectionalLink(note, target, link.relation, link.weight ?? 1, nowIso);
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
            attachBidirectionalLink(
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
      indexSemanticNote(this.indexes, note);

      if (!options.deferPersist) {
        await this.persistInternal(state);
      }
      return cloneSemanticNote(note);
    });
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
      attachBidirectionalLink(a, b, relation, weight, new Date(this.nowMs()).toISOString());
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
      return traverseSemanticGraphSync(this.indexes, seedIds, options);
    });
  }

  /** Searches `A-MEM` notes by tokens and optionally expands multi-hop linked concepts. */
  querySemanticNotes(
    query: string,
    options: { compartmentId?: string; maxHops?: number; limit?: number } = {},
  ): Promise<SemanticTraversalHit[]> {
    return this.runSerialized(async () => {
      await this.ensureLoadedInternal();
      return querySemanticNotesSync(this.indexes, query, options);
    });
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
        return cloneProceduralSkill(existing);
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
      return cloneProceduralSkill(created);
    });
  }

  queryProceduralSkills(
    query: string,
    options: { verifiedOnly?: boolean; compartmentId?: string; limit?: number } = {},
  ): Promise<ProceduralSkillRecord[]> {
    return this.awaitBeforeRead().then(() =>
      this.runSerialized(async () =>
        queryProceduralSkillsSync(await this.ensureLoadedInternal(), query, options),
      ),
    );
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

  listResourceArtifacts(
    options: { compartmentId?: string; kind?: ResourceArtifactRecord["kind"] } = {},
  ): Promise<ResourceArtifactRecord[]> {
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

  createCompartment(
    compartmentId: string,
    label?: string,
    options: { deferPersist?: boolean } = {},
  ): Promise<Omit<CompartmentKeyRecord, "saltB64">> {
    return this.runSerialized(async () => {
      const state = await this.ensureLoadedInternal();
      const rec = ensureCompartmentKeyInternal(state, compartmentId, this.nowMs(), label);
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
      const comp = ensureCompartmentKeyInternal(state, input.compartmentId, this.nowMs());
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
      return decryptVaultEntryInternal<T>(state, comp, entry);
    });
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
      const result = shredCompartmentMutation(state, this.indexes, compartmentId, this.nowMs());
      await this.persistInternal(state);
      return result;
    });
  }

  // ─── Provenance Hypergraph Transitive Closure & Purging ─────────────────────

  /** Lists all node/entry IDs tagged with `compartmentId` across all 6 tiers (before shredding). */
  listIdsInCompartment(compartmentId: string): Promise<string[]> {
    return this.runSerialized(async () =>
      listIdsInCompartmentSync(await this.ensureLoadedInternal(), compartmentId),
    );
  }

  /**
   * Computes BFS transitive closure over `provenanceParents[]` (plus `sourceTurnId` and
   * `supersededById` derivations) across ALL 6 tiers starting from `rootIds`.
   */
  findProvenanceDescendants(rootIds: readonly string[]): Promise<string[]> {
    return this.runSerialized(async () =>
      computeProvenanceClosure(await this.ensureLoadedInternal(), rootIds),
    );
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
    return this.runSerialized(async () =>
      previewProvenanceSubgraphSync(await this.ensureLoadedInternal(), rootIds, matchTokens),
    );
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
      const result = purgeProvenanceSubgraphMutation(state, this.indexes, rootIds, matchTokens);
      await this.persistInternal(state);
      return result;
    });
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
      const { mutated, ...counts } = syncFromMemoryStoreMutation(
        state,
        this.indexes,
        memoryStore,
        this.nowMs(),
      );
      if (mutated || this.unsaved) {
        await this.persistInternal(state);
      }
      return counts;
    });
  }

  /** Serializes clean, active-only Memory OS state for portable `.anlife` export (zero erased data). */
  exportPortableSnapshot(): Promise<MemoryOsPortableExportSnapshot> {
    return this.runSerialized(async () =>
      exportPortableSnapshotSync(await this.ensureLoadedInternal()),
    );
  }

  /**
   * Imports a verified portable `.anlife` Memory OS snapshot, generating fresh local HKDF
   * compartment keys on the destination machine and refusing to resurrect any tombstoned IDs
   * or compartments across multi-hop exports.
   */
  importPortableSnapshot(snapshot: MemoryOsPortableExportSnapshot): Promise<MemoryOsStats> {
    return this.runSerialized(async () => {
      const state = await this.ensureLoadedInternal();
      const freshState = buildImportedPortableState(state, snapshot, this.nowMs());
      this.state = freshState;
      rebuildMemoryOsIndexes(this.indexes, freshState);
      await this.persistInternal(freshState);
      return computeStats(freshState);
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
  exportCoreMemoriesForLegacyPrompt(
    compartmentId?: string,
  ): Promise<Pick<Memory, "id" | "kind" | "text">[]> {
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
      return syncHotIndexToSqliteInternal(state, this.sqliteIndex, vectors, options);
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

  /**
   * Stores a precomputed Tier-1 Core working brief during idle dreaming (`0 ms` interactive read).
   * `madeOf` names the notes it quotes: it goes with the first of them that does.
   */
  upsertPrecomputedCoreBrief(
    briefText: string,
    at?: string,
    madeOf: readonly string[] = [],
  ): Promise<CoreWorkingFact> {
    return this.runSerialized(async () => {
      const state = await this.ensureLoadedInternal();
      const nowIso = toIsoTimestamp(at, this.nowMs());
      const cleanBrief = withoutSecrets(briefText).trim().slice(0, 3800);
      const existingIdx = state.coreWorking.facts.findIndex(
        (f) => f.key === CORE_BRIEF_KEY && f.compartmentId === DEFAULT_COMPARTMENT_ID,
      );
      const existing = existingIdx >= 0 ? state.coreWorking.facts[existingIdx] : undefined;
      const fact: CoreWorkingFact = {
        id: existing?.id ?? `core-brief-${randomUUID().slice(0, 8)}`,
        key: CORE_BRIEF_KEY,
        value: cleanBrief,
        priority: 95,
        pinned: true,
        compartmentId: DEFAULT_COMPARTMENT_ID,
        provenanceParents: [...madeOf],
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
      (f) => f.key === CORE_BRIEF_KEY && f.compartmentId === DEFAULT_COMPARTMENT_ID,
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

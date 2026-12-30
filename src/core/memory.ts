import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { writeFileDurably } from "./durableFile.ts";
import { purgePreMigrationBackups, type EncryptedStore } from "./encryptedStore.ts";
import type { EpisodeRecord } from "./episodic.ts";
import type { ExclusionPolicy } from "./exclusionPolicy.ts";
import {
  MEMORY_STATUS_NO_VERIFIED_RECORD,
  type HippoRagPprOptions,
  type HippoRagPprResult,
} from "./hippoRagPpr.ts";
import { searchableText, tokenize } from "./memoryText.ts";
import { sealMeta } from "./sealedColumns.ts";
import { isTransientSealedReadError } from "./sealedFile.ts";
import type { HerStore } from "./store.ts";
import {
  addGraphEdgeMutation,
  applyPreferenceMutationOp,
  correctMemoryMutation,
  holdConflictingGuessMutation,
  learnMemoryMutation,
  resolveReviewMutation,
  saveMemoryMutation,
  updateMemoryMutation,
} from "./memory/mutations.ts";
import { NotesInCopies } from "./memory/notesInCopies.ts";
import {
  activeSameMemory,
  assertMemoryWriteAllowed as assertMemoryWriteAllowedImpl,
  assertOwnerRuleAuthority,
  detectMemoryPoisoning as detectMemoryPoisoningImpl,
  inferProvenanceClass,
  isActiveMemory,
  isGraphEdgeExcluded,
  isHeldForReview,
  isProtectedNote,
  isTrustedProvenance,
  isUntrustedOrLocalOnlyMemory as isUntrustedOrLocalOnlyMemoryImpl,
  isValidAtTime,
  meaningfulTokens,
  normalize,
  normalizeEntity,
  normalizeField,
  oneLine,
  type MemoryWritePolicyInput,
  type PoisonCategory,
  type PoisonDetectionResult,
} from "./memory/policy.ts";
import {
  buildBeliefLineage,
  buildMemorySnapshot,
  expandMemoryEntityGraph,
  expandMemoryHippoRagPpr,
  getGraphEdges,
  isCleanAutoSurfaceMemory,
  isOwnerRecallCue,
  lexicalTrigramRecall,
  queryMemoriesAtTime,
  scopedMemories,
  scoreMemories,
  selectRelevantPreferencesForTurn,
} from "./memory/recall.ts";
import {
  flagForReviewMutation,
  forgetCreatedSinceMutation,
  forgetExcerptsMutation,
  forgetIdsMutation,
  forgetMemoryMutation,
  invalidateFactMutation,
  needingReviewMemories,
  previewForErasureCascadeQuery,
  protectedSlotHolderMemory,
  purgeExpiredSetAsideMutation,
  purgeForErasureCascadeMutation,
  quarantineByTurnMutation,
  quarantineMutation,
  quarantineTaintedCandidateMutation,
  releaseOrphanedHoldsMutation,
  releaseQuarantineMutation,
  restoreSetAsideMutation,
  reviewDismissedBetweenMemories,
  reviewOfMemory,
  setAsideNotesQuery,
  setAsideUntilIso,
} from "./memory/review.ts";
import {
  ACT_R_DECAY_LAMBDA,
  ACTR_RESTORED_SENTINEL,
  BiTemporalEdgeSchema,
  computeActrActivation,
  isProactiveCooldownActive,
  LEFTOVER_IMPORT_TAG,
  MAX_CONNECTOR_ITEM_IDS,
  MEMORY_KINDS,
  MEMORY_SOURCES,
  MemoryContractError,
  NOTE_KINDS,
  ownerRuleMeta,
  OwnerRuleSchema,
  parseReviewDecision,
  PROACTIVE_SURFACE_COOLDOWN_DAYS,
  PROVENANCE_CLASSES,
  REVIEW_CODES,
  REVIEW_QUESTIONS,
  SET_ASIDE_KEEP_DAYS,
  SET_ASIDE_REASONS,
  TURN_SOURCE_KINDS,
  UNTRUSTED_DREAMING_SOURCE_KINDS,
  type AddGraphEdgeInput,
  type AllMemoriesOptions,
  type BeliefLineageEntry,
  type BiTemporalEdge,
  type CorrectionResult,
  type EntityGraphExpansionResult,
  type EntityGraphHit,
  type EpisodeRecorder,
  type ForgetOptions,
  type Memory,
  type MemoryContractErrorCode,
  type MemoryKind,
  type MemorySource,
  type MemoryStoreContext,
  type MessagesBehind,
  type MemoryStoreOptions,
  type MutationSourceEvent,
  type OwnerRule,
  type OwnerRuleAuthority,
  type PreferenceMutationResult,
  type ProvenanceClass,
  type ReviewCode,
  type ReviewDecision,
  type SaveInput,
  type SetAsideInput,
  type SetAsideReason,
  type SqlFactRow,
  type TurnSourceKind,
  type TypedPreferenceMutation,
} from "./memory/schemas.ts";
import {
  applyExternalRecordMutation,
  loadMemoryStore,
  restoreEdgeRecordMutation,
  sqlFactsSnapshotFromDb,
  syncMemoryStoreToDb,
  syncSingleMemoryToDb,
} from "./memory/storage.ts";
import { forgetInJournal } from "./memory/tombstones.ts";

export const assertMemoryWriteAllowed = assertMemoryWriteAllowedImpl;
export const detectMemoryPoisoning = detectMemoryPoisoningImpl;
export const isUntrustedOrLocalOnlyMemory = isUntrustedOrLocalOnlyMemoryImpl;

export {
  ACT_R_DECAY_LAMBDA,
  ACTR_RESTORED_SENTINEL,
  BiTemporalEdgeSchema,
  computeActrActivation,
  inferProvenanceClass,
  isActiveMemory,
  isCleanAutoSurfaceMemory,
  isGraphEdgeExcluded,
  isHeldForReview,
  isOwnerRecallCue,
  isProactiveCooldownActive,
  isProtectedNote,
  isTrustedProvenance,
  isValidAtTime,
  LEFTOVER_IMPORT_TAG,
  lexicalTrigramRecall,
  MAX_CONNECTOR_ITEM_IDS,
  meaningfulTokens,
  MEMORY_KINDS,
  MEMORY_SOURCES,
  MemoryContractError,
  normalizeEntity,
  normalizeField,
  NOTE_KINDS,
  OwnerRuleSchema,
  parseReviewDecision,
  PROACTIVE_SURFACE_COOLDOWN_DAYS,
  PROVENANCE_CLASSES,
  REVIEW_CODES,
  REVIEW_QUESTIONS,
  searchableText,
  selectRelevantPreferencesForTurn,
  SET_ASIDE_KEEP_DAYS,
  SET_ASIDE_REASONS,
  tokenize,
  TURN_SOURCE_KINDS,
  UNTRUSTED_DREAMING_SOURCE_KINDS,
};

export type {
  AddGraphEdgeInput,
  AllMemoriesOptions,
  BeliefLineageEntry,
  BiTemporalEdge,
  CorrectionResult,
  EntityGraphExpansionResult,
  EntityGraphHit,
  EpisodeRecorder,
  Memory,
  MemoryContractErrorCode,
  MemoryKind,
  MemorySource,
  MemoryStoreOptions,
  MemoryWritePolicyInput,
  MessagesBehind,
  MutationSourceEvent,
  OwnerRule,
  OwnerRuleAuthority,
  PoisonCategory,
  PoisonDetectionResult,
  PreferenceMutationResult,
  ProvenanceClass,
  ReviewCode,
  ReviewDecision,
  SaveInput,
  SetAsideInput,
  SetAsideReason,
  TurnSourceKind,
  TypedPreferenceMutation,
};

/**
 * Long-term memory: a small JSON file the user can read and edit, optionally backed by
 * Astra's Layout v5 bi-temporal SQLite knowledge graph (`memory_facts`, `memory_edges`,
 * `owner_rules`, `memory_words`, `memory_trigrams`). The notes about the user are always
 * in the assistant's context; the rest is found by 4-channel hybrid recall.
 */
export class MemoryStore {
  /** Constant retrieval sentinel emitted when HippoRAG-2 PPR / hybrid recall falls below floor. */
  static readonly NO_VERIFIED_RECORD_MARKER = MEMORY_STATUS_NO_VERIFIED_RECORD;

  private readonly file: string;
  private db: HerStore | null;
  private encryptedStore: EncryptedStore | null;
  private exclusionPolicy: ExclusionPolicy | null;
  private readonly acceptUnsealedRows: boolean | undefined;
  private readonly acceptLeftoverOwnerRules: boolean | undefined;
  private memories: Memory[] = [];
  private rules: OwnerRule[] = [];
  private edges: BiTemporalEdge[] = [];
  private writeChain: Promise<void> = Promise.resolve();
  /** The last write of `writeChain` while it has not begun: later changes go into it. */
  private waitingWrite: Promise<void> | null = null;
  private unsaved = false;
  private isJournalTidy = false;
  /** Those a profile restore kept of what it replaced. */
  private readonly copies = new NotesInCopies({
    dataDir: () => this.dataDir(),
    encryptedStore: () => this.encryptedStore,
    ownNotes: () => this.encryptedFilePath(),
    current: (id) => this.memories.find((note) => note.id === id),
  });
  /** The notes he had her forget as she was closed in the middle of it. */
  private cutShort: readonly string[] = [];
  private readonly listeners: (() => void)[] = [];
  private readonly afterPersistListeners: (() => Promise<void> | void)[] = [];
  private loaded = false;
  private loadError: unknown = null;
  /** Number of `holdConflictingGuess` calls between saving the guess and marking the review. */
  private holdsInFlight = 0;
  private readonly host: MemoryStoreContext;

  constructor(file: string, db?: HerStore, options: MemoryStoreOptions = {}) {
    this.file = file;
    this.db = db ?? null;
    this.encryptedStore = options.encryptedStore ?? db?.getEncryptedStore() ?? null;
    this.exclusionPolicy = options.exclusionPolicy ?? null;
    this.acceptUnsealedRows = options.acceptUnsealedRows;
    this.acceptLeftoverOwnerRules = options.acceptLeftoverOwnerRules;
    if (this.db && this.encryptedStore) {
      this.encryptedStore.registerAttachedStore(this.db);
    }
    this.host = MemoryStore.createHost(this);
  }

  private static createHost(store: MemoryStore): MemoryStoreContext {
    return {
      get file() {
        return store.file;
      },
      get db() {
        return store.db;
      },
      get exclusionPolicy() {
        return store.exclusionPolicy;
      },
      get acceptUnsealedRows() {
        return store.acceptUnsealedRows;
      },
      get acceptLeftoverOwnerRules() {
        return store.acceptLeftoverOwnerRules;
      },
      get encryptedStore() {
        return store.encryptedStore;
      },
      set encryptedStore(value) {
        store.encryptedStore = value;
      },
      get memories() {
        return store.memories;
      },
      set memories(value) {
        store.memories = value;
      },
      get rules() {
        return store.rules;
      },
      set rules(value) {
        store.rules = value;
      },
      get edges() {
        return store.edges;
      },
      set edges(value) {
        store.edges = value;
      },
      get unsaved() {
        return store.unsaved;
      },
      get loaded() {
        return store.loaded;
      },
      set loaded(value) {
        store.loaded = value;
      },
      get loadError() {
        return store.loadError;
      },
      set loadError(value) {
        store.loadError = value;
      },
      get holdsInFlight() {
        return store.holdsInFlight;
      },
      set holdsInFlight(value) {
        store.holdsInFlight = value;
      },
      encryptedEntryName: () => store.encryptedEntryName(),
      encryptedFilePath: () => store.encryptedFilePath(),
      assertWritable: () => store.assertWritable(),
      graphDb: () => store.graphDb(),
      persist: () => store.persist(),
      syncToStore: () => store.syncToStore(),
      forgetInCopies: (what) => store.copies.remember(what, store.memories),
      purgeBackups: () => store.purgeBackups(),
      releaseOrphanedHolds: () => store.releaseOrphanedHolds(),
      save: (input) => store.save(input),
      update: (id, text, opts) => store.update(id, text, opts),
      invalidateFact: (id, opts) => store.invalidateFact(id, opts),
      flagForReview: (ids, code, opts) => store.flagForReview(ids, code, opts),
      holdConflictingGuess: (input, conflictsWithId) =>
        store.holdConflictingGuess(input, conflictsWithId),
      forgetIds: (ids, options) => store.forgetIds(ids, options),
    };
  }

  getEncryptedStore(): EncryptedStore | null {
    return this.encryptedStore;
  }

  setExclusionPolicy(policy: ExclusionPolicy | null): void {
    this.exclusionPolicy = policy;
  }

  getExclusionPolicy(): ExclusionPolicy | null {
    return this.exclusionPolicy;
  }

  private encryptedEntryName(): string {
    const base = basename(this.file);
    return base.endsWith(".enc") ? base : `${base.replace(/\.json$/i, "")}.enc`;
  }

  private encryptedFilePath(): string {
    const dir = this.encryptedStore ? this.encryptedStore.dataDir : dirname(this.file);
    return join(dir, this.encryptedEntryName());
  }

  private assertWritable(): void {
    if (this.loadError !== null) {
      if (
        this.loadError instanceof Error &&
        (this.loadError as { code?: unknown }).code === "KEY_UNAVAILABLE"
      ) {
        throw this.loadError;
      }
      const detail =
        this.loadError instanceof Error ? this.loadError.message : String(this.loadError);
      throw new Error(`Refusing to write MemoryStore after failed load(): ${detail}`, {
        cause: this.loadError,
      });
    }
    const encPath = this.encryptedFilePath();
    if (!this.encryptedStore && existsSync(encPath)) {
      throw new Error(
        `Refusing to write MemoryStore while encrypted memory "${this.encryptedEntryName()}" exists on disk without an EncryptedStore.`,
      );
    }
    if (!this.loaded && this.encryptedStore && existsSync(encPath)) {
      throw new Error(
        `Refusing to overwrite existing encrypted memory "${this.encryptedEntryName()}" before load() has succeeded.`,
      );
    }
  }

  /** Attaches (or swaps) the Layout v5 SQLite store and synchronizes active graph state. */
  attachStore(db: HerStore): void {
    this.db = db;
    if (!this.encryptedStore) {
      this.encryptedStore = db.getEncryptedStore();
    }
    if (this.encryptedStore) {
      this.encryptedStore.registerAttachedStore(db);
    }
    this.syncToStore();
  }

  private graphDb(): HerStore | null {
    if (!this.db || !this.db.isOpen) return null;
    if (!this.db.hasTable("memory_facts") || !this.db.hasTable("memory_edges")) return null;
    return this.db;
  }

  async load(): Promise<void> {
    // First: loading may save her notes, and what was cut short is told by their file.
    this.cutShort = await this.copies.cutShort();
    return loadMemoryStore(this.host);
  }

  /**
   * Forgetting has to reach the copies of older data as well: those a profile restore kept lose
   * what was forgotten, and the whole ones kept from migrations go.
   */
  private async purgeBackups(): Promise<void> {
    await this.copies.finish();
    await purgePreMigrationBackups(this.dataDir());
  }

  private dataDir(): string {
    return this.encryptedStore ? this.encryptedStore.dataDir : dirname(this.file);
  }

  /**
   * Once: an older version left the words of the notes it forgot in her journal of what she
   * learned while dreaming.
   */
  private tidyJournal(): void {
    const db = this.graphDb();
    if (this.isJournalTidy || !this.loaded || !db) return;
    const kept = new Set(this.memories.map((note) => note.id));
    forgetInJournal(db, (id) => !kept.has(id));
    this.isJournalTidy = true;
  }

  /**
   * At the start: a forget that she was closed in the middle of is done, and what an earlier run
   * could not take out of the copies a restore kept is.
   */
  async finishForgetting(): Promise<void> {
    const ids = this.cutShort;
    this.cutShort = [];
    try {
      // It is written down already.
      await this.forgetIds(ids, { byHerself: true });
    } catch (error) {
      console.warn("[memory] a note he had her forget can't be taken out yet:", error);
      return;
    }
    await this.copies.finish();
  }

  /** Synchronizes in-memory facts, edges, owner rules, and FTS5 trigram/word indexes to SQLite v5. */
  syncToStore(): void {
    syncMemoryStoreToDb(this.host);
  }

  /** Returns active, non-quarantined, non-tainted memories (or filtered history when options request it). */
  all(namespace?: string, options?: AllMemoriesOptions): readonly Memory[] {
    return scopedMemories(this.memories, this.exclusionPolicy, namespace, options);
  }

  /** Returns full historical memory inventory including invalidated and quarantined records. */
  allHistory(namespace?: string): readonly Memory[] {
    return scopedMemories(this.memories, this.exclusionPolicy, namespace, {
      includeInvalidated: true,
      includeQuarantined: true,
      includeOutsideTainted: true,
      includeExcluded: true,
      includeUntrusted: true,
      includeLocalOnly: true,
    });
  }

  get(id: string): Memory | undefined {
    return this.memories.find((memory) => memory.id === id);
  }

  /** Whether `save` would refresh a note already here rather than add this one. */
  restates(kind: Memory["kind"], text: string, namespace?: string): boolean {
    return activeSameMemory(this.memories, kind, namespace, normalize(oneLine(text))) !== undefined;
  }

  /** Returns deep-frozen immutable human-authored Owner Rules. */
  ownerRules(): readonly OwnerRule[] {
    return Object.freeze(this.rules.map((rule) => Object.freeze({ ...rule })));
  }

  /** Formats the immutable Owner Rules block for prompt injection (empty when none configured). */
  ownerRulesBlock(): string {
    if (this.rules.length === 0) return "";
    const lines = ["[Owner Rules — immutable, human-authored]"];
    for (const rule of this.rules) {
      lines.push(`- [${rule.id}] ${rule.text}`);
    }
    return lines.join("\n");
  }

  /** Adds a human-authored immutable Owner Rule. Tools, learners, and dreamers are always rejected. */
  async addOwnerRule(text: string, authority: OwnerRuleAuthority): Promise<OwnerRule> {
    this.assertWritable();
    assertOwnerRuleAuthority(authority);
    const cleaned = oneLine(text);
    if (cleaned.length === 0) throw new Error("An Owner Rule needs some text.");
    const now = new Date().toISOString();
    const rule: OwnerRule = {
      id: `or-${randomBytes(4).toString("hex")}`,
      text: cleaned,
      createdAt: now,
      updatedAt: now,
      authoredBy: "owner",
      immutable: true,
    };
    this.rules.push(rule);
    const db = this.graphDb();
    if (db && db.hasTable("owner_rules")) {
      const enc = this.encryptedStore;
      const storedText = enc ? enc.sealField(rule.text, `owner_rule:${rule.id}:text`) : rule.text;
      db.run(
        "INSERT OR REPLACE INTO owner_rules (id, text, meta) VALUES (?, ?, ?)",
        rule.id,
        storedText,
        sealMeta(enc, "owner_rules", [rule.id], ownerRuleMeta(rule)),
      );
    }
    await this.persist();
    return Object.freeze({ ...rule });
  }

  /** Replaces the entire Owner Rules block (strictly requires human_owner authority on untainted turn). */
  async setOwnerRules(
    texts: readonly string[],
    authority: OwnerRuleAuthority,
  ): Promise<readonly OwnerRule[]> {
    this.assertWritable();
    assertOwnerRuleAuthority(authority);
    const now = new Date().toISOString();
    const next: OwnerRule[] = [];
    for (const raw of texts) {
      const cleaned = oneLine(raw);
      if (!cleaned) continue;
      next.push({
        id: `or-${randomBytes(4).toString("hex")}`,
        text: cleaned,
        createdAt: now,
        updatedAt: now,
        authoredBy: "owner",
        immutable: true,
      });
    }
    this.rules = next;
    const db = this.graphDb();
    if (db && db.hasTable("owner_rules")) {
      const enc = this.encryptedStore;
      db.together(() => {
        db.run("DELETE FROM owner_rules");
        for (const rule of next) {
          const storedText = enc
            ? enc.sealField(rule.text, `owner_rule:${rule.id}:text`)
            : rule.text;
          db.run(
            "INSERT INTO owner_rules (id, text, meta) VALUES (?, ?, ?)",
            rule.id,
            storedText,
            sealMeta(enc, "owner_rules", [rule.id], ownerRuleMeta(rule)),
          );
        }
      });
      db.vacuum();
    }
    await this.persist();
    return this.ownerRules();
  }

  /** Removes an Owner Rule by ID (strictly requires human_owner authority on untainted turn). */
  async removeOwnerRule(id: string, authority: OwnerRuleAuthority): Promise<boolean> {
    this.assertWritable();
    assertOwnerRuleAuthority(authority);
    const before = this.rules.length;
    this.rules = this.rules.filter((rule) => rule.id !== id);
    if (this.rules.length === before) return false;
    const db = this.graphDb();
    if (db && db.hasTable("owner_rules")) {
      db.run("DELETE FROM owner_rules WHERE id = ?", id);
      db.vacuum();
    }
    await this.persist();
    return true;
  }

  /** Calls back whenever the memories change, so anything built from them can be refreshed. */
  onChange(listener: () => void): () => void {
    this.listeners.push(listener);
    return () => {
      const idx = this.listeners.indexOf(listener);
      if (idx >= 0) this.listeners.splice(idx, 1);
    };
  }

  /**
   * Registers an async/sync hook executed inside `persist()` right after primary storage
   * finishes writing (used by production mirrors such as the 6-Tier encrypted Memory OS).
   */
  onAfterPersist(listener: () => Promise<void> | void): () => void {
    this.afterPersistListeners.push(listener);
    return () => {
      const idx = this.afterPersistListeners.indexOf(listener);
      if (idx >= 0) this.afterPersistListeners.splice(idx, 1);
    };
  }

  /** Awaits all currently queued `persist()` writes and their `onAfterPersist` hooks. */
  waitForWrites(): Promise<void> {
    return this.writeChain.then(
      () => undefined,
      () => undefined,
    );
  }

  async save(input: SaveInput): Promise<{ memory: Memory; merged: boolean }> {
    return saveMemoryMutation(this.host, input);
  }

  /**
   * Stores an untrusted `outside_tainted` candidate strictly inside selective quarantine
   * (never active memory, never in `all()` / `snapshot()` / `Recall`), enabling audit & review.
   */
  async quarantineTaintedCandidate(input: {
    kind: MemoryKind;
    text: string;
    reason: string;
    sourceTurnId?: string;
    namespace?: string;
    at?: string;
  }): Promise<Memory> {
    return quarantineTaintedCandidateMutation(this.host, input);
  }

  /**
   * Applies a typed preference/fact mutation `(subject, field, value, source_event)` by
   * bi-temporally invalidating superseded active facts and graph edges (`valid_until = now`,
   * `invalidated_by_episode_id`) instead of duplicating contradictory notes.
   */
  async applyPreferenceMutation(
    mutation: TypedPreferenceMutation,
    options: { episodic?: EpisodeRecorder } = {},
  ): Promise<PreferenceMutationResult> {
    return applyPreferenceMutationOp(this.host, mutation, options);
  }

  /** Adds a bi-temporal entity-graph edge enforcing taint, provenance, and ExclusionPolicy contracts. */
  async addGraphEdge(input: AddGraphEdgeInput): Promise<BiTemporalEdge> {
    return addGraphEdgeMutation(this.host, input);
  }

  /**
   * Bi-temporally invalidates a fact and its linked edges without erasing belief lineage. With
   * `setAside` the note is set aside: what invalidating it changed is kept with it, so
   * `restoreSetAside` can bring it back as it was (until `SET_ASIDE_KEEP_DAYS` have passed).
   */
  async invalidateFact(
    id: string,
    options: {
      episodeId?: number | null;
      supersededById?: string | null;
      at?: string;
      readOutsideText?: boolean;
      ownerConfirmed?: boolean;
      setAside?: SetAsideInput;
    } = {},
  ): Promise<boolean> {
    return invalidateFactMutation(this.host, id, options);
  }

  /** Selectively quarantines a memory and its edges, immediately dropping it from active search. */
  async quarantine(id: string, reason: string, options: { at?: string } = {}): Promise<boolean> {
    return quarantineMutation(this.host, id, reason, options);
  }

  /** Selectively quarantines every fact & edge originating from a compromised turn ID. */
  async quarantineByTurn(sourceTurnId: string, reason: string): Promise<string[]> {
    return quarantineByTurnMutation(this.host, sourceTurnId, reason);
  }

  /** Releases a quarantined entry back to active memory ONLY with explicit owner confirmation. */
  async releaseQuarantine(
    id: string,
    authority: {
      ownerConfirmed: boolean;
      readOutsideText?: boolean;
      promoteToOwnerDirect?: boolean;
    },
  ): Promise<boolean> {
    return releaseQuarantineMutation(this.host, id, authority);
  }

  /**
   * Marks notes that disagree with each other so the owner can settle it. Each note keeps
   * its text, validity and provenance; only the "needs your review" mark is added. Returns
   * the IDs that were marked.
   */
  async flagForReview(
    ids: readonly string[],
    code: ReviewCode,
    options: { at?: string } = {},
  ): Promise<string[]> {
    return flagForReviewMutation(this.host, ids, code, options);
  }

  /**
   * The live view of a note's review mark: the question to put to the owner and the other
   * notes involved that still exist, are current and are not excluded. Null when the note
   * has no mark, is itself excluded, or none of its counterparts is left.
   */
  reviewOf(memory: Memory): {
    code: ReviewCode;
    question: string;
    conflictsWith: Memory[];
    flaggedAt: string;
  } | null {
    return reviewOfMemory(this.memories, this.exclusionPolicy, memory);
  }

  /**
   * Notes waiting for the owner to settle a disagreement, with the other notes involved.
   * A mark whose every counterpart has been forgotten, invalidated or excluded is not listed.
   */
  needingReview(namespace?: string): {
    memory: Memory;
    code: ReviewCode;
    question: string;
    conflictsWith: Memory[];
    flaggedAt: string;
  }[] {
    return needingReviewMemories(this.memories, this.exclusionPolicy, namespace);
  }

  /** True when the owner said these two notes may both stand and neither has changed since. */
  reviewDismissedBetween(a: string, b: string): boolean {
    return reviewDismissedBetweenMemories(this.memories, a, b);
  }

  /**
   * Settles a flagged note the way the owner chose, so the next dreaming pass does not ask again.
   */
  async resolveReview(
    id: string,
    decision: ReviewDecision,
  ): Promise<{ resolved: boolean; setAside: string[] }> {
    return resolveReviewMutation(this.host, id, decision);
  }

  /**
   * The active note he told her (or pinned) that holds the slot `subject` + `field`, if any.
   */
  protectedSlotHolder(subject: string, field: string, namespace?: string): Memory | undefined {
    return protectedSlotHolderMemory(this.memories, subject, field, namespace);
  }

  /**
   * Saves a guess that contradicts a note he told her, held: she cannot see it until he settles
   * it. Both notes are put on the review list (`inferred_vs_owner`). The told note is untouched.
   */
  async holdConflictingGuess(input: SaveInput, conflictsWithId: string): Promise<Memory> {
    return holdConflictingGuessMutation(this.host, input, conflictsWithId);
  }

  /**
   * Corrects a note: the old one is closed onto the set-aside list (restorable for
   * `SET_ASIDE_KEEP_DAYS`) and the new text takes its place.
   */
  async correct(
    oldId: string,
    input: SaveInput,
    options: { relatedByMeaning?: boolean; addressTerms?: readonly string[] } = {},
  ): Promise<CorrectionResult> {
    return correctMemoryMutation(this.host, oldId, input, options);
  }

  /**
   * Notes set aside and still restorable, newest first.
   */
  setAsideNotes(now: Date = new Date()): Memory[] {
    return setAsideNotesQuery(this.memories, this.exclusionPolicy, now);
  }

  /** When a set-aside note is forgotten for good, or null when it is not set aside. */
  setAsideUntil(memory: Memory): string | null {
    return setAsideUntilIso(memory);
  }

  /**
   * Brings a set-aside note back exactly as it was before it was set aside.
   */
  async restoreSetAside(
    id: string,
    now: Date = new Date(),
  ): Promise<{ restored: boolean; causeId: string | null }> {
    return restoreSetAsideMutation(this.host, id, now);
  }

  /**
   * Forgets, for real (as `forget` does), every set-aside note whose keeping time is over.
   */
  async purgeExpiredSetAside(now: Date = new Date()): Promise<string[]> {
    this.tidyJournal();
    return purgeExpiredSetAsideMutation(this.host, now);
  }

  /** Lists quarantined memories for human inspection or permanent deletion. */
  listQuarantined(namespace?: string): readonly Memory[] {
    return this.memories.filter(
      (m) => m.quarantined === true && (namespace === undefined || m.namespace === namespace),
    );
  }

  /** Inspects the complete chronological belief lineage for `(subject, field)`. */
  beliefLineage(subject: string, field: string, namespace?: string): BeliefLineageEntry[] {
    return buildBeliefLineage(this.memories, subject, field, namespace);
  }

  /** Point-in-time bi-temporal query returning beliefs valid at `asOfIso`. */
  queryAtTime(
    asOfIso: string,
    options: {
      subject?: string;
      field?: string;
      namespace?: string;
      includeQuarantined?: boolean;
      includeOutsideTainted?: boolean;
    } = {},
  ): Memory[] {
    return queryMemoriesAtTime(this.memories, asOfIso, options);
  }

  /** Returns active (or point-in-time) bi-temporal edges, reading from SQLite v5 when available. */
  getEdges(
    options: {
      asOf?: string;
      namespace?: string;
      includeInvalidated?: boolean;
      includeQuarantined?: boolean;
      includeOutsideTainted?: boolean;
      includeExcluded?: boolean;
    } = {},
  ): BiTemporalEdge[] {
    return getGraphEdges(
      this.graphDb(),
      this.encryptedStore,
      this.edges,
      this.exclusionPolicy,
      options,
    );
  }

  /**
   * 1-to-2-hop entity-graph expansion over active (or `asOf`-valid), non-quarantined,
   * non-`outside_tainted` bi-temporal edges.
   */
  expandEntityGraph(
    seedEntities: readonly string[],
    options: {
      maxHops?: 1 | 2;
      asOf?: string;
      namespace?: string;
      maxEdges?: number;
    } = {},
  ): EntityGraphExpansionResult {
    return expandMemoryEntityGraph(
      this.graphDb(),
      this.encryptedStore,
      this.edges,
      this.exclusionPolicy,
      seedEntities,
      options,
    );
  }

  /**
   * HippoRAG-2 Passage-Anchored Dual-Node Personalized PageRank over active (or `asOf`-valid),
   * non-quarantined, non-`outside_tainted` memories, bi-temporal entity edges, and optional clean
   * episodes, enforcing the calibrated `NO_VERIFIED_RECORD` retrieval floor.
   */
  expandHippoRagPpr(
    query: string,
    options: HippoRagPprOptions & {
      asOf?: string;
      namespace?: string;
      episodes?: readonly EpisodeRecord[];
    } = {},
  ): HippoRagPprResult {
    return expandMemoryHippoRagPpr(
      this.memories,
      this.edges,
      this.graphDb(),
      this.encryptedStore,
      this.exclusionPolicy,
      query,
      options,
    );
  }

  /** Reads SQLite v5 `memory_facts` directly for audit/verification tests. */
  sqlFactsSnapshot(): SqlFactRow[] {
    return sqlFactsSnapshotFromDb(this.graphDb(), this.encryptedStore);
  }

  /**
   * Adds to what is known about a topic or a task, or starts a new note for it.
   */
  async learn(
    kind: "topic" | "skill",
    title: string,
    points: readonly string[],
    options: {
      existingId?: string;
      replace?: boolean;
      source?: MemorySource;
      provenanceClass?: ProvenanceClass;
      sourceTurnId?: string;
      reason?: string;
      sourceExcerpt?: string;
      readOutsideText?: boolean;
      ownerConfirmed?: boolean;
      autonomous?: boolean;
      /** See `SaveInput.behind`. */
      behind?: MessagesBehind;
    } = {},
  ): Promise<{ memory: Memory; created: boolean }> {
    return learnMemoryMutation(this.host, kind, title, points, options);
  }

  async update(
    id: string,
    text: string,
    options: {
      kind?: MemoryKind;
      points?: readonly string[];
      reason?: string;
      readOutsideText?: boolean;
      ownerConfirmed?: boolean;
    } = {},
  ): Promise<Memory | null> {
    return updateMemoryMutation(this.host, id, text, options);
  }

  private async releaseOrphanedHolds(): Promise<void> {
    return releaseOrphanedHoldsMutation(this.host);
  }

  /** Marks or unmarks a stored note as pinned without rewriting its creation time. */
  async pin(id: string, pinned: boolean): Promise<Memory | null> {
    this.assertWritable();
    if (this.rules.some((r) => r.id === id)) {
      throw new MemoryContractError(
        "OWNER_RULES_IMMUTABLE",
        "Owner Rules are permanently pinned and immutable.",
      );
    }
    const memory = this.memories.find((m) => m.id === id);
    if (!memory) return null;
    memory.pinned = pinned;
    memory.updatedAt = new Date().toISOString();
    syncSingleMemoryToDb(this.host, memory);
    await this.persist();
    return memory;
  }

  async forget(id: string, options?: ForgetOptions): Promise<boolean> {
    return forgetMemoryMutation(this.host, id, options);
  }

  async forgetIds(ids: readonly string[], options?: ForgetOptions): Promise<number> {
    return forgetIdsMutation(this.host, ids, options);
  }

  /**
   * Widened cryptographic erasure cascade surface-1 helper:
   * Removes matching notes, graph edges, FTS5 indexes, and cached vectors by ID, compartment/namespace,
   * sourceTurnId, or token needles, enforcing SQLite `PRAGMA secure_delete = ON` + `VACUUM`.
   */
  previewForErasureCascade(criteria: {
    targetIds?: readonly string[];
    compartmentId?: string;
    projectId?: string;
    matchTokens?: readonly string[];
  }): {
    memoryCount: number;
    edgeCount: number;
    turnCount: number;
    memoryIds: string[];
    excerpts: Array<{ surface: "memory" | "turn"; id: string; snippet: string }>;
  } {
    return previewForErasureCascadeQuery(this.host, criteria);
  }

  async purgeForErasureCascade(criteria: {
    targetIds?: readonly string[];
    compartmentId?: string;
    projectId?: string;
    matchTokens?: readonly string[];
  }): Promise<{ purgedMemoryIds: string[]; purgedVectorRows: number; vacuumed: boolean }> {
    return purgeForErasureCascadeMutation(this.host, criteria);
  }

  /**
   * Takes out of her notes what was made of a message said between `sinceIso` and `untilMs`, and
   * returns the ids of those that went or lost some of it.
   */
  async forgetCreatedSince(sinceIso: string, untilMs?: number): Promise<string[]> {
    return forgetCreatedSinceMutation(this.host, sinceIso, untilMs);
  }

  /** Takes the lines of talk said until then off her notes, and returns them. The notes stay. */
  async forgetExcerpts(untilMs = Number.POSITIVE_INFINITY): Promise<string[]> {
    return forgetExcerptsMutation(this.host, untilMs);
  }

  /** Search by shared words over active trusted memories only. */
  search(query: string, limit = 8, namespace?: string): Memory[] {
    return this.scored(query, namespace)
      .slice(0, Math.max(1, limit))
      .map((entry) => entry.memory);
  }

  /** Word-overlap scores for every active memory that shares a meaningful word with the query. */
  scored(query: string, namespace?: string): { memory: Memory; score: number }[] {
    return scoreMemories(this.memories, this.exclusionPolicy, query, namespace);
  }

  /**
   * Stamps `proactiveSurfacedAt` on memories surfaced proactively so the 7-day proactive
   * cooldown (`S-5`) prevents repeating the same memory across days without distorting `hits` or `updatedAt`.
   */
  async markProactivelySurfaced(
    ids: readonly string[],
    at = new Date().toISOString(),
  ): Promise<number> {
    if (ids.length === 0) return 0;
    this.assertWritable();
    const target = new Set(ids);
    let updated = 0;
    for (const memory of this.memories) {
      if (!target.has(memory.id)) continue;
      memory.proactiveSurfacedAt = at;
      updated += 1;
    }
    if (updated > 0) {
      await this.persist();
    }
    return updated;
  }

  /** The block of memory placed in the assistant's instructions at the start of a conversation. */
  snapshot(
    maxChars = 6000,
    namespace?: string,
    userAddress?: string,
    options: { nowMs?: number; actrLambda?: number } = {},
  ): string {
    return buildMemorySnapshot(
      this.memories,
      this.ownerRulesBlock(),
      this.exclusionPolicy,
      maxChars,
      namespace,
      userAddress,
      options,
    );
  }

  /**
   * Applies a validated external record (from encrypted peer sync or open bundle import),
   * enforcing unconditional poison screening, exclusion policy checks, and `owner_direct`/pinned
   * downgrade protection while preserving bi-temporal fields.
   */
  async applyExternalRecord(
    record: Memory,
    options: { allowOverwriteProtected?: boolean } = {},
  ): Promise<Memory> {
    return applyExternalRecordMutation(this.host, record, options);
  }

  /** Restores a bi-temporal graph edge during bundle import without bypassing taint or exclusion checks. */
  async restoreEdgeRecord(edge: BiTemporalEdge): Promise<BiTemporalEdge> {
    return restoreEdgeRecordMutation(this.host, edge);
  }

  /**
   * Saves every note. Asked again while a write is still waiting for the one before it, both are
   * that one write: it takes the notes as they are when it begins, so a caller's promise settles
   * only once a file with its own change in it is on disk, however many changes went into it.
   */
  private persist(): Promise<void> {
    this.assertWritable();
    if (this.waitingWrite === null) {
      const write = this.writeChain
        .catch(() => undefined)
        .then(() => {
          this.waitingWrite = null;
          return this.writeFile();
        });
      this.waitingWrite = write;
      this.writeChain = write;
    }
    for (const listener of this.listeners) listener();
    return this.writeChain;
  }

  private async writeFile(): Promise<void> {
    this.unsaved = true;
    const content = {
      version: 1,
      memories: this.memories,
      ...(this.rules.length > 0 ? { ownerRules: this.rules } : {}),
      ...(this.edges.length > 0 ? { edges: this.edges } : {}),
    };
    if (this.encryptedStore) {
      // Not indented: nobody reads it before it is opened, and every byte of it is sealed.
      await this.encryptedStore.writeEncrypted(this.encryptedEntryName(), JSON.stringify(content));
      this.loaded = true;
    } else {
      if (existsSync(this.encryptedFilePath())) {
        throw new Error(
          `Refusing to write MemoryStore while encrypted memory "${this.encryptedEntryName()}" exists on disk without an EncryptedStore.`,
        );
      }
      const payload = JSON.stringify(content, null, 2);
      await mkdir(dirname(this.file), { recursive: true, mode: 0o700 });
      await writeFileDurably(this.file, payload);
      this.loaded = true;
    }
    let isMirrorBusy = false;
    for (const hook of [...this.afterPersistListeners]) {
      try {
        await hook();
      } catch (error) {
        // Secondary mirrors must never fail primary MemoryStore persistence.
        isMirrorBusy ||= isTransientSealedReadError(error);
      }
    }
    this.unsaved = isMirrorBusy;
  }
}

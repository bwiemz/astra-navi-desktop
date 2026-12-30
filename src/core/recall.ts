import { createHash } from "node:crypto";
import { setImmediate as setImmediateAsync } from "node:timers/promises";
import {
  CausalMemoryInterventionGate,
  type CmiCandidateInput,
} from "./causalMemoryIntervention.ts";
import { replaceInternalCaptain } from "./characterLayer.ts";
import { contentWords, deriveProvenanceEnvelope, provenanceMark } from "./memoryProvenance.ts";
import type { Embedder, EmbedPace } from "./embedder.ts";
import type { EncryptedStore } from "./encryptedStore.ts";
import type { EpisodeRecord } from "./episodic.ts";
import type { ExclusionPolicy } from "./exclusionPolicy.ts";
import {
  EncryptedHippoRagSqliteIndex,
  FlatVectorIndex,
  MEMORY_STATUS_NO_VERIFIED_RECORD,
  runHippoRagPpr,
  type SynonymyEdge,
} from "./hippoRagPpr.ts";
import { runMemR3Controller } from "./memR3Controller.ts";
import { withPathCheckMemo } from "./pathCheckMemo.ts";
import type { MemoryConnectorManager, MemoryConnectorRecord } from "./memoryConnectors/index.ts";
import {
  ACT_R_DECAY_LAMBDA,
  computeActrActivation,
  inferProvenanceClass,
  isActiveMemory,
  isCleanAutoSurfaceMemory,
  isHeldForReview,
  isProactiveCooldownActive,
  isUntrustedOrLocalOnlyMemory,
  meaningfulTokens,
  normalizeEntity,
  PROACTIVE_SURFACE_COOLDOWN_DAYS,
  searchableText,
  tokenize,
  type BeliefLineageEntry,
  type Memory,
  type MemoryKind,
  type MemoryStore,
} from "./memory.ts";
import { asksAboutUser, whoseNote, type WhoseNote } from "./memory/noteSubject.ts";
import {
  describeNoteAge,
  namesOfUser,
  noteSuccession,
  type NoteAge,
} from "./memory/noteSuccession.ts";
import { asksOnAboutPast, isHistoricalMemoryQuery } from "./memory/pastQuestion.ts";
import { keyedDigest } from "./sealedColumns.ts";
import { ftsQuery, ftsTrigramQuery, packVector, unpackVector, type HerStore } from "./store.ts";
import type { VaultRagIndex, VaultSearchHit } from "./vaultRag.ts";

export { isHistoricalMemoryQuery };

export interface RecallChannelScores {
  semantic: number;
  lexical: number;
  trigram: number;
  graph: number;
  temporal: number;
}

export interface Recalled {
  memory: Memory;
  /** Combined relevance score. */
  score: number;
  /** Per-channel score attribution across the 4 local retrieval channels. */
  channels?: RecallChannelScores;
  /** Graph hop distance (0 = direct hit, 1 = 1-hop neighbor, 2 = 2-hop neighbor). */
  graphHops?: number;
  /** Set when a newer note bears on this one (see `filterSupersededMemories`). */
  age?: NoteAge;
}

export interface RelevantOptions {
  limit?: number;
  /** Kinds to leave out, for example the ones already in her instructions. */
  skipKinds?: readonly MemoryKind[];
  /**
   * How long to wait for the meaning model. It takes a few seconds to load the first
   * time (and a download the very first time); a reply should not be held up for that.
   */
  patienceMs?: number;
  /** Optional household vault namespace. */
  namespace?: string;
  /** Point-in-time bi-temporal query timestamp (ISO). Filters to beliefs valid at `asOf`. */
  asOf?: string;
  /** Include bi-temporally invalidated facts (default: false; active beliefs only). */
  includeInvalidated?: boolean;
  /** Include selectively quarantined facts (default: false). */
  includeQuarantined?: boolean;
  /** Include outside_tainted entries (default: false). */
  includeOutsideTainted?: boolean;
  /** Maximum entity-graph expansion depth (default: 2). */
  maxHops?: 1 | 2;
  /**
   * When true, allows FTS5 lexical + trigram + entity-graph retrieval to run even when
   * the embedding model is unavailable (defaults to false on `relevant()` for backwards compat).
   */
  allowLexicalFallback?: boolean;
  /** Override minimum confidence threshold for the abstention gate. */
  minScore?: number;
  /** Optional ExclusionPolicy enforced retroactively at retrieval time. */
  exclusionPolicy?: ExclusionPolicy;
  /** When true, skips memories proactively surfaced within `proactiveCooldownDays` (default 7 days, `S-5`). */
  respectProactiveCooldown?: boolean;
  /** Cooldown window in days for proactive surfacing (default 7). */
  proactiveCooldownDays?: number;
  /** Optional reference epoch ms for deterministic ACT-R activation decay & cooldown checks. */
  nowMs?: number;
  /** Optional clean episodes anchored into HippoRAG-2 passage-anchored dual-node PPR. */
  episodes?: readonly EpisodeRecord[];
  /** Optional calibrated HippoRAG-2 PPR floor override for `NO_VERIFIED_RECORD`. */
  pprVerifiedFloor?: number;
}

export interface UnifiedSearchResult {
  memories: Recalled[];
  vaultHits: VaultSearchHit[];
  connectorHits: MemoryConnectorRecord[];
  abstained: boolean;
  abstentionReason: string | null;
}

export interface RecallOptions {
  exclusionPolicy?: ExclusionPolicy;
  vaultRag?: VaultRagIndex;
  connectorManager?: MemoryConnectorManager;
  /** Optional provider returning recent clean active episodes anchored into HippoRAG-2 Passage PPR. */
  episodeProvider?: () => readonly EpisodeRecord[];
  /** Optional Phase v9.1 Selective CMI causal memory intervention gate. */
  cmiGate?: CausalMemoryInterventionGate | null;
}

export { MEMORY_STATUS_NO_VERIFIED_RECORD };

export interface HybridRecallResult {
  results: Recalled[];
  abstained: boolean;
  abstentionReason: string | null;
  channelsUsed: string[];
  filteredOutCount: number;
  /** HippoRAG-2 retrieval confidence verdict (`VERIFIED_RECORD` vs `NO_VERIFIED_RECORD`). */
  verifiedRecordStatus?: "VERIFIED_RECORD" | "NO_VERIFIED_RECORD";
  /** Emits `[MEMORY_STATUS: NO_VERIFIED_RECORD]` when recall abstains below the verified floor. */
  statusMarker?: string | null;
  /** Top HippoRAG-2 Passage-Anchored PPR score observed for this query. */
  pprTopScore?: number;
  /** Phase v7.1 MemR3 bounded controller: true if the single zero-LLM secondary hop ran. */
  memR3SecondaryHopUsed?: boolean;
  /** Phase v7.1 MemR3 bridge entities expanded during the bounded secondary hop. */
  memR3BridgeEntities?: readonly string[];
  /** Phase v9.1 Selective CMI rejected low-provenance/poisoned/stale memory count. */
  cmiFilteredOutCount?: number;
}

export interface AbstentionInput {
  query: string;
  candidates: readonly Recalled[];
  totalCorpusSize: number;
  semanticAvailable: boolean;
  minScore?: number;
}

export interface AbstentionDecision {
  abstain: boolean;
  reason: string | null;
}

/**
 * Scores from `multilingual-e5-small` sit in a narrow band: unrelated texts land near
 * 0.75 to 0.8 and a real match near 0.85. So the bar is absolute and high, and only the
 * best few clear it.
 */
const MIN_SCORE = 0.815;
/** A memory that also shares a meaningful word with the question gets this much added. */
const SHARED_WORD_BONUS = 0.03;
/** Trigram substring match bonus (catches partial model codes, names, and minor typos). */
const TRIGRAM_BONUS = 0.095;
/** Entity-graph 1-to-2-hop expansion bonus (scaled by hop decay weight). */
const GRAPH_BONUS = 0.045;
/** Lexical-only / offline hybrid floor when embeddings are unavailable. */
const OFFLINE_HYBRID_MIN_SCORE = 0.32;
const NEAR_BEST = 0.035;

const CHITCHAT_ONLY_RE =
  /^(?:hi|hey|hello|yo|sup|ok|okay|k|cool|nice|great|awesome|thanks?|thank\s+you|thx|ty|lol|lmao|haha+|yes|no|yep|nope|sure|bye|goodbye|gn|gm|good\s+(?:morning|afternoon|evening|night)|how\s+are\s+you|what['’]?s\s+up|sounds\s+good|got\s+it|alright|cheers)[\s!?.…,]*$/i;

function dot(a: Float32Array, b: Float32Array): number {
  let sum = 0;
  for (let i = 0; i < a.length; i++) sum += (a[i] ?? 0) * (b[i] ?? 0);
  return sum;
}

/**
 * What a cached vector is checked against to tell whether its note has changed. With an
 * `EncryptedStore` (which her daemon always has) it is a keyed digest: a plain one of the note,
 * kept beside it on disk, would let anyone holding the file confirm a guess at what the note says.
 * A database that is sealed later drops the vectors with plain digests (`sealedColumns.ts`).
 */
function hashOf(text: string, enc: EncryptedStore | null): string {
  return enc
    ? keyedDigest(enc, "memory-vector", text)
    : createHash("sha256").update(text).digest("hex");
}

function extractTrigramTerms(query: string): string[] {
  const terms = new Set<string>();
  for (const tok of meaningfulTokens(query)) {
    if ([...tok].length >= 3) terms.add(tok);
  }
  for (const match of query.matchAll(/[A-Za-z0-9][A-Za-z0-9._-]{2,}/g)) {
    terms.add(match[0]);
  }
  return [...terms].slice(0, 24);
}

function trigramOverlapScore(queryTerms: readonly string[], haystack: string): number {
  if (queryTerms.length === 0 || !haystack) return 0;
  const lower = haystack.toLowerCase();
  const hayWords = lower.split(/[^a-z0-9._-]+/).filter((w) => w.length >= 3);
  let matched = 0;
  for (const term of queryTerms) {
    const t = term.toLowerCase();
    if (t.length < 3) continue;
    if (lower.includes(t)) {
      matched += 1;
    } else if (t.length >= 5 && /^[a-z0-9._-]+$/.test(t)) {
      // Check 3-char sliding trigrams strictly within individual tokens of comparable length
      // so scattered trigrams across unrelated words (e.g. "printer" matching "repaint ... spring")
      // never cause false trigram boosts while preserving typo resilience.
      const totalTri = t.length - 2;
      let bestWordRatio = 0;
      for (const word of hayWords) {
        if (Math.abs(word.length - t.length) > 3) continue;
        let subHits = 0;
        for (let i = 0; i < totalTri; i += 1) {
          if (word.includes(t.slice(i, i + 3))) subHits += 1;
        }
        const ratio = subHits / totalTri;
        if (ratio > bestWordRatio) bestWordRatio = ratio;
      }
      if (bestWordRatio >= 0.6) matched += 0.7;
    }
  }
  return Math.min(1, matched / Math.max(1, Math.min(queryTerms.length, 4)));
}

function temporalValidityRank(memory: Memory, asOfIso?: string, nowMs?: number): number {
  const refMs = asOfIso ? Date.parse(asOfIso) : (nowMs ?? Date.now());
  const validFromMs = Date.parse(memory.validFrom ?? memory.updatedAt);
  const ageDays =
    Number.isFinite(refMs) && Number.isFinite(validFromMs)
      ? Math.max(0, (refMs - validFromMs) / 86_400_000)
      : 30;
  const recency = 0.01 / (1 + ageDays / 30);
  const prov = inferProvenanceClass(memory);
  const provenanceBoost = prov === "owner_direct" ? 0.008 : prov === "agent_inferred" ? 0.003 : 0;
  let actrAdjustment = 0;
  if (memory.kind === "project" || memory.kind === "topic") {
    if (memory.pinned === true) {
      actrAdjustment = 0.015;
    } else {
      const actr = computeActrActivation(memory, Number.isFinite(refMs) ? refMs : Date.now(), ACT_R_DECAY_LAMBDA);
      actrAdjustment = Math.max(-0.02, Math.min(0.025, actr * 0.008));
    }
  }
  return Number((recency + provenanceBoost + actrAdjustment).toFixed(5));
}

/**
 * Lightweight retrieval-abstention gate: prevents low-confidence, chitchat, or off-topic
 * turns from injecting noisy memories that bias unrelated assistant replies.
 */
export function evaluateAbstentionGate(input: AbstentionInput): AbstentionDecision {
  const trimmed = input.query.trim();
  if (!trimmed || CHITCHAT_ONLY_RE.test(trimmed)) {
    return { abstain: true, reason: "chitchat_or_empty_query" };
  }
  const tokens = meaningfulTokens(trimmed);
  if (tokens.length === 0) {
    return { abstain: true, reason: "no_searchable_tokens" };
  }
  if (input.candidates.length === 0) {
    return { abstain: true, reason: "no_candidates" };
  }

  const top = input.candidates[0];
  if (!top) return { abstain: true, reason: "no_candidates" };

  const minScore =
    input.minScore ?? (input.semanticAvailable ? MIN_SCORE : OFFLINE_HYBRID_MIN_SCORE);
  const ch = top.channels;
  const hasNonSemanticSupport =
    (ch?.lexical ?? 0) > 0 || (ch?.trigram ?? 0) > 0 || (ch?.graph ?? 0) > 0;

  if (top.score < minScore) {
    return { abstain: true, reason: "below_confidence_threshold" };
  }

  // Flat semantic distribution check: when an off-topic query produces uniformly mediocre
  // cosine scores across a populated memory store with zero lexical/trigram/graph grounding,
  // abstain rather than returning a false positive.
  if (
    input.semanticAvailable &&
    !hasNonSemanticSupport &&
    input.totalCorpusSize >= 3 &&
    input.candidates.length >= 2 &&
    (ch?.semantic ?? top.score) < 0.855
  ) {
    const scores = input.candidates.map((c) => c.channels?.semantic ?? c.score);
    const median = scores[Math.floor(scores.length / 2)] ?? 0;
    const margin = (ch?.semantic ?? top.score) - median;
    if (margin < 0.025) {
      return { abstain: true, reason: "low_semantic_margin_off_topic" };
    }
  }

  return { abstain: false, reason: null };
}

interface Stored {
  hash: string;
  vector: Float32Array;
}

/** A note whose vector is missing, or of what it said before. */
interface StaleNote {
  readonly id: string;
  readonly text: string;
  readonly hash: string;
  readonly active: boolean;
}

interface TextDigest {
  text: string;
  /** The digest of an empty text: another one means that the key of the digests has changed. */
  keyMark: string;
  hash: string;
}

/** On a large store, how many notes that share a word with the question are looked at. */
const MAX_WORD_HITS = 96;
/** How many notes get their vectors before those are kept. */
const NOTES_AT_ONCE = 256;
/** With more than this many still without vectors, a question does not wait for them. */
const MOST_WAITED_FOR = 1000;
/** How long "remember that" waits for them, before the note it may replace is looked for by words. */
const CLOSEST_PATIENCE_MS = 5000;

/** `RecallModelNotDownloadedError`, told by name so this file need not load the model library. */
function isRecallModelNotDownloaded(error: unknown): boolean {
  return error instanceof Error && error.name === "RecallModelNotDownloadedError";
}

/** What `work` comes to, or undefined when that takes longer. The work goes on. */
async function within<T>(work: Promise<T>, ms: number): Promise<T | undefined> {
  work.catch(() => undefined);
  let timer: NodeJS.Timeout | undefined;
  const tooSlow = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => resolve(undefined), ms);
  });
  return await Promise.race([work, tooSlow]).finally(() => clearTimeout(timer));
}

/**
 * 4-Channel Local Hybrid Retrieval + Abstention Gate:
 * 1. `multilingual-e5-small` dense semantic embeddings (`memory_vectors`)
 * 2. SQLite FTS5 lexical (`memory_words`) + trigram (`memory_trigrams`) matching
 * 3. 1-to-2-hop entity-graph expansion (`memory_edges`)
 * 4. Bi-temporal validity ranking & active-belief filtering (with lineage & quarantine support)
 */
export class Recall {
  private readonly store: MemoryStore;
  readonly embedder: Embedder;
  private readonly db: HerStore | null;
  private exclusionPolicy: ExclusionPolicy | null;
  private vaultRag: VaultRagIndex | null;
  private connectorManager: MemoryConnectorManager | null;
  private episodeProvider: (() => readonly EpisodeRecord[]) | null;
  private cmiGate: CausalMemoryInterventionGate | null;
  /** Each memory's whole text as something to be found. Kept until the text changes. */
  private readonly passages = new Map<string, Stored>();
  /** Each memory's first line as a statement, for telling whether two notes say the same thing. */
  private readonly statements = new Map<string, Stored>();
  /** The model works on one part of the notes at a time. */
  private embedding: Promise<void> = Promise.resolve();
  /** How many wait for all of the notes, so that the work on them does not rest. */
  private waitingForAll = 0;
  private readonly closing = new AbortController();
  /** As which hash the words of a note were last written, so that no question writes them again. */
  private readonly worded = new Map<string, string>();
  /** The digest last worked out for each note. Weak: the text in it goes when the note does. */
  private readonly digests = {
    passage: new WeakMap<Memory, TextDigest>(),
    statement: new WeakMap<Memory, TextDigest>(),
  };
  /** Phase v7.1 contiguous 8x-unrolled Float32 ANN index mirroring `passages` (< 2 ms at 5,000 notes). */
  private readonly passageVectorIndex = new FlatVectorIndex();
  /** Phase v7.1 sealed SQLite HippoRAG-2 index (`memory_os_notes`, `entity_edges`, `synonymy_edges`). */
  private readonly sqliteAssociativeIndex: EncryptedHippoRagSqliteIndex | null;

  constructor(
    store: MemoryStore,
    embedder: Embedder,
    db?: HerStore,
    options: RecallOptions = {},
  ) {
    this.store = store;
    this.embedder = embedder;
    this.db = db ?? null;
    this.exclusionPolicy = options.exclusionPolicy ?? store.getExclusionPolicy();
    this.vaultRag = options.vaultRag ?? null;
    this.connectorManager = options.connectorManager ?? null;
    this.episodeProvider = options.episodeProvider ?? null;
    this.cmiGate = options.cmiGate ?? null;
    this.sqliteAssociativeIndex = db ? new EncryptedHippoRagSqliteIndex(db, store.getEncryptedStore() ?? db.getEncryptedStore()) : null;
  }

  /** She closes: notes still without vectors get them at the next start. */
  stop(): void {
    this.closing.abort();
  }

  setCmiGate(gate: CausalMemoryInterventionGate | null): void {
    this.cmiGate = gate;
  }

  getCmiGate(): CausalMemoryInterventionGate | null {
    return this.cmiGate;
  }

  /** Exposes the encrypted SQLite HippoRAG-2 associative index (`entity_edges`, `synonymy_edges`) when DB-backed. */
  getAssociativeIndex(): EncryptedHippoRagSqliteIndex | null {
    return this.sqliteAssociativeIndex;
  }

  setEpisodeProvider(provider: (() => readonly EpisodeRecord[]) | null): void {
    this.episodeProvider = provider;
  }

  setExclusionPolicy(policy: ExclusionPolicy | null): void {
    this.exclusionPolicy = policy;
  }

  getExclusionPolicy(): ExclusionPolicy | null {
    return this.exclusionPolicy ?? this.store.getExclusionPolicy();
  }

  setVaultRag(vaultRag: VaultRagIndex | null): void {
    this.vaultRag = vaultRag;
  }

  setConnectorManager(manager: MemoryConnectorManager | null): void {
    this.connectorManager = manager;
  }

  /** Drops vector, FTS5 word, and FTS5 trigram entries for forgotten/quarantined IDs immediately. */
  drop(ids: readonly string[]): void {
    if (ids.length === 0) return;
    for (const id of ids) {
      this.passages.delete(id);
      this.statements.delete(id);
      this.worded.delete(id);
      this.passageVectorIndex.delete(id);
    }
    const db = this.db && this.db.isOpen ? this.db : null;
    if (!db) return;
    const hasTrigrams = db.hasTable("memory_trigrams");
    db.together(() => {
      db.deleteRowsOf("memory_vectors", "id", ids);
      db.deleteRowsOf("memory_words", "id", ids);
      if (hasTrigrams) db.deleteRowsOf("memory_trigrams", "id", ids);
    });
    db.settle();
  }

  /** Selectively quarantines a memory and immediately wipes it from active recall caches/indexes. */
  async quarantineAndDrop(id: string, reason: string): Promise<boolean> {
    const quarantined = await this.store.quarantine(id, reason);
    this.drop([id]);
    return quarantined;
  }

  /** Inspects complete chronological belief lineage for `(subject, field)`. */
  inspectBeliefLineage(subject: string, field: string, namespace?: string): BeliefLineageEntry[] {
    return this.store.beliefLineage(subject, field, namespace);
  }

  /** Loads the meaning model and prepares every active memory, so the first real question is quick. */
  async warm(): Promise<void> {
    // The words of thousands of notes at one go held everything else up for more than a second.
    const ids = this.store.all().map((memory) => memory.id);
    for (let at = 0; ids.length > NOTES_AT_ONCE && at < ids.length; at += NOTES_AT_ONCE) {
      const part = new Set(ids.slice(at, at + NOTES_AT_ONCE));
      const now = this.store.all().filter((memory) => part.has(memory.id));
      this.staleNotes(this.passages, now, searchableText, "passage");
      await setImmediateAsync();
      if (this.closing.signal.aborted) return;
    }
    await this.refresh(this.passages, this.store.all(), searchableText, "passage", "passage");
  }

  /** Works out numbers for any memory that is new or has changed, and drops those that are gone. */
  private async refresh(
    cache: Map<string, Stored>,
    memories: readonly Memory[],
    textOf: (memory: Memory) => string,
    kind: "query" | "passage",
    cacheKind: "passage" | "statement",
  ): Promise<void> {
    await this.embedInParts(this.staleNotes(cache, memories, textOf, cacheKind), cache, kind, cacheKind);
  }

  /** The memories without numbers of their text as it is now. Their words can be searched from here on. */
  private staleNotes(
    cache: Map<string, Stored>,
    memories: readonly Memory[],
    textOf: (memory: Memory) => string,
    cacheKind: "passage" | "statement",
  ): StaleNote[] {
    const db = this.db && this.db.isOpen ? this.db : null;
    const hasTrigrams = db ? db.hasTable("memory_trigrams") : false;
    const vectorKey = db ? (this.store.getEncryptedStore() ?? db.getEncryptedStore()) : null;

    if (db && memories.some((memory) => !cache.has(memory.id))) {
      const rows = db.all<{ id: string; hash: string; vector: Uint8Array }>(
        "SELECT id, hash, vector FROM memory_vectors WHERE kind = ?",
        cacheKind,
      );
      for (const row of rows) {
        if (cache.has(row.id)) continue;
        const vector = unpackVector(row.vector, vectorKey);
        if (vector) {
          cache.set(row.id, { hash: row.hash, vector });
          if (cacheKind === "passage") this.passageVectorIndex.upsert(row.id, vector);
        }
      }
    }

    const stale: StaleNote[] = [];
    const keyMark = hashOf("", vectorKey);
    const digests = this.digests[cacheKind];
    for (const memory of memories) {
      const text = textOf(memory);
      const known = digests.get(memory);
      const hash =
        known?.text === text && known.keyMark === keyMark ? known.hash : hashOf(text, vectorKey);
      if (hash !== known?.hash) digests.set(memory, { text, keyMark, hash });
      if (cache.get(memory.id)?.hash !== hash) {
        stale.push({ id: memory.id, text, hash, active: isActiveMemory(memory) });
      }
    }

    const activePresent = new Set(this.store.all().map((memory) => memory.id));
    const allPresent = new Set(this.store.allHistory().map((memory) => memory.id));
    for (const id of [...cache.keys()]) {
      if (!allPresent.has(id)) {
        cache.delete(id);
        if (cacheKind === "passage") this.passageVectorIndex.delete(id);
      }
    }
    // One that comes back, by undoing, gets its words again.
    for (const id of [...this.worded.keys()]) if (!allPresent.has(id)) this.worded.delete(id);

    if (db) {
      const vectorOrphans = db
        .all<{ id: string }>("SELECT id FROM memory_vectors WHERE kind = ?", cacheKind)
        .map((row) => row.id)
        .filter((id) => !allPresent.has(id));
      const ftsWordOrphans =
        cacheKind === "passage"
          ? db
              .all<{ id: string }>("SELECT id FROM memory_words")
              .map((row) => row.id)
              .filter((id) => !activePresent.has(id))
          : [];
      const ftsTriOrphans =
        cacheKind === "passage" && hasTrigrams
          ? db
              .all<{ id: string }>("SELECT id FROM memory_trigrams")
              .map((row) => row.id)
              .filter((id) => !activePresent.has(id))
          : [];

      if (vectorOrphans.length > 0 || ftsWordOrphans.length > 0 || ftsTriOrphans.length > 0) {
        db.together(() => {
          for (const id of vectorOrphans) {
            db.run("DELETE FROM memory_vectors WHERE id = ? AND kind = ?", id, cacheKind);
          }
          if (cacheKind === "passage") {
            db.deleteRowsOf("memory_words", "id", [...vectorOrphans, ...ftsWordOrphans]);
            if (hasTrigrams) {
              db.deleteRowsOf("memory_trigrams", "id", [...vectorOrphans, ...ftsTriOrphans]);
            }
          }
        });
        db.settle();
      }
      const markOf = (entry: StaleNote): string => `${entry.active ? "+" : "-"}${entry.hash}`;
      const unworded =
        cacheKind === "passage"
          ? stale.filter((entry) => this.worded.get(entry.id) !== markOf(entry))
          : [];
      if (unworded.length > 0) {
        const enc = this.store.getEncryptedStore() ?? db.getEncryptedStore();
        db.together(() => {
          const staleIds = unworded.map((entry) => entry.id);
          db.deleteRowsOf("memory_words", "id", staleIds);
          if (hasTrigrams) db.deleteRowsOf("memory_trigrams", "id", staleIds);
          for (const entry of unworded) {
            if (!entry.active) continue;
            const ftsWords = enc
              ? tokenize(entry.text)
                  .map((t) => enc.blindToken(t))
                  .filter(Boolean)
                  .join(" ")
              : `${entry.text} ${tokenize(entry.text).join(" ")}`.trim();
            if (ftsWords) {
              db.run("INSERT INTO memory_words (id, words) VALUES (?, ?)", entry.id, ftsWords);
            }
            if (hasTrigrams && !enc && entry.text.trim()) {
              db.run(
                "INSERT INTO memory_trigrams (id, words) VALUES (?, ?)",
                entry.id,
                entry.text.trim(),
              );
            }
          }
        });
        for (const entry of unworded) this.worded.set(entry.id, markOf(entry));
      }
    }
    return stale;
  }

  private async embedInParts(
    stale: readonly StaleNote[],
    cache: Map<string, Stored>,
    kind: "query" | "passage",
    cacheKind: "passage" | "statement",
  ): Promise<void> {
    // One part after the other, each kept once it is done: nothing of it is lost when she closes
    // meanwhile, and two of these at the same time share the work instead of doing all of it twice.
    // A few are done in a moment. With many, she goes on with everything else meanwhile.
    const isMany = stale.length > NOTES_AT_ONCE;
    const pace: EmbedPace = {
      gently: () => isMany && this.waitingForAll === 0,
      signal: this.closing.signal,
    };
    for (let at = 0; at < stale.length; at += NOTES_AT_ONCE) {
      this.closing.signal.throwIfAborted();
      const part = stale.slice(at, at + NOTES_AT_ONCE);
      const work = this.embedding.then(() =>
        this.embedStale(
          part.filter((entry) => cache.get(entry.id)?.hash !== entry.hash),
          cache,
          kind,
          cacheKind,
          pace,
        ),
      );
      this.embedding = work.catch(() => undefined);
      await work;
    }
  }

  private async embedStale(
    stale: readonly StaleNote[],
    cache: Map<string, Stored>,
    kind: "query" | "passage",
    cacheKind: "passage" | "statement",
    pace: EmbedPace,
  ): Promise<void> {
    if (stale.length === 0) return;
    const db = this.db;
    const vectorKey = db?.isOpen
      ? (this.store.getEncryptedStore() ?? db.getEncryptedStore())
      : null;
    const vectors = await this.embedder.embed(
      stale.map((entry) => entry.text),
      kind,
      pace,
    );
    // Forgotten meanwhile: nothing of it is kept.
    const present = new Set(this.store.allHistory().map((memory) => memory.id));
    const updated: { id: string; hash: string; vector: Float32Array }[] = [];
    stale.forEach((entry, index) => {
      const vector = vectors[index];
      if (!vector || !present.has(entry.id)) return;
      cache.set(entry.id, { hash: entry.hash, vector });
      if (cacheKind === "passage") this.passageVectorIndex.upsert(entry.id, vector);
      updated.push({ id: entry.id, hash: entry.hash, vector });
    });
    if (db?.isOpen && updated.length > 0) {
      db.together(() => {
        for (const entry of updated) {
          db.run(
            "INSERT OR REPLACE INTO memory_vectors (id, kind, hash, vector) VALUES (?, ?, ?, ?)",
            entry.id,
            cacheKind,
            entry.hash,
            packVector(entry.vector, vectorKey),
          );
        }
      });
    }
  }

  private async questionVector(
    query: string,
    pool: readonly Memory[],
    patienceMs: number | undefined,
  ): Promise<Float32Array | undefined> {
    let waits = 0;
    try {
      const stale = this.staleNotes(this.passages, pool, searchableText, "passage");
      const notes = this.embedInParts(stale, this.passages, "passage", "passage");
      // It still goes on in the background, so the next question is quick.
      notes.catch(() => undefined);
      const ask = (): Promise<Float32Array[]> => this.embedder.embed([query], "query");
      if (patienceMs !== undefined && stale.length > MOST_WAITED_FOR) {
        // Not worth waiting for: she goes by those that have their vectors by now.
        const vectors = await within(ask(), patienceMs);
        return this.passages.size > 0 ? vectors?.[0] : undefined;
      }
      waits = 1;
      this.waitingForAll += waits;
      const work = notes.then(ask);
      return (await (patienceMs === undefined ? work : within(work, patienceMs)))?.[0];
    } catch (error) {
      // Without the recall model (not allowed to fetch it) this is every question: no warning.
      if (!this.isExpected(error)) {
        console.warn("[recall] matching by meaning is unavailable:", error);
      }
      return undefined;
    } finally {
      this.waitingForAll -= waits;
    }
  }

  /** Without the model there, or while she closes, nothing is wrong: notes are found by words. */
  private isExpected(error: unknown): boolean {
    return this.closing.signal.aborted || isRecallModelNotDownloaded(error);
  }

  /**
   * True while the recall model is not on this computer and fetching it is not allowed.
   * Notes are then found by their words (lexical, trigram and entity-graph channels).
   */
  wordsOnly(): boolean {
    return this.embedder.status?.() === "not-downloaded";
  }

  private collectSeedEntities(
    query: string,
    pool: readonly Memory[],
    directHitIds: ReadonlySet<string>,
    options: RelevantOptions,
  ): string[] {
    const seeds = new Set<string>();
    const lowerQuery = query.toLowerCase();
    for (const token of meaningfulTokens(query)) {
      const norm = normalizeEntity(token);
      if (norm) seeds.add(norm);
    }

    // Match multi-word entity names already present in active (or asOf-valid) graph edges.
    const validEdges = this.store.getEdges({
      asOf: options.asOf,
      namespace: options.namespace,
      includeInvalidated: options.includeInvalidated,
      includeQuarantined: options.includeQuarantined,
      includeOutsideTainted: options.includeOutsideTainted,
    });
    for (const edge of validEdges) {
      if (edge.sourceEntity.length >= 2 && lowerQuery.includes(edge.sourceEntity)) {
        seeds.add(edge.sourceEntity);
      }
      if (edge.targetEntity.length >= 2 && lowerQuery.includes(edge.targetEntity)) {
        seeds.add(edge.targetEntity);
      }
    }

    // Seed graph expansion with subjects & values of strongly matched direct hits.
    for (const memory of pool) {
      if (!directHitIds.has(memory.id)) continue;
      if (memory.subject) seeds.add(normalizeEntity(memory.subject));
      if (memory.value) seeds.add(normalizeEntity(memory.value));
    }
    return [...seeds];
  }

  /**
   * Full 4-channel hybrid retrieval with abstention telemetry, temporal validity filtering,
   * FTS5 word + trigram scoring, and 1-to-2-hop entity-graph expansion.
   */
  async hybridSearch(query: string, options: RelevantOptions = {}): Promise<HybridRecallResult> {
    const limit = options.limit ?? 4;
    const skip = new Set<MemoryKind>(options.skipKinds ?? []);
    const activeExclusion =
      options.exclusionPolicy ?? this.exclusionPolicy ?? this.store.getExclusionPolicy();
    const refNowMs = options.nowMs ?? Date.now();
    const cooldownDays = options.proactiveCooldownDays ?? PROACTIVE_SURFACE_COOLDOWN_DAYS;
    const historyPool = this.store.allHistory(options.namespace);
    const pool = withPathCheckMemo(() => {
      const rawPool: readonly Memory[] = options.asOf
        ? this.store.queryAtTime(options.asOf, {
            namespace: options.namespace,
            includeQuarantined: options.includeQuarantined,
            includeOutsideTainted: options.includeOutsideTainted,
          })
        : this.store.all(options.namespace, {
            includeInvalidated: options.includeInvalidated,
            includeQuarantined: options.includeQuarantined,
            includeOutsideTainted: options.includeOutsideTainted,
            includeUntrusted: options.includeOutsideTainted,
            includeLocalOnly: options.includeOutsideTainted,
          });
      return rawPool.filter(
        (m) =>
          !skip.has(m.kind) &&
          m.heldForReview !== true &&
          (options.includeQuarantined === true || m.quarantined !== true) &&
          (options.includeOutsideTainted === true ||
            !isUntrustedOrLocalOnlyMemory({ ...m, quarantined: false })) &&
          (options.respectProactiveCooldown !== true ||
            !isProactiveCooldownActive(m, refNowMs, cooldownDays)) &&
          !activeExclusion?.isMemoryExcluded(m),
      );
    });
    const filteredOutCount = Math.max(0, historyPool.length - pool.length);
    const poolIds = new Set(pool.map((m) => m.id));
    const channelsUsed: string[] = ["temporal"];

    // Quick pre-check for empty or chitchat queries before incurring embedding work.
    const trimmedQuery = query.trim();
    if (
      !trimmedQuery ||
      CHITCHAT_ONLY_RE.test(trimmedQuery) ||
      meaningfulTokens(trimmedQuery).length === 0
    ) {
      return {
        results: [],
        abstained: true,
        abstentionReason: "chitchat_or_empty_query",
        channelsUsed,
        filteredOutCount,
        verifiedRecordStatus: "NO_VERIFIED_RECORD",
        statusMarker: MEMORY_STATUS_NO_VERIFIED_RECORD,
        pprTopScore: 0,
      };
    }

    // Channel 1: dense semantic embeddings (`multilingual-e5-small`).
    const queryVector = await this.questionVector(query, pool, options.patienceMs);
    // Nothing in it waits or writes a file: a path the exclusion rules look up on disk is looked
    // up once for all of it.
    return withPathCheckMemo(() =>
      this.rankPool(query, options, {
        pool,
        poolIds,
        filteredOutCount,
        channelsUsed,
        queryVector,
        limit,
        refNowMs,
      }),
    );
  }

  /**
   * The first `limit` of `ids` in the order of the notes. The index gives them in the order its
   * rows were last written: cut off there, one question would find other notes after a note was
   * used again, or after the index was made anew.
   */
  private inNoteOrder(ids: readonly string[], limit: number): string[] {
    const wanted = new Set(ids);
    const first: string[] = [];
    for (const { id } of this.store.allHistory()) {
      if (first.length >= limit) break;
      if (wanted.has(id)) first.push(id);
    }
    return first;
  }

  /** The part of `hybridSearch` after the question's own vector: scores `pool` and picks from it. */
  private rankPool(
    query: string,
    options: RelevantOptions,
    question: {
      pool: readonly Memory[];
      poolIds: ReadonlySet<string>;
      filteredOutCount: number;
      channelsUsed: string[];
      queryVector: Float32Array | undefined;
      limit: number;
      refNowMs: number;
    },
  ): HybridRecallResult {
    const { pool, poolIds, filteredOutCount, channelsUsed, queryVector, limit, refNowMs } = question;
    const semanticAvailable = queryVector !== undefined;
    if (semanticAvailable) channelsUsed.push("embeddings");

    // A model that is slow to load is waited out by abstaining (a wrong note is worse than
    // none); one that is not here at all, and may not be fetched, is not coming: recall then
    // works by words, as it does offline.
    if (!semanticAvailable && options.allowLexicalFallback !== true && !this.wordsOnly()) {
      return {
        results: [],
        abstained: true,
        abstentionReason: "embedder_unavailable",
        channelsUsed,
        filteredOutCount,
        verifiedRecordStatus: "NO_VERIFIED_RECORD",
        statusMarker: MEMORY_STATUS_NO_VERIFIED_RECORD,
        pprTopScore: 0,
      };
    }

    const poolById = new Map<string, Memory>();
    for (const m of pool) poolById.set(m.id, m);
    const largeCorpus = pool.length > 256;

    // Channel 2: SQLite FTS5 lexical (`memory_words`) + trigram (`memory_trigrams`) + BM25 overlap.
    const lexicalScores = new Map<string, number>();
    const trigramScores = new Map<string, number>();
    const queryTokens = meaningfulTokens(query);
    const trigramTerms = extractTrigramTerms(query);

    if (
      !options.asOf &&
      !options.includeInvalidated &&
      !options.includeQuarantined &&
      !options.includeOutsideTainted
    ) {
      let usedFtsFastPath = false;
      if (this.db && this.db.isOpen) {
        const enc = this.store.getEncryptedStore() ?? this.db.getEncryptedStore();
        const ftsTokens = enc
          ? queryTokens.map((t) => enc.blindToken(t)).filter(Boolean)
          : queryTokens;
        const matchExpr = ftsQuery(ftsTokens);
        if (matchExpr && this.db.hasTable("memory_words")) {
          const found = this.db
            .all<{ id: string }>("SELECT id FROM memory_words WHERE memory_words MATCH ?", matchExpr)
            .map((row) => row.id);
          usedFtsFastPath = largeCorpus;
          for (const id of this.inNoteOrder(found, largeCorpus ? MAX_WORD_HITS : Infinity)) {
            if (!poolIds.has(id)) continue;
            lexicalScores.set(id, Math.max(lexicalScores.get(id) ?? 0, 0.7));
          }
        }
        const triExpr = enc ? null : ftsTrigramQuery(trigramTerms);
        if (triExpr && this.db.hasTable("memory_trigrams")) {
          const found = this.db
            .all<{ id: string }>(
              "SELECT id FROM memory_trigrams WHERE memory_trigrams MATCH ?",
              triExpr,
            )
            .map((row) => row.id);
          for (const id of this.inNoteOrder(found, largeCorpus ? MAX_WORD_HITS : Infinity)) {
            if (!poolIds.has(id)) continue;
            const mem = poolById.get(id);
            const overlap = mem ? trigramOverlapScore(trigramTerms, searchableText(mem)) : 0.6;
            trigramScores.set(id, Math.max(0.5, overlap));
          }
        }
      }
      if (!usedFtsFastPath) {
        const wordMatches = this.store
          .scored(query, options.namespace)
          .filter((entry) => poolIds.has(entry.memory.id));
        const maxWordScore = wordMatches[0]?.score ?? 0;
        for (const entry of wordMatches) {
          const wordScore =
            maxWordScore > 0 ? Math.min(1, entry.score / Math.max(1, maxWordScore)) : 0.5;
          lexicalScores.set(
            entry.memory.id,
            Math.max(lexicalScores.get(entry.memory.id) ?? 0, wordScore),
          );
        }
      }
    } else {
      // Historical point-in-time (`asOf`) or explicit audit queries (`includeInvalidated`,
      // `includeQuarantined`, `includeOutsideTainted`): score lexical & trigram strictly over
      // the candidate pool so invalidated, quarantined, or tainted records do not need active FTS rows.
      for (const memory of pool) {
        const text = searchableText(memory);
        const memTokens = new Set(tokenize(text));
        const shared = queryTokens.filter((t) => memTokens.has(t)).length;
        if (shared > 0) {
          lexicalScores.set(memory.id, Math.min(1, shared / Math.max(1, queryTokens.length)));
        }
        const tri = trigramOverlapScore(trigramTerms, text);
        if (tri > 0) trigramScores.set(memory.id, tri);
      }
    }

    // Pre-score semantic hits via contiguous SIMD-friendly `FlatVectorIndex` (top-K on large corpora).
    const semanticScores = new Map<string, number>();
    const directSeeds = new Set<string>();
    const largeCandidateIds = new Set<string>();
    if (queryVector) {
      if (largeCorpus && this.passageVectorIndex.size > 0) {
        const topAnn = this.passageVectorIndex.topK(queryVector, 64, { allowedIds: poolIds });
        for (const hit of topAnn) {
          const sim = Math.max(0, hit.score);
          semanticScores.set(hit.id, sim);
          largeCandidateIds.add(hit.id);
          if (sim >= 0.8) directSeeds.add(hit.id);
        }
      } else {
        for (const memory of pool) {
          const stored = this.passages.get(memory.id);
          if (stored) {
            const sim = Math.max(0, dot(queryVector, stored.vector));
            semanticScores.set(memory.id, sim);
            if (sim >= 0.8) directSeeds.add(memory.id);
          }
        }
      }
    }

    // Fallback trigram matching: full pool on small stores, bounded top candidates on 5,000-note stores.
    if (!this.db || !this.db.isOpen || (this.store.getEncryptedStore() ?? this.db.getEncryptedStore())) {
      const trigramPool = largeCorpus
        ? [...new Set([...largeCandidateIds, ...lexicalScores.keys()])]
            .map((id) => poolById.get(id))
            .filter((m): m is Memory => m !== undefined)
        : pool;
      for (const memory of trigramPool) {
        if (trigramScores.has(memory.id)) continue;
        const tri = trigramOverlapScore(trigramTerms, searchableText(memory));
        if (tri > 0) trigramScores.set(memory.id, tri);
      }
    }

    for (const id of lexicalScores.keys()) {
      directSeeds.add(id);
      if (largeCorpus) largeCandidateIds.add(id);
    }
    for (const [id, tri] of trigramScores) {
      if (tri >= 0.5) {
        directSeeds.add(id);
        if (largeCorpus) largeCandidateIds.add(id);
      }
    }

    if (lexicalScores.size > 0 || trigramScores.size > 0) channelsUsed.push("fts5_lexical_trigram");

    // Channel 3: 1-to-2-hop entity-graph expansion + HippoRAG-2 Passage-Anchored Dual-Node PPR.
    const isAuditQuery =
      options.includeInvalidated === true ||
      options.includeQuarantined === true ||
      options.includeOutsideTainted === true;
    const semValuesDesc = [...semanticScores.values()].sort((a, b) => b - a);
    const topSem = semValuesDesc[0] ?? 0;
    const medianSem = semValuesDesc[Math.floor(semValuesDesc.length / 2)] ?? 0;
    const isFlatSemanticNoise =
      semanticAvailable &&
      lexicalScores.size === 0 &&
      trigramScores.size === 0 &&
      pool.length >= 3 &&
      semValuesDesc.length >= 2 &&
      topSem < 0.855 &&
      topSem - medianSem < 0.025;

    const effectiveDirectSeeds = isFlatSemanticNoise ? new Set<string>() : directSeeds;
    const seedEntities = this.collectSeedEntities(query, pool, effectiveDirectSeeds, options);
    const expansion = this.store.expandEntityGraph(seedEntities, {
      maxHops: options.maxHops ?? 2,
      asOf: options.asOf,
      namespace: options.namespace,
    });
    const graphByFact = new Map<string, { hops: 1 | 2 | 3; weight: number }>();
    for (const hit of expansion.factHits) {
      if (!poolIds.has(hit.factId)) continue;
      graphByFact.set(hit.factId, { hops: hit.hops, weight: hit.weight });
    }
    const activeEdgesForPpr = this.store.getEdges({
      asOf: options.asOf,
      namespace: options.namespace,
      includeInvalidated: false,
      includeQuarantined: false,
      includeOutsideTainted: false,
    });
    const episodesForPpr =
      options.episodes ?? (this.episodeProvider ? this.episodeProvider() : []);
    const synonymyEdgesForPpr: SynonymyEdge[] =
      this.sqliteAssociativeIndex && this.db?.isOpen
        ? this.sqliteAssociativeIndex.listSynonymyEdges()
        : [];
    const pprPool = largeCorpus
      ? [...new Set([...largeCandidateIds, ...graphByFact.keys()])]
          .map((id) => poolById.get(id))
          .filter((m): m is Memory => m !== undefined)
      : pool;
    const hasEntityGraphStructure =
      activeEdgesForPpr.length > 0 ||
      synonymyEdgesForPpr.length > 0 ||
      episodesForPpr.length > 0 ||
      pprPool.some((m) => Boolean(m.subject || m.value || m.field || m.tags.length > 0));
    let pprTopScore = 0;
    let pprContributed = false;
    // Run HippoRAG-2 dual-node PPR only when genuine entity-graph anchors exist, outside
    // audit-flag queries (where PPR excludes quarantined/tainted/invalidated records and
    // would asymmetrically evict explicitly audited hits via `best - windowSpread`), and
    // never on flat low-margin semantic noise (which must reach the abstention gate).
    if (!isAuditQuery && !isFlatSemanticNoise && hasEntityGraphStructure) {
      const passageSeedWeights = new Map<string, number>();
      for (const id of effectiveDirectSeeds) {
        const semW = semanticScores.get(id) ?? 0;
        const lexW = lexicalScores.get(id) ?? 0;
        const triW = trigramScores.get(id) ?? 0;
        const w = Math.max(semW, lexW, triW);
        if (w > 0) passageSeedWeights.set(id, w);
      }
      const ppr = runHippoRagPpr(query, pprPool, activeEdgesForPpr, episodesForPpr, {
        extraSeedEntities: seedEntities,
        passageSeedWeights,
        synonymyEdges: synonymyEdgesForPpr,
        limit: Math.max(limit * 3, 12),
        ...(options.pprVerifiedFloor !== undefined
          ? { verifiedFloor: options.pprVerifiedFloor }
          : {}),
      });
      pprTopScore = ppr.topScore;
      if (ppr.seedEntities.length > 0) {
        for (const pprHit of ppr.hits) {
          if (
            pprHit.sourceType !== "memory" ||
            !poolIds.has(pprHit.sourceId) ||
            pprHit.anchoredEntities.length === 0
          ) {
            continue;
          }
          const prev = graphByFact.get(pprHit.sourceId);
          const pprWeight = Number((0.45 + 0.55 * pprHit.normalizedScore).toFixed(4));
          if (!prev || pprWeight > prev.weight) {
            graphByFact.set(pprHit.sourceId, { hops: pprHit.hops, weight: pprWeight });
            pprContributed = true;
          }
        }
      }
    }
    if (graphByFact.size > 0) channelsUsed.push("entity_graph");
    if (pprContributed) channelsUsed.push("hipporag2_ppr");

    // Fuse all 4 channels (bounded to active candidate subgraph on large 5,000-note corpora).
    const scoringPool = largeCorpus
      ? [...new Set([...largeCandidateIds, ...graphByFact.keys()])]
          .map((id) => poolById.get(id))
          .filter((m): m is Memory => m !== undefined)
      : pool;
    const scored: Recalled[] = [];
    for (const memory of scoringPool) {
      const sem = semanticScores.get(memory.id) ?? 0;
      const lex = lexicalScores.get(memory.id) ?? 0;
      const tri = trigramScores.get(memory.id) ?? 0;
      const graphHit = graphByFact.get(memory.id);
      const graphNorm = graphHit ? graphHit.weight : 0;
      const temp = temporalValidityRank(memory, options.asOf, refNowMs);

      let total: number;
      if (semanticAvailable) {
        if (!this.passages.has(memory.id)) continue;
        // Preserve exact semantic scale while folding in lexical, trigram, 1-2 hop graph, and temporal rank.
        const lexBonus = lex > 0 ? SHARED_WORD_BONUS : 0;
        const triBonus = tri > 0 ? TRIGRAM_BONUS * tri : 0;
        const graphBonus = graphNorm > 0 ? GRAPH_BONUS * graphNorm : 0;
        // When a 1-to-2-hop entity-graph neighbor is reached via a verified bi-temporal edge
        // from an explicit entity in the query, promote genuine graph neighbors even when
        // their surface wording shares no words with the prompt.
        const graphFloor = graphHit
          ? Math.max(
              sem + lexBonus + triBonus + graphBonus,
              (options.minScore ?? MIN_SCORE) + 0.02 * graphNorm,
            )
          : sem + lexBonus + triBonus + graphBonus;
        total = Number((graphFloor + temp).toFixed(5));
      } else {
        // Offline hybrid score combining FTS5 lexical + trigram + entity-graph + temporal validity.
        const combined = 0.52 * lex + 0.28 * tri + 0.35 * graphNorm + temp;
        if (lex === 0 && tri === 0 && graphNorm === 0) continue;
        total = Number(combined.toFixed(5));
      }

      scored.push({
        memory,
        score: total,
        channels: {
          semantic: Number(sem.toFixed(5)),
          lexical: Number(lex.toFixed(5)),
          trigram: Number(tri.toFixed(5)),
          graph: Number(graphNorm.toFixed(5)),
          temporal: temp,
        },
        graphHops: graphHit ? graphHit.hops : 0,
      });
    }

    scored.sort((a, b) => b.score - a.score);

    const abstention = evaluateAbstentionGate({
      query,
      candidates: scored,
      totalCorpusSize: pool.length,
      semanticAvailable,
      minScore: options.minScore,
    });
    if (abstention.abstain) {
      return {
        results: [],
        abstained: true,
        abstentionReason: abstention.reason,
        channelsUsed,
        filteredOutCount,
        verifiedRecordStatus: "NO_VERIFIED_RECORD",
        statusMarker: MEMORY_STATUS_NO_VERIFIED_RECORD,
        pprTopScore,
      };
    }

    const minScore = options.minScore ?? (semanticAvailable ? MIN_SCORE : OFFLINE_HYBRID_MIN_SCORE);
    const passing = scored.filter((entry) => entry.score >= minScore);
    const best = passing[0]?.score ?? 0;
    const windowSpread = semanticAvailable ? NEAR_BEST : 0.25;
    const initialResults = passing
      .filter((entry) => entry.score >= best - windowSpread || (entry.graphHops ?? 0) > 0)
      .slice(0, limit);

    // Phase v7.1 Bounded MemR3 evidence-gap controller (max 1 targeted secondary hop, 0 LLM calls).
    const memR3 = runMemR3Controller({
      query,
      initialHits: initialResults,
      synonymyEdges: synonymyEdgesForPpr,
      limit,
      minVerifiedScore: minScore,
      expandSecondaryHop: ({ bridgeEntities, excludeIds, limit: hopLimit }) => {
        const hopExp = this.store.expandEntityGraph(bridgeEntities, {
          maxHops: 2,
          asOf: options.asOf,
          namespace: options.namespace,
        });
        const secondary: Recalled[] = [];
        const seenSec = new Set<string>(excludeIds);
        for (const fHit of hopExp.factHits) {
          if (seenSec.has(fHit.factId) || !poolIds.has(fHit.factId)) continue;
          const mem = poolById.get(fHit.factId);
          if (!mem) continue;
          seenSec.add(mem.id);
          const temp = temporalValidityRank(mem, options.asOf, refNowMs);
          secondary.push({
            memory: mem,
            score: Number((minScore + 0.025 * fHit.weight + temp).toFixed(5)),
            channels: {
              semantic: Number((semanticScores.get(mem.id) ?? 0).toFixed(5)),
              lexical: Number((lexicalScores.get(mem.id) ?? 0).toFixed(5)),
              trigram: Number((trigramScores.get(mem.id) ?? 0).toFixed(5)),
              graph: Number(fHit.weight.toFixed(5)),
              temporal: temp,
            },
            graphHops: fHit.hops,
          });
        }
        // Also bridge via direct bridge-entity mention inside active facts (e.g. "Starlight Forge" -> "Bevy" -> "Rust")
        if (secondary.length < hopLimit && !largeCorpus) {
          for (const mem of pool) {
            if (seenSec.has(mem.id)) continue;
            const low = mem.text.toLowerCase();
            if (bridgeEntities.some((ent) => ent.length >= 3 && low.includes(ent))) {
              seenSec.add(mem.id);
              const temp = temporalValidityRank(mem, options.asOf, refNowMs);
              secondary.push({
                memory: mem,
                score: Number((minScore + 0.015 + temp).toFixed(5)),
                channels: {
                  semantic: Number((semanticScores.get(mem.id) ?? 0).toFixed(5)),
                  lexical: 0.5,
                  trigram: 0,
                  graph: 0.65,
                  temporal: temp,
                },
                graphHops: 2,
              });
              if (secondary.length >= hopLimit) break;
            }
          }
        }
        return secondary.slice(0, hopLimit);
      },
    });
    if (memR3.secondaryHopExecuted) channelsUsed.push("memr3_secondary_hop");

    let results = memR3.hits;
    let cmiFilteredOutCount = 0;
    if (this.cmiGate && !isAuditQuery && results.length > 0) {
      const trustedAnchors: CmiCandidateInput[] = this.store
        .all()
        .filter((m) => isActiveMemory(m))
        .map((m) => CausalMemoryInterventionGate.memoryToCmiCandidate(m));
      const cmiRes = this.cmiGate.filterCandidates(
        results,
        (entry) => CausalMemoryInterventionGate.memoryToCmiCandidate(entry.memory, entry.score),
        {
          query,
          trustedAnchors,
          nowMs: refNowMs,
        },
      );
      cmiFilteredOutCount = cmiRes.rejected.length;
      if (cmiFilteredOutCount > 0) {
        channelsUsed.push("selective_cmi_gate");
      }
      results = [...cmiRes.accepted];
    }
    const abstained = results.length === 0;
    return {
      results,
      abstained,
      abstentionReason: abstained
        ? cmiFilteredOutCount > 0
          ? "cmi_rejected_all_candidates"
          : "below_confidence_threshold"
        : null,
      channelsUsed,
      filteredOutCount: filteredOutCount + cmiFilteredOutCount,
      verifiedRecordStatus: abstained ? "NO_VERIFIED_RECORD" : memR3.verifiedRecordStatus,
      statusMarker: abstained ? MEMORY_STATUS_NO_VERIFIED_RECORD : memR3.statusMarker,
      pprTopScore,
      memR3SecondaryHopUsed: memR3.secondaryHopExecuted,
      memR3BridgeEntities: memR3.bridgeEntitiesUsed,
      ...(cmiFilteredOutCount > 0 ? { cmiFilteredOutCount } : {}),
    };
  }

  /**
   * The memories most relevant to `query`, best first. Empty when nothing clears the
   * abstention gate, and also when the meaning model is not ready in time (unless
   * `allowLexicalFallback: true`): a wrong note is worse than none.
   */
  async relevant(query: string, options: RelevantOptions = {}): Promise<Recalled[]> {
    const out = await this.hybridSearch(query, options);
    return out.results;
  }

  /**
   * Proactive recall helper (`S-5`): enforces the 7-day cooldown on proactive surfacing of the
   * same memory and optionally marks returned memories as proactively surfaced.
   */
  async recallProactive(
    query: string,
    options: RelevantOptions & { markSurfaced?: boolean } = {},
  ): Promise<Recalled[]> {
    const refNowMs = options.nowMs ?? Date.now();
    const results = await this.relevant(query, {
      ...options,
      respectProactiveCooldown: true,
      nowMs: refNowMs,
    });
    if (options.markSurfaced === true && results.length > 0) {
      await this.store.markProactivelySurfaced(
        results.map((r) => r.memory.id),
        new Date(refNowMs).toISOString(),
      );
    }
    return results;
  }

  /**
   * Unified cross-source search combining `MemoryStore` 4-channel hybrid recall,
   * `VaultRagIndex` excerpts, and `MemoryConnectorManager` records under `ExclusionPolicy`.
   */
  async unifiedSearch(
    query: string,
    options: RelevantOptions & {
      vaultRag?: VaultRagIndex;
      connectorManager?: MemoryConnectorManager;
    } = {},
  ): Promise<UnifiedSearchResult> {
    const activeExclusion =
      options.exclusionPolicy ?? this.exclusionPolicy ?? this.store.getExclusionPolicy() ?? undefined;
    const limit = options.limit ?? 5;
    const hybrid = await this.hybridSearch(query, {
      ...options,
      exclusionPolicy: activeExclusion,
      allowLexicalFallback: options.allowLexicalFallback ?? true,
    });
    const vault = options.vaultRag ?? this.vaultRag;
    const vaultHits = vault ? await vault.search(query, limit, activeExclusion) : [];
    const manager = options.connectorManager ?? this.connectorManager;
    const connectorHits = manager ? manager.search(query, limit, activeExclusion) : [];
    const hasAnyHits = hybrid.results.length > 0 || vaultHits.length > 0 || connectorHits.length > 0;
    return {
      memories: hybrid.results,
      vaultHits,
      connectorHits,
      abstained: !hasAnyHits && hybrid.abstained,
      abstentionReason: hasAnyHits ? null : hybrid.abstentionReason,
    };
  }

  /**
   * Top-K active same-kind notes ranked by semantic similarity (`multilingual-e5-small`),
   * with fast lexical/token fallback when embeddings are unavailable. Used by Phase v7.1
   * Target-Free Semantic Supersession when `remember` omits or mangles `replaces`.
   */
  async closestTopK(
    text: string,
    kinds: readonly MemoryKind[],
    limit = 3,
  ): Promise<Recalled[]> {
    const k = Math.max(1, Math.min(16, Math.trunc(limit)));
    const activeExclusion = this.exclusionPolicy ?? this.store.getExclusionPolicy();
    const candidates = this.store
      .all()
      .filter(
        (memory) =>
          kinds.includes(memory.kind) &&
          !isHeldForReview(memory) &&
          !activeExclusion?.isMemoryExcluded(memory),
      );
    if (candidates.length === 0) return [];
    // He asked her to remember something, and waits for it.
    this.waitingForAll += 1;
    try {
      const notes = this.refresh(
        this.statements,
        this.store.all(),
        (memory) => memory.text,
        "query",
        "statement",
      );
      const work = notes.then(() => this.embedder.embed([text], "query"));
      const vector = (await within(work, CLOSEST_PATIENCE_MS))?.[0];
      if (vector) {
        const ranked: Recalled[] = [];
        for (const memory of candidates) {
          const stored = this.statements.get(memory.id);
          if (!stored) continue;
          ranked.push({ memory, score: dot(vector, stored.vector) });
        }
        if (ranked.length > 0) {
          ranked.sort((a, b) => b.score - a.score);
          return ranked.slice(0, k);
        }
      }
    } catch (error) {
      if (!this.isExpected(error)) {
        console.warn("[recall] could not rank top-K notes by meaning:", error);
      }
    } finally {
      this.waitingForAll -= 1;
    }
    const queryTokens = new Set(tokenize(text));
    const lexicalRanked: Recalled[] = candidates
      .map((memory) => {
        const memTokens = tokenize(memory.text);
        const shared = memTokens.filter((t) => queryTokens.has(t)).length;
        const denom = Math.max(1, Math.min(queryTokens.size, memTokens.length));
        return { memory, score: shared / denom };
      })
      .filter((entry) => entry.score > 0)
      .sort((a, b) => b.score - a.score);
    return lexicalRanked.slice(0, k);
  }

  /**
   * The existing note of this kind that says most nearly the same thing as `text`, with
   * how close it is. Used to add to a note that exists instead of starting a second one.
   * Returns null when there is none or the meaning model cannot be used.
   */
  async closest(text: string, kinds: readonly MemoryKind[]): Promise<Recalled | null> {
    const activeExclusion = this.exclusionPolicy ?? this.store.getExclusionPolicy();
    const candidates = this.store
      .all()
      .filter(
        (memory) =>
          kinds.includes(memory.kind) &&
          !isHeldForReview(memory) &&
          !activeExclusion?.isMemoryExcluded(memory),
      );
    if (candidates.length === 0) return null;
    try {
      // Both sides are embedded the same way here: this compares two statements with
      // each other, where `relevant` matches a question to things that answer it.
      await this.refresh(
        this.statements,
        this.store.all(),
        (memory) => memory.text,
        "query",
        "statement",
      );
      const [vector] = await this.embedder.embed([text], "query");
      if (!vector) return null;
      let best: Recalled | null = null;
      for (const memory of candidates) {
        const stored = this.statements.get(memory.id);
        if (!stored) continue;
        const score = dot(vector, stored.vector);
        if (!best || score > best.score) best = { memory, score };
      }
      return best;
    } catch (error) {
      if (!this.isExpected(error)) {
        console.warn("[recall] could not compare notes by meaning:", error);
      }
      return null;
    }
  }
}

/** A topic can hold a dozen points; this many of the newest are enough to pick it up again. */
const POINTS_SHOWN = 6;

/**
 * The lines of `candidates` that say something not already said in `existing` or earlier
 * in `candidates`. Used so a topic's points do not fill up with one point in five wordings.
 * When the meaning model cannot be used, everything is treated as new.
 */
export async function onlyNew(
  embedder: Embedder,
  candidates: readonly string[],
  existing: readonly string[],
  sameAbove: number,
): Promise<string[]> {
  if (candidates.length === 0) return [];
  let vectors: Float32Array[];
  try {
    vectors = await embedder.embed([...existing, ...candidates], "query");
  } catch {
    return [...candidates];
  }
  const kept: Float32Array[] = vectors.slice(0, existing.length);
  const fresh: string[] = [];
  candidates.forEach((candidate, index) => {
    const vector = vectors[existing.length + index];
    if (!vector || kept.some((other) => dot(vector, other) >= sameAbove)) return;
    kept.push(vector);
    fresh.push(candidate);
  });
  return fresh;
}

/**
 * Leaves out notes a newer note has overtaken (see `memory/noteSuccession.ts`) from an answer
 * about how things are now. A question about someone's past keeps them. Notes that stay although
 * a newer one bears on them carry their age, so an old home never reads as the present one.
 */
export function filterSupersededMemories<T extends { memory: Memory }>(
  hits: readonly T[],
  allMemories: readonly Memory[],
  query: string,
  userAddress?: string,
  /** Whether the past is asked about, when `query` itself does not tell. */
  past: boolean = isHistoricalMemoryQuery(query),
): (T & { age?: NoteAge })[] {
  if (hits.length === 0) return [];
  const order = new Map(allMemories.map((memory, index) => [memory.id, index]));
  const { replacedBy, ages } = noteSuccession(
    hits.map((hit) => hit.memory),
    allMemories,
    order,
    userAddress,
  );
  return hits
    .filter((hit) => past || !replacedBy.has(hit.memory.id))
    .map((hit) => {
      const age = ages.get(hit.memory.id);
      return age ? { ...hit, age } : hit;
    });
}

const ASKS_FOR_A_HOME =
  /\b(?:liv(?:e[ds]?|ing)|based|resid\w+|add?ress(?:es)?|homes?|houses?|flats?|apartments?|streets?|cit(?:y|ies)|towns?|countr(?:y|ies)|(?:zip|post(?:al)?)\s*codes?|moved?|originally|past|life)\b|[住家搬昔]|地址|引っ越|过去|過去/iu;
const OVERTAKEN_NOTES_SHOWN = 3;
const WHOSE_FIRST: readonly WhoseNote[] = ["asked for", "his own", "someone else's"];

/**
 * The notes a newer one has overtaken that a question about someone's past asks for. Her
 * standing notes leave them out and a search may miss them, since "my old address" has no word
 * of "Captain lives in Oslo". Old homes answer a question about a home; any other note has to
 * share a word with the question, itself or in the note that overtook it. When the question
 * tells whose past it means, notes about others are left out: "my old address" is his own.
 */
export function overtakenNotesFor(
  query: string,
  allMemories: readonly Memory[],
  options: {
    userAddress?: string;
    exclusionPolicy?: ExclusionPolicy | null;
    skip?: (memory: Memory) => boolean;
    /** What he said before this, which "And before that?" asks on about. */
    saidBefore?: string | undefined;
    /** Whether the past is asked about, when `query` itself does not tell. */
    past?: boolean;
  } = {},
): Recalled[] {
  if (!(options.past ?? isHistoricalMemoryQuery(query))) return [];
  const { userAddress, exclusionPolicy, skip, saidBefore } = options;
  const inFull = saidBefore && asksOnAboutPast(query) ? `${saidBefore}\n${query}` : query;
  // "Where did Jo use to live?" asks about no "use" of anything.
  const question = inFull.replace(/\bused?\s+to\b/gi, " ");
  const order = new Map(allMemories.map((memory, index) => [memory.id, index]));
  const { replacedBy, ages } = noteSuccession(allMemories, allMemories, order, userAddress, true);
  if (replacedBy.size === 0) return [];
  const textOf = (id: string): string => allMemories[order.get(id) ?? -1]?.text ?? "";
  const addressTerms = ["Captain", ...(userAddress ? [userAddress] : [])];
  // "My" and "I" are written as marks ("_poss"), which name no subject.
  const asked = [...contentWords(question, addressTerms)].filter((word) => !word.startsWith("_"));
  const asksForHome = ASKS_FOR_A_HOME.test(question);
  const userNames = namesOfUser(allMemories, userAddress);
  const found = allMemories.flatMap((memory) => {
    const newerId = replacedBy.get(memory.id);
    const age = ages.get(memory.id);
    if (newerId === undefined || !age || skip?.(memory)) return [];
    if (!isCleanAutoSurfaceMemory(memory) || exclusionPolicy?.isMemoryExcluded(memory)) return [];
    const told = contentWords(`${memory.text}\n${textOf(newerId)}`, addressTerms);
    const shared = asked.filter((word) => told.has(word)).length;
    if (shared === 0 && !(asksForHome && age.outdated === "home")) return [];
    const whose = whoseNote(memory.text, question, userNames);
    return [{ whose, hit: { memory, score: shared / Math.max(1, asked.length), age } }];
  });
  const isTold =
    asksAboutUser(question, userNames) || found.some(({ whose }) => whose === "asked for");
  // "Where did Anna live before Dublin?": the note that holds most of it comes first.
  return found
    .filter(({ whose }) => !isTold || whose !== "someone else's")
    .sort(
      (a, b) =>
        WHOSE_FIRST.indexOf(a.whose) - WHOSE_FIRST.indexOf(b.whose) ||
        b.hit.score - a.hit.score ||
        b.hit.memory.updatedAt.localeCompare(a.hit.memory.updatedAt),
    )
    .slice(0, OVERTAKEN_NOTES_SHOWN)
    .map(({ hit }) => hit);
}

/** Writes recalled memories as the short block put after the user's message with out-of-band 6-class badges. */
export function describeRecalled(recalled: readonly Recalled[], userAddress?: string): string {
  const forUser = replaceInternalCaptain("for Captain", userAddress);
  return recalled
    .map(({ memory, age }) => {
      const points = memory.points.slice(-POINTS_SHOWN).join("; ");
      const badge = deriveProvenanceEnvelope(memory).badge;
      switch (memory.kind) {
        case "topic":
          return `- You two have talked about "${memory.text}" before. Key points: ${points || "(none noted)"} ${badge}`;
        case "skill":
          return `- You have done "${memory.text}" ${forUser} ${memory.hits} time${memory.hits === 1 ? "" : "s"}. What worked: ${points || "(no steps noted)"} ${badge}`;
        default:
          return `- [${memory.id}] (${memory.kind}, ${provenanceMark(inferProvenanceClass(memory))}) ${memory.text}${age ? ` ${describeNoteAge(age)}` : ""} ${badge}`;
      }
    })
    .join("\n");
}

/**
 * After the notes to a plain question. It said "Saved note already answers this": to a question none
 * of them answered, she replied from notes that had only a word in common with it.
 */
export const ANSWER_FROM_NOTES =
  "(If a saved note above answers this, reply directly from it without running commands.)";

const PURE_FACT_QUESTION_RE = /(?:\?\s*$|^\s*(?:which|what|who|where|how|do you remember)\b)/i;
const ACTION_VERB_IN_QUESTION_RE =
  /\b(?:run|execute|install|delete|remove|open|start|restart|stop|make|create|convert|change|update|set)\b/i;

/** Formats auto-recalled notes and adds a concise direct-answer hint for pure fact/project lookups. */
export function describeRecalledForTurn(
  recalled: readonly Recalled[],
  userQuery: string,
  userAddress?: string,
): string {
  const described = describeRecalled(recalled, userAddress);
  const isPureFactQuestion =
    PURE_FACT_QUESTION_RE.test(userQuery) &&
    !ACTION_VERB_IN_QUESTION_RE.test(userQuery) &&
    recalled.length > 0 &&
    recalled.every(
      (h) =>
        (h.memory.kind === "fact" || h.memory.kind === "project") && h.age?.outdated === undefined,
    );
  return isPureFactQuestion
    ? `${described}\n${ANSWER_FROM_NOTES}`
    : described;
}

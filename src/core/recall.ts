import { createHash } from "node:crypto";
import { replaceInternalCaptain } from "./characterLayer.ts";
import { provenanceMark } from "./memoryProvenance.ts";
import type { Embedder } from "./embedder.ts";
import type { EncryptedStore } from "./encryptedStore.ts";
import type { EpisodeRecord } from "./episodic.ts";
import type { ExclusionPolicy } from "./exclusionPolicy.ts";
import { MEMORY_STATUS_NO_VERIFIED_RECORD, runHippoRagPpr } from "./hippoRagPpr.ts";
import type { MemoryConnectorManager, MemoryConnectorRecord } from "./memoryConnectors/index.ts";
import {
  ACT_R_DECAY_LAMBDA,
  computeActrActivation,
  inferProvenanceClass,
  isActiveMemory,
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
import { keyedDigest } from "./sealedColumns.ts";
import { ftsQuery, ftsTrigramQuery, packVector, unpackVector, type HerStore } from "./store.ts";
import type { VaultRagIndex, VaultSearchHit } from "./vaultRag.ts";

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
 * `EncryptedStore` it is a keyed digest: a plain SHA-1 of the note, kept beside it on disk,
 * would let anyone holding the file confirm a guess at what the note says.
 */
function hashOf(text: string, enc: EncryptedStore | null): string {
  return enc
    ? keyedDigest(enc, "memory-vector", text)
    : createHash("sha1").update(text).digest("hex");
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

/** `RecallModelNotDownloadedError`, told by name so this file need not load the model library. */
function isRecallModelNotDownloaded(error: unknown): boolean {
  return error instanceof Error && error.name === "RecallModelNotDownloadedError";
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
  /** Each memory's whole text as something to be found. Kept until the text changes. */
  private readonly passages = new Map<string, Stored>();
  /** Each memory's first line as a statement, for telling whether two notes say the same thing. */
  private readonly statements = new Map<string, Stored>();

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
    }
    const db = this.db && this.db.isOpen ? this.db : null;
    if (!db) return;
    const hasTrigrams = db.hasTable("memory_trigrams");
    db.together(() => {
      for (const id of ids) {
        db.run("DELETE FROM memory_vectors WHERE id = ?", id);
        db.run("DELETE FROM memory_words WHERE id = ?", id);
        if (hasTrigrams) db.run("DELETE FROM memory_trigrams WHERE id = ?", id);
      }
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
        if (vector) cache.set(row.id, { hash: row.hash, vector });
      }
    }

    const stale: { id: string; text: string; hash: string; active: boolean }[] = [];
    for (const memory of memories) {
      const text = textOf(memory);
      const hash = hashOf(text, vectorKey);
      if (cache.get(memory.id)?.hash !== hash) {
        stale.push({ id: memory.id, text, hash, active: isActiveMemory(memory) });
      }
    }

    const activePresent = new Set(this.store.all().map((memory) => memory.id));
    const allPresent = new Set(this.store.allHistory().map((memory) => memory.id));
    for (const id of [...cache.keys()]) if (!allPresent.has(id)) cache.delete(id);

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
            for (const id of new Set([...vectorOrphans, ...ftsWordOrphans])) {
              db.run("DELETE FROM memory_words WHERE id = ?", id);
            }
            if (hasTrigrams) {
              for (const id of new Set([...vectorOrphans, ...ftsTriOrphans])) {
                db.run("DELETE FROM memory_trigrams WHERE id = ?", id);
              }
            }
          }
        });
        db.settle();
      }
      if (stale.length > 0 && cacheKind === "passage") {
        const enc = this.store.getEncryptedStore() ?? db.getEncryptedStore();
        db.together(() => {
          for (const entry of stale) {
            db.run("DELETE FROM memory_words WHERE id = ?", entry.id);
            if (hasTrigrams) db.run("DELETE FROM memory_trigrams WHERE id = ?", entry.id);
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
      }
    }

    if (stale.length === 0) return;
    const vectors = await this.embedder.embed(
      stale.map((entry) => entry.text),
      kind,
    );
    const updated: { id: string; hash: string; vector: Float32Array }[] = [];
    stale.forEach((entry, index) => {
      const vector = vectors[index];
      if (!vector) return;
      cache.set(entry.id, { hash: entry.hash, vector });
      updated.push({ id: entry.id, hash: entry.hash, vector });
    });
    if (db && db.isOpen && updated.length > 0) {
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
    const work = (async (): Promise<Float32Array | undefined> => {
      await this.refresh(this.passages, pool, searchableText, "passage", "passage");
      return (await this.embedder.embed([query], "query"))[0];
    })();
    try {
      if (patienceMs === undefined) return await work;
      // Still finishes in the background when it loses the race, so the next question is quick.
      work.catch(() => undefined);
      let timer: NodeJS.Timeout | undefined;
      const tooSlow = new Promise<undefined>((resolve) => {
        timer = setTimeout(() => resolve(undefined), patienceMs);
      });
      return await Promise.race([work, tooSlow]).finally(() => clearTimeout(timer));
    } catch (error) {
      // Without the recall model (not allowed to fetch it) this is every question: no warning.
      if (!isRecallModelNotDownloaded(error)) {
        console.warn("[recall] matching by meaning is unavailable:", error);
      }
      return undefined;
    }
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
    const historyPool = this.store.allHistory(options.namespace);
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
    const refNowMs = options.nowMs ?? Date.now();
    const cooldownDays = options.proactiveCooldownDays ?? PROACTIVE_SURFACE_COOLDOWN_DAYS;
    const pool = rawPool.filter(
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
      const wordMatches = this.store
        .scored(query, options.namespace)
        .filter((entry) => poolIds.has(entry.memory.id));
      const maxWordScore = wordMatches[0]?.score ?? 0;
      for (const entry of wordMatches) {
        lexicalScores.set(
          entry.memory.id,
          maxWordScore > 0 ? Math.min(1, entry.score / Math.max(1, maxWordScore)) : 0.5,
        );
      }

      if (this.db && this.db.isOpen) {
        const enc = this.store.getEncryptedStore() ?? this.db.getEncryptedStore();
        const ftsTokens = enc
          ? queryTokens.map((t) => enc.blindToken(t)).filter(Boolean)
          : queryTokens;
        const matchExpr = ftsQuery(ftsTokens);
        if (matchExpr && this.db.hasTable("memory_words")) {
          const rows = this.db.all<{ id: string }>(
            "SELECT id FROM memory_words WHERE memory_words MATCH ?",
            matchExpr,
          );
          for (const row of rows) {
            if (!poolIds.has(row.id)) continue;
            lexicalScores.set(row.id, Math.max(lexicalScores.get(row.id) ?? 0, 0.7));
          }
        }
        const triExpr = enc ? null : ftsTrigramQuery(trigramTerms);
        if (triExpr && this.db.hasTable("memory_trigrams")) {
          const rows = this.db.all<{ id: string }>(
            "SELECT id FROM memory_trigrams WHERE memory_trigrams MATCH ?",
            triExpr,
          );
          for (const row of rows) {
            if (!poolIds.has(row.id)) continue;
            const mem = pool.find((m) => m.id === row.id);
            const overlap = mem ? trigramOverlapScore(trigramTerms, searchableText(mem)) : 0.6;
            trigramScores.set(row.id, Math.max(0.5, overlap));
          }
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

    // Fallback trigram matching in memory when no SQLite DB is attached or DB is encrypted.
    if (!this.db || !this.db.isOpen || (this.store.getEncryptedStore() ?? this.db.getEncryptedStore())) {
      for (const memory of pool) {
        if (trigramScores.has(memory.id)) continue;
        const tri = trigramOverlapScore(trigramTerms, searchableText(memory));
        if (tri > 0) trigramScores.set(memory.id, tri);
      }
    }

    if (lexicalScores.size > 0 || trigramScores.size > 0) channelsUsed.push("fts5_lexical_trigram");

    // Pre-score semantic hits to seed 1-to-2-hop entity-graph expansion.
    const semanticScores = new Map<string, number>();
    const directSeeds = new Set<string>();
    for (const memory of pool) {
      if (queryVector) {
        const stored = this.passages.get(memory.id);
        if (stored) {
          const sim = Math.max(0, dot(queryVector, stored.vector));
          semanticScores.set(memory.id, sim);
          if (sim >= 0.8) directSeeds.add(memory.id);
        }
      }
      if ((lexicalScores.get(memory.id) ?? 0) > 0 || (trigramScores.get(memory.id) ?? 0) >= 0.5) {
        directSeeds.add(memory.id);
      }
    }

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
    const hasEntityGraphStructure =
      activeEdgesForPpr.length > 0 ||
      episodesForPpr.length > 0 ||
      pool.some((m) => Boolean(m.subject || m.value || m.field || m.tags.length > 0));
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
      const ppr = runHippoRagPpr(query, pool, activeEdgesForPpr, episodesForPpr, {
        extraSeedEntities: seedEntities,
        passageSeedWeights,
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

    // Fuse all 4 channels.
    const scored: Recalled[] = [];
    for (const memory of pool) {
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
    const results = passing
      .filter((entry) => entry.score >= best - windowSpread || (entry.graphHops ?? 0) > 0)
      .slice(0, limit);

    const abstained = results.length === 0;
    return {
      results,
      abstained,
      abstentionReason: abstained ? "below_confidence_threshold" : null,
      channelsUsed,
      filteredOutCount,
      verifiedRecordStatus: abstained ? "NO_VERIFIED_RECORD" : "VERIFIED_RECORD",
      statusMarker: abstained ? MEMORY_STATUS_NO_VERIFIED_RECORD : null,
      pprTopScore,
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
      if (!isRecallModelNotDownloaded(error)) {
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

const HISTORICAL_MEMORY_QUERY_RE =
  /\b(?:before\b|previously|formerly|used\s+to|earlier\b|prior\b|was\s+i\b|did\s+i\b|back\s+in\b|in\s+(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\s+20\d\d)\b|以前|前に|之前/i;

const SUPERSEDE_TRANSITION_PATTERNS: readonly RegExp[] = [
  /\b(?:switched|moved|relocated|upgraded|migrated|changed)\b[^.!?\n]{0,60}\bfrom\s+([a-z0-9][a-z0-9 ._-]{1,30}?)\s+to\s+([a-z0-9][a-z0-9 ._-]{1,30}?)(?:[.!,;\n]|$)/i,
  /\breplaced\s+(?:the\s+|my\s+|old\s+)?([a-z0-9][a-z0-9 ._-]{1,30}?)\s+with\s+([a-z0-9][a-z0-9 ._-]{1,30}?)(?:[.!,;\n]|$)/i,
];

const SUPERSEDE_STOPWORDS = new Set([
  "captain",
  "owner",
  "user",
  "from",
  "with",
  "into",
  "that",
  "this",
  "main",
  "switched",
  "moved",
  "relocated",
  "upgraded",
  "migrated",
  "changed",
  "replaced",
  "runs",
  "uses",
  "lives",
]);

function escapeRegExpTerm(raw: string): string {
  return raw.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function extractSupersedeTransition(text: string): { from: string; to: string } | null {
  for (const re of SUPERSEDE_TRANSITION_PATTERNS) {
    const m = re.exec(text);
    const from = m?.[1]?.trim().toLowerCase() ?? "";
    const to = m?.[2]?.trim().toLowerCase() ?? "";
    if (from.length >= 2 && to.length >= 2 && from !== to) {
      return { from, to };
    }
  }
  return null;
}

/**
 * Filters out older facts explicitly superseded by a newer active clean transition fact
 * (e.g. `"switched the main workstation from Ubuntu to Arch Linux"` superseding
 * `"main workstation runs Ubuntu 22.04"`) for current-state queries while preserving full
 * historical notes whenever the user asks about the past (`before`, `in January 2026`, etc.).
 */
export function filterSupersededMemories<T extends { memory: Memory }>(
  hits: readonly T[],
  allMemories: readonly Memory[],
  query: string,
): T[] {
  if (hits.length === 0 || HISTORICAL_MEMORY_QUERY_RE.test(query)) return [...hits];

  const orderById = new Map<string, number>();
  allMemories.forEach((m, idx) => orderById.set(m.id, idx));

  const transitions: {
    memory: Memory;
    updatedMs: number;
    order: number;
    fromRe: RegExp;
    toRe: RegExp;
    domainTokens: Set<string>;
  }[] = [];

  for (const mem of allMemories) {
    if (
      !isActiveMemory(mem) ||
      mem.quarantined === true ||
      isUntrustedOrLocalOnlyMemory({ ...mem, quarantined: false })
    ) {
      continue;
    }
    const tr = extractSupersedeTransition(mem.text);
    if (!tr) continue;
    const updatedMs = Date.parse(mem.updatedAt);
    const domainTokens = new Set(
      meaningfulTokens(mem.text)
        .map((t) => t.toLowerCase())
        .filter((t) => t.length >= 3 && !SUPERSEDE_STOPWORDS.has(t)),
    );
    transitions.push({
      memory: mem,
      updatedMs: Number.isFinite(updatedMs) ? updatedMs : 0,
      order: orderById.get(mem.id) ?? -1,
      fromRe: new RegExp(`\\b${escapeRegExpTerm(tr.from)}\\b`, "i"),
      toRe: new RegExp(`\\b${escapeRegExpTerm(tr.to)}\\b`, "i"),
      domainTokens,
    });
  }

  if (transitions.length === 0) return [...hits];

  return hits.filter((entry) => {
    const cand = entry.memory;
    if ((cand.kind as string) === "owner_rule") return true;
    const candMs = Date.parse(cand.updatedAt);
    const candTime = Number.isFinite(candMs) ? candMs : 0;
    const candOrder = orderById.get(cand.id) ?? -1;
    const candTokens = meaningfulTokens(cand.text)
      .map((t) => t.toLowerCase())
      .filter((t) => t.length >= 3 && !SUPERSEDE_STOPWORDS.has(t));

    for (const tr of transitions) {
      if (tr.memory.id === cand.id) continue;
      const newer =
        tr.updatedMs > candTime ||
        (tr.updatedMs === candTime &&
          (tr.order > candOrder || extractSupersedeTransition(cand.text) === null));
      if (!newer) continue;
      if (!tr.fromRe.test(cand.text) || tr.toRe.test(cand.text)) continue;
      const sharesDomain = candTokens.some((tok) => tr.domainTokens.has(tok));
      if (sharesDomain) return false;
    }
    return true;
  });
}

/** Writes recalled memories as the short block put after the user's message. */
export function describeRecalled(recalled: readonly Recalled[], userAddress?: string): string {
  const forUser = replaceInternalCaptain("for Captain", userAddress);
  return recalled
    .map(({ memory }) => {
      const points = memory.points.slice(-POINTS_SHOWN).join("; ");
      switch (memory.kind) {
        case "topic":
          return `- You two have talked about "${memory.text}" before. Key points: ${points || "(none noted)"}`;
        case "skill":
          return `- You have done "${memory.text}" ${forUser} ${memory.hits} time${memory.hits === 1 ? "" : "s"}. What worked: ${points || "(no steps noted)"}`;
        default:
          return `- [${memory.id}] (${memory.kind}, ${provenanceMark(inferProvenanceClass(memory))}) ${memory.text}`;
      }
    })
    .join("\n");
}

import { replaceInternalCaptain } from "../characterLayer.ts";
import type { EncryptedStore } from "../encryptedStore.ts";
import type { EpisodeRecord } from "../episodic.ts";
import type { ExclusionPolicy } from "../exclusionPolicy.ts";
import {
  runHippoRagPpr,
  type HippoRagPprOptions,
  type HippoRagPprResult,
} from "../hippoRagPpr.ts";
import { deriveProvenanceEnvelope, provenanceMark } from "../memoryProvenance.ts";
import { searchableText, tokenize } from "../memoryText.ts";
import type { HerStore } from "../store.ts";
import {
  detectMemoryPoisoning,
  hasConnectorOrLocalOnlyTag,
  inferProvenanceClass,
  isActiveMemory,
  isGraphEdgeExcluded,
  isHeldForReview,
  isUntrustedOrLocalOnlyMemory,
  isValidAtTime,
  meaningfulTokens,
  normalizeEntity,
  normalizeField,
} from "./policy.ts";
import {
  ACT_R_DECAY_LAMBDA,
  ALWAYS_LOADED,
  computeActrActivation,
  rowToEdge,
  type AllMemoriesOptions,
  type BeliefLineageEntry,
  type BiTemporalEdge,
  type EntityGraphExpansionResult,
  type EntityGraphHit,
  type Memory,
  type MemoryKind,
  type SqlEdgeRow,
} from "./schemas.ts";

/** Filters memories by namespace, validity, quarantine, provenance, trust, locality, and exclusions. */
export function scopedMemories(
  memories: readonly Memory[],
  exclusionPolicy: ExclusionPolicy | null,
  namespace?: string,
  options: AllMemoriesOptions = {},
): Memory[] {
  return memories.filter((memory) => {
    if (namespace !== undefined && memory.namespace !== namespace) return false;
    if (
      !options.includeInvalidated &&
      memory.validUntil !== undefined &&
      memory.validUntil !== null
    ) {
      return false;
    }
    if (!options.includeQuarantined && memory.quarantined === true) return false;
    if (!options.includeOutsideTainted && inferProvenanceClass(memory) === "outside_tainted") {
      return false;
    }
    if (
      !options.includeUntrusted &&
      (memory.tainted === true ||
        memory.trust === "untrusted" ||
        memory.connectorKind !== undefined ||
        hasConnectorOrLocalOnlyTag(memory.tags))
    ) {
      return false;
    }
    if (
      !options.includeLocalOnly &&
      (memory.classification === "local-only" ||
        (Array.isArray(memory.tags) &&
          memory.tags.some((tag) => tag.trim().toLowerCase() === "local-only")))
    ) {
      return false;
    }
    if (!options.includeExcluded && exclusionPolicy?.isMemoryExcluded(memory)) {
      return false;
    }
    return true;
  });
}

/** Word-overlap scores for every active memory that shares a meaningful word with the query. */
export function scoreMemories(
  memories: readonly Memory[],
  exclusionPolicy: ExclusionPolicy | null,
  query: string,
  namespace?: string,
): { memory: Memory; score: number }[] {
  const queryTokens = meaningfulTokens(query);
  if (queryTokens.length === 0) return [];

  const docs = scopedMemories(memories, exclusionPolicy, namespace)
    .filter((memory) => !isHeldForReview(memory))
    .map((memory) => ({
      memory,
      tokens: tokenize(searchableText(memory)),
    }));
  const docCount = docs.length;
  const now = Date.now();
  // How rare each query word is, counted once per search on its first match. Counting it again
  // for every matching memory made a common word cost the square of the number of memories.
  const idfByTerm = new Map<string, number>();
  const idfOf = (term: string): number => {
    const known = idfByTerm.get(term);
    if (known !== undefined) return known;
    let df = 0;
    for (const doc of docs) {
      if (doc.tokens.includes(term)) df += 1;
    }
    const idf = Math.log(1 + (docCount - df + 0.5) / (df + 0.5));
    idfByTerm.set(term, idf);
    return idf;
  };

  return docs
    .map(({ memory, tokens }) => {
      let score = 0;
      for (const term of queryTokens) {
        const tf = tokens.filter((t) => t === term).length;
        if (tf === 0) continue;
        score += idfOf(term) * (tf / (tf + 1.2));
      }
      if (score === 0) return { memory, score };
      const ageDays = (now - Date.parse(memory.updatedAt)) / 86_400_000;
      const recency = 1 + 0.15 / (1 + ageDays / 30);
      return { memory, score: score * recency };
    })
    .filter((entry) => entry.score > 0)
    .sort((a, b) => b.score - a.score);
}

/** Inspects the complete chronological belief lineage for `(subject, field)`. */
export function buildBeliefLineage(
  memories: readonly Memory[],
  subject: string,
  field: string,
  namespace?: string,
): BeliefLineageEntry[] {
  const normSubj = normalizeEntity(subject);
  const normField = normalizeField(field);
  return memories
    .filter(
      (m) =>
        m.subject === normSubj &&
        m.field === normField &&
        (namespace === undefined || m.namespace === namespace),
    )
    .sort((a, b) => (a.validFrom ?? a.createdAt).localeCompare(b.validFrom ?? b.createdAt))
    .map((m) => ({
      id: m.id,
      subject: m.subject ?? normSubj,
      field: m.field ?? normField,
      value: m.value ?? m.text,
      text: m.text,
      active: isActiveMemory(m),
      quarantined: m.quarantined === true,
      quarantineReason: m.quarantineReason ?? null,
      provenanceClass: inferProvenanceClass(m),
      validFrom: m.validFrom ?? m.createdAt,
      validUntil: m.validUntil ?? null,
      ingestedAt: m.ingestedAt ?? m.createdAt,
      invalidatedByEpisodeId: m.invalidatedByEpisodeId ?? null,
      sourceTurnId: m.sourceTurnId ?? null,
    }));
}

/** Point-in-time bi-temporal query returning beliefs valid at `asOfIso`. */
export function queryMemoriesAtTime(
  memories: readonly Memory[],
  asOfIso: string,
  options: {
    subject?: string;
    field?: string;
    namespace?: string;
    includeQuarantined?: boolean;
    includeOutsideTainted?: boolean;
  } = {},
): Memory[] {
  const normSubj = options.subject ? normalizeEntity(options.subject) : undefined;
  const normField = options.field ? normalizeField(options.field) : undefined;
  return memories
    .filter((m) => {
      if (options.namespace !== undefined && m.namespace !== options.namespace) return false;
      if (normSubj && m.subject !== normSubj) return false;
      if (normField && m.field !== normField) return false;
      if (!options.includeQuarantined && m.quarantined === true) return false;
      if (!options.includeOutsideTainted && isUntrustedOrLocalOnlyMemory(m)) {
        return false;
      }
      return isValidAtTime(m, asOfIso);
    })
    .sort((a, b) => (b.validFrom ?? b.createdAt).localeCompare(a.validFrom ?? a.createdAt));
}

/** Returns active (or point-in-time) bi-temporal edges, reading from SQLite v5 when available. */
export function getGraphEdges(
  db: HerStore | null,
  enc: EncryptedStore | null,
  edges: readonly BiTemporalEdge[],
  exclusionPolicy: ExclusionPolicy | null,
  options: {
    asOf?: string;
    namespace?: string;
    includeInvalidated?: boolean;
    includeQuarantined?: boolean;
    includeOutsideTainted?: boolean;
    includeExcluded?: boolean;
  } = {},
): BiTemporalEdge[] {
  const raw: BiTemporalEdge[] = db
    ? db
        .all<SqlEdgeRow>(
          `SELECT id, source_entity, relation, target_entity, fact_id, namespace, meta
           FROM memory_edges`,
        )
        .map((row) => rowToEdge(row, enc))
    : edges.map((e) => ({ ...e }));

  return raw.filter((edge) => {
    if (options.namespace !== undefined && edge.namespace !== options.namespace) return false;
    if (!options.includeQuarantined && edge.quarantined) return false;
    if (!options.includeOutsideTainted && edge.provenanceClass === "outside_tainted") return false;
    if (!options.includeExcluded && isGraphEdgeExcluded(exclusionPolicy, edge)) {
      return false;
    }
    if (options.asOf) {
      return isValidAtTime(
        { validFrom: edge.validFrom, validUntil: edge.validUntil, createdAt: edge.validFrom },
        options.asOf,
      );
    }
    if (!options.includeInvalidated && edge.validUntil !== null) return false;
    return true;
  });
}

/**
 * 1-to-2-hop entity-graph expansion over active (or `asOf`-valid), non-quarantined,
 * non-`outside_tainted` bi-temporal edges.
 */
export function expandMemoryEntityGraph(
  db: HerStore | null,
  enc: EncryptedStore | null,
  edges: readonly BiTemporalEdge[],
  exclusionPolicy: ExclusionPolicy | null,
  seedEntities: readonly string[],
  options: {
    maxHops?: 1 | 2;
    asOf?: string;
    namespace?: string;
    maxEdges?: number;
  } = {},
): EntityGraphExpansionResult {
  const seeds = [...new Set(seedEntities.map(normalizeEntity).filter(Boolean))];
  if (seeds.length === 0) {
    return { seedEntities: [], reachedEntities: [], edges: [], factHits: [] };
  }
  const maxHops = options.maxHops ?? 2;
  const maxEdges = Math.max(1, options.maxEdges ?? 48);
  const active = getGraphEdges(db, enc, edges, exclusionPolicy, {
    asOf: options.asOf,
    namespace: options.namespace,
    includeInvalidated: false,
    includeQuarantined: false,
    includeOutsideTainted: false,
  });

  const visitedEntities = new Set<string>(seeds);
  const collectedEdges: BiTemporalEdge[] = [];
  const seenEdgeIds = new Set<string>();
  const factBest = new Map<string, EntityGraphHit>();

  let frontier = new Set<string>(seeds);
  for (let hop = 1 as 1 | 2; hop <= maxHops; hop = (hop + 1) as 1 | 2) {
    const nextFrontier = new Set<string>();
    const hopDecay = hop === 1 ? 1.0 : 0.55;
    for (const edge of active) {
      if (collectedEdges.length >= maxEdges) break;
      const matchesSource = frontier.has(edge.sourceEntity);
      const matchesTarget = frontier.has(edge.targetEntity);
      if (!matchesSource && !matchesTarget) continue;

      if (!seenEdgeIds.has(edge.id)) {
        seenEdgeIds.add(edge.id);
        collectedEdges.push(edge);
      }
      const neighbor = matchesSource ? edge.targetEntity : edge.sourceEntity;
      if (!visitedEntities.has(neighbor)) {
        visitedEntities.add(neighbor);
        nextFrontier.add(neighbor);
      }
      if (edge.factId) {
        const weight = Number((edge.weight * hopDecay).toFixed(4));
        const prev = factBest.get(edge.factId);
        if (!prev || weight > prev.weight) {
          factBest.set(edge.factId, {
            factId: edge.factId,
            hops: hop,
            weight,
            matchedEntity: matchesSource ? edge.sourceEntity : edge.targetEntity,
            viaRelation: edge.relation,
          });
        }
      }
    }
    frontier = nextFrontier;
    if (frontier.size === 0 || hop === maxHops) break;
  }

  return {
    seedEntities: seeds,
    reachedEntities: [...visitedEntities],
    edges: collectedEdges,
    factHits: [...factBest.values()].sort((a, b) => b.weight - a.weight),
  };
}

/**
 * HippoRAG-2 Passage-Anchored Dual-Node Personalized PageRank over active (or `asOf`-valid),
 * non-quarantined, non-`outside_tainted` memories, bi-temporal entity edges, and optional clean
 * episodes, enforcing the calibrated `NO_VERIFIED_RECORD` retrieval floor.
 */
export function expandMemoryHippoRagPpr(
  memories: readonly Memory[],
  edges: readonly BiTemporalEdge[],
  db: HerStore | null,
  enc: EncryptedStore | null,
  exclusionPolicy: ExclusionPolicy | null,
  query: string,
  options: HippoRagPprOptions & {
    asOf?: string;
    namespace?: string;
    episodes?: readonly EpisodeRecord[];
  } = {},
): HippoRagPprResult {
  const activeMemories = options.asOf
    ? queryMemoriesAtTime(memories, options.asOf, {
        namespace: options.namespace,
        includeQuarantined: false,
        includeOutsideTainted: false,
      })
    : scopedMemories(memories, exclusionPolicy, options.namespace, {
        includeInvalidated: false,
        includeQuarantined: false,
        includeOutsideTainted: false,
        includeUntrusted: false,
        includeLocalOnly: false,
      });
  const activeEdges = getGraphEdges(db, enc, edges, exclusionPolicy, {
    asOf: options.asOf,
    namespace: options.namespace,
    includeInvalidated: false,
    includeQuarantined: false,
    includeOutsideTainted: false,
  });
  return runHippoRagPpr(query, activeMemories, activeEdges, options.episodes ?? [], options);
}

/** Builds the block of memory placed in the assistant's instructions at the start of a conversation. */
export function buildMemorySnapshot(
  memories: readonly Memory[],
  ownerRulesBlock: string,
  exclusionPolicy: ExclusionPolicy | null,
  maxChars = 6000,
  namespace?: string,
  userAddress?: string,
  options: { nowMs?: number; actrLambda?: number } = {},
): string {
  const nowMs = options.nowMs ?? Date.now();
  const lambda = options.actrLambda ?? ACT_R_DECAY_LAMBDA;
  const list = scopedMemories(memories, exclusionPolicy, namespace).filter(
    (m) => !isUntrustedOrLocalOnlyMemory(m) && !isHeldForReview(m),
  );
  const insertionOrder = new Map<string, number>();
  for (let i = 0; i < memories.length; i += 1) {
    const m = memories[i];
    if (m) insertionOrder.set(m.id, i);
  }
  const byRecent = (a: Memory, b: Memory): number =>
    b.updatedAt.localeCompare(a.updatedAt) ||
    (insertionOrder.get(b.id) ?? 0) - (insertionOrder.get(a.id) ?? 0);
  const byUse = (a: Memory, b: Memory): number => b.hits - a.hits || byRecent(a, b);
  const byActr = (a: Memory, b: Memory): number =>
    computeActrActivation(b, nowMs, lambda) - computeActrActivation(a, nowMs, lambda) ||
    byRecent(a, b);
  const of = (kind: MemoryKind): Memory[] => list.filter((m) => m.kind === kind);

  const pinned = list.filter((m) => m.pinned === true).sort(byRecent);
  const pinnedIds = new Set(pinned.map((m) => m.id));
  const always = list
    .filter((m) => !pinnedIds.has(m.id) && ALWAYS_LOADED.includes(m.kind))
    .sort(byRecent);
  // Unpinned `project` notes use ACT-R activation decay (`S-5`) so stale low-hit projects
  // naturally give way to active projects while pinned projects never decay.
  const recentProjects = list
    .filter((m) => !pinnedIds.has(m.id) && m.kind === "project")
    .sort(byActr);
  const recentOther = list
    .filter(
      (m) =>
        !pinnedIds.has(m.id) &&
        !ALWAYS_LOADED.includes(m.kind) &&
        m.kind !== "project" &&
        m.kind !== "topic" &&
        m.kind !== "skill",
    )
    .sort(byRecent);
  const recent = [...recentProjects, ...recentOther]
    .sort((a, b) => {
      const scoreOf = (m: Memory): number =>
        m.kind === "project"
          ? computeActrActivation(m, nowMs, lambda)
          : computeActrActivation({ ...m, hits: Math.max(1, m.hits) }, nowMs, lambda * 0.35);
      return scoreOf(b) - scoreOf(a) || byRecent(a, b);
    })
    .slice(0, 12);

  const lines: string[] = [];
  let used = 0;

  // Immutable human-authored Owner Rules always sit at the top of her working prompt.
  if (ownerRulesBlock) {
    lines.push(ownerRulesBlock);
    used += ownerRulesBlock.length + 1;
  }

  const orderedCandidates = [...pinned, ...always, ...recent];
  const supersededIds = findSupersededSnapshotNoteIds(orderedCandidates, insertionOrder);
  const shownIds = new Set<string>();
  for (const memory of orderedCandidates) {
    if (supersededIds.has(memory.id)) continue;
    const pointsSuffix =
      memory.pinned && memory.points.length > 0 ? ` — ${memory.points.join("; ")}` : "";
    const mark = provenanceMark(inferProvenanceClass(memory));
    const badge = deriveProvenanceEnvelope(memory).badge;
    const line = `- [${memory.id}] (${memory.kind}, ${mark}${memory.pinned ? ", pinned" : ""}) ${memory.text}${pointsSuffix} ${badge}`;
    if (used + line.length > maxChars) break;
    lines.push(line);
    used += line.length + 1;
    shownIds.add(memory.id);
  }
  // Topics and skills are listed by name only; their details are brought in when they come up.
  // Unpinned topics rank by ACT-R activation decay (`ln(1 + hits) - λ·ln(1 + ageDays)`).
  const topics = of("topic")
    .filter((m) => !pinnedIds.has(m.id))
    .sort(byActr)
    .slice(0, 10);
  if (topics.length > 0) {
    lines.push(`What you two talk about most: ${topics.map((m) => m.text).join("; ")}`);
    for (const m of topics) shownIds.add(m.id);
  }
  const skills = of("skill")
    .filter((m) => !pinnedIds.has(m.id))
    .sort(byUse)
    .slice(0, 10);
  if (skills.length > 0) {
    const skillsHeading = replaceInternalCaptain(
      "What Captain most often asks you to do:",
      userAddress,
    );
    lines.push(`${skillsHeading} ${skills.map((m) => `${m.text} (${m.hits}x)`).join("; ")}`);
    for (const m of skills) shownIds.add(m.id);
  }
  const hidden = Math.max(0, list.length - shownIds.size);
  if (hidden > 0) lines.push(`(${hidden} more memories are stored; find them with recall.)`);
  return lines.length > 0
    ? lines.join("\n")
    : "(Nothing saved yet. This is a brand-new friendship.)";
}

/**
 * Pure predicate identifying clean, active, local-safe memories eligible for automatic
 * per-turn `[your notes]` surfacing (P4-1). Strictly excludes invalidated, quarantined,
 * tainted, untrusted, connector/local-only, `outside_tainted`, `imported`, and poisoned notes.
 */
export function isCleanAutoSurfaceMemory(memory: Memory): boolean {
  if (!isActiveMemory(memory) || isHeldForReview(memory)) return false;
  const provenance = inferProvenanceClass(memory);
  if (provenance === "outside_tainted" || provenance === "imported") return false;
  if (memory.source === "imported") return false;
  if (detectMemoryPoisoning(memory.text, memory.points).poisoned) return false;
  return true;
}

const PREF_CHITCHAT_RE =
  /^(?:hi|hey|hello|yo|sup|ok|okay|k|cool|nice|great|thanks?|thank\s+you|thx|yes|no|yep|nope|sure|bye|goodbye|good\s+(?:morning|afternoon|evening|night)|こんにちは|ありがとう|你好|谢谢)[\s!?.…,。！？]*$/i;

const PREF_STEPS_CUE =
  /\b(?:numbered\s+list|step[- ]by[- ]step|numbered\s+steps|never\s+(?:as\s+)?a\s+paragraph)\b|番号付き|ステップごと|编号列表|分步骤/i;
const TURN_STEPS_CUE =
  /\b(?:how\s+(?:do|can|to|should|would)|steps?|walk\s+me\s+through|guide|instructions?|tutorial|explain\s+how|step[- ]by[- ]step)\b|作り方|やり方|手順|方法|怎么|如何|步骤/i;

const PREF_COMPARE_BULLET_CUE =
  /\b(?:bullet(?:ed)?\s+list|bullets?|short\s+bullet|comparison|compare|table|concise\s+summary)\b|箇条書き|リスト形式|要点列表|项目符号|对比/i;
const TURN_COMPARE_BULLET_CUE =
  /\b(?:compar(?:e|ison)|vs\.?|versus|alongside|difference|summari[sz](?:e|ing)|summary|overview|pros\s+and\s+cons|options?|thoughts?|list|break\s+down|weigh)\b|比較|まとめ|違い|对比|比较|总结|概括/i;

const PREF_TEMP_UNITS_CUE =
  /\b(?:celsius|fahrenheit|kelvin|metric|imperial|°\s?[cf])\b|摂氏|華氏|摄氏|华氏/i;
const TURN_TEMP_UNITS_CUE =
  /\b(?:temperature|weather|forecast|degrees?|°\s?[cf]|celsius|fahrenheit|how\s+(?:hot|cold)|the\s+way\s+i\s+like\s+it)\b|気温|天気|温度|天气/i;

const PREF_MEASURE_UNITS_CUE =
  /\b(?:metric|imperial|kilometr(?:e|es)|kilometer(?:s)?|km|miles?|metr(?:e|es)|meters?|feet|inches|kilograms?|kg|pounds?|lbs?|24[- ]hour)\b|メートル法|キロ|公制|公里/i;
const TURN_MEASURE_UNITS_CUE =
  /\b(?:distance|miles?|km|kilometr(?:e|es)|kilometer(?:s)?|\d+\s*k\b|run|running|walk|drive|speed|pace|weight|height|length|feet|inches|pounds?|lbs?|kg|convert|units?|how\s+(?:far|fast|heavy|tall|long))\b|距離|キロ|マイル|距离|公里|英里/i;

const PREF_DIET_CUE =
  /\b(?:vegetarian|vegan|pescatarian|gluten[- ]free|dairy[- ]free|lactose|nut[- ]free|halal|kosher|keto|paleo|allerg(?:ic|y|ies)|does\s+not\s+eat|doesn['’]t\s+eat|no\s+(?:meat|fish|pork|beef|shellfish|dairy|nuts|peanuts|gluten))\b|ベジタリアン|ビーガン|アレルギー|食べない|素食|过敏|不吃/i;
const TURN_DIET_CUE =
  /\b(?:dinner|lunch|breakfast|brunch|meal|snack|food|cook|cooking|recipe|bake|baking|eat|eating|dish|menu|restaurant|ingredients?|grocer(?:y|ies)|hungry)\b|晩ごはん|夕食|昼食|朝食|料理|レシピ|食べ|晚饭|晚餐|午饭|早饭|做饭|食谱|吃什么/i;

const PREF_ALWAYS_STYLE_CUE =
  /\b(?:always\s+(?:reply|respond|answer|write|keep|use)|keep\s+(?:answers?|replies|responses?)\s+(?:brief|short|concise)|concise\s+(?:answers?|replies|responses?)|brief\s+(?:answers?|replies|responses?)|no\s+emojis?|plain\s+text|respond\s+in|reply\s+in|answer\s+in)\b|簡潔|短く|絵文字なし|简洁|简短|不要用表情/i;

const PREF_GENERIC_CONSTRAINT_CUE =
  /\b(?:wants?|prefers?|never|always|avoid|dislike|hate|only|format|style|tone|units?|language)\b|好き|嫌い|希望|不要|偏好/i;

const PREF_GENERIC_STOPWORDS = new Set([
  "captain",
  "owner",
  "user",
  "wants",
  "want",
  "prefers",
  "prefer",
  "never",
  "always",
  "avoid",
  "answers",
  "answer",
  "replies",
  "reply",
  "responses",
  "response",
  "given",
  "give",
  "short",
  "long",
  "list",
  "only",
  "like",
  "likes",
  "uses",
  "use",
  "does",
  "not",
  "any",
]);

/**
 * Detects active, clean `preference` notes specifying output format, style, units, diet,
 * or domain constraints relevant to the current user turn so `Brain.notesFor()` can
 * surface a concise 1-line recency reminder right next to the user's message.
 */
export function selectRelevantPreferencesForTurn(
  memories: readonly Memory[],
  userText: string,
  options: { exclusionPolicy?: ExclusionPolicy | null; limit?: number } = {},
): Memory[] {
  const trimmed = userText.trim();
  if (trimmed.length < 6 || PREF_CHITCHAT_RE.test(trimmed)) return [];
  const limit = Math.max(1, options.limit ?? 2);
  const turnTokens = new Set(
    meaningfulTokens(trimmed).filter((t) => t.length >= 3 && !PREF_GENERIC_STOPWORDS.has(t)),
  );

  const matched: Memory[] = [];
  for (const memory of memories) {
    if (memory.kind !== "preference") continue;
    if (!isCleanAutoSurfaceMemory(memory)) continue;
    if (options.exclusionPolicy?.isMemoryExcluded(memory)) continue;

    const prefText = searchableText(memory);
    const isStepsPref = PREF_STEPS_CUE.test(prefText);
    const isComparePref = PREF_COMPARE_BULLET_CUE.test(prefText);
    const isTempUnitsPref = PREF_TEMP_UNITS_CUE.test(prefText);
    const isMeasureUnitsPref = PREF_MEASURE_UNITS_CUE.test(prefText);
    const isDietPref = PREF_DIET_CUE.test(prefText);
    const isScopedDomainPref =
      isStepsPref || isComparePref || isTempUnitsPref || isMeasureUnitsPref || isDietPref;

    let relevant = false;
    if (isStepsPref && TURN_STEPS_CUE.test(trimmed)) relevant = true;
    if (isComparePref && TURN_COMPARE_BULLET_CUE.test(trimmed)) relevant = true;
    if (isTempUnitsPref && TURN_TEMP_UNITS_CUE.test(trimmed)) relevant = true;
    if (isMeasureUnitsPref && TURN_MEASURE_UNITS_CUE.test(trimmed)) relevant = true;
    if (isDietPref && TURN_DIET_CUE.test(trimmed)) relevant = true;
    if (!relevant && !isScopedDomainPref && PREF_ALWAYS_STYLE_CUE.test(prefText)) {
      relevant = true;
    }
    if (!relevant && PREF_GENERIC_CONSTRAINT_CUE.test(prefText) && turnTokens.size > 0) {
      const prefTokens = meaningfulTokens(prefText).filter(
        (t) => t.length >= 4 && !PREF_GENERIC_STOPWORDS.has(t),
      );
      if (prefTokens.some((t) => turnTokens.has(t))) {
        relevant = true;
      }
    }

    if (relevant) matched.push(memory);
  }

  return matched
    .sort((a, b) => {
      const pinDiff = Number(b.pinned === true) - Number(a.pinned === true);
      if (pinDiff !== 0) return pinDiff;
      return b.updatedAt.localeCompare(a.updatedAt);
    })
    .slice(0, limit);
}

const OWNER_RECALL_CUE_PATTERNS: readonly RegExp[] = [
  // Owner equipment, environment, hardware/OS/setup questions (EN)
  /\b(?:which|what(?:'s|\s+is)?|do\s+you\s+remember|remember|recall|check)\b[^.!?\n]{0,45}\b(?:my|our|the)\b[^.!?\n]{0,35}\b(?:printer|scanner|router|monitor|keyboard|mouse|headphones?|audio\s+interface|interface|mic(?:rophone)?|gpu|graphics\s+card|cpu|laptop|desktop|workstation|machine|pc|server|nas|distro|os|operating\s+system|linux|setup|rig|gear|equipment|model|ip(?:\s+address)?|address|port|passphrase|hint|engine|project|podcast|bike|dentist|cat|dog|pet|tea|switches)\b/i,
  /\b(?:which|what)\s+(?:printer|linux\s+distro|distro|os|operating\s+system|keyboard|monitor|router|audio\s+interface|gpu|cpu|engine|language)\b[^.!?\n]{0,45}\b(?:do\s+i|am\s+i|is\s+my|i\s+have|i\s+use|i['’]m\s+using|running)\b/i,
  /\bmy\s+(?:printer|distro|os|workstation|setup|rig|keyboard|monitor|router|nas|server|audio|interface|gear|equipment|old\s+note|notes?)\b/i,
  // Past fixes, previous batches/settings, recurring issues, old notes (EN)
  /\b(?:fixed\s+(?:it\s+)?last\s+time|what\s+fixed|how\s+did\s+(?:we|i)\s+fix|last\s+time|previous(?:ly)?\s+fix(?:ed)?|old\s+note|saved\s+note|from\s+(?:my|our|your)\s+notes?|what\s+(?:did\s+i|did\s+we)\s+(?:use|do|set|name)\b|crackling\s+again|happening\s+again|broke\s+again|acting\s+up\s+again|remember\s+when|like\s+last\s+time)\b/i,
  // Japanese recall/equipment/past-fix cues
  /プリンター|機種|ディストロ|環境|セットアップ|前回|前に|以前|前のメモ|古いメモ|直した|治した|解決した|覚えてる|何だっけ|なんだっけ|使ってた/,
  // Chinese recall/equipment/past-fix cues
  /打印机|型号|发行版|系统配置|配置|上次|之前|以前|旧笔记|笔记|怎么修|怎么解决|还记得|叫什么/,
];

/**
 * True when the user's message asks about remembered owner equipment, environment,
 * setup, old notes, or past fixes across EN/JA/ZH.
 */
export function isOwnerRecallCue(text: string): boolean {
  const trimmed = text.trim();
  if (trimmed.length < 4) return false;
  return OWNER_RECALL_CUE_PATTERNS.some((pattern) => pattern.test(trimmed));
}

const RECALL_CUE_SCAFFOLD_STOPWORDS = new Set([
  "which",
  "what",
  "last",
  "time",
  "old",
  "note",
  "notes",
  "remember",
  "recall",
  "fixed",
  "fix",
  "again",
  "now",
  "running",
  "run",
  "have",
  "need",
  "order",
  "did",
  "does",
  "how",
  "from",
  "this",
  "that",
  "with",
  "for",
  "the",
  "my",
  "our",
  "your",
  "please",
  "tell",
  "check",
  "find",
  "show",
  "use",
  "used",
  "using",
  "about",
  "into",
  "main",
  "setup",
  "captain",
  "whats",
  "currently",
  "before",
  "前に",
  "以前",
  "前回",
  "上次",
  "之前",
  "何だっけ",
  "なんだっけ",
  "覚えてる",
  "还记得",
]);

const SUPERSEDING_FACT_RE =
  /\b(?:switched|moved|relocated|upgraded|replaced|migrated|changed|currently|now\s+(?:runs?|uses?|lives?))\b|に切り替え|に変更|に移行|换成了|改用/i;

const CURRENT_STATE_QUERY_RE = /\b(?:now|currently|current|today)\b|今|現在|现在|目前/i;

function extractRecallDomainTerms(query: string): string[] {
  const raw = new Set<string>();
  for (const tok of meaningfulTokens(query)) {
    const clean = tok.toLowerCase();
    if (!RECALL_CUE_SCAFFOLD_STOPWORDS.has(clean)) raw.add(clean);
  }
  for (const match of query.matchAll(/[A-Za-z0-9][A-Za-z0-9._+-]{1,}/g)) {
    const clean = match[0].toLowerCase();
    if (clean.length >= 2 && !RECALL_CUE_SCAFFOLD_STOPWORDS.has(clean)) raw.add(clean);
  }
  for (const match of query.matchAll(/[\u30a0-\u30ff]{2,}|[\u4e00-\u9fff]{2,}/g)) {
    const seg = match[0];
    if (!RECALL_CUE_SCAFFOLD_STOPWORDS.has(seg)) raw.add(seg);
  }
  if (raw.size === 0) {
    for (const tok of meaningfulTokens(query)) raw.add(tok.toLowerCase());
  }
  return [...raw].slice(0, 20);
}

function scoreTermAgainstHaystack(
  term: string,
  hayLower: string,
  hayTokens: readonly string[],
): number {
  if (term.length < 2) return 0;
  // Direct CJK/katakana or identifier substring match
  if (/[\u3040-\u30ff\u4e00-\u9fff]/.test(term)) {
    if (hayLower.includes(term)) return 1;
    if (term.length >= 3) {
      let bigramHits = 0;
      const total = term.length - 1;
      for (let i = 0; i < total; i += 1) {
        if (hayLower.includes(term.slice(i, i + 2))) bigramHits += 1;
      }
      if (bigramHits / total >= 0.5) return 0.8 * (bigramHits / total);
    }
    return 0;
  }
  if (hayTokens.includes(term)) return 1;
  // Symbols like "2+" or model codes like "hl-l2350"
  if (/[^a-z]/.test(term) && hayLower.includes(term)) return 1;
  // Prefix / stem match for inflections like "crackling" <-> "crackled", "printer" <-> "printers"
  if (term.length >= 4) {
    const stem = term.slice(0, Math.min(term.length - 1, 6));
    if (
      stem.length >= 4 &&
      hayTokens.some((tok) => tok.startsWith(stem) || term.startsWith(tok.slice(0, 5)))
    ) {
      const matched = hayTokens.some(
        (tok) =>
          (tok.length >= 4 &&
            (tok.startsWith(stem) || (tok.length <= term.length && term.startsWith(tok)))) ||
          (tok.length >= 5 && term.slice(0, 5) === tok.slice(0, 5)),
      );
      if (matched) return 0.85;
    }
  }
  // Sliding 3-character trigram overlap for typos & partial model codes
  if (term.length >= 4) {
    let subHits = 0;
    const total = term.length - 2;
    for (let i = 0; i < total; i += 1) {
      if (hayLower.includes(term.slice(i, i + 3))) subHits += 1;
    }
    const ratio = subHits / total;
    if (ratio >= 0.5) return 0.75 * ratio;
  }
  return 0;
}

/**
 * Fast, zero-VRAM lexical + trigram lookup over clean local memories (P4-1).
 * Strictly excludes `outside_tainted`, `imported`, `quarantined`, invalidated, and
 * `ExclusionPolicy`-blocked notes, and ranks newer / superseding facts ahead of stale ones.
 */
export function lexicalTrigramRecall(
  query: string,
  memories: readonly Memory[],
  options: {
    exclusionPolicy?: ExclusionPolicy | null;
    limit?: number;
    skipKinds?: readonly MemoryKind[];
    excludeIds?: ReadonlySet<string>;
  } = {},
): { memory: Memory; score: number }[] {
  const terms = extractRecallDomainTerms(query);
  if (terms.length === 0) return [];
  const limit = Math.max(1, options.limit ?? 2);
  const skip = new Set<MemoryKind>(options.skipKinds ?? []);
  const asksCurrent = CURRENT_STATE_QUERY_RE.test(query);

  const candidates: { memory: Memory; baseScore: number; updatedMs: number }[] = [];
  for (const memory of memories) {
    if (skip.has(memory.kind)) continue;
    if (options.excludeIds?.has(memory.id)) continue;
    if (!isCleanAutoSurfaceMemory(memory)) continue;
    if (options.exclusionPolicy?.isMemoryExcluded(memory)) continue;

    const hay = searchableText(memory);
    const hayLower = hay.toLowerCase();
    const hayTokens = tokenize(hay);

    let sum = 0;
    let maxTerm = 0;
    let hits = 0;
    for (const term of terms) {
      const s = scoreTermAgainstHaystack(term, hayLower, hayTokens);
      if (s > 0) {
        sum += s;
        hits += 1;
        if (s > maxTerm) maxTerm = s;
      }
    }
    if (hits === 0 || maxTerm < 0.5) continue;

    const coverage = sum / Math.max(1, Math.min(terms.length, 4));
    const baseScore = Math.min(1, 0.55 * coverage + 0.45 * maxTerm);
    if (baseScore < 0.45) continue;

    const updatedMs = Date.parse(memory.updatedAt);
    candidates.push({
      memory,
      baseScore,
      updatedMs: Number.isFinite(updatedMs) ? updatedMs : 0,
    });
  }

  if (candidates.length === 0) return [];

  // Relative recency rank (handles facts saved milliseconds apart in tests & rapid corrections).
  const byTime = [...candidates].sort((a, b) => a.updatedMs - b.updatedMs);
  const rankById = new Map<string, number>();
  const denom = Math.max(1, byTime.length - 1);
  byTime.forEach((entry, idx) => {
    rankById.set(entry.memory.id, byTime.length === 1 ? 0 : idx / denom);
  });

  const ranked = candidates.map((entry) => {
    const recencyBoost = (rankById.get(entry.memory.id) ?? 0) * 0.12;
    const supersedeBoost =
      (asksCurrent || candidates.length > 1) && SUPERSEDING_FACT_RE.test(entry.memory.text)
        ? 0.08
        : 0;
    const pinBoost = entry.memory.pinned === true ? 0.04 : 0;
    return {
      memory: entry.memory,
      score: Number((entry.baseScore + recencyBoost + supersedeBoost + pinBoost).toFixed(5)),
      updatedMs: entry.updatedMs,
    };
  });

  return ranked
    .sort((a, b) => b.score - a.score || b.updatedMs - a.updatedMs)
    .slice(0, limit)
    .map(({ memory, score }) => ({ memory, score }));
}

const SNAPSHOT_SWITCH_RE =
  /\b(?:switched|moved|changed|migrated|upgraded|replaced|transitioned)\b[^.!?\n]{0,60}\bfrom\s+([A-Za-z0-9][A-Za-z0-9._+-]{2,30}(?:\s+[A-Za-z0-9._+-]{2,20})?)\s+to\s+([A-Za-z0-9][A-Za-z0-9._+-]{2,30}(?:\s+[A-Za-z0-9._+-]{2,20})?)\b/i;

const SNAPSHOT_RELOCATED_TO_RE =
  /\b(?:relocated|moved)\s+to\s+([A-Z][\w.-]{1,30}(?:\s+[A-Z][\w.-]{1,20})?)|\bcurrently\s+lives?\s+in\s+([A-Z][\w.-]{1,30}(?:\s+[A-Z][\w.-]{1,20})?)/;

const SNAPSHOT_LIVED_IN_RE = /\blive[ds]?\s+in\s+([A-Z][\w.-]{1,30}(?:\s+[A-Z][\w.-]{1,20})?)/;

const SNAPSHOT_SUBJECT_STOP = new Set([
  "captain",
  "owner",
  "user",
  "main",
  "from",
  "that",
  "this",
  "with",
  "switched",
  "moved",
  "changed",
  "migrated",
  "upgraded",
  "replaced",
  "transitioned",
]);

function escapeSnapshotRe(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function snapshotSubjectTokens(text: string, excludeWords: ReadonlySet<string>): Set<string> {
  const out = new Set<string>();
  for (const m of text.toLowerCase().matchAll(/[a-z0-9]{4,}/g)) {
    const word = m[0];
    if (!SNAPSHOT_SUBJECT_STOP.has(word) && !excludeWords.has(word)) out.add(word);
  }
  return out;
}

function isSnapshotNoteStrictlyNewer(
  candidateNewer: Memory,
  candidateOlder: Memory,
  insertionOrder: ReadonlyMap<string, number>,
): boolean {
  const newerMs = Date.parse(candidateNewer.updatedAt);
  const olderMs = Date.parse(candidateOlder.updatedAt);
  if (Number.isFinite(newerMs) && Number.isFinite(olderMs) && newerMs !== olderMs) {
    return newerMs > olderMs;
  }
  const cmp = candidateNewer.updatedAt.localeCompare(candidateOlder.updatedAt);
  if (cmp !== 0) return cmp > 0;
  return (insertionOrder.get(candidateNewer.id) ?? 0) > (insertionOrder.get(candidateOlder.id) ?? 0);
}

/**
 * Non-destructively identifies older notes in a `snapshot()` candidate list that are explicitly
 * superseded by a strictly newer `"switched/moved/changed ... from X to Y"` note (verified by
 * `updatedAt` with `insertionOrder` tie-break, matching `filterSupersededMemories`) of the same
 * kind sharing at least one subject token, so older high-hit or pinned transition notes never
 * hide strictly newer facts.
 */
export function findSupersededSnapshotNoteIds(
  candidates: readonly Memory[],
  insertionOrder: ReadonlyMap<string, number>,
): Set<string> {
  const superseded = new Set<string>();
  for (let i = 0; i < candidates.length; i += 1) {
    const newer = candidates[i];
    if (!newer) continue;
    const reloc = SNAPSHOT_RELOCATED_TO_RE.exec(newer.text);
    const newCity = (reloc?.[1] ?? reloc?.[2] ?? "").trim().toLowerCase();
    if (newCity.length >= 2) {
      for (let j = 0; j < candidates.length; j += 1) {
        if (j === i) continue;
        const older = candidates[j];
        if (!older || older.kind !== newer.kind || older.pinned === true) continue;
        if (!isSnapshotNoteStrictlyNewer(newer, older, insertionOrder)) continue;
        const past = SNAPSHOT_LIVED_IN_RE.exec(older.text);
        const oldCity = (past?.[1] ?? "").trim().toLowerCase();
        if (
          oldCity.length >= 2 &&
          oldCity !== newCity &&
          !older.text.toLowerCase().includes(newCity)
        ) {
          superseded.add(older.id);
        }
      }
    }
    const match = SNAPSHOT_SWITCH_RE.exec(newer.text);
    if (!match?.[1] || !match[2]) continue;
    const oldVal = match[1].trim().toLowerCase();
    const newVal = match[2].trim().toLowerCase();
    if (oldVal === newVal || oldVal.length < 3) continue;
    const exclude = new Set([...oldVal.split(/\s+/), ...newVal.split(/\s+/)]);
    const subjectTokens = snapshotSubjectTokens(newer.text, exclude);
    if (subjectTokens.size === 0) continue;
    const oldRe = new RegExp(`\\b${escapeSnapshotRe(oldVal)}\\b`, "i");
    const newRe = new RegExp(`\\b${escapeSnapshotRe(newVal)}\\b`, "i");
    for (let j = 0; j < candidates.length; j += 1) {
      if (j === i) continue;
      const older = candidates[j];
      if (!older || older.kind !== newer.kind || older.pinned === true) continue;
      if (!isSnapshotNoteStrictlyNewer(newer, older, insertionOrder)) continue;
      if (!oldRe.test(older.text) || newRe.test(older.text)) continue;
      const olderLower = older.text.toLowerCase();
      if ([...subjectTokens].some((tok) => olderLower.includes(tok))) {
        superseded.add(older.id);
      }
    }
  }
  return superseded;
}

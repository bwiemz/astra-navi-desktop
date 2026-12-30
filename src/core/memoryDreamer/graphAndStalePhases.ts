import type { CrossLingualVerifier } from "../crossLingualVerifier.ts";
import type { ExclusionPolicy } from "../exclusionPolicy.ts";
import {
  DEFAULT_SYNONYMY_COSINE,
  EncryptedHippoRagSqliteIndex,
  FlatVectorIndex,
} from "../hippoRagPpr.ts";
import { cosineSimilarity } from "../hygiene.ts";
import {
  inferProvenanceClass,
  isActiveMemory,
  isHeldForReview,
  isTrustedProvenance,
  type Memory,
  type MemoryStore,
  type ProvenanceClass,
  type ReviewCode,
} from "../memory.ts";
import type { MemoryOsStore } from "../memoryOs.ts";
import { mayDisagree } from "../polarity.ts";
import type { HerStore } from "../store.ts";
import {
  DEFAULT_AMEM_NEIGHBOR_COSINE,
  DEFAULT_STALE_CONTRADICTION_THRESHOLD,
  normalizeKey,
} from "./helpers.ts";
import type { DreamReviewItem } from "./types.ts";

/**
 * Memory Dreaming Phase 4b (A-MEM neighbor linking), Phase 4c (HippoRAG-2 synonymy edges),
 * and Phase 4d (STALE implicit-conflict detection for Owner Conflict Review).
 */

function contentWordSet(text: string): Set<string> {
  return new Set(
    (text.toLowerCase().match(/[\p{L}\p{N}]{3,}/gu) ?? []).filter(
      (w) =>
        w !== "the" &&
        w !== "and" &&
        w !== "for" &&
        w !== "with" &&
        w !== "that" &&
        w !== "this" &&
        w !== "owner" &&
        w !== "user" &&
        w !== "captain",
    ),
  );
}

export async function runAmemAndSynonymyPhase(ctx: {
  memory: MemoryStore;
  db: HerStore | undefined;
  memoryOs: MemoryOsStore | undefined;
  exclusion: ExclusionPolicy | null | undefined;
  vectors: ReadonlyMap<string, Float32Array>;
  aMemNeighborCosine: number | undefined;
  synonymyMinCosine: number | undefined;
  isClean: (m: Memory) => boolean;
  shouldHalt: () => boolean;
  yieldAndCheckHalt: () => Promise<boolean>;
}): Promise<{
  halted: boolean;
  aMemNeighborLinksAdded: number;
  synonymyEdgesMaterialized: number;
}> {
  const {
    memory,
    db,
    memoryOs,
    exclusion,
    vectors,
    aMemNeighborCosine,
    synonymyMinCosine,
    isClean,
    shouldHalt,
    yieldAndCheckHalt,
  } = ctx;

  let aMemNeighborLinksAdded = 0;
  let synonymyEdgesMaterialized = 0;

  // Build a shared zero-taint FlatVectorIndex over clean active notes for Phases 4b–4d.
  const cleanActiveForGraph = memory
    .all()
    .filter(
      (m) =>
        isActiveMemory(m) &&
        !isHeldForReview(m) &&
        isClean(m) &&
        isTrustedProvenance(inferProvenanceClass(m)) &&
        exclusion?.isMemoryExcluded(m) !== true,
    );
  const activeVecIndex = new FlatVectorIndex();
  const cleanNoteById = new Map<string, Memory>();
  for (const item of cleanActiveForGraph) {
    cleanNoteById.set(item.id, item);
    const vec = vectors.get(item.id);
    if (vec) activeVecIndex.upsert(item.id, vec);
  }
  const sqliteHippo =
    db && db.isOpen && db.hasTable("synonymy_edges")
      ? new EncryptedHippoRagSqliteIndex(db)
      : null;

  // Phase 4b (v7.1): A-MEM retroactive neighbor linking (`cos >= 0.78`, strictly zero-taint).
  const aMemThreshold = aMemNeighborCosine ?? DEFAULT_AMEM_NEIGHBOR_COSINE;
  const aMemEdges: {
    sourceEntity: string;
    relation: string;
    targetEntity: string;
    factId: string;
    provenanceClass: ProvenanceClass;
    weight: number;
    validFrom: string;
    validUntil: null;
  }[] = [];
  const aMemSeenPairs = new Set<string>();
  if (activeVecIndex.size >= 2) {
    for (let i = 0; i < cleanActiveForGraph.length; i += 1) {
      if (shouldHalt()) return { halted: true, aMemNeighborLinksAdded, synonymyEdgesMaterialized };
      if (i > 0 && i % 16 === 0 && (await yieldAndCheckHalt())) {
        return { halted: true, aMemNeighborLinksAdded, synonymyEdgesMaterialized };
      }
      const note = cleanActiveForGraph[i];
      if (!note) continue;
      const vec = vectors.get(note.id);
      if (!vec) continue;
      const neighbors = activeVecIndex.topK(vec, 5, { minScore: aMemThreshold });
      for (const hit of neighbors) {
        if (hit.id === note.id) continue;
        const other = cleanNoteById.get(hit.id);
        if (!other || mayDisagree(note.text, other.text)) continue;
        const pairKey = note.id < other.id ? `${note.id}|${other.id}` : `${other.id}|${note.id}`;
        if (aMemSeenPairs.has(pairKey)) continue;
        aMemSeenPairs.add(pairKey);
        aMemEdges.push({
          sourceEntity: note.id,
          relation: "amem_neighbor",
          targetEntity: other.id,
          factId: note.id,
          provenanceClass: inferProvenanceClass(note),
          weight: Number(hit.score.toFixed(4)),
          validFrom: note.validFrom ?? note.createdAt,
          validUntil: null,
        });
      }
    }
  }
  if (shouldHalt()) return { halted: true, aMemNeighborLinksAdded, synonymyEdgesMaterialized };

  // Phase 4c (v7.1): Materialize dense HippoRAG-2 synonymy edges (`cos >= 0.84`) into sealed SQLite.
  const synonymyThreshold = synonymyMinCosine ?? DEFAULT_SYNONYMY_COSINE;
  const synPairs =
    activeVecIndex.size >= 2
      ? activeVecIndex.computeSynonymyPairs({
          minCosine: synonymyThreshold,
          maxNeighborsPerNode: 4,
          maxPairs: 1024,
          shouldAbort: shouldHalt,
        })
      : [];
  if (shouldHalt()) return { halted: true, aMemNeighborLinksAdded, synonymyEdgesMaterialized };
  // Notes without vectors are not notes without links: those of an earlier dream stay then.
  if (activeVecIndex.size >= 2 || cleanActiveForGraph.length < 2) {
    sqliteHippo?.replaceNoteLinks(
      aMemEdges,
      synPairs.filter(({ cosine }) => cosine >= DEFAULT_SYNONYMY_COSINE),
    );
  }
  aMemNeighborLinksAdded = aMemEdges.length;
  synonymyEdgesMaterialized = synPairs.length;
  if (memoryOs && !shouldHalt()) {
    try {
      const syncRes = await memoryOs.syncHotIndexToSqlite(vectors, {
        materializeSynonyms: true,
        minSynonymCosine: synonymyThreshold,
      });
      synonymyEdgesMaterialized = Math.max(synonymyEdgesMaterialized, syncRes.synonymyEdgesSynced);
    } catch {
      // Non-fatal: Memory OS SQLite sync skips cleanly if unattached.
    }
  }
  return { halted: shouldHalt(), aMemNeighborLinksAdded, synonymyEdgesMaterialized };
}

export async function runStaleConflictDetectionPhase(ctx: {
  memory: MemoryStore;
  exclusion: ExclusionPolicy | null | undefined;
  vectors: ReadonlyMap<string, Float32Array>;
  reviewQueued: readonly DreamReviewItem[];
  staleConflictPairKeys: ReadonlySet<string>;
  staleContradictionThreshold: number | undefined;
  crossLingualVerifier: CrossLingualVerifier | null | undefined;
  nowIso: string;
  isClean: (m: Memory) => boolean;
  recordStalePair: (
    ownerNoteId: string,
    challengerNoteId: string,
    contradictionScore: number,
    reasonCode: ReviewCode,
  ) => void;
  queueReview: (ids: readonly string[], code: ReviewCode) => void;
  shouldHalt: () => boolean;
  yieldAndCheckHalt: () => Promise<boolean>;
}): Promise<boolean> {
  const {
    memory,
    exclusion,
    vectors,
    reviewQueued,
    staleConflictPairKeys,
    staleContradictionThreshold,
    crossLingualVerifier,
    nowIso,
    isClean,
    recordStalePair,
    queueReview,
    shouldHalt,
    yieldAndCheckHalt,
  } = ctx;

  // Phase 4d (v7.1): STALE implicit-conflict flagging to Owner Conflict Review.
  // CRITICAL INVARIANT: NEVER silently overwrite `[OWNER:told]` (`owner_direct`) notes!
  const staleThreshold = staleContradictionThreshold ?? DEFAULT_STALE_CONTRADICTION_THRESHOLD;
  for (const item of reviewQueued) {
    const notes = item.ids
      .map((id) => memory.get(id))
      .filter((m): m is Memory => m !== undefined);
    const ownerSide = notes.find((m) => inferProvenanceClass(m) === "owner_direct");
    if (ownerSide) {
      for (const other of notes) {
        if (other.id === ownerSide.id) continue;
        recordStalePair(ownerSide.id, other.id, 0.9, item.code);
      }
    }
  }

  const allCleanForStale = memory
    .all()
    .filter(
      (m) =>
        isActiveMemory(m) &&
        isClean(m) &&
        isTrustedProvenance(inferProvenanceClass(m)) &&
        exclusion?.isMemoryExcluded(m) !== true,
    );
  const ownerDirectNotes = allCleanForStale.filter(
    (m) => inferProvenanceClass(m) === "owner_direct" && !isHeldForReview(m),
  );
  const wordSets = new Map<string, Set<string>>();
  for (const m of allCleanForStale) wordSets.set(m.id, contentWordSet(m.text));

  let staleChecks = 0;
  const newlyFlaggedStale: { ids: [string, string]; code: ReviewCode }[] = [];
  for (const ownerNote of ownerDirectNotes) {
    if (shouldHalt()) return true;
    const ownerVec = vectors.get(ownerNote.id);
    const ownerWords = wordSets.get(ownerNote.id) ?? new Set<string>();
    for (const challenger of allCleanForStale) {
      if (challenger.id === ownerNote.id) continue;
      if (ownerNote.namespace !== challenger.namespace) continue;
      if (memory.reviewDismissedBetween(ownerNote.id, challenger.id)) continue;
      if (staleConflictPairKeys.has(`${ownerNote.id}|${challenger.id}`)) continue;
      if (staleConflictPairKeys.has(`${challenger.id}|${ownerNote.id}`)) continue;

      staleChecks += 1;
      if (staleChecks % 8 === 0 && (await yieldAndCheckHalt())) {
        return true;
      }

      // Check existing held/review marks between the pair first.
      if (ownerNote.reviewNeeded?.conflictsWith.includes(challenger.id)) {
        recordStalePair(ownerNote.id, challenger.id, 0.88, ownerNote.reviewNeeded.code);
        continue;
      }

      // Require semantic or lexical affinity before running contradiction checks.
      const chalVec = vectors.get(challenger.id);
      const sim = ownerVec && chalVec ? cosineSimilarity(ownerVec, chalVec) : 0;
      const chalWords = wordSets.get(challenger.id) ?? new Set<string>();
      let sharedWords = 0;
      for (const w of ownerWords) {
        if (chalWords.has(w)) sharedWords += 1;
      }
      const sameSlot =
        Boolean(ownerNote.subject && ownerNote.field) &&
        ownerNote.subject === challenger.subject &&
        ownerNote.field === challenger.field;
      if (!sameSlot && sim < 0.5 && sharedWords < 2) continue;

      let contradictionScore = 0;
      let code: ReviewCode =
        inferProvenanceClass(challenger) === "agent_inferred"
          ? "inferred_vs_owner"
          : "opposite_polarity";

      if (
        sameSlot &&
        ownerNote.value !== undefined &&
        challenger.value !== undefined &&
        normalizeKey(ownerNote.value) !== normalizeKey(challenger.value)
      ) {
        contradictionScore = 0.92;
        code =
          inferProvenanceClass(challenger) === "agent_inferred"
            ? "inferred_vs_owner"
            : "slot_disagreement";
      } else if (mayDisagree(ownerNote.text, challenger.text) && (sim >= 0.52 || sharedWords >= 2)) {
        contradictionScore = Math.max(0.85, sim);
      } else if (crossLingualVerifier) {
        try {
          const nli = await crossLingualVerifier.verifyContradiction({
            newText: challenger.text,
            existingText: ownerNote.text,
            allowNli: true,
          });
          if (shouldHalt()) return true;
          const nliScore =
            nli.nli?.contradiction ??
            (nli.contradicts ? Math.max(staleThreshold, nli.semanticCosine ?? 0.82) : 0);
          if (nli.contradicts && nliScore >= staleThreshold) {
            contradictionScore = nliScore;
          }
        } catch {
          // Optional ONNX NLI verifier unavailable: skip cleanly.
        }
      }

      if (contradictionScore >= staleThreshold) {
        queueReview([ownerNote.id, challenger.id], code);
        newlyFlaggedStale.push({ ids: [ownerNote.id, challenger.id], code });
        recordStalePair(ownerNote.id, challenger.id, contradictionScore, code);
      }
    }
  }
  for (const item of newlyFlaggedStale) {
    if (shouldHalt()) return true;
    await memory.flagForReview(item.ids, item.code, { at: nowIso });
  }
  return shouldHalt();
}

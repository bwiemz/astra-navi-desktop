import type { ArchivedTurn } from "../archive.ts";
import type { DreamingJournal } from "../dreamingJournal.ts";
import type { ExclusionPolicy } from "../exclusionPolicy.ts";
import { cosineSimilarity } from "../hygiene.ts";
import {
  ACTR_RESTORED_SENTINEL,
  computeActrActivation,
  inferProvenanceClass,
  isActiveMemory,
  isHeldForReview,
  isTrustedProvenance,
  REVIEW_QUESTIONS,
  type Memory,
  type MemoryStore,
  type ReviewCode,
} from "../memory.ts";
import type { OpenLoopTracker } from "../openLoops.ts";
import { mayDisagree } from "../polarity.ts";
import type { Recall } from "../recall.ts";
import { normalizeKey, provenanceRank, sameBelief } from "./helpers.ts";
import type { DreamConflict, DreamMergeGroup, DreamReviewItem } from "./types.ts";

/**
 * Memory Dreaming Phase 2 (deduplication), Phase 3 (temporal supersession & contradiction review),
 * Phase 3b (ACT-R decay archival), Phase 3c (open-loop auto-closure), and Phase 4 (entity-graph edges).
 */

export async function runDedupePhase(ctx: {
  memory: MemoryStore;
  recall: Recall | undefined;
  journal: DreamingJournal | null;
  verifiedActive: readonly Memory[];
  vectors: ReadonlyMap<string, Float32Array>;
  threshold: number;
  episodeId: number | null;
  nowIso: string;
  queueReview: (ids: readonly string[], code: ReviewCode) => void;
  mergedGroups: DreamMergeGroup[];
  invalidatedIds: string[];
  journalEntryIds: string[];
  shouldHalt: () => boolean;
  yieldAndCheckHalt: () => Promise<boolean>;
}): Promise<boolean> {
  const {
    memory,
    recall,
    journal,
    verifiedActive,
    vectors,
    threshold,
    episodeId,
    nowIso,
    queueReview,
    mergedGroups,
    invalidatedIds,
    journalEntryIds,
    shouldHalt,
    yieldAndCheckHalt,
  } = ctx;

  const ordered = [...verifiedActive].sort((a, b) => {
    const provDiff =
      provenanceRank(inferProvenanceClass(b)) - provenanceRank(inferProvenanceClass(a));
    if (provDiff !== 0) return provDiff;
    const pinDiff = Number(Boolean(b.pinned)) - Number(Boolean(a.pinned));
    if (pinDiff !== 0) return pinDiff;
    const editDiff = Number(b.source === "user-edited") - Number(a.source === "user-edited");
    if (editDiff !== 0) return editDiff;
    const hitsDiff = b.hits - a.hits;
    if (hitsDiff !== 0) return hitsDiff;
    return (b.validFrom ?? b.updatedAt).localeCompare(a.validFrom ?? a.updatedAt);
  });

  const consumed = new Set<string>();
  for (let cIdx = 0; cIdx < ordered.length; cIdx += 1) {
    if (shouldHalt()) return true;
    if (cIdx > 0 && cIdx % 16 === 0 && (await yieldAndCheckHalt())) {
      return true;
    }
    const canonical = ordered[cIdx];
    if (!canonical || consumed.has(canonical.id)) continue;
    consumed.add(canonical.id);

    const canonicalProv = inferProvenanceClass(canonical);
    const canonicalKey = normalizeKey(canonical.text);
    const vecA = vectors.get(canonical.id);
    const duplicates: Memory[] = [];
    let maxSim = 0;

    for (const other of ordered) {
      if (consumed.has(other.id)) continue;
      if (other.kind !== canonical.kind || other.namespace !== canonical.namespace) continue;
      // The owner restored one of the pair after a pass merged it away: both stand.
      if (memory.reviewDismissedBetween(canonical.id, other.id)) continue;

      // Never treat two different values for the same (subject, field) as semantic duplicates!
      if (
        canonical.subject &&
        canonical.field &&
        other.subject === canonical.subject &&
        other.field === canonical.field &&
        canonical.value !== undefined &&
        other.value !== undefined &&
        normalizeKey(canonical.value) !== normalizeKey(other.value)
      ) {
        continue;
      }

      const exactText = normalizeKey(other.text) === canonicalKey;
      const exactTriple =
        Boolean(canonical.subject && canonical.field && canonical.value) &&
        other.subject === canonical.subject &&
        other.field === canonical.field &&
        other.value !== undefined &&
        normalizeKey(other.value) === normalizeKey(canonical.value ?? "");

      let sim = exactText || exactTriple ? 1.0 : 0;
      if (sim === 0 && vecA) {
        const vecB = vectors.get(other.id);
        if (vecB) sim = cosineSimilarity(vecA, vecB);
      }

      if (sim >= threshold) {
        // Close in meaning but one says the reverse of the other: a contradiction for the
        // owner, never a duplicate. Neither note is merged or invalidated.
        if (mayDisagree(canonical.text, other.text)) {
          queueReview([canonical.id, other.id], "opposite_polarity");
          continue;
        }
        consumed.add(other.id);
        duplicates.push(other);
        if (sim > maxSim) maxSim = sim;
      }
    }

    if (duplicates.length === 0) continue;

    // Accumulate hits & non-conflicting tags on the canonical survivor without downgrading
    // `owner_direct` provenance or overwriting pinned/user-edited text. What each duplicate
    // handed over is kept with it, so restoring it gives that back.
    const liveCanonical = memory.get(canonical.id);
    const handedOver = new Map<string, { hits: number; tags: string[] }>();
    if (liveCanonical) {
      const mergedTags = new Set(liveCanonical.tags);
      let extraHits = 0;
      for (const dup of duplicates) {
        extraHits += dup.hits;
        const newTags: string[] = [];
        for (const tag of dup.tags) {
          if (tag === "learned" && (liveCanonical.pinned || canonicalProv === "owner_direct")) {
            continue;
          }
          if (!mergedTags.has(tag)) newTags.push(tag);
          mergedTags.add(tag);
        }
        handedOver.set(dup.id, { hits: dup.hits, tags: newTags });
      }
      liveCanonical.hits += extraHits;
      liveCanonical.tags = [...mergedTags];
    }

    const dupIds: string[] = [];
    for (const dup of duplicates) {
      const gaveCause = handedOver.get(dup.id);
      const invalidated = await memory.invalidateFact(dup.id, {
        episodeId,
        at: nowIso,
        setAside: {
          by: "dreaming",
          how: "merged",
          causeId: canonical.id,
          ...(gaveCause ? { gaveCause } : {}),
        },
      });
      if (invalidated) {
        dupIds.push(dup.id);
        invalidatedIds.push(dup.id);
        recall?.drop([dup.id]);
        if (journal) {
          const jEntry = journal.record({
            at: nowIso,
            kind: "merge",
            summary: `Merged duplicate memory [${dup.id}] into [${canonical.id}]`,
            memoryId: dup.id,
            causeMemoryId: canonical.id,
            episodeId,
            forgettable: false,
            restorable: true,
          });
          journalEntryIds.push(jEntry.id);
        }
      }
    }
    if (dupIds.length > 0) {
      mergedGroups.push({
        canonicalId: canonical.id,
        canonicalProvenance: canonicalProv,
        invalidatedDuplicateIds: dupIds,
        maxSimilarity: Number(maxSim.toFixed(4)),
      });
    }
  }
  return false;
}

export async function runTemporalSupersessionPhase(ctx: {
  memory: MemoryStore;
  recall: Recall | undefined;
  journal: DreamingJournal | null;
  episodeId: number | null;
  nowIso: string;
  queueReview: (ids: readonly string[], code: ReviewCode) => void;
  supersededIds: string[];
  invalidatedIds: string[];
  conflictsForOwner: DreamConflict[];
  reviewQueued: readonly DreamReviewItem[];
  journalEntryIds: string[];
}): Promise<void> {
  const {
    memory,
    recall,
    journal,
    episodeId,
    nowIso,
    queueReview,
    supersededIds,
    invalidatedIds,
    conflictsForOwner,
    reviewQueued,
    journalEntryIds,
  } = ctx;

  const remainingVerified = memory
    .all()
    .filter(
      (m) =>
        isActiveMemory(m) && !isHeldForReview(m) && isTrustedProvenance(inferProvenanceClass(m)),
    );
  /**
   * Newest first. An older entry that says the same thing as the newest is a duplicate and
   * is superseded; one that says something different is a contradiction and is queued for
   * the owner with both left valid.
   */
  const settleSameTier = async (newestFirst: readonly Memory[]): Promise<void> => {
    const [latest, ...older] = newestFirst;
    if (!latest) return;
    const disagreeing: string[] = [];
    for (const item of older) {
      if (item.pinned) continue;
      if (!sameBelief(latest, item)) {
        disagreeing.push(item.id);
        continue;
      }
      // Restored by the owner after a pass set it aside: both stand.
      if (memory.reviewDismissedBetween(latest.id, item.id)) continue;
      const setAside = { by: "dreaming", how: "superseded", causeId: latest.id } as const;
      if (await memory.invalidateFact(item.id, { episodeId, at: nowIso, setAside })) {
        supersededIds.push(item.id);
        invalidatedIds.push(item.id);
        recall?.drop([item.id]);
        if (journal) {
          const jEntry = journal.record({
            at: nowIso,
            kind: "supersede",
            summary: `Superseded redundant memory [${item.id}] with [${latest.id}]`,
            memoryId: item.id,
            causeMemoryId: latest.id,
            episodeId,
            forgettable: false,
            restorable: true,
          });
          journalEntryIds.push(jEntry.id);
        }
      }
    }
    if (disagreeing.length > 0) {
      queueReview([latest.id, ...disagreeing], "slot_disagreement");
    }
  };
  const bySlot = new Map<string, Memory[]>();
  for (const item of remainingVerified) {
    if (!item.subject || !item.field) continue;
    const key = `${item.namespace ?? ""}::${item.subject}::${item.field}`;
    const list = bySlot.get(key) ?? [];
    list.push(item);
    bySlot.set(key, list);
  }

  for (const group of bySlot.values()) {
    if (group.length < 2) continue;
    const sortedByTime = [...group].sort((a, b) =>
      (b.validFrom ?? b.updatedAt).localeCompare(a.validFrom ?? a.updatedAt),
    );
    const newest = sortedByTime[0];
    if (!newest) continue;
    const newestProv = inferProvenanceClass(newest);

    const ownerItems = sortedByTime.filter((m) => inferProvenanceClass(m) === "owner_direct");
    const inferredItems = sortedByTime.filter((m) => inferProvenanceClass(m) === "agent_inferred");

    if (ownerItems.length > 0 && inferredItems.length > 0) {
      const topOwner = ownerItems[0] as Memory;
      const topInferred = inferredItems[0] as Memory;
      const ownerTime = topOwner.validFrom ?? topOwner.updatedAt;
      const inferredTime = topInferred.validFrom ?? topInferred.updatedAt;

      if (inferredTime > ownerTime && !topOwner.pinned) {
        // Never allow agent_inferred to silently supersede owner_direct: escalate to owner,
        // unless the owner already said both may stand.
        if (!memory.reviewDismissedBetween(topOwner.id, topInferred.id)) {
          conflictsForOwner.push({
            ownerDirectId: topOwner.id,
            inferredId: topInferred.id,
            code: "inferred_vs_owner",
            reason: REVIEW_QUESTIONS.inferred_vs_owner,
          });
        }
        if (!sameBelief(topOwner, topInferred)) {
          queueReview([topOwner.id, topInferred.id], "inferred_vs_owner");
        }
      } else {
        // The owner's own newer or pinned word replaces older guesses about the same thing.
        for (const stale of inferredItems) {
          // A guess the owner restored after a pass set it aside stays.
          if (memory.reviewDismissedBetween(topOwner.id, stale.id)) continue;
          const setAside = {
            by: "dreaming",
            how: "replaced_by_owner",
            causeId: topOwner.id,
          } as const;
          if (await memory.invalidateFact(stale.id, { episodeId, at: nowIso, setAside })) {
            supersededIds.push(stale.id);
            invalidatedIds.push(stale.id);
            recall?.drop([stale.id]);
            if (journal) {
              const jEntry = journal.record({
                at: nowIso,
                kind: "supersede",
                summary: `Replaced inferred memory [${stale.id}] with owner note [${topOwner.id}]`,
                memoryId: stale.id,
                causeMemoryId: topOwner.id,
                episodeId,
                forgettable: false,
                restorable: true,
              });
              journalEntryIds.push(jEntry.id);
            }
          }
        }
      }
      // Older owner_direct entries: a restatement of the newest merges, a disagreement waits.
      await settleSameTier(ownerItems);
    } else if (newestProv === "owner_direct" || newestProv === "agent_inferred") {
      await settleSameTier(sortedByTime);
    }
  }

  // Mark every contradiction on the notes themselves so the owner sees it wherever they look
  // at memory. Nothing about the notes changes besides that mark.
  for (const item of reviewQueued) {
    await memory.flagForReview(item.ids, item.code, { at: nowIso });
  }
}

export async function runActrDecayAndLoopsPhase(ctx: {
  memory: MemoryStore;
  recall: Recall | undefined;
  journal: DreamingJournal | null;
  exclusion: ExclusionPolicy | null | undefined;
  openLoops: OpenLoopTracker | undefined;
  cleanOwnerTurns: readonly ArchivedTurn[];
  promotedMemoryIds: ReadonlySet<string>;
  actrDecayThreshold: number;
  actrMinAgeDays: number;
  episodeId: number | null;
  nowDate: Date;
  nowIso: string;
  nowMs: number;
  archivedByDecayIds: string[];
  invalidatedIds: string[];
  closedLoopIds: string[];
  journalEntryIds: string[];
}): Promise<number> {
  const {
    memory,
    recall,
    journal,
    exclusion,
    openLoops,
    cleanOwnerTurns,
    promotedMemoryIds,
    actrDecayThreshold,
    actrMinAgeDays,
    episodeId,
    nowDate,
    nowIso,
    nowMs,
    archivedByDecayIds,
    invalidatedIds,
    closedLoopIds,
    journalEntryIds,
  } = ctx;

  // Phase 3b (Dreaming 2.0 `SA-4`): ACT-R decay archival for stale, low-activation `agent_inferred`
  // noise while unconditionally preserving `owner_direct`, pinned, high-activation, review-flagged,
  // and owner-restored memories. NEVER deletes without a restorable set-aside & journal record!
  const activeForDecay = memory.all().filter((m) => isActiveMemory(m) && !isHeldForReview(m));
  for (const item of activeForDecay) {
    if (promotedMemoryIds.has(item.id)) continue;
    if (item.pinned === true) continue;
    if (item.reviewNeeded !== undefined) continue;
    if (item.reviewDismissed?.includes(ACTR_RESTORED_SENTINEL)) continue;
    const prov = inferProvenanceClass(item);
    // Strictly preserve ALL owner_direct (and user-edited / explicit) memories!
    if (prov !== "agent_inferred") continue;
    if (item.source === "explicit" || item.source === "user-edited") continue;
    if (exclusion?.isMemoryExcluded(item) === true) continue;

    const refMs = Date.parse(item.updatedAt || item.createdAt);
    if (!Number.isFinite(refMs)) continue;
    const ageDays = Math.max(0, (nowMs - refMs) / 86_400_000);
    if (ageDays < actrMinAgeDays) continue;

    const activation = computeActrActivation(item, nowMs);
    if (activation >= actrDecayThreshold) continue;

    const archived = await memory.invalidateFact(item.id, {
      episodeId,
      at: nowIso,
      setAside: {
        by: "dreaming",
        how: "actr_decay",
        causeId: "actr_decay",
      },
    });
    if (archived) {
      archivedByDecayIds.push(item.id);
      invalidatedIds.push(item.id);
      recall?.drop([item.id]);
      if (journal) {
        const jEntry = journal.record({
          at: nowIso,
          kind: "archive_decay",
          summary: `Archived stale inferred memory [${item.id}] via ACT-R decay (activation ${activation.toFixed(2)})`,
          memoryId: item.id,
          episodeId,
          activation,
          forgettable: false,
          restorable: true,
        });
        journalEntryIds.push(jEntry.id);
      }
    }
  }

  // Phase 3c (Dreaming 2.0 `SA-4`): Open-Loop auto-closure from strictly clean resolving owner turns.
  if (openLoops && cleanOwnerTurns.length > 0) {
    const resolvedLoops = await openLoops.autoCloseFromCleanTurns(cleanOwnerTurns, nowDate);
    for (const resolved of resolvedLoops) {
      closedLoopIds.push(resolved.loop.id);
      if (journal) {
        const jEntry = journal.record({
          at: nowIso,
          kind: "loop_closed",
          summary: `Auto-closed resolved open loop [${resolved.loop.id}]`,
          loopId: resolved.loop.id,
          episodeId,
          sourceTurnAt: resolved.sourceTurnAt,
          forgettable: false,
          restorable: true,
        });
        journalEntryIds.push(jEntry.id);
      }
    }
  }

  // Phase 4: Consolidate missing bi-temporal entity-graph edges for verified facts.
  let edgesConsolidated = 0;
  const activeEdges = memory.getEdges({
    includeInvalidated: false,
    includeQuarantined: false,
    includeOutsideTainted: false,
  });
  const factsWithEdges = new Set(
    activeEdges.map((e) => e.factId).filter((id): id is string => id !== null),
  );
  for (const item of memory.all()) {
    // A guess held for his review has no edge in her graph until he settles it.
    if (!isActiveMemory(item) || isHeldForReview(item)) continue;
    const prov = inferProvenanceClass(item);
    if (!isTrustedProvenance(prov)) continue;
    if (!item.subject || !item.field || !item.value) continue;
    if (factsWithEdges.has(item.id)) continue;
    await memory.addGraphEdge({
      sourceEntity: item.subject,
      relation: item.field,
      targetEntity: item.value,
      factId: item.id,
      namespace: item.namespace ?? "",
      provenanceClass: prov,
      sourceTurnId: item.sourceTurnId ?? null,
      validFrom: item.validFrom ?? item.createdAt,
      ingestedAt: nowIso,
      autonomous: true,
    });
    edgesConsolidated += 1;
  }

  return edgesConsolidated;
}

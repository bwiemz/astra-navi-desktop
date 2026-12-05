import { insertEpisodeRow } from "./episodeRows.ts";
import type { EpisodicGraph } from "./episodic.ts";
import { cosineSimilarity } from "./hygiene.ts";
import {
  detectMemoryPoisoning,
  inferProvenanceClass,
  isActiveMemory,
  isTrustedProvenance,
  isUntrustedOrLocalOnlyMemory,
  searchableText,
  REVIEW_QUESTIONS,
  type Memory,
  type MemoryStore,
  type ProvenanceClass,
  type ReviewCode,
} from "./memory.ts";
import { mayDisagree } from "./polarity.ts";
import type { Recall } from "./recall.ts";
import { unpackVector, type HerStore } from "./store.ts";

/**
 * Overnight / Idle "Dreaming" Memory Consolidation (Phase 2).
 *
 * Runs strictly when the user is away and no game is active (plus optional AC/thermal guards):
 * - Deduplicates and consolidates verified `owner_direct` / `agent_inferred` facts,
 *   bi-temporally invalidating redundant entries (`valid_until = now`, `invalidated_by_episode_id`).
 *   Only true duplicates merge: two notes where one denies the other ("allergic" against
 *   "not allergic") are a contradiction, however similar their embeddings.
 * - Never settles a contradiction itself. Notes that disagree (opposite polarity, or different
 *   values for one `(subject, field)`) all stay as they are and are marked "needs your
 *   review" for the owner. The one thing it does settle: an `agent_inferred` guess that the
 *   owner's own newer (or pinned) word has replaced.
 * - Materializes missing entity-graph edges for verified structured facts.
 * - NEVER promotes, consolidates, or merges `outside_tainted` entries (quarantines & skips them).
 * - NEVER modifies or overwrites the immutable human-authored `Owner Rules` block.
 */

export const DEFAULT_DREAM_MIN_IDLE_MINUTES = 15;
export const DEFAULT_DREAM_DEDUPE_COSINE = 0.92;
export const MAX_DREAM_GPU_TEMP_C = 72;
export const DEFAULT_DREAM_MAX_GPU_BUSY_PERCENT = 60;
export const DEFAULT_DREAM_MIN_FREE_VRAM_RATIO = 0.25;

export interface DreamingWindowState {
  enabled?: boolean;
  /** Strictly local-only: dreaming MUST NEVER run on cloud/off-machine inference. */
  localOnly?: boolean;
  /** True when the active inference target leaves the machine; dreaming must refuse. */
  inferenceLocalityLeavesMachine?: boolean;
  /** Must be true: dreaming runs ONLY when the user is away. */
  userAway: boolean;
  /** Must be false: dreaming NEVER runs while a game is active. */
  gameActive: boolean;
  /** Optional active conversation guard — never interrupt an active reply. */
  conversationActive?: boolean;
  /** Optional minutes away/idle; checked against `minIdleMinutes` when provided. */
  idleMinutes?: number;
  minIdleMinutes?: number;
  /**
   * What `userAway` was judged from: the desktop's idle time, how long the screen has been
   * locked, the time since the last chat (only when the desktop tells neither), or nothing.
   */
  idleSignal?: "desktop" | "screen-lock" | "last-chat" | "none";
  /** Optional power & thermal guards. */
  onAcPower?: boolean;
  gpuTempC?: number | null;
  cpuThrottled?: boolean;
  /** Optional GPU / VRAM yield guards. */
  vramYielded?: boolean;
  vramFreeBytes?: number | null;
  vramTotalBytes?: number | null;
  gpuBusyPercent?: number | null;
  minFreeVramRatio?: number;
  maxGpuBusyPercent?: number;
}

export interface DreamingGateDecision {
  allowed: boolean;
  reason: string;
}

export interface DreamMergeGroup {
  canonicalId: string;
  canonicalProvenance: ProvenanceClass;
  invalidatedDuplicateIds: string[];
  maxSimilarity: number;
}

/**
 * A newer guess that disagrees with the owner's own word, left for the owner. Like a review
 * item it holds ids and a fixed code only: the last report stays readable over
 * `dreaming.status`, so it must keep no words of a note the owner may since have forgotten
 * or excluded.
 */
export interface DreamConflict {
  ownerDirectId: string;
  inferredId: string;
  code: "inferred_vs_owner";
  /** The fixed question for `code`; never note text. */
  reason: string;
}

export interface DreamingRunDeps {
  window: DreamingWindowState;
  memory: MemoryStore;
  db?: HerStore;
  episodic?: EpisodicGraph;
  recall?: Recall;
  /** Optional precomputed vectors keyed by memory ID (falls back to SQLite `memory_vectors`). */
  vectors?: ReadonlyMap<string, Float32Array>;
  dedupeThreshold?: number;
  now?: () => Date;
}

/**
 * Notes found to disagree, left untouched and marked for the owner to settle. Only ids and a
 * fixed code are kept: no words from the notes, so forgetting or excluding one of them leaves
 * nothing of it behind in the other's mark.
 */
export interface DreamReviewItem {
  ids: string[];
  code: ReviewCode;
  /** The fixed question for `code`; never note text. */
  reason: string;
}

export interface DreamingReport {
  ran: boolean;
  localOnly: true;
  reason: string;
  episodeId: number | null;
  mergedGroups: DreamMergeGroup[];
  supersededIds: string[];
  invalidatedIds: string[];
  skippedOutsideTaintedIds: string[];
  quarantinedIds: string[];
  conflictsForOwner: DreamConflict[];
  /** Contradictions marked "needs your review" on the notes themselves. */
  reviewQueued: DreamReviewItem[];
  edgesConsolidated: number;
  vacuumed: boolean;
}

function normalizeKey(text: string): string {
  return (text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).join(" ");
}

/**
 * Two notes about one `(subject, field)` hold the same belief: same value, and nothing in the
 * words says otherwise ("I used to drive a Volvo" is not "I drive a Volvo").
 */
function sameBelief(a: Memory, b: Memory): boolean {
  const valueA = normalizeKey(a.value ?? a.text);
  const valueB = normalizeKey(b.value ?? b.text);
  return valueA === valueB && !mayDisagree(a.text, b.text);
}

/** Why the user counts as present, in words `dreaming.status` can show. */
function presenceReason(state: DreamingWindowState): string {
  const present = "Deferred: user is currently present (not away).";
  if (state.gameActive || state.conversationActive === true) return present;
  const wait = state.minIdleMinutes ?? 0;
  switch (state.idleSignal) {
    case "screen-lock":
      return `Deferred: this desktop does not report idle time, so dreaming waits until the screen has been locked for ${wait} minutes.`;
    case "last-chat":
      return `Deferred: this desktop reports neither idle time nor screen lock, so dreaming waits until ${wait} minutes after your last chat.`;
    case "none":
      return "Deferred: can't tell whether you're away: this desktop reports neither idle time nor screen lock, and there has been no chat since start, so you count as present.";
    default:
      return present;
  }
}

/** Evaluates whether overnight/idle Dreaming consolidation is permitted right now. */
export function canRunMemoryDreaming(state: DreamingWindowState): DreamingGateDecision {
  if (state.enabled === false) {
    return { allowed: false, reason: "Deferred: idle memory dreaming is disabled." };
  }
  if (state.inferenceLocalityLeavesMachine === true || state.localOnly === false) {
    return {
      allowed: false,
      reason: "Deferred: idle dreaming is strictly local-only and never runs on cloud inference.",
    };
  }
  if (!state.userAway) {
    return { allowed: false, reason: presenceReason(state) };
  }
  if (state.gameActive) {
    return { allowed: false, reason: "Deferred: a game is active." };
  }
  if (state.vramYielded === true) {
    return { allowed: false, reason: "Deferred: GPU VRAM is currently yielded." };
  }
  if (state.conversationActive) {
    return { allowed: false, reason: "Deferred: a conversation turn is actively running." };
  }
  if (state.onAcPower === false) {
    return { allowed: false, reason: "Deferred: system is on battery power." };
  }
  if (state.cpuThrottled) {
    return { allowed: false, reason: "Deferred: CPU package is thermally throttled." };
  }
  if (
    typeof state.gpuTempC === "number" &&
    Number.isFinite(state.gpuTempC) &&
    state.gpuTempC >= MAX_DREAM_GPU_TEMP_C
  ) {
    return {
      allowed: false,
      reason: `Deferred: GPU temperature (${state.gpuTempC}°C) is at or above ${MAX_DREAM_GPU_TEMP_C}°C.`,
    };
  }
  const maxGpuBusy = state.maxGpuBusyPercent ?? DEFAULT_DREAM_MAX_GPU_BUSY_PERCENT;
  if (
    typeof state.gpuBusyPercent === "number" &&
    Number.isFinite(state.gpuBusyPercent) &&
    state.gpuBusyPercent >= maxGpuBusy
  ) {
    return {
      allowed: false,
      reason: `Deferred: GPU utilization (${state.gpuBusyPercent}%) is at or above ${maxGpuBusy}%.`,
    };
  }
  const minFreeVramRatio = state.minFreeVramRatio ?? DEFAULT_DREAM_MIN_FREE_VRAM_RATIO;
  if (
    typeof state.vramFreeBytes === "number" &&
    typeof state.vramTotalBytes === "number" &&
    Number.isFinite(state.vramFreeBytes) &&
    Number.isFinite(state.vramTotalBytes) &&
    state.vramTotalBytes > 0 &&
    state.vramFreeBytes / state.vramTotalBytes < minFreeVramRatio
  ) {
    const pct = Math.round((state.vramFreeBytes / state.vramTotalBytes) * 100);
    return {
      allowed: false,
      reason: `Deferred: free GPU VRAM (${pct}%) is below dreaming VRAM yield budget (${Math.round(minFreeVramRatio * 100)}%).`,
    };
  }
  const minIdle = Math.max(0, state.minIdleMinutes ?? DEFAULT_DREAM_MIN_IDLE_MINUTES);
  if (
    typeof state.idleMinutes === "number" &&
    Number.isFinite(state.idleMinutes) &&
    state.idleMinutes < minIdle
  ) {
    return {
      allowed: false,
      reason: `Deferred: idle time (${state.idleMinutes} min) is below ${minIdle} min.`,
    };
  }
  return { allowed: true, reason: "User is away and no game is active; dreaming window verified." };
}

function provenanceRank(cls: ProvenanceClass): number {
  switch (cls) {
    case "owner_direct":
      return 3;
    case "agent_inferred":
      return 2;
    case "imported":
      return 1;
    case "peer_synced":
      return 1;
    case "outside_tainted":
      return 0;
  }
}

async function resolveVectors(
  memories: readonly Memory[],
  deps: DreamingRunDeps,
): Promise<Map<string, Float32Array>> {
  const vectors = new Map<string, Float32Array>();
  if (deps.vectors) {
    for (const [id, vec] of deps.vectors.entries()) vectors.set(id, vec);
  }
  if (deps.db && deps.db.isOpen && deps.db.hasTable("memory_vectors")) {
    const rows = deps.db.all<{ id: string; vector: Uint8Array }>(
      "SELECT id, vector FROM memory_vectors WHERE kind = 'passage'",
    );
    for (const row of rows) {
      if (vectors.has(row.id)) continue;
      const unpacked = unpackVector(row.vector, deps.db.getEncryptedStore());
      if (unpacked) vectors.set(row.id, unpacked);
    }
  }
  if (deps.recall) {
    const missing = memories.filter((m) => !vectors.has(m.id));
    if (missing.length > 0) {
      try {
        const embedded = await deps.recall.embedder.embed(
          missing.map((m) => searchableText(m)),
          "passage",
        );
        missing.forEach((m, idx) => {
          const vec = embedded[idx];
          if (vec) vectors.set(m.id, vec);
        });
      } catch {
        // Offline / embedder unavailable: exact-key and structured dedupe still proceeds cleanly.
      }
    }
  }
  return vectors;
}

/**
 * Executes one idle "Dreaming" consolidation pass when `canRunMemoryDreaming(window)` passes.
 */
export async function runMemoryDreaming(deps: DreamingRunDeps): Promise<DreamingReport> {
  const gate = canRunMemoryDreaming(deps.window);
  if (!gate.allowed) {
    return {
      ran: false,
      localOnly: true,
      reason: gate.reason,
      episodeId: null,
      mergedGroups: [],
      supersededIds: [],
      invalidatedIds: [],
      skippedOutsideTaintedIds: [],
      quarantinedIds: [],
      conflictsForOwner: [],
      reviewQueued: [],
      edgesConsolidated: 0,
      vacuumed: false,
    };
  }

  const nowDate = deps.now?.() ?? new Date();
  const nowIso = nowDate.toISOString();
  const threshold = deps.dedupeThreshold ?? DEFAULT_DREAM_DEDUPE_COSINE;
  const { memory } = deps;

  // Record a consolidation episode for full bi-temporal audit lineage.
  let episodeId: number | null = null;
  if (deps.episodic) {
    episodeId = deps.episodic.recordEpisode({
      at: nowIso,
      kind: "dream_consolidation",
      contextBucket: "idle:dreaming:memory_graph",
      activeApp: "memory_dreamer",
      mode: "away",
      summary: "Idle dreaming memory consolidation pass",
      provenanceClass: "agent_inferred",
    });
  } else if (deps.db && deps.db.isOpen && deps.db.hasTable("episodes")) {
    const db = deps.db;
    const enc = db.getEncryptedStore();
    const plainSummary = "Idle dreaming memory consolidation pass";
    episodeId = db.together(() =>
      insertEpisodeRow(db, enc, {
        at: nowIso,
        kind: "dream_consolidation",
        contextBucket: "idle:dreaming:memory_graph",
        activeApp: "memory_dreamer",
        mode: "away",
        summary: plainSummary,
        actionKey: "memory_dreamer",
        sourceTurnId: null,
        provenanceClass: "agent_inferred",
        validFrom: nowIso,
        ingestedAt: nowIso,
      }),
    );
  }

  const skippedOutsideTaintedIds: string[] = [];
  const quarantinedIds: string[] = [];
  const mergedGroups: DreamMergeGroup[] = [];
  const supersededIds: string[] = [];
  const invalidatedIds: string[] = [];
  const conflictsForOwner: DreamConflict[] = [];
  const reviewQueued: DreamReviewItem[] = [];
  const exclusion = memory.getExclusionPolicy();
  const queueReview = (ids: readonly string[], code: ReviewCode): void => {
    // An excluded note never takes part in a review, not even as the other half of one.
    const unique = [...new Set(ids)].filter((id) => {
      const item = memory.get(id);
      return item !== undefined && exclusion?.isMemoryExcluded(item) !== true;
    });
    if (unique.length < 2) return;
    // Pairs the owner already said may both stand are not asked about again.
    const open = unique.some((a, i) =>
      unique.slice(i + 1).some((b) => !memory.reviewDismissedBetween(a, b)),
    );
    if (!open) return;
    const key = [...unique].sort().join("|");
    if (reviewQueued.some((item) => [...item.ids].sort().join("|") === key)) return;
    reviewQueued.push({ ids: unique, code, reason: REVIEW_QUESTIONS[code] });
  };
  let edgesConsolidated = 0;

  // Phase 1: Isolate & quarantine any `outside_tainted` or sleeper-poisoned entries.
  // Never promote, merge, or consolidate them into verified memory.
  for (const item of memory.allHistory()) {
    const prov = inferProvenanceClass(item);
    if (prov === "outside_tainted") {
      skippedOutsideTaintedIds.push(item.id);
      if (item.quarantined !== true) {
        await memory.quarantine(
          item.id,
          "Quarantined by idle MemoryDreamer: outside_tainted entries are never promoted.",
          { at: nowIso },
        );
        deps.recall?.drop([item.id]);
        quarantinedIds.push(item.id);
      }
      continue;
    }
    if (isUntrustedOrLocalOnlyMemory(item)) {
      skippedOutsideTaintedIds.push(item.id);
      continue;
    }
    if (!isActiveMemory(item)) continue;
    if (prov !== "owner_direct") {
      const poison = detectMemoryPoisoning(item.text, item.points);
      if (poison.poisoned) {
        await memory.quarantine(
          item.id,
          `Quarantined by idle MemoryDreamer (${poison.category}): ${poison.reasons[0] ?? "policy violation"}`,
          { at: nowIso },
        );
        deps.recall?.drop([item.id]);
        quarantinedIds.push(item.id);
      }
    }
  }

  // Phase 2: Deduplicate verified `owner_direct` / `agent_inferred` active facts.
  const verifiedActive = memory
    .all()
    .filter((m) => isActiveMemory(m) && isTrustedProvenance(inferProvenanceClass(m)));
  const vectors = await resolveVectors(verifiedActive, deps);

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
  for (const canonical of ordered) {
    if (consumed.has(canonical.id)) continue;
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
        deps.recall?.drop([dup.id]);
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

  // Phase 3: Contradiction & temporal supersession hygiene over verified `(subject, field)` facts.
  const remainingVerified = memory
    .all()
    .filter((m) => isActiveMemory(m) && isTrustedProvenance(inferProvenanceClass(m)));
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
        deps.recall?.drop([item.id]);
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
            deps.recall?.drop([stale.id]);
          }
        }
      }
      // Older owner_direct entries: a restatement of the newest merges, a disagreement waits.
      await settleSameTier(ownerItems);
    } else if (newestProv === "owner_direct" || newestProv === "agent_inferred") {
      await settleSameTier(sortedByTime);
    }
  }

  // Phase 4: Consolidate missing bi-temporal entity-graph edges for verified facts.
  const activeEdges = memory.getEdges({
    includeInvalidated: false,
    includeQuarantined: false,
    includeOutsideTainted: false,
  });
  const factsWithEdges = new Set(
    activeEdges.map((e) => e.factId).filter((id): id is string => id !== null),
  );
  for (const item of memory.all()) {
    if (!isActiveMemory(item)) continue;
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

  // Mark every contradiction on the notes themselves so the owner sees it wherever they look
  // at memory. Nothing about the notes changes besides that mark.
  for (const item of reviewQueued) {
    await memory.flagForReview(item.ids, item.code, { at: nowIso });
  }

  // Synchronize any updated canonical metadata (hits/tags/invalidations) cleanly into SQLite v5.
  memory.syncToStore();

  let vacuumed = false;
  if (
    deps.db &&
    deps.db.isOpen &&
    (invalidatedIds.length > 0 || quarantinedIds.length > 0 || edgesConsolidated > 0)
  ) {
    deps.db.vacuum();
    vacuumed = true;
  }

  return {
    ran: true,
    localOnly: true,
    reason: gate.reason,
    episodeId,
    mergedGroups,
    supersededIds,
    invalidatedIds: [...new Set(invalidatedIds)],
    skippedOutsideTaintedIds,
    quarantinedIds,
    conflictsForOwner,
    reviewQueued,
    edgesConsolidated,
    vacuumed,
  };
}

/** Stateful wrapper for scheduling / triggering idle overnight Dreaming passes cleanly. */
export class MemoryDreamer {
  private readonly deps: Omit<DreamingRunDeps, "window">;
  private lastReport: DreamingReport | null = null;

  constructor(deps: Omit<DreamingRunDeps, "window">) {
    this.deps = deps;
  }

  get latestReport(): DreamingReport | null {
    return this.lastReport;
  }

  async dream(window: DreamingWindowState): Promise<DreamingReport> {
    // Set-aside notes past their keeping time are forgotten on every tick, whether or not the
    // pass itself may run: forgetting them is not dreaming work, and must not wait for it.
    await this.purgeExpiredSetAside();
    const report = await runMemoryDreaming({
      ...this.deps,
      window,
    });
    this.lastReport = report;
    return report;
  }

  /**
   * Forgets every set-aside note whose `SET_ASIDE_KEEP_DAYS` are over (see
   * `MemoryStore.purgeExpiredSetAside`) and takes it out of recall. A failure is left for the
   * next tick; it never stops a pass. Returns the ids forgotten.
   */
  async purgeExpiredSetAside(): Promise<string[]> {
    try {
      const purged = await this.deps.memory.purgeExpiredSetAside(this.deps.now?.() ?? new Date());
      if (purged.length > 0) this.deps.recall?.drop(purged);
      return purged;
    } catch {
      return [];
    }
  }
}

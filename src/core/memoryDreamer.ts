import { performance } from "node:perf_hooks";
import type { ArchivedTurn } from "./archive.ts";
import {
  DreamingJournal,
  buildTripleFingerprint,
} from "./dreamingJournal.ts";
import { insertEpisodeRow } from "./episodeRows.ts";
import type { ExclusionPolicy } from "./exclusionPolicy.ts";
import {
  detectMemoryPoisoning,
  inferProvenanceClass,
  isActiveMemory,
  isHeldForReview,
  isTrustedProvenance,
  isUntrustedOrLocalOnlyMemory,
  normalizeField,
  REVIEW_QUESTIONS,
  UNTRUSTED_DREAMING_SOURCE_KINDS,
  type ReviewCode,
  type TurnSourceKind,
} from "./memory.ts";
import {
  promoteSleepTimeSkillsPhase,
  runSleepTimeDistillationPhase,
  runTripleBackfillPhase,
} from "./memoryDreamer/backfillPhases.ts";
import {
  runActrDecayAndLoopsPhase,
  runDedupePhase,
  runTemporalSupersessionPhase,
} from "./memoryDreamer/consolidationPhases.ts";
import {
  runAmemAndSynonymyPhase,
  runStaleConflictDetectionPhase,
} from "./memoryDreamer/graphAndStalePhases.ts";
import {
  cleanTripleValue,
  DEFAULT_ACTR_DECAY_THRESHOLD,
  DEFAULT_ACTR_MIN_AGE_DAYS,
  DEFAULT_AMEM_NEIGHBOR_COSINE,
  DEFAULT_DREAM_DEDUPE_COSINE,
  DEFAULT_DREAM_MAX_GPU_BUSY_PERCENT,
  DEFAULT_DREAM_MIN_FREE_VRAM_RATIO,
  DEFAULT_DREAM_MIN_IDLE_MINUTES,
  DEFAULT_STALE_CONTRADICTION_THRESHOLD,
  MAX_DREAM_GPU_TEMP_C,
  OWNED_PROFILE_FIELDS,
  presenceReason,
  QUESTION_OR_HYPOTHETICAL_RE,
  resolveMaybeGetter,
  resolveVectors,
  unlessStopped,
} from "./memoryDreamer/helpers.ts";
import type {
  DreamConflict,
  DreamingEligibilityRecord,
  DreamingGateDecision,
  DreamingReport,
  DreamingRunDeps,
  DreamingWindowState,
  DreamMergeGroup,
  DreamPromotedTriple,
  DreamReviewItem,
  DreamSleepTimeLesson,
  ExtractedOwnerTriple,
  MemoryDreamerDeps,
  MemoryDreamerWiredDependencies,
  StaleConflictPairSummary,
} from "./memoryDreamer/types.ts";
import { deriveProvenanceEnvelope, formatProvenanceBadge } from "./memoryProvenance.ts";
import { verifyMemoryWriteEntailment } from "./runtimeTruth.ts";
import { withoutSecrets } from "./secrets.ts";
import {
  buildTier1PrecomputedCoreBrief,
  extractMultilingualSleepInsightsFromTurn,
  type StaleConflictDecision,
  type StaleConflictDiffItem,
} from "./sleepTimeDreaming.ts";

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

export {
  DEFAULT_DREAM_MIN_IDLE_MINUTES,
  DEFAULT_DREAM_DEDUPE_COSINE,
  MAX_DREAM_GPU_TEMP_C,
  DEFAULT_DREAM_MAX_GPU_BUSY_PERCENT,
  DEFAULT_DREAM_MIN_FREE_VRAM_RATIO,
  DEFAULT_ACTR_DECAY_THRESHOLD,
  DEFAULT_ACTR_MIN_AGE_DAYS,
  DEFAULT_AMEM_NEIGHBOR_COSINE,
  DEFAULT_STALE_CONTRADICTION_THRESHOLD,
};

export type {
  StaleConflictPairSummary,
  DreamingEligibilityRecord,
  ExtractedOwnerTriple,
  DreamPromotedTriple,
  DreamingWindowState,
  DreamingGateDecision,
  DreamMergeGroup,
  DreamConflict,
  DreamSleepTimeLesson,
  DreamingRunDeps,
  DreamReviewItem,
  DreamingReport,
  MemoryDreamerDeps,
  MemoryDreamerWiredDependencies,
};

/**
 * HARD BAN (`SA-4` MINJA poisoning defense):
 * Returns `false` for ANY row where `tainted || audioTaint || contextPulseTaint || visualTaint || outside`
 * is true, OR `sourceKind` is `"passive_os_event" | "imported" | "peer_synced" | "vault_rag"`,
 * OR `provenanceClass` is `"outside_tainted" | "passive_os_event" | "imported" | "peer_synced"`,
 * OR `passiveOsEvent` / `quarantined` / `untrusted` / `connectorKind` is present.
 */
export function isCleanForDreamingPromotion(record: DreamingEligibilityRecord): boolean {
  if (
    record.tainted === true ||
    record.audioTaint === true ||
    record.contextPulseTaint === true ||
    record.visualTaint === true ||
    record.outside === true ||
    record.passiveOsEvent === true ||
    record.quarantined === true ||
    record.trust === "untrusted" ||
    record.connectorKind !== undefined
  ) {
    return false;
  }
  if (record.sourceKind !== undefined) {
    if (UNTRUSTED_DREAMING_SOURCE_KINDS.has(record.sourceKind as TurnSourceKind)) {
      return false;
    }
    if (
      record.sourceKind === "passive_os_event" ||
      record.sourceKind === "imported" ||
      record.sourceKind === "peer_synced" ||
      record.sourceKind === "vault_rag"
    ) {
      return false;
    }
  }
  if (
    record.provenanceClass === "outside_tainted" ||
    record.provenanceClass === "passive_os_event" ||
    record.provenanceClass === "imported" ||
    record.provenanceClass === "peer_synced"
  ) {
    return false;
  }
  return true;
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

/**
 * Deterministically extracts structured `(subject, field, value)` triples strictly from
 * CLEAN owner chat turns (`SA-4`). Rejects ALL tainted turns, banned `sourceKind`s,
 * questions/hypotheticals, poisoned payloads, secrets, and excluded topics.
 */
export function extractOwnerTriplesFromTurn(
  turn: ArchivedTurn,
  exclusionPolicy?: ExclusionPolicy | null,
): ExtractedOwnerTriple[] {
  if (!isCleanForDreamingPromotion(turn)) return [];
  if (turn.sourceKind !== undefined && turn.sourceKind !== "owner_chat") return [];
  const rawSaid = turn.said.trim();
  if (!rawSaid || rawSaid.length > 700) return [];
  if (detectMemoryPoisoning(rawSaid, [turn.reply]).poisoned) return [];

  const sentences = rawSaid
    .split(/(?<=[.!?])\s+|\n+|\s+and\s+(?=my\b|i(?:'m|'ve|'ll|\s+(?:live|am|work|use|prefer|moved))\b)/i)
    .map((s) => s.trim())
    .filter((s) => s.length >= 6 && !s.endsWith("?") && !QUESTION_OR_HYPOTHETICAL_RE.test(s));

  const out: ExtractedOwnerTriple[] = [];
  const seen = new Set<string>();

  const pushCandidate = (
    rawField: string,
    rawVal: string,
    kind: "fact" | "preference" | "profile",
    confidence: number,
    textBuilder: (val: string) => string,
  ): void => {
    const field = normalizeField(rawField);
    const value = cleanTripleValue(rawVal);
    if (!field || value.length < 2 || value.length > 80) return;
    if (field === "owner_rules" || field === "owner_rule") return;
    if (withoutSecrets(value) !== value) return;
    if (!verifyMemoryWriteEntailment(value, rawSaid).entailed) return;
    const text = textBuilder(value);
    if (detectMemoryPoisoning(text, [field, value]).poisoned) return;
    if (
      exclusionPolicy?.isMemoryExcluded({
        subject: "owner",
        field,
        value,
        text,
        tags: ["dreaming-triple", field],
      })
    ) {
      return;
    }
    const fingerprint = buildTripleFingerprint("owner", field, value);
    if (seen.has(fingerprint)) return;
    seen.add(fingerprint);
    out.push({
      subject: "owner",
      field,
      value,
      text,
      kind,
      confidence,
      sourceTurnAt: turn.at,
      fingerprint,
    });
  };

  for (const sentence of sentences) {
    const favMatch =
      /\bmy\s+(?:favorite|favourite|preferred)\s+([a-z][a-z0-9 _-]{1,24}?)\s+is\s+([^.!?;,\n]{2,80})/i.exec(
        sentence,
      );
    if (favMatch?.[1] && favMatch[2]) {
      const slot = normalizeField(favMatch[1]);
      if (slot) {
        pushCandidate(
          `favorite_${slot}`,
          favMatch[2],
          "preference",
          0.9,
          (v) => `Owner's favorite ${slot.replaceAll("_", " ")} is ${v}.`,
        );
      }
      continue;
    }

    const myFieldMatch =
      /\bmy\s+(?:primary\s+|main\s+|current\s+)?([a-z][a-z ]{1,24}?)\s+is\s+([^.!?;,\n]{2,80})/i.exec(
        sentence,
      );
    if (myFieldMatch?.[1] && myFieldMatch[2]) {
      const slot = normalizeField(myFieldMatch[1]);
      if (OWNED_PROFILE_FIELDS.has(slot)) {
        const kind =
          slot === "editor" || slot === "ide" || slot === "tea" || slot === "coffee" || slot === "drink" || slot === "food" || slot === "color" || slot === "colour" || slot === "music"
            ? "preference"
            : "profile";
        pushCandidate(
          slot,
          myFieldMatch[2],
          kind,
          0.9,
          (v) => `Owner's ${slot.replaceAll("_", " ")} is ${v}.`,
        );
      }
      continue;
    }

    const liveMatch = /\bi\s+(?:live\s+in|am\s+based\s+in|moved\s+to)\s+([A-Za-z][A-Za-z0-9 .'-]{1,60})/i.exec(
      sentence,
    );
    if (liveMatch?.[1]) {
      pushCandidate("city", liveMatch[1], "profile", 0.9, (v) => `Owner lives in ${v}.`);
      continue;
    }

    const employerMatch = /\bi\s+work\s+at\s+([A-Za-z0-9][A-Za-z0-9 .&'-]{1,60})/i.exec(sentence);
    if (employerMatch?.[1]) {
      pushCandidate("employer", employerMatch[1], "profile", 0.88, (v) => `Owner works at ${v}.`);
      continue;
    }

    const roleMatch = /\bi\s+work\s+as\s+(?:an?\s+)?([A-Za-z][A-Za-z0-9 .&/-]{1,60})/i.exec(sentence);
    if (roleMatch?.[1]) {
      pushCandidate("role", roleMatch[1], "profile", 0.88, (v) => `Owner works as ${v}.`);
      continue;
    }

    const allergyMatch = /\bi(?:'m|\s+am)\s+allergic\s+to\s+([^.!?;,\n]{2,60})/i.exec(sentence);
    if (allergyMatch?.[1]) {
      pushCandidate("allergy", allergyMatch[1], "profile", 0.92, (v) => `Owner is allergic to ${v}.`);
      continue;
    }

    const useAsMatch =
      /\bi\s+use\s+([A-Za-z0-9][A-Za-z0-9 .+#_-]{1,40})\s+as\s+my\s+(?:primary\s+|main\s+)?(editor|ide|browser|shell|terminal|os|operating system)\b/i.exec(
        sentence,
      );
    if (useAsMatch?.[1] && useAsMatch[2]) {
      const slot = normalizeField(useAsMatch[2]);
      pushCandidate(
        slot,
        useAsMatch[1],
        "preference",
        0.86,
        (v) => `Owner uses ${v} as primary ${slot.replaceAll("_", " ")}.`,
      );
      continue;
    }

    const callMeMatch = /\bcall\s+me\s+([A-Za-z][A-Za-z0-9 .'-]{1,40})/i.exec(sentence);
    if (callMeMatch?.[1]) {
      pushCandidate("nickname", callMeMatch[1], "profile", 0.9, (v) => `Owner prefers to be called ${v}.`);
      continue;
    }

    const preferMatch = /\bi\s+prefer\s+([^.!?;,\n]{3,80})/i.exec(sentence);
    if (preferMatch?.[1]) {
      pushCandidate("preference", preferMatch[1], "preference", 0.82, (v) => `Owner prefers ${v}.`);
    }
  }

  // Letta Sleep-Time Compute (H2.1b): also extract JA/ZH/EN multilingual semantic triples.
  const multilingual = extractMultilingualSleepInsightsFromTurn(turn, exclusionPolicy);
  for (const mt of multilingual.triples) {
    if (seen.has(mt.fingerprint)) continue;
    seen.add(mt.fingerprint);
    out.push({
      subject: mt.subject,
      field: mt.field,
      value: mt.value,
      text: mt.text,
      kind: mt.kind,
      confidence: mt.confidence,
      sourceTurnAt: mt.sourceTurnAt,
      fingerprint: mt.fingerprint,
    });
  }

  return out;
}

/** The report of a pass that was not begun. */
function didNotRun(reason: string): DreamingReport {
  return {
    ran: false,
    localOnly: true,
    reason,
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
    promotedTriples: [],
    archivedByDecayIds: [],
    closedLoopIds: [],
    skippedTaintedTurns: 0,
    journalEntryIds: [],
    sleepTimeLessons: [],
    multilingualTriplesCount: 0,
    aMemNeighborLinksAdded: 0,
    synonymyEdgesMaterialized: 0,
    staleConflictsQueued: 0,
    staleConflictPairs: [],
    tier1BriefPrecomputed: false,
    tier1BriefIncludedCount: 0,
    haltedForGameMode: false,
  };
}

/**
 * Executes one idle "Dreaming" consolidation pass when `canRunMemoryDreaming(window)` passes.
 */
export async function runMemoryDreaming(deps: DreamingRunDeps): Promise<DreamingReport> {
  const gate = canRunMemoryDreaming(deps.window);
  if (!gate.allowed) {
    return didNotRun(gate.reason);
  }

  let haltObservedAtMs: number | null = null;
  const onAbort = (): void => {
    if (haltObservedAtMs === null) haltObservedAtMs = performance.now();
  };
  if (deps.signal?.aborted) {
    onAbort();
  } else {
    deps.signal?.addEventListener("abort", onAbort, { once: true });
  }
  const shouldHalt = (): boolean => {
    if (deps.signal?.aborted === true || deps.isGameActive?.() === true) {
      if (haltObservedAtMs === null) haltObservedAtMs = performance.now();
      return true;
    }
    return false;
  };
  const yieldAndCheckHalt = async (): Promise<boolean> => {
    if (shouldHalt()) return true;
    await new Promise<void>((resolve) => setImmediate(resolve));
    return shouldHalt();
  };

  const nowDate = deps.now?.() ?? new Date();
  const nowIso = nowDate.toISOString();
  const nowMs = nowDate.getTime();
  const threshold = deps.dedupeThreshold ?? DEFAULT_DREAM_DEDUPE_COSINE;
  const actrDecayThreshold = deps.actrDecayThreshold ?? DEFAULT_ACTR_DECAY_THRESHOLD;
  const actrMinAgeDays = Math.max(0, deps.actrMinAgeDays ?? DEFAULT_ACTR_MIN_AGE_DAYS);
  const { memory } = deps;
  const journal =
    deps.journal ?? (deps.db && deps.db.isOpen ? new DreamingJournal(deps.db, { now: () => nowDate }) : null);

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
  const promotedTriples: DreamPromotedTriple[] = [];
  const promotedMemoryIds = new Set<string>();
  const archivedByDecayIds: string[] = [];
  const closedLoopIds: string[] = [];
  const journalEntryIds: string[] = [];
  const sleepTimeLessons: DreamSleepTimeLesson[] = [];
  let multilingualTriplesCount = 0;
  let skippedTaintedTurns = 0;
  let aMemNeighborLinksAdded = 0;
  let synonymyEdgesMaterialized = 0;
  const staleConflictPairs: StaleConflictPairSummary[] = [];
  const staleConflictPairKeys = new Set<string>();
  let tier1BriefPrecomputed = false;
  let tier1BriefIncludedCount = 0;
  const recordStalePair = (
    ownerNoteId: string,
    challengerNoteId: string,
    contradictionScore: number,
    reasonCode: ReviewCode,
  ): void => {
    const key = `${ownerNoteId}|${challengerNoteId}`;
    if (staleConflictPairKeys.has(key)) return;
    staleConflictPairKeys.add(key);
    staleConflictPairs.push({
      ownerNoteId,
      challengerNoteId,
      contradictionScore: Number(Math.max(0, Math.min(1, contradictionScore)).toFixed(4)),
      reasonCode,
    });
  };
  let edgesConsolidated = 0;
  const buildReport = (haltedForGameMode: boolean, vacuumed: boolean): DreamingReport => {
    deps.signal?.removeEventListener("abort", onAbort);
    const haltLatencyMs =
      haltedForGameMode && haltObservedAtMs !== null
        ? Number(Math.max(0, performance.now() - haltObservedAtMs).toFixed(2))
        : undefined;
    return {
      ran: true,
      localOnly: true,
      reason: haltedForGameMode
        ? "Halted cleanly: Game Mode became active during idle dreaming."
        : gate.reason,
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
      promotedTriples,
      archivedByDecayIds,
      closedLoopIds,
      skippedTaintedTurns,
      journalEntryIds,
      sleepTimeLessons,
      multilingualTriplesCount,
      aMemNeighborLinksAdded,
      synonymyEdgesMaterialized,
      staleConflictsQueued: staleConflictPairs.length,
      staleConflictPairs,
      tier1BriefPrecomputed,
      tier1BriefIncludedCount,
      haltedForGameMode,
      ...(haltLatencyMs !== undefined ? { haltLatencyMs } : {}),
    };
  };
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

  // Phase 1: Isolate & quarantine any `outside_tainted` or sleeper-poisoned entries.
  // Never promote, merge, or consolidate them into verified memory.
  const allHistoryItems = memory.allHistory();
  for (let idx = 0; idx < allHistoryItems.length; idx += 1) {
    if (shouldHalt()) return buildReport(true, false);
    if (idx > 0 && idx % 16 === 0 && (await yieldAndCheckHalt())) {
      return buildReport(true, false);
    }
    const item = allHistoryItems[idx];
    if (!item) continue;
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
    if (isUntrustedOrLocalOnlyMemory(item) || !isCleanForDreamingPromotion(item)) {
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

  // Phase 1b (Dreaming 2.0 `SA-4`): Clean-only structured `(subject, field, value)` triple backfill.
  const candidateTurns: readonly ArchivedTurn[] =
    deps.turns ?? (deps.archive ? deps.archive.latest(200) : []);
  const cleanOwnerTurns: ArchivedTurn[] = [];
  for (const turn of candidateTurns) {
    if (!isCleanForDreamingPromotion(turn) || (turn.sourceKind !== undefined && turn.sourceKind !== "owner_chat")) {
      skippedTaintedTurns += 1;
      continue;
    }
    cleanOwnerTurns.push(turn);
  }

  if (
    await runTripleBackfillPhase({
      memory,
      cleanOwnerTurns,
      exclusion,
      journal,
      episodeId,
      nowIso,
      extractTriples: extractOwnerTriplesFromTurn,
      promotedMemoryIds,
      journalEntryIds,
      promotedTriples,
      shouldHalt,
      yieldAndCheckHalt,
    })
  ) {
    return buildReport(true, false);
  }

  // Phase 1c (H2.1b Letta Sleep-Time Compute): multilingual (EN/JA/ZH) distillation.
  if (shouldHalt()) return buildReport(true, false);
  const { sleepTimeDistiller, signal } = deps;
  const sleepRes = await runSleepTimeDistillationPhase({
    memory,
    cleanOwnerTurns,
    exclusion,
    journal,
    episodeId,
    nowIso,
    window: deps.window,
    sleepTimeDistiller:
      sleepTimeDistiller &&
      ((turns) => unlessStopped(signal, sleepTimeDistiller(turns, signal))),
    promotedMemoryIds,
    journalEntryIds,
    promotedTriples,
    sleepTimeLessons,
    shouldHalt,
  });
  multilingualTriplesCount = sleepRes.multilingualTriplesCount;
  if (sleepRes.halted || shouldHalt()) {
    return buildReport(true, false);
  }

  // Phase 2: Deduplicate verified `owner_direct` / `agent_inferred` active facts.
  if (shouldHalt()) return buildReport(true, false);
  const verifiedActive = memory
    .all()
    .filter(
      (m) =>
        isActiveMemory(m) && !isHeldForReview(m) && isTrustedProvenance(inferProvenanceClass(m)),
    );
  const vectors = await resolveVectors(verifiedActive, deps);
  if (shouldHalt()) return buildReport(true, false);

  if (
    await runDedupePhase({
      memory,
      recall: deps.recall,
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
    })
  ) {
    return buildReport(true, false);
  }

  // Phase 3: Contradiction & temporal supersession hygiene over verified `(subject, field)` facts.
  await runTemporalSupersessionPhase({
    memory,
    recall: deps.recall,
    journal,
    episodeId,
    nowIso,
    queueReview,
    supersededIds,
    invalidatedIds,
    conflictsForOwner,
    reviewQueued,
    journalEntryIds,
  });

  // Phases 3b–4: ACT-R decay archival, open-loop auto-closure, and missing entity-graph edges.
  edgesConsolidated = await runActrDecayAndLoopsPhase({
    memory,
    recall: deps.recall,
    journal,
    exclusion,
    openLoops: deps.openLoops,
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
  });

  // Synchronize any updated canonical metadata (hits/tags/invalidations) cleanly into SQLite v7.
  memory.syncToStore();
  if (shouldHalt()) return buildReport(true, false);

  // Phases 4b–4c (v7.1): A-MEM neighbor linking and dense HippoRAG-2 synonymy edges.
  const graphRes = await runAmemAndSynonymyPhase({
    memory,
    db: deps.db,
    memoryOs: deps.memoryOs,
    exclusion,
    vectors,
    aMemNeighborCosine: deps.aMemNeighborCosine,
    synonymyMinCosine: deps.synonymyMinCosine,
    isClean: isCleanForDreamingPromotion,
    shouldHalt,
    yieldAndCheckHalt,
  });
  aMemNeighborLinksAdded = graphRes.aMemNeighborLinksAdded;
  synonymyEdgesMaterialized = graphRes.synonymyEdgesMaterialized;
  if (graphRes.halted || shouldHalt()) return buildReport(true, false);

  // Phase 4d (v7.1): STALE implicit-conflict flagging to Owner Conflict Review.
  if (
    await runStaleConflictDetectionPhase({
      memory,
      exclusion,
      vectors,
      reviewQueued,
      staleConflictPairKeys,
      staleContradictionThreshold: deps.staleContradictionThreshold,
      crossLingualVerifier: deps.crossLingualVerifier,
      nowIso,
      isClean: isCleanForDreamingPromotion,
      recordStalePair,
      queueReview,
      shouldHalt,
      yieldAndCheckHalt,
    })
  ) {
    return buildReport(true, false);
  }
  if (shouldHalt()) return buildReport(true, false);

  // Phase 4e (v7.1): Pre-compute Tier-1 Core working brief during idle dreaming (`0 ms` interactive cost).
  const coreBrief = buildTier1PrecomputedCoreBrief(memory.all(), {
    exclusionPolicy: exclusion,
    nowIso,
  });
  if (coreBrief.brief.length > 0) {
    tier1BriefPrecomputed = true;
    tier1BriefIncludedCount = coreBrief.includedIds.length;
    if (deps.memoryOs) {
      try {
        await deps.memoryOs.upsertPrecomputedCoreBrief(
          coreBrief.brief,
          nowIso,
          coreBrief.includedIds,
        );
      } catch {
        // Non-fatal: Memory OS write skipped cleanly if locked/unattached.
      }
    }
  }
  if (shouldHalt()) return buildReport(true, false);

  // Promote verified sleep-time procedural lessons into Memory OS Tier 4 / Dreaming 3.0.
  if (
    await promoteSleepTimeSkillsPhase({
      sleepTimeLessons,
      memoryOs: deps.memoryOs,
      dreaming3: deps.dreaming3,
      immutableEvaluatorGate: deps.immutableEvaluatorGate,
      shouldHalt,
    })
  ) {
    return buildReport(true, false);
  }

  let vacuumed = false;
  if (
    !shouldHalt() &&
    deps.db &&
    deps.db.isOpen &&
    (invalidatedIds.length > 0 ||
      quarantinedIds.length > 0 ||
      edgesConsolidated > 0 ||
      promotedTriples.length > 0)
  ) {
    deps.db.vacuum();
    vacuumed = true;
  }

  return buildReport(shouldHalt(), vacuumed);
}

/** Stateful wrapper for scheduling / triggering idle overnight Dreaming passes cleanly. */
export class MemoryDreamer {
  private readonly deps: MemoryDreamerDeps;
  private readonly journal: DreamingJournal;
  private lastReport: DreamingReport | null = null;
  /** Each pass under way, by what stops it. */
  private readonly passes = new Map<AbortController, Promise<unknown>>();
  /** While above 0, no pass begins (`whileStill`). */
  private holds = 0;
  private liveGameActive = false;
  private precomputedTier1Brief: string | null = null;
  private readonly conflictScores = new Map<string, number>();

  constructor(deps: MemoryDreamerDeps) {
    this.deps = deps;
    this.journal = deps.journal ?? new DreamingJournal(deps.db, { now: deps.now });
  }

  get latestReport(): DreamingReport | null {
    return this.lastReport;
  }

  getJournal(): DreamingJournal {
    return this.journal;
  }

  /** Signals a live Game Mode transition; immediately preempts any running dreaming pass (`< 500 ms`). */
  notifyGameModeChange(active: boolean): void {
    this.liveGameActive = active;
    if (active) this.abortActivePass();
  }

  /** Cooperatively cancels any currently running dreaming pass. */
  abortActivePass(): void {
    for (const stop of this.passes.keys()) stop.abort();
  }

  /**
   * Does `work`, which takes words out of her memory, while no pass runs: one under way read
   * them when it began, and would write what it made of them after they are gone. It is stopped
   * first, and none begins until `work` is done.
   */
  async whileStill<T>(work: () => Promise<T>): Promise<T> {
    this.holds += 1;
    try {
      this.abortActivePass();
      await Promise.allSettled(this.passes.values());
      this.clearVolatileState();
      return await work();
    } finally {
      this.holds -= 1;
    }
  }

  /** Returns the idle-precomputed Tier-1 Core working brief (`0 ms` interactive cost). */
  getPrecomputedTier1Brief(): string | null {
    const memoryOs = resolveMaybeGetter(this.deps.memoryOs) ?? null;
    return memoryOs?.getPrecomputedCoreBrief() ?? this.precomputedTier1Brief;
  }

  /** Clears cached brief & conflict scores (call on vault lock / privacy erasure). */
  clearVolatileState(): void {
    this.precomputedTier1Brief = null;
    this.conflictScores.clear();
    // What names a thing by its words; the rest of the report is ids, codes and counts.
    if (this.lastReport) {
      this.lastReport = { ...this.lastReport, promotedTriples: [], sleepTimeLessons: [] };
    }
  }

  /**
   * Lists active STALE Owner Conflict Review diffs on demand from `MemoryStore`.
   * Forgotten or excluded notes automatically disappear with zero lingering plaintext.
   */
  listStaleConflicts(namespace?: string): StaleConflictDiffItem[] {
    const needing = this.deps.memory.needingReview(namespace);
    const seenPairs = new Set<string>();
    const items: StaleConflictDiffItem[] = [];

    for (const entry of needing) {
      for (const other of entry.conflictsWith) {
        const pairKey =
          entry.memory.id < other.id
            ? `${entry.memory.id}|${other.id}`
            : `${other.id}|${entry.memory.id}`;
        if (seenPairs.has(pairKey)) continue;
        seenPairs.add(pairKey);

        const provA = inferProvenanceClass(entry.memory);
        const provB = inferProvenanceClass(other);
        let ownerNote = entry.memory;
        let challengerNote = other;
        if (provB === "owner_direct" && provA !== "owner_direct") {
          ownerNote = other;
          challengerNote = entry.memory;
        } else if (
          provA === provB &&
          ((other.pinned && !entry.memory.pinned) ||
            (other.createdAt < entry.memory.createdAt && !entry.memory.pinned))
        ) {
          ownerNote = other;
          challengerNote = entry.memory;
        }

        const ownerProv = inferProvenanceClass(ownerNote);
        const challengerProv = inferProvenanceClass(challengerNote);
        const scoreKey = `${ownerNote.id}|${challengerNote.id}`;
        const revScoreKey = `${challengerNote.id}|${ownerNote.id}`;
        const contradictionScore =
          this.conflictScores.get(scoreKey) ??
          this.conflictScores.get(revScoreKey) ??
          (entry.code === "slot_disagreement" ? 0.92 : 0.85);

        items.push({
          ownerNoteId: ownerNote.id,
          challengerNoteId: challengerNote.id,
          ownerText: ownerNote.text,
          challengerText: challengerNote.text,
          ownerBadge: formatProvenanceBadge(deriveProvenanceEnvelope(ownerNote)),
          challengerBadge: formatProvenanceBadge(deriveProvenanceEnvelope(challengerNote)),
          ownerProvenanceClass: ownerProv,
          challengerProvenanceClass: challengerProv,
          contradictionScore,
          reasonCode: entry.code,
          question: entry.question,
          detectedAt: entry.flaggedAt,
          status: "open",
        });
      }
    }

    return items.sort((a, b) => b.detectedAt.localeCompare(a.detectedAt));
  }

  /**
   * Resolves a STALE Owner Conflict Review item per explicit owner choice:
   * - `"accept"`: adopts the challenger as owner-confirmed and supersedes the old owner note.
   * - `"keep_owner"`: preserves the `[OWNER:told]` note untouched and sets the challenger aside.
   * - `"dismiss"`: keeps both notes and records pair dismissal so dreaming does not re-flag them.
   */
  async resolveStaleConflict(
    ownerNoteId: string,
    challengerNoteId: string,
    decision: StaleConflictDecision,
  ): Promise<{ resolved: boolean; decision: StaleConflictDecision; setAsideIds: string[] }> {
    if (!ownerNoteId || !challengerNoteId || ownerNoteId === challengerNoteId) {
      return { resolved: false, decision, setAsideIds: [] };
    }
    const owner = this.deps.memory.get(ownerNoteId);
    const challenger = this.deps.memory.get(challengerNoteId);
    if (!owner || !challenger) {
      return { resolved: false, decision, setAsideIds: [] };
    }
    const paired =
      owner.reviewNeeded?.conflictsWith.includes(challengerNoteId) === true ||
      challenger.reviewNeeded?.conflictsWith.includes(ownerNoteId) === true;
    if (!paired) {
      return { resolved: false, decision, setAsideIds: [] };
    }
    if (decision === "accept") {
      if (
        challenger.quarantined === true ||
        deriveProvenanceEnvelope(challenger).writeAuthority <= 0
      ) {
        return { resolved: false, decision, setAsideIds: [] };
      }
    }

    let result: { resolved: boolean; setAside: string[] };
    if (decision === "accept") {
      result = await this.deps.memory.resolveReview(challengerNoteId, { choice: "keep" });
    } else if (decision === "keep_owner") {
      result = await this.deps.memory.resolveReview(ownerNoteId, { choice: "keep" });
    } else {
      const targetId = owner.reviewNeeded ? ownerNoteId : challengerNoteId;
      result = await this.deps.memory.resolveReview(targetId, { choice: "both" });
    }

    if (result.setAside.length > 0) {
      this.deps.recall?.drop(result.setAside);
    }
    if (result.resolved) {
      this.conflictScores.delete(`${ownerNoteId}|${challengerNoteId}`);
      this.conflictScores.delete(`${challengerNoteId}|${ownerNoteId}`);
      this.deps.memory.syncToStore();
    }
    return { resolved: result.resolved, decision, setAsideIds: result.setAside };
  }

  /** Resolves and returns all live wired dependencies for runtime diagnostics and audits. */
  getWiredDependencies(): MemoryDreamerWiredDependencies {
    return {
      memoryStore: this.deps.memory,
      db: this.deps.db ?? null,
      episodic: this.deps.episodic ?? null,
      recall: this.deps.recall ?? null,
      archive: this.deps.archive ?? null,
      openLoops: resolveMaybeGetter(this.deps.openLoops) ?? null,
      memoryOs: resolveMaybeGetter(this.deps.memoryOs) ?? null,
      dreaming3: resolveMaybeGetter(this.deps.dreaming3) ?? null,
      immutableEvaluatorGate: resolveMaybeGetter(this.deps.immutableEvaluatorGate) ?? null,
      crossLingualVerifier: resolveMaybeGetter(this.deps.crossLingualVerifier) ?? null,
      hasSleepTimeDistiller: typeof this.deps.sleepTimeDistiller === "function",
    };
  }

  async dream(window: DreamingWindowState): Promise<DreamingReport> {
    // Set-aside notes past their keeping time are forgotten on every tick, whether or not the
    // pass itself may run: forgetting them is not dreaming work, and must not wait for it.
    await this.purgeExpiredSetAside();
    if (this.holds > 0) return didNotRun("Deferred: something is being erased from her memory.");
    const stop = new AbortController();
    const pass = this.runPass(window, stop);
    this.passes.set(stop, pass);
    try {
      return await pass;
    } finally {
      this.passes.delete(stop);
    }
  }

  private async runPass(
    window: DreamingWindowState,
    passController: AbortController,
  ): Promise<DreamingReport> {
    const {
      openLoops: rawOpenLoops,
      memoryOs: rawMemoryOs,
      dreaming3: rawDreaming3,
      immutableEvaluatorGate: rawEvaluatorGate,
      crossLingualVerifier: rawVerifier,
      isGameActive: externalIsGameActive,
      signal: externalSignal,
      ...baseDeps
    } = this.deps;
    const openLoops = resolveMaybeGetter(rawOpenLoops) ?? undefined;
    const memoryOs = resolveMaybeGetter(rawMemoryOs) ?? undefined;
    const dreaming3 = resolveMaybeGetter(rawDreaming3) ?? null;
    const immutableEvaluatorGate = resolveMaybeGetter(rawEvaluatorGate) ?? null;
    const crossLingualVerifier = resolveMaybeGetter(rawVerifier) ?? null;

    const forwardExternalAbort = (): void => passController.abort();
    if (externalSignal?.aborted) {
      passController.abort();
    } else {
      externalSignal?.addEventListener("abort", forwardExternalAbort, { once: true });
    }
    const effectiveWindow: DreamingWindowState = this.liveGameActive
      ? { ...window, gameActive: true }
      : window;

    try {
      const report = await runMemoryDreaming({
        ...baseDeps,
        ...(openLoops ? { openLoops } : {}),
        ...(memoryOs ? { memoryOs } : {}),
        dreaming3,
        immutableEvaluatorGate,
        crossLingualVerifier,
        isGameActive: () => this.liveGameActive || externalIsGameActive?.() === true,
        signal: passController.signal,
        journal: this.journal,
        window: effectiveWindow,
      });
      for (const pair of report.staleConflictPairs ?? []) {
        this.conflictScores.set(`${pair.ownerNoteId}|${pair.challengerNoteId}`, pair.contradictionScore);
      }
      if (report.tier1BriefPrecomputed) {
        const briefRes = buildTier1PrecomputedCoreBrief(this.deps.memory.all(), {
          exclusionPolicy: this.deps.memory.getExclusionPolicy(),
          nowIso: (this.deps.now?.() ?? new Date()).toISOString(),
        });
        this.precomputedTier1Brief = briefRes.brief || null;
      }
      this.lastReport = report;
      return report;
    } finally {
      externalSignal?.removeEventListener("abort", forwardExternalAbort);
    }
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

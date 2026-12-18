import { performance } from "node:perf_hooks";
import type { ArchivedTurn, ConversationArchive } from "./archive.ts";
import type { CrossLingualVerifier } from "./crossLingualVerifier.ts";
import type { Dreaming3CompartmentManager } from "./dreaming3Compartments.ts";
import {
  DreamingJournal,
  buildMemoryTextFingerprint,
  buildTripleFingerprint,
  type DreamingJournalEntry,
} from "./dreamingJournal.ts";
import {
  evaluateCandidateForEvomal,
  type ImmutableEvaluatorGate,
} from "./immutableEvaluatorIsolation.ts";
import { insertEpisodeRow } from "./episodeRows.ts";
import type { EpisodicGraph } from "./episodic.ts";
import type { ExclusionPolicy } from "./exclusionPolicy.ts";
import {
  DEFAULT_SYNONYMY_COSINE,
  EncryptedHippoRagSqliteIndex,
  FlatVectorIndex,
} from "./hippoRagPpr.ts";
import { cosineSimilarity } from "./hygiene.ts";
import {
  ACTR_RESTORED_SENTINEL,
  computeActrActivation,
  detectMemoryPoisoning,
  inferProvenanceClass,
  isActiveMemory,
  isHeldForReview,
  isTrustedProvenance,
  isUntrustedOrLocalOnlyMemory,
  normalizeEntity,
  normalizeField,
  searchableText,
  REVIEW_QUESTIONS,
  UNTRUSTED_DREAMING_SOURCE_KINDS,
  type Memory,
  type MemoryStore,
  type ProvenanceClass,
  type ReviewCode,
  type SaveInput,
  type TurnSourceKind,
} from "./memory.ts";
import { deriveProvenanceEnvelope, formatProvenanceBadge } from "./memoryProvenance.ts";
import type { MemoryOsStore } from "./memoryOs.ts";
import type { OpenLoopTracker } from "./openLoops.ts";
import { mayDisagree } from "./polarity.ts";
import type { Recall } from "./recall.ts";
import { verifyMemoryWriteEntailment } from "./runtimeTruth.ts";
import { withoutSecrets } from "./secrets.ts";
import {
  buildTier1PrecomputedCoreBrief,
  extractMultilingualSleepInsightsFromTurn,
  runLettaSleepTimeDistillation,
  type SleepTimeDistillerFn,
  type SleepTimeLanguage,
  type StaleConflictDecision,
  type StaleConflictDiffItem,
} from "./sleepTimeDreaming.ts";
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
/** Default ACT-R base-level activation threshold below which stale `agent_inferred` noise is archived (`SA-4`). */
export const DEFAULT_ACTR_DECAY_THRESHOLD = -1.5;
/** Minimum age in days before an unpinned `agent_inferred` memory becomes eligible for ACT-R decay archival. */
export const DEFAULT_ACTR_MIN_AGE_DAYS = 14;
export const DEFAULT_AMEM_NEIGHBOR_COSINE = 0.78;
export const DEFAULT_STALE_CONTRADICTION_THRESHOLD = 0.72;

export interface StaleConflictPairSummary {
  readonly ownerNoteId: string;
  readonly challengerNoteId: string;
  readonly contradictionScore: number;
  readonly reasonCode: ReviewCode;
}

/** Any archived turn, episode, or memory candidate checked by Dreaming 2.0's MINJA promotion ban. */
export interface DreamingEligibilityRecord {
  tainted?: boolean;
  audioTaint?: boolean;
  contextPulseTaint?: boolean;
  visualTaint?: boolean;
  outside?: boolean;
  sourceKind?: TurnSourceKind | string;
  provenanceClass?: ProvenanceClass | string;
  passiveOsEvent?: boolean;
  trust?: "trusted" | "untrusted";
  quarantined?: boolean;
  connectorKind?: string;
}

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

export interface ExtractedOwnerTriple {
  subject: string;
  field: string;
  value: string;
  text: string;
  kind: "fact" | "preference" | "profile";
  confidence: number;
  sourceTurnAt: string;
  fingerprint: string;
}

export interface DreamPromotedTriple {
  journalId: string;
  memoryId: string;
  episodeId: number | null;
  subject: string;
  field: string;
  confidence: number;
  sourceTurnAt: string;
}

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

export interface DreamSleepTimeLesson {
  journalId: string;
  memoryId: string;
  lessonId: string;
  topic: string;
  language: SleepTimeLanguage;
  confidence: number;
  sourceTurnAt: string;
  sourcePassageSha256: string;
}

export interface DreamingRunDeps {
  window: DreamingWindowState;
  memory: MemoryStore;
  db?: HerStore;
  episodic?: EpisodicGraph;
  recall?: Recall;
  /** Optional conversation archive for clean-only Dreaming 2.0 triple backfill & loop closure (`SA-4`). */
  archive?: ConversationArchive;
  /** Optional explicit turn slice (overrides `archive.latest()` when provided, useful in tests). */
  turns?: readonly ArchivedTurn[];
  /** Optional OpenLoopTracker for clean-turn open-loop auto-closure (`SA-4`). */
  openLoops?: OpenLoopTracker;
  /** Optional persistent DreamingJournal store (defaults to `HerStore`-backed journal when `db` is open). */
  journal?: DreamingJournal;
  /** Optional precomputed vectors keyed by memory ID (falls back to SQLite `memory_vectors`). */
  vectors?: ReadonlyMap<string, Float32Array>;
  /** Optional 6-Tier encrypted Memory OS (`memory-os.enc`) for procedural skill promotion. */
  memoryOs?: MemoryOsStore;
  /** Optional strictly local-only Letta Sleep-Time LLM distiller over clean owner turns. */
  sleepTimeDistiller?: SleepTimeDistillerFn;
  /** Optional Phase v5.4 opt-in Dreaming 3.0 compartment manager (strictly skills & style only). */
  dreaming3?: Dreaming3CompartmentManager | null;
  /** Optional Phase v5.4 immutable-evaluator isolation gate for procedural skill refinements. */
  immutableEvaluatorGate?: ImmutableEvaluatorGate | null;
  /** Optional Phase v7.1 cross-lingual NLI verifier for idle STALE implicit-conflict detection. */
  crossLingualVerifier?: CrossLingualVerifier | null;
  /** Live Game Mode probe polled cooperatively during dreaming to halt within `< 500 ms`. */
  isGameActive?: () => boolean;
  /** Optional AbortSignal for immediate cooperative preemption (e.g., Game Mode or app shutdown). */
  signal?: AbortSignal;
  /** Minimum cosine similarity for Phase v7.1 A-MEM retroactive neighbor linking (default `0.78`). */
  aMemNeighborCosine?: number;
  /** Minimum cosine similarity for dense HippoRAG-2 synonymy-edge materialization (default `0.84`). */
  synonymyMinCosine?: number;
  /** Minimum NLI contradiction score for STALE implicit-conflict flagging (default `0.72`). */
  staleContradictionThreshold?: number;
  dedupeThreshold?: number;
  /** Optional ACT-R activation archival threshold (default `-1.5`). */
  actrDecayThreshold?: number;
  /** Optional minimum age in days for ACT-R decay archival (default `14`). */
  actrMinAgeDays?: number;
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
  /** Dreaming 2.0 (`SA-4`): clean structured triples backfilled from untainted owner turns (metadata only, no raw secret values). */
  promotedTriples?: DreamPromotedTriple[];
  /** Dreaming 2.0 (`SA-4`): stale low-activation `agent_inferred` memory IDs archived via ACT-R decay (restorable via journal). */
  archivedByDecayIds?: string[];
  /** Dreaming 2.0 (`SA-4`): open loop IDs auto-closed from clean resolving owner turns. */
  closedLoopIds?: string[];
  /** Dreaming 2.0 (`SA-4`): count of tainted or banned-sourceKind turns skipped by the MINJA hard ban. */
  skippedTaintedTurns?: number;
  /** Dreaming 2.0 (`SA-4`): journal entry IDs written during this pass. */
  journalEntryIds?: string[];
  /** Letta Sleep-Time Compute (H2.1b): multilingual (EN/JA/ZH) procedural lessons distilled from zero-taint turns. */
  sleepTimeLessons?: DreamSleepTimeLesson[];
  /** Letta Sleep-Time Compute (H2.1b): count of JA/ZH/EN multilingual semantic triples promoted. */
  multilingualTriplesCount?: number;
  /** Phase v7.1: A-MEM retroactive neighbor links materialized for clean verified notes. */
  aMemNeighborLinksAdded?: number;
  /** Phase v7.1: Dense HippoRAG-2 synonymy edges (`cos >= 0.84`) materialized into sealed SQLite. */
  synonymyEdgesMaterialized?: number;
  /** Phase v7.1: STALE implicit conflicts flagged for Owner Conflict Review (`0` silent overwrites). */
  staleConflictsQueued?: number;
  /** Phase v7.1: ID-only summary of STALE conflicts detected in this pass (never note text). */
  staleConflictPairs?: StaleConflictPairSummary[];
  /** Phase v7.1: True when Tier-1 Core working brief was precomputed during this idle pass. */
  tier1BriefPrecomputed?: boolean;
  /** Phase v7.1: Count of zero-taint memories included in the precomputed Tier-1 brief. */
  tier1BriefIncludedCount?: number;
  /** Phase v7.1: True when dreaming yielded early because Game Mode activated mid-pass. */
  haltedForGameMode?: boolean;
  /** Phase v7.1: Measured milliseconds from Game Mode preemption signal to clean pass exit. */
  haltLatencyMs?: number;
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
    case "passive_os_event":
      return 0;
    case "outside_tainted":
      return 0;
  }
}

const QUESTION_OR_HYPOTHETICAL_RE =
  /^(?:what|why|how|where|when|who|which|can|could|would|should|do|does|did|is|are|will|if|suppose|pretend|imagine|hypothetically)\b/i;

const OWNED_PROFILE_FIELDS: ReadonlySet<string> = new Set([
  "editor",
  "ide",
  "os",
  "operating_system",
  "city",
  "hometown",
  "timezone",
  "language",
  "name",
  "nickname",
  "role",
  "job",
  "doctor",
  "pet",
  "dog",
  "cat",
  "coffee",
  "tea",
  "drink",
  "food",
  "color",
  "colour",
  "keyboard",
  "shell",
  "terminal",
  "browser",
  "project",
  "gpu",
  "cpu",
  "monitor",
  "headphones",
  "mic",
  "camera",
  "music",
  "hobby",
  "team",
  "company",
  "employer",
  "school",
  "university",
  "major",
  "allergy",
  "diet",
  "pronouns",
  "schedule",
]);

function cleanTripleValue(raw: string): string {
  const cleaned = raw
    .replace(/\s+(?:and|but)\s+(?:my|i(?:'m|'ve|'ll)?)\b.*$/i, "")
    .replace(/[<>[\]`]/g, "")
    .replace(/\s+/g, " ");
  let end = cleaned.length;
  while (end > 0 && ".!?;:,".includes(cleaned[end - 1] ?? "")) {
    end -= 1;
  }
  return cleaned.slice(0, end).trim();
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
  let edgesConsolidated = 0;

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
  // HARD BAN: never promote ANY turn with taint flags (`tainted`, `audioTaint`, `contextPulseTaint`,
  // `visualTaint`, `outside`) or untrusted `sourceKind` (`passive_os_event`, `imported`,
  // `peer_synced`, `vault_rag`), and never re-promote any tombstoned triple!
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

  for (let tIdx = 0; tIdx < cleanOwnerTurns.length; tIdx += 1) {
    if (shouldHalt()) return buildReport(true, false);
    if (tIdx > 0 && tIdx % 16 === 0 && (await yieldAndCheckHalt())) {
      return buildReport(true, false);
    }
    const turn = cleanOwnerTurns[tIdx];
    if (!turn) continue;
    const triples = extractOwnerTriplesFromTurn(turn, exclusion);
    for (const triple of triples) {
      if (
        journal?.isTombstoned(triple.fingerprint) ||
        journal?.isTombstoned(buildMemoryTextFingerprint(triple.text))
      ) {
        continue;
      }
      const existingActive = memory.all().filter((m) => isActiveMemory(m));
      const sameTripleExists = existingActive.some(
        (m) =>
          normalizeEntity(m.subject ?? "") === triple.subject &&
          normalizeField(m.field ?? "") === triple.field &&
          normalizeKey(m.value ?? "") === normalizeKey(triple.value),
      );
      if (sameTripleExists) continue;
      const sameTextExists = existingActive.some(
        (m) => normalizeKey(m.text) === normalizeKey(triple.text),
      );
      if (sameTextExists) continue;
      // What he told her is not overwritten by her reading of a turn: a differing value goes to
      // his review list as a held note, with the same reason and tags as any other backfill.
      const holder = memory.protectedSlotHolder(triple.subject, triple.field);
      const conflictsWithOwner =
        holder !== undefined &&
        holder.value !== undefined &&
        normalizeKey(holder.value) !== normalizeKey(triple.value);

      const tripleInput: SaveInput = {
        kind: triple.kind,
        text: triple.text,
        subject: triple.subject,
        field: triple.field,
        value: triple.value,
        source: "learned",
        provenanceClass: "agent_inferred",
        tags: ["learned", "dreaming-triple"],
        reason: `Backfilled by Dreaming 2.0 from clean owner turn (${triple.sourceTurnAt.slice(0, 10)}, confidence ${Math.round(triple.confidence * 100)}%)`,
        validFrom: triple.sourceTurnAt || nowIso,
        ingestedAt: nowIso,
        autonomous: true,
        enforcePoisonCheck: true,
      };
      if (holder && conflictsWithOwner) {
        try {
          // Held, so not promoted: no journal entry or promoted-triple record for it.
          const held = await memory.holdConflictingGuess(tripleInput, holder.id);
          // Offered once: whatever he decides, this triple is not put before him again.
          // Only the keyed fingerprint is kept, never the note's words.
          journal?.addTombstone(triple.fingerprint, {
            memoryId: held.id,
            reason: "held-for-review",
            at: nowIso,
          });
        } catch {
          // Policy / exclusion / poison contract rejected the guess: fail closed silently.
        }
        continue;
      }

      try {
        const saved = await memory.save(tripleInput);
        promotedMemoryIds.add(saved.memory.id);
        let jEntry: DreamingJournalEntry | null = null;
        if (journal) {
          jEntry = journal.record({
            at: nowIso,
            kind: "triple_backfill",
            summary: `Backfilled (${triple.subject}, ${triple.field}, ${triple.value})`,
            memoryId: saved.memory.id,
            episodeId,
            sourceTurnAt: triple.sourceTurnAt,
            subject: triple.subject,
            field: triple.field,
            value: triple.value,
            confidence: triple.confidence,
            fingerprint: triple.fingerprint,
            forgettable: true,
            restorable: false,
          });
          journalEntryIds.push(jEntry.id);
        }
        promotedTriples.push({
          journalId: jEntry?.id ?? `ep-${episodeId ?? 0}-${saved.memory.id}`,
          memoryId: saved.memory.id,
          episodeId,
          subject: triple.subject,
          field: triple.field,
          confidence: triple.confidence,
          sourceTurnAt: triple.sourceTurnAt,
        });
      } catch {
        // Policy / exclusion / poison contract rejected promotion: fail closed silently.
      }
    }
  }

  // Phase 1c (H2.1b Letta Sleep-Time Compute): strictly zero-taint multilingual (EN/JA/ZH)
  // semantic + procedural troubleshooting/project lesson distillation during idle/AC/thermal-safe windows.
  if (shouldHalt()) return buildReport(true, false);
  if (cleanOwnerTurns.length > 0) {
    const sleepBatch = await runLettaSleepTimeDistillation({
      turns: cleanOwnerTurns,
      exclusionPolicy: exclusion,
      sleepTimeDistiller: deps.sleepTimeDistiller,
      localOnlyVerified:
        deps.window.localOnly !== false && deps.window.inferenceLocalityLeavesMachine !== true,
      shouldHalt,
    });
    if (sleepBatch.halted || shouldHalt()) {
      return buildReport(true, false);
    }

    for (const mt of sleepBatch.triples) {
      if (mt.language !== "en") multilingualTriplesCount += 1;
      if (
        journal?.isTombstoned(mt.fingerprint) ||
        journal?.isTombstoned(buildMemoryTextFingerprint(mt.text))
      ) {
        continue;
      }
      const existingActive = memory.all().filter((m) => isActiveMemory(m));
      const dup = existingActive.some(
        (m) =>
          (normalizeEntity(m.subject ?? "") === mt.subject &&
            normalizeField(m.field ?? "") === mt.field &&
            normalizeKey(m.value ?? "") === normalizeKey(mt.value)) ||
          normalizeKey(m.text) === normalizeKey(mt.text),
      );
      if (dup) continue;
      const conflictingOwner = existingActive.some(
        (m) =>
          inferProvenanceClass(m) === "owner_direct" &&
          normalizeEntity(m.subject ?? "") === mt.subject &&
          normalizeField(m.field ?? "") === mt.field &&
          m.value !== undefined &&
          normalizeKey(m.value) !== normalizeKey(mt.value),
      );
      if (conflictingOwner) continue;
      try {
        const saved = await memory.save({
          kind: mt.kind,
          text: mt.text,
          subject: mt.subject,
          field: mt.field,
          value: mt.value,
          source: "learned",
          provenanceClass: "agent_inferred",
          sourceExcerpt: mt.sourcePassage,
          tags: ["learned", "dreaming-triple", "sleep-time", `lang:${mt.language}`],
          reason: `Distilled by Letta Sleep-Time Compute (${mt.language}, sha=${mt.sourcePassageSha256.slice(0, 10)})`,
          validFrom: mt.sourceTurnAt || nowIso,
          ingestedAt: nowIso,
          autonomous: true,
          enforcePoisonCheck: true,
        });
        promotedMemoryIds.add(saved.memory.id);
        let jEntry: DreamingJournalEntry | null = null;
        if (journal) {
          jEntry = journal.record({
            at: nowIso,
            kind: "triple_backfill",
            summary: `Sleep-Time (${mt.language}) (${mt.subject}, ${mt.field}, ${mt.value})`,
            memoryId: saved.memory.id,
            episodeId,
            sourceTurnAt: mt.sourceTurnAt,
            subject: mt.subject,
            field: mt.field,
            value: mt.value,
            confidence: mt.confidence,
            fingerprint: mt.fingerprint,
            forgettable: true,
            restorable: false,
          });
          journalEntryIds.push(jEntry.id);
        }
        promotedTriples.push({
          journalId: jEntry?.id ?? `ep-${episodeId ?? 0}-${saved.memory.id}`,
          memoryId: saved.memory.id,
          episodeId,
          subject: mt.subject,
          field: mt.field,
          confidence: mt.confidence,
          sourceTurnAt: mt.sourceTurnAt,
        });
      } catch {
        // Policy / exclusion / poison rejected: fail closed.
      }
    }

    for (const lesson of sleepBatch.lessons) {
      if (
        journal?.isTombstoned(lesson.fingerprint) ||
        journal?.isTombstoned(buildMemoryTextFingerprint(lesson.text))
      ) {
        continue;
      }
      const existingActive = memory.all().filter((m) => isActiveMemory(m));
      if (existingActive.some((m) => normalizeKey(m.text) === normalizeKey(lesson.text))) {
        continue;
      }
      try {
        const saved = await memory.save({
          kind: "fact",
          text: lesson.text,
          points: [`Problem: ${lesson.problemSummary}`, `Resolution: ${lesson.resolutionSteps}`],
          subject: lesson.topic,
          field: "procedural_lesson",
          value: lesson.resolutionSteps.slice(0, 120),
          source: "learned",
          provenanceClass: "agent_inferred",
          sourceExcerpt: lesson.sourcePassage,
          tags: lesson.tags,
          reason: `Letta Sleep-Time procedural lesson (${lesson.language}, sha=${lesson.sourcePassageSha256.slice(0, 10)})`,
          validFrom: lesson.sourceTurnAt || nowIso,
          ingestedAt: nowIso,
          autonomous: true,
          enforcePoisonCheck: true,
        });
        promotedMemoryIds.add(saved.memory.id);
        let jEntry: DreamingJournalEntry | null = null;
        if (journal) {
          jEntry = journal.record({
            at: nowIso,
            kind: "triple_backfill",
            summary: `Sleep-Time procedural lesson [${lesson.topic}] (${lesson.language})`,
            memoryId: saved.memory.id,
            episodeId,
            sourceTurnAt: lesson.sourceTurnAt,
            subject: lesson.topic,
            field: "procedural_lesson",
            value: lesson.resolutionSteps.slice(0, 120),
            confidence: lesson.confidence,
            fingerprint: lesson.fingerprint,
            forgettable: true,
            restorable: false,
          });
          journalEntryIds.push(jEntry.id);
        }
        sleepTimeLessons.push({
          journalId: jEntry?.id ?? `ep-${episodeId ?? 0}-${saved.memory.id}`,
          memoryId: saved.memory.id,
          lessonId: lesson.id,
          topic: lesson.topic,
          language: lesson.language,
          confidence: lesson.confidence,
          sourceTurnAt: lesson.sourceTurnAt,
          sourcePassageSha256: lesson.sourcePassageSha256,
        });
      } catch {
        // Policy / exclusion / poison rejected: fail closed.
      }
    }
  }

  // Phase 2: Deduplicate verified `owner_direct` / `agent_inferred` active facts.
  // A guess held for his review is left alone by every later phase until he settles it.
  if (shouldHalt()) return buildReport(true, false);
  const verifiedActive = memory
    .all()
    .filter(
      (m) =>
        isActiveMemory(m) && !isHeldForReview(m) && isTrustedProvenance(inferProvenanceClass(m)),
    );
  const vectors = await resolveVectors(verifiedActive, deps);
  if (shouldHalt()) return buildReport(true, false);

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
    if (shouldHalt()) return buildReport(true, false);
    if (cIdx > 0 && cIdx % 16 === 0 && (await yieldAndCheckHalt())) {
      return buildReport(true, false);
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
        deps.recall?.drop([dup.id]);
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

  // Phase 3: Contradiction & temporal supersession hygiene over verified `(subject, field)` facts.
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
        deps.recall?.drop([item.id]);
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
            deps.recall?.drop([stale.id]);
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
      deps.recall?.drop([item.id]);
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
  if (deps.openLoops && cleanOwnerTurns.length > 0) {
    const resolvedLoops = await deps.openLoops.autoCloseFromCleanTurns(cleanOwnerTurns, nowDate);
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

  // Synchronize any updated canonical metadata (hits/tags/invalidations) cleanly into SQLite v7.
  memory.syncToStore();
  if (shouldHalt()) return buildReport(true, false);

  // Build a shared zero-taint FlatVectorIndex over clean active notes for Phases 4b–4d.
  const cleanActiveForGraph = memory
    .all()
    .filter(
      (m) =>
        isActiveMemory(m) &&
        !isHeldForReview(m) &&
        isCleanForDreamingPromotion(m) &&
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
    deps.db && deps.db.isOpen && deps.db.hasTable("synonymy_edges")
      ? new EncryptedHippoRagSqliteIndex(deps.db)
      : null;

  // Phase 4b (v7.1): A-MEM retroactive neighbor linking (`cos >= 0.78`, strictly zero-taint).
  const aMemThreshold = deps.aMemNeighborCosine ?? DEFAULT_AMEM_NEIGHBOR_COSINE;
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
      if (shouldHalt()) return buildReport(true, false);
      if (i > 0 && i % 16 === 0 && (await yieldAndCheckHalt())) {
        return buildReport(true, false);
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
    if (aMemEdges.length > 0 && sqliteHippo) {
      sqliteHippo.upsertEntityEdgesBatch(aMemEdges);
    }
    aMemNeighborLinksAdded = aMemEdges.length;
  }
  if (shouldHalt()) return buildReport(true, false);

  // Phase 4c (v7.1): Materialize dense HippoRAG-2 synonymy edges (`cos >= 0.84`) into sealed SQLite.
  const synonymyThreshold = deps.synonymyMinCosine ?? DEFAULT_SYNONYMY_COSINE;
  if (activeVecIndex.size >= 2) {
    const synPairs = activeVecIndex.computeSynonymyPairs({
      minCosine: synonymyThreshold,
      maxNeighborsPerNode: 4,
      maxPairs: 1024,
      shouldAbort: shouldHalt,
    });
    if (shouldHalt()) return buildReport(true, false);
    if (synPairs.length > 0 && sqliteHippo) {
      const written = sqliteHippo.upsertSynonymyEdgesBatch(synPairs);
      synonymyEdgesMaterialized += written.length;
    } else {
      synonymyEdgesMaterialized += synPairs.length;
    }
  }
  if (deps.memoryOs && !shouldHalt()) {
    try {
      const syncRes = await deps.memoryOs.syncHotIndexToSqlite(vectors, {
        materializeSynonyms: true,
        minSynonymCosine: synonymyThreshold,
      });
      synonymyEdgesMaterialized = Math.max(synonymyEdgesMaterialized, syncRes.synonymyEdgesSynced);
    } catch {
      // Non-fatal: Memory OS SQLite sync skips cleanly if unattached.
    }
  }
  if (shouldHalt()) return buildReport(true, false);

  // Phase 4d (v7.1): STALE implicit-conflict flagging to Owner Conflict Review.
  // CRITICAL INVARIANT: NEVER silently overwrite `[OWNER:told]` (`owner_direct`) notes!
  const staleThreshold = deps.staleContradictionThreshold ?? DEFAULT_STALE_CONTRADICTION_THRESHOLD;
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
        isCleanForDreamingPromotion(m) &&
        isTrustedProvenance(inferProvenanceClass(m)) &&
        exclusion?.isMemoryExcluded(m) !== true,
    );
  const ownerDirectNotes = allCleanForStale.filter(
    (m) => inferProvenanceClass(m) === "owner_direct" && !isHeldForReview(m),
  );
  const contentWordSet = (text: string): Set<string> =>
    new Set(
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
  const wordSets = new Map<string, Set<string>>();
  for (const m of allCleanForStale) wordSets.set(m.id, contentWordSet(m.text));

  let staleChecks = 0;
  const newlyFlaggedStale: { ids: [string, string]; code: ReviewCode }[] = [];
  for (const ownerNote of ownerDirectNotes) {
    if (shouldHalt()) return buildReport(true, false);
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
        return buildReport(true, false);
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
      } else if (deps.crossLingualVerifier) {
        try {
          const nli = await deps.crossLingualVerifier.verifyContradiction({
            newText: challenger.text,
            existingText: ownerNote.text,
            allowNli: true,
          });
          if (shouldHalt()) return buildReport(true, false);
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
    if (shouldHalt()) return buildReport(true, false);
    await memory.flagForReview(item.ids, item.code, { at: nowIso });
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
        await deps.memoryOs.upsertPrecomputedCoreBrief(coreBrief.brief, nowIso);
      } catch {
        // Non-fatal: Memory OS write skipped cleanly if locked/unattached.
      }
    }
  }
  if (shouldHalt()) return buildReport(true, false);

  // Promote verified sleep-time procedural lessons into Memory OS Tier 4 (strictly isolated from personal facts)
  // and optionally into opt-in Dreaming 3.0 skill compartments after anti-EVOMAL & immutable-evaluator screening.
  if (sleepTimeLessons.length > 0 && (deps.memoryOs || deps.dreaming3)) {
    for (const lesson of sleepTimeLessons) {
      if (shouldHalt()) return buildReport(true, false);
      const evomalCheck = evaluateCandidateForEvomal({
        candidateId: `dream-skill-${lesson.lessonId}`,
        rawTextPayloads: [lesson.topic],
      });
      if (evomalCheck.blocked) continue;
      if (deps.immutableEvaluatorGate) {
        const gateRes = await deps.immutableEvaluatorGate.verifyBeforePromotion({
          candidateId: `dream-skill-${lesson.lessonId}`,
          rawTextPayloads: [lesson.topic],
        });
        if (!gateRes.allowed) continue;
      }
      if (deps.memoryOs) {
        await deps.memoryOs.recordProceduralSkill({
          id: `dream-skill-${lesson.lessonId}`,
          name: lesson.topic,
          description: `Verified sleep-time procedural lesson (${lesson.language})`,
          triggerPattern: lesson.topic,
          steps: [lesson.topic],
          verified: true,
          tags: ["dreaming", lesson.language],
          provenanceParents: [lesson.memoryId, lesson.journalId],
        });
      }
      if (deps.dreaming3?.enabled) {
        await deps.dreaming3.admitRecord({
          id: `dream-skill-${lesson.lessonId}`,
          compartmentId: "skills:procedural",
          domain: "skill",
          title: lesson.topic,
          prompt: `Apply verified procedural workflow for ${lesson.topic}`,
          response: lesson.topic,
          tags: ["dreaming", "skill", lesson.language],
          provenanceClass: "owner_direct",
        });
      }
    }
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

/** Live constructor options for `MemoryDreamer` supporting dynamic getters when vault unlocks lazily. */
export interface MemoryDreamerDeps
  extends Omit<
    DreamingRunDeps,
    | "window"
    | "memoryOs"
    | "dreaming3"
    | "immutableEvaluatorGate"
    | "openLoops"
    | "crossLingualVerifier"
  > {
  memoryOs?: MemoryOsStore | null | (() => MemoryOsStore | null);
  dreaming3?: Dreaming3CompartmentManager | null | (() => Dreaming3CompartmentManager | null);
  immutableEvaluatorGate?: ImmutableEvaluatorGate | null | (() => ImmutableEvaluatorGate | null);
  openLoops?: OpenLoopTracker | null | (() => OpenLoopTracker | null);
  crossLingualVerifier?: CrossLingualVerifier | null | (() => CrossLingualVerifier | null);
}

export interface MemoryDreamerWiredDependencies {
  readonly memoryStore: MemoryStore;
  readonly db: HerStore | null;
  readonly episodic: EpisodicGraph | null;
  readonly recall: Recall | null;
  readonly archive: ConversationArchive | null;
  readonly openLoops: OpenLoopTracker | null;
  readonly memoryOs: MemoryOsStore | null;
  readonly dreaming3: Dreaming3CompartmentManager | null;
  readonly immutableEvaluatorGate: ImmutableEvaluatorGate | null;
  readonly crossLingualVerifier: CrossLingualVerifier | null;
  readonly hasSleepTimeDistiller: boolean;
}

function resolveMaybeGetter<T>(value: T | (() => T) | undefined): T | undefined {
  return typeof value === "function" ? (value as () => T)() : value;
}

/** Stateful wrapper for scheduling / triggering idle overnight Dreaming passes cleanly. */
export class MemoryDreamer {
  private readonly deps: MemoryDreamerDeps;
  private readonly journal: DreamingJournal;
  private lastReport: DreamingReport | null = null;
  private activeAbortController: AbortController | null = null;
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
    if (active && this.activeAbortController && !this.activeAbortController.signal.aborted) {
      this.activeAbortController.abort();
    }
  }

  /** Cooperatively cancels any currently running dreaming pass. */
  abortActivePass(): void {
    if (this.activeAbortController && !this.activeAbortController.signal.aborted) {
      this.activeAbortController.abort();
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

    const passController = new AbortController();
    this.activeAbortController = passController;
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
      if (this.activeAbortController === passController) {
        this.activeAbortController = null;
      }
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

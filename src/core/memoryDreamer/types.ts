import type { ArchivedTurn, ConversationArchive } from "../archive.ts";
import type { CrossLingualVerifier } from "../crossLingualVerifier.ts";
import type { Dreaming3CompartmentManager } from "../dreaming3Compartments.ts";
import type { DreamingJournal } from "../dreamingJournal.ts";
import type { EpisodicGraph } from "../episodic.ts";
import type { ImmutableEvaluatorGate } from "../immutableEvaluatorIsolation.ts";
import type {
  MemoryStore,
  ProvenanceClass,
  ReviewCode,
  TurnSourceKind,
} from "../memory.ts";
import type { MemoryOsStore } from "../memoryOs.ts";
import type { OpenLoopTracker } from "../openLoops.ts";
import type { Recall } from "../recall.ts";
import type {
  SleepTimeDistillerFn,
  SleepTimeLanguage,
} from "../sleepTimeDreaming.ts";
import type { HerStore } from "../store.ts";

/**
 * Pure type definitions for `memoryDreamer` (zero runtime imports/exports).
 */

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

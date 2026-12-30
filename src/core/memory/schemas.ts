import { z } from "zod";
import { lazySchema } from "../../shared/lazySchema.ts";
import type { EncryptedStore } from "../encryptedStore.ts";
import type { ExclusionPolicy } from "../exclusionPolicy.ts";
import {
  PROVENANCE_ENVELOPE_CLASSES,
  type ProvenanceEnvelopeClass,
} from "../memoryProvenance.ts";
import { metaFlag, metaNumber, metaText, openRequiredMeta } from "../sealedColumns.ts";
import type { HerStore } from "../store.ts";

/**
 * What she remembers, by kind:
 * - profile, preference, project, fact, episode: single notes she saves in conversation.
 * - topic: something the two of them talk about, with the key points so far.
 * - skill: a task the user asks for, with the steps that worked last time.
 * Topics and skills are mostly written by the learner after a conversation, not by her
 * in the moment, and they grow: each time the subject comes back, its note is added to.
 */
export const MEMORY_KINDS = [
  "profile",
  "preference",
  "project",
  "fact",
  "episode",
  "topic",
  "skill",
] as const;
export type MemoryKind = (typeof MEMORY_KINDS)[number];
/** The kinds she may save directly with her remember tool. */
export const NOTE_KINDS = ["profile", "preference", "project", "fact", "episode"] as const;

export const MEMORY_SOURCES = ["explicit", "learned", "user-edited", "imported"] as const;
export type MemorySource = (typeof MEMORY_SOURCES)[number];

/**
 * Out-of-band provenance classes stored strictly outside the fact text so untrusted text
 * can never spoof trust level by writing "[owner_direct]" inside a payload.
 */
export const PROVENANCE_CLASSES = [
  "owner_direct",
  "agent_inferred",
  "outside_tainted",
  "peer_synced",
  "imported",
  "passive_os_event",
] as const;
export type ProvenanceClass = (typeof PROVENANCE_CLASSES)[number];

/**
 * Granular source classification for archived turns and episodic records (`SA-4`).
 * Only clean `"owner_chat"` (or legacy untainted turns with omitted `sourceKind`) may promote
 * into verified long-term memories or structured triples during Dreaming 2.0.
 */
export const TURN_SOURCE_KINDS = [
  "owner_chat",
  "passive_os_event",
  "imported",
  "peer_synced",
  "vault_rag",
  "agent_inferred",
] as const;
export type TurnSourceKind = (typeof TURN_SOURCE_KINDS)[number];

/** Source kinds strictly banned from Dreaming 2.0 promotion (MINJA defense). */
export const UNTRUSTED_DREAMING_SOURCE_KINDS: ReadonlySet<TurnSourceKind> = new Set([
  "passive_os_event",
  "imported",
  "peer_synced",
  "vault_rag",
]);

export type MemoryContractErrorCode =
  | "TAINTED_WRITE_BLOCKED"
  | "OWNER_RULES_IMMUTABLE"
  | "PROVENANCE_VIOLATION"
  | "POISON_PAYLOAD_BLOCKED"
  | "UNVALIDATED_SKILL_PROMOTION";

export class MemoryContractError extends Error {
  readonly code: MemoryContractErrorCode;

  constructor(code: MemoryContractErrorCode, message: string) {
    super(message);
    this.name = "MemoryContractError";
    this.code = code;
  }
}

export const OwnerRuleSchema = lazySchema(() => z.object({
  id: z.string(),
  text: z.string(),
  createdAt: z.string(),
  updatedAt: z.string(),
  authoredBy: z.literal("owner"),
  immutable: z.literal(true),
}));
export type OwnerRule = z.infer<typeof OwnerRuleSchema>;

export interface OwnerRuleAuthority {
  actor: "human_owner" | "tool" | "learner" | "dreamer" | "peer_sync" | "mcp";
  ownerConfirmed: boolean;
  readOutsideText?: boolean;
}

/** How many connector item ids one note remembers having been read before it was saved. */
export const MAX_CONNECTOR_ITEM_IDS = 256;

/** Why notes were marked "needs your review". Stored as a code: no note text is copied. */
export const REVIEW_CODES = [
  "opposite_polarity",
  "slot_disagreement",
  "inferred_vs_owner",
] as const;
export type ReviewCode = (typeof REVIEW_CODES)[number];

/** The question put to the owner for each review code, built when the mark is shown. */
export const REVIEW_QUESTIONS: Readonly<Record<ReviewCode, string>> = {
  opposite_polarity: "These notes say opposite things. Which one is true?",
  slot_disagreement: "These notes give different answers about the same thing. Which is current?",
  inferred_vs_owner: "A newer guess disagrees with what you said. Which one is true?",
};

/**
 * How a note came to be set aside (invalidated, kept, restorable): merged into a duplicate,
 * superseded by a newer note saying the same, a guess replaced by the owner's own word (these
 * three by dreaming), or the other side of a review the owner settled with "keep".
 */
export const SET_ASIDE_REASONS = [
  "merged",
  "superseded",
  "replaced_by_owner",
  "owner_kept_other",
  "actr_decay",
  "edited",
] as const;
export type SetAsideReason = (typeof SET_ASIDE_REASONS)[number];

/** Sentinel marker stored in `reviewDismissed` when the owner restores an ACT-R decayed memory. */
export const ACTR_RESTORED_SENTINEL = "__actr_restored__";

/**
 * How long a set-aside note is kept, restorable, before it is forgotten for real (the way
 * `forget` forgets). Dreaming runs while the owner is away, so a wrong merge may only be
 * noticed weeks later; a month covers that, and keeps the words of a note nothing uses any more
 * no longer than that.
 */
export const SET_ASIDE_KEEP_DAYS = 30;
export const SET_ASIDE_KEEP_MS = SET_ASIDE_KEEP_DAYS * 24 * 60 * 60_000;

/** True when a set-aside note's keeping time is over (an unreadable time counts as over). */
export function setAsideExpired(memory: Memory, now: Date): boolean {
  if (!memory.setAside) return false;
  const at = Date.parse(memory.setAside.at);
  return !Number.isFinite(at) || now.getTime() - at >= SET_ASIDE_KEEP_MS;
}

/** What setting a note aside records (see `MemoryStore.invalidateFact`). */
export interface SetAsideInput {
  by: "dreaming" | "review" | "conversation" | "owner_edit";
  how: SetAsideReason;
  /** The note that took its place. */
  causeId: string;
  /** For a merge: what the surviving note took over from this one, given back on restore. */
  gaveCause?: { hits: number; tags: string[] };
}

/** What `MemoryStore.correct` did, or why it did nothing. */
export type CorrectionResult =
  | { outcome: "replaced"; memory: Memory; replacedId: string }
  | { outcome: "held"; memory: Memory; keptId: string }
  | {
      outcome: "refused";
      reason: "unknown" | "owner_rule" | "untrusted" | "unrelated" | "same";
    };

/** How the owner settled a flagged note (see `MemoryStore.resolveReview`). */
export type ReviewDecision =
  | { choice: "keep" }
  | { choice: "both" }
  | { choice: "edit"; text: string };

/** Reads the owner's choice from an RPC or IPC request; a string is the error to show. */
export function parseReviewDecision(raw: Record<string, unknown>): ReviewDecision | string {
  const choice = raw["choice"];
  if (choice === "keep" || choice === "both") return { choice };
  if (choice === "edit") {
    const text = typeof raw["text"] === "string" ? raw["text"].trim() : "";
    return text ? { choice, text } : 'Choosing "edit" needs the corrected "text".';
  }
  return 'Choose how to settle it: "keep" (this note stands, the others are set aside), "both" (all stand and are not asked about again) or "edit" (with the corrected "text").';
}

export const MemorySchema = lazySchema(() => z.object({
  id: z.string(),
  kind: z.enum(MEMORY_KINDS),
  /** The note itself, or for a topic or skill its title. */
  text: z.string(),
  /** For a topic its key points, for a skill its steps. */
  points: z.array(z.string()).default([]),
  tags: z.array(z.string()).default([]),
  createdAt: z.string(),
  updatedAt: z.string(),
  /** How often this came up: found in a search, discussed again, or done again. */
  hits: z.number().default(0),
  /** Pinned notes stay prioritized in prompts, Settings Memory Manager, and recall views. */
  pinned: z.boolean().optional(),
  /** Provenance: how this memory entered storage. */
  source: z.enum(MEMORY_SOURCES).optional(),
  /** Out-of-band provenance class stored outside the fact text. */
  provenanceClass: z.enum(PROVENANCE_CLASSES).optional(),
  /**
   * For `peer_synced` copies: the paired device that wrote the record. Only that device may
   * update or delete this copy through sync.
   */
  syncOriginNodeId: z.string().max(80).optional(),
  /** Plain-English explanation for "why do you remember this?". */
  reason: z.string().max(240).optional(),
  /** Optional short sanitized excerpt from the conversation where it originated. */
  sourceExcerpt: z.string().max(240).optional(),
  /** Optional household vault namespace isolating one family member's notes from another's. */
  namespace: z.string().optional(),
  /** Optional access visibility tier for scoped external listener filtering. */
  visibility: z.enum(["public", "shared", "private"]).optional(),
  /** Optional sensitivity classification ("sensitive" blocks non-private listener scopes). */
  sensitivity: z.enum(["normal", "sensitive"]).optional(),
  /** Optional typed-mutation subject entity (e.g. "owner", "proxmox", "workstation"). */
  subject: z.string().max(120).optional(),
  /** Optional typed-mutation attribute/field (e.g. "city", "editor", "os"). */
  field: z.string().max(120).optional(),
  /** Optional typed-mutation attribute value (e.g. "Dubai", "Arch Linux"). */
  value: z.string().max(300).optional(),
  /** Bi-temporal valid-time start (ISO timestamp). Defaults to createdAt when absent. */
  validFrom: z.string().optional(),
  /** Bi-temporal valid-time end (ISO timestamp). Null/undefined means currently valid. */
  validUntil: z.string().nullable().optional(),
  /** Bi-temporal ingestion/transaction timestamp (ISO timestamp). */
  ingestedAt: z.string().optional(),
  /** Episodic ID that invalidated/superseded this memory, if any. */
  invalidatedByEpisodeId: z.number().int().nullable().optional(),
  /** ID of the newer memory that bi-temporally superseded this memory (`v7.1`). */
  supersededById: z.string().max(128).nullable().optional(),
  /** Out-of-band 6-class provenance badge class (`v7.1`, never authored by the model). */
  provenanceBadgeClass: z.enum(PROVENANCE_ENVELOPE_CLASSES).optional(),
  /** Sanitized household member ID for `[HOUSEHOLD:<memberId>]` notes (`v7.1`). */
  householdMemberId: z.string().max(48).optional(),
  /** Tool-verified content SHA-256 hex digest for `[TOOL:verified sha256:<8hex> @<iso>]` (`v7.1`). */
  toolReceiptSha256: z.string().max(64).optional(),
  /** ISO verification timestamp for `[TOOL:verified]` notes (`v7.1`). */
  toolVerifiedAt: z.string().max(64).optional(),
  /** True when the note captures a third-party quote (`[QUOTED:third_party]`, `0.0` owner-slot write authority). */
  quotedThirdParty: z.boolean().optional(),
  /** Sanitized source URI or MCP identifier for `[EXTERNAL:untrusted <uri|mcp>]` (`v7.1`). */
  untrustedSourceUri: z.string().max(240).optional(),
  /** Originating conversation turn ID for selective quarantine and lineage auditing. */
  sourceTurnId: z.string().max(120).nullable().optional(),
  /**
   * The messages of his it was made of, by their times, and which of its texts each time (digests,
   * see `madeOf.ts`; `over`: those he typed over since). None on a note of his own, one from
   * elsewhere, or one from before this.
   */
  madeOf: z
    .array(
      z.object({
        at: z.string(),
        parts: z.array(z.string()),
        over: z.array(z.string()).optional(),
      }),
    )
    .optional(),
  /**
   * What she had written in it went with a message he had forgotten, what he typed is left: a
   * digest of her title where a line of his stands for it now, "" where he had typed the title.
   */
  under: z.string().optional(),
  /** Selective quarantine flag excluding unverified/suspicious facts from active recall. */
  quarantined: z.boolean().optional(),
  /** Human-readable quarantine reason when `quarantined === true`. */
  quarantineReason: z.string().max(240).optional(),
  /** Out-of-band trust marker (`"untrusted"` for external/connector content). */
  trust: z.enum(["trusted", "untrusted"]).optional(),
  /** Out-of-band taint marker (`true` for untrusted/connector content). */
  tainted: z.boolean().optional(),
  /** Data classification lock (`"local-only"` blocks cloud upload & remote sync). */
  classification: z.enum(["public", "workspace", "private", "local-only"]).optional(),
  /** Source connector kind if originated from a connector. */
  connectorKind: z
    .enum(["files", "email", "chat", "browser", "calendar", "transcript", "screen_timeline"])
    .optional(),
  /** Source connector URI if originated from a connector. */
  connectorUri: z.string().max(1000).optional(),
  /**
   * The connector items read in the conversation before this note was saved: forgetting any
   * one of them forgets the note too.
   */
  connectorItemIds: z.array(z.string().max(300)).max(MAX_CONNECTOR_ITEM_IDS).optional(),
  /**
   * Set when a background pass found other notes that disagree with this one. Both stay
   * exactly as they were until the owner decides which is true; nothing is merged,
   * superseded or deleted on their behalf. Holds only IDs and a reason code, never any
   * note's words, so forgetting or excluding the other note leaves no copy of it here.
   */
  reviewNeeded: z
    .object({
      code: z.enum(REVIEW_CODES),
      conflictsWith: z.array(z.string().max(120)).max(16),
      flaggedAt: z.string(),
    })
    .optional(),
  /**
   * Notes the owner looked at alongside this one and said may both stand ("keep both"). The
   * pair is not marked again until either note is edited. IDs only, kept on both notes.
   */
  // Ids as long as a note's own id may be (an imported one can be long): restoring a set-aside
  // note writes the other note's id here, and the notes file must still load afterwards.
  reviewDismissed: z.array(z.string()).max(64).optional(),
  /**
   * Set while the note is set aside (see `SET_ASIDE_REASONS`): invalidated, not forgotten, and
   * restorable as it was until `SET_ASIDE_KEEP_DAYS` after `at`. Holds what invalidating it
   * changed, and ids and codes only: never another note's words.
   */
  // No field here is held to a stricter shape than the note, edge or tag it was copied from (an
  // imported id, a `url:` tag can be long): the notes file must still load after any pass.
  setAside: z
    .object({
      by: z.enum(["dreaming", "review", "conversation", "owner_edit"]),
      how: z.enum(SET_ASIDE_REASONS),
      causeId: z.string(),
      at: z.string(),
      episodeId: z.number().int().nullable(),
      priorUpdatedAt: z.string(),
      priorInvalidatedByEpisodeId: z.number().int().nullable(),
      edgeIds: z.array(z.string()),
      gaveCause: z.object({ hits: z.number(), tags: z.array(z.string()) }).optional(),
    })
    .optional(),
  /**
   * True for a guess saved while it contradicts something the owner told her: invisible to her
   * (instructions, recall, auto-surfacing) until he settles it through the review list.
   */
  heldForReview: z.boolean().optional(),
  /** ISO timestamp of the last proactive surfacing of this memory (enforces 7-day cooldown, `S-5`). */
  proactiveSurfacedAt: z.string().optional(),
}));
export type Memory = z.infer<typeof MemorySchema>;

/** Default ACT-R base-level activation decay exponent (`ln(1 + hits) - λ·ln(1 + ageDays)`, `S-5`). */
export const ACT_R_DECAY_LAMBDA = 0.5;
/** Default cooldown (days) preventing repeated proactive surfacing of the same memory (`S-5`). */
export const PROACTIVE_SURFACE_COOLDOWN_DAYS = 7;

/**
 * Computes ACT-R base-level activation `ln(1 + hits) - λ·ln(1 + ageDays)` (`S-5`).
 * Used to rank unpinned `project` and `topic` notes by recency + frequency while pinned notes stay exempt.
 */
export function computeActrActivation(
  memory: Pick<Memory, "hits" | "updatedAt" | "createdAt">,
  nowMs = Date.now(),
  lambda = ACT_R_DECAY_LAMBDA,
): number {
  const hits = Math.max(0, Number.isFinite(memory.hits) ? memory.hits : 0);
  const refMs = Date.parse(memory.updatedAt || memory.createdAt);
  const ageDays =
    Number.isFinite(nowMs) && Number.isFinite(refMs)
      ? Math.max(0, (nowMs - refMs) / 86_400_000)
      : 0;
  return Number((Math.log(1 + hits) - lambda * Math.log(1 + ageDays)).toFixed(6));
}

/** True when this memory was already surfaced proactively within `cooldownDays` (default 7 days). */
export function isProactiveCooldownActive(
  memory: Pick<Memory, "proactiveSurfacedAt">,
  nowMs = Date.now(),
  cooldownDays = PROACTIVE_SURFACE_COOLDOWN_DAYS,
): boolean {
  if (!memory.proactiveSurfacedAt) return false;
  const surfacedMs = Date.parse(memory.proactiveSurfacedAt);
  if (!Number.isFinite(surfacedMs)) return false;
  const windowMs = Math.max(0, cooldownDays) * 86_400_000;
  return nowMs - surfacedMs < windowMs;
}

export const BiTemporalEdgeSchema = lazySchema(() => z.object({
  id: z.string(),
  sourceEntity: z.string(),
  relation: z.string(),
  targetEntity: z.string(),
  factId: z.string().nullable(),
  namespace: z.string(),
  provenanceClass: z.enum(PROVENANCE_CLASSES),
  sourceTurnId: z.string().nullable(),
  validFrom: z.string(),
  validUntil: z.string().nullable(),
  ingestedAt: z.string(),
  invalidatedByEpisodeId: z.number().int().nullable(),
  quarantined: z.boolean(),
  weight: z.number(),
}));
export type BiTemporalEdge = z.infer<typeof BiTemporalEdgeSchema>;

export const FileSchema = lazySchema(() => z.object({
  version: z.literal(1),
  memories: z.array(MemorySchema),
  ownerRules: z.array(OwnerRuleSchema).optional(),
  edges: z.array(BiTemporalEdgeSchema).optional(),
}));
export type MemoryFileData = z.infer<typeof FileSchema>;

export const STOP_WORDS: ReadonlySet<string> = new Set(
  (
    "a an and are as at be but by did do does for from going had has have how if in into is it its " +
    "me my not of on or our so than that the their them then there these they this to up was we " +
    "were what when where which who why will with you your"
  ).split(" "),
);

/** Kinds that describe the user and are always shown to the assistant. */
export const ALWAYS_LOADED: readonly MemoryKind[] = ["profile", "preference"];
export const MAX_POINTS = 12;
export const MAX_POINT_CHARS = 220;

/**
 * The times of the messages of his that a text of a note may have been written from, or those
 * that it quotes.
 */
export type MessagesBehind = (text: string, quoted?: boolean) => readonly string[];

export interface SaveInput {
  id?: string;
  kind: MemoryKind;
  text: string;
  points?: string[];
  tags?: string[];
  namespace?: string;
  visibility?: "public" | "shared" | "private";
  sensitivity?: "normal" | "sensitive";
  pinned?: boolean;
  source?: MemorySource;
  provenanceClass?: ProvenanceClass;
  /** Saved held: invisible to her until the owner settles it (see `holdConflictingGuess`). */
  heldForReview?: boolean;
  reason?: string;
  sourceExcerpt?: string;
  subject?: string;
  field?: string;
  value?: string;
  validFrom?: string;
  validUntil?: string | null;
  ingestedAt?: string;
  invalidatedByEpisodeId?: number | null;
  supersededById?: string | null;
  provenanceBadgeClass?: ProvenanceEnvelopeClass;
  householdMemberId?: string;
  toolReceiptSha256?: string;
  toolVerifiedAt?: string;
  quotedThirdParty?: boolean;
  untrustedSourceUri?: string;
  sourceTurnId?: string | null;
  hits?: number;
  createdAt?: string;
  updatedAt?: string;
  /** True when the turn read untrusted outside text (blocks autonomous save unless ownerConfirmed). */
  readOutsideText?: boolean;
  /** True when the human owner explicitly confirmed this exact write. */
  ownerConfirmed?: boolean;
  /** True for autonomous writes (learner/dreamer/agent tools). */
  autonomous?: boolean;
  /** Forces MemoryDojo/MINJA/MemoryGraft poison screening even on direct saves. */
  enforcePoisonCheck?: boolean;
  trust?: "trusted" | "untrusted";
  tainted?: boolean;
  classification?: "public" | "workspace" | "private" | "local-only";
  connectorKind?:
    | "files"
    | "email"
    | "chat"
    | "browser"
    | "calendar"
    | "transcript"
    | "screen_timeline";
  connectorUri?: string;
  /** Connector items this note may hold words from; at most `MAX_CONNECTOR_ITEM_IDS` kept. */
  connectorItemIds?: readonly string[];
  /** The messages each text of it was written from. Left out, it is of the moment it is saved. */
  behind?: MessagesBehind;
}

export interface MutationSourceEvent {
  episodeId?: number;
  turnId?: string;
  at?: string;
  summary?: string;
  contextBucket?: string;
  activeApp?: string;
  mode?: string;
}

export interface TypedPreferenceMutation {
  subject: string;
  field: string;
  value: string;
  source_event: MutationSourceEvent;
  kind?: Extract<MemoryKind, "profile" | "preference" | "project" | "fact">;
  text?: string;
  namespace?: string;
  tags?: string[];
  pinned?: boolean;
  provenanceClass?: ProvenanceClass;
  source?: MemorySource;
  reason?: string;
  readOutsideText?: boolean;
  ownerConfirmed?: boolean;
  autonomous?: boolean;
  relations?: readonly { relation: string; target: string }[];
  /** See `SaveInput.behind`. */
  behind?: MessagesBehind;
}

export interface PreferenceMutationResult {
  memory: Memory;
  created: boolean;
  invalidatedIds: string[];
  invalidatedEdgeIds: string[];
  episodeId: number | null;
  edgeIds: string[];
}

export interface AddGraphEdgeInput {
  sourceEntity: string;
  relation: string;
  targetEntity: string;
  factId?: string | null;
  namespace?: string;
  provenanceClass?: ProvenanceClass;
  sourceTurnId?: string | null;
  validFrom?: string;
  ingestedAt?: string;
  weight?: number;
  readOutsideText?: boolean;
  ownerConfirmed?: boolean;
  autonomous?: boolean;
}

export interface BeliefLineageEntry {
  id: string;
  subject: string;
  field: string;
  value: string;
  text: string;
  active: boolean;
  quarantined: boolean;
  quarantineReason: string | null;
  provenanceClass: ProvenanceClass;
  validFrom: string;
  validUntil: string | null;
  ingestedAt: string;
  invalidatedByEpisodeId: number | null;
  sourceTurnId: string | null;
}

export interface EntityGraphHit {
  factId: string;
  hops: 1 | 2;
  weight: number;
  matchedEntity: string;
  viaRelation: string;
}

export interface EntityGraphExpansionResult {
  seedEntities: string[];
  reachedEntities: string[];
  edges: BiTemporalEdge[];
  factHits: EntityGraphHit[];
}

export interface AllMemoriesOptions {
  includeInvalidated?: boolean;
  includeQuarantined?: boolean;
  includeOutsideTainted?: boolean;
  includeExcluded?: boolean;
  includeUntrusted?: boolean;
  includeLocalOnly?: boolean;
}

export interface MemoryStoreOptions {
  encryptedStore?: EncryptedStore;
  exclusionPolicy?: ExclusionPolicy;
  /**
   * Import a leftover plain `memory.json` found next to the encrypted memory (default:
   * `ASTRA_NAVI_ACCEPT_UNSEALED_ROWS=1`). Without it such a file is refused and left alone.
   */
  acceptUnsealedRows?: boolean;
  /** Also adopt owner rules from that file (default: `ASTRA_NAVI_ACCEPT_LEFTOVER_OWNER_RULES=1`). */
  acceptLeftoverOwnerRules?: boolean;
}

/** Tag on notes brought in from a leftover plain memory file. */
export const LEFTOVER_IMPORT_TAG = "imported-from-leftover";

export function describeLeftover(plan: {
  notes: readonly unknown[];
  rules: readonly unknown[];
  edges: readonly unknown[];
}): string {
  const parts = [
    plan.notes.length > 0 ? `${plan.notes.length} note(s)` : "",
    plan.rules.length > 0 ? `${plan.rules.length} owner rule(s)` : "",
    plan.edges.length > 0 ? `${plan.edges.length} graph edge(s)` : "",
  ].filter(Boolean);
  return parts.join(", ");
}

export interface LeftoverImport {
  /** New notes to add, already marked as imported; never replacements of existing notes. */
  notes: Memory[];
  /** How many of them share an id with an existing note (that note is kept as it is). */
  conflicting: number;
  rules: OwnerRule[];
  edges: BiTemporalEdge[];
}

/** What a forget took out of her notes, for the copies a profile restore kept of them. */
export interface ForgottenNotes {
  readonly gone: readonly Memory[];
  /**
   * He had these notes forgotten themselves, not a message that some of them were made of: the
   * same words under another id go as well, and what was set aside for one of them.
   */
  readonly outright?: boolean;
  /** Notes in whose place another stands, by id: the same one as it is now, or what he typed. */
  readonly now?: ReadonlyMap<string, Memory>;
}

export interface ForgetOptions {
  /** She tidies up by herself: he did not ask for it, and a copy from before a restore keeps it. */
  readonly byHerself?: boolean;
}

/** A set-aside note made current again in memory, with the rows its store copy still needs. */
export interface ReopenedNote {
  memory: Memory;
  cause: Memory | undefined;
  edges: BiTemporalEdge[];
}

export interface EpisodeRecorder {
  recordEpisode(entry: {
    at?: string;
    kind:
      | "memory_mutation"
      | "dream_consolidation"
      | "proactive_alert"
      | "reminder"
      | "standing_order"
      | "window_action"
      | "routine_offer";
    contextBucket: string;
    activeApp: string;
    mode: string;
    summary: string;
    actionKey?: string | null;
    sourceTurnId?: string | null;
    provenanceClass?: ProvenanceClass;
    readOutsideText?: boolean;
    ownerConfirmed?: boolean;
  }): number;
}

export interface SqlFactRow {
  id: string;
  kind: string;
  subject: string;
  field: string;
  value: string;
  text: string;
  namespace: string;
  provenance_class: string;
  source_turn_id: string | null;
  valid_from: string;
  valid_until: string | null;
  ingested_at: string;
  invalidated_by_episode_id: number | null;
  quarantined: number;
  quarantine_reason: string | null;
  hits: number;
}

/** A stored edge: its words are sealed columns, the rest of what it says is in `meta`. */
export interface SqlEdgeRow {
  id: string;
  source_entity: string;
  relation: string;
  target_entity: string;
  fact_id: string | null;
  namespace: string;
  meta: string;
}

export function rowToEdge(row: SqlEdgeRow, enc: EncryptedStore | null = null): BiTemporalEdge {
  // Strict: with encryption on, a plaintext or foreign value is refused, not trusted.
  const unseal = (val: string, ctx: string): string => (enc ? enc.openSealedField(val, ctx) : val);
  const meta = openRequiredMeta(enc, "memory_edges", [row.id], row.meta);
  const provenance = metaText(meta, "provenanceClass");
  return {
    id: row.id,
    sourceEntity: unseal(row.source_entity, `edge:${row.id}:source`),
    relation: unseal(row.relation, `edge:${row.id}:relation`),
    targetEntity: unseal(row.target_entity, `edge:${row.id}:target`),
    factId: row.fact_id,
    namespace: row.namespace ? unseal(row.namespace, `edge:${row.id}:namespace`) : "",
    provenanceClass: (PROVENANCE_CLASSES.includes(provenance as ProvenanceClass)
      ? provenance
      : "owner_direct") as ProvenanceClass,
    sourceTurnId: metaText(meta, "sourceTurnId"),
    validFrom: metaText(meta, "validFrom") ?? "",
    validUntil: metaText(meta, "validUntil"),
    ingestedAt: metaText(meta, "ingestedAt") ?? "",
    invalidatedByEpisodeId: metaNumber(meta, "invalidatedByEpisodeId"),
    quarantined: metaFlag(meta, "quarantined"),
    weight: metaNumber(meta, "weight") ?? 1,
  };
}

/** What `owner_rules.meta` holds for a rule. */
export function ownerRuleMeta(rule: OwnerRule): Record<string, unknown> {
  return { createdAt: rule.createdAt, updatedAt: rule.updatedAt, authoredBy: rule.authoredBy };
}

/** Internal host bridge letting leaf modules operate on `MemoryStore` state without circular imports. */
export interface MemoryStoreContext {
  readonly file: string;
  readonly db: HerStore | null;
  readonly exclusionPolicy: ExclusionPolicy | null;
  readonly acceptUnsealedRows: boolean | undefined;
  readonly acceptLeftoverOwnerRules: boolean | undefined;
  encryptedStore: EncryptedStore | null;
  memories: Memory[];
  rules: OwnerRule[];
  /** Gone from `memories`, and not yet from the disk: a file was busy (`forgetCreatedSince`). */
  unsavedForget?: { ids: string[]; changed: string[]; reopened: ReopenedNote[] } | null;
  edges: BiTemporalEdge[];
  /**
   * The last write failed, or a mirror of it met a busy file: one of them may still hold what
   * `memories` no longer does.
   */
  readonly unsaved: boolean;
  loaded: boolean;
  loadError: unknown;
  holdsInFlight: number;
  encryptedEntryName(): string;
  encryptedFilePath(): string;
  assertWritable(): void;
  graphDb(): HerStore | null;
  persist(): Promise<void>;
  syncToStore(): void;
  /** Before the notes are saved: what older copies of them are to lose too (`purgeBackups` does it). */
  forgetInCopies(what: ForgottenNotes): Promise<void>;
  purgeBackups(): Promise<void>;
  releaseOrphanedHolds(): Promise<void>;
  save(input: SaveInput): Promise<{ memory: Memory; merged: boolean }>;
  update(
    id: string,
    text: string,
    options?: {
      kind?: MemoryKind;
      points?: readonly string[];
      reason?: string;
      readOutsideText?: boolean;
      ownerConfirmed?: boolean;
    },
  ): Promise<Memory | null>;
  invalidateFact(
    id: string,
    options?: {
      episodeId?: number | null;
      supersededById?: string | null;
      at?: string;
      readOutsideText?: boolean;
      ownerConfirmed?: boolean;
      setAside?: SetAsideInput;
    },
  ): Promise<boolean>;
  flagForReview(
    ids: readonly string[],
    code: ReviewCode,
    options?: { at?: string },
  ): Promise<string[]>;
  holdConflictingGuess(input: SaveInput, conflictsWithId: string): Promise<Memory>;
  forgetIds(ids: readonly string[], options?: ForgetOptions): Promise<number>;
}

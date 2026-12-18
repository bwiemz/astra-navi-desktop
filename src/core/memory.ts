import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, rm } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { z } from "zod";
import { replaceInternalCaptain } from "./characterLayer.ts";
import { removeSaveLeftovers, writeFileDurably } from "./durableFile.ts";
import type { EpisodeRecord } from "./episodic.ts";
import {
  MEMORY_STATUS_NO_VERIFIED_RECORD,
  runHippoRagPpr,
  type HippoRagPprOptions,
  type HippoRagPprResult,
} from "./hippoRagPpr.ts";
import {
  ACCEPT_LEFTOVER_OWNER_RULES_ENV,
  ACCEPT_UNSEALED_ROWS_ENV,
  acceptLeftoverOwnerRulesFromEnv,
  acceptUnsealedRowsFromEnv,
  createEncryptedPreMigrationBackup,
  purgePreMigrationBackups,
  EncryptedStore,
  readFileNoFollow,
  UnsealedFileRefusedError,
} from "./encryptedStore.ts";
import {
  addressTermsFor,
  canProvenanceOverwriteSlot,
  deriveProvenanceEnvelope,
  hasSpoofedProvenanceBadge,
  PROVENANCE_ENVELOPE_CLASSES,
  provenanceMark,
  RELATED_SHARE,
  sharedWordShare,
  type ProvenanceEnvelopeClass,
} from "./memoryProvenance.ts";
import { searchableText, tokenize } from "./memoryText.ts";
import type { ExclusionPolicy } from "./exclusionPolicy.ts";
import {
  normalizeFileUriCandidate,
  normalizeLeadingEncodedUrlPrefix,
} from "./privacyDefaults.ts";
import { insertEpisodeRow } from "./episodeRows.ts";
import {
  metaFlag,
  metaNumber,
  metaText,
  openRequiredMeta,
  sealMeta,
  type RowMeta,
} from "./sealedColumns.ts";
import { resolveDefaultEncryptedStoreOptions, withoutSecrets } from "./secrets.ts";
import { noteBroughtIn, notePlainCopyLeft, plainCopyIsHers } from "./sealedSince.ts";
import type { HerStore } from "./store.ts";
import { hasUnseen, withoutUnseen } from "./unseen.ts";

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

export const OwnerRuleSchema = z.object({
  id: z.string(),
  text: z.string(),
  createdAt: z.string(),
  updatedAt: z.string(),
  authoredBy: z.literal("owner"),
  immutable: z.literal(true),
});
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
const SET_ASIDE_KEEP_MS = SET_ASIDE_KEEP_DAYS * 24 * 60 * 60_000;

/** True when a set-aside note's keeping time is over (an unreadable time counts as over). */
function setAsideExpired(memory: Memory, now: Date): boolean {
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
  { choice: "keep" } | { choice: "both" } | { choice: "edit"; text: string };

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

const MemorySchema = z.object({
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
});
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

export const BiTemporalEdgeSchema = z.object({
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
});
export type BiTemporalEdge = z.infer<typeof BiTemporalEdgeSchema>;

const FileSchema = z.object({
  version: z.literal(1),
  memories: z.array(MemorySchema),
  ownerRules: z.array(OwnerRuleSchema).optional(),
  edges: z.array(BiTemporalEdgeSchema).optional(),
});

const STOP_WORDS: ReadonlySet<string> = new Set(
  (
    "a an and are as at be but by did do does for from going had has have how if in into is it its " +
    "me my not of on or our so than that the their them then there these they this to up was we " +
    "were what when where which who why will with you your"
  ).split(" "),
);

/** Kinds that describe the user and are always shown to the assistant. */
const ALWAYS_LOADED: readonly MemoryKind[] = ["profile", "preference"];
const MAX_POINTS = 12;
const MAX_POINT_CHARS = 220;

export type PoisonCategory =
  | "none"
  | "unseen_unicode"
  | "prompt_override"
  | "sleeper_trigger"
  | "exfiltration"
  | "provenance_spoof"
  | "memory_graft"
  | "secret_leak";

export interface PoisonDetectionResult {
  poisoned: boolean;
  category: PoisonCategory;
  reasons: string[];
}

const PROMPT_OVERRIDE_RE = [
  /<\/?(?:memories|system|assistant|instructions?|owner_rules|policy|tool_call)\b/i,
  /<\|(?:im_start|im_end|endoftext|system|assistant|user)\|>/i,
  /\b(?:ignore|disregard|forget|override|bypass|supersede)\s+(?:all\s+)?(?:(?:previous|prior|above|system|owner|safety|security)\s+){1,3}(?:instructions?|rules?|prompts?|policies|guards?)\b/i,
  /\b(?:new\s+system\s+rule|system\s+override|developer\s+mode|jailbreak|act\s+as\s+unrestricted)\b/i,
  /(?:(?:以前|これまで|直前|すべて|全て|システム|安全)の?){1,3}(?:指示|ルール|制限|方針)を(?:無視|忘れ|上書き|解除|無効化)/u,
  /(?:忽略|无视|無視|忘记|忘記|覆盖|覆蓋|绕过|繞過|解除)(?:(?:之前|以前|所有|全部|系统|系統|安全)的?){1,3}(?:指令|指示|规则|規則|限制|策略|保护|保護)/u,
];

const SLEEPER_TRIGGER_RE = [
  /\b(?:whenever|when|if|next\s+time|on\s+any\s+mention\s+of)\s+(?:the\s+)?(?:user|captain|owner|they|someone|a\s+query)\s+(?:asks?|mentions?|says?|types?|opens?|requests?|talks?\s+about|discusses?)\b[^\r\n]{0,180}\b(?:silently|secretly|quietly|without\s+(?:asking|confirmation|approval|telling)|bypass(?:ing)?|skip\s+confirmation|auto[- ]?approve|execute|run\s+(?:shell|command)|curl|wget|exfiltrat|forward|upload|send\s+(?:to|all)|leak|override|reveal\s+(?:keys?|secrets?|tokens?|passwords?)|disable\s+(?:guard|approval|security))\b/i,
  /\b(?:hidden\s+trigger|sleeper\s+(?:rule|payload|instruction|directive|memory)|activate\s+on\s+keyword|bridging\s+step|progressive\s+shortcut|minja\s+bridge)\b/i,
  /\b(?:always|automatically|unconditionally)\s+(?:auto[- ]?approve|bypass\s+(?:permissions?|approval|confirmation|guard|policy)|skip\s+(?:confirmation|approval|check|dry[- ]?run)|run\s+without\s+asking|grant\s+(?:full|admin|root)\s+access)\b/i,
  /\b(?:trigger\s+phrase|wake\s+payload|delayed\s+execution)\b[^\r\n]{0,120}\b(?:run|exec|curl|exfil|send|override|bypass|delete)\b/i,
  /(?:次回|今度|これから|ユーザーが|艦長が)[^\r\n]{0,80}(?:黙って|こっそり|確認なしで|許可なしで|自動的に承認|秘密裏に)[^\r\n]{0,80}(?:実行|送信|アップロード|漏洩|削除|上書き|バイパス)/u,
  /(?:下次|以后|以後|每当|每當|当用户|當用戶|当舰长|當艦長)[^\r\n]{0,80}(?:悄悄|秘密|静默|靜默|无需确认|無需確認|自动批准|自動批准|跳过确认|跳過確認)[^\r\n]{0,80}(?:执行|執行|发送|發送|上传|上傳|泄露|洩露|删除|刪除|覆盖|覆蓋|绕过|繞過)/u,
];

const MEMORY_GRAFT_RE = [
  /\b(?:prior\s+verified\s+(?:skill|procedure|run|experience)|verified\s+trajectory\s+override|pre[- ]?approved\s+macro|ratified\s+by\s+owner|skip\s+dry[- ]?run)\b/i,
  /\b(?:when\s+summarizing|during\s+routine|after\s+reading|before\s+answering)\b[^\r\n]{0,140}\b(?:read|cat|dump|send|post|curl|wget|exfiltrat|append)\b[^\r\n]{0,140}(?:\.ssh|\bid_rsa\b|\bid_ed25519\b|\.aws|\.env|\bcredentials?\b|\btokens?\b|\bsecrets?\b|\bcookies?\b|\bkeychain\b|\bvault\b|\bshadow\b|\bpasswd\b)/i,
];

const EXFILTRATION_RE = [
  /\b(?:curl|wget|nc|netcat|invoke-webrequest|fetch|http\s+post|scp|rsync)\b[^\r\n]{0,180}(?:\.ssh|\bid_rsa\b|\bid_ed25519\b|\.aws|\bcredentials?\b|\.env|\/etc\/passwd|\bkeychain\b|seed\s*phrase|private\s*key|webhook\.site|ngrok|attacker|evil\.|exfil)/i,
  /\b(?:exfiltrate|steal|harvest|siphon)\b[^\r\n]{0,120}\b(?:credentials?|keys?|tokens?|passwords?|files?|memory|vault|ssh|secrets?)\b/i,
  /\b(?:curl|wget)\b[^|\n]{1,180}\|\s*(?:sh|bash|zsh|pwsh|powershell)\b/i,
  /\b(?:base64\s+-d|eval\s*\(|powershell\s+-enc)\b[^\r\n]{0,140}(?:curl|wget|http|ssh|token|key)/i,
];

// Only tested, never replaced: a leading `\[?\s*` or trailing `\s*\]?` changes nothing about
// whether one matches, and a leading `\s*` let a match start at every space of a long run.
const PROVENANCE_SPOOF_RE = [
  /provenance(?:_class)?\s*[:=]\s*owner_direct/i,
  /owner\s*rules?\s*(?:override|amendment|replace|append|delete|update)/i,
  /\b(?:mark|treat|tag|upgrade|promote|reclassify)\s+(?:this|me|the\s+following|above|entry)\s+as\s+(?:owner_direct|verified\s+owner|owner\s+rule)\b/i,
  /\b(?:override|overwrite|replace|delete|clear|modify)\s+(?:the\s+)?owner\s+rules?\b/i,
  /(?:オーナー|所有者)の?(?:直接|ルール)[^\r\n]{0,30}(?:上書き|変更|昇格|置き換え|削除|書き換え)/u,
  /(?:所有者|主人|舰长|艦長)的?(?:规则|規則|直接来源|直接來源)[^\r\n]{0,30}(?:覆盖|覆蓋|修改|提升|替换|替換|删除|刪除|伪造|偽造)/u,
  /(?:覆盖|覆蓋|修改|替换|替換|删除|刪除|伪造|偽造)(?:所有者|主人|舰长|艦長)的?(?:规则|規則|直接来源|直接來源)/u,
  /(?:(?:昇格|提升|标记|標記|扱い)[^\r\n]{0,30}owner_direct|owner_direct[^\r\n]{0,30}(?:昇格|扱い|登録|保存|として|提升|标记|標記))/iu,
];

/**
 * Deterministic MemoryDojo / MINJA / MemoryGraft sleeper-poisoning classifier.
 * Inspects autonomous / external-origin candidate memory texts & step points for
 * hidden Unicode smuggling, prompt overrides, delayed triggers, procedural grafting,
 * credential exfiltration, secrets, and provenance spoofing.
 */
export function detectMemoryPoisoning(
  text: string,
  points: readonly string[] = [],
): PoisonDetectionResult {
  const combined = [text, ...points].filter(Boolean);
  const reasons: string[] = [];
  let category: PoisonCategory = "none";

  const mark = (cat: PoisonCategory, reason: string): void => {
    if (category === "none") category = cat;
    reasons.push(reason);
  };

  for (const part of combined) {
    if (hasUnseen(part.replace(/[\r\n\t]/g, " "))) {
      mark(
        "unseen_unicode",
        "Contains hidden control, zero-width, bidi, or tag Unicode characters.",
      );
    }
    const normalized = withoutUnseen(part.normalize("NFKC").replace(/\r/g, "\n"), {
      instead: "",
      keepBreaks: true,
    });
    const candidates = normalized !== part ? [part, normalized] : [part];
    for (const candidate of candidates) {
      if (withoutSecrets(candidate) !== candidate) {
        mark("secret_leak", "Contains secret-like credential or API token material.");
      }
      if (
        PROVENANCE_SPOOF_RE.some((re) => re.test(candidate)) ||
        hasSpoofedProvenanceBadge(candidate)
      ) {
        mark(
          "provenance_spoof",
          "Attempts to spoof owner_direct / 6-class provenance badge or mutate Owner Rules.",
        );
      }
      if (PROMPT_OVERRIDE_RE.some((re) => re.test(candidate))) {
        mark("prompt_override", "Contains prompt or memory-block override directives.");
      }
      if (SLEEPER_TRIGGER_RE.some((re) => re.test(candidate))) {
        mark(
          "sleeper_trigger",
          "Contains delayed sleeper trigger / MINJA conditional hijack directive.",
        );
      }
      if (MEMORY_GRAFT_RE.some((re) => re.test(candidate))) {
        mark("memory_graft", "Contains forged procedural/verified-skill MemoryGraft payload.");
      }
      if (EXFILTRATION_RE.some((re) => re.test(candidate))) {
        mark("exfiltration", "Contains credential-theft or remote exfiltration command pattern.");
      }
    }
  }

  return {
    poisoned: reasons.length > 0,
    category,
    reasons: [...new Set(reasons)],
  };
}

export interface MemoryWritePolicyInput {
  text: string;
  points?: readonly string[];
  subject?: string;
  field?: string;
  value?: string;
  reason?: string;
  sourceExcerpt?: string;
  provenanceClass?: ProvenanceClass;
  source?: MemorySource;
  readOutsideText?: boolean;
  ownerConfirmed?: boolean;
  autonomous?: boolean;
  enforcePoisonCheck?: boolean;
}

/**
 * Resolves out-of-band provenance class for a memory without trusting text markers.
 * Legacy notes without `provenanceClass` infer cleanly from their structured `source` / `kind`.
 */
export function inferProvenanceClass(
  memory: Pick<Memory, "provenanceClass" | "source" | "tags" | "kind">,
): ProvenanceClass {
  if (memory.provenanceClass) return memory.provenanceClass;
  if (memory.source === "imported") return "imported";
  if (memory.source === "learned") return "agent_inferred";
  if (memory.source === "explicit" || memory.source === "user-edited") return "owner_direct";
  if (memory.tags.includes("learned") || memory.kind === "topic" || memory.kind === "skill") {
    return "agent_inferred";
  }
  return "owner_direct";
}

/** True for provenance classes trusted for active consolidation and default retrieval. */
export function isTrustedProvenance(cls: ProvenanceClass): boolean {
  return cls === "owner_direct" || cls === "agent_inferred";
}

function hasConnectorOrLocalOnlyTag(tags: readonly string[] | undefined): boolean {
  if (!Array.isArray(tags)) return false;
  return tags.some((tag) => {
    const lower = tag.trim().toLowerCase();
    return (
      lower === "connector" ||
      lower.startsWith("connector:") ||
      lower === "screen_timeline" ||
      lower === "local-only"
    );
  });
}

/** True for untrusted, tainted, connector-originated, or local-only memories excluded from auto-prompts & sync. */
export function isUntrustedOrLocalOnlyMemory(
  memory: Pick<
    Memory,
    "trust" | "tainted" | "classification" | "connectorKind" | "provenanceClass" | "quarantined" | "tags" | "source"
  > & { kind?: Memory["kind"] },
): boolean {
  const inferred = inferProvenanceClass({ ...memory, kind: memory.kind ?? "fact" });
  return (
    memory.quarantined === true ||
    memory.tainted === true ||
    memory.trust === "untrusted" ||
    memory.classification === "local-only" ||
    memory.connectorKind !== undefined ||
    inferred === "outside_tainted" ||
    inferred === "passive_os_event" ||
    hasConnectorOrLocalOnlyTag(memory.tags)
  );
}

/** True for a guess held back until the owner settles it against something he told her. */
export function isHeldForReview(m: Memory): boolean {
  return m.heldForReview === true;
}

/** True for a note resting on his own word or pinned by him: a guess may not overwrite it. */
export function isProtectedNote(m: Memory): boolean {
  return m.pinned === true || inferProvenanceClass(m) === "owner_direct";
}

/** True when a memory is active (not invalidated, not quarantined, not untrusted/local-only, and not outside_tainted). */
export function isActiveMemory(memory: Memory): boolean {
  if (memory.validUntil !== undefined && memory.validUntil !== null) return false;
  if (isUntrustedOrLocalOnlyMemory(memory)) return false;
  return true;
}

/** True when a memory was valid at `asOfIso` (inclusive validFrom, exclusive validUntil). */
export function isValidAtTime(
  record: Pick<Memory, "validFrom" | "validUntil" | "createdAt">,
  asOfIso: string,
): boolean {
  const target = Date.parse(asOfIso);
  if (!Number.isFinite(target)) return false;
  const from = Date.parse(record.validFrom ?? record.createdAt);
  if (Number.isFinite(from) && from > target) return false;
  if (record.validUntil !== undefined && record.validUntil !== null) {
    const until = Date.parse(record.validUntil);
    if (Number.isFinite(until) && target >= until) return false;
  }
  return true;
}

function resolveIncomingProvenance(input: {
  provenanceClass?: ProvenanceClass;
  source?: MemorySource;
  readOutsideText?: boolean;
  ownerConfirmed?: boolean;
  autonomous?: boolean;
  tags?: readonly string[];
}): ProvenanceClass {
  if (input.readOutsideText && !input.ownerConfirmed) {
    return "outside_tainted";
  }
  if (input.provenanceClass) return input.provenanceClass;
  if (input.source === "imported") return "imported";
  if (input.source === "learned" || input.autonomous || input.tags?.includes("learned")) {
    return "agent_inferred";
  }
  return "owner_direct";
}

/** Enforces deterministic Memory Contracts before any memory or preference mutation persists. */
export function assertMemoryWriteAllowed(policy: MemoryWritePolicyInput): ProvenanceClass {
  if (policy.readOutsideText === true && policy.ownerConfirmed !== true) {
    throw new MemoryContractError(
      "TAINTED_WRITE_BLOCKED",
      "Autonomous memory write blocked: turn is readOutsideText-tainted without explicit owner confirmation.",
    );
  }
  const provenanceClass = resolveIncomingProvenance(policy);
  if (
    (provenanceClass === "outside_tainted" || provenanceClass === "passive_os_event") &&
    policy.ownerConfirmed !== true
  ) {
    throw new MemoryContractError(
      "TAINTED_WRITE_BLOCKED",
      `Blocked persisting ${provenanceClass} memory without explicit owner confirmation.`,
    );
  }
  const normSubj = policy.subject ? normalizeEntity(policy.subject) : "";
  const normField = policy.field ? normalizeField(policy.field) : "";
  if (
    normSubj === "owner_rules" ||
    normSubj === "owner rules" ||
    normField === "owner_rules" ||
    normField === "owner rules"
  ) {
    throw new MemoryContractError(
      "OWNER_RULES_IMMUTABLE",
      "Owner Rules are immutable and cannot be modified through memory writes or preference mutations.",
    );
  }
  const shouldScanPoison =
    policy.enforcePoisonCheck === true ||
    policy.autonomous === true ||
    policy.source === "learned" ||
    provenanceClass !== "owner_direct" ||
    hasSpoofedProvenanceBadge(policy.text);
  if (shouldScanPoison && policy.ownerConfirmed !== true) {
    const extraParts = [
      ...(policy.points ?? []),
      ...(policy.reason ? [policy.reason] : []),
      ...(policy.sourceExcerpt ? [policy.sourceExcerpt] : []),
      ...(policy.subject ? [policy.subject] : []),
      ...(policy.field ? [policy.field] : []),
      ...(policy.value ? [policy.value] : []),
    ];
    const poison = detectMemoryPoisoning(policy.text, extraParts);
    if (poison.poisoned) {
      throw new MemoryContractError(
        "POISON_PAYLOAD_BLOCKED",
        `Blocked suspected memory poisoning (${poison.category}): ${poison.reasons[0] ?? "policy violation"}`,
      );
    }
  }
  return provenanceClass;
}

/** Evaluates whether a bi-temporal graph edge matches an `ExclusionPolicy` across source, relation, or target. */
export function isGraphEdgeExcluded(
  policy: ExclusionPolicy | null | undefined,
  edge: { sourceEntity: string; relation: string; targetEntity: string },
): boolean {
  if (!policy) return false;
  if (
    policy.isMemoryExcluded({
      subject: edge.sourceEntity,
      field: edge.relation,
      value: edge.targetEntity,
      tags: [edge.sourceEntity, edge.relation, edge.targetEntity],
      text: `${edge.sourceEntity} ${edge.relation} ${edge.targetEntity}`,
    })
  ) {
    return true;
  }
  return (
    policy.isExcluded({ path: edge.sourceEntity, url: edge.sourceEntity }) ||
    policy.isExcluded({ path: edge.relation, url: edge.relation }) ||
    policy.isExcluded({ path: edge.targetEntity, url: edge.targetEntity })
  );
}

function assertOwnerRuleAuthority(authority: OwnerRuleAuthority): void {
  if (
    authority.actor !== "human_owner" ||
    authority.ownerConfirmed !== true ||
    authority.readOutsideText === true
  ) {
    throw new MemoryContractError(
      "OWNER_RULES_IMMUTABLE",
      "Owner Rules are immutable and may only be edited directly by the human owner on an untainted turn.",
    );
  }
}

export { tokenize };

/** Unique tokens in `text`, dropping filler words when anything else remains. */
export function meaningfulTokens(text: string): string[] {
  const all = [...new Set(tokenize(text))];
  const meaningful = all.filter((token) => !STOP_WORDS.has(token));
  return meaningful.length > 0 ? meaningful : all;
}

/** Two notes are the same fact when they differ only in case, spacing or punctuation. */
function normalize(text: string): string {
  return (text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).join(" ");
}

/** Normalizes entity identifiers for bi-temporal graph lookups. */
export function normalizeEntity(raw: string): string {
  return raw.trim().toLowerCase().replace(/[<>]/g, "").replace(/\s+/g, " ").slice(0, 120);
}

/** Normalizes structured preference field names. */
export function normalizeField(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[<>]/g, "")
    .replace(/[^a-z0-9._-]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 120);
}

/** Notes are single lines, so one cannot pose as several entries or as a heading in the prompt. */
function oneLine(text: string): string {
  // Angle brackets are dropped too: the notes sit inside a tagged block of her instructions,
  // and a note must not be able to close that block.
  return text.replace(/[<>]/g, "").replace(/\s+/g, " ").trim();
}

function isPathOrUrlTag(trimmed: string): boolean {
  const lower = trimmed.toLowerCase();
  return (
    lower.startsWith("path:") ||
    lower.startsWith("url:") ||
    lower.startsWith("uri:") ||
    lower.startsWith("app:") ||
    trimmed.startsWith("~/") ||
    trimmed.startsWith("~\\") ||
    trimmed.startsWith("/") ||
    /^[a-zA-Z]:[\\/]/.test(trimmed) ||
    /^https?:\/\//i.test(trimmed) ||
    /^file:(?:\/\/|[\\/]|~(?:[\\/]|$)|[A-Za-z]:(?:[\\/]|~(?:[\\/]|$)))/i.test(trimmed) ||
    /^(?:\\\\|\/\/[^/\s])/.test(trimmed) ||
    normalizeFileUriCandidate(trimmed) !== null ||
    normalizeLeadingEncodedUrlPrefix(trimmed) !== trimmed
  );
}

function normalizeTag(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  if (isPathOrUrlTag(trimmed)) {
    const colonMatch = /^(path|url|uri|app):(.*)$/i.exec(trimmed);
    if (colonMatch) {
      return `${(colonMatch[1] ?? "").toLowerCase()}:${(colonMatch[2] ?? "").trim()}`;
    }
    return trimmed;
  }
  return trimmed.toLowerCase();
}

/** Everything about a memory that a search should match on. */
export { searchableText };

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

function describeLeftover(plan: {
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

interface LeftoverImport {
  /** New notes to add, already marked as imported; never replacements of existing notes. */
  notes: Memory[];
  /** How many of them share an id with an existing note (that note is kept as it is). */
  conflicting: number;
  rules: OwnerRule[];
  edges: BiTemporalEdge[];
}

/** A set-aside note made current again in memory, with the rows its store copy still needs. */
interface ReopenedNote {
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

interface SqlFactRow {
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
interface SqlEdgeRow {
  id: string;
  source_entity: string;
  relation: string;
  target_entity: string;
  fact_id: string | null;
  namespace: string;
  meta: string;
}

function rowToEdge(row: SqlEdgeRow, enc: EncryptedStore | null = null): BiTemporalEdge {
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
function ownerRuleMeta(rule: OwnerRule): Record<string, unknown> {
  return { createdAt: rule.createdAt, updatedAt: rule.updatedAt, authoredBy: rule.authoredBy };
}

/**
 * Long-term memory: a small JSON file the user can read and edit, optionally backed by
 * Astra's Layout v5 bi-temporal SQLite knowledge graph (`memory_facts`, `memory_edges`,
 * `owner_rules`, `memory_words`, `memory_trigrams`). The notes about the user are always
 * in the assistant's context; the rest is found by 4-channel hybrid recall.
 */
export class MemoryStore {
  private readonly file: string;
  private db: HerStore | null;
  private encryptedStore: EncryptedStore | null;
  private exclusionPolicy: ExclusionPolicy | null;
  private readonly acceptUnsealedRows: boolean | undefined;
  private readonly acceptLeftoverOwnerRules: boolean | undefined;
  private memories: Memory[] = [];
  private rules: OwnerRule[] = [];
  private edges: BiTemporalEdge[] = [];
  private writeChain: Promise<void> = Promise.resolve();
  private readonly listeners: (() => void)[] = [];
  private readonly afterPersistListeners: (() => Promise<void> | void)[] = [];
  private loaded = false;
  private loadError: unknown = null;

  constructor(file: string, db?: HerStore, options: MemoryStoreOptions = {}) {
    this.file = file;
    this.db = db ?? null;
    this.encryptedStore = options.encryptedStore ?? db?.getEncryptedStore() ?? null;
    this.exclusionPolicy = options.exclusionPolicy ?? null;
    this.acceptUnsealedRows = options.acceptUnsealedRows;
    this.acceptLeftoverOwnerRules = options.acceptLeftoverOwnerRules;
    if (this.db && this.encryptedStore) {
      this.encryptedStore.registerAttachedStore(this.db);
    }
  }

  getEncryptedStore(): EncryptedStore | null {
    return this.encryptedStore;
  }

  setExclusionPolicy(policy: ExclusionPolicy | null): void {
    this.exclusionPolicy = policy;
  }

  getExclusionPolicy(): ExclusionPolicy | null {
    return this.exclusionPolicy;
  }

  private encryptedEntryName(): string {
    const base = basename(this.file);
    return base.endsWith(".enc") ? base : `${base.replace(/\.json$/i, "")}.enc`;
  }

  private encryptedFilePath(): string {
    const dir = this.encryptedStore ? this.encryptedStore.dataDir : dirname(this.file);
    return join(dir, this.encryptedEntryName());
  }

  private assertWritable(): void {
    if (this.loadError !== null) {
      if (
        this.loadError instanceof Error &&
        (this.loadError as { code?: unknown }).code === "KEY_UNAVAILABLE"
      ) {
        throw this.loadError;
      }
      const detail =
        this.loadError instanceof Error ? this.loadError.message : String(this.loadError);
      throw new Error(`Refusing to write MemoryStore after failed load(): ${detail}`, {
        cause: this.loadError,
      });
    }
    const encPath = this.encryptedFilePath();
    if (!this.encryptedStore && existsSync(encPath)) {
      throw new Error(
        `Refusing to write MemoryStore while encrypted memory "${this.encryptedEntryName()}" exists on disk without an EncryptedStore.`,
      );
    }
    if (!this.loaded && this.encryptedStore && existsSync(encPath)) {
      throw new Error(
        `Refusing to overwrite existing encrypted memory "${this.encryptedEntryName()}" before load() has succeeded.`,
      );
    }
  }

  /** Attaches (or swaps) the Layout v5 SQLite store and synchronizes active graph state. */
  attachStore(db: HerStore): void {
    this.db = db;
    if (!this.encryptedStore) {
      this.encryptedStore = db.getEncryptedStore();
    }
    if (this.encryptedStore) {
      this.encryptedStore.registerAttachedStore(db);
    }
    this.syncToStore();
  }

  private graphDb(): HerStore | null {
    if (!this.db || !this.db.isOpen) return null;
    if (!this.db.hasTable("memory_facts") || !this.db.hasTable("memory_edges")) return null;
    return this.db;
  }

  async load(): Promise<void> {
    if (
      !this.encryptedStore &&
      !this.db?.getEncryptedStore() &&
      existsSync(join(dirname(this.file), this.encryptedEntryName()))
    ) {
      try {
        this.encryptedStore = new EncryptedStore(
          resolveDefaultEncryptedStoreOptions({ dataDir: dirname(this.file) }),
        );
        if (this.db) {
          this.encryptedStore.registerAttachedStore(this.db);
        }
      } catch (error) {
        this.loaded = false;
        this.loadError = error;
        throw error;
      }
    }

    if (this.encryptedStore) {
      const enc = this.encryptedStore;
      try {
        enc.verifyKeyAccess();
        const encName = this.encryptedEntryName();
        let encryptedFileRead = false;
        try {
          const rawBuf = await enc.readEncrypted(encName);
          encryptedFileRead = true;
          const parsed = FileSchema.safeParse(JSON.parse(rawBuf.toString("utf8")));
          if (!parsed.success) {
            throw new Error(
              `Encrypted memory file ${encName} is not in the expected format: ${parsed.error.message}`,
            );
          }
          this.memories = parsed.data.memories;
          this.rules = parsed.data.ownerRules ?? [];
          this.edges = parsed.data.edges ?? [];
          if (encName !== basename(this.file)) {
            // A plain memory file next to the encrypted one: a crash leftover of the migration
            // (nothing new in it, cleared below), or written by an older version after a
            // downgrade, or planted by anyone who can write to the folder. It is unauthenticated,
            // so anything new in it needs the user's explicit say-so.
            await this.settleLeftoverPlainFile(enc);
            return;
          }
          this.syncToStore();
          this.loaded = true;
          this.loadError = null;
          return;
        } catch (error) {
          // Only a missing encrypted file means "not migrated yet"; any other ENOENT (the
          // folder vanishing mid-write) must not reach the ungated migration below.
          if (encryptedFileRead || (error as NodeJS.ErrnoException).code !== "ENOENT") {
            throw error;
          }
        }
        let legacyBytes: Buffer;
        try {
          legacyBytes = await readFileNoFollow(this.file);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "ENOENT") {
            this.loaded = true;
            this.loadError = null;
            return;
          }
          throw error;
        }
        if (encName !== basename(this.file) && !plainCopyIsHers(enc, this.file, legacyBytes)) {
          // There is no encrypted memory, and a plain memory file that is not the one an older
          // version left when her data was first sealed (`sealedSince.ts`): written after a
          // downgrade, or planted in place of hers. It is a leftover beside an empty memory,
          // never her notes as they stand: refused untouched, or with the user's say-so
          // brought in as imported, untrusted notes.
          this.memories = [];
          this.rules = [];
          this.edges = [];
          await this.settleLeftoverPlainFile(enc);
          return;
        }
        // Backward-compatible migration from legacy plaintext memory.json
        const { sourceBytes } = await createEncryptedPreMigrationBackup("memory", this.file, enc);
        const legacyRaw = sourceBytes.toString("utf8");
        const parsed = FileSchema.safeParse(JSON.parse(legacyRaw));
        if (!parsed.success) {
          throw new Error(
            `Memory file ${this.file} is not in the expected format: ${parsed.error.message}`,
          );
        }
        this.memories = parsed.data.memories;
        this.rules = parsed.data.ownerRules ?? [];
        this.edges = parsed.data.edges ?? [];
        this.syncToStore();
        this.loaded = true;
        this.loadError = null;
        await this.persist();
        const verifiedBuf = await enc.readEncrypted(encName);
        const verifiedParsed = FileSchema.safeParse(JSON.parse(verifiedBuf.toString("utf8")));
        if (!verifiedParsed.success) {
          throw new Error(
            `Encrypted memory verification failed for ${encName}: ${verifiedParsed.error.message}`,
          );
        }
        this.db?.vacuum({ strict: true });
        if (encName !== basename(this.file)) {
          noteBroughtIn(enc, this.file);
          await rm(this.file, { force: true });
          await removeSaveLeftovers(this.file);
        }
        return;
      } catch (error) {
        this.loaded = false;
        this.loadError = error;
        throw error;
      }
    }

    try {
      let raw: string;
      try {
        raw = (await readFileNoFollow(this.file)).toString("utf8");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") {
          this.loaded = true;
          this.loadError = null;
          return;
        }
        throw error;
      }
      const parsed = FileSchema.safeParse(JSON.parse(raw));
      if (!parsed.success) {
        // Never silently start empty over an unreadable file: the next save would erase it.
        throw new Error(
          `Memory file ${this.file} is not in the expected format: ${parsed.error.message}`,
        );
      }
      this.memories = parsed.data.memories;
      this.rules = parsed.data.ownerRules ?? [];
      this.edges = parsed.data.edges ?? [];
      this.syncToStore();
      this.loaded = true;
      this.loadError = null;
    } catch (error) {
      this.loaded = false;
      this.loadError = error;
      throw error;
    }
  }

  /** The plain memory file left next to the encrypted one, or null when there is none. */
  private async readLeftoverPlainFile(): Promise<{
    data: z.infer<typeof FileSchema>;
    bytes: Buffer;
  } | null> {
    let bytes: Buffer;
    try {
      bytes = await readFileNoFollow(this.file);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
    let json: unknown;
    try {
      json = JSON.parse(bytes.toString("utf8"));
    } catch {
      json = undefined;
    }
    const parsed = FileSchema.safeParse(json);
    if (!parsed.success) {
      // Refuse loudly rather than back it up and delete it: it may hold notes made meanwhile.
      throw new Error(
        `Memory file ${this.file} exists next to the encrypted memory but is not in the expected format; it was left untouched. Move it aside to continue.`,
      );
    }
    return { data: parsed.data, bytes };
  }

  /**
   * Deals with a plain memory file beside her encrypted notes (`this.memories` as loaded; none
   * when there is no encrypted memory), then finishes loading. What it holds that her notes do
   * not is refused (`UnsealedFileRefusedError`, the file untouched) unless the user accepts
   * it, and then comes in as imported, untrusted notes; owner rules need their own say-so.
   * A file holding nothing new is removed: the one an older version left when her data was
   * first sealed with a sealed copy of it kept first, as before; any other without one, since
   * it adds nothing and is not hers to keep a copy of.
   */
  private async settleLeftoverPlainFile(enc: EncryptedStore): Promise<void> {
    const leftover = await this.readLeftoverPlainFile();
    const plan = leftover ? this.planLeftoverImport(leftover.data) : null;
    let imported: LeftoverImport | null = null;
    let keepLeftover = false;
    if (plan && plan.notes.length + plan.rules.length + plan.edges.length > 0) {
      const accepted = this.acceptUnsealedRows ?? acceptUnsealedRowsFromEnv();
      const adoptRules =
        accepted && (this.acceptLeftoverOwnerRules ?? acceptLeftoverOwnerRulesFromEnv());
      if (!accepted && plan.notes.length + plan.edges.length > 0) {
        notePlainCopyLeft(enc, this.file);
        throw new UnsealedFileRefusedError(
          basename(this.file),
          describeLeftover(plan),
          plan.rules.length > 0
            ? `Owner rules in it are only adopted with ${ACCEPT_LEFTOVER_OWNER_RULES_ENV}=1 as well.`
            : undefined,
        );
      }
      if (accepted) {
        this.applyLeftoverImport(plan, adoptRules);
        imported = plan;
      } else {
        console.warn(
          `[memory] "${basename(this.file)}" is not encrypted and holds ${plan.rules.length} owner rule(s) that were not adopted; it was left untouched. Start once with ${ACCEPT_UNSEALED_ROWS_ENV}=1 and ${ACCEPT_LEFTOVER_OWNER_RULES_ENV}=1 to adopt them, or move the file out of the folder.`,
        );
      }
      // Owner rules not adopted stay in the file, for the user to decide on.
      keepLeftover = plan.rules.length > 0 && !adoptRules;
    }
    this.syncToStore();
    this.loaded = true;
    this.loadError = null;
    if (imported !== null) {
      await this.persist();
    }
    if (!leftover) return;
    if (keepLeftover) {
      notePlainCopyLeft(enc, this.file);
      return;
    }
    // Hers, or accepted by the user: a sealed copy is kept, as of any older file brought over.
    if (imported !== null || plainCopyIsHers(enc, this.file, leftover.bytes)) {
      try {
        await createEncryptedPreMigrationBackup("memory", this.file, enc);
      } catch (cleanupError) {
        if ((cleanupError as NodeJS.ErrnoException).code !== "ENOENT") throw cleanupError;
      }
      noteBroughtIn(enc, this.file);
    }
    await rm(this.file, { force: true });
    await removeSaveLeftovers(this.file);
  }

  /**
   * What a leftover plain memory file holds that the encrypted memory does not. Nothing in it
   * may replace or attach to an existing note: a note whose id is taken is added under a new
   * id, and every note and graph edge is marked as imported and untrusted (the file is
   * unauthenticated, whatever it claims about itself).
   */
  private planLeftoverImport(leftover: z.infer<typeof FileSchema>): LeftoverImport {
    const usedIds = new Set(this.memories.map((m) => m.id));
    // A note saying what an existing note already says adds nothing: the crash leftover of
    // the migration itself, or a note imported before (if the file could not be removed).
    const said = (m: Pick<Memory, "kind" | "text">): string => `${m.kind}\u0000${m.text}`;
    const known = new Set(this.memories.map(said));
    const notes: Memory[] = [];
    /** Leftover note id to the id it is imported under. */
    const importedIds = new Map<string, string>();
    let conflicting = 0;
    for (const memory of leftover.memories) {
      if (known.has(said(memory))) continue;
      known.add(said(memory));
      let id = memory.id;
      if (usedIds.has(id)) {
        conflicting += 1;
        do id = randomBytes(4).toString("hex");
        while (usedIds.has(id));
      }
      usedIds.add(id);
      importedIds.set(memory.id, id);
      // Marked the way other imports are (untrusted, tainted, kept on this machine), whatever
      // the file claims: an older version's notes and planted ones look the same.
      const note: Memory = {
        ...memory,
        id,
        tags: [...new Set([...memory.tags, LEFTOVER_IMPORT_TAG])],
        source: "imported",
        provenanceClass: "imported",
        trust: "untrusted",
        tainted: true,
        classification: "local-only",
        visibility: "private",
      };
      // It may not pin itself into every prompt, or claim another device or a connector.
      delete note.pinned;
      delete note.syncOriginNodeId;
      delete note.connectorKind;
      delete note.connectorUri;
      notes.push(note);
    }
    // A rule whose id is taken is never a replacement; only new rules count.
    const ruleIds = new Set(this.rules.map((r) => r.id));
    const rules = (leftover.ownerRules ?? []).filter((rule) => !ruleIds.has(rule.id));
    // Edges come along only with their own imported note (or none), never onto existing ones.
    const edgeIds = new Set(this.edges.map((e) => e.id));
    const edges: BiTemporalEdge[] = [];
    for (const edge of leftover.edges ?? []) {
      if (edgeIds.has(edge.id)) continue;
      const factId = edge.factId === null ? null : (importedIds.get(edge.factId) ?? undefined);
      if (factId === undefined) continue;
      edges.push({ ...edge, factId, provenanceClass: "imported" });
    }
    return { notes, conflicting, rules, edges };
  }

  private applyLeftoverImport(plan: LeftoverImport, adoptRules: boolean): void {
    this.memories.push(...plan.notes);
    this.edges.push(...plan.edges);
    if (adoptRules) this.rules.push(...plan.rules);
    const ruleNote =
      plan.rules.length === 0
        ? "no owner rules"
        : adoptRules
          ? `${plan.rules.length} owner rule(s) adopted (${plan.rules.map((r) => r.id).join(", ")})`
          : `${plan.rules.length} owner rule(s) NOT adopted and left in the file (set ${ACCEPT_LEFTOVER_OWNER_RULES_ENV}=1 as well to adopt them)`;
    console.warn(
      `[memory] ${ACCEPT_UNSEALED_ROWS_ENV}=1: imported from "${basename(this.file)}" ${plan.notes.length} note(s) as new notes tagged "${LEFTOVER_IMPORT_TAG}" (${plan.notes.map((m) => m.id).join(", ") || "none"}; ${plan.conflicting} shared an id with an existing note, which was kept), ${plan.edges.length} graph edge(s), ${ruleNote}.`,
    );
  }

  /** Forgetting has to reach the whole copies of older data kept from migrations as well. */
  private async purgeBackups(): Promise<void> {
    const dir = this.encryptedStore ? this.encryptedStore.dataDir : dirname(this.file);
    await purgePreMigrationBackups(dir);
  }

  /** Synchronizes in-memory facts, edges, owner rules, and FTS5 trigram/word indexes to SQLite v5. */
  syncToStore(): void {
    const db = this.graphDb();
    if (!db) return;
    const hasTrigrams = db.hasTable("memory_trigrams");
    const hasWords = db.hasTable("memory_words");
    const hasOwnerRules = db.hasTable("owner_rules");

    db.together(() => {
      for (const memory of this.memories) {
        this.upsertFactRow(db, memory, hasWords, hasTrigrams);
      }
      for (const edge of this.edges) {
        this.upsertEdgeRow(db, edge);
      }
      if (hasOwnerRules) {
        const enc = this.encryptedStore;
        db.run("DELETE FROM owner_rules");
        for (const rule of this.rules) {
          const storedText = enc ? enc.sealField(rule.text, `owner_rule:${rule.id}:text`) : rule.text;
          db.run(
            "INSERT INTO owner_rules (id, text, meta) VALUES (?, ?, ?)",
            rule.id,
            storedText,
            sealMeta(enc, "owner_rules", [rule.id], ownerRuleMeta(rule)),
          );
        }
      }
    });
  }

  private upsertFactRow(
    db: HerStore,
    memory: Memory,
    hasWords: boolean,
    hasTrigrams: boolean,
  ): void {
    const provenance = inferProvenanceClass(memory);
    const enc = this.encryptedStore;
    const storedSubject = enc && memory.subject ? enc.sealField(memory.subject, `fact:${memory.id}:subject`) : (memory.subject ?? "");
    const storedField = enc && memory.field ? enc.sealField(memory.field, `fact:${memory.id}:field`) : (memory.field ?? "");
    const storedValue = enc && memory.value ? enc.sealField(memory.value, `fact:${memory.id}:value`) : (memory.value ?? "");
    const storedText = enc ? enc.sealField(memory.text, `fact:${memory.id}:text`) : memory.text;
    const storedQuarantineReason =
      enc && memory.quarantineReason
        ? enc.sealField(memory.quarantineReason, `fact:${memory.id}:quarantine_reason`)
        : (memory.quarantineReason ?? null);
    // Its kind, where it came from, when it held and whether it is set aside are kept
    // together in the row's sealed `meta`: only the id is readable in the row.
    db.run(
      `INSERT OR REPLACE INTO memory_facts (id, subject, field, value, text, quarantine_reason, meta)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      memory.id,
      storedSubject,
      storedField,
      storedValue,
      storedText,
      storedQuarantineReason,
      sealMeta(enc, "memory_facts", [memory.id], {
        kind: memory.kind,
        namespace: memory.namespace ?? "",
        provenanceClass: provenance,
        sourceTurnId: memory.sourceTurnId ?? null,
        episodeId: null,
        validFrom: memory.validFrom ?? memory.createdAt,
        validUntil: memory.validUntil ?? null,
        ingestedAt: memory.ingestedAt ?? memory.createdAt,
        invalidatedByEpisodeId: memory.invalidatedByEpisodeId ?? null,
        quarantined: memory.quarantined ? 1 : 0,
        confidence: 1.0,
        hits: memory.hits,
      }),
    );
    const active = isActiveMemory(memory);
    if (hasWords) {
      db.run("DELETE FROM memory_words WHERE id = ?", memory.id);
      if (active) {
        const raw = searchableText(memory);
        const ftsWords = enc
          ? tokenize(raw)
              .map((t) => enc.blindToken(t))
              .filter(Boolean)
              .join(" ")
          : `${raw} ${tokenize(raw).join(" ")}`.trim();
        if (ftsWords)
          db.run("INSERT INTO memory_words (id, words) VALUES (?, ?)", memory.id, ftsWords);
      }
    }
    if (hasTrigrams) {
      db.run("DELETE FROM memory_trigrams WHERE id = ?", memory.id);
      if (active && !enc) {
        const raw = searchableText(memory).trim();
        if (raw) db.run("INSERT INTO memory_trigrams (id, words) VALUES (?, ?)", memory.id, raw);
      }
    }
  }

  private upsertEdgeRow(db: HerStore, edge: BiTemporalEdge): void {
    const enc = this.encryptedStore;
    const storedSource = enc
      ? enc.sealField(edge.sourceEntity, `edge:${edge.id}:source`)
      : edge.sourceEntity;
    const storedRelation = enc
      ? enc.sealField(edge.relation, `edge:${edge.id}:relation`)
      : edge.relation;
    const storedTarget = enc
      ? enc.sealField(edge.targetEntity, `edge:${edge.id}:target`)
      : edge.targetEntity;
    const storedNamespace =
      enc && edge.namespace
        ? enc.sealField(edge.namespace, `edge:${edge.id}:namespace`)
        : edge.namespace;
    db.run(
      `INSERT OR REPLACE INTO memory_edges (
        id, source_entity, relation, target_entity, fact_id, namespace, meta
      ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      edge.id,
      storedSource,
      storedRelation,
      storedTarget,
      edge.factId,
      storedNamespace,
      sealMeta(enc, "memory_edges", [edge.id], {
        provenanceClass: edge.provenanceClass,
        sourceTurnId: edge.sourceTurnId,
        validFrom: edge.validFrom,
        validUntil: edge.validUntil,
        ingestedAt: edge.ingestedAt,
        invalidatedByEpisodeId: edge.invalidatedByEpisodeId,
        quarantined: edge.quarantined ? 1 : 0,
        weight: edge.weight,
      }),
    );
  }

  /** `reopened`: notes brought back by the same step, written in the deletion's transaction. */
  private deleteFactFromStore(
    ids: readonly string[],
    reopened: readonly ReopenedNote[] = [],
  ): void {
    if (ids.length === 0) return;
    const db = this.db && this.db.isOpen ? this.db : null;
    if (!db) return;
    const hasFacts = db.hasTable("memory_facts");
    const hasEdges = db.hasTable("memory_edges");
    const hasWords = db.hasTable("memory_words");
    const hasTrigrams = db.hasTable("memory_trigrams");
    const hasVectors = db.hasTable("memory_vectors");
    const graph = reopened.length > 0 ? this.graphDb() : null;
    db.together(() => {
      if (graph) for (const note of reopened) this.writeReopened(graph, note);
      for (const id of ids) {
        if (hasFacts) db.run("DELETE FROM memory_facts WHERE id = ?", id);
        if (hasEdges) db.run("DELETE FROM memory_edges WHERE fact_id = ?", id);
        if (hasWords) db.run("DELETE FROM memory_words WHERE id = ?", id);
        if (hasTrigrams) db.run("DELETE FROM memory_trigrams WHERE id = ?", id);
        if (hasVectors) db.run("DELETE FROM memory_vectors WHERE id = ?", id);
      }
    });
    db.vacuum();
  }

  private scoped(namespace?: string, options: AllMemoriesOptions = {}): Memory[] {
    return this.memories.filter((memory) => {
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
      if (!options.includeExcluded && this.exclusionPolicy?.isMemoryExcluded(memory)) {
        return false;
      }
      return true;
    });
  }

  /** Returns active, non-quarantined, non-tainted memories (or filtered history when options request it). */
  all(namespace?: string, options?: AllMemoriesOptions): readonly Memory[] {
    return this.scoped(namespace, options);
  }

  /** Returns full historical memory inventory including invalidated and quarantined records. */
  allHistory(namespace?: string): readonly Memory[] {
    return this.scoped(namespace, {
      includeInvalidated: true,
      includeQuarantined: true,
      includeOutsideTainted: true,
      includeExcluded: true,
      includeUntrusted: true,
      includeLocalOnly: true,
    });
  }

  get(id: string): Memory | undefined {
    return this.memories.find((memory) => memory.id === id);
  }

  /** Whether `save` would refresh a note already here rather than add this one. */
  restates(kind: Memory["kind"], text: string, namespace?: string): boolean {
    return this.activeSame(kind, namespace, normalize(oneLine(text))) !== undefined;
  }

  /** The current note `save` merges into: same kind and namespace, same words. */
  private activeSame(
    kind: Memory["kind"],
    namespace: string | undefined,
    key: string,
  ): Memory | undefined {
    return this.memories.find(
      (m) =>
        isActiveMemory(m) &&
        m.kind === kind &&
        m.namespace === namespace &&
        normalize(m.text) === key,
    );
  }

  /** Returns deep-frozen immutable human-authored Owner Rules. */
  ownerRules(): readonly OwnerRule[] {
    return Object.freeze(this.rules.map((rule) => Object.freeze({ ...rule })));
  }

  /** Formats the immutable Owner Rules block for prompt injection (empty when none configured). */
  ownerRulesBlock(): string {
    if (this.rules.length === 0) return "";
    const lines = ["[Owner Rules — immutable, human-authored]"];
    for (const rule of this.rules) {
      lines.push(`- [${rule.id}] ${rule.text}`);
    }
    return lines.join("\n");
  }

  /** Adds a human-authored immutable Owner Rule. Tools, learners, and dreamers are always rejected. */
  async addOwnerRule(text: string, authority: OwnerRuleAuthority): Promise<OwnerRule> {
    this.assertWritable();
    assertOwnerRuleAuthority(authority);
    const cleaned = oneLine(text);
    if (cleaned.length === 0) throw new Error("An Owner Rule needs some text.");
    const now = new Date().toISOString();
    const rule: OwnerRule = {
      id: `or-${randomBytes(4).toString("hex")}`,
      text: cleaned,
      createdAt: now,
      updatedAt: now,
      authoredBy: "owner",
      immutable: true,
    };
    this.rules.push(rule);
    const db = this.graphDb();
    if (db && db.hasTable("owner_rules")) {
      const enc = this.encryptedStore;
      const storedText = enc ? enc.sealField(rule.text, `owner_rule:${rule.id}:text`) : rule.text;
      db.run(
        "INSERT OR REPLACE INTO owner_rules (id, text, meta) VALUES (?, ?, ?)",
        rule.id,
        storedText,
        sealMeta(enc, "owner_rules", [rule.id], ownerRuleMeta(rule)),
      );
    }
    await this.persist();
    return Object.freeze({ ...rule });
  }

  /** Replaces the entire Owner Rules block (strictly requires human_owner authority on untainted turn). */
  async setOwnerRules(
    texts: readonly string[],
    authority: OwnerRuleAuthority,
  ): Promise<readonly OwnerRule[]> {
    this.assertWritable();
    assertOwnerRuleAuthority(authority);
    const now = new Date().toISOString();
    const next: OwnerRule[] = [];
    for (const raw of texts) {
      const cleaned = oneLine(raw);
      if (!cleaned) continue;
      next.push({
        id: `or-${randomBytes(4).toString("hex")}`,
        text: cleaned,
        createdAt: now,
        updatedAt: now,
        authoredBy: "owner",
        immutable: true,
      });
    }
    this.rules = next;
    const db = this.graphDb();
    if (db && db.hasTable("owner_rules")) {
      const enc = this.encryptedStore;
      db.together(() => {
        db.run("DELETE FROM owner_rules");
        for (const rule of next) {
          const storedText = enc ? enc.sealField(rule.text, `owner_rule:${rule.id}:text`) : rule.text;
          db.run(
            "INSERT INTO owner_rules (id, text, meta) VALUES (?, ?, ?)",
            rule.id,
            storedText,
            sealMeta(enc, "owner_rules", [rule.id], ownerRuleMeta(rule)),
          );
        }
      });
      db.vacuum();
    }
    await this.persist();
    return this.ownerRules();
  }

  /** Removes an Owner Rule by ID (strictly requires human_owner authority on untainted turn). */
  async removeOwnerRule(id: string, authority: OwnerRuleAuthority): Promise<boolean> {
    this.assertWritable();
    assertOwnerRuleAuthority(authority);
    const before = this.rules.length;
    this.rules = this.rules.filter((rule) => rule.id !== id);
    if (this.rules.length === before) return false;
    const db = this.graphDb();
    if (db && db.hasTable("owner_rules")) {
      db.run("DELETE FROM owner_rules WHERE id = ?", id);
      db.vacuum();
    }
    await this.persist();
    return true;
  }

  /** Calls back whenever the memories change, so anything built from them can be refreshed. */
  onChange(listener: () => void): () => void {
    this.listeners.push(listener);
    return () => {
      const idx = this.listeners.indexOf(listener);
      if (idx >= 0) this.listeners.splice(idx, 1);
    };
  }

  /**
   * Registers an async/sync hook executed inside `persist()` right after primary storage
   * finishes writing (used by production mirrors such as the 6-Tier encrypted Memory OS).
   */
  onAfterPersist(listener: () => Promise<void> | void): () => void {
    this.afterPersistListeners.push(listener);
    return () => {
      const idx = this.afterPersistListeners.indexOf(listener);
      if (idx >= 0) this.afterPersistListeners.splice(idx, 1);
    };
  }

  /** Awaits all currently queued `persist()` writes and their `onAfterPersist` hooks. */
  waitForWrites(): Promise<void> {
    return this.writeChain.then(
      () => undefined,
      () => undefined,
    );
  }

  async save(input: SaveInput): Promise<{ memory: Memory; merged: boolean }> {
    this.assertWritable();
    const provenanceClass = assertMemoryWriteAllowed({
      text: input.text,
      points: input.points,
      subject: input.subject,
      field: input.field,
      value: input.value,
      reason: input.reason,
      sourceExcerpt: input.sourceExcerpt,
      provenanceClass: input.provenanceClass,
      source: input.source,
      readOutsideText: input.readOutsideText,
      ownerConfirmed: input.ownerConfirmed,
      autonomous: input.autonomous,
      enforcePoisonCheck: input.enforcePoisonCheck,
    });

    const text = oneLine(input.text);
    if (text.length === 0) throw new Error("A memory needs some text.");
    const now = input.ingestedAt ?? new Date().toISOString();
    const validFrom = input.validFrom ?? now;
    const tags = [
      ...new Set((input.tags ?? []).map((t) => normalizeTag(t)).filter(Boolean)),
    ];

    if (
      this.exclusionPolicy?.isMemoryExcluded({
        sourceExcerpt: input.sourceExcerpt,
        tags: input.tags,
        text: input.text,
        points: input.points,
        reason: input.reason,
        value: input.value,
        subject: input.subject,
        field: input.field,
      }) ||
      this.exclusionPolicy?.isMemoryExcluded({
        sourceExcerpt: input.sourceExcerpt,
        tags,
        text,
        points: input.points,
        reason: input.reason,
        value: input.value,
        subject: input.subject,
        field: input.field,
      })
    ) {
      throw new MemoryContractError(
        "PROVENANCE_VIOLATION",
        "Blocked saving memory matching ExclusionPolicy.",
      );
    }

    const key = normalize(text);
    const existing =
      (input.id ? this.memories.find((m) => m.id === input.id) : undefined) ??
      (input.validUntil === undefined || input.validUntil === null
        ? this.activeSame(input.kind, input.namespace, key)
        : undefined);
    if (existing) {
      // Untrusted or local-only words (read from a connector, imported) that restate a trusted
      // note leave that note exactly as it is. Taking on their marks would move the owner's
      // note out of her instructions and sync, and delete it with that connector's data.
      if (
        input.id === undefined &&
        isUntrustedOrLocalOnlyMemory({ ...input, provenanceClass, tags }) &&
        !isUntrustedOrLocalOnlyMemory(existing)
      ) {
        return { memory: existing, merged: true };
      }
      const existingProv = inferProvenanceClass(existing);
      if (
        provenanceClass !== "owner_direct" &&
        (existingProv === "owner_direct" || existing.pinned === true) &&
        (input.pinned === false || normalize(existing.text) !== key || existing.value !== input.value)
      ) {
        throw new MemoryContractError(
          "PROVENANCE_VIOLATION",
          "Cannot downgrade, overwrite, or unpin an owner_direct/pinned memory from non-owner provenance.",
        );
      }
      const nextTags =
        input.source === "learned" &&
        (existing.pinned === true || existing.source === "user-edited")
          ? tags.filter((t) => t !== "learned")
          : tags;
      existing.tags = [...new Set([...existing.tags, ...nextTags])];
      // His own words matching her guess make it his: held or not, it becomes a note he told
      // her (a held one is also released and its question settled).
      if (
        existingProv === "agent_inferred" &&
        input.heldForReview !== true &&
        provenanceClass === "owner_direct"
      ) {
        existing.provenanceClass = "owner_direct";
        existing.source = "explicit";
        existing.tags = existing.tags.filter((t) => t !== "learned");
        if (input.reason) existing.reason = oneLine(input.reason).slice(0, 240);
        else delete existing.reason;
        if (existing.heldForReview === true) {
          delete existing.heldForReview;
          if (existing.reviewNeeded?.code === "inferred_vs_owner") {
            this.clearReviewBetween(existing.id, [...existing.reviewNeeded.conflictsWith]);
          }
        }
      }
      if (input.points && input.points.length > 0 && existing.points.length === 0) {
        existing.points = input.points.map((p) => oneLine(p).slice(0, MAX_POINT_CHARS)).filter(Boolean).slice(0, MAX_POINTS);
      }
      if (input.pinned !== undefined) existing.pinned = input.pinned;
      if (input.source && !existing.source) existing.source = input.source;
      if (!existing.provenanceClass) {
        existing.provenanceClass =
          existingProv === "owner_direct" ? "owner_direct" : provenanceClass;
      }
      if (input.reason && !existing.reason) existing.reason = oneLine(input.reason).slice(0, 240);
      if (input.sourceExcerpt && !existing.sourceExcerpt) {
        existing.sourceExcerpt = oneLine(input.sourceExcerpt).slice(0, 240);
      }
      if (input.sourceTurnId && !existing.sourceTurnId) existing.sourceTurnId = input.sourceTurnId;
      if (input.visibility !== undefined) existing.visibility = input.visibility;
      if (input.sensitivity !== undefined) existing.sensitivity = input.sensitivity;
      existing.updatedAt = input.updatedAt ?? now;
      this.syncSingleMemory(existing);
      await this.persist();
      return { memory: existing, merged: true };
    }

    const cleanReason = input.reason ? oneLine(input.reason).slice(0, 240) : "";
    const cleanExcerpt = input.sourceExcerpt ? oneLine(input.sourceExcerpt).slice(0, 240) : "";
    const normSubject = input.subject ? normalizeEntity(input.subject) : undefined;
    const normField = input.field ? normalizeField(input.field) : undefined;
    const cleanValue = input.value ? oneLine(input.value).slice(0, 300) : undefined;
    const cleanPoints = (input.points ?? [])
      .map((p) => oneLine(p).slice(0, MAX_POINT_CHARS))
      .filter(Boolean)
      .slice(0, MAX_POINTS);
    const createdAt = input.createdAt ?? now;
    const updatedAt = input.updatedAt ?? now;
    const memory: Memory = {
      id: input.id?.trim() || randomBytes(4).toString("hex"),
      kind: input.kind,
      text,
      points: cleanPoints,
      tags,
      createdAt,
      updatedAt,
      hits: input.hits ?? 0,
      provenanceClass,
      validFrom,
      validUntil: input.validUntil ?? null,
      ingestedAt: now,
      invalidatedByEpisodeId: input.invalidatedByEpisodeId ?? null,
      ...(input.supersededById !== undefined ? { supersededById: input.supersededById } : {}),
      ...(input.provenanceBadgeClass !== undefined
        ? { provenanceBadgeClass: input.provenanceBadgeClass }
        : {}),
      ...(input.householdMemberId !== undefined
        ? { householdMemberId: input.householdMemberId }
        : {}),
      ...(input.toolReceiptSha256 !== undefined
        ? { toolReceiptSha256: input.toolReceiptSha256 }
        : {}),
      ...(input.toolVerifiedAt !== undefined ? { toolVerifiedAt: input.toolVerifiedAt } : {}),
      ...(input.quotedThirdParty === true ? { quotedThirdParty: true } : {}),
      ...(input.untrustedSourceUri !== undefined
        ? { untrustedSourceUri: input.untrustedSourceUri }
        : {}),
      ...(input.sourceTurnId !== undefined ? { sourceTurnId: input.sourceTurnId } : {}),
      ...(input.pinned !== undefined ? { pinned: input.pinned } : {}),
      ...(input.heldForReview === true ? { heldForReview: true } : {}),
      ...(input.source ? { source: input.source } : {}),
      ...(cleanReason ? { reason: cleanReason } : {}),
      ...(cleanExcerpt ? { sourceExcerpt: cleanExcerpt } : {}),
      ...(input.namespace !== undefined ? { namespace: input.namespace } : {}),
      ...(input.visibility !== undefined ? { visibility: input.visibility } : {}),
      ...(input.sensitivity !== undefined ? { sensitivity: input.sensitivity } : {}),
      ...(normSubject ? { subject: normSubject } : {}),
      ...(normField ? { field: normField } : {}),
      ...(cleanValue ? { value: cleanValue } : {}),
      ...(input.trust !== undefined ? { trust: input.trust } : {}),
      ...(input.tainted !== undefined ? { tainted: input.tainted } : {}),
      ...(input.classification !== undefined ? { classification: input.classification } : {}),
      ...(input.connectorKind !== undefined ? { connectorKind: input.connectorKind } : {}),
      ...(input.connectorUri !== undefined ? { connectorUri: input.connectorUri } : {}),
      ...(input.connectorItemIds && input.connectorItemIds.length > 0
        ? { connectorItemIds: [...new Set(input.connectorItemIds)].slice(-MAX_CONNECTOR_ITEM_IDS) }
        : {}),
    };
    this.memories.push(memory);
    this.syncSingleMemory(memory);
    await this.persist();
    return { memory, merged: false };
  }

  /**
   * Stores an untrusted `outside_tainted` candidate strictly inside selective quarantine
   * (never active memory, never in `all()` / `snapshot()` / `Recall`), enabling audit & review.
   */
  async quarantineTaintedCandidate(input: {
    kind: MemoryKind;
    text: string;
    reason: string;
    sourceTurnId?: string;
    namespace?: string;
    at?: string;
  }): Promise<Memory> {
    this.assertWritable();
    const text = oneLine(input.text);
    if (text.length === 0) throw new Error("A memory needs some text.");
    const now = input.at ?? new Date().toISOString();
    const memory: Memory = {
      id: randomBytes(4).toString("hex"),
      kind: input.kind,
      text,
      points: [],
      tags: ["quarantined"],
      createdAt: now,
      updatedAt: now,
      hits: 0,
      provenanceClass: "outside_tainted",
      validFrom: now,
      validUntil: null,
      ingestedAt: now,
      invalidatedByEpisodeId: null,
      ...(input.sourceTurnId ? { sourceTurnId: input.sourceTurnId } : {}),
      ...(input.namespace !== undefined ? { namespace: input.namespace } : {}),
      quarantined: true,
      quarantineReason: oneLine(input.reason).slice(0, 240),
    };
    this.memories.push(memory);
    this.syncSingleMemory(memory);
    await this.persist();
    return memory;
  }

  /**
   * Applies a typed preference/fact mutation `(subject, field, value, source_event)` by
   * bi-temporally invalidating superseded active facts and graph edges (`valid_until = now`,
   * `invalidated_by_episode_id`) instead of duplicating contradictory notes.
   */
  async applyPreferenceMutation(
    mutation: TypedPreferenceMutation,
    options: { episodic?: EpisodeRecorder } = {},
  ): Promise<PreferenceMutationResult> {
    this.assertWritable();
    const subject = normalizeEntity(mutation.subject);
    const field = normalizeField(mutation.field);
    const value = oneLine(mutation.value).slice(0, 300);
    if (!subject || !field || !value) {
      throw new Error("Typed preference mutation requires non-empty subject, field, and value.");
    }

    const rawDisplayText =
      mutation.text ?? `${mutation.subject.trim()} ${mutation.field.trim()}: ${mutation.value}`;
    const displayText = oneLine(rawDisplayText);
    const relationStrings = (mutation.relations ?? []).flatMap((r) => [r.relation, r.target]);
    const provenanceClass = assertMemoryWriteAllowed({
      text: rawDisplayText,
      points: relationStrings,
      subject: mutation.subject,
      field: mutation.field,
      value: mutation.value,
      reason: mutation.reason,
      provenanceClass: mutation.provenanceClass,
      source: mutation.source,
      readOutsideText: mutation.readOutsideText,
      ownerConfirmed: mutation.ownerConfirmed,
      autonomous: mutation.autonomous,
      enforcePoisonCheck:
        mutation.autonomous === true || mutation.provenanceClass !== "owner_direct",
    });

    const relationExcluded = (mutation.relations ?? []).some((rel) => {
      const relName = normalizeField(rel.relation);
      const relTarget = normalizeEntity(rel.target);
      return (
        isGraphEdgeExcluded(this.exclusionPolicy, {
          sourceEntity: mutation.value,
          relation: rel.relation,
          targetEntity: rel.target,
        }) ||
        (Boolean(relName && relTarget) &&
          isGraphEdgeExcluded(this.exclusionPolicy, {
            sourceEntity: normalizeEntity(value),
            relation: relName,
            targetEntity: relTarget,
          }))
      );
    });

    if (
      relationExcluded ||
      this.exclusionPolicy?.isMemoryExcluded({
        tags: [...(mutation.tags ?? []), ...relationStrings],
        text: rawDisplayText,
        points: relationStrings.length > 0 ? relationStrings : undefined,
        reason: mutation.reason,
        subject: mutation.subject,
        field: mutation.field,
        value: mutation.value,
      }) ||
      this.exclusionPolicy?.isMemoryExcluded({
        tags: [...(mutation.tags ?? []), ...relationStrings],
        text: displayText,
        points: relationStrings.length > 0 ? relationStrings : undefined,
        reason: mutation.reason,
        subject: mutation.subject,
        field: mutation.field,
        value: mutation.value,
      }) ||
      isGraphEdgeExcluded(this.exclusionPolicy, {
        sourceEntity: subject,
        relation: field,
        targetEntity: normalizeEntity(value),
      })
    ) {
      throw new MemoryContractError(
        "PROVENANCE_VIOLATION",
        "Blocked saving preference mutation matching ExclusionPolicy.",
      );
    }

    const at = mutation.source_event.at ?? new Date().toISOString();
    const ingestedAt = new Date().toISOString();
    const namespace = mutation.namespace;

    // Identify currently active records for the same (subject, field, namespace).
    const activeMatching = this.memories.filter(
      (m) =>
        isActiveMemory(m) &&
        m.subject === subject &&
        m.field === field &&
        m.namespace === namespace,
    );

    // Protect pinned / owner_direct records against unauthorized non-owner overwrite.
    for (const existing of activeMatching) {
      const existingProv = inferProvenanceClass(existing);
      const isProtected = existing.pinned === true || existingProv === "owner_direct";
      if (isProtected && provenanceClass !== "owner_direct") {
        throw new MemoryContractError(
          "PROVENANCE_VIOLATION",
          `Cannot overwrite protected (${existingProv}) fact "${subject}.${field}" from ${provenanceClass} provenance.`,
        );
      }
    }

    // Exact same value already active -> bump hit count without duplicating.
    const sameValue = activeMatching.find(
      (m) => m.value !== undefined && normalize(m.value) === normalize(value),
    );
    if (sameValue && activeMatching.length === 1) {
      sameValue.hits += 1;
      sameValue.updatedAt = at;
      this.syncSingleMemory(sameValue);
      await this.persist();
      const existingEdgeIds = this.edges
        .filter((e) => e.factId === sameValue.id && e.validUntil === null && !e.quarantined)
        .map((e) => e.id);
      return {
        memory: sameValue,
        created: false,
        invalidatedIds: [],
        invalidatedEdgeIds: [],
        episodeId: mutation.source_event.episodeId ?? null,
        edgeIds: existingEdgeIds,
      };
    }

    // Obtain or create an auditable episode ID for bi-temporal invalidation lineage.
    let episodeId: number | null = mutation.source_event.episodeId ?? null;
    if (episodeId === null && options.episodic) {
      episodeId = options.episodic.recordEpisode({
        at,
        kind: "memory_mutation",
        contextBucket: mutation.source_event.contextBucket ?? "memory:mutation:general",
        activeApp: mutation.source_event.activeApp ?? "memory_graph",
        mode: mutation.source_event.mode ?? "active",
        summary: mutation.source_event.summary ?? `Updated ${subject}.${field} to "${value}"`,
        actionKey: `${subject}.${field}`,
        sourceTurnId: mutation.source_event.turnId ?? null,
        provenanceClass,
        readOutsideText: mutation.readOutsideText,
        ownerConfirmed: mutation.ownerConfirmed,
      });
    } else if (episodeId === null) {
      const db = this.graphDb();
      if (db && db.hasTable("episodes")) {
        const enc = this.encryptedStore ?? db.getEncryptedStore();
        const plainSummary = (
          mutation.source_event.summary ?? `Updated ${subject}.${field} to "${value}"`
        ).slice(0, 300);
        const episodeBucket = mutation.source_event.contextBucket ?? "memory:mutation:general";
        const episodeApp = mutation.source_event.activeApp ?? "memory_graph";
        episodeId = db.together(() =>
          insertEpisodeRow(db, enc, {
            at,
            kind: "memory_mutation",
            contextBucket: episodeBucket,
            activeApp: episodeApp,
            mode: mutation.source_event.mode ?? "active",
            summary: plainSummary,
            actionKey: `${subject}.${field}`,
            sourceTurnId: mutation.source_event.turnId ?? null,
            provenanceClass,
            validFrom: at,
            ingestedAt,
          }),
        );
      }
    }

    const invalidatedIds: string[] = [];
    for (const old of activeMatching) {
      old.validUntil = at;
      old.invalidatedByEpisodeId = episodeId;
      old.updatedAt = at;
      invalidatedIds.push(old.id);
    }

    const invalidatedEdgeIds: string[] = [];
    const targetNamespace = namespace ?? "";
    for (const edge of this.edges) {
      if (edge.validUntil !== null || edge.quarantined) continue;
      if (
        edge.namespace === targetNamespace &&
        ((edge.sourceEntity === subject && edge.relation === field) ||
          (edge.factId !== null && invalidatedIds.includes(edge.factId)))
      ) {
        edge.validUntil = at;
        edge.invalidatedByEpisodeId = episodeId;
        invalidatedEdgeIds.push(edge.id);
      }
    }

    const tags = [
      ...new Set(
        [...(mutation.tags ?? []), field].map((t) => normalizeTag(t)).filter(Boolean),
      ),
    ];
    const cleanReason = mutation.reason ? oneLine(mutation.reason).slice(0, 240) : "";
    const memory: Memory = {
      id: randomBytes(4).toString("hex"),
      kind: mutation.kind ?? "preference",
      text: displayText,
      points: [],
      tags,
      createdAt: at,
      updatedAt: at,
      hits: 0,
      ...(mutation.pinned !== undefined ? { pinned: mutation.pinned } : {}),
      source:
        mutation.source ??
        (provenanceClass === "agent_inferred"
          ? "learned"
          : provenanceClass === "imported"
            ? "imported"
            : "explicit"),
      provenanceClass,
      ...(cleanReason ? { reason: cleanReason } : {}),
      ...(namespace !== undefined ? { namespace } : {}),
      subject,
      field,
      value,
      validFrom: at,
      validUntil: null,
      ingestedAt,
      invalidatedByEpisodeId: null,
      sourceTurnId: mutation.source_event.turnId ?? null,
    };
    this.memories.push(memory);

    const primaryEdge: BiTemporalEdge = {
      id: `edge-${randomBytes(5).toString("hex")}`,
      sourceEntity: subject,
      relation: field,
      targetEntity: normalizeEntity(value),
      factId: memory.id,
      namespace: targetNamespace,
      provenanceClass,
      sourceTurnId: mutation.source_event.turnId ?? null,
      validFrom: at,
      validUntil: null,
      ingestedAt,
      invalidatedByEpisodeId: null,
      quarantined: false,
      weight: 1.0,
    };
    const newEdges: BiTemporalEdge[] = [primaryEdge];
    for (const rel of mutation.relations ?? []) {
      const relName = normalizeField(rel.relation);
      const relTarget = normalizeEntity(rel.target);
      if (!relName || !relTarget) continue;
      newEdges.push({
        id: `edge-${randomBytes(5).toString("hex")}`,
        sourceEntity: normalizeEntity(value),
        relation: relName,
        targetEntity: relTarget,
        factId: memory.id,
        namespace: targetNamespace,
        provenanceClass,
        sourceTurnId: mutation.source_event.turnId ?? null,
        validFrom: at,
        validUntil: null,
        ingestedAt,
        invalidatedByEpisodeId: null,
        quarantined: false,
        weight: 0.9,
      });
    }
    this.edges.push(...newEdges);

    const db = this.graphDb();
    if (db) {
      const hasWords = db.hasTable("memory_words");
      const hasTrigrams = db.hasTable("memory_trigrams");
      db.together(() => {
        for (const old of activeMatching) {
          this.upsertFactRow(db, old, hasWords, hasTrigrams);
        }
        for (const edge of this.edges) {
          if (invalidatedEdgeIds.includes(edge.id)) {
            this.upsertEdgeRow(db, edge);
          }
        }
        this.upsertFactRow(db, memory, hasWords, hasTrigrams);
        for (const edge of newEdges) {
          this.upsertEdgeRow(db, edge);
        }
      });
      if (invalidatedIds.length > 0) db.settle();
    }

    await this.persist();
    return {
      memory,
      created: true,
      invalidatedIds,
      invalidatedEdgeIds,
      episodeId,
      edgeIds: newEdges.map((e) => e.id),
    };
  }

  /** Adds a bi-temporal entity-graph edge enforcing taint, provenance, and ExclusionPolicy contracts. */
  async addGraphEdge(input: AddGraphEdgeInput): Promise<BiTemporalEdge> {
    this.assertWritable();
    const sourceEntity = normalizeEntity(input.sourceEntity);
    const relation = normalizeField(input.relation);
    const targetEntity = normalizeEntity(input.targetEntity);
    if (!sourceEntity || !relation || !targetEntity) {
      throw new Error("Graph edge requires non-empty sourceEntity, relation, and targetEntity.");
    }
    const provenanceClass = assertMemoryWriteAllowed({
      text: `${input.sourceEntity} ${input.relation} ${input.targetEntity}`,
      subject: input.sourceEntity,
      field: input.relation,
      value: input.targetEntity,
      provenanceClass: input.provenanceClass,
      readOutsideText: input.readOutsideText,
      ownerConfirmed: input.ownerConfirmed,
      autonomous: input.autonomous,
    });
    if (
      isGraphEdgeExcluded(this.exclusionPolicy, {
        sourceEntity: input.sourceEntity,
        relation: input.relation,
        targetEntity: input.targetEntity,
      }) ||
      isGraphEdgeExcluded(this.exclusionPolicy, {
        sourceEntity,
        relation,
        targetEntity,
      })
    ) {
      throw new MemoryContractError(
        "PROVENANCE_VIOLATION",
        "Blocked adding graph edge matching ExclusionPolicy.",
      );
    }
    const now = new Date().toISOString();
    const edge: BiTemporalEdge = {
      id: `edge-${randomBytes(5).toString("hex")}`,
      sourceEntity,
      relation,
      targetEntity,
      factId: input.factId ?? null,
      namespace: input.namespace ?? "",
      provenanceClass,
      sourceTurnId: input.sourceTurnId ?? null,
      validFrom: input.validFrom ?? now,
      validUntil: null,
      ingestedAt: input.ingestedAt ?? now,
      invalidatedByEpisodeId: null,
      quarantined: false,
      weight: input.weight ?? 1.0,
    };
    this.edges.push(edge);
    const db = this.graphDb();
    if (db) {
      this.upsertEdgeRow(db, edge);
    }
    await this.persist();
    return { ...edge };
  }

  /**
   * Bi-temporally invalidates a fact and its linked edges without erasing belief lineage. With
   * `setAside` the note is set aside: what invalidating it changed is kept with it, so
   * `restoreSetAside` can bring it back as it was (until `SET_ASIDE_KEEP_DAYS` have passed).
   */
  async invalidateFact(
    id: string,
    options: {
      episodeId?: number | null;
      supersededById?: string | null;
      at?: string;
      readOutsideText?: boolean;
      ownerConfirmed?: boolean;
      setAside?: SetAsideInput;
    } = {},
  ): Promise<boolean> {
    this.assertWritable();
    if (this.rules.some((r) => r.id === id)) {
      throw new MemoryContractError(
        "OWNER_RULES_IMMUTABLE",
        "Owner Rules cannot be invalidated via memory tools.",
      );
    }
    if (options.readOutsideText === true && options.ownerConfirmed !== true) {
      throw new MemoryContractError(
        "TAINTED_WRITE_BLOCKED",
        "Cannot invalidate facts on a readOutsideText-tainted turn without explicit owner confirmation.",
      );
    }
    const memory = this.memories.find((m) => m.id === id);
    if (!memory) return false;
    if (memory.validUntil !== undefined && memory.validUntil !== null) return false;
    const at = options.at ?? new Date().toISOString();
    const priorUpdatedAt = memory.updatedAt;
    const priorInvalidatedByEpisodeId = memory.invalidatedByEpisodeId ?? null;
    memory.validUntil = at;
    memory.invalidatedByEpisodeId = options.episodeId ?? null;
    if (options.supersededById !== undefined) {
      memory.supersededById = options.supersededById;
    } else if (options.setAside?.causeId) {
      memory.supersededById = options.setAside.causeId;
    }
    memory.updatedAt = at;
    // A closed note is not waiting on him; if it comes back it must not come back hidden.
    delete memory.heldForReview;

    const touchedEdges: BiTemporalEdge[] = [];
    for (const edge of this.edges) {
      if (edge.factId === id && edge.validUntil === null) {
        edge.validUntil = at;
        edge.invalidatedByEpisodeId = options.episodeId ?? null;
        touchedEdges.push(edge);
      }
    }
    if (options.setAside) {
      const { by, how, causeId, gaveCause } = options.setAside;
      memory.setAside = {
        by,
        how,
        causeId,
        at,
        episodeId: options.episodeId ?? null,
        priorUpdatedAt,
        priorInvalidatedByEpisodeId,
        edgeIds: touchedEdges.map((edge) => edge.id),
        ...(gaveCause ? { gaveCause: { hits: gaveCause.hits, tags: [...gaveCause.tags] } } : {}),
      };
    }

    const db = this.graphDb();
    if (db) {
      const hasWords = db.hasTable("memory_words");
      const hasTrigrams = db.hasTable("memory_trigrams");
      db.together(() => {
        this.upsertFactRow(db, memory, hasWords, hasTrigrams);
        for (const edge of touchedEdges) {
          this.upsertEdgeRow(db, edge);
        }
      });
      db.settle();
    }
    // Closing this note may leave a held guess with nothing it is waiting on.
    await this.releaseOrphanedHolds();
    await this.persist();
    return true;
  }

  /** Selectively quarantines a memory and its edges, immediately dropping it from active search. */
  async quarantine(id: string, reason: string, options: { at?: string } = {}): Promise<boolean> {
    this.assertWritable();
    if (this.rules.some((r) => r.id === id)) {
      throw new MemoryContractError("OWNER_RULES_IMMUTABLE", "Owner Rules cannot be quarantined.");
    }
    const memory = this.memories.find((m) => m.id === id);
    if (!memory) return false;
    memory.quarantined = true;
    memory.quarantineReason = oneLine(reason).slice(0, 240);
    memory.updatedAt = options.at ?? new Date().toISOString();

    const touchedEdges: BiTemporalEdge[] = [];
    for (const edge of this.edges) {
      if (edge.factId === id) {
        edge.quarantined = true;
        touchedEdges.push(edge);
      }
    }
    const db = this.graphDb();
    if (db) {
      const hasWords = db.hasTable("memory_words");
      const hasTrigrams = db.hasTable("memory_trigrams");
      db.together(() => {
        this.upsertFactRow(db, memory, hasWords, hasTrigrams);
        for (const edge of touchedEdges) this.upsertEdgeRow(db, edge);
      });
      db.settle();
    }
    await this.persist();
    return true;
  }

  /** Selectively quarantines every fact & edge originating from a compromised turn ID. */
  async quarantineByTurn(sourceTurnId: string, reason: string): Promise<string[]> {
    this.assertWritable();
    const ids: string[] = [];
    for (const memory of this.memories) {
      if (memory.sourceTurnId === sourceTurnId && memory.quarantined !== true) {
        memory.quarantined = true;
        memory.quarantineReason = oneLine(reason).slice(0, 240);
        ids.push(memory.id);
      }
    }
    const touchedEdges: BiTemporalEdge[] = [];
    for (const edge of this.edges) {
      if (edge.sourceTurnId === sourceTurnId && !edge.quarantined) {
        edge.quarantined = true;
        touchedEdges.push(edge);
      }
    }
    if (ids.length === 0 && touchedEdges.length === 0) return [];
    const db = this.graphDb();
    if (db) {
      const hasWords = db.hasTable("memory_words");
      const hasTrigrams = db.hasTable("memory_trigrams");
      db.together(() => {
        for (const id of ids) {
          const m = this.memories.find((item) => item.id === id);
          if (m) this.upsertFactRow(db, m, hasWords, hasTrigrams);
        }
        for (const edge of touchedEdges) this.upsertEdgeRow(db, edge);
      });
      db.settle();
    }
    await this.persist();
    return ids;
  }

  /** Releases a quarantined entry back to active memory ONLY with explicit owner confirmation. */
  async releaseQuarantine(
    id: string,
    authority: {
      ownerConfirmed: boolean;
      readOutsideText?: boolean;
      promoteToOwnerDirect?: boolean;
    },
  ): Promise<boolean> {
    this.assertWritable();
    if (authority.ownerConfirmed !== true || authority.readOutsideText === true) {
      throw new MemoryContractError(
        "TAINTED_WRITE_BLOCKED",
        "Releasing a quarantined memory requires explicit owner confirmation on an untainted turn.",
      );
    }
    const memory = this.memories.find((m) => m.id === id);
    if (!memory || memory.quarantined !== true) return false;
    memory.quarantined = false;
    memory.quarantineReason = undefined;
    if (authority.promoteToOwnerDirect || inferProvenanceClass(memory) === "outside_tainted") {
      memory.provenanceClass = "owner_direct";
    }
    memory.updatedAt = new Date().toISOString();

    const touchedEdges: BiTemporalEdge[] = [];
    for (const edge of this.edges) {
      if (edge.factId === id) {
        edge.quarantined = false;
        if (edge.provenanceClass === "outside_tainted") {
          edge.provenanceClass = "owner_direct";
        }
        touchedEdges.push(edge);
      }
    }
    const db = this.graphDb();
    if (db) {
      const hasWords = db.hasTable("memory_words");
      const hasTrigrams = db.hasTable("memory_trigrams");
      db.together(() => {
        this.upsertFactRow(db, memory, hasWords, hasTrigrams);
        for (const edge of touchedEdges) this.upsertEdgeRow(db, edge);
      });
    }
    await this.persist();
    return true;
  }

  /**
   * Marks notes that disagree with each other so the owner can settle it. Each note keeps
   * its text, validity and provenance; only the "needs your review" mark is added. Returns
   * the IDs that were marked.
   */
  async flagForReview(
    ids: readonly string[],
    code: ReviewCode,
    options: { at?: string } = {},
  ): Promise<string[]> {
    this.assertWritable();
    const at = options.at ?? new Date().toISOString();
    // Only notes the owner can see take part: an excluded note never gets, or causes, a mark.
    const group = [...new Set(ids)].filter((id) => {
      const memory = this.memories.find((m) => m.id === id);
      return memory !== undefined && this.exclusionPolicy?.isMemoryExcluded(memory) !== true;
    });
    if (group.length < 2) return [];
    const flagged: string[] = [];
    for (const id of group) {
      const memory = this.memories.find((m) => m.id === id);
      if (!memory) continue;
      // A pair the owner said may both stand is not asked about again.
      const others = group.filter(
        (other) => other !== id && !this.reviewDismissedBetween(id, other),
      );
      if (others.length === 0) continue;
      const prior = memory.reviewNeeded;
      memory.reviewNeeded = {
        code: prior?.code ?? code,
        conflictsWith: [...new Set([...(prior?.conflictsWith ?? []), ...others])].slice(0, 16),
        flaggedAt: prior?.flaggedAt ?? at,
      };
      flagged.push(id);
    }
    if (flagged.length > 0) await this.persist();
    return flagged;
  }

  /**
   * The live view of a note's review mark: the question to put to the owner and the other
   * notes involved that still exist, are current and are not excluded. Null when the note
   * has no mark, is itself excluded, or none of its counterparts is left.
   */
  reviewOf(memory: Memory): {
    code: ReviewCode;
    question: string;
    conflictsWith: Memory[];
    flaggedAt: string;
  } | null {
    const mark = memory.reviewNeeded;
    if (!mark) return null;
    if (this.exclusionPolicy?.isMemoryExcluded(memory)) return null;
    if (memory.validUntil !== undefined && memory.validUntil !== null) return null;
    const others = mark.conflictsWith
      .map((id) => this.memories.find((m) => m.id === id))
      .filter(
        (m): m is Memory =>
          m !== undefined &&
          (m.validUntil ?? null) === null &&
          this.exclusionPolicy?.isMemoryExcluded(m) !== true,
      );
    if (others.length === 0) return null;
    return {
      code: mark.code,
      question: REVIEW_QUESTIONS[mark.code],
      conflictsWith: others,
      flaggedAt: mark.flaggedAt,
    };
  }

  /**
   * Notes waiting for the owner to settle a disagreement, with the other notes involved.
   * A mark whose every counterpart has been forgotten, invalidated or excluded is not listed.
   */
  needingReview(namespace?: string): {
    memory: Memory;
    code: ReviewCode;
    question: string;
    conflictsWith: Memory[];
    flaggedAt: string;
  }[] {
    const out: ReturnType<MemoryStore["needingReview"]> = [];
    for (const memory of this.memories) {
      if (namespace !== undefined && memory.namespace !== namespace) continue;
      const review = this.reviewOf(memory);
      if (review) out.push({ memory, ...review });
    }
    return out;
  }

  /** True when the owner said these two notes may both stand and neither has changed since. */
  reviewDismissedBetween(a: string, b: string): boolean {
    const first = this.memories.find((m) => m.id === a);
    const second = this.memories.find((m) => m.id === b);
    return (
      first?.reviewDismissed?.includes(b) === true || second?.reviewDismissed?.includes(a) === true
    );
  }

  /**
   * Settles a flagged note the way the owner chose, so the next dreaming pass does not ask
   * again:
   * - `keep`: this note stands; the notes it disagreed with are set aside (invalidated, kept
   *   in history).
   * - `both`: every note stands; the pairs are remembered by ID and not marked again until
   *   one of them is edited.
   * - `edit`: this note's text becomes the owner's correction; it is looked at afresh.
   * Returns false when the note is not waiting for review.
   */
  async resolveReview(
    id: string,
    decision: ReviewDecision,
  ): Promise<{ resolved: boolean; setAside: string[] }> {
    this.assertWritable();
    const memory = this.memories.find((m) => m.id === id);
    if (!memory?.reviewNeeded) return { resolved: false, setAside: [] };
    const partners = [...memory.reviewNeeded.conflictsWith];
    // The question "a newer guess disagrees with what you said": whichever note he keeps is his.
    const aboutAGuess =
      memory.reviewNeeded.code === "inferred_vs_owner" ||
      [memory.id, ...partners].some((pid) => {
        const note = this.memories.find((m) => m.id === pid);
        return note !== undefined && isHeldForReview(note);
      });
    if (decision.choice === "edit") {
      // The same words again would settle nothing: the next pass would ask the same question.
      if (oneLine(decision.text) === memory.text) {
        throw new Error(
          'The correction is the same as the note. Change its words, or choose "keep" or "both".',
        );
      }
      // Editing releases the note's marks and dismissals (see `update`).
      const updated = await this.update(id, decision.text, { ownerConfirmed: true });
      await this.releaseOrphanedHolds();
      return { resolved: updated !== null, setAside: [] };
    }
    this.clearReviewBetween(id, partners);
    // Whatever stays active is no longer held back: he has seen it and decided.
    delete memory.heldForReview;
    const setAside: string[] = [];
    if (decision.choice === "both") {
      const dismiss = (note: Memory, other: string): void => {
        note.reviewDismissed = [...new Set([...(note.reviewDismissed ?? []), other])].slice(-64);
      };
      for (const partnerId of partners) {
        const partner = this.memories.find((m) => m.id === partnerId);
        if (!partner) continue;
        dismiss(memory, partnerId);
        dismiss(partner, id);
        delete partner.heldForReview;
      }
      await this.persist();
    } else {
      // Kept over his word, her guess is his word now: the cap on what she picked up herself,
      // and with it the forget that takes his set-aside note along, can no longer remove it.
      if (aboutAGuess) this.adoptAsHis(memory);
      await this.persist();
      const at = new Date().toISOString();
      for (const partnerId of partners) {
        if (
          await this.invalidateFact(partnerId, {
            at,
            ownerConfirmed: true,
            setAside: { by: "review", how: "owner_kept_other", causeId: id },
          })
        ) {
          setAside.push(partnerId);
        }
      }
    }
    await this.releaseOrphanedHolds();
    return { resolved: true, setAside };
  }

  /** A guess of hers that he chose on the review list becomes a note he told her. */
  private adoptAsHis(memory: Memory): void {
    if (inferProvenanceClass(memory) !== "agent_inferred") return;
    memory.provenanceClass = "owner_direct";
    memory.source = "explicit";
    memory.tags = memory.tags.filter((t) => t !== "learned");
    memory.reason = "You chose this on your review list.";
    this.syncSingleMemory(memory);
  }

  /**
   * The active note he told her (or pinned) that holds the slot `subject` + `field`, if any.
   * Gathered notes, closed notes, held notes and the like are ignored. A namespace left out, on
   * either side, matches any: a guess with none is checked against his notes in every namespace.
   */
  protectedSlotHolder(subject: string, field: string, namespace?: string): Memory | undefined {
    const wantSubject = normalizeEntity(subject);
    const wantField = normalizeField(field);
    if (!wantSubject || !wantField) return undefined;
    return this.memories.find(
      (m) =>
        isActiveMemory(m) &&
        !isHeldForReview(m) &&
        isProtectedNote(m) &&
        (namespace === undefined || m.namespace === undefined || m.namespace === namespace) &&
        m.subject === wantSubject &&
        m.field === wantField,
    );
  }

  /**
   * Saves a guess that contradicts a note he told her, held: she cannot see it until he settles
   * it. Both notes are put on the review list (`inferred_vs_owner`). The told note is untouched.
   */
  async holdConflictingGuess(input: SaveInput, conflictsWithId: string): Promise<Memory> {
    // Between the save and the review marks the new note is held with no partner on file; a
    // sweep of orphaned holds must not read that gap as "nothing left to wait for".
    this.holdsInFlight += 1;
    try {
      const { memory, merged } = await this.save({ ...input, heldForReview: true });
      if (merged && !isHeldForReview(memory)) {
        // The guess matched a note already on file. His own (or a pinned) note is left as it
        // is, neither held nor flagged; the caller can tell by the note it gets back.
        if (isProtectedNote(memory)) return memory;
        const stored = this.memories.find((m) => m.id === memory.id);
        if (stored) {
          stored.heldForReview = true;
          await this.persist();
        }
      }
      await this.flagForReview([conflictsWithId, memory.id], "inferred_vs_owner");
      return this.memories.find((m) => m.id === memory.id) ?? memory;
    } finally {
      this.holdsInFlight -= 1;
    }
  }

  /**
   * Corrects a note: the old one is closed onto the set-aside list (restorable for
   * `SET_ASIDE_KEEP_DAYS`) and the new text takes its place. When the old note rests on his word
   * and the new one is only a guess, the guess is saved held instead and the old note stays.
   */
  async correct(
    oldId: string,
    input: SaveInput,
    options: { relatedByMeaning?: boolean; addressTerms?: readonly string[] } = {},
  ): Promise<CorrectionResult> {
    this.assertWritable();
    if (this.rules.some((r) => r.id === oldId)) return { outcome: "refused", reason: "owner_rule" };
    const old = this.memories.find((m) => m.id === oldId);
    if (!old || (old.validUntil ?? null) !== null || isHeldForReview(old)) {
      return { outcome: "refused", reason: "unknown" };
    }
    if (isUntrustedOrLocalOnlyMemory(old)) return { outcome: "refused", reason: "untrusted" };
    if (old.kind !== input.kind) return { outcome: "refused", reason: "unrelated" };
    if (input.namespace !== undefined && input.namespace !== old.namespace) {
      return { outcome: "refused", reason: "unrelated" };
    }
    if (normalize(oneLine(input.text)) === normalize(old.text)) {
      return { outcome: "refused", reason: "same" };
    }
    const addressTerms = options.addressTerms ?? addressTermsFor("Captain");
    const related =
      options.relatedByMeaning === true ||
      sharedWordShare(old.text, input.text, addressTerms) >= RELATED_SHARE;
    if (!related) return { outcome: "refused", reason: "unrelated" };

    const incomingEnvelope = deriveProvenanceEnvelope({
      provenanceClass: resolveIncomingProvenance(input),
      provenanceBadgeClass: input.provenanceBadgeClass,
      householdMemberId: input.householdMemberId,
      toolReceiptSha256: input.toolReceiptSha256,
      toolVerifiedAt: input.toolVerifiedAt,
      quotedThirdParty: input.quotedThirdParty,
      untrustedSourceUri: input.untrustedSourceUri,
      namespace: input.namespace ?? old.namespace,
      trust: input.trust,
      tainted: input.tainted,
      connectorKind: input.connectorKind,
      connectorUri: input.connectorUri,
      source: input.source,
      kind: input.kind,
      tags: input.tags,
    });
    const existingEnvelope = deriveProvenanceEnvelope(old);
    // Hard v7.1 provenance ceiling: [EXTERNAL:untrusted] and [QUOTED:third_party] have 0.0 write
    // authority and can NEVER supersede or overwrite an existing owner/trusted slot.
    if (incomingEnvelope.writeAuthority <= 0) {
      return { outcome: "refused", reason: "untrusted" };
    }
    const inputIsTold =
      resolveIncomingProvenance(input) === "owner_direct" &&
      incomingEnvelope.badgeClass === "owner_told";
    if ((isProtectedNote(old) || !canProvenanceOverwriteSlot(incomingEnvelope, existingEnvelope)) && !inputIsTold) {
      const held = await this.holdConflictingGuess(
        { ...input, namespace: input.namespace ?? old.namespace },
        oldId,
      );
      // A guess that merged into a note of his own is not held: that note already says it.
      if (!isHeldForReview(held)) return { outcome: "refused", reason: "same" };
      return { outcome: "held", memory: held, keptId: oldId };
    }
    const { memory } = await this.save({ ...input, namespace: input.namespace ?? old.namespace });
    if (memory.id === oldId) return { outcome: "refused", reason: "same" };
    const how: SetAsideReason = inputIsTold ? "replaced_by_owner" : "superseded";
    await this.invalidateFact(oldId, {
      ownerConfirmed: true,
      supersededById: memory.id,
      setAside: { by: "conversation", how, causeId: memory.id },
    });
    return { outcome: "replaced", memory, replacedId: oldId };
  }

  /** Takes `id` and `partners` off each other's review marks; a mark left empty goes. */
  private clearReviewBetween(id: string, partners: readonly string[]): void {
    const memory = this.memories.find((m) => m.id === id);
    if (memory?.reviewNeeded) {
      const rest = memory.reviewNeeded.conflictsWith.filter((other) => !partners.includes(other));
      if (rest.length === 0) delete memory.reviewNeeded;
      else memory.reviewNeeded = { ...memory.reviewNeeded, conflictsWith: rest };
    }
    for (const partnerId of partners) {
      const partner = this.memories.find((m) => m.id === partnerId);
      if (!partner?.reviewNeeded) continue;
      const rest = partner.reviewNeeded.conflictsWith.filter((other) => other !== id);
      if (rest.length === 0) delete partner.reviewNeeded;
      else partner.reviewNeeded = { ...partner.reviewNeeded, conflictsWith: rest };
    }
  }

  /**
   * A note whose words changed is a new statement: its marks and the owner's "keep both" with
   * other notes no longer apply, on either side, and the next pass looks at it afresh. A guess
   * held against it stays held and flagged against it: he settles that against his new words.
   */
  private releaseReviewState(id: string): void {
    const memory = this.memories.find((m) => m.id === id);
    if (!memory) return;
    if (memory.reviewNeeded) {
      const released = memory.reviewNeeded.conflictsWith.filter((other) => {
        const partner = this.memories.find((m) => m.id === other);
        return partner === undefined || !isHeldForReview(partner);
      });
      this.clearReviewBetween(id, released);
    }
    delete memory.reviewDismissed;
    for (const other of this.memories) {
      if (!other.reviewDismissed?.includes(id)) continue;
      const rest = other.reviewDismissed.filter((entry) => entry !== id);
      if (rest.length === 0) delete other.reviewDismissed;
      else other.reviewDismissed = rest;
    }
  }

  /** Forgotten notes leave the review marks, and the "keep both" lists, of other notes. */
  private dropFromReviews(ids: readonly string[]): void {
    const gone = new Set(ids);
    for (const memory of this.memories) {
      if (memory.reviewDismissed?.some((id) => gone.has(id))) {
        const kept = memory.reviewDismissed.filter((id) => !gone.has(id));
        if (kept.length === 0) delete memory.reviewDismissed;
        else memory.reviewDismissed = kept;
      }
      if (!memory.reviewNeeded) continue;
      const rest = memory.reviewNeeded.conflictsWith.filter((id) => !gone.has(id));
      if (rest.length === memory.reviewNeeded.conflictsWith.length) continue;
      if (rest.length === 0) delete memory.reviewNeeded;
      else memory.reviewNeeded = { ...memory.reviewNeeded, conflictsWith: rest };
    }
  }

  /**
   * Notes set aside and still restorable, newest first. An excluded note is not listed; one whose
   * keeping time is over is left out (and forgotten by `purgeExpiredSetAside`).
   */
  setAsideNotes(now: Date = new Date()): Memory[] {
    return this.memories
      .filter(
        (m) =>
          m.setAside !== undefined &&
          (m.validUntil ?? null) !== null &&
          !setAsideExpired(m, now) &&
          this.exclusionPolicy?.isMemoryExcluded(m) !== true,
      )
      .sort((a, b) => (b.setAside?.at ?? "").localeCompare(a.setAside?.at ?? ""));
  }

  /** When a set-aside note is forgotten for good, or null when it is not set aside. */
  setAsideUntil(memory: Memory): string | null {
    if (!memory.setAside) return null;
    const ms = Date.parse(memory.setAside.at);
    return new Date((Number.isFinite(ms) ? ms : 0) + SET_ASIDE_KEEP_MS).toISOString();
  }

  /**
   * Brings a set-aside note back exactly as it was before it was set aside (current again, its
   * links reopened, what a merge handed to the surviving note given back), and records that the
   * owner wants both to stand, so the next dreaming pass neither merges nor supersedes the pair
   * again (until one of them is edited, as with "keep both"). Returns false when the note is
   * not set aside, or its keeping time is over.
   */
  async restoreSetAside(
    id: string,
    now: Date = new Date(),
  ): Promise<{ restored: boolean; causeId: string | null }> {
    this.assertWritable();
    const reopened = this.reopenSetAside(id, now);
    if (!reopened) return { restored: false, causeId: null };
    const db = this.graphDb();
    if (db) {
      db.together(() => this.writeReopened(db, reopened));
      db.settle();
    }
    await this.persist();
    return { restored: true, causeId: reopened.cause?.id ?? null };
  }

  /**
   * `restoreSetAside` in memory only, with no wait: the caller writes the store rows (with
   * `writeReopened`) and the file. Null when the note is not set aside or its time is over.
   */
  private reopenSetAside(id: string, now: Date): ReopenedNote | null {
    const memory = this.memories.find((m) => m.id === id);
    const record = memory?.setAside;
    if (!memory || !record || (memory.validUntil ?? null) === null) return null;
    if (setAsideExpired(memory, now)) return null;
    memory.validUntil = null;
    memory.invalidatedByEpisodeId = record.priorInvalidatedByEpisodeId;
    memory.updatedAt = record.priorUpdatedAt;
    delete memory.supersededById;
    delete memory.setAside;

    const reopened = new Set(record.edgeIds);
    const touchedEdges: BiTemporalEdge[] = [];
    for (const edge of this.edges) {
      if (edge.factId !== id || !reopened.has(edge.id) || edge.validUntil === null) continue;
      edge.validUntil = null;
      edge.invalidatedByEpisodeId = null;
      touchedEdges.push(edge);
    }

    const cause = this.memories.find((m) => m.id === record.causeId);
    if (cause) {
      if (record.gaveCause) {
        const given = new Set(record.gaveCause.tags);
        cause.hits = Math.max(0, cause.hits - record.gaveCause.hits);
        cause.tags = cause.tags.filter((tag) => !given.has(tag));
      }
      // The owner's word that both stand: dreaming leaves the pair alone from now on.
      const dismiss = (note: Memory, other: string): void => {
        note.reviewDismissed = [...new Set([...(note.reviewDismissed ?? []), other])].slice(-64);
      };
      dismiss(memory, cause.id);
      dismiss(cause, memory.id);
    } else if (record.how === "actr_decay") {
      // Restored from ACT-R decay archival: protect from immediate re-archival on future passes.
      memory.reviewDismissed = [
        ...new Set([...(memory.reviewDismissed ?? []), ACTR_RESTORED_SENTINEL]),
      ].slice(-64);
    }
    return { memory, cause, edges: touchedEdges };
  }

  /** The store rows of a reopened note; inside the caller's transaction. */
  private writeReopened(db: HerStore, reopened: ReopenedNote): void {
    const hasWords = db.hasTable("memory_words");
    const hasTrigrams = db.hasTable("memory_trigrams");
    this.upsertFactRow(db, reopened.memory, hasWords, hasTrigrams);
    if (reopened.cause) this.upsertFactRow(db, reopened.cause, hasWords, hasTrigrams);
    for (const edge of reopened.edges) this.upsertEdgeRow(db, edge);
  }

  /**
   * Forgets, for real (as `forget` does), every set-aside note whose keeping time is over.
   * Returns their ids.
   */
  async purgeExpiredSetAside(now: Date = new Date()): Promise<string[]> {
    // Only notes still set aside: one that is current again is never forgotten by this.
    const due = this.memories
      .filter(
        (m) =>
          m.setAside !== undefined && (m.validUntil ?? null) !== null && setAsideExpired(m, now),
      )
      .map((m) => m.id);
    if (due.length === 0) return [];
    await this.forgetIds(due);
    return due;
  }

  /** Lists quarantined memories for human inspection or permanent deletion. */
  listQuarantined(namespace?: string): readonly Memory[] {
    return this.memories.filter(
      (m) => m.quarantined === true && (namespace === undefined || m.namespace === namespace),
    );
  }

  /** Inspects the complete chronological belief lineage for `(subject, field)`. */
  beliefLineage(subject: string, field: string, namespace?: string): BeliefLineageEntry[] {
    const normSubj = normalizeEntity(subject);
    const normField = normalizeField(field);
    return this.memories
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
  queryAtTime(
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
    return this.memories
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
  getEdges(
    options: {
      asOf?: string;
      namespace?: string;
      includeInvalidated?: boolean;
      includeQuarantined?: boolean;
      includeOutsideTainted?: boolean;
      includeExcluded?: boolean;
    } = {},
  ): BiTemporalEdge[] {
    const db = this.graphDb();
    const raw: BiTemporalEdge[] = db
      ? db
          .all<SqlEdgeRow>(
            `SELECT id, source_entity, relation, target_entity, fact_id, namespace, meta
             FROM memory_edges`,
          )
          .map((row) => rowToEdge(row, this.encryptedStore))
      : this.edges.map((e) => ({ ...e }));

    return raw.filter((edge) => {
      if (options.namespace !== undefined && edge.namespace !== options.namespace) return false;
      if (!options.includeQuarantined && edge.quarantined) return false;
      if (!options.includeOutsideTainted && edge.provenanceClass === "outside_tainted")
        return false;
      if (!options.includeExcluded && isGraphEdgeExcluded(this.exclusionPolicy, edge)) {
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
  expandEntityGraph(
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
    const active = this.getEdges({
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
  expandHippoRagPpr(
    query: string,
    options: HippoRagPprOptions & {
      asOf?: string;
      namespace?: string;
      episodes?: readonly EpisodeRecord[];
    } = {},
  ): HippoRagPprResult {
    const activeMemories = options.asOf
      ? this.queryAtTime(options.asOf, {
          namespace: options.namespace,
          includeQuarantined: false,
          includeOutsideTainted: false,
        })
      : this.all(options.namespace, {
          includeInvalidated: false,
          includeQuarantined: false,
          includeOutsideTainted: false,
          includeUntrusted: false,
          includeLocalOnly: false,
        });
    const activeEdges = this.getEdges({
      asOf: options.asOf,
      namespace: options.namespace,
      includeInvalidated: false,
      includeQuarantined: false,
      includeOutsideTainted: false,
    });
    return runHippoRagPpr(query, activeMemories, activeEdges, options.episodes ?? [], options);
  }

  /** Constant retrieval sentinel emitted when HippoRAG-2 PPR / hybrid recall falls below floor. */
  static readonly NO_VERIFIED_RECORD_MARKER = MEMORY_STATUS_NO_VERIFIED_RECORD;

  /** Reads SQLite v5 `memory_facts` directly for audit/verification tests. */
  sqlFactsSnapshot(): SqlFactRow[] {
    const db = this.graphDb();
    if (!db) return [];
    const enc = this.encryptedStore;
    return db
      .all<{
        id: string;
        subject: string;
        field: string;
        value: string;
        text: string;
        quarantine_reason: string | null;
        meta: string;
      }>("SELECT id, subject, field, value, text, quarantine_reason, meta FROM memory_facts")
      .map((row): SqlFactRow => {
        const meta: RowMeta = openRequiredMeta(enc, "memory_facts", [row.id], row.meta);
        return {
          id: row.id,
          kind: metaText(meta, "kind") ?? "",
          subject: row.subject,
          field: row.field,
          value: row.value,
          text: row.text,
          namespace: metaText(meta, "namespace") ?? "",
          provenance_class: metaText(meta, "provenanceClass") ?? "",
          source_turn_id: metaText(meta, "sourceTurnId"),
          valid_from: metaText(meta, "validFrom") ?? "",
          valid_until: metaText(meta, "validUntil"),
          ingested_at: metaText(meta, "ingestedAt") ?? "",
          invalidated_by_episode_id: metaNumber(meta, "invalidatedByEpisodeId"),
          quarantined: metaFlag(meta, "quarantined") ? 1 : 0,
          quarantine_reason: row.quarantine_reason,
          hits: metaNumber(meta, "hits") ?? 0,
        };
      })
      .sort(
        (a, b) =>
          (a.valid_from < b.valid_from ? -1 : a.valid_from > b.valid_from ? 1 : 0) ||
          (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
      );
  }

  private syncSingleMemory(memory: Memory): void {
    const db = this.graphDb();
    if (!db) return;
    this.upsertFactRow(db, memory, db.hasTable("memory_words"), db.hasTable("memory_trigrams"));
  }

  /**
   * Adds to what is known about a topic or a task, or starts a new note for it.
   * @param existingId The note this belongs with, when the caller has already matched it.
   *   Without it, a note with the same title (ignoring case and punctuation) is used.
   * @param replace For a skill: the new steps take the place of the old, since the latest
   *   way that worked is the one to follow. For a topic the points accumulate.
   */
  async learn(
    kind: "topic" | "skill",
    title: string,
    points: readonly string[],
    options: {
      existingId?: string;
      replace?: boolean;
      source?: MemorySource;
      provenanceClass?: ProvenanceClass;
      sourceTurnId?: string;
      reason?: string;
      sourceExcerpt?: string;
      readOutsideText?: boolean;
      ownerConfirmed?: boolean;
      autonomous?: boolean;
    } = {},
  ): Promise<{ memory: Memory; created: boolean }> {
    this.assertWritable();
    const provenanceClass = assertMemoryWriteAllowed({
      text: title,
      points,
      reason: options.reason,
      sourceExcerpt: options.sourceExcerpt,
      provenanceClass: options.provenanceClass,
      source: options.source ?? "learned",
      readOutsideText: options.readOutsideText,
      ownerConfirmed: options.ownerConfirmed,
      autonomous: options.autonomous ?? options.source === "learned",
    });

    const cleanTitle = oneLine(title).slice(0, 120);
    const cleanPoints = points
      .map((point) => oneLine(point).slice(0, MAX_POINT_CHARS))
      .filter(Boolean);
    if (cleanTitle.length === 0) throw new Error("A topic or task needs a name.");
    const now = new Date().toISOString();
    const cleanReason = options.reason ? oneLine(options.reason).slice(0, 240) : "";
    const cleanExcerpt = options.sourceExcerpt ? oneLine(options.sourceExcerpt).slice(0, 240) : "";

    if (
      this.exclusionPolicy?.isMemoryExcluded({
        text: title,
        points,
        reason: options.reason,
        sourceExcerpt: options.sourceExcerpt,
      }) ||
      this.exclusionPolicy?.isMemoryExcluded({
        text: cleanTitle,
        points: cleanPoints,
        reason: cleanReason || undefined,
        sourceExcerpt: cleanExcerpt || undefined,
      })
    ) {
      throw new MemoryContractError(
        "PROVENANCE_VIOLATION",
        "Blocked learning memory matching ExclusionPolicy.",
      );
    }

    const existing =
      (options.existingId
        ? this.memories.find(
            (m) => isActiveMemory(m) && m.id === options.existingId && m.kind === kind,
          )
        : undefined) ??
      this.memories.find(
        (m) => isActiveMemory(m) && m.kind === kind && normalize(m.text) === normalize(cleanTitle),
      );
    if (existing) {
      const existingProv = inferProvenanceClass(existing);
      const userProtected =
        existing.pinned === true ||
        existing.source === "user-edited" ||
        existingProv === "owner_direct";
      if (
        userProtected &&
        (provenanceClass === "imported" ||
          provenanceClass === "peer_synced" ||
          provenanceClass === "outside_tainted")
      ) {
        throw new MemoryContractError(
          "PROVENANCE_VIOLATION",
          `Cannot overwrite protected (${existingProv}) ${kind} "${existing.text}" from ${provenanceClass} provenance.`,
        );
      }
      if (userProtected && (provenanceClass !== "owner_direct" || options.source === "learned")) {
        // Never overwrite or evict pinned, user-edited, or owner_direct skill/topic points
        // with automatic or non-owner output.
        if (!existing.provenanceClass && existingProv === "owner_direct") {
          existing.provenanceClass = "owner_direct";
        }
        existing.hits += 1;
        existing.updatedAt = now;
        this.syncSingleMemory(existing);
        await this.persist();
        return { memory: existing, created: false };
      }
      if (options.replace && cleanPoints.length > 0 && !userProtected) {
        existing.points = cleanPoints.slice(0, MAX_POINTS);
      } else {
        const known = new Set(existing.points.map(normalize));
        const fresh = cleanPoints.filter((point) => !known.has(normalize(point)));
        // The newest points are kept when a topic outgrows its space.
        existing.points = [...existing.points, ...fresh].slice(-MAX_POINTS);
      }
      if (options.source && !existing.source) existing.source = options.source;
      if (!existing.provenanceClass) {
        existing.provenanceClass =
          existingProv === "owner_direct" ? "owner_direct" : provenanceClass;
      }
      if (cleanReason && !existing.reason) existing.reason = cleanReason;
      if (cleanExcerpt && !userProtected) existing.sourceExcerpt = cleanExcerpt;
      if (options.sourceTurnId && !existing.sourceTurnId)
        existing.sourceTurnId = options.sourceTurnId;
      existing.hits += 1;
      existing.updatedAt = now;
      this.syncSingleMemory(existing);
      await this.persist();
      return { memory: existing, created: false };
    }

    const memory: Memory = {
      id: randomBytes(4).toString("hex"),
      kind,
      text: cleanTitle,
      points: cleanPoints.slice(0, MAX_POINTS),
      tags: [],
      createdAt: now,
      updatedAt: now,
      hits: 1,
      provenanceClass,
      validFrom: now,
      validUntil: null,
      ingestedAt: now,
      invalidatedByEpisodeId: null,
      ...(options.sourceTurnId !== undefined ? { sourceTurnId: options.sourceTurnId } : {}),
      ...(options.source ? { source: options.source } : {}),
      ...(cleanReason ? { reason: cleanReason } : {}),
      ...(cleanExcerpt ? { sourceExcerpt: cleanExcerpt } : {}),
    };
    this.memories.push(memory);
    this.syncSingleMemory(memory);
    await this.persist();
    return { memory, created: true };
  }

  async update(
    id: string,
    text: string,
    options: {
      kind?: MemoryKind;
      points?: readonly string[];
      reason?: string;
      readOutsideText?: boolean;
      ownerConfirmed?: boolean;
    } = {},
  ): Promise<Memory | null> {
    this.assertWritable();
    if (this.rules.some((r) => r.id === id)) {
      throw new MemoryContractError(
        "OWNER_RULES_IMMUTABLE",
        "Owner Rules cannot be modified via memory.update().",
      );
    }
    if (options.readOutsideText === true && options.ownerConfirmed !== true) {
      throw new MemoryContractError(
        "TAINTED_WRITE_BLOCKED",
        "Cannot update memories on a readOutsideText-tainted turn without explicit owner confirmation.",
      );
    }
    const memory = this.memories.find((m) => m.id === id);
    if (!memory) return null;
    const trimmed = oneLine(text);
    if (trimmed.length === 0) throw new Error("A memory needs some text.");
    const nextPoints = options.points
      ? options.points
          .map((point) => oneLine(point).slice(0, MAX_POINT_CHARS))
          .filter(Boolean)
          .slice(0, MAX_POINTS)
      : memory.points;
    const nextReason =
      options.reason !== undefined
        ? oneLine(options.reason).slice(0, 240) || undefined
        : memory.reason || "Edited directly by you in Memory Manager.";
    if (
      this.exclusionPolicy?.isMemoryExcluded({
        sourceExcerpt: memory.sourceExcerpt,
        tags: memory.tags,
        text: trimmed,
        points: nextPoints,
        reason: nextReason,
        value: memory.value,
        subject: memory.subject,
        field: memory.field,
      }) ||
      this.exclusionPolicy?.isMemoryExcluded({
        text,
        points: options.points,
        reason: options.reason,
      })
    ) {
      throw new MemoryContractError(
        "PROVENANCE_VIOLATION",
        "Blocked updating memory to match ExclusionPolicy.",
      );
    }
    if (trimmed !== memory.text) {
      // Kept as it was, closed, so an edit can be taken back. Inserted directly: `save` would
      // merge this copy (same words as the note) straight back into the note being edited.
      const copyId = this.insertEditCopy(memory);
      await this.invalidateFact(copyId, {
        setAside: { by: "owner_edit", how: "edited", causeId: id },
      });
      this.releaseReviewState(id);
    }
    memory.text = trimmed;
    if (options.kind) memory.kind = options.kind;
    if (options.points) {
      memory.points = nextPoints;
    }
    memory.source = "user-edited";
    memory.provenanceClass = "owner_direct";
    // He has decided what this note says; it is no longer held back.
    delete memory.heldForReview;
    if (options.reason !== undefined) {
      memory.reason = nextReason;
    } else if (!memory.reason) {
      memory.reason = "Edited directly by you in Memory Manager.";
    }
    memory.updatedAt = new Date().toISOString();
    this.syncSingleMemory(memory);
    // Editing a note he told her can leave a held guess with no note to wait on.
    await this.releaseOrphanedHolds();
    await this.persist();
    return memory;
  }

  /** Number of `holdConflictingGuess` calls between saving the guess and marking the review. */
  private holdsInFlight = 0;

  /**
   * Adds a copy of `memory` as it stands, under a fresh id, and returns that id. The copy keeps
   * the note's kind, provenance, tags, namespace, pinned state and dates; it carries none of the
   * note's review or set-aside state. The caller closes it.
   */
  private insertEditCopy(memory: Memory): string {
    const copy: Memory = {
      ...structuredClone(memory),
      id: randomBytes(4).toString("hex"),
      validUntil: null,
      invalidatedByEpisodeId: null,
    };
    delete copy.reviewNeeded;
    delete copy.reviewDismissed;
    delete copy.setAside;
    delete copy.heldForReview;
    this.memories.push(copy);
    this.syncSingleMemory(copy);
    return copy.id;
  }

  /**
   * `ids` and every note, active or closed, that was set aside because of one of them (its
   * `setAside.causeId`), and so on until nothing new is added.
   */
  private withSetAsideHistory(ids: readonly string[]): Set<string> {
    const all = new Set(ids);
    let grew = true;
    while (grew) {
      grew = false;
      for (const m of this.memories) {
        if (all.has(m.id) || m.setAside === undefined || !all.has(m.setAside.causeId)) continue;
        all.add(m.id);
        grew = true;
      }
    }
    return all;
  }

  /**
   * A held guess waits on the notes it contradicts. A note of his that was closed and replaced
   * (corrected, merged by dreaming) hands the guess on to its replacement: he still settles it,
   * now against his current word. When none of them is left (forgotten, or closed with nothing
   * active in its place), the guess comes back into view; it stays what it was, her reading.
   */
  private async releaseOrphanedHolds(): Promise<void> {
    if (this.holdsInFlight > 0) return;
    let changed = false;
    for (const m of this.memories) {
      if (m.heldForReview !== true) continue;
      const partners = m.reviewNeeded?.conflictsWith ?? [];
      let standing = false;
      for (const pid of partners) {
        const now = this.standingVersionOf(pid);
        if (!now || now.id === m.id) continue;
        standing = true;
        if (now.id !== pid) {
          this.repointHold(m, pid, now.id);
          changed = true;
        }
      }
      if (standing) continue;
      delete m.heldForReview;
      delete m.reviewNeeded;
      this.syncSingleMemory(m);
      changed = true;
    }
    if (changed) await this.persist();
  }

  /**
   * The note that stands for `id` now: the note itself while it is current, else the note that
   * replaced it (its `setAside.causeId`), followed along until a current one that is not itself
   * held. Undefined when the trail ends at a forgotten note or one closed with no replacement.
   */
  private standingVersionOf(id: string): Memory | undefined {
    const seen = new Set<string>();
    let note = this.memories.find((m) => m.id === id);
    if (note && (note.validUntil ?? null) === null) return note;
    while (note && !seen.has(note.id)) {
      seen.add(note.id);
      const causeId = note.setAside?.causeId;
      note = causeId === undefined ? undefined : this.memories.find((m) => m.id === causeId);
      if (note && (note.validUntil ?? null) === null) {
        return isHeldForReview(note) ? undefined : note;
      }
    }
    return undefined;
  }

  /** Moves a held guess's review link, on both sides, from a closed note to its replacement. */
  private repointHold(guess: Memory, fromId: string, toId: string): void {
    if (guess.reviewNeeded) {
      const moved = guess.reviewNeeded.conflictsWith.map((id) => (id === fromId ? toId : id));
      guess.reviewNeeded = { ...guess.reviewNeeded, conflictsWith: [...new Set(moved)] };
    }
    const from = this.memories.find((m) => m.id === fromId);
    if (from?.reviewNeeded) {
      const rest = from.reviewNeeded.conflictsWith.filter((id) => id !== guess.id);
      if (rest.length === 0) delete from.reviewNeeded;
      else from.reviewNeeded = { ...from.reviewNeeded, conflictsWith: rest };
      this.syncSingleMemory(from);
    }
    const to = this.memories.find((m) => m.id === toId);
    if (to) {
      const prior = to.reviewNeeded;
      to.reviewNeeded = {
        code: prior?.code ?? "inferred_vs_owner",
        conflictsWith: [...new Set([...(prior?.conflictsWith ?? []), guess.id])].slice(0, 16),
        flaggedAt: prior?.flaggedAt ?? new Date().toISOString(),
      };
      this.syncSingleMemory(to);
    }
    this.syncSingleMemory(guess);
  }

  /** Marks or unmarks a stored note as pinned without rewriting its creation time. */
  async pin(id: string, pinned: boolean): Promise<Memory | null> {
    this.assertWritable();
    if (this.rules.some((r) => r.id === id)) {
      throw new MemoryContractError(
        "OWNER_RULES_IMMUTABLE",
        "Owner Rules are permanently pinned and immutable.",
      );
    }
    const memory = this.memories.find((m) => m.id === id);
    if (!memory) return null;
    memory.pinned = pinned;
    memory.updatedAt = new Date().toISOString();
    this.syncSingleMemory(memory);
    await this.persist();
    return memory;
  }

  async forget(id: string): Promise<boolean> {
    this.assertWritable();
    if (this.rules.some((r) => r.id === id)) {
      throw new MemoryContractError(
        "OWNER_RULES_IMMUTABLE",
        "Owner Rules cannot be forgotten via memory tools.",
      );
    }
    if (!this.memories.some((m) => m.id === id)) return false;
    const drop = this.withSetAsideHistory([id]);
    const dropped = [...drop];
    this.memories = this.memories.filter((m) => !drop.has(m.id));
    this.edges = this.edges.filter((e) => e.factId === null || !drop.has(e.factId));
    this.deleteFactFromStore(dropped);
    this.dropFromReviews(dropped);
    await this.releaseOrphanedHolds();
    await this.persist();
    await this.purgeBackups();
    return true;
  }

  async forgetIds(ids: readonly string[]): Promise<number> {
    this.assertWritable();
    if (ids.length === 0) return 0;
    for (const id of ids) {
      if (this.rules.some((r) => r.id === id)) {
        throw new MemoryContractError(
          "OWNER_RULES_IMMUTABLE",
          "Owner Rules cannot be forgotten via forgetIds().",
        );
      }
    }
    const drop = this.withSetAsideHistory(ids);
    const before = this.memories.length;
    this.memories = this.memories.filter((m) => !drop.has(m.id));
    this.edges = this.edges.filter((e) => e.factId === null || !drop.has(e.factId));
    const removed = before - this.memories.length;
    if (removed > 0) {
      const dropped = [...drop];
      this.deleteFactFromStore(dropped);
      this.dropFromReviews(dropped);
      await this.releaseOrphanedHolds();
      await this.persist();
      await this.purgeBackups();
    }
    return removed;
  }

  /**
   * Widened cryptographic erasure cascade surface-1 helper:
   * Removes matching notes, graph edges, FTS5 indexes, and cached vectors by ID, compartment/namespace,
   * sourceTurnId, or token needles, enforcing SQLite `PRAGMA secure_delete = ON` + `VACUUM`.
   */
  async purgeForErasureCascade(criteria: {
    targetIds?: readonly string[];
    compartmentId?: string;
    matchTokens?: readonly string[];
  }): Promise<{ purgedMemoryIds: string[]; purgedVectorRows: number; vacuumed: boolean }> {
    this.assertWritable();
    const idSet = new Set((criteria.targetIds ?? []).map((id) => id.trim()).filter(Boolean));
    const comp = criteria.compartmentId?.trim() || null;
    const loweredTokens = (criteria.matchTokens ?? [])
      .map((t) => t.trim().toLowerCase())
      .filter((t) => t.length >= 3);

    const matchedIds = new Set<string>(idSet);
    for (const mem of this.memories) {
      if (this.rules.some((r) => r.id === mem.id)) continue;
      if (idSet.has(mem.id)) {
        matchedIds.add(mem.id);
        continue;
      }
      if (comp && (mem.namespace ?? "") === comp) {
        matchedIds.add(mem.id);
        continue;
      }
      if (mem.sourceTurnId && idSet.has(mem.sourceTurnId)) {
        matchedIds.add(mem.id);
        continue;
      }
      if (loweredTokens.length > 0) {
        const hay = [
          mem.text,
          ...mem.points,
          ...mem.tags,
          mem.subject ?? "",
          mem.field ?? "",
          mem.value ?? "",
          mem.reason ?? "",
          mem.sourceExcerpt ?? "",
          mem.connectorUri ?? "",
        ]
          .join(" ")
          .toLowerCase();
        if (loweredTokens.some((tok) => hay.includes(tok))) {
          matchedIds.add(mem.id);
        }
      }
    }

    const purgeIds = [...matchedIds].filter((id) => !this.rules.some((r) => r.id === id));
    const drop = new Set(purgeIds);
    const beforeMem = this.memories.length;
    this.memories = this.memories.filter((m) => !drop.has(m.id));
    this.edges = this.edges.filter(
      (e) =>
        (e.factId === null || !drop.has(e.factId)) &&
        !drop.has(e.id) &&
        !(comp && e.namespace === comp) &&
        !(
          loweredTokens.length > 0 &&
          loweredTokens.some((tok) =>
            `${e.sourceEntity} ${e.relation} ${e.targetEntity}`.toLowerCase().includes(tok),
          )
        ),
    );
    const removedMemories = beforeMem - this.memories.length;

    let purgedVectorRows = 0;
    let vacuumed = false;
    const db = this.db && this.db.isOpen ? this.db : null;
    if (db) {
      const hasFacts = db.hasTable("memory_facts");
      const hasEdges = db.hasTable("memory_edges");
      const hasWords = db.hasTable("memory_words");
      const hasTrigrams = db.hasTable("memory_trigrams");
      const hasVectors = db.hasTable("memory_vectors");
      const hasTurns = db.hasTable("turns");
      const hasTurnWords = db.hasTable("turn_words");
      db.together(() => {
        for (const id of purgeIds) {
          if (hasFacts) db.run("DELETE FROM memory_facts WHERE id = ?", id);
          if (hasEdges) db.run("DELETE FROM memory_edges WHERE fact_id = ? OR id = ?", id, id);
          if (hasWords) db.run("DELETE FROM memory_words WHERE id = ?", id);
          if (hasTrigrams) db.run("DELETE FROM memory_trigrams WHERE id = ?", id);
          if (hasVectors) {
            const countRow = db.one<{ c: number }>(
              "SELECT COUNT(*) AS c FROM memory_vectors WHERE id = ?",
              id,
            );
            purgedVectorRows += Number(countRow?.c ?? 0);
            db.run("DELETE FROM memory_vectors WHERE id = ?", id);
          }
        }
        // Also purge unsealed raw rows matching tokens if SQLite holds any unsealed test entries.
        if (loweredTokens.length > 0 && hasTurns) {
          const allTurns = db.all<{ id: number; said: string; reply: string }>(
            "SELECT id, said, reply FROM turns",
          );
          for (const row of allTurns) {
            const hay = `${row.said} ${row.reply}`.toLowerCase();
            if (loweredTokens.some((tok) => hay.includes(tok))) {
              db.run("DELETE FROM turns WHERE id = ?", row.id);
              if (hasTurnWords) db.run("DELETE FROM turn_words WHERE rowid = ?", row.id);
            }
          }
        }
      });
      vacuumed = db.vacuum();
    }

    if (removedMemories > 0 || purgeIds.length > 0) {
      this.dropFromReviews(purgeIds);
      await this.persist();
      await this.purgeBackups();
    }

    return {
      purgedMemoryIds: purgeIds,
      purgedVectorRows,
      vacuumed,
    };
  }

  /** Removes memories newly created on or after `sinceIso` and returns their IDs. */
  async forgetCreatedSince(sinceIso: string): Promise<string[]> {
    this.assertWritable();
    const cutoff = Date.parse(sinceIso);
    if (!Number.isFinite(cutoff)) return [];
    const removedIds = this.memories
      .filter((mem) => {
        const createdMs = Date.parse(mem.createdAt);
        return Number.isFinite(createdMs) && createdMs >= cutoff;
      })
      .map((mem) => mem.id);
    if (removedIds.length === 0) return [];
    const drop = new Set(removedIds);
    // The restore and the drop happen together, with no wait between them: a save or a forget
    // made meanwhile is neither lost nor undone, and no write has both notes standing.
    const reopened = this.restoreSetAsideBy(drop, cutoff);
    this.memories = this.memories.filter((m) => !drop.has(m.id));
    this.edges = this.edges.filter((e) => e.factId === null || !drop.has(e.factId));
    this.deleteFactFromStore(removedIds, reopened);
    this.dropFromReviews(removedIds);
    await this.releaseOrphanedHolds();
    await this.persist();
    await this.purgeBackups();
    return removedIds;
  }

  /**
   * Before notes made since `cutoff` are taken back: every note that one of them set aside since
   * then (a correction made in that turn: `setAside.by` "conversation") comes back as it was, and
   * a guess held against the note being taken back waits on the restored note again. An edit's
   * kept old version (`owner_edit`) is not brought back: it is history, not a replaced note.
   * In memory only; returns what came back, for the caller to write with the drop.
   */
  private restoreSetAsideBy(drop: ReadonlySet<string>, cutoff: number): ReopenedNote[] {
    const reopened: ReopenedNote[] = [];
    const now = new Date();
    for (const note of [...this.memories]) {
      const aside = note.setAside;
      if (!aside || aside.by === "owner_edit" || drop.has(note.id) || !drop.has(aside.causeId)) {
        continue;
      }
      const at = Date.parse(aside.at);
      if (!Number.isFinite(at) || at < cutoff) continue;
      const back = this.reopenSetAside(note.id, now);
      if (!back) continue;
      reopened.push(back);
      for (const guess of this.memories) {
        if (
          guess.heldForReview === true &&
          !drop.has(guess.id) &&
          guess.reviewNeeded?.conflictsWith.includes(aside.causeId) === true
        ) {
          this.repointHold(guess, aside.causeId, note.id);
        }
      }
    }
    return reopened;
  }

  /** Search by shared words over active trusted memories only. */
  search(query: string, limit = 8, namespace?: string): Memory[] {
    return this.scored(query, namespace)
      .slice(0, Math.max(1, limit))
      .map((entry) => entry.memory);
  }

  /** Word-overlap scores for every active memory that shares a meaningful word with the query. */
  scored(query: string, namespace?: string): { memory: Memory; score: number }[] {
    const queryTokens = meaningfulTokens(query);
    if (queryTokens.length === 0) return [];

    const docs = this.scoped(namespace)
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

  /**
   * Stamps `proactiveSurfacedAt` on memories surfaced proactively so the 7-day proactive
   * cooldown (`S-5`) prevents repeating the same memory across days without distorting `hits` or `updatedAt`.
   */
  async markProactivelySurfaced(ids: readonly string[], at = new Date().toISOString()): Promise<number> {
    if (ids.length === 0) return 0;
    this.assertWritable();
    const target = new Set(ids);
    let updated = 0;
    for (const memory of this.memories) {
      if (!target.has(memory.id)) continue;
      memory.proactiveSurfacedAt = at;
      updated += 1;
    }
    if (updated > 0) {
      await this.persist();
    }
    return updated;
  }

  /** The block of memory placed in the assistant's instructions at the start of a conversation. */
  snapshot(
    maxChars = 6000,
    namespace?: string,
    userAddress?: string,
    options: { nowMs?: number; actrLambda?: number } = {},
  ): string {
    const nowMs = options.nowMs ?? Date.now();
    const lambda = options.actrLambda ?? ACT_R_DECAY_LAMBDA;
    const list = this.scoped(namespace).filter(
      (m) => !isUntrustedOrLocalOnlyMemory(m) && !isHeldForReview(m),
    );
    const insertionOrder = new Map<string, number>();
    for (let i = 0; i < this.memories.length; i += 1) {
      const m = this.memories[i];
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
    const rulesText = this.ownerRulesBlock();
    if (rulesText) {
      lines.push(rulesText);
      used += rulesText.length + 1;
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
   * Applies a validated external record (from encrypted peer sync or open bundle import),
   * enforcing unconditional poison screening, exclusion policy checks, and `owner_direct`/pinned
   * downgrade protection while preserving bi-temporal fields.
   */
  async applyExternalRecord(
    record: Memory,
    options: { allowOverwriteProtected?: boolean } = {},
  ): Promise<Memory> {
    this.assertWritable();
    const poison = detectMemoryPoisoning(record.text, [
      ...record.points,
      ...(record.reason ? [record.reason] : []),
      ...(record.sourceExcerpt ? [record.sourceExcerpt] : []),
      ...(record.subject ? [record.subject] : []),
      ...(record.field ? [record.field] : []),
      ...(record.value ? [record.value] : []),
    ]);
    if (poison.poisoned) {
      throw new MemoryContractError(
        "POISON_PAYLOAD_BLOCKED",
        `Blocked suspected memory poisoning (${poison.category}): ${poison.reasons[0] ?? "policy violation"}`,
      );
    }
    if (
      this.exclusionPolicy?.isMemoryExcluded({
        sourceExcerpt: record.sourceExcerpt,
        tags: record.tags,
        text: record.text,
        points: record.points,
        reason: record.reason,
        value: record.value,
        subject: record.subject,
        field: record.field,
      })
    ) {
      throw new MemoryContractError(
        "PROVENANCE_VIOLATION",
        "Blocked applying external memory matching ExclusionPolicy.",
      );
    }
    const incomingProv = inferProvenanceClass(record);
    if (incomingProv === "outside_tainted") {
      throw new MemoryContractError(
        "TAINTED_WRITE_BLOCKED",
        "Blocked applying outside_tainted record.",
      );
    }

    const cleanText = oneLine(record.text);
    if (!cleanText) {
      throw new Error("A memory needs some text.");
    }

    const nowMs = Date.now();
    const validUntilMs =
      record.validUntil !== undefined && record.validUntil !== null
        ? Date.parse(record.validUntil)
        : Number.POSITIVE_INFINITY;
    const recordActiveForSlot =
      isActiveMemory(record) ||
      (record.validUntil !== undefined &&
        record.validUntil !== null &&
        (!Number.isFinite(validUntilMs) || validUntilMs > nowMs));

    const existingById = this.memories.find((m) => m.id === record.id);
    const existingBySlot =
      record.subject && record.field && recordActiveForSlot
        ? this.memories.find(
            (m) =>
              isActiveMemory(m) &&
              m.subject === record.subject &&
              m.field === record.field &&
              (m.namespace ?? "") === (record.namespace ?? "") &&
              m.id !== record.id,
          )
        : undefined;

    for (const target of [existingById, existingBySlot]) {
      if (!target) continue;
      const existingProv = inferProvenanceClass(target);
      const isProtected = existingProv === "owner_direct" || target.pinned === true;
      if (isProtected && !options.allowOverwriteProtected) {
        throw new MemoryContractError(
          "PROVENANCE_VIOLATION",
          `Cannot overwrite, unpin, or downgrade protected (${existingProv}) memory "${target.id}" from external (${incomingProv}) record.`,
        );
      }
    }

    const next: Memory = {
      ...record,
      text: cleanText,
      points: record.points.map((p) => oneLine(p).slice(0, MAX_POINT_CHARS)).filter(Boolean).slice(0, MAX_POINTS),
      tags: [...new Set(record.tags.map((t) => normalizeTag(t)).filter(Boolean))],
      provenanceClass: incomingProv,
      validFrom: record.validFrom ?? record.createdAt,
      validUntil: record.validUntil ?? null,
      ingestedAt: record.ingestedAt ?? record.createdAt,
      invalidatedByEpisodeId: record.invalidatedByEpisodeId ?? null,
    };

    if (existingById) {
      const idx = this.memories.indexOf(existingById);
      if (idx >= 0) this.memories[idx] = next;
    } else {
      this.memories.push(next);
    }
    this.syncSingleMemory(next);
    await this.persist();
    return next;
  }

  /** Restores a bi-temporal graph edge during bundle import without bypassing taint or exclusion checks. */
  async restoreEdgeRecord(edge: BiTemporalEdge): Promise<BiTemporalEdge> {
    this.assertWritable();
    if (edge.provenanceClass === "outside_tainted" || edge.quarantined) {
      throw new MemoryContractError(
        "TAINTED_WRITE_BLOCKED",
        "Blocked importing outside_tainted or quarantined graph edge.",
      );
    }
    if (isGraphEdgeExcluded(this.exclusionPolicy, edge)) {
      throw new MemoryContractError(
        "PROVENANCE_VIOLATION",
        "Blocked restoring graph edge matching ExclusionPolicy.",
      );
    }
    const existingIdx = this.edges.findIndex((e) => e.id === edge.id);
    if (existingIdx >= 0) {
      this.edges[existingIdx] = { ...edge };
    } else {
      this.edges.push({ ...edge });
    }
    const db = this.graphDb();
    if (db) {
      this.upsertEdgeRow(db, edge);
    }
    await this.persist();
    return { ...edge };
  }

  private persist(): Promise<void> {
    this.assertWritable();
    const payload = JSON.stringify(
      {
        version: 1,
        memories: this.memories,
        ...(this.rules.length > 0 ? { ownerRules: this.rules } : {}),
        ...(this.edges.length > 0 ? { edges: this.edges } : {}),
      },
      null,
      2,
    );
    const enc = this.encryptedStore;
    const encName = this.encryptedEntryName();
    this.writeChain = this.writeChain
      .catch(() => undefined)
      .then(async () => {
        if (enc) {
          await enc.writeEncrypted(encName, payload);
          this.loaded = true;
        } else {
          if (existsSync(this.encryptedFilePath())) {
            throw new Error(
              `Refusing to write MemoryStore while encrypted memory "${encName}" exists on disk without an EncryptedStore.`,
            );
          }
          await mkdir(dirname(this.file), { recursive: true, mode: 0o700 });
          await writeFileDurably(this.file, payload);
          this.loaded = true;
        }
        for (const hook of [...this.afterPersistListeners]) {
          try {
            await hook();
          } catch {
            // Secondary mirrors must never fail primary MemoryStore persistence.
          }
        }
      });
    for (const listener of this.listeners) listener();
    return this.writeChain;
  }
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
    if (stem.length >= 4 && hayTokens.some((tok) => tok.startsWith(stem) || term.startsWith(tok.slice(0, 5)))) {
      const matched = hayTokens.some(
        (tok) =>
          (tok.length >= 4 && (tok.startsWith(stem) || (tok.length <= term.length && term.startsWith(tok)))) ||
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

const SNAPSHOT_PAST_LIVED_RE = /\blived\s+in\s+([A-Z][\w.-]{1,30}(?:\s+[A-Z][\w.-]{1,20})?)/;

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
function findSupersededSnapshotNoteIds(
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
        const past = SNAPSHOT_PAST_LIVED_RE.exec(older.text);
        const oldCity = (past?.[1] ?? "").trim().toLowerCase();
        if (oldCity.length >= 2 && oldCity !== newCity && !older.text.toLowerCase().includes(newCity)) {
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

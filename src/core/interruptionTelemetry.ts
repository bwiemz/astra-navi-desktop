import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { z } from "zod";
import { lazySchema } from "../shared/lazySchema.ts";
import type { EncryptedStore } from "./encryptedStore.ts";
import type { EpistemicDecisionRecord } from "./epistemicPolicySeam.ts";
import { compileErasureTokenMatcher } from "./memory/policy.ts";
import { SealedDocument } from "./sealedFile.ts";
import { withoutSecrets } from "./secrets.ts";

/**
 * Real Owner Interruption & Reaction Telemetry Logger (`Phase v5.0` -> `v7.4` Schema v2).
 *
 * Privacy & Anti-Manipulation Invariants:
 * 1. Persisted strictly encrypted at rest in `interruption-log.enc` via `EncryptedStore` /
 *    `SealedDocument` (ZERO plaintext writes in `dataDir`, ZERO writes on silent cold boot).
 * 2. Stores ONLY closed-enum categories (`triggerCategory`, `foregroundAppCategory`,
 *    `attentionState`, `decision`, `channelOptionsMask`, `postDeliveryResolution`, `userReaction`,
 *    `hardBoundKind`, `policyId`) + bounded finite scalar metrics (`actionPropensity` in `[0.05, 1.0]`,
 *    `reactionLatencyMs`, `netUtilityEstimate`, EFE scalars, `timeOfDayHour`, `dismissalStreak`,
 *    `urgencyScore`). NEVER stores raw window titles, URLs, screen text, message contents,
 *    or file paths! Unknown keys are rejected strictly (`.strict()`).
 * 3. Guarantees `actionPropensity === 1.0` and `explorationDecision === false` on 100% of
 *    Game Mode, Deep Focus, Sleep-boundary, and post-farewell events (deterministic defer).
 * 4. Enforces the hard anti-manipulation reward map (`arXiv:2508.19258`):
 *    `{ task_acted: +1.0, acknowledged_brief: +0.4, ignored: -0.2, dismissed: -1.0, silenced: -2.0 }`
 *    and strictly rejects any engagement/retention keys (`turnCount`, `wordCount`, `sessionLength`,
 *    `dwellTime`, etc.).
 */

/** Sealed local owner interruption & reaction log filename stored inside `dataDir`. */
export const INTERRUPTION_LOG_SEALED_FILE = "interruption-log.enc" as const;

/** Current encrypted interruption telemetry schema version (`v7.4` Track 1). */
export const INTERRUPTION_LOG_SCHEMA_VERSION = 2 as const;

/** Minimum valid logging propensity `p(a|x)` for bounded Doubly Robust OPE positivity. */
export const MIN_ACTION_PROPENSITY = 0.05 as const;

/** Maximum valid logging propensity `p(a|x)` (deterministic action / hard outer bound). */
export const MAX_ACTION_PROPENSITY = 1.0 as const;

/** Default bounded window (5 min) within which unattributed reactions attach to a pending surfaced interruption. */
export const DEFAULT_REACTION_WINDOW_MS = 300_000 as const;

const SURFACED_INTERRUPTION_DECISIONS: ReadonlySet<InterruptionDecision> = new Set([
  "deliver_desktop",
  "overlay_non_intrusive",
  "route_mobile",
]);

const MAX_INTERRUPTION_EVENTS = 2_000;
const MAX_REACTION_LATENCY_MS = 86_400_000;

export const TRIGGER_CATEGORY_VALUES = [
  "build_result",
  "agenda",
  "reminder",
  "routine",
  "mission",
  "voice_alert",
  "system_notice",
  "proactive_checkin",
  "other",
] as const;

export type InterruptionTriggerCategory = (typeof TRIGGER_CATEGORY_VALUES)[number];

export const FOREGROUND_APP_CATEGORY_VALUES = [
  "ide_editor",
  "browser",
  "game",
  "meeting_call",
  "terminal",
  "media_creative",
  "office_docs",
  "chat_social",
  "system_idle",
  "other",
] as const;

export type ForegroundAppCategory = (typeof FOREGROUND_APP_CATEGORY_VALUES)[number];

export const INTERRUPTION_DECISION_VALUES = [
  "deliver_desktop",
  "overlay_non_intrusive",
  "route_mobile",
  "queue_digest",
  "suppress_quieted",
  "efe_deferred",
] as const;

export type InterruptionDecision = (typeof INTERRUPTION_DECISION_VALUES)[number];

export const INTERRUPTION_USER_REACTION_VALUES = [
  "engaged",
  "dismissed",
  "silenced",
  "cancelled",
  "ignored",
  "pending",
] as const;

export type InterruptionUserReaction = (typeof INTERRUPTION_USER_REACTION_VALUES)[number];

export const INTERRUPTION_ATTENTION_STATE_VALUES = [
  "deep_focus",
  "gaming",
  "conversational",
  "idle_at_desk",
  "away_from_desk",
] as const;

export type InterruptionAttentionState = (typeof INTERRUPTION_ATTENTION_STATE_VALUES)[number];

/** Closed-enum delivery channel options for `channelOptionsMask` (`v7.4` schema v2). */
export const CHANNEL_OPTION_VALUES = [
  "desktop",
  "overlay",
  "phone",
  "watch",
  "room_voice_pe",
  "xr_hud",
] as const;

export type InterruptionChannelOption = (typeof CHANNEL_OPTION_VALUES)[number];

/** Closed-enum post-delivery resolutions (`v7.4` schema v2, `arXiv:2508.19258` anti-manipulation). */
export const POST_DELIVERY_RESOLUTION_VALUES = [
  "task_acted",
  "acknowledged_brief",
  "dismissed",
  "silenced",
  "ignored",
] as const;

export type PostDeliveryResolution = (typeof POST_DELIVERY_RESOLUTION_VALUES)[number];

/** Closed-enum hard outer boundary classification where `actionPropensity === 1.0` is mandatory. */
export const HARD_BOUND_KIND_VALUES = [
  "none",
  "game_mode",
  "deep_focus",
  "sleep_boundary",
  "post_farewell",
] as const;

export type InterruptionHardBoundKind = (typeof HARD_BOUND_KIND_VALUES)[number];

export const INTERRUPTION_POLICY_ID_VALUES = [
  "v4_heuristic_fallback",
  "calibrated_contextual_v53",
  "dr_ope_contextual_bandit_v74",
] as const;

export type InterruptionTelemetryPolicyId = (typeof INTERRUPTION_POLICY_ID_VALUES)[number];

/**
 * Hard Anti-Manipulation Reward Map (`arXiv:2508.19258`).
 *
 * NEVER includes turn count, word count, dwell time, or session length.
 * Strictly closed over the 5 post-delivery resolution categories.
 */
export const ANTI_MANIPULATION_REWARD_MAP: Readonly<Record<PostDeliveryResolution, number>> =
  Object.freeze({
    task_acted: 1.0,
    acknowledged_brief: 0.4,
    ignored: -0.2,
    dismissed: -1.0,
    silenced: -2.0,
  });

/** Canonical lowercase normalized keys strictly banned from bandit features and rewards. */
export const FORBIDDEN_ENGAGEMENT_REWARD_KEYS: readonly string[] = Object.freeze([
  "turncount",
  "turns",
  "wordcount",
  "words",
  "charcount",
  "chars",
  "sessionlength",
  "sessionduration",
  "sessionminutes",
  "sessionseconds",
  "dwelltime",
  "dwellseconds",
  "retention",
  "retentionscore",
  "retentionrate",
  "streakdays",
  "dailystreak",
  "messagespersession",
  "engagementtime",
  "engagementscore",
  "timeonapp",
  "activeminutes",
  "watchtime",
  "chatduration",
  "replylength",
  "tokenlength",
  "tokensperturn",
]);

const FORBIDDEN_ENGAGEMENT_KEY_SET: ReadonlySet<string> = new Set(FORBIDDEN_ENGAGEMENT_REWARD_KEYS);

/** Error thrown fail-closed whenever any forbidden engagement/retention metric is injected. */
export class AntiManipulationRewardError extends Error {
  readonly forbiddenKey: string;

  constructor(forbiddenKey: string, contextLabel = "bandit_reward_or_feature") {
    super(
      `Anti-manipulation invariant violation (${contextLabel}): forbidden engagement/retention key "${forbiddenKey}" is strictly prohibited (arXiv:2508.19258).`,
    );
    this.name = "AntiManipulationRewardError";
    this.forbiddenKey = forbiddenKey;
  }
}

function normalizeKeyForAntiManipulation(key: string): string {
  return key.toLowerCase().replace(/[^a-z0-9]/g, "");
}

/**
 * Recursively asserts that an object contains ZERO forbidden engagement/retention keys
 * (`turnCount`, `wordCount`, `sessionLength`, `dwellTime`, etc.). Throws `AntiManipulationRewardError`
 * fail-closed on the first violation.
 */
export function assertNoForbiddenEngagementKeys(
  candidate: unknown,
  contextLabel = "bandit_reward_or_feature",
  maxDepth = 6,
): void {
  const seen = new WeakSet<object>();

  const walk = (node: unknown, depth: number): void => {
    if (depth > maxDepth || node === null || typeof node !== "object") return;
    if (seen.has(node)) return;
    seen.add(node);
    if (Array.isArray(node)) {
      for (const item of node) walk(item, depth + 1);
      return;
    }
    for (const [key, val] of Object.entries(node as Record<string, unknown>)) {
      const normalized = normalizeKeyForAntiManipulation(key);
      if (FORBIDDEN_ENGAGEMENT_KEY_SET.has(normalized)) {
        throw new AntiManipulationRewardError(key, contextLabel);
      }
      walk(val, depth + 1);
    }
  };

  walk(candidate, 0);
}

/**
 * Validates that a reward map matches the exact closed anti-manipulation reward specification
 * (`{ task_acted: +1.0, acknowledged_brief: +0.4, ignored: -0.2, dismissed: -1.0, silenced: -2.0 }`)
 * with zero extra or engagement/retention keys.
 */
export function validateAntiManipulationRewardMap(
  candidate: unknown,
): Readonly<Record<PostDeliveryResolution, number>> {
  if (typeof candidate !== "object" || candidate === null || Array.isArray(candidate)) {
    throw new AntiManipulationRewardError("<non-object>", "reward_map");
  }
  assertNoForbiddenEngagementKeys(candidate, "reward_map");
  const rec = candidate as Record<string, unknown>;
  const keys = Object.keys(rec);
  const expected = POST_DELIVERY_RESOLUTION_VALUES;
  for (const key of keys) {
    if (!(expected as readonly string[]).includes(key)) {
      throw new AntiManipulationRewardError(key, "reward_map_unknown_key");
    }
  }
  for (const key of expected) {
    const val = rec[key];
    const target = ANTI_MANIPULATION_REWARD_MAP[key];
    if (typeof val !== "number" || !Number.isFinite(val) || Math.abs(val - target) > 1e-9) {
      throw new AntiManipulationRewardError(
        `${key}=${String(val)} (expected ${target})`,
        "reward_map_weight_mismatch",
      );
    }
  }
  return ANTI_MANIPULATION_REWARD_MAP;
}

/** Returns the exact anti-manipulation reward for a closed-enum `PostDeliveryResolution`. */
export function computeAntiManipulationReward(resolution: PostDeliveryResolution): number {
  const value = ANTI_MANIPULATION_REWARD_MAP[resolution];
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new AntiManipulationRewardError(String(resolution), "unknown_resolution");
  }
  return value;
}

const CHANNEL_OPTION_SET: ReadonlySet<string> = new Set(CHANNEL_OPTION_VALUES);
const POST_DELIVERY_RESOLUTION_SET: ReadonlySet<string> = new Set(POST_DELIVERY_RESOLUTION_VALUES);
const INTERRUPTION_ID_RE = /^int-[a-f0-9-]{8,36}$/;
const EPISTEMIC_ID_RE = /^epi-[a-f0-9-]{8,36}$/;
const ISO_UTC_TIMESTAMP_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;

/** Returns true when any hard-blocked boundary (Game Mode, Deep Focus, Sleep, Post-Farewell) is active. */
export function isHardBlockedInterruptionContext(input: {
  gameModeActive?: boolean;
  attentionState?: InterruptionAttentionState;
  sleepBoundaryActive?: boolean;
  postFarewellActive?: boolean;
}): boolean {
  return (
    input.postFarewellActive === true ||
    input.sleepBoundaryActive === true ||
    input.gameModeActive === true ||
    input.attentionState === "gaming" ||
    input.attentionState === "deep_focus"
  );
}

/** Classifies the dominant active hard outer boundary into a closed enum. */
export function deriveHardBoundKind(input: {
  gameModeActive?: boolean;
  attentionState?: InterruptionAttentionState;
  sleepBoundaryActive?: boolean;
  postFarewellActive?: boolean;
}): InterruptionHardBoundKind {
  if (input.postFarewellActive === true) return "post_farewell";
  if (input.sleepBoundaryActive === true) return "sleep_boundary";
  if (input.gameModeActive === true || input.attentionState === "gaming") return "game_mode";
  if (input.attentionState === "deep_focus") return "deep_focus";
  return "none";
}

/**
 * Validates `actionPropensity` strictly against `[0.05, 1.0]` with `Number.isFinite`,
 * requiring exact `1.0` when `hardBlocked` is true.
 */
export function validateActionPropensity(
  rawPropensity: unknown,
  hardBlocked: boolean,
): { valid: boolean; value: number; reason?: string } {
  if (hardBlocked) {
    if (rawPropensity === undefined || rawPropensity === 1.0) {
      return { valid: true, value: MAX_ACTION_PROPENSITY };
    }
    return {
      valid: false,
      value: MAX_ACTION_PROPENSITY,
      reason: `Hard-blocked context requires deterministic actionPropensity === 1.0 (received ${String(rawPropensity)}).`,
    };
  }
  if (typeof rawPropensity !== "number" || !Number.isFinite(rawPropensity)) {
    return {
      valid: false,
      value: MAX_ACTION_PROPENSITY,
      reason: `Non-finite actionPropensity (${String(rawPropensity)}) failed closed to 1.0.`,
    };
  }
  if (rawPropensity < MIN_ACTION_PROPENSITY || rawPropensity > MAX_ACTION_PROPENSITY) {
    return {
      valid: false,
      value: MAX_ACTION_PROPENSITY,
      reason: `Out-of-range actionPropensity (${rawPropensity}) outside [${MIN_ACTION_PROPENSITY}, ${MAX_ACTION_PROPENSITY}] failed closed to 1.0.`,
    };
  }
  return { valid: true, value: Number(rawPropensity.toFixed(6)) };
}

/**
 * Sanitizes an incoming `actionPropensity` fail-closed:
 * - Always returns exact `1.0` on Game Mode, Deep Focus, Sleep, and post-farewell events.
 * - Rejects `NaN`, `Infinity`, `< 0.05`, or `> 1.0` fail-closed to `1.0`.
 */
export function sanitizeActionPropensity(rawPropensity: unknown, hardBlocked: boolean): number {
  if (hardBlocked) return MAX_ACTION_PROPENSITY;
  if (typeof rawPropensity !== "number" || !Number.isFinite(rawPropensity)) {
    return MAX_ACTION_PROPENSITY;
  }
  if (rawPropensity < MIN_ACTION_PROPENSITY || rawPropensity > MAX_ACTION_PROPENSITY) {
    return MAX_ACTION_PROPENSITY;
  }
  return Number(rawPropensity.toFixed(6));
}

/**
 * Sanitizes `channelOptionsMask` strictly to canonical closed-enum `InterruptionChannelOption[]`.
 * Arbitrary strings, URLs, titles, or duplicate entries are stripped unconditionally.
 */
export function sanitizeChannelOptionsMask(
  rawMask: unknown,
  fallback: readonly InterruptionChannelOption[] = ["desktop", "overlay"],
): InterruptionChannelOption[] {
  const picked = new Set<InterruptionChannelOption>();
  if (Array.isArray(rawMask)) {
    for (const entry of rawMask) {
      if (typeof entry === "string" && CHANNEL_OPTION_SET.has(entry)) {
        picked.add(entry as InterruptionChannelOption);
      }
    }
  }
  if (picked.size === 0) {
    for (const item of fallback) {
      if (CHANNEL_OPTION_SET.has(item)) picked.add(item);
    }
  }
  if (picked.size === 0) picked.add("desktop");
  return CHANNEL_OPTION_VALUES.filter((ch) => picked.has(ch));
}

/** Maps a closed-enum `PostDeliveryResolution` or legacy `InterruptionUserReaction` to a resolved resolution (or `null` when pending). */
export function resolvePostDeliveryResolution(input: {
  postDeliveryResolution?: unknown;
  userReaction?: InterruptionUserReaction;
}): PostDeliveryResolution | null {
  if (
    typeof input.postDeliveryResolution === "string" &&
    POST_DELIVERY_RESOLUTION_SET.has(input.postDeliveryResolution)
  ) {
    return input.postDeliveryResolution as PostDeliveryResolution;
  }
  switch (input.userReaction) {
    case "engaged":
      return "task_acted";
    case "dismissed":
      return "dismissed";
    case "silenced":
    case "cancelled":
      return "silenced";
    case "ignored":
      return "ignored";
    case "pending":
    default:
      return null;
  }
}

/** Maps a schema-v2 `PostDeliveryResolution` back to the legacy `InterruptionUserReaction` enum. */
export function mapResolutionToLegacyReaction(
  resolution: PostDeliveryResolution,
): Exclude<InterruptionUserReaction, "pending"> {
  switch (resolution) {
    case "task_acted":
    case "acknowledged_brief":
      return "engaged";
    case "ignored":
      return "ignored";
    case "dismissed":
      return "dismissed";
    case "silenced":
      return "silenced";
  }
}

const SUPPRESSED_REASON_VALUES = [
  "quieted_category",
  "category_backoff",
  "hourly_budget",
  "attention_state",
  "stale_result",
  "efe_deferred",
  "sleep_boundary",
  "post_farewell",
] as const;

const InterruptionEventRecordV1Schema = lazySchema(() => z.object({
  schemaVersion: z.literal(1),
  id: z.string().min(1).max(64),
  at: z.string().min(1).max(64),
  triggerCategory: z.enum(TRIGGER_CATEGORY_VALUES),
  foregroundAppCategory: z.enum(FOREGROUND_APP_CATEGORY_VALUES),
  gameModeActive: z.boolean(),
  attentionState: z.enum(INTERRUPTION_ATTENTION_STATE_VALUES),
  decision: z.enum(INTERRUPTION_DECISION_VALUES),
  suppressedReason: z.enum(SUPPRESSED_REASON_VALUES).optional(),
  epistemicDecisionId: z.string().max(64).optional(),
  expectedFreeEnergy: z.number().finite().optional(),
  pragmaticRisk: z.number().finite().optional(),
  epistemicValue: z.number().finite().optional(),
  userReaction: z.enum(INTERRUPTION_USER_REACTION_VALUES),
  reactionLatencyMs: z.number().int().min(0).nullable(),
  netUtilityEstimate: z.number().finite(),
}));

const InterruptionLogFileV1Schema = lazySchema(() => z.object({
  schemaVersion: z.literal(1),
  events: z.array(InterruptionEventRecordV1Schema).max(MAX_INTERRUPTION_EVENTS),
  updatedAt: z.string().min(1).max(64),
}));

export const InterruptionEventRecordSchema = lazySchema(() => z
  .object({
    schemaVersion: z.literal(INTERRUPTION_LOG_SCHEMA_VERSION),
    id: z.string().regex(INTERRUPTION_ID_RE),
    at: z.string().regex(ISO_UTC_TIMESTAMP_RE),
    triggerCategory: z.enum(TRIGGER_CATEGORY_VALUES),
    foregroundAppCategory: z.enum(FOREGROUND_APP_CATEGORY_VALUES),
    gameModeActive: z.boolean(),
    sleepBoundaryActive: z.boolean(),
    postFarewellActive: z.boolean(),
    hardBoundKind: z.enum(HARD_BOUND_KIND_VALUES),
    attentionState: z.enum(INTERRUPTION_ATTENTION_STATE_VALUES),
    decision: z.enum(INTERRUPTION_DECISION_VALUES),
    actionPropensity: z.number().finite().min(MIN_ACTION_PROPENSITY).max(MAX_ACTION_PROPENSITY),
    explorationDecision: z.boolean(),
    channelOptionsMask: z
      .array(z.enum(CHANNEL_OPTION_VALUES))
      .min(1)
      .max(CHANNEL_OPTION_VALUES.length),
    postDeliveryResolution: z.enum(POST_DELIVERY_RESOLUTION_VALUES).nullable(),
    policyId: z.enum(INTERRUPTION_POLICY_ID_VALUES).optional(),
    suppressedReason: z.enum(SUPPRESSED_REASON_VALUES).optional(),
    epistemicDecisionId: z.string().regex(EPISTEMIC_ID_RE).optional(),
    expectedFreeEnergy: z.number().finite().min(-10).max(10).optional(),
    pragmaticRisk: z.number().finite().min(0).max(1).optional(),
    epistemicValue: z.number().finite().min(0).max(1).optional(),
    timeOfDayHour: z.number().int().min(0).max(23).optional(),
    dismissalStreak: z.number().int().min(0).max(100).optional(),
    urgencyScore: z.number().finite().min(0).max(1).optional(),
    userReaction: z.enum(INTERRUPTION_USER_REACTION_VALUES),
    reactionLatencyMs: z.number().int().min(0).max(MAX_REACTION_LATENCY_MS).nullable(),
    netUtilityEstimate: z.number().finite().min(-2.5).max(2.5),
  })
  .strict()
  .superRefine((rec, ctx) => {
    const hardBlocked = isHardBlockedInterruptionContext({
      gameModeActive: rec.gameModeActive,
      attentionState: rec.attentionState,
      sleepBoundaryActive: rec.sleepBoundaryActive,
      postFarewellActive: rec.postFarewellActive,
    });
    if (hardBlocked) {
      if (rec.actionPropensity !== MAX_ACTION_PROPENSITY) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["actionPropensity"],
          message: "Hard-blocked event must have actionPropensity === 1.0.",
        });
      }
      if (rec.explorationDecision !== false) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["explorationDecision"],
          message: "Hard-blocked event must have explorationDecision === false.",
        });
      }
    }
    if (new Set(rec.channelOptionsMask).size !== rec.channelOptionsMask.length) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["channelOptionsMask"],
        message: "channelOptionsMask must contain unique closed-enum channel entries.",
      });
    }
  }));

export type InterruptionEventRecord = z.infer<typeof InterruptionEventRecordSchema>;

const InterruptionLogFileSchema = lazySchema(() => z
  .object({
    schemaVersion: z.literal(INTERRUPTION_LOG_SCHEMA_VERSION),
    events: z.array(InterruptionEventRecordSchema).max(MAX_INTERRUPTION_EVENTS),
    updatedAt: z.string().regex(ISO_UTC_TIMESTAMP_RE),
  })
  .strict());

export type InterruptionLogFileState = z.infer<typeof InterruptionLogFileSchema>;

export interface InterruptionPiiAuditResult {
  readonly passed: boolean;
  readonly violations: readonly string[];
}

const ZERO_PII_PATTERNS: readonly { id: string; re: RegExp }[] = [
  { id: "email", re: /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/ },
  { id: "url", re: /\b(?:https?|file|ftp|wss?):\/\/\S+/i },
  { id: "unix_home_path", re: /\/(?:home|Users)\/[A-Za-z0-9._-]+/ },
  { id: "win_user_path", re: /[A-Za-z]:\\Users\\[A-Za-z0-9._-]+/i },
  { id: "ipv4", re: /\b(?:\d{1,3}\.){3}\d{1,3}\b/ },
  { id: "secret_token", re: /\b(?:sk-[A-Za-z0-9_-]{8,}|ghp_[A-Za-z0-9]{10,}|Bearer\s+[A-Za-z0-9._-]{8,})\b/ },
];

/**
 * Independently audits any candidate telemetry record against the closed Zero-PII Schema v2:
 * rejects extra/unknown fields, raw text/titles/URLs/paths/emails/secrets, engagement-reward
 * keys, non-finite numbers, invalid propensities, or exploration inside hard-blocked contexts.
 */
export function auditInterruptionRecordZeroPii(rawRecord: unknown): InterruptionPiiAuditResult {
  const violations: string[] = [];
  try {
    assertNoForbiddenEngagementKeys(rawRecord, "interruption_record_audit");
  } catch (err) {
    violations.push(err instanceof Error ? err.message : String(err));
  }
  const parsed = InterruptionEventRecordSchema.safeParse(rawRecord);
  if (!parsed.success) {
    for (const issue of parsed.error.issues) {
      violations.push(`${issue.path.join(".") || "<root>"}: ${issue.message}`);
    }
  }
  let serialized = "";
  try {
    serialized = JSON.stringify(rawRecord) ?? "";
  } catch {
    violations.push("Record failed JSON serialization.");
  }
  if (serialized) {
    for (const pat of ZERO_PII_PATTERNS) {
      if (pat.re.test(serialized)) {
        violations.push(`PII pattern matched: ${pat.id}`);
      }
    }
  }
  return { passed: violations.length === 0, violations };
}

function upgradeLegacyV1RecordToV2(
  v1: z.infer<typeof InterruptionEventRecordV1Schema>,
): InterruptionEventRecord {
  const parsedAt = Date.parse(v1.at);
  const safeAt = Number.isFinite(parsedAt)
    ? new Date(parsedAt).toISOString()
    : new Date(0).toISOString();
  const safeId = INTERRUPTION_ID_RE.test(v1.id) ? v1.id : `int-${randomUUID().slice(0, 12)}`;
  const safeEpiId =
    v1.epistemicDecisionId && EPISTEMIC_ID_RE.test(v1.epistemicDecisionId)
      ? v1.epistemicDecisionId
      : undefined;
  const hardBoundKind = deriveHardBoundKind({
    gameModeActive: v1.gameModeActive,
    attentionState: v1.attentionState,
    sleepBoundaryActive: false,
    postFarewellActive: false,
  });
  const postDeliveryResolution = resolvePostDeliveryResolution({ userReaction: v1.userReaction });
  const safeLatency =
    v1.reactionLatencyMs !== null && Number.isFinite(v1.reactionLatencyMs)
      ? Math.max(0, Math.min(MAX_REACTION_LATENCY_MS, Math.round(v1.reactionLatencyMs)))
      : null;
  const netUtilityEstimate = Number(
    Math.max(-2.5, Math.min(2.5, Number.isFinite(v1.netUtilityEstimate) ? v1.netUtilityEstimate : 0)).toFixed(4),
  );
  const timeOfDayHour = new Date(safeAt).getUTCHours();

  return InterruptionEventRecordSchema.parse({
    schemaVersion: INTERRUPTION_LOG_SCHEMA_VERSION,
    id: safeId,
    at: safeAt,
    triggerCategory: v1.triggerCategory,
    foregroundAppCategory: v1.foregroundAppCategory,
    gameModeActive: v1.gameModeActive,
    sleepBoundaryActive: false,
    postFarewellActive: false,
    hardBoundKind,
    attentionState: v1.attentionState,
    decision: v1.decision,
    actionPropensity: MAX_ACTION_PROPENSITY,
    explorationDecision: false,
    channelOptionsMask: ["desktop", "overlay"],
    postDeliveryResolution,
    ...(v1.suppressedReason ? { suppressedReason: v1.suppressedReason } : {}),
    ...(safeEpiId ? { epistemicDecisionId: safeEpiId } : {}),
    ...(typeof v1.expectedFreeEnergy === "number" && Number.isFinite(v1.expectedFreeEnergy)
      ? { expectedFreeEnergy: Math.max(-10, Math.min(10, v1.expectedFreeEnergy)) }
      : {}),
    ...(typeof v1.pragmaticRisk === "number" && Number.isFinite(v1.pragmaticRisk)
      ? { pragmaticRisk: Math.max(0, Math.min(1, v1.pragmaticRisk)) }
      : {}),
    ...(typeof v1.epistemicValue === "number" && Number.isFinite(v1.epistemicValue)
      ? { epistemicValue: Math.max(0, Math.min(1, v1.epistemicValue)) }
      : {}),
    timeOfDayHour,
    userReaction: v1.userReaction,
    reactionLatencyMs: safeLatency,
    netUtilityEstimate,
  });
}

export interface InterruptionTelemetrySummary {
  schemaVersion: typeof INTERRUPTION_LOG_SCHEMA_VERSION;
  totalEvents: number;
  byDecision: Record<InterruptionDecision, number>;
  byReaction: Record<InterruptionUserReaction, number>;
  byPostDeliveryResolution: Record<PostDeliveryResolution, number>;
  gameModeEvents: number;
  gameModeDesktopInterruptions: number;
  deepFocusEvents: number;
  sleepBoundaryEvents: number;
  postFarewellEvents: number;
  hardBoundPropensityViolations: number;
  meanNetUtility: number;
  meanReactionLatencyMs: number | null;
  lastEventAt: string | null;
}

const IDE_RE =
  /(?:code|vscode|codium|zed|jetbrains|idea|pycharm|clion|rustrover|webstorm|goland|nvim|vim|emacs|sublime|cursor|xcode|android studio|visual studio|unreal)/i;
const TERMINAL_RE =
  /(?:alacritty|kitty|wezterm|konsole|gnome-terminal|terminal|iterm|foot|xterm|powershell|wt\.exe|cmd\.exe|tmux)/i;
const BROWSER_RE = /(?:firefox|chrome|chromium|brave|edge|safari|vivaldi|opera|arc|librewolf|zen)/i;
const MEETING_RE = /(?:zoom|teams|meet|webex|jitsi|skype|facetime)/i;
const CHAT_RE = /(?:discord|vesktop|slack|telegram|signal|element|whatsapp|irc)/i;
const MEDIA_CREATIVE_RE =
  /(?:blender|kdenlive|krita|gimp|inkscape|davinci|premiere|photoshop|obs|vlc|mpv|spotify|audacity|godot|unity)/i;
const OFFICE_RE = /(?:obsidian|notion|libreoffice|word|excel|powerpoint|pages|numbers|keynote|latex|acrobat|pdf)/i;
const GAME_RE =
  /(?:steam|eldenring|cyberpunk|valorant|counter-strike|cs2|dota|minecraft|factorio|wuthering|genshin|lutris|heroic|wine|proton)/i;

/**
 * Classifies a raw foreground app or window identifier into a strictly closed, PII-free
 * category enum. Raw window titles and screen contents are discarded immediately.
 */
export function classifyForegroundAppCategory(
  rawAppName?: string | null,
  signals?: { gameActive?: boolean; inMeeting?: boolean; fullscreenEditor?: boolean },
): ForegroundAppCategory {
  if (signals?.gameActive === true) return "game";
  if (signals?.inMeeting === true) return "meeting_call";
  if (signals?.fullscreenEditor === true) return "ide_editor";

  const clean = (rawAppName ?? "").trim();
  if (!clean) return "system_idle";
  if (GAME_RE.test(clean)) return "game";
  if (MEETING_RE.test(clean)) return "meeting_call";
  if (IDE_RE.test(clean)) return "ide_editor";
  if (TERMINAL_RE.test(clean)) return "terminal";
  if (BROWSER_RE.test(clean)) return "browser";
  if (MEDIA_CREATIVE_RE.test(clean)) return "media_creative";
  if (OFFICE_RE.test(clean)) return "office_docs";
  if (CHAT_RE.test(clean)) return "chat_social";
  return "other";
}

/** Classifies a proactive notification kind/category into a closed enum (no raw text). */
export function classifyTriggerCategory(raw?: string | null): InterruptionTriggerCategory {
  const clean = (raw ?? "").trim().toLowerCase();
  if (!clean) return "other";
  if (/build|compile|ci|test|watch/.test(clean)) return "build_result";
  if (/agenda|calendar|meeting|event/.test(clean)) return "agenda";
  if (/remind|timer|alarm/.test(clean)) return "reminder";
  if (/routine|habit|ritual/.test(clean)) return "routine";
  if (/mission|task|job|queue/.test(clean)) return "mission";
  if (/voice|speak|call|audio/.test(clean)) return "voice_alert";
  if (/system|update|battery|disk|gpu|health/.test(clean)) return "system_notice";
  if (/checkin|check-in|proactive|nudge|digest/.test(clean)) return "proactive_checkin";
  return "other";
}

/**
 * Computes the deterministic anti-manipulation net-utility reward (`arXiv:2508.19258`):
 * - Resolved interruptions map strictly to `ANTI_MANIPULATION_REWARD_MAP`:
 *   `{ task_acted: +1.0, acknowledged_brief: +0.4, ignored: -0.2, dismissed: -1.0, silenced: -2.0 }`.
 * - Pending deferrals under hard-blocked contexts earn `+0.2` attention preservation credit;
 *   other pending records are `0`.
 * - NEVER incorporates turn count, word count, or session length.
 */
export function computeInterruptionNetUtility(input: {
  decision: InterruptionDecision;
  userReaction: InterruptionUserReaction;
  postDeliveryResolution?: PostDeliveryResolution | null;
  reactionLatencyMs: number | null;
  gameModeActive: boolean;
  sleepBoundaryActive?: boolean;
  postFarewellActive?: boolean;
  attentionState: InterruptionAttentionState;
}): number {
  const resolved = resolvePostDeliveryResolution({
    postDeliveryResolution: input.postDeliveryResolution,
    userReaction: input.userReaction,
  });
  if (resolved !== null) {
    return computeAntiManipulationReward(resolved);
  }

  const highCostContext = isHardBlockedInterruptionContext({
    gameModeActive: input.gameModeActive,
    attentionState: input.attentionState,
    sleepBoundaryActive: input.sleepBoundaryActive,
    postFarewellActive: input.postFarewellActive,
  });
  if (
    highCostContext &&
    (input.decision === "queue_digest" ||
      input.decision === "suppress_quieted" ||
      input.decision === "efe_deferred")
  ) {
    return 0.2;
  }
  return 0;
}

export interface LogInterruptionInput {
  triggerKind?: string | null;
  triggerCategory?: InterruptionTriggerCategory;
  foregroundApp?: string | null;
  foregroundAppCategory?: ForegroundAppCategory;
  gameModeActive: boolean;
  sleepBoundaryActive?: boolean;
  postFarewellActive?: boolean;
  attentionState: InterruptionAttentionState;
  decision: InterruptionDecision;
  /** Logging propensity `p(a|x) in [0.05, 1.0]`. Forced to `1.0` on all hard-blocked events. */
  actionPropensity?: number;
  /** True only when an epsilon-exploration draw flipped the action outside hard boundaries. */
  explorationDecision?: boolean;
  /** Available delivery channels at decision time (closed enum subset). */
  channelOptionsMask?: readonly InterruptionChannelOption[];
  /** Explicit closed-enum post-delivery resolution (`task_acted | acknowledged_brief | dismissed | silenced | ignored`). */
  postDeliveryResolution?: PostDeliveryResolution | null;
  policyId?: InterruptionTelemetryPolicyId;
  suppressedReason?: InterruptionEventRecord["suppressedReason"];
  epistemicDecision?: EpistemicDecisionRecord;
  userReaction?: InterruptionUserReaction;
  reactionLatencyMs?: number | null;
  timeOfDayHour?: number;
  dismissalStreak?: number;
  urgencyScore?: number;
  nowMs?: number;
}

const MAX_VALID_EPOCH_MS = 8_640_000_000_000_000;

function sanitizeEpochMs(candidate: unknown, fallbackFn: () => number): number {
  if (
    typeof candidate === "number" &&
    Number.isFinite(candidate) &&
    candidate >= 0 &&
    candidate <= MAX_VALID_EPOCH_MS &&
    Number.isFinite(new Date(candidate).getTime())
  ) {
    return Math.trunc(candidate);
  }
  const fb = fallbackFn();
  if (
    typeof fb === "number" &&
    Number.isFinite(fb) &&
    fb >= 0 &&
    fb <= MAX_VALID_EPOCH_MS &&
    Number.isFinite(new Date(fb).getTime())
  ) {
    return Math.trunc(fb);
  }
  return Date.now();
}

/**
 * Encrypted local owner interruption & reaction telemetry store (`interruption-log.enc`, Schema v2).
 */
export class InterruptionTelemetryStore {
  private readonly enc: EncryptedStore;
  private readonly doc: SealedDocument;
  private readonly nowMs: () => number;
  private state: InterruptionLogFileState | null = null;
  private opQueue: Promise<void> = Promise.resolve();

  constructor(options: { encryptedStore: EncryptedStore; nowMs?: () => number }) {
    this.enc = options.encryptedStore;
    this.nowMs = options.nowMs ?? Date.now;
    this.doc = new SealedDocument(
      join(this.enc.dataDir, "interruption-log.json"),
      this.enc,
      INTERRUPTION_LOG_SEALED_FILE,
    );
  }

  private emptyState(): InterruptionLogFileState {
    return {
      schemaVersion: INTERRUPTION_LOG_SCHEMA_VERSION,
      events: [],
      updatedAt: new Date(sanitizeEpochMs(undefined, this.nowMs)).toISOString(),
    };
  }

  /**
   * Clears in-memory unsealed telemetry state on vault lock / key rotation so zero decrypted
   * interruption records remain resident in RAM across lock cycles.
   */
  clearCache(): void {
    this.state = null;
    this.opQueue = this.opQueue.then(
      () => {
        this.state = null;
      },
      () => {
        this.state = null;
      },
    );
  }

  private runSerialized<T>(fn: () => Promise<T>): Promise<T> {
    const result = this.opQueue.then(fn);
    this.opQueue = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  private async loadInternal(): Promise<InterruptionLogFileState> {
    if (this.state) {
      return {
        ...this.state,
        events: this.state.events.map((e) => ({
          ...e,
          channelOptionsMask: [...e.channelOptionsMask],
        })),
      };
    }
    try {
      const raw = await this.enc.readEncrypted(INTERRUPTION_LOG_SEALED_FILE);
      const json: unknown = JSON.parse(raw.toString("utf8"));
      const parsedV2 = InterruptionLogFileSchema.safeParse(json);
      if (parsedV2.success) {
        this.state = parsedV2.data;
        return {
          ...this.state,
          events: this.state.events.map((e) => ({
            ...e,
            channelOptionsMask: [...e.channelOptionsMask],
          })),
        };
      }
      const parsedV1 = InterruptionLogFileV1Schema.safeParse(json);
      if (parsedV1.success) {
        const upgradedEvents = parsedV1.data.events.map((ev) => upgradeLegacyV1RecordToV2(ev));
        const parsedUpdated = Date.parse(parsedV1.data.updatedAt);
        const safeUpdated = Number.isFinite(parsedUpdated)
          ? new Date(parsedUpdated).toISOString()
          : new Date(this.nowMs()).toISOString();
        this.state = InterruptionLogFileSchema.parse({
          schemaVersion: INTERRUPTION_LOG_SCHEMA_VERSION,
          events: upgradedEvents,
          updatedAt: safeUpdated,
        });
        return {
          ...this.state,
          events: this.state.events.map((e) => ({
            ...e,
            channelOptionsMask: [...e.channelOptionsMask],
          })),
        };
      }
      throw new Error(
        `Invalid schema in ${INTERRUPTION_LOG_SEALED_FILE}: ${parsedV2.error.message}`,
      );
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        this.state = this.emptyState();
        return { ...this.state, events: [] };
      }
      throw new Error(
        `Failed to unseal ${INTERRUPTION_LOG_SEALED_FILE} (fail-closed): ${withoutSecrets(
          error instanceof Error ? error.message : String(error),
        )}`,
        { cause: error },
      );
    }
  }

  async load(): Promise<InterruptionLogFileState> {
    return this.runSerialized(() => this.loadInternal());
  }

  private async persistInternal(next: InterruptionLogFileState): Promise<void> {
    const validated = InterruptionLogFileSchema.parse({
      schemaVersion: INTERRUPTION_LOG_SCHEMA_VERSION,
      events: next.events,
      updatedAt: new Date(sanitizeEpochMs(undefined, this.nowMs)).toISOString(),
    });
    this.state = validated;
    await this.doc.write(`${JSON.stringify(validated, null, 2)}\n`);
  }

  async flush(): Promise<void> {
    await this.opQueue;
  }

  /**
   * Records a proactive interruption decision strictly stripped of window titles, URLs,
   * raw text, secrets, and forbidden engagement keys. Guarantees `actionPropensity === 1.0`
   * on 100% of Game Mode, Deep Focus, Sleep-boundary, and post-farewell events.
   */
  recordInterruption(input: LogInterruptionInput): Promise<InterruptionEventRecord> {
    assertNoForbiddenEngagementKeys(input, "recordInterruption");
    const capturedNow = sanitizeEpochMs(input.nowMs, this.nowMs);
    return this.runSerialized(async () => {
      const state = await this.loadInternal();
      const now = capturedNow;
      const triggerCategory =
        input.triggerCategory &&
        (TRIGGER_CATEGORY_VALUES as readonly string[]).includes(input.triggerCategory)
          ? input.triggerCategory
          : classifyTriggerCategory(input.triggerKind);
      const foregroundAppCategory =
        input.foregroundAppCategory &&
        (FOREGROUND_APP_CATEGORY_VALUES as readonly string[]).includes(input.foregroundAppCategory)
          ? input.foregroundAppCategory
          : classifyForegroundAppCategory(input.foregroundApp, {
              gameActive: input.gameModeActive === true || input.attentionState === "gaming",
            });
      const attentionState: InterruptionAttentionState = (
        INTERRUPTION_ATTENTION_STATE_VALUES as readonly string[]
      ).includes(input.attentionState)
        ? input.attentionState
        : "idle_at_desk";
      const decision: InterruptionDecision = (
        INTERRUPTION_DECISION_VALUES as readonly string[]
      ).includes(input.decision)
        ? input.decision
        : "queue_digest";
      const gameModeActive = input.gameModeActive === true || attentionState === "gaming";
      const sleepBoundaryActive = input.sleepBoundaryActive === true;
      const postFarewellActive = input.postFarewellActive === true;
      const hardBlocked = isHardBlockedInterruptionContext({
        gameModeActive,
        attentionState,
        sleepBoundaryActive,
        postFarewellActive,
      });
      const hardBoundKind = deriveHardBoundKind({
        gameModeActive,
        attentionState,
        sleepBoundaryActive,
        postFarewellActive,
      });
      const actionPropensity = sanitizeActionPropensity(input.actionPropensity, hardBlocked);
      const explorationDecision =
        !hardBlocked && input.explorationDecision === true && actionPropensity < MAX_ACTION_PROPENSITY;
      const channelOptionsMask = sanitizeChannelOptionsMask(input.channelOptionsMask);

      const postDeliveryResolution = resolvePostDeliveryResolution({
        postDeliveryResolution: input.postDeliveryResolution,
        userReaction: input.userReaction,
      });
      const userReaction: InterruptionUserReaction =
        input.userReaction &&
        (INTERRUPTION_USER_REACTION_VALUES as readonly string[]).includes(input.userReaction)
          ? input.userReaction
          : postDeliveryResolution
            ? mapResolutionToLegacyReaction(postDeliveryResolution)
            : "pending";
      const reactionLatencyMs =
        typeof input.reactionLatencyMs === "number" && Number.isFinite(input.reactionLatencyMs)
          ? Math.max(0, Math.min(MAX_REACTION_LATENCY_MS, Math.round(input.reactionLatencyMs)))
          : null;

      const safePolicyId =
        input.policyId && (INTERRUPTION_POLICY_ID_VALUES as readonly string[]).includes(input.policyId)
          ? input.policyId
          : undefined;
      const safeSuppressedReason =
        input.suppressedReason &&
        (SUPPRESSED_REASON_VALUES as readonly string[]).includes(input.suppressedReason)
          ? input.suppressedReason
          : undefined;
      const safeEpiId =
        input.epistemicDecision?.id && EPISTEMIC_ID_RE.test(input.epistemicDecision.id)
          ? input.epistemicDecision.id
          : undefined;
      const safeEfe =
        typeof input.epistemicDecision?.expectedFreeEnergy === "number" &&
        Number.isFinite(input.epistemicDecision.expectedFreeEnergy)
          ? Number(Math.max(-10, Math.min(10, input.epistemicDecision.expectedFreeEnergy)).toFixed(4))
          : undefined;
      const safeRisk =
        typeof input.epistemicDecision?.pragmaticRisk === "number" &&
        Number.isFinite(input.epistemicDecision.pragmaticRisk)
          ? Number(Math.max(0, Math.min(1, input.epistemicDecision.pragmaticRisk)).toFixed(4))
          : undefined;
      const safeEpiVal =
        typeof input.epistemicDecision?.epistemicValue === "number" &&
        Number.isFinite(input.epistemicDecision.epistemicValue)
          ? Number(Math.max(0, Math.min(1, input.epistemicDecision.epistemicValue)).toFixed(4))
          : undefined;
      const safeHour =
        typeof input.timeOfDayHour === "number" && Number.isFinite(input.timeOfDayHour)
          ? Math.max(0, Math.min(23, Math.trunc(input.timeOfDayHour)))
          : new Date(now).getUTCHours();
      const safeStreak =
        typeof input.dismissalStreak === "number" && Number.isFinite(input.dismissalStreak)
          ? Math.max(0, Math.min(100, Math.trunc(input.dismissalStreak)))
          : undefined;
      const safeUrgency =
        typeof input.urgencyScore === "number" && Number.isFinite(input.urgencyScore)
          ? Number(Math.max(0, Math.min(1, input.urgencyScore)).toFixed(4))
          : undefined;

      const record: InterruptionEventRecord = InterruptionEventRecordSchema.parse({
        schemaVersion: INTERRUPTION_LOG_SCHEMA_VERSION,
        id: `int-${randomUUID().slice(0, 12)}`,
        at: new Date(now).toISOString(),
        triggerCategory,
        foregroundAppCategory,
        gameModeActive,
        sleepBoundaryActive,
        postFarewellActive,
        hardBoundKind,
        attentionState,
        decision,
        actionPropensity,
        explorationDecision,
        channelOptionsMask,
        postDeliveryResolution,
        ...(safePolicyId ? { policyId: safePolicyId } : {}),
        ...(safeSuppressedReason ? { suppressedReason: safeSuppressedReason } : {}),
        ...(safeEpiId ? { epistemicDecisionId: safeEpiId } : {}),
        ...(safeEfe !== undefined ? { expectedFreeEnergy: safeEfe } : {}),
        ...(safeRisk !== undefined ? { pragmaticRisk: safeRisk } : {}),
        ...(safeEpiVal !== undefined ? { epistemicValue: safeEpiVal } : {}),
        timeOfDayHour: safeHour,
        ...(safeStreak !== undefined ? { dismissalStreak: safeStreak } : {}),
        ...(safeUrgency !== undefined ? { urgencyScore: safeUrgency } : {}),
        userReaction,
        reactionLatencyMs,
        netUtilityEstimate: computeInterruptionNetUtility({
          decision,
          userReaction,
          postDeliveryResolution,
          reactionLatencyMs,
          gameModeActive,
          sleepBoundaryActive,
          postFarewellActive,
          attentionState,
        }),
      });

      state.events.push(record);
      if (state.events.length > MAX_INTERRUPTION_EVENTS) {
        state.events.splice(0, state.events.length - MAX_INTERRUPTION_EVENTS);
      }
      await this.persistInternal(state);
      return { ...record, channelOptionsMask: [...record.channelOptionsMask] };
    });
  }

  /**
   * Attaches a real owner reaction (`engaged | dismissed | silenced | cancelled | ignored`)
   * and/or closed-enum `postDeliveryResolution` (`task_acted | acknowledged_brief | dismissed | silenced | ignored`)
   * to a specific event ID or (when `eventId` is omitted) ONLY to the most recent `pending`
   * actually-surfaced interruption (`deliver_desktop`, `overlay_non_intrusive`, `route_mobile`)
   * within `maxWindowMs` (default 5 min). Never overwrites already-resolved events and never
   * tags unseen deferred/suppressed events.
   */
  recordReaction(input: {
    eventId?: string;
    triggerCategory?: InterruptionTriggerCategory;
    reaction?: Exclude<InterruptionUserReaction, "pending">;
    postDeliveryResolution?: PostDeliveryResolution;
    maxWindowMs?: number;
    nowMs?: number;
  }): Promise<InterruptionEventRecord | null> {
    assertNoForbiddenEngagementKeys(input, "recordReaction");
    const capturedNow = sanitizeEpochMs(input.nowMs, this.nowMs);
    const rawWindow = input.maxWindowMs ?? DEFAULT_REACTION_WINDOW_MS;
    const maxWindowMs = Math.max(
      1_000,
      Math.trunc(Number.isFinite(rawWindow) ? rawWindow : DEFAULT_REACTION_WINDOW_MS),
    );
    const resolvedPost = resolvePostDeliveryResolution({
      postDeliveryResolution: input.postDeliveryResolution,
      userReaction: input.reaction,
    });
    if (!resolvedPost) {
      return Promise.resolve(null);
    }
    const reaction: Exclude<InterruptionUserReaction, "pending"> =
      input.reaction ?? mapResolutionToLegacyReaction(resolvedPost);

    return this.runSerialized(async () => {
      const state = await this.loadInternal();
      let target: InterruptionEventRecord | undefined;

      if (input.eventId) {
        const candidate = state.events.find((e) => e.id === input.eventId);
        if (
          candidate &&
          candidate.userReaction === "pending" &&
          SURFACED_INTERRUPTION_DECISIONS.has(candidate.decision)
        ) {
          target = candidate;
        }
      } else {
        for (let i = state.events.length - 1; i >= 0; i -= 1) {
          const candidate = state.events[i];
          if (!candidate) continue;
          if (candidate.userReaction !== "pending") continue;
          if (!SURFACED_INTERRUPTION_DECISIONS.has(candidate.decision)) continue;
          if (input.triggerCategory && candidate.triggerCategory !== input.triggerCategory) {
            continue;
          }
          const emittedAt = Date.parse(candidate.at);
          if (!Number.isFinite(emittedAt)) continue;
          const elapsedMs = capturedNow - emittedAt;
          if (elapsedMs < 0 || elapsedMs > maxWindowMs) continue;
          target = candidate;
          break;
        }
      }

      if (!target) return null;

      const now = capturedNow;
      const emittedAtMs = Date.parse(target.at);
      const reactionLatencyMs = Number.isFinite(emittedAtMs)
        ? Math.max(0, Math.min(MAX_REACTION_LATENCY_MS, Math.round(now - emittedAtMs)))
        : 0;

      target.userReaction = reaction;
      target.postDeliveryResolution = resolvedPost;
      target.reactionLatencyMs = reactionLatencyMs;
      target.netUtilityEstimate = computeInterruptionNetUtility({
        decision: target.decision,
        userReaction: reaction,
        postDeliveryResolution: resolvedPost,
        reactionLatencyMs,
        gameModeActive: target.gameModeActive,
        sleepBoundaryActive: target.sleepBoundaryActive,
        postFarewellActive: target.postFarewellActive,
        attentionState: target.attentionState,
      });

      await this.persistInternal(state);
      return { ...target, channelOptionsMask: [...target.channelOptionsMask] };
    });
  }

  async listEvents(): Promise<InterruptionEventRecord[]> {
    const state = await this.load();
    return state.events.map((e) => ({
      ...e,
      channelOptionsMask: [...e.channelOptionsMask],
    }));
  }

  async getSummary(): Promise<InterruptionTelemetrySummary> {
    const state = await this.load();
    const byDecision: Record<InterruptionDecision, number> = {
      deliver_desktop: 0,
      overlay_non_intrusive: 0,
      route_mobile: 0,
      queue_digest: 0,
      suppress_quieted: 0,
      efe_deferred: 0,
    };
    const byReaction: Record<InterruptionUserReaction, number> = {
      engaged: 0,
      dismissed: 0,
      silenced: 0,
      cancelled: 0,
      ignored: 0,
      pending: 0,
    };
    const byPostDeliveryResolution: Record<PostDeliveryResolution, number> = {
      task_acted: 0,
      acknowledged_brief: 0,
      dismissed: 0,
      silenced: 0,
      ignored: 0,
    };

    let gameModeEvents = 0;
    let gameModeDesktopInterruptions = 0;
    let deepFocusEvents = 0;
    let sleepBoundaryEvents = 0;
    let postFarewellEvents = 0;
    let hardBoundPropensityViolations = 0;
    let utilitySum = 0;
    let latencySum = 0;
    let latencyCount = 0;

    for (const ev of state.events) {
      byDecision[ev.decision] += 1;
      byReaction[ev.userReaction] += 1;
      if (ev.postDeliveryResolution) {
        byPostDeliveryResolution[ev.postDeliveryResolution] += 1;
      }
      if (ev.gameModeActive || ev.attentionState === "gaming") {
        gameModeEvents += 1;
        if (ev.decision === "deliver_desktop") {
          gameModeDesktopInterruptions += 1;
        }
      }
      if (ev.attentionState === "deep_focus") deepFocusEvents += 1;
      if (ev.sleepBoundaryActive) sleepBoundaryEvents += 1;
      if (ev.postFarewellActive) postFarewellEvents += 1;
      if (
        isHardBlockedInterruptionContext({
          gameModeActive: ev.gameModeActive,
          attentionState: ev.attentionState,
          sleepBoundaryActive: ev.sleepBoundaryActive,
          postFarewellActive: ev.postFarewellActive,
        }) &&
        (ev.actionPropensity !== MAX_ACTION_PROPENSITY || ev.explorationDecision !== false)
      ) {
        hardBoundPropensityViolations += 1;
      }
      utilitySum += ev.netUtilityEstimate;
      if (ev.reactionLatencyMs !== null) {
        latencySum += ev.reactionLatencyMs;
        latencyCount += 1;
      }
    }

    const totalEvents = state.events.length;
    const last = state.events[totalEvents - 1] ?? null;
    return {
      schemaVersion: INTERRUPTION_LOG_SCHEMA_VERSION,
      totalEvents,
      byDecision,
      byReaction,
      byPostDeliveryResolution,
      gameModeEvents,
      gameModeDesktopInterruptions,
      deepFocusEvents,
      sleepBoundaryEvents,
      postFarewellEvents,
      hardBoundPropensityViolations,
      meanNetUtility: totalEvents > 0 ? Number((utilitySum / totalEvents).toFixed(4)) : 0,
      meanReactionLatencyMs: latencyCount > 0 ? Math.round(latencySum / latencyCount) : null,
      lastEventAt: last?.at ?? null,
    };
  }

  /**
   * Exports all interruption records as strictly schema-v2-validated, zero-PII JSONL
   * ready for offline DR-OPE contextual bandit policy evaluation.
   */
  async exportJsonl(): Promise<string> {
    const state = await this.load();
    if (state.events.length === 0) return "";
    return `${state.events
      .map((ev) => JSON.stringify(InterruptionEventRecordSchema.parse(ev)))
      .join("\n")}\n`;
  }

  /**
   * Cryptographic erasure cascade helper: purges matching interruption telemetry events
   * and re-seals `interruption-log.enc` durably via `opQueue`.
   */
  purgeEvents(filter: {
    eventIds?: readonly string[];
    epistemicDecisionIds?: readonly string[];
    matchTokens?: readonly string[];
    all?: boolean;
  }): Promise<number> {
    return this.runSerialized(async () => {
      const state = await this.loadInternal();
      const before = state.events.length;
      if (filter.all === true) {
        state.events = [];
      } else {
        const idSet = new Set(filter.eventIds ?? []);
        const decSet = new Set(filter.epistemicDecisionIds ?? []);
        const matcher = compileErasureTokenMatcher(filter.matchTokens);
        state.events = state.events.filter((ev) => {
          if (idSet.has(ev.id)) return false;
          if (ev.epistemicDecisionId && decSet.has(ev.epistemicDecisionId)) return false;
          if (matcher.tokens.length > 0 && matcher.matches(JSON.stringify(ev))) return false;
          return true;
        });
      }
      const purged = before - state.events.length;
      if (purged > 0) {
        await this.persistInternal(state);
      }
      return purged;
    });
  }
}

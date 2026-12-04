import type { ExclusionPolicy } from "./exclusionPolicy.ts";
import {
  detectMemoryPoisoning,
  meaningfulTokens,
  MemoryContractError,
  PROVENANCE_CLASSES,
  tokenize,
  type ProvenanceClass,
} from "./memory.ts";
import { KEYED_DIGEST_PREFIX, keyedDigest, SEALED_CONTEXT } from "./sealedColumns.ts";
import type { HerStore } from "./store.ts";

/**
 * Implicit-Feedback Episodic Graph & Threshold Calibration (Tier 10 §6.1) +
 * Layout v5 Bi-Temporal Episode Lineage & Out-of-Band Provenance.
 *
 * Links proactive alerts, reminders, standing orders, desktop actions, and bi-temporal
 * memory mutations with their surrounding context bucket, originating turn ID, provenance
 * class, and any implicit reaction within a 120-second observation window.
 */

export const OBSERVATION_WINDOW_MS = 120_000;
export const QUICK_DISMISS_MS = 3_000;
export const DEFAULT_TAU_ACT = 0.6;
export const DEFAULT_TAU_SPEAK = 0.55;
const EMA_ALPHA = 0.25;
const MIN_TAU_ACT = 0.35;
const MIN_TAU_SPEAK = 0.3;
const MAX_TAU = 0.95;

export type EpisodeKind =
  | "proactive_alert"
  | "reminder"
  | "standing_order"
  | "window_action"
  | "routine_offer"
  | "memory_mutation"
  | "dream_consolidation"
  | "contextual_event";

export type FeedbackSignal =
  "acted" | "followup" | "kept_intact" | "undo" | "quick_dismiss" | "cancelled" | "overridden";

export interface EpisodeContext {
  windowTitle?: string;
  fileUri?: string;
  calendarEvent?: string;
  participants?: string[];
  transcriptExcerpt?: string;
  url?: string;
}

export interface EpisodeRecord {
  id: number;
  at: string;
  kind: EpisodeKind;
  contextBucket: string;
  activeApp: string;
  mode: string;
  summary: string;
  actionKey: string | null;
  sourceTurnId?: string | null;
  provenanceClass?: ProvenanceClass;
  validFrom?: string | null;
  validUntil?: string | null;
  ingestedAt?: string | null;
  invalidatedByEpisodeId?: number | null;
  context?: EpisodeContext;
}

export interface EpisodeQueryFilter {
  query?: string;
  participant?: string;
  filePattern?: string;
  app?: string;
  from?: string;
  to?: string;
  limit?: number;
  includeInvalidated?: boolean;
  includeOutsideTainted?: boolean;
  exclusionPolicy?: ExclusionPolicy;
}

export interface EpisodeUpdatePatch {
  summary?: string;
  activeApp?: string;
  mode?: string;
  context?: EpisodeContext;
  readOutsideText?: boolean;
  ownerConfirmed?: boolean;
}

export interface ContextThresholds {
  contextBucket: string;
  emaReward: number;
  tauAct: number;
  tauSpeak: number;
  sampleCount: number;
  updatedAt: string;
}

export interface ImplicitReactionInput {
  kind: "acted" | "followup" | "kept_intact" | "undo" | "dismissed" | "cancelled" | "overridden";
  delayMs: number;
  at?: string;
}

interface ThresholdRow {
  context_bucket: string;
  ema_reward: number;
  tau_act: number;
  tau_speak: number;
  sample_count: number;
  updated_at: string;
}

interface EpisodeRow {
  id: number;
  at: string;
  kind: string;
  context_bucket: string;
  active_app: string;
  mode: string;
  summary: string;
  action_key: string | null;
  source_turn_id?: string | null;
  provenance_class?: string | null;
  valid_from?: string | null;
  valid_until?: string | null;
  ingested_at?: string | null;
  invalidated_by_episode_id?: number | null;
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

function timeBucket(hour: number | undefined): string {
  const h =
    typeof hour === "number" && Number.isFinite(hour) ? ((Math.trunc(hour) % 24) + 24) % 24 : 12;
  if (h < 6) return "night";
  if (h < 12) return "morning";
  if (h < 18) return "afternoon";
  return "evening";
}

function sanitizeSegment(raw: string): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 32);
  return cleaned || "general";
}

function parseProvenance(raw: string | null | undefined): ProvenanceClass {
  if (raw && (PROVENANCE_CLASSES as readonly string[]).includes(raw)) {
    return raw as ProvenanceClass;
  }
  return "owner_direct";
}

function rowToEpisode(row: EpisodeRow): EpisodeRecord {
  return {
    id: row.id,
    at: row.at,
    kind: row.kind as EpisodeKind,
    contextBucket: row.context_bucket,
    activeApp: row.active_app,
    mode: row.mode,
    summary: row.summary,
    actionKey: row.action_key,
    ...(row.source_turn_id !== undefined ? { sourceTurnId: row.source_turn_id } : {}),
    ...(row.provenance_class !== undefined
      ? { provenanceClass: parseProvenance(row.provenance_class) }
      : {}),
    ...(row.valid_from !== undefined ? { validFrom: row.valid_from } : {}),
    ...(row.valid_until !== undefined ? { validUntil: row.valid_until } : {}),
    ...(row.ingested_at !== undefined ? { ingestedAt: row.ingested_at } : {}),
    ...(row.invalidated_by_episode_id !== undefined
      ? { invalidatedByEpisodeId: row.invalidated_by_episode_id }
      : {}),
  };
}

/** Builds a stable normalized key partitioning time-of-day, attention mode, and active app. */
export function buildContextBucket(input: { mode: string; app?: string; hour?: number }): string {
  const period = timeBucket(input.hour);
  const mode = sanitizeSegment(input.mode);
  const app = input.app ? sanitizeSegment(input.app) : "any";
  return `${period}:${mode}:${app}`;
}

/**
 * Classifies downstream user reaction within the 120s window into a signed implicit reward.
 * Returns null outside the window or for non-hasty dismissals (>3s).
 */
export function classifyImplicitReaction(
  reaction: Pick<ImplicitReactionInput, "kind" | "delayMs">,
): { signal: FeedbackSignal; reward: number } | null {
  if (
    !Number.isFinite(reaction.delayMs) ||
    reaction.delayMs < 0 ||
    reaction.delayMs > OBSERVATION_WINDOW_MS
  ) {
    return null;
  }
  switch (reaction.kind) {
    case "acted":
      return { signal: "acted", reward: 1.0 };
    case "followup":
      return { signal: "followup", reward: 0.8 };
    case "kept_intact":
      return { signal: "kept_intact", reward: 0.6 };
    case "undo":
      return { signal: "undo", reward: -1.0 };
    case "cancelled":
      return { signal: "cancelled", reward: -0.9 };
    case "overridden":
      return { signal: "overridden", reward: -1.0 };
    case "dismissed":
      return reaction.delayMs <= QUICK_DISMISS_MS
        ? { signal: "quick_dismiss", reward: -0.8 }
        : null;
  }
}

interface EpisodeContextRow {
  episode_id: number;
  window_title: string;
  file_uri: string;
  calendar_event: string;
  participants_json: string;
  transcript_excerpt: string;
  url: string;
}

const WEEKDAYS = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"] as const;

function weekdayToken(iso: string): string {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return "";
  return WEEKDAYS[new Date(ms).getUTCDay()] ?? "";
}

function wildcardToRegex(pattern: string): RegExp {
  let out = "";
  for (const ch of pattern.trim().toLowerCase()) {
    if (ch === "*") out += ".*";
    else if (ch === "?") out += ".";
    else if (".+^${}()|[]\\".includes(ch)) out += `\\${ch}`;
    else out += ch;
  }
  return new RegExp(out, "i");
}

function parseParticipants(raw: string): string[] {
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}

export class EpisodicGraph {
  private readonly store: HerStore;
  private readonly now: () => Date;

  constructor(store: HerStore, options: { now?: () => Date } = {}) {
    this.store = store;
    this.now = options.now ?? (() => new Date());
    if (this.store.isOpen) {
      this.store.ensureM2Tables();
      this.keyLegacyThresholdBuckets();
    }
  }

  /**
   * The key a context's thresholds are kept under. A bucket names the app in use
   * ("morning:coding:kate"), so with an `EncryptedStore` it is kept as a keyed digest: still
   * the same key for the same bucket, but no app name in the file.
   */
  private bucketKey(contextBucket: string): string {
    const enc = this.store.getEncryptedStore();
    return enc ? keyedDigest(enc, "episode-bucket", contextBucket) : contextBucket;
  }

  /** Thresholds an older version kept under the bucket's words are moved to its keyed digest. */
  private keyLegacyThresholdBuckets(): void {
    if (!this.store.getEncryptedStore() || !this.store.hasTable("episode_thresholds")) return;
    const legacy = this.store.all<{ context_bucket: string }>(
      `SELECT context_bucket FROM episode_thresholds WHERE context_bucket NOT LIKE '${KEYED_DIGEST_PREFIX}%'`,
    );
    if (legacy.length === 0) return;
    this.store.together(() => {
      for (const row of legacy) {
        const key = this.bucketKey(row.context_bucket);
        const taken = this.store.one(
          "SELECT 1 AS hit FROM episode_thresholds WHERE context_bucket = ?",
          key,
        );
        if (taken) {
          this.store.run(
            "DELETE FROM episode_thresholds WHERE context_bucket = ?",
            row.context_bucket,
          );
        } else {
          this.store.run(
            "UPDATE episode_thresholds SET context_bucket = ? WHERE context_bucket = ?",
            key,
            row.context_bucket,
          );
        }
      }
    });
    this.store.vacuum();
  }

  /** Strict with encryption on: a plaintext or foreign value is refused, not trusted. */
  private decodeField(val: string, context: string): string {
    const enc = this.store.getEncryptedStore();
    return enc ? enc.openSealedField(val, context) : val;
  }

  private encodeField(val: string, context: string): string {
    const enc = this.store.getEncryptedStore();
    return enc ? enc.sealField(val, context) : val;
  }

  private hydrateContext(sealed: EpisodeRecord): EpisodeRecord {
    const episode: EpisodeRecord = {
      ...sealed,
      activeApp: this.decodeField(sealed.activeApp, SEALED_CONTEXT.episodeApp(sealed.id)),
      contextBucket: this.decodeField(
        sealed.contextBucket,
        SEALED_CONTEXT.episodeBucket(sealed.id),
      ),
      actionKey:
        sealed.actionKey === null
          ? null
          : this.decodeField(sealed.actionKey, SEALED_CONTEXT.episodeActionKey(sealed.id)),
    };
    const decodedSummary = this.decodeField(episode.summary, `ep:${episode.id}:summary`);
    if (!this.store.hasTable("episode_contexts")) {
      return { ...episode, summary: decodedSummary };
    }
    const ctxRow = this.store.one<EpisodeContextRow>(
      `SELECT episode_id, window_title, file_uri, calendar_event, participants_json, transcript_excerpt, url
       FROM episode_contexts WHERE episode_id = ?`,
      episode.id,
    );
    if (!ctxRow) {
      return { ...episode, summary: decodedSummary };
    }
    const windowTitle = this.decodeField(ctxRow.window_title, `ep:${episode.id}:window_title`);
    const fileUri = this.decodeField(ctxRow.file_uri, `ep:${episode.id}:file_uri`);
    const calendarEvent = this.decodeField(ctxRow.calendar_event, `ep:${episode.id}:calendar_event`);
    const transcriptExcerpt = this.decodeField(
      ctxRow.transcript_excerpt,
      `ep:${episode.id}:transcript`,
    );
    const url = this.decodeField(ctxRow.url, `ep:${episode.id}:url`);
    const participants = parseParticipants(
      this.decodeField(ctxRow.participants_json, `ep:${episode.id}:participants`),
    );
    const context: EpisodeContext = {
      ...(windowTitle ? { windowTitle } : {}),
      ...(fileUri ? { fileUri } : {}),
      ...(calendarEvent ? { calendarEvent } : {}),
      ...(participants.length > 0 ? { participants } : {}),
      ...(transcriptExcerpt ? { transcriptExcerpt } : {}),
      ...(url ? { url } : {}),
    };
    return {
      ...episode,
      summary: decodedSummary,
      ...(Object.keys(context).length > 0 ? { context } : {}),
    };
  }

  private indexEpisodeWords(
    episodeId: number,
    at: string,
    activeApp: string,
    summary: string,
    context?: EpisodeContext,
  ): void {
    if (!this.store.hasTable("episode_words")) return;
    this.store.run("DELETE FROM episode_words WHERE episode_id = ?", episodeId);
    const rawText = [
      summary,
      activeApp,
      weekdayToken(at),
      context?.windowTitle ?? "",
      context?.fileUri ?? "",
      context?.calendarEvent ?? "",
      ...(context?.participants ?? []),
      context?.transcriptExcerpt ?? "",
      context?.url ?? "",
    ]
      .filter(Boolean)
      .join(" ");
    const enc = this.store.getEncryptedStore();
    const words = enc
      ? tokenize(rawText)
          .map((t) => enc.blindToken(t))
          .filter(Boolean)
          .join(" ")
      : `${rawText} ${tokenize(rawText).join(" ")}`.trim();
    if (words) {
      this.store.run("INSERT INTO episode_words (episode_id, words) VALUES (?, ?)", episodeId, words);
    }
  }

  private saveContextRow(episodeId: number, context: EpisodeContext): void {
    if (!this.store.hasTable("episode_contexts")) return;
    const participants = (context.participants ?? []).map((p) => p.trim()).filter(Boolean);
    this.store.run(
      `INSERT OR REPLACE INTO episode_contexts (
         episode_id, window_title, file_uri, calendar_event, participants_json, transcript_excerpt, url
       ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      episodeId,
      context.windowTitle ? this.encodeField(context.windowTitle, `ep:${episodeId}:window_title`) : "",
      context.fileUri ? this.encodeField(context.fileUri, `ep:${episodeId}:file_uri`) : "",
      context.calendarEvent
        ? this.encodeField(context.calendarEvent, `ep:${episodeId}:calendar_event`)
        : "",
      this.encodeField(JSON.stringify(participants), `ep:${episodeId}:participants`),
      context.transcriptExcerpt
        ? this.encodeField(context.transcriptExcerpt, `ep:${episodeId}:transcript`)
        : "",
      context.url ? this.encodeField(context.url, `ep:${episodeId}:url`) : "",
    );
  }

  recordEpisode(entry: {
    at?: string;
    kind: EpisodeKind;
    contextBucket: string;
    activeApp: string;
    mode: string;
    summary: string;
    actionKey?: string | null;
    sourceTurnId?: string | null;
    provenanceClass?: ProvenanceClass;
    validFrom?: string;
    ingestedAt?: string;
    readOutsideText?: boolean;
    ownerConfirmed?: boolean;
    context?: EpisodeContext;
  }): number {
    if (
      (entry.kind === "memory_mutation" || entry.kind === "dream_consolidation") &&
      entry.readOutsideText === true &&
      entry.ownerConfirmed !== true
    ) {
      throw new MemoryContractError(
        "TAINTED_WRITE_BLOCKED",
        `Blocked recording ${entry.kind} episode on a readOutsideText-tainted turn without explicit owner confirmation.`,
      );
    }
    this.store.ensureM2Tables();
    const at = entry.at ?? this.now().toISOString();
    const ingestedAt = entry.ingestedAt ?? this.now().toISOString();
    const validFrom = entry.validFrom ?? at;
    const provenanceClass: ProvenanceClass =
      entry.readOutsideText && !entry.ownerConfirmed
        ? "outside_tainted"
        : (entry.provenanceClass ?? "owner_direct");

    const plainSummary = entry.summary.slice(0, 300);
    const hasEnc = Boolean(this.store.getEncryptedStore());
    return this.store.together(() => {
      const id = this.store.run(
        `INSERT INTO episodes (
           at, kind, context_bucket, active_app, mode, summary, action_key,
           source_turn_id, provenance_class, valid_from, ingested_at
         )
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        at,
        entry.kind,
        hasEnc ? "" : entry.contextBucket,
        hasEnc ? "" : entry.activeApp,
        entry.mode,
        hasEnc ? "" : plainSummary,
        hasEnc ? null : (entry.actionKey ?? null),
        entry.sourceTurnId ?? null,
        provenanceClass,
        validFrom,
        ingestedAt,
      );
      if (hasEnc) {
        const actionKey = entry.actionKey ?? null;
        this.store.run(
          "UPDATE episodes SET summary = ?, active_app = ?, context_bucket = ?, action_key = ? WHERE id = ?",
          this.encodeField(plainSummary, `ep:${id}:summary`),
          this.encodeField(entry.activeApp, SEALED_CONTEXT.episodeApp(id)),
          this.encodeField(entry.contextBucket, SEALED_CONTEXT.episodeBucket(id)),
          actionKey === null
            ? null
            : this.encodeField(actionKey, SEALED_CONTEXT.episodeActionKey(id)),
          id,
        );
      }
      if (entry.context) {
        this.saveContextRow(id, entry.context);
      }
      this.indexEpisodeWords(id, at, entry.activeApp, plainSummary, entry.context);
      return id;
    });
  }

  getEpisode(id: number): EpisodeRecord | undefined {
    const row = this.store.one<EpisodeRow>(
      `SELECT id, at, kind, context_bucket, active_app, mode, summary, action_key,
              source_turn_id, provenance_class, valid_from, valid_until, ingested_at,
              invalidated_by_episode_id
       FROM episodes WHERE id = ?`,
      id,
    );
    return row ? this.hydrateContext(rowToEpisode(row)) : undefined;
  }

  /** User-authorized update of an episode's summary or contextual metadata, elevating provenance to `owner_direct`. */
  updateEpisode(id: number, patch: EpisodeUpdatePatch): EpisodeRecord | null {
    if (patch.readOutsideText === true && patch.ownerConfirmed !== true) {
      throw new MemoryContractError(
        "TAINTED_WRITE_BLOCKED",
        "Cannot update episode on a readOutsideText-tainted turn without explicit owner confirmation.",
      );
    }
    const existing = this.getEpisode(id);
    if (!existing) return null;

    const nextSummary = patch.summary !== undefined ? patch.summary.trim().slice(0, 300) : existing.summary;
    const nextApp = patch.activeApp !== undefined ? patch.activeApp.trim() : existing.activeApp;
    const nextMode = patch.mode !== undefined ? patch.mode.trim() : existing.mode;
    const nextContext: EpisodeContext | undefined = patch.context
      ? { ...existing.context, ...patch.context }
      : existing.context;

    if (patch.ownerConfirmed !== true) {
      const poison = detectMemoryPoisoning(nextSummary, [
        nextContext?.windowTitle ?? "",
        nextContext?.calendarEvent ?? "",
        nextContext?.transcriptExcerpt ?? "",
      ]);
      if (poison.poisoned) {
        throw new MemoryContractError(
          "POISON_PAYLOAD_BLOCKED",
          `Blocked suspected poisoning in episode update (${poison.category}).`,
        );
      }
    }

    this.store.ensureM2Tables();
    const storedSummary = this.encodeField(nextSummary, `ep:${id}:summary`);
    this.store.together(() => {
      this.store.run(
        `UPDATE episodes
         SET summary = ?, active_app = ?, mode = ?, provenance_class = 'owner_direct'
         WHERE id = ?`,
        storedSummary,
        this.encodeField(nextApp, SEALED_CONTEXT.episodeApp(id)),
        nextMode,
        id,
      );
      if (nextContext) {
        this.saveContextRow(id, nextContext);
      }
      this.indexEpisodeWords(id, existing.at, nextApp, nextSummary, nextContext);
    });
    return this.getEpisode(id) ?? null;
  }

  /** Queries contextual episodes by participant, file glob/pattern, app, time range, or natural-language query. */
  queryEpisodes(filter: EpisodeQueryFilter = {}): EpisodeRecord[] {
    this.store.ensureM2Tables();
    const safeLimit = Math.max(1, Math.min(200, Math.round(filter.limit ?? 50)));
    const rows = this.store.all<EpisodeRow>(
      `SELECT id, at, kind, context_bucket, active_app, mode, summary, action_key,
              source_turn_id, provenance_class, valid_from, valid_until, ingested_at,
              invalidated_by_episode_id
       FROM episodes
       ORDER BY at DESC, id DESC LIMIT 500`,
    );

    const fromMs = filter.from ? Date.parse(filter.from) : NaN;
    const toMs = filter.to ? Date.parse(filter.to) : NaN;
    const participantLower = filter.participant?.trim().toLowerCase() ?? "";
    const appLower = filter.app?.trim().toLowerCase() ?? "";
    const fileRegex = filter.filePattern ? wildcardToRegex(filter.filePattern) : null;
    const queryTokens = filter.query ? meaningfulTokens(filter.query) : [];

    const matched: { episode: EpisodeRecord; score: number }[] = [];
    for (const row of rows) {
      const ep = this.hydrateContext(rowToEpisode(row));
      if (!filter.includeInvalidated && ep.validUntil !== null && ep.validUntil !== undefined) {
        continue;
      }
      if (!filter.includeOutsideTainted && ep.provenanceClass === "outside_tainted") {
        continue;
      }
      if (filter.exclusionPolicy?.isEpisodeExcluded(ep)) {
        continue;
      }
      const atMs = Date.parse(ep.at);
      if (Number.isFinite(fromMs) && Number.isFinite(atMs) && atMs < fromMs) continue;
      if (Number.isFinite(toMs) && Number.isFinite(atMs) && atMs > toMs) continue;
      if (appLower && !ep.activeApp.toLowerCase().includes(appLower)) continue;

      if (participantLower) {
        const hay = [
          ...(ep.context?.participants ?? []),
          ep.context?.calendarEvent ?? "",
          ep.context?.transcriptExcerpt ?? "",
          ep.summary,
        ]
          .join(" ")
          .toLowerCase();
        if (!hay.includes(participantLower)) continue;
      }

      if (fileRegex) {
        const fileTarget = [ep.context?.fileUri ?? "", ep.context?.windowTitle ?? "", ep.summary]
          .join(" ");
        if (!fileRegex.test(fileTarget)) continue;
      }

      let score = 1;
      if (queryTokens.length > 0) {
        const corpus = [
          ep.summary,
          ep.activeApp,
          weekdayToken(ep.at),
          ep.context?.windowTitle ?? "",
          ep.context?.fileUri ?? "",
          ep.context?.calendarEvent ?? "",
          ...(ep.context?.participants ?? []),
          ep.context?.transcriptExcerpt ?? "",
          ep.context?.url ?? "",
        ]
          .join(" ")
          .toLowerCase();
        const corpusTokens = new Set(tokenize(corpus));
        let hits = 0;
        for (const qt of queryTokens) {
          if (corpusTokens.has(qt) || corpus.includes(qt)) hits += 1;
        }
        if (hits === 0) continue;
        score = hits / queryTokens.length;
      }

      matched.push({ episode: ep, score });
    }

    return matched
      .sort((a, b) => b.score - a.score || b.episode.at.localeCompare(a.episode.at))
      .slice(0, safeLimit)
      .map((item) => item.episode);
  }

  /** Bi-temporally invalidates an episode record while preserving full lineage. */
  invalidateEpisode(id: number, invalidatedByEpisodeId: number, at?: string): boolean {
    const existing = this.getEpisode(id);
    if (!existing) return false;
    const stamp = at ?? this.now().toISOString();
    this.store.run(
      `UPDATE episodes
       SET valid_until = ?, invalidated_by_episode_id = ?
       WHERE id = ? AND valid_until IS NULL`,
      stamp,
      invalidatedByEpisodeId,
      id,
    );
    return true;
  }

  /** Lists all episodes linked to a given originating turn ID (for selective quarantine & audit). */
  listByTurn(sourceTurnId: string): EpisodeRecord[] {
    const rows = this.store.all<EpisodeRow>(
      `SELECT id, at, kind, context_bucket, active_app, mode, summary, action_key,
              source_turn_id, provenance_class, valid_from, valid_until, ingested_at,
              invalidated_by_episode_id
       FROM episodes WHERE source_turn_id = ? ORDER BY id ASC`,
      sourceTurnId,
    );
    return rows.map((row) => this.hydrateContext(rowToEpisode(row)));
  }

  /** Lists active (non-invalidated, non-outside_tainted) episodic records, newest first. */
  listActive(limit = 50): EpisodeRecord[] {
    const safeLimit = Math.max(1, Math.min(500, Math.round(limit)));
    const rows = this.store.all<EpisodeRow>(
      `SELECT id, at, kind, context_bucket, active_app, mode, summary, action_key,
              source_turn_id, provenance_class, valid_from, valid_until, ingested_at,
              invalidated_by_episode_id
       FROM episodes
       WHERE valid_until IS NULL AND provenance_class != 'outside_tainted'
       ORDER BY id DESC LIMIT ?`,
      safeLimit,
    );
    return rows.map((row) => this.hydrateContext(rowToEpisode(row)));
  }

  /**
   * Records implicit user feedback inside the 120s observation window and adapts
   * per-context `tauAct` / `tauSpeak` via EMA.
   */
  recordReaction(episodeId: number, reaction: ImplicitReactionInput): ContextThresholds | null {
    const classified = classifyImplicitReaction(reaction);
    if (!classified) return null;
    const episode = this.getEpisode(episodeId);
    if (!episode) return null;
    const at = reaction.at ?? this.now().toISOString();

    return this.store.together(() => {
      this.store.run(
        `INSERT INTO episode_feedback (episode_id, at, signal, reward, delay_ms)
         VALUES (?, ?, ?, ?, ?)`,
        episodeId,
        at,
        classified.signal,
        classified.reward,
        Math.round(reaction.delayMs),
      );
      const bucketKey = this.bucketKey(episode.contextBucket);
      const existing = this.store.one<ThresholdRow>(
        `SELECT context_bucket, ema_reward, tau_act, tau_speak, sample_count, updated_at
         FROM episode_thresholds WHERE context_bucket = ?`,
        bucketKey,
      );
      const prevEma = existing?.ema_reward ?? 0;
      const sampleCount = (existing?.sample_count ?? 0) + 1;
      const emaReward = existing
        ? (1 - EMA_ALPHA) * prevEma + EMA_ALPHA * classified.reward
        : EMA_ALPHA * classified.reward;
      const tauAct = Number(
        clamp(DEFAULT_TAU_ACT - emaReward * 0.25, MIN_TAU_ACT, MAX_TAU).toFixed(4),
      );
      const tauSpeak = Number(
        clamp(DEFAULT_TAU_SPEAK - emaReward * 0.25, MIN_TAU_SPEAK, MAX_TAU).toFixed(4),
      );

      this.store.run(
        `INSERT INTO episode_thresholds (context_bucket, ema_reward, tau_act, tau_speak, sample_count, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(context_bucket) DO UPDATE SET
           ema_reward = excluded.ema_reward,
           tau_act = excluded.tau_act,
           tau_speak = excluded.tau_speak,
           sample_count = excluded.sample_count,
           updated_at = excluded.updated_at`,
        bucketKey,
        emaReward,
        tauAct,
        tauSpeak,
        sampleCount,
        at,
      );
      return {
        contextBucket: episode.contextBucket,
        emaReward,
        tauAct,
        tauSpeak,
        sampleCount,
        updatedAt: at,
      };
    });
  }

  thresholdsFor(contextBucket: string): ContextThresholds {
    const row = this.store.one<ThresholdRow>(
      `SELECT context_bucket, ema_reward, tau_act, tau_speak, sample_count, updated_at
       FROM episode_thresholds WHERE context_bucket = ?`,
      this.bucketKey(contextBucket),
    );
    if (!row) {
      return {
        contextBucket,
        emaReward: 0,
        tauAct: DEFAULT_TAU_ACT,
        tauSpeak: DEFAULT_TAU_SPEAK,
        sampleCount: 0,
        updatedAt: "",
      };
    }
    return {
      contextBucket,
      emaReward: row.ema_reward,
      tauAct: row.tau_act,
      tauSpeak: row.tau_speak,
      sampleCount: row.sample_count,
      updatedAt: row.updated_at,
    };
  }

  shouldAct(contextBucket: string, confidence: number): boolean {
    return confidence >= this.thresholdsFor(contextBucket).tauAct;
  }

  shouldSpeak(contextBucket: string, confidence: number): boolean {
    return confidence >= this.thresholdsFor(contextBucket).tauSpeak;
  }

  /** Lists the most recent episodic records (newest first) for the Memory Inspector. */
  listRecent(limit = 50): EpisodeRecord[] {
    const safeLimit = Math.max(1, Math.min(500, Math.round(limit)));
    const rows = this.store.all<EpisodeRow>(
      `SELECT id, at, kind, context_bucket, active_app, mode, summary, action_key,
              source_turn_id, provenance_class, valid_from, valid_until, ingested_at,
              invalidated_by_episode_id
       FROM episodes ORDER BY id DESC LIMIT ?`,
      safeLimit,
    );
    return rows.map((row) => this.hydrateContext(rowToEpisode(row)));
  }

  /** Lists calibrated per-context EMA reward thresholds sorted by sample volume. */
  listThresholds(): ContextThresholds[] {
    const rows = this.store.all<ThresholdRow>(
      `SELECT context_bucket, ema_reward, tau_act, tau_speak, sample_count, updated_at
       FROM episode_thresholds ORDER BY sample_count DESC, context_bucket ASC`,
    );
    // Keyed buckets are named again from the (sealed) episodes they were learned from.
    const names = new Map<string, string>();
    if (
      this.store.getEncryptedStore() &&
      rows.some((row) => row.context_bucket.startsWith(KEYED_DIGEST_PREFIX))
    ) {
      const sealed = this.store.all<{ id: number; context_bucket: string }>(
        "SELECT id, context_bucket FROM episodes",
      );
      for (const row of sealed) {
        const bucket = this.decodeField(row.context_bucket, SEALED_CONTEXT.episodeBucket(row.id));
        names.set(this.bucketKey(bucket), bucket);
      }
    }
    return rows.map((row) => ({
      contextBucket: names.get(row.context_bucket) ?? row.context_bucket,
      emaReward: row.ema_reward,
      tauAct: row.tau_act,
      tauSpeak: row.tau_speak,
      sampleCount: row.sample_count,
      updatedAt: row.updated_at,
    }));
  }

  /** Deletes an episodic event and its implicit feedback & context records by ID. */
  deleteEpisode(id: number): boolean {
    const existing = this.getEpisode(id);
    if (!existing) return false;
    this.store.together(() => {
      this.store.run(`DELETE FROM episode_feedback WHERE episode_id = ?`, id);
      if (this.store.hasTable("episode_contexts")) {
        this.store.run(`DELETE FROM episode_contexts WHERE episode_id = ?`, id);
      }
      if (this.store.hasTable("episode_words")) {
        this.store.run(`DELETE FROM episode_words WHERE episode_id = ?`, id);
      }
      this.store.run(`DELETE FROM episodes WHERE id = ?`, id);
    });
    this.store.vacuum();
    return true;
  }
}

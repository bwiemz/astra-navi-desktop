import type { ExclusionPolicy } from "./exclusionPolicy.ts";
import {
  detectMemoryPoisoning,
  meaningfulTokens,
  MemoryContractError,
  PROVENANCE_CLASSES,
  tokenize,
  type ProvenanceClass,
} from "./memory.ts";
import { episodeTurnKey, insertEpisodeRow } from "./episodeRows.ts";
import {
  KEYED_DIGEST_PREFIX,
  keyedDigest,
  metaNumber,
  metaText,
  openMeta,
  openRequiredMeta,
  SEALED_CONTEXT,
  sealMeta,
  type RowMeta,
} from "./sealedColumns.ts";
import { ftsQuery, type HerStore } from "./store.ts";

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
  /**
   * Set only on a copy of a paired device's episode (`provenanceClass: "peer_synced"`): that
   * device's sync node id and its key for the episode.
   */
  syncOriginNodeId?: string;
  syncKey?: string;
}

/** What a paired device's episode says, once checked, as it is kept here (see `recordPeerEpisode`). */
export interface PeerEpisodeFields {
  at: string;
  kind: EpisodeKind;
  contextBucket: string;
  activeApp: string;
  mode: string;
  summary: string;
  context?: EpisodeContext;
}

/**
 * Whether row `id` is still the copy of a paired device's episode: "copy" when it is, as it
 * came; "edited" when it is that device's copy but was changed here; "missing" when there is no
 * such row, or the row is not that device's copy of that episode (say its id was given again).
 */
export type PeerEpisodeCopyStatus = "copy" | "edited" | "missing";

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

/** A context's thresholds: the bucket's key, and the numbers learned for it in `meta`. */
interface ThresholdRow {
  context_bucket: string;
  meta: string;
}

/**
 * A stored episode. Its words are sealed columns; when it happened, what kind it was, the
 * turn it came from and whether it still stands are in `meta`.
 */
interface EpisodeRow {
  id: number;
  context_bucket: string;
  active_app: string;
  summary: string;
  action_key: string | null;
  meta: string;
}

const EPISODE_COLUMNS = "id, context_bucket, active_app, summary, action_key, meta";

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

function rowToEpisode(row: EpisodeRow, meta: RowMeta): EpisodeRecord {
  const syncOriginNodeId = metaText(meta, "syncOriginNodeId");
  const syncKey = metaText(meta, "syncKey");
  return {
    id: row.id,
    at: metaText(meta, "at") ?? "",
    kind: (metaText(meta, "kind") ?? "contextual_event") as EpisodeKind,
    contextBucket: row.context_bucket,
    activeApp: row.active_app,
    mode: metaText(meta, "mode") ?? "",
    summary: row.summary,
    actionKey: row.action_key,
    sourceTurnId: metaText(meta, "sourceTurnId"),
    provenanceClass: parseProvenance(metaText(meta, "provenanceClass")),
    validFrom: metaText(meta, "validFrom"),
    validUntil: metaText(meta, "validUntil"),
    ingestedAt: metaText(meta, "ingestedAt"),
    invalidatedByEpisodeId: metaNumber(meta, "invalidatedByEpisodeId"),
    ...(syncOriginNodeId !== null && syncKey !== null ? { syncOriginNodeId, syncKey } : {}),
  };
}

function thresholdsFromMeta(contextBucket: string, meta: RowMeta): ContextThresholds {
  return {
    contextBucket,
    emaReward: metaNumber(meta, "emaReward") ?? 0,
    tauAct: metaNumber(meta, "tauAct") ?? DEFAULT_TAU_ACT,
    tauSpeak: metaNumber(meta, "tauSpeak") ?? DEFAULT_TAU_SPEAK,
    sampleCount: metaNumber(meta, "sampleCount") ?? 0,
    updatedAt: metaText(meta, "updatedAt") ?? "",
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
  /**
   * When each episode happened, by row id, kept in memory: the time is sealed in the row, so
   * "the newest 500" cannot be asked of the database. Filled on first use and kept up to date
   * from the rows other writers add (a changed note, a dreaming pass write episodes too).
   */
  private timeIndex: Map<number, number> | null = null;
  private timeIndexMaxId = 0;
  /**
   * The newest row's `meta` as stored when the index was last brought up to date. Row ids
   * are given out again once the newest row is deleted, so the count and the highest id
   * alone cannot tell "nothing changed" from "the newest was replaced": its `meta` can.
   */
  private timeIndexTopMeta = "";

  constructor(store: HerStore, options: { now?: () => Date } = {}) {
    this.store = store;
    this.now = options.now ?? (() => new Date());
    if (this.store.isOpen) {
      this.store.ensureM2Tables();
    }
  }

  private openEpisodeMeta(row: { id: number; meta: string }): RowMeta {
    // Whether an episode still stands is kept there: an emptied one is refused, not trusted.
    return openRequiredMeta(this.store.getEncryptedStore(), "episodes", [row.id], row.meta);
  }

  /** The episode a row holds, with its sealed words and context opened. */
  private openEpisodeRow(row: EpisodeRow): EpisodeRecord {
    return this.hydrateContext(rowToEpisode(row, this.openEpisodeMeta(row)));
  }

  /** Row ids of the `count` episodes that happened last, newest first. */
  private newestEpisodeIds(count: number): number[] {
    const tally = this.store.one<{ n: number; top: number | null }>(
      "SELECT COUNT(*) AS n, MAX(id) AS top FROM episodes",
    );
    const total = Number(tally?.n ?? 0);
    const top = Number(tally?.top ?? 0);
    const topMeta =
      this.store.one<{ meta: string }>("SELECT meta FROM episodes WHERE id = ?", top)?.meta ?? "";
    let index = this.timeIndex;
    // A row gone, the newest replaced (or the table itself) since the index was made: it is
    // made again.
    if (
      index === null ||
      top < this.timeIndexMaxId ||
      (top === this.timeIndexMaxId && topMeta !== this.timeIndexTopMeta)
    ) {
      index = new Map();
      this.timeIndexMaxId = 0;
    }
    if (top > this.timeIndexMaxId) {
      for (const row of this.store.all<{ id: number; meta: string }>(
        "SELECT id, meta FROM episodes WHERE id > ? ORDER BY id ASC",
        this.timeIndexMaxId,
      )) {
        const ms = Date.parse(metaText(this.openEpisodeMeta(row), "at") ?? "");
        index.set(row.id, Number.isFinite(ms) ? ms : 0);
      }
      this.timeIndexMaxId = top;
    }
    if (index.size !== total) {
      const present = new Set(
        this.store.all<{ id: number }>("SELECT id FROM episodes").map((row) => row.id),
      );
      for (const id of [...index.keys()]) if (!present.has(id)) index.delete(id);
    }
    this.timeIndex = index;
    this.timeIndexTopMeta = topMeta;
    return [...index.entries()]
      .sort((a, b) => b[1] - a[1] || b[0] - a[0])
      .slice(0, count)
      .map(([id]) => id);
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
    return this.store.together(() => {
      const id = insertEpisodeRow(this.store, this.store.getEncryptedStore(), {
        at,
        kind: entry.kind,
        contextBucket: entry.contextBucket,
        activeApp: entry.activeApp,
        mode: entry.mode,
        summary: plainSummary,
        actionKey: entry.actionKey ?? null,
        sourceTurnId: entry.sourceTurnId ?? null,
        provenanceClass,
        validFrom,
        ingestedAt,
      });
      if (entry.context) {
        this.saveContextRow(id, entry.context);
      }
      this.indexEpisodeWords(id, at, entry.activeApp, plainSummary, entry.context);
      return id;
    });
  }

  getEpisode(id: number): EpisodeRecord | undefined {
    const row = this.store.one<EpisodeRow>(
      `SELECT ${EPISODE_COLUMNS} FROM episodes WHERE id = ?`,
      id,
    );
    return row ? this.openEpisodeRow(row) : undefined;
  }

  /**
   * Changes what an episode's `meta` says, leaving the rest of it as it is. Read and written
   * under the write lock: another program changing another field of it meanwhile is not undone.
   */
  private patchEpisodeMeta(id: number, patch: Record<string, unknown>): void {
    this.store.together(() => {
      const row = this.store.one<{ id: number; meta: string }>(
        "SELECT id, meta FROM episodes WHERE id = ?",
        id,
      );
      if (!row) return;
      this.store.run(
        "UPDATE episodes SET meta = ? WHERE id = ?",
        sealMeta(this.store.getEncryptedStore(), "episodes", [id], {
          ...this.openEpisodeMeta(row),
          ...patch,
        }),
        id,
      );
    });
    // When it happened may be among what changed: the times are read again when next asked.
    this.timeIndex = null;
  }

  /** User-authorized update of an episode's summary or contextual metadata, elevating provenance to `owner_direct`. */
  updateEpisode(id: number, patch: EpisodeUpdatePatch): EpisodeRecord | null {
    if (patch.readOutsideText === true && patch.ownerConfirmed !== true) {
      throw new MemoryContractError(
        "TAINTED_WRITE_BLOCKED",
        "Cannot update episode on a readOutsideText-tainted turn without explicit owner confirmation.",
      );
    }
    this.store.ensureM2Tables();
    // What it holds now is read under the same lock as the change, so a field another
    // program changed meanwhile (its context, its mode) is kept, not written back as it was.
    const updated = this.store.together((): boolean => {
      const existing = this.getEpisode(id);
      if (!existing) return false;

      const nextSummary =
        patch.summary !== undefined ? patch.summary.trim().slice(0, 300) : existing.summary;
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

      this.store.run(
        "UPDATE episodes SET summary = ?, active_app = ? WHERE id = ?",
        this.encodeField(nextSummary, `ep:${id}:summary`),
        this.encodeField(nextApp, SEALED_CONTEXT.episodeApp(id)),
        id,
      );
      this.patchEpisodeMeta(id, { mode: nextMode, provenanceClass: "owner_direct" });
      if (nextContext) {
        this.saveContextRow(id, nextContext);
      }
      this.indexEpisodeWords(id, existing.at, nextApp, nextSummary, nextContext);
      return true;
    });
    return updated ? (this.getEpisode(id) ?? null) : null;
  }

  private fetchEpisodeRowsByIds(ids: readonly number[]): EpisodeRow[] {
    if (ids.length === 0) return [];
    const byId = new Map<number, EpisodeRow>();
    for (let from = 0; from < ids.length; from += 250) {
      const batch = ids.slice(from, from + 250);
      for (const row of this.store.all<EpisodeRow>(
        `SELECT ${EPISODE_COLUMNS} FROM episodes WHERE id IN (${batch.map(() => "?").join(", ")})`,
        ...batch,
      )) {
        byId.set(row.id, row);
      }
    }
    return ids.flatMap((id) => byId.get(id) ?? []);
  }

  /** Queries `episode_words` FTS5 index (blinded when EncryptedStore is active) for full-corpus hits. */
  private ftsEpisodeCandidates(
    rawTokens: readonly string[],
    limit: number,
  ): { ids: number[]; rankById: Map<number, number> } {
    const rankById = new Map<number, number>();
    if (rawTokens.length === 0 || !this.store.hasTable("episode_words")) {
      return { ids: [], rankById };
    }
    const enc = this.store.getEncryptedStore();
    const ftsTokens = enc
      ? rawTokens.map((t) => enc.blindToken(t)).filter(Boolean)
      : [...rawTokens];
    const matchExpr = ftsQuery(ftsTokens);
    if (!matchExpr) return { ids: [], rankById };
    try {
      const rows = this.store.all<{ episode_id: number; rank: number }>(
        "SELECT episode_id, bm25(episode_words) AS rank FROM episode_words WHERE episode_words MATCH ? ORDER BY rank ASC LIMIT ?",
        matchExpr,
        limit,
      );
      const ids: number[] = [];
      for (const row of rows) {
        if (!rankById.has(row.episode_id)) {
          rankById.set(row.episode_id, Number.isFinite(row.rank) ? row.rank : 0);
          ids.push(row.episode_id);
        }
      }
      return { ids, rankById };
    } catch {
      return { ids: [], rankById };
    }
  }

  /** Queries contextual episodes by participant, file glob/pattern, app, time range, or natural-language query. */
  queryEpisodes(filter: EpisodeQueryFilter = {}): EpisodeRecord[] {
    this.store.ensureM2Tables();
    const safeLimit = Math.max(1, Math.min(200, Math.round(filter.limit ?? 50)));

    const fromMs = filter.from ? Date.parse(filter.from) : NaN;
    const toMs = filter.to ? Date.parse(filter.to) : NaN;
    const participantLower = filter.participant?.trim().toLowerCase() ?? "";
    const appLower = filter.app?.trim().toLowerCase() ?? "";
    const fileRegex = filter.filePattern ? wildcardToRegex(filter.filePattern) : null;
    const queryTokens = filter.query ? meaningfulTokens(filter.query) : [];

    // Use the FTS5 `episode_words` index whenever text search terms are supplied so queries
    // scale across the full episode corpus (beyond the newest 500 rows) with BM25 ranking.
    const ftsSeedTokens =
      queryTokens.length > 0
        ? queryTokens
        : [
            ...(participantLower ? tokenize(participantLower) : []),
            ...(appLower ? tokenize(appLower) : []),
          ];
    const ftsCap = Math.min(500, Math.max(200, safeLimit * 8));
    const fts = this.ftsEpisodeCandidates(ftsSeedTokens, ftsCap);

    const evaluateRows = (rows: readonly EpisodeRow[]): { episode: EpisodeRecord; score: number }[] => {
      const hitsOut: { episode: EpisodeRecord; score: number }[] = [];
      for (const row of rows) {
        // What can be told from `meta` alone is told before the rest of the row is opened.
        const sealed = rowToEpisode(row, this.openEpisodeMeta(row));
        if (!filter.includeInvalidated && sealed.validUntil !== null) continue;
        if (!filter.includeOutsideTainted && sealed.provenanceClass === "outside_tainted") continue;
        const ep = this.hydrateContext(sealed);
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
          const tokenRatio = hits / queryTokens.length;
          // Mild BM25 tie-breaker from `episode_words` (BM25 values are negative: lower is better).
          const bm25Rank = fts.rankById.get(ep.id);
          const bm25Boost =
            bm25Rank !== undefined ? Math.min(0.25, Math.abs(bm25Rank) / (10 + Math.abs(bm25Rank)) * 0.25) : 0;
          score = tokenRatio + bm25Boost;
        }

        hitsOut.push({ episode: ep, score });
      }
      return hitsOut;
    };

    let matched: { episode: EpisodeRecord; score: number }[] = [];
    if (fts.ids.length > 0) {
      matched = evaluateRows(this.fetchEpisodeRowsByIds(fts.ids));
    }

    // Fall back to newest 500 when no FTS terms were given or when substring/wildcard filters
    // found no exact-token FTS hits.
    if (fts.ids.length === 0 || (matched.length === 0 && (fileRegex !== null || queryTokens.length > 0 || Boolean(appLower) || Boolean(participantLower)))) {
      const seen = new Set(fts.ids);
      const newest = this.newestEpisodeIds(500).filter((id) => !seen.has(id));
      if (newest.length > 0) {
        matched.push(...evaluateRows(this.fetchEpisodeRowsByIds(newest)));
      }
    }

    return matched
      .sort((a, b) => b.score - a.score || b.episode.at.localeCompare(a.episode.at))
      .slice(0, safeLimit)
      .map((item) => item.episode);
  }

  /** Bi-temporally invalidates an episode record while preserving full lineage. */
  invalidateEpisode(id: number, invalidatedByEpisodeId: number, at?: string): boolean {
    const stamp = at ?? this.now().toISOString();
    // Whether it still stands is read under the same lock as the change: another program
    // that invalidated it meanwhile keeps its time and the episode that did it.
    return this.store.together(() => {
      const existing = this.getEpisode(id);
      if (!existing) return false;
      if (existing.validUntil === null || existing.validUntil === undefined) {
        this.patchEpisodeMeta(id, { validUntil: stamp, invalidatedByEpisodeId });
      }
      return true;
    });
  }

  /** Lists all episodes linked to a given originating turn ID (for selective quarantine & audit). */
  listByTurn(sourceTurnId: string): EpisodeRecord[] {
    const rows = this.store.all<EpisodeRow>(
      `SELECT ${EPISODE_COLUMNS} FROM episodes WHERE source_turn_id = ? ORDER BY id ASC`,
      episodeTurnKey(this.store.getEncryptedStore(), sourceTurnId),
    );
    return rows.map((row) => this.openEpisodeRow(row));
  }

  /**
   * Lists active (non-invalidated, non-outside_tainted) episodic records, newest first. With
   * `ownOnly`, copies of a paired device's episodes are left out (and do not count towards
   * `limit`). With `onUnreadable`, a row that cannot be opened is reported to it and skipped
   * rather than failing the whole list.
   */
  listActive(
    limit = 50,
    options: { ownOnly?: boolean; onUnreadable?: (id: number, error: unknown) => void } = {},
  ): EpisodeRecord[] {
    const safeLimit = Math.max(1, Math.min(500, Math.round(limit)));
    // Whether an episode still stands is sealed in its `meta`: rows come newest first and
    // are opened until enough of them do.
    const active: EpisodeRecord[] = [];
    // A page at a time, so the whole table is not read to find the newest few.
    const page = Math.max(100, safeLimit * 2);
    let before = Number.MAX_SAFE_INTEGER;
    for (;;) {
      const rows = this.store.all<EpisodeRow>(
        `SELECT ${EPISODE_COLUMNS} FROM episodes WHERE id < ? ORDER BY id DESC LIMIT ?`,
        before,
        page,
      );
      for (const row of rows) {
        let episode: EpisodeRecord;
        try {
          const sealed = rowToEpisode(row, this.openEpisodeMeta(row));
          if (sealed.validUntil !== null || sealed.provenanceClass === "outside_tainted") continue;
          if (options.ownOnly && sealed.syncOriginNodeId !== undefined) continue;
          episode = this.hydrateContext(sealed);
        } catch (error) {
          if (!options.onUnreadable) throw error;
          options.onUnreadable(row.id, error);
          continue;
        }
        active.push(episode);
        if (active.length >= safeLimit) return active;
      }
      const last = rows[rows.length - 1];
      if (rows.length < page || !last) return active;
      before = last.id;
    }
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
      const enc = this.store.getEncryptedStore();
      const feedbackId = this.store.run(
        "INSERT INTO episode_feedback (episode_id) VALUES (?)",
        episodeId,
      );
      this.store.run(
        "UPDATE episode_feedback SET meta = ? WHERE id = ?",
        sealMeta(enc, "episode_feedback", [feedbackId], {
          at,
          signal: classified.signal,
          reward: classified.reward,
          delayMs: Math.round(reaction.delayMs),
        }),
        feedbackId,
      );
      const bucketKey = this.bucketKey(episode.contextBucket);
      const existingRow = this.store.one<ThresholdRow>(
        "SELECT context_bucket, meta FROM episode_thresholds WHERE context_bucket = ?",
        bucketKey,
      );
      const existing = existingRow
        ? thresholdsFromMeta(
            episode.contextBucket,
            openMeta(enc, "episode_thresholds", [bucketKey], existingRow.meta),
          )
        : null;
      const prevEma = existing?.emaReward ?? 0;
      const sampleCount = (existing?.sampleCount ?? 0) + 1;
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
        "INSERT OR REPLACE INTO episode_thresholds (context_bucket, meta) VALUES (?, ?)",
        bucketKey,
        sealMeta(enc, "episode_thresholds", [bucketKey], {
          emaReward,
          tauAct,
          tauSpeak,
          sampleCount,
          updatedAt: at,
        }),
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
    const bucketKey = this.bucketKey(contextBucket);
    const row = this.store.one<ThresholdRow>(
      "SELECT context_bucket, meta FROM episode_thresholds WHERE context_bucket = ?",
      bucketKey,
    );
    return thresholdsFromMeta(
      contextBucket,
      row
        ? openMeta(this.store.getEncryptedStore(), "episode_thresholds", [bucketKey], row.meta)
        : {},
    );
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
      `SELECT ${EPISODE_COLUMNS} FROM episodes ORDER BY id DESC LIMIT ?`,
      safeLimit,
    );
    return rows.map((row) => this.openEpisodeRow(row));
  }

  /** Lists calibrated per-context EMA reward thresholds sorted by sample volume. */
  listThresholds(): ContextThresholds[] {
    const enc = this.store.getEncryptedStore();
    // How often a context came up is sealed: the rows are ordered once they are opened.
    const rows = this.store
      .all<ThresholdRow>("SELECT context_bucket, meta FROM episode_thresholds")
      .map((row) => ({
        context_bucket: row.context_bucket,
        learned: thresholdsFromMeta(
          row.context_bucket,
          openMeta(enc, "episode_thresholds", [row.context_bucket], row.meta),
        ),
      }))
      .sort(
        (a, b) =>
          b.learned.sampleCount - a.learned.sampleCount ||
          (a.context_bucket < b.context_bucket ? -1 : a.context_bucket > b.context_bucket ? 1 : 0),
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
      ...row.learned,
      contextBucket: names.get(row.context_bucket) ?? row.context_bucket,
    }));
  }

  /**
   * Keeps a paired device's episode as a new row: `peer_synced`, stamped with that device's
   * node id and key, so only that device can later change or delete it through sync. The
   * caller has checked it (see `MemorySyncBridge`). Returns the row id here.
   */
  recordPeerEpisode(entry: PeerEpisodeFields, origin: { nodeId: string; key: string }): number {
    this.store.ensureM2Tables();
    const ingestedAt = this.now().toISOString();
    const summary = entry.summary.slice(0, 300);
    return this.store.together(() => {
      const id = insertEpisodeRow(this.store, this.store.getEncryptedStore(), {
        at: entry.at,
        kind: entry.kind,
        contextBucket: entry.contextBucket,
        activeApp: entry.activeApp,
        mode: entry.mode,
        summary,
        actionKey: null,
        sourceTurnId: null,
        provenanceClass: "peer_synced",
        validFrom: entry.at,
        ingestedAt,
        syncOrigin: origin,
      });
      if (entry.context) this.saveContextRow(id, entry.context);
      this.indexEpisodeWords(id, entry.at, entry.activeApp, summary, entry.context);
      return id;
    });
  }

  /** See `PeerEpisodeCopyStatus`. */
  peerCopyStatus(id: number, origin: { nodeId: string; key: string }): PeerEpisodeCopyStatus {
    const row = this.store.one<{ id: number; meta: string }>(
      "SELECT id, meta FROM episodes WHERE id = ?",
      id,
    );
    if (!row) return "missing";
    const meta = this.openEpisodeMeta(row);
    if (metaText(meta, "syncOriginNodeId") !== origin.nodeId) return "missing";
    if (metaText(meta, "syncKey") !== origin.key) return "missing";
    return metaText(meta, "provenanceClass") === "peer_synced" ? "copy" : "edited";
  }

  /**
   * Replaces what a paired device's copy says with that device's newer version. Refused (false)
   * unless row `id` is still that device's unedited copy of that episode.
   */
  replacePeerEpisode(
    id: number,
    entry: PeerEpisodeFields,
    origin: { nodeId: string; key: string },
  ): boolean {
    const summary = entry.summary.slice(0, 300);
    const replaced = this.store.together((): boolean => {
      if (this.peerCopyStatus(id, origin) !== "copy") return false;
      this.store.run(
        "UPDATE episodes SET summary = ?, active_app = ?, context_bucket = ? WHERE id = ?",
        this.encodeField(summary, `ep:${id}:summary`),
        this.encodeField(entry.activeApp, SEALED_CONTEXT.episodeApp(id)),
        this.encodeField(entry.contextBucket, SEALED_CONTEXT.episodeBucket(id)),
        id,
      );
      this.patchEpisodeMeta(id, {
        at: entry.at,
        kind: entry.kind,
        mode: entry.mode,
        validFrom: entry.at,
      });
      if (entry.context) this.saveContextRow(id, entry.context);
      else if (this.store.hasTable("episode_contexts")) {
        this.store.run("DELETE FROM episode_contexts WHERE episode_id = ?", id);
      }
      this.indexEpisodeWords(id, entry.at, entry.activeApp, summary, entry.context);
      return true;
    });
    return replaced;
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
    this.timeIndex = null;
    this.store.vacuum();
    return true;
  }
}

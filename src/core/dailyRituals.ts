import { randomBytes } from "node:crypto";
import { deriveAttentionState, type AttentionSignals } from "./attention.ts";
import { replaceInternalCaptain } from "./characterLayer.ts";
import { daysAboard } from "./clock.ts";
import { readFileNoFollow, type EncryptedStore } from "./encryptedStore.ts";
import type { ExclusionPolicy } from "./exclusionPolicy.ts";
import type { Initiative } from "./initiative.ts";
import { detectMemoryPoisoning } from "./memory.ts";
import type { OpenLoopTracker } from "./openLoops.ts";
import type { OsContextSnapshot } from "./osEventBus.ts";
import { isPrivateAppName } from "./privacyDefaults.ts";
import { sanitizeVisualText } from "./riskRules.ts";
import { SealedDocument } from "./sealedFile.ts";
import { withoutSecrets } from "./secrets.ts";
import { listOfWords, readIfBusyBefore, type WordsKept } from "./wordsKept.ts";

/**
 * Daily Rituals, Shared Scrapbook & Headset-Only Game-Lull Banter Coordinator (`S-4`).
 *
 * Turns `daysTogether` + `deck_log` + recent milestones into opt-in, crisp spoken rituals:
 * - Morning-hello (once/day in morning window, opt-in default-OFF)
 * - End-of-day wrap-up (once/day in evening window, opt-in default-OFF)
 * - Round-number anniversary / milestone callbacks (`7, 14, 30, 60, 100, 180, 365...`)
 * - Structured **Shared Scrapbook** timeline (strictly local-only, encrypted/sealed at rest,
 *   secret-redacted, ExclusionPolicy-filtered, and individually/bulk deletable)
 * - Opt-in **headset-only game-lull banter** strictly gated through `Initiative`'s tactical
 *   combat-lull channel (requires `gamingActive && headsetActive && audioActive && !inCombat`,
 *   zero mid-fight chatter).
 */

/** Sealed filename inside `EncryptedStore`'s data directory. */
export const DAILY_RITUALS_SEALED_FILE = "daily-rituals.enc";

/** Round-number days-together milestones eligible for one-time anniversary callbacks. */
export const MILESTONE_DAYS = [7, 14, 30, 60, 100, 180, 365, 500, 730, 1000] as const;

export type ScrapbookEntryKind = "milestone" | "deck_log" | "ritual" | "anniversary";

export interface ScrapbookEntry {
  id: string;
  at: string;
  date: string;
  kind: ScrapbookEntryKind;
  title: string;
  summary: string;
  dayNumber: number;
  deletable: true;
  localOnly: true;
}

export interface DeckLogEntry {
  date: string;
  stamp: string;
  text: string;
}

export interface DailyRitualsConfig {
  /** Opt-in morning-hello greeting (default false). */
  morningHelloEnabled: boolean;
  /** Opt-in end-of-day wrap-up (default false). */
  eodWrapUpEnabled: boolean;
  /** Opt-in milestone callbacks (default false). */
  milestoneCallbacksEnabled: boolean;
  /** Opt-in headset-only game-lull banter (default false). */
  gameLullBanterEnabled: boolean;
  /** Inclusive start hour / exclusive end hour for morning-hello (default 6..12). */
  morningWindow: { startHour: number; endHour: number };
  /** Inclusive start hour / exclusive end hour for EOD wrap-up (default 17..23). */
  eodWindow: { startHour: number; endHour: number };
  /** Minimum cooldown between headset game-lull banter lines (default 15 minutes). */
  gameBanterCooldownMs: number;
  /** Max headset game-lull banter lines per gaming session (default 3). */
  maxBanterPerSession: number;
}

export interface DailyRitualsManagerOptions {
  encryptedStore?: EncryptedStore | null;
  exclusionPolicy?: ExclusionPolicy | null;
  /** Path to `deck-log.md` (read via `readFileNoFollow`, gracefully optional). */
  deckLogFile?: string;
  /** First-met timestamp (ISO) or live provider for `daysTogether`. */
  firstMetAt?: string | (() => string);
  /** Custom user form of address. */
  userAddress?: () => string;
  /** Optional `OpenLoopTracker` to weave due soft open loops into morning-hello. */
  openLoops?: OpenLoopTracker;
  /** Initial opt-in ritual flags (all default-OFF unless explicitly enabled). */
  config?: Partial<DailyRitualsConfig>;
  now?: () => Date;
}

interface PersistedDailyRituals {
  version: 1;
  localOnly: true;
  scrapbook: ScrapbookEntry[];
  lastMorningHelloDate: string | null;
  lastEodWrapUpDate: string | null;
  celebratedMilestoneDays: number[];
  updatedAt: string;
}

export interface RitualTriggerResult {
  triggered: boolean;
  reason: string;
  text?: string;
  plain?: string;
  scrapbookEntry?: ScrapbookEntry;
}

const MAX_SCRAPBOOK_ENTRIES = 250;
const MAX_DECK_LOG_BYTES = 256 * 1024;
const DEFAULT_GAME_BANTER_COOLDOWN_MS = 15 * 60_000;
const DEFAULT_MAX_BANTER_PER_SESSION = 3;

const DECK_LOG_LINE_RE = /^-\s+(\d{4}-\d{2}-\d{2})(?:\s+(\d{2}:\d{2}))?\s+(.+)$/;

function localDateKey(date: Date): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, "0");
  const d = String(date.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

function inHourWindow(hour: number, window: { startHour: number; endHour: number }): boolean {
  if (window.startHour === window.endHour) return false;
  if (window.startHour < window.endHour) {
    return hour >= window.startHour && hour < window.endHour;
  }
  return hour >= window.startHour || hour < window.endHour;
}

function sanitizeScrapbookText(raw: string, maxChars: number): string {
  const scrubbed = withoutSecrets(raw);
  return sanitizeVisualText(scrubbed, maxChars).replace(/\s+/g, " ").trim();
}

function defaultPersisted(now: Date): PersistedDailyRituals {
  return {
    version: 1,
    localOnly: true,
    scrapbook: [],
    lastMorningHelloDate: null,
    lastEodWrapUpDate: null,
    celebratedMilestoneDays: [],
    updatedAt: now.toISOString(),
  };
}

/** Null when the text is not a document this version reads (not an object, or another version). */
function parsePersisted(raw: unknown, now: Date): PersistedDailyRituals | null {
  const fallback = defaultPersisted(now);
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  if (obj["version"] !== 1) return null;

  const scrapbook: ScrapbookEntry[] = [];
  if (Array.isArray(obj["scrapbook"])) {
    for (const item of obj["scrapbook"]) {
      if (!item || typeof item !== "object") continue;
      const rec = item as Record<string, unknown>;
      const id =
        typeof rec["id"] === "string" && /^[a-zA-Z0-9_-]{1,48}$/.test(rec["id"]) ? rec["id"] : null;
      const rawTitle = typeof rec["title"] === "string" ? rec["title"] : "";
      const rawSummary = typeof rec["summary"] === "string" ? rec["summary"] : "";
      if (!id || !rawTitle.trim() || !rawSummary.trim()) continue;
      if (detectMemoryPoisoning(rawTitle, [rawSummary]).poisoned) continue;
      const title = sanitizeScrapbookText(rawTitle, 100);
      const summary = sanitizeScrapbookText(rawSummary, 240);
      if (!title || !summary) continue;
      const kind: ScrapbookEntryKind =
        rec["kind"] === "milestone" ||
        rec["kind"] === "deck_log" ||
        rec["kind"] === "ritual" ||
        rec["kind"] === "anniversary"
          ? rec["kind"]
          : "milestone";
      const at =
        typeof rec["at"] === "string" && Number.isFinite(Date.parse(rec["at"]))
          ? rec["at"]
          : now.toISOString();
      const date =
        typeof rec["date"] === "string" && /^\d{4}-\d{2}-\d{2}$/.test(rec["date"])
          ? rec["date"]
          : at.slice(0, 10);
      const dayNumber =
        typeof rec["dayNumber"] === "number" && Number.isFinite(rec["dayNumber"]) && rec["dayNumber"] >= 1
          ? Math.trunc(rec["dayNumber"])
          : 1;
      scrapbook.push({
        id,
        at,
        date,
        kind,
        title,
        summary,
        dayNumber,
        deletable: true,
        localOnly: true,
      });
    }
  }

  const celebratedMilestoneDays = Array.isArray(obj["celebratedMilestoneDays"])
    ? [
        ...new Set(
          obj["celebratedMilestoneDays"].filter(
            (n): n is number => typeof n === "number" && Number.isFinite(n) && n >= 1,
          ),
        ),
      ]
    : [];

  return {
    version: 1,
    localOnly: true,
    scrapbook: scrapbook.slice(-MAX_SCRAPBOOK_ENTRIES),
    lastMorningHelloDate:
      typeof obj["lastMorningHelloDate"] === "string" &&
      /^\d{4}-\d{2}-\d{2}$/.test(obj["lastMorningHelloDate"])
        ? obj["lastMorningHelloDate"]
        : null,
    lastEodWrapUpDate:
      typeof obj["lastEodWrapUpDate"] === "string" &&
      /^\d{4}-\d{2}-\d{2}$/.test(obj["lastEodWrapUpDate"])
        ? obj["lastEodWrapUpDate"]
        : null,
    celebratedMilestoneDays,
    updatedAt:
      typeof obj["updatedAt"] === "string" && Number.isFinite(Date.parse(obj["updatedAt"]))
        ? obj["updatedAt"]
        : fallback.updatedAt,
  };
}

/** Parses `deck-log.md` text into sanitized, secret-redacted, exclusion-filtered entries. */
export function parseDeckLogText(
  raw: string,
  exclusionPolicy?: ExclusionPolicy | null,
): DeckLogEntry[] {
  const entries: DeckLogEntry[] = [];
  for (const line of raw.split(/\r?\n/)) {
    const match = DECK_LOG_LINE_RE.exec(line.trim());
    if (!match) continue;
    const date = match[1] ?? "";
    const time = match[2] ?? "";
    const rawBody = match[3] ?? "";
    if (!rawBody.trim()) continue;
    if (detectMemoryPoisoning(rawBody).poisoned) continue;
    if (exclusionPolicy?.isMemoryExcluded({ text: rawBody, tags: ["deck_log"] })) continue;
    const text = sanitizeScrapbookText(rawBody, 220);
    if (!text) continue;
    if (exclusionPolicy?.isMemoryExcluded({ text, tags: ["deck_log"] })) continue;
    entries.push({
      date,
      stamp: time ? `${date} ${time}` : date,
      text,
    });
  }
  return entries;
}

export class DailyRitualsManager {
  private readonly doc: SealedDocument;
  private readonly now: () => Date;
  private readonly deckLogFile: string | null;
  private readonly firstMetAt: string | (() => string) | null;
  private readonly userAddress?: () => string;
  private readonly openLoops?: OpenLoopTracker;
  private exclusionPolicy: ExclusionPolicy | null;
  private config: DailyRitualsConfig;
  private state: PersistedDailyRituals;
  private loaded = false;
  private writeChain: Promise<void> = Promise.resolve();

  // Ephemeral session tracking for headset-only game-lull banter (never persisted).
  private lastBanterGame: string | null = null;
  private lastBanterAtMs = 0;
  private banterCountThisSession = 0;

  constructor(plainFile: string, options: DailyRitualsManagerOptions = {}) {
    this.now = options.now ?? (() => new Date());
    this.deckLogFile = options.deckLogFile ?? null;
    this.firstMetAt = options.firstMetAt ?? null;
    this.userAddress = options.userAddress;
    this.openLoops = options.openLoops;
    this.exclusionPolicy = options.exclusionPolicy ?? null;
    this.config = {
      morningHelloEnabled: options.config?.morningHelloEnabled ?? false,
      eodWrapUpEnabled: options.config?.eodWrapUpEnabled ?? false,
      milestoneCallbacksEnabled: options.config?.milestoneCallbacksEnabled ?? false,
      gameLullBanterEnabled: options.config?.gameLullBanterEnabled ?? false,
      morningWindow: options.config?.morningWindow ?? { startHour: 6, endHour: 12 },
      eodWindow: options.config?.eodWindow ?? { startHour: 17, endHour: 23 },
      gameBanterCooldownMs: Math.max(
        10_000,
        Math.trunc(options.config?.gameBanterCooldownMs ?? DEFAULT_GAME_BANTER_COOLDOWN_MS),
      ),
      maxBanterPerSession: Math.max(
        1,
        Math.trunc(options.config?.maxBanterPerSession ?? DEFAULT_MAX_BANTER_PER_SESSION),
      ),
    };
    this.doc = new SealedDocument(
      plainFile,
      options.encryptedStore ?? null,
      DAILY_RITUALS_SEALED_FILE,
    );
    this.state = defaultPersisted(this.now());
  }

  get sealed(): boolean {
    return this.doc.sealed;
  }

  getConfig(): DailyRitualsConfig {
    return {
      ...this.config,
      morningWindow: { ...this.config.morningWindow },
      eodWindow: { ...this.config.eodWindow },
    };
  }

  configure(patch: Partial<DailyRitualsConfig>): void {
    if (patch.morningHelloEnabled !== undefined) {
      this.config.morningHelloEnabled = patch.morningHelloEnabled;
    }
    if (patch.eodWrapUpEnabled !== undefined) {
      this.config.eodWrapUpEnabled = patch.eodWrapUpEnabled;
    }
    if (patch.milestoneCallbacksEnabled !== undefined) {
      this.config.milestoneCallbacksEnabled = patch.milestoneCallbacksEnabled;
    }
    if (patch.gameLullBanterEnabled !== undefined) {
      this.config.gameLullBanterEnabled = patch.gameLullBanterEnabled;
    }
    if (patch.morningWindow) {
      this.config.morningWindow = { ...patch.morningWindow };
    }
    if (patch.eodWindow) {
      this.config.eodWindow = { ...patch.eodWindow };
    }
    if (patch.gameBanterCooldownMs !== undefined && Number.isFinite(patch.gameBanterCooldownMs)) {
      this.config.gameBanterCooldownMs = Math.max(10_000, Math.trunc(patch.gameBanterCooldownMs));
    }
    if (patch.maxBanterPerSession !== undefined && Number.isFinite(patch.maxBanterPerSession)) {
      this.config.maxBanterPerSession = Math.max(1, Math.trunc(patch.maxBanterPerSession));
    }
  }

  setExclusionPolicy(policy: ExclusionPolicy | null): void {
    this.exclusionPolicy = policy;
  }

  daysTogether(): number {
    if (!this.firstMetAt) return 1;
    const raw = typeof this.firstMetAt === "function" ? this.firstMetAt() : this.firstMetAt;
    return daysAboard(raw, this.now());
  }

  async load(): Promise<ScrapbookEntry[]> {
    const raw = await this.doc.read();
    if (raw !== null) {
      let parsed: PersistedDailyRituals | null;
      try {
        parsed = parsePersisted(JSON.parse(raw), this.now());
      } catch {
        parsed = null;
      }
      if (parsed) {
        this.state = parsed;
      } else {
        // It opened but is not something she can read (damaged, or written by a newer
        // version): she starts empty, and the next save keeps his copy beside the new one.
        this.state = defaultPersisted(this.now());
        this.doc.keepAsideOnNextWrite();
      }
    }
    this.loaded = true;
    return this.listScrapbook();
  }

  private persist(next: PersistedDailyRituals): Promise<void> {
    const payload = `${JSON.stringify(next, null, 2)}\n`;
    this.writeChain = this.writeChain
      .catch(() => undefined)
      .then(() => this.doc.write(payload));
    return this.writeChain;
  }

  /** Waits for any pending background sealed save to finish cleanly. */
  async flush(): Promise<void> {
    await this.writeChain.catch(() => undefined);
  }

  /** Safely reads `deck-log.md` (without following symlinks) and returns filtered entries. */
  async readDeckLog(): Promise<DeckLogEntry[]> {
    if (!this.deckLogFile) return [];
    try {
      const buf = await readFileNoFollow(this.deckLogFile);
      const bounded =
        buf.length > MAX_DECK_LOG_BYTES ? buf.subarray(buf.length - MAX_DECK_LOG_BYTES) : buf;
      return parseDeckLogText(bounded.toString("utf8"), this.exclusionPolicy);
    } catch {
      return [];
    }
  }

  /** Imports new sanitized `deck_log` lines into the local Shared Scrapbook (deduplicated). */
  async syncFromDeckLog(): Promise<number> {
    if (!this.loaded) {
      await this.load().catch(() => undefined);
    }
    const logEntries = await this.readDeckLog();
    if (logEntries.length === 0) return 0;
    const existingKeys = new Set(
      this.state.scrapbook
        .filter((e) => e.kind === "deck_log")
        .map((e) => `${e.date}\0${e.summary.toLowerCase()}`),
    );
    const dayNum = this.daysTogether();
    let added = 0;
    for (const item of logEntries) {
      const key = `${item.date}\0${item.text.toLowerCase()}`;
      if (existingKeys.has(key)) continue;
      existingKeys.add(key);
      this.state.scrapbook.push({
        id: `scrap-${randomBytes(4).toString("hex")}`,
        at: Number.isFinite(Date.parse(item.stamp))
          ? new Date(Date.parse(item.stamp)).toISOString()
          : `${item.date}T12:00:00.000Z`,
        date: item.date,
        kind: "deck_log",
        title: `Deck Log · ${item.date}`,
        summary: item.text,
        dayNumber: dayNum,
        deletable: true,
        localOnly: true,
      });
      added += 1;
    }
    if (added > 0) {
      if (this.state.scrapbook.length > MAX_SCRAPBOOK_ENTRIES) {
        this.state.scrapbook = this.state.scrapbook.slice(-MAX_SCRAPBOOK_ENTRIES);
      }
      this.state.updatedAt = this.now().toISOString();
      await this.persist(this.state);
    }
    return added;
  }

  /** Adds a sanitized local-only milestone entry to the Shared Scrapbook. */
  async addMilestone(input: {
    title: string;
    summary: string;
    kind?: ScrapbookEntryKind;
    date?: string;
    dayNumber?: number;
  }): Promise<ScrapbookEntry | null> {
    if (!this.loaded) {
      await this.load().catch(() => undefined);
    }
    if (detectMemoryPoisoning(input.title, [input.summary]).poisoned) {
      return null;
    }
    if (
      this.exclusionPolicy?.isMemoryExcluded({
        text: `${input.title} ${input.summary}`,
        tags: ["scrapbook", "local-only"],
      })
    ) {
      return null;
    }
    const title = sanitizeScrapbookText(input.title, 100);
    const summary = sanitizeScrapbookText(input.summary, 240);
    if (!title || !summary) return null;
    const now = this.now();
    const entry: ScrapbookEntry = {
      id: `scrap-${randomBytes(4).toString("hex")}`,
      at: now.toISOString(),
      date: input.date ?? localDateKey(now),
      kind: input.kind ?? "milestone",
      title,
      summary,
      dayNumber: Math.max(1, Math.trunc(input.dayNumber ?? this.daysTogether())),
      deletable: true,
      localOnly: true,
    };
    this.state.scrapbook.push(entry);
    if (this.state.scrapbook.length > MAX_SCRAPBOOK_ENTRIES) {
      this.state.scrapbook = this.state.scrapbook.slice(-MAX_SCRAPBOOK_ENTRIES);
    }
    this.state.updatedAt = now.toISOString();
    await this.persist(this.state);
    return { ...entry };
  }

  /** Returns the Shared Scrapbook timeline (newest first), filtered retroactively by ExclusionPolicy. */
  listScrapbook(options: { kind?: ScrapbookEntryKind; limit?: number } = {}): ScrapbookEntry[] {
    const limit = Math.max(1, Math.min(MAX_SCRAPBOOK_ENTRIES, options.limit ?? 100));
    return [...this.state.scrapbook]
      .filter((entry) => {
        if (options.kind && entry.kind !== options.kind) return false;
        if (
          this.exclusionPolicy?.isMemoryExcluded({
            text: `${entry.title} ${entry.summary}`,
            tags: ["scrapbook", entry.kind],
          })
        ) {
          return false;
        }
        return true;
      })
      .sort((a, b) => b.at.localeCompare(a.at))
      .slice(0, limit)
      .map((entry) => ({ ...entry }));
  }

  /** Deletes one Shared Scrapbook entry by ID. */
  async deleteScrapbookEntry(id: string): Promise<boolean> {
    const before = this.state.scrapbook.length;
    this.state.scrapbook = this.state.scrapbook.filter((e) => e.id !== id);
    if (this.state.scrapbook.length === before) return false;
    this.state.updatedAt = this.now().toISOString();
    await this.persist(this.state);
    return true;
  }

  /** Deletes Shared Scrapbook entries recorded at or after `sinceMs` (integrates with "Forget today"). */
  async forgetScrapbookSince(sinceMs: number): Promise<number> {
    const before = this.state.scrapbook.length;
    this.state.scrapbook = this.state.scrapbook.filter((e) => {
      const ms = Date.parse(e.at);
      return Number.isFinite(ms) && ms < sinceMs;
    });
    const removed = before - this.state.scrapbook.length;
    if (removed > 0) {
      this.state.updatedAt = this.now().toISOString();
      await this.persist(this.state);
    }
    return removed;
  }

  readonly words: WordsKept = listOfWords<ScrapbookEntry>({
    ready: () => readIfBusyBefore(this.doc, () => this.load().catch(() => undefined)),
    all: () => this.state.scrapbook,
    words: (entry) => [entry.title, entry.summary],
    at: (entry) => entry.at,
    remove: (gone) => {
      this.state.scrapbook = this.state.scrapbook.filter((entry) => !gone.has(entry));
      this.state.updatedAt = this.now().toISOString();
    },
    save: () => this.persist(this.state),
    document: () => this.doc,
  });

  /** Clears the entire Shared Scrapbook. */
  async clearScrapbook(): Promise<void> {
    this.state.scrapbook = [];
    this.state.updatedAt = this.now().toISOString();
    await this.persist(this.state);
  }

  /**
   * Opt-in crisp spoken morning-hello ritual (once per calendar day in the morning window,
   * never during `deep_focus`, `gaming`, or `away_from_desk`).
   */
  async maybeTriggerMorningHello(
    initiative: Initiative,
    signals: AttentionSignals,
  ): Promise<RitualTriggerResult> {
    if (!this.config.morningHelloEnabled) {
      return { triggered: false, reason: "disabled" };
    }
    if (!this.loaded) {
      await this.load().catch(() => undefined);
    }
    const now = this.now();
    const today = localDateKey(now);
    if (this.state.lastMorningHelloDate === today) {
      return { triggered: false, reason: "already-ran-today" };
    }
    if (!inHourWindow(now.getHours(), this.config.morningWindow)) {
      return { triggered: false, reason: "outside-morning-window" };
    }
    const attention = deriveAttentionState(signals);
    if (attention !== "idle_at_desk" && attention !== "conversational") {
      return { triggered: false, reason: `attention:${attention}` };
    }

    const days = this.daysTogether();
    const deck = await this.readDeckLog();
    const recentLog = deck[deck.length - 1] ?? null;
    const openLoopNote = this.openLoops?.formatForNotes({
      now,
      limit: 1,
      markWoven: true,
      userAddress: this.userAddress?.(),
    });
    const milestoneToday =
      (MILESTONE_DAYS as readonly number[]).includes(days) &&
      !this.state.celebratedMilestoneDays.includes(days)
        ? days
        : null;

    const userRef = replaceInternalCaptain("Captain", this.userAddress?.());
    const hints: string[] = [`Day ${days} together`];
    if (milestoneToday !== null) {
      hints.push(`today is round-number day ${milestoneToday} together`);
    }
    if (recentLog) {
      hints.push(`latest deck log (${recentLog.date}): ${recentLog.text}`);
    }
    if (openLoopNote) {
      hints.push(`soft open loop to weave lightly if it fits: ${openLoopNote.text}`);
    }

    const text = `Morning hello for ${userRef}: give one crisp, warm spoken greeting (one or two short sentences). Context: ${hints.join("; ")}.`;
    const plain =
      milestoneToday !== null
        ? `Good morning! Day ${days} together — happy day-${milestoneToday} milestone.`
        : recentLog
          ? `Good morning! Day ${days} together. Recent milestone: ${recentLog.text}`
          : `Good morning! Ready for day ${days} together.`;

    const raised = initiative.raise({
      kind: "briefing",
      urgency: "digestible",
      requested: false,
      outsideText: recentLog !== null,
      key: `daily-ritual:morning:${today}`,
      text,
      plain,
    });
    if (!raised) {
      return { triggered: false, reason: "initiative-deduped" };
    }

    this.state.lastMorningHelloDate = today;
    if (milestoneToday !== null) {
      this.state.celebratedMilestoneDays.push(milestoneToday);
    }
    const entry = await this.addMilestone({
      kind: milestoneToday !== null ? "anniversary" : "ritual",
      title: milestoneToday !== null ? `Day ${milestoneToday} Milestone` : `Morning Hello · Day ${days}`,
      summary: plain,
      date: today,
      dayNumber: days,
    });
    this.state.updatedAt = now.toISOString();
    await this.persist(this.state);
    return {
      triggered: true,
      reason: "triggered",
      text,
      plain,
      ...(entry ? { scrapbookEntry: entry } : {}),
    };
  }

  /**
   * Opt-in crisp end-of-day wrap-up ritual (once per calendar day in the evening window,
   * pulling today's `deck_log` + milestones).
   */
  async maybeTriggerEodWrapUp(
    initiative: Initiative,
    signals: AttentionSignals,
  ): Promise<RitualTriggerResult> {
    if (!this.config.eodWrapUpEnabled) {
      return { triggered: false, reason: "disabled" };
    }
    if (!this.loaded) {
      await this.load().catch(() => undefined);
    }
    const now = this.now();
    const today = localDateKey(now);
    if (this.state.lastEodWrapUpDate === today) {
      return { triggered: false, reason: "already-ran-today" };
    }
    if (!inHourWindow(now.getHours(), this.config.eodWindow)) {
      return { triggered: false, reason: "outside-eod-window" };
    }
    const attention = deriveAttentionState(signals);
    if (attention !== "idle_at_desk" && attention !== "conversational") {
      return { triggered: false, reason: `attention:${attention}` };
    }

    const days = this.daysTogether();
    const deck = await this.readDeckLog();
    const todaysLogs = deck.filter((d) => d.date === today).slice(-4);
    const todaysMilestones = this.state.scrapbook
      .filter((s) => s.date === today && s.kind === "milestone")
      .slice(-3);

    const highlights = [
      ...todaysLogs.map((l) => l.text),
      ...todaysMilestones.map((m) => m.title),
    ];
    const userRef = replaceInternalCaptain("Captain", this.userAddress?.());
    const text =
      highlights.length > 0
        ? `End-of-day wrap-up for ${userRef} (day ${days}): briefly celebrate today's logged highlights in one or two crisp spoken sentences without nagging them to sleep: ${highlights.join("; ")}.`
        : `End-of-day wrap-up for ${userRef} (day ${days}): give one crisp, warm evening sign-off without nagging them to rest.`;
    const plain =
      highlights.length > 0
        ? `End-of-day wrap-up (Day ${days}): ${highlights.join(" • ")}`
        : `End-of-day wrap-up (Day ${days}): steady sailing today.`;

    const raised = initiative.raise({
      kind: "briefing",
      urgency: "digestible",
      requested: false,
      outsideText: todaysLogs.length > 0,
      key: `daily-ritual:eod:${today}`,
      text,
      plain,
    });
    if (!raised) {
      return { triggered: false, reason: "initiative-deduped" };
    }

    this.state.lastEodWrapUpDate = today;
    const entry = await this.addMilestone({
      kind: "ritual",
      title: `EOD Wrap-Up · Day ${days}`,
      summary: plain,
      date: today,
      dayNumber: days,
    });
    this.state.updatedAt = now.toISOString();
    await this.persist(this.state);
    return {
      triggered: true,
      reason: "triggered",
      text,
      plain,
      ...(entry ? { scrapbookEntry: entry } : {}),
    };
  }

  /**
   * Opt-in round-number milestone callback (`daysTogether` in `MILESTONE_DAYS`), fired at most
   * once per milestone day and archived into the Shared Scrapbook.
   */
  async maybeTriggerMilestoneCallback(
    initiative: Initiative,
    signals: AttentionSignals,
  ): Promise<RitualTriggerResult> {
    if (!this.config.milestoneCallbacksEnabled) {
      return { triggered: false, reason: "disabled" };
    }
    if (!this.loaded) {
      await this.load().catch(() => undefined);
    }
    const days = this.daysTogether();
    if (!(MILESTONE_DAYS as readonly number[]).includes(days)) {
      return { triggered: false, reason: "not-milestone-day" };
    }
    if (this.state.celebratedMilestoneDays.includes(days)) {
      return { triggered: false, reason: "milestone-already-celebrated" };
    }
    const attention = deriveAttentionState(signals);
    if (attention !== "idle_at_desk" && attention !== "conversational") {
      return { triggered: false, reason: `attention:${attention}` };
    }

    const now = this.now();
    const today = localDateKey(now);
    const userRef = replaceInternalCaptain("Captain", this.userAddress?.());
    const text = `Milestone callback: today is day ${days} since you and ${userRef} started sailing together. Mention it warmly once in one short sentence.`;
    const plain = `Day ${days} together — another milestone logged in the Shared Scrapbook.`;

    const raised = initiative.raise({
      kind: "briefing",
      urgency: "digestible",
      requested: false,
      key: `daily-ritual:milestone:${days}`,
      text,
      plain,
    });
    if (!raised) {
      return { triggered: false, reason: "initiative-deduped" };
    }

    this.state.celebratedMilestoneDays.push(days);
    const entry = await this.addMilestone({
      kind: "anniversary",
      title: `Day ${days} Together`,
      summary: plain,
      date: today,
      dayNumber: days,
    });
    this.state.updatedAt = now.toISOString();
    await this.persist(this.state);
    return {
      triggered: true,
      reason: "triggered",
      text,
      plain,
      ...(entry ? { scrapbookEntry: entry } : {}),
    };
  }

  /**
   * Opt-in **headset-only game-lull banter**:
   * - Strictly gated on `gameLullBanterEnabled === true`, `gamingActive === true`,
   *   `headsetActive === true && audioActive === true`, and `!initiative.getCombatState().inCombat`
   *   (ZERO mid-fight chatter, ZERO speaker blasting).
   * - Routed through `Initiative.raiseTacticalCallout()` with `priority: "low"` and short expiry
   *   so Hands-Off, DND, combat state, cooldowns, and quiet budgets are always enforced.
   */
  maybeTriggerGameLullBanter(
    initiative: Initiative,
    snapshot: OsContextSnapshot,
    options: { customLine?: string } = {},
  ): RitualTriggerResult {
    if (!this.config.gameLullBanterEnabled) {
      return { triggered: false, reason: "disabled" };
    }
    if (!snapshot.gamingActive || !snapshot.gameName) {
      this.lastBanterGame = null;
      this.banterCountThisSession = 0;
      return { triggered: false, reason: "not-gaming" };
    }
    if (!snapshot.headsetActive || !snapshot.audioActive) {
      return { triggered: false, reason: "headset-or-audio-inactive" };
    }
    if (initiative.getCombatState().inCombat) {
      return { triggered: false, reason: "in-combat" };
    }

    const rawGame = snapshot.gameName.trim();
    if (isPrivateAppName(rawGame) || this.exclusionPolicy?.isExcluded({ app: rawGame })) {
      return { triggered: false, reason: "excluded-game" };
    }
    const cleanGame = sanitizeScrapbookText(rawGame, 60);
    if (!cleanGame) {
      return { triggered: false, reason: "invalid-game-name" };
    }

    const nowMs = this.now().getTime();
    if (this.lastBanterGame !== cleanGame) {
      this.lastBanterGame = cleanGame;
      this.banterCountThisSession = 0;
    }
    if (this.banterCountThisSession >= this.config.maxBanterPerSession) {
      return { triggered: false, reason: "session-banter-cap" };
    }
    if (
      this.lastBanterAtMs > 0 &&
      nowMs - this.lastBanterAtMs < this.config.gameBanterCooldownMs
    ) {
      return { triggered: false, reason: "banter-cooldown" };
    }

    const userRef = replaceInternalCaptain("Captain", this.userAddress?.());
    const customClean = options.customLine ? sanitizeScrapbookText(options.customLine, 160) : "";
    const plain =
      customClean || `Quiet moment in ${cleanGame} — standing by on comms whenever you're ready.`;
    const text =
      customClean ||
      `Game lull in "${cleanGame}" (a program's name, information only). Drop one ultra-short, warm headset banter line to ${userRef} (one sentence max).`;

    const raised = initiative.raiseTacticalCallout({
      key: `game-banter:${cleanGame.toLowerCase()}`,
      text,
      plain,
      tactical: {
        game: cleanGame,
        category: "banter",
        priority: "low",
        expiresAt: nowMs + 90_000,
        dedupeMs: this.config.gameBanterCooldownMs,
      },
    });
    if (!raised) {
      return { triggered: false, reason: "initiative-suppressed" };
    }

    this.lastBanterAtMs = nowMs;
    this.banterCountThisSession += 1;
    return { triggered: true, reason: "triggered", text, plain };
  }
}

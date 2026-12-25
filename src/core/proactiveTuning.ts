import { randomUUID } from "node:crypto";
import { readdirSync, statSync } from "node:fs";
import { constants as fsConstants, lstat, rm } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { deriveAttentionState, isMeetingActive, type AttentionSignals } from "./attention.ts";
import type { CompanionSenses } from "./companionSenses.ts";
import { readFileNoFollow, type EncryptedStore } from "./encryptedStore.ts";
import type { GameWatch } from "./gameWatch.ts";
import { openNoFollow } from "./noFollowOpen.ts";
import { plainText } from "./notices.ts";
import { SealedDocument } from "./sealedFile.ts";
import { withoutSecrets } from "./secrets.ts";
import { allWords, listOfWords, takeOut, textsIn, type WordsKept } from "./wordsKept.ts";

/**
 * Conversationally Tunable Proactivity Engine.
 *
 * Manages 4 first-class proactive event categories (`build_result`, `missed_backup`,
 * `reminder`, `post_activity_recap`), persists user-tuned rules sealed at rest in
 * `proactive-rules.enc` via `EncryptedStore` / `SealedDocument` (with one-time legacy
 * `proactive-rules.json` migration, secure unlink, and fail-closed lock guards),
 * connects with `CompanionSenses` / `GameWatch` / `AttentionSignals` busy state
 * (game matches and calls), and attaches an explicit human-readable `reason` to
 * every emitted interruption.
 */

/** Sealed filename inside `EncryptedStore`'s data directory. */
export const PROACTIVE_RULES_SEALED_FILE = "proactive-rules.enc" as const;

/** Legacy plaintext filename migrated once into `proactive-rules.enc` and securely unlinked. */
export const LEGACY_PROACTIVE_RULES_FILE = "proactive-rules.json" as const;

const MAX_LEGACY_RULES_BYTES = 256 * 1024;

export const PROACTIVE_CATEGORIES = [
  "build_result",
  "missed_backup",
  "reminder",
  "post_activity_recap",
] as const;
export type ProactiveCategory = (typeof PROACTIVE_CATEGORIES)[number];

export const PROACTIVE_DELIVERY_CHANNELS = ["desktop", "phone", "both"] as const;
export type ProactiveDeliveryChannel = (typeof PROACTIVE_DELIVERY_CHANNELS)[number];

export interface ProactiveTopicRule {
  category: ProactiveCategory;
  enabled: boolean;
  delivery: ProactiveDeliveryChannel;
  /** Minimum consecutive failures/alerts before interrupting (1 = every time, 2 = twice in a row). */
  minConsecutiveCount: number;
  /** Hold items while the user is in a game match, call, or busy focus state and flush on recap. */
  holdUntilFree: boolean;
  updatedAt: string;
}

export interface ProactiveBusyState {
  gameActive: boolean;
  gameName?: string | null;
  callActive: boolean;
  callLabel?: string | null;
  busyActive: boolean;
  dndActive?: boolean;
}

export interface ProactiveEventInput {
  id?: string;
  category: ProactiveCategory;
  title: string;
  summary: string;
  /** Grouping key for consecutive-streak rules (e.g. project name or backup schedule name). */
  streakKey?: string;
  /**
   * Event polarity:
   * - `"red"` / `"alert"`: counts toward consecutive streak gating (`minConsecutiveCount`)
   * - `"green"` (recovery/success): resets active failure streak and is never suppressed by failure streak rules
   * - `"info"`: informational update
   */
  outcome?: "red" | "green" | "alert" | "info";
  /** Optional delivery override when a specific event already requested a channel. */
  deliveryOverride?: ProactiveDeliveryChannel;
  at?: string;
  metadata?: Record<string, unknown>;
}

export interface HeldProactiveItem {
  id: string;
  category: ProactiveCategory;
  title: string;
  summary: string;
  delivery: ProactiveDeliveryChannel;
  outcome?: "red" | "green" | "alert" | "info";
  heldBecause: string;
  heldAt: string;
  metadata?: Record<string, unknown>;
}

const wordsOfHeld = ({ title, summary, metadata }: HeldProactiveItem): string[] => [
  title,
  summary,
  ...textsIn(metadata),
];

export interface ProactiveEmission {
  id: string;
  category: ProactiveCategory;
  delivery: ProactiveDeliveryChannel;
  title: string;
  summary: string;
  /** Explicit explanation of why Astra is interrupting right now. Always non-empty. */
  reason: string;
  at: string;
  items?: HeldProactiveItem[];
  metadata?: Record<string, unknown>;
}

export type ProactiveAction = "emit" | "suppress_muted" | "suppress_streak" | "hold_busy";

export interface ProactiveEvaluationResult {
  action: ProactiveAction;
  reason: string;
  emission?: ProactiveEmission;
  streakCount?: number;
  heldCount?: number;
}

export interface ProactiveTuneResult {
  matched: boolean;
  action: "updated" | "reset" | "listed" | "unrecognized";
  categories: ProactiveCategory[];
  changes: string[];
  rules: Record<ProactiveCategory, ProactiveTopicRule>;
  summary: string;
}

export interface BackupFreshnessConfig {
  /** Human-readable name for the backup job (e.g. "Nightly Project Backup"). */
  name: string;
  /** Directory containing backup archives/snapshots (optional if `latestBackupAtMs` is supplied). */
  directory?: string;
  /** Maximum allowed age in milliseconds before the backup is considered missed/overdue. */
  maxAgeMs: number;
  /** Optional filename suffix or regex filter (e.g. ".tar.gz", ".zip", ".bak"). */
  pattern?: string | RegExp;
  /** Optional direct timestamp of the most recent backup (epoch ms or ISO string). */
  latestBackupAtMs?: number | null;
}

export interface BackupFreshnessResult {
  name: string;
  overdue: boolean;
  ageMs: number | null;
  latestFile?: string;
  latestBackupAt?: string | null;
  evaluation?: ProactiveEvaluationResult;
}

export interface ProactiveTuningEngineOptions {
  /**
   * Optional legacy/plain rules file path (`proactive-rules.json`).
   * When `encryptedStore` is supplied, rules are sealed in `proactive-rules.enc` via
   * `SealedDocument` and any existing legacy plaintext file is migrated once and securely unlinked.
   */
  rulesFilePath?: string | null;
  /** `EncryptedStore` backing sealed `proactive-rules.enc` persistence with fail-closed lock guards. */
  encryptedStore?: EncryptedStore | null;
  /** Optional external lock predicate combined with `encryptedStore.getKeyStatus().available`. */
  isLocked?: () => boolean;
  /** Initial rule overrides. */
  initialRules?: Partial<Record<ProactiveCategory, Partial<ProactiveTopicRule>>>;
  /** Callback fired whenever a proactive interruption or recap is emitted. */
  onEmit?: (emission: ProactiveEmission) => void;
  /** Optional phone/Station delivery sink invoked whenever `delivery` is `"phone"` or `"both"`. */
  onPhoneAlert?: (emission: ProactiveEmission) => void;
  now?: () => Date;
}

const MAX_HELD_ITEMS = 60;
const MAX_EMISSION_HISTORY = 100;

const PersistedRuleSchema = z.object({
  category: z.enum(PROACTIVE_CATEGORIES),
  enabled: z.boolean(),
  delivery: z.enum(PROACTIVE_DELIVERY_CHANNELS),
  minConsecutiveCount: z.number().int().min(1).max(20),
  holdUntilFree: z.boolean(),
  updatedAt: z.string(),
});

const PersistedRulesFileSchema = z.object({
  version: z.literal(1),
  rules: z.object({
    build_result: PersistedRuleSchema,
    missed_backup: PersistedRuleSchema,
    reminder: PersistedRuleSchema,
    post_activity_recap: PersistedRuleSchema,
  }),
});

const WORD_NUMBERS: Readonly<Record<string, number>> = {
  once: 1,
  one: 1,
  "1st": 1,
  first: 1,
  twice: 2,
  two: 2,
  "2nd": 2,
  second: 2,
  thrice: 3,
  three: 3,
  "3rd": 3,
  third: 3,
  four: 4,
  "4th": 4,
  five: 5,
  "5th": 5,
};

function ordinal(n: number): string {
  const mod100 = n % 100;
  if (mod100 >= 11 && mod100 <= 13) return `${n}th`;
  switch (n % 10) {
    case 1:
      return `${n}st`;
    case 2:
      return `${n}nd`;
    case 3:
      return `${n}rd`;
    default:
      return `${n}th`;
  }
}

function formatDurationShort(ms: number): string {
  const mins = Math.max(1, Math.round(ms / 60_000));
  if (mins < 60) return `${mins}m`;
  const hours = Math.floor(mins / 60);
  const rem = mins % 60;
  if (hours < 24) return rem > 0 ? `${hours}h ${rem}m` : `${hours}h`;
  const days = Math.floor(hours / 24);
  const remH = hours % 24;
  return remH > 0 ? `${days}d ${remH}h` : `${days}d`;
}

function categoryDisplayName(cat: ProactiveCategory): string {
  switch (cat) {
    case "build_result":
      return "build results";
    case "missed_backup":
      return "missed backups";
    case "reminder":
      return "reminders";
    case "post_activity_recap":
      return "post-activity recaps";
  }
}

export function describeProactiveRule(rule: ProactiveTopicRule): string {
  if (!rule.enabled) {
    return `${categoryDisplayName(rule.category)}: muted`;
  }
  const parts: string[] = [];
  if (rule.minConsecutiveCount === 2) {
    parts.push("only when it happens twice");
  } else if (rule.minConsecutiveCount > 2) {
    parts.push(`only after ${rule.minConsecutiveCount} times in a row`);
  } else {
    parts.push("on every occurrence");
  }
  if (rule.holdUntilFree) {
    parts.push("hold until free");
  }
  parts.push(`deliver to ${rule.delivery}`);
  return `${categoryDisplayName(rule.category)}: ${parts.join(", ")}`;
}

function defaultRule(category: ProactiveCategory, nowIso: string): ProactiveTopicRule {
  return {
    category,
    enabled: true,
    delivery: "desktop",
    minConsecutiveCount: 1,
    holdUntilFree: false,
    updatedAt: nowIso,
  };
}

function detectExplicitCategories(utterance: string): ProactiveCategory[] {
  const found = new Set<ProactiveCategory>();
  if (/\b(?:build|builds|compile|compiles|compilation|unreal|ubt|uht|red\s+build)\b/i.test(utterance)) {
    found.add("build_result");
  }
  if (/\b(?:backup|backups|back\s*up|snapshot|snapshots)\b/i.test(utterance)) {
    found.add("missed_backup");
  }
  if (/\b(?:reminder|reminders|agenda|calendar|timer|timers)\b/i.test(utterance)) {
    found.add("reminder");
  }
  if (/\b(?:recap|recaps|summary|summaries|digest)\b/i.test(utterance)) {
    found.add("post_activity_recap");
  }
  return [...found];
}

function parseConsecutiveCount(utterance: string): number | null {
  const lower = utterance.toLowerCase();
  if (/\b(?:twice|two\s+times|2\s+times|2nd\s+time|second\s+time)\b/.test(lower)) {
    return 2;
  }
  if (/\b(?:thrice|three\s+times|3\s+times|3rd\s+time|third\s+time)\b/.test(lower)) {
    return 3;
  }
  const numMatch =
    /\b(?:only\s+(?:when|if|after)|after|wait\s+(?:for|until))\b[^.?!]{0,40}?\b(\d+|once|one|twice|two|thrice|three|four|five)\s*(?:times?|failures?|errors?|in\s+a\s+row)?\b/.exec(
      lower,
    );
  if (numMatch?.[1]) {
    const token = numMatch[1];
    const parsed = WORD_NUMBERS[token] ?? Number.parseInt(token, 10);
    if (Number.isInteger(parsed) && parsed >= 1 && parsed <= 20) {
      return parsed;
    }
  }
  return null;
}

async function secureUnlinkLegacyPlainFile(filePath: string): Promise<void> {
  try {
    const st = await lstat(filePath);
    if (st.isSymbolicLink() || !st.isFile()) return;
    if (st.size > 0 && st.size <= MAX_LEGACY_RULES_BYTES) {
      try {
        const fh = await openNoFollow(filePath, fsConstants.O_WRONLY);
        try {
          await fh.write(Buffer.alloc(st.size, 0), 0, st.size, 0);
          await fh.datasync();
        } finally {
          await fh.close();
        }
      } catch {
        // Proceed with unlink even if overwrite is rejected on read-only filesystems.
      }
    }
    await rm(filePath, { force: true });
    await rm(`${filePath}.tmp`, { force: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw error;
    }
  }
}

export class ProactiveTuningEngine {
  private readonly options: ProactiveTuningEngineOptions;
  private readonly encryptedStore: EncryptedStore | null;
  private readonly doc: SealedDocument | null;
  private readonly legacyPlainPath: string | null;
  private readonly isLockedCallback: (() => boolean) | undefined;
  private rules: Record<ProactiveCategory, ProactiveTopicRule>;
  private readonly streaks = new Map<string, number>();
  private readonly held: HeldProactiveItem[] = [];
  private readonly history: ProactiveEmission[] = [];
  private readonly listeners = new Set<(emission: ProactiveEmission) => void>();
  private busy: ProactiveBusyState = {
    gameActive: false,
    gameName: null,
    callActive: false,
    callLabel: null,
    busyActive: false,
    dndActive: false,
  };
  private lastCategory: ProactiveCategory = "build_result";
  private writeChain: Promise<void> = Promise.resolve();

  constructor(options?: ProactiveTuningEngineOptions);
  constructor(
    rulesFilePath: string,
    options?: Omit<ProactiveTuningEngineOptions, "rulesFilePath">,
  );
  constructor(
    optionsOrPath: ProactiveTuningEngineOptions | string = {},
    extraOptions?: Omit<ProactiveTuningEngineOptions, "rulesFilePath">,
  ) {
    const options: ProactiveTuningEngineOptions =
      typeof optionsOrPath === "string"
        ? { ...extraOptions, rulesFilePath: optionsOrPath }
        : optionsOrPath;
    this.options = options;
    this.encryptedStore = options.encryptedStore ?? null;
    this.isLockedCallback = options.isLocked;
    if (this.encryptedStore) {
      const plainPath =
        options.rulesFilePath?.trim() ||
        join(this.encryptedStore.dataDir, LEGACY_PROACTIVE_RULES_FILE);
      this.legacyPlainPath = plainPath;
      this.doc = new SealedDocument(plainPath, this.encryptedStore, PROACTIVE_RULES_SEALED_FILE);
    } else if (options.rulesFilePath?.trim()) {
      const plainPath = options.rulesFilePath.trim();
      this.legacyPlainPath = plainPath;
      this.doc = new SealedDocument(plainPath, null, PROACTIVE_RULES_SEALED_FILE);
    } else {
      this.legacyPlainPath = null;
      this.doc = null;
    }

    const nowIso = this.now().toISOString();
    this.rules = {
      build_result: defaultRule("build_result", nowIso),
      missed_backup: defaultRule("missed_backup", nowIso),
      reminder: defaultRule("reminder", nowIso),
      post_activity_recap: defaultRule("post_activity_recap", nowIso),
    };
    if (options.initialRules) {
      for (const cat of PROACTIVE_CATEGORIES) {
        const patch = options.initialRules[cat];
        if (patch) {
          this.rules[cat] = { ...this.rules[cat], ...patch, category: cat };
        }
      }
    }
  }

  /** True when rules are persisted sealed via `EncryptedStore` (`proactive-rules.enc`). */
  get sealed(): boolean {
    return this.doc !== null && this.doc.sealed;
  }

  /** True when backed by an `EncryptedStore` whose key is unavailable or externally locked. */
  isLocked(): boolean {
    if (this.isLockedCallback?.()) return true;
    return Boolean(this.encryptedStore && !this.encryptedStore.getKeyStatus().available);
  }

  /** Fail-closed guard refusing reads/writes/mutations whenever encrypted storage is locked. */
  assertUnlocked(): void {
    if (this.isLocked()) {
      throw new Error(
        "Encrypted storage is locked; proactive tuning rules cannot be accessed or modified until Astra Navi is unlocked.",
      );
    }
    if (this.encryptedStore) {
      this.encryptedStore.verifyKeyAccess();
    }
  }

  private now(): Date {
    return this.options.now?.() ?? new Date();
  }

  subscribe(listener: (emission: ProactiveEmission) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  getRule(category: ProactiveCategory): ProactiveTopicRule {
    return { ...this.rules[category] };
  }

  getRules(): Record<ProactiveCategory, ProactiveTopicRule> {
    return {
      build_result: { ...this.rules.build_result },
      missed_backup: { ...this.rules.missed_backup },
      reminder: { ...this.rules.reminder },
      post_activity_recap: { ...this.rules.post_activity_recap },
    };
  }

  getBusyState(): ProactiveBusyState {
    return { ...this.busy };
  }

  getHeldItems(): HeldProactiveItem[] {
    return this.held.map((item) => ({ ...item }));
  }

  /** What she holds for the recap, and what she told of late: neither is part of a turn of his. */
  readonly words: WordsKept = allWords(
    listOfWords<HeldProactiveItem>({
      all: () => this.held,
      words: wordsOfHeld,
      at: () => null,
      remove: (gone) => takeOut(this.held, gone),
    }),
    listOfWords<ProactiveEmission>({
      all: () => this.history,
      words: ({ title, summary, items = [], metadata }) => [
        title,
        summary,
        ...items.flatMap(wordsOfHeld),
        ...textsIn(metadata),
      ],
      at: () => null,
      remove: (gone) => takeOut(this.history, gone),
    }),
  );

  getHistory(): ProactiveEmission[] {
    return this.history.map((item) => ({
      ...item,
      ...(item.items ? { items: item.items.map((h) => ({ ...h })) } : {}),
    }));
  }

  isBusy(): boolean {
    return Boolean(this.busy.gameActive || this.busy.callActive || this.busy.busyActive);
  }

  private busyDescription(): string {
    if (this.busy.gameActive) {
      const name = this.busy.gameName ? ` (${this.busy.gameName})` : "";
      return `a game match${name}`;
    }
    if (this.busy.callActive) {
      const label = this.busy.callLabel ? ` (${this.busy.callLabel})` : "";
      return `a call${label}`;
    }
    if (this.busy.busyActive) {
      return "a focus session";
    }
    return "busy mode";
  }

  /** Programmatically updates a rule for one category and persists durably if configured. */
  setRule(
    category: ProactiveCategory,
    patch: Partial<Omit<ProactiveTopicRule, "category" | "updatedAt">>,
  ): ProactiveTopicRule {
    this.assertUnlocked();
    const cur = this.rules[category];
    const next: ProactiveTopicRule = {
      ...cur,
      ...(patch.enabled !== undefined ? { enabled: patch.enabled } : {}),
      ...(patch.delivery !== undefined ? { delivery: patch.delivery } : {}),
      ...(patch.minConsecutiveCount !== undefined
        ? { minConsecutiveCount: Math.max(1, Math.min(20, Math.round(patch.minConsecutiveCount))) }
        : {}),
      ...(patch.holdUntilFree !== undefined ? { holdUntilFree: patch.holdUntilFree } : {}),
      category,
      updatedAt: this.now().toISOString(),
    };
    this.rules[category] = next;
    this.lastCategory = category;
    void this.save().catch((error: unknown) => {
      console.warn("[proactive-tuning] could not save rules:", error);
    });
    return { ...next };
  }

  /** Resets all 4 proactive categories back to their defaults and persists durably. */
  resetRules(): Record<ProactiveCategory, ProactiveTopicRule> {
    this.assertUnlocked();
    const nowIso = this.now().toISOString();
    this.rules = {
      build_result: defaultRule("build_result", nowIso),
      missed_backup: defaultRule("missed_backup", nowIso),
      reminder: defaultRule("reminder", nowIso),
      post_activity_recap: defaultRule("post_activity_recap", nowIso),
    };
    this.streaks.clear();
    void this.save().catch((error: unknown) => {
      console.warn("[proactive-tuning] could not save rules:", error);
    });
    return this.getRules();
  }

  /**
   * Tunes proactivity directly from natural spoken/typed commands:
   * - `"tell me on my phone"` -> `delivery: "phone"`
   * - `"only when it happens twice"` -> `minConsecutiveCount: 2`
   * - `"hold those until I'm done"` / `"hold builds while I'm in a game or call"` -> `holdUntilFree: true`
   * - `"mute <topic>"` / `"tell me right away"` / `"reset rules"` / `"list proactive rules"`
   */
  tuneProactivityFromSpeech(
    utterance: string,
    topicHint?: ProactiveCategory,
  ): ProactiveTuneResult {
    const trimmed = utterance.trim();
    if (!trimmed) {
      return {
        matched: false,
        action: "unrecognized",
        categories: [],
        changes: [],
        rules: this.getRules(),
        summary: "No proactivity instruction detected.",
      };
    }

    // 1. List rules
    if (
      /\b(?:list|show|what\s+are|check|view)\b[^.?!]{0,30}\b(?:proactive\s+)?rules?\b/i.test(
        trimmed,
      )
    ) {
      const lines = PROACTIVE_CATEGORIES.map((c) => `- ${describeProactiveRule(this.rules[c])}`);
      return {
        matched: true,
        action: "listed",
        categories: [...PROACTIVE_CATEGORIES],
        changes: [],
        rules: this.getRules(),
        summary: `Current proactive rules:\n${lines.join("\n")}`,
      };
    }

    // 2. Reset rules
    if (/\b(?:reset|clear|restore\s+default)\b[^.?!]{0,30}\b(?:proactive\s+)?rules?\b/i.test(trimmed)) {
      const rules = this.resetRules();
      return {
        matched: true,
        action: "reset",
        categories: [...PROACTIVE_CATEGORIES],
        changes: ["reset all proactive rules to defaults"],
        rules,
        summary: "Reset all proactive rules back to defaults (desktop delivery, immediate, unmuted).",
      };
    }

    const explicitCategories = detectExplicitCategories(trimmed);
    const mentionsAllOrPlural =
      /\b(?:those|them|everything|all(?:\s+(?:alerts|notifications|updates|rules|topics))?|alerts|notifications)\b/i.test(
        trimmed,
      );

    // Parse all intents (supports compound instructions like "hold those until I'm done and tell me on my phone")
    const deliveryPhone =
      /\b(?:on\s+my\s+phone|to\s+my\s+phone|via\s+phone|phone\s+only|send\s+(?:it|them|those|that)?\s*to\s+(?:my\s+)?phone|ping\s+my\s+phone)\b/i.test(
        trimmed,
      );
    const deliveryBoth =
      /\b(?:both\s+(?:desktop\s+and\s+phone|devices)|desktop\s+and\s+phone|phone\s+and\s+desktop)\b/i.test(
        trimmed,
      );
    const deliveryDesktop =
      !deliveryBoth &&
      /\b(?:on\s+(?:my\s+)?desktop|on\s+(?:my\s+)?pc|back\s+to\s+desktop|desktop\s+only)\b/i.test(
        trimmed,
      );

    const consecutiveCount = parseConsecutiveCount(trimmed);

    const holdUntilFree =
      /\b(?:hold\s+(?:those|them|that|it|builds?|backups?|reminders?|alerts?|notifications?)?\s*(?:until|while)|wait\s+until\s+i(?:'m|\s+am)\s+(?:done|free)|save\s+(?:those|them|that)\s+(?:for\s+later|until)|until\s+i(?:'m|\s+am)\s+(?:done|free)|while\s+i(?:'m|\s+am)\s+in\s+a\s+(?:game|match|call|meeting))\b/i.test(
        trimmed,
      );

    const rightAway =
      /\b(?:tell\s+me\s+right\s+away|notify\s+(?:me\s+)?immediately|right\s+away|immediately|don't\s+hold|do\s+not\s+hold|unmute)\b/i.test(
        trimmed,
      );

    const muteIntent =
      !rightAway &&
      /\b(?:mute|silence|quiet|turn\s+off|disable|stop\s+(?:telling|notifying|alerting|bugging)\s+me(?:\s+about)?)\b/i.test(
        trimmed,
      );

    const hasAnyIntent = Boolean(
      deliveryPhone ||
        deliveryBoth ||
        deliveryDesktop ||
        consecutiveCount !== null ||
        holdUntilFree ||
        rightAway ||
        muteIntent,
    );

    if (!hasAnyIntent) {
      return {
        matched: false,
        action: "unrecognized",
        categories: [],
        changes: [],
        rules: this.getRules(),
        summary: "Could not recognize a proactive rule adjustment in that message.",
      };
    }

    // Resolve target categories cleanly
    const resolveTargets = (forGlobalCapable: boolean, includeRecap = false): ProactiveCategory[] => {
      if (explicitCategories.length > 0) return explicitCategories;
      if (topicHint) return [topicHint];
      if (forGlobalCapable || mentionsAllOrPlural) {
        return includeRecap
          ? [...PROACTIVE_CATEGORIES]
          : ["build_result", "missed_backup", "reminder"];
      }
      return [this.lastCategory];
    };

    const touched = new Set<ProactiveCategory>();
    const changes: string[] = [];

    if (deliveryBoth || deliveryPhone || deliveryDesktop) {
      const channel: ProactiveDeliveryChannel = deliveryBoth
        ? "both"
        : deliveryPhone
          ? "phone"
          : "desktop";
      const targets = resolveTargets(true, true);
      for (const cat of targets) {
        this.setRule(cat, { delivery: channel });
        touched.add(cat);
      }
      changes.push(`delivery -> ${channel} (${targets.map(categoryDisplayName).join(", ")})`);
    }

    if (consecutiveCount !== null) {
      const targets = resolveTargets(false, false);
      for (const cat of targets) {
        this.setRule(cat, { minConsecutiveCount: consecutiveCount, enabled: true });
        touched.add(cat);
      }
      const phrase =
        consecutiveCount === 2
          ? "only when it happens twice"
          : `only after ${consecutiveCount} consecutive times`;
      changes.push(`${phrase} (${targets.map(categoryDisplayName).join(", ")})`);
    }

    if (holdUntilFree) {
      const targets = resolveTargets(true, false);
      for (const cat of targets) {
        this.setRule(cat, { holdUntilFree: true, enabled: true });
        touched.add(cat);
      }
      changes.push(`hold until free (${targets.map(categoryDisplayName).join(", ")})`);
    }

    if (rightAway) {
      const targets = resolveTargets(true, false);
      for (const cat of targets) {
        this.setRule(cat, { enabled: true, holdUntilFree: false, minConsecutiveCount: 1 });
        touched.add(cat);
      }
      changes.push(`notify immediately (${targets.map(categoryDisplayName).join(", ")})`);
    }

    if (muteIntent) {
      const targets = resolveTargets(mentionsAllOrPlural, false);
      for (const cat of targets) {
        this.setRule(cat, { enabled: false });
        touched.add(cat);
      }
      changes.push(`muted (${targets.map(categoryDisplayName).join(", ")})`);
    }

    const categories = [...touched];
    return {
      matched: true,
      action: "updated",
      categories,
      changes,
      rules: this.getRules(),
      summary: `Updated proactive rules: ${changes.join("; ")}.`,
    };
  }

  private emitEmission(emission: ProactiveEmission): ProactiveEmission {
    this.history.push(emission);
    if (this.history.length > MAX_EMISSION_HISTORY) {
      this.history.shift();
    }
    this.options.onEmit?.(emission);
    if (emission.delivery === "phone" || emission.delivery === "both") {
      this.options.onPhoneAlert?.(emission);
    }
    for (const listener of this.listeners) {
      try {
        listener(emission);
      } catch {
        // Isolate subscriber errors.
      }
    }
    return emission;
  }

  /**
   * Evaluates one proactive event against the active rule set, streak counters, and busy state.
   * Every emitted interruption carries an explicit `reason`.
   */
  evaluateEvent(input: ProactiveEventInput): ProactiveEvaluationResult {
    const rule = this.rules[input.category];
    const nowIso = input.at ?? this.now().toISOString();
    const cleanTitle = plainText(withoutSecrets(input.title), 160) || categoryDisplayName(input.category);
    const cleanSummary = plainText(withoutSecrets(input.summary), 600) || cleanTitle;
    const delivery = input.deliveryOverride ?? rule.delivery;
    this.lastCategory = input.category;

    // 1. Muted check
    if (!rule.enabled) {
      return {
        action: "suppress_muted",
        reason: `Suppressed ${categoryDisplayName(input.category)} because that category is muted.`,
      };
    }

    // 2. Streak tracking for consecutive-occurrence rules
    const streakGroup = `${input.category}:${(input.streakKey ?? "default").toLowerCase()}`;
    const isRecovery = input.outcome === "green";
    let streakCount = 1;

    if (isRecovery) {
      // A green/recovery transition clears any prior failure streak and is never blocked by failure-repeat gating.
      this.streaks.delete(streakGroup);
    } else if (input.category !== "post_activity_recap") {
      streakCount = (this.streaks.get(streakGroup) ?? 0) + 1;
      this.streaks.set(streakGroup, streakCount);
      if (streakCount < rule.minConsecutiveCount) {
        const ruleNote =
          rule.minConsecutiveCount === 2
            ? "only when it happens twice"
            : `only after ${rule.minConsecutiveCount} times in a row`;
        return {
          action: "suppress_streak",
          streakCount,
          reason: `Suppressed ${ordinal(streakCount)} occurrence of ${cleanTitle} (rule: ${ruleNote}).`,
        };
      }
    }

    // 3. Hold while busy (game match / call / focus)
    if (rule.holdUntilFree && this.isBusy() && input.category !== "post_activity_recap") {
      const heldBecause = `Held while you were in ${this.busyDescription()}`;
      const item: HeldProactiveItem = {
        id: input.id ?? randomUUID(),
        category: input.category,
        title: cleanTitle,
        summary: cleanSummary,
        delivery,
        ...(input.outcome ? { outcome: input.outcome } : {}),
        heldBecause,
        heldAt: nowIso,
        ...(input.metadata ? { metadata: input.metadata } : {}),
      };
      this.held.push(item);
      if (this.held.length > MAX_HELD_ITEMS) {
        this.held.shift();
      }
      return {
        action: "hold_busy",
        heldCount: this.held.length,
        streakCount,
        reason: `${heldBecause} (rule: hold until free; ${this.held.length} item${this.held.length === 1 ? "" : "s"} queued for recap).`,
      };
    }

    // 4. Emit immediately with an explicit human-readable reason!
    const reason = this.buildEmissionReason(input, rule, delivery, streakCount, isRecovery);
    const emission: ProactiveEmission = {
      id: input.id ?? randomUUID(),
      category: input.category,
      delivery,
      title: cleanTitle,
      summary: cleanSummary,
      reason,
      at: nowIso,
      ...(input.metadata ? { metadata: input.metadata } : {}),
    };
    this.emitEmission(emission);
    return {
      action: "emit",
      reason,
      emission,
      streakCount,
    };
  }

  private buildEmissionReason(
    input: ProactiveEventInput,
    rule: ProactiveTopicRule,
    delivery: ProactiveDeliveryChannel,
    streakCount: number,
    isRecovery: boolean,
  ): string {
    const channelNote = delivery === "phone" ? " — routed to your phone" : delivery === "both" ? " — routed to desktop and phone" : "";

    if (input.category === "build_result") {
      if (isRecovery) {
        return `Build recovered to green (${input.title})${channelNote}.`;
      }
      if (rule.minConsecutiveCount >= 2) {
        const ruleLabel =
          rule.minConsecutiveCount === 2
            ? "only when it happens twice"
            : `only after ${rule.minConsecutiveCount} times in a row`;
        return `Build failed for the ${ordinal(streakCount)} time in a row (rule: ${ruleLabel})${channelNote}.`;
      }
      return `Build failed (${input.title})${channelNote}.`;
    }

    if (input.category === "missed_backup") {
      if (rule.minConsecutiveCount >= 2) {
        return `Backup missed for the ${ordinal(streakCount)} consecutive check (rule: only after ${rule.minConsecutiveCount} times)${channelNote}.`;
      }
      return `Backup overdue: ${input.title}${channelNote}.`;
    }

    if (input.category === "reminder") {
      return `Scheduled reminder due: ${input.title}${channelNote}.`;
    }

    return `${input.title}${channelNote}.`;
  }

  // ---------- Busy State & Post-Activity Recap (Game Match / Call / CompanionSenses / GameWatch / Attention) ----------

  /**
   * Updates busy state (`gameActive`, `callActive`, `busyActive`) and automatically releases
   * held items as a single `post_activity_recap` when a game match, call, or focus session ends.
   */
  setBusyState(patch: Partial<ProactiveBusyState>): ProactiveEmission | null {
    const before = { ...this.busy };
    const wasBusy = this.isBusy();

    if (patch.gameActive !== undefined) {
      this.busy.gameActive = patch.gameActive;
      if (!patch.gameActive) this.busy.gameName = null;
    }
    if (patch.gameName !== undefined) {
      this.busy.gameName = patch.gameName ? plainText(patch.gameName, 80) : null;
    }
    if (patch.callActive !== undefined) {
      this.busy.callActive = patch.callActive;
      if (!patch.callActive) this.busy.callLabel = null;
    }
    if (patch.callLabel !== undefined) {
      this.busy.callLabel = patch.callLabel ? plainText(patch.callLabel, 80) : null;
    }
    if (patch.busyActive !== undefined) {
      this.busy.busyActive = patch.busyActive;
    }
    if (patch.dndActive !== undefined) {
      this.busy.dndActive = patch.dndActive;
    }

    const nowBusy = this.isBusy();
    if (wasBusy && !nowBusy && this.held.length > 0) {
      const activity = before.gameActive
        ? `a game match${before.gameName ? ` (${before.gameName})` : ""}`
        : before.callActive
          ? `a call${before.callLabel ? ` (${before.callLabel})` : ""}`
          : "your focus session";
      const endNoun = before.gameActive ? "match" : before.callActive ? "call" : "session";
      return this.flushPostActivityRecap(activity, endNoun);
    }
    return null;
  }

  beginGameMatch(gameName?: string): void {
    this.setBusyState({ gameActive: true, ...(gameName ? { gameName } : {}) });
  }

  endGameMatch(): ProactiveEmission | null {
    return this.setBusyState({ gameActive: false, gameName: null });
  }

  beginCall(label?: string): void {
    this.setBusyState({ callActive: true, ...(label ? { callLabel: label } : {}) });
  }

  endCall(): ProactiveEmission | null {
    return this.setBusyState({ callActive: false, callLabel: null });
  }

  /** Syncs busy state from `CompanionSenses.dndState()` and emits a recap when DND/game ends. */
  syncFromCompanionSenses(senses: Pick<CompanionSenses, "dndState">): ProactiveEmission | null {
    const snap = senses.dndState();
    return this.setBusyState({
      gameActive: snap.gameActive,
      gameName: snap.gameName,
      busyActive: snap.focusActive,
      dndActive: snap.dndActive,
    });
  }

  /** Syncs active game match state from `GameWatch.current()`. */
  syncFromGameWatch(gameWatch: Pick<GameWatch, "current">): ProactiveEmission | null {
    const active = gameWatch.current();
    return this.setBusyState({
      gameActive: active !== null,
      gameName: active?.game ?? null,
    });
  }

  /** Syncs game, call/meeting, and deep-focus busy state from `AttentionSignals`. */
  syncFromAttentionSignals(signals: AttentionSignals): ProactiveEmission | null {
    const state = deriveAttentionState(signals);
    const inCall = isMeetingActive(signals);
    return this.setBusyState({
      gameActive: signals.gameActive,
      callActive: inCall,
      callLabel: inCall ? (signals.activeApp ?? "Active call") : null,
      busyActive: state === "deep_focus" && !inCall,
    });
  }

  /**
   * Bundles all currently held items into a single `post_activity_recap` emission with an
   * explicit `reason`, routed according to `post_activity_recap` and held item delivery rules.
   */
  flushPostActivityRecap(
    activityLabel = "a busy session",
    endedNoun = "session",
  ): ProactiveEmission | null {
    if (this.held.length === 0) return null;
    const recapRule = this.rules.post_activity_recap;
    const items = this.held.splice(0);
    if (!recapRule.enabled) return null;

    // Determine effective delivery channel: honor recap rule if phone/both, or item delivery rules
    let delivery: ProactiveDeliveryChannel = recapRule.delivery;
    if (delivery === "desktop") {
      const hasPhone = items.some((i) => i.delivery === "phone" || i.delivery === "both");
      const allPhone = items.every((i) => i.delivery === "phone");
      if (allPhone) delivery = "phone";
      else if (hasPhone) delivery = "both";
    }

    const count = items.length;
    const itemWord = count === 1 ? "item" : "items";
    const lines = items.map((item) => `- [${categoryDisplayName(item.category)}] ${item.title}: ${item.summary}`);
    const channelNote =
      delivery === "phone"
        ? " (routed to phone)"
        : delivery === "both"
          ? " (routed to desktop and phone)"
          : "";
    const reason = `Held ${count} ${itemWord} while you were in ${activityLabel} — recap now that the ${endedNoun} ended${channelNote}.`;

    const emission: ProactiveEmission = {
      id: randomUUID(),
      category: "post_activity_recap",
      delivery,
      title: `Post-${endedNoun} recap (${count} ${itemWord})`,
      summary: `${reason}\n${lines.join("\n")}`,
      reason,
      at: this.now().toISOString(),
      items,
    };

    return this.emitEmission(emission);
  }

  // ---------- Backup Freshness Watcher (`missed_backup`) ----------

  /**
   * Checks whether a configured backup directory or timestamp is fresh within `maxAgeMs`.
   * If overdue or missing, evaluates a `missed_backup` event through the tuning engine.
   */
  checkBackupFreshness(config: BackupFreshnessConfig): BackupFreshnessResult {
    const nowMs = this.now().getTime();
    let newestMs: number | null =
      typeof config.latestBackupAtMs === "number" && Number.isFinite(config.latestBackupAtMs)
        ? config.latestBackupAtMs
        : null;
    let latestFile: string | undefined;

    if (config.directory) {
      try {
        const entries = readdirSync(config.directory, { withFileTypes: true });
        for (const entry of entries) {
          if (!entry.isFile()) continue;
          if (typeof config.pattern === "string" && !entry.name.endsWith(config.pattern)) continue;
          if (config.pattern instanceof RegExp && !config.pattern.test(entry.name)) continue;
          const full = join(config.directory, entry.name);
          const st = statSync(full);
          if (newestMs === null || st.mtimeMs > newestMs) {
            newestMs = st.mtimeMs;
            latestFile = full;
          }
        }
      } catch {
        // Missing or unreadable backup folder counts as missed backup
      }
    }

    if (newestMs === null) {
      const evaluation = this.evaluateEvent({
        category: "missed_backup",
        title: `Missed backup: ${config.name}`,
        summary: `No backup snapshot found for "${config.name}" (expected at least every ${formatDurationShort(config.maxAgeMs)}).`,
        streakKey: config.name,
        outcome: "alert",
        metadata: {
          backupName: config.name,
          directory: config.directory,
          maxAgeMs: config.maxAgeMs,
        },
      });
      return {
        name: config.name,
        overdue: true,
        ageMs: null,
        latestBackupAt: null,
        evaluation,
      };
    }

    const ageMs = Math.max(0, nowMs - newestMs);
    const overdue = ageMs > config.maxAgeMs;
    if (!overdue) {
      // Fresh backup clears any prior missed-backup streak
      this.streaks.delete(`missed_backup:${config.name.toLowerCase()}`);
      return {
        name: config.name,
        overdue: false,
        ageMs,
        ...(latestFile ? { latestFile } : {}),
        latestBackupAt: new Date(newestMs).toISOString(),
      };
    }

    const overdueByMs = ageMs - config.maxAgeMs;
    const evaluation = this.evaluateEvent({
      category: "missed_backup",
      title: `Missed backup: ${config.name}`,
      summary: `"${config.name}" is overdue by ${formatDurationShort(overdueByMs)} (last backup ${formatDurationShort(ageMs)} ago).`,
      streakKey: config.name,
      outcome: "alert",
      metadata: {
        backupName: config.name,
        ...(latestFile ? { latestFile } : {}),
        ageMs,
        overdueByMs,
        maxAgeMs: config.maxAgeMs,
      },
    });

    return {
      name: config.name,
      overdue: true,
      ageMs,
      ...(latestFile ? { latestFile } : {}),
      latestBackupAt: new Date(newestMs).toISOString(),
      evaluation,
    };
  }

  // ---------- Sealed Persistence via `SealedDocument` (`proactive-rules.enc`) ----------

  private applySerializedRules(raw: string): boolean {
    const parsed = PersistedRulesFileSchema.safeParse(JSON.parse(raw));
    if (!parsed.success) return false;
    this.rules = {
      build_result: { ...parsed.data.rules.build_result },
      missed_backup: { ...parsed.data.rules.missed_backup },
      reminder: { ...parsed.data.rules.reminder },
      post_activity_recap: { ...parsed.data.rules.post_activity_recap },
    };
    return true;
  }

  private serializeRules(): string {
    return `${JSON.stringify(
      {
        version: 1,
        rules: this.rules,
      },
      null,
      2,
    )}\n`;
  }

  async load(): Promise<void> {
    if (this.encryptedStore || this.isLockedCallback) {
      this.assertUnlocked();
    }
    if (!this.doc) return;

    if (this.encryptedStore) {
      // 1. Prefer existing sealed `proactive-rules.enc`; fail-closed on tamper/wrong key.
      let sealedFound = false;
      try {
        const sealedBytes = await this.encryptedStore.readEncrypted(PROACTIVE_RULES_SEALED_FILE);
        sealedFound = true;
        // Rules she cannot read as hers are about to be written over: the next save keeps the file aside.
        if (!this.applySerializedRules(sealedBytes.toString("utf8"))) {
          this.doc.keepAsideOnNextWrite();
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
          this.doc.keepAsideOnNextWrite();
          throw error;
        }
      }
      if (sealedFound) return;

      // 2. One-time legacy plaintext migration from `proactive-rules.json` -> `proactive-rules.enc` + secure unlink.
      if (!this.legacyPlainPath) return;
      let st: Awaited<ReturnType<typeof lstat>>;
      try {
        st = await lstat(this.legacyPlainPath);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
        throw error;
      }
      if (st.isSymbolicLink() || !st.isFile() || st.size > MAX_LEGACY_RULES_BYTES) {
        return;
      }
      try {
        const raw = (await readFileNoFollow(this.legacyPlainPath)).toString("utf8");
        const parsed = PersistedRulesFileSchema.safeParse(JSON.parse(raw));
        if (!parsed.success) return;
        const canonical = `${JSON.stringify({ version: 1, rules: parsed.data.rules }, null, 2)}\n`;
        await this.doc.write(canonical);
        const verified = await this.encryptedStore.readEncrypted(PROACTIVE_RULES_SEALED_FILE);
        if (!verified.equals(Buffer.from(canonical, "utf8"))) {
          throw new Error(`Could not verify sealed proactive rules "${PROACTIVE_RULES_SEALED_FILE}".`);
        }
        await secureUnlinkLegacyPlainFile(this.legacyPlainPath);
        this.rules = {
          build_result: { ...parsed.data.rules.build_result },
          missed_backup: { ...parsed.data.rules.missed_backup },
          reminder: { ...parsed.data.rules.reminder },
          post_activity_recap: { ...parsed.data.rules.post_activity_recap },
        };
      } catch (error) {
        console.warn("[proactive-tuning] could not migrate legacy rules:", error);
      }
      return;
    }

    try {
      const raw = await this.doc.read();
      if (raw === null) return;
      if (!this.applySerializedRules(raw)) this.doc.keepAsideOnNextWrite();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        this.doc.keepAsideOnNextWrite();
        console.warn("[proactive-tuning] could not load rules:", error);
      }
    }
  }

  async save(): Promise<void> {
    this.assertUnlocked();
    const doc = this.doc;
    if (!doc) return;
    const payload = this.serializeRules();
    const run = this.writeChain
      .catch(() => undefined)
      .then(async () => {
        this.assertUnlocked();
        await doc.write(payload);
      });
    this.writeChain = run.catch(() => undefined);
    return run;
  }

  /** Waits for any queued background persistence writes triggered by `setRule` / `resetRules`. */
  async flush(): Promise<void> {
    await this.writeChain;
  }
}

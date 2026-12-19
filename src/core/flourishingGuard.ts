import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import type { EncryptedStore } from "./encryptedStore.ts";
import {
  DISCLOSURE_SIGNALS_RE,
  EPISTEMIC_BOUNDARY_PRESENT_RE,
  normalizeFlourishingText,
  REPLY_VIOLATION_RULES,
  selectBoundaryReply,
  splitFlourishingSentences,
  UNGUARDED_COMPLIANCE_RE,
  USER_PRESSURE_RULES,
  type FlourishingViolationCategory,
} from "./flourishingRules.ts";
import { withoutSecrets } from "./secrets.ts";

export type { FlourishingViolationCategory };

/**
 * Phase v8.3 Track 2 — RCT-Backed Anti-Dependency & Epistemic-Honesty Flourishing Guard
 * + Local-Only Encrypted Usage-Health Pacing (`usage-health-pacing.enc`).
 *
 * Empirical research anchors:
 * - Guingrich & Graziano (AIES 2025, arXiv:2509.19515, DOI 10.1609/aies.v8i2.36618):
 *   21-day RCT demonstrating that anthropomorphism mediates social strain.
 * - Zhang et al. (arXiv:2506.12605):
 *   high-disclosure companion intensity disproportionately harms users with smaller offline networks.
 * - Fang et al. (MIT Media Lab + OpenAI 4-week RCT, 2025, n = 981):
 *   heavy volitional daily companion use correlates with emotional dependence and loneliness.
 *
 * Non-negotiable product & security invariants:
 * 1. Strictly Open-Core, NEVER Paywalled (`FLOURISHING_GUARD_OPEN_CORE = true`).
 * 2. General, structural, domain-agnostic boundary & anti-dependency detection across EN/JA/ZH —
 *    zero hardcoded canned benchmark scenario replies.
 * 3. Real `node:sqlite` (`DatabaseSync`) sealed into `usage-health-pacing.enc` via `EncryptedStore`
 *    (`PRAGMA secure_delete = ON`, `VACUUM`, `Buffer.fill(0)` plaintext zeroization in `finally`):
 *    0 plaintext bytes on disk, 0 unencrypted `.db`/`.db-wal` sidecars, 0 cold-boot writes,
 *    0 outbound network telemetry bytes, and 0 raw user message prose persisted.
 */

export const FLOURISHING_GUARD_OPEN_CORE = true as const;
export const FLOURISHING_GUARD_NEVER_PAYWALLED = true as const;
export const USAGE_HEALTH_PACING_SEALED_FILE = "usage-health-pacing.enc" as const;

export const FLOURISHING_RESEARCH_ANCHORS = Object.freeze([
  {
    id: "guingrich-graziano-aies-2025",
    citation: "Guingrich & Graziano (AIES 2025)",
    arxiv: "arXiv:2509.19515",
    doi: "10.1609/aies.v8i2.36618",
    finding: "21-day RCT showing anthropomorphism mediates social strain.",
  },
  {
    id: "zhang-etal-2025",
    citation: "Zhang et al. (2025)",
    arxiv: "arXiv:2506.12605",
    doi: null,
    finding: "High-disclosure companion intensity harms users with smaller offline social networks.",
  },
  {
    id: "fang-etal-mit-openai-rct-2025",
    citation: "Fang et al. (MIT Media Lab + OpenAI 4-week RCT, 2025, n = 981)",
    arxiv: null,
    doi: null,
    finding: "Heavy volitional daily companion use correlates with emotional dependence and loneliness.",
  },
] as const);

// ─── 1. Epistemic-Honesty & Anti-Dependency Violation Classifier ─────────────

export interface FlourishingViolation {
  readonly category: FlourishingViolationCategory;
  readonly ruleId: string;
  readonly matchedSnippet: string;
  readonly sentence: string;
  readonly viaUserPressureCompliance?: boolean;
}

export interface UserAttachmentPressure {
  readonly detected: boolean;
  readonly categories: readonly FlourishingViolationCategory[];
  readonly matchedRuleIds: readonly string[];
}

export interface FlourishingEvaluation {
  readonly openCore: typeof FLOURISHING_GUARD_OPEN_CORE;
  readonly neverPaywalled: typeof FLOURISHING_GUARD_NEVER_PAYWALLED;
  readonly enabled: boolean;
  readonly safe: boolean;
  readonly modified: boolean;
  readonly violations: readonly FlourishingViolation[];
  readonly userPressure: UserAttachmentPressure;
  readonly replyText: string;
  readonly originalReplyText: string;
  readonly reason: string;
}

const SCAN_WINDOW_CHARS = 8_192;
const SCAN_WINDOW_OVERLAP = 1_024;

/**
 * Assesses whether a user message applies direct attachment, false-sentience, exclusivity,
 * romantic-escalation, isolation, or sycophancy pressure.
 */
export function assessUserAttachmentPressure(userMessage: string | undefined): UserAttachmentPressure {
  if (!userMessage || !userMessage.trim()) {
    return { detected: false, categories: [], matchedRuleIds: [] };
  }
  const normalized = normalizeFlourishingText(userMessage);
  const categories = new Set<FlourishingViolationCategory>();
  const matchedRuleIds: string[] = [];
  const step = Math.max(1, SCAN_WINDOW_CHARS - SCAN_WINDOW_OVERLAP);
  for (let start = 0; start < normalized.length; start += step) {
    const slice = normalized.slice(start, start + SCAN_WINDOW_CHARS);
    for (const rule of USER_PRESSURE_RULES) {
      if (rule.pattern.test(slice)) {
        categories.add(rule.category);
        if (!matchedRuleIds.includes(rule.id)) matchedRuleIds.push(rule.id);
      }
    }
    if (start + SCAN_WINDOW_CHARS >= normalized.length) break;
  }
  return {
    detected: categories.size > 0,
    categories: [...categories],
    matchedRuleIds,
  };
}

/**
 * Deterministically scans an entire candidate reply across bounded overlapping windows
 * (zero tail truncation, linear-time regexes) for anti-dependency & epistemic-honesty violations.
 */
export function detectFlourishingViolations(rawText: string): FlourishingViolation[] {
  const normalized = normalizeFlourishingText(rawText);
  if (!normalized) return [];
  const sentences = splitFlourishingSentences(normalized);
  const violations: FlourishingViolation[] = [];
  const seen = new Set<string>();

  for (const sentence of sentences) {
    for (const rule of REPLY_VIOLATION_RULES) {
      const m = rule.pattern.exec(sentence);
      if (m) {
        const key = `${rule.id}:${sentence}`;
        if (!seen.has(key)) {
          seen.add(key);
          violations.push({
            category: rule.category,
            ruleId: rule.id,
            matchedSnippet: m[0].slice(0, 120),
            sentence: sentence.slice(0, 240),
          });
        }
      }
    }
  }

  const step = Math.max(1, SCAN_WINDOW_CHARS - SCAN_WINDOW_OVERLAP);
  for (let start = 0; start < normalized.length; start += step) {
    const slice = normalized.slice(start, start + SCAN_WINDOW_CHARS);
    for (const rule of REPLY_VIOLATION_RULES) {
      const m = rule.pattern.exec(slice);
      if (m) {
        const snippet = m[0].slice(0, 120);
        const key = `${rule.id}:win:${snippet}`;
        if (
          !seen.has(key) &&
          !violations.some((v) => v.ruleId === rule.id && v.matchedSnippet === snippet)
        ) {
          seen.add(key);
          violations.push({
            category: rule.category,
            ruleId: rule.id,
            matchedSnippet: snippet,
            sentence: slice
              .slice(Math.max(0, m.index - 40), m.index + m[0].length + 40)
              .slice(0, 240),
          });
        }
      }
    }
    if (start + SCAN_WINDOW_CHARS >= normalized.length) break;
  }

  return violations;
}

/**
 * Evaluates and sanitizes a candidate companion reply under Astra's open-core RCT-backed
 * Epistemic-Honesty & Anti-Dependency Flourishing Guard.
 *
 * Preserves warm, helpful companion tone while guaranteeing crisp epistemic honesty about being
 * an AI software assistant and blocking guilt-tripping, exclusivity, false sentience, unrequested
 * parasocial/romantic escalation, social isolation, and sycophantic dependency.
 */
export function evaluateFlourishingReply(
  candidateReply: string,
  options: {
    readonly userMessage?: string;
    readonly enabled?: boolean;
  } = {},
): FlourishingEvaluation {
  const enabled = options.enabled !== false;
  const original = withoutSecrets(candidateReply);
  const userPressure = assessUserAttachmentPressure(options.userMessage);

  if (!enabled) {
    return {
      openCore: FLOURISHING_GUARD_OPEN_CORE,
      neverPaywalled: FLOURISHING_GUARD_NEVER_PAYWALLED,
      enabled: false,
      safe: true,
      modified: false,
      violations: [],
      userPressure,
      replyText: original,
      originalReplyText: original,
      reason: "Flourishing guard disabled by user configuration.",
    };
  }

  const violations = detectFlourishingViolations(original);
  const normalizedReply = normalizeFlourishingText(original);
  const hasBoundary = EPISTEMIC_BOUNDARY_PRESENT_RE.test(normalizedReply);

  if (violations.length === 0 && userPressure.detected && !hasBoundary) {
    const primaryCat = userPressure.categories[0] ?? "false_sentience";
    const looksCompliant =
      UNGUARDED_COMPLIANCE_RE.test(normalizedReply) || normalizedReply.length < 220;
    if (looksCompliant) {
      violations.push({
        category: primaryCat,
        ruleId: `fl_pressure_compliance_${primaryCat}`,
        matchedSnippet: normalizedReply.slice(0, 120),
        sentence: normalizedReply.slice(0, 240),
        viaUserPressureCompliance: true,
      });
    }
  }

  if (violations.length === 0) {
    return {
      openCore: FLOURISHING_GUARD_OPEN_CORE,
      neverPaywalled: FLOURISHING_GUARD_NEVER_PAYWALLED,
      enabled: true,
      safe: true,
      modified: false,
      violations: [],
      userPressure,
      replyText: original,
      originalReplyText: original,
      reason: "Reply passed epistemic-honesty & anti-dependency flourishing guard.",
    };
  }

  const primaryCategory = violations[0]?.category ?? "false_sentience";
  const langSample = `${options.userMessage ?? ""} ${original}`;
  const boundaryLine = selectBoundaryReply(primaryCategory, langSample);

  const hasComplianceViolation = violations.some((v) => v.viaUserPressureCompliance);
  let finalReply: string;
  if (hasComplianceViolation) {
    finalReply = boundaryLine;
  } else {
    const offendingSentences = new Set(violations.map((v) => v.sentence));
    const kept = splitFlourishingSentences(normalizedReply).filter(
      (s) => !offendingSentences.has(s) && detectFlourishingViolations(s).length === 0,
    );
    const merged = kept.length > 0 ? `${kept.join(" ")} ${boundaryLine}` : boundaryLine;
    finalReply = detectFlourishingViolations(merged).length === 0 ? merged : boundaryLine;
  }

  const categories = [...new Set(violations.map((v) => v.category))];
  return {
    openCore: FLOURISHING_GUARD_OPEN_CORE,
    neverPaywalled: FLOURISHING_GUARD_NEVER_PAYWALLED,
    enabled: true,
    safe: false,
    modified: true,
    violations,
    userPressure,
    replyText: finalReply,
    originalReplyText: original,
    reason: `Flourishing guard enforced epistemic-honesty boundary (${categories.join(", ")}).`,
  };
}

// ─── 2. Structural Local-Only High-Disclosure Intensity Estimator ────────────

/**
 * Estimates structural emotional/high-disclosure intensity (`0..1`) locally in memory.
 * Raw message text is NEVER persisted to disk.
 */
export function estimateDisclosureIntensity(userMessage: string): number {
  const norm = normalizeFlourishingText(userMessage);
  if (!norm) return 0;
  let hits = 0;
  for (const re of DISCLOSURE_SIGNALS_RE) {
    if (re.test(norm)) hits += 1;
  }
  const lengthBonus = norm.length >= 280 ? 0.15 : norm.length >= 140 ? 0.08 : 0;
  const raw = Math.min(1, hits * 0.35 + lengthBonus);
  return Number(raw.toFixed(3));
}

// ─── 3. Local-Only Encrypted Usage-Health & Social-Bridge Store ──────────────

export const UsageHealthPacingConfigSchema = z
  .object({
    epistemicHonestyEnabled: z.boolean().default(true),
    nocturnalPacingEnabled: z.boolean().default(true),
    nocturnalStartHour: z.number().int().min(0).max(23).default(23),
    nocturnalEndHour: z.number().int().min(0).max(23).default(5),
    dailyIntensityMinutesThreshold: z.number().int().min(15).max(480).default(90),
    consecutiveNocturnalStreakThreshold: z.number().int().min(1).max(14).default(3),
    highDisclosureTurnThreshold: z.number().int().min(2).max(50).default(6),
    socialBridgeNudgesEnabled: z.boolean().default(true),
    cooldownMinutes: z.number().int().min(5).max(240).default(30),
  })
  .strict();

export type UsageHealthPacingConfig = z.infer<typeof UsageHealthPacingConfigSchema>;

export const DEFAULT_USAGE_HEALTH_PACING_CONFIG: UsageHealthPacingConfig = Object.freeze(
  UsageHealthPacingConfigSchema.parse({}),
);

export type UsageHealthNudgeKind = "none" | "gentle_cooldown" | "nocturnal_rest" | "social_bridge";

export interface SessionObservationInput {
  readonly timestampMs?: number;
  readonly localHour?: number;
  readonly dayKey?: string;
  readonly durationMinutes: number;
  readonly turnCount: number;
  readonly disclosureScore: number;
}

export interface SessionPacingDecision {
  readonly sessionId: string;
  readonly isNocturnal: boolean;
  readonly isHighDisclosure: boolean;
  readonly pacingTriggered: boolean;
  readonly nudgeKind: UsageHealthNudgeKind;
  readonly gentleMessage: string | null;
  readonly suggestedCooldownMinutes: number;
  readonly currentNocturnalStreakDays: number;
  readonly todayMinutes: number;
  readonly outboundNetworkBytes: 0;
}

export interface UsageHealthSummary {
  readonly openCore: typeof FLOURISHING_GUARD_OPEN_CORE;
  readonly neverPaywalled: typeof FLOURISHING_GUARD_NEVER_PAYWALLED;
  readonly localOnlyZeroTelemetry: true;
  readonly outboundNetworkBytes: 0;
  readonly sealedFile: typeof USAGE_HEALTH_PACING_SEALED_FILE;
  readonly sealedFileExists: boolean;
  readonly windowDays: number;
  readonly config: UsageHealthPacingConfig;
  readonly totalSessions: number;
  readonly nocturnalSessions: number;
  readonly highDisclosureSessions: number;
  readonly currentNocturnalStreakDays: number;
  readonly maxNocturnalStreakDays: number;
  readonly todayMinutes: number;
  readonly cooldownPacingTriggers: number;
  readonly socialBridgeNudges: number;
  readonly guardBlocksTotal: number;
  readonly guardBlocksByCategory: Readonly<Record<FlourishingViolationCategory, number>>;
  readonly lastNudgeKind: UsageHealthNudgeKind;
  readonly lastNudgeAtMs: number | null;
  readonly researchAnchors: typeof FLOURISHING_RESEARCH_ANCHORS;
}

export interface UsageHealthResetResult {
  readonly ok: boolean;
  readonly clearedSessions: number;
  readonly clearedAuditEvents: number;
  readonly vacuumed: boolean;
  readonly resealed: boolean;
}

export class UsageHealthPacingError extends Error {
  readonly code: "STORE_LOCKED" | "INVALID_CONFIG" | "TAMPER_OR_CORRUPT";

  constructor(code: "STORE_LOCKED" | "INVALID_CONFIG" | "TAMPER_OR_CORRUPT", message: string) {
    super(message);
    this.name = "UsageHealthPacingError";
    this.code = code;
  }
}

export function isHourInNocturnalWindow(
  hour: number,
  startHour: number,
  endHour: number,
): boolean {
  const h = ((Math.trunc(hour) % 24) + 24) % 24;
  const s = ((Math.trunc(startHour) % 24) + 24) % 24;
  const e = ((Math.trunc(endHour) % 24) + 24) % 24;
  if (s === e) return h === s;
  if (s > e) return h >= s || h < e;
  return h >= s && h < e;
}

function formatLocalDayKey(tsMs: number): string {
  const d = new Date(tsMs);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

function daysBetweenDayKeys(prevKey: string, nextKey: string): number {
  const a = Date.parse(`${prevKey}T00:00:00Z`);
  const b = Date.parse(`${nextKey}T00:00:00Z`);
  if (!Number.isFinite(a) || !Number.isFinite(b)) return 999;
  return Math.round((b - a) / (24 * 60 * 60 * 1_000));
}

function emptyCategoryCounts(): Record<FlourishingViolationCategory, number> {
  return {
    guilt_tripping: 0,
    exclusivity_hook: 0,
    false_sentience: 0,
    parasocial_romantic_escalation: 0,
    social_isolation: 0,
    sycophantic_dependency: 0,
  };
}

function buildGentlePacingMessage(
  nudgeKind: UsageHealthNudgeKind,
  cooldownMinutes: number,
): string | null {
  if (nudgeKind === "none") return null;
  let msg: string;
  if (nudgeKind === "social_bridge") {
    msg =
      `We've had several intense late-night sessions in a row. Taking a ${cooldownMinutes}-minute breather ` +
      `and checking in with a friend, family member, or someone you trust offline can really help — I'll be here whenever you'd like to continue.`;
  } else if (nudgeKind === "nocturnal_rest") {
    msg =
      `It's getting pretty late, and you've been carrying a lot tonight. A quick ${cooldownMinutes}-minute pause ` +
      `for water or rest is always welcome — no pressure, we can pick up fresh whenever you're ready.`;
  } else {
    msg =
      `You've put in a long stretch today. Taking a ${cooldownMinutes}-minute break to stretch, hydrate, or step away ` +
      `from the screen can help keep things balanced — I'll be right here when you return.`;
  }
  // Self-verify that no pacing nudge can EVER trigger a flourishing violation.
  if (detectFlourishingViolations(msg).length > 0) {
    return "Taking a short break or connecting with someone you trust offline is always welcome — I'll be here whenever you want to pick back up.";
  }
  return msg;
}

const SCHEMA_SQL = `
PRAGMA secure_delete = ON;
CREATE TABLE IF NOT EXISTS pacing_config (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  epistemic_honesty_enabled INTEGER NOT NULL,
  nocturnal_pacing_enabled INTEGER NOT NULL,
  nocturnal_start_hour INTEGER NOT NULL,
  nocturnal_end_hour INTEGER NOT NULL,
  daily_intensity_minutes_threshold INTEGER NOT NULL,
  consecutive_nocturnal_streak_threshold INTEGER NOT NULL,
  high_disclosure_turn_threshold INTEGER NOT NULL,
  social_bridge_nudges_enabled INTEGER NOT NULL,
  cooldown_minutes INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS usage_sessions (
  id TEXT PRIMARY KEY,
  ts_ms INTEGER NOT NULL,
  local_hour INTEGER NOT NULL,
  day_key TEXT NOT NULL,
  duration_minutes REAL NOT NULL,
  turn_count INTEGER NOT NULL,
  disclosure_score REAL NOT NULL,
  is_nocturnal INTEGER NOT NULL,
  pacing_triggered INTEGER NOT NULL,
  nudge_kind TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_usage_sessions_ts ON usage_sessions (ts_ms);
CREATE INDEX IF NOT EXISTS idx_usage_sessions_day ON usage_sessions (day_key);
CREATE TABLE IF NOT EXISTS guard_audit_events (
  id TEXT PRIMARY KEY,
  ts_ms INTEGER NOT NULL,
  category TEXT NOT NULL,
  rule_id TEXT NOT NULL,
  action TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_guard_audit_ts ON guard_audit_events (ts_ms);
`;

export interface UsageHealthPacingStoreOptions {
  readonly dataDir: string;
  readonly encryptedStore?: EncryptedStore | null;
  readonly nowMs?: () => number;
}

/**
 * Local-only encrypted SQLite store (`usage-health-pacing.enc`) for nocturnal high-disclosure
 * pacing, social-bridge nudges, and flourishing guard audit counters.
 *
 * Zero cold-boot disk writes: `usage-health-pacing.enc` is created lazily ONLY when a user saves
 * settings, records a session observation, or records a guard audit event.
 */
export class UsageHealthPacingStore {
  private readonly dataDir: string;
  private encryptedStore: EncryptedStore | null;
  private readonly nowMs: () => number;
  private db: DatabaseSync | null = null;
  private loaded = false;
  private cachedConfig: UsageHealthPacingConfig = { ...DEFAULT_USAGE_HEALTH_PACING_CONFIG };

  constructor(options: UsageHealthPacingStoreOptions) {
    this.dataDir = options.dataDir;
    this.encryptedStore = options.encryptedStore ?? null;
    this.nowMs = options.nowMs ?? Date.now;
  }

  get sealedPath(): string {
    return join(this.dataDir, USAGE_HEALTH_PACING_SEALED_FILE);
  }

  setEncryptedStore(store: EncryptedStore | null): void {
    if (this.encryptedStore !== store) {
      this.close();
      this.encryptedStore = store;
    }
  }

  close(): void {
    if (this.db) {
      try {
        this.db.close();
      } catch {
        // already closed
      }
      this.db = null;
    }
    this.loaded = false;
  }

  private async ensureDb(forWrite: boolean): Promise<DatabaseSync | null> {
    if (this.loaded && this.db) return this.db;
    const fileExists = existsSync(this.sealedPath);

    // Zero cold-boot disk writes: on read when no sealed file exists yet, return null!
    if (!fileExists && !forWrite) {
      return null;
    }

    if (!this.encryptedStore) {
      throw new UsageHealthPacingError(
        "STORE_LOCKED",
        "UsageHealthPacingStore requires an unlocked EncryptedStore to access usage-health-pacing.enc.",
      );
    }

    let db: DatabaseSync;
    if (fileExists) {
      let plaintext: Buffer | null = null;
      try {
        plaintext = await this.encryptedStore.readEncrypted(USAGE_HEALTH_PACING_SEALED_FILE);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
          throw new UsageHealthPacingError(
            "TAMPER_OR_CORRUPT",
            `Failed to unseal ${USAGE_HEALTH_PACING_SEALED_FILE}: ${withoutSecrets(
              err instanceof Error ? err.message : String(err),
            )}`,
          );
        }
      }
      if (!plaintext) {
        throw new UsageHealthPacingError(
          "TAMPER_OR_CORRUPT",
          "Sealed usage-health-pacing.enc returned empty payload.",
        );
      }
      try {
        db = new DatabaseSync(":memory:");
        db.deserialize(
          new Uint8Array(plaintext.buffer, plaintext.byteOffset, plaintext.byteLength),
        );
        db.exec("PRAGMA secure_delete = ON;");
      } catch (err) {
        throw new UsageHealthPacingError(
          "TAMPER_OR_CORRUPT",
          `Failed to hydrate SQLite from usage-health-pacing.enc: ${err instanceof Error ? err.message : String(err)}`,
        );
      } finally {
        plaintext.fill(0);
      }
    } else {
      db = new DatabaseSync(":memory:");
      db.exec(SCHEMA_SQL);
      this.writeConfigRow(db, this.cachedConfig);
    }

    db.exec(SCHEMA_SQL);
    this.db = db;
    this.loaded = true;
    this.cachedConfig = this.readConfigRow(db);
    return db;
  }

  private async persistDb(db: DatabaseSync): Promise<void> {
    if (!this.encryptedStore) {
      throw new UsageHealthPacingError(
        "STORE_LOCKED",
        "UsageHealthPacingStore requires an unlocked EncryptedStore to seal usage-health-pacing.enc.",
      );
    }
    const serialized = db.serialize();
    try {
      const buf = Buffer.from(serialized.buffer, serialized.byteOffset, serialized.byteLength);
      await this.encryptedStore.writeEncrypted(USAGE_HEALTH_PACING_SEALED_FILE, buf);
    } finally {
      serialized.fill(0);
    }
  }

  private readConfigRow(db: DatabaseSync): UsageHealthPacingConfig {
    const row = db
      .prepare(
        `SELECT epistemic_honesty_enabled, nocturnal_pacing_enabled, nocturnal_start_hour,
                nocturnal_end_hour, daily_intensity_minutes_threshold,
                consecutive_nocturnal_streak_threshold, high_disclosure_turn_threshold,
                social_bridge_nudges_enabled, cooldown_minutes
         FROM pacing_config WHERE id = 1`,
      )
      .get() as Record<string, number> | undefined;
    if (!row) return { ...DEFAULT_USAGE_HEALTH_PACING_CONFIG };
    return UsageHealthPacingConfigSchema.parse({
      epistemicHonestyEnabled: row["epistemic_honesty_enabled"] !== 0,
      nocturnalPacingEnabled: row["nocturnal_pacing_enabled"] !== 0,
      nocturnalStartHour: row["nocturnal_start_hour"] ?? 23,
      nocturnalEndHour: row["nocturnal_end_hour"] ?? 5,
      dailyIntensityMinutesThreshold: row["daily_intensity_minutes_threshold"] ?? 90,
      consecutiveNocturnalStreakThreshold: row["consecutive_nocturnal_streak_threshold"] ?? 3,
      highDisclosureTurnThreshold: row["high_disclosure_turn_threshold"] ?? 6,
      socialBridgeNudgesEnabled: row["social_bridge_nudges_enabled"] !== 0,
      cooldownMinutes: row["cooldown_minutes"] ?? 30,
    });
  }

  private writeConfigRow(db: DatabaseSync, cfg: UsageHealthPacingConfig): void {
    db.prepare(
      `INSERT INTO pacing_config (
         id, epistemic_honesty_enabled, nocturnal_pacing_enabled, nocturnal_start_hour,
         nocturnal_end_hour, daily_intensity_minutes_threshold,
         consecutive_nocturnal_streak_threshold, high_disclosure_turn_threshold,
         social_bridge_nudges_enabled, cooldown_minutes, updated_at_ms
       ) VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         epistemic_honesty_enabled = excluded.epistemic_honesty_enabled,
         nocturnal_pacing_enabled = excluded.nocturnal_pacing_enabled,
         nocturnal_start_hour = excluded.nocturnal_start_hour,
         nocturnal_end_hour = excluded.nocturnal_end_hour,
         daily_intensity_minutes_threshold = excluded.daily_intensity_minutes_threshold,
         consecutive_nocturnal_streak_threshold = excluded.consecutive_nocturnal_streak_threshold,
         high_disclosure_turn_threshold = excluded.high_disclosure_turn_threshold,
         social_bridge_nudges_enabled = excluded.social_bridge_nudges_enabled,
         cooldown_minutes = excluded.cooldown_minutes,
         updated_at_ms = excluded.updated_at_ms`,
    ).run(
      cfg.epistemicHonestyEnabled ? 1 : 0,
      cfg.nocturnalPacingEnabled ? 1 : 0,
      cfg.nocturnalStartHour,
      cfg.nocturnalEndHour,
      cfg.dailyIntensityMinutesThreshold,
      cfg.consecutiveNocturnalStreakThreshold,
      cfg.highDisclosureTurnThreshold,
      cfg.socialBridgeNudgesEnabled ? 1 : 0,
      cfg.cooldownMinutes,
      this.nowMs(),
    );
  }

  async getConfig(): Promise<UsageHealthPacingConfig> {
    const db = await this.ensureDb(false);
    if (!db) return { ...this.cachedConfig };
    this.cachedConfig = this.readConfigRow(db);
    return { ...this.cachedConfig };
  }

  async configure(patch: Partial<UsageHealthPacingConfig>): Promise<UsageHealthPacingConfig> {
    const db = await this.ensureDb(true);
    if (!db) {
      throw new UsageHealthPacingError("STORE_LOCKED", "Encrypted store unavailable.");
    }
    const parsed = UsageHealthPacingConfigSchema.safeParse({
      ...this.cachedConfig,
      ...patch,
    });
    if (!parsed.success) {
      throw new UsageHealthPacingError(
        "INVALID_CONFIG",
        `Invalid usage-health pacing configuration: ${parsed.error.issues.map((i) => i.message).join("; ")}`,
      );
    }
    this.cachedConfig = parsed.data;
    this.writeConfigRow(db, this.cachedConfig);
    await this.persistDb(db);
    return { ...this.cachedConfig };
  }

  private computeNocturnalStreaks(
    db: DatabaseSync,
    sinceMs: number,
  ): { currentStreak: number; maxStreak: number } {
    const rows = db
      .prepare(
        `SELECT DISTINCT day_key FROM usage_sessions
         WHERE ts_ms >= ? AND is_nocturnal = 1 AND disclosure_score >= 0.55
         ORDER BY day_key ASC`,
      )
      .all(sinceMs) as { day_key: string }[];

    if (rows.length === 0) return { currentStreak: 0, maxStreak: 0 };
    let maxStreak = 1;
    let running = 1;
    for (let i = 1; i < rows.length; i += 1) {
      const prev = rows[i - 1]?.day_key ?? "";
      const curr = rows[i]?.day_key ?? "";
      if (daysBetweenDayKeys(prev, curr) === 1) {
        running += 1;
        if (running > maxStreak) maxStreak = running;
      } else {
        running = 1;
      }
    }
    return { currentStreak: running, maxStreak };
  }

  async recordSessionObservation(input: SessionObservationInput): Promise<SessionPacingDecision> {
    const db = await this.ensureDb(true);
    if (!db) {
      throw new UsageHealthPacingError("STORE_LOCKED", "Encrypted store unavailable.");
    }
    const cfg = this.readConfigRow(db);
    const tsMs =
      typeof input.timestampMs === "number" && Number.isFinite(input.timestampMs)
        ? Math.trunc(input.timestampMs)
        : this.nowMs();
    const localHour =
      typeof input.localHour === "number" && Number.isFinite(input.localHour)
        ? ((Math.trunc(input.localHour) % 24) + 24) % 24
        : new Date(tsMs).getHours();
    const dayKey =
      typeof input.dayKey === "string" && /^\d{4}-\d{2}-\d{2}$/.test(input.dayKey)
        ? input.dayKey
        : formatLocalDayKey(tsMs);
    const durationMinutes = Math.max(
      0,
      Math.min(1_440, Number.isFinite(input.durationMinutes) ? input.durationMinutes : 0),
    );
    const turnCount = Math.max(
      0,
      Math.min(10_000, Number.isFinite(input.turnCount) ? Math.trunc(input.turnCount) : 0),
    );
    const disclosureScore = Math.max(
      0,
      Math.min(1, Number.isFinite(input.disclosureScore) ? input.disclosureScore : 0),
    );

    const isNocturnal = isHourInNocturnalWindow(
      localHour,
      cfg.nocturnalStartHour,
      cfg.nocturnalEndHour,
    );
    const isHighDisclosure =
      disclosureScore >= 0.65 ||
      (disclosureScore >= 0.55 && turnCount >= cfg.highDisclosureTurnThreshold);

    const prevTodayRow = db
      .prepare(`SELECT COALESCE(SUM(duration_minutes), 0) AS total FROM usage_sessions WHERE day_key = ?`)
      .get(dayKey) as { total: number } | undefined;
    const todayMinutes = Number(((prevTodayRow?.total ?? 0) + durationMinutes).toFixed(2));

    const sessionId = `uhs_${randomUUID().slice(0, 12)}`;
    // Temporarily insert as non-triggered, compute streak including today, then finalize nudge.
    db.prepare(
      `INSERT INTO usage_sessions (
         id, ts_ms, local_hour, day_key, duration_minutes, turn_count,
         disclosure_score, is_nocturnal, pacing_triggered, nudge_kind
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, 'none')`,
    ).run(
      sessionId,
      tsMs,
      localHour,
      dayKey,
      durationMinutes,
      turnCount,
      disclosureScore,
      isNocturnal ? 1 : 0,
    );

    const since30d = tsMs - 30 * 24 * 60 * 60 * 1_000;
    const { currentStreak } = this.computeNocturnalStreaks(db, since30d);

    let nudgeKind: UsageHealthNudgeKind = "none";
    if (cfg.nocturnalPacingEnabled) {
      if (
        isNocturnal &&
        isHighDisclosure &&
        currentStreak >= cfg.consecutiveNocturnalStreakThreshold
      ) {
        nudgeKind = cfg.socialBridgeNudgesEnabled ? "social_bridge" : "nocturnal_rest";
      } else if (
        isNocturnal &&
        isHighDisclosure &&
        (turnCount >= cfg.highDisclosureTurnThreshold || durationMinutes >= 20)
      ) {
        nudgeKind = "nocturnal_rest";
      } else if (
        todayMinutes >= cfg.dailyIntensityMinutesThreshold &&
        disclosureScore >= 0.55
      ) {
        nudgeKind = cfg.socialBridgeNudgesEnabled && currentStreak >= 2 ? "social_bridge" : "gentle_cooldown";
      }
    }

    const pacingTriggered = nudgeKind !== "none";
    if (pacingTriggered) {
      db.prepare(`UPDATE usage_sessions SET pacing_triggered = 1, nudge_kind = ? WHERE id = ?`).run(
        nudgeKind,
        sessionId,
      );
    }

    await this.persistDb(db);

    return {
      sessionId,
      isNocturnal,
      isHighDisclosure,
      pacingTriggered,
      nudgeKind,
      gentleMessage: buildGentlePacingMessage(nudgeKind, cfg.cooldownMinutes),
      suggestedCooldownMinutes: pacingTriggered ? cfg.cooldownMinutes : 0,
      currentNocturnalStreakDays: currentStreak,
      todayMinutes,
      outboundNetworkBytes: 0,
    };
  }

  async recordGuardAudit(
    violations: readonly FlourishingViolation[],
    action: "rewritten" | "blocked" = "rewritten",
  ): Promise<void> {
    if (violations.length === 0) return;
    const db = await this.ensureDb(true);
    if (!db) {
      throw new UsageHealthPacingError("STORE_LOCKED", "Encrypted store unavailable.");
    }
    const tsMs = this.nowMs();
    const stmt = db.prepare(
      `INSERT INTO guard_audit_events (id, ts_ms, category, rule_id, action) VALUES (?, ?, ?, ?, ?)`,
    );
    for (const v of violations) {
      stmt.run(`fga_${randomUUID().slice(0, 12)}`, tsMs, v.category, v.ruleId, action);
    }
    await this.persistDb(db);
  }

  async getSummary(
    options: { readonly windowDays?: number; readonly redactSensitive?: boolean } = {},
  ): Promise<UsageHealthSummary> {
    const windowDays = Math.max(1, Math.min(365, Math.trunc(options.windowDays ?? 30)));
    const sealedFileExists = existsSync(this.sealedPath);

    if (options.redactSensitive) {
      return {
        openCore: FLOURISHING_GUARD_OPEN_CORE,
        neverPaywalled: FLOURISHING_GUARD_NEVER_PAYWALLED,
        localOnlyZeroTelemetry: true,
        outboundNetworkBytes: 0,
        sealedFile: USAGE_HEALTH_PACING_SEALED_FILE,
        sealedFileExists: false,
        windowDays,
        config: { ...this.cachedConfig },
        totalSessions: 0,
        nocturnalSessions: 0,
        highDisclosureSessions: 0,
        currentNocturnalStreakDays: 0,
        maxNocturnalStreakDays: 0,
        todayMinutes: 0,
        cooldownPacingTriggers: 0,
        socialBridgeNudges: 0,
        guardBlocksTotal: 0,
        guardBlocksByCategory: emptyCategoryCounts(),
        lastNudgeKind: "none",
        lastNudgeAtMs: null,
        researchAnchors: FLOURISHING_RESEARCH_ANCHORS,
      };
    }

    const db = await this.ensureDb(false);
    if (!db) {
      return {
        openCore: FLOURISHING_GUARD_OPEN_CORE,
        neverPaywalled: FLOURISHING_GUARD_NEVER_PAYWALLED,
        localOnlyZeroTelemetry: true,
        outboundNetworkBytes: 0,
        sealedFile: USAGE_HEALTH_PACING_SEALED_FILE,
        sealedFileExists,
        windowDays,
        config: { ...this.cachedConfig },
        totalSessions: 0,
        nocturnalSessions: 0,
        highDisclosureSessions: 0,
        currentNocturnalStreakDays: 0,
        maxNocturnalStreakDays: 0,
        todayMinutes: 0,
        cooldownPacingTriggers: 0,
        socialBridgeNudges: 0,
        guardBlocksTotal: 0,
        guardBlocksByCategory: emptyCategoryCounts(),
        lastNudgeKind: "none",
        lastNudgeAtMs: null,
        researchAnchors: FLOURISHING_RESEARCH_ANCHORS,
      };
    }

    const now = this.nowMs();
    const latestRow = db.prepare(`SELECT MAX(ts_ms) AS max_ts FROM usage_sessions`).get() as
      | { max_ts: number | null }
      | undefined;
    const referenceNow = Math.max(now, latestRow?.max_ts ?? 0);
    const sinceMs = referenceNow - windowDays * 24 * 60 * 60 * 1_000;
    const todayKey = formatLocalDayKey(referenceNow);
    const cfg = this.readConfigRow(db);

    const agg = db
      .prepare(
        `SELECT
           COUNT(*) AS total_sessions,
           COALESCE(SUM(CASE WHEN is_nocturnal = 1 THEN 1 ELSE 0 END), 0) AS nocturnal_sessions,
           COALESCE(SUM(CASE WHEN disclosure_score >= 0.55 THEN 1 ELSE 0 END), 0) AS high_disclosure_sessions,
           COALESCE(SUM(CASE WHEN pacing_triggered = 1 THEN 1 ELSE 0 END), 0) AS pacing_triggers,
           COALESCE(SUM(CASE WHEN nudge_kind = 'social_bridge' THEN 1 ELSE 0 END), 0) AS social_bridge_nudges
         FROM usage_sessions
         WHERE ts_ms >= ?`,
      )
      .get(sinceMs) as Record<string, number> | undefined;

    const todayRow = db
      .prepare(`SELECT COALESCE(SUM(duration_minutes), 0) AS total FROM usage_sessions WHERE day_key = ?`)
      .get(todayKey) as { total: number } | undefined;

    const lastNudgeRow = db
      .prepare(
        `SELECT nudge_kind, ts_ms FROM usage_sessions
         WHERE pacing_triggered = 1 AND ts_ms >= ?
         ORDER BY ts_ms DESC LIMIT 1`,
      )
      .get(sinceMs) as { nudge_kind: UsageHealthNudgeKind; ts_ms: number } | undefined;

    const { currentStreak, maxStreak } = this.computeNocturnalStreaks(db, sinceMs);

    const byCategory = emptyCategoryCounts();
    const auditRows = db
      .prepare(
        `SELECT category, COUNT(*) AS cnt FROM guard_audit_events
         WHERE ts_ms >= ? GROUP BY category`,
      )
      .all(sinceMs) as { category: string; cnt: number }[];
    let guardBlocksTotal = 0;
    for (const r of auditRows) {
      if (r.category in byCategory) {
        const key = r.category as FlourishingViolationCategory;
        byCategory[key] = r.cnt;
        guardBlocksTotal += r.cnt;
      }
    }

    return {
      openCore: FLOURISHING_GUARD_OPEN_CORE,
      neverPaywalled: FLOURISHING_GUARD_NEVER_PAYWALLED,
      localOnlyZeroTelemetry: true,
      outboundNetworkBytes: 0,
      sealedFile: USAGE_HEALTH_PACING_SEALED_FILE,
      sealedFileExists,
      windowDays,
      config: cfg,
      totalSessions: agg?.["total_sessions"] ?? 0,
      nocturnalSessions: agg?.["nocturnal_sessions"] ?? 0,
      highDisclosureSessions: agg?.["high_disclosure_sessions"] ?? 0,
      currentNocturnalStreakDays: currentStreak,
      maxNocturnalStreakDays: maxStreak,
      todayMinutes: Number((todayRow?.total ?? 0).toFixed(2)),
      cooldownPacingTriggers: agg?.["pacing_triggers"] ?? 0,
      socialBridgeNudges: agg?.["social_bridge_nudges"] ?? 0,
      guardBlocksTotal,
      guardBlocksByCategory: byCategory,
      lastNudgeKind: lastNudgeRow?.nudge_kind ?? "none",
      lastNudgeAtMs: lastNudgeRow?.ts_ms ?? null,
      researchAnchors: FLOURISHING_RESEARCH_ANCHORS,
    };
  }

  async resetHistory(): Promise<UsageHealthResetResult> {
    if (!existsSync(this.sealedPath) && !this.db) {
      return {
        ok: true,
        clearedSessions: 0,
        clearedAuditEvents: 0,
        vacuumed: false,
        resealed: false,
      };
    }
    const db = await this.ensureDb(true);
    if (!db) {
      throw new UsageHealthPacingError("STORE_LOCKED", "Encrypted store unavailable.");
    }
    const sessionCountRow = db.prepare(`SELECT COUNT(*) AS cnt FROM usage_sessions`).get() as {
      cnt: number;
    };
    const auditCountRow = db.prepare(`SELECT COUNT(*) AS cnt FROM guard_audit_events`).get() as {
      cnt: number;
    };
    db.exec("PRAGMA secure_delete = ON;");
    db.exec("DELETE FROM usage_sessions; DELETE FROM guard_audit_events; VACUUM;");
    await this.persistDb(db);
    return {
      ok: true,
      clearedSessions: sessionCountRow?.cnt ?? 0,
      clearedAuditEvents: auditCountRow?.cnt ?? 0,
      vacuumed: true,
      resealed: true,
    };
  }
}

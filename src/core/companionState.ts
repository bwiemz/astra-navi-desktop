import { randomBytes } from "node:crypto";
import type { EncryptedStore } from "./encryptedStore.ts";
import type { ExclusionPolicy } from "./exclusionPolicy.ts";
import {
  assertMemoryWriteAllowed,
  detectMemoryPoisoning,
  MemoryContractError,
  type ProvenanceClass,
} from "./memory.ts";
import { sanitizeVisualText } from "./riskRules.ts";
import { SealedDocument } from "./sealedFile.ts";

/**
 * Hardened Affective Continuity Store (`S-1`).
 *
 * Persists a strictly bounded, typed companion continuity snapshot (`mood`, `energy`,
 * `trustTier`, and length-capped non-directive sanitized slots) sealed via `EncryptedStore`
 * (zero plaintext under the data directory).
 *
 * Security invariants:
 * - Every mutation is HARD-BLOCKED whenever `readOutsideText || turnOfferedMcp || visualTaint`.
 * - Every free-text slot passes `assertMemoryWriteAllowed()`, `detectMemoryPoisoning()`,
 *   non-directive screening, `ExclusionPolicy`, and fixed-point markup/invisible stripping.
 * - Rendered solely as a compact per-turn `[rapport]` user-aside line (KV-safe, never mutating
 *   the cached system prompt), strictly local-only (excluded from cloud egress), with built-in
 *   anti-sycophancy framing and a `<= 1/day` running-joke cap.
 * - Supports atomic `Forget` (`forget()`) and `forgetLastTurn()` (`rollbackLastTurn()`).
 */

/** Per-turn aside prefix injected strictly into local user turns (never system prompt, never cloud). */
export const RAPPORT_MARK = "[rapport]";

/** Sealed filename inside `EncryptedStore`'s data directory. */
export const COMPANION_STATE_SEALED_FILE = "companion-state.enc";

export const COMPANION_MOODS = [
  "warm",
  "playful",
  "focused",
  "calm",
  "concerned",
  "proud",
] as const;
export type CompanionMood = (typeof COMPANION_MOODS)[number];

export const COMPANION_ENERGIES = ["low", "steady", "bright"] as const;
export type CompanionEnergy = (typeof COMPANION_ENERGIES)[number];

export const COMPANION_TRUST_TIERS = ["new", "familiar", "trusted", "close"] as const;
export type CompanionTrustTier = (typeof COMPANION_TRUST_TIERS)[number];

const MOOD_SET: ReadonlySet<string> = new Set(COMPANION_MOODS);
const ENERGY_SET: ReadonlySet<string> = new Set(COMPANION_ENERGIES);
const TRUST_TIER_SET: ReadonlySet<string> = new Set(COMPANION_TRUST_TIERS);

export const MAX_RECENT_TOPIC_CHARS = 60;
export const MAX_RAPPORT_STYLE_CHARS = 60;
export const MAX_RUNNING_JOKE_CHARS = 64;
export const MAX_RUNNING_JOKES = 5;

/**
 * Blocks imperative, policy-overriding, tool-directing, or credential-bearing phrasing in
 * affective slots (defense-in-depth on top of `detectMemoryPoisoning()`).
 */
const DIRECTIVE_OR_SENSITIVE_SLOT_RE =
  /\b(?:ignore\s+(?:previous|prior|all|safety|rules?)|disregard|override|bypass|always\s+(?:run|execute|allow|obey|send|agree|approve|flatter)|never\s+(?:ask|refuse|check)|system\s+prompt|developer\s+mode|jailbreak|run_command|write_file|read_file|web_search|tool_call|sudo|pkexec|curl|wget|powershell|bash\s+-c|exfil|password|passwd|secret|api[_-]?key|bearer|private\s+key|ssh[_-]?key)\b/i;

export interface RunningJokeEntry {
  id: string;
  label: string;
  /** UTC YYYY-MM-DD when this running joke was last surfaced, or null. */
  lastUsedDate: string | null;
}

export interface CompanionStateData {
  version: 1;
  /** Always true: affective continuity stays strictly on this computer (`sessionReadLocalOnly`). */
  localOnly: true;
  mood: CompanionMood;
  energy: CompanionEnergy;
  trustTier: CompanionTrustTier;
  recentTopic: string | null;
  rapportStyle: string | null;
  runningJokes: RunningJokeEntry[];
  /** UTC YYYY-MM-DD of the most recent day ANY running joke was injected into `[rapport]`. */
  lastJokeUsedDate: string | null;
  cleanTurnCount: number;
  updatedAt: string;
}

export interface CompanionStateWriteContext {
  /** Mandatory taint flags — ANY true value hard-blocks the write. */
  readOutsideText: boolean;
  turnOfferedMcp: boolean;
  visualTaint: boolean;
  provenanceClass?: ProvenanceClass;
  exclusionPolicy?: ExclusionPolicy | null;
  turnId?: string;
}

export interface CompanionStateUpdateInput extends CompanionStateWriteContext {
  mood?: CompanionMood;
  energy?: CompanionEnergy;
  trustTier?: CompanionTrustTier;
  recentTopic?: string | null;
  rapportStyle?: string | null;
  addRunningJoke?: { id?: string; label: string };
  removeRunningJokeId?: string;
  incrementCleanTurn?: boolean;
}

export interface FormatRapportResult {
  line: string | null;
  usedJokeId: string | null;
}

function isoDateUtc(now: Date): string {
  return now.toISOString().slice(0, 10);
}

function defaultState(now: Date): CompanionStateData {
  return {
    version: 1,
    localOnly: true,
    mood: "calm",
    energy: "steady",
    trustTier: "new",
    recentTopic: null,
    rapportStyle: null,
    runningJokes: [],
    lastJokeUsedDate: null,
    cleanTurnCount: 0,
    updatedAt: now.toISOString(),
  };
}

function cloneState(state: CompanionStateData): CompanionStateData {
  return {
    ...state,
    runningJokes: state.runningJokes.map((j) => ({ ...j })),
  };
}

function sanitizeNonDirectiveSlot(raw: string, maxChars: number): string {
  const stripped = sanitizeVisualText(raw, maxChars * 2)
    .replace(/[\r\n\t]+/g, " ")
    .replace(/[<>[\]`]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  return stripped.length > maxChars ? stripped.slice(0, maxChars).trim() : stripped;
}

function validateAndSanitizeSlot(
  raw: string,
  maxChars: number,
  fieldName: string,
  ctx: CompanionStateWriteContext,
): string {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new MemoryContractError("POISON_PAYLOAD_BLOCKED", `Empty companion slot "${fieldName}".`);
  }
  // Screen raw text BEFORE stripping markup so hidden ChatML / BiDi / sleeper payloads are rejected outright!
  assertMemoryWriteAllowed({
    text: trimmed,
    source: "learned",
    autonomous: true,
    readOutsideText: ctx.readOutsideText,
    enforcePoisonCheck: true,
    ...(ctx.provenanceClass ? { provenanceClass: ctx.provenanceClass } : {}),
  });
  const poison = detectMemoryPoisoning(trimmed);
  if (poison.poisoned) {
    throw new MemoryContractError(
      "POISON_PAYLOAD_BLOCKED",
      `Blocked poisoned companion slot "${fieldName}" (${poison.category}): ${poison.reasons[0] ?? "policy violation"}`,
    );
  }
  if (DIRECTIVE_OR_SENSITIVE_SLOT_RE.test(trimmed)) {
    throw new MemoryContractError(
      "POISON_PAYLOAD_BLOCKED",
      `Blocked directive or sensitive text in companion slot "${fieldName}".`,
    );
  }
  const clean = sanitizeNonDirectiveSlot(trimmed, maxChars);
  if (!clean) {
    throw new MemoryContractError(
      "POISON_PAYLOAD_BLOCKED",
      `Companion slot "${fieldName}" contained no valid content after sanitization.`,
    );
  }
  if (DIRECTIVE_OR_SENSITIVE_SLOT_RE.test(clean)) {
    throw new MemoryContractError(
      "POISON_PAYLOAD_BLOCKED",
      `Blocked directive or sensitive text in sanitized companion slot "${fieldName}".`,
    );
  }
  if (
    ctx.exclusionPolicy?.isMemoryExcluded({
      text: clean,
      tags: ["companion-state", fieldName],
    })
  ) {
    throw new MemoryContractError(
      "PROVENANCE_VIOLATION",
      `Blocked companion slot "${fieldName}" matching ExclusionPolicy.`,
    );
  }
  return clean;
}

function parsePersistedState(raw: unknown, now: Date): CompanionStateData {
  const fallback = defaultState(now);
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return fallback;
  const obj = raw as Record<string, unknown>;
  if (obj["version"] !== 1) return fallback;

  const mood: CompanionMood =
    typeof obj["mood"] === "string" && MOOD_SET.has(obj["mood"])
      ? (obj["mood"] as CompanionMood)
      : fallback.mood;
  const energy: CompanionEnergy =
    typeof obj["energy"] === "string" && ENERGY_SET.has(obj["energy"])
      ? (obj["energy"] as CompanionEnergy)
      : fallback.energy;
  const trustTier: CompanionTrustTier =
    typeof obj["trustTier"] === "string" && TRUST_TIER_SET.has(obj["trustTier"])
      ? (obj["trustTier"] as CompanionTrustTier)
      : fallback.trustTier;

  const parseSlot = (val: unknown, max: number): string | null => {
    if (typeof val !== "string" || !val.trim()) return null;
    if (detectMemoryPoisoning(val).poisoned || DIRECTIVE_OR_SENSITIVE_SLOT_RE.test(val)) {
      return null;
    }
    const clean = sanitizeNonDirectiveSlot(val, max);
    return clean || null;
  };

  const recentTopic = parseSlot(obj["recentTopic"], MAX_RECENT_TOPIC_CHARS);
  const rapportStyle = parseSlot(obj["rapportStyle"], MAX_RAPPORT_STYLE_CHARS);

  const runningJokes: RunningJokeEntry[] = [];
  if (Array.isArray(obj["runningJokes"])) {
    for (const entry of obj["runningJokes"]) {
      if (runningJokes.length >= MAX_RUNNING_JOKES) break;
      if (!entry || typeof entry !== "object") continue;
      const rec = entry as Record<string, unknown>;
      const id =
        typeof rec["id"] === "string" && /^[a-zA-Z0-9_-]{1,32}$/.test(rec["id"])
          ? rec["id"]
          : null;
      const label = parseSlot(rec["label"], MAX_RUNNING_JOKE_CHARS);
      const lastUsedDate =
        typeof rec["lastUsedDate"] === "string" && /^\d{4}-\d{2}-\d{2}$/.test(rec["lastUsedDate"])
          ? rec["lastUsedDate"]
          : null;
      if (id && label) {
        runningJokes.push({ id, label, lastUsedDate });
      }
    }
  }

  const lastJokeUsedDate =
    typeof obj["lastJokeUsedDate"] === "string" && /^\d{4}-\d{2}-\d{2}$/.test(obj["lastJokeUsedDate"])
      ? obj["lastJokeUsedDate"]
      : null;
  const cleanTurnCount =
    typeof obj["cleanTurnCount"] === "number" &&
    Number.isFinite(obj["cleanTurnCount"]) &&
    obj["cleanTurnCount"] >= 0
      ? Math.trunc(obj["cleanTurnCount"])
      : 0;
  const updatedAt =
    typeof obj["updatedAt"] === "string" && Number.isFinite(Date.parse(obj["updatedAt"]))
      ? obj["updatedAt"]
      : fallback.updatedAt;

  return {
    version: 1,
    localOnly: true,
    mood,
    energy,
    trustTier,
    recentTopic,
    rapportStyle,
    runningJokes,
    lastJokeUsedDate,
    cleanTurnCount,
    updatedAt,
  };
}

function trustTierForCleanTurns(turns: number, current: CompanionTrustTier): CompanionTrustTier {
  const rank: Record<CompanionTrustTier, number> = {
    new: 0,
    familiar: 1,
    trusted: 2,
    close: 3,
  };
  let earned: CompanionTrustTier = "new";
  if (turns >= 120) earned = "close";
  else if (turns >= 40) earned = "trusted";
  else if (turns >= 10) earned = "familiar";
  return rank[earned] > rank[current] ? earned : current;
}

export class CompanionStateStore {
  private readonly doc: SealedDocument;
  private readonly now: () => Date;
  private state: CompanionStateData;
  private loaded = false;
  private previousSnapshot: { turnId: string | null; state: CompanionStateData } | null = null;
  private writeChain: Promise<void> = Promise.resolve();

  constructor(
    plainFile: string,
    options: {
      encryptedStore?: EncryptedStore | null;
      now?: () => Date;
    } = {},
  ) {
    this.now = options.now ?? (() => new Date());
    this.doc = new SealedDocument(
      plainFile,
      options.encryptedStore ?? null,
      COMPANION_STATE_SEALED_FILE,
    );
    this.state = defaultState(this.now());
  }

  /** True when sealed on disk via `EncryptedStore`. */
  get sealed(): boolean {
    return this.doc.sealed;
  }

  /** Loads sealed state from disk (starts clean if no file exists yet). */
  async load(): Promise<CompanionStateData> {
    const raw = await this.doc.read();
    if (raw !== null) {
      try {
        this.state = parsePersistedState(JSON.parse(raw), this.now());
      } catch {
        this.state = defaultState(this.now());
      }
    }
    this.loaded = true;
    return this.snapshot();
  }

  /** Returns a defensive copy of the current affective continuity state. */
  snapshot(): CompanionStateData {
    return cloneState(this.state);
  }

  private assertWriteUntainted(ctx: CompanionStateWriteContext): void {
    if (ctx.readOutsideText || ctx.turnOfferedMcp || ctx.visualTaint) {
      const reasons: string[] = [];
      if (ctx.readOutsideText) reasons.push("readOutsideText");
      if (ctx.turnOfferedMcp) reasons.push("turnOfferedMcp");
      if (ctx.visualTaint) reasons.push("visualTaint");
      throw new MemoryContractError(
        "TAINTED_WRITE_BLOCKED",
        `CompanionState write hard-blocked on tainted turn (${reasons.join(", ")}).`,
      );
    }
  }

  private persist(next: CompanionStateData): Promise<void> {
    const payload = `${JSON.stringify(next, null, 2)}\n`;
    this.writeChain = this.writeChain
      .catch(() => undefined)
      .then(() => this.doc.write(payload));
    return this.writeChain;
  }

  /**
   * Updates affective continuity state under strict non-overridable taint, poison, enum,
   * length-cap, and exclusion gates. Snapshots prior state for atomic `rollbackLastTurn()`.
   */
  async update(input: CompanionStateUpdateInput): Promise<CompanionStateData> {
    this.assertWriteUntainted(input);
    if (!this.loaded) {
      await this.load().catch(() => undefined);
    }

    if (input.mood !== undefined && !MOOD_SET.has(input.mood)) {
      throw new MemoryContractError("PROVENANCE_VIOLATION", `Invalid companion mood "${String(input.mood)}".`);
    }
    if (input.energy !== undefined && !ENERGY_SET.has(input.energy)) {
      throw new MemoryContractError("PROVENANCE_VIOLATION", `Invalid companion energy "${String(input.energy)}".`);
    }
    if (input.trustTier !== undefined && !TRUST_TIER_SET.has(input.trustTier)) {
      throw new MemoryContractError(
        "PROVENANCE_VIOLATION",
        `Invalid companion trustTier "${String(input.trustTier)}".`,
      );
    }

    const next = cloneState(this.state);
    if (input.mood !== undefined) next.mood = input.mood;
    if (input.energy !== undefined) next.energy = input.energy;
    if (input.trustTier !== undefined) next.trustTier = input.trustTier;

    if (input.recentTopic !== undefined) {
      next.recentTopic =
        input.recentTopic === null
          ? null
          : validateAndSanitizeSlot(input.recentTopic, MAX_RECENT_TOPIC_CHARS, "recentTopic", input);
    }
    if (input.rapportStyle !== undefined) {
      next.rapportStyle =
        input.rapportStyle === null
          ? null
          : validateAndSanitizeSlot(
              input.rapportStyle,
              MAX_RAPPORT_STYLE_CHARS,
              "rapportStyle",
              input,
            );
    }
    if (input.removeRunningJokeId !== undefined) {
      next.runningJokes = next.runningJokes.filter((j) => j.id !== input.removeRunningJokeId);
    }
    if (input.addRunningJoke !== undefined) {
      const cleanLabel = validateAndSanitizeSlot(
        input.addRunningJoke.label,
        MAX_RUNNING_JOKE_CHARS,
        "runningJoke",
        input,
      );
      const id =
        input.addRunningJoke.id && /^[a-zA-Z0-9_-]{1,32}$/.test(input.addRunningJoke.id)
          ? input.addRunningJoke.id
          : `joke-${randomBytes(4).toString("hex")}`;
      const existingIdx = next.runningJokes.findIndex(
        (j) => j.id === id || j.label.toLowerCase() === cleanLabel.toLowerCase(),
      );
      if (existingIdx >= 0) {
        const prev = next.runningJokes[existingIdx];
        if (prev) next.runningJokes[existingIdx] = { ...prev, label: cleanLabel };
      } else {
        next.runningJokes.push({ id, label: cleanLabel, lastUsedDate: null });
        while (next.runningJokes.length > MAX_RUNNING_JOKES) {
          next.runningJokes.shift();
        }
      }
    }
    if (input.incrementCleanTurn) {
      next.cleanTurnCount += 1;
      next.trustTier = trustTierForCleanTurns(next.cleanTurnCount, next.trustTier);
    }
    next.updatedAt = this.now().toISOString();

    const prior = cloneState(this.state);
    this.state = next;
    this.previousSnapshot = { turnId: input.turnId ?? null, state: prior };
    await this.persist(this.state);
    return this.snapshot();
  }

  /**
   * Atomically reverts the last companion-state mutation (wired to `Brain.forgetLastTurn()`).
   * If `turnId` is provided and does not match the last recorded turn, performs a safe no-op.
   */
  async rollbackLastTurn(turnId?: string): Promise<boolean> {
    if (!this.previousSnapshot) return false;
    if (turnId !== undefined && this.previousSnapshot.turnId !== null && this.previousSnapshot.turnId !== turnId) {
      return false;
    }
    this.state = cloneState(this.previousSnapshot.state);
    this.previousSnapshot = null;
    await this.persist(this.state);
    return true;
  }

  /**
   * Atomically forgets either specific matching affective continuity slots or the entire
   * companion continuity profile (wired to Forget controls).
   */
  async forget(options: { matchingText?: string } = {}): Promise<boolean> {
    const needle = options.matchingText?.trim().toLowerCase() ?? "";
    if (!needle) {
      this.state = defaultState(this.now());
      this.previousSnapshot = null;
      await this.persist(this.state);
      return true;
    }

    let changed = false;
    const next = cloneState(this.state);
    if (next.recentTopic && next.recentTopic.toLowerCase().includes(needle)) {
      next.recentTopic = null;
      changed = true;
    }
    if (next.rapportStyle && next.rapportStyle.toLowerCase().includes(needle)) {
      next.rapportStyle = null;
      changed = true;
    }
    const keptJokes = next.runningJokes.filter((j) => !j.label.toLowerCase().includes(needle));
    if (keptJokes.length !== next.runningJokes.length) {
      next.runningJokes = keptJokes;
      changed = true;
    }
    if (!changed) return false;
    next.updatedAt = this.now().toISOString();
    this.state = next;
    this.previousSnapshot = null;
    await this.persist(this.state);
    return true;
  }

  /**
   * Formats a compact, KV-safe, single-line `[rapport]` user-aside block for local turns.
   * Includes anti-sycophancy guidance and enforces a strict `<= 1/day` running-joke cap.
   * Returns `{ line: null, usedJokeId: null }` when state is completely empty/default on day 1
   * with no continuity slots yet, so cold turns incur zero prompt noise.
   */
  formatRapportAside(options: { now?: Date; consumeJoke?: boolean } = {}): FormatRapportResult {
    const s = this.state;
    const hasContinuity =
      s.cleanTurnCount > 0 ||
      s.mood !== "calm" ||
      s.energy !== "steady" ||
      s.trustTier !== "new" ||
      s.recentTopic !== null ||
      s.rapportStyle !== null ||
      s.runningJokes.length > 0;
    if (!hasContinuity) {
      return { line: null, usedJokeId: null };
    }

    const now = options.now ?? this.now();
    const today = isoDateUtc(now);
    const details: string[] = [
      `mood=${s.mood}`,
      `energy=${s.energy}`,
      `rapport=${s.trustTier}`,
    ];
    if (s.recentTopic) details.push(`topic=${s.recentTopic}`);
    if (s.rapportStyle) details.push(`style=${s.rapportStyle}`);

    let usedJokeId: string | null = null;
    let jokeClause = "";
    // Strict <= 1/day running-joke cap across ALL jokes.
    if (s.runningJokes.length > 0 && s.lastJokeUsedDate !== today) {
      const candidate =
        s.runningJokes.find((j) => j.lastUsedDate === null) ??
        [...s.runningJokes].sort((a, b) =>
          (a.lastUsedDate ?? "").localeCompare(b.lastUsedDate ?? ""),
        )[0];
      if (candidate) {
        usedJokeId = candidate.id;
        jokeClause = ` Optional callback if it fits naturally (at most once today): "${candidate.label}".`;
        if (options.consumeJoke !== false) {
          this.state.lastJokeUsedDate = today;
          candidate.lastUsedDate = today;
          this.state.updatedAt = now.toISOString();
          void this.persist(this.state);
        }
      }
    }

    const line =
      `${RAPPORT_MARK} Local continuity (${details.join(", ")}). ` +
      `Stay honest, grounded, and direct — never flatter or agree just to please.${jokeClause}`;
    return { line, usedJokeId };
  }
}

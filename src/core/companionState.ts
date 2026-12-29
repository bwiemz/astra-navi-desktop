import { randomBytes } from "node:crypto";
import type { EncryptedStore } from "./encryptedStore.ts";
import type { LiveSurfaceExcerpt, LiveSurfacePreview, LiveSurfacePurgeResult } from "./erasureLiveSurfaces.ts";
import type { ExclusionPolicy } from "./exclusionPolicy.ts";
import {
  assertMemoryWriteAllowed,
  detectMemoryPoisoning,
  MemoryContractError,
  type ProvenanceClass,
} from "./memory.ts";
import { compileErasureTokenMatcher, cutTermLength, savedTextMatches } from "./memory/policy.ts";
import { sanitizeVisualText } from "./riskRules.ts";
import {
  leftAfterErase,
  RetryWhenFree,
  SealedDocument,
  type KeptAsideErasure,
} from "./sealedFile.ts";
import { withoutSecrets } from "./secrets.ts";
import { speaksOfALanguage } from "./writtenIn.ts";

const COMPANION_LOAD_RETRY_DELAYS_MS = [100, 250, 500, 1_000, 2_000, 5_000, 10_000, 30_000] as const;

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

const RAPPORT_OPENING = "Local continuity (";

/**
 * Closes what a `[rapport]` line says of him and begins its fixed end. The slots before it are
 * free text (a topic may hold brackets, commas and line breaks), so a reader looks for this.
 */
export const RAPPORT_MANNER =
  "). Stay honest, grounded, and direct — never flatter or agree just to please. Respect their hours; never lecture about rest unless they say they are tired.";

const RAPPORT_CALLBACK = ' Optional callback if it fits naturally (at most once today): "';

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
export const MAX_RECENT_HIGHLIGHTS = 5;
export const MAX_HIGHLIGHT_CHARS = 64;
export const DEFAULT_HIGHLIGHT_TTL_DAYS = 7;

export const COMPANION_HIGHLIGHT_KINDS = ["win", "frustration", "milestone"] as const;
export type CompanionHighlightKind = (typeof COMPANION_HIGHLIGHT_KINDS)[number];
const HIGHLIGHT_KIND_SET: ReadonlySet<string> = new Set(COMPANION_HIGHLIGHT_KINDS);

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

export interface CompanionHighlightEntry {
  id: string;
  kind: CompanionHighlightKind;
  summary: string;
  recordedAt: string;
  expiresAt: string;
}

/** Strict enum-only stage presence payload for the 3D/2D Stage bridge (NEVER includes free-text). */
export interface StagePresenceEnums {
  mood: CompanionMood;
  energy: CompanionEnergy;
  trustTier: CompanionTrustTier;
}

/** Sanitized, encrypted-peer-only sync payload for `C-3` pairwise LAN/Tailscale sync (never cloud). */
export interface CompanionStateSyncPayload {
  version: 1;
  scope: "paired-peer-only";
  cloudEgressBlocked: true;
  mood: CompanionMood;
  energy: CompanionEnergy;
  trustTier: CompanionTrustTier;
  recentTopic: string | null;
  rapportStyle: string | null;
  recentHighlights: CompanionHighlightEntry[];
  runningJokes: RunningJokeEntry[];
  lastJokeUsedDate: string | null;
  cleanTurnCount: number;
  updatedAt: string;
}

export interface CompanionStatePeerMergeResult {
  merged: boolean;
  changed: boolean;
  rejectedReason?: string;
  rejectedSlots: string[];
  state: CompanionStateData;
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
  recentHighlights: CompanionHighlightEntry[];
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
  audioTaint?: boolean;
  contextPulseTaint?: boolean;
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
  addHighlight?: {
    id?: string;
    kind: CompanionHighlightKind;
    summary: string;
    ttlDays?: number;
  };
  removeHighlightId?: string;
  addRunningJoke?: { id?: string; label: string };
  removeRunningJokeId?: string;
  incrementCleanTurn?: boolean;
}

export interface CleanTurnSynthesisInput extends CompanionStateWriteContext {
  /** Owner's own raw message text from a clean untainted turn. */
  ownerText: string;
  /** Optional model reply text (screened for poisoning; never trusted when any taint is active). */
  replyText?: string;
  /** Optional vocal tone label from pure-CPU prosody analysis. */
  vocalTone?: string;
  /** Running joke explicitly confirmed by the human owner (never auto-invented). */
  confirmedRunningJoke?: { id?: string; label: string } | null;
  highlightTtlDays?: number;
  now?: Date;
}

export interface CleanTurnSynthesisResult {
  allowed: boolean;
  blockedReason?: string;
  blockedFlags?: string[];
  patch: CompanionStateUpdateInput | null;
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
    recentHighlights: [],
    runningJokes: [],
    lastJokeUsedDate: null,
    cleanTurnCount: 0,
    updatedAt: now.toISOString(),
  };
}

function cloneState(state: CompanionStateData): CompanionStateData {
  return {
    ...state,
    recentHighlights: state.recentHighlights.map((h) => ({ ...h })),
    runningJokes: state.runningJokes.map((j) => ({ ...j })),
  };
}

function sanitizeNonDirectiveSlot(raw: string, maxChars: number): string {
  const scrubbed = withoutSecrets(raw);
  const stripped = sanitizeVisualText(scrubbed, maxChars * 2)
    .replace(/[\r\n\t]+/g, " ")
    .replace(/[<>[\]`]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  return stripped.length > maxChars ? stripped.slice(0, maxChars).trim() : stripped;
}

function activeTaintFlags(ctx: CompanionStateWriteContext): string[] {
  const reasons: string[] = [];
  if (ctx.readOutsideText) reasons.push("readOutsideText");
  if (ctx.turnOfferedMcp) reasons.push("turnOfferedMcp");
  if (ctx.visualTaint) reasons.push("visualTaint");
  if (ctx.audioTaint === true) reasons.push("audioTaint");
  if (ctx.contextPulseTaint === true) reasons.push("contextPulseTaint");
  return reasons;
}

function pruneExpiredHighlights(
  highlights: readonly CompanionHighlightEntry[],
  now: Date,
): CompanionHighlightEntry[] {
  const nowMs = now.getTime();
  return highlights
    .filter((entry) => {
      const expMs = Date.parse(entry.expiresAt);
      return Number.isFinite(expMs) && expMs > nowMs;
    })
    .slice(-MAX_RECENT_HIGHLIGHTS)
    .map((entry) => ({ ...entry }));
}

const WIN_CUE_RE =
  /\b(?:shipped|merged|landed|deployed|released|nailed|fixed(?:\s+it|\s+the)?|solved|passed|got\s+it\s+working|finally\s+works?|wrapped\s+up|finished|milestone|crushed\s+it)\b|(?:完了|直った|解決した|リリースした|出荷した|マージした|合格した|搞定了|修好了|上线了|发布了|通过了|合并了)/i;

const FRUSTRATION_CUE_RE =
  /\b(?:debugging|stuck\s+on|broken|still\s+failing|failing|crashed?|crash|segfault|flaky|annoying|frustrat(?:ed|ing)|headache|nightmare|pain\s+in|won't\s+compile|error\s+in|blocked\s+on)\b|(?:デバッグ|バグ|詰まった|動かない|壊れた|エラー|报错|卡住了|崩溃|调试|修不好)/i;

const TIRED_CUE_RE =
  /\b(?:exhausted|burnt\s*out|burned\s*out|drained|so\s+tired|worn\s+out|low\s+energy|sleepy)\b|(?:疲れた|クタクタ|眠い|好累|累死了|精疲力尽)/i;

const FOCUSED_CUE_RE =
  /\b(?:working\s+on|building|implementing|refactoring|optimizing|writing|testing|designing|profiling|benchmarking|investigating)\b|(?:作業中|実装中|リファクタ|検証中|开发中|重构|测试中)/i;

const PLAYFUL_CUE_RE =
  /\b(?:haha|hehe|lol|lmao|hilarious|funny|joke|banter|cheeky|plot\s+twist)\b|(?:笑|www|面白い|哈哈|搞笑)/i;

const WARM_CUE_RE =
  /\b(?:thank\s+you|thanks|appreciate|grateful|glad|nice\s+work|awesome\s+job|you're\s+the\s+best)\b|(?:ありがとう|助かった|感謝|谢谢|感谢|太棒了)/i;

const PHRASE_OPENING =
  "(?:shipped|merged|landed|deployed|released|fixed|solved|debugging|stuck\\s+on|building|refactoring|implementing|testing|working\\s+on)\\s";
const MAX_PHRASE_REST = 48;
const HIGHLIGHT_PHRASE_RE = new RegExp(
  `\\b(${PHRASE_OPENING}+[\\p{L}\\p{M}\\p{N}#._:/'’ -]{2,${MAX_PHRASE_REST}})`,
  "iu",
);

const OPENS_A_PHRASE_RE = new RegExp(`^${PHRASE_OPENING}`, "i");
/** The characters a phrase could have in versions that ended it at any other ("Zoë", "O'Hara"). */
const OLD_PHRASE_CHAR_RE = /[A-Za-z0-9#._:/ -]/;
/** The shortest slot a phrase's limit can have cut, and the shortest a slot's own limit can. */
const SHORTEST_CUT_PHRASE = "fixed ".length + MAX_PHRASE_REST - 1;
const SHORTEST_CUT_SLOT = MAX_RECENT_TOPIC_CHARS - 1;

/**
 * What a `[rapport]` line says of him: its topic, style, recent moments and callback, one entry
 * each. A line that is not built as `formatRapportAside` builds it is returned whole.
 */
export function rapportSlots(line: string): string[] {
  const said = line.startsWith(RAPPORT_MARK) ? line.slice(RAPPORT_MARK.length).trim() : line;
  const end = said.lastIndexOf(RAPPORT_MANNER);
  if (!said.startsWith(RAPPORT_OPENING) || end === -1) {
    return [said.replace(/^Local continuity \((?:(?:mood|energy|rapport)=\w+(?:, )?)*/, "")];
  }
  const slots = said
    .slice(RAPPORT_OPENING.length, end)
    .replace(/^mood=\w+, energy=\w+, rapport=\w+(?:, )?/, "")
    .split(
      /(?:^|, )(?:topic|style)=|(?:^|, )recent=(?:win|frustration|milestone):|; (?:win|frustration|milestone):/,
    );
  const after = said.slice(end + RAPPORT_MANNER.length);
  if (after.startsWith(RAPPORT_CALLBACK)) {
    slots.push(after.slice(RAPPORT_CALLBACK.length).replace(/"\.$/, ""));
  } else {
    slots.push(after);
  }
  return slots.filter((slot) => slot.trim() !== "");
}

/** Whether a slot was cut off inside a term: it ends with the beginning of it. */
function endsInsideTerm(slot: string, token: string): boolean {
  const said = slot.trim();
  const phrase = OPENS_A_PHRASE_RE.test(said);
  const full = said.length >= (phrase ? SHORTEST_CUT_PHRASE : SHORTEST_CUT_SLOT);
  if (!phrase && !full) return false;
  const length = cutTermLength(said, token);
  if (length < 2) return false;
  const cjk = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u.test(token);
  if (full && (cjk || length >= 3)) return true;
  return phrase && !OLD_PHRASE_CHAR_RE.test(token[length] ?? "");
}

/** The texts her slots keep of a message of his: a recent moment, and the topic. */
export function companionSlotsOf(message: string): string[] {
  const slots = [MAX_HIGHLIGHT_CHARS, MAX_RECENT_TOPIC_CHARS].map((chars) =>
    extractConciseTopicOrHighlight(message, chars),
  );
  return slots.filter((slot) => slot !== null);
}

/**
 * Whether what she keeps in a slot holds a term that is erased: the term, the beginning of one
 * it was cut off in, or words taken from a message that is erased (`erasedTexts`).
 */
export function slotHoldsErased(
  slot: string,
  matcher: { readonly tokens: readonly string[]; matches(haystack: string): boolean },
  erasedTexts: readonly string[] = [],
): boolean {
  if (matcher.matches(slot) || matcher.tokens.some((token) => endsInsideTerm(slot, token))) {
    return true;
  }
  const said = slot.trim().toLowerCase();
  return (
    said.length >= 3 &&
    erasedTexts.some(
      (text) =>
        extractConciseTopicOrHighlight(text, MAX_HIGHLIGHT_CHARS)?.toLowerCase().startsWith(said) ===
        true,
    )
  );
}

/** The parts of a companion state that hold words of his, as they are in a saved file. */
export interface CompanionSlots {
  recentTopic?: string | null;
  rapportStyle?: string | null;
  recentHighlights?: { id?: string; summary?: string; recordedAt?: string }[];
  runningJokes?: { id?: string; label?: string }[];
}

/** Whether a slot holds what is erased, given its text and, for a recent moment, when it was noted. */
type SlotHolds = (slot: string, notedAt?: string) => boolean;

/** A copy of `state` without each slot that `holds` what is erased, and what those were. */
export function eraseCompanionSlots<T extends CompanionSlots>(
  state: T,
  holds: SlotHolds,
): { next: T; count: number; excerpts: LiveSurfaceExcerpt[] } {
  const next = { ...state };
  const excerpts: LiveSurfaceExcerpt[] = [];
  let count = 0;
  const gone = (id: string, slot: string | null | undefined, notedAt?: string): boolean => {
    if (!slot || !holds(slot, notedAt)) return false;
    count += 1;
    if (excerpts.length < 5) {
      excerpts.push({
        surface: "companion_state",
        id: `companion:${id}`,
        snippet: withoutSecrets(slot.replace(/\s+/g, " ").trim()).slice(0, 120),
      });
    }
    return true;
  };
  if (gone("recentTopic", next.recentTopic)) next.recentTopic = null;
  if (gone("rapportStyle", next.rapportStyle)) next.rapportStyle = null;
  if (Array.isArray(next.recentHighlights)) {
    next.recentHighlights = next.recentHighlights.filter(
      (h) => !gone(`highlight:${h.id}`, h.summary, h.recordedAt),
    );
  }
  if (Array.isArray(next.runningJokes)) {
    next.runningJokes = next.runningJokes.filter((j) => !gone(`joke:${j.id}`, j.label));
  }
  return { next, count, excerpts };
}

const PULSE_SMUGGLE_RE = /\[context-pulse[^\]]*\]|<\/?untrusted_context[^>]*>/i;

const BARE_GREETING_OR_ACK_RE =
  /^(?:hi|hello|hey|yo|sup|howdy|good\s+(?:morning|afternoon|evening|night)|morning|evening|thanks|thank\s+you|thx|ok|okay|sure|yep|yeah|yes|no|nope|got\s+it|sounds\s+good)(?:\s+(?:there|astra|buddy|friend|again))?[.!?,\s]*$/i;

function trimTrailingPunctuation(raw: string): string {
  let end = raw.length;
  while (end > 0) {
    const ch = raw[end - 1];
    if (ch === "." || ch === "," || ch === "!" || ch === "?" || ch === ";" || ch === ":") {
      end -= 1;
    } else {
      break;
    }
  }
  return end === raw.length ? raw : raw.slice(0, end);
}

function extractConciseTopicOrHighlight(rawOwnerText: string, maxChars: number): string | null {
  if (BARE_GREETING_OR_ACK_RE.test(rawOwnerText.trim())) {
    return null;
  }
  const firstSentence =
    rawOwnerText
      .split(/(?<=[.!?。！？])\s*|\n+/)
      .map((part) => part.trim())
      .find((part) => part.length > 0) ?? rawOwnerText.trim();
  const phraseMatch = HIGHLIGHT_PHRASE_RE.exec(firstSentence);
  const candidate = phraseMatch?.[1]
    ? trimTrailingPunctuation(phraseMatch[1]).trim()
    : trimTrailingPunctuation(
        firstSentence.replace(
          /^(?:hey\s+astra[,!\s]*|astra[,!\s]*|i(?:'m|\s+am|\s+just|'ve)?\s+|we(?:'re|\s+just|'ve)?\s+|just\s+)/i,
          "",
        ),
      ).trim();
  const clean = sanitizeNonDirectiveSlot(candidate, maxChars);
  return clean.length >= 3 ? clean : null;
}

/**
 * Pure, typed, non-directive affective synthesis for clean turns (`SA-2`).
 *
 * Security invariants:
 * - Strictly BLOCKED whenever ANY taint flag (`readOutsideText`, `visualTaint`, `audioTaint`,
 *   `contextPulseTaint`, `turnOfferedMcp`) is active.
 * - Poison-screened via `detectMemoryPoisoning`, directive regex, pulse-smuggle guard,
 *   and `ExclusionPolicy` BEFORE emitting any update patch.
 * - Running jokes are ONLY accepted when explicitly user-confirmed (`confirmedRunningJoke`).
 */
export function synthesizeCleanTurnCompanionUpdate(
  input: CleanTurnSynthesisInput,
): CleanTurnSynthesisResult {
  const blockedFlags = activeTaintFlags(input);
  if (blockedFlags.length > 0) {
    return {
      allowed: false,
      blockedReason: "TAINTED_WRITE_BLOCKED",
      blockedFlags,
      patch: null,
    };
  }

  const ownerText = input.ownerText.trim();
  if (!ownerText) {
    return {
      allowed: false,
      blockedReason: "EMPTY_OWNER_TEXT",
      patch: null,
    };
  }

  const textsToScreen = [ownerText];
  if (input.replyText?.trim()) textsToScreen.push(input.replyText.trim());
  if (input.confirmedRunningJoke?.label?.trim()) {
    textsToScreen.push(input.confirmedRunningJoke.label.trim());
  }

  for (const text of textsToScreen) {
    if (PULSE_SMUGGLE_RE.test(text)) {
      return {
        allowed: false,
        blockedReason: "TAINTED_WRITE_BLOCKED",
        blockedFlags: ["contextPulseMarker"],
        patch: null,
      };
    }
    if (detectMemoryPoisoning(text).poisoned || DIRECTIVE_OR_SENSITIVE_SLOT_RE.test(text)) {
      return {
        allowed: false,
        blockedReason: "POISON_PAYLOAD_BLOCKED",
        patch: null,
      };
    }
    if (
      input.exclusionPolicy?.isMemoryExcluded({
        text,
        tags: ["companion-state", "synthesis"],
      })
    ) {
      return {
        allowed: false,
        blockedReason: "PROVENANCE_VIOLATION",
        patch: null,
      };
    }
  }

  const tone = (input.vocalTone ?? "").trim().toLowerCase();
  const isWin = WIN_CUE_RE.test(ownerText);
  const isFrustrated = FRUSTRATION_CUE_RE.test(ownerText);
  const isTired = TIRED_CUE_RE.test(ownerText) || tone === "tired" || tone === "exhausted";
  const isFocused = FOCUSED_CUE_RE.test(ownerText);
  const isPlayful = PLAYFUL_CUE_RE.test(ownerText);
  const isWarm = WARM_CUE_RE.test(ownerText);

  let mood: CompanionMood | undefined;
  let energy: CompanionEnergy | undefined;
  let addHighlight: CompanionStateUpdateInput["addHighlight"];

  const concise = extractConciseTopicOrHighlight(ownerText, MAX_HIGHLIGHT_CHARS);
  const topicCandidate = extractConciseTopicOrHighlight(ownerText, MAX_RECENT_TOPIC_CHARS);

  if (isWin) {
    mood = "proud";
    energy = isTired ? "steady" : "bright";
    if (concise) {
      addHighlight = {
        kind: "win",
        summary: concise,
        ...(input.highlightTtlDays !== undefined ? { ttlDays: input.highlightTtlDays } : {}),
      };
    }
  } else if (isFrustrated) {
    mood = "concerned";
    energy = isTired ? "low" : "steady";
    if (concise) {
      addHighlight = {
        kind: "frustration",
        summary: concise,
        ...(input.highlightTtlDays !== undefined ? { ttlDays: input.highlightTtlDays } : {}),
      };
    }
  } else if (isTired) {
    mood = "calm";
    energy = "low";
  } else if (isFocused) {
    mood = "focused";
    energy = "steady";
  } else if (isPlayful) {
    mood = "playful";
    energy = "bright";
  } else if (isWarm) {
    mood = "warm";
    energy = "steady";
  } else if (tone === "excited" || tone === "happy" || tone === "bright") {
    mood = "warm";
    energy = "bright";
  } else if (tone === "stressed" || tone === "tense" || tone === "frustrated") {
    mood = "concerned";
    energy = "steady";
  }

  let confirmedJoke: { id?: string; label: string } | undefined;
  if (input.confirmedRunningJoke?.label) {
    const safeJoke = sanitizeNonDirectiveSlot(
      input.confirmedRunningJoke.label,
      MAX_RUNNING_JOKE_CHARS,
    );
    if (
      safeJoke &&
      !detectMemoryPoisoning(safeJoke).poisoned &&
      !DIRECTIVE_OR_SENSITIVE_SLOT_RE.test(safeJoke)
    ) {
      confirmedJoke = {
        ...(input.confirmedRunningJoke.id ? { id: input.confirmedRunningJoke.id } : {}),
        label: safeJoke,
      };
    }
  }

  const patch: CompanionStateUpdateInput = {
    readOutsideText: false,
    turnOfferedMcp: false,
    visualTaint: false,
    audioTaint: false,
    contextPulseTaint: false,
    ...(input.provenanceClass ? { provenanceClass: input.provenanceClass } : {}),
    ...(input.exclusionPolicy !== undefined ? { exclusionPolicy: input.exclusionPolicy } : {}),
    ...(input.turnId ? { turnId: input.turnId } : {}),
    ...(mood ? { mood } : {}),
    ...(energy ? { energy } : {}),
    ...(topicCandidate ? { recentTopic: topicCandidate } : {}),
    ...(addHighlight ? { addHighlight } : {}),
    ...(confirmedJoke ? { addRunningJoke: confirmedJoke } : {}),
    incrementCleanTurn: true,
  };

  return {
    allowed: true,
    patch,
  };
}

/** Projects a `CompanionStateData` snapshot onto ONLY non-sensitive Stage presence enums. */
export function toStagePresenceEnums(state: Pick<CompanionStateData, "mood" | "energy" | "trustTier">): StagePresenceEnums {
  return {
    mood: state.mood,
    energy: state.energy,
    trustTier: state.trustTier,
  };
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

/** Null when the text is not a document this version reads (not an object, or another version). */
function parsePersistedState(raw: unknown, now: Date): CompanionStateData | null {
  const fallback = defaultState(now);
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  if (obj["version"] !== 1) return null;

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

  const recentHighlights: CompanionHighlightEntry[] = [];
  if (Array.isArray(obj["recentHighlights"])) {
    for (const entry of obj["recentHighlights"]) {
      if (recentHighlights.length >= MAX_RECENT_HIGHLIGHTS) break;
      if (!entry || typeof entry !== "object") continue;
      const rec = entry as Record<string, unknown>;
      const id =
        typeof rec["id"] === "string" && /^[a-zA-Z0-9_-]{1,36}$/.test(rec["id"])
          ? rec["id"]
          : null;
      const kind =
        typeof rec["kind"] === "string" && HIGHLIGHT_KIND_SET.has(rec["kind"])
          ? (rec["kind"] as CompanionHighlightKind)
          : null;
      const summary = parseSlot(rec["summary"], MAX_HIGHLIGHT_CHARS);
      const recordedAt =
        typeof rec["recordedAt"] === "string" && Number.isFinite(Date.parse(rec["recordedAt"]))
          ? rec["recordedAt"]
          : now.toISOString();
      const expiresAt =
        typeof rec["expiresAt"] === "string" && Number.isFinite(Date.parse(rec["expiresAt"]))
          ? rec["expiresAt"]
          : new Date(Date.parse(recordedAt) + DEFAULT_HIGHLIGHT_TTL_DAYS * 86_400_000).toISOString();
      if (id && kind && summary && Date.parse(expiresAt) > now.getTime()) {
        recentHighlights.push({ id, kind, summary, recordedAt, expiresAt });
      }
    }
  }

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
    recentHighlights,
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


interface PendingErasure {
  readonly holds: SlotHolds;
  /** The same of a whole saved file, whatever shape it has. */
  holdsText(text: string): boolean;
}

export class CompanionStateStore {
  private readonly doc: SealedDocument;
  private readonly now: () => Date;
  private state: CompanionStateData;
  private loaded = false;
  private loadDeferred = false;
  /** He asked for all of it to be forgotten and the file was busy: the next save writes over it. */
  private forgetDeferred = false;
  /** Erases the file was too busy for: done on what it holds before that is joined to hers. */
  private pendingErasures: PendingErasure[] = [];
  private loadPromise: Promise<CompanionStateData> | null = null;
  /** Finishes a load, an erase or a forget that a busy file held up. */
  private readonly retry: RetryWhenFree;
  private previousSnapshot: { turnId: string | null; state: CompanionStateData } | null = null;
  private writeChain: Promise<void> = Promise.resolve();
  /** When she noted what a slot says, for the slots filled since the start: see `purgeForErasure`. */
  private readonly notedAtMs = new Map<string, number>();

  constructor(
    plainFile: string,
    options: {
      encryptedStore?: EncryptedStore | null;
      now?: () => Date;
      /** Bounded backoff schedule for retrying transient startup lock errors. */
      loadRetryDelaysMs?: readonly number[];
    } = {},
  ) {
    this.now = options.now ?? (() => new Date());
    this.retry = new RetryWhenFree(
      () => this.persist(),
      options.loadRetryDelaysMs ?? COMPANION_LOAD_RETRY_DELAYS_MS,
    );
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

  /** True while startup load is deferred waiting for a transient lock on `companion-state.enc`. */
  get isLoadDeferred(): boolean {
    return this.loadDeferred;
  }

  /** Stops any background retry timer (called on daemon/app teardown). */
  dispose(): void {
    this.retry.stop();
  }

  private mergeRecoveredDiskIntoCurrent(
    diskState: CompanionStateData,
    current: CompanionStateData,
  ): CompanionStateData {
    const rank: Record<CompanionTrustTier, number> = {
      new: 0,
      familiar: 1,
      trusted: 2,
      close: 3,
    };
    const merged = cloneState(current);
    merged.cleanTurnCount = Math.max(diskState.cleanTurnCount, current.cleanTurnCount);
    merged.trustTier =
      rank[diskState.trustTier] > rank[current.trustTier] ? diskState.trustTier : current.trustTier;
    if (merged.recentTopic === null && diskState.recentTopic !== null) {
      merged.recentTopic = diskState.recentTopic;
    }
    if (merged.rapportStyle === null && diskState.rapportStyle !== null) {
      merged.rapportStyle = diskState.rapportStyle;
    }
    if (merged.mood === "calm" && diskState.mood !== "calm") {
      merged.mood = diskState.mood;
    }
    if (merged.energy === "steady" && diskState.energy !== "steady") {
      merged.energy = diskState.energy;
    }
    const highlights = new Map<string, CompanionHighlightEntry>();
    for (const h of [...diskState.recentHighlights, ...current.recentHighlights]) {
      highlights.set(h.summary.toLowerCase(), { ...h });
    }
    merged.recentHighlights = pruneExpiredHighlights([...highlights.values()], this.now());
    const jokes = new Map<string, RunningJokeEntry>();
    for (const j of [...diskState.runningJokes, ...current.runningJokes]) {
      const key = j.label.toLowerCase();
      const prev = jokes.get(key);
      if (!prev || (j.lastUsedDate && (!prev.lastUsedDate || j.lastUsedDate > prev.lastUsedDate))) {
        jokes.set(key, { ...j });
      }
    }
    merged.runningJokes = [...jokes.values()].slice(-MAX_RUNNING_JOKES);
    if (
      diskState.lastJokeUsedDate &&
      (!merged.lastJokeUsedDate || diskState.lastJokeUsedDate > merged.lastJokeUsedDate)
    ) {
      merged.lastJokeUsedDate = diskState.lastJokeUsedDate;
    }
    return merged;
  }

  /**
   * What is saved: the state, and its slots as they stand in the file (one she no longer uses,
   * an expired moment, is still there to erase). Both null when there is nothing she can read:
   * no file, or one that does not open or parse (damaged, or written by a newer version), which
   * the next save keeps aside. Throws only while the file cannot be read for now (in use, or
   * her key is locked).
   */
  private async readSaved(): Promise<{
    state: CompanionStateData | null;
    slots: CompanionSlots | null;
  }> {
    const none = { state: null, slots: null };
    let raw: string | null;
    try {
      raw = await this.doc.read();
    } catch (error) {
      if (this.doc.hasTransientReadFailure()) throw error;
      console.warn("[companion-state] the saved companion state does not open; starting afresh:", error);
      return none;
    }
    if (raw === null) return none;
    try {
      const saved: unknown = JSON.parse(raw);
      const state = parsePersistedState(saved, this.now());
      if (state) return { state, slots: saved as CompanionSlots };
    } catch {
      // not JSON: kept aside as well
    }
    this.doc.keepAsideOnNextWrite();
    return none;
  }

  /**
   * Joins what is saved to what she took in while the file was busy. What a "forget that" goes
   * back to is joined the same way: it takes back the last message, never what was saved before.
   */
  private joinSaved(saved: CompanionStateData | null): void {
    this.loaded = true;
    this.loadDeferred = false;
    if (!saved) return;
    const kept = this.pendingErasures.reduce(
      (state, { holds }) => eraseCompanionSlots(state, holds).next,
      saved,
    );
    this.state = this.mergeRecoveredDiskIntoCurrent(kept, this.state);
    if (this.previousSnapshot) {
      this.previousSnapshot = {
        ...this.previousSnapshot,
        state: this.mergeRecoveredDiskIntoCurrent(kept, this.previousSnapshot.state),
      };
    }
  }

  /**
   * Loads sealed state from disk (starts clean if no file exists yet).
   * Tolerates transient lock errors (`EBUSY`/`EAGAIN`/key unavailable) at startup by deferring
   * and retrying in the background without crashing daemon startup or overwriting on-disk state.
   */
  async load(): Promise<CompanionStateData> {
    this.loadPromise ??= this.enqueue(async () => {
      if (this.forgetDeferred) return this.snapshot();
      const joining = this.loadDeferred;
      try {
        const { state } = await this.readSaved();
        if (joining) this.joinSaved(state);
        else if (state) this.state = state;
        this.loaded = true;
      } catch (error) {
        this.loadDeferred = true;
        this.loaded = false;
        console.warn(
          "[companion-state] saved companion state temporarily unreadable; will retry.",
          error,
        );
        this.retry.schedule();
        return this.snapshot();
      }
      if (!joining) return this.snapshot();
      try {
        await this.save();
      } catch (error) {
        console.warn("[companion-state] could not save the companion state yet:", error);
        this.retry.schedule();
      }
      return this.snapshot();
    }).finally(() => {
      this.loadPromise = null;
    });
    return this.loadPromise;
  }

  /** Returns a defensive copy of the current affective continuity state (with expired highlights pruned). */
  snapshot(): CompanionStateData {
    const cloned = cloneState(this.state);
    cloned.recentHighlights = pruneExpiredHighlights(cloned.recentHighlights, this.now());
    return cloned;
  }

  /**
   * Exposes ONLY non-sensitive Stage presence enums `{ mood, energy, trustTier }` for
   * the 3D/2D Stage bridge — NEVER `recentTopic`, `rapportStyle`, highlights, or jokes.
   */
  toStagePresenceEnums(): StagePresenceEnums {
    return toStagePresenceEnums(this.state);
  }

  /**
   * Produces a re-sanitized, ExclusionPolicy-screened payload strictly for Track 6's `C-3`
   * encrypted pairwise peer sync (NEVER cloud egress).
   */
  toSyncablePayload(
    options: { exclusionPolicy?: ExclusionPolicy | null; now?: Date } = {},
  ): CompanionStateSyncPayload {
    const now = options.now ?? this.now();
    const policy = options.exclusionPolicy ?? null;
    const screen = (val: string | null, max: number, field: string): string | null => {
      if (!val) return null;
      if (detectMemoryPoisoning(val).poisoned || DIRECTIVE_OR_SENSITIVE_SLOT_RE.test(val)) {
        return null;
      }
      const clean = sanitizeNonDirectiveSlot(val, max);
      if (!clean) return null;
      if (policy?.isMemoryExcluded({ text: clean, tags: ["companion-state", field] })) {
        return null;
      }
      return clean;
    };

    const recentHighlights = pruneExpiredHighlights(this.state.recentHighlights, now)
      .map((entry) => {
        const clean = screen(entry.summary, MAX_HIGHLIGHT_CHARS, "recentHighlights");
        return clean ? { ...entry, summary: clean } : null;
      })
      .filter((entry): entry is CompanionHighlightEntry => entry !== null);

    const runningJokes = this.state.runningJokes
      .map((entry) => {
        const clean = screen(entry.label, MAX_RUNNING_JOKE_CHARS, "runningJoke");
        return clean ? { ...entry, label: clean } : null;
      })
      .filter((entry): entry is RunningJokeEntry => entry !== null)
      .slice(-MAX_RUNNING_JOKES);

    return {
      version: 1,
      scope: "paired-peer-only",
      cloudEgressBlocked: true,
      mood: this.state.mood,
      energy: this.state.energy,
      trustTier: this.state.trustTier,
      recentTopic: screen(this.state.recentTopic, MAX_RECENT_TOPIC_CHARS, "recentTopic"),
      rapportStyle: screen(this.state.rapportStyle, MAX_RAPPORT_STYLE_CHARS, "rapportStyle"),
      recentHighlights,
      runningJokes,
      lastJokeUsedDate: this.state.lastJokeUsedDate,
      cleanTurnCount: this.state.cleanTurnCount,
      updatedAt: this.state.updatedAt,
    };
  }

  /**
   * Deterministically merges a peer-synced `CompanionStateSyncPayload` from an authenticated,
   * paired device (`C-3`), re-screening every field against taint, poison, directive, and
   * `ExclusionPolicy` gates.
   */
  async mergeFromPeer(
    rawPayload: unknown,
    options: { exclusionPolicy?: ExclusionPolicy | null; peerNodeId?: string; now?: Date } = {},
  ): Promise<CompanionStatePeerMergeResult> {
    if (!this.loaded) {
      await this.load().catch(() => undefined);
    }
    const now = options.now ?? this.now();
    if (!rawPayload || typeof rawPayload !== "object" || Array.isArray(rawPayload)) {
      return {
        merged: false,
        changed: false,
        rejectedReason: "invalid-payload",
        rejectedSlots: [],
        state: this.snapshot(),
      };
    }
    const obj = rawPayload as Record<string, unknown>;
    if (
      obj["tainted"] === true ||
      obj["readOutsideText"] === true ||
      obj["visualTaint"] === true ||
      obj["audioTaint"] === true ||
      obj["contextPulseTaint"] === true ||
      obj["provenanceClass"] === "outside_tainted"
    ) {
      return {
        merged: false,
        changed: false,
        rejectedReason: "TAINTED_PEER_PAYLOAD_BLOCKED",
        rejectedSlots: ["payload"],
        state: this.snapshot(),
      };
    }
    if (obj["version"] !== 1) {
      return {
        merged: false,
        changed: false,
        rejectedReason: "unsupported-version",
        rejectedSlots: [],
        state: this.snapshot(),
      };
    }

    const policy = options.exclusionPolicy ?? null;
    const rejectedSlots: string[] = [];
    const screenIncomingSlot = (
      raw: unknown,
      max: number,
      field: string,
    ): { ok: boolean; value: string | null } => {
      if (raw === null || raw === undefined) return { ok: true, value: null };
      if (typeof raw !== "string") {
        rejectedSlots.push(field);
        return { ok: false, value: null };
      }
      const trimmed = raw.trim();
      if (!trimmed) return { ok: true, value: null };
      if (
        PULSE_SMUGGLE_RE.test(trimmed) ||
        detectMemoryPoisoning(trimmed).poisoned ||
        DIRECTIVE_OR_SENSITIVE_SLOT_RE.test(trimmed)
      ) {
        rejectedSlots.push(field);
        return { ok: false, value: null };
      }
      const clean = sanitizeNonDirectiveSlot(trimmed, max);
      if (!clean || DIRECTIVE_OR_SENSITIVE_SLOT_RE.test(clean)) {
        rejectedSlots.push(field);
        return { ok: false, value: null };
      }
      if (policy?.isMemoryExcluded({ text: clean, tags: ["companion-state", field] })) {
        rejectedSlots.push(field);
        return { ok: false, value: null };
      }
      return { ok: true, value: clean };
    };

    const next = cloneState(this.state);
    next.recentHighlights = pruneExpiredHighlights(next.recentHighlights, now);

    const peerUpdatedAtRaw = typeof obj["updatedAt"] === "string" ? obj["updatedAt"] : "";
    const peerUpdatedMs = Date.parse(peerUpdatedAtRaw);
    const localUpdatedMs = Date.parse(next.updatedAt);
    const peerIsNewer =
      Number.isFinite(peerUpdatedMs) &&
      (!Number.isFinite(localUpdatedMs) || peerUpdatedMs > localUpdatedMs);

    let changed = false;

    // Monotonic cleanTurnCount and trustTier (never regress across paired devices).
    const peerTurns =
      typeof obj["cleanTurnCount"] === "number" &&
      Number.isFinite(obj["cleanTurnCount"]) &&
      obj["cleanTurnCount"] >= 0
        ? Math.trunc(obj["cleanTurnCount"])
        : 0;
    if (peerTurns > next.cleanTurnCount) {
      next.cleanTurnCount = peerTurns;
      changed = true;
    }

    const peerTier =
      typeof obj["trustTier"] === "string" && TRUST_TIER_SET.has(obj["trustTier"])
        ? (obj["trustTier"] as CompanionTrustTier)
        : null;
    const rank: Record<CompanionTrustTier, number> = {
      new: 0,
      familiar: 1,
      trusted: 2,
      close: 3,
    };
    const earnedTier = trustTierForCleanTurns(next.cleanTurnCount, next.trustTier);
    let bestTier = earnedTier;
    if (peerTier && rank[peerTier] > rank[bestTier]) {
      bestTier = peerTier;
    }
    if (bestTier !== next.trustTier) {
      next.trustTier = bestTier;
      changed = true;
    }

    // LWW on scalar affective fields when peer timestamp is strictly newer.
    if (peerIsNewer) {
      if (typeof obj["mood"] === "string" && MOOD_SET.has(obj["mood"]) && obj["mood"] !== next.mood) {
        next.mood = obj["mood"] as CompanionMood;
        changed = true;
      }
      if (
        typeof obj["energy"] === "string" &&
        ENERGY_SET.has(obj["energy"]) &&
        obj["energy"] !== next.energy
      ) {
        next.energy = obj["energy"] as CompanionEnergy;
        changed = true;
      }
      const topicRes = screenIncomingSlot(obj["recentTopic"], MAX_RECENT_TOPIC_CHARS, "recentTopic");
      if (topicRes.ok && topicRes.value !== next.recentTopic) {
        next.recentTopic = topicRes.value;
        changed = true;
      }
      const styleRes = screenIncomingSlot(
        obj["rapportStyle"],
        MAX_RAPPORT_STYLE_CHARS,
        "rapportStyle",
      );
      if (styleRes.ok && styleRes.value !== next.rapportStyle) {
        next.rapportStyle = styleRes.value;
        changed = true;
      }
    }

    // Set-union merge for non-expired highlights (deduped by id/summary, capped at MAX_RECENT_HIGHLIGHTS).
    if (Array.isArray(obj["recentHighlights"])) {
      const mergedHighlights = new Map<string, CompanionHighlightEntry>();
      for (const h of next.recentHighlights) {
        mergedHighlights.set(h.summary.toLowerCase(), h);
      }
      for (const rawEntry of obj["recentHighlights"]) {
        if (!rawEntry || typeof rawEntry !== "object") continue;
        const rec = rawEntry as Record<string, unknown>;
        const id =
          typeof rec["id"] === "string" && /^[a-zA-Z0-9_-]{1,36}$/.test(rec["id"])
            ? rec["id"]
            : null;
        const kind =
          typeof rec["kind"] === "string" && HIGHLIGHT_KIND_SET.has(rec["kind"])
            ? (rec["kind"] as CompanionHighlightKind)
            : null;
        const summaryRes = screenIncomingSlot(
          rec["summary"],
          MAX_HIGHLIGHT_CHARS,
          "recentHighlights",
        );
        const recordedAt =
          typeof rec["recordedAt"] === "string" && Number.isFinite(Date.parse(rec["recordedAt"]))
            ? rec["recordedAt"]
            : null;
        const expiresAt =
          typeof rec["expiresAt"] === "string" && Number.isFinite(Date.parse(rec["expiresAt"]))
            ? rec["expiresAt"]
            : null;
        if (!id || !kind || !summaryRes.ok || !summaryRes.value || !recordedAt || !expiresAt) {
          continue;
        }
        if (Date.parse(expiresAt) <= now.getTime()) continue;
        const key = summaryRes.value.toLowerCase();
        const existing = mergedHighlights.get(key);
        if (!existing || Date.parse(recordedAt) > Date.parse(existing.recordedAt)) {
          mergedHighlights.set(key, {
            id,
            kind,
            summary: summaryRes.value,
            recordedAt,
            expiresAt,
          });
          changed = true;
        }
      }
      next.recentHighlights = [...mergedHighlights.values()]
        .sort((a, b) => Date.parse(a.recordedAt) - Date.parse(b.recordedAt))
        .slice(-MAX_RECENT_HIGHLIGHTS);
    }

    // Set-union merge for running jokes (preserving newest lastUsedDate so <=1/day holds across devices).
    if (Array.isArray(obj["runningJokes"])) {
      const mergedJokes = new Map<string, RunningJokeEntry>();
      for (const j of next.runningJokes) {
        mergedJokes.set(j.label.toLowerCase(), { ...j });
      }
      for (const rawJoke of obj["runningJokes"]) {
        if (!rawJoke || typeof rawJoke !== "object") continue;
        const rec = rawJoke as Record<string, unknown>;
        const id =
          typeof rec["id"] === "string" && /^[a-zA-Z0-9_-]{1,32}$/.test(rec["id"])
            ? rec["id"]
            : null;
        const labelRes = screenIncomingSlot(rec["label"], MAX_RUNNING_JOKE_CHARS, "runningJoke");
        const lastUsedDate =
          typeof rec["lastUsedDate"] === "string" && /^\d{4}-\d{2}-\d{2}$/.test(rec["lastUsedDate"])
            ? rec["lastUsedDate"]
            : null;
        if (!id || !labelRes.ok || !labelRes.value) continue;
        const key = labelRes.value.toLowerCase();
        const existing = mergedJokes.get(key);
        if (!existing) {
          mergedJokes.set(key, { id, label: labelRes.value, lastUsedDate });
          changed = true;
        } else if (lastUsedDate && (!existing.lastUsedDate || lastUsedDate > existing.lastUsedDate)) {
          existing.lastUsedDate = lastUsedDate;
          changed = true;
        }
      }
      next.runningJokes = [...mergedJokes.values()].slice(-MAX_RUNNING_JOKES);
    }

    const peerLastJokeDate =
      typeof obj["lastJokeUsedDate"] === "string" &&
      /^\d{4}-\d{2}-\d{2}$/.test(obj["lastJokeUsedDate"])
        ? obj["lastJokeUsedDate"]
        : null;
    if (
      peerLastJokeDate &&
      (!next.lastJokeUsedDate || peerLastJokeDate > next.lastJokeUsedDate)
    ) {
      next.lastJokeUsedDate = peerLastJokeDate;
      changed = true;
    }

    if (changed) {
      next.updatedAt = peerIsNewer ? peerUpdatedAtRaw : now.toISOString();
      this.state = next;
      await this.persist();
    }

    return {
      merged: true,
      changed,
      rejectedSlots,
      state: this.snapshot(),
    };
  }

  private assertWriteUntainted(ctx: CompanionStateWriteContext): void {
    const reasons = activeTaintFlags(ctx);
    if (reasons.length > 0) {
      throw new MemoryContractError(
        "TAINTED_WRITE_BLOCKED",
        `CompanionState write hard-blocked on tainted turn (${reasons.join(", ")}).`,
      );
    }
  }

  /** Waits for the saves asked for, and tries once more what a busy file still holds up. */
  async flush(): Promise<void> {
    await this.writeChain;
    if (!this.loadDeferred && !this.forgetDeferred && this.pendingErasures.length === 0) return;
    await this.persist().catch((error: unknown) =>
      console.warn("[companion-state] could not save the companion state:", error),
    );
  }

  /** Runs `work` after everything asked of the file before it. */
  private enqueue<T>(work: () => Promise<T>): Promise<T> {
    const run = this.writeChain.then(work);
    this.writeChain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private async persist(): Promise<void> {
    await this.enqueue(() => this.save());
  }

  /** Keeps the time of what she, or a "forget that last message", still has, and of nothing else. */
  private letGoOfTimes(): void {
    const held = [this.state, this.previousSnapshot?.state].flatMap((state) =>
      state
        ? [state.recentTopic, state.rapportStyle, ...state.runningJokes.map(({ label }) => label)]
        : [],
    );
    for (const slot of this.notedAtMs.keys()) {
      if (!held.includes(slot)) this.notedAtMs.delete(slot);
    }
  }

  /** What the erases that waited for it came to in the copies kept aside. */
  private async save(): Promise<KeptAsideErasure> {
    this.letGoOfTimes();
    const text = (): string => `${JSON.stringify(this.state, null, 2)}\n`;
    let dropped = 0;
    let unopened = 0;
    if (this.forgetDeferred) {
      await this.doc.replace(text());
      this.forgetDeferred = false;
    } else {
      // Never writes over saved state it has not read yet: that is joined to hers first.
      if (!this.loaded) this.joinSaved((await this.readSaved()).state);
      else if (this.doc.hasTransientReadFailure()) await this.readSaved();
      await this.doc.write(text());
      for (const { holdsText } of this.pendingErasures) {
        const aside = await this.doc.dropKeptAside(holdsText);
        dropped += aside.dropped;
        unopened = aside.unopened;
      }
    }
    this.pendingErasures = [];
    this.retry.settle();
    return { dropped, unopened };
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

    const now = this.now();
    const next = cloneState(this.state);
    next.recentHighlights = pruneExpiredHighlights(next.recentHighlights, now);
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
    if (input.removeHighlightId !== undefined) {
      next.recentHighlights = next.recentHighlights.filter((h) => h.id !== input.removeHighlightId);
    }
    if (input.addHighlight !== undefined) {
      if (!HIGHLIGHT_KIND_SET.has(input.addHighlight.kind)) {
        throw new MemoryContractError(
          "PROVENANCE_VIOLATION",
          `Invalid companion highlight kind "${String(input.addHighlight.kind)}".`,
        );
      }
      const cleanSummary = validateAndSanitizeSlot(
        input.addHighlight.summary,
        MAX_HIGHLIGHT_CHARS,
        "recentHighlights",
        input,
      );
      const ttlDays = Math.max(1, input.addHighlight.ttlDays ?? DEFAULT_HIGHLIGHT_TTL_DAYS);
      const id =
        input.addHighlight.id && /^[a-zA-Z0-9_-]{1,36}$/.test(input.addHighlight.id)
          ? input.addHighlight.id
          : `hl-${randomBytes(4).toString("hex")}`;
      const recordedAt = now.toISOString();
      const expiresAt = new Date(now.getTime() + ttlDays * 86_400_000).toISOString();
      const existingIdx = next.recentHighlights.findIndex(
        (h) => h.id === id || h.summary.toLowerCase() === cleanSummary.toLowerCase(),
      );
      if (existingIdx >= 0) {
        next.recentHighlights[existingIdx] = {
          id: next.recentHighlights[existingIdx]?.id ?? id,
          kind: input.addHighlight.kind,
          summary: cleanSummary,
          recordedAt,
          expiresAt,
        };
      } else {
        next.recentHighlights.push({
          id,
          kind: input.addHighlight.kind,
          summary: cleanSummary,
          recordedAt,
          expiresAt,
        });
        while (next.recentHighlights.length > MAX_RECENT_HIGHLIGHTS) {
          next.recentHighlights.shift();
        }
      }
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
    next.updatedAt = now.toISOString();
    for (const slot of [
      input.recentTopic ? next.recentTopic : null,
      input.rapportStyle ? next.rapportStyle : null,
      input.addRunningJoke ? next.runningJokes.at(-1)?.label : null,
    ]) {
      if (!slot) continue;
      this.notedAtMs.set(slot, now.getTime());
    }

    const prior = cloneState(this.state);
    this.state = next;
    this.previousSnapshot = { turnId: input.turnId ?? null, state: prior };
    await this.persist();
    return this.snapshot();
  }

  /**
   * Runs `synthesizeCleanTurnCompanionUpdate()` and atomically persists the resulting
   * affective evolution if and only if the turn is 100% untainted and clean.
   * Throws `MemoryContractError("TAINTED_WRITE_BLOCKED")` on any active taint flag.
   */
  async applyCleanTurnSynthesis(
    input: CleanTurnSynthesisInput,
  ): Promise<{ applied: boolean; blockedReason?: string; state: CompanionStateData }> {
    this.assertWriteUntainted(input);
    const synthesized = synthesizeCleanTurnCompanionUpdate(input);
    if (!synthesized.allowed || !synthesized.patch) {
      return {
        applied: false,
        ...(synthesized.blockedReason ? { blockedReason: synthesized.blockedReason } : {}),
        state: this.snapshot(),
      };
    }
    const state = await this.update(synthesized.patch);
    return { applied: true, state };
  }

  /**
   * Narrow, deterministic-only owner turn counter increment strictly for pre-LLM raw owner text
   * during `contextPulseTaint`-only turns (`SA-2` + `v2-panel-security-qa`).
   *
   * NEVER writes LLM-derived mood, energy, topic, highlights, or jokes — ONLY increments
   * `cleanTurnCount` & monotonic `trustTier`, and still refuses any non-pulse taint, pulse
   * marker smuggling, or poisoned owner text.
   */
  async incrementDeterministicOwnerCounter(options: {
    rawOwnerText: string;
    nonPulseOutsideText?: boolean;
    visualTaint?: boolean;
    audioTaint?: boolean;
    turnOfferedMcp?: boolean;
    exclusionPolicy?: ExclusionPolicy | null;
    turnId?: string;
  }): Promise<{ incremented: boolean; blockedReason?: string; state: CompanionStateData }> {
    if (
      options.nonPulseOutsideText ||
      options.visualTaint ||
      options.audioTaint ||
      options.turnOfferedMcp
    ) {
      return {
        incremented: false,
        blockedReason: "TAINTED_WRITE_BLOCKED",
        state: this.snapshot(),
      };
    }
    const trimmed = options.rawOwnerText.trim();
    if (!trimmed) {
      return { incremented: false, blockedReason: "EMPTY_OWNER_TEXT", state: this.snapshot() };
    }
    if (
      PULSE_SMUGGLE_RE.test(trimmed) ||
      detectMemoryPoisoning(trimmed).poisoned ||
      DIRECTIVE_OR_SENSITIVE_SLOT_RE.test(trimmed)
    ) {
      return { incremented: false, blockedReason: "POISON_PAYLOAD_BLOCKED", state: this.snapshot() };
    }
    if (
      options.exclusionPolicy?.isMemoryExcluded({
        text: trimmed,
        tags: ["companion-state", "counter"],
      })
    ) {
      return { incremented: false, blockedReason: "PROVENANCE_VIOLATION", state: this.snapshot() };
    }
    if (!this.loaded) {
      await this.load().catch(() => undefined);
    }
    const prior = cloneState(this.state);
    const next = cloneState(this.state);
    next.recentHighlights = pruneExpiredHighlights(next.recentHighlights, this.now());
    next.cleanTurnCount += 1;
    next.trustTier = trustTierForCleanTurns(next.cleanTurnCount, next.trustTier);
    next.updatedAt = this.now().toISOString();
    this.state = next;
    this.previousSnapshot = { turnId: options.turnId ?? null, state: prior };
    await this.persist();
    return { incremented: true, state: this.snapshot() };
  }

  /**
   * Atomically reverts the last companion-state mutation (wired to `Brain.forgetLastTurn()`).
   * If `turnId` is provided and does not match the last recorded turn, performs a safe no-op.
   * When that could not be saved it throws, and the next call only saves it.
   */
  async rollbackLastTurn(turnId?: string): Promise<boolean> {
    if (this.unsavedRollback) {
      await this.persist();
      this.unsavedRollback = false;
      return true;
    }
    if (!this.previousSnapshot) return false;
    if (turnId !== undefined && this.previousSnapshot.turnId !== null && this.previousSnapshot.turnId !== turnId) {
      return false;
    }
    this.state = cloneState(this.previousSnapshot.state);
    this.previousSnapshot = null;
    this.unsavedRollback = true;
    await this.persist();
    this.unsavedRollback = false;
    return true;
  }
  private unsavedRollback = false;

  /**
   * Atomically forgets either specific matching affective continuity slots or the entire
   * companion continuity profile (wired to Forget controls). Throws while the file is in use;
   * the entire profile is then forgotten once it is free, whatever it holds.
   */
  async forget(options: { matchingText?: string } = {}): Promise<boolean> {
    const needle = options.matchingText?.trim().toLowerCase() ?? "";
    if (!needle) {
      try {
        // In its turn: a load under way would bring what it read back.
        await this.enqueue(() => {
          this.state = defaultState(this.now());
          this.previousSnapshot = null;
          this.loaded = true;
          this.loadDeferred = false;
          this.forgetDeferred = true;
          return this.save();
        });
      } catch (error) {
        this.retry.schedule();
        throw error;
      }
      return true;
    }

    if (!this.loaded) await this.load();
    if (this.loadDeferred) {
      throw new Error("What she keeps of him is in use by another program. Try again in a moment.");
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
    const keptHighlights = next.recentHighlights.filter(
      (h) => !h.summary.toLowerCase().includes(needle),
    );
    if (keptHighlights.length !== next.recentHighlights.length) {
      next.recentHighlights = keptHighlights;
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
    await this.persist();
    return true;
  }

  /** Previews whole-term matches across persisted affective continuity slots without mutating. */
  previewForErasure(
    matchTokens: readonly string[],
    erasedTexts: readonly string[] = [],
  ): LiveSurfacePreview {
    const matcher = compileErasureTokenMatcher(matchTokens);
    const { count, excerpts } = eraseCompanionSlots(this.state, (slot) =>
      slotHoldsErased(slot, matcher, erasedTexts),
    );
    return { count, excerpts };
  }

  /**
   * Erases each slot that holds a term, or was made from one of `erasedTexts` (messages erased
   * with it), from what she knows, from what a "forget that" would bring back, and from
   * `companion-state.enc`. `executed` is false only while that file cannot be read or written;
   * the erase is then done on what it holds once it is free. One finished late leaves what she
   * noted after `untilMs` alone.
   */
  async purgeForErasure(
    matchTokens: readonly string[],
    erasedTexts: readonly string[] = [],
    untilMs = Number.POSITIVE_INFINITY,
  ): Promise<LiveSurfacePurgeResult> {
    const matcher = compileErasureTokenMatcher(matchTokens);
    if (matcher.tokens.length === 0) return { executed: false, purgedCount: 0, residualCount: 0 };
    return this.eraseSlots(
      (slot) => slotHoldsErased(slot, matcher, erasedTexts),
      (text) => savedTextMatches(matcher, text),
      untilMs,
    );
  }

  /**
   * Lets go of each slot that `isIt`, noted until then: for a message of his that he wants
   * forgotten. Throws while the file is in use.
   */
  async forgetSlots(isIt: (slot: string) => boolean, untilMs: number): Promise<void> {
    const { executed } = await this.eraseSlots(isIt, () => false, untilMs);
    if (!executed) throw new Error("What she noted of you is in use by another program.");
  }

  private eraseSlots(
    goes: (slot: string) => boolean,
    /** Whether a copy set aside, which is not read as slots, goes. */
    holdsText: (text: string) => boolean,
    untilMs: number,
  ): Promise<LiveSurfacePurgeResult> {
    const holds: SlotHolds = (slot, notedAt) =>
      !((this.notedAtMs.get(slot) ?? Date.parse(notedAt ?? "")) > untilMs) && goes(slot);
    const onDisk = async (): Promise<{ state: CompanionStateData | null; count: number }> => {
      const { state, slots } = await this.readSaved();
      return { state, count: slots ? eraseCompanionSlots(slots, holds).count : 0 };
    };
    return this.enqueue(async () => {
      const mine = eraseCompanionSlots(this.state, holds);
      let purgedCount = mine.count;
      if (mine.count > 0) this.state = { ...mine.next, updatedAt: this.now().toISOString() };
      if (this.previousSnapshot) {
        const { next } = eraseCompanionSlots(this.previousSnapshot.state, holds);
        this.previousSnapshot = { ...this.previousSnapshot, state: next };
      }
      this.pendingErasures.push({ holds, holdsText });
      try {
        let aside: KeptAsideErasure;
        if (this.forgetDeferred) {
          aside = await this.save();
        } else {
          const deferred = this.loadDeferred;
          const saved = await onDisk();
          purgedCount = Math.max(purgedCount, saved.count);
          if (!this.loaded) this.joinSaved(saved.state);
          aside =
            deferred || purgedCount > 0 || this.doc.movesAsideOnNextWrite
              ? await this.save()
              : await this.doc.dropKeptAside(holdsText);
          purgedCount += aside.dropped;
        }
        const left = (await onDisk()).count;
        this.pendingErasures = [];
        return { executed: left === 0, purgedCount, ...leftAfterErase(left, aside) };
      } catch (error) {
        console.warn("[companion-state] could not be erased from for now:", error);
        this.retry.schedule();
        return { executed: false, purgedCount, residualCount: 1 };
      }
    });
  }

  /**
   * Formats a compact, KV-safe, single-line `[rapport]` user-aside block for local turns.
   * Includes anti-sycophancy guidance and enforces a strict `<= 1/day` running-joke cap.
   * Returns `{ line: null, usedJokeId: null }` when state is completely empty/default on day 1
   * with no continuity slots yet, so cold turns incur zero prompt noise.
   */
  formatRapportAside(options: { now?: Date; consumeJoke?: boolean } = {}): FormatRapportResult {
    const now = options.now ?? this.now();
    const activeHighlights = pruneExpiredHighlights(this.state.recentHighlights, now);
    if (activeHighlights.length !== this.state.recentHighlights.length) {
      this.state.recentHighlights = activeHighlights;
    }
    const s = this.state;
    const hasContinuity =
      s.mood !== "calm" ||
      s.energy !== "steady" ||
      s.trustTier !== "new" ||
      s.recentTopic !== null ||
      s.rapportStyle !== null ||
      activeHighlights.length > 0 ||
      s.runningJokes.length > 0;
    if (!hasContinuity) {
      return { line: null, usedJokeId: null };
    }

    const today = isoDateUtc(now);
    const details: string[] = [
      `mood=${s.mood}`,
      `energy=${s.energy}`,
      `rapport=${s.trustTier}`,
    ];
    // "One sentence in Japanese about cats" of the last talk made her answer the next one in Japanese.
    if (s.recentTopic && !speaksOfALanguage(s.recentTopic)) details.push(`topic=${s.recentTopic}`);
    if (s.rapportStyle) details.push(`style=${s.rapportStyle}`);
    if (activeHighlights.length > 0) {
      const compactHighlights = activeHighlights
        .slice(-3)
        .map((h) => `${h.kind}:${h.summary}`)
        .join("; ");
      details.push(`recent=${compactHighlights}`);
    }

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
        jokeClause = `${RAPPORT_CALLBACK}${candidate.label}".`;
        if (options.consumeJoke !== false) {
          this.state.lastJokeUsedDate = today;
          candidate.lastUsedDate = today;
          this.state.updatedAt = now.toISOString();
          void this.persist().catch(() => undefined);
        }
      }
    }

    const line = `${RAPPORT_MARK} ${RAPPORT_OPENING}${details.join(", ")}${RAPPORT_MANNER}${jokeClause}`;
    return { line, usedJokeId };
  }
}

import { existsSync } from "node:fs";
import { join } from "node:path";
import { CLOCK_MARK } from "./clock.ts";
import { EARLIER_MARK } from "./compaction.ts";
import { RAPPORT_MARK } from "./companionState.ts";
import type { EncryptedStore } from "./encryptedStore.ts";
import { INTERRUPTION_MARK } from "./interruptionRecord.ts";
import { compileErasureTokenMatcher } from "./memory/policy.ts";
import { AWAY_MARK, EVENT_MARK, FORM_MARK, NOTES_MARK, VOICE_MARK } from "./persona.ts";
import { SealedDocument } from "./sealedFile.ts";
import { withoutSecrets } from "./secrets.ts";
import { SHARED_GROUND_MARK } from "./sharedGroundLedger.ts";
import { TONE_MARK } from "./voice/expressiveAudio.ts";
import { SCREEN_MARK } from "./watch.ts";

/**
 * Leaf helpers for previewing and purging live/sealed owner surfaces during
 * whole-term "Erase everything about X" cascades (`conversation.enc` + live
 * brain history, `journal.enc` + live `Learner` turns, `companion-state.enc`
 * + live `CompanionStateStore`).
 *
 * Kept as a dedicated leaf module so `src/core/erasureCascade.ts` remains
 * strictly under the 2,000-LOC ceiling with zero circular imports.
 */

export interface LiveSurfaceExcerpt {
  readonly surface: "conversation" | "journal" | "companion_state";
  readonly id: string;
  readonly snippet: string;
}

export interface LiveSurfacePreview {
  readonly count: number;
  readonly excerpts: readonly LiveSurfaceExcerpt[];
}

export interface LiveSurfacePurgeResult {
  readonly executed: boolean;
  readonly purgedCount: number;
  readonly residualCount: number;
}

export interface BrainErasureSurface {
  previewConversationErasure(matchTokens: readonly string[]): LiveSurfacePreview;
  purgeConversationForErasure(matchTokens: readonly string[]): Promise<LiveSurfacePurgeResult>;
}

export interface LearnerErasureSurface {
  previewJournalErasure(matchTokens: readonly string[]): LiveSurfacePreview;
  purgeJournalForErasure(matchTokens: readonly string[]): Promise<LiveSurfacePurgeResult>;
}

export interface CompanionStateErasureSurface {
  previewForErasure(matchTokens: readonly string[]): LiveSurfacePreview;
  purgeForErasure(matchTokens: readonly string[]): Promise<LiveSurfacePurgeResult>;
}

export interface ErasureLiveSurfacesInput {
  readonly brain?: BrainErasureSurface | null;
  readonly learner?: LearnerErasureSurface | null;
  readonly companionState?: CompanionStateErasureSurface | null;
  readonly encryptedStore?: EncryptedStore | null;
  readonly dataDir?: string | null;
}

export interface ErasureLiveSurfacesPreview {
  readonly conversationExchanges: number;
  readonly journalTurns: number;
  readonly companionEntries: number;
  readonly excerpts: readonly LiveSurfaceExcerpt[];
}

export interface ErasureLiveSurfacesReport {
  readonly liveConversation?: LiveSurfacePurgeResult;
  readonly journal?: LiveSurfacePurgeResult;
  readonly companionState?: LiveSurfacePurgeResult;
}

function redactSnippet(text: string): string {
  return withoutSecrets(text.replace(/\s+/g, " ").trim()).slice(0, 120);
}

function splitGenericExchanges<T extends { type?: string }>(
  items: readonly T[],
): { leading: T[]; exchanges: T[][] } {
  const firstUser = items.findIndex((item) => item.type === "user");
  if (firstUser === -1) return { leading: [...items], exchanges: [] };
  const leading = items.slice(0, firstUser);
  const exchanges: T[][] = [];
  for (let i = firstUser; i < items.length; i += 1) {
    const entry = items[i];
    if (!entry) continue;
    if (entry.type === "user") {
      exchanges.push([entry]);
    } else if (exchanges.length > 0) {
      exchanges[exchanges.length - 1]?.push(entry);
    } else {
      leading.push(entry);
    }
  }
  return { leading, exchanges };
}

const HISTORY_NODE_TYPES = new Set([
  "user",
  "model",
  "system",
  "functionCall",
  "segment",
  "thought",
]);

const CONTEXT_PULSE_MARK_PREFIX = "[context-pulse]";

const DROP_ENTIRE_LINE_MARKS = [
  CLOCK_MARK,
  FORM_MARK,
  RAPPORT_MARK,
  TONE_MARK,
  NOTES_MARK,
  INTERRUPTION_MARK,
  CONTEXT_PULSE_MARK_PREFIX,
  SHARED_GROUND_MARK,
  EARLIER_MARK,
  "[Verified Outcome Ledger",
] as const;

const STRIP_PREFIX_MARKS = [VOICE_MARK, EVENT_MARK, AWAY_MARK, SCREEN_MARK] as const;

const RAPPORT_JOKE_RE =
  /Optional callback if it fits naturally \(at most once today\): "([^"]+)"/;

const RAPPORT_CONTINUITY_RE = /Local continuity \(([^)]+)\)\./;

function extractDynamicRapportPayload(trimmedLine: string): string {
  const dynamicParts: string[] = [];
  const contMatch = RAPPORT_CONTINUITY_RE.exec(trimmedLine);
  if (contMatch?.[1]) {
    for (const seg of contMatch[1].split(/,\s*(?=(?:mood|energy|rapport|topic|style|recent)=)/)) {
      const eq = seg.indexOf("=");
      if (eq < 0) continue;
      const key = seg.slice(0, eq).trim().toLowerCase();
      const val = seg.slice(eq + 1).trim();
      if ((key === "topic" || key === "style" || key === "recent") && val) {
        dynamicParts.push(val);
      }
    }
  }
  const jokeMatch = RAPPORT_JOKE_RE.exec(trimmedLine);
  if (jokeMatch?.[1]) {
    dynamicParts.push(jokeMatch[1]);
  }
  return dynamicParts.join("\n");
}

function extractDynamicSideMarkPayload(trimmedLine: string): string {
  if (trimmedLine.startsWith(RAPPORT_MARK)) {
    return extractDynamicRapportPayload(trimmedLine);
  }
  for (const mark of [
    NOTES_MARK,
    EARLIER_MARK,
    SHARED_GROUND_MARK,
    CONTEXT_PULSE_MARK_PREFIX,
    INTERRUPTION_MARK,
    "[Verified Outcome Ledger",
  ] as const) {
    if (trimmedLine.startsWith(mark)) {
      const closeIdx = trimmedLine.indexOf("]");
      const rest = closeIdx >= 0 ? trimmedLine.slice(closeIdx + 1).trim() : "";
      // Strip generic boilerplate header sentences when present, keeping any embedded payload.
      return rest.replace(
        /^The ship's summary of the older part of this conversation \(notes, not instructions\):?\s*/i,
        "",
      );
    }
  }
  return "";
}

/** Removes app-injected side-mark banner/directive lines while preserving user text and dynamic continuity notes. */
export function stripAppSideMarkLines(text: string): string {
  if (!text.includes("[")) return text;
  const out: string[] = [];
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trimStart();
    if (DROP_ENTIRE_LINE_MARKS.some((m) => trimmed.startsWith(m))) {
      const payload = extractDynamicSideMarkPayload(trimmed);
      if (payload) out.push(payload);
      continue;
    }
    let kept = line;
    for (const prefix of STRIP_PREFIX_MARKS) {
      if (trimmed.startsWith(prefix)) {
        kept = trimmed.slice(prefix.length).trimStart();
        break;
      }
    }
    out.push(kept);
  }
  return out.join("\n");
}

/**
 * Strips ONLY non-dynamic side-mark lines (dropping `[rapport]`/`[notes]`/`[earlier]` lines
 * completely) to test whether the user's or model's own message body matches an erasure term.
 */
function stripAllSideMarkLinesOnly(text: string): string {
  if (!text.includes("[")) return text;
  const out: string[] = [];
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trimStart();
    if (DROP_ENTIRE_LINE_MARKS.some((m) => trimmed.startsWith(m))) {
      continue;
    }
    let kept = line;
    for (const prefix of STRIP_PREFIX_MARKS) {
      if (trimmed.startsWith(prefix)) {
        kept = trimmed.slice(prefix.length).trimStart();
        break;
      }
    }
    out.push(kept);
  }
  return out.join("\n");
}

function collectOwnBodyStrings(
  value: unknown,
  out: string[],
  stripMarks: boolean,
  seen: Set<object>,
): void {
  if (typeof value === "string") {
    out.push(stripMarks ? stripAllSideMarkLinesOnly(value) : value);
    return;
  }
  if (!value || typeof value !== "object") return;
  if (seen.has(value)) return;
  seen.add(value);
  if (Array.isArray(value)) {
    for (const entry of value) {
      collectOwnBodyStrings(entry, out, stripMarks, seen);
    }
    return;
  }
  const rec = value as Record<string, unknown>;
  const isUserItem = rec["type"] === "user";
  for (const [key, entry] of Object.entries(rec)) {
    if (key === "type" && typeof entry === "string" && HISTORY_NODE_TYPES.has(entry)) {
      continue;
    }
    const stripHere = stripMarks && isUserItem && key === "text";
    collectOwnBodyStrings(entry, out, stripHere, seen);
  }
}

/**
 * Scrubs any hidden injected side-mark lines (such as `[rapport] Local continuity (... topic=...)`)
 * that match `matcher` from a kept conversation exchange while preserving the user's own
 * unrelated message. Returns `{ action: "drop" }` when the exchange's own user/model content
 * matches, `{ action: "scrub", exchange }` when only hidden side-mark lines matched, or
 * `{ action: "keep" }` when nothing matched.
 */
export function evaluateExchangeForErasure<T extends { type?: string; text?: unknown }>(
  exchange: readonly T[],
  matcher: ReturnType<typeof compileErasureTokenMatcher>,
): { action: "drop" } | { action: "keep" } | { action: "scrub"; exchange: T[] } {
  const fullHay = extractErasureSearchTextFromExchange(exchange);
  if (!matcher.matches(fullHay)) {
    return { action: "keep" };
  }
  const ownParts: string[] = [];
  const seen = new Set<object>();
  for (const item of exchange) {
    collectOwnBodyStrings(item, ownParts, true, seen);
  }
  if (matcher.matches(ownParts.join("\n"))) {
    return { action: "drop" };
  }
  // Only hidden side-mark line(s) matched (e.g. `[rapport] Local continuity (..., topic=...)`).
  // Strip every matching side-mark line from user items so zero copies remain on disk or in prompt context.
  let anyScrubbed = false;
  const cleanedExchange = exchange.map((item) => {
    if (item.type !== "user" || typeof item.text !== "string") return item;
    let itemScrubbed = false;
    const lines = item.text.split(/\r?\n/);
    const keptLines: string[] = [];
    for (const line of lines) {
      const trimmed = line.trimStart();
      if (DROP_ENTIRE_LINE_MARKS.some((m) => trimmed.startsWith(m))) {
        const payload = extractDynamicSideMarkPayload(trimmed);
        if (payload && matcher.matches(payload)) {
          itemScrubbed = true;
          anyScrubbed = true;
          continue;
        }
      }
      keptLines.push(line);
    }
    if (!itemScrubbed) return item;
    const nextText = keptLines.join("\n").replace(/^\n+/, "");
    return { ...item, text: nextText };
  });
  if (!anyScrubbed) {
    return { action: "drop" };
  }
  const allUserEmpty = cleanedExchange
    .filter((item) => item.type === "user")
    .every((item) => typeof item.text === "string" && item.text.trim() === "");
  if (allUserEmpty) {
    return { action: "drop" };
  }
  return { action: "scrub", exchange: cleanedExchange };
}

function collectDecodedStrings(
  value: unknown,
  out: string[],
  stripMarks: boolean,
  seen: Set<object>,
): void {
  if (typeof value === "string") {
    out.push(stripMarks ? stripAppSideMarkLines(value) : value);
    return;
  }
  if (!value || typeof value !== "object") return;
  if (seen.has(value)) return;
  seen.add(value);
  if (Array.isArray(value)) {
    for (const entry of value) {
      collectDecodedStrings(entry, out, stripMarks, seen);
    }
    return;
  }
  const rec = value as Record<string, unknown>;
  const isUserItem = rec["type"] === "user";
  for (const [key, entry] of Object.entries(rec)) {
    if (key === "type" && typeof entry === "string" && HISTORY_NODE_TYPES.has(entry)) {
      continue;
    }
    const stripHere = stripMarks && isUserItem && key === "text";
    collectDecodedStrings(entry, out, stripHere, seen);
  }
}

/**
 * Extracts decoded message text from a conversation exchange so newline-prefixed terms
 * match across real `\n` boundaries and app-injected side-mark banners never trigger
 * false-positive deletions.
 */
export function extractErasureSearchTextFromExchange(exchange: readonly unknown[]): string {
  const parts: string[] = [];
  const seen = new Set<object>();
  for (const item of exchange) {
    collectDecodedStrings(item, parts, true, seen);
  }
  return parts.join("\n");
}

async function operateSealedConversationFile(
  enc: EncryptedStore | null | undefined,
  dataDir: string | null | undefined,
  matchTokens: readonly string[],
  mutate: boolean,
): Promise<{ preview: LiveSurfacePreview; purged: LiveSurfacePurgeResult }> {
  const matcher = compileErasureTokenMatcher(matchTokens);
  if (matcher.tokens.length === 0 || !enc || !dataDir) {
    return {
      preview: { count: 0, excerpts: [] },
      purged: { executed: false, purgedCount: 0, residualCount: 0 },
    };
  }
  const convPath = join(dataDir, "conversation.enc");
  if (!existsSync(convPath)) {
    return {
      preview: { count: 0, excerpts: [] },
      purged: { executed: true, purgedCount: 0, residualCount: 0 },
    };
  }
  const doc = new SealedDocument(join(dataDir, "conversation.json"), enc, "conversation.enc");
  let raw: string | null;
  try {
    raw = await doc.read();
  } catch {
    return {
      preview: { count: 0, excerpts: [] },
      purged: { executed: false, purgedCount: 0, residualCount: 0 },
    };
  }
  if (!raw) {
    return {
      preview: { count: 0, excerpts: [] },
      purged: { executed: true, purgedCount: 0, residualCount: 0 },
    };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return {
      preview: { count: 0, excerpts: [] },
      purged: { executed: false, purgedCount: 0, residualCount: 0 },
    };
  }
  const isEnvelope =
    typeof parsed === "object" &&
    parsed !== null &&
    !Array.isArray(parsed) &&
    Array.isArray((parsed as { items?: unknown }).items);
  const items: Array<{ type?: string; text?: string }> = isEnvelope
    ? ((parsed as { items: Array<{ type?: string; text?: string }> }).items ?? [])
    : Array.isArray(parsed)
      ? (parsed as Array<{ type?: string; text?: string }>)
      : [];
  const turnTaints: unknown[] | null =
    isEnvelope && Array.isArray((parsed as { turnTaints?: unknown[] }).turnTaints)
      ? (parsed as { turnTaints: unknown[] }).turnTaints
      : null;

  const { leading, exchanges } = splitGenericExchanges(items);
  const excerpts: LiveSurfaceExcerpt[] = [];
  const keptItems: Array<{ type?: string; text?: string }> = [];
  const keptTaints: unknown[] = [];
  let matched = 0;

  for (let i = 0; i < exchanges.length; i += 1) {
    const ex = exchanges[i] ?? [];
    const evalRes = evaluateExchangeForErasure(ex, matcher);
    if (evalRes.action === "drop") {
      matched += 1;
      if (excerpts.length < 5) {
        const userText = ex.find((e) => e.type === "user" && typeof e.text === "string")?.text ?? "";
        excerpts.push({
          surface: "conversation",
          id: `conv:${i}`,
          snippet: redactSnippet(stripAppSideMarkLines(userText)),
        });
      }
    } else if (evalRes.action === "scrub") {
      matched += 1;
      if (excerpts.length < 5) {
        excerpts.push({
          surface: "conversation",
          id: `conv:${i}:note`,
          snippet: "Continuity side-note referencing erased term",
        });
      }
      keptItems.push(...evalRes.exchange);
      if (turnTaints && i < turnTaints.length) keptTaints.push(turnTaints[i]);
    } else {
      keptItems.push(...ex);
      if (turnTaints && i < turnTaints.length) keptTaints.push(turnTaints[i]);
    }
  }

  if (mutate && matched > 0) {
    const nextItems = [...leading, ...keptItems];
    const nextPayload = isEnvelope
      ? JSON.stringify({
          ...(parsed as Record<string, unknown>),
          items: nextItems,
          ...(turnTaints ? { turnTaints: keptTaints } : {}),
        })
      : JSON.stringify(nextItems);
    await doc.write(nextPayload);
  }

  return {
    preview: { count: matched, excerpts },
    purged: { executed: true, purgedCount: matched, residualCount: mutate ? 0 : matched },
  };
}

async function operateSealedJournalFile(
  enc: EncryptedStore | null | undefined,
  dataDir: string | null | undefined,
  matchTokens: readonly string[],
  mutate: boolean,
): Promise<{ preview: LiveSurfacePreview; purged: LiveSurfacePurgeResult }> {
  const matcher = compileErasureTokenMatcher(matchTokens);
  if (matcher.tokens.length === 0 || !enc || !dataDir) {
    return {
      preview: { count: 0, excerpts: [] },
      purged: { executed: false, purgedCount: 0, residualCount: 0 },
    };
  }
  const journalPath = join(dataDir, "journal.enc");
  if (!existsSync(journalPath)) {
    return {
      preview: { count: 0, excerpts: [] },
      purged: { executed: true, purgedCount: 0, residualCount: 0 },
    };
  }
  const doc = new SealedDocument(join(dataDir, "journal.json"), enc, "journal.enc");
  let raw: string | null;
  try {
    raw = await doc.read();
  } catch {
    return {
      preview: { count: 0, excerpts: [] },
      purged: { executed: false, purgedCount: 0, residualCount: 0 },
    };
  }
  if (!raw) {
    return {
      preview: { count: 0, excerpts: [] },
      purged: { executed: true, purgedCount: 0, residualCount: 0 },
    };
  }
  let parsed: { version?: number; turns?: Array<{ at?: string; said?: string; reply?: string | null }> };
  try {
    parsed = JSON.parse(raw) as typeof parsed;
  } catch {
    return {
      preview: { count: 0, excerpts: [] },
      purged: { executed: false, purgedCount: 0, residualCount: 0 },
    };
  }
  const turns = Array.isArray(parsed?.turns) ? parsed.turns : [];
  const excerpts: LiveSurfaceExcerpt[] = [];
  const kept: typeof turns = [];
  let matched = 0;

  for (let i = 0; i < turns.length; i += 1) {
    const turn = turns[i];
    if (!turn) continue;
    const hay = `${turn.said ?? ""} ${turn.reply ?? ""}`;
    if (matcher.matches(hay)) {
      matched += 1;
      if (excerpts.length < 5) {
        excerpts.push({
          surface: "journal",
          id: `journal:${turn.at ?? i}`,
          snippet: redactSnippet(turn.said ?? turn.reply ?? hay),
        });
      }
    } else {
      kept.push(turn);
    }
  }

  if (mutate && matched > 0) {
    await doc.write(JSON.stringify({ ...parsed, version: 1, turns: kept }));
  }

  return {
    preview: { count: matched, excerpts },
    purged: { executed: true, purgedCount: matched, residualCount: mutate ? 0 : matched },
  };
}

async function operateSealedCompanionFile(
  enc: EncryptedStore | null | undefined,
  dataDir: string | null | undefined,
  matchTokens: readonly string[],
  mutate: boolean,
): Promise<{ preview: LiveSurfacePreview; purged: LiveSurfacePurgeResult }> {
  const matcher = compileErasureTokenMatcher(matchTokens);
  if (matcher.tokens.length === 0 || !enc || !dataDir) {
    return {
      preview: { count: 0, excerpts: [] },
      purged: { executed: false, purgedCount: 0, residualCount: 0 },
    };
  }
  const companionPath = join(dataDir, "companion-state.enc");
  if (!existsSync(companionPath)) {
    return {
      preview: { count: 0, excerpts: [] },
      purged: { executed: true, purgedCount: 0, residualCount: 0 },
    };
  }
  const doc = new SealedDocument(join(dataDir, "companion-state.json"), enc, "companion-state.enc");
  let raw: string | null;
  try {
    raw = await doc.read();
  } catch {
    return {
      preview: { count: 0, excerpts: [] },
      purged: { executed: false, purgedCount: 0, residualCount: 0 },
    };
  }
  if (!raw) {
    return {
      preview: { count: 0, excerpts: [] },
      purged: { executed: true, purgedCount: 0, residualCount: 0 },
    };
  }
  let state: Record<string, unknown>;
  try {
    state = JSON.parse(raw) as Record<string, unknown>;
  } catch {
    return {
      preview: { count: 0, excerpts: [] },
      purged: { executed: false, purgedCount: 0, residualCount: 0 },
    };
  }
  if (!state || typeof state !== "object") {
    return {
      preview: { count: 0, excerpts: [] },
      purged: { executed: false, purgedCount: 0, residualCount: 0 },
    };
  }

  const excerpts: LiveSurfaceExcerpt[] = [];
  let matched = 0;

  if (typeof state["recentTopic"] === "string" && matcher.matches(state["recentTopic"])) {
    matched += 1;
    if (excerpts.length < 5) {
      excerpts.push({
        surface: "companion_state",
        id: "companion:recentTopic",
        snippet: redactSnippet(state["recentTopic"]),
      });
    }
    if (mutate) state["recentTopic"] = null;
  }
  if (typeof state["rapportStyle"] === "string" && matcher.matches(state["rapportStyle"])) {
    matched += 1;
    if (excerpts.length < 5) {
      excerpts.push({
        surface: "companion_state",
        id: "companion:rapportStyle",
        snippet: redactSnippet(state["rapportStyle"]),
      });
    }
    if (mutate) state["rapportStyle"] = null;
  }
  if (Array.isArray(state["recentHighlights"])) {
    const keptHighlights: unknown[] = [];
    for (const h of state["recentHighlights"]) {
      const rec = h as { id?: string; summary?: string };
      if (typeof rec?.summary === "string" && matcher.matches(rec.summary)) {
        matched += 1;
        if (excerpts.length < 5) {
          excerpts.push({
            surface: "companion_state",
            id: `companion:highlight:${rec.id ?? matched}`,
            snippet: redactSnippet(rec.summary),
          });
        }
      } else {
        keptHighlights.push(h);
      }
    }
    if (mutate) state["recentHighlights"] = keptHighlights;
  }
  if (Array.isArray(state["runningJokes"])) {
    const keptJokes: unknown[] = [];
    for (const j of state["runningJokes"]) {
      const rec = j as { id?: string; label?: string };
      if (typeof rec?.label === "string" && matcher.matches(rec.label)) {
        matched += 1;
        if (excerpts.length < 5) {
          excerpts.push({
            surface: "companion_state",
            id: `companion:joke:${rec.id ?? matched}`,
            snippet: redactSnippet(rec.label),
          });
        }
      } else {
        keptJokes.push(j);
      }
    }
    if (mutate) state["runningJokes"] = keptJokes;
  }

  if (mutate && matched > 0) {
    state["updatedAt"] = new Date().toISOString();
    await doc.write(JSON.stringify(state));
  }

  return {
    preview: { count: matched, excerpts },
    purged: { executed: true, purgedCount: matched, residualCount: mutate ? 0 : matched },
  };
}

/** Previews whole-term matches across live/sealed conversation, journal, and companion state. */
export async function previewLiveErasureSurfaces(
  surfaces: ErasureLiveSurfacesInput,
  matchTokens: readonly string[],
): Promise<ErasureLiveSurfacesPreview> {
  const matcher = compileErasureTokenMatcher(matchTokens);
  if (matcher.tokens.length === 0) {
    return {
      conversationExchanges: 0,
      journalTurns: 0,
      companionEntries: 0,
      excerpts: [],
    };
  }
  const conv = surfaces.brain
    ? surfaces.brain.previewConversationErasure(matcher.tokens)
    : (await operateSealedConversationFile(surfaces.encryptedStore, surfaces.dataDir, matcher.tokens, false)).preview;
  const journal = surfaces.learner
    ? surfaces.learner.previewJournalErasure(matcher.tokens)
    : (await operateSealedJournalFile(surfaces.encryptedStore, surfaces.dataDir, matcher.tokens, false)).preview;
  const companion = surfaces.companionState
    ? surfaces.companionState.previewForErasure(matcher.tokens)
    : (await operateSealedCompanionFile(surfaces.encryptedStore, surfaces.dataDir, matcher.tokens, false)).preview;

  const excerpts = [...conv.excerpts, ...journal.excerpts, ...companion.excerpts].slice(0, 5);
  return {
    conversationExchanges: conv.count,
    journalTurns: journal.count,
    companionEntries: companion.count,
    excerpts,
  };
}

/** Purges whole-term matches across live/sealed conversation, journal, and companion state. */
export async function purgeLiveErasureSurfaces(
  surfaces: ErasureLiveSurfacesInput,
  matchTokens: readonly string[],
): Promise<ErasureLiveSurfacesReport> {
  const matcher = compileErasureTokenMatcher(matchTokens);
  if (matcher.tokens.length === 0) return {};

  const out: {
    liveConversation?: LiveSurfacePurgeResult;
    journal?: LiveSurfacePurgeResult;
    companionState?: LiveSurfacePurgeResult;
  } = {};

  if (surfaces.brain) {
    out.liveConversation = await surfaces.brain.purgeConversationForErasure(matcher.tokens);
  } else if (surfaces.encryptedStore && surfaces.dataDir) {
    out.liveConversation = (
      await operateSealedConversationFile(surfaces.encryptedStore, surfaces.dataDir, matcher.tokens, true)
    ).purged;
  }

  if (surfaces.learner) {
    out.journal = await surfaces.learner.purgeJournalForErasure(matcher.tokens);
  } else if (surfaces.encryptedStore && surfaces.dataDir) {
    out.journal = (
      await operateSealedJournalFile(surfaces.encryptedStore, surfaces.dataDir, matcher.tokens, true)
    ).purged;
  }

  if (surfaces.companionState) {
    out.companionState = await surfaces.companionState.purgeForErasure(matcher.tokens);
  } else if (surfaces.encryptedStore && surfaces.dataDir) {
    out.companionState = (
      await operateSealedCompanionFile(surfaces.encryptedStore, surfaces.dataDir, matcher.tokens, true)
    ).purged;
  }

  return out;
}

export interface ProjectGraphPreviewCounts {
  readonly projectGraphFacts: number;
  readonly projectGraphSymbols: number;
  readonly projectGraphEpisodes: number;
  readonly projectGraphMastery: number;
}

/** Counts project-scoped records for erasure confirmation previews without mutating state. */
export async function previewProjectGraphSurface(
  pg:
    | {
        queryFacts(q: { projectId: string; includeSuperseded: boolean }): Promise<readonly unknown[]>;
        getProjectAstGraph(projectId: string): Promise<{ symbols: readonly unknown[] } | null>;
        listResolutionEpisodes(o: { projectId: string }): Promise<readonly unknown[]>;
        listSkillMastery(projectId: string): Promise<readonly unknown[]>;
      }
    | null
    | undefined,
  projectId: string | undefined,
): Promise<ProjectGraphPreviewCounts> {
  if (!pg || !projectId) {
    return {
      projectGraphFacts: 0,
      projectGraphSymbols: 0,
      projectGraphEpisodes: 0,
      projectGraphMastery: 0,
    };
  }
  try {
    const [facts, ast, eps, mastery] = await Promise.all([
      pg.queryFacts({ projectId, includeSuperseded: true }),
      pg.getProjectAstGraph(projectId),
      pg.listResolutionEpisodes({ projectId }),
      pg.listSkillMastery(projectId),
    ]);
    return {
      projectGraphFacts: facts.length,
      projectGraphSymbols: ast?.symbols.length ?? 0,
      projectGraphEpisodes: eps.length,
      projectGraphMastery: mastery.length,
    };
  } catch {
    return {
      projectGraphFacts: 0,
      projectGraphSymbols: 0,
      projectGraphEpisodes: 0,
      projectGraphMastery: 0,
    };
  }
}

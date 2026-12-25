import { join } from "node:path";
import { eraseCompanionSlots, slotHoldsErased, type CompanionSlots } from "./companionState.ts";
import type { EncryptedStore } from "./encryptedStore.ts";
import {
  ownerWordsIn,
  ownWordsHold,
  withoutNotesHolding,
  type ErasureMatcher,
} from "./erasureHiddenNotes.ts";
import { compileErasureTokenMatcher, savedTextMatches } from "./memory/policy.ts";
import { SealedDocument } from "./sealedFile.ts";
import { withoutSecrets } from "./secrets.ts";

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

/** What was purged, with the owner's words in it: what was made from them elsewhere goes too. */
export interface OwnerWordsPurgeResult extends LiveSurfacePurgeResult {
  readonly erasedTexts?: readonly string[];
}

export interface BrainErasureSurface {
  previewConversationErasure(matchTokens: readonly string[]): LiveSurfacePreview;
  purgeConversationForErasure(matchTokens: readonly string[]): Promise<OwnerWordsPurgeResult>;
}

export interface LearnerErasureSurface {
  previewJournalErasure(matchTokens: readonly string[]): LiveSurfacePreview;
  purgeJournalForErasure(matchTokens: readonly string[]): Promise<OwnerWordsPurgeResult>;
}

export interface CompanionStateErasureSurface {
  previewForErasure(matchTokens: readonly string[]): LiveSurfacePreview;
  purgeForErasure(
    matchTokens: readonly string[],
    erasedTexts?: readonly string[],
  ): Promise<LiveSurfacePurgeResult>;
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

/** Her expression in a reply (`[[happy]]`): a direction to the app, never something said. */
const EXPRESSION_RE = /\[\[[a-z]{1,20}\]\]/gi;

/** Every string in a saved item, except the names the app gave the kinds of item and its tools. */
function collectSaid(value: unknown, out: string[], seen: Set<object>): void {
  if (typeof value === "string") {
    out.push(value.replace(EXPRESSION_RE, " "));
    return;
  }
  if (!value || typeof value !== "object" || seen.has(value)) return;
  seen.add(value);
  if (Array.isArray(value)) {
    for (const entry of value) collectSaid(entry, out, seen);
    return;
  }
  const rec = value as Record<string, unknown>;
  for (const [key, entry] of Object.entries(rec)) {
    if (key === "type" && typeof entry === "string" && HISTORY_NODE_TYPES.has(entry)) continue;
    if (key === "name" && rec["type"] === "functionCall") continue;
    collectSaid(entry, out, seen);
  }
}

type SavedItem = { type?: string; text?: unknown };

/** The text of an exchange's user item, when it is one that is split into his words and notes. */
function userTextOf(item: SavedItem): string | null {
  return item.type === "user" && typeof item.text === "string" ? item.text : null;
}

/** Whether what was said in an exchange, by him or by her, holds what is erased. */
function exchangeHolds(
  exchange: readonly SavedItem[],
  matcher: ErasureMatcher,
  ownChars: number | undefined,
): boolean {
  const said: string[] = [];
  const seen = new Set<object>();
  for (const item of exchange) {
    const text = userTextOf(item);
    if (text === null) {
      collectSaid(item, said, seen);
      continue;
    }
    if (ownWordsHold(text, matcher, ownChars)) return true;
    collectSaid({ ...item, text: undefined }, said, seen);
  }
  // Joined by line breaks, so a term never runs from one item into the next.
  return matcher.matches(said.join("\n"));
}

/** Where the owner's words end in an exchange, as `TurnTaintProvenance.ownChars` records it. */
function ownCharsOf(taint: unknown): number | undefined {
  const chars = (taint as { ownChars?: unknown } | undefined)?.ownChars;
  return typeof chars === "number" ? chars : undefined;
}

export interface ConversationErasure<T, P> {
  /** The items and their provenance, without what is erased. */
  readonly items: T[];
  readonly taints: P[];
  /** How many exchanges were dropped, or had a note beside them removed. */
  readonly count: number;
  readonly excerpts: readonly LiveSurfaceExcerpt[];
  /** The owner's words in the exchanges that were dropped. */
  readonly erasedTexts: readonly string[];
}

/**
 * Takes what is erased out of a conversation. An exchange in which he or she said it is dropped.
 * One where only the app's own notes hold it stays, without each such note: a memory that names
 * him, or the `[rapport]` topic taken from a message that is dropped.
 */
export function eraseFromConversation<T extends SavedItem, P>(
  items: readonly T[],
  taints: readonly P[] | null,
  matcher: ErasureMatcher,
): ConversationErasure<T, P> {
  const { leading, exchanges } = splitGenericExchanges(items);
  // Provenance that does not line up with the exchanges says nothing about any one of them.
  const aligned = taints !== null && taints.length === exchanges.length ? taints : null;
  const dropped = exchanges.map((exchange, i) =>
    exchangeHolds(exchange, matcher, ownCharsOf(aligned?.[i])),
  );
  const ownerWords = (i: number): string =>
    (exchanges[i] ?? [])
      .flatMap((item) => userTextOf(item) ?? [])
      .map((text) => ownerWordsIn(text, ownCharsOf(aligned?.[i])))
      .join("\n");
  const erasedTexts = exchanges.flatMap((_, i) => {
    const words = dropped[i] ? ownerWords(i) : "";
    return words === "" ? [] : [words];
  });

  const kept: T[] = [...leading];
  const keptTaints: P[] = [];
  const excerpts: LiveSurfaceExcerpt[] = [];
  let count = 0;
  exchanges.forEach((exchange, i) => {
    let scrubbed = false;
    const rest = exchange.flatMap((item) => {
      const text = userTextOf(item);
      if (dropped[i] || text === null) return [item];
      const without = withoutNotesHolding(text, matcher, erasedTexts, ownCharsOf(aligned?.[i]));
      if (without === null) return [item];
      scrubbed = true;
      return [{ ...item, text: without }];
    });
    // A message that was nothing but the note leaves nothing to keep.
    const emptied =
      scrubbed &&
      rest.every((item) => (userTextOf(item) ?? "").trim() === "" || item.type !== "user");
    if (dropped[i] || scrubbed) {
      count += 1;
      if (excerpts.length < 5) {
        const words = redactSnippet(ownerWords(i));
        excerpts.push({
          surface: "conversation",
          id: dropped[i] ? `conv:${i}` : `conv:${i}:note`,
          snippet: dropped[i] ? words : `Her own note beside: ${words}`,
        });
      }
    }
    if (dropped[i] || emptied) return;
    kept.push(...rest);
    const taint = taints?.[i];
    if (taint !== undefined) keptTaints.push(taint);
  });
  return { items: kept, taints: keptTaints, count, excerpts, erasedTexts };
}

/** What a turn waiting to be written up says: his words, her answer and what she did. */
export function journalTurnText(turn: {
  said?: string;
  reply?: string | null;
  did?: readonly { detail?: string }[];
}): string {
  return [
    turn.said ?? "",
    turn.reply ?? "",
    ...(turn.did ?? []).map((did) => did.detail ?? ""),
  ].join("\n");
}

/** What erasing from one saved document comes to; null when it is not in a form that can be read. */
interface DocumentErasure {
  readonly next: unknown;
  readonly count: number;
  readonly excerpts: readonly LiveSurfaceExcerpt[];
  readonly erasedTexts?: readonly string[];
}

interface SealedFileErasure {
  readonly preview: LiveSurfacePreview;
  readonly purged: OwnerWordsPurgeResult;
}

/** The sealed files, for when the owner of one is not running. */
async function eraseFromSealedFile(
  surfaces: ErasureLiveSurfacesInput,
  stem: "conversation" | "journal" | "companion-state",
  matcher: ErasureMatcher,
  mutate: boolean,
  erase: (saved: unknown) => DocumentErasure | null,
): Promise<SealedFileErasure> {
  const { encryptedStore: enc, dataDir } = surfaces;
  const outcome = (executed: boolean, count: number, left: number): SealedFileErasure => ({
    preview: { count, excerpts: [] },
    purged: { executed, purgedCount: mutate ? count : 0, residualCount: left },
  });
  if (!enc || !dataDir) return outcome(false, 0, 0);
  const doc = new SealedDocument(join(dataDir, `${stem}.json`), enc, `${stem}.enc`);
  const holds = (text: string): boolean => savedTextMatches(matcher, text);
  try {
    let raw: string | null = null;
    try {
      raw = await doc.read();
    } catch (error) {
      if (doc.hasTransientReadFailure()) throw error;
    }
    let result: DocumentErasure | null = null;
    if (raw !== null) {
      try {
        result = erase(JSON.parse(raw));
      } catch {
        // not JSON: looked through as text below
      }
      if (result === null) doc.keepAsideOnNextWrite();
    }
    if (!mutate) {
      if (result) return { ...outcome(true, 0, result.count), preview: result };
      const count = raw !== null && holds(raw) ? 1 : 0;
      return outcome(true, count, count);
    }
    if (result && result.count > 0) await doc.write(JSON.stringify(result.next));
    // Its owner would start afresh beside a copy it cannot use, and so does an erase.
    else if (doc.movesAsideOnNextWrite) await doc.setAside();
    const count = (result?.count ?? 0) + (await doc.dropKeptAside(holds));
    return {
      preview: { count, excerpts: result?.excerpts ?? [] },
      purged: {
        executed: true,
        purgedCount: count,
        residualCount: 0,
        ...(result?.erasedTexts ? { erasedTexts: result.erasedTexts } : {}),
      },
    };
  } catch (error) {
    console.warn(`[erasure] "${stem}.enc" could not be erased from for now:`, error);
    return outcome(false, 0, 1);
  }
}

function eraseFromSealedConversation(
  surfaces: ErasureLiveSurfacesInput,
  matcher: ErasureMatcher,
  mutate: boolean,
): Promise<SealedFileErasure> {
  return eraseFromSealedFile(surfaces, "conversation", matcher, mutate, (saved) => {
    const envelope = Array.isArray(saved)
      ? null
      : (saved as { items?: unknown; turnTaints?: unknown } | null);
    const items = envelope === null ? saved : envelope.items;
    if (!Array.isArray(items)) return null;
    const taints = Array.isArray(envelope?.turnTaints) ? (envelope.turnTaints as unknown[]) : null;
    const erased = eraseFromConversation(items as SavedItem[], taints, matcher);
    return {
      next:
        envelope === null
          ? erased.items
          : { ...envelope, items: erased.items, ...(taints ? { turnTaints: erased.taints } : {}) },
      count: erased.count,
      excerpts: erased.excerpts,
      erasedTexts: erased.erasedTexts,
    };
  });
}

function eraseFromSealedJournal(
  surfaces: ErasureLiveSurfacesInput,
  matcher: ErasureMatcher,
  mutate: boolean,
): Promise<SealedFileErasure> {
  return eraseFromSealedFile(surfaces, "journal", matcher, mutate, (saved) => {
    type Turn = { at?: string; said?: string; reply?: string | null; did?: { detail?: string }[] };
    const turns = (saved as { turns?: unknown } | null)?.turns;
    if (!Array.isArray(turns)) return null;
    const gone = (turns as Turn[]).filter((turn) => matcher.matches(journalTurnText(turn)));
    return {
      next: { ...(saved as object), turns: turns.filter((turn) => !gone.includes(turn as Turn)) },
      count: gone.length,
      excerpts: gone.slice(0, 5).map((turn, i) => ({
        surface: "journal",
        id: `journal:${turn.at ?? i}`,
        snippet: redactSnippet(turn.said || turn.reply || journalTurnText(turn)),
      })),
      erasedTexts: gone.map((turn) => turn.said ?? ""),
    };
  });
}

function eraseFromSealedCompanionState(
  surfaces: ErasureLiveSurfacesInput,
  matcher: ErasureMatcher,
  mutate: boolean,
  erasedTexts: readonly string[] = [],
): Promise<SealedFileErasure> {
  return eraseFromSealedFile(surfaces, "companion-state", matcher, mutate, (saved) => {
    if (typeof saved !== "object" || saved === null) return null;
    const erased = eraseCompanionSlots(saved as CompanionSlots, (slot) =>
      slotHoldsErased(slot, matcher, erasedTexts),
    );
    return { ...erased, next: { ...erased.next, updatedAt: new Date().toISOString() } };
  });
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
    : (await eraseFromSealedConversation(surfaces, matcher, false)).preview;
  const journal = surfaces.learner
    ? surfaces.learner.previewJournalErasure(matcher.tokens)
    : (await eraseFromSealedJournal(surfaces, matcher, false)).preview;
  const companion = surfaces.companionState
    ? surfaces.companionState.previewForErasure(matcher.tokens)
    : (await eraseFromSealedCompanionState(surfaces, matcher, false)).preview;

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

  // A saved copy is looked through only where its owner is not running.
  const files = Boolean(surfaces.encryptedStore && surfaces.dataDir);
  const out: {
    liveConversation?: LiveSurfacePurgeResult;
    journal?: LiveSurfacePurgeResult;
    companionState?: LiveSurfacePurgeResult;
  } = {};
  const erasedTexts: string[] = [];
  // The report is kept as a receipt, so the words that were erased never go into it.
  const reported = ({
    erasedTexts: words = [],
    ...counts
  }: OwnerWordsPurgeResult): LiveSurfacePurgeResult => {
    erasedTexts.push(...words);
    return counts;
  };

  if (surfaces.brain) {
    out.liveConversation = reported(
      await surfaces.brain.purgeConversationForErasure(matcher.tokens),
    );
  } else if (files) {
    out.liveConversation = reported(
      (await eraseFromSealedConversation(surfaces, matcher, true)).purged,
    );
  }

  if (surfaces.learner) {
    out.journal = reported(await surfaces.learner.purgeJournalForErasure(matcher.tokens));
  } else if (files) {
    out.journal = reported((await eraseFromSealedJournal(surfaces, matcher, true)).purged);
  }

  // Last, as what she keeps of him was made from the messages erased above.
  if (surfaces.companionState) {
    out.companionState = await surfaces.companionState.purgeForErasure(matcher.tokens, erasedTexts);
  } else if (files) {
    out.companionState = (
      await eraseFromSealedCompanionState(surfaces, matcher, true, erasedTexts)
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
        queryFacts(q: {
          projectId: string;
          includeSuperseded: boolean;
        }): Promise<readonly unknown[]>;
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

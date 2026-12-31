import { join } from "node:path";
import type { KeptPlaceId } from "../shared/wordPlaces.ts";
import { eraseCompanionSlots, slotHoldsErased, type CompanionSlots } from "./companionState.ts";
import type { EncryptedStore } from "./encryptedStore.ts";
import { ownerWordsIn, ownWordsHold, withoutNotesHolding } from "./erasureHiddenNotes.ts";
import {
  compileErasureTokenMatcher,
  keptTextWithout,
  savedTextMatches,
  type ErasureMatcher,
} from "./memory/policy.ts";
import { leftAfterErase, SealedDocument } from "./sealedFile.ts";
import { withoutSecrets } from "./secrets.ts";
import type { PlaceErased, PlacesPreview, WordPlacesSurface } from "./erasurePlaces.ts";
import type { Erased } from "./wordsKept.ts";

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
  /** The owner's words in what goes: what was made from them elsewhere goes too. */
  readonly erasedTexts?: readonly string[];
}

export interface LiveSurfacePurgeResult {
  readonly executed: boolean;
  readonly purgedCount: number;
  /** What still holds it, or may: `uncheckedCopies` are counted among them. */
  readonly residualCount: number;
  /** Damaged copies set aside earlier that do not open, so they could not be looked through. */
  readonly uncheckedCopies?: number;
}

/** What was purged, with the owner's words in it: what was made from them elsewhere goes too. */
export interface OwnerWordsPurgeResult extends LiveSurfacePurgeResult {
  readonly erasedTexts?: readonly string[];
}

export interface BrainErasureSurface {
  /** False before her first turn: the saved conversation is only in its file then. */
  hasSavedConversation?(): boolean;
  previewConversationErasure(matchTokens: readonly string[]): LiveSurfacePreview;
  purgeConversationForErasure(matchTokens: readonly string[]): Promise<OwnerWordsPurgeResult>;
}

export interface LearnerErasureSurface {
  previewJournalErasure(
    matchTokens: readonly string[],
    erasedTexts?: readonly string[],
  ): LiveSurfacePreview;
  purgeJournalForErasure(
    matchTokens: readonly string[],
    erasedTexts?: readonly string[],
    untilMs?: number,
  ): Promise<OwnerWordsPurgeResult>;
}

export interface CompanionStateErasureSurface {
  previewForErasure(
    matchTokens: readonly string[],
    erasedTexts?: readonly string[],
  ): LiveSurfacePreview;
  purgeForErasure(
    matchTokens: readonly string[],
    erasedTexts?: readonly string[],
    untilMs?: number,
  ): Promise<LiveSurfacePurgeResult>;
}

export interface ErasureLiveSurfacesInput {
  readonly brain?: BrainErasureSurface | null;
  readonly learner?: LearnerErasureSurface | null;
  readonly companionState?: CompanionStateErasureSurface | null;
  readonly wordPlaces?: WordPlacesSurface | null;
  readonly encryptedStore?: EncryptedStore | null;
  readonly dataDir?: string | null;
}

export interface ErasureLiveSurfacesPreview {
  readonly conversationExchanges: number;
  readonly journalTurns: number;
  readonly companionEntries: number;
  /** How many go from each place of `WORD_PLACES`. */
  readonly places: PlacesPreview["counts"];
  /** What is left alone on purpose and mentions it. */
  readonly kept: readonly KeptPlaceId[];
  readonly excerpts: readonly (LiveSurfaceExcerpt | PlacesPreview["excerpts"][number])[];
}

export interface ErasureLiveSurfacesReport {
  readonly liveConversation?: LiveSurfacePurgeResult;
  readonly journal?: LiveSurfacePurgeResult;
  readonly companionState?: LiveSurfacePurgeResult;
  readonly wordPlaces?: {
    readonly places: PlaceErased[];
    readonly kept: KeptPlaceId[];
  };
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

/** Her expression in a reply (`[[happy]]`): a direction to the app, never something said. */
const EXPRESSION_RE = /\[\[[a-z]{1,20}\]\]/gi;

/** The part of a tool's name that is not the app's: what follows the prefix, if it has one. */
function nameGivenIn(tool: string): string | undefined {
  return /^[a-z0-9]+:(.+)$/is.exec(tool)?.[1];
}

/**
 * Whether the name of a tool holds what is erased. The app's own tools have plain names, which
 * are nobody's words. One with a prefix (`workflow:<slug>`, `skill:<slug>`, `mcp:<server>.<tool>`)
 * is named after what he called it, written as a slug: "Letter to Günther" is `letter-to-g-nther`.
 */
export function toolNameHolds(name: string, matcher: ErasureMatcher): boolean {
  const given = nameGivenIn(name);
  if (given === undefined) return false;
  // An underscore joins the words of a tool's own name: `search_messages` holds no "messages".
  if (matcher.matches(given.replaceAll("_", "0"))) return true;
  const slug = (text: string): string => text.toLowerCase().replace(/[^a-z0-9]+/g, "-");
  const calledSo = `-${slug(given.split(/[.:/]/, 1)[0] ?? "")}-`;
  // Written with its marks apart, "Günther" is `gu-nther`, and "İbrahim" always is `i-brahim`.
  return matcher.tokens.some((token) =>
    [token, token.normalize("NFD"), token.replace(/\bi/g, "i-")].some((spelled) => {
      const term = slug(spelled).replace(/^-|-$/g, "");
      return term.length >= 2 && calledSo.includes(`-${term}-`);
    }),
  );
}

/** What holds one of `tokens`; null when none of them is a term that can be looked for. */
export function erasedHolding(tokens: readonly string[], until?: number): Erased | null {
  const matcher = compileErasureTokenMatcher(tokens);
  if (matcher.tokens.length === 0) return null;
  return {
    holds: (text) => matcher.matchesSaved(text),
    holdsTool: (name) => toolNameHolds(name, matcher),
    ...(until === undefined ? {} : { until }),
  };
}

/**
 * What the engine writes in an item about the item (its kind, whether a thought was ended, when it
 * began): never said by anyone, nor shown.
 */
const ENGINE_FIELDS: ReadonlySet<string> = new Set([
  "type",
  "segmentType",
  "ended",
  "startTime",
  "endTime",
  "startsNewChunk",
]);

/** Whether a text of the conversation holds what is erased. */
function textHolds(text: string, matcher: ErasureMatcher): boolean {
  return matcher.matchesSaved(text.includes("[[") ? text.replace(EXPRESSION_RE, " ") : text);
}

/**
 * Whether what a tool was given, or gave back, holds what is erased. At the top of it a plain field
 * name is the tool's own (`{ volume: 11 }`), and so are `true` and `null` anywhere. Any other key is
 * something given: "Anna Berg", or "marten" further inside (`{ people: { marten: 12 } }`).
 */
function toolDataHolds(
  value: unknown,
  matcher: ErasureMatcher,
  top = true,
  seen = new Set<object>(),
): boolean {
  if (typeof value === "number") return matcher.matches(String(value));
  if (typeof value === "string") {
    if (!textHolds(value, matcher)) return false;
    if (!top || !/^\s*[{[]/.test(value)) return true;
    // JSON it gave back as text is looked at like what it gave back as it is.
    let parsed: unknown;
    try {
      parsed = JSON.parse(value);
    } catch {
      return true;
    }
    return toolDataHolds(parsed, matcher, true, seen);
  }
  if (!value || typeof value !== "object" || seen.has(value)) return false;
  seen.add(value);
  if (Array.isArray(value)) return value.some((entry) => toolDataHolds(entry, matcher, top, seen));
  return Object.entries(value).some(
    ([key, entry]) =>
      ((!top || !/^[a-z]\w*$/.test(key)) && matcher.matches(key)) ||
      toolDataHolds(entry, matcher, false, seen),
  );
}

/** Whether what was said or shown in a saved item holds what is erased. */
function itemHolds(value: unknown, matcher: ErasureMatcher): boolean {
  if (typeof value === "string") return textHolds(value, matcher);
  if (!value || typeof value !== "object") return false;
  if (Array.isArray(value)) return value.some((entry) => itemHolds(entry, matcher));
  const rec = value as Record<string, unknown>;
  if (rec["type"] === "functionCall") {
    const { name, description, params, result, rawCall } = rec;
    return (
      toolNameHolds(String(name), matcher) ||
      // The app's own words about its own tool are nobody's.
      (nameGivenIn(String(name)) !== undefined && itemHolds(description, matcher)) ||
      toolDataHolds(params, matcher) ||
      toolDataHolds(result, matcher) ||
      // The call as it was written: its name, and what it was given, once more.
      (params === undefined && toolDataHolds(rawCall, matcher))
    );
  }
  // A thought is there twice: as text, and once more in the engine's own notation (`raw`).
  const twice = typeof rec["text"] === "string";
  return Object.entries(rec).some(
    ([key, entry]) =>
      !ENGINE_FIELDS.has(key) && !(twice && key === "raw") && itemHolds(entry, matcher),
  );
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
  return exchange.some((item) => {
    const text = userTextOf(item);
    if (text === null) return itemHolds(item, matcher);
    return (
      ownWordsHold(text, matcher, ownChars) || itemHolds({ ...item, text: undefined }, matcher)
    );
  });
}

/** Where the owner's words end in an exchange, as `TurnTaintProvenance.ownChars` records it. */
function ownCharsOf(taint: unknown): number | undefined {
  const chars = (taint as { ownChars?: unknown } | undefined)?.ownChars;
  return typeof chars === "number" ? chars : undefined;
}

/** The program she saw the screen of, by its name. */
function seenInHolds(taint: unknown, matcher: ErasureMatcher): boolean {
  const seenIn = (taint as { visualTaintSource?: unknown } | undefined)?.visualTaintSource;
  return typeof seenIn === "string" && matcher.matches(seenIn);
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
 * him, the `[rapport]` topic taken from a message that is dropped, or the record of the answer
 * he cut in on when that exchange is. So does one where only the program she saw is named so.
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
      const beside = { texts: erasedTexts, previous: dropped[i - 1] === true };
      const without = withoutNotesHolding(text, matcher, beside, ownCharsOf(aligned?.[i]));
      if (without === null) return [item];
      scrubbed = true;
      return [{ ...item, text: without }];
    });
    // A message that was nothing but the note leaves nothing to keep.
    const emptied =
      scrubbed &&
      rest.every((item) => (userTextOf(item) ?? "").trim() === "" || item.type !== "user");
    const taint = taints?.[i];
    const named = seenInHolds(taint, matcher);
    if (dropped[i] || scrubbed || named) {
      count += 1;
      if (excerpts.length < 5) {
        const words = redactSnippet(ownerWords(i));
        excerpts.push({
          surface: "conversation",
          id: dropped[i] ? `conv:${i}` : `conv:${i}:note`,
          snippet: dropped[i]
            ? words
            : `${scrubbed ? "Her own note" : "The program she saw"} beside: ${words}`,
        });
      }
    }
    if (dropped[i] || emptied) return;
    kept.push(...rest);
    // That she saw the screen stays known: it is what makes her ask before she acts.
    if (taint !== undefined) {
      keptTaints.push(named ? { ...taint, visualTaintSource: undefined } : taint);
    }
  });
  return { items: kept, taints: keptTaints, count, excerpts, erasedTexts };
}

/** A turn waiting to be written up, as `journal.enc` holds it. */
export interface SavedJournalTurn {
  readonly at?: string;
  readonly said?: string;
  readonly reply?: string | null;
  readonly did?: readonly { readonly tool?: string; readonly detail?: string }[];
}

/** A turn that goes, as he is shown it before he confirms. */
export function journalExcerpt(turn: SavedJournalTurn, index: number): LiveSurfaceExcerpt {
  const did = (turn.did ?? []).map(({ detail }) => detail ?? "").join(" ");
  return {
    surface: "journal",
    id: `journal:${turn.at || index}`,
    snippet: redactSnippet(turn.said || turn.reply || did),
  };
}

/** What the journal cuts each part of a turn to, "…" put after it. */
export const JOURNAL_CHARS = { said: 500, reply: 400, detail: 200 } as const;
/** Shorter than what the journal kept of any message it cut: such a "…" is his own. */
const JOURNAL_CUT_MIN = 200;

/**
 * What an erase leaves of a turn waiting to be written up; null when it goes: his words, her
 * answer or what she did hold it. Of a long message that is erased (`erasedTexts`) the journal
 * kept the beginning, which goes too.
 */
export function journalTurnWithout<T extends SavedJournalTurn>(
  turn: T,
  matcher: ErasureMatcher,
  erasedTexts: readonly string[] = [],
): T | null {
  const { said = "", reply = null, did = [] } = turn;
  if (did.some(({ tool }) => toolNameHolds(tool ?? "", matcher))) return null;
  if (
    said.length > JOURNAL_CUT_MIN &&
    said.endsWith("…") &&
    erasedTexts.some((text) =>
      withoutSecrets(text).replace(/\s+/g, " ").trim().startsWith(said.slice(0, -1)),
    )
  ) {
    return null;
  }
  let trimmed = false;
  const without = (text: string, max: number): string | null => {
    const left = keptTextWithout(matcher, text, max);
    trimmed ||= left !== text;
    return left;
  };
  const saidLeft = without(said, JOURNAL_CHARS.said);
  const replyLeft = reply === null ? "" : without(reply, JOURNAL_CHARS.reply);
  const details = did.map(({ detail = "" }) => without(detail, JOURNAL_CHARS.detail));
  if (saidLeft === null || replyLeft === null || details.includes(null)) return null;
  if (!trimmed) return turn;
  return {
    ...turn,
    said: saidLeft,
    ...(reply === null ? {} : { reply: replyLeft }),
    did: did.map((record, i) => ({ ...record, detail: details[i] ?? "" })),
  };
}

export interface JournalErasure<T> {
  readonly kept: T[];
  readonly gone: T[];
  /** Whether the journal is no longer what it was, and has to be written. */
  readonly changed: boolean;
}

/** Turns recorded after `untilMs` stay as they are: they were said after the erase was asked for. */
export function eraseFromJournal<T extends SavedJournalTurn>(
  turns: readonly T[],
  matcher: ErasureMatcher,
  erasedTexts: readonly string[] = [],
  untilMs = Number.POSITIVE_INFINITY,
): JournalErasure<T> {
  const left = turns.map((turn) =>
    Date.parse(turn.at ?? "") > untilMs ? turn : journalTurnWithout(turn, matcher, erasedTexts),
  );
  return {
    kept: left.filter((turn) => turn !== null),
    gone: turns.filter((_, i) => left[i] === null),
    changed: left.some((turn, i) => turn !== turns[i]),
  };
}

/** What erasing from one saved document comes to; null when it is not in a form that can be read. */
interface DocumentErasure {
  readonly next: unknown;
  /** Whether `next` is to be written, when nothing is counted: a text was only trimmed. */
  readonly changed?: boolean;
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
    if (result && (result.changed || result.count > 0)) {
      await doc.write(JSON.stringify(result.next));
    }
    // Its owner would start afresh beside a copy it cannot use, and so does an erase.
    else if (doc.movesAsideOnNextWrite) await doc.setAside();
    const aside = await doc.dropKeptAside(holds);
    const count = (result?.count ?? 0) + aside.dropped;
    return {
      preview: { count, excerpts: result?.excerpts ?? [] },
      purged: {
        executed: true,
        purgedCount: count,
        ...leftAfterErase(0, aside),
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
  erasedTexts: readonly string[] = [],
): Promise<SealedFileErasure> {
  return eraseFromSealedFile(surfaces, "journal", matcher, mutate, (saved) => {
    const turns = (saved as { turns?: unknown } | null)?.turns;
    if (!Array.isArray(turns)) return null;
    const { kept, gone, changed } = eraseFromJournal(
      turns as SavedJournalTurn[],
      matcher,
      erasedTexts,
    );
    return {
      next: { ...(saved as object), turns: kept },
      changed,
      count: gone.length,
      excerpts: gone.slice(0, 5).map((turn, i) => journalExcerpt(turn, i)),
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
      places: {},
      kept: [],
      excerpts: [],
    };
  }
  // In the order of the erase, and like there with the words of what goes before.
  const { brain } = surfaces;
  const live = brain?.previewConversationErasure(matcher.tokens);
  const saved =
    brain?.hasSavedConversation?.() === false || !brain
      ? (await eraseFromSealedConversation(surfaces, matcher, false)).preview
      : undefined;
  const conv = {
    count: (saved?.count ?? 0) + (live?.count ?? 0),
    excerpts: [...(saved?.excerpts ?? []), ...(live?.excerpts ?? [])],
  };
  const said = [...(saved?.erasedTexts ?? []), ...(live?.erasedTexts ?? [])];
  const journal = surfaces.learner
    ? surfaces.learner.previewJournalErasure(matcher.tokens, said)
    : (await eraseFromSealedJournal(surfaces, matcher, false, said)).preview;
  const words = [...said, ...(journal.erasedTexts ?? [])];
  const companion = surfaces.companionState
    ? surfaces.companionState.previewForErasure(matcher.tokens, words)
    : (await eraseFromSealedCompanionState(surfaces, matcher, false, words)).preview;

  const erased = erasedHolding(matchTokens);
  const places = erased
    ? await surfaces.wordPlaces?.preview({ ...erased, messages: words })
    : undefined;

  const excerpts = [
    ...conv.excerpts,
    ...journal.excerpts,
    ...companion.excerpts,
    ...(places?.excerpts ?? []).map(({ surface, snippet }) => ({
      surface,
      snippet: withoutSecrets(snippet).slice(0, 120),
    })),
  ].slice(0, 5);
  return {
    conversationExchanges: conv.count,
    journalTurns: journal.count,
    companionEntries: companion.count,
    places: places?.counts ?? {},
    kept: places?.kept ?? [],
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
    wordPlaces?: ErasureLiveSurfacesReport["wordPlaces"];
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
    out.journal = reported(
      await surfaces.learner.purgeJournalForErasure(matcher.tokens, [...erasedTexts]),
    );
  } else if (files) {
    out.journal = reported(
      (await eraseFromSealedJournal(surfaces, matcher, true, [...erasedTexts])).purged,
    );
  }

  // Last, as what she keeps of him was made from the messages erased above.
  if (surfaces.companionState) {
    out.companionState = await surfaces.companionState.purgeForErasure(matcher.tokens, erasedTexts);
  } else if (files) {
    out.companionState = (
      await eraseFromSealedCompanionState(surfaces, matcher, true, erasedTexts)
    ).purged;
  }

  const erased = erasedHolding(matchTokens);
  if (surfaces.wordPlaces && erased) {
    const places = await surfaces.wordPlaces.erase({ ...erased, messages: erasedTexts });
    // Looked through last, so that what is named is what is left.
    out.wordPlaces = { places, kept: await surfaces.wordPlaces.keptHolding(erased) };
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

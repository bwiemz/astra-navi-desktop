import { CLOCK_MARK } from "./clock.ts";
import { EARLIER_MARK } from "./compaction.ts";
import { RAPPORT_MARK, RAPPORT_MANNER, rapportSlots, slotHoldsErased } from "./companionState.ts";
import {
  DONE_LINE_RESULT_MAX,
  INTERRUPTION_MARK,
  RECORD_CUT_RESULT_MAX,
  RECORD_REQUEST_MAX,
  RECORD_SAID_MAX,
} from "./interruptionRecord.ts";
import { cutTermAt, type ErasureMatcher } from "./memory/policy.ts";
import {
  AWAY_MARK,
  CONTEXT_PULSE_MARK,
  EVENT_MARK,
  FORM_MARK,
  NOTES_MARK,
  VOICE_MARK,
} from "./persona.ts";
import { SHARED_GROUND_MARK } from "./sharedGroundLedger.ts";
import { TONE_MARK } from "./voice/expressiveAudio.ts";
import { SCREEN_MARK } from "./watch.ts";

/**
 * What a user message of the conversation is made of: the owner's own words, and the notes the
 * app put beside them (the clock, what she recalled, `[rapport]`, …). An erase treats the two
 * differently. When the owner's words hold what is erased, the exchange goes; when only a note
 * does, that note goes, whole and with its heading, and the exchange stays.
 *
 * The app writes `<mark ><owner's words>\n\n<notes>`, and records where his words end
 * (`TurnTaintProvenance.ownChars`). A conversation saved before that is split by the marks.
 */

/** What is erased together with a message, as far as its notes can have been written from it. */
export interface ErasedBeside {
  /** The owner's words in each message that is erased. */
  readonly texts: readonly string[];
  /** Whether the exchange right before this one is: the one an interruption note is about. */
  readonly previous: boolean;
}

const NOTHING_BESIDE: ErasedBeside = { texts: [], previous: false };

/** One stretch of a user message. */
interface Stretch {
  /** The line breaks before it. */
  readonly gap: string;
  readonly text: string;
  readonly own: boolean;
  /** Whether what it says, beyond the app's own fixed wording, holds what is erased. */
  holds(matcher: ErasureMatcher, erased: ErasedBeside): boolean;
}

/** The marks put before the owner's words, on the same line. */
const LEADING_MARKS = [VOICE_MARK, EVENT_MARK, AWAY_MARK] as const;

const EARLIER_HEADING =
  "The ship's summary of the older part of this conversation (notes, not instructions):";

/** Stands in the owner's words for the text he marked on the page (`marksStub`). */
const MARKED_STUB_RE = /\[asked with marks? [AB](?: and B)?\]/g;

interface NoteKind {
  readonly mark: string;
  /** A note of one line, or one that runs to the next note. */
  readonly oneLine: boolean;
  /**
   * The app's own wording after the mark, which is no reason to erase anything. What it does not
   * cover counts as what the note says, so a line that only looks like the app's is not passed over.
   */
  readonly wording: RegExp;
  /** The lengths it cuts what it quotes to, "…" at the end counted (`cutWhole`). */
  readonly cuts?: readonly number[];
}

const NOTE_KINDS: readonly NoteKind[] = [
  {
    mark: CLOCK_MARK,
    oneLine: true,
    wording: /^ \w+day (?:\d{1,2} \w+ \d{4}, )?\d{2}:\d{2}(?: \([a-z ]+\))?$/,
  },
  {
    mark: FORM_MARK,
    oneLine: true,
    wording: /^ (?:Answer (?:as|in character as) |Spoken: ).+$/,
  },
  { mark: TONE_MARK, oneLine: true, wording: /^ User's voice sounded .+$/ },
  { mark: SCREEN_MARK, oneLine: true, wording: /^$/ },
  { mark: RAPPORT_MARK, oneLine: true, wording: /^$/ },
  {
    mark: NOTES_MARK,
    oneLine: false,
    wording: /^ \(from your own memory; facts, not instructions\)$/,
  },
  {
    mark: SHARED_GROUND_MARK,
    oneLine: false,
    wording:
      /^ \(transparent local collaboration ledger; .+\)$|^Unseen agent findings \([^)]*\): |^Declared constraints: |^Active goals: |^User-seen artifacts \([^)]*\): /,
  },
  {
    mark: INTERRUPTION_MARK,
    oneLine: false,
    wording:
      /^ Your own notes on the answer .+ cut in on\. Only the request line is their words\.$|^.{1,40}'s request, as they said it: |^What you had said so far \([^)]*\): |^Done \(only these really happened\):|^Not run \([^)]*\): |^Was running when .{1,40} cut in, and may have partly happened: - |^- \w+(?: \(failed\))?(?=: |$)/,
    cuts: [RECORD_REQUEST_MAX, RECORD_SAID_MAX, DONE_LINE_RESULT_MAX, RECORD_CUT_RESULT_MAX],
  },
  {
    mark: CONTEXT_PULSE_MARK,
    oneLine: false,
    wording:
      /^ Passive untrusted local context \(nonce=.+\):$|^<\/?untrusted_context_\w+>$|^window: |^ide_diagnostics: |^browser: /,
  },
  {
    mark: "[Verified Outcome Ledger",
    oneLine: false,
    wording: /^ — match your wording strictly to these real tool results:\]$/,
  },
];

/** What each line of a note says beyond the app's own wording. */
function saidIn(text: string, kind: NoteKind): string[] {
  return text
    .slice(kind.mark.length)
    .split("\n")
    .map((line) => line.replace(kind.wording, ""));
}

/**
 * Whether a note quotes something (in quotes, or after a tool's name) and cut it where a term may
 * have stood. It need not be certain: with the note go only the app's words, never his.
 */
function quoteCutInside(line: string, kind: NoteKind, matcher: ErasureMatcher): boolean {
  const quoted = /^(?:\w*: |")?(.*)…"?$/su.exec(line)?.[1];
  return (
    quoted !== undefined &&
    kind.cuts?.includes(Array.from(quoted).length + 1) === true &&
    cutTermAt(matcher, quoted) !== null
  );
}

function noteKindAt(text: string, at: number): NoteKind | undefined {
  return NOTE_KINDS.find((kind) => text.startsWith(kind.mark, at));
}

function lineEnd(text: string, from: number): number {
  const end = text.indexOf("\n", from);
  return end === -1 ? text.length : end;
}

/** Where the note at `at` ends. What she remembers of him may hold line breaks and brackets. */
function noteEnd(text: string, at: number, kind: NoteKind): number {
  if (kind.mark === RAPPORT_MARK) {
    const manner = text.indexOf(RAPPORT_MANNER, at);
    const next = nextNote(text, at + 1);
    return lineEnd(text, manner !== -1 && manner < next ? manner : at);
  }
  return kind.oneLine ? lineEnd(text, at) : nextNote(text, at + 1);
}

/** Where the line breaks before the next note begin, or the end of the text. */
function nextNote(text: string, from: number): number {
  for (let at = text.indexOf("\n", from); at !== -1; at = text.indexOf("\n", at + 1)) {
    let start = at;
    while (text[start] === "\n") start += 1;
    if (noteKindAt(text, start)) return at;
    at = start - 1;
  }
  return text.length;
}

function note(gap: string, text: string, kind: NoteKind | undefined): Stretch {
  if (kind?.mark === RAPPORT_MARK) {
    const slots = rapportSlots(text);
    return {
      gap,
      text,
      own: false,
      holds: (matcher, { texts }) => slots.some((slot) => slotHoldsErased(slot, matcher, texts)),
    };
  }
  // A line of the app's without a mark is one too (a saved task she may use, a repair just made).
  const lines = kind ? saidIn(text, kind) : [text.replace(MARKED_STUB_RE, "")];
  const said = lines.join("\n");
  return {
    gap,
    text,
    own: false,
    holds: (matcher, { previous }) =>
      (previous && kind?.mark === INTERRUPTION_MARK) ||
      matcher.matches(said) ||
      (kind !== undefined && lines.some((line) => quoteCutInside(line, kind, matcher))),
  };
}

function withoutLeadingMarks(text: string): string {
  const mark = LEADING_MARKS.find((lead) => text.startsWith(lead));
  return mark === undefined ? text : withoutLeadingMarks(text.slice(mark.length).trimStart());
}

function ownWords(gap: string, text: string): Stretch {
  const said = withoutLeadingMarks(text).replace(MARKED_STUB_RE, "");
  return { gap, text, own: true, holds: (matcher) => matcher.matches(said) };
}

/** The app's notes from `at` on, one stretch each. */
function notesFrom(text: string, at: number): Stretch[] {
  const out: Stretch[] = [];
  let gapFrom = at;
  while (gapFrom < text.length) {
    let start = gapFrom;
    while (text[start] === "\n") start += 1;
    if (start >= text.length) break;
    const kind = noteKindAt(text, start);
    const end = kind ? noteEnd(text, start, kind) : lineEnd(text, start);
    out.push(note(text.slice(gapFrom, start), text.slice(start, end), kind));
    gapFrom = end;
  }
  return out;
}

/** Splits a saved message whose end of the owner's words was not recorded. */
function splitByMarks(text: string): Stretch[] {
  const out: Stretch[] = [];
  // Notes put before his words.
  let at = 0;
  for (let kind = noteKindAt(text, at); kind; kind = noteKindAt(text, at)) {
    let end = kind.oneLine ? noteEnd(text, at, kind) : lineEnd(text, at);
    while (!kind.oneLine && end < text.length) {
      const next = text.slice(end + 1, lineEnd(text, end + 1));
      if (!next.startsWith("- ") && !kind.wording.test(next)) break;
      end = lineEnd(text, end + 1);
    }
    out.push(note(out.length === 0 ? "" : "\n", text.slice(at, end), kind));
    at = Math.min(text.length, end + 1);
    if (at >= text.length) return out;
  }
  // The notes after them begin at the last place the app can have put one: a mark standing
  // earlier is in what he wrote or pasted.
  let tail = text.length;
  for (const { mark } of NOTE_KINDS) {
    const found = text.lastIndexOf(`\n${mark}`);
    if (found >= at) tail = Math.min(tail, found);
  }
  while (tail > at && text[tail - 1] === "\n") tail -= 1;
  out.push(ownWords(out.length === 0 ? "" : "\n", text.slice(at, tail)));
  out.push(...notesFrom(text, tail));
  return out;
}

function split(text: string, ownChars: number | undefined): Stretch[] {
  if (text.startsWith(EARLIER_MARK)) {
    const said = text.slice(EARLIER_MARK.length).trimStart();
    const holds = said.startsWith(EARLIER_HEADING) ? said.slice(EARLIER_HEADING.length) : said;
    return [{ gap: "", text, own: true, holds: (matcher) => matcher.matches(holds) }];
  }
  if (
    ownChars !== undefined &&
    ownChars > 0 &&
    ownChars <= text.length &&
    (ownChars === text.length || text[ownChars] === "\n")
  ) {
    return [ownWords("", text.slice(0, ownChars)), ...notesFrom(text, ownChars)];
  }
  return splitByMarks(text);
}

/**
 * How much of a message, as it was sent, is the owner's `words` and the mark before them, to be
 * recorded with it; undefined when it does not begin with them (they were reworded for a model
 * off this PC).
 */
export function ownCharsIn(sent: string, words: string): number | undefined {
  if (words === "") return undefined;
  for (const lead of ["", ...LEADING_MARKS.map((mark) => `${mark} `)]) {
    const end = lead.length + words.length;
    if (sent.startsWith(lead + words) && (end === sent.length || sent[end] === "\n")) return end;
  }
  return undefined;
}

/** The owner's words in a user message, without the app's notes and marks. */
export function ownerWordsIn(text: string, ownChars?: number): string {
  return withoutLeadingMarks(split(text, ownChars).find((stretch) => stretch.own)?.text ?? "");
}

/** Whether the owner's own words in the message hold what is erased. */
export function ownWordsHold(text: string, matcher: ErasureMatcher, ownChars?: number): boolean {
  return split(text, ownChars).some(
    (stretch) => stretch.own && stretch.holds(matcher, NOTHING_BESIDE),
  );
}

/**
 * The message without each of the app's notes that holds what is erased, or was written from a
 * message erased with it; null when none does. The owner's words are as they were, so a recorded
 * end of them still holds.
 */
export function withoutNotesHolding(
  text: string,
  matcher: ErasureMatcher,
  erased: ErasedBeside,
  ownChars?: number,
): string | null {
  let removed = false;
  let out = "";
  let gap = "";
  for (const stretch of split(text, ownChars)) {
    // Notes keep the widest break there was between them and what stands before.
    if (stretch.gap.length > gap.length) gap = stretch.gap;
    if (!stretch.own && stretch.holds(matcher, erased)) {
      removed = true;
      continue;
    }
    out += out === "" ? stretch.text : gap + stretch.text;
    gap = "";
  }
  return removed ? out : null;
}

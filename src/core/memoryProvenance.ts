/**
 * Decides whether a saved note rests on the owner's own words ("you told me") or on
 * her own reading ("I gathered"). Pure functions only: nothing here reads or writes memory.
 *
 * The check is deliberately conservative. A note counts as his only when most of its
 * content words appear in what he recently said, or when he asked her to remember it
 * and a reasonable share of the words appear; and, either way, only when every name and
 * number in it is one he said. Anything else is "I gathered".
 */

import type { ProvenanceClass } from "./memory.ts";

/** Share of the note's words that must be his when he asked her to remember. */
export const TOLD_SHARE_ASKED = 0.5;
/** Share of the note's words that must be his when he did not ask. */
export const TOLD_SHARE_UNASKED = 0.8;
/** Share of the smaller note's words found in the other for two notes to be related. */
export const RELATED_SHARE = 0.5;
/** Share of the smaller note's words found in the other for two notes to be near-copies. */
export const SIMILAR_SHARE = 0.6;
/** Embedding similarity at which two notes are related. */
export const RELATED_MEANING = 0.85;
/** Embedding similarity at which two notes are near-copies. */
export const SIMILAR_MEANING = 0.92;
/** A message longer than this is a paste, not him talking, unless he asked her to remember it. */
export const PASTE_CHARS = 400;
/** In a message longer than `PASTE_CHARS`, an ask counts only within this many first characters. */
export const ASK_HEAD_CHARS = 120;
/** How many of his latest messages are looked at. */
export const OWNER_MESSAGES_KEPT = 6;

export type ProvenanceMark = "you told me" | "I gathered";

export function provenanceMark(cls: ProvenanceClass): ProvenanceMark {
  return cls === "owner_direct" ? "you told me" : "I gathered";
}

const NEGATED_ASK =
  /\b(?:don'?t|do not|dont|no need to|not|never|stop)\s+(?:you\s+)?(?:remember|note|make a note)\b/;
/** Chinese "don't remember / no need to note it" (不要记住, 别记, 不用记). */
const NEGATED_ASK_ZH = /(?:不要|不用|不必|别|別)\s*(?:记|記)/;
const ASKED_QUESTION = /\b(?:do|did)\s+you\s+(?:still\s+)?(?:remember|recall)\b/;
const ASK_PATTERNS: readonly RegExp[] = [
  // "remember" only as a request: at the start, after punctuation, or after a polite lead-in.
  /(?:^|[.!,;:]\s*|\b(?:please|pls|also|and|just|can you|could you|would you|will you)\s+)remember\b/,
  /\bnote\s+(?:that|this|down)\b/,
  /\bkeep in mind\b/,
  /\bdon'?t forget\b/,
  /\bmake (?:a |another )?(?:quick )?note\b/,
  // 覚えて as a request (覚えて, 覚えておいて, 覚えててね), never 覚えてない ("I don't remember"),
  // 覚えてる / 覚えてます ("I remember", or with a question mark "do you remember?").
  /覚えて(?!る|ない|ません|ます)|忘れないで|メモして/,
  /记住|記住|别忘了|別忘了|记一下|記一下/,
];

/** True when the message asks her to remember something. Negations and questions do not count. */
export function askedToRemember(message: string): boolean {
  const text = message.toLowerCase().replace(/[’]/g, "'");
  if (NEGATED_ASK.test(text) || NEGATED_ASK_ZH.test(text) || ASKED_QUESTION.test(text)) {
    return false;
  }
  return ASK_PATTERNS.some((pattern) => pattern.test(text));
}

/**
 * True when the message asks her to remember, looking where his ask would be: anywhere in a
 * short message, only at the head of a long one ("remember this: <paste>"). A "note that"
 * inside pasted web text is not his request.
 */
function asksAtHead(message: string): boolean {
  return askedToRemember(message.length > PASTE_CHARS ? message.slice(0, ASK_HEAD_CHARS) : message);
}

const CJK_CLASS = "\\p{Script=Han}\\p{Script=Hiragana}\\p{Script=Katakana}\\u30fc";
const TOKEN_PATTERN = new RegExp(`[${CJK_CLASS}]+|(?:(?![${CJK_CLASS}])[\\p{L}\\p{N}'])+`, "gu");
const CJK_RUN = new RegExp(`^[${CJK_CLASS}]+$`, "u");
const CJK_ANY = new RegExp(`[${CJK_CLASS}]`, "u");
/** Common particles that split a Japanese or Chinese run, so bigrams do not straddle them. */
const CJK_PARTICLES = /[のはがをにでともへよねだ的了吗呢吧]/u;
const CONTRACTION_TAIL = /'(?:m|re|ve|ll|d|t)$/;

const STOP_WORDS = new Set(
  (
    "a an the is are was were be been being am to of in on at for and or but it its that this these those " +
    "with as by from do does did not no can will would could should just so if then than too very really " +
    "about also has have had get got what who which when where how why there here he she him they them we us " +
    "up out into over some any all more most one please remember note keep mind forget user"
  ).split(" "),
);
/** Pronoun pairs folded into one token each, so "my dog" and "your dog" agree. */
const FOLDED = new Map<string, string>([
  ["my", "_poss"],
  ["your", "_poss"],
  ["his", "_poss"],
  ["her", "_poss"],
  ["their", "_poss"],
  ["i", "_self"],
  ["me", "_self"],
  ["you", "_self"],
]);

/**
 * How her Japanese and Chinese instructions tell her to address him (「艦長」, “舰长”): see
 * `LANGUAGES` in languages.ts, which states them only inside the instruction text.
 */
const DEFAULT_CJK_ADDRESS = ["艦長", "舰长"] as const;

/**
 * The words that only name him, left out when his words are compared with a note: his
 * configured address, "Captain", and the default Japanese and Chinese address, once each.
 */
export function addressTermsFor(address: string): string[] {
  const own = address.trim();
  return [...new Set([...(own === "" ? [] : [own]), "Captain", ...DEFAULT_CJK_ADDRESS])];
}

/**
 * Her own names (see `LANGUAGES` in languages.ts) and her old one. In her note her name stands
 * for "you" in his words, so the key-detail check leaves it out, in any case.
 */
export const HER_NAMES = ["Astra", "アストラ", "阿斯特拉", "AI-chan"] as const;

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Replace each address term in the text, in any case, with `replacement`. CJK terms go as
 * substrings; others as whole words.
 */
function stripAddressTerms(
  text: string,
  addressTerms: readonly string[],
  replacement = " ",
): string {
  let out = text;
  for (const term of addressTerms) {
    const needle = term.trim().toLowerCase();
    if (needle === "") continue;
    const source = escapeRegExp(needle);
    const pattern = CJK_ANY.test(needle)
      ? new RegExp(source, "giu")
      : new RegExp(`(?<![\\p{L}\\p{N}])${source}(?![\\p{L}\\p{N}])`, "giu");
    out = out.replace(pattern, replacement);
  }
  return out;
}

function stem(word: string): string {
  let w = word;
  if (w.length > 5 && w.endsWith("ing")) w = w.slice(0, -3);
  else if (w.length > 4 && w.endsWith("ed")) w = w.slice(0, -2);
  else if (w.length > 3 && w.endsWith("s") && !w.endsWith("ss")) w = w.slice(0, -1);
  // "name" and "named" must meet, so the trailing e goes too.
  if (w.length > 3 && w.endsWith("e")) w = w.slice(0, -1);
  return w;
}

function addCjkTokens(run: string, out: Set<string>): void {
  for (const piece of run.split(CJK_PARTICLES)) {
    const chars = [...piece];
    if (chars.length === 1) out.add(piece);
    for (let i = 0; i + 1 < chars.length; i += 1) out.add(`${chars[i]}${chars[i + 1]}`);
  }
}

/** A lower-case word as `contentWords` keeps it: folded, stemmed, or null when it says nothing. */
function wordToken(raw: string): string | null {
  const word = raw.replace(/^'+|'+$/g, "");
  if (word === "" || CONTRACTION_TAIL.test(word)) return null;
  const folded = FOLDED.get(word);
  if (folded !== undefined) return folded;
  if (STOP_WORDS.has(word)) return null;
  return stem(word);
}

/** The words that carry the meaning of a text. Japanese and Chinese runs become character bigrams. */
export function contentWords(text: string, addressTerms: readonly string[] = []): Set<string> {
  const lowered = text.toLowerCase().replace(/[’]/g, "'");
  const stripped = stripAddressTerms(lowered, addressTerms).replace(/'s\b/g, "");
  const out = new Set<string>();
  for (const raw of stripped.match(TOKEN_PATTERN) ?? []) {
    if (CJK_RUN.test(raw)) {
      addCjkTokens(raw, out);
      continue;
    }
    const token = wordToken(raw);
    if (token !== null) out.add(token);
  }
  return out;
}

/** A number: digits, with a single `,` `.` `-` or space between digit groups ("4,417", "555 1234"). */
const DIGIT_RUN = /\d+(?:[,.\- ]\d+)*/g;
/** A katakana run of two or more: in Japanese, names and loanwords. */
const KATAKANA_RUN = /[\p{Script=Katakana}\u30fc]{2,}/gu;

const KATAKANA_DIGRAPHS: Readonly<Record<string, string>> = {
  キャ: "kya", キュ: "kyu", キョ: "kyo",
  シャ: "sha", シュ: "shu", ショ: "sho",
  チャ: "cha", チュ: "chu", チョ: "cho",
  ニャ: "nya", ニュ: "nyu", ニョ: "nyo",
  ヒャ: "hya", ヒュ: "hyu", ヒョ: "hyo",
  ミャ: "mya", ミュ: "myu", ミョ: "myo",
  リャ: "rya", リュ: "ryu", リョ: "ryo",
  ギャ: "gya", ギュ: "gyu", ギョ: "gyo",
  ジャ: "ja", ジュ: "ju", ジョ: "jo",
  ビャ: "bya", ビュ: "byu", ビョ: "byo",
  ピャ: "pya", ピュ: "pyu", ピョ: "pyo",
  ティ: "ti", ディ: "di", フィ: "fi", ファ: "fa", フェ: "fe", フォ: "fo",
  ウィ: "wi", ウェ: "we", ウォ: "wo", ヴァ: "va", ヴィ: "vi", ヴェ: "ve", ヴォ: "vo",
  シェ: "she", ジェ: "je", チェ: "che", ツァ: "tsa", ツィ: "tsi", ツェ: "tse", ツォ: "tso",
};

const KATAKANA_SINGLE: Readonly<Record<string, string>> = {
  ア: "a", イ: "i", ウ: "u", エ: "e", オ: "o",
  カ: "ka", キ: "ki", ク: "ku", ケ: "ke", コ: "ko",
  サ: "sa", シ: "shi", ス: "su", セ: "se", ソ: "so",
  タ: "ta", チ: "chi", ツ: "tsu", テ: "te", ト: "to",
  ナ: "na", ニ: "ni", ヌ: "nu", ネ: "ne", ノ: "no",
  ハ: "ha", ヒ: "hi", フ: "fu", ヘ: "he", ホ: "ho",
  マ: "ma", ミ: "mi", ム: "mu", メ: "me", モ: "mo",
  ヤ: "ya", ユ: "yu", ヨ: "yo",
  ラ: "ra", リ: "ri", ル: "ru", レ: "re", ロ: "ro",
  ワ: "wa", ヲ: "wo", ン: "n",
  ガ: "ga", ギ: "gi", グ: "gu", ゲ: "ge", ゴ: "go",
  ザ: "za", ジ: "ji", ズ: "zu", ゼ: "ze", ゾ: "zo",
  ダ: "da", ヂ: "ji", ヅ: "zu", デ: "de", ド: "do",
  バ: "ba", ビ: "bi", ブ: "bu", ベ: "be", ボ: "bo",
  パ: "pa", ピ: "pi", プ: "pu", ペ: "pe", ポ: "po",
  ヴ: "vu",
  ァ: "a", ィ: "i", ゥ: "u", ェ: "e", ォ: "o", ャ: "ya", ュ: "yu", ョ: "yo",
};

/**
 * Deterministic Hepburn romanization of a Katakana run (e.g. `ミラ` -> `mira`, `ミア` -> `mia`),
 * used strictly to bridge Japanese owner utterances with English-scripted memory notes/corrections.
 */
export function katakanaToRomaji(katakana: string): string {
  const chars = [...katakana];
  let out = "";
  let doubleNext = false;
  for (let i = 0; i < chars.length; i += 1) {
    const ch = chars[i] ?? "";
    if (ch === "ッ") {
      doubleNext = true;
      continue;
    }
    if (ch === "ー") {
      // Long vowel mark: omit duplicate so `ミラ`/`ミラー` normalize cleanly to `mira`.
      continue;
    }
    const pair = i + 1 < chars.length ? `${ch}${chars[i + 1] ?? ""}` : "";
    let mapped = pair ? KATAKANA_DIGRAPHS[pair] : undefined;
    if (mapped !== undefined) {
      i += 1;
    } else {
      mapped = KATAKANA_SINGLE[ch];
    }
    if (mapped) {
      if (doubleNext && /^[a-z]/.test(mapped)) {
        out += mapped[0];
      }
      doubleNext = false;
      out += mapped;
    } else {
      doubleNext = false;
    }
  }
  return out;
}

/**
 * Adds deterministic Hepburn romaji tokens for katakana runs in `text` (owner's own words or
 * turn evidence) into `out` so cross-script names (`ミラ` <-> `Mira`, `ミア` <-> `Mia`) match.
 */
export function addKatakanaRomajiWords(text: string, out: Set<string>): void {
  for (const run of text.match(KATAKANA_RUN) ?? []) {
    const romaji = katakanaToRomaji(run);
    if (romaji.length >= 2) {
      const tok = wordToken(romaji);
      if (tok !== null) out.add(tok);
      out.add(romaji);
    }
  }
}
const LATIN_WORD = new RegExp(`(?:(?![${CJK_CLASS}])[\\p{L}\\p{N}'])+`, "gu");
/** What ends a sentence, so the next word's capital says nothing; "Dr." and the like do not. */
const SENTENCE_END = /[.!?。！？]$/u;
const ABBREVIATION = /\b(?:mr|mrs|ms|dr|st|jr|sr|prof|mt)\.$/i;
/**
 * Quotes, brackets and dashes between a sentence's end and its first word. Anchored where the
 * run starts, so it is tried once per run, not from each of its characters.
 */
const OPENING_MARKS = /(?<![\s"'“”‘’()[\]«»-])[\s"'“”‘’()[\]«»-]+$/u;
/** Where an address term was, so the word after it is not taken for a sentence's first. */
const ADDRESS_PLACE = " addr ";

/** The numbers in a text, with what separates digit groups taken out: "4,417" is "4417". */
function digitRuns(text: string): Set<string> {
  const runs = text.normalize("NFKC").match(DIGIT_RUN) ?? [];
  return new Set(runs.map((run) => run.replace(/\D/g, "")));
}

/** The capitalised words of a text that do not begin a sentence, as `contentWords` keeps them. */
function namingWords(text: string): Set<string> {
  const out = new Set<string>();
  for (const match of text.matchAll(LATIN_WORD)) {
    const raw = match[0].replace(/^'+/, "");
    if (!/^\p{Lu}/u.test(raw)) continue;
    const before = text.slice(0, match.index).replace(OPENING_MARKS, "");
    if (before === "" || (SENTENCE_END.test(before) && !ABBREVIATION.test(before))) continue;
    const token = wordToken(raw.toLowerCase());
    if (token !== null && !token.startsWith("_")) out.add(token);
  }
  return out;
}

/**
 * True when every detail in the note that names or numbers something exactly is in what he
 * said: each number (separators aside), each capitalised word that does not begin a sentence,
 * and each katakana run of two or more. Address terms and her own names (`HER_NAMES`) are not
 * details. A wrong name or number must not carry his authority, however many other words match.
 */
function keyDetailsHeard(
  noteText: string,
  counted: readonly string[],
  heard: ReadonlySet<string>,
  addressTerms: readonly string[],
): boolean {
  const note = stripAddressTerms(
    noteText.replace(/[’]/g, "'"),
    [...addressTerms, ...HER_NAMES],
    ADDRESS_PLACE,
  ).replace(/'s\b/gi, "");
  const said = counted.join("\n");
  const saidNumbers = digitRuns(said);
  for (const number of digitRuns(note)) if (!saidNumbers.has(number)) return false;
  for (const run of note.match(KATAKANA_RUN) ?? []) if (!said.includes(run)) return false;
  for (const word of namingWords(note)) if (!heard.has(word)) return false;
  return true;
}

/** His latest messages that count: the last few, without pastes he did not ask her to remember. */
function countedMessages(ownerMessages: readonly string[]): string[] {
  return ownerMessages
    .slice(-OWNER_MESSAGES_KEPT)
    .filter((message) => message.length <= PASTE_CHARS || asksAtHead(message));
}

function wordsOfAll(messages: readonly string[], addressTerms: readonly string[]): Set<string> {
  const out = new Set<string>();
  for (const message of messages) {
    for (const word of contentWords(message, addressTerms)) out.add(word);
    addKatakanaRomajiWords(message, out);
  }
  return out;
}

/**
 * True when an explicit cross-script correction (e.g. a Japanese owner correcting an English note
 * like `"Captain's sister is named Mia."` by saying `"ミアじゃなくてミラ"`) directly names a
 * proper noun / naming detail from `oldText` in the owner's own recent messages.
 */
export function ownerReferencesOldNoteCrossScript(
  oldText: string,
  newText: string,
  ownerMessages: readonly string[],
  addressTerms: readonly string[] = [],
): boolean {
  const oldHasCjk = CJK_ANY.test(oldText);
  const newHasCjk = CJK_ANY.test(newText);
  if (oldHasCjk === newHasCjk) return false;
  const counted = countedMessages(ownerMessages);
  if (counted.length === 0) return false;
  const heard = wordsOfAll(counted, addressTerms);
  if (!oldHasCjk) {
    const strippedOld = stripAddressTerms(
      oldText.replace(/[’]/g, "'"),
      [...addressTerms, ...HER_NAMES],
      ADDRESS_PLACE,
    ).replace(/'s\b/gi, "");
    const names = namingWords(strippedOld);
    if (names.size > 0 && [...names].some((name) => heard.has(name))) return true;
  } else {
    const katakana = oldText.match(KATAKANA_RUN) ?? [];
    if (
      katakana.some((run) => {
        const r = katakanaToRomaji(run);
        return heard.has(run) || (r.length >= 2 && heard.has(r));
      })
    ) {
      return true;
    }
  }
  return false;
}

function shareFound(words: ReadonlySet<string>, pool: ReadonlySet<string>): number {
  if (words.size === 0) return 0;
  let found = 0;
  for (const word of words) if (pool.has(word)) found += 1;
  return found / words.size;
}

/** The share of the note's content words that appear in his counted messages. */
export function ownerWordShare(
  noteText: string,
  ownerMessages: readonly string[],
  addressTerms: readonly string[] = [],
): number {
  return shareFound(
    contentWords(noteText, addressTerms),
    wordsOfAll(countedMessages(ownerMessages), addressTerms),
  );
}

/** The share of the smaller text's content words that are found in the other. */
export function sharedWordShare(
  a: string,
  b: string,
  addressTerms: readonly string[] = [],
): number {
  const wordsA = contentWords(a, addressTerms);
  const wordsB = contentWords(b, addressTerms);
  return wordsA.size <= wordsB.size ? shareFound(wordsA, wordsB) : shareFound(wordsB, wordsA);
}

export interface NoteProvenanceInput {
  noteText: string;
  /** His messages, oldest first. */
  ownerMessages: readonly string[];
  addressTerms?: readonly string[];
  /** The note this one replaces, and whether that note was his own words. */
  replacing?: { text: string; told: boolean };
}

export function classifyNoteProvenance(
  input: NoteProvenanceInput,
): "owner_direct" | "agent_inferred" {
  const { noteText, ownerMessages, replacing } = input;
  const addressTerms = input.addressTerms ?? [];
  const counted = countedMessages(ownerMessages);
  const heard = wordsOfAll(counted, addressTerms);
  const noteWords = contentWords(noteText, addressTerms);

  if (replacing?.told) {
    // A correction of something he told her stays his only if every changed word came from him.
    const oldWords = contentWords(replacing.text, addressTerms);
    const newWords = [...noteWords].filter((word) => !oldWords.has(word));
    const fromHim = newWords.length > 0 && newWords.every((word) => heard.has(word));
    return fromHim ? "owner_direct" : "agent_inferred";
  }

  const share = shareFound(noteWords, heard);
  const asked = counted.slice(-2).some(asksAtHead);
  const strippedNote = stripAddressTerms(
    noteText.replace(/[’]/g, "'"),
    [...addressTerms, ...HER_NAMES],
    ADDRESS_PLACE,
  ).replace(/'s\b/gi, "");
  const crossScriptDictated =
    asked &&
    /[A-Za-z]/.test(noteText) &&
    counted.some((message) => CJK_ANY.test(message)) &&
    noteWords.size > 0 &&
    noteWords.size <= 7 &&
    share > 0 &&
    namingWords(strippedNote).size > 0;
  const enough =
    (asked && share >= TOLD_SHARE_ASKED) || share >= TOLD_SHARE_UNASKED || crossScriptDictated;
  return enough && keyDetailsHeard(noteText, counted, heard, addressTerms)
    ? "owner_direct"
    : "agent_inferred";
}

/** How a message with dropped or attached files begins (see `formatAttachedPrompt`). */
const ATTACHED_HEAD = /^\[(?:Dropped|Attached) /;
/** What `formatAttachedPrompt` sends as his request when he typed nothing with the files. */
const DEFAULT_ATTACHED_BODY = "Please inspect the attached file(s) and help me with them.";

/** An element he pointed at on screen, as it rides along with his words (`formatForPrompt`). */
const POINTED_ELEMENT = /<pointed_element\b[^>]*>[\s\S]*?<\/pointed_element>/i;
/** Every one of them, to take out: `replace` starts a global one from the beginning each time. */
const POINTED_ELEMENTS = new RegExp(POINTED_ELEMENT.source, "gi");

/**
 * His marks A and B (8A), as one turn's model call carries them (`markedPairBlock`). Every value
 * and body inside is escaped, so a mark holding `</marked_pair>` cannot end one early: the first
 * close after an open is the block's own. `[^<>]*` keeps each open's scan to the next `<`.
 */
const MARKED_PAIR_OPEN = /<marked_pair\b[^<>]*>/gi;
const MARKED_PAIR_CLOSE = /<\/marked_pair>/gi;

/**
 * Where each marked pair is in `text`, in order (`end` is past its close). Linear: an open with
 * no close after it ends the search, as no later block can close either.
 */
export function markedPairSpans(text: string): { start: number; end: number }[] {
  const spans: { start: number; end: number }[] = [];
  let from = 0;
  for (;;) {
    MARKED_PAIR_OPEN.lastIndex = from;
    const open = MARKED_PAIR_OPEN.exec(text);
    if (open === null) return spans;
    MARKED_PAIR_CLOSE.lastIndex = open.index + open[0].length;
    const close = MARKED_PAIR_CLOSE.exec(text);
    if (close === null) return spans;
    from = close.index + close[0].length;
    spans.push({ start: open.index, end: from });
  }
}

/** `text` with every marked pair taken out. */
function withoutMarkedPairs(text: string): string {
  let out = "";
  let from = 0;
  for (const { start, end } of markedPairSpans(text)) {
    out += `${text.slice(from, start)} `;
    from = end;
  }
  return out + text.slice(from);
}

/**
 * A message without an element he pointed at on screen, what she was saying when he cut in, or
 * text he marked (8A: never in his message, so this is the second guard).
 */
function withoutPointedOrHeard(text: string): string {
  return withoutMarkedPairs(text)
    .replace(POINTED_ELEMENTS, " ")
    .replace(/^\s*\[Interrupted mid-sentence[^\n]*\]\s*\n?/i, "")
    .trim();
}

/** Whether a message comes with files he dropped or attached (see `formatAttachedPrompt`). */
export function carriesFiles(text: string): boolean {
  return ATTACHED_HEAD.test(withoutPointedOrHeard(text));
}

/** Whether an element he pointed at on screen rides along with a message. */
export function pointsAtScreen(text: string): boolean {
  return POINTED_ELEMENT.test(text);
}

/**
 * The part of a message that is his own: outside text that rides along with it (an element he
 * pointed at on screen, what she was saying aloud when he cut in, the text read from a file he
 * dropped, a marked pair of his marks A and B) is taken out.
 */
export function ownerWordsOf(text: string): string {
  const own = withoutPointedOrHeard(text);
  if (!ATTACHED_HEAD.test(own)) return own;
  // `formatAttachedPrompt` puts the files first and what he typed last, trimmed, after a blank
  // line; a file's own text may hold blank lines, so only what follows the last one is his.
  // Earlier paragraphs of his own are lost with it, which errs toward "I gathered".
  const lastBreak = own.lastIndexOf("\n\n");
  const typed = lastBreak === -1 ? "" : own.slice(lastBreak + 2).trim();
  return typed === DEFAULT_ATTACHED_BODY ? "" : typed;
}

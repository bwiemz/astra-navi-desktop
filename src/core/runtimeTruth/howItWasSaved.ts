import { nameOfFile, type TalkFile } from "../talkFiles.ts";

/**
 * "Astra saved it right away, 243 characters of December club news, condensed and ready to go.": true,
 * and cut, since the app's list of the talk's files knows no "right away" and no "243 characters".
 * What a sentence says of the saving beside the name and the place is held against the text here,
 * and taken out where it is so. The rest is then compared with the list as before.
 */
export interface SavedAs {
  /** The one file the sentence is about. */
  readonly file: TalkFile;
  /** Words that he or a text she read has: "the news summary", "of the club news". */
  readonly known: () => string;
}

const WHEN_RE =
  /,?\s+(?:right|straight)\s+(?:away|after\s+(?:you\s+(?:approved|confirmed|agreed|allowed|said\s+(?:yes|so))|that)(?:\s+(?:it|to\s+it))?)\b|,?\s+(?:as\s+soon\s+as|once|after|when)\s+you\s+(?:approved|confirmed|agreed|allowed|said\s+(?:yes|so))(?:\s+(?:it|to\s+it))?(?=\s*(?:[,.;!\u2013\u2014-]|$))|,?\s+(?:immediately|earlier(?:\s+today)?|just\s+now|(?:just\s+)?a\s+(?:moment|minute|little\s+while|while)\s+ago|for\s+you|as\s+(?:you\s+)?(?:asked|requested|wanted|ordered))\b/gi;
const READY = String.raw`(?:(?:condensed|neat|tidy|clean|short|safe(?:\s+and\s+sound)?|ready(?:\s+(?:to\s+(?:go|read|use|share|open)|for\s+(?:you|use|reading)|when(?:ever)?\s+you\s+(?:are|need\s+it|want\s+it)))?|waiting\s+for\s+you)(?!\p{L}))`;
/** Only at the end of a part of the sentence: "ready to send it" is another thing. */
const READY_RE = new RegExp(String.raw`(?:\s*,)?\s+(?:(?:and|all|now)\s+)*${READY}(?:(?:\s*,\s*|\s+)(?:and\s+)?(?:all\s+)?${READY})*(?=\s*(?:[,.;!\u2013\u2014]|$))`, "giu");
const HOW_LONG_RE = /(?:[:,;(]\s*|\s[\u2013\u2014-]\s*|[\u2013\u2014]\s*|\s+(?:with|at|in)\s+)?(?:(?:it\s+(?:is|has)|just|only|exactly|all)\s+)*\b(about|around|roughly|nearly|almost)?\s*(\d{1,3}(?:[,.]\d{3})+|\d+)\s+(characters?|chars?|letters?|words?|lines?)(?:\s+long)?\b\)?/giu;
/** "With the key details from the club news": what is in it, where every word is in it, or is one of these. */
const WITH_WHAT_RE = /\s+(?:with|including|covering|containing)\s+((?:[\p{L}\p{N}'’-]+(?:,?\s+|(?=\s*(?:[.!;:\u2013\u2014]|$)))){1,14})(?=\s*(?:[.!;:\u2013\u2014]|$))/giu;
const WHAT_A_TEXT_HAS_RE = /(?<!\p{L})(?:details?|points?|facts?|dates?|highlights|news|info(?:rmation)?|contents?|parts?|everything|things)(?!\p{L})/iu;
const OF_A_TEXT = new Set("the its your this that all of from in on about for and key main most important essential relevant central details detail points point facts fact dates date highlights news information info contents things parts everything you asked wanted need needed".split(" "));

/** "The short summary", with what comes before the next small word. */
const DETERMINER = "(?:the|your|that|this|an?|my)";
const JOINTS = "(?:to|as|in|on|at|into|under|is|was|has|and|with|for|by|from|of|it)";
const NOUN_PHRASE = String.raw`${DETERMINER}((?:\s+(?!${JOINTS}(?!\p{L}))[\p{L}\p{N}_-]+(?:\.\p{L}[\p{L}\p{N}]{0,4})?){1,5})`;
const OF_WHAT = String.raw`(?:\s+(?:of|about|on)((?:\s+(?!(?:to|as|in|at|into|under|is|was|has|with|for|by|from)(?!\p{L}))[\p{L}\p{N}_-]+(?:\.\p{L}[\p{L}\p{N}]{0,4})?){1,8}))?`;
const THE_THING_RE = new RegExp(String.raw`(?<=(?<!\p{L})(?:saved|stored|wrote|written)\s+)${NOUN_PHRASE}${OF_WHAT}(?=\s|[,.;:!\u2013\u2014]|$)`, "iu");
const THING_FIRST_RE = new RegExp(String.raw`(?<=^\W*(?:(?:yes|captain|done|sure|indeed)\W+){0,3})${NOUN_PHRASE}${OF_WHAT}(?=\s+(?:is|was|has\s+been)\s+(?:(?:now|already|safely|also)\s+)?(?:saved|stored)(?!\p{L}))`, "iu");
const OF_THE_LENGTH_RE = new RegExp(String.raw`^${OF_WHAT}(?=\s*(?:[,.;:!\u2013\u2014]|$))`, "iu");

/** What any text may be called, and how it may be. */
const PLAIN = new Set("a an the your my its this that all and file text document copy version short brief condensed concise quick little new whole full complete finished neat tidy clean".split(" "));

const wordsOf = (text: string): string[] => text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
const isNear = (said: number, real: number, isAbout: boolean): boolean => (isAbout ? Math.abs(said - real) <= Math.max(1, real * 0.1) : said === real);

function isAsLong(count: string, what: string, isAbout: boolean, text: string | undefined): boolean {
  if (text === undefined) return false;
  const said = Number(count.replace(/[,.]/g, ""));
  const real = /^w/i.test(what) ? (text.match(/\S+/g) ?? []).length : /^li/i.test(what) ? text.replace(/(?<!\n)\n+$/, "").split("\n").length : /^le/i.test(what) ? (text.match(/\p{L}/gu) ?? []).length : text.length;
  return isNear(said, real, isAbout);
}

/** The sentence without "right away" and "after you said yes". */
export const withoutWhen = (sentence: string): string => sentence.replace(WHEN_RE, "");

/** The sentence without what it says, rightly, of when and how the file was saved, how long it is, and with its name for "the summary". */
export function withoutTrueDetails(sentence: string, { file, known }: SavedAs): string {
  const name = nameOfFile(file.path);
  let has: string | undefined;
  /** "Club" is in "clubnews.txt", "of" is in anything. */
  const isKnown = (word: string): boolean => {
    if (PLAIN.has(word)) return true;
    has ??= ` ${wordsOf(`${name} ${file.text ?? ""} ${known()}`).join(" ")} `;
    return has.includes(` ${word} `) || (word.length > 3 && has.includes(word));
  };
  const nameWords = wordsOf(name.replace(/\.\p{L}\w{0,4}$/u, ""));
  /** Its name has the word, or it is what any text is called. */
  const isIt = (thing: string): boolean => {
    const words = wordsOf(thing);
    const last = words.at(-1) ?? "";
    return (nameWords.includes(last) || /^(?:file|text|document)$/.test(last)) && words.every(isKnown);
  };
  /** "It" where its name comes later: "I saved the summary to summary.txt." */
  const byName = (whole: string, thing: string, of: string | undefined, at: number, all: string): string =>
    isIt(thing) && wordsOf(of ?? "").every(isKnown) ? (all.slice(at + whole.length).toLowerCase().includes(name.toLowerCase()) ? "it" : name) : whole;

  let said = withoutWhen(sentence).replace(READY_RE, "");
  said = said.replace(HOW_LONG_RE, (whole: string, about: string | undefined, count: string, what: string, at: number, all: string) => {
    if (!isAsLong(count, what, about !== undefined, file.text)) return whole;
    const [, of = ""] = OF_THE_LENGTH_RE.exec(all.slice(at + whole.length)) ?? [];
    return wordsOf(of).every(isKnown) ? "\uE001" : whole;
  });
  // "243 characters of December club news": what follows the length was found to be so, too.
  said = said.replace(new RegExp(String.raw`\uE001${OF_WHAT}`, "giu"), " ").replaceAll("\uE001", " ");
  const isIn = (word: string): boolean => OF_A_TEXT.has(word) || (!PLAIN.has(word) && isKnown(word));
  said = said.replace(WITH_WHAT_RE, (whole: string, what: string) => (WHAT_A_TEXT_HAS_RE.test(what) && wordsOf(what).every(isIn) ? "" : whole));
  return said.replace(THE_THING_RE, byName).replace(THING_FIRST_RE, byName);
}

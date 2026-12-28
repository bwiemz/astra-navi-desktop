import { isHypotheticalClause, normalizeTextForTruthChecks } from "./claimPatterns.ts";

/**
 * "Alarms ring even when the sound is muted", "check that Bluetooth is on", "a blue light means that
 * Wi-Fi is on": the state stands in a condition, an instruction or an explanation, and nobody claims
 * that it holds here and now.
 */

/** Up to where the condition ends: at a comma, a colon, a dash, or the next thing that is told. */
const TO_ITS_END = String.raw`(?:(?!\s(?:but|so|then)\s)[^,;:()—–\n])*`;
/** These suppose it, whenever it was. */
const SUPPOSES = String.raw`(?:if|unless|whether|in\s+case|provided(?:\s+that)?|no\s+matter\s+(?:if|how|whether|what))`;
/** These speak of any time, unless they tell what happened: "when I restarted nginx, the page came back". */
const ANY_TIME = String.raw`(?:when(?:ever)?|once(?!\s+(?:and|or|but|more|again|per|an?)\b)|as\s+soon\s+as|before|after)`;
const AS_LONG_AS = String.raw`(?:until|till|as\s+long\s+as)`;
/** Said of now as well: "nothing loads while the Wi-Fi is off". */
const MEANWHILE = String.raw`(?:while|even\s+though)`;
const INSTRUCTS = String.raw`(?:(?:(?:make|be)\s+sure|ensure|check)\s+(?:that\s+)?|(?<!\b(?:can|could|will|did|you|you'll)\s)(?:see|verify|confirm)\s+that\s+)`;
const SIGN = String.raw`\ban?\s(?:[\w-]+\s){0,3}(?:icon|symbol|sign|light|lamp|dot|bell|moon|badge)\b[^,;:()—–\n]{0,40}?\s`;
const EXPLAINS = String.raw`(?:(?<!\b(?:this|that|it|which)\s)means\s+(?:that\s+)?|${SIGN}(?:shows?|says?|tells?\s+you|indicates?)\s+(?:that\s+)?)`;
const GUESSES = String.raw`(?:probably|perhaps|possibly)`;

const CONDITION_RE = new RegExp(
  String.raw`(?<![\w'])(?:(?:even|only|except)\s+)?(?:(?<supposes>${SUPPOSES})|(?<anyTime>${ANY_TIME})|(?<asLongAs>${AS_LONG_AS})|(?<meanwhile>${MEANWHILE})|(?<told>${INSTRUCTS}|${EXPLAINS}|${GUESSES}))(?<![a-z](?=[\w']))(?<body>${TO_ITS_END})`,
  "gi",
);
const HERSELF_RE = /\b(?:I|we|Astra|ai-chan)\b/i;
const IN_THE_PAST_RE =
  /\b(?:was|were|had|did|said|asked|told|went|came|got|left)\b|(?<!\b(?:is|are|be|been|being|gets?|has|have|'s|'re)\s(?:\w+ly\s)?)\b(?!need)[a-z]{2,}ed\b/i;
const HAS_A_VERB_RE = /\b(?:is|are|gets?|has|have)\b/i;
/** "Wi-Fi is off if you need quiet": no condition for it. */
const IF_HE_LIKES_RE = /^\s+(?:you(?:'re|'d)?\s+(?:are\s+)?(?:want|need|like|wish|prefer|ready|ask|check|look)|needed|necessary)\b/i;
const IN_THE_PRESENT_RE = /\b(?:is|are|gets?)\b/i;
const HERE_AND_NOW_RE = /\b(?:I|we|Astra|ai-chan|now|already|again|just|done|okay|been|was|were|had)\b/i;

/** One piece of a sentence without its conditions; "" when it tells what is so whenever they hold. */
function claimedInPiece(piece: string, isDeedAsked: boolean, isFirst: boolean): string {
  let isRule = false;
  // "If it is off, press the button": all of it hangs on that.
  const isLed = isFirst && isHypotheticalClause(piece);
  const rest = piece.replace(CONDITION_RE, (whole: string, ...found: unknown[]) => {
    const at = found.at(-3) as number;
    const { supposes, anyTime, meanwhile, told, body = "" } = found.at(-1) as Record<string, string | undefined>;
    if (HERSELF_RE.test(body) || (supposes === undefined && IN_THE_PAST_RE.test(body))) return whole;
    if (told !== undefined && HERSELF_RE.test(piece.slice(0, at))) return whole;
    if (meanwhile !== undefined && isDeedAsked) return whole;
    if (anyTime !== undefined && /^(?:before|after)$/i.test(anyTime) && !HAS_A_VERB_RE.test(body)) return whole;
    isRule ||= (supposes ?? anyTime) !== undefined && !IF_HE_LIKES_RE.test(body) && !/,\s*$/.test(piece.slice(0, at));
    return " ";
  });
  if (isRule && IN_THE_PRESENT_RE.test(rest) && !HERE_AND_NOW_RE.test(rest)) return "";
  return isLed ? piece : rest;
}

/**
 * The sentence with only what it says is so. `isDeedAsked` tells that he asked for a change, so
 * that "nothing plays while the sound is off" may well be her report of it.
 */
export function withoutConditions(sentence: string, isDeedAsked: boolean): string {
  return normalizeTextForTruthChecks(sentence)
    .split(/(?<=[,;:()—–\n])/)
    .map((piece, index) => claimedInPiece(piece, isDeedAsked, index === 0))
    .join("");
}

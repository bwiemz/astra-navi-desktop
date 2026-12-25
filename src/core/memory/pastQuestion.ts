/**
 * Tells a question about someone's past ("Where did I live before Dubai?") from a request that
 * only holds a word like "before" or "old" ("Run the tests before you commit", "Rename the old
 * folder"). Only the first brings back notes that a newer one has overtaken.
 *
 * Three things have to come together in one sentence: it asks, it is about a person, and it is
 * in the past.
 */

const ASKS =
  /\?\s*$|(?:^|[,:]\s*|\b(?:and|so|also|please|then|but)\s+)(?:what|which|who|whom|whose|where|when|how|did|was|were)\b|\b(?:tell|remind)\s+me\b|\bdo\s+you\s+(?:still\s+)?(?:remember|recall|know)\b|^\s*(?:please\s+)?(?:list|show|give)\b/iu;
/** "Can you rename my old folder?" asks for something to be done, not for something to be told. */
const ASKS_FOR_WORK =
  /^\s*(?:(?:hey|hi|ok(?:ay)?|please|and|so)[\s,]+)*(?:can|could|would|will)\s+you\s+(?!(?:please\s+)?(?:tell|remind|say|remember|recall|list|show|give|look\s+up|find\s+out)\b)/iu;

const OWN = String.raw`(?:my|our|his|her|their|captain['’]s|\p{L}+['’]s)`;
const PERSON = String.raw`(?:i|we|he|she|they|my|our|his|her|their|captain|the\s+user)`;
const LIFE_VERBS = "lived|worked|resided|studied|owned|drove|stayed|grew";
const PAST_ADJECTIVES = "old|older|former|previous|prior|past|earlier|first|original";
/** "My old folder" is a thing on the computer, not a part of anyone's past. */
const COMPUTER_THINGS =
  "files?|folders?|director(?:y|ies)|documents?|photos?|pictures?|screenshots?|downloads?|commits?|" +
  "branch(?:es)?|tabs?|windows?|e?mails?|messages?|notes?|projects?|code|versions?|builds?|logs?|" +
  "backups?|settings?|scripts?|tests?|changes?|requests?|tasks?|reminders?";

const PERSONS_PAST: readonly RegExp[] = [
  // "Where did I live", "what was my old city", "was I living", "had we met".
  new RegExp(String.raw`\b(?:did|was|were|had)(?:n['’]?t)?\s+${PERSON}(?![\p{L}'’])`, "iu"),
  new RegExp(
    String.raw`\b(?:did|was|were|had)\s+(?:\p{Lu}\p{L}+|${OWN}\s+\p{L}+(?:\s+\p{Lu}\p{L}+)?)\s+(?:live|living|work|working|use|using|drive|driving|own|have|study|stay|move|call|called|do|married|born)\b`,
    "u",
  ),
  // "What OS was on my workstation before Arch?"
  new RegExp(
    String.raw`\b(?:was|were|did)\b[^.?!]{0,40}\b${OWN}\b[^.?!]{0,40}\b(?:before|previously|formerly|earlier|originally|back\s+then|(?:19|20)\d\d)\b`,
    "iu",
  ),
  // "where I used to live", but not "get used to" or "is used to list".
  /\b(?:i|we|he|she|they|captain)\s+(?:also\s+|once\s+)?used\s+to\b/iu,
  /(?<![\p{L}'’])(?!(?:What|Which|That|This|It)\b)\p{Lu}\p{L}+\s+used\s+to\s+(?:live|work|use|drive|own|have|be|study|play|eat|smoke|like)\b/u,
  // "when I lived in Oslo", "places I have worked", "have I ever lived".
  new RegExp(
    String.raw`\b(?:i|we|he|she|they|captain)(?:['’]ve|\s+have|\s+has)?\s+(?:ever\s+|once\s+|previously\s+|formerly\s+)?(?:${LIFE_VERBS})\b`,
    "iu",
  ),
  new RegExp(
    String.raw`\b(?:have|has)\s+${PERSON}\s+(?:ever\s+|already\s+)?(?:${LIFE_VERBS}|used|driven|had|been)\b`,
    "iu",
  ),
  // "what's my previous address", "tell me about my old job".
  new RegExp(
    String.raw`(?:\b(?:was|were|is|are|about|remember|recall|know|me|list|show|give)|['’]s)\s+(?:all\s+(?:of\s+)?)?${OWN}\s+(?:${PAST_ADJECTIVES})\s+(?!(?:\p{L}+\s+)?(?:${COMPUTER_THINGS})\b)\p{L}`,
    "iu",
  ),
  new RegExp(
    String.raw`\b${OWN}\s+(?:address|home|housing|residence|job|work|employment|career)\s+history\b|\bhistory\s+of\s+(?:all\s+)?${OWN}\s+(?:homes?|address(?:es)?|jobs?|moves?|cars?)\b`,
    "iu",
  ),
];
/** Said right after an answer, this asks on about the same person: "And before that?" */
const BEFORE_THAT =
  /\b(?:and|or|what\s+about|how\s+about|where|what|who)\s+before\s+(?:that|then|this)\s*\?/iu;

const KANA = /[\p{Script=Hiragana}\p{Script=Katakana}]/u;
const ASKS_JA = /[?？]|(?:か|っけ)[。\s]*$|何|どこ|いつ|誰|だれ|どの|どんな|教えて|覚えて/u;
const PAST_TIME_JA = /以前|昔|かつて|当時|前[にはの]|(?:19|20)\d\d年/u;
const PAST_TENSE_JA =
  /[ただ](?:の|ん)?(?:です|でしょう|だ)?(?:か|っけ)?[。.?？\s]*$|た(?:の)?か(?:を)?(?:覚え|教え|知)/u;
const OWN_PAST_JA = /前の(?:家|住所|住まい|仕事|会社|職場|車|名前)|旧(?:住所|姓|居)/u;
const ASKS_ZH = /[?？]|什么|哪|谁|吗|多少|告诉我|记得/u;
const PERSONS_PAST_ZH =
  /(?:我|他|她|我们|舰长)(?:的)?(?:以前|之前|过去|曾经|原来|从前|(?:19|20)\d\d年)|(?:以前|之前|曾经|从前|(?:19|20)\d\d年)[^。？?]{0,4}(?:我|他|她)/u;
const ADVICE_ZH = /应该|需要|可以|能不能|要不要|帮我/u;

function asksAboutPast(sentence: string): boolean {
  if (/\p{Script=Han}/u.test(sentence)) {
    if (KANA.test(sentence)) {
      return (
        ASKS_JA.test(sentence) &&
        (OWN_PAST_JA.test(sentence) ||
          (PAST_TIME_JA.test(sentence) && PAST_TENSE_JA.test(sentence)))
      );
    }
    return ASKS_ZH.test(sentence) && PERSONS_PAST_ZH.test(sentence) && !ADVICE_ZH.test(sentence);
  }
  if (BEFORE_THAT.test(sentence)) return true;
  if (!ASKS.test(sentence) || ASKS_FOR_WORK.test(sentence)) return false;
  return PERSONS_PAST.some((pattern) => pattern.test(sentence));
}

/** Returns true when a user query asks about someone's past rather than how things are now. */
export function isHistoricalMemoryQuery(query: string): boolean {
  return query
    .split(/(?<=[.!?。？！])\s*|\n+/u)
    .some((sentence) => sentence.trim() !== "" && asksAboutPast(sentence.trim()));
}

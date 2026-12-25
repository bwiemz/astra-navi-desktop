import { fold, TIME_WORDS } from "./noteParties.ts";
import { placeKinds } from "./placeNames.ts";

/**
 * Tells a question about someone's past ("Where did I live before Dubai?") from a request that
 * only holds a word like "before" or "old" ("Run the tests before you commit", "Rename the old
 * folder"). Only the first brings back notes that a newer one has overtaken.
 *
 * Two things show it. "My old address" is a part of someone's past in any sentence, also in "I
 * need my old address for a form". All else has to come together: the sentence asks, it is about
 * a person, and it is in the past. In doubt it counts as one: an overtaken note is marked as
 * such when it is shown, while leaving it out would lose the only answer.
 */

const ASKS =
  /\?\s*$|(?:^|[,:]\s*|\b(?:and|so|also|please|then|but)\s+)(?:(?:in|at|on|to|from|for|by|with)\s+)?(?:what|which|who|whom|whose|where|when|how|(?:did|was|were|had|have|has)(?:n['’]?t)?)\b|\b(?:tell|remind)\s+me\b|\bdo\s+you\s+(?:still\s+)?(?:remember|recall|know)\b|\b(?:forgot|forgotten|wonder(?:ing)?|look\s+up|check|find(?:\s+out)?|(?:do\s+not|don['’]?t|can['’]?t|cannot)\s+remember)\b|^\s*(?:please\s+)?(?:list|show|give)\b/iu;

const OWN = String.raw`(?:my|our|his|her|their|captain['’]s|\p{L}+['’]s)`;
const PERSON = String.raw`(?:i|we|he|she|they|(?:the\s+)?captain|the\s+user)(?![\p{L}'’])`;
const DID = String.raw`(?:\b(?:did|was|were|had)(?:n['’]?t)?|(?<=\p{L})['’]d)`;
const YEAR = String.raw`(?:19|20)\d\d`;
const DAY_OR_MONTH =
  "(?:(?:Mon|Tues|Wednes|Thurs|Fri|Satur|Sun)day|January|February|March|April|May|June|July|" +
  "August|September|October|November|December|Christmas|Easter)";
const LIFE_VERBS = "lived|worked|resided|studied|owned|drove|stayed|grew";
const PAST_ADJECTIVES = "old|older|former|previous|prior|past|earlier|last|first|original";
/** "My old folder" is a thing on the computer, not a part of anyone's past. */
const COMPUTER_THINGS =
  "files?|folders?|director(?:y|ies)|documents?|photos?|pictures?|screenshots?|downloads?|commits?|" +
  "branch(?:es)?|tabs?|windows?|e?mails?|messages?|notes?|projects?|code|versions?|builds?|logs?|" +
  "backups?|settings?|scripts?|tests?|changes?|requests?|tasks?|reminders?|questions?|answers?|" +
  "orders?|repl(?:y|ies)|chats?|searches|commands?";
const NO_COMPUTER_THING = String.raw`(?!(?!e?mail\s+add?ress)(?:\p{L}+\s+)?(?:${COMPUTER_THINGS})\b)`;
/** Not "home page" or "address book". */
const NO_THING_OF_A_COMPUTER = String.raw`(?!['’]?(?!s\b)\p{L}|\s+(?:pages?|screens?|director(?:y|ies)|folders?|files?|buttons?|bars?|books?|fields?|forms?|assistant|server|network|row|tab)\b)`;
const HOMES =
  "add?ress(?:es)?|homes?|residences?|(?:zip|post(?:al)?)\\s*codes?|houses?|flats?|apartments?|" +
  "streets?|cit(?:y|ies)|towns?|villages?|neighbou?rhoods?|countr(?:y|ies)";
const PARTS_OF_A_LIFE = `${HOMES}|places?|jobs?|employers?|workplaces?|boss(?:es)?|landlords?|landlady|surnames?|last\\s+names?`;
const ADDRESS_WORDS =
  "add?ress(?:es)?|homes|residences?|(?:zip|post(?:al)?)\\s*codes?|neighbou?rhoods?|employers?";

const PART_OF_A_PAST: readonly RegExp[] = [
  // "I need my previous address for a tax form", "my old street", "my address in 2023".
  new RegExp(
    String.raw`\b${OWN}\s+(?:(?:${PAST_ADJECTIVES})\s+|ex[\s-]+)(?:(?:home|street|postal|work|two|three|four|five|few|\d+)\s+)?(?:${PARTS_OF_A_LIFE})${NO_THING_OF_A_COMPUTER}`,
    "iu",
  ),
  // "The address I had before moving", "the city I was in when", "places I've lived".
  new RegExp(
    String.raw`\b(?:${HOMES}|places?|jobs?|employers?)\s+(?:that\s+|where\s+|which\s+)?${PERSON}\s+(?:had|was|were|${LIFE_VERBS})(?:\s+(?:living|staying|registered|at|in))?\s+(?:before|until|previously|earlier|back|then|in|when|while|during)\b`,
    "iu",
  ),
  new RegExp(
    String.raw`\b(?:${HOMES}|places?|jobs?|employers?)\s+(?:that\s+|where\s+|which\s+)?(?:(?:i|we|they)(?:['’]ve|\s+have)|(?:he|she)(?:['’]s|\s+has))\s+(?:ever\s+)?(?:had|${LIFE_VERBS})\b`,
    "iu",
  ),
  new RegExp(
    String.raw`\b(?:add?ress(?:es)?|homes|residences?|jobs|employers)\s+(?:of|for|from|in|over)\s+the\s+(?:last|past)\s+(?:\p{L}+\s+|\d+\s+)?years\b`,
    "iu",
  ),
  new RegExp(
    String.raw`\b${OWN}\s+(?:${PARTS_OF_A_LIFE})\s+(?:back\s+)?(?:(?:in|on|as\s+of)\s+(?:[\p{L}\d]+\s+){0,2}${YEAR}|last\s+(?:year|spring|summer|autumn|fall|winter)|before\s+\p{L}|so\s+far)`,
    "iu",
  ),
  // "previous address?", "list all former homes".
  new RegExp(
    String.raw`\b(?:old|former|previous|prior|past|earlier)\s+(?:${ADDRESS_WORDS})${NO_THING_OF_A_COMPUTER}`,
    "iu",
  ),
  // "My old dentist's name?" and "previous city?", when that is all he says.
  new RegExp(
    String.raw`^\W*(?:and\s+|or\s+)?(?:${OWN}\s+)?(?:old|former|previous|prior|ex)[\s-]+${NO_COMPUTER_THING}\p{L}[\p{L}'’-]*(?:\s+\p{L}[\p{L}'’-]*){0,2}\s*\?\s*$`,
    "iu",
  ),
  new RegExp(
    String.raw`^\W*(?:${OWN}\s+)?(?:(?:${PAST_ADJECTIVES})\s+)?(?:${HOMES})\s+before\s+\p{L}[^.?!]*\?`,
    "iu",
  ),
  // "The weather where I lived before", "I moved from where again?"
  /\bwhere\s+(?:i|we|he|she|they)\s+(?:used\s+to\s+live|lived)\b/iu,
  /\bmoved?\b[^.?!]{0,40}\bfrom\s+where\b/iu,
  /\b(?:address|residence|residential|housing|employment)\s+history\b/iu,
  new RegExp(
    String.raw`\b${OWN}\s+(?:home|job|work|career|mov(?:e|ing))\s+history\b|\b(?:history|timeline)\s+of\s+(?:all\s+)?${OWN}\s+(?:homes?|address(?:es)?|jobs?|moves?|cars?)\b`,
    "iu",
  ),
];

/** "Did I lock the door?" is about today's errands, not about how he used to live. */
const ERRANDS = String.raw`(?!\s+(?:just\s+|already\s+|also\s+|really\s+)?(?:(?:lock|send|ask|say|tell|mention|suppos|talk|forget|clos|writ|sav|order|repl|answer|remind)\p{L}{0,4}|sent|put|turn\s+o(?:n|ff))\b)`;

const PERSONS_PAST: readonly RegExp[] = [
  // "Where did I live", "was I living", "had we met", "where'd we live back then".
  new RegExp(String.raw`${DID}\s+${PERSON}${ERRANDS}`, "iu"),
  // "What was my zip code in Mexico", but not "my last question".
  new RegExp(
    String.raw`\b(?:was|were)(?:n['’]?t)?\s+${OWN}\s+(?:(?:${PARTS_OF_A_LIFE})${NO_THING_OF_A_COMPUTER}|(?!(?:last|next|latest)\b)(?!(?:\p{L}+\s+)?(?:${COMPUTER_THINGS})\b)\p{L})`,
    "iu",
  ),
  // "Where did Anna live", "where did my sister's parents live"; a name may be in lower case.
  new RegExp(
    String.raw`\b(?:did|was|were|had)\s+(?!(?:it|this|that|there|you)\b)(?:\p{L}+(?:['’]s?)?\s+){1,3}(?:used?\s+to\s+)?(?:live|living|reside|grow\s+up|study|married|born)\b`,
    "iu",
  ),
  new RegExp(
    String.raw`\b(?:did|was|were|had)\s+(?:\p{Lu}\p{L}+|${OWN}\s+\p{L}+(?:\s+\p{Lu}\p{L}+)?)\s+(?:work|working|use|using|drive|driving|own|have|stay|move|call|called|do)\b`,
    "u",
  ),
  // "What OS was on my workstation before Arch?", "Where was home before Dubai?"
  new RegExp(
    String.raw`\b(?:was|were|did)\b[^.?!]{0,40}\b(?:${OWN}|home|address)${NO_THING_OF_A_COMPUTER}[^.?!]{0,40}\b(?:before|previously|formerly|earlier|originally|back\s+then|${YEAR})\b`,
    "iu",
  ),
  // The same the other way round: "Before Berlin, where was home?"
  new RegExp(
    String.raw`\bbefore\s+[^.?!]{1,40}\b(?:was|were)\s+(?:${OWN}\s+)?(?:${HOMES})${NO_THING_OF_A_COMPUTER}`,
    "iu",
  ),
  // "Was Oslo my home?", "Did my address change?", "How many times have I moved?"
  new RegExp(
    String.raw`\b(?:was|were)(?:n['’]?t)?\s+(?!(?:it|this|that|there)\b)\p{L}+(?:\s+\p{L}+)?\s+${OWN}\s+(?:${HOMES})${NO_THING_OF_A_COMPUTER}`,
    "iu",
  ),
  new RegExp(
    String.raw`\b(?:has|did)\s+${OWN}\s+(?:home\s+)?(?:add?ress|home)\s+(?:ever\s+)?changed?\b`,
    "iu",
  ),
  new RegExp(
    String.raw`\bhow\s+(?:many\s+times|often)\s+(?:have|has|did)\s+${PERSON}\s+(?:already\s+|ever\s+)?(?:moved?|relocated?)\b(?!\s+(?:the|my|his|her|this|that|it|these|those)\b)`,
    "iu",
  ),
  // "My home was in Oslo before, right?", "Do I still live in Oslo?"
  new RegExp(String.raw`\b${OWN}\s+(?:${PARTS_OF_A_LIFE})\s+(?:was|were|used\s+to\s+be)\b`, "iu"),
  new RegExp(
    String.raw`\bstill\s+(?:live|living)\b|\b(?:am|is|are)\s+${PERSON}\s+still\s+in\s+\p{Lu}`,
    "iu",
  ),
  // "What was the standup day before Friday?", "what's the previous OS on my workstation?"
  /\bwhat\s+(?:was|were)\s+the\s+[^.?!]{1,40}\bbefore\b/iu,
  new RegExp(
    String.raw`\bwhat(?:['’]s|\s+(?:is|was|were))\s+the\s+(?:old|previous|former|prior)\s+${NO_COMPUTER_THING}\p{L}`,
    "iu",
  ),
  // "What day was the standup before?", "what editor did Jo use before he switched?"
  new RegExp(
    String.raw`\b(?:what|which|who|where|when)\b[^.?!]{0,40}\b(?:was|were|did|had)\s+(?:${PERSON}${ERRANDS}|(?!${PERSON})(?!(?:it|this|that|there|you)\b)\p{L})[^.?!]{0,60}\bbefore(?:\s+(?:it|this|that|i|we|he|she|they)\s+(?:moved|changed|switched))?[\s.?!]*$`,
    "iu",
  ),
  // "Where I was living last year", "my time in Oslo".
  new RegExp(
    String.raw`\b(?:where|what|which|who)\b[^.?!]{0,30}\b${PERSON}\s+(?:was|were)\s+(?:living|staying|working|studying|driving)\b`,
    "iu",
  ),
  new RegExp(
    String.raw`\b(?:[Mm]y|[Oo]ur|[Hh]is|[Hh]er|[Tt]heir|\p{L}+['’]s)\s+(?:time|years?|days|stay|life)\s+in\s+(?!${DAY_OR_MONTH})\p{Lu}`,
    "u",
  ),
  // "What did the workstation run before Arch Linux?" asks for what its name took the place of.
  new RegExp(
    String.raw`\b(?:[Ww]hat|[Ww]hich|[Ww]ho)\b[^.?!]{0,40}\b(?:was|were|did|had)\b[^.?!]{0,60}\bbefore\s+(?!${DAY_OR_MONTH})(?:\p{Lu}|\p{L}+\s*\?)`,
    "u",
  ),
  // "Where am I originally from?", "my life before Dubai", "what do you know about my past?"
  new RegExp(
    String.raw`(?<!\p{L})${PERSON}[^.?!]{0,30}\b(?:originally\s+(?:from|come)|from\s+originally)\b`,
    "iu",
  ),
  new RegExp(String.raw`\b${OWN}\s+(?:earlier\s+)?(?:life\s+before\b|past\b(?!\s+\p{L}))`, "iu"),
  // "where I used to live", but not "get used to" or "is used to list".
  /\b(?:i|we|he|she|they|captain)\s+(?:also\s+|once\s+)?used\s+to\b/iu,
  /(?<![\p{L}'’])(?!(?:What|Which|That|This|It)\b)\p{Lu}\p{L}+\s+used\s+to\s+(?:live|work|use|drive|own|have|be|study|play|eat|smoke|like)\b/u,
  // "when I lived in Oslo", "places I have worked", "have I ever lived".
  new RegExp(
    String.raw`\b(?:i|we|he|she|they|captain)(?:['’]ve|\s+have|\s+has)?\s+(?:ever\s+|once\s+|previously\s+|formerly\s+)?(?:${LIFE_VERBS})\b`,
    "iu",
  ),
  new RegExp(
    String.raw`\b(?:have|has)\s+${PERSON}\s+(?:ever\s+|already\s+|always\s+)?(?:${LIFE_VERBS}|used|driven|had|been)\b`,
    "iu",
  ),
  // "tell me about my old car".
  new RegExp(
    String.raw`(?:\b(?:was|were|is|are|of|about|remember|recall|know|me|list|show|give)|['’]s)\s+(?:all\s+(?:of\s+)?)?${OWN}\s+(?!last\b)(?:${PAST_ADJECTIVES})\s+${NO_COMPUTER_THING}\p{L}`,
    "iu",
  ),
];
/** "And before that?", also at the end of a longer question. */
const BEFORE_THAT =
  /\b(?:and|or|what\s+about|how\s+about|where|what|who)\s+before\s+(?:that|then|this)\s*\?/iu;
/** Nothing but a word for the time before: "Before that?", "And the one before?", "Earlier?" */
const ONLY_BEFORE =
  /^\W*(?:(?:ok(?:ay)?|so|well|and|or|but)\W+)*(?:(?:what|how)\s+about\s+|(?:what|where|who|when)\s+(?:was|were)\s+(?:it|that)\s+|(?:what|where|who)\s+)?(?:the\s+(?:\p{L}+\s+)?)?(?:before(?:\s+(?:that|then|this|it))?|earlier|previously|formerly|prior(?:\s+to\s+(?:that|this|it))?)\s*\?\W*$/iu;
/** "What about before Berlin?": what stands after "before" tells the rest. */
const JUST_BEFORE =
  /^\W*(?:(?:ok(?:ay)?|so|well)[,\s]+)?(?:and|or|but|what\s+about|how\s+about|where|what|who),?\s+before\s+(\p{L}[^?!,;]*?)[\s.?!]*$/iu;

function asksOn(sentence: string): boolean {
  if (BEFORE_THAT.test(sentence) || ONLY_BEFORE.test(sentence)) return true;
  const what = JUST_BEFORE.exec(sentence)?.[1];
  if (what === undefined) return false;
  if (/^(?:that|then|this)$/i.test(what)) return true;
  // "And before Berlin?", but neither "And before lunch?" nor "And before Monday?".
  const isName = /^\p{Lu}[\p{L}\p{N}.'’-]*(?:\s+\p{Lu}[\p{L}\p{N}.'’-]*)*$/u.test(what);
  return placeKinds(what).length > 0 || (isName && !what.split(/\s+/).some(isTimeWord));
}

const isTimeWord = (word: string): boolean => TIME_WORDS.has(fold(word));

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
  if (asksOn(sentence)) return true;
  if (PART_OF_A_PAST.some((pattern) => pattern.test(sentence))) return true;
  return ASKS.test(sentence) && PERSONS_PAST.some((pattern) => pattern.test(sentence));
}

const NAMES_A_PAST =
  /\b(?:before|previous(?:ly)?|former(?:ly)?|used\s+to|earlier|prior|(?<!how\s)old|ex|past|original(?:ly)?|histor(?:y|ical)|timeline|lived|was|were|moved?\s+from|back\s+in|(?:19|20)\d\d)\b|以前|昔|かつて|前[にのは]|旧|之前|过去|曾经/iu;

/**
 * True when a phrase she searches her notes with is about what was: "Captain previous city". It
 * is no request that only holds such a word, so one is enough.
 */
export function namesPast(phrase: string): boolean {
  return NAMES_A_PAST.test(phrase);
}

const sentencesOf = (query: string): string[] =>
  query
    .split(/(?<=[.!?。？！])\s*|\n+/u)
    .map((sentence) => sentence.trim())
    .filter((sentence) => sentence !== "");

/** Returns true when a user query asks about someone's past rather than how things are now. */
export function isHistoricalMemoryQuery(query: string): boolean {
  return sentencesOf(query).some(asksAboutPast);
}

/**
 * True for a question that asks on about the one before it, and so leaves out whom and what it
 * is about: "Where do I live?" "And before that?"
 */
export function asksOnAboutPast(query: string): boolean {
  return sentencesOf(query).some(asksOn);
}

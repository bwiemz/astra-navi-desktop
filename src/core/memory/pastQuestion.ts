import { placeKinds } from "./placeNames.ts";

/**
 * Tells a question about someone's past ("Where did I live before Dubai?") from a request that
 * only holds a word like "before" or "old" ("Run the tests before you commit", "Rename the old
 * folder"). Only the first brings back notes that a newer one has overtaken.
 *
 * In doubt it counts as one: an overtaken note is marked as such when it is shown, while leaving
 * it out would lose the only answer.
 *
 * The patterns read plain English letters only and run over text without long unbroken runs, so
 * that they cost little to build and no more than the length of a message asks for.
 */

const WHO = "(?:i|we|he|she|they|(?:the )?captain|the user)";
const OWN = "(?:my|our|his|her|their|[^ ']{1,40}'s)";
/** The same where a sentence may go on before it. */
const OF_HIS = "(?:\\b(?:my|our|his|her|their)|'s)";
const OLD = "(?:old|older|former|previous|prior|past|earlier)";
const HOMES =
  "(?:address(?:es)?|adress|homes?|residences?|zip ?codes?|post(?:al )?codes?|houses?|flats?|apartments?|" +
  "places?|streets?|cit(?:y|ies)|towns?|villages?|neighbou?rhoods?|countr(?:y|ies))";
/** Not "home page" or "address book". */
const NO_PAGE =
  "(?! (?:pages?|screens?|folders?|files?|buttons?|bars?|books?|forms?|network|directory)\\b)";
const LIFE = `(?:${HOMES}|jobs?|employers?|workplaces?|compan(?:y|ies)|boss(?:es)?|landlords?|landlady|dentists?|doctors?|vets?|gyms?|schools?|banks?|surnames?|names?)`;
/** Things on the computer and errands of the day, which are no part of anyone's past. */
const THINGS =
  "(?:files?|folders?|documents?|photos?|pictures?|screenshots?|downloads?|uploads?|commits?|branch(?:es)?|tabs?|" +
  "windows?|e?mails?(?! address)|messages?|notes?|projects?|versions?|releases?|builds?|logs?|backups?|settings?|scripts?|" +
  "tests?|requests?|tasks?(?! apps?\\b)|reminders?|questions?|answers?|orders?|repl(?:y|ies)|chats?|commands?|songs?|" +
  "tracks?|playlists?|pages?|errors?|calendar|weather|score|screen|parcel|package)";
const LIVED = "(?:lived|worked|resided|studied|moved|drove|owned)";
/** After "before": a time of the day, or a time to come. */
const TIMES = "lunch|noon|dinner|breakfast|midnight|bed|meeting|christmas|easter|restart|\\d";
const NO_TIME = `(?! (?:the )?(?:${TIMES}))`;
const NO_DAY = `(?! (?:the )?(?:${TIMES}|(?:mon|tues|wednes|thurs|fri|satur|sun)day))`;

/** Without one of these no pattern below fits, and most messages need no other look. */
const SPEAKS_OF_TIME =
  /\b(?:did|was|were|had|have|has|used?|before|old|older|former(?:ly)?|previous(?:ly)?|prior|past|earlier|ex|last|first|original(?:ly)?|still|since|history|timeline|lived|moved?|came|addresses|replace|switch|recall|so far|life|time|years|20\d\d)\b|'(?:ve|d)\b|n't\b/i;

const ASKS =
  /\?|^(?:\W*(?:and|so|also|ok|hey|please|then|but)\b)?\W*(?:(?:in|at|on|to|from|for|by|with) )?(?:what|which|who|whom|where|when|how|(?:did|was|were|had|have|has)(?:n'?t)?)(?:'?[sd])?\b|\b(?:tell|remind) me\b|\b(?:remember|recall|forgot|wonder|look up|find|list|show|give|know|check|need|name|wants?|asks?)\b/i;

const PART_OF_A_PAST: readonly RegExp[] = [
  // "I need my previous address for a tax form", "my last home", "my ex landlord".
  new RegExp(
    `${OF_HIS} (?:all )?(?:${OLD}|ex|last|first)[ -](?:[a-z]+ )?${LIFE}\\b${NO_PAGE}`,
    "i",
  ),
  /\b(?:old|former|previous|prior|past) (?:home )?(?:address(?:es)?|residences?|homes?|city|post ?codes?)\b(?! (?:pages?|folders?))/i,
  // "My old gym?", "Old editor?"
  new RegExp(
    `^\\W*(?:and )?(?:${OWN} )?(?:${OLD}|ex) (?!${THINGS}\\b)[a-z]+(?: [a-z]+)?\\W*\\?`,
    "i",
  ),
  new RegExp(
    `\\b(?:about|name of|called|know|was|were|is|'s) (?:all )?${OWN} ${OLD} (?!${THINGS}\\b(?! address))`,
    "i",
  ),
  new RegExp(`\\bname of ${OWN} (?:first|last) (?!${THINGS}\\b)`, "i"),
  new RegExp(`\\babout ${OWN} (?:life|time|years) (?:in|at|with)\\b`, "i"),
  new RegExp(
    `\\bwhat(?:'?s| is| was| were) the (?:old|previous|former|prior) (?!${THINGS}\\b)`,
    "i",
  ),
  // "Which mail program did I use previously?"
  new RegExp(
    `\\bdid ${WHO} (?:use|have|own|drive|run|play|live|work)\\b.{0,40}\\b(?:previously|formerly|before)\\W*$`,
    "i",
  ),
  // "My address in 2023", "all my homes so far", "my address before Berlin".
  new RegExp(
    `${OF_HIS} (?:${LIFE}|car|editor) (?:from )?(?:back )?(?:before${NO_DAY}|so far|last year|in 20\\d\\d|on [a-z]+ .{0,12}20\\d\\d)`,
    "i",
  ),
  /\b(?:address|residence|moving|move|job|home|work) history\b|\b(?:history|timeline) of (?:my|our|his|her|where)\b/i,
  // "The address I had before moving", "all the places I've lived", "where I used to live".
  new RegExp(
    `\\b(?:${HOMES}|where) (?:that |where |which )?(?:${WHO}|(?:i|we|they)'ve|(?:he|she)'s) (?:have |has )?(?:had|was|were|${LIVED})\\b`,
    "i",
  ),
  new RegExp(`\\b${WHO} (?:had|was|were|used|went)\\b.{0,30}\\bbefore\\b`, "i"),
  new RegExp(
    `\\b(?:where|who|${WHO}|${LIFE}) (?:also |once )?used to (?:live|work|be|drive|own|have|study|go|stay)\\b`,
    "i",
  ),
  new RegExp(`${OF_HIS} (?:life before|past\\W*$|${HOMES} (?:was|were|used to be)\\b)`, "i"),
  /\baddresses\b.{0,20}\blast\b.{0,12}\byears\b/i,
];

const ERRAND =
  "(?! (?:just |already |also |really )?(?:(?:lock|send|sent|ask|say|said|tell|mention|suppos|talk|forget|clos|writ|wrote|sav|order|repl|answer|remind|put|turn|mut|miss|finish|decid|start|about|doing|done|discuss|too|win|working on|able)|(?:leave|pay|take|get|have|change) (?:the|any|my|on|a)\\b))";
const PERSONS_PAST: readonly RegExp[] = [
  // "Where did I live", "was I living", "had we met", "where'd we live back then".
  new RegExp(`(?:\\b(?:did|was|were|had)(?:n'?t)?|'d) ${WHO}\\b${ERRAND}(?!\\W*$)`, "i"),
  new RegExp(`\\b${WHO} (?:was|were) (?:living|working|staying|studying|based)\\b(?! on)`, "i"),
  new RegExp(
    `\\b(?:did|was|were|had)(?:n'?t)? (?!(?:it|this|that|there|you|the|${WHO})\\b)(?:[^ ]+ ){1,3}(?:used? to |ever )?(?:live|living|reside|grow up|study|born|work|working|use|using|drive|have|go|stay)\\b`,
    "i",
  ),
  // "What was my zip code in Mexico", "did my address change?"
  new RegExp(
    `\\b(?:was|were)(?:n'?t)? ${OWN} (?!(?:heart|day|sleep|flight|night|train)\\b)[a-z]`,
    "i",
  ),
  new RegExp(`\\b(?:has|did) ${OWN} (?:home )?(?:address|home) .{0,20}\\b(?:change|be)`, "i"),
  new RegExp(`\\b(?:was|were)(?:n'?t)? [^ ]+ ${OWN} (?:[a-z]+ )?${HOMES}\\b|\\bwas home\\b`, "i"),
  // "Have I ever lived in Oslo?", "I lived in which city?", "do I still live there?"
  new RegExp(
    `\\b(?:i|we|he|she|they|captain|'ve|have|has) (?:ever |once |always |previously |already |all )*(?:${LIVED}|been (?:living|working|in))\\b(?! (?:the|this|that|it)\\b)`,
    "i",
  ),
  /\bused? to be\b|\bstill (?:live|living|in)\b|\bsince when (?:do|does|am|is)\b|\boriginally\b|\bmoved?\b.{0,40}\bfrom where\b/i,
  // "What did the workstation run before Arch?", "And the job before Globex?"
  new RegExp(
    `\\b(?:did|was|were|had|came|treated)\\b.{0,60} (?:before${NO_TIME}|previously|formerly)\\b`,
    "i",
  ),
  new RegExp(
    `^\\W*(?:(?:and|or|what about|how about) )?(?:(?:the|last|${OWN}) )?(?!and\\b|or\\b)[a-z]+ before${NO_DAY} `,
    "i",
  ),
  /\b(?:replace|switch|leave|give up|trade in)\b.{0,40} (?:from|with|for)\b/i,
];

/** Said of today's errands, not of how he used to live. */
const NOT_A_LIFE = new RegExp(
  `\\b(?:${THINGS}|today|tonight|this morning|last run|(?:did|were|have|asks?) you|at the door)\\b`,
  "i",
);

const TIME_AFTER =
  /^(?:the )?(?:mon|tues|wednes|thurs|fri|satur|sun)day$|^(?:january|february|march|april|may|june|july|august|september|october|november|december|christmas|easter|new year.*)$/i;
/** Nothing but a word for the time before: "Before that?", "And the one before?", "Earlier?" */
const ONLY_BEFORE =
  /^\W*(?:(?:ok(?:ay)?|so|well|and|or|but)\W+)*(?:(?:what|how) about |(?:what|where|who|when) (?:was|were) (?:it|that) |(?:what|where|who) )?(?:the (?:\w+ )?)?(?:before(?: (?:that|then|this|it))?|earlier|previously|formerly|prior(?: to (?:that|this|it))?)\W*$/i;
/** "And before Berlin?": what stands after "before" tells the rest. */
const JUST_BEFORE =
  /^\W*(?:(?:ok(?:ay)?|so|well)\W+)?(?:and|or|but|what about|how about|where|what|who),? before ([^?!,;]+?)\W*$/i;

function asksOn(sentence: string): boolean {
  if (ONLY_BEFORE.test(sentence)) return true;
  const what = JUST_BEFORE.exec(sentence)?.[1];
  if (what === undefined)
    return /\b(?:and|or|what|who|where) before (?:that|then|this)\s*\?/i.test(sentence);
  // "And before Berlin?", but neither "And before lunch?" nor "And before Monday?".
  return (
    placeKinds(what).length > 0 ||
    (/^[A-Z][^ ]*(?: [A-Z\d][^ ]*)*$/.test(what) && !TIME_AFTER.test(what))
  );
}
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
  if (!SPEAKS_OF_TIME.test(sentence)) return false;
  if (asksOn(sentence)) return true;
  if (PART_OF_A_PAST.some((pattern) => pattern.test(sentence))) return true;
  return (
    ASKS.test(sentence) &&
    !NOT_A_LIFE.test(sentence) &&
    PERSONS_PAST.some((pattern) => pattern.test(sentence))
  );
}

const NAMES_A_PAST =
  /\b(?:before|previous(?:ly)?|former(?:ly)?|used\s+to|earlier|prior|(?<!how\s)old|ex|past|original(?:ly)?|histor(?:y|ical)|timeline|lived|was|were|moved?\s+from|back\s+in|(?:19|20)\d\d)\b|以前|昔|かつて|前[にのは]|旧|之前|过去|曾经/i;

/**
 * True when a phrase she searches her notes with is about what was: "Captain previous city". It
 * is no request that only holds such a word, so one is enough.
 */
export function namesPast(phrase: string): boolean {
  return NAMES_A_PAST.test(phrase);
}

/** The sentences of a message, without unbroken runs no one asks with. */
const sentencesOf = (query: string): string[] =>
  query
    .replace(/[^\s\u3000-\u9fff]{60,}/g, " ")
    .replace(/’/g, "'")
    .split(/(?<=[.!?。？！])\s*|\n+/)
    .map((sentence) => sentence.replace(/\s+/g, " ").trim())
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

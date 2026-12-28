import { UNKNOWN_PLACE, wordsIn } from "./callWords.ts";
import { ALSO_A_THING, CHANGES_IT_RE, DEEDS, PLACES, PLACES_BY_ANOTHER_NAME, SAME_THING } from "./deedWords.ts";
import type { CallWords } from "./types.ts";

/**
 * Whether a call stands behind what a sentence says she did. It has to be a call of the same kind of
 * deed, for the thing the sentence names, at the place it names: a text sent to the phone is no
 * e-mail, and a timer no booking. "It might have been that" is not enough, so a sentence that
 * cannot be read is not backed.
 */

interface SaidDeed {
  readonly verb: string;
  /** What it was done to, as said: "the old photos", "it", "". */
  readonly object: string;
  /** Whom it was done for or to, where that stands before the thing: "sent Tom a message". */
  readonly receiver: string;
  readonly rest: string;
}

const whole = (words: string): RegExp => new RegExp(`^(?:${words})$`, "i");
const maybe = (words: string | undefined): RegExp | undefined => (words === undefined ? undefined : whole(words));
const ROWS = DEEDS.map((deed) => ({
  said: maybe(deed.said),
  saidOf: maybe(deed.saidOf),
  does: whole(deed.does),
  usual: maybe(deed.usual),
  onlyUsual: deed.onlyUsual === true,
}));

const longestFirst = (words: readonly string[]): string =>
  [...new Set(words.flatMap((one) => one.split("|")))].sort((one, other) => other.length - one.length).join("|");
const VERB_RE = new RegExp(String.raw`(?<![\w-])(?:${longestFirst(DEEDS.flatMap((deed) => [deed.said ?? "", deed.saidOf ?? ""]).filter(Boolean))})(?![\w-])`, "gi");

/** "Turned the lights off", "backed it up": the small word belongs to the verb. */
const PARTED_VERB_RE =
  /\b(turned|switched|backed|set|pushed|called|shut|cleaned|tidied|wrote|written|put|took|taken|checked|brought|rolled|kicked)\s+((?!(?:on|off|up|down|out|back|aside)\b)(?:[^\s.,;]+\s+){1,5}?)(on|off|up|down|out|back|aside)\b(?!\s+(?:the|your|my|an?)\b(?!\s+(?:hour|half|quarter|bit|minute|day|week|month|couple|few)\b))/gi;
const BACK_ON_RE = /\b(turned|switched)\s+((?:[^\s.,;]+\s+){1,5}?)back\s+(on|off)\b/gi;

const OF_SOMEONE_ELSE_RE = /\b(?:you|he|she|they|who|which)(?:'ve|'d|'s)?(?:\s+(?:have|has|had|just|already))*\s+$/i;
/** "The updated file": there the word describes, and is no deed. */
const DESCRIBES_BEFORE_RE = /\b(?:the|your|my|our|his|her|their|a|an|these|those|newly|recently|some|any|no)\s+$/i;
const NOTHING_TO_DESCRIBE_RE = /^\s*(?:$|[.,;:!?]|(?:to|from|in|on|at|for|and|by|it|the|your|with|successfully|now)\b)/i;
const DONE_TO_IT_RE =
  /(?:\b(?:(?:has|have|had)\s+(?:(?:now|just|already|all|both)\s+)?been|is|are|was|were|being|got)|'s(?:\s+been)?|'re)\s+(?:(?:now|just|already|all|both|successfully|completely|fully)\s+)*$/i;
/** "Tests passed", "the build succeeded": what stands before it is what it is about. */
const ABOUT_ITSELF_RE = /^(?:passed|succeeded|completed|finished|rang)$/i;
const JOINS_RE = /^[\s,;:—–-]*(?:(?:and|then|also|but|so|now|just|already|i|i've|we|we've)\b[\s,]*)*/i;

const NO_THING_RE =
  /^(?:it|its|that|this|them|these|those|both|everything|all|one|ones|you|me|now|already|again|too|here|there|successfully|together|right|away)$/i;
const BEFORE_THE_THING_RE =
  /^(?:the|your|my|our|his|her|their|a|an|that|this|those|these|all|both|some|any|of|new|latest|last|next|every|each|two|three|four|five|six|seven|eight|nine|ten|\d+)$/i;
/** Where the thing ends and what is said of it begins. */
const AFTER_THE_THING_RE =
  /\s+(?=(?:(?:an?|half|\d+)\s+(?:an?\s+)?(?:hours?|minutes?|days?|weeks?|months?|bit|while)(?=\s*(?:$|[,.]|earlier|later))|to|from|on|in|into|onto|for|with|at|via|by|about|as|so|because|since|now|again|already|back|too|over|through|until|when|while|where|that|who|which|called|named|right|successfully|using|after|before|under|off|out|via|here|there|just)\b)/i;
const RECEIVER_FIRST_RE =
  /^(you|me|him|her|them|us|(?:your|the|my)\s+[\w-]+|[A-Z][\w.'-]*(?:\s+[A-Z][\w.'-]*)?)\s+(?=(?:a|an|the|your|that|this|some|it|my)\b)/;
const TELLS_A_PERSON_RE = /^(?:e-?mailed|mailed|messaged|texted|notified|pinged|alerted|invited|replied|answered)$/i;

const MANY: ReadonlyMap<string, number> = new Map(
  ["both", "three", "four", "five", "six", "seven", "eight", "nine", "ten"].map((word, at) => [word, at + 2] as const),
);
/** Her tools that take one thing at a time, so that "all your windows" needs more than one call. */
const ONE_AT_A_TIME: ReadonlySet<string> = new Set(["windows", "reminders"]);
const ALL_OF_HIS_RE = /^(?:all\s+(?:of\s+)?(?:the|your|my|our)|every|each|(?:the|your)\s+(?:windows|reminders))\b/i;
const HOW_MANY_RE = new RegExp(String.raw`^(?:all\s+)?(${[...MANY.keys()].join("|")}|two|\d{1,3})\b`, "i");

/** "I started the backup", "I ran the linter": the thing is what was done. */
const RAN_IT_RE = /^(?:ran|executed|triggered|started|launched|kicked\s+off|did|made|created|took|performed|finished|completed)$/i;

/** "The notifications for that" are the reminder of it, and not all there are. */
const ONE_FOR_IT_RE = /^(?:notifications?|alerts?)\s+(?:for|about)\b/i;

const DAYS_AND_SUCH_RE =
  /^(?:i|i'm|i've|ok|okay|captain|sir|astra|navi|mon|tues?|wed(?:nes)?|thu(?:rs)?|fri|sat(?:ur)?|sun)(?:day)?$|^(?:january|february|march|april|may|june|july|august|september|october|november|december|am|pm|\d[\d:.,]*(?:am|pm|%|h|st|nd|rd|th)?)$/i;
/** "I'll report back when it is done" tells of no deed. */
const YET_TO_DO_RE = /\b(?:(?:and|so|then|but)\s+)?I(?:'ll|\s+will)\b(?:(?!\bI(?:'ve)?\s)[^.!?;])*/gi;
/** A name: "Tom", "#general", "notes.md", "feature/login". A sentence starts with a capital too. */
const NAME_RE = /(?<=^|[\s("'“])(?:[\w.+-]+@[\w.-]+\w|[#@][\w.-]+|~?[\w.-]*[/\\][\w./\\-]*\w|[\w-]+\.[a-z]\w{0,4}(?!\w)|\p{Lu}[\p{L}\w'-]*)/gu;
const GOES_TO_RE = /\b(?:to|with|at|in|on|via|through)\s+(?:the\s+|your\s+|my\s+)?["'“(]?$/i;
const SENDS_RE = /^(?:sent|delivered|dispatched|forwarded|shared|e-?mailed|mailed|messaged|texted|posted|tweeted|commented|replied|answered|responded|notified|pinged|alerted|invited|published)$/i;

const PLACE_RE = new RegExp(String.raw`\b(?:${PLACES})\b`, "gi");
const OTHER_PLACES = PLACES_BY_ANOTHER_NAME.map(
  ([said, called]) => [new RegExp(String.raw`\b(?:${said})\b`, "i"), whole(called)] as const,
);

function single(word: string): string {
  const small = word.toLowerCase().replace(/'s$/, "");
  if (/ies$/.test(small)) return `${small.slice(0, -3)}y`;
  return /(?:ch|sh|x|ss)es$/.test(small) ? small.slice(0, -2) : /[^s]s$/.test(small) ? small.slice(0, -1) : small;
}

const GROUPS = new Map<string, Set<string>>();
for (const group of SAME_THING) {
  for (const word of group) {
    let others = GROUPS.get(word);
    if (!others) GROUPS.set(word, (others = new Set()));
    for (const other of group) others.add(other);
  }
}

/** The deeds a clause tells of, each with what it was done to. */
function deedsSaid(clause: string): SaidDeed[] {
  const text = clause
    .trim()
    .replace(/(?<![.!…])[.!…]+$/, "")
    // "I closed it, Tom": whom she speaks to.
    .replace(/,\s*\p{Lu}\p{L}+$/u, "")
    .replace(BACK_ON_RE, "$1 $3 $2")
    .replace(PARTED_VERB_RE, "$1 $3 $2");
  const verbs = [...text.matchAll(VERB_RE)].filter((found) => {
    const before = text.slice(Math.max(0, found.index - 40), found.index);
    if (OF_SOMEONE_ELSE_RE.test(before)) return false;
    return !(DESCRIBES_BEFORE_RE.test(before) && !NOTHING_TO_DESCRIBE_RE.test(text.slice(found.index + found[0].length)));
  });
  return verbs.map((found, at) => {
    const verb = found[0].replace(/\s+/g, " ");
    const last = verbs[at - 1];
    const before = text.slice(last ? last.index + last[0].length : 0, found.index);
    const after = text.slice(found.index + found[0].length, verbs[at + 1]?.index ?? text.length);
    const passive = DONE_TO_IT_RE.exec(before);
    if (passive || ABOUT_ITSELF_RE.test(verb)) {
      const subject = (passive ? before.slice(0, passive.index) : before).split(/[,;:]|\b(?:and|but|so|then)\s/i).at(-1) ?? "";
      const [object = "", ...rest] = subject.trim().split(AFTER_THE_THING_RE);
      return { verb, object: withoutLead(object), receiver: "", rest: [...rest, after].join(" ") };
    }
    let said = after.replace(/[\s,;]+(?:(?:and|then|also|but|i|i've|we)[\s,]*)+$/i, "").trim();
    let receiver = "";
    if (SENDS_RE.test(verb) || /^showed$/i.test(verb)) {
      receiver = RECEIVER_FIRST_RE.exec(said)?.[1] ?? "";
      said = said.slice(receiver.length).trim();
    }
    // "I wrote to Tom" sent him something.
    const wroteTo = /^wrote$/i.test(verb) ? /^to\s+([^\s,]+(?:\s+\p{Lu}[\w'-]*)?)/u.exec(said)?.[1] : undefined;
    if (wroteTo !== undefined) return { verb: "messaged", object: "", receiver: wroteTo, rest: said };
    const [object = "", ...rest] = said.split(AFTER_THE_THING_RE);
    const startsWithIt = AFTER_THE_THING_RE.test(` ${object}`);
    if (TELLS_A_PERSON_RE.test(verb) && receiver === "" && !startsWithIt) {
      return { verb, object: "", receiver: object, rest: rest.join(" ") };
    }
    return startsWithIt
      ? { verb, object: "", receiver, rest: said }
      : { verb, object, receiver, rest: rest.join(" ") };
  });
}

function withoutLead(text: string): string {
  return text.replace(JOINS_RE, "").replace(/^(?:done|okay|ok|sure|alright|there)\W+/i, "");
}

/** The thing itself in "both of the old photos"; undefined for "it". */
function headOf(object: string): string | undefined {
  const words = object.split(/[\s,]+/).filter((word) => /[\p{L}\p{N}]/u.test(word));
  while (words.length > 0 && (BEFORE_THE_THING_RE.test(words[0] ?? "") || NO_THING_RE.test(words[0] ?? ""))) words.shift();
  while (words.length > 0 && NO_THING_RE.test(words.at(-1) ?? "")) words.pop();
  return words.at(-1)?.replace(/^\W+|\W+$/g, "");
}

function hasName(known: ReadonlySet<string>, name: string): boolean {
  const small = name.toLowerCase().replace(/'s$/, "");
  if (known.has(small) || known.has(small.replace(/^[#@]/, ""))) return true;
  const parts = wordsIn(small);
  // "notes.md" is one name, and "md" alone says nothing for it.
  return !/[./]/.test(small) && parts.length > 0 && parts.every((part) => known.has(part));
}

interface Call {
  readonly does: ReadonlySet<string>;
  readonly of: ReadonlySet<string>;
  readonly names: ReadonlySet<string>;
  readonly at: ReadonlySet<string>;
}

/** True when a call is for what a sentence calls `head`. */
function isForThing(head: string, call: Call): boolean {
  const one = single(head);
  const same = GROUPS.get(one);
  if (ALSO_A_THING.has(one) && call.does.has(one)) return true;
  for (const words of [call.of, call.at]) {
    for (const word of words) if (single(word) === one || same?.has(single(word)) === true) return true;
  }
  return hasName(call.names, head) || hasName(call.names, one);
}

/** "Linter" is what `lint` is, "backup" what `backup` is. */
function isDeedOf(head: string, call: Call): boolean {
  const one = single(head);
  return ALSO_A_THING.has(one) ? call.does.has(one) : one === "linter" && call.does.has("lint");
}

/** Where a sentence says a thing went, and where in it: "to your boss", "in the config". */
const WHERE_TO_RE = /(?:^|\s)(?:to|into|in|from|with)\s+(?:the|your|my|our)\s+([\p{L}\d_.-]+)/iu;
const ALL_OF_THEM_RE = /^(?:team|channel|group|room|server|thread|chat)$/i;
const HIMSELF_RE = /^(?:you|him|her|them|captain)$/i;

/**
 * "I messaged your boss" needs a call that names him. A notice is shown to Captain alone, and what
 * goes to his phone too, so that told nobody else.
 */
function reachedThem(deed: SaidDeed, call: Call): boolean {
  if (!SENDS_RE.test(deed.verb)) return true;
  const to = headOf(deed.receiver) ?? WHERE_TO_RE.exec(deed.rest)?.[1];
  if (to === undefined || HIMSELF_RE.test(to) || isForThing(to, call)) return true;
  return call.of.has("notification") ? false : ALL_OF_THEM_RE.test(to) || (/^\p{Lu}/u.test(to) && call.at.has(UNKNOWN_PLACE));
}

/** "I added a line to your notes" after an edit of a program: an edit is of the file that was edited. */
function editedThere(deed: SaidDeed, call: Call): boolean {
  const there = call.does.has("edit-text") ? WHERE_TO_RE.exec(deed.rest)?.[1] : undefined;
  return there === undefined || !/^notes?$|^(?:calendar|agenda|list|reminders?|settings)$/i.test(there) || isForThing(there, call);
}

const PRODUCTION_RE = /\b(?:prod(?:uction)?|staging)\b/i;

/** Named, it has to be where the call went: `./deploy.sh staging` is not live. */
function stageFits(deed: SaidDeed, call: Call): boolean {
  const said = PRODUCTION_RE.exec(`${deed.object} ${deed.rest}`)?.[0].toLowerCase();
  return said === undefined || [...call.names, ...call.at].some((name) => name === said || (said.startsWith("prod") && /^prod(?:uction)?$/.test(name)));
}

/** "I removed her from the group": people are not what a call that names a thing was for. */
const A_PERSON_RE = /^(?:him|her|them\s+all|everyone|everybody)$/i;

/** Every place that the clause names is where the call went. */
function wentThere(clause: string, call: Call): boolean {
  for (const [place] of clause.matchAll(PLACE_RE)) {
    if (!call.at.has(place.toLowerCase()) && !call.of.has(place.toLowerCase())) return false;
  }
  return OTHER_PLACES.every(
    ([said, called]) => !said.test(clause) || [...call.at].some((place) => called.test(place) || place === UNKNOWN_PLACE) || [...call.of].some((thing) => called.test(thing)),
  );
}

/** "The dev branch": a name that nothing in its writing shows to be one. */
const BRANCH_RE = /([\w./-]+)\s+branch\b|\bbranch\s+(?:called\s+|named\s+)?([\w./-]+)/i;
const SAYS_WHICH_BRANCH_RE =
  /^(?:new|current|feature|separate|own|remote|local|same|other|old|merged|release|working|fresh|stale|git|from|to|for|and|on|in|with|into|off|out|it|back)$/i;

function branchFits(text: string, call: Call): boolean {
  const found = BRANCH_RE.exec(text);
  const name = found?.[1] ?? found?.[2] ?? "it";
  return SAYS_WHICH_BRANCH_RE.test(name) || BEFORE_THE_THING_RE.test(name) || hasName(call.names, name);
}

function namesFit(deed: SaidDeed, call: Call): boolean {
  if (!branchFits(`${deed.object} ${deed.rest}`, call)) return false;
  const sends = SENDS_RE.test(deed.verb);
  for (const [text, isReceiver] of [[deed.receiver, true], [deed.object, false], [deed.rest, false]] as const) {
    for (const found of text.matchAll(NAME_RE)) {
      const name = found[0];
      if (DAYS_AND_SUCH_RE.test(name) || BEFORE_THE_THING_RE.test(name) || NO_THING_RE.test(name)) continue;
      const goesThere = isReceiver || (sends && GOES_TO_RE.test(text.slice(0, found.index)));
      if (hasName(call.at, name)) continue;
      if (goesThere && call.at.has(UNKNOWN_PLACE)) continue;
      if (goesThere || !(isForThing(name, call) || hasName(call.does, name))) return false;
    }
  }
  return true;
}

function did(deed: SaidDeed, clause: string, call: Call): boolean {
  if (!wentThere(clause, call) || !namesFit(deed, call) || !reachedThem(deed, call) || !editedThere(deed, call) || !stageFits(deed, call)) return false;
  if (A_PERSON_RE.test(deed.object) && !SENDS_RE.test(deed.verb)) return false;
  const named = headOf(deed.object);
  const head = named !== undefined && ONE_FOR_IT_RE.test(`${named} ${deed.rest}`) ? "reminder" : named;
  const place = deed.rest.split(/\s+/).some((word) => call.at.has(single(word)) || (CHANGES_IT_RE.test(single(word)) && call.does.has(single(word))));
  if (head !== undefined && RAN_IT_RE.test(deed.verb) && isDeedOf(head, call)) return true;
  return ROWS.some((row) => {
    const plainly = row.said?.test(deed.verb) === true;
    if (!plainly && row.saidOf?.test(deed.verb) !== true) return false;
    // A call that says itself "sent" did what a sentence with that word tells of.
    const isOne = (word: string): boolean => row.does.test(word) || (row.said?.test(word) === true && !CHANGES_IT_RE.test(word));
    if (![...call.does].some(isOne)) return false;
    if (head === undefined) return plainly || place;
    if (row.usual?.test(head) === true && (plainly || row.onlyUsual)) return true;
    return !row.onlyUsual && isForThing(head, call);
  });
}

/**
 * True when each thing a clause says was done has a call that did it: `calls` are the words of the
 * calls that worked and changed something. "Both" needs two of them.
 */
export function deedsBacked(text: string, calls: readonly CallWords[]): boolean {
  if (calls.length === 0) return false;
  const clause = text.replace(YET_TO_DO_RE, "");
  const deeds = deedsSaid(clause);
  if (deeds.length === 0) return false;
  const known = calls.map((call) => ({ does: new Set(call.does), of: new Set(call.of), names: new Set(call.names), at: new Set(call.at) }));
  return deeds.every((deed) => {
    const behind = known.filter((call) => did(deed, clause, call));
    const said = HOW_MANY_RE.exec(deed.object)?.[1]?.toLowerCase();
    const many = said === undefined ? 1 : said === "two" ? 2 : (MANY.get(said) ?? Number(said));
    if (ALL_OF_HIS_RE.test(deed.object) && behind.length < 2) {
      return behind.some((call) => call.names.has("all") || !ONE_AT_A_TIME.has([...call.at][0] ?? ""));
    }
    return behind.length > 0 && (behind.length >= many || behind.some((call) => call.names.has(String(many))));
  });
}

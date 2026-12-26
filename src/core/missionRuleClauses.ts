/**
 * Reads whether a phrase in a mission goal is a rule for the work or a word about the thing
 * being worked on (`src/core/missionRuleClauses.ts`).
 *
 * "Use offline-only mode" says how to work; "Fix the offline-only toggle" names a feature. "Make
 * no changes" is an instruction; "when no changes are pending" describes a state. The phrase is
 * the same in both, so it is read from its own clause: what governs it (the verb and the word
 * before it), and what follows it. A "mention" sets no rule and raises no question, so it needs a
 * sign that the phrase belongs to the product. A clause that fits neither reading is "unclear",
 * which the mission turns into a question to the owner, never into a silent yes or a silent ban.
 *
 * Leaf module: no imports. English only; a clause written in Chinese, Japanese or Korean around
 * one of these phrases is "unclear".
 */

export type PhraseReading = "rule" | "mention" | "unclear";

/** What a write ban covers, read from the words of its object ("the public API", "anything"). */
export type WriteScope = "all" | "earlier_files" | "outcome" | "unclear";

interface NoChangesReading {
  readonly reading: PhraseReading;
  /** What must not change, as written ("to config.json"). Empty when nothing is named. */
  readonly object: string;
}

const words = (list: string): ReadonlySet<string> => new Set(list.split(/\s+/).filter(Boolean));

/** Open a clause that hangs on another one; what that means for the phrase is `frameOf`'s to say. */
const SUBORDINATORS = words(
  "if when whenever where that which who whose whom because unless until till whether how once after before since although though why what",
);
/** Give the reason for the instruction next to them: "since no changes are allowed, just explain". */
const REASONS = words("because since although though");
/** Say more about a thing just named: "a run that ...", "a review where ...". */
const RELATIVES = words("that which where who whose whom");
/** Ask about something; "in read-only mode" after it can belong to the question or to the asking. */
const QUESTIONS = words("why what how which");
/** Before "that ...": what follows is what the owner wants or has decided. */
const ORDERS_THAT = words(
  "sure ensure so want need insist careful important essential critical crucial vital imperative necessary mandatory required note remember mind " +
    "request ask require demand prefer expect aware rule rules condition constraint requirement provided understood agreed confirm like",
);
/** What a rule is called when it is named as one: "the rule is no changes". */
const RULE_NOUNS = words("rule rules constraint constraints requirement requirements condition conditions policy limit limits restriction restrictions instruction instructions");
/** First person, before "no changes": "I'm asking for ...". */
const REQUESTS = words("ask asking request requesting demand demanding insist insisting want wanting need needing");
/** Open a clause that stands on its own. */
const CONNECTORS = words("and or but so while then nor plus : ( ) ,");

const DETERMINERS = words("a an the this that these those my our your its their any some all every each no");
const ARTICLES = words("a an the my our your its");
/** Say how strongly, or are only polite; they never change who does what. */
const FILLERS = words(
  "please kindly just also always only strictly fully completely entirely totally purely absolutely simply really still " +
    "now yet today first finally again instead throughout then actually literally at least most possible very ok okay here strict full total " +
    "proper true thanks",
);
/** Words before the verb of an instruction: "please make sure you ...", "I want you to ...". */
const OPENERS = words("you we i let's lets must should shall will can may need want try remember ensure to sure be careful astra i'd like would could");

/** Point at something said or seen; "all" and "each" count it. */
const POINTERS = words("this that these those");
const QUANTIFIERS = words("all any some each");
const INDEFINITE = words("a an any some no each every");
const SPEAKERS = words("i we you");
const AND_OR = words("and or");
const OR_NOR = words("or nor");
const ONLY = words("only just simply");
const MANNER = words("how way");
const MAKE = words("make making");
const TURN = words("turn turning switch switching");
const SWITCHED_ON = words("on enabled active");

const TASK_THINGS = words(
  "it this that them these those everything anything yourself things thing whole entire task tasks mission session run work rest job pass both self " +
    "time step steps phase turn day week afternoon morning evening duration hour now",
);
/** What a coding mission works on. Doing something to these "in offline-only mode" says how to do it. */
const WORK_THINGS = words(
  "test tests suite suites unit integration e2e build builds compile repo repository project code codebase workspace docs documentation readme " +
    "changelog file files folder directory lint linter types typecheck typechecks script scripts todo todos failing broken flaky ci pipeline module " +
    "modules function functions class classes package packages spec specs dependencies source sources tree branch pr diff commit commits config " +
    "configuration report notes note log logs summary answer plan list overview " +
    "refactor refactoring cleanup rewrite migration",
);
/** "Fix the crash in offline-only mode": the mode is where the fault shows, not how to work. */
const FAULTS = words(
  "bug bugs crash crashes error errors issue issues problem problems glitch glitches leak leaks failure failures regression regressions exception " +
    "exceptions hang hangs freeze freezes typo typos flicker warning warnings race deadlock lag slowdown fault faults defect defects stutter mismatch",
);

const STATE_VERBS = words(
  "use using switch switching stay staying remain remaining keep keeping work working operate operating run running go going act acting enter entering " +
    "enforce enforcing respect respecting honour honor follow following obey obeying stick sticking put turn proceed continue continuing do doing " +
    "perform performing conduct conducting carry carrying start starting begin beginning treat treating assume assuming consider execute executing",
);
/** Can switch a feature on for its users just as well as set a rule for this mission. */
const EITHER_VERBS = words("enable activate set select choose pick apply require");
const NEGATIONS = words("don't dont never not without avoid avoiding");
/** With an object, "leave" says how to keep it: "leave the repo read-only". */
const LEAVE_VERBS = words("leave leaving exit exiting quit quitting disable disabling stop stopping end ending");
/** Doing one of these is the job itself, so whatever it acts on is part of the product. */
const READ_VERBS = words(
  "audit auditing review reviewing inspect inspecting analyse analyze analysing analyzing scan scanning explore investigate read reading look looking " +
    "examine study summarise summarize summarizing walk go tell list browse search trace map open report give find finding figure diagnose diagnosing " +
    "assess compare comparing identify determine clarify understand learn",
);
const CHECK_VERBS = words(
  "verify verifying check checking validate validating confirm confirming test testing try reproduce debug debugging demo measure profile benchmark simulate simulating",
);
const SHOW_VERBS = words(
  "let letting show showing display displaying hide hiding render rendering print printing return returning announce mention label allow allowing skip skipping " +
    "disable enable handle handling detect detecting expect report log",
);
const BUILD_VERBS = words(
  "add adding implement implementing create creating build building support supporting introduce introducing design designing document documenting " +
    "describe describing explain explaining expose exposing toggle toggling wire wiring ship shipping release releasing publish publishing mock mocking " +
    "write writing make making mark marking mount mounting declare declaring rename renaming name remove removing delete deleting drop translate",
);
const JOB_VERBS = words(
  "fix fixing repair repairing update updating improve improving refactor refactoring clean cleaning polish redesign rework restore finish complete " +
    "completing extend port move moving extract style deploy package bundle sign install installing launch merge merging rebase edit editing change " +
    "changing format reformat sort split replace append insert generate convert migrate upgrade bump investigate lint typecheck compile save send push " +
    "commit get bring solve resolve address tidy optimise optimize speed debug",
);
/** "Make the field read-only": the phrase says what the thing becomes. */
const BECOME_VERBS = words("make making mark marking mount mounting declare declaring render rendering set turn leave show open");

const MANNER_PREPS = words("in into under with using as on via by to within inside");
const TOPIC_PREPS = words("for about of from around regarding against between over like");
const PREPOSITIONS = new Set([...MANNER_PREPS, ...TOPIC_PREPS, "during", "across", "without", "at", "through"]);

const BE = words("is are am be being was were been isn't aren't wasn't weren't it's that's we're you're i'm they're");
const PAST = words("was were wasn't weren't had have has hasn't haven't");
const DEONTIC = words("must should shall may might can could cannot can't mustn't shouldn't");
/** Begin what is said about the phrase: "offline-only mode is broken", "no changes were lost". */
const PREDICATES = new Set([
  ...BE,
  ...PAST,
  ...DEONTIC,
  ...words(
    "will would won't wouldn't does do did doesn't don't didn't get gets got go goes needs need works worked working fails failed failing breaks broke " +
      "crashes crashed shows showed loses lost hangs stopped stops causes makes exists exist remains remain happen happens occur occurs appears appear " +
      "looks feels takes means intact functional compatible broken missing wrong slow unavailable stuck",
  ),
]);

/** "Offline-only mode is required" may be said of this job as well as of the product. */
const IN_FORCE = words("required mandatory used enforced respected");

const MODE_NOUNS = words(
  "mode modes state behaviour behavior basis manner way environment constraint restriction rule rules policy setup condition conditions approach " +
    "profile operation operations work working execution access command commands tool tools action actions step steps query queries",
);
const LOOK_NOUNS = words(
  "audit inspection analysis review summary scan exploration look investigation research survey triage diagnosis walkthrough overview assessment " +
    "evaluation sweep probe checks lookup hunt comparison tour",
);
const SESSION_NOUNS = new Set([...LOOK_NOUNS, ...words("session run pass mission task job check cleanup refactoring")]);
/** Name work only after another noun: "a docs update". On their own they are the next instruction. */
const WORK_AFTER_NOUN = words("update fix refactor rewrite migration upgrade");
/** The act and what comes out of it have one name: "do an offline-only build", "ship the offline-only build". */
const ACT_OR_RESULT = words("build test");
/** A control can be a feature of the product, or be switched on for this work. */
const FLAG_NOUNS = words("flag option setting settings switch toggle");
const PRODUCT_NOUNS = words(
  "view viewer views banner banners indicator indicators ui panel screen screens fallback handling handler feature features path flow flows button " +
    "buttons label labels icon badge message messages page pages tab tabs menu dialog dialogs popup toast notice hint text string strings installer " +
    "release releases app apps version versions library component components widget logic support test tests field fields property properties attribute " +
    "attributes input inputs column columns table tables role roles user users account accounts permission permissions endpoint endpoints api preview " +
    "file files filesystem volume variable variables store replica database cache error errors warning warnings bug crash case cases scenario scenarios " +
    "simulation checkbox form parser helper hook guard editor player map copy docs documentation guide default package packages branch build builds " +
    "bundle binary code data site website game service server client theme plugin script scripts function method class module token key connection " +
    "transaction mount object list instructions tutorial section article post entry log logs history",
);

/** "No changes are made" and the like: the clause orders it, whatever its grammar. */
const DONE = words(
  "made allowed permitted performed applied introduced done written tolerated accepted whatsoever used wanted happening",
);
/** After "are" they order it; "no changes are made" tells what happens as easily. */
const ALLOWED = words("allowed permitted tolerated accepted wanted");
/** Tell what became of changes, or whether there are any. */
const TOLD = words(
  "lost losing dropped discarded overwritten erased wiped reverted undone missing forgotten skipped ignored pending detected found left " +
    "remaining saved unsaved available present queued waiting outstanding seen shown recorded reported returned planned",
);
/** "No changes needed" may say that none are wanted, or only that none are called for. */
const CALLED_FOR = words("needed required necessary expected");
const CHANGE_VERBS_AFTER_TO = words(
  "commit save push apply show display report merge sync synchronise synchronize stage publish undo redo submit review deploy write make upload download " +
    "send discard revert list see preview export import flush persist keep",
);
const MAKE_VERBS = words(
  "make making do doing perform performing apply applying introduce introducing write accept allow permit tolerate want use using assume assuming require with",
);
const TELLS_OF_OTHERS = words(
  "makes made has have had having shows contains sees produces causes needs requires gives returns reports finds uses does did accepts allows expects " +
    "means yields leaves detects handles saying says say stating states reading titled named called",
);

/** Where the job runs, as opposed to where the product runs. */
const HERE = words("this machine computer laptop box sandbox environment container vm server host runner here it");

const CJK = /[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af]/;
const TOKEN = /[\p{L}\p{N}_$@#~][\p{L}\p{N}_$@#~'./\\-]*|\.[\p{L}\p{N}_][\p{L}\p{N}_./-]*|[:,()]/gu;

interface Token {
  readonly word: string;
  readonly start: number;
  readonly end: number;
}

/** One clause, read once for all the phrases in it. */
interface Clause {
  readonly text: string;
  readonly tokens: readonly Token[];
  /** The words of the clause that opened the sentence. */
  readonly opening: readonly string[];
}

/** A phrase and the clause around it. */
interface Site {
  /** What opens the clause: a joining word or mark, or "" at the start of the text. */
  readonly link: string;
  /** Everything before the link. */
  readonly outer: readonly string[];
  /** The word the clause starts with, politeness and all. */
  readonly first: string;
  /** The clause's words before the phrase, politeness left out. */
  readonly lead: readonly string[];
  readonly determined: boolean;
  /** "the", "this", "our": one that is there already, not one to be done. */
  readonly definite: boolean;
  /** The clause speaks to or of whoever does the job: "you", "we". */
  readonly addressed: boolean;
  /** "must", "should", "make sure" or the like stands before the phrase. */
  readonly ordered: boolean;
  readonly onlyBefore: boolean;
  readonly tail: readonly Token[];
  /** The word that ends the clause after the phrase, or "". */
  readonly tailLink: string;
  readonly afterTailLink: string;
  /** The clause that opened this comma-joined sentence, when the phrase is in a later one. */
  readonly opening: readonly string[];
}

/** "Don\u2019t" is "don't": phones and word processors write the curly one. Same length, so offsets hold. */
export function plainApostrophes(text: string): string {
  return text.replace(/(?<=\p{L})[\u2019\u02bc\u00b4`](?=\p{L})/gu, "'").replace(/\bdo'nt\b/gi, "don't");
}

const QUOTED =
  /"[^"\n]*"|`[^`\n]*`|\u201c[^\u201c\u201d\n]*\u201d|\u2018[^\u2018\u2019\n]*\u2019|(?<![\p{L}\p{N}])'[^'\n]+'(?![\p{L}\p{N}])/gu;
/** All a quote may hold to be a term used in its own sense. */
const QUOTED_TERM = /^(?:please\s+)?(?:(?:make\s+)?no\s+(?:changes|edits|writes|modifications)|(?:offline|read)[\s-]+only(?:\s+mode)?|no\s+(?:network|internet|web)(?:\s+access)?)$/i;

/**
 * Text in quotes is quoted, not said: a label, a message, a file name. A term is quoted for emphasis
 * as well ("use `offline-only` mode"), and then what governs it decides, as it does without quotes.
 * Same length, so offsets hold.
 */
function maskQuoted(text: string): string {
  const plain = plainApostrophes(text);
  const hidden = plain.replace(QUOTED, (quoted) => "\u00a4".repeat(quoted.length));
  let out = hidden;
  let clause: Clause | null = null;
  for (const m of plain.matchAll(QUOTED)) {
    const inner = m[0].slice(1, -1);
    if (!QUOTED_TERM.test(inner.trim())) continue;
    clause ??= clauseOf(hidden, "");
    if (!usesQuotedTerm(siteOf(clause, m.index, m[0].length))) continue;
    out = `${out.slice(0, m.index)} ${inner} ${out.slice(m.index + m[0].length)}`;
  }
  return out;
}

/** What the words before a colon make of what follows: "Mode: ..." sets a rule, "Add a button: ..." names a part of the product. */
function readLabel(outer: readonly string[]): PhraseReading {
  if (outer.every((w) => !/^todos?$/.test(w) && (RULE_NOUNS.has(w) || MODE_NOUNS.has(w) || FILLERS.has(w) || isWorkThing(w) || /^(?:important|note|nb|reminder|warning|caution|attention|remember)$/.test(w)))) return "rule";
  return outer.some((w) => BUILD_VERBS.has(w) || SHOW_VERBS.has(w) || PRODUCT_NOUNS.has(w) || FLAG_NOUNS.has(w)) ? "mention" : "unclear";
}

/** "Stay in `read-only`" and "rule: `no changes`" use the term; "show `no changes`" and "title: `no changes`" speak of it. */
function usesQuotedTerm(site: Site): boolean {
  const next = site.tail.find((t) => !FILLERS.has(t.word))?.word ?? "";
  // With a noun after it the term is an adjective, and the clause reads as it would without quotes.
  if (next && !PREPOSITIONS.has(next) && !PREDICATES.has(next) && !DETERMINERS.has(next)) return true;
  if (site.determined || next === "as" || PREDICATES.has(next)) return false;
  if (site.link === ":" && readLabel(site.outer) !== "rule") return false;
  return site.lead.every((w, i) =>
    isWorkThing(w) || PREPOSITIONS.has(w) || DETERMINERS.has(w) || BE.has(w) || (i === 0 && (STATE_VERBS.has(w) || LOOK_VERBS.has(w) || MAKE.has(w))),
  );
}

function tokenize(text: string, offset = 0): Token[] {
  const out: Token[] = [];
  for (const m of text.matchAll(TOKEN)) {
    let word = m[0].toLowerCase();
    while (word.length > 1 && (word.endsWith(".") || word.endsWith("'"))) word = word.slice(0, -1);
    out.push({ word, start: offset + m.index, end: offset + m.index + word.length });
  }
  return out;
}

/** Whether `word` is the verb that opens the clause: only politeness and joining words stand before it. */
export const isLeadVerb = (word: string, before: string): boolean =>
  tokenize(before).map((t) => t.word).find((w) => !FILLERS.has(w) && !OPENERS.has(w)) === word;

const isPath = (word: string): boolean => /[/\\]|\.[a-z0-9]{1,10}$|^\./.test(word);

/** Its words are read only when something in the clause asks for them: most clauses hold nothing to judge. */
function clauseOf(text: string, opening: string): Clause {
  let tokens: Token[] | undefined;
  return {
    text,
    get tokens() {
      return (tokens ??= tokenize(text));
    },
    get opening() {
      return tokenize(opening).map((t) => t.word);
    },
  };
}

/** Nothing further from a phrase than this many words governs it; a phrase repeated a thousand times costs no more each time. */
const WORDS_IN_REACH = 60;

/** The place of the first token that starts at `offset` or later. */
function tokenFrom(tokens: readonly Token[], offset: number): number {
  let low = 0;
  let high = tokens.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if ((tokens[middle]?.start ?? offset) < offset) low = middle + 1;
    else high = middle;
  }
  return low;
}

function siteOf({ tokens, opening }: Clause, index: number, length: number): Site {
  const here = tokenFrom(tokens, index);
  const before = tokens.slice(Math.max(0, here - WORDS_IN_REACH), here).map((t) => t.word);
  let at = before.length;
  while (at > 0 && !SUBORDINATORS.has(before[at - 1] ?? "") && !CONNECTORS.has(before[at - 1] ?? "")) at -= 1;
  const own = before.slice(at);
  const lead: string[] = [];
  for (let i = 0; i < own.length; i += 1) {
    const word = own[i] ?? "";
    if (MAKE.has(word) && own[i + 1] === "sure") continue;
    if (FILLERS.has(word)) continue;
    // Openers count only ahead of the verb; later "to" and "can" belong to the sentence. "I want
    // you to ..." opens one, "I want no ..." says it.
    if (lead.length === 0 && OPENERS.has(word) && !(i === own.length - 1 && /^(?:want|need|like|try|remember)$/.test(word))) continue;
    if (lead.length === 0 && ARTICLES.has(word) && i < own.length - 1) continue;
    lead.push(word);
  }
  const past = tokenFrom(tokens, index + length);
  const after = tokens.slice(past, past + WORDS_IN_REACH);
  let end = 0;
  while (end < after.length && !SUBORDINATORS.has(after[end]?.word ?? "") && !CONNECTORS.has(after[end]?.word ?? "")) end += 1;
  // "Fix this offline-only toggle" points at the toggle; "keep this offline-only" is about this.
  const following = after.slice(0, end).find((t) => !FILLERS.has(t.word))?.word ?? "";
  const nounAhead = following !== "" && !PREPOSITIONS.has(following) && !PREDICATES.has(following) && !DETERMINERS.has(following);
  const belongsAhead = (word: string): boolean => DETERMINERS.has(word) && (nounAhead || !(POINTERS.has(word) || QUANTIFIERS.has(word)));
  const determiner = lead[lead.length - 1] ?? "";
  const determined = lead.length > 0 && belongsAhead(determiner);
  if (determined) lead.pop();
  // "Fix all the read-only fields" has two; in "make this a read-only session" the first one is the object.
  while (determined && (lead.at(-1) === "no" || QUANTIFIERS.has(lead.at(-1) ?? ""))) lead.pop();
  return {
    link: before[at - 1] ?? "",
    outer: before.slice(0, Math.max(0, at - 1)),
    first: own[0] ?? "",
    lead,
    determined,
    definite: determined && !INDEFINITE.has(determiner),
    addressed: own.some((w) => /^(?:you|we)(?:'re)?$/.test(w)),
    ordered: own.some((w) => DEONTIC.has(w) || w === "ensure" || w === "sure"),
    onlyBefore: own.includes("only"),
    tail: after.slice(0, end),
    tailLink: after[end]?.word ?? "",
    afterTailLink: after[end + 1]?.word ?? "",
    opening,
  };
}

const isVerb = (w: string): boolean =>
  STATE_VERBS.has(w) || READ_VERBS.has(w) || CHECK_VERBS.has(w) || SHOW_VERBS.has(w) || BUILD_VERBS.has(w) || JOB_VERBS.has(w);

/** "Restart the server", "undo it if it fails": any other word that opens a sentence without a verb and has an object. */
const ORDERS_RE = /^(?!(?:not|such|quite|many|rather|see)\s|\w*(?:[^s]s|ly|day|ing|ed)\s)[a-z]+\s+(?:the|an?|my|our|your|it|them|me|us|this|these|those)\b/i;
/** Does something when it opens a sentence: "bold" and "Ben" do not, and "release" does not in "release is tomorrow". */
export function isOrder(clause: string): boolean {
  const said = plainApostrophes(clause);
  const [first = "", second = "", ...rest] = tokenize(said).map((t) => t.word);
  if (!/ing$/.test(first.replace("bring", "")) && (isVerb(first) || ACT_KINDS.has(first)) && !PREDICATES.has(second)) return true;
  const until = rest.findIndex((w) => SUBORDINATORS.has(w) || w === "because" || w === ",");
  return ORDERS_RE.test(said) && ![PREPOSITIONS, SUBORDINATORS, DETERMINERS, FILLERS].some((set) => set.has(first)) && !(until < 0 ? rest : rest.slice(0, until)).some((w) => PREDICATES.has(w) || FINITE.has(w) || /(?:ed|[^s]s)$/.test(w));
}

const TELLS_ABOUT = words("explain explaining describe describing");
/** Finding out or telling, which can be done "in read-only mode" whatever it is about. */
const LOOK_VERBS = new Set([
  ...READ_VERBS,
  ...TELLS_ABOUT,
  ...words("see check checking debug debugging"),
]);
/** Making or changing a part of the product, or trying it out: a clause that hangs on it tells of the product. */
const isProductVerb = (w: string): boolean =>
  !LOOK_VERBS.has(w) && !STATE_VERBS.has(w) && (BUILD_VERBS.has(w) || SHOW_VERBS.has(w) || JOB_VERBS.has(w) || CHECK_VERBS.has(w));

const PARTICLES = words("up out off down over back away");

const contentOf = (list: readonly string[]): string[] =>
  list.filter((w) => !DETERMINERS.has(w) && !FILLERS.has(w) && !PREPOSITIONS.has(w) && !PARTICLES.has(w));

const isWorkThing = (w: string): boolean => WORK_THINGS.has(w) || TASK_THINGS.has(w) || isPath(w);

/** "(so) it works ...", "the script makes ...": told of the product, not asked of whoever does the job. */
const tellsOfProduct = (clause: readonly string[]): boolean =>
  !isVerb(clause[0] ?? "") &&
  clause.slice(1).some((w) => (PREDICATES.has(w) && !BE.has(w)) || (w.endsWith("s") && !WORK_THINGS.has(w) && (isVerb(w.slice(0, -1)) || isVerb(w.slice(0, -2)))));

type Mode = "offline" | "read" | "none";

/**
 * Whether "<verb> <object>" followed by a mode says how to do the job ("fix the tests in ...") or
 * where in the product something happens ("show the form in ...", "verify the app in ...").
 */
function readManner(clause: readonly string[], mode: Mode): PhraseReading {
  const verb = clause[0] ?? "";
  if (!isVerb(verb)) return "unclear";
  const object = contentOf(clause.slice(1));
  if (object.some((w) => FAULTS.has(w))) {
    // A crash "in offline-only mode" may only happen there, or is to be worked on there. But
    // nobody can fix one read-only, so that is where it happens.
    if (LOOK_VERBS.has(verb) || CHECK_VERBS.has(verb)) return "unclear";
    return JOB_VERBS.has(verb) && mode !== "read" ? "unclear" : "mention";
  }
  if (READ_VERBS.has(verb)) return verb === "open" && object.some(isProductThing) ? "unclear" : "rule";
  if (object.every(isWorkThing)) return SHOW_VERBS.has(verb) ? "unclear" : "rule";
  return SHOW_VERBS.has(verb) || CHECK_VERBS.has(verb) ? "mention" : "unclear";
}

/**
 * How far a clause can set a rule, by the way it hangs on the one before it: "main" stands on its
 * own; "ordered" is what the owner wants ("make sure that ..."); "reason" sets the rule in passing
 * ("since you are offline-only"); "open" may describe this job as well as the product ("do a review
 * where no changes are made"); "either" cannot be told apart at all; "told" speaks of the product.
 */
type Frame = "main" | "ordered" | "reason" | "open" | "either" | "told";

/** The instruction the clause hangs on: "add" in "fix the login and add a flag that ...". */
function outerVerb(outer: readonly string[]): string {
  let end = outer.length;
  while (end > 0) {
    let from = end;
    while (from > 0 && !CONNECTORS.has(outer[from - 1] ?? "") && !SUBORDINATORS.has(outer[from - 1] ?? "")) from -= 1;
    const verb = instructionOf(outer.slice(from, end).filter((w) => !FILLERS.has(w) && !OPENERS.has(w) && !ARTICLES.has(w))).clause[0] ?? "";
    if (isVerb(verb) || LOOK_VERBS.has(verb)) return verb;
    end = from - 1;
  }
  return "";
}

const isProductThing = (w: string): boolean => FAULTS.has(w) || FLAG_NOUNS.has(w) || (PRODUCT_NOUNS.has(w) && !WORK_THINGS.has(w));

function frameOf(site: Site, about: "mode" | "nothing"): Frame {
  const { link, outer, lead } = site;
  if (!SUBORDINATORS.has(link)) return "main";
  if (REASONS.has(link)) return "reason";
  const before = outer[outer.length - 1] ?? "";
  if (link === "that" && (before === "sure" || before === "ensure" || before === "so")) return "ordered";
  const verb = outerVerb(outer);
  if (RELATIVES.has(link)) {
    if (isProductVerb(verb)) return "told";
    if (link === "that" && ORDERS_THAT.has(before)) return "ordered";
    // "Check that login works in offline-only mode": the product is to pass the check.
    if (link === "that" && about === "mode" && LOOK_VERBS.has(before) && !site.addressed) return "told";
    const antecedent = [...outer].reverse().find((w) => !PREPOSITIONS.has(w) && !DETERMINERS.has(w)) ?? "";
    return isProductThing(antecedent) || TELLS_OF_OTHERS.has(antecedent) || (!verb && tellsOfProduct(outer)) ? "told" : "open";
  }
  // "Explain why the build fails in read-only mode": the end of the clause can go with either verb.
  const last = lead[lead.length - 1] ?? "";
  const adjunct = lead.length > 1 && (/^(?:in|under|with|using|via)$/.test(last) || /^(?:do|does)$/.test(last));
  const happens = site.first === "to" || /^happens?$/.test(lead[0] ?? "");
  return QUESTIONS.has(link) && adjunct && !happens && LOOK_VERBS.has(verb) ? "either" : "told";
}

/** A reading of the clause for itself, limited to what its place in the sentence allows. */
function inFrame(frame: Frame, reading: PhraseReading): PhraseReading {
  if (frame === "reason") return reading === "rule" ? "rule" : "mention";
  return frame === "open" && reading === "rule" ? "unclear" : reading;
}

/** A condition on the whole instruction: "make no changes if ...", "until I approve". */
function conditionalTail(site: Site): boolean {
  if (/^(?:if|unless)$/.test(site.tailLink)) return true;
  if (/^(?:when|whenever)$/.test(site.tailLink)) return !site.afterTailLink.endsWith("ing");
  return /^(?:until|till|before)$/.test(site.tailLink) && SPEAKERS.has(site.afterTailLink);
}

/** A comma or a new line put a condition in front: "If the tests pass, make no changes". */
export function opensCondition(clause: string): boolean {
  const text = clause.trim();
  if (/^if\s+(?:possible|you\s+can|at\s+all\s+possible)$/i.test(text)) return false;
  return /^(?:if|unless|whenever|once|in\s+case|when(?!\s+\w+ing\b(?!\s+(?:is|fails|succeeds|finishes|works|breaks|stops|ends)\b)))\b/i.test(text);
}

/** The noun a mode phrase belongs to: "offline-only MODE", "offline-only session HANDLING", or none. */
type ModeNoun = "none" | "mode" | "session" | "act_or_result" | "product" | "other";

/** What one noun makes of the phrase in front of it, or null when the word is no noun we know. */
function nounKind(word: string, afterNoun: boolean): ModeNoun | null {
  if (MODE_NOUNS.has(word)) return "mode";
  if (SESSION_NOUNS.has(word) || (afterNoun && WORK_AFTER_NOUN.has(word))) return "session";
  if (ACT_OR_RESULT.has(word)) return "act_or_result";
  if (PRODUCT_NOUNS.has(word) || FLAG_NOUNS.has(word) || FAULTS.has(word)) return "product";
  return null;
}

/**
 * The last noun of a run says what the whole is: a "read-only code REVIEW" is work, and a "read-only
 * review PAGE" is a part of the product.
 */
function modeNoun(tail: readonly string[], governor: string): { noun: ModeNoun; rest: readonly string[] } {
  const first = tail[0] ?? "";
  const second = tail[1] ?? "";
  const endsRun = (w: string): boolean => !w || PREDICATES.has(w) || PREPOSITIONS.has(w) || DETERMINERS.has(w) || isPath(w) || TASK_THINGS.has(w);
  // Dictated without a stop, "offline-only test a.ts" goes on with the next instruction.
  if (isVerb(first) && !MODE_NOUNS.has(first) && second && (DETERMINERS.has(second) || isPath(second))) return { noun: "none", rest: tail };
  let noun: ModeNoun | null = null;
  let end = 0;
  for (let i = 0; i < tail.length && i < 5; i += 1) {
    const word = tail[i] ?? "";
    const kind = nounKind(word, i > 0);
    if (kind === null) {
      // "Security" in "security audit" is known by the noun after it.
      if (endsRun(word) || isVerb(word) || nounKind(tail[i + 1] ?? "", true) === null) break;
      continue;
    }
    // "Offline-only mode fix the tests", "read-only mode review a.ts": the rule is said, the work follows.
    const following = tail[i + 1] ?? "";
    if (i > 0 && isVerb(word) && noun === "mode" && (DETERMINERS.has(following) || isPath(following))) break;
    noun = kind;
    end = i + 1;
  }
  if (noun === null) return { noun: endsRun(first) || isVerb(first) || SWITCHED_ON.has(first) ? "none" : "other", rest: tail };
  // "Read-only review docs" may be a page of docs, or an order without a stop.
  if (noun === "product" && isVerb(first) && end === 2 && WORK_THINGS.has(second)) return { noun: "other", rest: tail.slice(end) };
  if (end === 1 && FLAG_NOUNS.has(first)) {
    // A flag is a part of the product unless it is switched on for this work.
    if (second === "set" || SWITCHED_ON.has(second)) return { noun: "mode", rest: tail.slice(2) };
    return { noun: /^(?:with|use|using|under|follow|respect)$/.test(governor) ? "mode" : "product", rest: tail.slice(1) };
  }
  return { noun, rest: tail.slice(end) };
}

/** "This session", "everything"; "it" and "this" may point at anything. */
const namesJob = (word: string): boolean => TASK_THINGS.has(word) && !POINTERS.has(word) && !["it", "they", "them"].includes(word);

/**
 * The instruction in a clause's lead, without what stands before it: "from now on use ...",
 * "for this task stay ...", "this must be done in ...".
 */
function instructionOf(lead: readonly string[]): { clause: readonly string[]; subject: "" | "job" | "either" } {
  let clause = lead;
  if (PREPOSITIONS.has(clause[0] ?? "")) {
    const verbAt = clause.findIndex((w, i) => i > 0 && !TASK_THINGS.has(w) && (isVerb(w) || EITHER_VERBS.has(w) || NEGATIONS.has(w)));
    if (verbAt > 0 && contentOf(clause.slice(0, verbAt)).every((w) => TASK_THINGS.has(w))) clause = clause.slice(verbAt);
  }
  // Who must: this job ("the whole run", "all work"), or something that may be a part of the product.
  const must = clause.findIndex((w, i) => i > 0 && (DEONTIC.has(w) || (w === "to" && /^(?:has|have|needs?)$/.test(clause[i - 1] ?? ""))));
  const who = must < 0 ? [] : clause.slice(0, clause[must] === "to" ? must - 1 : must).filter((w) => !DETERMINERS.has(w) || TASK_THINGS.has(w));
  if (who.length === 0) return { clause, subject: "" };
  const act = clause.slice(must + 1).filter((w) => !/^(?:be|done|made|happen)$/.test(w));
  if (!who.every(isWorkThing)) {
    // "The database must stay ..." can guard this very job; "the app must work in ..." cannot.
    const guards = /^(?:must|shall|to)$/.test(clause[must] ?? "") && /^(?:stay|remain|)$/.test(act[0] ?? "");
    return guards ? { clause: act, subject: "either" } : { clause, subject: "" };
  }
  const job = who.every((w) => TASK_THINGS.has(w)) && who.some(namesJob);
  return { clause: act, subject: job ? "job" : "either" };
}

function readModeSite(site: Site, mode: Mode): PhraseReading {
  const frame = frameOf(site, "mode");
  if (frame === "told") return "mention";
  return frame === "either" ? "unclear" : inFrame(frame, readModeInClause(site, mode));
}

function readModeInClause(site: Site, mode: Mode): PhraseReading {
  const tail = site.tail.map((t) => t.word).filter((w) => !FILLERS.has(w));
  const { noun, rest } = modeNoun(tail, site.lead[site.lead.length - 1] ?? "");
  if (noun === "product") return "mention";
  if (PREDICATES.has(rest[0] ?? "")) {
    const inForce = rest.some((w) => IN_FORCE.has(w)) || (BE.has(rest[0] ?? "") && rest.length === 2 && rest[1] === "on");
    return inForce ? "unclear" : "mention";
  }

  const label = site.link === ":" ? readLabel(site.outer) : "rule";
  if (label === "mention") return "mention";
  const settle = (reading: PhraseReading): PhraseReading => {
    if (reading !== "rule" || label !== "rule") return reading === "rule" ? "unclear" : reading;
    return noun !== "other" && !conditionalTail(site) && tailFitsRule(rest, isJobNoun(noun)) ? "rule" : "unclear";
  };

  const { clause, subject } = instructionOf(site.lead);
  const verb = clause[0] ?? "";
  const last = clause[clause.length - 1] ?? "";
  if (NEGATIONS.has(verb) || (verb === "do" && clause[1] === "not")) {
    // Not leaving the mode is keeping it; not using, adding or breaking it sets no rule.
    const act = clause.slice(verb === "do" ? 2 : 1);
    const leaves = LEAVE_VERBS.has(act[0] ?? "") && !keepsAs(act);
    return leaves || (TURN.has(act[0] ?? "") && act[1] === "off") ? settle("rule") : "mention";
  }
  if ((LEAVE_VERBS.has(verb) && !keepsAs(clause)) || (TURN.has(verb) && clause.includes("off"))) return "mention";
  // "It must be read-only" may be the thing being built as well as this job.
  if (subject === "either" && (!verb || STATE_VERBS.has(verb))) return "unclear";
  if (!verb) return readBareMode(site, noun, settle);

  // "You are in ...", "this is a ...": the opener was taken off, so the clause starts at the verb.
  const about = contentOf(clause).filter((w) => !BE.has(w));
  if (BE.has(verb) || (clause.length <= 3 && BE.has(clause[1] ?? "") && isWorkThing(verb)) || (BE.has(last) && about.every(isWorkThing))) {
    if (noun === "none") return about.every(namesJob) && !/^(?:it's|that's)$/.test(verb) ? settle("rule") : "unclear";
    return about.every((w) => TASK_THINGS.has(w)) ? settle("rule") : "unclear";
  }
  const amidFault = site.link === "while" && site.outer.some((w) => FAULTS.has(w));
  if (MANNER_PREPS.has(verb) && clause.length === 1) return verb === "to" || amidFault ? "unclear" : settle("rule");
  if (TOPIC_PREPS.has(last)) return "mention";
  // "Work on offline-only mode" is developing it; "turn on offline-only mode" is not.
  if (last === "on" && !/^(?:turn|switch|put)/.test(verb)) return "mention";
  if (verb === "have" && clause.length === 1 && site.addressed) return settle("rule");

  const named = contentOf(clause.slice(1));
  // "Make this read-only": the pronoun is all there is to be made so.
  const object = named.length > 0 ? named : clause.slice(1).filter((w) => w === "all" || POINTERS.has(w));
  if (EITHER_VERBS.has(verb)) {
    return /^(?:set|apply)$/.test(verb) && object.length > 0 && object.every((w) => TASK_THINGS.has(w)) ? settle("rule") : "unclear";
  }
  if (STATE_VERBS.has(verb) || LEAVE_VERBS.has(verb)) {
    if (amidFault || (subject !== "" && /^(?:work|run|operate)$/.test(verb))) return "unclear";
    if (!object.every((w) => isWorkThing(w) || SESSION_NOUNS.has(w))) return "unclear";
    // "Run the offline-only build" may name one of the product's; "do an offline-only build" is this job.
    if (site.definite && (noun === "act_or_result" || /^(?:work|changes)$/.test(tail[1] ?? "") || (tail.length === 1 && FLAG_NOUNS.has(tail[0] ?? "")))) return "unclear";
    return isJobNoun(noun) && /^(?:use|using|follow|following)$/.test(verb) ? "unclear" : settle("rule");
  }
  // "Everything offline-only", "all steps offline-only": no verb, and nothing but this job is named.
  if (noun === "none" && clause.every((w) => w === "all" || namesJob(w))) return settle("rule");
  if (!isVerb(verb)) return tellsOfProduct(clause) ? "mention" : "unclear";
  return readWorkOnMode(site, clause, object, noun, mode, settle);
}

const isJobNoun = (noun: ModeNoun): boolean => noun === "session" || noun === "act_or_result";

/** "Leave the repo read-only" keeps it so; "leave read-only mode" ends it. */
const keepsAs = (clause: readonly string[]): boolean => /^leav(?:e|ing)$/.test(clause[0] ?? "") && clause.length > 1;

type Settle = (reading: PhraseReading) => PhraseReading;

/** Nothing governs the phrase: "offline-only mode, please", or one item of a list. */
function readBareMode(site: Site, noun: ModeNoun, settle: Settle): PhraseReading {
  if (noun === "session") return settle("rule");
  if (noun === "act_or_result") return "unclear";
  // "Implement dark theme, offline-only mode" may be a list of what to build.
  if (noun === "mode" && BUILD_VERBS.has(outerVerb(site.opening)) && !TELLS_ABOUT.has(outerVerb(site.opening))) return "unclear";
  const joined = AND_OR.has(site.link) && isVerb(contentOf(site.outer)[0] ?? "");
  if (site.determined) return joined ? "mention" : "unclear";
  // "Fix login, offline-only mode and dark theme" is a list of things to fix.
  const goesOn = isVerb(site.afterTailLink) || /^(?:no|not|never|don't|without|please|also|then|(?:offline|read)-only)$/.test(site.afterTailLink);
  if (joined || (AND_OR.has(site.tailLink) && !goesOn)) return "unclear";
  return settle("rule");
}

/** The clause orders work on something: is the mode part of that thing, or the way to do it? */
function readWorkOnMode(
  site: Site,
  clause: readonly string[],
  object: readonly string[],
  noun: ModeNoun,
  mode: Mode,
  settle: Settle,
): PhraseReading {
  const verb = clause[0] ?? "";
  const last = clause[clause.length - 1] ?? "";
  const builds = BUILD_VERBS.has(verb) || SHOW_VERBS.has(verb);
  // "Add an option to stay in ...", "make the app start in ...": a second act, done by the product.
  const second = clause.findIndex((w, i) => i > 1 && isVerb(w) && !WORK_THINGS.has(w) && !MANNER_PREPS.has(w));
  // "Fix switching to ...": the act is what is being fixed.
  if (/ing$/.test(clause[1] ?? "") && isVerb(clause[1] ?? "") && !/^(?:finish|complete)$/.test(verb) && JOB_VERBS.has(verb)) return "mention";
  if (second > 0) {
    const joint = clause[second - 1] ?? "";
    // "A guide on using ..."
    if (TOPIC_PREPS.has(joint) || joint === "on") return "mention";
    if (builds) return !(object[0] && TASK_THINGS.has(object[0])) || joint === "to" || PREPOSITIONS.has(joint) ? "mention" : "unclear";
    if (STATE_VERBS.has(clause[second] ?? "") && (clause[second] ?? "").endsWith("ing")) return settle(readManner(clause.slice(0, second), mode));
  }
  if (last === "to" || last === "into") return BECOME_VERBS.has(verb) || builds ? "mention" : "unclear";
  if (MANNER_PREPS.has(last)) {
    if (last === "as" && BECOME_VERBS.has(verb)) return "mention";
    // "Create a page with ..." makes the page have it.
    if (last === "with" && BUILD_VERBS.has(verb) && !TELLS_ABOUT.has(verb) && !object.every(isWorkThing)) return "mention";
    // What is used is chosen by whoever does the job, whatever the job is.
    const means = /^(?:using|via|by)$/.test(last) && !builds;
    return settle(means ? "rule" : readManner(clause.slice(0, -1), mode));
  }
  // "Make this a read-only session"; "make it read-only" may be about the last thing named.
  if (BECOME_VERBS.has(verb) && object.length > 0 && object.every((w) => TASK_THINGS.has(w))) return noun === "session" ? settle("rule") : "unclear";
  // "Audit read-only and write a.md" may say how to look.
  if (!site.determined && clause.length === 1 && noun === "none" && READ_VERBS.has(verb)) return "unclear";
  if (site.determined || object.length === 0 || noun !== "none") {
    // The phrase is (part of) what the verb acts on. "Write an offline-only review" is either.
    if (noun !== "session" || JOB_VERBS.has(verb) || CHECK_VERBS.has(verb)) return "mention";
    if (!site.tail.some((t) => LOOK_NOUNS.has(t.word))) return "mention";
    return READ_VERBS.has(verb) ? "rule" : "unclear";
  }
  if (BECOME_VERBS.has(verb) && !READ_VERBS.has(verb)) {
    // "Mount the repo read-only and audit it": the whole workspace is where this job runs.
    return object.every((w) => WHOLE_WORKSPACE.has(w) && w !== "data") ? "unclear" : "mention";
  }
  // Nothing is broken "offline-only", so said straight after the fault it is how to work.
  if (mode === "offline" && JOB_VERBS.has(verb) && object.some((w) => FAULTS.has(w))) return settle("rule");
  return settle(readManner(clause, mode));
}

/** What may follow a rule: nothing, the scope of this work, or the next instruction. */
function tailFitsRule(rest: readonly string[], session: boolean): boolean {
  const next = rest[0] ?? "";
  if (!next || session || isVerb(next)) return true;
  if (/^(?:on|enabled|active|no|without|with|using|by|throughout|during)$/.test(next)) return !rest.includes("default");
  if (next === "to") return isVerb(rest[1] ?? "");
  if (PREPOSITIONS.has(next) && next !== "as") return contentOf(rest).every(isWorkThing);
  if (DETERMINERS.has(next)) return contentOf(rest).length > 0 && contentOf(rest).every((w) => TASK_THINGS.has(w));
  return /^(?:i|you|we|there|let's)$/.test(next);
}

/** The strictest reading wins: one clause that sets the rule is enough. */
function strictest(readings: readonly PhraseReading[]): PhraseReading | null {
  if (readings.includes("rule")) return "rule";
  if (readings.includes("unclear")) return "unclear";
  return readings.length > 0 ? "mention" : null;
}

const MODE_PHRASE = {
  offline: /\boffline[\s-]+only\b/gi,
  read: /\bread[\s-]+only\b/gi,
} as const;

/** "src/offline-only.ts" and "feature/read-only" are names; "read-only/offline-only" is two modes. */
function isInPath(text: string, from: number, to: number): boolean {
  const partOfName = /[\w./\\-]/;
  let start = from;
  let end = to;
  while (start > 0 && partOfName.test(text[start - 1] ?? "")) start -= 1;
  while (end < text.length && partOfName.test(text[end] ?? "")) end += 1;
  const around = `${text.slice(start, from)}${text.slice(to, end)}`.replace(/\b(?:offline|read)[\s-]only\b/gi, "");
  return /[/\\][\w-]|[\w-][/\\]|\.\w/.test(around);
}

/**
 * How "offline-only" or "read-only" is meant in one clause of a goal; null when it is not there.
 * `opening` is the clause that began the sentence when this one came after a comma.
 */
export function readModeClause(clause: string, mode: keyof typeof MODE_PHRASE, opening = ""): PhraseReading | null {
  const said = clauseOf(maskQuoted(clause), opening);
  const readings: PhraseReading[] = [];
  for (const m of said.text.matchAll(MODE_PHRASE[mode])) {
    if (isInPath(said.text, m.index, m.index + m[0].length)) continue;
    readings.push(CJK.test(said.text) ? "unclear" : readModeSite(siteOf(said, m.index, m[0].length), mode));
  }
  return strictest(readings);
}

/** Shared by "no changes" and "no network access": who does it, and is it told or ordered. */
function readNoneSite(site: Site, about: "changes" | "network"): { reading: PhraseReading; objectFrom: number } {
  const { lead, tail } = site;
  let objectFrom = 0;
  const frame = frameOf(site, "nothing");
  // "Implement dry run: print the plan, make no changes": what the thing being built is to do.
  const specified = site.opening.includes(":") && isProductVerb(outerVerb(site.opening.slice(0, site.opening.indexOf(":"))));
  const settle = (reading: PhraseReading): { reading: PhraseReading; objectFrom: number } => ({
    reading: inFrame(frame, reading === "rule" && (specified || conditionalTail(site)) ? "unclear" : reading),
    objectFrom,
  });
  if (frame === "told") return settle("mention");
  if (frame === "either") return settle("unclear");
  const ordered = site.ordered || frame === "ordered";

  const last = lead[lead.length - 1] ?? "";
  const toldThere = lead.includes("there") || lead.includes("there's");
  if (about === "network" && frame === "main") {
    // "You have no internet access" describes this very job; "there is no network here" may.
    if (last === "have" && lead.length === 1 && site.addressed) return settle("rule");
    if (toldThere || (/^(?:has|have)$/.test(last) && lead.every((w) => HERE.has(w) || w === last))) return settle("unclear");
  }
  if (toldThere && !ordered) return settle("mention");
  if (site.determined) return settle("mention");

  // "... are made", "... may be lost", "... pending"
  let at = 0;
  const next = (): string => tail[at]?.word ?? "";
  const isAdverb = (w: string): boolean => FILLERS.has(w) || /^(?:ever|yet|not|be|been|being|get|have)$/.test(w) || /^\w{3,}ly$/.test(w);
  if (PREDICATES.has(next())) {
    const auxiliary = next();
    at += 1;
    while (isAdverb(next())) at += 1;
    if (PAST.has(auxiliary)) return settle("mention");
    if (CALLED_FOR.has(next())) return settle(about === "changes" || coversAll(tail.slice(at + 1)) ? "unclear" : "mention");
    if (!DONE.has(next())) return settle(DEONTIC.has(auxiliary) && !TOLD.has(next()) ? "unclear" : "mention");
    // "The button does nothing, no changes are written" says what happens, not what to do.
    if (lead.length === 0 && !ordered && !DEONTIC.has(auxiliary) && !ALLOWED.has(next())) return settle("unclear");
    at += 1;
  } else {
    while (isAdverb(next()) && !ONLY.has(next())) at += 1;
    if (TOLD.has(next())) return settle("mention");
    if (CALLED_FOR.has(next())) return settle(about === "changes" || coversAll(tail.slice(at + 1)) ? "unclear" : "mention");
    if (DONE.has(next())) at += 1;
    // "Use no changes as the default"
    else if (next() === "as") return settle("mention");
    else if (PRODUCT_NOUNS.has(next()) || FLAG_NOUNS.has(next()) || (MODE_NOUNS.has(next()) && next() !== "work")) return settle(STATE_VERBS.has(last) ? "unclear" : "mention");
    else if (next() === "to" && !MAKE_VERBS.has(last) && CHANGE_VERBS_AFTER_TO.has(tail[at + 1]?.word ?? "")) return settle("mention");
    // "No changes show up", "no edits stick": what the changes do. "No changes, fix a.ts" goes on with the work.
    else if (lead.length === 0 && (SHOW_VERBS.has(next()) || STATE_VERBS.has(next())) && !READ_VERBS.has(next())) return settle("unclear");
  }
  while (FILLERS.has(next()) && !ONLY.has(next())) at += 1;
  objectFrom = at;

  // "Write an entry: no changes in this release" may dictate the text or set the rule.
  if (lead.length === 0 && /^[:(]$/.test(site.link) && site.outer.some((w) => BUILD_VERBS.has(w) || SHOW_VERBS.has(w))) return settle("unclear");
  if (toldThere || lead.length === 0 || site.onlyBefore) return settle("rule");
  // "I'm asking for no changes", "we insist on no changes"
  if (lead.some((w) => REQUESTS.has(w)) && lead.every((w) => REQUESTS.has(w) || BE.has(w) || PREPOSITIONS.has(w) || w === "you")) return settle("rule");
  if (last === "with") {
    const rest = lead.slice(0, -1);
    if (rest.length === 0 || (about === "changes" && PREPOSITIONS.has(next()))) return settle("rule");
    // "Test saving with no changes" sets a scene as easily as a rule.
    const manner = readManner(rest, "none");
    return settle(manner === "mention" ? "unclear" : manner);
  }
  if (BE.has(last)) {
    // "The rule is no changes" sets it; "the result is no changes" may tell of a fault.
    return settle(lead.slice(0, -1).some((w) => RULE_NOUNS.has(w)) ? "rule" : "unclear");
  }
  if (MAKE_VERBS.has(last)) {
    // "Make the check read the file and make no changes": the check makes none.
    if (/^(?:make|let|have)$/.test(site.outer[0] ?? "") && site.outer.slice(2).some(isVerb)) return settle("unclear");
    const subject = contentOf(lead.slice(0, -1));
    if (subject.length === 0) return settle("rule");
    return settle(isVerb(subject[0] ?? "") && last.endsWith("ing") ? "rule" : "unclear");
  }
  const ahead = lead.slice(0, -1);
  if (TELLS_OF_OTHERS.has(last)) {
    // "Do a run that makes no changes" may be this very run; "this needs no changes" and "b.ts needs no changes", the owner's wish.
    const here = frame === "open" ? ahead.length === 0 : /^(?:needs|requires)$/.test(last) && ahead.every((w) => TASK_THINGS.has(w) || isPath(w));
    return settle(here ? "unclear" : "mention");
  }
  const verb = lead[0] ?? "";
  if (TOPIC_PREPS.has(last)) return settle(isVerb(verb) || LOOK_VERBS.has(verb) || tellsOfProduct(lead) ? "mention" : "unclear");
  if (last === "expect") return settle("unclear");
  // A purpose or a check followed by what is done anyway: "verify no network access is used".
  if (at > 0 && CHECK_VERBS.has(verb) && lead.length === 1) return settle("rule");
  if (!isVerb(verb)) return settle("unclear");
  const object = contentOf(lead.slice(1));
  if (object.length === 0) return settle(CHECK_VERBS.has(verb) || READ_VERBS.has(verb) ? "unclear" : "mention");
  if (object.some((w) => FAULTS.has(w))) return settle("unclear");
  // Dictated without punctuation: "review utils.ts no edits".
  return settle(READ_VERBS.has(verb) || JOB_VERBS.has(verb) ? "rule" : "unclear");
}

/** Nothing after it, or only the whole workspace: "no changes needed", "... needed anywhere". */
function coversAll(rest: readonly Token[]): boolean {
  return readWriteScope(rest.map((t) => t.word).join(" ")) === "all";
}

const WRITE_NOUN = "(?:changes?|edits?|modifications?|writes?)";
const WRITE_NOUNS = "(?:changes|edits|modifications?|writes)\\b";
/** "No unrelated changes" limits the work without banning it, so it can only be asked about. */
const LIMITED = "(?:other|further|more|additional|extra|unrelated|code|source)";
const NO_CHANGES = new RegExp(
  `\\b(?:no|zero)\\s+(?:(files?|actual|${LIMITED})\\s+)?${WRITE_NOUN}\\b(?:\\s*(?:,|/|or|and|nor)\\s*(?:no\\s+|any\\s+)?${WRITE_NOUNS})*`,
  "gi",
);
const NO_CHANGES_LIMITED = new RegExp(`^(?:no|zero)\\s+${LIMITED}\\s`, "i");
/** "Do not make any changes", "without edits": the same instruction, said with the other negation. */
const NOT_ANY_CHANGES = (() => {
  const kinds = `(?:(?:any|a|the|files?|actual|single|${LIMITED})\\s+)*`;
  const list = `(?:\\s*(?:,|or|and|nor)\\s+(?:any\\s+)?${WRITE_NOUNS})*`;
  // Without "make", only the plural is a thing: "do not change x" is the verb.
  return new RegExp(
    `^(?:do\\s+not|without)\\s+(?:(?:make|making|do|doing|perform|performing|apply|applying|introduce|introducing)\\s+${kinds}${WRITE_NOUN}|${kinds}${WRITE_NOUNS})\\b${list}`,
    "i",
  );
})();

/** A list goes on ("a.ts and b.ts"); a new instruction does not ("a.ts and fix b.ts"). */
function objectText(clause: string, tokens: readonly Token[]): string {
  const begin = tokens[0];
  // "No changes explain a.ts" goes on with the work, not with what must stay as it is.
  if (!begin || isVerb(begin.word)) return "";
  let end = begin.start;
  for (let i = 0; i < tokens.length; i += 1) {
    const { word, end: tokenEnd } = tokens[i] ?? begin;
    const following = tokens[i + 1]?.word ?? "";
    if (word === "(" || word === ")" || word === ":" || /^(?:while|because|since|so|if|when|whenever|unless|until|till|then)$/.test(word)) break;
    if ((word === "and" || word === "or" || word === "but") && isVerb(following)) break;
    end = tokenEnd;
  }
  return clause.slice(begin.start, end).trim();
}

/**
 * How "no changes" (edits, writes, modifications) is meant in one clause of a goal, and what it
 * covers; null when the clause does not say it.
 */
function readNoChangesClause(clause: string, opening: string): NoChangesReading | null {
  const said = clauseOf(maskQuoted(clause), opening);
  const masked = said.text;
  const found: NoChangesReading[] = [];
  const add = (reading: PhraseReading, tokens: readonly Token[]): void => {
    found.push({ reading, object: objectText(clause, tokens) });
  };
  for (const m of masked.matchAll(NO_CHANGES)) {
    const end = m.index + m[0].length;
    if (CJK.test(masked)) {
      add("unclear", []);
      continue;
    }
    const site = siteOf(said, m.index, m[0].length);
    const { reading, objectFrom } = readNoneSite(site, "changes");
    const from = site.tail[objectFrom]?.start;
    const tokens = from === undefined ? [] : said.tokens.filter((t) => t.start >= from && t.start >= end);
    if (reading === "rule" && tokens.length === 0 && /^no\s+(?:code|source)\s/i.test(m[0])) found.push({ reading, object: "any code" });
    else add(reading === "rule" && NO_CHANGES_LIMITED.test(m[0]) ? "unclear" : reading, tokens);
  }
  const noun = NOT_ANY_CHANGES.exec(masked);
  if (noun) {
    const end = noun[0].length;
    // "I don't want any edits to be lost" is about keeping them.
    const kept = /^\s+(?:to\s+)?(?:be|get|being|getting)\s+(\w+)/i.exec(masked.slice(end))?.[1]?.toLowerCase();
    const limited = new RegExp(`\\b${LIMITED}\\b`, "i").test(noun[0]);
    if (kept && TOLD.has(kept)) add("mention", []);
    else add(limited || conditionalTail(siteOf(said, 0, end)) ? "unclear" : "rule", tokenize(masked.slice(end), end));
  }
  const reading = strictest(found.map((f) => f.reading));
  // A ban on everything outranks one on a named part, whichever is said first.
  const same = found.filter((f) => f.reading === reading);
  return same.find((f) => f.object === "") ?? same[0] ?? null;
}

const NO_NETWORK =
  /\bno\s+(?:web|network|internet)(?:\s+(?:search(?:es)?|access|calls?|requests?|connections?|connectivity|usage|use|traffic))?\b/gi;

const WORK_OFFLINE = /^(?:please\s+)?(?:work|stay|remain|(?:keep|do)\s+(?:it|this|everything|all\s+of\s+(?:it|this)))\s+offline(?:,?\s+please)?\W*$/i;

/** How "no network access" (web, internet) or "work offline" is meant in one clause of a goal; null when it is not there. */
export function readNoNetworkClause(clause: string, opening = ""): PhraseReading | null {
  const said = clauseOf(maskQuoted(clause), opening);
  if (WORK_OFFLINE.test(said.text)) return "rule";
  const readings: PhraseReading[] = [];
  // "Fix a.ts offline", "run npm test offline"
  if (/\soffline\W*$/i.test(said.text) && (isPath(said.tokens.at(-2)?.word ?? "") || ACT_KINDS.get(said.tokens[0]?.word ?? "") === "command")) readings.push("unclear");
  for (const m of said.text.matchAll(NO_NETWORK)) {
    readings.push(CJK.test(said.text) ? "unclear" : readNoneSite(siteOf(said, m.index, m[0].length), "network").reading);
  }
  return strictest(readings);
}

const WHOLE_WORKSPACE = words(
  "anything everything anywhere file files code codebase repo repository project workspace source sources tree working disk folder folders directory " +
    "directories content contents whole entire local data changes edits modifications",
);
const OUTCOMES = words(
  "behaviour behavior behaviours behaviors behavioural behavioral functionality functional semantics semantic output outputs result results meaning logic performance " +
    "appearance look feel wording formatting style stylistic visual cosmetic breaking big major",
);

/** What an object covers once it names no file: the whole workspace, an outcome, or something only the owner can judge. */
export function readWriteScope(object: string): WriteScope {
  // "The API or its behaviour" is two things, and the wider one counts.
  const parts = object.split(/\s*,\s*|\s+(?:and|or|nor)\s+/i).filter((part) => part !== "");
  const things = parts.findIndex((part, i) => i > 0 && isVerb(tokenize(part)[0]?.word ?? ""));
  const scopes = (things < 0 ? parts : parts.slice(0, things)).map(readOneScope);
  return (["all", "unclear", "earlier_files", "outcome"] as const).find((scope) => scopes.includes(scope)) ?? "all";
}

function readOneScope(object: string): WriteScope {
  const said = tokenize(object).map((t) => t.word);
  const nextAct = said.findIndex((w, i) => w === "but" && isVerb(said[i + 1] ?? ""));
  const all = (nextAct < 0 ? said : said.slice(0, nextAct)).filter((w) => !FILLERS.has(w) && !DETERMINERS.has(w) && !CONNECTORS.has(w));
  if (/^(?:(?:to|in|on|of)\s+)?(?:it|them|both|(?:this|that|the|those|these)\s+files?(?!\s+(?:names?|types?|formats?|extensions?|structure|sizes?|paths?|encoding|permissions?)\b))\b/i.test(object.trim())) return "earlier_files";
  // Leading prepositions only join the object to the verb: "to the repo", "in behaviour".
  let from = 0;
  while (/^(?:to|in|on|of|into|within|inside|from|at)$/.test(all[from] ?? "")) from += 1;
  const list = all.slice(from);
  if (list.length === 0) return "all";
  if (list.some((w) => MANNER.has(w))) return "outcome";
  if (/^(?:without|until|before)$/.test(list[0] ?? "")) return "unclear";
  if (list[0] === "during") return "all";
  // "For now", "for this session"; "for the API" names a part.
  if (list[0] === "for") return list.slice(1).every((w) => TASK_THINGS.has(w)) ? "all" : "unclear";
  let end = 0;
  while (end < list.length && !PREPOSITIONS.has(list[end] ?? "")) end += 1;
  const named = list.slice(0, end);
  const rest = list.slice(end + 1);
  if (OUTCOMES.has(named[named.length - 1] ?? "")) return "outcome";
  if (!named.every((w) => WHOLE_WORKSPACE.has(w) || TASK_THINGS.has(w))) return isVerb(named[0] ?? "") || SPEAKERS.has(named[0] ?? "") ? "all" : "unclear";
  // "anything about the public API" is about the API.
  return rest.length > 0 ? readOneScope(rest.join(" ")) : "all";
}

/** What stands before a path, when that is a part of the file and not the file: "the public API of", "how". */
const INSIDE_A_FILE = words("line lines text content contents word words character characters thing things part parts bit bits every single");
export function readPartOf(before: string, isFolder: boolean): WriteScope | null {
  const said = tokenize(before).map((t) => t.word);
  if (said.some((w) => MANNER.has(w))) return "outcome";
  const joint = said.filter((w) => !DETERMINERS.has(w) && !/^files?$/.test(w)).at(-1) ?? "";
  if (!/^(?:of|in|inside|within|from|for)$/.test(joint)) return null;
  const content = contentOf(said);
  // What an edit does not name it leaves alone anyway.
  if (!isFolder && /^(?:rest|remainder|other|others|else|remaining)$/.test(content.find((w) => !WHOLE_WORKSPACE.has(w)) ?? "")) return "outcome";
  const named = content.filter((w) => !WHOLE_WORKSPACE.has(w) && !INSIDE_A_FILE.has(w) && !TASK_THINGS.has(w));
  const last = named.at(-1);
  if (last === undefined || (isFolder && joint !== "of" && !OUTCOMES.has(last))) return null;
  return OUTCOMES.has(last) ? "outcome" : "unclear";
}

const forms = (list: string): string[] =>
  [...words(list)].flatMap((w) => [w, `${w}ing`, `${w.replace(/e$/, "")}ing`, `${w}${w.slice(-1)}ing`]);

/**
 * "some_writes" are held for the files they name or by a ban on all writes, and so is a "way" of
 * writing, unless the goal has that very file changed. A "move" takes a file away and leaves what is
 * in it. "Other" acts have no gate at all.
 */
type ActKind = "write" | "some_writes" | "way" | "move" | "delete" | "command" | "other";

const ACT_KINDS: ReadonlyMap<string, ActKind> = new Map([
  ...forms("edit modify write change update touch alter patch replace").map((w) => [w, "write"] as const),
  ...forms("save create").map((w) => [w, "some_writes"] as const),
  ...forms("overwrite append insert add fix implement refactor reformat").map((w) => [w, "way"] as const),
  ...forms("rename move").map((w) => [w, "move"] as const),
  ...forms("delete remove unlink erase wipe purge drop rm").map((w) => [w, "delete"] as const),
  ...forms("run execute exec invoke launch start spawn trigger").map((w) => [w, "command"] as const),
  ...forms(
    "commit push publish deploy merge release rebase reset revert install uninstall upgrade download upload send email stage stash force copy",
  ).map((w) => [w, "other"] as const),
]);
/** Doing one of these to a file loses what it held, as deleting it would. */
const LOSES_THE_FILE = new Set(forms("edit modify overwrite replace change update rename move"));
const ANY_CHANGE = new Set(forms("touch alter"));

export interface ProhibitedAct {
  readonly kind: ActKind;
  /** Whether deletions are forbidden with it: all of them, all that the goal does not ask for, or none. */
  readonly deletions: "all" | "unasked" | "kept";
  /** What the act must not be done to, as written; an act without one shares that of a later act. */
  readonly object: string;
}

export interface Ban {
  /** Empty when it may be a ban, but nobody can tell on what, or for whom. */
  readonly acts: readonly ProhibitedAct[];
  readonly form: ProhibitionForm;
}

const DOUBT: Ban = { acts: [], form: "thing" };
const changing = (object: string): ProhibitedAct => ({ kind: "write", deletions: "all", object });

/** "Edit/rename/delete files" is three acts, not a path. */
function spellOutActs(text: string): string {
  return text.replace(/\b[a-z]+(?:\/[a-z]+)+(?![\w./-])/gi, (joined) => {
    const verbs = joined.split("/");
    return verbs.every((w) => ACT_KINDS.has(w.toLowerCase())) ? verbs.join(" or ") : joined;
  });
}

/** The acts in "edit a.ts, rename or delete the tests", which is what follows "do not". */
export function prohibitedActs(text: string): ProhibitedAct[] {
  const spelled = spellOutActs(text);
  const acts: { word: string; kind: ActKind; from: number; to: number }[] = [];
  let joined = true;
  let joint = 0;
  for (const { word, start, end } of tokenize(spelled)) {
    const kind = joined ? ACT_KINDS.get(word) : undefined;
    if (kind) {
      const previous = acts[acts.length - 1];
      if (previous) previous.to = joint;
      acts.push({ word, kind, from: end, to: spelled.length });
      joined = false;
    } else if (/^(?:or|nor|and|,|:)$/.test(word)) {
      if (!joined) joint = start;
      joined = true;
    } else if (!FILLERS.has(word) && !/^(?:ever|any|\w{3,}ly)$/.test(word)) {
      joined = false;
    }
  }
  let object = "";
  return acts
    .reverse()
    .map(({ word, kind: named, from, to }): ProhibitedAct => {
      object = spelled.slice(from, to).trim() || object;
      // "Do not rename anything in a.ts" is about the names in it, which nothing here sees.
      const kind = word.startsWith("renam") && /^(?:any\w*|things?|names?)\s(?:\w+\s)?(?:in|inside|within)\s\S*\.\w+\W*$/i.test(object) ? "other" : named;
      return { kind, deletions: ANY_CHANGE.has(word) ? "all" : LOSES_THE_FILE.has(word) ? "unasked" : "kept", object };
    })
    .reverse();
}

const MERGES_FILES_RE = /\binto\s+["'`]?[\w./-]*\.\w/i;
/** What a clause of work does first. */
export function readLead(clause: string): "look" | "delete" | "write" | "none" {
  const verb = tokenize(clause).find((t) => !FILLERS.has(t.word) && !OPENERS.has(t.word))?.word ?? "";
  const kind = ACT_KINDS.get(verb);
  if (kind === "delete") return "delete";
  if (LOOK_VERBS.has(verb) || CHECK_VERBS.has(verb) || kind === "command" || (kind === "other" && verb !== "copy" && !(verb === "merge" && MERGES_FILES_RE.test(clause)))) return "look";
  return kind !== undefined || JOB_VERBS.has(verb) || BUILD_VERBS.has(verb) || /^(?:set|put|swap|correct|store|export|turn|switch|clear|copy)$/.test(verb) ? "write" : "none";
}

/** How "do not" was said, which decides what an act after a comma can be. */
export type ProhibitionForm = "verb" | "gerund" | "thing";

/** Delete, move or send: people order these and forbid them in the same breath. */
const DRASTIC = words(
  "delete remove erase wipe purge drop unlink rm rename move overwrite modify edit touch alter commit push publish deploy merge release rebase reset " +
    "revert install uninstall upgrade download upload send email force",
);
/** "Test files" and "build scripts" are things; "test the files" is an order. */
const VERB_OR_NOUN = words("test build lint release package log report format style script list map");
const FINITE = new Set([...BE, ...PAST, ...DEONTIC, ...words("does do did will would needs don't doesn't")]);

/**
 * What a clause after a comma is to the prohibition before it: one more thing or act on its list, new
 * work, or something that can be read both ways. `closed` says that the list ends in "or", which
 * only a list does.
 */
export function readAfterProhibition(clause: string, form: ProhibitionForm, closed: boolean): "list" | "work" | "either" {
  const all = tokenize(clause).map((t) => t.word);
  if (OR_NOR.has(all[0] ?? "")) return /^(?:if|when|else|otherwise|at)$/.test(all[1] ?? "") ? "work" : "list";
  if (/^(?:just|only|simply|instead|rather|please|now)$/.test(all[0] ?? "")) return "work";
  const said = all.filter((w) => !FILLERS.has(w));
  const first = said[0] ?? "";
  // "Please", "thanks"
  if (!first) return "work";
  const isAct = ACT_KINDS.has(first) || isVerb(first);
  // "The lockfile" is one more thing; "it is generated" and "I will do it" are sentences.
  if (!isAct) return FINITE.has(first) || FINITE.has(said[1] ?? "") || /^(?:i|you|we|they|there|let's)$/.test(first) ? "work" : "list";
  if (VERB_OR_NOUN.has(first) && WORK_THINGS.has(said[1] ?? "") && !isPath(said[1] ?? "")) return closed ? "list" : "either";
  // "Leave a.ts alone, delete b.ts": nothing before the comma is an act the second could join.
  if (form === "thing") return "work";
  if (closed || all.some((w, i) => OR_NOR.has(w) && ACT_KINDS.has(all[i + 1] ?? ""))) return "list";
  if (form === "gerund") return first.endsWith("ing") ? "list" : "work";
  return DRASTIC.has(first) ? "either" : "work";
}

/** "Important: a.ts must not change", "Preview: do not write files": what follows may be a rule, or tell of the thing named. */
const LABELLED = /^([^:"'`\n]{1,80}):\s+([^\s"'`].*)$/s;
/** Comes before a rule without changing it: "make sure (that) you", "it is important that you", "I ask you". */
const RULE_OPENING =
  /^(?:please\s+)?(?:(?:make|be)\s+(?:very\s+)?(?:sure|certain|careful)|see\s+to\s+it|ensure|check|verify|confirm|take\s+care|remember|note|try|(?:keep|bear)\s+in\s+mind|it(?:'s|\s+is)\s+(?:very\s+|really\s+|absolutely\s+)?(?:important|essential|critical|crucial|vital|imperative|necessary)|i(?:'d|\s+would)?\s+(?:want|need|ask|request|insist|prefer|like))\s+(?:that\s+)?(?:(?:you|we)\s+(?=\S))?/i;
const NOT = "(?:do\\s+(?:any|every)thing\\s+(?:but|except)|(?:under\\s+no\\s+circumstances|on\\s+no\\s+account|at\\s+no\\s+(?:time|point))(?:\\s+(?:should|may|must|can|do)\\s+(?:you|we))?|do\\s+not|don't|dont|never|must\\s+not|mustn't|should\\s+not|shouldn't|may\\s+not)";
/** Every way to say "do not", up to the act. "You must not" needs an act of the job: "you should not see two dialogs" is a fault. */
const NEGATION = new RegExp(
  `^(?:${NOT}|cannot|can't|not\\s+to|refuse\\s+to|(?:you|we)(?:'re|\\s+are)\\s+not\\s+(?:(?:allowed|permitted|supposed)\\s+)?to` +
    `|(?:(?:you|we)\\s+(?:(?:must|should|may)(?:\\s+not|\\s+never|n't))|(?:i|we)\\s+(?:do\\s+not|don't)\\s+want(?:\\s+you\\s+to)?(?!\\s+to\\b))(?=\\s+(?:any|use|access|go|make|changes|edits|${[...ACT_KINDS.keys()].join("|")})\\b))\\s+`,
  "i",
);
const WITHOUT = /^(?:without|avoid(?:ing)?|refrain\s+from)\s+/i;

const DONE_FORMS = "changed:change modified:modify edited:edit touched:touch altered:alter overwritten:overwrite written:write renamed:rename deleted:delete removed:remove created:create updated:update pushed:push committed:commit installed:install uploaded:upload downloaded:download published:publish deployed:deploy merged:merge sent:send run:run executed:execute";
const STEMS: ReadonlyMap<string, string> = new Map(DONE_FORMS.split(" ").map((pair) => pair.split(":") as [string, string]));
const DONE_TO = `(?:(?:ever|again)\\s+)?(?:be(?:ing)?\\s+|get(?:ting)?\\s+)?(${[...STEMS.keys()].join("|")})\\b`;
const WANTED_SO = new RegExp(`^(?:i|we)\\s+(?:do\\s+not|don't)\\s+want\\s+(anything|(?:any\\s+|the\\s+)?files?)\\s+(?:to\\s+)?${DONE_TO}`, "i");
const MUST = "(?:should|must|may|shall|can|could|is\\s+to|are\\s+to|is|are|gets?)";
/** "Nothing may be changed", "files must not be edited", "changes are not allowed": without a doer. */
const PASSIVE = new RegExp(
  `^(?:(?:nothing|none\\s+of\\s+(?:the|my|these|those)\\s+\\w+|no\\s+(?:\\w+\\s+)?files?)\\s+${MUST}\\s+${DONE_TO}` +
    `|(?:(?:the|any|all|my|your|our|existing|these|those|source|other)\\s+)*(?:files?|anything|everything|code)\\s+${MUST}\\s*(?:not|never|n't)\\s+${DONE_TO}` +
    `|(?:(?:any|all|further|other|file)\\s+)*(?:changes|edits|writes|modifications|deletions|deletes)\\s+(?:to\\s+(?:\\S+\\s+){1,3})?(?:is|are)\\s+(?:strictly\\s+|absolutely\\s+)?(?:not\\s+(?:allowed|permitted|wanted|welcome|ok(?:ay)?|acceptable)|forbidden|prohibited|banned|off[- ]limits|unwanted))`,
  "i",
);
const NOT_ALLOWED = /allowed|permitted|wanted|welcome|ok|acceptable|forbidden|prohibited|banned|limits/i;
const PATH = "[\"'`]?(?:[\\w.-]+/)*[\\w-]*\\.?[\\w-]+(?:\\.\\w+|/)[\"'`]?";
/**
 * What each word adds to a rule about named files. A clause that holds any other word is not read
 * here, so nothing it says beside the names is passed over.
 */
const FILE_RULE_WORDS: ReadonlyMap<string, string> = new Map(
  Object.entries({
    write: "change changes changed changing edit edits edited editing modify modified modifying modification modifications touch touched touching alter altered altering update updated updating",
    delete: "delete deleted deleting deletion deletions remove removed removing",
    not: "not never no none nothing neither nobody cannot can't don't dont doesn't didn't won't mustn't shouldn't shan't avoid avoiding refrain stop forbid forbids forbidden prohibited banned hands limits scope bounds",
    only: "only just solely exclusively limit limited restrict restricted confine confined stick",
    except: "except excepting but than besides apart aside outside beyond minus exception",
    all: "anything everything file files all any other others",
    rest: "rest remainder else",
    hold: "leave leaves leaving let keep keeps keeping stay stays staying remain remains remaining",
    state: "untouched unchanged unmodified alone intact same left safe",
    apart: "no-go taboo spare ignore exclude excluding excluded omit skip freeze read-only",
    tells: "does did",
    look: "read looked viewed opened",
    may: "allowed permitted permission supposed okay ok acceptable welcome wanted tolerated may must should shall can could will",
    "": "do you we i you're we're it it's its this that that's these they there is are am be being get getting was were has have a an the and or nor of to in into within inside on for by from at ever single " +
      "either yours whatsoever though reading reference circumstances under account means case point time want need would i'd like prefer rather dare treat consider off out put as way with yourself your my our work kindly please astra anyone everyone , : ( )",
  }).flatMap(([role, list]) => [...words(list)].map((word) => [word, role] as const)),
);
/** "Steer clear of a.ts", "a.ts is off the table" */
const ASIDE_RE = /\b(?:(?:steer|stay|keep)\s+clear\s+of|forget\s+about|off\s+the\s+table)\b/i;
const JOINS_NAMES = words("and or nor , the file files either");
const STILL_A_NAME = words("for from of the to in file files");

/**
 * What a clause that names files and says nothing else rules about them, in one plain form: "only
 * a.ts may change" and "leave all files but a.ts alone" are the same rule. Null when any word stays
 * unread, or when it only tells what is.
 */
export function plainFileRule(written: string, ordered: boolean): string | null {
  const clause = written.replace(ASIDE_RE, "skip");
  // "Forbidden files: a.ts" speaks of a.ts, not of all files.
  const said = tokenize(clause).filter((t, i, all) => !(/^files?$/.test(t.word) && all[i + 1]?.word === ":"));
  const isName = (t: Token): boolean => isPath(t.word);
  const first = said.findIndex(isName);
  const last = said.findLastIndex(isName);
  if (first < 0 || !said.slice(first, last).every((t) => isName(t) || JOINS_NAMES.has(t.word))) return null;
  const around = said.filter((t, i) => (i < first || i > last) && !(t.word === "all" && said[i - 1]?.word === "at"));
  const roles = around.map((t) => FILE_RULE_WORDS.get(t.word));
  if (roles.includes(undefined)) return null;
  const has = (role: string): boolean => roles.includes(role);
  const says = (list: string): boolean => around.some((t) => words(list).has(t.word));
  const names = clause.slice(said[first]?.start, said[last]?.end);
  const nots = roles.filter((role) => role === "not").length;
  const act = has("delete") ? "delete" : says("change changes changed changing edit edits edited editing") ? "change" : "touch";
  // "Only with my permission" is about asking him.
  if (nots > 1 || (has("only") && says("permission")) || (has("delete") && has("write")) || (says("does did doesn't didn't") && !ordered && !says("rather prefer"))) return null;
  // "You may only read a.ts", "a.ts is only to be read"
  if (has("look")) return nots === 0 && has("only") && !has("hold") && says("may can must should to") ? `do not touch ${names}` : null;
  const keeps = has("hold") && (has("state") || says("leave as out be"));
  const isAll = has("all") || says("nothing none nobody");
  if (has("except")) {
    // The names have to be what is left out, not what is meant: "do not change b.ts but a.ts".
    const at = said.findLastIndex((t, i) => i < first && FILE_RULE_WORDS.get(t.word) === "except");
    const leavesOut = at >= 0 && said.slice(at + 1, first).every((t) => STILL_A_NAME.has(t.word)) && !has("only") && !has("rest");
    return leavesOut && isAll && (nots === 1) !== keeps ? `do not ${act} anything except ${names}` : null;
  }
  if (has("rest")) {
    const of = said.slice(0, first).filter((t) => !DETERMINERS.has(t.word) && !/^files?$/.test(t.word)).at(-1)?.word ?? "";
    return /^(?:of|in|to)$/.test(of) && (nots === 1 || keeps) ? `do not change the rest of ${names}` : null;
  }
  // "Allowed files: a.ts"
  if (nots === 0 && has("may") && !has("only") && said[first - 1]?.word === ":") return `do not ${act} anything except ${names}`;
  const within = has("write") ? says("in within inside to") : says("stay") && says("in within inside");
  if (nots === 0 && !says("reading reference") && (has("only") ? !has("hold") && !has("state") && !says("anything everything all any other") : (has("hold") || has("all")) && !has("state") && within && !has("may"))) return `do not ${act} anything except ${names}`;
  // "a.ts is not changed" tells what is; "make sure a.ts is not changed" and "a.ts is not to be changed" order it.
  const told = says("is are was were has") && !ordered && !has("may") && !says("to forbidden prohibited banned limits scope bounds read-only excluded");
  if (has("only") || told || (isAll && !/\b(?:anything|nothing|any)\s.*\b(?:in|of|to)\s/i.test(clause.slice(0, said[first]?.start)))) return null;
  const orders = nots === 1 ? has("write") || has("delete") || says("hands limits scope bounds") || (roles[0] === "not" && roles.every((role) => role === "not" || role === "")) : keeps || has("apart") || (ordered && has("state"));
  return orders ? `do not ${act} ${names}` : null;
}

/** What one says to have it kept: "we decided not to touch b.ts", "I didn't ask for that". */
const MEANT = "(?:want|need|like|allow|mean|sa[iy]|ask|expect|intend|prefer|plan|request|decid|agree|promis|lock|froz|protect|reserv|to\\b)";
/** "I never touched b.ts", "we haven't changed b.ts since May", "I changed something" */
export const TELLS_OF_THE_PAST = new RegExp(
  `^(?:i|we)\\s+(?:(?:(?:have|had)\\s+(?:not|never|already|just)|haven't|hadn't|did\\s+not|didn't)\\s+(?!${MEANT})\\w|(?:(?:have|had|never|just|already)\\s+)?(?!${MEANT})\\w+ed\\b)(?!.*\\b(?:leave|keep|not\\s+to|don't|should|must|only|instead|if|unless|until|more|too|also|again|as\\s+well|first|second|last|lines?)\\b)`,
  "i",
);

/** "The docs folder" and "the folder docs" are docs/, a path like any other. */
const nameFolders = (text: string): string =>
  text.replace(/(?<![\w./-])(?:the\s+|my\s+|our\s+)?(?:(?:folder|directory)\s+(?:named\s+|called\s+)?([\w.-]+)(?=\s+(?:is|are|must|may|should|can|has)\b|\W*$)|(?!(?:the|my|our|this|that|any|every|each|no|an?|other|whole|same|new|project|workspace|current|entire|source|of|in)\s)([\w.-]+)\s+(?:folder|directory))(?![\w/])/gi, (_all, after?: string, before?: string) => `${after ?? before ?? ""}/`);

/** What sets a file apart: "b.ts is taboo", "keep b.ts for Anna". */
const APART_RE =
  /\b(?:none of (?:your|my)|exception|reference|untouchable|sacred|taboo|no-go|final|frozen|locked|protected|off[- ]limits|read[- ]only|forbidden|prohibited|banned|hands|leave|leaving|keep|spare|ignore|exclude|omit|skip|freeze)\b(?! from\b)/;
/** "Fix only a.ts", "fix a.ts and that's it"; "just fix a.ts" says no more than "fix a.ts", and "replace only with just" names two texts. */
const ENDS_THERE_RE = /(?<!\b(?:with|by|to|into) )\b(?:only(?! (?:with|by|to|into)\b)|(?<!^)just|alone|exclusively|solely|nothing (?:more|else)|that(?:'s| is) (?:it|all))\b/;
const BARE_LEAVE_RE = /^(?:so\s+)?(?:leave|leaving|keep|spare|ignore|skip)(?:\s+(?:it|them|that|this))?(?:\s+(?:alone|be|out))?\W*$/i;
/** "The word Tom has to stay", "be careful with a.ts" */
const STAYS_RE = /^(?:please )?be (?:very |extra |really )?careful (?:with|about|around)\b|\b(?:must|should|shall|(?:has|have|needs?) to) (?:stay|remain|be kept)(?= (?:in|on|at|as|there|here|where|put)\b|$)/;
/** What an edit leaves alone by itself. "Only that word" is the one that the step before it names. */
export const ONLY_THAT_ONE = "(?:(?:only|just)\\s+(?:change\\s+)?|change\\s+(?:only|just)\\s+)(?:that|this)(?:\\s+(?:one\\s+)?(?:word|text|change|thing))?";
export const KEPT_ANYWAY = `(?:else|others?|${ONLY_THAT_ONE}|rest|existing|remaining|everything|comments?|formatt?ing|format|order|indentation|whitespace|endings)`;
/** How something looks that was left alone: "unchanged", "as it is". */
export const KEPT_STATE = "(?:exactly\\s+)?(?:as\\s+(?:it|they)\\s+(?:is|are|was|were)|as\\s+is|untouched|unchanged|intact|alone|the\\s+same|byte-identical|in\\s+place)\\b";
/** Words for the rest of a file. With any other word ("the other Anna") it may be about what the step changes. */
export const KEPT_THINGS =
  "(?:(?:the|its|their|all|any|every|other|existing|remaining|rest|others?|else|of|it|in|file|and|or|nothing|anything|everything|lines?|text|contents?|comments?|formatting|format|order|indentation|whitespace|endings|settings?|values?|sections?|keys?|entries|INI|JSON|YAML)\\b[\\s,]*)+";
/** "Keep the box tidy", "keep the server running": what the work is for. */
const AIMS = "(?:tidy|clean|neat|short|simple|small|lean|fast|quick|readable|consistent|working|running|alive|online|up|on|available|healthy|safe|secure|stable|current|fresh|updated|up[- ]to[- ]date|in (?:sync|order|shape)|organi[sz]ed|sorted|green)";
/** "Keep the greeting", "preserving the style": how a change is to be made. "Keep a backup" and "keep only x" are work. */
const KEEPS_THINGS_RE = new RegExp(`^(?:(?:and|but|while|please) )*(?:(?:keep|keeping|leave|leaving|preserve|preserving) (?!\\d|it [a-z]+$|.* (?:(?:mode|[a-z]+-only)\\b|${AIMS}(?:$| (?:and|but|while|when) ))|(?=.*\\b${KEPT_ANYWAY}\\b)${KEPT_THINGS}(?:${KEPT_STATE})?$)[a-z]|with (?:minimal|as few|no) [a-z]+(?: [a-z]+)*$)`, "i");
const KEEPS_WORK_RE = /^(?:(?:and|but|please) )*(?:keep|leave) (?:an?|only|just) /;
const NOT_TO_CHANGE_RE = /\b(?:not|never|no|n't|nothing|nobody|neither|cannot|avoid|stop|refrain|without|except|but|only|just|rather|instead|permission)\b.*?\b(?:chang|edit|modif|touch|alter|updat|delet|remov|overwr|rewr|renam)\w*/;

/**
 * Whether a clause no reader above understood still sounds like a limit on files: "b.ts is taboo",
 * "do anything but touch b.ts", "so leave it". Such a clause is asked about. "Fix a.ts" with more
 * behind it is work, and "b.ts does not compile" tells of a fault.
 */
export function mayBeRule(clause: string): boolean {
  if (TELLS_OF_THE_PAST.test(plainApostrophes(clause))) return false;
  const said = tokenize(plainApostrophes(clause).replace(QUOTED, (quoted) => (isPath(quoted.slice(1, -1)) ? quoted : "")));
  const all = said.map((t) => t.word).join(" ");
  if (KEEPS_WORK_RE.test(all)) return false;
  if (STAYS_RE.test(all) || KEEPS_THINGS_RE.test(all)) return true;
  const name = said.findIndex((t) => isPath(t.word));
  if (name < 0) return BARE_LEAVE_RE.test(clause.trim());
  // "Bug: cannot delete files in a.ts": `readBan` has judged the label.
  if (said.slice(0, name).some((t) => t.word === ":")) return false;
  // What names a file says nothing itself: "docs/offline-only.md".
  const around = said.filter((t) => !isPath(t.word)).map((t) => t.word);
  const unread = around.filter((w) => !FILLERS.has(w) && (!FILE_RULE_WORDS.has(w) || w === "read-only"));
  const words = around.join(" ");
  const lead = readLead(clause);
  if (lead === "none") {
    if (unread.length > 3 || /\b(?:does|did|doesn't|didn't|was|were|wasn't|weren't|need\w*|necessary)\b/.test(words)) return false;
    return APART_RE.test(words) || NOT_TO_CHANGE_RE.test(words) || (unread.length === 0 && /\b(?:only|alone|solely|exclusively|stays?|remains?)\b/.test(words));
  }
  return lead !== "look" && unread.length <= 1 && ENDS_THERE_RE.test(words);
}

const LEFT_STATE = "(?:untouched|unchanged|unmodified|alone|intact|the\\s+same|as[\\s-]+is|(?:as|like|the\\s+way)\\s+(?:it|they)\\s+(?:is|are|was|were)|byte[\\s-]+identical)";
/** "a.ts must stay unchanged", "off limits: a.ts", "change nothing else": prohibitions without a "not". */
const MUST_STAY = new RegExp(`^(.+?)\\s+(?:(?:must|should|shall|(?:has|have|needs?|is|are)\\s+to)\\s+(?:stay|remain|be\\s+(?:left|kept))|stays?|remains?)\\s+(?:completely\\s+|exactly\\s+)?${LEFT_STATE}\\W*$`, "i");
const HANDS_OFF = new RegExp(
  `^(?:(?:off[- ]limits|read[- ]only(?=\\s*:)|hands\\s+off|(?:stay|keep)\\s+(?:away\\s+from|out\\s+of|off))\\s*:?\\s+(?=(.+))|(?:protect|preserve|not(?:\\s+(?:in|on|to))?)\\s+(?=(${PATH}(?:\\s*(?:,|and|or|&)\\s*${PATH})*)\\W*$))`,
  "i",
);
const NOTHING_ELSE = /^(?:and\s+)?(?:(?:only\s+)?(?:chang|touch|edit|modify|alter|updat|fix|mak|do)(?:e|ing)?\s+|just\s+|with\s+)?(?:nothing\s+else|no\s+other\s+files?|no\s+(?:other|further|more|additional|extra)\s+(?:changes?|edits?|modifications?))\W*$|^(?:and\s+)?(?:nothing\s+else\s+(?:changes|(?:is|gets|may|must|should|can|has\s+to)\s+(?:(?:be|get)\s+)?(?:chang(?:ed?|ing)|touched|edited|modified))|(?:everything\s+else|(?:all\s+)?the\s+rest)\s+(?:(?:must|should|has\s+to)\s+)?(?:stays?|remains?))\W*$/i;

const THESE_RE = /\b(?:(?:all|both|each|any)\s+(?:of\s+)?)?(?:these|those|this|the\s+following|both)(?:\s+(?:following\s+)?(?:files?|ones?|paths?))?\b/i;
/** "Leave these files alone: a.ts, b.ts": the names behind the colon are what "these files" are. */
export function nameThese(clause: string): string {
  const [, said = "", names] = LABELLED.exec(clause.trim()) ?? [];
  if (names === undefined || !THESE_RE.test(said)) return clause;
  const listed = tokenize(names);
  return listed.some((t) => isPath(t.word)) && listed.every((t) => isPath(t.word) || JOINS_NAMES.has(t.word)) ? said.replace(THESE_RE, () => names.replace(/[.!\s]+$/, "")) : clause;
}

/** "Deleting files is not allowed", "commands are forbidden": said of the act, and to nobody. */
const NOT_ALLOWED_RE = /^(\w+)\b(.*?)\s+(?:is|are)\s+(?:strictly\s+|absolutely\s+)?(?:not\s+(?:allowed|permitted|wanted|welcome|ok(?:ay)?|acceptable)|forbidden|prohibited|banned|off[- ]limits|taboo|unwanted)\W*$/i;
/** "You may read b.ts but not change it" */
const BUT_NOT_RE = /^(?:you|we)\s+(?:may|can)\s+(?:only\s+)?\w+\s+(?:at\s+)?(.+?)\s*,?\s+but\s+(?:(?:must|may|should)\s+)?not\s+(\w+)\s+(?:it|them)\W*$/i;

/**
 * The same prohibition in its plainest form, "do not ..." or "without ...", whatever leads up to it:
 * "make sure you don't", "you are not allowed to", "a.ts must not be changed". Any other clause is
 * returned as it is.
 */
function plainProhibition(clause: string): string {
  const said = nameFolders(plainApostrophes(clause)).trim().replace(/^please\s+|,?\s+please\W*$/gi, "").replace(/\b(is|are)n't\b/gi, "$1 not").replace(/\b(?:is|are)\s+not\s+to\s+(?=be\b)/gi, "must not ");
  const opening = RULE_OPENING.exec(said)?.[0] ?? "";
  const rest = said.slice(opening.length);
  // "Make sure you can't edit it offline" is about what the product lets people do.
  if (opening && /^can(?:not|'t)\s/i.test(rest)) return clause;
  if (WITHOUT.test(rest)) return spellOutActs(rest.replace(WITHOUT, "without "));
  const files = plainFileRule(rest, opening !== "");
  if (files !== null && (!(NEGATION.test(rest) || LEAVE.test(rest)) || /\s(?:except|the\srest\sof)\s/.test(files))) return files;
  const wanted = WANTED_SO.exec(rest);
  if (wanted) return `do not ${STEMS.get((wanted[2] ?? "").toLowerCase()) ?? "change"} ${wanted[1] ?? "anything"}${rest.slice(wanted[0].length)}`;
  if (NOTHING_ELSE.test(rest)) return "do not change anything else";
  const kept = MUST_STAY.exec(rest) ?? HANDS_OFF.exec(rest);
  if (kept) return `do not change ${kept[1] ?? kept[2] ?? ""}`;
  const [, verb = "", object = ""] = NOT_ALLOWED_RE.exec(rest) ?? /^no\s+(\w+ing)\b(.*)$/is.exec(rest) ?? [];
  if (ACT_KINDS.has(verb.toLowerCase())) return `do not ${verb}${object || " anything"}`;
  if (/^(?:commands?|scripts?)$/i.test(verb)) return `no ${verb}`;
  const [, read, act] = BUT_NOT_RE.exec(rest) ?? [];
  if (read !== undefined && act !== undefined) return `do not ${act} ${read}`;
  const subject = readSubject(rest);
  if (subject !== null && typeof subject === "object") return subject.ban;
  const nothing = NOTHING.exec(rest);
  if (nothing && ACT_KINDS.has((nothing[1] ?? "").toLowerCase())) return `do not ${nothing[1] ?? ""} anything${nothing[2] ?? ""}`;
  return NEGATION.test(rest) ? spellOutActs(rest.replace(NEGATION, "do not ")) : LEAVE.test(rest) ? rest : clause;
}

/** "Change nothing", "delete nothing in docs/" */
const NOTHING = /^(\w+)\s+nothing\b(?!\s+(?:else|to|into|with|by|as)\b)(.*)$/is;
const SUBJECT_MUST = /^((?:[\w./'-]+\s+){0,6}?[\w./'-]+)\s+(?:must|should|shall|may)(?:(?:\s+(?:not|never)|n't)\s+|(?<=^(?:nobody|no\s+one)\s+\w+)\s+)(?:be\s+(?:able|allowed)\s+to\s+)?(\S.*)$/is;
const DONE_OR_CHANGE = new RegExp(`^(?:${DONE_TO}|change(?=\\W*$|\\s+(?:in|during|for|when|if)\\b))(.*)$`, "is");
const WORKERS = new Set([...TASK_THINGS, ...SESSION_NOUNS, ...WORK_AFTER_NOUN, ...words("change changes edit edits nobody one astra agent assistant ai")]);

/**
 * "The API must not be changed" and "this step must not delete files" are rules, "the page must not
 * delete files" is how the product is to behave. Null when nothing must not be done.
 */
function readSubject(plain: string): { readonly ban: string } | "told" | "unclear" | null {
  const [, who = "", what = ""] = SUBJECT_MUST.exec(plain) ?? [];
  const named = tokenize(who).map((t) => t.word);
  const head = named.at(-1) ?? "";
  // "Add a command that must not change anything", "fix a.ts so b.ts must not change": no subject of a sentence.
  if (/^(?:|you|we)$/.test(head) || (named.length > 1 && (isVerb(named[0] ?? "") || named.some((w) => SUBORDINATORS.has(w) || RELATIVES.has(w))))) return null;
  const done = DONE_OR_CHANGE.exec(what);
  if (done && !/^(?:nobody|one)$/.test(head)) return { ban: `do not ${STEMS.get((done[1] ?? "").toLowerCase()) ?? "change"} ${who}${done[2] ?? ""}` };
  if (!ACT_KINDS.has(tokenize(what)[0]?.word ?? "")) return null;
  if (/^(?:it|they|these|those)$/.test(head)) return "unclear";
  return WORKERS.has(head) ? { ban: `do not ${what}` } : isProductThing(head) ? "told" : "unclear";
}

/** What opens a sentence before its comma: when, where or under what condition the rest holds. */
const CIRCUMSTANCE = /^((?:on|in|at|with|under|during|upon|after|before|if|when|whenever|unless|once|until|while|as\s+soon\s+as|in\s+case)\s[^,]*),\s+(.+)$/is;
export function splitCircumstance(sentence: string): { readonly circumstance: string; readonly clause: string } {
  const m = CIRCUMSTANCE.exec(sentence.trim());
  return { circumstance: m?.[1] ?? "", clause: m?.[2] ?? sentence };
}

/**
 * How "nothing should be written" is meant; null when the clause says no such thing. "On cancel",
 * "by the export", "twice" and "when it fails" speak of the product, which does those things later;
 * said on its own it may as well be a rule for this mission.
 */
function readPassive(plain: string, opening: string): "told" | "unclear" | null {
  const ordered = RULE_OPENING.exec(plain)?.[0] ?? "";
  const rest = plain.slice(ordered.length);
  const passive = PASSIVE.exec(rest);
  if (!passive) return null;
  // "Nothing gets written to the log" tells of a fault, unless it is what the owner asks for.
  if (!ordered && /\s(?:is|are|gets?)(?:n't|\s+(?:not|never))?\s+(?:being\s+)?(?:\w+ed|(?:over)?written|sent|run)\b/i.test(passive[0]) && !NOT_ALLOWED.test(passive[0]))
    return /^no/i.test(passive[0]) && !/\w/.test(rest.slice(passive[0].length)) ? "unclear" : "told";
  return passiveIsTold(rest.slice(passive[0].length), opening) ? "told" : "unclear";
}

/** "On cancel, nothing should be written": how the product is to behave, which is no rule for this work. */
export function tellsOfTheProduct(sentence: string): boolean {
  const { circumstance, clause } = splitCircumstance(sentence);
  const plain = plainApostrophes(clause).trim();
  return (readPassive(plain, circumstance) ?? readSubject(plain)) === "told";
}

function passiveIsTold(rest: string, opening: string): boolean {
  const behind = tokenize(rest).map((t) => t.word).filter((w) => !FILLERS.has(w) && w !== "all" && w !== ",");
  if (behind.length > 0 && !behind.some(isPath)) return !behind.every((w) => PREPOSITIONS.has(w) || isWorkThing(w) || LOOK_NOUNS.has(w) || DETERMINERS.has(w) || /^(?:else|except|outside)$/.test(w));
  if (behind.some((w) => SUBORDINATORS.has(w) || w === "by")) return true;
  const before = tokenize(opening).map((t) => t.word);
  return CIRCUMSTANCE.test(`${opening}, x`) && !before.some((w) => SESSION_NOUNS.has(w) || isWorkThing(w));
}

/** "Don't break anything", "without losing any changes": how every job is to be done. */
const CAUTION =
  /^(?:do\s+not|without)\s+(?:los(?:e|ing)\s+(?:anything|(?:any|the|my)\s+(?:changes|edits))\b|(?:break|mess(?:ing)?\s+up|ruin|corrupt|damag|wreck|destroy|caus|introduc)(?:e|ing)?\s+(?:up\s+)?(?:anything|everything|things?|it|the\s+(?:build|app|repo|code|project)|any\s+(?:bugs?|errors?|issues?|problems?|regressions?))$)/i;
const CONDITION_THEN_NOT = new RegExp(`^(?:if|when|whenever|unless|once)\\s[^,]*\\s${NOT}\\s+(?:${[...ACT_KINDS.keys()].join("|")})\\b`, "i");
const REMINDER = /^do\s+not\s+(?:forget|fail|neglect|omit|miss|skip)\b/i;
/** "Don't forget the capital letters" names no work, only what to look out for. */
const REMINDS_OF = /^do\s+not\s+(?:forget|neglect|omit|miss)\s+(?:the|my|our|your|any)\s/i;

const LEAVE = new RegExp(`^(?:please\\s+)?(?:while\\s+)?(?:leaving|leave|keeping|keep)\\s+(.+?)\\s+${LEFT_STATE}\\b`, "i");
/** "b.ts and c.ts untouched": the end of such a list. */
export const LEFT_AS_IS = new RegExp(`^(?!(?:leave|keep)\\b)[^,]*\\s${LEFT_STATE}$`, "i");

/** Programs that are named without a verb: "no curl", "do not use blender". */
const PROGRAM = "(?:npm\\s+test|git\\s+reset|npm\\s+run|blender|unity|unrealbuildtool|ubt|unrealeditor(?:-cmd)?|build\\.sh|curl|wget|dotnet\\s+(?:build|test))";
const NO_THINGS = new RegExp(`^(?:please\\s+)?no\\s+(?:(deletes?|deletions?)|(?=(?:(?:local|shell|external|npm|other|further|more)\\s+)?(?:scripts?|commands?)\\b|${PROGRAM}\\b))(.*)$`, "i");
/** What a mission could use or make: "no git", "no online services", "no new files". */
const USED_THINGS = words(
  "git npm yarn pnpm pip docker sudo shell terminal online cloud server servers telemetry external third-party remote command commands script scripts program programs " +
    "service services request requests dependency dependencies package packages library libraries deployment deployments new",
);
/** "No commits", "no git push": acts and things that nothing here can see. "No rush" and "no file was found" forbid nothing. */
function limitsByNo(plain: string): boolean {
  const said = tokenize(/^(?:use\s+)?no\s+(.+)$/i.exec(plain)?.[1] ?? "").map((t) => t.word);
  return said.length <= 4 && !said.some((w) => FINITE.has(w) || TOLD.has(w) || w === "need") && said.some((w) => USED_THINGS.has(w) || [w, w.replace(/s$/, ""), w.replace(/es$/, "")].some((act) => ACT_KINDS.has(act)));
}
/** "Report only", "just an analysis": whether that rules out changes, only the owner can say. */
const ONLY_THAT = /^(?:(?:just\s+)?an?\s+)?(?:report|review|analysis|audit|summary|explanation|answer|plan)\s+only$/i;
/** What limits the work in words of its own. Nothing here can hold these, so the owner is asked; for lines a step has to say which. */
const LIMITS_THE_WORK = new RegExp(
  "^(?!.*\\blines?\\b)(?:" + [
    "(?:(?:just|only|this\\s+is)\\s+)*(?:a\\s+)?dry[\\s-]run(?:\\s+only)?$",
    "stay\\s+(?:on|with|local)\\b",
    "(?:always\\s+)?(?:ask|check\\s+with|confirm\\s+with|consult)\\s+(?:me\\s+)?(?:first\\s+)?before\\b",
    `(?:i|we)\\s+(?:(?:do\\s+not|don't)\\s+want\\s.*${PATH}\\s|(?:need|want)\\s.*\\s${LEFT_STATE}$)`,
    `(?:nothing|only|nobody|no\\s+\\w+)\\s.*\\b(?:may|must|should|shall)\\s+(?:change|${DONE_TO})`,
    "(?:change|edit|touch|modify|update)\\s+(?:at\\s+most|no\\s+more\\s+than|only)\\s+(?:one|two|three|\\d+)\\s+(?:files?|things?)$",
    "only\\s+(?:access|visit|contact|connect\\s+to|talk\\s+to|(?:fetch|download)\\s+from)\\s",
    `(?=.*\\s(?:as|like|the\\s+way)\\s+(?:it|they)\\s+(?:is|are|was|were)$).*${PATH}\\s`,
    "keep\\s.*\\slocal$",
    ".*\\b(?:not|never|nothing|\\w+n't)\\b.*\\b(?:leaves?\\s+(?:this|my|the)\\s+(?:machine|computer|pc|device|laptop|network|house)|(?:go|goes|get|gets|sent|uploaded|end\\s+up|put)\\s+(?:\\w+\\s+)?(?:to|on|onto|in|into|over)\\s+(?:the\\s+|a\\s+)?(?:cloud|internet|web|network|servers?))\\b",
    ".*\\b(?:not|never|nothing|\\w+n't)\\b.*\\blos(?:e|es|ing|t)\\b.*\\b(?:files?|data|documents?|photos?|pictures?)\\b",
    `(?=.*${PATH})(?:.*\\bask(?:ing)?\\s+me\\b|.*\\bmy\\s+(?:permission|approval|ok(?:ay)?|consent)\\b)`,
    ".*\\s(?:is|are)\\s+off[- ]limits$",
    `(?:keep\\s+${PATH}|${PATH}(?:\\s+(?:is|are)\\s+(?:protected|locked|frozen)|\\s*:\\s*hands\\s+off))$`,
  ].join("|") + ")",
  "i",
);
const PROGRAM_NAMED = new RegExp(`\\b${PROGRAM}\\b`, "i");

/** What one clause of a goal forbids; null when it forbids nothing. */
export function readBan(said: string, before = "", labels = 0): Ban | null {
  // Each label is read with all that stands behind it.
  if (labels > 8) return DOUBT;
  const sentence = nameThese(said);
  const ban = readUnlabelled(sentence, before);
  const [, label = "", labelled] = ban === null ? (LABELLED.exec(sentence.trim()) ?? []) : [];
  const under = labelled === undefined ? null : readBan(labelled, before, labels + 1);
  if (under === null) return ban;
  // "Fix the exporter: no files may be overwritten" is one job, and "bug: cannot read x" tells of a fault.
  const named = tokenize(label).map((t) => t.word);
  if (JOB_VERBS.has(named[0] ?? "") || BUILD_VERBS.has(named[0] ?? "") || /^can(?:not|['\u2019]t)\s/i.test(labelled ?? "")) return null;
  const reading = readLabel(named);
  // What a part of the product is to do has no say over a file of this workspace.
  return reading === "rule" ? under : reading === "mention" && !tokenize(labelled ?? "").some((t) => isPath(t.word)) ? null : DOUBT;
}

function readUnlabelled(sentence: string, before: string): Ban | null {
  const { circumstance, clause } = splitCircumstance(sentence);
  const opening = circumstance || before;
  if (TELLS_OF_THE_PAST.test(plainApostrophes(clause))) return null;
  if (/^not\s/i.test(clause) && before) {
    // "The error is in b.ts, not in a.ts" tells; "fix the app, not the tests" leaves something out.
    if (readLead(before) === "none" && !/^(?:any|every|all)/i.test(before)) return null;
    if (tokenize(clause).slice(1).every((t) => !isPath(t.word) && (WORK_THINGS.has(t.word) || DETERMINERS.has(t.word) || t.word === "in"))) return DOUBT;
  }
  const said = plainProhibition(clause);
  if (REMINDS_OF.test(said)) return DOUBT;
  if (REMINDER.test(said) || CAUTION.test(said)) return null;
  if (TAKES_BACK.test(clause)) return DOUBT;
  // "If a.ts exists do not overwrite it": the comma is missing, and the rule holds only then. "Do not just fix a.ts" wants more.
  if (CONDITION_THEN_NOT.test(said) || /^do\s+not\s+(?:only|just|merely|simply)\s/i.test(said)) return DOUBT;
  const left = LEAVE.exec(said);
  if (left) return { acts: [changing(left[1] ?? "")], form: "thing" };
  const plain = plainApostrophes(clause).trim().replace(/^please\s+|,?\s+please$/gi, "");
  // What is said of named files alone has been read already.
  const passive = said !== clause && /^do not \w+ /.test(said) && plain.includes(said.replace(/^do not \w+ /, "")) && tokenize(said).some((t) => isPath(t.word)) ? null : readPassive(plain, opening);
  const told = passive ?? readSubject(plain.replace(RULE_OPENING, ""));
  if (told === "told" || told === "unclear") return told === "told" ? null : DOUBT;
  const noChanges = readNoChangesClause(said, opening);
  if (noChanges?.reading === "unclear" || allowsNoChange(said) || CANT_CHANGE.test(plain) || ONLY_THAT.test(plain)) return DOUBT;
  // "No functional changes" and "do not change the logic" are the same limit.
  const kind = /^no\s+(\w+)\s+changes?\b/i.exec(said)?.[1];
  if (noChanges === null && kind !== undefined) return { acts: [changing(`the ${kind}`)], form: "thing" };
  const no = NO_THINGS.exec(said);
  if (no) return { acts: [{ kind: no[1] ? "delete" : "command", deletions: "kept", object: (no[2] ?? "").replace(/^\s+of\s/i, "").trim() }], form: "thing" };
  const acts = noChanges?.reading === "rule" ? [changing(noChanges.object)] : [];
  const lead = /^(?:do\s+not|(without)|skip)\s+/i.exec(said);
  if (lead) {
    const behind = said.slice(lead[0].length);
    acts.push(...prohibitedActs(noChanges ? behind.replace(new RegExp(`(?:\\b(?:any|the|a|my|your|our|all|other|more|further)\\s+)*\\b${WRITE_NOUNS}`, "gi"), " ") : behind));
    if (acts.length === 0 && (PROGRAM_NAMED.test(behind) || /^skip/i.test(said))) acts.push({ kind: "command", deletions: "kept", object: behind.replace(/^us(?:e|ing)\s+/i, "") });
  }
  if (acts.length === 0 && (!lead || noChanges !== null)) return LIMITS_THE_WORK.test(plain) || limitsByNo(plain) ? DOUBT : null;
  return { acts, form: lead?.[1] ? "gerund" : lead ? "verb" : "thing" };
}

/** "Actually, don't": it may take back all that stands before it. */
const TAKES_BACK = /^(?:(?:actually|no|or|rather|but|and|oh|wait|please)\b[\s,]*)*do(?:n['\u2019]?t|\s+not)(?:\s+do\s+(?:it|that|this|so))?\W*$/i;
/** "You can't change anything" may be told of a program as well. */
const CANT_CHANGE = new RegExp(`^(?:you|we)\\s+can(?:not|'t)\\s+(?:edit|modify|change|touch|delete|write)\\s+(?:anything|(?:any\\s+)?files?|${PATH})\\W*$`, "i");

/** "No need to change anything" may be a rule or only a hint, unless it names one thing that can stay. */
function allowsNoChange(clause: string): boolean {
  const said = /^(?:there(?:'s|\s+is)\s+)?no\s+need\s+to\s+(.+)$|^you\s+(?:do\s+not|don't)\s+(?:need|have)\s+to\s+(.+)$/i.exec(plainApostrophes(clause).trim());
  const act = prohibitedActs(said?.[1] ?? said?.[2] ?? "")[0];
  return act?.kind === "write" && readWriteScope(act.object) === "all";
}

const OUTSIDE =
  /^(?:(?:to|in|on)\s+)?(?:(?:any|the)\s+)?(?:(?:anything|anywhere|files?|code)\s+)?(?:outside(?:\s+of)?|beyond|besides|apart\s+from|aside\s+from|other\s+than|except(?:\s+(?:for|to|in))?|but)\b/i;

/** "(anything) outside src/": what is named is what may change. */
export function namesTheException(object: string): boolean {
  return OUTSIDE.test(object.trim());
}

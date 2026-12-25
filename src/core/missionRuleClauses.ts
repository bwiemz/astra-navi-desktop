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

export interface NoChangesReading {
  readonly reading: PhraseReading;
  /** What must not change, as written ("to config.json"). Empty when nothing is named. */
  readonly object: string;
  /** True for "no changes outside src/": the named files are the ones that may change. */
  readonly outside: boolean;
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
const FLAG_NOUNS = words("flag option setting switch toggle");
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
  return text.replace(/(?<=\p{L})[\u2019\u02bc](?=\p{L})/gu, "'");
}

const QUOTED =
  /"[^"\n]*"|`[^`\n]*`|\u201c[^\u201d\n]*\u201d|\u2018[^\u2019\n]*\u2019|(?<![\p{L}\p{N}])'[^'\n]+'(?![\p{L}\p{N}])/gu;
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

/** "Stay in `read-only`" and "rule: `no changes`" use the term; "show `no changes`" and "title: `no changes`" speak of it. */
function usesQuotedTerm(site: Site): boolean {
  const next = site.tail.find((t) => !FILLERS.has(t.word))?.word ?? "";
  // With a noun after it the term is an adjective, and the clause reads as it would without quotes.
  if (next && !PREPOSITIONS.has(next) && !PREDICATES.has(next) && !DETERMINERS.has(next)) return true;
  if (site.determined || next === "as" || PREDICATES.has(next)) return false;
  if (site.link === ":" && !site.outer.every((w) => RULE_NOUNS.has(w) || MODE_NOUNS.has(w) || FILLERS.has(w) || isWorkThing(w) || w === "important")) return false;
  return site.lead.every((w, i) =>
    isWorkThing(w) || PREPOSITIONS.has(w) || DETERMINERS.has(w) || BE.has(w) || (i === 0 && (STATE_VERBS.has(w) || LOOK_VERBS.has(w) || /^mak(?:e|ing)$/.test(w))),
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

const isPath = (word: string): boolean => /[/\\]|\.[a-z0-9]{1,10}$|^\./.test(word);

const clauseOf = (text: string, opening: string): Clause => ({ text, tokens: tokenize(text), opening: tokenize(opening).map((t) => t.word) });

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
    if (/^mak(?:e|ing)$/.test(word) && own[i + 1] === "sure") continue;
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
  const belongsAhead = (word: string): boolean => DETERMINERS.has(word) && (nounAhead || !/^(?:this|that|these|those|all|any|some|each)$/.test(word));
  const determiner = lead[lead.length - 1] ?? "";
  const determined = lead.length > 0 && belongsAhead(determiner);
  if (determined) lead.pop();
  // "Fix all the read-only fields" has two; in "make this a read-only session" the first one is the object.
  while (determined && /^(?:all|any|some|each|no)$/.test(lead[lead.length - 1] ?? "")) lead.pop();
  return {
    link: before[at - 1] ?? "",
    outer: before.slice(0, Math.max(0, at - 1)),
    first: own[0] ?? "",
    lead,
    determined,
    definite: determined && !/^(?:a|an|any|some|no|each|every)$/.test(determiner),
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
  if (READ_VERBS.has(verb)) return "rule";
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
  return /^(?:until|till|before)$/.test(site.tailLink) && /^(?:i|we|you)$/.test(site.afterTailLink);
}

/** A comma or a new line put a condition in front: "If the tests pass, make no changes". */
export function opensCondition(clause: string): boolean {
  const text = clause.trim();
  if (/^if\s+(?:possible|you\s+can|at\s+all\s+possible)$/i.test(text)) return false;
  return /^(?:if|unless|whenever|once|in\s+case|when(?!\s+\w+ing\b))\b/i.test(text);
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
  if (noun === null) return { noun: endsRun(first) || isVerb(first) || /^(?:on|enabled|active)$/.test(first) ? "none" : "other", rest: tail };
  // "Read-only review docs" may be a page of docs, or an order without a stop.
  if (noun === "product" && isVerb(first) && end === 2 && WORK_THINGS.has(second)) return { noun: "other", rest: tail.slice(end) };
  if (end === 1 && FLAG_NOUNS.has(first)) {
    // A flag is a part of the product unless it is switched on for this work.
    if (/^(?:on|enabled|active|set)$/.test(second)) return { noun: "mode", rest: tail.slice(2) };
    return { noun: /^(?:with|use|using|under|follow|respect)$/.test(governor) ? "mode" : "product", rest: tail.slice(1) };
  }
  return { noun, rest: tail.slice(end) };
}

/** "This session", "everything"; "it" and "this" may point at anything. */
const namesJob = (word: string): boolean => TASK_THINGS.has(word) && !/^(?:it|this|that|these|those|they|them)$/.test(word);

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

  const settle = (reading: PhraseReading): PhraseReading => {
    if (reading !== "rule") return reading;
    return noun !== "other" && !conditionalTail(site) && tailFitsRule(rest, isJobNoun(noun)) ? "rule" : "unclear";
  };

  const { clause, subject } = instructionOf(site.lead);
  const verb = clause[0] ?? "";
  const last = clause[clause.length - 1] ?? "";
  if (NEGATIONS.has(verb) || (verb === "do" && clause[1] === "not")) {
    // Not leaving the mode is keeping it; not using, adding or breaking it sets no rule.
    const act = clause.slice(verb === "do" ? 2 : 1);
    const leaves = LEAVE_VERBS.has(act[0] ?? "") && !keepsAs(act);
    return leaves || (/^(?:turn|switch)$/.test(act[0] ?? "") && act[1] === "off") ? settle("rule") : "mention";
  }
  if ((LEAVE_VERBS.has(verb) && !keepsAs(clause)) || (/^(?:turn|switch)(?:ing)?$/.test(verb) && clause.includes("off"))) return "mention";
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
  const object = named.length > 0 ? named : clause.slice(1).filter((w) => /^(?:this|that|these|those|all)$/.test(w));
  if (EITHER_VERBS.has(verb)) {
    return /^(?:set|apply)$/.test(verb) && object.length > 0 && object.every((w) => TASK_THINGS.has(w)) ? settle("rule") : "unclear";
  }
  if (STATE_VERBS.has(verb) || LEAVE_VERBS.has(verb)) {
    if (amidFault || (subject !== "" && /^(?:work|run|operate)$/.test(verb))) return "unclear";
    if (!object.every((w) => isWorkThing(w) || SESSION_NOUNS.has(w))) return "unclear";
    // "Run the offline-only build" may name one of the product's; "do an offline-only build" is this job.
    if (noun === "act_or_result" && site.definite) return "unclear";
    return isJobNoun(noun) && /^(?:use|using|follow|following)$/.test(verb) ? "unclear" : settle("rule");
  }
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
  const joined = /^(?:and|or)$/.test(site.link) && isVerb(contentOf(site.outer)[0] ?? "");
  if (site.determined) return joined ? "mention" : "unclear";
  // "Fix login, offline-only mode and dark theme" is a list of things to fix.
  const goesOn = isVerb(site.afterTailLink) || /^(?:no|not|never|don't|without|please|also|then|(?:offline|read)-only)$/.test(site.afterTailLink);
  if (joined || (/^(?:and|or)$/.test(site.tailLink) && !goesOn)) return "unclear";
  if (site.link === ":" && site.outer.some((w) => BUILD_VERBS.has(w) || SHOW_VERBS.has(w))) return "mention";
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
    if (CALLED_FOR.has(next())) return settle(coversAll(tail.slice(at + 1)) ? "unclear" : "mention");
    if (!DONE.has(next())) return settle(DEONTIC.has(auxiliary) && !TOLD.has(next()) ? "unclear" : "mention");
    // "The button does nothing, no changes are written" says what happens, not what to do.
    if (lead.length === 0 && !ordered && !DEONTIC.has(auxiliary) && !ALLOWED.has(next())) return settle("unclear");
    at += 1;
  } else {
    while (isAdverb(next()) && !/^(?:only|just|simply)$/.test(next())) at += 1;
    if (TOLD.has(next())) return settle("mention");
    if (CALLED_FOR.has(next())) return settle(coversAll(tail.slice(at + 1)) ? "unclear" : "mention");
    if (DONE.has(next())) at += 1;
    // "Use no changes as the default"
    else if (next() === "as") return settle("mention");
    else if (PRODUCT_NOUNS.has(next()) || FLAG_NOUNS.has(next()) || (MODE_NOUNS.has(next()) && next() !== "work")) return settle(STATE_VERBS.has(last) ? "unclear" : "mention");
    else if (next() === "to" && !MAKE_VERBS.has(last) && CHANGE_VERBS_AFTER_TO.has(tail[at + 1]?.word ?? "")) return settle("mention");
    // "No changes show up", "no edits stick": what the changes do. "No changes, fix a.ts" goes on with the work.
    else if (lead.length === 0 && (SHOW_VERBS.has(next()) || STATE_VERBS.has(next())) && !READ_VERBS.has(next())) return settle("unclear");
  }
  while (FILLERS.has(next()) && !/^(?:only|just|simply)$/.test(next())) at += 1;
  objectFrom = at;

  // "Write an entry: no changes in this release" may dictate the text or set the rule.
  if (lead.length === 0 && site.link === ":" && site.outer.some((w) => BUILD_VERBS.has(w) || SHOW_VERBS.has(w))) return settle("unclear");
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
    const subject = contentOf(lead.slice(0, -1));
    if (subject.length === 0) return settle("rule");
    return settle(isVerb(subject[0] ?? "") && last.endsWith("ing") ? "rule" : "unclear");
  }
  const ahead = lead.slice(0, -1);
  if (TELLS_OF_OTHERS.has(last)) {
    // "Do a run that makes no changes" may be this very run; "this needs no changes", the owner's wish.
    const here = frame === "open" ? ahead.length === 0 : /^(?:needs|requires)$/.test(last) && ahead.every((w) => TASK_THINGS.has(w));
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
/** "No other changes" limits the work without banning it, so it can only be asked about. */
const NO_CHANGES = new RegExp(
  `\\b(?:no|zero)\\s+(?:(files?|actual|(?:other|further|more|additional|extra|unrelated|code|source))\\s+)?${WRITE_NOUN}\\b(?:\\s*(?:,|/|or|and|nor)\\s*(?:no\\s+|any\\s+)?${WRITE_NOUNS})*`,
  "gi",
);
const NO_CHANGES_LIMITED = /^(?:no|zero)\s+(?:other|further|more|additional|extra|unrelated|code|source)\s/i;

/** Told to whoever does the job. "You can't edit it" more often describes a fault than sets a rule. */
export const SUBJECT_LED_NOT =
  "(?:you|we)\\s+(?:must|should|may)(?:\\s+not|\\s+never|n['\\u2019]?t)|i\\s+(?:do\\s+not|don['\\u2019]?t)\\s+want(?:\\s+you\\s+to)?(?!\\s+to\\b)";
const NOT_LEAD = new RegExp(
  "^(?:please\\s+)?(?:do\\s+not|don['\\u2019]?t|must\\s+not|mustn['\\u2019]?t|should\\s+not|shouldn['\\u2019]?t|cannot|can['\\u2019]?t|never|without|avoid|refuse\\s+to|" +
    `${SUBJECT_LED_NOT})\\s+`,
  "i",
);
/** "Do not make any changes", "without edits": the same instruction, said with the other negation. */
const NOT_ANY_CHANGES = (() => {
  const kinds = "(?:(?:any|a|the|file|actual|single|more|further|other|additional|code|source)\\s+)*";
  const list = `(?:\\s*(?:,|or|and|nor)\\s+(?:any\\s+)?${WRITE_NOUNS})*`;
  // Without "make", only the plural is a thing: "do not change x" is the verb.
  return new RegExp(
    `^(?:(?:make|making|do|doing|perform|performing|apply|applying|introduce|introducing)\\s+${kinds}${WRITE_NOUN}|${kinds}${WRITE_NOUNS})\\b${list}`,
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

const OUTSIDE =
  /^(?:(?:to|in|on)\s+)?(?:(?:any|the)\s+)?(?:(?:anything|anywhere|files?|code)\s+)?(?:outside(?:\s+of)?|beyond|besides|apart\s+from|aside\s+from|other\s+than|except(?:\s+(?:for|to|in))?|but)\b/i;

/** "(anything) outside src/": what is named is what may change. */
export function namesTheException(object: string): boolean {
  return OUTSIDE.test(object.trim());
}

/**
 * How "no changes" (edits, writes, modifications) is meant in one clause of a goal, and what it
 * covers; null when the clause does not say it.
 */
export function readNoChangesClause(clause: string, opening = ""): NoChangesReading | null {
  const said = clauseOf(maskQuoted(clause), opening);
  const masked = said.text;
  const found: NoChangesReading[] = [];
  const add = (reading: PhraseReading, tokens: readonly Token[]): void => {
    const object = objectText(clause, tokens);
    found.push({ reading, object, outside: namesTheException(object) });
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
    add(reading === "rule" && NO_CHANGES_LIMITED.test(m[0]) ? "unclear" : reading, tokens);
  }
  const not = NOT_LEAD.exec(masked);
  const noun = not ? NOT_ANY_CHANGES.exec(masked.slice(not[0].length)) : null;
  if (not && noun) {
    const end = not[0].length + noun[0].length;
    const site = siteOf(said, 0, end);
    const limited = /\b(?:more|further|other|additional|code|source)\b/i.test(noun[0]);
    // "I don't want any edits to be lost" is about keeping them.
    const kept = /^\s+(?:to\s+)?(?:be|get|being|getting)\s+(\w+)/i.exec(masked.slice(end))?.[1]?.toLowerCase();
    if (kept && TOLD.has(kept)) add("mention", []);
    else add(limited || conditionalTail(site) ? "unclear" : "rule", tokenize(masked.slice(end), end));
  }
  const reading = strictest(found.map((f) => f.reading));
  // A ban on everything outranks one on a named part, whichever is said first.
  const same = found.filter((f) => f.reading === reading);
  return same.find((f) => f.object === "") ?? same[0] ?? null;
}

const NO_NETWORK =
  /\bno\s+(?:web|network|internet)(?:\s+(?:search(?:es)?|access|calls?|requests?|connections?|connectivity|usage|use|traffic))?\b/gi;

/** How "no network access" (web, internet) is meant in one clause of a goal; null when it is not there. */
export function readNoNetworkClause(clause: string, opening = ""): PhraseReading | null {
  const said = clauseOf(maskQuoted(clause), opening);
  const readings: PhraseReading[] = [];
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
  "behaviour behavior behaviours behaviors functionality semantics output outputs result results meaning logic performance appearance look feel wording formatting",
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
  if (/^(?:(?:to|in|on|of)\s+)?(?:it|them|(?:this|that|the|those|these)\s+files?)\b/i.test(object.trim())) return "earlier_files";
  // Leading prepositions only join the object to the verb: "to the repo", "in behaviour".
  let from = 0;
  while (/^(?:to|in|on|of|into|within|inside|from|at)$/.test(all[from] ?? "")) from += 1;
  const list = all.slice(from);
  if (list.length === 0) return "all";
  if (list.some((w) => /^(?:how|way)$/.test(w))) return "outcome";
  if (/^(?:without|until|before)$/.test(list[0] ?? "")) return "unclear";
  if (list[0] === "during") return "all";
  // "For now", "for this session"; "for the API" names a part.
  if (list[0] === "for") return list.slice(1).every((w) => TASK_THINGS.has(w)) ? "all" : "unclear";
  let end = 0;
  while (end < list.length && !PREPOSITIONS.has(list[end] ?? "")) end += 1;
  const named = list.slice(0, end);
  const rest = list.slice(end + 1);
  if (OUTCOMES.has(named[named.length - 1] ?? "")) return "outcome";
  if (!named.every((w) => WHOLE_WORKSPACE.has(w) || TASK_THINGS.has(w))) return isVerb(named[0] ?? "") || /^(?:i|we|you)$/.test(named[0] ?? "") ? "all" : "unclear";
  // "anything about the public API" is about the API.
  return rest.length > 0 ? readOneScope(rest.join(" ")) : "all";
}

/** True when what is lost, not what is edited, is the worry: "don't lose any changes". */
export function guardsExistingWork(clause: string): boolean {
  return /^(?:please\s+)?(?:do\s+not|don['\u2019]?t|never|must\s+not|should\s+not|without|avoid)\s+(?:lose|losing)\b/i.test(clause.trim());
}

const forms = (list: string): string[] =>
  list.split(/\s+/).flatMap((w) => [w, `${w}ing`, `${w.replace(/e$/, "")}ing`, `${w}${w.slice(-1)}ing`]);

export type ActKind = "write" | "delete" | "command" | "change" | "other";

/**
 * Acts a goal forbids by name. A "change" is one way of writing files, held only by a ban on all of
 * them; "other" acts have no gate at all. A rule nothing holds is asked about.
 */
const ACT_KINDS: ReadonlyMap<string, ActKind> = new Map([
  ...forms("edit modify overwrite write change update touch alter patch replace append insert rename save create").map((w) => [w, "write"] as const),
  ...forms("delete remove unlink erase wipe purge drop rm").map((w) => [w, "delete"] as const),
  ...forms("run execute exec invoke launch start spawn trigger").map((w) => [w, "command"] as const),
  ...forms(
    "commit push publish deploy merge release rebase reset revert install uninstall upgrade download upload send email stage stash force",
  ).map((w) => [w, "other"] as const),
  ...forms("add move copy fix implement refactor reformat").map((w) => [w, "change"] as const),
]);

export interface ProhibitedAct {
  readonly kind: ActKind;
  /** What the act must not be done to, as written; empty when the words after a later act say it. */
  readonly object: string;
}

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
  const acts: { kind: ActKind; from: number; to: number }[] = [];
  let joined = true;
  let joint = 0;
  for (const { word, start, end } of tokenize(spelled)) {
    const kind = joined ? ACT_KINDS.get(word) : undefined;
    if (kind) {
      const previous = acts[acts.length - 1];
      if (previous) previous.to = joint;
      acts.push({ kind, from: end, to: spelled.length });
      joined = false;
    } else if (/^(?:or|nor|and|,|:)$/.test(word)) {
      if (!joined) joint = start;
      joined = true;
    } else if (!FILLERS.has(word) && !/^(?:ever|any|\w{3,}ly)$/.test(word)) {
      joined = false;
    }
  }
  return acts.map(({ kind, from, to }) => ({ kind, object: spelled.slice(from, to).trim() }));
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
  if (/^(?:or|nor)$/.test(all[0] ?? "")) return /^(?:if|when|else|otherwise|at)$/.test(all[1] ?? "") ? "work" : "list";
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
  if (closed || all.some((w, i) => /^(?:or|nor)$/.test(w) && ACT_KINDS.has(all[i + 1] ?? ""))) return "list";
  if (form === "gerund") return first.endsWith("ing") ? "list" : "work";
  return DRASTIC.has(first) ? "either" : "work";
}

const DO_NOT = "(?:do\\s+not|don't|dont|never|must\\s+not|mustn't|should\\s+not|shouldn't|may\\s+not|cannot|can't|avoid|refrain\\s+from)";
/** Names what follows as a rule: "Important: do not ...". */
const RULE_LABEL = /^(?:important|note|nb|rules?|constraints?|reminder|warning|caution|attention|requirements?|conditions?|remember)\s*:\s*/i;
/** Comes before a rule without changing it: "make sure (that) you", "it is important that you", "I ask you". */
const RULE_OPENING =
  /^(?:please\s+)?(?:(?:make|be)\s+(?:very\s+)?(?:sure|certain|careful)|ensure|take\s+care|remember|note|try|(?:keep|bear)\s+in\s+mind|it(?:'s|\s+is)\s+(?:very\s+|really\s+|absolutely\s+)?(?:important|essential|critical|crucial|vital|imperative|necessary)|i(?:'d|\s+would)?\s+(?:want|need|ask|request|insist|prefer|like))\s+(?:that\s+)?(?:(?:you|we)\s+(?=\S))?/i;
const NOT_ALLOWED = /^(?:you|we)(?:'re|\s+are)\s+not\s+(?:(?:allowed|permitted|supposed)\s+)?to\s+/i;
const STEMS: ReadonlyMap<string, string> = new Map(
  "changed:change modified:modify edited:edit touched:touch altered:alter overwritten:overwrite written:write renamed:rename deleted:delete removed:remove"
    .split(" ")
    .map((pair) => pair.split(":") as [string, string]),
);
const DONE_TO = `(${[...STEMS.keys()].join("|")})\\b`;
const NOTHING_IS = new RegExp(`^(?:nothing|no\\s+(?:\\w+\\s+)?files?)\\s+(should|must|may|shall|is\\s+to|are\\s+to|is|are|gets?)\\s+(?:be\\s+)?${DONE_TO}`, "i");
const NOTHING_WANTED = new RegExp(`^i\\s+(?:do\\s+not|don't)\\s+want\\s+(anything|(?:any\\s+|the\\s+)?files?)\\s+(?:to\\s+be\\s+)?${DONE_TO}`, "i");
const STARTS_WITH_NOT = new RegExp(`^${DO_NOT}\\s`, "i");

/**
 * The same prohibition in its plainest form, "do not ...", whatever leads up to it: "make sure you
 * don't", "you are not allowed to", "nothing may be changed". Any other clause is returned as it is.
 */
export function plainProhibition(clause: string): string {
  const said = plainApostrophes(clause).trim().replace(RULE_LABEL, "").replace(/^please\s+/i, "");
  const opening = RULE_OPENING.exec(said)?.[0] ?? "";
  const rest = said.slice(opening.length);
  if (opening && /^not\s+to\s/i.test(rest)) return spellOutActs(rest.replace(/^not\s+to\s/i, "do not "));
  // "Make sure you can't edit it offline" is about what the product lets people do.
  if (opening && /^can(?:not|'t)\s/i.test(rest)) return clause;
  if (STARTS_WITH_NOT.test(rest)) return spellOutActs(rest.replace(/^refrain\s+from\s/i, "avoid "));
  if (NOT_ALLOWED.test(rest)) return spellOutActs(rest.replace(NOT_ALLOWED, "do not "));
  const wanted = NOTHING_WANTED.exec(rest);
  if (wanted) return `do not ${STEMS.get((wanted[2] ?? "").toLowerCase()) ?? "change"} ${wanted[1] ?? "anything"}${rest.slice(wanted[0].length)}`;
  const nothing = NOTHING_IS.exec(rest);
  // "Nothing is changed when I save" tells of a fault, unless it is what the owner asks for.
  if (nothing && (opening || !/^(?:is|are|gets?)$/i.test(nothing[1] ?? ""))) {
    return `do not ${STEMS.get((nothing[2] ?? "").toLowerCase()) ?? "change"} ${/^nothing/i.test(rest) ? "anything" : "any files"}${rest.slice(nothing[0].length)}`;
  }
  return clause;
}

/** "No need to change anything" may be a rule or only a hint, unless it names one thing that can stay. */
export function allowsNoChange(clause: string): boolean {
  const said = /^(?:there(?:'s|\s+is)\s+)?no\s+need\s+to\s+(.+)$|^you\s+(?:do\s+not|don't)\s+(?:need|have)\s+to\s+(.+)$/i.exec(plainApostrophes(clause).trim());
  const act = prohibitedActs(said?.[1] ?? said?.[2] ?? "")[0];
  return act?.kind === "write" && readWriteScope(act.object) === "all";
}

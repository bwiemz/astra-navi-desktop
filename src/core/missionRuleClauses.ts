/**
 * Reads whether a phrase in a mission goal is a rule for the work or a word about the thing
 * being worked on (`src/core/missionRuleClauses.ts`).
 *
 * "Use offline-only mode" says how to work; "Fix the offline-only toggle" names a feature. "Make
 * no changes" is an instruction; "when no changes are pending" describes a state. The phrase is
 * the same in both, so it is read from its own clause: what governs it (the verb and the word
 * before it), and what follows it. A clause that fits neither reading is "unclear", which the
 * mission turns into a question to the owner, never into a silent yes or a silent ban.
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

/** Open a clause that tells of a state or a condition, not of what to do. */
const SUBORDINATORS = words(
  "if when whenever where that which who whose whom because unless until till whether how once after before since although though why what",
);
/** Open a clause that stands on its own. */
const CONNECTORS = words("and or but so while then nor plus : ( ) ,");

const DETERMINERS = words("a an the this that these those my our your its their any some all every each no");
const ARTICLES = words("a an the my our your its");
/** Say how strongly, or are only polite; they never change who does what. */
const FILLERS = words(
  "please kindly just also always only strictly fully completely entirely totally purely absolutely simply really still " +
    "now yet today first finally again instead throughout then actually literally at least most possible very ok okay here strict full total " +
    "proper true",
);
/** Words before the verb of an instruction: "please make sure you ...", "I want you to ...". */
const OPENERS = words("you we i let's lets must should shall will can may need want try remember ensure to sure be careful astra i'd like would");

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
const LEAVE_VERBS = words("leave leaving exit exiting quit quitting disable disabling stop stopping end ending");
/** Doing one of these is the job itself, so whatever it acts on is part of the product. */
const READ_VERBS = words(
  "audit auditing review reviewing inspect inspecting analyse analyze analysing analyzing scan scanning explore investigate read reading look looking " +
    "examine study summarise summarize summarizing walk go tell list browse search trace map open report give",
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
    "evaluation sweep probe checks lookup",
);
const SESSION_NOUNS = new Set([...LOOK_NOUNS, ...words("session run pass mission task job check")]);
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
    "transaction mount object list",
);

/** "No changes are made" and the like: the clause orders it, whatever its grammar. */
const DONE = words(
  "made allowed permitted performed applied introduced done written tolerated accepted whatsoever used wanted happening",
);
/** Tell what became of changes, or whether there are any. */
const TOLD = words(
  "lost losing dropped discarded overwritten erased wiped reverted undone missing forgotten skipped ignored pending detected found needed required " +
    "necessary left remaining saved unsaved available present queued waiting outstanding seen shown recorded reported returned expected planned",
);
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

/** A phrase and the clause around it. */
interface Site {
  /** What opens the clause: a joining word or mark, or "" at the start of the text. */
  readonly link: string;
  /** Everything before the link. */
  readonly outer: readonly string[];
  /** The clause's words before the phrase, politeness left out. */
  readonly lead: readonly string[];
  readonly determined: boolean;
  /** The clause speaks to or of whoever does the job: "you", "we". */
  readonly addressed: boolean;
  /** "must", "should", "make sure" or the like stands before the phrase. */
  readonly ordered: boolean;
  readonly onlyBefore: boolean;
  readonly tail: readonly Token[];
  /** The word that ends the clause after the phrase, or "". */
  readonly tailLink: string;
  readonly afterTailLink: string;
}

/** Text in quotes is quoted, not said: a label, a message, a file name. Same length, so offsets hold. */
function maskQuoted(text: string): string {
  return text.replace(/\u2019/g, "'").replace(
    /"[^"\n]*"|`[^`\n]*`|\u201c[^\u201d\n]*\u201d|(?<![\p{L}\p{N}])'[^'\n]+'(?![\p{L}\p{N}])/gu,
    (quoted) => "\u00a4".repeat(quoted.length),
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

function siteOf(masked: string, index: number, length: number): Site {
  const before = tokenize(masked.slice(0, index)).map((t) => t.word);
  let at = before.length;
  while (at > 0 && !SUBORDINATORS.has(before[at - 1] ?? "") && !CONNECTORS.has(before[at - 1] ?? "")) at -= 1;
  const own = before.slice(at);
  const lead: string[] = [];
  for (let i = 0; i < own.length; i += 1) {
    const word = own[i] ?? "";
    if (word === "make" && own[i + 1] === "sure") continue;
    if (FILLERS.has(word)) continue;
    // Openers count only ahead of the verb; later "to" and "can" belong to the sentence. "I want
    // you to ..." opens one, "I want no ..." says it.
    if (lead.length === 0 && OPENERS.has(word) && !(i === own.length - 1 && /^(?:want|need|like|try|remember)$/.test(word))) continue;
    if (lead.length === 0 && ARTICLES.has(word) && i < own.length - 1) continue;
    lead.push(word);
  }
  const after = tokenize(masked.slice(index + length), index + length);
  let end = 0;
  while (end < after.length && !SUBORDINATORS.has(after[end]?.word ?? "") && !CONNECTORS.has(after[end]?.word ?? "")) end += 1;
  // "Fix this offline-only toggle" points at the toggle; "keep this offline-only" is about this.
  const following = after.slice(0, end).find((t) => !FILLERS.has(t.word))?.word ?? "";
  const nounAhead = following !== "" && !PREPOSITIONS.has(following) && !PREDICATES.has(following) && !DETERMINERS.has(following);
  const belongsAhead = (word: string): boolean => DETERMINERS.has(word) && (nounAhead || !/^(?:this|that|these|those|all|any|some|each)$/.test(word));
  const determined = lead.length > 0 && belongsAhead(lead[lead.length - 1] ?? "");
  while (lead.length > 0 && belongsAhead(lead[lead.length - 1] ?? "")) lead.pop();
  return {
    link: before[at - 1] ?? "",
    outer: before.slice(0, Math.max(0, at - 1)),
    lead,
    determined,
    addressed: own.includes("you") || own.includes("we"),
    ordered: own.some((w) => DEONTIC.has(w) || w === "ensure" || w === "sure"),
    onlyBefore: own.includes("only"),
    tail: after.slice(0, end),
    tailLink: after[end]?.word ?? "",
    afterTailLink: after[end + 1]?.word ?? "",
  };
}

const isVerb = (w: string): boolean =>
  STATE_VERBS.has(w) || READ_VERBS.has(w) || CHECK_VERBS.has(w) || SHOW_VERBS.has(w) || BUILD_VERBS.has(w) || JOB_VERBS.has(w);

const PARTICLES = words("up out off down over back away");

const contentOf = (list: readonly string[]): string[] =>
  list.filter((w) => !DETERMINERS.has(w) && !FILLERS.has(w) && !PREPOSITIONS.has(w) && !PARTICLES.has(w));

const isWorkThing = (w: string): boolean => WORK_THINGS.has(w) || TASK_THINGS.has(w) || isPath(w);

/** "(so) it works ...", "the script makes ...": told of the product, not asked of whoever does the job. */
const tellsOfProduct = (clause: readonly string[]): boolean =>
  !isVerb(clause[0] ?? "") &&
  clause.slice(1).some((w) => (PREDICATES.has(w) && !BE.has(w)) || (w.endsWith("s") && !WORK_THINGS.has(w) && (isVerb(w.slice(0, -1)) || isVerb(w.slice(0, -2)))));

/**
 * Whether "<verb> <object>" followed by a mode says how to do the job ("fix the tests in ...") or
 * where in the product something happens ("fix the crash in ...", "verify the app in ...").
 */
function readManner(clause: readonly string[]): PhraseReading {
  const verb = clause[0] ?? "";
  if (!isVerb(verb)) return "unclear";
  const object = contentOf(clause.slice(1));
  // "Investigate the crash in read-only mode" can be either; nobody fixes a crash read-only.
  if (object.some((w) => FAULTS.has(w))) return READ_VERBS.has(verb) ? "unclear" : "mention";
  if (READ_VERBS.has(verb)) return "rule";
  if (object.every(isWorkThing)) return "rule";
  return SHOW_VERBS.has(verb) || CHECK_VERBS.has(verb) ? "mention" : "unclear";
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
type ModeNoun = "none" | "mode" | "session" | "product" | "other";

function modeNoun(tail: readonly string[], governor: string): { noun: ModeNoun; rest: readonly string[] } {
  const first = tail[0] ?? "";
  const second = tail[1] ?? "";
  if (MODE_NOUNS.has(first) || SESSION_NOUNS.has(first) || FLAG_NOUNS.has(first)) {
    if (PRODUCT_NOUNS.has(second) || FLAG_NOUNS.has(second)) return { noun: "product", rest: tail.slice(2) };
    if (MODE_NOUNS.has(first)) return { noun: "mode", rest: tail.slice(1) };
    if (SESSION_NOUNS.has(first)) return { noun: "session", rest: tail.slice(1) };
    // A flag is a part of the product unless it is switched on for this work.
    if (/^(?:on|enabled|active|set)$/.test(second)) return { noun: "mode", rest: tail.slice(2) };
    return { noun: /^(?:with|use|using|under|follow|respect)$/.test(governor) ? "mode" : "product", rest: tail.slice(1) };
  }
  if (PRODUCT_NOUNS.has(first)) return { noun: "product", rest: tail.slice(1) };
  const continues =
    !first || PREDICATES.has(first) || PREPOSITIONS.has(first) || DETERMINERS.has(first) || isVerb(first) || /^(?:on|enabled|active)$/.test(first);
  return { noun: continues ? "none" : "other", rest: tail };
}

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
  const pointsAt = /^(?:it|this|that|these|those|they|them)$/;
  const job = who.every((w) => TASK_THINGS.has(w)) && !who.every((w) => pointsAt.test(w));
  return { clause: act, subject: job ? "job" : "either" };
}

function readModeSite(site: Site): PhraseReading {
  if (SUBORDINATORS.has(site.link)) return "mention";
  const tail = site.tail.map((t) => t.word).filter((w) => !FILLERS.has(w));
  const { noun, rest } = modeNoun(tail, site.lead[site.lead.length - 1] ?? "");
  if (noun === "product") return "mention";
  if (PREDICATES.has(rest[0] ?? "")) {
    const inForce = rest.some((w) => IN_FORCE.has(w)) || (BE.has(rest[0] ?? "") && rest.length === 2 && rest[1] === "on");
    return inForce ? "unclear" : "mention";
  }

  const settle = (reading: PhraseReading): PhraseReading => {
    if (reading !== "rule") return reading;
    return noun !== "other" && !conditionalTail(site) && tailFitsRule(rest, noun === "session") ? "rule" : "unclear";
  };

  const { clause, subject } = instructionOf(site.lead);
  const verb = clause[0] ?? "";
  const last = clause[clause.length - 1] ?? "";
  if (NEGATIONS.has(verb) || (verb === "do" && clause[1] === "not")) {
    // Not leaving the mode is keeping it; not using, adding or breaking it sets no rule.
    const act = clause.slice(verb === "do" ? 2 : 1);
    return LEAVE_VERBS.has(act[0] ?? "") || (/^(?:turn|switch)$/.test(act[0] ?? "") && act[1] === "off") ? settle("rule") : "mention";
  }
  if (LEAVE_VERBS.has(verb) || (/^(?:turn|switch)(?:ing)?$/.test(verb) && clause.includes("off"))) return "mention";
  // "It must be read-only" may be the thing being built as well as this job.
  if (subject === "either" && (!verb || STATE_VERBS.has(verb))) return "unclear";
  if (!verb) return readBareMode(site, noun, settle);

  // "You are in ...", "this is a ...": the opener was taken off, so the clause starts at the verb.
  if (BE.has(verb) || (clause.length <= 3 && BE.has(clause[1] ?? "") && isWorkThing(verb))) {
    const about = contentOf(clause).filter((w) => !BE.has(w));
    if (noun === "none") return about.length === 0 && !/^(?:it's|that's)$/.test(verb) ? settle("rule") : "unclear";
    return about.every((w) => TASK_THINGS.has(w)) ? settle("rule") : "unclear";
  }
  const amidFault = site.link === "while" && site.outer.some((w) => FAULTS.has(w));
  if (MANNER_PREPS.has(verb) && clause.length === 1) return verb === "to" || amidFault ? "unclear" : settle("rule");
  if (TOPIC_PREPS.has(last)) return "mention";
  // "Work on offline-only mode" is developing it; "turn on offline-only mode" is not.
  if (last === "on" && !/^(?:turn|switch|put)/.test(verb)) return "mention";
  if (verb === "have" && clause.length === 1 && site.addressed) return settle("rule");

  const object = contentOf(clause.slice(1));
  if (EITHER_VERBS.has(verb)) {
    return /^(?:set|apply)$/.test(verb) && object.length > 0 && object.every((w) => TASK_THINGS.has(w)) ? settle("rule") : "unclear";
  }
  if (STATE_VERBS.has(verb)) {
    if (amidFault || (subject !== "" && /^(?:work|run|operate)$/.test(verb))) return "unclear";
    if (!object.every((w) => isWorkThing(w) || SESSION_NOUNS.has(w))) return "unclear";
    return noun === "session" && /^(?:use|using|follow|following)$/.test(verb) ? "unclear" : settle("rule");
  }
  if (!isVerb(verb)) return tellsOfProduct(clause) ? "mention" : "unclear";
  return readWorkOnMode(site, clause, object, noun, settle);
}

type Settle = (reading: PhraseReading) => PhraseReading;

/** Nothing governs the phrase: "offline-only mode, please", or one item of a list. */
function readBareMode(site: Site, noun: ModeNoun, settle: Settle): PhraseReading {
  if (noun === "session") return settle("rule");
  const joined = /^(?:and|or)$/.test(site.link) && isVerb(contentOf(site.outer)[0] ?? "");
  if (site.determined) return joined ? "mention" : "unclear";
  // "Fix login, offline-only mode and dark theme" is a list of things to fix.
  const goesOn = isVerb(site.afterTailLink) || /^(?:no|not|never|don't|without|please|also|then|(?:offline|read)-only)$/.test(site.afterTailLink);
  if (joined || (/^(?:and|or)$/.test(site.tailLink) && !goesOn)) return "unclear";
  if (site.link === ":" && site.outer.some((w) => BUILD_VERBS.has(w) || SHOW_VERBS.has(w))) return "mention";
  return settle("rule");
}

/** The clause orders work on something: is the mode part of that thing, or the way to do it? */
function readWorkOnMode(site: Site, clause: readonly string[], object: readonly string[], noun: ModeNoun, settle: Settle): PhraseReading {
  const verb = clause[0] ?? "";
  const last = clause[clause.length - 1] ?? "";
  const builds = BUILD_VERBS.has(verb) || SHOW_VERBS.has(verb);
  // "Add an option to stay in ...", "make the app start in ...": a second act, done by the product.
  const second = clause.findIndex((w, i) => i > 1 && isVerb(w) && !WORK_THINGS.has(w) && !MANNER_PREPS.has(w));
  if (second > 0) {
    const joint = clause[second - 1] ?? "";
    if (builds) return !(object[0] && TASK_THINGS.has(object[0])) || joint === "to" || PREPOSITIONS.has(joint) ? "mention" : "unclear";
    if (STATE_VERBS.has(clause[second] ?? "") && (clause[second] ?? "").endsWith("ing")) return settle(readManner(clause.slice(0, second)));
  }
  if (last === "to" || last === "into") return BECOME_VERBS.has(verb) || builds ? "mention" : "unclear";
  if (MANNER_PREPS.has(last)) {
    if (last === "as" && BECOME_VERBS.has(verb)) return "mention";
    // What is used is chosen by whoever does the job, whatever the job is.
    const means = /^(?:using|via|by)$/.test(last) && !builds;
    return settle(means ? "rule" : readManner(clause.slice(0, -1)));
  }
  if (site.determined || object.length === 0 || noun !== "none") {
    // The phrase is (part of) what the verb acts on. "Write an offline-only review" is either.
    if (noun !== "session" || JOB_VERBS.has(verb) || CHECK_VERBS.has(verb)) return "mention";
    if (!site.tail.some((t) => LOOK_NOUNS.has(t.word))) return "mention";
    return READ_VERBS.has(verb) ? "rule" : "unclear";
  }
  if (BECOME_VERBS.has(verb) && !READ_VERBS.has(verb)) return object.every((w) => TASK_THINGS.has(w)) ? "unclear" : "mention";
  return settle(readManner(clause));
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

/** How "offline-only" or "read-only" is meant in one clause of a goal; null when it is not there. */
export function readModeClause(clause: string, mode: keyof typeof MODE_PHRASE): PhraseReading | null {
  const masked = maskQuoted(clause);
  const readings: PhraseReading[] = [];
  for (const m of masked.matchAll(MODE_PHRASE[mode])) {
    readings.push(CJK.test(masked) ? "unclear" : readModeSite(siteOf(masked, m.index, m[0].length)));
  }
  return strictest(readings);
}

/** Shared by "no changes" and "no network access": who does it, and is it told or ordered. */
function readNoneSite(site: Site, about: "changes" | "network"): { reading: PhraseReading; objectFrom: number } {
  const { lead, tail } = site;
  let objectFrom = 0;
  const settle = (reading: PhraseReading): { reading: PhraseReading; objectFrom: number } => ({
    reading: reading === "rule" && conditionalTail(site) ? "unclear" : reading,
    objectFrom,
  });
  const beforeLink = site.outer[site.outer.length - 1] ?? "";
  const ordersThat = site.link === "that" && /^(?:sure|ensure|so|verify|check|confirm|want|insist|careful)$/.test(beforeLink);
  if (SUBORDINATORS.has(site.link) && !ordersThat) return settle("mention");
  const ordered = site.ordered || (ordersThat && beforeLink !== "check" && beforeLink !== "verify");

  const last = lead[lead.length - 1] ?? "";
  const toldThere = lead.includes("there") || lead.includes("there's");
  if (about === "network" && !SUBORDINATORS.has(site.link)) {
    // "You have no internet access" describes this very job; "there is no network here" may.
    if (last === "have" && lead.length === 1 && site.addressed) return settle("rule");
    if (toldThere || (/^(?:has|have)$/.test(last) && lead.every((w) => HERE.has(w) || w === last))) return settle("unclear");
  }
  if (toldThere ? !ordered : BE.has(last)) return settle("mention");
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
    if (!DONE.has(next())) return settle(DEONTIC.has(auxiliary) && !TOLD.has(next()) ? "unclear" : "mention");
    at += 1;
  } else {
    while (isAdverb(next()) && !/^(?:only|just|simply)$/.test(next())) at += 1;
    if (TOLD.has(next())) return settle("mention");
    if (DONE.has(next())) at += 1;
    else if (PRODUCT_NOUNS.has(next()) || FLAG_NOUNS.has(next()) || (MODE_NOUNS.has(next()) && next() !== "work")) return settle("mention");
    else if (next() === "to" && !MAKE_VERBS.has(last) && CHANGE_VERBS_AFTER_TO.has(tail[at + 1]?.word ?? "")) return settle("mention");
  }
  while (FILLERS.has(next()) && !/^(?:only|just|simply)$/.test(next())) at += 1;
  objectFrom = at;

  // "Write an entry: no changes in this release" may dictate the text or set the rule.
  if (lead.length === 0 && site.link === ":" && site.outer.some((w) => BUILD_VERBS.has(w) || SHOW_VERBS.has(w))) return settle("unclear");
  if (toldThere || lead.length === 0 || site.onlyBefore) return settle("rule");
  if (last === "with") {
    const rest = lead.slice(0, -1);
    if (rest.length === 0 || (about === "changes" && PREPOSITIONS.has(next()))) return settle("rule");
    // "Test saving with no changes" sets a scene as easily as a rule.
    const manner = readManner(rest);
    return settle(manner === "mention" ? "unclear" : manner);
  }
  if (MAKE_VERBS.has(last)) {
    const subject = contentOf(lead.slice(0, -1));
    if (subject.length === 0) return settle("rule");
    return settle(isVerb(subject[0] ?? "") && last.endsWith("ing") ? "rule" : "unclear");
  }
  if (TELLS_OF_OTHERS.has(last) || TOPIC_PREPS.has(last)) return settle("mention");
  const verb = lead[0] ?? "";
  // A purpose or a check followed by what is done anyway: "verify no network access is used".
  if (at > 0 && CHECK_VERBS.has(verb) && lead.length === 1) return settle("rule");
  if (!isVerb(verb)) return settle("unclear");
  const object = contentOf(lead.slice(1));
  if (object.length === 0) return settle(CHECK_VERBS.has(verb) || READ_VERBS.has(verb) ? "unclear" : "mention");
  if (object.some((w) => FAULTS.has(w))) return settle("unclear");
  // Dictated without punctuation: "review utils.ts no edits".
  return settle(READ_VERBS.has(verb) || JOB_VERBS.has(verb) ? "rule" : "unclear");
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
  if (!begin) return "";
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
export function readNoChangesClause(clause: string): NoChangesReading | null {
  const masked = maskQuoted(clause);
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
    const site = siteOf(masked, m.index, m[0].length);
    const { reading, objectFrom } = readNoneSite(site, "changes");
    const from = site.tail[objectFrom]?.start;
    const tokens = tokenize(masked.slice(end), end).filter((t) => from !== undefined && t.start >= from);
    add(reading === "rule" && NO_CHANGES_LIMITED.test(m[0]) ? "unclear" : reading, tokens);
  }
  const not = NOT_LEAD.exec(masked);
  const noun = not ? NOT_ANY_CHANGES.exec(masked.slice(not[0].length)) : null;
  if (not && noun) {
    const end = not[0].length + noun[0].length;
    const site = siteOf(masked, 0, end);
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
export function readNoNetworkClause(clause: string): PhraseReading | null {
  const masked = maskQuoted(clause);
  const readings: PhraseReading[] = [];
  for (const m of masked.matchAll(NO_NETWORK)) {
    readings.push(CJK.test(masked) ? "unclear" : readNoneSite(siteOf(masked, m.index, m[0].length), "network").reading);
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
  const said = tokenize(object).map((t) => t.word);
  // "any files or run commands": the second act is not part of the object.
  const nextAct = said.findIndex((w, i) => /^(?:and|or|nor|but)$/.test(w) && isVerb(said[i + 1] ?? ""));
  const all = (nextAct < 0 ? said : said.slice(0, nextAct)).filter((w) => !FILLERS.has(w) && !DETERMINERS.has(w) && !CONNECTORS.has(w));
  if (/^(?:(?:to|in|on|of)\s+)?(?:it|them|(?:this|that|the|those|these)\s+files?)\b/i.test(object.trim())) return "earlier_files";
  // Leading prepositions only join the object to the verb: "to the repo", "in behaviour".
  let from = 0;
  while (/^(?:to|in|on|of|into|within|inside|from|at)$/.test(all[from] ?? "")) from += 1;
  const list = all.slice(from);
  if (list.length === 0) return "all";
  if (list.some((w) => /^(?:how|way)$/.test(w))) return "outcome";
  if (/^(?:without|until|before)$/.test(list[0] ?? "")) return "unclear";
  if (/^(?:during|for)$/.test(list[0] ?? "")) return "all";
  let end = 0;
  while (end < list.length && !PREPOSITIONS.has(list[end] ?? "")) end += 1;
  const named = list.slice(0, end);
  const rest = list.slice(end + 1);
  if (OUTCOMES.has(named[named.length - 1] ?? "")) return "outcome";
  if (!named.every((w) => WHOLE_WORKSPACE.has(w) || TASK_THINGS.has(w))) return isVerb(named[0] ?? "") || /^(?:i|we|you)$/.test(named[0] ?? "") ? "all" : "unclear";
  // "anything about the public API" is about the API.
  return rest.length > 0 ? readWriteScope(rest.join(" ")) : "all";
}

/** True when what is lost, not what is edited, is the worry: "don't lose any changes". */
export function guardsExistingWork(clause: string): boolean {
  return /^(?:please\s+)?(?:do\s+not|don['\u2019]?t|never|must\s+not|should\s+not|without|avoid)\s+(?:lose|losing)\b/i.test(clause.trim());
}

/** "Tidy up the rest" after a comma starts new work; "the lockfile" goes on with the list. */
export function opensInstruction(clause: string): boolean {
  const said = tokenize(clause).map((t) => t.word).filter((w) => !FILLERS.has(w));
  return isVerb(said[0] ?? "");
}

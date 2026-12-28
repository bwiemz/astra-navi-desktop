import { checkCommandAgainstConstraints, matchesCommandKind, isLeftOutOfBan, isNoCode, normalizeCommandToken, rulesOpenForCommand } from "./missionCommandRules.ts";
import { EXCEPT, maskQuotedText, QUOTED, tidyGoal } from "./missionLineRefs.ts";
import {
  BACKTICK_COMMAND_RE,
  extractMentionedFiles,
  extractMentionedTargets,
  FILE_EXT_PATTERN,
  KNOWN_CMD_PREFIX_RE,
  pathMatchesForbidden,
  stripWrappingQuotes,
} from "./missionPaths.ts";
import {
  isLeadVerb,
  isOrder,
  LEFT_AS_IS,
  mayBeRule,
  nameThese,
  namesTheException,
  ONLY_THAT_ONE,
  opensCondition,
  plainApostrophes,
  plainFileRule,
  prohibitedActs,
  readAfterProhibition,
  readBan,
  readLead,
  readModeClause,
  readNoNetworkClause,
  readPartOf,
  readWriteScope,
  splitCircumstance,
  tellsOfTheProduct,
  type Ban,
  type PhraseReading,
  type ProhibitedAct,
  type ProhibitionForm,
  type WriteScope,
} from "./missionRuleClauses.ts";

/**
 * Mission Negative-Constraint Extraction & Fail-Closed Enforcement (`src/core/missionConstraints.ts`).
 *
 * `missionRuleClauses.ts` tells a rule ("make no changes") from a mention ("when no changes are
 * pending"), and `missionCommandRules.ts` holds a command line against the rules.
 * Extracts explicit negative constraints (`do not edit/modify/overwrite/rename/delete/touch`,
 * `do not run`, `without running`, `leave ... untouched`, `read-only`, `offline only`, `no web`,
 * `no network`, `never ...`) strictly from the trusted signed mission goal (never from file
 * contents or untrusted tool outputs).
 */

export { checkCommandAgainstConstraints, extractMentionedFiles, rulesOpenForCommand };

export interface MissionNegativeConstraints {
  readonly readOnly: boolean;
  readonly forbidAllWrites: boolean;
  readonly forbidAllDeletes: boolean;
  readonly forbidAllCommands: boolean;
  readonly forbidNetwork: boolean;
  readonly forbiddenWritePaths: readonly string[];
  readonly allowedWritePaths?: readonly string[];
  readonly forbiddenDeletePaths: readonly string[];
  /** What the goal itself has deleted, beside a ban on all other deletions. */
  readonly allowedDeletePaths?: readonly string[];
  /** The ban on all changes speaks of code only, so build output and logs may be deleted. */
  readonly onlyCode?: boolean;
  readonly forbiddenCommands: readonly string[];
  /** What a ban on commands leaves out: "do not run anything but npm test". */
  readonly allowedCommands?: readonly string[];
  readonly forbiddenCommandKinds: readonly string[];
  readonly preserveExistingLines: boolean;
  readonly rawClauses: readonly string[];
  readonly unparsedNegativeClauses: readonly string[];
  /** Those of them that forbid every change, in a goal that asks for one. */
  readonly contradicted?: readonly string[];
}

export interface ConstraintCheckResult {
  readonly allowed: boolean;
  readonly code: "PROHIBITED_BY_MISSION_CONSTRAINT" | null;
  readonly reason: string | null;
}

export interface GoalSegment {
  readonly text: string;
  readonly contrastiveAllowance?: boolean;
  /** The "except" or "other than" that led it: an exception to what stands before. */
  readonly exception?: string;
  /** The clause came after a comma, whatever it says; "If ..., make no changes" is one. */
  readonly afterComma?: boolean;
  /** "Then", "but" or "next" led it, so it is no item of a list that was going on. */
  readonly sequenced?: boolean;
}

const ADVERBIAL_READ_ONLY_RE =
  /\bread\s+only\s+(?:the|a|an|this|that|these|those|my|our|your|its|their|from|lines?|first|last|top|bottom|next|previous|part|section|header|footer|rows?|cols?|columns?|entries|items?|fields?|keys?|bytes?|chars?|characters?|words?|paragraphs?|pages?|snippets?|excerpts?|samples?|records?|what|when|if|\d+)\b/gi;

function stripAdverbialReadOnly(text: string): string {
  return text.replace(ADVERBIAL_READ_ONLY_RE, " ");
}

const EXCEPTION_LEAD_RE = new RegExp(`^${EXCEPT}\\b`, "i");
/** Do something to a file: what may follow "but" as leave to do it after all. */
const CHANGES = "edit|modify|update|write|create|patch|change|touch|replace|append|insert|rename|fix|save";
const BUT_DO_RE = new RegExp(`^but\\s+(?:do\\s+|please\\s+)?(?:${CHANGES})\\b`, "i");
/** Words that join a step to the one before it, or number it. */
const ORDER_WORDS = "after\\s+that|next(?!\\s+(?:week|month|year|day|line|one)\\b|(?-i:(?<=next)\\s+[A-Z]))|subsequently|finally|lastly";
const NUMBER_WORDS = "(?:second|third|fourth|fifth|sixth|seventh)(?!\\s+(?:one|match|occurrence|instance|time|line)\\b)";

const NEG_NETWORK_RE =
  /\b(?:search\s+(?:the\s+)?web|web\s+search|look\s+up\b[^.;]*\bonline|fetch\s+(?:any\s+)?urls?|access\s+(?:the\s+)?(?:web|internet|network)|go\s+online|(?:use|using|touch|connect(?:ing)?\s+to)\s+(?:the\s+)?(?:web|internet|network)(?=\s*(?:$|[.,;]|(?:or|and|nor|for|while|please|at)\b))|network\s+(?:calls?|requests?|access)|online\s+(?:search|lookup)|make\s+(?:any\s+)?network\s+requests?)\b/i;

const PRESERVE_PARTIAL_RE =
  /\b(?:existing|other|rest\s+of|everything\s+else|unrelated|untouched|remaining)\s+lines?\b|\bcomments?\b|\beverything\s+else\b|\ball\s+other\s+(?:lines?|settings?|entries|content|fields|code|sections?)\b|\bother\s+(?:lines?|settings?|entries|content|fields|code|sections?)\b/i;

/** A way to work, as it is named: "read-only mode", "an offline-only session", "no internet access". */
const MODE =
  "(?:(?:offline|read)[\\s-]+only(?:\\s+(?:mode|state|pass|session|audit|inspection|check|analysis|review|summary|scan|mission|task|run))?|no\\s+(?:web|network|internet)(?:\\s+(?:search|access|calls?|requests?|connection))?)";
/** "Switch to read-only mode", "keep this offline-only today", "stay offline": all of it says how to work. */
const SETS_MODE =
  "(?:(?:please|strictly|work|working|stay|staying|remain|operate|act|run|proceed|switch|change|go|keep|keeping|treat|make|do|use|using|in|into|to|on|with|under|as|an?|the|this|it|everything|all|be|are|is|we|you|that|sure|whole|session|mission|tasks?|steps|repo|project|workspace)\\s+){0,8}" +
  `(?:${MODE}|(?<=\\b(?:work|stay|remain|keep\\s+(?:it|this|everything))\\s+)offline)(?:\\s+(?:today|now|please|throughout|for\\s+(?:now|this\\s+\\w+)))*`;
const SETS_MODE_RE = new RegExp(`^${SETS_MODE}$`, "i");
/** "Offline-only: update a.ts": the rule ends at the colon, and the work starts after it. */
const RULE_HEADER_RE = new RegExp(`^(?:${SETS_MODE}|(?:just\\s+)?(?:a\\s+)?dry[\\s-]run(?:\\s+only)?|(?:(?:please|with|make)\\s+){0,2}no\\s+(?:edits?|writes?|changes?|modifications?))$`, "i");
/** "Stay offline and look for x": the rule ends at "and", which else joins one thing to do to another. */
const MODE_THEN_WORK_RE = new RegExp(`^(${SETS_MODE})\\s+(?:(?:and|then|but)\\s+|while\\s+(?:(?:you|we|i)\\s+|(?=\\w+ing\\b))|(?=(?:${CHANGES})\\b(?!\\s+(?:of|to|for|and)\\b)))`, "i");
/** "Replace x with y in a.ts in offline-only mode": how to do the step, said behind it. */
const MODE_BEHIND_RE = new RegExp(`\\s*(?:\\(\\s*(?:${SETS_MODE})\\s*\\)|(?:(?:in|using)\\s+(?:(?:an?|the)\\s+)?|with\\s+(?=no\\b))${MODE}|\\soffline)\\s*$`, "i");

const NOT_TO = "(?:do\\s+not|don't|dont|must\\s+not|never)";
const NUMBERED_LEAD_RE = /^(?:(?:step|phase)\s+\d+[:.)]?\s*|\d+[.)]\s+)/i;
const NUMBER_ALONE_RE = new RegExp(`^(?:\\d+|(?:first|${NUMBER_WORDS})(?:ly)?)$`, "i");
const SEQUENCE_LEAD_RE = new RegExp(`^(?:(?:step|phase)\\s+\\d|\\d+[.)]\\s|(?:and\\s+then|then|but|${ORDER_WORDS}|${NUMBER_WORDS}|while)\\b)`, "i");
const JOINT_LEAD_RE = new RegExp(`^(?:and\\s+then|and|then|but|${ORDER_WORDS}|${NUMBER_WORDS})\\s+`, "i");

/** Before what a sentence is cut once more: each part is a step, a rule or an exception of its own. */
const SUB_CLAUSE_RE = new RegExp(
  "(?<!\\s)\\s+(?=(?:" +
    [
      `(?:step|phase)\\s+\\d+[:.)]?\\s|\\d{1,2}\\)\\s+(?:${CHANGES}|set|add|run|read|extract)\\b`,
      `(?:(?:and\\s+)?then|${ORDER_WORDS}|with(?=\\s+no\\s+(?:other|further|more)\\s+(?:changes?|edits?|modifications?)\\b)|without|(?<!\\b(?:replace|change|swap)\\s)except|other\\s+than)\\s`,
      `(?:and|but)\\s+(?:(?:make|be)\\s+(?:sure|careful)|ensure|take\\s+care|try)\\s+(?:that\\s+)?(?:you\\s+|we\\s+)?(?:not\\s+to|${NOT_TO})\\b`,
      `(?:and|but|while)\\s+(?:${NOT_TO}|avoid|leav(?:e|ing)|keep(?:ing)?|preserv(?:e|ing)|(?:protect(?:ing)?|spar(?:e|ing)|skip(?:ping)?)(?=\\s+(?:[\\w.-]+/)*[\\w.-]*\\.\\w))\\b`,
      "(?:but\\s+not|(?<=\\.\\w{1,5}\\s)but)\\s+(?:(?:in|on|to)\\s+)?(?:[\\w.-]+/)*[\\w.-]*\\.\\w+(?=\\s*(?:$|[.,;]))",
      `(?<!\\b(?:change|edit|touch|modify|delete|do)\\s+(?:anything|(?:any\\s+)?files?|nothing)\\s)${EXCEPT}\\s+(?=(?:the\\s+)?["'\`]?(?:[\\w.-]+/)*[\\w.-]*\\.\\w)`,
      "and\\s+(?:(?:(?:make|do|change|touch|edit)\\s+)?(?:nothing\\s+(?:else|more)|no\\s+other)|(?:change|touch|edit|fix)\\s+nothing)\\b",
      `but\\s+(?:(?:do\\s+)?(?:${CHANGES})|please)\\b`,
      "and\\s+(?:(?:also|please)\\s+)*(?:run|execute|write|create|save|generate|produce|output|update|edit|append|insert|replace|change|modify|patch|swap|set|delete|remove|verify|inspect|read|audit|scan|summari[sz]e|check|test|build|lint|typecheck|document|publish|deploy|release|push|send|merge)\\b",
    ].join("|") +
    "))",
  "gi",
);

/** The text with everything in quotes or brackets masked, one for one: no part of a goal is cut there. */
function maskGroups(text: string): string {
  let masked = maskQuotedText(text);
  for (let was = ""; was !== masked; ) {
    was = masked;
    masked = masked.replace(/\([^()]*\)/g, (group) => QUOTED.repeat(group.length));
  }
  return masked;
}

/** Splits where `splitRe` matches outside quotes and brackets. It matches one run of blanks and looks at what follows. */
function splitOutsideGroups(text: string, splitRe: RegExp): string[] {
  if (!/\S\s+\S/.test(text)) return [text.trim()].filter(Boolean);
  const parts: string[] = [];
  let start = 0;
  for (const m of maskGroups(plainApostrophes(text)).matchAll(splitRe)) {
    parts.push(text.slice(start, m.index));
    start = m.index + m[0].length;
  }
  return [...parts, text.slice(start)].map((p) => p.trim()).filter(Boolean);
}

/** Where a goal is cut into its raw parts; a comma keeps them in one sentence. */
const CUT_RE = /[;\n\u2192\u2014\u2013]|[!?.](?=\s|$)|->|,(?=\s|$)|:(?=\s)/g;
/** "Replace foo -> bar": an arrow that says what a text becomes. Any other one leads to the next step. */
const BECOMES_RE = /^(?:please\s+)?(?:replace|change|rename|swap|switch|turn|set|update)\s(?!.*\s(?:with|by|to|into)\s)/i;
/** "e.g. ", "line no. 2" and "a.txt vs. b.txt": a full stop that ends no sentence. */
const ABBREVIATION_RE = /\b(?:e\.g|i\.e|etc|vs|approx)$|\blines?\s+(?:no|nr)$/i;

/**
 * Splits a natural-language goal into ordered clause strings outside quotes, backticks, and
 * parentheses without breaking filenames (`demo.txt`), URLs (`127.0.0.1:8080/health?a=b`), or
 * inline parenthesized mappings (`(MODE=staging -> MODE=verified)`).
 */
export function splitGoalSegmentsDetailed(said: string): GoalSegment[] {
  const goal = tidyGoal(said);
  const rawSegments: { readonly text: string; readonly afterComma: boolean }[] = [];
  let start = 0;
  let afterComma = false;
  const flush = (end: number, commaAfter: boolean): void => {
    const text = goal.slice(start, end).trim();
    // "1." and "Second," only number what follows.
    const isNumber = NUMBER_ALONE_RE.test(text);
    if (text && !isNumber) rawSegments.push({ text, afterComma });
    afterComma = commaAfter && !isNumber;
  };
  for (const m of maskGroups(goal).matchAll(CUT_RE)) {
    if (m.index < start) continue;
    const before = goal.slice(start, m.index);
    if (m[0] === ":" && !RULE_HEADER_RE.test(before.trim())) continue;
    if (m[0] === "." && ABBREVIATION_RE.test(before)) continue;
    if (/->|\u2192/.test(m[0]) && BECOMES_RE.test(before.trim())) continue;
    flush(m.index, m[0] === ",");
    start = m.index + m[0].length;
  }
  flush(goal.length, false);

  return rawSegments.flatMap((seg) =>
    splitOutsideGroups(seg.text, SUB_CLAUSE_RE).flatMap(splitBehindMode).flatMap((piece, idx): GoalSegment[] => {
      // "Apart from a.ts, nothing may change" is a whole sentence.
      const exception = idx > 0 || seg.afterComma || /^(?:except|other)\b/i.test(piece) ? EXCEPTION_LEAD_RE.exec(piece)?.[0] : undefined;
      const text = piece.replace(NUMBERED_LEAD_RE, "").slice(exception?.length).trim().replace(JOINT_LEAD_RE, "").replace(/^[:,-]+\s*/, "").trim();
      const flags = {
        ...(exception || BUT_DO_RE.test(piece) ? { contrastiveAllowance: true } : {}),
        ...(exception ? { exception } : {}),
        ...(idx === 0 && seg.afterComma ? { afterComma: true } : {}),
        ...(SEQUENCE_LEAD_RE.test(piece) ? { sequenced: true } : {}),
      };
      return text ? [{ text, ...flags }] : [];
    }),
  );
}

const MODES: readonly ((clause: string) => PhraseReading | null)[] = [(clause) => readModeClause(clause, "read"), (clause) => readModeClause(clause, "offline"), (clause) => readNoNetworkClause(clause)];
const setsRule = (clause: string): boolean => MODES.some((read) => read(clause) === "rule");

function splitBehindMode(piece: string): string[] {
  const mode = MODE_THEN_WORK_RE.exec(piece);
  const work = piece.slice(mode?.[0].length);
  return mode?.[1] !== undefined && setsRule(mode[1]) && readLead(work) !== "none" ? [mode[1], work] : [piece];
}

/**
 * A step without the mode said behind it, which `extractMissionConstraints` holds or asks about.
 * Behind anything but a file name, a quote or a command it may be part of a new text.
 */
export function withoutModeBehind(step: string): string {
  const work = step.slice(0, MODE_BEHIND_RE.exec(maskQuotedText(step))?.index);
  return work !== step && (/(?:["'`]|\.\w+)$/.test(work) || RUN_VERB_RE.test(work)) && MODES.some((read) => isRuleOrUnclear(read(step))) ? work : step;
}

/** Whether a clause sets a rule, or may set one, instead of asking for work. */
export function isNegativeClause(clause: string): boolean {
  if (readBan(clause) !== null || (SETS_MODE_RE.test(clause) && setsRule(clause))) return true;
  const said = stripAdverbialReadOnly(plainApostrophes(clause).trim());
  if (/^(?:offline|read)[\s-]+only\b/i.test(said)) return isRuleOrUnclear(readModeClause(said, /^read/i.test(said) ? "read" : "offline"));
  return /^no\s+(?:web|network|internet)\b/i.test(said) && isRuleOrUnclear(readNoNetworkClause(said));
}

const isRuleOrUnclear = (reading: PhraseReading | null): boolean => reading === "rule" || reading === "unclear";

/** What each list `addUnique` fills holds already, so that a long list costs no more per name than a short one. */
const HELD = new WeakMap<string[], Set<string>>();

/** Adds `value` unless the list has it in any letter case. The list must only ever grow, and only through here. */
function addUnique(target: string[], value: string): void {
  const clean = value.trim();
  if (!clean) return;
  let held = HELD.get(target);
  if (!held) HELD.set(target, (held = new Set(target.map((v) => v.toLowerCase()))));
  const key = clean.toLowerCase();
  if (held.has(key)) return;
  held.add(key);
  target.push(clean);
}

const RUN_VERB_RE = /^(?:run|running|execute|executing|exec|invoke|invoking|launch|launching|start|starting|spawn|spawning|trigger|triggering)\s+/i;
const COMMAND_KINDS = ["test", "lint", "typecheck", "build", "blender", "unity", "unreal"];
/** What people call such a command when they do not write it out. */
const KIND_WORDS: readonly (readonly [RegExp, string, string])[] = [
  [/^(?:tests?|test\s+suite|unit\s+tests?|vitest|pytest|jest|mocha)$/, "test", "npm test"],
  [/^(?:typecheck|check\s+types?|tsc)$/, "typecheck", "npm run typecheck"],
  [/^(?:lint|linter|eslint)$/, "lint", "npm run lint"],
  [/^(?:build|compile)$/, "build", "npm run build"],
];

/** The commands in what follows "do not run": "npm test or the linter", "any scripts". */
function extractForbiddenCommandPhrases(said: string): { commands: string[]; kinds: string[]; forbidAll: boolean; others: boolean } {
  const commands: string[] = [];
  const kinds: string[] = [];
  let forbidAll = false;
  let others = false;
  for (const quoted of said.matchAll(BACKTICK_COMMAND_RE)) if (quoted[1]?.trim()) addUnique(commands, normalizeCommandToken(quoted[1]));
  for (const part of said.split(/\s+(?:or|nor|and)\s+/i)) {
    // Anchored negative lookbehind guarantees linear time (tests/hostTrailingDotsLinear.test.ts).
    const clean = stripWrappingQuotes(part.replace(RUN_VERB_RE, "").replace(/(?<![.,;:!?])[.,;:!?]+$/, "").trim()).replace(/^(?:(?:any|all|the)\s+)+/i, "");
    if (/^(?:(?:other|further|more)\s+(?:commands?|scripts?|programs?)|(?:anything|commands?|scripts?)\s+else)\b/i.test(clean)) {
      others = true;
      continue;
    }
    if (/^(?:anything|(?:(?:local|shell|external|npm)\s+)?(?:scripts?|commands?|programs?|tasks?))\b/i.test(clean)) {
      forbidAll = true;
      addUnique(kinds, "scripts");
      continue;
    }
    const named = KIND_WORDS.find(([words]) => words.test(clean.toLowerCase()));
    if (named) {
      addUnique(kinds, named[1]);
      addUnique(commands, named[2]);
    } else if (KNOWN_CMD_PREFIX_RE.test(clean)) {
      const command = normalizeCommandToken(clean);
      addUnique(commands, command);
      const kind = COMMAND_KINDS.find((k) => matchesCommandKind(command, k));
      if (kind) addUnique(kinds, kind);
    }
  }
  return { commands, kinds, forbidAll, others };
}

/** "Without asking me first", "until I approve": the owner wants to be asked, not to be refused. */
const ASKS_FIRST_RE =
  /^(?:without|unless|until|before)\s+(?:first\s+)?(?:asking|checking|confirming|telling|my|approval|permission|confirmation|i|we)\b/i;

/**
 * "If the tests pass, make no changes" sets a rule for one case, and "no changes without asking me"
 * for as long as nobody was asked, so neither can hold for the whole mission.
 */
function isConditional(segments: readonly GoalSegment[], index: number): boolean {
  if (ASKS_FIRST_RE.test(segments[index + 1]?.text ?? "")) return true;
  return segments[index]?.afterComma === true && opensCondition(segments[index - 1]?.text ?? "");
}

/** "In demo mode, ...": holds there, and this work may be there or not. */
const SOMEWHERE_ELSE_RE = /^(?:in|on)\s(?!(?:this|the|my|all)\b)(?!.*[./])/i;

/** "Offline-only", "read-only" and "no network access", each read from its own clause. */
interface ModeRules {
  /** The clause that sets the rule, or undefined. */
  readonly readOnly?: string;
  readonly noNetwork?: string;
  /** Clauses that may set one of these rules; only the owner can say. */
  readonly unclear: readonly string[];
}

function readModeRules(segments: readonly GoalSegment[]): ModeRules {
  let readOnly: string | undefined;
  let noNetwork: string | undefined;
  const unclearReadOnly: string[] = [];
  const unclearNetwork: string[] = [];
  let opening = "";
  segments.forEach(({ text, afterComma }, index) => {
    if (!afterComma) opening = "";
    const conditional = isConditional(segments, index) || SOMEWHERE_ELSE_RE.test(opening);
    const settle = (reading: PhraseReading | null): PhraseReading | null =>
      reading === "rule" && conditional ? "unclear" : reading;
    // "Treat b.ts as read-only" is about that file alone.
    const read = plainFileRule(text, true) !== null ? null : settle(readModeClause(stripAdverbialReadOnly(text), "read", opening));
    if (read === "rule") readOnly ??= text;
    if (read === "unclear") unclearReadOnly.push(text);
    for (const reading of [settle(readModeClause(text, "offline", opening)), settle(readNoNetworkClause(text, opening))]) {
      if (reading === "rule") noNetwork ??= text;
      if (reading === "unclear") unclearNetwork.push(text);
    }
    opening ||= text;
  });
  // A rule stated plainly elsewhere already covers what an unclear clause might have meant.
  return {
    ...(readOnly !== undefined ? { readOnly } : {}),
    ...(noNetwork !== undefined ? { noNetwork } : {}),
    unclear: readOnly !== undefined ? [] : [...unclearReadOnly, ...(noNetwork !== undefined ? [] : unclearNetwork)],
  };
}

/**
 * What a goal says about one way of changing files. `bans` cover everything; `excepted` files are
 * named by the rule ("except a.ts"), `asked` ones by the work ("delete temp.txt"). A ban on "others"
 * leaves it to the work to say what those are, one on "all_but" names them itself, and an
 * "unasked" one is a ban on editing: it covers deletions too, but not those the goal asks for.
 */
interface Held {
  readonly paths: string[];
  readonly bans: { readonly words: string; readonly scope: "all" | "code" | "others" | "all_but" | "unasked" }[];
  readonly excepted: string[];
  readonly asked: string[];
  /** Folders among the paths whose ban leaves out what the work names. */
  readonly othersIn: { readonly words: string; readonly folder: string }[];
}
const nothingHeld = (): Held => ({ paths: [], bans: [], excepted: [], asked: [], othersIn: [] });

/**
 * What all bans on one kind of change come to. The goal's own work stays allowed: "Delete temp.txt.
 * Do not delete anything else." allows exactly temp.txt. Where rule and work contradict each other
 * ("Do not edit files. Edit a.ts"), or nobody can tell what "else" leaves out, the owner is asked.
 */
function settleBans(held: Held, asksForMore: boolean): { readonly all: boolean; readonly allowed: readonly string[]; readonly open: readonly string[]; readonly contradicted?: readonly string[] } {
  const { bans } = held;
  const excepted = [...held.excepted, ...held.asked.filter((file) => held.othersIn.some(({ folder }) => pathMatchesForbidden(file, [folder]) !== null))];
  const open = asksForMore ? held.othersIn.map(({ words }) => words) : [];
  if (bans.some((ban) => ban.scope === "all_but")) return { all: true, allowed: excepted, open };
  if (bans.length === 0) return { all: false, allowed: excepted, open };
  if (excepted.length === 0 && asksForMore && bans.every((ban) => ban.scope === "others")) return { all: false, allowed: [], open: bans.map((ban) => ban.words) };
  const against = held.asked.filter((file) => pathMatchesForbidden(file, excepted) === null);
  const contradicted = bans.filter((ban) => (ban.scope === "all" && against.length > 0) || (ban.scope === "code" && !against.every((file) => isNoCode(file))));
  return { all: true, allowed: [...excepted, ...against], open: [...open, ...contradicted.map((ban) => ban.words)], contradicted: contradicted.map((ban) => ban.words) };
}

const THINGS = "(?:files?|code|things?|folders?|stuff|repo(?:sitory)?|project|workspace|codebase|anything|anywhere|everything|nothing)";
const REST_RE = new RegExp(
  `^(?:(?:to|in|on|of|any|all|the|with|every)\\s+)*(?:${THINGS}\\s+else|(?:others?|remaining|unrelated|additional|further|more|extra)(?:\\s+(?:[a-z]+\\s+)?${THINGS})?|(?:rest|remainder)(?:\\s+of\\s+(?:(?:the|my|our)\\s+)?${THINGS})?)(?:\\s+(?:please|at\\s+all))?(?:\\s+(?:of|in|inside|within|under|from)\\s+(.+))?$`,
  "i",
);
/** "Anything else", "the rest of the repo", "the other files in src/": everything but what the work names, in the folder it says or anywhere. */
function readRest(object: string): { readonly folder?: string } | null {
  const said = REST_RE.exec(object.trim());
  if (said === null) return null;
  const where = said[1] ?? "";
  const [folder] = extractMentionedTargets(where, true);
  return folder === undefined ? (where === "" || new RegExp(`^(?:the|my|our|this)\\s+${THINGS}$`, "i").test(where) ? {} : null) : { folder };
}
/** "Nothing else needs to change", "the rest is fine", "no extra files": in whatever words, he is content with what the steps do. */
const SPEAKS_OF_REST_RE = new RegExp(`(?:^|\\s)(?:(?:any|every|no)(?:thing|where)\\s+else|(?:the|all|any|no|and)\\s+(?:others|rest)|(?:the|all|any|no|other|single)\\s+(?:others?|remaining|unrelated|additional|further|more|extra|temporary)\\s+(?:changes?|edits?|${THINGS})|only\\s+(?:this|that)(?:\\s+one)?\\s+file|(?:not|no|nothing)\\s+more(?:\\s+than\\s+(?:this|that))?\\W*$)(?=\\s|$)`, "i");
/** "The rest is fine", "please, all others stay": it opens the sentence, or the sentence says no. "I did the rest" is neither. */
const OPENS_OR_SAYS_NO_RE = /\b(?:not?|nothing|none|never|cannot|without)\b|n['\u2019]t\b|^\W*(?:(?:and|but|please|so|also)\W+)*(?:the|all|any|every\w*|others?|only|just)\b/i;
const leavesTheRest = (clause: string): boolean =>
  SPEAKS_OF_REST_RE.test(clause) && OPENS_OR_SAYS_NO_RE.test(clause) && !isOrder(clause.replace(/^(?:please|and|but|so)\s+/i, "")) && extractMentionedTargets(clause, true).length === 0 && !/^(?:if|when|unless|until|what|is|are|does|do|can|could|will)\b/i.test(clause);
/** "Do not edit a.ts before reading it": forbidden now, and wanted later. */
const CONDITION_BEHIND_RE = /\s(?:before|until|unless|when|if)\s/i;
/** "a.ts or anything else": more than the files it names. */
const AND_MORE_RE = /(?:,|\b(?:or|nor|and))\s+(?:anything|everything|(?:any|all)\s+other|other)\b/i;

/** "Outside src", "outside the lib folder" */
const IN_FOLDER_RE = /^(?:anything|everything|(?:any\s+|the\s+)?files)\s+(?:in|inside|within|under)\s+(?:the\s+)?([\w.-]+)$/i;
const NO_FOLDER_RE = /^(?:project|workspace|repo(?:sitory)?|codebase|folder|director(?:y|ies)|scope|it|this|there|here|general|question|place|particular)$/i;
const OUTSIDE_FOLDER_RE = /\boutside\s+(?:of\s+)?(?:the\s+)?([\w.-]+)(?:\s+(?:folder|directory))?$/i;

const SAYS_ONLY_THAT_RE = new RegExp(`^${ONLY_THAT_ONE}$`, "i");
/** "Any css file" */
const EXTENSION_RE = new RegExp(`(?<![.\\w])(?!asset)(?:${FILE_EXT_PATTERN})(?=\\s+files?\\b)`, "gi");
/** "By hand", "more than necessary", "with a new one": a way of doing it, and nothing here sees which way is taken. */
const HOW_RE = /\s(?:by\s+hand|manually|from\s+scratch|(?:any\s+)?more\s+than|too\s+(?:much|many|heavily)|a\s+lot|(?:un(?:necessari)?|need(?:less)?)\w*ly|with\s+an?\s+(?:new|different|other|fresh|copy|script|tool)\b)/i;

interface BannedThing {
  /** "others_in": the path is a folder, and what the work names in it is left out. */
  readonly scope: WriteScope | "files" | "others" | "others_in" | "all_but" | "code";
  readonly paths: readonly string[];
}

/** What a ban is about. `exceptions` are the files of an "except" behind it, null without one. */
function readBannedThing(object: string, exceptions: readonly string[] | null): BannedThing {
  const paths = extractMentionedTargets(object, true);
  if (namesTheException(object)) {
    const folder = OUTSIDE_FOLDER_RE.exec(object)?.[1];
    if (paths.length === 0 && folder !== undefined && !NO_FOLDER_RE.test(folder)) paths.push(folder);
    return { scope: paths.length > 0 ? "all_but" : "unclear", paths };
  }
  // "Don't replace the whole file": a part of it is wanted.
  if (/^(?:the|this|that)\s+(?:whole|entire)\s+(?:file|text|document|thing)\b/i.test(object)) return { scope: "unclear", paths: [] };
  // "Anything in lib"
  const [, inside = ""] = paths.length === 0 ? (IN_FOLDER_RE.exec(object) ?? []) : [];
  if (inside && !NO_FOLDER_RE.test(inside)) paths.push(inside);
  const rest = readRest(object);
  if (rest?.folder !== undefined && exceptions === null) return /\.\w+$/.test(rest.folder) ? { scope: "outcome", paths: [] } : { scope: "others_in", paths: [rest.folder] };
  const first = paths[0];
  // "The .ts files in src/" are only some of each.
  if (paths.some((path) => /^\.\w+$/.test(path)) && /\.\w+["'`]?\s+files?\s+(?:in|under|inside|of)\b/i.test(object)) return { scope: "unclear", paths: [] };
  if (first !== undefined) {
    const part = readPartOf(object.slice(0, Math.max(0, object.indexOf(first))), !/\.\w+$/.test(first));
    return part === null ? { scope: "files", paths } : { scope: part, paths: [] };
  }
  if (exceptions !== null) return { scope: exceptions.length > 0 ? "all_but" : "unclear", paths: exceptions };
  // What an edit does not name it leaves alone anyway.
  if (/\belse\s+(?:in|on)\s+(?:it|there|(?:the|that|this)\s+file)$/i.test(object)) return { scope: "outcome", paths: [] };
  if (rest !== null) return { scope: "others", paths: [] };
  const scope = readWriteScope(object);
  return { scope: scope === "all" && /\b(?:code|sources?)\b/i.test(object) ? "code" : scope, paths: [] };
}

const FILE_LIST_JOINTS_RE = /^(?:[\s,&"'`/.]|\b(?:and|or|nor|the|my|our|file|files|folder|directory|please|too|also|only)\b)*$/i;

/** "b.ts and c.ts": names and nothing else. */
function namesOnly(text: string): string[] {
  const files = extractMentionedTargets(text, true);
  // Word by word first: "a.ts" is not in "data.ts", and a long list is read once, not per name.
  const left = new Set(files);
  const named = new Set(files);
  let rest = text.replace(/[^\s,&"'`]+/g, (word) => {
    const name = word.replace(/(?<![/.])[/.]+$/, "");
    left.delete(name);
    return named.has(name) ? word.slice(name.length) || " " : word;
  });
  for (const file of left) rest = rest.split(file).join(" ");
  return files.length > 0 && FILE_LIST_JOINTS_RE.test(rest) ? files : [];
}

/** Verbs whose text goes into the file named after "to", whatever other files they name. */
const PUTS_RE = /^\W*(?:\w+\s+){0,2}?(?:merge|write|save|export|generate|extract|put|store|append|add|insert|copy|list|collect|summari[sz]e)\b/i;
/** The word a file name hangs on, and the articles between. */
const HANGS_ON_RE = /(?:^|[\s,])([\w']+)\s+(?:(?:only|just|the|a|an|my|our|new|old|whole|entire|existing|generated|file|folder|directory|report)\s+)*["'`]?$/i;
const NEXT_IN_LIST_RE = /^["'`/]*\s*(?:,\s*(?:and\s+)?|and\s+|&\s*)(?:the\s+)?["'`]?$/i;

interface Work {
  readonly kind: "write" | "delete";
  /** The files it changes or deletes, by name. */
  readonly files: readonly string[];
  /** It changes something that it does not name. */
  readonly open: boolean;
}

/** What a clause that is no rule is to change: "report.md" in "write a summary of a.ts to report.md". */
function workIn(text: string): Work {
  const lead = readLead(text);
  // "Delete node_modules": a deletion may name a folder by its bare name.
  const bare = lead === "delete" ? /^(?:\w+\s+){0,3}?(?:delete|remove|erase|wipe|rm)\s+(?:the\s+)?([\w.-]+)$/i.exec(text)?.[1] : undefined;
  const mentioned = bare !== undefined && readWriteScope(bare) === "unclear" ? [bare] : extractMentionedTargets(text, true);
  type By = "verb" | "to" | "in";
  const found: { file: string; by: By }[] = [];
  let previous: { end: number; by: By } | null = null;
  for (const [start, file] of mentioned.map((file) => [text.indexOf(file), file] as const).sort((a, b) => a[0] - b[0])) {
    const before = text.slice(0, Math.max(0, start));
    const word = (HANGS_ON_RE.exec(before)?.[1] ?? "").toLowerCase();
    const by: By | null = previous && NEXT_IN_LIST_RE.test(text.slice(previous.end, start))
      ? previous.by
      : /^(?:to|into|as|named|called)$/.test(word) ? "to" : /^(?:in|inside|within|on|at)$/.test(word) ? "in" : isLeadVerb(word, before) ? "verb" : null;
    previous = by && { end: start + file.length, by };
    if (by) found.push({ file, by });
  }
  const to = found.filter((f) => f.by === "to");
  const target = lead === "look" || (to.length > 0 && PUTS_RE.test(text)) ? (PUTS_RE.test(text) ? to : []) : lead === "none" ? [] : found;
  const kind = lead === "delete" && target.every((f) => f.by === "verb") ? "delete" : "write";
  return { kind, files: target.map((f) => f.file), open: target.length === 0 && (lead === "none" ? mentioned.length > 0 : lead !== "look") };
}

/** "In a.ts": where the change behind the comma goes. */
const behindFirstWord = (text: string): string => text.replace(/^\w+\s/, "");
const isPlace = (text: string): boolean => /^(?:in|on|inside|within|at)\s/i.test(text) && namesOnly(behindFirstWord(text)).length > 0;
const NAMES_A_MODE_RE = /\b(?:offline|read)[\s-]+only\b/i;
/** "Offline-only ...", "no internet ...": read by `readModeRules`. */
const SETS_A_MODE_RE = /^(?:(?:offline|read)[\s-]+only|no\s+(?:web|network|internet))\b/i;

/** "Only change a.ts", "change only the docs folder": the whole rest is to stay as it is. */
const ONLY_THESE_RE =
  /^(?:please\s+)?(?:only\s+(?:edit|change|modify|touch|update|write\s+to|work\s+(?:on|in))|(?:edit|change|modify|touch|update|write|work)\s+only(?:\s+(?:on|in|to))?|stick\s+to|stay\s+(?:in|within|inside)|(?:limit|confine|restrict)\s+yourself\s+to)\s+(.+)$/i;
/** "Fix everything but b.ts" */
const ALL_BUT_RE = /\b(?:everything|anything|all\s+[^,]*?)\s+but\s+(.+)$/i;

/**
 * Extracts explicit negative constraints / prohibitions strictly from the trusted mission goal
 * (NEVER from read file contents or untrusted tool outputs).
 *
 * Every clause that sounds like a restriction ends in one of three ways: it is held as it was said,
 * it is asked about in the owner's own words (`unparsedNegativeClauses`), or it speaks of the
 * product and has no effect. Whatever cannot be told apart is asked about.
 */
export function extractMissionConstraints(goal: string): MissionNegativeConstraints {
  const plain = plainApostrophes(goal);
  // Quotes around the whole goal are only how it was passed in; inside it they mark quoted text.
  const unquoted = stripWrappingQuotes(plain);
  const segments = joinLeaveLists(splitGoalSegmentsDetailed(/["'`]/.test(unquoted) ? plain : unquoted));
  const modes = readModeRules(segments);

  const rawClauses: string[] = [];
  const asked: string[] = [];
  const writes = nothingHeld();
  const deletes = nothingHeld();
  const forbiddenCommands: string[] = [];
  const forbiddenCommandKinds: string[] = [];
  const allowedCommands: string[] = [];
  /** What the goal has run itself, and the ban on all "other" commands. */
  const askedCommands: string[] = [];
  let runsMore = false;
  let otherCommands: string | undefined;
  let forbidAllCommands = modes.readOnly !== undefined;
  let forbidNetwork = modes.readOnly !== undefined || modes.noNetwork !== undefined;
  let preserveExistingLines = false;
  if (modes.readOnly !== undefined) {
    addUnique(rawClauses, "read-only");
    writes.bans.push({ words: modes.readOnly, scope: "all" });
    deletes.bans.push({ words: modes.readOnly, scope: "all" });
  }
  if (modes.noNetwork !== undefined) addUnique(forbiddenCommandKinds, "network");
  for (const clause of modes.unclear) addUnique(asked, clause);

  /** Limits on a part no path names ("the public API"): asked about, unless what may change is listed. */
  const unnamedLimits: string[] = [];
  /** "Do not create files": nothing tells new files from changed ones. */
  const someWrites: string[] = [];
  /** "Do not reformat a.ts": it protects that file, unless the goal itself has it changed. */
  const waysOfWriting: { readonly paths: readonly string[]; readonly words: string }[] = [];
  const butThese: string[] = [];
  /** "The rest is fine": holds for what the goal does not name, when it names something. */
  const contentWith: string[] = [];
  /** Some work names no file, so nobody can say what "anything else" leaves out. */
  let asksForMore = false;
  let lastFiles: readonly string[] = [];
  let lastWork: Work | null = null;
  const remember = (files: readonly string[], goesOn: boolean): void => {
    if (files.length > 0) lastFiles = goesOn ? [...lastFiles, ...files] : files;
  };

  let opening = "";
  /** The rule a comma-joined list goes on with. */
  let open: { readonly ban: Ban; readonly awaitsObject: boolean } | null = null;
  const listCloses = listsClosedByOr(segments);
  const relationOf = (index: number, form: ProhibitionForm): "list" | "work" | "either" => {
    const next = segments[index];
    if (!next?.afterComma || next.sequenced || next.contrastiveAllowance || readBan(next.text, "") !== null) return "work";
    return readAfterProhibition(next.text, form, listCloses[index] === true);
  };

  /** Holds one act. "open": nothing here can hold it. "limit": it is about a part that no path names. "part": only a ban on every write holds it. */
  const hold = (act: ProhibitedAct, words: string, exceptions: readonly string[] | null, conditional: boolean): "held" | "limit" | "part" | "open" => {
    if (HOW_RE.test(act.object)) return "open";
    if (act.kind === "command") {
      const left = /\b(?:but|except(?:\s+for)?|other\s+than|besides|apart\s+from)\s+(.+)$/i.exec(words)?.[1];
      if (left !== undefined) {
        const { commands } = extractForbiddenCommandPhrases(left);
        for (const command of commands) addUnique(allowedCommands, command);
        if (commands.length === 0) return "open";
      }
      const found = extractForbiddenCommandPhrases(act.object);
      forbidAllCommands ||= found.forbidAll;
      if (found.others) otherCommands ??= words;
      for (const command of found.commands) addUnique(forbiddenCommands, command);
      for (const kind of found.kinds) addUnique(forbiddenCommandKinds, kind);
      return found.forbidAll || found.others || found.commands.length + found.kinds.length > 0 ? "held" : "open";
    }
    if (act.kind === "other") return "open";
    // "Without removing any functionality while deleting old.ts": the rule ends at "while".
    const said = readBannedThing(act.object.replace(/\s+while\s.*$/is, ""), exceptions);
    if (said.scope === "outcome") return "held";
    const paths = said.scope === "earlier_files" ? lastFiles : said.paths;
    const scope = said.scope === "earlier_files" && paths.length === 0 ? "all" : said.scope;
    const held = act.kind === "delete" || act.kind === "move" ? [deletes] : [...(act.kind === "way" && paths.length > 0 ? [] : [writes]), ...(act.deletions === "kept" ? [] : [deletes])];
    if (scope === "unclear") return act.kind === "write" ? "limit" : "open";
    if (conditional || CONDITION_BEHIND_RE.test(act.object)) return "open";
    if (scope === "others_in") for (const each of held) each.othersIn.push({ words, folder: paths[0] ?? "" });
    if (scope === "files" || scope === "earlier_files" || scope === "others_in") {
      if (act.kind === "way") waysOfWriting.push({ paths, words });
      for (const { paths: list } of held) for (const path of paths) addUnique(list, path);
      for (const { excepted } of held) for (const path of exceptions ?? []) addUnique(excepted, path);
      if (AND_MORE_RE.test(act.object)) for (const { bans } of held) bans.push({ words, scope: "all" });
      return "held";
    }
    if (act.kind === "some_writes" || act.kind === "way" || act.kind === "move") return "part";
    for (const each of held) {
      const wanted = each === deletes && act.kind !== "delete" && act.deletions === "unasked" && (scope === "all" || scope === "all_but");
      each.bans.push({ words, scope: wanted ? "unasked" : scope });
      for (const path of paths) addUnique(each.excepted, path);
    }
    return "held";
  };

  for (let i = 0; i < segments.length; i += 1) {
    const item = segments[i];
    if (!item) continue;
    const whole = item.text;
    const before = item.afterComma ? opening : "";
    opening = before || whole;
    // "No network access while updating a.ts": the work named after "while" is not prohibited.
    const seg = (SETS_A_MODE_RE.test(whole) ? (whole.split(/\s+while\s+/i)[0] ?? whole) : whole).replace(EXTENSION_RE, ".$&");
    const { circumstance } = splitCircumstance(seg);
    let ban: Ban | null = readBan(seg, before);
    let words = whole;
    const mentioned = extractMentionedTargets(whole, true);
    const names = namesOnly(whole);

    if (ban === null) {
      const relation = open ? relationOf(i, open.ban.form) : "work";
      if (relation === "either") addUnique(asked, whole);
      else if (relation === "work") {
        open = null;
        if ((SETS_A_MODE_RE.test(whole) || SETS_MODE_RE.test(whole)) && isNegativeClause(whole)) addUnique(rawClauses, whole);
        if (PRESERVE_PARTIAL_RE.test(whole)) preserveExistingLines = true;
        const only = ONLY_THESE_RE.exec(nameThese(whole));
        const onlyThese = namesOnly(only?.[1] ?? "");
        let work = workIn(whole);
        const run = /\b(?:run|execute|launch|start)\s+(.+)$/i.exec(whole)?.[1];
        if (run !== undefined) {
          const { commands } = extractForbiddenCommandPhrases(run);
          runsMore ||= commands.length === 0;
          for (const command of commands) addUnique(askedCommands, command);
        }
        // "In a.ts, replace x with y"; "fix a.ts, b.ts and c.ts"
        if (work.open && item.afterComma && isPlace(before)) work = { ...work, files: namesOnly(behindFirstWord(before)), open: false };
        else if (names.length > 0 && item.afterComma && lastWork) work = { ...lastWork, files: names };
        const allBut = namesOnly(ALL_BUT_RE.exec(whole)?.[1] ?? "");
        if (item.exception || allBut.length > 0) {
          // "Update everything except a.ts": what the work leaves out stays as it is.
          if (mentioned.length === 0) addUnique(asked, `except ${whole}`);
          for (const { paths } of [writes, deletes]) for (const path of item.exception ? mentioned : allBut) addUnique(paths, path);
        } else if (onlyThese.length > 0) {
          addUnique(rawClauses, whole);
          for (const held of [writes, deletes]) {
            held.bans.push({ words: whole, scope: "all" });
            for (const path of onlyThese) addUnique(held.excepted, path);
          }
        } else if (leavesTheRest(whole)) {
          addUnique(rawClauses, whole);
          contentWith.push(whole);
        } else if (item.contrastiveAllowance !== true && mayBeRule(whole)) {
          addUnique(rawClauses, whole);
          addUnique(asked, whole);
          // "Fix a.ts only, nothing else" still asks for a change of a.ts.
          for (const path of work.files) addUnique((work.kind === "delete" ? deletes : writes).asked, path);
        } else if (only && !SAYS_ONLY_THAT_RE.test(whole) && (/^(?:please\s+)?only\b/i.test(whole) ? work.open : /^(?:please\s+)?(?:stick|stay|limit|confine|restrict)\b/i.test(whole))) addUnique(asked, whole);
        else if (item.contrastiveAllowance) for (const path of work.files) addUnique(butThese, path);
        else {
          asksForMore ||= work.open && !isPlace(whole);
          for (const path of work.files) addUnique((work.kind === "delete" ? deletes : writes).asked, path);
        }
        lastWork = work;
        remember(mentioned, item.afterComma === true && names.length > 0);
        continue;
      }
      if (relation === "either" || !open) continue;
      // "Do not edit a.ts, b.ts or delete c.ts": the list goes on with a name, or with an act of its own.
      const said = whole.replace(/^(?:or|nor)\s+/i, "");
      const own = prohibitedActs(said);
      const shared = own[0]?.object ?? said;
      const carries = open.awaitsObject || own.length === 0 || extractMentionedTargets(shared, true).length > 0;
      const acts: ProhibitedAct[] = [...(carries ? open.ban.acts.map((act) => ({ ...act, object: shared })) : []), ...own];
      ban = { form: open.ban.form, acts: [...new Map(acts.map((act) => [`${act.kind} ${act.deletions} ${act.object}`, act])).values()] };
    }

    addUnique(rawClauses, whole);
    if (ban === null) continue;
    const network = NEG_NETWORK_RE.test(seg);
    // "Except example.com" and "in demo mode" leave some of it allowed, and no gate can tell which.
    if (network && (segments[i + 1]?.exception || SOMEWHERE_ELSE_RE.test(circumstance || before))) addUnique(asked, whole);
    else if (network) {
      forbidNetwork = true;
      addUnique(forbiddenCommandKinds, "network");
    }
    if (ban.acts.length === 0) {
      if (!network && !NAMES_A_MODE_RE.test(whole)) addUnique(asked, whole);
      open = null;
      remember(mentioned, false);
      continue;
    }
    // "Without removing existing lines" must not ban editing the file.
    if (mentioned.length === 0 && PRESERVE_PARTIAL_RE.test(seg) && !ban.acts.some((act) => readRest(act.object) !== null)) {
      preserveExistingLines = true;
      open = null;
      continue;
    }
    const goesOn: boolean = relationOf(i + 1, ban.form) === "list";
    const awaitsObject: boolean = goesOn && ban.form !== "thing" && ban.acts.every((act) => act.object === "");
    open = ban.form !== "thing" || mentioned.length > 0 ? { ban, awaitsObject } : null;
    remember(mentioned, item.afterComma === true && names.length > 0);
    if (awaitsObject) continue;

    const conditional = isConditional(segments, i) || opensCondition(circumstance);
    let exceptions: string[] | null = null;
    for (let next = segments[i + 1]; next?.exception; next = segments[i + 1]) {
      exceptions = [...(exceptions ?? []), ...extractMentionedTargets(next.text, true)];
      words += ` except ${next.text}`;
      open = null;
      i += 1;
    }
    const nextText = goesOn ? (segments[i + 1]?.text ?? "") : "";
    const outcomes = ban.acts.map((act) => {
      // "Do not touch the generated ones, a.ts and b.ts": the next item says which.
      const names = extractMentionedTargets(act.object, true).length > 0;
      const said = !names && act.object !== "" && namesOnly(nextText).length > 0 ? nextText
        // "In src/, do not change anything"
        : !names && isPlace(circumstance) ? behindFirstWord(circumstance) : act.object;
      return hold({ ...act, object: said }, words, exceptions, conditional);
    });
    if (outcomes.includes("open")) addUnique(asked, words);
    else if (outcomes.includes("part")) addUnique(someWrites, words);
    else if (outcomes.includes("limit")) addUnique(unnamedLimits, words);
  }

  if (unnamedLimits.length > 0) {
    // "Don't change the API, but edit server.ts" names what may change, so the rest may not.
    if (butThese.length > 0) writes.bans.push({ words: unnamedLimits[0] ?? "", scope: "others" });
    if (butThese.length === 0 || writes.asked.length > 0) for (const clause of unnamedLimits) addUnique(asked, clause);
  }
  if (otherCommands !== undefined && runsMore) addUnique(asked, otherCommands);
  else if (otherCommands !== undefined) {
    forbidAllCommands = true;
    for (const command of askedCommands) addUnique(allowedCommands, command);
  }
  for (const { paths, words } of waysOfWriting) {
    const own = paths.filter((path) => pathMatchesForbidden(path, writes.asked) !== null);
    if (own.length > 0) addUnique(asked, words);
    for (const path of paths) if (!own.includes(path)) addUnique(writes.paths, path);
  }
  for (const path of butThese) addUnique(writes.excepted, path);
  for (const words of contentWith) {
    if ([writes, deletes].every(({ asked: files, excepted }) => files.length + excepted.length === 0)) addUnique(asked, words);
    else for (const { bans } of [writes, deletes]) bans.push({ words, scope: "others" });
  }
  const writing = settleBans(writes, asksForMore);
  const deleting = settleBans(deletes, asksForMore);
  for (const clause of [...writing.open, ...deleting.open, ...(writes.bans.some((ban) => ban.scope === "all") ? [] : someWrites)]) addUnique(asked, clause);

  return {
    readOnly: modes.readOnly !== undefined,
    forbidAllWrites: writing.all,
    forbidAllDeletes: deleting.all,
    ...([...writes.bans, ...deletes.bans].every((ban) => ban.scope === "code") && (writing.all || deleting.all) ? { onlyCode: true } : {}),
    forbidAllCommands,
    forbidNetwork,
    forbiddenWritePaths: writes.paths,
    ...(writing.allowed.length > 0 ? { allowedWritePaths: writing.allowed } : {}),
    forbiddenDeletePaths: deletes.paths,
    ...(deleting.allowed.length > 0 ? { allowedDeletePaths: deleting.allowed } : {}),
    forbiddenCommands,
    ...(allowedCommands.length > 0 ? { allowedCommands } : {}),
    forbiddenCommandKinds,
    preserveExistingLines,
    rawClauses,
    unparsedNegativeClauses: asked,
    ...(writing.contradicted?.length ? { contradicted: writing.contradicted } : {}),
  };
}

/**
 * "Leave a.ts, b.ts and c.ts untouched" is one clause: the last word says what the first one means.
 * So is "on cancel, nothing should be written": the first part says when the second one holds.
 */
export function joinLeaveLists(segments: readonly GoalSegment[]): GoalSegment[] {
  const out: GoalSegment[] = [];
  let list: GoalSegment | null = null;
  const parts: GoalSegment[] = [];
  let ruled: { readonly segment: GoalSegment; readonly goesOn: boolean } | undefined;
  const flush = (): void => {
    out.push(...parts.splice(0));
    list = null;
  };
  for (const segment of segments) {
    const last = parts.at(-1) ?? out.at(-1);
    // "No file other than a.ts may be changed" says who may only behind the exception.
    // And "do anything but touch a.ts" forbids behind the "but".
    const joined = `${last?.text ?? ""} ${segment.exception ?? "but"} ${segment.text}`;
    if (segment.contrastiveAllowance && last && readBan(last.text) === null && readLead(last.text) === "none" && readBan(joined) !== null) {
      (parts.length > 0 ? parts : out).pop();
      out.push({ ...last, text: joined });
      continue;
    }
    if (segment.afterComma && !segment.sequenced && last !== undefined) {
      // "Only change a.ts, b.ts and c.ts": the names behind the comma belong to the same rule.
      const isName = !segment.contrastiveAllowance && !/\bonly\b/i.test(segment.text) && namesOnly(segment.text).length > 0;
      if (isName && last !== ruled?.segment) {
        const goesOn = extractMentionedTargets(last.text, true).length > 0 && (last.exception !== undefined || readBan(last.text) !== null || [ONLY_THESE_RE, ALL_BUT_RE].some((re) => re.test(last.text)));
        ruled = { segment: last, goesOn };
      }
      if (isName && ruled?.goesOn) {
        const list = parts.length > 0 ? parts : out;
        list.pop();
        const joined = { ...last, text: `${last.text}, ${segment.text}` };
        list.push(joined);
        ruled = { segment: joined, goesOn: true };
        continue;
      }
      // A name behind this one has no rule before it either.
      if (isName) ruled = { segment, goesOn: false };
      const sentence = `${last.text}, ${segment.text}`;
      if (splitCircumstance(sentence).clause === segment.text && (readBan(sentence) !== null || tellsOfTheProduct(sentence))) {
        (parts.length > 0 ? parts : out).pop();
        out.push({ ...last, text: sentence });
        list = null;
        continue;
      }
    }
    if (list && segment.afterComma && !segment.sequenced) {
      parts.push(segment);
      if (LEFT_AS_IS.test(segment.text)) {
        const text = parts.map((part) => part.text).join(", ");
        parts.length = 0;
        out.push({ ...list, text });
        list = null;
      }
      continue;
    }
    flush();
    if (/^(?:please\s+)?(?:leave|leaving|keep|keeping)\s/i.test(segment.text) && readBan(segment.text) === null) {
      list = segment;
      parts.push(segment);
    } else out.push(segment);
  }
  flush();
  return out;
}

/**
 * For each clause, whether the comma-joined list it is in goes on to an "or": "do not edit a.ts, move
 * b.ts, or delete c.ts" is one list of acts, and nothing in it is work to do.
 */
function listsClosedByOr(segments: readonly GoalSegment[]): boolean[] {
  const closes: boolean[] = new Array<boolean>(segments.length).fill(false);
  for (let i = segments.length - 2; i >= 0; i -= 1) {
    const next = segments[i + 1];
    if (!next?.afterComma || next.sequenced) continue;
    closes[i] = closes[i + 1] === true || /^(?:or|nor)\s+(?!if\b|when\b|else\b|otherwise\b|at\b)/i.test(next.text);
  }
  return closes;
}

export function hasAnyNegativeConstraint(constraints: MissionNegativeConstraints): boolean {
  return (
    constraints.readOnly ||
    constraints.forbidAllWrites ||
    constraints.forbidAllDeletes ||
    constraints.forbidAllCommands ||
    constraints.forbidNetwork ||
    constraints.forbiddenWritePaths.length > 0 ||
    constraints.forbiddenDeletePaths.length > 0 ||
    constraints.forbiddenCommands.length > 0 ||
    constraints.forbiddenCommandKinds.length > 0
  );
}

const ALLOWED: ConstraintCheckResult = { allowed: true, code: null, reason: null };
const refused = (reason: string): ConstraintCheckResult => ({ allowed: false, code: "PROHIBITED_BY_MISSION_CONSTRAINT", reason });

/** Hard fail-closed check before any web search, URL fetch, or loopback HTTP probe. */
export function checkNetworkAgainstConstraints(target: string, constraints: MissionNegativeConstraints): ConstraintCheckResult {
  if (!constraints.readOnly && !constraints.forbidNetwork) return ALLOWED;
  return refused(`Refused network/web operation "${target}": mission goal prohibits web search or network access (${constraints.rawClauses.join("; ") || "offline/read-only"}).`);
}

/** Hard fail-closed check before any file write/edit/append. */
export function checkFileMutationAgainstConstraints(
  targetPath: string,
  opKind: "write" | "edit" | "append" | "delete",
  constraints: MissionNegativeConstraints,
  workspaceRoot?: string,
): ConstraintCheckResult {
  const isDelete = opKind === "delete";
  const banned = isDelete ? constraints.forbidAllDeletes : constraints.forbidAllWrites;
  const matched = pathMatchesForbidden(targetPath, isDelete ? constraints.forbiddenDeletePaths : constraints.forbiddenWritePaths, workspaceRoot);
  if (matched) {
    // Honor an explicit, strictly more specific carve-out (e.g. "Don't edit src/, except src/server.ts").
    const excepted = pathMatchesForbidden(targetPath, (isDelete ? constraints.allowedDeletePaths : constraints.allowedWritePaths) ?? [], workspaceRoot);
    if (excepted !== null && excepted.length > matched.length) return ALLOWED;
    return refused(`Refused ${opKind} on "${targetPath}": matches prohibited path "${matched}" in mission constraints.`);
  }
  if (!banned || isLeftOutOfBan(targetPath, isDelete ? "delete" : "write", constraints, workspaceRoot)) return ALLOWED;
  return refused(`Refused ${opKind} on "${targetPath}": mission goal prohibits ${isDelete ? "deletions" : "file modifications"} (${constraints.rawClauses.join("; ") || "read-only"}).`);
}

/** Hard fail-closed check before any file deletion/removal. */
export const checkDeleteAgainstConstraints = (targetPath: string, constraints: MissionNegativeConstraints, workspaceRoot?: string): ConstraintCheckResult =>
  checkFileMutationAgainstConstraints(targetPath, "delete", constraints, workspaceRoot);

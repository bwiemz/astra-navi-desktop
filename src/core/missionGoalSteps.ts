import { type GoalSegment, isNegativeClause, joinLeaveLists, splitGoalSegmentsDetailed, withoutModeBehind } from "./missionConstraints.ts";
import { findNumberedReferences, maskQuotedText, NUMBER_SOURCE, QUOTED } from "./missionLineRefs.ts";
import { isOrder, KEPT_ANYWAY, KEPT_STATE, KEPT_THINGS, ONLY_THAT_ONE } from "./missionRuleClauses.ts";
import { extractMentionedFiles, FILE_PATH_TOKEN_SOURCE, NAME_CHARS, onOneLine } from "./missionPaths.ts";

/**
 * The steps of a goal, one clause each (`src/core/missionGoalSteps.ts`).
 *
 * A goal is split at sentence ends, "and", "then" and commas. Some of those cuts go through a
 * single step: "On line 3 of a.txt, change x to y", "PORT, HOST and NAME from app.env", "read a.txt
 * and write a summary to b.md". Those parts are put together again here, and nothing else is.
 */

/** What a goal has to look like, for every answer that asks for a clearer one. */
export const GOAL_HELP =
  'Name the file and say what should happen, one step per sentence. For example: Replace "old text" with "new text" in notes.txt. Set port to 9000 in config.ini. Extract version from package.json into report.md. Run npm test.';

const FILE = `["'\`]?(?:${FILE_PATH_TOKEN_SOURCE}|(?:[${NAME_CHARS}]+/)*\\.[a-zA-Z][\\w.-]*)["'\`]?`;
const has = (source: string, flags = "i"): RegExp => new RegExp(source, flags);

const FILLER = "(?:(?:and|then|also|please|now|next|finally|first|just|afterwards|so)\\s+)*";
/** "First, in b.txt": matches only what stands before the place. */
const PLACE_ONLY_RE = has(`^${FILLER}(?=(?:only\\s+)?(?:on|in|at|inside|within)\\s+(?:the\\s+)?(?:file\\s+)?(?:${FILE}|(?:[\\w-]+\\s+){0,3}lines?\\b))`);
const CHANGE_LEAD_RE = has(`^${FILLER}(?:change|replace|set|update|swap|substitute|modify|edit|turn|switch|rename|make|fix|append|add|insert)\\b`);
const ANY_VERB_LEAD_RE = has(
  `^${FILLER}(?:change|replace|set|update|swap|substitute|modify|edit|turn|switch|rename|make|fix|write|create|save|generate|produce|output|record|document|export|put|store|append|add|insert|delete|remove|erase|drop|clear|move|copy|sort|extract|pull|get|collect|gather|take|list|read|open|show|find|search|inspect|check|verify|audit|scan|review|analy[sz]e|summari[sz]e|count|run|execute|test|build|compile|lint|publish|deploy|release|submit|send|push|merge|commit|email|do|don't|don\u2019t|never|keep|leave|preserve|stop|wait|install|start)\\b`,
);
/** "If it works", "only when it is there": when to do a step. */
export const CONDITION_LEAD_RE = has(`^${FILLER}(?:only\\s+(?:if|when)|unless|if|when|whenever|once|until|in\\s+case|provided|assuming|as\\s+(?:soon|long)\\s+as|should)\\b`);
const LIMIT_LEAD_RE = has(`^${FILLER}(?:only|except|unless|if|when|apart\\s+from|other\\s+than|once(?=[\\s.]*$)|(?:the\\s+)?(?:very\\s+)?first\\s+(?:one|match|occurrence|instance)|(?:all|every\\s+one|each)\\s+of\\s+them(?=\\s*(?:$|[.,(]|(?:in|on)\\b))|whole\\s+words?|everywhere|throughout|wherever|(?:in|at)\\s+(?:all|every)\\s+(?:places?|occurrences?))\\b`);
export const leadsWithVerb = (text: string): boolean => ANY_VERB_LEAD_RE.test(text);
const LISTS_THINGS_RE = has(`^${FILLER}(?:write|create|save|generate|produce|output|record|export|put|store|extract|pull|get|collect|gather|copy|take|list)\\b`);
const TAKES_TEXT_RE = has(`^${FILLER}(?:write|save|append|add|put|replace|change|set|update)\\b`);
const ENDS_IN_LINES_RE = has(`\\blines?\\s+(?:${NUMBER_SOURCE}|\\d+\\s*-\\s*\\d+)(?:\\s*,\\s*(?:\\d+))*$`);
const STARTS_WITH_NUMBERS_RE = has(`^(?:and\\s+)?(?:lines?\\s+)?(?:\\d+|${NUMBER_SOURCE})\\b`);
const FILES_ONLY_RE = has(`^(?:and\\s+)?(?:in\\s+)?${FILE}(?:\\s*(?:,|and|&)\\s*(?:and\\s+)?${FILE})*[.\\s]*$`);
const FROM_FILE_ONLY_RE = has(`^${FILLER}(?=from\\s+(?:the\\s+)?(?:file\\s+)?${FILE}$)`);
const NAMES_A_FILE_RE = has(FILE);
export const NAMES_LINES_RE = /\blines?\b/i;
/** "in b.txt" + "not a.txt" */
const NOT_THESE_FILES_RE = has(`^(?:(?:and|but)\\s+)?not\\s+(?:in\\s+|to\\s+|on\\s+)?${FILE}(?:\\s*(?:,|and|or|&)\\s*(?:(?:and|or|in)\\s+)*${FILE})*[.\\s]*$`);

const SAVES_IT_RE = has(
  `^${FILLER}(?:save|write|put|store|record|export|output|copy|append|add|list|collect)\\s+(?:it|them|that|this|those|these|(?:the|its|their|your)\\s+(?:results?|output|values?|summary|report|contents?|findings|list|count|number|total|answer)|what\\s+(?:you\\s+(?:find|found|read|see|saw)|it\\s+says))\\s+(?:all\\s+)?(?:in|to|into|as|under)\\s+(?:a\\s+|the\\s+)?(?:(?:new\\s+)?(?:file|report)\\s+)?(?:named\\s+|called\\s+)?(${FILE})[.\\s]*$`,
);
const EXTRACT_LEAD_RE = has(`^${FILLER}(?:extract|pull|get|copy|collect|gather|take|list|find|read)\\b`);
const LOOKS_AT_RE = has(`^${FILLER}(?:only\\s+)?(?:read|open|inspect|summari[sz]e|analy[sz]e|review|check|look\\s+at|go\\s+through|scan)\\s+(?:(?:only|through|all\\s+of)\\s+)?(?:the\\s+)?(?:file\\s+)?(${FILE})(?:\\s+(?:file|document))?(?:\\s+(?:only|first|carefully))?[.\\s]*$`);
/** "Edit a.txt and replace x with y", "go to a.txt, find x": where the next step is done. */
const GOES_TO_RE = has(`^${FILLER}(?:edit|change|modify|update|go\\s+to|switch\\s+to|use|take)\\s+(?:the\\s+)?(?:file\\s+)?(${FILE})$`);
const LOOKS_FOR_RE = has(`^${FILLER}(?:read|open|inspect|review|check|search|look\\s+(?:at|in|into|through)|go\\s+through|scan)\\s+(?:the\\s+)?(?:file\\s+)?(${FILE})\\s+for\\s+(.+)$`);
const COUNTS_RE = has(`^${FILLER}(?:count|add\\s+up)\\s+(.+)$`);
const WRITES_ABOUT_IT_RE = has(`^${FILLER}(?:write|create|save|generate|make|produce)\\b`);
const SUMMARIZES_INTO_RE = has(`^${FILLER}summari[sz]e\\s+((?:(?:the\\s+)?contents?\\s+of\\s+)?(?:the\\s+file\\s+)?${FILE}|it|its\\s+contents?|this|that|the\\s+(?:file|contents?))\\s+(?:in|into|to|as|and\\s+(?:save|write|put|store)\\s+(?:it|that|this|the\\s+summary)\\s+(?:in|into|to|as))\\s+(?:a\\s+|the\\s+)?(?:(?:new\\s+)?(?:file|report)\\s+)?(?:named\\s+|called\\s+)?(${FILE})[.\\s]*$`);
const SUMMARY_OF_IT_RE = /\b(?:summary|report|overview)\s+(?:of|about|on|from)\s+(it|its\s+contents?|this|that|the\s+(?:file|contents?))\b(?!\s+(?:of|in)\b)/i;
const FINDS_RE = has(`^${FILLER}(?:find|locate|look\\s+for|search\\s+for)\\s+(?:all\\s+|every\\s+|each\\s+)?(?:the\\s+)?(?:occurrences?\\s+of\\s+|(?:word|text)\\s+)?(.+?)(\\s+(?:in|on|inside|within)\\s+.+)?$`);
const CHANGES_IT_RE = has(`^(${FILLER}(?:replace|change|swap|turn|rename)\\s+)(?:(?:it|them|that|this|those|these|each(?:\\s+of\\s+them)?|(?:all|both)(?:\\s+of\\s+them)?)\\s+)?((?:with|by|to|into)\\s+.+)$`);

/** "(line 3)", "line 3 only" and "only on lines 2-4": a part that names lines and nothing else. */
function onlyLines(part: string): string | null {
  const masked = maskQuotedText(part);
  const [ref, more] = findNumberedReferences(masked);
  if (!ref || more) return null;
  const around = `${masked.slice(0, ref.start)}|${masked.slice(ref.end)}`;
  return /^[\s([]*(?:(?:and|but|only|just|on|in|at|the)\s+)*\|\s*(?:only|please)?[\s.)\]]*$/i.test(around) ? part.slice(ref.start, ref.end) : null;
}

/** "Only the color", "one change only", "at most two", "just that": how much is to change, in words that name no place. */
export const limitsTheWhole = (clause: string): boolean => {
  const said = maskQuotedText(clause).replace(ONLY_CHANGE_RE, "only ");
  return HOW_MUCH_RE.test(said) && !WHERE_RE.test(said.replace(HOW_MUCH_RE, " ")) && !NAMES_A_FILE_RE.test(said) && !isOrder(said.replace(/^only\s+/i, ""));
};
const HOW_MUCH_RE = /\b(?:only|solely|exactly|nothing\s+but|single|max(?:imum)?|min(?:imum)?|at\s+(?:most|least)|up\s+to|(?:no\s+)?(?:more|less|fewer)\s+than)\b/i;
const WHERE_RE = /\b(?:lines?|first|once|whole|words?|if|when|in|on|at)\b|\uE000/i;
const ONLY_CHANGE_RE = has(`^${FILLER}(?:only\\s+(?:change|edit|touch|modify|update|replace|do)|(?:change|edit|touch|modify|update|replace|do)\\s+(?:only|just|exactly))\\s+`);

/** "Only change the word blue": says nothing new behind a step that changes that word. */
const ONLY_WORD_RE = /^(?:(?:only|just)\s+(?:change\s+)?|change\s+(?:only|just)\s+)the\s+(?:word|text)\s+["'`]?([\w-]+)["'`]?[.\s]*$/i;

/** Joins two parts of one step, or returns null when they are two steps. `before` is no rule. */
function joinParts(before: string, part: string, afterComma: boolean): string | null {
  if (NOT_THESE_FILES_RE.test(part) && ANY_VERB_LEAD_RE.test(before) && NAMES_A_FILE_RE.test(before)) return `${before}, ${part}`;
  if (isNegativeClause(part)) return null;
  const lines = CHANGE_LEAD_RE.test(before) ? onlyLines(part) : null;
  if (lines !== null) return `${before} on ${lines}`;
  const mask = maskQuotedText(before);
  const from = EXTRACT_LEAD_RE.test(part) ? FROM_FILE_ONLY_RE.exec(before) : null;
  const place = from ?? (CHANGE_LEAD_RE.test(part) && !/\b(?:to|with|from)\b/i.test(mask) ? PLACE_ONLY_RE.exec(before) : null);
  if (place) {
    // Two places for one change would be a contradiction, so both parts stay as they are.
    return !from && NAMES_A_FILE_RE.test(before) && NAMES_A_FILE_RE.test(part) ? null : `${part} ${before.slice(place[0].length)}`;
  }
  const saved = SAVES_IT_RE.exec(part);
  if (saved?.[1] && NAMES_A_FILE_RE.test(before)) {
    const looked = LOOKS_AT_RE.exec(before);
    if (looked?.[1]) return `Write a summary of ${looked[1]} to ${saved[1]}`;
    const counts = COUNTS_RE.exec(before);
    if (counts?.[1]) return `Write the number of ${counts[1]} to ${saved[1]}`;
    const looksFor = LOOKS_FOR_RE.exec(before);
    if (looksFor?.[1] && looksFor[2]) return `Extract ${looksFor[2]} from ${looksFor[1]} into ${saved[1]}`;
    if (EXTRACT_LEAD_RE.test(before)) return `${before.replace(/^(?:[\s\S]*?)\b(?:find|read|list|get|take)\b/i, "Extract")} into ${saved[1]}`;
  }
  const onlyWord = ONLY_WORD_RE.exec(part)?.[1];
  if (onlyWord && has(`^${FILLER}(?:replace|change|swap|turn)\\s+(?:the\\s+word\\s+)?["'\`]?${onlyWord}["'\`]?\\s`).test(before)) return before;
  if (CHANGE_LEAD_RE.test(before) && LIMIT_LEAD_RE.test(part) && !limitsTheWhole(part)) return `${before} ${part}`;
  const changed = CHANGES_IT_RE.exec(part);
  const searched = LOOKS_FOR_RE.exec(before);
  const [, text, foundIn = ""] = FINDS_RE.exec(before) ?? ["", searched?.[2], ` in ${searched?.[1] ?? ""}`];
  if (text && changed) return `${changed[1] ?? ""}${text} ${changed[2] ?? ""}${NAMES_A_FILE_RE.test(part) ? "" : foundIn}`;
  if (!afterComma || ANY_VERB_LEAD_RE.test(part)) return null;
  if (ENDS_IN_LINES_RE.test(mask) && STARTS_WITH_NUMBERS_RE.test(part)) return `${before}, ${part}`;
  if (FILES_ONLY_RE.test(part) && NAMES_A_FILE_RE.test(before)) return `${before}, ${part}`;
  // "Create report.md with PORT" + "HOST" + "NAME from app.env"
  if (LISTS_THINGS_RE.test(before) && !/\bfrom\s+\S/i.test(mask) && /^[\w"'`]/.test(part) && !/^(?:while|without|but|with|preserv|keep|leav|no|not)/i.test(part)) {
    return `${before}, ${part}`;
  }
  // "Write Hello" + "world to a.txt"
  if (TAKES_TEXT_RE.test(before) && !NAMES_A_FILE_RE.test(before) && NAMES_A_FILE_RE.test(part)) return `${before}, ${part}`;
  return null;
}

const RUN_LEAD_RE = has(`^${FILLER}(?:run|execute|start|launch|test|build)\\b`);
/** The joint is looked for first: a long name would be read again from each of its letters. */
const STEP_BEHIND_PLACE_RE = has(
  `(\\s*,?\\s+(?:and(?:\\s+(?:then|also))?|then)\\s+)(?<=(?:${FILE}|\\blines?\\s+\\d+(?:\\s*(?:-|to|,|and)\\s*\\d+)*)\\1)(?!(?:in|on|at|of|from|to|into|the|an?|its|with|all|every|by|for)\\b)(?=[a-z][\\w'\u2019-]*\\s+\\S)`,
  "gi",
);

const PAIR = `(?:the\\s+)?[\\w.-]+\\s+(?:to|with|=)\\s+[^\\s,;]+`;
const JOINS_PAIRS = "(?:\\s*,\\s*(?:and\\s+)?|\\s+and\\s+)";
const PAIRS_RE = has(`^(${FILLER}(?:set|change|replace)\\s+)(${PAIR}(?:${JOINS_PAIRS}${PAIR})+)(\\s+in\\s+(?:the\\s+file\\s+)?${FILE})[.\\s]*$`);
/** "Set width to 1024 and height to 768 in app.ini" as one step for each; none when it holds other words as well. */
export function stepsOfPairs(clause: string): readonly string[] {
  const m = PAIRS_RE.exec(maskQuotedText(clause));
  if (!m) return [];
  const [verb = "", pairs = "", place = ""] = m.slice(1);
  const from = verb.length;
  const out: string[] = [];
  let at = from;
  for (const joint of [...pairs.matchAll(new RegExp(`${JOINS_PAIRS}(?=${PAIR})`, "gi")), null]) {
    const end = joint ? from + joint.index : from + pairs.length;
    out.push(`${clause.slice(0, from)}${clause.slice(at, end)}${place}`);
    at = end + (joint?.[0].length ?? 0);
  }
  return out;
}
const SETS_IN_RE = has(`^${FILLER}set\\b.*\\sin\\s+(?:the\\s+file\\s+)?(${FILE})`);
const PAIR_ONLY_RE = has(`^(?:and\\s+)?${PAIR}$`);
/** "Set the title in app.ini to x" + "the width to 1024" */
export const goesOnSetting = (before: string, clause: string): string | null => {
  const file = SETS_IN_RE.exec(before)?.[1];
  return file !== undefined && PAIR_ONLY_RE.test(maskQuotedText(clause)) ? `Set ${clause.replace(/^and\s+/i, "")} in ${file}` : null;
};

const LOOKS_LEAD_RE = has(`^${FILLER}(?:read|open|find|inspect|check|review|look|scan|audit|analy[sz]e|search|go\\s+through|examine|proofread|summari[sz]e)\\b`);
const AND_DOES_RE =
  /\s+(?:and|then)\s+(?:(?:then|also)\s+)?(?=(?:fix|correct|repair|resolve|solve|improve|translate|convert|refactor|rewrite|rephrase|clean|tidy|simplify|shorten|format|reformat|rename|list|copy|move|mark|remove|sort|translate)\b(?!\s*(?:,|and\b|or\b|$)))/i;

/**
 * Splits "... in a.txt and email the team": what follows a place and is no other place is a new
 * step. So is what is to be done after looking: "check a.txt for typos and fix them".
 */
function splitBehindPlace(text: string): string[] {
  if (RUN_LEAD_RE.test(text)) return [text];
  const mask = maskQuotedText(text);
  const does = LOOKS_LEAD_RE.test(mask) ? AND_DOES_RE.exec(mask) : null;
  if (does) return [text.slice(0, does.index), text.slice(does.index + does[0].length)];
  for (const m of mask.matchAll(STEP_BEHIND_PLACE_RE)) {
    const end = m.index + m[0].length;
    const tail = mask.slice(end);
    if (!NAMES_A_FILE_RE.test(tail) && !NAMES_LINES_RE.test(tail)) return [text.slice(0, end - (m[1]?.length ?? 0)), text.slice(end)];
  }
  return [text];
}

/** "Summarize a.txt in b.md" as the report it asks for; `about` is the file that was named last. */
function spellOutSummary(text: string, about: string | undefined): string {
  const into = SUMMARIZES_INTO_RE.exec(text);
  const asked = into ? `Write a summary of ${into[1]?.replace(/^(?:the\s+)?contents?\s+of\s+/i, "") ?? ""} to ${into[2] ?? ""}` : text;
  const it = about === undefined ? null : SUMMARY_OF_IT_RE.exec(maskQuotedText(asked));
  if (!it?.[1]) return asked;
  const end = it.index + it[0].length;
  return `${asked.slice(0, end - it[1].length)}${about ?? ""}${asked.slice(end)}`;
}

/** "Except a.txt" and "other than a.txt" are an exception to what stands before them. */
function isException(segment: GoalSegment | undefined): boolean {
  return segment?.contrastiveAllowance === true && !ANY_VERB_LEAD_RE.test(segment.text);
}

/** Splits a goal into its steps. `skip` holds the parts that are restrictions, not steps. */
export function goalClauses(goal: string, skip: ReadonlySet<string>): string[] {
  const out: string[] = [];
  let joinable = false;
  let restricted = false;
  // A step that took in a part was no rule before, and neither was the part: a list of 500 words is read once.
  let took = false;
  const segments = joinLeaveLists(splitGoalSegmentsDetailed(goal)).flatMap((segment) => {
    const excepts = isException(segment);
    return skip.has(segment.text.toLowerCase())
      ? [{ text: segment.text, afterComma: false, restricts: true, excepts }]
      : splitBehindPlace(withoutModeBehind(segment.text.trim())).map((text, i) => ({ text, afterComma: segment.afterComma === true && segment.sequenced !== true && i === 0, restricts: false, excepts }));
  });
  // null: more than one file was named, so "it" could be any of them.
  let about: string | null | undefined;
  for (const segment of segments) {
    if (!segment.text) continue;
    const text = segment.restricts ? segment.text : spellOutSummary(segment.text, about ?? undefined);
    const [named, other] = extractMentionedFiles(text);
    // "Read a.txt, never touch b.txt, write a summary of it": a rule names what is not meant.
    if (named !== undefined && (!segment.restricts || about === undefined)) about = other === undefined && !/\s/.test(named) ? named : null;
    if (segment.restricts) {
      joinable = false;
      restricted = true;
      continue;
    }
    const previous = out[out.length - 1];
    if (segment.excepts) {
      if (joinable && previous !== undefined) out[out.length - 1] = `${previous} except ${text}`;
      else if (!restricted) out.push(`except ${text}`);
      continue;
    }
    restricted = false;
    const joined: string | null = joinable && previous !== undefined && (took || !isNegativeClause(previous)) ? joinParts(previous, text, segment.afterComma) : null;
    took = joined !== null;
    if (joined !== null) {
      out[out.length - 1] = joined;
      continue;
    }
    // "read a.txt and write a summary to b.md": the second step says nothing about where from.
    const looked = joinable && previous !== undefined ? LOOKS_AT_RE.exec(previous) : null;
    const goesTo = joinable && previous !== undefined ? GOES_TO_RE.exec(previous) : null;
    // "open config.ini and change the port to 9000": so does this one, about where.
    const place = goesTo?.[1] ?? looked?.[1];
    if (place && (CHANGE_LEAD_RE.test(text) || FINDS_RE.test(text)) && !NAMES_A_FILE_RE.test(text) && !/\b(?:files?|everywhere|folders?|project|it|them)\b/i.test(maskQuotedText(text))) {
      if (goesTo) out.pop();
      out.push(`${text} in ${place}`);
      joinable = true;
      continue;
    }
    out.push(
      looked?.[1] && WRITES_ABOUT_IT_RE.test(text) && !/\b(?:from|(?<!\b(?:number|count|amount|total)\s+)of|about|with\s+["'`])/i.test(text) && new RegExp(`\\b(?:to|into|in|as)\\s+${FILE}[.\\s]*$|^${FILLER}\\w+\\s+${FILE}\\s+with\\b|\\s(?:summary|report|overview)[.\\s]*$`, "i").test(text)
        ? `${text} from ${looked[1]}`
        : text,
    );
    joinable = true;
  }
  return out;
}

const words = (list: string): ReadonlySet<string> => new Set(list.split(" "));
/** Words of asking, greeting and thanking. What is made of nothing else asks for nothing, wherever it stands. */
const POLITE = words(
  "but please kindly pls plz thx thanks thank cheers many lot so very much in advance a an asap soon as possible for me us my ok okay hi hello hey there dear astra navi good morning afternoon evening day " +
    "can could would will should must may you we i i'd need want like love it that that's this be is it's great nice lovely glad happy if to mind maybe perhaps simply just let let's help go ahead try remember sure make careful " +
    "carefully quick quickly quietly now then next first firstly finally lastly also too well again once more when whenever needed necessary have has time chance moment minute and done ready step start starting begin by immediately right away today any " +
    "currently already automatically temporarily permanently usual always",
);
/** What a mission says of itself when it ends. "Tell me when it works" and "check that all tests pass" ask for no more than that. */
const TELLS_OUTCOME_RE = has(`^(?:(?:and|then|also|please)\\s+)*(?:(?:you|they|it|all)\\s+)?(?:let\\s+me|tell|notify|show|report|see|verify|check|confirm|make\\s+sure|ensure|double-?check|save|give|send|wait|stop|abort|must|should|(?:has|have|needs?)\\s+to|be\\s+sure)\\b`);
const OUTCOME = words(
  "let know tell notify show report back see verify check double-check double confirm ensure save give send wait until stop abort happens broken finish finished complete completed end ended works work worked succeed succeeds succeeded pass passes passed run runs ran went goes " +
    "fail fails failed break breaks broke wrong how whether what which that the they them everything something anything all any still both no not on at after of one results result output outcome code exit exits 0 test tests build checks command errors error failures " +
    "correct fine green clean file files changes change contents was were are",
);
const spoken = (text: string): string[] => maskQuotedText(text).toLowerCase().replace(/[\u2019]/g, "'").split(/[\s,;:.!?()/-]+/).filter(Boolean);

/** Said behind a new text without quotes: how it is asked for, never a part of it. */
const BEHIND_WORDS = "please|kindly|pl[sz]|thx|cheers|(?:many\\s+)?thanks?(?:\\s+(?:you|a\\s+lot|so\\s+much|very\\s+much|in\\s+advance))*|asap|for\\s+(?:me|now)|carefully|quickly|immediately|right\\s+(?:away|now)|now|too|also|as\\s+well|(?:once\\s+)?again|instead|if\\s+(?:possible|needed|necessary|you\\s+can)";
const BEHIND_RE = has(`^([^]*?\\S)[\\s,;(-]+(?:${BEHIND_WORDS})[\\s.,;:!?)]*$`);
/** A new text without what is said behind the step. "Please" and the like go in any letter case, for the rest a capital makes it text. */
export function withoutBehind(text: string, onlyPolite = false): string {
  const [, before] = BEHIND_RE.exec(text) ?? [];
  if (before === undefined) return text;
  const behind = text.slice(before.length).replace(/^[\s,;(-]+/, "");
  const isPolite = /^(?:please|pl[sz]|thx|asap)\b/i.test(behind);
  return isPolite || (!onlyPolite && !/^\p{Lu}/u.test(behind)) ? withoutBehind(before, onlyPolite) : text;
}

const HERE_RE = /\bone\s+more\s+time\b|\b(?:in|inside|within|from)\s+(?:this|the|my|our)\s+(?:(?:current|project|whole)\s+)?(?:folder|directory|workspace|project|repo(?:sitory)?)(?:\s+(?:root|folder|directory))?\b/gi;
/** "b.txt too", "also b.txt": one more file, or another one. */
export const onlyNamesFiles = (text: string): boolean => {
  const others = extractMentionedFiles(text).reduce((rest, file) => rest.replaceAll(file, " "), text);
  return others !== text && unreadWords(others) === "";
};
/** What is left of some words without politeness and punctuation, "" when that is nothing. */
export function unreadWords(text: string): string {
  const said = onOneLine(text).replace(/^[\s,;:.!?()-]+|[\s,;:.!?(-]+$/g, "");
  return spoken(said.replace(HERE_RE, " ")).every((word) => POLITE.has(word) || /^\d+$/.test(word) && /^(?:step\s+)?\d+$/i.test(said)) ? "" : said;
}

/** Whether a clause asks only how the mission went, which it says anyway. Behind a change, "check the tests" is a step of its own. */
export const asksForOutcome = (clause: string, behindCommand: boolean): boolean =>
  TELLS_OUTCOME_RE.test(clause) && spoken(clause).every((word) => POLITE.has(word) || OUTCOME.has(word)) && (behindCommand || !/\b(?:tests?|build|checks|command|errors?|failures)\b/i.test(clause));

const ASKED = "(?:can|could|would|will)\\s+you\\s+|you\\s+(?:should|must|need\\s+to|have\\s+to)\\s+|i(?:['\u2019]d|\\s+would)?\\s+(?:want|need|like)\\s+you\\s+to\\s+";
const POLITE_LEAD_RE = has(`^${FILLER}(?:but\\s+)?(?:${ASKED}|(?:can|could|shall)\\s+we\\s+|i(?:['\u2019]d|\\s+would)?\\s+(?:want|like)\\s+to\\s+|let['\u2019]?s\\s+|(?:make\\s+sure|try|remember)\\s+to\\s+|help\\s+me\\s+(?:to\\s+)?)?${FILLER}`);
const ASKS_HER_RE = has(`^${FILLER}(?:${ASKED})${FILLER}(?!${FILLER}(?:be|believe|imagine|see|know|note|understand)\\b)`);
/** Whether a sentence tells her to do something: a verb leads it, or it asks her in so many words. */
export const asksForWork = (clause: string): boolean => ASKS_HER_RE.test(clause) || isOrder(clause.replace(POLITE_LEAD_RE, ""));

/** Says which, where, when or whether, wherever it stands. */
const PICKS_RE = /\b(?:only|just|except|unless|if|until|once|first|second|third|last|next|line|lines|instead|rather|either|or|every|each|all|both|tomorrow|tonight|later)\b|[\uE000"'`](?!\w)|\b(?:but|and)\s+(?:not|never|no|do\s+not|don['\u2019]?t)\b|\bnot\s+(?:in|on|at|the|to|a)\b/i;
/** Joins what is said about a step to the step: a reason, an aim, whom it is for. */
const BESIDE_RE = /[\s,(]+(?=(?:because|since|so|as|like|for|to|before|after|while|which|that|and|but)\s)/gi;
/** "Before I print it", "after my change": his own time, not the order of the steps. */
const HIS_TIME_RE = /^(?:before|after|while)\s+(?:i|we|my|our)\b(?!.*\b(?:approv|confirm|agree|allow|ok))/i;
const PLACE_RE = has(`\\b(?:(?:on|in|at)\\s+(?:the\\s+)?lines?\\s+\\d+\\s+(?:of|in)|in)\\s+(?:the\\s+)?(?:file\\s+)?${FILE}`);
/** "For my website", "for Anna"; "for production" may be a way to do it. */
const FOR_WHOM_RE = /^[Ff]or\s+(?:(?:the|my|our|his|her|their|your|this|that|now)\b|\p{Lu})/u;
const ADDS_A_STEP_RE = /^(?:and|but)\s+(?!(?:i|we|it|he|she|they|this|that|there|the|my|our)\b)/i;

/**
 * A step with a remark hanging on it: "replace a with b in c.txt because Ben moved", "mute the sound:
 * set enabled to 0 in app.ini". Null unless the rest is a step that `isUnderstood` as it stands, and
 * the remark says nothing about where, when or whether to do it.
 */
export function splitRemark(clause: string, isUnderstood: (step: string) => boolean): { readonly step: string; readonly remark: string } | null {
  const masked = maskQuotedText(clause);
  const isWhole = isUnderstood(clause);
  const isRemark = (said: string): boolean => /\w/.test(said) && !PICKS_RE.test(said) && (!/^for\s/i.test(said) || FOR_WHOM_RE.test(said));
  // One word is a label: "done: ...", "not: ...".
  const [, before = "", between = ""] = /^([^:\uE000]*\s[^:\uE000]*)(:\s+)(?=\S)/.exec(masked) ?? [];
  const place = PLACE_RE.exec(before)?.[0] ?? "";
  if (before && isRemark(before.replace(place, "")) && !isNegativeClause(before) && !CONDITION_LEAD_RE.test(before)) {
    const work = clause.slice(before.length + between.length);
    // "On line 1 of a.txt there is a typo: replace x with y"
    const step = place && !NAMES_A_FILE_RE.test(work) ? `${work} ${place}` : work;
    if ((!isWhole || asksForWork(work)) && isUnderstood(step)) return { step, remark: clause.slice(0, before.length) };
  }
  if (isWhole) return null;
  // The shortest remark that leaves a whole step.
  for (const joint of [...masked.matchAll(BESIDE_RE)].reverse().slice(0, 12)) {
    const at = joint.index + joint[0].length;
    const said = masked.slice(at);
    const isReason = /^(?:because|since|so|as)\s/i.test(said);
    // "As well as b.txt" is one more file.
    if ((!isReason && (NAMES_A_FILE_RE.test(said) || said.includes(QUOTED))) || onlyNamesFiles(said)) return null;
    if (!isRemark(isReason ? said.replace(/\b(?:just|once|all|first|but\s+not|if)\b/gi, " ") : said) || ADDS_A_STEP_RE.test(said) || (/^(?:before|after|while)\b/i.test(said) && !HIS_TIME_RE.test(said))) continue;
    const step = clause.slice(0, joint.index);
    if (isUnderstood(step)) return { step, remark: clause.slice(at).replace(/\)$/, "") };
  }
  return null;
}

/** "without changing anything else", "and keep all other lines": true of every step here, because an edit touches nothing but what it names. */
export const KEPT_ANYWAY_RE = has(
  `(?:,\\s*)?(?:\\b(?:and|but|while)\\s+)*(?:\\b(?:(?:without|not|never|do\\s+not|don['\u2019]?t)\\s+(?:chang|touch|modify|alter|remov|delet|edit|affect|los)(?:e|ing|ying)?|preserv(?:e|ing)|keep(?:ing)?|leav(?:e|ing))\\s+${KEPT_THINGS}(?:${KEPT_STATE})?|\\b(?:(?:nothing|nowhere)\\s+else(?:\\s+in\\s+(?:the|that|this)\\s+file)?|${ONLY_THAT_ONE}))`,
  "gi",
);
const OTHERS_RE = has(`\\b${KEPT_ANYWAY}\\b`);
/** Whether such words are about the rest of a file, and not about what the step changes. */
export const saysOthersAreKept = (words: string): boolean =>
  OTHERS_RE.test(words);

const MANNER_LEAD_RE = has(
  `^${FILLER}(?:while\\s+|whilst\\s+)?(?:make\\s+sure|making\\s+sure|ensur(?:e|ing)|without|keep(?:ing)?\\s+(?!an?\\b)|leav(?:e|ing)|preserv(?:e|ing)|with\\s+(?:no|minimal)|so\\s+that|(?:be\\s+)?careful(?:ly)?)\\b`,
);

/** "keep the header", "without touching b.txt": how to do a step, not a step. */
export function isManner(clause: string): boolean {
  return MANNER_LEAD_RE.test(clause);
}

/** Whether a part of a goal asks for nothing that a mission would not do or keep anyway. */
export function isFiller(clause: string): boolean {
  const others = maskQuotedText(clause).replace(KEPT_ANYWAY_RE, (words) => (saysOthersAreKept(words) ? " " : words));
  return unreadWords(others) === "";
}

const MUST_NOT_READ_RE =
  /\b(?:do\s+not|don['\u2019]?t|never|must\s+not|should\s+not|avoid|without)\s+(?:ever\s+)?(?:\w+(?:\s*,\s*(?:(?:or|and|nor)\s+)?|\s+(?:or|and|nor)\s+)){0,4}(?:read(?:ing)?|open(?:ing)?|look(?:ing)?\s+(?:at|in|into|inside|through)|inspect(?:ing)?|view(?:ing)?|access(?:ing)?|scan(?:ning)?)\b/i;
const BUT_THESE_RE = /\b(?:except(?:\s+for)?|but|other\s+than|besides|apart\s+from|outside(?:\s+of)?)\b/i;
const ANY_FILE_RE = /^\s*(?:(?:any|all|every|the|of|my)\s+)*(?:anything|everything|files?)\b[\s.!]*$/i;

/** Whether `words` name `path`, by its name, one of its folders or its ending (".env files"). */
function namesPath(words: string, path: string): boolean {
  const parts = path.toLowerCase().split("/");
  const quoted = [...words.matchAll(/["'`]([^"'`]+)["'`]/g)].map((m) => m[1] ?? "");
  return [...quoted, ...words.split(/[\s,;:"'`()]+/)].some((word) => {
    const name = word.toLowerCase().replace(/^\.\//, "").replace(/(?<![/.!?])[/.!?]+$/, "");
    if (!name) return false;
    if (/^\*?\.\w+$/.test(name)) return path.toLowerCase().endsWith(name.replace("*", ""));
    return parts.includes(name) || `${path.toLowerCase()}/`.startsWith(`${name}/`);
  });
}

/**
 * Finds the rule of a goal that forbids reading a path, such as "don't read notes.txt" or "never
 * look inside private/". A step reads its source before anything is shown for approval, so nobody
 * else can stop it.
 */
export function rulesAgainstReading(goal: string): (path: string) => string | undefined {
  const segments = splitGoalSegmentsDetailed(goal);
  const rules = segments.flatMap((segment, i) => {
    const verb = isNegativeClause(segment.text) ? MUST_NOT_READ_RE.exec(maskQuotedText(segment.text)) : null;
    if (!verb) return [];
    const behind = segment.text.slice(verb.index + verb[0].length);
    const but = BUT_THESE_RE.exec(maskQuotedText(behind));
    const allowed = but ? [behind.slice(but.index + but[0].length)] : [];
    for (let next = i + 1; isException(segments[next]); next++) allowed.push(segments[next]?.text ?? "");
    return [{ words: segment.text, named: but ? behind.slice(0, but.index) : behind, allowed }];
  });
  return (path) => rules.find(({ named, allowed }) => !allowed.some((words) => namesPath(words, path)) && (ANY_FILE_RE.test(named) || namesPath(named, path)))?.words;
}

import { type GoalSegment, isNegativeClause, joinLeaveLists, splitGoalSegmentsDetailed, withoutModeBehind } from "./missionConstraints.ts";
import { findNumberedReferences, maskQuotedText, NUMBER_SOURCE, QUOTED } from "./missionLineRefs.ts";
import { KEPT_ANYWAY, KEPT_STATE, KEPT_THINGS, ONLY_THAT_ONE } from "./missionRuleClauses.ts";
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
const LIMIT_LEAD_RE = has(`^${FILLER}(?:only|except|unless|if|when|apart\\s+from|other\\s+than|once(?=[\\s.]*$)|(?:the\\s+)?(?:very\\s+)?first\\s+(?:one|match|occurrence|instance)|(?:all|every\\s+one|each)\\s+of\\s+them|whole\\s+words?|everywhere|throughout|wherever|(?:in|at)\\s+(?:all|every)\\s+(?:places?|occurrences?))\\b`);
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
  if (CHANGE_LEAD_RE.test(before) && LIMIT_LEAD_RE.test(part)) return `${before} ${part}`;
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

/** Whom a change is for, and when it is wanted: no part of a file is called so. */
export const PEOPLE = "(?:daughter|son|child|kids?|children|wife|husband|partner|mum|mom|mother|dad|father|parents|grand\\w+|family|friends?|boss|teacher|class|team|colleagues?|customers?|clients?|guests?|birthday|wedding|party|trip|holidays?)";
/** Why a step is wanted, said behind the file, the text or the command it ends with. Anywhere else it may be new text, and with "only" or "line 2" in it a limit. */
const REASONS = `because|since|so\\s+that|as\\s+(?:[\\w-]+\\s+){1,3}(?:is|are|was|were)\\b|so\\s+(?:it|that|this|they)\\s+(?:reads?|looks?|sounds?|works?|fits?|is|are)(?:\\s+(?:right|correct|fine|good|well|better|nicer?|clearer|easier|shorter))?[\\s.!]*$|before\\s+i\\s+(?!approve|confirm|agree|allow|say|tell)\\w+|for\\s+(?:my|our|the)\\s+(?:[a-z]+\\s+)?${PEOPLE}(?:['\u2019]s\\s+[a-z]+)?[\\s.!]*$|to\\s+(?:fix|correct|run|build|test|check|lint)\\s+(?:(?:the|an?|this|that|my|our|all)\\s+)*\\w+$`;
const REASON_BEHIND_RE = has(`^(${FILLER}(?:run|execute)\\s.*?|.*["'\`]|${FILLER}(?:add|append|insert|put|save|write)\\s.*\\.\\w+|.*\\s(?:in|into|inside)\\s+(?:[a-z]+\\s+){0,3}[^\\s,;]+\\.\\w+)\\s+(?:${REASONS})(?!.*(?:${FILE}|\\b(?:lines?|only|once|first|last|except|unless|if|not|nothing|never|no)\\b|n['\u2019]t\\b))`, "is");
const withoutReason = (step: string): string => {
  const work = REASON_BEHIND_RE.exec(maskQuotedText(step).replaceAll(QUOTED, "'"))?.[1];
  return work === undefined ? step : step.slice(0, work.length);
};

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
      : splitBehindPlace(withoutReason(withoutModeBehind(segment.text.trim()))).map((text, i) => ({ text, afterComma: segment.afterComma === true && segment.sequenced !== true && i === 0, restricts: false, excepts }));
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

/**
 * Words that ask for nothing, or for what every mission does anyway: it takes the steps in their
 * order, saves and checks each change, and says how it ended. Only these may stand in a step
 * without being part of what it does; for any other word the step is refused.
 */
const TIME_BEING = "already|automatically|no\\s+matter\\s+what|in\\s+any\\s+case|to\\s+be\\s+(?:safe|sure)|from\\s+now\\s+on|for\\s+(?:now|the\\s+(?:time\\s+being|moment))|temporarily|permanently|just\\s+in\\s+case|as\\s+(?:usual|always|before|discussed|agreed|planned|mentioned|requested|said)|like\\s+(?:before|always|usual|last\\s+time)";
/** Said behind a step: how it is asked for, never what it does. */
const BEHIND_WORDS = [
  "please|kindly|pl[sz]|thx|cheers|many\\s+thanks|thanks?(?:\\s+you)?(?:\\s+(?:a\\s+(?:lot|bunch|million)|(?:so|very)\\s+much|in\\s+advance))?|asap|as\\s+soon\\s+as\\s+possible|for\\s+me",
  `${TIME_BEING}|carefully|with\\s+care|quickly|immediately|at\\s+once|right\\s+(?:away|now)|now|too|also|as\\s+well|(?:once\\s+)?again|once\\s+more|instead`,
  "if\\s+(?:(?:there\\s+(?:is|are)\\s+)?any|needed|necessary|possible|you\\s+(?:can|have\\s+time|don['\u2019]?t\\s+mind))|when(?:ever)?\\s+(?:possible|you\\s+(?:can|have\\s+(?:time|an?\\s+(?:moment|minute|second))|get\\s+(?:to\\s+it|a\\s+chance)))",
].join("|");
const FILLER_WORDS = [
  BEHIND_WORDS,
  "good\\s+(?:morning|afternoon|evening|day)|(?:(?:there|it|this|that)(?:['\u2019]?s|\\s+is)\\s+)?(?:no\\s+(?:rush|hurry|pressure|stress)|not\\s+urgent|(?:no|not\\s+an?)\\s+(?:problem|big\\s+deal)(?:\\s+if\\s+it\\s+fails)?)|nothing\\s+(?:fancy|special|less)|case[- ]sensitive(?:ly)?",
  "no\\s+(?:questions?\\s+asked|(?:(?:further|more)\\s+)?(?:questions?|explanations?|emojis?|typos?|mistakes?|tests?|reports?|summary|backups?|comments?)(?:\\s+(?:needed|necessary|required))?|need\\s+to\\s+(?:run|test|check|verify|explain|ask|wait|hurry)(?:\\s+(?:it|that|this|anything|me|for\\s+me|(?:(?:the|any)\\s+)?tests?))?)",
  "(?:it\\s+would\\s+be\\s+(?:great|nice|good|lovely)\\s+if\\s+)?(?:can|could|would|will|you|we)\\s+(?:you(?:\\s+mind)?|we|could|can)|maybe|perhaps|simply|(?:i\\s+(?:want|need|would\\s+like)|i['\u2019]d\\s+like)(?:\\s+you)?\\s+to|let['\u2019]?s|let\\s+us|you\\s+(?:should|must|can|need\\s+to|have\\s+to)|help\\s+me(?:\\s+to)?|go\\s+ahead",
  "(?:hello|hi|hey)(?:\\s+there)?|dear|astra|navi|ok(?:ay)?|(?:make|be)\\s+sure\\s+to|remember\\s+to|try\\s+to|ask\\s+me(?:\\s+first|\\s+before\\s+(?:you\\s+)?(?:do|doing|change|changing)\\s+(?:it|that|this|anything))?",
  "step\\s+\\d+|\\d+[.)]|first(?:ly)?|then|next|finally|lastly|just|so|and|but|after(?:wards|\\s+that)|(?:once|when)\\s+(?:that['\u2019]?s|that\\s+is|it['\u2019]?s|it\\s+is)?\\s*done",
  "(?:let\\s+me\\s+know|tell\\s+me|notify\\s+me|report\\s+back)(?:\\s+(?:when|once|if|after|as\\s+soon\\s+as|whether|that)\\s+(?:it|that|this|you|everything|all)\\b[^.\\uE000]*|\\s+the\\s+result)?$",
  "(?:stop|abort)\\s+(?:(?:if|when|once|as\\s+soon\\s+as)\\s+(?:it|that|this|something|anything|one|a\\s+step)\\s+(?:fails?|breaks?|goes\\s+wrong)|(?:on|at)\\s+(?:the\\s+first\\s+|an?\\s+)?(?:errors?|failures?))|wait\\s+(?:for\\s+(?:it|them|that)\\s+to\\s+(?:finish|end|complete)|until\\s+(?:it|they|that)(?:['\u2019]s|\\s+is|\\s+are)\\s+(?:done|finished))",
  "(?:make|making)\\s+sure\\s+(?:that\\s+)?(?:it|this|that|everything|all)\\s+(?:(?:still\\s+)?works?|(?:is|looks?)\\s+(?:right|correct|ok(?:ay)?|fine|good|done|saved))",
  "(?:verify|verifying|confirm|confirming|(?:double[- ]?)?check|save)(?=\\W*$|\\s+(?:it|that|them|this|everything|the|my|all)\\b)(?:\\s+(?:it|that|them|this|everything|(?:(?:all|the|my)\\s+)+(?:results?|files?|changes?|contents?|edits?|document|work)))?(?=\\W*$)",
  "(?:there(?:['\u2019]?s|\\s+is)|(?:(?:it|that)\\s+)?has|(?:it|that)(?:['\u2019]?s|\\s+is))\\s+an?\\s+(?:typo|mistake|misspelling|spelling\\s+(?:error|mistake))",
  "today|(?:be\\s+(?:careful|quick|brief)|(?:keep|make)\\s+it\\s+(?:short|simple|brief|quick|clean|tidy)|wait\\s+for\\s+my\\s+(?:ok(?:ay)?|yes|approval|go(?:-ahead)?))|(?:(?:do\\s+not|don['\u2019]?t|not\\s+to|without)\\s+break(?:ing)?\\s+anything)|(?:start|begin)\\s+(?:by|with)|that(?:['\u2019]?s|\\s+is)\\s+(?:it|all)(?:\\s+i\\s+(?:need|want))?|nothing\\s+more|asking\\s+me",
  "(?:in|inside|within|from)\\s+(?:this|the|my|our)\\s+(?:(?:current|project|whole)\\s+)?(?:folder|directory|workspace|project|repo(?:sitory)?)(?:\\s+(?:root|folder|directory))?",
  "for\\s+(?:the|our|my|this)\\s+(?:(?:next|new|upcoming)\\s+)?(?:release|version|launch|demo|build|review|deploy(?:ment)?|meeting)",
].join("|");
const FILLER_RE = has(`(?<![\\w'\u2019./-])(?:${FILLER_WORDS})(?![\\w'\u2019/-])`, "gi");

const BEHIND_RE = has(`^([^]*?\\S)[\\s,;(-]+(?:${BEHIND_WORDS})[\\s.,;:!?)]*$`);
/** A new text without what is said behind the step. "Please" and the like go in any letter case, for the rest a capital makes it text. */
export function withoutBehind(text: string, onlyPolite = false): string {
  const [, before] = BEHIND_RE.exec(text) ?? [];
  if (before === undefined) return text;
  const behind = text.slice(before.length).replace(/^[\s,;(-]+/, "");
  const isPolite = /^(?:please|pl[sz]|thx|asap)\b/i.test(behind);
  return isPolite || (!onlyPolite && !/^\p{Lu}/u.test(behind)) ? withoutBehind(before, onlyPolite) : text;
}

/** What is left of some words without filler and punctuation, "" when that is nothing. */
export function unreadWords(words: string): string {
  const said = onOneLine(words).replace(/^[\s,;:.!?()-]+|[\s,;:.!?(-]+$/g, "");
  return /[^\s,;:.!?()-]/.test(maskQuotedText(said).replace(FILLER_RE, " ")) ? said : "";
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

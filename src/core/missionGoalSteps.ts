import { extractMentionedFiles, FILE_PATH_TOKEN_SOURCE, type GoalSegment, isNegativeClause, joinLeaveLists, NAME_CHARS, splitGoalSegmentsDetailed } from "./missionConstraints.ts";
import { findNumberedReferences, maskQuotedText, NUMBER_SOURCE } from "./missionLineRefs.ts";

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
const PLACE_ONLY_RE = has(`^${FILLER}(?:on|in|at|inside|within)\\s+(?:the\\s+)?(?:file\\s+)?(?:${FILE}|(?:[\\w-]+\\s+){0,3}lines?\\b)`);
const CHANGE_LEAD_RE = has(`^${FILLER}(?:change|replace|set|update|swap|substitute|modify|edit|turn|switch|rename|make|fix)\\b`);
const ANY_VERB_LEAD_RE = has(
  `^${FILLER}(?:change|replace|set|update|swap|substitute|modify|edit|turn|switch|rename|make|fix|write|create|save|generate|produce|output|record|document|export|put|store|append|add|insert|delete|remove|erase|drop|clear|move|copy|sort|extract|pull|get|collect|gather|take|list|read|open|show|find|search|inspect|check|verify|audit|scan|review|analy[sz]e|summari[sz]e|count|run|execute|test|build|compile|lint|publish|deploy|release|submit|send|push|merge|email|do|don't|don\u2019t|never|keep|leave|preserve|stop|wait|install|start)\\b`,
);
const LISTS_THINGS_RE = has(`^${FILLER}(?:write|create|save|generate|produce|output|record|export|put|store|extract|pull|get|collect|gather|copy|take|list)\\b`);
const TAKES_TEXT_RE = has(`^${FILLER}(?:write|save|append|add|put|replace|change|set|update)\\b`);
const ENDS_IN_LINES_RE = has(`\\blines?\\s+(?:${NUMBER_SOURCE}|\\d+\\s*-\\s*\\d+)(?:\\s*,\\s*(?:\\d+))*$`);
const STARTS_WITH_NUMBERS_RE = has(`^(?:and\\s+)?(?:lines?\\s+)?(?:\\d+|${NUMBER_SOURCE})\\b`);
const FILES_ONLY_RE = has(`^(?:and\\s+)?(?:in\\s+)?${FILE}(?:\\s*(?:,|and|&)\\s*(?:and\\s+)?${FILE})*[.\\s]*$`);
const NAMES_A_FILE_RE = has(FILE);

const SAVES_IT_RE = has(
  `^${FILLER}(?:save|write|put|store|record|export|output|copy|append|add|list|collect)\\s+(?:it|them|that|this|those|these|(?:the|its|their)\\s+(?:results?|output|values?|summary|report|contents?|findings|list))\\s+(?:all\\s+)?(?:in|to|into|as|under)\\s+(?:a\\s+|the\\s+)?(?:(?:new\\s+)?(?:file|report)\\s+)?(?:named\\s+|called\\s+)?(${FILE})[.\\s]*$`,
);
const EXTRACT_LEAD_RE = has(`^${FILLER}(?:extract|pull|get|copy|collect|gather|take|list|find|read)\\b`);
const LOOKS_AT_RE = has(`^${FILLER}(?:read|open|inspect|summari[sz]e|analy[sz]e|review|check|look\\s+at|go\\s+through|scan)\\s+(?:the\\s+)?(?:file\\s+)?(${FILE})[.\\s]*$`);
const WRITES_ABOUT_IT_RE = has(`^${FILLER}(?:write|create|save|generate|make|produce)\\b`);
const SUMMARIZES_INTO_RE = has(`^${FILLER}summari[sz]e\\s+((?:(?:the\\s+)?contents?\\s+of\\s+)?(?:the\\s+file\\s+)?${FILE}|it|its\\s+contents?|this|that|the\\s+(?:file|contents?))\\s+(?:in|into|to|as|and\\s+(?:save|write|put|store)\\s+(?:it|that|this|the\\s+summary)\\s+(?:in|into|to|as))\\s+(?:a\\s+|the\\s+)?(?:(?:new\\s+)?(?:file|report)\\s+)?(?:named\\s+|called\\s+)?(${FILE})[.\\s]*$`);
const SUMMARY_OF_IT_RE = /\b(?:summary|report|overview)\s+(?:of|about|on|from)\s+(it|its\s+contents?|this|that|the\s+(?:file|contents?))\b(?!\s+(?:of|in)\b)/i;
const FINDS_RE = has(`^${FILLER}(?:find|locate|look\\s+for|search\\s+for)\\s+(?:all\\s+|every\\s+|each\\s+)?(?:the\\s+)?(?:occurrences?\\s+of\\s+|(?:word|text)\\s+)?(.+?)(\\s+(?:in|on|inside|within)\\s+.+)?$`);
const CHANGES_IT_RE = has(`^(${FILLER}(?:replace|change|swap|turn|rename)\\s+)(?:it|them|that|this|those|these|each(?:\\s+of\\s+them)?|all\\s+of\\s+them)(\\s+(?:with|by|to|into)\\s+.+)$`);

const EDIT_LEAD_RE = has(`^${FILLER}(?:change|replace|set|update|swap|substitute|modify|edit|turn|switch|make|append|add|insert)\\b`);

/** "(line 3)", "line 3 only" and "only on lines 2-4": a part that names lines and nothing else. */
function onlyLines(part: string): string | null {
  const masked = maskQuotedText(part);
  const [ref, more] = findNumberedReferences(masked);
  if (!ref || more) return null;
  const around = `${masked.slice(0, ref.start)}|${masked.slice(ref.end)}`;
  return /^[\s([]*(?:(?:and|but|only|just|on|in|at|the)\s+)*\|\s*(?:only|please)?[\s.)\]]*$/i.test(around) ? part.slice(ref.start, ref.end) : null;
}

/** Joins two parts of one step, or returns null when they are two steps. */
function joinParts(before: string, part: string, afterComma: boolean): string | null {
  if (isNegativeClause(before) || isNegativeClause(part)) return null;
  const lines = EDIT_LEAD_RE.test(before) ? onlyLines(part) : null;
  if (lines !== null) return `${before.replace(/(?<![.\s])[.\s]+$/, "")} on ${lines}`;
  const mask = maskQuotedText(before);
  if (PLACE_ONLY_RE.test(before) && !/\b(?:to|with|from)\b/i.test(mask) && CHANGE_LEAD_RE.test(part)) {
    // Two places for one change would be a contradiction, so both parts stay as they are.
    return NAMES_A_FILE_RE.test(before) && NAMES_A_FILE_RE.test(part) ? null : `${part} ${before}`;
  }
  const saved = SAVES_IT_RE.exec(part);
  if (saved?.[1] && NAMES_A_FILE_RE.test(before)) {
    const looked = LOOKS_AT_RE.exec(before);
    if (looked?.[1]) return `Write a summary of ${looked[1]} to ${saved[1]}`;
    if (EXTRACT_LEAD_RE.test(before)) return `${before.replace(/^(?:[\s\S]*?)\b(?:find|read|list|get|take)\b/i, "Extract")} into ${saved[1]}`;
  }
  if (CHANGE_LEAD_RE.test(before) && CONDITION_LEAD_RE.test(part)) return `${before} ${part}`;
  const found = FINDS_RE.exec(before);
  const changed = CHANGES_IT_RE.exec(part);
  if (found?.[1] && changed) return `${changed[1] ?? ""}${found[1]}${changed[2] ?? ""}${NAMES_A_FILE_RE.test(part) ? "" : (found[2] ?? "")}`;
  if (!afterComma || ANY_VERB_LEAD_RE.test(part)) return null;
  if (ENDS_IN_LINES_RE.test(mask) && STARTS_WITH_NUMBERS_RE.test(part)) return `${before}, ${part}`;
  if (NAMES_A_FILE_RE.test(before) && FILES_ONLY_RE.test(part)) return `${before}, ${part}`;
  // "Create report.md with PORT" + "HOST" + "NAME from app.env"
  if (LISTS_THINGS_RE.test(before) && !/\bfrom\s+\S/i.test(mask) && /^[\w"'`]/.test(part) && !/^(?:while|without|but|with|preserv|keep|leav|no|not)/i.test(part)) {
    return `${before}, ${part}`;
  }
  // "Write Hello" + "world to a.txt"
  if (TAKES_TEXT_RE.test(before) && !NAMES_A_FILE_RE.test(before) && NAMES_A_FILE_RE.test(part)) return `${before}, ${part}`;
  return null;
}

const CONDITION_LEAD_RE = has(`^${FILLER}(?:only|except|unless|if|when|apart\\s+from|other\\s+than)\\b`);
const RUN_LEAD_RE = has(`^${FILLER}(?:run|execute|start|launch|test|build)\\b`);
const STEP_BEHIND_PLACE_RE = has(
  `(?:${FILE}|\\blines?\\s+\\d+(?:\\s*(?:-|to|,|and)\\s*\\d+)*)(\\s*,?\\s+(?:and(?:\\s+(?:then|also))?|then)\\s+)(?!(?:in|on|at|of|from|to|into|the|an?|its|with|all|every|by|for)\\b)(?=[a-z][\\w'\u2019-]*\\s+\\S)`,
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
    if (!NAMES_A_FILE_RE.test(tail) && !/\blines?\b/i.test(tail)) return [text.slice(0, end - (m[1]?.length ?? 0)), text.slice(end)];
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
  const segments = joinLeaveLists(splitGoalSegmentsDetailed(goal)).flatMap((segment) => {
    const excepts = isException(segment);
    return skip.has(segment.text.toLowerCase())
      ? [{ text: segment.text, commaContinuation: false, restricts: true, excepts }]
      : splitBehindPlace(segment.text.trim()).map((text, i) => ({ text, commaContinuation: segment.commaContinuation && i === 0, restricts: false, excepts }));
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
    const joined = joinable && previous !== undefined ? joinParts(previous, text, segment.commaContinuation) : null;
    if (joined !== null) {
      out[out.length - 1] = joined;
      continue;
    }
    // "read a.txt and write a summary to b.md": the second step says nothing about where from.
    const looked = joinable && previous !== undefined ? LOOKS_AT_RE.exec(previous) : null;
    // "open config.ini and change the port to 9000": so does this one, about where.
    if (looked?.[1] && CHANGE_LEAD_RE.test(text) && !NAMES_A_FILE_RE.test(text) && !/\b(?:files?|everywhere|folders?|project|it|them)\b/i.test(maskQuotedText(text))) {
      out.push(`${text.replace(/(?<![.\s])[.\s]+$/, "")} in ${looked[1]}`);
      joinable = true;
      continue;
    }
    // "read a.txt and create a summary"
    if (looked?.[1] && WRITES_ABOUT_IT_RE.test(text) && /\s(?:summary|report|overview)(?:\s+(?:of|about)\s+(?:it|this|that))?[.\s]*$/i.test(text)) {
      out.push(`${text.replace(/(?:\s+(?:of|about)\s+(?:it|this|that))?[.\s]*$/i, "")} from ${looked[1]}`);
      joinable = true;
      continue;
    }
    out.push(
      looked?.[1] && WRITES_ABOUT_IT_RE.test(text) && !/\b(?:from|of|about|with\s+["'`])/i.test(text) && new RegExp(`\\b(?:to|into|in|as)\\s+${FILE}[.\\s]*$|^${FILLER}\\w+\\s+${FILE}\\s+with\\b`, "i").test(text)
        ? `${text.replace(/(?<![.\s])[.\s]+$/, "")} from ${looked[1]}`
        : text,
    );
    joinable = true;
  }
  return out;
}

const MANNER_RE = has(
  `^${FILLER}(?:but\\s+|while\\s+|whilst\\s+)?(?:` +
    [
      "(?:(?:make|making)\\s+sure\\s+|ensur(?:e|ing)\\s+)?(?:that\\s+)?(?:nothing\\s+else|no\\s+other|everything\\s+else|(?:all\\s+)?(?:the\\s+)?(?:rest|others?)\\b|(?:the\\s+)?(?:\\w+\\s+){0,2}(?:is|are|stays?|remains?)\\s+(?:not\\s+changed|unchanged|untouched|intact|as\\s+is))",
      "without\\b",
      "keep(?:ing)?\\s+(?!an?\\b)",
      "leav(?:e|ing)\\b",
      "preserv(?:e|ing)\\b",
      "with\\s+(?:no|minimal)\\b",
      "so\\s+that\\b",
      "(?:be\\s+)?careful(?:ly)?\\b",
      "save(?:\\s+(?:it|them|everything|(?:the|my|your|all|all\\s+the)\\s+(?:\\w+\\s+)?(?:files?|changes?|edits?|document|work)))?[\\s.!]*$",
      "(?:verif(?:y|ying)|confirm(?:ing)?|double[- ]?check|check)(?:\\s+(?:it|that|them|everything|the\\s+(?:result|file|changes?|contents?|edit)))?[\\s.!]*$",
    ].join("|") +
    ")",
);

/** "keep the rest as it is", "without touching b.txt", "and verify it": how to do a step, not a step. */
export function isManner(clause: string): boolean {
  return MANNER_RE.test(clause);
}

/** Words that ask for nothing. */
export function isFiller(clause: string): boolean {
  // The end of a mission is always reported.
  if (/^(?:(?:and|then)\s+)*(?:let\s+me\s+know|tell\s+me|notify\s+me|report\s+back)(?:\s+(?:when|once|if|after|as\s+soon\s+as)\b.*)?[\s.!]*$/i.test(clause)) return true;
  // Brackets, a dash or "but" are what is left of a rule that was taken out.
  if (!/[\p{L}\p{N}]/u.test(clause)) return true;
  return /^[\s(,-]*(?:(?:please|thanks?|thank\s+you|cheers|ok(?:ay)?|then|and|but|also|finally|hello|hi|hey|astra|navi)[\s,.!)-]*)+$/i.test(clause);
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

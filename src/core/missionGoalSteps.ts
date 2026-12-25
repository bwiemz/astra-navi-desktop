import { FILE_PATH_TOKEN_SOURCE, isNegativeClause, splitGoalSegmentsDetailed } from "./missionConstraints.ts";
import { maskQuotedText, NUMBER_SOURCE } from "./missionLineRefs.ts";

/**
 * The steps of a goal, one clause each (`src/core/missionGoalSteps.ts`).
 *
 * A goal is split at sentence ends, "and", "then" and commas. Some of those cuts go through a
 * single step: "On line 3 of a.txt, change x to y", "PORT, HOST and NAME from app.env", "read a.txt
 * and write a summary to b.md". Those parts are put together again here, and nothing else is.
 */

const FILE = `["'\`]?(?:${FILE_PATH_TOKEN_SOURCE}|(?:[\\w.-]+/)*\\.[a-zA-Z][\\w.-]*)["'\`]?`;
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
  `^${FILLER}(?:save|write|put|store|record|export|output|copy|append|add)\\s+(?:it|them|that|this|those|these|(?:the|its|their)\\s+(?:results?|output|values?|summary|report|contents?|findings|list))\\s+(?:all\\s+)?(?:in|to|into|as|under)\\s+(?:a\\s+|the\\s+)?(?:(?:new\\s+)?(?:file|report)\\s+)?(?:named\\s+|called\\s+)?(${FILE})[.\\s]*$`,
);
const EXTRACT_LEAD_RE = has(`^${FILLER}(?:extract|pull|get|copy|collect|gather|take|list|find|read)\\b`);
const LOOKS_AT_RE = has(`^${FILLER}(?:read|open|inspect|summari[sz]e|analy[sz]e|review|check|look\\s+at|go\\s+through|scan)\\s+(?:the\\s+)?(?:file\\s+)?(${FILE})[.\\s]*$`);
const WRITES_ABOUT_IT_RE = has(`^${FILLER}(?:write|create|save|generate|make|produce)\\b`);
const FINDS_RE = has(`^${FILLER}(?:find|locate|look\\s+for|search\\s+for)\\s+(?:all\\s+|every\\s+|each\\s+)?(?:the\\s+)?(?:occurrences?\\s+of\\s+|(?:word|text)\\s+)?(.+?)(\\s+(?:in|on|inside|within)\\s+.+)?$`);
const CHANGES_IT_RE = has(`^(${FILLER}(?:replace|change|swap|turn|rename)\\s+)(?:it|them|that|this|those|these|each(?:\\s+of\\s+them)?|all\\s+of\\s+them)(\\s+(?:with|by|to|into)\\s+.+)$`);

/** Joins two parts of one step, or returns null when they are two steps. */
function joinParts(before: string, part: string, afterComma: boolean): string | null {
  if (isNegativeClause(before) || isNegativeClause(part)) return null;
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

/** Splits "... in a.txt and email the team": what follows a place and is no other place is a new step. */
function splitBehindPlace(text: string): string[] {
  if (RUN_LEAD_RE.test(text)) return [text];
  const mask = maskQuotedText(text);
  for (const m of mask.matchAll(STEP_BEHIND_PLACE_RE)) {
    const end = m.index + m[0].length;
    const tail = mask.slice(end);
    if (!NAMES_A_FILE_RE.test(tail) && !/\blines?\b/i.test(tail)) return [text.slice(0, end - (m[1]?.length ?? 0)), text.slice(end)];
  }
  return [text];
}

/** Splits a goal into its steps. `skip` holds the parts that are restrictions, not steps. */
export function goalClauses(goal: string, skip: ReadonlySet<string>): string[] {
  const out: string[] = [];
  let joinable = false;
  const segments = splitGoalSegmentsDetailed(goal).flatMap((segment) =>
    skip.has(segment.text.toLowerCase())
      ? [{ text: segment.text, commaContinuation: false, restricts: true }]
      : splitBehindPlace(segment.text.trim()).map((text, i) => ({ text, commaContinuation: segment.commaContinuation && i === 0, restricts: false })),
  );
  for (const segment of segments) {
    const { text } = segment;
    if (!text) continue;
    if (segment.restricts) {
      joinable = false;
      continue;
    }
    const previous = out[out.length - 1];
    const joined = joinable && previous !== undefined ? joinParts(previous, text, segment.commaContinuation) : null;
    if (joined !== null) {
      out[out.length - 1] = joined;
      continue;
    }
    // "read a.txt and write a summary to b.md": the second step says nothing about where from.
    const looked = joinable && previous !== undefined ? LOOKS_AT_RE.exec(previous) : null;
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
  return /^(?:(?:please|thanks?|thank\s+you|cheers|ok(?:ay)?|then|and|also|finally|hello|hi|hey|astra|navi)[\s,.!]*)+$/i.test(clause);
}

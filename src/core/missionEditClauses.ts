import { existsSync } from "node:fs";
import { join } from "node:path";
import { scopeFields } from "./missionEditScope.ts";
import { KEPT_ANYWAY_RE, saysOthersAreKept, unreadWords, withoutBehind } from "./missionGoalSteps.ts";
import { KEPT_STATE } from "./missionRuleClauses.ts";
import { describeSpans, LINE_ITSELF, type LineSpan, maskQuotedText, QUOTED, readLineScope, TAKEN } from "./missionLineRefs.ts";
import {
  BINARY_NON_TEXT_EXT_RE,
  extractMentionedFiles,
  FILE_EXT_PATTERN,
  FILE_PATH_TOKEN_SOURCE,
  NAME_CHARS,
  PRONOUN_FILE_REF_RE,
  sanitizeRelativeWorkspacePath,
  wordsIn,
} from "./missionPaths.ts";
import { GENERATED_REPORT_NAME_RE, MAX_REPORT_KEYS, readReportWish, type ReportWish } from "./missionReports.ts";
import type { SurgicalFileEdit } from "./missionSurgicalEdits.ts";
import { networkPathDoNotLook } from "./pathIdentity.ts";

/**
 * Reads one step of a goal as an edit (`src/core/missionEditClauses.ts`).
 *
 * The parts of a step (quoted text, lines, files, the change itself) are taken out of it one after
 * the other. What is left must be filler; any other word means that the step asks for more than was
 * understood, and then nothing is changed and the answer quotes those words.
 */

export interface ClauseEditResult {
  /** The first of `edits`. */
  readonly edit?: SurgicalFileEdit;
  /** One edit per file: "in a.txt and b.txt" is two. */
  readonly edits?: readonly SurgicalFileEdit[];
  readonly editIntentOnly?: {
    readonly targetPath?: string;
    readonly instruction: string;
    /** In plain words, why the step cannot be done as written, and what to write instead. */
    readonly reason?: string;
  };
  readonly readSourceFirst?: string;
  /** "Write a report to report.md", with nothing said about what: the steps before it are meant, if there are any. */
  readonly reportOnSteps?: string;
}

interface FileMention {
  readonly path: string;
  readonly quoted: boolean;
  /** The word that places it: "in", "of", "to", ... */
  readonly locator: string;
  /** The words that place it included. */
  readonly start: number;
  readonly nameStart: number;
  readonly end: number;
  /** "except a.txt", "not in a.txt": named to be left alone. */
  readonly spared: boolean;
}

/** A step and what of it is not understood yet; what is gets replaced one for one. */
class StepText {
  readonly text: string;
  readonly masked: string;
  rest: string;
  /** Names files to be left alone. */
  spares = false;
  /** Asks for the first match, not for every one. */
  first = false;

  constructor(text: string) {
    this.text = text;
    this.masked = maskQuotedText(text);
    this.rest = this.masked;
  }

  take(start: number, end: number): void {
    this.rest = this.rest.slice(0, start) + TAKEN.repeat(Math.max(0, end - start)) + this.rest.slice(end);
  }

  /** Takes what a pattern finds, and the brackets when it stands alone in them. */
  takeMatch(pattern: RegExp): RegExpExecArray | null {
    const m = pattern.exec(this.rest);
    if (!m) return null;
    const end = m.index + m[0].length;
    const open = /\(\s*$/.exec(this.rest.slice(0, m.index));
    const close = open && /^\s*\)/.exec(this.rest.slice(end));
    this.take(close ? open.index : m.index, end + (close?.[0].length ?? 0));
    return m;
  }

  /** The words of a span as they were written; what was taken out leaves a gap. */
  words(start: number, end: number): string {
    let out = "";
    for (let i = start; i < end; i += 1) out += this.rest[i] === TAKEN ? " " : (this.text[i] ?? "");
    return out.trim();
  }

  /** The first words that no part of the step accounts for; `said` has what they stand behind, when they are few. */
  leftOver(): { readonly words: string; readonly said: string } | null {
    for (const m of this.rest.matchAll(new RegExp(`(${TAKEN}*)([^${TAKEN}]+)`, "g"))) {
      const from = m.index + (m[1] ?? "").length;
      const words = unreadWords(this.words(from, from + (m[2] ?? "").length));
      if (!words) continue;
      const before = this.masked.slice(0, from).trimEnd();
      const place = /\s/.test(words) ? "" : (/(?:\b(?:in|on|at|from|to|of)\s+)?(?:lines?\s+)?\S+$/i.exec(before)?.[0] ?? "");
      return { words, said: place && !place.includes(QUOTED) ? this.text.slice(before.length - place.length, from).concat(this.text.slice(from).trimEnd().slice(0, (m[2] ?? "").trimEnd().length)).trim() : words };
    }
    return null;
  }
}

/** ".env", "config/.env.local", ".gitignore": a name that is all extension. */
const DOT_FILE_SOURCE = `(?:[${NAME_CHARS}]+/)*\\.[a-zA-Z][\\w-]+(?:\\.[a-zA-Z][\\w-]*)*`;
const FILE_MENTION_RE = new RegExp(`(?<![/\\\\)*?${NAME_CHARS}])(?:${FILE_PATH_TOKEN_SOURCE}|${DOT_FILE_SOURCE})(?=$|[\\s"'\`),;:!?\u201D\u2019]|\\.(?=$|[\\s"'\`),;:!?]))`, "gi");
/** "bar only in a.txt" limits the place; "read only in a.txt" does not have to. */
const LOCATOR_RE =
  /(?:(?<!\b(?:read|write|append|view|with|to|by|into|as|of)[\s-]+)\b(?:only|just|both)\s+)?\b(in|into|inside|within|throughout|across|of|at|on|to|onto|from|for|as|about|with|than)\s+(?:(?:only|just|both|also)\s+)?(?:(?:all\s+of|the\s+(?:whole|entire)|the|my|our|a|an)\s+)?(?:(?:(?:new|existing|text|config(?:uration)?|settings)\s+)?(?:file|document|config|log|report|summary|letter|list|notes?|text|page|script|table|sheet|readme|stylesheet|template|module)\s+(?:named\s+|called\s+|file\s+)?)?$/i;
const BEHIND_FILE_RE = /^\s+(?:file|document|(?:file\s+)?(?:only|too|also|as\s+well))\b(?=\s*(?:$|[,.;:!?)\uE001]|(?:and|to|with|from|on)\b))/i;
const SPARED_RE =
  /(?:\b(?:but|and|while)\s+)?\b(?:except(?:\s+for)?|excluding|not|instead\s+of|rather\s+than|other\s+than|apart\s+from|besides|(?<!\b(?:with|by|to|into)\s+)(?:without\s+(?:changing|touching|modifying|editing|altering)|leav(?:e|ing)|keep(?:ing)?|preserv(?:e|ing)))\s+(?:(?:in|on|for)\s+)?(?:the\s+)?(?:existing\s+)?(?:file\s+)?$/i;
const SPARED_BEHIND_RE = new RegExp(`^\\s+${KEPT_STATE}`, "i");

/** 'Write "see b.txt" to a.txt': the quotes hold what is written, even where that ends in a file name. */
const GIVES_TEXT_RE = /\b(?:write|writing|put|putting|save|saving|record|append|appending|add|adding|insert|inserting|output|store)\s+(?:the\s+)?(?:(?:text|words?|line|sentence)\s+)?$/i;
const GOES_INTO_RE = /^\s+(?:to|into|onto|in|at)\b/i;

/** A whole file name in quotes, for names with spaces or brackets in them. */
const NAME_IN_QUOTES_RE = new RegExp(`^[^\\n"\`:*?<>|]{1,200}\\.(?:${FILE_EXT_PATTERN})$`, "i");
const NAMES_NEW_FILE_RE = /\b(?:create|make|generate|write)\s+(?:(?:a|the|new)\s+)*(?:file\s+)?(?:called\s+|named\s+)?$/i;
const JOINS_FILES_RE = /^\s*(?:,\s*(?:and\s+|or\s+)?|and\s+|or\s+|&\s*)(?:also\s+)?(?:(?:in|of|to|into)\s+)?(?:the\s+file\s+)?$/i;

function fileMentions(step: StepText): FileMention[] {
  const { text, masked } = step;
  const found: { path: string; start: number; end: number; quoted: boolean }[] = [];
  const givesText = (start: number, end: number): boolean => GIVES_TEXT_RE.test(masked.slice(0, start)) && GOES_INTO_RE.test(masked.slice(end));
  for (const m of masked.matchAll(new RegExp(`${QUOTED}+`, "g"))) {
    const name = text.slice(m.index + 1, m.index + m[0].length - 1);
    const before = masked.slice(0, m.index);
    if (new RegExp(`^[/\\\\${NAME_CHARS}]*$`).test(name) || !NAME_IN_QUOTES_RE.test(name) || givesText(m.index, m.index + m[0].length)) continue;
    // Anywhere else it is a text that ends in a file name.
    if (!/^(?:in|into|inside|within|of|on|at|to|onto|from|as)$/i.test(LOCATOR_RE.exec(before)?.[1] ?? "") && !NAMES_NEW_FILE_RE.test(before)) continue;
    const path = sanitizeRelativeWorkspacePath(name);
    if (path) found.push({ path, start: m.index, end: m.index + m[0].length, quoted: true });
  }
  for (const m of text.matchAll(FILE_MENTION_RE)) {
    const path = sanitizeRelativeWorkspacePath(m[0]);
    if (!path) continue;
    const [start, end] = [m.index, m.index + m[0].length];
    const quoted = masked[start] === QUOTED;
    // Only a file name that fills the quotes is a file; "see a.txt" is text.
    if (quoted && (masked[start - 1] !== QUOTED || masked[end] !== QUOTED || masked[start - 2] === QUOTED || masked[end + 1] === QUOTED || givesText(start - 1, end + 1))) continue;
    found.push(quoted ? { path, start: start - 1, end: end + 1, quoted } : { path, start, end, quoted });
  }
  const out: FileMention[] = [];
  for (const file of found.sort((a, b) => a.start - b.start)) {
    const before = masked.slice(0, file.start);
    const last = out[out.length - 1];
    const isListed = last !== undefined && JOINS_FILES_RE.test(masked.slice(last.end, file.start));
    const spares = SPARED_RE.exec(before);
    const locator = LOCATOR_RE.exec(before);
    const owns = /^['\u2019]s\s/.test(text.slice(file.end));
    const end = owns ? file.end + 2 : file.end;
    const spared = spares !== null || (isListed && last.spared && !locator);
    const behind = spared ? SPARED_BEHIND_RE.exec(masked.slice(end)) : BEHIND_FILE_RE.exec(masked.slice(end));
    out.push({
      path: file.path,
      quoted: file.quoted,
      locator: owns ? "of" : (locator?.[1] ?? "").toLowerCase(),
      start: spares?.index ?? locator?.index ?? file.start,
      nameStart: file.start,
      end: end + (behind?.[0].length ?? 0),
      spared,
    });
  }
  return out;
}

/** The files an edit is about: those placed with "in" and the like, and any listed right behind them. */
function targetFiles(mentions: readonly FileMention[], masked: string, places: RegExp): FileMention[] {
  const out: FileMention[] = [];
  mentions.forEach((mention, i) => {
    const before = mentions[i - 1];
    const listed = before !== undefined && out.some((o) => o.nameStart === before.nameStart) && JOINS_FILES_RE.test(masked.slice(before.end, mention.nameStart));
    // "In a.log or b.log" leaves open which one is meant.
    if (listed && /\bor\b/i.test(masked.slice(before.end, mention.nameStart))) return;
    if (listed) out.push({ ...mention, start: before.end });
    else if (places.test(mention.locator)) out.push(mention);
  });
  return out;
}

const BETWEEN_LISTED_RE = new RegExp(`^(?:[\\s,&${TAKEN}]|\\b(?:and|also|then|in|of|on|at|to|into|the|file|lines?)\\b)*$`, "i");

/**
 * True when places named apart from each other belong to different changes: "replace a with b in
 * x.txt and c with d in y.txt". `rest` has everything understood taken out.
 */
function namedApart(places: readonly LineSpan[], rest: string): boolean {
  return places.some(([start], i) => {
    const before = places[i - 1];
    return before !== undefined && start > before[1] && !BETWEEN_LISTED_RE.test(rest.slice(before[1], start));
  });
}

const EDIT_VERBS = "change|changing|update|updating|modify|modifying|edit|editing|set|setting|make|making|turn|turning|switch|switching|rename|renaming|patch|patching|correct|correcting|fix|fixing|adjust|adjusting|raise|raising|lower|lowering|increase|increasing|decrease|decreasing|bump|bumping";
const REPLACE_VERBS = "replace|replacing|swap|swapping|substitute|substituting|overwrite|rewrite";
const WRITE_VERBS = "write|writing|create|creating|save|saving|generate|generating|produce|producing|output|record|recording|document|documenting|export|exporting|make|making|put|putting|store|storing";
const EXTRACT_VERBS = "extract|extracting|pull|pulling|copy|copying|collect|collecting|gather|gathering|get|getting|take|taking|list|listing|read|reading";
const ADD_VERBS = "append|appending|add|adding|insert|inserting";
/** "Write a line saying ...", "put "x" in a.txt": a verb that writes, for a text that is added to what is there. */
const WRITES_A_LINE_RE = new RegExp(
  `\\b(?:write|writing|put|putting)\\s+(?:(?:a|the|one|another|this|new)\\s+)+(?:line|row|entry)\\s*:?\\s*(?:${QUOTED}|(?:saying|reading|that\\s+says|with\\s+the\\s+text)\\b|(?:with|containing)\\s+${QUOTED})|\\b(?:put|putting)\\s+${QUOTED}`,
  "i",
);
const TAKE_OUT_VERBS = "delete|deleting|remove|removing|erase|erasing|drop|dropping|cut|clear|clearing|move|moving|sort|sorting|duplicate|duplicating";

/** Where a verb stands first; "the change" and "a copy" are things, "make sure" is no change. */
const firstOf = (...verbs: readonly string[]): ((text: string) => number) => {
  const verb = new RegExp(`(?<!\\b(?:the|a|an|this|that|these|those|my|our|your|its|their|any|no|each|every)\\s+)\\b(?:${verbs.join("|")})\\b(?!\\s+sure\\b)`, "i");
  return (text) => verb.exec(text)?.index ?? Infinity;
};
const FIRST = { edit: firstOf(EDIT_VERBS, REPLACE_VERBS), add: firstOf(ADD_VERBS), write: firstOf(WRITE_VERBS), extract: firstOf(EXTRACT_VERBS), takeOut: firstOf(TAKE_OUT_VERBS) };

const EXAMPLE = 'For example: Replace "old text" with "new text" on line 2 of notes.txt.';
const SEVERAL_TEXTS = 'This names more than one text or file. Write one sentence for each. For example: Write "text" to a.txt. Write "other text" to b.txt.';
export const SEVERAL_CHANGES = "This reads like more than one change. Write one step for each, or put the new text in quotes.";

type Refuse = (reason: string, targetPath?: string) => ClauseEditResult;

const IN_IT_RE = /\b(?:in|inside|within|to|into|of)\s+(?:it|there|them|(?:the|that|this|those)\s+(?:same\s+)?files?)\b/i;

export function parseSurgicalEditFromClause(
  clause: string,
  _goalSnippet: string,
  workspaceRoot: string | undefined,
  lastMentionedFiles: readonly string[],
): ClauseEditResult | null {
  const step = new StepText(clause);
  const { masked } = step;
  const refused: Refuse = (reason, targetPath) => ({
    editIntentOnly: { ...(targetPath ? { targetPath } : {}), instruction: clause.slice(0, 200), reason },
  });

  const firsts = {
    edit: FIRST.edit(masked),
    add: FIRST.add(masked),
    write: FIRST.write(masked),
    extract: FIRST.extract(masked),
    takeOut: FIRST.takeOut(masked),
  };
  const first = Math.min(...Object.values(firsts));
  if (first === Infinity) return null;

  const all = fileMentions(step);
  const spared = all.filter((m) => m.spared);
  const mentions = all.filter((m) => !m.spared);
  for (const m of spared) step.take(m.start, m.end);
  step.spares = spared.length > 0;
  for (const m of masked.matchAll(KEPT_ANYWAY_RE)) if (saysOthersAreKept(m[0])) step.take(m.index, m.index + m[0].length);
  const pronounFile = PRONOUN_FILE_REF_RE.test(masked) ? lastMentionedFiles[0] : undefined;

  const both = mentions.find((m) => spared.some((s) => s.path.toLowerCase() === m.path.toLowerCase()));
  if (both) return refused(`This asks me to change "${both.path}" and to leave it alone. Leave one of the two out.`, both.path);

  const anyFile = mentions[0]?.path ?? pronounFile;
  if (firsts.takeOut === first) {
    const line = readLineScope(masked);
    if (!anyFile && line.spans.length === 0 && !line.problem) return null;
    return refused(
      `I can't delete, move or sort lines or files in a mission. I can replace text, set a value, replace one line, or add a line at the end. To take text out, write: Replace "text" with "" in ${anyFile ?? "notes.txt"}.`,
      anyFile,
    );
  }
  // "make" is both: "make a report" writes, "make line 2 say x" edits.
  const makes = firsts.write === first && firsts.edit === first && !/\b(?:report|summary|notes?|file|document|list)\b/i.test(masked);
  const read =
    firsts.extract === first
      ? readReport(step, mentions, workspaceRoot, pronounFile, refused)
      : firsts.add === first || (firsts.write === first && (WRITES_A_LINE_RE.test(masked) || (masked.includes(QUOTED) && AT_THE_END_RE.test(masked))))
        ? readAddition(step, mentions, pronounFile, refused)
        : firsts.write === first && !makes
          ? readWrite(step, mentions, workspaceRoot, pronounFile, refused)
          : readChange(step, mentions, pronounFile, refused);
  if (!read?.edits) return read;
  const target = read.edits[0]?.relativePath;
  if (mentions.length === 0) step.takeMatch(IN_IT_RE);
  const left = step.leftOver();
  return left ? refused(aboutLeftOver(left.words, target ?? "notes.txt", left.said), target) : read;
}

/** Why a step with words that were not understood is not done, and how to write it. */
function aboutLeftOver(words: string, file: string, inContext = words): string {
  const said = `"${inContext.slice(0, 160)}"`;
  if (/^(?:everywhere\s+)?(?:except|excluding|other\s+than|apart\s+from)\b/i.test(words)) return `I change only the files and lines you name, so I can't follow ${said}. Name what to change, such as "in ${file}" or "on lines 2-4".`;
  if (/["'`\u201C]|=|->|\u2192|\b(?:with|by|into)\s|\s(?:to|as)\s/i.test(words)) return `${SEVERAL_CHANGES} I could not place ${said}.`;
  if (LIMITS_PLACE_RE.test(words)) return `I can find a place only by its line number, not ${said}. Name the line, such as "on line 2", or put the text in quotes if this is part of it.`;
  return `I can't follow ${said}, so I left everything alone. Leave it out, or write it as a step of its own: name the file and say what should happen.`;
}

const LIMITS_PLACE_RE = /^(?:only|just|in|on|at|from|under|near|before|after|above|below|between|around|within|inside|until|up\s+to|onwards?|and\s+(?:below|above|after|everything))\b/i;

const IT_APPEARS = "(?:\\s+(?:it|that|this|the\\s+(?:word|text))\\s+(?:appears?|occurs?|stands?|shows?\\s+up|is(?:\\s+(?:found|used))?))?";
/** "Everywhere it appears" is what a change of text does anyway. */
const EVERYWHERE_RE = new RegExp(`(?<!\\b(?:to|with|by|into|as)\\s+)\\b(?:everywhere|globally|throughout|wherever|(?:in|at)\\s+(?:all|every)\\s+(?:places?|occurrences?)|(?:all|every\\s+one|each)\\s+of\\s+them)\\b${IT_APPEARS}`, "i");
/** "Exactly once" and "at once" are texts of their own. */
const ONCE = `(?<!\\b(?:to|with|by|into|as|at|than|exactly|least|most|not|only|just|and|but)\\s+)(?:(?:and|but)\\s+)?(?:(?:only|just)\\s+)?once\\b(?!\\s+(?!please\\b)[^\\s${TAKEN}])`;
const ONCE_RE = new RegExp(ONCE, "i");
/** In brackets or behind a file, a line or a quoted text: "with pick the first one" is a text. */
const NOT_IN_TEXT = `(?<=[${TAKEN}${QUOTED}][\\s,(]*|\\(\\s*)`;
const WHOLE_WORDS_RE = new RegExp(`${NOT_IN_TEXT}(?:(?:only|just)\\s+)?(?:as\\s+)?(?:an?\\s+)?whole\\s+words?\\b(?:\\s+only\\b)?`, "i");
const FIRST_ONLY_RE = new RegExp(
  `${ONCE}|${NOT_IN_TEXT}(?:(?:and|but)\\s+)?(?:(?:only|just)\\s+)?(?:(?:in|at)\\s+)?(?:(?:the\\s+)?(?:very\\s+)?first\\s+(?:one|match|occurrence|instance|time)|(?:1|one|a\\s+single)\\s+time)\\b(?!\\s+of\\b)${IT_APPEARS}(?:\\s+only)?`,
  "i",
);
/** "The first occurrence of foo", 'the first "foo"' */
const FIRST_OF_RE = new RegExp(`(?:\\b(?:only|just)\\s+)?\\bthe\\s+(?:very\\s+)?first\\s+(?:(?:occurrence|instance|match|mention)\\s+of\\s+(?=\\S)|(?=${QUOTED}))`, "i");
const SECTION_RE = /\b(?:in|under|of|within|inside)\s+(?:the\s+)?(?:\[([\w .-]+)\]|([\w.-]+))\s+(?:section|block|group)\b/i;

const UPDATES_RE = /\bupdat(?:e|ing)\b/i;

function readChange(step: StepText, mentions: readonly FileMention[], pronounFile: string | undefined, refused: Refuse): ClauseEditResult {
  const { masked } = step;
  const placed = targetFiles(mentions, masked, /^(?:in|into|inside|within|throughout|across|of|at|on)$/);
  const unquoted = mentions.filter((m) => !m.quoted);
  const targets = placed.length > 0 ? placed : (unquoted.length > 0 ? unquoted : mentions).slice(0, 1);
  const files = [...new Set(targets.map((t) => t.path))];
  if (files.length === 0 && pronounFile) files.push(pronounFile);

  if (/\brenam(?:e|ing)\b/i.test(masked) && placed.length === 0) {
    return refused(`I can't rename files in a mission. To change text, write: Replace "old text" with "new text" in ${files[0] ?? "notes.txt"}.`, files[0]);
  }
  const scope = readLineScope(step.rest);
  if (scope.problem) {
    return refused(`${scope.problem} Write the line number, such as "on line 2" or "on lines 2-4", or leave the line out to change the whole file.`, files[0]);
  }
  step.rest = scope.rest;
  for (const t of targets) step.take(t.start, t.end);
  if (files.length > 0 && targets.length === 0) step.takeMatch(IN_IT_RE);
  if (namedApart(targets.map((t) => [t.start, t.end] as const), step.rest) || namedApart(scope.places, step.rest)) {
    return refused(`${SEVERAL_CHANGES} For example: Replace "old text" with "new text" on line 2 of ${files[0] ?? "notes.txt"}. Set port to 9000 in ${files[1] ?? files[0] ?? "config.ini"}.`, files[0]);
  }
  const everywhere = step.takeMatch(EVERYWHERE_RE);
  // "With Free delivery everywhere": the last word of the text, or the place.
  const [, longText] = (everywhere && NEW_TEXT_OF_WORDS_RE.exec(step.rest.slice(0, everywhere.index).trimEnd())) ?? [];
  if (everywhere && longText) return refused(askForQuotes(`${longText} ${everywhere[0]}`, everywhere[0]).reason, files[0]);
  const once = step.takeMatch(FIRST_ONLY_RE);
  const wholeWords = step.takeMatch(WHOLE_WORDS_RE);
  const section = step.takeMatch(SECTION_RE);

  const spec = readChangeWords(step, scope.spans, section?.[1] ?? section?.[2], files[0]);
  if ("reason" in spec) {
    // "Update notes.txt with the text "hello"" gives the whole file a new text.
    const [file] = files;
    const isWhole = UPDATES_RE.test(masked) && scope.spans.length === 0 && file !== undefined && files.length === 1 && !BINARY_NON_TEXT_EXT_RE.test(file);
    const given = isWhole ? takeContent(step, mentions, []) : undefined;
    if (!given || "reason" in given || file === undefined) return refused(spec.reason, file);
    step.takeMatch(UPDATES_RE);
    return found([{ op: "write", relativePath: file, content: given.text }]);
  }
  if (files.length === 0) return refused(`${unreadableName(masked) ?? (everywhere ? `I change only files you name one by one, not "${masked.slice(everywhere.index).trim()}".` : step.spares ? "I change only files you name one by one." : "I need to know which file to change.")} ${EXAMPLE}`);
  const binary = files.find((f) => BINARY_NON_TEXT_EXT_RE.test(f));
  if (binary) return refused(`"${binary}" is not a text file, so I can't edit it.`, binary);
  if (files.length > 1 && scope.spans.length > 0) {
    return refused(`You name ${describeSpans(scope.spans)} and more than one file. Write one step for each file.`, files[0]);
  }
  const edits = files.map((relativePath) => ({ ...spec.edit(relativePath), ...(wholeWords ? { whole: true } : {}) }));
  // Words that say where are only understood when the edit follows them.
  const op = edits[0]?.op;
  const onlyInText = everywhere ?? wholeWords;
  if (onlyInText && op !== "replace_text") return refused(aboutLeftOver(onlyInText[0], files[0] ?? ""), files[0]);
  if (section && !spec.inSection) return refused(aboutLeftOver(section[0], files[0] ?? ""), files[0]);
  if (!once && !step.first) return found(edits);
  if (op === "set_value") return refused(`I can't follow "${once?.[0] ?? "first"}": a setting has one value. If it is part of the value, put the value in quotes.`, files[0]);
  if (op !== "replace_text" || edits.length > 1 || everywhere || /\b(?:all|every|each|any)\b/i.test(masked)) {
    return refused(`I can change only the first match when a step is about one text in one file and doesn't ask for every match as well. ${EXAMPLE}`, files[0]);
  }
  return found(edits.map((edit) => ({ ...edit, first: true })));
}

const found = (edits: readonly SurgicalFileEdit[], readSourceFirst?: string): ClauseEditResult => ({
  edit: edits[0],
  edits,
  ...(readSourceFirst ? { readSourceFirst } : {}),
});

/** Why a file name in a clause could not be read. */
function unreadableName(masked: string): string | null {
  const name = new RegExp(`(?:^|\\s)((?:\\S+\\s+)?\\S*[)\\]*?][^\\s)\\]]*\\.(?:${FILE_EXT_PATTERN}))(?=$|[\\s,;:!?.])`, "i").exec(masked)?.[1];
  if (!name) return null;
  return /[*?]/.test(name)
    ? `I can only change files you name one by one, not "${wordsIn(name).pop() ?? name}".`
    : `Put file names with spaces or brackets in quotes, such as "${name}".`;
}

type SaidText = { readonly text: string; readonly quoted: boolean };
type Words = SaidText | { readonly reason: string };

const DESCRIBING = "(?:(?:the|a|an)\\s+)?(?:token|text|string|words?|phrase|value|line|name|number|term)\\s+";
const ALL_OF_RE = /^(?:(?:only|just)\s+)?(?:(?:all|every|each|any)\s+)?(?:(?:the\s+)?(?:occurrences?|instances?|mentions?|uses?)\s+of\s+)?/i;
const DESCRIBING_RE = new RegExp(`^${DESCRIBING}(?!of\\s)(?=\\S)`, "i");
/** "the word bar" is bar; "the text of the header" is not a text. */
const DESCRIBING_NEW_RE = new RegExp(`^${DESCRIBING}(?=${QUOTED}|\\S+\\s*$)`, "i");
const ONE_OF_MANY = 'I can change every match, or only the first one: Replace the first "old text" with "new text" in notes.txt. To change another one, name its line.';
/** "the second foo", "the last foo" */
const ONE_OF_MANY_RE = /\b(?:first|second|third|fourth|last|next|final|\d+(?:st|nd|rd|th))\b/i;

/**
 * Words behind the first one of a text without quotes that may as well say where, when, how or why
 * to change it: "Tim for the summer", "Tim (was Tom)". A capital, a digit or a sign there is text,
 * and so is what joins two of them: "Rock and Roll".
 */
const MAY_BE_ELSE_RE = /\s(?!(?:and|of|the)(?:\s+the)?\s+\p{Lu})[\p{Ll}("'`]/u;
/** The same for a text that fills a line, which may have such words: only what limits a step counts. */
const LIMITS_STEP_RE =
  /\s\(?(?:[Bb]ecause|since|[Ee]verywhere|[Aa]nywhere|[Ww]herever|[Tt]hroughout|[Ee]xcept|[Oo]nly|[Uu]nless|if|when|whenever|while|until|but|without|just|instead|(?:[Dd]o\s+not|[Dd]on['\u2019]?t|Never|No)\s+[a-z]|(?:in|on|at|inside|within|under|near|from|before|after|above|below|between|around|to)\s+(?:the|this|that|an?|all|every|each|its|lines?)\b|(?:first|last|once|twice|today|tomorrow|later)$)/;
/** "the current date" describes a text instead of giving it. */
const DESCRIBES_RE = /^(?:(?:the|an?|some|any|more|my|our|its|their|this|that|today(?:'s)?|tomorrow(?:'s)?|current|latest)\s+\p{Ll}|(?:it|them|this|that|these|those|something|whatever)$)/u;
/** "9000 and host to example.com", "bar and qux with quux": a second change inside the new text of the first. */
const SECOND_CHANGE_RE = /(?:[,;]|&(?=\s)|\band\b)\s*(?:\S+\s+){0,4}?\S*(?:\s(?:to|into|with|by)\s|\s*(?:->|=>|\u2192|\u21D2|:?=)\s*)\s*\S|\s[\w.]+=\S/i;

const unescaped = (text: string): string => text.replace(/\\(["'`])/g, "$1");
const NEW_TEXT_OF_WORDS_RE = new RegExp(`\\s(?:with|by|to|into)\\s+([^${TAKEN}${QUOTED}]*[^\\s${TAKEN}${QUOTED}]\\s+[^\\s${TAKEN}${QUOTED}][^${TAKEN}${QUOTED}]*)$`, "i");
const askForQuotes = (text: string, words: string): { readonly reason: string } => ({
  reason: `I can't tell whether "${words}" belongs to the new text. If it does, put the new text in quotes: "${text}". If not, put only "${text.slice(0, -words.length).trim()}" in quotes, and name a place by its line number, such as "on line 2".`,
});

/** The quoted text at the start of a span, taken out of the step; null when it does not start with one. */
function takeQuoted(step: StepText, start: number, end: number): string | null {
  const run = new RegExp(`^\\s*(${QUOTED}+)`).exec(step.rest.slice(start, end));
  if (!run?.[1]) return null;
  const from = start + run[0].length - run[1].length;
  step.take(start, start + run[0].length);
  return unescaped(step.text.slice(from + 1, start + run[0].length - 1));
}

/**
 * Takes the text that a change puts in, from the start of a span. Whatever stands behind it stays in
 * the step. Without quotes it is one word, or words that can be nothing else than text: those of the
 * `old` text among them, and all of them where it is built like the old one ("Violets are blue" and
 * "Daisies are white"). `isLine` says that a whole line is meant, where more words are usual.
 */
function takeNewText(step: StepText, start: number, end: number, isLine = false, old = ""): Words {
  const lead = DESCRIBING_NEW_RE.exec(step.rest.slice(start, end).replace(new RegExp(`${TAKEN}[^]*$`), ""))?.[0].length ?? 0;
  if (lead > 0) step.take(start, start + lead);
  const quoted = takeQuoted(step, start + lead, end);
  if (quoted !== null) return { text: quoted, quoted: true };
  const from = start + lead;
  // The new text ends where the place begins: "with bar in a.txt please".
  const placeAt = step.rest.slice(from, end).search(new RegExp(`(?<=[^\\s,${TAKEN}][\\s,]*)${TAKEN}`));
  const to = placeAt < 0 ? end : from + placeAt;
  const said = step.words(from, to).replace(/^:\s*(?=\S)/, "").replace(/^(?:be|say|read)\s+(?=[\p{Lu}\d])/u, "");
  step.take(from, to);
  // "Set title to Buy now" and "a line with Try again" may mean all of it, "replace Tom with Tim again" hardly.
  const mayEndSo = isLine || (/^\p{Lu}/u.test(said) && !/^\p{Lu}/u.test(old));
  const text = withoutBehind(said, mayEndSo).replace(/(?<=[\w)\]%][^\s]*)[.;,!]+$/, "").trim();
  if (/^(?:nothing|an?\s+empty\s+(?:string|text))$/i.test(text)) return { text: "", quoted: true };
  if (!text) return { reason: "" };
  if (SECOND_CHANGE_RE.test(text)) return { reason: SEVERAL_CHANGES };
  const known = wordsIn(old);
  const words = wordsIn(text);
  // "Kind regards" and "Best wishes" have as many words.
  isLine ||= words.length === known.length;
  const behind = withoutBehind(text).length;
  const rest = isLine ? text : text.replace(/\s(\S+)/g, (all, word: string) => (known.includes(word) ? all.toUpperCase() : all));
  const else_ = (isLine ? LIMITS_STEP_RE : MAY_BE_ELSE_RE).exec(rest)?.index ?? (isLine && behind < text.length ? behind : extractMentionedFiles(text).some((name) => name !== text) ? 0 : -1);
  const name = else_ < 0 ? null : unreadableName(text);
  if (name) return { reason: name };
  if (DESCRIBES_RE.test(text)) return { reason: `I can only put in a text as you write it, and "${text}" may describe one. Write the text itself, in quotes: "${text}".` };
  return else_ < 0 ? { text, quoted: false } : askForQuotes(said, said.slice(else_).trim());
}

/** "Replace it with x", "replace all with x": a text said before, or none. */
const POINTS_BACK_RE = /^(?:(?:all|both|each|every\s+one|one|any)(?:\s+of\s+(?:it|them|these|those))?|it|them|that|this|these|those|everything|the\s+(?:same|other)(?:\s+one)?)$/i;

/** Reads the text a change looks for. All of the span has to be that text or words that describe it. */
function readOldText(step: StepText, start: number, end: number): Words {
  const first = FIRST_OF_RE.exec(step.rest.slice(start, end));
  if (first) step.take(start + first.index, start + first.index + first[0].length);
  step.first ||= first !== null;
  const spot = step.rest.slice(start, end);
  const run = new RegExp(`${QUOTED}+`).exec(spot);
  if (run) {
    const around = `${spot.slice(0, run.index)}${QUOTED}${spot.slice(run.index + run[0].length)}`.replaceAll(TAKEN, " ").trim();
    if (ONE_OF_MANY_RE.test(around)) return { reason: ONE_OF_MANY };
    const described = around.replace(ALL_OF_RE, "").replace(DESCRIBING_RE, "").replace(/^the\s+/i, "").replace(/\s+(?:token|text|string|words?|phrase|value|setting|key|variable)$/i, "");
    if (described !== QUOTED) return { reason: aboutLeftOver(unreadWords(described.replace(QUOTED, " ")) || described, "notes.txt") };
    return { text: unescaped(step.text.slice(start + run.index + 1, start + run.index + run[0].length - 1)), quoted: true };
  }
  const said = step.words(start, end);
  if (new RegExp(`\\S[\\s,]*${TAKEN}[${TAKEN}\\s,]*[^\\s,${TAKEN}]`).test(spot.trim()) && !new RegExp(`^${TAKEN}`).test(spot.trim())) return { reason: "" };
  if (ONE_OF_MANY_RE.test(said) && /\b(?:occurrences?|instances?|match(?:es)?|mentions?)\b|^(?:(?:only|just)\s+)?the\s+(?:very\s+)?(?:first|second|third|fourth|last|next|final|\d)/i.test(said)) {
    return { reason: ONE_OF_MANY };
  }
  const text = said.replace(ALL_OF_RE, "");
  const plain = text.replace(DESCRIBING_RE, "").trim();
  if (POINTS_BACK_RE.test(said.trim())) return { reason: `I can't tell which text "${said.trim()}" stands for. ${EXAMPLE}` };
  return { text: plain, quoted: false };
}

const KEY_FILLERS = new Set([
  "only", "just", "the", "a", "an", "one", "value", "setting", "line", "version", "field", "property", "parameter", "param", "key",
  "entry", "token", "text", "string", "number", "flag", "in", "of", "on", "inside", "within", "for", "from", "to", "its", "all",
]);

/** The setting named before "from 30 to 60"; null when the words there are no name. */
function contextKeyOf(words: string): string | null {
  const names = wordsIn(words)
    .map((t) => t.replace(/^["'`(]+|["'`),;:]+$/g, ""))
    .filter((t) => t && !KEY_FILLERS.has(t.toLowerCase()));
  return names.length <= 4 && names.every((t) => /^[\w.:-]+$/.test(t)) ? names.join(" ") : null;
}

/** "the value of port", "the port setting" and "port value" are all port; "" when only "the value" is said. */
function settingWords(text: string): string {
  return text
    .replace(/^(?:(?:only|just|the)\s+)+/i, "")
    .replace(/^(?:value|setting|key|option|variable|field|property|parameter)s?(?:\s+(?:of|for|called|named)\s+(?:the\s+)?|\s+(?=\S)|$)/i, "")
    .replace(/\s+(?:value|setting|key|option|variable|field|property|parameter|entry)$/i, "")
    .trim();
}

type ChangeWords =
  | { readonly edit: (relativePath: string) => SurgicalFileEdit; /** The section is part of what the edit looks for. */ readonly inSection?: boolean }
  | { readonly reason: string };

/** "timeout: 30", "const RATE = 1" and "localhost:3000": a name, what stands between, and the value. */
const PAIR_RE = /^((?:[\w$.]+\s+)*["']?[\p{L}_$][\w$.-]*["']?)(\s*(?:[=!<>:+*/-]?={1,3}(?!>)\s*|:\s+|:(?=\d+$)))(\S[^]*)$/u;

/**
 * "Change timeout: 30 to 60" names the setting beside its old value, and only the value is to
 * change. `null` when the new text says the name, too, or either one is quoted: it stands as written.
 */
function valueOfPair(old: SaidText, next: SaidText): { readonly key: string; readonly value: string } | null {
  const [, key, between = "", value] = (!old.quoted && !next.quoted && PAIR_RE.exec(old.text)) || [];
  if (!key || !value) return null;
  const again = PAIR_RE.exec(next.text)?.[2];
  // "node:22" says no name behind "image: node:20".
  if (again?.trim() === between.trim() && (again === ":") === (between === ":")) return null;
  // "localhost:3000" is a name and a number; "localhost:3000 to example.com" is about all of it.
  if (between === ":" && !/^\d+$/.test(next.text)) return null;
  const name = key.replaceAll(/["']|^(?:(?:only|just|the)\s+)+/gi, "");
  return { key: contextKeyOf(name) || name, value };
}

const CHANGE = `\\b(${EDIT_VERBS}|${REPLACE_VERBS})\\b`;
const ARROW = "(?:->|=>|\\u2192|\\u21D2)";
const THING = `[${TAKEN}\\s,]*${TAKEN}[${TAKEN}\\s,]*`;
/** The forms a change comes in, the most telling first. Groups: the verb, the old text, the new one. */
const WHOLE_LINE_RE = new RegExp(
  `${CHANGE}\\s+${LINE_ITSELF}${THING}(?:to(?:\\s+(?:say|read|be))?|so\\s+that\\s+it\\s+(?:says|reads)|with|by|says?|reads?|as|=|:|${ARROW})(?=[\\s${QUOTED}])\\s*(\\S[^\\n]*)$`,
  "id",
);
/** "Update a.env (MODE=test -> MODE=live)", "change a.txt: foo -> bar" */
const ARROW_RE = new RegExp(`(?:${CHANGE}[^(:]*)?(?:\\(|(?<!^\\s*):)\\s*([^()\\n]+?)\\s*${ARROW}\\s*([^()\\n]+?)\\s*(?:\\)|$)`, "id");
const NAMED_ARROW_RE = new RegExp(`${CHANGE}\\s+(?:the\\s+)?((?!(?:these|those|this|them|it|all|numbers|values|lines|words|texts?):)[\\w$.-]+):\\s*(-?\\d[\\w.%]*|true|false|yes|no|on|off)\\s*${ARROW}\\s*([^()\\n]+?)\\s*$`, "id");
const FROM_TO_RE = new RegExp(`${CHANGE}((?:\\s[^\\n]*?)?)\\sfrom\\s+([^\\n]+?)\\s+to\\s+([^\\n]+)$`, "id");
/** "Substitute x for y" is said for either way round. */
const SWAP_RE = new RegExp(`\\b(${REPLACE_VERBS})\\s+([^\\n]+?)\\s+(?:with|by|(?<!\\bsubstitut(?:e|ing)\\s[^\\n]*)for|${ARROW})\\s+([^\\n]+)$`, "id");
const CHANGE_TO_RE = new RegExp(`\\b(${EDIT_VERBS})\\s+([^\\n]+?)\\s+(?:to(?:\\s+(?:be|say|read)(?=\\s+(?:${DESCRIBING})?(?:${QUOTED}|[^\\s${TAKEN}]+[\\s,.;!]*(?:$|${TAKEN}))))?|into|as|${ARROW})\\s+([^\\n]+)$`, "id");
const ASSIGN_RE = /\b(set|setting|change|update|make)\s+([^\s=]+)\s*(?:=(?![=>])|:=)\s*([^\n]+)$/id;

function readChangeWords(step: StepText, spans: readonly LineSpan[], section: string | undefined, file: string | undefined): ChangeWords {
  const lines = scopeFields(spans);
  const { rest } = step;
  const settingsFile = file ?? "app.ini";
  const unclear = { reason: `I could not tell which text to change into what in "${step.text.trim().slice(0, 160)}". ${file ? EXAMPLE.replace("notes.txt", file) : EXAMPLE}` } as const;
  const why = (...sides: readonly Words[]): { readonly reason: string } => {
    const said = sides.flatMap((s) => ("reason" in s && s.reason ? [s.reason] : []))[0];
    return said === SEVERAL_CHANGES ? { reason: `${said} For example: Set port to 9000 in ${settingsFile}. Set host to example.com in ${settingsFile}.` } : said ? { reason: said } : unclear;
  };
  const group = (m: RegExpExecArray, i: number): readonly [number, number] => (m.indices?.[i] ?? [0, 0]) as readonly [number, number];
  /** Takes the verb, the old text and the word between; then the new text. */
  const readNew = (m: RegExpExecArray, i: number, isLine = false, old = ""): Words => {
    const [start, end] = group(m, i);
    step.take(m.index, start);
    if (m.index + m[0].length > end) step.take(end, m.index + m[0].length);
    return takeNewText(step, start, end, isLine, old);
  };

  const changeValue = ({ key, value }: { readonly key: string; readonly value: string }, replace: string): ChangeWords => ({
    inSection: true,
    edit: (relativePath) => ({ op: "replace_text", relativePath, find: value, replace, contextKey: [section, key].filter(Boolean).join(" "), whole: true, ...lines }),
  });

  // "Change line 2 to x": the whole line gets a new text.
  const wholeLine = spans.length > 0 ? WHOLE_LINE_RE.exec(rest) : null;
  if (wholeLine) {
    const next = readNew(wholeLine, 2, true);
    if ("reason" in next) return why(next);
    const [span] = spans;
    if (spans.length !== 1 || !span || span[0] !== span[1]) {
      return { reason: `I can give one line a new text at a time, not ${describeSpans(spans)}. Write one step for each line.` };
    }
    const [lineNumber] = span;
    return { edit: (relativePath) => ({ op: "replace_line", relativePath, lineNumber, content: next.text }) };
  }

  // "Change timeout: 30 -> 60" names the setting, "Change these: old -> new" does not.
  const named = NAMED_ARROW_RE.exec(rest);
  if (named) {
    const key = step.words(...group(named, 2));
    const value = step.words(...group(named, 3));
    const next = readNew(named, 4, false, value);
    if ("reason" in next) return why(next);
    return changeValue({ key: contextKeyOf(key) || key, value }, next.text);
  }

  const arrow = ARROW_RE.exec(rest);
  // "Change timeout from 30 to 60"
  const fromTo = arrow ? null : FROM_TO_RE.exec(rest);
  if (fromTo) {
    const key = contextKeyOf(step.words(...group(fromTo, 2)));
    const old = readOldText(step, ...group(fromTo, 3));
    const next = readNew(fromTo, 4, false, "text" in old ? old.text : "");
    if ("reason" in old || "reason" in next || !old.text || key === null) return why(old, next);
    const contextKey = [key ? section : undefined, key].filter(Boolean).join(" ");
    return {
      inSection: contextKey !== "",
      edit: (relativePath) => ({
        op: "replace_text",
        relativePath,
        find: old.text,
        replace: next.text,
        ...(contextKey && !old.text.includes(contextKey) ? { contextKey } : {}),
        // A pair such as "port=8080" says by itself where it stands.
        ...(old.text.includes("=") || old.quoted ? {} : { whole: true, ...(next.quoted ? { quoted: true } : {}) }),
        ...lines,
      }),
    };
  }

  const swap = arrow ? null : SWAP_RE.exec(rest);
  if (swap) {
    const old = readOldText(step, ...group(swap, 2));
    if (!("reason" in old) && !old.quoted && SECOND_CHANGE_RE.test(old.text)) return why({ reason: SEVERAL_CHANGES });
    const next = readNew(swap, 3, false, "text" in old ? old.text : "");
    if ("reason" in old || "reason" in next || !old.text) return why(old, next);
    const pair = valueOfPair(old, next);
    if (pair) return changeValue(pair, next.text);
    return { edit: (relativePath) => ({ op: "replace_text", relativePath, find: old.text, replace: next.text, ...lines }) };
  }

  // "Set port to 9000", "set PORT=9000", "change foo to bar"
  const change = CHANGE_TO_RE.exec(rest);
  const assign = ASSIGN_RE.exec(rest);
  const m = arrow ?? (change && (!assign || (change[2] ?? "").includes("=") || change.index < assign.index) ? change : assign);
  if (!m) return unclear;
  const old = readOldText(step, ...group(m, 2));
  const next = readNew(m, 3, false, "text" in old ? old.text : "");
  if ("reason" in old || "reason" in next || !old.text) return why(old, next);
  const pair = m === assign ? null : valueOfPair(old, next);
  if (pair) return changeValue(pair, next.text);
  if (m !== assign && old.text.includes("=")) {
    return { edit: (relativePath) => ({ op: "replace_text", relativePath, find: old.text, replace: next.text, ...lines }) };
  }
  const verb = (m[1] ?? "").toLowerCase();
  const said = old.quoted ? old.text : settingWords(old.text);
  if (m === assign || /^sett?/.test(verb) || section !== undefined || (!old.quoted && said !== old.text)) {
    if (!said && spans.length === 0) return { reason: `Say which setting to change, or on which line it is. For example: Set port to 9000 in ${settingsFile}.` };
    const key = [section, said].filter(Boolean).join(" ");
    return { inSection: true, edit: (relativePath) => ({ op: "set_value", relativePath, ...(said ? { key } : {}), value: next.text, ...(next.quoted ? { quoted: true } : {}), ...lines }) };
  }
  return {
    edit: (relativePath) => ({ op: "replace_text", relativePath, find: old.text, replace: next.text, ...(/^renam/.test(verb) ? {} : { orSetting: true, ...(next.quoted ? { quoted: true } : {}) }), ...lines }),
  };
}

/** The quoted text at `start` and those listed right behind it, taken out: "one", "two" and "three" are three lines. */
function takeQuotedList(step: StepText, start: number): string {
  const texts: string[] = [];
  let at = start;
  while (true) {
    const joiner = texts.length === 0 ? 0 : (new RegExp(`^\\s*(?:,\\s*(?:and\\s+)?|and\\s+|&\\s*)(?:also\\s+)?(?=${QUOTED})`, "i").exec(step.rest.slice(at))?.[0].length ?? -1);
    const text = joiner < 0 ? null : takeQuoted(step, at + joiner, step.rest.length);
    if (text === null) return texts.join("\n");
    step.take(at, at + joiner);
    texts.push(text);
    at = step.rest.slice(at).search(new RegExp(`[^${TAKEN}]|$`)) + at;
  }
}

const AT_THE_END_RE =
  /\b(?:(?:at|to)\s+(?:the\s+)?(?:very\s+)?(?:end|bottom)(?:\s+of(?=\s|$|\uE001))?|as\s+(?:the\s+|a\s+)?(?:new\s+)?(?:last|final)\s+line|(?:on|in|as)\s+(?:a|its)\s+(?:own|new|separate)\s+line)\b/i;
const NOT_AT_THE_END_RE = /\b(?:before|after|between|above|below|under|(?:top|start|beginning|front|middle)\b)/i;
/** "a line", "one new entry saying": what stands before a text that is added. */
const ADDED_LEAD =
  "(?:(?:a|an|one|the|another|new|this|following|single|exactly)\\s+)*(?:(?:line|text|entry|row|sentence|words?)s?\\b\\s*:?\\s*)?(?:(?:saying|containing|with(?:\\s+the\\s+text)?|that\\s+says|reading)\\s+)?";

function readAddition(step: StepText, mentions: readonly FileMention[], pronounFile: string | undefined, refused: Refuse): ClauseEditResult | null {
  const { masked } = step;
  const named = targetFiles(mentions, masked, /^(?:to|into|onto)$/);
  // "Add x to the end of a.txt" adds to a.txt; "add the text of a.txt to b.txt" reads it.
  const targets = named.length > 0 ? named : targetFiles(mentions, masked, /^(?:in|inside|within|of|at|on)$/);
  const files = [...new Set(targets.map((t) => t.path))];
  if (files.length === 0 && pronounFile) files.push(pronounFile);
  const target = files[0] ?? mentions[0]?.path;
  if (!target) return null;
  if (files.length === 0) files.push(target);
  for (const t of targets) step.take(t.start, t.end);
  const atTheEnd = step.takeMatch(AT_THE_END_RE);
  // "As a new line at the end"
  if (atTheEnd) step.takeMatch(AT_THE_END_RE);
  const scope = readLineScope(step.rest);
  if (scope.spans.length > 0 || scope.problem || NOT_AT_THE_END_RE.test(step.rest) || (/\binsert/i.test(step.rest) && !atTheEnd)) {
    return refused(`I can add a line at the end of "${target}", not in between. Write: Append "text" to ${target}. Or give a line a new text: Change line 2 of ${target} to "text".`, target);
  }
  const verb = new RegExp(`\\b(${ADD_VERBS}|write|writing|put|putting)\\b\\s*(?:${TAKEN}[${TAKEN}\\s]*:?\\s*)?`, "i").exec(step.rest);
  const start = (verb?.index ?? 0) + (verb?.[0].length ?? 0);
  const quote = step.rest.indexOf(QUOTED);
  if (quote >= 0) step.takeMatch(ONCE_RE);
  const addsAFile = (file: string): ClauseEditResult =>
    refused(`I can add text you give me to a file, not what is in "${file}". To put that into a file of its own, write: Extract last error from ${file} into report.md.`, target);
  let content: string;
  if (quote >= 0) {
    const lead = new RegExp(`${ADDED_LEAD}$`, "i").exec(step.rest.slice(start, quote).replaceAll(TAKEN, " "));
    content = takeQuotedList(step, quote);
    step.take(verb?.index ?? 0, start + (lead?.index === 0 || !lead ? 0 : lead.index));
    step.take(quote - (lead?.[0].length ?? 0), quote);
    if (step.rest.includes(QUOTED) || namedApart(targets.map((t) => [t.start, t.end] as const), step.rest)) return refused(SEVERAL_TEXTS, target);
  } else {
    const source = mentions.find((m) => !files.includes(m.path) && /^(?:from|of|in)$/.test(m.locator));
    if (source) {
      return addsAFile(source.path);
    }
    const colon = /:\s+([^\n]+)$/.exec(step.rest);
    const lead = new RegExp(`^${ADDED_LEAD}`, "i").exec(step.rest.slice(start))?.[0].length ?? 0;
    const isLine = /\bline\b/i.test(step.rest) || /^append/i.test(verb?.[1] ?? "");
    const from = colon ? colon.index + colon[0].length - (colon[1] ?? "").length : start + lead;
    step.take(verb?.index ?? 0, start + lead);
    if (colon) step.take(colon.index, from);
    const said = takeNewText(step, from, step.rest.length, true);
    if ("reason" in said && said.reason) return refused(said.reason, target);
    if ("text" in said && extractMentionedFiles(said.text)[0] === said.text) return addsAFile(said.text);
    // "Add tests to a.txt" describes, "append END to a.txt" says.
    content = "text" in said && (colon !== null || isLine || /^[\w.-]+\s*=\s*\S+$/.test(said.text)) ? said.text : "";
  }
  if (!content.trim()) return refused(`Say what to add, in quotes. For example: Append "text" to ${target}.`, target);
  const binary = files.find((f) => BINARY_NON_TEXT_EXT_RE.test(f));
  if (binary) return refused(`"${binary}" is not a text file, so I can't add to it.`, binary);
  return found(files.map((relativePath) => ({ op: "append", relativePath, content })));
}

const CONTENT_LEAD = "\\b(?:with|containing|saying|that\\s+(?:says|reads|contains)|reading|including)\\s+(?:only\\s+|just\\s+)?(?:the\\s+)?(?:(?:content|contents|text|words?|line|sentence|message)s?\\s*:?\\s*)?";
const DIRECT_CONTENT = "\\b(?:write|writing|put|save|saving|record|output|store)\\s+(?:the\\s+)?(?:(?:text|words?|line|sentence)\\s+)?";
const CONTENT_RES = [new RegExp(`${CONTENT_LEAD}(?=${QUOTED})`, "i"), new RegExp(`${DIRECT_CONTENT}(?=${QUOTED})`, "i")];
const CONTENT_WORDS_RE = /\b(?:with\s+(?:the\s+)?(?:content|contents|text|words|line|sentence|message)|containing\s+the\s+(?:text|words|line|sentence)|saying|that\s+(?:says|reads))\s*:?\s+(?=\S)/i;

/** Takes the literal text a step gives for a file, in quotes or behind "with the text"; `targets` is where it goes. */
function takeContent(step: StepText, mentions: readonly FileMention[], targets: readonly FileMention[]): Words | undefined {
  let names = step.rest;
  // A quoted file name is a file, not content.
  for (const m of mentions) if (m.quoted) names = names.slice(0, m.nameStart) + TAKEN.repeat(m.end - m.nameStart) + names.slice(m.end);
  const lead = CONTENT_RES.map((re) => re.exec(names)).find((m) => m !== null);
  if (lead) {
    const start = lead.index + lead[0].length;
    const end = start + (new RegExp(`${QUOTED}+`).exec(names.slice(start))?.[0].length ?? 0);
    // Create report.md with "max tokens" from a.json: the quotes hold a name to look up.
    if (/^(?:with|containing|including)/i.test(lead[0]) && mentions.some((m) => m.locator === "from" && m.start > end)) return undefined;
    step.take(lead.index, start);
    return { text: takeQuotedList(step, start), quoted: true };
  }
  const words = CONTENT_WORDS_RE.exec(names);
  if (!words || /\s(?:from|of)\s+\S+\.\w/i.test(names.slice(words.index))) return undefined;
  const start = words.index + words[0].length;
  for (const t of targets) step.take(t.start, t.end);
  const said = takeNewText(step, start, step.rest.length, true);
  if ("reason" in said) return said.reason ? said : undefined;
  step.take(words.index, start);
  return said;
}

const DEFAULT_REPORT = "mission-report.md";
/** "Write me a short report called": the verb and the thing it makes. */
const MAKES_RE = new RegExp(
  `\\b(?:${WRITE_VERBS})\\b(?:\\s+(?:me|us|a|an|the|its|my|our|new|short|brief|quick|full|complete|text|markdown)\\b)*(?:\\s+(?:report|summary|text|file|document|notes?|changelog|manifest|log|line|sentence|overview|contents?)\\b)?(?:\\s+(?:file|report)\\b)?(?:\\s+(?:named|called)\\b)?`,
  "i",
);

function readWrite(step: StepText, mentions: readonly FileMention[], workspaceRoot: string | undefined, pronounFile: string | undefined, refused: Refuse): ClauseEditResult | null {
  const { masked } = step;
  const dest = destination(mentions, masked);
  const targets = dest ? listedFrom(dest, mentions, masked) : [];
  const given = takeContent(step, mentions, targets);
  if (given === undefined) {
    const isDocument = /\bdocument(?:ing)?\b/i.test(masked) && !/\b(?:write|create|save|generate|produce|output|export)\b/i.test(masked);
    if (isDocument && !mentions.some((m) => /^(?:to|into|as|in)$/.test(m.locator))) {
      return refused(NOT_MADE_UP, mentions[0]?.path ?? pronounFile);
    }
    return readReport(step, mentions, workspaceRoot, pronounFile, refused);
  }
  if ("reason" in given) return refused(given.reason, dest?.path);
  const content = given.text;
  const target = dest?.path ?? (/\b(?:report|summary|notes?|changelog)\b(?!\.\w)/i.test(masked) ? DEFAULT_REPORT : pronounFile);
  if (!target) {
    const inside = mentions[0]?.path;
    return inside
      ? refused(`I can't tell where in "${inside}" this goes. Write: Append "text" to ${inside}. Or give a line a new text: Change line 2 of ${inside} to "text".`, inside)
      : refused(`I need to know which file to write. For example: Write "text" to notes.txt.`);
  }
  const files = targets.length > 0 ? [...new Set(targets.map((t) => t.path))] : [target];
  const source = sourceFile(mentions, dest);
  if (step.rest.includes(QUOTED) && !mentions.some((m) => m.quoted)) return refused(SEVERAL_TEXTS, target);
  if (mentions.some((m) => !files.includes(m.path) && m.path !== source?.path && /^(?:to|into|onto|as|in)$/.test(m.locator))) return refused(SEVERAL_TEXTS, target);
  const binary = files.find((f) => BINARY_NON_TEXT_EXT_RE.test(f));
  if (binary) return refused(`"${binary}" is not a text file, so I can't write it.`, binary);
  for (const t of targets) step.take(t.start, t.end);
  if (source) step.take(source.start, source.end);
  step.takeMatch(MAKES_RE);
  return found(files.map((relativePath) => ({ op: "write", relativePath, content })), source?.path);
}

/** Where a report or text goes: "to report.md", or "create report.md with ...". */
function destination(mentions: readonly FileMention[], masked: string): FileMention | undefined {
  const verbObject = new RegExp(`${MAKES_RE.source}\\s+$`, "i");
  return (
    mentions.find((m) => /^(?:to|into|onto|as)$/.test(m.locator)) ??
    mentions.find((m) => verbObject.test(masked.slice(0, m.nameStart))) ??
    mentions.find((m) => m.locator === "in" && mentions.some((o) => o !== m && /^(?:from|of|about|for)$/.test(o.locator)))
  );
}

/** A file and those listed right behind it: "to c.txt and d.txt". */
function listedFrom(first: FileMention, mentions: readonly FileMention[], masked: string): FileMention[] {
  const out = [first];
  for (const mention of mentions) {
    const before = out[out.length - 1];
    if (before && mention.nameStart > before.end && JOINS_FILES_RE.test(masked.slice(before.end, mention.nameStart))) out.push({ ...mention, start: before.end });
  }
  return out;
}

function sourceFile(mentions: readonly FileMention[], dest: FileMention | undefined): FileMention | undefined {
  const others = mentions.filter((m) => m !== dest && m.path.toLowerCase() !== dest?.path.toLowerCase());
  const first = others.find((m) => m.locator === "from") ?? others.find((m) => /^(?:of|about|for|in|on|inside|within)$/.test(m.locator));
  // "The first error from a.log and the last error from a.log": what is wanted ends at the last.
  return first && others.filter((m) => m.path === first.path && m.locator === first.locator).pop();
}

const FOR_NOTHING_RE = /[\s,]|\b(?:and|with|the)\b/gi;
const WISH_BEHIND_RE = /^\s*,?\s*(?:with|containing|including|listing|showing)\s+(.+)$/i;

/** Takes the words that say what a report should hold: what stands before "from FILE", past the verb and the destination. */
function takeWish(step: StepText, dest: FileMention | undefined, source: FileMention, mentions: readonly FileMention[]): ReportWish {
  const placed = mentions.filter((m) => m === dest || m.path === source.path);
  const lead = new RegExp(`\\b(?:containing|contains|including|includes|with|listing|showing|holding|having)\\s+|\\b(?:${WRITE_VERBS}|${EXTRACT_VERBS})\\s+`, "gi");
  const from = dest && dest.nameStart < source.start ? dest.end : 0;
  let verbAt = -1;
  let verbEnd = 0;
  let start = 0;
  let leadAt = 0;
  for (const m of step.masked.slice(0, source.start).matchAll(lead)) {
    const isWith = /^(?:con|inc|with|list|show|hold|hav)/i.test(m[0]);
    if (verbAt < 0) [verbAt, verbEnd] = [m.index, m.index + m[0].length];
    if (m.index >= from && (start < from || start === 0 || isWith)) [leadAt, start] = [m.index, m.index + m[0].length];
  }
  start = Math.max(start, from);
  // "Write the version to report.md from package.json": they may also stand before the destination.
  const isAhead = dest !== undefined && from > 0 && step.masked.slice(start, source.start).replace(FOR_NOTHING_RE, "") === "";
  // "from package.json with the version": the words may also stand behind the source.
  const behind = WISH_BEHIND_RE.exec(step.masked.slice(source.end));
  const [a, b] = behind ? [source.end + behind[0].length - (behind[1] ?? "").length, step.masked.length] : isAhead ? [verbEnd, dest.start] : [start, source.start];
  for (const m of placed) step.take(m.start, m.end);
  const mask = step.rest.slice(a, b).replaceAll(TAKEN, " ");
  const phrase = [...step.rest.slice(a, b)].map((ch, i) => (ch === TAKEN ? " " : (step.text[a + i] ?? ""))).join("");
  step.takeMatch(MAKES_RE);
  if (verbAt >= 0) step.take(verbAt, verbEnd);
  if (start > leadAt) step.take(leadAt, start);
  step.take(behind ? source.end : isAhead ? verbEnd : start, b);
  const cut = (text: string): string => text.replace(/(?<![\s,.;:])[\s,.;:]+$/, "");
  return readReportWish(cut(phrase), cut(mask));
}

/** A report on something is made from the file that holds it, and so is a list of errors. */
const IS_ABOUT_RE = /\b(?:(?:report|summary|overview|analysis|inventory)\s+(?:of|on|about|for)|errors|warnings|failures|to-?dos)\b/i;
const NOT_MADE_UP = "I can't make up a text by myself in a mission. Say the text to write, or which file to report on.";
const TEXT_REPORT_RE = /\.(?:md|txt|log)$/i;

/** What a link in the folder leads to on another machine is not looked at; the step is refused there. */
function standsIn(folder: string, name: string): boolean {
  const place = join(folder, name);
  if (networkPathDoNotLook(place) && !networkPathDoNotLook(folder)) return false;
  return existsSync(place);
}

function readReport(step: StepText, mentions: readonly FileMention[], workspaceRoot: string | undefined, pronounFile: string | undefined, refused: Refuse): ClauseEditResult | null {
  const { masked, text } = step;
  const extracts = new RegExp(`\\b(?:${EXTRACT_VERBS})\\b`, "i").test(masked) && !new RegExp(`\\b(?:${WRITE_VERBS})\\b`, "i").test(masked);
  const into = destination(mentions, masked);
  const about = sourceFile(mentions, into);
  // "Write a summary of the errors in a.log" names where from, "write a poem in poem.txt" where to.
  const isSource = into || extracts || about === undefined || IS_ABOUT_RE.test(masked.slice(0, about.nameStart));
  if (!isSource && about.locator === "for") return refused(NOT_MADE_UP, about.path);
  const isPlace = !isSource && /^(?:in|inside|within|on|at)$/.test(about.locator);
  const [dest, source] = isPlace ? [about, undefined] : [into, about];
  const aboutReport = /\b(?:report|summary|summari[sz]e|notes?|changelog|document|analysis|diagnosis|log)\b/i.test(masked);
  if (extracts && !dest) {
    // "List them in todo.md" names where to, not where from.
    const named = /\b(?:it|them|that|this|those|these)\s+(?:all\s+)?$/i.test(masked.slice(0, mentions[0]?.start ?? 0)) ? mentions[0]?.path : undefined;
    return named ? refused(`I need to know which file to read from. For example: Extract errors from build.log into ${named}.`, named) : null;
  }
  if (extracts && !source) return pronounFile || mentions.length > 1 ? null : refused(`I need to know which file to read from. For example: Extract version from package.json into report.md.`, dest?.path);

  // "from a.log ... from a.log" is one source, two files are two.
  const second = mentions.find((m) => m !== dest && source && ![dest?.path, source.path].includes(m.path));
  if (second && source) {
    return refused(`A report is made from one file and written to one file. This names ${[dest?.path, source.path, second.path].filter(Boolean).map((f) => `"${f}"`).join(", ")}. Write one step for each.`, dest?.path);
  }
  const target = dest?.path ?? (aboutReport || source ? DEFAULT_REPORT : undefined);
  if (!target) return aboutReport ? null : mentions.length > 0 ? refused(`Say the text to write, in quotes. For example: Write "text" to ${mentions[0]?.path ?? "notes.txt"}.`, mentions[0]?.path) : null;
  if (BINARY_NON_TEXT_EXT_RE.test(target)) return refused(`"${target}" is not a text file, so I can't write it.`, target);
  const exists = workspaceRoot !== undefined && standsIn(workspaceRoot, target);
  if (!source) {
    if (dest) step.take(dest.start, dest.end);
    step.takeMatch(MAKES_RE);
    const isOnSteps = GENERATED_REPORT_NAME_RE.test(target) && step.leftOver() === null;
    const ask = refused(
      `Say what to write into "${target}", in quotes${exists ? ", or which text in it to change into what" : ", or which file it is about"}. For example: Write "text" to ${target}. Or: Write a summary of README.md to ${target}.`,
      target,
    );
    return isOnSteps ? { ...ask, reportOnSteps: target } : ask;
  }
  if (!TEXT_REPORT_RE.test(target)) return refused(`I can write what I read into a .md or .txt file, not into "${target}".`, target);
  if (exists && !GENERATED_REPORT_NAME_RE.test(target)) {
    return refused(`"${target}" already exists, and a report would replace all of it. Name a new file, or a report file such as report.md.`, target);
  }
  const wish = takeWish(step, dest, source, mentions);
  if (wish.problem) return refused(wish.problem, target);
  if ((wish.extractKeys?.length ?? 0) > MAX_REPORT_KEYS) {
    return refused(`That is more than ${MAX_REPORT_KEYS} things for one report. Ask for fewer, or for a summary of the whole file.`, target);
  }
  return found([{ op: "extract_report", relativePath: target, sourcePath: source.path, ...wish, instruction: text.slice(0, 400) }], source.path);
}

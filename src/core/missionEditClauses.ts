import { existsSync } from "node:fs";
import { join } from "node:path";
import {
  BINARY_NON_TEXT_EXT_RE,
  FILE_EXT_PATTERN,
  FILE_PATH_TOKEN_SOURCE,
  NAME_CHARS,
  PRONOUN_FILE_REF_RE,
  sanitizeRelativeWorkspacePath,
} from "./missionConstraints.ts";
import { scopeFields } from "./missionEditScope.ts";
import { describeSpans, maskQuotedText, QUOTED, readLineScope, TAKEN, type LineSpan } from "./missionLineRefs.ts";
import { GENERATED_REPORT_NAME_RE, MAX_REPORT_KEYS, readReportWish } from "./missionReports.ts";
import type { EditLines, SurgicalFileEdit } from "./missionSurgicalEdits.ts";

/**
 * Reads one step of a goal as an edit (`src/core/missionEditClauses.ts`).
 *
 * The parts of a step are taken in a fixed order, each on what the ones before left over: quoted
 * text, then the lines, then the files, then what is to be changed into what. A step that names a
 * change but not all of it comes back as `editIntentOnly` with the reason, and is never guessed.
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
  readonly unspecifiedUpdate?: boolean;
  /** Words behind the edit that belong to no part of it. They are reported, not dropped. */
  readonly leftOver?: string;
  readonly readSourceFirst?: string;
}

interface FileMention {
  readonly path: string;
  readonly start: number;
  readonly end: number;
  readonly quoted: boolean;
  /** The word that places it: "in", "of", "to", ... */
  readonly locator: string;
  readonly locatorStart: number;
}

/** ".env", "config/.env.local", ".gitignore": a name that is all extension. */
const DOT_FILE_SOURCE = `(?:[${NAME_CHARS}]+/)*\\.[a-zA-Z][\\w-]+(?:\\.[a-zA-Z][\\w-]*)*`;
const FILE_MENTION_RE = new RegExp(`(?<![/\\\\)*?${NAME_CHARS}])(?:${FILE_PATH_TOKEN_SOURCE}|${DOT_FILE_SOURCE})(?=$|[\\s"'\`),;:!?\u201D\u2019]|\\.(?=$|[\\s"'\`),;:!?]))`, "gi");
const LOCATOR_RE =
  /\b(in|into|inside|within|of|at|on|to|onto|from|for|as|about|with|than)\s+(?:the\s+|my\s+|our\s+|a\s+|an\s+)?(?:(?:new\s+)?(?:file|document|config|log|report|summary)\s+(?:named\s+|called\s+|file\s+)?)?$/i;

/** A whole file name in quotes, for names with spaces or brackets in them. */
const NAME_IN_QUOTES_RE = new RegExp(`^[^\\n"\`:*?<>|]{1,200}\\.(?:${FILE_EXT_PATTERN})$`, "i");
const NAMES_NEW_FILE_RE = /\b(?:create|make|generate|write)\s+(?:(?:a|the|new)\s+)*(?:file\s+)?(?:called\s+|named\s+)?$/i;

function fileMentions(clause: string, masked: string): FileMention[] {
  const out: FileMention[] = [];
  for (const m of masked.matchAll(new RegExp(`${QUOTED}+`, "g"))) {
    const name = clause.slice(m.index + 1, m.index + m[0].length - 1);
    const before = masked.slice(0, m.index);
    const locator = LOCATOR_RE.exec(before);
    if (new RegExp(`^[/\\\\${NAME_CHARS}]*$`).test(name) || !NAME_IN_QUOTES_RE.test(name)) continue;
    // Anywhere else it is a text that ends in a file name.
    if (!/^(?:in|into|inside|within|of|on|at|to|onto|from|as)$/i.test(locator?.[1] ?? "") && !NAMES_NEW_FILE_RE.test(before)) continue;
    const path = sanitizeRelativeWorkspacePath(name);
    if (path) out.push({ path, start: m.index, end: m.index + m[0].length, quoted: true, locator: (locator?.[1] ?? "").toLowerCase(), locatorStart: locator?.index ?? m.index });
  }
  for (const m of clause.matchAll(FILE_MENTION_RE)) {
    const path = sanitizeRelativeWorkspacePath(m[0]);
    if (!path) continue;
    let start = m.index;
    let end = start + m[0].length;
    const inQuotes = masked[start] === QUOTED;
    if (inQuotes) {
      // Only a file name that fills the quotes is a file; "see a.txt" is text.
      if (masked[start - 1] !== QUOTED || masked[end] !== QUOTED || masked[start - 2] === QUOTED || masked[end + 1] === QUOTED) continue;
      start -= 1;
      end += 1;
    }
    const locator = LOCATOR_RE.exec(masked.slice(0, start));
    const owns = /^['\u2019]s\s/.test(clause.slice(end));
    out.push({
      path,
      start,
      end: owns ? end + 2 : end,
      quoted: inQuotes,
      locator: owns ? "of" : (locator?.[1] ?? "").toLowerCase(),
      locatorStart: locator?.index ?? start,
    });
  }
  return out.sort((a, b) => a.start - b.start);
}

const JOINS_FILES_RE = /^\s*(?:,\s*(?:and\s+)?|and\s+|&\s*)(?:also\s+)?(?:in\s+|of\s+)?(?:the\s+file\s+)?$/i;

/** The files an edit is about: those placed with "in" and the like, and any listed right behind them. */
function targetFiles(mentions: readonly FileMention[], masked: string, places: RegExp): FileMention[] {
  const out: FileMention[] = [];
  mentions.forEach((mention, i) => {
    const before = mentions[i - 1];
    const listed = before !== undefined && out.some((o) => o.start === before.start) && JOINS_FILES_RE.test(masked.slice(before.end, mention.start));
    if (listed) out.push({ ...mention, locatorStart: before.end });
    else if (places.test(mention.locator)) out.push(mention);
  });
  return out;
}

const BETWEEN_LISTED_RE = new RegExp(`^(?:[\\s,&${TAKEN}]|\\b(?:and|also|then|in|of|on|at|to|into|the|file|lines?)\\b)*$`, "i");
const LISTS_RE = /[,&]|\band\b/i;

/**
 * True when places named apart from each other belong to different changes: "replace a with b in
 * x.txt and c with d in y.txt". `rest` has everything understood taken out.
 */
function namedApart(places: readonly LineSpan[], rest: string, needsJoiner: boolean): boolean {
  return places.some(([start], i) => {
    const before = places[i - 1];
    if (!before || start <= before[1]) return false;
    const between = rest.slice(before[1], start);
    return !BETWEEN_LISTED_RE.test(between) || (needsJoiner && !LISTS_RE.test(between));
  });
}

function take(text: string, spans: readonly LineSpan[]): string {
  let out = text;
  for (const [start, end] of spans) out = out.slice(0, start) + TAKEN.repeat(end - start) + out.slice(end);
  return out;
}

const EDIT_VERBS = "change|changing|update|updating|modify|modifying|edit|editing|set|setting|make|making|turn|turning|switch|switching|rename|renaming|patch|patching|correct|correcting|fix|fixing|adjust|adjusting|raise|raising|lower|lowering|increase|increasing|decrease|decreasing|bump|bumping";
const REPLACE_VERBS = "replace|replacing|swap|swapping|substitute|substituting";
const WRITE_VERBS = "write|writing|create|creating|save|saving|generate|generating|produce|producing|output|record|recording|document|documenting|export|exporting|make|making|put|putting|store|storing";
const EXTRACT_VERBS = "extract|extracting|pull|pulling|copy|copying|collect|collecting|gather|gathering|get|getting|take|taking|list|listing|read|reading";
const ADD_VERBS = "append|appending|add|adding|insert|inserting";
const TAKE_OUT_VERBS = "delete|deleting|remove|removing|erase|erasing|drop|dropping|cut|clear|clearing|move|moving|sort|sorting|duplicate|duplicating";

/** Where a verb stands first; "the change" and "a copy" are things, "make sure" is no change. */
const firstOf = (verbs: string, text: string): number =>
  new RegExp(`(?<!\\b(?:the|a|an|this|that|these|those|my|our|your|its|their|any|no|each|every)\\s+)\\b(?:${verbs})\\b(?!\\s+sure\\b)`, "i").exec(text)?.index ?? Infinity;

/** Words that end the new text when it is not in quotes. */
const AFTER_TEXT_RE = /\s+(?:while|without|preserving|preserve|keeping|leaving|but|so\s+that|and\s+(?:then|keep|leave|preserve|do\s+not|don't|nothing|no\s))\b.*$/i;
const IN_IT_RE = /\s+(?:in|inside|within)\s+(?:it|there|(?:the|that|this)\s+(?:same\s+)?file)$/i;

const DESCRIBING_RE =
  /^(?:(?:only|just)\s+)?(?:(?:all|every|each|any)\s+)?(?:(?:the\s+)?(?:occurrences?|instances?|mentions?|uses?)\s+of\s+)?(?:(?:the|a|an)\s+)?(?:(?:token|text|string|word|words|phrase|value|line|name|number|term)\s+)(?=\S)/i;
const ALL_OF_RE = /^(?:(?:only|just)\s+)?(?:(?:all|every|each|any)\s+)?(?:(?:the\s+)?(?:occurrences?|instances?|mentions?|uses?)\s+of\s+)?/i;

type Operand =
  | { readonly ok: true; readonly text: string; readonly quoted: boolean; readonly named: boolean; readonly behind: string }
  | { readonly ok: false; readonly reason?: string };

/** Words that limit a change in a way this file does not understand. Such a step is refused. */
const CONDITION_RE = /^(?:(?:but|and)\s+)?(?:only|except|unless|if|when|whenever|where|until|apart\s+from|other\s+than|not)\b/i;
/** The word between the old and the new text. */
type Connector = "to" | "into" | "with" | "->";
/** "9000 and host to example.com", "bar and qux with quux": a second change inside the new text of the first. */
const SECOND_CHANGE_RES: Readonly<Record<Connector, RegExp>> = {
  to: secondChange("\\s+to\\s+"),
  into: secondChange("\\s+(?:in)?to\\s+"),
  with: secondChange("\\s+(?:with|by)\\s+"),
  "->": secondChange("\\s*(?:->|=>|\\u2192|\\u21D2)\\s*"),
};
function secondChange(connector: string): RegExp {
  return new RegExp(`(?:[,;&]|\\band\\b)\\s*(?:and\\s+)?(?:set\\s+|the\\s+)?(?:[\\w.-]+(?:\\s*:?=\\s*|\\s+to\\s+)|[^\\s,;]+(?:\\s+[^\\s,;]+){0,2}?${connector})\\S`, "i");
}
/** The same behind the place of the first: "... in a.txt and qux with quux". */
const CHANGE_BEHIND_RE = /^\s*(?:,\s*)?(?:and|&|,)\s+(?:also\s+)?(?:\S+\s+){0,4}?(?:with|by|to|into|->|=>|\u2192)\s+\S/i;
/** A place in words, at the end of a new text without quotes. */
const PLACE_IN_WORDS_RE =
  /\s(?:in|at|on|under|near|inside|within|from|to|below|above|before|after)\s+(?:the\s+|its\s+)?(?:(?:very|first|second|third|last|next|main|page|file|whole|entire)\s+){0,2}(?:titles?|headers?|headings?|headlines?|footers?|sections?|paragraphs?|sentences?|beginning|start|top|bottom|end|middle|body|comments?|functions?|methods?|class|tables?|columns?|rows?|chapters?|introduction|intro)$/i;
/** Remarks in brackets about how to change something, not part of the new text. */
const REMARK_RE = /\s*\((case[\s-]?(?:in)?sensitive(?:ly)?|(?:ignor(?:e|ing)|match(?:ing)?)\s+(?:the\s+)?case|whole\s+words?(?:\s+only)?|(?:only|except|if|when|not|but)\s[^()]*)\)$/i;
const SEVERAL_TEXTS = 'This names more than one text or file. Write one sentence for each. For example: Write "text" to a.txt. Write "other text" to b.txt.';
const SEVERAL_CHANGES = "This reads like more than one change. Write one step for each, or put the new text in quotes.";
/** "the first foo": a change is made to every match, so a chosen one can't be honoured. */
const ONE_OF_MANY_RE = /\b(?:first|second|third|fourth|last|next|final|\d+(?:st|nd|rd|th))\b/i;

/** Adds the words behind an edit to its result, or refuses the edit when they limit it. */
function withWordsBehind(result: ClauseEditResult, behind: string, refused: Refuse): ClauseEditResult {
  const words = behind.replace(/^[\s,;:.]+|[\s,;:.]+$/g, "");
  const { edit } = result;
  // "only on line 2": the line itself was understood.
  const isLimited = edit !== undefined && ("lineNumber" in edit || "lineRange" in edit || "lineSpans" in edit);
  if (!words || (isLimited && /^(?:(?:but|and)\s+)?(?:only|just)$/i.test(words))) return result;
  if (CONDITION_RE.test(words)) {
    const byLine = edit?.op === "replace_text" || edit?.op === "set_value";
    return refused(`I can't follow "${words.slice(0, 120)}". Leave it out${byLine ? `, or name the lines to change, such as "on lines 2-4"` : ""}.`, edit?.relativePath);
  }
  if (CHANGE_BEHIND_RE.test(behind)) return refused(`${SEVERAL_CHANGES} I could not place "${words.slice(0, 120)}".`, edit?.relativePath);
  return { ...result, leftOver: words };
}

/** One side of a change, from the offsets of the words that hold it. */
function operand(clause: string, rest: string, start: number, end: number, side: "old" | "new"): Operand {
  const spot = rest.slice(start, end);
  const runs = [...spot.matchAll(new RegExp(`${QUOTED}+`, "g"))];
  if (runs.length > 1) return { ok: false };
  const run = runs[0];
  if (run) {
    const inner = clause.slice(start + run.index + 1, start + run.index + run[0].length - 1);
    const behind = side === "new" ? spot.slice(run.index + run[0].length).replaceAll(TAKEN, " ") : "";
    return { ok: true, text: inner.replace(/\\(["'`])/g, "$1"), quoted: true, named: false, behind };
  }
  let text = "";
  for (let i = start; i < end; i += 1) text += rest[i] === TAKEN ? "\uE002" : (clause[i] ?? "");
  let behind = "";
  if (side === "new") {
    // The new text ends where the place begins: "with bar in a.txt please".
    const placeAt = text.search(/(?<=[^\s,\uE002][\s,]*)\uE002/);
    if (placeAt >= 0) {
      behind = text.slice(placeAt).replaceAll("\uE002", " ");
      text = text.slice(0, placeAt);
    }
    const after = AFTER_TEXT_RE.exec(text);
    if (after) {
      behind = `${after[0]} ${behind}`;
      text = text.slice(0, after.index);
    }
  }
  // What was taken out in the middle leaves a gap, not a joined word.
  text = text.replace(/[\s,]*\uE002+[\s,]*/g, " ").trim();
  const remark = side === "new" ? REMARK_RE.exec(text) : null;
  if (remark) {
    behind = `${remark[1] ?? ""} ${behind}`;
    text = text.slice(0, remark.index);
  }
  let named = false;
  if (side === "old") {
    text = text.replace(ALL_OF_RE, "");
    const plain = text.replace(DESCRIBING_RE, "");
    named = plain === text && /^the\s+\S/i.test(text);
    text = plain;
  } else {
    text = text.replace(IN_IT_RE, "").replace(/\s+(?:everywhere|throughout|instead|please)$/i, "");
    text = text.replace(/^(?:the\s+)?(?:text|word|words|value|number|string)\s+(?=\S)/i, "").replace(/(?<=[\w)\]%])[.;,!]+$/, "");
    if (/^(?:nothing|an?\s+empty\s+(?:string|text))$/i.test(text)) return { ok: true, text: "", quoted: true, named: false, behind };
  }
  text = text.trim();
  if (side === "new") {
    if (behind && /\s(?:only|just)$/i.test(text)) {
      return { ok: false, reason: `I can't tell whether "${text.split(/\s+/).pop() ?? ""}" belongs to the new text. If it does, put the new text in quotes: "${text}". If not, leave it out.` };
    }
    const place = PLACE_IN_WORDS_RE.exec(text)?.[0].trim();
    if (place) return { ok: false, reason: `I can find a place only by its line number, not "${place}". Name the line, such as "on line 2", or put the new text in quotes if this is part of it.` };
  }
  return text ? { ok: true, text, quoted: false, named, behind } : { ok: false };
}

const KEY_FILLERS = new Set([
  "only", "the", "a", "an", "one", "value", "setting", "line", "version", "field", "property", "parameter", "param", "key",
  "entry", "token", "text", "string", "number", "flag", "in", "of", "on", "inside", "within", "for", "from", "to", "its", "all",
]);

/** The setting named before "from 30 to 60". */
function contextKeyOf(words: string, find: string): string | undefined {
  const candidate = words
    .split(/\s+/)
    .map((t) => t.replace(/^["'`(]+|["'`),;:]+$/g, ""))
    .filter((t) => t.length >= 2 && !KEY_FILLERS.has(t.toLowerCase()) && !t.includes("="))
    .pop();
  return candidate && /^[\w.:-]+$/.test(candidate) && !find.includes(candidate) ? candidate : undefined;
}

/** "the value of port", "the port setting" and "port value" are all port; "" when only "the value" is said. */
function settingWords(text: string): string {
  return text
    .replace(/^(?:only|just)\s+/i, "")
    .replace(/^the\s+/i, "")
    .replace(/^(?:value|setting|key|option|variable|field|property|parameter)s?(?:\s+(?:of|for|called|named)\s+(?:the\s+)?|\s+(?=\S)|$)/i, "")
    .replace(/\s+(?:value|setting|key|option|variable|field|property|parameter|entry)$/i, "")
    .trim();
}

const EXAMPLE = 'For example: Replace "old text" with "new text" on line 2 of notes.txt.';

export function parseSurgicalEditFromClause(
  clause: string,
  goalSnippet: string,
  workspaceRoot: string | undefined,
  lastMentionedFiles: readonly string[],
): ClauseEditResult | null {
  const masked = maskQuotedText(clause);
  const mentions = fileMentions(clause, masked);
  const pronounFile = PRONOUN_FILE_REF_RE.test(masked) ? lastMentionedFiles[0] : undefined;
  const instruction = clause.slice(0, 200);
  const refused = (reason: string, targetPath?: string): ClauseEditResult => ({
    editIntentOnly: { ...(targetPath ? { targetPath } : {}), instruction, reason },
  });

  const firsts = {
    edit: Math.min(firstOf(EDIT_VERBS, masked), firstOf(REPLACE_VERBS, masked)),
    add: firstOf(ADD_VERBS, masked),
    write: firstOf(WRITE_VERBS, masked),
    extract: firstOf(EXTRACT_VERBS, masked),
    takeOut: firstOf(TAKE_OUT_VERBS, masked),
  };
  const first = Math.min(...Object.values(firsts));
  if (first === Infinity) return null;

  const anyFile = mentions[0]?.path ?? pronounFile;
  if (firsts.takeOut === first) {
    const line = readLineScope(masked);
    if (!anyFile && line.spans.length === 0 && !line.problem) return null;
    return refused(
      `I can't delete, move or sort lines or files in a mission. I can replace text, set a value, replace one line, or add a line at the end. To take text out, write: Replace "text" with "" in ${anyFile ?? "notes.txt"}.`,
      anyFile,
    );
  }
  if (firsts.extract === first) return readReport(clause, masked, mentions, workspaceRoot, pronounFile, refused);
  if (firsts.add === first) return readAddition(clause, masked, mentions, pronounFile, refused);
  // "make" is both: "make a report" writes, "make line 2 say x" edits.
  const makes = firsts.write === first && firsts.edit === first;
  if (firsts.write === first && !(makes && !/\b(?:report|summary|notes?|file|document|list)\b/i.test(masked))) {
    return readWrite(clause, masked, mentions, workspaceRoot, pronounFile, refused);
  }
  return readChange(clause, masked, mentions, pronounFile, refused);
}

type Refuse = (reason: string, targetPath?: string) => ClauseEditResult;

function readChange(
  clause: string,
  masked: string,
  mentions: readonly FileMention[],
  pronounFile: string | undefined,
  refused: Refuse,
): ClauseEditResult {
  const placed = targetFiles(mentions, masked, /^(?:in|into|inside|within|of|at|on)$/);
  const unquoted = mentions.filter((m) => !m.quoted);
  const targets = placed.length > 0 ? placed : (unquoted.length > 0 ? unquoted : mentions).slice(0, 1);
  const files = [...new Set(targets.map((t) => t.path))];
  if (files.length === 0 && pronounFile) files.push(pronounFile);

  if (/\brenam(?:e|ing)\b/i.test(masked) && placed.length === 0) {
    return refused(`I can't rename files in a mission. To change text, write: Replace "old text" with "new text" in ${files[0] ?? "notes.txt"}.`, files[0]);
  }
  const scope = readLineScope(masked);
  if (scope.problem) {
    return refused(`${scope.problem} Write the line number, such as "on line 2" or "on lines 2-4", or leave the line out to change the whole file.`, files[0]);
  }
  let rest = take(scope.rest, targets.map((t) => [t.locatorStart, t.end] as const));
  const apart =
    (files.length > 1 && namedApart(targets.map((t) => [t.locatorStart, t.end] as const), rest, true)) ||
    (scope.places.length > 1 && namedApart(scope.places, rest, false));
  if (apart) return refused(`${SEVERAL_CHANGES} For example: Replace "old text" with "new text" on line 2 of ${files[0] ?? "notes.txt"}. Set port to 9000 in ${files[1] ?? files[0] ?? "config.ini"}.`, files[0]);
  // "in the server section": part of the setting's name.
  const section = /\b(?:in|under|of|within|inside)\s+(?:the\s+)?(?:\[([\w .-]+)\]|([\w.-]+))\s+(?:section|block|group)\b/i.exec(rest);
  if (section) rest = take(rest, [[section.index, section.index + section[0].length]]);
  const sectionName = section?.[1] ?? section?.[2];

  const spec = readChangeWords(clause, rest, scope.spans, sectionName, files[0]);
  if ("reason" in spec) {
    // "Update notes.txt with the text "hello"" gives the whole file a new text.
    const content = /\bupdat(?:e|ing)\b/i.test(masked) && scope.spans.length === 0 ? explicitContent(clause, masked, mentions) : undefined;
    const [file] = files;
    if (content !== undefined && !content.apart && file !== undefined && files.length === 1 && !BINARY_NON_TEXT_EXT_RE.test(file)) {
      const edit: SurgicalFileEdit = { op: "write", relativePath: file, content: content.text };
      return { edit, edits: [edit] };
    }
    return refused(spec.reason, file);
  }
  if (files.length === 0) return refused(`${unreadableName(masked) ?? "I need to know which file to change."} ${EXAMPLE}`);
  const binary = files.find((f) => BINARY_NON_TEXT_EXT_RE.test(f));
  if (binary) return refused(`"${binary}" is not a text file, so I can't edit it.`, binary);
  if (files.length > 1 && scope.spans.length > 0) {
    return refused(`You name ${describeSpans(scope.spans)} and more than one file. Write one step for each file.`, files[0]);
  }
  const edits = files.map((relativePath) => spec.edit(relativePath));
  return withWordsBehind({ edit: edits[0], edits }, spec.behind, refused);
}

/** Why a file name in a clause could not be read. */
function unreadableName(masked: string): string | null {
  const name = new RegExp(`(?:^|\\s)((?:\\S+\\s+)?\\S*[)\\]*?][^\\s)\\]]*\\.(?:${FILE_EXT_PATTERN}))(?=$|[\\s,;:!?.])`, "i").exec(masked)?.[1];
  if (!name) return null;
  return /[*?]/.test(name)
    ? `I can only change files you name one by one, not "${name.split(/\s+/).pop() ?? name}".`
    : `Put file names with spaces or brackets in quotes, such as "${name}".`;
}

type ChangeWords = { readonly edit: (relativePath: string) => SurgicalFileEdit; readonly behind: string } | { readonly reason: string };

/** The scope fields for a set of lines: a single line and a single range keep their own fields. */
function scopeFields(spans: readonly LineSpan[]): EditLines {
  const only = spans.length === 1 ? spans[0] : undefined;
  if (only) return only[0] === only[1] ? { lineNumber: only[0] } : { lineRange: only };
  return spans.length > 1 ? { lineSpans: spans } : {};
}

function readChangeWords(clause: string, rest: string, spans: readonly LineSpan[], section: string | undefined, file: string | undefined): ChangeWords {
  const at = (m: RegExpExecArray, group: number): readonly [number, number] => {
    const text = m[group] ?? "";
    const start = m.index + m[0].lastIndexOf(text);
    return [start, start + text.length];
  };
  const lines = scopeFields(spans);
  const example = file ? EXAMPLE.replace("notes.txt", file) : EXAMPLE;
  const settingsFile = file ?? "app.ini";
  const severalChanges = {
    reason: `${SEVERAL_CHANGES} For example: Set port to 9000 in ${settingsFile}. Set host to example.com in ${settingsFile}.`,
  } as const;
  const oneOfMany = {
    reason: `I change every match, not a chosen one. To change one of them, name its line. ${example}`,
  } as const;
  const unclear = { reason: `I could not tell which text to change into what. ${example}` } as const;
  const unread = (...sides: readonly Operand[]): { readonly reason: string } => {
    const why = sides.find((o) => !o.ok && o.reason !== undefined);
    return why && !why.ok && why.reason !== undefined ? { reason: why.reason } : unclear;
  };
  const hasSecond = (next: Operand, connector: Connector): boolean => next.ok && !next.quoted && SECOND_CHANGE_RES[connector].test(next.text);

  // "Change line 2 to x": the whole line gets a new text.
  const wholeLine = new RegExp(
    `\\b(?:${EDIT_VERBS}|${REPLACE_VERBS}|overwrite|rewrite)\\s+(?:only\\s+|just\\s+)?(?:${TAKEN}|\\s|,)*${TAKEN}\\s*(?:to\\s+(?:say|read|be)\\b|so\\s+that\\s+it\\s+(?:says|reads)\\b|to\\b|with\\b|by\\b|say\\b|read\\b|as\\b|=|:)\\s*(.*\\S)\\s*$`,
    "i",
  ).exec(rest);
  if (wholeLine && spans.length > 0) {
    const next = operand(clause, rest, ...at(wholeLine, 1), "new");
    if (!next.ok) return unread(next);
    if (hasSecond(next, "to")) return severalChanges;
    const [span] = spans;
    if (spans.length !== 1 || !span || span[0] !== span[1]) {
      return { reason: `I can give one line a new text at a time, not ${describeSpans(spans)}. Write one step for each line.` };
    }
    const [lineNumber] = span;
    return { behind: next.behind, edit: (relativePath) => ({ op: "replace_line", relativePath, lineNumber, content: next.text }) };
  }

  // "(MODE=staging -> MODE=verified)", ": a -> b", "replace a -> b"
  const arrow =
    /\(\s*([^()\n]+?)\s*(?:->|=>|\u2192|\u21D2)\s*([^()\n]+?)\s*\)/.exec(rest) ??
    /:\s*([^\n]+?)\s*(?:->|\u2192|\u21D2)\s*([^\n]+?)\s*$/.exec(rest) ??
    new RegExp(`\\b(?:${EDIT_VERBS}|${REPLACE_VERBS})\\s+([^\\n]+?)\\s*(?:->|\\u2192|\\u21D2)\\s*([^\\n]+?)\\s*$`, "i").exec(rest);
  if (arrow) {
    const from = m2(arrow, 1);
    const old = operand(clause, rest, ...from, "old");
    const next = operand(clause, rest, ...at(arrow, 2), "new");
    if (!old.ok || !next.ok) return unread(old, next);
    if (hasSecond(next, "->")) return severalChanges;
    return { behind: next.behind, edit: (relativePath) => ({ op: "replace_text", relativePath, find: old.text, replace: next.text, ...lines }) };
  }

  // "Change timeout from 30 to 60"
  const fromTo = /\bfrom\s+([^\n]+?)\s+to\s+([^\n]*\S)\s*$/i.exec(rest);
  if (fromTo) {
    const old = operand(clause, rest, ...m2(fromTo, 1), "old");
    const next = operand(clause, rest, ...at(fromTo, 2), "new");
    if (!old.ok || !next.ok || !old.text) return unread(old, next);
    if (hasSecond(next, "to")) return severalChanges;
    const verb = new RegExp(`\\b(?:${EDIT_VERBS}|${REPLACE_VERBS})\\b`, "i").exec(rest);
    const before = verb ? rest.slice(verb.index + verb[0].length, fromTo.index).replaceAll(TAKEN, " ") : "";
    let words = "";
    for (let i = 0, base = (verb?.index ?? 0) + (verb?.[0].length ?? 0); i < before.length; i += 1) {
      words += before[i] === QUOTED ? (clause[base + i] ?? "") : before[i];
    }
    const contextKey = contextKeyOf(words, old.text);
    // A pair such as "port=8080" says by itself where it stands.
    const pair = old.text.includes("=");
    return {
      behind: next.behind,
      edit: (relativePath) => ({
        op: "replace_text",
        relativePath,
        find: old.text,
        replace: next.text,
        ...(contextKey ? { contextKey } : {}),
        ...(pair || old.quoted ? {} : { whole: true }),
        ...lines,
      }),
    };
  }

  // "Replace x with y"
  const swap = new RegExp(`\\b(?:${REPLACE_VERBS})\\s+([^\\n]+?)\\s+(?:with|by|for)\\s+([^\\n]*\\S)\\s*$`, "i").exec(rest);
  if (swap) {
    const old = operand(clause, rest, ...m2(swap, 1), "old");
    if (choosesOne(swap[1] ?? "", old)) return oneOfMany;
    const next = operand(clause, rest, ...at(swap, 2), "new");
    if (!old.ok || !next.ok || !old.text) return unread(old, next);
    if (hasSecond(next, "with") || (!old.quoted && SECOND_CHANGE_RES.with.test(old.text))) return severalChanges;
    return { behind: next.behind, edit: (relativePath) => ({ op: "replace_text", relativePath, find: old.text, replace: next.text, ...lines }) };
  }

  // "Set port to 9000", "set PORT=9000", "change foo to bar"
  const change = new RegExp(`\\b(${EDIT_VERBS})\\s+([^\\n]+?)\\s+(?:to(?:\\s+(?:be|say|read)\\b)?|into|as)\\s+([^\\n]*\\S)\\s*$`, "i").exec(rest);
  const assign = /\b(?:set|setting|change|update|make)\s+([^\s=]+)\s*(?:=(?!=)|:=)\s*([^\n]*\S)\s*$/i.exec(rest);
  const verb = (change?.[1] ?? "set").toLowerCase();
  const pairs = change !== null && operandText(change, 2).includes("=");
  if (change || assign) {
    const m = change && (!assign || pairs || change.index <= assign.index) ? change : assign;
    if (!m) return unclear;
    const [oldGroup, newGroup] = m === change ? [2, 3] : [1, 2];
    const old = operand(clause, rest, ...m2(m, oldGroup), "old");
    if (choosesOne(m[oldGroup] ?? "", old)) return oneOfMany;
    const next = operand(clause, rest, ...at(m, newGroup), "new");
    if (!old.ok || !next.ok || !old.text) return unread(old, next);
    if (hasSecond(next, "into")) return severalChanges;
    if (m === change && old.text.includes("=")) {
      return { behind: next.behind, edit: (relativePath) => ({ op: "replace_text", relativePath, find: old.text, replace: next.text, ...lines }) };
    }
    const said = old.quoted ? old.text : settingWords(old.text);
    const isName = m === assign || /^sett?/.test(verb) || old.named || section !== undefined || (!old.quoted && said !== old.text);
    if (isName) {
      if (!said && spans.length === 0) return { reason: `Say which setting to change, or on which line it is. For example: Set port to 9000 in ${settingsFile}.` };
      const key = [section, said].filter(Boolean).join(" ");
      return { behind: next.behind, edit: (relativePath) => ({ op: "set_value", relativePath, ...(said ? { key } : {}), value: next.text, ...lines }) };
    }
    return {
      behind: next.behind,
      edit: (relativePath) => ({ op: "replace_text", relativePath, find: old.text, replace: next.text, ...(/^renam/.test(verb) ? {} : { orSetting: true }), ...lines }),
    };
  }
  return unclear;

  /** `Replace the first "foo"`, "change the last occurrence of foo". */
  function choosesOne(words: string, old: Operand): boolean {
    const around = words.replaceAll(QUOTED, "");
    return ONE_OF_MANY_RE.test(around) && ((old.ok && old.quoted) || /\b(?:occurrences?|instances?|match(?:es)?|mentions?)\b/i.test(around));
  }
  function operandText(m: RegExpExecArray, group: number): string {
    return (m[group] ?? "").replaceAll(QUOTED, "");
  }
  /** Offsets of a group that starts right behind the words before it. */
  function m2(m: RegExpExecArray, group: number): readonly [number, number] {
    const text = m[group] ?? "";
    const start = m.index + m[0].indexOf(text, /^\W/.test(m[0]) ? 1 : (/^\w+/.exec(m[0])?.[0].length ?? 0));
    return [start, start + text.length];
  }
}

function readAddition(
  clause: string,
  masked: string,
  mentions: readonly FileMention[],
  pronounFile: string | undefined,
  refused: Refuse,
): ClauseEditResult | null {
  const named = targetFiles(mentions, masked, /^(?:to|into|onto)$/);
  // "Add x to the end of a.txt" adds to a.txt; "add the text of a.txt to b.txt" reads it.
  const targets = named.length > 0 ? named : targetFiles(mentions, masked, /^(?:in|inside|within|of|at|on)$/);
  const files = [...new Set(targets.map((t) => t.path))];
  if (files.length === 0 && pronounFile) files.push(pronounFile);
  const target = files[0] ?? mentions[0]?.path;
  if (!target) return null;
  let rest = take(masked, targets.map((t) => [t.locatorStart, t.end] as const));
  const place = /\b(?:(?:at|to)\s+(?:the\s+)?(?:very\s+)?(?:end|bottom)(?:\s+of(?=\s|$|\uE001))?|as\s+(?:the\s+|a\s+)?(?:new\s+)?(?:last|final)\s+line|(?:on|in|as)\s+(?:a|its)\s+(?:own|new|separate)\s+line)\b/i.exec(rest);
  if (place) rest = take(rest, [[place.index, place.index + place[0].length]]);
  const scope = readLineScope(rest);
  const inside = /\b(?:before|after|between|above|below|under|(?:top|start|beginning|front|middle)\b)/i.test(rest);
  if (scope.spans.length > 0 || scope.problem || inside || (/\binsert/i.test(rest) && !place)) {
    return refused(`I can add a line at the end of "${target}", not in between. Write: Append "text" to ${target}. Or give a line a new text: Change line 2 of ${target} to "text".`, target);
  }
  const verb = new RegExp(`\\b(?:${ADD_VERBS})\\b`, "i").exec(rest);
  const start = (verb?.index ?? 0) + (verb?.[0].length ?? 0);
  const runs = [...rest.slice(start).matchAll(new RegExp(`${QUOTED}+`, "g"))];
  let content = "";
  let behind: string;
  if (runs[0]) {
    const said = quotedList(clause, `${" ".repeat(start)}${rest.slice(start)}`, start + runs[0].index);
    if (said.apart || namedApart(targets.map((t) => [t.locatorStart, t.end] as const), rest, true)) return refused(SEVERAL_TEXTS, target);
    behind = rest.slice(said.end).replaceAll(TAKEN, " ");
    content = said.text;
  } else {
    const source = mentions.find((m) => !files.includes(m.path) && /^(?:from|of|in)$/.test(m.locator));
    if (source) {
      return refused(`I can add text you give me to a file, not what is in "${source.path}". To put that into a file of its own, write: Extract last error from ${source.path} into report.md.`, target);
    }
    const colon = /:\s+([^\n]+)$/.exec(rest);
    // "Append END to a.txt please": the text ends where the place begins.
    const placeAt = colon ? -1 : rest.slice(start).search(new RegExp(`(?<=[^\\s,${TAKEN}][\\s,]*)${TAKEN}`));
    const stop = placeAt < 0 ? rest.length : start + placeAt;
    behind = rest.slice(stop).replaceAll(TAKEN, " ");
    const words = colon ? [colon.index + 1, rest.length] as const : [start, stop] as const;
    const raw = [...rest.slice(words[0], words[1])].map((ch, i) => (ch === TAKEN ? " " : (clause[words[0] + i] ?? ""))).join("").trim();
    const said = colon ? raw : raw.replace(/^(?:(?:a|an|one|the|another|new|this|following|single)\s+)*(?:(?:line|text|entry|row|sentence|words?)\b\s*)?(?:(?:saying|containing|with(?:\s+the\s+text)?|that\s+says|reading)\s+)?/i, "");
    const literal = colon !== null || /^append/i.test(verb?.[0] ?? "") || /\bline\b/i.test(rest) || /^[\w.-]+\s*=\s*\S+$/.test(said);
    if (literal) content = said.trim();
  }
  if (!content.trim()) return refused(`Say what to add, in quotes. For example: Append "text" to ${target}.`, target);
  const binary = files.find((f) => BINARY_NON_TEXT_EXT_RE.test(f));
  if (binary) return refused(`"${binary}" is not a text file, so I can't add to it.`, binary);
  const edits = (files.length > 0 ? files : [target]).map((relativePath): SurgicalFileEdit => ({ op: "append", relativePath, content }));
  return withWordsBehind({ edit: edits[0], edits }, behind, refused);
}

const unescaped = (text: string): string => text.replace(/\\(["'`])/g, "$1");

/**
 * The quoted text at `start` with those listed right behind it: "one", "two" and "three" are three
 * lines. `apart` is set when `masked` holds more quoted text than that.
 */
function quotedList(clause: string, masked: string, start: number): { readonly text: string; readonly end: number; readonly apart: boolean } {
  const texts: string[] = [];
  let end = start;
  let apart = false;
  for (const run of masked.matchAll(new RegExp(`${QUOTED}+`, "g"))) {
    const isListed = run.index === start || (texts.length > 0 && !apart && /^\s*(?:,\s*(?:and\s+)?|and\s+|&\s*)(?:also\s+)?$/i.test(masked.slice(end, run.index)));
    if (!isListed) {
      apart = true;
      continue;
    }
    texts.push(unescaped(clause.slice(run.index + 1, run.index + run[0].length - 1)));
    end = run.index + run[0].length;
  }
  return { text: texts.join("\n"), end, apart };
}

const EXPLICIT_CONTENT_RE = new RegExp(
  `\\b(?:with|containing|saying|that\\s+(?:says|reads|contains)|reading|including)\\s+(?:only\\s+|just\\s+)?(?:the\\s+)?(?:(?:content|contents|text|words?|line|sentence|message)s?\\s*:?\\s*)?(${QUOTED}+)`,
  "i",
);
const EXPLICIT_WORDS_RE = /\b(?:with\s+(?:the\s+)?(?:content|contents|text|words|line|sentence|message)|containing\s+the\s+(?:text|words|line|sentence)|saying|that\s+(?:says|reads))\s*:?\s+(\S[^\n]*)$/i;
const TEXT_REPORT_RE = /\.(?:md|txt|log)$/i;
const DEFAULT_REPORT = "mission-report.md";

interface ExplicitContent {
  readonly text: string;
  /** Set when the step holds other quoted text that belongs to no list with this one. */
  readonly apart: boolean;
}

/** The literal text a step gives for a file, in quotes or behind "with the text". */
function explicitContent(clause: string, masked: string, mentions: readonly FileMention[]): ExplicitContent | undefined {
  let rest = masked;
  // A quoted file name is a file, not content.
  for (const m of mentions) if (m.quoted) rest = take(rest, [[m.start, m.end]]);
  const quotedText = EXPLICIT_CONTENT_RE.exec(rest);
  if (quotedText?.[1]) {
    const end = quotedText.index + quotedText[0].length;
    // Create report.md with "max tokens" from a.json: the quotes hold a name to look up.
    if (mentions.some((m) => m.locator === "from" && m.start > end)) return undefined;
    return quotedList(clause, rest, end - quotedText[1].length);
  }
  const direct = new RegExp(`\\b(?:write|writing|put|save|saving|record|output|store)\\s+(?:the\\s+)?(?:(?:text|words?|line|sentence)\\s+)?(${QUOTED}+)`, "i").exec(rest);
  if (direct?.[1]) return quotedList(clause, rest, direct.index + direct[0].length - direct[1].length);
  const words = EXPLICIT_WORDS_RE.exec(rest);
  if (words?.[1] && !words[1].includes(QUOTED) && !/\s(?:from|of)\s+\S+\.\w/i.test(words[1])) {
    return { text: clause.slice(words.index + words[0].length - words[1].length, words.index + words[0].length).trim(), apart: false };
  }
  return undefined;
}

function readWrite(
  clause: string,
  masked: string,
  mentions: readonly FileMention[],
  workspaceRoot: string | undefined,
  pronounFile: string | undefined,
  refused: Refuse,
): ClauseEditResult | null {
  const content = explicitContent(clause, masked, mentions);
  const isDocument = /\bdocument(?:ing)?\b/i.test(masked) && !/\b(?:write|create|save|generate|produce|output|export)\b/i.test(masked);
  if (content !== undefined) {
    const dest = destination(mentions, masked);
    const target = dest?.path ?? (/\b(?:report|summary|notes?|changelog)\b/i.test(masked) ? DEFAULT_REPORT : pronounFile);
    if (!target) return refused(`I need to know which file to write. For example: Write "text" to notes.txt.`);
    const targets = dest ? listedFrom(dest, mentions, masked) : [];
    const files = targets.length > 0 ? [...new Set(targets.map((t) => t.path))] : [target];
    const others = mentions.filter((m) => !files.includes(m.path));
    if (content.apart || others.some((m) => /^(?:to|into|onto|as|in)$/.test(m.locator))) return refused(SEVERAL_TEXTS, target);
    const binary = files.find((f) => BINARY_NON_TEXT_EXT_RE.test(f));
    if (binary) return refused(`"${binary}" is not a text file, so I can't write it.`, binary);
    const source = sourceFile(mentions, dest);
    const edits = files.map((relativePath): SurgicalFileEdit => ({ op: "write", relativePath, content: content.text }));
    // Words behind both the text and the file name belong to neither.
    const last = Math.max(masked.lastIndexOf(QUOTED), ...mentions.map((m) => m.end - 1)) + 1;
    const behind = masked.includes(QUOTED) ? masked.slice(last) : "";
    return withWordsBehind({ ...(source ? { readSourceFirst: source.path } : {}), edit: edits[0], edits }, behind, refused);
  }
  if (isDocument && !mentions.some((m) => /^(?:to|into|as|in)$/.test(m.locator))) {
    return refused(`I can't write documentation by myself in a mission. Say the text to write, or which file to report on.`, mentions[0]?.path ?? pronounFile);
  }
  return readReport(clause, masked, mentions, workspaceRoot, pronounFile, refused);
}

/** Where a report or text goes: "to report.md", or "create report.md with ...". */
function destination(mentions: readonly FileMention[], masked: string): FileMention | undefined {
  const verbObject = new RegExp(`\\b(?:${WRITE_VERBS})\\s+(?:(?:a|an|the|me|us|new|short|brief)\\s+)*(?:(?:report|summary|text|file|document|notes?|changelog|manifest|log)\\s+)?(?:(?:file\\s+)?(?:named|called)\\s+)?$`, "i");
  return (
    mentions.find((m) => /^(?:to|into|onto|as)$/.test(m.locator)) ??
    mentions.find((m) => verbObject.test(masked.slice(0, m.start))) ??
    mentions.find((m) => m.locator === "in" && mentions.some((o) => o !== m && /^(?:from|of|about|for)$/.test(o.locator)))
  );
}

/** A file and those listed right behind it: "to c.txt and d.txt". */
function listedFrom(first: FileMention, mentions: readonly FileMention[], masked: string): FileMention[] {
  const out = [first];
  for (const mention of mentions) {
    const before = out[out.length - 1];
    if (before && mention.start > before.end && /^\s*(?:,\s*(?:and\s+)?|and\s+|&\s*)(?:also\s+)?(?:(?:to|into|in)\s+)?(?:the\s+file\s+)?$/i.test(masked.slice(before.end, mention.start))) out.push(mention);
  }
  return out;
}

function sourceFile(mentions: readonly FileMention[], dest: FileMention | undefined): FileMention | undefined {
  const others = mentions.filter((m) => m !== dest && m.path.toLowerCase() !== dest?.path.toLowerCase());
  const first = others.find((m) => m.locator === "from") ?? others.find((m) => /^(?:of|about|for|in|on|inside|within)$/.test(m.locator));
  // "The first error from a.log and the last error from a.log": what is wanted ends at the last.
  return first && others.filter((m) => m.path === first.path && m.locator === first.locator).pop();
}

/** The words that say what a report should hold: what stands before "from FILE", past the verb and the destination. */
function wantedWords(clause: string, masked: string, dest: FileMention | undefined, source: FileMention | undefined, mentions: readonly FileMention[]): ReturnType<typeof readReportWish> {
  const placed = mentions.filter((m) => m === dest || (m !== source && m.path === source?.path));
  const end = source ? source.locatorStart : masked.length;
  const lead = new RegExp(`\\b(?:containing|contains|including|includes|with|listing|showing|holding|having)\\s+|\\b(?:${WRITE_VERBS}|${EXTRACT_VERBS})\\s+`, "gi");
  let start = 0;
  const from = dest && dest.start < end ? dest.end : 0;
  for (const m of masked.slice(0, end).matchAll(lead)) {
    const isWith = /^(?:con|inc|with|list|show|hold|hav)/i.test(m[0]);
    if (m.index >= from && (start < from || start === 0 || isWith)) start = m.index + m[0].length;
  }
  if (start < from) start = from;
  // "from package.json with the version": the words may also stand behind the source.
  const behind = source ? /^\s*,?\s*(?:with|containing|including|listing|showing)\s+(.+)$/i.exec(masked.slice(source.end)) : null;
  const [a, b] = behind && source ? [source.end + behind[0].length - (behind[1] ?? "").length, masked.length] : [start, end];
  let text = "";
  let mask = "";
  for (let i = a; i < b; i += 1) {
    const taken = placed.some((m) => i >= m.locatorStart && i < m.end);
    text += taken ? " " : (clause[i] ?? "");
    mask += taken ? " " : (masked[i] ?? "");
  }
  const cutAt = /\s(?:while|without|preserving|keeping|leaving|but)\b/i.exec(mask)?.index ?? mask.length;
  return readReportWish(text.slice(0, cutAt).replace(/(?<![\s,.;:])[\s,.;:]+$/, ""), mask.slice(0, cutAt).replace(/(?<![\s,.;:])[\s,.;:]+$/, ""));
}

function readReport(
  clause: string,
  masked: string,
  mentions: readonly FileMention[],
  workspaceRoot: string | undefined,
  pronounFile: string | undefined,
  refused: Refuse,
): ClauseEditResult | null {
  const extracts = new RegExp(`\\b(?:${EXTRACT_VERBS})\\b`, "i").test(masked) && !new RegExp(`\\b(?:${WRITE_VERBS})\\b`, "i").test(masked);
  const dest = destination(mentions, masked);
  const source = sourceFile(mentions, dest);
  const aboutReport = /\b(?:report|summary|summari[sz]e|notes?|changelog|document|analysis|diagnosis|log)\b/i.test(masked);
  if (extracts && !dest) {
    // "List them in todo.md" names where to, not where from.
    const into = /\b(?:it|them|that|this|those|these)\s+(?:all\s+)?$/i.test(masked.slice(0, mentions[0]?.locatorStart ?? 0)) ? mentions[0]?.path : undefined;
    return into ? refused(`I need to know which file to read from. For example: Extract errors from build.log into ${into}.`, into) : null;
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
  const isReport = GENERATED_REPORT_NAME_RE.test(target);
  if (!source && !isReport) {
    const exists = workspaceRoot !== undefined && existsSync(join(workspaceRoot, target));
    return {
      unspecifiedUpdate: true,
      ...refused(`Say what to write into "${target}", in quotes${exists ? ", or which text in it to change into what" : ""}. For example: Write "text" to ${target}.`, target),
    };
  }
  if (!TEXT_REPORT_RE.test(target)) {
    return refused(`I can write what I read into a .md or .txt file, not into "${target}".`, target);
  }
  if (!isReport && workspaceRoot && existsSync(join(workspaceRoot, target))) {
    return {
      unspecifiedUpdate: true,
      ...refused(`"${target}" already exists, and a report would replace all of it. Name a new file, or a report file such as report.md.`, target),
    };
  }
  const wish = source ? wantedWords(clause, masked, dest, source, mentions) : {};
  if ((wish.extractKeys?.length ?? 0) > MAX_REPORT_KEYS) {
    return refused(`That is more than ${MAX_REPORT_KEYS} things for one report. Ask for fewer, or for a summary of the whole file.`, target);
  }
  const edit: SurgicalFileEdit = {
    op: "extract_report",
    relativePath: target,
    ...(source ? { sourcePath: source.path } : {}),
    ...wish,
    instruction: clause.slice(0, 400),
  };
  const behind = masked.slice(Math.max(source?.end ?? 0, dest?.end ?? 0));
  const isUsed = /^\s*,?\s*(?:with|containing|including|listing|showing)\s/i.test(behind);
  return withWordsBehind({ ...(source ? { readSourceFirst: source.path } : {}), edit, edits: [edit] }, isUsed || !(source ?? dest) ? "" : behind, refused);
}

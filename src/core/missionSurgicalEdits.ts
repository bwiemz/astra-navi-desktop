import { parseEnv } from "node:util";
import { readCodeValues, type NewValue } from "./codeSettings.ts";
import { lineEnding, lineNumberAt, lineStartOffsets, splitRawLines, stripEol } from "./editableText.ts";
import type { EditLines } from "./missionEditScope.ts";
import { describeSpans, mergeSpans, spansInclude, type LineSpan } from "./missionLineRefs.ts";
import { escapeRegExp } from "./missionPaths.ts";
import {
  findSettings,
  isIndex,
  isMarkdown,
  plainKey,
  readSettings,
  settingName,
  settingsFormat,
  writeSettingValue,
  type Setting,
} from "./settingsText.ts";

/**
 * Byte-exact application of a single edit (`src/core/missionSurgicalEdits.ts`).
 *
 * Every line the edit does not name keeps its bytes, line ending included. An edit that cannot be
 * done exactly as written is refused with the reason; it never lands on another line instead.
 */

export { computeSurgicalDiffSummary, type SurgicalDiffSummary } from "./missionDiff.ts";
export { parseSurgicalEditFromClause, type ClauseEditResult } from "./missionEditClauses.ts";
export { extractValuesFromSourceText, isPlaceholderReportContent, type ExtractReportResult } from "./missionReports.ts";

export type ReportLineKind = "lines" | "errors" | "warnings" | "failures" | "todos";

/** Which lines of a source go into a report, when no key was asked for. */
export interface ReportLineSelection {
  readonly kinds: readonly ReportLineKind[];
  readonly end?: "first" | "last";
  readonly count?: number;
  readonly spans?: readonly LineSpan[];
}

export type SurgicalFileEdit =
  | {
      readonly op: "write";
      readonly relativePath: string;
      readonly content: string;
      readonly keepLines?: readonly LineSpan[];
    }
  | ({
      readonly op: "replace_text";
      readonly relativePath: string;
      readonly find: string;
      readonly replace: string;
      readonly contextKey?: string;
      /** Only the first match, not every one. */
      readonly first?: boolean;
      /** `find` is a whole value: "from 30 to 60" leaves 300 alone. */
      readonly whole?: boolean;
      /** `find` may be the name of a setting, whose value is then replaced: "change timeout to 60". */
      readonly orSetting?: boolean;
      /** What the goal says beside the step. It may mean one of several matches, so then he is asked. */
      readonly asksWhich?: string;
      /** The new text stood in quotes, so it may be a text where a number was. */
      readonly quoted?: boolean;
    } & EditLines)
  | ({
      readonly op: "set_value";
      readonly relativePath: string;
      /** Absent for "the value on line 2". */
      readonly key?: string;
    } & NewValue & EditLines)
  | {
      readonly op: "replace_line";
      readonly relativePath: string;
      readonly lineNumber: number;
      readonly content: string;
      readonly expectedOld?: string;
      readonly keepLines?: readonly LineSpan[];
    }
  | {
      readonly op: "append";
      readonly relativePath: string;
      readonly content: string;
    }
  | {
      readonly op: "extract_report";
      readonly relativePath: string;
      readonly sourcePath?: string;
      readonly extractKeys?: readonly string[];
      readonly extractPattern?: string;
      /** Several: "the first warning and the last error". */
      readonly select?: ReportLineSelection | readonly ReportLineSelection[];
      readonly instruction: string;
      readonly keepLines?: readonly LineSpan[];
    };

export type AppliedEdit =
  | { readonly ok: true; readonly nextContent: string; readonly changed: boolean; readonly notes?: readonly string[] }
  | { readonly ok: false; readonly error: string };

/** The lines an edit is limited to; none for the whole file. */
export function editLineSpans(edit: SurgicalFileEdit): readonly LineSpan[] {
  if (edit.op === "replace_line") return [[edit.lineNumber, edit.lineNumber]];
  if (edit.op !== "replace_text" && edit.op !== "set_value") return [];
  if (edit.lineSpans && edit.lineSpans.length > 0) return mergeSpans(edit.lineSpans);
  if (edit.lineRange) return [edit.lineRange];
  return edit.lineNumber !== undefined ? [[edit.lineNumber, edit.lineNumber]] : [];
}

const startsWithNumber = (text: string): boolean => /^[+-]?\d/.test(text);
const endedWith = (text: string, eol: string): string => (/[\r\n]$/.test(text) ? text : `${text}${eol}`);
const quoted = (text: string): string => `"${text.length > 80 ? `${text.slice(0, 80)}...` : text}"`;

const WORD = "[\\p{L}\\p{N}_]";

/**
 * Matches a whole value. A number may carry a unit or a ".0" ("12" in "12px", "600" in "600.0f"),
 * but is never part of a longer number, and a word is never part of a longer word.
 */
function wholeValue(find: string): RegExp {
  const startsNumber = startsWithNumber(find);
  const before = startsNumber ? "(?<!\\d|\\.|[A-Za-z_](?<!\\bv))(?<!(?:^|[^\\w])-)" : /^[\p{L}\p{N}_]/u.test(find) ? `(?<!${WORD})` : "";
  const after = /^[+-]?\d+(?:\.\d+)?$/.test(find)
    ? "(?!\\d)(?!\\.(?!0+(?![\\d.]))\\d)"
    : /\d$/.test(find)
      ? `(?!${WORD}|\\.\\d)`
      : /[\p{L}\p{N}_]$/u.test(find)
        ? `(?!${WORD})`
        : "";
  return new RegExp(`${before}${escapeRegExp(find)}${after}`, "gu");
}

interface Occurrence {
  readonly start: number;
  readonly end: number;
}

function occurrences(text: string, find: string, whole: boolean, from = 0, to = text.length): Occurrence[] {
  const out: Occurrence[] = [];
  if (whole) {
    for (const m of text.slice(from, to).matchAll(wholeValue(find))) {
      out.push({ start: from + m.index, end: from + m.index + m[0].length });
    }
    return out;
  }
  for (let at = text.indexOf(find, from); at >= 0 && at + find.length <= to; at = text.indexOf(find, at + find.length)) {
    out.push({ start: at, end: at + find.length });
  }
  return out;
}

function splice(text: string, spots: readonly Occurrence[], replacement: string): string {
  let out = "";
  let at = 0;
  for (const spot of [...spots].sort((a, b) => a.start - b.start)) {
    if (spot.start < at) continue;
    out += text.slice(at, spot.start) + replacement;
    at = spot.end;
  }
  return out + text.slice(at);
}

/** A value a setting would have, as opposed to a word in a sentence. */
function looksLikeValue(text: string): boolean {
  return /^(?:[+-]?\d|v\d)[\w.%:/-]*$/.test(text) || /^(?:true|false|on|off|yes|no|null|none|enabled|disabled)$/i.test(text);
}

class EditRefused extends Error {}

function refuse(message: string): never {
  throw new EditRefused(message);
}

/** One file's text with the lines an edit may touch. */
class EditableLines {
  readonly text: string;
  readonly name: string;
  readonly spans: readonly LineSpan[];
  /** What the reader of the approval card should know. */
  readonly notes: string[];
  private readonly keep: readonly LineSpan[];
  private readonly starts: readonly number[];
  private readonly change: Partial<Extract<SurgicalFileEdit, { readonly op: "replace_text" }>>;

  constructor(text: string, name: string, spans: readonly LineSpan[], keep: readonly LineSpan[], notes: string[], change: EditableLines["change"]) {
    this.change = change;
    this.text = text;
    this.name = name;
    this.spans = spans;
    this.notes = notes;
    this.keep = keep;
    this.starts = lineStartOffsets(text);
    for (const [from, to] of spans) {
      if (!Number.isInteger(from) || !Number.isInteger(to) || from < 1 || to < from) refuse(`Lines are counted from 1.`);
      if (from > this.starts.length || to > this.starts.length) {
        refuse(
          `${describeSpans(spans)} is out of range for "${name}", which has ${this.starts.length} line${this.starts.length === 1 ? "" : "s"}; file left untouched.`.replace(/^l/, "L"),
        );
      }
    }
    if (spans.length > 0 && spans.every(([from, to]) => this.allKept(from, to))) {
      refuse(`You asked me to change ${describeSpans(spans)} of "${name}" and also to leave it alone; file left untouched.`);
    }
  }

  private allKept(from: number, to: number): boolean {
    for (let line = from; line <= to; line += 1) if (!spansInclude(this.keep, line)) return false;
    return true;
  }

  allowed(line: number): boolean {
    return (this.spans.length === 0 || spansInclude(this.spans, line)) && !spansInclude(this.keep, line);
  }

  lineAt(offset: number): number {
    return lineNumberAt(this.starts, offset);
  }

  inScope(spots: readonly Occurrence[]): Occurrence[] {
    return spots.filter((s) => {
      for (let line = this.lineAt(s.start); line <= this.lineAt(Math.max(s.start, s.end - 1)); line += 1) {
        if (!this.allowed(line)) return false;
      }
      return true;
    });
  }

  /** The text with something else in these places, which are in the order of the text. */
  put(spots: readonly Occurrence[], replacement: string): string {
    const { first, asksWhich, find = "" } = this.change;
    if (asksWhich !== undefined && first !== true && spots.length > 1) {
      const line = this.lineAt(spots[0]?.start ?? 0);
      const write = (which: string, where: string): string => `Replace ${which}"${find}" with "${replacement}" ${where}`;
      refuse(
        `${quoted(find)} stands ${this.linesOf(spots)} of "${this.name}"${this.linesOf(spots).startsWith("on line ") ? ` ${spots.length} times` : ""}, and your goal also says ${asksWhich}. Which one do you mean? Write for example: ${write("", `on line ${line} of ${this.name}`)}. For all of them: ${write("every ", `in ${this.name}`)}. File left untouched.`,
      );
    }
    const others = first === true ? spots.length - 1 : 0;
    if (others > 0) this.notes.push(`Only the first match changes. ${others} more ${others === 1 ? "stays as it is" : "stay as they are"}.`);
    return splice(this.text, others > 0 ? spots.slice(0, 1) : spots, replacement);
  }

  /** " on line 2 of", " in": where the edit looks. */
  get where(): string {
    return this.spans.length > 0 ? `on ${describeSpans(this.spans)} of "${this.name}"` : `in "${this.name}"`;
  }

  /** "on lines 2 and 4": where these places are, the first few of them. */
  linesOf(spots: readonly Occurrence[]): string {
    const lines = [...new Set(spots.map((s) => this.lineAt(s.start)))];
    return `on ${describeSpans(mergeSpans(lines.slice(0, 5).map((l) => [l, l] as const)))}${lines.length > 5 ? " and more" : ""}`;
  }

  elsewhere(spots: readonly Occurrence[]): string {
    const outside = spots.filter((s) => !this.allowed(this.lineAt(s.start)));
    return outside.length === 0 ? "" : ` It is ${this.linesOf(outside)}, which this edit leaves alone.`;
  }
}

function settingLines(settings: readonly Setting[]): string {
  return settings.slice(0, 6).map((s) => `${settingName(s)} (line ${s.line})`).join(", ");
}

/** Sets the value of one setting. Returns null when the file has no setting of that name. */
function setValue(lines: EditableLines, key: string | undefined, next: NewValue): string | null {
  const { text, name } = lines;
  const { value } = next;
  const settings = readSettings(text, name);
  const scoped = settings.filter((s) => lines.allowed(s.line));
  // A list stands for its entries: "tags" is one setting, whatever it holds.
  const found = key === undefined ? scoped.filter((s) => s.kind === "value") : findSettings(scoped, key).found.filter((s) => !isIndex(s.path.at(-1) ?? ""));
  if (key === undefined && found.length === 0) refuse(`There is no single "name = value" ${lines.where}; file left untouched.`);
  if (found.length === 0 && key !== undefined) {
    // "Port 22" and "version 1.0.0 is out": a name with its value right behind it.
    const words = key.trim().split(/[\s_-]+/).map(escapeRegExp).join("[ \\t_-]+");
    const spaced = looksLikeValue(value)
      ? [...text.matchAll(new RegExp(`(?<![\\w.-])${words}[ \\t]+(v?\\d[\\w.]*(?<!\\.))`, "gi"))].map((m) => ({
          start: m.index + m[0].length - (m[1] ?? "").length,
          end: m.index + m[0].length,
        }))
      : [];
    const spots = lines.inScope(spaced);
    if (spots.length > 1) {
      refuse(`"${key}" stands on ${describeSpans(mergeSpans(spots.map((s) => [lines.lineAt(s.start), lines.lineAt(s.start)] as const)))} of "${name}"; say which line you mean.`);
    }
    return spots.length === 1 ? splice(text, spots, value) : null;
  }
  if (found.length > 1) {
    refuse(`There are several ${key === undefined ? "values" : `"${key}" settings`} ${lines.where}: ${settingLines(found)}. Say which one, by its line or its section; file left untouched.`);
  }
  const setting = found[0];
  if (!setting) return null;
  if (setting.kind === "expression") {
    refuse(
      `"${settingName(setting)}" on line ${setting.line} of "${name}" is not one plain value but a calculation or several things, so I can't set it. Write: Replace "old text" with "new text" on line ${setting.line} of ${name}. File left untouched.`,
    );
  }
  if (setting.kind !== "value") {
    refuse(`"${settingName(setting)}" on line ${setting.line} of "${name}" holds ${setting.kind === "block" ? "a text of several lines" : "more than one value"}, so I can't set it to a single one; file left untouched.`);
  }
  return writeValue(text, name, settings, setting, next);
}

const isJson = (text: string): boolean => {
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
};

/** Puts a value in the place of a setting's, and reads the file again: only this value may have changed, and to exactly this. */
function writeValue(text: string, name: string, settings: readonly Setting[], setting: Setting, given: NewValue): string {
  const format = settingsFormat(name);
  const written = writeSettingValue(setting, given, name);
  if (!written.ok) return refuse(`${written.error} File left untouched.`);
  // An empty setting: "key:" needs a space in YAML, and a comment behind the value one before it.
  const lead = format === "yaml" && text[setting.start - 1] === ":" ? " " : "";
  const tail = setting.start === setting.end && /[#;/]/.test(text[setting.end] ?? "") ? " " : "";
  const next = splice(text, [setting], `${lead}${written.text}${tail}`);
  const now = readSettings(next, name);
  const at = settings.indexOf(setting);
  const isAsWritten = (s: Setting | undefined): boolean => s?.kind === "value" && (s.value === given.value || next.slice(s.start, s.end) === written.text);
  // The whole file as Node reads it: a quote that an earlier line left open would swallow this one.
  const key = setting.path.at(-1) ?? "";
  const isOther = format === "env" && key in parseEnv(text) && parseEnv(next)[key] !== given.value;
  const others = (all: readonly Setting[]): string => JSON.stringify(all.flatMap((s, i) => (i === at || s.kind !== "value" ? [] : [[s.path, s.value]])));
  if (isOther || now.length !== settings.length || !isAsWritten(now[at]) || others(now) !== others(settings) || (format === "json" && isJson(text) && !isJson(next))) {
    refuse(`I can't write ${quoted(given.value)} as the value of "${settingName(setting)}" in "${name}": programs would read something else there; file left untouched.`);
  }
  return next;
}

/** Which of the hits (in the order of the text) stand inside one of the spans. */
function hitsInside(hits: readonly Occurrence[], spans: Iterable<Occurrence>): Set<Occurrence> {
  const inside = new Set<Occurrence>();
  const sorted = [...spans].sort((a, b) => a.start - b.start);
  let next = 0;
  let reach = -1;
  for (const hit of hits) {
    for (; next < sorted.length && (sorted[next]?.start ?? 0) <= hit.start; next += 1) reach = Math.max(reach, sorted[next]?.end ?? 0);
    if (reach >= hit.end) inside.add(hit);
  }
  return inside;
}

/** "from 30 to 60", where the words before may name the setting that holds the 30. */
function replaceWhole(lines: EditableLines, find: string, replacement: string, contextKey: string | undefined, isQuoted = false): string {
  const { text, name } = lines;
  const code = settingsFormat(name) === "code" ? readCodeValues(text, name) : null;
  const all = code?.settings ?? readSettings(text, name);
  const settings = all.filter((s) => s.kind !== "group");
  const key = contextKey === undefined ? undefined : plainKey(contextKey);
  if (key !== undefined && contextKey !== undefined) {
    const named = settings.filter((s) => plainKey(s.path[s.path.length - 1] ?? "") === key || findSettings([s], contextKey).found.length > 0);
    const scoped = named.filter((s) => lines.allowed(s.line));
    if (scoped.length > 0) {
      const [only] = scoped;
      // A bare value is written the way the file needs it; a unit or quotes around it stay.
      if (only && scoped.length === 1 && only.kind === "value" && only.value === find && only.quote === "") return writeValue(text, name, all, only, { value: replacement, quoted: isQuoted });
      const spots = scoped.flatMap((s) => occurrences(text, find, true, s.start, s.end));
      if (spots.length > 0) return lines.put(spots, replacement);
      const now = scoped.filter((s) => s.kind === "value").slice(0, 3).map((s) => `${quoted(s.value)} on line ${s.line}`).join(", ");
      refuse(`"${contextKey}" is ${now || "something else"} in "${name}", not ${quoted(find)}; file left untouched.`);
    }
    const word = new RegExp(`(?<!\\w)${escapeRegExp(contextKey)}(?!\\w)`, "i");
    const mentioned = new Set(splitRawLines(text).flatMap((line, i) => (word.test(line) ? [i + 1] : [])));
    const spots = lines.inScope(occurrences(text, find, true)).filter((s) => mentioned.has(lines.lineAt(s.start)));
    if (spots.length > 0) return lines.put(spots, replacement);
    if (mentioned.size > 0) {
      refuse(`${quoted(find)} was not found next to "${contextKey}" ${lines.where}; file left untouched.`);
    }
  }
  const hits = occurrences(text, find, true);
  // A comment such as "; was 80" behind the value stays as it is. In code, only a comment is one.
  const inValue = hitsInside(hits, settings);
  const comments = code ? hitsInside(hits, code.comments.map(([start, end]) => ({ start, end }))) : null;
  const valueLines = new Set([...inValue].map((s) => lines.lineAt(s.start)));
  const spots = lines.inScope(hits).filter((s) => inValue.has(s) || !valueLines.has(lines.lineAt(s.start)) || comments?.has(s) === false);
  if (spots.length === 0) {
    const inWords = occurrences(text, find, false).some((s) => lines.allowed(lines.lineAt(s.start)));
    refuse(
      `Text ${quoted(find)} was not found ${lines.where}${inWords ? " as a value of its own, only inside something longer" : ""}; file left untouched.${lines.elsewhere(hits)}`,
    );
  }
  if (contextKey !== undefined && spots.length > 1) {
    refuse(`"${contextKey}" is not in "${name}", and ${quoted(find)} is there ${spots.length} times; say which line you mean. File left untouched.`);
  }
  return lines.put(spots, replacement);
}

/** Every match that is a word of its own; the inside of longer words only where there is no such match. */
function replaceLiteral(lines: EditableLines, find: string, replacement: string, contextKey: string | undefined): string {
  const { text } = lines;
  const hits = occurrences(text, find, false);
  const raw = contextKey ? splitRawLines(text) : [];
  const near = (spots: readonly Occurrence[]): Occurrence[] =>
    lines.inScope(spots).filter((s) => !contextKey || (raw[lines.lineAt(s.start) - 1] ?? "").includes(contextKey));
  const spots = near(hits);
  if (spots.length === 0) {
    refuse(`Text ${quoted(find)}${contextKey ? ` next to ${quoted(contextKey)}` : ""} was not found ${lines.where}; file left untouched.${lines.elsewhere(hits)}`);
  }
  const words = near(occurrences(text, find, true));
  if (words.length === 0) {
    // "http" to "https" leaves an "https" that is there already.
    const at = replacement.indexOf(find);
    return lines.put(at < 0 ? spots : spots.filter((s) => !text.startsWith(replacement, s.start - at)), replacement);
  }
  // Both lists are in the order of the text.
  let at = 0;
  const inside = spots.filter((s) => {
    while ((words[at]?.end ?? Infinity) <= s.start) at += 1;
    return (words[at]?.start ?? Infinity) >= s.end;
  });
  if (inside.length > 0) lines.notes.push(`${quoted(find)} is also part of a longer word ${lines.linesOf(inside)}. That stays as it is.`);
  return lines.put(words, replacement);
}

/** "Change X to Y": X is a setting's name in a settings file, or with a new value; else it is text. */
function changeTo(lines: EditableLines, find: string, replacement: string, contextKey: string | undefined, isQuoted: boolean): string {
  const format = settingsFormat(lines.name);
  const isTitle = /^title$/i.test(find) && isMarkdown(lines.name);
  const nameFirst = (format !== "text" && format !== "code") || isTitle || looksLikeValue(replacement);
  const number = startsWithNumber(find);
  const literal = lines.inScope(occurrences(lines.text, find, number)).length > 0;
  const named = format === "code" && !nameFirst ? findSettings(readSettings(lines.text, lines.name), find).found.find((s) => s.kind === "value" && lines.allowed(s.line)) : undefined;
  if (named && /^[\p{L}_$][\p{L}\p{N}_$]*$/u.test(replacement)) {
    refuse(
      `"${find}" is a name in "${lines.name}" with a value on line ${named.line}. To give it a new value, write: Set ${find} to "${replacement}" in ${lines.name}. To change the name, write: Replace "${find}" with "${replacement}" in ${lines.name}. File left untouched.`,
    );
  }
  if (!nameFirst && literal && !named) return replaceLiteral(lines, find, replacement, contextKey);
  const set = setValue(lines, find, { value: replacement, quoted: isQuoted });
  if (set !== null) return set;
  return number ? replaceWhole(lines, find, replacement, contextKey, isQuoted) : replaceLiteral(lines, find, replacement, contextKey);
}

function applyEdit(existing: string | null, edit: SurgicalFileEdit, notes: string[]): string {
  const name = edit.relativePath;
  if (edit.op === "write") return edit.content;
  if (edit.op === "extract_report") {
    return refuse(`The report "${name}" needs its source to be read first.`);
  }
  if (edit.op === "append") {
    if (existing === null || existing.length === 0) return endedWith(edit.content, "\n");
    const lines = splitRawLines(existing);
    const eol = lineEnding(lines[0] ?? "") || "\n";
    const added = endedWith(edit.content, eol);
    return `${existing}${lineEnding(lines[lines.length - 1] ?? "") ? "" : eol}${added}`;
  }
  if (existing === null) return refuse(`"${name}" does not exist, so there is nothing in it to change.`);
  const lines = new EditableLines(existing, name, editLineSpans(edit), edit.keepLines ?? [], notes, edit.op === "replace_text" ? edit : {});
  if (edit.op === "set_value") {
    const next = setValue(lines, edit.key, edit);
    if (next !== null) return next;
    const other = readSettings(existing, name);
    const outside = findSettings(other, edit.key ?? "").found;
    const hint = outside.length > 0 ? "" : ` To change text, write: Replace "old text" with "new text" in ${name}.`;
    return refuse(`I found no setting called "${edit.key ?? ""}" ${lines.where}; file left untouched.${lines.elsewhere(outside)}${hint}`);
  }
  if (edit.op === "replace_text") {
    if (!edit.find) return refuse(`Refused an empty text to look for in "${name}".`);
    if (edit.orSetting) return changeTo(lines, edit.find, edit.replace, edit.contextKey, edit.quoted === true);
    return edit.whole
      ? replaceWhole(lines, edit.find, edit.replace, edit.contextKey, edit.quoted === true)
      : replaceLiteral(lines, edit.find, edit.replace, edit.contextKey);
  }
  const raw = splitRawLines(existing);
  const line = raw[edit.lineNumber - 1] ?? "";
  const body = stripEol(line);
  if (edit.expectedOld !== undefined && body !== edit.expectedOld) return replaceWhole(lines, edit.expectedOld, edit.content, undefined);
  raw[edit.lineNumber - 1] = `${edit.content}${lineEnding(line)}`;
  return raw.join("");
}

/** The first line `keep` names whose text would not survive, 0 when all do. */
export function firstBrokenLine(before: string | null, after: string, keep: readonly LineSpan[]): number {
  if (keep.length === 0 || before === null) return 0;
  const was = splitRawLines(before);
  const will = splitRawLines(after);
  for (const [from, to] of keep) {
    for (let line = from; line <= Math.min(to, was.length); line += 1) {
      if (stripEol(was[line - 1] ?? "") !== stripEol(will[line - 1] ?? "")) return line;
    }
  }
  return 0;
}

/** Applies one edit to a file's text (null when the file does not exist). */
export function applySurgicalEditToText(existing: string | null, edit: SurgicalFileEdit): AppliedEdit {
  try {
    const notes: string[] = [];
    const nextContent = applyEdit(existing, edit, notes);
    const broken = "keepLines" in edit ? firstBrokenLine(existing, nextContent, edit.keepLines ?? []) : 0;
    if (broken > 0) refuse(`This would change line ${broken} of "${edit.relativePath}", which you asked me to leave alone; file left untouched.`);
    return { ok: true, nextContent, changed: nextContent !== existing, ...(notes.length > 0 ? { notes } : {}) };
  } catch (err) {
    if (err instanceof EditRefused) return { ok: false, error: err.message };
    throw err;
  }
}

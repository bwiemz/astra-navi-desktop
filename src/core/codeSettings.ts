import { lineNumberAt, lineStartOffsets } from "./editableText.ts";
import { escapeRegExp } from "./missionPaths.ts";
import type { Setting } from "./settingsText.ts";

/**
 * Values in program code, scripts, style sheets and markup (`src/core/codeSettings.ts`).
 *
 * A line of code may hold several values and other code around them, so each value ends where its
 * own expression ends: at a comma, a bracket, a tag end, the next word of a command. A value that
 * is worked out by code instead of written down is marked "expression" and is never overwritten.
 */

/** Stands for text inside quotes and comments, one for one, so that offsets still fit. */
const STRING = "\uE000";

export type CodeFamily = "code" | "shell" | "batch" | "style" | "markup";

interface Syntax {
  readonly family: CodeFamily;
  /** What starts a comment that runs to the end of its line. */
  readonly line: readonly string[];
  readonly block: readonly (readonly [string, string])[];
  /** Quotes that may span lines. */
  readonly long: readonly string[];
  /** The other quotes; both kinds when absent. */
  readonly short?: string;
}

const SLASHES: Syntax = { family: "code", line: ["//"], block: [["/*", "*/"]], long: ["`"] };
const HASH: Syntax = { family: "code", line: ["#"], block: [], long: ['"""', "'''"] };
const SHELL: Syntax = { family: "shell", line: ["#"], block: [], long: [] };
const BATCH: Syntax = { family: "batch", line: ["rem ", "REM ", "::"], block: [], long: [], short: '"' };
const STYLE: Syntax = { family: "style", line: [], block: [["/*", "*/"]], long: [] };
const MARKUP: Syntax = { family: "markup", line: [], block: [["<!--", "-->"]], long: ['"', "'"] };

const SYNTAX_BY_EXTENSION: Readonly<Record<string, Syntax>> = {
  py: HASH, pyw: HASH, pyi: HASH, gd: HASH, rb: HASH, pl: HASH, pm: HASH, r: HASH, jl: HASH, cmake: HASH, mk: HASH, ex: HASH, exs: HASH,
  ps1: { ...HASH, block: [["<#", "#>"]], long: [] },
  php: { ...SLASHES, line: ["//", "#"], long: [] },
  tf: { ...SLASHES, line: ["//", "#"], long: [] },
  java: { ...SLASHES, long: ['"""'] }, kt: { ...SLASHES, long: ['"""'] }, kts: { ...SLASHES, long: ['"""'] }, swift: { ...SLASHES, long: ['"""'] },
  // A single quote in Rust may name a lifetime.
  cs: { ...SLASHES, long: ['"""'] }, rs: { ...SLASHES, long: [], short: '"' }, c: { ...SLASHES, long: [] }, h: { ...SLASHES, long: [] }, cpp: { ...SLASHES, long: [] },
  lua: { ...HASH, line: ["--"], block: [["--[[", "]]"]], long: [] },
  sql: { ...HASH, line: ["--"], block: [["/*", "*/"]], long: [] },
  sh: SHELL, bash: SHELL, zsh: SHELL, fish: SHELL, ksh: SHELL,
  bat: BATCH, cmd: BATCH,
  css: STYLE, uss: STYLE, scss: { ...STYLE, line: ["//"] }, less: { ...STYLE, line: ["//"] }, sass: { ...STYLE, line: ["//"] },
  html: MARKUP, htm: MARKUP, xhtml: MARKUP, xml: MARKUP, svg: MARKUP, uxml: MARKUP, xaml: MARKUP, csproj: MARKUP, props: MARKUP, targets: MARKUP,
  plist: MARKUP, resx: MARKUP, vue: MARKUP, svelte: MARKUP, xsd: MARKUP,
};

function syntaxOf(fileName: string): Syntax {
  const ext = /\.([^./\\]+)$/.exec(fileName)?.[1]?.toLowerCase() ?? "";
  return SYNTAX_BY_EXTENSION[ext] ?? SLASHES;
}

interface Masked {
  /** The text with strings replaced by `STRING` and comments by spaces. */
  readonly mask: string;
  /** Where each string starts and ends, quotes included. */
  readonly strings: ReadonlyMap<number, number>;
  readonly comments: readonly (readonly [number, number])[];
  readonly eol: string;
}

const blank = (text: string, fill: string): string => text.replace(/[^\r\n]/g, fill);

function maskCode(text: string, syntax: Syntax): Masked {
  const strings = new Map<number, number>();
  const comments: (readonly [number, number])[] = [];
  // Only a file without a single "\n" uses "\r" as its line ending.
  const eol = text.includes("\n") ? "\n" : "\r";
  const parts: string[] = [];
  let copied = 0;
  let at = 0;
  const put = (end: number, fill: string): void => {
    parts.push(text.slice(copied, at), blank(text.slice(at, end), fill));
    copied = end;
    at = end;
  };
  let currentEnd = -1;
  const lineEnd = (from: number): number => {
    if (currentEnd < from) {
      const end = text.indexOf(eol, from);
      currentEnd = end < 0 ? text.length : end;
    }
    return currentEnd;
  };
  const special = new RegExp(["[\"'`]", ...[...syntax.line, ...syntax.block.map(([open]) => open)].map(escapeRegExp)].join("|"), "g");
  for (;;) {
    special.lastIndex = at;
    const next = special.exec(text)?.index;
    if (next === undefined) break;
    at = next;
    const before = text[at - 1] ?? "\n";
    const block = syntax.block.find(([open]) => text.startsWith(open, at));
    if (block) {
      const close = text.indexOf(block[1], at + block[0].length);
      const end = close < 0 ? text.length : close + block[1].length;
      comments.push([at, end]);
      put(end, " ");
      continue;
    }
    // "x#1" and "https://x" hold no comment.
    const line = syntax.line.find((open) => text.startsWith(open, at));
    if (line !== undefined && (line === "//" ? before !== ":" : line === "--" || /\s/.test(before))) {
      const end = lineEnd(at);
      comments.push([at, end]);
      put(end, " ");
      continue;
    }
    const long = syntax.long.find((quote) => text.startsWith(quote, at));
    const quote = long ?? text[at] ?? "";
    // Markup: the quotes of an attribute, not those of the text between the tags.
    const opens = /["'`]/.test(quote) && (long !== undefined || (syntax.short ?? "\"'`").includes(quote)) && (syntax.family !== "markup" || /=\s*$/.test(text.slice(Math.max(0, at - 8), at)));
    const end = opens ? stringEnd(text, at, quote, long === undefined ? lineEnd(at) : text.length, syntax.family) : -1;
    if (end < 0) {
      at += 1;
      continue;
    }
    strings.set(at, end);
    put(end, STRING);
  }
  parts.push(text.slice(copied));
  return { mask: parts.join(""), strings, comments, eol };
}

/** The end of the string that opens at `open`, or -1 when it is not one ("don't", a lifetime). */
function stringEnd(text: string, open: number, quote: string, limit: number, family: CodeFamily): number {
  const escapes = family !== "markup" && !(family === "shell" && quote === "'");
  for (let i = open + quote.length; i < limit; i += 1) {
    if (escapes && text[i] === "\\") i += 1;
    else if (text.startsWith(quote, i)) return i + quote.length;
  }
  return -1;
}

const NAME = "[A-Za-z_$@][\\w$.-]*";
const ASSIGNMENT: Readonly<Record<CodeFamily, RegExp>> = {
  code: new RegExp(`(?<![^\\s,{(;[])(${NAME}|${STRING}+)([ \\t]*(?::=|=(?![=>~])|:(?![:/=]))[ \\t]*)`, "g"),
  shell: /(?<![^\s;&|(])(-{0,2}[A-Za-z_][\w.-]*)(=(?![=~]))/g,
  // "set NAME=" takes the rest of its line.
  batch: /(?<=\bset\s+(?:\/a\s+)?)([a-z_][\w.-]*)(=)/gi,
  style: /(?<![^\s;{(])((?:--|[$@])?[A-Za-z_][\w-]*)([ \t]*:(?!:)[ \t]*)/g,
  markup: /(?<![^\s<"'\uE000])([A-Za-z_:@][\w:.-]*)(\s*=\s*)/g,
};
/** "port: number = 3": the type between the name and the value. */
const TYPE_RE = /(?:\??\s*(?:&(?:'\w+\s+)?(?:mut\s+)?)?[A-Za-z_][\w.]*(?:<[^=;\n]{0,120}>|\[[^=;\n]{0,120}\]){0,4}\??(?:\s*[|&]\s*[\w.\uE000[\]<>]+)*)\s*=(?![=>~])[ \t]*/y;
const TYPE_ONLY_RE =
  /^(?:number|string|boolean|bool|int|integer|float|double|decimal|str|bytes|list|dict|tuple|any|unknown|void|never|object|bigint|symbol|byte|char|long|short|u?int\d+|[iuf]\d+|usize|isize|Int|Long|String|Boolean|Bool|Double|Float|Any|Unit)\b[\w<>[\]|&?, .]*$/;
/** "case PORT:", "default:", "if x:" name no value. */
const LABEL_BEFORE_RE = /(?:\bcase\s+|\?\s*|^\s*(?:if|elif|while|for|with|except|switch)\b.*)$/;
const LABEL_RE = /^(?:case|default|else|public|private|protected|try|finally|do)$/;

/** Bare values that stand for themselves: numbers with or without a unit, words, "Color.Red". */
const PLAIN_RE = /^(?:[+-]?[\w$][\w$.]*%?|[+-]?[\d.]+[eE][+-]?\d+)$/;

interface Found {
  readonly path: readonly string[];
  readonly nameAt: number;
  readonly start: number;
}

function findAssignments(text: string, masked: Masked, family: CodeFamily, from: number, to: number): Found[] {
  const { mask, strings, eol } = masked;
  const out: Found[] = [];
  const area = mask.slice(from, to);
  const re = new RegExp(ASSIGNMENT[family]);
  for (let m = re.exec(area); m; m = re.exec(area)) {
    const name = m[1] ?? "";
    const sign = (m[2] ?? "").trim();
    const nameAt = from + m.index;
    let start = nameAt + m[0].length;
    let path = family === "code" ? name.split(".") : [name.replace(/^--?(?=\w)/, "")];
    if (family === "code" && name.startsWith(STRING)) {
      const end = strings.get(nameAt);
      if (sign !== ":" || end !== nameAt + name.length) continue;
      path = [text.slice(nameAt + 1, end - 1)];
    } else if (family === "code" && sign === ":") {
      const before = mask.slice(Math.max(0, nameAt - 200), nameAt).split(eol).pop() ?? "";
      if (LABEL_RE.test(name) || LABEL_BEFORE_RE.test(before)) continue;
      TYPE_RE.lastIndex = start;
      if (TYPE_RE.test(mask)) start = TYPE_RE.lastIndex;
    }
    out.push({ path, nameAt, start });
    re.lastIndex = Math.max(start - from, m.index + 1);
  }
  return out;
}

/** Where each value ends. One pass, however deep the values are nested. */
function valueEnds({ mask, eol }: Masked, found: readonly Found[], family: CodeFamily, to: number): number[] {
  const ends = found.map(() => to);
  const open: { readonly at: number; readonly depth: number }[] = [];
  let depth = 0;
  let next = 0;
  const close = (at: number, from: number): void => {
    while (open.length > 0 && (open[open.length - 1]?.depth ?? 0) >= from) {
      const value = open.pop();
      if (value) ends[value.at] = at;
    }
  };
  for (let i = found[0]?.start ?? to; i < to; i += 1) {
    while (next < found.length && found[next]?.start === i) {
      open.push({ at: next, depth });
      next += 1;
    }
    if (open.length === 0) {
      i = Math.max(i, (found[next]?.start ?? to) - 1);
      continue;
    }
    const ch = mask[i] ?? "";
    if (ch === eol) close(i, -Infinity);
    else if ("([{".includes(ch)) depth += 1;
    else if (")]}".includes(ch)) {
      close(i, depth);
      depth -= 1;
    } else if (ch === ";" || (ch === "," && family === "code")) close(i, depth);
    else if ((family === "shell" && /[\s&|<>]/.test(ch)) || (family === "batch" && /[&|<>]/.test(ch))) close(i, depth);
  }
  return ends;
}

/** What may stand behind a string that is a whole value: the end of it, or the next attribute. */
const BEHIND_STRING_RE = /^\s*(?:$|[,;)\]}]|\/?>|[\w:-]+\s*=)/;

function isPlain(raw: string, inner: string, quote: string, family: CodeFamily): boolean {
  if (quote) return !raw.startsWith(quote.repeat(3)) && !(quote === "`" ? inner.includes("${") : family === "shell" && quote === '"' && /\$[({]|`/.test(inner));
  if (raw === "" || family === "style" || family === "markup") return true;
  if (family === "batch") return !/["%]/.test(raw);
  return family === "shell" ? /^(?:[^\s$`"'()]*|\$\w+)$/.test(raw) : PLAIN_RE.test(raw);
}

function readRegion(text: string, masked: Masked, family: CodeFamily, from: number, to: number, starts: readonly number[]): Setting[] {
  const { mask, strings } = masked;
  const found = findAssignments(text, masked, family, from, to);
  const ends = valueEnds(masked, found, family, to);
  return found.flatMap(({ path, nameAt, start }, i): Setting[] => {
    let end = ends[i] ?? start;
    const string = strings.get(start);
    if (string !== undefined && (family === "markup" || BEHIND_STRING_RE.test(mask.slice(string, Math.min(end, string + 200))))) end = string;
    else if (family === "markup") end = start + (/^[^\s>]*/.exec(mask.slice(start, end))?.[0].length ?? 0);
    end = start + mask.slice(start, end).trimEnd().length;
    const raw = text.slice(start, end);
    // "a:hover {" is a selector, "port: number;" a declaration.
    if (family === "style" && mask.slice(start, end).includes("{")) return [];
    if (family === "code" && TYPE_ONLY_RE.test(raw) && mask.slice(nameAt, start).includes(":")) return [];
    const quote = string === end ? (text[start] ?? "") : "";
    const inner = quote ? raw.slice(1, -1) : raw;
    return [
      {
        path,
        line: lineNumberAt(starts, nameAt),
        kind: isPlain(raw, inner, quote, family) ? "value" : /^[[{]/.test(raw) ? "list" : "expression",
        value: quote === '"' || quote === "'" ? unescapeText(inner, family) : inner,
        start,
        end,
        quote,
        ...(family === "code" ? {} : { family }),
      },
    ];
  });
}

function unescapeText(inner: string, family: CodeFamily): string {
  if (family !== "markup") return inner.replace(/\\(["'\\])/g, "$1");
  return inner.replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
}

export interface CodeValues {
  readonly settings: readonly Setting[];
  /** Start and end of every comment. */
  readonly comments: readonly (readonly [number, number])[];
}

const TAG_RE = /<([A-Za-z][\w:.-]*)[^<>]*>/g;

export function readCodeValues(text: string, fileName: string): CodeValues {
  return readWith(text, syntaxOf(fileName));
}

function readWith(text: string, syntax: Syntax): CodeValues {
  const masked = maskCode(text, syntax);
  const starts = lineStartOffsets(text);
  if (syntax.family !== "markup") {
    return { settings: readRegion(text, masked, syntax.family, 0, text.length, starts), comments: masked.comments };
  }
  // Only tags hold attributes. What stands in a script or a style element is code of its own.
  const settings: Setting[][] = [];
  const comments = [masked.comments];
  let codeEnd = 0;
  for (const tag of masked.mask.matchAll(TAG_RE)) {
    if (tag.index < codeEnd) continue;
    const end = tag.index + tag[0].length;
    settings.push(readRegion(text, masked, "markup", tag.index, end, starts));
    const holds = tag[0].endsWith("/>") ? undefined : /^(?:script|style)$/i.exec(tag[1] ?? "")?.[0].toLowerCase();
    if (holds === undefined) continue;
    const closing = /<\/(?:script|style)/gi;
    closing.lastIndex = end;
    codeEnd = closing.exec(text)?.index ?? text.length;
    const inner = readWith(text.slice(end, codeEnd), holds === "style" ? STYLE : SLASHES);
    const lines = lineNumberAt(starts, end) - 1;
    settings.push(inner.settings.map((s) => ({ ...s, line: s.line + lines, start: s.start + end, end: s.end + end })));
    comments.push(inner.comments.map(([a, b]) => [a + end, b + end] as const));
  }
  return { settings: settings.flat(), comments: comments.flat() };
}

type Written = { readonly ok: true; readonly text: string } | { readonly ok: false; readonly error: string };

/** A text as it stands between these quotes. */
export const escapeQuote = (value: string, quote: string): string => value.replace(/\\/g, "\\\\").replaceAll(quote, `\\${quote}`);

/** A new value as a goal gives it; `quoted` when it stood in quotes there and so may be a text. */
export interface NewValue {
  readonly value: string;
  readonly quoted?: boolean;
}

const BOOLEAN_RE = /^(?:true|false)$/i;
/** "Off" for a value that is true or false in the file, written the way the file writes it; else null. */
export function asBoolean(old: string, value: string): string | null {
  const word = /^(?:true|yes|on)$/i.test(value) ? "true" : /^(?:false|no|off)$/i.test(value) ? "false" : null;
  if (word === null || !BOOLEAN_RE.test(old)) return null;
  return /^[TF][RA]/.test(old) ? word.toUpperCase() : /^[TF]/.test(old) ? `${(word[0] ?? "").toUpperCase()}${word.slice(1)}` : word;
}

const NIL = ["true", "false", "nil"];
/** The words that are values by themselves, where a language has others than most. */
const WORDS_BY_EXTENSION: Readonly<Record<string, readonly string[]>> = {
  py: ["True", "False", "None"], pyw: ["True", "False", "None"], pyi: ["True", "False", "None"], rs: ["true", "false", "None"],
  rb: NIL, lua: NIL, swift: NIL, go: NIL, ex: NIL, exs: NIL, r: ["TRUE", "FALSE", "NULL"],
  c: ["true", "false", "NULL"], h: ["true", "false", "NULL"], cpp: ["true", "false", "nullptr"],
};
const CODE_NUMBER_RE = /^[+-]?(?!0\d)(?:0x[\da-f_]+|0b[01_]+|(?:\d[\d_]*(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?)[a-z]{0,2}$/i;
const NAME_RE = /^[A-Za-z_$][\w$]*(?:\.[\w$]+)*$/;

/** A bare value of a program: a number, a word like true, or another name where one stands already. Any other name would be one the program does not know. */
function bareCode(old: string, { value }: NewValue, fileName: string): string | null {
  const words = WORDS_BY_EXTENSION[/\.([^./\\]+)$/.exec(fileName)?.[1]?.toLowerCase() ?? ""] ?? ["true", "false", "null", "undefined"];
  const isWord = (text: string): boolean => words.some((w) => w.toLowerCase() === text.toLowerCase());
  if (CODE_NUMBER_RE.test(value)) return value;
  const word = asBoolean(old, value) ?? words.find((w) => w.toLowerCase() === value.toLowerCase());
  return word ?? (NAME_RE.test(value) && NAME_RE.test(old) && !isWord(old) ? value : null);
}

/** How a value is written in one of these languages. A text stays in its quotes. */
export function writeCodeValue(setting: Setting, next: NewValue, fileName: string): Written {
  const { quote, family } = setting;
  const { value } = next;
  const refused: Written = { ok: false, error: `The value there is not text in quotes, so I do not know how to write "${value}" there.` };
  if (family === "markup") {
    const safe = value.replace(/&(?!\w+;)/g, "&amp;").replace(/</g, "&lt;");
    if (quote) return { ok: true, text: `${quote}${safe.replaceAll(quote, quote === '"' ? "&quot;" : "&apos;")}${quote}` };
    return /^[\w.#%/:-]+$/.test(value) ? { ok: true, text: value } : { ok: true, text: `"${safe.replaceAll('"', "&quot;")}"` };
  }
  if (quote === "'" && family === "shell") {
    return value.includes("'") ? { ok: false, error: `I can't write a ' inside the quotes there.` } : { ok: true, text: `'${value}'` };
  }
  if (quote) {
    const escaped = escapeQuote(value, quote);
    return { ok: true, text: `${quote}${quote === "`" ? escaped.replaceAll("${", "\\${") : escaped}${quote}` };
  }
  if (family === "batch") return /[&|<>^%"\r\n]/.test(value) ? refused : { ok: true, text: value };
  if (family === "style") return /[;{}\r\n]/.test(value) || !value.trim() ? refused : { ok: true, text: value };
  if (family === "shell") {
    if (/^[\w.+\-/:@%,=~]*$/.test(value)) return { ok: true, text: value };
    return value.includes("'") ? refused : { ok: true, text: `'${value}'` };
  }
  const bare = bareCode(setting.value, next, fileName);
  if (bare !== null) return { ok: true, text: bare };
  if (next.quoted && !/[$\r\n]|#\{/.test(value)) return { ok: true, text: `"${escapeQuote(value, '"')}"` };
  return { ok: false, error: `${refused.error} If it is a text, put it in quotes.` };
}

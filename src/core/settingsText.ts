import { parseEnv } from "node:util";
import { asBoolean, escapeQuote, readCodeValues, writeCodeValue, type CodeFamily, type NewValue } from "./codeSettings.ts";
import { lineEnding, splitRawLines } from "./editableText.ts";
import { withSlashes } from "./missionPaths.ts";

/**
 * Settings in a text file (`src/core/settingsText.ts`): every `key = value` a file holds, with its
 * line, its section or parent keys, and where exactly its value stands. A mission reads values for
 * a report from here and sets values here, so both agree on what a key is.
 */

type SettingsFormat = "json" | "yaml" | "toml" | "env" | "ini" | "code" | "text";

export interface Setting {
  /** Section or parent keys first, the key itself last. Items of a list appear as "[0]". */
  readonly path: readonly string[];
  readonly line: number;
  /**
   * "group": holds other settings; "list": a list or inline table; "block": text over several
   * lines; "expression": more than one plain value, such as a calculation.
   */
  readonly kind: "value" | "list" | "group" | "block" | "expression";
  /** As a reader would say it: without quotes, comments or trailing commas. */
  readonly value: string;
  /** Where the value stands in the text, quotes included. */
  readonly start: number;
  readonly end: number;
  readonly quote: string;
  /** Set for scripts, style sheets and markup, which write their values in ways of their own. */
  readonly family?: CodeFamily;
}

const FORMAT_BY_EXTENSION: Readonly<Record<string, SettingsFormat>> = {
  json: "json", jsonc: "json", json5: "json", webmanifest: "json", uproject: "json", uplugin: "json", asmdef: "json",
  yml: "yaml", yaml: "yaml", meta: "yaml", unity: "yaml", prefab: "yaml", asset: "yaml", mat: "yaml",
  toml: "toml", lock: "toml",
  env: "env",
  ini: "ini", cfg: "ini", conf: "ini", properties: "ini", editorconfig: "ini",
  md: "text", txt: "text", log: "text", csv: "text",
};

export function settingsFormat(fileName: string): SettingsFormat {
  const base = (withSlashes(fileName).split("/").pop() ?? "").toLowerCase();
  if (base === ".env" || base.startsWith(".env.")) return "env";
  const ext = base.includes(".") ? (base.split(".").pop() ?? "") : "";
  return FORMAT_BY_EXTENSION[ext] ?? (ext ? "code" : "text");
}

const MAX_NESTING = 200;

/** A JSON reader that keeps offsets and allows comments and trailing commas. Null when it is not JSON. */
function readJsonSettings(text: string): Setting[] | null {
  const out: Setting[] = [];
  let at = text.charCodeAt(0) === 0xfeff ? 1 : 0;
  let line = 1;
  const fail = (): never => {
    throw new SyntaxError("not JSON");
  };
  const skip = (): void => {
    while (at < text.length) {
      const ch = text[at];
      if (ch === "\n") line += 1;
      if (ch === " " || ch === "\t" || ch === "\n" || ch === "\r") at += 1;
      else if (text.startsWith("//", at)) {
        while (at < text.length && text[at] !== "\n") at += 1;
      } else if (text.startsWith("/*", at)) {
        const end = text.indexOf("*/", at + 2);
        if (end < 0) fail();
        line += text.slice(at, end).split("\n").length - 1;
        at = end + 2;
      } else return;
    }
  };
  const string = (): string => {
    const start = at;
    at += 1;
    while (at < text.length && text[at] !== '"') at += text[at] === "\\" ? 2 : 1;
    if (text[at] !== '"') fail();
    at += 1;
    return JSON.parse(text.slice(start, at)) as string;
  };
  const value = (path: readonly string[], depth: number, keyLine: number): void => {
    if (depth > MAX_NESTING) fail();
    skip();
    const start = at;
    const open = text[at];
    // The place is taken before the settings inside are read, so that a parent comes first.
    const slot = path.length > 0 ? out.push({ path, line: keyLine, kind: "value", value: "", start, end: start, quote: "" }) - 1 : -1;
    const add = (kind: Setting["kind"], shown: string, quote: string): void => {
      if (slot >= 0) out[slot] = { path, line: keyLine, kind, value: shown, start, end: at, quote };
    };
    if (open === '"') {
      const shown = string();
      add("value", shown, '"');
    } else if (open === "{" || open === "[") {
      const close = open === "{" ? "}" : "]";
      const plain: string[] = [];
      let onlyPlain = open === "[";
      at += 1;
      for (let index = 0; ; index += 1) {
        skip();
        if (text[at] === close) break;
        if (open === "{") {
          if (text[at] !== '"') fail();
          const itemLine = line;
          const key = string();
          skip();
          if (text[at] !== ":") fail();
          at += 1;
          value([...path, key], depth + 1, itemLine);
        } else {
          const before = out.length;
          value([...path, `[${index}]`], depth + 1, line);
          const item = out[before];
          if (item?.kind === "value") plain.push(item.value);
          else onlyPlain = false;
        }
        skip();
        if (text[at] === ",") at += 1;
        else if (text[at] !== close) fail();
      }
      at += 1;
      add(open === "[" ? "list" : "group", onlyPlain ? plain.join(", ") : "", "");
    } else {
      const literal = /^(?:-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?|true|false|null)/.exec(text.slice(at, at + 64))?.[0];
      if (literal === undefined) fail();
      at += (literal ?? "").length;
      add("value", literal ?? "", "");
    }
  };
  try {
    value([], 0, 1);
    skip();
    return at >= text.length ? out : null;
  } catch {
    return null;
  }
}

/** The end of the quoted text that opens at `open`, or -1. */
function quotedEnd(text: string, open: number, limit: number, escapes: boolean): number {
  const quote = text[open];
  for (let i = open + 1; i < limit; i += 1) {
    if (escapes && quote !== "'" && text[i] === "\\") i += 1;
    else if (text[i] === quote) {
      if (quote === "'" && text[i + 1] === "'") i += 1;
      else return i + 1;
    }
  }
  return -1;
}

interface ValueSpot {
  readonly end: number;
  readonly value: string;
  readonly quote: string;
}

const REST_AFTER_QUOTED_RE = /^\s*[,;)]*\s*(?:(?:#|;|\/\/|\/\*|--).*)?$/;

/**
 * What stands behind a value and is no part of it. A comment needs a space before it: "a#b" and
 * "https://x" are values. Right behind the "=" it needs one after it: "#00ff00" is a colour.
 */
const COMMENT_RE = {
  yaml: /(?:^|\s)#.*$/,
  ini: /(?:\s(?:[#;]|\/\/|\/\*)|^(?:[#;]|\/\/)(?=\s|$)).*$/,
  other: /(?:\s#|^#(?=\s|$)).*$/,
} as const;

/** Reads one value that starts at `start` and may go on to `limit` (the end of its line). */
function valueSpot(text: string, start: number, limit: number, format: SettingsFormat): ValueSpot {
  const first = text[start] ?? "";
  if (first === '"' || first === "'") {
    const end = quotedEnd(text, start, limit, format !== "ini");
    if (end > 0 && REST_AFTER_QUOTED_RE.test(text.slice(end, limit))) {
      const inner = text.slice(start + 1, end - 1);
      const plain = first === "'" ? inner.replaceAll("''", "'") : inner.replace(/\\(["\\])/g, "$1");
      return { end, value: plain, quote: first };
    }
  }
  let raw = text.slice(start, limit);
  if (format !== "text") raw = raw.replace(COMMENT_RE[format === "yaml" || format === "ini" ? format : "other"], "");
  raw = raw.trimEnd();
  return { end: start + raw.length, value: raw, quote: "" };
}

/**
 * A quoted text that opens at `start` and closes on a later line, or stands between three quotes in
 * TOML; null when there is none. Lines inside it are no settings.
 */
function longText(text: string, start: number, limit: number, format: SettingsFormat): { readonly end: number; readonly value: string } | null {
  const quote = text[start] ?? "";
  if (!/["']/.test(quote) || format === "ini" || format === "text") return null;
  if (format === "toml") {
    const three = quote.repeat(3);
    const close = text.startsWith(three, start) ? text.indexOf(three, start + 3) : -1;
    return close < 0 ? null : { end: close + 3, value: text.slice(start + 3, close).trim() };
  }
  if (quotedEnd(text, start, limit, true) > 0) return null;
  const end = quotedEnd(text, start, text.length, true);
  const behind = text.slice(end, end + 200).split(/[\r\n]/, 1)[0] ?? "";
  return end > 0 && REST_AFTER_QUOTED_RE.test(behind) ? { end, value: text.slice(start + 1, end - 1).trim() } : null;
}

const MARKDOWN_TITLE_RE = /^#\s+(.*?\S)\s*#*\s*$/;
const SECTION_RE = /^\s*\[{1,2}\s*([^[\]]+?)\s*\]{1,2}\s*(?:[#;].*)?$/;
const PLAIN_ASSIGNMENT_RE = /^(\s*(?:export\s+|[-*]\s+)?)(["']?)([^\s=:#;"'[\]{}<>(][^=:"'{}<>]*?)\2(\s*(?:=|:(?=\s|$))\s*)/;
const INI_ASSIGNMENT_RE = /^(\s*(?:export\s+)?)(["']?)([^\s=:#;"'[\]{}][^=:"'{}]*?)\2(\s*[=:]\s*)/;
/** "host: a, port: 80" on one line of a note. */
const SEVERAL_SETTINGS_RE = /[,;]\s*[\w.-]+(?:\s*=|:\s)/;

function readLineSettings(text: string, format: SettingsFormat, markdown = false): Setting[] {
  const out: Setting[] = [];
  let section: string[] = [];
  let at = 0;
  let inside = 0;
  let titled = !markdown;
  splitRawLines(text).forEach((raw, index) => {
    const lineStart = at;
    at += raw.length;
    if (lineStart < inside) return;
    const body = raw.slice(0, raw.length - lineEnding(raw).length);
    const title = titled ? undefined : MARKDOWN_TITLE_RE.exec(body)?.[1];
    if (title !== undefined) {
      titled = true;
      const start = lineStart + body.indexOf(title, 1);
      out.push({ path: ["title"], line: index + 1, kind: "value", value: title, start, end: start + title.length, quote: "" });
      return;
    }
    const lead = format === "text" ? /^\s*(?:#|\/\/)/ : /^\s*[#;]/;
    if (!body.trim() || lead.test(body)) return;
    if (format === "ini" || format === "toml" || format === "env") {
      const heading = SECTION_RE.exec(body)?.[1];
      if (heading !== undefined && !body.includes("=")) {
        section = heading.split(".").map((s) => s.trim().replace(/^["']|["']$/g, "")).filter(Boolean);
        return;
      }
    }
    const m = (format === "text" ? PLAIN_ASSIGNMENT_RE : INI_ASSIGNMENT_RE).exec(body);
    if (!m) return;
    const start = lineStart + m.index + m[0].length;
    const limit = lineStart + body.length;
    const long = longText(text, start, limit, format);
    inside = long?.end ?? 0;
    const spot = long ? { ...long, quote: "" } : valueSpot(text, start, limit, format);
    const key = (m[3] ?? "").trim();
    const nested = format === "toml" ? key.split(".") : [key];
    const kind = long ? "block" : spot.quote !== "" ? "value" : format === "text" ? (SEVERAL_SETTINGS_RE.test(spot.value) ? "expression" : "value") : /^[[{]/.test(spot.value) ? "list" : "value";
    out.push({ path: [...section, ...nested], line: index + 1, kind, value: spot.value, start, end: spot.end, quote: spot.quote });
  });
  return out;
}

const YAML_KEY_RE = /^(\s*)((?:-\s+)*)(?:"([^"]+)"|'([^']+)'|([^\s#:'"{}[\],&*!|>%@`-][^:#]*?|-[^\s:#][^:#]*?))\s*:(?=\s|$)/;
const YAML_ITEM_RE = /^(\s*)-(?=\s|$)\s*/;
const YAML_BLOCK_RE = /^[|>][+-]?\d*[+-]?\s*(?:#.*)?$/;

const indentOf = (line: string): number => line.length - line.trimStart().length;

function readYamlSettings(text: string): Setting[] {
  const out: Setting[] = [];
  const parents: { indent: number; name: string; at: number }[] = [];
  const itemCounts = new Map<string, number>();
  const lines = splitRawLines(text);
  let at = 0;
  let inside = 0;
  let block: { indent: number; at: number; folded: boolean; lines: string[] } | null = null;
  const closeBlock = (): void => {
    if (!block) return;
    const owner = out[block.at];
    const used = block.lines.filter((l) => l.trim());
    const dent = Math.min(...used.map(indentOf));
    const shown = used.length > 0 ? block.lines.map((l) => (block?.folded ? l.trim() : l.slice(dent))).join(block.folded ? " " : "\n").trim() : "";
    // A plain value may go on in the lines below it, which then stand further in.
    if (owner?.kind === "block") out[block.at] = { ...owner, value: shown };
    else if (owner && used.length > 0) out[block.at] = { ...owner, kind: "block", value: `${owner.value} ${shown}` };
    block = null;
  };
  const addItem = (value: string): void => {
    const owner = parents.findLast((p) => p.at >= 0);
    const setting = owner ? out[owner.at] : undefined;
    if (!owner || !setting || (setting.kind !== "group" && setting.kind !== "list")) return;
    out[owner.at] = { ...setting, kind: "list", value: setting.value ? `${setting.value}, ${value}` : value };
  };
  lines.forEach((raw, index) => {
    const lineStart = at;
    at += raw.length;
    const body = raw.slice(0, raw.length - lineEnding(raw).length);
    const indent = indentOf(body);
    if (block) {
      if (!body.trim() || indent > block.indent) {
        block.lines.push(body);
        return;
      }
      closeBlock();
    }
    if (lineStart < inside || !body.trim() || /^\s*#/.test(body) || /^(?:---|\.\.\.|%)/.test(body)) return;
    let rest = body;
    let column = 0;
    for (let item = YAML_ITEM_RE.exec(rest); item; item = YAML_ITEM_RE.exec(rest)) {
      const dash = column + (item[1] ?? "").length;
      // A list may stand at the same indentation as the key it belongs to.
      while (parents.length > 0) {
        const top = parents[parents.length - 1];
        if (!top || top.indent < dash || (top.indent === dash && !top.name.startsWith("["))) break;
        parents.pop();
      }
      const id = parents.map((p) => `${p.name}@${p.at}`).join("/");
      const count = itemCounts.get(id) ?? 0;
      itemCounts.set(id, count + 1);
      parents.push({ indent: dash, name: `[${count}]`, at: -1 });
      column += item[0].length;
      rest = rest.slice(item[0].length);
    }
    const inItem = column > 0;
    const m = YAML_KEY_RE.exec(rest);
    if (!m) {
      if (inItem && rest.trim()) addItem(valueSpot(text, lineStart + column, lineStart + body.length, "yaml").value);
      return;
    }
    const keyIndent = column + (m[1] ?? "").length;
    while (parents.length > 0 && (parents[parents.length - 1]?.indent ?? -1) >= keyIndent) parents.pop();
    const key = (m[3] ?? m[4] ?? m[5] ?? "").trim();
    let start = lineStart + column + m[0].length;
    const limit = lineStart + body.length;
    while (start < limit && (text[start] === " " || text[start] === "\t")) start += 1;
    const long = longText(text, start, limit, "yaml");
    inside = long?.end ?? 0;
    const spot = long ? { ...long, quote: "" } : valueSpot(text, start, limit, "yaml");
    const path = [...parents.map((p) => p.name), key];
    const isBlock = long === null && YAML_BLOCK_RE.test(text.slice(start, limit).trim()) && spot.quote === "";
    const kind: Setting["kind"] = isBlock || long !== null
      ? "block"
      : spot.value === "" && spot.quote === ""
        ? "group"
        : spot.quote === "" && /^[[{&*!]/.test(spot.value)
          ? "list"
          : "value";
    out.push({ path, line: index + 1, kind, value: spot.value, start, end: spot.end, quote: spot.quote });
    if (isBlock || (kind === "value" && spot.quote === "")) block = { indent: keyIndent, at: out.length - 1, folded: text[start] !== "|", lines: [] };
    else if (kind === "group") parents.push({ indent: keyIndent, name: key, at: out.length - 1 });
  });
  closeBlock();
  // A key with nothing behind it and nothing below it holds an empty value.
  return out.map((s, i) => {
    const below = out[i + 1]?.path;
    const empty = s.kind === "group" && !(below && below.length > s.path.length && s.path.every((seg, k) => below[k] === seg));
    return empty ? { ...s, kind: "value" as const } : s;
  });
}

export const isMarkdown = (fileName: string): boolean => /\.md$/i.test(fileName);

export function readSettings(text: string, fileName: string): readonly Setting[] {
  const format = settingsFormat(fileName);
  if (format === "code") return readCodeValues(text, fileName).settings;
  // Not quite JSON still reads like code: names with values between brackets and commas.
  if (format === "json") return readJsonSettings(text) ?? readCodeValues(text, fileName).settings;
  if (format === "yaml") return readYamlSettings(text);
  // The first heading of a Markdown file is its title.
  return readLineSettings(text, format, isMarkdown(fileName));
}

/** Case, spaces, "_", "-", "." and a "$" in front make no difference to what a key is called. */
export function plainKey(name: string): string {
  return name.toLowerCase().replace(/^[$@]+(?=\w)|[\s_.-]+/g, "");
}

export function singular(name: string): string {
  if (/ies$/.test(name)) return `${name.slice(0, -3)}y`;
  if (/(?:ss|us|is)$/.test(name)) return name;
  return name.replace(/s$/, "");
}

/** "[2]" in a path is a place in a list. */
export function isIndex(segment: string): boolean {
  return /^\[\d+\]$/.test(segment);
}

/** "database.host", "users[1].name". */
export function settingName(setting: Setting): string {
  return setting.path.reduce((all, seg) => (isIndex(seg) || !all ? `${all}${seg}` : `${all}.${seg}`), "");
}

interface SettingLookup {
  /** The settings that carry the wanted name, those nearest the top of the file's structure only. */
  readonly found: readonly Setting[];
  /** Found under a plural ("names"): every one of them is wanted. */
  readonly all: boolean;
}

/**
 * Finds what a person calls "port", "server port", "server.port" or "names". Words before the key
 * must be sections or parent keys of it, so that "server port" is never the debug port.
 */
export function findSettings(settings: readonly Setting[], wanted: string): SettingLookup {
  const words = wanted.split(/[\s./]+/).filter(Boolean);
  const look = (key: (word: string) => string): Setting[] => {
    for (let split = 0; split < words.length; split += 1) {
      const name = key(plainKey(words.slice(split).join(" ")));
      const parents = words.slice(0, split).map(plainKey);
      const hits = settings.filter((s) => {
        const names = s.path.filter((seg) => !isIndex(seg)).map(plainKey);
        const own = names.pop() ?? "";
        if (own !== name && !(split === 0 && `${names.join("")}${own}` === name)) return false;
        let from = 0;
        return parents.every((parent) => {
          const hit = names.findIndex((n, i) => i >= from && (n === parent || singular(n) === singular(parent)));
          from = hit + 1;
          return hit >= 0;
        });
      });
      if (hits.length > 0) {
        const depth = (s: Setting): number => s.path.filter((seg) => !isIndex(seg)).length;
        const top = Math.min(...hits.map(depth));
        return hits.filter((s) => depth(s) === top);
      }
    }
    return [];
  };
  const exact = look((name) => name);
  if (exact.length > 0) return { found: exact, all: false };
  const plural = look(singular);
  return { found: plural, all: plural.length > 0 };
}

/** The settings with a value that a section, an object or a list holds, each of them once. */
export function settingsInside(setting: Setting, all: readonly Setting[]): Setting[] {
  const depth = setting.path.length;
  const inside = all.filter((s) => s !== setting && s.path.length > depth && setting.path.every((seg, i) => s.path[i] === seg));
  const pathOf = (path: readonly string[]): string => JSON.stringify(path);
  // A list whose text is known stands for its entries.
  const lists = new Set([setting, ...inside].filter((s) => s.kind === "list" && s.value !== "").map((s) => pathOf(s.path)));
  return inside.filter((s) => s.kind !== "group" && (s.kind !== "list" || s.value !== "") && !(isIndex(s.path[s.path.length - 1] ?? "") && lists.has(pathOf(s.path.slice(0, -1)))));
}

const NUMBER_RE = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/;
const WORD_LITERAL_RE = /^(?:true|false|null)$/;
/** "007" and "+49123" are read as other numbers, or not at all. */
const NOT_AS_WRITTEN_RE = /^(?:\+[\d.]|-?0\d)[\d.eE+-]*$/;
const TOML_DATE_RE = /^\d{4}-\d\d-\d\d(?:[Tt ]\d\d:\d\d:\d\d(?:\.\d+)?(?:[Zz]|[+-]\d\d:\d\d)?)?$/;
/** A number that is the same when a program has read it: 1e400 is none, and neither is one of 20 digits. */
function staysExact(value: string, format: SettingsFormat): boolean {
  const read = Number(value);
  const digits = value.replace(/e.*$/i, "").replace(/\D/g, "").replace(/^0+|0+$/g, "");
  if (!Number.isFinite(read) || (read === 0 && digits !== "")) return false;
  if (digits.length <= 15 || String(read) === value) return true;
  return /^-?\d+$/.test(value) && (format === "toml" ? BigInt.asIntN(64, BigInt(value)) : BigInt(read)) === BigInt(value);
}
/** "2026-02-30" has the form of a date and is none. */
const isRealDate = (value: string): boolean => {
  const day = Date.parse(`${value.slice(0, 10)}T00:00:00Z`);
  return !Number.isNaN(Date.parse(value.replace(/[t ]/, "T"))) && new Date(day).toISOString().startsWith(value.slice(0, 10));
};
/** The form of a value in a .env file that Node and the reader above both take for exactly this value. */
function envValue(value: string, quote: string): string | undefined {
  const forms = [...(quote ? [quote] : /[\s#"'$`\\]/.test(value) ? [] : [""]), '"', "'", "`"].map((q) => `${q}${value}${q}`);
  return forms.find((form) => parseEnv(`X=${form}`)["X"] === value && readSettings(`X=${form}`, ".env")[0]?.value === value);
}
/** Older YAML readers take these for true and false: "country: NO" is false to them. */
const YAML_SWITCH_RE = /^(?:y|yes|n|no|on|off)$/i;

/**
 * The text that puts a value where a setting's value stands, in that file's own way of writing it: a
 * text stays in its quotes, a number stays bare, and "off" is false where the file knows no "off".
 */
export function writeSettingValue(
  setting: Setting,
  next: NewValue,
  fileName: string,
): { readonly ok: true; readonly text: string } | { readonly ok: false; readonly error: string } {
  const { quote } = setting;
  const format = settingsFormat(fileName);
  if (format === "code") return writeCodeValue(setting, next, fileName);
  if (format === "env") {
    const text = envValue(next.value, quote);
    return text === undefined ? { ok: false, error: `I know no way to write "${next.value}" there that every program reads as it is.` } : { ok: true, text };
  }
  const isTyped = quote === "" && !next.quoted && (format === "json" || format === "toml" || format === "yaml");
  const value = (isTyped && format !== "yaml" ? asBoolean(setting.value, next.value) : null) ?? next.value;
  const literal = NUMBER_RE.test(value) || WORD_LITERAL_RE.test(value) || (format === "toml" && TOML_DATE_RE.test(value) && TOML_DATE_RE.test(setting.value));
  const now = !isTyped ? "" : NUMBER_RE.test(setting.value) ? "a number" : /^(?:true|false)$/i.test(setting.value) ? "true or false" : TOML_DATE_RE.test(setting.value) ? "a date" : "";
  // YAML has numbers with a unit, "30s", and other words for true and false.
  const fits = literal || (format === "yaml" && (now === "a number" ? /^\S*\d\S*$/ : now === "a date" ? /./ : /^(?!enabled?$|disabled?$)\S+$/i).test(value));
  if (now && (!fits || (TOML_DATE_RE.test(value) && !isRealDate(value)))) {
    return { ok: false, error: `The value there is ${now}, and "${next.value}" is not. If it is a text, put it in quotes.` };
  }
  if (isTyped && NUMBER_RE.test(value) && !staysExact(value, format)) {
    return { ok: false, error: `Programs would read "${value}" as another number. If it is a text, put it in quotes.` };
  }
  if (format === "json") return { ok: true, text: quote === "" && literal ? value : JSON.stringify(value) };
  if (quote === '"') {
    return { ok: true, text: `"${format === "ini" ? value : escapeQuote(value, '"')}"` };
  }
  if (quote === "'") {
    if (!value.includes("'")) return { ok: true, text: `'${value}'` };
    return format === "yaml" ? { ok: true, text: `'${value.replaceAll("'", "''")}'` } : { ok: true, text: JSON.stringify(value) };
  }
  const isSwitch = /^(?:true|false|null|~)?$/i.test(setting.value) || YAML_SWITCH_RE.test(setting.value);
  switch (format) {
    case "toml":
      return { ok: true, text: literal && value !== "null" ? value : JSON.stringify(value) };
    case "yaml":
      return { ok: true, text: value === "" || /^(?!-\d+(?:\.\d+)?$)[\s\-?:,[\]{}#&*!|>'"%@`]|:(?:\s|$)|\s#|\s$/.test(value) || (NOT_AS_WRITTEN_RE.test(value) && !NOT_AS_WRITTEN_RE.test(setting.value)) || (YAML_SWITCH_RE.test(value) && !isSwitch) ? JSON.stringify(value) : value };
    default:
      return { ok: true, text: value };
  }
}

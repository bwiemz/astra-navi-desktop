import { readCodeValues, writeCodeValue, type CodeFamily } from "./codeSettings.ts";
import { lineEnding, splitRawLines } from "./editableText.ts";

/**
 * Settings in a text file (`src/core/settingsText.ts`): every `key = value` a file holds, with its
 * line, its section or parent keys, and where exactly its value stands. A mission reads values for
 * a report from here and sets values here, so both agree on what a key is.
 */

export type SettingsFormat = "json" | "yaml" | "toml" | "env" | "ini" | "code" | "text";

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
  json: "json", jsonc: "json", webmanifest: "json", uproject: "json", uplugin: "json", asmdef: "json",
  yml: "yaml", yaml: "yaml", meta: "yaml", unity: "yaml", prefab: "yaml", asset: "yaml", mat: "yaml",
  toml: "toml", lock: "toml",
  env: "env",
  ini: "ini", cfg: "ini", conf: "ini", properties: "ini", editorconfig: "ini",
  md: "text", txt: "text", log: "text", csv: "text",
};

export function settingsFormat(fileName: string): SettingsFormat {
  const base = (fileName.replace(/\\/g, "/").split("/").pop() ?? "").toLowerCase();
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
      const literal = /^(?:-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?|true|false|null)/.exec(text.slice(at, at + 64))?.[0];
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
  // A comment needs a space before it: "a#b" and "https://x" are values.
  const comment =
    format === "yaml" || format === "toml" || format === "env"
      ? /(?:^|\s)#.*$/
      : format === "text"
        ? null
        : /\s(?:#|;|\/\/|\/\*).*$/;
  if (comment) raw = raw.replace(comment, "");
  raw = raw.trimEnd();
  return { end: start + raw.length, value: raw, quote: "" };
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
  let titled = !markdown;
  splitRawLines(text).forEach((raw, index) => {
    const lineStart = at;
    at += raw.length;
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
    const spot = valueSpot(text, start, limit, format);
    const key = (m[3] ?? "").trim();
    const nested = format === "toml" ? key.split(".") : [key];
    const kind = spot.quote !== "" ? "value" : format === "text" ? (SEVERAL_SETTINGS_RE.test(spot.value) ? "expression" : "value") : /^[[{]/.test(spot.value) ? "list" : "value";
    out.push({ path: [...section, ...nested], line: index + 1, kind, value: spot.value, start, end: spot.end, quote: spot.quote });
  });
  return out;
}

const YAML_KEY_RE = /^(\s*)((?:-\s+)*)(?:"([^"]+)"|'([^']+)'|([^\s#:'"{}[\],&*!|>%@`-][^:#]*?|-[^\s:#][^:#]*?))\s*:(?=\s|$)/;
const YAML_ITEM_RE = /^(\s*)-(?=\s|$)\s*/;
const YAML_BLOCK_RE = /^[|>][+-]?\d*[+-]?\s*(?:#.*)?$/;

function readYamlSettings(text: string): Setting[] {
  const out: Setting[] = [];
  const parents: { indent: number; name: string; at: number }[] = [];
  const itemCounts = new Map<string, number>();
  const lines = splitRawLines(text);
  let at = 0;
  let block: { indent: number; at: number; folded: boolean; lines: string[] } | null = null;
  const closeBlock = (): void => {
    if (!block) return;
    const owner = out[block.at];
    const used = block.lines.filter((l) => l.trim());
    const dent = Math.min(...used.map((l) => /^\s*/.exec(l)?.[0].length ?? 0));
    const shown = used.length > 0 ? block.lines.map((l) => l.slice(dent)).join(block.folded ? " " : "\n").trim() : "";
    if (owner) out[block.at] = { ...owner, value: shown };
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
    const indent = /^\s*/.exec(body)?.[0].length ?? 0;
    if (block) {
      if (!body.trim() || indent > block.indent) {
        block.lines.push(body);
        return;
      }
      closeBlock();
    }
    if (!body.trim() || /^\s*#/.test(body) || /^(?:---|\.\.\.|%)/.test(body)) return;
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
    const spot = valueSpot(text, start, limit, "yaml");
    const path = [...parents.map((p) => p.name), key];
    const isBlock = YAML_BLOCK_RE.test(text.slice(start, limit).trim()) && spot.quote === "";
    const kind: Setting["kind"] = isBlock
      ? "block"
      : spot.value === "" && spot.quote === ""
        ? "group"
        : spot.quote === "" && /^[[{&*!]/.test(spot.value)
          ? "list"
          : "value";
    out.push({ path, line: index + 1, kind, value: spot.value, start, end: spot.end, quote: spot.quote });
    if (isBlock) block = { indent: keyIndent, at: out.length - 1, folded: text[start] === ">", lines: [] };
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

export function readSettings(text: string, fileName: string): readonly Setting[] {
  const format = settingsFormat(fileName);
  if (format === "code") return readCodeValues(text, fileName).settings;
  // Not quite JSON still reads like code: names with values between brackets and commas.
  if (format === "json") return readJsonSettings(text) ?? readCodeValues(text, fileName).settings;
  if (format === "yaml") return readYamlSettings(text);
  // The first heading of a Markdown file is its title.
  return readLineSettings(text, format, /\.md$/i.test(fileName));
}

/** Case, spaces, "_", "-", "." and a "$" in front make no difference to what a key is called. */
export function plainKey(name: string): string {
  return name.toLowerCase().replace(/^[$@]+(?=\w)|[\s_.-]+/g, "");
}

function singular(name: string): string {
  if (/ies$/.test(name)) return `${name.slice(0, -3)}y`;
  if (/(?:ss|us|is)$/.test(name)) return name;
  return name.replace(/s$/, "");
}

function isIndex(segment: string): boolean {
  return /^\[\d+\]$/.test(segment);
}

/** "database.host", "users[1].name". */
export function settingName(setting: Setting): string {
  return setting.path.reduce((all, seg) => (isIndex(seg) || !all ? `${all}${seg}` : `${all}.${seg}`), "");
}

export interface SettingLookup {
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

/** What a setting holds, in one text; the settings below it for a group. */
export function settingText(setting: Setting, all: readonly Setting[]): string {
  if (setting.value || (setting.kind !== "group" && setting.kind !== "list")) return setting.value;
  const depth = setting.path.length;
  return all
    .filter((s) => s !== setting && s.path.length > depth && setting.path.every((seg, i) => s.path[i] === seg))
    .filter((s) => s.kind !== "group" && (s.kind !== "list" || s.value !== "") && !(isIndex(s.path[s.path.length - 1] ?? "") && all.some((p) => p.kind === "list" && p.value !== "" && p.path.length === s.path.length - 1 && p.path.every((seg, i) => s.path[i] === seg))))
    .map((s) => `${settingName({ ...s, path: s.path.slice(depth) })} = ${s.value}`)
    .join(", ");
}

const NUMBER_RE = /^[+-]?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?$/;
const WORD_LITERAL_RE = /^(?:true|false|null)$/;

/**
 * The text that puts `value` where a setting's value stands, in that file's own way of writing it:
 * a text stays in its quotes, a number stays bare.
 */
export function writeSettingValue(
  setting: Setting,
  value: string,
  format: SettingsFormat,
): { readonly ok: true; readonly text: string } | { readonly ok: false; readonly error: string } {
  const literal = NUMBER_RE.test(value) || WORD_LITERAL_RE.test(value);
  const { quote } = setting;
  if (format === "code") return writeCodeValue(setting, value);
  if (format === "json") return { ok: true, text: quote === "" && literal ? value : JSON.stringify(value) };
  if (quote === '"') {
    return { ok: true, text: `"${format === "ini" ? value : value.replace(/\\/g, "\\\\").replaceAll('"', '\\"')}"` };
  }
  if (quote === "'") {
    if (!value.includes("'")) return { ok: true, text: `'${value}'` };
    return format === "yaml" ? { ok: true, text: `'${value.replaceAll("'", "''")}'` } : { ok: true, text: JSON.stringify(value) };
  }
  switch (format) {
    case "toml":
      return { ok: true, text: literal && value !== "null" ? value : JSON.stringify(value) };
    case "yaml":
      return { ok: true, text: value === "" || /^[\s\-?:,[\]{}#&*!|>'"%@`]|:(?:\s|$)|\s#|\s$/.test(value) ? JSON.stringify(value) : value };
    case "env":
      return { ok: true, text: /[\s#"'$`]/.test(value) ? JSON.stringify(value) : value };
    default:
      return { ok: true, text: value };
  }
}

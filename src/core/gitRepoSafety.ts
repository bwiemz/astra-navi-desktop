import { constants, type Dirent, type Stats } from "node:fs";
import * as disk from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";
import { isNetworkPath, leadsToAnotherMachineSync } from "./pathIdentity.ts";

/**
 * Git and the folders she may write in.
 *
 * Git reads settings from the repository it is run in, and some of those settings name a
 * program for git to run: `core.fsmonitor` on every `git status`, `diff.external` and diff
 * drivers on `git diff`, filters on anything that compares files, `gpg.program` on a log
 * that shows signatures, hooks, and more. She may write in her own folder without asking,
 * and text she has read can tell her what to write, so a repository there is input someone
 * else may have shaped. Three things follow, and this file holds the pieces:
 *
 * - a change to git's own files (`isGitControlPath`) is asked about every time;
 * - a git command counts as only looking only when the repository it acts on names no
 *   program for it (`gitRepositoryRunsPrograms`), which fails closed;
 * - every command she runs is given settings that outrank the repository's
 *   (`withGitSafetySettings`), for what the environment can switch off.
 */

/** Names git treats as its own, compared the way Windows and macOS file systems compare them. */
const GIT_CONTROL_NAMES = new Set([".git", ".gitmodules", ".gitattributes"]);
/** The Windows short names git itself refuses for those (8.3 names and git's hashed forms). */
const GIT_CONTROL_SHORT_NAMES = /^(?:git~\d+|gitmod~\d+|gi7eba~\d+|gitatt~\d+|gi7d29~\d+)$/;
/** Characters macOS ignores in a name (zero-width joiners and the like), so ".g" + U+200C + "it" is ".git" there. */
const IGNORED_IN_NAMES = new RegExp("[\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff]", "g");

/** A path component as the most forgiving file system would see it. */
function normalizedName(component: string): string {
  let name = component.normalize("NFC").replace(IGNORED_IN_NAMES, "");
  // NTFS: `name::$INDEX_ALLOCATION` is the folder `name`, and trailing dots and spaces go.
  const colon = name.indexOf(":");
  if (colon !== -1) name = name.slice(0, colon);
  let end = name.length;
  while (end > 0 && (name[end - 1] === "." || name[end - 1] === " ")) end -= 1;
  return name.slice(0, end).toLowerCase();
}

/**
 * What bash makes of a sequence brace body (`a..e`, `1..10`, `01..10..2`, `-..0`), or null
 * when it is no sequence (bash leaves the braces as they are), or "too many".
 */
function braceSequence(body: string, limit: number): string[] | null | "too many" {
  const match = /^(-?\d+|[^\d.]|.)\.\.(-?\d+|[^\d.]|.)(?:\.\.(-?\d+))?$/s.exec(body);
  if (!match) return null;
  const [, from = "", to = "", by] = match;
  const step = Math.abs(Number(by ?? "1")) || 1;
  const out: string[] = [];
  if (/^-?\d+$/.test(from) && /^-?\d+$/.test(to)) {
    const a = Number(from);
    const b = Number(to);
    if (Math.abs(b - a) / step >= limit) return "too many";
    const padded = /^-?0\d/.test(from) || /^-?0\d/.test(to);
    const width = Math.max(from.length, to.length);
    for (let n = a; a <= b ? n <= b : n >= b; n += a <= b ? step : -step) {
      const text = String(Math.abs(n));
      out.push(`${n < 0 ? "-" : ""}${padded ? text.padStart(width - (n < 0 ? 1 : 0), "0") : text}`);
    }
    return out;
  }
  if (from.length !== 1 || to.length !== 1 || /\d/.test(from) !== /\d/.test(to)) return null;
  const a = from.charCodeAt(0);
  const b = to.charCodeAt(0);
  if (Math.abs(b - a) / step >= limit) return "too many";
  for (let n = a; a <= b ? n <= b : n >= b; n += a <= b ? step : -step) {
    out.push(String.fromCharCode(n));
  }
  return out;
}

/** The names a word's braces expand to (`.g{i,x}t` is `.git` and `.gxt`); null when there are too many. */
function braceExpansions(text: string, limit = 64): string[] | null {
  // The first `{` whose partner encloses a comma or `..` at its own level.
  for (let open = text.indexOf("{"); open !== -1; open = text.indexOf("{", open + 1)) {
    let depth = 0;
    const commas: number[] = [];
    let close = -1;
    for (let i = open; i < text.length; i += 1) {
      const char = text[i];
      if (char === "{") depth += 1;
      else if (char === "}") {
        depth -= 1;
        if (depth === 0) {
          close = i;
          break;
        }
      } else if (char === "," && depth === 1) commas.push(i);
    }
    if (close === -1) return [text];
    const body = text.slice(open + 1, close);
    const head = text.slice(0, open);
    const tail = text.slice(close + 1);
    let parts: string[];
    if (commas.length > 0) {
      parts = [];
      let from = open + 1;
      for (const comma of [...commas, close]) {
        parts.push(text.slice(from, comma));
        from = comma + 1;
      }
    } else {
      const sequence = braceSequence(body, limit);
      if (sequence === "too many") return null;
      if (sequence === null) continue;
      parts = sequence;
    }
    const out: string[] = [];
    for (const part of parts) {
      const rest = braceExpansions(`${head}${part}${tail}`, limit);
      if (rest === null) return null;
      out.push(...rest);
      if (out.length > limit) return null;
    }
    return out;
  }
  return [text];
}

/** Whether a bracket expression's body (`!x`, `a-z`, `[:alpha:]`) admits `char`. */
function bracketAdmits(body: string, char: string): boolean {
  let negated = false;
  let i = 0;
  if (body[0] === "!" || body[0] === "^") {
    negated = true;
    i = 1;
  }
  let hit = false;
  while (i < body.length) {
    if (body[i] === "[" && (body[i + 1] === ":" || body[i + 1] === "=" || body[i + 1] === ".")) {
      const kind = body[i + 1] ?? "";
      const close = body.indexOf(`${kind}]`, i + 2);
      if (close === -1) return true;
      const name = body.slice(i + 2, close);
      const classes: Record<string, RegExp> = {
        alpha: /[a-z]/i, alnum: /[a-z0-9]/i, digit: /[0-9]/, lower: /[a-z]/, upper: /[A-Z]/,
        xdigit: /[0-9a-f]/i, punct: /[!-/:-@[-`{-~]/, space: /\s/, blank: /[ \t]/,
      }; // prettier-ignore
      const test = kind === ":" ? classes[name] : undefined;
      // An unknown class, an equivalence class or a collating symbol: anything, to be safe.
      if (test === undefined || test.test(char)) hit = true;
      i = close + 2;
      continue;
    }
    const first = body[i] ?? "";
    if (body[i + 1] === "-" && i + 2 < body.length) {
      const last = body[i + 2] ?? "";
      if (char.toLowerCase() >= first.toLowerCase() && char.toLowerCase() <= last.toLowerCase()) {
        hit = true;
      }
      i += 3;
      continue;
    }
    if (first.toLowerCase() === char.toLowerCase()) hit = true;
    i += 1;
  }
  return negated ? !hit : hit;
}

/**
 * Whether the shell wildcard `pattern` (`*`, `?`, `[...]`, no braces) can match `name`,
 * letters compared without case. Linear in practice: the usual two-pointer match that only
 * goes back to the last `*`.
 */
function wildcardMatches(pattern: string, name: string): boolean {
  let p = 0;
  let n = 0;
  let star = -1;
  let starName = 0;
  while (n < name.length) {
    const char = pattern[p];
    if (char === "*") {
      star = p;
      starName = n;
      p += 1;
      continue;
    }
    let step = 0;
    let ok = false;
    if (char === "?") {
      ok = true;
      step = 1;
    } else if (char === "[") {
      let close = pattern.indexOf("]", p + 2);
      // A `]` that closes a `[:class:]` is not the end of the expression.
      while (close !== -1 && /\[[:=.][^\]]*$/.test(pattern.slice(p + 1, close))) {
        close = pattern.indexOf("]", close + 1);
      }
      if (close === -1) {
        ok = (name[n] ?? "") === "[";
        step = 1;
      } else {
        ok = bracketAdmits(pattern.slice(p + 1, close), name[n] ?? "");
        step = close - p + 1;
      }
    } else if (char !== undefined) {
      ok = char.toLowerCase() === (name[n] ?? "").toLowerCase();
      step = 1;
    }
    if (ok) {
      p += step;
      n += 1;
    } else if (star !== -1) {
      p = star + 1;
      starName += 1;
      n = starName;
    } else {
      return false;
    }
  }
  while (pattern[p] === "*") p += 1;
  return p >= pattern.length;
}

/** Git's own names (and git's own short name for `.git`), as a wildcard could reach them. */
const GIT_CONTROL_CANDIDATES = [...GIT_CONTROL_NAMES, "git~1"];

/** True for a name (braces already expanded) that is, or as a wildcard could be, one of git's own. */
function isGitControlComponent(component: string): boolean {
  const name = normalizedName(component);
  if (GIT_CONTROL_NAMES.has(name) || GIT_CONTROL_SHORT_NAMES.test(name)) return true;
  // A wildcard reaches a name starting with "." only when it starts with one itself.
  if (!/[*?[]/.test(component) || !component.startsWith(".")) return false;
  return GIT_CONTROL_CANDIDATES.some((candidate) => wildcardMatches(component, candidate));
}

/**
 * True when a path is, or is inside, one of git's own files: a `.git` folder or file (a
 * file named `.git` points git at a folder of settings elsewhere), `.gitmodules` or
 * `.gitattributes`. Writing there can make git run a program the next time it is used.
 * Wildcards that could name one count as naming it.
 */
export function isGitControlPath(path: string): boolean {
  // Braces first, over the whole word, as bash does: a group may hold a `/` (`{x/.g,y}it`).
  // A backslash among braces changes what they make (`\\,`); that is not modelled.
  if (path.includes("{") && path.includes("\\")) return true;
  const alternatives = path.includes("{") ? braceExpansions(path) : [path];
  if (alternatives === null) return true;
  return alternatives.some((alternative) => namesGitControlPart(alternative));
}

/** `isGitControlPath` for a path whose braces are expanded. */
function namesGitControlPart(path: string): boolean {
  return path
    .split(/[\\/]+/)
    .some((component) => component !== "" && isGitControlComponent(component));
}

// ---------- settings that run a program ----------

const BOOLEAN = /^(?:true|yes|on|false|no|off|[+-]?\d+)?$/i;

function truthy(value: string | null): boolean {
  if (value === null) return true;
  return !/^(?:false|no|off|0+|)$/i.test(value.trim());
}

/**
 * The setting, in words, when a git setting names a program for git to run (or a file for
 * it to write) during status, diff, log or show; otherwise null. `key` is as git spells it
 * (`section.subsection.name`); `value` null is a key given without a value.
 */
export function gitSettingRunsProgram(key: string, value: string | null): string | null {
  const firstDot = key.indexOf(".");
  const lastDot = key.lastIndexOf(".");
  if (firstDot <= 0 || lastDot === key.length - 1) return null;
  const section = key.slice(0, firstDot).toLowerCase();
  const name = key.slice(lastDot + 1).toLowerCase();
  const sub = firstDot === lastDot ? null : key.slice(firstDot + 1, lastDot);
  const shown = `${section}.${sub === null ? "" : `${sub}.`}${name}`;
  const given = value !== null && value.trim() !== "";
  switch (section) {
    case "core":
      if (sub !== null) return null;
      if (name === "fsmonitor") return value !== null && !BOOLEAN.test(value.trim()) ? shown : null;
      if (name === "pager" || name === "sshcommand") return given ? shown : null;
      return null;
    case "diff":
      if (sub === null) return name === "external" && given ? shown : null;
      return name === "command" || name === "textconv" ? shown : null;
    case "filter":
      return sub !== null && (name === "clean" || name === "smudge" || name === "process")
        ? shown
        : null;
    case "gpg":
      return name === "program" || name === "defaultkeycommand" ? shown : null;
    case "log":
      return sub === null && name === "showsignature" && truthy(value) ? shown : null;
    case "pager":
      return sub === null && value !== null && !BOOLEAN.test(value.trim()) ? shown : null;
    case "hook":
      return sub !== null && name === "command" ? shown : null;
    case "extensions":
      return name === "partialclone" && given ? `${shown} (a partial clone fetches)` : null;
    case "remote":
      return sub !== null && name === "promisor" && truthy(value)
        ? `${shown} (a partial clone fetches)`
        : null;
    case "trace2":
      return /target$/.test(name) && given ? shown : null;
    default:
      return null;
  }
}

/**
 * True for a setting that may not be changed unasked: one that runs a program, or one that
 * decides where git looks for more settings or for hooks.
 */
export function isSensitiveGitSetting(key: string): boolean {
  const lower = key.toLowerCase();
  return (
    gitSettingRunsProgram(key, "a program") !== null ||
    gitSettingRunsProgram(key, null) !== null ||
    /^include\.path$/.test(lower) ||
    /^includeif\..+\.path$/s.test(lower) ||
    /^core\.(?:hookspath|worktree|fsmonitor)$/.test(lower) ||
    /^hook\./.test(lower) ||
    /^extensions\./.test(lower)
  );
}

// ---------- reading a config file the way git does ----------

export interface GitSetting {
  key: string;
  value: string | null;
}

class ConfigSyntaxError extends Error {}

/**
 * Splits git config text into its settings. Follows git's own parser (config.c): sections
 * `[name]`, `[name "sub"]` and `[name.sub]`, a setting on the same line as its section,
 * quotes, backslash escapes and line continuation, `#` and `;` comments. Text git would
 * refuse throws, and the caller fails closed.
 */
export function parseGitConfig(text: string): GitSetting[] {
  // Git skips a byte order mark at the start.
  const input = text.replace(/^\ufeff/, "").replace(/\r\n/g, "\n");
  const settings: GitSetting[] = [];
  let i = 0;
  let section: string | null = null;
  const next = (): string => {
    if (i >= input.length) {
      i += 1;
      return "\n";
    }
    const char = input[i] ?? "\n";
    i += 1;
    return char;
  };
  const isKeyChar = (char: string): boolean => /^[A-Za-z0-9-]$/.test(char);

  const parseSection = (): string => {
    let name = "";
    for (;;) {
      if (i >= input.length) throw new ConfigSyntaxError("unterminated section");
      const char = next();
      if (char === "]") return name;
      if (char === " " || char === "\t") {
        let c = next();
        while (c === " " || c === "\t") c = next();
        if (c !== '"') throw new ConfigSyntaxError("bad subsection");
        let sub = "";
        for (;;) {
          let s = next();
          if (s === "\n") throw new ConfigSyntaxError("bad subsection");
          if (s === '"') break;
          if (s === "\\") {
            s = next();
            if (s === "\n") throw new ConfigSyntaxError("bad subsection");
          }
          sub += s;
        }
        if (next() !== "]") throw new ConfigSyntaxError("bad subsection");
        return `${name}.${sub}`;
      }
      if (!isKeyChar(char) && char !== ".") throw new ConfigSyntaxError("bad section");
      name += char.toLowerCase();
    }
  };

  const parseValue = (): string => {
    let value = "";
    let quote = false;
    let comment = false;
    let spaces = 0;
    for (;;) {
      let char = next();
      if (char === "\n") {
        if (quote) throw new ConfigSyntaxError("unterminated quote");
        return value;
      }
      if (comment) continue;
      if ((char === " " || char === "\t") && !quote) {
        if (value.length > 0) spaces += 1;
        continue;
      }
      if (!quote && (char === ";" || char === "#")) {
        comment = true;
        continue;
      }
      value += " ".repeat(spaces);
      spaces = 0;
      if (char === "\\") {
        char = next();
        if (char === "\n") continue;
        const escaped: Record<string, string> = { t: "\t", b: "\b", n: "\n", "\\": "\\", '"': '"' };
        const plain = escaped[char];
        if (plain === undefined) throw new ConfigSyntaxError("bad escape");
        value += plain;
        continue;
      }
      if (char === '"') {
        quote = !quote;
        continue;
      }
      value += char;
    }
  };

  while (i < input.length) {
    const char = next();
    if (char === "\n" || char === " " || char === "\t" || char === "\f" || char === "\v") continue;
    if (char === "#" || char === ";") {
      while (i < input.length) {
        if (next() === "\n") break;
      }
      continue;
    }
    if (char === "[") {
      section = parseSection();
      continue;
    }
    if (!/^[A-Za-z]$/.test(char) || section === null) throw new ConfigSyntaxError("bad line");
    let name = char;
    while (i < input.length && isKeyChar(input[i] ?? "")) name += next();
    let c = next();
    while (c === " " || c === "\t") c = next();
    let value: string | null = null;
    if (c !== "\n") {
      if (c !== "=") throw new ConfigSyntaxError("bad setting");
      value = parseValue();
    }
    settings.push({ key: `${section}.${name.toLowerCase()}`, value });
  }
  return settings;
}

// ---------- the repository a git command acts on ----------

/**
 * A Windows network or device path by its spelling (see `isNetworkPath`). Looking one up
 * would reach out to that machine (and offer it the account's sign-in), so it is never looked
 * up while a command is judged.
 */
export function isWindowsNetworkPath(path: string): boolean {
  return isNetworkPath(path);
}

/**
 * True when looking `path` up would reach another machine: a network name, or a local name a
 * link on the way turns into one (`leadsToAnotherMachineSync`). Every check below asks this
 * of a name before it is looked up, through the stand-ins for the file system that follow.
 */
function onAnotherMachine(path: string): boolean {
  return leadsToAnotherMachineSync(path);
}

/** Thrown in place of a lookup that would reach another machine; read as "could not be read". */
function refuseAnotherMachine(path: string): void {
  if (!onAnotherMachine(path)) return;
  throw Object.assign(new Error(`${path} is on another machine and is not looked at.`), {
    code: "EREMOTE",
  });
}

async function lstat(path: string): Promise<Stats> {
  refuseAnotherMachine(path);
  return disk.lstat(path);
}

async function stat(path: string): Promise<Stats> {
  refuseAnotherMachine(path);
  return disk.stat(path);
}

async function realpath(path: string): Promise<string> {
  refuseAnotherMachine(path);
  return disk.realpath(path);
}

async function readlink(path: string): Promise<string> {
  refuseAnotherMachine(path);
  return disk.readlink(path);
}

async function open(path: string, flags: number): Promise<disk.FileHandle> {
  refuseAnotherMachine(path);
  return disk.open(path, flags);
}

async function readdirEntries(path: string): Promise<Dirent[]> {
  refuseAnotherMachine(path);
  return disk.readdir(path, { withFileTypes: true });
}

/** Variables that point git at another repository than the one the folder holds. */
const REPOSITORY_VARIABLES = [
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_COMMON_DIR",
  "GIT_INDEX_FILE",
  "GIT_OBJECT_DIRECTORY",
] as const;

/** Nesting deeper than this (includes, submodules) is not followed; the command is asked about. */
const MAX_INCLUDE_DEPTH = 10;
/** Config files read for one repository, includes and all. */
const MAX_CONFIG_FILES = 32;
const MAX_SUBMODULE_DEPTH = 3;
const MAX_SUBMODULES = 64;
/** A larger index is not read; the command is asked about. */
const MAX_INDEX_BYTES = 256 * 1024 * 1024;

type Found = string | null;

const UNREADABLE = "settings that could not be read";

export async function readSmallFile(path: string, limit = 1 << 20): Promise<Buffer> {
  // Opened without waiting (a pipe would never answer) and checked once open, so that what
  // is read is the regular file that was checked.
  const handle = await open(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size > limit) throw new Error("not a small regular file");
    return await handle.readFile();
  } finally {
    await handle.close();
  }
}

function expandUserPath(raw: string, base: string): string | null {
  if (raw === "~" || raw.startsWith("~/")) return join(homedir(), raw.slice(1));
  if (raw.startsWith("~") || raw.startsWith("%(prefix)")) return null;
  // Put after the base as it is: the system resolves `..` the way git's own lookup does.
  return isAbsolute(raw) ? raw : `${base}${sep}${raw}`;
}

/** The settings of one config file and every file it includes, or what stopped the reading. */
async function readConfigChain(
  file: string,
  depth: number,
  out: GitSetting[],
  budget: { files: number } = { files: MAX_CONFIG_FILES },
): Promise<Found> {
  if (depth > MAX_INCLUDE_DEPTH) return UNREADABLE;
  budget.files -= 1;
  if (budget.files < 0) return "more included config files than are checked";
  if (onAnotherMachine(file)) return UNREADABLE;
  let text: string;
  try {
    text = (await readSmallFile(file)).toString("utf8");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    // Git skips a config file, or an included one, that is not there.
    if (code === "ENOENT" || code === "ENOTDIR") return null;
    return UNREADABLE;
  }
  let settings: GitSetting[];
  try {
    settings = parseGitConfig(text);
  } catch {
    return UNREADABLE;
  }
  for (const setting of settings) {
    out.push(setting);
    const lower = setting.key.toLowerCase();
    if (lower === "include.path" || /^includeif\..*\.path$/s.test(lower)) {
      if (setting.value === null || setting.value === "") continue;
      const included = expandUserPath(setting.value, dirname(file));
      if (included === null) return `an include git cannot be followed to (${setting.key})`;
      const found = await readConfigChain(included, depth + 1, out, budget);
      if (found !== null) return found;
    }
  }
  return null;
}

async function exists(path: string): Promise<boolean> {
  if (onAnotherMachine(path)) return true;
  return lstat(path).then(
    () => true,
    () => false,
  );
}

/**
 * The path in a pointer file (`.git`, `commondir`) as git reads it (setup.c): the whole file,
 * with trailing CR and LF taken off and nothing else, up to a NUL byte, after `prefix`.
 * Null when git would refuse it, and when it holds a line break or bytes that are not text
 * (git would use those as they are; this does not try to).
 */
function pointerPath(bytes: Buffer, prefix: string): string | null {
  let end = bytes.length;
  while (end > 0 && (bytes[end - 1] === 0x0a || bytes[end - 1] === 0x0d)) end -= 1;
  if (!bytes.subarray(0, end).toString("latin1").startsWith(prefix)) return null;
  let body = bytes.subarray(prefix.length, end);
  const nul = body.indexOf(0);
  if (nul !== -1) body = body.subarray(0, nul);
  const text = body.toString("utf8");
  if (text === "" || /[\r\n]/.test(text) || !Buffer.from(text, "utf8").equals(body)) return null;
  return text;
}

/**
 * A pointer's target as git finds it: a relative one is put after `base` and the system
 * resolves it (`..` after a link goes where the link leads), never tidied by hand.
 */
async function pointedAt(base: string, text: string): Promise<string | null> {
  const joined = isAbsolute(text) ? text : `${base}${sep}${text}`;
  if (onAnotherMachine(joined)) return null;
  return realpath(joined).catch(() => null);
}

/**
 * The folder holding a git folder's shared parts (`commondir`, for a linked worktree), or the
 * folder itself. Null when git could not read it: git stops there, and so does the check.
 */
async function commonDirOf(gitdir: string): Promise<string | null> {
  const file = join(gitdir, "commondir");
  try {
    await stat(file);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === "ENOENT" || code === "ENOTDIR" ? gitdir : null;
  }
  const bytes = await readSmallFile(file, 4096).catch(() => null);
  if (bytes === null) return null;
  const text = pointerPath(bytes, "");
  return text === null ? null : pointedAt(gitdir, text);
}

/** True only when git would certainly take `gitdir` for a repository (setup.c, `is_git_directory`). */
async function surelyARepository(gitdir: string): Promise<boolean> {
  try {
    const head = await lstat(join(gitdir, "HEAD"));
    if (head.isSymbolicLink()) {
      if (!(await readlink(join(gitdir, "HEAD"))).startsWith("refs/")) return false;
    } else {
      const text = (await readSmallFile(join(gitdir, "HEAD"), 4096)).toString("utf8");
      if (!/^ref:\s*refs\//.test(text) && !/^[0-9a-f]{40}/i.test(text)) return false;
    }
    const common = await commonDirOf(gitdir);
    if (common === null) return false;
    return (
      (await stat(join(common, "objects"))).isDirectory() &&
      (await stat(join(common, "refs"))).isDirectory()
    );
  } catch {
    return false;
  }
}

/** The paths of the submodules a repository's index lists (entries of mode 160000). */
async function gitlinksIn(indexFile: string, hashBytes: number): Promise<string[] | "unreadable"> {
  let buf: Buffer;
  try {
    buf = await readSmallFile(indexFile, MAX_INDEX_BYTES);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === "ENOENT" ? [] : "unreadable";
  }
  if (buf.length < 12 || buf.toString("latin1", 0, 4) !== "DIRC") return "unreadable";
  const version = buf.readUInt32BE(4);
  const count = buf.readUInt32BE(8);
  if (version < 2 || version > 4) return "unreadable";
  const links: string[] = [];
  let offset = 12;
  let previous: Buffer = Buffer.alloc(0);
  try {
    for (let n = 0; n < count; n += 1) {
      const start = offset;
      const mode = buf.readUInt32BE(start + 24);
      let cursor = start + 40 + hashBytes;
      const flags = buf.readUInt16BE(cursor);
      cursor += 2;
      if (flags & 0x4000) {
        if (version < 3) return "unreadable";
        cursor += 2;
      }
      let path: Buffer;
      if (version === 4) {
        // How much of the previous path to drop, as git writes it (varint.c).
        let byte = buf.readUInt8(cursor);
        cursor += 1;
        let strip = byte & 0x7f;
        while (byte & 0x80) {
          byte = buf.readUInt8(cursor);
          cursor += 1;
          strip = (strip + 1) * 128 + (byte & 0x7f);
        }
        if (strip > previous.length) return "unreadable";
        const end = buf.indexOf(0, cursor);
        if (end === -1) return "unreadable";
        path = Buffer.concat([
          previous.subarray(0, previous.length - strip),
          buf.subarray(cursor, end),
        ]);
        offset = end + 1;
      } else {
        const end = buf.indexOf(0, cursor);
        if (end === -1) return "unreadable";
        path = buf.subarray(cursor, end);
        offset = start + ((cursor - start + path.length + 8) & ~7);
      }
      if ((mode & 0o170000) === 0o160000) links.push(path.toString("utf8"));
      previous = path;
    }
    // A split index keeps entries in a second file; that is not followed here.
    while (offset + 8 <= buf.length - hashBytes) {
      const signature = buf.toString("latin1", offset, offset + 4);
      if (signature === "link") return "unreadable";
      offset += 8 + buf.readUInt32BE(offset + 4);
    }
  } catch {
    return "unreadable";
  }
  return links;
}

interface Scan {
  seen: Set<string>;
}

/** What in one git folder (and the submodules its work tree holds) makes git run a program. */
async function scanGitDir(
  gitdir: string,
  worktree: string | null,
  depth: number,
  scan: Scan,
): Promise<Found> {
  if (onAnotherMachine(gitdir)) return UNREADABLE;
  const key = resolve(gitdir);
  if (scan.seen.has(key)) return null;
  scan.seen.add(key);
  const common = await commonDirOf(gitdir);
  if (common === null || onAnotherMachine(common)) return UNREADABLE;
  const settings: GitSetting[] = [];
  const files = new Set([
    join(common, "config"),
    join(gitdir, "config"),
    join(common, "config.worktree"),
    join(gitdir, "config.worktree"),
  ]);
  for (const file of files) {
    const found = await readConfigChain(file, 0, settings);
    if (found !== null) return found;
  }
  const hooksPaths: string[] = [];
  let objectFormat = "sha1";
  let coreWorktree: string | null = null;
  for (const { key: name, value } of settings) {
    const runs = gitSettingRunsProgram(name, value);
    if (runs !== null) return runs;
    const lower = name.toLowerCase();
    if (lower === "core.hookspath" && value) hooksPaths.push(value);
    if (lower === "extensions.objectformat" && value) objectFormat = value.toLowerCase();
    if (lower === "core.worktree" && value) coreWorktree = value;
  }
  // Hooks: git status runs `post-index-change` when it refreshes the index.
  // The usual folder is looked in even when another is set: a doubt only adds a question.
  const hookDirs: string[] = [join(common, "hooks")];
  for (const raw of new Set(hooksPaths)) {
    for (const base of [worktree, gitdir]) {
      if (base === null) continue;
      const dir = expandUserPath(raw, base);
      if (dir === null) return "core.hooksPath";
      hookDirs.push(dir);
    }
  }
  for (const dir of hookDirs) {
    if (onAnotherMachine(dir)) return "core.hooksPath";
    if (await exists(join(dir, "post-index-change"))) return "a post-index-change hook";
  }
  // Submodules: git status and git diff look inside each one that is checked out, and git
  // run there reads that submodule's own settings.
  const tree = coreWorktree === null ? worktree : await pointedAt(gitdir, coreWorktree);
  if (tree === null) return coreWorktree === null ? null : "a core.worktree that cannot be found";
  if (onAnotherMachine(tree)) return UNREADABLE;
  const links = await gitlinksIn(join(gitdir, "index"), objectFormat === "sha256" ? 32 : 20);
  if (links === "unreadable") return "an index that could not be read";
  if (links.length > MAX_SUBMODULES) return "more submodules than are checked";
  for (const link of links) {
    if (isAbsolute(link) || link.split("/").includes(".."))
      return "a submodule path git would refuse";
    const folder = join(tree, link);
    if (!(await exists(join(folder, ".git")))) continue;
    if (depth >= MAX_SUBMODULE_DEPTH) return "submodules nested too deep to check";
    const found = await repositoryAt(folder, depth + 1, scan, true);
    if (found !== null) return `${found} (in submodule ${link})`;
  }
  return null;
}

/**
 * Looks for the repository git would use from `dir` the way git finds it (setup.c): a `.git`
 * folder or file in `dir` or a folder above, or a bare repository. Everything it passes on
 * the way up is read as well, so a doubt about where git stops only makes it read more.
 */
async function repositoryAt(
  dir: string,
  depth: number,
  scan: Scan,
  onlyHere = false,
): Promise<Found> {
  if (onAnotherMachine(dir)) return UNREADABLE;
  // Git walks up from where it really is (links followed), not from the name it was given.
  const physical = await realpath(dir).catch(() => null);
  if (physical === null) return null;
  let current = physical;
  for (;;) {
    if (onAnotherMachine(current)) return UNREADABLE;
    const dotGit = join(current, ".git");
    let info;
    try {
      info = await stat(dotGit);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && code !== "ENOTDIR") return UNREADABLE;
      info = null;
    }
    if (info?.isDirectory()) {
      const found = await scanGitDir(dotGit, current, depth, scan);
      if (found !== null) return found;
      if (await surelyARepository(dotGit)) return null;
    } else if (info) {
      // A `.git` file names the git folder; git stops here whether or not it can use it.
      const bytes = await readSmallFile(dotGit, 4096).catch(() => null);
      const text = bytes === null ? null : pointerPath(bytes, "gitdir: ");
      const gitdir = text === null ? null : await pointedAt(current, text);
      if (gitdir === null) return "a .git file that cannot be read the way git reads it";
      // Git refuses a .git file that names no repository; this does not guess what it holds.
      if (!(await surelyARepository(gitdir))) return "a .git file that names no repository";
      return scanGitDir(gitdir, current, depth, scan);
    }
    // The folder may itself be a git folder (a bare repository, or inside `.git`).
    if (await exists(join(current, "HEAD"))) {
      const found = await scanGitDir(current, null, depth, scan);
      if (found !== null) return found;
    }
    if (onlyHere) return null;
    const parent = dirname(current);
    if (parent === current) return null;
    current = parent;
  }
}

/**
 * What would make a git command run in `dir` start a program, in words, or null when
 * nothing would: a setting in the repository's config (or a file it includes, or a
 * submodule's), a hook git status runs, or settings that cannot be read (then the answer
 * is never null). Only the repository's own files are read; the user's own git settings
 * (`~/.gitconfig`) are theirs, and she cannot change them without being asked.
 */
export async function gitRepositoryRunsPrograms(dir: string): Promise<string | null> {
  for (const name of REPOSITORY_VARIABLES) {
    if (process.env[name]) return `the ${name} environment variable`;
  }
  if (onAnotherMachine(dir)) return "a network folder";
  try {
    if (!(await stat(dir)).isDirectory()) return null;
  } catch {
    // Git cannot go there, so it runs nothing there.
    return null;
  }
  return repositoryAt(dir, 0, { seen: new Set() });
}

// ---------- where git keeps what it runs ----------

/** The config files git reads for a git folder (`commondir`'s, and the worktree's own). */
function configFilesOf(gitdir: string, common: string): string[] {
  return [
    ...new Set([
      join(common, "config"),
      join(gitdir, "config"),
      join(common, "config.worktree"),
      join(gitdir, "config.worktree"),
    ]),
  ];
}

/** The git folder a work tree's `.git` names (a folder, or a `.git` file), "none", or null when unreadable. */
export async function gitDirOfWorkTree(worktree: string): Promise<string | "none" | null> {
  const dotGit = join(worktree, ".git");
  let info;
  try {
    info = await stat(dotGit);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === "ENOENT" || code === "ENOTDIR" ? "none" : null;
  }
  if (info.isDirectory()) return dotGit;
  const bytes = await readSmallFile(dotGit, 4096).catch(() => null);
  const text = bytes === null ? null : pointerPath(bytes, "gitdir: ");
  return text === null ? null : pointedAt(worktree, text);
}

/** The hooks folders a repository's settings point git at (`core.hooksPath`), or null when unreadable. */
async function hooksPathsOf(gitdir: string, worktree: string | null): Promise<string[] | null> {
  const common = await commonDirOf(gitdir);
  if (common === null) return null;
  const settings: GitSetting[] = [];
  for (const file of configFilesOf(gitdir, common)) {
    if ((await readConfigChain(file, 0, settings)) !== null) return null;
  }
  const folders: string[] = [];
  for (const { key, value } of settings) {
    if (key.toLowerCase() !== "core.hookspath" || !value) continue;
    for (const base of [worktree, gitdir]) {
      if (base === null) continue;
      const folder = expandUserPath(value, base);
      if (folder === null || onAnotherMachine(folder)) return null;
      folders.push(folder);
    }
  }
  return folders;
}

/** True when `path` is `folder` or inside it, on this system's terms. */
function isWithin(path: string, folder: string): boolean {
  const fold = (text: string): string =>
    process.platform === "win32" || process.platform === "darwin" ? text.toLowerCase() : text;
  const inner = fold(resolve(path));
  const outer = fold(resolve(folder));
  return inner === outer || inner.startsWith(outer.endsWith(sep) ? outer : `${outer}${sep}`);
}

/** What makes a folder a git folder besides `HEAD` (setup.c, `is_git_directory`). */
const GIT_FOLDER_PARTS = ["objects", "refs", "commondir"] as const;

/**
 * Answers, for one judgement, whether writing at a path changes what git reads or runs; the
 * folders it looks at are remembered for the rest of that judgement.
 */
export class GitAreaCheck {
  private readonly entries = new Map<string, Promise<boolean | null>>();
  private readonly hooks = new Map<string, Promise<string[] | null>>();

  private has(dir: string, name: string): Promise<boolean | null> {
    const path = join(dir, name);
    let found = this.entries.get(path);
    if (!found) {
      found = lstat(path).then(
        () => true,
        (error: NodeJS.ErrnoException) =>
          error.code === "ENOENT" || error.code === "ENOTDIR" ? false : null,
      );
      this.entries.set(path, found);
    }
    return found;
  }

  /** Whether `dir` is a git folder once `adding` (a name about to be written into it) is there. */
  private async gitFolder(dir: string, adding: string): Promise<boolean | null> {
    const head = adding === "HEAD" ? true : await this.has(dir, "HEAD");
    if (head !== true) return head;
    for (const part of GIT_FOLDER_PARTS) {
      const there = part === adding ? true : await this.has(dir, part);
      if (there !== false) return there;
    }
    return false;
  }

  private hooksOf(worktree: string): Promise<string[] | null> {
    let found = this.hooks.get(worktree);
    if (!found) {
      found = (async () => {
        const gitdir = await gitDirOfWorkTree(worktree);
        if (gitdir === "none") return [];
        if (gitdir === null) return null;
        const folders = await hooksPathsOf(gitdir, worktree);
        if (folders === null) return null;
        return Promise.all(folders.map((folder) => realpath(folder).catch(() => folder)));
      })();
      this.hooks.set(worktree, found);
    }
    return found;
  }

  /**
   * True when a write at `path` (where it really lands, links followed) changes what git
   * reads or runs: one of git's own names (`isGitControlPath`), a place inside a folder that
   * holds a git folder's parts whatever it is called (a bare repository, the folder a `.git`
   * file or `commondir` names), or inside a hooks folder that a repository the path lies in
   * points git at. Also true when that cannot be told.
   */
  async covers(path: string): Promise<boolean> {
    if (isGitControlPath(path) || onAnotherMachine(path)) return true;
    // Writing into the folder itself (`cp -r x store`) when it is a git folder.
    if ((await this.gitFolder(resolve(path), "")) !== false) return true;
    let child = resolve(path);
    let dir = dirname(child);
    for (let step = 0; step < 512; step += 1) {
      if ((await this.gitFolder(dir, basename(child))) !== false) return true;
      const hooks = await this.hooksOf(dir);
      if (hooks === null || hooks.some((folder) => isWithin(path, folder))) return true;
      const parent = dirname(dir);
      if (parent === dir) return false;
      child = dir;
      dir = parent;
    }
    return true;
  }
}

/** `GitAreaCheck` for a single path. */
export function isInGitControlArea(path: string): Promise<boolean> {
  return new GitAreaCheck().covers(path);
}

/**
 * The hooks of the repository git would use from `dir`, by name: the files in its hooks
 * folders (`core.hooksPath`, and `hooks` in its git folder) that are not samples, and the
 * hooks its settings define (`hook.<name>.command`). For the user's eyes; empty when there
 * are none or the repository cannot be read (the command is asked about either way).
 */
export async function gitHooksIn(dir: string): Promise<string[]> {
  if (onAnotherMachine(dir)) return [];
  let current = await realpath(dir).catch(() => null);
  let gitdir: string | null = null;
  let worktree: string | null = null;
  while (current !== null) {
    const found = await gitDirOfWorkTree(current);
    if (found === null) return [];
    if (found !== "none") {
      gitdir = found;
      worktree = current;
      break;
    }
    if (await surelyARepository(current)) {
      gitdir = current;
      break;
    }
    const parent = dirname(current);
    current = parent === current ? null : parent;
  }
  if (gitdir === null) return [];
  const common = await commonDirOf(gitdir);
  const hooksPaths = await hooksPathsOf(gitdir, worktree);
  if (common === null || hooksPaths === null) return [];
  const names = new Set<string>();
  for (const folder of [join(common, "hooks"), ...hooksPaths]) {
    const entries = await readdirEntries(folder).catch(() => []);
    for (const entry of entries) {
      if (!entry.name.endsWith(".sample") && !entry.isDirectory()) names.add(entry.name);
    }
  }
  const settings: GitSetting[] = [];
  for (const file of configFilesOf(gitdir, common)) await readConfigChain(file, 0, settings);
  for (const { key } of settings) {
    const match = /^hook\.(.+)\.command$/is.exec(key);
    if (match?.[1]) names.add(match[1]);
  }
  return [...names].slice(0, 20);
}

// ---------- settings every command of hers is given ----------

/**
 * Git settings given to every command she runs, through `GIT_CONFIG_COUNT`. They outrank the
 * repository's own config and reach git run by git (submodules) and by other programs. Only
 * settings with a harmless value can be put here: `diff.external` cannot be cleared this
 * way (an empty value makes every `git diff` fail), so that one is caught by
 * `gitRepositoryRunsPrograms` and asked about instead.
 */
export const GIT_SAFETY_SETTINGS: readonly (readonly [string, string])[] = [
  ["core.fsmonitor", "false"],
  ["log.showSignature", "false"],
];

/** `env` with `GIT_SAFETY_SETTINGS` added after whatever git settings it already gives. */
export function withGitSafetySettings(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = { ...env };
  const raw = env["GIT_CONFIG_COUNT"]?.trim() ?? "";
  let count = /^\d{1,4}$/.test(raw) ? Number(raw) : 0;
  // Git refuses every command when one of the counted entries is missing; ours replace them.
  for (let n = 0; n < count; n += 1) {
    if (env[`GIT_CONFIG_KEY_${n}`] === undefined) count = 0;
  }
  for (const [key, value] of GIT_SAFETY_SETTINGS) {
    out[`GIT_CONFIG_KEY_${count}`] = key;
    out[`GIT_CONFIG_VALUE_${count}`] = value;
    count += 1;
  }
  out["GIT_CONFIG_COUNT"] = String(count);
  return out;
}

import { lstat, readFile, readlink, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";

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
  return (
    component
      .normalize("NFC")
      .replace(IGNORED_IN_NAMES, "")
      // NTFS: `name::$INDEX_ALLOCATION` is the folder `name`, and trailing dots and spaces go.
      .replace(/:.*$/s, "")
      .replace(/[. ]+$/, "")
      .toLowerCase()
  );
}

/** A shell wildcard as a regular expression, or null when the text has none. */
function wildcardPattern(text: string): RegExp | null {
  if (!/[*?[{]/.test(text)) return null;
  let source = "";
  for (let i = 0; i < text.length; i += 1) {
    const char = text[i] ?? "";
    if (char === "*") source += ".*";
    else if (char === "?") source += ".";
    else if (char === "[") {
      const close = text.indexOf("]", i + 2);
      if (close === -1) source += "\\[";
      else {
        const body = text
          .slice(i + 1, close)
          .replace(/^[!^]/, "^")
          .replace(/\\/g, "\\\\");
        source += `[${body}]`;
        i = close;
      }
    } else if (char === "{" || char === "}" || char === ",") {
      // Braces make alternatives; any letter may come from them.
      source += ".*";
    } else source += char.replace(/[.+^$()|\\]/g, "\\$&");
  }
  try {
    return new RegExp(`^${source}$`, "is");
  } catch {
    return /^/; // a pattern that cannot be read could be anything
  }
}

/** True for a name that is, or as a wildcard could be, one of git's own. */
function isGitControlComponent(component: string): boolean {
  const name = normalizedName(component);
  if (GIT_CONTROL_NAMES.has(name) || GIT_CONTROL_SHORT_NAMES.test(name)) return true;
  // A shell wildcard reaches a name starting with "." only when it starts with one itself;
  // braces are expanded before that, into any name at all.
  if (!component.startsWith(".") && !component.includes("{")) return false;
  const pattern = wildcardPattern(component);
  return (
    pattern !== null && [...GIT_CONTROL_NAMES, "git~1"].some((candidate) => pattern.test(candidate))
  );
}

/**
 * True when a path is, or is inside, one of git's own files: a `.git` folder or file (a
 * file named `.git` points git at a folder of settings elsewhere), `.gitmodules` or
 * `.gitattributes`. Writing there can make git run a program the next time it is used.
 * Wildcards that could name one count as naming it.
 */
export function isGitControlPath(path: string): boolean {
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
  const input = text.replace(/\r\n/g, "\n");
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
 * A Windows network or device path. Looking one up would reach out to that machine (and
 * offer it the account's sign-in), so it is never looked up while a command is judged.
 */
export function isWindowsNetworkPath(path: string): boolean {
  return process.platform === "win32" && /^[\\/]{2}/.test(path);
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
const MAX_SUBMODULE_DEPTH = 3;
const MAX_SUBMODULES = 64;

type Found = string | null;

const UNREADABLE = "settings that could not be read";

async function readSmallFile(path: string, limit = 1 << 20): Promise<Buffer> {
  const info = await stat(path);
  if (!info.isFile() || info.size > limit) throw new Error("not a small file");
  return readFile(path);
}

function expandUserPath(raw: string, base: string): string | null {
  if (raw === "~" || raw.startsWith("~/")) return join(homedir(), raw.slice(1));
  if (raw.startsWith("~") || raw.startsWith("%(prefix)")) return null;
  return isAbsolute(raw) ? raw : resolve(base, raw);
}

/** The settings of one config file and every file it includes, or what stopped the reading. */
async function readConfigChain(file: string, depth: number, out: GitSetting[]): Promise<Found> {
  if (depth > MAX_INCLUDE_DEPTH) return UNREADABLE;
  if (isWindowsNetworkPath(file)) return UNREADABLE;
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
      const found = await readConfigChain(included, depth + 1, out);
      if (found !== null) return found;
    }
  }
  return null;
}

async function exists(path: string): Promise<boolean> {
  if (isWindowsNetworkPath(path)) return true;
  return lstat(path).then(
    () => true,
    () => false,
  );
}

async function commonDirOf(gitdir: string): Promise<string> {
  const pointer = await readSmallFile(join(gitdir, "commondir"), 4096).catch(() => null);
  if (pointer === null) return gitdir;
  const text = pointer.toString("utf8").replace(/\n+$/, "");
  return isAbsolute(text) ? text : resolve(gitdir, text);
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
    buf = await readFile(indexFile);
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
  if (isWindowsNetworkPath(gitdir)) return UNREADABLE;
  const key = resolve(gitdir);
  if (scan.seen.has(key)) return null;
  scan.seen.add(key);
  const common = await commonDirOf(gitdir);
  if (isWindowsNetworkPath(common)) return UNREADABLE;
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
    if (isWindowsNetworkPath(dir)) return "core.hooksPath";
    if (await exists(join(dir, "post-index-change"))) return "a post-index-change hook";
  }
  // Submodules: git status and git diff look inside each one that is checked out, and git
  // run there reads that submodule's own settings.
  const tree = coreWorktree === null ? worktree : resolve(gitdir, coreWorktree);
  if (tree === null) return null;
  if (isWindowsNetworkPath(tree)) return UNREADABLE;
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
  let current = resolve(dir);
  for (;;) {
    if (isWindowsNetworkPath(current)) return UNREADABLE;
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
      let gitdir: string;
      try {
        const text = (await readSmallFile(dotGit, 4096)).toString("utf8");
        const match = /^gitdir: *(.+?)\s*$/m.exec(text);
        if (!match?.[1]) return "a .git file git cannot read";
        gitdir = isAbsolute(match[1]) ? match[1] : resolve(current, match[1]);
      } catch {
        return "a .git file git cannot read";
      }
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
  if (isWindowsNetworkPath(dir)) return "a network folder";
  try {
    if (!(await stat(dir)).isDirectory()) return null;
  } catch {
    // Git cannot go there, so it runs nothing there.
    return null;
  }
  return repositoryAt(dir, 0, { seen: new Set() });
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

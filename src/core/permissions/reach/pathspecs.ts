import { posix, relative, resolve, sep } from "node:path";
import { ANY, hasMark, locate, MAX_NAME, ONE, SET, STAR, takingOf } from "./operands.ts";
import { anyOf, fits, follow, made, plain, setAt, type Step, type Steps } from "./wildcards.ts";

/**
 * The paths git is given, with their "magic" (`:/`, `:!taxes`, `:(top,icase)Taxes`). Git
 * compares them with the whole path of a file, from the top of the repository: a name stands
 * for everything below it, a pattern only for the files whose path fits it from end to end.
 * `taxes*` so takes in all of a folder, `*axes` nothing of what is in it. What looks like a
 * pattern may be a name all the same: `taxes [2026]` is both.
 */

/** Magic that holds for every pathspec of a command (`git --icase-pathspecs`). */
export type PathspecMagic = "literal" | "glob" | "noglob" | "icase";

/** A path or pattern as git compares it, from the top of the repository. */
export interface PathPattern {
  text: string;
  /** How its wildcards are read: not at all, or with `*` going through folders or not. */
  wildcards: "none" | "through" | "within";
  ignoresCase: boolean;
}

export interface Pathspec {
  /** The path without its magic, as the shell hands it over. */
  path: string;
  fromTop: boolean;
  excludes: boolean;
  ignoresCase: boolean;
  wildcards: PathPattern["wildcards"];
  /** False when git's reading of it is not known: part of it is, or its magic is another. */
  known: boolean;
}

/** What git takes for part of a pattern. */
const WILD = /[*?[\\]/;
const MAGIC: ReadonlySet<string> = new Set(["top", "exclude", "icase", "glob", "literal", ""]);
/** The short form: signs, then a path that may have a colon in front. `:taxes` has no sign. */
const SHORT_MAGIC = /^:(?!\()([/!^"#%&',\-;<=>@_`~]*):?(.*)$/s;

/** Whether a word tells git what to leave out: nothing is read by its name. */
export function isExcludingPathspec(word: string): boolean {
  return /^:(?:\/*[!^]|\((?:[^)]*,)?\s*exclude\s*[,)])/.test(word);
}

/** Tells the words of a line that only say what git is to leave out. */
export function leftOutIn(command: string): (word: string) => boolean {
  // To any other program `:!a/../taxes` is the name of a file.
  const hasGit = /\bgit\b/i.test(command);
  return (word) => hasGit && isExcludingPathspec(word);
}

/** A command line without the pathspecs in it that say what to leave out. */
export function withoutExcludingPathspecs(command: string): string {
  const isLeftOut = leftOutIn(command);
  return command.replace(
    /(["'])([^"'\r\n]*)\1|(?<=\s)[^\s"';&|<>]+/g,
    (word, _, quoted?: string) => (isLeftOut(quoted ?? word) ? "" : word),
  );
}

export function readPathspec(
  spec: string,
  given: ReadonlySet<PathspecMagic> = new Set(),
): Pathspec {
  const plain = given.has("literal");
  const long = plain ? null : /^:\(([^)]*)\)(.*)$/s.exec(spec);
  const short = plain || long ? null : SHORT_MAGIC.exec(spec);
  const signs = short?.[1] ?? "";
  const magic = long?.[1]?.split(",").map((word) => word.trim()) ?? [];
  const said = long?.[2] ?? short?.[2] ?? spec;
  const path = process.platform === "win32" ? said.replace(/\\/g, "/") : said;
  const literal =
    plain || magic.includes("literal") || (given.has("noglob") && !magic.includes("glob"));
  const written = asGitReadsIt(path);
  return {
    path,
    fromTop: magic.includes("top") || signs.includes("/"),
    excludes: magic.includes("exclude") || /[!^]/.test(signs),
    ignoresCase: magic.includes("icase") || given.has("icase"),
    wildcards:
      literal || !WILD.test(written)
        ? "none"
        : magic.includes("glob") || given.has("glob")
          ? "within"
          : "through",
    known: !hasMark(written) && magic.every((word) => MAGIC.has(word)) && !/[^/!^]/.test(signs),
  };
}

/** What the shell takes for a wildcard reaches git as one when no name on disk fits it. */
function asGitReadsIt(path: string): string {
  return path.replaceAll(STAR, "*").replaceAll(ONE, "?").replaceAll(SET, "[");
}

/** The names a pathspec stands for, for what is done with them next (`git ls-files | xargs`). */
export function namesOf({ path, wildcards, ignoresCase }: Pathspec): string[] {
  if (ignoresCase) return [ANY];
  const text =
    wildcards === "none"
      ? path || "."
      : asGitReadsIt(path)
          .replace(/\\(.)/gs, "$1")
          .replace(/\[[^\]]*\]|[*?]/g, ANY)
          .replace(/\uE003+/g, ANY);
  return [text, `${text}/${ANY}`];
}

/** `spec` from the top of the repository, for a shell in `folder`; null when that is not known. */
export function patternOf(spec: Pathspec, folder: string, top: string): PathPattern | null {
  if (!spec.known) return null;
  const written = asGitReadsIt(spec.path);
  // From the top git takes it as it stands; else it works out `.` and `..` first.
  const text = spec.fromTop
    ? written
    : relative(top, resolve(folder, written || "."))
        .split(sep)
        .join("/");
  if (/^\.\.(?:\/|$)/.test(text)) return null;
  const wildcards = WILD.test(text) ? spec.wildcards : "none";
  // With a slash at its end a name fits only what is in a folder, and a pattern no file at all.
  const slashed = !spec.fromTop && text !== "" && /\/\.{0,2}$/.test(written);
  return { text: slashed ? `${text}/` : text, wildcards, ignoresCase: spec.ignoresCase };
}

/** The folder that everything a pattern fits is in, from the top of the repository. */
export function folderOf({ text, wildcards, ignoresCase }: PathPattern): string {
  if (ignoresCase) return ".";
  if (wildcards === "none") return text.replace(/(?<!\/)\/+$/, "") || ".";
  return posix.dirname(`${text.slice(0, text.search(WILD))}x`);
}

type Taken = "yes" | "maybe" | "no";

/** Which files of a repository a command is about, by the paths it is given. */
export interface Limits {
  /** The paths as they stand on the line. */
  words: readonly string[];
  /** Whether what is at `path` (from the top of the repository) is one of them, or in one. */
  takes(path: string, isFolder: boolean): Taken;
}

export interface LimitsFrom {
  /** The folder the command runs in; `loose` when it may be one below that. */
  folder: string;
  loose: boolean;
  top: string;
  home: string;
  magic: ReadonlySet<PathspecMagic>;
}

/** `none` is the pathspec that is meant when no path says what to take in. */
export function limitsOf(words: readonly string[], none: string, at: LimitsFrom): Limits {
  const { folder, loose, top, home, magic } = at;
  const including: Limits["takes"][] = [];
  const without: PathPattern[] = [];
  let isMistaken = false;
  const add = (word: string, given = magic): void => {
    const spec = readPathspec(word, given);
    // Where it is from a folder that is not known, or what it is, cannot be told.
    const isKnown = spec.known && (!loose || spec.fromTop);
    const pattern = isKnown ? patternOf(spec, folder, top) : null;
    // With a path outside of its repository, left out or not, git shows nothing at all.
    isMistaken ||= isKnown && !spec.fromTop && pattern === null;
    if (spec.excludes) {
      // One that is not known up front leaves nothing out, nor does one the shell acts on.
      if (pattern && !hasMark(word)) without.push(pattern);
      return;
    }
    if (pattern) including.push((path, isFolder) => takesSome(pattern, path, isFolder));
    else including.push(() => (isKnown ? "no" : "maybe"));
    // What the shell itself makes of a wildcard are names, each with all that is in it.
    if (isKnown && hasMark(word)) {
      const { path: start, rest } = locate(spec.path, spec.fromTop ? top : folder, false, home);
      const way = relative(top, start).split(sep).join("/");
      const taking = takingOf(rest, { whole: true }, spec.ignoresCase);
      including.push((path, isFolder) => {
        if (way !== "" && !path.startsWith(`${way}/`)) return "no";
        const below = way === "" ? path : path.slice(way.length + 1);
        return taking(below.split("/"), isFolder);
      });
    }
  };
  for (const word of words) add(word);
  // That one is not on the line, so the line does not say how it is read.
  if (including.length === 0) add(none, new Set());
  return {
    words: [...words, none],
    takes: (path, isFolder) => {
      if (isMistaken) return "no";
      if (without.some((pattern) => takesAll(pattern, path, isFolder))) return "no";
      let taken: Taken = "no";
      for (const takes of including) {
        const one = takes(path, isFolder);
        if (one === "yes") return one;
        if (one === "maybe") taken = one;
      }
      return taken;
    },
  };
}

const inCase = ({ ignoresCase }: PathPattern, text: string): string =>
  ignoresCase ? text.toLowerCase() : text;

/** Whether everything at `path` (from the top; a folder, or a file) fits the pattern. */
export function takesAll(pattern: PathPattern, path: string, isFolder: boolean): boolean {
  const text = inCase(pattern, pattern.text);
  const at = inCase(pattern, path);
  const inside = text.endsWith("/") ? text : `${text}/`;
  // Git compares it as a name first, whatever is in it.
  if (text === "" || at === text || (isFolder ? `${at}/` : at).startsWith(inside)) return true;
  if (pattern.wildcards === "none") return false;
  const read = stepsOf(pattern);
  if (!isFolder) return fits(read, at) === true;
  // Every file in a folder fits when the pattern ends in "anything" there or further up.
  const last = read.steps.at(-1);
  if (last?.kind !== "many" || !last.slashes || !read.exact) return false;
  return follow({ ...read, steps: read.steps.slice(0, -1) }, `${at}/`)?.ended ?? false;
}

/** Whether something at `path` fits the pattern: all of it, perhaps some of it, or nothing. */
export function takesSome(
  pattern: PathPattern,
  path: string,
  isFolder: boolean,
): "yes" | "maybe" | "no" {
  if (takesAll(pattern, path, isFolder)) return "yes";
  if (pattern.wildcards === "none" && !isFolder) return "no";
  const read = stepsOf(pattern);
  if (!isFolder) return fits(read, inCase(pattern, path)) === null ? "maybe" : "no";
  const text = inCase(pattern, pattern.text);
  const inside = `${inCase(pattern, path)}/`;
  if (text.startsWith(inside)) return "maybe";
  if (pattern.wildcards === "none") return "no";
  const followed = follow(read, inside);
  if (followed === null) return "maybe";
  return followed.next.lastIndexOf(2, read.steps.length - 1) !== -1 ||
    followed.next.lastIndexOf(1, read.steps.length - 1) !== -1
    ? "maybe"
    : "no";
}

const knownSteps = new WeakMap<PathPattern, Steps>();

/** The steps of a pattern as git reads it. */
function stepsOf(pattern: PathPattern): Steps {
  const known = knownSteps.get(pattern);
  if (known) return known;
  if (pattern.text.length > MAX_NAME) return made([anyOf(true)], false);
  const text = inCase(pattern, pattern.text);
  const within = pattern.wildcards === "within";
  const steps: Step[] = [];
  let exact = true;
  for (let i = 0; i < text.length; i += 1) {
    const char = text[i] ?? "";
    if (char === "*") {
      const before = i === 0 ? "/" : text[i - 1];
      const first = i;
      while (text[i + 1] === "*") i += 1;
      // Within folders, only `**` for a whole name goes through any number of them, or none.
      const wholeName = i > first && before === "/" && (text[i + 1] ?? "/") === "/";
      const slashFollows = i + 1 < text.length;
      steps.push(anyOf(!within || wholeName, within && wholeName && slashFollows ? 1 : 0));
    } else if (char === "?") {
      steps.push({ kind: "one", fits: (one) => !within || one !== "/" });
    } else if (char === "[") {
      const set = setAt(text, i, pattern.ignoresCase);
      if (set === null) {
        // Git makes nothing of a set that is not closed: no file fits.
        steps.push({ kind: "one", fits: () => false });
        break;
      }
      steps.push({ kind: "one", fits: (one) => set.fits(one) && !(within && one === "/") });
      exact &&= set.exact;
      i = set.end - 1;
    } else if (char === "\\") {
      i += 1;
      steps.push(plain(text[i] ?? "\\"));
    } else steps.push(plain(char));
  }
  const read = made(steps, exact);
  knownSteps.set(pattern, read);
  return read;
}

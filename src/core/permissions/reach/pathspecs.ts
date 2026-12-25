import { posix, relative, resolve, sep } from "node:path";
import { ANY, hasMark, ONE, SET, STAR } from "./operands.ts";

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

/** One step of a pattern: a character that must be there, or any number that may be. */
type Step =
  | { kind: "one"; fits: (char: string) => boolean }
  /** `skips`: as many steps after it may be left out along with it (`**` and its slash). */
  | { kind: "many"; slashes: boolean; skips: number };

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
  const steps = stepsOf(text, pattern.wildcards === "within");
  if (steps === null) return false;
  if (!isFolder) return follow(steps, at).next.has(steps.length);
  // Every file in a folder fits when the pattern ends in "anything" there or further up.
  const last = steps.at(-1);
  return last?.kind === "many" && last.slashes && follow(steps.slice(0, -1), `${at}/`).ended;
}

/** Whether something at `path` fits the pattern: all of it, perhaps some of it, or nothing. */
export function takesSome(
  pattern: PathPattern,
  path: string,
  isFolder: boolean,
): "yes" | "maybe" | "no" {
  if (takesAll(pattern, path, isFolder)) return "yes";
  if (!isFolder) return "no";
  const text = inCase(pattern, pattern.text);
  const inside = `${inCase(pattern, path)}/`;
  if (text.startsWith(inside)) return "maybe";
  if (pattern.wildcards === "none") return "no";
  const steps = stepsOf(text, pattern.wildcards === "within");
  if (steps === null) return "maybe";
  return [...follow(steps, inside).next].some((index) => index < steps.length) ? "maybe" : "no";
}

/** The steps of a pattern as git reads it; null for one that is not worked out. */
function stepsOf(pattern: string, within: boolean): Step[] | null {
  const steps: Step[] = [];
  const plain = (wanted: string): void => {
    steps.push({ kind: "one", fits: (char) => char === wanted });
  };
  for (let i = 0; i < pattern.length; i += 1) {
    const char = pattern[i] ?? "";
    if (char === "*") {
      const before = i === 0 ? "/" : pattern[i - 1];
      const first = i;
      while (pattern[i + 1] === "*") i += 1;
      // Within folders, only `**` for a whole name goes through any number of them, or none.
      const wholeName = i > first && before === "/" && (pattern[i + 1] ?? "/") === "/";
      const slashFollows = i + 1 < pattern.length;
      steps.push({
        kind: "many",
        slashes: !within || wholeName,
        skips: within && wholeName && slashFollows ? 1 : 0,
      });
    } else if (char === "?") {
      steps.push({ kind: "one", fits: (one) => !within || one !== "/" });
    } else if (char === "[") {
      const end = pattern.indexOf("]", i + 2);
      const inner = end === -1 ? "" : pattern.slice(i + 1, end);
      const set = /^[!^]?[^[\]\\]+$/.test(inner) ? charactersIn(inner) : null;
      if (set === null) return null;
      steps.push({ kind: "one", fits: (one) => set.test(one) && !(within && one === "/") });
      i = end;
    } else if (char === "\\") {
      i += 1;
      plain(pattern[i] ?? "\\");
    } else plain(char);
  }
  return steps;
}

function charactersIn(inner: string): RegExp | null {
  try {
    return new RegExp(`^[${inner.replace(/^!/, "^")}]$`, "s");
  } catch {
    return null;
  }
}

/**
 * Follows `text` from its start: which steps may come `next` (their number when none is left),
 * and whether the steps had `ended` there or before.
 */
function follow(
  steps: readonly Step[],
  text: string,
): { next: ReadonlySet<number>; ended: boolean } {
  /** `many` may stand for nothing at all, and only then for what it skips as well. */
  const reach = (into: Set<number>, index: number, taken = false): void => {
    into.add(index);
    const step = steps[index];
    if (step?.kind !== "many") return;
    reach(into, index + 1);
    if (step.skips > 0 && !taken) reach(into, index + 1 + step.skips);
  };
  let next = new Set<number>();
  reach(next, 0);
  let ended = next.has(steps.length);
  for (const char of text) {
    const after = new Set<number>();
    for (const index of next) {
      const step = steps[index];
      if (step?.kind === "one" && step.fits(char)) reach(after, index + 1);
      else if (step?.kind === "many" && (step.slashes || char !== "/")) reach(after, index, true);
    }
    next = after;
    ended ||= next.has(steps.length);
  }
  return { next, ended };
}

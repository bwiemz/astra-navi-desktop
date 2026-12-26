import { realpathSync } from "node:fs";
import { dirname, isAbsolute, resolve } from "node:path";
import { nameOnAnotherMachineSync } from "../../pathIdentity.ts";
import type { Limits } from "./pathspecs.ts";
import { anyOf, fits, made, plain, setAt, type Step } from "./wildcards.ts";

/**
 * What a command names, compared with the places the user keeps private.
 *
 * A word is a string in which some characters stand for what the running shell fills in (`*`,
 * a variable). They come from Unicode's private use area, so no real path is mistaken for one:
 * a line that has such characters of its own loses them before it is read.
 */

/** `*`, `?` and the `[` of a set, where the shell acts on them. */
export const STAR = "\uE000";
export const ONE = "\uE001";
export const SET = "\uE002";
/** Any text at all, slashes included: a variable, a command's output, a name from a pipe. */
export const ANY = "\uE003";
/** A name from a folder that was itself looked through: nothing private is left in it. */
export const SEEN = "\uE004";
/** `{` where the shell acts on it, and where the shell takes one word for two. */
export const BRACE = "\uE005";
export const SPLIT = "\uE006";
/** Around a number: any name of a list that git prints, by the number that list has on this line. */
export const LISTED = "\uE007";

const MARK = /[\uE000-\uE007]/;
const MARKS = /[\uE000-\uE007]/g;
export const FROM_LIST = /\uE007(\d+)\uE007/g;

/** The line without characters that could pass for one of the marks. */
export function withoutMarks(line: string): string {
  return line.replace(MARKS, "\uFFFD");
}

export function hasMark(word: string): boolean {
  return MARK.test(word);
}

/** Whether a word is not all known, but only for wildcards the shell acts on. */
export function isPattern(word: string): boolean {
  return hasMark(word) && !hasMark(word.replace(/[\uE000-\uE002]/g, ""));
}

/** Something a command reads, as the command names it. */
export interface Operand {
  text: string;
  /** Everything below it is read as well, not only the file itself. */
  whole?: boolean;
  /** Of a folder, the names in it are shown. */
  lists?: boolean;
  /** How many levels below it are read; all of them when left out. */
  maxDepth?: number;
  /** True when the command names it but may well not read it. */
  unsure?: boolean;
  /** The folder it is relative to, when that is not the one the shell is in. */
  from?: string;
  /** True when it may just as well be relative to a folder below that one. */
  loose?: boolean;
  /** The links below it are gone through as well. */
  followsLinks?: boolean;
  /** The top folder of the repository, when it is git that reads. */
  repository?: string;
  /** The files the repository is told to ignore are read as well. */
  ignored?: boolean;
  /** The program itself leaves out what git is told to ignore. */
  notIgnored?: true;
  /** Only what is in a repository inside of this one counts. */
  inModules?: true;
  /** Names of folders that are left out with all that is in them, wherever below it they are. */
  skips?: readonly string[];
  /** The last name on the way to it, which a wildcard stands for, is left out like them. */
  skipsNamed?: true;
  /** Of what is below it, only this is read (`'*.txt'`, `:!taxes`). */
  limits?: Limits;
  /** What git shows: it is git that knows which files that is, whatever is on disk. */
  shown?: GitShown;
}

/**
 * What git is asked for names. The words of the line being judged come into it only as what is
 * written behind the `=` of a flag, as a revision or as a path: git writes files too
 * (`--output=notes.txt`), so none of them may be read as a flag.
 */
export interface GitQuestion {
  /** The command and its flags, with the revisions where the line has them (`a --not b`). */
  words: readonly (string | { revision: string })[];
  /** The paths it is kept to; "private" for those the user's rules name, and no others. */
  paths: readonly string[] | "private";
  /** The paths the line itself keeps it to, for when git is not given the private ones. */
  within?: readonly string[];
}

/** A git command that says only the names of files. */
export interface GitNames extends GitQuestion {
  /** The folder it runs in. */
  folder: string;
  /** The folder its names are given from. */
  from: string;
  /** Where the repository is when the command line says so (`--git-dir`). */
  gitDir?: string;
  /** True when git making nothing of it (there is no such revision) says enough. */
  mayFail?: boolean;
}

/** What a line names in a repository (`v1`, `HEAD:app`), of which git has to say what it is. */
export interface GitObjects {
  /** The names, each without the path behind it. */
  words: readonly string[];
  /** Git commands that print the ids of what the line takes together (`--tags`). */
  lists: readonly (readonly string[])[];
  /** The folder git runs in, and where the repository is when the line says so. */
  folder: string;
  gitDir?: string;
}

/** Like `log`, but newer versions of git run it only with a flag that says so, or not at all. */
export const WHATCHANGED = "whatchanged";

/** A git command as it can be given by itself. */
export interface GitLine {
  /** Where to go first, from the folder a command starts in; empty when it is that one. */
  folder: string;
  words: readonly string[];
}

/** What a git command shows, by the names git has for the files. */
export interface GitShown {
  /** Which files it shows with everything as it is now: those that one of these names. */
  now: readonly GitNames[];
  /**
   * What it may show by the time it runs, when the commands before it on the line may have changed
   * that; left out when they cannot have.
   */
  later?: readonly GitNames[];
  /** False when `now` may name more than is shown. */
  sure: boolean;
  /**
   * What it shows where there is no repository: nothing, the files on disk that it is given, or
   * what is not known, as the line may make one first.
   */
  elsewhere: "nothing" | "files" | "unknown";
  /**
   * It shows nothing beyond what is judged by its name when each of these is a commit of the
   * history she is in: any other may be a private folder itself, whose files have other names.
   */
  unlessCommits?: GitObjects;
  /** To be given again with what it is to leave out; null when it takes no paths. */
  command: GitLine | null;
}

/** An operand on disk: a folder or file that is known, then the names still to be matched. */
export interface Target {
  path: string;
  rest: readonly string[];
}

/** `~` as the shell writes it out; one that was quoted has something in front of it. */
export function writtenOut(word: string, home: string): string {
  return word === "~" || word.startsWith("~/") ? home + word.slice(1) : word;
}

/** The system opens no file or folder by a longer path. */
export const MAX_PATH_LENGTH = process.platform === "win32" ? 32_767 : 4_096;

/** Where a folder is with no link on the way to it: what a program takes it for that is in it. */
export function physical(folder: string): string {
  if (folder.length > MAX_PATH_LENGTH || nameOnAnotherMachineSync(folder) !== null) return folder;
  try {
    return realpathSync.native(folder);
  } catch {
    return folder;
  }
}

/**
 * Where a program finds `text`: `link/..` is the folder above the one the link leads to. The
 * shell's own `cd`, the paths git is given and all of Windows take the name before the `..`
 * away instead.
 */
function asOpened(text: string, folder: string): string {
  if (text.length > MAX_PATH_LENGTH) return resolve(folder, text);
  let at = isAbsolute(text) ? "/" : folder;
  for (const name of text.split("/")) {
    at = name === ".." ? dirname(physical(at)) : resolve(at, name);
  }
  return at;
}

/**
 * Where `text` is for a shell in `folder` (`loose`: in that folder or somewhere below it);
 * `opened` when a program is given it to open.
 */
export function locate(
  text: string,
  folder: string,
  loose: boolean,
  home: string,
  opened = false,
): Target {
  const plain = text.replace(FROM_LIST, ANY);
  const written = writtenOut(
    process.platform === "win32" ? plain.replace(/\\/g, "/") : plain,
    home,
  );
  const absolute = isAbsolute(written) || /^[A-Za-z]:\//.test(written);
  const known: string[] = [];
  let rest: string[] = loose && !absolute ? [ANY] : [];
  for (const name of written.split("/")) {
    if (rest.length === 0 && !hasMark(name)) known.push(name);
    else if (name === "..") {
      if (!rest.at(-1)?.includes(ANY)) rest.pop();
    } else if (name !== "" && name !== ".") rest.push(name);
  }
  // What follows an unknown name may be anywhere below it; `..` could undo only what is known.
  if (written.split("/").includes("..") && rest.some((name) => name.includes(ANY))) rest = [ANY];
  let start = known.join("/");
  if (absolute && (start === "" || /^[A-Za-z]:$/.test(start))) start += "/";
  if (opened && process.platform !== "win32" && known.includes("..")) {
    return { path: asOpened(start, folder), rest };
  }
  return { path: resolve(folder, start === "" ? "." : start), rest };
}

/** A pattern that is longer is not looked into. */
export const MAX_NAME = 4_096;

/** Compares a text with a name in which marks stand for what the shell fills in; null: undecided. */
function nameMatcher(name: string, ignoresCase: boolean): (text: string) => boolean | null {
  if (name.length > MAX_NAME) return () => null;
  /** In a set they stand for themselves. */
  const asWritten = name.replaceAll(STAR, "*").replaceAll(ONE, "?").replaceAll(SET, "[");
  const steps: Step[] = [];
  let exact = true;
  const one = (fitting: (char: string) => boolean): void => {
    steps.push({ kind: "one", fits: fitting });
  };
  for (let i = 0; i < name.length; i += 1) {
    const char = name[i] ?? "";
    if (char === STAR) steps.push(anyOf(false));
    else if (char === ONE) one((other) => other !== "/");
    else if (char === ANY || char === SEEN || char === BRACE || char === SPLIT) {
      steps.push(anyOf(true));
    } else if (char === SET) {
      const set = setAt(asWritten, i, ignoresCase);
      // A bracket that is never closed is one like any other character.
      if (set === null) one((other) => other === "[");
      else {
        const isKnown = set.exact && !hasMark(asWritten.slice(i + 1, set.end));
        one((other) => other !== "/" && (!isKnown || set.fits(other)));
        exact &&= isKnown;
        i = set.end - 1;
      }
    } else steps.push(plain(ignoresCase ? char.toLowerCase() : char));
  }
  const pattern = made(steps, exact);
  // `*` and `?` leave out names that begin with a dot, as the shell does.
  const leavesOutDots = /^[\uE000-\uE002]/.test(name);
  return (text) => !(leavesOutDots && text.startsWith(".")) && fits(pattern, text);
}

/** Whether a private place, given by the names on the way to it, is taken in. */
export type Taking = (below: readonly string[], placeIsFolder: boolean) => "yes" | "maybe" | "no";

/**
 * Whether what is read takes in a private place, by the names on the way to it below the
 * operand's known folder: surely, perhaps (some of it is known only as the line runs), or not.
 */
export function takingOf(
  rest: readonly string[],
  operand: Pick<Operand, "whole" | "lists">,
  ignoresCase: boolean,
): Taking {
  const written = (names: readonly string[]): string => {
    const text = names.join("/");
    return ignoresCase ? text.toLowerCase() : text;
  };
  const unknownAt = rest.findIndex((name) => name.includes(ANY));
  const known = (unknownAt === -1 ? rest : rest.slice(0, unknownAt)).map((name) =>
    nameMatcher(name, ignoresCase),
  );
  const unknown = rest[unknownAt] ?? "";
  // Up to the unknown part, and with all that follows it.
  const start = nameMatcher(unknown.slice(0, unknown.indexOf(ANY) + 1), ignoresCase);
  const tail =
    unknownAt === -1
      ? null
      : nameMatcher(rest.slice(unknownAt).join("/").split(`${ANY}/`).join(ANY), ignoresCase);
  return (below, placeIsFolder) => {
    let sure = true;
    for (const [index, name] of known.entries()) {
      // The operand goes on inside the private folder: whether that is there is not known.
      if (index === below.length) return placeIsFolder ? "maybe" : "no";
      const fitting = name(written(below.slice(index, index + 1)));
      if (fitting === false) return "no";
      sure &&= fitting === true;
    }
    if (tail !== null) {
      if (unknownAt >= below.length) return placeIsFolder ? "maybe" : "no";
      const onward = written(below.slice(unknownAt));
      if (start(onward) === false) return "no";
      if (placeIsFolder || operand.whole) return "maybe";
      return tail(onward) === false ? "no" : "maybe";
    }
    if (operand.whole) return sure ? "yes" : "maybe";
    if (below.length > rest.length) return "no";
    if (!placeIsFolder) return sure ? "yes" : "maybe";
    return operand.lists ? "maybe" : "no";
  };
}

export type ReadArg = { flag: string; value: string | null } | { operand: string };

/** Which of a program's flags take a value: letters, and long names. */
export interface FlagSpec {
  short?: string;
  /** Letters whose value, if any, is written right after them (`-U5`). */
  attached?: string;
  long?: ReadonlySet<string>;
  /**
   * Given for a program that takes `--max` for `--max-count`: the flags without a value that are
   * the beginning of one with.
   */
  complete?: ReadonlySet<string>;
}

/** The flag that takes a value and that `name` is, or is short for; else `name` itself. */
function unshortened(name: string, { long, complete }: FlagSpec): string {
  if (!long || !complete || name.length < 3 || long.has(name) || complete.has(name)) return name;
  const meant = [...long].filter((flag) => flag.startsWith(name));
  // One that could be either of two is an error.
  return meant.length === 1 ? (meant[0] ?? name) : name;
}

export class ReadArgs {
  readonly items: ReadArg[] = [];
  /** The operands after `--`; null without one. */
  afterDashes: string[] | null = null;
  private readonly known: ReadonlySet<string>;

  constructor(args: readonly string[], spec: FlagSpec) {
    this.known = spec.long ?? new Set();
    for (let i = 0; i < args.length; i += 1) {
      const arg = args[i] ?? "";
      if (this.afterDashes !== null) {
        this.afterDashes.push(arg);
        this.items.push({ operand: arg });
      } else if (arg === "--") {
        this.afterDashes = [];
      } else if (arg.startsWith("--")) {
        const equals = arg.indexOf("=");
        const flag = unshortened(arg.slice(2, equals === -1 ? undefined : equals), spec);
        if (equals !== -1) this.items.push({ flag, value: arg.slice(equals + 1) });
        else if (this.known.has(flag)) {
          i += 1;
          this.items.push({ flag, value: args[i] ?? "" });
        } else this.items.push({ flag, value: null });
      } else if (/^-\d+$/.test(arg)) {
        this.items.push({ flag: arg.slice(1), value: null });
      } else if (arg.startsWith("-") && arg.length > 1) {
        for (let at = 1; at < arg.length; at += 1) {
          const flag = arg[at] ?? "";
          const tail = arg.slice(at + 1);
          if (spec.short?.includes(flag)) {
            if (tail === "") i += 1;
            this.items.push({ flag, value: tail === "" ? (args[i] ?? "") : tail });
            break;
          }
          if (spec.attached?.includes(flag)) {
            this.items.push({ flag, value: tail === "" ? null : tail });
            break;
          }
          this.items.push({ flag, value: null });
        }
      } else this.items.push({ operand: arg });
    }
  }

  get operands(): string[] {
    return this.items.flatMap((item) => ("operand" in item ? [item.operand] : []));
  }

  /** Whether one of the flags is there; a long one may be cut short, as most programs allow. */
  has(...flags: readonly string[]): boolean {
    return this.items.some(
      (item) =>
        "flag" in item &&
        (flags.includes(item.flag) ||
          (item.flag.length > 2 &&
            !this.known.has(item.flag) &&
            flags.some((flag) => flag.startsWith(item.flag)))),
    );
  }

  /** How often one of the flags is there. */
  count(...flags: readonly string[]): number {
    return this.items.filter((item) => "flag" in item && flags.includes(item.flag)).length;
  }

  values(...flags: readonly string[]): string[] {
    return this.items.flatMap((item) =>
      "flag" in item && flags.includes(item.flag) && item.value !== null ? [item.value] : [],
    );
  }
}

/** Names of flags, written with spaces between them. */
export function flagNames(names: string): ReadonlySet<string> {
  return new Set(names.split(/\s+/).filter(Boolean));
}

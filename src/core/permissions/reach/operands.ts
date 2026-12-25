import { realpathSync } from "node:fs";
import { dirname, isAbsolute, resolve } from "node:path";
import { nameOnAnotherMachineSync } from "../../pathIdentity.ts";
import type { PathPattern } from "./pathspecs.ts";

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

const MARK = /[\uE000-\uE006]/;
const MARKS = /[\uE000-\uE006]/g;

/** The line without characters that could pass for one of the marks. */
export function withoutMarks(line: string): string {
  return line.replace(MARKS, "\uFFFD");
}

export function hasMark(word: string): boolean {
  return MARK.test(word);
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
  /** Of what is below it, only the files that fit are read (`'*.txt'`). */
  only?: PathPattern;
  /** What is left out of it (`:!taxes`). */
  without?: readonly PathPattern[];
  /** What it shows is not on disk but in what git has kept: these say which files that is. */
  kept?: readonly GitNames[];
  /** Name the files `only` takes in, for when the folders on disk leave open whether it does. */
  settledBy?: readonly GitNames[];
}

/**
 * What git is asked for names. The words of the line being judged come into it only as what is
 * written behind the `=` of a flag, as a revision or as a path: git writes files too
 * (`--output=notes.txt`), so none of them may be read as a flag.
 */
export interface GitQuestion {
  /** The command and its flags, with the revisions where the line has them (`a --not b`). */
  words: readonly (string | { revision: string })[];
  paths: readonly string[];
}

/** A git command that says only the names of the files another one shows. */
export interface GitNames extends GitQuestion {
  /** The folder it runs in. */
  folder: string;
  /** The folder its names are given from. */
  from: string;
  /** Where the repository is when the command line says so (`--git-dir`). */
  gitDir?: string;
  /** What to ask when git makes nothing of the first question; left out when that says enough. */
  otherwise?: readonly GitQuestion[];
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

/**
 * Where a program finds `text`: `link/..` is the folder above the one the link leads to. The
 * shell's own `cd`, git's paths and all of Windows take the name before the `..` away instead.
 */
function asOpened(text: string, folder: string): string {
  let at = isAbsolute(text) ? "/" : folder;
  for (const name of text.split("/")) {
    if (name === "..") {
      const isElsewhere = nameOnAnotherMachineSync(at) !== null;
      try {
        at = dirname(isElsewhere ? at : realpathSync(at));
      } catch {
        at = dirname(at);
      }
    } else at = resolve(at, name);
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
  const written = writtenOut(process.platform === "win32" ? text.replace(/\\/g, "/") : text, home);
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

const namePatterns = new Map<string, RegExp>();

function namePattern(name: string, caseInsensitive: boolean): RegExp {
  const key = `${caseInsensitive ? "i" : ""}\0${name}`;
  const known = namePatterns.get(key);
  if (known) return known;
  // `*` and `?` leave out names that begin with a dot, as the shell does.
  let source = /^[\uE000-\uE002]/.test(name) ? "(?!\\.)" : "";
  for (let i = 0; i < name.length; i += 1) {
    const char = name[i] ?? "";
    if (char === STAR) source += "[^/]*";
    else if (char === ONE) source += "[^/]";
    else if (char === ANY || char === SEEN || char === BRACE || char === SPLIT) {
      source += "[\\s\\S]*";
    } else if (char === SET) {
      const end = name.indexOf("]", i + 2);
      const inner = end === -1 ? "" : name.slice(i + 1, end);
      const plain = /^[!^]?[^[\]\\]+$/.test(inner) && !hasMark(inner);
      source += plain ? `[${inner.replace(/^!/, "^")}]` : "[^/]*";
      i = end === -1 ? name.length : end;
    } else source += char.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  }
  let pattern: RegExp;
  try {
    pattern = new RegExp(`^${source}$`, caseInsensitive ? "i" : "");
  } catch {
    pattern = /^/;
  }
  if (namePatterns.size > 500) namePatterns.clear();
  namePatterns.set(key, pattern);
  return pattern;
}

/**
 * Whether what is read takes in a private place, by the names on the way to it below the
 * operand's known folder: surely, perhaps (some of it is known only as the line runs), or not.
 */
export function takesIn(
  rest: readonly string[],
  below: readonly string[],
  placeIsFolder: boolean,
  operand: Pick<Operand, "whole" | "lists">,
  caseInsensitive: boolean,
): "yes" | "maybe" | "no" {
  for (const [index, name] of rest.entries()) {
    // The operand goes on inside the private folder: whether that is there is not known.
    if (index === below.length) return placeIsFolder ? "maybe" : "no";
    const unknownAt = name.indexOf(ANY);
    if (unknownAt === -1) {
      if (!namePattern(name, caseInsensitive).test(below[index] ?? "")) return "no";
      continue;
    }
    const onward = below.slice(index).join("/");
    if (!namePattern(name.slice(0, unknownAt + 1), caseInsensitive).test(onward)) return "no";
    if (placeIsFolder || operand.whole) return "maybe";
    const tail = rest.slice(index).join("/").split(`${ANY}/`).join(ANY);
    return namePattern(tail, caseInsensitive).test(onward) ? "maybe" : "no";
  }
  if (operand.whole) return "yes";
  if (below.length > rest.length) return "no";
  if (!placeIsFolder) return "yes";
  return operand.lists ? "maybe" : "no";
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

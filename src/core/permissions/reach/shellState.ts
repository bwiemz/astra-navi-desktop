import { dirname, parse, relative } from "node:path";
import type { ShellTree } from "../../shellTree.ts";
import type { Input } from "./fileCommands.ts";
import { ANY } from "./operands.ts";

/**
 * What is known of the shell between two commands of a line: the folders it may be in, what its
 * variables hold and which files the line has written so far; and what is known of it when it may
 * be in either of two such states.
 */

export interface Folder {
  path: string;
  /** The shell is in this folder or in one somewhere below it. */
  loose: boolean;
}

type Stack = readonly (readonly Folder[])[];

/** What is known of the shell between two commands. Never changed in place. */
export interface ShellState {
  folders: readonly Folder[];
  /** Where `cd -` goes; null before the first `cd`. */
  before: readonly Folder[] | null;
  /** Folders put aside by `pushd`, the last one on top; null when it is not known which. */
  stack: Stack | null;
  variables: ReadonlyMap<string, readonly string[]>;
  /** Those of them that have one of their values only, by which way the line went. */
  undecided: ReadonlySet<string>;
  input: Input;
  /** Files the line itself writes, with what it writes there; null when that is not known. */
  files: ReadonlyMap<string, string | null>;
  /** Folders the line itself makes. */
  made: ReadonlySet<string>;
  /** Something ran that may have made folders, or taken them away. */
  wrote: boolean;
  removed: boolean;
  /** Git ran and may have changed what it keeps. */
  gitWrote: boolean;
  /** `set -e`: the first command that fails ends the line. */
  stopsOnFailure: boolean;
  /** `shopt -s globstar` and the like: a wildcard may stand for more than it does by itself. */
  looseGlobs: boolean;
  functions: ReadonlyMap<string, ShellTree>;
}

/** How the shell is left when a command succeeds and when it fails; null when it never does. */
export interface Outcome {
  yes: ShellState | null;
  no: ShellState | null;
  /** Which of the two it will be, when that can be told. */
  expect?: "yes" | "no";
}

/** A loop or function that is being run, and the state it was left in on the way (`break`). */
export interface Frame {
  kind: "loop" | "function";
  left: ShellState | null;
}

/** What a command prints: the names in it, and all of it when the line itself says so. */
export interface Said {
  names: readonly string[];
  text: string | undefined;
  /** True when it may well be only some of the names. */
  some?: true;
}

export const NO_INPUT: Input = { piped: false, names: [ANY] };
export const UNKNOWN: Said = { names: [ANY], text: undefined };
export const NOTHING: Said = { names: [], text: "" };
export const MAX_VALUES = 32;
const MAX_FOLDERS = 16;
export const same = (state: ShellState): Outcome => ({ yes: state, no: state });
/** `$1` and what comes after it, by name. */
export const GIVEN = ["1", "2", "3", "4", "5", "6", "7", "8", "9", "@", "*"];
export const unique = (values: readonly string[]): string[] => [...new Set(values)];

/** Both lists as one; `a` itself when `b` adds nothing to it. */
export function union(a: readonly string[], b: readonly string[]): readonly string[] {
  const added = b.filter((item) => !a.includes(item));
  return added.length === 0 ? a : [...a, ...new Set(added)];
}

/** Whether a shell that may be in `folder` may then also be in `other`. */
export function takesInFolder(folder: Folder, other: Folder): boolean {
  if (folder.path === other.path) return folder.loose || !other.loose;
  return folder.loose && !/^\.\.(?:[\\/]|$)|^[A-Za-z]:/.test(relative(folder.path, other.path));
}

/** Both lists as one, no longer than `MAX_FOLDERS`; `a` itself when `b` adds nothing to it. */
export function allFolders(a: readonly Folder[], b: readonly Folder[]): readonly Folder[] {
  let all = a;
  for (const folder of b) {
    if (all.some((one) => takesInFolder(one, folder))) continue;
    all = [...all.filter((one) => !takesInFolder(folder, one)), folder];
  }
  return all.length > MAX_FOLDERS ? widened(all) : all;
}

/** The folder all of them are in (on Windows one for each drive), and any below it. */
function widened(folders: readonly Folder[]): readonly Folder[] {
  const above = new Map<string, string>();
  for (const { path } of folders) {
    const { root } = parse(path);
    let shared = above.get(root) ?? path;
    while (!takesInFolder({ path: shared, loose: true }, { path, loose: false })) {
      shared = dirname(shared);
    }
    above.set(root, shared);
  }
  return [...above.values()].map((path) => ({ path, loose: true }));
}

const isSameStack = (a: Stack | null, b: Stack | null): boolean =>
  a === b || (a?.length === b?.length && a?.every((folders, at) => folders === b?.[at]) === true);

/** What is put aside in one of two states; null when these are not as many. */
export function eitherStack(a: Stack | null, b: Stack | null): Stack | null {
  if (isSameStack(a, b)) return a;
  if (a?.length !== b?.length) return null;
  return a?.map((folders, at) => allFolders(folders, b?.[at] ?? [])) ?? null;
}

/**
 * The folder of `dirs` that `+2` or `-2` means, counted from the one the shell is in or from the
 * other end; null when there is none.
 */
export function placeInStack(stack: Stack, sign: string, count: number): number | null {
  const at = sign === "-" ? stack.length - count : count;
  return at < 0 || at > stack.length ? null : at;
}

/** What is in the files of two states; what only may be in one is not known. */
export function eitherFile(a: ShellState["files"], b: ShellState["files"]): ShellState["files"] {
  const files = new Map<string, string | null>();
  for (const path of new Set([...a.keys(), ...b.keys()])) {
    const text = a.get(path) ?? null;
    files.set(path, text === (b.get(path) ?? null) ? text : null);
  }
  return files;
}

/** Whether a round of a loop left the shell as it was, for the next one. */
export function isSettled(before: ShellState, after: ShellState): boolean {
  return (
    before.folders === after.folders &&
    before.files === after.files &&
    before.wrote === after.wrote &&
    before.removed === after.removed &&
    before.gitWrote === after.gitWrote &&
    isSameStack(before.stack, after.stack) &&
    [...after.variables].every(([name, values]) => before.variables.get(name) === values)
  );
}

/** What is known after any number of rounds of a loop, when each still changes something. */
export function afterManyRounds(before: ShellState, after: ShellState): ShellState {
  const variables = new Map(after.variables);
  for (const [name, values] of after.variables) {
    if (before.variables.get(name) !== values) variables.set(name, [ANY]);
  }
  const { folders, stack } = after;
  return {
    ...after,
    variables,
    folders: before.folders === folders ? folders : widened(folders),
    stack: isSameStack(before.stack, stack) ? stack : null,
  };
}

/** A list ends the way its last command does, in the state all of them left. */
export function withLast(state: ShellState, last: Outcome): Outcome {
  if (last.yes && last.no && last.yes !== last.no) return last;
  return {
    yes: last.yes && state,
    no: last.no && state,
    ...(last.expect ? { expect: last.expect } : {}),
  };
}

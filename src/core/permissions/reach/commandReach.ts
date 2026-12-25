import { statSync } from "node:fs";
import { dirname, parse, posix, relative } from "node:path";
import { nameOnAnotherMachineSync } from "../../pathIdentity.ts";
import { SHELL_INTERPRETER_CMDS, WRAPPER_SPECS } from "../../riskRules/shared.ts";
import {
  extractShellInterpreterScript,
  parseWrapperInvocation,
} from "../../riskRules/shellUnwrap.ts";
import { parseShell, type ShellTree } from "../../shellTree.ts";
import type { ShellWord } from "../../shellWords.ts";
import { fileReading, readsFiles, SEARCHES, type Input } from "./fileCommands.ts";
import { gitReading } from "./gitCommands.ts";
import {
  ANY,
  BRACE,
  hasMark,
  locate,
  ONE,
  SEEN,
  SET,
  SPLIT,
  STAR,
  withoutMarks,
  type Operand,
  type Target,
} from "./operands.ts";
import { isExcludingPathspec } from "./pathspecs.ts";

/**
 * What a command line reads that it does not spell out: folders gone through as a whole, files a
 * wildcard or a variable names, a repository's history; and in which folder it does so.
 *
 * The line is followed the way the shell would run it, as far as that can be known without
 * running it. Where it cannot (a `cd` that may fail, a folder held by a variable), every folder
 * the shell may then be in is kept, and what is read counts for each of them.
 */

/** One thing read, in one of the folders the shell may be in. */
export interface Lookup extends Target, Omit<Operand, "text" | "from" | "loose"> {}

/** What one command reads. */
export interface Reach {
  /** One entry for each folder the shell may be in: it is really in one of them. */
  choices: Lookup[][];
}

export interface CommandReach {
  reaches: Reach[];
  /** False when part of the line was not worked out. */
  complete: boolean;
}

interface Folder {
  path: string;
  /** The shell is in this folder or in one somewhere below it. */
  loose: boolean;
}

/** What is known of the shell between two commands. Never changed in place. */
interface ShellState {
  folders: readonly Folder[];
  /** Where `cd -` goes; null before the first `cd`. */
  before: readonly Folder[] | null;
  stack: readonly (readonly Folder[])[];
  variables: ReadonlyMap<string, readonly string[]>;
  input: Input;
  /** Folders the line itself makes. */
  made: ReadonlySet<string>;
  /** Something ran that may have made folders, or taken them away. */
  wrote: boolean;
  removed: boolean;
  /** Git ran and may have changed what it keeps. */
  gitWrote: boolean;
  /** `set -e`: the first command that fails ends the line. */
  stopsOnFailure: boolean;
  functions: ReadonlyMap<string, ShellTree>;
}

/** How the shell is left when a command succeeds and when it fails; null when it never does. */
interface Outcome {
  yes: ShellState | null;
  no: ShellState | null;
  /** Which of the two it will be, when that can be told. */
  expect?: "yes" | "no";
}

/** A loop or function that is being run, and the state it was left in on the way (`break`). */
interface Frame {
  kind: "loop" | "function";
  left: ShellState | null;
}

const NO_INPUT: Input = { piped: false, names: [ANY] };
const MAX_VALUES = 32;
const MAX_FOLDERS = 16;
const MAX_DEPTH = 10;
/** Rounds of a loop that are followed one by one before any number of them is allowed for. */
const MAX_ROUNDS = 3;
/**
 * What may be worked out for one line, counted in commands and things read, for each folder the
 * shell may be in. It is worked out in one go, so this keeps that to a few hundredths of a second.
 */
const MAX_STEPS = 4_000;

const DECLARING: ReadonlySet<string> = new Set([
  "export",
  "local",
  "readonly",
  "declare",
  "typeset",
]);
const LEAVING: ReadonlySet<string> = new Set(["exit", "return", "break", "continue"]);
/** What `set -e` ends the line for, when it fails where nothing asks whether it does. */
const ENDS_ON_FAILURE: ReadonlySet<ShellTree["kind"]> = new Set([
  "command",
  "pipeline",
  "subshell",
]);
/** Commands that print nothing unless something is wrong. */
const SILENT: ReadonlySet<string> = new Set([
  "cd", "chdir", "true", "false", ":", "unset", "read", "mapfile", "readarray", "set", "shopt",
  "test", "[", "[[", "mkdir", "touch", "sleep", ...DECLARING, ...LEAVING,
]); // prettier-ignore
const REMOVING: ReadonlySet<string> = new Set(["rm", "rmdir", "mv", "rd", "move"]);
/** What git does that may take a folder away. */
const GIT_REMOVING: ReadonlySet<string> = new Set([
  "checkout", "switch", "reset", "clean", "stash", "pull", "merge", "rebase", "rm", "mv", "worktree",
]); // prettier-ignore
/** What git does without changing anything it keeps, or on disk. */
const GIT_LOOKING: ReadonlySet<string> = new Set([
  "status", "diff", "log", "show", "grep", "rev-parse", "rev-list", "ls-files", "ls-tree", "blame",
  "describe", "cat-file", "shortlog", "diff-tree", "diff-index", "diff-files", "version", "help",
]); // prettier-ignore
/** Commands that change no files, besides the ones that only read them. */
const LOOKING: ReadonlySet<string> = new Set([
  "echo", "printf", "pwd", "test", "[", "[[", "which", "type", "date", "whoami", "uname", "sleep",
]); // prettier-ignore

export function commandReach(
  command: string,
  workspace: string,
  home: string,
  windows = process.platform === "win32",
): CommandReach {
  const reader = new LineReader(home, windows);
  const start: ShellState = {
    folders: [{ path: workspace, loose: false }],
    before: null,
    stack: [],
    variables: new Map(),
    input: NO_INPUT,
    made: new Set(),
    wrote: false,
    removed: false,
    gitWrote: false,
    stopsOnFailure: false,
    functions: new Map(),
  };
  reader.script(withoutMarks(command), start);
  reader.neverCalled();
  return { reaches: reader.reaches, complete: reader.complete };
}

const same = (state: ShellState): Outcome => ({ yes: state, no: state });

/** Both lists as one; `a` itself when `b` adds nothing to it. */
function union(a: readonly string[], b: readonly string[]): readonly string[] {
  const added = b.filter((item) => !a.includes(item));
  return added.length === 0 ? a : [...a, ...new Set(added)];
}

/** Whether a shell that may be in `folder` may then also be in `other`. */
function takesInFolder(folder: Folder, other: Folder): boolean {
  if (folder.path === other.path) return folder.loose || !other.loose;
  return folder.loose && !/^\.\.(?:[\\/]|$)|^[A-Za-z]:/.test(relative(folder.path, other.path));
}

/** Both lists as one, no longer than `MAX_FOLDERS`; `a` itself when `b` adds nothing to it. */
function allFolders(a: readonly Folder[], b: readonly Folder[]): readonly Folder[] {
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

/** What is known when the shell may be in either of two states. */
function either(a: ShellState | null, b: ShellState | null): ShellState | null {
  if (!a || !b || a === b) return a ?? b;
  const variables = new Map(a.variables);
  for (const name of new Set([...a.variables.keys(), ...b.variables.keys()])) {
    const values = union(a.variables.get(name) ?? [ANY], b.variables.get(name) ?? [ANY]);
    variables.set(name, values.length > MAX_VALUES ? [ANY] : values);
  }
  return {
    ...a,
    folders: allFolders(a.folders, b.folders),
    before: a.before && b.before ? allFolders(a.before, b.before) : (a.before ?? b.before),
    stack: a.stack.length >= b.stack.length ? a.stack : b.stack,
    variables,
    made: new Set([...a.made, ...b.made]),
    wrote: a.wrote || b.wrote,
    removed: a.removed || b.removed,
    gitWrote: a.gitWrote || b.gitWrote,
    stopsOnFailure: a.stopsOnFailure && b.stopsOnFailure,
    functions:
      a.functions === b.functions ? a.functions : new Map([...a.functions, ...b.functions]),
  };
}

/** Whether a round of a loop left the shell as it was, for the next one. */
function isSettled(before: ShellState, after: ShellState): boolean {
  return (
    before.folders === after.folders &&
    before.wrote === after.wrote &&
    before.removed === after.removed &&
    before.gitWrote === after.gitWrote &&
    [...after.variables].every(([name, values]) => before.variables.get(name) === values)
  );
}

/** What is known after any number of rounds of a loop, when each still changes something. */
function afterManyRounds(before: ShellState, after: ShellState): ShellState {
  const variables = new Map(after.variables);
  for (const [name, values] of after.variables) {
    if (before.variables.get(name) !== values) variables.set(name, [ANY]);
  }
  const { folders } = after;
  return { ...after, variables, folders: before.folders === folders ? folders : widened(folders) };
}

/** The state after a command whose success is not asked about. */
function settled({ yes, no, expect }: Outcome): ShellState | null {
  if (expect === "yes" && yes) return yes;
  if (expect === "no" && no) return no;
  return either(yes, no);
}

const unique = (values: readonly string[]): string[] => [...new Set(values)];

function verbOf(word: string): string {
  return word
    .replace(/^.*[\\/]/, "")
    .replace(/\.(?:exe|cmd|bat|com|ps1)$/i, "")
    .toLowerCase();
}

class LineReader {
  readonly reaches: Reach[] = [];
  complete = true;
  private stepsLeft = MAX_STEPS;
  private readonly known = new Set<string>();
  private readonly trees = new Map<string, ShellTree>();
  private readonly foldersThere = new Map<string, boolean | null>();
  private readonly home: string;
  private readonly windows: boolean;
  private depth = 0;
  /** The names that what ran last prints, for what reads its output. */
  private printed: readonly string[] = [ANY];
  /** All that it prints, when the line itself says so. */
  private printedText: string | undefined;
  private readonly outputs = new Map<string, readonly string[]>();
  private frames: Frame[] = [];
  /** True while a command runs only for whether it succeeds. */
  private asking = false;
  /** Functions being run, with the folders the shell was in when each was called. */
  private readonly running = new Map<ShellTree, readonly Folder[]>();
  private readonly called = new Set<ShellTree>();
  private readonly defined = new Map<ShellTree, ShellState>();

  constructor(home: string, windows: boolean) {
    this.home = home;
    this.windows = windows;
  }

  /** Runs a command line in a shell of its own; returns the names it may print. */
  script(line: string, state: ShellState): readonly string[] {
    if (this.depth >= MAX_DEPTH) {
      this.complete = false;
      return [ANY];
    }
    this.depth += 1;
    this.prints([ANY]);
    const tree = this.trees.get(line) ?? parseShell(line, this.windows);
    this.trees.set(line, tree);
    const { asking } = this;
    this.asking = false;
    // `set -e` is not handed down.
    this.apart(() => this.run(tree, { ...state, stopsOnFailure: false }));
    this.asking = asking;
    this.depth -= 1;
    return this.printed;
  }

  /** Reads the functions nothing on the line calls: what does may not have been made out. */
  neverCalled(): void {
    for (const [body, state] of this.defined) if (!this.called.has(body)) this.call(body, state);
  }

  /** Runs what is in a shell of its own: a `break` in it does not leave a loop around it. */
  private apart<T>(run: () => T): T {
    const { frames } = this;
    this.frames = [];
    const result = run();
    this.frames = frames;
    return result;
  }

  /** Runs a command that may fail without ending the line, `set -e` or not. */
  private asked<T>(run: () => T): T {
    const { asking } = this;
    this.asking = true;
    const result = run();
    this.asking = asking;
    return result;
  }

  /** Runs `body`; also returns how the shell was where `break` or `return` left it. */
  private within<T>(kind: Frame["kind"], body: () => T): { result: T; left: ShellState | null } {
    const frame: Frame = { kind, left: null };
    const { frames } = this;
    this.frames = kind === "loop" ? [...frames, frame] : [frame];
    const result = body();
    this.frames = frames;
    return { result, left: frame.left };
  }

  /** `break`, `continue`, `return`: out of a loop or function; null where there is none. */
  private leave(verb: string, times: string | undefined, state: ShellState): Outcome | null {
    const loops = this.frames.filter(({ kind }) => kind === "loop");
    const count = Math.max(1, Number(times) || 1);
    const frame =
      verb === "return"
        ? this.frames.find(({ kind }) => kind === "function")
        : loops[Math.max(0, loops.length - count)];
    if (!frame) return null;
    frame.left = either(frame.left, state);
    return { yes: null, no: null };
  }

  private call(body: ShellTree, state: ShellState): Outcome {
    this.called.add(body);
    const folders = this.running.get(body);
    if (folders) {
      // It calls itself: what it does was followed, unless it does it somewhere else each time.
      if (folders !== state.folders) this.complete = false;
      return same(state);
    }
    this.running.set(body, state.folders);
    const { result, left } = this.within("function", () => this.run(body, state));
    this.running.delete(body);
    const { yes, no } = result;
    return left ? { yes: either(yes, left), no: either(no, left) } : result;
  }

  private prints(names: readonly string[], text?: string): void {
    this.printed = names;
    this.printedText = text;
  }

  /** Runs commands of which each prints its part of what is read after them. */
  private inTurn<T>(run: (one: <R>(command: () => R) => R) => T): T {
    let names: readonly string[] = [];
    const result = run((command) => {
      this.prints([ANY]);
      const left = command();
      names = union(names, this.printed);
      return left;
    });
    this.prints(names.length > MAX_VALUES ? [ANY] : names);
    return result;
  }

  private run(tree: ShellTree, state: ShellState): Outcome {
    if (this.stepsLeft <= 0) {
      this.complete = false;
      return same(state);
    }
    const outcome = this.follow(tree, state);
    const ends = state.stopsOnFailure && !this.asking && ENDS_ON_FAILURE.has(tree.kind);
    return ends ? { ...outcome, no: null } : outcome;
  }

  private follow(tree: ShellTree, state: ShellState): Outcome {
    switch (tree.kind) {
      case "command":
        return this.simple(tree, state);
      case "not": {
        const { yes, no, expect } = this.asked(() => this.run(tree.body, state));
        const swapped = expect && (expect === "yes" ? "no" : "yes");
        return { yes: no, no: yes, ...(swapped ? { expect: swapped } : {}) };
      }
      case "function":
        this.defined.set(tree.body, state);
        this.stepsLeft -= stepsToCopy(state.functions);
        return {
          yes: { ...state, functions: new Map(state.functions).set(tree.name, tree.body) },
          no: null,
          expect: "yes",
        };
      case "and":
      case "or": {
        // Taken apart from its end, as a line may string together any number of commands.
        const chain: { kind: "and" | "or"; right: ShellTree }[] = [];
        let first: ShellTree = tree;
        while (first.kind === "and" || first.kind === "or") {
          chain.push(first);
          first = first.left;
        }
        return this.inTurn((one) => {
          let outcome = one(() => this.asked(() => this.run(first, state)));
          for (const [index, { kind, right }] of chain.reverse().entries()) {
            const next = (): Outcome =>
              kind === "and"
                ? this.andThen(outcome, right, state)
                : this.orElse(outcome, right, state);
            const isLast = index === chain.length - 1;
            outcome = one(() => (isLast ? next() : this.asked(next)));
          }
          return outcome;
        });
      }
      case "pipeline": {
        let input = state.input;
        let after = state;
        for (const stage of tree.stages) {
          this.prints([ANY]);
          const left = settled(this.apart(() => this.run(stage, { ...state, input })));
          if (left) after = this.keepDeeds(after, left);
          const text = this.printedText;
          input = { piped: true, names: this.printed, ...(text === undefined ? {} : { text }) };
        }
        return same(after);
      }
      case "list":
        return this.list(tree, state);
      case "subshell": {
        const left = settled(this.apart(() => this.run(tree.body, state)));
        return same(left ? this.keepDeeds(state, left) : state);
      }
      case "if":
        return this.inTurn((one) => {
          const asked = one(() => this.asked(() => this.run(tree.condition, state)));
          const then = one(() => this.run(tree.body, asked.yes ?? asked.no ?? state));
          const skipped = asked.no ?? asked.yes ?? state;
          const { otherwise: other } = tree;
          const otherwise = other ? one(() => this.run(other, skipped)) : same(skipped);
          if (asked.expect === "yes") return then;
          if (asked.expect === "no") return otherwise;
          return { yes: either(then.yes, otherwise.yes), no: either(then.no, otherwise.no) };
        });
      case "loop":
        return this.loop(tree, state);
      case "case":
        return this.inTurn((one) => {
          let after: ShellState | null = state;
          for (const branch of tree.branches) {
            after = either(after, settled(one(() => this.run(branch, state))));
          }
          return same(after ?? state);
        });
    }
  }

  private andThen(left: Outcome, tree: ShellTree, state: ShellState): Outcome {
    const right = this.run(tree, left.yes ?? left.no ?? state);
    if (left.yes === null || left.expect === "no") return { ...left, expect: "no" };
    const no = left.expect === "yes" ? right.no : either(left.no, right.no);
    const expect = left.expect === "yes" || right.expect === "no" ? right.expect : undefined;
    return { yes: right.yes, no, ...(expect ? { expect } : {}) };
  }

  private orElse(left: Outcome, tree: ShellTree, state: ShellState): Outcome {
    const right = this.run(tree, left.no ?? left.yes ?? state);
    if (left.no === null || left.expect === "yes") return { ...left, expect: "yes" };
    // When the left side is expected to fail and the right one ends the line, what comes after
    // runs only if the left side did succeed.
    const yes = left.expect === "no" ? (right.yes ?? left.yes) : either(left.yes, right.yes);
    const expect = left.expect === "no" || right.expect === "yes" ? right.expect : undefined;
    return { yes, no: right.no, ...(expect ? { expect } : {}) };
  }

  /** What a shell of its own leaves behind: the files it changed, not the folder it was in. */
  private keepDeeds(state: ShellState, after: ShellState): ShellState {
    const { made, wrote, removed, gitWrote } = after;
    return { ...state, made, wrote, removed, gitWrote };
  }

  private list(tree: Extract<ShellTree, { kind: "list" }>, state: ShellState): Outcome {
    return this.inTurn((one) => this.items(tree, state, one));
  }

  private items(
    tree: Extract<ShellTree, { kind: "list" }>,
    state: ShellState,
    one: (command: () => Outcome) => Outcome,
  ): Outcome {
    let now = state;
    let last: Outcome = same(state);
    let ended = false;
    for (const { tree: item, background } of tree.items) {
      // To cmd.exe `&` is only a separator.
      if (background && !this.windows) {
        const left = settled(this.apart(() => one(() => this.run(item, now))));
        now = left ? this.keepDeeds(now, left) : now;
        last = same(now);
        continue;
      }
      last = one(() => this.run(item, now));
      const next = settled(last);
      if (next === null) ended = true;
      else now = next;
    }
    return ended ? { yes: null, no: null } : tree.items.length === 1 ? last : withLast(now, last);
  }

  private loop(tree: Extract<ShellTree, { kind: "loop" }>, state: ShellState): Outcome {
    let start = state;
    if (tree.variable !== null) {
      this.scriptsOf(tree.values, state);
      const values = tree.values.flatMap((word) => this.expand(word, state));
      this.add(state, this.namedPaths(values, false));
      start = withVariable(state, tree.variable, tree.values.length === 0 ? [ANY] : values);
    }
    const { condition } = tree;
    /** How the shell is once the loop is over. */
    let after: ShellState | null = null;
    return this.inTurn((one) => {
      const round = (now: ShellState): ShellState => {
        const asked = condition
          ? one(() => this.asked(() => this.run(condition, now)))
          : { ...same(now), no: now };
        after = either(after, asked.no);
        const from = asked.yes ?? asked.no ?? now;
        const { result, left } = this.within("loop", () => one(() => this.run(tree.body, from)));
        // `continue` goes on from where it is, `break` leaves the loop there.
        after = either(after, left);
        if (asked.expect === "no" && asked.no) return now;
        return either(now, either(settled(result), left)) ?? now;
      };
      let now = start;
      // Each time round starts from where the one before left off, until that changes nothing.
      for (let rounds = 1; ; rounds += 1) {
        const next = round(now);
        if (isSettled(now, next)) return same(after ?? next);
        now = rounds >= MAX_ROUNDS ? afterManyRounds(now, next) : next;
        if (rounds > MAX_ROUNDS) return same(either(after, condition ? null : now) ?? now);
      }
    });
  }

  // ---------- words ----------

  /** Runs the command lines in a word's substitutions; what they print is the word's value. */
  private scriptsOf(words: readonly ShellWord[], state: ShellState): void {
    for (const script of words.flatMap((word) => word.scripts ?? [])) {
      this.outputs.set(script, this.script(script, { ...state, input: NO_INPUT }));
    }
  }

  private valueOf(name: string, state: ShellState): readonly string[] {
    const known = state.variables.get(name);
    if (known) return known;
    const paths = (folders: readonly Folder[] | null): readonly string[] =>
      folders?.map(({ path, loose }) => (loose ? `${path}/${ANY}` : path)) ?? [ANY];
    if (name === "HOME") return [this.home];
    if (name === "PWD") return paths(state.folders);
    if (name === "OLDPWD") return paths(state.before);
    return [ANY];
  }

  /** What a word may stand for, before the shell takes it apart. */
  private values(word: ShellWord, state: ShellState): readonly string[] {
    if (!word.dynamic) return [word.text];
    // `<(...)` is a file of its own; the commands in it were read.
    if (/^[<>]\(/.test(word.text)) return [SEEN];
    if (!word.parts) return [ANY];
    let made: readonly string[] = [""];
    for (const part of word.parts) {
      let next: readonly string[];
      if (part.kind === "text") {
        next = [this.windows ? part.text.replace(/%[^%\s]+%|![^!\s]+!/g, ANY) : part.text];
      } else if (part.kind === "wildcard") {
        next = [part.text === "*" ? STAR : part.text === "?" ? ONE : SET];
      } else if (part.kind === "brace") next = [BRACE];
      else if (part.kind === "variable") {
        const values = this.valueOf(part.name, state);
        next = part.quoted
          ? values
          : values.map((value) =>
              value
                .replace(/\s+/g, SPLIT)
                .replaceAll("*", STAR)
                .replaceAll("?", ONE)
                .replaceAll("[", SET),
            );
      } else if (part.kind === "unknown" && part.script !== undefined) {
        const said = this.outputs.get(part.script) ?? [ANY];
        next = said.length === 0 ? [""] : said;
      } else next = [ANY];
      made = made.flatMap((start) => next.map((value) => start + value));
      if (made.length > MAX_VALUES) made = [ANY];
    }
    return unique(made);
  }

  /** The arguments a word becomes. */
  private expand(word: ShellWord, state: ShellState): string[] {
    const quotedEmpty = word.text === "" && word.quoted === true;
    const made = this.values(word, state).flatMap((value) => value.split(SPLIT));
    const budget = { left: MAX_VALUES * 2 };
    return unique(made.flatMap((value) => braces(value, budget))).filter(
      (value) => value !== "" || quotedEmpty,
    );
  }

  // ---------- commands ----------

  private simple(node: Extract<ShellTree, { kind: "command" }>, state: ShellState): Outcome {
    this.stepsLeft -= state.folders.length;
    const documents = node.redirects.flatMap(({ document }) => document ?? []);
    this.scriptsOf([...node.assignments, ...node.words], state);
    this.scriptsOf(
      node.redirects.map(({ target }) => target),
      state,
    );
    for (const { scripts } of documents) for (const line of scripts) this.script(line, state);

    let local = state;
    for (const word of node.assignments) local = this.assign(word, local);
    this.prints([]);
    if (node.words.length === 0 && node.redirects.length === 0) return same(local);

    let { input } = state;
    for (const { op, target } of node.redirects) {
      if (/^<<-?$|&$/.test(op)) {
        if (op.startsWith("<<")) input = { piped: true, names: [ANY] };
        continue;
      }
      const files = this.expand(target, local);
      if (op === "<<<") {
        const text = files.length === 1 && !hasMark(files[0] ?? "") ? files[0] : undefined;
        input = {
          piped: true,
          names: files.flatMap((value) => value.split(/\s+/)),
          ...(text === undefined ? {} : { text }),
        };
        continue;
      }
      if (op.startsWith("<")) input = { piped: true, names: [ANY] };
      // Where output goes is looked at only when the line says it.
      const reads = op.startsWith("<");
      this.add(
        local,
        files.filter((text) => reads || !hasMark(text)).map((text) => ({ text })),
      );
    }
    const args = node.words.flatMap((word) => this.expand(word, local));
    this.prints(SILENT.has(verbOf(args[0] ?? "")) ? [] : [ANY]);
    const body = documents.map((document) => document.body).join("\n");
    const called = local.functions.get(args[0] ?? "");
    const outcome = called
      ? this.call(called, { ...local, input })
      : this.invoke(args, { ...local, input }, body);
    // Values set in front of a command, and its input, are gone after it.
    const back = (after: ShellState | null): ShellState | null =>
      after && {
        ...after,
        input: state.input,
        variables: after.variables === local.variables ? state.variables : after.variables,
      };
    const { yes, no, expect } = outcome;
    const left = yes === no ? back(yes) : null;
    return { yes: left ?? back(yes), no: left ?? back(no), ...(expect ? { expect } : {}) };
  }

  private assign(word: ShellWord, state: ShellState): ShellState {
    const name = /^([A-Za-z_][A-Za-z0-9_]*)(\[[^\]]*\])?(\+)?=/.exec(word.text);
    if (!name?.[1]) return state;
    this.stepsLeft -= stepsToCopy(state.variables);
    if (name[2] || name[3]) return withVariable(state, name[1], [ANY]);
    const skip = name[0].length;
    const values = this.values(word, state).map((value) =>
      value.slice(skip).replaceAll(SPLIT, " "),
    );
    return withVariable(state, name[1], values);
  }

  /** One command with its arguments; `body` is the text of a here document given to it. */
  private invoke(args: readonly string[], state: ShellState, body = ""): Outcome {
    const verb = verbOf(args[0] ?? "");
    const rest = args.slice(1);
    if (verb === "") return same(state);
    this.depth += 1;
    try {
      if (this.depth > MAX_DEPTH * 2) {
        this.complete = false;
        return same(state);
      }
      return (
        this.builtin(verb, rest, state) ??
        this.runsAnother(verb, args, state, body) ??
        this.program(verb, args, state, body)
      );
    } finally {
      this.depth -= 1;
    }
  }

  private builtin(verb: string, args: readonly string[], state: ShellState): Outcome | null {
    if (verb === "cd" || verb === "chdir") return this.changeFolder(args, state);
    if (verb === "pushd") {
      const pushed = { ...state, stack: [...state.stack, state.folders] };
      return this.changeFolder(args.length > 0 ? args : ["-"], pushed);
    }
    if (verb === "popd") {
      const back = state.stack.at(-1);
      if (!back) return same(state);
      return same({
        ...state,
        folders: back,
        before: state.folders,
        stack: state.stack.slice(0, -1),
      });
    }
    if (verb === "true" || verb === ":") return { yes: state, no: null, expect: "yes" };
    if (verb === "false") return { yes: null, no: state, expect: "no" };
    if (verb === "exit") return { yes: null, no: null };
    // Outside of a loop or function they only say so.
    if (LEAVING.has(verb)) return this.leave(verb, args[0], state) ?? same(state);
    if (DECLARING.has(verb)) {
      let after = state;
      for (const arg of args) {
        const set = /^([A-Za-z_][A-Za-z0-9_]*)(\+?)=(.*)$/s.exec(arg);
        if (set?.[1]) after = withVariable(after, set[1], [set[2] ? ANY : (set[3] ?? "")]);
      }
      return same(after);
    }
    if (verb === "unset") {
      return same(args.reduce((after, name) => withVariable(after, name, [""]), state));
    }
    if (verb === "read" || verb === "mapfile" || verb === "readarray") {
      const names = args.filter((arg) => /^[A-Za-z_]\w*$/.test(arg));
      const values =
        names.length > 1 && !state.input.names.includes(SEEN) ? [ANY] : state.input.names;
      return same(names.reduce((after, name) => withVariable(after, name, values), state));
    }
    if (verb === "set") {
      const on = args.some(
        (arg, i) => /^-[a-z]*e/.test(arg) || (arg === "errexit" && args[i - 1] === "-o"),
      );
      const off = args.some((arg) => /^\+[a-z]*e/.test(arg));
      return same(on || off ? { ...state, stopsOnFailure: on } : state);
    }
    return null;
  }

  private changeFolder(args: readonly string[], state: ShellState): Outcome {
    const named = args.filter(
      (arg) => !/^-[PLe@]+$|^--$/.test(arg) && !(this.windows && /^\/d$/i.test(arg)),
    );
    if (named.includes("-")) {
      if (state.before) return same({ ...state, folders: state.before, before: state.folders });
      const loose = state.folders.map(({ path }) => ({ path, loose: true }));
      return { yes: { ...state, folders: loose }, no: state, expect: "no" };
    }
    const next: Folder[] = [];
    let there = 0;
    let missing = 0;
    for (const text of named.length > 0 ? named : ["~"]) {
      for (const folder of state.folders) {
        const { path, rest } = locate(text, folder.path, folder.loose, this.home);
        const loose = rest.length > 0;
        next.push({ path, loose });
        const found = loose ? null : state.made.has(path) ? true : this.isFolder(path);
        if (found === true) there += 1;
        else if (found === false) missing += 1;
      }
    }
    const folders = allFolders([], next);
    const expect =
      there === next.length && !state.removed
        ? "yes"
        : missing === next.length && !state.wrote
          ? "no"
          : undefined;
    return {
      yes: { ...state, folders, before: state.folders },
      no: state,
      ...(expect ? { expect } : {}),
    };
  }

  /** Whether a folder is there; null when that was not looked up. */
  private isFolder(path: string): boolean | null {
    const known = this.foldersThere.get(path);
    if (known !== undefined) return known;
    const found =
      nameOnAnotherMachineSync(path) !== null
        ? null
        : (statSync(path, { throwIfNoEntry: false })?.isDirectory() ?? false);
    this.foldersThere.set(path, found);
    return found;
  }

  /** Programs that run a command given to them: `sudo`, `bash -c`, `xargs`, `eval`. */
  private runsAnother(
    verb: string,
    args: readonly string[],
    state: ShellState,
    body: string,
  ): Outcome | null {
    if (verb === "eval") return this.run(parseShell(args.slice(1).join(" "), this.windows), state);
    const tokens = args.map((value) => ({ value, wasQuoted: false }));
    if (SHELL_INTERPRETER_CMDS.has(verb)) {
      const fed = args.slice(1).every((arg) => arg === "-" || arg === "-s");
      const line =
        extractShellInterpreterScript(verb, tokens) ??
        (fed ? body || (state.input.text ?? "") : "");
      if (line !== "") this.script(line, state);
      else this.add(state, this.namedPaths(args, true));
      return same({ ...state, wrote: true });
    }
    const spec = WRAPPER_SPECS.get(verb);
    if (!spec) return null;
    const parsed = parseWrapperInvocation(spec, tokens);
    if (parsed.kind === "skip_cmd") return same(state);
    if (parsed.kind === "env_split") {
      const trailing = parsed.trailing.map(({ value }) => value).join(" ");
      this.script(`${parsed.splitStr} ${trailing}`, state);
      return same(state);
    }
    if (parsed.kind !== "tokens") {
      this.script(parsed.scriptStr, state);
      return same({ ...state, wrote: true });
    }
    let words = parsed.remaining.map(({ value }) => value);
    const own = args.slice(1, args.length - words.length);
    if (parsed.stoppedEarly) while (words[0]?.startsWith("-")) words = words.slice(1);
    if (verb === "xargs") return this.xargs(own, words, state);
    if (words.length === 0) return same(state);
    const outcome = this.invoke(words, this.startedIn(verb, own, state), body);
    if (verb === "command" || verb === "builtin" || verb === "time") return outcome;
    const after = settled(outcome);
    return same(after ? this.keepDeeds(state, after) : state);
  }

  /** `env -C folder`, `sudo --chdir=folder`: the command starts there. */
  private startedIn(verb: string, own: readonly string[], state: ShellState): ShellState {
    const letter = verb === "env" ? "-C" : verb === "sudo" ? "-D" : null;
    for (const [index, arg] of own.entries()) {
      const long = /^--chdir(?:=(.*))?$/s.exec(arg);
      const isShort = letter !== null && arg.startsWith(letter);
      if (!long && !isShort) continue;
      const written = long ? long[1] : arg.slice(2);
      const { yes } = this.changeFolder([written || (own[index + 1] ?? "")], state);
      return yes ?? state;
    }
    return state;
  }

  private xargs(own: readonly string[], words: readonly string[], state: ShellState): Outcome {
    if (words.length === 0) return same(state);
    const fromFile = own.some((arg) => /^(?:-a|--arg-file)/.test(arg));
    const names = fromFile ? [ANY] : state.input.names;
    let token: string | null = null;
    for (const [index, arg] of own.entries()) {
      const replace = /^(?:-I|-i|--replace=?)(.*)$/s.exec(arg);
      if (replace) token = replace[1] || (arg === "-I" ? (own[index + 1] ?? null) : "{}");
    }
    const run = token
      ? words.flatMap((word) =>
          word.includes(token) ? names.map((name) => word.split(token).join(name)) : [word],
        )
      : [...words, ...names];
    const after = settled(this.invoke(run, { ...state, input: NO_INPUT }));
    return same(after ? this.keepDeeds(state, after) : state);
  }

  private program(verb: string, args: readonly string[], state: ShellState, body: string): Outcome {
    const rest = args.slice(1);
    if (verb === "pwd") {
      this.prints(this.valueOf("PWD", { ...state, variables: new Map() }));
      return same(state);
    }
    if (verb === "git") {
      const variable = (name: string): string | undefined => state.variables.get(name)?.[0];
      const readings = state.folders.map(({ path, loose }) =>
        gitReading(rest, { folder: path, loose, home: this.home, variable, wrote: state.gitWrote }),
      );
      const named = this.namedPaths(
        rest.filter((word) => !isExcludingPathspec(word)),
        false,
      );
      this.addChoices(
        state.folders.map((folder, index) => [
          ...(readings[index]?.operands ?? []).map((operand) => this.lookup(operand, folder)),
          ...named.map((operand) => this.lookup(operand, folder)),
        ]),
      );
      const only = readings.length === 1 ? readings[0] : undefined;
      this.prints(only?.prints ?? [ANY]);
      const subcommand = readings[0]?.subcommand ?? "";
      if (GIT_LOOKING.has(subcommand)) return same(state);
      const removed = state.removed || rest.some((arg) => GIT_REMOVING.has(arg));
      return same({ ...state, wrote: true, removed, gitWrote: true });
    }
    const reading = fileReading(verb, rest, state.input);
    const operands = reading?.operands ?? [];
    if (reading) this.prints(reading.prints ?? [ANY], reading.text);
    if (verb === "dirname") {
      this.prints(rest.map((text) => (text.includes(ANY) ? ANY : posix.dirname(text))));
    }
    if (verb === "find") this.findRuns(rest, state);
    if (!SEARCHES.has(verb)) operands.push(...this.namedPaths(args, readsFiles(verb)));
    if (reading && body !== "") operands.push(...this.quotedPaths(body));
    this.add(state, operands);
    const looks = LOOKING.has(verb) || (reading !== null && !REMOVING.has(verb));
    let { made } = state;
    if (verb === "mkdir" || verb === "md") {
      made = new Set([
        ...made,
        ...rest.flatMap((text) =>
          state.folders.map(({ path, loose }) => locate(text, path, loose, this.home).path),
        ),
      ]);
    }
    if (looks) return same(state);
    return same({ ...state, made, wrote: true, removed: state.removed || REMOVING.has(verb) });
  }

  /** The commands `find` runs on what it finds. */
  private findRuns(args: readonly string[], state: ShellState): void {
    const names = this.printed;
    for (let at = 0; at < args.length; at += 1) {
      const how = /^-(?:exec|ok)(dir)?$/.exec(args[at] ?? "");
      if (!how) continue;
      let end = at + 1;
      while (end < args.length && args[end] !== ";" && args[end] !== "+") end += 1;
      const run = args
        .slice(at + 1, end)
        .flatMap((word) =>
          word.includes("{}") ? names.map((name) => word.split("{}").join(name)) : [word],
        );
      const folders = how[1]
        ? state.folders.map(({ path }) => ({ path, loose: true }))
        : state.folders;
      this.invoke(run, { ...state, folders, input: NO_INPUT });
      at = end;
    }
    this.prints(names);
  }

  // ---------- what is read ----------

  /** Arguments that are paths by their look, or any at all of a program that reads files. */
  private namedPaths(args: readonly string[], anyWord: boolean): Operand[] {
    return args.flatMap((arg) => {
      const equals = arg.indexOf("=");
      if (arg.startsWith("-") && equals <= 0) return [];
      const text = arg.startsWith("-") ? arg.slice(equals + 1) : arg;
      if (text === "" || text.length > 4096 || hasMark(text)) return [];
      if (/^[a-z][a-z0-9+.-]*:\/\//i.test(text) || /^file:/i.test(text)) return [];
      return anyWord || /[\\/.~]/.test(text) ? [{ text }] : [];
    });
  }

  /** Quoted paths in a script handed to a program (`open('taxes/2026.txt')`). */
  private quotedPaths(script: string): Operand[] {
    return this.namedPaths(
      [...script.matchAll(/(["'])([^"'\\\r\n]{1,320})\1/g)].map((match) => match[2] ?? ""),
      false,
    );
  }

  private lookup(operand: Operand, folder: Folder): Lookup {
    const { text, from, loose, ...how } = operand;
    // What has a folder of its own to start from is git's.
    if (from !== undefined) return { ...locate(text, from, loose ?? false, this.home), ...how };
    return { ...locate(text, folder.path, folder.loose, this.home, true), ...how };
  }

  private add(state: ShellState, operands: readonly Operand[]): void {
    this.addChoices(
      state.folders.map((folder) => operands.map((operand) => this.lookup(operand, folder))),
    );
  }

  private addChoices(choices: Lookup[][]): void {
    const left = choices.map((lookups) =>
      lookups.filter(({ rest }) => !rest.some((name) => name.includes(SEEN))),
    );
    const count = left.reduce((sum, lookups) => sum + lookups.length, 0);
    if (count === 0) return;
    this.stepsLeft -= count;
    const key = JSON.stringify(left);
    if (this.known.has(key)) return;
    this.known.add(key);
    this.reaches.push({ choices: left });
  }
}

/** A list ends the way its last command does, in the state all of them left. */
function withLast(state: ShellState, last: Outcome): Outcome {
  if (last.yes && last.no && last.yes !== last.no) return last;
  return {
    yes: last.yes && state,
    no: last.no && state,
    ...(last.expect ? { expect: last.expect } : {}),
  };
}

/** What is remembered is copied for each new name, which adds up on a line with thousands. */
function stepsToCopy(names: ReadonlyMap<string, unknown>): number {
  return 1 + Math.floor(names.size / 64);
}

function withVariable(state: ShellState, name: string, values: readonly string[]): ShellState {
  const kept = values.length > MAX_VALUES ? [ANY] : values;
  return { ...state, variables: new Map(state.variables).set(name, kept) };
}

/** `{a,b}` written out; what cannot be, or is too much, is any text. */
function braces(word: string, budget: { left: number }): string[] {
  const open = word.indexOf(BRACE);
  if (open === -1) return [word];
  const before = word.slice(0, open);
  budget.left -= 1;
  if (budget.left < 0) return [before + ANY];
  const choices: string[] = [];
  let depth = 0;
  let start = open + 1;
  let end = -1;
  for (let i = open + 1; i < word.length && end === -1; i += 1) {
    const char = word[i];
    if (char === BRACE) depth += 1;
    else if (char === "," && depth === 0) {
      choices.push(word.slice(start, i));
      start = i + 1;
    } else if (char === "}") {
      if (depth === 0) end = i;
      else depth -= 1;
    }
  }
  if (end === -1) return [before + ANY];
  choices.push(word.slice(start, end));
  const after = word.slice(end + 1);
  if (choices.length < 2 || choices.length > MAX_VALUES) return [before + ANY + after];
  return choices.flatMap((choice) => braces(before + choice + after, budget));
}

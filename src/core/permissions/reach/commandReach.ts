import { SHELL_INTERPRETER_CMDS, WRAPPER_SPECS } from "../../riskRules/shared.ts";
import {
  extractShellInterpreterScript,
  parseWrapperInvocation,
} from "../../riskRules/shellUnwrap.ts";
import { parseShell, type ShellRedirect, type ShellTree } from "../../shellTree.ts";
import type { ShellWord } from "../../shellWords.ts";
import type { Input } from "./fileCommands.ts";
import { DECLARING, LEAVING, LinePrograms, runsLines, SILENT } from "./linePrograms.ts";
import { type CommandReach, IGNORE_FILE, PER_CHARACTER, TooMuch } from "./lineWords.ts";
import { lookUp } from "./onDisk.ts";
import { ANY, hasMark, isPattern, physical, SEEN, SPLIT, withoutMarks } from "./operands.ts";
import { verbOf } from "./scripts.ts";
import {
  afterManyRounds,
  allFolders,
  type Folder,
  type Frame,
  GIVEN,
  isSettled,
  MAX_VALUES,
  NO_INPUT,
  NOTHING,
  type Outcome,
  placeInStack,
  type Said,
  same,
  type ShellState,
  union,
  UNKNOWN,
  withLast,
} from "./shellState.ts";

/**
 * What a command line reads that it does not spell out: folders gone through as a whole, files a
 * wildcard or a variable names, a repository's history; and in which folder it does so.
 *
 * The line is followed the way the shell would run it, as far as that can be known without
 * running it. Where it cannot (a `cd` that may fail, a folder held by a variable), every folder
 * the shell may then be in is kept, and what is read counts for each of them.
 */

const MAX_DEPTH = 10;
/** Lines one command may be, by what its words may stand for, that are followed one by one. */
const MOST_LINES = 1_000;
/** Rounds of a loop that are followed one by one before any number of them is allowed for. */
const MAX_ROUNDS = 3;
/** What following one command and looking one thing up costs, in the same measure. */
const PER_COMMAND = 50;
/** What a shell runs before anything else (`~/.bashrc`). */
const STARTUP = /[\\/]\.(?:bash|z|k|mk)?(?:rc|env|profile|login|_profile|_login|_aliases)$/i;
/** Flags with a file that a shell runs when it starts. */
const STARTS_WITH = /^--(?:rcfile|init-file)$/;
/** Files that are what a program prints to, or is fed with, and not files of their own. */
const PRINTS_ON = /^\/(?:dev\/(?:std(?:out|err)|fd\/\d+|tty)|proc\/self\/fd\/\d+)$/;
/** Files that every shell can open. */
const ALWAYS_THERE = /^(?:\/dev\/(?:null|zero|tty|std(?:in|out|err)|fd\/\d+)|nul)$/i;

/** What `set -e` ends the line for, when it fails where nothing asks whether it does. */
const ENDS_ON_FAILURE: ReadonlySet<ShellTree["kind"]> = new Set([
  "command",
  "pipeline",
  "subshell",
]);

const CHANGING_FOLDER: ReadonlySet<string> = new Set(["cd", "chdir", "pushd"]);
/** No system starts a program with a longer line than this. */
const LONGEST_COMMAND = 128 * 1024;
/** With more words or signs than this a line is not looked into: they alone take too long. */
const MOST_WORDS = 10_000;
const MOST_SIGNS = 20_000;
/** `>(...)`: a file to the command it is given to, and what is written there is fed to its own. */
const isWrittenTo = ({ text, dynamic }: ShellWord): boolean => dynamic && text.startsWith(">(");

function countWords(line: string): number {
  return line.match(/[^\s;&|()<>]+/g)?.length ?? 0;
}

/** Whether a command line is longer than can be looked into while everything else waits. */
export function isTooIntricate(command: string): boolean {
  const signs = (): number => command.match(/[$`;&|()<>]/g)?.length ?? 0;
  return (
    command.length > LONGEST_COMMAND || countWords(command) > MOST_WORDS || signs() > MOST_SIGNS
  );
}

export function commandReach(
  command: string,
  workspace: string,
  home: string,
  windows = process.platform === "win32",
): CommandReach {
  const reader = new LineReader(workspace, home, windows);
  const start: ShellState = {
    folders: [{ path: workspace, loose: false }],
    before: null,
    stack: [],
    variables: new Map(),
    undecided: new Set(),
    input: NO_INPUT,
    files: new Map(),
    made: new Set(),
    wrote: false,
    removed: false,
    gitWrote: false,
    stopsOnFailure: false,
    looseGlobs: false,
    functions: new Map(),
  };
  try {
    reader.script(withoutMarks(command), start);
    reader.neverCalled();
  } catch (error) {
    if (!(error instanceof TooMuch)) throw error;
    reader.unread = "too much";
  }
  return { reaches: reader.reaches, unread: reader.unread };
}

/** The file a shell is given to run; null when it reads what it is fed. */
function scriptFile(args: readonly string[]): string | null {
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i] ?? "";
    if (arg === "-s" || arg === "-") return null;
    if (/^[-+][oO]$|^--(?:rcfile|init-file)$/.test(arg)) i += 1;
    else if (!/^[-+]/.test(arg)) return arg;
  }
  return null;
}

/** The file `xargs` takes its names from instead of what it is fed. */
function argumentFile(own: readonly string[]): string | null {
  for (const [index, arg] of own.entries()) {
    const named = /^(?:-a|--arg-file(?:=|$))(.*)$/s.exec(arg);
    if (named) return named[1] || (own[index + 1] ?? "");
  }
  return null;
}

class LineReader extends LinePrograms {
  private readonly trees = new Map<string, ShellTree>();
  private depth = 0;
  private frames: Frame[] = [];
  /** True while a command runs only for whether it succeeds. */
  private asking = false;
  /** Functions being run, with the folders the shell was in when each was called. */
  private readonly running = new Map<ShellTree, readonly Folder[]>();
  private readonly called = new Set<ShellTree>();
  private readonly defined = new Map<ShellTree, ShellState>();

  private parsed(line: string): ShellTree {
    const known = this.trees.get(line);
    if (known) return known;
    // Taking a line apart costs little for its length, and more for each of its words.
    this.spend(line.length * PER_CHARACTER + countWords(line) * 5);
    const { tree, understood } = parseShell(line, this.windows);
    if (!understood) this.missed();
    this.trees.set(line, tree);
    return tree;
  }

  /** Runs a command line in a shell of its own; returns what it prints. */
  override script(line: string, state: ShellState): Said {
    if (this.depth >= MAX_DEPTH) {
      this.missed();
      return UNKNOWN;
    }
    this.depth += 1;
    this.printed = UNKNOWN;
    const tree = this.parsed(line);
    const { asking } = this;
    this.asking = false;
    // `set -e` is not handed down.
    this.leaves(this.apart(() => this.run(tree, { ...state, stopsOnFailure: false })));
    this.asking = asking;
    if (tree.kind === "command" && tree.words.length === 0 && tree.redirects[0]?.op === "<") {
      // `$(<notes.txt)` is what is in the file.
      this.printed = this.contentsOf(this.expandAll([tree.redirects[0].target], state), state);
    }
    this.depth -= 1;
    return this.printed;
  }

  /** Reads the functions nothing on the line calls: what does may not have been made out. */
  neverCalled(): void {
    for (const [body, state] of this.defined) {
      if (!this.called.has(body)) this.guess(() => this.call(body, state, [ANY]));
    }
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
    frame.left = this.either(frame.left, state);
    return { yes: null, no: null };
  }

  private call(body: ShellTree, state: ShellState, args: readonly string[]): Outcome {
    this.called.add(body);
    const folders = this.running.get(body);
    if (folders) {
      // It calls itself: what it does was followed, unless it does it somewhere else each time.
      if (folders !== state.folders) this.missed();
      return same(state);
    }
    this.running.set(body, state.folders);
    const given = this.given(state, args);
    const { result, left } = this.within("function", () => this.run(body, given));
    this.running.delete(body);
    const back = (after: ShellState | null): ShellState | null =>
      after && this.given(after, null, state.variables);
    const yes = back(this.either(result.yes, left));
    const no = result.no === result.yes ? yes : back(this.either(result.no, left));
    return { yes, no, ...(result.expect && !left ? { expect: result.expect } : {}) };
  }

  /** Runs commands of which each prints its part of what is read after them. */
  private inTurn<T>(run: (one: <R>(command: () => R) => R) => T): T {
    let names: readonly string[] = [];
    let text: string | undefined = "";
    let some: true | undefined;
    const result = run((command) => {
      this.printed = UNKNOWN;
      const left = command();
      some ??= this.printed.some;
      names = union(names, this.printed.names);
      const more = this.printed.text;
      text =
        text === undefined || more === undefined
          ? undefined
          : text === ""
            ? more
            : more === ""
              ? text
              : `${text}\n${more}`;
      this.spend((text?.length ?? 0) * PER_CHARACTER);
      return left;
    });
    this.prints(names.length > MAX_VALUES ? [ANY] : names, text, some);
    return result;
  }

  private run(tree: ShellTree, state: ShellState): Outcome {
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
        this.spend(state.functions.size);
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
          this.printed = UNKNOWN;
          const left = this.settled(this.apart(() => this.run(stage, { ...after, input })));
          if (left) after = this.keepDeeds(after, left);
          input = this.asInput(this.printed);
        }
        return same(after);
      }
      case "list":
        return this.list(tree, state);
      case "subshell": {
        const left = this.settled(this.apart(() => this.run(tree.body, state)));
        return same(left ? this.keepDeeds(state, left) : state);
      }
      case "redirected":
        return this.redirected(tree, state);
      case "if":
        return this.inTurn((one) => {
          const asked = one(() => this.asked(() => this.run(tree.condition, state)));
          const then = one(() =>
            this.unless(asked.expect === "no", tree.body, asked.yes ?? asked.no ?? state),
          );
          const skipped = asked.no ?? asked.yes ?? state;
          const { otherwise: other } = tree;
          const otherwise = other
            ? one(() => this.unless(asked.expect === "yes", other, skipped))
            : same(skipped);
          if (asked.expect === "yes") return then;
          if (asked.expect === "no") return otherwise;
          return {
            yes: this.either(then.yes, otherwise.yes),
            no: this.either(then.no, otherwise.no),
          };
        });
      case "loop":
        return this.loop(tree, state);
      case "case":
        return this.inTurn((one) => {
          let after: ShellState | null = state;
          for (const branch of tree.branches) {
            after = this.either(after, this.settled(one(() => this.run(branch, state))));
          }
          return same(after ?? state);
        });
    }
  }

  /** Runs `tree`; when it is `skipped`, as far as can be told, only as what may run after all. */
  private unless(skipped: boolean, tree: ShellTree, state: ShellState): Outcome {
    return skipped ? this.guess(() => this.run(tree, state)) : this.run(tree, state);
  }

  private andThen(left: Outcome, tree: ShellTree, state: ShellState): Outcome {
    const right = this.unless(left.expect === "no", tree, left.yes ?? left.no ?? state);
    if (left.yes === null || left.expect === "no") return { ...left, expect: "no" };
    const no = left.expect === "yes" ? right.no : this.either(left.no, right.no);
    const expect = left.expect === "yes" || right.expect === "no" ? right.expect : undefined;
    return { yes: right.yes, no, ...(expect ? { expect } : {}) };
  }

  private orElse(left: Outcome, tree: ShellTree, state: ShellState): Outcome {
    const right = this.unless(left.expect === "yes", tree, left.no ?? left.yes ?? state);
    if (left.no === null || left.expect === "yes") return { ...left, expect: "yes" };
    // When the left side is expected to fail and the right one ends the line, what comes after
    // runs only if the left side did succeed.
    const yes = left.expect === "no" ? (right.yes ?? left.yes) : this.either(left.yes, right.yes);
    const expect = left.expect === "no" || right.expect === "yes" ? right.expect : undefined;
    return { yes, no: right.no, ...(expect ? { expect } : {}) };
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
        const left = this.settled(this.apart(() => one(() => this.run(item, now))));
        now = left ? this.keepDeeds(now, left) : now;
        last = same(now);
        continue;
      }
      last = one(() => this.run(item, now));
      const next = this.settled(last);
      if (next === null) ended = true;
      else now = next;
    }
    return ended ? { yes: null, no: null } : tree.items.length === 1 ? last : withLast(now, last);
  }

  private loop(tree: Extract<ShellTree, { kind: "loop" }>, state: ShellState): Outcome {
    let start = state;
    if (tree.variable !== null) {
      this.scriptsOf(tree.values, state);
      const values = this.expandAll(tree.values, state);
      this.add(state, this.namedPaths(values, false));
      const isOne = tree.values.some((word) => this.hasOneOf(word, state));
      const { variable } = tree;
      start = this.withVariables(state, (set) => {
        set(variable, tree.values.length === 0 ? [ANY] : values, isOne);
      });
    }
    const { condition } = tree;
    /** How the shell is once the loop is over. */
    let after: ShellState | null = null;
    return this.inTurn((one) => {
      const round = (now: ShellState): ShellState => {
        const asked = condition
          ? one(() => this.asked(() => this.run(condition, now)))
          : { ...same(now), no: now };
        after = this.either(after, asked.no);
        const from = asked.yes ?? asked.no ?? now;
        const { result, left } = this.within("loop", () =>
          one(() => this.unless(asked.expect === "no", tree.body, from)),
        );
        // `continue` goes on from where it is, `break` leaves the loop there.
        after = this.either(after, left);
        if (asked.expect === "no" && asked.no) return now;
        return this.either(now, this.either(this.settled(result), left)) ?? now;
      };
      let now = start;
      // Each time round starts from where the one before left off, until that changes nothing.
      for (let rounds = 1; ; rounds += 1) {
        const next = round(now);
        if (isSettled(now, next)) return same(after ?? next);
        now = rounds >= MAX_ROUNDS ? afterManyRounds(now, next) : next;
        if (rounds > MAX_ROUNDS) return same(this.either(after, condition ? null : now) ?? now);
      }
    });
  }

  // ---------- words ----------

  /** Runs the command lines in a word's substitutions; what they print is the word's value. */
  private scriptsOf(words: readonly ShellWord[], state: ShellState): void {
    for (const word of words) {
      if (isWrittenTo(word)) continue;
      for (const script of word.scripts ?? []) {
        this.outputs.set(script, this.script(script, { ...state, input: NO_INPUT }));
      }
    }
  }

  /** Runs those that are given something to read (`> >(bash)`), which is what was printed. */
  private feeds(words: readonly ShellWord[], state: ShellState): void {
    for (const { scripts = [] } of words.filter(isWrittenTo)) {
      const { printed } = this;
      for (const script of scripts) this.script(script, { ...state, input: this.asInput(printed) });
      this.printed = printed;
    }
  }

  private simple(node: Extract<ShellTree, { kind: "command" }>, state: ShellState): Outcome {
    this.spend(PER_COMMAND * state.folders.length);
    const words = [...node.words, ...node.redirects.map(({ target }) => target)];
    this.scriptsOf([...node.assignments, ...words], state);
    return this.withOneOf(
      words.some((word) => this.hasOneOf(word, state)),
      () => this.follows(node, state),
    );
  }

  /** Opens what a command reads from and prints to. */
  private opened(
    redirects: readonly ShellRedirect[],
    state: ShellState,
  ): { state: ShellState; input: Input; written: readonly string[] } {
    for (const { document } of redirects) {
      for (const line of document?.scripts ?? []) this.script(line, state);
    }
    let local = state;
    let { input } = state;
    /** Where what it prints goes. */
    const written: string[] = [];
    for (const { op, target, document } of redirects) {
      if (op.endsWith("&")) {
        if (op === "<&" && target.text !== "-") input = this.asInput(UNKNOWN);
        continue;
      }
      if (document) {
        input = this.fed(document.body);
        continue;
      }
      if (op === "<<<") {
        const values = this.values(target, local);
        const [only] = values;
        input =
          values.length === 1 && only !== undefined
            ? this.fed(only.replaceAll(SPLIT, " "))
            : { piped: true, names: values.flatMap((value) => value.split(/\s+/)) };
        continue;
      }
      const files = this.expandAll([target], local);
      const reads = op.startsWith("<");
      if (reads) input = this.asInput(this.contentsOf(files, local));
      else if (op.includes(">")) {
        this.tookIgnored ||= !op.includes(">>") && files.some((file) => IGNORE_FILE.test(file));
        written.push(...files.filter((text) => !hasMark(text) && !PRINTS_ON.test(text)));
      }
      if (op.includes(">") && !local.gitWrote && this.areGits(files, local)) {
        local = { ...local, gitWrote: true };
      }
      // Some file was written, and which one is not known.
      if (op.includes(">") && files.some(hasMark)) local = this.wrote(local);
      // Where output goes is looked at only when the line says it, if by a wildcard.
      const seen = files.filter((text) => reads || !hasMark(text) || isPattern(text));
      this.add(
        local,
        seen.map((text) => (!reads && hasMark(text) ? { text, unsure: true } : { text })),
      );
    }
    return { state: local, input, written };
  }

  /** `while read f; do ...; done < list > found`. */
  private redirected(
    { redirects, body }: Extract<ShellTree, { kind: "redirected" }>,
    state: ShellState,
  ): Outcome {
    const targets = redirects.map(({ target }) => target);
    this.scriptsOf(targets, state);
    const isOne = targets.some((word) => this.hasOneOf(word, state));
    const {
      state: from,
      input,
      written,
    } = this.withOneOf(isOne, () => this.opened(redirects, state));
    const outcome = this.run(body, { ...from, input });
    this.feeds(targets, from);
    const { text } = this.printed;
    if (written.length > 0) this.printed = NOTHING;
    const back = (after: ShellState | null): ShellState | null =>
      after && {
        ...after,
        input: state.input,
        files: this.withFiles(after, written, text ?? null),
      };
    const { yes, no, expect } = outcome;
    const left = back(yes);
    const after = { yes: left, no: no === yes ? left : back(no), ...(expect ? { expect } : {}) };
    return this.orNotOpened(redirects, state, after);
  }

  /** With a file that cannot be opened nothing runs: then the shell is still where it was. */
  private orNotOpened(
    redirects: readonly ShellRedirect[],
    state: ShellState,
    { yes, no, ...how }: Outcome,
  ): Outcome {
    const isMoved = (after: ShellState | null): boolean =>
      after !== null && after.folders !== state.folders;
    const opens = redirects.some(
      ({ op, target, document }) =>
        !document && op !== "<<<" && !op.endsWith("&") && !ALWAYS_THERE.test(target.text),
    );
    if (!opens || !(isMoved(yes) || isMoved(no))) return { yes, no, ...how };
    if (no) this.spend(no.folders.length * state.folders.length);
    return { yes, no: no && { ...no, folders: allFolders(no.folders, state.folders) } };
  }

  private follows(node: Extract<ShellTree, { kind: "command" }>, state: ShellState): Outcome {
    let local = this.assigned(node.assignments, state);
    this.prints([]);
    if (node.words.length === 0 && node.redirects.length === 0) return same(local);

    const opened = this.opened(node.redirects, local);
    const { input, written } = opened;
    local = opened.state;
    const words = node.words.map((word) => this.expand(word, local));
    const args = words.flatMap((choices) => choices.flat());
    this.printed = SILENT.has(verbOf(args[0] ?? "")) || args.length === 0 ? NOTHING : UNKNOWN;
    const outcome = this.command(words, args, { ...local, input });
    this.feeds([...node.words, ...node.redirects.map(({ target }) => target)], local);
    const { text } = this.printed;
    if (written.length > 0) this.printed = NOTHING;
    // `exec < list`: from here on everything reads that.
    const isForAll = args.length === 1 && args[0] === "exec" && node.redirects.length > 0;
    if (isForAll) this.keep(input.text);
    // Values set in front of a command, and its input, are gone after it.
    const back = (after: ShellState | null): ShellState | null =>
      after && {
        ...after,
        // Which of the files it opened that is, and how far it was read by then, is not looked at.
        input: isForAll && input !== state.input ? this.asInput(UNKNOWN) : state.input,
        files: this.withFiles(after, written, args.length === 0 ? null : (text ?? null)),
        ...(after.variables === local.variables
          ? { variables: state.variables, undecided: state.undecided }
          : {}),
      };
    const { yes, no, expect } = outcome;
    const left = yes === no ? back(yes) : null;
    const after = { yes: left ?? back(yes), no: left ?? back(no), ...(expect ? { expect } : {}) };
    return this.orNotOpened(node.redirects, state, after);
  }

  /** Runs a command of which `words` are the words, and `args` all that these may be. */
  private command(
    words: readonly (readonly string[][])[],
    args: readonly string[],
    state: ShellState,
  ): Outcome {
    const run = (line: readonly string[]): Outcome => {
      const called = state.functions.get(line[0] ?? "");
      return called ? this.call(called, state, line.slice(1)) : this.invoke(line, state);
    };
    // What reads files reads all of the names it may be given; a script is one of them.
    const verb = args[0] ?? "";
    const isLine =
      (words[0]?.length ?? 1) > 1 ||
      state.functions.has(verb) ||
      runsLines(verbOf(verb)) ||
      CHANGING_FOLDER.has(verbOf(verb));
    const lines = words.reduce((count, choices) => count * Math.max(1, choices.length), 1);
    if (lines === 1 || !isLine) return run(args);
    if (lines > MOST_LINES) this.missed();
    return this.inTurn((one) => {
      let yes: ShellState | null = null;
      let no: ShellState | null = null;
      const expected = new Set<Outcome["expect"]>();
      for (let at = 0; at < Math.min(lines, MOST_LINES); at += 1) {
        this.spend(args.length);
        // Each choice of one word with each of the others.
        let left = at;
        const line = words.flatMap((choices) => {
          const choice = choices[left % choices.length];
          left = Math.floor(left / Math.max(1, choices.length));
          return choice ?? [];
        });
        const outcome: Outcome = one(() => run(line));
        const isSame: boolean = yes === no && outcome.yes === outcome.no;
        yes = this.either(yes, outcome.yes);
        no = isSame ? yes : this.either(no, outcome.no);
        expected.add(outcome.expect);
      }
      const [expect] = expected.size === 1 ? expected : [];
      return { yes, no, ...(expect ? { expect } : {}) };
    });
  }

  /** `source FILE`: its commands run in this shell. */
  private sources(name: string, state: ShellState): Outcome {
    const text = this.contentOf(name, state);
    if (text === undefined) {
      this.runsFile(name, [name], state);
      this.acted = true;
      return same(state);
    }
    if (text !== null) {
      const inside = this.withVariables(state, (set) => set("BASH_SOURCE", [ANY]));
      return this.run(this.parsed(text), inside);
    }
    this.runsUnknown(state);
    // It may have gone anywhere since.
    return same({ ...state, folders: [{ path: this.workspace, loose: true }] });
  }

  /** A shell runs a file that the line did not write itself, as far as that was seen. */
  private runsFile(name: string, args: readonly string[], state: ShellState): void {
    this.add(state, this.namedPaths(args, true));
    if (this.mayBeMade(name, state)) this.runsUnknown(state);
    else this.mayRun(state, args);
  }

  /** Whether a file is one the line makes before it is used: it did something, and there is none. */
  private mayBeMade(name: string, state: ShellState): boolean {
    if (!this.acted && state.files.size === 0) return false;
    return this.pathsOf(name, state).every((path) => lookUp(path) === "nothing");
  }

  /** One command with its arguments. */
  protected override invoke(args: readonly string[], state: ShellState): Outcome {
    const [name = "", ...rest] = args;
    const verb = verbOf(name);
    if (verb === "") return same(state);
    this.depth += 1;
    this.spend(args.length * 2);
    try {
      if (this.depth > MAX_DEPTH * 2) {
        this.missed();
        return same(state);
      }
      // A script the line has written before.
      const script = /[\\/]/.test(name) ? this.contentOf(name, state) : undefined;
      if (script !== undefined) return this.runsText(script, this.asScript(state, name, rest));
      // `$(which grep)`, `"$x"`: the program itself is not known.
      if (hasMark(verb)) this.runsUnknown(state);
      const plain = args.map((arg) => this.withoutLists(arg));
      return (
        this.builtin(verb, plain.slice(1), state) ??
        this.runsAnother(verb, plain, state) ??
        this.program(verb, plain, state, args)
      );
    } finally {
      this.depth -= 1;
    }
  }

  /** The shell a script starts in, which knows its own name and what it is given. */
  private asScript(state: ShellState, name: string, args: readonly string[]): ShellState {
    return this.withVariables(this.given(state, args), (set) => {
      for (const variable of ["0", "BASH_SOURCE"]) set(variable, [name]);
    });
  }

  /** A shell of its own runs `text`; null when it is not known what that is. */
  private runsText(text: string | null, state: ShellState): Outcome {
    if (text === null) this.runsUnknown(state);
    else this.script(text, state);
    return same(this.wrote(state));
  }

  /** A shell runs what it is fed, if anything. */
  private runsInput(state: ShellState): Outcome {
    return state.input.piped ? this.runsText(state.input.text ?? null, state) : same(state);
  }

  private builtin(verb: string, args: readonly string[], state: ShellState): Outcome | null {
    if (verb === "cd" || verb === "chdir") return this.changeFolder(args, state);
    if (verb === "pushd") return this.pushes(args, state);
    if (verb === "popd") return this.pops(args, state);
    if (verb === "dirs" && args.some((arg) => /^-\w*c/.test(arg)))
      return same({ ...state, stack: [] });
    if (verb === "source" || verb === ".") return this.sources(args[0] ?? "", state);
    if (verb === "eval") {
      const line = args.join(" ");
      return line === "" ? same(state) : this.run(this.parsed(line), state);
    }
    if (verb === "trap") {
      // It runs when the shell ends, or never.
      const [line = ""] = args.filter((arg) => arg !== "--");
      if (!/^-|^\d*$/.test(line)) this.guess(() => this.script(line, state));
      return same(state);
    }
    if (verb === "alias") {
      // A script uses it only once it is told to (below), and some shells always do.
      for (const arg of args) {
        const line = /^[^=]+=(.*)$/s.exec(arg)?.[1];
        if (line) this.guess(() => this.script(line, state));
      }
      return same(state);
    }
    if (verb === "shopt") {
      if (args.includes("expand_aliases")) this.missed();
      const loose = args.some((arg) => /^(?:globstar|dotglob|nocaseglob|extglob)$/.test(arg));
      const isOn = args.some((arg) => /^-\w*s/.test(arg));
      return same(loose && isOn ? { ...state, looseGlobs: true } : state);
    }
    if (verb === "true" || verb === ":") return { yes: state, no: null, expect: "yes" };
    if (verb === "false") return { yes: null, no: state, expect: "no" };
    if (verb === "exit") return { yes: null, no: null };
    // Outside of a loop or function they only say so.
    if (LEAVING.has(verb)) return this.leave(verb, args[0], state) ?? same(state);
    if (DECLARING.has(verb)) {
      return same(
        this.withVariables(state, (set) => {
          for (const arg of args) {
            const [, name, adds, value = ""] =
              /^([A-Za-z_][A-Za-z0-9_]*)(\+?)=(.*)$/s.exec(arg) ?? [];
            if (name) set(name, [adds ? ANY : value]);
          }
        }),
      );
    }
    if (verb === "unset") {
      return same(
        this.withVariables(state, (set) => {
          for (const name of args) set(name, [""]);
        }),
      );
    }
    if (verb === "read" || verb === "mapfile" || verb === "readarray") {
      const names = args.filter((arg) => /^[A-Za-z_]\w*$/.test(arg));
      const values =
        names.length > 1 && !state.input.names.includes(SEEN) ? [ANY] : this.linesIn(state.input);
      const { some } = state.input;
      this.keep(state.input.text);
      return same(
        this.withVariables(state, (set) => {
          for (const name of names) set(name, values, some);
        }),
      );
    }
    if (verb === "set") {
      const on = args.some(
        (arg, i) => /^-[a-z]*e/.test(arg) || (arg === "errexit" && args[i - 1] === "-o"),
      );
      const off = args.some((arg) => /^\+[a-z]*e/.test(arg));
      // `set -P`: from here on `cd` goes where a link leads.
      if (args.some((arg) => /^-[a-z]*P/.test(arg) || arg === "physical")) this.missed();
      const dashes = args.indexOf("--");
      const after = dashes === -1 ? state : this.given(state, args.slice(dashes + 1));
      return same(on || off ? { ...after, stopsOnFailure: on } : after);
    }
    if (verb === "shift")
      return same(
        this.given(
          state,
          GIVEN.map(() => ANY),
        ),
      );
    return null;
  }

  /** `pushd`: to a folder, or to one that was put aside, with those above it put below. */
  private pushes(args: readonly string[], state: ShellState): Outcome {
    const { stack, folders } = state;
    const words = args.filter((arg) => arg !== "--");
    const [, sign = "", count] = /^([-+])(\d+)$/.exec(words[0] ?? "") ?? [];
    if (words.length > 0 && count === undefined && !/^[-+]./.test(words[0] ?? "")) {
      const { yes, no, ...how } = this.changeFolder(words, state);
      return { yes: yes && { ...yes, stack: stack && [...stack, folders] }, no, ...how };
    }
    // With `-n` it is a word that is put aside, read once the shell goes there.
    if (stack === null || words.length > 1 || (words.length > 0 && count === undefined)) {
      return this.toAnyAside(state);
    }
    // Without a word the two on top change places.
    const at = placeInStack(stack, sign, count === undefined ? 1 : Number(count));
    if (at === null) return { yes: null, no: state, expect: "no" };
    const all = [folders, ...stack.toReversed()];
    const [next = folders, ...rest] = [...all.slice(at), ...all.slice(0, at)];
    const moved = { ...state, folders: next, before: folders, stack: rest.reverse() };
    const left = { ...state, stack: null };
    return { yes: moved, no: left, ...(state.removed ? {} : { expect: "yes" }) };
  }

  /** `popd`: back to the folder on top, or one further down is forgotten. */
  private pops(args: readonly string[], state: ShellState): Outcome {
    const { stack, folders } = state;
    const words = args.filter((arg) => arg !== "--" && arg !== "-n");
    const [, sign = "", count = "0"] = /^([-+])(\d+)$/.exec(words[0] ?? "+0") ?? [];
    if (stack === null || words.length > 1 || sign === "") return this.toAnyAside(state);
    const at = placeInStack(stack, sign, Number(count));
    if (at === null || stack.length === 0) return { yes: null, no: state, expect: "no" };
    const left = stack.toSpliced(-Math.max(1, at), 1);
    const back = stack.at(-1);
    if (at > 0 || args.includes("-n") || !back) return same({ ...state, stack: left });
    return {
      yes: { ...state, folders: back, before: folders, stack: left },
      no: state,
      ...(state.removed ? {} : { expect: "yes" }),
    };
  }

  /** The shell goes to a folder of which it is not known which, or stays. */
  private toAnyAside(state: ShellState): Outcome {
    const anywhere = allFolders(state.folders, [{ path: this.workspace, loose: true }]);
    return same({ ...state, folders: anywhere, before: state.folders, stack: null });
  }

  /** `cd`; `opened` for a program that goes there itself, to where a link leads. */
  protected override changeFolder(
    args: readonly string[],
    state: ShellState,
    opened = false,
  ): Outcome {
    const real = opened || args.some((arg) => /^-[Le@]*P[Pe@]*$/.test(arg));
    const named = args.filter(
      (arg) => !/^-[PLe@]+$|^--$/.test(arg) && !(this.windows && /^\/d$/i.test(arg)),
    );
    if (named.includes("-")) {
      if (state.before) return same({ ...state, folders: state.before, before: state.folders });
      const loose = state.folders.map(({ path }) => ({ path, loose: true }));
      return { yes: { ...state, folders: loose }, no: state, expect: "no" };
    }
    // It looks elsewhere first, and in the folder the shell is in only then.
    if (state.variables.has("CDPATH")) this.missed();
    const next: Folder[] = [];
    let there = 0;
    let missing = 0;
    for (const text of named.length > 0 ? named : ["~"]) {
      for (const folder of state.folders) {
        const target = this.located(text, folder, real);
        const { rest } = target;
        const path = real ? physical(target.path) : target.path;
        const loose = rest.length > 0;
        next.push({ path, loose });
        const found = loose ? null : state.made.has(path) ? true : this.isFolder(folder.path, text);
        if (found === true) there += 1;
        else if (found === false) missing += 1;
      }
    }
    const folders = allFolders([], next);
    // With one word too many some shells go nowhere, and some to the first of them.
    const expect =
      named.length > 1 && !this.windows
        ? undefined
        : there === next.length && !state.removed
          ? "yes"
          : missing === next.length && !state.wrote && !this.acted
            ? "no"
            : undefined;
    return {
      yes: { ...state, folders, before: state.folders },
      no: state,
      ...(expect ? { expect } : {}),
    };
  }

  /** Programs that run a command given to them: `sudo`, `bash -c`, `xargs`. */
  private runsAnother(verb: string, args: readonly string[], state: ShellState): Outcome | null {
    if (verb === "coproc") {
      // It may be given a name first, and what it prints is read by any command after it.
      this.missed();
      return this.invoke(args.slice(1), state);
    }
    const tokens = args.map((value) => ({ value, wasQuoted: false }));
    if (SHELL_INTERPRETER_CMDS.has(verb)) {
      // Files it reads by itself when it starts, and those it is told to (`--init-file s.sh`).
      const told = args.filter(
        (arg, i) => STARTS_WITH.test(args[i - 1] ?? "") || /^--.*=/.test(arg),
      );
      const isTold = this.namedBy(told, state);
      this.mayRunFiles(state, (path) => STARTUP.test(path) || isTold(path));
      const line = extractShellInterpreterScript(verb, tokens);
      if (line !== null) {
        // What follows the line is `$0`, `$1` and so on to it.
        this.runsText(line, this.given(state, args.slice(args.indexOf(line) + 2)));
        return same(this.wrote(state));
      }
      const file = scriptFile(args.slice(1));
      if (file === null) return this.runsInput(state);
      const text = this.contentOf(file, state);
      if (text !== undefined) {
        const after = args.slice(args.indexOf(file, 1) + 1);
        return this.runsText(text, this.asScript(state, file, after));
      }
      this.runsFile(file, args, state);
      return same(this.wrote(state));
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
    if (parsed.kind !== "tokens") return this.runsText(parsed.scriptStr, state);
    let words = parsed.remaining.map(({ value }) => value);
    const own = args.slice(1, args.length - words.length);
    if (parsed.stoppedEarly) {
      // What follows a flag that is not known may be its value, or the command.
      this.runsBehind(words, state);
      while (words[0]?.startsWith("-")) words = words.slice(1);
    }
    if (verb === "xargs") {
      return this.withOneOf(state.input.some === true, () => this.xargs(own, words, state));
    }
    // `sudo -s`, `su`: a shell, fed with whatever comes in.
    if (words.length === 0) {
      return /^(?:su|sudo|doas)$/.test(verb) ? this.runsInput(state) : same(state);
    }
    const outcome = this.invoke(words, this.startedIn(verb, own, this.givenBy(own, state)));
    if (verb === "command" || verb === "builtin" || verb === "time") return outcome;
    const after = this.settled(outcome);
    return same(after ? this.keepDeeds(state, after) : state);
  }

  /** The variables of `env NAME=value` and its like. */
  private givenBy(own: readonly string[], state: ShellState): ShellState {
    const given = own.map((arg) => /^([A-Za-z_]\w*)=(.*)$/s.exec(arg) ?? []);
    if (given.every(([, name]) => name === undefined)) return state;
    return this.withVariables(state, (set) => {
      for (const [, name, value = ""] of given) if (name) set(name, [value]);
    });
  }

  /** `env -C folder`, `sudo --chdir=folder`: the command starts there. */
  private startedIn(verb: string, own: readonly string[], state: ShellState): ShellState {
    const letter = verb === "env" ? "-C" : verb === "sudo" ? "-D" : null;
    let folder: string | null = null;
    for (const [index, arg] of own.entries()) {
      const long = /^--chdir(?:=(.*))?$/s.exec(arg);
      const isShort = letter !== null && arg.startsWith(letter);
      if (!long && !isShort) continue;
      // Of several the last one counts, from the folder the shell is in.
      folder = (long ? long[1] : arg.slice(2)) || (own[index + 1] ?? "");
    }
    return folder === null ? state : (this.changeFolder([folder], state, true).yes ?? state);
  }

  private xargs(own: readonly string[], words: readonly string[], state: ShellState): Outcome {
    if (words.length === 0) return same(state);
    const file = argumentFile(own);
    const input = file === null ? state.input : this.asInput(this.contentsOf([file], state));
    let { names } = input;
    if (names.length === 0) return same(state);
    let token: string | null = null;
    for (const [index, arg] of own.entries()) {
      const replace = /^(?:-I|-i|--replace=?)(.*)$/s.exec(arg);
      if (replace) token = replace[1] || (arg === "-I" ? (own[index + 1] ?? null) : "{}");
    }
    const quiet = { ...state, input: NO_INPUT };
    // With `-d` or `-0` the names it is given are not told apart by blanks.
    const isWhole = own.some((arg) => /^(?:-[a-zA-Z]*0$|-d|--null|--delim)/.test(arg));
    if (isWhole) names = this.linesIn(input);
    // Of what a shell is given only the first is its script, and that may be any of them.
    if (!token && runsLines(verbOf(words[0] ?? ""))) {
      return this.forEachName([...words, ANY], ANY, names, quiet);
    }
    if (token) {
      names = this.linesIn(input);
      return this.forEachName(words, token, names, quiet);
    }
    const after = this.settled(this.invoke([...words, ...names], quiet));
    return same(after ? this.keepDeeds(state, after) : state);
  }
}

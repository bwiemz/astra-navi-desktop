import { basename, dirname, isAbsolute, parse, posix, relative } from "node:path";
import { SHELL_INTERPRETER_CMDS, WRAPPER_SPECS } from "../../riskRules/shared.ts";
import {
  extractShellInterpreterScript,
  parseWrapperInvocation,
} from "../../riskRules/shellUnwrap.ts";
import { parseShell, type ShellRedirect, type ShellTree } from "../../shellTree.ts";
import type { ShellPart, ShellWord } from "../../shellWords.ts";
import {
  EACH,
  fileReading,
  INTERPRETERS,
  readsFiles,
  SEARCHES,
  type Input,
  withoutLeftOut,
} from "./fileCommands.ts";
import { gitReading, isSubcommand, takesIgnored, type GitList } from "./gitCommands.ts";
import { lookUp } from "./onDisk.ts";
import {
  ANY,
  BRACE,
  FROM_LIST,
  hasMark,
  LISTED,
  locate,
  ONE,
  physical,
  SEEN,
  SET,
  SPLIT,
  STAR,
  withoutMarks,
  writtenOut,
  type Operand,
  type Target,
} from "./operands.ts";
import { isExcludingPathspec } from "./pathspecs.ts";
import {
  commandLinesIn,
  commandLinesQuotedIn,
  mayAct,
  namedInScript,
  runsScripts,
  verbOf,
} from "./scripts.ts";

/**
 * What a command line reads that it does not spell out: folders gone through as a whole, files a
 * wildcard or a variable names, a repository's history; and in which folder it does so.
 *
 * The line is followed the way the shell would run it, as far as that can be known without
 * running it. Where it cannot (a `cd` that may fail, a folder held by a variable), every folder
 * the shell may then be in is kept, and what is read counts for each of them.
 */

/** One thing read, in one of the folders the shell may be in. */
export interface Lookup extends Target, Omit<Operand, "text" | "from" | "loose"> {
  /** The line did something before that may have put there what is not there now. */
  mayAppear?: true;
}

/** What one command reads. */
export interface Reach {
  /** One entry for each folder the shell may be in: it is really in one of them. */
  choices: Lookup[][];
}

export interface CommandReach {
  reaches: Reach[];
  /**
   * What of the line was not worked out: "some" where it runs what it does not spell out itself,
   * "too much" when it goes on for longer than is followed.
   */
  unread: "nothing" | "some" | "too much";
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

/** What a command prints: the names in it, and all of it when the line itself says so. */
interface Said {
  names: readonly string[];
  text: string | undefined;
  /** True when it may well be only some of the names. */
  some?: true;
}

const NO_INPUT: Input = { piped: false, names: [ANY] };
const UNKNOWN: Said = { names: [ANY], text: undefined };
const NOTHING: Said = { names: [], text: "" };
const MAX_VALUES = 32;
const MAX_FOLDERS = 16;
const MAX_DEPTH = 10;
/** Lines one command may be, by what its words may stand for, that are followed one by one. */
const MOST_LINES = 1_000;
/** Rounds of a loop that are followed one by one before any number of them is allowed for. */
const MAX_ROUNDS = 3;
/**
 * What may be worked out for one line, counted in characters put together one by one, each of
 * which takes about a quarter of a microsecond. It is worked out in one go, so this keeps that to
 * a few hundredths of a second and a few megabytes; what takes more is not followed, however short
 * the line is (`X=$X$X$X; ...`).
 */
const MOST_WORK = 150_000;
/** What each character of a text costs that is only looked through or put to another. */
const PER_CHARACTER = 1 / 4;
/** What following one command and looking one thing up costs, in the same measure. */
const PER_COMMAND = 50;
const PER_GIT_COMMAND = 400;
const PER_LOOKUP = 25;
/** What each name of a file costs before it is known whether that one was named already. */
const PER_NAME = 25;
/** Files that hold no program, whatever is written in them. */
const NO_PROGRAM = /\.(?:md|mdx|rst|html?|xml|svg|s?css|less|csv|tsv|lock|ipynb)$/i;
/** Files in another language than the shell's: what they have one run is on lines of its own. */
const OTHER_LANGUAGE =
  /\.(?:[cm]?[jt]sx?|vue|svelte|jsonc?|json5|ya?ml|toml|sql|py|pyi|rb|pl|pm|go|rs|java|kts?|swift|cs|[ch]pp|cc|[ch]|m|php|lua|dart)$/i;
/** Where the programs are that git runs by itself. */
const HOOKS = /[\\/](?:\.git|\.husky|[^\\/]*hooks)[\\/]/i;
/** What a shell runs before anything else (`~/.bashrc`). */
const STARTUP = /[\\/]\.(?:bash|z|k|mk)?(?:rc|env|profile|login|_profile|_login|_aliases)$/i;
/** Flags with a file that a shell runs when it starts. */
const STARTS_WITH = /^--(?:rcfile|init-file)$/;
/** Files that are what a program prints to, or is fed with, and not files of their own. */
const PRINTS_ON = /^\/(?:dev\/(?:std(?:out|err)|fd\/\d+|tty)|proc\/self\/fd\/\d+)$/;
/** Files that every shell can open. */
const ALWAYS_THERE = /^(?:\/dev\/(?:null|zero|tty|std(?:in|out|err)|fd\/\d+)|nul)$/i;
/** Flags by which programs that only read or copy files are told of another to start. */
const STARTING =
  /^--(?:filter|(?:use-)?compress-program|to-command|checkpoint-action|(?:info|new-volume)-script|rsh|rsync-path|pre|pager|unzip-command)$/;
const STARTING_BY: ReadonlyMap<string, string> = new Map([
  ["rsync", "-e"],
  ["scp", "-S"],
  ["tar", "-I"],
  ["zip", "-TT"],
]);
/** `--exec` of `--exec=./s.sh`. */
const flagOf = (arg: string): string => /^(--[\w-]+)=/.exec(arg)?.[1] ?? "";
/** What git is told to run by a flag or a setting, and the subcommands that are told by a word. */
const GIT_TOLD = /^(?:-c|-x|--extcmd|--exec|--config-env|--upload-pack|--receive-pack)$/;
const GIT_RUNNING: ReadonlySet<string> = new Set([
  "bisect", "config", "difftool", "filter-branch", "mergetool", "submodule",
]); // prettier-ignore
/** Variables that say where git keeps what it knows, or how it is to be read. */
const GIT_KEEPS =
  /^GIT_(?:INDEX_FILE|COMMON_DIR|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES|NAMESPACE|SHALLOW_FILE|GRAFT_FILE|REPLACE_REF_BASE|DIFF_OPTS)$/;
/** What git does with a text it is fed that is a message, and nothing else. */
const GIT_MESSAGES: ReadonlySet<string> = new Set(["commit", "merge", "notes", "tag"]);

const DECLARING: ReadonlySet<string> = new Set([
  "export",
  "local",
  "readonly",
  "declare",
  "typeset",
]);
const LINES: ReadonlySet<string> = new Set(["eval", "source", "."]);
const LEAVING: ReadonlySet<string> = new Set(["exit", "return", "break", "continue"]);
/** What `set -e` ends the line for, when it fails where nothing asks whether it does. */
const ENDS_ON_FAILURE: ReadonlySet<ShellTree["kind"]> = new Set([
  "command",
  "pipeline",
  "subshell",
]);
const CHANGING_FOLDER: ReadonlySet<string> = new Set(["cd", "chdir", "pushd"]);
/** Commands that print nothing unless something is wrong. */
const SILENT: ReadonlySet<string> = new Set([
  "cd", "chdir", "true", "false", ":", "unset", "read", "mapfile", "readarray", "set", "shopt",
  "test", "[", "[[", "mkdir", "touch", "sleep", ...DECLARING, ...LEAVING,
]); // prettier-ignore
const REMOVING: ReadonlySet<string> = new Set(["rm", "rmdir", "mv", "rd", "move"]);
/** Commands that do something with a file, whatever is in it. */
const HANDLING: ReadonlySet<string> = new Set([
  "chmod", "chown", "chgrp", "ln", "md", "sync", "kill", "wait", "clear", ...SILENT, ...REMOVING,
]); // prettier-ignore
/** Commands that only work with the names they are given, or say whether there is such a file. */
const NAMES_ONLY: ReadonlySet<string> = new Set([
  "echo", "printf", "dirname", "basename", "realpath", "readlink", "test", "[", "[[", "which", "type",
]); // prettier-ignore
/** Files that say what git is to ignore. */
const IGNORE_FILE = /\.gitignore|info[\\/]exclude/i;
/** What git does that may take a folder away. */
const GIT_REMOVING: ReadonlySet<string> = new Set([
  "checkout", "switch", "reset", "clean", "stash", "pull", "merge", "rebase", "rm", "mv", "worktree",
]); // prettier-ignore
/** What git does without changing anything it keeps, or on disk. */
const GIT_LOOKING: ReadonlySet<string> = new Set([
  "status", "diff", "log", "show", "grep", "rev-parse", "rev-list", "ls-files", "ls-tree", "blame",
  "describe", "cat-file", "shortlog", "diff-tree", "diff-index", "diff-files", "version", "help",
  "whatchanged", "range-diff", "merge-base", "cherry", "name-rev", "for-each-ref", "show-ref",
  "show-branch", "ls-remote", "count-objects", "check-ignore", "check-attr", "var",
]); // prettier-ignore
/** What the others do only to say something, with the words that follow them. */
const GIT_ASKING =
  /^(?:(?:branch|tag)(?:(?: -\S+)*$|(?= ).* (?:-l|--(?:list|points-at|(?:no-)?(?:contains|merged)))\b)|config(?: --(?:global|local|system|worktree|includes|show-\w+|null|name-only|bool|int|path|type=\S+))* (?:(?:-l|--list|--get[\w-]*|get|list)\b|\w[\w-]*\.[\w.-]+$)|(?:stash|worktree) (?:list|show)\b|remote(?:$| (?:-v|show|get-url)\b)|symbolic-ref(?: (?:--short|-q|--quiet))* [^\s-]\S*$|reflog(?! (?:expire|delete|drop|write)\b))/s;
/** Commands that put files there out of what they are given to read. */
const MAKING: ReadonlySet<string> = new Set([
  "tar", "gtar", "bsdtar", "cp", "mv", "scp", "rsync", "7z", "7za", "fd", "fdfind", ...INTERPRETERS,
]); // prettier-ignore
/** Programs that take what they are told to another machine. */
const SENDING: ReadonlySet<string> = new Set(["ssh", "curl", "wget", "gh", "glab"]);
/** Flags whose value is meant for people (`npm version -m "..."`). */
const MESSAGE_FLAG = /^-(?:m|-(?:message|title|body|notes|description|comment|text))$/;
/** Commands that change no files, besides the ones that only read them. */
const LOOKING: ReadonlySet<string> = new Set([
  "echo", "printf", "pwd", "test", "[", "[[", "which", "type", "date", "whoami", "uname", "sleep",
]); // prettier-ignore

/** No system starts a program with a longer line than this. */
const LONGEST_COMMAND = 128 * 1024;
/** With more words or signs than this a line is not looked into: they alone take too long. */
const MOST_WORDS = 10_000;
const MOST_SIGNS = 20_000;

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

/** Thrown where a line takes more to follow than is allowed for one; it stays in this file. */
class TooMuch extends Error {}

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

/** What is in the files of two states; what only may be in one is not known. */
function eitherFile(a: ShellState["files"], b: ShellState["files"]): ShellState["files"] {
  const files = new Map<string, string | null>();
  for (const path of new Set([...a.keys(), ...b.keys()])) {
    const text = a.get(path) ?? null;
    files.set(path, text === (b.get(path) ?? null) ? text : null);
  }
  return files;
}

/** Whether a round of a loop left the shell as it was, for the next one. */
function isSettled(before: ShellState, after: ShellState): boolean {
  return (
    before.folders === after.folders &&
    before.files === after.files &&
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

/** `$1` and what comes after it, by name. */
const GIVEN = ["1", "2", "3", "4", "5", "6", "7", "8", "9", "@", "*"];

/** `>(...)`: a file to the command it is given to, and what is written there is fed to its own. */
const isWrittenTo = ({ text, dynamic }: ShellWord): boolean => dynamic && text.startsWith(">(");

/** Commands of which an argument is itself a command. */
function runsLines(verb: string): boolean {
  return SHELL_INTERPRETER_CMDS.has(verb) || WRAPPER_SPECS.has(verb) || LINES.has(verb);
}

const isSet = ({ kind, ...part }: ShellPart): boolean =>
  kind === "wildcard" && "text" in part && part.text === "[";

const unique = (values: readonly string[]): string[] => [...new Set(values)];

class LineReader {
  readonly reaches: Reach[] = [];
  unread: CommandReach["unread"] = "nothing";
  private workLeft = MOST_WORK;
  private readonly known = new Set<string>();
  private readonly trees = new Map<string, ShellTree>();
  private readonly foldersThere = new Map<string, boolean | null>();
  private readonly workspace: string;
  private readonly home: string;
  private readonly windows: boolean;
  private depth = 0;
  /** What ran last prints. */
  private printed: Said = UNKNOWN;
  private readonly outputs = new Map<string, Said>();
  /** What `<(...)` gives to read, by the name its place is held with. */
  private readonly streams: Said[] = [];
  /** What git printed names of, each with what is known of these names without asking git. */
  private readonly lists: (GitList & { names: string; line: string })[] = [];
  /**
   * What programs were fed and may have put anywhere, a file they made included; true for a text
   * that may be the shell's own language as a whole.
   */
  private readonly kept = new Map<string, boolean>();
  /** Texts that something may have run, with the folders it did so in. */
  private readonly guessedAt = new Map<string, Set<string>>();
  /** True while one of those is followed: what it starts may run the others too, but once is enough. */
  private isReading = false;
  /** Above 0 while something is followed that the line need not run. */
  private guessing = 0;
  /** What is followed has only one of the values it is followed with. */
  private isUndecided = false;
  /** Something has run by now, wherever on the line, that may have made files or folders. */
  private acted = false;
  /** Git ran in a shell of its own, or another program, and may have changed what it keeps. */
  private gitWroteApart = false;
  /** Git may have been told of files it is told to ignore, or be told so no longer. */
  private tookIgnored = false;
  /** What was in some file may not be there any more (`sed -i`). */
  private rewrote = false;
  private frames: Frame[] = [];
  /** True while a command runs only for whether it succeeds. */
  private asking = false;
  /** Functions being run, with the folders the shell was in when each was called. */
  private readonly running = new Map<ShellTree, readonly Folder[]>();
  private readonly called = new Set<ShellTree>();
  private readonly defined = new Map<ShellTree, ShellState>();

  constructor(workspace: string, home: string, windows: boolean) {
    this.workspace = workspace;
    this.home = home;
    this.windows = windows;
  }

  /** Takes `work` from what is left for this line, and gives the line up when that is not enough. */
  private readonly spend = (work: number): void => {
    this.workLeft -= work;
    if (this.workLeft < 0) throw new TooMuch();
  };

  /** What is known when the shell may be in either of two states. */
  private either(a: ShellState | null, b: ShellState | null): ShellState | null {
    if (!a || !b || a === b) return a ?? b;
    let { variables, undecided } = a;
    if (variables !== b.variables || undecided !== b.undecided) {
      this.spend(a.variables.size + b.variables.size + a.undecided.size + b.undecided.size);
      const [merged, unsure] = [new Map(variables), new Set([...undecided, ...b.undecided])];
      for (const name of new Set([...a.variables.keys(), ...b.variables.keys()])) {
        const [one, other] = [a.variables.get(name) ?? [ANY], b.variables.get(name) ?? [ANY]];
        if (one === other) continue;
        const values = union(one, other);
        this.spend(values.length);
        merged.set(name, values.length > MAX_VALUES ? [ANY] : values);
        if (values.length > Math.min(one.length, other.length)) unsure.add(name);
      }
      [variables, undecided] = [merged, unsure];
    }
    const folders = (one: readonly Folder[], other: readonly Folder[]): readonly Folder[] => {
      if (one === other) return one;
      this.spend(one.length * other.length);
      return allFolders(one, other);
    };
    if (a.files !== b.files) this.spend(a.files.size + b.files.size);
    if (a.made !== b.made) this.spend(a.made.size + b.made.size);
    if (a.functions !== b.functions) this.spend(a.functions.size + b.functions.size);
    return {
      ...a,
      folders: folders(a.folders, b.folders),
      before: a.before && b.before ? folders(a.before, b.before) : (a.before ?? b.before),
      stack: a.stack.length >= b.stack.length ? a.stack : b.stack,
      variables,
      undecided,
      files: a.files === b.files ? a.files : eitherFile(a.files, b.files),
      made: a.made === b.made ? a.made : new Set([...a.made, ...b.made]),
      wrote: a.wrote || b.wrote,
      removed: a.removed || b.removed,
      gitWrote: a.gitWrote || b.gitWrote,
      stopsOnFailure: a.stopsOnFailure && b.stopsOnFailure,
      looseGlobs: a.looseGlobs || b.looseGlobs,
      functions:
        a.functions === b.functions ? a.functions : new Map([...a.functions, ...b.functions]),
    };
  }

  /** The state after a command whose success is not asked about. */
  private settled({ yes, no, expect }: Outcome): ShellState | null {
    if (expect === "yes" && yes) return yes;
    if (expect === "no" && no) return no;
    return this.either(yes, no);
  }

  /** The line runs something that is not worked out. */
  private missed(): void {
    if (this.unread === "nothing" && this.guessing === 0) this.unread = "some";
  }

  /** Follows what need not run: what it reads is then only what the line may read. */
  private guess<T>(run: () => T): T {
    this.guessing += 1;
    const result = run();
    this.guessing -= 1;
    return result;
  }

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
  script(line: string, state: ShellState): Said {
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

  /** What has run apart from the shell that goes on leaves this behind. */
  private leaves({ yes, no }: Outcome): void {
    this.gitWroteApart ||= yes?.gitWrote === true || no?.gitWrote === true;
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

  /** The shell with `args` for `$1`, `$2` and `$@`; with null, with what `before` has for them. */
  private given(
    state: ShellState,
    args: readonly string[] | null,
    before: ShellState["variables"] = new Map(),
  ): ShellState {
    this.spend(state.variables.size);
    const variables = new Map(state.variables);
    for (const name of GIVEN) {
      const values =
        args === null
          ? before.get(name)
          : /\d/.test(name)
            ? [args[Number(name) - 1] ?? ""]
            : args.length > MAX_VALUES
              ? [ANY]
              : args;
      if (values) variables.set(name, values);
      else variables.delete(name);
    }
    return { ...state, variables };
  }

  private prints(names: readonly string[], text?: string, some?: true): void {
    this.printed = names.length === 0 ? NOTHING : { names, text, ...(some ? { some } : {}) };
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

  /** What a shell of its own leaves behind: the files it changed, not the folder it was in. */
  private keepDeeds(state: ShellState, after: ShellState): ShellState {
    const { files, made, wrote, removed, gitWrote } = after;
    return { ...state, files, made, wrote, removed, gitWrote };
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

  private asInput({ names, text, some }: Said): Input {
    return {
      piped: true,
      names,
      ...(text === undefined ? {} : { text }),
      ...(some ? { some } : {}),
    };
  }

  /** Whether a word is only one of the things it may stand for. */
  private hasOneOf({ parts = [] }: ShellWord, { undecided }: ShellState): boolean {
    return parts.some((part) =>
      part.kind === "variable"
        ? undecided.has(part.name)
        : part.kind === "unknown" &&
          part.script !== undefined &&
          this.outputs.get(part.script)?.some === true,
    );
  }

  /** What is fed to a command as it stands on the line. */
  private fed(text: string): Input {
    // Which names a `$` in it stands for is known only once it is run.
    return this.asInput(/[$`]/.test(text) ? { names: [ANY], text } : this.spelledOut(text));
  }

  /** A text with the names that are in it. */
  private spelledOut(text: string): Said {
    this.spend(text.length * PER_CHARACTER);
    const words = text.split(/\s+/).filter(Boolean);
    return { names: words.length > MAX_VALUES ? [ANY] : words, text };
  }

  /** What is read line by line. */
  private linesIn({ names, text }: Input): readonly string[] {
    if (text === undefined) return names;
    this.spend(text.length * PER_CHARACTER);
    const lines = text.split("\n").map((line) => line.trim());
    const said = unique(lines).filter(Boolean);
    return said.length > MAX_VALUES ? [ANY] : said;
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

  /** What a value outside of quotes becomes: words of its own, in which wildcards act. */
  private takenApart(value: string, state: ShellState): string {
    // Where words end can be told in another way.
    if (/\S/.test(state.variables.get("IFS")?.join("") ?? "")) return ANY;
    return value
      .replace(/\s+/g, SPLIT)
      .replaceAll("*", STAR)
      .replaceAll("?", ONE)
      .replaceAll("[", SET);
  }

  private valuesOfPart(part: ShellPart, state: ShellState): readonly string[] {
    switch (part.kind) {
      case "text":
        return [this.windows ? part.text.replace(/%[^%\s]+%|![^!\s]+!/g, ANY) : part.text];
      case "wildcard":
        if (state.looseGlobs) return [ANY];
        return [part.text === "*" ? STAR : part.text === "?" ? ONE : SET];
      case "brace":
        return [BRACE];
      case "variable": {
        const values = this.valueOf(part.name, state);
        return part.quoted ? values : values.map((value) => this.takenApart(value, state));
      }
      case "unknown": {
        if (part.script === undefined) return [ANY];
        const { names, text } = this.outputs.get(part.script) ?? UNKNOWN;
        if (text !== undefined) {
          const said = text.replace(/(?<!\n)\n+$/, "");
          return [part.quoted ? said : this.takenApart(said, state)];
        }
        return names.length === 0 ? [""] : names;
      }
    }
  }

  /** What a word may stand for, before the shell takes it apart. */
  private values(word: ShellWord, state: ShellState): readonly string[] {
    if (!word.dynamic) return [word.text];
    const [stream] = word.scripts ?? [];
    if (/^[<>]\(/.test(word.text) && stream !== undefined) {
      // A file of its own; the commands in it were read.
      this.streams.push(this.outputs.get(stream) ?? UNKNOWN);
      return [`${SEEN}${this.streams.length - 1}`];
    }
    if (!word.parts) return [ANY];
    if (state.looseGlobs && word.parts.some((part) => isSet(part))) return [ANY];
    let made: readonly string[] = [""];
    for (const part of word.parts) {
      const next = this.valuesOfPart(part, state);
      const [only = ""] = next;
      const length =
        next.length === 1
          ? made.length * only.length
          : next.reduce((sum, value) => sum + value.length, 0) * made.length;
      // What was put together so far is written out again for each of several values.
      const again = next.length === 1 ? 0 : made.reduce((sum, value) => sum + value.length, 0);
      this.spend(made.length + length + again * next.length);
      const [start = ""] = made;
      made =
        made.length === 1 && next.length === 1
          ? [start + only]
          : made.flatMap((one) => next.map((value) => one + value));
      if (made.length > MAX_VALUES) made = [ANY];
    }
    return unique(made);
  }

  /** The arguments a word becomes, for each value it may have. */
  private expand(word: ShellWord, state: ShellState): string[][] {
    const given = this.allGiven(word, state);
    if (given !== null) return [given];
    const quotedEmpty = word.text === "" && word.quoted === true;
    const budget = { left: MAX_VALUES * 2 };
    return this.values(word, state).map((made) => {
      const written = made.split(SPLIT).flatMap((value) => {
        if (!value.includes(BRACE)) return [value];
        // Each brace that is written out writes all of the word again.
        this.spend(value.length);
        return braces(value, budget, this.spend);
      });
      this.spend(written.length);
      return unique(written).filter((value) => value !== "" || quotedEmpty);
    });
  }

  /** What `$@` and `$*` stand for, which is all that was given and not one of it; else null. */
  private allGiven({ parts = [] }: ShellWord, state: ShellState): string[] | null {
    const [part] = parts;
    if (parts.length !== 1 || part?.kind !== "variable" || !/^[@*]$/.test(part.name)) return null;
    if (state.undecided.has(part.name)) return null;
    const all = this.valueOf(part.name, state);
    this.spend(all.reduce((sum, value) => sum + value.length, all.length));
    if (part.quoted) return part.name === "@" ? [...all] : [all.join(" ")];
    return all.flatMap((value) => this.takenApart(value, state).split(SPLIT)).filter(Boolean);
  }

  /** The same for each word, all in one list. */
  private expandAll(words: readonly ShellWord[], state: ShellState): string[] {
    return words.flatMap((word) => this.expand(word, state).flat());
  }

  // ---------- commands ----------

  private simple(node: Extract<ShellTree, { kind: "command" }>, state: ShellState): Outcome {
    this.spend(PER_COMMAND * state.folders.length);
    const words = [...node.words, ...node.redirects.map(({ target }) => target)];
    this.scriptsOf([...node.assignments, ...words], state);
    return this.withOneOf(
      words.some((word) => this.hasOneOf(word, state)),
      () => this.follows(node, state),
    );
  }

  /** Follows what has, if `isOne`, only one of the values it is followed with. */
  private withOneOf<T>(isOne: boolean, run: () => T): T {
    const before = this.isUndecided;
    this.isUndecided ||= isOne;
    const result = run();
    this.isUndecided = before;
    return result;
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
      // Some file was written, and which one is not known.
      if (op.includes(">") && files.some(hasMark)) local = this.wrote(local);
      // Where output goes is looked at only when the line says it.
      this.add(
        local,
        files.filter((text) => reads || !hasMark(text)).map((text) => ({ text })),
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

  /** The files of `state` once `text` was written to `names`. */
  private withFiles(
    state: ShellState,
    names: readonly string[],
    text: string | null,
  ): ShellState["files"] {
    if (names.length === 0) return state.files;
    this.spend(state.files.size + names.length * PER_LOOKUP);
    const files = new Map(state.files);
    for (const name of names) {
      for (const path of this.pathsOf(name, state)) {
        const before = files.get(path);
        if (before && text) this.spend((before.length + text.length) * PER_CHARACTER);
        // With one line more it is told to ignore more, but for `!taxes`.
        this.tookIgnored ||= IGNORE_FILE.test(name) && (text === null || text.includes("!"));
        // What was in it may still be: it is not looked at which of the two it is.
        files.set(path, before && text !== null ? `${before}\n${text}` : text);
      }
    }
    return files;
  }

  private pathsOf(name: string, state: ShellState): string[] {
    if (hasMark(name)) return [];
    return state.folders.flatMap(({ path, loose }) =>
      loose ? [] : [locate(name, path, false, this.home).path],
    );
  }

  /** What is in files the line itself writes, or gives as `<(...)`. */
  private contentsOf(names: readonly string[], state: ShellState): Said {
    const stream = names.length === 1 ? this.streamOf(names[0] ?? "") : null;
    if (stream) return stream;
    const texts = names.map((name) => this.contentOf(name, state) ?? null);
    if (texts.length === 0 || texts.some((text) => text === null)) return UNKNOWN;
    const length = texts.reduce((sum, text) => sum + (text?.length ?? 0), 0);
    this.spend(length * PER_CHARACTER);
    return this.spelledOut(texts.join("\n"));
  }

  /** What `<(...)` gives to read, by the name its place is held with. */
  private streamOf(name: string): Said | null {
    return /^\uE004\d+$/.test(name) ? (this.streams[Number(name.slice(1))] ?? UNKNOWN) : null;
  }

  /** The same of one; null when the line writes it but does not say what, undefined for others. */
  private contentOf(name: string, state: ShellState): string | null | undefined {
    const handle = /^(?:-|\/dev\/stdin|\/(?:dev|proc\/self)\/fd\/(\d+))$/.exec(name);
    // What the others were opened for is not kept apart.
    if (handle) return /[1-9]/.test(handle[1] ?? "") ? null : (state.input.text ?? null);
    const stream = this.streamOf(name);
    if (stream) return stream.text ?? null;
    if (state.files.size === 0) return undefined;
    const found = this.pathsOf(name, state).map((path) => state.files.get(path));
    return found.length === 0
      ? undefined
      : found.every((one) => one === found[0])
        ? found[0]
        : null;
  }

  /** The shell after `NAME=value ...`, of which each may be made of those before it. */
  private assigned(words: readonly ShellWord[], state: ShellState): ShellState {
    if (words.length === 0) return state;
    return this.withVariables(state, (set, sofar) => {
      for (const word of words) {
        const name = /^([A-Za-z_][A-Za-z0-9_]*)(\[[^\]]*\])?(\+)?=/.exec(word.text);
        if (!name?.[1]) continue;
        const skip = name[0].length;
        const values =
          name[2] || name[3]
            ? [ANY]
            : this.values(word, sofar).map((value) => value.slice(skip).replaceAll(SPLIT, " "));
        set(name[1], values, !name[2] && !name[3] && this.hasOneOf(word, sofar));
      }
    });
  }

  /** The shell with other variables; `change` is given it to look at as they are set. */
  private withVariables(
    state: ShellState,
    change: (
      set: (name: string, values: readonly string[], isUndecided?: boolean) => void,
      sofar: ShellState,
    ) => void,
  ): ShellState {
    this.spend(state.variables.size + state.undecided.size);
    const variables = new Map(state.variables);
    const undecided = new Set(state.undecided);
    const after = { ...state, variables, undecided };
    change((name, values, isUndecided = false) => {
      this.spend(1 + values.length);
      // Every bash started from here on runs that file first.
      if (name === "BASH_ENV" && values.some((value) => value !== "")) this.runsUnknown(after);
      variables.set(name, values.length > MAX_VALUES ? [ANY] : values);
      if (isUndecided) undecided.add(name);
      else undecided.delete(name);
    }, after);
    return after;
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
  private invoke(args: readonly string[], state: ShellState): Outcome {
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

  /** Something runs that is not known, but for what else is on the line: that may be it. */
  private runsUnknown(state: ShellState): void {
    this.missed();
    this.acted = true;
    this.mayRun(state);
    this.printed = UNKNOWN;
  }

  /** A program was fed with a text and may have put it anywhere. */
  private keep(text: string | undefined, isShell = true): void {
    if (text) this.kept.set(text, isShell || (this.kept.get(text) ?? false));
  }

  /**
   * A program runs that may start any other. What the line itself has for it to run are the texts
   * that programs were fed, and the files it writes: all that may hold a program, and the ones
   * `words` name. What such a text reads the line then may read.
   */
  private mayRun(state: ShellState, words: readonly string[] = []): void {
    if (this.isReading || (this.kept.size === 0 && state.files.size === 0)) return;
    const isNamed = this.namedBy(words, state);
    this.mayRunFiles(state, (path) => !NO_PROGRAM.test(path) || isNamed(path));
    for (const [text, isShell] of this.kept) this.mayRunText(text, state, isShell);
  }

  /** The same for the files that `isIt` says yes to, and nothing else. */
  private mayRunFiles(state: ShellState, isIt: (path: string) => boolean): void {
    if (this.isReading) return;
    this.spend(state.files.size);
    for (const [path, text] of state.files) {
      if (text !== null && isIt(path)) this.mayRunText(text, state, !OTHER_LANGUAGE.test(path));
    }
  }

  /** Whether the name of a file is in one of `words`, or in a variable a program is given. */
  private namedBy(words: readonly string[], state: ShellState): (path: string) => boolean {
    if (state.files.size === 0) return () => false;
    const said = [...words, ...[...state.variables.values()].flat()].join("\n");
    this.spend(state.variables.size + (said.length * state.files.size) / 16);
    return (path) => said.includes(basename(path));
  }

  /**
   * Something may run `text`, or lines of it. It is followed as a whole when it may be in the
   * shell's own language: that of another only looks like commands here and there.
   */
  private mayRunText(text: string, state: ShellState, isShell: boolean): void {
    if (this.isReading || text === "") return;
    const folders = JSON.stringify([state.folders, isShell]);
    const known = this.guessedAt.get(text) ?? new Set<string>();
    if (known.has(folders)) return;
    this.guessedAt.set(text, known.add(folders));
    this.spend(folders.length + text.length / 2);
    const { printed } = this;
    this.isReading = true;
    const start = { ...state, input: NO_INPUT };
    const program = verbOf(/^#!\s*(?:\S*\/env\s+)?(\S+)/.exec(text)?.[1] ?? "");
    const lines = commandLinesIn(text);
    this.guess(() => {
      if (INTERPRETERS.has(program)) this.readScript(program, text, start);
      const whole = isShell ? [text] : [];
      // The scripts of a package.json are what is run by their names.
      const quoted = /^\s*\{/.test(text) ? commandLinesQuotedIn(text) : [];
      for (const line of new Set([...whole, ...lines, ...quoted])) this.script(line, start);
    });
    this.isReading = false;
    this.printed = printed;
  }

  private builtin(verb: string, args: readonly string[], state: ShellState): Outcome | null {
    if (verb === "cd" || verb === "chdir") return this.changeFolder(args, state);
    if ((verb === "pushd" || verb === "popd") && args.some((arg) => /^[-+]\d+$/.test(arg))) {
      // To one of the folders put aside.
      const folders = state.stack.reduce(allFolders, state.folders);
      return same({ ...state, folders, before: state.folders });
    }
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

  /** `cd`; `opened` for a program that goes there itself, to where a link leads. */
  private changeFolder(args: readonly string[], state: ShellState, opened = false): Outcome {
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

  /** `locate`, for a word of which even the beginning may not be known: then it may be anywhere. */
  private located(text: string, { path, loose }: Folder, opened = false): Target {
    const anywhere =
      text.startsWith(ANY) &&
      takesInFolder({ path: this.workspace, loose: true }, { path, loose: false });
    return locate(text, anywhere ? this.workspace : path, loose && !anywhere, this.home, opened);
  }

  /** Whether a folder is there, and all that `text` goes through; null when not looked up. */
  private isFolder(folder: string, text: string): boolean | null {
    const written = writtenOut(text, this.home);
    // `nope/..` fails where there is no `nope`: its `..` is not taken away here.
    const path = isAbsolute(written) ? written : `${folder}/${written}`;
    const known = this.foldersThere.get(path);
    if (known !== undefined) return known;
    this.spend(PER_LOOKUP);
    const there = lookUp(path);
    const found = there === "unknown" ? null : there === "folder";
    this.foldersThere.set(path, found);
    return found;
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
    const fromFile = own.some((arg) => /^(?:-a|--arg-file)/.test(arg));
    let names = fromFile ? [ANY] : state.input.names;
    if (names.length === 0) return same(state);
    let token: string | null = null;
    for (const [index, arg] of own.entries()) {
      const replace = /^(?:-I|-i|--replace=?)(.*)$/s.exec(arg);
      if (replace) token = replace[1] || (arg === "-I" ? (own[index + 1] ?? null) : "{}");
    }
    const quiet = { ...state, input: NO_INPUT };
    // With `-d` or `-0` the names it is given are not told apart by blanks.
    const isWhole = own.some((arg) => /^(?:-[a-zA-Z]*0$|-d|--null|--delim)/.test(arg));
    if (isWhole && !fromFile) names = this.linesIn(state.input);
    // Of what a shell is given only the first is its script, and that may be any of them.
    if (!token && runsLines(verbOf(words[0] ?? ""))) {
      return this.forEachName([...words, ANY], ANY, names, quiet);
    }
    if (token) {
      if (!fromFile) names = this.linesIn(state.input);
      return this.forEachName(words, token, names, quiet);
    }
    const after = this.settled(this.invoke([...words, ...names], quiet));
    return same(after ? this.keepDeeds(state, after) : state);
  }

  /** Runs a command once for each of the names, written where `token` is. */
  private forEachName(
    words: readonly string[],
    token: string,
    names: readonly string[],
    state: ShellState,
  ): Outcome {
    let now = state;
    const parts = words.map((word) => word.split(token));
    const holes = parts.reduce((sum, one) => sum + one.length - 1, 0);
    const length = words.reduce((sum, word) => sum + word.length, 0);
    for (const name of holes === 0 ? names.slice(0, 1) : names) {
      this.spend(length + holes * name.length);
      const after = this.settled(
        this.invoke(
          parts.map((one) => one.join(name)),
          now,
        ),
      );
      if (after) now = this.keepDeeds(now, after);
    }
    return same(now);
  }

  /** `written` has the names from lists of git's as such, and `args` what is known of them. */
  private program(
    verb: string,
    args: readonly string[],
    state: ShellState,
    written: readonly string[],
  ): Outcome {
    const rest = args.slice(1);
    if (verb === "pwd") {
      this.prints(this.valueOf("PWD", { ...state, variables: new Map() }));
      return same(state);
    }
    if (verb === "dirname" && rest.length === 1 && !/^-|[\n\\]/.test(rest[0] ?? "")) {
      const [name = ""] = rest;
      const folder = hasMark(name) ? ANY : posix.dirname(name);
      this.prints([folder], hasMark(name) ? undefined : `${folder}\n`);
      return same(state);
    }
    if (verb === "git") {
      this.spend(PER_GIT_COMMAND * state.folders.length);
      const isElsewhere = [...state.variables.keys()].some((name) => GIT_KEEPS.test(name));
      const isOther = state.gitWrote || this.gitWroteApart || isElsewhere;
      const changed = isOther ? "everything" : state.wrote ? "files" : "nothing";
      const variable = (name: string): string | undefined => {
        const value = state.variables.get(name)?.[0];
        return value && this.withoutLists(value);
      };
      const { home, workspace, spend, tookIgnored } = this;
      const readings = state.folders.map(({ path, loose }) =>
        gitReading(rest, {
          folder: path,
          loose,
          workspace,
          home,
          variable,
          changed,
          tookIgnored,
          spend,
        }),
      );
      const named = this.namedPaths(
        rest.filter((word) => !isExcludingPathspec(word)),
        false,
      );
      const isNew = readings.some((one) => one.isNew && one.operands.length > 0);
      if (isNew && this.acted) this.missed();
      this.addChoices(
        state.folders.map((_, index) => [...(readings[index]?.operands ?? []), ...named]),
        state,
      );
      const only = readings.length === 1 ? readings[0] : undefined;
      const { prints = [ANY], list } = only ?? {};
      const line = JSON.stringify([rest, changed, tookIgnored]);
      this.prints(list ? prints.map((names) => this.listedAs(line, { ...list, names })) : prints);
      const subcommand = readings[0]?.subcommand ?? "";
      const told = GIT_RUNNING.has(subcommand)
        ? rest
        : rest.filter((arg, i) => GIT_TOLD.test(rest[i - 1] ?? "") || GIT_TOLD.test(flagOf(arg)));
      this.gitRuns(subcommand, rest, told, state);
      const at = rest.findIndex((arg) => arg.toLowerCase() === subcommand);
      if (GIT_LOOKING.has(subcommand) || GIT_ASKING.test(rest.slice(at).join(" "))) {
        this.mayRunFiles(state, this.namedBy(told, state));
        return same(state);
      }
      if (!GIT_MESSAGES.has(subcommand)) this.keep(state.input.text);
      const isNamed = this.namedBy(told, state);
      const isTold = told.some((arg) => /hookspath/i.test(arg));
      this.mayRunFiles(state, (path) => isTold || HOOKS.test(path) || isNamed(path));
      const removes = rest.some((arg) => GIT_REMOVING.has(arg));
      const isRule = (arg: string): boolean =>
        /excludesfile/i.test(arg) || (removes && IGNORE_FILE.test(arg));
      this.tookIgnored ||= takesIgnored(subcommand, rest) || rest.some(isRule);
      const removed = state.removed || removes;
      return same({ ...this.wrote(state), removed, gitWrote: true });
    }
    const { input } = state;
    const isReading = SEARCHES.has(verb) || readsFiles(verb);
    const reading = fileReading(verb, isReading ? written.slice(1) : rest, input);
    if (reading) {
      const { prints, text = reading.text } = this.handedOn(verb, rest, state) ?? reading;
      this.prints(prints ?? [ANY], text, reading.some);
    }
    const operands = reading?.operands ?? [];
    if (!SEARCHES.has(verb) && !NAMES_ONLY.has(verb)) {
      // The program itself is a file of its own only where it is written as a path.
      operands.push(...this.namedPaths(args.slice(0, 1), false));
      operands.push(...this.namedPaths(withoutLeftOut(verb, rest), readsFiles(verb)));
    }
    // What a link leads to is read by whatever goes through it.
    if (verb === "ln") operands.push(...linked(rest));
    // Names that only the running shell knows may be of anything, for a program of any kind.
    if (reading === null && !NAMES_ONLY.has(verb)) {
      const loose = rest.filter(
        (text, i) => hasMark(text) && !text.startsWith(ANY) && !written[i + 1]?.startsWith(LISTED),
      );
      operands.push(...loose.map((text) => ({ text, whole: true, unsure: true })));
      operands.push(...written.filter((text) => text.startsWith(LISTED)).map((text) => ({ text })));
    }
    this.add(state, operands);
    // What it finds is there before anything is done with it.
    if (verb === "find") this.findRuns(rest, state);
    for (const run of reading?.runs ?? []) this.runsOnEach(run, reading?.base, state);
    if (runsScripts(verb)) this.scripted(verb, rest, state);
    this.rewrote ||= /^g?sed$/.test(verb) && rest.some((arg) => /^-(?:\w*i|-in-place)/.test(arg));
    const looks = LOOKING.has(verb) || (reading !== null && !REMOVING.has(verb));
    if (!looks || this.rewrote || MAKING.has(verb) || verb === "tee") {
      this.tookIgnored ||= rest.some((arg) => IGNORE_FILE.test(arg));
    }
    const isScript = INTERPRETERS.has(verb) || (runsScripts(verb) && mayAct(rest));
    if (isScript || !(looks || HANDLING.has(verb))) {
      // It may do anything with what it is fed or told (`busybox sh <<EOF`, `watch "..."`).
      if (!isScript && input.text) this.mayRunText(input.text, state, true);
      for (const [i, arg] of isScript || SENDING.has(verb) ? [] : rest.entries()) {
        const isMessage = MESSAGE_FLAG.test(rest[i - 1] ?? "") || arg.startsWith("-");
        if (/\s/.test(arg) && !isMessage) this.mayRunText(arg, state, false);
      }
      if (!SENDING.has(verb)) this.runsBehind(rest, state);
      this.mayRun(state, rest);
    } else if (this.startsOther(verb, rest, state)) {
      if (input.text) this.mayRunText(input.text, state, true);
      this.mayRun(state, rest);
    }
    // What goes on whole is followed from there: into a file, a pipe or a variable.
    if (this.printed.text !== input.text) this.keep(input.text, !INTERPRETERS.has(verb));
    let { files, made } = state;
    if (verb === "tee") {
      const names = rest.filter((arg) => !arg.startsWith("-"));
      files = this.withFiles(state, names, input.text ?? null);
    }
    if (verb === "mkdir" || verb === "md") {
      this.spend(made.size + rest.length * PER_LOOKUP);
      made = new Set([...made, ...rest.flatMap((text) => this.pathsOf(text, state))]);
    }
    if (looks) {
      this.acted ||= MAKING.has(verb) || (runsScripts(verb) && mayAct(rest));
      return same(files === state.files ? state : { ...state, files });
    }
    const removed = state.removed || REMOVING.has(verb);
    return same({ ...this.wrote(state), made, removed });
  }

  /** What a program that is not known may be told to run (`pnpm exec`, `npm run env --`). */
  private runsBehind(args: readonly string[], state: ShellState): void {
    this.spend(args.length);
    // `.` is the folder here, not the command that reads a script.
    const verbs = args.map((arg) => (arg === "." || /\s/.test(arg) ? "" : verbOf(arg)));
    const told = verbs.findIndex(runsLines);
    const at = told === -1 ? verbs.indexOf("git") : told;
    const next = args[verbs.indexOf("git", at) + 1] ?? "";
    // `apt install git curl` names programs and runs none of them.
    const isNamed = verbs.includes("git", at) && !next.startsWith("-") && !isSubcommand(next);
    if (at === -1 || isNamed) return;
    const { printed } = this;
    this.leaves(this.guess(() => this.invoke(args.slice(at), state)));
    this.printed = printed;
  }

  /** What git is told to run by itself (`bisect run`, `rebase --exec`, `-c alias.x='!...'`). */
  private gitRuns(
    subcommand: string,
    args: readonly string[],
    told: readonly string[],
    state: ShellState,
  ): void {
    const { printed } = this;
    this.guess(() => {
      for (const text of told) {
        for (const line of commandLinesIn(text.replace(/^[\w.-]+=/, ""))) this.script(line, state);
      }
      const at = args.findIndex((arg) => arg === "run" || arg === "foreach");
      if (!GIT_RUNNING.has(subcommand) || at === -1) return;
      const words = args.slice(at + 1).filter((arg, i) => i > 0 || !arg.startsWith("-"));
      if (subcommand === "submodule") this.script(words.join(" "), state);
      else this.invoke(words, state);
    });
    this.printed = printed;
  }

  /** Whether a flag names a program to start that is a shell, or a file the line writes. */
  private startsOther(verb: string, args: readonly string[], state: ShellState): boolean {
    return args.some((arg, i) => {
      const [, flag = args[i - 1] ?? "", value = arg] = /^(--?[\w-]+)=(.*)$/s.exec(arg) ?? [];
      if (!STARTING.test(flag) && STARTING_BY.get(verb) !== flag) return false;
      const word = value.replace(/^exec=/, "").split(/\s/, 1)[0] ?? "";
      return (
        SHELL_INTERPRETER_CMDS.has(verbOf(word)) ||
        (/\w/.test(word) && !word.startsWith("/dev/") && this.contentOf(word, state) !== undefined)
      );
    });
  }

  private wrote(state: ShellState): ShellState {
    this.acted = true;
    return { ...state, wrote: true };
  }

  /** What a program hands on unchanged, when the line itself says what that is. */
  private handedOn(
    verb: string,
    args: readonly string[],
    state: ShellState,
  ): { prints: readonly string[]; text?: string } | null {
    const files = args.filter((arg) => arg === "-" || !arg.startsWith("-"));
    if (verb !== "tee" && verb !== "cat") return null;
    const { input } = state;
    const isFed = verb === "tee" || files.length === 0;
    const { names, text } = isFed ? input : this.contentsOf(files, state);
    return text === undefined ? null : { prints: names, text };
  }

  /** A script handed to a program that runs it: on its line, in what it is fed, or in a file. */
  private scripted(verb: string, args: readonly string[], state: ShellState): void {
    const file = args.find((arg) => !arg.startsWith("-"));
    // To `sed 's/a/b/'` what it is fed is only text.
    const isFed = INTERPRETERS.has(verb) || mayAct(args);
    const texts = [
      ...args,
      (isFed ? state.input.text : null) ?? "",
      (file === undefined ? null : this.contentOf(file, state)) ?? "",
    ];
    for (const text of new Set(texts)) this.readScript(verb, text, state);
  }

  private readScript(verb: string, text: string, state: ShellState): void {
    if (text === "") return;
    this.spend(text.length);
    const { paths, folders, lines, commands } = namedInScript(verb, text);
    this.add(state, this.namedPaths(paths, false));
    this.guess(() => {
      this.add(
        state,
        folders.map((name) => ({ text: name, whole: true })),
      );
      for (const line of lines) this.script(line, state);
      for (const command of commands) this.invoke(command, state);
    });
  }

  /** The commands `find` runs on what it finds. */
  private findRuns(args: readonly string[], state: ShellState): void {
    for (let at = 0; at < args.length; at += 1) {
      const how = /^-(?:exec|ok)(dir)?$/.exec(args[at] ?? "");
      if (!how) continue;
      let end = at + 1;
      while (end < args.length && args[end] !== ";" && args[end] !== "+") end += 1;
      const folders = how[1]
        ? state.folders.map(({ path }) => ({ path, loose: true }))
        : state.folders;
      this.runsOnEach(args.slice(at + 1, end), undefined, { ...state, folders });
      at = end;
    }
  }

  /** Runs a command on what was just printed, in `folder` when there is one. */
  private runsOnEach(run: readonly string[], folder: string | undefined, state: ShellState): void {
    const { printed } = this;
    const there =
      folder === undefined ? state : (this.changeFolder([folder], state, true).yes ?? state);
    this.leaves(this.forEachName(run, EACH, printed.names, { ...there, input: NO_INPUT }));
    this.printed = printed;
  }

  // ---------- what is read ----------

  /** Arguments that are paths by their look, or any at all of a program that reads files. */
  private namedPaths(args: readonly string[], anyWord: boolean): Operand[] {
    return args.flatMap((arg) => {
      const equals = arg.indexOf("=");
      if (arg.startsWith("-") && equals <= 0) return [];
      const written = arg.startsWith("-") ? arg.slice(equals + 1) : arg;
      const text = written.replace(/^file:(?:\/\/(?:localhost(?=\/))?)?/i, "");
      if (text === "" || text.length > 4096 || hasMark(text)) return [];
      if (/^[a-z][a-z0-9+.-]*:\/\//i.test(text)) return [];
      return anyWord || /[\\/.~]/.test(text) ? [{ text }] : [];
    });
  }

  /** The word that stands for one of the names in the list that git prints for `line`. */
  private listedAs(line: string, list: GitList & { names: string }): string {
    // The same one each time round a loop.
    const isIt = (one: (typeof this.lists)[number]): boolean =>
      one.line === line && one.folder === list.folder && one.names === list.names;
    this.spend(this.lists.length);
    const known = this.lists.findIndex(isIt);
    if (known === -1) this.lists.push({ ...list, line });
    return `${LISTED}${known === -1 ? this.lists.length - 1 : known}${LISTED}`;
  }

  /** A word with what is known of such names instead. */
  private withoutLists(word: string): string {
    if (!word.includes(LISTED)) return word;
    return word.replace(FROM_LIST, (_, index: string) => this.lists[Number(index)]?.names ?? ANY);
  }

  /** An operand that is a name from a list of git's: git is asked what that may be. */
  private fromList(operand: Operand, { path, loose }: Folder): readonly Operand[] {
    if (!operand.text.includes(LISTED)) return [operand];
    const [, index] = /^\uE007(\d+)\uE007$/.exec(operand.text) ?? [];
    const list = index === undefined ? undefined : this.lists[Number(index)];
    if (!list || loose || operand.from !== undefined || physical(path) !== list.folder) {
      return [{ ...operand, text: this.withoutLists(operand.text) }];
    }
    return list.operands.map((one) => ({ ...one, unsure: true }));
  }

  private lookup(operand: Operand, folder: Folder): Lookup {
    const { text, from, loose, whole, ...how } = operand;
    // What has a folder of its own to start from is git's.
    const target =
      from === undefined
        ? this.located(text, folder, true)
        : locate(text, from, loose ?? false, this.home);
    return {
      ...target,
      ...how,
      ...(whole ? { whole } : {}),
      ...(this.guessing > 0 || this.isUndecided ? { unsure: true } : {}),
    };
  }

  private add(state: ShellState, operands: readonly Operand[]): void {
    this.addChoices(
      state.folders.map(() => operands),
      state,
    );
  }

  /** What is read in each of the folders the shell may be in. */
  private addChoices(operands: readonly (readonly Operand[])[], state: ShellState): void {
    if (operands.every((own) => own.length === 0)) return;
    // What git is told to ignore may have been changed as well.
    const isChanged = this.acted || this.rewrote || state.files.size > 0;
    const choices = state.folders.map((folder, index) => {
      const lookups = new Map<string, Lookup>();
      const own = (operands[index] ?? []).flatMap((operand) => this.fromList(operand, folder));
      const length = own.reduce((sum, { text }) => sum + text.length, 0);
      this.spend(length * PER_CHARACTER + own.length * PER_NAME);
      for (const operand of own) {
        const { notIgnored, ...lookup } = this.lookup(operand, folder);
        if (lookup.rest.some((name) => name.includes(SEEN))) continue;
        lookups.set(JSON.stringify(lookup), {
          ...lookup,
          ...(this.acted ? { mayAppear: true } : {}),
          ...(notIgnored && !isChanged ? { notIgnored } : {}),
        });
      }
      // Of one file named twice, what is on disk is looked up once.
      this.spend(lookups.size * PER_LOOKUP);
      return [...lookups.values()];
    });
    if (choices.every((lookups) => lookups.length === 0)) return;
    const key = JSON.stringify(choices);
    if (this.known.has(key)) return;
    this.known.add(key);
    this.reaches.push({ choices });
  }
}

/** What `ln` is told to lead to; without `-s` from here, with it from where the link is. */
function linked(args: readonly string[]): Operand[] {
  const names = args.filter((arg) => !arg.startsWith("-"));
  const link = names.at(-1) ?? "";
  const places = names.length < 2 ? [""] : ["", `${posix.dirname(link)}/`, `${link}/`];
  return names.flatMap((name) =>
    (/^[/~]/.test(name) ? [""] : places).map((place) => ({
      text: place + name,
      whole: true,
      unsure: true,
    })),
  );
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

/** A list ends the way its last command does, in the state all of them left. */
function withLast(state: ShellState, last: Outcome): Outcome {
  if (last.yes && last.no && last.yes !== last.no) return last;
  return {
    yes: last.yes && state,
    no: last.no && state,
    ...(last.expect ? { expect: last.expect } : {}),
  };
}

/** `{a,b}` written out; what cannot be, or is too much, is any text. */
function braces(word: string, budget: { left: number }, spend: (work: number) => void): string[] {
  const open = word.indexOf(BRACE);
  if (open === -1) return [word];
  const before = word.slice(0, open);
  budget.left -= 1;
  if (budget.left < 0) return [before + ANY];
  spend(word.length);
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
  return choices.flatMap((choice) => braces(before + choice + after, budget, spend));
}

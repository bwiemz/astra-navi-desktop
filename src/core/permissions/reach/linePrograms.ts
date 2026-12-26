import { basename, join, posix } from "node:path";
import { SHELL_INTERPRETER_CMDS, WRAPPER_SPECS } from "../../riskRules/shared.ts";
import {
  EACH,
  fileReading,
  INTERPRETERS,
  readsFiles,
  SEARCHES,
  withoutLeftOut,
} from "./fileCommands.ts";
import { isToldMore, toldToGit } from "./fromVariables.ts";
import { gitReading, type GitSetting, isSubcommand, takesIgnored } from "./gitCommands.ts";
import {
  actsOnFound,
  isGitsFolder,
  mayBeGits,
  mayFindGits,
  namesGits,
  onlyLooks,
} from "./gitsOwn.ts";
import { IGNORE_FILE, LineWords, PER_CHARACTER, PER_LOOKUP } from "./lineWords.ts";
import { lookUp } from "./onDisk.ts";
import { ANY, hasMark, LISTED, MAX_PATH_LENGTH, type Operand, SEEN } from "./operands.ts";
import { isExcludingPathspec } from "./pathspecs.ts";
import {
  commandLinesIn,
  commandLinesQuotedIn,
  mayAct,
  namedInScript,
  runsScripts,
  verbOf,
} from "./scripts.ts";
import {
  NO_INPUT,
  type Outcome,
  type Said,
  same,
  type ShellState,
  takesInFolder,
  UNKNOWN,
} from "./shellState.ts";

/**
 * What the programs a line starts read and do, git among them, and which texts and files they may
 * run in turn: the ones the line itself has for them.
 */

const PER_GIT_COMMAND = 400;
/** Files that hold no program, whatever is written in them. */
const NO_PROGRAM = /\.(?:md|mdx|rst|html?|xml|svg|s?css|less|csv|tsv|lock|ipynb)$/i;

/** Files in another language than the shell's: what they have one run is on lines of its own. */
const OTHER_LANGUAGE =
  /\.(?:[cm]?[jt]sx?|vue|svelte|jsonc?|json5|ya?ml|toml|sql|py|pyi|rb|pl|pm|go|rs|java|kts?|swift|cs|[ch]pp|cc|[ch]|m|php|lua|dart)$/i;

/** Where the programs are that git runs by itself. */
const HOOKS = /[\\/](?:\.git|\.husky|[^\\/]*hooks)[\\/]/i;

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

/** What git does with a text it is fed that is a message, and nothing else. */
const GIT_MESSAGES: ReadonlySet<string> = new Set(["commit", "merge", "notes", "tag"]);

export const DECLARING: ReadonlySet<string> = new Set([
  "export",
  "local",
  "readonly",
  "declare",
  "typeset",
]);

const LINES: ReadonlySet<string> = new Set(["eval", "source", "."]);
export const LEAVING: ReadonlySet<string> = new Set(["exit", "return", "break", "continue"]);

/** Commands that print nothing unless something is wrong. */
export const SILENT: ReadonlySet<string> = new Set([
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

export abstract class LinePrograms extends LineWords {
  /**
   * What programs were fed and may have put anywhere, a file they made included; true for a text
   * that may be the shell's own language as a whole.
   */
  private readonly kept = new Map<string, boolean>();
  /** Texts that something may have run, with the folders it did so in. */
  private readonly guessedAt = new Map<string, Set<string>>();
  /** True while one of those is followed: what it starts may run the others too, but once is enough. */
  private isReading = false;
  /** Git ran in a shell of its own, or another program, and may have changed what it keeps. */
  private gitWroteApart = false;

  /** Among the names that were found may be those of git's own files. */
  private foundGits = false;
  /** Her own variables, once they were asked for: each look at them goes to the system. */
  private ownKnown: NodeJS.ProcessEnv | null = null;

  /** Runs a command line in a shell of its own; returns what it prints. */
  abstract script(line: string, state: ShellState): Said;
  /** One command with its arguments. */
  protected abstract invoke(args: readonly string[], state: ShellState): Outcome;
  /** `cd`; `opened` for a program that goes there itself, to where a link leads. */
  protected abstract changeFolder(
    args: readonly string[],
    state: ShellState,
    opened?: boolean,
  ): Outcome;

  /** What has run apart from the shell that goes on leaves this behind. */
  protected leaves({ yes, no }: Outcome): void {
    this.gitWroteApart ||= yes?.gitWrote === true || no?.gitWrote === true;
  }

  /** Something runs that is not known, but for what else is on the line: that may be it. */
  protected override runsUnknown(state: ShellState): void {
    this.missed();
    this.acted = true;
    this.mayRun(state);
    this.printed = UNKNOWN;
  }

  /** A program was fed with a text and may have put it anywhere. */
  protected keep(text: string | undefined, isShell = true): void {
    if (text) this.kept.set(text, isShell || (this.kept.get(text) ?? false));
  }

  /**
   * A program runs that may start any other. What the line itself has for it to run are the texts
   * that programs were fed, and the files it writes: all that may hold a program, and the ones
   * `words` name. What such a text reads the line then may read.
   */
  protected mayRun(state: ShellState, words: readonly string[] = []): void {
    if (this.isReading || (this.kept.size === 0 && state.files.size === 0)) return;
    const isNamed = this.namedBy(words, state);
    this.mayRunFiles(state, (path) => !NO_PROGRAM.test(path) || isNamed(path));
    for (const [text, isShell] of this.kept) this.mayRunText(text, state, isShell);
  }

  /** The same for the files that `isIt` says yes to, and nothing else. */
  protected mayRunFiles(state: ShellState, isIt: (path: string) => boolean): void {
    if (this.isReading) return;
    this.spend(state.files.size);
    for (const [path, text] of state.files) {
      if (text !== null && isIt(path)) this.mayRunText(text, state, !OTHER_LANGUAGE.test(path));
    }
  }

  /** Whether the name of a file is in one of `words`, or in a variable a program is given. */
  protected namedBy(words: readonly string[], state: ShellState): (path: string) => boolean {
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

  /** Runs a command once for each of the names, written where `token` is. */
  protected forEachName(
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

  /** Whether what is at one of the names may be a file git goes by. */
  protected areGits(names: readonly string[], state: ShellState): boolean {
    // One that is too long for a path is only gone through once, which the rest of it costs by far.
    const paths = names.filter(({ length }) => length <= MAX_PATH_LENGTH);
    const length = paths.reduce((sum, path) => sum + path.length, 0);
    this.spend(length * PER_CHARACTER + names.length);
    if (state.folders.some(({ path }) => isGitsFolder(path)) || names.some(namesGits)) return true;
    const spend = (): void => this.spend(2 * PER_LOOKUP);
    return paths.some((name) => {
      if (name.startsWith("-") || name.includes("=")) return false;
      if (name.includes(SEEN)) return this.foundGits;
      return state.folders.some((folder) => mayBeGits(name, this.located(name, folder), spend));
    });
  }

  /** Whether a program may change what git goes by. */
  private changesGits(verb: string, args: readonly string[], state: ShellState): boolean {
    if (verb === "git" || onlyLooks(verb)) return false;
    if (verb === "find" || verb === "fd" || verb === "fdfind") {
      const isFound = mayFindGits(verb, args) && this.hasGits(verb === "find" ? args : [], state);
      this.foundGits ||= isFound;
      return isFound && actsOnFound(args, verbOf);
    }
    if (INTERPRETERS.has(verb) && state.input.text && namesGits(state.input.text)) return true;
    return this.areGits(withoutLeftOut(verb, args), state);
  }

  /** Whether git's folder is in one of those `find` starts from. */
  private hasGits(args: readonly string[], state: ShellState): boolean {
    const end = args.findIndex((arg) => /^[-(!]/.test(arg));
    const roots = end === -1 ? args : args.slice(0, end);
    return (roots.length > 0 ? roots : ["."]).some((root) => {
      if (hasMark(root) || namesGits(root) || state.folders.some(({ loose }) => loose)) return true;
      this.spend(state.folders.length * PER_LOOKUP);
      return this.pathsOf(root, state).some(
        (path) =>
          takesInFolder({ path, loose: true }, { path: this.workspace, loose: false }) ||
          lookUp(join(path, ".git")) !== "nothing",
      );
    });
  }

  /** `written` has the names from lists of git's as such, and `args` what is known of them. */
  protected program(
    verb: string,
    args: readonly string[],
    before: ShellState,
    written: readonly string[],
  ): Outcome {
    const rest = args.slice(1);
    const isChange = !before.gitWrote && this.changesGits(verb, rest, before);
    const state = isChange ? { ...before, gitWrote: true } : before;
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
      const { elsewhere, unknown: isToldMore } = toldToGit(state.variables, this.own);
      const isOther = state.gitWrote || this.gitWroteApart || elsewhere;
      const changed: GitSetting["changed"] = isOther
        ? "everything"
        : state.wrote
          ? "files"
          : "nothing";
      const variable = (name: string): string | undefined => {
        const values = state.variables.get(name);
        const value = values ? values[0] : this.own[name];
        return value && this.withoutLists(value);
      };
      const { home, workspace, spend, tookIgnored } = this;
      const { input } = state;
      const kept = rest.filter((word) => !isExcludingPathspec(word));
      // What it leaves out does not count when a variable may say otherwise.
      const isGuess = isToldMore && kept.length < rest.length;
      const readings = state.folders.map(({ path, loose }) => {
        const where = { folder: path, loose, workspace, home, variable };
        const setting = { ...where, changed, tookIgnored, input, spend };
        const reading = gitReading(isGuess ? kept : rest, setting);
        if (!isGuess) return reading;
        return { ...reading, operands: reading.operands.map((one) => ({ ...one, unsure: true })) };
      });
      const named = this.namedPaths(kept, false);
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
    const isTold = (): boolean => isToldMore(verb, state.variables, this.own);
    const operands = (reading?.operands ?? []).map((one) => {
      if (!(one.skips || one.notIgnored) || !isTold()) return one;
      const all: Operand = { ...one, unsure: true };
      delete all.skips;
      delete all.notIgnored;
      return all;
    });
    if (!SEARCHES.has(verb) && !NAMES_ONLY.has(verb)) {
      // The program itself is a file of its own only where it is written as a path.
      operands.push(...this.namedPaths(args.slice(0, 1), false));
      const read = withoutLeftOut(verb, rest);
      operands.push(...this.namedPaths(read, readsFiles(verb)));
      if (read.length < rest.length && isTold()) {
        const named = this.namedPaths(rest, readsFiles(verb));
        operands.push(...named.map((one) => ({ ...one, unsure: true })));
      }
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
    const environment = environmentMade(verb, rest);
    if (environment !== null && this.isPythons(state)) {
      // What it puts there only says where its programs are.
      files = this.withFiles(state, [`${environment}/bin/activate`], "");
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
  protected runsBehind(args: readonly string[], state: ShellState): void {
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

  protected wrote(state: ShellState): ShellState {
    this.acted = true;
    return { ...state, wrote: true };
  }

  private get own(): NodeJS.ProcessEnv {
    this.ownKnown ??= { ...process.env };
    return this.ownKnown;
  }

  /** Whether Python's own `venv` runs, and none that is in the folder the shell is in. */
  private isPythons(state: ShellState): boolean {
    this.spend(3 * PER_LOOKUP);
    const names = ["venv.py", "virtualenv.py", "venv/__init__.py"].flatMap((name) =>
      this.pathsOf(name, state),
    );
    return names.every((path) => !state.files.has(path) && lookUp(path) === "nothing");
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
}

/** The folder that `python -m venv` or `virtualenv` makes an environment in, if a line does. */
function environmentMade(verb: string, args: readonly string[]): string | null {
  const isIt =
    /^python[\d.]*$/.test(verb) && args[0] === "-m" && /^(?:venv|virtualenv)$/.test(args[1] ?? "");
  if (!isIt && verb !== "virtualenv") return null;
  const names = args.slice(isIt ? 2 : 0).filter((arg) => !arg.startsWith("-"));
  return names.length === 1 && !hasMark(names[0] ?? "") ? (names[0] ?? null) : null;
}

/** Commands of which an argument is itself a command. */
export function runsLines(verb: string): boolean {
  return SHELL_INTERPRETER_CMDS.has(verb) || WRAPPER_SPECS.has(verb) || LINES.has(verb);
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

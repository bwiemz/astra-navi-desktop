import { createHash } from "node:crypto";
import { posix } from "node:path";
import {
  bareCommand,
  clearedBy,
  isConditional,
  isOption,
  isScript,
  operands,
  programName,
  remakes,
  REMOVES,
  startedBy,
  writtenBy,
  type Clearing,
} from "./commandWords.ts";
import { deedOf, mayNameADeed, type Deed } from "./deeds.ts";
import { extractShellInterpreterScript } from "./riskRules/shellUnwrap.ts";
import { SHELL_INTERPRETER_CMDS } from "./riskRules/shared.ts";
import { isReadOnlyWords } from "./shell.ts";
import { scanShell, type Redirect, type SimpleCommand, type Subshell } from "./shellWords.ts";

/** One command of a command line: what it does, and what tells whether it was run. */
export interface CommandStep {
  /**
   * What making it again does. "look": nothing. "deed": the same once more, for good (`Deed`).
   * "work": anything else, a test and a build as much as a program that is not known.
   */
  readonly kind: "look" | "work" | "deed";
  /** The command as it is written, with what is handed to it. */
  readonly does: string;
  /** The folder it runs in, seen from the one the line starts in; "" for that one. */
  readonly folder: string;
  readonly deed: Deed | null;
  /**
   * "nothing": it was run if the line was. "success": it was run if the line worked.
   * "unknown": how the line ended does not tell.
   */
  readonly needs: "nothing" | "success" | "unknown";
  /** The files it writes, seen from the folder the line starts in. */
  readonly writes: readonly string[];
  /** What they held before is gone then. */
  readonly writesAnew: boolean;
  /** What it clears away, or may clear for what it makes, seen the same way. */
  readonly clears: Clearing;
  /** The files it goes by: the script it is, and what it is told to work on. */
  readonly goesBy: readonly string[];
  /** A test or a build: what it makes can be made again. */
  readonly remakes: boolean;
  /** The command as a message names it. */
  readonly shown: string;
}

/** What most steps have in common. */
export const PLAIN_STEP = {
  folder: "",
  deed: null,
  needs: "nothing",
  writes: [],
  writesAnew: false,
  clears: { paths: [], isCertain: false, isWide: false },
  goesBy: [],
  remakes: false,
} as const satisfies Partial<CommandStep>;

/** What the commands of a pipeline so far hand to the next one. */
interface Piped {
  readonly input: string;
  /** The file it is, when all they do is "cat" that one. */
  readonly file: string | null;
}

const NOTHING_PIPED: Piped = { input: "", file: null };

/**
 * How much of one line is read: more than anyone types, and little enough that reading it holds
 * nothing up. Of what is longer, only the lines that may hold a deed are read.
 */
const MAX_CHARS_READ = 3_000;
const MAX_COMMANDS_READ = 40;
const MAX_WORDS_READ = 500;
const MAX_DEEDS_READ = 10;
/** So many texts that are written out in a line are taken out of it before it is read. */
const MAX_TEXTS = 20;
const MIN_CHARS_TAKEN_OUT = 200;
/** No system opens a longer path, so one is not worked out: where it leads is not known. */
const MAX_PATH_CHARS = 4_096;

/** What is still to be read of a line, with all the lines inside it ("bash -c '...'"). */
interface Reading {
  commandsLeft: number;
  /** How many more of the commands past those are read that may be deeds. */
  deedsLeft: number;
}
/** How much of a command is looked at to tell that. */
const MAX_CHARS_SHOWN = 500;

/** How deep "bash -c '...'" is read. */
const MAX_NESTED_LINES = 3;
/** Ends one list of `&&` and `||` and begins the next. */
const LIST_END = /^(?:[;&\n]|;;&?|;&)$/;
const PIPE = /^\|&?$/;
const CHANGES_FOLDER = /^(?:cd|chdir|pushd|set-location)$/i;
/** Files that keep nothing and hand over nothing. */
const NO_FILE = /^(?:\/dev\/(?:null|stderr|stdout|tty)|\$null|nul)$/i;
/** The folder a line is in, spelled out by the line itself. */
const THIS_FOLDER = /^(?:\$PWD|\$\{PWD\}|\$\(pwd\)|%CD%)(?=[\\/])/;

/** Set something for the rest of the line only, wait, or show an answer. */
const PASSES =
  /^(?::|\[{1,2}|cd|chdir|exit|export|false|popd|pushd|return|set|setlocal|shopt|sleep|test|true|ulimit|umask|unset|wait)$/;
/** What the programs with sub-commands call a look. */
const SHOWS =
  /^(?:describe|diff|images|info|inspect|list|logs?|ls|outdated|ps|show|stats|status|top|view)$/;
/** They show what they are given, unless told to put it somewhere or to run something. */
const FILTERS = /^(?:awk|gawk|jq|sed|tree|xxd)$/;
const DOES_MORE = /^-(?:[fior]|-in-place)|[>|]\s*["'(]|\b(?:getline|system)\b/;
/** Files that only set up the shell reading them. */
const SHELL_SETUP =
  /(?:^|[\\/])(?:activate(?:\.\w+)?|\.env(?:\.\w+)*|env|\.\w*(?:profile|rc)|nvm\.sh)$/i;

/** Stands for a text wherever only its being the same one matters. */
export function digest(text: string): string {
  return createHash("sha256").update(text).digest("base64");
}

/** Where "cd -" leads: no one can tell from the line. */
const UNKNOWN_FOLDER = "-";

/** True for a folder that does not say where it is seen from the one the line starts in. */
export function isAbsoluteFolder(folder: string): boolean {
  return /^(?:[/~$%-]|[A-Za-z]:)/.test(folder);
}

function folderIn(outer: string, inner: string): string {
  if (inner === "") return outer;
  if (outer.length + inner.length > MAX_PATH_CHARS) return UNKNOWN_FOLDER;
  const whole = isAbsoluteFolder(inner) ? inner : posix.join(outer, inner);
  const short = posix.normalize(whole).replace(/(?<=.)\/$/, "");
  return short === "." ? "" : short;
}

/** The folder a script is in, seen from the start of the line, and its path as it is written. */
function scriptAt(
  first: string,
  folder: string,
): { readonly folder: string; readonly path: string } {
  if (!isScript(first) || first.length > MAX_PATH_CHARS) return { folder, path: first };
  const path = posix.normalize(first.replace(THIS_FOLDER, ".").replace(/\\/g, "/"));
  return { folder: folderIn(folder, posix.dirname(path)), path };
}

/** True for a command that changes nothing that is seen after the line. */
function isLook(words: readonly string[]): boolean {
  const [first = "", ...args] = words;
  if (first === "" || isReadOnlyWords([...words])) return true;
  if (/^(?:\.|source)$/.test(first)) return SHELL_SETUP.test(args[0] ?? "");
  const program = programName(first);
  if (program === "curl")
    return !args.some(
      (arg, at) =>
        /^-(?:-(?:data|form|json|output|remote-name|request|upload)|\w*[dFoOTX])/.test(arg) &&
        !NO_FILE.test(args[at + 1] ?? ""),
    );
  if (FILTERS.test(program)) return !args.some((arg) => DOES_MORE.test(arg));
  return (
    PASSES.test(first.toLowerCase()) ||
    (!isScript(first) &&
      operands(args)
        .slice(0, 2)
        .some((word) => SHOWS.test(word)))
  );
}

/** The files a command writes its output to. */
function outputs(command: SimpleCommand): readonly Redirect[] {
  return command.redirects.filter(({ op, text }) => {
    const toDescriptor = op === ">&" && /^(?:\d+-?|-)$/.test(text);
    return op.includes(">") && !toDescriptor && !NO_FILE.test(text);
  });
}

/** What a shell is given to run in place of a file ("bash -c '...'"), or null. */
function inlineScript(program: string, words: readonly string[]): string | null {
  if (program === "cmd") {
    const at = words.findIndex((word) => /^\/[ck]$/i.test(word));
    return at < 0 ? null : words.slice(at + 1).join(" ");
  }
  if (program === "eval") return words.slice(1).join(" ");
  // "ssh host 'cd app && ./deploy.sh'"
  if (program === "ssh") return sshLine(words)?.line ?? null;
  const shell = program === "powershell" ? "pwsh" : program;
  if (!SHELL_INTERPRETER_CMDS.has(shell)) return null;
  const tokens = words.map((value) => ({ value, wasQuoted: false }));
  return extractShellInterpreterScript(shell, tokens);
}

function sshLine([, ...args]: readonly string[]): {
  readonly host: string;
  readonly line: string;
} | null {
  const at = args.findIndex(
    (arg, index) => !isOption(arg) && !/^-[bcDeFiJlLmOopRSwW]$/.test(args[index - 1] ?? ""),
  );
  const line = args.slice(at + 1).join(" ");
  return at < 0 || line === "" ? null : { host: args[at] ?? "", line };
}

/**
 * The script a shell reads from what it is handed: a file ("bash < x.sh", "cat x.sh | sh"), or
 * lines written out on the spot ("bash <<E").
 */
function handedScript(
  words: readonly string[],
  inputs: readonly Redirect[],
  piped: Piped,
): { readonly file: string } | { readonly lines: string } | null {
  const [first = "", ...args] = words;
  if (!SHELL_INTERPRETER_CMDS.has(programName(first))) return null;
  if (args.some((arg) => !arg.startsWith("-"))) return null;
  const [input] = inputs;
  if (input === undefined) return piped.file === null ? null : { file: piped.file };
  if (inputs.length > 1) return null;
  return input.op === "<" ? { file: input.text } : { lines: input.body ?? input.text };
}

/** The file a command does nothing but show, or null. */
function shownFile(command: SimpleCommand): string | null {
  const [program, file, ...more] = command.words.map((word) => word.text);
  const isPlain = command.redirects.length === 0 && more.length === 0;
  return program === "cat" && isPlain && file && !file.startsWith("-") ? file : null;
}

/** Takes what it is handed for commands. */
const RUNS_LINES = /(?:^|[\s/;|&(])(?:(?:ba|da|k|z)?sh|ssh|eval|source)\b/;

/** Reads the commands of one line in order, keeping track of the folder and of what ends it. */
class LineReader {
  private readonly commands: readonly SimpleCommand[];
  private readonly depth: number;
  private readonly reading: Reading;
  private readonly windows: boolean;
  /** Set for the rest of the line: "export STAGE=live; ./deploy.sh", "set STAGE=live&& deploy". */
  private readonly settings: string[] = [];
  private readonly folders = new Map<Subshell | null, string>();
  /** For each command the number of its `&&`/`||` list, and which of the lists hold a `||`. */
  private readonly listOf: number[] = [];
  private readonly listsWithOr = new Set<number>();
  /** Behind `set -e` and "exit 1": a line that worked ran to its end, another may not have. */
  private endsOnFailure = false;
  /** Behind a plain `exit`, which ends the line without a failure. */
  private mayHaveEnded = false;

  constructor(
    commands: readonly SimpleCommand[],
    depth: number,
    reading: Reading,
    windows: boolean,
  ) {
    this.commands = commands;
    this.depth = depth;
    this.reading = reading;
    this.windows = windows;
    let list = 0;
    for (const { after } of commands) {
      if (LIST_END.test(after)) list += 1;
      if (after === "||") this.listsWithOr.add(list);
      this.listOf.push(list);
    }
  }

  read(): CommandStep[] {
    const all: CommandStep[] = [];
    let needs: CommandStep["needs"] = "nothing";
    let pipeline = NOTHING_PIPED;
    for (const [at, command] of this.commands.entries()) {
      if (this.reading.commandsLeft <= 0) {
        if (this.reading.deedsLeft <= 0) break;
        if (
          !mayNameADeed(command.words.map((word) => word.text.slice(0, MAX_CHARS_SHOWN)).join(" "))
        )
          continue;
        this.reading.deedsLeft -= 1;
      }
      this.reading.commandsLeft -= 1;
      const isPiped = PIPE.test(command.after);
      const piped = isPiped ? pipeline : NOTHING_PIPED;
      if (!isPiped || command.conditional) needs = this.needsOf(command, at);
      const steps = this.stepsOf(command, needs, piped);
      if (PIPE.test(this.commands[at + 1]?.after ?? "")) {
        pipeline = {
          file: isPiped ? null : shownFile(command),
          input: digest([piped.input, ...steps.map((step) => step.does)].join("\n")),
        };
      }
      for (const step of steps) all.push(step);
    }
    return all;
  }

  private needsOf({ after, conditional, words }: SimpleCommand, at: number): CommandStep["needs"] {
    if (conditional || this.mayHaveEnded || after === "||") return "unknown";
    if (isConditional(words.map((word) => word.text))) return "unknown";
    if (after !== "&&") return this.endsOnFailure ? "success" : "nothing";
    // The end of the line tells about its last list only, and with a `||` in it not even that.
    const list = this.listOf[at] ?? 0;
    return list === this.listOf.at(-1) && !this.listsWithOr.has(list) ? "success" : "unknown";
  }

  private folderOf(subshell: Subshell | null): string {
    for (let scope = subshell; scope !== null; scope = scope.outer) {
      const folder = this.folders.get(scope);
      if (folder !== undefined) return folder;
    }
    return this.folders.get(null) ?? "";
  }

  /** What a command does to the rest of its line. */
  private follow(first: string, args: readonly string[], subshell: Subshell | null): void {
    if (CHANGES_FOLDER.test(first)) {
      const target = args.findLast((arg) => !/^(?:-[LPe@]+|--|\/d)$/i.test(arg)) ?? "~";
      this.folders.set(subshell, folderIn(this.folderOf(subshell), target.replace(/\\/g, "/")));
    } else if (first === "export" || (this.windows && /^set$/i.test(first))) {
      this.settings.push(...args.filter((arg) => /^\w+=/.test(arg)));
    } else if (first === "set") {
      if (args.some((arg) => /^-[a-z]*e|^errexit$/.test(arg))) {
        if (subshell === null) this.endsOnFailure = true;
        else this.mayHaveEnded = true;
      }
    } else if (first === "exit" || first === "return") {
      // Inside brackets it ends those alone, and how the line ends does not tell of it.
      if (subshell === null && /^[1-9]/.test(args[0] ?? "")) this.endsOnFailure = true;
      else this.mayHaveEnded = true;
    }
  }

  /** Mostly one; "bash -c 'a; b'" does what the line it is given does. */
  private stepsOf(
    command: SimpleCommand,
    needs: CommandStep["needs"],
    piped: Piped,
  ): CommandStep[] {
    const folder = this.folderOf(command.subshell);
    const { settings: ownSettings, words: own } = bareCommand(
      command.words.slice(0, MAX_WORDS_READ).map((word) => word.text),
    );
    // A file or a here document is read in place of what is piped in.
    const inputs = command.redirects.filter(({ op }) => op.startsWith("<"));
    const handed = handedScript(own, inputs, piped);
    const words = handed !== null && "file" in handed ? [...own, handed.file] : own;
    const settings = [
      ...this.settings,
      ...command.assignments.map((word) => word.text),
      ...ownSettings,
    ];
    const [first = "", ...args] = words;
    this.follow(first, args, command.subshell);
    // It takes the place of the shell, which reads no further.
    if (command.words[0]?.text === "exec" && command.words.length > 1) this.mayHaveEnded = true;

    const program = programName(first);
    const lines =
      handed !== null && "lines" in handed ? handed.lines : inlineScript(program, words);
    if (lines !== null && this.depth < MAX_NESTED_LINES) {
      const isWholeLine = this.commands.length === 1;
      const outer = (inner: CommandStep["needs"]): CommandStep["needs"] =>
        isWholeLine ? inner : inner === "nothing" ? needs : "unknown";
      const start = program === "ssh" ? `//${sshLine(words)?.host}` : folder;
      const inside = (path: string): string => folderIn(start, path);
      // Read by the shell it is handed to, whichever one reads this line.
      const windows = program === "cmd" || (this.windows && /^(?:powershell|pwsh)$/.test(program));
      return stepsIn(lines, this.depth + 1, this.reading, windows).map((step) => ({
        ...step,
        folder: inside(step.folder),
        writes: step.writes.map(inside),
        goesBy: step.goesBy.map(inside),
        clears: { ...step.clears, paths: step.clears.paths.map(inside) },
        needs: outer(step.needs),
      }));
    }

    const located = (path: string): string => folderIn(folder, path.replace(/\\/g, "/"));
    const given = inputs.filter(({ text }) => !NO_FILE.test(text));
    const fromFiles = given.map(({ op, text, body }) => `${op}${body ?? text}`).join("\n");
    const input =
      handed !== null ? "" : inputs.length === 0 ? piped.input : fromFiles && digest(fromFiles);
    const deed = deedOf(words, settings, input);
    const files = outputs(command);
    const written = writtenBy(words);
    const started = startedBy(words);
    const script = scriptAt(started[0] ?? "", folder);
    const isWork = files.length > 0 || written.files.length > 0 || !isLook(words);
    const cleared = clearedBy(words);
    const paths = cleared.paths.map((path) => located(path) || ".");
    const step: CommandStep = {
      kind: deed ? "deed" : isWork ? "work" : "look",
      does: JSON.stringify([
        ...settings,
        script.path,
        ...started.slice(1),
        // Where a deed is noted makes it no other one.
        ...(deed ? [] : files.flatMap(({ op, text }) => [op, text])),
        input,
      ]),
      folder: script.folder,
      deed,
      needs,
      writes: [...files.map(({ text }) => text), ...written.files].map(located),
      writesAnew: files.some(({ op }) => !op.includes(">>")) || written.isAnew,
      clears: { ...cleared, paths },
      goesBy: [...started, ...given.filter(({ op }) => op === "<").map(({ text }) => text)]
        .map((word) => located(word.replace(/^[-\w]*[=@]/, "")))
        .filter((path) => path !== ""),
      remakes: remakes(words) !== null,
      shown: [...settings.map((one) => one.replace(/^sudo=/, "sudo ").trim()), ...words].join(" "),
    };
    if (!REMOVES.test(program) || paths.length < 2 || paths.length > this.reading.commandsLeft) {
      return [REMOVES.test(program) && paths.length === 1 ? removal(step, paths[0] ?? "") : step];
    }
    this.reading.commandsLeft -= paths.length - 1;
    return paths.map((path) => ({ ...removal(step, path), shown: `${first} ${path}` }));
  }
}

/** "rm -r a/dist" and "cd a && rm -rf ./dist b/out" both clear away "a/dist", however it is told. */
function removal(step: CommandStep, path: string): CommandStep {
  const clears = { ...step.clears, paths: [path] };
  return { ...step, does: JSON.stringify(["rm", path]), folder: "", clears };
}

function stepsIn(line: string, depth: number, reading: Reading, windows: boolean): CommandStep[] {
  const scan = scanShell(line, windows);
  const steps = new LineReader(scan.commands, depth, reading, windows).read();
  if (!scan.unmodelled) return steps;
  // Not understood as a whole: what was recognised in it may be done, and what its words name.
  const maybe = steps.map((step) => ({ ...step, needs: "unknown" as const }));
  if (!mayNameADeed(line) || steps.some((step) => step.deed)) return maybe;
  const deed = {
    name: line,
    to: new Set(""),
    named: new Map(),
    times: new Map(),
    plain: new Set(""),
    says: "",
  };
  return [...maybe, { ...PLAIN_STEP, kind: "deed", does: line, deed, shown: line }];
}

/**
 * A long text written out in the line for another program than a shell ("cat > a.md <<E") is told
 * apart by its digest alone. One that runs commands of its own is left as it is.
 */
function withoutTexts(line: string): string {
  if (!line.includes("<<")) return line;
  let short = "";
  let from = 0;
  const starts = /^(.*)<<-?[ \t]*(["']?)(\w+)\2.*\n/gm;
  for (let count = 0; count < MAX_TEXTS; count += 1) {
    const start = starts.exec(line);
    if (start === null) break;
    const [opening, before = "", quote, name = ""] = start;
    const begins = start.index + opening.length;
    const ends = line.indexOf(`\n${name}`, begins);
    if (ends < 0) break;
    const text = line.slice(begins, ends);
    const isRun = RUNS_LINES.test(before) || (quote === "" && /`|\$\(/.test(text));
    if (!isRun && text.length > MIN_CHARS_TAKEN_OUT) {
      short += line.slice(from, begins) + digest(text);
      from = ends;
    }
    starts.lastIndex = ends + 1;
  }
  return short + line.slice(from);
}

/**
 * The commands of a command line, in the order they are written. `windows`: it is read by cmd.exe,
 * which her commands run in on Windows (`shell.ts`). A line for a machine that is reached over SSH
 * is one for a POSIX shell, whatever this computer runs.
 */
export function commandSteps(
  text: string,
  windows: boolean = process.platform === "win32",
): CommandStep[] {
  const line = withoutTexts(text.trim());
  const reading = { commandsLeft: MAX_COMMANDS_READ, deedsLeft: MAX_DEEDS_READ };
  if (line.length <= MAX_CHARS_READ) return stepsIn(line, 0, reading, windows);
  const last = line.lastIndexOf("\n", MAX_CHARS_READ);
  const end = last < 0 ? MAX_CHARS_READ : last;
  const rest = line.slice(end);
  const parts = mayNameADeed(rest) ? rest.split(/\n|;|&&/) : [];
  const more = parts
    .filter((one) => one.length < MAX_CHARS_READ && mayNameADeed(one))
    .slice(0, MAX_DEEDS_READ)
    .flatMap((one) => stepsIn(one, 0, { commandsLeft: 0, deedsLeft: 1 }, windows))
    .map((step) => ({ ...step, needs: "unknown" as const }));
  return [...stepsIn(line.slice(0, end), 0, reading, windows), ...more];
}

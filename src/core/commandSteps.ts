import { createHash } from "node:crypto";
import { posix } from "node:path";
import {
  bareCommand,
  clearedBy,
  commandKind,
  commonName,
  programName,
  REMOVES,
  SYSTEM_FOLDER,
  toldApart,
  type CommandKind,
} from "./commandKinds.ts";
import { extractShellInterpreterScript } from "./riskRules/shellUnwrap.ts";
import { SHELL_INTERPRETER_CMDS } from "./riskRules/shared.ts";
import { scanShell, type Redirect, type SimpleCommand, type Subshell } from "./shellWords.ts";

/** One command of a command line: what it does, and what tells whether it was run. */
export interface CommandStep {
  readonly kind: CommandKind;
  /** The program and its arguments: the same text however the program is started. */
  readonly does: string;
  /** The folder it runs in, seen from the one the line starts in; "" for that one. */
  readonly folder: string;
  /**
   * The same two by the file the program is: its name alone, and the folder that file is in.
   * "cd app && ./x.sh" and "app/x.sh" have these in common, and may well be one deed.
   */
  readonly file: { readonly does: string; readonly folder: string };
  /** What is not part of `file`: settings, and other words that only say more about the deed. */
  readonly told: string;
  /** Stands for what is handed to it (a pipe, a here document, a file); "" for nothing. */
  readonly input: string;
  /**
   * "nothing": it was run if the line was. "success": it was run if the line worked.
   * "unknown": how the line ended does not tell.
   */
  readonly needs: "nothing" | "success" | "unknown";
  /**
   * The files it writes, seen from the folder the line starts in, and whether that is all it does
   * ("echo x > a.txt"): where none of them is there any more, doing it again undoes nothing.
   */
  readonly writes: readonly string[];
  readonly onlyWrites: boolean;
  /**
   * What it clears away ("rm -rf dist"), seen the same way. One that ends in "*" stands for every
   * folder in there that a build makes ("make clean"). A build only may do that.
   */
  readonly clears: readonly string[];
  readonly surelyClears: boolean;
  /** The line is longer than what is read of it: it may do more than what its steps say. */
  readonly isUnread: boolean;
  /** The command as a message names it. */
  readonly shown: string;
}

/** What most steps have in common: they write no file and clear away nothing that is known. */
export const PLAIN_STEP = {
  told: "",
  writes: [],
  onlyWrites: false,
  clears: [],
  surelyClears: false,
  isUnread: false,
} as const satisfies Partial<CommandStep>;

/** What the commands of a pipeline so far hand to the next one. */
interface Piped {
  readonly input: string;
  /** The file it is, when all they do is "cat" that one. */
  readonly file: string | null;
  /** One of them does more than look. */
  readonly works: boolean;
}

const NOTHING_PIPED: Piped = { input: "", file: null, works: false };

/**
 * How much of one line is read: more than anyone types, and little enough that reading it holds
 * nothing up. What is longer counts as one change, which may do any of what was not read.
 */
const MAX_CHARS_READ = 32_768;
const MAX_COMMANDS_READ = 200;
const MAX_WORDS_READ = 1_000;
/** How much of a line too long to be read is kept to name it by. */
const MAX_CHARS_SHOWN = 500;
/** No system opens a longer path, so one is not worked out: where it leads is not known. */
const MAX_PATH_CHARS = 4_096;

/** What is still to be read of a line, with all the lines inside it ("bash -c '...'"). */
interface Reading {
  commandsLeft: number;
  isCut: boolean;
}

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
const TEMPORARY = /^(?:\/tmp\/|\/var\/tmp\/|\$\{?TMPDIR\b|%TE?MP%)/i;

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

/** The word that names a program, written one way however its path is. */
function programWord(word: string): string {
  if (!/[\\/]/.test(word) || word.length > MAX_PATH_CHARS) return commonName(word);
  const path = posix.normalize(word.replace(THIS_FOLDER, ".").replace(/\\/g, "/"));
  return SYSTEM_FOLDER.test(path) ? commonName(posix.basename(path)) : path;
}

/** "./a.yaml" and "a.yaml" are one file. */
function withoutDot(word: string): string {
  return word.replace(/^(?:\.\/)+(?=.)/, "");
}

/** True for a file beside the code or a temporary one: where a log or a listing is put. */
function isScratchFile(path: string): boolean {
  if (/(?:^|[\\/])\.\.(?:[\\/]|$)/.test(path)) return false;
  return TEMPORARY.test(path) || !isAbsoluteFolder(path);
}

/** The files a command writes its output to. */
function outputFiles(command: SimpleCommand): string[] {
  return command.redirects
    .filter(({ op, text }) => {
      const toDescriptor = op === ">&" && /^(?:\d+-?|-)$/.test(text);
      return op.includes(">") && !toDescriptor && !NO_FILE.test(text);
    })
    .map(({ text }) => text);
}

/** What a shell is given to run in place of a file ("bash -c '...'"), or null. */
function inlineScript(program: string, words: readonly string[]): string | null {
  if (program === "cmd") {
    const at = words.findIndex((word) => /^\/[ck]$/i.test(word));
    return at < 0 ? null : words.slice(at + 1).join(" ");
  }
  if (program === "eval") return words.slice(1).join(" ");
  const shell = program === "powershell" ? "pwsh" : program;
  if (!SHELL_INTERPRETER_CMDS.has(shell)) return null;
  const tokens = words.map((value) => ({ value, wasQuoted: false }));
  return extractShellInterpreterScript(shell, tokens);
}

/** The words from the script on when a shell is told to run one: "bash x.sh" is "./x.sh". */
function fromItsScript(program: string, words: readonly string[]): readonly string[] {
  if (program === "." || program === "source") {
    // One that only sets up the shell reading it ("source .venv/bin/activate") stays that.
    if (commandKind(words) === "look") return words;
  } else if (!SHELL_INTERPRETER_CMDS.has(program) && program !== "powershell") return words;
  const at = words.findIndex((word, index) => index > 0 && !word.startsWith("-"));
  const script = words[at];
  if (script === undefined) return words;
  // By its path: "bash test" runs a file of that name, not the shell's own `test`.
  return [/[\\/]/.test(script) ? script : `./${script}`, ...words.slice(at + 1)];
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

/** Reads the commands of one line in order, keeping track of the folder and of what ends it. */
class LineReader {
  private readonly commands: readonly SimpleCommand[];
  private readonly depth: number;
  private readonly reading: Reading;
  private readonly folders = new Map<Subshell | null, string>();
  /** For each command the number of its `&&`/`||` list, and which of the lists hold a `||`. */
  private readonly listOf: number[] = [];
  private readonly listsWithOr = new Set<number>();
  /** Behind `set -e` and "exit 1": a line that worked ran to its end, another may not have. */
  private endsOnFailure = false;
  /** Behind a plain `exit`, which ends the line without a failure. */
  private mayHaveEnded = false;

  constructor(commands: readonly SimpleCommand[], depth: number, reading: Reading) {
    this.commands = commands;
    this.depth = depth;
    this.reading = reading;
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
      if (this.reading.commandsLeft === 0) {
        this.reading.isCut = true;
        break;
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
          works: piped.works || steps.some((step) => step.kind !== "look"),
        };
      }
      for (const step of steps) all.push(step);
    }
    return all;
  }

  private needsOf({ after, conditional }: SimpleCommand, at: number): CommandStep["needs"] {
    if (conditional || this.mayHaveEnded || after === "||") return "unknown";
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
    if (command.words.length > MAX_WORDS_READ) {
      this.reading.isCut = true;
      return [];
    }
    const folder = this.folderOf(command.subshell);
    const { settings: ownSettings, words: own } = bareCommand(
      command.words.map((word) => word.text),
    );
    // A file or a here document is read in place of what is piped in.
    const inputs = command.redirects.filter(({ op }) => op.startsWith("<"));
    const handed = handedScript(own, inputs, piped);
    const words = handed !== null && "file" in handed ? [...own, handed.file] : own;
    const settings = [...command.assignments.map((word) => word.text), ...ownSettings];
    const [first = "", ...args] = words;
    this.follow(first, args, command.subshell);
    // It takes the place of the shell, which reads no further.
    if (command.words[0]?.text === "exec" && command.words.length > 1) this.mayHaveEnded = true;

    const program = programName(first);
    const script =
      handed !== null && "lines" in handed ? handed.lines : inlineScript(program, words);
    if (script !== null && this.depth < MAX_NESTED_LINES) {
      const isWholeLine = this.commands.length === 1;
      const outer = (inner: CommandStep["needs"]): CommandStep["needs"] =>
        isWholeLine ? inner : inner === "nothing" ? needs : "unknown";
      const isHere = folder === "";
      return stepsIn(script, this.depth + 1, this.reading).map((step) => ({
        ...step,
        folder: folderIn(folder, step.folder),
        file: { ...step.file, folder: folderIn(folder, step.file.folder) },
        writes: isHere ? step.writes : step.writes.map((file) => folderIn(folder, file)),
        clears: isHere ? step.clears : step.clears.map((cleared) => folderIn(folder, cleared)),
        needs: outer(step.needs),
      }));
    }

    const named = fromItsScript(program, words);
    const files = outputFiles(command);
    const ownKind = this.kindOf(program, named, settings, files, piped);
    // A look that is written to a file changes that file. What a check or a script prints on the
    // way may be kept beside the code, and is no other deed for it.
    const writes = files.length > 0 && (ownKind === "look" || !files.every(isScratchFile));
    const kind = writes ? "change" : ownKind;
    const [starts = "", ...rest] = named;
    const started = programWord(starts);
    if (writes && ownKind !== "change") rest.push(">", ...files);
    const deed = toldApart([started, ...rest]);
    const [deedStarts = "", ...deedWords] = deed.words;
    const deedFile = programWord(deedStarts);
    const inFolder = deedFile.includes("/") ? folderIn(folder, posix.dirname(deedFile)) : folder;
    const told = [...settings, ...deed.told];

    const given = inputs.filter(({ text }) => !NO_FILE.test(text));
    const fromFiles = given.map(({ op, text, body }) => `${op}${body ?? text}`).join("\n");
    const reads = inputs.length === 0 ? piped.input : fromFiles && digest(fromFiles);
    const located = (path: string): string => folderIn(folder, path.replace(/\\/g, "/"));
    const { paths, isCertain: surelyClears } = clearedBy(named);
    const cleared =
      surelyClears || kind === "again" ? paths.map((path) => located(path) || ".") : [];
    const step: CommandStep = {
      ...PLAIN_STEP,
      kind,
      does: JSON.stringify([...settings, started, ...rest]),
      folder,
      file: {
        does: JSON.stringify([posix.basename(deedFile), ...deedWords.map(withoutDot)]),
        folder: inFolder,
      },
      told: told.length === 0 ? "" : JSON.stringify(told),
      input: handed === null ? reads : "",
      needs,
      writes: files.map(located),
      onlyWrites: ownKind === "look" && files.length > 0,
      clears: cleared,
      surelyClears,
      shown: [...settings, ...words].join(" "),
    };
    const others = cleared.length - 1;
    if (!REMOVES.test(program) || others < 0 || others > this.reading.commandsLeft) return [step];
    this.reading.commandsLeft -= others;
    // "rm -r a/dist" and "cd a && rm -rf ./dist b/out" both clear away "a/dist", however it is told.
    return cleared.map((path) => ({
      ...step,
      kind: writes ? "change" : commandKind(["rm", path]),
      does: JSON.stringify(["rm", path]),
      folder: "",
      file: {
        does: JSON.stringify(["rm", posix.basename(path)]),
        folder: folderIn("", posix.dirname(path)),
      },
      clears: [path],
      shown: cleared.length > 1 ? `${first} ${path}` : step.shown,
    }));
  }

  /** The kind of the command itself; `files` gets the ones it names as its output. */
  private kindOf(
    program: string,
    words: readonly string[],
    settings: readonly string[],
    files: string[],
    piped: Piped,
  ): CommandKind {
    if (program !== "tee") return commandKind(words, settings);
    files.push(...words.slice(1).filter((arg) => !arg.startsWith("-")));
    // It keeps what a check or a script says; behind nothing but looks it writes a file.
    return piped.works ? "again" : "look";
  }
}

/** A line that is not understood, or not read, as a whole: a change of its own. */
function asOneChange(line: string, isUnread: boolean): CommandStep {
  const does = isUnread ? digest(line) : line;
  return {
    ...PLAIN_STEP,
    kind: "change",
    does,
    folder: "",
    file: { does, folder: "" },
    input: "",
    needs: "nothing",
    isUnread,
    shown: isUnread ? line.slice(0, MAX_CHARS_SHOWN) : line,
  };
}

/** The line as a whole, and what was recognised in it, which it may do. */
function whole(line: string, isUnread: boolean, steps: readonly CommandStep[]): CommandStep[] {
  return [
    asOneChange(line, isUnread),
    ...steps.map((step) => ({ ...step, needs: "unknown" as const })),
  ];
}

function stepsIn(line: string, depth: number, reading: Reading): CommandStep[] {
  const scan = scanShell(line);
  const steps = new LineReader(scan.commands, depth, reading).read();
  return scan.unmodelled ? whole(line, false, steps) : steps;
}

/** The commands of a command line, in the order they are written. */
export function commandSteps(text: string): CommandStep[] {
  const line = text.trim();
  const reading: Reading = {
    commandsLeft: MAX_COMMANDS_READ,
    isCut: line.length > MAX_CHARS_READ,
  };
  const steps = stepsIn(line.slice(0, MAX_CHARS_READ), 0, reading);
  return reading.isCut ? whole(line, true, steps) : steps;
}

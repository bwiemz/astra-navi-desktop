import { createHash } from "node:crypto";
import { posix } from "node:path";
import {
  bareCommand,
  commandKind,
  commonName,
  programName,
  type CommandKind,
} from "./commandKinds.ts";
import { extractShellInterpreterScript } from "./riskRules/shellUnwrap.ts";
import { SHELL_INTERPRETER_CMDS } from "./riskRules/shared.ts";
import { scanShell, type SimpleCommand, type Subshell } from "./shellWords.ts";

/** One command of a command line: what it does, and what tells whether it was run. */
export interface CommandStep {
  readonly kind: CommandKind;
  /** The program and its arguments: the same text however the program is started. */
  readonly does: string;
  /** The folder it runs in, seen from the one the line starts in; "" for that one. */
  readonly folder: string;
  /** Stands for what is handed to it (a pipe, a here document, a file); "" for nothing. */
  readonly input: string;
  /**
   * "nothing": it was run if the line was. "success": it was run if the line worked.
   * "unknown": how the line ended does not tell.
   */
  readonly needs: "nothing" | "success" | "unknown";
  /** The command as a message names it. */
  readonly shown: string;
}

/** What the commands of a pipeline so far hand to the next one. */
interface Piped {
  readonly input: string;
  /** One of them does more than look. */
  readonly works: boolean;
}

const NOTHING_PIPED: Piped = { input: "", works: false };

/** How deep "bash -c '...'" is read. */
const MAX_NESTED_LINES = 3;
/** Ends one list of `&&` and `||` and begins the next. */
const LIST_END = /^(?:[;&\n]|;;&?|;&)$/;
const PIPE = /^\|&?$/;
const CHANGES_FOLDER = /^(?:cd|chdir|pushd|set-location)$/i;
/** Files that keep nothing and hand over nothing. */
const NO_FILE = /^(?:\/dev\/(?:null|stderr|stdout|tty)|\$null|nul)$/i;
const TEMPORARY = /^(?:\/tmp\/|\/var\/tmp\/|\$\{?TMPDIR\b|%TE?MP%)/i;

function digest(text: string): string {
  return createHash("sha256").update(text).digest("base64");
}

/** True for a folder that does not say where it is seen from the one the line starts in. */
export function isAbsoluteFolder(folder: string): boolean {
  return /^(?:[/~$%-]|[A-Za-z]:)/.test(folder);
}

function folderIn(outer: string, inner: string): string {
  if (inner === "") return outer;
  const whole = isAbsoluteFolder(inner) ? inner : posix.join(outer, inner);
  const short = posix.normalize(whole).replace(/(?<=.)\/$/, "");
  return short === "." ? "" : short;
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
  const shell = program === "powershell" ? "pwsh" : program;
  if (!SHELL_INTERPRETER_CMDS.has(shell)) return null;
  const tokens = words.map((value) => ({ value, wasQuoted: false }));
  return extractShellInterpreterScript(shell, tokens);
}

/** The words from the script on when a shell is told to run one: "bash x.sh" is "./x.sh". */
function fromItsScript(program: string, words: readonly string[]): readonly string[] {
  if (!SHELL_INTERPRETER_CMDS.has(program) && program !== "powershell") return words;
  const at = words.findIndex((word, index) => index > 0 && !word.startsWith("-"));
  const script = words[at];
  if (script === undefined) return words;
  // By its path: "bash test" runs a file of that name, not the shell's own `test`.
  return [/[\\/]/.test(script) ? script : `./${script}`, ...words.slice(at + 1)];
}

/** Reads the commands of one line in order, keeping track of the folder and of what ends it. */
class LineReader {
  private readonly commands: readonly SimpleCommand[];
  private readonly depth: number;
  private readonly folders = new Map<Subshell | null, string>();
  /** For each command the number of its `&&`/`||` list, and which of the lists hold a `||`. */
  private readonly listOf: number[] = [];
  private readonly listsWithOr = new Set<number>();
  /** Behind `set -e` and "exit 1": a line that worked ran to its end, another may not have. */
  private endsOnFailure = false;
  /** Behind a plain `exit`, which ends the line without a failure. */
  private mayHaveEnded = false;

  constructor(commands: readonly SimpleCommand[], depth: number) {
    this.commands = commands;
    this.depth = depth;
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
      const isPiped = PIPE.test(command.after);
      const piped = isPiped ? pipeline : NOTHING_PIPED;
      if (!isPiped || command.conditional) needs = this.needsOf(command, at);
      const steps = this.stepsOf(command, needs, piped);
      pipeline = {
        input: digest([piped.input, ...steps.map((step) => step.does)].join("\n")),
        works: piped.works || steps.some((step) => step.kind !== "look"),
      };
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
      if (args.some((arg) => /^-[a-z]*e|^errexit$/.test(arg))) this.endsOnFailure = true;
    } else if (first === "exit" || first === "return") {
      if (/^[1-9]/.test(args[0] ?? "")) this.endsOnFailure = true;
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
    const { settings: ownSettings, words } = bareCommand(command.words.map((word) => word.text));
    const settings = [...command.assignments.map((word) => word.text), ...ownSettings];
    const [first = "", ...args] = words;
    this.follow(first, args, command.subshell);

    const program = programName(first);
    const script = inlineScript(program, words);
    if (script !== null && this.depth < MAX_NESTED_LINES) {
      const isWholeLine = this.commands.length === 1;
      const outer = (inner: CommandStep["needs"]): CommandStep["needs"] =>
        isWholeLine ? inner : inner === "nothing" ? needs : "unknown";
      return stepsIn(script, this.depth + 1).map((step) => ({
        ...step,
        folder: folderIn(folder, step.folder),
        needs: outer(step.needs),
      }));
    }

    const named = fromItsScript(program, words);
    const files = outputFiles(command);
    const ownKind = this.kindOf(program, named, args, files, piped);
    // A look that is written to a file changes that file. What a check or a script prints on the
    // way may be kept beside the code, and is no other deed for it.
    const writes = files.length > 0 && (ownKind === "look" || !files.every(isScratchFile));
    const kind = writes ? "change" : ownKind;
    const [starts = "", ...rest] = named;
    const does = [...settings, commonName(starts).replace(/^(?:\.[\\/])+/, ""), ...rest];
    if (writes && ownKind !== "change") does.push(">", ...files);

    // A file or a here document is read in place of what is piped in.
    const inputs = command.redirects.filter(({ op }) => op.startsWith("<"));
    const given = inputs.filter(({ text }) => !NO_FILE.test(text));
    const fromFiles = given.map(({ op, text, body }) => `${op}${body ?? text}`).join("\n");
    const input = inputs.length === 0 ? piped.input : fromFiles && digest(fromFiles);
    return [
      {
        kind,
        does: JSON.stringify(does),
        folder,
        input,
        needs,
        shown: [...settings, ...words].join(" "),
      },
    ];
  }

  /** The kind of the command itself; `files` gets the ones it names as its output. */
  private kindOf(
    program: string,
    words: readonly string[],
    args: readonly string[],
    files: string[],
    piped: Piped,
  ): CommandKind {
    if (program !== "tee") return commandKind(words);
    files.push(...args.filter((arg) => !arg.startsWith("-")));
    // It keeps what a check or a script says; behind nothing but looks it writes a file.
    return piped.works ? "again" : "look";
  }
}

function stepsIn(line: string, depth: number): CommandStep[] {
  const scan = scanShell(line);
  const steps = new LineReader(scan.commands, depth).read();
  if (!scan.unmodelled) return steps;
  // Not understood as a whole: it is a change of its own, and may do what was recognised in it.
  const whole = { kind: "change", folder: "", input: "", needs: "nothing" } as const;
  return [
    { ...whole, does: line, shown: line },
    ...steps.map((step) => ({ ...step, needs: "unknown" as const })),
  ];
}

/** The commands of a command line, in the order they are written. */
export function commandSteps(line: string): CommandStep[] {
  return stepsIn(line.trim(), 0);
}

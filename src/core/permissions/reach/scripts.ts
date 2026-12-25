import { SHELL_INTERPRETER_CMDS, WRAPPER_SPECS } from "../../riskRules/shared.ts";
import { fileReading, INTERPRETERS } from "./fileCommands.ts";
import { ANY, ONE, STAR } from "./operands.ts";

/**
 * What a script in another language (`python -c`, `awk`, `sed`) may read. It is not followed:
 * the texts it holds are taken for the names, patterns and command lines they look like.
 */

export interface NamedInScript {
  /** Texts that may be the path of a file. */
  paths: string[];
  /** Folders and patterns it may go through. */
  folders: string[];
  /** Command lines it may have a shell run. */
  lines: string[];
  /** The same as words of their own (`["grep", "-r", "SSN", "."]`). */
  commands: string[][];
}

/** No name or line in a script is longer than what is looked at of it. */
const MAX_TEXT = 320;
const MAX_WORDS = 24;
const QUOTED = /(["'`])((?:(?!\1)[^\\\r\n]|\\.){1,320})\1/g;
/** What goes through the folder it is given, or through the one the script runs in. */
const WALKING = /(?:walk|dir|glob|path|tree|find|files)\w*\(\s*$/i;
const WALKING_HERE = /walk|dir|glob|tree|find|files/i;
/** A call without arguments, looked for from the first letter of its name alone. */
const CALLS = /(?<!\w)(\w+)\(\s*\)/g;

/** Programs whose arguments or input are a script. */
export function runsScripts(verb: string): boolean {
  return INTERPRETERS.has(verb) || /^[gmn]?awk$|^g?sed$/.test(verb);
}

/** Whether a script for `awk` or `sed` may do more than print. */
export function mayAct(args: readonly string[]): boolean {
  return args.some(
    (arg) =>
      /^-(?:f|-file)/.test(arg) ||
      /\bsystem\b|\bgetline\b|(?<!\|)\|(?!\|)|\bprint(?:(?!\bprint)[^;}])*>/.test(arg) ||
      /(?:^|[\s;{}!/$\d])[ewW](?:\s|$)|[/|,#:@][gpImM\d]*e[gpImM\d]*(?:[\s;}]|$)/.test(arg),
  );
}

/** The program a word names, without its folder. */
export function verbOf(word: string): string {
  return (
    word
      .replace(/^.*[\\/]/, "")
      // `@grep`, in a makefile or for cmd.exe: the line itself is not printed.
      .replace(/^[-@+]+(?=\w)/, "")
      .replace(/\.(?:exe|cmd|bat|com|ps1)$/i, "")
      .toLowerCase()
  );
}

function runsPrograms(verb: string): boolean {
  return (
    verb === "git" ||
    SHELL_INTERPRETER_CMDS.has(verb) ||
    WRAPPER_SPECS.has(verb) ||
    fileReading(verb, [], { piped: false, names: [] }) !== null
  );
}

/** What may stand before a command: other shell words, a variable, or how an editor is told. */
const BEFORE_COMMAND =
  /^(?:[\s"'`(+!@>%$-]|\\!|(?:if|then|else|while|until|do|time)\s|\.?(?:shell|system)\s|[A-Za-z_]\w*=[^\s"'`;]*\s)+/;
/** Shell commands that say where the ones after them run. */
const MOVING: ReadonlySet<string> = new Set(["cd", "pushd", "popd", "chdir"]);

/** Whether part of a line reads like a call of a program, and not like `file = open(x)`. */
function isCall(part: string): boolean {
  const [name = "", next = ""] = part.replace(BEFORE_COMMAND, "").trimEnd().split(/\s+/, 2);
  if (/^[-+*/%|&^.?]?=|^[(:,)\]}]/.test(next)) return false;
  const verb = verbOf(name);
  return MOVING.has(verb) || runsPrograms(verb);
}

function hasCall(line: string): boolean {
  return line.split(/&&|\|\||[;|]/).some(isCall);
}

/**
 * The lines of a text of any kind that read like commands: all of them together, as a `cd` in one
 * counts for the next, and each by itself, as the text may well leave some of them out.
 */
export function commandLinesIn(text: string): string[] {
  const lines = text
    .split("\n")
    .filter(hasCall)
    .map((line) => line.replace(BEFORE_COMMAND, "").trimEnd());
  return lines.length > 1 ? [...new Set([lines.join("\n"), ...lines])] : lines;
}

/** The texts in quotes that read like that: what a program in another language may have run. */
export function commandLinesQuotedIn(text: string): string[] {
  const quoted = [...text.matchAll(QUOTED)].map((match) => match[2] ?? "");
  return quoted.filter((one) => /\s/.test(one) && hasCall(one));
}

export function namedInScript(verb: string, script: string): NamedInScript {
  const named: NamedInScript = {
    paths: [],
    folders: [],
    lines: [...commandLinesIn(script), ...commandLinesQuotedIn(script)],
    commands: [],
  };
  for (const [, name = ""] of script.matchAll(CALLS)) {
    if (!WALKING_HERE.test(name)) continue;
    named.folders.push(".");
    break;
  }
  /** The words that follow the name of a program, up to the end of the call. */
  let command: string[] | null = null;
  let end = 0;
  for (const match of script.matchAll(QUOTED)) {
    const between = script.slice(end, match.index);
    end = match.index + match[0].length;
    const text = match[2] ?? "";
    if (command && (/[;)\n]/.test(between) || command.length >= MAX_WORDS)) command = null;
    command?.push(text);
    if (/^[^\\\s]/.test(text)) named.paths.push(text);
    // `open(F, "<notes.txt")`
    const path = text.replace(/^[<>+\s]+/, "");
    if (/\s/.test(path)) {
      if (!/[\\/]/.test(path)) continue;
    } else if (runsPrograms(path)) {
      command = [path];
      named.commands.push(command);
    }
    if (
      /^[.*/\\]*$/.test(path) &&
      !WALKING.test(script.slice(Math.max(0, match.index - 40), match.index))
    )
      continue;
    named.folders.push(path.replaceAll("**", ANY).replaceAll("*", STAR).replaceAll("?", ONE));
  }
  if (/sed$/.test(verb) && script.length <= MAX_TEXT) {
    // `r FILE` reads one, `e COMMAND` runs one.
    const read = /(?:^|[\s;{\d$/!])r\s*([^\s;}][^\n]*)/.exec(script)?.[1];
    if (read) named.folders.push(read.trim());
    const run = /(?:^|[\s;{\d$/!])e\s+([^\n]+)/.exec(script)?.[1];
    if (run) named.lines.push(run);
  }
  return named;
}

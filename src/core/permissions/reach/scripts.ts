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
const WALKING_HERE = /(?:walk|dir|glob|tree|find|files)\w*\(\s*\)/i;

/** Programs whose arguments or input are a script. */
export function runsScripts(verb: string): boolean {
  return INTERPRETERS.has(verb) || /^[gmn]?awk$|^g?sed$/.test(verb);
}

/** Whether a script for `awk` or `sed` may do more than print. */
export function mayAct(args: readonly string[]): boolean {
  return args.some(
    (arg) =>
      /^-(?:f|-file)/.test(arg) ||
      /\bsystem\b|\bgetline\b|(?<!\|)\|(?!\|)|\bprint[^;}]*>/.test(arg) ||
      /(?:^|[\s;{}!/$\d])[ewW](?:\s|$)|[/|,#:@][gpImM\d]*e[gpImM\d]*(?:[\s;}]|$)/.test(arg),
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

export function namedInScript(verb: string, script: string): NamedInScript {
  const named: NamedInScript = { paths: [], folders: [], lines: [], commands: [] };
  if (WALKING_HERE.test(script)) named.folders.push(".");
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
      if (runsPrograms(path.split(/\s/, 1)[0] ?? "")) named.lines.push(text);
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

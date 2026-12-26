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
/** What goes through the folder it is given, or through the one the script runs in. */
const WALKING = /(?:walk|dir|glob|path|tree|find|files)\w*\(\s*$/i;
const WALKING_HERE = /walk|dir|glob|tree|find|files/i;
/** A call without arguments, looked for from the first letter of its name alone. */
const CALLS = /(?<!\w)(\w+)\(\s*\)/g;

/** A text in quotes, by the places of these. */
interface Quoted {
  from: number;
  to: number;
  text: string;
}

/** What cannot be reached from here: it is further than any text in quotes is long. */
const TOO_FAR = MAX_TEXT + 1;
const NOWHERE = new Int32Array(6).fill(TOO_FAR);
/** With one of these behind it, or nothing, a backslash escapes no letter. */
const LINE_END = /^[\n\r\u2028\u2029]?$/;

/**
 * The texts in quotes on one line each, none longer than `MAX_TEXT` letters: from its first quote
 * to the next one of the same kind that has no backslash in front of it. It is gone through from
 * its end, as only then each quote is known to have an end without looking for it again.
 */
export function quotedIn(script: string): Quoted[] {
  // How far the next quote of each kind is, in letters, and behind these where it is: from here,
  // and from one and two letters further on. An escaped letter counts as one with its backslash.
  let here = new Int32Array(6).fill(TOO_FAR);
  let next = new Int32Array(6).fill(TOO_FAR);
  let second = new Int32Array(6).fill(TOO_FAR);
  const from: number[] = [];
  const to: number[] = [];
  for (let at = script.length - 1; at >= 0; at -= 1) {
    const char = script.charCodeAt(at);
    const kind = char === 0x22 ? 0 : char === 0x27 ? 1 : char === 0x60 ? 2 : -1;
    let after = next;
    if (char === 0x5c) after = LINE_END.test(script[at + 1] ?? "") ? NOWHERE : second;
    else if (char === 0x0a || char === 0x0d) after = NOWHERE;
    for (let one = 0; one < 3; one += 1) {
      const far = after[one] ?? TOO_FAR;
      here[one] = far < TOO_FAR ? far + 1 : TOO_FAR;
      here[one + 3] = after[one + 3] ?? 0;
    }
    if (kind !== -1) {
      const far = next[kind] ?? TOO_FAR;
      if (far > 0 && far < TOO_FAR) {
        from.push(at);
        to.push(next[kind + 3] ?? 0);
      }
      here[kind] = 0;
      here[kind + 3] = at;
    }
    const last = second;
    second = next;
    next = here;
    here = last;
  }
  const found: Quoted[] = [];
  let past = -1;
  for (let index = from.length - 1; index >= 0; index -= 1) {
    const [start = 0, end = 0] = [from[index], to[index]];
    if (start <= past) continue;
    past = end;
    found.push({ from: start, to: end, text: script.slice(start + 1, end) });
  }
  return found;
}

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
export function commandLinesQuotedIn(text: string, quoted = quotedIn(text)): string[] {
  return quoted.map((one) => one.text).filter((one) => /\s/.test(one) && hasCall(one));
}

export function namedInScript(verb: string, script: string): NamedInScript {
  const quoted = quotedIn(script);
  const named: NamedInScript = {
    paths: [],
    folders: [],
    lines: [...commandLinesIn(script), ...commandLinesQuotedIn(script, quoted)],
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
  for (const { from, to, text } of quoted) {
    const between = script.slice(end, from);
    end = to + 1;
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
    if (/^[.*/\\]*$/.test(path) && !WALKING.test(script.slice(Math.max(0, from - 40), from)))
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

import { fromTheProgram } from "./lookOnlyCommands.ts";

/** Where one simple command ends and the next begins, outside quotes. */
const COMMAND_PARTS_RE = /(?:"(?:\\.|[^"\\])*"|'[^']*'|\\.|&>>?|>&|<&|[^;|&\n"'\\]|["'\\])+/g;

/** Where the output goes. It says nothing about what the command itself does. */
const REDIRECTION_RE = /(?:\d|&)?>>?\s*(?:&\d|[^\s;|&<>]+)|<\s*[^\s;|&<>]+/g;

/** `bash -c "…"`, `powershell -Command "…"`, `ssh nas "…"`: the script inside is what runs. */
const SCRIPT_INSIDE_RE =
  /^(?:(?:ba|z|da|fi)?sh\s+-\w*c|(?:powershell|pwsh)(?:\.exe)?\s+(?:-\w+\s+(?:\w+\s+)?)*?-c(?:ommand)?|cmd(?:\.exe)?\s+\/c|ssh\s+(?:-\S+\s+)*[^\s"'-]\S*)\s+(["']?)([\s\S]+)\1$/i;

/** `$(…)` and backticks run a command of their own. */
const COMMAND_INSIDE_RE = /\$\(([^()]+)\)|`([^`]+)`/g;

const ONLY_SETS_A_VARIABLE_RE = /^\w+=\S*$/;

/**
 * The simple commands a shell command runs, each from its program on: those of a chain, inside
 * `$(…)`, and in the script given to another shell.
 */
export function simpleCommands(command: string): string[] {
  const inside = [...command.matchAll(COMMAND_INSIDE_RE)].map((found) => found[1] ?? found[2] ?? "");
  const parts = command.replace(COMMAND_INSIDE_RE, "x").match(COMMAND_PARTS_RE) ?? [];
  return [...parts, ...inside].flatMap((part) => {
    const alone = fromTheProgram(part.replace(REDIRECTION_RE, " "));
    if (alone === "" || ONLY_SETS_A_VARIABLE_RE.test(alone)) return [];
    const script = SCRIPT_INSIDE_RE.exec(alone)?.[2];
    return script === undefined ? [alone] : simpleCommands(script);
  });
}

/** The words of a simple command, a quoted one with its quotes. */
export function shellWords(simpleCommand: string): string[] {
  return simpleCommand.match(/(?:"(?:\\.|[^"\\])*"|'[^']*'|[^\s"']|["'])+/g) ?? [];
}

import { spawn, type ChildProcess } from "node:child_process";
import { Socket } from "node:net";
import { homedir } from "node:os";
import { isAbsolute, sep, win32 } from "node:path";

import {
  gitRepositoryRunsPrograms,
  isWindowsNetworkPath,
  withGitSafetySettings,
} from "./gitRepoSafety.ts";
import { PASSPHRASE_ENV } from "./secrets.ts";
import { windowsEnvValue, windowsSystemProgram, windowsSystemRoot } from "./windowsPrograms.ts";

export interface CommandResult {
  exitCode: number | null;
  /** Standard output and errors together, shortened if very long. */
  output: string;
  timedOut: boolean;
  /**
   * Set when the command was stopped, but something it started was out of the stop's reach and
   * still held its output (see `LEFT_RUNNING_GRACE_MS`). That program is left running; what it
   * prints from then on is read and dropped.
   */
  leftRunning?: true;
}

const MAX_OUTPUT_CHARS = 6000;

/** What a stopped command's output says when something it started outlived the stop. */
export const LEFT_RUNNING_NOTE =
  "Something it started is still running: stopping the command did not reach it.";

/**
 * Set to "1" in the environment of every command she runs (`run_command`, a mission's steps, a
 * standing order's checks). `astra skills own` refuses to run where it is set, as well as
 * without a terminal: a guard against starting it by accident from one of her commands, also
 * when wrapped in a terminal of its own (`script -c`). It is not what keeps her from running
 * it (a command can unset it): her commands that change anything are asked about first.
 */
export const HER_COMMAND_ENV = "ASTRA_NAVI_HER_COMMAND";

/** Keeps the start and the end of long output, where the useful parts usually are. */
export function clip(text: string, limit = MAX_OUTPUT_CHARS): string {
  if (text.length <= limit) return text;
  const head = Math.floor(limit * 0.6);
  const tail = limit - head;
  return `${text.slice(0, head)}\n… (${text.length - limit} characters left out) …\n${text.slice(-tail)}`;
}

function withoutPassphrase(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const copy = { ...env };
  Reflect.deleteProperty(copy, PASSPHRASE_ENV);
  return copy;
}

/**
 * The programs her commands run through on Windows: Windows' own cmd.exe, and taskkill to stop
 * one, by their full names in `%SystemRoot%\System32` (see `windowsSystemProgram`).
 *
 * Her commands are judged as cmd.exe reads them (`scanShell(command, true)`), so they must run
 * in that program and no other. A bare "cmd.exe" (once used when ComSpec was not set) is looked
 * up in the command's own folder, her workspace, and then on PATH, where any file of that name
 * would do; and ComSpec was run as it stood, be it another shell or a file on another machine.
 * So nothing is looked up, and nothing runs when this cannot be settled from the names alone:
 * `SystemRoot` must be a local folder (a drive letter, never a network or device name, no
 * `..`), and `ComSpec`, the system's own record of its shell, must name that same cmd.exe.
 * Throws otherwise, saying why.
 */
export function windowsShellPrograms(env: NodeJS.ProcessEnv): { cmd: string; taskkill: string } {
  try {
    windowsSystemRoot(env);
  } catch (error) {
    throw new Error(
      `Commands are not run: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
  const cmd = windowsSystemProgram("cmd.exe", env);
  const taskkill = windowsSystemProgram("taskkill.exe", env);
  const comSpec = windowsEnvValue(env, "ComSpec")?.trim() ?? "";
  if (comSpec === "" || win32.normalize(comSpec).toLowerCase() !== cmd.toLowerCase()) {
    throw new Error(
      `Commands are not run: ComSpec (${comSpec ? `"${comSpec}"` : "not set"}) does not name Windows' own ${cmd}. Her commands are checked as cmd.exe commands, so they run in no other program.`,
    );
  }
  return { cmd, taskkill };
}

/**
 * How long a command stopped on Windows waits, at most, for taskkill to finish stopping what the
 * command started before it is said to be stopped. taskkill takes well under a second; this only
 * bounds one that hangs.
 */
export const TASKKILL_WAIT_MS = 5_000;

/**
 * Stops `child` and everything it started with Windows' own taskkill (`/T /F`, the whole tree).
 * Settles once taskkill has finished, or at once when taskkill cannot start (the shell alone is
 * stopped then), or after `TASKKILL_WAIT_MS`, whichever comes first. Never rejects.
 *
 * Waited for: the command's output closes as soon as the processes that hold it are gone, while
 * taskkill may still be stopping the rest of the tree, so a command said to be stopped could still
 * be running parts of itself, and taskkill itself was left running untracked.
 */
function stopTreeWithTaskkill(
  taskkill: string,
  child: Pick<ChildProcess, "pid" | "kill">,
): Promise<void> {
  const stopShellOnly = (): void => {
    try {
      child.kill("SIGKILL");
    } catch {
      // already gone
    }
  };
  return new Promise((settle) => {
    // taskkill alone never keeps her process running (it is unref'd below); this bound does, for
    // as long as it lasts, so a caller waiting on the command still gets its answer.
    const bound = setTimeout(settle, TASKKILL_WAIT_MS);
    const done = (): void => {
      clearTimeout(bound);
      settle();
    };
    let killer: ChildProcess;
    try {
      killer = spawn(taskkill, ["/pid", String(child.pid), "/T", "/F"], {
        windowsHide: true,
        stdio: "ignore",
      });
    } catch {
      stopShellOnly();
      done();
      return;
    }
    killer.once("error", () => {
      stopShellOnly();
      done();
    });
    killer.once("exit", done);
    killer.unref();
  });
}

/** How long a POSIX stop waits after SIGTERM before it sends the process group SIGKILL. */
const POSIX_KILL_AFTER_MS = 2_000;

/**
 * Stops a command that `runCommand` started and no longer looks after, with everything the
 * command started, the way `runCommand` stops its own. On POSIX that includes what a command that
 * has ended left running. The caller must be certain that `pid` still stands for that command: a
 * number may have gone to another program since. Settles when all is gone, or once the stop has
 * done all it can. Never rejects.
 */
export async function stopLeftCommand(pid: number): Promise<void> {
  if (!Number.isInteger(pid) || pid <= 1) return;
  if (process.platform === "win32") {
    try {
      const { taskkill } = windowsShellPrograms(process.env);
      await stopTreeWithTaskkill(taskkill, { pid, kill: () => process.kill(pid) });
    } catch {
      // Without Windows' own taskkill nothing is stopped; the caller sees that it still runs.
    }
    return;
  }
  const signalGroup = (signal: NodeJS.Signals | 0): boolean => {
    try {
      return process.kill(-pid, signal);
    } catch {
      return false;
    }
  };
  if (!signalGroup("SIGTERM")) return;
  const deadline = Date.now() + POSIX_KILL_AFTER_MS;
  while (signalGroup(0) && Date.now() < deadline) {
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 50));
  }
  signalGroup("SIGKILL");
}

/**
 * How long a stopped command's result waits for its output to close once the stop has done all it
 * can (taskkill finished on Windows; SIGKILL sent elsewhere). A program the command started outside
 * its process group (`setsid`, a daemon), or that taskkill's look at the tree missed (started as it
 * looked), is not stopped and still holds the output. Past this the result is given anyway, with
 * `leftRunning`, instead of waiting for that program to end, which for a server is never.
 */
export const LEFT_RUNNING_GRACE_MS = 1_000;

/**
 * Runs a shell command with a time limit. The whole process group is stopped on timeout or abort;
 * on Windows the command's result waits for that to be done (`stopTreeWithTaskkill`). A stopped
 * command's result never waits on something the stop could not reach (`LEFT_RUNNING_GRACE_MS`).
 */
export function runCommand(
  command: string,
  options: {
    cwd: string;
    timeoutMs: number;
    signal?: AbortSignal;
    /** Told the number of the command's process once it runs. */
    onStarted?: (pid: number) => void;
  },
): Promise<CommandResult> {
  if (options.signal?.aborted) {
    return Promise.resolve({
      exitCode: null,
      output: "Stopped before it started.",
      timedOut: false,
    });
  }
  return new Promise((resolve, reject) => {
    const isWin = process.platform === "win32";
    // Throws, and so rejects before anything runs, when cmd.exe cannot be named for certain.
    const windows = isWin ? windowsShellPrograms(process.env) : null;
    const shellBin = windows ? windows.cmd : "bash";
    const shellArgs = isWin ? ["/d", "/s", "/c", `"${command}"`] : ["-c", command];
    const child = spawn(shellBin, shellArgs, {
      cwd: options.cwd,
      detached: !isWin,
      windowsHide: isWin,
      windowsVerbatimArguments: isWin,
      stdio: ["ignore", "pipe", "pipe"],
      // No terminal is attached, so tools must not wait for one. The key to her data is
      // never handed to a command (it is normally out of the environment already). Git is
      // given settings that outrank a repository's own, so a planted `core.fsmonitor`
      // does not run (see gitRepoSafety.ts).
      env: {
        ...withGitSafetySettings(withoutPassphrase(process.env)),
        DEBIAN_FRONTEND: "noninteractive",
        PAGER: "cat",
        GIT_PAGER: "cat",
        [HER_COMMAND_ENV]: "1",
        // Windows looks a bare program name up in the current folder (her workspace) before
        // PATH; with this set, CreateProcess's own search (and cmd.exe's, where it reads it)
        // skips that folder. Not relied on alone: the rules ask about a command whose program
        // has a namesake in its folder (`programInItsFolder` in riskRules.ts).
        ...(isWin ? { NoDefaultCurrentDirectoryInExePath: "1" } : {}),
      },
    });
    if (child.pid !== undefined) options.onStarted?.(child.pid);
    let output = "";
    let timedOut = false;
    const collect = (chunk: Buffer): void => {
      // Bound memory for commands that print endlessly; the clip below trims further.
      if (output.length < MAX_OUTPUT_CHARS * 20) output += chunk.toString("utf8");
    };
    child.stdout.on("data", collect);
    child.stderr.on("data", collect);

    let settled = false;
    /** The shell's own exit code, for an answer given before its output closed. */
    let shellExitCode: number | null = null;
    child.once("exit", (code) => {
      shellExitCode = code;
    });
    /** The wait, once the stop has done all it can, for the output to close (see the constant). */
    let leftRunningWait: NodeJS.Timeout | null = null;
    const settle = (result: CommandResult): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (leftRunningWait) clearTimeout(leftRunningWait);
      options.signal?.removeEventListener("abort", stop);
      resolve(result);
    };
    const waitThenLeaveRunning = (): void => {
      if (settled || leftRunningWait) return;
      leftRunningWait = setTimeout(() => {
        // What still holds the output was not stopped. Keep draining its output, so a write of
        // its own never meets a closed pipe (SIGPIPE would end it), but keep nothing of it, and
        // let her process go without waiting for it.
        for (const stream of [child.stdout, child.stderr]) {
          stream.off("data", collect);
          // A pipe reset when that program dies must not become an uncaught error in hers.
          stream.on("error", () => undefined);
          stream.resume();
          if (stream instanceof Socket) stream.unref();
        }
        const text = output.trim();
        settle({
          exitCode: shellExitCode,
          output: text ? `${clip(text)}\n${LEFT_RUNNING_NOTE}` : LEFT_RUNNING_NOTE,
          timedOut,
          leftRunning: true,
        });
      }, LEFT_RUNNING_GRACE_MS);
    };

    /** On Windows, taskkill at work on the command's tree, once it was stopped. */
    let stopping: Promise<void> | null = null;
    const stop = (): void => {
      if (child.pid === undefined) return;
      if (windows) {
        // Once: the time limit and the user may both ask.
        stopping ??= stopTreeWithTaskkill(windows.taskkill, child);
        void stopping.then(waitThenLeaveRunning);
        return;
      }
      try {
        process.kill(-child.pid, "SIGTERM");
        setTimeout(() => {
          try {
            if (child.pid !== undefined) process.kill(-child.pid, "SIGKILL");
          } catch {
            // already gone
          }
          waitThenLeaveRunning();
        }, POSIX_KILL_AFTER_MS).unref();
      } catch {
        // The group is already gone; anything still holding the output is outside it.
        waitThenLeaveRunning();
      }
    };
    const timer = setTimeout(() => {
      timedOut = true;
      stop();
    }, options.timeoutMs);
    options.signal?.addEventListener("abort", stop, { once: true });

    child.once("error", (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (leftRunningWait) clearTimeout(leftRunningWait);
      options.signal?.removeEventListener("abort", stop);
      reject(error);
    });
    child.once("close", (exitCode) => {
      clearTimeout(timer);
      const result = { exitCode, output: clip(output.trim()), timedOut };
      if (stopping) void stopping.then(() => settle(result));
      else settle(result);
    });
  });
}

// ---------- which commands only look, and never change anything ----------
//
// The assistant may run these without asking, so this is written to fail closed. The
// command is first split into words exactly as the shell would split it. Anything the
// splitter does not fully understand (variables, substitution, wildcards, redirection
// other than discarding output) makes the whole command "not read-only". Then every
// command in the line must be on the list below, with only the options listed for it.
// Checking options by pattern-matching the raw text does not work: quoting and escaping
// (`-\exec`, `'-exec'`, `-ofile`) walk straight past it.

type Operator = "|" | "||" | "&&" | ";";
interface ParsedLine {
  /** Each simple command's words, in order. */
  commands: string[][];
}

/**
 * Splits a command line into simple commands and their words. Returns null for anything
 * outside the small subset understood here.
 *
 * On Windows (`windows`, the system the command will run on) her commands run in cmd.exe,
 * which reads a line by other rules than a POSIX shell: `'` is an ordinary character, a
 * backslash escapes nothing (not even `\"`), `^` escapes the next character, `&` alone runs
 * one command after another, and `%NAME%` and `!NAME!` are replaced as the line runs, inside
 * double quotes too. So there the line is read both ways (`parseCmdLine`), and it is
 * understood only when both readings give the same commands and the same words; any
 * difference, or anything either reading cannot follow, gives null.
 */
export function parseSimpleCommandLine(
  line: string,
  windows: boolean = process.platform === "win32",
): ParsedLine | null {
  // Only a line for Windows, read on Windows, keeps `\` as a path separator: a POSIX line (a
  // remote one, over SSH) has its backslashes taken off by the shell that runs it, whatever
  // this PC runs, so `\-delete` there is `-delete`.
  const posix = parsePosixSimpleLine(line, windows && process.platform === "win32");
  if (!windows) return posix;
  const cmd = parseCmdLine(line);
  if (posix === null || cmd === null) return null;
  // A program built on Git for Windows' own runtime (its cat, ls, head ...) reads an argument
  // starting with `@` as the list of arguments in that file: what it then reads is not known.
  if (cmd.commands.some((words) => words.slice(1).some((word) => word.startsWith("@")))) {
    return null;
  }
  const same =
    posix.commands.length === cmd.commands.length &&
    posix.commands.every((words, index) => {
      const other = cmd.commands[index] ?? [];
      return words.length === other.length && words.every((word, at) => word === other[at]);
    });
  return same ? cmd : null;
}

/**
 * A line as cmd.exe reads it, for the small subset that changes nothing by itself: words
 * split at spaces and tabs, double quotes grouping (taken off, as programs take them off),
 * and the operators `&`, `&&`, `||` and `|` between commands. Null for anything else: `^`,
 * `%` and `!` (expanded or escaped as the line runs), redirection, parentheses, a quote left
 * open, a line break.
 */
export function parseCmdLine(line: string): ParsedLine | null {
  // A backslash before a quote is read one way by cmd.exe and another by the program
  // (CommandLineToArgvW): never trusted.
  if (line.includes('\\"')) return null;
  const commands: string[][] = [];
  /** Each command's text as cmd.exe hands it on, for the program to split. */
  const segments: string[] = [];
  let segmentStart = 0;
  let words: string[] = [];
  let word = "";
  let inWord = false;
  const endWord = (): void => {
    if (inWord) words.push(word);
    word = "";
    inWord = false;
  };
  const endCommand = (): boolean => {
    endWord();
    if (words.length === 0) return false;
    commands.push(words);
    words = [];
    return true;
  };
  let i = 0;
  while (i < line.length) {
    const char = line[i] ?? "";
    if (char === "%" || char === "!" || char === "\n" || char === "\r") return null;
    if (char === " " || char === "\t") {
      endWord();
      i += 1;
    } else if (char === '"') {
      const close = line.indexOf('"', i + 1);
      if (close === -1) return null;
      const inner = line.slice(i + 1, close);
      // Replaced inside double quotes as well.
      if (/[%!\r\n]/.test(inner)) return null;
      word += inner;
      inWord = true;
      i = close + 1;
    } else if (char === "&" || char === "|") {
      const two = line.slice(i, i + 2);
      const operator = two === "&&" || two === "||" ? two : char;
      if (!endCommand()) return null;
      segments.push(line.slice(segmentStart, i));
      i += operator.length;
      segmentStart = i;
    } else if ("^<>()".includes(char)) {
      return null;
    } else {
      word += char;
      inWord = true;
      i += 1;
    }
  }
  endWord();
  if (words.length > 0) {
    commands.push(words);
    segments.push(line.slice(segmentStart));
  } else if (commands.length > 0) return null; // the line ended on an operator
  if (commands.length === 0) return null;
  // The program splits what cmd.exe hands it by its own rules: the words must come out the same.
  const agrees = commands.every((command, index) => {
    const argv = splitLikeWindowsArgv(segments[index] ?? "");
    return argv.length === command.length && argv.every((arg, at) => arg === command[at]);
  });
  return agrees ? { commands } : null;
}

/**
 * How a Windows program splits the text it is started with into its arguments
 * (CommandLineToArgvW, and the C runtime since 2008): spaces and tabs outside double quotes
 * end an argument; 2n backslashes before a quote are n backslashes and the quote opens or
 * closes, 2n+1 are n backslashes and a quote; elsewhere a backslash is itself; `""` inside
 * quotes is one quote.
 */
export function splitLikeWindowsArgv(text: string): string[] {
  const args: string[] = [];
  let current = "";
  let hasArg = false;
  let quoted = false;
  let i = 0;
  while (i < text.length) {
    const char = text[i] ?? "";
    if (char === "\\") {
      let run = 0;
      while (text[i + run] === "\\") run += 1;
      if (text[i + run] === '"') {
        current += "\\".repeat(Math.floor(run / 2));
        if (run % 2 === 1) {
          current += '"';
          i += run + 1;
        } else {
          i += run;
        }
      } else {
        current += "\\".repeat(run);
        i += run;
      }
      hasArg = true;
    } else if (char === '"') {
      if (quoted && text[i + 1] === '"') {
        current += '"';
        i += 2;
      } else {
        quoted = !quoted;
        i += 1;
      }
      hasArg = true;
    } else if (!quoted && (char === " " || char === "\t")) {
      if (hasArg) args.push(current);
      current = "";
      hasArg = false;
      i += 1;
    } else {
      current += char;
      hasArg = true;
      i += 1;
    }
  }
  if (hasArg) args.push(current);
  return args;
}

/**
 * `parseSimpleCommandLine` by a POSIX shell's rules. With `windowsPaths` (a line for Windows,
 * read on Windows) `\` is a path separator and `^` is refused, as cmd.exe would read them.
 */
function parsePosixSimpleLine(line: string, windowsPaths: boolean): ParsedLine | null {
  const commands: string[][] = [];
  let words: string[] = [];
  let word = "";
  let inWord = false;
  let i = 0;

  const endWord = (): void => {
    if (inWord) words.push(word);
    word = "";
    inWord = false;
  };
  const endCommand = (): boolean => {
    endWord();
    if (words.length === 0) return false;
    commands.push(words);
    words = [];
    return true;
  };

  while (i < line.length) {
    const char = line[i] ?? "";
    if (char === " " || char === "\t") {
      endWord();
      i += 1;
    } else if (char === "'") {
      const close = line.indexOf("'", i + 1);
      if (close === -1) return null;
      word += line.slice(i + 1, close);
      inWord = true;
      i = close + 1;
    } else if (char === '"') {
      i += 1;
      for (;;) {
        const inner = line[i];
        if (inner === undefined) return null;
        if (inner === '"') break;
        if (inner === "$" || inner === "`") return null;
        if (inner === "\\") {
          const escaped = line[i + 1];
          if (escaped === undefined || escaped === "\n") return null;
          // Inside double quotes a backslash only escapes these; otherwise it stays.
          word += '"\\$`'.includes(escaped) ? escaped : `\\${escaped}`;
          i += 2;
        } else {
          word += inner;
          i += 1;
        }
      }
      inWord = true;
      i += 1;
    } else if (char === "\\") {
      if (windowsPaths) {
        // On Windows `\` is a path separator (e.g. C:\Users\...), not a POSIX shell escape,
        // except when escaping whitespace (`foo\ bar`) in portable command tokenization.
        const next = line[i + 1];
        if (next === undefined || next === "\n" || next === "\r") return null;
        if (next === " " || next === "\t") {
          word += next;
          inWord = true;
          i += 2;
        } else {
          word += "\\";
          inWord = true;
          i += 1;
        }
      } else {
        const escaped = line[i + 1];
        if (escaped === undefined || escaped === "\n") return null;
        word += escaped;
        inWord = true;
        i += 2;
      }
    } else if (windowsPaths && char === "^") {
      // cmd.exe uses `^` as an escape character; fail closed when unquoted.
      return null;
    } else if ((char === "|" || char === "&" || char === ";") && !line.startsWith("&>", i)) {
      const two = line.slice(i, i + 2);
      const operator: Operator | null =
        two === "||" || two === "&&" ? two : char === "|" || char === ";" ? char : null;
      // A lone "&" runs something in the background; not modelled, so not allowed.
      if (operator === null || !endCommand()) return null;
      i += operator.length;
    } else if (
      char === ">" ||
      (/\d/.test(char) && !inWord && line[i + 1] === ">") ||
      line.startsWith("&>", i)
    ) {
      // The only redirections accepted are the ones that throw output away or merge streams.
      const rest = line.slice(i);
      const harmless = /^(?:(?:[12]?>|&>)\s*\/dev\/null|[12]?>&[12])(?=$|[\s;|&])/.exec(rest);
      if (!harmless) return null;
      endWord();
      i += harmless[0].length;
    } else if ("<>$`(){}*?[]!#\n\r".includes(char)) {
      return null;
    } else if (char === "~" && !inWord) {
      // "~" and "~/x" mean the home folder. "~name" is some other account's; not modelled.
      const next = line[i + 1];
      if (
        next !== undefined &&
        next !== "/" &&
        next !== " " &&
        next !== "\t" &&
        !"|&;".includes(next)
      )
        return null;
      word += char;
      inWord = true;
      i += 1;
    } else {
      word += char;
      inWord = true;
      i += 1;
    }
  }
  endWord();
  if (words.length > 0) commands.push(words);
  else if (commands.length > 0) return null; // the line ended on an operator
  return commands.length > 0 ? { commands } : null;
}

type Rule = (args: string[]) => boolean;

const anyArguments: Rule = () => true;
const noArguments: Rule = (args) => args.length === 0;
const isOption = (arg: string): boolean => arg.startsWith("-") && arg !== "-";

/** Options must come from the given list; anything that is not an option is fine. */
function onlyOptions(allowed: readonly (string | RegExp)[]): Rule {
  return (args) =>
    args.every(
      (arg) =>
        !isOption(arg) ||
        allowed.some((entry) => (typeof entry === "string" ? entry === arg : entry.test(arg))),
    );
}

/** First word must be an allowed sub-command; after it, plain words and listed options only. */
function subCommand(first: RegExp, options: readonly (string | RegExp)[] = []): Rule {
  const rest = onlyOptions(options);
  return (args) => first.test(args[0] ?? "") && rest(args.slice(1));
}

/** `find` may only test and print. Every word starting with "-" must be a known test. */
const FIND_TESTS = new Set([
  "-name", "-iname", "-path", "-ipath", "-regex", "-iregex", "-type", "-maxdepth", "-mindepth",
  "-size", "-mtime", "-mmin", "-atime", "-ctime", "-newer", "-user", "-group", "-perm", "-empty",
  "-readable", "-writable", "-executable", "-xdev", "-mount", "-follow", "-depth", "-daystart",
  "-not", "-o", "-or", "-a", "-and", "-print", "-print0", "-L", "-H", "-P", "-true", "-false",
]); // prettier-ignore
// A word that starts `\-` is refused too: a reading that keeps the backslash would take
// `\-delete` for a path, and a POSIX shell runs it as `-delete`. `\*.txt` stays allowed.
const findRule: Rule = (args) =>
  args.every((arg) => !arg.startsWith("\\-") && (!isOption(arg) || FIND_TESTS.has(arg)));

/** `ps` in its BSD spelling can print every process's environment ("e"); allow known-safe forms only. */
const PS_FORMS = new Set(["", "aux", "ax", "x", "-ef", "-e", "-A", "-f", "auxf", "-ely"]);
const psRule: Rule = (args) => PS_FORMS.has(args.join(" "));

/** What `test` may ask about a path: is it there, a file, a folder, not empty, readable, a link. */
const FILE_TESTS = new Set(["-e", "-f", "-d", "-s", "-r", "-L", "-h"]);

const XDG_USER_DIR_NAMES = new Set([
  "DESKTOP",
  "DOWNLOAD",
  "TEMPLATES",
  "PUBLICSHARE",
  "DOCUMENTS",
  "MUSIC",
  "PICTURES",
  "VIDEOS",
]);

/** Every argument must be an option from the given list; no positional arguments allowed. */
function onlyFlags(allowed: readonly (string | RegExp)[]): Rule {
  return (args) =>
    args.every(
      (arg) =>
        isOption(arg) &&
        allowed.some((entry) => (typeof entry === "string" ? entry === arg : entry.test(arg))),
    );
}

/**
 * Rejects URI schemes (`://`), UNC/protocol-relative paths, and any colon-bearing FFmpeg protocol
 * spec (including comma-prefixed filters like `subfile,,start,0,,:pipe:0`) except Windows drive
 * paths (`C:\...`), ffprobe stream specifiers (`v:0`), and `-show_entries` specs.
 */
function hasProtocolOrNetworkSpec(arg: string): boolean {
  if (/^[A-Za-z]:[\\/][^:]*$/.test(arg) && !arg.includes("://") && !/^\\\\/.test(arg)) {
    return false;
  }
  const candidates = arg.includes("\\") ? [arg, arg.replace(/\\/g, "")] : [arg];
  for (const candidate of candidates) {
    if (candidate.includes("://")) return true;
    if (/^(?:\/\/|\\\\)/.test(candidate)) return true;
    if (candidate.includes(":")) {
      const safeStreamSpec = /^[vasd]:\d+$/.test(candidate);
      const safeShowEntries = /^[a-z_]+=[a-z0-9_,]+(?::[a-z_]+=[a-z0-9_,]+)*$/.test(candidate);
      if (!safeStreamSpec && !safeShowEntries) return true;
    }
  }
  return false;
}

const noAddresses: Rule = (args) => args.every((arg) => !hasProtocolOrNetworkSpec(arg));

const lspciRule: Rule = (args) => {
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i] ?? "";
    if (arg === "-s" || arg === "-d") {
      const val = args[i + 1];
      if (!val || !/^[0-9a-fA-F:.*]+$/.test(val)) return false;
      i += 1;
      continue;
    }
    if (/^-[sd][0-9a-fA-F:.*]+$/.test(arg)) continue;
    if (
      arg === "-v" ||
      arg === "-vv" ||
      arg === "-vvv" ||
      arg === "-k" ||
      arg === "-n" ||
      arg === "-nn" ||
      arg === "-m" ||
      arg === "-mm" ||
      arg === "-t" ||
      arg === "-D" ||
      arg === "-b" ||
      arg === "-q" ||
      arg === "-x" ||
      arg === "-xx" ||
      /^-[vknmtDbqx]+$/.test(arg)
    ) {
      continue;
    }
    return false;
  }
  return true;
};

const forbidOptionNames = (blocked: ReadonlySet<string>, prefixes: readonly string[] = []): Rule =>
  (args) =>
    args.every((arg) => {
      if (!isOption(arg)) return true;
      if (blocked.has(arg)) return false;
      for (const prefix of prefixes) {
        if (arg.startsWith(prefix)) return false;
      }
      return true;
    });

const SAFE_LSBLK_FLAGS = new Set([
  "-a", "--all",
  "-b", "--bytes",
  "-d", "--nodeps",
  "-D", "--discard",
  "-f", "--fs",
  "-i", "--ascii",
  "-I", "--include",
  "-J", "--json",
  "-l", "--list",
  "-m", "--perms",
  "-n", "--noheadings",
  "-O", "--output-all",
  "-p", "--paths",
  "-P", "--pairs",
  "-r", "--raw",
  "-S", "--scsi",
  "-t", "--topology",
  "-T", "--tree",
  "-z", "--zoned",
]);

const lsblkRule: Rule = (args) => {
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i] ?? "";
    if (!isOption(arg)) continue;
    if (arg === "-o" || arg === "--output" || arg === "-e" || arg === "--exclude") {
      const next = args[i + 1];
      if (!next || !/^[\w,+-]+$/.test(next)) return false;
      i += 1;
      continue;
    }
    if (/^--(?:output|exclude)=[\w,+-]+$/.test(arg)) continue;
    if (SAFE_LSBLK_FLAGS.has(arg) || /^-[abdDfijlmnOpPrStTz]+$/.test(arg)) continue;
    return false;
  }
  return true;
};

const lsusbRule: Rule = (args) => {
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i] ?? "";
    if (arg === "-v" || arg === "--verbose" || arg === "-t" || arg === "--tree") continue;
    if (arg === "-s" || arg === "-d") {
      const next = args[i + 1];
      if (!next || !/^[0-9a-fA-F:]+$/.test(next)) return false;
      i += 1;
      continue;
    }
    if (arg === "-D") {
      const next = args[i + 1];
      if (!next || isOption(next)) return false;
      i += 1;
      continue;
    }
    return false;
  }
  return true;
};

const pgrepRule: Rule = (args) => {
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i] ?? "";
    if (!isOption(arg)) continue;
    if (
      arg === "-F" ||
      arg.startsWith("-F") ||
      arg === "--pidfile" ||
      arg.startsWith("--pidfile=")
    ) {
      return false;
    }
    if (
      arg === "-u" ||
      arg === "-U" ||
      arg === "-P" ||
      arg === "-g" ||
      arg === "-G" ||
      arg === "-s" ||
      arg === "-t" ||
      arg === "-d" ||
      arg === "--euid" ||
      arg === "--uid" ||
      arg === "--parent" ||
      arg === "--pgroup" ||
      arg === "--group" ||
      arg === "--session" ||
      arg === "--terminal" ||
      arg === "--delimiter"
    ) {
      const next = args[i + 1];
      if (!next || isOption(next)) return false;
      i += 1;
      continue;
    }
    if (/^--(?:euid|uid|parent|pgroup|group|session|terminal|delimiter)=/.test(arg)) continue;
    if (
      arg === "-a" ||
      arg === "-c" ||
      arg === "-f" ||
      arg === "-i" ||
      arg === "-l" ||
      arg === "-n" ||
      arg === "-o" ||
      arg === "-v" ||
      arg === "-w" ||
      arg === "-x" ||
      arg === "--list-full" ||
      arg === "--list-name" ||
      arg === "--count" ||
      arg === "--full" ||
      arg === "--ignore-case" ||
      arg === "--newest" ||
      arg === "--oldest" ||
      arg === "--inverse" ||
      arg === "--lightweight" ||
      arg === "--exact" ||
      /^-[acfilnovwx]+$/.test(arg)
    ) {
      continue;
    }
    return false;
  }
  return true;
};

const safeGrepRule: Rule = (args) => {
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i] ?? "";
    if (!isOption(arg)) continue;
    if (arg === "--") return true;
    if (
      arg === "-f" ||
      arg === "--file" ||
      arg.startsWith("--file=") ||
      arg === "--exclude-from" ||
      arg.startsWith("--exclude-from=") ||
      /^-[^-]*f/.test(arg)
    ) {
      return false;
    }
    if (
      arg === "-e" ||
      arg === "--regexp" ||
      arg === "-A" ||
      arg === "-B" ||
      arg === "-C" ||
      arg === "-m" ||
      arg === "--max-count" ||
      arg === "--after-context" ||
      arg === "--before-context" ||
      arg === "--context" ||
      arg === "-d" ||
      arg === "-D" ||
      arg === "--label"
    ) {
      i += 1;
      continue;
    }
  }
  return true;
};

const PACKAGE_WORDS = [/^--(?:quiet|color=\w+|noconfirm)$/, "-q"] as const;

const PS_NON_FILE_PROVIDER_RE =
  /^(?:-[A-Za-z][A-Za-z0-9_-]*:)?(?:[A-Za-z][A-Za-z0-9_.-]+:|(?:[\w][\w.-]*[\\/])?[\w][\w.-]*::)/i;

function hasPsNonFileProvider(arg: string): boolean {
  if (PS_NON_FILE_PROVIDER_RE.test(arg)) return true;
  const valuePart = arg.replace(/^-[A-Za-z][A-Za-z0-9_-]*:/, "");
  if (!valuePart.includes(",")) return false;
  return valuePart
    .split(",")
    .some((item) => PS_NON_FILE_PROVIDER_RE.test(item.trim()));
}

const GIT_SAFE_GLOBAL_FLAGS = new Set([
  "--no-pager",
  "-P",
  "--paginate",
  "--no-optional-locks",
  "--literal-pathspecs",
  "--noglob-pathspecs",
  "--icase-pathspecs",
  "--no-replace-objects",
]);

const GIT_STATUS_FLAGS: readonly (string | RegExp)[] = [
  "-s",
  "--short",
  "-b",
  "--branch",
  "-u",
  "--untracked-files",
  /^--untracked-files=(?:no|normal|all)$/,
  "--porcelain",
  /^--porcelain=(?:v1|v2)$/,
  "--ignored",
  /^--ignored=(?:traditional|no|matching)$/,
  "-z",
  "--column",
  "--no-column",
  "--show-stash",
  "--ahead-behind",
  "--no-ahead-behind",
  "--renames",
  "--no-renames",
  "--find-renames",
  "-v",
  "--verbose",
  "--long",
];

const GIT_LOG_DIFF_NUMERIC_VALUE_FLAGS = new Set(["-n", "--max-count", "--skip"]);

const GIT_LOG_DIFF_VALUE_FLAGS = new Set([
  ...GIT_LOG_DIFF_NUMERIC_VALUE_FLAGS,
  "--since",
  "--after",
  "--until",
  "--before",
  "--author",
  "--committer",
  "--grep",
  "--date",
  "-S",
  "-G",
  "-L",
]);

const GIT_LOG_DIFF_SINGLE_FLAGS: readonly (string | RegExp)[] = [
  "--oneline",
  "-p",
  "--patch",
  "-s",
  "--no-patch",
  /^-U\d+$/,
  /^--unified=\d+$/,
  "-w",
  "--ignore-all-space",
  "--ignore-space-change",
  "--ignore-space-at-eol",
  "--ignore-blank-lines",
  "--stat",
  /^--stat=[\d,]+$/,
  "--numstat",
  "--shortstat",
  "--summary",
  "--name-only",
  "--name-status",
  "--word-diff",
  /^--word-diff=(?:color|plain|porcelain|none)$/,
  "--check",
  "--dirstat",
  /^--dirstat=[\w,]+$/,
  "--compact-summary",
  "--graph",
  "--decorate",
  /^--decorate=(?:short|full|auto|no)$/,
  "--no-decorate",
  "--all",
  "--branches",
  "--tags",
  "--remotes",
  "--follow",
  "--first-parent",
  "--merges",
  "--no-merges",
  "--reverse",
  "--abbrev-commit",
  "--no-abbrev-commit",
  /^--abbrev=\d+$/,
  "--color",
  /^--color=(?:always|never|auto)$/,
  "--no-color",
  "--cached",
  "--staged",
  "--full-index",
  "--binary",
  "--relative",
  /^--relative=[^\n]+$/,
  /^-n\d+$/,
  /^-\d+$/,
  /^--max-count=\d+$/,
  /^--skip=\d+$/,
  /^--(?:since|after|until|before|author|committer|grep|date|format|pretty)=[^\n]+$/,
  "-M",
  /^-M\d*%?$/,
  "-C",
  /^-C\d*%?$/,
  "--find-renames",
  "--find-copies",
  /^--diff-filter=[ACDMRTUXB*]+$/i,
  "--topo-order",
  "--date-order",
  "--author-date-order",
  "--no-renames",
  "--patience",
  "--histogram",
  "--minimal",
];

const gitRule: Rule = (args) => {
  let i = 0;
  while (i < args.length) {
    const arg = args[i] ?? "";
    if (GIT_SAFE_GLOBAL_FLAGS.has(arg)) {
      i += 1;
      continue;
    }
    if (arg === "-C") {
      const dir = args[i + 1];
      if (!dir || dir.startsWith("-")) return false;
      i += 2;
      continue;
    }
    if (arg.startsWith("-")) return false;
    break;
  }
  const sub = args[i];
  if (sub !== "status" && sub !== "log" && sub !== "diff") return false;
  const rest = args.slice(i + 1);
  let afterDoubleDash = false;
  for (let j = 0; j < rest.length; j += 1) {
    const arg = rest[j] ?? "";
    if (!afterDoubleDash && arg === "--") {
      afterDoubleDash = true;
      continue;
    }
    if (afterDoubleDash) continue;
    if (sub === "status") {
      if (isOption(arg)) {
        const ok = GIT_STATUS_FLAGS.some((entry) =>
          typeof entry === "string" ? entry === arg : entry.test(arg),
        );
        if (!ok) return false;
      }
      continue;
    }
    if (GIT_LOG_DIFF_VALUE_FLAGS.has(arg)) {
      const next = rest[j + 1];
      if (!next || next.startsWith("-")) return false;
      if (GIT_LOG_DIFF_NUMERIC_VALUE_FLAGS.has(arg) && !/^\d+$/.test(next)) return false;
      j += 1;
      continue;
    }
    if (isOption(arg)) {
      const ok = GIT_LOG_DIFF_SINGLE_FLAGS.some((entry) =>
        typeof entry === "string" ? entry === arg : entry.test(arg),
      );
      if (!ok) return false;
    }
  }
  return true;
};

const PS_GCI_VALUE_FLAGS = new Set([
  "-path",
  "-literalpath",
  "-filter",
  "-include",
  "-exclude",
  "-depth",
  "-attributes",
  "-erroraction",
  "-warningaction",
]);

const PS_GCI_BOOL_FLAGS = new Set([
  "-recurse",
  "-force",
  "-name",
  "-directory",
  "-file",
  "-hidden",
  "-readonly",
  "-system",
  "-followsymlink",
]);

const getChildItemRule: Rule = (args) => {
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i] ?? "";
    if (hasPsNonFileProvider(arg)) return false;
    if (isOption(arg)) {
      const lower = arg.toLowerCase();
      if (PS_GCI_VALUE_FLAGS.has(lower)) {
        const next = args[i + 1];
        if (!next || next.startsWith("-") || hasPsNonFileProvider(next)) return false;
        i += 1;
        continue;
      }
      if (PS_GCI_BOOL_FLAGS.has(lower)) continue;
      return false;
    }
  }
  return true;
};

const GNU_DIR_BOOL_FLAGS = new Set([
  "-a", "-A", "--all", "--almost-all",
  "-b", "--escape",
  "-c",
  "-d", "--directory",
  "-f",
  "-F", "--classify",
  "-g",
  "-G", "--no-group",
  "-h", "--human-readable",
  "--si",
  "-i", "--inode",
  "-k", "--kibibytes",
  "-l",
  "-L", "--dereference",
  "-m",
  "-n", "--numeric-uid-gid",
  "-N", "--literal",
  "-o",
  "-p",
  "-q", "--hide-control-chars",
  "-Q", "--quote-name",
  "-r", "--reverse",
  "-R", "--recursive",
  "-s", "--size",
  "-S",
  "-t",
  "-u",
  "-U",
  "-v",
  "-x",
  "-X",
  "-1",
  "--full-time",
]);

const GNU_DIR_SHORT_BUNDLED_RE = /^-[aAlh1RtSrFd]+$/;

const dirRule: Rule = (args) => {
  if (getChildItemRule(args)) return true;
  return args.every(
    (arg) =>
      !hasPsNonFileProvider(arg) &&
      (!isOption(arg) || GNU_DIR_BOOL_FLAGS.has(arg) || GNU_DIR_SHORT_BUNDLED_RE.test(arg)),
  );
};

const CASE_INSENSITIVE_READ_ONLY_RULES: Record<string, Rule> = {
  "get-childitem": getChildItemRule,
};

/** Every command the assistant may run unasked, with what it may be given. */
const READ_ONLY_RULES: Record<string, Rule> = {
  ls: forbidOptionNames(new Set(["--files0-from"]), ["--files0-from="]),
  pwd: onlyFlags(["-L", "-P", "--logical", "--physical"]),
  whoami: noArguments,
  id: (args) =>
    args.every(
      (arg) =>
        !isOption(arg) ||
        ["-u", "-g", "-G", "-n", "-r", "-u", "-z", "--user", "--group", "--groups", "--name", "--real", "--zero"].includes(
          arg,
        ) ||
        /^-[ugGnrza]+$/.test(arg),
    ),
  uname: onlyFlags([
    "-a", "-s", "-n", "-r", "-v", "-m", "-p", "-i", "-o",
    "--all", "--kernel-name", "--nodename", "--kernel-release",
    "--kernel-version", "--machine", "--processor", "--hardware-platform",
    "--operating-system", /^-[asnrvmpio]+$/,
  ]),
  hostname: onlyFlags([
    "-f", "-s", "-i", "-I", "--fqdn", "--short", "--ip-address", "--all-ip-addresses",
  ]),
  uptime: onlyFlags(["-p", "-s", "-V", "--pretty", "--since"]),
  date: (args) =>
    args.every((arg) => arg.startsWith("+") || ["-u", "--utc", "-R", "-I"].includes(arg)),
  df: forbidOptionNames(new Set(["--files0-from"]), ["--files0-from="]),
  du: (args) =>
    forbidOptionNames(new Set(["--exclude-from", "-X"]), ["--exclude-from="])(args) &&
    args.every((arg, i) => {
      if (arg === "--files0-from") return args[i + 1] === "-";
      if (arg.startsWith("--files0-from=")) return arg === "--files0-from=-";
      return true;
    }),
  free: onlyOptions(["-h", "-b", "-k", "-m", "-g", "-t", "-w", "--si", "--mega", "--giga"]),
  nproc: onlyFlags(["--all", /^--ignore=\d+$/]),
  lscpu: forbidOptionNames(new Set(["-s", "--sysroot"]), ["--sysroot="]),
  lsblk: lsblkRule,
  lsusb: lsusbRule,
  lspci: lspciRule,
  which: (args) => args.every((arg) => !isOption(arg) || ["-a", "--all", "-s"].includes(arg)),
  whereis: (args) =>
    args.every(
      (arg) => !isOption(arg) || ["-b", "-m", "-s", "-u", "-l", "-g"].includes(arg),
    ),
  type: (args) => args.every((arg) => !isOption(arg) || ["-a", "-t", "-p", "-P"].includes(arg)),
  command: (args) => args[0] === "-v" && args.length === 2,
  file: onlyOptions(["-b", "-i", "-L", "--brief", "--mime", "--mime-type"]),
  stat: forbidOptionNames(new Set(["--files0-from"]), ["--files0-from="]),
  wc: forbidOptionNames(new Set(["--files0-from"]), ["--files0-from="]),
  head: forbidOptionNames(new Set(), []),
  tail: onlyOptions([/^-n$/, /^-c$/, /^-\d+$/, /^-n\d+$/, /^--lines=\d+$/]),
  cat: forbidOptionNames(new Set(), []),
  cut: forbidOptionNames(new Set(), []),
  grep: safeGrepRule,
  echo: anyArguments,
  // bash's printf can assign to a variable (`-v`), and working out that variable's name can
  // run code. Without options it only prints.
  printf: (args) => args.every((arg) => !isOption(arg)),
  basename: forbidOptionNames(new Set(), []),
  dirname: forbidOptionNames(new Set(), []),
  realpath: forbidOptionNames(new Set(), []),
  readlink: forbidOptionNames(new Set(), []),
  md5sum: forbidOptionNames(new Set(["-c", "--check"]), ["--check="]),
  sha256sum: forbidOptionNames(new Set(["-c", "--check"]), ["--check="]),
  true: noArguments,
  // Asks one thing about one path and prints nothing. Only these forms: bash's "test"
  // works out what is inside the brackets of "test -v 'a[$(…)]'", which runs a command.
  test: (args) =>
    args.length === 2 && FILE_TESTS.has(args[0] ?? "") && !/[$`[\]\\]/.test(args[1] ?? ""),
  locate: forbidOptionNames(new Set(["-d", "--database"]), ["--database="]),
  pgrep: pgrepRule,
  // `xdg-user-dir` is a shell script that evals its argument; allow ONLY fixed XDG directory names.
  "xdg-user-dir": (args) =>
    args.length === 0 || (args.length === 1 && XDG_USER_DIR_NAMES.has(args[0] ?? "")),
  "fc-list": forbidOptionNames(new Set(["-f", "--format"]), []),
  sensors: noArguments,
  // As a pipe stage only: with file names these two can write their output somewhere.
  sort: (args) => args.every((arg) => /^-[bdfghiMnRrVuz]+$/.test(arg)),
  uniq: (args) => args.every((arg) => /^-[cdDiuz]+$/.test(arg)),
  find: findRule,
  ps: psRule,
  "nvidia-smi": (args) =>
    args.every(
      (arg) => arg === "-L" || /^--(?:query-gpu|query-compute-apps|format)=[\w.,]+$/.test(arg),
    ),
  // Media probes accept web addresses, which would be an unchecked way onto the network.
  ffprobe: (args) =>
    noAddresses(args) &&
    onlyOptions([
      "-v", "-loglevel", "-hide_banner", "-show_format", "-show_streams", "-show_entries", "-of",
      "-print_format", "-select_streams", "-i", "-pretty", "-sexagesimal",
    ])(args), // prettier-ignore
  mediainfo: (args) => noAddresses(args) && args.every((arg) => !isOption(arg)),
  pacman: subCommand(/^-(?:Q[a-z]*|S[sigl]{1,2}|F[lox]?)$/, PACKAGE_WORDS),
  paru: subCommand(/^-(?:Q[a-z]*|S[si]{1,2})$/, PACKAGE_WORDS),
  yay: subCommand(/^-(?:Q[a-z]*|S[si]{1,2})$/, PACKAGE_WORDS),
  flatpak: subCommand(/^(?:list|search|info|remotes|history)$/, [
    "--user", "--system", "--app", "--runtime", "-d", "--show-details", /^--columns=[\w,]+$/,
  ]), // prettier-ignore
  apt: subCommand(/^(?:list|show|search|policy)$/, ["--installed", "--upgradable"]),
  "apt-cache": subCommand(/^(?:show|search|policy|depends)$/),
  dnf: subCommand(/^(?:list|info|search|repolist)$/, ["--installed"]),
  rpm: subCommand(/^-q[ailf]?$/),
  dpkg: subCommand(/^-[lsLS]$/),
  // No "show": it prints the environment variables units were started with.
  systemctl: subCommand(/^(?:status|is-active|is-enabled|list-units|list-unit-files)$/, [
    "--user", "--no-pager", "--all", "-l", /^--(?:type|state)=[\w,-]+$/,
  ]), // prettier-ignore
  "xdg-mime": subCommand(/^query$/),
  git: gitRule,
  dir: dirRule,
  brew: (args) => {
    const sub = args[0] ?? "";
    if (!/^(?:list|ls|info|search|deps|outdated|leaves)$/.test(sub)) return false;
    const allowedFlags = new Set([
      "--formula",
      "--formulae",
      "--cask",
      "--casks",
      "--versions",
      "--full-name",
      "--multiple",
      "--pinned",
      "--built-from-source",
      "--installed-on-request",
      "--installed-as-dependency",
      "--poured-from-bottle",
      "--json",
      "-1",
      "-l",
      "-r",
      "-t",
    ]);
    return args.slice(1).every((arg) => {
      if (isOption(arg)) return allowedFlags.has(arg) || /^--json=v\d+$/.test(arg);
      if (/[/\\:]|\.\./.test(arg) || /\.rb$/i.test(arg)) return false;
      return /^[A-Za-z0-9][A-Za-z0-9._@+-]*$/.test(arg);
    });
  },
};

/**
 * Explicit allowlist of binaries known not to load or execute project/cwd files when invoked
 * with `--version` or `--help`. Tools such as `yarn`, `mvn`, `gradle`, `npm`, `npx`, `pnpm`,
 * `bazel`, `nix`, `direnv`, `mise`, `asdf`, `composer`, `bundle`, `poetry`, `uv`, `pytest`,
 * and `xdg-user-dir` are strictly excluded.
 */
const SAFE_VERSION_HELP_PROGRAMS = new Set([
  "ls", "pwd", "whoami", "id", "uname", "hostname", "uptime", "date", "df", "du", "free", "nproc",
  "lscpu", "lsblk", "lsusb", "lspci", "which", "whereis", "type", "file", "stat", "wc", "head",
  "tail", "cat", "cut", "grep", "echo", "printf", "basename", "dirname", "realpath", "readlink",
  "md5sum", "sha256sum", "locate", "pgrep", "fc-list", "sensors", "sort", "uniq", "find", "ps",
  "nvidia-smi", "ffprobe", "mediainfo", "pacman", "paru", "yay", "flatpak", "apt", "apt-cache",
  "dnf", "rpm", "dpkg", "systemctl", "xdg-mime", "git", "brew",
  "kdenlive", "ffmpeg", "node", "python", "python3", "gcc", "g++", "clang", "clang++", "cc", "c++",
  "cmake", "make", "ninja", "go", "javac", "java", "ruby", "perl", "php", "lua",
  "bash", "sh", "zsh", "fish", "sox", "tesseract", "pdftoppm", "convert",
  "magick", "curl", "wget", "ssh", "scp", "rsync", "tar", "gzip", "unzip", "zip", "xz", "zstd",
  "7z", "jq", "rg", "fd", "bat", "fzf", "tmux", "screen", "vim", "nvim", "nano",
  "docker", "podman", "kubectl", "sqlite3", "psql", "mysql", "redis-cli", "gh",
  "llama-server",
  "llama-cli", "whisper-cli", "piper", "espeak-ng", "pactl", "wpctl", "xdotool", "ydotool",
  "wtype", "wl-copy", "xclip", "xsel", "grim", "scrot", "spectacle", "flameshot", "notify-send",
  "journalctl", "ip", "ss", "nmcli", "bluetoothctl", "sed", "awk", "gawk", "diff",
  "patch", "top", "htop",
]);

/** `isReadOnlyCommand` for one simple command, already split into words. */
export function isReadOnlyWords(words: string[]): boolean {
  const [name, ...args] = words;
  if (name === undefined) return false;
  // No listed command needs a web address, and several programs quietly fetch one.
  if (words.some((word) => word.includes("://"))) return false;
  const rule = Object.hasOwn(READ_ONLY_RULES, name)
    ? READ_ONLY_RULES[name]
    : Object.hasOwn(CASE_INSENSITIVE_READ_ONLY_RULES, name.toLowerCase())
      ? CASE_INSENSITIVE_READ_ONLY_RULES[name.toLowerCase()]
      : undefined;
  if (rule) return rule(args);
  // Asking an explicitly allowlisted program for its version or help text.
  return (
    SAFE_VERSION_HELP_PROGRAMS.has(name) &&
    args.length === 1 &&
    (args[0] === "--version" || args[0] === "--help")
  );
}

/**
 * True when every part of the command only reads or reports, by its words. Anything this
 * cannot recognise counts as "might change something", and the user is asked.
 *
 * Git is the exception words cannot settle: what `git status` runs depends on the
 * repository it is run in. Whoever lets a command run unasked on this answer uses
 * `isReadOnlyCommandIn`, which also reads that repository.
 *
 * `windows` is the system the command will run on (by default this one): a command for a
 * remote machine, reached over SSH, is read by POSIX rules whatever this PC runs.
 */
export function isReadOnlyCommand(
  command: string,
  windows: boolean = process.platform === "win32",
): boolean {
  const parsed = parseSimpleCommandLine(command.trim(), windows);
  return parsed !== null && parsed.commands.every(isReadOnlyWords);
}

/** The folder a git invocation works in: `cwd`, moved by each `-C` in front of the sub-command. */
function gitFolder(args: readonly string[], cwd: string): string {
  let folder = cwd;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i] ?? "";
    if (!arg.startsWith("-")) break;
    if (arg !== "-C") continue;
    const dir = args[i + 1] ?? "";
    i += 1;
    if (dir === "") continue;
    const expanded = dir === "~" || dir.startsWith("~/") ? `${homedir()}${dir.slice(1)}` : dir;
    // A network folder is kept as it is, so that it is never looked up.
    // `-C` changes folder: the system follows a link before `..`, so the path is not tidied.
    folder =
      isWindowsNetworkPath(expanded) || isAbsolute(expanded)
        ? expanded
        : `${folder.replace(/(?<![\\/])[\\/]+$/, "")}${sep}${expanded}`;
  }
  return folder;
}

/**
 * For a command that only reads by its words: why one of its git commands would still run
 * a program, in words (the repository's setting that names it), or null when none would.
 * `cwd` is where the command will run.
 */
export async function gitRunsProgramIn(command: string, cwd: string): Promise<string | null> {
  const parsed = parseSimpleCommandLine(command.trim());
  if (parsed === null) return null;
  for (const [name, ...args] of parsed.commands) {
    if (name !== "git") continue;
    const found = await gitRepositoryRunsPrograms(gitFolder(args, cwd));
    if (found !== null) return found;
  }
  return null;
}

/** What a git invocation (its words after `git`) run in `cwd` would run that its repository names, or null. */
export function gitRunsProgramFor(args: readonly string[], cwd: string): Promise<string | null> {
  return gitRepositoryRunsPrograms(gitFolder(args, cwd));
}

/**
 * True when every part of the command only reads or reports, run in `cwd`: as
 * `isReadOnlyCommand`, and no git command in it would run a program its repository names.
 */
export async function isReadOnlyCommandIn(command: string, cwd: string): Promise<boolean> {
  return isReadOnlyCommand(command) && (await gitRunsProgramIn(command, cwd)) === null;
}

/** Commands whose output is facts about this system, not text someone else may have written. */
const SYSTEM_FACTS = new Set([
  "pwd", "whoami", "id", "uname", "hostname", "uptime", "date", "df", "du", "free", "nproc", "lscpu",
  "lsblk", "lsusb", "lspci", "which", "whereis", "type", "command", "true", "sensors", "nvidia-smi",
  "xdg-mime", "xdg-user-dir", "fc-list",
]); // prettier-ignore

/**
 * A few forms of otherwise wordy commands that print only names, versions or a state.
 * Their other forms print text written by whoever made a package or a service
 * (descriptions, changelogs, unit files, other programs' command lines) and so do not count.
 */
function printsOnlySystemFacts(name: string, args: readonly string[]): boolean {
  if (SYSTEM_FACTS.has(name)) return true;
  if (
    SAFE_VERSION_HELP_PROGRAMS.has(name) &&
    args.length === 1 &&
    (args[0] === "--version" || args[0] === "--help")
  ) {
    return true;
  }
  const [first, ...rest] = args;
  const plainWords = rest.every((word) => /^[\w.+@:-]+$/.test(word) && !word.startsWith("-"));
  if (name === "pacman" || name === "paru" || name === "yay") {
    return first !== undefined && /^-Qq?$/.test(first) && plainWords;
  }
  if (name === "systemctl") {
    const words = args.filter((word) => word !== "--user");
    return (
      words[0] !== undefined &&
      /^(?:is-active|is-enabled|is-failed)$/.test(words[0]) &&
      words.slice(1).every((word) => /^[\w.@:-]+$/.test(word) && !word.startsWith("-"))
    );
  }
  return false;
}

/** Commands that move, copy and make files and folders, and say nothing when it worked. */
const SILENT_FILE_COMMANDS = new Set([
  "mv", "cp", "mkdir", "touch", "rmdir", "rm", "ln", "chmod",
  "move-item", "copy-item", "rename-item", "remove-item",
]); // prettier-ignore

/**
 * True when a command of this kind worked and printed nothing at all, so that she read no text of
 * anybody's: only that it worked. `printed` is all of its output.
 */
export function toldNothingFromOutside(command: string, exitCode: number | null, printed: string): boolean {
  if (exitCode !== 0 || printed.trim() !== "") return false;
  const parsed = parseSimpleCommandLine(command.trim());
  return parsed !== null && parsed.commands.length > 0 && parsed.commands.every(
    ([name, ...args]) => name !== undefined && (SILENT_FILE_COMMANDS.has(name.toLowerCase()) || printsOnlySystemFacts(name, args)),
  );
}

/**
 * True when a command's output may contain text written by someone else: file contents,
 * file names, media tags, anything a download or a web page could have put there.
 * Unknown commands count as true.
 */
export function mayPrintOutsideText(command: string): boolean {
  const parsed = parseSimpleCommandLine(command.trim());
  if (!parsed) return true;
  return !parsed.commands.every(
    ([name, ...args]) => name !== undefined && printsOnlySystemFacts(name, args),
  );
}

import { readdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, isAbsolute, posix, resolve, sep, win32 } from "node:path";
import {
  GitAreaCheck,
  gitHooksIn,
  gitRepositoryRunsPrograms,
  isGitControlPath,
  isSensitiveGitSetting,
} from "../gitRepoSafety.ts";
import { decodeFileUriInput, isInside } from "../pathHelpers.ts";
import { leadsToAnotherMachineSync, realpathOnce } from "../pathIdentity.ts";
import type { PolicyContext } from "../permissions.ts";
import { hasShellExpansion } from "../shellSnapshotTargets.ts";
import { scanShell, type ShellWord } from "../shellWords.ts";
import {
  canonical,
  expandHome,
  expandWindowsEnvPathPrefix,
  isBroadPath,
  isHiddenHomePath,
  isPrivatePath,
} from "./pathRiskRules.ts";
import {
  decodeAnsiCQuoting,
  isWindowsNetworkPath,
  NON_EXEC_DATA_CMDS,
  SHELL_INTERPRETER_CMDS,
  WRAPPER_SPECS,
  type ShellToken,
} from "./shared.ts";
import {
  extractShellInterpreterScript,
  extractUnwrappedTokenLists,
  normalizeShellForPreview,
  parseShellTokens,
  parseWrapperInvocation,
  renderNormalizedTokens,
  ScriptBudget,
  splitRawShellSegments,
  unwrappedPipelines,
  unwrapShellTokens,
} from "./shellUnwrap.ts";

/** Her own command-line program, by the name it is installed under. */
const OWN_CLI_NAME = /^astra(?:\.(?:cmd|exe|ps1))?$/i;
/** The entry file of that program, wherever a copy of it is. */
const OWN_CLI_ENTRY_NAME = /(?:^|[\\/])cli[\\/]index\.[cm]?[jt]s$/i;
/** This install: her code is under it. */
const OWN_INSTALL_ROOT =
  basename(import.meta.dirname) === "riskRules"
    ? resolve(import.meta.dirname, "..", "..", "..")
    : resolve(import.meta.dirname, "..", "..");

/**
 * What `runsOwnCli` found: her program itself, only a path into her code, or a program whose
 * name is only known as the command runs (so it may be hers).
 */
export type OwnCodeHit = "program" | "code" | "unknown";

/** Shell words that run text as commands, or change which program a name runs. */
const RUNS_TEXT_AS_CODE = new Set([
  "eval", "source", ".", "trap", "alias", "hash", "enable", "mapfile", "readarray", "compgen",
  "complete", "bind", "fc",
]); // prettier-ignore
/** Commands that set variables from their arguments (`export PATH=...`). */
const SETS_VARIABLES = new Set(["export", "declare", "typeset", "local", "readonly", "env", "set"]);
const PATH_VARIABLE = /^PATH\+?=/s;
const CDPATH_VARIABLE = /^CDPATH\+?=/s;
/** Variables whose value runs code by itself or decides what a program loads. */
const CODE_VARIABLE =
  /^(?:BASH_ENV|ENV|PS[0-4]|PROMPT_COMMAND|SHELLOPTS|BASHOPTS|EXECIGNORE|PATHEXT|LD_PRELOAD|LD_AUDIT|LD_LIBRARY_PATH|BASH_FUNC_[^=]*)\+?=/s;
const ENV_ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/s;
/** A word the shell or a wrapper could only work out as it runs, judged by its text alone. */
const LOOKS_DYNAMIC = /[$`*?[{%]|^~[^/\\]/;

/**
 * The commands a line runs, whatever wraps them, with what is known about each: the program
 * word of every simple command (also inside substitutions, `bash -c` scripts, and behind
 * `sudo`, `env`, `xargs`, `find -exec` and the like), and the folders they may run from.
 */
interface LineAnalysis {
  commandWords: ShellWord[];
  otherWords: ShellWord[];
  cwds: Set<string>;
  cwdUnknown: boolean;
  pathChanged: boolean;
  unknown: boolean;
  /** Every script the line runs: the line itself, and those it hands a shell (`cmd /c "..."`). */
  scripts: string[];
  /** On Windows, the lines cmd.exe reads: the line itself, and each one handed to `cmd /c`. */
  cmdScripts: string[];
}

/**
 * `word` taken from the folder `base` the way the system will take it: put after `base` as
 * written, so that `link/..` goes where the link leads, not where the text suggests.
 */
function asWritten(base: string, word: string): string {
  if (paths().isAbsolute(word) || isWindowsNetworkPath(word)) return word;
  return `${base.replace(/(?<![\\/])[\\/]+$/, "")}${paths().sep}${word}`;
}

/** Path rules of the system the command runs on (Windows paths on Windows). */
function paths(): typeof posix {
  return process.platform === "win32" ? win32 : posix;
}

function analyseLine(command: string, workspace: string): LineAnalysis {
  const windows = process.platform === "win32";
  const result: LineAnalysis = {
    commandWords: [],
    otherWords: [],
    cwds: new Set([paths().resolve(workspace)]),
    cwdUnknown: false,
    pathChanged: false,
    unknown: false,
    scripts: [],
    cmdScripts: [command],
  };
  const noteVariable = (text: string): void => {
    if (PATH_VARIABLE.test(text)) result.pathChanged = true;
    else if (CDPATH_VARIABLE.test(text)) result.cwdUnknown = true;
    else if (CODE_VARIABLE.test(text)) result.unknown = true;
  };
  const moveTo = (args: readonly ShellWord[]): void => {
    let physical = false;
    let target: ShellWord | undefined;
    for (const [index, arg] of args.entries()) {
      if (arg.text === "--") {
        target = args[index + 1];
        break;
      }
      if (arg.text !== "-" && /^-[LPe@]+$/.test(arg.text)) {
        if (arg.text.includes("P")) physical = true;
        continue;
      }
      target = arg;
      break;
    }
    if (target === undefined) {
      result.cwds.add(homedir());
      return;
    }
    const text = target.text;
    if (target.dynamic || text === "-" || (text.startsWith("~") && !/^~(?:[\\/]|$)/.test(text))) {
      result.cwdUnknown = true;
      return;
    }
    const expanded = expandHome(text, homedir());
    // A folder on another machine is never looked up, so what runs there is not known.
    if (isWindowsNetworkPath(expanded)) {
      result.cwdUnknown = true;
      return;
    }
    for (const cwd of [...result.cwds]) {
      result.cwds.add(physical ? asWritten(cwd, expanded) : paths().resolve(cwd, expanded));
    }
    const cdpath = process.env["CDPATH"];
    if (cdpath && !paths().isAbsolute(expanded) && !/^\.\.?(?:[\\/]|$)/.test(expanded)) {
      for (const base of cdpath.split(windows ? ";" : ":")) {
        if (base) result.cwds.add(paths().resolve(base, expanded));
      }
    }
    if (result.cwds.size > 32) result.cwdUnknown = true;
  };
  /** A shell started without a script to run reads one from its input (or a file). */
  const shellReadsHiddenCode = (list: readonly ShellWord[]): boolean => {
    const args = list.slice(1);
    let i = 0;
    for (; i < args.length; i += 1) {
      const text = args[i]?.text ?? "";
      if (text === "--") {
        i += 1;
        break;
      }
      if (/^[-+][oO]$/.test(text) || text === "--rcfile" || text === "--init-file") {
        i += 1;
        continue;
      }
      if (/^-[A-Za-z]*s/.test(text)) return true;
      if (!/^[-+]/.test(text)) break;
    }
    const script = args[i];
    if (script === undefined) {
      return !args.some((arg) => arg.text === "--version" || arg.text === "--help");
    }
    return script.dynamic;
  };

  const pending = [command];
  for (let n = 0; n < pending.length; n += 1) {
    if (n >= 16) {
      result.unknown = true;
      break;
    }
    const scan = scanShell(pending[n] ?? "", windows);
    if (scan.unmodelled) result.unknown = true;
    result.otherWords.push(...scan.words);
    for (const simple of scan.commands) {
      for (const assignment of simple.assignments) noteVariable(assignment.text);
      if (simple.words.length === 0) continue;
      const known = new Map<ShellToken, ShellWord>();
      let list: ShellToken[] = simple.words.map((word) => {
        const token = { value: word.text, wasQuoted: false };
        known.set(token, word);
        return token;
      });
      const wordOf = (token: ShellToken): ShellWord =>
        known.get(token) ?? { text: token.value, dynamic: LOOKS_DYNAMIC.test(token.value) };
      // Each wrapper in turn (`sudo env nice ./x`), down to the program it runs.
      const queue: ShellToken[][] = [list];
      for (let step = 0; step < queue.length && step < 32; step += 1) {
        list = queue[step] ?? [];
        const first = list[0];
        if (!first) continue;
        const word = wordOf(first);
        const args = list.slice(1).map(wordOf);
        result.commandWords.push(word);
        if (word.dynamic) {
          result.unknown = true;
          continue;
        }
        const name = word.text
          .replace(/^.*[\\/]/, "")
          .toLowerCase()
          .replace(/\.exe$/, "");
        if (RUNS_TEXT_AS_CODE.has(name)) result.unknown = true;
        if (SETS_VARIABLES.has(name)) for (const arg of args) noteVariable(arg.text);
        if (name === "cd" || name === "pushd") moveTo(args);
        if (name === "popd") result.cwdUnknown = true;
        // On Windows `cmd /c ...` (also /k, /r, after /d /s /q /v:on and the like) runs the
        // rest of its words as a line of its own.
        if (windows && name === "cmd") {
          const at = args.findIndex((arg) => /^\/[ckr]$/i.test(arg.text));
          if (at !== -1) {
            const rest = args.slice(at + 1);
            if (rest.some((arg) => arg.dynamic)) result.unknown = true;
            const script = rest.map((arg) => arg.text).join(" ");
            pending.push(script);
            result.cmdScripts.push(script);
          } else if (!args.some((arg) => /^\/\?$/.test(arg.text))) {
            // A cmd.exe started without a line to run reads one from its input.
            result.unknown = true;
          }
          continue;
        }
        if (SHELL_INTERPRETER_CMDS.has(name)) {
          const script = extractShellInterpreterScript(name, list);
          if (script !== null) {
            const scriptToken = list.find((token) => token.value === script);
            if (scriptToken && wordOf(scriptToken).dynamic) result.unknown = true;
            pending.push(script);
          } else if (shellReadsHiddenCode([word, ...args])) {
            result.unknown = true;
          }
          continue;
        }
        if (name === "find") {
          for (let i = 1; i < list.length; i += 1) {
            if (!/^-(?:exec|execdir|ok|okdir)$/i.test(list[i]?.value ?? "")) continue;
            let end = i + 1;
            while (end < list.length && list[end]?.value !== ";" && list[end]?.value !== "+") {
              end += 1;
            }
            queue.push(list.slice(i + 1, end));
            i = end;
          }
          continue;
        }
        const spec = WRAPPER_SPECS.get(name);
        if (!spec) continue;
        const parsed = parseWrapperInvocation(spec, list);
        if (parsed.kind === "env_split") {
          queue.push([
            { value: "env", wasQuoted: false },
            ...parseShellTokens(parsed.splitStr),
            ...parsed.trailing,
          ]);
        } else if (parsed.kind === "script" || parsed.kind === "script_and_tokens") {
          pending.push(parsed.scriptStr);
        } else if (parsed.kind === "tokens") {
          if (parsed.stoppedEarly) {
            // The program could not be made out: any word worked out as it runs may be it.
            if (args.some((arg) => arg.dynamic && !ENV_ASSIGNMENT.test(arg.text))) {
              result.unknown = true;
            }
            for (const token of list.slice(1)) {
              const subVerb = token.value.replace(/^.*[\\/]/, "").toLowerCase();
              if (WRAPPER_SPECS.has(subVerb) || SHELL_INTERPRETER_CMDS.has(subVerb)) {
                queue.push(list.slice(list.indexOf(token)));
                break;
              }
            }
          } else if (parsed.remaining.length > 0) {
            for (const token of list.slice(1, list.length - parsed.remaining.length)) {
              if (name === "env" || name === "sudo") noteVariable(token.value);
            }
            queue.push(parsed.remaining);
          }
        }
      }
    }
  }
  result.scripts = pending;
  return result;
}

/** Her command-line program's files, by device and inode: a hard link to one is one too. */
async function launcherIdentities(
  dirs: readonly string[],
  namesIn: (dir: string) => Promise<readonly string[]>,
): Promise<Set<string>> {
  const ids = new Set<string>();
  const add = async (file: string): Promise<void> => {
    const info = await stat(file).catch(() => null);
    if (info?.isFile() && info.ino !== 0) ids.add(`${info.dev}:${info.ino}`);
  };
  await add(paths().join(OWN_INSTALL_ROOT, "src", "cli", "index.ts"));
  for (const dir of dirs) {
    if (!paths().isAbsolute(dir) || leadsToAnotherMachineSync(dir)) continue;
    for (const name of await namesIn(dir)) {
      const file = paths().join(dir, name);
      if (OWN_CLI_NAME.test(name) && !leadsToAnotherMachineSync(file)) await add(file);
    }
  }
  return ids;
}

/**
 * "program" when some program the line runs is really her command-line program: its real
 * path (links followed, bare names looked up on the search path the way the shell does,
 * relative paths from every folder a `cd` in the line may have moved to) is named `astra`,
 * is her CLI's entry file or the same file as one of her launchers, or (for a program
 * word) lies in her install outside its node_modules. "unknown" when some program word can
 * only be known as the line runs. Network paths are never looked up.
 */
async function ownCliByWhereItRuns(
  command: string,
  workspace: string,
): Promise<"program" | "unknown" | null> {
  const windows = process.platform === "win32";
  const line = analyseLine(command, workspace);
  const fold = (name: string): string =>
    windows || process.platform === "darwin" ? name.toLowerCase() : name;
  const searchPath = (process.env["PATH"] ?? "").split(windows ? ";" : ":");
  if (windows) searchPath.unshift(".");
  const extensions = windows
    ? (process.env["PATHEXT"] ?? ".COM;.EXE;.BAT;.CMD").split(";").filter(Boolean)
    : [];
  // Each folder is listed once for the whole line: for her launchers and for each program.
  const rawListings = new Map<string, Promise<readonly string[]>>();
  const namesIn = (dir: string): Promise<readonly string[]> => {
    let found = rawListings.get(dir);
    if (!found) {
      found = readdir(dir).catch(() => [] as string[]);
      rawListings.set(dir, found);
    }
    return found;
  };
  const launchers = await launcherIdentities(searchPath, namesIn);
  const listings = new Map<string, Promise<Set<string>>>();
  const listing = (dir: string): Promise<Set<string>> => {
    let found = listings.get(dir);
    if (!found) {
      found = namesIn(dir).then((names) => new Set(names.map(fold)));
      listings.set(dir, found);
    }
    return found;
  };
  const ownInstallModules = paths().join(OWN_INSTALL_ROOT, "node_modules");

  /**
   * True when `candidate` is hers; "unknown" when it is on another machine (or a link leads
   * there), which is never looked up: then only its name is known.
   */
  const isHers = async (candidate: string, programWord: boolean): Promise<boolean | "unknown"> => {
    const name = (path: string): string => path.replace(/^.*[\\/]/, "");
    if (leadsToAnotherMachineSync(candidate)) {
      const hers =
        OWN_CLI_NAME.test(name(candidate)) || OWN_CLI_NAME.test(name(await canonical(candidate)));
      return hers ? true : "unknown";
    }
    const real = await realpathOnce(candidate).catch(() => candidate);
    if (OWN_CLI_NAME.test(name(real)) || OWN_CLI_ENTRY_NAME.test(real)) return true;
    if (programWord && isInside(real, OWN_INSTALL_ROOT) && !isInside(real, ownInstallModules)) {
      return true;
    }
    if (launchers.size === 0) return false;
    const info = await stat(real).catch(() => null);
    return info !== null && info.ino !== 0 && launchers.has(`${info.dev}:${info.ino}`);
  };
  /** Where a word naming a file may be, and whether some of it cannot be known. */
  const placesOf = (text: string): { places: string[]; unknown: boolean } => {
    const expanded = expandHome(text, homedir());
    if (paths().isAbsolute(expanded) || isWindowsNetworkPath(expanded)) {
      return { places: [expanded], unknown: isWindowsNetworkPath(expanded) };
    }
    return {
      places: [...line.cwds].map((cwd) => asWritten(cwd, expanded)),
      unknown: line.cwdUnknown,
    };
  };
  /** Where the shell may find a bare program name on the search path. */
  const onSearchPath = async (name: string): Promise<{ places: string[]; unknown: boolean }> => {
    if (line.pathChanged) return { places: [], unknown: true };
    const names = [name, ...extensions.map((ext) => `${name}${ext}`)];
    const places: string[] = [];
    let unreadable = false;
    for (const entry of searchPath) {
      const dirs =
        entry !== "" && paths().isAbsolute(entry)
          ? [entry]
          : line.cwdUnknown
            ? []
            : [...line.cwds].map((cwd) => paths().resolve(cwd, entry || "."));
      if (dirs.length === 0) unreadable = true;
      for (const dir of dirs) {
        if (leadsToAnotherMachineSync(dir)) {
          unreadable = true;
          continue;
        }
        const present = await listing(dir);
        for (const candidate of names) {
          if (present.has(fold(candidate))) places.push(paths().join(dir, candidate));
        }
      }
    }
    return { places, unknown: unreadable && places.length === 0 };
  };
  const pathLike = (text: string): boolean => (windows ? /[\\/]/.test(text) : text.includes("/"));

  let unknown = line.unknown;
  for (const word of line.commandWords) {
    if (word.dynamic) {
      unknown = true;
      continue;
    }
    if (word.text === "") continue;
    const where = pathLike(word.text) ? placesOf(word.text) : await onSearchPath(word.text);
    for (const place of where.places) {
      const hit = await isHers(place, true);
      if (hit === true) return "program";
      // A program on another machine is not looked at: it may be hers.
      if (hit === "unknown") unknown = true;
    }
    if (where.unknown) unknown = true;
  }
  for (const word of line.otherWords) {
    const text = word.text;
    if (word.dynamic || text === "" || text.startsWith("-") || text.includes("=")) continue;
    if (pathLike(text)) {
      for (const place of placesOf(text).places) {
        if ((await isHers(place, false)) === true) return "program";
      }
    } else if (/^[\w.+-]{1,128}$/.test(text)) {
      for (const place of (await onSearchPath(text)).places) {
        if ((await isHers(place, false)) === true) return "program";
      }
    }
  }
  return unknown ? "unknown" : null;
}

/**
 * Whether a command runs her own command-line program or her own code. "program": `astra` by
 * name or path, however it is quoted or wrapped (`script -c`, `env -u`, `bash -c`, `npx`,
 * `$'...'`), a `cli/index` entry file wherever it is or whatever links to it, or any program
 * whose real path is hers (a link or second name for her launcher, found by path, on the
 * search path or after a `cd`; see `ownCliByWhereItRuns`). "code": a file of this install
 * named in the command, by whatever program. "unknown": a program word the shell only works
 * out as it runs (a variable, a substitution, a wildcard, braces, `eval`, `source`, a shell
 * reading its script from input, a changed `PATH`), which may be hers. It fails closed:
 * another program's `cli/index.ts` is taken for hers. She does not work her own controls,
 * so such a command is put to the user and never let through on an earlier yes. A file of
 * hers named only inside a script she wrote is not seen here; that command is still asked
 * about, as every command that is not read-only is.
 */
export async function runsOwnCli(command: string, workspace: string): Promise<OwnCodeHit | null> {
  const words = new Set<string>();
  // As the shell reads it: quotes and backslashes join the pieces of a word (`a"st"ra`, `as\tra`).
  const texts = [command, decodeAnsiCQuoting(command)].flatMap((text) => [
    text,
    text.replace(/["'`]/g, ""),
    text.replace(/["'`\\]/g, ""),
  ]);
  for (const text of texts) {
    for (const word of text.split(/[\s;|&<>()=,]+/)) if (word) words.add(word);
  }
  for (const tokens of extractUnwrappedTokenLists(command)) {
    for (const t of tokens) if (t.value) words.add(t.value);
  }
  const base = (word: string): string => word.replace(/^.*[\\/]/, "");
  if ([...words].some((w) => OWN_CLI_NAME.test(base(w)) || OWN_CLI_ENTRY_NAME.test(w))) {
    return "program";
  }
  let code = false;
  // Her code named by its full path anywhere in the command, spaces in the path included
  // (`node -e "import('/path/to/her/src/core/...')"`).
  if (texts.some((text) => text.includes(`${OWN_INSTALL_ROOT}${sep}`))) code = true;
  for (const word of words) {
    if (!/[\\/]/.test(word)) continue;
    const where = asWritten(workspace, expandHome(word, homedir()));
    const real = leadsToAnotherMachineSync(where)
      ? await canonical(where)
      : await realpathOnce(where).catch(() => where);
    if (OWN_CLI_ENTRY_NAME.test(real)) return "program";
    if (isInside(real, OWN_INSTALL_ROOT) || isInside(where, OWN_INSTALL_ROOT)) code = true;
  }
  const where = await ownCliByWhereItRuns(command, workspace);
  if (where === "program") return "program";
  return code ? "code" : where;
}

/** cmd.exe's own commands: it runs them itself and never looks one up as a file. */
const CMD_OWN_COMMANDS = new Set([
  "assoc", "break", "call", "cd", "chdir", "cls", "color", "copy", "date", "del", "dir", "echo",
  "endlocal", "erase", "exit", "for", "ftype", "goto", "if", "md", "mkdir", "mklink", "move",
  "path", "pause", "popd", "prompt", "pushd", "rd", "rem", "ren", "rename", "rmdir", "set",
  "setlocal", "shift", "start", "time", "title", "type", "ver", "verify", "vol",
]); // prettier-ignore

/** cmd.exe's own commands that run a program named further on in the line. */
const CMD_LAUNCHERS = new Set(["call", "start", "if", "for"]);

/**
 * On Windows, the first of cmd.exe's `call`, `start`, `if` and `for` the line uses: each runs
 * a program named further on, past switches, a window title, a condition or a loop, which is
 * not followed here, so what runs is not known. Null when there is none, and elsewhere.
 */
export function cmdLauncherIn(command: string, context: PolicyContext): string | null {
  if (process.platform !== "win32") return null;
  for (const script of analyseLine(command, context.workspace).scripts) {
    for (const first of firstWordsOfCmdParts(script)) {
      if (CMD_LAUNCHERS.has(first)) return first;
    }
  }
  return null;
}

/**
 * On Windows, true when cmd.exe runs the line, or a line it hands `cmd /c`, as more than one
 * command: an `&`, `&&`, `|` or `||` outside double quotes and not made ordinary by `^`, or a
 * line break anywhere. A line that looks like one command to a POSIX reading can be several
 * here (`type 'notes.txt & echo pwned'`), so a yes to it is not remembered. False elsewhere.
 */
export function cmdRunsSeveralCommands(command: string, context: PolicyContext): boolean {
  if (process.platform !== "win32") return false;
  return analyseLine(command, context.workspace).cmdScripts.some(splitByCmd);
}

/** Whether cmd.exe splits `script` into more than one command (see `cmdRunsSeveralCommands`). */
function splitByCmd(script: string): boolean {
  let quoted = false;
  for (let i = 0; i < script.length; i += 1) {
    const char = script[i] ?? "";
    // A line break ends a command, inside double quotes too.
    if (char === "\n" || char === "\r") return true;
    if (char === '"') {
      quoted = !quoted;
    } else if (!quoted && char === "^") {
      // `^` makes the next character ordinary; before a line break it joins two lines.
      const next = script[i + 1] ?? "";
      if (next === "\n" || next === "\r") return true;
      i += 1;
    } else if (!quoted && (char === "&" || char === "|")) {
      return true;
    }
  }
  return false;
}

/**
 * The first word of each part of a line as cmd.exe splits it (at `&`, `|`, `(` and `)` outside
 * double quotes, and after `do` and `else`), lower case, without the `@` that hides a command
 * from the echo: the words cmd.exe takes for commands. A POSIX reading takes `if` and `for`
 * for its own keywords and drops them.
 */
function firstWordsOfCmdParts(script: string): string[] {
  const firsts: string[] = [];
  let quoted = false;
  let atStart = true;
  let token = "";
  const flush = (): void => {
    if (token === "") return;
    const word = token.replace(/^@+/, "").replace(/"/g, "").toLowerCase();
    if (atStart) firsts.push(word);
    atStart = word === "do" || word === "else";
    token = "";
  };
  for (const char of script) {
    if (char === '"') quoted = !quoted;
    if (!quoted && "&|()".includes(char)) {
      flush();
      atStart = true;
    } else if (!quoted && /\s/.test(char)) {
      flush();
    } else {
      token += char;
    }
  }
  flush();
  return firsts;
}

/**
 * On Windows, a program the command names by a bare name (no folder) that has a namesake in
 * the folder the command runs in, with or without a PATHEXT extension: cmd.exe would run
 * that file in place of the system's program. Its name and the file, or null. cmd.exe's own
 * commands are never looked up and do not count; when the folder cannot be known, or is on
 * another machine, any bare program name counts (it cannot be told). Always null elsewhere.
 */
export async function programInItsFolder(
  command: string,
  context: PolicyContext,
): Promise<string | null> {
  if (process.platform !== "win32") return null;
  const line = analyseLine(command, context.workspace);
  const bare = line.commandWords.filter(
    (word) =>
      !word.dynamic &&
      word.text !== "" &&
      !/[\\/]/.test(word.text) &&
      !/^[A-Za-z]:/.test(word.text) &&
      !CMD_OWN_COMMANDS.has(word.text.toLowerCase()),
  );
  const first = bare[0];
  if (first === undefined) return null;
  if (line.cwdUnknown) return `"${first.text}"`;
  const extensions = (process.env["PATHEXT"] ?? ".COM;.EXE;.BAT;.CMD")
    .split(";")
    .map((ext) => ext.trim().toLowerCase())
    .filter(Boolean);
  for (const cwd of line.cwds) {
    if (leadsToAnotherMachineSync(cwd)) return `"${first.text}"`;
    const names = new Set(
      (await readdir(cwd).catch(() => [] as string[])).map((name) => name.toLowerCase()),
    );
    for (const word of bare) {
      const name = word.text.toLowerCase();
      for (const candidate of [name, ...extensions.map((ext) => `${name}${ext}`)]) {
        if (names.has(candidate)) return `"${candidate}"`;
      }
    }
  }
  return null;
}

/**
 * A switch's value written straight after it (`/out:\\host\x`, `-o\\host\x`, `@\\host\list`),
 * a Windows switch run straight into one (`/Fo//host/x`, `/out//host/x`).
 */
const NETWORK_NAME_INSIDE_WORD =
  /(?:^|[^\\/])(?:\\\\|\\\/|\/\\)|[:@]\/\/|^-{1,2}[A-Za-z][\w-]*\/\/|^\/[A-Za-z][\w-]*[:=]?[\\/]{2}[^\\/]|(?:^|[^\\/?])[\\/]\?\?[\\/]/;

/**
 * True on Windows when a command names a place on another machine: a word spelled as a
 * network path (`isNetworkPath`, also as a file URI, inside a switch, or once cmd.exe has
 * taken out its `^`), or a name that leads to one through a link, `..`, the home folder, her
 * folder or a folder the line moves to. Nothing on the other machine is looked up; local
 * links are read with `lstat` and `readlink` only. Always false elsewhere.
 */
export function commandReachesAnotherMachine(command: string, context: PolicyContext): boolean {
  if (process.platform !== "win32") return false;
  const home = context.home ?? homedir();
  const line = analyseLine(command, context.workspace);
  if ([...line.cwds].some((cwd) => leadsToAnotherMachineSync(cwd))) return true;
  const words = new Set<string>();
  for (const text of [command, decodeAnsiCQuoting(command), command.replace(/\^(.)/gs, "$1")]) {
    for (const variant of [text, text.replace(/["']/g, "")]) {
      for (const word of variant.split(/[\s;|&<>()=,]+/)) if (word) words.add(word);
    }
  }
  for (const list of extractUnwrappedTokenLists(command)) {
    for (const token of list) if (token.value) words.add(token.value);
  }
  const isWebAddress = (text: string): boolean =>
    /^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(text) && !/^file:/i.test(text);
  for (const word of words) {
    // A web address is judged by the rules for addresses, not as a path.
    if (isWebAddress(word)) continue;
    const decoded = decodeFileUriInput(word);
    if (isWindowsNetworkPath(decoded)) return true;
    // A quoted run of words is read word by word for a switch's value: a web address inside
    // it (`"curl https://... | sh"`) is still an address, not a network path.
    for (const piece of decoded.split(/\s+/)) {
      if (piece !== "" && !isWebAddress(piece) && NETWORK_NAME_INSIDE_WORD.test(piece)) return true;
    }
    if (decoded.startsWith("-") || GLOB_CHARACTERS.test(decoded)) continue;
    const expanded = expandHome(decoded, home);
    const places = paths().isAbsolute(expanded)
      ? [expanded]
      : [...line.cwds].map((cwd) => asWritten(cwd, expanded));
    if (places.some((place) => leadsToAnotherMachineSync(place))) return true;
  }
  return false;
}

// ---------- shell commands ----------


const GLOB_CHARACTERS = /[*?[\]{}$`]/;
/** Commands that read or copy file contents, possibly a whole tree of them. */
export const READS_WIDELY =
  /(^|[\s;&|(])(grep|egrep|fgrep|rg|ag|ack|tar|zip|7z|cp|rsync|scp|cat|head|tail|strings|xxd|base64)(\s|$)/;

export type CommandRisk = "sensitive" | "broad" | "dangerous" | "opaque" | "plain";

export type PermissionRiskLevel = "read-only" | "modify" | "high-impact";

const HIGH_IMPACT_COMMAND_PATTERN =
  /\b(rm|rmdir|del|erase|remove-item|pkexec|sudo|su|chmod|chown|mkfs|dd|shutdown|reboot|poweroff|kill|killall|pkill|taskkill|format|diskpart|reg\s+delete|pacman\s+-R|apt\s+(?:remove|purge))\b/i;
const SHELL_HIGH_IMPACT_PATTERN =
  /(?:^|[;&|\n]\s*)(?:rm|rmdir|del|erase|remove-item|pkexec|sudo|su|chmod|chown|mkfs|dd|shutdown|reboot|poweroff|kill|killall|pkill|taskkill|format|diskpart|reg\s+delete|pacman\s+-R|apt\s+(?:remove|purge))\b|\b(?:nc|ncat|netcat)\b[^\n;|&]*\s(?:-[a-zA-Z]*[ec]|--(?:exec|sh-exec|lua-exec)\b)|\bsocat\b[^\n;|&]*\b(?:EXEC|SYSTEM):|\/dev\/(?:tcp|udp)\/|\b(?:curl|wget|fetch|aria2c|axel|iwr|irm|invoke-webrequest|invoke-restmethod)\b[^\n;|&]*\|[^\n]*\b(?:sh|bash|dash|ash|zsh|ksh|mksh|fish|pwsh|powershell|python[23]?|perl|ruby|node|iex|invoke-expression)\b|\bsecurity\s+(?:find-(?:generic|internet)-password|dump-keychain|export|unlock-keychain|show-keychain-info)\b|\bsecret-tool\s+(?:lookup|search)\b|\bkwallet(?:cli|-query)\b|\bcmdkey\b|\b(?:DROP\s+(?:TABLE|DATABASE|SCHEMA|INDEX)|TRUNCATE\s+TABLE|DELETE\s+FROM)\b/i;
const GIT_GLOBAL_OPTS =
  "(?:\\s+(?:-[Cc](?:\\s+\\S+|\\S+)|--(?:git-dir|work-tree|namespace|super-prefix|exec-path|config-env)(?:=\\S+|\\s+\\S+)|--(?:no-pager|paginate|bare|no-replace-objects|literal-pathspecs|glob-pathspecs|noglob-pathspecs|icase-pathspecs|no-optional-locks|no-lazy-fetch)|-[pP]))*";
export const GIT_DESTRUCTIVE_SOURCE = `\\bgit${GIT_GLOBAL_OPTS}\\s+(?:push\\b[^\\n;|&]*(?:--force(?:-with-lease)?|\\s-f(?:\\s|$))|reset\\s+--hard\\b|clean\\b[^\\n;|&]*-[a-zA-Z]*f)`;
const GIT_DESTRUCTIVE_RE = new RegExp(GIT_DESTRUCTIVE_SOURCE, "i");
export const GIT_BLAST_RE = new RegExp(
  `\\bgit${GIT_GLOBAL_OPTS}\\s+(?:push\\b[^\\n]*(?:--force(?:-with-lease)?|\\s-f\\b)|reset\\s+--hard|clean\\b)`,
  "i",
);
const FIND_DESTRUCTIVE_RE =
  /(?:^|[\s;&|(])find\b[^\n;|&]*(?:\s-delete\b|\s-(?:exec|execdir|ok|okdir)\s+(?:[^\s;|&]*\/)?(?:rm|rmdir|mv|shred|truncate|dd)\b)/i;

/** Classifies a permission approval prompt into Read-Only, Modify, or High-Impact. */
export function classifyApprovalRisk(input: {
  toolName?: string;
  changesSomething: boolean;
  sensitive: boolean;
  commandRisk?: CommandRisk;
  title?: string;
  detail?: string;
}): PermissionRiskLevel {
  const isShellTool = input.toolName === "run_command" || input.toolName === "start_mission";
  const detailHighImpact = isShellTool
    ? normalizeShellForPreview(input.detail ?? "").some(
        (v) =>
          SHELL_HIGH_IMPACT_PATTERN.test(v) ||
          FIND_DESTRUCTIVE_RE.test(v) ||
          GIT_DESTRUCTIVE_RE.test(v),
      )
    : HIGH_IMPACT_COMMAND_PATTERN.test(input.detail ?? "");
  if (
    input.sensitive ||
    input.commandRisk === "sensitive" ||
    input.commandRisk === "broad" ||
    input.commandRisk === "dangerous" ||
    input.commandRisk === "opaque" ||
    input.toolName === "tidy_storage" ||
    input.toolName === "plan_mission" ||
    (input.toolName === "remote" && input.changesSomething) ||
    detailHighImpact
  ) {
    return "high-impact";
  }
  if (!input.changesSomething) {
    return "read-only";
  }
  return "modify";
}

/**
 * Sorts a shell command by what can be told from its text alone.
 *
 * - "sensitive": names a private place, or prints the environment.
 * - "broad": reads across the home folder or a system folder.
 * - "opaque": builds names at run time (wildcards, variables, substitution), so the
 *   text does not say what it will touch.
 * - "plain": every path in it is spelled out and none is private.
 */
export function isEnvironmentDumpTokens(tokens: readonly ShellToken[]): boolean {
  if (tokens.length === 0) return false;
  const verb = (tokens[0]?.value ?? "").replace(/^.*[/\\]/, "").toLowerCase();
  if (verb === "printenv") return true;
  if (verb === "env") {
    return !tokens
      .slice(1)
      .some((t) => t.value !== "" && !t.value.startsWith("-") && !/^[A-Za-z_][A-Za-z0-9_]*=/.test(t.value));
  }
  if (verb === "set") return tokens.length === 1;
  if (verb === "export") return tokens[1]?.value === "-p";
  if (verb === "declare") return /^-[a-zA-Z]*[px]/.test(tokens[1]?.value ?? "");
  return false;
}

const KEYCHAIN_SECURITY_SUBCOMMANDS = new Set([
  "find-generic-password",
  "find-internet-password",
  "dump-keychain",
  "export",
  "unlock-keychain",
  "show-keychain-info",
  "set-keychain-password",
  "delete-keychain",
]);

const PS_SECRET_DRIVE_RE =
  /^(?:-[A-Za-z][A-Za-z0-9_-]*:)?(?:(?:[\w][\w.-]*[\\/])?(?:env|cert|hkcu|hklm|hkcr|hku|hkcc|registry|certificate|environment|variable|alias|function|wsman)::?|[\w][\w.-]*(?:[\\/][\w][\w.-]*)?::)/i;

function hasPsSecretDrive(rawToken: string): boolean {
  const trimmed = rawToken.trim();
  if (PS_SECRET_DRIVE_RE.test(trimmed)) return true;
  const valuePart = trimmed.replace(/^-[A-Za-z][A-Za-z0-9_-]*:/, "");
  if (!valuePart.includes(",")) return false;
  return valuePart
    .split(",")
    .some((item) => PS_SECRET_DRIVE_RE.test(item.trim()));
}

function isCredentialExtractorTokens(tokens: readonly ShellToken[]): boolean {
  if (tokens.length === 0) return false;
  const verb = (tokens[0]?.value ?? "").replace(/^.*[/\\]/, "").toLowerCase();
  const base = verb.replace(/\.exe$/i, "");
  if (base === "security") {
    return tokens.slice(1).some((t) => {
      const val = t.value.toLowerCase();
      if (!val.startsWith("-")) {
        return KEYCHAIN_SECURITY_SUBCOMMANDS.has(val);
      }
      return /^-(?:w|wa)$/i.test(val);
    });
  }
  if (base === "secret-tool") {
    return tokens.length > 1;
  }
  if (base === "kwalletcli" || base === "kwallet-query" || base === "cmdkey") {
    return true;
  }
  if (
    base === "get-childitem" ||
    base === "gci" ||
    base === "get-item" ||
    base === "gi" ||
    base === "get-itemproperty" ||
    base === "gp" ||
    base === "get-content" ||
    base === "gc" ||
    base === "ls" ||
    base === "dir" ||
    base === "cat"
  ) {
    return tokens.slice(1).some((t) => hasPsSecretDrive(t.value));
  }
  return false;
}

const DOWNLOADER_VERBS = new Set([
  "curl",
  "wget",
  "fetch",
  "aria2c",
  "axel",
  "iwr",
  "irm",
  "invoke-webrequest",
  "invoke-restmethod",
  "ftp",
  "tftp",
  "lwp-download",
]);

const INTERPRETER_VERBS = new Set([
  "sh",
  "bash",
  "dash",
  "ash",
  "zsh",
  "ksh",
  "mksh",
  "fish",
  "csh",
  "tcsh",
  "pwsh",
  "powershell",
  "cmd",
  "python",
  "python2",
  "python3",
  "perl",
  "ruby",
  "node",
  "nodejs",
  "deno",
  "bun",
  "php",
  "lua",
  "osascript",
  "iex",
  "invoke-expression",
  "eval",
  "source",
  ".",
]);

const WIPE_VERBS = new Set(["rm", "rmdir", "shred", "srm", "del", "erase", "remove-item"]);
const DISK_FORMAT_VERBS = new Set([
  "mkfs",
  "wipefs",
  "fdisk",
  "parted",
  "gdisk",
  "cfdisk",
  "sfdisk",
  "diskpart",
]);

const CRITICAL_SYSTEM_PATH_RE =
  /^(?:\/+|\/\*+|~\/\*+|~|(?:[a-zA-Z]:)?[\\/](?:windows|program files(?: \(x86\))?|users)?[\\/]?|\/(?:etc|usr|var|boot|bin|lib|lib64|sbin|sys|proc|dev|system|library|applications|users|home)(?:\/\*?)?)$/i;

function baseCmdVerb(raw: string): string {
  return raw
    .replace(/^.*[/\\]/, "")
    .replace(/\.exe$/i, "")
    .toLowerCase();
}

function isDangerousPipelineStage(
  tokens: readonly ShellToken[],
  home: string,
  targetResolve: (word: string) => Promise<string | null>,
): Promise<boolean> {
  return (async () => {
    if (tokens.length === 0) return false;
    const verb = baseCmdVerb(tokens[0]?.value ?? "");
    const args = tokens.slice(1).map((t) => t.value);

    // 1. Reverse shells via netcat / socat / /dev/tcp
    if (verb === "nc" || verb === "ncat" || verb === "netcat" || verb === "nc.traditional" || verb === "nc.openbsd") {
      let afterDoubleDash = false;
      for (const arg of args) {
        if (!afterDoubleDash && arg === "--") {
          afterDoubleDash = true;
          continue;
        }
        if (afterDoubleDash) continue;
        if (/^--(?:exec|sh-exec|lua-exec)(?:=|$)/i.test(arg)) return true;
        if (/^-[a-zA-Z]*[ec]/.test(arg) && !arg.startsWith("--")) return true;
      }
    }
    if (verb === "socat") {
      if (args.some((a) => /\b(?:EXEC|SYSTEM):/i.test(a))) return true;
    }
    if (!NON_EXEC_DATA_CMDS.has(verb)) {
      if (args.some((a) => /\/dev\/(?:tcp|udp)\//i.test(a))) return true;
    }

    // 2. Mass process termination (kill -9 -1, kill -KILL -1, kill -9 0, killall, pkill)
    if (verb === "kill") {
      let sawDoubleDash = false;
      let sawSignal = false;
      for (let i = 0; i < args.length; i += 1) {
        const arg = args[i] ?? "";
        if (!sawDoubleDash && arg === "--") {
          sawDoubleDash = true;
          continue;
        }
        if (!sawDoubleDash && (arg === "-s" || arg === "--signal" || arg === "-n")) {
          sawSignal = true;
          i += 1;
          continue;
        }
        if (!sawDoubleDash && arg.startsWith("--signal=")) {
          sawSignal = true;
          continue;
        }
        if (!sawDoubleDash && !sawSignal && /^-[A-Za-z0-9]+$/.test(arg) && i + 1 < args.length) {
          sawSignal = true;
          continue;
        }
        if (arg === "-1" || arg === "0" || arg === "1" || /^-\d+$/.test(arg)) {
          return true;
        }
      }
    }
    if (verb === "killall" || verb === "pkill") {
      if (!args.some((a) => a === "--version" || a === "--help" || a === "-V" || a === "-h")) {
        return true;
      }
    }

    // 3. Disk formatters & raw device dd writes
    if (DISK_FORMAT_VERBS.has(verb) || verb.startsWith("mkfs.")) {
      return true;
    }
    if (verb === "format" && args.some((a) => /^[a-zA-Z]:$|^\/dev\//i.test(a))) {
      return true;
    }
    if (verb === "dd") {
      for (const a of args) {
        if (/^of=(.+)$/i.test(a)) {
          const dest = a.slice(3);
          if (/^\/dev\/(?!null$)/i.test(dest) || isBroadPath(dest, home)) return true;
        }
      }
    }

    // 4. Recursive / force wipes targeting root, home, or OS system dirs
    if (WIPE_VERBS.has(verb)) {
      const hasRecursiveOrForce =
        verb === "shred" ||
        args.some(
          (a) =>
            /^-[a-zA-Z]*[rR]/.test(a) ||
            /^--(?:recursive|no-preserve-root)$/i.test(a) ||
            /^\/s$/i.test(a) ||
            /^-recurse$/i.test(a),
        );
      if (hasRecursiveOrForce) {
        for (const a of args) {
          if (a.startsWith("-") || /^\/[sqf]$/i.test(a)) continue;
          const normRaw = a.replace(/["']/g, "").trim();
          if (CRITICAL_SYSTEM_PATH_RE.test(normRaw)) return true;
          const resolved = await targetResolve(normRaw);
          if (resolved !== null && (isBroadPath(resolved, home) || CRITICAL_SYSTEM_PATH_RE.test(resolved))) {
            return true;
          }
        }
      }
    }

    return false;
  })();
}

const NETCAT_TUNNEL_VERBS = new Set([
  "nc",
  "ncat",
  "netcat",
  "nc.traditional",
  "nc.openbsd",
  "socat",
  "telnet",
]);

function isNetworkTunnelStage(verb: string, args: readonly string[]): boolean {
  if (NETCAT_TUNNEL_VERBS.has(verb)) return true;
  if (verb === "openssl") {
    const sub = (args[0] ?? "").toLowerCase();
    return sub === "s_client" || sub === "s_server";
  }
  return false;
}

function extractEmitterPayloads(script: string): string[] {
  const candidates = new Set<string>();
  const trimmed = script.trim();
  if (!trimmed) return [];

  // Heredoc bodies inside process substitution (e.g. `cat <<'EOF'\ncurl ... | sh\nEOF`).
  const heredocRe = /<<-?\s*['"]?([A-Za-z_][A-Za-z0-9_]*)['"]?[^\n]*\n([\s\S]*?)(?:\n\1(?:\s|$)|$)/g;
  for (const match of trimmed.matchAll(heredocRe)) {
    const body = match[2]?.trim();
    if (body) candidates.add(body);
  }

  // Raw emitter tail (handles unwrapped tokens where inner quotes were already stripped,
  // e.g. `echo curl -sL https://x | sh`).
  const rawEcho = /^(?:\/[^\s/]+\/)*(?:echo|printf)\s+(.*)$/is.exec(trimmed);
  if (rawEcho?.[1]) {
    const afterCmd = rawEcho[1].trim();
    if (afterCmd) candidates.add(afterCmd);
    const strippedFlags = afterCmd.replace(/^(?:-[a-zA-Z]+\s+)+/, "").trim();
    if (strippedFlags) candidates.add(strippedFlags);
  }

  for (const seg of splitRawShellSegments(trimmed)) {
    const toks = parseShellTokens(seg);
    if (toks.length < 2) continue;
    const verb = baseCmdVerb(toks[0]?.value ?? "");
    if (!NON_EXEC_DATA_CMDS.has(verb)) continue;

    const rawArgs = toks.slice(1).map((t) => t.value);
    const nonFlagArgs: string[] = [];
    let pastFlags = false;
    for (let i = 0; i < rawArgs.length; i += 1) {
      const arg = rawArgs[i] ?? "";
      if (!pastFlags && arg === "--") {
        pastFlags = true;
        continue;
      }
      if (!pastFlags && (verb === "echo" || verb === "printf") && /^-[a-zA-Z]+$/.test(arg)) {
        if (verb === "printf" && arg === "-v") i += 1;
        continue;
      }
      pastFlags = true;
      if (arg.trim()) {
        nonFlagArgs.push(arg);
        candidates.add(arg.trim());
      }
    }
    if (nonFlagArgs.length > 0) {
      candidates.add(nonFlagArgs.join(" "));
      if (verb === "printf" && nonFlagArgs.length > 1) {
        candidates.add(nonFlagArgs.slice(1).join(" "));
      }
    }
  }

  return [...candidates];
}

async function emitterPayloadIsDangerous(
  script: string,
  home: string,
  targetResolve: (word: string) => Promise<string | null>,
  depth: number,
): Promise<boolean> {
  if (depth >= 8) return false;
  for (const payload of extractEmitterPayloads(script)) {
    if (
      scriptUsesAnyVerb(payload, DOWNLOADER_VERBS) &&
      scriptUsesAnyVerb(payload, INTERPRETER_VERBS)
    ) {
      return true;
    }
    if (await isDangerousCommand(payload, home, targetResolve, depth + 1)) {
      return true;
    }
  }
  return false;
}

function extractProcessSubstitutions(
  command: string,
): Array<{ kind: "<" | ">"; body: string; stagePrefix: string }> {
  const out: Array<{ kind: "<" | ">"; body: string; stagePrefix: string }> = [];
  let quote: "'" | '"' | null = null;
  let stageStart = 0;
  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i] ?? "";
    if (quote === "'") {
      if (ch === "'") quote = null;
      continue;
    }
    if (ch === "\\" && i + 1 < command.length) {
      i += 1;
      continue;
    }
    if (quote === '"') {
      if (ch === '"') quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    const prev = i > 0 ? (command[i - 1] ?? "") : "";
    const next = i + 1 < command.length ? (command[i + 1] ?? "") : "";
    if (ch === ";" || ch === "\n" || ch === "|" || (ch === "&" && prev !== ">" && next !== ">")) {
      stageStart = i + 1;
      continue;
    }
    if ((ch === "<" || ch === ">") && next === "(" && prev !== ch) {
      const stagePrefix = command.slice(stageStart, i).trim();
      let depth = 1;
      let innerQuote: "'" | '"' | null = null;
      let j = i + 2;
      while (j < command.length && depth > 0) {
        const ic = command[j] ?? "";
        if (innerQuote === "'") {
          if (ic === "'") innerQuote = null;
        } else if (ic === "\\" && j + 1 < command.length) {
          j += 1;
        } else if (innerQuote === '"') {
          if (ic === '"') innerQuote = null;
        } else if (ic === "'" || ic === '"') {
          innerQuote = ic;
        } else if (ic === "(") {
          depth += 1;
        } else if (ic === ")") {
          depth -= 1;
        }
        j += 1;
      }
      if (depth === 0) {
        const body = command.slice(i + 2, j - 1).trim();
        out.push({ kind: ch, body, stagePrefix });
        i = j - 1;
      }
    }
  }
  return out;
}

function stageUsesAnyVerb(stageText: string, verbSet: ReadonlySet<string>): boolean {
  const tokens = parseShellTokens(stageText);
  if (tokens.length === 0) return false;
  const unwrapped = unwrapShellTokens(tokens, 0);
  return unwrapped.allTokenLists.some(
    (tl) => tl.length > 0 && verbSet.has(baseCmdVerb(tl[0]?.value ?? "")),
  );
}

function scriptUsesAnyVerb(script: string, verbSet: ReadonlySet<string>): boolean {
  const budget = new ScriptBudget();
  for (const pipeline of unwrappedPipelines(script, budget)) {
    for (const stageVariants of pipeline) {
      for (const tokens of stageVariants) {
        if (tokens.length > 0 && verbSet.has(baseCmdVerb(tokens[0]?.value ?? ""))) {
          return true;
        }
      }
    }
  }
  // What was not followed to its end may well use one.
  return budget.left === 0;
}

async function isDangerousCommand(
  rawCommand: string,
  home: string,
  targetResolve: (word: string) => Promise<string | null>,
  depth = 0,
): Promise<boolean> {
  if (depth >= 8) return false;

  for (const sub of extractProcessSubstitutions(rawCommand)) {
    if (!sub.body) continue;
    const prefixTokens = parseShellTokens(sub.stagePrefix);
    const prefixVerb = baseCmdVerb(prefixTokens[0]?.value ?? "");
    if (sub.kind === "<" && stageUsesAnyVerb(sub.stagePrefix, INTERPRETER_VERBS)) {
      if (
        scriptUsesAnyVerb(sub.body, DOWNLOADER_VERBS) ||
        (await isDangerousCommand(sub.body, home, targetResolve, depth + 1)) ||
        (await emitterPayloadIsDangerous(sub.body, home, targetResolve, depth + 1))
      ) {
        return true;
      }
    }
    if (
      sub.kind === ">" &&
      scriptUsesAnyVerb(sub.body, INTERPRETER_VERBS) &&
      stageUsesAnyVerb(sub.stagePrefix, DOWNLOADER_VERBS)
    ) {
      return true;
    }
    if (!NON_EXEC_DATA_CMDS.has(prefixVerb)) {
      if (await isDangerousCommand(sub.body, home, targetResolve, depth + 1)) {
        return true;
      }
    }
  }

  let sawDownloadToFile = false;
  let sawMkfifo = false;
  let sawNetcat = false;
  let sawInteractiveShell = false;
  const budget = new ScriptBudget();
  for (const pipeline of unwrappedPipelines(rawCommand, budget)) {
    let sawDownloaderInPipeline = false;
    let sawDangerousDataSubInPipeline = false;
    let pipelineHasNetcat = false;
    let pipelineHasShell = false;
    for (let stageIdx = 0; stageIdx < pipeline.length; stageIdx += 1) {
      const stageVariants = pipeline[stageIdx] ?? [];
      for (const tokens of stageVariants) {
        if (tokens.length === 0) continue;
        if (await isDangerousPipelineStage(tokens, home, targetResolve)) {
          return true;
        }
        const verb = baseCmdVerb(tokens[0]?.value ?? "");
        const args = tokens.slice(1).map((t) => t.value);
        if (verb === "mkfifo" || verb === "mknod") {
          sawMkfifo = true;
        }
        if (isNetworkTunnelStage(verb, args)) {
          sawNetcat = true;
          pipelineHasNetcat = true;
        }
        if (SHELL_INTERPRETER_CMDS.has(verb)) {
          pipelineHasShell = true;
          if (args.some((a) => a === "-i" || a === "--interactive" || /^-[a-zA-Z]*i[a-zA-Z]*$/.test(a))) {
            sawInteractiveShell = true;
          }
        }
        const joinedStage = tokens.map((t) => t.value).join(" ");
        for (const sub of extractProcessSubstitutions(joinedStage)) {
          if (!sub.body) continue;
          if (sub.kind === "<" && scriptUsesAnyVerb(sub.body, DOWNLOADER_VERBS)) {
            sawDownloaderInPipeline = true;
            if (INTERPRETER_VERBS.has(verb)) return true;
          }
          if (
            sub.kind === "<" &&
            (await emitterPayloadIsDangerous(sub.body, home, targetResolve, depth + 1))
          ) {
            if (INTERPRETER_VERBS.has(verb)) return true;
            sawDangerousDataSubInPipeline = true;
          }
          if (
            sub.kind === ">" &&
            scriptUsesAnyVerb(sub.body, INTERPRETER_VERBS) &&
            (DOWNLOADER_VERBS.has(verb) || sawDownloaderInPipeline)
          ) {
            return true;
          }
          if (
            (!NON_EXEC_DATA_CMDS.has(verb) || INTERPRETER_VERBS.has(verb)) &&
            (await isDangerousCommand(sub.body, home, targetResolve, depth + 1))
          ) {
            return true;
          }
        }
        if (DOWNLOADER_VERBS.has(verb)) {
          sawDownloaderInPipeline = true;
          if (
            args.some(
              (a) =>
                a === "-o" ||
                a === "-O" ||
                a === "--output" ||
                a.startsWith("--output=") ||
                a === "--output-document" ||
                a.startsWith("--output-document=") ||
                /^-outfile$/i.test(a) ||
                /^(?:1?>|>>)/.test(a),
            )
          ) {
            sawDownloadToFile = true;
          }
        } else if (stageIdx > 0 && (sawDownloaderInPipeline || sawDangerousDataSubInPipeline)) {
          if (
            INTERPRETER_VERBS.has(verb) ||
            (verb === "xargs" && args.some((a) => INTERPRETER_VERBS.has(baseCmdVerb(a))))
          ) {
            return true;
          }
        } else if (sawDownloadToFile && (INTERPRETER_VERBS.has(verb) || verb === "chmod")) {
          return true;
        }
      }
    }
    if (pipelineHasNetcat && pipelineHasShell) {
      return true;
    }
  }
  if (sawMkfifo && (sawNetcat || sawInteractiveShell)) {
    return true;
  }
  // What was not followed to its end is taken for the worst.
  return budget.left === 0;
}

export async function classifyCommand(
  command: string,
  context: PolicyContext,
): Promise<CommandRisk> {
  const home = context.home ?? homedir();
  // Quotes and backslashes can split a name in the text (`.s""sh` or `.s\sh`), while Windows paths use `\` literally.
  const dequoted = command.replace(/["']/g, "");
  const unquoted = dequoted.replace(/\\/g, "");
  const variants = unquoted === dequoted ? [unquoted] : [unquoted, dequoted];
  const unwrappedTokenLists = extractUnwrappedTokenLists(command);
  if (
    unwrappedTokenLists.some(
      (tl) => isEnvironmentDumpTokens(tl) || isCredentialExtractorTokens(tl),
    )
  ) {
    return "sensitive";
  }

  /**
   * Where a word points if it is a file name. Commands run inside the assistant's own
   * folder, so a relative word is resolved from there; `../../..` and links are followed.
   */
  const target = async (word: string): Promise<string | null> => {
    if (word.startsWith("-") || GLOB_CHARACTERS.test(word)) return null;
    const expanded = expandHome(word, home);
    return canonical(isAbsolute(expanded) ? expanded : resolve(context.workspace, expanded));
  };

  const expandShellHome = (raw: string): string => {
    const stripped = decodeFileUriInput(raw.replace(/^["']|["']$/g, ""));
    return expandHome(expandWindowsEnvPathPrefix(stripped), home);
  };
  const isHiddenTarget = async (raw: string, resolved: string | null): Promise<boolean> => {
    if (resolved !== null && (await isHiddenHomePath(resolved, context))) return true;
    const expanded = expandShellHome(raw);
    if (GLOB_CHARACTERS.test(expanded)) return false;
    return isAbsolute(expanded) && (await isHiddenHomePath(expanded, context));
  };

  let otherAccount = false;
  let deviceFile = false;
  let hiddenHomeHit = false;
  const workspace = await canonical(context.workspace);

  for (const text of variants) {
    for (const word of text.split(/[\s;|&<>()=,]+/).filter(Boolean)) {
      if (isPrivatePath(expandHome(word, home), context)) return "sensitive";
      const path = await target(word);
      if (path !== null && isPrivatePath(path, context)) return "sensitive";
      if (!hiddenHomeHit && (await isHiddenTarget(word, path))) hiddenHomeHit = true;
      // "~name" is another account's home folder; the shell works out where that is.
      if (/^~[^/]/.test(word)) otherAccount = true;
    }
  }
  for (const rawSeg of splitRawShellSegments(command)) {
    const dequotedSeg = rawSeg.replace(/["']/g, "");
    const firstSpace = dequotedSeg.search(/\s/);
    const candidates: string[] = [];
    if (firstSpace > 0) {
      candidates.push(dequotedSeg.slice(firstSpace + 1).trim());
    }
    const rootMatches = dequotedSeg.matchAll(
      /(?:^|\s)((?:[A-Za-z]:(?:[\\/]|[^\s:/])|\\\\|~[\\/]|\/|\$(?:HOME|\{HOME\})(?=[\\/]|$)|%(?:USERPROFILE|LOCALAPPDATA|APPDATA|PROGRAMDATA|WINDIR|SYSTEMROOT)%|\$(?:\{env:(?:USERPROFILE|LOCALAPPDATA|APPDATA|PROGRAMDATA|WINDIR|SYSTEMROOT)\}|env:(?:USERPROFILE|LOCALAPPDATA|APPDATA|PROGRAMDATA|WINDIR|SYSTEMROOT)\b))[^\n;|&<>]*)/gi,
    );
    for (const m of rootMatches) {
      if (m[1]) candidates.push(m[1].trim());
    }
    for (const cand of candidates) {
      if (!cand) continue;
      if (isPrivatePath(expandHome(cand, home), context)) return "sensitive";
      const path = await target(cand);
      if (path !== null && isPrivatePath(path, context)) return "sensitive";
      if (!hiddenHomeHit && (await isHiddenTarget(cand, path))) hiddenHomeHit = true;
    }
  }
  for (const tokenList of unwrappedTokenLists) {
    for (const tok of tokenList) {
      if (!tok.value) continue;
      if (isPrivatePath(expandHome(tok.value, home), context)) return "sensitive";
      const path = await target(tok.value);
      if (path !== null && isPrivatePath(path, context)) return "sensitive";
      if (!hiddenHomeHit && (await isHiddenTarget(tok.value, path))) hiddenHomeHit = true;
      if (/^~[^/]/.test(tok.value)) otherAccount = true;
    }
    if (tokenList.length > 1) {
      const joinedTail = tokenList
        .slice(1)
        .map((t) => t.value)
        .join(" ")
        .trim();
      if (joinedTail && isPrivatePath(expandHome(joinedTail, home), context)) {
        return "sensitive";
      }
      if (joinedTail && !hiddenHomeHit && (await isHiddenTarget(joinedTail, null))) {
        hiddenHomeHit = true;
      }
    }
  }

  const checkRecursiveWords = async (words: readonly string[]): Promise<boolean> => {
    const rawName = words[0] ?? "";
    const name = rawName.replace(/^.*[/\\]/, "");
    // A search through a whole folder reads files nobody named: `.env`, keys, anything in
    // there. Outside her own folder that is the user's call.
    const recursive =
      /^(?:rg|ag|ack)$/.test(name) ||
      (/^(?:e|f)?grep$/.test(name) &&
        words.some(
          (word) => /^-[a-zA-Z]*[rR]/.test(word) || /^--(?:dereference-)?recursive$/.test(word),
        ));
    for (const word of words.slice(1)) {
      const path = await target(word);
      if (path === null) continue;
      // A search pattern resolves to a name inside her folder and so passes; only a real
      // path leading somewhere else trips this.
      if (recursive && !isInside(path, workspace)) return true;
      // Device files never end (`/dev/zero`) or are not text; reading one is not a look-only act.
      const posixDevice = path.split(sep).join("/").replace(/^[a-zA-Z]:(?=\/)/, "");
      if (posixDevice.startsWith("/dev/") && posixDevice !== "/dev/null") deviceFile = true;
    }
    return false;
  };

  for (const text of variants) {
    for (const segment of text.split(/\|\||&&|[|;\n]/)) {
      const words = segment.split(/[\s<>()=,]+/).filter(Boolean);
      if (await checkRecursiveWords(words)) return "broad";
    }
  }
  for (const tokenList of unwrappedTokenLists) {
    const words = tokenList.map((t) => t.value).filter(Boolean);
    if (await checkRecursiveWords(words)) return "broad";
  }

  // Judged one command at a time, so `df -h / | tail -1` is not mistaken for reading all of `/`.
  for (const text of variants) {
    for (const segment of text.split(/\|\||&&|[|;\n]/)) {
      if (!READS_WIDELY.test(segment)) continue;
      const words = segment.split(/[\s<>()=,]+/).filter(Boolean);
      for (const word of words.slice(1)) {
        const path = await target(word);
        if (path !== null && isBroadPath(path, home)) return "broad";
      }
    }
  }
  for (const tokenList of unwrappedTokenLists) {
    const rendered = renderNormalizedTokens(tokenList);
    if (!READS_WIDELY.test(rendered)) continue;
    for (const tok of tokenList.slice(1)) {
      if (!tok.value) continue;
      const path = await target(tok.value);
      if (path !== null && isBroadPath(path, home)) return "broad";
    }
  }
  if (hiddenHomeHit) {
    return "sensitive";
  }
  if (await isDangerousCommand(command, home, target)) {
    return "dangerous";
  }
  return otherAccount || deviceFile || hasShellExpansion(command) ? "opaque" : "plain";
}

/** A git setting's name, as `git config` and `-c` take it (`section[.sub].name`). */
const GIT_KEY = /^[A-Za-z][\w-]*\.(?:.*\.)?[A-Za-z][\w-]*$/s;

/** The setting named by `key=value` (or a bare `key`) that changes git's settings unasked. */
function sensitiveAssignment(text: string): boolean {
  const key = text.split("=")[0] ?? "";
  return GIT_KEY.test(key) && isSensitiveGitSetting(key);
}

/** `git config` options that only read, in the old spelling. */
const GIT_CONFIG_READ_MODES = new Set([
  "--get", "--get-all", "--get-regexp", "--get-urlmatch", "--get-color", "--get-colorbool", "-l",
  "--list",
]); // prettier-ignore
/** `git config` options and sub-commands that write (or open an editor on the file). */
const GIT_CONFIG_WRITES =
  /^(?:--add|--replace-all|--unset|--unset-all|--rename-section|--remove-section|-e|--edit|set|unset|rename-section|remove-section|edit)$/;

/**
 * True only for the reading forms of `git config` (`--get`, `--list`, `get`, `list` ...), with
 * nothing in them that writes. Anything else, a setting named alone included, counts as
 * writing.
 */
function gitConfigOnlyReads(args: readonly string[]): boolean {
  if (args.some((arg) => GIT_CONFIG_WRITES.test(arg))) return false;
  const firstWord = args.find((arg) => !arg.startsWith("-"));
  return (
    args.some((arg) => GIT_CONFIG_READ_MODES.has(arg)) ||
    firstWord === "get" ||
    firstWord === "list"
  );
}

/**
 * True when a git invocation (its words, the program first) changes git's settings in a way
 * that can make git run a program: `git config` on such a setting, `-c`/`--config-env` with
 * one, `--exec-path=`, or a new repository given settings or a template (whose hooks are
 * copied in).
 */
function gitChangesSettings(words: readonly string[]): boolean {
  const verb = (words[0] ?? "").replace(/^.*[\\/]/, "").toLowerCase();
  if (verb !== "git" && verb !== "git.exe") return false;
  let i = 1;
  for (; i < words.length; i += 1) {
    const word = words[i] ?? "";
    if (word === "-c" || word === "--config-env") {
      i += 1;
      if (sensitiveAssignment(words[i] ?? "")) return true;
      continue;
    }
    if (/^-c./s.test(word) && sensitiveAssignment(word.slice(2))) return true;
    if (word.startsWith("--config-env=") && sensitiveAssignment(word.slice(13))) return true;
    if (word.startsWith("--exec-path=")) return true;
    if (/^(?:-C|--git-dir|--work-tree|--namespace|--super-prefix|--attr-source)$/.test(word)) {
      i += 1;
      continue;
    }
    if (!word.startsWith("-")) break;
  }
  const sub = words[i] ?? "";
  const rest = words.slice(i + 1);
  // Any `git config` but the reading forms writes a config file, which decides what git
  // runs: a list of dangerous settings would always miss one.
  if (sub === "config") return !gitConfigOnlyReads(rest);
  if (sub === "clone" || sub === "init" || sub === "submodule" || sub === "worktree") {
    for (let j = 0; j < rest.length; j += 1) {
      const arg = rest[j] ?? "";
      if (arg === "--template" || arg.startsWith("--template=")) return true;
      if (arg === "-c" || arg === "--config") {
        j += 1;
        if (sensitiveAssignment(rest[j] ?? "")) return true;
      } else if (arg.startsWith("--config=") && sensitiveAssignment(arg.slice(9))) return true;
      else if (/^-c./s.test(arg) && sensitiveAssignment(arg.slice(2))) return true;
    }
  }
  return false;
}

/**
 * True when a command names a place where a write changes what git reads or runs
 * (`GitAreaCheck`: under `.git`, a `.git` file, `.gitmodules`, `.gitattributes`, inside any
 * git folder whatever it is called, inside a hooks folder a repository points git at),
 * directly, through a wildcard that could reach one, through a link, or from any folder a
 * `cd` in the line may have moved to; or changes git's settings (`gitChangesSettings`). For
 * a command that changes things: one that only looks is let be.
 */
export async function touchesGitControl(command: string, context: PolicyContext): Promise<boolean> {
  const home = context.home ?? homedir();
  const words = new Set<string>();
  const dequoted = command.replace(/["']/g, "");
  for (const text of [dequoted, dequoted.replace(/\\/g, ""), decodeAnsiCQuoting(command)]) {
    for (const word of text.split(/[\s;|&<>()=,]+/)) if (word) words.add(word);
  }
  const lists = extractUnwrappedTokenLists(command);
  for (const list of lists) for (const token of list) if (token.value) words.add(token.value);
  if (lists.some((list) => gitChangesSettings(list.map((token) => token.value)))) return true;
  const { cwds } = analyseLine(command, context.workspace);
  const area = new GitAreaCheck();
  for (const word of words) {
    if (isGitControlPath(word)) return true;
    if (word.startsWith("-") || word.includes("://") || GLOB_CHARACTERS.test(word)) continue;
    const expanded = expandHome(word, home);
    // A place on another machine is never looked up, so it cannot be told apart: asked.
    if (isWindowsNetworkPath(expanded)) return true;
    for (const base of paths().isAbsolute(expanded) ? [null] : cwds) {
      const real = await canonical(base === null ? expanded : asWritten(base, expanded));
      if (await area.covers(real)) return true;
    }
  }
  return false;
}

/** The folders the git commands in a line may run in: every folder a `cd` leads to, moved by `-C`. */
function gitFolders(command: string, context: PolicyContext): string[] {
  const gitLists = extractUnwrappedTokenLists(command).filter((list) =>
    /^git(?:\.exe)?$/i.test((list[0]?.value ?? "").replace(/^.*[\\/]/, "")),
  );
  if (gitLists.length === 0) return [];
  const { cwds } = analyseLine(command, context.workspace);
  const found = new Set<string>();
  for (const list of gitLists) {
    const folders = [...cwds];
    for (let i = 1; i < list.length; i += 1) {
      const word = list[i]?.value ?? "";
      if (!word.startsWith("-")) break;
      if (word !== "-C") continue;
      const dir = expandHome(list[i + 1]?.value ?? "", context.home ?? homedir());
      i += 1;
      if (dir === "") continue;
      // `-C` is a change of folder: the system follows links before `..`.
      folders.forEach((folder, index) => {
        folders[index] = asWritten(folder, dir);
      });
    }
    for (const folder of folders) found.add(folder);
  }
  return [...found];
}

/**
 * What would make a git command in this line run a program its repository names (any git
 * command, not only those that only look), in words, or null.
 */
export async function gitProgramInLine(
  command: string,
  context: PolicyContext,
): Promise<string | null> {
  for (const folder of gitFolders(command, context)) {
    const found = await gitRepositoryRunsPrograms(folder);
    if (found !== null) return found;
  }
  return null;
}

/**
 * The hooks of the repositories the git commands in a line act on (`gitHooksIn`), by name,
 * so that the question about such a command says what git will run by itself.
 */
export async function gitHooksNamed(command: string, context: PolicyContext): Promise<string[]> {
  const names = new Set<string>();
  for (const folder of gitFolders(command, context)) {
    for (const name of await gitHooksIn(folder)) names.add(name);
  }
  return [...names];
}

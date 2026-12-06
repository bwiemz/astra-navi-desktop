import { isAbsolute, posix } from "node:path";
import { isNetworkPath } from "./pathIdentity.ts";

/**
 * True when the shell would build file names or commands at run time: wildcards,
 * variables, command substitution. Quoting is honoured the way the shell honours it,
 * so `find . -name "*.mp4"` (the pattern goes to `find` untouched) is not expansion.
 */
export function hasShellExpansion(
  command: string,
  windows: boolean = process.platform === "win32",
): boolean {
  // On Windows a POSIX reading's expansion counts as well (see `hasCmdExpansion`).
  if (windows && hasCmdExpansion(command)) return true;
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < command.length; i++) {
    const char = command[i] ?? "";
    if (quote === "'") {
      if (char === "'") quote = null;
      continue;
    }
    if (char === "\\") {
      i += 1; // the next character is taken literally
      continue;
    }
    if (char === "$" || char === "`") return true; // these expand even inside double quotes
    if (quote === '"') {
      if (char === '"') quote = null;
      continue;
    }
    if (char === "'" || char === '"') quote = char;
    else if ("*?[]{}".includes(char)) return true;
  }
  return false;
}

/**
 * `hasShellExpansion` as cmd.exe reads a line, where her commands run on Windows: `%NAME%` and
 * `!NAME!` are replaced as the line runs, inside double quotes too, so any `%` or `!` counts;
 * `^` changes what the next character means; `'` quotes nothing and a backslash escapes
 * nothing. `*` and `?` count wherever they are: on Windows the program expands them itself,
 * quoted or not. A `$` or backtick, and brackets or braces outside double quotes, count as
 * well, as they do for a POSIX shell. The line is taken to expand whenever either reading
 * would, so `hasShellExpansion` asks a POSIX reading too: `'"'[ab]'"'` holds a glob outside a
 * POSIX shell's quotes but inside what cmd.exe reads as double quotes.
 */
function hasCmdExpansion(command: string): boolean {
  let quoted = false;
  for (const char of command) {
    if ("%!$`*?".includes(char)) return true;
    if (char === '"') {
      quoted = !quoted;
      continue;
    }
    if (quoted) continue;
    if (char === "^" || "[]{}".includes(char)) return true;
  }
  return false;
}

/** One command of a line as cmd.exe reads it: its words, and the files it redirects to. */
export interface CmdSegment {
  words: string[];
  /** Each redirection's operator as written (`>`, `2>>`, `<` ...) and the file it names. */
  redirects: { op: string; target: string }[];
  /**
   * The command's text without its redirections, as cmd.exe hands it to the program it starts,
   * which splits it into its arguments by its own rules (see `msysArgv`).
   */
  text: string;
}

/**
 * A line's commands as cmd.exe reads it: words split at spaces and tabs, double quotes grouping
 * (and taken off, as the program takes them off), `&`, `&&`, `|` and `||` between commands, and
 * `>`, `>>`, `<` (with a handle number in front) taking the next word as a file; `2>&1` and the
 * like name none. A backslash is kept as written and `'` is an ordinary character, as they are
 * to cmd.exe. Null for what is not followed here: `^`, `%`, `!`, parentheses, a line break,
 * a quote left open, a backslash before a quote or `""` (which the started program reads by its
 * own rules), a handle number run into a word (`a2>b`), and a command or a redirection with
 * nothing after it.
 */
export function cmdSegments(command: string): CmdSegment[] | null {
  if (/[\r\n^%!()]/.test(command) || command.includes('\\"') || command.includes('""')) {
    return null;
  }
  const segments: CmdSegment[] = [];
  let words: string[] = [];
  let redirects: { op: string; target: string }[] = [];
  let text = "";
  let word = "";
  let inWord = false;
  let redirecting = false;
  let redirectOp = "";
  const endWord = (): void => {
    if (!inWord) return;
    if (redirecting) redirects.push({ op: redirectOp, target: word });
    else words.push(word);
    redirecting = false;
    word = "";
    inWord = false;
  };
  const endCommand = (): boolean => {
    endWord();
    if (redirecting || words.length === 0) return false;
    segments.push({ words, redirects, text });
    words = [];
    redirects = [];
    text = "";
    return true;
  };
  let i = 0;
  while (i < command.length) {
    const char = command[i] ?? "";
    const rest = command.slice(i);
    if (char === " " || char === "\t") {
      endWord();
      if (!redirecting) text += char;
      i += 1;
    } else if (char === '"') {
      const close = command.indexOf('"', i + 1);
      if (close === -1) return null;
      if (!redirecting) text += command.slice(i, close + 1);
      word += command.slice(i + 1, close);
      inWord = true;
      i = close + 1;
    } else if (char === "&" || char === "|") {
      if (!endCommand()) return null;
      i += rest.startsWith("&&") || rest.startsWith("||") ? 2 : 1;
    } else if (/^[0-9]?[<>]/.test(rest) && (!/^[0-9]/.test(rest) || !inWord)) {
      if (inWord && /[0-9]$/.test(word)) return null;
      endWord();
      if (redirecting) return null;
      const merge = /^[0-9]?>&[0-9]/.exec(rest);
      if (merge) {
        i += merge[0].length;
        continue;
      }
      const operator = /^[0-9]?(?:>>|>|<)/.exec(rest)?.[0] ?? "";
      if (operator === "" || /^[0-9]?<>/.test(rest)) return null;
      redirecting = true;
      redirectOp = operator;
      i += operator.length;
    } else {
      if (!redirecting) text += char;
      word += char;
      inWord = true;
      i += 1;
    }
  }
  return endCommand() ? segments : null;
}

/**
 * How a program built on Git for Windows' own runtime (MSYS2, a Cygwin: its rm, touch, sed and
 * the other tools on the search path) splits the text cmd.exe hands it into its arguments: at
 * spaces and tabs outside quotes, with `'` quoting as well as `"`, as a POSIX shell does. Words
 * from the second on are read by `msysWord`. Null for what it reads by rules not followed here,
 * a quote left open among them: cmd.exe ends a command at an `&` inside `'…'`, and hands the
 * program the open quote.
 */
function msysArgv(text: string): string[] | null {
  const args: string[] = [];
  let i = 0;
  while (i < text.length) {
    if (text[i] === " " || text[i] === "\t") {
      i += 1;
      continue;
    }
    let raw = "";
    while (i < text.length && text[i] !== " " && text[i] !== "\t") {
      const char = text[i] ?? "";
      if (char === '"' || char === "'") {
        const close = text.indexOf(char, i + 1);
        if (close === -1) return null;
        raw += text.slice(i, close + 1);
        i = close + 1;
      } else {
        raw += char;
        i += 1;
      }
    }
    // The program's own name is cmd.exe's to find; only its arguments are read here.
    const arg = args.length === 0 ? raw : msysWord(raw);
    if (arg === null) return null;
    args.push(arg);
  }
  return args;
}

/**
 * One argument as `msysArgv`'s programs read it, from its text as written. A word with no quote
 * is taken as it stands, backslashes and all. In a word with quotes, the quotes come off; a
 * backslash outside them makes the next character plain, and inside them `\\` is one backslash,
 * unless the word starts with a drive letter (`C:`), where every backslash stays. Null for an
 * argument read by rules not followed here: one it would glob (`* ? [ ] { }` outside quotes),
 * one starting with `~` (a home folder) or `@` (a file whose contents stand in for it), and a
 * backslash before a quote.
 */
function msysWord(raw: string): string | null {
  if (/^[~@]/.test(raw)) return null;
  if (!/["']/.test(raw)) return /[*?[\]{}]/.test(raw) ? null : raw;
  const drive = /^["']?[A-Za-z]:/.test(raw);
  let word = "";
  let quote = "";
  for (let i = 0; i < raw.length; i += 1) {
    const char = raw[i] ?? "";
    const next = raw[i + 1];
    if (quote === "") {
      if (char === '"' || char === "'") {
        quote = char;
      } else if ("*?[]{}".includes(char)) {
        return null;
      } else if (char === "\\" && !drive) {
        if (next === undefined) return null;
        word += next;
        i += 1;
      } else {
        word += char;
      }
    } else if (char === quote) {
      quote = "";
    } else if (char === "\\" && !drive && (next === "\\" || next === '"' || next === "'")) {
      if (next !== "\\") return null;
      word += "\\";
      i += 1;
    } else {
      word += char;
    }
  }
  return word;
}

/**
 * cmd.exe's own commands. It runs one of these, before any program of that name, for a first
 * word made of its name and anything but a letter, digit, `-` or `_` after it (`echo.`,
 * `mkdir.exe`, `copy\..\rm`), reading the rest as the command's arguments.
 */
const CMD_OWN_COMMAND =
  /^(?:assoc|break|call|cd|chdir|cls|color|copy|date|del|dir|dpath|echo|endlocal|erase|exit|for|ftype|goto|if|keys|md|mkdir|mklink|move|path|pause|popd|prompt|pushd|rd|rem|ren|rename|rmdir|set|setlocal|shift|start|time|title|type|ver|verify|vol)(?![A-Za-z0-9_-])/i;

/** cmd.exe's own commands that change no file whatever their words (`date`, `time`: the clock). */
const CMD_OWN_CHANGING_NO_FILE = new Set(["echo", "type", "dir", "date", "time"]);

/** cmd.exe's own commands that make or remove folders. */
const CMD_OWN_FOLDER_COMMANDS = new Set(["mkdir", "md", "rmdir", "rd"]);

/**
 * The folders cmd.exe's own mkdir or rmdir (`name`) may make or remove for its words: each word
 * as a path, and every folder above it in the name. cmd.exe takes `/` for a switch, so it may read
 * `a/b` as the path a/b, or as a with a switch b that it refuses or ignores; those two cover
 * either reading, and mkdir makes the folders above as it goes. mkdir has no switches. A word
 * cmd.exe may read as rmdir's /s (remove the whole tree) or /q is not followed, nor are `,` `;`
 * and `=`, which it takes between names.
 */
function cmdOwnFolderTargets(name: string, args: readonly string[]): TargetsOrReason {
  const remove = name === "rmdir" || name === "rd";
  const targets: SnapshotTarget[] = [];
  for (const arg of args) {
    if (/[,;=]/.test(arg)) {
      return { reason: `cmd.exe's own ${name} takes , ; and = between names` };
    }
    const switches = arg.split("/").slice(1);
    if (remove && switches.some((part) => /^[sq]/i.test(part))) {
      return { reason: `cmd.exe's own ${name} may read /s in "${arg}" as removing a whole tree` };
    }
    targets.push({ path: arg, includeIfMissing: true });
    for (let at = 1; at < arg.length; at += 1) {
      const above = arg.slice(0, at);
      // A drive alone (`C:`) names the folder cmd.exe is in there, not a folder in the name.
      if ((arg[at] === "/" || arg[at] === "\\") && !/^[A-Za-z]:$/.test(above)) {
        targets.push({ path: above, includeIfMissing: true });
      }
    }
  }
  return { targets };
}

/**
 * A name that is one of Windows' devices, not a file, in whatever folder: CON, PRN, AUX, NUL,
 * COM1-9, LPT1-9 and the like, with any extension (older Windows reads `nul.txt` as NUL too)
 * or a colon after it (`NUL:`).
 */
const WINDOWS_DEVICE_NAME =
  /(?:^|[\\/])(?:con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³]|conin\$|conout\$|clock\$)(?:\.[^\\/]*)?[. ]*:?$/i;

const HARMLESS_REDIRECT_DEVICES = new Set([
  "/dev/null",
  "/dev/stdout",
  "/dev/stderr",
  "/dev/stdin",
]);

export interface ParsedShellSegment {
  bin: string;
  args: string[];
  redirectTargets: string[];
  envAssignments: string[];
  redirects: { op: string; target: string }[];
}

export interface ParsedShellCandidates {
  ok: boolean;
  segments: ParsedShellSegment[];
  argTargets: string[];
  redirectTargets: string[];
  hasBackgroundAmp: boolean;
  hasComment: boolean;
  hasEmptyChain: boolean;
}

/**
 * Quote- and redirection-aware shell command tokenizer used by both dry-run safety
 * analysis and `run_command` pre-mutation snapshot path discovery.
 */
export function extractShellCommandCandidates(command: string): ParsedShellCandidates {
  const emptyFail = (): ParsedShellCandidates => ({
    ok: false,
    segments: [],
    argTargets: [],
    redirectTargets: [],
    hasBackgroundAmp: false,
    hasComment: false,
    hasEmptyChain: false,
  });
  if (!command || command.includes("\0")) {
    return emptyFail();
  }
  type Tok =
    | { kind: "word"; value: string }
    | { kind: "sep" }
    | { kind: "redir"; op: string };
  const tokens: Tok[] = [];
  let word = "";
  let inWord = false;
  let hasBackgroundAmp = false;
  let hasComment = false;
  let i = 0;

  const flushWord = (): void => {
    if (inWord) {
      tokens.push({ kind: "word", value: word });
      word = "";
      inWord = false;
    }
  };

  while (i < command.length) {
    const ch = command[i] ?? "";
    if (ch === " " || ch === "\t") {
      flushWord();
      i += 1;
    } else if (ch === "\n" || ch === "\r") {
      flushWord();
      tokens.push({ kind: "sep" });
      i += 1;
    } else if (!inWord && ch === "#") {
      hasComment = true;
      break;
    } else if (ch === "'") {
      const close = command.indexOf("'", i + 1);
      if (close === -1) return emptyFail();
      word += command.slice(i + 1, close);
      inWord = true;
      i = close + 1;
    } else if (ch === '"') {
      i += 1;
      for (;;) {
        const inner = command[i];
        if (inner === undefined) return emptyFail();
        if (inner === '"') break;
        if (inner === "$" || inner === "`") {
          return emptyFail();
        }
        if (inner === "\\") {
          const esc = command[i + 1];
          if (esc === undefined || esc === "\n") {
            return emptyFail();
          }
          word += '"\\$`'.includes(esc) ? esc : `\\${esc}`;
          i += 2;
        } else {
          word += inner;
          i += 1;
        }
      }
      inWord = true;
      i += 1;
    } else if (ch === "\\") {
      const esc = command[i + 1];
      if (esc === undefined || esc === "\n") {
        return emptyFail();
      }
      word += esc;
      inWord = true;
      i += 2;
    } else if (ch === "$" || ch === "`") {
      return emptyFail();
    } else if (
      (ch === "&" && (command[i + 1] === ">" || command.slice(i, i + 3) === "&>>")) ||
      ch === ">" ||
      ch === "<" ||
      (/^[0-9]$/.test(ch) && !inWord && (command[i + 1] === ">" || command[i + 1] === "<"))
    ) {
      flushWord();
      const rest = command.slice(i);
      if (/^<<</.test(rest) || /^<</.test(rest)) {
        return emptyFail();
      }
      const streamMerge = /^(?:[0-9]?>&[0-9])(?=$|[\s;|&])/.exec(rest);
      if (streamMerge) {
        i += streamMerge[0].length;
        continue;
      }
      const redirOp = /^(?:&>>|&>|[0-9]?>>|[0-9]?>|<>|[0-9]?<)/.exec(rest);
      if (!redirOp) return emptyFail();
      tokens.push({ kind: "redir", op: redirOp[0] });
      i += redirOp[0].length;
    } else if (ch === "|" || ch === "&" || ch === ";") {
      flushWord();
      const two = command.slice(i, i + 2);
      if (ch === "&" && two !== "&&") {
        hasBackgroundAmp = true;
      }
      tokens.push({ kind: "sep" });
      i += two === "||" || two === "&&" ? 2 : 1;
    } else if ("(){}".includes(ch)) {
      return emptyFail();
    } else {
      word += ch;
      inWord = true;
      i += 1;
    }
  }
  flushWord();

  const segments: ParsedShellSegment[] = [];
  const argTargets: string[] = [];
  const redirectTargets: string[] = [];

  let currentWords: string[] = [];
  let currentRedirTargets: string[] = [];
  let currentRedirects: { op: string; target: string }[] = [];
  let pendingRedirOp: string | null = null;
  let hasEmptyChain = false;
  let lastWasSep = false;

  const commitSegment = (): boolean => {
    if (pendingRedirOp !== null) return false;
    if (currentWords.length === 0 && currentRedirects.length === 0) {
      hasEmptyChain = true;
      return true;
    }
    let startIdx = 0;
    while (
      startIdx < currentWords.length &&
      /^[A-Za-z_][A-Za-z0-9_]*=/.test(currentWords[startIdx] ?? "")
    ) {
      startIdx += 1;
    }
    const envAssignments = currentWords.slice(0, startIdx);
    const bin = currentWords[startIdx] ?? "";
    const args = currentWords.slice(startIdx + 1);
    for (const arg of args) {
      if (!arg.startsWith("-")) argTargets.push(arg);
    }
    for (const redir of currentRedirTargets) {
      redirectTargets.push(redir);
    }
    if (bin || currentRedirects.length > 0 || envAssignments.length > 0) {
      segments.push({
        bin,
        args,
        redirectTargets: currentRedirTargets,
        envAssignments,
        redirects: currentRedirects,
      });
    }
    currentWords = [];
    currentRedirTargets = [];
    currentRedirects = [];
    return true;
  };

  for (const tok of tokens) {
    if (tok.kind === "sep") {
      if (!commitSegment()) return emptyFail();
      lastWasSep = true;
      continue;
    }
    lastWasSep = false;
    if (tok.kind === "redir") {
      if (pendingRedirOp !== null) return emptyFail();
      pendingRedirOp = tok.op;
      continue;
    }
    if (pendingRedirOp !== null) {
      const op = pendingRedirOp;
      pendingRedirOp = null;
      currentRedirects.push({ op, target: tok.value });
      if (!HARMLESS_REDIRECT_DEVICES.has(tok.value)) {
        currentRedirTargets.push(tok.value);
      }
      continue;
    }
    currentWords.push(tok.value);
  }
  if (lastWasSep && currentWords.length === 0 && currentRedirects.length === 0) {
    hasEmptyChain = true;
  } else if (!commitSegment()) {
    return emptyFail();
  }
  return {
    ok: segments.length > 0,
    segments,
    argTargets,
    redirectTargets,
    hasBackgroundAmp,
    hasComment,
    hasEmptyChain,
  };
}

export interface CommandSnapshotTargetPlan {
  determinable: boolean;
  candidates: { path: string; includeIfMissing: boolean }[];
  reason?: string;
}

const FILE_MUTATING_SNAPSHOT_BINS = new Set([
  "touch",
  "cp",
  "mv",
  "ln",
  "install",
  "mkdir",
  "rmdir",
  "rm",
  "truncate",
  "tee",
  "chmod",
  "chown",
  "chgrp",
  "shred",
]);

const SNAPSHOT_WRAPPER_BINS = new Set([
  "env",
  "command",
  "nohup",
  "nice",
  "ionice",
  "time",
  "timeout",
  "stdbuf",
]);

const READONLY_SNAPSHOT_SAFE_BINS = new Set([
  "echo",
  "printf",
  "true",
  "false",
  "pwd",
  "whoami",
  "id",
  "uname",
  "nproc",
  "date",
  "hostname",
  "which",
  "whereis",
  "type",
  "ls",
  "dir",
  "vdir",
  "cat",
  "tac",
  "nl",
  "rev",
  "head",
  "tail",
  "stat",
  "file",
  "wc",
  "du",
  "df",
  "readlink",
  "realpath",
  "md5sum",
  "sha1sum",
  "sha256sum",
  "sha512sum",
  "cksum",
  "b2sum",
  "cut",
  "tr",
  "diff",
  "cmp",
  "sort",
  "uniq",
  "grep",
  "egrep",
  "fgrep",
  "rg",
]);

const GIT_READONLY_SUBCOMMANDS = new Set([
  "status",
  "log",
  "diff",
  "show",
  "branch",
  "tag",
  "rev-parse",
  "ls-files",
  "ls-tree",
  "describe",
  "shortlog",
  "blame",
  "grep",
  "remote",
]);

const TIMEOUT_DUR_RE =
  /^[+-]?(?:inf(?:inity)?[smhd]?|(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?[smhd]?|0x(?:[0-9a-f]+(?:\.[0-9a-f]*)?|\.[0-9a-f]+)(?:p[+-]?\d+)?[smhd]?)$/i;

function unwrapSegmentForSnapshot(
  bin: string,
  args: readonly string[],
): {
  ok: boolean;
  bin: string;
  args: string[];
  reason?: string;
} {
  let curBin = bin;
  let curArgs = [...args];
  for (let depth = 0; depth < 6; depth += 1) {
    const base = posix.basename(curBin.replace(/\\/g, "/")).replace(/\.exe$/i, "").toLowerCase();
    if (!SNAPSHOT_WRAPPER_BINS.has(base)) {
      return { ok: true, bin: base, args: curArgs };
    }
    let idx = 0;
    if (base === "env") {
      while (idx < curArgs.length) {
        const tok = curArgs[idx] ?? "";
        if (tok === "--") {
          idx += 1;
          break;
        }
        if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(tok)) {
          idx += 1;
          continue;
        }
        if (tok.startsWith("-") && tok !== "-") {
          if (tok === "-i" || tok === "-0" || tok === "-v" || tok === "--ignore-environment" || tok === "--null" || tok === "--debug") {
            idx += 1;
            continue;
          }
          if (tok === "-u" || tok === "--unset") {
            if (idx + 1 >= curArgs.length || !curArgs[idx + 1]) {
              return { ok: false, bin: base, args: curArgs, reason: `env "${tok}" missing value` };
            }
            idx += 2;
            continue;
          }
          if (/^--unset=.+$/.test(tok)) {
            idx += 1;
            continue;
          }
          if (/^-[i0v]+$/.test(tok)) {
            idx += 1;
            continue;
          }
          if (/^-[i0v]*u$/.test(tok)) {
            if (idx + 1 >= curArgs.length || !curArgs[idx + 1]) {
              return { ok: false, bin: base, args: curArgs, reason: `env "${tok}" missing value` };
            }
            idx += 2;
            continue;
          }
          return {
            ok: false,
            bin: base,
            args: curArgs,
            reason: `env flag "${tok}" cannot be deterministically snapshotted`,
          };
        }
        break;
      }
    } else if (base === "command") {
      while (idx < curArgs.length) {
        const tok = curArgs[idx] ?? "";
        if (tok === "--") {
          idx += 1;
          break;
        }
        if (tok === "-p") {
          idx += 1;
          continue;
        }
        if (tok.startsWith("-") && tok !== "-") {
          return { ok: false, bin: base, args: curArgs, reason: `command flag "${tok}" is unsupported for snapshotting` };
        }
        break;
      }
    } else if (base === "nohup") {
      while (idx < curArgs.length) {
        const tok = curArgs[idx] ?? "";
        if (tok === "--") {
          idx += 1;
          break;
        }
        if (tok.startsWith("-") && tok !== "-") {
          return { ok: false, bin: base, args: curArgs, reason: `nohup flag "${tok}" is unsupported for snapshotting` };
        }
        break;
      }
    } else if (base === "time") {
      while (idx < curArgs.length) {
        const tok = curArgs[idx] ?? "";
        if (tok === "--") {
          idx += 1;
          break;
        }
        if (tok === "-p" || tok === "--portability") {
          idx += 1;
          continue;
        }
        if (tok.startsWith("-") && tok !== "-") {
          return { ok: false, bin: base, args: curArgs, reason: `time flag "${tok}" is unsupported for snapshotting` };
        }
        break;
      }
    } else if (base === "nice") {
      while (idx < curArgs.length) {
        const tok = curArgs[idx] ?? "";
        if (tok === "--") {
          idx += 1;
          break;
        }
        if (tok === "-n" || tok === "--adjustment") {
          if (idx + 1 >= curArgs.length || !/^[+-]?\d+$/.test(curArgs[idx + 1] ?? "")) {
            return { ok: false, bin: base, args: curArgs, reason: `nice "${tok}" missing integer value` };
          }
          idx += 2;
          continue;
        }
        if (/^-n[+-]?\d+$/.test(tok) || /^--adjustment=[+-]?\d+$/.test(tok) || /^-\d+$/.test(tok)) {
          idx += 1;
          continue;
        }
        if (tok.startsWith("-") && tok !== "-") {
          return { ok: false, bin: base, args: curArgs, reason: `nice flag "${tok}" is unsupported for snapshotting` };
        }
        break;
      }
    } else if (base === "ionice") {
      while (idx < curArgs.length) {
        const tok = curArgs[idx] ?? "";
        if (tok === "--") {
          idx += 1;
          break;
        }
        if (tok === "-t" || tok === "--ignore") {
          idx += 1;
          continue;
        }
        if (tok === "-c" || tok === "-n" || tok === "--class" || tok === "--classdata") {
          if (idx + 1 >= curArgs.length) {
            return { ok: false, bin: base, args: curArgs, reason: `ionice "${tok}" missing value` };
          }
          idx += 2;
          continue;
        }
        if (/^--(?:class|classdata)=.+$/.test(tok) || /^-[cn]\d+$/.test(tok)) {
          idx += 1;
          continue;
        }
        if (tok.startsWith("-") && tok !== "-") {
          return { ok: false, bin: base, args: curArgs, reason: `ionice flag "${tok}" is unsupported for snapshotting` };
        }
        break;
      }
    } else if (base === "stdbuf") {
      while (idx < curArgs.length) {
        const tok = curArgs[idx] ?? "";
        if (tok === "--") {
          idx += 1;
          break;
        }
        if (tok === "-i" || tok === "-o" || tok === "-e" || tok === "--input" || tok === "--output" || tok === "--error") {
          if (idx + 1 >= curArgs.length) {
            return { ok: false, bin: base, args: curArgs, reason: `stdbuf "${tok}" missing value` };
          }
          idx += 2;
          continue;
        }
        if (/^--(?:input|output|error)=.+$/.test(tok) || /^-[ioe].+$/.test(tok)) {
          idx += 1;
          continue;
        }
        if (tok.startsWith("-") && tok !== "-") {
          return { ok: false, bin: base, args: curArgs, reason: `stdbuf flag "${tok}" is unsupported for snapshotting` };
        }
        break;
      }
    } else if (base === "timeout") {
      let sawDuration = false;
      while (idx < curArgs.length) {
        const tok = curArgs[idx] ?? "";
        if (tok === "--") {
          idx += 1;
          break;
        }
        if (tok === "-v" || tok === "--verbose" || tok === "--preserve-status" || tok === "--foreground") {
          idx += 1;
          continue;
        }
        if (tok === "-k" || tok === "-s" || tok === "--kill-after" || tok === "--signal") {
          if (idx + 1 >= curArgs.length) {
            return { ok: false, bin: base, args: curArgs, reason: `timeout "${tok}" missing value` };
          }
          idx += 2;
          continue;
        }
        if (/^--(?:kill-after|signal)=.+$/.test(tok)) {
          idx += 1;
          continue;
        }
        if (tok.startsWith("-") && tok !== "-") {
          return { ok: false, bin: base, args: curArgs, reason: `timeout flag "${tok}" is unsupported for snapshotting` };
        }
        if (!sawDuration && TIMEOUT_DUR_RE.test(tok)) {
          sawDuration = true;
          idx += 1;
          continue;
        }
        break;
      }
      if (!sawDuration && idx < curArgs.length && TIMEOUT_DUR_RE.test(curArgs[idx] ?? "")) {
        sawDuration = true;
        idx += 1;
      }
      if (!sawDuration) {
        return { ok: false, bin: base, args: curArgs, reason: "timeout missing determinable duration" };
      }
    }
    if (idx >= curArgs.length) {
      return { ok: false, bin: base, args: curArgs, reason: `wrapper "${base}" has no determinable target command` };
    }
    curBin = curArgs[idx] ?? "";
    curArgs = curArgs.slice(idx + 1);
  }
  return { ok: false, bin: curBin, args: curArgs, reason: "excessive wrapper nesting" };
}

function validateReadOnlyBinArgs(bin: string, args: readonly string[]): boolean {
  if (bin === "date") {
    return !args.some((a) => a === "-s" || a === "--set" || a.startsWith("--set="));
  }
  if (bin === "sort") {
    let pastDD = false;
    for (const a of args) {
      if (!pastDD && a === "--") {
        pastDD = true;
        continue;
      }
      if (!pastDD && a.startsWith("-") && a !== "-") {
        if (
          /^-[^-]*o/.test(a) ||
          /^--o(?:u(?:t(?:p(?:u(?:t)?)?)?)?)?(?:=|$)/.test(a) ||
          /^--co(?:m(?:p(?:r(?:e(?:s(?:s(?:-p(?:r(?:o(?:g(?:r(?:a(?:m)?)?)?)?)?)?)?)?)?)?)?)?)?(?:=|$)/.test(
            a,
          )
        ) {
          return false;
        }
      }
    }
    return true;
  }
  if (bin === "uniq") {
    let pastDD = false;
    let positionals = 0;
    for (let i = 0; i < args.length; i += 1) {
      const a = args[i] ?? "";
      if (!pastDD && a === "--") {
        pastDD = true;
        continue;
      }
      if (!pastDD && a.startsWith("-") && a !== "-") {
        if (["-f", "-s", "-w", "--skip-fields", "--skip-chars", "--check-chars"].includes(a)) {
          i += 1;
        }
        continue;
      }
      positionals += 1;
    }
    return positionals <= 1;
  }
  if (bin === "rg") {
    return !args.some((a) => a === "--pre" || a.startsWith("--pre="));
  }
  return true;
}

function isSafeGitReadOnlyArgs(args: readonly string[]): boolean {
  let idx = 0;
  while (idx < args.length) {
    const a = args[idx] ?? "";
    if (a === "-C") {
      if (!args[idx + 1]) return false;
      idx += 2;
      continue;
    }
    if (a.startsWith("-C") && a.length > 2) {
      idx += 1;
      continue;
    }
    if (
      [
        "--no-pager",
        "-P",
        "--paginate",
        "--no-optional-locks",
        "--literal-pathspecs",
        "--noglob-pathspecs",
        "--icase-pathspecs",
      ].includes(a)
    ) {
      idx += 1;
      continue;
    }
    if (a.startsWith("-")) {
      return false;
    }
    break;
  }
  const sub = (args[idx] ?? "").toLowerCase();
  if (!sub || !GIT_READONLY_SUBCOMMANDS.has(sub)) return false;
  const subArgs = args.slice(idx + 1);

  let hasListFlag = false;
  let positionalCount = 0;
  let pastDD = false;
  for (let i = 0; i < subArgs.length; i += 1) {
    const a = subArgs[i] ?? "";
    if (!pastDD && a === "--") {
      pastDD = true;
      continue;
    }
    if (!pastDD && a.startsWith("-") && a !== "-") {
      if (
        a === "-c" ||
        a.startsWith("-c") ||
        a === "-O" ||
        a.startsWith("-O") ||
        a === "--ext-diff" ||
        a === "--textconv" ||
        a === "--output" ||
        a.startsWith("--output=") ||
        a === "--exec" ||
        a.startsWith("--exec=") ||
        a === "--exec-path" ||
        a.startsWith("--exec-path=") ||
        a === "--config-env" ||
        a.startsWith("--config-env=") ||
        a === "--open-files-in-pager" ||
        a.startsWith("--open-files-in-pager=")
      ) {
        return false;
      }
      if (sub === "branch") {
        if (
          [
            "-d", "-D", "-m", "-M", "-c", "-C", "-f", "-t", "-u",
            "--force", "--delete", "--delete-merged", "--move", "--copy",
            "--edit-description", "--set-upstream-to", "--unset-upstream",
            "--track", "--no-track", "--create-reflog", "--no-list",
          ].includes(a) ||
          a.startsWith("--set-upstream-to=") ||
          a.startsWith("--delete-merged=") ||
          a.startsWith("--track=") ||
          (/^-[^-]/.test(a) && /[dDmMcCftu]/.test(a.slice(1)))
        ) {
          return false;
        }
        if (a === "-l" || a === "--list" || (/^-[alrviq]+$/.test(a) && a.includes("l"))) {
          hasListFlag = true;
        }
      } else if (sub === "tag") {
        if (a === "-l" || a === "--list") {
          hasListFlag = true;
        } else if (
          a === "-d" ||
          a === "--delete" ||
          a === "-a" ||
          a === "-s" ||
          a === "-u" ||
          a === "-f" ||
          a === "--force" ||
          a === "--sign" ||
          a === "--annotate" ||
          a === "-m" ||
          a === "-F" ||
          (/^-[^-]/.test(a) && /[dasufmF]/.test(a.slice(1)))
        ) {
          return false;
        }
      }
      continue;
    }
    positionalCount += 1;
    if (sub === "remote" && positionalCount === 1) {
      if (!["show", "get-url", "-v"].includes(a.toLowerCase())) return false;
    }
  }
  if (sub === "branch" && !hasListFlag && positionalCount > 0) return false;
  if (sub === "tag" && !hasListFlag && positionalCount > 0) return false;
  return true;
}

function extractFileMutatingTargets(
  bin: string,
  args: readonly string[],
): { determinable: boolean; targets: string[]; reason?: string } {
  const positionals: string[] = [];
  let pastDoubleDash = false;

  if (bin === "rm" || bin === "rmdir" || bin === "mkdir" || bin === "touch" || bin === "tee" || bin === "shred" || bin === "truncate") {
    for (let i = 0; i < args.length; i += 1) {
      const arg = args[i] ?? "";
      if (!pastDoubleDash && arg === "--") {
        pastDoubleDash = true;
        continue;
      }
      if (!pastDoubleDash && arg.startsWith("-") && arg !== "-") {
        if (bin === "rm") {
          if (
            /^-[fiIrRdv]+$/.test(arg) ||
            ["--force", "--interactive", "--recursive", "--dir", "--verbose", "--no-preserve-root", "--preserve-root", "--one-file-system"].includes(arg)
          ) {
            continue;
          }
          return { determinable: false, targets: [], reason: `rm flag "${arg}" is unsupported for snapshotting` };
        }
        if (bin === "rmdir") {
          if (arg === "-v" || arg === "--verbose" || arg === "--ignore-fail-on-non-empty") {
            continue;
          }
          return { determinable: false, targets: [], reason: `rmdir flag "${arg}" is unsupported for snapshotting` };
        }
        if (bin === "mkdir") {
          if (/^-[pv]+$/.test(arg) || arg === "--parents" || arg === "--verbose" || /^--mode=.+$/.test(arg)) {
            continue;
          }
          if (/^-[pv]*m$/.test(arg) || arg === "--mode") {
            if (i + 1 >= args.length) return { determinable: false, targets: [], reason: `mkdir "${arg}" missing mode` };
            i += 1;
            continue;
          }
          return { determinable: false, targets: [], reason: `mkdir flag "${arg}" is unsupported for snapshotting` };
        }
        if (bin === "touch") {
          if (/^-[acmh]+$/.test(arg) || ["--no-create", "--no-dereference"].includes(arg) || /^--(?:time|date|reference)=.+$/.test(arg)) {
            continue;
          }
          if (/^-[acmh]*[dtr]$/.test(arg) || arg === "--date" || arg === "--reference") {
            if (i + 1 >= args.length) return { determinable: false, targets: [], reason: `touch "${arg}" missing value` };
            i += 1;
            continue;
          }
          return { determinable: false, targets: [], reason: `touch flag "${arg}" is unsupported for snapshotting` };
        }
        if (bin === "tee") {
          if (/^-[aip]+$/.test(arg) || ["--append", "--ignore-interrupts", "--output-error"].includes(arg) || /^--output-error=.+$/.test(arg)) {
            continue;
          }
          return { determinable: false, targets: [], reason: `tee flag "${arg}" is unsupported for snapshotting` };
        }
        if (bin === "shred") {
          if (/^-[fuvzx]+$/.test(arg) || ["--force", "--verbose", "--zero", "--exact", "--remove"].includes(arg) || /^--(?:remove|iterations|size|random-source)=.+$/.test(arg)) {
            continue;
          }
          if (arg === "-n" || arg === "-s" || arg === "--iterations" || arg === "--size" || arg === "--random-source") {
            if (i + 1 >= args.length) return { determinable: false, targets: [], reason: `shred "${arg}" missing value` };
            i += 1;
            continue;
          }
          return { determinable: false, targets: [], reason: `shred flag "${arg}" is unsupported for snapshotting` };
        }
        if (bin === "truncate") {
          if (/^-[co]+$/.test(arg) || ["--no-create", "--io-blocks"].includes(arg) || /^--(?:size|reference)=.+$/.test(arg)) {
            continue;
          }
          if (arg === "-s" || arg === "--size" || arg === "-r" || arg === "--reference") {
            if (i + 1 >= args.length) return { determinable: false, targets: [], reason: `truncate "${arg}" missing value` };
            i += 1;
            continue;
          }
          return { determinable: false, targets: [], reason: `truncate flag "${arg}" is unsupported for snapshotting` };
        }
      }
      positionals.push(arg);
    }
    if (bin !== "tee" && positionals.length === 0) {
      return { determinable: false, targets: [], reason: `${bin} has no target paths` };
    }
    return { determinable: true, targets: positionals };
  }

  if (bin === "chmod" || bin === "chown" || bin === "chgrp") {
    let hasReference = false;
    let hasModeOrOwner = false;
    for (let i = 0; i < args.length; i += 1) {
      const arg = args[i] ?? "";
      if (!pastDoubleDash && arg === "--") {
        pastDoubleDash = true;
        continue;
      }
      if (!pastDoubleDash && arg.startsWith("-") && arg !== "-") {
        if (bin === "chmod" && !hasReference && !hasModeOrOwner && /^-[rwxXstugo]+$/.test(arg)) {
          hasModeOrOwner = true;
          continue;
        }
        if (arg.startsWith("--reference=")) {
          const val = arg.slice("--reference=".length);
          if (!val) return { determinable: false, targets: [], reason: `${bin} --reference= missing path` };
          hasReference = true;
          continue;
        }
        if (arg === "--reference") {
          const val = args[i + 1];
          if (!val) return { determinable: false, targets: [], reason: `${bin} --reference missing path` };
          hasReference = true;
          i += 1;
          continue;
        }
        if (bin !== "chmod" && (arg === "--from" || arg.startsWith("--from="))) {
          if (arg === "--from") {
            if (i + 1 >= args.length) return { determinable: false, targets: [], reason: `${bin} --from missing value` };
            i += 1;
          }
          continue;
        }
        const boolRe = bin === "chmod" ? /^-[cfvR]+$/ : /^-[cfvRhHLP]+$/;
        const longBools =
          bin === "chmod"
            ? ["--changes", "--silent", "--quiet", "--verbose", "--recursive", "--preserve-root", "--no-preserve-root"]
            : ["--changes", "--silent", "--quiet", "--verbose", "--recursive", "--no-dereference", "--dereference", "--preserve-root", "--no-preserve-root"];
        if (boolRe.test(arg) || longBools.includes(arg)) {
          continue;
        }
        return { determinable: false, targets: [], reason: `${bin} flag "${arg}" is unsupported for snapshotting` };
      }
      if (!hasReference && !hasModeOrOwner) {
        hasModeOrOwner = true;
        continue;
      }
      positionals.push(arg);
    }
    if (positionals.length === 0) {
      return { determinable: false, targets: [], reason: `${bin} has no determinable target paths` };
    }
    return { determinable: true, targets: positionals };
  }

  // cp, mv, ln, install
  let targetDir: string | null = null;
  let hasNoTargetDir = false;
  let isInstallDirMode = false;

  const allowedShortBool =
    bin === "cp"
      ? "afirRplsLPdHuvx"
      : bin === "mv"
        ? "finuv"
        : bin === "ln"
          ? "finsLPrv"
          : "CdDpsv";

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i] ?? "";
    if (!pastDoubleDash && arg === "--") {
      pastDoubleDash = true;
      continue;
    }
    if (!pastDoubleDash && arg.startsWith("-") && arg !== "-") {
      if (arg === "-T" || arg === "--no-target-directory") {
        hasNoTargetDir = true;
        continue;
      }
      if (arg.startsWith("--target-directory=")) {
        if (targetDir !== null) {
          return { determinable: false, targets: [], reason: `${bin} multiple target directories` };
        }
        const val = arg.slice("--target-directory=".length);
        if (!val) return { determinable: false, targets: [], reason: `${bin} --target-directory= empty` };
        targetDir = val;
        continue;
      }
      if (arg === "--target-directory" || arg === "-t") {
        if (targetDir !== null) {
          return { determinable: false, targets: [], reason: `${bin} multiple target directories` };
        }
        const val = args[i + 1];
        if (!val) return { determinable: false, targets: [], reason: `${bin} ${arg} missing directory` };
        targetDir = val;
        i += 1;
        continue;
      }
      if (arg.startsWith("-") && !arg.startsWith("--") && arg.length > 2) {
        const chars = arg.slice(1);
        const prefixChars = chars.slice(0, -1);
        const lastChar = chars[chars.length - 1] ?? "";
        if (
          lastChar === "t" &&
          [...prefixChars].every((ch) => allowedShortBool.includes(ch))
        ) {
          if (targetDir !== null) {
            return { determinable: false, targets: [], reason: `${bin} multiple target directories` };
          }
          const val = args[i + 1];
          if (!val) return { determinable: false, targets: [], reason: `${bin} ${arg} missing directory` };
          targetDir = val;
          if (bin === "install" && prefixChars.includes("d")) isInstallDirMode = true;
          i += 1;
          continue;
        }
      }
      if (bin === "install" && (arg === "-m" || arg === "-o" || arg === "-g" || arg === "--mode" || arg === "--owner" || arg === "--group" || arg === "--strip-program")) {
        if (i + 1 >= args.length) return { determinable: false, targets: [], reason: `install "${arg}" missing value` };
        i += 1;
        continue;
      }
      if (bin === "install" && /^--(?:mode|owner|group|strip-program)=.+$/.test(arg)) {
        continue;
      }
      if (
        (bin === "cp" &&
          (["--archive", "--force", "--interactive", "--no-clobber", "--recursive", "--preserve", "--link", "--symbolic-link", "--dereference", "--no-dereference", "--verbose", "--update", "--one-file-system", "--remove-destination", "--strip-trailing-slashes", "--reflink"].includes(arg) ||
            /^--(?:preserve|reflink|sparse)=.+$/.test(arg))) ||
        (bin === "mv" &&
          ["--force", "--interactive", "--no-clobber", "--update", "--verbose", "--strip-trailing-slashes"].includes(arg)) ||
        (bin === "ln" &&
          ["--force", "--interactive", "--no-dereference", "--symbolic", "--logical", "--physical", "--relative", "--verbose"].includes(arg)) ||
        (bin === "install" &&
          ["--compare", "--directory", "--preserve-timestamps", "--strip", "--verbose"].includes(arg))
      ) {
        if (bin === "install" && arg === "--directory") isInstallDirMode = true;
        continue;
      }
      if (arg.startsWith("-") && !arg.startsWith("--")) {
        const chars = arg.slice(1);
        if ([...chars].every((ch) => allowedShortBool.includes(ch))) {
          if (bin === "install" && chars.includes("d")) isInstallDirMode = true;
          continue;
        }
      }
      return { determinable: false, targets: [], reason: `${bin} flag "${arg}" alters target semantics or is unsupported` };
    }
    positionals.push(arg);
  }

  const resolveInDir = (dir: string, srcs: readonly string[]): string[] | null => {
    const dests: string[] = [];
    for (const src of srcs) {
      const cleaned = src.replace(/\\/g, "/").replace(/(?<!\/)\/+$/, "");
      const base = posix.basename(cleaned);
      if (!base || base === "." || base === "..") return null;
      dests.push(posix.join(dir, base));
    }
    return dests;
  };

  if (targetDir !== null) {
    if (hasNoTargetDir || isInstallDirMode || positionals.length === 0) {
      return { determinable: false, targets: [], reason: `${bin} target-directory arguments are ambiguous` };
    }
    const dests = resolveInDir(targetDir, positionals);
    if (!dests) {
      return { determinable: false, targets: [], reason: `${bin} source basename could not be resolved in target directory` };
    }
    return {
      determinable: true,
      targets: bin === "mv" ? [...positionals, ...dests] : dests,
    };
  }

  if (isInstallDirMode) {
    if (positionals.length === 0) {
      return { determinable: false, targets: [], reason: "install -d missing directory arguments" };
    }
    return { determinable: true, targets: positionals };
  }

  if (positionals.length < 2) {
    return { determinable: false, targets: [], reason: `${bin} requires source and destination` };
  }
  if (hasNoTargetDir && positionals.length !== 2) {
    return { determinable: false, targets: [], reason: `${bin} -T requires exactly two operands` };
  }
  if (positionals.length === 2) {
    const src = positionals[0] ?? "";
    const dst = positionals[1] ?? "";
    return {
      determinable: true,
      targets: bin === "mv" ? [src, dst] : [dst],
    };
  }
  const destDir = positionals[positionals.length - 1] ?? "";
  const srcs = positionals.slice(0, -1);
  const dests = resolveInDir(destDir, srcs);
  if (!dests) {
    return { determinable: false, targets: [], reason: `${bin} multi-source destination could not be resolved` };
  }
  return {
    determinable: true,
    targets: bin === "mv" ? [...srcs, ...dests] : dests,
  };
}

function isSafeSedInPlaceScript(script: string): boolean {
  if (!script || !script.trim()) return false;
  const n = script.length;
  let i = 0;
  let braceDepth = 0;
  let commandCount = 0;

  const skipSpaces = (): void => {
    while (i < n && (script[i] === " " || script[i] === "\t")) {
      i += 1;
    }
  };

  const skipDelimitedRegex = (delim: string): boolean => {
    let inBracket = false;
    let bracketStart = -1;
    while (i < n) {
      const ch = script[i] ?? "";
      if (ch === "\n" || ch === "\r") return false;
      if (inBracket) {
        if (ch === "[" && (script[i + 1] === ":" || script[i + 1] === "." || script[i + 1] === "=")) {
          const marker = script[i + 1];
          i += 2;
          let closedPosix = false;
          while (i < n) {
            const subCh = script[i] ?? "";
            if (subCh === "\n" || subCh === "\r") return false;
            if (subCh === marker && script[i + 1] === "]") {
              i += 2;
              closedPosix = true;
              break;
            }
            i += 1;
          }
          if (!closedPosix) return false;
          continue;
        }
        const minCloseIdx = bracketStart + (script[bracketStart + 1] === "^" ? 2 : 1);
        if (ch === "]" && i > minCloseIdx) {
          inBracket = false;
        }
        i += 1;
        continue;
      }
      if (ch === "\\") {
        if (i + 1 >= n) return false;
        i += 2;
        continue;
      }
      if (ch === delim) {
        i += 1;
        return true;
      }
      if (ch === "[") {
        inBracket = true;
        bracketStart = i;
      }
      i += 1;
    }
    return false;
  };

  const skipDelimitedReplacement = (delim: string): boolean => {
    while (i < n) {
      const ch = script[i] ?? "";
      if (ch === "\\") {
        if (i + 1 >= n) return false;
        i += 2;
        continue;
      }
      if (ch === "\n" || ch === "\r") return false;
      if (ch === delim) {
        i += 1;
        return true;
      }
      i += 1;
    }
    return false;
  };

  const consumeOneAddress = (): true | null | false => {
    skipSpaces();
    if (i >= n) return null;
    const ch = script[i] ?? "";
    if (ch === "$") {
      i += 1;
      return true;
    }
    if (ch >= "0" && ch <= "9") {
      while (i < n && (script[i] ?? "") >= "0" && (script[i] ?? "") <= "9") i += 1;
      if (script[i] === "~" && (script[i + 1] ?? "") >= "0" && (script[i + 1] ?? "") <= "9") {
        i += 1;
        while (i < n && (script[i] ?? "") >= "0" && (script[i] ?? "") <= "9") i += 1;
      }
      return true;
    }
    if (ch === "/") {
      i += 1;
      if (!skipDelimitedRegex("/")) return false;
      while (i < n && (script[i] === "I" || script[i] === "M")) i += 1;
      return true;
    }
    if (ch === "\\") {
      const delim = script[i + 1];
      if (!delim || delim === "\n" || delim === "\r") return false;
      i += 2;
      if (!skipDelimitedRegex(delim)) return false;
      while (i < n && (script[i] === "I" || script[i] === "M")) i += 1;
      return true;
    }
    return null;
  };

  const atCommandBoundary = (): boolean => {
    skipSpaces();
    if (i >= n) return true;
    const ch = script[i] ?? "";
    return ch === ";" || ch === "\n" || ch === "\r" || ch === "}" || ch === "#";
  };

  while (i < n) {
    while (i < n) {
      const ch = script[i] ?? "";
      if (ch === " " || ch === "\t" || ch === ";" || ch === "\n" || ch === "\r") {
        i += 1;
        continue;
      }
      break;
    }
    if (i >= n) break;
    if (script[i] === "#") {
      while (i < n && script[i] !== "\n" && script[i] !== "\r") i += 1;
      continue;
    }
    if (script[i] === "}") {
      if (braceDepth <= 0) return false;
      braceDepth -= 1;
      i += 1;
      continue;
    }

    const addr1 = consumeOneAddress();
    if (addr1 === false) return false;
    if (addr1 === true) {
      skipSpaces();
      if (script[i] === ",") {
        i += 1;
        skipSpaces();
        if (
          (script[i] === "+" || script[i] === "~") &&
          (script[i + 1] ?? "") >= "0" &&
          (script[i + 1] ?? "") <= "9"
        ) {
          i += 1;
          while (i < n && (script[i] ?? "") >= "0" && (script[i] ?? "") <= "9") i += 1;
        } else {
          const addr2 = consumeOneAddress();
          if (addr2 !== true) return false;
        }
      }
    }
    skipSpaces();
    while (i < n && script[i] === "!") {
      i += 1;
      skipSpaces();
    }
    if (i >= n) return false;

    const cmd = script[i] ?? "";
    if (cmd === "{") {
      braceDepth += 1;
      i += 1;
      continue;
    }
    if (cmd === "s") {
      i += 1;
      const delim = script[i];
      if (!delim || delim === "\n" || delim === "\r" || delim === "\\") return false;
      i += 1;
      if (!skipDelimitedRegex(delim)) return false;
      if (!skipDelimitedReplacement(delim)) return false;
      while (i < n && /[gpImMi0-9]/.test(script[i] ?? "")) {
        i += 1;
      }
      if (!atCommandBoundary()) return false;
      commandCount += 1;
      continue;
    }
    if (cmd === "y") {
      i += 1;
      const delim = script[i];
      if (!delim || delim === "\n" || delim === "\r" || delim === "\\") return false;
      i += 1;
      if (!skipDelimitedReplacement(delim)) return false;
      if (!skipDelimitedReplacement(delim)) return false;
      if (!atCommandBoundary()) return false;
      commandCount += 1;
      continue;
    }
    if ("dDpPgGhHnNx=z".includes(cmd)) {
      i += 1;
      if (!atCommandBoundary()) return false;
      commandCount += 1;
      continue;
    }
    return false;
  }

  return braceDepth === 0 && commandCount > 0;
}

function extractSedInPlaceTargets(args: readonly string[]): {
  determinable: boolean;
  targets: { path: string; includeIfMissing: boolean }[];
  reason?: string;
} {
  const fileArgs: string[] = [];
  const scripts: string[] = [];
  let hasInPlace = false;
  let inPlaceSuffix = "";
  let hasExplicitScriptFlag = false;
  let pastDoubleDash = false;
  let skippedInlineScript = false;

  const isValidBackupSuffix = (suffix: string): boolean => {
    if (!suffix) return true;
    return (
      !suffix.includes("/") &&
      !suffix.includes("\\") &&
      !suffix.includes("..") &&
      !suffix.includes("=") &&
      !/[\r\n]/.test(suffix)
    );
  };

  // Pre-scan args up to `--` to detect -e/--expression/-f/--file anywhere before `--`.
  // If any positional operand precedes -e/--expression, fail closed because GNU sed and
  // BSD sed diverge on positional-before-`-e` option parsing (GNU edits the positional!).
  let seenPositionalBeforeScriptFlag = false;
  let preHasExplicitScriptFlag = false;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i] ?? "";
    if (arg === "--") break;
    if (arg.startsWith("-") && arg !== "-") {
      if (
        arg === "-f" ||
        arg === "--file" ||
        arg.startsWith("--file=") ||
        (!arg.startsWith("--") && /^-[nErszucb]*f/.test(arg))
      ) {
        return {
          determinable: false,
          targets: [],
          reason: "sed -f external script files cannot be deterministically snapshotted",
        };
      }
      if (!arg.startsWith("--")) {
        const bundleInPlace = /^-([nErszucb]*)i(.*)$/.exec(arg);
        if (bundleInPlace) {
          if (bundleInPlace[2] === "f") {
            return {
              determinable: false,
              targets: [],
              reason: "sed -f external script files cannot be deterministically snapshotted",
            };
          }
          continue;
        }
      }
      if (
        arg === "-e" ||
        arg === "--expression" ||
        arg.startsWith("--expression=") ||
        (!arg.startsWith("--") && /^-[nErszucb]*e/.test(arg))
      ) {
        if (seenPositionalBeforeScriptFlag) {
          return {
            determinable: false,
            targets: [],
            reason: "sed positional operand precedes -e/--expression; option parsing is ambiguous",
          };
        }
        preHasExplicitScriptFlag = true;
        if (arg === "-e" || arg === "--expression" || /^-[nErszucb]*e$/.test(arg)) {
          i += 1;
        }
        continue;
      }
      if (arg === "-l" || arg === "--line-length") {
        i += 1;
        continue;
      }
      continue;
    }
    if (!preHasExplicitScriptFlag) {
      seenPositionalBeforeScriptFlag = true;
    }
  }

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i] ?? "";
    if (!pastDoubleDash && arg === "--") {
      pastDoubleDash = true;
      continue;
    }
    if (!pastDoubleDash && arg.startsWith("-") && arg !== "-") {
      if (arg === "-i") {
        // Guard against BSD `sed -i ''` vs GNU `sed -i` ambiguity
        if (args[i + 1] === "") {
          return { determinable: false, targets: [], reason: "sed -i '' backup suffix form is ambiguous" };
        }
        hasInPlace = true;
        continue;
      }
      if (arg === "--in-place") {
        hasInPlace = true;
        continue;
      }
      if (arg.startsWith("--in-place=")) {
        const suffix = arg.slice("--in-place=".length);
        if (!isValidBackupSuffix(suffix)) {
          return { determinable: false, targets: [], reason: `sed backup suffix "${suffix}" is unsafe` };
        }
        hasInPlace = true;
        inPlaceSuffix = suffix;
        continue;
      }
      if (arg === "-f" || arg === "--file" || arg.startsWith("--file=")) {
        return {
          determinable: false,
          targets: [],
          reason: "sed -f external script files cannot be deterministically snapshotted",
        };
      }
      if (arg === "-e" || arg === "--expression") {
        if (i + 1 >= args.length) {
          return { determinable: false, targets: [], reason: `sed "${arg}" missing argument` };
        }
        hasExplicitScriptFlag = true;
        scripts.push(args[i + 1] ?? "");
        i += 1;
        continue;
      }
      if (arg.startsWith("--expression=")) {
        const val = arg.slice("--expression=".length);
        if (!val) {
          return { determinable: false, targets: [], reason: `sed "${arg}" missing argument` };
        }
        hasExplicitScriptFlag = true;
        scripts.push(val);
        continue;
      }
      if (arg === "-l" || arg === "--line-length") {
        if (i + 1 >= args.length) {
          return { determinable: false, targets: [], reason: `sed "${arg}" missing value` };
        }
        i += 1;
        continue;
      }
      if (/^--line-length=\d+$/.test(arg)) {
        continue;
      }
      if (
        [
          "--quiet",
          "--silent",
          "--regexp-extended",
          "--separate",
          "--null-data",
          "--unbuffered",
          "--posix",
          "--sandbox",
          "--binary",
          "--copy",
          "--follow-symlinks",
        ].includes(arg)
      ) {
        continue;
      }
      if (!arg.startsWith("--")) {
        if (/^-[nErszucb]*f/.test(arg)) {
          return {
            determinable: false,
            targets: [],
            reason: "sed -f external script files cannot be deterministically snapshotted",
          };
        }
        const bundleInPlace = /^-([nErszucb]*)i(.*)$/.exec(arg);
        if (bundleInPlace) {
          const suffix = bundleInPlace[2] ?? "";
          if (suffix === "f" || !isValidBackupSuffix(suffix)) {
            return { determinable: false, targets: [], reason: `sed backup suffix "${suffix}" is unsafe` };
          }
          if (!suffix && args[i + 1] === "") {
            return { determinable: false, targets: [], reason: "sed -i '' backup suffix form is ambiguous" };
          }
          hasInPlace = true;
          inPlaceSuffix = suffix;
          continue;
        }
        if (/^-[nErszucb]+$/.test(arg)) {
          continue;
        }
        if (/^-[nErszucb]*e$/.test(arg)) {
          if (i + 1 >= args.length) {
            return { determinable: false, targets: [], reason: `sed "${arg}" missing argument` };
          }
          hasExplicitScriptFlag = true;
          scripts.push(args[i + 1] ?? "");
          i += 1;
          continue;
        }
        const attachedExpr = /^-[nErszucb]*e(.+)$/.exec(arg);
        if (attachedExpr) {
          hasExplicitScriptFlag = true;
          scripts.push(attachedExpr[1] ?? "");
          continue;
        }
      }
      return { determinable: false, targets: [], reason: `sed flag "${arg}" is unsupported for snapshotting` };
    }
    if (!hasExplicitScriptFlag && !skippedInlineScript) {
      skippedInlineScript = true;
      scripts.push(arg);
      continue;
    }
    fileArgs.push(arg);
  }
  if (!hasInPlace) {
    return { determinable: false, targets: [], reason: "non-in-place sed may write via script commands" };
  }
  if (scripts.length === 0 || scripts.some((s) => !isSafeSedInPlaceScript(s))) {
    return {
      determinable: false,
      targets: [],
      reason: "sed -i script may write files, read external files, or execute commands",
    };
  }
  if (fileArgs.length === 0) {
    return { determinable: false, targets: [], reason: "sed -i target files could not be determined" };
  }
  const targets: { path: string; includeIfMissing: boolean }[] = [];
  for (const file of fileArgs) {
    targets.push({ path: file, includeIfMissing: false });
    if (inPlaceSuffix) {
      targets.push({ path: `${file}${inPlaceSuffix}`, includeIfMissing: true });
    }
  }
  return { determinable: true, targets };
}

const DD_OPERAND_PREFIXES = [
  "if=",
  "of=",
  "bs=",
  "ibs=",
  "obs=",
  "cbs=",
  "skip=",
  "iseek=",
  "seek=",
  "oseek=",
  "count=",
  "conv=",
  "iflag=",
  "oflag=",
  "status=",
];

/**
 * Analyzes a shell command to determine whether its mutated filesystem targets can
 * be reliably enumerated ahead of time for pre-change snapshotting (F02).
 *
 * Uses a strict explicit allowlist: any segment not recognized as a safe read-only
 * command or an enumerable file-mutating command fails closed (`determinable: false`).
 */
export function analyzeCommandSnapshotTargets(
  command: string,
  windows: boolean = process.platform === "win32",
): CommandSnapshotTargetPlan {
  const trimmed = command.trim();
  if (!trimmed || trimmed.includes("\0")) {
    return { determinable: false, candidates: [], reason: "empty or invalid shell command" };
  }
  if (hasShellExpansion(command, windows)) {
    return {
      determinable: false,
      candidates: [],
      reason: "shell expansion, variables, or globs prevent determining target paths ahead of time",
    };
  }
  const found = new SnapshotTargets();
  const posixUnknown = addPosixReadingTargets(command, found, windows);
  if (posixUnknown !== null) {
    return { determinable: false, candidates: [], reason: posixUnknown.reason };
  }
  if (windows) {
    // cmd.exe runs the line on Windows. The POSIX reading's files are kept as well: a copy of a
    // file the line does not change costs only the copy, and so whichever reading a program
    // follows, every file it changes has one.
    const cmdUnknown = addCmdReadingTargets(command, found);
    if (cmdUnknown !== null) {
      return {
        determinable: false,
        candidates: [],
        reason: `cmd.exe, which runs commands on Windows, reads this line in a way not followed here (${cmdUnknown.reason ?? "unknown"}), so its target paths cannot be determined ahead of time`,
      };
    }
    for (const { path } of found.candidates) {
      // Looking one up reaches out to that machine (see `isNetworkPath`).
      if (isNetworkPath(path, "win32")) {
        return {
          determinable: false,
          candidates: [],
          reason: "a target is on another machine, and is not copied for undo",
        };
      }
      // Git's own programs read a path from / through a mount table of their own (/c/ is C:\,
      // /tmp a folder of theirs), not as the folder at the top of this drive it names here.
      if (path.startsWith("/")) {
        return {
          determinable: false,
          candidates: [],
          reason: "a target is a path from /, which Git's own programs read by their own mounts",
        };
      }
      if (WINDOWS_DEVICE_NAME.test(path)) {
        return {
          determinable: false,
          candidates: [],
          reason: "a target is a Windows device name (CON, NUL, COM1 and the like), not a file",
        };
      }
    }
  }
  if (found.candidates.length === 0) {
    return {
      determinable: false,
      candidates: [],
      reason: "no target paths could be determined ahead of time",
    };
  }
  return { determinable: true, candidates: found.candidates };
}

/** A path to keep an undo copy of, and whether to note it when it is not there yet. */
interface SnapshotTarget {
  path: string;
  includeIfMissing: boolean;
}

/** Targets worked out, or why they cannot be. */
type TargetsOrReason =
  { targets: SnapshotTarget[]; reason?: never } | { reason: string | undefined };

/** The targets of a line, once each, in the order first named. */
class SnapshotTargets {
  readonly candidates: SnapshotTarget[] = [];
  private readonly seen = new Set<string>();

  /** Adds a target; false, adding nothing, for one holding a line break. */
  add(path: string, includeIfMissing: boolean): boolean {
    if (!path) return true;
    if (/[\r\n]/.test(path)) return false;
    const key = `${path}\u0000${includeIfMissing ? "1" : "0"}`;
    if (this.seen.has(key)) return true;
    this.seen.add(key);
    this.candidates.push({ path, includeIfMissing });
    return true;
  }
}

/** Why a reading's targets cannot be determined; null when they were all added. */
type NotDetermined = { reason: string | undefined } | null;

const CONTROL_CHAR: NotDetermined = {
  reason: "Target path contains newline or carriage return; cannot deterministically snapshot.",
};

/**
 * Adds to `found` the files a line changes as a POSIX shell reads it (where her commands run,
 * except on Windows). On Windows (`windows`) `NUL` is the device that swallows output, never
 * a file a redirection makes.
 */
function addPosixReadingTargets(
  command: string,
  found: SnapshotTargets,
  windows: boolean,
): NotDetermined {
  const parsed = extractShellCommandCandidates(command);
  if (!parsed.ok || parsed.hasBackgroundAmp || parsed.hasComment || parsed.hasEmptyChain) {
    return {
      reason: "complex or unparseable shell syntax prevents determining target paths ahead of time",
    };
  }
  for (const redir of parsed.redirectTargets) {
    if (/^~[^/\\]/.test(redir)) {
      return { reason: "other-user home redirection cannot be deterministically snapshotted" };
    }
    if (windows && /^nul$/i.test(redir)) continue;
    if (!found.add(redir, true)) return CONTROL_CHAR;
  }
  for (const seg of parsed.segments) {
    if (seg.args.some((a) => /^~[^/\\]/.test(a))) {
      return { reason: "other-user home argument cannot be deterministically snapshotted" };
    }
    if (!seg.bin) {
      if (seg.redirects.length === 0) return { reason: "no target command or redirection" };
      continue;
    }
    const plan = commandTargets(seg.bin, seg.args, false);
    if (!("targets" in plan)) return plan;
    for (const target of plan.targets) {
      if (!found.add(target.path, target.includeIfMissing)) return CONTROL_CHAR;
    }
  }
  return null;
}

/**
 * Adds to `found` the files a line changes as cmd.exe reads it, which runs her commands on
 * Windows (`cmdSegments`): the files it redirects to, what its own commands change, and what
 * each program it starts changes by the words it splits its text into. That split is the
 * Windows one (CommandLineToArgvW, as `cmdSegments` gives the words) or, for Git's own tools,
 * `msysArgv`'s, and a program may be either, so the files of both are added.
 */
function addCmdReadingTargets(command: string, found: SnapshotTargets): NotDetermined {
  const segments = cmdSegments(command);
  if (segments === null) {
    return { reason: "^ % ! ( ), a line break, a quote left open or a backslash before a quote" };
  }
  for (const { words, redirects, text } of segments) {
    // Every file it names, a file read with `<` among them: copying one changes nothing.
    for (const { target } of redirects) {
      if (/^nul$/i.test(target)) continue;
      if (HARMLESS_REDIRECT_DEVICES.has(target)) {
        return { reason: `${target} is a file at the top of the drive there` };
      }
      if (target.startsWith("~")) return { reason: "it expands no ~" };
      if (!found.add(target, true)) return CONTROL_CHAR;
    }
    const [bin = "", ...args] = words;
    // A path, or a name with signs cmd.exe reads by rules of its own (`@rm`, `;copy\..\rm`).
    if (!/^[A-Za-z0-9_][A-Za-z0-9_.+-]*$/.test(bin)) {
      return { reason: `the program "${bin}" is looked up by rules not followed here` };
    }
    const own = bin.toLowerCase();
    if (CMD_OWN_CHANGING_NO_FILE.has(own)) continue;
    // Nothing expands `~` in cmd.exe; Git's programs expand it themselves.
    if (args.some((arg) => arg.startsWith("~"))) return { reason: "it expands no ~" };
    if (CMD_OWN_FOLDER_COMMANDS.has(own)) {
      const plan = cmdOwnFolderTargets(own, args);
      if (!("targets" in plan)) return plan;
      for (const target of plan.targets) {
        if (!found.add(target.path, target.includeIfMissing)) return CONTROL_CHAR;
      }
      continue;
    }
    if (CMD_OWN_COMMAND.test(bin)) return { reason: `it runs its own command for "${bin}"` };
    const msys = msysArgv(text);
    if (msys === null) {
      return {
        reason: "Git's own programs read a quote left open, a glob, ~ or @file in their words",
      };
    }
    for (const variant of [args, msys.slice(1)]) {
      const plan = commandTargets(bin, variant, true);
      if (!("targets" in plan)) return plan;
      for (const target of plan.targets) {
        if (!found.add(target.path, target.includeIfMissing)) return CONTROL_CHAR;
      }
    }
  }
  return null;
}

/**
 * The files one command changes (after `env`, `nice` and the like), by the rules of the GNU
 * tools, git, sed and dd; none for a command that only looks. On Windows (`windows`), the
 * `sort` found first on the search path is Windows' own, which writes the file after `/o`.
 */
function commandTargets(
  rawBin: string,
  rawArgs: readonly string[],
  windows: boolean,
): TargetsOrReason {
  const unwrapped = unwrapSegmentForSnapshot(rawBin, rawArgs);
  if (!unwrapped.ok) return { reason: unwrapped.reason };
  const { bin, args } = unwrapped;
  if (bin === "git") {
    if (!isSafeGitReadOnlyArgs(args)) {
      return { reason: "git command modifies repository internals or uses unsupported options" };
    }
    return { targets: [] };
  }
  if (bin === "sed") {
    const sedPlan = extractSedInPlaceTargets(args);
    if (!sedPlan.determinable) {
      return { reason: sedPlan.reason ?? "sed -i target files could not be determined" };
    }
    return { targets: sedPlan.targets };
  }
  if (bin === "dd") {
    let ofPath = "";
    for (const a of args) {
      if (!DD_OPERAND_PREFIXES.some((p) => a.startsWith(p))) {
        return { reason: `dd operand "${a}" is unsupported for snapshotting` };
      }
      if (a.startsWith("of=")) {
        if (ofPath) return { reason: "dd has multiple of= operands" };
        ofPath = a.slice(3);
      }
    }
    if (
      !ofPath ||
      ofPath.startsWith("/dev/") ||
      (isAbsolute(ofPath) && ofPath.startsWith("/dev/"))
    ) {
      return { reason: "dd destination path is missing or targets a device" };
    }
    return { targets: [{ path: ofPath, includeIfMissing: true }] };
  }
  if (FILE_MUTATING_SNAPSHOT_BINS.has(bin)) {
    const plan = extractFileMutatingTargets(bin, args);
    if (!plan.determinable) {
      return { reason: plan.reason ?? `${bin} targets could not be determined` };
    }
    return { targets: plan.targets.map((path) => ({ path, includeIfMissing: true })) };
  }
  if (READONLY_SNAPSHOT_SAFE_BINS.has(bin) && validateReadOnlyBinArgs(bin, args)) {
    if (windows && bin === "sort" && args.some((arg) => arg.startsWith("/"))) {
      return { reason: "Windows' own sort, found first, writes the file after /o" };
    }
    return { targets: [] };
  }
  return { reason: `command "${bin}" is not in the deterministic snapshot allowlist` };
}

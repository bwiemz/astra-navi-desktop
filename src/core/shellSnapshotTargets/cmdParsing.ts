import type { CmdSegment, SnapshotTarget, TargetsOrReason } from "./types.ts";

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
export function cmdSegmentsImpl(command: string): CmdSegment[] | null {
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
export function msysArgv(text: string): string[] | null {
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
export const CMD_OWN_COMMAND =
  /^(?:assoc|break|call|cd|chdir|cls|color|copy|date|del|dir|dpath|echo|endlocal|erase|exit|for|ftype|goto|if|keys|md|mkdir|mklink|move|path|pause|popd|prompt|pushd|rd|rem|ren|rename|rmdir|set|setlocal|shift|start|time|title|type|ver|verify|vol)(?![A-Za-z0-9_-])/i;

/** cmd.exe's own commands that change no file whatever their words (`date`, `time`: the clock). */
export const CMD_OWN_CHANGING_NO_FILE = new Set(["echo", "type", "dir", "date", "time"]);

/** cmd.exe's own commands that make or remove folders. */
export const CMD_OWN_FOLDER_COMMANDS = new Set(["mkdir", "md", "rmdir", "rd"]);

/**
 * The folders cmd.exe's own mkdir or rmdir (`name`) may make or remove for its words: each word
 * as a path, and every folder above it in the name. cmd.exe takes `/` for a switch, so it may read
 * `a/b` as the path a/b, or as a with a switch b that it refuses or ignores; those two cover
 * either reading, and mkdir makes the folders above as it goes. mkdir has no switches. A word
 * cmd.exe may read as rmdir's /s (remove the whole tree) or /q is not followed, nor are `,` `;`
 * and `=`, which it takes between names.
 */
export function cmdOwnFolderTargets(name: string, args: readonly string[]): TargetsOrReason {
  const remove = name === "rmdir" || name === "rd";
  const targets: SnapshotTarget[] = [];
  const folder = (path: string): SnapshotTarget => ({
    path,
    includeIfMissing: true,
    way: "itself",
    ...(remove ? {} : { onlyNew: true }),
  });
  for (const arg of args) {
    if (/[,;=]/.test(arg)) {
      return { reason: `cmd.exe's own ${name} takes , ; and = between names` };
    }
    const switches = arg.split("/").slice(1);
    if (remove && switches.some((part) => /^[sq]/i.test(part))) {
      return { reason: `cmd.exe's own ${name} may read /s in "${arg}" as removing a whole tree` };
    }
    targets.push(folder(arg));
    for (let at = 1; at < arg.length; at += 1) {
      const above = arg.slice(0, at);
      // A drive alone (`C:`) names the folder cmd.exe is in there, not a folder in the name.
      if ((arg[at] === "/" || arg[at] === "\\") && !/^[A-Za-z]:$/.test(above)) {
        targets.push(folder(above));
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
export const WINDOWS_DEVICE_NAME =
  /(?:^|[\\/])(?:con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³]|conin\$|conout\$|clock\$)(?:\.[^\\/]*)?[. ]*:?$/i;

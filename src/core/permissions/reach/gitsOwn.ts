import { basename, dirname, join } from "node:path";
import { lookUp } from "./onDisk.ts";
import { ANY, hasMark, takingOf, type Target } from "./operands.ts";

/**
 * Whether a command may change what git goes by: its index, `HEAD`, what a branch is on, or its
 * whole folder. What git says of a repository before that is not what it says after it.
 */

const IN_GITS_FOLDER = /\.git(?![\w.-])/i;
/** Names in git's folder that say which files it has, for one that is not called `.git`. */
const OF_GITS =
  /^(?:index|HEAD|[A-Z]+_HEAD|refs|heads|packed-refs|reftable|objects|pack|info|exclude|grafts|alternates|shallow|config|commondir)$/;
/** How many folders up from such a name it is looked for the folder that is git's. */
const MOST_ABOVE = 4;

/** Programs that read what they are given, or its name, and change nothing. */
const ONLY_LOOKING: ReadonlySet<string> = new Set([
  "cat", "tac", "head", "tail", "less", "more", "wc", "nl", "strings", "hexdump", "hd", "od",
  "base64", "base32", "md5sum", "sha1sum", "sha224sum", "sha256sum", "sha384sum", "sha512sum",
  "shasum", "cksum", "b2sum", "sum", "stat", "file", "cut", "paste", "join", "comm", "diff", "cmp",
  "colordiff", "jq", "bat", "batcat", "column", "fold", "fmt", "pr", "rev", "expand", "zcat",
  "bzcat", "xzcat", "zstdcat", "grep", "egrep", "fgrep", "rgrep", "ugrep", "rg", "ag", "ack", "ls",
  "dir", "tree", "du", "echo", "printf", "pwd", "test", "[", "[[", "dirname", "basename",
  "realpath", "readlink", "which", "type", "date", "whoami", "uname", "sleep", "cd", "chdir",
]); // prettier-ignore

export function onlyLooks(verb: string): boolean {
  return ONLY_LOOKING.has(verb);
}

/** Whether a folder is git's own, or in it. */
export function isGitsFolder(path: string): boolean {
  return IN_GITS_FOLDER.test(path);
}

/** Whether a text a program is given has a path into git's folder in it, and no address. */
export function namesGits(text: string): boolean {
  if (!IN_GITS_FOLDER.test(text)) return false;
  return text
    .split(/[\s'"`]+/)
    .some((word) => IN_GITS_FOLDER.test(word) && !/:\/\/|^[\w.+-]+@[\w.-]+:/.test(word));
}

/** Whether a name on the line may be that of one of git's files, by where it is. */
export function mayBeGits(word: string, { path, rest }: Target, spend: () => void): boolean {
  if (rest.length > 0) {
    // Of a word nothing is known of it is not assumed; of its last name it may be.
    if (rest[0]?.startsWith(ANY)) return !hasMark(basename(word)) && OF_GITS.test(basename(word));
    return takingOf(rest, { whole: true }, true)([".git", "index"], false) !== "no";
  }
  let at = path;
  for (let count = 0; count < MOST_ABOVE && OF_GITS.test(basename(at)); count += 1) {
    at = dirname(at);
    spend();
    if (lookUp(join(at, "HEAD")) === "file" && lookUp(join(at, "objects")) === "folder")
      return true;
  }
  return false;
}

/** Tests of `find` that name what it finds. */
const FIND_NAME = /^-i?(?:name|path|wholename|regex)$/;
const OWN_NAMES = [".git", "index", "HEAD", "packed-refs", "refs", "objects", "a.idx", "a.pack"];

/** Whether `find` or `fd` does something with what it finds that need not be only looking. */
export function actsOnFound(args: readonly string[], verbOf: (name: string) => string): boolean {
  return args.some(
    (arg, i) =>
      /^-(?:delete$|fprint|fls$)/.test(arg) ||
      (/^(?:-(?:exec|ok)(?:dir)?|-\w*[xX]|--exec(?:-batch)?)$/.test(arg) &&
        !onlyLooks(verbOf(args[i + 1] ?? ""))),
  );
}

/** Whether what `find` or `fd` finds can be one of git's files, going by the names it is told. */
export function mayFindGits(verb: string, args: readonly string[]): boolean {
  if (args.some(namesGits)) return true;
  if (verb !== "find") {
    // It passes by what is hidden unless it is told not to.
    const goesInto = args.some((arg) => /^(?:-[a-zA-Z]*[Hu]|--hidden|--unrestricted)/.test(arg));
    return goesInto && args.some((arg) => !arg.startsWith("-") && mayFit(arg));
  }
  const names = args.filter((_, i) => FIND_NAME.test(args[i - 1] ?? ""));
  return names.length === 0 || names.some(mayFit);
}

/** Whether a pattern of `find` may fit one of the names above. */
function mayFit(pattern: string): boolean {
  if (hasMark(pattern) || /[[\\(|]/.test(pattern) || pattern.length > 200) return true;
  const name = pattern.split("/").at(-1) ?? "";
  const literal = name.split(/[*?]+/).filter(Boolean);
  return OWN_NAMES.some((own) => {
    let at = 0;
    return literal.every((part) => {
      const found = own.toLowerCase().indexOf(part.toLowerCase(), at);
      at = found + part.length;
      return found !== -1;
    });
  });
}

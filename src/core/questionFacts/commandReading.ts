import { posix } from "node:path";
import { isReadOnlyWords } from "../shell.ts";
import {
  FILE_MUTATING_SNAPSHOT_BINS,
  extractFileMutatingTargets,
} from "../shellSnapshotTargets/fileMutatingTargets.ts";
import {
  READONLY_SNAPSHOT_SAFE_BINS,
  hasArgumentRule,
  validateReadOnlyBinArgs,
} from "../shellSnapshotTargets/wrapperAndReadOnly.ts";
import { ASSIGNMENT, scanShell, shellTokens, type ShellWord } from "../shellWords.ts";
import { extractSedInPlaceTargets } from "../shellSnapshotTargets/sedTargets.ts";
import { hasUnseen } from "../unseen.ts";

/**
 * What a command line does to files, for the plain facts beside a question. Only a line whose
 * every part is understood is read; anything else gives null, and the question then says that
 * it cannot tell. So this only ever has to be right about what it does accept.
 */

/** A piece of a wildcard (`*.jpg`): a string stands for itself. */
export type PatternPiece = string | { any: "one" | "many" };

/** A file, a folder, or the files a wildcard in the last part of a path stands for. */
export interface Pick {
  /** The file or folder, or for a wildcard the folder searched. Absolute, no `..`. */
  path: string;
  /** The wildcard part, or null for a plain name. */
  pattern: readonly PatternPiece[] | null;
  /** A name found by this wildcard that starts with `-` would be read as an option. */
  namesMayBeOptions: boolean;
  /** Written with a `/` at its end: behind a link, the folder it leads to is meant. */
  slash?: true;
  /** What is copied there: a link among these replaces what stands there, and is not followed. */
  from?: string[];
  /** When it is a folder, the thing of this name in it is what changes (`cp a.txt folder`). */
  into?: string;
}

export type DeedKind = "bin" | "delete" | "write" | "look" | "unknown";

export interface Deed {
  kind: DeedKind;
  /** What it does it to; empty for a part that is not understood. */
  picks: Pick[];
  /** Whether folders go too, with everything in them. */
  folders: boolean;
  /** A link at the end of a path is itself what changes, not what it leads to. */
  itself?: true;
  /** It can put a link or another folder where a path in the same line leads. */
  relinks?: true;
  /** The program that does it; absent for what the shell does itself (a redirection). */
  program?: string;
}

export interface CommandReading {
  deeds: Deed[];
}

/** The number of commands in the line, those inside others included; null when unknown. */
export function commandsIn(command: string): number | null {
  const scan = scanShell(command, false);
  return scan.unmodelled ? null : scan.commands.length;
}

/** `startsIn` is the folder the command starts in, or null when it is not known. */
export function readCommand(
  command: string,
  startsIn: string | null,
  home: string,
): CommandReading | null {
  if (hasUnseen(command.replace(/[\n\t]/g, " "))) return null;
  // A quoted `~` is a folder of that name, which the words alone do not show.
  if (/["'\\]~/.test(command)) return null;
  if (scanShell(command, false).unmodelled) return null;
  const line = splitLine(command);
  if (line === null) return null;
  let folder = startsIn;
  const deeds: Deed[] = [];
  for (const [index, part] of line.parts.entries()) {
    if (part.words[0]?.text === "cd") {
      // Later parts are only certain to run in the new folder when a failed `cd` ends the line.
      const target = part.words[1];
      const chained = line.ops.every((op) => op === "&&");
      if (index > 0 || !chained || part.words.length !== 2 || target === undefined) return null;
      if (
        target.dynamic ||
        part.writes.length > 0 ||
        !/^(?:\/|~(?:\/|$)|\.\.?\/)/.test(target.text)
      ) {
        return null;
      }
      folder = absolutePath(target.text, startsIn, home);
      if (folder === null) return null;
      continue;
    }
    deeds.push({ ...readPart(part.words, folder, home), program: part.words[0]?.text ?? "" });
    for (const target of part.writes) {
      const pick = target.dynamic ? null : writtenPick(target.text, folder, home);
      deeds.push(pick ? { kind: "write", picks: [pick], folders: false } : UNKNOWN);
    }
    for (const source of part.reads) {
      const pick = plainPick(source.text, folder, home);
      deeds.push(pick ? { kind: "look", picks: [pick], folders: false } : UNKNOWN);
    }
  }
  return deeds.length > 0 ? { deeds } : null;
}

const UNKNOWN: Deed = { kind: "unknown", picks: [], folders: false };
const HARMLESS_TARGETS = new Set(["/dev/null", "/dev/stdin", "/dev/stdout", "/dev/stderr"]);
/** To bash, a redirection to one of these is a connection to another computer, not a file. */
const CONNECTION = /^\/+dev\/+(?:tcp|udp)(?:\/|$)/;

interface Part {
  words: ShellWord[];
  /** Files its redirections write. */
  writes: ShellWord[];
  /** Files its redirections read. */
  reads: ShellWord[];
}

const newPart = (): Part => ({ words: [], writes: [], reads: [] });

/** The commands of a line that is nothing but simple commands in a row; null for any other. */
export function splitLine(command: string): { parts: Part[]; ops: string[] } | null {
  const { tokens, understood } = shellTokens(command, false);
  if (!understood) return null;
  const parts: Part[] = [];
  const ops: string[] = [];
  let part = newPart();
  let redirect: string | null = null;
  for (const token of tokens) {
    if (token.kind === "op") {
      if (redirect !== null || !["&&", "||", ";", "\n", "|"].includes(token.op)) return null;
      if (part.words.length > 0) {
        parts.push(part);
        ops.push(token.op);
      } else if (part.writes.length + part.reads.length > 0 || token.op !== "\n") {
        return null;
      }
      part = newPart();
    } else if (token.kind === "redirect") {
      if (redirect !== null || (token.document?.scripts.length ?? 0) > 0) return null;
      redirect = token.op;
    } else {
      if ((token.word.scripts?.length ?? 0) > 0) return null;
      if (redirect === null) {
        part.words.push(token.word);
        continue;
      }
      const { text, dynamic } = token.word;
      const handle = /[<>]&$/.test(redirect) && /^(?:\d+-?|-)$/.test(text);
      // Of the kinds that read, only `<` names a file; the others bring the text along.
      if (CONNECTION.test(text)) return null;
      if (redirect === "<") {
        if (dynamic) return null;
        if (!HARMLESS_TARGETS.has(text)) part.reads.push(token.word);
      } else if (redirect === "<>" || redirect.includes(">")) {
        if (!handle && !HARMLESS_TARGETS.has(text)) part.writes.push(token.word);
      }
      redirect = null;
    }
  }
  if (redirect !== null) return null;
  if (part.words.length > 0) parts.push(part);
  else if (part.writes.length + part.reads.length > 0) return null;
  else ops.pop();
  return parts.length > 0 ? { parts, ops } : null;
}

const RM_LONG = new Set([
  "--force", "--interactive", "--recursive", "--dir", "--verbose", "--preserve-root", "--one-file-system",
]); // prettier-ignore

export function readPart(words: readonly ShellWord[], folder: string | null, home: string): Deed {
  const [first, ...rest] = words;
  if (first === undefined || first.dynamic || ASSIGNMENT.test(first.text)) return UNKNOWN;
  const program = first.text.replace(/^\/(?:usr\/)?bin\//, "");
  const texts = rest.map((word) => word.text);

  const removal = (kind: "bin" | "delete", args: readonly ShellWord[], option: RegExp): Deed => {
    const picks: Pick[] = [];
    let folders = kind === "bin";
    let optionsEnded = false;
    for (const word of args) {
      if (!optionsEnded && !word.dynamic && word.text.startsWith("-") && word.text !== "-") {
        if (word.text === "--") optionsEnded = true;
        else if (!option.test(word.text) && !(kind === "delete" && RM_LONG.has(word.text))) {
          return UNKNOWN;
        } else if (/^(?:-[^-]*[rR]|--recursive$)/.test(word.text)) folders = true;
        continue;
      }
      const pick = pickOf(word, folder, home, optionsEnded);
      if (pick === null) return UNKNOWN;
      picks.push(pick);
    }
    return picks.length > 0 ? { kind, picks, folders, itself: true } : UNKNOWN;
  };

  switch (program) {
    case "rm":
      return removal("delete", rest, /^-[fiIrRdv]+$/);
    case "gio":
      return texts[0] === "trash" ? removal("bin", rest.slice(1), /^(?:-f|--force)$/) : UNKNOWN;
    case "trash-put":
      return removal("bin", rest, /^-[dfirRv]+$/);
    case "trash":
      // Another program of this name takes words such as `empty`: only paths are certain.
      return texts.every((text) => text.startsWith("-") || text.includes("/"))
        ? removal("bin", rest, /^-v$/)
        : UNKNOWN;
    case "kioclient":
    case "kioclient5":
    case "kioclient6":
      return texts[0] === "move" && texts.at(-1) === "trash:/"
        ? removal("bin", rest.slice(1, -1), /^$/)
        : UNKNOWN;
    default:
  }

  // Its words are text and no files, and it takes no address to go to.
  if (program === "echo" && !rest.some((word) => word.dynamic)) {
    return { kind: "look", picks: [], folders: false };
  }
  if (READONLY_SNAPSHOT_SAFE_BINS.has(program)) {
    const picks: Pick[] = [];
    for (const word of rest) {
      if (!word.dynamic && word.text.startsWith("-")) continue;
      // A name found by a leading wildcard could be an option that makes it write or run something.
      const pick = pickOf(word, folder, home, !hasArgumentRule(program));
      if (pick === null) return UNKNOWN;
      picks.push(pick);
    }
    // A wildcard may stand for several names: the second one `uniq` is given, it writes.
    const given = rest.flatMap(({ text, dynamic }) => (dynamic ? [text, text] : [text]));
    return validateReadOnlyBinArgs(program, given) && isReadOnlyWords([program, ...given])
      ? { kind: "look", picks, folders: true }
      : UNKNOWN;
  }
  if (rest.some((word) => word.dynamic)) return UNKNOWN;
  // `install` is left out: it can run a program.
  const plan =
    program === "sed"
      ? extractSedInPlaceTargets(texts)
      : FILE_MUTATING_SNAPSHOT_BINS.has(program) && program !== "install"
        ? extractFileMutatingTargets(program, texts)
        : null;
  if (plan?.determinable !== true) return UNKNOWN;
  const picks: Pick[] = [];
  for (const { path, way, from = [] } of plan.targets) {
    const pick = writtenPick(path, folder, home);
    if (pick === null) return UNKNOWN;
    if (way === "copyLinks") {
      pick.from = from.flatMap((source) => absolutePath(source, folder, home) ?? []);
    }
    picks.push(pick);
  }
  const ways = new Set(plan.targets.map((target) => target.way));
  // `tee` without a file only passes on what it is fed.
  if (picks.length === 0) return { kind: "look", picks, folders: false };
  const last = picks.at(-1);
  const into = MOVES_INTO.has(program) ? movedInto(texts) : null;
  if (last && into !== null) last.into = into;
  return {
    kind: "write",
    picks,
    folders: true,
    ...(ways.has(undefined) || ways.has("copyLinks") ? {} : { itself: true }),
    // The copy `sed` keeps is of what it writes itself, and never a link.
    ...(program !== "sed" && (ways.has("link") || ways.has("move") || ways.has("copyLinks"))
      ? { relinks: true }
      : {}),
  };
}

const MOVES_INTO = new Set(["cp", "mv", "ln"]);

/** The name `cp a.txt folder` gives the copy, when the line has that form; null otherwise. */
function movedInto(args: readonly string[]): string | null {
  if (args.some((arg) => /^-(?:-(?:no-)?target-directory|[^-]*[tT])/.test(arg))) return null;
  const end = args.indexOf("--");
  const named = args.filter((arg, i) => (end >= 0 && i > end) || !/^-./.test(arg));
  const name = posix.basename(named[0] ?? "");
  return named.length !== 2 || name === "" || name === "." || name === ".." ? null : name;
}

/** Null for a word whose files are only known as the line runs, or that is not a plain path. */
function pickOf(
  word: ShellWord,
  folder: string | null,
  home: string,
  optionsEnded: boolean,
): Pick | null {
  if (!word.dynamic) return plainPick(word.text, folder, home);
  let before = "";
  const pattern: PatternPiece[] = [];
  for (const part of word.parts ?? []) {
    if (part.kind === "wildcard" && (part.text === "*" || part.text === "?")) {
      pattern.push({ any: part.text === "*" ? "many" : "one" });
    } else if (part.kind === "text") {
      if (pattern.length === 0) before += part.text;
      else if (part.text.includes("/")) return null;
      else pattern.push(part.text);
    } else return null;
  }
  if (pattern.length === 0) return null;
  const cut = before.lastIndexOf("/") + 1;
  const path = absolutePath(before.slice(0, cut) || ".", folder, home);
  const start = before.slice(cut);
  // `.*` stands for `.` and `..` too.
  if (path === null || start.startsWith(".")) return null;
  if (start !== "") pattern.unshift(start);
  return { path, pattern, namesMayBeOptions: before === "" && !optionsEnded };
}

function plainPick(text: string, folder: string | null, home: string): Pick | null {
  const path = absolutePath(text, folder, home);
  if (path === null) return null;
  const pick: Pick = { path, pattern: null, namesMayBeOptions: false };
  return /\/\.?$/.test(text) ? { ...pick, slash: true } : pick;
}

/** A place that is written to. What stands in /dev, /proc and /sys is a device or a switch. */
function writtenPick(text: string, folder: string | null, home: string): Pick | null {
  const pick = plainPick(text, folder, home);
  return pick === null || /^\/(?:dev(?!\/shm\/)|proc|sys)(?:\/|$)/.test(pick.path) ? null : pick;
}

function absolutePath(text: string, folder: string | null, home: string): string | null {
  // `trash:/`, `sftp://…`: some of these programs take addresses as well.
  if (text === "" || /^[A-Za-z][\w+.-]*:/.test(text)) return null;
  const isHome = text === "~" || text.startsWith("~/");
  if (text.startsWith("~") && !isHome) return null;
  // Here a `\` is a sign in a name, which a look at the disk reads as a `/`.
  if (text.includes("\\")) return null;
  // Through a link, `..` is not the folder the text names.
  if (/(?:^|\/)\.\.(?:\/|$)/.test(text)) return null;
  const whole = isHome ? home + text.slice(1) : text;
  if (!whole.startsWith("/") && folder === null) return null;
  const path = whole.startsWith("/") ? posix.normalize(whole) : posix.join(folder ?? "/", whole);
  return path.length > 1 ? path.replace(/\/$/, "") : path;
}

/** Whether `name` is one the wildcard stands for, as the shell matches it. */
export function matchesPattern(name: string, pattern: NonNullable<Pick["pattern"]>): boolean {
  if (name.startsWith(".")) return false;
  const chars = Array.from(name);
  const wanted = pattern.flatMap((piece): PatternPiece[] =>
    typeof piece === "string" ? Array.from(piece) : [piece],
  );
  let at = 0;
  let want = 0;
  // Where to go on from when what follows the last `*` does not fit.
  let star = -1;
  let starAt = 0;
  while (at < chars.length) {
    const piece = wanted[want];
    if (typeof piece === "object" && piece.any === "many") {
      star = want;
      starAt = at;
      want += 1;
    } else if (piece !== undefined && (typeof piece === "object" || piece === chars[at])) {
      at += 1;
      want += 1;
    } else if (star >= 0) {
      starAt += 1;
      at = starAt;
      want = star + 1;
    } else return false;
  }
  return wanted.slice(want).every((piece) => typeof piece === "object" && piece.any === "many");
}

/** `*.jpg`, as it was written. */
export function patternText(pattern: NonNullable<Pick["pattern"]>): string {
  return pattern
    .map((piece) => (typeof piece === "string" ? piece : piece.any === "many" ? "*" : "?"))
    .join("");
}

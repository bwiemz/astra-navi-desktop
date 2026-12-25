import { posix } from "node:path";
import { isReadOnlyWords } from "../shell.ts";
import {
  FILE_MUTATING_SNAPSHOT_BINS,
  extractFileMutatingTargets,
} from "../shellSnapshotTargets/fileMutatingTargets.ts";
import {
  READONLY_SNAPSHOT_SAFE_BINS,
  validateReadOnlyBinArgs,
} from "../shellSnapshotTargets/wrapperAndReadOnly.ts";
import { ASSIGNMENT, scanShell, shellTokens, type ShellWord } from "../shellWords.ts";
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
}

export type DeedKind = "bin" | "delete" | "write" | "look" | "unknown";

export interface Deed {
  kind: DeedKind;
  /** What it does it to; empty for a part that is not understood. */
  picks: Pick[];
  /** Whether folders go too, with everything in them. */
  folders: boolean;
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
    deeds.push(readPart(part.words, folder, home));
    for (const target of part.writes) {
      const pick = target.dynamic ? null : plainPick(target.text, folder, home);
      deeds.push(pick ? { kind: "write", picks: [pick], folders: false } : UNKNOWN);
    }
  }
  return deeds.length > 0 ? { deeds } : null;
}

const UNKNOWN: Deed = { kind: "unknown", picks: [], folders: false };
const HARMLESS_TARGETS = new Set(["/dev/null", "/dev/stdout", "/dev/stderr"]);

interface Part {
  words: ShellWord[];
  /** Files its redirections write. */
  writes: ShellWord[];
}

function splitLine(command: string): { parts: Part[]; ops: string[] } | null {
  const parts: Part[] = [];
  const ops: string[] = [];
  let part: Part = { words: [], writes: [] };
  let redirect: string | null = null;
  for (const token of shellTokens(command, false)) {
    if (token.kind === "op") {
      if (redirect !== null || !["&&", "||", ";", "\n", "|"].includes(token.op)) return null;
      if (part.words.length > 0) {
        parts.push(part);
        ops.push(token.op);
      } else if (part.writes.length > 0 || token.op !== "\n") {
        return null;
      }
      part = { words: [], writes: [] };
    } else if (token.kind === "redirect") {
      if (redirect !== null || (token.document?.scripts.length ?? 0) > 0) return null;
      redirect = token.op;
    } else {
      if ((token.word.scripts?.length ?? 0) > 0) return null;
      if (redirect === null) {
        part.words.push(token.word);
        continue;
      }
      const reads = redirect.startsWith("<") && redirect !== "<>";
      const handle = redirect === ">&" && /^\d$/.test(token.word.text);
      if (!reads && !handle && !HARMLESS_TARGETS.has(token.word.text)) part.writes.push(token.word);
      redirect = null;
    }
  }
  if (redirect !== null) return null;
  if (part.words.length > 0) parts.push(part);
  else if (part.writes.length > 0) return null;
  else ops.pop();
  return parts.length > 0 ? { parts, ops } : null;
}

const RM_LONG = new Set([
  "--force", "--interactive", "--recursive", "--dir", "--verbose", "--preserve-root", "--one-file-system",
]); // prettier-ignore
/** A name found by a leading wildcard could be an option that makes these write or run something. */
const OPTIONS_CAN_CHANGE = new Set(["sort", "uniq", "rg", "date"]);

function readPart(words: readonly ShellWord[], folder: string | null, home: string): Deed {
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
    return picks.length > 0 ? { kind, picks, folders } : UNKNOWN;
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

  if (READONLY_SNAPSHOT_SAFE_BINS.has(program)) {
    const picks: Pick[] = [];
    for (const word of rest) {
      if (!word.dynamic && word.text.startsWith("-")) continue;
      const pick = pickOf(word, folder, home, !OPTIONS_CAN_CHANGE.has(program));
      if (pick === null || pick.namesMayBeOptions) return UNKNOWN;
      picks.push(pick);
    }
    return validateReadOnlyBinArgs(program, texts) && isReadOnlyWords([program, ...texts])
      ? { kind: "look", picks, folders: true }
      : UNKNOWN;
  }
  // `install` and `tee` are left out: one can run a program, the other writes what it is fed.
  if (
    FILE_MUTATING_SNAPSHOT_BINS.has(program) &&
    program !== "install" &&
    program !== "tee" &&
    !rest.some((word) => word.dynamic)
  ) {
    const plan = extractFileMutatingTargets(program, texts);
    const picks = plan.targets.map((target) => plainPick(target, folder, home));
    if (plan.determinable && picks.every((pick) => pick !== null)) {
      return { kind: "write", picks, folders: true };
    }
  }
  return UNKNOWN;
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
  return path === null ? null : { path, pattern: null, namesMayBeOptions: false };
}

function absolutePath(text: string, folder: string | null, home: string): string | null {
  // `trash:/`, `sftp://…`: some of these programs take addresses as well.
  if (text === "" || /^[A-Za-z][\w+.-]*:/.test(text)) return null;
  const isHome = text === "~" || text.startsWith("~/");
  if (text.startsWith("~") && !isHome) return null;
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

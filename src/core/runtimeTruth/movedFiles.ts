import { shellWords } from "./shellParts.ts";

/** A file that a command moved, renamed or copied, with both places as the command wrote them. */
export interface MovedFile {
  readonly from: string;
  readonly to: string;
  readonly isCopy: boolean;
  /**
   * The place as the command wrote it, where that may be a folder or the file's new name: after
   * `mv notes.txt old`, "moved to old" is true either way. `to` then has it in the folder.
   */
  readonly told?: string;
}

const MOVERS = new Set(["mv", "move", "move-item", "ren", "rename-item"]);
const COPIERS = new Set(["cp", "copy", "copy-item"]);
/** Commands that may stand before it and change no file. */
const BESIDE_IT = new Set(["mkdir", "md", "cd", "true"]);
/** The first command need not have worked where one of these joins it to the next. */
const NOT_ALL_WORKED_RE = /\|\||[;|\n`]|\$\(|(?<!&)&(?!&)/;
const USUAL_FOLDER_RE = /^(?:desktop|documents|downloads|pictures|music|videos|schreibtisch|dokumente|bilder|musik|bureau|escritorio|documentos|descargas)$/i;

const HIS_HOME_RE = /^(?:(?:\/var)?\/(?:home|Users)\/[^/]+|\/root|[a-z]:[\\/]Users[\\/][^\\/]+)(?=[\\/])/i;

const lastPart = (path: string): string => path.replace(/(?<![\\/])[\\/]+$/, "").split(/[\\/]/).at(-1) ?? "";
const hasEnding = (path: string): boolean => /[^.]\.[^.\s]+$/.test(lastPart(path));

function withoutQuotes(word: string): string {
  return word.replace(/"((?:\\.|[^"\\])*)"|'([^']*)'/g, (_, double: string | undefined, single: string | undefined) => double ?? single ?? "");
}

/** Whether `to` is a folder the files go into, and not the new name of one. Undefined where it cannot be told. */
function isFolder(to: string, sources: readonly string[]): boolean | undefined {
  if (sources.length > 1 || /[\\/]$/.test(to) || /^(?:~|\.{1,2})$/.test(to) || USUAL_FOLDER_RE.test(lastPart(to))) return true;
  if (hasEnding(to)) return false;
  return undefined;
}

function movesOf(command: string): MovedFile[] | undefined {
  const [program = "", ...rest] = shellWords(command).map((word) => withoutQuotes(word).replace(/^(?:\$HOME|\$\{HOME\}|%USERPROFILE%)(?=[\\/]|$)/i, "~"));
  const name = program.toLowerCase().replace(/\.exe$/, "");
  if (BESIDE_IT.has(name)) return [];
  const isCopy = COPIERS.has(name);
  if (!isCopy && !MOVERS.has(name)) return undefined;
  // `-t` names the folder first; a pattern does not say which files it took.
  if (rest.some((word) => /^(?:-t|--target-directory\b.*|--backup\b.*)$/.test(word) || /[*?{}[\]<>]/.test(word))) return undefined;
  const isForWindows = name !== "mv" && name !== "cp";
  const words = rest.filter((word) => !word.startsWith("-") && !(isForWindows && /^\/-?[a-z]$/i.test(word)));
  const to = words.at(-1);
  const sources = words.slice(0, -1);
  if (to === undefined || sources.length === 0) return undefined;
  if (name.startsWith("ren")) {
    const [from = ""] = sources;
    return sources.length === 1 && !/[\\/]/.test(to) ? [{ from, to: from.slice(0, from.length - lastPart(from).length) + to, isCopy }] : undefined;
  }
  // PowerShell takes the place first too, when it is named.
  if (rest.some((word, at) => /^-dest/i.test(word) && at !== rest.length - 2)) return undefined;
  const goesInto = isFolder(to, sources);
  const joint = /[\\/]$/.test(to) ? "" : to.includes("\\") ? "\\" : "/";
  return sources.map((from) => {
    // `mv /home/alex/a.txt ~/b/`: where the file came from says what `~` is.
    const inFull = (place: string): string => place.replace(/^~(?=[\\/])/, HIS_HOME_RE.exec(from)?.[0] ?? "~");
    return {
      from,
      to: inFull(goesInto === false ? to : `${to}${joint}${lastPart(from)}`),
      isCopy,
      ...(goesInto === undefined ? { told: inFull(to) } : {}),
    };
  });
}

/**
 * What a command moved, where it did nothing else and every part of it is read for certain.
 * `mv notes.txt ~/` names the new place only as a folder, so the bare words of the command say that
 * the file is where it no longer is.
 */
export function movedBy(command: string): MovedFile[] | undefined {
  if (command.length > 2_000 || NOT_ALL_WORKED_RE.test(command)) return undefined;
  const parts = command.split("&&").map((part) => part.trim());
  const moves = parts.map(movesOf);
  const all = moves.flatMap((some) => some ?? []);
  if (moves.includes(undefined) || all.length === 0) return undefined;
  // After a `cd` only the names are certain.
  if (!parts.some((part) => /^cd\s/i.test(part))) return all;
  return all.map(({ from, to, isCopy, told }) => ({
    from: lastPart(from),
    to: lastPart(to),
    isCopy,
    ...(told === undefined ? {} : { told: lastPart(told) }),
  }));
}

/** "moved notes.txt to /home/alex/notes.txt", "renamed a.txt to b.txt". */
export function moveInWords({ from, to, isCopy, told }: MovedFile): string {
  if (told !== undefined) return `${isCopy ? "copied" : "moved"} ${lastPart(from)} to ${told}`;
  const wasRenamed = !isCopy && from.slice(0, -lastPart(from).length) === to.slice(0, -lastPart(to).length);
  return `${isCopy ? "copied" : wasRenamed ? "renamed" : "moved"} ${lastPart(from)} to ${wasRenamed ? lastPart(to) : to}`;
}

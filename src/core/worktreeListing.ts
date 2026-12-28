import { constants as fsConstants } from "node:fs";
import type { FileHandle } from "node:fs/promises";
import { openNoFollow } from "./noFollowOpen.ts";

/** Reads what git prints about the changes in a mission's worktree. */

/** A nested git repository in a tree: git keeps its commit number only, none of its files. */
export const GITLINK_MODE = "160000";
/** Git looks for a NUL in this many bytes to tell a binary file from text. */
const GIT_BINARY_CHECK_BYTES = 8000;

/**
 * A file's path from the top of its repository as git has it, one character for each byte. It
 * need not be valid UTF-8, and read as that it would name another file, or none.
 */
export type GitPath = string & { readonly isGitPath: true };

const PLAIN = /^[\x20-\x7e]*$/;

export function gitPath(text: string): GitPath {
  return (PLAIN.test(text) ? text : Buffer.from(text, "utf8").toString("latin1")) as GitPath;
}

/** A path for people to read. */
export function shownPath(path: GitPath): string {
  return PLAIN.test(path) ? path : Buffer.from(path, "latin1").toString("utf8");
}

/** The path as text that names the same file; null when no text does. */
export function textOf(path: GitPath): string | null {
  const text = shownPath(path);
  return gitPath(text) === path ? text : null;
}

/** Where a file is, for `node:fs`. */
export function onDisk(folder: string, path: GitPath): Buffer {
  return Buffer.concat([Buffer.from(`${folder}/`, "utf8"), Buffer.from(path, "latin1")]);
}

/** A path as git reads it from a line of its input, whatever characters are in it. */
export function quotedLine(path: string): string {
  const escaped = path
    .replace(/["\\]/g, "\\$&")
    .replace(/[^\x20-\x7e]/g, (byte) => `\\${byte.charCodeAt(0).toString(8).padStart(3, "0")}`);
  return `"${escaped}"\n`;
}

/** The entries of a `-z` listing. Names may hold anything but NUL: spaces, quotes, line breaks. */
export function splitNul(raw: string): string[] {
  return raw.split("\0").filter((entry) => entry.length > 0);
}

/** As `splitNul`, for a listing of names that was asked for as `bytes`. */
export function splitPaths(raw: string): GitPath[] {
  return splitNul(raw) as GitPath[];
}

export interface ChangedEntry {
  path: GitPath;
  status: string;
  oldMode: string;
  newMode: string;
  /** The numbers of the old and the new content in git's store. */
  oldObject: string;
  newObject: string;
}

/**
 * Parses `git diff-tree --raw -z`, asked for as `bytes`:
 * `:<mode> <mode> <sha> <sha> <status>` NUL `<path>` NUL.
 */
export function parseRawDiff(raw: string): ChangedEntry[] {
  const tokens = splitNul(raw);
  const out: ChangedEntry[] = [];
  for (let i = 0; i + 1 < tokens.length; i += 2) {
    const fields = (tokens[i] ?? "").split(" ");
    out.push({
      path: (tokens[i + 1] ?? "") as GitPath,
      oldMode: (fields[0] ?? "").slice(1),
      newMode: fields[1] ?? "",
      oldObject: fields[2] ?? "",
      newObject: fields[3] ?? "",
      status: fields[4] ?? "",
    });
  }
  return out;
}

/** What `git ls-tree -r -z` prints, in the form of `git ls-files -s -z`. */
export function asIndexListing(tree: string): string {
  return tree.replace(/(?<=^|\0)(\d+) \w+ ([0-9a-f]+)\t/g, "$1 $2 0\t");
}

/** The paths that two listings of `git ls-files -s -z` say something else of. */
export function pathsThatDiffer(a: string, b: string): GitPath[] {
  if (a === b) return [];
  const other = new Set(b.split("\0"));
  const only = a.split("\0").filter((line) => !other.delete(line));
  const pathOf = (line: string): GitPath => line.slice(line.indexOf("\t") + 1) as GitPath;
  return [...new Set([...only, ...other].map(pathOf))];
}

/** An entry of an index for a nested git repository, or one that git was told to pass over. */
export interface IndexEntry {
  path: GitPath;
  object: string;
  nested: boolean;
  assumeUnchanged: boolean;
  skipWorktree: boolean;
}

/** Picks those entries out of what `git ls-files -v -s -z`, asked for as `bytes`, prints. */
export function parseIndexEntries(listed: string): IndexEntry[] {
  const out: IndexEntry[] = [];
  // `<tag> <mode> <sha> <stage>` TAB `<path>` NUL; the tag is an S for "skip", small for "assume".
  for (const [, tag = "", mode = "", object = "", path = ""] of listed.matchAll(
    /(?<=^|\0)([a-zS](?= )|\S(?= 160000 )) (\d+) ([0-9a-f]+) \d\t([^\0]*)/g,
  )) {
    out.push({
      path: path as GitPath,
      object,
      nested: mode === GITLINK_MODE,
      assumeUnchanged: /[a-z]/.test(tag),
      skipWorktree: /s/i.test(tag),
    });
  }
  return out;
}

/**
 * Parses `git check-attr -z --stdin` with `count` attributes: for each file and attribute its path,
 * the attribute's name and its value. Returns the values of each file, in the order asked for.
 */
export function parseAttributes(raw: string, count: number): string[][] {
  const values = raw.split("\0").filter((_, i) => i % 3 === 2);
  return Array.from({ length: values.length / count }, (_, i) =>
    values.slice(i * count, (i + 1) * count),
  );
}

/** As that, for the attribute `filter` alone. */
export function parseFilterNames(raw: string): string[] {
  return parseAttributes(raw, 1).flat();
}

/**
 * Which files the start of a diff leaves out, wholly or in part, and which it calls binary
 * instead of showing them. The files come in the order of the raw listing, each under its own
 * `diff --git` line (a file that became a link, or the reverse, has two). A file is whole only
 * when the next one has begun or the diff is all there. Content lines never start that way: they
 * begin with a space, `+`, `-` or `\`. Only a line feed ends a line here.
 */
export function readSections(
  shown: string,
  whole: boolean,
  entries: readonly ChangedEntry[],
): { leftOut: GitPath[]; calledBinary: ChangedEntry[] } {
  let begun = 0;
  const binarySections = new Set<number>();
  for (const line of shown.split("\n")) {
    if (line.startsWith("diff --git ")) begun += 1;
    else if (line.startsWith("Binary files ")) binarySections.add(begun);
  }
  let sections = 0;
  const leftOut: GitPath[] = [];
  const calledBinary: ChangedEntry[] = [];
  for (const entry of entries) {
    const first = sections + 1;
    sections += entry.status.startsWith("T") ? 2 : 1;
    if (!whole && begun <= sections) leftOut.push(entry.path);
    else if (binarySections.has(first) || binarySections.has(sections)) calledBinary.push(entry);
  }
  return { leftOut, calledBinary };
}

/** Whether bytes that begin with a UTF-16 mark go on as text. Windows PowerShell's `>` writes such. */
function isUtf16Text(bytes: Buffer): boolean {
  const littleEndian = bytes[0] === 0xff && bytes[1] === 0xfe;
  if (!littleEndian && !(bytes[0] === 0xfe && bytes[1] === 0xff)) return false;
  // The last unit may be cut in half, and so may the last pair of them.
  const whole = Buffer.from(bytes.subarray(2, bytes.length - (bytes.length % 2)));
  const text = (littleEndian ? whole : whole.swap16()).toString("utf16le").slice(0, -1);
  for (const character of text) {
    const code = character.codePointAt(0) ?? 0;
    const control = code < 0x20 && !(code >= 0x07 && code <= 0x0d) && code !== 0x1b;
    // Data has those, and halves of a pair without the other half.
    if (control || (code >= 0xd800 && code <= 0xdfff)) return false;
  }
  return true;
}

/**
 * Opens a file of a worker's for reading: only a real one, not what a link leads to. A pipe that
 * nobody writes to would never open, and take one of the few threads for files with it.
 */
export async function openWorkersFile(file: string): Promise<FileHandle> {
  const flags = fsConstants.O_RDONLY | (fsConstants.O_NONBLOCK ?? 0);
  const handle = await openNoFollow(file, flags);
  try {
    if (!(await handle.stat()).isFile()) throw new Error("This is not a file with content.");
    return handle;
  } catch (error) {
    await handle.close().catch(() => undefined);
    throw error;
  }
}

/**
 * Whether a person could read a file as text. Git knows a binary file by a NUL near its start,
 * and so takes text in UTF-16 for one as well.
 */
export async function readsAsText(file: string): Promise<boolean> {
  const read = await firstBytes(file);
  return !read.includes(0) || isUtf16Text(read);
}

/** Whether git takes a file for a binary one, whatever its size. */
export async function hasNulNearStart(file: string): Promise<boolean> {
  return (await firstBytes(file)).includes(0);
}

async function firstBytes(file: string): Promise<Buffer> {
  const handle = await openWorkersFile(file);
  try {
    const bytes = Buffer.alloc(GIT_BINARY_CHECK_BYTES);
    const { bytesRead } = await handle.read(bytes, 0, bytes.length, 0);
    return bytes.subarray(0, bytesRead);
  } finally {
    await handle.close().catch(() => undefined);
  }
}

/** Names as part of a sentence. A line break in one must not pass for a line of the app's own. */
export function shortList(names: readonly string[], limit = 10): string {
  const shown = names
    .slice(0, limit)
    .map((name) =>
      name.replace(/[\p{Cc}\p{Bidi_Control}\u2028\u2029]/gu, (character) =>
        character === "\n"
          ? "\\n"
          : character === "\r"
            ? "\\r"
            : `\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`,
      ),
    )
    .join(", ");
  return names.length > limit ? `${shown} and ${names.length - limit} more` : shown;
}

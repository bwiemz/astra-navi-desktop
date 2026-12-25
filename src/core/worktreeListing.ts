import { constants as fsConstants } from "node:fs";
import { openNoFollow } from "./noFollowOpen.ts";

/** Reads what git prints about the changes in a mission's worktree. */

/** A nested git repository in a tree: git keeps its commit number only, none of its files. */
export const GITLINK_MODE = "160000";
/** Git looks for a NUL in this many bytes to tell a binary file from text. */
const GIT_BINARY_CHECK_BYTES = 8000;

/** The entries of a `-z` listing. Names may hold anything but NUL: spaces, quotes, line breaks. */
export function splitNul(raw: string): string[] {
  return raw.split("\0").filter((entry) => entry.length > 0);
}

export interface ChangedEntry {
  path: string;
  status: string;
  newMode: string;
  /** The new content's number in git's store. */
  newObject: string;
}

/** Parses `git diff-tree --raw -z`: `:<mode> <mode> <sha> <sha> <status>` NUL `<path>` NUL. */
export function parseRawDiff(raw: string): ChangedEntry[] {
  const tokens = splitNul(raw);
  const out: ChangedEntry[] = [];
  for (let i = 0; i + 1 < tokens.length; i += 2) {
    const fields = (tokens[i] ?? "").split(" ");
    out.push({
      path: tokens[i + 1] ?? "",
      newMode: fields[1] ?? "",
      newObject: fields[3] ?? "",
      status: fields[4] ?? "",
    });
  }
  return out;
}

/** Undoes git's quoting of a file name (`core.quotePath`): `"caf\\303\\251\\t.txt"`. */
function unquoted(name: string): string {
  if (!name.startsWith('"')) return name;
  const escapes: Record<string, string> = { a: "\x07", b: "\b", f: "\f", n: "\n", r: "\r", t: "\t", v: "\v" };
  const bytes = name
    .slice(1, -1)
    .replace(/\\([0-7]{3}|.)/g, (_, code: string) =>
      code.length === 3 ? String.fromCharCode(Number.parseInt(code, 8)) : (escapes[code] ?? code),
    );
  return Buffer.from(bytes, "latin1").toString("utf8");
}

/** An entry of an index for a nested git repository, or one that git was told to pass over. */
export interface IndexEntry {
  /** The name as git printed it, which survives whatever bytes it is made of. */
  quoted: string;
  path: string;
  object: string;
  nested: boolean;
  assumeUnchanged: boolean;
  skipWorktree: boolean;
}

/** Picks those entries out of what `git -c core.quotePath=true ls-files -v -s` prints. */
export function parseIndexEntries(listed: string): IndexEntry[] {
  const out: IndexEntry[] = [];
  // `<tag> <mode> <sha> <stage>` TAB `<path>`; the tag is an S for "skip", small for "assume".
  for (const [, tag = "", mode = "", object = "", quoted = ""] of listed.matchAll(
    /^(\S) (\d+) ([0-9a-f]+) \d\t(.*)$/gm,
  )) {
    const nested = mode === GITLINK_MODE;
    const assumeUnchanged = /[a-z]/.test(tag);
    const skipWorktree = /s/i.test(tag);
    if (!nested && !assumeUnchanged && !skipWorktree) continue;
    out.push({ quoted, path: unquoted(quoted), object, nested, assumeUnchanged, skipWorktree });
  }
  return out;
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
): { leftOut: string[]; calledBinary: ChangedEntry[] } {
  let begun = 0;
  const binarySections = new Set<number>();
  for (const line of shown.split("\n")) {
    if (line.startsWith("diff --git ")) begun += 1;
    else if (line.startsWith("Binary files ")) binarySections.add(begun);
  }
  let sections = 0;
  const leftOut: string[] = [];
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
 * Whether a person could read a file as text. Git knows a binary file by a NUL near its start,
 * and so takes text in UTF-16 for one as well.
 */
export async function readsAsText(file: string): Promise<boolean> {
  const handle = await openNoFollow(file, fsConstants.O_RDONLY);
  try {
    const bytes = Buffer.alloc(GIT_BINARY_CHECK_BYTES);
    const { bytesRead } = await handle.read(bytes, 0, bytes.length, 0);
    const read = bytes.subarray(0, bytesRead);
    return !read.includes(0) || isUtf16Text(read);
  } finally {
    await handle.close().catch(() => undefined);
  }
}

export function shortList(names: readonly string[], limit = 10): string {
  const shown = names.slice(0, limit).join(", ");
  return names.length > limit ? `${shown} and ${names.length - limit} more` : shown;
}

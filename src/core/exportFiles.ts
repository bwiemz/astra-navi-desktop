import { constants as fsConstants } from "node:fs";
import {
  chmod,
  copyFile,
  lstat,
  mkdir,
  open,
  readdir,
  readFile,
  rmdir,
  unlink,
  type FileHandle,
} from "node:fs/promises";
import { dirname, extname, join, sep } from "node:path";
import { gunzipSync } from "node:zlib";
import { isInsideDataDir, type LeftBehind, type LeftBehindReason } from "./transientDirs.ts";

/**
 * The files she writes for the user to read or to pass on: her self-check, the record of
 * what she did, what she has learned, a report on one of her replies, a support bundle, an
 * exported workflow or set of notes. They are readable on purpose. Everything under the data
 * folder is sealed, so a readable export is never written there: it goes to her own folder in
 * the user's Documents (`exportsDir()` in `paths.ts`) or to wherever the user said.
 */

/** A readable export was about to be written under the data folder. Nothing was written. */
export class ExportTargetRefusedError extends Error {
  readonly code = "EXPORT_TARGET_REFUSED" as const;
  constructor(target: string) {
    super(
      `"${target}" is inside Astra Navi's data folder, where only sealed files are kept. A readable export is not written there: choose a place outside it.`,
    );
    this.name = "ExportTargetRefusedError";
  }
}

/** Throws `ExportTargetRefusedError` when `target` is the data folder or lies inside it. */
export async function assertExportTargetOutsideDataDir(
  target: string,
  dataDir: string,
): Promise<void> {
  if (await isInsideDataDir(target, dataDir)) throw new ExportTargetRefusedError(target);
}

export interface WriteExportOptions {
  /** The data folder the export must stay out of. */
  dataDir: string;
  /** Fail when the file exists already, instead of replacing it. */
  exclusive?: boolean;
}

/**
 * Writes a readable export: readable by this user only (0600), in folders made for it closed
 * to everyone else (0700), never through a link at the file's own name, and never under the
 * data folder (links in the path are followed before that is decided).
 */
export async function writeExportFile(
  target: string,
  content: string | Uint8Array,
  options: WriteExportOptions,
): Promise<void> {
  await assertExportTargetOutsideDataDir(target, options.dataDir);
  await mkdir(dirname(target), { recursive: true, mode: 0o700 });
  // The folders exist now: decided again with every link in them followed.
  await assertExportTargetOutsideDataDir(target, options.dataDir);
  const flags =
    fsConstants.O_WRONLY |
    fsConstants.O_CREAT |
    (options.exclusive ? fsConstants.O_EXCL : fsConstants.O_TRUNC) |
    (fsConstants.O_NOFOLLOW ?? 0);
  const handle = await open(target, flags, 0o600);
  try {
    await handle.writeFile(content);
    await handle.chmod(0o600).catch(() => undefined);
  } finally {
    await handle.close();
  }
}

/**
 * Opens `target` for writing as this user's alone: created 0600 (and made 0600 if an older
 * version left it readable), in folders made for it 0700, never through a link at its own
 * name, and only when it is a plain file.
 */
async function openOwnerOnly(target: string, flags: number): Promise<FileHandle> {
  await mkdir(dirname(target), { recursive: true, mode: 0o700 });
  const handle = await open(
    target,
    flags |
      fsConstants.O_WRONLY |
      fsConstants.O_CREAT |
      (fsConstants.O_NOFOLLOW ?? 0) |
      (fsConstants.O_NONBLOCK ?? 0),
    0o600,
  );
  try {
    if (!(await handle.stat()).isFile()) throw new Error(`"${target}" is not a plain file.`);
    await handle.chmod(0o600).catch(() => undefined);
    return handle;
  } catch (error) {
    await handle.close().catch(() => undefined);
    throw error;
  }
}

/**
 * Writes a readable file of hers that is not an export (a research report): 0600, in folders
 * made for it 0700, never through a link at its name. It replaces what was there.
 */
export async function writeOwnerOnlyFile(target: string, content: string): Promise<void> {
  const handle = await openOwnerOnly(target, 0);
  try {
    await handle.truncate(0);
    await handle.writeFile(content, "utf8");
  } finally {
    await handle.close();
  }
}

/** Adds `content` at the end of a readable file of hers (the Deck Log), as `writeOwnerOnlyFile`. */
export async function appendOwnerOnlyFile(target: string, content: string): Promise<void> {
  const handle = await openOwnerOnly(target, fsConstants.O_APPEND);
  try {
    await handle.writeFile(content, "utf8");
  } finally {
    await handle.close();
  }
}

/**
 * The readable pages an older version wrote directly into the data folder, each known by the
 * heading it began with (under either of the program's names).
 */
const LEGACY_EXPORT_PAGES: Readonly<Record<string, RegExp>> = {
  "self-check.md": /^# (?:AI-chan|Astra Navi)'s self-check\r?\n/,
  "what-she-has-done.md": /^# What (?:AI-chan|Astra Navi) has done\r?\n/,
  "what-she-has-learned.md": /^# What (?:AI-chan|Astra Navi) has learned\r?\n/,
};
/** When a report or bundle was saved, as her program names it: an ISO time, `:` and `.` as `-`. */
const STAMP = String.raw`\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z`;
/**
 * The folders of readable exports an older version kept in the data folder. Reports and
 * bundles are known by the names her program gives them, at the top of their folder; replay
 * bundles (which the user put there for her to inspect) by being one, in any folder below.
 */
const LEGACY_EXPORT_DIRS: Readonly<Record<string, { name?: RegExp; deep?: true }>> = {
  "ai-reports": { name: new RegExp(`^ai-report-${STAMP}\\.json$`) },
  "support-bundles": { name: new RegExp(`^astra-navi-support-${STAMP}\\.json$`) },
  replays: { deep: true },
};
/** A replay bundle larger than this is not read to tell whether it is one; it is left. */
const MAX_REPLAY_BYTES = 32 * 1024 * 1024;

export interface MovedExports {
  /** Paths, relative to the exports folder, of the files moved there. */
  moved: string[];
  /** Paths, relative to the data folder, left where they were, each with a code for why. */
  left: LeftBehind[];
}

/** The first bytes of a plain file, read without following a link. */
async function headOf(path: string, bytes: number): Promise<Buffer | null> {
  const handle = await open(path, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0)).catch(
    () => null,
  );
  if (!handle) return null;
  try {
    if (!(await handle.stat()).isFile()) return null;
    const buffer = Buffer.alloc(bytes);
    const { bytesRead } = await handle.read(buffer, 0, bytes, 0);
    return buffer.subarray(0, bytesRead);
  } catch {
    return null;
  } finally {
    await handle.close().catch(() => undefined);
  }
}

/** True for a replay bundle in the format her program writes (`saveReplayBundle`). */
async function isReplayBundle(path: string): Promise<boolean> {
  const info = await lstat(path).catch(() => null);
  if (!info?.isFile() || info.size > MAX_REPLAY_BYTES) return false;
  const bytes = await headOf(path, info.size);
  if (!bytes || bytes[0] !== 0x1f || bytes[1] !== 0x8b) return false;
  try {
    const parsed: unknown = JSON.parse(
      gunzipSync(bytes, { maxOutputLength: 8 * MAX_REPLAY_BYTES }).toString("utf8"),
    );
    if (typeof parsed !== "object" || parsed === null) return false;
    const record = parsed as Record<string, unknown>;
    return typeof record["version"] === "number" && Array.isArray(record["snapshots"]);
  } catch {
    return false;
  }
}

/**
 * Copies `source` to a name that is free at the destination (`wanted`, else with
 * `.from-data-folder` added before its extension), checks the copy, and removes `source`.
 * Nothing at the destination is ever written over. Returns where it went.
 */
export async function moveFileWithoutOverwriting(source: string, wanted: string): Promise<string> {
  const ext = extname(wanted);
  const stem = wanted.slice(0, wanted.length - ext.length);
  await mkdir(dirname(wanted), { recursive: true, mode: 0o700 });
  for (let attempt = 0; attempt < 50; attempt += 1) {
    const target =
      attempt === 0
        ? wanted
        : `${stem}.from-data-folder${attempt === 1 ? "" : `-${attempt}`}${ext}`;
    try {
      // Exclusive: an existing file (or link) at the destination is never written over.
      await copyFile(source, target, fsConstants.COPYFILE_EXCL);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") continue;
      throw error;
    }
    await chmod(target, 0o600).catch(() => undefined);
    if (!(await readFile(target)).equals(await readFile(source))) {
      await unlink(target).catch(() => undefined);
      throw new Error(`The copy of "${source}" did not match it.`);
    }
    await unlink(source);
    return target;
  }
  throw new Error(`No free name for "${wanted}".`);
}

/**
 * Moves the readable exports an older version left in the data folder to `exportsDir`, once:
 * afterwards there are none to find. Only what is recognisably her program's own is moved
 * (see `LEGACY_EXPORT_PAGES` and `LEGACY_EXPORT_DIRS`): the data folder may be one the user
 * also keeps other things in. Nothing at the destination is written over (a taken name gets
 * `.from-data-folder` added), files stay readable by this user only, and everything else,
 * links included, is left where it is and named in `left`.
 */
export async function moveLegacyExports(
  dataDir: string,
  exportsDir: string,
): Promise<MovedExports> {
  const result: MovedExports = { moved: [], left: [] };
  const leave = (rel: string, why: LeftBehindReason): void => {
    result.left.push({ path: rel.split(sep).join("/"), why });
  };
  const candidates: string[] = [];
  for (const [name, heading] of Object.entries(LEGACY_EXPORT_PAGES)) {
    const info = await lstat(join(dataDir, name)).catch(() => null);
    if (!info) continue;
    if (info.isSymbolicLink()) {
      leave(name, "link");
      continue;
    }
    const head = info.isFile() ? await headOf(join(dataDir, name), 256) : null;
    if (head && heading.test(head.toString("utf8"))) candidates.push(name);
    else leave(name, "not-recognised");
  }
  const emptied: string[] = [];
  const walk = async (rel: string, rule: { name?: RegExp; deep?: true }): Promise<void> => {
    let entries;
    try {
      const info = await lstat(join(dataDir, rel));
      if (!info.isDirectory()) {
        leave(rel, info.isSymbolicLink() ? "link" : "not-recognised");
        return;
      }
      entries = await readdir(join(dataDir, rel), { withFileTypes: true });
    } catch {
      return;
    }
    emptied.push(rel);
    for (const entry of entries) {
      const child = join(rel, entry.name);
      if (entry.isSymbolicLink()) leave(child, "link");
      else if (entry.isDirectory() && rule.deep) await walk(child, rule);
      else if (!entry.isFile()) leave(child, "not-recognised");
      else if (rule.name ? rule.name.test(entry.name) : await isReplayBundle(join(dataDir, child)))
        candidates.push(child);
      else leave(child, "not-recognised");
    }
  };
  for (const [name, rule] of Object.entries(LEGACY_EXPORT_DIRS)) await walk(name, rule);
  if (candidates.length === 0 && emptied.length === 0) return result;

  if (await isInsideDataDir(exportsDir, dataDir)) {
    // Her folder was put inside the data folder: there is nowhere readable to move them to.
    for (const rel of candidates) leave(rel, "no-place-outside");
    return result;
  }
  for (const rel of candidates) {
    try {
      const target = await moveFileWithoutOverwriting(join(dataDir, rel), join(exportsDir, rel));
      result.moved.push(target.slice(exportsDir.length + 1));
    } catch {
      leave(rel, "move-failed");
    }
  }
  // Deepest first; a folder that still holds something stays.
  for (const rel of emptied.reverse()) await rmdir(join(dataDir, rel)).catch(() => undefined);
  return result;
}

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
} from "node:fs/promises";
import { dirname, extname, join } from "node:path";
import { isInsideDataDir } from "./transientDirs.ts";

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

/** The readable pages an older version wrote directly into the data folder. */
const LEGACY_EXPORT_FILES = [
  "self-check.md",
  "what-she-has-done.md",
  "what-she-has-learned.md",
] as const;
/** The folders of readable exports an older version kept in the data folder. */
const LEGACY_EXPORT_DIRS = ["ai-reports", "support-bundles", "replays"] as const;

export interface MovedExports {
  /** Paths, relative to the exports folder, of the files moved there. */
  moved: string[];
  /** Paths, relative to the data folder, left where they were, each with the reason. */
  left: { path: string; why: string }[];
}

async function isRegularFile(path: string): Promise<boolean> {
  try {
    return (await lstat(path)).isFile();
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
 * afterwards there are none to find. Nothing at the destination is written over (a taken name
 * gets `.from-data-folder` added), files stay readable by this user only, and anything that
 * is not a plain file is left where it is and named in `left`.
 */
export async function moveLegacyExports(
  dataDir: string,
  exportsDir: string,
): Promise<MovedExports> {
  const result: MovedExports = { moved: [], left: [] };
  const candidates: string[] = [];
  for (const name of LEGACY_EXPORT_FILES) {
    if (await isRegularFile(join(dataDir, name))) candidates.push(name);
  }
  const emptied: string[] = [];
  const walk = async (rel: string): Promise<void> => {
    let entries;
    try {
      const info = await lstat(join(dataDir, rel));
      if (!info.isDirectory()) {
        result.left.push({ path: rel, why: "not a folder" });
        return;
      }
      entries = await readdir(join(dataDir, rel), { withFileTypes: true });
    } catch {
      return;
    }
    emptied.push(rel);
    for (const entry of entries) {
      const child = join(rel, entry.name);
      if (entry.isDirectory()) await walk(child);
      else if (entry.isFile()) candidates.push(child);
      else result.left.push({ path: child, why: "not a plain file" });
    }
  };
  for (const name of LEGACY_EXPORT_DIRS) await walk(name);
  if (candidates.length === 0 && emptied.length === 0) return result;

  if (await isInsideDataDir(exportsDir, dataDir)) {
    // Her folder was put inside the data folder: there is nowhere readable to move them to.
    for (const rel of candidates) {
      result.left.push({ path: rel, why: "the exports folder is inside the data folder" });
    }
    return result;
  }
  for (const rel of candidates) {
    try {
      const target = await moveFileWithoutOverwriting(join(dataDir, rel), join(exportsDir, rel));
      result.moved.push(target.slice(exportsDir.length + 1));
    } catch (error) {
      result.left.push({ path: rel, why: error instanceof Error ? error.message : String(error) });
    }
  }
  // Deepest first; a folder that still holds something stays.
  for (const rel of emptied.reverse()) await rmdir(join(dataDir, rel)).catch(() => undefined);
  return result;
}

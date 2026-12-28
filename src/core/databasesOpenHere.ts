import { lstatSync } from "node:fs";
import { resolve } from "node:path";

interface OpenFile {
  readonly path: string;
  readonly dev: bigint;
  readonly ino: bigint;
}

const openFiles = new Set<OpenFile>();

/** Notes that this process has the database `file` open; call what it returns before closing it. */
export function noteDatabaseOpenHere(file: string): () => void {
  const { dev, ino } = lstatSync(file, { bigint: true });
  const entry: OpenFile = { path: resolve(file), dev, ino };
  openFiles.add(entry);
  return () => {
    openFiles.delete(entry);
  };
}

/**
 * Whether this process has the database at `file` open: the very file that is there now, not one
 * it has replaced since. Read such a file through SQLite only: on POSIX systems, closing any
 * other handle on it cancels the locks SQLite holds on it for the whole process
 * (https://www.sqlite.org/howtocorrupt.html, 2.2).
 */
export function isDatabaseOpenHere(file: string): boolean {
  const path = resolve(file);
  const candidates = [...openFiles].filter((entry) => entry.path === path);
  if (candidates.length === 0) return false;
  try {
    const { dev, ino } = lstatSync(file, { bigint: true });
    return candidates.some((entry) => entry.dev === dev && entry.ino === ino);
  } catch {
    return false;
  }
}

import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * Her files are saved through her durable writer (src/core/durableFile.ts): a new file beside the
 * target, made exclusively and never through a link, flushed, and renamed into place with the
 * retry Windows needs while anything has the target open. A save written as `writeFile(tmp)` and
 * one plain `rename` lost the save on a Windows PC whenever a reader held the file (a reader
 * polling every 25 ms was enough, a third of the time), and a fixed temporary name was written
 * through a link planted there. About thirty-five such saves were moved over at once.
 *
 * This keeps it so. Every plain `rename`/`renameSync` left in her code moves something that is
 * already there out of the way or back (a quarantine, a restore, a stale lock, a staging folder):
 * none saves new contents. Each is listed here with its count and why; a new one fails this
 * test until it is either a durable save or added here with its reason.
 */

const ROOT = join(import.meta.dirname, "..");

/** Plain renames that move what is there aside or back, per file: how many, and why. */
const MOVES_NOT_SAVES: Readonly<Record<string, { count: number; why: string }>> = {
  "src/core/encryptedStore.ts": {
    count: 8,
    why: "a stale creating-lock set aside and back; damaged files set aside and put back; damaged non-essential files quarantined at start; files kept aside and quarantined at start",
  },
  "src/core/heldForLater.ts": {
    count: 1,
    why: "a copy of what she held that could not be read is set aside before the next save",
  },
  "src/core/keyRecovery.ts": { count: 2, why: "key files set aside for a recovery, and put back" },
  "src/core/mcpLockfile.ts": { count: 1, why: "a lockfile that does not open is set aside" },
  "src/core/worktreeDeleting.ts": {
    count: 1,
    why: "a background worker's copy gets another name before it is deleted, so that one deleted in part is never taken for its work",
  },
  "src/core/worktreeReading.ts": {
    count: 1,
    why: "the index of a finished look is kept beside the working copy; it is used only while the app remembers that look, and without it the next look reads everything again",
  },
  "src/core/profileBackup.ts": {
    count: 5,
    why: "folders and files moved aside for a restore, and put back (interrupted-restore rollback now uses durable writeAtomicPrivate; moving a failed restore journal aside still uses rename)",
  },
  "src/core/sealedConfigFile.ts": { count: 1, why: "a refused settings file is set aside" },
  "src/core/sealedFile.ts": { count: 2, why: "a document that does not open is set aside" },
  "src/core/snapshotUndo.ts": { count: 1, why: "a finished working folder is put in place" },
  "src/core/snapshotUndo/look.ts": {
    count: 1,
    why: "an undo moves a thing back, or puts in place what it wrote beside it, checked and flushed; both ends are compared in the same breath, and a refused rename is tried again",
  },
  "src/core/transientDirs.ts": { count: 1, why: "a leftover is moved into the transient folder" },
};

/** Every TypeScript file under `dir`, as a path from the repository's root. */
function sources(dir: string): string[] {
  return readdirSync(join(ROOT, dir), { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(".ts"))
    .map((entry) => relative(ROOT, join(entry.parentPath, entry.name)));
}

/** Calls of a plain `rename(`/`renameSync(` (not `renameReplacing`), outside comments. */
function plainRenames(text: string): number {
  return text
    .split("\n")
    .filter((line) => !/^\s*(\/\/|\*|\/\*)/.test(line))
    .reduce((count, line) => count + (line.match(/(?<![\w.])rename(?:Sync)?\(/g)?.length ?? 0), 0);
}

describe("her saves", () => {
  const files = [...sources("src"), ...sources("scripts")].filter(
    (path) => path !== join("src", "core", "durableFile.ts"),
  );

  it("are all durable: every plain rename left moves something aside or back", () => {
    const found: Record<string, number> = {};
    for (const path of files) {
      const count = plainRenames(readFileSync(join(ROOT, path), "utf8"));
      if (count > 0) found[path.split("\\").join("/")] = count;
    }
    const listed = Object.fromEntries(
      Object.entries(MOVES_NOT_SAVES).map(([path, { count }]) => [path, count]),
    );
    expect(found).toEqual(listed);
  });

  it("never name a temporary file in advance, where a link could wait for it", () => {
    const fixed = files.filter((path) =>
      /=\s*`\$\{[^}]+\}\.(?:tmp|part|new)`/.test(readFileSync(join(ROOT, path), "utf8")),
    );
    // The one name known in advance: a stopped model download is resumed from `<dest>.part`.
    // A new one is made at a random name and renamed onto it, and a resumed one is opened
    // without following a link (`downloadModelResumable`).
    expect(fixed).toEqual([join("src", "core", "modelBundle.ts")]);
  });
});

import { existsSync, type Dirent } from "node:fs";
import { lstat, rename, rm, rmdir } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { GIT_FILES_TIMEOUT_MS, type CopyRecord, type WorktreeGit } from "./worktreeGit.ts";
import { START_INDEX_SUFFIX } from "./worktreeIndex.ts";
import { VIEW_DIR_PREFIX } from "./worktreeOwnRepository.ts";
import { KEPT_INDEX_SUFFIX } from "./worktreeReading.ts";
import type { CopyRecords } from "./worktreeRecords.ts";
import { WORKER_NOTE_SUFFIX } from "./worktreeWorkers.ts";

/** Before the name of a copy's folder that is being deleted. */
const GONE_PREFIX = ".gone-";
/** The files that go when the copy goes. */
const BESIDE_A_COPY = [KEPT_INDEX_SUFFIX, START_INDEX_SUFFIX, WORKER_NOTE_SUFFIX];
const VIEW_DIR_LEFTOVER_MS = 60 * 60_000;

/**
 * Deletes a copy's folder and all that is noted beside it; false when the folder stays. It gets
 * another name first: one that is deleted in part would look like work that deletes files.
 */
export async function removeCopy(
  git: WorktreeGit,
  repoRoot: string,
  worktreePath: string,
  record: CopyRecord | null,
): Promise<boolean> {
  const gone = join(dirname(worktreePath), `${GONE_PREFIX}${basename(worktreePath)}`);
  // Windows refuses while a program has a file in it open. Git then deletes what it can.
  await rename(worktreePath, gone).catch(() => undefined);
  // Forced twice, or git keeps a copy its worker locked. The folder may also be gone already,
  // or half made.
  await git
    .inProject(repoRoot, ["worktree", "remove", "--force", "--force", worktreePath], {
      timeoutMs: GIT_FILES_TIMEOUT_MS,
    })
    .catch(() => undefined);
  await rm(worktreePath, { recursive: true, force: true }).catch(() => undefined);
  if (existsSync(worktreePath)) return false;
  // Only this copy's record: `git worktree prune` would also forget a worktree of the owner's
  // that is on a disk he has taken out.
  if (record !== null) {
    await rm(record.adminDir, { recursive: true, force: true }).catch(() => undefined);
    await rmdir(dirname(record.adminDir)).catch(() => undefined);
  }
  for (const suffix of BESIDE_A_COPY) {
    await rm(`${worktreePath}${suffix}`, { force: true }).catch(() => undefined);
  }
  await rm(gone, { recursive: true, force: true }).catch(() => undefined);
  return true;
}

/** Deletes what is no copy in the folder of the copies, but left of one; false for all else. */
export async function clearLeftover(
  folder: string,
  entry: Dirent,
  records: CopyRecords,
): Promise<boolean> {
  const { name } = entry;
  const path = join(folder, name);
  if (entry.isFile()) {
    // What was kept beside a copy, when the copy's folder was deleted by hand.
    const suffix = BESIDE_A_COPY.find((one) => name.endsWith(one));
    if (suffix && !existsSync(path.slice(0, -suffix.length))) {
      await rm(path, { force: true }).catch(() => undefined);
    }
    return true;
  }
  if (!entry.isDirectory()) return false;
  if (name.startsWith(GONE_PREFIX)) {
    // The app was closed or killed while it deleted this one.
    await records.forgetGone(join(folder, name.slice(GONE_PREFIX.length)));
    await rm(path, { recursive: true, force: true }).catch(() => undefined);
    return true;
  }
  if (!name.startsWith(VIEW_DIR_PREFIX)) return false;
  // Left by a look that a crash cut short; a look under way is far younger.
  const st = await lstat(path).catch(() => null);
  if (st?.isDirectory() && Date.now() - st.mtimeMs > VIEW_DIR_LEFTOVER_MS) {
    await rm(path, { recursive: true, force: true }).catch(() => undefined);
  }
  return true;
}

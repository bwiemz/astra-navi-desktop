import { join } from "node:path";
import { GIT_FILES_TIMEOUT_MS, MAY_FETCH, type WorktreeGit } from "./worktreeGit.ts";
import { shortList } from "./worktreeListing.ts";
import { makeOwnRepository, sparseCheckoutOf, withViewDir } from "./worktreeOwnRepository.ts";
import { recordOfCopy, type NewCopySettings } from "./worktreeRecords.ts";
import { filtersInPlace, hooksOff } from "./worktreeSettings.ts";

/**
 * Settings that only make sense in the git folder they were set for, and hooks: none is run here,
 * and git stops at one that has an event left but no command.
 */
const OF_ITS_FOLDER =
  /^(?:core\.(?:bare|worktree)|extensions\.worktreeconfig|include(?:if\..+)?\.path|hook\..+)$/is;

/**
 * Makes a worker's copy: a worktree of the project, on a branch of its own. An earlier worker may
 * have written in the project's `.git/config`, so git only notes the copy there, and writes its
 * files from a git folder of our own.
 */
export async function makeCopy(
  git: WorktreeGit,
  copy: { repoRoot: string; worktreePath: string; branch: string; baseRef: string },
  { settings, all, doubtful }: NewCopySettings,
): Promise<void> {
  const { repoRoot, worktreePath, branch, baseRef } = copy;
  await git.inProject(
    repoRoot,
    ["worktree", "add", "--no-checkout", "-b", branch, worktreePath, baseRef],
    { env: await hooksOff(git, repoRoot), timeoutMs: GIT_FILES_TIMEOUT_MS },
  );
  const record = await recordOfCopy(worktreePath);
  if (record === null) throw new Error(`Git did not make a copy in ${worktreePath}.`);
  const { adminDir, commonDir } = record;
  const head = await git.onRecord(record, ["rev-parse", "--verify", "HEAD^{commit}"]);
  await withViewDir(worktreePath, async (dir) => {
    const own = await makeOwnRepository(dir, {
      objects: join(commonDir, "objects"),
      head: head.stdout.trim(),
      settings: {
        ...settings,
        // Not only what decides on files: a partial clone fetches some of them, and Git LFS its
        // own, by the settings of the remote. What included files say is in the list already.
        config: [
          ...filtersInPlace(
            all.filter(({ key }) => !OF_ITS_FOLDER.test(key)),
            doubtful,
          ),
          ...settings.config.filter(({ key }) => key === "lfs.storage"),
        ],
      },
      workTree: worktreePath,
      index: join(adminDir, "index"),
      // Git has copied his choice of files to the copy's own folder.
      sparse: await sparseCheckoutOf(all, join(adminDir, "info", "sparse-checkout")),
      shallowAs: commonDir,
    });
    await git
      .inOwn(own, ["reset", "--hard", "--quiet", "--no-recurse-submodules"], {
        env: doubtful.length === 0 ? MAY_FETCH : {},
        timeoutMs: GIT_FILES_TIMEOUT_MS,
      })
      .catch((error: unknown) => {
        if (doubtful.length === 0 || !(error instanceof Error)) throw error;
        const names = shortList([...new Set(doubtful.map(({ name }) => name))]);
        throw new Error(
          `${error.message}\nYour project's git settings name programs that an earlier worker may have put there (${names}), so git was not allowed to fetch anything. If you did not set them, remove each with "git config --unset-all <name>" in ${repoRoot}, then try again.`,
          { cause: error },
        );
      });
  });
}

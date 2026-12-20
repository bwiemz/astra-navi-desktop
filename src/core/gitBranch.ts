import { dirname, join } from "node:path";
import { gitDirOfWorkTree, readSmallFile } from "./gitRepoSafety.ts";

/** The branch a project is on, or the short sha when HEAD points at a commit. */
export type GitBranchInfo = { branch: string } | { detached: string };

const BRANCH_PREFIX = "ref: refs/heads/";
const FULL_SHA = /^[0-9a-f]{40}$/i;
/** HEAD is one short line; anything larger is not a HEAD file. */
const HEAD_LIMIT = 4096;

/**
 * The branch of the repository a project lives in, read from its HEAD file. Git is never run:
 * a repository can configure git to start programs, and this is asked once per build result.
 * Walks up from `startDir` to the first folder with a `.git`; null when there is none or
 * HEAD cannot be read.
 */
export async function readGitBranch(startDir: string): Promise<GitBranchInfo | null> {
  let dir = startDir;
  for (;;) {
    const gitDir = await gitDirOfWorkTree(dir);
    if (gitDir === null) return null;
    if (gitDir !== "none") return readHead(gitDir);
    const parent = dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

async function readHead(gitDir: string): Promise<GitBranchInfo | null> {
  let text: string;
  try {
    text = (await readSmallFile(join(gitDir, "HEAD"), HEAD_LIMIT)).toString("utf8").trim();
  } catch {
    return null;
  }
  if (text.startsWith(BRANCH_PREFIX)) {
    const branch = text.slice(BRANCH_PREFIX.length);
    return branch === "" ? null : { branch };
  }
  return FULL_SHA.test(text) ? { detached: text.slice(0, 7) } : null;
}

/** "main", "detached:abc1234", or "-" when the branch is unknown. */
export function branchLabel(info: GitBranchInfo | null): string {
  if (info === null) return "-";
  return "branch" in info ? info.branch : `detached:${info.detached}`;
}

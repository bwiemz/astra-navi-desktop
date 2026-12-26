import { readdir } from "node:fs/promises";
import { onDisk, shortList, shownPath, type GitPath } from "./worktreeListing.ts";
import type { OwnRepository, WorktreeGit } from "./worktreeGit.ts";

/**
 * Git opens the files named `.gitattributes` and `.gitignore` in each folder it comes to, and one
 * that is a pipe holds it up until somebody writes to it. A worker can make one, so each is looked
 * at first, and never opened. A link or a folder of that name git passes over by itself.
 */

const RULE_FILES: ReadonlySet<string> = new Set([".gitattributes", ".gitignore"]);
const FOLDERS_AT_ONCE = 16;

/** Those in a copy that are neither a file, a folder nor a link; the ones nearest the top first. */
async function oddRuleFiles(copy: string): Promise<GitPath[]> {
  // Windows has nothing of that kind among its files.
  if (process.platform === "win32") return [];
  const odd: GitPath[] = [];
  let folders = ["" as GitPath];
  while (folders.length > 0) {
    const below: GitPath[] = [];
    while (folders.length > 0) {
      const some = folders.splice(-FOLDERS_AT_ONCE);
      const lists = await Promise.all(
        some.map((folder) =>
          readdir(onDisk(copy, folder), { withFileTypes: true, encoding: "latin1" }).catch(
            () => [],
          ),
        ),
      );
      for (const [i, list] of lists.entries()) {
        for (const entry of list) {
          const path = `${some[i] ?? ""}${entry.name}` as GitPath;
          if (entry.isDirectory()) below.push(`${path}/` as GitPath);
          else if (RULE_FILES.has(entry.name) && !entry.isFile() && !entry.isSymbolicLink())
            odd.push(path);
        }
      }
    }
    folders = below;
  }
  return odd;
}

function isIgnored(git: WorktreeGit, own: OwnRepository, folder: string): Promise<boolean> {
  // With a slash at its end git would open what is in the folder.
  const input = `${folder.slice(0, -1)}\0`;
  return git.inOwn(own, ["check-ignore", "-q", "-z", "--stdin"], { input, bytes: true }).then(
    () => true,
    () => false,
  );
}

/**
 * Refuses a copy in which git would wait for good, with the way out. `own` reads that copy. In a
 * folder that git ignores it opens nothing, so there such a file is no matter.
 */
export async function refuseOddRuleFiles(
  git: WorktreeGit,
  own: OwnRepository,
  copy: string,
): Promise<void> {
  const named: GitPath[] = [];
  const namedIn = new Set<string>();
  for (const path of await oddRuleFiles(copy)) {
    const folder = path.slice(0, path.lastIndexOf("/") + 1);
    // Git would open the ones above to say more of this one. It is named once those are gone.
    if ([...namedIn].some((above) => above !== folder && folder.startsWith(above))) continue;
    if (folder !== "" && !namedIn.has(folder) && (await isIgnored(git, own, folder))) continue;
    named.push(path);
    namedIn.add(folder);
  }
  if (named.length === 0) return;
  throw new Error(
    `${shortList(named.map(shownPath))}: not a file, but something that git would wait at for good, such as a pipe. So nothing here was read. Delete it in ${copy} to see the work and merge it, or discard this copy.`,
  );
}

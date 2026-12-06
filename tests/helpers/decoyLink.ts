import { readFile, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";

/**
 * A link planted at a name a writer once wrote through (its old fixed `.tmp` name, or the
 * target itself), leading to a file that is not hers in the same test folder. After the save,
 * `untouched()` says whether that file still holds what it held.
 */
export async function plantDecoyLink(
  at: string,
  folder: string,
): Promise<{ decoy: string; untouched: () => Promise<boolean> }> {
  const decoy = join(folder, `decoy-${Math.random().toString(16).slice(2)}.txt`);
  const before = "not hers\n";
  await writeFile(decoy, before);
  await symlink(decoy, at);
  return { decoy, untouched: async () => (await readFile(decoy, "utf8")) === before };
}

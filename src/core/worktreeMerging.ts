import type { Stats } from "node:fs";
import { mkdir, readdir, rm, rmdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
  failureOf,
  GIT_FILES_TIMEOUT_MS,
  type OwnRepository,
  type WorktreeGit,
} from "./worktreeGit.ts";
import { lendSharedIndex } from "./worktreeIndex.ts";
import {
  asIndexListing,
  GITLINK_MODE,
  onDisk,
  parseRawDiff,
  pathsThatDiffer,
  shortList,
  shownPath,
  splitPaths,
  type ChangedEntry,
  type GitPath,
} from "./worktreeListing.ts";
import { makeOwnRepository, withViewDir } from "./worktreeOwnRepository.ts";
import {
  areHonest,
  changesIn,
  filesWithOtherContent,
  openOwnersFolder,
  statOf,
  withWhatGitHas,
} from "./worktreeOwnersFolder.ts";
import type { CopyRecords, OpenCopy } from "./worktreeRecords.ts";
import { hooksOff, laterPrograms, mergeDriversFor } from "./worktreeSettings.ts";
import type { MissionWorktreeInfo } from "./worktreeTypes.ts";

/**
 * Brings a worker's commit into the owner's folder.
 *
 * The merge itself is made off to the side, in a git folder of our own. So it is known which
 * files it would write before one of the owner's is touched, and the owner's folder only ever
 * sees a plain step forward (`--ff-only`), which git either takes as a whole or refuses. What
 * git wrote is then compared with what was shown, and only after that does his branch move.
 */

/** The owner may commit while a merge is being made; it is then made again. */
const MAX_ATTEMPTS = 3;
const MAX_NAMED = 1000;

const COMMIT_IDENTITY_ARGS: readonly string[] = [
  "-c",
  "user.name=Astra Mission",
  "-c",
  "user.email=astra-mission@local",
];
/** The owner's own options for a merge must not change what this one does, or start a program. */
const PLAIN_MERGE: readonly string[] = [
  "--commit",
  "--no-edit",
  "--no-stat",
  "--no-autostash",
  "--no-verify-signatures",
];

export type BringOutcome =
  | { kind: "merged"; commit: string }
  | { kind: "conflict"; files: string[] }
  /** Files of the owner's that git does not keep, where the merge would write its own. */
  | { kind: "in_the_way"; files: string[] }
  /** Files that git would have made something else of than what the owner was shown. */
  | { kind: "not_as_shown"; files: string[] }
  | { kind: "failed"; reason: string };

/** A commit of what the owner was shown of a copy. */
export interface ShownCommit {
  commit: string;
  /** All that is in it, as `git ls-files -s -z` printed it when the copy was read. */
  listed: string;
}

/** What a merge makes, before it goes into the owner's folder. */
interface Made extends ShownCommit {
  changes: ChangedEntry[];
}

const parentOf = (path: GitPath): GitPath => dirname(path) as GitPath;

/** Every file and link under `folder`, as paths from `root`. Empty folders hold nothing to lose. */
async function filesUnder(root: string, folder: GitPath, out: GitPath[] = []): Promise<GitPath[]> {
  const options = { withFileTypes: true, encoding: "buffer" } as const;
  for (const entry of await readdir(onDisk(root, folder), options)) {
    if (out.length >= MAX_NAMED) break;
    const name = entry.name.toString("latin1");
    const path = `${folder}/${name}` as GitPath;
    // A repository's own folder is one thing to its owner.
    if (entry.isDirectory() && name !== ".git") await filesUnder(root, path, out);
    else out.push(path);
  }
  return out;
}

/**
 * The files in the owner's folder that a merge would write over although his last commit doesn't
 * have them: untracked and ignored ones, such as `.env`, and all there is in the folder of a
 * submodule, of which a commit has no more than a number. `changes` are what the merge changes
 * in that commit, and everything git keeps in the folder is taken to be as committed.
 */
export async function ownersFilesInTheWay(
  repoRoot: string,
  changes: readonly ChangedEntry[],
): Promise<string[]> {
  const removed = new Set(changes.filter(({ status }) => status === "D").map(({ path }) => path));
  const folded = (path: GitPath): string => shownPath(path).normalize("NFC").toLowerCase();
  const removedByFoldedName = new Map([...removed].map((path) => [folded(path), path]));
  const inTheWay = new Set<GitPath>();
  // Where a system takes `Readme` and `README` for one name, a file found under the new name may
  // be the very one that the merge renames.
  const isRenamed = async (path: GitPath, found: Stats): Promise<boolean> => {
    const old = removedByFoldedName.get(folded(path));
    if (old === undefined || old === path) return false;
    const st = await statOf(repoRoot, old);
    return st !== null && st.ino === found.ino && st.dev === found.dev;
  };
  const folders = new Map<string, boolean>();
  /**
   * Whether `folder` is there and stays, so that files in it could be in the way. Where there is a
   * file or link instead, the merge makes the folder: from nothing if it takes that away, and
   * else that is itself in the way. What a link leads to is not touched.
   */
  const isFolder = async (folder: GitPath): Promise<boolean> => {
    if (folder === ".") return true;
    const known = folders.get(folder);
    if (known !== undefined) return known;
    let found = false;
    if (await isFolder(parentOf(folder))) {
      const st = await statOf(repoRoot, folder);
      found = st?.isDirectory() === true;
      if (st && !found && !removed.has(folder) && !(await isRenamed(folder, st))) {
        inTheWay.add(folder);
      }
    }
    folders.set(folder, found);
    return found;
  };
  for (const { path, status, oldMode, newMode } of changes) {
    if (status !== "A" && (oldMode !== GITLINK_MODE || status === "D")) continue;
    if (!(await isFolder(parentOf(path)))) continue;
    const st = await statOf(repoRoot, path);
    if (st === null) continue;
    if (!st.isDirectory()) {
      if (!(await isRenamed(path, st))) inTheWay.add(path);
    } else if (newMode !== GITLINK_MODE) {
      // A file goes where a folder is. What git keeps in it is removed by the merge.
      const files = await filesUnder(repoRoot, path);
      for (const file of files) if (!removed.has(file)) inTheWay.add(file);
    }
  }
  return [...inTheWay].map(shownPath).sort();
}

/** Removes a folder in which there is nothing but empty folders, and adds them all to `taken`. */
async function takeEmptyFolder(root: string, folder: GitPath, taken: GitPath[]): Promise<void> {
  const place = onDisk(root, folder);
  if (!(await statOf(root, folder))?.isDirectory()) throw new Error("There is something here.");
  for (const name of await readdir(place, { encoding: "buffer" })) {
    await takeEmptyFolder(root, `${folder}/${name.toString("latin1")}` as GitPath, taken);
  }
  await rmdir(place);
  taken.push(folder);
}

/**
 * Takes away the folders of submodules where a merge puts a file, there or in place of a folder
 * around them. Git would delete them with all that they hold by then, without a look; here one
 * that something came into since the last look stays. An empty file holds the place of each until
 * git is there, so that nothing comes into it any more. Returns the folders to give back when
 * there is no merge, and what is in the way.
 */
async function takeEmptyFolders(
  repoRoot: string,
  changes: readonly ChangedEntry[],
): Promise<{ taken: GitPath[]; inTheWay: string[] }> {
  const taken: GitPath[] = [];
  const written = new Set(
    changes
      .filter(({ status, newMode }) => status !== "D" && newMode !== GITLINK_MODE)
      .map(({ path }) => path),
  );
  const goesUnder = (path: GitPath): boolean =>
    path !== "." && (written.has(path) || goesUnder(parentOf(path)));
  for (const { path, oldMode } of changes) {
    if (oldMode !== GITLINK_MODE || !goesUnder(path)) continue;
    if ((await statOf(repoRoot, path)) === null) continue;
    try {
      await takeEmptyFolder(repoRoot, path, taken);
      await writeFile(onDisk(repoRoot, path), "", { flag: "wx" });
    } catch {
      await giveBackFolders(repoRoot, taken);
      const inTheWay = await ownersFilesInTheWay(repoRoot, changes);
      return { taken: [], inTheWay: inTheWay.length > 0 ? inTheWay : [shownPath(path)] };
    }
  }
  return { taken, inTheWay: [] };
}

async function giveBackFolders(repoRoot: string, taken: readonly GitPath[]): Promise<void> {
  for (const path of taken.toReversed()) {
    const place = onDisk(repoRoot, path);
    const st = await statOf(repoRoot, path);
    if (st?.isFile() && st.size === 0) await rm(place, { force: true }).catch(() => undefined);
    await mkdir(place).catch(() => undefined);
  }
}

export class CopyMerger {
  private readonly git: WorktreeGit;
  private readonly records: CopyRecords;

  constructor(git: WorktreeGit, records: CopyRecords) {
    this.git = git;
    this.records = records;
  }

  /** Makes a commit of the copy's content, on top of the commit the copy is on. */
  async commitContent(
    entry: MissionWorktreeInfo,
    content: { head: string; tree: string },
    message: string,
  ): Promise<string> {
    const { repoRoot } = entry;
    const { stdout } = await this.git.inProject(repoRoot, [
      "rev-parse",
      "--verify",
      `${content.head}^{tree}`,
    ]);
    if (stdout.trim() === content.tree) return content.head;
    const made = await this.git.inProject(repoRoot, [
      ...COMMIT_IDENTITY_ARGS,
      "commit-tree",
      content.tree,
      "-p",
      content.head,
      "-m",
      message,
    ]);
    return made.stdout.trim();
  }

  /** The files of the owner's in the folder that he has changed or added and not committed. */
  async ownChanges(entry: MissionWorktreeInfo): Promise<string[]> {
    const { commit } = await this.headOf(entry.repoRoot);
    if (commit === null) return [];
    const changed = await this.inFolder(entry, commit, (own) => changesIn(this.git, own));
    return changed.map(shownPath);
  }

  private async inFolder<T>(
    entry: MissionWorktreeInfo,
    head: string,
    use: (own: OwnRepository) => Promise<T>,
  ): Promise<T> {
    const opened = await this.records.open(entry);
    return withViewDir(entry.worktreePath, async (dir) =>
      use(await openOwnersFolder(this.git, dir, entry.repoRoot, opened, head)),
    );
  }

  /** The commit the owner's folder is on, and its branch: null when its HEAD is detached. */
  private async headOf(
    repoRoot: string,
  ): Promise<{ commit: string | null; branch: string | null }> {
    const { stdout } = await this.git
      .inProject(repoRoot, ["rev-parse", "HEAD^{commit}", "--symbolic-full-name", "HEAD"])
      .catch(() => ({ stdout: "" }));
    const [commit = "", ref = ""] = stdout.split(/\r?\n/);
    const heads = "refs/heads/";
    return {
      commit: commit || null,
      branch: ref.startsWith(heads) ? ref.slice(heads.length) : null,
    };
  }

  /**
   * Merges `shown` into what the owner's folder is on, or leaves everything as it was. `branch`
   * is the one it is to go to: the owner may switch to another meanwhile.
   */
  async bring(
    entry: MissionWorktreeInfo,
    shown: ShownCommit,
    branch: string | null,
  ): Promise<BringOutcome> {
    const { repoRoot } = entry;
    const opened = await this.records.open(entry);
    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt += 1) {
      const { commit: before } = await this.headOf(repoRoot);
      if (before === null)
        return { kind: "failed", reason: "The project has no commit to merge into." };
      const made = await this.combine(entry, opened, before, shown);
      if ("kind" in made) return made;
      if (made.commit === before) {
        const reason = `"${entry.baseBranch}" has had these changes before.`;
        return { kind: "failed", reason };
      }
      const inTheWay = await ownersFilesInTheWay(repoRoot, made.changes);
      if (inTheWay.length > 0) return { kind: "in_the_way", files: inTheWay };
      const now = await this.headOf(repoRoot);
      if (now.branch !== branch) {
        const reason = `You switched ${repoRoot} to ${now.branch ? `"${now.branch}"` : "another commit"} meanwhile.`;
        return { kind: "failed", reason };
      }
      if (now.commit !== before) continue;
      const outcome = await this.inFolder(entry, before, (own) =>
        this.stepTo(entry, own, before, made, branch),
      );
      if (outcome !== null) return outcome;
    }
    return {
      kind: "failed",
      reason: "The project kept changing meanwhile. Try again in a moment.",
    };
  }

  /**
   * Has git write what the merge changes into the owner's folder, looks at what it wrote, and
   * moves his branch. Null when he committed or switched branches meanwhile: his folder is then as
   * he left it.
   */
  private async stepTo(
    entry: MissionWorktreeInfo,
    own: OwnRepository,
    before: string,
    made: Made,
    branch: string | null,
  ): Promise<BringOutcome | null> {
    const { repoRoot } = entry;
    const emptied = await takeEmptyFolders(repoRoot, made.changes);
    if (emptied.inTheWay.length > 0) return { kind: "in_the_way", files: emptied.inTheWay };
    const isWhereItWas = async (): Promise<boolean> => {
      const now = await this.headOf(repoRoot);
      return now.commit === before && now.branch === branch;
    };
    const halfWay = (reason: string, files: readonly string[]): BringOutcome => ({
      kind: "failed",
      reason: `${reason} Git stopped half-way, and these files in ${repoRoot} are not as they were: ${shortList(files)}. "git status" there shows what is different.`,
    });
    try {
      await this.git.inOwn(
        own,
        [
          "merge",
          "--ff-only",
          // Git looks once more itself, right before it writes: none of the files may have
          // come up meanwhile, not even one that git ignores.
          "--no-overwrite-ignore",
          "--no-squash",
          ...PLAIN_MERGE,
          made.commit,
        ],
        { timeoutMs: GIT_FILES_TIMEOUT_MS },
      );
    } catch (error) {
      const failure = error instanceof Error ? error.message : String(error);
      const said = failureOf(error).stderr;
      await giveBackFolders(repoRoot, emptied.taken);
      // Git's word for having refused before it wrote anything. What is there then is not git's.
      const isUntouched = /^Aborting$/m.test(said);
      const left = isUntouched ? [] : await this.undo(repoRoot, own, made.changes);
      if (left.length > 0) return halfWay(failure, left);
      if (!(await isWhereItWas())) return null;
      const appeared = await ownersFilesInTheWay(repoRoot, made.changes);
      // Git also finds changes that it was told to say nothing of (`update-index
      // --assume-unchanged`), and lists such files each on a line of its own.
      const named = [...said.matchAll(/^\t(.+)\n/gm)].map((match) => match[1] ?? "");
      const files = appeared.length > 0 ? appeared : named;
      return files.length > 0 ? { kind: "in_the_way", files } : { kind: "failed", reason: failure };
    }

    let reason = `Git reported no error, but "${entry.baseBranch}" did not get the changes.`;
    const other = await this.notAsShown(repoRoot, own, made).catch((error: unknown) => {
      reason = error instanceof Error ? error.message : String(error);
      return null;
    });
    if (other?.length === 0 && (await isWhereItWas())) {
      if (await this.moveBranch(repoRoot, branch, before, made.commit)) {
        return { kind: "merged", commit: made.commit };
      }
    }
    const others = new Set(other);
    const isOther = ({ path, status }: ChangedEntry): boolean => status !== "D" && others.has(path);
    const written = [
      ...made.changes.filter((change) => !isOther(change)),
      ...(await withWhatGitHas(this.git, own, made.changes.filter(isOther)).catch(() => [])),
    ];
    const left = await this.goBack(repoRoot, own, before, written);
    await giveBackFolders(repoRoot, emptied.taken);
    if (other !== null && other.length > 0) {
      reason = `Git made something else of these files than you were shown: ${shortList(other.map(shownPath))}.`;
    }
    if (left.length > 0) return halfWay(reason, left);
    if (other === null) return { kind: "failed", reason };
    // A commit of his is in the index, which is his, and so it is no other content than shown.
    if (!(await isWhereItWas())) return null;
    return other.length > 0
      ? { kind: "not_as_shown", files: other.map(shownPath) }
      : { kind: "failed", reason };
  }

  /** The files in the owner's folder that are not what the merge was to make of them. */
  private async notAsShown(repoRoot: string, own: OwnRepository, made: Made): Promise<GitPath[]> {
    const { stdout } = await this.git.inOwn(own, ["ls-files", "-s", "-z"], { bytes: true });
    const other = pathsThatDiffer(made.listed, stdout);
    if (other.length > 0) return other;
    return filesWithOtherContent(this.git, own, repoRoot, made.changes);
  }

  /** Moves the owner's branch on, as his own `git merge` would; false when he did meanwhile. */
  private async moveBranch(
    repoRoot: string,
    branch: string | null,
    before: string,
    commit: string,
  ): Promise<boolean> {
    const ref = branch === null ? "HEAD" : `refs/heads/${branch}`;
    return this.git
      .inProject(
        repoRoot,
        [
          "update-ref",
          ...(branch === null ? ["--no-deref"] : []),
          "-m",
          `merge ${commit}: Fast-forward`,
          "--stdin",
        ],
        {
          input: `update ${ref} ${commit} ${before}\nupdate ORIG_HEAD ${before}\n`,
          env: await hooksOff(this.git, repoRoot),
        },
      )
      .then(
        () => true,
        () => false,
      );
  }

  /** The commit that merging `commit` onto `before` gives, and what it changes there. */
  private async combine(
    entry: MissionWorktreeInfo,
    { record, settings }: OpenCopy,
    before: string,
    shown: ShownCommit,
  ): Promise<Made | BringOutcome> {
    const { commit } = shown;
    return withViewDir(entry.worktreePath, async (dir) => {
      const objects = join(record.commonDir, "objects");
      const plain = await makeOwnRepository(join(dir, "plain"), { objects });
      const changesFrom = async (from: string, to: string): Promise<ChangedEntry[]> => {
        const { stdout } = await this.git.inOwn(
          plain,
          ["diff-tree", "-r", "--raw", "-z", "--no-renames", "--ignore-submodules=none", from, to],
          { timeoutMs: GIT_FILES_TIMEOUT_MS, bytes: true },
        );
        return parseRawDiff(stdout);
      };
      if (await this.git.isAncestor(entry.repoRoot, before, commit)) {
        return { ...shown, changes: await changesFrom(before, commit) };
      }
      // From here on git goes by what it finds under the commit's number.
      const held = await this.git.inOwn(plain, ["ls-tree", "-r", "-z", "--full-tree", commit], {
        bytes: true,
      });
      const replaced = pathsThatDiffer(shown.listed, asIndexListing(held.stdout));
      if (replaced.length > 0) return { kind: "not_as_shown", files: replaced.map(shownPath) };
      const workTree = join(dir, "tree");
      await mkdir(workTree);
      const aside = await makeOwnRepository(join(dir, "merge"), {
        objects,
        head: before,
        settings: {
          ...settings,
          config: mergeDriversFor(
            settings.config,
            entry.repoRoot,
            await laterPrograms(this.git, entry.repoRoot, settings),
          ),
        },
        // Only what git keeps is merged; nothing is to be filled in for the owner's folder yet.
        withoutFilters: "all",
        workTree,
        index: join(dir, "index"),
        // The one kind of file that says how others are merged has to be there.
        sparse: { on: true, cone: false, patterns: ".gitattributes\n" },
        shallowAs: record.commonDir,
      });
      const run = (args: readonly string[]): Promise<string> =>
        this.git
          .inOwn(aside, args, { timeoutMs: GIT_FILES_TIMEOUT_MS, bytes: true })
          .then(({ stdout }) => stdout);
      await run(["read-tree", "-m", "-u", before]);
      try {
        await run([
          ...COMMIT_IDENTITY_ARGS,
          "merge",
          "--no-ff",
          ...PLAIN_MERGE,
          "-m",
          `Merge branch '${entry.branch}'`,
          commit,
        ]);
      } catch (error) {
        const unmerged = splitPaths(await run(["ls-files", "-z", "--unmerged"]));
        const files = new Set(
          unmerged.map((line) => shownPath(line.slice(line.indexOf("\t") + 1) as GitPath)),
        );
        return files.size > 0
          ? { kind: "conflict", files: [...files] }
          : { kind: "failed", reason: error instanceof Error ? error.message : String(error) };
      }
      const merged = (await run(["rev-parse", "--verify", "HEAD^{commit}"])).trim();
      const changes = await changesFrom(before, merged);
      // A file that both sides changed is made of what git found under the numbers of theirs.
      const taken = new Set(shown.listed.split("\0").map((line) => line.split(" ", 2)[1]));
      const mixed = changes.filter(
        ({ status, newObject }) => status !== "D" && !taken.has(newObject),
      );
      if (mixed.length > 0) {
        const shared = (await this.git.sharedCommit(entry.repoRoot, before, commit)) ?? before;
        const sides = await Promise.all([changesFrom(shared, before), changesFrom(shared, commit)]);
        const parts = sides.flat().flatMap((one) => [one.oldObject, one.newObject]);
        const objects = [...new Set(parts)].filter((object) => !/^0+$/.test(object));
        if (!(await areHonest(this.git, plain, objects)))
          return { kind: "not_as_shown", files: mixed.map(({ path }) => shownPath(path)) };
      }
      return { commit: merged, listed: await run(["ls-files", "-s", "-z"]), changes };
    });
  }

  /**
   * Has git take back a merge that it wrote to the end. It leaves everything alone when the owner
   * changed one of the files since; each is then looked at by itself. Returns the files that are
   * not as they were.
   */
  private async goBack(
    repoRoot: string,
    own: OwnRepository,
    before: string,
    changes: readonly ChangedEntry[],
  ): Promise<string[]> {
    const isBack = await this.git
      .inOwn(own, ["checkout", "--quiet", "--detach", "--no-overwrite-ignore", before], {
        timeoutMs: GIT_FILES_TIMEOUT_MS,
      })
      .then(
        () => true,
        () => false,
      );
    if (isBack) return [];
    const entries = changes.map(({ path, status, oldMode, oldObject }) =>
      status === "A" ? `0 ${oldObject}\t${path}\0` : `${oldMode} ${oldObject}\t${path}\0`,
    );
    await this.git
      .inOwn(own, ["update-index", "-z", "--index-info"], { input: entries.join(""), bytes: true })
      .catch(() => undefined);
    await writeFile(join(own.dir, "HEAD"), `${before}\n`);
    return this.undo(repoRoot, own, changes);
  }

  /**
   * Takes back what a merge had already written when git stopped, such as on a full disk. The
   * folder was as committed before, so what now differs and is what the merge writes there is
   * the merge's. Returns the files that are neither that nor as they were.
   */
  private async undo(
    repoRoot: string,
    own: OwnRepository,
    changes: readonly ChangedEntry[],
  ): Promise<string[]> {
    const byPath = new Map(changes.map((change) => [change.path, change]));
    const differing = async (): Promise<GitPath[]> =>
      (await changesIn(this.git, own)).filter((path) => byPath.has(path));
    const restore: GitPath[] = [];
    for (const path of await differing()) {
      const change = byPath.get(path);
      if (!change || !(await this.isWritten(repoRoot, own, change))) continue;
      if (change.status !== "A") {
        restore.push(path);
        continue;
      }
      await rm(onDisk(repoRoot, path), { force: true });
      // Only an empty folder goes, and git keeps no empty folders.
      for (let folder = parentOf(path); folder !== "."; folder = parentOf(folder)) {
        const isGone = await rmdir(onDisk(repoRoot, folder)).then(
          () => true,
          () => false,
        );
        if (!isGone) break;
      }
    }
    if (restore.length > 0) {
      await this.git
        .inOwn(own, ["checkout-index", "-z", "--force", "--stdin"], {
          input: restore.map((path) => `${path}\0`).join(""),
          bytes: true,
          timeoutMs: GIT_FILES_TIMEOUT_MS,
        })
        .catch(() => undefined);
    }
    return (await differing()).map(shownPath);
  }

  /** Whether a file of the owner's is now just what a merge makes of it; a removed one is gone. */
  private async isWritten(
    repoRoot: string,
    own: OwnRepository,
    change: ChangedEntry,
  ): Promise<boolean> {
    const st = await statOf(repoRoot, change.path);
    // Git takes the old file away first, so none at all is the merge's doing too.
    if (st === null) return change.status !== "A";
    if (change.status === "D" || !(st.isFile() || st.isSymbolicLink())) return false;
    return (await filesWithOtherContent(this.git, own, repoRoot, [change])).length === 0;
  }

  /**
   * Makes `commit`, which holds what was shown of the copy, the copy's own last commit; its files
   * stay as they are. Once the base branch has that commit, by a merge here or by hand, the next
   * look shows only what is new. A branch that is not the copy's own may be the owner's: the
   * copy then leaves it rather than move it.
   */
  async recordInCopy(
    entry: MissionWorktreeInfo,
    copy: { head: string; onOwnBranch: boolean },
    commit: string,
  ): Promise<void> {
    if (commit === copy.head) return;
    try {
      const { record } = await this.records.open(entry);
      // Git changes nothing when the copy is no longer on the commit that was looked at.
      const move = copy.onOwnBranch ? ["update-ref"] : ["update-ref", "--no-deref"];
      await this.git.onRecord(record, [...move, "-m", "astra: merged", "HEAD", commit, copy.head], {
        env: await hooksOff(this.git, record),
      });
      await withViewDir(entry.worktreePath, async (dir) => {
        const index = join(record.adminDir, "index");
        const own = await makeOwnRepository(join(dir, "index"), {
          objects: join(record.commonDir, "objects"),
          index,
        });
        await lendSharedIndex(index, record.adminDir, own);
        await this.git.inOwn(own, ["read-tree", "-i", "-m", commit]);
      });
    } catch {
      // The copy then goes on showing these changes as not merged, which loses nothing.
    }
  }
}

import { createHash } from "node:crypto";
import { existsSync, type Stats } from "node:fs";
import { lstat, mkdir, readdir, readFile, rm, rmdir, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { isOtherRunOpen, ownStartStamp } from "./processStamp.ts";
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
  parseFilterNames,
  parseRawDiff,
  pathsThatDiffer,
  shortList,
  shownPath,
  splitPaths,
  textOf,
  type ChangedEntry,
  type GitPath,
} from "./worktreeListing.ts";
import type { MergeStep, WorkerNotes } from "./worktreeNotes.ts";
import { makeOwnRepository, withViewDir } from "./worktreeOwnRepository.ts";
import {
  areHonest,
  changesIn,
  filesWithOtherContent,
  openOwnersFolder,
  statOf,
  withWhatGitHas,
  type OwnersProject,
} from "./worktreeOwnersFolder.ts";
import type { CopyFolders, CopyRecords, OpenCopy } from "./worktreeRecords.ts";
import { hooksOff, laterPrograms, mergeDriversFor, presentSettings } from "./worktreeSettings.ts";
import type { MissionWorktreeInfo } from "./worktreeTypes.ts";

/**
 * Brings a worker's commit into the owner's folder.
 *
 * The merge itself is made off to the side, in a git folder of our own. So it is known which
 * files it would write before one of the owner's is touched, and the owner's folder only ever
 * sees a plain step forward (`--ff-only`), which git either takes as a whole or refuses. What
 * git wrote is then compared with what was shown, and only after that does his branch move.
 *
 * The app may be closed or killed at any point of that step. So it is noted before it begins, and
 * the next one to do something in the project ends what was cut short (`settle`).
 */

/** The owner may commit while a merge is being made; it is then made again. */
const MAX_ATTEMPTS = 3;
const MAX_NAMED = 1000;
/** Git is stopped long before, so a step that is noted as older is not under way any more. */
const STEP_ENDS_WITHIN_MS = 10 * 60_000;
/** A git that is still there writes something in this time; one that was killed leaves its lock. */
const GIT_IS_QUIET_FOR_MS = 5000;
const WAIT_FOR_GIT_MS = 30_000;
/** Git takes its lock right after a step is noted. The clock of a disk may be a little behind. */
const LOCK_IS_TAKEN_MS = [-5000, 30_000] as const;
const MAX_BEGUN_BYTES = 64 * 1024 * 1024;
/** Git writes one file after the other, or a few at once. */
const MAX_BEGUN_FILES = 32;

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
  /** `isHalfDone` when the owner's folder is not as it was. */
  | { kind: "failed"; reason: string; isHalfDone?: boolean };

/** Where a copy stood when it was read. */
export type CopyPlace = MergeStep["copy"];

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
const sha256 = (text: string): string => createHash("sha256").update(text, "latin1").digest("hex");

/** A change the other way round. */
function reversed(change: ChangedEntry): ChangedEntry {
  const { path, status, oldMode, newMode, oldObject, newObject } = change;
  return {
    path,
    status: status === "A" ? "D" : status === "D" ? "A" : status,
    oldMode: newMode,
    newMode: oldMode,
    oldObject: newObject,
    newObject: oldObject,
  };
}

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
  private readonly notes: WorkerNotes;
  private isClosing = false;

  constructor(git: WorktreeGit, records: CopyRecords, notes: WorkerNotes) {
    this.git = git;
    this.records = records;
    this.notes = notes;
  }

  /** From now on no merge begins to write into a folder of the owner's. */
  close(): void {
    this.isClosing = true;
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

  /**
   * Whether the owner has something of his own in the folder that he has not committed. A file of
   * a filter that is off here is not taken for that: it may only differ because of it. If it is
   * one that the merge writes to, git refuses.
   */
  async hasOwnChanges(entry: MissionWorktreeInfo): Promise<boolean> {
    const { repoRoot, worktreePath } = entry;
    const { commit } = await this.headOf(repoRoot);
    if (commit === null) return false;
    const opened = await this.records.open(entry);
    return withViewDir(
      worktreePath,
      async (dir) => (await this.ownChanges(repoRoot, dir, opened, commit)).length > 0,
    );
  }

  private async ownChanges(
    repoRoot: string,
    dir: string,
    { record, settings: atStart }: OwnersProject,
    head: string,
  ): Promise<GitPath[]> {
    const { commonDir } = record;
    const present = await presentSettings(this.git, repoRoot, commonDir, atStart);
    const { settings, withoutFilters } = present;
    const own = await openOwnersFolder(this.git, dir, repoRoot, { record, settings }, head);
    const changed = await changesIn(this.git, own);
    if (changed.length === 0 || withoutFilters.size === 0) return changed;
    const { stdout } = await this.git.inOwn(own, ["check-attr", "-z", "--stdin", "filter"], {
      input: changed.map((path) => `${path}\0`).join(""),
      bytes: true,
    });
    const filters = parseFilterNames(stdout);
    return changed.filter((_, i) => !withoutFilters.has(filters[i] ?? ""));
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
   * is the one it is to go to: the owner may switch to another meanwhile. The step stays noted
   * when it was merged, until `endStep`.
   */
  async bring(
    entry: MissionWorktreeInfo,
    shown: ShownCommit,
    branch: string | null,
    copy: CopyPlace,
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
      const app = { pid: process.pid, started: await ownStartStamp() };
      if (this.isClosing) return { kind: "failed", reason: "Astra is closing." };
      const step: MergeStep = {
        missionId: entry.missionId,
        worktreePath: entry.worktreePath,
        commonDir: opened.record.commonDir,
        branch,
        before,
        after: made.commit,
        listed: sha256(made.listed),
        isGoingBack: false,
        shown: shown.commit,
        copy,
        at: Date.now(),
        app,
      };
      await this.notes.change((notes) => {
        notes.steps.set(repoRoot, step);
      });
      const outcome = await this.inFolder(entry, before, (own) =>
        this.stepTo(entry, own, before, made, branch),
      );
      const isLeft =
        outcome?.kind === "merged" || (outcome?.kind === "failed" && outcome.isHalfDone);
      if (!isLeft) await this.endStep(repoRoot);
      if (outcome !== null) return outcome;
    }
    return {
      kind: "failed",
      reason: "The project kept changing meanwhile. Try again in a moment.",
    };
  }

  /** The last step into a folder of the owner's needs no more care. */
  endStep(repoRoot: string): Promise<void> {
    return this.notes.change((notes) => {
      notes.steps.delete(repoRoot);
    });
  }

  /** To be told when a copy is discarded: a merge from it that was cut short is not finished. */
  async giveUp(entry: MissionWorktreeInfo): Promise<void> {
    const { steps } = await this.notes.read();
    if (steps.get(entry.repoRoot)?.worktreePath !== entry.worktreePath) return;
    await this.changeStep(entry.repoRoot, { isGoingBack: true });
  }

  private changeStep(repoRoot: string, changes: Partial<MergeStep>): Promise<void> {
    return this.notes.change((notes) => {
      const step = notes.steps.get(repoRoot);
      if (step) notes.steps.set(repoRoot, { ...step, ...changes });
    });
  }

  /** The folders into which a merge is noted that was not ended. */
  async unsettled(): Promise<string[]> {
    return [...(await this.notes.read()).steps.keys()];
  }

  /**
   * Ends a merge into `repoRoot` that was cut short: finishes it when git had written all of it,
   * and else takes it back. That is only done while the folder has nothing in it but what one of
   * the two commits has. Otherwise all stays as it is, and what the owner is to know is returned.
   */
  async settle(repoRoot: string): Promise<string | null> {
    const step = (await this.notes.read()).steps.get(repoRoot);
    if (!step || !existsSync(repoRoot)) return null;
    if ((await this.git.commonDirOf(repoRoot)) === step.commonDir) {
      if (
        step.app !== null &&
        Date.now() - step.at < STEP_ENDS_WITHIN_MS &&
        (await isOtherRunOpen(step.app))
      )
        return `Astra is open a second time, and is merging "${step.missionId}" into ${repoRoot} there. Try again when that is done.`;
      // So that no other run of the app does the same meanwhile.
      const app = { pid: process.pid, started: await ownStartStamp() };
      await this.changeStep(repoRoot, { app });
      await mkdir(dirname(step.worktreePath), { recursive: true });
      const left = await withViewDir(step.worktreePath, (dir) =>
        this.endCutShort(repoRoot, dir, step),
      );
      if (left !== null)
        return `Astra was closed or stopped while it was merging "${step.missionId}" into ${repoRoot}. ${left}`;
    }
    await this.endStep(repoRoot);
    return null;
  }

  private async endCutShort(
    repoRoot: string,
    dir: string,
    step: MergeStep,
  ): Promise<string | null> {
    const { before, after, branch } = step;
    const objects = join(step.commonDir, "objects");
    const plain = await makeOwnRepository(join(dir, "plain"), { objects });
    // Without the commit nothing can be told to be the merge's.
    const changes = await this.changesBetween(plain, before, after).catch(() => []);
    const lock = await this.lockInTheWay(repoRoot, step, changes);
    if (lock !== null)
      return `Git is still at work there, or one that was stopped has left ${lock}. Try again in a moment. If no git is running there by then, delete that file.`;
    const now = await this.headOf(repoRoot);
    if (now.commit === after) {
      await this.recordInCopy({ ...step, repoRoot }, step.copy, step.shown);
      return null;
    }
    const see = `"git status" there shows what is not committed. Commit that, or put it aside with "git stash", then go on.`;
    const project = await this.records.projectOf(repoRoot, step);
    const changed = (head: string): Promise<GitPath[]> =>
      this.ownChanges(repoRoot, join(dir, `at-${head}`), project, head);
    if (now.commit !== before || now.branch !== branch) {
      const others = now.commit === null ? [] : await changed(now.commit);
      return others.length === 0
        ? null
        : `You have committed something or switched to another branch there since, so nothing was touched. Part of that merge may still be there, not committed: ${shortList(others.map(shownPath))}. ${see}`;
    }

    const leave = (files: readonly GitPath[]): string =>
      `Something else changed there since, so nothing was touched, and what the merge had written is still there, not committed. Changed since: ${shortList([...new Set(files.map(shownPath))].sort())}. ${see}`;
    const own = await openOwnersFolder(this.git, join(dir, "own"), repoRoot, project, before);
    const { stdout: listed } = await this.git.inOwn(own, ["ls-files", "-s", "-z"], { bytes: true });
    const isWritten = sha256(listed) === step.listed;
    const byPath = new Map(changes.map((change) => [change.path, change]));
    const differing = await changed(isWritten ? after : before);
    if (isWritten && !step.isGoingBack) {
      const other = await filesWithOtherContent(this.git, own, repoRoot, changes);
      if (differing.length + other.length > 0) return leave([...differing, ...other]);
      const failure = await this.moveBranch(repoRoot, branch, before, after);
      if (failure !== null)
        return `All its files are written, but they could not be committed just now: ${failure}`;
      await this.recordInCopy({ ...step, repoRoot }, step.copy, step.shown);
      return null;
    }

    const others = differing.filter((path) => !byPath.has(path));
    if (!isWritten) {
      const tree = ["ls-tree", "-r", "-z", "--full-tree", before];
      const held = await this.git.inOwn(plain, tree, { bytes: true });
      others.push(...pathsThatDiffer(asIndexListing(held.stdout), listed));
    }
    const asAfter = await this.written(repoRoot, own, changes);
    const asBefore = await this.written(repoRoot, own, changes.map(reversed));
    const neither = changes.filter(({ path }) => !asAfter.has(path) && !asBefore.has(path));
    const begun = await this.begun(repoRoot, own, neither);
    others.push(...neither.map(({ path }) => path).filter((path) => !begun.has(path)));
    if (others.length > 0) return leave(others);
    const left = await this.takeBack(repoRoot, own, before, changes);
    return left.length === 0
      ? null
      : `It could not be taken back altogether. These files are not as they were: ${shortList(left)}. ${see}`;
  }

  /**
   * Waits for a git that outlived the app. The locks of one that did not are taken away: the
   * owner's own git would stop at them as well. Returns one that has to stay, or null.
   */
  private async lockInTheWay(
    repoRoot: string,
    step: MergeStep,
    changes: readonly ChangedEntry[],
  ): Promise<string | null> {
    const files: string[] = [];
    const branch = step.branch === null ? [] : [`refs/heads/${step.branch}`];
    for (const name of ["index", "HEAD", "ORIG_HEAD", ...branch]) {
      const asked = ["rev-parse", "--git-path", `${name}.lock`];
      const { stdout } = await this.git.inProject(repoRoot, asked);
      files.push(resolve(repoRoot, stdout.replace(/\r?\n$/, "")));
    }
    const begin = performance.now();
    let last = "";
    let quietSince = begin;
    for (;;) {
      const stats: Stats[] = [];
      const locks: string[] = [];
      for (const file of files) {
        const lock = await lstat(file).catch(() => null);
        if (lock === null) continue;
        const age = lock.mtimeMs - step.at;
        const [from, to] = LOCK_IS_TAKEN_MS;
        // One that the owner's git holds for long, while he writes a message, has the index in it.
        if (age < from || age > (lock.size === 0 ? STEP_ENDS_WITHIN_MS : to)) return file;
        stats.push(lock);
        locks.push(file);
      }
      const [first] = locks;
      if (first === undefined) return null;
      for (const { path } of changes) {
        const st = await statOf(repoRoot, path);
        if (st) stats.push(st);
      }
      const seen = stats.map((st) => `${st.ino}:${st.size}:${st.mtimeMs}`).join();
      if (seen !== last) quietSince = performance.now();
      last = seen;
      if (performance.now() - quietSince > GIT_IS_QUIET_FOR_MS) {
        for (const file of locks) await rm(file, { force: true });
        return null;
      }
      if (performance.now() - begin > WAIT_FOR_GIT_MS) return first;
      await new Promise((done) => setTimeout(done, 200));
    }
  }

  /** Those of the changes whose file is `isBegun`. */
  private async begun(
    repoRoot: string,
    own: OwnRepository,
    changes: readonly ChangedEntry[],
  ): Promise<Set<GitPath>> {
    const out = new Set<GitPath>();
    if (changes.length > MAX_BEGUN_FILES) return out;
    for (const change of changes) {
      if (await this.isBegun(repoRoot, own, change)) out.add(change.path);
    }
    return out;
  }

  /**
   * Whether a file of the owner's is the start of what git was writing there when it was killed,
   * or the empty one that holds the place of a submodule's folder.
   */
  private async isBegun(
    repoRoot: string,
    own: OwnRepository,
    { path, oldMode, newMode, oldObject, newObject }: ChangedEntry,
  ): Promise<boolean> {
    const st = await statOf(repoRoot, path);
    if (!st?.isFile() || st.size > MAX_BEGUN_BYTES) return false;
    if (st.size === 0) return true;
    const has = (await readFile(onDisk(repoRoot, path))).toString("latin1");
    const name = textOf(path);
    for (const [mode, object] of [
      [newMode, newObject],
      [oldMode, oldObject],
    ] as const) {
      if (!mode.startsWith("100")) continue;
      for (const how of [["blob"], ...(name === null ? [] : [["--filters", `--path=${name}`]])]) {
        const whole = await this.git
          .inOwn(own, ["cat-file", ...how, object], { bytes: true, timeoutMs: GIT_FILES_TIMEOUT_MS })
          .catch(() => null);
        if (whole?.stdout.startsWith(has)) return true;
      }
    }
    return false;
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
      isHalfDone: true,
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
      const failure = await this.moveBranch(repoRoot, branch, before, made.commit);
      if (failure === null) return { kind: "merged", commit: made.commit };
      reason = failure;
    }
    const others = new Set(other);
    const isOther = ({ path, status }: ChangedEntry): boolean => status !== "D" && others.has(path);
    const written = [
      ...made.changes.filter((change) => !isOther(change)),
      ...(await withWhatGitHas(this.git, own, made.changes.filter(isOther)).catch(() => [])),
    ];
    await this.changeStep(repoRoot, { isGoingBack: true, at: Date.now() });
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

  /** Moves the owner's branch on, as his own `git merge` would. Else says why not. */
  private async moveBranch(
    repoRoot: string,
    branch: string | null,
    before: string,
    commit: string,
  ): Promise<string | null> {
    const ref = branch === null ? "HEAD" : `refs/heads/${branch}`;
    const move = [
      "update-ref",
      ...(branch === null ? ["--no-deref"] : []),
      "-m",
      `merge ${commit}: Fast-forward`,
      "--stdin",
    ];
    const input = `update ${ref} ${commit} ${before}\nupdate ORIG_HEAD ${before}\n`;
    return hooksOff(this.git, repoRoot)
      .then((env) => this.git.inProject(repoRoot, move, { input, env }))
      .then(
        () => null,
        (error: unknown) => (error instanceof Error ? error.message : String(error)),
      );
  }

  private async changesBetween(
    plain: OwnRepository,
    from: string,
    to: string,
  ): Promise<ChangedEntry[]> {
    const { stdout } = await this.git.inOwn(
      plain,
      ["diff-tree", "-r", "--raw", "-z", "--no-renames", "--ignore-submodules=none", from, to],
      { timeoutMs: GIT_FILES_TIMEOUT_MS, bytes: true },
    );
    return parseRawDiff(stdout);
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
      const changesFrom = (from: string, to: string): Promise<ChangedEntry[]> =>
        this.changesBetween(plain, from, to);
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
    return isBack ? [] : this.takeBack(repoRoot, own, before, changes);
  }

  /** As `goBack`, each file by itself. */
  private async takeBack(
    repoRoot: string,
    own: OwnRepository,
    before: string,
    changes: readonly ChangedEntry[],
  ): Promise<string[]> {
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
   * folder was as committed before, so what now differs and is what the merge writes there, or the
   * start of it, is the merge's. Returns the files that are neither that nor as they were.
   */
  private async undo(
    repoRoot: string,
    own: OwnRepository,
    changes: readonly ChangedEntry[],
  ): Promise<string[]> {
    const byPath = new Map(changes.map((change) => [change.path, change]));
    // Git says nothing of a new file that it is told to ignore.
    const added = changes.filter(({ status }) => status === "A").map(({ path }) => path);
    const differing = async (): Promise<GitPath[]> => {
      const found = new Set((await changesIn(this.git, own)).filter((path) => byPath.has(path)));
      for (const path of added) {
        const st = await statOf(repoRoot, path);
        if (st?.isFile() || st?.isSymbolicLink()) found.add(path);
      }
      return [...found];
    };
    // Git makes the folders of a file first, and may not have come to the file.
    const isEmptyAgain = async (path: GitPath): Promise<void> => {
      for (let folder = parentOf(path); folder !== "."; folder = parentOf(folder)) {
        // Only an empty folder goes, and git keeps no empty folders.
        const isGone = await rmdir(onDisk(repoRoot, folder)).then(
          () => true,
          () => false,
        );
        if (!isGone) break;
      }
    };
    const restore: GitPath[] = [];
    const found = (await differing()).flatMap((path) => byPath.get(path) ?? []);
    const written = await this.written(repoRoot, own, found);
    const rest = found.filter(({ path }) => !written.has(path));
    const begun = await this.begun(repoRoot, own, rest);
    for (const { path, status } of found) {
      if (!written.has(path) && !begun.has(path)) continue;
      if (status !== "A") {
        restore.push(path);
        continue;
      }
      const st = await statOf(repoRoot, path);
      if (st?.isDirectory()) continue;
      const seen = written.get(path);
      if (seen && (st?.mtimeMs !== seen.mtimeMs || st.size !== seen.size)) continue;
      await rm(onDisk(repoRoot, path), { force: true });
    }
    for (const path of new Map(added.map((path) => [parentOf(path), path])).values())
      await isEmptyAgain(path);
    // Git would delete a folder in the place of a file with all that is in it.
    for (const path of [...restore]) {
      if ((await statOf(repoRoot, path))?.isDirectory()) restore.splice(restore.indexOf(path), 1);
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

  /**
   * Those of the changes that the owner's files are now just what a merge makes of, with what the
   * system says of each file; one that the merge removes is gone.
   */
  private async written(
    repoRoot: string,
    own: OwnRepository,
    changes: readonly ChangedEntry[],
  ): Promise<Map<GitPath, Stats | null>> {
    const stats = new Map<GitPath, Stats | null>();
    for (const { path } of changes) stats.set(path, await statOf(repoRoot, path));
    const other = new Set(await filesWithOtherContent(this.git, own, repoRoot, changes));
    const isWritten = ({ path, status, newMode }: ChangedEntry): boolean => {
      const st = stats.get(path) ?? null;
      // Git takes the old file away first, so none at all is the merge's doing too.
      if (st === null) return status !== "A";
      if (st.isDirectory()) return status === "D" || newMode === GITLINK_MODE;
      return status !== "D" && (st.isFile() || st.isSymbolicLink()) && !other.has(path);
    };
    for (const change of changes) if (!isWritten(change)) stats.delete(change.path);
    return stats;
  }

  /**
   * Makes `commit`, which holds what was shown of the copy, the copy's own last commit; its files
   * stay as they are. Once the base branch has that commit, by a merge here or by hand, the next
   * look shows only what is new. A branch that is not the copy's own may be the owner's: the
   * copy then leaves it rather than move it.
   */
  async recordInCopy(entry: CopyFolders, copy: CopyPlace, commit: string): Promise<void> {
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

import { createHash } from "node:crypto";
import { constants as fsConstants, existsSync } from "node:fs";
import { copyFile, lstat, mkdtemp, readdir, realpath, rename, utimes } from "node:fs/promises";
import { join, resolve } from "node:path";
import { gitDirOfWorkTree, readSmallFile } from "./gitRepoSafety.ts";
import { openNoFollow } from "./noFollowOpen.ts";
import { canonicalJsonBytes } from "./pluginSdk.ts";
import {
  GIT_FILES_TIMEOUT_MS,
  type GitOutput,
  type OwnRepository,
  type WorktreeGit,
} from "./worktreeGit.ts";
import {
  GITLINK_MODE,
  parseIndexEntries,
  parseRawDiff,
  readsAsText,
  readSections,
  shortList,
  splitNul,
  type ChangedEntry,
} from "./worktreeListing.ts";
import type { CopyRecords, OpenCopy } from "./worktreeRecords.ts";
import {
  filtersOfProject,
  laterPrograms,
  lendSharedIndexes,
  makeObjectStore,
  makeOwnRepository,
  withViewDir,
} from "./worktreeSettings.ts";
import type { MissionWorktreeInfo, WorktreeDiffPreview } from "./worktreeTypes.ts";

/** Reads what a worker's copy holds, for the owner to look at and for a merge to take. */

const MAX_DIFF_PREVIEW_BYTES = 256 * 1024;
const MAX_IGNORED_PATHS_LISTED = 50;
const MAX_STAT_FILES = 200;
const MAX_LOOSE_COMMITS = 20;
const MAX_REMOTE_BRANCHES = 5000;
const NO_OBJECT = "0".repeat(40);
export const NOT_CARRIED_WHY =
  "they can't be read, need a filter program that Astra must not run on a worker's files, or are a git repository of their own (a submodule's commits must be pushed first)";
/** A file beside a copy's folder, named after it, that goes when the copy goes. */
export const KEPT_INDEX_SUFFIX = ".index";

/** Where a copy stands, before its files are read. */
interface CopyState {
  head: string;
  /** The branch the copy is on; null when its HEAD is detached. */
  branch: string | null;
  indexFile: string;
  /** Changes whenever git writes the copy's index, which decides what counts as part of it. */
  indexStamp: string;
  /** Changes whenever the project's own settings do. */
  settingsStamp: string;
}

/** The full content of a copy at one moment, as git would commit it. */
export interface CopyContent {
  head: string;
  tree: string;
  unreadable: string[];
  /** The nested repositories in the index it was read into. */
  nested: NestedRepository[];
}

/** A nested repository that an index holds as a commit number. */
interface NestedRepository {
  path: string;
  object: string;
  skipWorktree: boolean;
  /** In the copy's own index, so its folder may be there without its files. */
  known: boolean;
}

/** The difference between two trees, as the owner is shown it. */
interface ShownChanges {
  paths: string[];
  nested: ChangedEntry[];
  stat: string;
  text: string;
  cutFiles: string[];
  /** Files in need of a filter that must not run on them, so what git would keep is not known. */
  filterMissing: string[];
}

/** What the commits say, which stays as it is for the same commits. */
interface History {
  key: string;
  from: string;
  committedCount: number;
  unshownCommits: number;
}

/**
 * What the last look at a copy saw. Its index is kept too: with it git finds out by reading only
 * the files that changed since whether anything did, and a copy that did not change needs no new
 * diff. One that did is read in full again, all that is not committed in it.
 */
interface LastLook {
  indexStamp: string;
  settingsStamp: string;
  tree: string;
  nested: NestedRepository[];
  history: History;
  changes: ShownChanges;
}

/** What one look works with: a folder of its own, and the git folders in it. */
interface View {
  dir: string;
  worktreePath: string;
  opened: OpenCopy;
  /** Filters among the project's settings that must not run on the copy's files. */
  withoutFilters: ReadonlySet<string>;
  /** For new objects that are only looked at. It also has every object of the repository. */
  store: string;
  /** Reads the copy's files as the project's settings say. */
  files: OwnRepository;
  /** Compares and shows content as it is: no attribute or setting calls text binary there. */
  plain: OwnRepository;
}

/** Whether a folder holds any file or link at all. */
async function holdsFiles(folder: string): Promise<boolean> {
  for (const entry of await readdir(folder, { withFileTypes: true })) {
    if (!entry.isDirectory() || (await holdsFiles(join(folder, entry.name)))) return true;
  }
  return false;
}

/** The commits a nested repository last saw on its remotes, read from its files as data. */
async function remoteCommits(gitDir: string): Promise<string[]> {
  const commits = new Set<string>();
  const packed = await readSmallFile(join(gitDir, "packed-refs"), 1 << 24).then(
    (bytes) => bytes.toString("latin1"),
    () => "",
  );
  for (const [, commit = ""] of packed.matchAll(/^([0-9a-f]{40}) refs\/remotes\//gm))
    commits.add(commit);
  const folder = join(gitDir, "refs", "remotes");
  const names = await readdir(folder, { recursive: true }).catch((): string[] => []);
  for (const name of names.slice(0, MAX_REMOTE_BRANCHES)) {
    const text = await readSmallFile(join(folder, name), 256).catch(() => null);
    const commit = text?.toString("latin1").trim() ?? "";
    if (/^[0-9a-f]{40}$/.test(commit)) commits.add(commit);
  }
  return [...commits].slice(0, MAX_REMOTE_BRANCHES);
}

/** The first `limit` bytes of a text file, and whether that is all of it. */
async function readStart(file: string, limit: number): Promise<{ text: string; whole: boolean }> {
  const handle = await openNoFollow(file, fsConstants.O_RDONLY);
  try {
    const { size } = await handle.stat();
    const bytes = Buffer.alloc(Math.min(size, limit));
    let filled = 0;
    while (filled < bytes.length) {
      const { bytesRead } = await handle.read(bytes, filled, bytes.length - filled, filled);
      if (bytesRead === 0) break;
      filled += bytesRead;
    }
    return { text: bytes.subarray(0, filled).toString("utf8"), whole: size <= limit };
  } finally {
    await handle.close().catch(() => undefined);
  }
}

export class CopyReader {
  private readonly git: WorktreeGit;
  private readonly records: CopyRecords;
  private readonly lastLooks = new Map<string, LastLook>();

  constructor(git: WorktreeGit, records: CopyRecords) {
    this.git = git;
    this.records = records;
  }

  forget(missionId: string): void {
    this.lastLooks.delete(missionId);
  }

  private async withView<T>(
    entry: MissionWorktreeInfo,
    forMerge: boolean,
    look: (view: View, state: CopyState) => Promise<T>,
  ): Promise<T> {
    const opened = await this.records.open(entry);
    const state = await this.stateOf(opened);
    const { worktreePath, repoRoot } = entry;
    return withViewDir(worktreePath, async (dir) => {
      const { record, settings } = opened;
      const objects = join(record.commonDir, "objects");
      const store = await makeObjectStore(join(dir, "objects"), objects);
      const withoutFilters = filtersOfProject(settings, worktreePath, repoRoot);
      const files = await makeOwnRepository(join(dir, "files"), {
        // A merge needs the content in the repository itself.
        objects: forMerge ? objects : store,
        head: state.head,
        settings,
        withoutFilters,
        workTree: worktreePath,
        index: join(dir, "index"),
        throwaway: !forMerge,
      });
      const plain = await makeOwnRepository(join(dir, "plain"), {
        objects: store,
        throwaway: true,
      });
      await lendSharedIndexes(record.adminDir, files);
      return look({ dir, worktreePath, opened, withoutFilters, store, files, plain }, state);
    });
  }

  private async stateOf({ record }: OpenCopy): Promise<CopyState> {
    const { stdout } = await this.git.onRecord(record, [
      "rev-parse",
      "HEAD^{commit}",
      "--symbolic-full-name",
      "HEAD",
    ]);
    const [head = "", ref = ""] = stdout.trim().split(/\r?\n/);
    if (!/^[0-9a-f]{40}$/i.test(head))
      throw new Error("The worker's copy has no commit to compare with.");
    const indexFile = join(record.adminDir, "index");
    const stampOf = async (file: string): Promise<string> => {
      const st = await lstat(file, { bigint: true }).catch(() => null);
      return st ? `${st.mtimeNs}:${st.size}:${st.ino}` : "none";
    };
    return {
      head,
      branch: ref.startsWith("refs/heads/") ? ref.slice("refs/heads/".length) : null,
      indexFile,
      indexStamp: await stampOf(indexFile),
      settingsStamp: await stampOf(join(record.commonDir, "config")),
    };
  }

  /** The last look, while the index it left behind still fits the copy's own. */
  private lastLookFor(entry: MissionWorktreeInfo, state: CopyState): LastLook | null {
    const last = this.lastLooks.get(entry.missionId);
    if (last?.indexStamp !== state.indexStamp || last.settingsStamp !== state.settingsStamp)
      return null;
    return existsSync(`${entry.worktreePath}${KEPT_INDEX_SUFFIX}`) ? last : null;
  }

  /**
   * Takes everything the copy holds right now, committed or not, as one git tree. Git itself
   * reads the files, so names with spaces or accents, links, binary files and mode changes are
   * all covered, and equal trees mean equal content.
   *
   * It works on a copy of an index, so the worker's own index is not touched. Started from the
   * index of the last look, only what changed since is read and stored: enough to compare the
   * tree, not to show its content.
   */
  private async captureContent(
    view: View,
    state: CopyState,
    last: LastLook | null,
  ): Promise<CopyContent> {
    const run = (args: readonly string[], input?: string): Promise<GitOutput> =>
      this.git.inOwn(view.files, args, {
        timeoutMs: GIT_FILES_TIMEOUT_MS,
        ...(input === undefined ? {} : { input }),
      });
    await this.lendIndex(
      last ? `${view.worktreePath}${KEPT_INDEX_SUFFIX}` : state.indexFile,
      join(view.dir, "index"),
    );
    const nested = last?.nested ?? (await this.unhideFiles(view.files, view.opened));

    let addError: unknown = null;
    const unreadable = new Set<string>();
    // Twice at most: a file written between the two commands looks left behind the first time.
    for (let attempt = 0; attempt < 2; attempt += 1) {
      addError = null;
      unreadable.clear();
      if (nested.length > 0) await this.takeOut(view.files, nested);
      try {
        await run(["add", "-A", "--ignore-errors"]);
      } catch (error) {
        addError = error;
      }
      for (const path of await this.putBack(view, nested)) unreadable.add(path);
      // Whatever still differs from the files on disk is what git could not take in.
      const left = await run([
        "status",
        "--porcelain=v1",
        "-z",
        "-uall",
        "--no-renames",
        // Here, or a `.gitmodules` in the copy has git start in a submodule after all.
        "--ignore-submodules=dirty",
      ]);
      for (const line of splitNul(left.stdout)) {
        if (line[1] !== " ") unreadable.add(line.slice(3));
      }
      for (const line of left.stderr.split("\n")) {
        const folder = line.match(/could not open directory '(.+)'/)?.[1];
        if (folder) unreadable.add(folder);
      }
      if (unreadable.size === 0) break;
    }
    if (addError !== null && unreadable.size === 0) throw addError;

    // What an earlier look stored is gone, and a partial clone never had it all.
    const tree = (await run(["write-tree", "--missing-ok"])).stdout.trim();
    return { head: state.head, tree, unreadable: [...unreadable].sort(), nested };
  }

  private async lendIndex(from: string, to: string): Promise<void> {
    const st = await lstat(from).catch(() => null);
    if (!st?.isFile()) return;
    await copyFile(from, to);
    // Git trusts a file's size and times only when they are older than the index. The copy
    // must therefore not look newer than the original, or a quick same-size edit is missed.
    const seconds = Math.floor(st.mtimeMs / 1000);
    await utimes(to, seconds, seconds);
  }

  /**
   * Takes the marks out of an index that make git pass over changed files: "assume unchanged" and
   * "skip". A worker may have set them, and what it did there would be neither shown nor merged,
   * and gone with the copy. A sparse checkout marks files as "skip" that are not on disk on
   * purpose; those marks stay, and git itself looks past them when such a file is there after all.
   * Returns the nested repositories in the index.
   */
  private async unhideFiles(
    own: OwnRepository,
    sparse: OpenCopy | null,
  ): Promise<NestedRepository[]> {
    // Names go from one command to the next quoted, so that any bytes in them survive.
    const { stdout } = await this.git.inOwn(own, [
      "-c",
      "core.quotePath=true",
      "ls-files",
      "-v",
      "-s",
    ]);
    const entries = parseIndexEntries(stdout);
    const unmark = async (flag: string, marked: typeof entries): Promise<void> => {
      if (marked.length === 0) return;
      const input = `${marked.map((entry) => entry.quoted).join("\n")}\n`;
      await this.git.inOwn(own, ["update-index", flag, "--stdin"], { input });
    };
    await unmark(
      "--no-assume-unchanged",
      entries.filter((entry) => entry.assumeUnchanged),
    );
    const skipped = entries.filter((entry) => entry.skipWorktree);
    const isSparse =
      skipped.length > 0 &&
      sparse !== null &&
      (await this.git
        .onRecord(sparse.record, ["config", "--type=bool", "--get", "core.sparseCheckout"])
        .then(({ stdout: value }) => value.trim() === "true")
        .catch(() => false));
    if (!isSparse) await unmark("--no-skip-worktree", skipped);
    return entries
      .filter((entry) => entry.nested)
      .map(({ path, object, skipWorktree }) => ({
        path,
        object,
        skipWorktree: skipWorktree && isSparse,
        known: true,
      }));
  }

  /**
   * Git looks into every nested repository that the index knows, with the settings it finds
   * there, which may be a worker's. One that is not in the index is only taken note of.
   */
  private async takeOut(own: OwnRepository, nested: readonly NestedRepository[]): Promise<void> {
    const input = nested.map(({ path }) => `0 ${NO_OBJECT}\t${path}\0`).join("");
    await this.git.inOwn(own, ["update-index", "-z", "--index-info"], { input });
  }

  /**
   * Puts submodules back that `git add` could not find again: those never checked out, and those
   * that git ignores. Returns the folders that hold files git would pass over without a word.
   */
  private async putBack(view: View, nested: readonly NestedRepository[]): Promise<string[]> {
    if (nested.length === 0) return [];
    const asBefore: NestedRepository[] = [];
    const checkedOut: NestedRepository[] = [];
    const unclear: string[] = [];
    const top = await realpath(view.worktreePath);
    for (const one of nested.filter(({ known }) => known)) {
      const folder = join(top, one.path);
      const st = await lstat(folder).catch(() => null);
      if (st === null && one.skipWorktree) asBefore.push(one);
      if (!st?.isDirectory() || (await realpath(folder)) !== resolve(folder)) continue;
      if (existsSync(join(folder, ".git"))) {
        checkedOut.push(one);
      } else {
        asBefore.push(one);
        if (await holdsFiles(folder).catch(() => true)) unclear.push(one.path);
      }
    }
    const names = (some: readonly NestedRepository[]): string =>
      some.map(({ path }) => `${path}\0`).join("");
    const update = (args: readonly string[], input: string): Promise<GitOutput> =>
      this.git.inOwn(view.files, ["update-index", ...args], { input });
    for (const one of checkedOut) {
      // Reads which commit the submodule is on, and nothing else of it.
      await update(["--add", "-z", "--stdin"], names([one])).catch(() => {
        asBefore.push(one);
        unclear.push(one.path);
      });
    }
    if (asBefore.length > 0) {
      const lines = asBefore.map(({ path, object }) => `${GITLINK_MODE} ${object}\t${path}\0`);
      await update(["-z", "--index-info"], lines.join(""));
    }
    const skipped = asBefore.filter((one) => one.skipWorktree);
    if (skipped.length > 0) await update(["--skip-worktree", "-z", "--stdin"], names(skipped));
    return unclear;
  }

  /** The copy's content now, read as cheaply as the last look allows. For comparing only. */
  async contentNow(entry: MissionWorktreeInfo): Promise<CopyContent> {
    return this.withView(entry, false, async (view, state) => {
      const last = this.lastLookFor(entry, state);
      const content = await this.captureContent(view, state, last);
      const stranded = await this.strandedRepositories(
        entry,
        view,
        content,
        last?.changes.nested ?? [],
      );
      return { ...content, unreadable: [...content.unreadable, ...stranded] };
    });
  }

  /** The commit a merge would go onto: the base branch, or the repository's HEAD without one. */
  private async tipsOf(
    entry: MissionWorktreeInfo,
  ): Promise<{ baseTip: string; ownTip: string | null }> {
    const { repoRoot, branch, baseBranch } = entry;
    const { stdout } = await this.git.inProject(repoRoot, [
      "for-each-ref",
      "--format=%(objectname) %(refname)",
      `refs/heads/${branch}`,
      `refs/heads/${baseBranch}`,
    ]);
    const tips = new Map(
      stdout.split(/\r?\n/).map((line): [string, string] => [line.slice(41), line.slice(0, 40)]),
    );
    const base = baseBranch === "HEAD" ? undefined : tips.get(`refs/heads/${baseBranch}`);
    return {
      baseTip: base ?? (await this.git.commitOf(repoRoot, "HEAD")) ?? entry.baseCommit,
      ownTip: tips.get(`refs/heads/${branch}`) ?? null,
    };
  }

  private async historyOf(
    entry: MissionWorktreeInfo,
    state: CopyState,
    { baseTip, ownTip }: { baseTip: string; ownTip: string | null },
  ): Promise<History> {
    const { missionId, repoRoot, branch, baseCommit } = entry;
    const elsewhere = state.branch !== branch;
    const key = [baseTip, ownTip, state.head, elsewhere].join(" ");
    const last = this.lastLooks.get(missionId)?.history;
    if (last?.key === key) return last;
    const count = (...range: string[]): Promise<number> =>
      this.git
        .inProject(repoRoot, ["rev-list", "--count", ...range])
        .then(({ stdout }) => Number.parseInt(stdout.trim(), 10) || 0);
    const from = (await this.git.sharedCommit(repoRoot, baseTip, state.head)) ?? baseCommit;
    const [committedCount, unshownCommits] = await Promise.all([
      from === state.head ? 0 : count(`${from}..${state.head}`),
      elsewhere && ownTip ? count(ownTip, `^${state.head}`, `^${baseTip}`) : 0,
    ]);
    return { key, from, committedCount, unshownCommits };
  }

  /** Reads the copy and compares it with the last commit that it and the base branch share. */
  async inspect(
    entry: MissionWorktreeInfo,
    forMerge: boolean,
  ): Promise<{ preview: WorktreeDiffPreview; content: CopyContent }> {
    return this.withView(entry, forMerge, async (view, state) => {
      const listOthers = (...which: string[]): Promise<string[]> =>
        this.git
          .inOwn(view.files, ["ls-files", "-z", "--others", "--exclude-standard", ...which], {
            env: { GIT_INDEX_FILE: state.indexFile },
          })
          .then(({ stdout }) => splitNul(stdout));
      const [tips, untrackedFiles, ignored, left] = await Promise.all([
        this.tipsOf(entry),
        listOthers(),
        listOthers("--ignored", "--directory", "--no-empty-directory"),
        this.commitsLeft(view.opened),
      ]);
      const history = await this.historyOf(entry, state, tips);
      const { from, committedCount, unshownCommits } = history;

      const last = this.lastLooks.get(entry.missionId);
      const isShown = (tree: string | undefined): boolean =>
        last?.tree === tree &&
        last?.history.from === from &&
        last.settingsStamp === state.settingsStamp;
      const kept = forMerge ? null : this.lastLookFor(entry, state);
      let content = kept ? await this.captureContent(view, state, kept).catch(() => null) : null;
      if (!content || !isShown(content.tree))
        content = await this.captureContent(view, state, null);
      const changes =
        last && isShown(content.tree)
          ? last.changes
          : await this.describeChanges(entry, view, from, content.tree);
      const [looseCommits, stranded] = await Promise.all([
        this.heldByNothing(entry.repoRoot, left, [state.head, tips.baseTip]),
        this.strandedRepositories(entry, view, content, changes.nested),
      ]);
      const found = changes.nested
        .filter(({ path }) => !content.nested.some((one) => one.path === path))
        .map(({ path, newObject }) => ({
          path,
          object: newObject,
          skipWorktree: false,
          known: false,
        }));
      const isKept = await rename(
        join(view.dir, "index"),
        `${entry.worktreePath}${KEPT_INDEX_SUFFIX}`,
      ).then(
        () => true,
        () => false,
      );
      if (isKept) {
        const { indexStamp, settingsStamp } = state;
        this.lastLooks.set(entry.missionId, {
          indexStamp,
          settingsStamp,
          tree: content.tree,
          nested: [...content.nested, ...found],
          history,
          changes,
        });
      } else {
        this.lastLooks.delete(entry.missionId);
      }

      const { cutFiles, stat } = changes;
      const unreadableFiles = [
        ...new Set([...content.unreadable, ...stranded, ...changes.filterMissing]),
      ].sort();
      const changedFiles = [...new Set([...changes.paths, ...content.unreadable])].sort();
      const unifiedDiff = [
        changes.text,
        cutFiles.length > 0
          ? `[Not shown in full (too long, text that git takes for a binary file, or only a stand-in for what a filter such as Git LFS keeps elsewhere): ${shortList(cutFiles)}]`
          : "",
        unreadableFiles.length > 0
          ? `[Not part of a merge, because ${NOT_CARRIED_WHY}: ${shortList(unreadableFiles)}]`
          : "",
      ]
        .filter(Boolean)
        .join("\n");
      const onOwnBranch = state.branch === entry.branch;
      const { missionId, repoRoot, worktreePath, branch, baseBranch, baseCommit } = entry;
      const diffDigest = createHash("sha256")
        .update(
          canonicalJsonBytes({
            missionId,
            branch,
            actualBranch: state.branch,
            baseBranch,
            baseCommit,
            from,
            worktreeHead: content.head,
            tree: content.tree,
            unreadableFiles,
          }),
        )
        .digest("hex");

      return {
        content,
        preview: {
          missionId,
          repoRoot,
          worktreePath,
          branch,
          baseBranch,
          baseCommit,
          worktreeHead: content.head,
          onOwnBranch,
          actualBranch: state.branch,
          unshownCommits,
          looseCommits,
          committedCount,
          hasChanges: changedFiles.length > 0 || committedCount > 0,
          changedFiles,
          untrackedFiles: untrackedFiles.sort(),
          ignoredPaths: ignored.slice(0, MAX_IGNORED_PATHS_LISTED),
          ignoredCount: ignored.length,
          stat,
          unifiedDiff,
          truncated: cutFiles.length > 0 || unreadableFiles.length > 0,
          cutFiles,
          unreadableFiles,
          diffDigest,
        },
      };
    });
  }

  /**
   * The commits the copy was on, on no branch, when the worker went elsewhere. Git notes every
   * step of a folder's HEAD and names a commit there only for a step away from no branch. What a
   * worker replaced on a branch itself, by amending or rebasing, is not among them.
   */
  private async commitsLeft({ record }: OpenCopy): Promise<string[]> {
    const steps = await this.git.onRecord(record, ["reflog", "show", "--format=%gs", "HEAD"]).then(
      ({ stdout }) => stdout,
      () => "",
    );
    const left = steps.matchAll(/^checkout: moving from ([0-9a-f]{40}) to /gm);
    return [...new Set([...left].map((step) => step[1] ?? ""))].slice(0, MAX_LOOSE_COMMITS);
  }

  /** Those of the commits that no branch, tag or remote holds, nor any commit in `held`. */
  private async heldByNothing(
    repoRoot: string,
    commits: readonly string[],
    held: readonly string[],
  ): Promise<string[]> {
    const loose: string[] = [];
    for (const commit of commits) {
      const alone = await this.git
        .inProject(repoRoot, [
          "rev-list",
          "-n",
          "1",
          commit,
          "--not",
          ...held,
          "--branches",
          "--tags",
          "--remotes",
        ])
        .then(
          ({ stdout }) => stdout.trim() !== "",
          () => false,
        );
      if (alone) loose.push(commit);
    }
    return loose;
  }

  private async describeChanges(
    entry: MissionWorktreeInfo,
    view: View,
    from: string,
    tree: string,
  ): Promise<ShownChanges> {
    const patchFile = join(view.dir, "diff");
    const diffTree = (to: string, ...args: string[]): Promise<string> =>
      this.git
        .inOwn(
          view.plain,
          [
            "diff-tree",
            "-r",
            "--no-ext-diff",
            "--no-textconv",
            "--no-color",
            "--no-renames",
            "--ignore-submodules=none",
            ...args,
            from,
            to,
          ],
          { timeoutMs: GIT_FILES_TIMEOUT_MS },
        )
        .then(({ stdout }) => stdout);
    const show = (to: string): Promise<[string, string]> =>
      Promise.all([
        diffTree(to, "--stat=160", `--stat-count=${MAX_STAT_FILES}`),
        // Written to a file: its length has no limit, and only the start is read back.
        diffTree(to, "-p", "--submodule=short", `--output=${patchFile}`),
      ]);
    const [raw, asKept, later] = await Promise.all([
      diffTree(tree, "--raw", "-z"),
      show(tree),
      laterPrograms(this.git, entry.repoRoot, view.opened.settings),
    ]);
    const entries = parseRawDiff(raw);
    const filtered = await this.filteredFiles(view, entries, tree, later.filters);
    const [stat] = filtered.shownTree === tree ? asKept : await show(filtered.shownTree);

    const { text, whole } = await readStart(patchFile, MAX_DIFF_PREVIEW_BYTES);
    const { leftOut, calledBinary } = readSections(text, whole, entries);
    // Git calls a change binary when either side is, or is very large. New text must not pass
    // for binary, or the owner would merge what nobody showed.
    for (const changed of calledBinary) {
      if (!changed.newMode.startsWith("100")) continue;
      const hidden = await readsAsText(join(view.worktreePath, changed.path)).catch(() => true);
      if (hidden) leftOut.push(changed.path);
    }
    const notes = [
      filtered.shownAsInCopy.length > 0
        ? `[Shown as in the copy. Git keeps them in another form, through a filter such as Git LFS, and what was there before is shown in that form: ${shortList(filtered.shownAsInCopy)}]`
        : "",
      later.keys.length > 0
        ? `[Since this worker started, your project's git settings name programs they did not name before (${shortList(later.keys)}). Nothing was started from them here, but git in ${entry.repoRoot} would. If you did not set them, remove each with "git config --unset-all <name>" there.]`
        : "",
    ];
    return {
      paths: entries.map((changed) => changed.path),
      nested: entries.filter((changed) => changed.newMode === GITLINK_MODE),
      stat: stat.trim(),
      text: [text.trimEnd(), ...notes].filter(Boolean).join("\n"),
      cutFiles: [...new Set([...leftOut, ...filtered.standIns])].sort(),
      filterMissing: filtered.filterMissing,
    };
  }

  /**
   * Finds the changed files that git keeps in another form than the copy has them in: with Git
   * LFS, the tree holds three lines of text in place of the file. Such a file is shown as it is in
   * the copy (`shownTree`). One that is only a stand-in there too would become something in the
   * owner's folder that nobody has seen (`standIns`).
   */
  private async filteredFiles(
    view: View,
    entries: readonly ChangedEntry[],
    tree: string,
    laterFilters: ReadonlySet<string>,
  ): Promise<{
    shownTree: string;
    shownAsInCopy: string[];
    standIns: string[];
    filterMissing: string[];
  }> {
    const { config } = view.opened.settings;
    const program = (filter: string, part: string): string =>
      config.findLast(({ key }) => key === `filter.${filter}.${part}`)?.value?.trim() ?? "";
    const out = {
      shownTree: tree,
      shownAsInCopy: [] as string[],
      standIns: [] as string[],
      filterMissing: [] as string[],
    };
    const files = entries.filter((changed) => changed.newMode.startsWith("100"));
    if (files.length === 0) return out;
    const { stdout } = await this.git.inOwn(view.files, ["check-attr", "-z", "--stdin", "filter"], {
      input: files.map(({ path }) => `${path}\0`).join(""),
    });
    // Three for each file: its path, the attribute's name, and its value.
    const answers = stdout.split("\0");
    const inCopy: Array<ChangedEntry & { filter: string; isEmpty: boolean }> = [];
    for (const [i, file] of files.entries()) {
      const filter = answers[i * 3 + 2] ?? "";
      if (view.withoutFilters.has(filter) || laterFilters.has(filter)) {
        out.filterMissing.push(file.path);
      } else if (["clean", "smudge", "process"].some((part) => program(filter, part) !== "")) {
        const st = await lstat(join(view.worktreePath, file.path)).catch(() => null);
        // Names go in one on a line here, and git has no other way.
        if (st?.isFile() && !file.path.includes("\n")) {
          inCopy.push({ ...file, filter, isEmpty: st.size === 0 });
        } else out.standIns.push(file.path);
      }
    }
    if (inCopy.length === 0) return out;

    const looking = { GIT_OBJECT_DIRECTORY: view.store };
    const hashes = await this.git.inOwn(
      view.files,
      ["hash-object", "-w", "--no-filters", "--stdin-paths"],
      {
        input: inCopy.map(({ path }) => `${join(view.worktreePath, path)}\n`).join(""),
        env: looking,
        timeoutMs: GIT_FILES_TIMEOUT_MS,
      },
    );
    const asItIs = hashes.stdout.trim().split(/\r?\n/);
    const replaced: string[] = [];
    for (const [i, { path, newMode, newObject, filter, isEmpty }] of inCopy.entries()) {
      const object = asItIs[i] ?? "";
      if (object !== newObject) {
        out.shownAsInCopy.push(path);
        replaced.push(`${newMode} ${object}\t${path}\0`);
      } else if (
        !isEmpty &&
        ["smudge", "process"].some((part) => !/^(?:cat)?$/.test(program(filter, part)))
      ) {
        out.standIns.push(path);
      }
    }
    if (replaced.length === 0) return out;
    const index = join(view.dir, "shown-index");
    await copyFile(join(view.dir, "index"), index);
    const env = { ...looking, GIT_INDEX_FILE: index };
    await this.git.inOwn(view.files, ["update-index", "-z", "--index-info"], {
      input: replaced.join(""),
      env,
    });
    const written = await this.git.inOwn(view.files, ["write-tree", "--missing-ok"], { env });
    out.shownTree = written.stdout.trim();
    return out;
  }

  /**
   * The nested repositories a merge would lose something of. It carries a submodule's commit
   * number only, so that is enough when the project lists the submodule, nothing in it is left to
   * commit, and its commit is somewhere besides the copy: on its remote, or in the owner's own
   * folder. A copy that never checked the submodule out has nothing of it to lose.
   */
  private async strandedRepositories(
    entry: MissionWorktreeInfo,
    view: View,
    content: CopyContent,
    changed: readonly ChangedEntry[],
  ): Promise<string[]> {
    const paths = [...new Set([...content.nested, ...changed].map(({ path }) => path))];
    if (paths.length === 0) return [];
    const listed =
      changed.length === 0
        ? []
        : await this.git
            .inOwn(view.plain, [
              "config",
              "-z",
              "--blob",
              `${content.tree}:.gitmodules`,
              "--get-regexp",
              "^submodule\\..*\\.path$",
            ])
            .then(
              ({ stdout }) => splitNul(stdout).map((line) => line.slice(line.indexOf("\n") + 1)),
              (): string[] => [],
            );
    const stranded: string[] = [];
    for (const path of paths) {
      const isChanged = changed.some((one) => one.path === path);
      if (isChanged && !listed.includes(path)) {
        stranded.push(path);
        continue;
      }
      const gitDir = await gitDirOfWorkTree(join(view.worktreePath, path));
      if (gitDir === "none") continue;
      const isWhole =
        gitDir !== null &&
        (await this.isAllKept(entry, view, content.tree, path, gitDir, isChanged).catch(
          () => false,
        ));
      if (!isWhole) stranded.push(path);
    }
    return stranded;
  }

  /**
   * Whether all that a checked-out submodule holds is committed, and its commit is kept somewhere
   * else too when the merge `needsCommit`. Its repository is the worker's: only its objects, its
   * index and its list of remote branches are used, in a git folder of our own.
   */
  private async isAllKept(
    entry: MissionWorktreeInfo,
    view: View,
    tree: string,
    path: string,
    gitDir: string,
    needsCommit: boolean,
  ): Promise<boolean> {
    const found = await this.git.inOwn(view.plain, ["rev-parse", "--verify", `${tree}:${path}`]);
    const commit = found.stdout.trim();
    const dir = await mkdtemp(join(view.dir, "nested-"));
    const nested = await makeOwnRepository(join(dir, "git"), {
      objects: await makeObjectStore(join(dir, "objects"), join(gitDir, "objects")),
      head: commit,
      settings: view.opened.settings,
      withoutFilters: view.withoutFilters,
      workTree: join(view.worktreePath, path),
      index: join(dir, "index"),
      throwaway: true,
    });
    await lendSharedIndexes(gitDir, nested);
    await this.lendIndex(join(gitDir, "index"), join(dir, "index"));
    await this.unhideFiles(nested, null);
    const status = await this.git.inOwn(
      nested,
      ["status", "--porcelain=v1", "-z", "--no-renames", "--ignore-submodules=dirty"],
      { timeoutMs: GIT_FILES_TIMEOUT_MS },
    );
    if (status.stdout !== "") return false;
    if (!needsCommit) return true;
    const ownersFolder = join(entry.repoRoot, path);
    if (existsSync(join(ownersFolder, ".git"))) {
      if ((await this.git.commitOf(ownersFolder, commit)) !== null) return true;
    }
    const remote = await remoteCommits(gitDir);
    const missing = await this.git.inOwn(
      nested,
      ["rev-list", "--count", "--ignore-missing", "--stdin"],
      { input: [commit, ...remote.map((one) => `^${one}`), ""].join("\n") },
    );
    return missing.stdout.trim() === "0";
  }
}

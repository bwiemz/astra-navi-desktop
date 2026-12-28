import { createHash } from "node:crypto";
import { existsSync, type Dirent } from "node:fs";
import { copyFile, lstat, mkdtemp, open, opendir, rename } from "node:fs/promises";
import { dirname, join } from "node:path";
import { gitDirOfWorkTree, readSmallFile } from "./gitRepoSafety.ts";
import { canonicalJsonBytes } from "./pluginSdk.ts";
import {
  failureOf,
  GIT_FILES_TIMEOUT_MS,
  type OwnRepository,
  type WorktreeGit,
} from "./worktreeGit.ts";
import {
  addAll,
  allBut,
  lendHonestIndex,
  lendIndex,
  lendSharedIndex,
  putBack,
  unhideFiles,
  type NestedRepository,
} from "./worktreeIndex.ts";
import {
  GITLINK_MODE,
  gitPath,
  onDisk,
  parseAttributes,
  parseRawDiff,
  quotedLine,
  readsAsText,
  readSections,
  shortList,
  shownPath,
  splitNul,
  splitPaths,
  textOf,
  type ChangedEntry,
  type GitPath,
} from "./worktreeListing.ts";
import { convertedFiles } from "./worktreeLanding.ts";
import { callBinary, takeLargeFiles, type LargeFile } from "./worktreeLargeFiles.ts";
import { makeObjectStore, makeOwnRepository, withViewDir } from "./worktreeOwnRepository.ts";
import type { CopyRecords, OpenCopy } from "./worktreeRecords.ts";
import { refuseOddRuleFiles } from "./worktreeRuleFiles.ts";
import {
  fillsFilesIn,
  filtersForCopy,
  filtersForLanding,
  isGitLfs,
  laterPrograms,
  laterSettings,
  startsFilter,
  type LaterSettings,
  type ProgramSetting,
  type StartSettings,
} from "./worktreeSettings.ts";
import type { MissionWorktreeInfo, WorktreeDiffPreview } from "./worktreeTypes.ts";

/** Reads what a worker's copy holds, for the owner to look at and for a merge to take. */

const MAX_DIFF_PREVIEW_BYTES = 256 * 1024;
const MAX_IGNORED_PATHS_LISTED = 50;
const MAX_STAT_FILES = 200;
const MAX_LOOSE_COMMITS = 20;
/**
 * A worker can hold git up for good, such as with a pipe in the place of a repository's HEAD. The
 * list of all copies waits for each, so one that git gave up on is left alone for a while.
 */
const STUCK_FOR_MS = 5 * 60_000;
const MAX_REMOTE_BRANCHES = 5000;
/** For reading all files of a copy again, large ones that a filter keeps elsewhere among them. */
const READ_ALL_TIMEOUT_MS = 15 * 60_000;
export const NOT_CARRIED_WHY =
  "they can't be read, need a filter program of your project that Astra can't run safely on a worker's files, or are a git repository of their own (a submodule's commits must be pushed first)";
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
  /** The nested repositories in the copy's own index: their folders may be there without files. */
  nested: NestedRepository[];
  /** For a merge: what is in the tree, as `git ls-files -s -z` prints it. */
  listed?: string;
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
  /** The programs that the project's settings name, and may have from a worker. */
  programs: readonly ProgramSetting[];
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
  large: ReadonlyMap<GitPath, LargeFile>;
}

/** What one look works with: a folder of its own, and the git folders in it. */
interface View {
  dir: string;
  worktreePath: string;
  opened: OpenCopy;
  /** The project's settings with its filters made fit for the copy's files. */
  settings: StartSettings;
  /** The filters that can't be. */
  withoutFilters: ReadonlySet<string>;
  /** For new objects that are only looked at. It also has every object of the repository. */
  store: string;
  /** Reads the copy's files as the project's settings say. */
  files: OwnRepository;
  /** Compares and shows content as it is: no attribute or setting calls text binary there. */
  plain: OwnRepository;
  /** The large files of which only the number was taken, now and in the last look. */
  large: ReadonlyMap<GitPath, LargeFile>;
  largeBefore: ReadonlyMap<GitPath, LargeFile>;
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
  for await (const entry of entriesUnder(join(gitDir, "refs", "remotes"))) {
    if (commits.size >= MAX_REMOTE_BRANCHES) break;
    if (!entry.isFile()) continue;
    const text = await readSmallFile(join(entry.parentPath, entry.name), 256).catch(() => null);
    const commit = text?.toString("latin1").trim() ?? "";
    if (/^[0-9a-f]{40}$/.test(commit)) commits.add(commit);
  }
  return [...commits].slice(0, MAX_REMOTE_BRANCHES);
}

/** All that is in a folder and the folders in it, but nothing of where a link leads. */
async function* entriesUnder(folder: string): AsyncGenerator<Dirent> {
  if (!(await lstat(folder).catch(() => null))?.isDirectory()) return;
  // Leaving the loop closes the folder.
  yield* (await opendir(folder, { recursive: true })) as AsyncIterable<Dirent>;
}

/**
 * Whether the objects of a worker's repository are all files right there. Git would wait for a
 * pipe among them, and go on to where a link or the list of borrowed stores leads, which may be
 * another machine.
 */
async function isPlainStore(objects: string): Promise<boolean> {
  if (existsSync(join(objects, "info", "alternates"))) return false;
  let isEmpty = true;
  for await (const entry of entriesUnder(objects)) {
    if (!entry.isFile() && !entry.isDirectory()) return false;
    isEmpty = false;
  }
  return !isEmpty;
}

/** The first `limit` bytes of a text file, and whether that is all of it. */
async function readStart(file: string, limit: number): Promise<{ text: string; whole: boolean }> {
  const handle = await open(file, "r");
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
  private readonly stuck = new Map<string, { error: unknown; since: number }>();

  constructor(git: WorktreeGit, records: CopyRecords) {
    this.git = git;
    this.records = records;
  }

  forget(missionId: string): void {
    this.lastLooks.delete(missionId);
    this.stuck.delete(missionId);
  }

  /** To be told when the settings that files are read by have changed. */
  forgetAll(): void {
    this.lastLooks.clear();
    this.stuck.clear();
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
      const filters = filtersForCopy(
        settings.config,
        repoRoot,
        dirname(worktreePath),
        await laterPrograms(this.git, repoRoot, settings),
      );
      const fit = { ...settings, config: filters.config };
      const withoutFilters = filters.unusable;
      const files = await makeOwnRepository(join(dir, "files"), {
        // A merge needs the content in the repository itself.
        objects: forMerge ? objects : store,
        head: state.head,
        settings: fit,
        withoutFilters,
        workTree: worktreePath,
        index: join(dir, "index"),
        throwaway: !forMerge,
        trustsNoDates: forMerge,
      });
      const plain = await makeOwnRepository(join(dir, "plain"), {
        objects: store,
        throwaway: true,
      });
      await lendSharedIndex(state.indexFile, record.adminDir, files);
      await refuseOddRuleFiles(this.git, files, worktreePath);
      const view: View = {
        dir,
        worktreePath,
        opened,
        settings: fit,
        withoutFilters,
        store,
        files,
        plain,
        large: new Map(),
        largeBefore: this.lastLooks.get(entry.missionId)?.large ?? new Map(),
      };
      return look(view, state);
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
      settingsStamp: [
        await stampOf(join(record.commonDir, "config")),
        await stampOf(join(record.commonDir, "info", "attributes")),
      ].join(),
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
   * It works on an index of our own, so the worker's is not touched, nor relied on
   * (`lendHonestIndex`). Started from the index of the last look, only what changed since is read
   * and stored: enough to compare the tree, not to show its content.
   */
  private async captureContent(
    view: View,
    state: CopyState,
    last: LastLook | null,
    forMerge = false,
  ): Promise<CopyContent> {
    const { indexFile } = state;
    const copy = view.worktreePath;
    const { index: start } = view.opened;
    if (last) await lendIndex(`${copy}${KEPT_INDEX_SUFFIX}`, join(view.dir, "index"));
    else await lendHonestIndex(this.git, view.files, { indexFile, copy, start });
    let nested = last?.nested;
    let addError: unknown = null;
    const unreadable = new Set<string>();
    // Twice at most: a file written between the two commands looks left behind the first time.
    for (let attempt = 0; attempt < 2; attempt += 1) {
      unreadable.clear();
      const timeoutMs = last || start ? GIT_FILES_TIMEOUT_MS : READ_ALL_TIMEOUT_MS;
      const takeLarge = async (): Promise<Iterable<GitPath>> => {
        if (forMerge) return [];
        const { taken, changing } = await takeLargeFiles(this.git, view.files, {
          copy,
          store: view.store,
          settings: view.settings,
          known: new Map([...view.largeBefore, ...view.large]),
          timeoutMs,
        });
        view.large = taken;
        for (const path of changing) unreadable.add(shownPath(path));
        return [...taken.keys(), ...changing];
      };
      const added = await addAll(
        this.git,
        view.files,
        () => this.isSparse(view.opened),
        timeoutMs,
        takeLarge,
      );
      addError = added.error;
      // Something in the copy holds git up, and would again.
      if (failureOf(addError).timedOut) throw addError;
      nested ??= added.nested;
      for (const path of await putBack(this.git, view.files, view.worktreePath, nested)) {
        unreadable.add(shownPath(path));
      }
      // Whatever still differs from the files on disk is what git could not take in.
      const left = await this.git.inOwn(
        view.files,
        [
          "status",
          "--porcelain=v1",
          "-z",
          "-uall",
          "--no-renames",
          // Here, or a `.gitmodules` in the copy has git start in a submodule after all.
          "--ignore-submodules=dirty",
          ...allBut(view.large.keys()),
        ],
        { timeoutMs: GIT_FILES_TIMEOUT_MS, bytes: true },
      );
      for (const line of splitNul(left.stdout)) {
        if (line[1] !== " ") unreadable.add(shownPath(line.slice(3) as GitPath));
      }
      for (const line of left.stderr.split("\n")) {
        const folder = line.match(/could not open directory '(.+)'/)?.[1];
        if (folder) unreadable.add(folder);
      }
      if (unreadable.size === 0) break;
    }
    if (addError !== null && unreadable.size === 0) throw addError;

    // What an earlier look stored is gone, and a partial clone never had it all.
    const written = await this.git.inOwn(view.files, ["write-tree", "--missing-ok"], {
      timeoutMs: GIT_FILES_TIMEOUT_MS,
    });
    const listed = forMerge
      ? await this.git.inOwn(view.files, ["ls-files", "-s", "-z"], { bytes: true })
      : null;
    return {
      head: state.head,
      tree: written.stdout.trim(),
      unreadable: [...unreadable].sort(),
      nested: nested ?? [],
      ...(listed ? { listed: listed.stdout } : {}),
    };
  }

  private isSparse({ record }: OpenCopy): Promise<boolean> {
    return this.git
      .onRecord(record, ["config", "--type=bool", "--get", "core.sparseCheckout"])
      .then(({ stdout }) => stdout.trim() === "true")
      .catch(() => false);
  }

  /** The copy's content now, read as cheaply as the last look allows. For comparing only. */
  async contentNow(entry: MissionWorktreeInfo): Promise<CopyContent> {
    return this.withView(entry, false, async (view, state) => {
      const last = this.lastLookFor(entry, state);
      const content = await this.captureContent(view, state, last);
      if (last) this.lastLooks.set(entry.missionId, { ...last, large: view.large });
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
    const { missionId } = entry;
    const stuck = this.stuck.get(missionId);
    if (stuck && !forMerge && performance.now() - stuck.since < STUCK_FOR_MS) throw stuck.error;
    this.stuck.delete(missionId);
    return this.lookAt(entry, forMerge).catch((error: unknown) => {
      if (failureOf(error).timedOut) this.stuck.set(missionId, { error, since: performance.now() });
      throw error;
    });
  }

  private lookAt(
    entry: MissionWorktreeInfo,
    forMerge: boolean,
  ): Promise<{ preview: WorktreeDiffPreview; content: CopyContent }> {
    return this.withView(entry, forMerge, async (view, state) => {
      const listOthers = (...which: string[]): Promise<string[]> =>
        this.git
          .inOwn(view.files, ["ls-files", "-z", "--others", "--exclude-standard", ...which], {
            env: { GIT_INDEX_FILE: state.indexFile },
            bytes: true,
          })
          .then(({ stdout }) => splitPaths(stdout).map(shownPath));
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
      let content = kept
        ? await this.captureContent(view, state, kept).catch((error: unknown) => {
            if (failureOf(error).timedOut) throw error;
            return null;
          })
        : null;
      if (!content || !isShown(content.tree))
        content = await this.captureContent(view, state, null, forMerge);
      const changes =
        last && isShown(content.tree)
          ? last.changes
          : await this.describeChanges(entry, view, from, content.tree);
      const [looseCommits, stranded] = await Promise.all([
        this.heldByNothing(entry.repoRoot, left, [state.head, tips.baseTip]),
        this.strandedRepositories(entry, view, content, changes.nested),
      ]);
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
          nested: content.nested,
          history,
          changes,
          large: forMerge ? view.largeBefore : view.large,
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
          ? `[Not shown in full (too long, text that git takes for a binary file, in need of a filter that is not used here, only a stand-in for what one such as Git LFS keeps elsewhere, or not in the form that git will write to your disk): ${shortList(cutFiles)}]`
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
          laterPrograms: changes.programs,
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
    // Their content is not here, and they would be called that for it.
    await callBinary(view.plain, view.large.keys());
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
          { timeoutMs: GIT_FILES_TIMEOUT_MS, bytes: true },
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
      laterSettings(this.git, entry.repoRoot, view.opened.record.commonDir, view.opened.settings),
    ]);
    const entries = parseRawDiff(raw);
    const filtered = await this.filteredFiles(view, entries, tree, entry.repoRoot, later);
    const [stat] = filtered.shownTree === tree ? asKept : await show(filtered.shownTree);
    const shown = (paths: readonly GitPath[]): string[] =>
      [...new Set(paths.map(shownPath))].sort();

    const { text, whole } = await readStart(patchFile, MAX_DIFF_PREVIEW_BYTES);
    const { leftOut, calledBinary } = readSections(text, whole, entries);
    // Git calls a change binary when either side is, or is very large. New text must not pass
    // for binary, or the owner would merge what nobody showed.
    for (const changed of calledBinary) {
      if (!changed.newMode.startsWith("100")) continue;
      const name = textOf(changed.path);
      const hidden =
        name === null || (await readsAsText(join(view.worktreePath, name)).catch(() => true));
      if (hidden) leftOut.push(changed.path);
    }
    const notes = [
      filtered.converted.length > 0
        ? `[Git will write these files to your disk in another form than they are shown in, because of attributes that they have (another encoding, other line ends, or a filter): ${shortList(shown(filtered.converted))}]`
        : "",
      filtered.shownAsInCopy.length > 0
        ? `[Shown as in the copy. Git keeps them in another form, through a filter such as Git LFS, and what was there before is shown in that form: ${shortList(shown(filtered.shownAsInCopy))}]`
        : "",
      later.programs.length > 0
        ? `[Your project's git settings name programs that a worker may have put there (${shortList([...new Set(later.programs.map(({ name }) => name))])}). Nothing was started from them here, but git in ${entry.repoRoot} would. If you did not set them, remove each with "git config --unset-all <name>" there. If they are yours, you can say so in the Workbench.]`
        : "",
      later.others.length > 0
        ? `[Since this worker started, something else changed that git goes by in your project: ${shortList(later.others)}. Here, and in a merge, files are taken as they were before that, but git in ${entry.repoRoot} may show or write them differently.]`
        : "",
    ];
    return {
      paths: shown(entries.map((changed) => changed.path)),
      nested: entries.filter((changed) => changed.newMode === GITLINK_MODE),
      stat: shownPath(stat.trim() as GitPath),
      text: [text.trimEnd(), ...notes].filter(Boolean).join("\n"),
      cutFiles: shown([
        ...leftOut,
        ...filtered.standIns,
        ...filtered.filterMissing,
        ...filtered.converted,
      ]),
      filterMissing: shown(filtered.filterMissing),
      programs: later.programs,
    };
  }

  /**
   * Finds the changed files that git keeps in another form than the copy has them in: with Git
   * LFS, the tree holds three lines of text in place of the file. Such a file is shown as it is in
   * the copy (`shownTree`). One that is only a stand-in there too would become something in the
   * owner's folder that nobody has seen (`standIns`). So would one that another filter applies to
   * there: attributes that git doesn't keep, because it ignores the file, stay behind.
   */
  private async filteredFiles(
    view: View,
    entries: readonly ChangedEntry[],
    tree: string,
    repoRoot: string,
    { filters: laterFilters, programs: later }: LaterSettings,
  ): Promise<{
    shownTree: string;
    shownAsInCopy: GitPath[];
    standIns: GitPath[];
    filterMissing: GitPath[];
    converted: GitPath[];
  }> {
    const { config } = view.opened.settings;
    const out = {
      shownTree: tree,
      shownAsInCopy: [] as GitPath[],
      standIns: [] as GitPath[],
      filterMissing: [] as GitPath[],
      converted: [] as GitPath[],
    };
    const files = entries.filter((changed) => changed.newMode.startsWith("100"));
    if (files.length === 0) return out;
    const attributesBy = async (...where: string[]): Promise<string[][]> => {
      const args = ["check-attr", ...where, "-z", "--stdin", "filter", "working-tree-encoding"];
      const input = files.map(({ path }) => `${path}\0`).join("");
      const { stdout } = await this.git.inOwn(view.files, args, { input, bytes: true });
      return parseAttributes(stdout, 2);
    };
    const [inCopyNow, kept] = await Promise.all([attributesBy(), attributesBy("--cached")]);
    const hasProgram = (filter: string): boolean => startsFilter(config, filter);
    const inCopy: Array<ChangedEntry & { isEmpty: boolean }> = [];
    for (const [i, file] of files.entries()) {
      const [filter = ""] = inCopyNow[i] ?? [];
      const [keptFilter = ""] = kept[i] ?? [];
      if (keptFilter !== filter && (hasProgram(keptFilter) || hasProgram(filter)))
        out.standIns.push(file.path);
      if (view.withoutFilters.has(filter) || laterFilters.has(filter)) {
        out.filterMissing.push(file.path);
      } else if (hasProgram(filter)) {
        const st = await lstat(onDisk(view.worktreePath, file.path)).catch(() => null);
        if (!st?.isFile()) out.standIns.push(file.path);
        // What git keeps of the others is what will be on the disk.
        else if (fillsFilesIn(config, filter)) inCopy.push({ ...file, isEmpty: st.size === 0 });
      }
    }
    const landing = async (shown: ReadonlyMap<GitPath, string>): Promise<GitPath[]> => {
      const { dir, opened, store } = view;
      const filters = filtersForLanding(config, repoRoot, later);
      return convertedFiles(
        this.git,
        {
          dir,
          index: join(dir, "index"),
          objects: view.files.env["GIT_OBJECT_DIRECTORY"] ?? store,
          settings: { ...opened.settings, config: filters.config },
          withoutFilters: new Set([...filters.unusable, ...view.withoutFilters]),
        },
        entries,
        files.flatMap((file, i) => {
          const { path, newObject } = file;
          const [filter = "", encoding = ""] = kept[i] ?? [];
          // Nothing turns a large file into anything else, except for Git LFS.
          if (view.large.get(path)?.asItIs === null) return [];
          const isLfs = isGitLfs(config, filter);
          const isFilled = !isLfs && fillsFilesIn(config, filter);
          const isKnown = !filters.unusable.has(filter) && !view.withoutFilters.has(filter);
          return {
            ...file,
            encoding,
            shown: isLfs ? newObject : (shown.get(path) ?? newObject),
            filledIn: !isFilled ? "no" : isKnown ? "here" : "elsewhere",
          };
        }),
      );
    };
    if (inCopy.length === 0) return { ...out, converted: await landing(new Map()) };

    const looking = { GIT_OBJECT_DIRECTORY: view.store };
    const rest = inCopy.filter(({ path }) => !view.large.has(path));
    const hashes = await this.git.inOwn(
      view.files,
      ["hash-object", "-w", "--no-filters", "--stdin-paths"],
      {
        input: rest.map(({ path }) => quotedLine(`${gitPath(view.worktreePath)}/${path}`)).join(""),
        bytes: true,
        env: looking,
        timeoutMs: GIT_FILES_TIMEOUT_MS,
      },
    );
    const numbers = hashes.stdout.trim().split(/\r?\n/);
    const asItIs = new Map(rest.map(({ path }, i) => [path, numbers[i] ?? ""]));
    const replaced: string[] = [];
    const replacedBy = new Map<GitPath, string>();
    for (const { path, newMode, newObject, isEmpty } of inCopy) {
      const object = view.large.get(path)?.asItIs ?? asItIs.get(path) ?? "";
      if (object !== newObject) {
        out.shownAsInCopy.push(path);
        replaced.push(`${newMode} ${object}\t${path}\0`);
        replacedBy.set(path, object);
      } else if (!isEmpty) {
        out.standIns.push(path);
      }
    }
    out.converted = await landing(replacedBy);
    if (replaced.length === 0) return out;
    const index = join(view.dir, "shown-index");
    await copyFile(join(view.dir, "index"), index);
    const env = { ...looking, GIT_INDEX_FILE: index };
    await this.git.inOwn(view.files, ["update-index", "-z", "--index-info"], {
      input: replaced.join(""),
      bytes: true,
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
    const paths = new Set([...content.nested, ...changed].map(({ path }) => path));
    if (paths.size === 0) return [];
    const listed =
      changed.length === 0
        ? []
        : await this.git
            .inOwn(
              view.plain,
              [
                "config",
                "-z",
                "--blob",
                `${content.tree}:.gitmodules`,
                "--get-regexp",
                "^submodule\\..*\\.path$",
              ],
              { bytes: true },
            )
            .then(
              ({ stdout }) => splitNul(stdout).map((line) => line.slice(line.indexOf("\n") + 1)),
              (): string[] => [],
            );
    const stranded: string[] = [];
    for (const path of paths) {
      const isChanged = changed.some((one) => one.path === path);
      if (isChanged && !listed.includes(path)) {
        stranded.push(shownPath(path));
        continue;
      }
      const name = textOf(path);
      if (name === null) {
        if (existsSync(onDisk(view.worktreePath, `${path}/.git` as GitPath)))
          stranded.push(shownPath(path));
        continue;
      }
      const gitDir = await gitDirOfWorkTree(join(view.worktreePath, name));
      if (gitDir === "none") continue;
      const isWhole =
        gitDir !== null &&
        (await this.isAllKept(entry, view, content.tree, name, gitDir, isChanged).catch(
          () => false,
        ));
      if (!isWhole) stranded.push(name);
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
    if (!(await isPlainStore(join(gitDir, "objects")))) return false;
    const found = await this.git.inOwn(view.plain, ["rev-parse", "--verify", `${tree}:${path}`]);
    const commit = found.stdout.trim();
    const dir = await mkdtemp(join(view.dir, "nested-"));
    const nested = await makeOwnRepository(join(dir, "git"), {
      objects: await makeObjectStore(join(dir, "objects"), join(gitDir, "objects")),
      head: commit,
      settings: view.settings,
      withoutFilters: view.withoutFilters,
      workTree: join(view.worktreePath, path),
      index: join(dir, "index"),
      throwaway: true,
      shallowAs: gitDir,
    });
    const index = join(gitDir, "index");
    await lendSharedIndex(index, gitDir, nested);
    await lendIndex(index, join(dir, "index"));
    await unhideFiles(this.git, nested, async () => false);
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

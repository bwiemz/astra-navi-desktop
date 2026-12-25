import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync } from "node:fs";
import { lstat, mkdir, readdir, realpath, rm, rmdir } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { isNetworkPath } from "./pathIdentity.ts";
import type { PolicyContext } from "./permissions.ts";
import { canonicalJsonBytes } from "./pluginSdk.ts";
import {
  canonical,
  isBroadPath,
  isDarwinRootSystemSymlink,
  isInside,
  isPrivatePath,
  isSensitivePath,
} from "./riskRules.ts";
import { isInsideDataDir } from "./transientDirs.ts";
import {
  GIT_FILES_TIMEOUT_MS,
  WorktreeGit,
  type CopyRecord,
  type GitExecRunner,
} from "./worktreeGit.ts";
import { START_INDEX_SUFFIX } from "./worktreeIndex.ts";
import { shortList } from "./worktreeListing.ts";
import { makeCopy } from "./worktreeMaking.ts";
import { CopyMerger } from "./worktreeMerging.ts";
import { WorkerNotes, type NoteStore } from "./worktreeNotes.ts";
import { VIEW_DIR_PREFIX } from "./worktreeOwnRepository.ts";
import { CopyReader, KEPT_INDEX_SUFFIX, NOT_CARRIED_WHY, type CopyContent } from "./worktreeReading.ts";
import {
  CopyRecords,
  hasControlChars,
  readStartRecord,
  recordOfCopy,
  validateGitRefName,
  validateMissionWorktreeId,
  type StartRecord,
} from "./worktreeRecords.ts";
import { hooksOff, type ProgramSetting } from "./worktreeSettings.ts";
import type {
  CreateMissionWorktreeOptions,
  IssuePcOnlyMergeApprovalOptions,
  MissionWorktreeInfo,
  PcOnlyMergeApprovalToken,
  WorktreeCleanupOptions,
  WorktreeCleanupResult,
  WorktreeDiffPreview,
  WorktreeMergeBlockReason,
  WorktreeMergeRequest,
  WorktreeMergeResult,
} from "./worktreeTypes.ts";
import {
  WORKER_NOTE_SUFFIX,
  WorktreeWorkers,
  type StopAnswer,
  type WorkerState,
} from "./worktreeWorkers.ts";

export type { GitExecRunner } from "./worktreeGit.ts";
export type { NoteStore } from "./worktreeNotes.ts";
export { validateGitRefName, validateMissionWorktreeId } from "./worktreeRecords.ts";
export type * from "./worktreeTypes.ts";

/**
 * SA-7a Missions 2.0 — Isolated Git Worktree Manager.
 *
 * Security Invariants:
 * 1. Every `git` operation goes through `WorktreeGit` (`worktreeGit.ts`): `execFile("git", ...)`
 *    ONLY (ZERO shell interpolation), always with the same neutralising settings and environment.
 *    Nothing a worker wrote is run or believed there: files are read and written in a git folder
 *    of our own, with the project's settings from before the worker started.
 * 2. Strictly validates `missionId`, `branch` (`astra/mission-<id>`), `baseRef`, and `repoPath`:
 *    rejects bare repos, non-git directories, symlinks, UNC/network paths, private/broad paths,
 *    and any placement inside the repository source tree or sealed `dataDir`.
 * 3. NEVER auto-merges into base branch: `mergeWorktreeIntoBase()` requires an unforgeable,
 *    single-use, diff-bound, HMAC-SHA256 signed `pcOnly` local-console approval token and is
 *    unconditionally blocked when `away`, `remote`, `handsOff`, or ANY taint flag is active.
 * 4. What lands is what was inspected: the copy's full content is taken as one git tree, the
 *    approval is bound to that tree, and the merge commits that very tree. Files written after
 *    the look can neither slip in nor be deleted unseen, and what git writes is compared with
 *    what was shown before the owner's branch moves. No file of his that his last commit lacks
 *    is written over: the merge is refused and names them (`worktreeMerging.ts`).
 * 5. A copy is only ever deleted when all it holds is in the base branch, or on purpose
 *    (`cleanupWorktree`, `cleanupAllWorktrees`).
 *
 * Making a copy is in `worktreeMaking.ts`, reading it in `worktreeReading.ts`, merging in
 * `worktreeMerging.ts`, what git and the app note about it in `worktreeRecords.ts`.
 */

const CROSS_PLATFORM_UNC_RE = /^(?:\\\\|\/\/)[^/\\]|^\/\/[?.]\/|^\/\?\?\//;
const DEFAULT_APPROVAL_TTL_MS = 5 * 60_000;
const MAX_APPROVAL_TTL_MS = 10 * 60_000;
const VIEW_DIR_LEFTOVER_MS = 60 * 60_000;
/** How long a new copy may be without its start record. */
const BEING_MADE_MS = 60_000;

/** The files that go when the copy goes. */
const BESIDE_A_COPY = [KEPT_INDEX_SUFFIX, START_INDEX_SUFFIX, WORKER_NOTE_SUFFIX];

/** What git notes in a repository while something is under way that rules out a merge. */
const UNFINISHED = [
  ["MERGE_HEAD", "merge"],
  ["CHERRY_PICK_HEAD", "cherry-pick"],
] as const;

export interface MissionWorktreeManagerOptions {
  /** Absolute isolated directory outside any repo and outside `dataDir` (e.g. `TransientDirs.workspaces`). */
  runtimeDir: string;
  /** Optional sealed `dataDir` path; worktrees inside `dataDir` are refused. */
  dataDir?: string;
  /** Optional home directory for private/broad path checks. */
  homeDir?: string;
  /** Optional clock override for deterministic TTL tests. */
  now?: () => Date;
  /** Optional HMAC secret override for approval tokens (defaults to 32 random process-local bytes). */
  approvalSecret?: Buffer;
  /** Optional git runner override (defaults to `execFile("git", ...)`). */
  gitExec?: GitExecRunner;
  /** Platform override for cross-platform path validation tests. */
  platform?: NodeJS.Platform;
  /**
   * Where a worker can't write, for what decides what is run on its files; null while there is
   * no such place. What was not kept there is not taken from anywhere else: after a restart,
   * programs that only the project's own settings name are then not used on a worker's files.
   */
  notes?: () => NoteStore | null;
}

/** A copy's folder is always `<missionId>-<8 hex>`, whatever its worker did to the branches. */
function missionIdOfCopy(folderName: string): string | null {
  const match = folderName.match(/^(.+)-[0-9a-f]{8}$/i);
  if (!match?.[1]) return null;
  try {
    return validateMissionWorktreeId(match[1]);
  } catch {
    return null;
  }
}

function isAnyTaintActive(flags: {
  tainted?: boolean;
  readOutsideText?: boolean;
  audioTaint?: boolean;
  visualTaint?: boolean;
  contextPulseTaint?: boolean;
}): boolean {
  return Boolean(
    flags.tainted ||
      flags.readOutsideText ||
      flags.audioTaint ||
      flags.visualTaint ||
      flags.contextPulseTaint,
  );
}

async function assertNoSymlinkPath(targetPath: string, label: string): Promise<void> {
  const leafStat = await lstat(targetPath).catch(() => null);
  if (leafStat?.isSymbolicLink() && !(await isDarwinRootSystemSymlink(targetPath))) {
    throw new Error(`Refused symlink ${label} path.`);
  }
  let cur = dirname(targetPath);
  for (;;) {
    const parent = dirname(cur);
    if (parent === cur) break;
    const st = await lstat(cur).catch(() => null);
    if (st?.isSymbolicLink() && !(await isDarwinRootSystemSymlink(cur))) {
      throw new Error(`Refused symlink ancestor directory in ${label} path.`);
    }
    cur = parent;
  }
}

export class MissionWorktreeManager {
  private readonly runtimeDir: string;
  private readonly dataDir?: string;
  private readonly homeDir: string;
  private readonly now: () => Date;
  private readonly approvalSecret: Buffer;
  private readonly git: WorktreeGit;
  private readonly records: CopyRecords;
  private readonly reader: CopyReader;
  private readonly merger: CopyMerger;
  private readonly platform: NodeJS.Platform;
  private readonly worktrees = new Map<string, MissionWorktreeInfo>();
  /** Missions whose copy is being made: on disk already, but not yet in `worktrees`. */
  private readonly beingCreated = new Set<string>();
  private readonly consumedTokens = new Map<string, number>();
  private readonly workers = new WorktreeWorkers();
  private lastMerge: Promise<unknown> = Promise.resolve();

  constructor(options: MissionWorktreeManagerOptions) {
    if (typeof options.runtimeDir !== "string" || !isAbsolute(options.runtimeDir)) {
      throw new Error("MissionWorktreeManager requires an absolute runtimeDir outside the repository.");
    }
    this.runtimeDir = resolve(options.runtimeDir);
    this.dataDir = options.dataDir;
    this.homeDir = options.homeDir ?? homedir();
    this.now = options.now ?? (() => new Date());
    this.approvalSecret = options.approvalSecret ?? randomBytes(32);
    this.git = new WorktreeGit(options.gitExec);
    this.records = new CopyRecords(this.git, new WorkerNotes(options.notes));
    this.reader = new CopyReader(this.git, this.records);
    this.merger = new CopyMerger(this.git, this.records);
    this.platform = options.platform ?? process.platform;
  }

  private signApprovalPayload(payload: Omit<PcOnlyMergeApprovalToken, "signature">): string {
    return createHmac("sha256", this.approvalSecret)
      .update(canonicalJsonBytes(payload))
      .digest("hex");
  }

  private pruneConsumedTokens(nowMs: number): void {
    for (const [id, exp] of this.consumedTokens.entries()) {
      if (exp <= nowMs) this.consumedTokens.delete(id);
    }
  }

  private async validateRepoPath(rawRepoPath: string): Promise<string> {
    if (typeof rawRepoPath !== "string" || !rawRepoPath.trim() || hasControlChars(rawRepoPath)) {
      throw new Error("Repository path is empty or invalid.");
    }
    const trimmed = rawRepoPath.trim();
    if (
      isNetworkPath(trimmed, this.platform) ||
      isNetworkPath(trimmed, "win32") ||
      CROSS_PLATFORM_UNC_RE.test(trimmed)
    ) {
      throw new Error("Refused network/UNC repository path for isolated worktree.");
    }
    const abs = resolve(trimmed);
    if (
      isNetworkPath(abs, this.platform) ||
      isNetworkPath(abs, "win32") ||
      CROSS_PLATFORM_UNC_RE.test(abs)
    ) {
      throw new Error("Refused network/UNC repository path for isolated worktree.");
    }

    const st = await lstat(abs).catch(() => null);
    if (!st) {
      throw new Error(`Repository path does not exist: "${abs}".`);
    }
    if (st.isSymbolicLink()) {
      throw new Error("Refused symlink repository path for isolated worktree.");
    }
    if (!st.isDirectory()) {
      throw new Error("Repository path must be a directory.");
    }
    await assertNoSymlinkPath(abs, "repository");

    if (this.dataDir && (await isInsideDataDir(abs, this.dataDir))) {
      throw new Error("Refused creating git worktree for a repository inside the sealed data directory.");
    }

    const policyCtx: PolicyContext = {
      workspace: abs,
      home: this.homeDir,
      ...(this.dataDir ? { privateDirs: [this.dataDir] } : {}),
    };
    const canon = await canonical(abs);
    if (
      isSensitivePath(abs) ||
      isSensitivePath(canon) ||
      isPrivatePath(abs, policyCtx) ||
      isPrivatePath(canon, policyCtx) ||
      isBroadPath(abs, this.homeDir) ||
      isBroadPath(canon, this.homeDir)
    ) {
      throw new Error("Refused creating git worktree for a private, sensitive, or broad system path.");
    }

    // Verify real non-bare git repository
    let isBare: string;
    let isWorkTree: string;
    try {
      isBare = (await this.git.inProject(abs, ["rev-parse", "--is-bare-repository"])).stdout.trim();
      isWorkTree = (await this.git.inProject(abs, ["rev-parse", "--is-inside-work-tree"])).stdout.trim();
    } catch {
      throw new Error(`Path "${abs}" is not a valid git repository.`);
    }
    if (isBare === "true") {
      throw new Error(`Refused bare git repository "${abs}" for isolated mission worktree.`);
    }
    if (isWorkTree !== "true") {
      throw new Error(`Path "${abs}" is not inside a git working tree.`);
    }

    const topLevelRaw = (await this.git.inProject(abs, ["rev-parse", "--show-toplevel"])).stdout.trim();
    if (!topLevelRaw) {
      throw new Error("Could not resolve git repository top-level root.");
    }
    return await realpath(topLevelRaw);
  }

  private async prepareWorktreeRoot(repoRoot: string): Promise<string> {
    if (
      isNetworkPath(this.runtimeDir, this.platform) ||
      isNetworkPath(this.runtimeDir, "win32") ||
      CROSS_PLATFORM_UNC_RE.test(this.runtimeDir)
    ) {
      throw new Error("Worktree runtimeDir cannot reside on a network path.");
    }
    if (this.dataDir && (await isInsideDataDir(this.runtimeDir, this.dataDir))) {
      throw new Error("Refused placing git worktrees inside the sealed data directory.");
    }
    await assertNoSymlinkPath(this.runtimeDir, "worktree runtime");
    const base = join(this.runtimeDir, "git-worktrees");
    const realRuntimeParent = await realpath(this.runtimeDir).catch(() => resolve(this.runtimeDir));
    const baseCandidate = join(realRuntimeParent, "git-worktrees");
    if (isInside(baseCandidate, repoRoot) || isInside(repoRoot, baseCandidate)) {
      throw new Error(
        "Refused placing isolated git worktrees inside (or wrapping) the repository source tree.",
      );
    }
    await mkdir(base, { recursive: true, mode: 0o700 });
    const baseStat = await lstat(base);
    if (baseStat.isSymbolicLink() || !baseStat.isDirectory()) {
      throw new Error("Worktree staging base must be a plain directory.");
    }
    return await realpath(base);
  }

  private async isLocalBranch(repoRoot: string, ref: string): Promise<boolean> {
    if (!ref || ref === "HEAD") return false;
    return this.git.inProject(repoRoot, ["show-ref", "--verify", "--quiet", `refs/heads/${ref}`]).then(
      () => true,
      () => false,
    );
  }

  /**
   * Creates an isolated git worktree (`git worktree add -b astra/mission-<id> <worktreePath> <baseRef>`)
   * strictly via `execFile("git", ...)` outside the repository source tree.
   */
  async createWorktree(options: CreateMissionWorktreeOptions): Promise<MissionWorktreeInfo> {
    const missionId = validateMissionWorktreeId(options.missionId);
    const earlier = this.worktrees.get(missionId);
    if (this.beingCreated.has(missionId) || earlier?.state === "active") {
      const worker = await this.leftoverWorkerState(missionId);
      const isAtWork =
        this.beingCreated.has(missionId) || worker === "running" || worker === "background";
      throw new Error(
        isAtWork
          ? `A job named "${missionId}" already exists and is still at work. Wait until it has finished, or give this job another name.`
          : `A job named "${missionId}" already exists, and its work waits for you in the Workbench. Merge or discard it there and start this job again, or give this job another name. The earlier work is in ${earlier?.worktreePath ?? "its copy"}.`,
      );
    }
    // Git makes the folder well before this knows its own record of it. A listing that finds
    // the folder meanwhile must leave it alone: it could only guess what it was started from.
    this.beingCreated.add(missionId);
    try {
      return await this.createReservedWorktree(missionId, options);
    } finally {
      this.beingCreated.delete(missionId);
    }
  }

  private async createReservedWorktree(
    missionId: string,
    options: CreateMissionWorktreeOptions,
  ): Promise<MissionWorktreeInfo> {
    const repoRoot = await this.validateRepoPath(options.repoPath);
    const worktreesRoot = await this.prepareWorktreeRoot(repoRoot);

    const branch = validateGitRefName(`astra/mission-${missionId}`);
    const currentBranchRaw = (await this.git.currentBranch(repoRoot)) ?? "HEAD";

    const requestedBaseRef = options.baseRef?.trim() || "";
    const baseRef = validateGitRefName(requestedBaseRef || currentBranchRaw || "HEAD");
    const baseCommit = (
      await this.git.inProject(repoRoot, ["rev-parse", "--verify", `${baseRef}^{commit}`])
    ).stdout.trim();
    if (!/^[0-9a-f]{40}$/i.test(baseCommit)) {
      throw new Error(`Could not resolve baseRef "${baseRef}" to a valid commit.`);
    }

    // Only record `baseRef` as the required target branch when it is an actual local branch;
    // tags (`v1`), commit SHAs, and remote-tracking refs (`origin/main`) cannot be checked out
    // as a symbolic HEAD branch, so target the repository's current branch (or detached HEAD).
    const baseRefIsLocalBranch =
      requestedBaseRef !== "" &&
      requestedBaseRef !== "HEAD" &&
      (await this.isLocalBranch(repoRoot, baseRef));
    const baseBranch = baseRefIsLocalBranch ? baseRef : currentBranchRaw || "HEAD";

    const worktreePath = join(worktreesRoot, `${missionId}-${randomBytes(4).toString("hex")}`);
    if (isInside(worktreePath, repoRoot) || isInside(repoRoot, worktreePath)) {
      throw new Error("Computed isolated worktree path overlaps repository source tree.");
    }

    if (await this.isLocalBranch(repoRoot, branch)) {
      throw new Error(
        `The branch "${branch}" of an earlier job with this name already exists in ${repoRoot}, and may hold work. Give this job another name, or delete that branch with "git branch -D ${branch}" if you don't need it.`,
      );
    }
    const made = await this.records.settingsForNewCopy(repoRoot, worktreesRoot);
    try {
      await makeCopy(this.git, { repoRoot, worktreePath, branch, baseRef }, made);
    } catch (error) {
      // Nobody has worked in it, and what is left would stand in the way of the next try.
      const record = await recordOfCopy(worktreePath);
      if (record !== null) {
        await this.removeCopy(repoRoot, worktreePath, record);
        await this.deleteBranch(repoRoot, branch);
      }
      throw error;
    }

    const info: MissionWorktreeInfo = {
      missionId,
      repoRoot,
      worktreePath,
      branch,
      baseBranch,
      baseCommit,
      createdAt: this.now().toISOString(),
      state: "active",
    };
    await this.records.noteNew(info, made.settings);
    this.worktrees.set(missionId, info);
    return { ...info };
  }

  getWorktree(missionId: string): MissionWorktreeInfo | undefined {
    const entry = this.worktrees.get(missionId);
    return entry ? { ...entry } : undefined;
  }

  listWorktrees(options: { includeCleaned?: boolean } = {}): MissionWorktreeInfo[] {
    const out: MissionWorktreeInfo[] = [];
    for (const entry of this.worktrees.values()) {
      if (!options.includeCleaned && entry.state !== "active") continue;
      out.push({ ...entry });
    }
    return out;
  }

  /**
   * Scans `<runtimeDir>/git-worktrees` for orphaned `astra/mission-*` git worktrees left behind
   * after an abrupt crash (before durable outcome persistence completed) and registers them so
   * they appear in listings, can be diffed/merged, or cleaned up along with their branch and git
   * worktree entry.
   */
  async discoverOrphanedWorktrees(): Promise<MissionWorktreeInfo[]> {
    const base = join(this.runtimeDir, "git-worktrees");
    const baseStat = await lstat(base).catch(() => null);
    if (!baseStat || baseStat.isSymbolicLink() || !baseStat.isDirectory()) {
      return [];
    }
    const baseReal = await realpath(base).catch(() => resolve(base));
    const entries = await readdir(baseReal, { withFileTypes: true }).catch(() => []);
    const trackedPaths = new Set<string>();
    for (const wt of this.worktrees.values()) {
      trackedPaths.add(resolve(wt.worktreePath));
    }

    const isKnown = (id: string): boolean => this.worktrees.has(id) || this.beingCreated.has(id);

    const discovered: MissionWorktreeInfo[] = [];
    for (const dirent of entries) {
      if (dirent.isFile()) {
        // What was kept beside a copy, when the copy's folder was deleted by hand.
        const suffix = BESIDE_A_COPY.find((one) => dirent.name.endsWith(one));
        const file = join(baseReal, dirent.name);
        if (suffix && !existsSync(file.slice(0, -suffix.length))) {
          await rm(file, { force: true }).catch(() => undefined);
        }
        continue;
      }
      if (!dirent.isDirectory() || dirent.isSymbolicLink()) continue;
      const idFromFolder = missionIdOfCopy(dirent.name);
      if (idFromFolder !== null && isKnown(idFromFolder)) continue;
      const candidateRaw = join(baseReal, dirent.name);
      const candidateStat = await lstat(candidateRaw).catch(() => null);
      if (!candidateStat || candidateStat.isSymbolicLink() || !candidateStat.isDirectory()) {
        continue;
      }
      if (dirent.name.startsWith(VIEW_DIR_PREFIX)) {
        // Left by a look that a crash cut short; a look under way is far younger.
        if (Date.now() - candidateStat.mtimeMs > VIEW_DIR_LEFTOVER_MS) {
          await rm(candidateRaw, { recursive: true, force: true }).catch(() => undefined);
        }
        continue;
      }
      const worktreePath = await realpath(candidateRaw).catch(() => resolve(candidateRaw));
      if (trackedPaths.has(worktreePath)) continue;
      const gitFile = await lstat(join(worktreePath, ".git")).catch(() => null);
      if (!gitFile) continue;

      const copy = await recordOfCopy(worktreePath);
      if (copy === null) continue;
      const record = await readStartRecord(copy);
      // Another instance of the app may only just be making this one; its record comes last.
      if (record === null && Date.now() - gitFile.mtimeMs < BEING_MADE_MS) continue;
      const repoRoot = await this.projectFolderOf(copy.commonDir, record, baseReal);
      if (repoRoot === null) continue;

      // The folder's name says whose copy it is even when the worker switched, renamed or
      // deleted its branch; the branch it is on now is only asked for a folder named otherwise.
      let missionId = idFromFolder;
      if (missionId === null) {
        const current = await this.git
          .onRecord(copy, ["symbolic-ref", "--quiet", "--short", "HEAD"])
          .then(({ stdout }) => stdout.trim())
          .catch(() => "");
        if (!current.startsWith("astra/mission-")) continue;
        try {
          missionId = validateMissionWorktreeId(current.slice("astra/mission-".length));
        } catch {
          continue;
        }
      }
      const branch = `astra/mission-${missionId}`;

      const baseBranch = record?.baseBranch ?? (await this.git.currentBranch(repoRoot)) ?? "HEAD";
      let baseCommit = record?.baseCommit ?? "";
      if (!baseCommit) {
        const tip =
          (await this.git.commitOf(repoRoot, `refs/heads/${branch}`)) ??
          (await this.git
            .onRecord(copy, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"])
            .then(({ stdout }) => stdout.trim())
            .catch(() => null));
        const repoHead = await this.git.commitOf(repoRoot, "HEAD");
        baseCommit = (await this.git.sharedCommit(repoRoot, repoHead, tip)) ?? repoHead ?? "";
      }
      if (!/^[0-9a-f]{40}$/i.test(baseCommit)) continue;

      const createdMs =
        Number.isFinite(candidateStat.birthtimeMs) && candidateStat.birthtimeMs > 0
          ? candidateStat.birthtimeMs
          : candidateStat.mtimeMs;
      const info: MissionWorktreeInfo = {
        missionId,
        repoRoot,
        worktreePath,
        branch,
        baseBranch,
        baseCommit,
        createdAt:
          record?.createdAt ??
          (Number.isFinite(createdMs)
            ? new Date(createdMs).toISOString()
            : this.now().toISOString()),
        state: "active",
      };
      // Asked again: a worker may have been given this very copy while git was answering.
      if (isKnown(missionId)) continue;
      this.worktrees.set(missionId, info);
      trackedPaths.add(worktreePath);
      discovered.push({ ...info });
    }
    return discovered;
  }

  /**
   * The owner's folder a copy was started from. That may be one of several the owner has of the
   * repository, each on a branch of its own, so the start record goes first. It is not trusted:
   * the folder must belong to the copy's repository and must not be another copy. Without it the
   * repository's main folder is the best guess. Null when neither is there.
   */
  private async projectFolderOf(
    commonDir: string,
    record: StartRecord | null,
    copiesRoot: string,
  ): Promise<string | null> {
    if (record?.repoRoot && existsSync(record.repoRoot)) {
      const noted = await this.validateRepoPath(record.repoRoot).catch(() => null);
      if (
        noted !== null &&
        !isInside(noted, copiesRoot) &&
        (await this.git.commonDirOf(noted)) === commonDir
      ) {
        return noted;
      }
    }
    let mainFolder = basename(commonDir) === ".git" ? dirname(commonDir) : "";
    if (!mainFolder) {
      const list = await this.git
        .inProject(commonDir, ["worktree", "list", "--porcelain"])
        .then(({ stdout }) => stdout)
        .catch(() => "");
      const first = list.split(/\r?\n/).find((line) => line.startsWith("worktree "));
      mainFolder = first ? first.slice("worktree ".length).trim() : "";
    }
    if (!mainFolder || !existsSync(mainFolder)) return null;
    return this.validateRepoPath(mainFolder).catch(() => null);
  }

  /** Re-registers a persisted active worktree after daemon/app restart if its folder still exists, resolving `baseCommit` from git if redacted. */
  async restoreWorktree(info: Omit<MissionWorktreeInfo, "baseCommit"> & { baseCommit?: string }): Promise<boolean> {
    if (info.state !== "active") return false;
    // What is tracked is newer than anything that was saved, and stays.
    const isTracked = (): boolean =>
      this.worktrees.get(info.missionId)?.state === "active" ||
      this.beingCreated.has(info.missionId);
    if (isTracked()) return true;
    if (!existsSync(info.worktreePath) || !existsSync(info.repoRoot)) return false;
    try {
      validateMissionWorktreeId(info.missionId);
      validateGitRefName(info.branch);
      validateGitRefName(info.baseBranch);
    } catch {
      return false;
    }
    let resolvedBaseCommit =
      typeof info.baseCommit === "string" && /^[0-9a-f]{40}$/i.test(info.baseCommit)
        ? info.baseCommit
        : "";
    if (!resolvedBaseCommit) {
      resolvedBaseCommit = await this.git
        .inProject(
          info.repoRoot,
          info.baseBranch && info.baseBranch !== "HEAD"
            ? ["merge-base", info.baseBranch, info.branch]
            : ["rev-parse", "HEAD"],
        )
        .then(({ stdout }) => stdout.trim())
        .catch(() => "");
    }
    if (!/^[0-9a-f]{40}$/i.test(resolvedBaseCommit)) return false;
    if (isTracked()) return true;
    if (!existsSync(info.worktreePath)) return false;
    this.worktrees.set(info.missionId, {
      ...info,
      baseCommit: resolvedBaseCommit,
    });
    return true;
  }

  /**
   * Inspects everything a merge of the mission's isolated worktree would bring into the base
   * branch: from the last commit both share to the copy's full content, committed or not.
   */
  async inspectWorktreeDiff(missionId: string): Promise<WorktreeDiffPreview> {
    const entry = this.worktrees.get(missionId);
    if (!entry || entry.state !== "active") {
      throw new Error(`No active isolated worktree found for mission "${missionId}".`);
    }
    return (await this.reader.inspect(entry, false)).preview;
  }

  /**
   * Mints an unforgeable, single-use, diff-bound `pcOnly` local-console owner approval token
   * required to merge a mission worktree back into its base branch.
   * Refuses minting if `away`, `remote`, `handsOff`, non-local channel, or ANY taint is active.
   */
  async issuePcOnlyMergeApproval(
    missionId: string,
    options: IssuePcOnlyMergeApprovalOptions,
  ): Promise<PcOnlyMergeApprovalToken> {
    if (options.handsOff === true) {
      throw new Error("Cannot issue pcOnly merge approval while handsOff mode is active.");
    }
    if (options.away === true) {
      throw new Error("Cannot issue pcOnly merge approval while user is away.");
    }
    if (options.remote === true || options.channel !== "pc_local_console") {
      throw new Error(
        `Worktree merge approval is strictly pcOnly ("pc_local_console"); refused channel "${String(options.channel)}".`,
      );
    }
    if (isAnyTaintActive(options)) {
      throw new Error("Cannot issue pcOnly merge approval while session/turn taint is active.");
    }

    const diff = await this.inspectWorktreeDiff(missionId);
    const nowDate = this.now();
    const nowMs = nowDate.getTime();
    const ttlMs = Math.max(
      1_000,
      Math.min(MAX_APPROVAL_TTL_MS, Math.trunc(options.ttlMs ?? DEFAULT_APPROVAL_TTL_MS)),
    );
    const unsigned: Omit<PcOnlyMergeApprovalToken, "signature"> = {
      tokenId: randomBytes(16).toString("base64url"),
      missionId: diff.missionId,
      branch: diff.branch,
      baseBranch: diff.baseBranch,
      diffDigest: diff.diffDigest,
      pcOnly: true,
      channel: "pc_local_console",
      issuedAt: nowDate.toISOString(),
      expiresAt: nowMs + ttlMs,
    };
    return {
      ...unsigned,
      signature: this.signApprovalPayload(unsigned),
    };
  }

  /**
   * Merges an isolated mission worktree into its base branch ONLY after verifying an explicit
   * `pcOnly` local-console owner approval token and confirming zero `away`/`remote`/`handsOff`/`tainted`
   * blocks and zero post-inspection TOCTOU diff drift.
   */
  async mergeWorktreeIntoBase(
    missionId: string,
    request: WorktreeMergeRequest = {},
  ): Promise<WorktreeMergeResult> {
    // One at a time: two merges at once would each see the other's half-done work.
    const merge = this.lastMerge.then(() => this.mergeNow(missionId, request));
    this.lastMerge = merge.catch(() => undefined);
    return merge;
  }

  private async mergeNow(
    missionId: string,
    request: WorktreeMergeRequest,
  ): Promise<WorktreeMergeResult> {
    const entry = this.worktrees.get(missionId);
    if (!entry) {
      return {
        ok: false,
        merged: false,
        missionId,
        blockedBy: "unknown_worktree",
        reason: `No isolated worktree exists for mission "${missionId}".`,
      };
    }
    if (entry.state !== "active") {
      return {
        ok: false,
        merged: false,
        missionId,
        branch: entry.branch,
        baseBranch: entry.baseBranch,
        blockedBy: "not_active",
        reason: `Worktree for mission "${missionId}" is in state "${entry.state}", not active.`,
      };
    }

    if (request.handsOff === true) {
      return {
        ok: false,
        merged: false,
        missionId,
        branch: entry.branch,
        baseBranch: entry.baseBranch,
        blockedBy: "handsOff",
        reason: "Worktree merge is unconditionally blocked while handsOff is active.",
      };
    }
    if (request.away === true) {
      return {
        ok: false,
        merged: false,
        missionId,
        branch: entry.branch,
        baseBranch: entry.baseBranch,
        blockedBy: "away",
        reason: "Worktree merge requires local-console presence (pcOnly) and is blocked while away.",
      };
    }
    if (
      request.remote === true ||
      (request.channel !== undefined && request.channel !== "pc_local_console")
    ) {
      return {
        ok: false,
        merged: false,
        missionId,
        branch: entry.branch,
        baseBranch: entry.baseBranch,
        blockedBy: "remote",
        reason: "Worktree merge is strictly pcOnly and cannot be executed from a remote/paired device.",
      };
    }
    if (isAnyTaintActive(request)) {
      return {
        ok: false,
        merged: false,
        missionId,
        branch: entry.branch,
        baseBranch: entry.baseBranch,
        blockedBy: "tainted",
        reason: "Worktree merge is unconditionally blocked while untrusted taint is active.",
      };
    }

    const token = request.approvalToken;
    if (!token) {
      return {
        ok: false,
        merged: false,
        missionId,
        branch: entry.branch,
        baseBranch: entry.baseBranch,
        blockedBy: "missing_pc_only_approval",
        reason: "Worktree merge requires an explicit pcOnly local-console owner approval token (never auto-merges).",
      };
    }

    const nowMs = this.now().getTime();
    this.pruneConsumedTokens(nowMs);
    if (
      token.pcOnly !== true ||
      token.channel !== "pc_local_console" ||
      token.missionId !== entry.missionId ||
      token.branch !== entry.branch ||
      token.baseBranch !== entry.baseBranch ||
      !Number.isFinite(token.expiresAt) ||
      token.expiresAt <= nowMs ||
      !token.tokenId ||
      this.consumedTokens.has(token.tokenId) ||
      typeof token.signature !== "string" ||
      !/^[0-9a-f]{64}$/i.test(token.signature)
    ) {
      return {
        ok: false,
        merged: false,
        missionId,
        branch: entry.branch,
        baseBranch: entry.baseBranch,
        blockedBy: "invalid_pc_only_approval",
        reason: "Invalid, expired, replayed, or non-pcOnly merge approval token.",
      };
    }

    const expectedSig = this.signApprovalPayload({
      tokenId: token.tokenId,
      missionId: token.missionId,
      branch: token.branch,
      baseBranch: token.baseBranch,
      diffDigest: token.diffDigest,
      pcOnly: true,
      channel: "pc_local_console",
      issuedAt: token.issuedAt,
      expiresAt: token.expiresAt,
    });
    const sigMatch = timingSafeEqual(
      Buffer.from(token.signature.toLowerCase(), "hex"),
      Buffer.from(expectedSig.toLowerCase(), "hex"),
    );
    if (!sigMatch) {
      return {
        ok: false,
        merged: false,
        missionId,
        branch: entry.branch,
        baseBranch: entry.baseBranch,
        blockedBy: "invalid_pc_only_approval",
        reason: "pcOnly merge approval token signature verification failed.",
      };
    }

    const refuse = (blockedBy: WorktreeMergeBlockReason, reason: string): WorktreeMergeResult => ({
      ok: false,
      merged: false,
      missionId,
      branch: entry.branch,
      baseBranch: entry.baseBranch,
      blockedBy,
      reason,
    });

    // Taken again, and kept: this very content is what gets merged, whatever is written after.
    let live: { preview: WorktreeDiffPreview; content: CopyContent };
    try {
      live = await this.reader.inspect(entry, true);
    } catch (error) {
      return refuse(
        "git_error",
        `The worker's copy could not be read, so nothing was merged: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    const { preview, content } = live;
    if (preview.diffDigest !== token.diffDigest) {
      return refuse(
        "diff_changed",
        "Worktree contents changed after pcOnly approval was issued; inspect diff and approve again.",
      );
    }
    if (preview.unreadableFiles.length > 0) {
      return refuse(
        "incomplete_copy",
        `Nothing was merged. These files would have been left behind, because ${NOT_CARRIED_WHY}: ${shortList(preview.unreadableFiles)}. The copy is kept in ${entry.worktreePath}.`,
      );
    }
    if (!preview.hasChanges) {
      return refuse(
        "nothing_to_merge",
        `There is nothing to merge: "${entry.baseBranch}" already has everything ${
          preview.looseCommits.length + preview.unshownCommits > 0
            ? "that is shown here. The copy also holds commits that are not shown; look at them before you discard it."
            : "in this copy. You can discard it."
        }`,
      );
    }
    if (!preview.onOwnBranch && request.mergeInspectedCommit !== true) {
      return refuse(
        "worker_left_branch",
        `Nothing was merged: the worker left its own branch "${entry.branch}" and worked ${preview.actualBranch ? `on "${preview.actualBranch}"` : "without a branch"}. You can merge exactly the changes shown, or keep the copy as it is.`,
      );
    }

    if (preview.cutFiles.length > 0 && request.mergeNotShownInFull !== true) {
      return refuse(
        "diff_truncated",
        `Nothing was merged: these files are not shown in full: ${shortList(preview.cutFiles)}. Look at them in ${entry.worktreePath}. If you want them as they are, say so when you merge.`,
      );
    }

    // Git would refuse too, but in words for a terminal, and it calls such a project clean once
    // every conflict in it is settled.
    for (const [ref, what] of UNFINISHED) {
      if ((await this.git.commitOf(entry.repoRoot, ref)) === null) continue;
      return refuse(
        "dirty_base_repo",
        `Nothing was merged: you have a ${what} of your own in ${entry.repoRoot} that is not finished. Finish it with "git commit" or drop it with "git ${what} --abort", then merge this.`,
      );
    }

    // Ensure base repo working tree has no uncommitted edits before merging.
    let hasOwnChanges: boolean;
    try {
      hasOwnChanges = await this.merger.hasOwnChanges(entry);
    } catch (error) {
      return refuse(
        "git_error",
        `Your project could not be read, so nothing was merged: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    if (hasOwnChanges) {
      return {
        ok: false,
        merged: false,
        missionId,
        branch: entry.branch,
        baseBranch: entry.baseBranch,
        blockedBy: "dirty_base_repo",
        reason: "Base repository has uncommitted changes; commit or stash them before merging worktree.",
      };
    }

    // Verify the repository is actually on the recorded target branch BEFORE consuming the token or merging!
    const currentHeadRef = (await this.git.currentBranch(entry.repoRoot)) ?? "";
    if (entry.baseBranch && entry.baseBranch !== "HEAD" && currentHeadRef !== entry.baseBranch) {
      const targetIsLocalBranch = await this.isLocalBranch(entry.repoRoot, entry.baseBranch);
      if (targetIsLocalBranch) {
        return {
          ok: false,
          merged: false,
          missionId,
          branch: entry.branch,
          baseBranch: entry.baseBranch,
          actualBranch: currentHeadRef || "HEAD",
          blockedBy: "wrong_base_branch",
          reason: `Refused merge: repository is currently on "${currentHeadRef || "detached HEAD"}", not recorded target branch "${entry.baseBranch}". Switch back to "${entry.baseBranch}" before merging.`,
        };
      }
      // Legacy persisted worktrees started from a tag, commit SHA, or remote ref (`origin/main`)
      // recorded that non-branch ref in `baseBranch`. Allow merging when HEAD is at or descended
      // from the recorded base commit rather than trapping the user on an uncheckoutable branch.
      if (!(await this.git.isAncestor(entry.repoRoot, entry.baseCommit, "HEAD"))) {
        return {
          ok: false,
          merged: false,
          missionId,
          branch: entry.branch,
          baseBranch: entry.baseBranch,
          actualBranch: currentHeadRef || "HEAD",
          blockedBy: "wrong_base_branch",
          reason: `Refused merge: repository HEAD is not at or descended from recorded base "${entry.baseBranch}" (${entry.baseCommit.slice(0, 12)}). Check out a branch containing that base commit before merging.`,
        };
      }
    }
    if (entry.baseBranch === "HEAD" && currentHeadRef !== "") {
      return {
        ok: false,
        merged: false,
        missionId,
        branch: entry.branch,
        baseBranch: entry.baseBranch,
        actualBranch: currentHeadRef,
        blockedBy: "wrong_base_branch",
        reason: `Refused merge: worktree was based on detached HEAD, but repository is currently on "${currentHeadRef}". Check out the original commit before merging.`,
      };
    }

    // Consume single-use token before performing git write operations.
    this.consumedTokens.set(token.tokenId, token.expiresAt);

    try {
      const rawMsg = (request.commitMessage ?? `astra: merge mission ${entry.missionId}`).trim();
      const safeMsg =
        rawMsg.replace(/[\r\n\0]+/g, " ").slice(0, 200) || `astra: mission ${entry.missionId}`;
      const commit = await this.merger.commitContent(entry, content, safeMsg);
      const recordInCopy = (): Promise<void> =>
        this.merger.recordInCopy(
          entry,
          { head: preview.worktreeHead, onOwnBranch: preview.onOwnBranch },
          commit,
        );
      const shown = { commit, listed: content.listed ?? "" };
      const brought = await this.merger.bring(entry, shown, currentHeadRef || null);
      if (brought.kind === "failed") {
        return refuse(
          "git_error",
          `Nothing was merged. ${brought.reason} The copy is kept in ${entry.worktreePath}.`,
        );
      }
      if (brought.kind === "in_the_way") {
        return refuse(
          "owner_files_in_the_way",
          `Nothing was merged: the worker's changes would overwrite files in ${entry.repoRoot} that your last commit doesn't have, or not as they are now: ${shortList(brought.files)}. Nothing was changed there. Move or rename them, then merge again. The copy is kept.`,
        );
      }
      if (brought.kind === "not_as_shown") {
        return refuse(
          "not_as_shown",
          `Nothing was merged: git would have made something else of these files than you were shown: ${shortList(brought.files)}. That happens when something in the .git folder of ${entry.repoRoot} was changed since, which a worker can do. The copy is kept in ${entry.worktreePath}.`,
        );
      }
      if (brought.kind === "conflict") {
        await recordInCopy();
        return refuse(
          "merge_conflict",
          `Nothing was merged: "${entry.baseBranch}" and the worker changed the same lines in ${shortList(brought.files)}. The copy is kept. To settle it by hand, run "git merge ${commit.slice(0, 12)}" in ${entry.repoRoot}. Once that is committed, the copy has nothing left to merge.`,
        );
      }

      const merged: WorktreeMergeResult = {
        ok: true,
        merged: true,
        missionId,
        branch: entry.branch,
        baseBranch: entry.baseBranch,
        mergeCommit: brought.commit,
        cleanedUp: false,
      };
      if (request.cleanupAfterMerge === false) {
        entry.state = "merged";
        return merged;
      }

      // The copy may go only if nothing works in it any more and it still holds just what was
      // merged.
      const worker = await this.workers.leftoverState(entry.worktreePath);
      if (worker === "running" || worker === "background") {
        await recordInCopy();
        return {
          ...merged,
          keptReason:
            "Something the worker started is still running in its copy, so the copy is kept. What it still writes shows up there as new changes.",
        };
      }
      const now = await this.reader.contentNow(entry).catch(() => null);
      if (
        now === null ||
        now.head !== content.head ||
        now.tree !== content.tree ||
        now.unreadable.length > 0
      ) {
        await recordInCopy();
        return {
          ...merged,
          keptReason:
            "Something was written to the worker's copy while it was being merged, so the copy is kept for you to look at.",
        };
      }
      if (preview.looseCommits.length > 0) {
        await recordInCopy();
        return {
          ...merged,
          keptReason: `The copy is kept: the worker left commits in it that are on no branch and were not merged (${shortList(preview.looseCommits.map((one) => one.slice(0, 12)))}).`,
        };
      }
      const ownTip = await this.git.commitOf(entry.repoRoot, `refs/heads/${entry.branch}`);
      const keepBranch =
        ownTip !== null && !(await this.git.isAncestor(entry.repoRoot, ownTip, brought.commit));
      const cleanup = await this.cleanupWorktree(missionId, { reason: "post-merge", keepBranch });
      const keptReason = !cleanup.ok
        ? cleanup.reason
        : keepBranch
          ? `Branch "${entry.branch}" is kept: it has commits that were not shown and not merged.`
          : undefined;
      return { ...merged, cleanedUp: cleanup.ok, ...(keptReason ? { keptReason } : {}) };
    } catch (error) {
      return refuse("git_error", error instanceof Error ? error.message : String(error));
    }
  }

  /** The process that now writes in the copy; see `WorktreeWorkers`. */
  async noteWorker(missionId: string, pid: number): Promise<void> {
    const entry = this.worktrees.get(missionId);
    if (entry) await this.workers.note(entry.worktreePath, pid);
  }

  async workerCommandEnded(missionId: string): Promise<void> {
    const entry = this.worktrees.get(missionId);
    if (entry) await this.workers.commandEnded(entry.worktreePath);
  }

  async leftoverWorkerState(missionId: string): Promise<WorkerState> {
    const entry = this.worktrees.get(missionId);
    return entry ? this.workers.leftoverState(entry.worktreePath) : "ended";
  }

  async stopLeftoverWorker(missionId: string, always = false): Promise<StopAnswer> {
    const entry = this.worktrees.get(missionId);
    return entry ? this.workers.stopLeftover(entry.worktreePath, always) : "nothing_left";
  }

  /**
   * Removes an isolated worktree (`git worktree remove --force`, or by hand when git can't) and
   * deletes its temporary `astra/mission-<id>` branch (`git branch -D`), whatever they hold.
   * Idempotent.
   */
  async cleanupWorktree(
    missionId: string,
    options: WorktreeCleanupOptions = {},
  ): Promise<WorktreeCleanupResult> {
    const entry = this.worktrees.get(missionId);
    if (!entry) {
      return {
        ok: true,
        missionId,
        removedWorktree: false,
        deletedBranch: false,
        reason: "No tracked worktree for mission.",
      };
    }

    const record = await this.records.recordToDelete(entry);
    if (!(await this.removeCopy(entry.repoRoot, entry.worktreePath, record))) {
      return {
        ok: false,
        missionId,
        removedWorktree: false,
        deletedBranch: false,
        reason: `The copy in ${entry.worktreePath} could not be removed. A program may still be using it; close it and try again.`,
      };
    }
    this.reader.forget(missionId);
    // Without this the copy's note stays, which the next new copy goes by just the same.
    await this.records.forget(entry).catch(() => undefined);
    const deletedBranch =
      options.keepBranch !== true && (await this.deleteBranch(entry.repoRoot, entry.branch));

    entry.state = "cleaned";
    this.worktrees.delete(missionId);

    return {
      ok: true,
      missionId,
      removedWorktree: true,
      deletedBranch,
      ...(options.reason ? { reason: options.reason } : {}),
    };
  }

  /** Deletes a copy's folder and all that is noted beside it; false when the folder stays. */
  private async removeCopy(
    repoRoot: string,
    worktreePath: string,
    record: CopyRecord | null,
  ): Promise<boolean> {
    // Forced twice, or git keeps a copy its worker locked. The folder may also be gone already,
    // or half made.
    await this.git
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
    return true;
  }

  private async deleteBranch(repoRoot: string, branch: string): Promise<boolean> {
    return hooksOff(this.git, repoRoot)
      .then((env) => this.git.inProject(repoRoot, ["branch", "-D", branch], { env }))
      .then(
        () => true,
        // It may be gone already.
        () => false,
      );
  }

  /**
   * Notes that the programs which the project's settings name now, and did not when the copy was
   * made, are the owner's own. `shown` are those he was shown; false when there are others by now.
   */
  async acceptProjectPrograms(
    missionId: string,
    shown: readonly ProgramSetting[],
  ): Promise<boolean> {
    const entry = this.worktrees.get(missionId);
    if (!entry || !(await this.records.accept(entry, shown))) return false;
    this.reader.forgetAll();
    return true;
  }

  /**
   * Deletes ALL mission worktrees with everything in them, crash leftovers and finished work
   * still waiting for review included. Never for stopping workers: "Hands off" and closing the
   * app keep the copies.
   */
  async cleanupAllWorktrees(reason = "dispose"): Promise<WorktreeCleanupResult[]> {
    const ids = [...this.worktrees.keys()];
    const results: WorktreeCleanupResult[] = [];
    for (const id of ids) {
      results.push(await this.cleanupWorktree(id, { reason }));
    }
    return results;
  }
}

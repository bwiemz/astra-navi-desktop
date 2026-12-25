import { execFile } from "node:child_process";
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { constants as fsConstants, existsSync } from "node:fs";
import {
  copyFile,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  realpath,
  rename,
  rm,
  utimes,
  writeFile,
} from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { withGitSafetySettings } from "./gitRepoSafety.ts";
import { openNoFollow } from "./noFollowOpen.ts";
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
  GITLINK_MODE,
  parseRawDiff,
  readsAsText,
  readSections,
  shortList,
  splitNul,
  type ChangedEntry,
} from "./worktreeListing.ts";
import { WORKER_NOTE_SUFFIX, WorktreeWorkers, type WorkerState } from "./worktreeWorkers.ts";

/**
 * SA-7a Missions 2.0 — Isolated Git Worktree Manager.
 *
 * Security Invariants:
 * 1. Every `git` operation invokes `execFile("git", args, ...)` ONLY (ZERO shell interpolation),
 *    with `-c core.fsmonitor=false -c core.hooksPath=/dev/null -c protocol.ext.allow=never`
 *    and `withGitSafetySettings(process.env)` so untrusted repo hooks/monitors never fire.
 * 2. Strictly validates `missionId`, `branch` (`astra/mission-<id>`), `baseRef`, and `repoPath`:
 *    rejects bare repos, non-git directories, symlinks, UNC/network paths, private/broad paths,
 *    and any placement inside the repository source tree or sealed `dataDir`.
 * 3. NEVER auto-merges into base branch: `mergeWorktreeIntoBase()` requires an unforgeable,
 *    single-use, diff-bound, HMAC-SHA256 signed `pcOnly` local-console approval token and is
 *    unconditionally blocked when `away`, `remote`, `handsOff`, or ANY taint flag is active.
 * 4. What lands is what was inspected: the copy's full content is taken as one git tree, the
 *    approval is bound to that tree, and the merge commits that very tree. Files written after
 *    the look can neither slip in nor be deleted unseen.
 * 5. A copy is only ever deleted when all it holds is in the base branch, or on purpose
 *    (`cleanupWorktree`, `cleanupAllWorktrees`).
 */

const MISSION_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,47}$/;
const SAFE_GIT_REF_RE = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,127}$/;
const CROSS_PLATFORM_UNC_RE = /^(?:\\\\|\/\/)[^/\\]|^\/\/[?.]\/|^\/\?\?\//;
const DEFAULT_APPROVAL_TTL_MS = 5 * 60_000;
const MAX_APPROVAL_TTL_MS = 10 * 60_000;
const MAX_DIFF_PREVIEW_BYTES = 256 * 1024;
const MAX_IGNORED_PATHS_LISTED = 50;
const MAX_STAT_FILES = 200;
const MAX_LOOSE_COMMITS = 20;
const GIT_TIMEOUT_MS = 30_000;
/** Reading every changed file of a copy into git's store takes longer than a question does. */
const GIT_CAPTURE_TIMEOUT_MS = 120_000;
/** Enough for the names of a million files. Only what git really prints takes memory. */
const GIT_MAX_OUTPUT_BYTES = 256 * 1024 * 1024;
const UNREADABLE_WHY =
  "they can't be read or are a git repository of their own (a submodule's commits must be pushed first)";
/**
 * What a look puts in git's store is thrown away again: packing it tightly would only cost time.
 * Files past the threshold are not read into memory, and git then calls them binary unread.
 */
const LOOK_ARGS: readonly string[] = [
  "-c",
  "core.compression=0",
  "-c",
  "core.looseCompression=0",
  "-c",
  "pack.compression=0",
  "-c",
  "core.bigFileThreshold=32m",
];
/** Holds what a look at a copy needs for a moment (an index, new objects, the diff text). */
const VIEW_DIR_PREFIX = ".view-";
const VIEW_DIR_LEFTOVER_MS = 60 * 60_000;
/** How long a new copy may be without its start record. */
const BEING_MADE_MS = 60_000;
const NEUTRAL_REPOSITORY = "neutral";
/** A file beside a copy's folder, named after it, that goes when the copy goes. */
const KEPT_INDEX_SUFFIX = ".index";
/** Kept in the copy's own git folder, so it goes when the copy goes. */
const START_RECORD_FILE = "astra-mission-start.json";
const MAX_START_RECORD_BYTES = 4096;

const SAFE_GIT_PREFIX_ARGS: readonly string[] = [
  "-c",
  "core.fsmonitor=false",
  "-c",
  "core.hooksPath=/dev/null",
  "-c",
  "protocol.ext.allow=never",
  // File names are shown as they are; git would write "caf\303\251.txt" for an accent.
  "-c",
  "core.quotePath=false",
  // With this on, git marks each file it takes in as one it need not look at again.
  "-c",
  "core.ignoreStat=false",
];

/** What git notes in a repository while something is under way that rules out a merge. */
const UNFINISHED = [
  ["MERGE_HEAD", "merge"],
  ["CHERRY_PICK_HEAD", "cherry-pick"],
] as const;

const COMMIT_IDENTITY_ARGS: readonly string[] = [
  "-c",
  "user.name=Astra Mission",
  "-c",
  "user.email=astra-mission@local",
];

interface GitExecOptions {
  cwd: string;
  timeoutMs?: number;
  env?: Readonly<Record<string, string>>;
  /** Written to the command's standard input. */
  input?: string;
}

export type GitExecRunner = (
  args: readonly string[],
  options: GitExecOptions,
) => Promise<{ stdout: string; stderr: string }>;

export interface MissionWorktreeInfo {
  missionId: string;
  repoRoot: string;
  worktreePath: string;
  branch: string;
  baseBranch: string;
  baseCommit: string;
  createdAt: string;
  state: "active" | "merged" | "cleaned";
}

export interface CreateMissionWorktreeOptions {
  /** Unique mission identifier (validated against strict alphanumeric/dot/dash/underscore rules). */
  missionId: string;
  /** Path to the base local git repository (non-bare, non-symlink, non-network). */
  repoPath: string;
  /** Optional base branch/ref (defaults to repository's current HEAD branch or commit). */
  baseRef?: string;
}

export interface WorktreeDiffPreview {
  missionId: string;
  repoRoot: string;
  worktreePath: string;
  branch: string;
  baseBranch: string;
  baseCommit: string;
  worktreeHead: string;
  /** False when the worker switched or detached its copy: `branch` is then not what is shown. */
  onOwnBranch: boolean;
  /** The branch the copy is on now; null when its HEAD is detached. */
  actualBranch: string | null;
  /** Commits only the worker's own branch still holds, when the copy is no longer on it. */
  unshownCommits: number;
  /** The last commits of work done without a branch and then left. Only the copy holds them. */
  looseCommits: string[];
  committedCount: number;
  hasChanges: boolean;
  changedFiles: string[];
  untrackedFiles: string[];
  /** Files git ignores, the first of them. A merge never carries them, and they go when the copy goes. */
  ignoredPaths: string[];
  /** How many there are in all; a folder that is ignored as a whole counts once. */
  ignoredCount: number;
  stat: string;
  unifiedDiff: string;
  /** True whenever `unifiedDiff` leaves anything out: see `cutFiles` and `unreadableFiles`. */
  truncated: boolean;
  /** Changed text files the diff shows in part or not at all; see `mergeNotShownInFull`. */
  cutFiles: string[];
  /** Files a merge could not carry, so it is refused: unreadable, or a git repository inside the copy. */
  unreadableFiles: string[];
  /** SHA-256 digest binding this inspected diff/status snapshot to a `pcOnly` merge approval token. */
  diffDigest: string;
}

export interface PcOnlyMergeApprovalToken {
  tokenId: string;
  missionId: string;
  branch: string;
  baseBranch: string;
  diffDigest: string;
  readonly pcOnly: true;
  readonly channel: "pc_local_console";
  issuedAt: string;
  expiresAt: number;
  signature: string;
}

export interface IssuePcOnlyMergeApprovalOptions {
  /** MUST be `"pc_local_console"` (local PC console owner approval). */
  channel: "pc_local_console" | "remote" | "mobile" | "lan" | string;
  /** Optional explicit TTL in ms (clamped 1s..10m, default 5m). */
  ttlMs?: number;
  /** Refuses minting when user is away. */
  away?: boolean;
  /** Refuses minting when request originated remotely. */
  remote?: boolean;
  /** Refuses minting when hands-off is enabled. */
  handsOff?: boolean;
  /** Refuses minting when session/turn is tainted. */
  tainted?: boolean;
  readOutsideText?: boolean;
  audioTaint?: boolean;
  visualTaint?: boolean;
  contextPulseTaint?: boolean;
}

export interface WorktreeMergeRequest {
  /** Mandatory `pcOnly` local-console owner approval token minted by `issuePcOnlyMergeApproval()`. */
  approvalToken?: PcOnlyMergeApprovalToken | null;
  /** Origin channel performing the merge (must be `"pc_local_console"` when provided). */
  channel?: "pc_local_console" | "remote" | "mobile" | "lan" | string;
  /** Blocks merge when user is away. */
  away?: boolean;
  /** Blocks merge when triggered from a remote device/session. */
  remote?: boolean;
  /** Blocks merge when hands-off kill switch is enabled. */
  handsOff?: boolean;
  /** Blocks merge when ANY taint flag is active. */
  tainted?: boolean;
  readOutsideText?: boolean;
  audioTaint?: boolean;
  visualTaint?: boolean;
  contextPulseTaint?: boolean;
  /**
   * The owner saw that the worker left its own branch and wants the inspected content merged
   * anyway. Without it such a merge is refused.
   */
  mergeInspectedCommit?: boolean;
  /**
   * The owner knows that the diff does not show everything (`cutFiles`) and wants it all merged
   * anyway. Without it such a merge is refused.
   */
  mergeNotShownInFull?: boolean;
  /** Remove worktree + temporary branch once all they hold is in the base branch (default true). */
  cleanupAfterMerge?: boolean;
  /** Custom commit message used when committing pending worktree changes. */
  commitMessage?: string;
  /** Optional Multi-PC fencing epoch asserted against `MissionExecutorLeaseManager`. */
  leaseEpoch?: number;
}

export type WorktreeMergeBlockReason =
  | "unknown_worktree"
  | "not_active"
  | "handsOff"
  | "away"
  | "remote"
  | "tainted"
  | "missing_pc_only_approval"
  | "invalid_pc_only_approval"
  | "diff_changed"
  | "worker_running"
  | "worker_left_branch"
  | "diff_truncated"
  | "incomplete_copy"
  | "nothing_to_merge"
  | "dirty_base_repo"
  | "wrong_base_branch"
  | "merge_conflict"
  | "lease_denied"
  | "git_error";

export interface WorktreeMergeResult {
  ok: boolean;
  merged: boolean;
  missionId: string;
  branch?: string;
  baseBranch?: string;
  actualBranch?: string;
  mergeCommit?: string;
  cleanedUp?: boolean;
  /** Why something was kept after a merge: work that is not in the base branch. */
  keptReason?: string;
  blockedBy?: WorktreeMergeBlockReason;
  reason?: string;
}

export interface WorktreeCleanupOptions {
  /** Keep the temporary mission branch instead of running `git branch -D` (default false). */
  keepBranch?: boolean;
  /** Reason recorded for diagnostics (e.g. "abort", "handsOff", "post-merge"). */
  reason?: string;
}

export interface WorktreeCleanupResult {
  ok: boolean;
  missionId: string;
  removedWorktree: boolean;
  deletedBranch: boolean;
  reason?: string;
}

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
}

function hasControlChars(raw: string): boolean {
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

/** Validates a mission ID suitable for safe worktree paths and `astra/mission-<id>` branch names. */
export function validateMissionWorktreeId(missionId: string): string {
  if (typeof missionId !== "string") {
    throw new Error("Mission ID must be a string.");
  }
  const trimmed = missionId.trim();
  if (
    !trimmed ||
    !MISSION_ID_RE.test(trimmed) ||
    trimmed.includes("..") ||
    trimmed.endsWith(".") ||
    trimmed.endsWith(".lock")
  ) {
    throw new Error(`Invalid missionId "${String(missionId).slice(0, 64)}" for isolated git worktree.`);
  }
  return trimmed;
}

/** Validates a git branch/ref argument against injection, control chars, and invalid git ref syntax. */
export function validateGitRefName(ref: string): string {
  if (typeof ref !== "string") {
    throw new Error("Git ref must be a string.");
  }
  const trimmed = ref.trim();
  if (
    !trimmed ||
    hasControlChars(trimmed) ||
    trimmed.startsWith("-") ||
    !SAFE_GIT_REF_RE.test(trimmed) ||
    trimmed.includes("..") ||
    trimmed.includes("@{") ||
    trimmed.includes("//") ||
    trimmed.endsWith("/") ||
    trimmed.endsWith(".") ||
    trimmed.endsWith(".lock")
  ) {
    throw new Error(`Invalid or unsafe git ref "${String(ref).slice(0, 80)}".`);
  }
  return trimmed;
}

function defaultGitExec(
  args: readonly string[],
  options: GitExecOptions,
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = execFile(
      "git",
      [...SAFE_GIT_PREFIX_ARGS, ...args],
      {
        cwd: options.cwd,
        env: withGitSafetySettings(options.env ? { ...process.env, ...options.env } : process.env),
        timeout: options.timeoutMs ?? GIT_TIMEOUT_MS,
        maxBuffer: GIT_MAX_OUTPUT_BYTES,
        encoding: "utf8",
        windowsHide: true,
      },
      (error, stdout, stderr) => {
        if (error) {
          const detail = (stderr || error.message || "git command failed").trim().slice(0, 400);
          const command = args.find((arg, i) => arg !== "-c" && args[i - 1] !== "-c") ?? "";
          rejectPromise(new Error(`git ${command} failed: ${detail}`));
          return;
        }
        resolvePromise({ stdout, stderr });
      },
    );
    if (options.input !== undefined) {
      // A command that fails early closes its input; its exit says what was wrong.
      child.stdin?.on("error", () => undefined);
      child.stdin?.end(options.input);
    }
  });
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

/** What a copy was started from. */
interface StartRecord {
  baseBranch: string;
  baseCommit: string;
  createdAt: string;
  /** The owner's folder; copies made before this was noted lack it. */
  repoRoot?: string;
}

/** Where a copy stands, before its files are read. */
interface CopyState {
  head: string;
  indexFile: string;
  /** Changes whenever git writes the copy's index, which decides what counts as part of it. */
  indexStamp: string;
  objectsDir: string;
}

/** The full content of a copy at one moment, as git would commit it. */
interface CopyContent {
  head: string;
  tree: string;
  unreadable: string[];
}

/** The difference between two trees, as the owner is shown it. */
interface ShownChanges {
  paths: string[];
  nestedRepositories: ChangedEntry[];
  stat: string;
  text: string;
  cutFiles: string[];
}

/**
 * What the last look at a copy saw. Its index is kept too: with it git finds out by reading only
 * the files that changed since whether anything did, and a copy that did not change needs no new
 * diff. One that did is read in full again, all that is not committed in it.
 */
interface LastLook {
  indexStamp: string;
  from: string;
  tree: string;
  changes: ShownChanges;
}

function shortCommits(commits: readonly string[]): string {
  return shortList(commits.map((commit) => commit.slice(0, 12)));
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
  private readonly gitExec: GitExecRunner;
  private readonly platform: NodeJS.Platform;
  private readonly worktrees = new Map<string, MissionWorktreeInfo>();
  /** Missions whose copy is being made: on disk already, but not yet in `worktrees`. */
  private readonly beingCreated = new Set<string>();
  private readonly consumedTokens = new Map<string, number>();
  private readonly lastLooks = new Map<string, LastLook>();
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
    this.gitExec = options.gitExec ?? defaultGitExec;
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
      isBare = (await this.gitExec(["rev-parse", "--is-bare-repository"], { cwd: abs })).stdout.trim();
      isWorkTree = (await this.gitExec(["rev-parse", "--is-inside-work-tree"], { cwd: abs })).stdout.trim();
    } catch {
      throw new Error(`Path "${abs}" is not a valid git repository.`);
    }
    if (isBare === "true") {
      throw new Error(`Refused bare git repository "${abs}" for isolated mission worktree.`);
    }
    if (isWorkTree !== "true") {
      throw new Error(`Path "${abs}" is not inside a git working tree.`);
    }

    const topLevelRaw = (await this.gitExec(["rev-parse", "--show-toplevel"], { cwd: abs })).stdout.trim();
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
    return this.gitExec(["show-ref", "--verify", "--quiet", `refs/heads/${ref}`], {
      cwd: repoRoot,
    })
      .then(() => true)
      .catch(() => false);
  }

  /**
   * Creates an isolated git worktree (`git worktree add -b astra/mission-<id> <worktreePath> <baseRef>`)
   * strictly via `execFile("git", ...)` outside the repository source tree.
   */
  async createWorktree(options: CreateMissionWorktreeOptions): Promise<MissionWorktreeInfo> {
    const missionId = validateMissionWorktreeId(options.missionId);
    const existing = this.worktrees.get(missionId);
    if ((existing && existing.state === "active") || this.beingCreated.has(missionId)) {
      throw new Error(`An active isolated worktree already exists for mission "${missionId}".`);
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
    const currentBranchRaw = await this.gitExec(["symbolic-ref", "--short", "HEAD"], {
      cwd: repoRoot,
    })
      .then((res) => res.stdout.trim())
      .catch(() => "HEAD");

    const requestedBaseRef = options.baseRef?.trim() || "";
    const baseRef = validateGitRefName(requestedBaseRef || currentBranchRaw || "HEAD");
    const baseCommit = (
      await this.gitExec(["rev-parse", "--verify", `${baseRef}^{commit}`], { cwd: repoRoot })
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

    await this.gitExec(["worktree", "add", "-b", branch, worktreePath, baseRef], {
      cwd: repoRoot,
    });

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
    await this.writeStartRecord(info);
    this.worktrees.set(missionId, info);
    return { ...info };
  }

  private async startRecordPath(worktreePath: string): Promise<string> {
    const gitDir = (
      await this.gitExec(["rev-parse", "--git-dir"], { cwd: worktreePath })
    ).stdout.trim();
    return join(resolve(worktreePath, gitDir), START_RECORD_FILE);
  }

  /**
   * Notes what the copy was started from, for `discoverOrphanedWorktrees` after a crash. Without
   * it the merge target would be whatever branch the repository happens to be on by then.
   */
  private async writeStartRecord(info: MissionWorktreeInfo): Promise<void> {
    try {
      await writeFile(
        await this.startRecordPath(info.worktreePath),
        JSON.stringify({
          repoRoot: info.repoRoot,
          baseBranch: info.baseBranch,
          baseCommit: info.baseCommit,
          createdAt: info.createdAt,
        }),
        { mode: 0o600 },
      );
    } catch {
      // The worker can do without it; only a crash would miss it.
    }
  }

  /** The start record, checked as untrusted: the worker's programs can write there too. */
  private async readStartRecord(worktreePath: string): Promise<StartRecord | null> {
    try {
      const file = await this.startRecordPath(worktreePath);
      const st = await lstat(file);
      if (!st.isFile() || st.size > MAX_START_RECORD_BYTES) return null;
      const handle = await openNoFollow(file, fsConstants.O_RDONLY);
      let parsed: unknown;
      try {
        parsed = JSON.parse(await handle.readFile("utf8")) as unknown;
      } finally {
        await handle.close().catch(() => undefined);
      }
      if (typeof parsed !== "object" || parsed === null) return null;
      const rec = parsed as Record<string, unknown>;
      const baseBranch = rec["baseBranch"];
      const baseCommit = rec["baseCommit"];
      const createdAt = rec["createdAt"];
      if (
        typeof baseBranch !== "string" ||
        typeof baseCommit !== "string" ||
        typeof createdAt !== "string" ||
        !/^[0-9a-f]{40}$/i.test(baseCommit) ||
        !Number.isFinite(Date.parse(createdAt))
      ) {
        return null;
      }
      const repoRoot = rec["repoRoot"];
      return {
        baseBranch: validateGitRefName(baseBranch),
        baseCommit,
        createdAt,
        ...(typeof repoRoot === "string" ? { repoRoot } : {}),
      };
    } catch {
      return null;
    }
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
        const suffix = [KEPT_INDEX_SUFFIX, WORKER_NOTE_SUFFIX].find((s) => dirent.name.endsWith(s));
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

      const record = await this.readStartRecord(worktreePath);
      // Another instance of the app may only just be making this one; its record comes last.
      if (record === null && Date.now() - gitFile.mtimeMs < BEING_MADE_MS) continue;
      const repoRoot = await this.projectFolderOf(worktreePath, record, baseReal);
      if (repoRoot === null) continue;

      // The folder's name says whose copy it is even when the worker switched, renamed or
      // deleted its branch; the branch it is on now is only asked for a folder named otherwise.
      let missionId = idFromFolder;
      if (missionId === null) {
        const current = await this.currentBranch(worktreePath);
        if (!current?.startsWith("astra/mission-")) continue;
        try {
          missionId = validateMissionWorktreeId(current.slice("astra/mission-".length));
        } catch {
          continue;
        }
      }
      const branch = `astra/mission-${missionId}`;

      const baseBranch = record?.baseBranch ?? (await this.currentBranch(repoRoot)) ?? "HEAD";
      let baseCommit = record?.baseCommit ?? "";
      if (!baseCommit) {
        const tip = (await this.isLocalBranch(repoRoot, branch))
          ? await this.commitOf(repoRoot, `refs/heads/${branch}`)
          : await this.commitOf(worktreePath, "HEAD");
        const repoHead = await this.commitOf(repoRoot, "HEAD");
        baseCommit = (await this.sharedCommit(repoRoot, repoHead, tip)) ?? repoHead ?? "";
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

  /** The folder git keeps a repository's branches and objects in, shared by all its worktrees. */
  private async commonDirOf(cwd: string): Promise<string | null> {
    try {
      const { stdout } = await this.gitExec(["rev-parse", "--git-common-dir"], { cwd });
      return stdout.trim() ? await realpath(resolve(cwd, stdout.trim())) : null;
    } catch {
      return null;
    }
  }

  /**
   * The owner's folder a copy was started from. That may be one of several the owner has of the
   * repository, each on a branch of its own, so the start record goes first. It is not trusted:
   * the folder must belong to the copy's repository and must not be another copy. Without it the
   * repository's main folder is the best guess. Null when neither is there.
   */
  private async projectFolderOf(
    worktreePath: string,
    record: StartRecord | null,
    copiesRoot: string,
  ): Promise<string | null> {
    const commonDir = await this.commonDirOf(worktreePath);
    if (commonDir === null) return null;
    if (record?.repoRoot && existsSync(record.repoRoot)) {
      const noted = await this.validateRepoPath(record.repoRoot).catch(() => null);
      if (
        noted !== null &&
        !isInside(noted, copiesRoot) &&
        (await this.commonDirOf(noted)) === commonDir
      ) {
        return noted;
      }
    }
    let mainFolder = basename(commonDir) === ".git" ? dirname(commonDir) : "";
    if (!mainFolder) {
      const list = await this.gitExec(["worktree", "list", "--porcelain"], { cwd: worktreePath })
        .then((res) => res.stdout)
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
      resolvedBaseCommit = await this.gitExec(
        info.baseBranch && info.baseBranch !== "HEAD"
          ? ["merge-base", info.baseBranch, info.branch]
          : ["rev-parse", "HEAD"],
        { cwd: info.repoRoot },
      )
        .then((res) => res.stdout.trim())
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

  /** The branch a folder is on, or null when its HEAD is detached. */
  private async currentBranch(cwd: string): Promise<string | null> {
    return this.gitExec(["symbolic-ref", "--quiet", "--short", "HEAD"], { cwd })
      .then((res) => res.stdout.trim() || null)
      .catch(() => null);
  }

  private async commitOf(cwd: string, ref: string): Promise<string | null> {
    return this.gitExec(["rev-parse", "--verify", "--quiet", `${ref}^{commit}`], { cwd })
      .then((res) => res.stdout.trim() || null)
      .catch(() => null);
  }

  /** The last commit two commits have in common; null when there is none. */
  private async sharedCommit(
    cwd: string,
    a: string | null,
    b: string | null,
  ): Promise<string | null> {
    if (!a || !b) return null;
    return this.gitExec(["merge-base", a, b], { cwd })
      .then((res) => res.stdout.trim() || null)
      .catch(() => null);
  }

  private async isAncestor(cwd: string, older: string, newer: string): Promise<boolean> {
    return this.gitExec(["merge-base", "--is-ancestor", older, newer], { cwd })
      .then(() => true)
      .catch(() => false);
  }

  /** The commit a merge would go onto: the base branch, or the repository's HEAD without one. */
  private async baseTip(entry: MissionWorktreeInfo): Promise<string> {
    return (
      (entry.baseBranch !== "HEAD"
        ? await this.commitOf(entry.repoRoot, `refs/heads/${entry.baseBranch}`)
        : null) ??
      (await this.commitOf(entry.repoRoot, "HEAD")) ??
      entry.baseCommit
    );
  }

  /** Runs `look` with a folder of its own on the copies' disk, removed again afterwards. */
  private async withViewDir<T>(
    entry: MissionWorktreeInfo,
    look: (dir: string) => Promise<T>,
  ): Promise<T> {
    const dir = await mkdtemp(join(dirname(entry.worktreePath), VIEW_DIR_PREFIX));
    try {
      return await look(dir);
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  private async stateOf(entry: MissionWorktreeInfo): Promise<CopyState> {
    const cwd = entry.worktreePath;
    const { stdout } = await this.gitExec(
      ["rev-parse", "--git-path", "index", "--git-path", "objects", "HEAD^{commit}"],
      { cwd },
    );
    const [index = "", objects = "", head = ""] = stdout.trim().split(/\r?\n/);
    if (!/^[0-9a-f]{40}$/i.test(head)) throw new Error("The worker's copy has no commit to compare with.");
    const indexFile = resolve(cwd, index);
    const st = await lstat(indexFile, { bigint: true }).catch(() => null);
    return {
      head,
      indexFile,
      indexStamp: st ? `${st.mtimeNs}:${st.size}:${st.ino}` : "none",
      objectsDir: resolve(cwd, objects),
    };
  }

  /** The index the last look left behind, while the copy's own index has not changed since. */
  private keptIndexOf(entry: MissionWorktreeInfo, state: CopyState): string | null {
    if (this.lastLooks.get(entry.missionId)?.indexStamp !== state.indexStamp) return null;
    const kept = `${entry.worktreePath}${KEPT_INDEX_SUFFIX}`;
    return existsSync(kept) ? kept : null;
  }

  /**
   * Prepares `viewDir`: a store for new objects that also has every object of the repository,
   * and the empty repository that `neutralGit` runs in.
   */
  private async prepareView(viewDir: string, state: CopyState): Promise<string> {
    const neutral = join(viewDir, NEUTRAL_REPOSITORY);
    await mkdir(join(neutral, "refs"), { recursive: true });
    await writeFile(join(neutral, "HEAD"), "ref: refs/heads/none\n");
    const store = join(viewDir, "objects");
    await mkdir(join(store, "info"), { recursive: true });
    const shared = state.objectsDir;
    await writeFile(
      join(store, "info", "alternates"),
      `${process.platform === "win32" ? shared.replaceAll("\\", "/") : shared}\n`,
    );
    return store;
  }

  /**
   * Takes everything the copy holds right now, committed or not, as one git tree. Git itself
   * reads the files, so names with spaces or accents, links, binary files and mode changes are
   * all covered, and equal trees mean equal content.
   *
   * It works on a copy of an index, so the worker's own index is not touched. Without a `store`
   * the content goes into the repository, which a merge needs. Started from a kept index, only
   * what changed since is read and stored: enough to compare the tree, not to show its content.
   */
  private async captureContent(
    entry: MissionWorktreeInfo,
    viewDir: string,
    state: CopyState,
    options: { store: string | null; keptIndex?: string | null },
  ): Promise<CopyContent> {
    const cwd = entry.worktreePath;
    const index = join(viewDir, "index");
    // Git's warnings are read below, so they must come in English.
    const env: Record<string, string> = {
      GIT_INDEX_FILE: index,
      LANGUAGE: "en",
      ...(options.store ? { GIT_OBJECT_DIRECTORY: options.store } : {}),
    };
    const extra = options.store ? LOOK_ARGS : [];
    const startIndex = options.keptIndex ?? state.indexFile;
    const indexStat = await lstat(startIndex).catch(() => null);
    if (indexStat?.isFile()) {
      // Git trusts a file's size and times only when they are older than the index. The copy
      // must therefore not look newer than the original, or a quick same-size edit is missed.
      await copyFile(startIndex, index);
      const seconds = Math.floor(indexStat.mtimeMs / 1000);
      await utimes(index, seconds, seconds);
    }

    if (!options.keptIndex) await this.unhideFiles(cwd, env);

    let addError: unknown = null;
    const unreadable = new Set<string>();
    // Twice at most: a file written between the two commands looks left behind the first time.
    for (let attempt = 0; attempt < 2; attempt += 1) {
      addError = null;
      unreadable.clear();
      try {
        await this.gitExec([...extra, "add", "-A", "--ignore-errors"], {
          cwd,
          env,
          timeoutMs: GIT_CAPTURE_TIMEOUT_MS,
        });
      } catch (error) {
        addError = error;
      }
      // Whatever still differs from the files on disk is what git could not take in.
      const left = await this.gitExec(
        ["status", "--porcelain=v1", "-z", "-uall", "--no-renames", "--ignore-submodules=none"],
        { cwd, env, timeoutMs: GIT_CAPTURE_TIMEOUT_MS },
      );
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

    const tree = (
      await this.gitExec(["write-tree", ...(options.keptIndex ? ["--missing-ok"] : [])], {
        cwd,
        env,
      })
    ).stdout.trim();
    return { head: state.head, tree, unreadable: [...unreadable].sort() };
  }

  /**
   * Takes the marks out of an index that make git pass over changed files: "assume unchanged" and
   * "skip". A worker may have set them, and what it did there would be neither shown nor merged,
   * and gone with the copy. A sparse checkout marks files as "skip" that are not on disk on
   * purpose; those marks stay, and git itself looks past them when such a file is there after all.
   */
  private async unhideFiles(cwd: string, env: Readonly<Record<string, string>>): Promise<void> {
    // Names go from one command to the next quoted, so that any bytes in them survive.
    const quoted = ["-c", "core.quotePath=true"];
    const { stdout } = await this.gitExec([...quoted, "ls-files", "-v"], { cwd, env });
    const marked = stdout.split("\n").filter((line) => /^[a-zS] /.test(line));
    if (marked.length === 0) return;
    const unmark = async (flag: string, lines: readonly string[]): Promise<void> => {
      if (lines.length === 0) return;
      const input = `${lines.map((line) => line.slice(2)).join("\n")}\n`;
      await this.gitExec(["update-index", flag, "--stdin"], { cwd, env, input });
    };
    // A small letter is an "assume unchanged" file, an S of either size a "skip" one.
    await unmark(
      "--no-assume-unchanged",
      marked.filter((line) => /^[a-z]/.test(line)),
    );
    const skipped = marked.filter((line) => /^s/i.test(line));
    if (skipped.length === 0) return;
    const sparse = await this.gitExec(
      ["config", "--type=bool", "--get", "core.sparseCheckout"],
      { cwd },
    )
      .then((res) => res.stdout.trim() === "true")
      .catch(() => false);
    if (!sparse) await unmark("--no-skip-worktree", skipped);
  }

  /** The copy's content now, read as cheaply as the last look allows. For comparing only. */
  private async contentNow(entry: MissionWorktreeInfo): Promise<CopyContent> {
    return this.withViewDir(entry, async (viewDir) => {
      const state = await this.stateOf(entry);
      const store = await this.prepareView(viewDir, state);
      const keptIndex = this.keptIndexOf(entry, state);
      return this.captureContent(entry, viewDir, state, { store, keptIndex });
    });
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
    return (await this.inspectCopy(entry, false)).preview;
  }

  private async inspectCopy(
    entry: MissionWorktreeInfo,
    forMerge: boolean,
  ): Promise<{ preview: WorktreeDiffPreview; content: CopyContent }> {
    return this.withViewDir(entry, async (viewDir) => {
      const cwd = entry.worktreePath;
      const listOthers = (...which: string[]): Promise<string[]> =>
        this.gitExec(["ls-files", "-z", "--others", "--exclude-standard", ...which], { cwd }).then(
          (res) => splitNul(res.stdout),
        );
      const [state, actualBranch, ownTip, baseTip, untrackedFiles, ignored, left] =
        await Promise.all([
          this.stateOf(entry),
          this.currentBranch(cwd),
          this.commitOf(entry.repoRoot, `refs/heads/${entry.branch}`),
          this.baseTip(entry),
          listOthers(),
          listOthers("--ignored", "--directory", "--no-empty-directory"),
          this.commitsLeft(cwd),
        ]);
      const store = await this.prepareView(viewDir, state);
      const onOwnBranch = actualBranch === entry.branch;
      const from = (await this.sharedCommit(cwd, baseTip, state.head)) ?? entry.baseCommit;

      const last = this.lastLooks.get(entry.missionId);
      const keptIndex = forMerge || last?.from !== from ? null : this.keptIndexOf(entry, state);
      let content = keptIndex
        ? await this.captureContent(entry, viewDir, state, { store, keptIndex }).catch(() => null)
        : null;
      if (!content || content.tree !== last?.tree) {
        content = await this.captureContent(entry, viewDir, state, {
          store: forMerge ? null : store,
        });
      }
      const changes =
        last?.from === from && last.tree === content.tree
          ? last.changes
          : await this.describeChanges(entry, viewDir, store, from, content.tree);
      const kept = await rename(
        join(viewDir, "index"),
        `${entry.worktreePath}${KEPT_INDEX_SUFFIX}`,
      ).then(
        () => true,
        () => false,
      );
      if (kept) {
        const { indexStamp } = state;
        this.lastLooks.set(entry.missionId, { indexStamp, from, tree: content.tree, changes });
      } else {
        this.lastLooks.delete(entry.missionId);
      }

      const countCommits = (...range: string[]): Promise<number> =>
        this.gitExec(["rev-list", "--count", ...range], { cwd }).then(
          (res) => Number.parseInt(res.stdout.trim(), 10) || 0,
        );
      const [committedCount, unshownCommits, looseCommits, stranded] = await Promise.all([
        countCommits(`${from}..${state.head}`),
        !onOwnBranch && ownTip ? countCommits(ownTip, `^${state.head}`, `^${baseTip}`) : 0,
        this.heldByNothing(cwd, left, [state.head, baseTip]),
        this.strandedRepositories(entry, viewDir, store, content.tree, changes.nestedRepositories),
      ]);

      const { cutFiles, stat } = changes;
      const unreadableFiles = [...new Set([...content.unreadable, ...stranded])].sort();
      const changedFiles = [...new Set([...changes.paths, ...content.unreadable])].sort();
      const unifiedDiff = [
        changes.text,
        cutFiles.length > 0
          ? `[Not shown in full (too long, or text that git takes for a binary file): ${shortList(cutFiles)}]`
          : "",
        unreadableFiles.length > 0
          ? `[Not part of a merge, because ${UNREADABLE_WHY}: ${shortList(unreadableFiles)}]`
          : "",
      ]
        .filter(Boolean)
        .join("\n");

      const diffDigest = createHash("sha256")
        .update(
          canonicalJsonBytes({
            missionId: entry.missionId,
            branch: entry.branch,
            actualBranch,
            baseBranch: entry.baseBranch,
            baseCommit: entry.baseCommit,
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
          missionId: entry.missionId,
          repoRoot: entry.repoRoot,
          worktreePath: entry.worktreePath,
          branch: entry.branch,
          baseBranch: entry.baseBranch,
          baseCommit: entry.baseCommit,
          worktreeHead: content.head,
          onOwnBranch,
          actualBranch,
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
  private async commitsLeft(cwd: string): Promise<string[]> {
    const steps = await this.gitExec(["reflog", "show", "--format=%gs", "HEAD"], { cwd })
      .then((res) => res.stdout)
      .catch(() => "");
    const left = steps.matchAll(/^checkout: moving from ([0-9a-f]{40}) to /gm);
    return [...new Set([...left].map((step) => step[1] ?? ""))].slice(0, MAX_LOOSE_COMMITS);
  }

  /** Those of the commits that no branch, tag or remote holds, nor any commit in `held`. */
  private async heldByNothing(
    cwd: string,
    commits: readonly string[],
    held: readonly string[],
  ): Promise<string[]> {
    const loose: string[] = [];
    for (const commit of commits) {
      const alone = await this.gitExec(
        ["rev-list", "-n", "1", commit, "--not", ...held, "--branches", "--tags", "--remotes"],
        { cwd },
      )
        .then((res) => res.stdout.trim() !== "")
        .catch(() => false);
      if (alone) loose.push(commit);
    }
    return loose;
  }

  /**
   * Runs git in an empty repository of its own that only borrows the objects. Nothing a worker
   * can write decides there how a file is shown: git otherwise hides the text of any file that
   * an attribute (`*.sh -diff`) or a setting of the repository calls binary.
   */
  private async neutralGit(
    viewDir: string,
    store: string,
    args: readonly string[],
  ): Promise<string> {
    const cwd = join(viewDir, NEUTRAL_REPOSITORY);
    const { stdout } = await this.gitExec(
      [...LOOK_ARGS, "-c", `core.attributesFile=${join(cwd, "no-attributes")}`, ...args],
      {
        cwd,
        env: { GIT_DIR: cwd, GIT_OBJECT_DIRECTORY: store, GIT_ATTR_NOSYSTEM: "1" },
        timeoutMs: GIT_CAPTURE_TIMEOUT_MS,
      },
    );
    return stdout;
  }

  private async describeChanges(
    entry: MissionWorktreeInfo,
    viewDir: string,
    store: string,
    from: string,
    tree: string,
  ): Promise<ShownChanges> {
    const patchFile = join(viewDir, "diff");
    const diffTree = (...args: string[]): Promise<string> =>
      this.neutralGit(viewDir, store, [
        "diff-tree",
        "-r",
        "--no-ext-diff",
        "--no-textconv",
        "--no-color",
        "--no-renames",
        "--ignore-submodules=none",
        ...args,
        from,
        tree,
      ]);
    const [raw, stat] = await Promise.all([
      diffTree("--raw", "-z"),
      diffTree("--stat=160", `--stat-count=${MAX_STAT_FILES}`),
      // Written to a file: its length has no limit, and only the start is read back.
      diffTree("-p", "--submodule=short", `--output=${patchFile}`),
    ]);
    const entries = parseRawDiff(raw);
    const { text, whole } = await this.readStart(patchFile, MAX_DIFF_PREVIEW_BYTES);
    const { leftOut, calledBinary } = readSections(text, whole, entries);
    // Git calls a change binary when either side is, or is very large. New text must not pass
    // for binary, or the owner would merge what nobody showed.
    for (const changed of calledBinary) {
      if (!changed.newMode.startsWith("100")) continue;
      const hidden = await readsAsText(join(entry.worktreePath, changed.path)).catch(() => true);
      if (hidden) leftOut.push(changed.path);
    }
    return {
      paths: entries.map((changed) => changed.path),
      nestedRepositories: entries.filter((changed) => changed.newMode === GITLINK_MODE),
      stat: stat.trim(),
      text: text.trimEnd(),
      cutFiles: leftOut.sort(),
    };
  }

  /**
   * The nested repositories a merge would lose. It carries a submodule's commit number only, so
   * that is enough when the project lists the submodule and its commit is somewhere besides the
   * copy: on its remote, or in the owner's own folder. A copy that never checked the submodule
   * out has nothing of it to lose.
   */
  private async strandedRepositories(
    entry: MissionWorktreeInfo,
    viewDir: string,
    store: string,
    tree: string,
    nested: readonly ChangedEntry[],
  ): Promise<string[]> {
    if (nested.length === 0) return [];
    const listed = await this.neutralGit(viewDir, store, [
      "config",
      "-z",
      "--blob",
      `${tree}:.gitmodules`,
      "--get-regexp",
      "^submodule\\..*\\.path$",
    ])
      .then((out) => splitNul(out).map((line) => line.slice(line.indexOf("\n") + 1)))
      .catch((): string[] => []);
    const isRepository = (folder: string): boolean => existsSync(join(folder, ".git"));
    const stranded: string[] = [];
    for (const { path, newObject } of nested) {
      if (!listed.includes(path)) {
        stranded.push(path);
        continue;
      }
      const folder = join(entry.worktreePath, path);
      if (!isRepository(folder)) continue;
      const unpublished = await this.gitExec(
        ["rev-list", "--count", newObject, "--not", "--remotes"],
        { cwd: folder },
      )
        .then((res) => res.stdout.trim() !== "0")
        .catch(() => true);
      const ownersFolder = join(entry.repoRoot, path);
      const ownerHasIt =
        isRepository(ownersFolder) && (await this.commitOf(ownersFolder, newObject)) !== null;
      if (unpublished && !ownerHasIt) stranded.push(path);
    }
    return stranded;
  }

  /** The first `limit` bytes of a text file, and whether that is all of it. */
  private async readStart(file: string, limit: number): Promise<{ text: string; whole: boolean }> {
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
      live = await this.inspectCopy(entry, true);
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
        `Nothing was merged. These files would have been left behind, because ${UNREADABLE_WHY}: ${shortList(preview.unreadableFiles)}. The copy is kept in ${entry.worktreePath}.`,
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
      if ((await this.commitOf(entry.repoRoot, ref)) === null) continue;
      return refuse(
        "dirty_base_repo",
        `Nothing was merged: you have a ${what} of your own in ${entry.repoRoot} that is not finished. Finish it with "git commit" or drop it with "git ${what} --abort", then merge this.`,
      );
    }

    // Ensure base repo working tree has no uncommitted edits before merging.
    const baseStatus = await this.gitExec(["status", "--porcelain=v1"], { cwd: entry.repoRoot });
    if (baseStatus.stdout.trim().length > 0) {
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
    const currentHeadRef = await this.gitExec(["symbolic-ref", "--quiet", "--short", "HEAD"], {
      cwd: entry.repoRoot,
    })
      .then((res) => res.stdout.trim())
      .catch(() => "");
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
      const currentHeadCommit = await this.gitExec(["rev-parse", "HEAD"], { cwd: entry.repoRoot })
        .then((res) => res.stdout.trim())
        .catch(() => "");
      const headDescendsFromBase =
        currentHeadCommit !== "" &&
        (currentHeadCommit === entry.baseCommit ||
          (await this.gitExec(["merge-base", "--is-ancestor", entry.baseCommit, "HEAD"], {
            cwd: entry.repoRoot,
          })
            .then(() => true)
            .catch(() => false)));
      if (!headDescendsFromBase) {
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
      const headTree = (
        await this.gitExec(["rev-parse", "--verify", `${content.head}^{tree}`], {
          cwd: entry.worktreePath,
        })
      ).stdout.trim();
      let commit = content.head;
      if (content.tree !== headTree) {
        const rawMsg = (request.commitMessage ?? `astra: merge mission ${entry.missionId}`).trim();
        const safeMsg =
          rawMsg.replace(/[\r\n\0]+/g, " ").slice(0, 200) || `astra: mission ${entry.missionId}`;
        commit = (
          await this.gitExec(
            [
              ...COMMIT_IDENTITY_ARGS,
              "commit-tree",
              content.tree,
              "-p",
              content.head,
              "-m",
              safeMsg,
            ],
            { cwd: entry.worktreePath },
          )
        ).stdout.trim();
      }

      const before = await this.commitOf(entry.repoRoot, "HEAD");
      try {
        await this.gitExec(
          [
            ...COMMIT_IDENTITY_ARGS,
            "merge",
            // A repository's own merge options must not leave the result uncommitted.
            "--commit",
            "--no-squash",
            // Nor may it write over a file of the owner's that git ignores.
            "--no-overwrite-ignore",
            "--no-edit",
            "-m",
            `Merge branch '${entry.branch}'`,
            commit,
          ],
          { cwd: entry.repoRoot },
        );
      } catch (mergeErr) {
        const conflicted = await this.gitExec(["diff", "--name-only", "--diff-filter=U", "-z"], {
          cwd: entry.repoRoot,
        })
          .then((res) => splitNul(res.stdout))
          .catch(() => []);
        await this.abandonMerge(entry.repoRoot, commit);
        if (conflicted.length === 0) {
          return refuse(
            "git_error",
            `Nothing was merged. ${mergeErr instanceof Error ? mergeErr.message : String(mergeErr)}`,
          );
        }
        await this.recordInCopy(entry, preview, commit);
        return refuse(
          "merge_conflict",
          `Nothing was merged: "${entry.baseBranch}" and the worker changed the same lines in ${shortList(conflicted)}. The copy is kept. To settle it by hand, run "git merge ${commit.slice(0, 12)}" in ${entry.repoRoot}. Once that is committed, the copy has nothing left to merge.`,
        );
      }

      const after = await this.commitOf(entry.repoRoot, "HEAD");
      if (!after || after === before || !(await this.isAncestor(entry.repoRoot, commit, after))) {
        await this.abandonMerge(entry.repoRoot, commit);
        return refuse(
          "git_error",
          `Git reported no error, but "${entry.baseBranch}" did not get the changes. The copy is kept in ${entry.worktreePath}.`,
        );
      }

      const merged: WorktreeMergeResult = {
        ok: true,
        merged: true,
        missionId,
        branch: entry.branch,
        baseBranch: entry.baseBranch,
        mergeCommit: after,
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
        await this.recordInCopy(entry, preview, commit);
        return {
          ...merged,
          keptReason:
            "Something the worker started is still running in its copy, so the copy is kept. What it still writes shows up there as new changes.",
        };
      }
      const now = await this.contentNow(entry).catch(() => null);
      if (
        now === null ||
        now.head !== content.head ||
        now.tree !== content.tree ||
        now.unreadable.length > 0
      ) {
        await this.recordInCopy(entry, preview, commit);
        return {
          ...merged,
          keptReason:
            "Something was written to the worker's copy while it was being merged, so the copy is kept for you to look at.",
        };
      }
      if (preview.looseCommits.length > 0) {
        await this.recordInCopy(entry, preview, commit);
        return {
          ...merged,
          keptReason: `The copy is kept: the worker left commits in it that are on no branch and were not merged (${shortCommits(preview.looseCommits)}).`,
        };
      }
      const ownTip = await this.commitOf(entry.repoRoot, `refs/heads/${entry.branch}`);
      const keepBranch =
        ownTip !== null && !(await this.isAncestor(entry.repoRoot, ownTip, after));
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

  /** Clears away a merge of `commit` that stopped half-way, and no merge of the owner's own. */
  private async abandonMerge(repoRoot: string, commit: string): Promise<void> {
    if ((await this.commitOf(repoRoot, "MERGE_HEAD")) !== commit) return;
    await this.gitExec(["merge", "--abort"], { cwd: repoRoot }).catch(() => undefined);
  }

  /**
   * Makes `commit`, which holds what was shown of the copy, the copy's own last commit; its files
   * stay as they are. Once the base branch has that commit, by a merge here or by hand, the next
   * look shows only what is new. A branch that is not the copy's own may be the owner's: the
   * copy then leaves it rather than move it.
   */
  private async recordInCopy(
    entry: MissionWorktreeInfo,
    preview: WorktreeDiffPreview,
    commit: string,
  ): Promise<void> {
    const cwd = entry.worktreePath;
    if (commit === preview.worktreeHead) return;
    if ((await this.commitOf(cwd, "HEAD")) !== preview.worktreeHead) return;
    try {
      if (!preview.onOwnBranch) {
        await this.gitExec(["update-ref", "--no-deref", "HEAD", commit], { cwd });
      }
      await this.gitExec(["reset", "--quiet", "--mixed", commit], { cwd });
    } catch {
      // The copy then goes on showing these changes as not merged, which loses nothing.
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

  async stopLeftoverWorker(missionId: string): Promise<void> {
    const entry = this.worktrees.get(missionId);
    if (entry) await this.workers.stopLeftover(entry.worktreePath);
  }

  /**
   * Removes an isolated worktree (`git worktree remove --force` + fallback `rm` + `git worktree prune`)
   * and deletes its temporary `astra/mission-<id>` branch (`git branch -D`), whatever they hold.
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

    let deletedBranch = false;

    try {
      // Forced twice, or git keeps a copy its worker locked.
      await this.gitExec(["worktree", "remove", "--force", "--force", entry.worktreePath], {
        cwd: entry.repoRoot,
      });
    } catch {
      // Directory may already be missing or partially created; clean forcefully below.
    }

    await rm(entry.worktreePath, { recursive: true, force: true }).catch(() => undefined);
    if (existsSync(entry.worktreePath)) {
      return {
        ok: false,
        missionId,
        removedWorktree: false,
        deletedBranch: false,
        reason: `The copy in ${entry.worktreePath} could not be removed. A program may still be using it; close it and try again.`,
      };
    }
    await this.gitExec(["worktree", "prune"], { cwd: entry.repoRoot }).catch(() => undefined);
    this.lastLooks.delete(missionId);
    for (const suffix of [KEPT_INDEX_SUFFIX, WORKER_NOTE_SUFFIX]) {
      await rm(`${entry.worktreePath}${suffix}`, { force: true }).catch(() => undefined);
    }

    if (options.keepBranch !== true) {
      try {
        await this.gitExec(["branch", "-D", entry.branch], { cwd: entry.repoRoot });
        deletedBranch = true;
      } catch {
        // Branch may already have been deleted.
      }
    }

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

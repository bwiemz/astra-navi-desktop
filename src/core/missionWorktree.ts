import { execFile } from "node:child_process";
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { constants as fsConstants, existsSync } from "node:fs";
import { lstat, mkdir, readdir, realpath, rm } from "node:fs/promises";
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
 * 4. Guarantees clean `git worktree remove --force` + branch cleanup on abort, `handsOff`,
 *    disposal, or post-merge teardown.
 */

const MISSION_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,47}$/;
const SAFE_GIT_REF_RE = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,127}$/;
const CROSS_PLATFORM_UNC_RE = /^(?:\\\\|\/\/)[^/\\]|^\/\/[?.]\/|^\/\?\?\//;
const DEFAULT_APPROVAL_TTL_MS = 5 * 60_000;
const MAX_APPROVAL_TTL_MS = 10 * 60_000;
const MAX_DIFF_PREVIEW_BYTES = 64 * 1024;
const MAX_UNTRACKED_FILE_PREVIEW_BYTES = 16 * 1024;
const GIT_TIMEOUT_MS = 30_000;

const SAFE_GIT_PREFIX_ARGS: readonly string[] = [
  "-c",
  "core.fsmonitor=false",
  "-c",
  "core.hooksPath=/dev/null",
  "-c",
  "protocol.ext.allow=never",
];

export type GitExecRunner = (
  args: readonly string[],
  options: { cwd: string; timeoutMs?: number },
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
  committedCount: number;
  hasChanges: boolean;
  changedFiles: string[];
  untrackedFiles: string[];
  stat: string;
  unifiedDiff: string;
  truncated: boolean;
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
  /** Auto-commit uncommitted worktree edits onto the mission branch before merging (default true). */
  autoCommitWorktreeChanges?: boolean;
  /** Automatically remove worktree + temporary branch after successful merge (default true). */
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
  options: { cwd: string; timeoutMs?: number },
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolvePromise, rejectPromise) => {
    execFile(
      "git",
      [...SAFE_GIT_PREFIX_ARGS, ...args],
      {
        cwd: options.cwd,
        env: withGitSafetySettings(process.env),
        timeout: options.timeoutMs ?? GIT_TIMEOUT_MS,
        maxBuffer: 8 * 1024 * 1024,
        encoding: "utf8",
        windowsHide: true,
      },
      (error, stdout, stderr) => {
        if (error) {
          const detail = (stderr || error.message || "git command failed").trim().slice(0, 400);
          rejectPromise(new Error(`git ${args[0] ?? ""} failed: ${detail}`));
          return;
        }
        resolvePromise({ stdout, stderr });
      },
    );
  });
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
  private readonly consumedTokens = new Map<string, number>();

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
    if (existing && existing.state === "active") {
      throw new Error(`An active isolated worktree already exists for mission "${missionId}".`);
    }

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

    const discovered: MissionWorktreeInfo[] = [];
    for (const dirent of entries) {
      if (!dirent.isDirectory() || dirent.isSymbolicLink()) continue;
      const candidateRaw = join(baseReal, dirent.name);
      const candidateStat = await lstat(candidateRaw).catch(() => null);
      if (!candidateStat || candidateStat.isSymbolicLink() || !candidateStat.isDirectory()) {
        continue;
      }
      const worktreePath = await realpath(candidateRaw).catch(() => resolve(candidateRaw));
      if (trackedPaths.has(worktreePath)) continue;
      if (!existsSync(join(worktreePath, ".git"))) continue;

      let commonDirRaw: string;
      try {
        commonDirRaw = (
          await this.gitExec(["rev-parse", "--git-common-dir"], { cwd: worktreePath })
        ).stdout.trim();
      } catch {
        continue;
      }
      if (!commonDirRaw) continue;
      const commonDirAbs = resolve(worktreePath, commonDirRaw);
      let repoRootCandidate =
        basename(commonDirAbs) === ".git" ? dirname(commonDirAbs) : "";
      if (!repoRootCandidate) {
        const wtList = await this.gitExec(["worktree", "list", "--porcelain"], {
          cwd: worktreePath,
        })
          .then((r) => r.stdout)
          .catch(() => "");
        const firstLine = wtList.split(/\r?\n/).find((line) => line.startsWith("worktree "));
        if (firstLine) {
          repoRootCandidate = firstLine.slice("worktree ".length).trim();
        }
      }
      if (!repoRootCandidate || !existsSync(repoRootCandidate)) continue;
      let repoRoot: string;
      try {
        repoRoot = await this.validateRepoPath(repoRootCandidate);
      } catch {
        continue;
      }

      const branchRaw = await this.gitExec(["symbolic-ref", "--quiet", "--short", "HEAD"], {
        cwd: worktreePath,
      })
        .then((res) => res.stdout.trim())
        .catch(() => "");
      let branch: string;
      let missionId: string;
      if (branchRaw.startsWith("astra/mission-")) {
        const extracted = branchRaw.slice("astra/mission-".length);
        try {
          missionId = validateMissionWorktreeId(extracted);
          branch = validateGitRefName(branchRaw);
        } catch {
          continue;
        }
      } else {
        const dirMatch = dirent.name.match(/^(.+)-[0-9a-f]{8}$/i);
        if (!dirMatch?.[1]) continue;
        try {
          missionId = validateMissionWorktreeId(dirMatch[1]);
          branch = validateGitRefName(`astra/mission-${missionId}`);
        } catch {
          continue;
        }
        if (!(await this.isLocalBranch(repoRoot, branch))) continue;
      }
      if (this.worktrees.has(missionId)) continue;

      const baseBranch = await this.gitExec(["symbolic-ref", "--quiet", "--short", "HEAD"], {
        cwd: repoRoot,
      })
        .then((res) => res.stdout.trim())
        .catch(() => "HEAD");
      let baseCommit = await this.gitExec(
        baseBranch && baseBranch !== "HEAD"
          ? ["merge-base", baseBranch, branch]
          : ["rev-parse", "HEAD"],
        { cwd: repoRoot },
      )
        .then((res) => res.stdout.trim())
        .catch(() => "");
      if (!/^[0-9a-f]{40}$/i.test(baseCommit)) {
        baseCommit = await this.gitExec(["rev-parse", "HEAD"], { cwd: repoRoot })
          .then((res) => res.stdout.trim())
          .catch(() => "");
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
        baseBranch: baseBranch || "HEAD",
        baseCommit,
        createdAt: Number.isFinite(createdMs)
          ? new Date(createdMs).toISOString()
          : this.now().toISOString(),
        state: "active",
      };
      this.worktrees.set(missionId, info);
      trackedPaths.add(worktreePath);
      discovered.push({ ...info });
    }
    return discovered;
  }

  /** Re-registers a persisted active worktree after daemon/app restart if its folder still exists, resolving `baseCommit` from git if redacted. */
  async restoreWorktree(info: Omit<MissionWorktreeInfo, "baseCommit"> & { baseCommit?: string }): Promise<boolean> {
    if (info.state !== "active") return false;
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
    this.worktrees.set(info.missionId, {
      ...info,
      baseCommit: resolvedBaseCommit,
    });
    return true;
  }

  /**
   * Inspects all changes in a mission's isolated worktree (both committed and uncommitted/untracked)
   * relative to `baseCommit`, producing stat, unified diff preview, and a canonical `diffDigest`.
   */
  async inspectWorktreeDiff(missionId: string): Promise<WorktreeDiffPreview> {
    const entry = this.worktrees.get(missionId);
    if (!entry || entry.state !== "active") {
      throw new Error(`No active isolated worktree found for mission "${missionId}".`);
    }

    const [headRes, countRes, statusRes, statRes, diffRes] = await Promise.all([
      this.gitExec(["rev-parse", "HEAD"], { cwd: entry.worktreePath }),
      this.gitExec(["rev-list", "--count", `${entry.baseCommit}..HEAD`], {
        cwd: entry.worktreePath,
      }),
      this.gitExec(["status", "--porcelain=v1", "-uall"], { cwd: entry.worktreePath }),
      this.gitExec(["diff", "--no-ext-diff", "--stat", entry.baseCommit], {
        cwd: entry.worktreePath,
      }),
      this.gitExec(["diff", "--no-ext-diff", entry.baseCommit], { cwd: entry.worktreePath }),
    ]);

    const worktreeHead = headRes.stdout.trim();
    const committedCount = Math.max(0, Number.parseInt(countRes.stdout.trim(), 10) || 0);
    const statusLines = statusRes.stdout.split(/\r?\n/).filter((line) => line.length >= 3);

    const changedSet = new Set<string>();
    const untrackedFiles: string[] = [];

    // Include files modified in committed changes since baseCommit
    const nameOnlyRes = await this.gitExec(["diff", "--no-ext-diff", "--name-only", entry.baseCommit], {
      cwd: entry.worktreePath,
    });
    for (const rel of nameOnlyRes.stdout.split(/\r?\n/)) {
      const clean = rel.trim();
      if (clean) changedSet.add(clean);
    }

    for (const line of statusLines) {
      const code = line.slice(0, 2);
      const rawFile = line.slice(3).trim();
      const targetFile = rawFile.includes(" -> ") ? (rawFile.split(" -> ").at(-1) ?? rawFile) : rawFile;
      if (!targetFile) continue;
      changedSet.add(targetFile);
      if (code === "??") {
        untrackedFiles.push(targetFile);
      }
    }

    const untrackedPreviews: string[] = [];
    const untrackedDigests: string[] = [];
    for (const rel of untrackedFiles.sort()) {
      const fullPath = resolve(entry.worktreePath, rel);
      if (!isInside(fullPath, entry.worktreePath)) continue;
      let previewBody = "(unreadable or non-regular file)";
      let contentHash = "unreadable";
      try {
        const handle = await openNoFollow(fullPath, fsConstants.O_RDONLY);
        try {
          const st = await handle.stat();
          if (st.isFile()) {
            const bytes = await handle.readFile();
            contentHash = createHash("sha256").update(bytes).digest("hex");
            if (bytes.includes(0)) {
              previewBody = `(binary file, ${bytes.length} bytes)`;
            } else {
              const text = bytes
                .subarray(0, MAX_UNTRACKED_FILE_PREVIEW_BYTES)
                .toString("utf8");
              previewBody = text
                .split(/\r?\n/)
                .map((l) => `+${l}`)
                .join("\n");
            }
          }
        } finally {
          await handle.close().catch(() => undefined);
        }
      } catch {
        // leave fallback preview
      }
      untrackedDigests.push(`${rel}:${contentHash}`);
      untrackedPreviews.push(`--- /dev/null\n+++ b/${rel}\n${previewBody}`);
    }

    const statParts = [
      statRes.stdout.trim(),
      untrackedFiles.length > 0
        ? `Untracked files (${untrackedFiles.length}): ${untrackedFiles.join(", ")}`
        : "",
    ].filter(Boolean);
    const stat = statParts.join("\n");

    const combinedDiff = [diffRes.stdout.trimEnd(), ...untrackedPreviews]
      .filter((chunk) => chunk.length > 0)
      .join("\n");
    const truncated = Buffer.byteLength(combinedDiff, "utf8") > MAX_DIFF_PREVIEW_BYTES;
    const unifiedDiff = truncated
      ? Buffer.from(combinedDiff, "utf8").subarray(0, MAX_DIFF_PREVIEW_BYTES).toString("utf8")
      : combinedDiff;

    const changedFiles = [...changedSet].sort();
    const hasChanges = changedFiles.length > 0 || committedCount > 0;
    const diffDigest = createHash("sha256")
      .update(
        canonicalJsonBytes({
          missionId: entry.missionId,
          branch: entry.branch,
          baseCommit: entry.baseCommit,
          worktreeHead,
          changedFiles,
          trackedDiffSha256: createHash("sha256").update(diffRes.stdout, "utf8").digest("hex"),
          untrackedDigests,
        }),
      )
      .digest("hex");

    return {
      missionId: entry.missionId,
      repoRoot: entry.repoRoot,
      worktreePath: entry.worktreePath,
      branch: entry.branch,
      baseBranch: entry.baseBranch,
      baseCommit: entry.baseCommit,
      worktreeHead,
      committedCount,
      hasChanges,
      changedFiles,
      untrackedFiles: untrackedFiles.sort(),
      stat,
      unifiedDiff,
      truncated,
      diffDigest,
    };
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

    // Re-inspect live worktree diff to block TOCTOU modifications after approval was minted.
    const liveDiff = await this.inspectWorktreeDiff(missionId);
    if (liveDiff.diffDigest !== token.diffDigest) {
      return {
        ok: false,
        merged: false,
        missionId,
        branch: entry.branch,
        baseBranch: entry.baseBranch,
        blockedBy: "diff_changed",
        reason: "Worktree contents changed after pcOnly approval was issued; inspect diff and approve again.",
      };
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
      // Stage and commit uncommitted/untracked changes inside the isolated worktree first.
      if (request.autoCommitWorktreeChanges !== false) {
        const wtStatus = await this.gitExec(["status", "--porcelain=v1"], {
          cwd: entry.worktreePath,
        });
        if (wtStatus.stdout.trim().length > 0) {
          await this.gitExec(["add", "-A"], { cwd: entry.worktreePath });
          const rawMsg = (request.commitMessage ?? `astra: merge mission ${entry.missionId}`).trim();
          const safeMsg = rawMsg.replace(/[\r\n\0]+/g, " ").slice(0, 200) || `astra: mission ${entry.missionId}`;
          await this.gitExec(
            [
              "-c",
              "user.name=Astra Mission",
              "-c",
              "user.email=astra-mission@local",
              "commit",
              "--no-verify",
              "-m",
              safeMsg,
            ],
            { cwd: entry.worktreePath },
          );
        }
      }

      // Merge mission branch into the base repository.
      try {
        await this.gitExec(
          [
            "-c",
            "user.name=Astra Mission",
            "-c",
            "user.email=astra-mission@local",
            "merge",
            "--no-edit",
            entry.branch,
          ],
          { cwd: entry.repoRoot },
        );
      } catch (mergeErr) {
        await this.gitExec(["merge", "--abort"], { cwd: entry.repoRoot }).catch(() => undefined);
        return {
          ok: false,
          merged: false,
          missionId,
          branch: entry.branch,
          baseBranch: entry.baseBranch,
          blockedBy: "merge_conflict",
          reason: mergeErr instanceof Error ? mergeErr.message : "Git merge failed or conflicted.",
        };
      }

      const mergeCommit = (
        await this.gitExec(["rev-parse", "HEAD"], { cwd: entry.repoRoot })
      ).stdout.trim();
      entry.state = "merged";

      let cleanedUp = false;
      if (request.cleanupAfterMerge !== false) {
        const cleanup = await this.cleanupWorktree(missionId, { reason: "post-merge" });
        cleanedUp = cleanup.ok;
      }

      return {
        ok: true,
        merged: true,
        missionId,
        branch: entry.branch,
        baseBranch: entry.baseBranch,
        mergeCommit,
        cleanedUp,
      };
    } catch (error) {
      return {
        ok: false,
        merged: false,
        missionId,
        branch: entry.branch,
        baseBranch: entry.baseBranch,
        blockedBy: "git_error",
        reason: error instanceof Error ? error.message : String(error),
      };
    }
  }

  /**
   * Removes an isolated worktree (`git worktree remove --force` + fallback `rm` + `git worktree prune`)
   * and deletes its temporary `astra/mission-<id>` branch (`git branch -D`). Idempotent.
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
      await this.gitExec(["worktree", "remove", "--force", entry.worktreePath], {
        cwd: entry.repoRoot,
      });
    } catch {
      // Directory may already be missing or partially created; clean forcefully below.
    }

    await rm(entry.worktreePath, { recursive: true, force: true }).catch(() => undefined);
    const removedWorktree = true;
    await this.gitExec(["worktree", "prune"], { cwd: entry.repoRoot }).catch(() => undefined);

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
      removedWorktree,
      deletedBranch,
      ...(options.reason ? { reason: options.reason } : {}),
    };
  }

  /** Cleans up ALL active mission worktrees (called on `handsOff` or manager disposal). */
  async cleanupAllWorktrees(reason = "dispose"): Promise<WorktreeCleanupResult[]> {
    const ids = [...this.worktrees.keys()];
    const results: WorktreeCleanupResult[] = [];
    for (const id of ids) {
      results.push(await this.cleanupWorktree(id, { reason }));
    }
    return results;
  }
}

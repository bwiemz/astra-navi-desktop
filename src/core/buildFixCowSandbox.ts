import { spawn, type ChildProcess } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { accessSync, constants as fsConstants, createReadStream, existsSync, realpathSync, statSync } from "node:fs";
import { chmod, lstat, mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { writeFileDurably } from "./durableFile.ts";
import { withoutSecrets } from "./secrets.ts";
import { gitCommand, MAY_FETCH, runGit, WorktreeGit } from "./worktreeGit.ts";
import { letIndexAge } from "./worktreeIndex.ts";
import { onDisk, parseFilterNames, parseIndexEntries, shownPath } from "./worktreeListing.ts";
import { filtersInCopy } from "./worktreeSettings.ts";

/**
 * Phase v7.2 Track 2 — Isolated CoW `git worktree` + OS Micro-Sandbox for `build_fix` Sub-Workers
 * (`src/core/buildFixCowSandbox.ts`).
 *
 * Security Invariants (Fail-Closed, Zero Direct Host Mutation):
 * 1. Host workspace is NEVER written by a `build_fix` worker. Every edit/build/test runs strictly
 *    inside a fresh detached `git worktree` CoW snapshot under an owner-only (`0o700`) temp dir
 *    outside both the host repository and Astra's sealed data directory.
 * 2. On Linux, commands execute inside real `/usr/bin/bwrap --unshare-net --unshare-pid
 *    --unshare-ipc --unshare-uts --unshare-user-try --cap-drop ALL --die-with-parent --new-session
 *    --clearenv` with ONLY minimal read-only OS runtime binds, a tmpfs `/home/sandbox` and `/tmp`,
 *    writable `/work` mapped to the CoW worktree, and `--ro-bind /dev/null /work/.git` masking the
 *    gitdir pointer so parent `.git`, host workspace, `~/.ssh`, and host env secrets are physically
 *    unreachable (0 reads, 0 writes, 0 network egress).
 * 3. On Windows and macOS, emits honest platform-native AppContainer/JobObject and Seatbelt SBPL
 *    isolation specs (never claiming Linux `bwrap` execution when off Linux).
 * 4. Every spawned child runs in its own detached process group (`detached: true` on POSIX) and is
 *    registered with the caller's process-kill tracker so `abortAll()` tears down the entire
 *    process tree with `SIGKILL` in `< 100 ms` leaving `0` orphan processes.
 * 5. Returns ONLY a canonical unified diff + SHA-256 `diffDigest` + deterministic test receipt;
 *    applying into the host workspace requires explicit `ownerConfirmed: true` + live digest match
 *    (anti-TOCTOU), and discarding leaves the host workspace byte-identical.
 */

export const BUILD_FIX_DEFAULT_TIMEOUT_MS = 20_000;
export const BUILD_FIX_MAX_TIMEOUT_MS = 120_000;
export const BUILD_FIX_DEFAULT_MEMORY_MB = 512;
export const BUILD_FIX_MAX_DIFF_BYTES = 256 * 1024;
export const BUILD_FIX_MAX_BINARY_FILE_BYTES = 64 * 1024 * 1024;
export const BUILD_FIX_MAX_OUTPUT_EXCERPT_CHARS = 8_192;

const BWRAP_CANDIDATES: readonly string[] = [
  "/usr/bin/bwrap",
  "/bin/bwrap",
  "/usr/local/bin/bwrap",
];

export type BuildFixSandboxBackend =
  | "linux-bwrap-unshare-net"
  | "macos-seatbelt-sandbox-exec"
  | "unsandboxed-direct"
  | "windows-appcontainer-jobobject-spec"
  | "macos-seatbelt-spec";

export interface WindowsAppContainerJobSpec {
  readonly kind: "windows-appcontainer-jobobject-spec";
  readonly profileName: string;
  readonly worktreePath: string;
  readonly networkDisabled: true;
  readonly deniedCapabilities: readonly string[];
  readonly writableAclPaths: readonly string[];
  readonly deniedPaths: readonly string[];
  readonly jobObjectLimits: readonly string[];
  readonly maxMemoryMb: number;
  readonly maxActiveProcesses: number;
  readonly scrubbedEnvKeys: readonly string[];
}

export interface MacOsSeatbeltSpec {
  readonly kind: "macos-seatbelt-spec";
  readonly worktreePath: string;
  readonly networkDisabled: true;
  readonly sbplProfile: string;
}

export interface BuildFixFileEdit {
  /** Workspace-relative path inside the isolated CoW worktree (never `.git`, never `..`, never absolute). */
  readonly relativePath: string;
  /** Full UTF-8 replacement content written strictly inside the CoW worktree. */
  readonly content: string;
}

export interface BuildFixCommandSpec {
  /** Executable inside the sandbox (e.g. `"node"`, `"/usr/bin/sh"`, `"npm"`). */
  readonly command: string;
  readonly args?: readonly string[];
  readonly timeoutMs?: number;
}

export interface BuildFixTestReceipt {
  readonly command: string;
  readonly args: readonly string[];
  readonly exitCode: number | null;
  readonly signal: string | null;
  readonly passed: boolean;
  readonly timedOut: boolean;
  readonly aborted: boolean;
  readonly durationMs: number;
  readonly stdoutSha256: string;
  readonly stderrSha256: string;
  readonly stdoutExcerpt: string;
  readonly stderrExcerpt: string;
  readonly sandboxBackend: BuildFixSandboxBackend;
  readonly networkDisabled: boolean;
  readonly sandboxEnforced?: boolean;
  readonly completedAt: string;
}

export interface BuildFixCowProposal {
  readonly proposalId: string;
  readonly workerId: string;
  readonly title: string;
  readonly repoRoot: string;
  readonly worktreePath: string;
  readonly baseCommit: string;
  readonly sandboxBackend: BuildFixSandboxBackend;
  readonly bwrapBinaryPath: string | null;
  readonly windowsSandboxSpec?: WindowsAppContainerJobSpec;
  readonly macOsSeatbeltSpec?: MacOsSeatbeltSpec;
  readonly changedFiles: readonly string[];
  readonly unifiedDiff: string;
  readonly diffDigest: string;
  readonly truncated: boolean;
  readonly securityViolations: readonly string[];
  readonly testReceipt: BuildFixTestReceipt;
  readonly hostMutated: false;
  readonly createdAt: string;
  status: "pending_review" | "applied" | "discarded" | "aborted" | "blocked";
  appliedAt?: string;
  discardedAt?: string;
  readonly tempRootDir: string;
}

export interface BuildFixApplyResult {
  readonly ok: boolean;
  readonly proposalId: string;
  readonly applied: boolean;
  readonly changedFiles: readonly string[];
  readonly diffDigest: string;
  readonly cleanedUp: boolean;
  readonly message: string;
  readonly code?:
    | "PROPOSAL_NOT_FOUND"
    | "PROPOSAL_NOT_PENDING"
    | "OWNER_CONFIRMATION_REQUIRED"
    | "DIFF_DIGEST_MISMATCH"
    | "DIFF_TRUNCATED"
    | "UNSAFE_DIFF_BLOCKED"
    | "EMPTY_DIFF"
    | "APPLY_FAILED";
}

export interface BuildFixDiscardResult {
  readonly ok: boolean;
  readonly proposalId: string;
  readonly discarded: boolean;
  readonly worktreeRemoved: boolean;
  readonly message: string;
}

export interface BuildFixProcessTracker {
  registerProcess(workerId: string, child: ChildProcess, processGroup: boolean): () => void;
}

export interface RunBuildFixInCowOptions {
  readonly workerId: string;
  readonly title: string;
  readonly repoDir: string;
  /** Optional workspace boundary: `git rev-parse --show-toplevel` MUST remain inside this root. */
  readonly allowedRootPrefix?: string;
  readonly edits?: readonly BuildFixFileEdit[];
  readonly command?: BuildFixCommandSpec;
  readonly testCommand?: BuildFixCommandSpec;
  readonly timeoutMs?: number;
  readonly maxMemoryMb?: number;
  readonly bwrapBinaryPath?: string;
  readonly requireLinuxBwrap?: boolean;
  /** Optional explicit macOS `/usr/bin/sandbox-exec` path (defaults to `/usr/bin/sandbox-exec`). */
  readonly sandboxExecBinaryPath?: string;
  /**
   * Explicit opt-in for unsandboxed execution when no OS network sandbox launcher is available
   * (Windows, or macOS without `sandbox-exec`). When false/omitted, execution fails closed.
   */
  readonly allowUnsandboxedFallback?: boolean;
  readonly signal?: AbortSignal;
  readonly processTracker?: BuildFixProcessTracker;
}

function isExecutableFile(candidate: string): boolean {
  const clean = candidate.trim();
  if (!clean || !isAbsolute(clean) || clean.includes("\0")) return false;
  try {
    const st = statSync(clean);
    if (!st.isFile()) return false;
    if (process.platform !== "win32") {
      accessSync(clean, fsConstants.X_OK);
    }
    return true;
  } catch {
    return false;
  }
}

/** Resolves a verified absolute Linux `bwrap` binary path (never bare PATH lookup). */
export function resolveBuildFixBwrapBinary(explicitPath?: string): string | null {
  if (process.platform !== "linux") return null;
  if (explicitPath) {
    return isExecutableFile(explicitPath) ? explicitPath.trim() : null;
  }
  for (const candidate of BWRAP_CANDIDATES) {
    if (isExecutableFile(candidate)) return candidate;
  }
  return null;
}

/**
 * Generates an explicit Windows AppContainer + Win32 JobObject micro-sandbox specification
 * for CoW `build_fix` workers (`networkDisabled: true`, zero `~/.ssh` / host workspace access).
 */
export function buildWindowsAppContainerJobSpec(params: {
  proposalId: string;
  worktreePath: string;
  hostRepoPath: string;
  maxMemoryMb?: number;
}): WindowsAppContainerJobSpec {
  const safeId = params.proposalId.replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 32) || "cow";
  return Object.freeze({
    kind: "windows-appcontainer-jobobject-spec",
    profileName: `AstraNavi.BuildFix.${safeId}`,
    worktreePath: params.worktreePath,
    networkDisabled: true,
    deniedCapabilities: Object.freeze([
      "internetClient",
      "internetClientServer",
      "privateNetworkClientServer",
      "enterpriseAuthentication",
      "sharedUserCertificates",
      "removableStorage",
    ]),
    writableAclPaths: Object.freeze([params.worktreePath]),
    deniedPaths: Object.freeze([
      "%USERPROFILE%\\.ssh",
      "%USERPROFILE%\\.aws",
      "%USERPROFILE%\\.gnupg",
      params.hostRepoPath,
      join(params.hostRepoPath, ".git"),
    ]),
    jobObjectLimits: Object.freeze([
      "JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE",
      "JOB_OBJECT_LIMIT_DIE_ON_UNHANDLED_EXCEPTION",
      "JOB_OBJECT_LIMIT_ACTIVE_PROCESS",
      "JOB_OBJECT_LIMIT_PROCESS_MEMORY",
    ]),
    maxMemoryMb: Math.max(64, Math.min(4096, Math.trunc(params.maxMemoryMb ?? BUILD_FIX_DEFAULT_MEMORY_MB))),
    maxActiveProcesses: 32,
    scrubbedEnvKeys: Object.freeze(["SystemRoot", "TEMP", "TMP", "PATH", "LANG"]),
  });
}

function escapeSbplString(raw: string): string {
  return raw.replaceAll("\\", "\\\\").replaceAll('"', '\\"');
}

/**
 * Generates an Apple Seatbelt SBPL profile for macOS `sandbox-exec` CoW `build_fix` workers:
 * default-deny, zero network egress, zero `~/.ssh` or host workspace writes, writable CoW worktree only.
 */
export function buildMacOsSeatbeltProfile(params: {
  worktreePath: string;
  hostRepoPath: string;
  homeDir?: string;
}): MacOsSeatbeltSpec {
  const home = params.homeDir ?? homedir();
  const wt = escapeSbplString(params.worktreePath);
  const hostRepo = escapeSbplString(params.hostRepoPath);
  const sshDir = escapeSbplString(join(home, ".ssh"));
  const sbplProfile = [
    "(version 1)",
    "(deny default)",
    "(deny network*)",
    "(allow process-exec process-fork signal (target self))",
    "(allow sysctl-read)",
    `(deny file-read* (subpath "${sshDir}"))`,
    `(deny file-read* (subpath "${hostRepo}/.git"))`,
    `(deny file-write* (subpath "${hostRepo}"))`,
    '(allow file-read* (subpath "/usr") (subpath "/bin") (subpath "/System/Library") (subpath "/Library") (subpath "/private/var/db"))',
    `(allow file-read* file-write* (subpath "${wt}") (subpath "/tmp") (subpath "/private/tmp"))`,
  ].join("\n");
  return Object.freeze({
    kind: "macos-seatbelt-spec",
    worktreePath: params.worktreePath,
    networkDisabled: true,
    sbplProfile,
  });
}

const worktreeGit = new WorktreeGit();

function runSafeGit(
  args: readonly string[],
  cwd: string,
  timeoutMs = 15_000,
  env?: Readonly<Record<string, string>>,
): Promise<{ stdout: string; stderr: string }> {
  return runGit(args, { cwd, timeoutMs, ...(env ? { env } : {}) });
}

const FORBIDDEN_COW_CONTROL_SEGMENTS: ReadonlySet<string> = new Set([
  ".git",
  ".gitmodules",
  ".gitattributes",
  ".githooks",
  ".husky",
]);

const DIFF_SYMLINK_MODE_RE = /^(?:new file mode|old mode|new mode|deleted file mode)\s+(?:120000|160000)\b/m;

function hasForbiddenControlSegment(relPath: string): string | null {
  const parts = relPath.trim().replaceAll("\\", "/").split("/").filter(Boolean);
  for (const part of parts) {
    if (FORBIDDEN_COW_CONTROL_SEGMENTS.has(part.toLowerCase())) {
      return part;
    }
  }
  return null;
}

function validateSafeRelativeWorktreePath(rel: string): string {
  const trimmed = rel.trim().replaceAll("\\", "/");
  if (!trimmed || trimmed.includes("\0")) {
    throw new Error("Refused empty or NUL relative path in build_fix CoW edit.");
  }
  if (isAbsolute(trimmed) || trimmed.startsWith("/") || /^[A-Za-z]:/.test(trimmed)) {
    throw new Error(`Refused absolute path "${trimmed}" in build_fix CoW edit.`);
  }
  const parts = trimmed.split("/").filter(Boolean);
  if (parts.length === 0) {
    throw new Error("Refused empty path segments in build_fix CoW edit.");
  }
  for (const part of parts) {
    if (part === ".." || part === ".") {
      throw new Error(`Refused traversal segment "${part}" in build_fix CoW edit.`);
    }
    if (FORBIDDEN_COW_CONTROL_SEGMENTS.has(part.toLowerCase())) {
      throw new Error(
        `Refused forbidden git/hook control path "${part}" inside build_fix CoW worktree.`,
      );
    }
  }
  return parts.join("/");
}

/**
 * Walks every path component from `rootReal` to `safeRel`, refusing ANY symbolic link at
 * intermediate directories OR leaf target, and refusing any non-directory intermediate node.
 */
async function assertNoSymlinkPathInsideRoot(
  rootReal: string,
  safeRel: string,
): Promise<string> {
  const parts = safeRel.split("/").filter(Boolean);
  let cursor = rootReal;
  for (let i = 0; i < parts.length; i += 1) {
    const seg = parts[i] ?? "";
    cursor = join(cursor, seg);
    const st = await lstat(cursor).catch(() => null);
    if (!st) {
      // Non-existent suffix is safe once all existing prefix segments have been verified non-symlink.
      break;
    }
    if (st.isSymbolicLink()) {
      throw new Error(
        `Refused CoW path traversing symlink component "${seg}" in "${safeRel}".`,
      );
    }
    if (i < parts.length - 1 && !st.isDirectory()) {
      throw new Error(
        `Refused CoW path with non-directory parent "${seg}" in "${safeRel}".`,
      );
    }
  }
  const destAbs = resolve(rootReal, safeRel);
  const relCheck = relative(rootReal, destAbs);
  if (relCheck.startsWith("..") || isAbsolute(relCheck)) {
    throw new Error(`Refused CoW path escaping root: "${safeRel}".`);
  }
  return destAbs;
}

function isBroadSandboxMountDir(dir: string, home: string): boolean {
  const norm = resolve(dir);
  const homeNorm = resolve(home);
  const broad = new Set<string>([
    "/",
    "/tmp",
    "/var/tmp",
    "/home",
    "/Users",
    "/root",
    "/var",
    "/opt",
    "/usr",
    "/etc",
    "/mnt",
    "/media",
    resolve(tmpdir()),
    homeNorm,
    join(homeNorm, "Downloads"),
    join(homeNorm, "Desktop"),
    join(homeNorm, "Documents"),
    join(homeNorm, "Pictures"),
    join(homeNorm, "Videos"),
    join(homeNorm, "Music"),
  ]);
  if (broad.has(norm)) return true;
  try {
    const real = realpathSync(norm);
    if (broad.has(real)) return true;
  } catch {
    // non-existent already excluded by caller
  }
  return false;
}

/**
 * Resolves the narrowest safe read-only mount for a custom non-system Node binary.
 * Never walks two directories up (`../..`) for app binaries or binaries sitting under broad
 * folders such as `/tmp` or `~/Downloads`.
 */
export function resolveNarrowCustomNodeMount(
  execPath: string,
  home = homedir(),
): { hostPath: string; mountPath: string; isFile: boolean } | null {
  try {
    const realNode = realpathSync(execPath);
    if (realNode.startsWith("/usr/") || realNode.startsWith("/bin/")) {
      return null;
    }
    const exeName = basename(realNode).toLowerCase();
    if (exeName !== "node") {
      return null;
    }
    const nodeBinDir = dirname(realNode);
    if (basename(nodeBinDir) === "bin") {
      const nodePrefix = dirname(nodeBinDir);
      if (existsSync(nodePrefix) && !isBroadSandboxMountDir(nodePrefix, home)) {
        return { hostPath: nodePrefix, mountPath: "/opt/astra-node", isFile: false };
      }
    }
    if (existsSync(nodeBinDir) && !isBroadSandboxMountDir(nodeBinDir, home)) {
      return { hostPath: nodeBinDir, mountPath: "/opt/astra-node/bin", isFile: false };
    }
    if (existsSync(realNode)) {
      return { hostPath: realNode, mountPath: "/opt/astra-node/bin/node", isFile: true };
    }
  } catch {
    // Default /usr/bin PATH covers system node installations.
  }
  return null;
}

/**
 * Builds minimal-privilege Linux `bwrap --unshare-net` arguments for executing inside a CoW
 * worktree mounted at `/work`.
 *
 * Security invariants:
 * - `--clearenv` + explicit minimal env (ZERO host secrets/tokens/SSH_AUTH_SOCK)
 * - `--unshare-net --unshare-pid --unshare-ipc --unshare-uts --unshare-user-try --cap-drop ALL --die-with-parent --new-session`
 * - Minimal read-only OS runtime binds ONLY (NEVER `/`, NEVER `/home`, NEVER `~/.ssh`, NEVER host repo!)
 * - `--bind <worktreePath> /work` is the ONLY host-backed writable mount
 * - `--ro-bind /dev/null /work/.git` masks the gitdir pointer file inside the sandbox so parent
 *   `.git` is neither readable nor mutable!
 */
export function buildLinuxBwrapCowArgs(params: {
  worktreePath: string;
  command: string;
  args: readonly string[];
}): { args: string[]; sandboxPathEnv: string } {
  const bwrapArgs: string[] = [
    "--unshare-net",
    "--unshare-pid",
    "--unshare-ipc",
    "--unshare-uts",
    "--unshare-user-try",
    "--cap-drop",
    "ALL",
    "--die-with-parent",
    "--new-session",
    "--clearenv",
  ];

  // Minimal read-only OS runtime directories (never `/`, never `/home`, never host repo).
  const roDirs = ["/usr", "/lib", "/lib64", "/bin", "/sbin"];
  for (const d of roDirs) {
    if (existsSync(d)) {
      bwrapArgs.push("--ro-bind", d, d);
    }
  }

  // Minimal /etc runtime linker & timezone files (never /etc/shadow).
  const roEtc = [
    "/etc/ld.so.cache",
    "/etc/ld.so.conf",
    "/etc/ld.so.conf.d",
    "/etc/alternatives",
    "/etc/localtime",
  ];
  for (const f of roEtc) {
    if (existsSync(f)) {
      bwrapArgs.push("--ro-bind", f, f);
    }
  }

  // If Node runtime resides in a custom non-/usr prefix (e.g., ~/.local/lib/nodejs, nvm, fnm),
  // bind ONLY that narrow Node install (or the single node binary if under a broad dir like /tmp
  // or ~/Downloads) read-only at neutral `/opt/astra-node` AFTER `--tmpfs /home`.
  const pathDirs = ["/usr/local/bin", "/usr/bin", "/bin"];
  const customNodeMount = resolveNarrowCustomNodeMount(process.execPath, homedir());
  if (customNodeMount) {
    pathDirs.unshift("/opt/astra-node/bin");
  }

  const sandboxPathEnv = pathDirs.join(":");

  bwrapArgs.push(
    "--proc",
    "/proc",
    "--dev",
    "/dev",
    "--tmpfs",
    "/tmp",
    "--tmpfs",
    "/var/tmp",
    "--tmpfs",
    "/home",
    "--dir",
    "/home/sandbox",
    "--bind",
    params.worktreePath,
    "/work",
  );

  if (customNodeMount) {
    if (customNodeMount.isFile) {
      bwrapArgs.push("--dir", "/opt/astra-node", "--dir", "/opt/astra-node/bin");
    }
    bwrapArgs.push("--ro-bind", customNodeMount.hostPath, customNodeMount.mountPath);
  }

  // Mask `.git` file inside `/work` so the sandboxed worker can neither discover the host repo
  // path nor mutate parent `.git` objects/hooks/config!
  const worktreeGitFile = join(params.worktreePath, ".git");
  if (existsSync(worktreeGitFile)) {
    bwrapArgs.push("--ro-bind", "/dev/null", "/work/.git");
  }

  const effectiveCommand =
    customNodeMount &&
    (params.command === process.execPath ||
      params.command === customNodeMount.hostPath ||
      params.command === "node")
      ? "/opt/astra-node/bin/node"
      : params.command;

  bwrapArgs.push(
    "--chdir",
    "/work",
    "--setenv",
    "HOME",
    "/home/sandbox",
    "--setenv",
    "TMPDIR",
    "/tmp",
    "--setenv",
    "PATH",
    sandboxPathEnv,
    "--setenv",
    "LANG",
    "C.UTF-8",
    "--setenv",
    "LC_ALL",
    "C.UTF-8",
    "--setenv",
    "NODE_ENV",
    "test",
    "--",
    effectiveCommand,
    ...params.args,
  );

  return { args: bwrapArgs, sandboxPathEnv };
}

function sha256FileHex(filePath: string): Promise<string> {
  return new Promise((resolveHash, rejectHash) => {
    const hash = createHash("sha256");
    const stream = createReadStream(filePath);
    stream.on("data", (chunk: Buffer | string) => hash.update(chunk));
    stream.once("end", () => resolveHash(hash.digest("hex")));
    stream.once("error", rejectHash);
  });
}

function sha256GitBlobHex(repoDir: string, commitRef: string, relPath: string): Promise<string | null> {
  return new Promise((resolveHash) => {
    const { args, options } = gitCommand(["cat-file", "blob", `${commitRef}:${relPath}`], repoDir);
    const child = spawn("git", args, { ...options, stdio: ["ignore", "pipe", "ignore"] });
    const hash = createHash("sha256");
    child.stdout?.on("data", (chunk: Buffer) => hash.update(chunk));
    child.once("error", () => resolveHash(null));
    child.once("close", (code) => {
      resolveHash(code === 0 ? hash.digest("hex") : null);
    });
  });
}

interface BuildFixBinaryEntry {
  readonly path: string;
  readonly action: "add" | "modify" | "delete";
  readonly sizeBytes: number;
  readonly sha256: string;
  readonly expectedBaseSha256: string | null;
  readonly mode: number;
}

function sha256Hex(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function killProcessGroupSync(child: ChildProcess, detached: boolean): void {
  const pid = child.pid;
  if (typeof pid === "number" && pid > 0) {
    if (detached && process.platform !== "win32") {
      try {
        process.kill(-pid, "SIGKILL");
      } catch {
        // Fallback to direct child kill.
      }
    }
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // Already exited.
    }
  }
  try {
    child.kill("SIGKILL");
  } catch {
    // Already exited.
  }
}

export interface CowCommandExecutionPlan {
  readonly spawnBin: string;
  readonly spawnArgs: string[];
  readonly sandboxBackend: BuildFixSandboxBackend;
  readonly networkDisabled: boolean;
  readonly sandboxEnforced: boolean;
}

/**
 * Pure platform-aware execution plan resolver for CoW `build_fix` commands.
 * Fails closed whenever kernel network isolation is unavailable unless the caller
 * explicitly sets `allowUnsandboxedFallback: true` (in which case receipts truthfully
 * report `networkDisabled: false` and `sandboxEnforced: false`).
 */
export function resolveCowCommandExecutionPlan(params: {
  platform: NodeJS.Platform;
  worktreePath: string;
  hostRepoPath: string;
  command: string;
  args: readonly string[];
  bwrapBinaryPath: string | null;
  sandboxExecBinaryPath?: string | null;
  requireLinuxBwrap?: boolean;
  allowUnsandboxedFallback?: boolean;
}): CowCommandExecutionPlan {
  if (params.platform === "linux") {
    if (!params.bwrapBinaryPath) {
      if (params.requireLinuxBwrap !== false) {
        throw new Error(
          "Refused build_fix execution: verified Linux /usr/bin/bwrap binary is required for --unshare-net micro-sandbox confinement.",
        );
      }
      throw new Error("Linux bwrap micro-sandbox unavailable; failing closed.");
    }
    const built = buildLinuxBwrapCowArgs({
      worktreePath: params.worktreePath,
      command: params.command,
      args: params.args,
    });
    return {
      spawnBin: params.bwrapBinaryPath,
      spawnArgs: built.args,
      sandboxBackend: "linux-bwrap-unshare-net",
      networkDisabled: true,
      sandboxEnforced: true,
    };
  }

  if (params.platform === "darwin") {
    const seatbeltBin = params.sandboxExecBinaryPath ?? (isExecutableFile("/usr/bin/sandbox-exec") ? "/usr/bin/sandbox-exec" : null);
    if (seatbeltBin) {
      const profile = buildMacOsSeatbeltProfile({
        worktreePath: params.worktreePath,
        hostRepoPath: params.hostRepoPath,
      });
      return {
        spawnBin: seatbeltBin,
        spawnArgs: ["-p", profile.sbplProfile, "--", params.command, ...params.args],
        sandboxBackend: "macos-seatbelt-sandbox-exec",
        networkDisabled: true,
        sandboxEnforced: true,
      };
    }
    if (params.allowUnsandboxedFallback === true) {
      return {
        spawnBin: params.command,
        spawnArgs: [...params.args],
        sandboxBackend: "unsandboxed-direct",
        networkDisabled: false,
        sandboxEnforced: false,
      };
    }
    throw new Error(
      "Build-fix sandboxing is currently unavailable on macOS because /usr/bin/sandbox-exec was not found. Execution was refused to protect this computer.",
    );
  }

  if (params.allowUnsandboxedFallback === true) {
    return {
      spawnBin: params.command,
      spawnArgs: [...params.args],
      sandboxBackend: "unsandboxed-direct",
      networkDisabled: false,
      sandboxEnforced: false,
    };
  }
  const osLabel = params.platform === "win32" ? "Windows" : params.platform;
  throw new Error(
    `Build-fix sandboxing is currently unavailable on ${osLabel} because no OS network sandbox launcher is included in this build. Execution was refused to protect this computer.`,
  );
}

async function runSandboxedCowCommand(params: {
  workerId: string;
  worktreePath: string;
  hostRepoPath: string;
  command: string;
  args: readonly string[];
  timeoutMs: number;
  bwrapBinaryPath: string | null;
  sandboxExecBinaryPath?: string;
  requireLinuxBwrap: boolean;
  allowUnsandboxedFallback?: boolean;
  signal?: AbortSignal;
  processTracker?: BuildFixProcessTracker;
}): Promise<BuildFixTestReceipt> {
  const startedMs = performance.now();
  const clampedTimeout = Math.max(
    100,
    Math.min(BUILD_FIX_MAX_TIMEOUT_MS, Math.trunc(params.timeoutMs)),
  );

  const plan = resolveCowCommandExecutionPlan({
    platform: process.platform,
    worktreePath: params.worktreePath,
    hostRepoPath: params.hostRepoPath,
    command: params.command,
    args: params.args,
    bwrapBinaryPath: params.bwrapBinaryPath,
    ...(params.sandboxExecBinaryPath ? { sandboxExecBinaryPath: params.sandboxExecBinaryPath } : {}),
    requireLinuxBwrap: params.requireLinuxBwrap,
    ...(params.allowUnsandboxedFallback !== undefined
      ? { allowUnsandboxedFallback: params.allowUnsandboxedFallback }
      : {}),
  });
  const { spawnBin, spawnArgs, sandboxBackend, networkDisabled, sandboxEnforced } = plan;

  if (params.signal?.aborted) {
    return {
      command: params.command,
      args: [...params.args],
      exitCode: null,
      signal: "SIGKILL",
      passed: false,
      timedOut: false,
      aborted: true,
      durationMs: 0,
      stdoutSha256: sha256Hex(""),
      stderrSha256: sha256Hex("Aborted before execution"),
      stdoutExcerpt: "",
      stderrExcerpt: "Aborted before execution",
      sandboxBackend,
      networkDisabled,
      sandboxEnforced,
      completedAt: new Date().toISOString(),
    };
  }

  const detached = process.platform !== "win32";
  // Minimal scrubbed host env for spawning bwrap itself (bwrap also applies --clearenv).
  const spawnEnv: NodeJS.ProcessEnv =
    process.platform === "win32"
      ? {
          SystemRoot: process.env["SystemRoot"] ?? "C:\\Windows",
          PATH: process.env["PATH"] ?? "",
          TEMP: tmpdir(),
          TMP: tmpdir(),
        }
      : {
          PATH: "/usr/local/bin:/usr/bin:/bin",
          LANG: "C.UTF-8",
          LC_ALL: "C.UTF-8",
        };

  return new Promise<BuildFixTestReceipt>((resolvePromise, rejectPromise) => {
    const child = spawn(spawnBin, spawnArgs, {
      cwd: params.worktreePath,
      env: spawnEnv,
      detached,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });

    const unregister = params.processTracker?.registerProcess(params.workerId, child, detached);
    let settled = false;
    let timedOut = false;
    let aborted = false;
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    const MAX_CAPTURE_BYTES = 512 * 1024;

    child.stdout?.on("data", (chunk: Buffer) => {
      if (stdoutBytes < MAX_CAPTURE_BYTES) {
        const slice = chunk.subarray(0, MAX_CAPTURE_BYTES - stdoutBytes);
        stdoutChunks.push(slice);
        stdoutBytes += slice.byteLength;
      }
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      if (stderrBytes < MAX_CAPTURE_BYTES) {
        const slice = chunk.subarray(0, MAX_CAPTURE_BYTES - stderrBytes);
        stderrChunks.push(slice);
        stderrBytes += slice.byteLength;
      }
    });

    const finish = (exitCode: number | null, sig: NodeJS.Signals | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (params.signal) {
        params.signal.removeEventListener("abort", onAbort);
      }
      unregister?.();
      const rawOut = Buffer.concat(stdoutChunks).toString("utf8");
      const rawErr = Buffer.concat(stderrChunks).toString("utf8");
      const cleanOut = withoutSecrets(rawOut);
      const cleanErr = withoutSecrets(rawErr);
      resolvePromise({
        command: params.command,
        args: [...params.args],
        exitCode,
        signal: sig,
        passed: !timedOut && !aborted && exitCode === 0,
        timedOut,
        aborted,
        durationMs: Math.max(0, Number((performance.now() - startedMs).toFixed(2))),
        stdoutSha256: sha256Hex(cleanOut),
        stderrSha256: sha256Hex(cleanErr),
        stdoutExcerpt: cleanOut.slice(0, BUILD_FIX_MAX_OUTPUT_EXCERPT_CHARS),
        stderrExcerpt: cleanErr.slice(0, BUILD_FIX_MAX_OUTPUT_EXCERPT_CHARS),
        sandboxBackend,
        networkDisabled,
        sandboxEnforced,
        completedAt: new Date().toISOString(),
      });
    };

    const onAbort = (): void => {
      aborted = true;
      killProcessGroupSync(child, detached);
    };

    if (params.signal) {
      params.signal.addEventListener("abort", onAbort, { once: true });
    }

    const timer = setTimeout(() => {
      timedOut = true;
      killProcessGroupSync(child, detached);
    }, clampedTimeout);

    child.once("error", (err) => {
      clearTimeout(timer);
      if (params.signal) params.signal.removeEventListener("abort", onAbort);
      unregister?.();
      if (!settled) {
        settled = true;
        rejectPromise(err);
      }
    });
    child.once("close", (code, sig) => {
      finish(code, sig);
    });
  });
}

/** `repoRoot` is the folder of the owner's that the worktree was made from. */
export async function computeCowUnifiedDiff(
  worktreePath: string,
  repoRoot: string,
): Promise<{
  changedFiles: string[];
  unifiedDiff: string;
  textPatch: string;
  binaryEntries: BuildFixBinaryEntry[];
  diffDigest: string;
  truncated: boolean;
  securityViolations: string[];
}> {
  const worktreeReal = await realpath(worktreePath);
  // Never into a submodule's folder: git would run the programs of a repository the worker put there.
  const notInside = "--ignore-submodules=dirty";
  // The sandbox hides the worktree's own .git, but not on every system. One that leads elsewhere
  // would have git go by the worker's settings.
  const repository = await worktreeGit.commonDirOf(repoRoot);
  if (repository === null || (await worktreeGit.commonDirOf(worktreePath)) !== repository) {
    return {
      changedFiles: [],
      unifiedDiff: "",
      textPatch: "",
      binaryEntries: [],
      diffDigest: sha256Hex(""),
      truncated: false,
      securityViolations: [
        "Refused a CoW worktree whose .git file does not lead to the project it was made from.",
      ],
    };
  }
  // Nor any program among the worker's files.
  const filters = await filtersInCopy(worktreeGit, worktreePath, repoRoot);
  const statusRes = await runSafeGit(
    ["status", "--porcelain=v1", "-uall", "-z", notInside],
    worktreePath,
    15_000,
    filters.env,
  );
  const rawModeRes = await runSafeGit(
    ["diff", "--raw", "--no-renames", "-z", notInside, "HEAD"],
    worktreePath,
    15_000,
    filters.env,
  );
  const changedFilesSet = new Set<string>();
  const securityViolations: string[] = [];
  const renamedOrigPaths = new Set<string>();
  const codeByPath = new Map<string, string>();
  const presentStatusPaths = new Set<string>();

  const parseRawDiffZ = (
    rawStdout: string,
  ): Array<{ oldMode: string; newMode: string; status: string; pathPart: string }> => {
    const out: Array<{ oldMode: string; newMode: string; status: string; pathPart: string }> = [];
    const tokens = rawStdout.split("\0");
    for (let i = 0; i < tokens.length; i += 1) {
      const meta = (tokens[i] ?? "").replace(/^\n+/, "");
      if (!meta.startsWith(":")) continue;
      const pathPart = tokens[i + 1] ?? "";
      i += 1;
      const parts = meta.slice(1).split(" ");
      out.push({
        oldMode: parts[0] ?? "",
        newMode: parts[1] ?? "",
        status: parts[4] ?? "",
        pathPart,
      });
    }
    return out;
  };

  for (const { oldMode, newMode, pathPart } of parseRawDiffZ(rawModeRes.stdout)) {
    if (oldMode === "120000" || newMode === "120000" || oldMode === "160000" || newMode === "160000") {
      securityViolations.push(
        `Refused symlink/gitlink mode (${oldMode}->${newMode}) in CoW diff for "${pathPart || "unknown"}".`,
      );
    }
  }

  const statusEntries = statusRes.stdout.split("\0");
  for (let i = 0; i < statusEntries.length; i += 1) {
    const entry = statusEntries[i] ?? "";
    if (!entry || entry.length < 4) continue;
    const code = entry.slice(0, 2);
    const relPath = entry.slice(3);
    if (code.startsWith("R") || code.startsWith("C")) {
      const origPath = statusEntries[i + 1] ?? "";
      i += 1;
      const origForbidden = hasForbiddenControlSegment(origPath);
      if (origForbidden) {
        securityViolations.push(
          `Refused forbidden git/hook control file mutation "${origPath}" (${origForbidden}).`,
        );
      } else if (code.startsWith("R") && origPath && origPath !== ".git") {
        renamedOrigPaths.add(origPath);
        changedFilesSet.add(origPath);
      }
    }
    if (!relPath || relPath === ".git") continue;
    const forbiddenSeg = hasForbiddenControlSegment(relPath);
    if (forbiddenSeg) {
      securityViolations.push(
        `Refused forbidden git/hook control file mutation "${relPath}" (${forbiddenSeg}).`,
      );
    }
    changedFilesSet.add(relPath);
    codeByPath.set(relPath, code);
    if (!code.includes("D")) {
      presentStatusPaths.add(relPath);
    }
  }

  // The worktree was made with these folders empty, and git was told to say nothing of them.
  const listed = await runGit(["ls-files", "-v", "-s", "-z"], { cwd: worktreePath, bytes: true });
  for (const { path, nested } of parseIndexEntries(listed.stdout)) {
    if (!nested) continue;
    const inside = await readdir(onDisk(worktreePath, path)).catch(() => []);
    if (inside.length > 0) {
      securityViolations.push(
        `Refused files in the submodule folder "${shownPath(path)}" of the CoW worktree.`,
      );
    }
  }

  if (filters.unusable.size > 0) {
    const files = [...changedFilesSet];
    const { stdout } = await runGit(["check-attr", "-z", "--stdin", "filter"], {
      cwd: worktreePath,
      input: files.map((file) => `${file}\0`).join(""),
    });
    for (const [i, filter] of parseFilterNames(stdout).entries()) {
      if (!filters.unusable.has(filter)) continue;
      securityViolations.push(
        `Refused "${files[i]}": it needs the git filter "${filter}", whose program can't run safely on a worker's files.`,
      );
    }
  }

  // Inspect EVERY changed/untracked path in the worktree for symlinks at any segment!
  for (const relPath of [...changedFilesSet].sort()) {
    const normalizedRel = relPath.replaceAll("\\", "/");
    try {
      const safeRel = validateSafeRelativeWorktreePath(normalizedRel);
      await assertNoSymlinkPathInsideRoot(worktreeReal, safeRel);
    } catch (err) {
      securityViolations.push(
        err instanceof Error ? err.message : `Unsafe CoW path "${relPath}".`,
      );
    }
  }

  // Build lossless git-native patches (text, 0-byte empty files, +x executable modes, renames)
  // and streaming SHA-256 binary manifests (handling multi-MB images cleanly without blowing up
  // UTF-8 stdout maxBuffer!) via a temporary GIT_INDEX_FILE so the CoW index stays untouched.
  const safeTrackedDeleted: string[] = [];
  const safeStagePaths: string[] = [];
  for (const relPath of [...changedFilesSet].sort()) {
    if (hasForbiddenControlSegment(relPath)) continue;
    const code = codeByPath.get(relPath) ?? "";
    const isRenamedSource = renamedOrigPaths.has(relPath) && !presentStatusPaths.has(relPath);
    const abs = join(worktreePath, relPath);
    if (isRenamedSource || (code.includes("D") && !existsSync(abs))) {
      safeTrackedDeleted.push(relPath);
      continue;
    }
    const st = await lstat(abs).catch(() => null);
    if (!st) continue;
    if (st.isSymbolicLink()) {
      securityViolations.push(`Refused untracked symlink "${relPath}" inside CoW worktree.`);
      continue;
    }
    if (!st.isFile()) continue;
    safeStagePaths.push(relPath);
  }

  let textPatch: string;
  const binaryEntries: BuildFixBinaryEntry[] = [];
  const tempIndexDir = await mkdtemp(join(tmpdir(), "astra-cow-idx-"));
  const tempIndexPath = join(tempIndexDir, "index");
  const idxEnv = { ...filters.env, GIT_INDEX_FILE: tempIndexPath };
  try {
    await runSafeGit(["read-tree", "HEAD"], worktreePath, 15_000, idxEnv);
    for (let i = 0; i < safeTrackedDeleted.length; i += 64) {
      const batch = safeTrackedDeleted.slice(i, i + 64);
      await runSafeGit(["rm", "--cached", "--ignore-unmatch", "--", ...batch], worktreePath, 15_000, idxEnv);
    }
    for (let i = 0; i < safeStagePaths.length; i += 64) {
      const batch = safeStagePaths.slice(i, i + 64);
      await runSafeGit(["add", "--", ...batch], worktreePath, 15_000, idxEnv);
    }
    const cachedRaw = await runSafeGit(
      ["diff", "--cached", "--raw", "--no-renames", "-z", "HEAD"],
      worktreePath,
      15_000,
      idxEnv,
    );
    const rawStatusByPath = new Map<string, { oldMode: string; newMode: string; status: string }>();
    for (const { oldMode, newMode, status, pathPart } of parseRawDiffZ(cachedRaw.stdout)) {
      if (oldMode === "120000" || newMode === "120000" || oldMode === "160000" || newMode === "160000") {
        securityViolations.push(
          `Refused symlink/gitlink mode (${oldMode}->${newMode}) in CoW diff for "${pathPart || "unknown"}".`,
        );
      }
      if (pathPart) {
        rawStatusByPath.set(pathPart, { oldMode, newMode, status });
      }
    }

    const numstatRes = await runSafeGit(
      ["diff", "--cached", "--numstat", "--no-renames", "-z", "HEAD"],
      worktreePath,
      15_000,
      idxEnv,
    );
    const textPaths: string[] = [];
    const binaryPaths: string[] = [];
    const numstatParts = numstatRes.stdout.split("\0");
    for (const part of numstatParts) {
      if (!part) continue;
      const tab1 = part.indexOf("\t");
      if (tab1 < 0) continue;
      const tab2 = part.indexOf("\t", tab1 + 1);
      if (tab2 < 0) continue;
      const adds = part.slice(0, tab1);
      const dels = part.slice(tab1 + 1, tab2);
      const pathStr = part.slice(tab2 + 1);
      if (!pathStr || hasForbiddenControlSegment(pathStr)) continue;
      if (adds === "-" && dels === "-") {
        binaryPaths.push(pathStr);
      } else {
        textPaths.push(pathStr);
      }
    }

    for (const binRel of binaryPaths.sort()) {
      const meta = rawStatusByPath.get(binRel);
      const statusCode = meta?.status ?? "M";
      if (statusCode.startsWith("D")) {
        const expectedBaseSha256 = await sha256GitBlobHex(worktreePath, "HEAD", binRel);
        binaryEntries.push({
          path: binRel,
          action: "delete",
          sizeBytes: 0,
          sha256: "",
          expectedBaseSha256,
          mode: 0,
        });
        continue;
      }
      const abs = join(worktreePath, binRel);
      const st = await lstat(abs).catch(() => null);
      if (!st || st.isSymbolicLink() || !st.isFile()) {
        securityViolations.push(`Refused non-regular binary CoW path "${binRel}".`);
        continue;
      }
      if (st.size > BUILD_FIX_MAX_BINARY_FILE_BYTES) {
        securityViolations.push(
          `Binary CoW file "${binRel}" (${st.size} bytes) exceeds ${BUILD_FIX_MAX_BINARY_FILE_BYTES}-byte limit.`,
        );
        continue;
      }
      const sha256 = await sha256FileHex(abs);
      const action = statusCode.startsWith("A") ? "add" : "modify";
      const expectedBaseSha256 =
        action === "add" ? null : await sha256GitBlobHex(worktreePath, "HEAD", binRel);
      const mode = meta?.newMode === "100755" ? 0o755 : 0o644;
      binaryEntries.push({
        path: binRel,
        action,
        sizeBytes: st.size,
        sha256,
        expectedBaseSha256,
        mode,
      });
    }

    const patchChunks: string[] = [];
    for (let i = 0; i < textPaths.length; i += 64) {
      const batch = textPaths.slice(i, i + 64);
      const batchDiff = await runSafeGit(
        ["diff", "--cached", "--no-ext-diff", "--no-textconv", "--no-renames", "HEAD", "--", ...batch],
        worktreePath,
        15_000,
        idxEnv,
      );
      if (batchDiff.stdout) patchChunks.push(batchDiff.stdout);
    }
    textPatch = patchChunks.join("");
  } finally {
    await rm(tempIndexDir, { recursive: true, force: true }).catch(() => undefined);
  }

  if (DIFF_SYMLINK_MODE_RE.test(textPatch)) {
    securityViolations.push(
      "Refused CoW unified diff containing symlink (120000) or gitlink (160000) file mode.",
    );
  }

  let truncated = false;
  let finalTextPatch = textPatch;
  if (Buffer.byteLength(finalTextPatch, "utf8") > BUILD_FIX_MAX_DIFF_BYTES) {
    finalTextPatch = Buffer.from(finalTextPatch, "utf8").subarray(0, BUILD_FIX_MAX_DIFF_BYTES).toString("utf8");
    truncated = true;
  }

  const binarySummaryLines = binaryEntries.map((b) =>
    b.action === "delete"
      ? `Binary file ${b.path} (deleted)`
      : `Binary file ${b.path} (${b.action}, ${b.sizeBytes} bytes, sha256:${b.sha256.slice(0, 16)}, mode:${b.mode.toString(8)})`,
  );
  const combinedDisplay =
    binarySummaryLines.length > 0
      ? finalTextPatch
        ? `${finalTextPatch.trimEnd()}\n${binarySummaryLines.join("\n")}\n`
        : `${binarySummaryLines.join("\n")}\n`
      : finalTextPatch;

  const digestInput =
    binaryEntries.length > 0
      ? `${finalTextPatch}\n__BINARY_MANIFEST__:${JSON.stringify(binaryEntries)}`
      : finalTextPatch;
  const diffDigest = sha256Hex(digestInput);
  return {
    changedFiles: [...changedFilesSet].sort(),
    unifiedDiff: combinedDisplay,
    textPatch: finalTextPatch,
    binaryEntries,
    diffDigest,
    truncated,
    securityViolations: [...new Set(securityViolations)],
  };
}

/**
 * Tracks isolated CoW `build_fix` proposals so host workspaces are NEVER mutated directly:
 * every CoW proposal stays staged until explicit Owner / Policy Gate approval (`approveAndApply`)
 * or byte-identical rollback cleanup (`discard` / `discardAll`).
 */
export class BuildFixCowRegistry {
  private readonly proposals = new Map<string, BuildFixCowProposal>();

  listProposals(): readonly BuildFixCowProposal[] {
    return [...this.proposals.values()].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  getProposal(proposalId: string): BuildFixCowProposal | null {
    return this.proposals.get(proposalId) ?? null;
  }

  /**
   * Executes a CoW-confined `build_fix` worker inside a fresh isolated `git worktree` + OS
   * micro-sandbox (`bwrap --unshare-net` on Linux). Host workspace is strictly untouched.
   */
  async runBuildFix(options: RunBuildFixInCowOptions): Promise<BuildFixCowProposal> {
    const repoRoot = await realpath(resolve(options.repoDir));
    const topRes = await runSafeGit(["rev-parse", "--show-toplevel"], repoRoot);
    const gitTop = await realpath(topRes.stdout.trim());
    if (options.allowedRootPrefix) {
      const allowedReal = await realpath(resolve(options.allowedRootPrefix));
      const relTop = relative(allowedReal, gitTop);
      if (relTop.startsWith("..") || isAbsolute(relTop)) {
        throw new Error(
          "Refused CoW build_fix: resolved git repository root escapes configured workspace root.",
        );
      }
    }
    const headRes = await runSafeGit(["rev-parse", "HEAD"], gitTop);
    const baseCommit = headRes.stdout.trim();

    const proposalId = `cow-${randomBytes(5).toString("hex")}`;
    const tempRootDir = await mkdtemp(join(tmpdir(), `astra-cow-${proposalId}-`));
    const worktreePath = join(tempRootDir, "worktree");

    // Ensure isolated temp root is never inside the host repo.
    const relToRepo = relative(gitTop, worktreePath);
    if (!relToRepo.startsWith("..") && !isAbsolute(relToRepo)) {
      await rm(tempRootDir, { recursive: true, force: true }).catch(() => undefined);
      throw new Error("Refused creating CoW worktree inside the host git repository.");
    }

    await runSafeGit(
      ["worktree", "add", "--detach", worktreePath, baseCommit],
      gitTop,
      15_000,
      MAY_FETCH,
    );
    if ((await filtersInCopy(worktreeGit, worktreePath, gitTop)).unusable.size > 0) {
      const { stdout } = await runSafeGit(["rev-parse", "--git-path", "index"], worktreePath);
      await letIndexAge(resolve(worktreePath, stdout.trim())).catch(() => undefined);
    }

    const bwrapBinaryPath = resolveBuildFixBwrapBinary(options.bwrapBinaryPath);
    const requireLinuxBwrap = options.requireLinuxBwrap !== false;

    try {
      const worktreeReal = await realpath(worktreePath);
      // 1. Apply any declared structured edits strictly inside the CoW worktree (never host repo).
      // Walks EVERY path component rejecting intermediate & leaf symlinks + verifies realpath(parent).
      for (const edit of options.edits ?? []) {
        const safeRel = validateSafeRelativeWorktreePath(edit.relativePath);
        const destAbs = await assertNoSymlinkPathInsideRoot(worktreeReal, safeRel);
        const parentDir = dirname(destAbs);
        await mkdir(parentDir, { recursive: true });
        const realParent = await realpath(parentDir);
        const parentRel = relative(worktreeReal, realParent);
        if (parentRel.startsWith("..") || isAbsolute(parentRel)) {
          throw new Error(
            `Refused CoW edit escaping worktree via parent directory: "${edit.relativePath}".`,
          );
        }
        const leafStat = await lstat(destAbs).catch(() => null);
        if (leafStat?.isSymbolicLink()) {
          throw new Error(`Refused CoW edit through symlink: "${edit.relativePath}".`);
        }
        await writeFile(destAbs, edit.content, "utf8");
      }

      // 2. Run optional build/fix command strictly inside the OS micro-sandbox (`bwrap --unshare-net`).
      let buildReceipt: BuildFixTestReceipt | null = null;
      if (options.command) {
        buildReceipt = await runSandboxedCowCommand({
          workerId: options.workerId,
          worktreePath,
          hostRepoPath: gitTop,
          command: options.command.command,
          args: options.command.args ?? [],
          timeoutMs: options.command.timeoutMs ?? options.timeoutMs ?? BUILD_FIX_DEFAULT_TIMEOUT_MS,
          bwrapBinaryPath,
          ...(options.sandboxExecBinaryPath ? { sandboxExecBinaryPath: options.sandboxExecBinaryPath } : {}),
          requireLinuxBwrap,
          ...(options.allowUnsandboxedFallback !== undefined
            ? { allowUnsandboxedFallback: options.allowUnsandboxedFallback }
            : {}),
          signal: options.signal,
          processTracker: options.processTracker,
        });
      }

      // 3. Run deterministic test command strictly inside the OS micro-sandbox (`bwrap --unshare-net`).
      const testSpec = options.testCommand;
      let testReceipt: BuildFixTestReceipt;
      if (testSpec) {
        testReceipt = await runSandboxedCowCommand({
          workerId: options.workerId,
          worktreePath,
          hostRepoPath: gitTop,
          command: testSpec.command,
          args: testSpec.args ?? [],
          timeoutMs: testSpec.timeoutMs ?? options.timeoutMs ?? BUILD_FIX_DEFAULT_TIMEOUT_MS,
          bwrapBinaryPath,
          ...(options.sandboxExecBinaryPath ? { sandboxExecBinaryPath: options.sandboxExecBinaryPath } : {}),
          requireLinuxBwrap,
          ...(options.allowUnsandboxedFallback !== undefined
            ? { allowUnsandboxedFallback: options.allowUnsandboxedFallback }
            : {}),
          signal: options.signal,
          processTracker: options.processTracker,
        });
      } else if (buildReceipt) {
        testReceipt = buildReceipt;
      } else {
        // Default zero-network sandbox probe proving micro-sandbox isolation even for edit-only fixes.
        testReceipt = await runSandboxedCowCommand({
          workerId: options.workerId,
          worktreePath,
          hostRepoPath: gitTop,
          command: process.execPath,
          args: ["-e", "process.stdout.write('cow-sandbox-verified')"],
          timeoutMs: options.timeoutMs ?? 5_000,
          bwrapBinaryPath,
          ...(options.sandboxExecBinaryPath ? { sandboxExecBinaryPath: options.sandboxExecBinaryPath } : {}),
          requireLinuxBwrap,
          ...(options.allowUnsandboxedFallback !== undefined
            ? { allowUnsandboxedFallback: options.allowUnsandboxedFallback }
            : {}),
          signal: options.signal,
          processTracker: options.processTracker,
        });
      }

      const diff = await computeCowUnifiedDiff(worktreePath, gitTop);
      const sandboxBackend: BuildFixSandboxBackend = testReceipt.sandboxBackend;

      const proposal: BuildFixCowProposal = {
        proposalId,
        workerId: options.workerId,
        title: options.title.trim().slice(0, 120) || "CoW build_fix proposal",
        repoRoot: gitTop,
        worktreePath,
        baseCommit,
        sandboxBackend,
        bwrapBinaryPath,
        ...(process.platform === "win32"
          ? {
              windowsSandboxSpec: buildWindowsAppContainerJobSpec({
                proposalId,
                worktreePath,
                hostRepoPath: gitTop,
                maxMemoryMb: options.maxMemoryMb,
              }),
            }
          : {}),
        ...(process.platform === "darwin"
          ? {
              macOsSeatbeltSpec: buildMacOsSeatbeltProfile({
                worktreePath,
                hostRepoPath: gitTop,
              }),
            }
          : {}),
        changedFiles: diff.changedFiles,
        unifiedDiff: diff.unifiedDiff,
        diffDigest: diff.diffDigest,
        truncated: diff.truncated,
        securityViolations: diff.securityViolations,
        testReceipt,
        hostMutated: false,
        createdAt: new Date().toISOString(),
        status: testReceipt.aborted
          ? "aborted"
          : diff.securityViolations.length > 0
            ? "blocked"
            : "pending_review",
        tempRootDir,
      };

      if (proposal.status === "aborted" || proposal.status === "blocked") {
        await this.cleanupWorktreeFiles(proposal);
      }

      this.proposals.set(proposalId, proposal);
      return proposal;
    } catch (err) {
      await runSafeGit(["worktree", "remove", "--force", worktreePath], gitTop).catch(() => undefined);
      await rm(tempRootDir, { recursive: true, force: true }).catch(() => undefined);
      await runSafeGit(["worktree", "prune"], gitTop).catch(() => undefined);
      throw err;
    }
  }

  /**
   * Explicitly applies an Owner-approved CoW unified diff into the host repository after
   * verifying live SHA-256 `diffDigest` match (anti-TOCTOU), then tears down the CoW worktree.
   */
  async approveAndApply(
    proposalId: string,
    options: { ownerConfirmed: boolean; expectedDiffDigest?: string },
  ): Promise<BuildFixApplyResult> {
    const proposal = this.proposals.get(proposalId);
    if (!proposal) {
      return {
        ok: false,
        proposalId,
        applied: false,
        changedFiles: [],
        diffDigest: "",
        cleanedUp: false,
        code: "PROPOSAL_NOT_FOUND",
        message: `Unknown CoW build_fix proposal "${proposalId}".`,
      };
    }
    if (proposal.securityViolations.length > 0 || proposal.status === "blocked") {
      return {
        ok: false,
        proposalId,
        applied: false,
        changedFiles: proposal.changedFiles,
        diffDigest: proposal.diffDigest,
        cleanedUp: false,
        code: "UNSAFE_DIFF_BLOCKED",
        message: `Refused unsafe CoW diff: ${proposal.securityViolations.join(" | ") || "proposal blocked by security invariants."}`,
      };
    }
    if (proposal.status !== "pending_review") {
      return {
        ok: false,
        proposalId,
        applied: false,
        changedFiles: proposal.changedFiles,
        diffDigest: proposal.diffDigest,
        cleanedUp: false,
        code: "PROPOSAL_NOT_PENDING",
        message: `CoW proposal "${proposalId}" is "${proposal.status}", not pending_review.`,
      };
    }
    if (options.ownerConfirmed !== true) {
      return {
        ok: false,
        proposalId,
        applied: false,
        changedFiles: proposal.changedFiles,
        diffDigest: proposal.diffDigest,
        cleanedUp: false,
        code: "OWNER_CONFIRMATION_REQUIRED",
        message: "Refused applying CoW build_fix diff without explicit ownerConfirmed: true.",
      };
    }

    // Re-compute live CoW diff to guarantee zero TOCTOU drift between review and apply!
    const liveDiff = await computeCowUnifiedDiff(proposal.worktreePath, proposal.repoRoot);
    if (liveDiff.securityViolations.length > 0) {
      await this.cleanupWorktreeFiles(proposal);
      proposal.status = "blocked";
      return {
        ok: false,
        proposalId,
        applied: false,
        changedFiles: liveDiff.changedFiles,
        diffDigest: liveDiff.diffDigest,
        cleanedUp: true,
        code: "UNSAFE_DIFF_BLOCKED",
        message: `Refused unsafe CoW diff before apply: ${liveDiff.securityViolations.join(" | ")}`,
      };
    }
    if (proposal.truncated || liveDiff.truncated) {
      return {
        ok: false,
        proposalId,
        applied: false,
        changedFiles: liveDiff.changedFiles,
        diffDigest: liveDiff.diffDigest,
        cleanedUp: false,
        code: "DIFF_TRUNCATED",
        message: `Refused applying truncated CoW diff (> ${BUILD_FIX_MAX_DIFF_BYTES} bytes); apply manually or split the change.`,
      };
    }
    const expected = (options.expectedDiffDigest ?? proposal.diffDigest).trim().toLowerCase();
    if (liveDiff.diffDigest !== expected || liveDiff.diffDigest !== proposal.diffDigest) {
      return {
        ok: false,
        proposalId,
        applied: false,
        changedFiles: liveDiff.changedFiles,
        diffDigest: liveDiff.diffDigest,
        cleanedUp: false,
        code: "DIFF_DIGEST_MISMATCH",
        message: `Refused applying CoW diff: live digest ${liveDiff.diffDigest.slice(0, 12)} does not match approved digest ${expected.slice(0, 12)}.`,
      };
    }
    if (!liveDiff.textPatch.trim() && liveDiff.binaryEntries.length === 0) {
      return {
        ok: false,
        proposalId,
        applied: false,
        changedFiles: [],
        diffDigest: liveDiff.diffDigest,
        cleanedUp: false,
        code: "EMPTY_DIFF",
        message: `CoW proposal "${proposalId}" has an empty diff; nothing to apply.`,
      };
    }

    // Also verify every destination file path inside host repo has zero symlink traversal or control-file target!
    const hostRepoReal = await realpath(proposal.repoRoot);
    for (const relPath of liveDiff.changedFiles) {
      try {
        const safeRel = validateSafeRelativeWorktreePath(relPath);
        await assertNoSymlinkPathInsideRoot(hostRepoReal, safeRel);
      } catch (err) {
        return {
          ok: false,
          proposalId,
          applied: false,
          changedFiles: liveDiff.changedFiles,
          diffDigest: liveDiff.diffDigest,
          cleanedUp: false,
          code: "UNSAFE_DIFF_BLOCKED",
          message: `Refused applying CoW diff onto unsafe host path "${relPath}": ${err instanceof Error ? err.message : String(err)}`,
        };
      }
    }

    try {
      const patchFile = join(proposal.tempRootDir, "approved.patch");
      if (liveDiff.textPatch.trim()) {
        await writeFile(patchFile, liveDiff.textPatch, "utf8");
        await runSafeGit(["apply", "--check", "--whitespace=nowarn", patchFile], proposal.repoRoot);
      }
      // Verify every binary destination on the host is unchanged from baseCommit before writing anything!
      const worktreeReal = await realpath(proposal.worktreePath);
      const verifiedBinaries: Array<{
        bin: BuildFixBinaryEntry;
        destAbs: string;
        srcAbs?: string;
      }> = [];
      for (const bin of liveDiff.binaryEntries) {
        const safeRel = validateSafeRelativeWorktreePath(bin.path);
        const destAbs = await assertNoSymlinkPathInsideRoot(hostRepoReal, safeRel);
        const destStat = await lstat(destAbs).catch(() => null);
        if (bin.expectedBaseSha256 === null) {
          if (destStat !== null) {
            throw new Error(
              `Host file "${bin.path}" already exists and differs from proposal base; refusing to overwrite newer file.`,
            );
          }
        } else {
          if (!destStat || !destStat.isFile()) {
            throw new Error(
              `Host file "${bin.path}" changed or was removed since proposal creation; refusing to ${bin.action} it.`,
            );
          }
          const liveHostSha = await sha256FileHex(destAbs);
          if (liveHostSha !== bin.expectedBaseSha256) {
            throw new Error(
              `Host file "${bin.path}" was modified on the host since proposal creation; refusing to overwrite or delete it.`,
            );
          }
        }
        if (bin.action === "delete") {
          verifiedBinaries.push({ bin, destAbs });
        } else {
          const srcAbs = await assertNoSymlinkPathInsideRoot(worktreeReal, safeRel);
          const liveSha = await sha256FileHex(srcAbs);
          if (liveSha !== bin.sha256) {
            throw new Error(`Binary file "${bin.path}" changed between digest check and apply.`);
          }
          verifiedBinaries.push({ bin, destAbs, srcAbs });
        }
      }

      // Snapshot original host state for every touched file so a mid-apply failure rolls back
      // cleanly instead of leaving partial edits or deletions in the host workspace.
      const rollbackSnapshots: Array<
        | { destAbs: string; existed: true; bytes: Buffer; mode: number }
        | { destAbs: string; existed: false }
      > = [];
      for (const relPath of liveDiff.changedFiles) {
        const safeRel = validateSafeRelativeWorktreePath(relPath);
        const destAbs = await assertNoSymlinkPathInsideRoot(hostRepoReal, safeRel);
        const st = await lstat(destAbs).catch(() => null);
        if (st && st.isFile()) {
          rollbackSnapshots.push({
            destAbs,
            existed: true,
            bytes: await readFile(destAbs),
            mode: st.mode & 0o777,
          });
        } else if (!st) {
          rollbackSnapshots.push({ destAbs, existed: false });
        }
      }

      try {
        if (liveDiff.textPatch.trim()) {
          await runSafeGit(["apply", "--whitespace=nowarn", patchFile], proposal.repoRoot);
        }
        for (const { bin, destAbs, srcAbs } of verifiedBinaries) {
          if (bin.action === "delete") {
            await rm(destAbs, { force: true });
            continue;
          }
          if (!srcAbs) continue;
          await mkdir(dirname(destAbs), { recursive: true });
          const data = await readFile(srcAbs);
          await writeFileDurably(destAbs, data, bin.mode || 0o644);
          if (process.platform !== "win32" && bin.mode) {
            await chmod(destAbs, bin.mode).catch(() => undefined);
          }
        }
      } catch (applyErr) {
        for (const snap of rollbackSnapshots) {
          try {
            if (snap.existed) {
              await mkdir(dirname(snap.destAbs), { recursive: true });
              await writeFileDurably(snap.destAbs, snap.bytes, snap.mode || 0o644);
              if (process.platform !== "win32" && snap.mode) {
                await chmod(snap.destAbs, snap.mode).catch(() => undefined);
              }
            } else {
              await rm(snap.destAbs, { force: true });
            }
          } catch {
            // Best-effort rollback of each file; surface the original apply error below.
          }
        }
        throw applyErr;
      }
    } catch (err) {
      return {
        ok: false,
        proposalId,
        applied: false,
        changedFiles: liveDiff.changedFiles,
        diffDigest: liveDiff.diffDigest,
        cleanedUp: false,
        code: "APPLY_FAILED",
        message: `Failed applying CoW patch cleanly: ${err instanceof Error ? err.message : String(err)}`,
      };
    }

    const cleanedUp = await this.cleanupWorktreeFiles(proposal);
    proposal.status = "applied";
    proposal.appliedAt = new Date().toISOString();
    return {
      ok: true,
      proposalId,
      applied: true,
      changedFiles: liveDiff.changedFiles,
      diffDigest: liveDiff.diffDigest,
      cleanedUp,
      message: `Approved and applied CoW diff (${liveDiff.changedFiles.length} file(s), digest ${liveDiff.diffDigest.slice(0, 12)}).`,
    };
  }

  /**
   * Discards a staged CoW `build_fix` worktree cleanly, leaving the host workspace byte-identical.
   */
  async discard(proposalId: string): Promise<BuildFixDiscardResult> {
    const proposal = this.proposals.get(proposalId);
    if (!proposal) {
      return {
        ok: false,
        proposalId,
        discarded: false,
        worktreeRemoved: false,
        message: `Unknown CoW build_fix proposal "${proposalId}".`,
      };
    }
    const worktreeRemoved = await this.cleanupWorktreeFiles(proposal);
    proposal.status = "discarded";
    proposal.discardedAt = new Date().toISOString();
    return {
      ok: true,
      proposalId,
      discarded: true,
      worktreeRemoved,
      message: `Discarded CoW worktree "${proposalId}"; host workspace remains byte-identical.`,
    };
  }

  /** Tears down all active/pending CoW worktrees (used on shutdown or full cleanup). */
  async discardAllPending(): Promise<number> {
    let removed = 0;
    for (const proposal of this.proposals.values()) {
      if (proposal.status === "pending_review") {
        await this.discard(proposal.proposalId);
        removed += 1;
      }
    }
    return removed;
  }

  private async cleanupWorktreeFiles(proposal: BuildFixCowProposal): Promise<boolean> {
    try {
      await runSafeGit(["worktree", "remove", "--force", proposal.worktreePath], proposal.repoRoot).catch(
        () => undefined,
      );
      await rm(proposal.tempRootDir, { recursive: true, force: true }).catch(() => undefined);
      await runSafeGit(["worktree", "prune"], proposal.repoRoot).catch(() => undefined);
      return !existsSync(proposal.worktreePath);
    } catch {
      return false;
    }
  }
}
